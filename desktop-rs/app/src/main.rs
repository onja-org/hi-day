//! The Slint shell: wires `hiday-core` to the window and the tray.
//!
//! Threading: every API call is blocking and runs on a worker thread
//! (`background`); its result comes back to the UI thread through
//! `slint::invoke_from_event_loop`. UI state lives in a thread-local, so
//! only the UI thread ever touches it.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use hiday_core::api::{ApiClient, ApiError, PairingPoll, Project};
use hiday_core::session::{Session, SessionStore};
use hiday_core::timer::{format_hms, RunningTimer};
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};

slint::include_modules!();

#[cfg(target_os = "linux")]
mod tray;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Same cadence and patience as the Electron renderer's pairing poll.
const PAIRING_POLL_INTERVAL: Duration = Duration::from_secs(3);
const PAIRING_POLL_MAX_ATTEMPTS: u32 = 210;
/// Picks up a timer started or stopped elsewhere (web app, another device).
const STATUS_REFRESH_INTERVAL: Duration = Duration::from_secs(30);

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
    store: SessionStore,
    data_dir: PathBuf,
}

static CORE: OnceLock<Core> = OnceLock::new();

fn core() -> &'static Core {
    CORE.get().expect("core is set before the UI starts")
}

#[derive(Default)]
struct State {
    window: Option<slint::Weak<AppWindow>>,
    about: Option<AboutWindow>,
    session: Option<Session>,
    projects: Vec<Project>,
    running: Option<RunningTimer>,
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

fn token() -> Option<String> {
    with_state(|s| s.session.as_ref().map(|s| s.device_token.clone()))
}

fn show_error(message: impl Into<SharedString>) {
    window().set_error(message.into());
}

// --- Views -----------------------------------------------------------------

fn show_login(error: &str) {
    with_state(|s| {
        s.session = None;
        s.projects.clear();
        s.running = None;
    });
    let w = window();
    w.set_busy(false);
    w.set_error(error.into());
    w.set_view("login".into());
}

fn show_main(session: Session) {
    let w = window();
    w.set_user_name(session.name.clone().into());
    w.set_organisation_name(session.organisation_name.clone().into());
    w.set_error("".into());
    w.set_view("main".into());
    with_state(|s| s.session = Some(session));
    refresh_status();
}

/// The device session was revoked or expired: sign out locally right away.
fn handle_api_error(err: ApiError) {
    match err {
        ApiError::Unauthorized(_) => {
            background(|| core().store.clear(), |_| show_login("You've been signed out on this device. Sign in again to keep tracking."));
        }
        other => show_error(other.message().to_owned()),
    }
}

// --- Status: projects + running timer --------------------------------------

fn refresh_status() {
    let Some(token) = token() else { return };
    background(
        move || {
            let api = &core().api;
            let setting = api.projects_setting(&token)?;
            let projects = if setting.projects_enabled { api.list_projects(&token)? } else { Vec::new() };
            let current = api.current_timer(&token)?;
            Ok((setting.projects_enabled, projects, current))
        },
        |result| match result {
            Ok((projects_enabled, projects, current)) => {
                let running = RunningTimer::from_current(&current);
                let w = window();
                w.set_projects_enabled(projects_enabled);
                w.set_projects(ModelRc::new(VecModel::from(
                    projects.iter().map(project_item).collect::<Vec<_>>(),
                )));
                if let Some(project_id) = running.as_ref().and_then(|r| r.entry.project_id.clone()) {
                    w.set_selected_project_id(project_id.into());
                }
                w.set_error("".into());
                with_state(|s| {
                    s.projects = projects;
                    s.running = running;
                });
                render_timer();
            }
            Err(err) => handle_api_error(err),
        },
    );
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

fn render_timer() {
    let w = window();
    let (running, elapsed, project_id) = with_state(|s| match &s.running {
        Some(r) => (true, r.elapsed(), r.entry.project_id.clone().unwrap_or_default()),
        None => (false, Duration::ZERO, String::new()),
    });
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
}

/// Wall-clock seconds, for lining the debug log up against the server.
fn unix_now() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    format!("{}.{:03}", now.as_secs(), now.subsec_millis())
}

// --- Actions ---------------------------------------------------------------

fn sign_in() {
    let w = window();
    w.set_busy(true);
    w.set_error("".into());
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

fn toggle_timer(from_tray: bool) {
    let Some(token) = token() else {
        // Nothing to start before signing in: bring the window up instead.
        let _ = window().show();
        return;
    };
    let is_running = with_state(|s| s.running.is_some());
    let w = window();
    let project_id = w.get_projects_enabled().then(|| w.get_selected_project_id().to_string());
    if !is_running && project_id.as_deref() == Some("") {
        let _ = w.show();
        show_error("Pick a project first.");
        return;
    }
    w.set_busy(true);
    background(
        move || {
            let api = &core().api;
            if is_running {
                api.stop_timer(&token).map(|_| None)
            } else {
                api.start_timer(&token, project_id.as_deref()).map(Some)
            }
        },
        move |result| {
            window().set_busy(false);
            match result {
                Ok(entry) => {
                    let started = entry.is_some();
                    with_state(|s| s.running = entry.map(RunningTimer::just_started));
                    window().set_error("".into());
                    render_timer();
                    // The start response has no server clock: re-sync so the
                    // display counts from the server's view, not ours.
                    if started {
                        refresh_status();
                    }
                    // The window may be hidden: say what the tray did.
                    if from_tray {
                        notify(if started { "Timer started" } else { "Timer stopped" });
                    }
                }
                Err(err) => handle_api_error(err),
            }
        },
    );
}

fn sign_out() {
    let session = with_state(|s| s.session.clone());
    let was_running = with_state(|s| s.running.is_some());
    window().set_busy(true);
    background(
        move || {
            if let Some(session) = session {
                // Pause BEFORE revoking: afterwards the token is dead and the
                // entry would run unattended until the next sign-in.
                if was_running {
                    let _ = core().api.pause_timer(&session.device_token);
                }
                core().api.logout(&session.device_token);
            }
            core().store.clear();
        },
        |_| show_login(""),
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

fn main() -> Result<(), slint::PlatformError> {
    let data_dir = hiday_core::data_dir();
    let _ = CORE.set(Core {
        api: ApiClient::new(hiday_core::api_base_url()),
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

    let ticker = slint::Timer::default();
    ticker.start(slint::TimerMode::Repeated, Duration::from_millis(250), render_timer);
    let status_refresh = slint::Timer::default();
    status_refresh.start(slint::TimerMode::Repeated, STATUS_REFRESH_INTERVAL, refresh_status);

    #[cfg(target_os = "linux")]
    let tray = tray::spawn(|command| {
        let _ = slint::invoke_from_event_loop(move || match command {
            TrayCommand::Show => {
                let _ = window().show();
            }
            TrayCommand::ToggleTimer => toggle_timer(true),
            TrayCommand::About => show_about(),
            TrayCommand::Quit => {
                let _ = slint::quit_event_loop();
            }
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
            let _ = slint::quit_event_loop();
        }
        slint::CloseRequestResponse::HideWindow
    });

    // The keyring lookup can block on D-Bus: do it off the UI thread.
    background(
        || core().store.load(),
        |session| match session {
            Some(session) => show_main(session),
            None => show_login(""),
        },
    );

    main_window.show()?;
    slint::run_event_loop_until_quit()
}
