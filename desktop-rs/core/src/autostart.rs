//! Launch at login on Linux — the counterpart of `linux-autostart.ts`.
//! Every modern desktop honours XDG Autostart: a `.desktop` file in
//! `~/.config/autostart/` is started at login. Same marker as the Electron
//! agent; its own file name while both are installed for testing, so the
//! preview never replaces the entry of the app people actually use. At
//! cutover the name becomes Electron's (`io.hiday.app.desktop`), so this
//! takes over that entry rather than adding a second.
#![cfg(target_os = "linux")]

use std::path::{Path, PathBuf};

pub const MARKER: &str = "# Written by Hi Day to start at login.";
const FILE_NAME: &str = "io.hiday.app.rs.desktop";

pub fn file_path(config_home: &Path) -> PathBuf {
    config_home.join("autostart").join(FILE_NAME)
}

/// `$XDG_CONFIG_HOME`, else `~/.config`.
pub fn config_home() -> Option<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
}

/// What login should run. An AppImage runs from a mount that moves every
/// launch: `$APPIMAGE` is the file the person actually opened.
pub fn executable() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).or_else(|| std::env::current_exe().ok())
}

/// Installed, as opposed to a build being worked on — which must never
/// start itself at the next login (the Electron agent's `isPackaged`).
pub fn installed(executable: &Path, appimage: bool) -> bool {
    appimage || executable.starts_with("/opt") || executable.starts_with("/usr")
}

/// The desktop-entry spec double-quotes an Exec value with whitespace.
fn quote(path: &str) -> String {
    if path.chars().any(char::is_whitespace) {
        format!("\"{path}\"")
    } else {
        path.to_owned()
    }
}

pub fn entry(executable: &Path) -> String {
    [
        MARKER,
        "[Desktop Entry]",
        "Type=Application",
        "Name=Hi Day (Rust preview)",
        "Comment=Starts the Hi Day time-tracking agent at login.",
        &format!("Exec={}", quote(&executable.to_string_lossy())),
        "X-GNOME-Autostart-enabled=true",
        "NoDisplay=false",
        "Terminal=false",
        "",
    ]
    .join("\n")
}

/// Idempotent, so it runs every launch: an AppImage that updated itself
/// lives at a new path, and a stale entry would run one that's gone.
pub fn enable(config_home: &Path, executable: &Path) -> std::io::Result<()> {
    let path = file_path(config_home);
    let wanted = entry(executable);
    if std::fs::read_to_string(&path).is_ok_and(|current| current == wanted) {
        return Ok(());
    }
    crate::write_atomic(&path, wanted.as_bytes())
}

/// Whether the preview starts at login: only when someone asked for it, in
/// the tray's Preferences. On by default it would start beside the Electron
/// app at every login and track the same person twice. At cutover this
/// follows Electron again: always on.
pub fn wanted(data_dir: &Path) -> bool {
    std::fs::read(data_dir.join("setup-state.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.get("launchAtLogin")?.as_bool())
        == Some(true)
}

pub fn set_wanted(data_dir: &Path, on: bool) {
    let path = data_dir.join("setup-state.json");
    let mut state: serde_json::Value = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    state["launchAtLogin"] = on.into();
    let _ = crate::write_atomic(&path, state.to_string().as_bytes());
}

/// Removes the entry only if it's ours (the marker): never somebody else's.
pub fn disable(config_home: &Path) {
    let path = file_path(config_home);
    if std::fs::read_to_string(&path).is_ok_and(|c| c.contains(MARKER)) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_an_entry_that_runs_this_binary_and_keeps_it_current() {
        let home = tempfile::tempdir().unwrap();
        enable(home.path(), Path::new("/opt/Hi Day/hiday")).unwrap();
        let written = std::fs::read_to_string(file_path(home.path())).unwrap();
        assert!(written.starts_with(MARKER));
        assert!(written.contains("Exec=\"/opt/Hi Day/hiday\"\n"));
        enable(home.path(), Path::new("/home/a/Apps/Hi_Day-2.AppImage")).unwrap();
        assert!(std::fs::read_to_string(file_path(home.path())).unwrap().contains("Exec=/home/a/Apps/Hi_Day-2.AppImage\n"));
    }

    #[test]
    fn only_an_install_starts_at_login() {
        assert!(installed(Path::new("/opt/Hi Day/hiday"), false));
        assert!(installed(Path::new("/usr/bin/hiday"), false));
        assert!(installed(Path::new("/tmp/.mount_HiDayX/hiday"), true));
        assert!(!installed(Path::new("/home/a/src/desktop-rs/target/release/hiday"), false));
    }

    #[test]
    fn disabling_never_removes_someone_elses_entry() {
        let home = tempfile::tempdir().unwrap();
        let path = file_path(home.path());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "[Desktop Entry]\nExec=other\n").unwrap();
        disable(home.path());
        assert!(path.exists());
        enable(home.path(), Path::new("/usr/bin/hiday")).unwrap();
        disable(home.path());
        assert!(!path.exists());
    }
}
