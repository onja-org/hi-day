//! Everything the Hi Day desktop agent does that isn't drawing pixels. The
//! UI shell calls into this; nothing here knows which UI toolkit is used.

pub mod api;
pub mod device;
pub mod session;
pub mod timer;

use std::path::PathBuf;

const DEV_API_URL: &str = "http://localhost:3001";

/// `DESKTOP_API_URL` always wins, as in the Electron agent. Otherwise this
/// spike talks to a local backend, release build or not: it has no idle
/// detection, capture or offline queue, so it must never default to
/// production (`https://api.hiday.io`). Restore the packaged → production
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
