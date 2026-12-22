//! Small choices the person makes about the app itself, kept in
//! `setup-state.json` beside the Electron agent's keys of the same names.

use std::path::Path;

use crate::setup_state::{read, update};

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
    update(data_dir, |state| match action {
        Some(CloseAction::Minimize) => state["closeAction"] = "minimize".into(),
        Some(CloseAction::Quit) => state["closeAction"] = "quit".into(),
        None => {
            crate::setup_state::remove(state, "closeAction");
        }
    });
}

/// The compact views float above other windows unless switched off
/// ("Always on top (compact views)"), as in Electron.
pub fn pin_small_views(data_dir: &Path) -> bool {
    read(data_dir).get("compactAlwaysOnTop").and_then(|v| v.as_bool()) != Some(false)
}

pub fn set_pin_small_views(data_dir: &Path, on: bool) {
    update(data_dir, |state| state["compactAlwaysOnTop"] = on.into());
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
        std::fs::write(dir.path().join(crate::setup_state::FILE), r#"{"closeAction":"explode"}"#).unwrap();
        assert_eq!(close_action(dir.path()), None, "never a silent quit");
    }
}
