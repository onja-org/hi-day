//! The signed-in agent's timer: online and offline start/stop, idle holds,
//! and what to do around sleep and quit. One per session; every method is
//! blocking and safe to call from any thread (the UI's workers, the power
//! watcher). Timer actions are serialised so a sleep landing mid-click
//! can't interleave two ops.

use std::path::Path;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;

use crate::api::{ApiClient, ApiError, ApiResult, IdleHandling, IdlePolicy, Project, TimeEntry};
use crate::cache::OfflineCache;
use crate::idle::{self, HoldReason, IdleHold, IdleHoldStore, IdleReading, ReturnDecision};
use crate::pending::{PendingOps, RefusedOp, Settled};
use crate::session::Session;

/// Everything the main view shows, from the server or — offline — the cache.
#[derive(Debug, Clone, PartialEq)]
pub struct Status {
    pub projects_enabled: bool,
    pub projects: Vec<Project>,
    pub running: Option<TimeEntry>,
    /// The server's clock when `running` was read, for an exact elapsed time.
    pub server_now: Option<String>,
    pub idle_policy: Option<IdlePolicy>,
    /// The server couldn't be reached (or a backlog couldn't be sent).
    pub offline: bool,
    /// Actions waiting to reach the server.
    pub queued: usize,
    /// Offline actions the server refused while this refresh replayed them.
    pub refused: Vec<RefusedOp>,
}

/// What became of an idle hold found when the person is back.
#[derive(Debug, Clone, PartialEq)]
pub enum HoldOutcome {
    /// Back before the timeout: tracking picked up as if it never stopped.
    Resumed(Settled),
    /// Past the timeout: ask Keep/Discard.
    Ask(IdleHold),
    /// Past the timeout with `auto_subtract`: the idle time was dropped.
    StayedStopped { away_seconds: u64 },
    /// Already tracking again (started on the web, say); the stretch before
    /// that entry went uncounted.
    TrackingElsewhere { uncounted_seconds: Option<u64> },
}

/// For quit, sleep and shutdown: their stop is on disk before the request,
/// so waiting out the full timeout on a hanging network only delays the
/// quit (5.5s measured) past logind's 5s — the next launch replays it.
const PARTING_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

pub struct Tracker {
    api: ApiClient,
    parting_api: ApiClient,
    session: Session,
    cache: OfflineCache,
    holds: IdleHoldStore,
    data_dir: std::path::PathBuf,
    timer_lock: Mutex<()>,
    last_idle: Mutex<Option<IdleReading>>,
    /// Server clock minus ours, so idle timestamps line up with the server's.
    server_offset_ms: AtomicI64,
}

