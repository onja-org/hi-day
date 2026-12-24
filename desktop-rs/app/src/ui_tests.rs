//! The window without a screen: what the dialogs do with the keyboard, and
//! which controls a setting switches off. Slint's testing backend draws
//! nothing, but lays out, focuses and dispatches as the real one does.

use std::cell::RefCell;
use std::rc::Rc;

use i_slint_backend_testing::ElementHandle;
use slint::platform::{Key, WindowEvent};
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};

use crate::{AppWindow, PermissionItem, ProjectItem, State};

type Heard = Rc<RefCell<Vec<String>>>;

/// The signed-in window with a project, and what it called back with.
fn window() -> (AppWindow, Heard) {
    i_slint_backend_testing::init_no_event_loop();
    let w = AppWindow::new().unwrap();
    let heard = Heard::default();
    w.set_view("main".into());
    w.set_project_count(1);
    w.set_projects(ModelRc::new(VecModel::from(vec![ProjectItem { id: "p1".into(), name: "Alpha".into(), ..Default::default() }])));
    let note = |text: &'static str| {
        let heard = heard.clone();
        move || heard.borrow_mut().push(text.into())
    };
    w.on_toggle_timer(note("toggle"));
    w.on_switch_clicked(note("switch"));
    w.on_stopped_ok(note("stopped-ok"));
    w.on_recovery_keep(note("recovery-keep"));
    let h = heard.clone();
    w.on_select_project(move |id| h.borrow_mut().push(format!("select {id}")));
    let h = heard.clone();
    w.on_close_answer(move |action, _| h.borrow_mut().push(format!("close {action}")));
    let h = heard.clone();
    w.on_ask_answer(move |yes| h.borrow_mut().push(format!("ask {yes}")));
    w.show().unwrap();
    settle(&w);
    (w, heard)
}

/// Lets conditional parts appear and `changed` handlers run.
fn settle(w: &AppWindow) {
    for _ in 0..3 {
        let _ = ElementHandle::find_by_accessible_label(w, "none").count();
        i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(20));
    }
}

fn press(w: &AppWindow, key: impl Into<SharedString>) {
    let text = key.into();
    w.window().dispatch_event(WindowEvent::KeyPressed { text: text.clone() });
    w.window().dispatch_event(WindowEvent::KeyReleased { text });
    settle(w);
}

fn button(w: &AppWindow, label: &str) -> Option<ElementHandle> {
    ElementHandle::find_by_accessible_label(w, label).next()
}

fn heard(h: &Heard) -> Vec<String> {
    std::mem::take(&mut h.borrow_mut())
}

#[test]
fn escape_and_a_click_beside_it_cancel_the_close_prompt() {
    let (w, h) = window();
    w.set_close_prompt(true);
    settle(&w);
    press(&w, Key::Escape);
    assert_eq!(heard(&h), ["close cancel"]);
    // Its main button has the focus: Enter minimises, never quits.
    press(&w, Key::Return);
    assert_eq!(heard(&h), ["close minimize"]);
    let click = |x: f32, y: f32| {
        let position = slint::LogicalPosition::new(x, y);
        let button = slint::platform::PointerEventButton::Left;
        w.window().dispatch_event(WindowEvent::PointerPressed { position, button });
        w.window().dispatch_event(WindowEvent::PointerReleased { position, button });
    };
    click(180.0, 590.0);
    assert_eq!(heard(&h), ["close cancel"]);
    // On the card itself, between its controls: nothing.
    let title = button(&w, "Quit Hi Day?").unwrap().absolute_position();
    click(title.x + 8.0, title.y + 8.0);
    assert!(heard(&h).is_empty());
}

#[test]
fn a_dialogs_main_button_has_the_focus() {
    let (w, h) = window();
    w.set_stopped_message("The daily limit was reached.".into());
    settle(&w);
    press(&w, " ");
    assert_eq!(heard(&h), ["stopped-ok"]);
    w.set_stopped_message("".into());
    w.set_recovery_message("Were you working?".into());
    settle(&w);
    press(&w, Key::Return);
    assert_eq!(heard(&h), ["recovery-keep"]);
}

