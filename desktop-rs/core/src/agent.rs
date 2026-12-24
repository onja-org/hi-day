//! The signed-in agent's background work: capture settings, window
//! sampling into the upload queue, the queue's flush tick, and the
//! heartbeat. One per session, each loop on its own thread; `stop()` ends
//! them all.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::activity::{ActivitySampler, ActivitySender, ACTIVITY_SAMPLE_KIND};
use crate::api::{ApiClient, ApiError};
#[cfg(target_os = "linux")]
use crate::capture::SourceState;
use crate::capture::{self, AppEventSender, CaptureSettings, APP_EVENT_KIND};
use crate::queue::{self, OfflineQueue, QueueStore};
use crate::screenshot::{self, ScreenshotSender, SCREENSHOT_KIND};
use crate::tracker::Tracker;
use crate::url::capture::UrlCapture;
use crate::url::resolver::SpawnConfig;
use crate::url::store::SyncAttempt;

/// How often URL sessions upload (the Electron agent's SYNC_INTERVAL_MS).
const URL_SYNC_INTERVAL: Duration = Duration::from_secs(30);

/// The URL side-car: this same binary in `--resolver` mode, or — a test
/// hook — whatever `HIDAY_URL_RESOLVER` names ("command arg arg").
fn resolver_spawn_config() -> Option<SpawnConfig> {
    if let Some(spec) = crate::dev_env("HIDAY_URL_RESOLVER") {
        let mut parts = spec.split_whitespace();
        let command = parts.next()?.into();
        return Some(SpawnConfig { command, args: parts.map(str::to_owned).collect() });
    }
    // Never a relative path (an AppImage's mount point moves). On Linux,
    // /proc/self/exe rather than current_exe(): once an update replaces the
    // binary on disk, current_exe() names a deleted file and every restart
    // of the side-car fails; /proc/self/exe still opens the running one.
    #[cfg(target_os = "linux")]
    let command = std::path::PathBuf::from("/proc/self/exe");
    // Windows keeps Electron's UI Automation side-car (native/win/resolver),
    // installed beside hiday.exe with the two JSON files it reads at start.
    #[cfg(windows)]
    {
        let command = std::env::current_exe().ok()?.parent()?.join("win-resolver.exe");
        if !command.is_file() {
            eprintln!("[url] no win-resolver.exe beside the app: website tracking unavailable");
            return None;
        }
        return Some(SpawnConfig { command, args: Vec::new() });
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    let command = std::env::current_exe().ok()?;
    #[cfg(not(windows))]
    Some(SpawnConfig { command, args: vec!["--resolver".into()] })
}

const QUEUE_FILE: &str = "offline-queue.db";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScreenshotGrant {
    NotNeeded,
    /// No access yet: no screenshots until the person allows it.
    Needed,
    /// Allowed, but through the portal that plays a shutter sound.
    Noisy,
}

/// What the shell is told: the cached settings once at start, then each change.
pub type SettingsListener = Box<dyn Fn(&CaptureSettings, SettingsSource) + Send + Sync>;

/// Where settings handed to the listener came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsSource {
    /// What an earlier run cached, applied once at start: it's not news, so
    /// nothing it says is announced again (that already happened).
    Cached,
    /// The server, differing from what was applied before.
    Server,
}

pub struct Agent {
    stopped: Arc<AtomicBool>,
    queue: Arc<OfflineQueue>,
    settings: Arc<Mutex<Option<CaptureSettings>>>,
    data_dir: std::path::PathBuf,
    owner: String,
    url: Arc<Mutex<Option<Arc<UrlCapture>>>>,
    api: Arc<ApiClient>,
    token: String,
    activity: Arc<Mutex<ActivitySampler>>,
}

