//! `hiday --resolver` on macOS — the counterpart of Electron's
//! `resolvers/darwin/` side-car and its Swift Firefox helper, in one process.
//!
//! - Focus: NSWorkspace's frontmost app, polled every 1.5 s (Electron asked
//!   System Events through osascript, which cost an Automation prompt for
//!   System Events itself; NSWorkspace needs none). A change is a new pid.
//! - Chromium-family browsers and Safari: AppleScript through `osascript`,
//!   the scripts verbatim from `scripts.ts`, killed after 1.2 s. Each
//!   browser asks once for Automation permission.
//! - Firefox: its address bar through Accessibility (the Swift helper's
//!   walk, ported), which needs the Accessibility permission.
//!
//! Written and type-checked on Linux only: needs a run on a real Mac. The
//! parsing and classification (not the OS calls) are tested everywhere.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

#[cfg(target_os = "macos")]
use std::io::{BufRead, Read as _};
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};
#[cfg(target_os = "macos")]
use std::sync::mpsc;
#[cfg(target_os = "macos")]
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[cfg(target_os = "macos")]
use std::time::Instant;

use serde_json::Value;
#[cfg(target_os = "macos")]
use serde_json::json;

#[cfg(target_os = "macos")]
use super::protocol::{parse_request_line, Request};
#[cfg(target_os = "macos")]
use super::sidecar::{send, Out};

const FOCUS_POLL: Duration = Duration::from_millis(1500);
const OSASCRIPT_DEADLINE: Duration = Duration::from_millis(1200);

#[cfg(target_os = "macos")]
#[derive(Clone, Debug, PartialEq)]
struct Focused {
    pid: i32,
    name: String,
    bundle_id: String,
    title: String,
}

/// The registry entry for a bundle id (`lookupBrowser(registry, 'darwin', …)`),
/// falling back to `chromium-generic`.
fn registry_entry(bundle_id: &str) -> Value {
    let registry: Value = serde_json::from_str(include_str!("data/browser-registry.json")).unwrap_or_default();
    let Some(entries) = registry.as_object() else { return Value::Null };
    entries
        .values()
        .find(|e| e.pointer("/match/darwin").and_then(Value::as_str) == Some(bundle_id))
        .or_else(|| entries.get("chromium-generic"))
        .cloned()
        .unwrap_or(Value::Null)
}

fn private_markers() -> Vec<String> {
    let markers: Value = serde_json::from_str(include_str!("data/firefox-private-markers.json")).unwrap_or_default();
    markers["markers"].as_array().map(|m| m.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}

#[cfg(target_os = "macos")]
pub fn run(out: Out) -> std::io::Result<()> {
    send(&out, json!({ "ev": "ready", "platform": "darwin", "caps": ["focus", "url", "private"] }));
    let last: Arc<Mutex<Option<Focused>>> = Arc::default();

    // Resolves, one at a time, off the stdin reader so pings are answered meanwhile.
    let (resolves, queue) = mpsc::channel::<(u64, i64)>();
    {
        let (out, last) = (out.clone(), last.clone());
        std::thread::spawn(move || {
            for (id, pid) in queue {
                let focused = last.lock().unwrap_or_else(|e| e.into_inner()).clone();
                send(&out, resolve(id, pid, focused.as_ref()));
            }
        });
    }
    {
        let out = out.clone();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if line.trim().is_empty() {
                    continue;
                }
                match parse_request_line(&line) {
                    Some(Request::Ping { id }) => send(&out, json!({ "id": id, "ok": true })),
                    Some(Request::Resolve { id, pid, .. }) => {
                        let _ = resolves.send((id, pid));
                    }
                    None => eprintln!("resolver: ignored a malformed request"),
                }
            }
            // The app closed our stdin: it's gone or stopped us.
            std::process::exit(0);
        });
    }

    // Focus, on the main thread: NSWorkspace updates from its run loop.
    loop {
        crate::mac::spin_run_loop();
        if let Some(app) = crate::mac::frontmost() {
            let changed = last.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|f| f.pid) != Some(app.pid);
            if changed {
                let title = if crate::mac::screen_recording_granted() { crate::mac::window_title(app.pid) } else { String::new() };
                let focused = Focused { pid: app.pid, name: app.name, bundle_id: app.bundle_id, title };
                send(
                    &out,
                    json!({ "ev": "focus", "pid": focused.pid, "hwnd": 0, "app": focused.name, "title": focused.title, "ts": crate::tracker::local_now_ms() }),
                );
                *last.lock().unwrap_or_else(|e| e.into_inner()) = Some(focused);
            }
        }
        std::thread::sleep(FOCUS_POLL);
    }
}

