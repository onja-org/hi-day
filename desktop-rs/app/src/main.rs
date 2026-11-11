//! The Slint shell: wires `hiday-core` to the window and the tray.
//!
//! Threading: every API call is blocking and runs on a worker thread
//! (`background`); its result comes back to the UI thread through
//! `slint::invoke_from_event_loop`. UI state lives in a thread-local, so
//! only the UI thread ever touches it. The signed-in [`Tracker`] is shared
//! (`TRACKER`), because the power watcher calls it from its own thread.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use hiday_core::agent::Agent;
use hiday_core::api::{ApiClient, ApiError, CurrentTimer, IdlePolicy, PairingPoll, Project, TimeEntry};
use hiday_core::capture::{self, CaptureSettings};
use hiday_core::idle::{self, IdleAction, IdleDetector, IdleHold};
use hiday_core::session::{Session, SessionStore};
use hiday_core::timer::{format_hms, RunningTimer};
use hiday_core::tracker::{HoldOutcome, Status, Tracker};
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};

slint::include_modules!();

#[cfg(target_os = "linux")]
mod tray;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Same cadence and patience as the Electron renderer's pairing poll.
const PAIRING_POLL_INTERVAL: Duration = Duration::from_secs(3);
const PAIRING_POLL_MAX_ATTEMPTS: u32 = 210;
/// Picks up a timer started or stopped elsewhere, and replays offline actions.
const STATUS_REFRESH_INTERVAL: Duration = Duration::from_secs(30);
/// As the Electron renderer's `IDLE_POLL_INTERVAL_MS`; overridable for tests.
fn idle_poll_interval() -> Duration {
    std::env::var("HIDAY_IDLE_POLL_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_secs(10))
}
/// How long a notice stays up.
const NOTICE_DWELL: Duration = Duration::from_secs(12);

/// Commands the tray thread sends into the Slint event loop.
#[derive(Debug, Clone, Copy)]
pub enum TrayCommand {
    Show,
    ToggleTimer,
    About,
    Quit,
}

struct Core {
    api: ApiClient,
    api_base_url: String,
    store: SessionStore,
    data_dir: PathBuf,
}

static CORE: OnceLock<Core> = OnceLock::new();

fn core() -> &'static Core {
    CORE.get().expect("core is set before the UI starts")
}

/// The signed-in session's tracker; `None` while signed out.
static TRACKER: Mutex<Option<Arc<Tracker>>> = Mutex::new(None);

fn tracker() -> Option<Arc<Tracker>> {
    TRACKER.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn set_tracker(tracker: Option<Arc<Tracker>>) {
    *TRACKER.lock().unwrap_or_else(|e| e.into_inner()) = tracker;
}

/// The session's capture, uploads and heartbeat; `None` while signed out.
static AGENT: Mutex<Option<Agent>> = Mutex::new(None);

fn set_agent(agent: Option<Agent>) {
    let previous = std::mem::replace(&mut *AGENT.lock().unwrap_or_else(|e| e.into_inner()), agent);
    if let Some(previous) = previous {
        previous.stop();
    }
}

/// Ends the agent's loops (no network) ahead of the process ending.
fn stop_capture() {
    if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        agent.stop();
    }
}

#[derive(Default)]
struct State {
    window: Option<slint::Weak<AppWindow>>,
    about: Option<AboutWindow>,
    session: Option<Session>,
    projects: Vec<Project>,
    running: Option<RunningTimer>,
    idle_policy: Option<IdlePolicy>,
    idle: IdleDetector,
    idle_check_in_flight: bool,
    hold: Option<IdleHold>,
    notice_until: Option<Instant>,
    /// Set while the organisation doesn't allow tracking from this agent.
    blocked: Option<&'static str>,
    pairing_cancelled: Option<Arc<AtomicBool>>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

fn with_state<R>(f: impl FnOnce(&mut State) -> R) -> R {
    STATE.with(|s| f(&mut s.borrow_mut()))
}

fn window() -> AppWindow {
    with_state(|s| s.window.clone()).and_then(|w| w.upgrade()).expect("main window exists")
}

/// Runs `work` on a worker thread, then `done` with its result on the UI thread.
fn background<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
    done: impl FnOnce(T) + Send + 'static,
) {
    std::thread::spawn(move || {
        let result = work();
        let _ = slint::invoke_from_event_loop(move || done(result));
    });
}

