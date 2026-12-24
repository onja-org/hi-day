//! What the operating system knows: how long since the last input, and
//! when the machine is about to sleep or shut down. Linux here; Windows in
//! `win.rs`, re-exported below.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(windows)]
pub use crate::win::{system_idle, watch_power, watch_screen_lock};
#[cfg(target_os = "macos")]
pub use crate::mac::{system_idle, watch_power, watch_screen_lock};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum PowerEvent {
    /// About to sleep. Runs while the OS holds the sleep back (a logind
    /// delay lock; Windows' suspend notice), so the handler's stop is
    /// written before the machine goes.
    Sleeping,
    Woke,
    /// About to power off, reboot or log off (also held back).
    ShuttingDown,
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc, OnceLock};

    const MUTTER_IDLE: &str = "org.gnome.Mutter.IdleMonitor";
    const MUTTER_IDLE_CORE: &str = "/org/gnome/Mutter/IdleMonitor/Core";

    fn session_bus() -> Option<&'static zbus::blocking::Connection> {
        static BUS: OnceLock<Option<zbus::blocking::Connection>> = OnceLock::new();
        BUS.get_or_init(|| zbus::blocking::Connection::session().ok()).as_ref()
    }

    /// Takes a notification back off the desktop's list (the spec's
    /// `CloseNotification`). Gone already is fine.
    pub fn close_notification(id: u32) {
        if let Some(bus) = session_bus() {
            let _ = bus.call_method(
                Some("org.freedesktop.Notifications"),
                "/org/freedesktop/Notifications",
                Some("org.freedesktop.Notifications"),
                "CloseNotification",
                &(id,),
            );
        }
    }

    /// GNOME's idle monitor: right on both X11 and Wayland.
    fn mutter_idle() -> Option<Duration> {
        let reply = session_bus()?
            .call_method(Some(MUTTER_IDLE), MUTTER_IDLE_CORE, Some(MUTTER_IDLE), "GetIdletime", &())
            .ok()?;
        reply.body().deserialize::<u64>().ok().map(Duration::from_millis)
    }

    /// The X11 screensaver extension — what Electron's `powerMonitor` reads.
    /// Under Wayland it sees only XWayland input, hence Mutter first.
    fn x11_idle() -> Option<Duration> {
        static STUCK: OnceLock<Arc<AtomicBool>> = OnceLock::new();
        super::answered_within(super::X11_TIMEOUT, STUCK.get_or_init(Arc::default), ask_x11_idle)?
    }

    fn ask_x11_idle() -> Option<Duration> {
        use x11rb::connection::Connection;
        use x11rb::protocol::screensaver::ConnectionExt;
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let info = conn.screensaver_query_info(root).ok()?.reply().ok()?;
        Some(Duration::from_millis(u64::from(info.ms_since_user_input)))
    }

    /// Time since the last keyboard/mouse input, or `None` when no source
    /// works. On Wayland the compositor is asked before X11: XWayland's own
    /// idle time counts only what its windows heard, so someone typing in a
    /// native window would read as away.
    pub fn system_idle() -> Option<Duration> {
        mutter_idle().or_else(|| crate::agent::is_wayland().then(crate::wayland::idle).flatten()).or_else(x11_idle)
    }

    /// Watches logind for sleep and shutdown on its own thread, calling
    /// `on_event` there. Holds a "delay" inhibitor lock so the system waits
    /// (up to logind's `InhibitDelayMaxSec`, 5s by default) for the handler
    /// to return. Returns `false` when there is no system bus or logind.
    pub fn watch_power(on_event: impl Fn(PowerEvent) + Send + Sync + 'static) -> bool {
        let Ok(conn) = zbus::blocking::Connection::system() else { return false };
        let Ok(proxy) = zbus::blocking::Proxy::new(
            &conn,
            "org.freedesktop.login1",
            "/org/freedesktop/login1",
            "org.freedesktop.login1.Manager",
        ) else {
            return false;
        };
        let inhibit = |what: &str| -> Option<zbus::zvariant::OwnedFd> {
            proxy
                .call("Inhibit", &(what, "Hi Day", "Saving the timer before the machine sleeps", "delay"))
                .map_err(|e| eprintln!("logind delay lock for {what} refused: {e}"))
                .ok()
        };
        let (Ok(sleep_signals), Ok(shutdown_signals)) =
            (proxy.receive_signal("PrepareForSleep"), proxy.receive_signal("PrepareForShutdown"))
        else {
            return false;
        };

        // Each lock is released by dropping its fd: that's what lets the
        // sleep or shutdown go ahead once the handler has run.
        let sleep_lock = inhibit("sleep");
        let shutdown_lock = inhibit("shutdown");
        let on_event = std::sync::Arc::new(on_event);

        let sleep_handler = on_event.clone();
        let reinhibit = proxy.clone();
        std::thread::spawn(move || {
            let mut lock = sleep_lock;
            for signal in sleep_signals {
                let Ok(going_down) = signal.body().deserialize::<bool>() else { continue };
                if going_down {
                    sleep_handler(PowerEvent::Sleeping);
                    drop(lock.take());
                } else {
                    sleep_handler(PowerEvent::Woke);
                    // Ready to hold back the next sleep.
                    lock = reinhibit
                        .call("Inhibit", &("sleep", "Hi Day", "Saving the timer before the machine sleeps", "delay"))
                        .ok();
                }
            }
        });
        std::thread::spawn(move || {
            let mut lock = shutdown_lock;
            for signal in shutdown_signals {
                if signal.body().deserialize::<bool>().unwrap_or(false) {
                    on_event(PowerEvent::ShuttingDown);
                    drop(lock.take());
                }
            }
        });
        true
    }
}

