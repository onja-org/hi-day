//! Why website tracking is off on Linux, worked out on the machine itself:
//! the Electron agent's `a11y-diagnosis.ts` and `a11y-recovery.ts`.
//!
//! The side-car's message lands on the web Devices page, and for most people
//! that page is the only place anyone sees it. The person being tracked is
//! rarely someone who can open a terminal. One fixed message ("install
//! at-spi2-core") was given for causes that need different fixes: an
//! AppImage on a machine without the package, a `.deb` update whose
//! dependency step never finished, a package installed but not picked up.
//! These are the same checks, read from files any user can read, so the
//! Devices page can say which one it is.
//!
//! Only run when the bus couldn't be reached, and only again when retrying.
//! Never tells anyone to switch on `toolkit-accessibility`: it isn't what
//! makes a browser expose its address bar, and the person being tracked can
//! turn it back off, so nothing may depend on it.

use std::path::Path;

/// The server rejects a heartbeat whose detail is longer.
pub const MAX_DETAIL_CHARS: usize = 500;
const PACKAGE: &str = "at-spi2-core";
/// This agent's own `.deb` (the Electron one is `hiday`).
const HI_DAY_PACKAGE: &str = "hiday-rs";
const DPKG_STATUS: &str = "/var/lib/dpkg/status";
const SERVICE_FILE: &str = "dbus-1/services/org.a11y.Bus.service";
/// `/proc/<pid>/comm` holds at most 15 characters of the name.
const LAUNCHER_COMM: &str = "at-spi-bus-laun";
const INSTALLED: &str = "install ok installed";