/// Runs `work` with the signed-in tracker on a worker thread; nothing when signed out.
fn with_tracker<T: Send + 'static>(
    work: impl FnOnce(&Tracker) -> T + Send + 'static,
    done: impl FnOnce(T) + Send + 'static,
) {
    let Some(tracker) = tracker() else { return };
    background(move || work(&tracker), done);
}

fn show_error(message: impl Into<SharedString>) {
    window().set_error(message.into());
}

/// Clears a passing error. A standing block (the organisation tracks from
/// mobile only) isn't passing: it stays until the setting changes back.
fn clear_error() {
    window().set_error(with_state(|s| s.blocked).unwrap_or("").into());
}

fn show_notice(message: impl Into<SharedString>) {
    window().set_notice(message.into());
    with_state(|s| s.notice_until = Some(Instant::now() + NOTICE_DWELL));
}

fn project_name(project_id: Option<&str>) -> String {
    with_state(|s| {
        project_id
            .and_then(|id| s.projects.iter().find(|p| p.id == id))
            .map(|p| p.name.clone())
            .unwrap_or_default()
    })
}

// --- Views -----------------------------------------------------------------

fn show_login(error: &str) {
    set_agent(None);
    set_tracker(None);
    with_state(|s| {
        s.session = None;
        s.projects.clear();
        s.running = None;
        s.hold = None;
        s.idle.reset();
        s.blocked = None;
    });
    let w = window();
    w.set_busy(false);
    w.set_idle_prompt(false);
    w.set_sign_out_warning("".into());
    w.set_screenshots_need_grant(false);
    w.set_offline(false);
    w.set_notice("".into());
    w.set_error(error.into());
    w.set_view("login".into());
}

fn show_main(session: Session) {
    let w = window();
    w.set_user_name(session.name.clone().into());
    w.set_organisation_name(session.organisation_name.clone().into());
    w.set_view("main".into());
    clear_error();
    let tracker = Arc::new(Tracker::new(&core().api_base_url, &core().data_dir, session.clone()));
    set_tracker(Some(tracker.clone()));
    set_agent(Some(Agent::start(
        &core().api_base_url,
        &core().data_dir,
        tracker,
        APP_VERSION,
        Box::new(|settings| {
            let settings = settings.clone();
            let _ = slint::invoke_from_event_loop(move || apply_capture_settings(&settings));
        }),
    )));
    with_state(|s| s.session = Some(session));
    refresh_status();
    // A hold left from before a quit, crash or sleep is settled once we know where things stand.
    settle_hold();
}

/// The device session was revoked or expired: sign out locally right away.
fn handle_api_error(err: ApiError) {
    match err {
        ApiError::Unauthorized(_) => {
            background(
                || core().store.clear(),
                |_| show_login("You've been signed out on this device. Sign in again to keep tracking."),
            );
        }
        other => show_error(other.message().to_owned()),
    }
}

/// Settings changed. `mobile_only` leaves this agent nothing to track:
/// the server has already ended the entry, and starting is refused.
fn apply_capture_settings(settings: &CaptureSettings) {
    let needs_grant = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|a| a.screenshots_need_grant());
    window().set_screenshots_need_grant(needs_grant);
    let notice = capture::allowed_apps_notice(settings.allowed_apps);
    let was = with_state(|s| std::mem::replace(&mut s.blocked, notice));
    if was != notice {
        clear_error();
        if notice.is_some() {
            notify(notice.unwrap_or_default());
            refresh_status();
        }
    }
}

// --- Status: projects + running timer --------------------------------------

fn refresh_status() {
    with_tracker(|t| (t.status(), t.now_ms()), |(result, now_ms)| match result {
        Ok(status) => apply_status(status, now_ms),
        Err(err) => handle_api_error(err),
    });
}

