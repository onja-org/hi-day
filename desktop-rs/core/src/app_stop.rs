//! Saying why, when Hi Day went away by itself with a timer running: the
//! Electron agent's `pendingAppStop` (`setup-state.ts`), its launch decision
//! (`main.ts`) and `renderer/app-stop.ts`.
//!
//! An update restart leaves the entry open, so crash recovery decides what
//! happens to it after the gap: kept, asked about in the update's words, or
//! ended where it was last seen, which is then said. A shutdown stops it,
//! and the next launch says so. Every one of these used to be silent: the
//! timer read 00:00 and the timesheet was split, with nothing to connect
//! the two.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::api::StopReason;
use crate::recovery::{Action, Recovered};

const SETUP_STATE_FILE: &str = "setup-state.json";
const KEY: &str = "pendingAppStop";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WentAway {
    Update,
    Shutdown,
}

/// Written as the process goes, read by the next one: the process saying
/// why is never the one that stopped it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PendingAppStop {
    pub reason: WentAway,
    /// When, on the machine's clock.
    pub at: String,
}

fn read_state(data_dir: &Path) -> serde_json::Value {
    std::fs::read(data_dir.join(SETUP_STATE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}))
}

fn write_state(data_dir: &Path, state: &serde_json::Value) {
    if let Err(e) = crate::write_atomic(&data_dir.join(SETUP_STATE_FILE), state.to_string().as_bytes()) {
        eprintln!("app stop: could not save: {e}");
    }
}

pub fn remember(data_dir: &Path, stop: &PendingAppStop) {
    let mut state = read_state(data_dir);
    state[KEY] = serde_json::to_value(stop).unwrap_or_default();
    write_state(data_dir, &state);
}

/// Read and forgotten in one go: the reason is said once.
pub fn take(data_dir: &Path) -> Option<PendingAppStop> {
    let mut state = read_state(data_dir);
    let stop = state.as_object_mut()?.remove(KEY)?;
    write_state(data_dir, &state);
    serde_json::from_value(stop).ok()
}

/// What the launch notice names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeReason {
    Update,
    Shutdown,
    Crash,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Notice {
    pub reason: NoticeReason,
    pub at: String,
}

/// "Your timer stopped at 10:05 when the computer shut down or restarted."
pub fn message(reason: NoticeReason, at_label: &str) -> String {
    let because = match reason {
        NoticeReason::Update => "Hi Day restarted to install an update",
        NoticeReason::Shutdown => "the computer shut down or restarted",
        NoticeReason::Crash => "Hi Day closed unexpectedly",
    };
    format!("Your timer stopped at {at_label} when {because}.")
}

/// What this launch says about the last one going away. `recovered` is the
/// timer crash recovery found open, with what it'll do about it.
pub fn launch_notice(went: Option<&PendingAppStop>, recovered: Option<(&Recovered, Action)>) -> Option<Notice> {
    match (went.map(|w| w.reason), recovered) {
        // Kept or asked about: the question (or nothing) is the explanation.
        (Some(WentAway::Update), Some((r, Action::End))) => Some(Notice { reason: NoticeReason::Update, at: r.last_seen_at.clone() }),
        (Some(WentAway::Update), _) => None,
        // The shutdown's stop landed.
        (Some(WentAway::Shutdown), None) => went.map(|w| Notice { reason: NoticeReason::Shutdown, at: w.at.clone() }),
        // Too long after a crash to carry on: ended where Hi Day was last
        // seen, and said rather than found later as a hole. A shutdown whose
        // stop never landed is still a shutdown.
        (went_away, Some((r, Action::End))) => Some(Notice {
            reason: if went_away == Some(WentAway::Shutdown) { NoticeReason::Shutdown } else { NoticeReason::Crash },
            at: r.last_seen_at.clone(),
        }),
        _ => None,
    }
}

/// Why, when crash recovery ends a timer left open: the cause the launch
/// notice names, so the timesheet and the reminder agree with it.
pub fn recovered_stop_reason(went: Option<WentAway>) -> StopReason {
    match went {
        Some(WentAway::Update) => StopReason::AppUpdate,
        Some(WentAway::Shutdown) => StopReason::Shutdown,
        None => StopReason::AppClosedUnexpectedly,
    }
}

