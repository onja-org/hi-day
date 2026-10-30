//! `hiday --resolver`: this binary as the URL side-car, speaking the pinned
//! JSON-lines protocol on stdin/stdout — logs on stderr only; any other
//! byte on stdout is a protocol violation. The counterpart of
//! `resolvers/linux/index.ts` (+ the address-bar half of `atspi.ts` and
//! `support-gate.ts`).
//!
//! Linux: focus from AT-SPI `window:activate`; the URL from the address
//! bar's text — an `entry`/`combo box` inside a `tool bar`, matched by role
//! and position only, never by its (localized) name. A reading is never
//! taken while the address bar has keyboard focus: the person is typing.

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};

use super::protocol::{parse_request_line, Request};

type Out = Arc<Mutex<std::io::Stdout>>;

fn send(out: &Out, value: serde_json::Value) {
    let mut out = out.lock().unwrap_or_else(|e| e.into_inner());
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

// --- Where it's supported (support-gate.ts) ------------------------------------

#[derive(Debug, PartialEq)]
pub struct Support {
    pub supported: bool,
    pub reason: &'static str,
}

/// Xorg anywhere; Wayland only on GNOME. Unknown session types stay off
/// rather than report data nobody can stand behind.
pub fn evaluate_support(session_type: Option<&str>, current_desktop: Option<&str>) -> Support {
    match session_type.map(|s| s.trim().to_lowercase()).as_deref() {
        Some("x11") => Support { supported: true, reason: "Active via the accessibility bus (AT-SPI) on Xorg." },
        Some("wayland") if current_desktop.is_some_and(|d| d.to_lowercase().contains("gnome")) => {
            Support { supported: true, reason: "Active via the accessibility bus (AT-SPI) on GNOME Wayland." }
        }
        Some("wayland") => Support {
            supported: false,
            reason: "Website tracking on Wayland is supported only on GNOME. Log in to an Xorg session to enable it here.",
        },
        _ => Support {
            supported: false,
            reason: "Could not determine the desktop session type, so website tracking stays off rather than reporting data it cannot stand behind.",
        },
    }
}

/// Trailing digits: ":1.182" → 182, ".../accessible/7" → 7. Stable ids for
/// a window, not real pids/handles — the protocol only needs them to match.
fn trailing_number(s: &str) -> i64 {
    let start = s.len() - s.chars().rev().take_while(|c| c.is_ascii_digit()).count();
    s[start..].parse().unwrap_or(0)
}

/// The text an address bar shows, minus embedded-object placeholders.
pub fn has_readable_text(text: &str) -> bool {
    !text.replace('\u{FFFC}', "").trim().is_empty()
}

/// Runs until stdin closes (the app exited or stopped us).
pub fn run() -> std::io::Result<()> {
    let out: Out = Arc::new(Mutex::new(std::io::stdout()));
    #[cfg(target_os = "linux")]
    return linux::run(out);
    #[cfg(not(target_os = "linux"))]
    {
        send(&out, serde_json::json!({ "ev": "ready", "platform": std::env::consts::OS, "caps": [] }));
        unsupported_loop(&out, "[unsupported] No URL reader on this platform yet.")
    }
}

/// Answers pings, refuses every resolve with `message`.
fn unsupported_loop(out: &Out, message: &str) -> std::io::Result<()> {
    for line in std::io::stdin().lock().lines() {
        match parse_request_line(&line?) {
            Some(Request::Ping { id }) => send(out, serde_json::json!({ "id": id, "ok": true })),
            Some(Request::Resolve { id, .. }) => send(out, serde_json::json!({ "id": id, "ok": false, "message": message })),
            None => eprintln!("resolver: ignored a malformed request"),
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    use zbus::blocking::Connection;

    use crate::atspi;

    const ADDRESS_BAR_ROLES: [&str; 2] = ["entry", "combo box"];
    const MAX_SEARCH_DEPTH: usize = 18;
    const MAX_REMEMBERED: usize = 64;
    /// How long "this window has no address bar" is trusted before re-checking.
    const NO_ADDRESS_BAR_TTL: Duration = Duration::from_secs(30);
    /// A safety cap on one search, not a reply deadline: the first search
    /// of a big window (Chrome on a heavy page: ~1.4s measured) must be
    /// allowed to finish, so its result is cached and the next resolve
    /// answers in milliseconds. Cutting it at the host's 2s instead meant
    /// it never finished, nothing was ever cached, and every resolve
    /// failed. Stale requests don't pile up meanwhile: only the newest
    /// waits, and pings are answered on the other thread.
    const SEARCH_CAP: Duration = Duration::from_secs(10);

    /// A walk's budget; once spent, every further step returns at once.
    struct Walk {
        deadline: Instant,
        timed_out: bool,
    }

    impl Walk {
        fn expired(&mut self) -> bool {
            self.timed_out |= Instant::now() >= self.deadline;
            self.timed_out
        }
    }

    #[derive(Clone)]
    struct Window {
        bus: String,
        path: String,
        app: String,
    }

    #[derive(Default)]
    struct AddressBars {
        found: HashMap<(String, String), String>,
        none: HashMap<(String, String), Instant>,
    }

    impl AddressBars {
        /// `Err` when the walk ran out of time (not remembered as "none").
        fn find(&mut self, bus: &Connection, w: &Window, walk: &mut Walk) -> Result<Option<String>, ()> {
            let key = (w.bus.clone(), w.path.clone());
            if let Some(bar) = self.found.get(&key).cloned() {
                // One round trip: the only thing between a stale cache and a
                // reading from the wrong node.
                if atspi::role_name(bus, &w.bus, &bar).is_some_and(|r| ADDRESS_BAR_ROLES.contains(&r.as_str())) {
                    return Ok(Some(bar));
                }
                self.found.remove(&key);
            }
            if self.none.get(&key).is_some_and(|at| at.elapsed() < NO_ADDRESS_BAR_TTL) {
                return Ok(None);
            }
            // "First node of the right role" picks a decoy in Opera and
            // Firefox, so prefer one with readable text; keep the first
            // match only as a fallback for a genuinely empty bar.
            let mut fallback = None;
            if let Some(bar) = search(bus, &w.bus, &w.path, 0, false, &mut fallback, walk) {
                self.none.remove(&key);
                if self.found.len() >= MAX_REMEMBERED {
                    self.found.clear();
                }
                self.found.insert(key, bar.clone());
                return Ok(Some(bar));
            }
            if walk.timed_out {
                return Err(());
            }
            if fallback.is_some() {
                // Not remembered: the readable node may just not exist yet.
                self.none.remove(&key);
                return Ok(fallback);
            }
            if self.none.len() >= MAX_REMEMBERED {
                self.none.clear();
            }
            self.none.insert(key, Instant::now());
            Ok(None)
        }
    }

    fn search(bus: &Connection, dest: &str, path: &str, depth: usize, inside_toolbar: bool, fallback: &mut Option<String>, walk: &mut Walk) -> Option<String> {
        if depth > MAX_SEARCH_DEPTH || walk.expired() {
            return None;
        }
        // A window can vanish mid-walk: an ordinary race, not an error.
        let role = atspi::role_name(bus, dest, path)?;
        if inside_toolbar && ADDRESS_BAR_ROLES.contains(&role.as_str()) {
            if atspi::text(bus, dest, path).is_some_and(|t| has_readable_text(&t)) {
                return Some(path.to_owned());
            }
            fallback.get_or_insert_with(|| path.to_owned());
        }
        let inside = inside_toolbar || role == "tool bar";
        atspi::children(bus, dest, path)
            .into_iter()
            .find_map(|(child_dest, child_path)| search(bus, &child_dest, child_path.as_str(), depth + 1, inside, fallback, walk))
    }

    /// One resolve against the focused window: the reply line.
    fn resolve(bus: &Connection, bars: &mut AddressBars, window: Option<Window>, id: u64) -> serde_json::Value {
        let started = Instant::now();
        let fail = |message: &str| serde_json::json!({ "id": id, "ok": false, "message": message });
        let Some(window) = window else {
            return fail("[no-focus] No window has been reported as focused yet.");
        };
        let mut walk = Walk { deadline: started + SEARCH_CAP, timed_out: false };
        let bar = match bars.find(bus, &window, &mut walk) {
            Ok(Some(bar)) => bar,
            Ok(None) => return fail("[no-address-bar] The focused window exposes no address bar."),
            Err(()) => return fail("[atspi-timeout] The window's accessibility tree took too long to search."),
        };
        if atspi::state_has(bus, &window.bus, &bar, atspi::STATE_FOCUSED) == Some(true) {
            return fail("[address-bar-focused] The address bar has keyboard focus.");
        }
        let Some(url) = atspi::text(bus, &window.bus, &bar) else {
            return fail("[atspi-error] The address bar's text could not be read.");
        };
        if url.trim().is_empty() {
            return fail("[empty-address-bar] The address bar is empty.");
        }
        // Read on every resolve, not kept from activation: switching tabs
        // retitles the window without activating it.
        let title = atspi::name(bus, &window.bus, &window.path);
        serde_json::json!({
            "id": id,
            "ok": true,
            "url": url,
            "title": title,
            "browser": browser_key(&window.app),
            // Not read on Linux, by decision (URL_TRACKING_CONTEXT.md).
            "private": null,
            "source": "atspi",
            "confidence": "displayed",
            "ms": started.elapsed().as_millis() as u64,
        })
    }

    /// The registry key for an app ("google-chrome" → "chrome"), else the
    /// generic Chromium entry, as `lookupBrowser` does.
    fn browser_key(app: &str) -> String {
        crate::url::capture::identify_browser(app).unwrap_or_else(|| "chromium-generic".into())
    }

    pub fn run(out: Out) -> std::io::Result<()> {
        let support = evaluate_support(
            std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
            std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
        );
        if !support.supported {
            send(&out, serde_json::json!({ "ev": "ready", "platform": "linux", "caps": ["focus"] }));
            send(&out, serde_json::json!({ "ev": "error", "code": "unsupported-session", "detail": support.reason }));
            return unsupported_loop(&out, "[unsupported-session] URL capture is disabled for this desktop session.");
        }
        let connected = atspi::connect().and_then(|(bus, _)| atspi::window_activations(&bus).map(|signals| (bus, signals)));
        let (bus, signals) = match connected {
            Ok(pair) => pair,
            Err(e) => {
                eprintln!("[linux-resolver] accessibility unavailable: {e}");
                send(&out, serde_json::json!({ "ev": "ready", "platform": "linux", "caps": ["focus"] }));
                send(&out, serde_json::json!({
                    "ev": "error",
                    "code": "a11y-bus-unavailable",
                    "detail": "The accessibility service (at-spi2-core) is not running or would not accept the listener, so websites can't be read.",
                }));
                return unsupported_loop(&out, "[unsupported-session] The accessibility bus is unavailable.");
            }
        };
        send(&out, serde_json::json!({ "ev": "ready", "platform": "linux", "caps": ["focus", "url"] }));

        let last_focus: Arc<Mutex<Option<Window>>> = Arc::default();
        // Reports a newly focused window and remembers it for resolves.
        let focus_on = {
            let (bus, out, last_focus) = (bus.clone(), out.clone(), last_focus.clone());
            move |bus_name: String, path: String| {
                let window = Window { app: atspi::name(&bus, &bus_name, atspi::APP_ROOT), bus: bus_name, path };
                let title = atspi::name(&bus, &window.bus, &window.path);
                send(&out, serde_json::json!({
                    "ev": "focus",
                    "pid": trailing_number(&window.bus),
                    "hwnd": trailing_number(&window.path),
                    "app": window.app,
                    "title": title,
                    "ts": chrono::Utc::now().timestamp_millis(),
                }));
                *last_focus.lock().unwrap_or_else(|e| e.into_inner()) = Some(window);
            }
        };
        {
            let focus_on = focus_on.clone();
            std::thread::spawn(move || {
                for message in signals {
                    let Ok(message) = message else { continue };
                    let header = message.header();
                    if let (Some(sender), Some(path)) = (header.sender(), header.path()) {
                        focus_on(sender.to_string(), path.to_string());
                    }
                }
            });
        }
        // The window already in front when we start: events only report
        // changes, and without this nothing is read until the first switch.
        {
            let (bus, last_focus) = (bus.clone(), last_focus.clone());
            std::thread::spawn(move || {
                if let Some((win_bus, win_path)) = atspi::active_window(&bus) {
                    if last_focus.lock().unwrap_or_else(|e| e.into_inner()).is_none() {
                        focus_on(win_bus, win_path);
                    }
                }
            });
        }

        // Resolves run on one worker, newest first: a walk on a busy window
        // can take a while, and pings must still be answered meanwhile — or
        // the watchdog kills a side-car that is merely working. A request
        // still waiting when a newer one arrives is answered "superseded":
        // the host has stopped waiting for it anyway.
        let latest: Arc<(Mutex<Option<u64>>, std::sync::Condvar)> = Arc::default();
        {
            let (latest, out, bus, last_focus) = (latest.clone(), out.clone(), bus.clone(), last_focus.clone());
            let slow = std::env::var("HIDAY_RESOLVER_SLOW_MS").ok().and_then(|v| v.parse().ok()).map(Duration::from_millis);
            std::thread::spawn(move || {
                let mut bars = AddressBars::default();
                loop {
                    let id = {
                        let (slot, ready) = &*latest;
                        let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
                        while slot.is_none() {
                            slot = ready.wait(slot).unwrap_or_else(|e| e.into_inner());
                        }
                        slot.take().unwrap_or_default()
                    };
                    if let Some(delay) = slow {
                        std::thread::sleep(delay); // test hook: a slow walk
                    }
                    let reply = resolve(&bus, &mut bars, last_focus.lock().unwrap_or_else(|e| e.into_inner()).clone(), id);
                    send(&out, reply);
                }
            });
        }

        for line in std::io::stdin().lock().lines() {
            match parse_request_line(&line?) {
                Some(Request::Ping { id }) => send(&out, serde_json::json!({ "id": id, "ok": true })),
                Some(Request::Resolve { id, .. }) => {
                    let (slot, ready) = &*latest;
                    let replaced = slot.lock().unwrap_or_else(|e| e.into_inner()).replace(id);
                    ready.notify_one();
                    if let Some(old) = replaced {
                        send(&out, serde_json::json!({ "id": old, "ok": false, "message": "[superseded] A newer resolve replaced this one." }));
                    }
                }
                None => eprintln!("[linux-resolver] ignored a malformed request"),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_on_xorg_anywhere_and_wayland_only_on_gnome() {
        assert!(evaluate_support(Some("x11"), Some("XFCE")).supported);
        assert!(evaluate_support(Some("wayland"), Some("ubuntu:GNOME")).supported);
        assert!(!evaluate_support(Some("wayland"), Some("KDE")).supported);
        assert!(!evaluate_support(None, Some("GNOME")).supported);
        assert!(!evaluate_support(Some("tty"), None).supported);
    }

    #[test]
    fn window_ids_come_from_trailing_digits() {
        assert_eq!(trailing_number(":1.182"), 182);
        assert_eq!(trailing_number("/org/a11y/atspi/accessible/7"), 7);
        assert_eq!(trailing_number("/org/a11y/atspi/accessible/root"), 0);
    }

    #[test]
    fn placeholder_only_text_is_not_readable() {
        assert!(!has_readable_text(" \u{FFFC} "));
        assert!(has_readable_text("example.com"));
    }
}
