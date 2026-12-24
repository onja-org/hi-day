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

#[cfg(not(target_os = "macos"))]
use std::io::BufRead;
use std::io::Write;
use std::sync::{Arc, Mutex};

#[cfg(not(target_os = "macos"))]
use super::protocol::{parse_request_line, Request};

pub(crate) type Out = Arc<Mutex<std::io::Stdout>>;

pub(crate) fn send(out: &Out, value: serde_json::Value) {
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
#[cfg(target_os = "linux")]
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
    #[cfg(target_os = "macos")]
    return super::darwin::run(out);
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        send(&out, serde_json::json!({ "ev": "ready", "platform": std::env::consts::OS, "caps": [] }));
        unsupported_loop(&out, "[unsupported] No URL reader on this platform yet.")
    }
}

/// Answers pings, refuses every resolve with `message`.
#[cfg(not(target_os = "macos"))]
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
        // Unknown counts as focused, as in Electron: what's half-typed into
        // the bar is not a page anyone is on.
        match atspi::state_has(bus, &window.bus, &bar, atspi::STATE_FOCUSED) {
            Some(false) => {}
            Some(true) => return fail("[address-bar-focused] The address bar has keyboard focus."),
            None => return fail("[atspi-error] Whether the address bar has keyboard focus could not be read."),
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
        // Requests are answered from the start, connected or not: on a cold
        // login connecting can take seconds, and a side-car missing pings by
        // then is killed and respawned until the host gives up on it.
        let latest: Arc<(Mutex<Option<u64>>, std::sync::Condvar)> = Arc::default();
        let connected = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let (out, latest, connected) = (out.clone(), latest.clone(), connected.clone());
            std::thread::spawn(move || {
                let mut reporter = FailureReporter::default();
                let connection = match connect_with_retry(&START_RETRY_DELAYS, std::thread::sleep) {
                    Ok(connection) => Some(connection),
                    Err(failure) => {
                        reporter.report(&out, &failure);
                        // Soon after starting the launcher, else at the usual pace.
                        let first = if reporter.launcher_tried { Duration::from_secs(2) } else { BACKGROUND_RETRY };
                        keep_connecting(first, BACKGROUND_RETRY, std::thread::sleep, &failure, || connect_with_retry(&[], std::thread::sleep), |f| {
                            reporter.report(&out, f)
                        })
                        .inspect(|_| eprintln!("[linux-resolver] accessibility bus reached; website tracking is on"))
                    }
                };
                if let Some((bus, signals)) = connection {
                    serve(out, latest, bus, signals);
                    connected.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            });
        }

        for line in std::io::stdin().lock().lines() {
            match parse_request_line(&line?) {
                Some(Request::Ping { id }) => send(&out, serde_json::json!({ "id": id, "ok": true })),
                Some(Request::Resolve { id, .. }) if !connected.load(std::sync::atomic::Ordering::SeqCst) => send(
                    &out,
                    serde_json::json!({ "id": id, "ok": false, "message": "[unsupported-session] URL capture is disabled for this desktop session." }),
                ),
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

    /// Delays between connection attempts at start-up. The app starts at
    /// login and the accessibility bus is activated by whoever asks first,
    /// so on a cold login this can be asking before the session can answer;
    /// one attempt made that a whole session without website tracking.
    /// Short and finite: after that it works or is genuinely missing.
    const START_RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(1), Duration::from_secs(3), Duration::from_secs(6)];

    /// How often to try again once the start-up attempts have failed.
    /// Giving up after those left website tracking off until Hi Day was
    /// restarted, however soon the cause went away: a login slower than ten
    /// seconds, at-spi2-core installed by a `.deb` update moments later, the
    /// launcher this side-car just started. Nobody restarts an app that looks
    /// fine. One GetAddress call every 30 s costs nothing.
    pub(super) const BACKGROUND_RETRY: Duration = Duration::from_secs(30);

    /// Keeps trying until the bus answers; every failure goes to
    /// `on_failure`. `None` when the registry refused the subscription,
    /// which retrying can't change (`last` included).
    pub(super) fn keep_connecting<T>(
        first: Duration,
        every: Duration,
        wait: impl Fn(Duration),
        last: &ConnectFailure,
        mut attempt: impl FnMut() -> Result<T, ConnectFailure>,
        mut on_failure: impl FnMut(&ConnectFailure),
    ) -> Option<T> {
        if matches!(last, ConnectFailure::Registration) {
            return None;
        }
        let mut next = first;
        loop {
            wait(next);
            next = every;
            match attempt() {
                Ok(connected) => return Some(connected),
                Err(failure) => {
                    on_failure(&failure);
                    if matches!(failure, ConnectFailure::Registration) {
                        return None;
                    }
                }
            }
        }
    }

    /// Says website tracking is off, and why: again only when the reason
    /// changes. Starts the launcher once, when that's what's missing.
    #[derive(Default)]
    struct FailureReporter {
        reported: Option<String>,
        launcher_tried: bool,
    }

    impl FailureReporter {
        fn report(&mut self, out: &Out, failure: &ConnectFailure) {
            use crate::url::a11y_diagnosis as diagnosis;
            let (code, detail, error) = match failure {
                ConnectFailure::Registration => ("event-registration-failed", super::event_registration_failed_reason(), None),
                ConnectFailure::Bus(error) => {
                    let facts = diagnosis::read_system_facts();
                    ("a11y-bus-unavailable", diagnosis::diagnose(error, &facts), Some((error, facts)))
                }
            };
            if self.reported.as_deref() != Some(detail.as_str()) {
                eprintln!("[linux-resolver] accessibility unavailable: {failure:?}");
                eprintln!("[linux-resolver] {detail}");
                if self.reported.is_none() {
                    send(out, serde_json::json!({ "ev": "ready", "platform": "linux", "caps": ["focus"] }));
                }
                send(out, serde_json::json!({ "ev": "error", "code": code, "detail": detail }));
                self.reported = Some(detail);
            }
            if let Some((error, facts)) = error.filter(|_| !self.launcher_tried) {
                let launcher = diagnosis::find_launcher(&|p| p.exists());
                if diagnosis::should_start_launcher(error, &facts, launcher) {
                    self.launcher_tried = true;
                    diagnosis::start_launcher(launcher.unwrap_or_default());
                }
            }
        }
    }

    #[derive(Debug)]
    pub(super) enum ConnectFailure {
        /// The bus answered and refused the listener: it will again.
        Registration,
        Bus(String),
    }

    pub(super) fn connect_with_retry(
        delays: &[Duration],
        wait: impl Fn(Duration),
    ) -> Result<(Connection, zbus::blocking::MessageIterator), ConnectFailure> {
        connect_retrying(delays, wait, || atspi::connect().map(|(bus, _)| bus), |bus| atspi::window_activations(bus))
    }

    /// The retry rule on its own, for testing: a refused registration is
    /// final, a bus that isn't there yet is asked again after each delay.
    pub(super) fn connect_retrying<B, S, E: std::fmt::Display, F: std::fmt::Debug>(
        delays: &[Duration],
        wait: impl Fn(Duration),
        mut connect: impl FnMut() -> Result<B, E>,
        register: impl Fn(&B) -> Result<S, F>,
    ) -> Result<(B, S), ConnectFailure> {
        for attempt in 0.. {
            match connect() {
                Ok(bus) => {
                    return register(&bus).map(|signals| (bus, signals)).map_err(|e| {
                        eprintln!("[linux-resolver] listener refused: {e:?}");
                        ConnectFailure::Registration
                    })
                }
                Err(e) if attempt < delays.len() => {
                    eprintln!("[linux-resolver] accessibility bus not ready ({e}), retrying in {:?}", delays[attempt]);
                    wait(delays[attempt]);
                }
                Err(e) => return Err(ConnectFailure::Bus(e.to_string())),
            }
        }
        unreachable!()
    }

    /// Everything that needs the bus: focus events, the window already in
    /// front, and the resolve worker.
    fn serve(out: Out, latest: Arc<(Mutex<Option<u64>>, std::sync::Condvar)>, bus: Connection, signals: zbus::blocking::MessageIterator) {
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
        {
            let (latest, out, bus, last_focus) = (latest.clone(), out.clone(), bus.clone(), last_focus.clone());
            let slow = crate::dev_env("HIDAY_RESOLVER_SLOW_MS").and_then(|v| v.parse().ok()).map(Duration::from_millis);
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
    }
}

// Why the bus couldn't be used is worked out on the machine: `a11y_diagnosis`.

pub fn event_registration_failed_reason() -> String {
    "The accessibility service did not accept this app as a listener for window changes, \
     so website tracking is off. Updating at-spi2-core usually fixes it \
     (Debian/Ubuntu: `sudo apt install --only-upgrade at-spi2-core`), then sign out and back in."
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    // A cold login can ask before the bus is up; a refused listener is final.
    #[cfg(target_os = "linux")]
    #[test]
    fn connecting_retries_a_missing_bus_but_not_a_refused_listener() {
        use std::cell::{Cell, RefCell};
        use std::time::Duration;
        let delays = [Duration::from_secs(1), Duration::from_secs(3), Duration::from_secs(6)];
        let waited = RefCell::new(Vec::new());
        let attempts = Cell::new(0);
        let up_on_third = || {
            attempts.set(attempts.get() + 1);
            if attempts.get() < 3 { Err("not yet") } else { Ok("bus") }
        };
        let got = linux::connect_retrying(&delays, |d| waited.borrow_mut().push(d), up_on_third, |_| Ok::<_, ()>("signals"));
        assert!(matches!(got, Ok(("bus", "signals"))));
        assert_eq!(*waited.borrow(), vec![Duration::from_secs(1), Duration::from_secs(3)]);

        attempts.set(0);
        let never = || -> Result<&str, &str> { Err("ServiceUnknown") };
        let got = linux::connect_retrying(&delays, |_| {}, never, |_| Ok::<_, ()>(()));
        assert!(matches!(got, Err(linux::ConnectFailure::Bus(e)) if e == "ServiceUnknown"));

        attempts.set(0);
        let refused = linux::connect_retrying(&delays, |_| panic!("no retry"), || Ok::<_, &str>("bus"), |_| Err::<(), _>("dropped"));
        assert!(matches!(refused, Err(linux::ConnectFailure::Registration)));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn keeps_trying_every_thirty_seconds_until_the_bus_answers_but_not_past_a_refused_listener() {
        use std::cell::{Cell, RefCell};
        use std::time::Duration;
        let waits = RefCell::new(Vec::new());
        let tries = Cell::new(0);
        let failures = Cell::new(0);
        let missing = linux::ConnectFailure::Bus("ServiceUnknown".into());
        let got = linux::keep_connecting(
            Duration::from_secs(2),
            linux::BACKGROUND_RETRY,
            |d| waits.borrow_mut().push(d),
            &missing,
            || {
                tries.set(tries.get() + 1);
                if tries.get() < 3 { Err(linux::ConnectFailure::Bus("ServiceUnknown".into())) } else { Ok("bus") }
            },
            |_| failures.set(failures.get() + 1),
        );
        assert_eq!(got, Some("bus"));
        assert_eq!(*waits.borrow(), vec![Duration::from_secs(2), Duration::from_secs(30), Duration::from_secs(30)]);
        assert_eq!(failures.get(), 2);
        // A refused listener is final, whether it came first or later.
        let refused = linux::ConnectFailure::Registration;
        assert_eq!(linux::keep_connecting(Duration::ZERO, Duration::ZERO, |_| {}, &refused, || -> Result<(), _> { panic!("not retried") }, |_| {}), None);
        tries.set(0);
        let gave_up = linux::keep_connecting(Duration::ZERO, Duration::ZERO, |_| {}, &missing, || -> Result<(), _> { Err(linux::ConnectFailure::Registration) }, |_| {});
        assert_eq!(gave_up, None);
    }

    #[test]
    fn supported_on_xorg_anywhere_and_wayland_only_on_gnome() {
        assert!(evaluate_support(Some("x11"), Some("XFCE")).supported);
        assert!(evaluate_support(Some("wayland"), Some("ubuntu:GNOME")).supported);
        assert!(!evaluate_support(Some("wayland"), Some("KDE")).supported);
        assert!(!evaluate_support(None, Some("GNOME")).supported);
        assert!(!evaluate_support(Some("tty"), None).supported);
    }

    #[test]
    #[cfg(target_os = "linux")]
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
