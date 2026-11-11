//! Activity levels — the counterparts of `activity-sampler.ts` and
//! `activity-sample-uploader.ts`.
//!
//! Hubstaff's method (docs/adr/0013-...): each ten-minute period is sixty
//! ten-second segments, and the active percentage is
//! `active segments / 60 * 100`. A segment counts as active when the idle
//! reading is below the segment length — the last input landed inside it.
//! Reading idle needs no input hook and records strictly less than one:
//! how long since the last input, never that any input occurred, nor which.

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;

use crate::api::{ApiClient, ApiError};
use crate::queue::{QueueSender, QueuedItem, SendOutcome};

pub const ACTIVITY_SAMPLE_KIND: &str = "activity-sample";
pub const SEGMENT: Duration = Duration::from_secs(10);
const SEGMENTS_PER_PERIOD: u32 = 60;
/// The backend's MAX_SAMPLES_PER_BATCH: a long offline backlog can't make
/// a batch the server rejects outright.
const MAX_BATCH: usize = 200;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySample {
    pub active_percentage: u8,
    pub period_start: String,
    pub period_end: String,
}

/// Fed one idle reading per segment while a timer runs. Nothing comes out
/// until a period closes: there is no meaningful partial answer.
#[derive(Debug)]
pub struct ActivitySampler {
    segment_ms: i64,
    period_start_ms: Option<i64>,
    /// Where the last segment seen ends: a flush closes the period there,
    /// not at "now" — a stop noticed after a sleep mustn't stretch the
    /// period across it.
    last_segment_end_ms: i64,
    active: u32,
    seen: u32,
}

impl ActivitySampler {
    pub fn new(segment: Duration) -> Self {
        Self { segment_ms: segment.as_millis() as i64, period_start_ms: None, last_segment_end_ms: 0, active: 0, seen: 0 }
    }

    /// One segment, read at `at_ms`. `idle_seconds` is `None` when no idle
    /// source answered: the segment can't count as active, so — the
    /// denominator being sixty regardless — it scores as inactive. Only a
    /// period with no readings at all is left unreported.
    pub fn tick(&mut self, at_ms: i64, idle_seconds: Option<u64>) -> Option<ActivitySample> {
        // A segment went unmeasured (a suspend nobody announced, a stalled
        // thread): the open period ends where measuring stopped, and this
        // reading starts the next one.
        let gap = self.period_start_ms.is_some() && at_ms > self.last_segment_end_ms + self.segment_ms;
        let interrupted = if gap { self.flush() } else { None };
        let start = *self.period_start_ms.get_or_insert(at_ms);
        if let Some(idle) = idle_seconds {
            if (idle as i64) * 1000 < self.segment_ms {
                self.active += 1;
            }
            self.seen += 1;
        }
        self.last_segment_end_ms = at_ms + self.segment_ms;
        let period_ms = self.segment_ms * i64::from(SEGMENTS_PER_PERIOD);
        if at_ms - start >= period_ms - self.segment_ms {
            return self.close(start + period_ms);
        }
        interrupted
    }

    /// Emits what the current period has so far — the timer stopped
    /// mid-period, and the minutes already measured shouldn't be lost.
    pub fn flush(&mut self) -> Option<ActivitySample> {
        let start = self.period_start_ms?;
        self.close(self.last_segment_end_ms.max(start))
    }

    fn close(&mut self, end_ms: i64) -> Option<ActivitySample> {
        let start = self.period_start_ms.take()?;
        let (active, seen) = (self.active, self.seen);
        self.active = 0;
        self.seen = 0;
        if seen == 0 {
            return None;
        }
        // Always out of sixty, never out of the segments seen: a period cut
        // short was genuinely inactive for the rest of it, and scaling up
        // would report a busier ten minutes than happened.
        let active_percentage = (f64::from(active) / f64::from(SEGMENTS_PER_PERIOD) * 100.0).round() as u8;
        Some(ActivitySample {
            active_percentage,
            period_start: crate::idle::iso_from_ms(start),
            period_end: crate::idle::iso_from_ms(end_ms),
        })
    }
}

/// Uploads queued samples on the queue's own tick: one arrives every ten
/// minutes, so there's no batching to chase.
pub struct ActivitySender {
    pub api: Arc<ApiClient>,
    pub token: String,
    pub owner: String,
}

