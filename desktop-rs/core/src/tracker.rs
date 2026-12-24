//! The signed-in agent's timer: online and offline start/stop, idle holds,
//! and what to do around sleep and quit. One per session; every method is
//! blocking and safe to call from any thread (the UI's workers, the power
//! watcher). Timer actions are serialised so a sleep landing mid-click
//! can't interleave two ops.

use std::path::Path;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::api::{ApiClient, ApiError, ApiResult, CompletedTotals, IdleHandling, IdlePolicy, Project, StopReason, TimeEntry};
use crate::cache::{OfflineCache, TodayTotals};
use crate::day;
use crate::idle::{self, HoldReason, IdleHold, IdleHoldStore, IdleReading, ReturnDecision, SleepWake};
use crate::pending::{not_before_start, Backoff, PendingOps, RefusedOp, RunningEntryStore, Settled};
use crate::session::Session;

/// Everything the main view shows, from the server or — offline — the cache.
#[derive(Debug, Clone, PartialEq)]
pub struct Status {
    pub projects_enabled: bool,
    /// Whether the organisation uses Projects has ever been heard. Until it
    /// has (a first launch offline), `projects_enabled` is a guess: nothing
    /// may start on it, or call it a change once the answer comes.
    pub projects_known: bool,
    pub projects: Vec<Project>,
    pub running: Option<TimeEntry>,
    /// The server's clock when `running` was read, for an exact elapsed time.
    pub server_now: Option<String>,
    /// The server's count of today's time across every open timer.
    pub worked_seconds: Option<u64>,
    pub idle_policy: Option<IdlePolicy>,
    /// The server couldn't be reached (or a backlog couldn't be sent).
    pub offline: bool,
    /// Actions waiting to reach the server.
    pub queued: usize,
    /// Offline actions the server refused since the last status, whichever
    /// replay met them.
    pub refused: Vec<RefusedOp>,
    /// When the organisation's day began (server clock, ms).
    pub day_start_ms: i64,
    /// The day's finished time, per project and overall; `None` when it
    /// isn't known (an older backend, or offline on a new day).
    pub totals: Option<CompletedTotals>,
    /// The server stopped the timer at a work-time limit (recently).
    pub limit_reached: Option<crate::api::LimitReached>,
    /// A sleep left the entry open and waking hasn't settled it yet: the
    /// running entry shown is the local one (the server may have swept
    /// it), and nothing should split or act on it until `settle_hold` has.
    pub sleep_unsettled: bool,
}

/// The server's clock minus ours, from one request: its `now` is taken as
/// read halfway between sending and hearing back, so the latency both ways
/// cancels out (Electron's `ServerClock`).
pub fn clock_offset_ms(server_now_ms: i64, sent_ms: i64, received_ms: i64) -> i64 {
    server_now_ms - (sent_ms + received_ms) / 2
}

/// Whether a new offset is worth writing down: within a second of the one
/// saved, rewriting the cache on every status would be all noise.
fn offset_worth_saving(saved: Option<i64>, measured: i64) -> bool {
    saved.is_none_or(|saved| (saved - measured).abs() >= 1000)
}

/// What one status fetch read from the server.
struct Fetched {
    projects_enabled: bool,
    projects: Vec<Project>,
    current: crate::api::CurrentTimer,
    idle_policy: Option<IdlePolicy>,
    day_start_ms: i64,
    totals: Option<CompletedTotals>,
}

/// The organisation's zone, as last heard.
fn zone_of(policy: Option<&IdlePolicy>) -> Option<&str> {
    policy.and_then(|p| p.timezone.as_deref())
}

/// Where a "last project" is remembered: the project and task a play
/// button starts when nothing is chosen, per person on this machine.
const LAST_PROJECT_FILE: &str = "last-project.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LastProject {
    owner: String,
    project_id: String,
    task_id: Option<String>,
    /// Most recent first, for the tray's Recent projects.
    #[serde(default)]
    recent_project_ids: Vec<String>,
}

/// How many projects the tray offers to switch to.
pub const RECENT_PROJECTS_LIMIT: usize = 3;

/// `project_id` first, then the others it displaces, up to the limit.
pub fn with_recent_project(recent: &[String], project_id: &str) -> Vec<String> {
    std::iter::once(project_id.to_owned())
        .chain(recent.iter().filter(|id| *id != project_id).cloned())
        .take(RECENT_PROJECTS_LIMIT)
        .collect()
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
    /// A sleep shorter than the timeout: the entry ran on through it.
    CarriedOn,
    /// With idle handling off, a sleep past the crash-recovery floor ended
    /// the entry at the sleep (`at`, server clock): said, not asked.
    StoppedForSleep { at: String },
}

/// What going to sleep did to the timer.
#[derive(Debug, Clone, PartialEq)]
pub enum SleepOutcome {
    /// Nothing was running.
    Nothing,
    /// Left running; waking decides (`HoldOutcome::CarriedOn` or a stop).
    Held,
    /// Paused at `at` (server clock): no idle policy cached yet to measure
    /// the sleep against, so it ended there, to be said on waking.
    Paused { at: String },
}

/// For quit, sleep and shutdown: their stop is on disk before the request,
/// so waiting out the full timeout on a hanging network only delays the
/// quit (5.5s measured) past logind's 5s — the next launch replays it.
const PARTING_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// What signing out now would do to what hasn't reached the server, or
/// `None` when everything has. Plain about consequences: timer changes stay
/// on this computer and are sent at this person's next sign-in here
/// (someone else signing in discards them); captures are deleted; and a
/// timer that can't be paused runs on until their next sign-in here
/// replays the pause.
pub fn sign_out_warning(timer_changes: usize, screenshots: usize, activity: usize, timer_stranded: bool) -> Option<String> {
    let mut parts = Vec::new();
    if timer_stranded {
        parts.push(
            "Your timer is running and Hi Day can't be reached to stop it. If you sign out now it keeps running until you sign in here again, when it's ended at the time you signed out — or stop it from the web app."
                .to_owned(),
        );
    }
    if timer_changes > 0 {
        parts.push(format!(
            "{} made while offline {} reached Hi Day. {} on this computer and {} sent the next time you sign in here — if someone else signs in first, {} lost.",
            plural(timer_changes, "timer change", "timer changes"),
            if timer_changes == 1 { "hasn't" } else { "haven't" },
            if timer_changes == 1 { "It stays" } else { "They stay" },
            if timer_changes == 1 { "is" } else { "are" },
            if timer_changes == 1 { "it's" } else { "they're" },
        ));
    }
    let what = match (screenshots, activity) {
        (0, 0) => None,
        (s, 0) => Some(plural(s, "screenshot", "screenshots")),
        (0, a) => Some(plural(a, "activity record", "activity records")),
        (s, a) => Some(format!("{} and {}", plural(s, "screenshot", "screenshots"), plural(a, "activity record", "activity records"))),
    };
    if let Some(what) = what {
        let one = screenshots + activity == 1;
        parts.push(format!(
            "{what} {} uploaded yet. Signing out deletes {} from this computer.",
            if one { "hasn't" } else { "haven't" },
            if one { "it" } else { "them" },
        ));
    }
    (!parts.is_empty()).then(|| {
        parts.push("Stay signed in and everything is sent once Hi Day can be reached.".into());
        parts.join(" ")
    })
}

#[cfg(test)]
mod tests {
    use super::sign_out_warning;

    #[test]
    fn the_servers_now_is_read_halfway_through_the_request() {
        // Sent at 1000, answered at 1400 with the server saying 11_200: the
        // server read its clock at our 1200, so it runs 10 s ahead.
        assert_eq!(super::clock_offset_ms(11_200, 1_000, 1_400), 10_000);
        assert_eq!(super::clock_offset_ms(500, 1_000, 1_000), -500, "a clock running ahead of the server");
    }

