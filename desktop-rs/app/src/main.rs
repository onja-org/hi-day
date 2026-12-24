// A windowed app on Windows: no console window behind it (logs go to a file).
#![cfg_attr(windows, windows_subsystem = "windows")]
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

use hiday_core::agent::{Agent, SettingsSource};
use hiday_core::api::{ApiClient, ApiError, CompletedTotals, CurrentTimer, IdlePolicy, PairingPoll, Project, StopReason, Task, TimeEntry};
use hiday_core::capture::{self, CaptureSettings};
use hiday_core::idle::{self, IdleAction, IdleDetector, IdleHold};
use hiday_core::session::{Session, SessionStore};
use hiday_core::timer::{self, format_hm, format_hms, RunningTimer};
use hiday_core::tracker::{HoldOutcome, Status, Tracker};
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};

slint::include_modules!();

#[cfg(target_os = "macos")]
mod mac_notify;
mod placement;
mod tray;
#[cfg(windows)]
mod win_shell;
#[cfg(test)]
mod ui_tests;
#[cfg(target_os = "linux")]
mod wayland;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Same cadence and patience as the Electron renderer's pairing poll.
const PAIRING_POLL_INTERVAL: Duration = Duration::from_secs(3);
const PAIRING_POLL_MAX_ATTEMPTS: u32 = 210;
/// How long a just-opened task panel ignores clicks: a double-click's span.
const TASK_PANEL_SETTLE: Duration = Duration::from_millis(400);
/// Picks up a timer started or stopped elsewhere, and replays offline actions.
/// Every 15 s, as the Electron renderer's STATUS_POLL_INTERVAL_MS.
const STATUS_REFRESH_INTERVAL: Duration = Duration::from_secs(15);
/// As the Electron renderer's `IDLE_POLL_INTERVAL_MS`; overridable for tests.
fn idle_poll_interval() -> Duration {
    hiday_core::dev_env("HIDAY_IDLE_POLL_MS")
        .and_then(|v| v.parse().ok())
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_secs(10))
}
/// How long a notice stays up.
const NOTICE_DWELL: Duration = Duration::from_secs(12);

/// Commands the tray thread sends into the Slint event loop.
#[derive(Debug, Clone)]
pub enum TrayCommand {
    /// Open the window, with the panel's XDG activation token for the
    /// click when it sent one (Linux; what raises a Wayland window).
    Show(Option<String>),
    ToggleTimer,
    ToggleAutoStartTimer,
    ToggleLaunchAtLogin,
    /// "Ask before closing again": forget a remembered close choice.
    ForgetCloseChoice,
    /// "Always on top (compact views)".
    TogglePinSmall,
    /// One of the tray's recent projects: start or switch to it.
    TrackProject(String),
    SignOut,
    /// A page of the web app, by path.
    OpenWeb(&'static str),
    CheckForUpdates,
    About,
    Quit,
}

struct Core {
    store: SessionStore,
    data_dir: PathBuf,
}

impl Core {
    /// The server, resolved on every use: it's changed on the login screen.
    fn api_base_url(&self) -> String {
        hiday_core::server::current(&self.data_dir)
    }

    fn api(&self) -> ApiClient {
        ApiClient::new(&self.api_base_url())
    }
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

/// The tray, when there's a host for it: its menu follows the session.
static TRAY: Mutex<Option<tray::Tray>> = Mutex::new(None);

/// Rebuilds the tray menu from where things stand: on sign-in and out, a
/// timer action, a status refresh and a settings change.
fn refresh_tray() {
    show_tracking_badge(false);
    {
        let Some(handle) = TRAY.lock().unwrap_or_else(|e| e.into_inner()).as_ref().cloned() else { return };
        let signed_in = tracker().is_some();
        let recent_ids = tracker().map(|t| t.recent_project_ids()).unwrap_or_default();
        let data_dir = &core().data_dir;
        let state = with_state(|s| tray::TrayState {
            signed_in,
            // Paused isn't tracking, and the item then starts it again.
            timer_running: s.running.as_ref().is_some_and(|r| !r.is_paused()),
            recent_projects: recent_ids
                .iter()
                .filter_map(|id| s.projects.iter().find(|p| &p.id == id).map(|p| (p.id.clone(), p.name.clone())))
                .collect(),
            name: s.session.as_ref().map(|x| x.name.clone()).unwrap_or_default(),
            email: s.session.as_ref().map(|x| x.email.clone()).unwrap_or_default(),
            organisation_name: s.session.as_ref().map(|x| x.organisation_name.clone()).unwrap_or_default(),
            web_app_url: hiday_core::server::web_app_url(data_dir),
            auto_start_timer: hiday_core::power_on::enabled(data_dir),
            launch_at_login: hiday_core::autostart::wanted(data_dir),
            close_choice_remembered: hiday_core::prefs::close_action(data_dir).is_some(),
            pin_small: hiday_core::prefs::pin_small_views(data_dir),
        });
        // Re-exporting an unchanged menu flickers one that's open.
        static LAST: Mutex<Option<tray::TrayState>> = Mutex::new(None);
        let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
        if last.as_ref() == Some(&state) {
            return;
        }
        *last = Some(state.clone());
        handle.update(state);
    }
}

/// Tracking, shown where a hidden window still has a presence: "●" on the
/// Dock icon on macOS, the recording dot on the taskbar button on Windows.
/// `again` when Windows may have made a new button.
#[cfg_attr(not(windows), allow(unused_variables))]
fn show_tracking_badge(again: bool) {
    #[cfg(not(target_os = "linux"))]
    {
        let tracking = with_state(|s| s.running.is_some());
        if with_state(|s| std::mem::replace(&mut s.badge_shown, tracking)) == tracking && !again {
            return;
        }
        #[cfg(target_os = "macos")]
        hiday_core::mac::set_dock_badge(tracking);
        #[cfg(windows)]
        {
            use slint::winit_030::winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
            use slint::winit_030::WinitWindowAccessor;
            let hwnd = window().window().with_winit_window(|w| match w.window_handle().map(|h| h.as_raw()) {
                Ok(RawWindowHandle::Win32(handle)) => Some(handle.hwnd.get()),
                _ => None,
            });
            let Some(Some(hwnd)) = hwnd else { return };
            let icon = if tracking { tray::indicator_rgba(true, 16) } else { None };
            if let Err(e) = hiday_core::win::set_overlay_icon(hwnd, icon.as_deref(), tray::tooltip(tracking)) {
                eprintln!("taskbar icon: {e}");
            }
        }
    }
}

/// A page of the web app, in the browser.
fn open_web(path: &str) {
    match hiday_core::server::web_app_url(&core().data_dir) {
        Some(base) => {
            if let Err(e) = open::that_detached(format!("{}{path}", base.trim_end_matches('/'))) {
                show_error(format!("Could not open your browser: {e}"));
            }
        }
        None => show_window(),
    }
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
    /// The day's finished time, per project; `None` while unknown.
    totals: Option<CompletedTotals>,
    /// When the organisation's day began (server clock, ms).
    day_start_ms: i64,
    /// What the timer last ran on, for the clock while stopped and for play.
    last_project: Option<(String, Option<String>)>,
    /// A day-boundary split is on its way: don't ask for another.
    splitting: bool,
    /// The open tasks of `tasks_project`, as last listed.
    tasks: Vec<Task>,
    tasks_project: Option<String>,
    tasks_loading: Option<String>,
    /// Listing this project's tasks failed: not asked again until the next
    /// status refresh or the panel opening, rather than on every tick.
    tasks_failed: Option<String>,
    /// A task chosen while stopped: the next play on its project starts on it.
    pending_task: Option<(String, Option<String>)>,
    task_query: String,
    /// The project search box.
    project_query: String,
    /// Minimised from the title bar's –: Wayland can't un-minimise a
    /// window, so bringing it back maps it afresh (see show_window).
    minimised: bool,
    /// When an alert-style reminder raised the window (`raise_insistently`).
    tracking_alert_raised: Option<Instant>,
    /// When the server last answered a status refresh: the status bar's "Synced …".
    last_synced: Option<Instant>,
    /// When the task panel last opened: its rows appear right over the task
    /// line, so a double-click on the line would otherwise pick a task.
    task_panel_opened_at: Option<Instant>,
    /// Ask once the next status lands whether the timer should start by
    /// itself (after sign-in and after a wake), as the Electron agent does
    /// once its tracking has initialised.
    auto_start_check: bool,
    /// Screenshots as the last settings had them; `None` before the first.
    screenshots_on: Option<bool>,
    /// Since when nothing has been tracked (local ms): restarted whenever
    /// the timer starts or stops, so stopping for lunch buys a full interval.
    untracked_since_ms: Option<i64>,
    /// The backlog warning's text while it's up.
    backlog_shown: String,
    /// This stretch of not uploading has had its dialog: one interruption
    /// each, the banner standing after it.
    backlog_raised: bool,
    /// Play was pressed before it was known whether the organisation uses
    /// Projects: started once that's heard.
    start_when_known: Option<Origin>,
    /// Where the person last had the compact bar or square (physical).
    small_view_at: Option<(i32, i32)>,
    /// Whether the timer was running at the last render, to notice it stop.
    was_running: bool,
    /// The update banner dismissed, by its key: not shown again for that step.
    update_dismissed: String,
    /// What the Dock or taskbar badge last showed.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    badge_shown: bool,
    /// What a start refused for a timer already running was for: the
    /// project and task the offer to swap would start.
    switch_offer: Option<(Option<String>, Option<String>)>,
    /// What the card from the tray is asking.
    ask: Option<Ask>,
    /// The permission cards showing (macOS).
    #[cfg(target_os = "macos")]
    mac_permissions: Vec<String>,
    /// The work-time limit stop last shown, so it's said once.
    limit_shown: Option<String>,
    /// A timer a crash left running, waiting for the person's answer.
    recovery: Option<hiday_core::recovery::Recovered>,
    /// Projects as the last status had them; `None` before the first.
    projects_on: Option<bool>,
    /// Quitting is under way (it isn't started twice).
    quitting: bool,
    /// Close on the uploading dialog: leave now, the rest goes next launch.
    drain_closed: Option<Arc<AtomicBool>>,
    pairing_cancelled: Option<Arc<AtomicBool>>,
}

impl State {
    /// What play starts while stopped, and what the clock shows: the last
    /// project tracked if it's still there, else the first. `None` with
    /// Projects off, when time isn't tracked against one.
    fn stopped_project(&self) -> Option<(String, Option<String>)> {
        if self.projects_on != Some(true) {
            return None;
        }
        let remembered = self.last_project.clone().filter(|(id, _)| self.projects.iter().any(|p| &p.id == id));
        remembered.or_else(|| self.projects.first().map(|p| (p.id.clone(), None)))
    }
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
    let message = message.into();
    // Errors show in the full window; from a small view, it opens.
    if !message.is_empty() {
        set_mode_centred("full");
    }
    window().set_error(message);
}

/// A timer action that couldn't be done, said where it can be seen: one
/// from the tray or the compact bar lands in a window nobody is looking at,
/// and the button pressed looks dead. A notification for someone busy
/// elsewhere; the window comes forward only if they've stepped away.
fn show_tracking_error(message: impl Into<SharedString>) {
    let message: SharedString = message.into();
    show_error(message.clone());
    if !message.is_empty() {
        get_attention("Hi Day couldn't do that", &message);
    }
}

/// Clears a passing error, and the offer to swap timers that came with it.
fn clear_error() {
    with_state(|s| s.switch_offer = None);
    let w = window();
    w.set_switch_offer(false);
    w.set_error("".into());
}

/// The organisation refused the start (403): a work-time limit, a day it
/// doesn't track, an app it doesn't allow. A rule, not a fault, so a dialog
/// rather than the red line above the timer, which is easy to miss while
/// looking at the play button, and which the next refresh would clear.
fn show_start_refused(message: &str) {
    const TITLE: &str = "Timer could not be started";
    let w = window();
    w.set_stopped_action("Dismiss".into());
    w.set_stopped_resume(false);
    w.set_stopped_title(TITLE.into());
    w.set_stopped_message(message.into());
    set_mode_centred("full");
    get_attention(TITLE, message);
}

/// What the card from the tray asks, for its first button.
#[derive(Clone, Copy, PartialEq)]
enum Ask {
    SignOut,
    /// Only says something.
    Nothing,
    RestartToUpdate,
    OpenUpdateLink,
}

/// Asks (or just says) something in the window, which comes forward: it was
/// asked for from the tray. An empty `no` leaves one button.
fn ask(what: Ask, title: &str, message: &str, yes: &str, no: &str) {
    let w = window();
    // Quitting has the window, and there's no answering over it.
    if with_state(|s| s.quitting) {
        return;
    }
    // Empty first: the same question again is a new card, with the focus.
    w.set_ask_title("".into());
    w.set_ask_message(message.into());
    w.set_ask_yes(yes.into());
    w.set_ask_no(no.into());
    w.set_ask_careful(what == Ask::SignOut);
    w.set_ask_title(title.into());
    with_state(|s| s.ask = Some(what));
    show_window();
}

fn answer_ask(yes: bool) {
    window().set_ask_title("".into());
    let Some(what) = with_state(|s| s.ask.take()) else { return };
    if !yes {
        return;
    }
    match what {
        Ask::SignOut => sign_out(),
        Ask::Nothing => {}
        Ask::RestartToUpdate => restart_to_update(),
        Ask::OpenUpdateLink => open_update_link(),
    }
}

/// The tray's "Sign out…" asks first: a menu item is easily hit by mistake,
/// and undoing it means approving this device in the browser again.
fn ask_to_sign_out() {
    if tracker().is_none() {
        return show_window();
    }
    let running = with_state(|s| s.running.as_ref().is_some_and(|r| !r.is_paused()));
    let detail = if running {
        "Your timer will be paused, and signing back in means approving this device in your browser again."
    } else {
        "Signing back in means approving this device in your browser again."
    };
    ask(Ask::SignOut, "Sign out of Hi Day?", detail, "Sign out", "Cancel");
}

/// Hi Day ended the timer the person didn't stop: said until dismissed,
/// since someone away comes back to it, and surfaced.
fn show_stopped_notice(message: String) {
    let w = window();
    w.set_stopped_notice(message.clone().into());
    set_mode_centred("full");
    get_attention("Timer stopped", &message);
}

/// Time tracked offline the server refused, in the dialog a refused start
/// uses: dropping it in silence left somebody to find the hole in their
/// timesheet weeks later.
fn show_refused(refused: &[hiday_core::pending::RefusedOp], timer_stopped: bool) {
    let notice = hiday_core::pending::refused_notice(refused, timer_stopped);
    let w = window();
    w.set_stopped_action("Dismiss".into());
    w.set_stopped_title(notice.title.clone().into());
    w.set_stopped_message(notice.body.clone().into());
    w.set_stopped_resume(notice.offer_resume);
    set_mode_centred("full");
    get_attention(&notice.title, &notice.body);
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
        s.totals = None;
        s.last_project = None;
        s.tasks.clear();
        s.tasks_project = None;
        s.pending_task = None;
        s.screenshots_on = None;
        s.recovery = None;
        s.projects_on = None;
        s.project_query.clear();
        s.last_synced = None;
        s.ask = None;
    });
    let w = window();
    w.set_busy(false);
    w.set_ask_title("".into());
    w.set_tracking_blocked("".into());
    w.set_account_menu(false);
    w.set_project_query("".into());
    w.set_project_count(-1);
    w.set_idle_prompt(false);
    w.set_task_panel(false);
    w.set_sign_out_warning("".into());
    w.set_screenshots_need_grant(false);
    w.set_offline(false);
    w.set_notice("".into());
    w.set_auto_started("".into());
    w.set_capture_paused(false);
    clear_error();
    w.set_error(error.into());
    render_server(true);
    w.set_view("login".into());
    refresh_tray();
}

