//! Why Hi Day, rather than the person, last ended the timer: Electron's
//! `last-stop.ts` and `renderer/stop-reason.ts`, in the same file
//! (`last-stop.json`).
//!
//! The not-tracking reminder leads with it. A reminder that says only "you
//! are not tracking" left people sure the app stops by itself. The record is
//! on disk because that reminder often comes after a relaunch. It is cleared
//! when the timer runs again or the person stops it themselves: the next
//! reminder is then about their own stop.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::api::StopReason;

const FILE_NAME: &str = "last-stop.json";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastStop {
    pub reason: StopReason,
    /// When it stopped, on the server's clock, as the entry's end.
    pub at: String,
    /// For an idle stop: how long there had been no input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_minutes: Option<u32>,
    /// What was being tracked, so "I was working" can carry it on.
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
}

/// A missing or damaged file costs one reminder its reason, never the app.
pub fn load(data_dir: &Path) -> Option<LastStop> {
    serde_json::from_slice(&std::fs::read(data_dir.join(FILE_NAME)).ok()?).ok()
}

pub fn save(data_dir: &Path, stop: &LastStop) {
    let written = serde_json::to_vec(stop).map_err(std::io::Error::other).and_then(|json| crate::write_atomic(&data_dir.join(FILE_NAME), &json));
    if let Err(e) = written {
        eprintln!("last stop: could not save: {e}");
    }
}

pub fn clear(data_dir: &Path) {
    match std::fs::remove_file(data_dir.join(FILE_NAME)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => eprintln!("last stop: could not clear: {e}"),
        _ => {}
    }
}

/// Whole minutes without input, from `at` to `now`: at least one.
pub fn idle_minutes(at_ms: i64, now_ms: i64) -> u32 {
    (((now_ms - at_ms) as f64 / 60_000.0).round() as i64).max(1) as u32
}

/// The tray notification's few words for why.
pub fn notification_reason(reason: StopReason) -> &'static str {
    match reason {
        StopReason::Idle => "no mouse or keyboard activity",
        StopReason::Sleep => "the computer went to sleep",
        StopReason::Shutdown => "the computer shut down or restarted",
        StopReason::AppQuit => "Hi Day was closed",
        StopReason::AppUpdate => "Hi Day restarted to install an update",
        StopReason::AppClosedUnexpectedly => "Hi Day closed unexpectedly",
        StopReason::DailyLimit => "your daily work-time limit was reached",
        StopReason::WeeklyLimit => "your weekly work-time limit was reached",
        StopReason::AppNotAllowed => "your organisation stopped allowing tracking from this app",
    }
}

/// The notification's one line.
pub fn notification_body(stop: Option<&LastStop>) -> String {
    match stop {
        Some(stop) => format!("Hi Day stopped your timer: {}. You're not tracking time.", notification_reason(stop.reason)),
        None => "You're not tracking time.".to_owned(),
    }
}

fn because(stop: &LastStop) -> String {
    match stop.reason {
        StopReason::Idle => {
            let minutes = stop.idle_minutes.unwrap_or(1).max(1);
            format!("after {minutes} minute{} with no mouse or keyboard activity", if minutes == 1 { "" } else { "s" })
        }
        StopReason::Sleep => "when the computer went to sleep".into(),
        StopReason::Shutdown => "when the computer shut down or restarted".into(),
        StopReason::AppQuit => "when Hi Day was closed".into(),
        StopReason::AppUpdate => "when Hi Day restarted to install an update".into(),
        StopReason::AppClosedUnexpectedly => "when Hi Day closed unexpectedly".into(),
        StopReason::DailyLimit => "when you reached your daily work-time limit".into(),
        StopReason::WeeklyLimit => "when you reached your weekly work-time limit".into(),
        StopReason::AppNotAllowed => "when your organisation stopped allowing time tracking from this app".into(),
    }
}

/// "Your timer stopped at 10:05 after 12 minutes with no mouse or keyboard
/// activity." `at_label` is the time as the person reads it (`time_label`).
pub fn message(stop: &LastStop, at_label: &str) -> String {
    format!("Your timer stopped at {at_label} {}.", because(stop))
}

