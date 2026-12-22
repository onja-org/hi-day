//! "You're not tracking time" — the counterpart of `tracking-reminder.ts`
//! and the renderer's `reminder-message.ts`, plus the backlog warning of
//! `sync-backlog.ts`. Pure decisions; the shell owns the clock and delivery.

use std::path::Path;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Delivery {
    /// A desktop notification.
    Notification,
    /// The window comes forward with a dialog (Start timer / Not now).
    #[default]
    Alert,
}

/// The organisation's reminder settings, riding on the capture-settings
/// poll. Off (interval 0) when an older server omits them.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub interval_minutes: u32,
    pub delivery: Delivery,
    pub working_hours_per_day: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { interval_minutes: 0, delivery: Delivery::Alert, working_hours_per_day: 8.0 }
    }
}

/// Nobody at the machine (no input for this long) isn't reminded.
pub const PRESENCE_IDLE_LIMIT_SECONDS: u64 = 10 * 60;

#[derive(Debug, Clone, PartialEq)]
pub struct Input {
    pub settings: Option<Settings>,
    pub now_ms: i64,
    pub is_tracking: bool,
    pub idle_seconds: u64,
    /// Since when nothing has been tracked (or the last reminder). A stop
    /// Hi Day made no longer silences it: the reminder says why instead
    /// (`last_stop`), since silence left people sure the app stops itself.
    pub since_ms: i64,
    pub awaiting_idle_answer: bool,
}

pub fn should_remind(input: &Input) -> bool {
    let Some(settings) = input.settings else { return false };
    if settings.interval_minutes == 0 || input.is_tracking || input.awaiting_idle_answer {
        return false;
    }
    if input.idle_seconds > PRESENCE_IDLE_LIMIT_SECONDS {
        return false;
    }
    (input.now_ms - input.since_ms) as f64 / 60_000.0 >= f64::from(settings.interval_minutes)
}

/// A full day tracked needs no reminding.
pub fn has_tracked_full_work_day(tracked_today_seconds: u64, working_hours_per_day: f64) -> bool {
    working_hours_per_day > 0.0 && tracked_today_seconds as f64 >= working_hours_per_day * 3600.0
}

fn describe(minutes: f64) -> String {
    let whole = minutes.round().max(0.0) as u64;
    let unit = |n: u64, word: &str| format!("{n} {word}{}", if n == 1 { "" } else { "s" });
    if whole < 60 {
        return unit(whole, "minute");
    }
    let (hours, rest) = (whole / 60, whole % 60);
    if rest == 0 {
        unit(hours, "hour")
    } else {
        format!("{}, {}", unit(hours, "hour"), unit(rest, "minute"))
    }
}

/// The alert's wording: why Hi Day stopped the timer when it did
/// (`stopped_because`, from `last_stop::message`), what was untracked,
/// what's left of the day, and for someone signed out, how to start.
pub fn message(untracked_minutes: f64, signed_out: bool, working_hours_per_day: f64, tracked_today_seconds: u64, stopped_because: Option<&str>) -> String {
    let mut lines: Vec<String> = stopped_because.map(str::to_owned).into_iter().collect();
    lines.push(if tracked_today_seconds > 0 {
        format!("You have not tracked time in {}.", describe(untracked_minutes))
    } else {
        "You have not tracked any time today.".to_owned()
    });
    let remaining = working_hours_per_day * 60.0 - tracked_today_seconds as f64 / 60.0;
    if remaining > 0.0 {
        lines.push(format!("There are {} remaining in your work day.", describe(remaining)));
    }
    if signed_out {
        lines.push("Open Hi Day and log in to start tracking.".into());
    }
    lines.join("\n\n")
}

const SETUP_STATE_FILE: &str = "setup-state.json";

/// The last reminder settings heard, for someone signed out: that's the
/// morning somebody needs telling.
pub fn cached(data_dir: &Path) -> Option<Settings> {
    let state: serde_json::Value = serde_json::from_slice(&std::fs::read(data_dir.join(SETUP_STATE_FILE)).ok()?).ok()?;
    serde_json::from_value(state.get("reminderSettings")?.clone()).ok()
}

pub fn cache(data_dir: &Path, settings: &Settings) {
    if cached(data_dir).as_ref() == Some(settings) {
        return;
    }
    let path = data_dir.join(SETUP_STATE_FILE);
    let mut state: serde_json::Value = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    state["reminderSettings"] = serde_json::to_value(settings).unwrap_or_default();
    let _ = crate::write_atomic(&path, state.to_string().as_bytes());
}

// --- The backlog warning (sync-backlog.ts) ---------------------------------------

/// Unsent and no answer from the server for this long: say so.
pub const BACKLOG_WARNING_AFTER_MS: i64 = 5 * 60 * 1000;

/// Leads with the reassurance: "your data may not be synced" alone reads as
/// "your hours are gone". Says how much is waiting, and not to restart:
/// it goes up by itself once the connection is back.
pub fn backlog_message(waiting_records: usize) -> String {
    let what = if waiting_records == 1 {
        "1 record of your tracked time and activity is".to_owned()
    } else {
        format!("{waiting_records} records of your tracked time and activity are")
    };
    format!("{what} waiting to upload. Nothing is lost — it is saved on this computer and will upload once you're back online.")
}