fn show_main(session: Session) {
    let w = window();
    w.set_user_name(session.name.clone().into());
    w.set_organisation_name(session.organisation_name.clone().into());
    w.set_organisation_heading(session.organisation_name.to_uppercase().into());
    w.set_user_email(session.email.clone().into());
    w.set_user_initial(session.email.trim().chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_default().into());
    // First name only — "Hi, Rinon." — as Electron greets.
    w.set_greeting(match session.name.split_whitespace().next() {
        Some(first) => format!("Hi, {first}."),
        None => "Hi there.".to_owned(),
    }.into());
    w.set_project_count(-1);
    w.set_sync_label("Connecting…".into());
    w.set_sync_failing(false);
    w.set_view("main".into());
    clear_error();
    let api_base_url = core().api_base_url();
    let tracker = Arc::new(Tracker::new(&api_base_url, &core().data_dir, session.clone()));
    set_tracker(Some(tracker.clone()));
    set_agent(Some(Agent::start(
        &api_base_url,
        &core().data_dir,
        tracker,
        APP_VERSION,
        Box::new(|settings, source| {
            let settings = settings.clone();
            let _ = slint::invoke_from_event_loop(move || apply_capture_settings(&settings, source));
        }),
    )));
    with_state(|s| {
        s.session = Some(session);
        s.auto_start_check = true;
    });
    recover_interrupted_timer();
    refresh_tray();
    // A hold left from before a quit, crash or sleep is settled first — a
    // sleep that left the entry open is decided before anything reads the
    // server's view of it — and then the status is read.
    settle_hold();
}

/// The device session was revoked or expired: sign out locally right away.
fn handle_api_error(err: ApiError) {
    match err {
        ApiError::Unauthorized(_) => {
            let ended = tracker();
            // Out of the slot first: nothing more is captured for a session
            // that's over, and what's unsent can't be sent with a dead token.
            let agent = AGENT.lock().unwrap_or_else(|e| e.into_inner()).take();
            background(
                move || {
                    if let Some(agent) = agent {
                        agent.discard_captures();
                    }
                    if let Some(t) = ended {
                        t.forget_session();
                    }
                    core().store.clear();
                },
                |_| show_login("You've been signed out — please log in to continue."),
            );
        }
        other => show_error(other.message().to_owned()),
    }
}

/// Whether the screen-access banner shows. Asked again when the screens
/// change: a grant is kept per screen setup, so closing the lid on a monitor
/// never granted needs "Grant Access", and opening it again doesn't.
fn refresh_screenshot_grant() {
    // Off the UI thread: the first answer asks GStreamer and the portal.
    background(
        || {
            use hiday_core::agent::ScreenshotGrant;
            // Before the agent is locked: Mutter can take its second to answer
            // just as the screens change, and nothing may wait on the agent.
            let setup = if hiday_core::agent::is_wayland() { hiday_core::screen::current_setup_key() } else { String::new() };
            AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map_or(ScreenshotGrant::NotNeeded, |a| a.screenshot_grant(&setup))
        },
        |grant| {
            use hiday_core::agent::ScreenshotGrant;
            window().set_screenshots_need_grant(grant != ScreenshotGrant::NotNeeded);
            window().set_screenshots_noisy(grant == ScreenshotGrant::Noisy);
        },
    );
}

/// Settings changed. `mobile_only` leaves this agent nothing to track:
/// the server has already ended the entry, and starting is refused.
fn apply_capture_settings(settings: &CaptureSettings, source: SettingsSource) {
    // For the reminder that reaches someone after they've signed out.
    hiday_core::reminder::cache(&core().data_dir, &settings.reminders);
    if let Some(url) = &settings.web_app_url {
        hiday_core::server::remember_web_app_url(&core().data_dir, url);
        refresh_tray();
    }
    // Switched on by an admin mid-session (not the first settings heard):
    // whoever is at the machine is told, not left to find out.
    let enabled = settings.screenshots_enabled;
    if std::env::var_os("HIDAY_DEBUG_SETTINGS").is_some() {
        eprintln!("{} settings applied: screenshots {enabled}, before {:?}", unix_now(), with_state(|s| s.screenshots_on));
    }
    if with_state(|s| s.screenshots_on.replace(enabled) == Some(false)) && enabled {
        surface_screenshots_enabled();
    }
    refresh_screenshot_grant();
    #[cfg(target_os = "macos")]
    refresh_mac_permissions();
    let notice = capture::allowed_apps_notice(settings.allowed_apps);
    let was = with_state(|s| std::mem::replace(&mut s.blocked, notice));
    if was != notice {
        clear_error();
        // Says why, neutrally, and switches the play buttons and rows off.
        window().set_tracking_blocked(notice.unwrap_or_default().into());
        // A block cached from an earlier run shows again, but its stop was
        // recorded and announced back then.
        if notice.is_some() && source == SettingsSource::Server {
            // The server ended the timer: the next reminder says so.
            with_tracker(|t| t.remember_server_stop(StopReason::AppNotAllowed), |_| {});
            get_attention("Time tracking stopped", notice.unwrap_or_default());
            refresh_status();
        } else if notice.is_none() {
            dismiss_tracking_alert();
        }
    }
}

// --- Status: projects + running timer --------------------------------------

fn refresh_status() {
    with_tracker(
        |t| (t.status(), t.now_ms(), t.last_project(), t.silent_for_ms()),
        |(result, now_ms, last, silent_for_ms)| match result {
            Ok(status) => {
                let unsent = status.queued + agent_unsent();
                apply_status(status, now_ms, last);
                // Capture runs on the organisation's word, which goes stale:
                // after a week unheard it stops, and says so.
                let lapsed = silent_for_ms.is_some_and(|ms| ms > hiday_core::capture::CAPTURE_TRUST_WINDOW.as_millis() as i64);
                window().set_capture_paused(lapsed);
                render_backlog(unsent, silent_for_ms);
            }
            Err(err) => handle_api_error(err),
        },
    );
}

/// Captures still waiting to upload: screenshots, activity, app events and
/// website sessions.
fn agent_unsent() -> usize {
    AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map_or(0, |a| a.pending_uploads() + a.pending_url_sessions())
}

/// Checks the backlog at once: the moment the timer stops is when a
/// waiting backlog is worth mentioning, not at the next refresh.
fn check_backlog() {
    with_tracker(|t| (t.queued(), t.silent_for_ms()), |(queued, silent_for_ms)| render_backlog(queued + agent_unsent(), silent_for_ms));
}

/// "N records of your tracked time and activity are waiting to upload…":
/// a banner in the window only, and only once the timer has stopped. It
/// never raises the window or notifies (decided 2026-12-07), and the
/// count follows the queue.
fn render_backlog(unsent: usize, silent_for_ms: Option<i64>) {
    let running = with_state(|s| s.running.is_some());
    let warn = hiday_core::reminder::should_warn_about_backlog(unsent > 0, silent_for_ms, hiday_core::reminder::backlog_warning_after_ms(), running);
    let text = if warn { hiday_core::reminder::backlog_message(unsent) } else { String::new() };
    if with_state(|s| s.backlog_shown != text) {
        let w = window();
        w.set_backlog(text.as_str().into());
        // Already up: the count it shows stays current.
        if text.is_empty() || w.get_backlog_dialog() != "" {
            w.set_backlog_dialog(text.as_str().into());
        }
        with_state(|s| {
            s.backlog_raised &= !text.is_empty();
            s.backlog_shown = text;
        });
    }
    raise_backlog();
}

/// "Waiting to upload" as a dialog, once per stretch, and only while the
/// window is being looked at: it never brings the window forward, which took
/// over the screen every time an unreliable connection dropped.
fn raise_backlog() {
    let Some(text) = with_state(|s| (!s.backlog_raised && !s.backlog_shown.is_empty()).then(|| s.backlog_shown.clone())) else { return };
    let w = window();
    if !w.window().is_visible() || !window_has_focus() || a_dialog_is_open() || w.get_reminder() != "" {
        return;
    }
    with_state(|s| s.backlog_raised = true);
    set_mode_centred("full");
    w.set_backlog_dialog(text.into());
}

// --- Reminders ---------------------------------------------------------------

/// How often the running timer's liveness is noted (Electron's 15 s).
const LIVENESS_INTERVAL: Duration = Duration::from_secs(15);

/// Often enough that a reminder lands close to its interval.
const REMINDER_TICK: Duration = Duration::from_secs(30);

/// "You're not tracking time", for someone at the machine with no timer
/// running for the organisation's interval — signed out too, from the last
/// settings this machine heard.
fn reminder_tick() {
    let signed_out = tracker().is_none();
    let settings = if signed_out {
        hiday_core::reminder::cached(&core().data_dir)
    } else {
        AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|a| a.settings()).map(|s| s.reminders)
    };
    let Some(settings) = settings.filter(|s| s.interval_minutes > 0) else { return };
    background(hiday_core::os::idle_seconds, move |idle| {
        let now = chrono_now_ms();
        let since = with_state(|s| *s.untracked_since_ms.get_or_insert(now));
        let (tracking, holding, today) = with_state(|s| {
            (
                s.running.is_some(),
                s.hold.is_some(),
                timer::day_total(s.totals.as_ref(), s.running.as_ref()).map_or(0, |d| d.as_secs()),
            )
        });
        let input = hiday_core::reminder::Input {
            settings: Some(settings),
            now_ms: now,
            is_tracking: !signed_out && tracking,
            idle_seconds: idle.unwrap_or(0),
            since_ms: since,
            awaiting_idle_answer: holding,
        };
        if !hiday_core::reminder::should_remind(&input) {
            return;
        }
        // Spent either way: the day's full now and will be in ten minutes.
        with_state(|s| s.untracked_since_ms = Some(now));
        if !signed_out && hiday_core::reminder::has_tracked_full_work_day(today, settings.working_hours_per_day) {
            return;
        }
        let untracked_minutes = (now - since) as f64 / 60_000.0;
        // Why the timer stopped, when Hi Day stopped it: said first.
        let last_stop = if signed_out { None } else { tracker().and_then(|t| t.last_stop()) };
        match settings.delivery {
            hiday_core::reminder::Delivery::Notification => notify_on(
                Shelf::Tracking,
                "Not tracking time",
                &if signed_out { "Open Hi Day and log in to start tracking.".to_owned() } else { hiday_core::last_stop::notification_body(last_stop.as_ref()) },
            ),
            hiday_core::reminder::Delivery::Alert => {
                // One question at a time: over another, this one is dropped
                // (the next is due in an interval, by when it's answered).
                let w = window();
                if a_dialog_is_open() {
                    return;
                }
                let because = last_stop
                    .as_ref()
                    .map(|stop| hiday_core::last_stop::message(stop, &hiday_core::last_stop::time_label(&stop.at, hiday_core::localtime::now())));
                let text = hiday_core::reminder::message(untracked_minutes, signed_out, settings.working_hours_per_day, today, because.as_deref());
                // The reminder says why now; the stopped notice saying it
                // too would put the same sentence on screen twice.
                if because.is_some() {
                    w.set_stopped_notice("".into());
                }
                w.set_reminder(text.into());
                w.set_reminder_can_start(!signed_out);
                w.set_reminder_can_keep(last_stop.as_ref().is_some_and(hiday_core::last_stop::offers_keep));
                raise_insistently();
            }
        }
    });
}

fn apply_status(status: Status, now_ms: i64, last_project: Option<(String, Option<String>)>) {
    let status_limit = status.limit_reached.clone();
    // An admin switched Projects on or off mid-session (not the first
    // status heard): said, since the screen changes under them.
    // Unheard as yet (a first launch offline) isn't an answer: taken for
    // one, an organisation without Projects was told they'd gone off.
    let projects_was = if status.projects_known { with_state(|s| s.projects_on.replace(status.projects_enabled)) } else { None };
    if projects_was.is_some_and(|was| was != status.projects_enabled) {
        let w = window();
        w.set_stopped_resume(false);
        // What was open or picked belongs to the way it was.
        w.set_task_panel(false);
        w.set_idle_assign_open(false);
        w.set_switch_offer(false);
        w.set_project_query("".into());
        with_state(|s| {
            s.pending_task = None;
            s.switch_offer = None;
            s.project_query.clear();
        });
        if status.projects_enabled {
            w.set_stopped_action("Got it".into());
            w.set_stopped_title("Projects are now on".into());
            w.set_stopped_message("Your admin turned Projects on. Pick a Project to track your time against.".into());
        } else {
            w.set_stopped_action("Got it".into());
            w.set_stopped_title("Projects are now off".into());
            w.set_stopped_message("Your admin turned Projects off. Time is now tracked without a Project.".into());
        }
        // The card lives in the full window.
        set_mode_centred("full");
        get_attention(&w.get_stopped_title(), &w.get_stopped_message());
    }
    let w = window();
    w.set_projects_enabled(status.projects_enabled);
    w.set_offline(status.offline);
    w.set_queued(status.queued as i32);
    if !status.offline {
        with_state(|s| s.last_synced = Some(Instant::now()));
    }
    render_sync();
    // The offer to swap stands for as long as the other timer runs: a
    // refresh a second later mustn't take the button from under the pointer.
    if status.running.is_none() || with_state(|s| s.switch_offer.is_none()) {
        clear_error();
    }
    // Offline the server's clock is unknown: ours, offset as last seen, is the best guess.
    let now = status.server_now.unwrap_or_else(|| idle::iso_from_ms(now_ms));
    let running = RunningTimer::from_current(
        &CurrentTimer { entry: status.running, now, limit_reached: None, worked_seconds: status.worked_seconds },
        status.day_start_ms,
    );
    let running_since = running.as_ref().filter(|r| !r.is_paused()).map(|r| r.entry.started_at.clone());
    // After the status is read: whether to offer a restart depends on what
    // runs now, not before the refusal.
    if !status.refused.is_empty() {
        show_refused(&status.refused, running.as_ref().is_none_or(|r| r.is_paused()));
    }
    // Not while a sleep is unsettled: splitting at now would leave the
    // night inside the old entry, and the settle would end the new one.
    let sleep_unsettled = status.sleep_unsettled;
    let crossed_midnight = !sleep_unsettled
        && running.as_ref().is_some_and(|r| !r.is_paused() && timer::started_before(&r.entry, status.day_start_ms));
    with_state(|s| {
        // Started or stopped elsewhere (the web, another device) restarts
        // the reminder clock too.
        if s.running.is_some() != running.is_some() {
            s.untracked_since_ms = Some(chrono_now_ms());
        }
        s.projects = status.projects;
        s.running = running;
        s.idle_policy = status.idle_policy;
        s.totals = status.totals;
        s.day_start_ms = status.day_start_ms;
        s.last_project = last_project;
        s.tasks_failed = None;
    });
    // Started on the web or another device while the question waited. Not
    // while an answer is on its way: that one keeps its own stretch.
    if let Some(started_at) = running_since.filter(|_| !sleep_unsettled && !w.get_busy()) {
        start_answers_hold(&started_at);
    }
    render_projects();
    if !status.projects_known {
        // Not "No projects yet": nobody has said.
        w.set_project_count(-1);
    }
    render_timer();
    refresh_tray();
    if crossed_midnight {
        split_at_day_boundary();
    }
    // Not while a sleep is unsettled: the entry still reads as running, and
    // the day's occasion would be spent on last night's timer.
    // Nor before it's known whether there's a Project to start on: a first
    // launch offline would spend the day on "No projects".
    if !sleep_unsettled && status.projects_known && with_state(|s| std::mem::take(&mut s.auto_start_check)) {
        auto_start_if_due();
    }
    if let Some(origin) = with_state(|s| s.start_when_known.take()) {
        if !status.projects_known {
            show_error("Hi Day can't be reached yet, so it doesn't know what you can track. Try again once you're connected.");
        } else if with_state(|s| s.running.is_none()) {
            toggle_timer(origin);
        }
    }
    show_limit_stop(status_limit);
}

