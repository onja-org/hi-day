//! Making browsers readable — the counterparts of
//! `resolvers/linux/browser-activation.ts` and `blind-browsers.ts`.
//!
//! A browser builds its accessibility tree at launch, so each browser's
//! `.desktop` launcher is shadowed by a user-level copy that starts it with
//! `--force-renderer-accessibility=basic` (Chromium) and
//! `GNOME_ACCESSIBILITY=1` (Firefox) — no desktop setting changes, and
//! nothing has to know which family a browser is. Browsers are found by
//! declaring an http handler, not by a list.
//!
//! A browser already running without the flag (opened before the first
//! sweep, from a web-app shortcut, a terminal…) stays "blind": nothing it
//! shows is readable until it's fully closed and reopened. Those are found
//! from each process's own command line, which is the one signal that
//! survives snap and flatpak wrappers.
#![cfg(target_os = "linux")]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const ENV_NAME: &str = "GNOME_ACCESSIBILITY";
const ENV_ASSIGNMENT: &str = "GNOME_ACCESSIBILITY=1";
pub const ACTIVATION_FLAG: &str = "--force-renderer-accessibility=basic";
const FLATPAK_ENV_OPTION: &str = "--env=GNOME_ACCESSIBILITY=1";
/// Same marker as the Electron agent writes, so each recognizes the
/// other's overrides instead of stacking a second set.
pub const ACTIVATION_MARKER: &str = "# Written by Hi Day to enable website tracking.";
const LEGACY_ACTIVATION_MARKERS: [&str; 1] = ["# Written by Workforce Monitor to enable website tracking."];

pub fn is_own_override(contents: &str) -> bool {
    contents.contains(ACTIVATION_MARKER) || LEGACY_ACTIVATION_MARKERS.iter().any(|m| contents.contains(m))
}

pub fn is_browser_entry(contents: &str) -> bool {
    contents.lines().any(|l| l.starts_with("MimeType=") && l.contains("x-scheme-handler/http"))
}

/// Exec tokens: quoted strings stay whole.
fn tokenize(value: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut chars = value.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
            continue;
        }
        let mut token = String::new();
        if c == '"' {
            token.push(chars.next().unwrap_or('"'));
            for c in chars.by_ref() {
                token.push(c);
                if c == '"' {
                    break;
                }
            }
        } else {
            while let Some(&c) = chars.peek() {
                if c.is_whitespace() {
                    break;
                }
                token.push(c);
                chars.next();
            }
        }
        tokens.push(token);
    }
    tokens
}

fn is_env_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else { return false };
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// One Exec value with both levers applied; idempotent.
pub fn activate_exec(value: &str) -> String {
    let tokens = tokenize(value);
    if tokens.is_empty() {
        return value.to_owned();
    }
    let mut stripped: Vec<String> = tokens
        .into_iter()
        .filter(|t| t != ACTIVATION_FLAG && t != FLATPAK_ENV_OPTION && !t.starts_with(&format!("{ENV_NAME}=")))
        .collect();
    if stripped.first().is_some_and(|t| t == "env") && stripped.len() > 1 && !is_env_assignment(&stripped[1]) {
        stripped.remove(0);
    }
    if stripped.is_empty() {
        return value.to_owned();
    }
    let mut exec_index = 0;
    if stripped[0] == "env" {
        exec_index = 1;
        while exec_index < stripped.len() && is_env_assignment(&stripped[exec_index]) {
            exec_index += 1;
        }
    }
    if exec_index >= stripped.len() {
        return value.to_owned();
    }
    // Flatpak: the flag goes to the app, and the variable through flatpak's
    // own --env — a shell variable never enters the sandbox, and flatpak
    // itself refuses an unknown option (Opera stopped launching at all).
    let is_flatpak = stripped[exec_index].rsplit('/').next() == Some("flatpak") && stripped[exec_index + 1..].iter().any(|t| t == "run");
    if is_flatpak {
        let run = exec_index + 1 + stripped[exec_index + 1..].iter().position(|t| t == "run").unwrap_or(0);
        let mut app_id = run + 1;
        while app_id < stripped.len() && stripped[app_id].starts_with('-') {
            app_id += 1;
        }
        if app_id >= stripped.len() {
            return stripped.join(" ");
        }
        let mut out = stripped.clone();
        out.insert(app_id + 1, ACTIVATION_FLAG.to_owned());
        out.insert(run + 1, FLATPAK_ENV_OPTION.to_owned());
        return out.join(" ");
    }
    let mut out = stripped.clone();
    out.insert(exec_index + 1, ACTIVATION_FLAG.to_owned());
    if stripped[0] == "env" {
        out.insert(1, ENV_ASSIGNMENT.to_owned());
    } else {
        out.insert(0, ENV_ASSIGNMENT.to_owned());
        out.insert(0, "env".to_owned());
    }
    out.join(" ")
}

