//! A timer still running when the app starts — the counterpart of
//! `recovered-timer.ts`. Every ordinary quit and shutdown pauses the timer
//! first, which clears its liveness note, and a sleep leaves a hold that
//! settles it (a sleep the app didn't survive is the hold's to settle, not
//! this); so one left marked running means a crash or a power cut: the
//! stretch since the app was last alive is time nobody can account for. Short gaps are kept quietly, long ones
//! are ended where the app was last seen, and the rest is asked about.

use crate::api::TimeEntry;
use crate::cache::CacheState;

/// Below this the app was barely gone (a restart): keep it, no question.
pub const FLOOR_MS: i64 = 2 * 60 * 1000;
/// Above this nobody can say: the entry ends where the app was last seen.
pub const WINDOW_MS: i64 = 60 * 60 * 1000;

fn env_ms(name: &str, default: i64) -> i64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// Electron's WM_CRASH_RECOVERY_* test hooks.
pub fn floor_ms() -> i64 {
    env_ms("HIDAY_CRASH_RECOVERY_FLOOR_MS", FLOOR_MS)
}

pub fn window_ms() -> i64 {
    env_ms("HIDAY_CRASH_RECOVERY_WINDOW_MS", WINDOW_MS)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Keep,
    Ask,
    End,
}

/// A clock gone backwards reads as no gap: nothing is ended or asked about
/// on the strength of a number that can't be trusted.
pub fn action_for(silent_for_ms: i64, floor_ms: i64, window_ms: i64) -> Action {
    if silent_for_ms > window_ms {
        Action::End
    } else if silent_for_ms < floor_ms {
        Action::Keep
    } else {
        Action::Ask
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Recovered {
    pub entry: TimeEntry,
    pub last_seen_at: String,
    pub silent_for_ms: i64,
}

/// What the cache says before anything overwrites it: read at sign-in.
pub fn recovered(state: &CacheState, now_ms: i64) -> Option<Recovered> {
    let entry = state.running_entry.clone().filter(|e| e.paused_at.is_none())?;
    let last_seen_at = state.running_seen_at.clone()?;
    let seen_ms = chrono::DateTime::parse_from_rfc3339(&last_seen_at).ok()?.timestamp_millis();
    Some(Recovered { entry, last_seen_at, silent_for_ms: (now_ms - seen_ms).max(0) })
}

/// "Yes, I was working": nothing to do if the server still runs it; if it
/// closed it (past its grace), the timer is carried on with a fresh entry.
pub fn needs_reopening(server_answered: bool, server_running: bool) -> bool {
    server_answered && !server_running
}

/// What the prompt says.
pub fn question(last_seen_local: &str, silent_for_ms: i64) -> String {
    let minutes = (silent_for_ms as f64 / 60_000.0).round().max(1.0) as i64;
    format!(
        "Your timer was still running when Hi Day stopped, at {last_seen_local}. Were you still working for the {minutes} minute{} since then?",
        if minutes == 1 { "" } else { "s" }
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_a_short_gap_asks_about_a_middling_one_and_ends_a_long_one() {
        assert_eq!(action_for(60_000, FLOOR_MS, WINDOW_MS), Action::Keep);
        assert_eq!(action_for(FLOOR_MS, FLOOR_MS, WINDOW_MS), Action::Ask);
        assert_eq!(action_for(30 * 60_000, FLOOR_MS, WINDOW_MS), Action::Ask);
        assert_eq!(action_for(WINDOW_MS + 1, FLOOR_MS, WINDOW_MS), Action::End);
        assert_eq!(action_for(0, FLOOR_MS, WINDOW_MS), Action::Keep, "a clock gone backwards is no gap");
    }

    #[test]
    fn only_a_running_entry_with_a_liveness_note_was_interrupted() {
        let entry = TimeEntry {
            id: "e1".into(),
            project_id: Some("p1".into()),
            task_id: None,
            started_at: "2026-11-12T08:00:00.000Z".into(),
            ended_at: None,
            paused_at: None,
            paused_seconds: 0,
        };
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-12T09:00:00.000Z").unwrap().timestamp_millis();
        let mut state = CacheState { running_entry: Some(entry.clone()), running_seen_at: Some("2026-11-12T08:50:00.000Z".into()), ..Default::default() };
        assert_eq!(recovered(&state, now).unwrap().silent_for_ms, 10 * 60_000);
        state.running_seen_at = None;
        assert!(recovered(&state, now).is_none(), "a clean quit clears the note");
        state.running_seen_at = Some("2026-11-12T08:50:00.000Z".into());
        state.running_entry = Some(TimeEntry { paused_at: Some("2026-11-12T08:40:00.000Z".into()), ..entry });
        assert!(recovered(&state, now).is_none(), "a paused entry isn't running");
    }

    #[test]
    fn carries_on_only_when_the_server_closed_it() {
        assert!(!needs_reopening(true, true));
        assert!(needs_reopening(true, false));
        assert!(!needs_reopening(false, false), "no answer: carry on as it is");
        assert_eq!(question("09:50", 10 * 60_000), "Your timer was still running when Hi Day stopped, at 09:50. Were you still working for the 10 minutes since then?");
        assert!(question("09:50", 20_000).contains("the 1 minute since"));
    }
}