/// The wait before warning; `HIDAY_BACKLOG_WARNING_MS` shortens it for
/// tests (Electron's WM_BACKLOG_WARNING_MS).
pub fn backlog_warning_after_ms() -> i64 {
    std::env::var("HIDAY_BACKLOG_WARNING_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(BACKLOG_WARNING_AFTER_MS)
}

/// `silent_for_ms`: since the server last answered; `None` when it never has.
///
/// Never while the timer runs (decided 2026-12-07): what waits then is safe
/// on this computer and goes up by itself, and warning mid-work had Hi Day
/// interrupt people all day on a flaky connection. It waits for the timer
/// to stop, however it stops.
pub fn should_warn_about_backlog(has_unsent: bool, silent_for_ms: Option<i64>, after_ms: i64, timer_running: bool) -> bool {
    !timer_running && has_unsent && silent_for_ms.is_some_and(|ms| ms >= after_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: i64 = 60_000;

    fn input() -> Input {
        Input {
            settings: Some(Settings { interval_minutes: 10, delivery: Delivery::Alert, working_hours_per_day: 8.0 }),
            now_ms: 10 * MINUTE,
            is_tracking: false,
            idle_seconds: 0,
            since_ms: 0,
            awaiting_idle_answer: false,
        }
    }

    #[test]
    fn nudges_once_a_full_interval_has_gone_untracked_and_not_before() {
        assert!(should_remind(&input()));
        assert!(!should_remind(&Input { now_ms: 9 * MINUTE, ..input() }));
    }

    #[test]
    fn stays_quiet_when_tracking_asking_away_off_or_unknown() {
        assert!(!should_remind(&Input { is_tracking: true, ..input() }));
        assert!(!should_remind(&Input { awaiting_idle_answer: true, ..input() }));
        assert!(!should_remind(&Input { idle_seconds: PRESENCE_IDLE_LIMIT_SECONDS + 1, ..input() }), "nobody at the machine");
        assert!(!should_remind(&Input { settings: Some(Settings { interval_minutes: 0, ..Settings::default() }), ..input() }));
        assert!(!should_remind(&Input { settings: None, ..input() }), "before the settings arrive");
    }

    #[test]
    fn a_full_day_is_met_at_its_hours_and_never_without_a_length() {
        assert!(!has_tracked_full_work_day(7 * 3600, 8.0));
        assert!(has_tracked_full_work_day(8 * 3600, 8.0));
        assert!(has_tracked_full_work_day(9 * 3600, 8.0));
        assert!(!has_tracked_full_work_day(9 * 3600, 0.0));
        assert!(!has_tracked_full_work_day(0, 8.0));
    }

    #[test]
    fn says_what_was_missed_and_what_is_left() {
        assert_eq!(message(30.0, false, 8.0, 0, None), "You have not tracked any time today.\n\nThere are 8 hours remaining in your work day.");
        assert_eq!(
            message(61.0, false, 8.0, 2 * 3600 + 30 * 60, None),
            "You have not tracked time in 1 hour, 1 minute.\n\nThere are 5 hours, 30 minutes remaining in your work day."
        );
        assert_eq!(
            message(25.0, false, 8.0, 3600, Some("Your timer stopped at 10:05 when the computer went to sleep.")),
            "Your timer stopped at 10:05 when the computer went to sleep.\n\nYou have not tracked time in 25 minutes.\n\nThere are 7 hours remaining in your work day."
        );
        assert!(message(10.0, true, 8.0, 9 * 3600, None).ends_with("You have not tracked time in 10 minutes.\n\nOpen Hi Day and log in to start tracking."));
    }

    #[test]
    fn settings_default_off_and_parse_the_wire() {
        let s: Settings = serde_json::from_str(r#"{"intervalMinutes":30,"delivery":"notification","workingHoursPerDay":7.5}"#).unwrap();
        assert_eq!(s, Settings { interval_minutes: 30, delivery: Delivery::Notification, working_hours_per_day: 7.5 });
        assert_eq!(serde_json::from_str::<Settings>("{}").unwrap(), Settings::default());
    }

    #[test]
    fn warns_about_a_backlog_only_after_five_silent_minutes() {
        let after = BACKLOG_WARNING_AFTER_MS;
        assert!(!should_warn_about_backlog(true, Some(after - 1), after, false));
        assert!(should_warn_about_backlog(true, Some(after), after, false));
        assert!(!should_warn_about_backlog(false, Some(after * 10), after, false));
        assert!(!should_warn_about_backlog(true, None, after, false), "never heard from: nothing to compare");
    }

    #[test]
    fn says_nothing_about_a_backlog_while_the_timer_runs() {
        let after = BACKLOG_WARNING_AFTER_MS;
        assert!(!should_warn_about_backlog(true, Some(after * 100), after, true));
        assert!(should_warn_about_backlog(true, Some(after * 100), after, false), "once it stops, it does");
    }

    #[test]
    fn the_backlog_warning_says_how_much_is_waiting_and_that_nothing_is_lost() {
        assert_eq!(
            backlog_message(1),
            "1 record of your tracked time and activity is waiting to upload. Nothing is lost — it is saved on this computer and will upload once you're back online."
        );
        assert!(backlog_message(12).starts_with("12 records of your tracked time and activity are waiting"));
        assert!(!backlog_message(3).contains("restart"));
    }
}
