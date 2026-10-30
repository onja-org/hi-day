//! The signed-in agent's background work: capture settings, window
//! sampling into the upload queue, the queue's flush tick, and the
//! heartbeat. One per session, each loop on its own thread; `stop()` ends
//! them all.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::api::{ApiClient, ApiError};
use crate::capture::{self, AppEventSender, CaptureSettings, SourceState, APP_EVENT_KIND};
use crate::queue::{self, OfflineQueue, QueueStore};
use crate::tracker::Tracker;

const QUEUE_FILE: &str = "offline-queue.db";

/// What the shell is told when settings change.
pub type SettingsListener = Box<dyn Fn(&CaptureSettings) + Send + Sync>;

pub struct Agent {
    stopped: Arc<AtomicBool>,
    queue: Arc<OfflineQueue>,
    settings: Arc<Mutex<Option<CaptureSettings>>>,
}

/// The desktop session is Wayland — whatever our own window renders
/// through. That decides whether Wayland-native windows need AT-SPI.
fn is_wayland() -> bool {
    std::env::var("XDG_SESSION_TYPE").is_ok_and(|t| t.eq_ignore_ascii_case("wayland"))
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
}

/// Sleeps in short steps so `stop()` ends a loop promptly.
fn sleep_unless_stopped(stopped: &AtomicBool, total: Duration) -> bool {
    let until = Instant::now() + total;
    while Instant::now() < until {
        if stopped.load(Ordering::Relaxed) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(200).min(until - Instant::now()));
    }
    !stopped.load(Ordering::Relaxed)
}

impl Agent {
    pub fn start(
        api_base_url: &str,
        data_dir: &Path,
        tracker: Arc<Tracker>,
        app_version: &'static str,
        on_settings: SettingsListener,
    ) -> Self {
        let api = Arc::new(ApiClient::new(api_base_url));
        let token = tracker.session().device_token.clone();
        let stopped = Arc::new(AtomicBool::new(false));
        let store = QueueStore::open(&data_dir.join(QUEUE_FILE)).unwrap_or_else(|e| {
            eprintln!("could not open the upload queue, keeping it in memory: {e}");
            QueueStore::in_memory().expect("in-memory sqlite")
        });
        let queue = Arc::new(OfflineQueue::new(store));
        let owner = tracker.session().email.clone();
        queue.register(Arc::new(AppEventSender { api: api.clone(), token: token.clone(), owner: owner.clone() }));
        // What this session last heard, else what an earlier one cached —
        // so capture carries on offline, within the trust window.
        let settings = Arc::new(Mutex::new(tracker.cached_capture_settings()));

        // Sources: X11 always (Xorg, and XWayland clients on Wayland);
        // AT-SPI only on Wayland, for native windows.
        let wayland = is_wayland();
        #[cfg(target_os = "linux")]
        let x11 = Arc::new(crate::os::X11Focus::connect());
        #[cfg(target_os = "linux")]
        let atspi = wayland.then(crate::os::start_atspi_focus);

        // Settings poll.
        {
            let (api, token, stopped, settings, tracker) =
                (api.clone(), token.clone(), stopped.clone(), settings.clone(), tracker.clone());
            std::thread::spawn(move || loop {
                let fetched = api.capture_settings(&token);
                if std::env::var_os("HIDAY_DEBUG_SETTINGS").is_some() {
                    eprintln!("capture settings: {fetched:?}");
                }
                match fetched {
                    Ok(fresh) => {
                        let changed = settings.lock().unwrap_or_else(|e| e.into_inner()).as_ref() != Some(&fresh);
                        tracker.remember_capture_settings(&fresh);
                        *settings.lock().unwrap_or_else(|e| e.into_inner()) = Some(fresh.clone());
                        if changed {
                            on_settings(&fresh);
                        }
                    }
                    // Signed out elsewhere: the shell's own refresh signs out locally.
                    Err(ApiError::Unauthorized(_)) => {}
                    Err(_) => {}
                }
                if !sleep_unless_stopped(&stopped, capture::SETTINGS_POLL_INTERVAL) {
                    return;
                }
            });
        }

        // Window sampling.
        {
            let (stopped, settings, tracker, queue) = (stopped.clone(), settings.clone(), tracker.clone(), queue.clone());
            #[cfg(target_os = "linux")]
            let (x11, atspi) = (x11.clone(), atspi.clone());
            std::thread::spawn(move || {
                let mut was_sampling = false;
                loop {
                    let allowed = settings.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.tracks_apps());
                    let sampling = allowed && tracker.is_tracking() && tracker.capture_trusted();
                    if sampling {
                        #[cfg(target_os = "linux")]
                        {
                            let x11_focus = x11.as_ref().as_ref().and_then(|x| x.read());
                            let atspi_focus = atspi.as_ref().and_then(|a| a.last());
                            let sample = capture::linux_sample(x11_focus.as_ref(), wayland, atspi_focus.as_ref(), &crate::now_iso());
                            if std::env::var_os("HIDAY_DEBUG_FOCUS").is_some() {
                                eprintln!("sample: {:?} — {:?} ({:?})", sample.app_name, sample.title, sample.title_unavailable);
                            }
                            if let Some(event) = capture::app_event_payload(&sample) {
                                queue.enqueue(APP_EVENT_KIND, &capture::owned(event, &owner), None);
                            }
                        }
                    } else if was_sampling {
                        // Tracking just turned off: no reason to sit on a partial batch.
                        let queue = queue.clone();
                        std::thread::spawn(move || queue.flush_kind(APP_EVENT_KIND));
                    }
                    was_sampling = sampling;
                    if !sleep_unless_stopped(&stopped, capture::WINDOW_SAMPLE_INTERVAL) {
                        return;
                    }
                }
            });
        }

