//! `setup-state.json`: what this install remembers apart from any one
//! sign-in (the server address, grants, the last launch's reason for going
//! away, the auto-start day). Shared with the Electron agent's file of the
//! same name, so a migrated install keeps it.
//!
//! Several threads change it: the screenshot tick saves each fresh
//! ScreenCast token, the status poll the timer's day, the UI the
//! preferences. Each change is read, changed and written under one lock,
//! so none is lost to another written at the same moment. A restore token
//! is single-use: losing a fresh one would cost the grant.

use std::path::Path;
use std::sync::Mutex;

use serde_json::Value;

pub const FILE: &str = "setup-state.json";

static WRITING: Mutex<()> = Mutex::new(());

/// The file's fields; `{}` when it's missing or unreadable.
pub fn read(data_dir: &Path) -> Value {
    std::fs::read(data_dir.join(FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}))
}

/// Changes the file in place; `change` gets the fields as they are now.
/// What it returns is handed back, so a field can be read and removed at
/// once.
pub fn update<T>(data_dir: &Path, change: impl FnOnce(&mut Value) -> T) -> T {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut state = read(data_dir);
    let before = state.clone();
    let result = change(&mut state);
    if state != before {
        if let Err(e) = crate::write_atomic(&data_dir.join(FILE), state.to_string().as_bytes()) {
            eprintln!("could not save {FILE}: {e}");
        }
    }
    result
}

/// Removes one field, if it's there.
pub fn remove(state: &mut Value, key: &str) -> Option<Value> {
    state.as_object_mut()?.remove(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_from_many_threads_at_once_are_all_kept() {
        let dir = tempfile::tempdir().unwrap();
        std::thread::scope(|scope| {
            for i in 0..16 {
                let dir = dir.path();
                scope.spawn(move || update(dir, |s| s[format!("field{i}")] = i.into()));
            }
        });
        let state = read(dir.path());
        assert!((0..16).all(|i| state[format!("field{i}")] == i), "{state}");
    }

    #[test]
    fn a_field_is_read_and_removed_in_one_go_and_the_rest_kept() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE), r#"{"a":1,"b":2}"#).unwrap();
        assert_eq!(update(dir.path(), |s| remove(s, "a")), Some(1.into()));
        assert_eq!(read(dir.path()), serde_json::json!({"b": 2}));
        // A broken file reads as empty and is replaced on the next change.
        std::fs::write(dir.path().join(FILE), "{nope").unwrap();
        assert_eq!(read(dir.path()), serde_json::json!({}));
    }
}
