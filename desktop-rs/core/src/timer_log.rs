//! What happened to the timer, on disk, one JSON line per event: the
//! Electron agent's `timer-log.ts`. Actions queued, each attempt and its
//! verdict, refusals, sleeps and wakes, launches and quits. Lost time was
//! otherwise only explainable by reproducing it, since nothing recorded
//! which start went missing or why a stop was refused. Ids only, never a
//! project name or anything typed.
//!
//! `logs/timer.log` in the data directory; past 1 MB it moves to
//! `timer.log.1`, so the two together stay small. Never fails the caller: a
//! log that can't be written must not stop the timer. Does nothing until
//! the app names its directory, so tests never write one.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};

pub const MAX_BYTES: u64 = 1_000_000;

pub struct TimerLog {
    path: PathBuf,
    max_bytes: u64,
    writing: Mutex<()>,
}

impl TimerLog {
    pub fn new(data_dir: &Path, max_bytes: u64) -> Self {
        Self { path: data_dir.join("logs").join("timer.log"), max_bytes, writing: Mutex::new(()) }
    }

    /// `fields` an object; its own time and name go last, so a field of the
    /// same name can't overwrite them.
    pub fn write_at(&self, at: &str, event: &str, fields: Value) {
        let mut line = match fields {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        line.retain(|_, v| !v.is_null());
        line.insert("at".into(), at.into());
        line.insert("event".into(), event.into());
        let line = Value::Object(line).to_string();
        if std::env::var_os("HIDAY_DEBUG_TIMER").is_some() {
            eprintln!("[timer-log] {line}");
        }
        let _writing = self.writing.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self.append(&line);
    }

    fn append(&self, line: &str) -> std::io::Result<()> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        if std::fs::metadata(&self.path).is_ok_and(|m| m.len() >= self.max_bytes) {
            std::fs::rename(&self.path, self.path.with_extension("log.1"))?;
        }
        let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&self.path)?;
        writeln!(file, "{line}")
    }
}

static LOG: OnceLock<TimerLog> = OnceLock::new();

/// The app's log, from now on.
pub fn init(data_dir: &Path) {
    let _ = LOG.set(TimerLog::new(data_dir, MAX_BYTES));
}

/// One event, if the app has named a log.
pub fn write(event: &str, fields: Value) {
    if let Some(log) = LOG.get() {
        log.write_at(&crate::now_iso(), event, fields);
    }
}

/// As `write`, but not again while the same `key` repeats: a quit drains
/// an offline queue several times a second, and one line says as much as
/// twenty-five.
pub fn write_unless_repeated(key: &str, event: &str, fields: Value) {
    static LAST: Mutex<Option<String>> = Mutex::new(None);
    if LOG.get().is_none() || is_repeat(&LAST, key) {
        return;
    }
    write(event, fields);
}

fn is_repeat(last: &Mutex<Option<String>>, key: &str) -> bool {
    let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
    if last.as_deref() == Some(key) {
        return true;
    }
    *last = Some(key.to_owned());
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(path: &Path) -> Vec<Value> {
        std::fs::read_to_string(path).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
    }

    #[test]
    fn one_json_line_per_event_with_its_own_time_and_name_last() {
        let dir = tempfile::tempdir().unwrap();
        let log = TimerLog::new(dir.path(), MAX_BYTES);
        log.write_at("2026-12-22T10:00:00.000Z", "queued", serde_json::json!({"type": "stop", "at": "2026-12-21T09:00:00.000Z", "entryId": null}));
        log.write_at("2026-12-22T10:00:01.000Z", "launch", serde_json::json!({"version": "0.0.1"}));
        let got = lines(&dir.path().join("logs/timer.log"));
        assert_eq!(got[0], serde_json::json!({"type": "stop", "at": "2026-12-22T10:00:00.000Z", "event": "queued"}));
        assert_eq!(got[1]["event"], "launch");
    }

    #[test]
    fn a_repeated_attempt_is_said_once_until_something_else_is() {
        let last = Mutex::new(None);
        assert!(!is_repeat(&last, "op1|unreachable"));
        assert!(is_repeat(&last, "op1|unreachable"));
        assert!(!is_repeat(&last, "op2|unreachable"));
        assert!(!is_repeat(&last, "op1|unreachable"));
    }

    #[test]
    fn moves_aside_past_its_size_so_two_files_stay_small() {
        let dir = tempfile::tempdir().unwrap();
        let log = TimerLog::new(dir.path(), 120);
        for i in 0..6 {
            log.write_at("2026-12-22T10:00:00.000Z", "sent", serde_json::json!({ "n": i }));
        }
        let current = lines(&dir.path().join("logs/timer.log"));
        let older = lines(&dir.path().join("logs/timer.log.1"));
        assert!(!current.is_empty() && !older.is_empty());
        assert_eq!(current.last().unwrap()["n"], 5);
        assert!(std::fs::metadata(dir.path().join("logs/timer.log")).unwrap().len() < 240);
    }
}