/// Where at-spi2-core installs the program that runs the accessibility bus.
pub const LAUNCHER_PATHS: [&str; 4] = [
    "/usr/libexec/at-spi-bus-launcher",
    "/usr/lib/at-spi2-core/at-spi-bus-launcher",
    "/usr/libexec/at-spi2-core/at-spi-bus-launcher",
    "/usr/lib/at-spi2/at-spi-bus-launcher",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Install {
    AppImage,
    Deb,
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Package {
    /// No dpkg on this machine: the package can't be looked up at all.
    NoDpkg,
    NotInstalled,
    /// dpkg's `Status:` ("install ok installed", "install ok unpacked", …).
    Status { status: String, version: Option<String> },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Facts {
    pub install: Install,
    pub package: Package,
    /// `org.a11y.Bus.service` in any D-Bus services directory.
    pub service_file: bool,
    /// An `at-spi-bus-launcher` process is running (any user's).
    pub launcher_running: bool,
}

/// Where the facts come from, so tests can stand in for the machine.
pub struct Sources<'a> {
    pub env: &'a dyn Fn(&str) -> Option<String>,
    pub read_file: &'a dyn Fn(&Path) -> Option<String>,
    pub exists: &'a dyn Fn(&Path) -> bool,
    pub process_names: &'a dyn Fn() -> Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
struct DpkgEntry {
    status: String,
    version: Option<String>,
}

/// The entry dpkg keeps for one package. A multi-arch package can have one
/// stanza per architecture; an installed one wins over a leftover.
fn find_dpkg_entry(status_file: &str, name: &str) -> Option<DpkgEntry> {
    let field = |stanza: &str, key: &str| stanza.lines().find_map(|l| l.strip_prefix(key)).map(|v| v.trim().to_owned());
    let mut found = None;
    for stanza in status_file.split("\n\n") {
        if field(stanza, "Package: ").as_deref() != Some(name) {
            continue;
        }
        let entry = DpkgEntry { status: field(stanza, "Status: ").unwrap_or_else(|| "unknown".into()), version: field(stanza, "Version: ") };
        if entry.status == INSTALLED {
            return Some(entry);
        }
        found.get_or_insert(entry);
    }
    found
}

fn service_directories(env: &dyn Fn(&str) -> Option<String>) -> Vec<String> {
    let data_dirs = env("XDG_DATA_DIRS").filter(|v| !v.is_empty()).unwrap_or_else(|| "/usr/local/share:/usr/share".into());
    let mut dirs: Vec<String> = Vec::new();
    for dir in data_dirs.split(':').chain(["/usr/share"]) {
        if !dir.is_empty() && !dirs.iter().any(|d| d == dir) {
            dirs.push(dir.to_owned());
        }
    }
    dirs
}

pub fn read_facts(sources: &Sources) -> Facts {
    let dpkg = (sources.read_file)(Path::new(DPKG_STATUS));
    let hi_day = dpkg.as_deref().and_then(|d| find_dpkg_entry(d, HI_DAY_PACKAGE));
    // AppImage's runtime sets this, and the side-car inherits the app's env.
    let install = if (sources.env)("APPIMAGE").is_some() {
        Install::AppImage
    } else if hi_day.is_some_and(|e| e.status == INSTALLED) {
        Install::Deb
    } else {
        Install::Unknown
    };
    let package = match dpkg.as_deref() {
        None => Package::NoDpkg,
        Some(d) => match find_dpkg_entry(d, PACKAGE) {
            None => Package::NotInstalled,
            Some(e) => Package::Status { status: e.status, version: e.version },
        },
    };
    Facts {
        install,
        package,
        service_file: service_directories(sources.env).iter().any(|dir| (sources.exists)(&Path::new(dir).join(SERVICE_FILE))),
        launcher_running: (sources.process_names)().iter().any(|n| n.starts_with(LAUNCHER_COMM)),
    }
}

/// This machine's facts.
pub fn read_system_facts() -> Facts {
    let process_names = || -> Vec<String> {
        let Ok(entries) = std::fs::read_dir("/proc") else { return Vec::new() };
        entries
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().bytes().all(|b| b.is_ascii_digit()))
            .filter_map(|e| std::fs::read_to_string(e.path().join("comm")).ok())
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty())
            .collect()
    };
    read_facts(&Sources {
        env: &|key| std::env::var(key).ok(),
        read_file: &|path| std::fs::read_to_string(path).ok(),
        exists: &|path| path.exists(),
        process_names: &process_names,
    })
}

/// `org.a11y.Bus` is D-Bus *activatable* (asking for its address starts
/// `at-spi-bus-launcher` on demand), so an unknown name means no session
/// service file for it, which on its own doesn't say why.
pub fn service_missing(error: &str) -> bool {
    ["ServiceUnknown", "NameHasNoOwner", "not provided by any .service files"].iter().any(|w| error.contains(w))
}

/// No session bus at all: nothing on it could be reached, a11y included.
fn session_bus_unreachable(error: &str) -> bool {
    let lower = error.to_lowercase();
    ["dbus_session_bus_address", "session bus", "enoent", "econnrefused", "connection refused", "no such file"].iter().any(|w| lower.contains(w))
}

/// The D-Bus error name when there is one, else the message's first line.
fn short_error(error: &str) -> String {
    if let Some(rest) = error.strip_prefix("org.freedesktop.DBus.Error.") {
        return rest.split([':', ' ']).next().unwrap_or(rest).to_owned();
    }
    let first = error.lines().next().unwrap_or("").trim();
    if first.chars().count() > 120 {
        format!("{}…", first.chars().take(119).collect::<String>())
    } else {
        first.to_owned()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PackageState {
    Installed,
    Partial,
    Absent,
}

/// dpkg's three-word status read as what it means here. Removed packages
/// leave a record ("deinstall ok config-files"), and an install cut short
/// (a `.deb` update whose dependency step never ran) stops at "install ok
/// unpacked" or "half-configured".
fn package_state(status: &str) -> PackageState {
    if status == INSTALLED {
        PackageState::Installed
    } else if status.ends_with("not-installed") || status.ends_with("config-files") || !status.starts_with("install") {
        PackageState::Absent
    } else {
        PackageState::Partial
    }
}

fn headline(error: &str, facts: &Facts) -> String {
    let off = "Website tracking is off: ";
    if session_bus_unreachable(error) {
        return format!(
            "{off}the desktop session bus could not be reached. This usually means Hi Day was started outside the desktop session. \
             Quit it and open it again from the applications menu."
        );
    }
    if !service_missing(error) {
        return format!("{off}the accessibility service could not be reached. Sign out and back in; if it persists, report this.");
    }
    // The side-car keeps retrying, so nobody has to restart anything after.
    let by_itself = "and website tracking turns on by itself within a minute.";
    let started_itself = "Hi Day tried starting it itself and keeps retrying; if it stays off, sign out and back in.";
    let (status, state) = match &facts.package {
        Package::NoDpkg => {
            return if facts.service_file {
                format!("{off}the accessibility service (at-spi2-core) is installed but this session can't start it. {started_itself}")
            } else {
                format!("{off}the accessibility service (at-spi2-core) is not installed. Install it with the system's package manager {by_itself}")
            };
        }
        Package::NotInstalled => ("", PackageState::Absent),
        Package::Status { status, .. } => (status.as_str(), package_state(status)),
    };
    match state {
        PackageState::Absent if facts.install == Install::AppImage => format!(
            "{off}at-spi2-core is not installed, and the AppImage version of Hi Day can't install it. Install Hi Day from the .deb package \
             instead (it adds at-spi2-core), or run `sudo apt install at-spi2-core`, {by_itself}"
        ),
        PackageState::Absent => {
            format!("{off}at-spi2-core is not installed. Run `sudo apt install at-spi2-core` (or reinstall Hi Day from the .deb package), {by_itself}")
        }
        PackageState::Partial => format!("{off}at-spi2-core is only partly installed (\"{status}\"). Run `sudo apt-get install -f`, {by_itself}"),
        PackageState::Installed if !facts.service_file => format!(
            "{off}at-spi2-core is installed but its service file (org.a11y.Bus.service) is missing. Run `sudo apt install --reinstall at-spi2-core`, {by_itself}"
        ),
        PackageState::Installed => format!("{off}at-spi2-core is installed but this session can't start it. {started_itself}"),
    }
}

fn describe_facts(facts: &Facts, error: &str) -> String {
    let package = match &facts.package {
        Package::NoDpkg => "no dpkg".to_owned(),
        Package::NotInstalled => "not installed".to_owned(),
        Package::Status { status, version } => [Some(status.as_str()), version.as_deref()].into_iter().flatten().collect::<Vec<_>>().join(" "),
    };
    let install = match facts.install {
        Install::AppImage => "appimage",
        Install::Deb => "deb",
        Install::Unknown => "unknown",
    };
    let yes = |b: bool| if b { "yes" } else { "no" };
    format!(
        "[install: {install}; at-spi2-core: {package}; service file: {}; launcher running: {}; error: {}]",
        yes(facts.service_file),
        yes(facts.launcher_running),
        short_error(error)
    )
}

/// One line for the Devices page: what to do, then the facts it was decided
/// from, so a case none of these covers can still be worked out remotely.
/// Within what the server accepts: a longer detail gets the whole heartbeat
/// rejected, and the device would read as offline.
pub fn diagnose(error: &str, facts: &Facts) -> String {
    let detail = format!("{} {}", headline(error, facts), describe_facts(facts, error));
    if detail.chars().count() > MAX_DETAIL_CHARS {
        format!("{}…", detail.chars().take(MAX_DETAIL_CHARS - 1).collect::<String>())
    } else {
        detail
    }
}

pub fn find_launcher(exists: &dyn Fn(&Path) -> bool) -> Option<&'static str> {
    LAUNCHER_PATHS.into_iter().find(|p| exists(Path::new(p)))
}

/// Start the accessibility bus ourselves when the session can't: when the
/// name is unknown but the program is on disk (the session's service file
/// missing or unseen, the user unit not loaded), nothing else will ever
/// start it. Only then, and only once the launcher is known not to be
/// running: a second would find the name taken and exit.
pub fn should_start_launcher(error: &str, facts: &Facts, launcher: Option<&str>) -> bool {
    launcher.is_some() && !facts.launcher_running && service_missing(error)
}

/// In its own process group, so the bus belongs to the session rather than
/// to Hi Day: other apps' accessibility (screen readers too) keeps working
/// after Hi Day quits, as when the desktop starts it.
#[cfg(unix)]
pub fn start_launcher(path: &str) {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    match Command::new(path).arg("--launch-immediately").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0).spawn() {
        Ok(mut child) => {
            eprintln!("[linux-resolver] started {path}");
            // Reaped if it ever exits while we're here.
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        Err(e) => eprintln!("[linux-resolver] could not start {path}: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const UNKNOWN: &str = "org.freedesktop.DBus.Error.ServiceUnknown: The name org.a11y.Bus was not provided by any .service files";

    fn facts(package: Package, install: Install, service_file: bool) -> Facts {
        Facts { install, package, service_file, launcher_running: false }
    }

    fn installed() -> Package {
        Package::Status { status: INSTALLED.into(), version: Some("2.36.0-2".into()) }
    }

    #[test]
    fn reads_dpkg_the_service_file_and_the_launcher_from_the_machine() {
        let dpkg = "Package: at-spi2-core\nStatus: deinstall ok config-files\nArchitecture: i386\n\n\
                    Package: at-spi2-core\nStatus: install ok installed\nVersion: 2.36.0-2\n\n\
                    Package: hiday-rs\nStatus: install ok installed\nVersion: 0.0.1\n";
        let got = read_facts(&Sources {
            env: &|_| None,
            read_file: &|p| (p == Path::new(DPKG_STATUS)).then(|| dpkg.to_owned()),
            exists: &|p| p == Path::new("/usr/share/dbus-1/services/org.a11y.Bus.service"),
            process_names: &|| vec!["bash".into(), "at-spi-bus-laun".into()],
        });
        assert_eq!(got, Facts { install: Install::Deb, package: installed(), service_file: true, launcher_running: true });
        let appimage = read_facts(&Sources {
            env: &|k| (k == "APPIMAGE").then(|| "/home/me/Hi_Day.AppImage".into()),
            read_file: &|_| None,
            exists: &|_| false,
            process_names: &Vec::new,
        });
        assert_eq!(appimage, Facts { install: Install::AppImage, package: Package::NoDpkg, service_file: false, launcher_running: false });
    }

    #[test]
    fn says_which_fix_each_cause_needs() {
        let absent_appimage = diagnose(UNKNOWN, &facts(Package::NotInstalled, Install::AppImage, false));
        assert!(absent_appimage.contains("the AppImage version of Hi Day can't install it"), "{absent_appimage}");
        assert!(diagnose(UNKNOWN, &facts(Package::NotInstalled, Install::Deb, false)).contains("Run `sudo apt install at-spi2-core`"));
        let partial = Package::Status { status: "install ok unpacked".into(), version: None };
        assert!(diagnose(UNKNOWN, &facts(partial, Install::Deb, true)).contains("`sudo apt-get install -f`"));
        let removed = Package::Status { status: "deinstall ok config-files".into(), version: None };
        assert!(diagnose(UNKNOWN, &facts(removed, Install::Deb, false)).contains("is not installed"));
        assert!(diagnose(UNKNOWN, &facts(installed(), Install::Deb, false)).contains("service file (org.a11y.Bus.service) is missing"));
        assert!(diagnose(UNKNOWN, &facts(installed(), Install::Deb, true)).contains("Hi Day tried starting it itself"));
        assert!(diagnose(UNKNOWN, &facts(Package::NoDpkg, Install::Unknown, false)).contains("Install it with the system's package manager"));
        assert!(diagnose("I/O error: No such file or directory (os error 2)", &facts(installed(), Install::Deb, true))
            .contains("session bus could not be reached"));
        assert!(diagnose("org.freedesktop.DBus.Error.AccessDenied: nope", &facts(installed(), Install::Deb, true))
            .contains("could not be reached. Sign out and back in"));
    }

    #[test]
    fn ends_with_the_facts_and_stays_within_what_the_server_accepts() {
        let line = diagnose(UNKNOWN, &facts(installed(), Install::Deb, true));
        assert!(
            line.ends_with("[install: deb; at-spi2-core: install ok installed 2.36.0-2; service file: yes; launcher running: no; error: ServiceUnknown]"),
            "{line}"
        );
        let long = format!("{}\nsecond line", "x".repeat(2000));
        let capped = diagnose(&long, &facts(Package::NoDpkg, Install::AppImage, false));
        // The error's first line alone, cut to 120 characters.
        assert!(capped.chars().count() <= MAX_DETAIL_CHARS && capped.ends_with("…]") && !capped.contains("second line"), "{capped}");
    }

    #[test]
    fn starts_the_launcher_only_for_an_unknown_name_with_none_running() {
        let f = facts(installed(), Install::Deb, false);
        let path = find_launcher(&|p| p == Path::new("/usr/lib/at-spi2-core/at-spi-bus-launcher"));
        assert_eq!(path, Some("/usr/lib/at-spi2-core/at-spi-bus-launcher"));
        assert!(should_start_launcher(UNKNOWN, &f, path));
        assert!(!should_start_launcher(UNKNOWN, &Facts { launcher_running: true, ..f.clone() }, path));
        assert!(!should_start_launcher("org.freedesktop.DBus.Error.AccessDenied: nope", &f, path));
        assert!(!should_start_launcher(UNKNOWN, &f, None));
    }
}
