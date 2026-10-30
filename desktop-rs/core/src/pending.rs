//! Start/stop while the server can't be reached — the counterpart of
//! `desktop/src/main/pending-timer-ops.ts`, same file and format.
//!
//! Pausing ends the entry (the backend's `pause` is a stop), so every action
//! reduces to "stop at T" and/or "start at T". They are recorded in order,
//! persisted so a quit or crash doesn't lose them, and replayed with their
//! original times once the server is reachable — so hours land when the
//! person pressed the button, not when the connection came back. Each op
//! carries an `opId`, generated once and reused on every replay, so a
//! reconnect that dies after the server committed can't write the hours
//! twice (docs/adr/0025).

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::api::{ApiClient, ApiError, ApiResult, TimeEntry};

const FILE_NAME: &str = "pending-timer-ops.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum PendingOp {
    Stop {
        at: String,
        #[serde(default)]
        op_id: Option<String>,
    },
    Start {
        at: String,
        project_id: Option<String>,
        task_id: Option<String>,
        #[serde(default)]
        op_id: Option<String>,
    },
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
    ) -> ApiResult<TimeEntry>;
    fn stop_timer(&self, token: &str, ended_at: Option<&str>, op_id: Option<&str>) -> ApiResult<TimeEntry>;
    fn pause_timer(&self, token: &str) -> ApiResult<TimeEntry>;
}

impl TimerApi for ApiClient {
    fn start_timer(
        &self,
        token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        started_at: Option<&str>,
        op_id: Option<&str>,
    ) -> ApiResult<TimeEntry> {
        ApiClient::start_timer(self, token, project_id, task_id, started_at, op_id)
    }
    fn stop_timer(&self, token: &str, ended_at: Option<&str>, op_id: Option<&str>) -> ApiResult<TimeEntry> {
        ApiClient::stop_timer(self, token, ended_at, op_id)
    }
    fn pause_timer(&self, token: &str) -> ApiResult<TimeEntry> {
        ApiClient::pause_timer(self, token)
    }
}

/// Where the entry believed to be running is kept between calls, so an
/// offline stop after a restart still has an entry to end.
pub trait RunningEntryStore {
    fn read(&self) -> Option<TimeEntry>;
    fn write(&self, entry: Option<TimeEntry>);
}

fn is_transport_failure<T>(result: &ApiResult<T>) -> bool {
    matches!(result, Err(ApiError::Unreachable(_)))
}

fn new_op_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub struct PendingOps<R: RunningEntryStore> {
    path: PathBuf,
    running: R,
    now: Box<dyn Fn() -> String + Send + Sync>,
}

impl<R: RunningEntryStore> PendingOps<R> {
    pub fn new(data_dir: &Path, running: R) -> Self {
        Self::with_clock(data_dir, running, crate::now_iso)
    }

    pub fn with_clock(data_dir: &Path, running: R, now: impl Fn() -> String + Send + Sync + 'static) -> Self {
        Self { path: data_dir.join(FILE_NAME), running, now: Box::new(now) }
    }

