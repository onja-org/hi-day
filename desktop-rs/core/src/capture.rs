//! Activity capture: what the organisation allows, which window is in
//! front, and the app events that become the web console's Apps tab.
//! Counterparts of `capture-settings-gate.ts`, `window-sampler.ts`,
//! `window-sample.ts`, `app-event-uploader.ts` and `app-capture-health.ts`.
//!
//! Capture only runs while the org's setting is on AND a timer is running
//! (Hubstaff-style: tracking follows being clocked in, not logged in).

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::api::{ApiClient, ApiError};
use crate::queue::{QueueSender, QueuedItem, SendOutcome};

/// As the Electron agent's `DEFAULT_WINDOW_SAMPLE_INTERVAL_MS`.
pub const WINDOW_SAMPLE_INTERVAL: Duration = Duration::from_secs(5);
pub const SETTINGS_POLL_INTERVAL: Duration = Duration::from_secs(15);
pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);
/// How long capture may act on settings it can't confirm: an admin who
/// switches capture off is owed an upper bound (docs/adr/0025).
pub const CAPTURE_TRUST_WINDOW: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// The backend's `MAX_EVENTS_PER_BATCH` is 1000; Electron sends 500.
const APP_EVENT_BATCH: usize = 500;
pub const APP_EVENT_KIND: &str = "app-event";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AppUrlTracking {
    #[default]
    Off,
    Apps,
    AppsUrls,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AllowedApps {
    /// Also what an older server that doesn't send it means: a missing
    /// field must never lock someone out of their own timer.
    #[default]
    All,
    DesktopOnly,
    MobileOnly,
}

/// `GET /device/capture-settings`, the fields this agent acts on so far.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CaptureSettings {
    pub window_tracking_enabled: bool,
    pub app_url_tracking: AppUrlTracking,
    pub allowed_apps: AllowedApps,
    pub screenshots_enabled: bool,
    pub screenshot_frequency_seconds: u32,
    /// "Record activity". Missing means **on** — wire compatibility, not
    /// the organisation default (off): it's absent only from a server or a
    /// cached copy that predates the setting, when activity was recorded
    /// for everyone. Never "correct" this to off.
    #[serde(default = "recorded_before_the_setting_existed")]
    pub activity_tracking_enabled: bool,
    /// Where the web app is, straight from the deployment: the tray's
    /// links into it. Absent from an older server.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_app_url: Option<String>,
    /// "You're not tracking time" reminders; off from an older server.
    pub reminders: crate::reminder::Settings,
}

fn recorded_before_the_setting_existed() -> bool {
    true
}

impl CaptureSettings {
    /// Window sampling runs on "apps" or "apps and URLs", as in Electron.
    pub fn tracks_apps(&self) -> bool {
        self.app_url_tracking != AppUrlTracking::Off
    }
}

/// The one setting that leaves this agent nothing to track. Mirrors the
/// web's `allowedAppsNotice`.
pub fn allowed_apps_notice(allowed: AllowedApps) -> Option<&'static str> {
    (allowed == AllowedApps::MobileOnly).then_some(
        "Your organisation now tracks time from the mobile app. Your timer has been stopped and you can't start one here.",
    )
}

// --- Window samples ----------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TitleUnavailableReason {
    /// macOS without Screen Recording.
    PermissionDenied,
    /// A Wayland-native window nothing could describe.
    NotExposed,
    /// The app named itself but hides its title (incognito, password managers).
    HiddenByApp,
}

/// The focused window as one source sees it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Focus {
    pub app_name: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WindowSample {
    pub app_name: Option<String>,
    pub title: Option<String>,
    pub title_unavailable: Option<TitleUnavailableReason>,
    pub sampled_at: String,
}