#[test]
fn signing_out_from_the_tray_is_never_one_keypress_away() {
    let (w, h) = window();
    w.set_ask_yes("Sign out".into());
    w.set_ask_no("Cancel".into());
    w.set_ask_careful(true);
    w.set_ask_title("Sign out of Hi Day?".into());
    settle(&w);
    press(&w, Key::Return);
    assert_eq!(heard(&h), ["ask false"], "Cancel has the focus");
    press(&w, Key::Escape);
    assert_eq!(heard(&h), ["ask false"]);
    press(&w, Key::Tab);
    press(&w, Key::Return);
    assert_eq!(heard(&h), ["ask true"], "Tab reaches the other");
    // What a check for updates found: one button, already focused.
    w.set_ask_title("".into());
    settle(&w);
    w.set_ask_careful(false);
    w.set_ask_yes("OK".into());
    w.set_ask_no("".into());
    w.set_ask_title("No newer version found".into());
    settle(&w);
    assert!(button(&w, "Cancel").is_none());
    press(&w, Key::Return);
    assert_eq!(heard(&h), ["ask true"]);
}

#[test]
fn tab_stays_inside_a_dialog() {
    let (w, h) = window();
    w.set_close_prompt(true);
    settle(&w);
    for _ in 0..8 {
        press(&w, Key::Tab);
        press(&w, Key::Return);
    }
    let heard = heard(&h);
    assert_eq!(heard.len(), 8, "every stop is one of the dialog's buttons: {heard:?}");
    assert!(heard.iter().all(|a| a.starts_with("close ")), "{heard:?}");
    for answer in ["close minimize", "close quit", "close cancel"] {
        assert!(heard.iter().any(|a| a == answer), "Tab reaches {answer}: {heard:?}");
    }
}

#[test]
fn tab_reaches_play_and_the_projects_with_no_dialog_up() {
    let (w, h) = window();
    for _ in 0..12 {
        press(&w, Key::Tab);
        if w.get_project_query().is_empty() {
            press(&w, " ");
            w.set_project_query("".into());
        }
    }
    let heard = heard(&h);
    assert!(heard.iter().any(|a| a == "toggle"), "{heard:?}");
    assert!(heard.iter().any(|a| a == "select p1"), "{heard:?}");
}

#[test]
fn a_mobile_only_organisation_switches_tracking_off_and_says_why() {
    let (w, h) = window();
    let play = |w: &AppWindow| button(w, "Start timer").unwrap();
    assert_eq!(play(&w).accessible_enabled(), Some(true));
    w.set_tracking_blocked("Your organisation now tracks time from the mobile app.".into());
    for mode in ["full", "compact", "mini"] {
        w.set_mode(mode.into());
        settle(&w);
        assert_eq!(play(&w).accessible_enabled(), Some(false), "{mode}");
        play(&w).invoke_accessible_default_action();
        if mode == "full" {
            button(&w, "Alpha").unwrap().invoke_accessible_default_action();
            assert!(button(&w, "Your organisation now tracks time from the mobile app.").is_some(), "the notice shows");
            assert_eq!(w.get_error(), "", "not as an error");
        }
    }
    assert!(heard(&h).is_empty());
}

#[test]
fn the_offer_to_swap_timers_shows_only_with_its_refusal() {
    let (w, h) = window();
    const OFFER: &str = "Stop the other timer and start this one";
    assert!(button(&w, OFFER).is_none());
    w.set_error("A timer is already running on this device.".into());
    w.set_switch_offer(true);
    settle(&w);
    button(&w, OFFER).unwrap().invoke_accessible_default_action();
    assert_eq!(heard(&h), ["switch"]);
}

