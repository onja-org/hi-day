//! Small choices the person makes about the app itself, kept in
//! `setup-state.json` beside the Electron agent's keys of the same names.

use std::path::Path;

const SETUP_STATE_FILE: &str = "setup-state.json";

fn read(data_dir: &Path) -> serde_json::Value {
    std::fs::read(data_dir.join(SETUP_STATE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}))
}

fn write(data_dir: &Path, state: &serde_json::Value) {
    if let Err(e) = crate::write_atomic(&data_dir.join(SETUP_STATE_FILE), state.to_string().as_bytes()) {
        eprintln!("could not save a preference: {e}");
    }
}

/// What closing the window does, once someone ticked "Remember my choice".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// Hide to the tray; tracking carries on.
    Minimize,
    /// Quit, which stops the timer.
    Quit,
}

/// `None` means ask — and so does anything else found there (a hand-edited
/// file): never a silent quit.
pub fn close_action(data_dir: &Path) -> Option<CloseAction> {
    match read(data_dir).get("closeAction").and_then(|v| v.as_str()) {
        Some("minimize") => Some(CloseAction::Minimize),
        Some("quit") => Some(CloseAction::Quit),
        _ => None,
    }
}

pub fn remember_close_action(data_dir: &Path, action: Option<CloseAction>) {
    let mut state = read(data_dir);
    match action {
        Some(CloseAction::Minimize) => state["closeAction"] = "minimize".into(),
        Some(CloseAction::Quit) => state["closeAction"] = "quit".into(),
        None => {
            if let Some(fields) = state.as_object_mut() {
                fields.remove("closeAction");
            }
        }
    }
    write(data_dir, &state);
}

/// The compact views float above other windows unless switched off
/// ("Always on top (compact views)"), as in Electron.
pub fn pin_small_views(data_dir: &Path) -> bool {
    read(data_dir).get("compactAlwaysOnTop").and_then(|v| v.as_bool()) != Some(false)
}

pub fn set_pin_small_views(data_dir: &Path, on: bool) {
    let mut state = read(data_dir);
    state["compactAlwaysOnTop"] = on.into();
    write(data_dir, &state);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_remembered_close_choice_round_trips_and_anything_else_asks() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(close_action(dir.path()), None);
        remember_close_action(dir.path(), Some(CloseAction::Quit));
        assert_eq!(close_action(dir.path()), Some(CloseAction::Quit));
        remember_close_action(dir.path(), None);
        assert_eq!(close_action(dir.path()), None);
        std::fs::write(dir.path().join(SETUP_STATE_FILE), r#"{"closeAction":"explode"}"#).unwrap();
        assert_eq!(close_action(dir.path()), None, "never a silent quit");
    }
}