/// A whole entry: every Exec line (desktop actions too, so "New Private
/// Window" is covered), the marker added once.
pub fn activate_entry(contents: &str) -> String {
    let body = contents
        .split('\n')
        .map(|l| l.trim_end_matches('\r'))
        .map(|l| match l.strip_prefix("Exec=") {
            Some(v) => format!("Exec={}", activate_exec(v)),
            None => l.to_owned(),
        })
        .collect::<Vec<_>>()
        .join("\n");
    if is_own_override(contents) { body } else { format!("{ACTIVATION_MARKER}\n{body}") }
}

fn exec_lines(contents: &str) -> Vec<&str> {
    contents.lines().filter(|l| l.starts_with("Exec=")).collect()
}

/// XDG_DATA_DIRS first, the user's own directory last (it wins).
pub fn application_dirs(data_dirs: Option<&str>, data_home: &Path) -> Vec<PathBuf> {
    data_dirs
        .unwrap_or("/usr/local/share/:/usr/share/")
        .split(':')
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .chain(std::iter::once(data_home.to_path_buf()))
        .map(|d| d.join("applications"))
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub file_name: String,
    pub contents: String,
}

/// Browsers' entries across `dirs`, a later directory winning (XDG
/// precedence); never our own overrides.
pub fn discover(dirs: &[PathBuf]) -> Vec<Entry> {
    let mut found = BTreeMap::new();
    for dir in dirs {
        let Ok(read) = fs::read_dir(dir) else { continue };
        for item in read.flatten() {
            let file_name = item.file_name().to_string_lossy().into_owned();
            if !file_name.ends_with(".desktop") {
                continue;
            }
            let Ok(contents) = fs::read_to_string(item.path()) else { continue };
            if is_own_override(&contents) || !is_browser_entry(&contents) {
                continue;
            }
            found.insert(file_name.clone(), Entry { file_name, contents });
        }
    }
    found.into_values().collect()
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Created,
    Rewritten,
    /// Already activated with the same commands (a vendor update that
    /// changed no Exec line leaves it alone).
    Unchanged,
    Failed(String),
}

pub struct Environment {
    pub data_dirs: Option<String>,
    pub data_home: PathBuf,
}

impl Environment {
    pub fn from_process() -> Self {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        Self {
            data_dirs: std::env::var("XDG_DATA_DIRS").ok(),
            data_home: std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".local/share")),
        }
    }

    fn target(&self) -> PathBuf {
        self.data_home.join("applications")
    }

    fn entries(&self) -> Vec<Entry> {
        let target = self.target();
        discover(&application_dirs(self.data_dirs.as_deref(), &self.data_home).into_iter().filter(|d| *d != target).collect::<Vec<_>>())
    }
}

/// The sweep: one override per browser in the user's applications
/// directory, under the vendor entry's own file name. Safe to run at every
/// start. `write: false` only reports what it would do.
pub fn activate(env: &Environment, write: bool) -> Vec<(String, Outcome)> {
    let target = env.target();
    env.entries()
        .into_iter()
        .map(|entry| {
            let path = target.join(&entry.file_name);
            let desired = activate_entry(&entry.contents);
            let existing = fs::read_to_string(&path).ok();
            let outcome = match &existing {
                Some(e) if exec_lines(e) == exec_lines(&desired) => Outcome::Unchanged,
                _ if !write => if existing.is_some() { Outcome::Rewritten } else { Outcome::Created },
                _ => match fs::create_dir_all(&target).and_then(|_| fs::write(&path, &desired)) {
                    Ok(()) if existing.is_some() => Outcome::Rewritten,
                    Ok(()) => Outcome::Created,
                    Err(e) => Outcome::Failed(e.to_string()),
                },
            };
            (entry.file_name, outcome)
        })
        .collect()
}