fn local_now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Tracker {
    pub fn new(api_base_url: &str, data_dir: &Path, session: Session) -> Self {
        Self {
            api: ApiClient::new(api_base_url),
            parting_api: ApiClient::with_timeout(api_base_url, PARTING_TIMEOUT),
            cache: OfflineCache::new(data_dir, &session.device_id),
            holds: IdleHoldStore::new(data_dir),
            data_dir: data_dir.to_path_buf(),
            session,
            timer_lock: Mutex::new(()),
            last_idle: Mutex::new(None),
            server_offset_ms: AtomicI64::new(0),
        }
    }

    pub fn session(&self) -> &Session {
        &self.session
    }

    fn token(&self) -> &str {
        &self.session.device_token
    }

    fn pending(&self) -> PendingOps<&OfflineCache> {
        let offset = self.server_offset_ms.load(Ordering::Relaxed);
        PendingOps::with_clock(&self.data_dir, &self.cache, move || idle::iso_from_ms(local_now_ms() + offset))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.timer_lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Now, on the server's clock.
    pub fn now_ms(&self) -> i64 {
        local_now_ms() + self.server_offset_ms.load(Ordering::Relaxed)
    }

    fn now_iso(&self) -> String {
        idle::iso_from_ms(self.now_ms())
    }

    /// Replays anything queued, then reads the server; offline, the cache.
    /// `Err` only when the server answered with an error (401 included).
    pub fn status(&self) -> ApiResult<Status> {
        let _guard = self.lock();
        let pending = self.pending();
        let mut refused = Vec::new();
        let mut backlog_stuck = false;
        if pending.has_pending() {
            let flushed = pending.flush(self.token(), &self.api);
            refused = flushed.refused;
            backlog_stuck = !flushed.settled;
        }

        let fetched = if backlog_stuck { Err(ApiError::Unreachable(String::new())) } else { self.fetch() };
        match fetched {
            Ok((projects_enabled, projects, current, idle_policy)) => {
                if let Some(server_ms) = chrono::DateTime::parse_from_rfc3339(&current.now).ok().map(|d| d.timestamp_millis()) {
                    self.server_offset_ms.store(server_ms - local_now_ms(), Ordering::Relaxed);
                }
                self.cache.update(|c| {
                    c.last_contact_at = Some(current.now.clone());
                    c.projects_enabled = Some(projects_enabled);
                    c.projects = Some(projects.clone());
                    c.running_entry = current.entry.clone();
                    if idle_policy.is_some() {
                        c.idle_policy = idle_policy;
                    }
                });
                Ok(Status {
                    projects_enabled,
                    projects,
                    running: current.entry,
                    server_now: Some(current.now),
                    idle_policy: idle_policy.or(self.cache.read().idle_policy),
                    offline: false,
                    queued: 0,
                    refused,
                })
            }
            Err(ApiError::Unreachable(_)) => {
                let c = self.cache.read();
                Ok(Status {
                    projects_enabled: c.projects_enabled.unwrap_or(true),
                    projects: c.projects.unwrap_or_default(),
                    running: c.running_entry,
                    server_now: None,
                    idle_policy: c.idle_policy,
                    offline: true,
                    queued: pending.load().len(),
                    refused,
                })
            }
            Err(other) => Err(other),
        }
    }

    fn fetch(&self) -> ApiResult<(bool, Vec<Project>, crate::api::CurrentTimer, Option<IdlePolicy>)> {
        let token = self.token();
        let enabled = self.api.projects_setting(token)?.projects_enabled;
        let projects = if enabled { self.api.list_projects(token)? } else { Vec::new() };
        let current = self.api.current_timer(token)?;
        // An older backend without the endpoint shouldn't block everything else.
        let policy = match self.api.idle_policy(token) {
            Ok(p) => Some(p),
            Err(ApiError::Unauthorized(m)) => return Err(ApiError::Unauthorized(m)),
            Err(_) => None,
        };
        Ok((enabled, projects, current, policy))
    }

    pub fn start(&self, project_id: Option<&str>, started_at: Option<&str>) -> ApiResult<Settled> {
        let _guard = self.lock();
        self.pending().start(self.token(), project_id, None, &self.api, started_at)
    }

    pub fn stop(&self) -> ApiResult<Settled> {
        let _guard = self.lock();
        self.pending().stop_at(self.token(), &self.api, None)
    }

    /// For quit: written to disk before the network, replayed next launch if needed.
    pub fn pause_durably(&self) -> ApiResult<Settled> {
        let _guard = self.lock();
        self.pending().pause_durably(self.token(), &self.parting_api, None)
    }

    pub fn queued(&self) -> usize {
        self.pending().load().len()
    }

    // --- Idle --------------------------------------------------------------

    pub fn record_idle(&self, seconds: u64) {
        *self.last_idle.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(IdleReading { seconds, at_ms: local_now_ms() });
    }

    fn input_stopped_iso(&self, idle_seconds: u64) -> String {
        idle::iso_from_ms(self.now_ms() - idle_seconds as i64 * 1000)
    }

    /// `auto_subtract`: end the entry where input stopped.
    pub fn auto_stop(&self, idle_seconds: u64) -> ApiResult<Settled> {
        let _guard = self.lock();
        let at = self.input_stopped_iso(idle_seconds);
        self.pending().stop_at(self.token(), &self.api, Some(&at))
    }

    /// `flag`: the hold is written first, so the stop that empties the timer
    /// can't also lose the question; it's withdrawn if the stop fails.
    pub fn hold_at_timeout(&self, idle_seconds: u64) -> ApiResult<IdleHold> {
        let _guard = self.lock();
        let pending = self.pending();
        let Some(running) = pending.current() else {
            return Err(ApiError::Http { status: 0, message: "No timer is currently running.".into() });
        };
        let hold = IdleHold {
            project_id: running.project_id,
            task_id: running.task_id,
            idle_started_at: self.input_stopped_iso(idle_seconds),
            returned_at: None,
            reason: HoldReason::Timeout,
        };
        self.holds.save(&hold);
        match pending.stop_at(self.token(), &self.api, Some(&hold.idle_started_at)) {
            Ok(_) => Ok(hold),
            Err(e) => {
                self.holds.clear();
                Err(e)
            }
        }
    }

    pub fn hold(&self) -> Option<IdleHold> {
        self.holds.load()
    }

    /// Input came back `idle_seconds` ago while a hold waits.
    pub fn mark_returned(&self, idle_seconds: u64) -> Option<IdleHold> {
        self.holds.mark_returned(&self.input_stopped_iso(idle_seconds))
    }

    /// The machine is about to sleep: with idle handling on, end the entry
    /// where input stopped and hold the stretch, to be resumed or asked
    /// about on wake; otherwise just pause. Runs under logind's delay lock.
    pub fn hold_for_sleep(&self) {
        let _guard = self.lock();
        let pending = self.pending();
        let running = pending.current().filter(|e| e.paused_at.is_none());
        let policy = self.cache.read().idle_policy.filter(|p| p.handling != IdleHandling::Off);
        let (Some(running), Some(_)) = (running, policy) else {
            if let Err(e) = pending.pause_durably(self.token(), &self.parting_api, None) {
                eprintln!("pause on suspend failed: {}", e.message());
            }
            return;
        };
        let reading = *self.last_idle.lock().unwrap_or_else(|e| e.into_inner());
        let stopped_ms = idle::when_input_stopped(reading, local_now_ms())
            + self.server_offset_ms.load(Ordering::Relaxed);
        let hold = IdleHold {
            project_id: running.project_id,
            task_id: running.task_id,
            idle_started_at: idle::iso_from_ms(stopped_ms),
            returned_at: None,
            reason: HoldReason::Sleep,
        };
        // Written before the stop, so a machine that never wakes still has it.
        self.holds.save(&hold);
        if let Err(e) = pending.pause_durably(self.token(), &self.parting_api, Some(&hold.idle_started_at)) {
            eprintln!("hold on suspend failed: {}", e.message());
        }
    }

    /// The machine woke: whoever is there is back.
    pub fn mark_woke(&self) -> Option<IdleHold> {
        self.holds.mark_returned(&self.now_iso())
    }

    /// Settles a hold left by a sleep, or by a quit/crash while one waited.
    pub fn settle_hold(&self) -> Option<HoldOutcome> {
        let stored = self.holds.load()?;
        // Asked rather than assumed: after a sleep the local view is stale.
        if let Ok(current) = self.api.current_timer(self.token()) {
            if let Some(live) = current.entry {
                self.holds.clear();
                let covers = live.started_at.as_str() <= stored.idle_started_at.as_str();
                return Some(HoldOutcome::TrackingElsewhere {
                    uncounted_seconds: (!covers).then(|| idle::away_seconds(&stored, self.now_ms())),
                });
            }
        }
        let hold = match stored.returned_at {
            Some(_) => stored,
            None => self.holds.mark_returned(&self.now_iso()).unwrap_or(stored),
        };
        // With no policy to measure against, asking is the one choice that loses nothing.
        let decision = match self.cache.read().idle_policy {
            Some(policy) => idle::decide_on_return(&hold, &policy, self.now_ms()),
            None => ReturnDecision::Ask,
        };
        Some(match decision {
            ReturnDecision::Resume { started_at } => match self.restart_after_idle(&hold, &started_at) {
                Ok(settled) => HoldOutcome::Resumed(settled),
                Err(_) => HoldOutcome::Ask(hold),
            },
            ReturnDecision::Ask => HoldOutcome::Ask(hold),
            ReturnDecision::StayStopped => {
                self.holds.clear();
                HoldOutcome::StayedStopped { away_seconds: idle::away_seconds(&hold, self.now_ms()) }
            }
        })
    }

    /// Keep (the idle time counts) or Discard (start from when they came back).
    pub fn resolve_hold(&self, keep: bool) -> ApiResult<Settled> {
        let Some(hold) = self.holds.load() else {
            return Err(ApiError::Http { status: 0, message: "Nothing is waiting for an answer.".into() });
        };
        let started_at = if keep { idle::keep_started_at(&hold) } else { idle::discard_started_at(&hold, &self.now_iso()) };
        self.restart_after_idle(&hold, &started_at)
    }

    /// A refused restart (a work limit, say) keeps the hold, so the idle
    /// time can still be kept or discarded rather than vanishing.
    fn restart_after_idle(&self, hold: &IdleHold, started_at: &str) -> ApiResult<Settled> {
        let _guard = self.lock();
        let settled = self.pending().start(
            self.token(),
            hold.project_id.as_deref(),
            hold.task_id.as_deref(),
            &self.api,
            Some(started_at),
        )?;
        self.holds.clear();
        Ok(settled)
    }

    // --- Sign out ----------------------------------------------------------

    /// Pause BEFORE revoking — afterwards the token is dead and the entry
    /// would run on unattended — then forget this session's local state.
    pub fn sign_out(&self) {
        {
            let _guard = self.lock();
            let pending = self.pending();
            if pending.current().is_some() {
                let _ = pending.pause(self.token(), &self.api);
            }
        }
        self.api.logout(self.token());
        self.cache.clear();
        self.holds.clear();
        let _ = std::fs::remove_file(self.data_dir.join("pending-timer-ops.json"));
    }
}