/// Screen lock and unlock, for website time (it never accrues behind a lock
/// screen) — what Electron's `powerMonitor` 'lock-screen' events give the
/// URL engine. The desktop's screensaver says so on the session bus
/// (`ActiveChanged`); only its own signals count, so another app's can't
/// fake a lock. `HIDAY_FAKE_LOCK_FILE` (a test hook) reads "1"/"0" from a
/// file each second instead. Calls `on_change` with each change, on its own
/// thread; `false` when there's nothing to watch.
#[cfg(target_os = "linux")]
pub fn watch_screen_lock(on_change: impl Fn(bool) + Send + Sync + 'static) -> bool {
    use std::sync::{Arc, Mutex};
    let last: Arc<Mutex<Option<bool>>> = Arc::default();
    let report = {
        let last = last.clone();
        Arc::new(move |locked: bool| {
            let mut previous = last.lock().unwrap_or_else(|e| e.into_inner());
            if previous.replace(locked) != Some(locked) {
                on_change(locked);
            }
        })
    };
    if let Some(path) = crate::dev_env_os("HIDAY_FAKE_LOCK_FILE") {
        std::thread::spawn(move || loop {
            if let Ok(text) = std::fs::read_to_string(&path) {
                report(text.trim() == "1");
            }
            std::thread::sleep(Duration::from_secs(1));
        });
        return true;
    }
    let Ok(bus) = zbus::blocking::Connection::session() else { return false };
    let mut watching = false;
    // GNOME's, and the freedesktop one KDE, XFCE and others provide.
    for name in ["org.gnome.ScreenSaver", "org.freedesktop.ScreenSaver"] {
        let rule = zbus::MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .sender(name)
            .and_then(|b| b.interface(name))
            .and_then(|b| b.member("ActiveChanged"))
            .map(|b| b.build());
        let Ok(rule) = rule else { continue };
        let Ok(signals) = zbus::blocking::MessageIterator::for_match_rule(rule, &bus, Some(8)) else { continue };
        watching = true;
        let report = report.clone();
        std::thread::spawn(move || {
            for message in signals.flatten() {
                if let Ok(active) = message.body().deserialize::<bool>() {
                    report(active);
                }
            }
        });
    }
    watching
}

#[cfg(target_os = "linux")]
pub use focus::*;