// --- Blind browsers -------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Process {
    pub pid: u32,
    pub command: String,
    pub cmdline: Vec<String>,
    pub executable: String,
}

const FILENAME_NOISE: [&str; 10] = ["com", "org", "desktop", "google", "microsoft", "mozilla", "stable", "browser", "www", "app"];
const HELPER_WORDS: [&str; 8] = ["crashpad", "crashrepo", "handler", "zygote", "sandbox", "helper", "updater", "native"];

/// Words from browsers' entry names that name a browser ("chrome",
/// "firefox", "edge") — vendor and packaging words dropped.
pub fn browser_tokens(file_names: &[String]) -> Vec<String> {
    let mut tokens = Vec::new();
    for name in file_names {
        for part in name.trim_end_matches(".desktop").split(['.', '_', '-', ' ']) {
            let token = part.to_lowercase();
            if token.len() > 3 && !FILENAME_NOISE.contains(&token.as_str()) && !tokens.contains(&token) {
                tokens.push(token);
            }
        }
    }
    tokens
}

pub fn is_browser_process(p: &Process, tokens: &[String]) -> bool {
    let binary = p.executable.rsplit('/').next().unwrap_or("").to_lowercase();
    !HELPER_WORDS.iter().any(|w| binary.contains(w)) && tokens.iter().any(|t| binary.contains(t.as_str()))
}

/// Main browser processes started without the flag. Children (a tab's
/// renderer, Firefox's `-contentproc`) and extension native-messaging
/// hosts are never browsers of their own.
pub fn select_blind(processes: &[Process], tokens: &[String]) -> Vec<Process> {
    let flag_name = ACTIVATION_FLAG.split('=').next().unwrap_or(ACTIVATION_FLAG);
    processes
        .iter()
        .filter(|p| is_browser_process(p, tokens))
        .filter(|p| !p.cmdline.iter().any(|a| a.starts_with("--type=") || a.starts_with("-contentproc") || a.starts_with("chrome-extension://")))
        .filter(|p| !p.cmdline.iter().any(|a| a.starts_with(flag_name)))
        .cloned()
        .collect()
}

fn read_processes() -> Vec<Process> {
    let Ok(dir) = fs::read_dir("/proc") else { return Vec::new() };
    dir.flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|pid| {
            let base = PathBuf::from(format!("/proc/{pid}"));
            let command = fs::read_to_string(base.join("comm")).ok()?.trim().to_owned();
            let cmdline: Vec<String> = String::from_utf8_lossy(&fs::read(base.join("cmdline")).ok()?)
                .split(['\0', ' '])
                .filter(|a| !a.is_empty())
                .map(str::to_owned)
                .collect();
            let executable = fs::read_link(base.join("exe")).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| cmdline.first().cloned().unwrap_or_default());
            (!cmdline.is_empty()).then_some(Process { pid, command, cmdline, executable })
        })
        .collect()
}

/// Display names of the browsers running blind right now ("Chrome").
pub fn blind_browser_names(env: &Environment) -> Vec<String> {
    let tokens = browser_tokens(&env.entries().into_iter().map(|e| e.file_name).collect::<Vec<_>>());
    if tokens.is_empty() {
        return Vec::new();
    }
    let mut names: Vec<String> = select_blind(&read_processes(), &tokens)
        .into_iter()
        .map(|p| {
            let mut c = p.command.chars();
            c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
        })
        .collect();
    names.dedup();
    names
}

#[cfg(test)]
mod tests {
    //! From `browser-activation.spec.ts` and `blind-browsers.spec.ts`.
    use super::*;

    const BRAVE: &str = "[Desktop Entry]\nName=Brave Web Browser\nExec=/snap/bin/brave %U\nStartupWMClass=brave-browser\nMimeType=text/html;x-scheme-handler/http;\n\n[Desktop Action new-window]\nExec=/snap/bin/brave\n\n[Desktop Action new-private-window]\nExec=/snap/bin/brave --incognito\n";
    const EDITOR: &str = "[Desktop Entry]\nName=Text Editor\nExec=gedit %U\nMimeType=text/plain;\n";

