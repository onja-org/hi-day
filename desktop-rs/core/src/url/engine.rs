//! The URL session engine — a pure state machine, the counterpart of
//! `url-capture/session-engine.ts`. No I/O, no platform calls, no clock of
//! its own: every event carries its own monotonic and wall-clock time, and
//! ids come from an injected generator (URL_TRACKING_CONTEXT.md invariant 6).
//!
//! `active_ms` accumulates only while the timer runs AND a window is
//! focused AND the person isn't idle AND the machine is awake — every tick,
//! never derived from timestamps.

use super::protocol::{Confidence, Source};
use super::{UrlSession, DEFAULT_SEGMENT_FLUSH_MS};

/// The event's own clock. Monotonic for accounting (never goes back), wall
/// clock for what's reported.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Clock {
    pub monotonic_ms: i64,
    pub wall_clock_ms: i64,
    pub tz_offset_min: i32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FocusTarget {
    pub browser: String,
    pub pid: i64,
    pub hwnd: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Reading {
    pub pid: i64,
    pub hwnd: i64,
    pub url: String,
    pub host: String,
    pub path: Option<String>,
    pub title: Option<String>,
    pub browser: String,
    pub private: Option<bool>,
    pub source: Source,
    pub confidence: Confidence,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    FocusChanged(Option<FocusTarget>),
    UrlResolved(Reading),
    /// A focused browser window whose address couldn't be read at all.
    UrlUnreadable { pid: i64, hwnd: i64, browser: String, source: Source },
    IdleChanged(bool),
    ScreenLockChanged(bool),
    PowerStateChanged { awake: bool },
    TimerStateChanged { running: bool },
    DayBoundaryCrossed,
    Heartbeat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputKind {
    Opened,
    Extended,
    Closed,
    /// A still-open session published complete-so-far (long reads).
    Checkpoint,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Output {
    pub kind: OutputKind,
    pub session: UrlSession,
    /// `active_ms` exceeds the wall-clock span (the wall clock jumped back).
    pub active_exceeds_wall_clock: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NullPrivacyPolicy {
    Suppress,
    CaptureWithFlag,
}

pub struct EngineOptions {
    pub device_id: String,
    pub generate_id: Box<dyn FnMut() -> String + Send>,
    pub merge_window_ms: i64,
    pub min_session_floor_ms: i64,
    pub null_privacy_policy: NullPrivacyPolicy,
    pub segment_flush_ms: i64,
}

impl EngineOptions {
    pub fn new(device_id: impl Into<String>, generate_id: impl FnMut() -> String + Send + 'static) -> Self {
        Self {
            device_id: device_id.into(),
            generate_id: Box::new(generate_id),
            merge_window_ms: 30_000,
            min_session_floor_ms: 2_000,
            null_privacy_policy: NullPrivacyPolicy::CaptureWithFlag,
            segment_flush_ms: DEFAULT_SEGMENT_FLUSH_MS,
        }
    }
}

#[derive(Debug, Clone)]
struct Open {
    id: String,
    pid: i64,
    hwnd: i64,
    url: String,
    host: String,
    path: Option<String>,
    title: Option<String>,
    browser: String,
    private: Option<bool>,
    source: Source,
    confidence: Confidence,
    /// Wall clock of the original open — kept across merges.
    started_at: i64,
    active_ms: i64,
    last_accounted_monotonic_ms: i64,
    tz_offset_min: i32,
    active_ms_at_last_checkpoint: i64,
}

struct MergeCandidate {
    session: Open,
    closed_at_wall_clock_ms: i64,
}

pub struct SessionEngine {
    options: EngineOptions,
    timer_running: bool,
    idle: bool,
    locked: bool,
    awake: bool,
    focused: Option<FocusTarget>,
    open: Option<Open>,
    merge_candidate: Option<MergeCandidate>,
}

impl SessionEngine {
    pub fn new(options: EngineOptions) -> Self {
        Self {
            options,
            timer_running: false,
            idle: false,
            locked: false,
            awake: true,
            focused: None,
            open: None,
            merge_candidate: None,
        }
    }

    pub fn process(&mut self, event: &Event, clock: Clock) -> Vec<Output> {
        let mut out = Vec::new();
        // Settle elapsed time under the PRE-event conditions first: the event
        // itself is the instant things change.
        self.accumulate(clock, &mut out);

        match event {
            Event::FocusChanged(target) => {
                let changed = self.focused.as_ref().map(|t| (t.pid, t.hwnd)) != target.as_ref().map(|t| (t.pid, t.hwnd));
                self.focused = target.clone();
                if changed {
                    self.close(clock, &mut out, true);
                }
            }
            Event::UrlResolved(reading) => self.url_resolved(reading, clock, &mut out),
            Event::UrlUnreadable { pid, hwnd, browser, source } => self.url_unreadable(*pid, *hwnd, browser, *source, clock, &mut out),
            Event::IdleChanged(idle) => {
                self.idle = *idle;
                if *idle {
                    self.close(clock, &mut out, true);
                }
            }
            Event::ScreenLockChanged(locked) => {
                self.locked = *locked;
                if *locked {
                    self.close(clock, &mut out, true);
                    self.focused = None; // locking forgets focus, like focus loss
                }
            }
            Event::PowerStateChanged { awake } => {
                self.awake = *awake;
                if !*awake {
                    self.close(clock, &mut out, true);
                }
            }
            Event::TimerStateChanged { running } => {
                self.timer_running = *running;
                if !*running {
                    self.close(clock, &mut out, true);
                }
            }
            // Never merge-eligible: a cut at the day boundary must not
            // silently reattach across it.
            Event::DayBoundaryCrossed => self.close(clock, &mut out, false),
            Event::Heartbeat => {}
        }

        self.checkpoint_if_due(clock, &mut out);
        out
    }

    fn gating(&self) -> bool {
        self.timer_running && !self.idle && self.awake
    }

    fn focused_is(&self, pid: i64, hwnd: i64) -> bool {
        self.focused.as_ref().is_some_and(|t| t.pid == pid && t.hwnd == hwnd)
    }

    fn accumulate(&mut self, clock: Clock, out: &mut Vec<Output>) {
        let held = self.gating() && self.focused.is_some();
        let Some(open) = self.open.as_mut() else { return };
        let delta = clock.monotonic_ms - open.last_accounted_monotonic_ms;
        open.last_accounted_monotonic_ms = clock.monotonic_ms;
        if held && delta > 0 {
            open.active_ms += delta;
            let open = open.clone();
            out.push(self.output(OutputKind::Extended, &open, None, clock.wall_clock_ms));
        }
    }

    fn url_resolved(&mut self, r: &Reading, clock: Clock, out: &mut Vec<Output>) {
        if self.locked || !self.focused_is(r.pid, r.hwnd) {
            return; // nothing sane to attribute it to / a stale reading
        }
        if r.private.is_none() && self.options.null_privacy_policy == NullPrivacyPolicy::Suppress {
            return;
        }
        if let Some(open) = self.open.as_mut().filter(|o| o.pid == r.pid && o.hwnd == r.hwnd) {
            if open.url == r.url {
                if r.source.precedence() <= open.source.precedence() {
                    open.source = r.source;
                    open.confidence = r.confidence;
                    open.title = r.title.clone();
                }
                return;
            }
            if r.source.precedence() > open.source.precedence() {
                return; // a lower-precedence reading disagreeing: not believed
            }
            self.close(clock, out, true);
            self.open_or_merge(r, clock, out);
            return;
        }
        if self.gating() {
            self.open_or_merge(r, clock, out);
        }
    }

    /// Keeps a browser window's time as "URL unknown" rather than dropping
    /// it — but never over a URL already read in the same window.
    fn url_unreadable(&mut self, pid: i64, hwnd: i64, browser: &str, source: Source, clock: Clock, out: &mut Vec<Output>) {
        if self.locked || !self.focused_is(pid, hwnd) {
            return;
        }
        if self.open.as_ref().is_some_and(|o| o.pid == pid && o.hwnd == hwnd) || !self.gating() {
            return;
        }
        let reading = Reading {
            pid,
            hwnd,
            url: String::new(),
            host: String::new(),
            path: None,
            title: None,
            browser: browser.to_owned(),
            private: None,
            source,
            confidence: Confidence::Unknown,
        };
        self.open_or_merge(&reading, clock, out);
    }

    fn open_or_merge(&mut self, r: &Reading, clock: Clock, out: &mut Vec<Output>) {
        let candidate = self.merge_candidate.take(); // consumed either way
        if let Some(c) = candidate {
            // An unknown URL is the same "" in every browser: only merge into
            // the same browser's unknown time.
            let same_url = c.session.url == r.url && (!r.url.is_empty() || c.session.browser == r.browser);
            if same_url && clock.wall_clock_ms - c.closed_at_wall_clock_ms <= self.options.merge_window_ms {
                let reopened = Open {
                    pid: r.pid,
                    hwnd: r.hwnd,
                    url: r.url.clone(),
                    host: r.host.clone(),
                    path: r.path.clone(),
                    title: r.title.clone(),
                    browser: r.browser.clone(),
                    private: r.private,
                    source: r.source,
                    confidence: r.confidence,
                    last_accounted_monotonic_ms: clock.monotonic_ms,
                    ..c.session
                };
                out.push(self.output(OutputKind::Extended, &reopened, None, clock.wall_clock_ms));
                self.open = Some(reopened);
                return;
            }
        }
        let fresh = Open {
            id: (self.options.generate_id)(),
            pid: r.pid,
            hwnd: r.hwnd,
            url: r.url.clone(),
            host: r.host.clone(),
            path: r.path.clone(),
            title: r.title.clone(),
            browser: r.browser.clone(),
            private: r.private,
            source: r.source,
            confidence: r.confidence,
            started_at: clock.wall_clock_ms,
            active_ms: 0,
            last_accounted_monotonic_ms: clock.monotonic_ms,
            tz_offset_min: clock.tz_offset_min,
            active_ms_at_last_checkpoint: 0,
        };
        out.push(Output { kind: OutputKind::Opened, session: self.to_session(&fresh, None), active_exceeds_wall_clock: false });
        self.open = Some(fresh);
    }

    fn close(&mut self, clock: Clock, out: &mut Vec<Output>, merge_eligible: bool) {
        let Some(open) = self.open.take() else { return };
        if open.active_ms >= self.options.min_session_floor_ms {
            out.push(self.output(OutputKind::Closed, &open, Some(clock.wall_clock_ms), clock.wall_clock_ms));
        }
        self.merge_candidate = merge_eligible.then_some(MergeCandidate { session: open, closed_at_wall_clock_ms: clock.wall_clock_ms });
    }

    /// Publishes a snapshot rather than closing and reopening: reopening
    /// would discard up to a heartbeat of accounted time per flush.
    fn checkpoint_if_due(&mut self, clock: Clock, out: &mut Vec<Output>) {
        let flush = self.options.segment_flush_ms;
        let Some(open) = self.open.as_mut() else { return };
        if flush <= 0 || open.active_ms - open.active_ms_at_last_checkpoint < flush {
            return;
        }
        open.active_ms_at_last_checkpoint = open.active_ms;
        let open = open.clone();
        out.push(self.output(OutputKind::Checkpoint, &open, Some(clock.wall_clock_ms), clock.wall_clock_ms));
    }

    fn output(&self, kind: OutputKind, open: &Open, ended_at: Option<i64>, wall_clock_ms: i64) -> Output {
        Output {
            kind,
            session: self.to_session(open, ended_at),
            active_exceeds_wall_clock: open.active_ms > wall_clock_ms - open.started_at,
        }
    }

    /// A private session leaves without url/host/path. Only the outgoing
    /// copy is stripped: internal state keeps the real values, or every
    /// private session would "match" every other in the merge window.
    fn to_session(&self, open: &Open, ended_at: Option<i64>) -> UrlSession {
        let private = open.private == Some(true);
        UrlSession {
            id: open.id.clone(),
            url: if private { String::new() } else { open.url.clone() },
            host: if private { String::new() } else { open.host.clone() },
            path: if private { None } else { open.path.clone() },
            title: open.title.clone(),
            browser: open.browser.clone(),
            private: open.private,
            device_id: self.options.device_id.clone(),
            started_at: open.started_at,
            ended_at,
            active_ms: open.active_ms,
            tz_offset_min: open.tz_offset_min,
            source: open.source,
            confidence: open.confidence,
        }
    }
}

#[cfg(test)]
mod tests {
    //! Ported case by case from `url-capture/tests/session-engine.spec.ts`.
    use super::*;
    use std::sync::{Arc, Mutex};

    const DEVICE_ID: &str = "device-1";
    const BASE_WALL: i64 = 1_700_000_000_000;

    fn chrome() -> FocusTarget {
        FocusTarget { browser: "chrome".into(), pid: 100, hwnd: 200 }
    }

    struct T {
        engine: SessionEngine,
        ids: Arc<Mutex<Vec<String>>>,
    }

    impl T {
        fn ids(&self) -> Vec<String> {
            self.ids.lock().unwrap().clone()
        }
        fn at(&mut self, t: i64, event: Event) -> Vec<Output> {
            self.at_wall(t, BASE_WALL + t, event)
        }
        fn at_wall(&mut self, t: i64, wall: i64, event: Event) -> Vec<Output> {
            self.engine.process(&event, Clock { monotonic_ms: t, wall_clock_ms: wall, tz_offset_min: 0 })
        }
        /// timer on + focus + first resolve, at t=0.
        fn open_baseline(&mut self, url: &str) -> Vec<Output> {
            let mut out = self.at(0, Event::TimerStateChanged { running: true });
            out.extend(self.at(0, Event::FocusChanged(Some(chrome()))));
            out.extend(self.at(0, resolved(url)));
            out
        }
    }

    fn engine_with(f: impl FnOnce(&mut EngineOptions)) -> T {
        let ids = Arc::new(Mutex::new(Vec::new()));
        let gen_ids = ids.clone();
        let mut counter = 0;
        let mut options = EngineOptions::new(DEVICE_ID, move || {
            counter += 1;
            let id = format!("session-{counter}");
            gen_ids.lock().unwrap().push(id.clone());
            id
        });
        options.segment_flush_ms = 5 * 60_000;
        f(&mut options);
        T { engine: SessionEngine::new(options), ids }
    }

    fn engine() -> T {
        engine_with(|_| {})
    }

    fn floor0() -> T {
        engine_with(|o| o.min_session_floor_ms = 0)
    }

    fn reading(url: &str) -> Reading {
        Reading {
            pid: 100,
            hwnd: 200,
            url: url.into(),
            host: url.into(),
            path: None,
            title: Some(url.into()),
            browser: "chrome".into(),
            private: Some(false),
            source: Source::Uia,
            confidence: Confidence::Displayed,
        }
    }

    fn resolved(url: &str) -> Event {
        Event::UrlResolved(reading(url))
    }

    fn resolved_with(url: &str, f: impl FnOnce(&mut Reading)) -> Event {
        let mut r = reading(url);
        f(&mut r);
        Event::UrlResolved(r)
    }

    fn unreadable(target: FocusTarget) -> Event {
        Event::UrlUnreadable { pid: target.pid, hwnd: target.hwnd, browser: target.browser, source: Source::Atspi }
    }

    fn kinds(out: &[Output]) -> Vec<OutputKind> {
        out.iter().map(|o| o.kind).collect()
    }

    use OutputKind::*;

    // --- basic lifecycle

    #[test]
    fn opens_on_the_first_resolve_extends_on_heartbeats_closes_on_focus_loss() {
        let mut t = floor0();
        let opened = t.open_baseline("example.com/a");
        assert_eq!(kinds(&opened), vec![Opened]);
        assert_eq!((opened[0].session.active_ms, opened[0].session.ended_at), (0, None));
        assert_eq!(opened[0].session.device_id, DEVICE_ID);
        let tick = t.at(1_000, Event::Heartbeat);
        assert_eq!(kinds(&tick), vec![Extended]);
        assert_eq!(tick[0].session.active_ms, 1_000);
        let closed = t.at(1_500, Event::FocusChanged(None));
        assert_eq!(kinds(&closed), vec![Extended, Closed]);
        assert_eq!(closed[1].session.active_ms, 1_500);
        assert_eq!(closed[1].session.ended_at, Some(BASE_WALL + 1_500));
    }

    // --- required scenarios

    #[test]
    fn suspend_mid_session_then_resume_on_the_same_url_merges_within_the_window() {
        let mut t = engine();
        t.open_baseline("example.com/a");
        t.at(2_000, Event::Heartbeat);
        let suspended = t.at(2_500, Event::PowerStateChanged { awake: false });
        assert!(kinds(&suspended).contains(&Closed));
        assert_eq!(suspended.last().unwrap().session.active_ms, 2_500);
        // Monotonic time is frozen across the suspend; the wall clock isn't.
        t.at_wall(2_500, BASE_WALL + 10_000, Event::PowerStateChanged { awake: true });
        let reopened = t.at_wall(2_500, BASE_WALL + 10_100, resolved("example.com/a"));
        assert_eq!(kinds(&reopened), vec![Extended]);
        assert_eq!(reopened[0].session.id, t.ids()[0]);
        assert_eq!(reopened[0].session.ended_at, None);
    }

    #[test]
    fn drops_a_url_resolved_while_locked_and_requires_a_fresh_focus_and_resolve_after_unlock() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        assert_eq!(kinds(&t.at(1_000, Event::ScreenLockChanged(true))), vec![Extended, Closed]);
        assert!(t.at(1_500, resolved("example.com/b")).is_empty());
        t.at(1_500, Event::ScreenLockChanged(false));
        assert!(t.at(1_600, resolved("example.com/b")).is_empty(), "unlock alone doesn't restore focus");
        assert!(t.at(1_700, Event::FocusChanged(Some(chrome()))).is_empty());
        let fresh = t.at(1_800, resolved("example.com/b"));
        assert_eq!(kinds(&fresh), vec![Opened]);
        assert_ne!(fresh[0].session.id, t.ids()[0]);
    }

    #[test]
    fn flags_a_session_whose_active_ms_exceeds_the_wall_clock_span_after_the_clock_jumps_backward() {
        let mut t = engine();
        t.open_baseline("example.com/a");
        t.at(5_000, Event::Heartbeat);
        let after = t.at_wall(6_000, BASE_WALL - 3_600_000, Event::Heartbeat);
        assert_eq!(after[0].session.active_ms, 6_000);
        assert!(after[0].active_exceeds_wall_clock);
    }

    #[test]
    fn a_monotonic_clock_going_backwards_accrues_nothing_and_never_panics() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        t.at(5_000, Event::Heartbeat);
        assert!(t.at(1_000, Event::Heartbeat).is_empty());
        assert_eq!(t.at(2_000, Event::Heartbeat)[0].session.active_ms, 6_000);
    }

    #[test]
    fn handles_a_url_change_immediately_followed_by_idle_at_the_same_instant() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        let mut all = t.at(1_000, resolved("example.com/b"));
        all.extend(t.at(1_000, Event::IdleChanged(true)));
        assert_eq!(kinds(&all), vec![Extended, Closed, Opened, Closed]);
        assert_eq!(all[1].session.id, t.ids()[0]);
        assert_ne!(all[2].session.id, t.ids()[0]);
        assert_eq!(all[3].session.id, all[2].session.id);
        assert_eq!(all[3].session.active_ms, 0);
    }

    #[test]
    fn handles_idle_immediately_followed_by_a_url_change_at_the_same_instant() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        let mut all = t.at(1_000, Event::IdleChanged(true));
        all.extend(t.at(1_000, resolved("example.com/b")));
        assert_eq!(kinds(&all), vec![Extended, Closed]);
        assert_eq!(all[1].session.id, t.ids()[0]);
    }

    #[test]
    fn closes_on_timer_stop_and_resuming_on_the_same_url_merges_within_the_window() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        t.at(1_000, Event::Heartbeat);
        assert_eq!(kinds(&t.at(1_000, Event::TimerStateChanged { running: false })), vec![Closed]);
        t.at_wall(1_000, BASE_WALL + 5_000, Event::TimerStateChanged { running: true });
        let resumed = t.at_wall(1_000, BASE_WALL + 5_050, resolved("example.com/a"));
        assert_eq!(kinds(&resumed), vec![Extended]);
        assert_eq!(resumed[0].session.id, t.ids()[0]);
    }

    #[test]
    fn closes_on_a_day_boundary_and_never_merges_across_it() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        t.at(1_000, Event::Heartbeat);
        assert_eq!(kinds(&t.at(1_000, Event::DayBoundaryCrossed)), vec![Closed]);
        let again = t.at(1_001, resolved("example.com/a"));
        assert_eq!(kinds(&again), vec![Opened]);
        assert_ne!(again[0].session.id, t.ids()[0]);
    }

    #[test]
    fn fifty_rapid_alt_tabs_away_and_back_to_the_same_url_collapse_into_one_session() {
        let mut t = engine_with(|o| o.merge_window_ms = 2_000);
        t.at(0, Event::TimerStateChanged { running: true });
        let mut now = 0;
        let mut opened = std::collections::HashSet::new();
        for _ in 0..50 {
            t.at(now, Event::FocusChanged(Some(chrome())));
            for o in t.at(now, resolved("example.com/doc")) {
                if o.kind == Opened {
                    opened.insert(o.session.id);
                }
            }
            now += 200;
            t.at(now, Event::FocusChanged(None));
            now += 400;
        }
        assert!(now <= 30_000);
        assert_eq!(opened.len(), 1);
        assert_eq!(t.ids().len(), 1);
    }

    #[test]
    fn the_same_url_on_20_consecutive_heartbeats_is_one_session_not_20() {
        let mut t = engine();
        let mut all = t.open_baseline("example.com/a");
        let mut now = 1_000;
        for _ in 0..20 {
            all.extend(t.at(now, Event::Heartbeat));
            all.extend(t.at(now, resolved("example.com/a")));
            now += 5_000;
        }
        assert_eq!(all.iter().filter(|o| o.kind == Opened).count(), 1);
        assert!(all.iter().all(|o| o.session.id == t.ids()[0]));
    }

    #[test]
    fn ignores_a_lower_precedence_reading_after_a_higher_precedence_one_for_the_same_window() {
        let mut t = engine();
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        let opened = t.at(0, resolved_with("github.com/onja/agent", |r| {
            r.source = Source::AppleEvents;
            r.confidence = Confidence::Exact;
        }));
        assert_eq!(opened[0].session.source, Source::AppleEvents);
        let stale = t.at(1_000, resolved_with("some-other-guessed-host.example", |r| {
            r.source = Source::Title;
            r.confidence = Confidence::Guess;
        }));
        assert_eq!(kinds(&stale), vec![Extended]);
        assert_eq!(stale[0].session.url, "github.com/onja/agent");
        let closed = t.at(2_000, Event::FocusChanged(None));
        let last = &closed.last().unwrap().session;
        assert_eq!((last.url.as_str(), last.source), ("github.com/onja/agent", Source::AppleEvents));
    }

    // --- additional coverage

    #[test]
    fn an_equal_precedence_reading_for_the_same_window_and_url_refreshes_metadata() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        t.at(1_000, resolved_with("example.com/a", |r| r.title = Some("Updated Title".into())));
        let closed = t.at(1_000, Event::FocusChanged(None));
        assert_eq!(closed.last().unwrap().session.title.as_deref(), Some("Updated Title"));
    }

    #[test]
    fn never_emits_closed_for_a_session_under_the_minimum_floor() {
        let mut t = engine_with(|o| o.min_session_floor_ms = 5_000);
        t.open_baseline("example.com/a");
        t.at(1_000, Event::Heartbeat);
        assert_eq!(kinds(&t.at(1_500, Event::FocusChanged(None))), vec![Extended]);
    }

    #[test]
    fn carries_tz_offset_from_the_opening_event() {
        let mut t = engine();
        assert!(t.at(0, Event::TimerStateChanged { running: true }).is_empty());
        t.at(0, Event::FocusChanged(Some(chrome())));
        let out = t.engine.process(&resolved("example.com/a"), Clock { monotonic_ms: 0, wall_clock_ms: BASE_WALL, tz_offset_min: -300 });
        assert_eq!(out[0].session.tz_offset_min, -300);
    }

    // --- private-mode stripping

    #[test]
    fn strips_url_host_path_when_private_keeping_title_browser_duration() {
        let mut t = floor0();
        assert!(t.at(0, Event::TimerStateChanged { running: true }).is_empty());
        t.at(0, Event::FocusChanged(Some(chrome())));
        let out = t.at(0, resolved_with("secret.example.com/very-private-path", |r| {
            r.host = "secret.example.com".into();
            r.path = Some("/very-private-path".into());
            r.title = Some("A Private Page".into());
            r.private = Some(true);
        }));
        let s = &out[0].session;
        assert_eq!((s.url.as_str(), s.host.as_str(), s.path.as_deref()), ("", "", None));
        assert_eq!((s.title.as_deref(), s.browser.as_str(), s.private), (Some("A Private Page"), "chrome", Some(true)));
    }

    #[test]
    fn strips_a_private_session_on_extend_and_on_close_too() {
        let mut t = floor0();
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        t.at(0, resolved_with("secret.example.com/a", |r| r.private = Some(true)));
        assert_eq!(t.at(1_000, Event::Heartbeat)[0].session.url, "");
        let closed = t.at(1_500, Event::FocusChanged(None));
        let last = closed.last().unwrap();
        assert_eq!(last.kind, Closed);
        assert_eq!((last.session.url.as_str(), last.session.host.as_str(), last.session.path.as_deref()), ("", "", None));
    }

    #[test]
    fn does_not_strip_when_private_is_false_or_unknown() {
        let mut t = floor0();
        assert_eq!(t.open_baseline("example.com/a")[0].session.url, "example.com/a");
        let mut t = floor0();
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        let out = t.at(0, resolved_with("example.com/a", |r| r.private = None));
        assert_eq!((out[0].session.url.as_str(), out[0].session.private), ("example.com/a", None));
    }

    #[test]
    fn merge_matching_uses_the_real_url_even_though_the_emitted_session_is_stripped() {
        let mut t = floor0();
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        t.at(0, resolved_with("secret.example.com/a", |r| r.private = Some(true)));
        t.at(1_000, Event::Heartbeat);
        t.at(1_500, Event::FocusChanged(None));
        t.at(2_000, Event::FocusChanged(Some(chrome())));
        let out = t.at(2_000, resolved_with("secret.example.com/different-page", |r| r.private = Some(true)));
        assert_eq!(kinds(&out), vec![Opened]);
    }

    // --- null privacy policy

    #[test]
    fn null_private_defaults_to_capture() {
        let mut t = floor0();
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        let out = t.at(0, resolved_with("example.com/a", |r| r.private = None));
        assert_eq!(kinds(&out), vec![Opened]);
    }

    #[test]
    fn suppress_never_opens_for_null_private_but_leaves_true_and_false_alone() {
        let mut t = engine_with(|o| {
            o.min_session_floor_ms = 0;
            o.null_privacy_policy = NullPrivacyPolicy::Suppress;
        });
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        assert!(t.at(0, resolved_with("example.com/a", |r| r.private = None)).is_empty());
        assert_eq!(kinds(&t.at(0, resolved_with("example.com/a", |r| r.private = Some(false)))), vec![Opened]);
    }

    #[test]
    fn suppress_keeps_an_open_session_accruing_but_ignores_the_suppressed_reading() {
        let mut t = engine_with(|o| {
            o.min_session_floor_ms = 0;
            o.null_privacy_policy = NullPrivacyPolicy::Suppress;
        });
        t.open_baseline("example.com/a");
        let during = t.at(1_000, resolved_with("example.com/b", |r| r.private = None));
        assert_eq!(kinds(&during), vec![Extended]);
        assert_eq!(during[0].session.url, "example.com/a");
        let closed = t.at(1_500, Event::FocusChanged(None));
        assert_eq!(kinds(&closed), vec![Extended, Closed]);
        assert_eq!(closed[1].session.url, "example.com/a");
    }

    // --- segment checkpoints

    fn segments() -> T {
        engine_with(|o| {
            o.segment_flush_ms = 10_000;
            o.min_session_floor_ms = 0;
        })
    }

    #[test]
    fn publishes_a_snapshot_once_enough_active_time_accrues_without_closing() {
        let mut t = segments();
        t.open_baseline("example.com/a");
        assert!(!kinds(&t.at(5_000, Event::Heartbeat)).contains(&Checkpoint));
        let due = t.at(10_000, Event::Heartbeat);
        let checkpoint = due.iter().find(|o| o.kind == Checkpoint).unwrap();
        assert!(checkpoint.session.ended_at.is_some(), "only ended sessions are synced");
        assert_eq!(checkpoint.session.id, t.ids()[0]);
        let later = t.at(15_000, Event::Heartbeat);
        assert_eq!((later[0].kind, later[0].session.id.clone()), (Extended, t.ids()[0].clone()));
        assert_eq!(t.ids().len(), 1);
    }

    #[test]
    fn loses_no_accounted_time_across_a_checkpoint() {
        let mut t = segments();
        t.open_baseline("example.com/a");
        t.at(10_000, Event::Heartbeat);
        assert_eq!(t.at(20_000, Event::Heartbeat)[0].session.active_ms, 20_000);
    }

    #[test]
    fn re_checkpoints_each_segment_with_a_larger_active_ms() {
        let mut t = segments();
        t.open_baseline("example.com/a");
        let first = t.at(10_000, Event::Heartbeat).into_iter().find(|o| o.kind == Checkpoint).unwrap();
        let second = t.at(20_000, Event::Heartbeat).into_iter().find(|o| o.kind == Checkpoint).unwrap();
        assert_eq!((first.session.active_ms, second.session.active_ms), (10_000, 20_000));
        assert_eq!(first.session.id, second.session.id);
    }

    #[test]
    fn never_checkpoints_a_session_that_is_not_accumulating_or_when_disabled() {
        let mut t = segments();
        t.open_baseline("example.com/a");
        t.at(1_000, Event::TimerStateChanged { running: false });
        assert!(!kinds(&t.at(600_000, Event::Heartbeat)).contains(&Checkpoint));
        let mut t = engine_with(|o| {
            o.segment_flush_ms = 0;
            o.min_session_floor_ms = 0;
        });
        t.open_baseline("example.com/a");
        assert!(!kinds(&t.at(600_000, Event::Heartbeat)).contains(&Checkpoint));
    }

    // --- URL unknown

    #[test]
    fn keeps_a_focused_browser_window_it_cannot_read_as_an_unknown_url_session() {
        let mut t = floor0();
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        assert_eq!(kinds(&t.at(0, unreadable(chrome()))), vec![Opened]);
        t.at(5_000, Event::Heartbeat);
        let closed = t.at(8_000, Event::FocusChanged(None));
        let s = &closed.last().unwrap().session;
        assert_eq!((s.url.as_str(), s.host.as_str(), s.path.as_deref(), s.title.as_deref()), ("", "", None, None));
        assert_eq!((s.browser.as_str(), s.private, s.source, s.confidence, s.active_ms), ("chrome", None, Source::Atspi, Confidence::Unknown, 8_000));
    }

    #[test]
    fn never_replaces_a_url_already_read_in_the_same_window() {
        let mut t = floor0();
        t.open_baseline("example.com/a");
        assert_eq!(kinds(&t.at(5_000, unreadable(chrome()))), vec![Extended]);
        let closed = t.at(10_000, Event::FocusChanged(None));
        let s = &closed.last().unwrap().session;
        assert_eq!((s.url.as_str(), s.confidence, s.active_ms), ("example.com/a", Confidence::Displayed, 10_000));
    }

    #[test]
    fn switches_to_the_real_url_once_one_is_read() {
        let mut t = floor0();
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        t.at(0, unreadable(chrome()));
        let out = t.at(4_000, resolved_with("example.com/a", |r| r.source = Source::Atspi));
        let closed = out.iter().find(|o| o.kind == Closed).unwrap();
        assert_eq!((closed.session.confidence, closed.session.active_ms), (Confidence::Unknown, 4_000));
        assert_eq!(out.iter().find(|o| o.kind == Opened).unwrap().session.url, "example.com/a");
    }

    #[test]
    fn ignores_an_unfocused_window_and_anything_while_the_timer_is_off() {
        let mut t = floor0();
        t.at(0, Event::FocusChanged(Some(chrome())));
        assert!(t.at(0, unreadable(chrome())).is_empty());
        t.at(1_000, Event::TimerStateChanged { running: true });
        let other = FocusTarget { browser: "chrome".into(), pid: 999, hwnd: 1 };
        assert!(t.at(1_000, unreadable(other)).is_empty());
    }

    #[test]
    fn merges_back_into_the_same_browsers_unknown_time_but_never_another_browsers() {
        let mut t = floor0();
        let firefox = FocusTarget { browser: "firefox".into(), pid: 300, hwnd: 400 };
        t.at(0, Event::TimerStateChanged { running: true });
        t.at(0, Event::FocusChanged(Some(chrome())));
        t.at(0, unreadable(chrome()));
        t.at(3_000, Event::FocusChanged(Some(firefox.clone())));
        t.at(3_000, unreadable(firefox));
        assert_eq!(t.ids().len(), 2);
        t.at(6_000, Event::FocusChanged(Some(chrome())));
        t.at(6_000, unreadable(chrome()));
        assert_eq!(t.ids().len(), 3);
        t.at(9_000, Event::FocusChanged(None));
        t.at(10_000, Event::FocusChanged(Some(chrome())));
        let merged = t.at(10_000, unreadable(chrome()));
        assert_eq!(merged[0].session.id, t.ids()[2]);
    }
}
