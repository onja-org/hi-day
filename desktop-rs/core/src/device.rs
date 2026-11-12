//! Device identity and the details sent when pairing — the counterparts of
//! `device-identity.ts` and the `auth:startPairing` handler in `main.ts`.

use std::fs;
use std::path::Path;

use crate::api::StartPairingRequest;

/// Same file name as the Electron agent, so a migrated install keeps its
/// device record on the backend.
const FINGERPRINT_FILE_NAME: &str = "device-fingerprint.txt";

/// A stable id for this machine+install, generated and persisted on first
/// run. Deliberately not hardware-derived.
pub fn device_fingerprint(data_dir: &Path) -> std::io::Result<String> {
    let path = data_dir.join(FINGERPRINT_FILE_NAME);
    if let Ok(existing) = fs::read_to_string(&path) {
        let existing = existing.trim();
        if !existing.is_empty() {
            return Ok(existing.to_owned());
        }
    }
    let fingerprint = uuid::Uuid::new_v4().to_string();
    fs::create_dir_all(data_dir)?;
    fs::write(&path, &fingerprint)?;
    Ok(fingerprint)
}

/// Mirrors the desktop subset of the backend's `DevicePlatform` enum.
pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => "linux",
    }
}

/// What Node's `os.release()` reports: the kernel release on Linux,
/// "10.0.<build>" on Windows.
fn os_version() -> String {
    #[cfg(target_os = "linux")]
    if let Ok(release) = fs::read_to_string("/proc/sys/kernel/osrelease") {
        return release.trim().to_owned();
    }
    #[cfg(windows)]
    if let Some(version) = crate::win::os_version() {
        return version;
    }
    #[cfg(target_os = "macos")]
    if let Some(version) = crate::mac::os_version() {
        return version;
    }
    std::env::consts::OS.to_owned()
}

pub fn pairing_request(data_dir: &Path, app_version: &str) -> std::io::Result<StartPairingRequest> {
    Ok(StartPairingRequest {
        device_fingerprint: device_fingerprint(data_dir)?,
        platform: platform(),
        os_version: os_version(),
        hostname: gethostname::gethostname().to_string_lossy().into_owned(),
        app_version: app_version.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_stable_across_runs() {
        let dir = tempfile::tempdir().unwrap();
        let first = device_fingerprint(dir.path()).unwrap();
        assert_eq!(device_fingerprint(dir.path()).unwrap(), first);
    }

    #[test]
    fn reuses_an_existing_electron_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(FINGERPRINT_FILE_NAME), "electron-made-id\n").unwrap();
        assert_eq!(device_fingerprint(dir.path()).unwrap(), "electron-made-id");
    }
}
