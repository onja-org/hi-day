//! Turning the server's view of the running entry into a local clock.

use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};

use crate::api::{CurrentTimer, TimeEntry};

/// Worked time on `entry` as of the server's `now`: wall time since start,
/// minus closed pauses, minus the open pause if there is one. Using the
/// server's clock for both ends keeps a skewed local clock out of it.
/// Millisecond precision: truncating to whole seconds here, then flooring
/// again for display, showed the timer up to a second behind.
pub fn worked(entry: &TimeEntry, now: &str) -> Option<Duration> {
    let now = parse(now)?;
    let started = parse(&entry.started_at)?;
    let open_pause_ms = match &entry.paused_at {
        Some(paused_at) => (now - parse(paused_at)?).num_milliseconds().max(0),
        None => 0,
    };
    let ms = (now - started).num_milliseconds() - entry.paused_seconds * 1000 - open_pause_ms;
    Some(Duration::from_millis(ms.max(0) as u64))
}

fn parse(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&Utc))
}

/// The running entry plus when we learned about it, so the display can
/// tick locally between server syncs.
#[derive(Debug, Clone)]
pub struct RunningTimer {
    pub entry: TimeEntry,
    worked_at_sync: Duration,
    synced_at: Instant,
}

impl RunningTimer {
    pub fn from_current(current: &CurrentTimer) -> Option<Self> {
        let entry = current.entry.clone()?;
        let worked_at_sync = worked(&entry, &current.now).unwrap_or_default();
        Some(Self { entry, worked_at_sync, synced_at: Instant::now() })
    }

    /// For an entry the agent just started: zero worked time, right now.
    pub fn just_started(entry: TimeEntry) -> Self {
        Self { entry, worked_at_sync: Duration::ZERO, synced_at: Instant::now() }
    }

    pub fn is_paused(&self) -> bool {
        self.entry.paused_at.is_some()
    }

    pub fn elapsed(&self) -> Duration {
        if self.is_paused() {
            self.worked_at_sync
        } else {
            self.worked_at_sync + self.synced_at.elapsed()
        }
    }
}

pub fn format_hms(elapsed: Duration) -> String {
    let secs = elapsed.as_secs();
    format!("{:02}:{:02}:{:02}", secs / 3600, (secs / 60) % 60, secs % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(paused_at: Option<&str>, paused_seconds: i64) -> TimeEntry {
        TimeEntry {
            id: "e".into(),
            project_id: None,
            task_id: None,
            started_at: "2026-10-30T08:00:00.000Z".into(),
            ended_at: None,
            paused_at: paused_at.map(Into::into),
            paused_seconds,
        }
    }

    #[test]
    fn worked_time_subtracts_closed_and_open_pauses() {
        let now = "2026-10-30T09:00:00.000Z";
        assert_eq!(worked(&entry(None, 0), now), Some(Duration::from_secs(3600)));
        assert_eq!(worked(&entry(None, 600), now), Some(Duration::from_secs(3000)));
        assert_eq!(worked(&entry(Some("2026-10-30T08:50:00.000Z"), 600), now), Some(Duration::from_secs(2400)));
    }

    #[test]
    fn worked_time_keeps_the_sub_second_part() {
        // 1.9s in must not read as 1s: that showed the timer a second behind.
        assert_eq!(worked(&entry(None, 0), "2026-10-30T08:00:01.900Z"), Some(Duration::from_millis(1900)));
    }

    #[test]
    fn a_paused_timer_does_not_tick() {
        let current = CurrentTimer {
            entry: Some(entry(Some("2026-10-30T08:30:00.000Z"), 0)),
            now: "2026-10-30T09:00:00.000Z".into(),
        };
        let running = RunningTimer::from_current(&current).unwrap();
        assert_eq!(running.elapsed(), Duration::from_secs(1800));
    }

    #[test]
    fn formats_hours_minutes_seconds() {
        assert_eq!(format_hms(Duration::from_secs(3 * 3600 + 7 * 60 + 9)), "03:07:09");
    }
}
