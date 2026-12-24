//! Idle handling — the counterparts of `renderer/idle-hold.ts`,
//! `main/idle-hold-store.ts` and the renderer's `checkIdle`.
//!
//! At the organisation's timeout, tracking stops where input stopped and an
//! [`IdleHold`] is written. When the person is back they Keep (start again
//! from where it stopped, so the idle time counts) or Discard (start again
//! from when they came back). With `auto_subtract` the timer just stays
//! stopped. Stopping rather than running on means a question nobody answers
//! (a laptop closed overnight) never runs up hours on its own.

use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::api::{IdleHandling, IdlePolicy};

const HOLD_FILE_NAME: &str = "idle-hold.json";
/// Readings older than this say little about when input stopped.
const MAX_IDLE_READING_AGE_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HoldReason {
    Timeout,
    Sleep,
}

/// An idle stretch the timer has been stopped for, waiting to be settled.
/// Kept on disk: the question must outlive a restart, an update and a crash.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleHold {
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    /// When input stopped — the entry was ended here.
    pub idle_started_at: String,
    /// When the person came back. `None` while still away.
    pub returned_at: Option<String>,
    pub reason: HoldReason,
    /// A sleep that stopped nothing: the entry is still running, and waking
    /// decides whether it carries on or ends at `idle_started_at`
    /// (`sleep_hold_on_wake`). Once settled it's an ordinary sleep hold.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub timer_running: bool,
}

pub struct IdleHoldStore {
    path: PathBuf,
}

impl IdleHoldStore {
    pub fn new(data_dir: &Path) -> Self {
        Self { path: data_dir.join(HOLD_FILE_NAME) }
    }

    /// A torn write reads as no hold rather than a crash.
    pub fn load(&self) -> Option<IdleHold> {
        serde_json::from_slice(&fs::read(&self.path).ok()?).ok()
    }

    pub fn save(&self, hold: &IdleHold) {
        if let Some(dir) = self.path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_vec(hold) {
            if let Err(e) = crate::write_atomic(&self.path, &json) {
                eprintln!("could not save the idle hold: {e}");
            }
        }
    }

    pub fn clear(&self) {
        let _ = fs::remove_file(&self.path);
    }

    /// Records when the person came back — once; a later reading never moves it.
    pub fn mark_returned(&self, at: &str) -> Option<IdleHold> {
        let mut hold = self.load()?;
        if hold.returned_at.is_none() {
            hold.returned_at = Some(at.to_owned());
            self.save(&hold);
        }
        Some(hold)
    }
}

pub fn ms_from_iso(iso: &str) -> Option<i64> {
    ms(iso)
}

fn ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso).ok().map(|d| d.timestamp_millis())
}

pub fn iso_from_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// One idle-time reading, and when it was taken.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IdleReading {
    pub seconds: u64,
    pub at_ms: i64,
}

/// When input stopped, from the latest reading — for a machine going to
/// sleep, whose stretch counts from there rather than from the sleep. With
/// no recent reading, "now": that only ever under-counts time away.
pub fn when_input_stopped(reading: Option<IdleReading>, now_ms: i64) -> i64 {
    match reading {
        Some(r) if now_ms - r.at_ms <= MAX_IDLE_READING_AGE_MS => now_ms.min(r.at_ms - r.seconds as i64 * 1000),
        _ => now_ms,
    }
}

/// How long the person was away, in whole seconds — up to `now_ms` while they still are.
pub fn away_seconds(hold: &IdleHold, now_ms: i64) -> u64 {
    let start = ms(&hold.idle_started_at).unwrap_or(now_ms);
    let end = hold.returned_at.as_deref().and_then(ms).unwrap_or(now_ms);
    ((end - start) / 1000).max(0) as u64
}

/// What waking does to a timer left running across a sleep — Electron's
/// `sleepHoldOnWake`. Sleep is idle time, and idle time only stops the timer
/// at the organisation's timeout: so going to sleep stops nothing, and the
/// restart the old way needed (a second request, sent just as the network
/// is least likely to be there) can't be lost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SleepWake {
    /// No hold, or one whose timer was already stopped.
    Nothing,
    /// Back before the timeout: the entry never stopped; forget the hold.
    CarryOn,
    /// The timeout was reached: end the entry where input stopped, then
    /// treat it as an ordinary sleep hold (ask, or say it wasn't counted).
    Stop,
}