    #[test]
    fn writes_the_offset_down_only_when_it_moved_a_second_or_more() {
        assert!(super::offset_worth_saving(None, 3));
        assert!(!super::offset_worth_saving(Some(10_000), 10_900));
        assert!(super::offset_worth_saving(Some(10_000), 11_000));
        assert!(super::offset_worth_saving(Some(10_000), 8_000));
    }

    #[test]
    fn recent_projects_put_the_latest_first_without_repeats() {
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(super::with_recent_project(&ids(&["b", "a"]), "c"), ids(&["c", "b", "a"]));
        assert_eq!(super::with_recent_project(&ids(&["c", "b", "a"]), "a"), ids(&["a", "c", "b"]));
        assert_eq!(super::with_recent_project(&ids(&["c", "b", "a"]), "d"), ids(&["d", "c", "b"]));
    }

    #[test]
    fn nothing_unsent_means_no_warning() {
        assert_eq!(sign_out_warning(0, 0, 0, false), None);
    }

    #[test]
    fn each_kind_says_what_happens_to_it() {
        let text = sign_out_warning(1, 0, 0, false).unwrap();
        assert!(text.starts_with("1 timer change made while offline hasn't reached Hi Day. It stays on this computer and is sent the next time you sign in here"));
        let text = sign_out_warning(0, 0, 12, false).unwrap();
        assert_eq!(text, "12 activity records haven't uploaded yet. Signing out deletes them from this computer. Stay signed in and everything is sent once Hi Day can be reached.");
        let text = sign_out_warning(0, 3, 2, false).unwrap();
        assert!(text.starts_with("3 screenshots and 2 activity records haven't uploaded yet."));
        let text = sign_out_warning(0, 1, 0, false).unwrap();
        assert!(text.starts_with("1 screenshot hasn't uploaded yet. Signing out deletes it from this computer."));
        let text = sign_out_warning(2, 0, 1, true).unwrap();
        assert!(text.starts_with("Your timer is running and Hi Day can't be reached"));
        assert!(text.contains("2 timer changes made while offline haven't reached"));
        assert!(text.contains("1 activity record hasn't uploaded yet. Signing out deletes it"));
        assert!(text.ends_with("everything is sent once Hi Day can be reached."));
    }
}

pub struct Tracker {
    api: ApiClient,
    parting_api: ApiClient,
    session: Session,
    cache: OfflineCache,
    holds: IdleHoldStore,
    data_dir: std::path::PathBuf,
    /// Serialises timer actions. Held only around local state and short
    /// (`PARTING_TIMEOUT`) requests, never a full status fetch, so a sleep
    /// or quit never waits long for it.
    timer_lock: Mutex<()>,
    /// Bumped by every timer action, so a status fetch that raced one
    /// doesn't overwrite its result with the server's older view.
    generation: AtomicU64,
    last_idle: Mutex<Option<IdleReading>>,
    /// Server clock minus ours, so idle timestamps line up with the server's.
    server_offset_ms: AtomicI64,
    /// When queued timer changes may next be replayed.
    backoff: Mutex<Backoff>,
    owner: String,
    /// A timer left running by a crash, read before anything overwrites it.
    recovered: Mutex<Option<crate::recovery::Recovered>>,
    /// Why the last process went, when it went by itself (an update
    /// restart, a shutdown): what recovery names an ended entry.
    went_away: Option<crate::app_stop::WentAway>,
    /// A timer was found left running at launch: no auto-start this run.
    recovered_at_launch: bool,
    launch_notice: Mutex<Option<crate::app_stop::Notice>>,
    /// Refusals any replay met, until the next status hands them over.
    refusals: Mutex<Vec<RefusedOp>>,
    /// Held while a sleep is settled, so two can't send two stops.
    settling_sleep: Mutex<()>,
}

/// The cache as the queue's running-entry store, counting each write as a
/// local change: a status answer asked before a replay landed a start (or a
/// stop) is then older than the device's own view, and is ignored.
pub struct CountedRunning<'a> {
    cache: &'a OfflineCache,
    generation: &'a AtomicU64,
    server_offset_ms: &'a AtomicI64,
}

impl RunningEntryStore for CountedRunning<'_> {
    fn read(&self) -> Option<TimeEntry> {
        self.cache.read().running_entry
    }
    fn write(&self, entry: Option<TimeEntry>) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let now = idle::iso_from_ms(local_now_ms() + self.server_offset_ms.load(Ordering::Relaxed));
        self.cache.remember_running(entry, &now);
    }
    fn finished_offline(&self, entry: &TimeEntry) {
        self.cache.add_worked_offline(entry);
    }
}