/// Starts the timer when the computer has just come on (or a new day has
/// begun), for someone who left that on in Preferences — through play's
/// own path, so it can only start what play would.
fn auto_start_if_due() {
    with_tracker(
        |t| t.auto_start_due(),
        |due| {
            // Asked first, checked after: the occasion is spent either way,
            // and a question may have come up meanwhile.
            let busy = with_state(|s| s.running.is_some() || s.hold.is_some()) || a_dialog_is_open();
            if due && busy {
                hiday_core::timer_log::write("auto-start-declined", serde_json::json!({ "reason": "a timer or a question was already up" }));
            }
            if due && !busy {
                toggle_timer(Origin::Auto);
            }
        },
    );
}

/// A timer still marked running at sign-in means the app crashed or lost
/// power: a short gap carries on quietly, a long one is ended where the app
/// was last alive, and in between the person is asked who the minutes
/// belong to — only they know.
fn recover_interrupted_timer() {
    use hiday_core::recovery::Action;
    let Some(t) = tracker() else { return };
    // Why the last process went, when it went by itself: said once.
    if let Some(notice) = t.take_launch_notice() {
        show_stopped_notice(hiday_core::app_stop::message(notice.reason, &hiday_core::last_stop::time_label(&notice.at, hiday_core::localtime::now())));
    }
    let recovery = t.take_recovery();
    // Why the last process went and what became of its timer, whether or
    // not there was one to recover.
    hiday_core::timer_log::write(
        "relaunch",
        serde_json::json!({
            "appStop": t.went_away().map(|w| format!("{w:?}").to_lowercase()),
            "recovery": recovery.as_ref().map(|(action, _)| format!("{action:?}").to_lowercase()),
            "silentForMs": recovery.as_ref().map(|(_, r)| r.silent_for_ms),
        }),
    );
    let Some((action, recovered)) = recovery else { return };
    if std::env::var_os("HIDAY_DEBUG_TIMER").is_some() {
        eprintln!("{} recovered timer: {action:?} after {} s", unix_now(), recovered.silent_for_ms / 1000);
    }
    match action {
        Action::Keep => {}
        Action::End => with_tracker(move |t| t.end_recovered(&recovered), |_| refresh_status()),
        Action::Ask => {
            let at = stop_time(&recovered.last_seen_at);
            let w = window();
            let (title, message) = hiday_core::app_stop::recovered_copy(t.went_away(), &at, recovered.silent_for_ms);
            w.set_recovery_title(title.into());
            w.set_recovery_message(message.into());
            with_state(|s| s.recovery = Some(recovered));
            show_window();
        }
    }
}

fn answer_recovery(keep: bool) {
    window().set_recovery_message("".into());
    let Some(recovered) = with_state(|s| s.recovery.take()) else { return };
    with_tracker(
        move |t| if keep { t.continue_recovered(&recovered) } else { t.end_recovered(&recovered).map(|_| ()) },
        |result| {
            if let Err(e) = result {
                handle_api_error(e);
            }
            // Either answer changes what runs: re-read rather than assume.
            refresh_status();
        },
    );
}

/// The server stopped the timer at a daily or weekly limit: said once per
/// stop (it's reported for a couple of minutes), as a dialog and a
/// notification — and it's the agent's stop, so no reminder follows.
fn show_limit_stop(limit: Option<hiday_core::api::LimitReached>) {
    let key = limit.as_ref().map(|l| format!("{}:{}", l.kind, l.limit_hours));
    if with_state(|s| std::mem::replace(&mut s.limit_shown, key.clone())) == key {
        return;
    }
    let Some(limit) = limit else { return };
    let message = limit.message();
    let reason = if limit.kind == "weekly" { StopReason::WeeklyLimit } else { StopReason::DailyLimit };
    with_tracker(move |t| t.remember_server_stop(reason), |_| {});
    window().set_stopped_action("Dismiss".into());
    window().set_stopped_resume(false);
    window().set_stopped_title("Your timer has stopped".into());
    window().set_stopped_message(message.clone().into());
    set_mode_centred("full");
    // Reaching someone working elsewhere is a notification, not the window
    // taking over their screen.
    get_attention("Time tracking stopped", &message);
}

/// The running entry began before the organisation's day did: it's split
/// there, on the same project, so each day holds its own time — as the
/// Electron agent does at midnight. The next refresh shows the new day.
fn split_at_day_boundary() {
    if with_state(|s| std::mem::replace(&mut s.splitting, true)) {
        return;
    }
    if std::env::var_os("HIDAY_DEBUG_TIMER").is_some() {
        eprintln!("{} timer action: split at the day boundary", unix_now());
    }
    with_tracker(
        |t| t.split_running(),
        |result| {
            with_state(|s| s.splitting = false);
            if let Some(Err(e)) = result {
                eprintln!("could not split the entry at the day boundary: {}", e.message());
            }
            refresh_status();
        },
    );
}

/// The project list, each row with its time today.
fn render_projects() {
    let (items, count): (Vec<ProjectItem>, usize) = with_state(|s| {
        let query = s.project_query.trim().to_lowercase();
        let matches = |p: &&Project| {
            query.is_empty() || p.name.to_lowercase().contains(&query) || p.client.as_deref().unwrap_or("").to_lowercase().contains(&query)
        };
        let items = s.projects.iter().filter(matches).map(|p| project_item(p, timer::project_today(s.totals.as_ref(), Some(&p.id), s.running.as_ref()))).collect();
        (items, s.projects.len())
    });
    let w = window();
    w.set_projects(ModelRc::new(VecModel::from(items)));
    w.set_project_count(count as i32);
}

/// The status bar's line: when the server last answered, or that it can't
/// be reached (renderer.ts updateSyncStatus).
fn render_sync() {
    let w = window();
    let failing = w.get_offline();
    let label = if failing {
        "Can't reach Hi Day — retrying".to_owned()
    } else {
        match with_state(|s| s.last_synced) {
            None => "Connecting…".to_owned(),
            Some(at) => match at.elapsed().as_secs() / 60 {
                0 => "Synced just now".to_owned(),
                m => format!("Synced {m} min ago"),
            },
        }
    };
    if w.get_sync_failing() != failing {
        w.set_sync_failing(failing);
    }
    if w.get_sync_label() != label.as_str() {
        w.set_sync_label(label.into());
    }
}

