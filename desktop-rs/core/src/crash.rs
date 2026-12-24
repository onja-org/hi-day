//! Relaunching after a crash: the Electron agent's `crash-recovery.ts`.
//!
//! A panic ended the app in silence, or worse took down one worker thread
//! and left the rest running with screenshots or uploads quietly gone. Any
//! panic now relaunches into a fresh process. That's safe by construction:
//! the session, the running timer and the offline queue all live on disk or
//! on the server, so the new process picks them up, and crash recovery
//! carries the timer on. The timer is deliberately left running: pausing
//! here would clear it before the relaunch, and recovery would find nothing.
//!
//! A crash that comes back on every start (a bad build, a corrupt local
//! file) would relaunch forever, so after three in a minute it stops and
//! says so instead, with "Try again".

use std::path::{Path, PathBuf};

/// A crash that recurs faster than this is a crash loop, not a one-off.
pub const LOOP_WINDOW_MS: i64 = 60_000;
pub const MAX_RELAUNCHES_IN_WINDOW: usize = 3;
/// Electron's file, in the same data directory.
const HISTORY_FILE: &str = "crash-relaunch-history.json";

/// Set in a relaunched copy's environment: the process it replaces may
/// still hold the single-instance lock for a moment, and the new copy must
/// wait for it rather than hand over to the dying one and leave.
pub const RELAUNCHED_ENV: &str = "HIDAY_RELAUNCHED";
/// The argument a copy is started with to explain a crash loop.
pub const CRASH_LOOP_ARG: &str = "--crash-loop";

pub fn prune(history: &[i64], now: i64) -> Vec<i64> {
    history.iter().copied().filter(|t| now - t < LOOP_WINDOW_MS).collect()
}

/// False once this many relaunches have happened in the last minute.
pub fn should_relaunch(history: &[i64], now: i64) -> bool {
    prune(history, now).len() < MAX_RELAUNCHES_IN_WINDOW
}

fn history_path(data_dir: &Path) -> PathBuf {
    data_dir.join(HISTORY_FILE)
}

/// Kept on disk: every relaunch is a new process, which an in-memory count
/// would never see past.
pub fn load_history(data_dir: &Path) -> Vec<i64> {
    std::fs::read(history_path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<serde_json::Value>>(&b).ok())
        .map(|v| v.iter().filter_map(|t| t.as_f64()).map(|t| t as i64).collect())
        .unwrap_or_default()
}

/// Best effort: a failed write only lets one more relaunch through.
pub fn record_relaunch(data_dir: &Path, now: i64) {
    let mut history = prune(&load_history(data_dir), now);
    history.push(now);
    let _ = crate::write_atomic(&history_path(data_dir), serde_json::to_string(&history).unwrap_or_default().as_bytes());
}

/// For someone who read that the app keeps closing and asked it to try
/// again: the count that stopped it mustn't refuse that.
pub fn clear_history(data_dir: &Path) {
    let _ = std::fs::remove_file(history_path(data_dir));
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Relaunch,
    ExplainLoop,
}

/// What a crash does now; a relaunch is recorded as it's decided.
pub fn decide(data_dir: &Path, now: i64) -> Action {
    if should_relaunch(&load_history(data_dir), now) {
        record_relaunch(data_dir, now);
        Action::Relaunch
    } else {
        Action::ExplainLoop
    }
}

/// The program to start again. An AppImage runs from a mount that goes away
/// with this process: `$APPIMAGE` is the file the person opened.
fn executable() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).or_else(|| std::env::current_exe().ok())
}

static EXECUTABLE: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();

/// Worked out once, at start: after a `.deb` upgrade replaces the running
/// binary, Linux names this process's executable `… (deleted)`, and a
/// crash would have nothing to start again. The path it was started from
/// holds the new version by then.
pub fn remember_executable() {
    EXECUTABLE.get_or_init(executable);
}

