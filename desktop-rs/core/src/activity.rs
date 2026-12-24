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
use crate::input::InputCounts;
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
    /// Left out when the period wasn't counted (see `input`): the server
    /// reads a missing count as "not available", and an older server
    /// never sees the fields.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keystrokes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mouse_clicks: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mouse_movement: Option<u64>,
}

/// The server's limit on each count.
const MAX_COUNT: u64 = 2_000_000_000;

/// Fed one idle reading per segment while a timer runs. Nothing comes out
/// until a period closes: there is no meaningful partial answer.
pub struct ActivitySampler {
    segment_ms: i64,
    period_start_ms: Option<i64>,
    /// Where the last segment seen ends: a flush closes the period there,
    /// not at "now" — a stop noticed after a sleep mustn't stretch the
    /// period across it.
    last_segment_end_ms: i64,
    active: u32,
    seen: u32,
    /// This period's input counts as each period closes, starting the next.
    take_counts: Option<Box<dyn FnMut() -> Option<InputCounts> + Send>>,
}

impl std::fmt::Debug for ActivitySampler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ActivitySampler")
            .field("period_start_ms", &self.period_start_ms)
            .field("active", &self.active)
            .field("seen", &self.seen)
            .field("counting", &self.take_counts.is_some())
            .finish()
    }
}

impl ActivitySampler {
    pub fn new(segment: Duration) -> Self {
        Self { segment_ms: segment.as_millis() as i64, period_start_ms: None, last_segment_end_ms: 0, active: 0, seen: 0, take_counts: None }
    }

    /// Each period closed carries what `take` gives for it.
    pub fn with_input_counts(mut self, take: impl FnMut() -> Option<InputCounts> + Send + 'static) -> Self {
        self.take_counts = Some(Box::new(take));
        self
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
        // Taken whether or not the period is reported: the next one starts
        // from nothing either way.
        let counts = self.take_counts.as_mut().and_then(|take| take());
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
            keystrokes: counts.map(|c| c.keystrokes.min(MAX_COUNT)),
            mouse_clicks: counts.map(|c| c.mouse_clicks.min(MAX_COUNT)),
            mouse_movement: counts.map(|c| c.mouse_movement.min(MAX_COUNT)),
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
        let mut result = self.api.post_activity_samples(&self.token, &samples);
        // A server from before input counts refuses fields it doesn't know
        // (forbidNonWhitelisted): the percentages still go.
        if matches!(result, Err(ApiError::Http { status: 400, .. })) && samples.iter().any(has_counts) {
            result = self.api.post_activity_samples(&self.token, &without_counts(&samples));
        }
        match result {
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

const COUNT_FIELDS: [&str; 3] = ["keystrokes", "mouseClicks", "mouseMovement"];

fn has_counts(sample: &serde_json::Value) -> bool {
    COUNT_FIELDS.iter().any(|f| sample.get(f).is_some())
}

fn without_counts(samples: &[serde_json::Value]) -> Vec<serde_json::Value> {
    samples
        .iter()
        .map(|s| {
            let mut s = s.clone();
            if let Some(o) = s.as_object_mut() {
                for f in COUNT_FIELDS {
                    o.remove(f);
                }
            }
            s
        })
        .collect()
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

    /// A server that logs each body. `old` refuses the count fields as a
    /// backend from before them does (forbidNonWhitelisted); `refuse_all`
    /// refuses every batch.
    fn samples_server(old: bool, refuse_all: bool) -> (String, Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let log = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = log.clone();
        std::thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0; length];
                let _ = reader.read_exact(&mut body);
                let body: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                let counted = body["samples"].as_array().is_some_and(|s| s.iter().any(has_counts));
                seen.lock().unwrap().push(body);
                let (status, json) = if refuse_all {
                    ("400 Bad Request", r#"{"message":["samples.0.periodEnd must be a date"]}"#)
                } else if old && counted {
                    ("400 Bad Request", r#"{"message":["samples.0.property keystrokes should not exist"]}"#)
                } else {
                    ("201 Created", "{}")
                };
                let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}", json.len());
            }
        });
        (base, log)
    }