    pub fn load(&self) -> Vec<PendingOp> {
        fs::read(&self.path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save(&self, ops: &[PendingOp]) {
        if ops.is_empty() {
            let _ = fs::remove_file(&self.path);
            return;
        }
        if let Ok(json) = serde_json::to_vec(ops) {
            if let Err(e) = crate::write_atomic(&self.path, &json) {
                eprintln!("could not save pending timer ops: {e}");
            }
        }
    }

    pub fn has_pending(&self) -> bool {
        !self.load().is_empty()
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
        while let Some(op) = ops.first().cloned() {
            let result = match &op {
                PendingOp::Stop { at, op_id } => api.stop_timer(token, Some(at), op_id.as_deref()),
                PendingOp::Start { at, project_id, task_id, op_id } => api.start_timer(
                    token,
                    project_id.as_deref(),
                    task_id.as_deref(),
                    Some(at),
                    op_id.as_deref(),
                ),
            };
            if is_transport_failure(&result) {
                break;
            }
            if let Ok(entry) = &result {
                if entry.ended_at.is_none() {
                    self.running.write(Some(entry.clone()));
                }
            }
            // The server will refuse it however often it is asked: the time
            // is lost, and saying so is the least that is owed.
            if let Err(err) = &result {
                if !matches!(err, ApiError::Unauthorized(_)) {
                    refused.push(RefusedOp { op: op.clone(), message: err.message().to_owned() });
                }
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
        FlushResult { settled: ops.is_empty(), refused }
    }

    /// Anything waiting happened before this click and must reach the server
    /// first; `true` when it could not, so this action has to queue too.
    fn blocked_by_backlog(&self, token: &str, api: &impl TimerApi) -> bool {
        self.has_pending() && !self.flush(token, api).settled
    }

    pub fn pause(&self, token: &str, api: &impl TimerApi) -> ApiResult<Settled> {
        let at = (self.now)();
        if self.blocked_by_backlog(token, api) {
            return self.queue_stop(&at);
        }
        let result = api.pause_timer(token);
        if is_transport_failure(&result) {
            return self.queue_stop(&at);
        }
        let entry = result?;
        self.running.write(None);
        Ok(Settled { entry, queued: false })
    }

    /// Ends the running entry, queueing it when the server can't be reached.
    /// `ended_at` reaches the server only when the caller means to backdate
    /// (the backend reads it as an idle discard); the queued record still
    /// needs a concrete instant and uses now.
    pub fn stop_at(&self, token: &str, api: &impl TimerApi, ended_at: Option<&str>) -> ApiResult<Settled> {
        let at = ended_at.map(str::to_owned).unwrap_or_else(|| (self.now)());
        if self.blocked_by_backlog(token, api) {
            return self.queue_stop(&at);
        }
        let result = api.stop_timer(token, ended_at, None);
        if is_transport_failure(&result) {
            return self.queue_stop(&at);
        }
        let entry = result?;
        self.running.write(None);
        Ok(Settled { entry, queued: false })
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
        with_stop.push(PendingOp::Stop { at: at.clone(), op_id: Some(op_id.clone()) });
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
            Some(ended_at) => api.stop_timer(token, Some(ended_at), Some(&op_id)),
            None => api.pause_timer(token),
        };
        match result {
            Ok(entry) => {
                // It landed: the record written ahead of it has nothing left to do.
                let rest: Vec<_> = self
                    .load()
                    .into_iter()
                    .filter(|op| !matches!(op, PendingOp::Stop { op_id: Some(id), .. } if *id == op_id))
                    .collect();
                self.save(&rest);
                Ok(Settled { entry, queued: false })
            }
            Err(_) => Ok(Settled { entry: ended, queued: true }),
        }
    }

    fn queue_stop(&self, at: &str) -> ApiResult<Settled> {
        let Some(current) = self.running.read() else {
            return Err(ApiError::Http { status: 0, message: "No timer is currently running.".into() });
        };
        let mut ops = self.load();
        ops.push(PendingOp::Stop { at: at.to_owned(), op_id: Some(new_op_id()) });
        self.save(&ops);
        self.running.write(None);
        Ok(Settled { entry: TimeEntry { ended_at: Some(at.to_owned()), ..current }, queued: true })
    }

    pub fn start(
        &self,
        token: &str,
        project_id: Option<&str>,
        task_id: Option<&str>,
        api: &impl TimerApi,
        started_at: Option<&str>,
    ) -> ApiResult<Settled> {
        let at = started_at.map(str::to_owned).unwrap_or_else(|| (self.now)());
        if self.blocked_by_backlog(token, api) {
            return Ok(self.queue_start(project_id, task_id, &at));
        }
        let result = api.start_timer(token, project_id, task_id, started_at, None);
        if is_transport_failure(&result) {
            return Ok(self.queue_start(project_id, task_id, &at));
        }
        let entry = result?;
        self.running.write(Some(entry.clone()));
        Ok(Settled { entry, queued: false })
    }

    fn queue_start(&self, project_id: Option<&str>, task_id: Option<&str>, at: &str) -> Settled {
        let mut ops = self.load();
        ops.push(PendingOp::Start {
            at: at.to_owned(),
            project_id: project_id.map(str::to_owned),
            task_id: task_id.map(str::to_owned),
            op_id: Some(new_op_id()),
        });
        self.save(&ops);
        let entry = self.local_entry(project_id.map(str::to_owned), task_id.map(str::to_owned), at);
        self.running.write(Some(entry.clone()));
        Settled { entry, queued: true }
    }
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
        Start { project: Option<String>, at: Option<String>, op_id: Option<String> },
        Stop { at: Option<String>, op_id: Option<String> },
        Pause,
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
        fn start_timer(&self, _: &str, p: Option<&str>, _: Option<&str>, at: Option<&str>, op: Option<&str>) -> ApiResult<TimeEntry> {
            self.calls.borrow_mut().push(Call::Start { project: p.map(Into::into), at: at.map(Into::into), op_id: op.map(Into::into) });
            self.next()
        }
        fn stop_timer(&self, _: &str, at: Option<&str>, op: Option<&str>) -> ApiResult<TimeEntry> {
            self.calls.borrow_mut().push(Call::Stop { at: at.map(Into::into), op_id: op.map(Into::into) });
            self.next()
        }
        fn pause_timer(&self, _: &str) -> ApiResult<TimeEntry> {
            self.calls.borrow_mut().push(Call::Pause);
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

    fn ops(dir: &Path, running: MemRunning, now: &'static str) -> PendingOps<MemRunning> {
        PendingOps::with_clock(dir, running, move || now.to_owned())
    }

    #[test]
    fn an_offline_start_then_stop_replays_in_order_with_original_times_and_op_ids() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let offline = FakeApi::offline();

        let started = ops(dir.path(), running.clone(), "2026-10-30T08:00:00.000Z")
            .start("t", Some("p1"), None, &offline, None)
            .unwrap();
        assert!(started.queued && started.entry.id.starts_with("offline-"));
        let stopped = ops(dir.path(), running.clone(), "2026-10-30T09:00:00.000Z").pause("t", &offline).unwrap();
        assert!(stopped.queued);
        assert_eq!(stopped.entry.ended_at.as_deref(), Some("2026-10-30T09:00:00.000Z"));

        let queued = ops(dir.path(), running.clone(), "x").load();
        let online = FakeApi::answering(vec![
            Ok(entry("e1", "2026-10-30T08:00:00.000Z", None)),
            Ok(entry("e1", "2026-10-30T08:00:00.000Z", Some("2026-10-30T09:00:00.000Z"))),
        ]);
        let flushed = ops(dir.path(), running.clone(), "x").flush("t", &online);
        assert_eq!(flushed, FlushResult { settled: true, refused: vec![] });
        let calls = online.calls.borrow();
        let (PendingOp::Start { op_id: start_id, .. }, PendingOp::Stop { op_id: stop_id, .. }) = (&queued[0], &queued[1]) else {
            panic!("expected start then stop, got {queued:?}");
        };
        assert_eq!(
            *calls,
            vec![
                Call::Start { project: Some("p1".into()), at: Some("2026-10-30T08:00:00.000Z".into()), op_id: start_id.clone() },
                Call::Stop { at: Some("2026-10-30T09:00:00.000Z".into()), op_id: stop_id.clone() },
            ]
        );
        assert!(!dir.path().join(FILE_NAME).exists());
    }

    #[test]
    fn a_transport_failure_mid_flush_keeps_the_rest_for_later_with_the_same_op_ids() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), "2026-10-30T08:00:00.000Z");
        p.start("t", Some("p1"), None, &FakeApi::offline(), None).unwrap();
        p.pause("t", &FakeApi::offline()).unwrap();
        let before = p.load();

        // The start lands, then the connection drops again.
        let flaky = FakeApi::answering(vec![Ok(entry("e1", "2026-10-30T08:00:00.000Z", None))]);
        assert!(!p.flush("t", &flaky).settled);
        assert_eq!(p.load(), before[1..].to_vec());
    }

