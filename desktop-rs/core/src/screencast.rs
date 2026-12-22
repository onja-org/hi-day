//! Silent Wayland screenshots through the ScreenCast portal — the
//! counterpart of `screencast-portal.ts` and `wayland-silent-capture.ts`.
//!
//! The Screenshot portal plays GNOME's shutter sound on every capture.
//! ScreenCast doesn't: one interactive grant (a picker) returns a restore
//! token, and every later capture presents it and answers silently. A
//! frame is pulled from the PipeWire stream by GStreamer's `pipewiresrc`,
//! run as a subprocess as the Electron agent does, so nothing links
//! against PipeWire. Where it's missing, the Screenshot portal stays.
#![cfg(target_os = "linux")]

use std::collections::HashMap;
use std::path::Path;
use std::sync::{mpsc, OnceLock};
use std::time::{Duration, Instant};

use zbus::blocking::Connection;
use zbus::zvariant::{ObjectPath, OwnedObjectPath, OwnedValue, Value};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const SCREENCAST: &str = "org.freedesktop.portal.ScreenCast";
/// Restore tokens arrived in version 4.
const MIN_VERSION: u32 = 4;
const SOURCE_TYPE_MONITOR: u32 = 1;
const PERSIST_PERMANENT: u32 = 2;
const STEP_TIMEOUT: Duration = Duration::from_secs(10);
/// A person choosing in the picker.
const INTERACTIVE_TIMEOUT: Duration = Duration::from_secs(60);
/// A presented token answers in milliseconds; much longer means it showed
/// a picker after all, which a silent capture must never leave on screen.
const SILENT_TIMEOUT: Duration = Duration::from_secs(3);
const FRAME_TIMEOUT: Duration = Duration::from_secs(10);
/// From before tokens were kept per screen setup.
const LEGACY_TOKEN_KEY: &str = "waylandScreenCastToken";
/// One per screen setup (`screen::current_setup_key`): GNOME remembers a
/// choice as one particular screen, so each setup keeps its own.
const TOKENS_KEY: &str = "waylandScreenCastTokens";
/// Rejections in a row before a setup's choice is given up. One isn't
/// enough: GNOME answers a good token with the picker just after the lid
/// opens (its portal has crashed doing it), so dropping it on the first sent
/// the person back to "Grant Access" after every lid close. A token that's
/// really gone (the grant revoked, the monitor replaced) still goes after
/// three ticks.
const REJECTIONS_BEFORE_DROPPING: u32 = 3;

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Captured { jpeg: Vec<u8>, restore_token: Option<String> },
    /// The person dismissed the picker.
    Cancelled,
    /// A presented token wasn't honoured: it's spent.
    TokenRejected,
    Unavailable,
    /// `Some` when the session started and handed back a (new) token.
    Failed { restore_token: Option<Option<String>> },
}

// --- The stored token ----------------------------------------------------------

use crate::setup_state::read as read_state;

/// The remembered choice for one screen setup. Until one is saved under a
/// setup, the single token an earlier version kept answers for any: the
/// setup in use when the update lands is the likeliest to be its own.
pub fn token(data_dir: &Path, setup: &str) -> Option<String> {
    let state = read_state(data_dir);
    let found = match state.get(TOKENS_KEY).filter(|t| t.is_object()) {
        Some(tokens) => tokens.get(setup),
        None => state.get(LEGACY_TOKEN_KEY),
    };
    found?.as_str().map(str::to_owned).filter(|t| !t.is_empty())
}

fn save_token(data_dir: &Path, setup: &str, token: Option<&str>) {
    crate::setup_state::update(data_dir, |state| {
    let mut tokens = state.get(TOKENS_KEY).filter(|t| t.is_object()).cloned().unwrap_or_else(|| serde_json::json!({}));
    match token {
        Some(t) => tokens[setup] = t.into(),
        None => {
            if let Some(fields) = tokens.as_object_mut() {
                fields.remove(setup);
            }
        }
    }
    state[TOKENS_KEY] = tokens;
    crate::setup_state::remove(state, LEGACY_TOKEN_KEY);
    });
}

// --- What a capture and a grant do with the token ---------------------------------