#[cfg(target_os = "macos")]
fn failure(id: u64, code: &str, message: &str) -> Value {
    json!({ "id": id, "ok": false, "message": format!("[{code}] {message}") })
}

#[cfg(target_os = "macos")]
fn resolve(id: u64, pid: i64, focused: Option<&Focused>) -> Value {
    let Some(focused) = focused.filter(|f| i64::from(f.pid) == pid) else {
        return failure(id, "focus-mismatch", "Resolve request does not match the currently focused app.");
    };
    let started = Instant::now();
    let entry = registry_entry(&focused.bundle_id);
    let outcome = if entry["family"] == "gecko" { firefox::read(focused.pid) } else { apple_events(&entry) };
    match outcome {
        Ok(read) => json!({
            "id": id,
            "ok": true,
            "url": read.url,
            "title": read.title,
            "browser": focused.name,
            "private": read.private,
            "source": read.source,
            "confidence": read.confidence,
            "ms": started.elapsed().as_millis() as i64,
        }),
        Err((code, message)) => failure(id, code, &message),
    }
}

#[cfg(target_os = "macos")]
struct Reading {
    url: String,
    title: String,
    private: Option<bool>,
    source: &'static str,
    confidence: &'static str,
}

type Failure = (&'static str, String);

// --- Apple Events (apple-events.ts, scripts.ts, errors.ts) -----------------------------------

/// AppleScript only resolves an app's dictionary against a literal name,
/// so the name is written into the script, quoted.
fn applescript_literal(name: &str) -> String {
    name.replace('\\', "\\\\").replace('"', "\\\"")
}

fn chromium_script(app: &str) -> String {
    let app = applescript_literal(app);
    format!(
        r#"on run argv
  tell application "System Events"
    if not (exists process "{app}") then
      error "not-running"
    end if
    set isFrontmost to frontmost of process "{app}"
  end tell
  if not isFrontmost then
    error "not-frontmost"
  end if
  tell application "{app}"
    if (count of windows) = 0 then
      error "no-window"
    end if
    set w to front window
    set theURL to URL of active tab of w
    set theTitle to title of active tab of w
    set theMode to mode of w
  end tell
  return theURL & tab & theTitle & tab & theMode
end run"#
    )
}

const SAFARI_SCRIPT: &str = r#"on run argv
  tell application "System Events"
    if not (exists process "Safari") then
      error "not-running"
    end if
    set isFrontmost to frontmost of process "Safari"
  end tell
  if not isFrontmost then
    error "not-frontmost"
  end if
  tell application "Safari"
    if (count of windows) = 0 then
      error "no-window"
    end if
    set w to front window
    set theURL to URL of current tab of w
    set theTitle to name of current tab of w
  end tell
  return theURL & tab & theTitle
end run"#;

/// errors.ts's `classifyAppleEventsFailure`, in its order.
pub(crate) fn classify(stderr: &str, timed_out: bool) -> Failure {
    if timed_out {
        return ("timeout", "osascript did not complete within the deadline.".into());
    }
    let text = stderr.trim();
    let lower = text.to_lowercase();
    if text.contains("-1743") || lower.contains("not authorized to send apple events") {
        return ("consent-denied", "Automation permission for this browser has not been granted.".into());
    }
    for (marker, message) in [
        ("not-running", "The target application is not running."),
        ("not-frontmost", "The target application is not the frontmost app."),
        ("no-window", "The target application has no open window."),
    ] {
        if text.contains(marker) {
            return (marker_code(marker), message.into());
        }
    }
    if text.contains("-1708") || lower.contains("doesn't understand") || lower.contains("doesn’t understand") {
        return ("unsupported-dictionary", "The target application does not support the expected AppleScript commands.".into());
    }
    eprintln!("[osascript-unclassified] {text}");
    ("unknown", if text.is_empty() { "osascript failed with no output on stderr.".into() } else { text.to_owned() })
}

fn marker_code(marker: &str) -> &'static str {
    match marker {
        "not-running" => "not-running",
        "not-frontmost" => "not-frontmost",
        _ => "no-window",
    }
}