fn from_focus(focus: &Focus, sampled_at: &str) -> WindowSample {
    let app = (!focus.app_name.trim().is_empty()).then(|| focus.app_name.clone());
    let title = (!focus.title.trim().is_empty()).then(|| focus.title.clone());
    let hidden = app.is_some() && title.is_none();
    WindowSample {
        app_name: app,
        title,
        title_unavailable: hidden.then_some(TitleUnavailableReason::HiddenByApp),
        sampled_at: sampled_at.to_owned(),
    }
}

/// One sample where the OS names the window in front directly (Windows,
/// macOS): nothing in front is a sample with no app, which isn't sent.
pub fn sample(focus: Option<&Focus>, sampled_at: &str) -> WindowSample {
    match focus {
        Some(focus) => from_focus(focus, sampled_at),
        None => WindowSample { app_name: None, title: None, title_unavailable: None, sampled_at: sampled_at.to_owned() },
    }
}

/// macOS: without Screen Recording the window server withholds titles —
/// reported as such (Electron's first check), not as an app hiding its own.
pub fn sample_withheld(focus: &Focus, title_withheld: bool, sampled_at: &str) -> WindowSample {
    if !title_withheld {
        return from_focus(focus, sampled_at);
    }
    let app = (!focus.app_name.trim().is_empty()).then(|| focus.app_name.clone());
    WindowSample { app_name: app, title: None, title_unavailable: Some(TitleUnavailableReason::PermissionDenied), sampled_at: sampled_at.to_owned() }
}

/// One Linux sample (`WindowSampler.tick`). X11 is read on every session:
/// on Wayland it still sees every XWayland client (JetBrains IDEs, VLC,
/// Teams — apps with no accessibility tree). Only when X11 reports nothing
/// on Wayland is a Wayland-native window in front, AT-SPI's half.
pub fn linux_sample(x11: Option<&Focus>, wayland: bool, atspi: Option<&Focus>, sampled_at: &str) -> WindowSample {
    if let Some(focus) = x11 {
        return from_focus(focus, sampled_at);
    }
    if !wayland {
        // On Xorg, nothing focused: the desktop itself.
        return WindowSample { app_name: None, title: None, title_unavailable: None, sampled_at: sampled_at.to_owned() };
    }
    match atspi {
        Some(focus) => from_focus(focus, sampled_at),
        None => WindowSample {
            app_name: None,
            title: None,
            title_unavailable: Some(TitleUnavailableReason::NotExposed),
            sampled_at: sampled_at.to_owned(),
        },
    }
}

/// `POST /device/app-events` item. A sample with no app isn't worth a row.
/// With "Window titles" off the title never leaves the machine, not even
/// into the queue; why one is missing still does.
pub fn app_event_payload(sample: &WindowSample, keep_titles: bool) -> Option<serde_json::Value> {
    let app = sample.app_name.as_ref()?;
    let mut event = serde_json::json!({ "appName": app, "sampledAt": sample.sampled_at });
    if let Some(title) = sample.title.as_ref().filter(|_| keep_titles) {
        event["title"] = title.clone().into();
    }
    if let Some(reason) = sample.title_unavailable {
        event["titleUnavailableReason"] = serde_json::to_value(reason).unwrap_or_default();
    }
    Some(event)
}

/// Who a queued event belongs to, stored with it and stripped before
/// sending. Queued capture outlives a sign-out (it's someone's tracked
/// time), but must never upload under a different person's session.
const OWNER_FIELD: &str = "_owner";

/// Tags an event with its owner — the account's email, which survives
/// re-pairing (the device id doesn't).
pub fn owned(mut event: serde_json::Value, owner: &str) -> serde_json::Value {
    event[OWNER_FIELD] = owner.into();
    event
}

/// The queued events `owner` may upload, with the owner tag stripped.
/// Untagged rows (an Electron-era queue) count as the current account's.
pub fn events_for(items: &[QueuedItem], owner: &str) -> Vec<serde_json::Value> {
    items
        .iter()
        .filter(|i| i.payload.get(OWNER_FIELD).and_then(|o| o.as_str()).is_none_or(|o| o == owner))
        .map(|i| {
            let mut event = i.payload.clone();
            if let Some(fields) = event.as_object_mut() {
                fields.remove(OWNER_FIELD);
            }
            event
        })
        .collect()
}