/// With idle handling off there is no timeout to wait for, so a sleep
/// shorter than the crash-recovery floor is an interruption, not a stop;
/// with no policy there's nothing to measure against, and stopping (then
/// asking) is the answer that loses nothing.
pub fn sleep_hold_on_wake(hold: Option<&IdleHold>, policy: Option<&IdlePolicy>, floor_ms: i64, now_ms: i64) -> SleepWake {
    let Some(hold) = hold.filter(|h| h.timer_running) else { return SleepWake::Nothing };
    let Some(policy) = policy else { return SleepWake::Stop };
    let returned_ms = hold.returned_at.as_deref().and_then(ms).unwrap_or(now_ms);
    let away_ms = returned_ms - ms(&hold.idle_started_at).unwrap_or(returned_ms);
    let carry_on_below_ms = match policy.handling {
        IdleHandling::Off => floor_ms,
        _ => i64::from(policy.threshold_minutes) * 60_000,
    };
    if away_ms < carry_on_below_ms { SleepWake::CarryOn } else { SleepWake::Stop }
}

/// Power signals closer together than this are one reported twice.
pub const REPEAT_SIGNAL_MS: i64 = 5_000;

/// Linux can report one sleep, or one wake, twice a second or so apart; the
/// second would write the hold again, or settle the sleep twice.
pub fn is_repeat_signal(last_at_ms: Option<i64>, now_ms: i64) -> bool {
    last_at_ms.is_some_and(|last| now_ms - last < REPEAT_SIGNAL_MS)
}

#[derive(Debug, Clone, PartialEq)]
pub enum ReturnDecision {
    /// Back before the timeout (only possible across a sleep): carry on from `started_at`.
    Resume { started_at: String },
    /// Past the timeout: show Keep/Discard.
    Ask,
    /// Past the timeout with `auto_subtract`: the idle time is dropped, the timer stays stopped.
    StayStopped,
}

/// What to do once the person is back. A timeout hold has by definition
/// reached the timeout; a sleep one is judged on the whole stretch.
pub fn decide_on_return(hold: &IdleHold, policy: &IdlePolicy, now_ms: i64) -> ReturnDecision {
    let reached_timeout = hold.reason == HoldReason::Timeout
        || away_seconds(hold, now_ms) >= u64::from(policy.threshold_minutes) * 60;
    if !reached_timeout {
        ReturnDecision::Resume { started_at: hold.idle_started_at.clone() }
    } else if policy.handling == IdleHandling::AutoSubtract {
        ReturnDecision::StayStopped
    } else {
        ReturnDecision::Ask
    }
}

/// Keep: the idle stretch counts, so the timer starts again from where it stopped.
pub fn keep_started_at(hold: &IdleHold) -> String {
    hold.idle_started_at.clone()
}

/// Discard: only the idle stretch is dropped — the timer starts again from
/// when they came back, so the work done before answering isn't lost.
pub fn discard_started_at(hold: &IdleHold, now_iso: &str) -> String {
    hold.returned_at.clone().unwrap_or_else(|| now_iso.to_owned())
}

/// What one idle check asks the caller to do.
#[derive(Debug, Clone, PartialEq)]
pub enum IdleAction {
    Nothing,
    /// `auto_subtract`: stop the entry where input stopped, and say so.
    AutoStop { idle_seconds: u64 },
    /// `flag`: stop where input stopped and hold the stretch for Keep/Discard.
    Hold { idle_seconds: u64 },
}

/// The running check — `checkIdle` in the Electron renderer. Acts once per
/// idle stretch; real input (the reading going down) re-arms it.
#[derive(Debug, Default)]
pub struct IdleDetector {
    last_idle_seconds: u64,
    handled: bool,
}