/// An organisation that doesn't use Projects: nothing on screen may name
/// one, offer one or ask for one, and play works as it is.
#[test]
fn without_projects_nothing_mentions_them() {
    let (w, h) = window();
    w.set_projects_enabled(false);
    w.set_idle_explanation(hiday_core::idle::hold_explanation(false, "").into());
    w.set_idle_unassigned(true);
    for running in [false, true] {
        w.set_running(running);
        settle(&w);
        assert!(button(&w, "Alpha").is_none(), "no project list");
        assert!(ElementHandle::find_by_element_type_name(&w, "SearchField").next().is_none(), "no project search");
        assert!(button(&w, &format!("Task: {}", w.get_task_label())).is_none(), "no task line");
        button(&w, if running { "Stop timer" } else { "Start timer" }).unwrap().invoke_accessible_default_action();
        assert_eq!(heard(&h), ["toggle"]);
    }
    w.set_idle_prompt(true);
    settle(&w);
    assert!(button(&w, "No keyboard or mouse activity while your timer was running. Tracking is paused — choose what to do with the idle time.").is_some());
    for label in ["Assign to a project…", "Assign to another project…"] {
        assert!(button(&w, label).is_none(), "{label}");
    }
    assert!(button(&w, "Discard idle time & resume").is_some());
    // The same prompt once Projects are on.
    w.set_projects_enabled(true);
    settle(&w);
    assert!(button(&w, "Assign to a project…").is_some());
}

#[test]
fn the_idle_question_says_why_an_answer_was_not_taken() {
    let (w, _h) = window();
    w.set_idle_prompt(true);
    w.set_idle_error("Hi Day can't be reached right now.".into());
    settle(&w);
    assert!(button(&w, "Hi Day can't be reached right now.").is_some());
}

#[test]
fn waiting_to_upload_closes_with_ok_or_escape() {
    let (w, _h) = window();
    let shared = w.as_weak();
    w.on_backlog_ok(move || shared.unwrap().set_backlog_dialog("".into()));
    for by_key in [true, false] {
        w.set_backlog_dialog("12 items are waiting.".into());
        settle(&w);
        assert!(button(&w, "Waiting to upload").is_some());
        if by_key { press(&w, slint::platform::Key::Escape) } else { button(&w, "OK").unwrap().invoke_accessible_default_action() }
        settle(&w);
        assert!(button(&w, "Waiting to upload").is_none());
    }
}

#[test]
fn both_missing_permissions_show_and_each_opens_its_own() {
    let (w, h) = window();
    let note = h.clone();
    w.on_permission_grant(move |id| note.borrow_mut().push(format!("grant {id}")));
    let card = |id: &str| PermissionItem { id: id.into(), title: id.into(), body: "why".into() };
    w.set_permissions(ModelRc::new(VecModel::from(vec![card("screenRecording"), card("accessibility")])));
    settle(&w);
    for grant in ElementHandle::find_by_accessible_label(&w, "Grant Access").collect::<Vec<_>>() {
        grant.invoke_accessible_default_action();
    }
    assert_eq!(heard(&h), ["grant screenRecording", "grant accessibility"]);
}

#[test]
fn what_play_starts_follows_the_projects_setting() {
    let project = |id: &str| hiday_core::api::Project { id: id.into(), name: id.into(), colour: String::new(), client: None };
    let mut s = State { projects: vec![project("a"), project("b")], ..Default::default() };
    s.last_project = Some(("b".into(), Some("t".into())));
    assert_eq!(s.stopped_project(), None, "not known yet");
    s.projects_on = Some(false);
    assert_eq!(s.stopped_project(), None, "off: the one tracked before they went is not started");
    s.projects_on = Some(true);
    assert_eq!(s.stopped_project(), Some(("b".into(), Some("t".into()))));
    s.last_project = Some(("gone".into(), None));
    assert_eq!(s.stopped_project(), Some(("a".into(), None)), "the first, when there's no last one");
}
