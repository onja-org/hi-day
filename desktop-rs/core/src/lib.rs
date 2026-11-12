//! Everything the Hi Day desktop agent does that isn't drawing pixels. The
//! UI shell calls into this; nothing here knows which UI toolkit is used.

pub mod activity;
#[cfg(target_os = "linux")]
pub mod autostart;
pub mod agent;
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
#[cfg(unix)]
pub mod instance;
pub mod os;
pub mod pending;
pub mod power_on;
pub mod prefs;
pub mod queue;
pub mod recovery;
pub mod reminder;
#[cfg(target_os = "linux")]
pub mod screencast;
pub mod screenshot;
pub mod server;
pub mod session;
pub mod timer;
pub mod tracker;
#[cfg(unix)]
pub mod updater;
pub mod url;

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
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}
