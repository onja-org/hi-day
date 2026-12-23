//! URL capture for a signed-in session — the counterparts of
//! `resolver-orchestrator.ts`, `url-capture-service.ts`,
//! `heartbeat-scheduler.ts`, `power-adapter.ts` (its idle half) and
//! `resolver-health.ts` / `url-capture-health.ts`.
//!
//! A focus event from the side-car reports `FocusChanged` and, while the
//! timer runs, resolves the window at once; then every 5s while a browser
//! is focused (single-page apps change the address bar without a focus
//! change — this is how they're caught). Off the clock no address bar is
//! read at all: focus is still heard, so starting the timer can read the
//! window already in front straight away (Electron's 926b6e7b). Readings are normalized, then fed to the engine with
//! the real clock; whatever it emits goes to the store, which syncs.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;

use super::engine::{Clock, EngineOptions, Event, FocusTarget, Reading, SessionEngine};
use super::normalize::{normalize, QueryPolicy};
use super::resolver::{error_code, ManagerEvent, ResolverManager, SpawnConfig};
use super::store::{sync_once, SyncAttempt, UrlStore, DB_FILE};
use super::Source;
use crate::capture::CaptureHealth;

/// While a browser is focused (URL_TRACKING_CONTEXT.md "heartbeat re-read").
const HEARTBEAT: Duration = Duration::from_secs(5);
/// URL time stops accruing after this long without input — separate from
/// the timer's own idle policy, as in the Electron agent's PowerAdapter.
const IDLE_THRESHOLD: Duration = Duration::from_secs(120);
const IDLE_POLL: Duration = Duration::from_secs(5);
/// Failure codes that mean "a browser, but its address can't be read":
/// kept as URL-unknown time rather than dropped (docs/adr/0027).
const UNREADABLE_CODES: [&str; 3] = ["no-address-bar", "consent-denied", "unsupported-browser"];

#[derive(Deserialize)]
struct RegistryEntry {
    #[serde(rename = "match", default)]
    matches: std::collections::HashMap<String, String>,
    /// macOS: the process name focus reports (`match.darwin` is a bundle id).
    #[serde(rename = "darwinAppName", default)]
    darwin_app_name: Option<String>,
}