fn apply_status(status: Status, now_ms: i64) {
    let w = window();
    w.set_projects_enabled(status.projects_enabled);
    w.set_projects(ModelRc::new(VecModel::from(status.projects.iter().map(project_item).collect::<Vec<_>>())));
    w.set_offline(status.offline);
    w.set_queued(status.queued as i32);
    if let Some(project_id) = status.running.as_ref().and_then(|e| e.project_id.clone()) {
        w.set_selected_project_id(project_id.into());
    }
    clear_error();
    if !status.refused.is_empty() {
        let first = &status.refused[0].message;
        show_notice(match status.refused.len() {
            1 => format!("A timer change made offline didn't go through: {first}"),
            n => format!("{n} timer changes made offline didn't go through: {first}"),
        });
    }
    // Offline the server's clock is unknown: ours, offset as last seen, is the best guess.
    let now = status.server_now.unwrap_or_else(|| idle::iso_from_ms(now_ms));
    let running = RunningTimer::from_current(&CurrentTimer { entry: status.running, now });
    with_state(|s| {
        s.projects = status.projects;
        s.running = running;
        s.idle_policy = status.idle_policy;
    });
    render_timer();
}

fn project_item(p: &Project) -> ProjectItem {
    ProjectItem {
        id: p.id.clone().into(),
        name: p.name.clone().into(),
        client: p.client.clone().unwrap_or_default().into(),
        colour: project_colour(&p.colour),
    }
}

/// The backend's closed `ProjectColour` palette, as the web app draws it.
fn project_colour(name: &str) -> slint::Color {
    let rgb = match name {
        "blue" => 0x3b82f6,
        "green" => 0x22c55e,
        "amber" => 0xf59e0b,
        "red" => 0xef4444,
        "purple" => 0xa855f7,
        "teal" => 0x14b8a6,
        "pink" => 0xec4899,
        _ => 0x6b7280,
    };
    slint::Color::from_argb_encoded(0xff00_0000 | rgb)
}

/// The running entry as of now, counted from its own start.
fn running_from(entry: TimeEntry, now_ms: i64) -> Option<RunningTimer> {
    RunningTimer::from_current(&CurrentTimer { entry: Some(entry), now: idle::iso_from_ms(now_ms) })
}

fn render_timer() {
    let w = window();
    let (running, elapsed, project_id, hold, notice_expired) = with_state(|s| {
        let notice_expired = s.notice_until.is_some_and(|t| Instant::now() >= t);
        if notice_expired {
            s.notice_until = None;
        }
        match &s.running {
            Some(r) => (true, r.elapsed(), r.entry.project_id.clone().unwrap_or_default(), s.hold.clone(), notice_expired),
            None => (false, Duration::ZERO, String::new(), s.hold.clone(), notice_expired),
        }
    });
    if notice_expired {
        w.set_notice("".into());
    }
    w.set_running(running);
    w.set_tracking_project_id(project_id.into());
    let text = format_hms(elapsed);
    // Ticks run 4×/s so the display turns over close to the real second
    // boundary; only a changed string costs a repaint.
    if w.get_elapsed() != text.as_str() {
        if running && std::env::var_os("HIDAY_DEBUG_TIMER").is_some() {
            eprintln!("{} timer {text}", unix_now());
        }
        w.set_elapsed(text.into());
    }
    if let Some(hold) = hold {
        let now_ms = tracker().map(|t| t.now_ms()).unwrap_or_else(|| chrono_now_ms());
        let away = format_hms(Duration::from_secs(idle::away_seconds(&hold, now_ms)));
        if w.get_idle_away() != away.as_str() {
            w.set_idle_away(away.into());
        }
    }
}

fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Wall-clock seconds, for lining the debug log up against the server.
fn unix_now() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    format!("{}.{:03}", now.as_secs(), now.subsec_millis())
}

// --- Idle --------------------------------------------------------------------

/// Local wall time (HH:MM) for an instant, as "since 10:05".
fn clock_time(iso: &str) -> String {
    chrono::DateTime::parse_from_rfc3339(iso)
        .map(|d| d.with_timezone(&chrono::Local).format("%H:%M").to_string())
        .unwrap_or_default()
}

