//! `hiday://` links: what the web's "Open desktop app" button opens. A link
//! only ever raises the window, so what's in it is never read.
//!
//! While this is a preview, the link belongs to the Electron app wherever
//! that's installed: it's the one people use. So this copy claims it only
//! where Electron isn't, and gives it back when Electron turns up. Asked at
//! every start, and only an install claims it: a build being worked on
//! doesn't (a macOS bundle can't help it). At switchover the check for Electron goes.

/// Claims the link, or leaves it to Electron. Best effort: a link that
/// doesn't open must never cost anyone their tracking.
pub fn sync_at_start() {
    let Some(exe) = crate::autostart::executable() else { return };
    // On macOS there's only something to give back: the bundle claims the
    // link wherever it was opened from.
    if !cfg!(target_os = "macos") && !crate::autostart::is_installed(&exe) {
        return;
    }
    if let Err(e) = sync(&exe) {
        eprintln!("hiday:// links: not registered: {e}");
    }
}

#[cfg(windows)]
fn sync(exe: &std::path::Path) -> std::io::Result<()> {
    crate::win::claim_link_scheme(exe)
}

/// The bundle declares the scheme, so macOS may pick either app: with
/// Electron installed, it's told Electron's.
#[cfg(target_os = "macos")]
fn sync(_: &std::path::Path) -> std::io::Result<()> {
    crate::mac::leave_links_to("hiday", "io.hiday.app");
    Ok(())
}

#[cfg(target_os = "linux")]
fn sync(exe: &std::path::Path) -> std::io::Result<()> {
    let data_home = linux::data_home().ok_or_else(|| std::io::Error::other("no home directory"))?;
    let changed = if linux::electron_installed(std::path::Path::new("/"), &data_home) {
        linux::release(&data_home)
    } else {
        linux::claim(&data_home, exe)?
    };
    if changed {
        // Without re-indexing, the entry goes unread until something else
        // rebuilds the cache.
        let _ = std::process::Command::new("update-desktop-database").arg(data_home.join("applications")).status();
    }
    Ok(())
}

/// A desktop entry of the person's own, for the .deb and the AppImage
/// alike: a package's entry couldn't step aside for Electron's.
#[cfg(target_os = "linux")]
pub mod linux {
    use std::path::{Path, PathBuf};

    pub const MARKER: &str = "# Written by Hi Day (Rust preview) to open hiday:// links.";
    const FILE_NAME: &str = "io.hiday.app.rs-url-handler.desktop";
    /// What Electron's AppImage writes for itself (`linux-scheme-handler.ts`).
    const ELECTRON_FILE_NAME: &str = "io.hiday.app-url-handler.desktop";

    pub fn data_home() -> Option<PathBuf> {
        std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    }

    pub fn file_path(data_home: &Path) -> PathBuf {
        data_home.join("applications").join(FILE_NAME)
    }

    /// Electron's `.deb` (its own menu entry), or its AppImage, whose entry
    /// outlives it: that one counts only while the file it runs is there.
    pub fn electron_installed(root: &Path, data_home: &Path) -> bool {
        if root.join("usr/share/applications/hiday.desktop").exists() {
            return true;
        }
        let Ok(entry) = std::fs::read_to_string(data_home.join("applications").join(ELECTRON_FILE_NAME)) else { return false };
        entry.lines().find_map(|l| l.strip_prefix("Exec=")).and_then(exec_path).is_some_and(|p| Path::new(&p).exists())
    }

    /// The program an Exec line runs, quoted or not.
    fn exec_path(exec: &str) -> Option<String> {
        match exec.strip_prefix('"') {
            Some(quoted) => quoted.split('"').next().map(str::to_owned),
            None => exec.split_whitespace().next().map(str::to_owned),
        }
    }

    pub fn entry(executable: &Path) -> String {
        [
            MARKER,
            "[Desktop Entry]",
            "Type=Application",
            "Name=Hi Day (Rust preview)",
            // %U passes the link on; without it some desktops won't open one.
            &format!("Exec={} %U", crate::autostart::quote(&executable.to_string_lossy())),
            "Terminal=false",
            "StartupWMClass=hiday-rs",
            // Out of the menus only: the link still finds it.
            "NoDisplay=true",
            "MimeType=x-scheme-handler/hiday;",
            "",
        ]
        .join("\n")
    }

    /// Whether anything changed. Idempotent: an AppImage that updated itself
    /// may be at a new path.
    pub fn claim(data_home: &Path, executable: &Path) -> std::io::Result<bool> {
        let (path, wanted) = (file_path(data_home), entry(executable));
        if std::fs::read_to_string(&path).is_ok_and(|current| current == wanted) {
            return Ok(false);
        }
        std::fs::create_dir_all(data_home.join("applications"))?;
        crate::write_atomic(&path, wanted.as_bytes())?;
        Ok(true)
    }

    /// Takes back only an entry of ours (the marker).
    pub fn release(data_home: &Path) -> bool {
        let path = file_path(data_home);
        std::fs::read_to_string(&path).is_ok_and(|c| c.starts_with(MARKER)) && std::fs::remove_file(path).is_ok()
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn claims_the_link_once_and_keeps_the_path_current() {
            let home = tempfile::tempdir().unwrap();
            assert!(claim(home.path(), Path::new("/home/a/My Apps/hiday-rs.AppImage")).unwrap());
            let written = std::fs::read_to_string(file_path(home.path())).unwrap();
            assert!(written.contains("Exec=\"/home/a/My Apps/hiday-rs.AppImage\" %U\n"));
            assert!(written.contains("MimeType=x-scheme-handler/hiday;\n"));
            assert!(!claim(home.path(), Path::new("/home/a/My Apps/hiday-rs.AppImage")).unwrap(), "nothing to do again");
            assert!(claim(home.path(), Path::new("/opt/hiday-rs/hiday")).unwrap());
        }

        #[test]
        fn electron_keeps_the_link_wherever_it_is_installed() {
            let (root, home) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
            assert!(!electron_installed(root.path(), home.path()));
            // Its AppImage, there and then deleted.
            let appimage = root.path().join("Hi Day.AppImage");
            std::fs::write(&appimage, b"").unwrap();
            let apps = home.path().join("applications");
            std::fs::create_dir_all(&apps).unwrap();
            std::fs::write(apps.join(ELECTRON_FILE_NAME), format!("[Desktop Entry]\nExec=\"{}\" --no-sandbox %U\n", appimage.display())).unwrap();
            assert!(electron_installed(root.path(), home.path()));
            std::fs::remove_file(&appimage).unwrap();
            assert!(!electron_installed(root.path(), home.path()));
            // Its package.
            std::fs::create_dir_all(root.path().join("usr/share/applications")).unwrap();
            std::fs::write(root.path().join("usr/share/applications/hiday.desktop"), "").unwrap();
            assert!(electron_installed(root.path(), home.path()));
        }

        #[test]
        fn releasing_never_removes_an_entry_that_isnt_ours() {
            let home = tempfile::tempdir().unwrap();
            assert!(!release(home.path()));
            std::fs::create_dir_all(home.path().join("applications")).unwrap();
            std::fs::write(file_path(home.path()), "[Desktop Entry]\nExec=other\n").unwrap();
            assert!(!release(home.path()));
            claim(home.path(), Path::new("/opt/hiday-rs/hiday")).unwrap();
            assert!(release(home.path()));
            assert!(!file_path(home.path()).exists());
        }
    }
}
