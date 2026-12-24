//! Desktop notifications on Linux (`org.freedesktop.Notifications`), all
//! over one session-bus connection of our own.
//!
//! One connection because GNOME's relay (`org.gnome.Shell.Notifications`)
//! ties each notification to the connection that sent it: its signals —
//! `ActivationToken`, `ActionInvoked`, `NotificationClosed` — go to that
//! connection only, and a `CloseNotification` from any other is refused
//! as "Invalid notification ID". The connection is opened, and its signals
//! subscribed to, before the first `Notify`.
//!
//! A click carries an XDG activation token (GNOME sends `ActivationToken`
//! just before `ActionInvoked`): it's what lets a Wayland window come
//! forward, and is handed to the click's callback.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};

const SERVICE: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";

type OnClick = Box<dyn FnOnce(Option<String>) + Send>;

struct Waiting {
    token: Option<String>,
    on_click: OnClick,
}

/// The notifications shown and not yet clicked or closed, by id.
fn waiting() -> MutexGuard<'static, HashMap<u32, Waiting>> {
    static WAITING: LazyLock<Mutex<HashMap<u32, Waiting>>> = LazyLock::new(Default::default);
    WAITING.lock().unwrap_or_else(|e| e.into_inner())
}

fn connection() -> Option<&'static zbus::blocking::Connection> {
    static CONNECTION: OnceLock<Option<zbus::blocking::Connection>> = OnceLock::new();
    CONNECTION
        .get_or_init(|| {
            let conn = zbus::blocking::Connection::session().ok()?;
            let rule = zbus::MatchRule::builder()
                .msg_type(zbus::message::Type::Signal)
                .interface(SERVICE)
                .ok()?
                .path(PATH)
                .ok()?
                .build();
            let signals = zbus::blocking::MessageIterator::for_match_rule(rule, &conn, Some(64)).ok()?;
            std::thread::Builder::new().name("notifications".into()).spawn(move || listen(signals)).ok()?;
            Some(conn)
        })
        .as_ref()
}

fn listen(signals: zbus::blocking::MessageIterator) {
    for message in signals.flatten() {
        let header = message.header();
        let Some(member) = header.member() else { continue };
        let body = message.body();
        match member.as_str() {
            "ActivationToken" => {
                if let Ok((id, token)) = body.deserialize::<(u32, String)>() {
                    if let Some(shown) = waiting().get_mut(&id) {
                        shown.token = Some(token);
                    }
                }
            }
            "ActionInvoked" => {
                if let Ok((id, action)) = body.deserialize::<(u32, String)>() {
                    let clicked = if action == "default" { waiting().remove(&id) } else { None };
                    if let Some(shown) = clicked {
                        (shown.on_click)(shown.token);
                    }
                }
            }
            "NotificationClosed" => {
                if let Ok((id, _reason)) = body.deserialize::<(u32, u32)>() {
                    waiting().remove(&id);
                }
            }
            _ => {}
        }
    }
}

/// Shows a notification whose click (its default action, labelled
/// `action`) calls `on_click` with the click's activation token, if the
/// desktop sent one. Returns its id, or `None` with no notification server.
pub fn show(app: &str, title: &str, body: &str, action: &str, on_click: impl FnOnce(Option<String>) + Send + 'static) -> Option<u32> {
    let conn = connection()?;
    let hints: HashMap<&str, zbus::zvariant::Value> = HashMap::new();
    let reply = conn
        .call_method(Some(SERVICE), PATH, Some(SERVICE), "Notify", &(app, 0u32, "", title, body, vec!["default", action], hints, -1i32))
        .ok()?;
    let id: u32 = reply.body().deserialize().ok()?;
    waiting().insert(id, Waiting { token: None, on_click: Box::new(on_click) });
    Some(id)
}

/// Takes a notification back off the desktop's list. Gone already is fine.
pub fn close(id: u32) {
    if let Some(conn) = connection() {
        let _ = conn.call_method(Some(SERVICE), PATH, Some(SERVICE), "CloseNotification", &(id,));
    }
    waiting().remove(&id);
}