/// Which window is in front, on Linux: X11 for Xorg sessions and every
/// XWayland client; AT-SPI `window:activate` for Wayland-native windows.
#[cfg(target_os = "linux")]
mod focus {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt, Window};
    use x11rb::rust_connection::RustConnection;

    use crate::capture::{AtspiFailure, Focus, SourceState};

    /// The focused X11 window, read directly from the X protocol — what
    /// Electron's `x11-window-tracker.ts` does, without the native addon
    /// whose prebuilt binary needed glibc 2.38.
    pub struct X11Focus {
        display: Arc<Display>,
        /// A read that hasn't come back: the server has hung.
        stuck: Arc<AtomicBool>,
    }

    struct Display {
        conn: RustConnection,
        root: Window,
        active_window: Atom,
        net_wm_name: Atom,
        /// Lost with the connection: the X server went away, or the socket
        /// broke. Every read after fails the same way, so the source is down,
        /// not "no window in front".
        lost: std::sync::atomic::AtomicBool,
    }

    /// A window closed mid-read answers BadWindow, an error about one request:
    /// the next read is fine. A broken connection isn't.
    pub(crate) fn connection_lost(error: &x11rb::errors::ReplyError) -> bool {
        matches!(error, x11rb::errors::ReplyError::ConnectionError(_))
    }

    impl X11Focus {
        /// `None` when no X display answers — ordinary on Wayland without XWayland.
        pub fn connect() -> Option<Self> {
            Self::connect_to(None)
        }

        pub(crate) fn connect_to(display: Option<&str>) -> Option<Self> {
            let (stuck, name) = (Arc::default(), display.map(str::to_owned));
            let display = crate::os::answered_within(crate::os::X11_TIMEOUT, &stuck, move || Display::open(name.as_deref()))??;
            Some(Self { display: Arc::new(display), stuck })
        }

        pub fn state(&self) -> SourceState {
            if self.display.lost.load(Ordering::SeqCst) || self.stuck.load(Ordering::SeqCst) {
                SourceState::Down
            } else {
                SourceState::Up
            }
        }

        /// `None` when no X11 window has focus — on Wayland, a native one
        /// does — or the server isn't answering.
        pub fn read(&self) -> Option<Focus> {
            let display = self.display.clone();
            crate::os::answered_within(crate::os::X11_TIMEOUT, &self.stuck, move || display.read())?
        }
    }

    impl Display {
        fn open(display: Option<&str>) -> Option<Self> {
            let (conn, screen) = x11rb::connect(display).ok()?;
            let root = conn.setup().roots.get(screen)?.root;
            let atom = |name: &str| conn.intern_atom(false, name.as_bytes()).ok()?.reply().ok().map(|r| r.atom);
            let active_window = atom("_NET_ACTIVE_WINDOW")?;
            let net_wm_name = atom("_NET_WM_NAME")?;
            Some(Self { conn, root, active_window, net_wm_name, lost: false.into() })
        }

        fn property(&self, window: Window, atom: Atom, long_length: u32) -> Option<Vec<u8>> {
            let reply = self
                .conn
                .get_property(false, window, atom, AtomEnum::ANY, 0, long_length)
                .map_err(x11rb::errors::ReplyError::from)
                .and_then(|cookie| cookie.reply());
            let reply = match reply {
                Ok(reply) => reply,
                Err(e) => {
                    if connection_lost(&e) && !self.lost.swap(true, std::sync::atomic::Ordering::SeqCst) {
                        eprintln!("X11 window tracking stopped: the connection to the display was lost ({e})");
                    }
                    return None;
                }
            };
            (!reply.value.is_empty()).then_some(reply.value)
        }

        fn string(&self, window: Window, atom: Atom) -> String {
            self.property(window, atom, 1000)
                .map(|v| String::from_utf8_lossy(&v).trim_end_matches('\0').to_owned())
                .unwrap_or_default()
        }

        fn read(&self) -> Option<Focus> {
            if self.lost.load(std::sync::atomic::Ordering::SeqCst) {
                return None;
            }
            let active = self.property(self.root, self.active_window, 1)?;
            let window = u32::from_ne_bytes(active.get(..4)?.try_into().ok()?);
            if window == 0 {
                return None;
            }
            // `_NET_WM_NAME`, else the legacy `WM_NAME` older toolkits set.
            let mut title = self.string(window, self.net_wm_name);
            if title.is_empty() {
                title = self.string(window, AtomEnum::WM_NAME.into());
            }
            // WM_CLASS is "instance\0class\0"; the class names the app.
            let class = self.property(window, AtomEnum::WM_CLASS.into(), 1000).unwrap_or_default();
            let app_name = String::from_utf8_lossy(&class)
                .split('\0')
                .filter(|p| !p.is_empty())
                .last()
                .unwrap_or_default()
                .to_owned();
            (!app_name.is_empty() || !title.is_empty()).then_some(Focus { app_name, title })
        }
    }

    /// The last window AT-SPI saw activated, kept up to date by a listener
    /// thread. `last()` is `None` until the first activation this session.
    #[derive(Clone)]
    pub struct AtspiFocus {
        last: Arc<Mutex<Option<Focus>>>,
        state: Arc<Mutex<SourceState>>,
        failure: Arc<Mutex<Option<AtspiFailure>>>,
    }

    impl AtspiFocus {
        /// Why it's down, once it is.
        pub fn failure(&self) -> Option<AtspiFailure> {
            *self.failure.lock().unwrap_or_else(|e| e.into_inner())
        }
        pub fn last(&self) -> Option<Focus> {
            self.last.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
        pub fn state(&self) -> SourceState {
            *self.state.lock().unwrap_or_else(|e| e.into_inner())
        }
    }

    /// Starts listening. Never fails the caller: a missing accessibility
    /// service just leaves the state `Down`.
    pub fn start_atspi_focus() -> AtspiFocus {
        let focus = AtspiFocus { last: Arc::default(), state: Arc::new(Mutex::new(SourceState::Starting)), failure: Arc::default() };
        let thread_focus = focus.clone();
        std::thread::spawn(move || {
            if let Err(e) = listen(&thread_focus) {
                eprintln!("AT-SPI window tracking unavailable: {e}");
                let refused = matches!(&e, zbus::Error::Failure(why) if why == crate::atspi::LISTENER_REFUSED);
                *thread_focus.failure.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(if refused { AtspiFailure::ListenerRefused } else { AtspiFailure::NotRunning });
                *thread_focus.state.lock().unwrap_or_else(|e| e.into_inner()) = SourceState::Down;
            }
        });
        focus
    }

    fn listen(focus: &AtspiFocus) -> zbus::Result<()> {
        use crate::atspi;
        let (bus, _) = atspi::connect()?;
        let signals = atspi::window_activations(&bus)?;
        *focus.state.lock().unwrap_or_else(|e| e.into_inner()) = SourceState::Up;

        // Events only report a change: the window already in front when we
        // start would stay unknown until the first switch — an hour in one
        // native Wayland app, say. Ask the tree once, on the side.
        {
            let (bus, focus) = (bus.clone(), focus.clone());
            std::thread::spawn(move || {
                let Some(found) = active_window(&bus) else { return };
                let mut last = focus.last.lock().unwrap_or_else(|e| e.into_inner());
                // A real activation that arrived meanwhile is newer.
                if last.is_none() {
                    *last = Some(found);
                }
            });
        }

        for message in signals {
            let Ok(message) = message else { continue };
            let header = message.header();
            let (Some(sender), Some(path)) = (header.sender(), header.path()) else { continue };
            let app_name = atspi::name(&bus, sender.as_str(), atspi::APP_ROOT);
            let title = atspi::name(&bus, sender.as_str(), path.as_str());
            if std::env::var_os("HIDAY_DEBUG_FOCUS").is_some() {
                eprintln!("atspi activate: {app_name:?}");
            }
            *focus.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(Focus { app_name, title });
        }
        Ok(())
    }

    /// The window already in front, by name.
    fn active_window(bus: &zbus::blocking::Connection) -> Option<Focus> {
        use crate::atspi;
        let (win_bus, win_path) = atspi::active_window(bus)?;
        let app_name = atspi::name(bus, &win_bus, atspi::APP_ROOT);
        let title = atspi::name(bus, &win_bus, &win_path);
        if std::env::var_os("HIDAY_DEBUG_FOCUS").is_some() {
            eprintln!("atspi initially active: {app_name:?}");
        }
        Some(Focus { app_name, title })
    }
}