/// Uploads queued app events for the current session.
pub struct AppEventSender {
    pub api: Arc<ApiClient>,
    pub token: String,
    /// The signed-in account; events owned by anyone else are dropped.
    pub owner: String,
}

impl QueueSender for AppEventSender {
    fn kind(&self) -> &'static str {
        APP_EVENT_KIND
    }
    fn max_batch_size(&self) -> usize {
        APP_EVENT_BATCH
    }
    fn send(&self, items: &[QueuedItem]) -> SendOutcome {
        let events = events_for(items, &self.owner);
        if events.len() < items.len() {
            eprintln!("app events: dropping {} queued under another account", items.len() - events.len());
        }
        if events.is_empty() {
            return SendOutcome::Discard;
        }
        match self.api.post_app_events(&self.token, &events) {
            Ok(()) => SendOutcome::Accepted,
            // A permanent rejection: retrying would fail forever while
            // rejected samples pile up locally.
            Err(ApiError::Http { status: 403, .. }) => SendOutcome::Discard,
            Err(e) => {
                eprintln!("app events: batch of {} failed, will retry: {}", items.len(), e.message());
                SendOutcome::Retry
            }
        }
    }
}

// --- Health, for the heartbeat ------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceState {
    Starting,
    Up,
    Down,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CaptureHealth {
    pub status: &'static str,
    pub detail: Option<String>,
}

/// Why the native-Wayland source is down.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AtspiFailure {
    NotRunning,
    /// It runs, but took no window listener: older versions answer OK to
    /// registrations they drop.
    ListenerRefused,
}

fn atspi_cause(failure: Option<AtspiFailure>) -> &'static str {
    match failure {
        Some(AtspiFailure::ListenerRefused) => "the accessibility service (at-spi2-core) did not accept the listener — updating it usually fixes this",
        _ => "the accessibility service (at-spi2-core) is not running",
    }
}

/// What the web console's Devices page shows about app capture
/// (docs/adr/0026). `None` while a source is still starting.
pub fn assess_linux_app_capture(wayland: bool, x11: SourceState, atspi: SourceState, failure: Option<AtspiFailure>) -> Option<CaptureHealth> {
    let cause = atspi_cause(failure);
    let ok = || Some(CaptureHealth { status: "ok", detail: None });
    if !wayland {
        return match x11 {
            SourceState::Starting => None,
            SourceState::Up => ok(),
            SourceState::Down => Some(CaptureHealth {
                status: "unavailable",
                detail: Some("Could not connect to the X display, so no apps are recorded.".into()),
            }),
        };
    }
    match (x11, atspi) {
        (SourceState::Starting, _) | (_, SourceState::Starting) => None,
        (SourceState::Up, SourceState::Up) => ok(),
        (SourceState::Up, SourceState::Down) => Some(CaptureHealth {
            status: "degraded",
            detail: Some(format!(
                "Apps running natively on Wayland are not recorded: {cause}. Apps running under XWayland still are."
            )),
        }),
        (SourceState::Down, SourceState::Up) => Some(CaptureHealth {
            status: "degraded",
            detail: Some(
                "Apps running under XWayland (JetBrains IDEs, VLC, Teams and others) are not recorded: XWayland is not available. Apps running natively on Wayland still are."
                    .into(),
            ),
        }),
        (SourceState::Down, SourceState::Down) => Some(CaptureHealth {
            status: "unavailable",
            detail: Some(format!("No apps are recorded: XWayland is not available and {cause}.")),
        }),
    }
}

/// "wayland · ubuntu:GNOME" — the Devices page's session column.
pub fn describe_display_session(session_type: Option<&str>, desktop: Option<&str>) -> String {
    let session = session_type.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("unknown");
    match desktop.map(str::trim).filter(|d| !d.is_empty()) {
        Some(desktop) => format!("{session} · {desktop}"),
        None => session.to_owned(),
    }
}

