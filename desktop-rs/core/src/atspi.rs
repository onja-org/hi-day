//! The accessibility bus (AT-SPI2), for the two things that read it: the
//! window tracker (which app is in front, on Wayland) and the URL side-car
//! (the address bar's text). The counterpart of `resolvers/linux/atspi.ts`.
#![cfg(target_os = "linux")]

use std::time::Duration;

use zbus::blocking::Connection;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

const A11Y_BUS: &str = "org.a11y.Bus";
const A11Y_BUS_PATH: &str = "/org/a11y/bus";
pub const REGISTRY: &str = "org.a11y.atspi.Registry";
const REGISTRY_PATH: &str = "/org/a11y/atspi/registry";
pub const APP_ROOT: &str = "/org/a11y/atspi/accessible/root";
pub const WINDOW_EVENTS: &str = "org.a11y.atspi.Event.Window";
const ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const TEXT: &str = "org.a11y.atspi.Text";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
pub const WINDOW_ACTIVATE: &str = "window:activate";
/// Registered for, never acted on: snap-confined Chromium browsers emit no
/// `window:activate` to a client registered for that alone, and do once
/// object events are registered too (`ENABLING_EVENTS` in atspi.ts).
pub const ENABLING_EVENTS: [&str; 4] =
    ["object:state-changed", "object:state-changed:focused", "object:state-changed:active", "window:deactivate"];
/// No single call may stall a walk for longer: a hung app is ordinary.
const CALL_TIMEOUT: Duration = Duration::from_secs(1);
/// AtspiStateType bits, in the first u32 of GetState.
pub const STATE_ACTIVE: u32 = 1;
pub const STATE_FOCUSED: u32 = 12;
/// Browser chrome is tens of nodes wide; a page's content can be thousands.
const MAX_ENUMERATED_CHILDREN: i32 = 128;

/// The one failure that isn't "the service isn't there".
pub const LISTENER_REFUSED: &str = "the accessibility registry did not record a window:activate listener";

/// The accessibility bus. Turns on the session-wide flag that makes
/// already-running apps emit window events (never turned back off: a
/// screen reader may depend on it), then connects with a per-call timeout.
pub fn connect() -> zbus::Result<(Connection, String)> {
    let session = Connection::session()?;
    if let Err(e) = session.call_method(
        Some(A11Y_BUS),
        A11Y_BUS_PATH,
        Some(PROPERTIES),
        "Set",
        &("org.a11y.Status", "IsEnabled", zbus::zvariant::Value::from(true)),
    ) {
        eprintln!("could not enable the accessibility bridge: {e}");
    }
    let address: String = session.call_method(Some(A11Y_BUS), A11Y_BUS_PATH, Some(A11Y_BUS), "GetAddress", &())?.body().deserialize()?;
    let bus = zbus::blocking::connection::Builder::address(address.as_str())?.method_timeout(CALL_TIMEOUT).build()?;
    Ok((bus, address))
}

/// `RegisterEvent`'s signature differs across at-spi2-core versions
/// (`sass`, `sas`, `s`), and 2.44 replies OK to registrations it drops —
/// so each attempt is checked against `GetRegisteredEvents`.
pub fn register(bus: &Connection, event: &str) -> bool {
    let no_props: Vec<&str> = Vec::new();
    let attempts: [&dyn Fn() -> zbus::Result<zbus::message::Message>; 3] = [
        &|| bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "RegisterEvent", &(event, &no_props, "")),
        &|| bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "RegisterEvent", &(event, &no_props)),
        &|| bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "RegisterEvent", &(event,)),
    ];
    attempts.iter().any(|attempt| attempt().is_ok() && registered(bus, event))
}

fn registered(bus: &Connection, event: &str) -> bool {
    let Some(me) = bus.unique_name().map(|n| n.to_string()) else { return true };
    let Ok(reply) = bus.call_method(Some(REGISTRY), REGISTRY_PATH, Some(REGISTRY), "GetRegisteredEvents", &()) else {
        return true; // an older registry that can't say gets the benefit of the doubt
    };
    reply
        .body()
        .deserialize::<Vec<(String, String)>>()
        .map(|events| events.iter().any(|(who, what)| *who == me && what.to_lowercase().starts_with(event)))
        .unwrap_or(true)
}