/// Now on this machine's clock, in ms — what the power/quit paths capture
/// the moment their event arrives, before waiting for anything.
pub fn local_now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Tracker {
    pub fn new(api_base_url: &str, data_dir: &Path, session: Session) -> Self {
        let owner = session.owner();
        {
            let (cache, backoff) = (OfflineCache::new(data_dir, &session.device_id), Mutex::default());
            let pending = PendingOps::new(data_dir, &cache, Some(&owner), &backoff);
            // Queued before owners were recorded: whoever is signed in took them.
            pending.adopt_unowned(&owner);
            // Somebody else's offline hours never replay under this login.
            let gone = pending.discard_other_owners(&owner);
            if gone > 0 {
                eprintln!("discarded {gone} timer change(s) queued under another account");
            }
        }
        let cached = OfflineCache::new(data_dir, &session.device_id).read();
        // As last measured, so a launch that starts offline is on the
        // server's clock too.
        let offset = cached.server_clock_offset_ms.unwrap_or(0);
        // A sleep left the entry open, and the app didn't survive to wake:
        // the sleep hold knows better than crash recovery where it ended.
        let slept_open = IdleHoldStore::new(data_dir).load().is_some_and(|h| h.timer_running);
        let recovered = crate::recovery::recovered(&cached, local_now_ms() + offset).filter(|_| !slept_open);
        // How the last process went, if it went by itself: said once.
        let went_away = crate::app_stop::take(data_dir);
        let launch_notice = crate::app_stop::launch_notice(
            went_away.as_ref(),
            recovered.as_ref().map(|r| (r, crate::recovery::action_for(r.silent_for_ms, crate::recovery::floor_ms(), crate::recovery::window_ms()))),
        );
        Self {
            recovered_at_launch: recovered.is_some(),
            went_away: went_away.map(|w| w.reason),
            launch_notice: Mutex::new(launch_notice),
            owner,
            backoff: Mutex::default(),
            recovered: Mutex::new(recovered),
            api: ApiClient::new(api_base_url),
            parting_api: ApiClient::with_timeout(api_base_url, PARTING_TIMEOUT),
            cache: OfflineCache::new(data_dir, &session.device_id),
            holds: IdleHoldStore::new(data_dir),
            data_dir: data_dir.to_path_buf(),
            session,
            timer_lock: Mutex::new(()),
            generation: AtomicU64::new(0),
            last_idle: Mutex::new(None),
            server_offset_ms: AtomicI64::new(offset),
            refusals: Mutex::default(),
            settling_sleep: Mutex::default(),
        }
    }

    pub fn session(&self) -> &Session {
        &self.session
    }

    fn token(&self) -> &str {
        &self.session.device_token
    }

    fn running_store(&self) -> CountedRunning<'_> {
        CountedRunning { cache: &self.cache, generation: &self.generation, server_offset_ms: &self.server_offset_ms }
    }

    fn pending(&self) -> PendingOps<'_, CountedRunning<'_>> {
        let offset = self.server_offset_ms.load(Ordering::Relaxed);
        PendingOps::with_clock(&self.data_dir, self.running_store(), Some(&self.owner), &self.backoff, move || {
            idle::iso_from_ms(local_now_ms() + offset)
        })
        .reporting_to(&self.refusals)
    }

    /// Pending ops whose "now" is fixed at `at_local_ms` (server clock
    /// applied): the time a power event arrived, however late it's written.
    fn pending_at(&self, at_local_ms: i64) -> PendingOps<'_, CountedRunning<'_>> {
        let at = idle::iso_from_ms(at_local_ms + self.server_offset_ms.load(Ordering::Relaxed));
        PendingOps::with_clock(&self.data_dir, self.running_store(), Some(&self.owner), &self.backoff, move || at.clone())
            .reporting_to(&self.refusals)
    }

    /// Every refusal met since the last call.
    fn take_refusals(&self) -> Vec<RefusedOp> {
        std::mem::take(&mut *self.refusals.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Whoever's queued data is this session's (see `Session::owner`).
    pub fn owner(&self) -> &str {
        &self.owner
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.timer_lock.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The lock, for an action that changes the timer.
    fn act(&self) -> std::sync::MutexGuard<'_, ()> {
        let guard = self.lock();
        self.generation.fetch_add(1, Ordering::SeqCst);
        guard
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
        let status = self.read_status();
        // Before a sleep is settled the entry shown is last night's, which
        // the settle may end there: no evidence a timer ran today.
        if status.as_ref().is_ok_and(|s| s.running.is_some() && !s.sleep_unsettled) {
            crate::power_on::remember_timer_ran(&self.data_dir);
        }
        status
    }

    fn read_status(&self) -> ApiResult<Status> {
        // The replay holds the lock (short requests: a timeout just leaves an
        // op for next time, and its opId makes the retry safe); the fetch
        // doesn't, so a sleep or quit never queues behind a slow network.
        let (backlog_unreachable, generation) = {
            let _guard = self.lock();
            let pending = self.pending();
            let stuck = if pending.has_pending() {
                let flushed = pending.flush(self.token(), &self.parting_api);
                // The session is gone: sign out locally rather than retry a
                // dead token in silence. The queue stays for their next login.
                if flushed.signed_out {
                    return Err(ApiError::Unauthorized("You've been signed out — please log in to continue.".into()));
                }
                // Only an outage skips the fetch below. Waiting out a backoff,
                // or a 503, says nothing about being offline: the server is
                // asked, and a pending queue keeps the local view anyway.
                flushed.unreachable
            } else {
                false
            };
            (stuck, self.generation.load(Ordering::SeqCst))
        };

        let fetched = if backlog_unreachable { Err(ApiError::Unreachable(String::new())) } else { self.fetch() };

        let _guard = self.lock();
        let pending = self.pending();
        // A start/stop/hold landed while we fetched: the server's answer
        // predates it, so the local view of the running entry stands.
        // A sleep not yet settled: the server's view (an entry swept while
        // asleep, or a new day) mustn't replace the one the settle will end.
        let sleep_unsettled = self.holds.load().is_some_and(|h| h.timer_running);
        let raced = self.generation.load(Ordering::SeqCst) != generation || pending.has_pending() || sleep_unsettled;
        match fetched {
            Ok(Fetched { projects_enabled, projects, current, idle_policy, day_start_ms, mut totals }) => {
                // Timer changes still queued aren't in the server's figures
                // yet; the cached totals have them (`add_worked_offline`),
                // so they stand for the same day until the queue is sent.
                if pending.has_pending() {
                    let zone = zone_of(idle_policy.as_ref().or(self.cache.read().idle_policy.as_ref())).map(str::to_owned);
                    let day = day::day_key(day_start_ms, zone.as_deref());
                    if let Some(cached) = self.cache.read().today.filter(|t| t.day == day) {
                        totals = Some(cached.totals);
                    }
                }
                self.cache.update(|c| {
                    c.last_contact_at = Some(current.now.clone());
                    c.projects_enabled = Some(projects_enabled);
                    c.projects = Some(projects.clone());
                    if !raced {
                        crate::cache::set_running(c, current.entry.clone(), &current.now);
                    }
                    if idle_policy.is_some() {
                        c.idle_policy = idle_policy.clone();
                    }
                    if let Some(totals) = &totals {
                        let zone = zone_of(idle_policy.as_ref().or(c.idle_policy.as_ref()));
                        c.today = Some(TodayTotals { day: day::day_key(day_start_ms, zone), totals: totals.clone() });
                    }
                });
                let cached = self.cache.read();
                Ok(Status {
                    projects_enabled,
                    projects_known: true,
                    worked_seconds: if raced { None } else { current.worked_seconds },
                    projects,
                    running: if raced { cached.running_entry } else { current.entry },
                    server_now: (!raced).then_some(current.now),
                    idle_policy: idle_policy.or(cached.idle_policy),
                    offline: false,
                    queued: pending.load().len(),
                    refused: self.take_refusals(),
                    day_start_ms,
                    totals,
                    limit_reached: current.limit_reached,
                    sleep_unsettled,
                })
            }
            Err(ApiError::Unreachable(_)) => {
                let c = self.cache.read();
                let now_ms = self.now_ms();
                let zone = zone_of(c.idle_policy.as_ref());
                let today = day::day_key(now_ms, zone);
                let totals = c.today.filter(|t| t.day == today).map(|t| t.totals);
                Ok(Status {
                    limit_reached: None,
                    day_start_ms: day::start_of_day(now_ms, zone),
                    totals,
                    projects_enabled: c.projects_enabled.unwrap_or(true),
                    projects_known: c.projects_enabled.is_some(),
                    worked_seconds: None,
                    projects: c.projects.unwrap_or_default(),
                    running: c.running_entry,
                    server_now: None,
                    idle_policy: c.idle_policy,
                    offline: true,
                    queued: pending.load().len(),
                    // Handed over only with a status that shows them.
                    refused: self.take_refusals(),
                    sleep_unsettled,
                })
            }
            Err(other) => Err(other),
        }
    }

    fn fetch(&self) -> ApiResult<Fetched> {
        let token = self.token();
        let enabled = self.api.projects_setting(token)?.projects_enabled;
        let projects = if enabled { self.api.list_projects(token)? } else { Vec::new() };
        let current = self.ask_current(&self.api)?;
        // An older backend without the endpoint shouldn't block everything else.
        let policy = match self.api.idle_policy(token) {
            Ok(p) => Some(p),
            Err(ApiError::Unauthorized(m)) => return Err(ApiError::Unauthorized(m)),
            Err(_) => None,
        };
        // The day as the organisation counts it, on the server's clock.
        let now_ms = chrono::DateTime::parse_from_rfc3339(&current.now).map_or_else(|_| self.now_ms(), |d| d.timestamp_millis());
        let zone = policy.as_ref().and_then(|p| p.timezone.clone()).or_else(|| self.cache.read().idle_policy.and_then(|p| p.timezone));
        let day_start_ms = day::start_of_day(now_ms, zone.as_deref());
        let day_start = idle::iso_from_ms(day_start_ms);
        let totals = match self.api.completed_totals(token, &day_start, &current.now) {
            Ok(t) => Some(t),
            Err(ApiError::Unauthorized(m)) => return Err(ApiError::Unauthorized(m)),
            // The day's entries summed, then (when that fails too) what was
            // last known of the same day: a clock that drops to nothing for
            // one failed request reads as lost time.
            Err(_) => self
                .api
                .entries_between(token, &day_start, &current.now)
                .ok()
                .map(|entries| CompletedTotals::summed(&entries, current.entry.as_ref().map(|e| e.id.as_str())))
                .or_else(|| self.cache.read().today.filter(|t| t.day == day::day_key(day_start_ms, zone.as_deref())).map(|t| t.totals)),
        };
        Ok(Fetched { projects_enabled: enabled, projects, current, idle_policy: policy, day_start_ms, totals })
    }

    /// The running timer as the server has it. Every answer carries the
    /// server's clock, so every one sets ours by it.
    fn ask_current(&self, api: &ApiClient) -> ApiResult<crate::api::CurrentTimer> {
        let sent_ms = local_now_ms();
        let current = api.current_timer(self.token())?;
        if let Some(server_ms) = idle::ms_from_iso(&current.now) {
            let offset = clock_offset_ms(server_ms, sent_ms, local_now_ms());
            self.server_offset_ms.store(offset, Ordering::Relaxed);
            if offset_worth_saving(self.cache.read().server_clock_offset_ms, offset) {
                self.cache.update(|c| c.server_clock_offset_ms = Some(offset));
            }
        }
        Ok(current)
    }

    /// Whether the timer should start by itself now: a new power-on or day,
    /// with nothing running or waiting for an answer. Spends the occasion.
    pub fn auto_start_due(&self) -> bool {
        let blockers = crate::power_on::Blockers {
            // The remembered entry as well: with no connection the status
            // has nothing to say, and a machine still finding its network
            // mustn't start a second timer.
            timer_running: self.cache.read().running_entry.is_some() || self.pending().current().is_some(),
            awaiting_idle_answer: self.holds.load().is_some(),
            recovered_timer: self.recovered_at_launch,
        };
        crate::power_on::due(&self.data_dir, true, blockers)
    }

    /// Notes that the app is alive with the timer running — answer from the
    /// server or not, so an outage never reads as a crash at the next launch.
    pub fn touch_running(&self) {
        self.cache.touch_running(&self.now_iso());
    }

    /// The timer a crash left running, with what to do about it; once.
    pub fn take_recovery(&self) -> Option<(crate::recovery::Action, crate::recovery::Recovered)> {
        let recovered = self.recovered.lock().unwrap_or_else(|e| e.into_inner()).take()?;
        let action = crate::recovery::action_for(recovered.silent_for_ms, crate::recovery::floor_ms(), crate::recovery::window_ms());
        Some((action, recovered))
    }

    /// "No, stop it there": the entry ends where the app was last alive.
    pub fn end_recovered(&self, recovered: &crate::recovery::Recovered) -> ApiResult<Settled> {
        let _guard = self.act();
        let reason = crate::app_stop::recovered_stop_reason(self.went_away);
        let settled = self.pending().stop_at(self.token(), &self.api, Some(&recovered.last_seen_at), Some(reason));
        if settled.is_ok() {
            self.remember_stop(reason, &recovered.last_seen_at, Some(&recovered.entry), None);
        }
        settled
    }

    /// What the last process going away left to say, once.
    pub fn take_launch_notice(&self) -> Option<crate::app_stop::Notice> {
        self.launch_notice.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    pub fn went_away(&self) -> Option<crate::app_stop::WentAway> {
        self.went_away
    }

    /// "Restart to update" with a timer running: the entry stays open across
    /// the restart (crash recovery picks it up, usually carrying on without
    /// a word), and the next launch knows why it went. `false` when nothing
    /// runs, so the quit goes on as usual.
    pub fn prepare_update_restart(&self) -> bool {
        let _guard = self.act();
        if !self.pending().current().is_some_and(|e| e.paused_at.is_none()) {
            return false;
        }
        // Fresh, so the gap recovery measures is the restart alone.
        self.touch_running();
        crate::app_stop::remember(&self.data_dir, &crate::app_stop::PendingAppStop { reason: crate::app_stop::WentAway::Update, at: crate::now_iso() });
        true
    }

    /// The machine is going down with a timer running: the next launch says so.
    pub fn note_shutdown(&self) {
        if self.pending().current().is_some_and(|e| e.paused_at.is_none()) {
            crate::app_stop::remember(&self.data_dir, &crate::app_stop::PendingAppStop { reason: crate::app_stop::WentAway::Shutdown, at: crate::now_iso() });
        }
    }

    // --- Why Hi Day last stopped the timer ----------------------------------

    /// Written as Hi Day ends the timer itself, for the reminder to say.
    fn remember_stop(&self, reason: StopReason, at: &str, tracking: Option<&TimeEntry>, idle_minutes: Option<u32>) {
        crate::timer_log::write("app-stop", serde_json::json!({ "reason": reason.as_str(), "at": at, "entryId": tracking.map(|e| &e.id) }));
        crate::last_stop::save(
            &self.data_dir,
            &crate::last_stop::LastStop {
                reason,
                at: at.to_owned(),
                idle_minutes,
                project_id: tracking.and_then(|e| e.project_id.clone()),
                task_id: tracking.and_then(|e| e.task_id.clone()),
            },
        );
    }

    /// The server ended it (a work-time limit, the allowed-apps setting).
    pub fn remember_server_stop(&self, reason: StopReason) {
        self.remember_stop(reason, &self.now_iso(), None, None);
    }

    pub fn last_stop(&self) -> Option<crate::last_stop::LastStop> {
        crate::last_stop::load(&self.data_dir)
    }

    /// The timer runs again, or the person stopped it: what stopped the last
    /// one is settled.
    fn forget_stop(&self) {
        crate::last_stop::clear(&self.data_dir);
    }

    fn idle_stopped(&self, at: &str, tracking: Option<&TimeEntry>) {
        let minutes = idle::ms_from_iso(at).map(|at_ms| crate::last_stop::idle_minutes(at_ms, self.now_ms()));
        self.remember_stop(StopReason::Idle, at, tracking, minutes);
    }

    /// "I was working, keep that time": starts again from where the idle
    /// stop ended the entry, on the same work, with the whole gap sent as
    /// idle time kept (the flag an idle Keep sets, which admins see).
    pub fn keep_since_stop(&self) -> ApiResult<Settled> {
        let stop = self.last_stop().filter(crate::last_stop::offers_keep);
        let Some(stop) = stop else {
            return Err(ApiError::Http { status: 0, message: "Nothing is waiting to be kept.".into(), already_running: false });
        };
        let idle_seconds = idle::ms_from_iso(&stop.at).map(|at| ((self.now_ms() - at) / 1000).max(0) as u64);
        let _guard = self.act();
        let settled = self.pending().start(self.token(), stop.project_id.as_deref(), stop.task_id.as_deref(), &self.api, Some(&stop.at), idle_seconds);
        self.started(&settled);
        settled
    }

    fn started(&self, settled: &ApiResult<Settled>) {
        if settled.is_ok() {
            self.forget_stop();
        }
        self.remember_project(settled);
    }

    /// "Yes, keep tracking": usually nothing. If the server already closed
    /// the entry (past its grace), a stop now extends it to this moment and
    /// a fresh start carries the same work on — reopening has no endpoint.
    pub fn continue_recovered(&self, recovered: &crate::recovery::Recovered) -> ApiResult<()> {
        let current = self.ask_current(&self.api);
        let running = current.as_ref().is_ok_and(|c| c.entry.is_some());
        if !crate::recovery::needs_reopening(current.is_ok(), running) {
            return Ok(());
        }
        let _ = self.stop();
        self.start(recovered.entry.project_id.as_deref(), recovered.entry.task_id.as_deref(), None).map(|_| ())
    }

    /// How long since the server last answered anything; `None` if never.
    pub fn silent_for_ms(&self) -> Option<i64> {
        let last = self.cache.read().last_contact_at?;
        let at = chrono::DateTime::parse_from_rfc3339(&last).ok()?.timestamp_millis();
        Some(self.now_ms() - at)
    }

    /// A project's open tasks; offline, as last listed (none if never).
    pub fn tasks(&self, project_id: &str) -> ApiResult<Vec<crate::api::Task>> {
        match self.api.list_tasks(self.token(), project_id) {
            Ok(tasks) => {
                let open: Vec<_> = tasks.into_iter().filter(|t| t.status != "closed").collect();
                self.cache.update(|c| {
                    c.tasks.insert(project_id.to_owned(), open.clone());
                });
                Ok(open)
            }
            Err(ApiError::Unreachable(_)) => Ok(self.cache.read().tasks.get(project_id).cloned().unwrap_or_default()),
            Err(e) => Err(e),
        }
    }

    /// The project (and task) the timer last ran on for this person.
    pub fn last_project(&self) -> Option<(String, Option<String>)> {
        self.stored_last_project().map(|last| (last.project_id, last.task_id))
    }

    /// The projects the timer ran on lately, most recent first.
    pub fn recent_project_ids(&self) -> Vec<String> {
        self.stored_last_project().map_or_else(Vec::new, |last| {
            if last.recent_project_ids.is_empty() { vec![last.project_id] } else { last.recent_project_ids }
        })
    }

    fn stored_last_project(&self) -> Option<LastProject> {
        let last: LastProject = serde_json::from_slice(&std::fs::read(self.data_dir.join(LAST_PROJECT_FILE)).ok()?).ok()?;
        (last.owner == self.owner).then_some(last)
    }

    fn remember_project(&self, settled: &ApiResult<Settled>) {
        let Ok(Settled { entry, .. }) = settled else { return };
        let Some(project_id) = entry.project_id.clone().filter(|_| entry.ended_at.is_none()) else { return };
        let recent_project_ids = with_recent_project(&self.recent_project_ids(), &project_id);
        let last = LastProject { owner: self.owner.clone(), project_id, task_id: entry.task_id.clone(), recent_project_ids };
        if let Ok(json) = serde_json::to_vec(&last) {
            let _ = crate::write_atomic(&self.data_dir.join(LAST_PROJECT_FILE), &json);
        }
    }

    pub fn start(&self, project_id: Option<&str>, task_id: Option<&str>, started_at: Option<&str>) -> ApiResult<Settled> {
        let _guard = self.act();
        let settled = self.pending().start(self.token(), project_id, task_id, &self.api, started_at, None);
        self.started(&settled);
        settled
    }

    /// Changes project while the timer runs: one request ending this entry
    /// and starting the next.
    pub fn switch_to(&self, project_id: Option<&str>, task_id: Option<&str>) -> ApiResult<Settled> {
        let _guard = self.act();
        let settled = self.pending().switch_to(self.token(), project_id, task_id, &self.api);
        self.started(&settled);
        settled
    }

    /// Splits the running entry here (Record activity changed): the time
    /// either side is a different kind. `None` when nothing runs.
    pub fn split_running(&self) -> Option<ApiResult<Settled>> {
        let _guard = self.act();
        self.pending().split_running(self.token(), &self.api)
    }

    /// The person's own stop.
    pub fn stop(&self) -> ApiResult<Settled> {
        let _guard = self.act();
        self.forget_stop();
        self.pending().stop_at(self.token(), &self.api, None, None)
    }

    /// For quit and shutdown: written to disk before the network, replayed
    /// next launch if needed. `at_local_ms` is when the event arrived.
    pub fn pause_durably(&self, at_local_ms: i64, reason: StopReason) -> ApiResult<Settled> {
        let _guard = self.act();
        let pending = self.pending_at(at_local_ms);
        // Written before the network, as the stop itself is: this runs as
        // the process or the machine goes away.
        if let Some(running) = pending.current().filter(|e| e.paused_at.is_none()) {
            self.remember_stop(reason, &idle::iso_from_ms(at_local_ms + self.server_offset_ms.load(Ordering::Relaxed)), Some(&running), None);
        }
        // Somebody quitting is asking for one last try, backoff or not.
        pending.retry_now();
        pending.pause_durably(self.token(), &self.parting_api, None, Some(reason))
    }

    pub fn queued(&self) -> usize {
        self.pending().load().len()
    }

    /// Whether the server answers right now (short timeout).
    pub fn reachable(&self) -> bool {
        !matches!(self.ask_current(&self.parting_api), Err(ApiError::Unreachable(_)))
    }

    /// Tries to send queued timer changes now, backoff or not (someone is
    /// signing out or quitting); returns how many are left.
    pub fn flush_pending(&self) -> usize {
        let _guard = self.lock();
        let pending = self.pending();
        pending.retry_now();
        if pending.has_pending() {
            for refused in pending.flush(self.token(), &self.parting_api).refused {
                eprintln!("queued timer change refused: {}", refused.message);
            }
            // Left in the sink: a sign-out can still be cancelled, and the
            // next status then tells the person.
        }
        pending.load().len()
    }

    // --- Capture ---------------------------------------------------------

    /// A timer is running and not paused: what capture follows.
    pub fn is_tracking(&self) -> bool {
        self.cache.read().running_entry.is_some_and(|e| e.paused_at.is_none())
    }

    pub fn cached_capture_settings(&self) -> Option<crate::capture::CaptureSettings> {
        self.cache.read().capture_settings
    }

    pub fn remember_capture_settings(&self, settings: &crate::capture::CaptureSettings) {
        let now = self.now_iso();
        self.cache.update(|c| {
            c.capture_settings = Some(settings.clone());
            c.last_contact_at = Some(now);
        });
    }

    /// Capture may act on settings it can't confirm for up to a week; with
    /// no contact ever, or longer than that, it stops (docs/adr/0025).
    pub fn capture_trusted(&self) -> bool {
        let Some(last) = self.cache.read().last_contact_at else { return false };
        let Ok(last) = chrono::DateTime::parse_from_rfc3339(&last) else { return false };
        let silent_ms = self.now_ms() - last.timestamp_millis();
        silent_ms <= crate::capture::CAPTURE_TRUST_WINDOW.as_millis() as i64
    }

    // --- Idle --------------------------------------------------------------

    pub fn record_idle(&self, seconds: u64) {
        *self.last_idle.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(IdleReading { seconds, at_ms: local_now_ms() });
    }

    fn input_stopped_iso(&self, idle_seconds: u64) -> String {
        idle::iso_from_ms(self.now_ms() - idle_seconds as i64 * 1000)
    }

    /// While a hold exists the idle stretch is already being dealt with —
    /// after a wake, the idle reading still counts from before the sleep,
    /// and acting on it would overwrite the sleep hold or stop twice.
    fn hold_waiting(&self) -> bool {
        self.holds.load().is_some()
    }

    /// `auto_subtract`: end the entry where input stopped. `None` when a
    /// hold already covers the stretch: nothing to do, nothing to say.
    pub fn auto_stop(&self, idle_seconds: u64) -> ApiResult<Option<Settled>> {
        let _guard = self.act();
        if self.hold_waiting() {
            return Ok(None);
        }
        let at = self.input_stopped_iso(idle_seconds);
        let pending = self.pending();
        let before = pending.current();
        let settled = pending.stop_at(self.token(), &self.api, Some(&at), Some(StopReason::Idle))?;
        self.idle_stopped(&not_before_start(&at, before.as_ref()), before.as_ref());
        Ok(Some(settled))
    }

    /// `flag`: the hold is written first, so the stop that empties the timer
    /// can't also lose the question; it's withdrawn if the stop fails.
    pub fn hold_at_timeout(&self, idle_seconds: u64) -> ApiResult<Option<IdleHold>> {
        let _guard = self.act();
        if self.hold_waiting() {
            return Ok(None);
        }
        let pending = self.pending();
        let Some(running) = pending.current() else {
            return Err(ApiError::Http { status: 0, message: "No timer is currently running.".into(), already_running: false });
        };
        // Never before the entry began: Keep would otherwise count time
        // from before a timer that started itself.
        let idle_started_at = not_before_start(&self.input_stopped_iso(idle_seconds), Some(&running));
        let hold = IdleHold {
            project_id: running.project_id.clone(),
            task_id: running.task_id.clone(),
            idle_started_at,
            returned_at: None,
            reason: HoldReason::Timeout,
            timer_running: false,
        };
        self.holds.save(&hold);
        match pending.stop_at(self.token(), &self.api, Some(&hold.idle_started_at), Some(StopReason::Idle)) {
            Ok(_) => {
                self.idle_stopped(&hold.idle_started_at, Some(&running));
                Ok(Some(hold))
            }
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

    /// The machine is about to sleep. Sleep stops nothing: it notes where
    /// input stopped (with idle handling off, the sleep itself, since time
    /// without input still counts) and leaves the entry running, for waking
    /// to settle (`settle_hold`). Written to disk only — no request, and
    /// not behind a flush the timer lock might be waiting on — so it's down
    /// before the machine is. Should it never wake, the server ends the
    /// entry at the last heartbeat, and the stop sent on the next wake
    /// corrects that to where input stopped. With no idle policy cached yet
    /// there's nothing to measure against: it pauses as before.
    /// `at_local_ms` is when the signal arrived.
    pub fn hold_for_sleep(&self, at_local_ms: i64) -> SleepOutcome {
        let offset = self.server_offset_ms.load(Ordering::Relaxed);
        let Some(running) = self.cache.read().running_entry.filter(|e| e.paused_at.is_none()) else {
            return SleepOutcome::Nothing;
        };
        let Some(policy) = self.cache.read().idle_policy else {
            let _guard = self.act();
            let at = idle::iso_from_ms(at_local_ms + offset);
            // Recorded as every other stop is, for the reminder and the
            // "stopped at … when the computer went to sleep" line.
            self.remember_stop(StopReason::Sleep, &at, Some(&running), None);
            let pending = self.pending_at(at_local_ms);
            if let Err(e) = pending.pause_durably(self.token(), &self.parting_api, None, Some(StopReason::Sleep)) {
                eprintln!("pause on suspend failed: {}", e.message());
            }
            return SleepOutcome::Paused { at };
        };
        let held_from_ms = match policy.handling {
            IdleHandling::Off => at_local_ms,
            _ => idle::when_input_stopped(*self.last_idle.lock().unwrap_or_else(|e| e.into_inner()), at_local_ms),
        };
        let idle_started_at = not_before_start(&idle::iso_from_ms(held_from_ms + offset), Some(&running));
        self.holds.save(&IdleHold {
            project_id: running.project_id,
            task_id: running.task_id,
            idle_started_at,
            returned_at: None,
            reason: HoldReason::Sleep,
            timer_running: true,
        });
        SleepOutcome::Held
    }

    /// Settles a timer left running across a sleep: on wake, and at launch
    /// (a relaunch is a wake too). Back before the timeout the hold just
    /// goes; past it the entry ends where input stopped, as a named stop,
    /// and the hold is left as an ordinary one. The stop goes first and
    /// the hold changes after, so a crash between repeats the stop (a
    /// no-op) rather than losing the question. One at a time: a wake and a
    /// launch read arriving together must not send two stops.
    fn settle_slept_timer(&self) -> Option<HoldOutcome> {
        let _once = self.settling_sleep.lock().unwrap_or_else(|e| e.into_inner());
        let stored = self.holds.load().filter(|h| h.timer_running)?;
        let hold = self.holds.mark_returned(&self.now_iso()).unwrap_or(stored);
        let policy = self.cache.read().idle_policy;
        match idle::sleep_hold_on_wake(Some(&hold), policy.as_ref(), crate::recovery::floor_ms(), self.now_ms()) {
            SleepWake::Nothing => None,
            SleepWake::CarryOn => {
                self.holds.clear();
                Some(HoldOutcome::CarriedOn)
            }
            SleepWake::Stop => {
                {
                    let _guard = self.act();
                    let pending = self.pending();
                    if let Some(running) = pending.current() {
                        self.remember_stop(StopReason::Sleep, &hold.idle_started_at, Some(&running), None);
                    }
                    pending.retry_now();
                    let stopped = pending.pause_durably(self.token(), &self.parting_api, Some(&hold.idle_started_at), Some(StopReason::Sleep));
                    crate::timer_log::write(
                        "stopped-after-sleep",
                        serde_json::json!({
                            "entryId": stopped.as_ref().ok().map(|s| &s.entry.id),
                            "endedAt": hold.idle_started_at,
                            "queued": stopped.as_ref().ok().map(|s| s.queued),
                            "message": stopped.as_ref().err().map(ApiError::message),
                        }),
                    );
                    if let Err(e) = stopped {
                        eprintln!("stop after sleep failed: {}", e.message());
                    }
                }
                if policy.is_some_and(|p| p.handling == IdleHandling::Off) {
                    self.holds.clear();
                    return Some(HoldOutcome::StoppedForSleep { at: hold.idle_started_at });
                }
                self.holds.save(&IdleHold { timer_running: false, ..hold });
                None
            }
        }
    }

    /// The machine woke: whoever is there is back.
    pub fn mark_woke(&self) -> Option<IdleHold> {
        self.holds.mark_returned(&self.now_iso())
    }

    /// A manual start answers a waiting question: the stretch goes uncounted.
    pub fn clear_hold(&self) {
        self.holds.clear();
    }

    /// Settles a hold left by a sleep, or by a quit/crash while one waited.
    pub fn settle_hold(&self) -> Option<HoldOutcome> {
        // A timer the sleep left running is decided here, locally, before
        // the server is asked: its own entry would read as "tracking
        // elsewhere" and swallow the sleep.
        if let Some(outcome) = self.settle_slept_timer() {
            return Some(outcome);
        }
        let stored = self.holds.load()?;
        // The sleep's own stop may still be queued (the network often goes
        // down with the machine). Until it lands the server still shows the
        // entry it ended, which would read as "tracking elsewhere".
        let backlog_clear = {
            let _guard = self.lock();
            let pending = self.pending();
            !pending.has_pending() || {
                // Its refusals reach the person with the next status.
                pending.flush(self.token(), &self.parting_api).settled
            }
        };
        // Asked rather than assumed: after a sleep the local view is stale.
        if let Some(Ok(current)) = backlog_clear.then(|| self.ask_current(&self.api)) {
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
            ReturnDecision::Resume { started_at } => match self.restart_after_idle(&hold, &started_at, None) {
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
            return Err(ApiError::Http { status: 0, message: "Nothing is waiting for an answer.".into(), already_running: false });
        };
        let started_at = if keep { idle::keep_started_at(&hold) } else { idle::discard_started_at(&hold, &self.now_iso()) };
        // Kept time is idle time folded back in, and only the agent knows
        // when input stopped; a discarded stretch begins at the return.
        let idle_seconds = keep.then(|| idle::away_seconds(&hold, self.now_ms()));
        self.restart_after_idle(&hold, &started_at, idle_seconds)
    }

    /// "Assign to another project": the idle time is kept, on that project
    /// (with no task) — it was work, just not for what was running.
    pub fn assign_hold(&self, project_id: &str) -> ApiResult<Settled> {
        let Some(hold) = self.holds.load() else {
            return Err(ApiError::Http { status: 0, message: "Nothing is waiting for an answer.".into(), already_running: false });
        };
        let started_at = idle::keep_started_at(&hold);
        let idle_seconds = Some(idle::away_seconds(&hold, self.now_ms()));
        let elsewhere = IdleHold { project_id: Some(project_id.to_owned()), task_id: None, ..hold };
        self.restart_after_idle(&elsewhere, &started_at, idle_seconds)
    }

    /// Discard for a stretch tracked with no project, now that the server
    /// wants one named: tracking resumes on `project_id`.
    pub fn discard_hold_onto(&self, project_id: &str, task_id: Option<&str>) -> ApiResult<Settled> {
        let Some(hold) = self.holds.load() else {
            return Err(ApiError::Http { status: 0, message: "Nothing is waiting for an answer.".into(), already_running: false });
        };
        let started_at = idle::discard_started_at(&hold, &self.now_iso());
        let onto = IdleHold { project_id: Some(project_id.to_owned()), task_id: task_id.map(str::to_owned), ..hold };
        self.restart_after_idle(&onto, &started_at, None)
    }

    /// A refused restart (a work limit, say) keeps the hold, so the idle
    /// time can still be kept or discarded rather than vanishing.
    fn restart_after_idle(&self, hold: &IdleHold, started_at: &str, idle_seconds: Option<u64>) -> ApiResult<Settled> {
        let _guard = self.act();
        let settled = self.pending().start(
            self.token(),
            hold.project_id.as_deref(),
            hold.task_id.as_deref(),
            &self.api,
            Some(started_at),
            idle_seconds,
        );
        if settled.is_ok() {
            self.holds.clear();
        }
        // Play and the tray's Recent projects pick up where Keep or Assign left off.
        self.started(&settled);
        settled
    }

    // --- Sign out ----------------------------------------------------------

    /// Pause BEFORE revoking — afterwards the token is dead and the entry
    /// would run on unattended — then forget this session's local state.
    pub fn sign_out(&self) {
        {
            let _guard = self.act();
            let pending = self.pending();
            if pending.current().is_some() {
                let _ = pending.pause(self.token(), &self.api);
            }
        }
        self.api.logout(self.token());
        self.forget_session();
        // Queued timer changes stay: they're this person's hours, stamped
        // with them, and replay at their next sign-in here.
    }

    /// The session is over, whoever ended it — this person here, or the
    /// server revoking it (a 401). Projects, totals, settings and the
    /// running entry belong to it, not to this machine: the device id is
    /// shared by everyone who signs in here, so left behind they would
    /// greet the next person as their own ("Keep" for someone else's
    /// timer). The signed-out reminder is about signing back in, not any
    /// stop. An idle hold names no owner either: left, the next person
    /// would be asked about someone else's idle time, and a sleep hold's
    /// settle could pause their own timer. No network: the token may
    /// already be dead.
    /// Website sessions go too, sent or not, even with capture off and no
    /// agent to ask (the agent deletes its own queue, `discard_captures`).
    pub fn forget_session(&self) {
        self.cache.clear();
        self.holds.clear();
        self.forget_stop();
        crate::url::store::forget_all_at(&self.data_dir);
    }
}

#[cfg(test)]
mod sleep_tests {
    use super::*;
    use crate::api::IdleHandling;
    use crate::pending::PendingOp;

    /// A tracker whose server never answers, with `e1` running since two
    /// hours ago and `handling` cached as the idle policy.
    fn offline_tracker(dir: &Path, handling: Option<IdleHandling>) -> Tracker {
        let session = Session {
            email: "me@example.com".into(),
            name: "Me".into(),
            organisation_name: "Org".into(),
            device_id: "dev".into(),
            user_id: Some("u".into()),
            organisation_id: Some("o".into()),
            device_token: "token".into(),
        };
        let started = idle::iso_from_ms(local_now_ms() - 2 * 3_600_000);
        let t = Tracker::new("http://127.0.0.1:9", dir, session);
        t.cache.update(|c| {
            c.running_entry = Some(TimeEntry {
                id: "e1".into(),
                project_id: Some("p1".into()),
                task_id: None,
                started_at: started.clone(),
                ended_at: None,
                paused_at: None,
                paused_seconds: 0,
            });
            c.idle_policy = handling.map(|handling| IdlePolicy { handling, threshold_minutes: 5, timezone: None });
        });
        t
    }

    const MINUTE: i64 = 60_000;

    #[test]
    fn assigning_idle_time_makes_that_project_the_one_play_starts() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.cache.update(|c| c.running_entry = None);
        t.holds.save(&IdleHold {
            project_id: Some("p1".into()),
            task_id: None,
            idle_started_at: idle::iso_from_ms(local_now_ms() - 20 * MINUTE),
            returned_at: Some(crate::now_iso()),
            reason: HoldReason::Timeout,
            timer_running: false,
        });
        assert!(t.assign_hold("p2").is_ok_and(|s| s.queued));
        assert_eq!(t.hold(), None);
        assert_eq!(t.last_project(), Some(("p2".into(), None)));
    }

    #[test]
    fn a_revoked_session_leaves_nothing_for_the_next_person() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.remember_stop(StopReason::DailyLimit, &crate::now_iso(), t.cache.read().running_entry.as_ref(), None);
        assert_eq!(t.hold_for_sleep(local_now_ms()), SleepOutcome::Held);
        assert!(t.last_stop().is_some() && t.hold().is_some());
        t.forget_session();
        let cache = t.cache.read();
        assert!(cache.running_entry.is_none() && cache.idle_policy.is_none());
        assert!(t.last_stop().is_none(), "no crash recovery or Keep for the next person");
        assert!(t.hold().is_none(), "no idle question about someone else's time");
    }

    #[test]
    fn going_to_sleep_stops_nothing_and_sends_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        assert_eq!(t.hold_for_sleep(local_now_ms()), SleepOutcome::Held);
        assert!(t.hold().is_some_and(|h| h.timer_running && h.reason == HoldReason::Sleep));
        assert_eq!(t.queued(), 0);
        assert!(t.is_tracking(), "the entry is still running");
    }

    #[test]
    fn waking_before_the_timeout_carries_on_with_no_request() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.hold_for_sleep(local_now_ms() - MINUTE);
        assert_eq!(t.settle_hold(), Some(HoldOutcome::CarriedOn));
        assert_eq!(t.hold(), None);
        assert_eq!(t.queued(), 0);
        assert!(t.is_tracking());
    }

    #[test]
    fn waking_past_the_timeout_ends_the_entry_at_the_sleep_and_asks() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.hold_for_sleep(local_now_ms() - 60 * MINUTE);
        let slept_at = t.hold().unwrap().idle_started_at;
        let outcome = t.settle_hold();
        assert!(matches!(&outcome, Some(HoldOutcome::Ask(h)) if !h.timer_running && h.idle_started_at == slept_at), "{outcome:?}");
        // Offline, the stop waits: named, dated at the sleep, saying why.
        let queued = t.pending().load();
        assert!(matches!(queued.as_slice(),
            [PendingOp::Stop { at, entry_id: Some(e), reason: Some(r), .. }] if *at == slept_at && e == "e1" && r == "sleep"), "{queued:?}");
        assert!(!t.is_tracking());
    }

    #[test]
    fn a_stop_hi_day_makes_is_written_down_for_the_reminder_and_the_persons_own_clears_it() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Off));
        let slept_ms = local_now_ms() - 10 * MINUTE;
        t.hold_for_sleep(slept_ms);
        t.settle_hold();
        let stop = t.last_stop().expect("written");
        assert_eq!((stop.reason, stop.at.as_str(), stop.project_id.as_deref()), (StopReason::Sleep, idle::iso_from_ms(slept_ms).as_str(), Some("p1")));
        assert!(!crate::last_stop::offers_keep(&stop), "a sleep wasn't work Hi Day saw");
        // Started again (offline, queued): settled.
        t.start(Some("p1"), None, None).unwrap();
        assert_eq!(t.last_stop(), None);
        // A quit names itself, written before the network.
        t.pause_durably(local_now_ms(), StopReason::AppQuit).unwrap();
        assert_eq!(t.last_stop().map(|s| s.reason), Some(StopReason::AppQuit));
        // Nothing running: a second quit leaves the first reason.
        let _ = t.pause_durably(local_now_ms(), StopReason::Shutdown);
        assert_eq!(t.last_stop().map(|s| s.reason), Some(StopReason::AppQuit));
        t.start(Some("p1"), None, None).unwrap();
        t.pause_durably(local_now_ms(), StopReason::Shutdown).unwrap();
        t.stop().ok();
        assert_eq!(t.last_stop(), None, "the person's stop speaks for itself");
    }

    #[test]
    fn an_idle_stop_can_be_kept_from_the_reminder_with_the_gap_as_idle_time() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::AutoSubtract));
        t.auto_stop(12 * 60).unwrap().expect("stopped");
        let stop = t.last_stop().expect("written");
        assert_eq!((stop.reason, stop.idle_minutes), (StopReason::Idle, Some(12)));
        assert!(crate::last_stop::offers_keep(&stop));
        t.keep_since_stop().unwrap();
        assert_eq!(t.last_stop(), None);
        let queued = t.pending().load();
        assert!(matches!(queued.last(),
            Some(PendingOp::Start { at, idle_seconds: Some(secs), project_id: Some(p), .. })
                if *at == stop.at && (12 * 60..12 * 60 + 5).contains(secs) && p == "p1"), "{queued:?}");
        assert!(t.keep_since_stop().is_err(), "nothing left to keep");
    }

    fn relaunch(dir: &Path, t: Tracker) -> Tracker {
        let session = t.session.clone();
        drop(t);
        Tracker::new("http://127.0.0.1:9", dir, session)
    }

    #[test]
    fn an_update_restart_keeps_the_entry_open_and_the_next_launch_carries_it_on_without_a_word() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        assert!(t.prepare_update_restart());
        assert_eq!(t.queued(), 0, "nothing stopped");
        let t = relaunch(dir.path(), t);
        assert_eq!(t.went_away(), Some(crate::app_stop::WentAway::Update));
        assert_eq!(t.take_launch_notice(), None);
        let (action, recovered) = t.take_recovery().expect("picked up");
        assert_eq!((action, recovered.entry.id.as_str()), (crate::recovery::Action::Keep, "e1"));
        // Had the gap been long, the stop would name the update, not a crash.
        t.end_recovered(&recovered).unwrap();
        assert!(matches!(t.pending().load().as_slice(), [PendingOp::Stop { reason: Some(r), .. }] if r == "app_update"));
        assert_eq!(t.last_stop().map(|s| s.reason), Some(StopReason::AppUpdate));
        // Said once.
        let t = relaunch(dir.path(), t);
        assert_eq!(t.went_away(), None);
    }

    #[test]
    fn a_shutdown_is_said_at_the_next_launch() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.note_shutdown();
        t.pause_durably(local_now_ms(), StopReason::Shutdown).unwrap();
        let t = relaunch(dir.path(), t);
        assert!(t.take_recovery().is_none(), "the stop was written down");
        assert!(matches!(t.take_launch_notice(), Some(crate::app_stop::Notice { reason: crate::app_stop::NoticeReason::Shutdown, .. })));
        assert_eq!(t.take_launch_notice(), None);
    }

    #[test]
    fn nothing_running_means_nothing_to_keep_open_or_explain() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.cache.update(|c| c.running_entry = None);
        assert!(!t.prepare_update_restart());
        t.note_shutdown();
        let t = relaunch(dir.path(), t);
        assert_eq!((t.went_away(), t.take_launch_notice()), (None, None));
    }

    #[test]
    fn with_idle_handling_off_a_long_sleep_is_said_not_asked() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Off));
        let slept_ms = local_now_ms() - 10 * MINUTE;
        t.hold_for_sleep(slept_ms);
        assert_eq!(t.settle_hold(), Some(HoldOutcome::StoppedForSleep { at: idle::iso_from_ms(slept_ms) }));
        assert_eq!(t.hold(), None);
        assert_eq!(t.queued(), 1);
    }

    #[test]
    fn with_no_policy_cached_sleep_pauses_as_before() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), None);
        assert!(matches!(t.hold_for_sleep(local_now_ms()), SleepOutcome::Paused { .. }));
        assert_eq!(t.hold(), None);
        assert!(matches!(t.pending().load().as_slice(), [PendingOp::Stop { reason: Some(r), .. }] if r == "sleep"));
        assert_eq!(t.last_stop().map(|s| (s.reason, s.project_id)), Some((StopReason::Sleep, Some("p1".into()))));
        // Ended offline: on today's cached totals, so a restart still shows it.
        let worked = t.cache.read().today.map_or(0, |d| d.totals.worked_seconds);
        assert!((7190..=7210).contains(&worked), "{worked}");
    }

    #[test]
    fn the_idle_check_after_a_wake_leaves_the_sleep_hold_alone() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.hold_for_sleep(local_now_ms() - 60 * MINUTE);
        let before = t.hold();
        assert_eq!(t.hold_at_timeout(3_600), Ok(None));
        assert_eq!(t.auto_stop(3_600), Ok(None));
        assert_eq!(t.hold(), before);
        assert_eq!(t.queued(), 0);
    }

    #[test]
    fn a_status_read_before_the_wake_is_settled_keeps_the_entry_the_settle_will_end() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.hold_for_sleep(local_now_ms() - 60 * MINUTE);
        let status = t.status().unwrap();
        assert!(status.sleep_unsettled);
        assert_eq!(status.running.map(|e| e.id).as_deref(), Some("e1"));
        // And the settle still ends it with the named, backdated stop.
        assert!(matches!(t.settle_hold(), Some(HoldOutcome::Ask(_))));
        assert!(matches!(t.pending().load().as_slice(), [PendingOp::Stop { entry_id: Some(e), .. }] if e == "e1"));
        assert!(!t.status().unwrap().sleep_unsettled);
    }

    /// A server that answers "nothing running" (swept overnight) and
    /// accepts any stop, logging each request line it gets.
    fn sweeping_server() -> (String, std::sync::Arc<Mutex<Vec<String>>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let log = std::sync::Arc::new(Mutex::new(Vec::new()));
        let seen = log.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request = String::new();
                if reader.read_line(&mut request).is_err() {
                    continue;
                }
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                        break;
                    }
                    if let Some(v) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0; length];
                let _ = reader.read_exact(&mut body);
                let path = request.split_whitespace().nth(1).unwrap_or("").to_owned();
                seen.lock().unwrap().push(format!("{} {}", request.trim(), String::from_utf8_lossy(&body)));
                let now = idle::iso_from_ms(local_now_ms());
                let (status, json) = if path.starts_with("/device/projects-setting") {
                    (200, r#"{"projectsEnabled":false}"#.to_owned())
                } else if path.starts_with("/device/time-entries/current") {
                    (200, format!(r#"{{"entry":null,"now":"{now}"}}"#))
                } else if path.starts_with("/device/idle-policy") {
                    (200, r#"{"handling":"flag","thresholdMinutes":5}"#.to_owned())
                } else if path.starts_with("/device/time-entries/stop") {
                    (200, format!(r#"{{"id":"e1","projectId":"p1","taskId":null,"startedAt":"{now}","endedAt":"{now}","pausedAt":null,"pausedSeconds":0}}"#))
                } else {
                    (404, r#"{"message":"Not Found"}"#.to_owned())
                };
                let mut out = stream;
                let _ = write!(out, "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}", json.len());
            }
        });
        (base, log)
    }

    #[test]
    fn a_server_that_swept_the_entry_overnight_still_gets_the_named_stop_after_the_wake() {
        let dir = tempfile::tempdir().unwrap();
        let (base, log) = sweeping_server();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        let t = Tracker { api: ApiClient::new(&base), parting_api: ApiClient::new(&base), ..t };
        t.hold_for_sleep(local_now_ms() - 60 * MINUTE);
        let slept_at = t.hold().unwrap().idle_started_at;
        // A refresh lands before the wake is settled: the server says
        // nothing runs, but the local entry stands for the settle to end.
        let status = t.status().unwrap();
        assert!(status.sleep_unsettled && !status.offline);
        assert_eq!(status.running.map(|e| e.id).as_deref(), Some("e1"));
        // Nor does it say a timer ran today: the morning's auto-start stands.
        let state: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.path().join("setup-state.json")).unwrap_or_else(|_| b"{}".to_vec())).unwrap();
        assert!(state.get("lastTimerRunDay").is_none(), "{state}");
        assert!(matches!(t.settle_hold(), Some(HoldOutcome::Ask(_))));
        let stop = log.lock().unwrap().iter().find(|l| l.contains("/device/time-entries/stop")).cloned().expect("a stop was sent");
        let stop: String = stop.split_whitespace().collect();
        assert!(stop.contains(r#""entryId":"e1""#) && stop.contains(&format!(r#""endedAt":"{slept_at}""#)) && stop.contains(r#""reason":"sleep""#), "{stop}");
    }

    #[test]
    fn a_crash_while_asleep_is_settled_by_the_sleep_hold_not_crash_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let t = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        t.touch_running();
        t.hold_for_sleep(local_now_ms() - 60 * MINUTE);
        drop(t);
        let relaunched = offline_tracker(dir.path(), Some(IdleHandling::Flag));
        assert!(relaunched.take_recovery().is_none());
        assert!(matches!(relaunched.settle_hold(), Some(HoldOutcome::Ask(_))));
    }
}