/// The browser key for a focused app ("google-chrome" → "chrome"), from
/// the shared registry; `None` for anything that isn't a known browser.
pub fn identify_browser(app: &str) -> Option<String> {
    static REGISTRY: OnceLock<std::collections::HashMap<String, RegistryEntry>> = OnceLock::new();
    let registry = REGISTRY.get_or_init(|| serde_json::from_str(include_str!("data/browser-registry.json")).unwrap_or_default());
    let platform = if cfg!(target_os = "windows") { "win32" } else if cfg!(target_os = "macos") { "darwin" } else { "linux" };
    let name = if platform == "linux" { app.trim().to_lowercase().split_whitespace().collect::<Vec<_>>().join("-") } else { app.to_owned() };
    registry
        .iter()
        .find(|(_, e)| e.matches.get(platform).is_some_and(|m| *m == name) || (platform == "darwin" && e.darwin_app_name.as_deref() == Some(name.as_str())))
        .map(|(k, _)| k.clone())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lifecycle {
    Starting,
    Ready,
    Restarting,
    Degraded,
}

struct Health {
    state: Lifecycle,
    caps: Option<Vec<String>>,
    last_error_detail: Option<String>,
}

pub struct UrlCapture {
    /// The signed-in account (email): stamped on every session stored.
    owner: String,
    device_id: String,
    engine: Mutex<SessionEngine>,
    store: UrlStore,
    started: Instant,
    manager: Mutex<Option<ResolverManager>>,
    focus: Mutex<Option<(i64, i64, String)>>,
    browser_focused: AtomicBool,
    /// Address bars are read only while this is set.
    timer_running: AtomicBool,
    health: Mutex<Health>,
    stopped: AtomicBool,
    platform_source: Source,
    /// Itself, for handing work to other threads from a callback.
    this: Mutex<std::sync::Weak<UrlCapture>>,
}

impl UrlCapture {
    /// Opens the store and starts the side-car. `timer_running` seeds the
    /// engine so a capture started mid-timer accrues straight away.
    pub fn start(data_dir: &std::path::Path, device_id: &str, owner: &str, resolver: SpawnConfig, timer_running: bool) -> Option<Arc<Self>> {
        let store = UrlStore::open(&data_dir.join(DB_FILE)).map_err(|e| eprintln!("url capture: could not open its store: {e}")).ok()?;
        let capture = Arc::new(Self {
            owner: owner.to_owned(),
            device_id: device_id.to_owned(),
            engine: Mutex::new(SessionEngine::new(EngineOptions::new(device_id, || uuid::Uuid::new_v4().to_string()))),
            store,
            started: Instant::now(),
            manager: Mutex::new(None),
            focus: Mutex::new(None),
            browser_focused: AtomicBool::new(false),
            timer_running: AtomicBool::new(timer_running),
            health: Mutex::new(Health { state: Lifecycle::Starting, caps: None, last_error_detail: None }),
            stopped: AtomicBool::new(false),
            platform_source: platform_source(),
            this: Mutex::new(std::sync::Weak::new()),
        });
        *capture.this.lock().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(&capture);
        capture.report(Event::TimerStateChanged { running: timer_running });

        let weak = Arc::downgrade(&capture);
        let manager = ResolverManager::start(resolver, move |event| {
            if let Some(capture) = weak.upgrade() {
                capture.on_manager_event(event);
            }
        });
        *capture.manager.lock().unwrap_or_else(|e| e.into_inner()) = Some(manager);

        // Heartbeat re-read, only while a browser is focused on the clock.
        let weak = Arc::downgrade(&capture);
        std::thread::spawn(move || loop {
            std::thread::sleep(HEARTBEAT);
            let Some(capture) = weak.upgrade() else { return };
            if capture.stopped.load(Ordering::SeqCst) {
                return;
            }
            capture.report(Event::Heartbeat);
            if capture.browser_focused.load(Ordering::SeqCst) && capture.may_read() {
                capture.resolve_focused();
            }
        });

        // Idle, from the same OS reading the timer's idle detection uses.
        let weak = Arc::downgrade(&capture);
        std::thread::spawn(move || {
            let mut idle = false;
            loop {
                std::thread::sleep(IDLE_POLL);
                let Some(capture) = weak.upgrade() else { return };
                if capture.stopped.load(Ordering::SeqCst) {
                    return;
                }
                // Through `idle_seconds`, as the timer reads it (and so the
                // same test hook drives both).
                let now_idle = crate::os::idle_seconds().is_some_and(|s| s >= IDLE_THRESHOLD.as_secs());
                if now_idle != idle {
                    idle = now_idle;
                    capture.report(Event::IdleChanged(idle));
                }
            }
        });

        // Sessions are cut at local midnight, for per-day reporting.
        let weak = Arc::downgrade(&capture);
        std::thread::spawn(move || loop {
            let now = crate::localtime::now();
            let midnight = (now.date_naive() + chrono::Days::new(1)).and_hms_opt(0, 0, 0).unwrap_or_default();
            let wait = (midnight - now.naive_local()).to_std().unwrap_or(Duration::from_secs(60));
            std::thread::sleep(wait.min(Duration::from_secs(60)));
            let Some(capture) = weak.upgrade() else { return };
            if capture.stopped.load(Ordering::SeqCst) {
                return;
            }
            if crate::localtime::now().date_naive() != now.date_naive() {
                capture.report(Event::DayBoundaryCrossed);
            }
        });
        Some(capture)
    }

    fn clock(&self) -> Clock {
        let now = crate::localtime::now();
        Clock {
            monotonic_ms: self.started.elapsed().as_millis() as i64,
            wall_clock_ms: now.timestamp_millis(),
            // As JS getTimezoneOffset(): UTC minus local, so UTC+3 is -180.
            tz_offset_min: -now.offset().local_minus_utc() / 60,
        }
    }

    /// Feeds one event to the engine and stores whatever it emits.
    pub fn report(&self, event: Event) {
        let outputs = self.engine.lock().unwrap_or_else(|e| e.into_inner()).process(&event, self.clock());
        for output in outputs {
            if let Err(e) = self.store.upsert_owned(&output.session, Some(&self.owner)) {
                eprintln!("url capture: {e}");
            }
            if std::env::var_os("HIDAY_DEBUG_URL").is_some() {
                // Host only: full URLs never go to the log (URL_TRACKING_CONTEXT.md).
                eprintln!(
                    "url capture: {:?} {} host={} activeMs={} confidence={:?}",
                    output.kind, output.session.id, output.session.host, output.session.active_ms, output.session.confidence
                );
            }
        }
    }

    pub fn timer_running(&self) -> bool {
        self.timer_running.load(Ordering::SeqCst)
    }

    pub fn set_timer_running(&self, running: bool) {
        let was = self.timer_running.swap(running, Ordering::SeqCst);
        self.report(Event::TimerStateChanged { running });
        // The window already in front is read as soon as the clock starts,
        // not at the next focus change or heartbeat.
        if running && !was && self.browser_focused.load(Ordering::SeqCst) {
            self.resolve_in_background();
        }
    }

    /// Whether an address bar may be read now: on the clock, with a
    /// side-car that hasn't been given up on.
    fn may_read(&self) -> bool {
        self.timer_running.load(Ordering::SeqCst)
            && !self.stopped.load(Ordering::SeqCst)
            && self.health.lock().unwrap_or_else(|e| e.into_inner()).state != Lifecycle::Degraded
    }

    fn resolve_in_background(&self) {
        if let Some(capture) = self.this.lock().unwrap_or_else(|e| e.into_inner()).upgrade() {
            std::thread::spawn(move || capture.resolve_focused());
        }
    }

    pub fn set_awake(&self, awake: bool) {
        self.report(Event::PowerStateChanged { awake });
    }

    /// Locking closes the open session and forgets focus; time starts again
    /// at the next window activated after unlocking.
    pub fn set_screen_locked(&self, locked: bool) {
        if std::env::var_os("HIDAY_DEBUG_URL").is_some() {
            eprintln!("url capture: screen {}", if locked { "locked" } else { "unlocked" });
        }
        self.report(Event::ScreenLockChanged(locked));
    }

    fn on_manager_event(&self, event: ManagerEvent) {
        match event {
            ManagerEvent::Ready { caps, .. } => {
                let mut h = self.health.lock().unwrap_or_else(|e| e.into_inner());
                h.state = Lifecycle::Ready;
                h.caps = Some(caps);
                h.last_error_detail = None;
            }
            ManagerEvent::Focus { pid, hwnd, app } => {
                if std::env::var_os("HIDAY_DEBUG_URL").is_some() {
                    eprintln!("url capture: focus {app}");
                }
                *self.focus.lock().unwrap_or_else(|e| e.into_inner()) = Some((pid, hwnd, app.clone()));
                self.report(Event::FocusChanged(Some(FocusTarget { browser: app, pid, hwnd })));
                self.browser_focused.store(true, Ordering::SeqCst);
                // Never on this thread: it's the manager's stdout reader, the
                // only one that can deliver the reply this resolve waits for.
                if self.may_read() {
                    self.resolve_in_background();
                }
            }
            ManagerEvent::Error { detail, .. } => {
                self.health.lock().unwrap_or_else(|e| e.into_inner()).last_error_detail = Some(detail);
            }
            ManagerEvent::Restarting { .. } => self.health.lock().unwrap_or_else(|e| e.into_inner()).state = Lifecycle::Restarting,
            ManagerEvent::Degraded { reason } => {
                eprintln!("url capture: {reason}");
                self.health.lock().unwrap_or_else(|e| e.into_inner()).state = Lifecycle::Degraded;
                self.browser_focused.store(false, Ordering::SeqCst);
            }
        }
    }

    fn resolve_focused(&self) {
        if !self.may_read() {
            return;
        }
        let Some((pid, hwnd, app)) = self.focus.lock().unwrap_or_else(|e| e.into_inner()).clone() else { return };
        let Some(manager) = self.manager.lock().unwrap_or_else(|e| e.into_inner()).clone() else { return };
        let result = manager.resolve(pid, hwnd);
        // A reading that comes back after the timer stopped is dropped.
        if !self.may_read() {
            return;
        }
        match result {
            Ok(resolved) => {
                let normalized = match normalize(&resolved.url, QueryPolicy::Keep) {
                    Ok(n) => n,
                    Err(reason) => {
                        if std::env::var_os("HIDAY_DEBUG_URL").is_some() {
                            eprintln!("url capture: reading rejected ({reason:?}) for {app}");
                        }
                        return;
                    }
                };
                self.report(Event::UrlResolved(Reading {
                    pid,
                    hwnd,
                    url: normalized.url,
                    host: normalized.host,
                    path: normalized.path,
                    title: Some(resolved.title).filter(|t| !t.is_empty()),
                    browser: resolved.browser,
                    private: resolved.private,
                    source: resolved.source,
                    confidence: resolved.confidence,
                }));
            }
            Err(message) => {
                let code = error_code(&message);
                if std::env::var_os("HIDAY_DEBUG_URL").is_some() {
                    eprintln!("url capture: resolve failed [{code}] for {app}");
                }
                if UNREADABLE_CODES.contains(&code.as_str()) {
                    if let Some(browser) = identify_browser(&app) {
                        self.report(Event::UrlUnreadable { pid, hwnd, browser, source: self.platform_source });
                    }
                }
            }
        }
    }

    /// For the heartbeat's URL-capture fields; `None` while starting.
    /// `blind` names browsers running without the activation flag: their
    /// time is kept as URL-unknown, and the Devices page says why.
    pub fn health(&self, blind: &[String]) -> Option<CaptureHealth> {
        let h = self.health.lock().unwrap_or_else(|e| e.into_inner());
        match h.state {
            Lifecycle::Starting => None,
            Lifecycle::Degraded => Some(CaptureHealth {
                status: "unavailable",
                detail: Some("The website reader kept stopping and has been switched off until the app restarts.".into()),
            }),
            _ if h.caps.as_ref().is_some_and(|c| !c.iter().any(|c| c == "url")) => Some(CaptureHealth {
                status: "unavailable",
                detail: Some(h.last_error_detail.clone().unwrap_or_else(|| "Website tracking is not available on this device.".into())),
            }),
            _ if !blind.is_empty() => Some(CaptureHealth { status: "degraded", detail: Some(blind_detail(blind)) }),
            _ => Some(CaptureHealth { status: "ok", detail: None }),
        }
    }

    pub fn pending(&self) -> usize {
        self.store.count_pending()
    }

    /// One sync pass through `send`.
    pub fn sync(&self, keep_titles: bool, send: impl FnMut(&[super::UrlSession]) -> SyncAttempt) -> SyncAttempt {
        sync_once(&self.store, &self.owner, &self.device_id, keep_titles, send)
    }

    /// Closes whatever is open (as a timer stop) and stops the side-car.
    pub fn stop(&self) {
        self.report(Event::TimerStateChanged { running: false });
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(manager) = self.manager.lock().unwrap_or_else(|e| e.into_inner()).take() {
            manager.stop();
        }
    }
}

/// What an unreadable browser window is put down to, per platform — the
/// reader that would have read it (Electron's `unreadableBrowserOptions`).
fn platform_source() -> Source {
    if cfg!(target_os = "macos") {
        Source::AppleEvents
    } else if cfg!(windows) {
        Source::Uia
    } else {
        Source::Atspi
    }
}

/// "Chrome and Firefox are running without website tracking, …" — as
/// `url-capture-health.ts` words it.
pub fn blind_detail(names: &[String]) -> String {
    let one = names.len() == 1;
    let list = match names {
        [] => String::new(),
        [only] => only.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    };
    format!(
        "{list} {} running without website tracking, usually because {} first opened from a web-app shortcut or a terminal. {} websites are recorded as unknown until {} fully closed and opened again.",
        if one { "is" } else { "are" },
        if one { "it was" } else { "they were" },
        if one { "Its" } else { "Their" },
        if one { "it is" } else { "they are" },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unreadable_window_is_put_down_to_this_platforms_reader() {
        let expected = if cfg!(target_os = "macos") { Source::AppleEvents } else if cfg!(windows) { Source::Uia } else { Source::Atspi };
        assert_eq!(platform_source(), expected);
    }

    #[test]
    fn blind_browsers_are_named_in_the_devices_page_detail() {
        assert!(blind_detail(&["Chrome".into()]).starts_with("Chrome is running without website tracking, usually because it was"));
        assert!(blind_detail(&["Chrome".into(), "Brave".into(), "Firefox".into()]).starts_with("Chrome, Brave and Firefox are running"));
    }

    /// A side-car that announces itself and one focused browser, then
    /// writes every request it gets to `log` and answers each resolve with
    /// a reading.
    #[cfg(unix)]
    fn fake_sidecar(dir: &std::path::Path) -> (SpawnConfig, std::path::PathBuf) {
        let log = dir.join("requests.log");
        let script = format!(
            r#"echo '{{"ev":"ready","platform":"linux","caps":["focus","url"]}}'
echo '{{"ev":"focus","pid":7,"hwnd":0,"app":"google-chrome","title":"","ts":0}}'
while read -r line; do
  echo "$line" >> '{log}'
  id=$(echo "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
  echo '{{"id":'$id',"ok":true,"url":"https://example.com/a","title":"A","browser":"chrome","private":false,"source":"atspi","confidence":"displayed","ms":1}}'
done"#,
            log = log.display()
        );
        (SpawnConfig { command: "sh".into(), args: vec!["-c".into(), script] }, log)
    }

    #[cfg(unix)]
    fn resolves(log: &std::path::Path) -> usize {
        std::fs::read_to_string(log).unwrap_or_default().lines().filter(|l| l.contains("\"resolve\"")).count()
    }

    #[cfg(unix)]
    fn wait_for(mut done: impl FnMut() -> bool) -> bool {
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until {
            if done() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn reads_no_address_bar_while_the_timer_is_stopped_but_keeps_hearing_about_focus() {
        let dir = tempfile::tempdir().unwrap();
        let (config, log) = fake_sidecar(dir.path());
        let capture = UrlCapture::start(dir.path(), "dev", "me@example.com", config, false).unwrap();
        assert!(wait_for(|| capture.browser_focused.load(Ordering::SeqCst)), "focus is still heard");
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(resolves(&log), 0, "no address bar read off the clock");
        capture.stop();
    }

    #[cfg(unix)]
    #[test]
    fn reads_the_window_already_in_front_as_soon_as_the_timer_starts_and_stops_once_it_stops() {
        let dir = tempfile::tempdir().unwrap();
        let (config, log) = fake_sidecar(dir.path());
        let capture = UrlCapture::start(dir.path(), "dev", "me@example.com", config, false).unwrap();
        assert!(wait_for(|| capture.browser_focused.load(Ordering::SeqCst)));
        capture.set_timer_running(true);
        assert!(wait_for(|| resolves(&log) == 1), "read at once when the clock starts");
        capture.set_timer_running(false);
        let before = resolves(&log);
        capture.resolve_focused();
        assert_eq!(resolves(&log), before, "nothing read once the timer stops");
        capture.stop();
    }

    #[cfg(unix)]
    #[test]
    fn reads_at_focus_when_started_on_the_clock() {
        let dir = tempfile::tempdir().unwrap();
        let (config, log) = fake_sidecar(dir.path());
        let capture = UrlCapture::start(dir.path(), "dev", "me@example.com", config, true).unwrap();
        assert!(wait_for(|| resolves(&log) >= 1));
        capture.stop();
    }

    /// The Linux side-car keeps retrying the accessibility bus: a later
    /// ready with the url capability turns website tracking on, and the
    /// Devices page no longer shows why it was off.
    #[cfg(unix)]
    #[test]
    fn a_later_ready_with_urls_clears_the_reason_tracking_was_off() {
        let dir = tempfile::tempdir().unwrap();
        let script = r#"echo '{"ev":"ready","platform":"linux","caps":["focus"]}'
echo '{"ev":"error","code":"a11y-bus-unavailable","detail":"Website tracking is off: at-spi2-core is not installed."}'
sleep 1
echo '{"ev":"ready","platform":"linux","caps":["focus","url"]}'
while read -r line; do :; done"#;
        let config = SpawnConfig { command: "sh".into(), args: vec!["-c".into(), script.into()] };
        let capture = UrlCapture::start(dir.path(), "dev", "me@example.com", config, false).unwrap();
        let off = CaptureHealth { status: "unavailable", detail: Some("Website tracking is off: at-spi2-core is not installed.".into()) };
        assert!(wait_for(|| capture.health(&[]) == Some(off.clone())), "the reason is shown: {:?}", capture.health(&[]));
        assert!(wait_for(|| capture.health(&[]) == Some(CaptureHealth { status: "ok", detail: None })), "{:?}", capture.health(&[]));
        capture.stop();
    }

    #[test]
    fn identifies_browsers_from_the_shared_registry() {
        if cfg!(target_os = "linux") {
            assert_eq!(identify_browser("google-chrome").as_deref(), Some("chrome"));
            assert_eq!(identify_browser("Google Chrome").as_deref(), Some("chrome"));
            assert_eq!(identify_browser("gnome-terminal"), None);
        }
    }
}
