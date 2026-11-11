//! Start/stop while the server can't be reached — the counterpart of
//! `desktop/src/main/pending-timer-ops.ts`, same file and format.
//!
//! Pausing ends the entry (the backend's `pause` is a stop), so every action
//! reduces to "stop at T" and/or "start at T". They are recorded in order,
//! persisted so a quit or crash doesn't lose them, and replayed with their
//! original times once the server is reachable — so hours land when the
//! person pressed the button, not when the connection came back.
//!
//! Each op carries an `opId` minted **before the first attempt** and reused
//! by the queued copy and every replay, so a request the server applied but
//! couldn't answer is recognised instead of written twice (docs/adr/0025).
//! An op leaves the queue only on a verdict — accepted, or refused in terms
//! the server would repeat; a 503 during a reconnect, or a revoked session,
//! keeps somebody's hours rather than deleting them. Each is stamped with
//! its owner, so one person's offline hours never replay under another's
//! login on the same machine.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::api::{verdict, ApiClient, ApiError, ApiResult, TimeEntry, Verdict};

const FILE_NAME: &str = "pending-timer-ops.json";

/// Answered instead of acting when replay found the session gone: queueing
/// the click would start a clock nothing it records could ever reach.
fn signed_out() -> ApiError {
    ApiError::Unauthorized("You've been signed out — please log in to continue.".into())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum PendingOp {
    Stop {
        at: String,
        #[serde(default)]
        op_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        owner: Option<String>,
        /// The entry this stop ends; never one invented offline.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        entry_id: Option<String>,
    },
    Start {
        at: String,
        project_id: Option<String>,
        task_id: Option<String>,
        #[serde(default)]
        op_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        owner: Option<String>,
        /// So an offline idle Keep still reports its kept stretch on replay.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        idle_seconds: Option<u64>,
    },
}

impl PendingOp {
    fn owner(&self) -> Option<&str> {
        match self {
            PendingOp::Stop { owner, .. } | PendingOp::Start { owner, .. } => owner.as_deref(),
        }
    }

    fn op_id(&self) -> Option<&str> {
        match self {
            PendingOp::Stop { op_id, .. } | PendingOp::Start { op_id, .. } => op_id.as_deref(),
        }
    }

    fn with_owner(mut self, who: Option<&str>) -> Self {
        match &mut self {
            PendingOp::Stop { owner, .. } | PendingOp::Start { owner, .. } => *owner = who.map(str::to_owned),
        }
        self
    }
}

/// An op the server refused — the Project was archived while the device was
/// away, a work limit was reached, the start was older than a device may
/// reach back. The hours are gone; this exists so the person is told.
#[derive(Debug, Clone, PartialEq)]
pub struct RefusedOp {
    pub op: PendingOp,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FlushResult {
    /// True when nothing is left waiting.
    pub settled: bool,
    pub refused: Vec<RefusedOp>,
    /// The session was refused mid-replay. The queue is kept — a login
    /// brings the token back — and the caller signs out locally rather
    /// than retry a dead token in silence.
    pub signed_out: bool,
    /// Stopped because the server couldn't be reached at all — not by a
    /// backoff or a 5xx, which say nothing about being offline.
    pub unreachable: bool,
}

/// The outcome of a timer action: the entry it produced, and whether it only
/// exists locally so far (`queued`) rather than coming from the server.
#[derive(Debug, Clone, PartialEq)]
pub struct Settled {
    pub entry: TimeEntry,
    pub queued: bool,
}

/// The calls replayed here, behind a trait so tests need no server.
pub trait TimerApi {
    fn start_timer(
        &self,
        token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        started_at: Option<&str>,
        op_id: Option<&str>,
        idle_seconds: Option<u64>,
    ) -> ApiResult<TimeEntry>;
    fn stop_timer(&self, token: &str, ended_at: Option<&str>, op_id: Option<&str>, entry_id: Option<&str>) -> ApiResult<TimeEntry>;
    fn pause_timer(&self, token: &str, op_id: Option<&str>) -> ApiResult<TimeEntry>;
    fn switch_timer(
        &self,
        token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        stop_op_id: Option<&str>,
        start_op_id: Option<&str>,
    ) -> ApiResult<TimeEntry>;
}

impl TimerApi for ApiClient {
    fn start_timer(
        &self,
        token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        started_at: Option<&str>,
        op_id: Option<&str>,
        idle_seconds: Option<u64>,
    ) -> ApiResult<TimeEntry> {
        ApiClient::start_timer(self, token, project_id, task_id, started_at, op_id, idle_seconds)
    }
    fn stop_timer(&self, token: &str, ended_at: Option<&str>, op_id: Option<&str>, entry_id: Option<&str>) -> ApiResult<TimeEntry> {
        ApiClient::stop_timer(self, token, ended_at, op_id, entry_id)
    }
    fn pause_timer(&self, token: &str, op_id: Option<&str>) -> ApiResult<TimeEntry> {
        ApiClient::pause_timer(self, token, op_id)
    }
    fn switch_timer(
        &self,
        token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        stop_op_id: Option<&str>,
        start_op_id: Option<&str>,
    ) -> ApiResult<TimeEntry> {
        ApiClient::switch_timer(self, token, project_id, task_id, stop_op_id, start_op_id)
    }
}

/// Where the entry believed to be running is kept between calls, so an
/// offline stop after a restart still has an entry to end.
pub trait RunningEntryStore {
    fn read(&self) -> Option<TimeEntry>;
    fn write(&self, entry: Option<TimeEntry>);
}

/// When replay may next be tried. Lives with the session, not the
/// short-lived `PendingOps` built for each call.
#[derive(Debug, Default)]
pub struct Backoff {
    /// Consecutive replays the server answered with "not now".
    attempts: u32,
    /// Local ms before which nothing is sent: a struggling server is left alone.
    next_attempt_at_ms: i64,
}

fn new_op_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// `None` for an entry invented offline: it names no row the server has.
fn server_entry_id(entry: &TimeEntry) -> Option<String> {
    (!entry.id.starts_with("offline-")).then(|| entry.id.clone())
}

pub struct PendingOps<'a, R: RunningEntryStore> {
    path: PathBuf,
    running: R,
    now: Box<dyn Fn() -> String + Send + Sync>,
    /// Whoever is signed in; `None` treats every op as theirs.
    owner: Option<String>,
    backoff: &'a Mutex<Backoff>,
    clock_ms: Box<dyn Fn() -> i64 + Send + Sync>,
    random: Box<dyn Fn() -> f64 + Send + Sync>,
}

impl<'a, R: RunningEntryStore> PendingOps<'a, R> {
    pub fn new(data_dir: &Path, running: R, owner: Option<&str>, backoff: &'a Mutex<Backoff>) -> Self {
        Self::with_clock(data_dir, running, owner, backoff, crate::now_iso)
    }

    pub fn with_clock(
        data_dir: &Path,
        running: R,
        owner: Option<&str>,
        backoff: &'a Mutex<Backoff>,
        now: impl Fn() -> String + Send + Sync + 'static,
    ) -> Self {
        Self {
            path: data_dir.join(FILE_NAME),
            running,
            now: Box::new(now),
            owner: owner.map(str::to_owned),
            backoff,
            clock_ms: Box::new(crate::tracker::local_now_ms),
            random: Box::new(crate::queue::random_unit),
        }
    }

    #[cfg(test)]
    fn with_backoff_clock(mut self, clock_ms: impl Fn() -> i64 + Send + Sync + 'static, random: f64) -> Self {
        self.clock_ms = Box::new(clock_ms);
        self.random = Box::new(move || random);
        self
    }

    fn load_all(&self) -> Vec<PendingOp> {
        fs::read(&self.path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    /// The actions of whoever is signed in.
    pub fn load(&self) -> Vec<PendingOp> {
        let all = self.load_all();
        match &self.owner {
            None => all,
            Some(owner) => all.into_iter().filter(|op| op.owner() == Some(owner)).collect(),
        }
    }

    /// Writes `ops` as this owner's queue, keeping everyone else's as they
    /// were: theirs replay at their own next sign-in, never under this one.
    fn save(&self, ops: &[PendingOp]) {
        let mut all: Vec<PendingOp> = match &self.owner {
            None => Vec::new(),
            Some(owner) => self.load_all().into_iter().filter(|op| op.owner() != Some(owner)).collect(),
        };
        all.extend_from_slice(ops);
        if all.is_empty() {
            let _ = fs::remove_file(&self.path);
            return;
        }
        if let Ok(json) = serde_json::to_vec(&all) {
            if let Err(e) = crate::write_atomic(&self.path, &json) {
                eprintln!("could not save pending timer ops: {e}");
            }
        }
    }

    /// Drops every action not taken by `owner` — when they sign in, so
    /// nobody else's can ever replay. Returns how many went.
    pub fn discard_other_owners(&self, owner: &str) -> usize {
        let all = self.load_all();
        let kept: Vec<_> = all.iter().filter(|op| op.owner() == Some(owner)).cloned().collect();
        let gone = all.len() - kept.len();
        if gone > 0 {
            self.reborrow().save(&kept);
        }
        gone
    }

    /// Gives actions written before owners were recorded to `owner`.
    pub fn adopt_unowned(&self, owner: &str) {
        let all = self.load_all();
        if all.iter().all(|op| op.owner().is_some()) {
            return;
        }
        let adopted: Vec<_> = all.into_iter().map(|op| if op.owner().is_some() { op } else { op.with_owner(Some(owner)) }).collect();
        self.reborrow().save(&adopted);
    }

    /// A view of the same file with no owner filter, for whole-file rewrites.
    fn reborrow(&self) -> PendingOps<'a, NoRunning> {
        PendingOps::with_clock(self.path.parent().unwrap_or(Path::new(".")), NoRunning, None, self.backoff, String::new)
    }

    fn stamp(&self, op: PendingOp) -> PendingOp {
        op.with_owner(self.owner.as_deref())
    }

    pub fn has_pending(&self) -> bool {
        !self.load().is_empty()
    }

    /// Whether a replay may be tried now. Only an *answered* refusal sets a
    /// wait: an outage is noticed only by trying.
    pub fn is_due(&self) -> bool {
        (self.clock_ms)() >= self.backoff.lock().unwrap_or_else(|e| e.into_inner()).next_attempt_at_ms
    }

    /// Drops the wait: somebody signing out or quitting asks for one last try.
    pub fn retry_now(&self) {
        self.backoff.lock().unwrap_or_else(|e| e.into_inner()).next_attempt_at_ms = 0;
    }

    fn back_off(&self) {
        let mut b = self.backoff.lock().unwrap_or_else(|e| e.into_inner());
        b.attempts += 1;
        b.next_attempt_at_ms = (self.clock_ms)() + crate::queue::retry_delay_ms(b.attempts, (self.random)());
    }

    /// An op settled either way is progress: the queue is moving again.
    fn progressed(&self) {
        *self.backoff.lock().unwrap_or_else(|e| e.into_inner()) = Backoff::default();
    }

    /// Call with every live entry (or none) the server reports.
    pub fn remember(&self, entry: Option<TimeEntry>) {
        self.running.write(entry);
    }

    /// The entry believed to be running — what an offline stop would end.
    pub fn current(&self) -> Option<TimeEntry> {
        self.running.read()
    }

    fn local_entry(&self, project_id: Option<String>, task_id: Option<String>, at: &str) -> TimeEntry {
        TimeEntry {
            id: format!("offline-{}", new_op_id()),
            project_id,
            task_id,
            started_at: at.to_owned(),
            ended_at: None,
            paused_at: None,
            paused_seconds: 0,
        }
    }

    /// Settles waiting ops in order. Must run before anything that starts a
    /// timer, or the server still sees the old entry.
    pub fn flush(&self, token: &str, api: &impl TimerApi) -> FlushResult {
        let mut ops = self.load();
        let mut refused = Vec::new();
        let unsettled = |refused, unreachable| FlushResult { settled: false, refused, signed_out: false, unreachable };
        if ops.is_empty() {
            return FlushResult { settled: true, refused, signed_out: false, unreachable: false };
        }
        if !self.is_due() {
            return unsettled(refused, false);
        }
        while let Some(op) = ops.first().cloned() {
            let result = match &op {
                PendingOp::Stop { at, op_id, entry_id, .. } => send_stop(api, token, at, op_id.as_deref(), entry_id.as_deref()),
                PendingOp::Start { at, project_id, task_id, op_id, idle_seconds, .. } => send_start(
                    api,
                    token,
                    project_id.as_deref(),
                    task_id.as_deref(),
                    Some(at),
                    // An Electron-era op with no id gets one per attempt.
                    &op_id.clone().unwrap_or_else(new_op_id),
                    *idle_seconds,
                ),
            };
            match verdict(&result) {
                // Not this session's to send any more, but still this
                // person's: their next sign-in replays it.
                Verdict::SignedOut => {
                    self.save(&ops);
                    return FlushResult { settled: false, refused, signed_out: true, unreachable: false };
                }
                Verdict::Undecided => {
                    // A server that answered (503, 429) is asking to be left
                    // alone; one that never answered is an outage, where only
                    // the next tick notices the reconnect.
                    if result.as_ref().err().is_some_and(ApiError::answered) {
                        self.back_off();
                    }
                    self.save(&ops);
                    return unsettled(refused, matches!(result, Err(ApiError::Unreachable(_))));
                }
                Verdict::Accepted | Verdict::Rejected => {}
            }
            self.progressed();
            if let Ok(entry) = &result {
                if entry.ended_at.is_none() {
                    self.running.write(Some(entry.clone()));
                }
            }
            // A refusal the server will repeat: the time is lost, and saying
            // so is the least that is owed.
            if let Err(err) = &result {
                refused.push(RefusedOp { op: op.clone(), message: err.message().to_owned() });
            }
            ops.remove(0);
            // A start that never happened must not leave its matching stop
            // to end some other entry.
            if result.is_err() && matches!(op, PendingOp::Start { .. }) && matches!(ops.first(), Some(PendingOp::Stop { .. })) {
                ops.remove(0);
            }
            self.save(&ops);
        }
        self.save(&ops);
        FlushResult { settled: ops.is_empty(), refused, signed_out: false, unreachable: false }
    }

    /// Replays what's waiting before an action of this person's own: a lone
    /// stop sent ahead of a queued start would end whatever the server still
    /// thinks is running. `Some` is what to answer instead of acting.
    fn settle_first(&self, token: &str, api: &impl TimerApi, queue: impl FnOnce() -> ApiResult<Settled>) -> Option<ApiResult<Settled>> {
        if !self.has_pending() {
            return None;
        }
        let flushed = self.flush(token, api);
        if flushed.signed_out {
            return Some(Err(signed_out()));
        }
        (!flushed.settled).then(queue)
    }

    pub fn pause(&self, token: &str, api: &impl TimerApi) -> ApiResult<Settled> {
        let at = (self.now)();
        let op_id = new_op_id();
        if let Some(answer) = self.settle_first(token, api, || self.queue_stop(&at, &op_id)) {
            return answer;
        }
        let result = api.pause_timer(token, Some(&op_id));
        self.settle_stop(result, &at, &op_id)
    }

    /// Ends the running entry, queueing it when the server can't decide.
    /// `ended_at` reaches the server only when the caller means to backdate
    /// (the backend reads it as an idle discard); the queued record still
    /// needs a concrete instant and uses now.
    pub fn stop_at(&self, token: &str, api: &impl TimerApi, ended_at: Option<&str>) -> ApiResult<Settled> {
        let at = ended_at.map(str::to_owned).unwrap_or_else(|| (self.now)());
        let op_id = new_op_id();
        if let Some(answer) = self.settle_first(token, api, || self.queue_stop(&at, &op_id)) {
            return answer;
        }
        let result = api.stop_timer(token, ended_at, Some(&op_id), None);
        self.settle_stop(result, &at, &op_id)
    }

    fn settle_stop(&self, result: ApiResult<TimeEntry>, at: &str, op_id: &str) -> ApiResult<Settled> {
        match result {
            Ok(entry) => {
                self.running.write(None);
                Ok(Settled { entry, queued: false })
            }
            Err(e) if e.verdict() == Verdict::Undecided => self.queue_stop(at, op_id),
            Err(e) => Err(e),
        }
    }

    /// Ends the timer, writing the record to disk *before* the network — for
    /// quit, suspend and shutdown, which get no second chance: being killed
    /// between asking and writing would lose the stop, and the person comes
    /// back to a timer that ran all night. The next launch replays it.
    pub fn pause_durably(&self, token: &str, api: &impl TimerApi, ended_at: Option<&str>) -> ApiResult<Settled> {
        // Nothing known to be running, but the server may still hold an
        // entry this device never saw stop: asking is the only way to know.
        let Some(current) = self.running.read() else {
            return self.pause(token, api);
        };
        let at = ended_at.map(str::to_owned).unwrap_or_else(|| (self.now)());
        let op_id = new_op_id();
        let waiting = self.load();
        let mut with_stop = waiting.clone();
        with_stop.push(self.stamp(PendingOp::Stop {
            at: at.clone(),
            op_id: Some(op_id.clone()),
            owner: None,
            entry_id: server_entry_id(&current),
        }));
        self.save(&with_stop);
        self.running.write(None);
        let ended = TimeEntry { ended_at: Some(at), ..current };

        // Anything already queued happened before this and must land first,
        // so a lone pause call would close the wrong entry.
        if !waiting.is_empty() {
            let settled = self.flush(token, api).settled;
            return Ok(Settled { entry: ended, queued: !settled });
        }

        let result = match ended_at {
            Some(ended_at) => api.stop_timer(token, Some(ended_at), Some(&op_id), None),
            None => api.pause_timer(token, Some(&op_id)),
        };
        match result {
            Ok(entry) => {
                // It landed: the record written ahead of it has nothing left to do.
                let rest: Vec<_> = self.load().into_iter().filter(|op| op.op_id() != Some(op_id.as_str())).collect();
                self.save(&rest);
                Ok(Settled { entry, queued: false })
            }
            Err(_) => Ok(Settled { entry: ended, queued: true }),
        }
    }

    fn queue_stop(&self, at: &str, op_id: &str) -> ApiResult<Settled> {
        let Some(current) = self.running.read() else {
            return Err(ApiError::Http { status: 0, message: "No timer is currently running.".into() });
        };
        let mut ops = self.load();
        ops.push(self.stamp(PendingOp::Stop {
            at: at.to_owned(),
            op_id: Some(op_id.to_owned()),
            owner: None,
            entry_id: server_entry_id(&current),
        }));
        self.save(&ops);
        self.running.write(None);
        Ok(Settled { entry: TimeEntry { ended_at: Some(at.to_owned()), ..current }, queued: true })
    }

    /// `idle_seconds`: the stretch an idle Keep folds back in, reported
    /// because only the agent knows when input stopped.
    pub fn start(
        &self,
        token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        api: &impl TimerApi,
        started_at: Option<&str>,
        idle_seconds: Option<u64>,
    ) -> ApiResult<Settled> {
        let at = started_at.map(str::to_owned).unwrap_or_else(|| (self.now)());
        let op_id = new_op_id();
        let queue = || Ok(self.queue_start(project_id, task_id, &at, &op_id, idle_seconds));
        if let Some(answer) = self.settle_first(token, api, queue) {
            return answer;
        }
        match send_start(api, token, project_id, task_id, started_at, &op_id, idle_seconds) {
            Ok(entry) => {
                self.running.write(Some(entry.clone()));
                Ok(Settled { entry, queued: false })
            }
            Err(e) if e.verdict() == Verdict::Undecided => queue(),
            Err(e) => Err(e),
        }
    }

    fn queue_start(&self, project_id: Option<&str>, task_id: Option<&str>, at: &str, op_id: &str, idle_seconds: Option<u64>) -> Settled {
        let mut ops = self.load();
        ops.push(self.stamp(start_op(project_id, task_id, at, op_id, idle_seconds)));
        self.save(&ops);
        let entry = self.local_entry(project_id.map(str::to_owned), task_id.map(str::to_owned), at);
        self.running.write(Some(entry.clone()));
        Settled { entry, queued: true }
    }

    /// Ends the running entry and starts the next at the same instant, as
    /// one request carrying both rows' ids — so a switch the server applied
    /// but couldn't answer isn't replayed as two anonymous ops, each then
    /// refused and reported as lost time.
    pub fn switch_to(&self, token: &str, project_id: Option<&str>, task_id: Option<&str>, api: &impl TimerApi) -> ApiResult<Settled> {
        let at = (self.now)();
        let (stop_op_id, start_op_id) = (new_op_id(), new_op_id());
        let queue = || Ok(self.queue_switch(project_id, task_id, &at, &stop_op_id, &start_op_id));
        if let Some(answer) = self.settle_first(token, api, queue) {
            return answer;
        }
        match api.switch_timer(token, project_id, task_id, Some(&stop_op_id), Some(&start_op_id)) {
            Ok(entry) => {
                self.running.write(Some(entry.clone()));
                Ok(Settled { entry, queued: false })
            }
            Err(e) if e.verdict() == Verdict::Undecided => queue(),
            Err(e) => Err(e),
        }
    }

    /// An offline switch is a stop and a start at the same instant.
    fn queue_switch(&self, project_id: Option<&str>, task_id: Option<&str>, at: &str, stop_op_id: &str, start_op_id: &str) -> Settled {
        let Some(current) = self.running.read() else {
            return self.queue_start(project_id, task_id, at, start_op_id, None);
        };
        let mut ops = self.load();
        ops.push(self.stamp(PendingOp::Stop {
            at: at.to_owned(),
            op_id: Some(stop_op_id.to_owned()),
            owner: None,
            entry_id: server_entry_id(&current),
        }));
        ops.push(self.stamp(start_op(project_id, task_id, at, start_op_id, None)));
        self.save(&ops);
        let entry = self.local_entry(project_id.map(str::to_owned), task_id.map(str::to_owned), at);
        self.running.write(Some(entry.clone()));
        Settled { entry, queued: true }
    }

    /// Splits the running entry now, on the same Project and Task — where
    /// what the time is changes (Record activity flipped, midnight). Through
    /// `switch_to`: one transaction, and not re-checked against work limits,
    /// so it can't leave somebody with no timer. `None` when nothing runs; a
    /// paused entry is already closed.
    pub fn split_running(&self, token: &str, api: &impl TimerApi) -> Option<ApiResult<Settled>> {
        let current = self.running.read().filter(|e| e.ended_at.is_none() && e.paused_at.is_none())?;
        Some(self.switch_to(token, current.project_id.as_deref(), current.task_id.as_deref(), api))
    }
}

fn start_op(project_id: Option<&str>, task_id: Option<&str>, at: &str, op_id: &str, idle_seconds: Option<u64>) -> PendingOp {
    PendingOp::Start {
        at: at.to_owned(),
        project_id: project_id.map(str::to_owned),
        task_id: task_id.map(str::to_owned),
        op_id: Some(op_id.to_owned()),
        owner: None,
        idle_seconds: idle_seconds.filter(|s| *s > 0),
    }
}

/// The backend refuses fields it has never heard of with a 400, which the
/// queue reads as a refusal — an agent ahead of its backend would lose a
/// whole idle-Keep restart rather than the annotation on it. So one retry
/// without `idleSeconds`, same op id, so nothing double-counts.
fn send_start(
    api: &impl TimerApi,
    token: &str,
    project_id: Option<&str>,
    task_id: Option<&str>,
    started_at: Option<&str>,
    op_id: &str,
    idle_seconds: Option<u64>,
) -> ApiResult<TimeEntry> {
    let result = api.start_timer(token, project_id, task_id, started_at, Some(op_id), idle_seconds);
    match (&result, idle_seconds) {
        (Err(ApiError::Http { status: 400, .. }), Some(_)) => api.start_timer(token, project_id, task_id, started_at, Some(op_id), None),
        _ => result,
    }
}

/// As `send_start`, for a backend that hasn't heard of `entryId`.
fn send_stop(api: &impl TimerApi, token: &str, at: &str, op_id: Option<&str>, entry_id: Option<&str>) -> ApiResult<TimeEntry> {
    let result = api.stop_timer(token, Some(at), op_id, entry_id);
    match (&result, entry_id) {
        (Err(ApiError::Http { status: 400, .. }), Some(_)) => api.stop_timer(token, Some(at), op_id, None),
        _ => result,
    }
}

/// For whole-file rewrites that never touch the running entry.
struct NoRunning;

impl RunningEntryStore for NoRunning {
    fn read(&self) -> Option<TimeEntry> {
        None
    }
    fn write(&self, _: Option<TimeEntry>) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    #[derive(Clone, Default)]
    struct MemRunning(Rc<RefCell<Option<TimeEntry>>>);
    impl RunningEntryStore for MemRunning {
        fn read(&self) -> Option<TimeEntry> {
            self.0.borrow().clone()
        }
        fn write(&self, entry: Option<TimeEntry>) {
            *self.0.borrow_mut() = entry;
        }
    }

    #[derive(Debug, Clone, PartialEq)]
    enum Call {
        Start { project: Option<String>, at: Option<String>, op_id: Option<String>, idle: Option<u64> },
        Stop { at: Option<String>, op_id: Option<String>, entry_id: Option<String> },
        Pause { op_id: Option<String> },
        Switch { project: Option<String>, stop_op_id: Option<String>, start_op_id: Option<String> },
    }

    /// Answers from a script of results, offline once the script runs out.
    #[derive(Default)]
    struct FakeApi {
        calls: RefCell<Vec<Call>>,
        script: RefCell<Vec<ApiResult<TimeEntry>>>,
    }
    impl FakeApi {
        fn offline() -> Self {
            Self::default()
        }
        fn answering(results: Vec<ApiResult<TimeEntry>>) -> Self {
            Self { calls: RefCell::default(), script: RefCell::new(results.into_iter().rev().collect()) }
        }
        fn next(&self) -> ApiResult<TimeEntry> {
            self.script.borrow_mut().pop().unwrap_or(Err(ApiError::Unreachable("offline".into())))
        }
    }
    impl TimerApi for FakeApi {
        fn start_timer(&self, _: &str, p: Option<&str>, _: Option<&str>, at: Option<&str>, op: Option<&str>, idle: Option<u64>) -> ApiResult<TimeEntry> {
            self.calls.borrow_mut().push(Call::Start { project: p.map(Into::into), at: at.map(Into::into), op_id: op.map(Into::into), idle });
            self.next()
        }
        fn stop_timer(&self, _: &str, at: Option<&str>, op: Option<&str>, entry: Option<&str>) -> ApiResult<TimeEntry> {
            self.calls.borrow_mut().push(Call::Stop { at: at.map(Into::into), op_id: op.map(Into::into), entry_id: entry.map(Into::into) });
            self.next()
        }
        fn pause_timer(&self, _: &str, op: Option<&str>) -> ApiResult<TimeEntry> {
            self.calls.borrow_mut().push(Call::Pause { op_id: op.map(Into::into) });
            self.next()
        }
        fn switch_timer(&self, _: &str, p: Option<&str>, _: Option<&str>, stop: Option<&str>, start: Option<&str>) -> ApiResult<TimeEntry> {
            self.calls.borrow_mut().push(Call::Switch { project: p.map(Into::into), stop_op_id: stop.map(Into::into), start_op_id: start.map(Into::into) });
            self.next()
        }
    }

    fn entry(id: &str, started: &str, ended: Option<&str>) -> TimeEntry {
        TimeEntry {
            id: id.into(),
            project_id: Some("p1".into()),
            task_id: None,
            started_at: started.into(),
            ended_at: ended.map(Into::into),
            paused_at: None,
            paused_seconds: 0,
        }
    }

    fn http(status: u16, message: &str) -> ApiError {
        ApiError::Http { status, message: message.into() }
    }

    /// A backoff shared by every `PendingOps` a test builds, as the tracker's is.
    fn backoff() -> &'static Mutex<Backoff> {
        Box::leak(Box::default())
    }

    fn ops(dir: &Path, running: MemRunning, now: &'static str) -> PendingOps<'static, MemRunning> {
        ops_for(dir, running, now, None, backoff())
    }

    fn ops_for(dir: &Path, running: MemRunning, now: &'static str, owner: Option<&str>, b: &'static Mutex<Backoff>) -> PendingOps<'static, MemRunning> {
        PendingOps::with_clock(dir, running, owner, b, move || now.to_owned())
    }

    const T8: &str = "2026-10-30T08:00:00.000Z";
    const T9: &str = "2026-10-30T09:00:00.000Z";

    #[test]
    fn an_offline_start_then_stop_replays_in_order_with_original_times_and_op_ids() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let offline = FakeApi::offline();

        let started = ops(dir.path(), running.clone(), T8).start("t", Some("p1"), None, &offline, None, None).unwrap();
        assert!(started.queued && started.entry.id.starts_with("offline-"));
        let stopped = ops(dir.path(), running.clone(), T9).pause("t", &offline).unwrap();
        assert!(stopped.queued);
        assert_eq!(stopped.entry.ended_at.as_deref(), Some(T9));

        let queued = ops(dir.path(), running.clone(), "x").load();
        let online = FakeApi::answering(vec![Ok(entry("e1", T8, None)), Ok(entry("e1", T8, Some(T9)))]);
        let flushed = ops(dir.path(), running.clone(), "x").flush("t", &online);
        assert_eq!(flushed, FlushResult { settled: true, refused: vec![], signed_out: false, unreachable: false });
        let (PendingOp::Start { op_id: start_id, .. }, PendingOp::Stop { op_id: stop_id, entry_id, .. }) = (&queued[0], &queued[1]) else {
            panic!("expected start then stop, got {queued:?}");
        };
        // The stop ended an entry invented offline: it names no server row.
        assert_eq!(*entry_id, None);
        assert_eq!(
            *online.calls.borrow(),
            vec![
                Call::Start { project: Some("p1".into()), at: Some(T8.into()), op_id: start_id.clone(), idle: None },
                Call::Stop { at: Some(T9.into()), op_id: stop_id.clone(), entry_id: None },
            ]
        );
        assert!(!dir.path().join(FILE_NAME).exists());
    }

    // The case the id exists for: the request the server applied but whose
    // answer never came back must replay under the same name.
    #[test]
    fn the_first_attempt_and_its_queued_copy_share_one_op_id() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        running.write(Some(entry("e1", T8, None)));
        let api = FakeApi::offline();
        ops(dir.path(), running.clone(), T9).pause("t", &api).unwrap();
        let Call::Pause { op_id: Some(sent) } = &api.calls.borrow()[0] else { panic!("no op id on the pause") };
        let queued_ops = ops(dir.path(), running, "x").load();
        let [PendingOp::Stop { op_id: Some(queued), entry_id, .. }] = queued_ops.as_slice() else { panic!() };
        assert_eq!(sent, queued);
        assert_eq!(entry_id.as_deref(), Some("e1"), "a queued stop names the entry it ends");
    }

    #[test]
    fn a_transport_failure_mid_flush_keeps_the_rest_for_later_with_the_same_op_ids() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), T8);
        p.start("t", Some("p1"), None, &FakeApi::offline(), None, None).unwrap();
        p.pause("t", &FakeApi::offline()).unwrap();
        let before = p.load();

        // The start lands, then the connection drops again.
        let flaky = FakeApi::answering(vec![Ok(entry("e1", T8, None))]);
        let r = p.flush("t", &flaky);
        assert!(!r.settled && r.unreachable);
        assert_eq!(p.load(), before[1..].to_vec());
        assert!(p.is_due(), "an outage sets no wait: only trying notices the reconnect");
    }

    // A deploy or an overloaded minute during a reconnect used to delete
    // hours somebody had really worked.
    #[test]
    fn an_undecided_answer_keeps_the_op_and_backs_off() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let b = backoff();
        let p = ops_for(dir.path(), running.clone(), T8, None, b).with_backoff_clock(|| 1_000_000, 0.0);
        p.start("t", Some("p1"), None, &FakeApi::offline(), None, None).unwrap();

        let busy = FakeApi::answering(vec![Err(http(503, "Service Unavailable"))]);
        let r = p.flush("t", &busy);
        assert_eq!((r.settled, r.refused.len(), r.unreachable), (false, 0, false));
        assert_eq!(p.load().len(), 1);
        assert!(!p.is_due(), "a server that answered is left alone for a while");
        // Nothing is sent while waiting…
        let api = FakeApi::answering(vec![Ok(entry("e1", T8, None))]);
        assert!(!p.flush("t", &api).settled);
        assert!(api.calls.borrow().is_empty());
        // …unless somebody is quitting or signing out.
        p.retry_now();
        assert!(p.flush("t", &api).settled);
        assert_eq!(b.lock().unwrap().attempts, 0, "progress resets the backoff");
    }

    #[test]
    fn a_click_the_server_cannot_decide_about_is_queued() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let api = FakeApi::answering(vec![Err(http(502, "Bad Gateway"))]);
        let started = ops(dir.path(), running.clone(), T8).start("t", Some("p1"), None, &api, None, None).unwrap();
        assert!(started.queued);
        // A proxy's 502 is no verdict; a 409 is.
        let api = FakeApi::answering(vec![Err(http(409, "A timer is already running"))]);
        let dir2 = tempfile::tempdir().unwrap();
        let refused = ops(dir2.path(), MemRunning::default(), T8).start("t", Some("p1"), None, &api, None, None);
        assert_eq!(refused.unwrap_err().message(), "A timer is already running");
        assert!(!ops(dir2.path(), MemRunning::default(), "x").has_pending());
    }

    #[test]
    fn a_refused_start_drops_its_stop_and_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), T8);
        p.start("t", Some("p1"), None, &FakeApi::offline(), None, None).unwrap();
        p.pause("t", &FakeApi::offline()).unwrap();

        let refusing = FakeApi::answering(vec![Err(http(403, "Project archived"))]);
        let result = p.flush("t", &refusing);
        assert!(result.settled);
        assert_eq!(result.refused.len(), 1);
        assert_eq!(result.refused[0].message, "Project archived");
        // The orphaned stop was never sent.
        assert_eq!(refusing.calls.borrow().len(), 1);
    }

    #[test]
    fn a_sign_out_mid_replay_keeps_the_hours_and_refuses_the_click() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), T8);
        p.start("t", Some("p1"), None, &FakeApi::offline(), None, None).unwrap();

        let revoked = FakeApi::answering(vec![Err(ApiError::Unauthorized("revoked".into()))]);
        let r = p.flush("t", &revoked);
        assert_eq!((r.settled, r.signed_out, r.refused.len()), (false, true, 0));
        assert_eq!(p.load().len(), 1, "still this person's: their next sign-in replays it");

        let revoked = FakeApi::answering(vec![Err(ApiError::Unauthorized("revoked".into()))]);
        let click = p.stop_at("t", &revoked, None);
        assert!(matches!(click, Err(ApiError::Unauthorized(_))));
        assert_eq!(p.load().len(), 1, "nothing new is queued in front of a dead session");
    }

    #[test]
    fn a_replayed_stop_names_its_entry_and_drops_the_name_for_an_older_backend() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        running.write(Some(entry("e1", T8, None)));
        let p = ops(dir.path(), running.clone(), T9);
        p.pause("t", &FakeApi::offline()).unwrap();

        let older = FakeApi::answering(vec![Err(http(400, "property entryId should not exist")), Ok(entry("e1", T8, Some(T9)))]);
        assert!(p.flush("t", &older).settled);
        let calls = older.calls.borrow();
        let (Call::Stop { entry_id: first, op_id: a, .. }, Call::Stop { entry_id: second, op_id: b, .. }) = (&calls[0], &calls[1]) else {
            panic!("{calls:?}")
        };
        assert_eq!((first.as_deref(), second.as_deref()), (Some("e1"), None));
        assert_eq!(a, b, "the retry is the same op");
    }

    #[test]
    fn a_kept_idle_stretch_is_reported_and_dropped_for_an_older_backend() {
        let dir = tempfile::tempdir().unwrap();
        let older = FakeApi::answering(vec![Err(http(400, "property idleSeconds should not exist")), Ok(entry("e2", T8, None))]);
        let started = ops(dir.path(), MemRunning::default(), T9).start("t", Some("p1"), None, &older, Some(T8), Some(600)).unwrap();
        assert!(!started.queued);
        let calls = older.calls.borrow();
        assert!(matches!(&calls[0], Call::Start { idle: Some(600), .. }));
        assert!(matches!(&calls[1], Call::Start { idle: None, .. }));

        // Offline, the queued start keeps it for the replay.
        let dir = tempfile::tempdir().unwrap();
        let p = ops(dir.path(), MemRunning::default(), T9);
        p.start("t", Some("p1"), None, &FakeApi::offline(), Some(T8), Some(600)).unwrap();
        assert!(matches!(p.load().as_slice(), [PendingOp::Start { idle_seconds: Some(600), .. }]));
    }

    #[test]
    fn a_switch_carries_one_id_per_row_and_queues_them_as_stop_then_start() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        running.write(Some(entry("e1", T8, None)));
        let api = FakeApi::offline();
        let switched = ops(dir.path(), running.clone(), T9).switch_to("t", Some("p2"), None, &api).unwrap();
        assert!(switched.queued);
        let Call::Switch { stop_op_id: Some(stop), start_op_id: Some(start), .. } = &api.calls.borrow()[0] else { panic!() };
        let queued = ops(dir.path(), running, "x").load();
        assert!(matches!(queued.as_slice(),
            [PendingOp::Stop { op_id: Some(a), entry_id: Some(e), .. }, PendingOp::Start { op_id: Some(b), project_id: Some(p), .. }]
            if a == stop && b == start && e == "e1" && p == "p2"));
    }

    #[test]
    fn split_running_switches_to_the_same_project_or_says_there_is_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), T9);
        assert!(p.split_running("t", &FakeApi::offline()).is_none());
        running.write(Some(entry("e1", T8, None)));
        let api = FakeApi::answering(vec![Ok(entry("e2", T9, None))]);
        assert_eq!(p.split_running("t", &api).unwrap().unwrap().entry.id, "e2");
        assert!(matches!(&api.calls.borrow()[0], Call::Switch { project: Some(p), .. } if p == "p1"));
    }

    // One Device serves everybody on a machine.
    #[test]
    fn each_person_replays_only_their_own_and_keeps_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let b = backoff();
        let alice = ops_for(dir.path(), MemRunning::default(), T8, Some("user:a|org:o"), b);
        alice.start("t", Some("p1"), None, &FakeApi::offline(), None, None).unwrap();
        let bob = ops_for(dir.path(), MemRunning::default(), T9, Some("user:b|org:o"), b);
        assert!(bob.load().is_empty());
        bob.start("t", Some("p2"), None, &FakeApi::offline(), None, None).unwrap();

        let api = FakeApi::answering(vec![Ok(entry("e9", T9, None))]);
        assert!(bob.flush("t", &api).settled);
        assert_eq!(api.calls.borrow().len(), 1, "bob's start only");
        assert_eq!(alice.load().len(), 1, "alice's waits for her");

        assert_eq!(bob.discard_other_owners("user:b|org:o"), 1);
        assert!(alice.load().is_empty());
    }

    #[test]
    fn unowned_ops_are_adopted_by_whoever_is_signed_in() {
        let dir = tempfile::tempdir().unwrap();
        ops(dir.path(), MemRunning::default(), T8).start("t", Some("p1"), None, &FakeApi::offline(), None, None).unwrap();
        let mine = ops_for(dir.path(), MemRunning::default(), T8, Some("user:a|org:o"), backoff());
        assert!(mine.load().is_empty());
        mine.adopt_unowned("user:a|org:o");
        assert_eq!(mine.load().len(), 1);
    }

    #[test]
    fn a_new_action_waits_behind_an_unsettled_backlog() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), T8);
        p.start("t", Some("p1"), None, &FakeApi::offline(), None, None).unwrap();
        // Still offline: the stop must queue behind the start, not go first.
        let stop = p.stop_at("t", &FakeApi::offline(), None).unwrap();
        assert!(stop.queued);
        assert!(matches!(p.load().as_slice(), [PendingOp::Start { .. }, PendingOp::Stop { .. }]));
    }

    #[test]
    fn stopping_offline_with_nothing_running_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let p = ops(dir.path(), MemRunning::default(), T8);
        assert_eq!(p.pause("t", &FakeApi::offline()).unwrap_err().message(), "No timer is currently running.");
        assert!(!p.has_pending());
    }

    #[test]
    fn pause_durably_writes_ahead_and_clears_once_it_lands() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        running.write(Some(entry("e1", T8, None)));
        let p = ops(dir.path(), running.clone(), T9);

        // Offline: the stop stays on disk for the next launch.
        let r = p.pause_durably("t", &FakeApi::offline(), Some("2026-10-30T08:50:00.000Z")).unwrap();
        assert!(r.queued);
        assert!(matches!(p.load().as_slice(), [PendingOp::Stop { at, entry_id: Some(e), .. }] if at == "2026-10-30T08:50:00.000Z" && e == "e1"));

        // Online: written ahead, then removed once the server has it.
        let dir2 = tempfile::tempdir().unwrap();
        let running2 = MemRunning::default();
        running2.write(Some(entry("e1", T8, None)));
        let p2 = ops(dir2.path(), running2.clone(), T9);
        let api = FakeApi::answering(vec![Ok(entry("e1", T8, Some("2026-10-30T08:50:00.000Z")))]);
        let r = p2.pause_durably("t", &api, Some("2026-10-30T08:50:00.000Z")).unwrap();
        assert!(!r.queued);
        assert!(!p2.has_pending());
        assert!(matches!(&api.calls.borrow()[0], Call::Stop { at: Some(at), op_id: Some(_), .. } if at == "2026-10-30T08:50:00.000Z"));
        // A plain pause carries its op id too.
        let dir3 = tempfile::tempdir().unwrap();
        let running3 = MemRunning::default();
        running3.write(Some(entry("e1", T8, None)));
        let api = FakeApi::answering(vec![Ok(entry("e1", T8, Some(T9)))]);
        ops(dir3.path(), running3, T9).pause_durably("t", &api, None).unwrap();
        assert!(matches!(&api.calls.borrow()[0], Call::Pause { op_id: Some(_) }));
    }

    #[test]
    fn reads_the_electron_agents_file_format() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(FILE_NAME),
            r#"[{"type":"start","at":"2026-10-30T08:00:00.000Z","projectId":"p1","taskId":null,"opId":"a","owner":"user:u|org:o","idleSeconds":60},{"type":"stop","at":"2026-10-30T09:00:00.000Z","entryId":"e1","owner":"user:u|org:o"}]"#,
        )
        .unwrap();
        let p = ops_for(dir.path(), MemRunning::default(), "x", Some("user:u|org:o"), backoff());
        assert_eq!(
            p.load(),
            vec![
                PendingOp::Start {
                    at: T8.into(),
                    project_id: Some("p1".into()),
                    task_id: None,
                    op_id: Some("a".into()),
                    owner: Some("user:u|org:o".into()),
                    idle_seconds: Some(60),
                },
                PendingOp::Stop { at: T9.into(), op_id: None, owner: Some("user:u|org:o".into()), entry_id: Some("e1".into()) },
            ]
        );
    }
}
