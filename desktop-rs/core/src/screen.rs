//! Which screens are connected, and whether they're locked: what a Wayland
//! screen-capture grant depends on. The Electron agent's `screen-setup.ts`
//! and `screen-lock.ts`.
//!
//! GNOME remembers a ScreenCast choice as one particular screen. Tried while
//! that screen is gone (the lid closed on a monitor, another desk's monitor)
//! it shows the picker and forgets the choice for good, even once the screen
//! is back. Tried while the screen is locked, it shows the picker too, and
//! its portal has crashed doing it. So a choice is kept per screen setup and
//! only tried in its own, and never behind a lock screen.

/// A monitor as GNOME describes it: the port, and the identity its EDID gives.
#[derive(Debug, Clone, PartialEq)]
pub struct Monitor {
    pub connector: String,
    pub vendor: String,
    pub product: String,
    pub serial: String,
}

/// Laptop panels and cheap monitors report no serial, or zeros.
fn has_serial(serial: &str) -> bool {
    let s = serial.trim();
    let digits = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")).unwrap_or(s);
    !digits.chars().all(|c| c == '0')
}

/// The setup as the monitors in it, by maker, model and serial, so a monitor
/// is the same one whichever port it's plugged into. Where there's no serial
/// (a laptop's own panel, twin monitors that report none) the port stands in.
pub fn monitor_setup_key(monitors: &[Monitor]) -> String {
    let mut parts: Vec<String> = monitors
        .iter()
        .map(|m| format!("{} {} {}", m.vendor, m.product, if has_serial(&m.serial) { m.serial.clone() } else { format!("port {}", m.connector) }))
        .collect();
    parts.sort();
    format!("monitors:{}", parts.join("+"))
}

/// The setup by screen names and sizes, off GNOME: Electron's
/// `screenSetupKey`, with the compositor's names. The port is part of the
/// name, as nothing here gives a serial to tell two alike apart by.
#[cfg(target_os = "linux")]
pub fn output_setup_key(outputs: &[crate::wayland::Output]) -> String {
    let mut parts: Vec<String> = outputs
        .iter()
        .map(|o| {
            let label = [&o.make, &o.model, &o.name].into_iter().map(|p| p.trim()).filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" ");
            format!("{}:{}x{}", if label.is_empty() { "unnamed" } else { &label }, o.width, o.height)
        })
        .collect();
    parts.sort();
    format!("screens:{}", parts.join("+"))
}

/// Where neither GNOME nor the compositor lists the screens: one setup,
/// under a key of its own, so it never stands for a real one.
pub const UNKNOWN_SETUP: &str = "default";

/// The key for the screens shown now.
#[cfg(target_os = "linux")]
pub fn current_setup_key() -> String {
    match gnome_monitors() {
        Some(monitors) if !monitors.is_empty() => monitor_setup_key(&monitors),
        _ => match crate::wayland::outputs() {
            Some(outputs) if !outputs.is_empty() => output_setup_key(&outputs),
            _ => UNKNOWN_SETUP.to_owned(),
        },
    }
}

#[cfg(not(target_os = "linux"))]
pub fn current_setup_key() -> String {
    UNKNOWN_SETUP.to_owned()
}

#[cfg(target_os = "linux")]
const ANSWER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);

/// The monitors GNOME is showing now: its logical monitors, not every one
/// connected, since a closed lid leaves the laptop's panel connected but
/// off. `None` off GNOME (no `org.gnome.Mutter.DisplayConfig`).
#[cfg(target_os = "linux")]
pub fn gnome_monitors() -> Option<Vec<Monitor>> {
    use std::collections::HashMap;
    use zbus::zvariant::OwnedValue;
    type Ids = (String, String, String, String);
    type Mode = (String, i32, i32, f64, f64, Vec<f64>, HashMap<String, OwnedValue>);
    type Physical = (Ids, Vec<Mode>, HashMap<String, OwnedValue>);
    type Logical = (i32, i32, f64, u32, bool, Vec<Ids>, HashMap<String, OwnedValue>);
    let bus = zbus::blocking::connection::Builder::session().ok()?.method_timeout(ANSWER_TIMEOUT).build().ok()?;
    let reply = bus
        .call_method(
            Some("org.gnome.Mutter.DisplayConfig"),
            "/org/gnome/Mutter/DisplayConfig",
            Some("org.gnome.Mutter.DisplayConfig"),
            "GetCurrentState",
            &(),
        )
        .ok()?;
    let (_serial, _physical, logical, _props): (u32, Vec<Physical>, Vec<Logical>, HashMap<String, OwnedValue>) = reply.body().deserialize().ok()?;
    Some(
        logical
            .into_iter()
            .flat_map(|l| l.5)
            .map(|(connector, vendor, product, serial)| Monitor { connector, vendor, product, serial })
            .collect(),
    )
}