/// Rejections in a row, per screen setup like the tokens themselves.
pub type Rejections = std::sync::Mutex<HashMap<String, u32>>;

/// A silent capture, if this screen setup was granted: only its own choice
/// is tried, since one made for a screen not connected would show the
/// picker and GNOME would then forget it. Each answer may carry a fresh
/// token (kept); one rejected three ticks in a row is dropped so the grant
/// is asked for again.
pub fn capture_silently(data_dir: &Path, setup: &str) -> Option<Vec<u8>> {
    capture_with(data_dir, setup, available(), rejections(), screencast)
}

fn rejections() -> &'static Rejections {
    static REJECTIONS: OnceLock<Rejections> = OnceLock::new();
    REJECTIONS.get_or_init(Rejections::default)
}

fn capture_with(data_dir: &Path, setup: &str, available: bool, rejections: &Rejections, cast: impl Fn(Option<&str>) -> Outcome) -> Option<Vec<u8>> {
    let token = token(data_dir, setup)?;
    if !available {
        return None;
    }
    let outcome = cast(Some(&token));
    let mut rejections = rejections.lock().unwrap_or_else(|e| e.into_inner());
    match outcome {
        Outcome::Captured { jpeg, restore_token } => {
            rejections.remove(setup);
            save_token(data_dir, setup, restore_token.as_deref());
            Some(jpeg)
        }
        Outcome::TokenRejected => {
            let count = rejections.entry(setup.to_owned()).or_default();
            *count += 1;
            if *count >= REJECTIONS_BEFORE_DROPPING {
                rejections.remove(setup);
                save_token(data_dir, setup, None);
            }
            None
        }
        // Never started: the old token still stands.
        Outcome::Failed { restore_token: Some(t) } => {
            save_token(data_dir, setup, t.as_deref());
            None
        }
        _ => None,
    }
}

#[derive(Debug, PartialEq)]
pub enum Grant {
    Granted(Vec<u8>),
    Cancelled,
    Unavailable,
}

/// The one interactive step, only ever from a click: the picker, then a
/// token every later capture in this screen setup presents.
pub fn grant(data_dir: &Path, setup: &str) -> Grant {
    grant_with(data_dir, setup, available(), rejections(), screencast)
}

fn grant_with(data_dir: &Path, setup: &str, available: bool, rejections: &Rejections, cast: impl Fn(Option<&str>) -> Outcome) -> Grant {
    if !available {
        return Grant::Unavailable;
    }
    let outcome = cast(None);
    // A fresh choice: the old one's rejections don't count against it.
    if matches!(outcome, Outcome::Captured { restore_token: Some(_), .. } | Outcome::Failed { restore_token: Some(Some(_)) }) {
        rejections.lock().unwrap_or_else(|e| e.into_inner()).remove(setup);
    }
    match outcome {
        Outcome::Cancelled => Grant::Cancelled,
        Outcome::Captured { jpeg, restore_token: Some(t) } => {
            save_token(data_dir, setup, Some(&t));
            Grant::Granted(jpeg)
        }
        // Granted and remembered, but no frame this time: kept for the ticks.
        Outcome::Failed { restore_token: Some(Some(t)) } => {
            save_token(data_dir, setup, Some(&t));
            Grant::Unavailable
        }
        _ => Grant::Unavailable,
    }
}

// --- The portal ------------------------------------------------------------------

/// GStreamer's `pipewiresrc` is there and the portal hands out restore tokens.
pub fn available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        run("gst-inspect-1.0", &["--exists", "pipewiresrc"], Duration::from_secs(5))
            && Connection::session().ok().and_then(|bus| version(&bus)).is_some_and(|v| v >= MIN_VERSION)
    })
}

fn version(bus: &Connection) -> Option<u32> {
    let reply = bus
        .call_method(Some(PORTAL), PORTAL_PATH, Some("org.freedesktop.DBus.Properties"), "Get", &(SCREENCAST, "version"))
        .ok()?;
    u32::try_from(reply.body().deserialize::<OwnedValue>().ok()?).ok()
}

type Results = HashMap<String, OwnedValue>;

