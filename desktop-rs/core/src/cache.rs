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
}

impl RunningEntryStore for &OfflineCache {
    fn read(&self) -> Option<TimeEntry> {
        OfflineCache::read(self).running_entry
    }
    fn write(&self, entry: Option<TimeEntry>) {
        self.remember_running(entry, &crate::now_iso());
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