/// How long an X server may take. It answers in under a millisecond; one that
/// has hung would otherwise hold up whoever asked for good.
#[cfg(target_os = "linux")]
const X11_TIMEOUT: Duration = Duration::from_secs(2);

/// `ask`'s answer, or `None` when it takes longer than `limit`. A thread
/// that got stuck is left there and `stuck` set, so nobody else is sent
/// after it until it comes back. Callers at the same time don't get in each
/// other's way.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn answered_within<T: Send + 'static>(limit: Duration, stuck: &Arc<AtomicBool>, ask: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    if stuck.load(Ordering::SeqCst) {
        return None;
    }
    let (send, answer) = std::sync::mpsc::channel();
    let finished = Arc::new(Mutex::new(false));
    let (thread_finished, thread_stuck) = (finished.clone(), stuck.clone());
    std::thread::spawn(move || {
        let _ = send.send(ask());
        let mut finished = thread_finished.lock().unwrap_or_else(|e| e.into_inner());
        *finished = true;
        thread_stuck.store(false, Ordering::SeqCst);
    });
    let answer = answer.recv_timeout(limit).ok();
    if answer.is_none() {
        // Under the lock: one that finished just now isn't stuck.
        let finished = finished.lock().unwrap_or_else(|e| e.into_inner());
        if !*finished {
            stuck.store(true, Ordering::SeqCst);
        }
    }
    answer
}