/// Calls a portal method and waits for its Request's Response. The answer
/// comes on a path derived from our name and the token, so it's listened
/// for before asking.
fn request<B>(bus: &Connection, method: &str, body: &B, token: &str, wait: Duration) -> Option<(u32, Results)>
where
    B: serde::Serialize + zbus::zvariant::DynamicType,
{
    let sender = bus.unique_name()?.trim_start_matches(':').replace('.', "_");
    let path = format!("/org/freedesktop/portal/desktop/request/{sender}/{token}");
    let rule = zbus::MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface("org.freedesktop.portal.Request")
        .ok()?
        .member("Response")
        .ok()?
        .path(path.as_str())
        .ok()?
        .build();
    let responses = zbus::blocking::MessageIterator::for_match_rule(rule, bus, Some(4)).ok()?;
    let (answered, answer) = mpsc::channel();
    std::thread::spawn(move || {
        for message in responses.flatten() {
            if let Ok(response) = message.body().deserialize::<(u32, Results)>() {
                let _ = answered.send(response);
                return;
            }
        }
    });
    bus.call_method(Some(PORTAL), PORTAL_PATH, Some(SCREENCAST), method, body).ok()?;
    answer.recv_timeout(wait).ok()
}

fn new_token() -> String {
    format!("hiday{}", rand::random::<u32>())
}

fn text(results: &Results, key: &str) -> Option<String> {
    let value = results.get(key)?.clone();
    String::try_from(value.clone()).ok().or_else(|| OwnedObjectPath::try_from(value).ok().map(|p| p.to_string()))
}

/// One capture: a session, its source (the monitor, or whatever the token
/// restores), a start, one frame, and the session closed again.
pub fn screencast(restore_token: Option<&str>) -> Outcome {
    let Ok(bus) = Connection::session() else { return Outcome::Unavailable };
    if version(&bus).is_none_or(|v| v < MIN_VERSION) {
        return Outcome::Unavailable;
    }
    let token = new_token();
    let mut options: HashMap<&str, Value> = HashMap::new();
    options.insert("handle_token", Value::from(token.as_str()));
    let session_token = new_token();
    options.insert("session_handle_token", Value::from(session_token.as_str()));
    let Some((0, created)) = request(&bus, "CreateSession", &(options,), &token, STEP_TIMEOUT) else {
        return Outcome::Failed { restore_token: None };
    };
    let Some(session) = text(&created, "session_handle").and_then(|s| ObjectPath::try_from(s).ok().map(OwnedObjectPath::from)) else {
        return Outcome::Failed { restore_token: None };
    };
    let outcome = in_session(&bus, &session, restore_token);
    let _ = bus.call_method(Some(PORTAL), session.as_str(), Some("org.freedesktop.portal.Session"), "Close", &());
    outcome
}

fn in_session(bus: &Connection, session: &OwnedObjectPath, restore_token: Option<&str>) -> Outcome {
    let interactive = restore_token.is_none();
    let token = new_token();
    let mut options: HashMap<&str, Value> = HashMap::new();
    options.insert("handle_token", Value::from(token.as_str()));
    options.insert("types", Value::from(SOURCE_TYPE_MONITOR));
    options.insert("multiple", Value::from(false));
    options.insert("persist_mode", Value::from(PERSIST_PERMANENT));
    if let Some(restore) = restore_token {
        options.insert("restore_token", Value::from(restore));
    }
    if !matches!(request(bus, "SelectSources", &(session, options), &token, STEP_TIMEOUT), Some((0, _))) {
        return Outcome::Failed { restore_token: None };
    }
    let token = new_token();
    let mut options: HashMap<&str, Value> = HashMap::new();
    options.insert("handle_token", Value::from(token.as_str()));
    let wait = if interactive { INTERACTIVE_TIMEOUT } else { SILENT_TIMEOUT };
    let started = match request(bus, "Start", &(session, "", options), &token, wait) {
        Some((0, results)) => results,
        _ if !interactive => return Outcome::TokenRejected,
        Some((code, _)) if code != 1 => return Outcome::Failed { restore_token: None },
        // 1 is the picker dismissed; no answer at all counts the same.
        _ => return Outcome::Cancelled,
    };
    let new_restore = text(&started, "restore_token");
    let node = started
        .get("streams")
        .cloned()
        .and_then(|v| <Vec<(u32, HashMap<String, OwnedValue>)>>::try_from(v).ok())
        .and_then(|streams| streams.first().map(|(node, _)| *node));
    let Some(node) = node else { return Outcome::Failed { restore_token: Some(new_restore) } };
    match grab_frame(node) {
        Some(jpeg) => Outcome::Captured { jpeg, restore_token: new_restore },
        None => Outcome::Failed { restore_token: Some(new_restore) },
    }
}