impl IdleDetector {
    /// `tracking` is false with no timer running, or one manually paused — a
    /// manual pause is the person saying "not now", not something to fight.
    pub fn check(&mut self, idle_seconds: u64, policy: Option<&IdlePolicy>, tracking: bool) -> IdleAction {
        let Some(policy) = policy.filter(|p| p.handling != IdleHandling::Off) else {
            return IdleAction::Nothing;
        };
        if !tracking {
            return IdleAction::Nothing;
        }
        if idle_seconds < self.last_idle_seconds {
            self.handled = false;
        }
        self.last_idle_seconds = idle_seconds;
        // Before the timeout nothing happens: the timer keeps running.
        if idle_seconds < u64::from(policy.threshold_minutes) * 60 || self.handled {
            return IdleAction::Nothing;
        }
        self.handled = true;
        match policy.handling {
            IdleHandling::AutoSubtract => IdleAction::AutoStop { idle_seconds },
            _ => IdleAction::Hold { idle_seconds },
        }
    }

    /// While a hold waits: `Some(idle_seconds)` the moment input comes back.
    pub fn watch_held(&mut self, idle_seconds: u64) -> Option<u64> {
        let resumed = idle_seconds < self.last_idle_seconds;
        self.last_idle_seconds = idle_seconds;
        resumed.then_some(idle_seconds)
    }