    #[test]
    fn browsers_are_found_by_their_http_handler() {
        assert!(is_browser_entry(BRAVE));
        assert!(!is_browser_entry(EDITOR));
    }

    #[test]
    fn exec_rewrites() {
        assert_eq!(activate_exec("/snap/bin/brave %U"), format!("env GNOME_ACCESSIBILITY=1 /snap/bin/brave {ACTIVATION_FLAG} %U"));
        let chrome = activate_exec("/usr/bin/google-chrome-stable %U");
        assert!(chrome.ends_with("%U") && chrome.find(ACTIVATION_FLAG) < chrome.find("%U"));
        assert_eq!(activate_exec("/snap/bin/brave --incognito"), format!("env GNOME_ACCESSIBILITY=1 /snap/bin/brave {ACTIVATION_FLAG} --incognito"));
        let once = activate_exec("/snap/bin/brave %U");
        assert_eq!(activate_exec(&once), once, "idempotent");
        let firefox = activate_exec("env MOZ_ENABLE_WAYLAND=1 /snap/bin/firefox %u");
        assert_eq!(firefox, format!("env GNOME_ACCESSIBILITY=1 MOZ_ENABLE_WAYLAND=1 /snap/bin/firefox {ACTIVATION_FLAG} %u"));
        assert_eq!(activate_exec(&firefox), firefox);
        assert_eq!(activate_exec(""), "");
    }

    #[test]
    fn flatpak_launchers() {
        let opera = activate_exec("/usr/bin/flatpak run --branch=stable --arch=x86_64 com.opera.Opera %U");
        let t: Vec<&str> = opera.split(' ').collect();
        let pos = |s: &str| t.iter().position(|x| *x == s).unwrap();
        assert!(pos(ACTIVATION_FLAG) > pos("com.opera.Opera"));
        assert_ne!(t[pos("/usr/bin/flatpak") + 1], ACTIVATION_FLAG);
        let simple = activate_exec("/usr/bin/flatpak run com.opera.Opera %U");
        assert!(simple.contains(FLATPAK_ENV_OPTION) && !simple.starts_with("env "));
        let t: Vec<&str> = simple.split(' ').collect();
        let pos = |s: &str| t.iter().position(|x| *x == s).unwrap();
        assert!(pos(FLATPAK_ENV_OPTION) > pos("run") && pos(FLATPAK_ENV_OPTION) < pos("com.opera.Opera"));
        assert_eq!(activate_exec(&simple), simple, "idempotent");
        let forwarding = activate_exec("/usr/bin/flatpak run --branch=stable --command=opera --file-forwarding com.opera.Opera @@u %U @@");
        let t: Vec<&str> = forwarding.split(' ').collect();
        let pos = |s: &str| t.iter().position(|x| *x == s).unwrap();
        for option in ["--branch=stable", "--command=opera", "--file-forwarding"] {
            assert!(pos(option) < pos("com.opera.Opera"));
        }
        assert!(pos("@@u") > pos(ACTIVATION_FLAG));
    }

    #[test]
    fn whole_entries() {
        let activated = activate_entry(BRAVE);
        let execs = exec_lines(&activated);
        assert_eq!(execs.len(), 3);
        assert!(execs.iter().all(|l| l.contains(ACTIVATION_FLAG) && l.contains(ENV_ASSIGNMENT)));
        for kept in ["StartupWMClass=brave-browser", "MimeType=text/html;x-scheme-handler/http;", "[Desktop Action new-private-window]"] {
            assert!(activated.contains(kept));
        }
        assert!(activated.contains(ACTIVATION_MARKER));
        let legacy = activate_entry(&format!("{}\n{BRAVE}", LEGACY_ACTIVATION_MARKERS[0]));
        assert!(!legacy.contains(ACTIVATION_MARKER) && legacy.contains(LEGACY_ACTIVATION_MARKERS[0]));
    }

    fn env_in(dir: &Path) -> Environment {
        Environment { data_dirs: Some(dir.join("system").to_string_lossy().into_owned()), data_home: dir.join("home") }
    }

