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
pub mod localtime;
pub mod instance;
pub mod last_stop;
pub mod os;
pub mod pending;
pub mod power_on;
pub mod prefs;
pub mod queue;
pub mod sqlite_file;
pub mod recovery;
pub mod reminder;
#[cfg(target_os = "linux")]
pub mod crash;
pub mod screen;
pub mod setup_state;
pub mod screencast;
pub mod screenshot;
pub mod server;
pub mod session;
pub mod timer;
pub mod tracker;
#[cfg(unix)]
pub mod updater;
pub mod url;
#[cfg(windows)]
pub mod win;
#[cfg(target_os = "macos")]
pub mod mac;

use std::path::{Path, PathBuf};

pub(crate) const DEV_API_URL: &str = "http://localhost:3001";

/// `DESKTOP_API_URL` always wins, as in the Electron agent. Otherwise this
/// spike talks to a local backend, release build or not: it has no
/// activity capture yet, so it must never default to production
/// (`https://api.hiday.io`). Restore the packaged → production
/// default before shipping.
pub fn api_base_url() -> String {
    std::env::var("DESKTOP_API_URL").unwrap_or_else(|_| DEV_API_URL.to_owned())
}

/// Per-user data directory (`~/.config/hiday` on Linux). Separate from the
/// Electron agent's `~/.config/Hi Day` so the two can run side by side.
pub fn data_dir() -> PathBuf {
    directories::ProjectDirs::from("io", "hiday", "hiday")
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
