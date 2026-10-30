//! What the operating system knows: how long since the last input, and
//! when the machine is about to sleep or shut down. Linux only so far.

use std::time::Duration;

#[cfg(target_os = "linux")]
pub use linux::*;

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::sync::OnceLock;

    const MUTTER_IDLE: &str = "org.gnome.Mutter.IdleMonitor";
    const MUTTER_IDLE_CORE: &str = "/org/gnome/Mutter/IdleMonitor/Core";

    fn session_bus() -> Option<&'static zbus::blocking::Connection> {
        static BUS: OnceLock<Option<zbus::blocking::Connection>> = OnceLock::new();
        BUS.get_or_init(|| zbus::blocking::Connection::session().ok()).as_ref()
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
        use x11rb::connection::Connection;
        use x11rb::protocol::screensaver::ConnectionExt;
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let info = conn.screensaver_query_info(root).ok()?.reply().ok()?;
        Some(Duration::from_millis(u64::from(info.ms_since_user_input)))
    }

    /// Time since the last keyboard/mouse input, or `None` when no source
    /// works (a non-GNOME Wayland session without XWayland, say).
    pub fn system_idle() -> Option<Duration> {
        mutter_idle().or_else(x11_idle)
    }

    #[derive(Debug, Clone, Copy, PartialEq)]
    pub enum PowerEvent {
        /// About to sleep. Runs while a logind delay lock holds the sleep
        /// back, so the handler's stop is written before the machine goes.
        Sleeping,
        Woke,
        /// About to power off or reboot (also held back by the delay lock).
        ShuttingDown,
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
                .call("Inhibit", &(what, "Hi Day", "Stopping the timer before the machine sleeps", "delay"))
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
                        .call("Inhibit", &("sleep", "Hi Day", "Stopping the timer before the machine sleeps", "delay"))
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

#[cfg(target_os = "linux")]
pub use focus::*;

/// Which window is in front, on Linux: X11 for Xorg sessions and every
/// XWayland client; AT-SPI `window:activate` for Wayland-native windows.
#[cfg(target_os = "linux")]
mod focus {
    use std::sync::{Arc, Mutex};

    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt, Window};
    use x11rb::rust_connection::RustConnection;

    use crate::capture::{Focus, SourceState};

    /// The focused X11 window, read directly from the X protocol — what
    /// Electron's `x11-window-tracker.ts` does, without the native addon
    /// whose prebuilt binary needed glibc 2.38.
    pub struct X11Focus {
        conn: RustConnection,
        root: Window,
        active_window: Atom,
        net_wm_name: Atom,
    }

    impl X11Focus {
        /// `None` when no X display answers — ordinary on Wayland without XWayland.
        pub fn connect() -> Option<Self> {
            let (conn, screen) = x11rb::connect(None).ok()?;
            let root = conn.setup().roots.get(screen)?.root;
            let atom = |name: &str| conn.intern_atom(false, name.as_bytes()).ok()?.reply().ok().map(|r| r.atom);
            let active_window = atom("_NET_ACTIVE_WINDOW")?;
            let net_wm_name = atom("_NET_WM_NAME")?;
            Some(Self { conn, root, active_window, net_wm_name })
        }

        fn property(&self, window: Window, atom: Atom, long_length: u32) -> Option<Vec<u8>> {
            let reply = self
                .conn
                .get_property(false, window, atom, AtomEnum::ANY, 0, long_length)
                .ok()?
                .reply()
                .ok()?;
            (!reply.value.is_empty()).then_some(reply.value)
        }

        fn string(&self, window: Window, atom: Atom) -> String {
            self.property(window, atom, 1000)
                .map(|v| String::from_utf8_lossy(&v).trim_end_matches('\0').to_owned())
                .unwrap_or_default()
        }

        /// `None` when no X11 window has focus — on Wayland, a native one does.
        pub fn read(&self) -> Option<Focus> {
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

    const A11Y_BUS: &str = "org.a11y.Bus";
    const A11Y_BUS_PATH: &str = "/org/a11y/bus";
    const REGISTRY: &str = "org.a11y.atspi.Registry";
    const REGISTRY_PATH: &str = "/org/a11y/atspi/registry";
    const APP_ROOT: &str = "/org/a11y/atspi/accessible/root";
    const WINDOW_EVENTS: &str = "org.a11y.atspi.Event.Window";
    const WINDOW_ACTIVATE: &str = "window:activate";
    /// Registered for, never acted on: snap-confined Chromium browsers emit
    /// no `window:activate` to a client registered for that alone, and do
    /// once object events are registered too (measured in the Electron
    /// agent — see `ENABLING_EVENTS` in `resolvers/linux/atspi.ts`).
    const ENABLING_EVENTS: [&str; 4] =
        ["object:state-changed", "object:state-changed:focused", "object:state-changed:active", "window:deactivate"];

    /// The last window AT-SPI saw activated, kept up to date by a listener
    /// thread. `last()` is `None` until the first activation this session.
    #[derive(Clone)]
    pub struct AtspiFocus {
        last: Arc<Mutex<Option<Focus>>>,
        state: Arc<Mutex<SourceState>>,
    }

    impl AtspiFocus {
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
        let focus = AtspiFocus { last: Arc::default(), state: Arc::new(Mutex::new(SourceState::Starting)) };
        let thread_focus = focus.clone();
        std::thread::spawn(move || {
            if let Err(e) = listen(&thread_focus) {
                eprintln!("AT-SPI window tracking unavailable: {e}");
                *thread_focus.state.lock().unwrap_or_else(|e| e.into_inner()) = SourceState::Down;
            }
        });
        focus
    }

    fn listen(focus: &AtspiFocus) -> zbus::Result<()> {
        let session = zbus::blocking::Connection::session()?;
        // Ordinary, already-running apps only emit window events once the
        // session-wide flag is on. Never turned back off: a screen reader
        // may depend on it.
        if let Err(e) = session.call_method(
            Some(A11Y_BUS),
            A11Y_BUS_PATH,
            Some("org.freedesktop.DBus.Properties"),
            "Set",
            &("org.a11y.Status", "IsEnabled", zbus::zvariant::Value::from(true)),
        ) {
            eprintln!("could not enable the accessibility bridge: {e}");
        }
        let address: String =
            session.call_method(Some(A11Y_BUS), A11Y_BUS_PATH, Some(A11Y_BUS), "GetAddress", &())?.body().deserialize()?;
        let bus = zbus::blocking::connection::Builder::address(address.as_str())?.build()?;

        let rule = zbus::MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface(WINDOW_EVENTS)?
            .member("Activate")?
            .build();
        let signals = zbus::blocking::MessageIterator::for_match_rule(rule, &bus, Some(64))?;

        // AT-SPI only emits to registered listeners: AddMatch alone gets nothing.
        if !register(&bus, WINDOW_ACTIVATE) {
            return Err(zbus::Error::Failure("the accessibility registry did not record a window:activate listener".into()));
        }
        for event in ENABLING_EVENTS {
            register(&bus, event);
        }
        *focus.state.lock().unwrap_or_else(|e| e.into_inner()) = SourceState::Up;

        // Events only report a change: the window already in front when we
        // start would stay unknown until the first switch — an hour in one
        // native Wayland app, say. Ask the tree once, on the side.
        {
            let (address, focus) = (address.clone(), focus.clone());
            std::thread::spawn(move || {
                let Some(found) = active_window(&address) else { return };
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
            let app_name = accessible_name(&bus, sender.as_str(), APP_ROOT);
            let title = accessible_name(&bus, sender.as_str(), path.as_str());
            if std::env::var_os("HIDAY_DEBUG_FOCUS").is_some() {
                eprintln!("atspi activate: {app_name:?} — {title:?}");
            }
            *focus.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(Focus { app_name, title });
        }
        Ok(())
    }

    /// `RegisterEvent`'s signature differs across at-spi2-core versions
    /// (`sass`, `sas`, `s`), and 2.44 replies OK to registrations it drops —
    /// so each attempt is checked against `GetRegisteredEvents`.
    fn register(bus: &zbus::blocking::Connection, event: &str) -> bool {
        let no_props: Vec<&str> = Vec::new();
        let attempts: [&dyn Fn() -> zbus::Result<zbus::message::Message>; 3] = [
            &|| bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "RegisterEvent", &(event, &no_props, "")),
            &|| bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "RegisterEvent", &(event, &no_props)),
            &|| bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "RegisterEvent", &(event,)),
        ];
        for attempt in attempts {
            if attempt().is_ok() && registered(bus, event) {
                return true;
            }
        }
        false
    }

    fn registered(bus: &zbus::blocking::Connection, event: &str) -> bool {
        let Some(me) = bus.unique_name().map(|n| n.to_string()) else { return true };
        let Ok(reply) = bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "GetRegisteredEvents", &()) else {
            // An older registry that can't say gets the benefit of the doubt.
            return true;
        };
        reply
            .body()
            .deserialize::<Vec<(String, String)>>()
            .map(|events| events.iter().any(|(who, what)| *who == me && what.to_lowercase().starts_with(event)))
            .unwrap_or(true)
    }

    /// The window whose state includes ACTIVE, from the desktop's apps
    /// down one level. Its own connection with a short timeout: one hung
    /// application mustn't stall the scan.
    fn active_window(address: &str) -> Option<Focus> {
        const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
        const STATE_ACTIVE: u32 = 1; // AtspiStateType ATSPI_STATE_ACTIVE
        let bus = zbus::blocking::connection::Builder::address(address)
            .ok()?
            .method_timeout(std::time::Duration::from_secs(1))
            .build()
            .ok()?;
        let children = |dest: &str, path: &str| -> Vec<(String, zbus::zvariant::OwnedObjectPath)> {
            bus.call_method(Some(dest), path, Some(ACCESSIBLE), "GetChildren", &())
                .ok()
                .and_then(|r| r.body().deserialize().ok())
                .unwrap_or_default()
        };
        for (app_bus, app_path) in children(REGISTRY, APP_ROOT) {
            // GNOME's frame painter for X11 windows marks itself active
            // whenever an X11 window is; it's never the app in front.
            if accessible_name(&bus, &app_bus, APP_ROOT) == "mutter-x11-frames" {
                continue;
            }
            for (win_bus, win_path) in children(&app_bus, app_path.as_str()) {
                let state: Vec<u32> = bus
                    .call_method(Some(win_bus.as_str()), win_path.as_str(), Some(ACCESSIBLE), "GetState", &())
                    .ok()
                    .and_then(|r| r.body().deserialize().ok())
                    .unwrap_or_default();
                if state.first().is_some_and(|bits| bits & (1 << STATE_ACTIVE) != 0) {
                    let app_name = accessible_name(&bus, &win_bus, APP_ROOT);
                    let title = accessible_name(&bus, &win_bus, win_path.as_str());
                    if std::env::var_os("HIDAY_DEBUG_FOCUS").is_some() {
                        eprintln!("atspi initially active: {app_name:?}");
                    }
                    return Some(Focus { app_name, title });
                }
            }
        }
        None
    }

    fn accessible_name(bus: &zbus::blocking::Connection, sender: &str, path: &str) -> String {
        bus.call_method(
            Some(sender),
            path,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &("org.a11y.atspi.Accessible", "Name"),
        )
        .ok()
        .and_then(|reply| reply.body().deserialize::<zbus::zvariant::OwnedValue>().ok())
        .and_then(|value| String::try_from(value).ok())
        .unwrap_or_default()
    }
}

#[cfg(not(target_os = "linux"))]
pub fn system_idle() -> Option<Duration> {
    None
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    /// Needs a desktop session: `cargo test -p hiday-core -- --ignored`.
    /// Under `dbus-run-session` (no Mutter) it exercises the X11 fallback.
    #[test]
    #[ignore]
    fn reads_idle_time_from_the_running_session() {
        let idle = super::system_idle().expect("no idle source in this session");
        println!("system idle: {idle:?}");
    }
}