        // Upload tick.
        {
            let (stopped, queue) = (stopped.clone(), queue.clone());
            let interval = std::env::var("HIDAY_QUEUE_FLUSH_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .map(Duration::from_millis)
                .unwrap_or(queue::DEFAULT_FLUSH_INTERVAL);
            std::thread::spawn(move || {
                while sleep_unless_stopped(&stopped, queue::jittered(interval, queue::random_unit())) {
                    queue.flush_all();
                }
            });
        }

        // Heartbeat: immediately, then every minute.
        {
            let (stopped, api) = (stopped.clone(), api.clone());
            let display_session = cfg!(target_os = "linux").then(|| {
                capture::describe_display_session(
                    std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
                    std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
                )
            });
            #[cfg(target_os = "linux")]
            let (x11_state, atspi) = (if x11.is_some() { SourceState::Up } else { SourceState::Down }, atspi.clone());
            std::thread::spawn(move || loop {
                #[cfg(target_os = "linux")]
                let health = capture::assess_linux_app_capture(
                    wayland,
                    x11_state,
                    atspi.as_ref().map(|a| a.state()).unwrap_or(SourceState::Down),
                );
                #[cfg(not(target_os = "linux"))]
                let health: Option<capture::CaptureHealth> = None;
                let body = capture::heartbeat_body(app_version, health.as_ref(), display_session.as_deref());
                if std::env::var_os("HIDAY_DEBUG_HEARTBEAT").is_some() {
                    eprintln!("heartbeat {body}");
                }
                api.heartbeat(&token, &body);
                // A source still starting reports nothing: beat again soon
                // rather than leave the Devices page blank for a minute.
                let next = if health.is_none() { Duration::from_secs(5) } else { capture::HEARTBEAT_INTERVAL };
                if !sleep_unless_stopped(&stopped, next) {
                    return;
                }
            });
        }

        Self { stopped, queue, settings }
    }

    pub fn settings(&self) -> Option<CaptureSettings> {
        self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Items still waiting to upload.
    pub fn pending_uploads(&self) -> usize {
        self.queue.pending_count()
    }

    /// Best effort, backoff ignored: push out what's queued. Returns what's left.
    pub fn flush_now(&self) -> usize {
        self.queue.flush_all_now();
        self.queue.pending_count()
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
    }

    /// Sign-out: stop capturing, then try to upload what's queued while the
    /// session still works. Whatever can't go now stays queued — it's this
    /// person's tracked time — and uploads at their next sign-in; it's
    /// dropped if someone else signs in instead (see `AppEventSender`).
    pub fn stop_and_flush(&self) {
        self.stop();
        self.queue.flush_all_now();
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        self.stop();
    }
}