fn project_item(p: &Project, today: Duration) -> ProjectItem {
    ProjectItem {
        id: p.id.clone().into(),
        name: p.name.clone().into(),
        client: p.client.clone().unwrap_or_default().into(),
        colour: project_colour(&p.colour),
        today: format_hm(today).into(),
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

/// The running entry as of now, counted from its own start (or midnight).
fn running_from(entry: TimeEntry, now_ms: i64, day_start_ms: i64) -> Option<RunningTimer> {
    RunningTimer::from_current(&CurrentTimer { entry: Some(entry), now: idle::iso_from_ms(now_ms), limit_reached: None, worked_seconds: None }, day_start_ms)
}

fn render_timer() {
    let w = window();
    let projects_enabled = w.get_projects_enabled();
    let (running, paused, visible, elapsed, project_id, day, label, hold, notice_expired, shown) = with_state(|s| {
        let notice_expired = s.notice_until.is_some_and(|t| Instant::now() >= t);
        if notice_expired {
            s.notice_until = None;
        }
        // The clock is a project's day — the running one's, or while
        // stopped the last one's — and with Projects off, the whole day.
        // An entry can still name a project from before they went off: it's
        // hidden, not gone, and its tasks aren't asked for.
        let shown = match &s.running {
            Some(r) => r.entry.project_id.clone().filter(|_| projects_enabled),
            None => s.stopped_project().map(|(id, _)| id),
        };
        let day = timer::day_total(s.totals.as_ref(), s.running.as_ref());
        let elapsed = if projects_enabled {
            match &shown {
                Some(id) => timer::project_today(s.totals.as_ref(), Some(id), s.running.as_ref()),
                // Started before Projects came on: it has none, and runs on.
                None if s.running.is_some() => timer::project_today(s.totals.as_ref(), None, s.running.as_ref()),
                None => Duration::ZERO,
            }
        } else {
            day.unwrap_or_else(|| s.running.as_ref().map_or(Duration::ZERO, RunningTimer::elapsed))
        };
        // Electron shows no clock until there's something to show: a
        // project tracked today (or the day's time, with Projects off).
        let visible = s.running.is_some() || if projects_enabled { shown.is_some() } else { elapsed > Duration::ZERO };
        let label = match (&shown, projects_enabled) {
            (Some(id), true) => s.projects.iter().find(|p| &p.id == id).map(|p| p.name.clone()).unwrap_or_default(),
            (_, false) | (None, true) if visible => "Tracking time".to_owned(),
            _ => String::new(),
        };
        let project_id = s.running.as_ref().and_then(|r| r.entry.project_id.clone()).unwrap_or_default();
        let paused = s.running.as_ref().is_some_and(RunningTimer::is_paused);
        (s.running.is_some(), paused, visible, elapsed, project_id, day, label, s.hold.clone(), notice_expired, shown.unwrap_or_default())
    });
    render_task_label(&shown);
    if notice_expired {
        w.set_notice("".into());
    }
    w.set_running(running);
    w.set_paused(paused);
    w.set_clock_visible(visible);
    let was_running = with_state(|s| std::mem::replace(&mut s.was_running, running));
    // However it starts or stops (the person, Hi Day, the web, a limit),
    // the untracked stretch the reminder measures begins here: a stop Hi
    // Day made no longer silences it, so it mustn't count the hours before.
    if was_running != running {
        with_state(|s| s.untracked_since_ms = Some(chrono_now_ms()));
    }
    match (was_running, running) {
        (true, false) => check_backlog(),
        (false, true) => {
            // Running again, whoever started it: the stop it explained is over.
            w.set_stopped_notice("".into());
            // Never while it runs: a warning left up from before goes.
            if w.get_backlog() != "" {
                w.set_backlog("".into());
                w.set_backlog_dialog("".into());
                with_state(|s| {
                    s.backlog_shown.clear();
                    s.backlog_raised = false;
                });
            }
        }
        _ => {}
    }
    // Tracking answers the nudge, however it started.
    if running && !paused && w.get_reminder() != "" {
        w.set_reminder("".into());
        dismiss_tracking_alert();
    }
    // "You're now tracking time…" goes once the timer stops, however it
    // stops: left up, it also held back the not-tracking reminder.
    if !running && w.get_auto_started() != "" {
        w.set_auto_started("".into());
    }
    render_sync();
    w.set_tracking_project_id(project_id.clone().into());
    if w.get_selected_project_id() != shown.as_str() {
        w.set_selected_project_id(shown.into());
    }
    if w.get_clock_label() != label.as_str() {
        w.set_clock_label(label.into());
    }
    let today = day.map(format_hms).unwrap_or_default();
    if w.get_today_total() != today.as_str() {
        w.set_today_total(today.into());
    }
    // The running project's row ticks over each minute.
    if running {
        refresh_row(&project_id);
    }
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

// --- Tasks -----------------------------------------------------------------

/// The task the timer is on for `project_id` — or, stopped, the one play
/// would start on.
fn current_task_for(s: &State, project_id: &str) -> Option<String> {
    if let Some(r) = s.running.as_ref().filter(|r| r.entry.project_id.as_deref() == Some(project_id)) {
        return r.entry.task_id.clone();
    }
    if let Some((_, task)) = s.pending_task.as_ref().filter(|(p, _)| p == project_id) {
        return task.clone();
    }
    s.last_project.as_ref().filter(|(p, _)| p == project_id).and_then(|(_, task)| task.clone())
}

/// The task line under the clock, loading the project's tasks for names.
fn render_task_label(project_id: &str) {
    if project_id.is_empty() {
        return;
    }
    let (label, need_load) = with_state(|s| {
        let loaded = s.tasks_project.as_deref() == Some(project_id);
        let label = current_task_for(s, project_id)
            .map(|id| s.tasks.iter().find(|t| t.id == id).map(|t| t.name.clone()).unwrap_or_else(|| if loaded { "No task".into() } else { "Task".into() }))
            .unwrap_or_else(|| "No task".into());
        (label, !loaded && s.tasks_loading.as_deref() != Some(project_id) && s.tasks_failed.as_deref() != Some(project_id))
    });
    let w = window();
    if w.get_task_label() != label.as_str() {
        w.set_task_label(label.into());
    }
    if need_load {
        load_tasks(project_id.to_owned());
    }
}

fn load_tasks(project_id: String) {
    with_state(|s| s.tasks_loading = Some(project_id.clone()));
    with_tracker(
        {
            let project_id = project_id.clone();
            move |t| t.tasks(&project_id)
        },
        move |result| {
            with_state(|s| {
                if s.tasks_loading.as_deref() == Some(&project_id) {
                    s.tasks_loading = None;
                }
            });
            match result {
                Ok(tasks) => {
                    with_state(|s| {
                        s.tasks = tasks;
                        s.tasks_project = Some(project_id);
                    });
                    render_task_items();
                    render_timer();
                }
                // Tasks are optional: only a sign-out is worth acting on.
                Err(err @ ApiError::Unauthorized(_)) => handle_api_error(err),
                Err(e) => {
                    eprintln!("could not list tasks: {}", e.message());
                    with_state(|s| s.tasks_failed = Some(project_id));
                }
            }
        },
    );
}

fn open_task_panel() {
    let Some(project_id) = Some(window().get_selected_project_id().to_string()).filter(|p| !p.is_empty()) else { return };
    let name = project_name(Some(&project_id));
    with_state(|s| {
        s.task_query.clear();
        s.tasks_failed = None;
        s.task_panel_opened_at = Some(Instant::now());
    });
    let w = window();
    w.set_task_panel_project(name.into());
    w.set_task_panel(true);
    // Always re-read on opening: a task added on the web shows up.
    load_tasks(project_id);
    render_task_items();
}

fn render_task_items() {
    let shown = window().get_selected_project_id().to_string();
    let items = with_state(|s| {
        // Not another project's while this one's are still being listed.
        let Some(project_id) = s.tasks_project.clone().filter(|id| *id == shown) else { return Vec::new() };
        let current = current_task_for(s, &project_id);
        let query = s.task_query.trim().to_lowercase();
        let mut items = vec![TaskItem { id: "".into(), name: "No task".into(), detail: "".into(), dates: "".into(), selected: current.is_none() }];
        items.extend(
            s.tasks
                .iter()
                .filter(|t| query.is_empty() || t.name.to_lowercase().contains(&query) || t.description.as_deref().unwrap_or("").to_lowercase().contains(&query))
                .map(|t| TaskItem {
                    id: t.id.clone().into(),
                    name: t.name.clone().into(),
                    detail: t.description.clone().filter(|d| !d.trim().is_empty()).unwrap_or_default().into(),
                    dates: format!("Created {} · Updated {}", short_date(&t.created_at), short_date(&t.updated_at)).into(),
                    selected: current.as_deref() == Some(t.id.as_str()),
                }),
        );
        items
    });
    // "No task" is always the first: alone, nothing matched.
    window().set_no_tasks_found(items.len() == 1);
    window().set_task_items(ModelRc::new(VecModel::from(items)));
}

/// "Nov 3", in local time.
fn short_date(iso: &str) -> String {
    chrono::DateTime::parse_from_rfc3339(iso).map(|d| hiday_core::localtime::to_local(&d).format("%b %-d").to_string()).unwrap_or_default()
}

/// Puts the timer on a task. Running, that's a switch — the time so far
/// stays on the old task; stopped, the next play starts on it.
fn choose_task(task_id: String) {
    // The second click of a double-click on the task line, landing on
    // whatever row the panel just put under the pointer: not a choice.
    if with_state(|s| s.task_panel_opened_at.is_some_and(|t| t.elapsed() < TASK_PANEL_SETTLE)) {
        return;
    }
    window().set_task_panel(false);
    let task_id = Some(task_id).filter(|t| !t.is_empty());
    let Some(project_id) = with_state(|s| s.tasks_project.clone()) else { return };
    let running = with_state(|s| s.running.as_ref().map(|r| (r.entry.project_id.clone(), r.entry.task_id.clone())));
    match running {
        Some((Some(p), current)) if p == project_id && current != task_id => {
            run_timer_action(TimerAction::Switch { project_id: Some(project_id), task_id }, Origin::Row);
        }
        Some(_) => {}
        None => {
            with_state(|s| s.pending_task = Some((project_id.clone(), task_id)));
            render_timer();
        }
    }
}

/// Re-renders one project's row when its minute has turned over.
fn refresh_row(project_id: &str) {
    use slint::Model;
    let model = window().get_projects();
    let Some(index) = (0..model.row_count()).find(|&i| model.row_data(i).is_some_and(|row| row.id == project_id)) else { return };
    let Some(mut row) = model.row_data(index) else { return };
    let today = with_state(|s| format_hm(timer::project_today(s.totals.as_ref(), Some(project_id), s.running.as_ref())));
    if row.today != today.as_str() {
        row.today = today.into();
        model.set_row_data(index, row);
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

/// Local wall time for an instant, as this machine writes it: "since 10:05".
fn clock_time(iso: &str) -> String {
    chrono::DateTime::parse_from_rfc3339(iso).map(|d| hiday_core::localtime::clock(&hiday_core::localtime::to_local(&d))).unwrap_or_default()
}

/// The same with the day when it wasn't today: a sleep that ended the timer
/// last night is said this morning.
fn stop_time(iso: &str) -> String {
    hiday_core::last_stop::time_label(iso, hiday_core::localtime::now())
}

fn show_hold(hold: IdleHold) {
    // The question lives in the full window.
    set_mode_centred("full");
    let w = window();
    w.set_idle_since(clock_time(&hold.idle_started_at).into());
    let slept = hold.reason == idle::HoldReason::Sleep;
    w.set_idle_explanation(hiday_core::idle::hold_explanation(slept, &project_name(hold.project_id.as_deref())).into());
    w.set_idle_unassigned(hold.project_id.is_none());
    w.set_idle_error("".into());
    // Never underneath the nudge, which is about this very stretch.
    w.set_reminder("".into());
    w.set_idle_prompt(true);
    with_state(|s| {
        s.hold = Some(hold);
        s.running = None;
    });
    render_timer();
    // It waits in the window: someone already back at work elsewhere gets
    // a notification rather than having the window take their focus.
    get_attention("Were you working?", "Hi Day noticed you were away. Open it to keep or discard that time.");
}

/// A timer started some other way (play, the tray, the web, another device)
/// settles a waiting idle question: tracking runs from then, so the stretch
/// goes uncounted, which is said rather than dropped quietly.
fn start_answers_hold(started_at: &str) {
    let Some(hold) = with_state(|s| s.hold.clone()) else { return };
    let now_ms = tracker().map_or_else(chrono_now_ms, |t| t.now_ms());
    hide_hold();
    with_tracker(|t| t.clear_hold(), |_| {});
    if let Some(minutes) = idle::uncounted_minutes(&hold, started_at, now_ms) {
        show_notice(format!("Timer started — the {minutes} min idle before it was not counted."));
    }
}

fn hide_hold() {
    window().set_idle_prompt(false);
    window().set_idle_error("".into());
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
                let policy = s.idle_policy.clone();
                s.idle.check(seconds, policy.as_ref(), tracking)
            });
            match action {
                IdleAction::Nothing => {}
                IdleAction::AutoStop { idle_seconds } => {
                    with_tracker(move |t| t.auto_stop(idle_seconds), move |result| match result {
                        // A hold already covers this stretch.
                        Ok(None) => {}
                        Ok(Some(_)) => {
                            with_state(|s| {
                                s.running = None;
                                s.untracked_since_ms = Some(chrono_now_ms());
                            });
                            render_timer();
                            show_stopped_notice(format!("Timer stopped automatically after {} min idle; the idle time was not counted.", idle_seconds / 60));
                        }
                        Err(err) => handle_api_error(err),
                    });
                }
                IdleAction::Hold { idle_seconds } => {
                    with_tracker(move |t| t.hold_at_timeout(idle_seconds), |result| match result {
                        Ok(None) => {}
                        Ok(Some(hold)) => show_hold(hold),
                        Err(err) => handle_api_error(err),
                    });
                }
            }
        },
    );
}

/// Settles any hold, then reads the status: in that order, so a sleep's
/// stop lands before a refresh (or a midnight split) acts on the entry it
/// ends.
fn settle_hold() {
    with_tracker(|t| (t.settle_hold(), t.now_ms()), |(outcome, now_ms)| {
        show_hold_outcome(outcome, now_ms);
        refresh_status();
    });
}

fn show_hold_outcome(outcome: Option<HoldOutcome>, now_ms: i64) {
    if let Some(outcome) = &outcome {
        // The kind only: a hold's times are already in the queue's lines.
        let kind = format!("{outcome:?}");
        let kind = kind.split(|c: char| !c.is_alphanumeric()).next().unwrap_or_default().to_owned();
        hiday_core::timer_log::write("hold-settled", serde_json::json!({ "outcome": kind }));
    }
    match outcome {
        None => {}
        Some(HoldOutcome::CarriedOn) => hide_hold(),
        Some(HoldOutcome::StoppedForSleep { at }) => {
            hide_hold();
            stopped_for_sleep(&at);
        }
        Some(HoldOutcome::Resumed(settled)) => {
            hide_hold();
            with_state(|s| s.running = running_from(settled.entry, now_ms, s.day_start_ms));
            render_timer();
        }
        Some(HoldOutcome::Ask(hold)) => {
            // The sleep ended the entry: Hi Day stopped it, not the person.
            stopped_by_hold();
            show_hold(hold);
        }
        Some(HoldOutcome::StayedStopped { away_seconds }) => {
            stopped_by_hold();
            hide_hold();
            show_stopped_notice(format!("Timer stopped after {} min away; the idle time was not counted.", away_seconds / 60));
        }
        Some(HoldOutcome::TrackingElsewhere { uncounted_seconds }) => {
            hide_hold();
            if let Some(secs) = uncounted_seconds {
                show_notice(format!(
                    "Tracking resumed elsewhere — the {} min idle before it was not counted.",
                    secs / 60
                ));
            }
        }
    }
}

/// Settling a hold found the timer ended by Hi Day (a sleep past the
/// idle limit); the tracker wrote down why, for the reminder.
fn stopped_by_hold() {
    with_state(|s| s.running = None);
    render_timer();
}

/// A sleep ended the timer outright: "Your timer stopped at 08:50 when the
/// computer went to sleep."
fn stopped_for_sleep(at: &str) {
    stopped_by_hold();
    show_stopped_notice(format!("Your timer stopped at {} when the computer went to sleep.", stop_time(at)));
}

/// When the last sleep and wake signals arrived, to drop repeats.
static LAST_SLEEP_MS: Mutex<Option<i64>> = Mutex::new(None);
static LAST_WAKE_MS: Mutex<Option<i64>> = Mutex::new(None);

/// A sleep that paused the timer (no idle policy to go by), said on waking.
static STOPPED_FOR_SLEEP_AT: Mutex<Option<String>> = Mutex::new(None);

/// Whether this signal repeats the last of its kind; notes it if not.
fn repeat_signal(last: &Mutex<Option<i64>>, at: i64) -> bool {
    let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
    if idle::is_repeat_signal(*last, at) {
        return true;
    }
    *last = Some(at);
    false
}

/// How the person answers the idle question.
enum HoldAnswer {
    Keep,
    Discard,
    /// Kept, but on another project.
    Assign(String),
}

fn resolve_hold(answer: HoldAnswer) {
    window().set_busy(true);
    window().set_idle_assign_open(false);
    window().set_idle_error("".into());
    // Projects came on after this was tracked without one: the server wants
    // one named now, so Discard carries on with what play would start.
    let onto = with_state(|s| {
        let unassigned = s.projects_on == Some(true) && s.hold.as_ref().is_some_and(|h| h.project_id.is_none());
        s.stopped_project().filter(|_| unassigned)
    });
    let resolve = move |t: &Tracker| match (&answer, &onto) {
        (HoldAnswer::Discard, Some((project_id, task_id))) => t.discard_hold_onto(project_id, task_id.as_deref()),
        (answer, _) => match answer {
        HoldAnswer::Keep => t.resolve_hold(true),
        HoldAnswer::Discard => t.resolve_hold(false),
        HoldAnswer::Assign(project_id) => t.assign_hold(project_id),
        },
    };
    with_tracker(move |t| (resolve(t), t.now_ms()), |(result, now_ms)| {
        window().set_busy(false);
        match result {
            Ok(settled) => {
                hide_hold();
                let queued = settled.queued;
                with_state(|s| s.running = running_from(settled.entry, now_ms, s.day_start_ms));
                render_timer();
                if !queued {
                    refresh_status();
                }
            }
            // The hold stays, so the idle time can still be kept or
            // discarded; said in the question, which covers the window.
            Err(err @ ApiError::Unauthorized(_)) => handle_api_error(err),
            Err(ApiError::Unreachable(_)) => {
                window().set_idle_error("Hi Day can't be reached right now. Your idle time is safe — try again in a moment.".into());
            }
            Err(err) => window().set_idle_error(err.message().into()),
        }
    });
}

/// The link ran out, or nobody answered it in time: the same to do either way.
const LINK_EXPIRED: &str = "That login link expired. Click \"Log in\" to try again.";

// --- Sign in -----------------------------------------------------------------

fn sign_in() {
    let w = window();
    w.set_busy(true);
    clear_error();
    background(
        || {
            let request = hiday_core::device::pairing_request(&core().data_dir, APP_VERSION)
                .map_err(|e| format!("Could not prepare this device: {e}"))?;
            let started = core().api().start_pairing(&request)?;
            // The same link says where the web app lives: the tray's
            // dashboard link works from here, not from the first settings.
            hiday_core::server::remember_web_app_url(&core().data_dir, &started.approval_url);
            open::that_detached(&started.approval_url)
                .map_err(|e| format!("Could not open your browser: {e}"))?;
            Ok::<_, String>(started.code)
        },
        |result| {
            window().set_busy(false);
            match result {
                Ok(code) => {
                    refresh_tray();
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
            match core().api().poll_pairing(&code) {
                PairingPoll::Pending => continue,
                PairingPoll::Approved(device) => {
                    let session = Session::from(device);
                    if let Err(e) = core().store.save(&session) {
                        eprintln!("could not save the session: {e}");
                    }
                    warm_queue_key();
                    let _ = slint::invoke_from_event_loop(move || show_main(session));
                    return;
                }
                PairingPoll::Expired => {
                    let _ = slint::invoke_from_event_loop(|| show_login(LINK_EXPIRED));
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
        let _ = slint::invoke_from_event_loop(|| show_login(LINK_EXPIRED));
    });
}

fn cancel_pairing() {
    if let Some(cancelled) = with_state(|s| s.pairing_cancelled.take()) {
        cancelled.store(true, Ordering::Relaxed);
    }
    show_login("");
}

// --- Timer -------------------------------------------------------------------

/// Who asked: the play button and the tray confirm with a notification,
/// as the window may not be on screen; the automatic start shows a card.
#[derive(Clone, Copy, PartialEq)]
enum Origin {
    Button,
    Tray,
    Row,
    Auto,
}

/// What a click asks of the timer.
enum TimerAction {
    Stop,
    Start { project_id: Option<String>, task_id: Option<String> },
    /// Another project or task while one runs: one request ends it and
    /// starts this.
    Switch { project_id: Option<String>, task_id: Option<String> },
}

/// The play button (and the tray's): stop what runs, or start the project
/// last tracked — the first one when there's none.
fn toggle_timer(origin: Origin) {
    if tracker().is_none() {
        // Nothing to start before signing in: bring the window up instead.
        return show_window();
    }
    match with_state(|s| s.running.as_ref().map(|r| (r.is_paused(), r.entry.project_id.clone(), r.entry.task_id.clone()))) {
        // "Resume timer": paused by an older agent. Ends that entry and
        // carries its work on in a new one.
        Some((true, project_id, task_id)) => return run_timer_action(TimerAction::Switch { project_id, task_id }, origin),
        Some(_) => return run_timer_action(TimerAction::Stop, origin),
        None => {}
    }
    if with_state(|s| s.projects_on.is_none()) {
        // Pressed before the first answer. With or without a Project isn't
        // known, and guessing wrong is refused: ask, then start.
        with_state(|s| s.start_when_known = Some(origin));
        return refresh_status();
    }
    if !window().get_projects_enabled() {
        return run_timer_action(TimerAction::Start { project_id: None, task_id: None }, origin);
    }
    let target = with_state(|s| s.stopped_project());
    // A task picked while stopped is what play starts on, for its project.
    let pending = with_state(|s| s.pending_task.take());
    let target = target.map(|(project_id, task_id)| match pending {
        Some((p, task)) if p == project_id => (project_id, task),
        _ => (project_id, task_id),
    });
    match target {
        Some((project_id, task_id)) => run_timer_action(TimerAction::Start { project_id: Some(project_id), task_id }, origin),
        None if origin == Origin::Auto => notify("Your timer did not start automatically. No projects are available to track time against."),
        None => {
            show_window();
            show_error("No projects are available to track time against.");
        }
    }
}

/// A project row: the running one stops (its row shows a pause), another
/// switches to it, and with nothing running it starts.
fn select_project(project_id: String, origin: Origin) {
    let running = with_state(|s| s.running.as_ref().map(|r| r.entry.project_id.clone().unwrap_or_default()));
    // A row starts with no task, as in the Electron agent; the task line
    // under the clock puts it on one.
    with_state(|s| s.pending_task = None);
    let action = match running {
        Some(current) if current == project_id => TimerAction::Stop,
        Some(_) => TimerAction::Switch { project_id: Some(project_id), task_id: None },
        None => TimerAction::Start { project_id: Some(project_id), task_id: None },
    };
    run_timer_action(action, origin);
}

fn run_timer_action(action: TimerAction, origin: Origin) {
    let is_stop = matches!(action, TimerAction::Stop);
    if std::env::var_os("HIDAY_DEBUG_TIMER").is_some() {
        let kind = match &action {
            TimerAction::Stop => "stop".to_owned(),
            TimerAction::Start { project_id, .. } => format!("start {project_id:?}"),
            TimerAction::Switch { project_id, task_id } => format!("switch {project_id:?} {task_id:?}"),
        };
        let from = match origin {
            Origin::Button => "",
            Origin::Tray => " (tray)",
            Origin::Row => " (row)",
            Origin::Auto => " (automatic)",
        };
        eprintln!("{} timer action: {kind}{from}", unix_now());
    }
    if let (false, Some(blocked)) = (is_stop, with_state(|s| s.blocked)) {
        if origin == Origin::Auto {
            notify(&format!("Your timer did not start automatically. {blocked}"));
        } else {
            // The window's banner already says why; this is for someone
            // pressing play in the tray.
            set_mode_centred("full");
            get_attention("Hi Day couldn't do that", blocked);
        }
        return;
    }
    // Starting by hand answers a waiting idle question: the stretch goes uncounted.
    let had_hold = with_state(|s| s.hold.is_some());
    // What a refused start was for, should a timer turn out to run elsewhere.
    let wanted = match &action {
        TimerAction::Start { project_id, task_id } => Some((project_id.clone(), task_id.clone())),
        _ => None,
    };
    let w = window();
    w.set_busy(true);
    with_tracker(
        move |t| {
            let result = match &action {
                TimerAction::Stop => t.stop(),
                TimerAction::Start { project_id, task_id } => t.start(project_id.as_deref(), task_id.as_deref(), None),
                TimerAction::Switch { project_id, task_id } => t.switch_to(project_id.as_deref(), task_id.as_deref()),
            };
            (result, t.now_ms(), t.queued(), t.last_project())
        },
        move |(result, now_ms, queued, last)| {
            let w = window();
            w.set_busy(false);
            match result {
                Ok(settled) => {
                    let started = settled.entry.ended_at.is_none();
                    let was_queued = settled.queued;
                    let name = with_state(|s| {
                        s.untracked_since_ms = Some(chrono_now_ms());
                        // The entry that just ended is finished time now: on
                        // the day's totals until the server's own arrive.
                        if let (Some(ended), Some(totals)) = (s.running.take(), s.totals.as_mut()) {
                            let secs = ended.elapsed().as_secs();
                            totals.worked_seconds += secs;
                            match totals.projects.iter_mut().find(|p| p.project_id == ended.entry.project_id) {
                                Some(p) => p.seconds += secs,
                                None => totals.projects.push(hiday_core::api::ProjectSeconds { project_id: ended.entry.project_id.clone(), seconds: secs }),
                            }
                        }
                        s.running = if started { running_from(settled.entry.clone(), now_ms, s.day_start_ms) } else { None };
                        s.last_project = last;
                        settled.entry.project_id.as_deref().and_then(|id| s.projects.iter().find(|p| p.id == id)).map(|p| p.name.clone())
                    });
                    if had_hold && started {
                        start_answers_hold(&settled.entry.started_at);
                    }
                    clear_error();
                    w.set_offline(was_queued || (w.get_offline() && queued > 0));
                    w.set_queued(queued as i32);
                    render_projects();
                    render_timer();
                    refresh_tray();
                    match origin {
                        Origin::Button | Origin::Tray => notify(&match (started, &name) {
                            (true, Some(name)) => format!("Started timer for {name}"),
                            (true, None) => "Started timer".to_owned(),
                            (false, Some(name)) => format!("Stopped timer for {name}"),
                            (false, None) => "Stopped timer".to_owned(),
                        }),
                        // A question already on screen keeps it, and the
                        // notification says this instead: never silent.
                        Origin::Auto if started && a_dialog_is_open() => {
                            notify(&name.as_ref().map_or_else(|| "Started timer".to_owned(), |name| format!("Started timer for {name}")));
                        }
                        Origin::Auto if started => {
                            // The small views have no room for the card.
                            set_mode_centred("full");
                            w.set_auto_started(
                                match &name {
                                    Some(name) => format!("You're now tracking time to {name}."),
                                    None => "You're now tracking time.".to_owned(),
                                }
                                .into(),
                            );
                        }
                        _ => {}
                    }
                    if !was_queued {
                        refresh_status();
                    }
                }
                // Nobody clicked anything: the refusal goes to the
                // notification shelf rather than a line nobody is watching.
                Err(err) if origin == Origin::Auto && !matches!(err, ApiError::Unauthorized(_)) => {
                    notify(&format!("Your timer did not start automatically. {}", err.message()));
                }
                Err(err @ ApiError::Unauthorized(_)) => handle_api_error(err),
                // It ended somewhere else first: nothing went wrong, so show
                // how things stand rather than an error.
                Err(err) if is_stop && err.nothing_running() => {
                    clear_error();
                    refresh_status();
                }
                Err(ApiError::Http { status: 403, message, .. }) if !is_stop => show_start_refused(&message),
                Err(err) => {
                    clear_error();
                    show_tracking_error(err.message().to_owned());
                    // The server has one open that this window doesn't know
                    // of: offer to end it and start this in one go.
                    if let (Some(wanted), ApiError::Http { already_running: true, .. }) = (wanted, &err) {
                        with_state(|s| s.switch_offer = Some(wanted));
                        w.set_switch_offer(true);
                    }
                }
            }
        },
    );
}

/// "Stop the other timer and start this one": one request that does both.
fn take_switch_offer() {
    let Some((project_id, task_id)) = with_state(|s| s.switch_offer.take()) else { return };
    window().set_switch_offer(false);
    run_timer_action(TimerAction::Switch { project_id, task_id }, Origin::Row);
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

/// macOS: the permissions capture is missing, as Electron's banners — Screen
/// Recording (window titles, screenshots), and Accessibility, for the
/// keystroke and click counts of everyone whose activity is recorded, or for
/// Firefox's address bar alone. Checked every 15 s and on every settings
/// change; neither check ever prompts.
#[cfg(target_os = "macos")]
fn refresh_mac_permissions() {
    use hiday_core::capture::AppUrlTracking;
    use hiday_core::mac;
    let settings = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|a| a.settings());
    let mut cards = Vec::new();
    if let Some(s) = settings.filter(|_| tracker().is_some()) {
        let titles = s.tracks_apps() && s.window_tracking_enabled;
        if (titles || s.screenshots_enabled) && !mac::screen_recording_granted() {
            cards.push(PermissionItem {
                id: "screenRecording".into(),
                title: if titles { "Window title tracking is off — needs Screen Recording access." } else { "Screenshots are off — needs Screen Recording access." }.into(),
                body: "Allow Hi Day under System Settings → Privacy & Security → Screen Recording, then quit and reopen Hi Day.".into(),
            });
        }
        let (counts, sites) = (s.activity_tracking_enabled, s.app_url_tracking == AppUrlTracking::AppsUrls);
        if (counts || sites) && !mac::accessibility_trusted() {
            if counts {
                cards.push(PermissionItem {
                    id: "accessibility".into(),
                    title: "Let Hi Day count keystrokes and clicks".into(),
                    body: "Keystroke, click and mouse-movement counts show as \"not available\" until you allow Hi Day in System Settings → Privacy & Security → Accessibility. Your activity % is recorded either way.".into(),
                });
            } else if mac::app_installed("org.mozilla.firefox") {
                cards.push(PermissionItem {
                    id: "accessibility".into(),
                    title: "Let Hi Day read Firefox's address bar".into(),
                    body: "Firefox will still show up in your activity, but without the specific page — just \"Firefox\" — until you allow this in System Settings → Privacy & Security → Accessibility.".into(),
                });
            }
        }
    }
    // Only a change: replaced under the pointer, a button would lose its click.
    let ids: Vec<String> = cards.iter().map(|c| c.title.to_string()).collect();
    if with_state(|s| std::mem::replace(&mut s.mac_permissions, ids.clone()) != ids) {
        window().set_permissions(ModelRc::new(VecModel::from(cards)));
    }
}

/// "Grant Access": the system's own dialog, which also puts Hi Day in the
/// list to switch on (Screen Recording's comes only the first time — after
/// that macOS sends people to System Settings), then a check every 2.5 s for
/// 30 s, as Electron's banner does.
#[cfg(target_os = "macos")]
fn grant_mac_permission(id: SharedString) {
    if id == "accessibility" {
        hiday_core::mac::request_accessibility();
    } else if !hiday_core::mac::request_screen_recording() {
        open_mac_privacy_settings(id);
    }
    let ticks = std::rc::Rc::new(std::cell::Cell::new(0));
    let timer = std::rc::Rc::new(slint::Timer::default());
    let keep = timer.clone();
    timer.start(slint::TimerMode::Repeated, Duration::from_millis(2500), move || {
        refresh_mac_permissions();
        ticks.set(ticks.get() + 1);
        if ticks.get() >= 12 {
            keep.stop();
        }
    });
    std::mem::forget(timer);
}

#[cfg(target_os = "macos")]
fn open_mac_privacy_settings(id: SharedString) {
    if let Err(e) = open::that_detached(hiday_core::mac::privacy_settings_url(&id)) {
        show_error(format!("Could not open System Settings: {e}"));
    }
}

/// The one place GNOME's screenshot dialog is ever shown from: a click.
fn allow_screenshots() {
    window().set_busy(true);
    background(
        || {
            // Out of the agent first: the picker can stay open a minute, and
            // sleep, quit and sign-out all take the agent's lock.
            #[cfg(target_os = "linux")]
            {
                let granter = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|a| a.screenshot_granter());
                return granter.map(|g| g.grant());
            }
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
                // Before the session is revoked, while uploads still work;
                // whatever didn't make it is deleted with the session.
                if let Some(agent) = agent {
                    agent.stop_and_flush();
                    agent.discard_captures();
                }
                t.sign_out();
                core().store.clear();
            },
            |_| show_login(""),
        ),
        None => show_login(""),
    }
}

/// Who is quitting: the person (or an update restart), or the session
/// ending under the app (SIGTERM at logout or shutdown), which has no time
/// to wait on anyone.
#[derive(Clone, Copy, PartialEq)]
enum QuitKind {
    Person,
    /// SIGTERM at logout. Windows says so as a power event instead.
    #[cfg_attr(not(unix), allow(dead_code))]
    SessionEnding,
}

/// Quit pauses the timer first, written to disk before the network, like
/// the Electron agent: a timer must not run on after the app is gone.
fn quit() {
    quit_for(QuitKind::Person);
}

fn quit_for(kind: QuitKind) {
    hiday_core::crash::set_quitting();
    let at = hiday_core::tracker::local_now_ms();
    let Some(t) = tracker() else {
        let _ = slint::quit_event_loop();
        return;
    };
    if with_state(|s| std::mem::replace(&mut s.quitting, true)) {
        return;
    }
    // Up the moment Quit is pressed: pausing is a network call, and a
    // window sitting there unexplained reads as a hang.
    let closed = Arc::new(AtomicBool::new(false));
    with_state(|s| s.drain_closed = Some(closed.clone()));
    show_drain(0, 0);
    show_window();
    let shown_at = Instant::now();
    let limit = hiday_core::dev_env("HIDAY_QUIT_DRAIN_LIMIT_MS").and_then(|v| v.parse().ok()).map_or(QUIT_DRAIN_LIMIT, Duration::from_millis);
    let deadline = shown_at + limit;
    background(
        move || {
            // Capture stops first: nothing new is queued while it drains.
            stop_capture();
            let restarting = matches!(kind, QuitKind::Person) && RESTART_AFTER_QUIT.load(Ordering::SeqCst);
            if matches!(kind, QuitKind::SessionEnding) {
                t.note_shutdown();
            }
            // An update restart keeps the entry open: the new version's
            // crash recovery carries it on after the short gap.
            let kept_open = restarting && t.prepare_update_restart();
            if hiday_core::dev_env("HIDAY_DEBUG_PANIC_IN_QUIT").is_some() {
                panic!("HIDAY_DEBUG_PANIC_IN_QUIT");
            }
            hiday_core::timer_log::write(
                "quit",
                serde_json::json!({
                    "reason": match kind { QuitKind::SessionEnding => "shutdown", QuitKind::Person if restarting => "update", QuitKind::Person => "person" },
                    "keptOpen": kept_open,
                }),
            );
            let reason = match kind {
                QuitKind::SessionEnding => StopReason::Shutdown,
                QuitKind::Person if restarting => StopReason::AppUpdate,
                QuitKind::Person => StopReason::AppQuit,
            };
            if !kept_open {
                if let Err(e) = t.pause_durably(at, reason) {
                    eprintln!("pause on quit failed: {}", e.message());
                }
            }
            let unsent = |t: &Tracker| t.queued() + agent_unsent();
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.close_activity();
            }
            // Uploads what's waiting, showing the count fall, until it's all
            // gone, the person closes it, or the time's up. Checked between
            // rounds, never mid-send: a send cut off by the exit would land
            // without leaving the queue and go again at the next launch.
            let debug = std::env::var_os("HIDAY_DEBUG_TIMER").is_some();
            if debug {
                eprintln!("{} quit: paused, {:?} in", unix_now(), shown_at.elapsed());
            }
            loop {
                let remaining = unsent(&t);
                if debug {
                    eprintln!("{} quit: {remaining} unsent, {:?} in", unix_now(), shown_at.elapsed());
                }
                let left = deadline.saturating_duration_since(Instant::now()).as_secs_f64().ceil() as u64;
                let _ = slint::invoke_from_event_loop(move || show_drain(remaining, left));
                if remaining == 0 || closed.load(Ordering::SeqCst) || Instant::now() >= deadline {
                    break;
                }
                t.flush_pending();
                // Out of the agent first: the uploads take a while.
                let flush = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|a| a.flusher(deadline));
                if let Some(flush) = flush {
                    flush();
                }
                if unsent(&t) > 0 {
                    std::thread::sleep(Duration::from_millis(250));
                }
            }
            // Time is up with records still here. They're safe on disk and
            // go up at the next launch, which the person has to know to
            // make happen: say so and wait for Close (bounded, so a quit
            // nobody watches still ends). Not when the session is ending.
            let left = unsent(&t);
            if left > 0 && kind == QuitKind::Person && !closed.load(Ordering::SeqCst) {
                let _ = slint::invoke_from_event_loop(move || show_drain_left(left));
                let until = Instant::now() + QUIT_LEFT_NOTICE_MAX;
                while !closed.load(Ordering::SeqCst) && Instant::now() < until {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            // Never a flicker: long enough to read what it was.
            let shown = shown_at.elapsed();
            if shown < QUIT_PROGRESS_MIN_VISIBLE {
                std::thread::sleep(QUIT_PROGRESS_MIN_VISIBLE - shown);
            }
        },
        |_| {
            if std::env::var_os("HIDAY_DEBUG_TIMER").is_some() {
                eprintln!("{} quit: closing the event loop", unix_now());
            }
            let _ = slint::quit_event_loop();
        },
    );
}

/// How long quitting waits for uploads (Electron's QUIT_DRAIN_LIMIT_MS);
/// what's left goes up at the next launch.
const QUIT_DRAIN_LIMIT: Duration = Duration::from_secs(5);
const QUIT_PROGRESS_MIN_VISIBLE: Duration = Duration::from_millis(450);
/// How long "Saved for next time" waits for Close (Electron's QUIT_LEFT_NOTICE_MAX_MS).
const QUIT_LEFT_NOTICE_MAX: Duration = Duration::from_secs(30);

/// "Uploading data — Remaining records: N, Closing in N…", or while there's
/// nothing to upload, "Closing Hi Day — Saving your tracked time".
fn show_drain(remaining: usize, seconds_left: u64) {
    let w = window();
    w.set_drain_remaining(remaining as i32);
    w.set_drain_seconds_left(seconds_left as i32);
    w.set_drain_left(false);
    w.set_draining(true);
}

/// "Saved for next time": what couldn't be sent waits for the next launch.
fn show_drain_left(remaining: usize) {
    let w = window();
    w.set_drain_remaining(remaining as i32);
    w.set_drain_left(true);
    w.set_draining(true);
}

// --- Server (self-hosted) ----------------------------------------------------

/// The login screen's server section. Opened on its own where this install
/// points somewhere custom, so whoever changed it can see where.
fn render_server(open_if_custom: bool) {
    let state = hiday_core::server::state(&core().data_dir);
    let w = window();
    w.set_server_url(state.url.clone().into());
    w.set_server_is_default(state.is_default);
    w.set_server_can_edit(state.can_edit);
    w.set_server_summary(
        if state.is_default {
            "Self-hosted? Change server".to_owned()
        } else {
            format!("Server: {}", hiday_core::server::host_of(&state.url))
        }
        .into(),
    );
    w.set_server_note(if state.can_edit { "" } else { "Set by DESKTOP_API_URL in this environment, so it cannot be changed here." }.into());
    if open_if_custom && !state.is_default {
        w.set_server_open(true);
    }
}

fn save_server(value: String) {
    let w = window();
    w.set_server_error("".into());
    w.set_server_note("Checking that server…".into());
    w.set_server_busy(true);
    let data_dir = core().data_dir.clone();
    background(
        move || hiday_core::server::save(&data_dir, &value),
        |result| {
            let w = window();
            w.set_server_busy(false);
            match result {
                Ok(_) => {
                    // Any sign-in under way was with the old server.
                    cancel_pairing();
                    render_server(false);
                    window().set_server_note("Saved. You can log in now.".into());
                }
                Err(message) => {
                    w.set_server_note("".into());
                    w.set_server_error(message.into());
                }
            }
        },
    );
}

fn reset_server() {
    window().set_server_error("".into());
    hiday_core::server::reset(&core().data_dir);
    cancel_pairing();
    render_server(false);
}

/// The keyring lookup can block on D-Bus: done off the UI thread.
/// Asks the keyring for the offline queue's key here, off the UI thread,
/// once a session is loaded or saved: after the session's own keyring read,
/// so the two don't race at an unlock prompt, and the answer is ready before
/// the timer first reads its queue. Only when someone is signed in.
fn warm_queue_key() {
    if let Some(sealer) = hiday_core::sealer::installed() {
        sealer.available();
    }
}

fn continue_to_session() {
    window().set_view("loading".into());
    background(
        || core().store.load().inspect(|_| warm_queue_key()),
        |session| match session {
            Some(session) => show_main(session),
            None => show_login(""),
        },
    );
}

/// Someone using the machine (input within this) is notified rather than
/// having a window pushed in front of what they're doing.
const SURFACE_ACTIVE_SECONDS: u64 = 60;

/// Whether something already asks for an answer (Electron's
/// `aDialogIsOpen`), the reminder aside: a reminder replaces its own.
/// Each covers the window, so a second buries the question and takes the
/// clicks meant for it.
fn a_dialog_is_open() -> bool {
    let w = window();
    w.get_idle_prompt()
        || w.get_task_panel()
        || w.get_auto_started() != ""
        || w.get_stopped_message() != ""
        || w.get_sign_out_warning() != ""
        || w.get_draining()
        || w.get_recovery_message() != ""
        || w.get_close_prompt()
        || w.get_backlog_dialog() != ""
        || w.get_ask_title() != ""
}

/// The one place that knows how to get someone's attention (Electron's
/// `getAttention`), so nothing takes over the screen while they work:
/// nothing if they're already looking at Hi Day; otherwise a notification,
/// first and always (on Wayland a background app can't raise itself); and
/// the window brought forward too only if there's been no input for a
/// minute. What it's about must already be in the window.
fn get_attention(title: &str, body: &str) {
    attend(title, body, false);
}

/// As `get_attention`, for a caller with nothing of its own in the window:
/// raised, the window says why in a banner, so it never just appears
/// (Electron's `announceInWindow`).
fn get_attention_announcing(title: &str, body: &str) {
    attend(title, body, true);
}

fn attend(title: &str, body: &str, announce: bool) {
    let w = window();
    let in_front = w.window().is_visible() && !with_state(|s| s.minimised) && window_has_focus();
    if in_front {
        return;
    }
    let (title, body) = (title.to_owned(), body.to_owned());
    background(hiday_core::os::idle_seconds, move |idle| {
        notify_on(Shelf::Surface, &title, &body);
        if !idle.is_some_and(|s| s < SURFACE_ACTIVE_SECONDS) {
            show_window();
            if announce {
                window().set_surface_message(body.into());
            }
            request_attention();
        }
    });
}

/// Electron's `raiseWindowInsistently`, for an alert-style reminder: up
/// and asking for attention, and once it's been looked at — after a dwell,
/// since raising it fires a focus of its own — the not-tracking
/// notification is withdrawn.
fn raise_insistently() {
    show_window();
    request_attention();
    with_state(|s| s.tracking_alert_raised = Some(Instant::now()));
}

/// The OS's own sign that Hi Day wants looking at, for a window that came
/// forward without getting focus: the urgency hint on X11, a flashing
/// taskbar entry on Windows, the Dock on macOS. Asked once the raise has
/// had time to land (focus arrives asynchronously), and cleared when the
/// window is focused (`on_window_event`).
fn request_attention() {
    use slint::winit_030::{winit::window::UserAttentionType, WinitWindowAccessor};
    slint::Timer::single_shot(ATTENTION_AFTER, || {
        window().window().with_winit_window(|w| {
            // A Wayland window (not the session: an X11 window under
            // XWayland gets the hint): winit asks through xdg-activation,
            // which GNOME shows as a second "Hi Day is ready" notification
            // beside ours.
            #[cfg(target_os = "linux")]
            if wayland::is_wayland_window(w) {
                return;
            }
            if !w.has_focus() {
                // Windows: flash until it's focused, not a few times.
                let kind = if cfg!(windows) { UserAttentionType::Critical } else { UserAttentionType::Informational };
                w.request_user_attention(Some(kind));
            }
        });
    });
}

/// How long the raise gets before attention is asked for instead.
const ATTENTION_AFTER: Duration = Duration::from_millis(600);
/// Electron's `TRACKING_ALERT_DWELL_MS`.
const TRACKING_ALERT_DWELL: Duration = Duration::from_secs(5);

/// The window was focused: whatever attention was asked for is answered,
/// and a reminder that raised it has been read.
fn window_focused() {
    use slint::winit_030::WinitWindowAccessor;
    window().window().with_winit_window(|w| w.request_user_attention(None));
    let read = with_state(|s| match s.tracking_alert_raised {
        Some(at) if at.elapsed() >= TRACKING_ALERT_DWELL => s.tracking_alert_raised.take().is_some(),
        _ => false,
    });
    if read {
        withdraw(Shelf::Tracking);
    }
    raise_backlog();
}

/// Electron's `dismissTrackingAlert`: what the reminder put on the shelf
/// (and in the taskbar) comes back off it.
fn dismiss_tracking_alert() {
    use slint::winit_030::WinitWindowAccessor;
    with_state(|s| s.tracking_alert_raised = None);
    window().window().with_winit_window(|w| w.request_user_attention(None));
    withdraw(Shelf::Tracking);
}

fn window_has_focus() -> bool {
    use slint::winit_030::WinitWindowAccessor;
    window().window().with_winit_window(|w| w.has_focus()).unwrap_or(false)
}

/// "Screenshot capture has been enabled by your admin": its grant card is
/// in the window, with a line saying why the window is there at all.
fn surface_screenshots_enabled() {
    get_attention_announcing("Screenshot capture enabled", "Screenshot capture has been enabled by your admin.");
}

/// Brings the window back from the tray, or from minimised — in full:
/// whatever asks for attention needs more room than the small views have.
fn show_window() {
    show_window_with(None);
}

/// As `show_window`, for something the person did that came with an XDG
/// activation token (a notification, tray or launcher click): on Wayland
/// the token is the only way the window comes forward. Used once.
fn show_window_with(activation_token: Option<String>) {
    set_mode_centred("full");
    let w = window();
    let was_hidden = !w.window().is_visible() || with_state(|s| s.minimised);
    // winit's un-minimise is a no-op on Wayland (the protocol has no such
    // request), so a window minimised from the title bar comes back by
    // being hidden and shown: a fresh map is never minimised.
    if with_state(|s| std::mem::take(&mut s.minimised)) {
        let _ = w.hide();
    }
    let _ = w.show();
    w.window().set_minimized(false);
    raise_soon(activation_token, 10);
    if was_hidden {
        show_tracking_badge(true);
    }
}

/// Opening Hi Day again, from the tray or a second launch. Closing only
/// hides the window, so nothing reruns: a window that was hidden reads
/// the day afresh, settling a waiting idle hold first (a wake the OS
/// never reported leaves its question on disk, and this is what they do
/// next) — Electron's `window:reopened`.
fn reopen_window(activation_token: Option<String>) {
    let was_hidden = !window().window().is_visible() || with_state(|s| s.minimised);
    eprintln!("window: reopened{}", if was_hidden { " from hidden: reading the day afresh" } else { "" });
    show_window_with(activation_token);
    if !was_hidden || tracker().is_none() || with_state(|s| s.quitting) {
        return;
    }
    // A question already on screen is answered there, not settled again.
    if with_state(|s| s.hold.is_some()) {
        refresh_status();
    } else {
        settle_hold();
    }
}

/// `show()` alone leaves the window restored but behind everything when
/// another app has the foreground. Electron's `forceToFront`: an
/// always-on-top pass, which is what actually raises it where a focus
/// request is refused, then the focus request. After a moment, because
/// winit drops a focus request for a window still being mapped, and a
/// hidden window has no native window until it is. On Wayland neither
/// does anything (winit's focus request is empty there): the window comes
/// forward only with an activation token from something the person did,
/// handed to the compositor (`wayland::activate`). Without one — a prompt
/// nobody clicked — it stays where it is, and the notification is the way
/// back.
fn raise_soon(activation_token: Option<String>, tries: u32) {
    use slint::winit_030::{winit::window::WindowLevel, WinitWindowAccessor};
    slint::Timer::single_shot(RAISE_AFTER, move || {
        // Only ever full here (`show_window`), so never a pinned bar whose
        // pin the pass would undo.
        let raised = window().window().with_winit_window(|w| {
            #[cfg(target_os = "linux")]
            if wayland::is_wayland_window(w) {
                match activation_token.as_deref().map(|token| wayland::activate(w, token)) {
                    Some(Ok(())) => eprintln!("window: asked to come forward with the click's activation token"),
                    Some(Err(e)) => eprintln!("window: activation failed: {e}"),
                    None => {}
                }
                return;
            }
            let _ = &activation_token;
            w.set_window_level(WindowLevel::AlwaysOnTop);
            w.set_window_level(WindowLevel::Normal);
            w.focus_window();
        });
        match (raised, tries) {
            (Some(()), _) => {}
            (None, 0) => eprintln!("window: not raised, it has no native window yet"),
            (None, _) => raise_soon(activation_token, tries - 1),
        }
    });
}

/// Long enough for the map to land (the X11 map round trip is a few ms).
const RAISE_AFTER: Duration = Duration::from_millis(150);

/// Closing the window: with no tray, quitting; otherwise the remembered
/// choice, or the prompt asking for one.
fn close_requested(has_tray: bool) -> slint::CloseRequestResponse {
    use hiday_core::prefs::CloseAction;
    use slint::CloseRequestResponse::{HideWindow, KeepWindowShown};
    if !has_tray {
        quit();
        return KeepWindowShown; // the quitting dialog stays up
    }
    if with_state(|s| s.quitting) {
        return KeepWindowShown;
    }
    match hiday_core::prefs::close_action(&core().data_dir) {
        Some(CloseAction::Minimize) => HideWindow,
        Some(CloseAction::Quit) => {
            quit();
            KeepWindowShown
        }
        None => {
            set_mode_centred("full");
            window().set_close_prompt(true);
            KeepWindowShown
        }
    }
}

/// Switches between the full window and the compact bar or square; the
/// window's frame and pinning follow (see app.slint).
fn set_mode(mode: &str) {
    change_mode(mode, false);
}

/// For a prompt: growing from the corner the bar was in runs off screen.
fn set_mode_centred(mode: &str) {
    change_mode(mode, true);
}

fn change_mode(mode: &str, centre: bool) {
    let w = window();
    if w.get_mode() == mode {
        return;
    }
    if w.get_mode() != "full" && mode == "full" {
        let at = window_area().map(|a| (a.x, a.y));
        with_state(|s| s.small_view_at = at.or(s.small_view_at));
    }
    w.set_mode(mode.into());
    let size = match mode {
        "compact" => slint::LogicalSize::new(360.0, 72.0),
        "mini" => slint::LogicalSize::new(68.0, 68.0),
        _ => slint::LogicalSize::new(360.0, 600.0),
    };
    w.window().set_size(size);
    // Again once the old view's layout is gone: leaving the full window,
    // its minimum height otherwise holds the bar taller than it should be.
    let small = mode != "full";
    slint::Timer::single_shot(Duration::from_millis(50), move || {
        window().window().set_size(size);
        place_window(size, small, centre);
    });
}

/// The window's outer frame. `None` where that can't be known: on Wayland a
/// window isn't told where it is, and can't say where to go either.
fn window_area() -> Option<placement::Area> {
    use slint::winit_030::WinitWindowAccessor;
    window().window().with_winit_window(|w| {
        let (at, size) = (w.outer_position().ok()?, w.outer_size());
        Some(placement::Area { x: at.x, y: at.y, width: size.width as i32, height: size.height as i32 })
    })?
}

/// Puts a window just resized where it belongs (see `placement`).
fn place_window(size: slint::LogicalSize, small: bool, centre: bool) {
    use slint::winit_030::{winit::dpi::PhysicalPosition, WinitWindowAccessor};
    let Some(now) = window_area() else { return };
    let remembered = with_state(|s| s.small_view_at).filter(|_| small);
    window().window().with_winit_window(|w| {
        let displays: Vec<placement::Area> = w
            .available_monitors()
            .map(|m| {
                let (at, size) = (m.position(), m.size());
                // winit gives the whole display, not what's free: on Windows
                // the taskbar is asked about (Electron's workArea), else a full
                // window grown from a bar near the bottom ends up under it.
                #[cfg(windows)]
                if let Some((x, y, width, height)) = hiday_core::win::work_area(at.x, at.y, size.width as i32, size.height as i32) {
                    return placement::Area { x, y, width, height };
                }
                // The menu bar.
                let top = if cfg!(target_os = "macos") { (30.0 * m.scale_factor()) as i32 } else { 0 };
                placement::Area { x: at.x, y: at.y + top, width: size.width as i32, height: size.height as i32 - top }
            })
            .collect();
        let scale = w.scale_factor() as f32;
        let size = ((size.width * scale).round() as i32, (size.height * scale).round() as i32);
        let from = remembered.unwrap_or((now.x, now.y));
        let Some(display) = placement::display_of(placement::Area { x: from.0, y: from.1, width: size.0, height: size.1 }, &displays) else { return };
        let to = if centre && !small { placement::centred(size, display) } else { placement::clamp(from, size, display) };
        if to != (now.x, now.y) {
            w.set_outer_position(PhysicalPosition::new(to.0, to.1));
        }
    });
}

/// Electron's window icon, for the taskbar and the window switcher.
fn window_icon() -> slint::Image {
    let decoded = image::load_from_memory_with_format(include_bytes!("../assets/icon.png"), image::ImageFormat::Png);
    let Ok(decoded) = decoded else { return slint::Image::default() };
    let rgba = decoded.resize_exact(256, 256, image::imageops::FilterType::Lanczos3).to_rgba8();
    let buffer = slint::SharedPixelBuffer::<slint::Rgba8Pixel>::clone_from_slice(rgba.as_raw(), rgba.width(), rgba.height());
    slint::Image::from_rgba8(buffer)
}

fn show_about() {
    let about = with_state(|s| s.about.as_ref().map(|a| a.clone_strong()));
    let about = match about {
        Some(about) => about,
        None => {
            let Ok(about) = AboutWindow::new() else { return };
            about.set_version(APP_VERSION.into());
            about.set_window_icon(window_icon());
            with_state(|s| s.about = Some(about.clone_strong()));
            about
        }
    };
    let _ = about.show();
}

/// Electron's three notifications. Each replaces its own last one instead
/// of stacking — two of a kind say the same thing — and the reminder's can
/// be withdrawn once read.
#[derive(Clone, Copy)]
enum Shelf {
    /// Whatever asked for attention (`surfaceNotification`).
    Surface,
    /// The not-tracking reminder (`trackingNotification`).
    Tracking,
    /// The timer's own start/stop line (`timerNotification`).
    Timer,
}

/// The desktop's id for each shelf's last notification. Held across the
/// close-show-store, so two quick ones, or a withdrawal mid-show, can't
/// leave one behind. (macOS and Windows replace by name.)
#[cfg(target_os = "linux")]
static SHELF_IDS: Mutex<[Option<u32>; 3]> = Mutex::new([None; 3]);

#[cfg(any(target_os = "macos", windows))]
impl Shelf {
    fn id(self) -> &'static str {
        match self {
            Shelf::Surface => "hiday-attention",
            Shelf::Tracking => "hiday-not-tracking",
            Shelf::Timer => "hiday-timer",
        }
    }
}

fn notify(body: &str) {
    notify_on(Shelf::Timer, "Hi Day", body);
}

fn notify_on(shelf: Shelf, title: &str, body: &str) {
    let (title, body) = (title.to_owned(), body.to_owned());
    // D-Bus round trip: keep it off the UI thread.
    std::thread::spawn(move || {
        #[cfg(target_os = "macos")]
        {
            mac_notify::show(shelf.id(), &title, &body);
        }
        // Tagged by shelf, so the next of a kind replaces it and the
        // reminder's can be taken back. The toast itself is what's clicked.
        #[cfg(windows)]
        if let Err(e) = win_shell::show_toast(shelf.id(), &title, &body, || {
            let _ = slint::invoke_from_event_loop(|| reopen_window(None));
        }) {
            eprintln!("notification: {e}");
        }
        #[cfg(target_os = "linux")]
        {
            let mut ids = SHELF_IDS.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(id) = ids[shelf as usize].take() {
                hiday_core::notifications::close(id);
            }
            // Clicking it opens the window: for someone busy elsewhere the
            // notification is all they get, and "open it to answer" has to
            // lead somewhere. The click's token is what raises a Wayland one.
            ids[shelf as usize] = hiday_core::notifications::show("hiday", &title, &body, "Open Hi Day", |token| {
                let _ = slint::invoke_from_event_loop(move || reopen_window(token));
            });
        }
    });
}

/// Takes a shelf's notification back off the desktop's list.
fn withdraw(shelf: Shelf) {
    #[cfg(target_os = "linux")]
    std::thread::spawn(move || {
        let mut ids = SHELF_IDS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(id) = ids[shelf as usize].take() {
            hiday_core::notifications::close(id);
        }
    });
    #[cfg(target_os = "macos")]
    mac_notify::withdraw(shelf.id());
    #[cfg(windows)]
    std::thread::spawn(move || win_shell::withdraw_toast(shelf.id()));
}

/// Sleep and shutdown, from logind or Windows. Runs on the watcher's thread
/// while the OS holds the machine back, so the stop is on disk before it goes.
#[cfg(any(target_os = "linux", windows, target_os = "macos"))]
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
            if repeat_signal(&LAST_SLEEP_MS, at) {
                hiday_core::timer_log::write("sleep-repeat-ignored", serde_json::json!({}));
                return;
            }
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.set_awake(false);
            }
            let outcome = t.hold_for_sleep(at);
            hiday_core::timer_log::write("sleep", serde_json::json!({ "outcome": format!("{outcome:?}") }));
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
            // Held, the entry is still running: waking decides. Paused, it
            // ended here, and waking says so.
            if let hiday_core::tracker::SleepOutcome::Paused { at } = outcome {
                *STOPPED_FOR_SLEEP_AT.lock().unwrap_or_else(|e| e.into_inner()) = Some(at);
                let _ = slint::invoke_from_event_loop(|| {
                    with_state(|s| s.running = None);
                    render_timer();
                });
            }
        }
        PowerEvent::ShuttingDown => {
            hiday_core::timer_log::write("shutdown", serde_json::json!({}));
            stop_capture();
            t.note_shutdown();
            if let Err(e) = t.pause_durably(at, StopReason::Shutdown) {
                eprintln!("pause on shutdown failed: {}", e.message());
            }
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.close_activity();
            }
        }
        PowerEvent::Woke => {
            if repeat_signal(&LAST_WAKE_MS, at) {
                hiday_core::timer_log::write("wake-repeat-ignored", serde_json::json!({}));
                return;
            }
            if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                agent.set_awake(true);
            }
            t.mark_woke();
            hiday_core::timer_log::write("wake", serde_json::json!({}));
            let paused_at = STOPPED_FOR_SLEEP_AT.lock().unwrap_or_else(|e| e.into_inner()).take();
            let _ = slint::invoke_from_event_loop(move || {
                with_state(|s| s.auto_start_check = true);
                if let Some(at) = paused_at {
                    stopped_for_sleep(&at);
                }
                // Settles the sleep, then refreshes.
                settle_hold();
            });
        }
    }
}