    fn queued(sample: &ActivitySample) -> QueuedItem {
        QueuedItem { id: 1, payload: crate::capture::owned(serde_json::to_value(sample).unwrap(), "me"), blob: None, attempts: 0 }
    }

    fn sample(counts: Option<u64>) -> ActivitySample {
        ActivitySample {
            active_percentage: 50,
            period_start: "2026-12-22T09:00:00.000Z".into(),
            period_end: "2026-12-22T09:10:00.000Z".into(),
            keystrokes: counts,
            mouse_clicks: counts,
            mouse_movement: counts,
        }
    }

    fn sender(base: &str) -> ActivitySender {
        ActivitySender { api: Arc::new(ApiClient::new(base)), token: "t".into(), owner: "me".into() }
    }

    #[test]
    fn an_older_server_still_gets_the_percentages_without_the_counts() {
        let (base, log) = samples_server(true, false);
        assert_eq!(sender(&base).send(&[queued(&sample(Some(7))), queued(&sample(None))]), SendOutcome::Accepted);
        let log = log.lock().unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0]["samples"][0]["keystrokes"], 7);
        assert!(!log[1]["samples"].as_array().unwrap().iter().any(has_counts));
        assert_eq!(log[1]["samples"][0]["activePercentage"], 50);
    }

    #[test]
    fn a_current_server_gets_the_counts_in_one_request() {
        let (base, log) = samples_server(false, false);
        assert_eq!(sender(&base).send(&[queued(&sample(Some(7)))]), SendOutcome::Accepted);
        let log = log.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0]["samples"][0]["mouseMovement"], 7);
    }

    #[test]
    fn a_batch_with_no_counts_is_not_sent_twice_and_a_refusal_keeps_it() {
        let (base, log) = samples_server(false, true);
        assert_eq!(sender(&base).send(&[queued(&sample(None))]), SendOutcome::Retry);
        assert_eq!(log.lock().unwrap().len(), 1);
    }

    #[test]
    fn each_period_carries_its_own_counts() {
        let taken = Arc::new(std::sync::Mutex::new(vec![
            None,
            Some(InputCounts { keystrokes: 3, mouse_clicks: 1, mouse_movement: 3_000_000_000 }),
        ]));
        let t = taken.clone();
        let mut sampler = ActivitySampler::new(Duration::from_millis(SEG as u64)).with_input_counts(move || t.lock().unwrap().pop().flatten());
        let mut samples = Vec::new();
        for i in 0..(2 * N as i64) {
            samples.extend(sampler.tick(START + i * SEG, Some(0)));
        }
        assert_eq!(samples.len(), 2);
        assert_eq!((samples[0].keystrokes, samples[0].mouse_clicks), (Some(3), Some(1)));
        assert_eq!(samples[0].mouse_movement, Some(MAX_COUNT), "held to the server's limit");
        assert_eq!((samples[1].keystrokes, samples[1].mouse_movement), (None, None));
    }

    #[test]
    fn serializes_as_the_backend_expects() {
        let s = ActivitySample {
            active_percentage: 42,
            period_start: "a".into(),
            period_end: "b".into(),
            keystrokes: None,
            mouse_clicks: None,
            mouse_movement: None,
        };
        assert_eq!(serde_json::to_value(&s).unwrap(), serde_json::json!({"activePercentage": 42, "periodStart": "a", "periodEnd": "b"}));
        let s = ActivitySample { keystrokes: Some(1), mouse_clicks: Some(2), mouse_movement: Some(3), ..s };
        assert_eq!(
            serde_json::to_value(&s).unwrap(),
            serde_json::json!({"activePercentage": 42, "periodStart": "a", "periodEnd": "b", "keystrokes": 1, "mouseClicks": 2, "mouseMovement": 3})
        );
    }
}