/// The server refuses the whole heartbeat when a detail is longer
/// (`HeartbeatDto`'s `@MaxLength`), so details are cut to fit.
const MAX_DETAIL_CHARS: usize = 500;
const MAX_SESSION_CHARS: usize = 100;

/// `text` cut to `max` characters, ending in "…" when it was longer.
fn fit(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut cut: String = text.chars().take(max - 1).collect();
    cut.push('…');
    cut
}

/// The heartbeat body: version always, capture fields when known.
pub fn heartbeat_body(
    app_version: &str,
    app_capture: Option<&CaptureHealth>,
    url_capture: Option<&CaptureHealth>,
    display_session: Option<&str>,
) -> serde_json::Value {
    let mut body = serde_json::json!({ "appVersion": app_version });
    if let Some(h) = app_capture {
        body["appCaptureStatus"] = h.status.into();
        body["appCaptureDetail"] = h.detail.as_deref().map(|d| fit(d, MAX_DETAIL_CHARS)).into();
    }
    if let Some(h) = url_capture {
        body["urlCaptureStatus"] = h.status.into();
        body["urlCaptureDetail"] = h.detail.as_deref().map(|d| fit(d, MAX_DETAIL_CHARS)).into();
    }
    if let Some(session) = display_session {
        body["displaySession"] = fit(session, MAX_SESSION_CHARS).into();
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;

    fn focus(app: &str, title: &str) -> Focus {
        Focus { app_name: app.into(), title: title.into() }
    }
    const AT: &str = "2026-10-30T08:00:00.000Z";

    #[test]
    fn heartbeat_details_stay_within_what_the_server_accepts() {
        let long = CaptureHealth { status: "unavailable", detail: Some("é".repeat(800)) };
        let short = CaptureHealth { status: "ok", detail: Some("fine".into()) };
        let body = heartbeat_body("1.0.0", Some(&long), Some(&short), Some(&"x".repeat(150)));
        let detail = body["appCaptureDetail"].as_str().unwrap();
        assert_eq!(detail.chars().count(), 500);
        assert!(detail.ends_with('…'));
        assert_eq!(body["urlCaptureDetail"], "fine");
        assert_eq!(body["displaySession"].as_str().unwrap().chars().count(), 100);
        let none = CaptureHealth { status: "ok", detail: None };
        assert!(heartbeat_body("1.0.0", Some(&none), None, None)["appCaptureDetail"].is_null());
    }

    // An older server, or a cache written before the setting, recorded
    // activity for everyone: absence must not switch it off.
    #[test]
    fn record_activity_missing_means_on_and_an_explicit_value_wins() {
        let parse = |json: &str| serde_json::from_str::<CaptureSettings>(json).unwrap().activity_tracking_enabled;
        assert!(parse(r#"{"windowTrackingEnabled":true}"#));
        assert!(!parse(r#"{"activityTrackingEnabled":false}"#));
        assert!(parse(r#"{"activityTrackingEnabled":true}"#));
    }

    #[test]
    fn x11_wins_and_an_untitled_window_is_hidden_by_app() {
        let s = linux_sample(Some(&focus("jetbrains-idea", "Main.kt")), true, Some(&focus("Firefox", "x")), AT);
        assert_eq!((s.app_name.as_deref(), s.title.as_deref(), s.title_unavailable), (Some("jetbrains-idea"), Some("Main.kt"), None));
        let s = linux_sample(Some(&focus("KeePassXC", "  ")), false, None, AT);
        assert_eq!(s.title_unavailable, Some(TitleUnavailableReason::HiddenByApp));
        assert_eq!(s.title, None);
    }

    #[test]
    fn xorg_with_nothing_focused_is_the_desktop_and_wayland_falls_back_to_atspi() {
        assert_eq!(linux_sample(None, false, Some(&focus("Firefox", "x")), AT).app_name, None);
        let s = linux_sample(None, true, Some(&focus("Firefox", "Docs")), AT);
        assert_eq!(s.app_name.as_deref(), Some("Firefox"));
        let s = linux_sample(None, true, None, AT);
        assert_eq!(s.title_unavailable, Some(TitleUnavailableReason::NotExposed));
        assert_eq!(app_event_payload(&s, true), None, "nothing to report, no row");
    }

    #[test]
    fn payload_matches_the_backend_dto() {
        let s = linux_sample(Some(&focus("KeePassXC", "")), false, None, AT);
        assert_eq!(
            app_event_payload(&s, true).unwrap(),
            serde_json::json!({ "appName": "KeePassXC", "sampledAt": AT, "titleUnavailableReason": "hidden-by-app" })
        );
    }

    #[test]
    fn titles_off_keeps_the_title_off_the_wire() {
        let s = linux_sample(Some(&focus("Firefox", "Payroll — Hi Day")), false, None, AT);
        assert_eq!(app_event_payload(&s, true).unwrap()["title"], "Payroll — Hi Day");
        assert_eq!(app_event_payload(&s, false).unwrap(), serde_json::json!({ "appName": "Firefox", "sampledAt": AT }));
        // Why a title is missing is not the title: it still goes.
        let hidden = linux_sample(Some(&focus("KeePassXC", "")), false, None, AT);
        assert_eq!(app_event_payload(&hidden, false).unwrap()["titleUnavailableReason"], "hidden-by-app");
    }

    #[test]
    fn only_the_owners_events_upload_and_the_tag_never_does() {
        let item = |id, payload| QueuedItem { id, payload, blob: None, attempts: 0 };
        let event = || serde_json::json!({ "appName": "Firefox", "sampledAt": AT });
        let items = [
            item(1, owned(event(), "ada@example.com")),
            item(2, owned(event(), "bob@example.com")),
            item(3, event()), // queued by the Electron agent: no tag
        ];
        assert_eq!(events_for(&items, "ada@example.com"), vec![event(), event()]);
        assert_eq!(events_for(&items, "bob@example.com"), vec![event(), event()]);
        assert_eq!(events_for(&items[..2], "carol@example.com"), Vec::<serde_json::Value>::new());
    }

    #[test]
    fn settings_default_permissive_where_electron_does() {
        let s: CaptureSettings = serde_json::from_str(r#"{"appUrlTracking":"apps_urls","screenshotsEnabled":true}"#).unwrap();
        assert!(s.tracks_apps());
        assert_eq!(s.allowed_apps, AllowedApps::All);
        assert!(allowed_apps_notice(AllowedApps::MobileOnly).is_some());
        assert!(allowed_apps_notice(AllowedApps::DesktopOnly).is_none());
    }

    #[test]
    fn health_by_session() {
        use SourceState::*;
        assert_eq!(assess_linux_app_capture(false, Up, Down, None).unwrap().status, "ok");
        assert_eq!(assess_linux_app_capture(true, Up, Starting, None), None);
        assert_eq!(assess_linux_app_capture(true, Up, Down, None).unwrap().status, "degraded");
        assert_eq!(assess_linux_app_capture(true, Down, Down, None).unwrap().status, "unavailable");
        // Two causes, two fixes: the page names the one it is.
        let detail = |f| assess_linux_app_capture(true, Up, Down, Some(f)).unwrap().detail.unwrap();
        assert!(detail(AtspiFailure::NotRunning).contains("is not running"));
        assert!(detail(AtspiFailure::ListenerRefused).contains("did not accept the listener"));
        assert_eq!(describe_display_session(Some("wayland"), Some("ubuntu:GNOME")), "wayland · ubuntu:GNOME");
        let body = heartbeat_body("0.0.1", Some(&CaptureHealth { status: "ok", detail: None }), None, Some("x11"));
        assert_eq!(body, serde_json::json!({ "appVersion": "0.0.1", "appCaptureStatus": "ok", "appCaptureDetail": null, "displaySession": "x11" }));
    }
}