/// SIGTERM/SIGINT — what logging out and most shutdowns send rather than a
/// quit — take the same pause-then-exit path as Quit, or the process dies
/// with the timer running. With `HIDAY_DEBUG_POWER` set (a test hook, in a
/// build that takes overrides), SIGUSR1/SIGUSR2 stand in for logind's
/// sleep/wake.
#[cfg(unix)]
fn watch_signals() {
    use signal_hook::consts::{SIGINT, SIGTERM, SIGUSR1, SIGUSR2};
    // Faked sleeps settle the timer, so only where overrides count.
    let debug_power = hiday_core::DEV_OVERRIDES && std::env::var_os("HIDAY_DEBUG_POWER").is_some();
    let mut wanted = vec![SIGTERM, SIGINT];
    if debug_power {
        wanted.extend([SIGUSR1, SIGUSR2]);
    }
    let Ok(mut signals) = signal_hook::iterator::Signals::new(&wanted) else { return };
    std::thread::spawn(move || {
        for signal in signals.forever() {
            match signal {
                SIGUSR1 => on_power_event(hiday_core::os::PowerEvent::Sleeping),
                SIGUSR2 => on_power_event(hiday_core::os::PowerEvent::Woke),
                _ => {
                    let _ = slint::invoke_from_event_loop(|| quit_for(QuitKind::SessionEnding));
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
    // Before anything logs: Windows and macOS apps have nowhere else to write.
    hiday_core::log_to_file_if_unattended(&hiday_core::data_dir());
    #[cfg(windows)]
    hiday_core::win::register_app_id();
    // Nothing is ever dropped on the window, and registering for it fails
    // where OLE drag and drop isn't available (Wine, some locked-down
    // machines) — which winit treats as fatal.
    #[cfg(windows)]
    slint::BackendSelector::new()
        .with_winit_window_attributes_hook(|attributes| {
            use slint::winit_030::winit::platform::windows::WindowAttributesExtWindows;
            attributes.with_drag_and_drop(false)
        })
        .select()?;
    // Started by the crash handler after it gave up relaunching.
    if std::env::args().nth(1).as_deref() == Some(hiday_core::crash::CRASH_LOOP_ARG) {
        return explain_crash_loop();
    }
    // One agent per person: a second launch shows the first one's window
    // and leaves — before it sweeps launchers or touches anything else. A
    // copy relaunched after a crash waits for the one it replaces to go.
    let instance = {
        use hiday_core::instance::{self, Claim};
        let wait = if std::env::var_os(hiday_core::crash::RELAUNCHED_ENV).is_some() { Duration::from_secs(10) } else { Duration::ZERO };
        // A dock or launcher click hands its activation token over, so the
        // running copy's window can come forward on Wayland.
        let token = std::env::var("XDG_ACTIVATION_TOKEN").ok();
        match instance::claim_waiting(&instance::dir(&hiday_core::data_dir()), &instance::show_message(token.as_deref()), wait) {
            Ok(Claim::Second) => {
                eprintln!("Hi Day is already running: showing its window instead.");
                std::process::exit(0);
            }
            Ok(Claim::First { lock, listener }) => Some((lock, listener)),
            Err(e) => {
                eprintln!("single instance: could not take the lock, carrying on: {e}");
                None
            }
        }
    };
    // From here on a panic, on any thread, relaunches the app.
    hiday_core::crash::install(hiday_core::data_dir());
    hiday_core::timer_log::init(&hiday_core::data_dir());
    hiday_core::timer_log::write("launch", serde_json::json!({ "version": APP_VERSION }));
    // The offline timer queue is sealed with a key from the OS keyring.
    // Asked now, off the UI thread: a keyring can take a moment to answer.
    // Its key is asked for once someone is signed in (`warm_queue_key`).
    if hiday_core::dev_env("HIDAY_PLAIN_QUEUE").is_none() {
        hiday_core::sealer::install(Box::new(hiday_core::sealer::KeyringSealer::for_data_dir(&hiday_core::data_dir())));
    }
    let ignored = hiday_core::ignored_dev_overrides();
    if !ignored.is_empty() {
        eprintln!("ignored in this build (developer overrides): {}", ignored.join(", "));
    }
    if let Some(ms) = hiday_core::dev_env("HIDAY_DEBUG_PANIC_AFTER_MS").and_then(|v| v.parse().ok()) {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(ms));
            panic!("HIDAY_DEBUG_PANIC_AFTER_MS");
        });
    }
    // Start at login — only as an install, never as a build being worked on.
    // Only when asked for, while this is a preview beside Electron.
    hiday_core::autostart::sync_at_start(&hiday_core::data_dir(), std::env::var("HIDAY_LAUNCH_AT_LOGIN").is_ok_and(|v| v == "1"));
    // Shadow browsers' launchers so every browser opened from now on is
    // readable — at every start, like the Electron agent, and best-effort:
    // a failure here must never stop time tracking. The browsers open just
    // before a sweep that wrote anything (a fresh install) were orphaned by
    // it: they're offered a restart, once.
    #[cfg(target_os = "linux")]
    let restart_offer = hiday_core::crash::catching(|| {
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

    // The web's "Open desktop app", left to Electron wherever it's installed.
    std::thread::spawn(hiday_core::links::sync_at_start);

    let data_dir = hiday_core::data_dir();
    let _ = CORE.set(Core {
        store: SessionStore::new(&data_dir),
        data_dir,
    });

    // Before any window: what the desktop matches to the menu entry of the
    // same name (packaging/build-linux-packages.sh), for its icon and "Pin".
    #[cfg(target_os = "linux")]
    let _ = slint::set_xdg_app_id("hiday-rs");
    let main_window = AppWindow::new()?;
    main_window.set_window_icon(window_icon());
    with_state(|s| s.window = Some(main_window.as_weak()));

    main_window.on_sign_in(sign_in);
    main_window.on_cancel_pairing(cancel_pairing);
    main_window.on_sign_out(sign_out);
    main_window.on_show_about(show_about);
    main_window.on_toggle_timer(|| toggle_timer(Origin::Button));
    main_window.on_set_mode(|mode| set_mode(&mode));
    main_window.on_drag_window(|| {
        use slint::winit_030::WinitWindowAccessor;
        window().window().with_winit_window(|w| {
            let _ = w.drag_window();
        });
    });
    main_window.set_pin_small(hiday_core::prefs::pin_small_views(&core().data_dir));
    main_window.on_server_save(|value| save_server(value.to_string()));
    main_window.on_server_reset(reset_server);
    main_window.on_auto_start_ok(|| window().set_auto_started("".into()));
    main_window.on_stopped_ok(|| {
        window().set_stopped_message("".into());
        window().set_stopped_resume(false);
    });
    // Starts now, through the play button's own path: the refused stretch is
    // gone from the server, and a start backdated over it could be refused
    // again for reaching too far back.
    main_window.on_stopped_resume_clicked(|| {
        window().set_stopped_message("".into());
        window().set_stopped_resume(false);
        if with_state(|s| s.running.is_none()) {
            toggle_timer(Origin::Button);
        }
    });
    main_window.on_recovery_keep(|| answer_recovery(true));
    main_window.on_drain_close(|| {
        if let Some(closed) = with_state(|s| s.drain_closed.clone()) {
            closed.store(true, Ordering::SeqCst);
        }
    });
    main_window.on_recovery_end(|| answer_recovery(false));
    main_window.on_update_clicked(update_action);
    main_window.on_update_dismiss(|| {
        window().set_update_message("".into());
        with_state(|s| s.update_dismissed = hiday_core::updater::banner(&update_state()).key);
    });
    main_window.on_backlog_ok(|| window().set_backlog_dialog("".into()));
    main_window.on_switch_clicked(take_switch_offer);
    main_window.on_ask_answer(answer_ask);
    main_window.on_reminder_dismiss(|| window().set_reminder("".into()));
    main_window.on_reminder_keep(|| {
        window().set_reminder("".into());
        with_tracker(|t| t.keep_since_stop(), |result| match result {
            Ok(_) => refresh_status(),
            Err(err) => handle_api_error(err),
        });
    });
    main_window.on_reminder_start(|| {
        window().set_reminder("".into());
        if with_state(|s| s.running.is_none()) {
            toggle_timer(Origin::Button);
        }
    });
    main_window.on_auto_start_stop(|| {
        window().set_auto_started("".into());
        if with_state(|s| s.running.is_some()) {
            toggle_timer(Origin::Button);
        }
    });
    main_window.on_select_project(|id| select_project(id.to_string(), Origin::Row));
    main_window.on_open_task_panel(open_task_panel);
    main_window.on_close_task_panel(|| window().set_task_panel(false));
    main_window.on_choose_task(|id| choose_task(id.to_string()));
    main_window.on_project_search(|query| {
        with_state(|s| s.project_query = query.to_string());
        render_projects();
    });
    {
        use slint::winit_030::{winit::event::WindowEvent, EventResult, WinitWindowAccessor};
        main_window.window().on_winit_window_event(|_, event| {
            if let WindowEvent::Focused(true) = event {
                window_focused();
            }
            EventResult::Propagate
        });
    }
    main_window.on_minimise(|| {
        with_state(|s| s.minimised = true);
        window().window().set_minimized(true);
    });
    main_window.on_task_search(|query| {
        with_state(|s| s.task_query = query.to_string());
        render_task_items();
    });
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
    #[cfg(target_os = "macos")]
    {
        main_window.on_permission_grant(grant_mac_permission);
        main_window.on_permission_open_settings(open_mac_privacy_settings);
    }
    #[cfg(target_os = "macos")]
    let _mac_permissions = {
        let timer = slint::Timer::default();
        timer.start(slint::TimerMode::Repeated, Duration::from_secs(15), refresh_mac_permissions);
        timer
    };
    main_window.on_cancel_sign_out(|| window().set_sign_out_warning("".into()));
    main_window.on_idle_keep(|| resolve_hold(HoldAnswer::Keep));
    main_window.on_idle_discard(|| resolve_hold(HoldAnswer::Discard));
    main_window.on_idle_assign(|id| resolve_hold(HoldAnswer::Assign(id.to_string())));
    main_window.on_idle_assign_toggle(|| {
        // The projects the idle time could go to: any but the one it was on.
        let w = window();
        let open = !w.get_idle_assign_open();
        if open {
            let items: Vec<ProjectItem> = with_state(|s| {
                let current = s.hold.as_ref().and_then(|h| h.project_id.clone());
                s.projects.iter().filter(|p| Some(&p.id) != current.as_ref()).map(|p| project_item(p, Duration::ZERO)).collect()
            });
            w.set_idle_assign_projects(ModelRc::new(VecModel::from(items)));
        }
        w.set_idle_assign_open(open);
    });

    let ticker = slint::Timer::default();
    ticker.start(slint::TimerMode::Repeated, Duration::from_millis(250), render_timer);
    let status_refresh = slint::Timer::default();
    status_refresh.start(slint::TimerMode::Repeated, STATUS_REFRESH_INTERVAL, refresh_status);
    // Crash recovery measures the unaccounted gap from the last of these.
    let liveness = slint::Timer::default();
    liveness.start(slint::TimerMode::Repeated, LIVENESS_INTERVAL, || with_tracker(|t| t.touch_running(), |_| {}));
    let reminders = slint::Timer::default();
    reminders.start(slint::TimerMode::Repeated, REMINDER_TICK, reminder_tick);
    let idle_poll = slint::Timer::default();
    idle_poll.start(slint::TimerMode::Repeated, idle_poll_interval(), check_idle);

    #[cfg(unix)]
    watch_signals();
    #[cfg(any(target_os = "linux", windows, target_os = "macos"))]
    if !hiday_core::os::watch_screen_lock(|locked| {
        if let Some(agent) = AGENT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            agent.set_screen_locked(locked);
        }
    }) {
        eprintln!("no screensaver on the session bus: website time won't pause behind a lock screen");
    }
    // A grant can stop being honoured with the screens as they were: looked
    // at as often as Electron does, so "Grant Access" comes back for it.
    #[cfg(target_os = "linux")]
    let _screen_grant = hiday_core::agent::is_wayland().then(|| {
        let timer = slint::Timer::default();
        timer.start(slint::TimerMode::Repeated, STATUS_REFRESH_INTERVAL, refresh_screenshot_grant);
        timer
    });
    #[cfg(target_os = "linux")]
    if hiday_core::agent::is_wayland() {
        hiday_core::screen::watch_monitor_changes(|| {
            let _ = slint::invoke_from_event_loop(refresh_screenshot_grant);
        });
    }
    #[cfg(any(target_os = "linux", windows, target_os = "macos"))]
    if !hiday_core::os::watch_power(on_power_event) {
        eprintln!("no power events: the timer won't be stopped automatically on sleep or shutdown");
    }

    // A second launch asks for the window, as opening it from the tray does.
    let _instance_lock = instance.map(|(lock, listener)| {
        if let Some(listener) = listener {
            hiday_core::instance::listen(listener, |message| {
                let token = hiday_core::instance::activation_token(&message).map(str::to_owned);
                let _ = slint::invoke_from_event_loop(move || reopen_window(token));
            });
        }
        lock
    });

    let tray = tray::spawn(|command| {
        let _ = slint::invoke_from_event_loop(move || match command {
            TrayCommand::Show(token) => reopen_window(token),
            TrayCommand::ToggleTimer => toggle_timer(Origin::Tray),
            TrayCommand::TrackProject(id) => {
                // Nothing to do for the one already running, or a project
                // no longer offered; otherwise a row click's start or switch.
                let (known, running) = with_state(|s| {
                    (s.projects.iter().any(|p| p.id == id), s.running.as_ref().and_then(|r| r.entry.project_id.clone()))
                });
                show_window();
                if tracker().is_some() && known && running.as_deref() != Some(id.as_str()) {
                    select_project(id, Origin::Tray);
                }
            }
            TrayCommand::SignOut => ask_to_sign_out(),
            TrayCommand::CheckForUpdates => check_for_updates(),
            TrayCommand::OpenWeb(path) => open_web(path),
            TrayCommand::TogglePinSmall => {
                let data_dir = &core().data_dir;
                let on = !hiday_core::prefs::pin_small_views(data_dir);
                hiday_core::prefs::set_pin_small_views(data_dir, on);
                window().set_pin_small(on);
                refresh_tray();
            }
            TrayCommand::ForgetCloseChoice => {
                hiday_core::prefs::remember_close_action(&core().data_dir, None);
                refresh_tray();
            }
            TrayCommand::ToggleLaunchAtLogin => {
                let data_dir = &core().data_dir;
                let on = !hiday_core::autostart::wanted(data_dir);
                if let Err(e) = hiday_core::autostart::set(data_dir, on) {
                    show_error(format!("Could not set Hi Day to start at login: {e}"));
                }
                refresh_tray();
            }
            TrayCommand::ToggleAutoStartTimer => {
                let data_dir = &core().data_dir;
                hiday_core::power_on::set_enabled(data_dir, !hiday_core::power_on::enabled(data_dir));
                refresh_tray();
            }
            TrayCommand::About => show_about(),
            TrayCommand::Quit => quit(),
        });
    });
    let has_tray = tray.is_some();
    *TRAY.lock().unwrap_or_else(|e| e.into_inner()) = tray;
    refresh_tray();

    // With a tray, closing the window hides it and the app keeps running
    // there, like the Electron agent does. Without one (e.g. GNOME minus the
    // AppIndicator extension) a hidden window would be unreachable, so quit.
    // With a tray, closing asks whether to minimise there (tracking carries
    // on) or quit (which stops the timer), until a choice is remembered.
    main_window.window().on_close_requested(move || close_requested(has_tray));
    // The title bar's ×, the same as the window manager's.
    main_window.on_close_window(move || {
        if matches!(close_requested(has_tray), slint::CloseRequestResponse::HideWindow) {
            let _ = window().hide();
        }
    });
    main_window.on_close_answer(|action, remember| {
        use hiday_core::prefs::CloseAction;
        let w = window();
        w.set_close_prompt(false);
        let action = match action.as_str() {
            "minimize" => CloseAction::Minimize,
            "quit" => CloseAction::Quit,
            _ => return, // Cancel
        };
        if remember {
            hiday_core::prefs::remember_close_action(&core().data_dir, Some(action));
            refresh_tray();
        }
        match action {
            CloseAction::Minimize => {
                let _ = w.hide();
            }
            CloseAction::Quit => quit(),
        }
    });

    // The one-time browser restart screen comes before anything else.
    #[cfg(target_os = "linux")]
    if let Some(report) = &restart_offer {
        main_window.set_setup_message(report.message().into());
        main_window.set_setup_manual(report.manual_message().unwrap_or_default().into());
        main_window.set_setup_warning(report.warnings.join(" ").into());
        main_window.set_view("setup".into());
    } else {
        continue_to_session();
    }
    #[cfg(not(target_os = "linux"))]
    continue_to_session();

    start_updater();

    // Clicking a notification, the Dock icon or a hiday:// link brings the
    // window back (elsewhere those start a second copy, which asks for it).
    #[cfg(target_os = "macos")]
    {
        let show = || {
            let _ = slint::invoke_from_event_loop(|| reopen_window(None));
        };
        mac_notify::on_click(show);
        let _ = slint::invoke_from_event_loop(move || hiday_core::mac::watch_reopen(show));
    }

    main_window.show()?;
    // Centred on its screen at launch, as Electron's window opens: winit's
    // default is wherever Windows cascades it, on a 1080p screen at 150%
    // with the full view's bottom under the taskbar. Once the winit window
    // exists, which is only after the loop starts. (A no-op on Wayland.)
    {
        use slint::winit_030::WinitWindowAccessor;
        let _ = slint::spawn_local(async {
            if window().window().winit_window().await.is_ok() {
                let w = window();
                let size = w.window().size().to_logical(w.window().scale_factor());
                place_window(size, w.get_mode() != "full", true);
            }
        });
    }
    let ran = slint::run_event_loop_until_quit();
    if std::env::var_os("HIDAY_DEBUG_TIMER").is_some() {
        eprintln!("{} quit: event loop ended", unix_now());
    }
    // An update waiting goes in now, so the next launch is the new version;
    // "Restart to update" then starts it — after the single-instance lock
    // is let go, or the new copy would find this one still holding it.
    if let hiday_core::updater::Installation::AppImage(appimage) = hiday_core::updater::installation() {
        match hiday_core::updater::install_pending(&appimage) {
            Ok(true) => eprintln!("update installed; it runs from the next launch"),
            Ok(false) => {}
            Err(e) => eprintln!("could not install the update: {e}"),
        }
        if RESTART_AFTER_QUIT.load(Ordering::SeqCst) {
            drop(_instance_lock);
            if let Err(e) = std::process::Command::new(&appimage).spawn() {
                eprintln!("could not restart: {e}");
            }
        }
    }
    ran
}

/// The crash handler stopped relaunching after three crashes in a minute:
/// exiting in silence left an app that had vanished for good, with nothing
/// to say why or that it could be started again. "Try again" starts with a
/// clean slate, so the count doesn't refuse it.
fn explain_crash_loop() -> Result<(), slint::PlatformError> {
    hiday_core::crash::remember_executable();
    let dialog = CrashLoopWindow::new()?;
    dialog.set_window_icon(window_icon());
    dialog.on_try_again(|| {
        hiday_core::crash::clear_history(&hiday_core::data_dir());
        if let Err(e) = hiday_core::crash::relaunch(&[]) {
            eprintln!("could not start again: {e}");
        }
        let _ = slint::quit_event_loop();
    });
    dialog.on_quit(|| {
        let _ = slint::quit_event_loop();
    });
    dialog.run()
}

/// Set by "Restart to update": start the new version once this one is done.
static RESTART_AFTER_QUIT: AtomicBool = AtomicBool::new(false);

/// Where the current update has got to, for the banner and the tray's check.
static UPDATE: Mutex<hiday_core::updater::State> = Mutex::new(hiday_core::updater::State::Idle);

fn update_state() -> hiday_core::updater::State {
    UPDATE.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn set_update_state(state: hiday_core::updater::State) {
    *UPDATE.lock().unwrap_or_else(|e| e.into_inner()) = state;
    let _ = slint::invoke_from_event_loop(render_update);
}

/// Looks for updates a minute after start and every four hours, when this
/// copy is installed and there is a channel and key to update with (there
/// aren't yet: see `hiday_core::updater`).
fn start_updater() {
    use hiday_core::updater::{self, Installation};
    if updater::config().is_none() || updater::installation() == Installation::Development {
        return;
    }
    let first_wait = hiday_core::dev_env("HIDAY_UPDATE_FIRST_CHECK_MS").and_then(|v| v.parse().ok()).map_or(Duration::from_secs(60), Duration::from_millis);
    std::thread::spawn(move || {
        std::thread::sleep(first_wait);
        loop {
            look_for_update();
            std::thread::sleep(updater::CHECK_INTERVAL);
        }
    });
}

/// One look at the channel, from the timer or the tray. A newer AppImage
/// starts downloading, on its own thread; one that can't be installed from
/// here is announced with where to get it.
fn look_for_update() -> hiday_core::updater::Found {
    use hiday_core::updater::{self, Found, Installation, State};
    // One at a time: two finding the same version would download it twice.
    static LOOKING: Mutex<()> = Mutex::new(());
    let _guard = LOOKING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(config) = updater::config() else { return Found::NotSetUp };
    let now = update_state();
    if matches!(now, State::Downloading { .. }) {
        return Found::State(now);
    }
    let manifest = match updater::check(&config, APP_VERSION) {
        Ok(Some(manifest)) => manifest,
        Ok(None) => return Found::State(now),
        Err(e) => {
            eprintln!("update check: {e}");
            // One already downloaded is still a restart away.
            return if now == State::Idle { Found::Failed } else { Found::State(now) };
        }
    };
    let version = manifest.version.clone();
    if now == (State::Ready { version: version.clone() }) {
        return Found::State(now);
    }
    let by_hand = State::Available { version: version.clone(), link: manifest.link() };
    let Installation::AppImage(appimage) = updater::installation() else {
        set_update_state(by_hand.clone());
        announce_update(&version, "is available.");
        return Found::State(by_hand);
    };
    let downloading = State::Downloading { version: version.clone(), percent: None };
    set_update_state(downloading.clone());
    std::thread::spawn(move || {
        let progress = {
            let version = version.clone();
            move |percent| set_update_state(State::Downloading { version: version.clone(), percent: Some(percent) })
        };
        match updater::download(&config, &manifest, &appimage, progress) {
            Ok(_) => {
                set_update_state(State::Ready { version: version.clone() });
                announce_update(&version, "is ready — restart to apply.");
            }
            Err(e) => {
                eprintln!("update {version}: {e}");
                // Nothing to fetch it from by hand: quiet, and tried again
                // at the next look.
                set_update_state(if by_hand == (State::Available { version, link: None }) { State::Idle } else { by_hand });
            }
        }
    });
    Found::State(downloading)
}

/// Said once per version: a notification for someone busy, the window
/// otherwise, where the banner says the same.
fn announce_update(version: &str, what: &str) {
    static ANNOUNCED: Mutex<String> = Mutex::new(String::new());
    if std::mem::replace(&mut *ANNOUNCED.lock().unwrap_or_else(|e| e.into_inner()), version.to_owned()) == version {
        return;
    }
    let message = format!("Version {version} {what}");
    let _ = slint::invoke_from_event_loop(move || get_attention("Update available", &message));
}

fn render_update() {
    let banner = hiday_core::updater::banner(&update_state());
    let dismissed = with_state(|s| s.update_dismissed == banner.key);
    let w = window();
    w.set_update_message(if dismissed { String::new() } else { banner.message }.into());
    w.set_update_action(banner.action.into());
}

/// The tray's "Check for updates…": always answers, even with "nothing
/// found": a click that shows nothing reads as broken.
fn check_for_updates() {
    use hiday_core::updater::{dialog, Found, State};
    background(look_for_update, |found| {
        let shown = dialog(&found, APP_VERSION);
        let what = match &found {
            Found::State(State::Ready { .. }) => Ask::RestartToUpdate,
            Found::State(State::Available { link: Some(_), .. }) => Ask::OpenUpdateLink,
            _ => Ask::Nothing,
        };
        ask(what, &shown.title, &shown.detail, shown.yes, shown.no);
    });
}

fn restart_to_update() {
    RESTART_AFTER_QUIT.store(true, Ordering::SeqCst);
    quit();
}

fn open_update_link() {
    if let hiday_core::updater::State::Available { link: Some(link), .. } = update_state() {
        if let Err(e) = open::that_detached(link) {
            show_error(format!("Could not open your browser: {e}"));
        }
    }
}

fn update_action() {
    match update_state() {
        hiday_core::updater::State::Ready { .. } => restart_to_update(),
        _ => open_update_link(),
    }
}