    /// After the timer starts again: the next stretch is a new one.
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

/// What the "You were away" prompt says: which work was running, and that
/// it's paused. `project` is empty where there's none to name (Projects are
/// off, or it's gone).
pub fn hold_explanation(slept: bool, project: &str) -> String {
    let what = if slept { "Your computer was asleep" } else { "No keyboard or mouse activity" };
    let work = if project.is_empty() { "while your timer was running".to_owned() } else { format!("while tracking {project}") };
    format!("{what} {work}. Tracking is paused — choose what to do with the idle time.")
}

/// Whole minutes a timer started at `started_at` left out of the held
/// stretch. `None` when it reaches back over it, or for under a minute,
/// which isn't worth saying.
pub fn uncounted_minutes(hold: &IdleHold, started_at: &str, now_ms: i64) -> Option<u64> {
    let covers = ms_from_iso(started_at)? <= ms_from_iso(&hold.idle_started_at)?;
    Some(away_seconds(hold, now_ms) / 60).filter(|m| !covers && *m > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_prompt_names_the_work_only_where_there_is_a_project() {
        assert_eq!(
            hold_explanation(false, "Website"),
            "No keyboard or mouse activity while tracking Website. Tracking is paused — choose what to do with the idle time."
        );
        assert_eq!(
            hold_explanation(true, ""),
            "Your computer was asleep while your timer was running. Tracking is paused — choose what to do with the idle time."
        );
    }

    #[test]
    fn a_start_says_what_it_left_uncounted_unless_it_reaches_back_over_it() {
        let hold = IdleHold {
            project_id: None,
            task_id: None,
            idle_started_at: "2026-12-23T10:00:00.000Z".into(),
            returned_at: None,
            reason: HoldReason::Timeout,
            timer_running: false,
        };
        let now = ms_from_iso("2026-12-23T10:12:30.000Z").unwrap();
        assert_eq!(uncounted_minutes(&hold, "2026-12-23T10:12:30.000Z", now), Some(12));
        assert_eq!(uncounted_minutes(&hold, "2026-12-23T10:00:00.000Z", now), None, "kept");
        assert_eq!(uncounted_minutes(&hold, "2026-12-23T10:00:40.000Z", now - 11 * 60_000 - 50_000), None, "seconds");
    }


    const FLAG_5: IdlePolicy = IdlePolicy { handling: IdleHandling::Flag, threshold_minutes: 5, timezone: None };
    const SUBTRACT_5: IdlePolicy = IdlePolicy { handling: IdleHandling::AutoSubtract, threshold_minutes: 5, timezone: None };

    fn hold(reason: HoldReason, started: &str, returned: Option<&str>) -> IdleHold {
        IdleHold {
            project_id: Some("p1".into()),
            task_id: None,
            idle_started_at: started.into(),
            returned_at: returned.map(Into::into),
            reason,
            timer_running: false,
        }
    }

    const OFF: IdlePolicy = IdlePolicy { handling: IdleHandling::Off, threshold_minutes: 5, timezone: None };
    const FLOOR: i64 = 2 * 60_000;

    fn slept(started: &str, returned: Option<&str>) -> IdleHold {
        IdleHold { timer_running: true, ..hold(HoldReason::Sleep, started, returned) }
    }

    fn at(iso: &str) -> i64 {
        ms(iso).unwrap()
    }

    #[test]
    fn carries_on_after_a_sleep_shorter_than_the_timeout() {
        let h = slept("2026-10-30T08:00:00.000Z", Some("2026-10-30T08:04:59.000Z"));
        assert_eq!(sleep_hold_on_wake(Some(&h), Some(&FLAG_5), FLOOR, 0), SleepWake::CarryOn);
    }

    #[test]
    fn stops_once_the_sleep_reached_the_timeout() {
        let h = slept("2026-10-30T08:00:00.000Z", Some("2026-10-30T08:05:00.000Z"));
        assert_eq!(sleep_hold_on_wake(Some(&h), Some(&FLAG_5), FLOOR, 0), SleepWake::Stop);
        assert_eq!(sleep_hold_on_wake(Some(&h), Some(&SUBTRACT_5), FLOOR, 0), SleepWake::Stop);
    }

    #[test]
    fn measures_to_now_when_the_return_is_not_marked_yet() {
        let h = slept("2026-10-30T08:00:00.000Z", None);
        assert_eq!(sleep_hold_on_wake(Some(&h), Some(&FLAG_5), FLOOR, at("2026-10-30T08:01:00.000Z")), SleepWake::CarryOn);
        assert_eq!(sleep_hold_on_wake(Some(&h), Some(&FLAG_5), FLOOR, at("2026-10-30T09:00:00.000Z")), SleepWake::Stop);
    }

    #[test]
    fn carries_on_after_a_brief_sleep_when_idle_handling_is_off_and_stops_after_a_longer_one() {
        let brief = slept("2026-10-30T08:00:00.000Z", Some("2026-10-30T08:01:59.000Z"));
        assert_eq!(sleep_hold_on_wake(Some(&brief), Some(&OFF), FLOOR, 0), SleepWake::CarryOn);
        let longer = slept("2026-10-30T08:00:00.000Z", Some("2026-10-30T08:02:00.000Z"));
        assert_eq!(sleep_hold_on_wake(Some(&longer), Some(&OFF), FLOOR, 0), SleepWake::Stop);
    }

    #[test]
    fn stops_with_no_policy_to_measure_against() {
        let h = slept("2026-10-30T08:00:00.000Z", Some("2026-10-30T08:00:10.000Z"));
        assert_eq!(sleep_hold_on_wake(Some(&h), None, FLOOR, 0), SleepWake::Stop);
    }

    #[test]
    fn does_nothing_for_no_hold_or_one_whose_timer_already_stopped() {
        assert_eq!(sleep_hold_on_wake(None, Some(&FLAG_5), FLOOR, 0), SleepWake::Nothing);
        let stopped = hold(HoldReason::Sleep, "2026-10-30T08:00:00.000Z", None);
        assert_eq!(sleep_hold_on_wake(Some(&stopped), Some(&FLAG_5), FLOOR, 0), SleepWake::Nothing);
    }

    #[test]
    fn a_second_signal_within_five_seconds_is_the_same_one() {
        assert!(!is_repeat_signal(None, 1_000));
        assert!(is_repeat_signal(Some(1_000), 5_999));
        assert!(!is_repeat_signal(Some(1_000), 6_000));
    }

    #[test]
    fn a_hold_from_before_timer_running_reads_as_stopped() {
        let h: IdleHold = serde_json::from_str(r#"{"projectId":"p1","taskId":null,"idleStartedAt":"2026-10-30T08:00:00.000Z","returnedAt":null,"reason":"sleep"}"#).unwrap();
        assert!(!h.timer_running);
        let json = serde_json::to_string(&slept("2026-10-30T08:00:00.000Z", None)).unwrap();
        assert!(json.contains(r#""timerRunning":true"#), "{json}");
    }

    #[test]
    fn holds_once_per_stretch_at_the_timeout_and_rearms_on_input() {
        let mut d = IdleDetector::default();
        assert_eq!(d.check(60, Some(&FLAG_5), true), IdleAction::Nothing);
        assert_eq!(d.check(300, Some(&FLAG_5), true), IdleAction::Hold { idle_seconds: 300 });
        assert_eq!(d.check(310, Some(&FLAG_5), true), IdleAction::Nothing, "acts once per stretch");
        assert_eq!(d.check(2, Some(&FLAG_5), true), IdleAction::Nothing, "input came back");
        assert_eq!(d.check(301, Some(&FLAG_5), true), IdleAction::Hold { idle_seconds: 301 });
    }

    #[test]
    fn auto_subtract_stops_and_off_or_paused_does_nothing() {
        assert_eq!(IdleDetector::default().check(400, Some(&SUBTRACT_5), true), IdleAction::AutoStop { idle_seconds: 400 });
        let off = IdlePolicy { handling: IdleHandling::Off, threshold_minutes: 5, timezone: None };
        assert_eq!(IdleDetector::default().check(4000, Some(&off), true), IdleAction::Nothing);
        assert_eq!(IdleDetector::default().check(4000, None, true), IdleAction::Nothing);
        assert_eq!(IdleDetector::default().check(4000, Some(&FLAG_5), false), IdleAction::Nothing);
    }

    #[test]
    fn watching_a_hold_reports_the_return_once() {
        let mut d = IdleDetector::default();
        d.check(300, Some(&FLAG_5), true);
        assert_eq!(d.watch_held(320), None);
        assert_eq!(d.watch_held(3), Some(3));
        assert_eq!(d.watch_held(13), None);
    }

    #[test]
    fn a_short_sleep_resumes_from_where_input_stopped() {
        let h = hold(HoldReason::Sleep, "2026-10-30T08:00:00.000Z", Some("2026-10-30T08:03:00.000Z"));
        assert_eq!(
            decide_on_return(&h, &FLAG_5, 0),
            ReturnDecision::Resume { started_at: "2026-10-30T08:00:00.000Z".into() }
        );
    }

    #[test]
    fn a_long_sleep_asks_or_stays_stopped_by_policy() {
        let h = hold(HoldReason::Sleep, "2026-10-30T08:00:00.000Z", Some("2026-10-30T09:00:00.000Z"));
        assert_eq!(decide_on_return(&h, &FLAG_5, 0), ReturnDecision::Ask);
        assert_eq!(decide_on_return(&h, &SUBTRACT_5, 0), ReturnDecision::StayStopped);
        // A timeout hold has reached the timeout whatever the clock says.
        let t = hold(HoldReason::Timeout, "2026-10-30T08:00:00.000Z", Some("2026-10-30T08:00:01.000Z"));
        assert_eq!(decide_on_return(&t, &FLAG_5, 0), ReturnDecision::Ask);
    }

    #[test]
    fn keep_counts_the_stretch_and_discard_restarts_from_the_return() {
        let h = hold(HoldReason::Timeout, "2026-10-30T08:00:00.000Z", Some("2026-10-30T08:20:00.000Z"));
        assert_eq!(keep_started_at(&h), "2026-10-30T08:00:00.000Z");
        assert_eq!(discard_started_at(&h, "2026-10-30T08:25:00.000Z"), "2026-10-30T08:20:00.000Z");
        let away = hold(HoldReason::Timeout, "2026-10-30T08:00:00.000Z", None);
        assert_eq!(discard_started_at(&away, "2026-10-30T08:25:00.000Z"), "2026-10-30T08:25:00.000Z");
        assert_eq!(away_seconds(&h, 0), 1200);
    }

    #[test]
    fn input_stopped_uses_only_a_recent_reading() {
        let now = 1_000_000;
        assert_eq!(when_input_stopped(Some(IdleReading { seconds: 120, at_ms: now - 5_000 }), now), now - 125_000);
        assert_eq!(when_input_stopped(Some(IdleReading { seconds: 120, at_ms: now - 61_000 }), now), now);
        assert_eq!(when_input_stopped(None, now), now);
    }

    #[test]
    fn return_is_recorded_once_and_reads_the_electron_format() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(HOLD_FILE_NAME),
            r#"{"projectId":"p1","taskId":null,"idleStartedAt":"2026-10-30T08:00:00.000Z","returnedAt":null,"reason":"sleep"}"#,
        )
        .unwrap();
        let store = IdleHoldStore::new(dir.path());
        assert_eq!(store.mark_returned("2026-10-30T09:00:00.000Z").unwrap().returned_at.as_deref(), Some("2026-10-30T09:00:00.000Z"));
        assert_eq!(store.mark_returned("2026-10-30T10:00:00.000Z").unwrap().returned_at.as_deref(), Some("2026-10-30T09:00:00.000Z"));
        store.clear();
        assert_eq!(store.load(), None);
    }
}