/// Calls `on_change` each time GNOME's monitors change (plugged, unplugged,
/// the lid closed), on a thread of its own, for as long as the session bus
/// is there. Off GNOME nothing says so on the bus: the screens are looked at
/// every 15 s, as often as Electron asks about its banner.
#[cfg(target_os = "linux")]
pub fn watch_monitor_changes(on_change: impl Fn() + Send + 'static) {
    std::thread::spawn(move || {
        if gnome_monitors().is_none() {
            let mut last = current_setup_key();
            loop {
                std::thread::sleep(std::time::Duration::from_secs(15));
                let now = current_setup_key();
                if now != last {
                    last = now;
                    on_change();
                }
            }
        }
        let Ok(bus) = zbus::blocking::Connection::session() else { return };
        let Ok(rule) = zbus::MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface("org.gnome.Mutter.DisplayConfig")
            .and_then(|r| r.member("MonitorsChanged"))
            .map(|r| r.build())
        else {
            return;
        };
        let Ok(signals) = zbus::blocking::MessageIterator::for_match_rule(rule, &bus, None) else { return };
        for _ in signals.flatten() {
            on_change();
        }
    });
}

/// Whether the session's screen is locked: logind's `LockedHint` on this
/// session (GNOME, KDE and most desktops that lock through logind),
/// `org.gnome.ScreenSaver` (GNOME's own, which answers even for an app
/// started outside the logind session) and `org.freedesktop.ScreenSaver`
/// (KDE, XFCE and others), asked at once. Locked if any says so; where none
/// can tell it counts as unlocked, so capture works as it did before.
#[cfg(target_os = "linux")]
pub fn locked() -> bool {
    use zbus::zvariant::OwnedValue;
    let logind = || -> Option<bool> {
        let bus = zbus::blocking::connection::Builder::system().ok()?.method_timeout(ANSWER_TIMEOUT).build().ok()?;
        let reply = bus
            .call_method(
                Some("org.freedesktop.login1"),
                "/org/freedesktop/login1/session/auto",
                Some("org.freedesktop.DBus.Properties"),
                "Get",
                &("org.freedesktop.login1.Session", "LockedHint"),
            )
            .ok()?;
        let value: OwnedValue = reply.body().deserialize().ok()?;
        bool::try_from(value).ok()
    };
    let screensaver = |name: &'static str, path: &'static str| {
        move || -> Option<bool> {
            let bus = zbus::blocking::connection::Builder::session().ok()?.method_timeout(ANSWER_TIMEOUT).build().ok()?;
            bus.call_method(Some(name), path, Some(name), "GetActive", &()).ok()?.body().deserialize::<bool>().ok()
        }
    };
    let gnome = screensaver("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver");
    let freedesktop = screensaver("org.freedesktop.ScreenSaver", "/org/freedesktop/ScreenSaver");
    std::thread::scope(|scope| {
        // A source that fails, however it fails, has no answer: never a crash.
        let ask = |query: Box<dyn FnOnce() -> Option<bool> + Send + std::panic::UnwindSafe>| move || crate::crash::catching(query).ok().flatten();
        let answers = [scope.spawn(ask(Box::new(logind))), scope.spawn(ask(Box::new(gnome))), scope.spawn(ask(Box::new(freedesktop)))];
        answers.into_iter().any(|a| a.join().ok().flatten() == Some(true))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor(connector: &str, vendor: &str, product: &str, serial: &str) -> Monitor {
        Monitor { connector: connector.into(), vendor: vendor.into(), product: product.into(), serial: serial.into() }
    }

    #[test]
    fn tells_monitors_apart_by_maker_model_and_serial_with_the_port_for_none() {
        let laptop = monitor("eDP-1", "LEN", "0x40ba", "0x00000000");
        let desk_a = monitor("HDMI-1", "DEL", "U2419H", "ABC123");
        let desk_b = monitor("HDMI-1", "DEL", "U2419H", "XYZ789");
        assert_eq!(monitor_setup_key(&[laptop.clone()]), "monitors:LEN 0x40ba port eDP-1");
        // Same size, same port, another desk: another setup.
        assert_ne!(monitor_setup_key(&[desk_a.clone()]), monitor_setup_key(&[desk_b]));
        // The same monitor on another port is the same setup, in any order.
        let moved = Monitor { connector: "DP-2".into(), ..desk_a.clone() };
        assert_eq!(monitor_setup_key(&[laptop.clone(), desk_a.clone()]), monitor_setup_key(&[moved, laptop]));
        assert!(!has_serial("0") && !has_serial("") && !has_serial("0x0000") && has_serial("0x01"));
    }

    /// Against this machine's GNOME, when there is one: the key reads, and
    /// the lock check answers without hanging.
    #[test]
    #[ignore]
    #[cfg(target_os = "linux")]
    fn reads_this_desktop() {
        eprintln!("setup: {}", current_setup_key());
        let started = std::time::Instant::now();
        eprintln!("locked: {} ({:?})", locked(), started.elapsed());
        assert!(started.elapsed() < std::time::Duration::from_secs(3));
    }
}