/// One frame of the stream, as JPEG, via GStreamer.
fn grab_frame(node: u32) -> Option<Vec<u8>> {
    let dir = tempfile_dir()?;
    let file = dir.join("frame.png");
    let ok = run(
        "gst-launch-1.0",
        &[
            "-q",
            "pipewiresrc",
            &format!("path={node}"),
            "always-copy=true",
            "!",
            "videoconvert",
            "!",
            "pngenc",
            "snapshot=true",
            "!",
            "filesink",
            &format!("location={}", file.display()),
        ],
        FRAME_TIMEOUT,
    );
    let png = ok.then(|| std::fs::read(&file).ok()).flatten();
    let _ = std::fs::remove_dir_all(&dir);
    crate::screenshot::png_to_jpeg(&png?)
}

/// A private directory for the frame: it's the person's screen.
fn tempfile_dir() -> Option<std::path::PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(format!("hiday-screencast-{}", rand::random::<u64>()));
    std::fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
    Some(dir)
}

/// Runs `command` to completion within `timeout`; `true` on success.
fn run(command: &str, args: &[&str], timeout: Duration) -> bool {
    let Ok(mut child) = std::process::Command::new(command)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg() -> Vec<u8> {
        vec![0xff, 0xd8]
    }

    const LAPTOP: &str = "monitors:LEN 0x40ba port eDP-1";
    const DESK: &str = "monitors:DEL U2419H ABC123";

    #[test]
    fn a_capture_needs_a_grant_and_keeps_the_newest_token() {
        let dir = tempfile::tempdir().unwrap();
        let r = Rejections::default();
        assert_eq!(capture_with(dir.path(), LAPTOP, true, &r, |_| panic!("no grant, no portal call")), None);
        save_token(dir.path(), LAPTOP, Some("t1"));
        let got = capture_with(dir.path(), LAPTOP, true, &r, |t| {
            assert_eq!(t, Some("t1"));
            Outcome::Captured { jpeg: jpeg(), restore_token: Some("t2".into()) }
        });
        assert_eq!(got, Some(jpeg()));
        assert_eq!(token(dir.path(), LAPTOP).as_deref(), Some("t2"));
    }

    #[test]
    fn each_screen_setup_keeps_its_own_choice_and_only_that_one_is_tried() {
        let dir = tempfile::tempdir().unwrap();
        let r = Rejections::default();
        save_token(dir.path(), LAPTOP, Some("laptop"));
        // The lid closed on a monitor never granted: no picker, the banner.
        assert_eq!(capture_with(dir.path(), DESK, true, &r, |_| panic!("another setup's token tried")), None);
        save_token(dir.path(), DESK, Some("desk"));
        assert_eq!(token(dir.path(), LAPTOP).as_deref(), Some("laptop"));
        assert_eq!(token(dir.path(), DESK).as_deref(), Some("desk"));
    }

    #[test]
    fn the_single_token_from_before_answers_for_any_setup_until_one_is_saved() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(crate::setup_state::FILE), r#"{"waylandScreenCastToken":"old","pendingAppStop":{"reason":"update"}}"#).unwrap();
        assert_eq!(token(dir.path(), DESK).as_deref(), Some("old"));
        save_token(dir.path(), DESK, Some("new"));
        assert_eq!(token(dir.path(), LAPTOP), None);
        let state = read_state(dir.path());
        assert!(state.get(LEGACY_TOKEN_KEY).is_none() && state["pendingAppStop"]["reason"] == "update");
    }

    #[test]
    fn a_token_is_dropped_only_after_three_rejections_in_a_row() {
        let dir = tempfile::tempdir().unwrap();
        let r = Rejections::default();
        save_token(dir.path(), LAPTOP, Some("t1"));
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::Failed { restore_token: None });
        assert_eq!(token(dir.path(), LAPTOP).as_deref(), Some("t1"));
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::TokenRejected);
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::TokenRejected);
        // Just after the lid opened: a success starts the count again.
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::Captured { jpeg: jpeg(), restore_token: Some("t2".into()) });
        for _ in 0..2 {
            capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::TokenRejected);
        }
        assert_eq!(token(dir.path(), LAPTOP).as_deref(), Some("t2"));
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::TokenRejected);
        assert_eq!(token(dir.path(), LAPTOP), None);
    }

    #[test]
    fn a_new_grant_starts_the_rejection_count_again() {
        let dir = tempfile::tempdir().unwrap();
        let r = Rejections::default();
        save_token(dir.path(), LAPTOP, Some("t1"));
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::TokenRejected);
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::TokenRejected);
        // The session started but handed back no token: the grant is gone.
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::Failed { restore_token: Some(None) });
        assert_eq!(token(dir.path(), LAPTOP), None);
        grant_with(dir.path(), LAPTOP, true, &r, |_| Outcome::Captured { jpeg: jpeg(), restore_token: Some("t2".into()) });
        capture_with(dir.path(), LAPTOP, true, &r, |_| Outcome::TokenRejected);
        assert_eq!(token(dir.path(), LAPTOP).as_deref(), Some("t2"), "one rejection after a fresh grant drops nothing");
    }

    #[test]
    fn granting_stores_the_token_and_returns_the_first_frame() {
        let dir = tempfile::tempdir().unwrap();
        let r = Rejections::default();
        assert_eq!(grant_with(dir.path(), LAPTOP, false, &r, |_| panic!()), Grant::Unavailable);
        assert_eq!(grant_with(dir.path(), LAPTOP, true, &r, |_| Outcome::Cancelled), Grant::Cancelled);
        assert_eq!(token(dir.path(), LAPTOP), None);
        let granted = grant_with(dir.path(), LAPTOP, true, &r, |t| {
            assert_eq!(t, None, "a grant always asks");
            Outcome::Captured { jpeg: jpeg(), restore_token: Some("t9".into()) }
        });
        assert_eq!(granted, Grant::Granted(jpeg()));
        assert_eq!(token(dir.path(), LAPTOP).as_deref(), Some("t9"));
    }

    /// Needs a GNOME Wayland session and a person to click Share in the
    /// picker: `hiday_core-* --ignored --nocapture live_`. Prints sizes and
    /// timings only; the frames are never written anywhere.
    #[test]
    #[ignore]
    fn live_grant_then_silent_captures() {
        let dir = tempfile::tempdir().unwrap();
        println!("silent capture available: {}", available());
        let started = Instant::now();
        let setup = crate::screen::current_setup_key();
        match grant(dir.path(), &setup) {
            Grant::Granted(jpeg) => println!("granted in {:?}: first frame {} bytes, {:?}", started.elapsed(), jpeg.len(), dimensions(&jpeg)),
            other => panic!("not granted: {other:?}"),
        }
        for i in 1..=3 {
            let started = Instant::now();
            let jpeg = capture_silently(dir.path(), &setup).expect("a silent capture");
            println!("silent capture {i}: {} bytes, {:?}, in {:?}", jpeg.len(), dimensions(&jpeg), started.elapsed());
        }
    }

    fn dimensions(jpeg: &[u8]) -> Option<(u32, u32)> {
        image::load_from_memory(jpeg).ok().map(|i| (i.width(), i.height()))
    }

    #[test]
    fn a_grant_with_no_frame_still_keeps_its_token_for_the_ticks() {
        let dir = tempfile::tempdir().unwrap();
        let r = grant_with(dir.path(), LAPTOP, true, &Rejections::default(), |_| Outcome::Failed { restore_token: Some(Some("t3".into())) });
        assert_eq!(r, Grant::Unavailable);
        assert_eq!(token(dir.path(), LAPTOP).as_deref(), Some("t3"));
    }
}
