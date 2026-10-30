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