/// Set as quitting begins: a panic while tearing down mustn't bring the app
/// back the person just closed.
static QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// How long a quit that met a panic gets to finish: the drain's 5 s, and
/// then some.
const QUIT_GRACE: std::time::Duration = std::time::Duration::from_secs(15);

pub fn set_quitting() {
    QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// Starts a fresh copy, told to wait for this one's lock.
pub fn relaunch(args: &[&str]) -> std::io::Result<()> {
    let program = EXECUTABLE.get_or_init(executable).clone().ok_or_else(|| std::io::Error::other("no executable"))?;
    std::process::Command::new(program).args(args).env(RELAUNCHED_ENV, "1").spawn().map(drop)
}

std::thread_local! {
    static PANIC_EXPECTED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `work` where a panic is caught and survived, not a crash: the hook
/// leaves it to `catch_unwind`.
pub fn catching<T>(work: impl FnOnce() -> T + std::panic::UnwindSafe) -> std::thread::Result<T> {
    let before = PANIC_EXPECTED.with(|p| p.replace(true));
    let result = std::panic::catch_unwind(work);
    PANIC_EXPECTED.with(|p| p.set(before));
    result
}

/// Every panic from now on, on any thread, relaunches the app, or after a
/// crash loop starts the copy that explains it. Once per process: one fault
/// can panic several threads before the exit lands, and counting each used
/// up the allowance after a couple of real crashes.
pub fn install(data_dir: PathBuf) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static HANDLING: AtomicBool = AtomicBool::new(false);
    remember_executable();
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default(info);
        if PANIC_EXPECTED.with(|p| p.get()) || HANDLING.swap(true, Ordering::SeqCst) {
            return;
        }
        // Left to end as it would have: an unrelated panic mustn't cut the
        // pause short. But one in the quit's own work leaves it waiting for
        // an answer that never comes, the window refusing to close and the
        // lock held: past the drain's limit and some, it ends.
        if QUITTING.load(Ordering::SeqCst) {
            eprintln!("[fatal] while quitting: not relaunching");
            std::thread::spawn(|| {
                std::thread::sleep(QUIT_GRACE);
                eprintln!("[fatal] the quit never finished: exiting");
                std::process::exit(1);
            });
            return;
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
        let action = decide(&data_dir, now);
        eprintln!("[fatal] {}", if action == Action::Relaunch { "relaunching" } else { "too many relaunches in the last minute; not retrying again" });
        let started = match action {
            Action::Relaunch => relaunch(&[]),
            Action::ExplainLoop => relaunch(&[CRASH_LOOP_ARG]),
        };
        if let Err(e) = started {
            eprintln!("[fatal] could not start again: {e}");
        }
        std::process::exit(1);
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relaunches_three_times_in_a_minute_then_explains() {
        let dir = tempfile::tempdir().unwrap();
        let now = 1_000_000;
        for i in 0..3 {
            assert_eq!(decide(dir.path(), now + i * 1000), Action::Relaunch);
        }
        assert_eq!(decide(dir.path(), now + 5000), Action::ExplainLoop);
        // A minute after the first, one has aged out.
        assert_eq!(decide(dir.path(), now + LOOP_WINDOW_MS), Action::Relaunch);
        clear_history(dir.path());
        assert!(load_history(dir.path()).is_empty());
    }

    #[test]
    fn reads_electrons_history_and_ignores_a_broken_one() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(HISTORY_FILE), "[1700000000000,\"x\",1700000001000.0]").unwrap();
        assert_eq!(load_history(dir.path()), vec![1_700_000_000_000, 1_700_000_001_000]);
        std::fs::write(dir.path().join(HISTORY_FILE), "{").unwrap();
        assert!(load_history(dir.path()).is_empty());
        assert!(should_relaunch(&[], 0));
    }

    #[test]
    fn a_caught_panic_is_marked_as_expected_only_while_caught() {
        let got = catching(|| PANIC_EXPECTED.with(|p| p.get()));
        assert_eq!(got.ok(), Some(true));
        assert!(!PANIC_EXPECTED.with(|p| p.get()));
    }
}