fn show_hold(hold: IdleHold) {
    let w = window();
    w.set_idle_since(clock_time(&hold.idle_started_at).into());
    w.set_idle_project(project_name(hold.project_id.as_deref()).into());
    w.set_idle_prompt(true);
    with_state(|s| {
        s.hold = Some(hold);
        s.running = None;
    });
    render_timer();
}

fn hide_hold() {
    window().set_idle_prompt(false);
    with_state(|s| {
        s.hold = None;
        s.idle.reset();
    });
}

/// One idle check, every `idle_poll_interval()`: the reading is taken on a
/// worker (a D-Bus round trip), the decision made back on the UI thread.
fn check_idle() {
    if tracker().is_none() || with_state(|s| std::mem::replace(&mut s.idle_check_in_flight, true)) {
        return;
    }
    background(
        || {
            let seconds = hiday_core::os::idle_seconds();
            if let (Some(t), Some(s)) = (tracker(), seconds) {
                t.record_idle(s);
            }
            seconds
        },
        |seconds| {
            with_state(|s| s.idle_check_in_flight = false);
            let Some(seconds) = seconds else { return };
            if std::env::var_os("HIDAY_DEBUG_IDLE").is_some() {
                eprintln!("{} idle {seconds}s", unix_now());
            }
            if with_state(|s| s.hold.is_some()) {
                if let Some(idle_now) = with_state(|s| s.idle.watch_held(seconds)) {
                    with_tracker(move |t| t.mark_returned(idle_now), |hold| {
                        if let Some(hold) = hold {
                            with_state(|s| s.hold = Some(hold));
                        }
                    });
                }
                return;
            }
            let action = with_state(|s| {
                let tracking = s.running.as_ref().is_some_and(|r| !r.is_paused());
                let policy = s.idle_policy;
                s.idle.check(seconds, policy.as_ref(), tracking)
            });
            match action {
                IdleAction::Nothing => {}
                IdleAction::AutoStop { idle_seconds } => {
                    with_tracker(move |t| t.auto_stop(idle_seconds), move |result| match result {
                        Ok(_) => {
                            with_state(|s| s.running = None);
                            render_timer();
                            show_notice(format!("Timer stopped automatically after {} min idle.", idle_seconds / 60));
                        }
                        Err(err) => handle_api_error(err),
                    });
                }
                IdleAction::Hold { idle_seconds } => {
                    with_tracker(move |t| t.hold_at_timeout(idle_seconds), |result| match result {
                        Ok(hold) => show_hold(hold),
                        Err(err) => handle_api_error(err),
                    });
                }
            }
        },
    );
}

fn settle_hold() {
    with_tracker(|t| (t.settle_hold(), t.now_ms()), |(outcome, now_ms)| match outcome {
        None => {}
        Some(HoldOutcome::Resumed(settled)) => {
            hide_hold();
            with_state(|s| s.running = running_from(settled.entry, now_ms));
            render_timer();
            refresh_status();
        }
        Some(HoldOutcome::Ask(hold)) => show_hold(hold),
        Some(HoldOutcome::StayedStopped { away_seconds }) => {
            hide_hold();
            show_notice(format!(
                "Timer stopped after {} min away; the idle time was not counted.",
                away_seconds / 60
            ));
        }
        Some(HoldOutcome::TrackingElsewhere { uncounted_seconds }) => {
            hide_hold();
            if let Some(secs) = uncounted_seconds {
                show_notice(format!(
                    "Tracking resumed elsewhere — the {} min idle before it was not counted.",
                    secs / 60
                ));
            }
            refresh_status();
        }
    });
}

fn resolve_hold(keep: bool) {
    window().set_busy(true);
    with_tracker(move |t| (t.resolve_hold(keep), t.now_ms()), |(result, now_ms)| {
        window().set_busy(false);
        match result {
            Ok(settled) => {
                hide_hold();
                let queued = settled.queued;
                with_state(|s| s.running = running_from(settled.entry, now_ms));
                render_timer();
                if !queued {
                    refresh_status();
                }
            }
            // The hold stays, so the idle time can still be kept or discarded.
            Err(err) => handle_api_error(err),
        }
    });
}