#[cfg(test)]
mod timeout_tests {
    use super::*;

    #[test]
    fn a_hung_source_costs_one_wait_and_answers_again_once_it_recovers() {
        let stuck = Arc::new(AtomicBool::new(false));
        let limit = Duration::from_millis(50);
        assert_eq!(answered_within(Duration::from_secs(5), &stuck, || 7), Some(7));
        let (release, held) = std::sync::mpsc::channel::<()>();
        assert_eq!(answered_within(limit, &stuck, move || held.recv().is_ok()), None);
        assert_eq!(answered_within(limit, &stuck, || true), None, "not asked again while one is stuck");
        release.send(()).unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while stuck.load(Ordering::SeqCst) && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(answered_within(Duration::from_secs(5), &stuck, || 8), Some(8));
    }
}

#[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
pub fn system_idle() -> Option<Duration> {
    None
}

/// Seconds since the last input. `HIDAY_FAKE_IDLE_FILE` (a test hook,
/// off unless set) reads them from a file instead of the OS.
pub fn idle_seconds() -> Option<u64> {
    if let Some(path) = crate::dev_env_os("HIDAY_FAKE_IDLE_FILE") {
        return std::fs::read_to_string(path).ok()?.trim().parse().ok();
    }
    system_idle().map(|d| d.as_secs())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    /// Needs Xvfb (`apt install xvfb`), which this test starts and kills:
    /// `hiday_core-* --ignored --exact os::tests::x11_connection_loss_marks_the_source_down`.
    #[test]
    #[ignore]
    #[cfg(target_os = "linux")]
    fn x11_connection_loss_marks_the_source_down() {
        use crate::capture::SourceState;
        let mut server = std::process::Command::new("Xvfb").arg(":93").stderr(std::process::Stdio::null()).spawn().expect("Xvfb");
        let focus = (0..50)
            .find_map(|_| {
                std::thread::sleep(std::time::Duration::from_millis(100));
                super::X11Focus::connect_to(Some(":93"))
            })
            .expect("Xvfb answers");
        assert_eq!(focus.read(), None, "no window manager, so nothing in front");
        assert_eq!(focus.state(), SourceState::Up);
        server.kill().unwrap();
        server.wait().unwrap();
        assert_eq!(focus.read(), None);
        assert_eq!(focus.state(), SourceState::Down, "a dead connection is a source down, not an empty desktop");
    }

    /// Run under a private bus, with HIDAY_LOCK_EMITTER naming a script
    /// that owns org.gnome.ScreenSaver, emits true, true, false — and a
    /// stranger (another name) emitting true, which must be ignored:
    /// `dbus-run-session -- hiday_core-* --ignored screen_lock`.
    #[test]
    #[ignore]
    fn screen_lock_follows_the_screensaver_only_and_reports_changes_once() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        assert!(super::watch_screen_lock(move |locked| record.lock().unwrap().push(locked)));
        let emitter = std::env::var("HIDAY_LOCK_EMITTER").expect("HIDAY_LOCK_EMITTER");
        assert!(std::process::Command::new("python3").arg(emitter).status().unwrap().success());
        std::thread::sleep(std::time::Duration::from_millis(500));
        assert_eq!(*seen.lock().unwrap(), vec![true, false]);
    }

    /// Needs a desktop session: `cargo test -p hiday-core -- --ignored`.
    /// Under `dbus-run-session` (no Mutter) it exercises the X11 fallback.
    #[test]
    #[ignore]
    fn reads_idle_time_from_the_running_session() {
        let idle = super::system_idle().expect("no idle source in this session");
        println!("system idle: {idle:?}");
    }
}