#[cfg(target_os = "macos")]
/// Runs a script, killed at the deadline.
fn osascript(script: &str) -> Result<String, Failure> {
    let mut child = Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| ("unknown", format!("Could not run osascript: {e}")))?;
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if started.elapsed() < OSASCRIPT_DEADLINE => std::thread::sleep(Duration::from_millis(10)),
            _ => break None,
        }
    };
    let Some(status) = status else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(classify("", true));
    };
    let (mut stdout, mut stderr) = (String::new(), String::new());
    if let Some(mut s) = child.stdout.take() {
        let _ = s.read_to_string(&mut stdout);
    }
    if let Some(mut s) = child.stderr.take() {
        let _ = s.read_to_string(&mut stderr);
    }
    if status.success() { Ok(stdout) } else { Err(classify(&stderr, false)) }
}

/// "url<TAB>title…<TAB>mode": the title may itself hold tabs.
pub(crate) fn parse_chromium(stdout: &str) -> Option<(String, String, bool)> {
    let fields: Vec<&str> = stdout.trim_end().split('\t').collect();
    if fields.len() < 3 {
        return None;
    }
    let mode = fields[fields.len() - 1];
    Some((fields[0].to_owned(), fields[1..fields.len() - 1].join("\t"), mode == "incognito"))
}

pub(crate) fn parse_safari(stdout: &str) -> Option<(String, String)> {
    let fields: Vec<&str> = stdout.trim_end().split('\t').collect();
    if fields.len() < 2 {
        return None;
    }
    Some((fields[0].to_owned(), fields[1..].join("\t")))
}

#[cfg(target_os = "macos")]
fn apple_events(entry: &Value) -> Result<Reading, Failure> {
    let Some(app) = entry["darwinAppName"].as_str() else {
        return Err(("unsupported-browser", "No Apple Events app name mapped for this browser.".into()));
    };
    if entry["family"] == "webkit" {
        let stdout = osascript(SAFARI_SCRIPT)?;
        let (url, title) = parse_safari(&stdout).ok_or_else(|| ("unknown", format!("Unexpected Safari output shape: {stdout:?}")))?;
        // Safari's private windows can't be told apart: unknown, never "no".
        return Ok(Reading { url, title, private: None, source: "apple-events", confidence: "exact" });
    }
    let stdout = osascript(&chromium_script(app))?;
    let (url, title, private) =
        parse_chromium(&stdout).ok_or_else(|| ("unknown", format!("Unexpected chromium-family output shape: {stdout:?}")))?;
    Ok(Reading { url, title, private: Some(private), source: "apple-events", confidence: "exact" })
}

// --- Firefox through Accessibility (firefox-ax-helper's main.swift) ----------------------------