// --- Sign in -----------------------------------------------------------------

fn sign_in() {
    let w = window();
    w.set_busy(true);
    clear_error();
    background(
        || {
            let request = hiday_core::device::pairing_request(&core().data_dir, APP_VERSION)
                .map_err(|e| format!("Could not prepare this device: {e}"))?;
            let started = core().api.start_pairing(&request)?;
            open::that_detached(&started.approval_url)
                .map_err(|e| format!("Could not open your browser: {e}"))?;
            Ok::<_, String>(started.code)
        },
        |result| {
            window().set_busy(false);
            match result {
                Ok(code) => {
                    window().set_view("pairing".into());
                    poll_pairing(code);
                }
                Err(message) => show_error(message),
            }
        },
    );
}

fn poll_pairing(code: String) {
    let cancelled = Arc::new(AtomicBool::new(false));
    if let Some(previous) = with_state(|s| s.pairing_cancelled.replace(cancelled.clone())) {
        previous.store(true, Ordering::Relaxed);
    }
    let window = window().as_weak();
    std::thread::spawn(move || {
        for _ in 0..PAIRING_POLL_MAX_ATTEMPTS {
            std::thread::sleep(PAIRING_POLL_INTERVAL);
            if cancelled.load(Ordering::Relaxed) {
                return;
            }
            match core().api.poll_pairing(&code) {
                PairingPoll::Pending => continue,
                PairingPoll::Approved(device) => {
                    let session = Session::from(device);
                    if let Err(e) = core().store.save(&session) {
                        eprintln!("could not save the session: {e}");
                    }
                    let _ = slint::invoke_from_event_loop(move || show_main(session));
                    return;
                }
                PairingPoll::Expired => {
                    let _ = slint::invoke_from_event_loop(|| show_login("That sign-in link expired. Try again."));
                    return;
                }
                // Likely transient (network blip): say so, keep waiting.
                PairingPoll::Error(message) => {
                    let window = window.clone();
                    let _ = slint::invoke_from_event_loop(move || {
                        if let Some(w) = window.upgrade() {
                            w.set_error(message.into());
                        }
                    });
                }
            }
        }
        let _ = slint::invoke_from_event_loop(|| show_login("Sign-in timed out. Try again."));
    });
}

fn cancel_pairing() {
    if let Some(cancelled) = with_state(|s| s.pairing_cancelled.take()) {
        cancelled.store(true, Ordering::Relaxed);
    }
    show_login("");
}

// --- Timer -------------------------------------------------------------------

fn toggle_timer(from_tray: bool) {
    if tracker().is_none() {
        // Nothing to start before signing in: bring the window up instead.
        let _ = window().show();
        return;
    }
    let is_running = with_state(|s| s.running.is_some());
    if let (false, Some(blocked)) = (is_running, with_state(|s| s.blocked)) {
        show_error(blocked);
        return;
    }
    let w = window();
    let project_id = w.get_projects_enabled().then(|| w.get_selected_project_id().to_string());
    if !is_running && project_id.as_deref() == Some("") {
        let _ = w.show();
        show_error("Pick a project first.");
        return;
    }
    // Starting by hand answers a waiting idle question: the stretch goes uncounted.
    let had_hold = with_state(|s| s.hold.is_some());
    w.set_busy(true);
    with_tracker(
        move |t| {
            let result = if is_running { t.stop() } else { t.start(project_id.as_deref(), None) };
            (result, t.now_ms(), t.queued())
        },
        move |(result, now_ms, queued)| {
            let w = window();
            w.set_busy(false);
            match result {
                Ok(settled) => {
                    let started = settled.entry.ended_at.is_none();
                    let was_queued = settled.queued;
                    with_state(|s| s.running = if started { running_from(settled.entry, now_ms) } else { None });
                    if had_hold && started {
                        hide_hold();
                        with_tracker(|t| t.clear_hold(), |_| {});
                    }
                    clear_error();
                    w.set_offline(was_queued || (w.get_offline() && queued > 0));
                    w.set_queued(queued as i32);
                    render_timer();
                    if from_tray {
                        notify(if started { "Timer started" } else { "Timer stopped" });
                    }
                    if started && !was_queued {
                        refresh_status();
                    }
                }
                Err(err) => handle_api_error(err),
            }
        },
    );
}