    #[test]
    fn a_refused_start_drops_its_stop_and_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), "2026-10-30T08:00:00.000Z");
        p.start("t", Some("p1"), None, &FakeApi::offline(), None).unwrap();
        p.pause("t", &FakeApi::offline()).unwrap();

        let refusing = FakeApi::answering(vec![Err(ApiError::Http { status: 403, message: "Project archived".into() })]);
        let result = p.flush("t", &refusing);
        assert!(result.settled);
        assert_eq!(result.refused.len(), 1);
        assert_eq!(result.refused[0].message, "Project archived");
        // The orphaned stop was never sent.
        assert_eq!(refusing.calls.borrow().len(), 1);
    }

    #[test]
    fn a_new_action_waits_behind_an_unsettled_backlog() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        let p = ops(dir.path(), running.clone(), "2026-10-30T08:00:00.000Z");
        p.start("t", Some("p1"), None, &FakeApi::offline(), None).unwrap();
        // Still offline: the stop must queue behind the start, not go first.
        let stop = p.stop_at("t", &FakeApi::offline(), None).unwrap();
        assert!(stop.queued);
        assert!(matches!(p.load().as_slice(), [PendingOp::Start { .. }, PendingOp::Stop { .. }]));
    }

    #[test]
    fn stopping_offline_with_nothing_running_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let p = ops(dir.path(), MemRunning::default(), "2026-10-30T08:00:00.000Z");
        assert_eq!(p.pause("t", &FakeApi::offline()).unwrap_err().message(), "No timer is currently running.");
        assert!(!p.has_pending());
    }

    #[test]
    fn pause_durably_writes_ahead_and_clears_once_it_lands() {
        let dir = tempfile::tempdir().unwrap();
        let running = MemRunning::default();
        running.write(Some(entry("e1", "2026-10-30T08:00:00.000Z", None)));
        let p = ops(dir.path(), running.clone(), "2026-10-30T09:00:00.000Z");

        // Offline: the stop stays on disk for the next launch.
        let r = p.pause_durably("t", &FakeApi::offline(), Some("2026-10-30T08:50:00.000Z")).unwrap();
        assert!(r.queued);
        assert!(matches!(p.load().as_slice(), [PendingOp::Stop { at, .. }] if at == "2026-10-30T08:50:00.000Z"));

        // Online: written ahead, then removed once the server has it.
        let dir2 = tempfile::tempdir().unwrap();
        let running2 = MemRunning::default();
        running2.write(Some(entry("e1", "2026-10-30T08:00:00.000Z", None)));
        let p2 = ops(dir2.path(), running2.clone(), "2026-10-30T09:00:00.000Z");
        let api = FakeApi::answering(vec![Ok(entry("e1", "2026-10-30T08:00:00.000Z", Some("2026-10-30T08:50:00.000Z")))]);
        let r = p2.pause_durably("t", &api, Some("2026-10-30T08:50:00.000Z")).unwrap();
        assert!(!r.queued);
        assert!(!p2.has_pending());
        assert!(matches!(&api.calls.borrow()[0], Call::Stop { at: Some(at), op_id: Some(_) } if at == "2026-10-30T08:50:00.000Z"));
    }

    #[test]
    fn reads_the_electron_agents_file_format() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(FILE_NAME),
            r#"[{"type":"start","at":"2026-10-30T08:00:00.000Z","projectId":"p1","taskId":null,"opId":"a"},{"type":"stop","at":"2026-10-30T09:00:00.000Z"}]"#,
        )
        .unwrap();
        let p = ops(dir.path(), MemRunning::default(), "x");
        assert_eq!(
            p.load(),
            vec![
                PendingOp::Start { at: "2026-10-30T08:00:00.000Z".into(), project_id: Some("p1".into()), task_id: None, op_id: Some("a".into()) },
                PendingOp::Stop { at: "2026-10-30T09:00:00.000Z".into(), op_id: None },
            ]
        );
    }
}