    #[test]
    fn the_sweep_writes_overrides_and_is_safe_to_rerun() {
        let dir = tempfile::tempdir().unwrap();
        let system = dir.path().join("system/applications");
        fs::create_dir_all(&system).unwrap();
        fs::write(system.join("brave.desktop"), BRAVE).unwrap();
        fs::write(system.join("gedit.desktop"), EDITOR).unwrap();
        let env = env_in(dir.path());
        assert_eq!(activate(&env, false), vec![("brave.desktop".into(), Outcome::Created)], "a dry run writes nothing");
        assert!(!dir.path().join("home/applications/brave.desktop").exists());
        assert_eq!(activate(&env, true), vec![("brave.desktop".into(), Outcome::Created)]);
        let written = fs::read_to_string(dir.path().join("home/applications/brave.desktop")).unwrap();
        assert!(written.contains(ACTIVATION_MARKER) && written.contains(ACTIVATION_FLAG));
        assert_eq!(activate(&env, true), vec![("brave.desktop".into(), Outcome::Unchanged)]);
        // A vendor update that changes the command is followed.
        fs::write(system.join("brave.desktop"), BRAVE.replace("/snap/bin/brave", "/usr/bin/brave")).unwrap();
        assert_eq!(activate(&env, true), vec![("brave.desktop".into(), Outcome::Rewritten)]);
        // And our own overrides are never read back as vendor entries.
        assert_eq!(env.entries().len(), 1);
    }

    fn chrome(f: impl FnOnce(&mut Process)) -> Process {
        let mut p = Process { pid: 5614, command: "chrome".into(), executable: "/opt/google/chrome/chrome".into(), cmdline: vec!["/opt/google/chrome/chrome".into()] };
        f(&mut p);
        p
    }

    fn tokens() -> Vec<String> {
        browser_tokens(&["google-chrome.desktop".into(), "firefox_firefox.desktop".into(), "com.microsoft.Edge.desktop".into()])
    }

    #[test]
    fn tokens_name_browsers_not_vendors() {
        let t = tokens();
        assert!(t.contains(&"chrome".into()) && t.contains(&"firefox".into()) && t.contains(&"edge".into()));
        assert!(!t.contains(&"google".into()) && !t.contains(&"microsoft".into()));
        assert!(!browser_tokens(&["vivaldi_vivaldi-stable.desktop".into()]).contains(&"stable".into()));
    }

    #[test]
    fn browser_processes() {
        let t = tokens();
        assert!(is_browser_process(&chrome(|_| {}), &t));
        assert!(is_browser_process(&chrome(|p| p.executable = "/snap/firefox/6836/usr/lib/firefox/firefox".into()), &t));
        assert!(!is_browser_process(&chrome(|p| p.executable = "/opt/google/chrome/chrome_crashpad_handler".into()), &t));
        assert!(!is_browser_process(&chrome(|p| p.executable = "/usr/lib/slack/chrome_crashpad_handler".into()), &t));
        assert!(!is_browser_process(&chrome(|p| p.executable = "/usr/share/code/code".into()), &t));
    }

    #[test]
    fn blind_means_a_main_browser_process_without_the_flag() {
        let t = tokens();
        assert_eq!(select_blind(&[chrome(|_| {})], &t).len(), 1);
        assert!(select_blind(&[chrome(|p| p.cmdline.push(ACTIVATION_FLAG.into()))], &t).is_empty());
        assert!(select_blind(&[chrome(|p| p.cmdline.push("--type=renderer".into()))], &t).is_empty());
        let content = chrome(|p| {
            p.executable = "/snap/firefox/8995/usr/lib/firefox/firefox".into();
            p.cmdline = vec![p.executable.clone(), "-contentproc".into()];
        });
        assert!(select_blind(&[content], &t).is_empty());
        let host = chrome(|p| p.cmdline.push("chrome-extension://abc/".into()));
        assert!(select_blind(&[host], &t).is_empty());
    }

    /// `cargo test -p hiday-core -- --ignored activation_plan` on a desktop:
    /// what the sweep would do to the real directories (writes nothing).
    #[test]
    #[ignore]
    fn activation_plan_on_this_machine() {
        let env = Environment::from_process();
        for (file, outcome) in activate(&env, false) {
            println!("{file}: {outcome:?}");
        }
        println!("blind browsers now: {:?}", blind_browser_names(&env));
    }
}
