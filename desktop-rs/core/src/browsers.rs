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

/// Words that can't name a browser. The first group is vendor and
/// packaging vocabulary; the second, infrastructure vocabulary: any entry
/// whose MimeType mentions http contributes tokens, a far wider net than
/// browsers, and one named after a background process once made every
/// `*-daemon` on a GNOME desktop read as a blind browser. "gnome" is ours,
/// not Electron's: GNOME Web's entry is `org.gnome.Epiphany.desktop`, which
/// would make gnome-shell and every other `gnome-*` process a browser.
const FILENAME_NOISE: [&str; 24] = [
    "com", "org", "desktop", "google", "microsoft", "mozilla", "stable", "browser", "www", "app", //
    "daemon", "service", "server", "agent", "session", "shell", "portal", "applet", "indicator", "keyring", "manager",
    "launcher", "settings", "gnome",
];
/// Binaries that are never a browser somebody opened, whatever token
/// matches: a second gate, because the token match has produced false
/// positives before and the next bad token will come from an entry nobody
/// here has seen.
const NEVER_A_BROWSER_WORDS: [&str; 4] = ["daemon", "portald", "indicator", "keyring"];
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
    !HELPER_WORDS.iter().chain(&NEVER_A_BROWSER_WORDS).any(|w| binary.contains(w)) && tokens.iter().any(|t| binary.contains(t.as_str()))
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

/// Every process this user owns. Nobody opens a browser as `avahi` or
/// `rtkit`, and a process this user doesn't own isn't one they could have
/// started from a shortcut — which is the whole claim made about it.
fn read_processes() -> Vec<Process> {
    use std::os::unix::fs::MetadataExt;
    let Ok(dir) = fs::read_dir("/proc") else { return Vec::new() };
    // SAFETY: getuid has no preconditions and can't fail.
    let own_uid = unsafe { libc::getuid() };
    dir.flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|pid| {
            let base = PathBuf::from(format!("/proc/{pid}"));
            if fs::metadata(&base).ok()?.uid() != own_uid {
                return None;
            }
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
    // Not `dedup`: a browser's processes aren't listed next to each other.
    let mut seen = std::collections::HashSet::new();
    names.retain(|n| seen.insert(n.clone()));
    names
}

// --- Restarting blind browsers (browser-restart*.ts, browser-profiles.ts) ------

pub const CHROMIUM_RESTORE_FLAG: &str = "--restore-last-session";
const SHUTDOWN_GRACE: std::time::Duration = std::time::Duration::from_secs(20);
const START_GRACE: std::time::Duration = std::time::Duration::from_secs(10);

pub fn is_gecko(command: &str) -> bool {
    let c = command.to_lowercase();
    ["firefox", "librewolf", "waterfox", "zen"].iter().any(|g| c.contains(g))
}

fn display_name(command: &str) -> String {
    let mut c = command.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq)]
pub struct Restartable {
    pub process: Process,
    pub desktop_file: String,
}

/// The browsers the one-time setup screen is about.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RestartReport {
    pub restartable: Vec<Restartable>,
    /// (display name, what the person has to do)
    pub manual: Vec<(String, String)>,
    pub warnings: Vec<String>,
}

impl RestartReport {
    pub fn is_empty(&self) -> bool {
        self.restartable.is_empty() && self.manual.is_empty()
    }

    /// "Chrome and Brave need restarting once before website tracking can
    /// start. Continue restarts them — save anything unsaved first."
    pub fn message(&self) -> String {
        let mut names: Vec<String> = Vec::new();
        for n in self.restartable.iter().map(|r| display_name(&r.process.command)).chain(self.manual.iter().map(|(n, _)| n.clone())) {
            if !names.contains(&n) {
                names.push(n);
            }
        }
        let restartable = self.restartable.len();
        let mut text = format!("{} {} restarting once before website tracking can start.", list_of(&names), if names.len() > 1 { "need" } else { "needs" });
        if restartable > 0 {
            text.push_str(&format!(" Continue restarts {} — save anything unsaved first.", if restartable > 1 { "them" } else { "it" }));
        }
        text
    }

    pub fn manual_message(&self) -> Option<String> {
        let names: Vec<String> = self.manual.iter().map(|(n, _)| n.clone()).collect();
        (!names.is_empty()).then(|| {
            let many = names.len() > 1;
            format!("{} {} restarting by hand — Continue cannot do {} one.", list_of(&names), if many { "need" } else { "needs" }, if many { "those" } else { "that" })
        })
    }
}

