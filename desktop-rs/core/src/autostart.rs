//! Launch at login — the counterparts of `linux-autostart.ts` and
//! Electron's `setLoginItemSettings`.
//! - Linux: XDG Autostart, a `.desktop` file in `~/.config/autostart/`.
//!   Same marker as the Electron agent.
//! - Windows: a value under HKCU's `Run` key.
//! - macOS: a LaunchAgent plist in `~/Library/LaunchAgents`.
//!
//! Each has its own name while the preview sits beside Electron, so it
//! never replaces the entry of the app people actually use. At cutover the
//! names become Electron's, so this takes over that entry rather than
//! adding a second.

use std::path::{Path, PathBuf};

/// Brings the login entry in line with the preference at start: written
/// (or kept current: an AppImage that updated itself lives at a new path)
/// when wanted, removed when not. Only for an install, never for a build
/// being worked on — unless `forced` (a test hook).
pub fn sync_at_start(data_dir: &Path, forced: bool) {
    let Some(exe) = executable() else { return };
    let installed = is_installed(&exe);
    if forced || (installed && wanted(data_dir)) {
        if let Err(e) = enable_entry(&exe) {
            eprintln!("could not set Hi Day to start at login: {e}");
        }
    } else if installed {
        disable_entry();
    }
}

/// The tray's checkbox: remembers the choice and applies it now.
pub fn set(data_dir: &Path, on: bool) -> std::io::Result<()> {
    set_wanted(data_dir, on);
    let Some(exe) = executable() else { return Ok(()) };
    if on {
        enable_entry(&exe)
    } else {
        disable_entry();
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn is_installed(exe: &Path) -> bool {
    installed(exe, std::env::var_os("APPIMAGE").is_some())
}
#[cfg(target_os = "linux")]
fn enable_entry(exe: &Path) -> std::io::Result<()> {
    let home = config_home().ok_or_else(|| std::io::Error::other("no home directory"))?;
    enable(&home, exe)
}
#[cfg(target_os = "linux")]
fn disable_entry() {
    if let Some(home) = config_home() {
        disable(&home);
    }
}

/// Installed by the Windows installer: under Program Files, or the per-user
/// `%LOCALAPPDATA%\Programs`.
#[cfg(windows)]
fn is_installed(exe: &Path) -> bool {
    ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"].iter().filter_map(std::env::var_os).any(|root| {
        let root = PathBuf::from(root);
        let root = if root.ends_with("Local") { root.join("Programs") } else { root };
        exe.starts_with(&root)
    })
}
#[cfg(windows)]
fn enable_entry(exe: &Path) -> std::io::Result<()> {
    if crate::win::launch_at_login_command().as_deref() == Some(crate::win::run_command(exe).as_str()) {
        return Ok(());
    }
    crate::win::enable_launch_at_login(exe)
}
#[cfg(windows)]
fn disable_entry() {
    crate::win::disable_launch_at_login();
}

/// Inside an app bundle in an Applications folder.
#[cfg(target_os = "macos")]
fn is_installed(exe: &Path) -> bool {
    let in_bundle = exe.to_string_lossy().contains(".app/Contents/MacOS/");
    let home_apps = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Applications"));
    in_bundle && (exe.starts_with("/Applications") || home_apps.is_some_and(|a| exe.starts_with(a)))
}
#[cfg(target_os = "macos")]
const LAUNCH_AGENT_LABEL: &str = "io.hiday.app.rs";
#[cfg(target_os = "macos")]
fn launch_agent_path() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("HOME")?).join("Library/LaunchAgents").join(format!("{LAUNCH_AGENT_LABEL}.plist")))
}
/// A LaunchAgent that opens the bundle at login (through `open`, so it
/// starts as an app, not as a bare process launchd would keep alive).
#[cfg(target_os = "macos")]
pub fn launch_agent(exe: &Path) -> String {
    let bundle = exe.ancestors().find(|p| p.extension().is_some_and(|e| e == "app")).unwrap_or(exe);
    let escape = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by Hi Day to start at login. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>{LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>/usr/bin/open</string><string>-a</string><string>{}</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
"#,
        escape(&bundle.to_string_lossy())
    )
}
#[cfg(target_os = "macos")]
fn enable_entry(exe: &Path) -> std::io::Result<()> {
    let path = launch_agent_path().ok_or_else(|| std::io::Error::other("no home directory"))?;
    let wanted = launch_agent(exe);
    if std::fs::read_to_string(&path).is_ok_and(|c| c == wanted) {
        return Ok(());
    }
    std::fs::create_dir_all(path.parent().unwrap_or(Path::new("/")))?;
    crate::write_atomic(&path, wanted.as_bytes())
}
#[cfg(target_os = "macos")]
fn disable_entry() {
    if let Some(path) = launch_agent_path() {
        if std::fs::read_to_string(&path).is_ok_and(|c| c.contains("Written by Hi Day")) {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(target_os = "linux")]
pub const MARKER: &str = "# Written by Hi Day to start at login.";
#[cfg(target_os = "linux")]
const FILE_NAME: &str = "io.hiday.app.rs.desktop";

#[cfg(target_os = "linux")]
pub fn file_path(config_home: &Path) -> PathBuf {
    config_home.join("autostart").join(FILE_NAME)
}

#[cfg(target_os = "linux")]
/// `$XDG_CONFIG_HOME`, else `~/.config`.
pub fn config_home() -> Option<PathBuf> {
    std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
}

/// What login should run. An AppImage runs from a mount that moves every
/// launch: `$APPIMAGE` is the file the person actually opened.
pub fn executable() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).or_else(|| std::env::current_exe().ok())
}

#[cfg(target_os = "linux")]
/// Installed, as opposed to a build being worked on — which must never
/// start itself at the next login (the Electron agent's `isPackaged`).
pub fn installed(executable: &Path, appimage: bool) -> bool {
    appimage || executable.starts_with("/opt") || executable.starts_with("/usr")
}

#[cfg(target_os = "linux")]
/// The desktop-entry spec double-quotes an Exec value with whitespace.
fn quote(path: &str) -> String {
    if path.chars().any(char::is_whitespace) {
        format!("\"{path}\"")
    } else {
        path.to_owned()
    }
}

#[cfg(target_os = "linux")]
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

#[cfg(target_os = "linux")]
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

#[cfg(target_os = "linux")]
/// Removes the entry only if it's ours (the marker): never somebody else's.
pub fn disable(config_home: &Path) {
    let path = file_path(config_home);
    if std::fs::read_to_string(&path).is_ok_and(|c| c.contains(MARKER)) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(all(test, target_os = "linux"))]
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