/// When a stop happened, as the person reads the time: the day too when it
/// wasn't today, since a shutdown last night is said the next morning.
pub fn time_label(at_iso: &str, now: chrono::DateTime<chrono::FixedOffset>) -> String {
    let Ok(at) = chrono::DateTime::parse_from_rfc3339(at_iso) else { return String::new() };
    let at = crate::localtime::to_local(&at);
    let time = at.format("%H:%M").to_string();
    if at.date_naive() == now.date_naive() {
        time
    } else {
        format!("{time} on {}", at.format("%A"))
    }
}

/// Reading, a call, work on paper: all look idle, so an idle stop can be
/// taken back from the reminder. Nothing else can: a limit or the allowed
/// apps setting is a rule, and a sleep or a closed app wasn't work Hi Day saw.
pub fn offers_keep(stop: &LastStop) -> bool {
    stop.reason == StopReason::Idle
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stop(reason: StopReason, idle_minutes: Option<u32>) -> LastStop {
        LastStop { reason, at: "2026-12-22T10:05:00Z".into(), idle_minutes, project_id: Some("p1".into()), task_id: None }
    }

    #[test]
    fn says_why_in_electrons_words() {
        assert_eq!(
            message(&stop(StopReason::Idle, Some(12)), "10:05"),
            "Your timer stopped at 10:05 after 12 minutes with no mouse or keyboard activity."
        );
        assert_eq!(message(&stop(StopReason::Idle, Some(1)), "10:05"), "Your timer stopped at 10:05 after 1 minute with no mouse or keyboard activity.");
        assert_eq!(
            message(&stop(StopReason::Shutdown, None), "18:40 on Monday"),
            "Your timer stopped at 18:40 on Monday when the computer shut down or restarted."
        );
        assert_eq!(
            notification_body(Some(&stop(StopReason::Sleep, None))),
            "Hi Day stopped your timer: the computer went to sleep. You're not tracking time."
        );
        assert_eq!(notification_body(None), "You're not tracking time.");
    }

    #[test]
    fn only_an_idle_stop_can_be_taken_back() {
        assert!(offers_keep(&stop(StopReason::Idle, Some(5))));
        for reason in [StopReason::Sleep, StopReason::DailyLimit, StopReason::AppQuit, StopReason::AppNotAllowed] {
            assert!(!offers_keep(&stop(reason, None)));
        }
    }

    #[test]
    fn names_the_day_when_it_was_not_today() {
        let at = "2026-12-21T18:40:00+00:00";
        let today = chrono::DateTime::parse_from_rfc3339("2026-12-21T20:00:00+00:00").unwrap();
        let label = time_label(at, crate::localtime::to_local(&today));
        assert!(!label.contains(" on "), "{label}");
        let tomorrow = chrono::DateTime::parse_from_rfc3339("2026-12-23T09:00:00+00:00").unwrap();
        assert!(time_label(at, crate::localtime::to_local(&tomorrow)).contains(" on "));
    }

    #[test]
    fn reads_electrons_file_and_survives_a_damaged_one() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(FILE_NAME),
            r#"{"reason":"idle","at":"2026-12-22T10:05:00.000Z","idleMinutes":7,"projectId":"p1","taskId":null}"#,
        )
        .unwrap();
        let read = load(dir.path()).unwrap();
        assert_eq!((read.reason, read.idle_minutes, read.project_id.as_deref()), (StopReason::Idle, Some(7), Some("p1")));
        std::fs::write(dir.path().join(FILE_NAME), b"{not json").unwrap();
        assert_eq!(load(dir.path()), None);
        save(dir.path(), &stop(StopReason::Sleep, None));
        assert_eq!(load(dir.path()).unwrap().reason, StopReason::Sleep);
        clear(dir.path());
        clear(dir.path());
        assert_eq!(load(dir.path()), None);
    }

    #[test]
    fn counts_at_least_a_minute() {
        assert_eq!(idle_minutes(0, 10_000), 1);
        assert_eq!(idle_minutes(0, 12 * 60_000 + 20_000), 12);
    }
}
