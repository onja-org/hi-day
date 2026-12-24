//! Everything the Hi Day desktop agent does that isn't drawing pixels. The
//! UI shell calls into this; nothing here knows which UI toolkit is used.

pub mod activity;
pub mod autostart;
pub mod agent;
pub mod app_stop;
#[cfg(target_os = "linux")]
pub mod atspi;
#[cfg(target_os = "linux")]
pub mod browsers;
pub mod api;
pub mod cache;
pub mod capture;
pub mod day;
pub mod device;
pub mod idle;
pub mod input;
pub mod localtime;
#[cfg(target_os = "linux")]
pub mod notifications;
pub mod instance;
pub mod last_stop;
pub mod links;
pub mod os;
pub mod pending;
pub mod power_on;
pub mod prefs;
pub mod queue;
pub mod sqlite_file;
pub mod recovery;
pub mod reminder;
pub mod crash;
pub mod screen;
pub mod timer_log;
pub mod sealer;
pub mod setup_state;
#[cfg(target_os = "linux")]
pub mod screencast;
pub mod screenshot;
pub mod server;
pub mod session;
pub mod timer;
pub mod tracker;
pub mod updater;
pub mod url;
#[cfg(target_os = "linux")]
pub mod wayland;
#[cfg(windows)]
pub mod win;
#[cfg(target_os = "macos")]
pub mod mac;

use std::path::{Path, PathBuf};

pub(crate) const DEV_API_URL: &str = "http://localhost:3001";

/// Whether this build listens to the developer overrides: a debug build, or
/// a release built with the `dev-overrides` feature for the e2e runs. A
/// build that's handed out ignores them. Someone who installed it could
/// otherwise stop every upload (`HIDAY_QUEUE_FLUSH_MS`), fake never being
/// idle (`HIDAY_FAKE_IDLE_FILE`), space screenshots out, or point the
/// device's token at another server (`DESKTOP_API_URL`). The app's hours
/// feed payroll, and a variable a person can set must not change what
/// reaches the server. Decided when it's built: the Electron agent asks
/// whether it's packaged, which copying the files out of the package undoes.
pub const DEV_OVERRIDES: bool = cfg!(any(debug_assertions, feature = "dev-overrides"));

/// Every override `dev_env` reads. The logging switches (`HIDAY_DEBUG_*`)
/// aren't among them: they change nothing that's sent.
pub const DEV_OVERRIDE_NAMES: [&str; 19] = [
    "HIDAY_CRASH_RECOVERY_FLOOR_MS",
    "HIDAY_CRASH_RECOVERY_WINDOW_MS",
    "HIDAY_PLAIN_QUEUE",
    "HIDAY_DEBUG_PANIC_IN_QUIT",
    "DESKTOP_API_URL",
    "HIDAY_URL_RESOLVER",
    "HIDAY_UPDATE_CHANNEL",
    "HIDAY_UPDATE_PUBLIC_KEY",
    "HIDAY_UPDATE_FIRST_CHECK_MS",
    "HIDAY_SCREENSHOT_INTERVAL_MS",
    "HIDAY_RESOLVER_SLOW_MS",
    "HIDAY_QUIT_DRAIN_LIMIT_MS",
    "HIDAY_QUEUE_FLUSH_MS",
    "HIDAY_IDLE_POLL_MS",
    "HIDAY_FAKE_LOCK_FILE",
    "HIDAY_FAKE_IDLE_FILE",
    "HIDAY_DEBUG_PANIC_AFTER_MS",
    "HIDAY_BACKLOG_WARNING_MS",
    "HIDAY_ACTIVITY_SEGMENT_MS",
];

/// A developer override, where this build listens to them (`DEV_OVERRIDES`).
pub fn dev_env(name: &str) -> Option<String> {
    debug_assert!(DEV_OVERRIDE_NAMES.contains(&name), "{name} is not listed in DEV_OVERRIDE_NAMES");
    if DEV_OVERRIDES { std::env::var(name).ok() } else { None }
}

pub fn dev_env_os(name: &str) -> Option<std::ffi::OsString> {
    debug_assert!(DEV_OVERRIDE_NAMES.contains(&name), "{name} is not listed in DEV_OVERRIDE_NAMES");
    if DEV_OVERRIDES { std::env::var_os(name) } else { None }
}

/// The overrides set in this environment that this build ignores, so the
/// log says why one did nothing.
pub fn ignored_dev_overrides() -> Vec<&'static str> {
    if DEV_OVERRIDES {
        return Vec::new();
    }
    DEV_OVERRIDE_NAMES.into_iter().filter(|n| std::env::var_os(n).is_some()).collect()
}

/// `DESKTOP_API_URL` wins where overrides count (`DEV_OVERRIDES`). Otherwise this
/// spike talks to a local backend, release build or not: it has no
/// activity capture yet, so it must never default to production
/// (`https://api.hiday.io`). Restore the packaged → production
/// default before shipping.
pub fn api_base_url() -> String {
    dev_env("DESKTOP_API_URL").unwrap_or_else(|| DEV_API_URL.to_owned())
}

/// Per-user data directory (`~/.config/hiday` on Linux). Separate from the
/// Electron agent's `~/.config/Hi Day` so the two can run side by side, and
/// a debug build's from an installed one's: its session, queue and lock.
pub fn data_dir() -> PathBuf {
    directories::ProjectDirs::from("io", "hiday", if cfg!(debug_assertions) { "hiday-dev" } else { "hiday" })
        .map(|d| d.config_dir().to_path_buf())
        .unwrap_or_else(|| std::env::temp_dir().join("hiday"))
}

/// Windows and macOS: when standard error goes nowhere a person could read
/// it (an app started from the Start menu or Finder has none), send every
/// `eprintln!` to `<data dir>/logs/hiday.log` instead, so a problem found
/// on someone's machine comes with its log. Kept to two files of ~5 MB.
/// Linux keeps its standard error (the journal, or a script's redirect).
/// Returns the log's path when it was redirected.
pub fn log_to_file_if_unattended(data_dir: &Path) -> Option<PathBuf> {
    use std::io::IsTerminal;
    if cfg!(target_os = "linux") || std::io::stderr().is_terminal() || std::env::var_os("HIDAY_LOG_TO_STDERR").is_some() {
        return None;
    }
    let dir = data_dir.join("logs");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join("hiday.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 5 * 1024 * 1024) {
        let _ = std::fs::rename(&path, dir.join("hiday.log.1"));
    }
    let file = std::fs::OpenOptions::new().create(true).append(true).open(&path).ok()?;
    #[cfg(windows)]
    win::redirect_stderr(file);
    #[cfg(unix)]
    {
        use std::os::unix::io::AsRawFd;
        // SAFETY: duplicates an open descriptor onto standard error.
        unsafe { libc::dup2(file.as_raw_fd(), 2) };
    }
    eprintln!("--- Hi Day {} started {}", env!("CARGO_PKG_VERSION"), now_iso());
    Some(path)
}

/// Now, as the backend writes timestamps (`2026-10-30T08:00:00.000Z`).
pub fn now_iso() -> String {
    idle::iso_from_ms(chrono::Utc::now().timestamp_millis())
}

/// Write to a temporary file then rename over the target, so a crash or a
/// power cut mid-write leaves the old file, never a torn one.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // Unique, so two writers of one file never share a half-written one.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = path.with_extension(format!("{}.{n}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}