/// The desktop session is Wayland — whatever our own window renders
/// through. That decides whether Wayland-native windows need AT-SPI.
pub fn is_wayland() -> bool {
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
        let owner = tracker.owner().to_owned();
        queue.register(Arc::new(AppEventSender { api: api.clone(), token: token.clone(), owner: owner.clone() }));
        queue.register(Arc::new(ScreenshotSender { api: api.clone(), token: token.clone(), owner: owner.clone() }));
        queue.register(Arc::new(ActivitySender { api: api.clone(), token: token.clone(), owner: owner.clone() }));
        // Nobody else's browsing stays here, whatever this organisation records.
        let foreign = crate::url::store::forget_other_owners_at(data_dir, &owner, &tracker.session().device_id);
        if foreign > 0 {
            eprintln!("url capture: dropped {foreign} session(s) recorded under another account");
        }
        // What this session last heard, else what an earlier one cached —
        // so capture carries on offline, within the trust window.
        let settings = Arc::new(Mutex::new(tracker.cached_capture_settings()));

        // Sources: X11 always (Xorg, and XWayland clients on Wayland);
        // AT-SPI only on Wayland, for native windows.
        #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
        let wayland = is_wayland();
        #[cfg(target_os = "linux")]
        let x11 = Arc::new(crate::os::X11Focus::connect());
        #[cfg(target_os = "linux")]
        let atspi = wayland.then(crate::os::start_atspi_focus);

        // The activity sampler, shared by its thread, the settings poll and
        // the power/quit paths.
        let segment = crate::dev_env("HIDAY_ACTIVITY_SEGMENT_MS")
            .and_then(|v| v.parse().ok())
            .map(Duration::from_millis)
            .unwrap_or(crate::activity::SEGMENT);
        // Keystrokes, clicks and travel ride along on each period where a
        // global input hook can run (X11); elsewhere periods carry none and
        // the percentage is untouched.
        let input = Arc::new(Mutex::new(crate::input::InputCounter::for_this_platform()));
        let activity = {
            let input = input.clone();
            Arc::new(Mutex::new(
                ActivitySampler::new(segment).with_input_counts(move || input.lock().unwrap_or_else(|e| e.into_inner()).take()),
            ))
        };

        // Settings poll.
        {
            let (api, token, stopped, settings, tracker) =
                (api.clone(), token.clone(), stopped.clone(), settings.clone(), tracker.clone());
            let (activity, queue, owner) = (activity.clone(), queue.clone(), owner.clone());
            // What this session's poll last said about Record activity: the
            // cache and the first answer are never mistaken for a change.
            let mut last_recording: Option<bool> = None;
            // Primed from the cache, as Electron's gate is: the poll only
            // reports changes, so settings the server still agrees with
            // would otherwise never reach the shell after a relaunch.
            let cached = settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(cached) = cached {
                on_settings(&cached, SettingsSource::Cached);
            }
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
                            on_settings(&fresh, SettingsSource::Server);
                        }
                        let recording = fresh.activity_tracking_enabled;
                        if last_recording.is_some_and(|was| was != recording) && tracker.is_tracking() {
                            // The time either side is now a different kind, so
                            // the entry is split there, as midnight does. The
                            // measured part-period goes first; best effort — an
                            // entry left whole still reads correctly.
                            close_activity(&activity, &queue, &owner);
                            if let Some(Err(e)) = tracker.split_running() {
                                eprintln!("activity: could not split the entry at the setting change: {}", e.message());
                            }
                        }
                        last_recording = Some(recording);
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
            let owner = owner.clone();
            #[cfg(target_os = "linux")]
            let (x11, atspi) = (x11.clone(), atspi.clone());
            std::thread::spawn(move || {
                let mut was_sampling = false;
                loop {
                    let (allowed, keep_titles) = settings
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .as_ref()
                        .map_or((false, false), |s| (s.tracks_apps(), s.window_tracking_enabled));
                    let sampling = allowed && tracker.is_tracking() && tracker.capture_trusted();
                    if sampling {
                        #[cfg(target_os = "linux")]
                        let sample = {
                            let x11_focus = x11.as_ref().as_ref().and_then(|x| x.read());
                            let atspi_focus = atspi.as_ref().and_then(|a| a.last());
                            Some(capture::linux_sample(x11_focus.as_ref(), wayland, atspi_focus.as_ref(), &crate::now_iso()))
                        };
                        #[cfg(windows)]
                        let sample = Some(capture::sample(crate::win::foreground().as_ref(), &crate::now_iso()));
                        #[cfg(target_os = "macos")]
                        let sample = Some(match crate::mac::foreground() {
                            Some((focus, title_withheld)) => capture::sample_withheld(&focus, title_withheld, &crate::now_iso()),
                            None => capture::sample(None, &crate::now_iso()),
                        });
                        #[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
                        let sample: Option<capture::WindowSample> = None;
                        if let Some(sample) = sample {
                            if std::env::var_os("HIDAY_DEBUG_FOCUS").is_some() {
                                eprintln!("sample: {:?} — {:?} ({:?})", sample.app_name, sample.title, sample.title_unavailable);
                            }
                            if let Some(event) = capture::app_event_payload(&sample, keep_titles) {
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

        // Screenshots: one as soon as tracking starts, then at the org's
        // frequency. On Wayland only once the portal grant has been given —
        // a silent capture without it would just fail.
        {
            let (stopped, settings, tracker, queue, owner) =
                (stopped.clone(), settings.clone(), tracker.clone(), queue.clone(), owner.clone());
            #[cfg(target_os = "linux")]
            let data_dir = data_dir.to_path_buf();
            let interval_override = crate::dev_env("HIDAY_SCREENSHOT_INTERVAL_MS").and_then(|v| v.parse().ok()).map(Duration::from_millis);
            std::thread::spawn(move || {
                // Settled here, off the UI thread, before anyone asks.
                #[cfg(target_os = "linux")]
                if wayland {
                    crate::screencast::available();
                }
                let mut next_at: Option<Instant> = None;
                let mut quota = screenshot::Quota::default();
                let mut cadence: Option<Duration> = None;
                loop {
                    let current = settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let due = current
                        .filter(|s| s.screenshots_enabled && tracker.is_tracking() && tracker.capture_trusted())
                        .map(|s| interval_override.unwrap_or(Duration::from_secs(u64::from(s.screenshot_frequency_seconds.max(10)))));
                    // A changed frequency counts from now, rather than after
                    // whatever was left of the old one; no extra shot for it.
                    if let (Some(interval), Some(_)) = (due, next_at) {
                        if cadence != Some(interval) {
                            next_at = Some(Instant::now() + interval);
                        }
                    }
                    cadence = due;
                    match due {
                        None => next_at = None,
                        Some(interval) if next_at.is_none_or(|t| Instant::now() >= t) => {
                            next_at = Some(Instant::now() + interval);
                            let now_ms = tracker.now_ms();
                            // Not while a sleep is being settled: the first tick after
                            // a wake comes before the wake is handled, with the entry
                            // still running but about to be cut back to where input
                            // stopped, and the screen still dark or locked — a capture
                            // then is of time nobody tracked. A file read, so only
                            // when one is due.
                            let settling = tracker.hold().is_some();
                            // "3 per 10 minutes" has to mean three.
                            if !settling && quota.has_room(now_ms, interval.as_millis() as i64) {
                                let captured_at = crate::now_iso();
                                #[cfg(target_os = "linux")]
                                let jpeg = if wayland && crate::screen::locked() {
                                    // Nothing worth capturing behind a lock screen, and asking
                                    // the portal then is what lost the grant: GNOME answers a
                                    // remembered choice with the picker while locked.
                                    None
                                } else if wayland {
                                    // Silently where this screen setup was granted; the
                                    // shutter-sound portal otherwise.
                                    crate::screencast::capture_silently(&data_dir, &crate::screen::current_setup_key()).or_else(|| {
                                        screenshot::wayland_grant_given(&data_dir).then(|| screenshot::capture_portal(false)).flatten()
                                    })
                                } else {
                                    screenshot::capture_x11()
                                };
                                #[cfg(windows)]
                                let jpeg = crate::win::capture_primary_screen();
                                #[cfg(target_os = "macos")]
                                let jpeg = crate::mac::capture_main_display();
                                #[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
                                let jpeg: Option<Vec<u8>> = None;
                                if std::env::var_os("HIDAY_DEBUG_SCREENSHOTS").is_some() {
                                    eprintln!("screenshot at {captured_at}: {:?} bytes", jpeg.as_ref().map(Vec::len));
                                }
                                if let Some(jpeg) = jpeg {
                                    quota.record(now_ms);
                                    queue.enqueue(SCREENSHOT_KIND, &screenshot::payload(&captured_at, &owner), Some(&jpeg));
                                    // Few and wanted promptly: send now rather than on the tick.
                                    let queue = queue.clone();
                                    std::thread::spawn(move || queue.flush_kind(SCREENSHOT_KIND));
                                }
                            }
                        }
                        Some(_) => {}
                    }
                    if !sleep_unless_stopped(&stopped, Duration::from_secs(1)) {
                        return;
                    }
                }
            });
        }

        // Activity levels: one idle reading per segment while a timer runs
        // and "Record activity" is on. Rides neither app-capture setting:
        // activity is not an app, a URL or a window title. Until settings
        // are first heard it records, as Electron does.
        {
            let (stopped, settings, tracker, queue, owner, activity) =
                (stopped.clone(), settings.clone(), tracker.clone(), queue.clone(), owner.clone(), activity.clone());
            let counting = move |on: bool| {
                let mut input = input.lock().unwrap_or_else(|e| e.into_inner());
                if on {
                    input.start();
                    if let Some(why) = input.unavailable() {
                        eprintln!("input counts: not available ({why:?})");
                    }
                } else {
                    input.stop();
                }
            };
            std::thread::spawn(move || {
                let mut was_tracking = false;
                loop {
                    let recording = settings.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_none_or(|s| s.activity_tracking_enabled);
                    let tracking = recording && tracker.is_tracking();
                    // Counting follows Record activity exactly: nothing is
                    // counted unless a timer runs with it on.
                    if tracking && !was_tracking {
                        counting(true);
                    }
                    if tracking {
                        // Read before taking the lock: the idle read is a
                        // D-Bus call, and sleep and quit take this lock.
                        let (at, idle) = (tracker.now_ms(), crate::os::idle_seconds());
                        let sample = activity.lock().unwrap_or_else(|e| e.into_inner()).tick(at, idle);
                        enqueue_activity(&queue, &owner, sample);
                    } else if was_tracking {
                        // Emit the part-finished period rather than lose the
                        // minutes measured, and push it out with the rest.
                        close_activity(&activity, &queue, &owner);
                        counting(false);
                        let queue = queue.clone();
                        std::thread::spawn(move || queue.flush_kind(ACTIVITY_SAMPLE_KIND));
                    }
                    was_tracking = tracking;
                    if !sleep_unless_stopped(&stopped, segment) {
                        close_activity(&activity, &queue, &owner);
                        counting(false);
                        return;
                    }
                }
            });
        }

        // URL capture: exists while the org tracks "apps and URLs" and the
        // settings are trusted; told whenever the timer starts or stops.
        let url: Arc<Mutex<Option<Arc<UrlCapture>>>> = Arc::default();
        // Wanted, but it couldn't start (no reader beside the app, say).
        let url_unavailable = Arc::new(AtomicBool::new(false));
        {
            let (stopped, settings, tracker, url, api, token) =
                (stopped.clone(), settings.clone(), tracker.clone(), url.clone(), api.clone(), token.clone());
            let url_unavailable = url_unavailable.clone();
            let data_dir = data_dir.to_path_buf();
            let device_id = tracker.session().device_id.clone();
            let owner = owner.clone();
            std::thread::spawn(move || {
                let mut last_sync = Instant::now();
                // A capture that couldn't start (its database won't open, no
                // reader to run) stays off until the next sign-in, rather
                // than being tried — and logged — every second.
                let mut unavailable = false;
                loop {
                    let current = settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let wanted = current.as_ref().is_some_and(|s| s.app_url_tracking == capture::AppUrlTracking::AppsUrls)
                        && tracker.capture_trusted();
                    let tracking = tracker.is_tracking();
                    let mut slot = url.lock().unwrap_or_else(|e| e.into_inner());
                    match (wanted, slot.as_ref()) {
                        (true, None) if !unavailable => {
                            *slot = resolver_spawn_config().and_then(|r| UrlCapture::start(&data_dir, &device_id, &owner, r, tracking));
                            unavailable = slot.is_none();
                            if unavailable {
                                eprintln!("url capture could not start; off until the next sign-in");
                            }
                        }
                        (false, Some(capture)) => {
                            capture.stop();
                            *slot = None;
                        }
                        _ => {}
                    }
                    url_unavailable.store(wanted && unavailable, Ordering::Relaxed);
                    // Released before anything slow: the heartbeat, sleep
                    // and sign-out all take this lock.
                    let current_capture = slot.clone();
                    drop(slot);
                    if let Some(capture) = current_capture {
                        // Compared with the capture itself, not with what this
                        // loop last told it: a sign-out's upload closes the
                        // open session, and if the sign-out is cancelled the
                        // capture is put right here within a second. Never
                        // once stopping: quit and sign-out close it for good.
                        if capture.timer_running() != tracking && !stopped.load(Ordering::Relaxed) {
                            capture.set_timer_running(tracking);
                        }
                        if last_sync.elapsed() >= URL_SYNC_INTERVAL {
                            last_sync = Instant::now();
                            let keep_titles = current.as_ref().is_some_and(|s| s.window_tracking_enabled);
                            capture.sync(keep_titles, |batch| url_upload(&api, &token, batch));
                        }
                    }
                    if !sleep_unless_stopped(&stopped, Duration::from_secs(1)) {
                        // Stopped, but left in place: quit and sign-out stop
                        // capture first and then upload, and what it closed
                        // here is part of that (and of the count shown).
                        if let Some(capture) = url.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
                            capture.stop();
                        }
                        return;
                    }
                }
            });
        }

        // Upload tick.
        {
            let (stopped, queue) = (stopped.clone(), queue.clone());
            let interval = crate::dev_env("HIDAY_QUEUE_FLUSH_MS")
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
            let (stopped, api, token) = (stopped.clone(), api.clone(), token.clone());
            let display_session = cfg!(target_os = "linux").then(|| {
                capture::describe_display_session(
                    std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
                    std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
                )
            });
            #[cfg(target_os = "linux")]
            let (x11, atspi) = (x11.clone(), atspi.clone());
            let url = url.clone();
            std::thread::spawn(move || loop {
                #[cfg(target_os = "linux")]
                let health = capture::assess_linux_app_capture(
                    wayland,
                    // Each time: a connection lost since start is down.
                    x11.as_ref().as_ref().map_or(SourceState::Down, |x| x.state()),
                    atspi.as_ref().map(|a| a.state()).unwrap_or(SourceState::Down),
                    atspi.as_ref().and_then(|a| a.failure()),
                );
                // Elsewhere the OS names the window in front: as Electron
                // reports once its window library has loaded.
                #[cfg(not(target_os = "linux"))]
                let health = Some(capture::CaptureHealth { status: "ok", detail: None });
                let capture = url.lock().unwrap_or_else(|e| e.into_inner()).clone();
                // Checked on every beat, not once: a browser goes blind again
                // whenever its first process of the day starts without the flag.
                let mut url_health = capture.and_then(|u| {
                    #[cfg(target_os = "linux")]
                    let blind = crate::browsers::blind_browser_names(&crate::browsers::Environment::from_process());
                    #[cfg(not(target_os = "linux"))]
                    let blind: Vec<String> = Vec::new();
                    u.health(&blind)
                });
                if url_unavailable.load(Ordering::Relaxed) {
                    url_health = Some(capture::CaptureHealth { status: "unavailable", detail: Some("Website tracking is not available on this device.".into()) });
                }
                let body = capture::heartbeat_body(app_version, health.as_ref(), url_health.as_ref(), display_session.as_deref());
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

        Self { stopped, queue, settings, data_dir: data_dir.to_path_buf(), owner, url, api, token, activity }
    }

    pub fn settings(&self) -> Option<CaptureSettings> {
        self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Items still waiting to upload.
    pub fn pending_uploads(&self) -> usize {
        self.queue.pending_count()
    }

    /// URL sessions waiting to sync.
    pub fn pending_url_sessions(&self) -> usize {
        self.url.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map_or(0, |u| u.pending())
    }

    /// Sleep and wake, for URL time (it never accrues while asleep).
    pub fn set_awake(&self, awake: bool) {
        if let Some(capture) = self.url.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            capture.set_awake(awake);
        }
    }

    /// Ends the open activity period where measuring stopped and queues it
    /// (local, no network): on sleep, shutdown or quit — after the timer's
    /// own write, which must never wait on this — so the period isn't
    /// stretched across the gap or lost with the process.
    pub fn close_activity(&self) {
        close_activity(&self.activity, &self.queue, &self.owner);
    }

    /// Website time never accrues behind a lock screen.
    pub fn set_screen_locked(&self, locked: bool) {
        if let Some(capture) = self.url.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            capture.set_screen_locked(locked);
        }
    }

    /// Screenshots, and everything else, waiting to upload.
    pub fn pending_screenshots(&self) -> usize {
        self.queue.pending_of(SCREENSHOT_KIND)
    }

    /// On Wayland with screenshots on, whether the person has to act: no
    /// grant yet (none are taken until there is), or only the Screenshot
    /// portal's, which plays a shutter sound every time while a silent one
    /// could be had. Only ever settled from an explicit click.
    /// `setup` is `screen::current_setup_key()`, asked before the agent is
    /// locked: it waits on the desktop.
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    pub fn screenshot_grant(&self, setup: &str) -> ScreenshotGrant {
        if !is_wayland() || !self.settings().is_some_and(|s| s.screenshots_enabled) {
            return ScreenshotGrant::NotNeeded;
        }
        #[cfg(target_os = "linux")]
        {
            // For the screens connected now: a setup never granted (the lid
            // closed on a monitor, say) is offered "Grant Access" for itself.
            if crate::screencast::token(&self.data_dir, setup).is_some() {
                return ScreenshotGrant::NotNeeded;
            }
            if !screenshot::wayland_grant_given(&self.data_dir) {
                return ScreenshotGrant::Needed;
            }
            if crate::screencast::available() {
                return ScreenshotGrant::Noisy;
            }
        }
        ScreenshotGrant::NotNeeded
    }

    /// Asks for screen access — only ever from a click. The silent
    /// ScreenCast grant first (a picker, then quiet captures); the
    /// Screenshot portal where that can't be had. The capture it returns is
    /// a real one and is uploaded, as the Electron agent does. `true` when
    /// granted.
    #[cfg(target_os = "linux")]
    pub fn screenshot_granter(&self) -> ScreenshotGranter {
        ScreenshotGranter { data_dir: self.data_dir.clone(), queue: self.queue.clone(), owner: self.owner.clone() }
    }
}

/// What granting screen access needs, apart from the agent: the picker can
/// stay open a minute, and nothing else may wait on the agent meanwhile.
#[cfg(target_os = "linux")]
pub struct ScreenshotGranter {
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    data_dir: std::path::PathBuf,
    queue: Arc<OfflineQueue>,
    owner: String,
}

#[cfg(target_os = "linux")]
impl ScreenshotGranter {
    pub fn grant(&self) -> bool {
        let captured_at = crate::now_iso();
        let setup = crate::screen::current_setup_key();
        let jpeg = match crate::screencast::grant(&self.data_dir, &setup) {
            crate::screencast::Grant::Granted(jpeg) => jpeg,
            crate::screencast::Grant::Cancelled => return false,
            crate::screencast::Grant::Unavailable => {
                if crate::screencast::token(&self.data_dir, &setup).is_some() {
                    return true; // granted, just no frame this time
                }
                let Some(jpeg) = screenshot::capture_portal(true) else { return false };
                screenshot::mark_wayland_grant(&self.data_dir);
                jpeg
            }
        };
        self.queue.enqueue(SCREENSHOT_KIND, &screenshot::payload(&captured_at, &self.owner), Some(&jpeg));
        self.queue.flush_kind(SCREENSHOT_KIND);
        true
    }
}

impl Agent {

    /// The uploads `flush_now` does, without holding the agent: quitting
    /// runs it while sleep or sign-out may want the agent.
    /// Every request it makes ends by `deadline`.
    pub fn flusher(&self, deadline: Instant) -> impl FnOnce() + Send + 'static {
        let (queue, url, api, token) = (self.queue.clone(), self.url.clone(), self.api.clone(), self.token.clone());
        let keep_titles = self.settings().is_some_and(|s| s.window_tracking_enabled);
        move || {
            api.finish_by(Some(deadline));
            queue.flush_all_now();
            let capture = url.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(capture) = capture {
                capture.set_timer_running(false);
                while capture.pending() > 0 {
                    if !matches!(capture.sync(keep_titles, |batch| url_upload(&api, &token, batch)), SyncAttempt::Acked(ref ids) if !ids.is_empty()) {
                        break;
                    }
                }
            }
        }
    }

    /// Best effort, backoff ignored: push out what's queued. Returns what's left.
    pub fn flush_now(&self) -> usize {
        self.queue.flush_all_now();
        self.sync_urls_now();
        self.queue.pending_count() + self.pending_url_sessions()
    }

    /// Closes the open URL session and syncs everything ended (sign-out).
    /// If the sign-out is then cancelled, the URL thread reopens it.
    fn sync_urls_now(&self) {
        let capture = self.url.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(capture) = capture {
            capture.set_timer_running(false);
            let keep_titles = self.settings().is_some_and(|s| s.window_tracking_enabled);
            while capture.pending() > 0 {
                if !matches!(capture.sync(keep_titles, |batch| url_upload(&self.api, &self.token, batch)), SyncAttempt::Acked(ref ids) if !ids.is_empty()) {
                    break;
                }
            }
        }
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        // The open website session ends now, not when the URL thread next
        // wakes: quit counts and uploads what's ended straight after this.
        // The thread stops the reader itself (that waits on a process).
        if let Some(capture) = self.url.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            capture.set_timer_running(false);
        }
    }

    /// Sign-out: stop capturing, then try to upload what's queued while the
    /// session still works. Whatever can't go now is deleted next
    /// (`discard_captures`).
    pub fn stop_and_flush(&self) {
        self.stop();
        self.close_activity();
        self.queue.flush_all_now();
        self.sync_urls_now();
    }

    /// The session is over (signed out here, or revoked by the server):
    /// every capture still unsent is deleted — screenshots, activity, app
    /// events and website sessions. A screenshot or a browsing history
    /// belongs to the session that took it, and left on a shared machine
    /// it's a disclosure (Electron's `discardEndedSessionCaptures`).
    /// Queued timer changes are not captures: they're hours, and stay.
    pub fn discard_captures(&self) {
        self.stop();
        let captures = self.queue.discard_all();
        let urls = crate::url::store::forget_all_at(&self.data_dir);
        if captures + urls > 0 {
            eprintln!("sign-out: deleted unsent captures from the ended session: {captures} capture(s), {urls} website session(s)");
        }
    }
}

fn enqueue_activity(queue: &OfflineQueue, owner: &str, sample: Option<crate::activity::ActivitySample>) {
    let Some(sample) = sample else { return };
    if std::env::var_os("HIDAY_DEBUG_ACTIVITY").is_some() {
        eprintln!(
            "activity {}% {} → {} input {:?}/{:?}/{:?}",
            sample.active_percentage, sample.period_start, sample.period_end, sample.keystrokes, sample.mouse_clicks, sample.mouse_movement
        );
    }
    let payload = serde_json::to_value(&sample).expect("an activity sample serializes");
    queue.enqueue(ACTIVITY_SAMPLE_KIND, &capture::owned(payload, owner), None);
}

fn close_activity(activity: &Mutex<ActivitySampler>, queue: &OfflineQueue, owner: &str) {
    let sample = activity.lock().unwrap_or_else(|e| e.into_inner()).flush();
    enqueue_activity(queue, owner, sample);
}

/// One URL sync request; the older-backend fallback wraps this.
fn url_upload(api: &ApiClient, token: &str, batch: &[crate::url::UrlSession]) -> SyncAttempt {
    match api.sync_url_sessions(token, batch) {
        Ok(acked) => SyncAttempt::Acked(acked),
        Err(ApiError::Http { status, message, .. }) => {
            eprintln!("url sync: batch of {} refused with HTTP {status}: {message}", batch.len());
            SyncAttempt::Failed { status: Some(status) }
        }
        Err(_) => SyncAttempt::Failed { status: None },
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        self.stop();
    }
}