fn list_of(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {last}", init.join(", ")),
    }
}

/// Main browser processes, flag or not.
pub fn select_running(processes: &[Process], tokens: &[String]) -> Vec<Process> {
    processes
        .iter()
        .filter(|p| is_browser_process(p, tokens))
        .filter(|p| !p.cmdline.iter().any(|a| a.starts_with("--type=") || a.starts_with("-contentproc") || a.starts_with("chrome-extension://")))
        .cloned()
        .collect()
}

/// The entry whose name shares the longest word with the process's name.
fn entry_for(command: &str, entries: &[Entry]) -> Option<String> {
    let name = command.to_lowercase();
    entries
        .iter()
        .filter_map(|e| {
            let best = e
                .file_name
                .trim_end_matches(".desktop")
                .to_lowercase()
                .split(['.', '_', '-', ' '])
                .filter(|p| p.len() > 3 && name.contains(*p))
                .map(str::len)
                .max()?;
            Some((best, e.file_name.clone()))
        })
        .max_by_key(|(len, _)| *len)
        .map(|(_, f)| f)
}

/// Firefox reopens its tabs only with `browser.startup.page` = 3.
pub fn firefox_restores_session(prefs: &[String]) -> bool {
    let mut restores = false;
    for contents in prefs {
        for line in contents.lines() {
            let l = line.trim();
            if let Some(rest) = l.strip_prefix("user_pref(").and_then(|r| r.split_once(',')) {
                let key = rest.0.trim().trim_matches(['"', '\'']);
                if key == "browser.startup.page" {
                    restores = rest.1.trim().trim_end_matches(");").trim_end_matches(')').trim() == "3";
                }
            }
        }
    }
    restores
}

fn read_firefox_prefs(home: &Path) -> Vec<String> {
    let roots = [home.join(".mozilla/firefox"), home.join("snap/firefox/common/.mozilla/firefox"), home.join(".var/app/org.mozilla.firefox/.mozilla/firefox")];
    roots
        .iter()
        .filter_map(|r| fs::read_dir(r).ok())
        .flat_map(|d| d.flatten())
        .flat_map(|profile| ["prefs.js", "user.js"].map(|f| fs::read_to_string(profile.path().join(f)).ok()))
        .flatten()
        .collect()
}

