//! The last answer the server gave to everything the agent needs — the
//! counterpart of `offline-cache.ts` (same file, the fields this agent uses
//! so far). Without it, starting offline reaches the signed-in screen with
//! no projects and a play button that does nothing (docs/adr/0025).
//!
//! Tied to a device id, so re-pairing as somebody else reads as empty.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::api::{CompletedTotals, IdlePolicy, Project, Task, TimeEntry};
use crate::pending::RunningEntryStore;

const FILE_NAME: &str = "offline-cache.json";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CacheState {
    pub device_id: Option<String>,
    /// When the server last answered anything at all.
    pub last_contact_at: Option<String>,
    pub projects_enabled: Option<bool>,
    pub projects: Option<Vec<Project>>,
    pub idle_policy: Option<IdlePolicy>,
    /// The entry believed to be running, so a restart offline can still stop it.
    pub running_entry: Option<TimeEntry>,
    /// When the app was last known to be alive with that entry running —
    /// crash recovery measures the unaccounted gap from here. Every
    /// ordinary quit and shutdown pauses first and clears it; a sleep
    /// leaves the entry running, with a hold that settles it on waking.
    pub running_seen_at: Option<String>,
    pub capture_settings: Option<crate::capture::CaptureSettings>,
    /// The day's totals, stamped with the organisation's day they belong
    /// to: offline shows what was tracked, and a new morning shows nothing
    /// rather than yesterday's.
    pub today: Option<TodayTotals>,
    /// Each project's open tasks, as last listed.
    pub tasks: std::collections::HashMap<String, Vec<Task>>,
    /// The server's clock minus this machine's, as last measured: a launch
    /// that starts offline still stamps timer actions on the server's clock.
    pub server_clock_offset_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TodayTotals {
    pub day: String,
    pub totals: CompletedTotals,
}

pub struct OfflineCache {
    path: PathBuf,
    device_id: String,
    /// Serialises read-modify-write: the UI's workers and the power-event
    /// thread both update it.
    lock: Mutex<()>,
}

impl OfflineCache {
    pub fn new(data_dir: &Path, device_id: &str) -> Self {
        Self { path: data_dir.join(FILE_NAME), device_id: device_id.to_owned(), lock: Mutex::new(()) }
    }

    fn read_unlocked(&self) -> CacheState {
        let state: CacheState =
            fs::read(&self.path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        if state.device_id.as_deref() == Some(&self.device_id) {
            state
        } else {
            CacheState { device_id: Some(self.device_id.clone()), ..Default::default() }
        }
    }

    pub fn read(&self) -> CacheState {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.read_unlocked()
    }

    pub fn update(&self, change: impl FnOnce(&mut CacheState)) {
        let _guard = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut state = self.read_unlocked();
        change(&mut state);
        if let Ok(json) = serde_json::to_vec(&state) {
            if let Err(e) = crate::write_atomic(&self.path, &json) {
                eprintln!("could not save the offline cache: {e}");
            }
        }
    }

    /// Notes the running entry, and that the app was alive at `now` (the
    /// server's clock: crash recovery sends it as a stop's time).
    pub fn remember_running(&self, entry: Option<TimeEntry>, now: &str) {
        self.update(|s| set_running(s, entry, now));
    }

    /// The app is alive and the entry still runs: a local fact, written
    /// whether or not the server answers, so an outage never reads as a crash.
    pub fn touch_running(&self, now: &str) {
        self.update(|s| {
            if s.running_entry.is_some() {
                s.running_seen_at = Some(now.to_owned());
            }
        });
    }

    pub fn clear(&self) {
        let _ = fs::remove_file(&self.path);
    }

    /// An entry that ended offline is only in the queue: no server figure
    /// has it yet, so the day's cached totals take it on here, or a restart
    /// shows the day as though the work never happened (Electron's
    /// `addWorkedSeconds`). The server's next totals replace these whole.
    /// A stretch ending on a new day starts that day's totals; the old
    /// day's are left alone, and only the part after midnight counts:
    /// a timer split at the day's start must not put yesterday on today.
    pub fn add_worked_offline(&self, entry: &TimeEntry) {
        let (Some(start), Some(end)) = (crate::idle::ms_from_iso(&entry.started_at), entry.ended_at.as_deref().and_then(crate::idle::ms_from_iso)) else {
            return;
        };
        self.update(|s| {
            let zone = s.idle_policy.as_ref().and_then(|p| p.timezone.as_deref());
            let day = crate::day::day_key(end, zone);
            let start = start.max(crate::day::start_of_day(end, zone));
            let seconds = (end - start) / 1000 - entry.paused_seconds.max(0);
            if seconds <= 0 {
                return;
            }
            let seconds = seconds as u64;
            // Ended on a day before the one cached (a stop backdated to a
            // sleep or a crash): that day is gone from view, and today's
            // figures aren't its to replace.
            if s.today.as_ref().is_some_and(|t| t.day > day) {
                return;
            }
            let today = s.today.take().filter(|t| t.day == day).unwrap_or_else(|| TodayTotals { day, totals: CompletedTotals::default() });
            let mut totals = today.totals;
            totals.worked_seconds += seconds;
            if let Some(id) = &entry.project_id {
                match totals.projects.iter_mut().find(|p| p.project_id.as_ref() == Some(id)) {
                    Some(p) => p.seconds += seconds,
                    None => totals.projects.push(crate::api::ProjectSeconds { project_id: Some(id.clone()), seconds }),
                }
            }
            s.today = Some(TodayTotals { day: today.day, totals });
        });
    }
}

impl RunningEntryStore for &OfflineCache {
    fn read(&self) -> Option<TimeEntry> {
        OfflineCache::read(self).running_entry
    }
    fn write(&self, entry: Option<TimeEntry>) {
        self.remember_running(entry, &crate::now_iso());
    }
    fn finished_offline(&self, entry: &TimeEntry) {
        self.add_worked_offline(entry);
    }
}

/// The running entry and its liveness (as of `now`), always together.
pub fn set_running(state: &mut CacheState, entry: Option<TimeEntry>, now: &str) {
    state.running_seen_at = entry.is_some().then(|| now.to_owned());
    state.running_entry = entry;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ended(project: Option<&str>, start: &str, end: &str, paused_seconds: i64) -> TimeEntry {
        TimeEntry {
            id: "e".into(),
            project_id: project.map(str::to_owned),
            task_id: None,
            started_at: start.into(),
            ended_at: Some(end.into()),
            paused_at: None,
            paused_seconds,
        }
    }

    #[test]
    fn work_finished_offline_joins_the_days_totals() {
        let dir = tempfile::tempdir().unwrap();
        let cache = OfflineCache::new(dir.path(), "d");
        cache.update(|s| {
            s.idle_policy = Some(IdlePolicy { handling: crate::api::IdleHandling::Flag, threshold_minutes: 5, timezone: Some("UTC".into()) });
            s.today = Some(TodayTotals {
                day: "2026-12-23".into(),
                totals: CompletedTotals {
                    worked_seconds: 600,
                    projects: vec![crate::api::ProjectSeconds { project_id: Some("p1".into()), seconds: 600 }],
                },
            });
        });
        cache.add_worked_offline(&ended(Some("p1"), "2026-12-23T09:00:00.000Z", "2026-12-23T10:00:00.000Z", 0));
        cache.add_worked_offline(&ended(Some("p2"), "2026-12-23T10:00:00.000Z", "2026-12-23T10:30:00.000Z", 300));
        cache.add_worked_offline(&ended(None, "2026-12-23T11:00:00.000Z", "2026-12-23T11:01:00.000Z", 0));
        let today = cache.read().today.unwrap();
        assert_eq!(today.day, "2026-12-23");
        assert_eq!(today.totals.worked_seconds, 600 + 3600 + 1500 + 60, "paused time isn't work");
        let p = |id: &str| today.totals.projects.iter().find(|p| p.project_id.as_deref() == Some(id)).unwrap().seconds;
        assert_eq!((p("p1"), p("p2")), (4200, 1500));
    }

    #[test]
    fn work_finished_on_a_new_day_starts_that_days_totals() {
        let dir = tempfile::tempdir().unwrap();
        let cache = OfflineCache::new(dir.path(), "d");
        cache.update(|s| {
            s.today = Some(TodayTotals { day: "2026-12-22".into(), totals: CompletedTotals { worked_seconds: 9999, projects: vec![] } })
        });
        // No zone cached: the machine's own calendar, so stay clear of midnight.
        cache.add_worked_offline(&ended(Some("p1"), "2026-12-23T11:00:00.000Z", "2026-12-23T12:00:00.000Z", 0));
        let today = cache.read().today.unwrap();
        assert_eq!(today.day, crate::day::day_key(crate::idle::ms_from_iso("2026-12-23T12:00:00.000Z").unwrap(), None));
        assert_eq!(today.totals.worked_seconds, 3600);
    }

    #[test]
    fn work_ending_on_an_earlier_day_leaves_todays_totals_alone() {
        let dir = tempfile::tempdir().unwrap();
        let cache = OfflineCache::new(dir.path(), "d");
        let today = TodayTotals { day: "2026-12-23".into(), totals: CompletedTotals { worked_seconds: 600, projects: vec![] } };
        cache.update(|s| {
            s.idle_policy = Some(IdlePolicy { handling: crate::api::IdleHandling::Flag, threshold_minutes: 5, timezone: Some("UTC".into()) });
            s.today = Some(today.clone());
        });
        cache.add_worked_offline(&ended(Some("p1"), "2026-12-22T20:00:00.000Z", "2026-12-22T22:00:00.000Z", 0));
        assert_eq!(cache.read().today, Some(today));
    }

    #[test]
    fn work_across_midnight_counts_only_the_new_days_share() {
        let dir = tempfile::tempdir().unwrap();
        let cache = OfflineCache::new(dir.path(), "d");
        cache.update(|s| {
            s.idle_policy = Some(IdlePolicy { handling: crate::api::IdleHandling::Flag, threshold_minutes: 5, timezone: Some("UTC".into()) });
            s.today = Some(TodayTotals { day: "2026-12-23".into(), totals: CompletedTotals { worked_seconds: 600, projects: vec![] } });
        });
        cache.add_worked_offline(&ended(None, "2026-12-22T23:00:00.000Z", "2026-12-23T00:30:00.000Z", 0));
        assert_eq!(cache.read().today.map(|t| t.totals.worked_seconds), Some(600 + 1800));
    }

    #[test]
    fn another_devices_cache_reads_as_empty() {
        let dir = tempfile::tempdir().unwrap();
        OfflineCache::new(dir.path(), "dev-a").update(|s| s.projects_enabled = Some(false));
        assert_eq!(OfflineCache::new(dir.path(), "dev-a").read().projects_enabled, Some(false));
        assert_eq!(OfflineCache::new(dir.path(), "dev-b").read().projects_enabled, None);
    }

    #[test]
    fn ignores_fields_it_does_not_use_yet() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(FILE_NAME),
            r#"{"deviceId":"d","projectsEnabled":true,"tasks":{},"captureSettings":null,"today":null,"idlePolicy":{"handling":"flag","thresholdMinutes":10}}"#,
        )
        .unwrap();
        let state = OfflineCache::new(dir.path(), "d").read();
        assert_eq!(state.projects_enabled, Some(true));
        assert_eq!(state.idle_policy.unwrap().threshold_minutes, 10);
    }
}