#[cfg(target_os = "macos")]
mod firefox {
    use super::{private_markers, Failure, Reading};
    use objc2_core_foundation::{kCFBooleanTrue, CFArray, CFRetained, CFString, CFType};
    use std::ffi::c_void;
    use std::ptr::NonNull;

    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXUIElementCreateApplication(pid: i32) -> *mut c_void;
        fn AXUIElementCopyAttributeValue(element: *const c_void, attribute: &CFString, value: *mut *const c_void) -> i32;
        fn AXUIElementSetAttributeValue(element: *const c_void, attribute: &CFString, value: *const c_void) -> i32;
        fn AXUIElementSetMessagingTimeout(element: *const c_void, seconds: f32) -> i32;
    }

    const MAX_DEPTH: usize = 6;

    fn attribute(element: &CFType, name: &str) -> Option<CFRetained<CFType>> {
        let mut value: *const c_void = std::ptr::null();
        // SAFETY: element is a live AXUIElement; on success `value` is a +1 reference we take over.
        let status = unsafe { AXUIElementCopyAttributeValue(element as *const CFType as *const c_void, &CFString::from_str(name), &mut value) };
        if status != 0 {
            return None;
        }
        // SAFETY: a Copy-rule result, owned by us from here.
        NonNull::new(value as *mut CFType).map(|v| unsafe { CFRetained::from_raw(v) })
    }

    fn string(element: &CFType, name: &str) -> Option<String> {
        attribute(element, name)?.downcast_ref::<CFString>().map(|s| s.to_string())
    }

    fn children(element: &CFType) -> Vec<CFRetained<CFType>> {
        let Some(value) = attribute(element, "AXChildren") else { return Vec::new() };
        let Ok(array) = value.downcast::<CFArray>() else { return Vec::new() };
        // SAFETY: AXChildren is an array of AXUIElements, all CFTypes.
        let array: CFRetained<CFArray<CFType>> = unsafe { CFRetained::cast_unchecked(array) };
        array.to_vec()
    }

    fn descendants(element: &CFType, roles: &[&str], depth: usize, found: &mut Vec<CFRetained<CFType>>) {
        if depth > MAX_DEPTH {
            return;
        }
        for child in children(element) {
            if string(&child, "AXRole").is_some_and(|r| roles.contains(&r.as_str())) {
                found.push(child.clone());
            }
            descendants(&child, roles, depth + 1, found);
        }
    }

    /// The first non-empty combo box or text field inside a toolbar.
    fn address_value(window: &CFType) -> Option<String> {
        let mut toolbars = Vec::new();
        descendants(window, &["AXToolbar"], 0, &mut toolbars);
        for toolbar in toolbars {
            let mut fields = Vec::new();
            descendants(&toolbar, &["AXComboBox", "AXTextField"], 0, &mut fields);
            if let Some(value) = fields.iter().filter_map(|f| string(f, "AXValue")).find(|v| !v.is_empty()) {
                return Some(value);
            }
        }
        None
    }

    pub fn read(pid: i32) -> Result<Reading, Failure> {
        // SAFETY: no arguments.
        if !unsafe { AXIsProcessTrusted() } {
            return Err(("permission-denied", "Accessibility permission has not been granted.".into()));
        }
        // SAFETY: a +1 AXUIElement for the pid, owned from here.
        let app = NonNull::new(unsafe { AXUIElementCreateApplication(pid) } as *mut CFType)
            .map(|a| unsafe { CFRetained::from_raw(a) })
            .ok_or_else(|| ("no-window", "Firefox has no focused window.".to_owned()))?;
        let raw = &*app as *const CFType as *const c_void;
        // SAFETY: setting attributes on a live element; true is a static CFBoolean.
        unsafe {
            // A hung Firefox mustn't hang the reader past the manager's deadline.
            AXUIElementSetMessagingTimeout(raw, 0.5);
            if let Some(yes) = kCFBooleanTrue {
                let yes = yes as *const _ as *const c_void;
                // Firefox builds its accessibility tree only when asked like this.
                AXUIElementSetAttributeValue(raw, &CFString::from_str("AXEnhancedUserInterface"), yes);
                AXUIElementSetAttributeValue(raw, &CFString::from_str("AXManualAccessibility"), yes);
            }
        }
        let window = attribute(&app, "AXFocusedWindow").ok_or_else(|| ("no-window", "Firefox has no focused window.".to_owned()))?;
        let title = string(&window, "AXTitle").ok_or_else(|| ("no-window", "Could not read the window title.".to_owned()))?;
        let value = address_value(&window)
            .or_else(|| {
                std::thread::sleep(std::time::Duration::from_millis(400));
                address_value(&window)
            })
            .ok_or_else(|| ("field-not-found", "Could not locate the address bar field in the toolbar.".to_owned()))?;
        let private = private_markers().iter().any(|m| title.contains(m.as_str()));
        Ok(Reading { url: value, title, private: Some(private), source: "ax", confidence: "displayed" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_what_the_scripts_return() {
        assert_eq!(parse_chromium("https://a.example/x\tA\ttitle\tincognito\n"), Some(("https://a.example/x".into(), "A\ttitle".into(), true)));
        assert_eq!(parse_chromium("https://a.example\tT\tnormal"), Some(("https://a.example".into(), "T".into(), false)));
        assert_eq!(parse_chromium("only\ttwo"), None);
        assert_eq!(parse_safari("https://b.example\tB"), Some(("https://b.example".into(), "B".into())));
    }

    #[test]
    fn classifies_osascript_failures_as_electron_does() {
        assert_eq!(classify("", true).0, "timeout");
        assert_eq!(classify("execution error: Not authorized to send Apple events to Google Chrome. (-1743)", false).0, "consent-denied");
        assert_eq!(classify("execution error: not-frontmost (-2700)", false).0, "not-frontmost");
        assert_eq!(classify("Google Chrome got an error: … doesn't understand the “mode” message. (-1708)", false).0, "unsupported-dictionary");
        assert_eq!(classify("something else", false).0, "unknown");
    }

    #[test]
    fn finds_browsers_by_bundle_id() {
        assert_eq!(registry_entry("com.google.Chrome")["darwinAppName"], "Google Chrome");
        assert_eq!(registry_entry("org.mozilla.firefox")["family"], "gecko");
        assert_eq!(registry_entry("com.apple.TextEdit")["darwinAppName"], Value::Null);
        assert!(chromium_script("Bra\"ve").contains("process \"Bra\\\"ve\""));
    }
}