/// The browsers open right now, as the setup screen would offer them.
/// Read BEFORE the sweep: once an override lands, every window these
/// processes own has lost its launcher binding.
pub fn find_running(env: &Environment) -> RestartReport {
    let entries = env.entries();
    let tokens = browser_tokens(&entries.iter().map(|e| e.file_name.clone()).collect::<Vec<_>>());
    if tokens.is_empty() {
        return RestartReport::default();
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let firefox_restores = firefox_restores_session(&read_firefox_prefs(&home));
    let mut report = RestartReport::default();
    for p in select_running(&read_processes(), &tokens) {
        match entry_for(&p.command, &entries) {
            None => report.manual.push((display_name(&p.command), format!("Restart {} yourself.", display_name(&p.command)))),
            Some(desktop_file) => {
                if is_gecko(&p.command) && !firefox_restores {
                    let w = format!("{} won't reopen its tabs on its own — use History > Restore Previous Session.", display_name(&p.command));
                    if !report.warnings.contains(&w) {
                        report.warnings.push(w);
                    }
                }
                report.restartable.push(Restartable { process: p, desktop_file });
            }
        }
    }
    report
}

/// A created or rewritten override is what a fresh install looks like:
/// the browsers open right then were just orphaned. Every later launch
/// writes nothing, which is what holds the screen to one appearance.
pub fn sweep_wrote_any(outcomes: &[(String, Outcome)]) -> bool {
    outcomes.iter().any(|(_, o)| matches!(o, Outcome::Created | Outcome::Rewritten))
}

/// The profile directories a Chromium process has open, from its file
/// descriptors, so each comes back (sorted Default, Profile 1, …).
pub fn open_profiles(pid: u32) -> (Option<String>, Vec<String>) {
    let Ok(fds) = fs::read_dir(format!("/proc/{pid}/fd")) else { return (None, Vec::new()) };
    let mut profiles = Vec::new();
    let mut user_data_dir = None;
    for fd in fds.flatten() {
        let Ok(target) = fs::read_link(fd.path()) else { continue };
        let target = target.to_string_lossy().into_owned();
        let segments: Vec<&str> = target.split('/').collect();
        let Some(i) = segments.iter().position(|s| *s == "Default" || (s.starts_with("Profile ") && s[8..].parse::<u32>().is_ok())) else { continue };
        if i == 0 || i == segments.len() - 1 {
            continue;
        }
        if !profiles.contains(&segments[i].to_owned()) {
            profiles.push(segments[i].to_owned());
        }
        user_data_dir.get_or_insert_with(|| segments[..i].join("/"));
    }
    profiles.sort_by_key(|p| if p == "Default" { 0 } else { p[8..].parse::<u32>().unwrap_or(u32::MAX) });
    (user_data_dir, profiles)
}

/// How to reopen a browser from its activated Exec line: field codes
/// dropped; Chromium restores its last session (one launch per open
/// profile); Gecko keeps its --profile.
pub fn relaunch_commands(exec: &str, command: &str, cmdline: &[String], user_data_dir: Option<&str>, profiles: &[String]) -> Vec<(String, Vec<String>)> {
    let tokens: Vec<String> = tokenize(exec)
        .into_iter()
        .map(|t| t.trim_matches(['"', '\'']).to_owned())
        .filter(|t| !(t.starts_with('%') && t.len() == 2) && t != "@@" && t != "@@u")
        .collect();
    let Some((program, rest)) = tokens.split_first() else { return Vec::new() };
    let mut args = rest.to_vec();
    if is_gecko(command) {
        if let Some(i) = cmdline.iter().position(|a| a == "-P" || a == "--profile") {
            if let Some(value) = cmdline.get(i + 1) {
                args.extend(["--profile".into(), value.clone()]);
            }
        }
        return vec![(program.clone(), args)];
    }
    args.push(CHROMIUM_RESTORE_FLAG.into());
    if profiles.is_empty() {
        return vec![(program.clone(), args)];
    }
    if let Some(dir) = user_data_dir.filter(|_| cmdline.iter().any(|a| a.starts_with("--user-data-dir="))) {
        args.push(format!("--user-data-dir={dir}"));
    }
    profiles.iter().map(|p| (program.clone(), [args.clone(), vec![format!("--profile-directory={p}")]].concat())).collect()
}

fn alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

/// Ends each browser and reopens it from its override. Blocking (up to
/// 20s per browser to close): run it off the UI thread. Never reopens a
/// browser that's already gone — that would open it on the person's behalf.
pub fn restart(env: &Environment, browsers: &[Restartable]) -> Vec<(String, Result<(), String>)> {
    let target = env.target();
    browsers
        .iter()
        .map(|b| {
            let name = display_name(&b.process.command);
            let exec = fs::read_to_string(target.join(&b.desktop_file))
                .ok()
                .and_then(|c| c.lines().find_map(|l| l.strip_prefix("Exec=").map(str::to_owned)));
            let (user_data_dir, profiles) = open_profiles(b.process.pid);
            let relaunches = exec.map(|e| relaunch_commands(&e, &b.process.command, &b.process.cmdline, user_data_dir.as_deref(), &profiles)).unwrap_or_default();
            if relaunches.is_empty() {
                return (name, Err("No activated launcher to start it from.".into()));
            }
            if !alive(b.process.pid) {
                return (name, Err("Already closed.".into()));
            }
            // SAFETY: plain signal to a pid we just read from /proc.
            if unsafe { libc::kill(b.process.pid as i32, libc::SIGTERM) } != 0 {
                return (name, Err(std::io::Error::last_os_error().to_string()));
            }
            let started = std::time::Instant::now();
            while alive(b.process.pid) && started.elapsed() < SHUTDOWN_GRACE {
                std::thread::sleep(std::time::Duration::from_millis(250));
            }
            if alive(b.process.pid) {
                return (name, Err("Still shutting down — reopen it yourself.".into()));
            }
            for (i, (program, args)) in relaunches.iter().enumerate() {
                if i > 0 {
                    // Each profile after the first joins the running browser.
                    std::thread::sleep(START_GRACE.min(std::time::Duration::from_secs(2)));
                }
                let mut command = std::process::Command::new(program);
                command.args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
                std::os::unix::process::CommandExt::process_group(&mut command, 0);
                if let Err(e) = command.spawn() {
                    return (name, Err(e.to_string()));
                }
            }
            (name, Ok(()))
        })
        .collect()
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

    // A real GNOME session once reported every *-daemon as a blind browser,
    // from one http-handling entry named after a background service.
    #[test]
    fn infrastructure_words_never_name_a_browser_and_daemons_never_are_one() {
        let t = browser_tokens(&[
            "google-chrome.desktop".into(),
            "org.gnome.Epiphany.desktop".into(),
            "org.gnome.Settings-daemon.desktop".into(),
            "xdg-desktop-portal-gnome.desktop".into(),
        ]);
        for noise in ["daemon", "portal", "settings", "gnome"] {
            assert!(!t.contains(&noise.into()), "{noise}");
        }
        assert!(is_browser_process(&chrome(|p| p.executable = "/usr/bin/epiphany".into()), &t));
        for not_one in ["/usr/bin/gnome-shell", "/usr/libexec/xdg-desktop-portal-gnome", "/usr/libexec/gnome-session-binary"] {
            assert!(!is_browser_process(&chrome(|p| p.executable = not_one.into()), &t), "{not_one}");
        }
        // And whatever token slips through next, these are never browsers.
        let bad: Vec<String> = vec!["gnome".into(), "goa".into()];
        for daemon in ["/usr/libexec/gnome-keyring-daemon", "/usr/libexec/goa-daemon", "/usr/libexec/gnome-portald", "/usr/bin/gnome-indicator"] {
            assert!(!is_browser_process(&chrome(|p| p.executable = daemon.into()), &bad), "{daemon}");
        }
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

    #[test]
    fn relaunch_restores_the_session_per_profile_and_drops_field_codes() {
        let exec = format!("env GNOME_ACCESSIBILITY=1 /usr/bin/google-chrome-stable {ACTIVATION_FLAG} %U");
        assert_eq!(
            relaunch_commands(&exec, "chrome", &[], None, &[]),
            vec![("env".to_owned(), vec!["GNOME_ACCESSIBILITY=1".into(), "/usr/bin/google-chrome-stable".into(), ACTIVATION_FLAG.into(), CHROMIUM_RESTORE_FLAG.into()])]
        );
        let two = relaunch_commands(&exec, "chrome", &[], None, &["Default".into(), "Profile 2".into()]);
        assert_eq!(two.len(), 2);
        assert!(two[1].1.ends_with(&["--profile-directory=Profile 2".to_owned()]));
        let firefox = relaunch_commands("env GNOME_ACCESSIBILITY=1 /snap/bin/firefox %u", "firefox", &["/snap/firefox/x".into(), "-P".into(), "work".into()], None, &[]);
        assert_eq!(firefox[0].1, vec!["GNOME_ACCESSIBILITY=1", "/snap/bin/firefox", "--profile", "work"]);
        assert!(!firefox[0].1.contains(&CHROMIUM_RESTORE_FLAG.to_owned()));
    }

    #[test]
    fn firefox_restores_only_with_startup_page_3_and_the_last_setting_wins() {
        assert!(firefox_restores_session(&["user_pref(\"browser.startup.page\", 3);".into()]));
        assert!(!firefox_restores_session(&["user_pref(\"browser.startup.page\", 1);".into()]));
        assert!(!firefox_restores_session(&["user_pref(\"browser.startup.page\", 3);".into(), "user_pref('browser.startup.page', 0);".into()]));
        assert!(!firefox_restores_session(&[]));
    }

    #[test]
    fn the_screen_says_who_continue_restarts_and_who_it_cannot() {
        let p = |c: &str| Restartable { process: Process { pid: 1, command: c.into(), cmdline: vec![], executable: String::new() }, desktop_file: String::new() };
        let r = RestartReport { restartable: vec![p("chrome"), p("brave")], manual: vec![("Vivaldi".into(), String::new())], warnings: vec![] };
        assert_eq!(r.message(), "Chrome, Brave and Vivaldi need restarting once before website tracking can start. Continue restarts them — save anything unsaved first.");
        assert_eq!(r.manual_message().unwrap(), "Vivaldi needs restarting by hand — Continue cannot do that one.");
        assert!(sweep_wrote_any(&[("a".into(), Outcome::Unchanged), ("b".into(), Outcome::Created)]));
        assert!(!sweep_wrote_any(&[("a".into(), Outcome::Unchanged)]));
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