/// Sign out: send what's waiting first; if some of it can't go, say what
/// signing out would mean for it and let the person choose.
fn sign_out() {
    let Some(t) = tracker() else { return show_login("") };
    window().set_busy(true);
    background(
        move || {
            let timer_changes = t.flush_pending();
            let (screenshots, activity) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map_or((0, 0), |a| {
                let left = a.flush_now();
                let screenshots = a.pending_screenshots();
                (screenshots, left - screenshots)
            });
            // Signing out pauses the timer, and only this device can: offline,
            // the pause can't land and the entry runs on.
            let stranded = t.is_tracking() && !t.reachable();
            hiday_core::tracker::sign_out_warning(timer_changes, screenshots, activity, stranded)
        },
        |warning| match warning {
            None => confirm_sign_out(),
            Some(text) => {
                window().set_busy(false);
                window().set_sign_out_warning(text.into());
            }
        },
    );
}

/// The one place GNOME's screenshot dialog is ever shown from: a click.
fn allow_screenshots() {
    window().set_busy(true);
    background(
        || {
            #[cfg(target_os = "linux")]
            return AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|a| a.grant_screenshots());
            #[cfg(not(target_os = "linux"))]
            None
        },
        |granted| {
            window().set_busy(false);
            match granted {
                Some(true) => {
                    window().set_screenshots_need_grant(false);
                    show_notice("Screenshots allowed. They're taken while your timer runs.");
                }
                Some(false) => show_error("Screenshots weren't allowed. Try again, and choose to share the screen when your desktop asks."),
                None => {}
            }
        },
    );
}

fn confirm_sign_out() {
    window().set_sign_out_warning("".into());
    window().set_busy(true);
    let agent = AGENT.lock().unwrap_or_else(|e| e.into_inner()).take();
    match tracker() {
        Some(t) => background(
            move || {
                // Before the session is revoked, while uploads still work.
                if let Some(agent) = agent {
                    agent.stop_and_flush();
                }
                t.sign_out();
                core().store.clear();
            },
            |_| show_login(""),
        ),
        None => show_login(""),
    }
}

/// Quit pauses the timer first, written to disk before the network, like
/// the Electron agent: a timer must not run on after the app is gone.
fn quit() {
    let at = hiday_core::tracker::local_now_ms();
    match tracker() {
        Some(t) => background(
            move || {
                // Capture stops first: a send cut off by the exit would have
                // landed without being taken off the queue, and gone again
                // at the next launch.
                stop_capture();
                if let Err(e) = t.pause_durably(at) {
                    eprintln!("pause on quit failed: {}", e.message());
                }
                if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                    agent.close_activity();
                }
            },
            |_| {
                let _ = slint::quit_event_loop();
            },
        ),
        None => {
            let _ = slint::quit_event_loop();
        }
    }
}

/// The keyring lookup can block on D-Bus: done off the UI thread.
fn continue_to_session() {
    window().set_view("loading".into());
    background(
        || core().store.load(),
        |session| match session {
            Some(session) => show_main(session),
            None => show_login(""),
        },
    );
}

fn show_about() {
    let about = with_state(|s| s.about.as_ref().map(|a| a.clone_strong()));
    let about = match about {
        Some(about) => about,
        None => {
            let Ok(about) = AboutWindow::new() else { return };
            about.set_version(APP_VERSION.into());
            with_state(|s| s.about = Some(about.clone_strong()));
            about
        }
    };
    let _ = about.show();
}

fn notify(body: &str) {
    let body = body.to_owned();
    // D-Bus round trip: keep it off the UI thread.
    std::thread::spawn(move || {
        let _ = notify_rust::Notification::new().summary("Hi Day").body(&body).show();
    });
}

