//! Blocking client for the backend's device API — the Rust counterpart of
//! `desktop/src/main/api-client.ts`. Call it off the UI thread.

use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

/// Same budget as the Electron agent's `REQUEST_TIMEOUT_MS`.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

const OFFLINE_LOGIN_MESSAGE: &str =
    "Hi Day can't be reached. Logging in needs an internet connection.";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartPairingRequest {
    pub device_fingerprint: String,
    pub platform: &'static str,
    pub os_version: String,
    pub hostname: String,
    pub app_version: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PairingStarted {
    pub code: String,
    pub approval_url: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PairingPoll {
    Pending,
    Approved(PairedDevice),
    Expired,
    Error(String),
}

#[derive(Debug, Clone, PartialEq)]
pub struct PairedDevice {
    pub device_id: String,
    pub device_token: String,
    pub email: String,
    pub name: String,
    pub organisation_name: String,
    /// Who and where — absent from an older backend.
    pub user_id: Option<String>,
    pub organisation_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectsSetting {
    pub projects_enabled: bool,
}

/// A project's task, as `/device/projects/:id/tasks` lists it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// "open" or "closed".
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub colour: String,
    pub client: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeEntry {
    pub id: String,
    /// `None` when the organisation doesn't track time against Projects.
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    pub started_at: String,
    pub ended_at: Option<String>,
    /// Set while the entry has an open pause span.
    pub paused_at: Option<String>,
    /// Seconds paused so far, across every closed pause span.
    #[serde(default)]
    pub paused_seconds: i64,
}

/// How the organisation treats time with no input (`GET /device/idle-policy`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdleHandling {
    Off,
    /// Stop at the timeout and ask Keep/Discard when the person is back.
    Flag,
    /// Stop at the timeout and drop the idle time without asking.
    AutoSubtract,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdlePolicy {
    pub handling: IdleHandling,
    pub threshold_minutes: u32,
    /// The organisation's IANA zone: where its day begins. Absent from an
    /// older backend, when the machine's own midnight stands in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
}

/// Worked time in a window *beyond* what the open entries cover — the
/// baseline a clock ticks the running entry up from, shared stretches
/// counted once (ADR-0022).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CompletedTotals {
    pub worked_seconds: u64,
    pub projects: Vec<ProjectSeconds>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSeconds {
    pub project_id: Option<String>,
    pub seconds: u64,
}

impl CompletedTotals {
    /// Finished entries' own durations summed: what a backend without
    /// `/totals` leaves. Overlapping ones count twice, as they did before
    /// the server counted them.
    pub fn summed(entries: &[ListedEntry], running_id: Option<&str>) -> Self {
        let mut totals = Self::default();
        for e in entries.iter().filter(|e| e.ended_at.is_some() && Some(e.id.as_str()) != running_id) {
            let seconds = e.duration_seconds.unwrap_or(0.0).max(0.0) as u64;
            totals.worked_seconds += seconds;
            match totals.projects.iter_mut().find(|p| p.project_id == e.project_id) {
                Some(p) => p.seconds += seconds,
                None => totals.projects.push(ProjectSeconds { project_id: e.project_id.clone(), seconds }),
            }
        }
        totals
    }

    pub fn for_project(&self, project_id: Option<&str>) -> u64 {
        self.projects.iter().filter(|p| p.project_id.as_deref() == project_id).map(|p| p.seconds).sum()
    }
}

/// Why Hi Day ended an entry when the person didn't: shown on the
/// timesheet as "Stopped by Hi Day" (backend `STOP_REASONS`). The limit and
/// allowed-apps reasons are stamped by the server itself, and only named
/// here so the reminder can say them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    Idle,
    Sleep,
    Shutdown,
    AppQuit,
    AppUpdate,
    AppClosedUnexpectedly,
    DailyLimit,
    WeeklyLimit,
    AppNotAllowed,
}

impl StopReason {
    pub fn as_str(self) -> &'static str {
        match self {
            StopReason::Idle => "idle",
            StopReason::Sleep => "sleep",
            StopReason::Shutdown => "shutdown",
            StopReason::AppQuit => "app_quit",
            StopReason::AppUpdate => "app_update",
            StopReason::AppClosedUnexpectedly => "app_closed_unexpectedly",
            StopReason::DailyLimit => "daily_limit",
            StopReason::WeeklyLimit => "weekly_limit",
            StopReason::AppNotAllowed => "app_not_allowed",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentTimer {
    pub entry: Option<TimeEntry>,
    pub now: String,
    /// The server stopped the timer at a work-time limit; reported for a
    /// couple of minutes after, so whichever client polls next hears it.
    #[serde(default)]
    pub limit_reached: Option<LimitReached>,
    /// Today's time across every timer this person has open.
    #[serde(default)]
    pub worked_seconds: Option<u64>,
}

/// One row of the day, for summing it here when `/totals` can't.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedEntry {
    pub id: String,
    pub project_id: Option<String>,
    pub ended_at: Option<String>,
    pub duration_seconds: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitReached {
    /// "daily" or "weekly".
    pub kind: String,
    pub limit_hours: f64,
}

impl LimitReached {
    /// What the person is told (the Electron renderer's showTimerStoppedByLimit).
    pub fn message(&self) -> String {
        let (period, resets) = if self.kind == "daily" { ("today", "tomorrow") } else { ("this week", "when the week resets") };
        let seconds = (self.limit_hours * 3600.0).round() as u64;
        format!(
            "You have tracked the {:02}:{:02}:{:02} your organisation allows {period}, so your timer was stopped. The time you tracked is saved. You can track again {resets}.",
            seconds / 3600,
            (seconds / 60) % 60,
            seconds % 60
        )
    }
}

/// Why a device request failed. Mirrors the `TrackingResult` failure cases.
#[derive(Debug, Clone, PartialEq)]
pub enum ApiError {
    /// The request never reached the server: always worth retrying.
    Unreachable(String),
    /// The device session is missing, expired or revoked: sign out locally.
    Unauthorized(String),
    /// The server answered with an error.
    /// `already_running`: it named the timer in the way (`runningEntry`),
    /// one it has open for this device that a switch would end.
    Http { status: u16, message: String, already_running: bool },
}

impl ApiError {
    pub fn message(&self) -> &str {
        match self {
            ApiError::Unreachable(m) | ApiError::Unauthorized(m) => m,
            ApiError::Http { message, .. } => message,
        }
    }

    /// What the server decided about a write — `serverVerdict` in the
    /// Electron agent. Never `Accepted`: that's the `Ok` side.
    pub fn verdict(&self) -> Verdict {
        match self {
            ApiError::Unauthorized(_) => Verdict::SignedOut,
            ApiError::Http { status, .. } if REJECTION_STATUSES.contains(status) => Verdict::Rejected,
            _ => Verdict::Undecided,
        }
    }

    /// The server answered (a 503, a 429): it's asking to be left alone,
    /// unlike an outage, where only trying again notices the reconnect.
    pub fn answered(&self) -> bool {
        matches!(self, ApiError::Http { status, .. } if *status != 0)
    }

    /// A stop with nothing to stop: it already ended somewhere else.
    pub fn nothing_running(&self) -> bool {
        matches!(self, ApiError::Http { message, .. } if message.to_lowercase().contains("no timer is currently running"))
    }

    /// Projects are off for this person, so a start may not name one. By
    /// its words: the status is a 403 or a 400, depending on which of the
    /// server's checks met it, and each means other things too.
    pub fn projects_are_off(&self) -> bool {
        matches!(self, ApiError::Http { status: 400 | 403, message, .. } if message.starts_with("Projects are not enabled"))
    }
}

/// A refusal the server would repeat however often it's asked: a bad
/// request (400), forbidden (403), no such project or entry (404), a timer
/// already running or an end before its start (409), and two a proxy might
/// send (410, 422). An allowlist rather than "any 4xx": self-hosted servers
/// sit behind proxies and portals that answer anything, and mistaking one
/// of those for a verdict deletes somebody's hours.
const REJECTION_STATUSES: [u16; 6] = [400, 403, 404, 409, 410, 422];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Accepted,
    Rejected,
    SignedOut,
    /// No answer, a 5xx, a 429, anything a proxy invents: try again later.
    Undecided,
}

pub fn verdict<T>(result: &ApiResult<T>) -> Verdict {
    match result {
        Ok(_) => Verdict::Accepted,
        Err(e) => e.verdict(),
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

/// Runs a request, and once more if it failed the way a dead pooled
/// connection fails (reset, broken pipe, EOF before a response) — after a
/// network change or a wake, the first request reuses a socket whose peer
/// is gone. Never retried: refused connections, unknown hosts and
/// timeouts, which a second try would only make slower to report.
fn retry_stale<T>(mut send: impl FnMut() -> Result<T, ureq::Error>) -> Result<T, ureq::Error> {
    use std::io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset, UnexpectedEof};
    match send() {
        Err(ureq::Error::Io(e)) if matches!(e.kind(), ConnectionReset | BrokenPipe | UnexpectedEof | ConnectionAborted) => {
            send()
        }
        Err(ureq::Error::Protocol(_)) => send(),
        other => other,
    }
}

pub struct ApiClient {
    base_url: String,
    agent: ureq::Agent,
    /// While set, no request outlives it: quitting has a time budget, and a
    /// stalled server must not hold the app open one timeout after another.
    finish_by: std::sync::Mutex<Option<std::time::Instant>>,
}

impl ApiClient {
    pub fn new(base_url: impl Into<String>) -> Self {
        Self::with_timeout(base_url, REQUEST_TIMEOUT)
    }

    pub fn with_timeout(base_url: impl Into<String>, timeout: Duration) -> Self {
        let agent = ureq::Agent::config_builder()
            // Error bodies carry the user-facing message, so read them
            // rather than turning every 4xx/5xx into an opaque error.
            .http_status_as_error(false)
            .timeout_global(Some(timeout))
            .build()
            .into();
        Self { base_url: base_url.into().trim_end_matches('/').to_owned(), agent, finish_by: std::sync::Mutex::new(None) }
    }

    /// Every request from now on ends by `deadline` (or as usual with `None`).
    /// One cut short by it is retried later, as any timed-out request is.
    pub fn finish_by(&self, deadline: Option<std::time::Instant>) {
        *self.finish_by.lock().unwrap_or_else(|e| e.into_inner()) = deadline;
    }

    /// The time a request may take now: `None` for the usual timeout,
    /// `Some(zero)` when the deadline has passed.
    fn time_left(&self) -> Option<Duration> {
        self.finish_by.lock().unwrap_or_else(|e| e.into_inner()).map(|d| d.saturating_duration_since(std::time::Instant::now()))
    }

    fn bounded<B>(&self, request: ureq::RequestBuilder<B>) -> ureq::RequestBuilder<B> {
        match self.time_left() {
            Some(left) => request.config().timeout_global(Some(left.min(REQUEST_TIMEOUT))).build(),
            None => request,
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Starts the "log in via the web app" pairing flow: the desktop never
    /// handles a password. Open `approval_url` in the browser, then poll.
    pub fn start_pairing(&self, request: &StartPairingRequest) -> Result<PairingStarted, String> {
        let url = format!("{}/device-pairing", self.base_url);
        let Ok(mut response) = retry_stale(|| self.agent.post(&url).send_json(request)) else {
            return Err(OFFLINE_LOGIN_MESSAGE.to_owned());
        };
        let ok = response.status().is_success();
        let body = response.body_mut().read_to_string().unwrap_or_default();
        parse_start_pairing(ok, &body)
    }

    pub fn poll_pairing(&self, code: &str) -> PairingPoll {
        let url = format!("{}/device-pairing/{}/status", self.base_url, encode_path_segment(code));
        let Ok(mut response) = retry_stale(|| self.agent.get(&url).call()) else {
            return PairingPoll::Error(OFFLINE_LOGIN_MESSAGE.to_owned());
        };
        let ok = response.status().is_success();
        let body = response.body_mut().read_to_string().unwrap_or_default();
        parse_pairing_poll(ok, &body)
    }

    /// Revokes the device session. Best effort: signing out locally must
    /// not depend on the server being reachable.
    pub fn logout(&self, device_token: &str) {
        let _ = retry_stale(|| {
            self.agent
                .post(&format!("{}/devices/logout", self.base_url))
                .header("Authorization", &format!("Bearer {device_token}"))
                .send_empty()
        });
    }

    /// A server that predates the setting answers 404, and every
    /// organisation it serves has Projects.
    pub fn projects_setting(&self, device_token: &str) -> ApiResult<ProjectsSetting> {
        match self.device_request("GET", "/device/projects-setting", device_token, None) {
            Err(ApiError::Http { status: 404, .. }) => Ok(ProjectsSetting { projects_enabled: true }),
            other => other,
        }
    }

    pub fn list_projects(&self, device_token: &str) -> ApiResult<Vec<Project>> {
        self.device_request("GET", "/device/projects", device_token, None)
    }

    pub fn current_timer(&self, device_token: &str) -> ApiResult<CurrentTimer> {
        self.device_request("GET", "/device/time-entries/current", device_token, None)
    }

    /// Where to PUT one screenshot, and the key to record it under.
    pub fn screenshot_upload_url(&self, device_token: &str, captured_at: &str) -> ApiResult<(String, String)> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Target {
            upload_url: String,
            storage_key: String,
        }
        let body = serde_json::json!({ "capturedAt": captured_at });
        let target: Target = self.device_request("POST", "/device/screenshots/upload-url", device_token, Some(body))?;
        Ok((target.upload_url, target.storage_key))
    }

    /// A raw PUT to the presigned storage URL: no bearer token, no backend
    /// involved once the URL is issued (docs/adr/0012).
    pub fn put_screenshot(&self, upload_url: &str, jpeg: &[u8]) -> bool {
        if self.time_left().is_some_and(|left| left.is_zero()) {
            return false;
        }
        let sent = retry_stale(|| self.bounded(self.agent.put(upload_url)).header("Content-Type", "image/jpeg").send(jpeg));
        let ok = sent.as_ref().is_ok_and(|r| r.status().is_success());
        if !ok && std::env::var_os("HIDAY_DEBUG_HTTP").is_some() {
            // Query parameter names only: the values are a signature.
            let params: Vec<&str> = upload_url.split_once('?').map(|(_, q)| q.split('&').filter_map(|p| p.split('=').next()).collect()).unwrap_or_default();
            match sent {
                Ok(mut r) => {
                    let status = r.status().as_u16();
                    let body = r.body_mut().read_to_string().unwrap_or_default();
                    eprintln!("PUT screenshot: HTTP {status}, params {params:?}, body {}", &body[..body.len().min(400)]);
                }
                Err(e) => eprintln!("PUT screenshot: {e}, params {params:?}"),
            }
        }
        ok
    }

    pub fn record_screenshot(&self, device_token: &str, storage_key: &str, captured_at: &str) -> ApiResult<()> {
        let body = serde_json::json!({ "storageKey": storage_key, "capturedAt": captured_at });
        self.device_request::<serde_json::Value>("POST", "/device/screenshots", device_token, Some(body)).map(|_| ())
    }

    /// Uploads URL sessions; the ids the server acks are the ones it has.
    pub fn sync_url_sessions(&self, device_token: &str, sessions: &[crate::url::UrlSession]) -> ApiResult<Vec<String>> {
        #[derive(Deserialize)]
        struct Acked {
            acked: Vec<String>,
        }
        let body = serde_json::json!({ "sessions": sessions });
        self.device_request::<Acked>("POST", "/device/url-sessions/sync", device_token, Some(body)).map(|a| a.acked)
    }

    pub fn capture_settings(&self, device_token: &str) -> ApiResult<crate::capture::CaptureSettings> {
        self.device_request("GET", "/device/capture-settings", device_token, None)
    }

    pub fn post_app_events(&self, device_token: &str, events: &[serde_json::Value]) -> ApiResult<()> {
        let body = serde_json::json!({ "events": events });
        self.device_request::<serde_json::Value>("POST", "/device/app-events", device_token, Some(body)).map(|_| ())
    }

    pub fn post_activity_samples(&self, device_token: &str, samples: &[serde_json::Value]) -> ApiResult<()> {
        let body = serde_json::json!({ "samples": samples });
        self.device_request::<serde_json::Value>("POST", "/device/activity-samples", device_token, Some(body)).map(|_| ())
    }

    /// Keeps the device's `lastSeenAt` moving and reports capture health.
    /// An older backend rejects unknown fields with a 400, which would
    /// show an upgraded device offline — so that retries with the version
    /// alone. `true` when the server took it.
    pub fn heartbeat(&self, device_token: &str, body: &serde_json::Value) -> bool {
        let post = |body: &serde_json::Value| {
            retry_stale(|| {
                self.agent
                    .post(&format!("{}/devices/heartbeat", self.base_url))
                    .header("Authorization", &format!("Bearer {device_token}"))
                    .send_json(body)
            })
            .map(|r| r.status().as_u16())
            .unwrap_or(0)
        };
        match post(body) {
            400 if body.as_object().is_some_and(|o| o.len() > 1) => {
                (200..300).contains(&post(&serde_json::json!({ "appVersion": body["appVersion"] })))
            }
            status => (200..300).contains(&status),
        }
    }

    pub fn idle_policy(&self, device_token: &str) -> ApiResult<IdlePolicy> {
        self.device_request("GET", "/device/idle-policy", device_token, None)
    }

    pub fn list_tasks(&self, device_token: &str, project_id: &str) -> ApiResult<Vec<Task>> {
        #[derive(Deserialize)]
        struct Listed {
            tasks: Vec<Task>,
        }
        let path = format!("/device/projects/{}/tasks", encode_path_segment(project_id));
        self.device_request::<Listed>("GET", &path, device_token, None).map(|l| l.tasks)
    }

    pub fn completed_totals(&self, device_token: &str, from: &str, to: &str) -> ApiResult<CompletedTotals> {
        let query = url::form_urlencoded::Serializer::new(String::new()).append_pair("from", from).append_pair("to", to).finish();
        self.device_request("GET", &format!("/device/time-entries/totals?{query}"), device_token, None)
    }

    pub fn entries_between(&self, device_token: &str, from: &str, to: &str) -> ApiResult<Vec<ListedEntry>> {
        let query = url::form_urlencoded::Serializer::new(String::new()).append_pair("from", from).append_pair("to", to).finish();
        self.device_request("GET", &format!("/device/time-entries?{query}"), device_token, None)
    }

    /// `started_at` backdates the start (Keep after idle, a replayed offline
    /// start); `op_id` lets the server recognise a replay it already wrote.
    pub fn start_timer(
        &self,
        device_token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        started_at: Option<&str>,
        op_id: Option<&str>,
        idle_seconds: Option<u64>,
    ) -> ApiResult<TimeEntry> {
        let path = match project_id {
            Some(id) => format!("/device/projects/{}/time-entries/start", encode_path_segment(id)),
            None => "/device/time-entries/start".to_owned(),
        };
        let mut body = optional_fields(&[("taskId", task_id), ("startedAt", started_at), ("opId", op_id)]);
        // Only when there is some: an older backend refuses unknown fields.
        if let Some(seconds) = idle_seconds.filter(|s| *s > 0) {
            body["idleSeconds"] = seconds.into();
        }
        self.device_request("POST", &path, device_token, Some(body))
    }

    /// Ends the running entry and starts the next in one request; one op
    /// id per row it writes, so a replay of either is recognised.
    pub fn switch_timer(
        &self,
        device_token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        stop_op_id: Option<&str>,
        start_op_id: Option<&str>,
    ) -> ApiResult<TimeEntry> {
        let body = optional_fields(&[
            ("projectId", project_id),
            ("taskId", task_id),
            ("stopOpId", stop_op_id),
            ("startOpId", start_op_id),
        ]);
        self.device_request("POST", "/device/time-entries/switch", device_token, Some(body))
    }

    /// `ended_at`, when given, backdates the stop — the backend reads its
    /// presence as an idle discard, so pass it only when that is meant.
    /// `entry_id` names the entry a replayed stop is about: without it the
    /// server stops whatever runs now, after a night away a different one.
    /// `reason`: why Hi Day ended it, when the person didn't (see
    /// `StopReason`); sent only when there is one.
    pub fn stop_timer(
        &self,
        device_token: &str,
        ended_at: Option<&str>,
        op_id: Option<&str>,
        entry_id: Option<&str>,
        reason: Option<&str>,
    ) -> ApiResult<TimeEntry> {
        let body = optional_fields(&[("endedAt", ended_at), ("opId", op_id), ("entryId", entry_id), ("reason", reason)]);
        self.device_request("POST", "/device/time-entries/stop", device_token, Some(body))
    }

    pub fn pause_timer(&self, device_token: &str, op_id: Option<&str>, reason: Option<&str>) -> ApiResult<TimeEntry> {
        let body = optional_fields(&[("opId", op_id), ("reason", reason)]);
        self.device_request("POST", "/device/time-entries/pause", device_token, Some(body))
    }

    fn device_request<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        device_token: &str,
        body: Option<serde_json::Value>,
    ) -> ApiResult<T> {
        let url = format!("{}{}", self.base_url, path);
        let auth = format!("Bearer {device_token}");
        let started = std::time::Instant::now();
        if self.time_left().is_some_and(|left| left.is_zero()) {
            return Err(ApiError::Unreachable("Out of time to reach the server.".into()));
        }
        let sent = retry_stale(|| match (method, &body) {
            ("GET", _) => self.bounded(self.agent.get(&url)).header("Authorization", &auth).call(),
            (_, Some(body)) => self.bounded(self.agent.post(&url)).header("Authorization", &auth).send_json(body),
            (_, None) => self.bounded(self.agent.post(&url)).header("Authorization", &auth).send_empty(),
        });
        if let (Err(e), true) = (&sent, std::env::var_os("HIDAY_DEBUG_HTTP").is_some()) {
            eprintln!("{} {method} {path}: {e} after {} ms", crate::now_iso(), started.elapsed().as_millis());
        }
        let Ok(mut response) = sent else {
            return Err(ApiError::Unreachable(format!(
                "Could not reach the server at {}.",
                self.base_url
            )));
        };
        let status = response.status().as_u16();
        let text = response.body_mut().read_to_string().unwrap_or_default();
        parse_device_response(status, &text)
    }
}

/// A JSON object of only the fields that are set, like the Electron
/// client's `...(x ? { x } : {})` spreads.
fn optional_fields(fields: &[(&str, Option<&str>)]) -> serde_json::Value {
    serde_json::Value::Object(
        fields
            .iter()
            .filter_map(|(k, v)| v.map(|v| ((*k).to_owned(), serde_json::Value::String(v.to_owned()))))
            .collect(),
    )
}

fn parse_start_pairing(ok: bool, body: &str) -> Result<PairingStarted, String> {
    #[derive(Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct Body {
        message: Option<String>,
        code: Option<String>,
        approval_url: Option<String>,
    }
    let body: Body = serde_json::from_str(body).unwrap_or_default();
    match (ok, body.code, body.approval_url) {
        (true, Some(code), Some(approval_url)) => Ok(PairingStarted { code, approval_url }),
        _ => Err(body.message.unwrap_or_else(|| "Could not start login.".to_owned())),
    }
}

fn parse_pairing_poll(ok: bool, body: &str) -> PairingPoll {
    #[derive(Deserialize, Default)]
    #[serde(rename_all = "camelCase")]
    struct Body {
        status: Option<String>,
        device_id: Option<String>,
        device_token: Option<String>,
        email: Option<String>,
        name: Option<String>,
        organisation_name: Option<String>,
        user_id: Option<String>,
        organisation_id: Option<String>,
    }
    let body: Body = serde_json::from_str(body).unwrap_or_default();
    if !ok {
        return PairingPoll::Error("Could not check login status.".to_owned());
    }
    match body.status.as_deref() {
        Some("pending") => PairingPoll::Pending,
        Some("expired") => PairingPoll::Expired,
        Some("approved") => match (
            body.device_id,
            body.device_token,
            body.email,
            body.name,
            body.organisation_name,
        ) {
            (Some(device_id), Some(device_token), Some(email), Some(name), Some(organisation_name)) => {
                PairingPoll::Approved(PairedDevice {
                    device_id,
                    device_token,
                    email,
                    name,
                    organisation_name,
                    user_id: body.user_id,
                    organisation_id: body.organisation_id,
                })
            }
            _ => PairingPoll::Error("Could not finish logging in.".to_owned()),
        },
        _ => PairingPoll::Error("Could not check login status.".to_owned()),
    }
}

fn parse_device_response<T: DeserializeOwned>(status: u16, body: &str) -> ApiResult<T> {
    if (200..300).contains(&status) {
        // An empty success body reads as `{}`, like `response.json().catch(() => ({}))`.
        let body = if body.trim().is_empty() { "{}" } else { body };
        return serde_json::from_str(body).map_err(|err| ApiError::Http {
            status,
            message: format!("Unexpected response from the server: {err}"),
            already_running: false,
        });
    }
    let message = error_message(body)
        .unwrap_or_else(|| "Something went wrong. Please try again.".to_owned());
    // DeviceSessionGuard answers 401 exactly for a missing, expired or
    // revoked session — never for a validation or transient failure.
    if status == 401 {
        Err(ApiError::Unauthorized(message))
    } else {
        let named = serde_json::from_str::<serde_json::Value>(body).is_ok_and(|v| v.get("runningEntry").is_some_and(|e| !e.is_null()));
        Err(ApiError::Http { status, message, already_running: named })
    }
}

/// NestJS errors carry `message` as a string, or an array of validation
/// messages of which the first is shown.
fn error_message(body: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    match value.get("message")? {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Array(items) => items.first()?.as_str().map(str::to_owned),
        _ => None,
    }
}

/// Like `encodeURIComponent`, for the ids and codes put into paths.
fn encode_path_segment(segment: &str) -> String {
    segment
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn start_pairing_needs_both_code_and_url() {
        assert_eq!(
            parse_start_pairing(true, r#"{"code":"AB12","approvalUrl":"http://x/link-device?code=AB12"}"#),
            Ok(PairingStarted { code: "AB12".into(), approval_url: "http://x/link-device?code=AB12".into() })
        );
        assert_eq!(parse_start_pairing(true, r#"{"code":"AB12"}"#), Err("Could not start login.".into()));
        assert_eq!(
            parse_start_pairing(false, r#"{"message":"Too many requests"}"#),
            Err("Too many requests".into())
        );
    }

    #[test]
    fn approved_poll_missing_a_field_is_an_error_not_a_login() {
        let body = r#"{"status":"approved","deviceId":"d","deviceToken":"t","email":"e","organisationName":"o"}"#;
        assert_eq!(parse_pairing_poll(true, body), PairingPoll::Error("Could not finish logging in.".into()));
    }

    #[test]
    fn poll_statuses() {
        assert_eq!(parse_pairing_poll(true, r#"{"status":"pending"}"#), PairingPoll::Pending);
        assert_eq!(parse_pairing_poll(true, r#"{"status":"expired"}"#), PairingPoll::Expired);
        assert!(matches!(parse_pairing_poll(false, "{}"), PairingPoll::Error(_)));
        let body = r#"{"status":"approved","deviceId":"d","deviceToken":"t","email":"e","name":"n","organisationName":"o"}"#;
        assert!(matches!(parse_pairing_poll(true, body), PairingPoll::Approved(d) if d.device_token == "t"));
    }

    #[test]
    fn device_errors_classify_401_as_unauthorized() {
        let r: ApiResult<ProjectsSetting> = parse_device_response(401, r#"{"message":"Device session revoked"}"#);
        assert_eq!(r, Err(ApiError::Unauthorized("Device session revoked".into())));
        let r: ApiResult<ProjectsSetting> = parse_device_response(400, r#"{"message":["taskId must be a UUID"]}"#);
        assert_eq!(r, Err(ApiError::Http { status: 400, message: "taskId must be a UUID".into(), already_running: false }));
        // A start refused for a timer this device already has.
        let r: ApiResult<ProjectsSetting> =
            parse_device_response(409, r#"{"message":"A timer is already running on this device.","runningEntry":{"id":"e1"}}"#);
        assert!(matches!(r, Err(ApiError::Http { status: 409, already_running: true, .. })));
        let r: ApiResult<ProjectsSetting> = parse_device_response(500, "<html>");
        assert_eq!(r.unwrap_err().message(), "Something went wrong. Please try again.");
    }

    #[test]
    fn current_timer_parses_with_and_without_an_entry() {
        let r: CurrentTimer = parse_device_response(200, r#"{"entry":null,"now":"2026-10-30T09:00:00.000Z"}"#).unwrap();
        assert_eq!(r.entry, None);
        let r: CurrentTimer = parse_device_response(
            200,
            r#"{"entry":{"id":"e","projectId":null,"taskId":null,"startedAt":"2026-10-30T08:00:00.000Z","endedAt":null,"pausedAt":null,"pausedSeconds":60},"now":"2026-10-30T09:00:00.000Z","workedSeconds":3540}"#,
        )
        .unwrap();
        assert_eq!(r.entry.unwrap().paused_seconds, 60);
    }

    #[test]
    fn only_set_fields_are_sent() {
        assert_eq!(
            optional_fields(&[("taskId", None), ("startedAt", Some("2026-10-30T08:00:00.000Z"))]),
            serde_json::json!({ "startedAt": "2026-10-30T08:00:00.000Z" })
        );
    }

    #[test]
    fn idle_policy_parses() {
        let p: IdlePolicy = parse_device_response(200, r#"{"handling":"auto_subtract","thresholdMinutes":5}"#).unwrap();
        assert_eq!(p, IdlePolicy { handling: IdleHandling::AutoSubtract, threshold_minutes: 5, timezone: None });
        let p: IdlePolicy = parse_device_response(200, r#"{"handling":"flag","thresholdMinutes":5,"timezone":"Indian/Antananarivo"}"#).unwrap();
        assert_eq!(p.timezone.as_deref(), Some("Indian/Antananarivo"));
    }

    #[test]
    fn a_dead_pooled_connection_is_retried_once_and_a_real_outage_is_not() {
        let mut calls = 0;
        let stale: Result<(), _> = retry_stale(|| {
            calls += 1;
            if calls == 1 { Err(ureq::Error::Io(std::io::ErrorKind::ConnectionReset.into())) } else { Ok(()) }
        });
        assert!(stale.is_ok());
        assert_eq!(calls, 2);

        for down in [ureq::Error::Io(std::io::ErrorKind::ConnectionRefused.into()), ureq::Error::ConnectionFailed] {
            let mut calls = 0;
            let mut down = Some(down);
            let result: Result<(), _> = retry_stale(|| {
                calls += 1;
                Err(down.take().unwrap_or(ureq::Error::ConnectionFailed))
            });
            assert!(result.is_err());
            assert_eq!(calls, 1, "a refused connection isn't worth a second try");
        }
    }

    #[test]
    fn path_segments_are_encoded() {
        assert_eq!(encode_path_segment("ab/c d"), "ab%2Fc%20d");
    }
}