/// Registers `window:activate` (and the enabling events) and returns an
/// iterator over activations; `Err` when the registry recorded nothing.
pub fn window_activations(bus: &Connection) -> zbus::Result<zbus::blocking::MessageIterator> {
    let rule = zbus::MatchRule::builder().msg_type(zbus::message::Type::Signal).interface(WINDOW_EVENTS)?.member("Activate")?.build();
    let signals = zbus::blocking::MessageIterator::for_match_rule(rule, bus, Some(64))?;
    // AT-SPI only emits to registered listeners: AddMatch alone gets nothing.
    if !register(bus, WINDOW_ACTIVATE) {
        return Err(zbus::Error::Failure(LISTENER_REFUSED.into()));
    }
    for event in ENABLING_EVENTS {
        register(bus, event);
    }
    Ok(signals)
}

fn property(bus: &Connection, dest: &str, path: &str, name: &str) -> Option<OwnedValue> {
    bus.call_method(Some(dest), path, Some(PROPERTIES), "Get", &(ACCESSIBLE, name)).ok()?.body().deserialize::<OwnedValue>().ok()
}

pub fn name(bus: &Connection, dest: &str, path: &str) -> String {
    property(bus, dest, path, "Name").and_then(|v| String::try_from(v).ok()).unwrap_or_default()
}

pub fn role_name(bus: &Connection, dest: &str, path: &str) -> Option<String> {
    bus.call_method(Some(dest), path, Some(ACCESSIBLE), "GetRoleName", &()).ok()?.body().deserialize().ok()
}

pub fn state_has(bus: &Connection, dest: &str, path: &str, bit: u32) -> Option<bool> {
    let state: Vec<u32> = bus.call_method(Some(dest), path, Some(ACCESSIBLE), "GetState", &()).ok()?.body().deserialize().ok()?;
    Some(state.first().is_some_and(|bits| bits & (1 << bit) != 0))
}

pub fn text(bus: &Connection, dest: &str, path: &str) -> Option<String> {
    bus.call_method(Some(dest), path, Some(TEXT), "GetText", &(0i32, -1i32)).ok()?.body().deserialize().ok()
}

/// The window whose state includes ACTIVE — the one in front — as (owning
/// app's bus name, window path). Events only report changes, so this is
/// how a reader learns about the window already in front when it starts.
pub fn active_window(bus: &Connection) -> Option<(String, String)> {
    for (app_bus, app_path) in children(bus, REGISTRY, APP_ROOT) {
        // GNOME's frame painter for X11 windows marks itself active
        // whenever an X11 window is; it's never the app in front.
        if name(bus, &app_bus, APP_ROOT) == "mutter-x11-frames" {
            continue;
        }
        for (win_bus, win_path) in children(bus, &app_bus, app_path.as_str()) {
            if state_has(bus, &win_bus, win_path.as_str(), STATE_ACTIVE) == Some(true) {
                return Some((win_bus, win_path.to_string()));
            }
        }
    }
    None
}

/// A node's children, by whichever call returns them all: `GetChildren`
/// under-reports (Firefox answers with one `menu` for a frame whose
/// ChildCount is 32, omitting the tool bars the address bar lives in), so
/// when it's short each child is fetched by index instead.
pub fn children(bus: &Connection, dest: &str, path: &str) -> Vec<(String, OwnedObjectPath)> {
    let listed: Vec<(String, OwnedObjectPath)> = bus
        .call_method(Some(dest), path, Some(ACCESSIBLE), "GetChildren", &())
        .ok()
        .and_then(|r| r.body().deserialize().ok())
        .unwrap_or_default();
    let count = property(bus, dest, path, "ChildCount").and_then(|v| i32::try_from(v).ok()).unwrap_or(0);
    if count as usize <= listed.len() {
        return listed;
    }
    (0..count.min(MAX_ENUMERATED_CHILDREN))
        .filter_map(|i| {
            bus.call_method(Some(dest), path, Some(ACCESSIBLE), "GetChildAtIndex", &(i,))
                .ok()?
                .body()
                .deserialize::<(String, OwnedObjectPath)>()
                .ok()
        })
        // A hole in the middle isn't the end: chrome hides items rather than renumbering.
        .filter(|(_, p)| !p.as_str().is_empty() && p.as_str() != "/org/a11y/atspi/null")
        .collect()
}