/// Sleep and shutdown, from logind. Runs on the watcher's thread while the
/// delay lock holds the machine back, so the stop is on disk before it goes.
#[cfg(target_os = "linux")]
fn on_power_event(event: hiday_core::os::PowerEvent) {
    use hiday_core::os::PowerEvent;
    // Before anything that could wait: this is the time to record.
    let at = hiday_core::tracker::local_now_ms();
    let Some(t) = tracker() else { return };
    if std::env::var_os("HIDAY_DEBUG_POWER").is_some() {
        eprintln!("{} power {event:?}", unix_now());
    }
    match event {
        PowerEvent::Sleeping => {
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.set_awake(false);
            }
            t.hold_for_sleep(at);
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.close_activity();
            }
            if std::env::var_os("HIDAY_DEBUG_POWER").is_some() {
                eprintln!(
                    "{} power handled in {} ms; hold from {:?}",
                    unix_now(),
                    hiday_core::tracker::local_now_ms() - at,
                    t.hold().map(|h| h.idle_started_at)
                );
            }
            let _ = slint::invoke_from_event_loop(|| {
                with_state(|s| s.running = None);
                render_timer();
            });
        }
        PowerEvent::ShuttingDown => {
            stop_capture();
            if let Err(e) = t.pause_durably(at) {
                eprintln!("pause on shutdown failed: {}", e.message());
            }
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.close_activity();
            }
        }
        PowerEvent::Woke => {
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.set_awake(true);
            }
            t.mark_woke();
            let _ = slint::invoke_from_event_loop(|| {
                refresh_status();
                settle_hold();
            });
        }
    }
}

/// SIGTERM/SIGINT — what logging out and most shutdowns send rather than a
/// quit — take the same pause-then-exit path as Quit, or the process dies
/// with the timer running. With `HIDAY_DEBUG_POWER` set (a test hook),
/// SIGUSR1/SIGUSR2 stand in for logind's sleep/wake.
#[cfg(unix)]
fn watch_signals() {
    use signal_hook::consts::{SIGINT, SIGTERM, SIGUSR1, SIGUSR2};
    let debug_power = std::env::var_os("HIDAY_DEBUG_POWER").is_some();
    let mut wanted = vec![SIGTERM, SIGINT];
    if debug_power {
        wanted.extend([SIGUSR1, SIGUSR2]);
    }
    let Ok(mut signals) = signal_hook::iterator::Signals::new(&wanted) else { return };
    std::thread::spawn(move || {
        for signal in signals.forever() {
            match signal {
                #[cfg(target_os = "linux")]
                SIGUSR1 => on_power_event(hiday_core::os::PowerEvent::Sleeping),
                #[cfg(target_os = "linux")]
                SIGUSR2 => on_power_event(hiday_core::os::PowerEvent::Woke),
                _ => {
                    let _ = slint::invoke_from_event_loop(quit);
                }
            }
        }
    });
}