/// The "were you still working?" question's title and text. A restart Hi
/// Day chose to make isn't "unexpected".
pub fn recovered_copy(went: Option<WentAway>, at_label: &str, silent_for_ms: i64) -> (String, String) {
    let minutes = (silent_for_ms as f64 / 60_000.0).round().max(1.0) as i64;
    let since = format!("Were you still working for the {minutes} minute{} since then?", if minutes == 1 { "" } else { "s" });
    if went == Some(WentAway::Update) {
        ("Hi Day restarted to install an update".into(), format!("{} {since}", message(NoticeReason::Update, at_label)))
    } else {
        ("Hi Day stopped unexpectedly".into(), format!("Your timer was still running when Hi Day stopped, at {at_label}. {since}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::TimeEntry;

    fn recovered() -> Recovered {
        Recovered {
            entry: TimeEntry {
                id: "e1".into(),
                project_id: Some("p1".into()),
                task_id: None,
                started_at: "2026-12-22T08:00:00Z".into(),
                ended_at: None,
                paused_at: None,
                paused_seconds: 0,
            },
            last_seen_at: "2026-12-22T09:00:00Z".into(),
            silent_for_ms: 3 * 3_600_000,
        }
    }

    fn went(reason: WentAway) -> PendingAppStop {
        PendingAppStop { reason, at: "2026-12-22T09:00:05Z".into() }
    }

    #[test]
    fn decides_the_launch_notice_as_electron_does() {
        let r = recovered();
        let notice = |reason, at: &str| Some(Notice { reason, at: at.to_owned() });
        // An update restart that carried on, or is asked about: nothing more.
        assert_eq!(launch_notice(Some(&went(WentAway::Update)), Some((&r, Action::Keep))), None);
        assert_eq!(launch_notice(Some(&went(WentAway::Update)), Some((&r, Action::Ask))), None);
        assert_eq!(launch_notice(Some(&went(WentAway::Update)), Some((&r, Action::End))), notice(NoticeReason::Update, "2026-12-22T09:00:00Z"));
        // A shutdown whose stop landed, and one whose stop didn't.
        assert_eq!(launch_notice(Some(&went(WentAway::Shutdown)), None), notice(NoticeReason::Shutdown, "2026-12-22T09:00:05Z"));
        assert_eq!(launch_notice(Some(&went(WentAway::Shutdown)), Some((&r, Action::End))), notice(NoticeReason::Shutdown, "2026-12-22T09:00:00Z"));
        // A crash, long enough ago to end; a short one carries on quietly.
        assert_eq!(launch_notice(None, Some((&r, Action::End))), notice(NoticeReason::Crash, "2026-12-22T09:00:00Z"));
        assert_eq!(launch_notice(None, Some((&r, Action::Keep))), None);
        assert_eq!(launch_notice(None, None), None);
    }

    #[test]
    fn names_the_cause_on_the_timesheet_and_in_the_question() {
        assert_eq!(recovered_stop_reason(Some(WentAway::Update)), StopReason::AppUpdate);
        assert_eq!(recovered_stop_reason(Some(WentAway::Shutdown)), StopReason::Shutdown);
        assert_eq!(recovered_stop_reason(None), StopReason::AppClosedUnexpectedly);
        assert_eq!(
            recovered_copy(Some(WentAway::Update), "09:00", 5 * 60_000),
            (
                "Hi Day restarted to install an update".to_owned(),
                "Your timer stopped at 09:00 when Hi Day restarted to install an update. Were you still working for the 5 minutes since then?".to_owned()
            )
        );
        assert_eq!(
            recovered_copy(None, "09:50", 10 * 60_000).1,
            "Your timer was still running when Hi Day stopped, at 09:50. Were you still working for the 10 minutes since then?"
        );
        assert_eq!(message(NoticeReason::Shutdown, "18:40 on Monday"), "Your timer stopped at 18:40 on Monday when the computer shut down or restarted.");
    }

    #[test]
    fn is_said_once_and_leaves_the_rest_of_the_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SETUP_STATE_FILE), r#"{"autoStartTimer":false}"#).unwrap();
        remember(dir.path(), &went(WentAway::Update));
        // Electron's shape, so either agent reads the other's.
        let state: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.path().join(SETUP_STATE_FILE)).unwrap()).unwrap();
        assert_eq!(state["pendingAppStop"]["reason"], "update");
        assert_eq!(take(dir.path()), Some(went(WentAway::Update)));
        assert_eq!(take(dir.path()), None);
        let state: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.path().join(SETUP_STATE_FILE)).unwrap()).unwrap();
        assert_eq!(state, serde_json::json!({"autoStartTimer": false}));
    }
}