impl QueueSender for ActivitySender {
    fn kind(&self) -> &'static str {
        ACTIVITY_SAMPLE_KIND
    }
    fn max_batch_size(&self) -> usize {
        MAX_BATCH
    }
    fn send(&self, items: &[QueuedItem]) -> SendOutcome {
        let samples = crate::capture::events_for(items, &self.owner);
        if samples.len() < items.len() {
            eprintln!("activity: dropping {} queued under another account", items.len() - samples.len());
        }
        if samples.is_empty() {
            return SendOutcome::Discard;
        }
        match self.api.post_activity_samples(&self.token, &samples) {
            Ok(()) => SendOutcome::Accepted,
            // Permanently refused: retrying would fail forever while samples pile up.
            Err(ApiError::Http { status: 403, .. }) => SendOutcome::Discard,
            Err(e) => {
                eprintln!("activity: batch of {} failed, will retry: {}", items.len(), e.message());
                SendOutcome::Retry
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: i64 = 1_788_858_000_000; // 2026-09-08T09:00:00Z
    const SEG: i64 = 10_000;
    const N: usize = SEGMENTS_PER_PERIOD as usize;

    /// Ticks once per segment from START, returning every sample emitted.
    fn run(sampler: &mut ActivitySampler, idle: &[Option<u64>]) -> Vec<ActivitySample> {
        idle.iter().enumerate().filter_map(|(i, &idle)| sampler.tick(START + i as i64 * SEG, idle)).collect()
    }

    fn sampler() -> ActivitySampler {
        ActivitySampler::new(SEGMENT)
    }

    #[test]
    fn emits_nothing_until_a_period_closes() {
        assert!(run(&mut sampler(), &[Some(0); N - 1]).is_empty());
    }

    #[test]
    fn reports_100_when_every_segment_saw_input() {
        let samples = run(&mut sampler(), &[Some(0); N]);
        assert_eq!(samples.len(), 1);
        assert_eq!(samples[0].active_percentage, 100);
    }

    #[test]
    fn counts_a_segment_inactive_when_idle_reaches_the_segment_length() {
        let mut idle = vec![Some(0); N];
        idle[..N / 2].fill(Some(30));
        idle[N / 2] = Some(10); // exactly one segment: the input was before it
        assert_eq!(run(&mut sampler(), &idle)[0].active_percentage, 48);
    }

    #[test]
    fn spans_exactly_one_period() {
        let s = &run(&mut sampler(), &[Some(0); N])[0];
        assert_eq!(s.period_start, "2026-09-08T09:00:00.000Z");
        assert_eq!(s.period_end, "2026-09-08T09:10:00.000Z");
    }

    #[test]
    fn starts_a_fresh_period_after_emitting() {
        let samples = run(&mut sampler(), &[Some(0); N * 2]);
        assert_eq!(samples.len(), 2);
        assert_eq!(samples[1].period_start, samples[0].period_end);
    }

    #[test]
    fn flushes_a_partial_period_without_scaling_it_up() {
        let mut s = sampler();
        assert!(run(&mut s, &[Some(0); N / 2]).is_empty());
        let flushed = s.flush().unwrap();
        assert_eq!(flushed.active_percentage, 50);
        assert_eq!(flushed.period_end, "2026-09-08T09:05:00.000Z");
        assert!(s.flush().is_none(), "a flush starts a new, empty period");
    }

    #[test]
    fn a_flush_noticed_late_still_ends_at_the_last_segment() {
        let mut s = sampler();
        run(&mut s, &[Some(0); 3]);
        // However late the flush comes (after a sleep, say), the period ends
        // where measuring did.
        assert_eq!(s.flush().unwrap().period_end, "2026-09-08T09:00:30.000Z");
    }

    #[test]
    fn a_gap_in_readings_closes_the_period_where_measuring_stopped() {
        let mut s = sampler();
        run(&mut s, &[Some(0); 6]);
        // An hour later (an unannounced suspend): the first minute is
        // reported as it was, not stretched over the hour.
        let after = START + 3_600_000;
        let closed = s.tick(after, Some(0)).unwrap();
        assert_eq!(closed.period_end, "2026-09-08T09:01:00.000Z");
        assert_eq!(closed.active_percentage, 10);
        assert_eq!(s.flush().unwrap().period_start, "2026-09-08T10:00:00.000Z");
    }

    #[test]
    fn flushes_nothing_when_no_segment_was_seen() {
        assert!(sampler().flush().is_none());
    }

    #[test]
    fn segments_without_an_idle_reading_are_not_counted() {
        let mut s = sampler();
        assert!(run(&mut s, &[None; N]).is_empty(), "a period with no readings says nothing");
        let mut idle = vec![None; N];
        idle[0] = Some(0);
        let samples = run(&mut s, &idle);
        assert_eq!(samples[0].active_percentage, 2);
    }

    #[test]
    fn serializes_as_the_backend_expects() {
        let s = ActivitySample { active_percentage: 42, period_start: "a".into(), period_end: "b".into() };
        assert_eq!(serde_json::to_value(&s).unwrap(), serde_json::json!({"activePercentage": 42, "periodStart": "a", "periodEnd": "b"}));
    }
}