fn main() -> Result<(), slint::PlatformError> {
    // The URL side-car is this same binary. Dispatched before anything
    // else starts (UI, tray, signals, logind): its stdout is protocol only.
    if std::env::args().nth(1).as_deref() == Some("--resolver") {
        if let Err(e) = hiday_core::url::sidecar::run() {
            eprintln!("resolver: {e}");
        }
        std::process::exit(0);
    }
    // Shadow browsers' launchers so every browser opened from now on is
    // readable — at every start, like the Electron agent, and best-effort:
    // a failure here must never stop time tracking. The browsers open just
    // before a sweep that wrote anything (a fresh install) were orphaned by
    // it: they're offered a restart, once.
    #[cfg(target_os = "linux")]
    let restart_offer = std::panic::catch_unwind(|| {
        use hiday_core::browsers;
        let env = browsers::Environment::from_process();
        let open_before = browsers::find_running(&env);
        let outcomes = browsers::activate(&env, true);
        for (file, outcome) in &outcomes {
            if let browsers::Outcome::Failed(reason) = outcome {
                eprintln!("[activation] could not activate {file}: {reason}");
            }
        }
        if std::env::var_os("HIDAY_DEBUG_URL").is_some() {
            eprintln!("[activation] {outcomes:?}");
        }
        browsers::sweep_wrote_any(&outcomes).then_some(open_before).filter(|r| !r.is_empty())
    })
    .ok()
    .flatten();

    let data_dir = hiday_core::data_dir();
    let api_base_url = hiday_core::api_base_url();
    let _ = CORE.set(Core {
        api: ApiClient::new(&api_base_url),
        api_base_url,
        store: SessionStore::new(&data_dir),
        data_dir,
    });

    let main_window = AppWindow::new()?;
    with_state(|s| s.window = Some(main_window.as_weak()));

    main_window.on_sign_in(sign_in);
    main_window.on_cancel_pairing(cancel_pairing);
    main_window.on_sign_out(sign_out);
    main_window.on_show_about(show_about);
    main_window.on_toggle_timer(|| toggle_timer(false));
    main_window.on_select_project(|id| window().set_selected_project_id(id));
    main_window.on_confirm_sign_out(confirm_sign_out);
    #[cfg(target_os = "linux")]
    {
        let offer = restart_offer.clone();
        main_window.on_setup_continue(move || {
            // Restarting takes up to 20s per browser: off the UI thread, and
            // the app moves straight on rather than waiting for it.
            if let Some(report) = offer.clone() {
                std::thread::spawn(move || {
                    let env = hiday_core::browsers::Environment::from_process();
                    for (name, result) in hiday_core::browsers::restart(&env, &report.restartable) {
                        if let Err(reason) = result {
                            eprintln!("[browser-restart] {name} not restarted: {reason}");
                        }
                    }
                });
            }
            continue_to_session();
        });
    }
    main_window.on_allow_screenshots(allow_screenshots);
    main_window.on_cancel_sign_out(|| window().set_sign_out_warning("".into()));
    main_window.on_idle_keep(|| resolve_hold(true));
    main_window.on_idle_discard(|| resolve_hold(false));

    let ticker = slint::Timer::default();
    ticker.start(slint::TimerMode::Repeated, Duration::from_millis(250), render_timer);
    let status_refresh = slint::Timer::default();
    status_refresh.start(slint::TimerMode::Repeated, STATUS_REFRESH_INTERVAL, refresh_status);
    let idle_poll = slint::Timer::default();
    idle_poll.start(slint::TimerMode::Repeated, idle_poll_interval(), check_idle);

    #[cfg(unix)]
    watch_signals();
    #[cfg(target_os = "linux")]
    if !hiday_core::os::watch_power(on_power_event) {
        eprintln!("no logind: the timer won't be stopped automatically on sleep or shutdown");
    }

    #[cfg(target_os = "linux")]
    let tray = tray::spawn(|command| {
        let _ = slint::invoke_from_event_loop(move || match command {
            TrayCommand::Show => {
                let _ = window().show();
            }
            TrayCommand::ToggleTimer => toggle_timer(true),
            TrayCommand::About => show_about(),
            TrayCommand::Quit => quit(),
        });
    });
    #[cfg(target_os = "linux")]
    let has_tray = tray.is_some();
    #[cfg(not(target_os = "linux"))]
    let has_tray = false;

    // With a tray, closing the window hides it and the app keeps running
    // there, like the Electron agent does. Without one (e.g. GNOME minus the
    // AppIndicator extension) a hidden window would be unreachable, so quit.
    main_window.window().on_close_requested(move || {
        if !has_tray {
            quit();
        }
        slint::CloseRequestResponse::HideWindow
    });

    // The one-time browser restart screen comes before anything else.
    #[cfg(target_os = "linux")]
    if let Some(report) = &restart_offer {
        main_window.set_setup_message(report.message().into());
        main_window.set_setup_manual(report.manual_message().unwrap_or_default().into());
        main_window.set_setup_warning(report.warnings.first().cloned().unwrap_or_default().into());
        main_window.set_view("setup".into());
    } else {
        continue_to_session();
    }
    #[cfg(not(target_os = "linux"))]
    continue_to_session();

    main_window.show()?;
    slint::run_event_loop_until_quit()
}
