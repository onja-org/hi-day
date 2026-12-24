//! The tray: the same menu everywhere (main's tray-menu.ts), shown through
//! StatusNotifierItem over D-Bus on Linux (`ksni`: no GTK, so nothing extra
//! to bundle and no second GUI main loop) and the system's own tray on
//! Windows and macOS (`tray-icon`).

use crate::TrayCommand;

/// Everything the menu shows, set by the app as the session, the timer
/// and the settings change (never on the clock's tick).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TrayState {
    pub signed_in: bool,
    pub timer_running: bool,
    /// Recent projects: (id, name), most recent first.
    pub recent_projects: Vec<(String, String)>,
    pub name: String,
    pub email: String,
    pub organisation_name: String,
    /// The web app's origin, for the links into it; `None` until known.
    pub web_app_url: Option<String>,
    pub auto_start_timer: bool,
    /// The preview starts at login only when asked to (see `autostart`).
    pub launch_at_login: bool,
    /// Closing the window no longer asks: offer to make it ask again.
    pub close_choice_remembered: bool,
    /// The compact views float above other windows.
    pub pin_small: bool,
}

/// One line of the menu, whichever tray shows it.
#[derive(Debug, Clone)]
pub enum Entry {
    Item { label: String, command: TrayCommand },
    /// Greyed out: a heading or a fact ("Signed in as …").
    Heading(String),
    Check { label: String, checked: bool, command: TrayCommand },
    Separator,
    Submenu { label: String, items: Vec<Entry> },
}

/// Where the web app's pages are, as main's WEB_DESTINATIONS.
pub const DASHBOARD: &str = "/dashboard";
pub const TIMESHEET: &str = "/open/timesheet";
pub const NOTES: &str = "/open/notes";
const MAX_PROJECT_LABEL: usize = 40;

/// A project name short enough for a menu, with an ellipsis if cut.
pub fn menu_label(name: &str) -> String {
    if name.chars().count() <= MAX_PROJECT_LABEL {
        return name.to_owned();
    }
    let cut: String = name.chars().take(MAX_PROJECT_LABEL - 1).collect();
    format!("{}…", cut.trim_end())
}

pub fn tooltip(recording: bool) -> &'static str {
    if recording { "Hi Day — tracking" } else { "Hi Day — not tracking" }
}

/// Main's tray-menu.ts.
pub fn menu(st: &TrayState) -> Vec<Entry> {
    let item = |label: &str, command: TrayCommand| Entry::Item { label: label.to_owned(), command };
    let mut menu = Vec::new();
    if st.signed_in {
        // One item reading whichever way the timer isn't.
        menu.push(item(if st.timer_running { "Stop timer" } else { "Start timer" }, TrayCommand::ToggleTimer));
        if st.web_app_url.is_some() {
            menu.push(item("Add time note…", TrayCommand::OpenWeb(NOTES)));
        }
    }
    menu.push(item("Open Hi Day", TrayCommand::Show(None)));
    if st.signed_in && !st.recent_projects.is_empty() {
        menu.push(Entry::Separator);
        menu.push(Entry::Heading("Recent projects".into()));
        for (id, name) in &st.recent_projects {
            menu.push(Entry::Item { label: menu_label(name), command: TrayCommand::TrackProject(id.clone()) });
        }
    }
    if st.signed_in {
        menu.push(Entry::Separator);
        menu.push(Entry::Heading(format!("Signed in as {}", if st.name.is_empty() { &st.email } else { &st.name })));
        if !st.name.is_empty() {
            menu.push(Entry::Heading(st.email.clone()));
        }
        if !st.organisation_name.is_empty() {
            menu.push(Entry::Heading(st.organisation_name.clone()));
        }
        menu.push(item("Sign out…", TrayCommand::SignOut));
    }
    if st.web_app_url.is_some() {
        menu.push(Entry::Separator);
        menu.push(item("Open dashboard", TrayCommand::OpenWeb(DASHBOARD)));
        if st.signed_in {
            menu.push(item("Add/Edit time", TrayCommand::OpenWeb(TIMESHEET)));
        }
    }
    menu.push(Entry::Separator);
    // Named for what it governs: the full window never floats.
    let mut preferences = vec![
        Entry::Check { label: "Always on top (compact views)".into(), checked: st.pin_small, command: TrayCommand::TogglePinSmall },
        Entry::Check { label: "Start Hi Day when you log in".into(), checked: st.launch_at_login, command: TrayCommand::ToggleLaunchAtLogin },
    ];
    // The only way back from a remembered close choice.
    if st.close_choice_remembered {
        preferences.push(item("Ask before closing again", TrayCommand::ForgetCloseChoice));
    }
    if st.signed_in {
        preferences.push(Entry::Check {
            label: "Start timer when the computer starts".into(),
            checked: st.auto_start_timer,
            command: TrayCommand::ToggleAutoStartTimer,
        });
    }
    menu.push(Entry::Submenu { label: "Preferences".into(), items: preferences });
    menu.push(item("Check for updates…", TrayCommand::CheckForUpdates));
    menu.push(item("About Hi Day", TrayCommand::About));
    menu.push(Entry::Separator);
    menu.push(item("Quit Hi Day", TrayCommand::Quit));
    menu
}

/// Electron's recording indicator: the PNG it ships for each state, as
/// RGBA at `size`. `None` only if the bundled PNG won't decode.
pub(crate) fn indicator_rgba(recording: bool, size: u32) -> Option<Vec<u8>> {
    let png: &[u8] = if recording { include_bytes!("../assets/icon-recording.png") } else { include_bytes!("../assets/icon-idle.png") };
    let image = image::load_from_memory_with_format(png, image::ImageFormat::Png).ok()?;
    Some(image.resize_exact(size, size, image::imageops::FilterType::Lanczos3).to_rgba8().into_raw())
}

#[cfg(target_os = "linux")]
pub use sni::{spawn, Tray};

#[cfg(target_os = "linux")]
mod sni {
    use super::*;

    /// Both states at a few sizes, as the StatusNotifier's ARGB32 (network order).
    fn indicator(recording: bool) -> Vec<ksni::Icon> {
        use std::sync::OnceLock;
        static ICONS: OnceLock<[Vec<ksni::Icon>; 2]> = OnceLock::new();
        let icons = ICONS.get_or_init(|| [decode(false), decode(true)]);
        icons[usize::from(recording)].clone()
    }

    fn decode(recording: bool) -> Vec<ksni::Icon> {
        let icons: Vec<ksni::Icon> = [22u32, 32, 48, 64]
            .iter()
            .filter_map(|&size| {
                let rgba = indicator_rgba(recording, size)?;
                let data = rgba.chunks_exact(4).flat_map(|p| [p[3], p[0], p[1], p[2]]).collect();
                Some(ksni::Icon { width: size as i32, height: size as i32, data })
            })
            .collect();
        if icons.is_empty() { vec![dot_icon(32)] } else { icons }
    }

    pub struct HidayTray {
        on_command: Box<dyn Fn(TrayCommand) + Send>,
        state: TrayState,
    }

    /// The panel's XDG activation token for the click being handled, if it
    /// sent one: what lets a Wayland window come forward. It can trail the
    /// click by a moment (ksni's note), hence the second look.
    fn click_token() -> Option<String> {
        ksni::current_xdg_activation_token().or_else(|| {
            std::thread::sleep(std::time::Duration::from_millis(2));
            ksni::current_xdg_activation_token()
        })
    }

    fn with_click_token(command: TrayCommand) -> TrayCommand {
        match command {
            TrayCommand::Show(_) => TrayCommand::Show(click_token()),
            other => other,
        }
    }

    fn to_ksni(entry: Entry) -> ksni::MenuItem<HidayTray> {
        use ksni::menu::{CheckmarkItem, StandardItem, SubMenu};
        match entry {
            Entry::Item { label, command } => {
                StandardItem { label, activate: Box::new(move |t: &mut HidayTray| (t.on_command)(with_click_token(command.clone()))), ..Default::default() }.into()
            }
            Entry::Heading(label) => StandardItem { label, enabled: false, ..Default::default() }.into(),
            Entry::Check { label, checked, command } => CheckmarkItem {
                label,
                checked,
                activate: Box::new(move |t: &mut HidayTray| (t.on_command)(command.clone())),
                ..Default::default()
            }
            .into(),
            Entry::Separator => ksni::MenuItem::Separator,
            Entry::Submenu { label, items } => SubMenu { label, submenu: items.into_iter().map(to_ksni).collect(), ..Default::default() }.into(),
        }
    }

    impl ksni::Tray for HidayTray {
        fn id(&self) -> String {
            "io.hiday.app".into()
        }

        fn title(&self) -> String {
            "Hi Day".into()
        }

        fn icon_pixmap(&self) -> Vec<ksni::Icon> {
            indicator(self.state.timer_running)
        }

        fn tool_tip(&self) -> ksni::ToolTip {
            ksni::ToolTip { title: tooltip(self.state.timer_running).into(), ..Default::default() }
        }

        fn activate(&mut self, _x: i32, _y: i32) {
            (self.on_command)(TrayCommand::Show(click_token()));
        }

        fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
            menu(&self.state).into_iter().map(to_ksni).collect()
        }
    }

    /// A filled brand-coloured dot, so the spike needs no icon assets.
    fn dot_icon(size: i32) -> ksni::Icon {
        let r = size as f32 / 2.0;
        let mut data = Vec::with_capacity((size * size * 4) as usize);
        for y in 0..size {
            for x in 0..size {
                let (dx, dy) = (x as f32 + 0.5 - r, y as f32 + 0.5 - r);
                let alpha = if dx * dx + dy * dy <= (r - 1.0) * (r - 1.0) { 0xff } else { 0 };
                // ARGB32, network byte order.
                data.extend_from_slice(&[alpha, 0x4f, 0x46, 0xe5]);
            }
        }
        ksni::Icon { width: size, height: size, data }
    }

    /// Registers the tray icon; returns `None` (and logs) when no
    /// StatusNotifier host is running, e.g. GNOME without the AppIndicator
    /// extension — the app must keep working without a tray.
    pub fn spawn(on_command: impl Fn(TrayCommand) + Send + 'static) -> Option<Tray> {
        use ksni::blocking::TrayMethods;
        match (HidayTray { on_command: Box::new(on_command), state: TrayState { auto_start_timer: true, ..Default::default() } }).spawn() {
            Ok(handle) => Some(Tray(handle)),
            Err(err) => {
                eprintln!("tray unavailable: {err}");
                None
            }
        }
    }

    #[derive(Clone)]
    pub struct Tray(ksni::blocking::Handle<HidayTray>);

    impl Tray {
        pub fn update(&self, state: TrayState) {
            self.0.update(move |t| t.state = state);
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub use native::{spawn, Tray};

/// Windows and macOS: `tray-icon`, whose icon and menu live on the UI
/// thread (the Slint event loop's), so every change is posted there.
#[cfg(not(target_os = "linux"))]
mod native {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use tray_icon::menu::{CheckMenuItem, IsMenuItem, Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem, Submenu};
    use tray_icon::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

    thread_local! {
        static ICON: RefCell<Option<TrayIcon>> = const { RefCell::new(None) };
    }

    type Commands = Arc<Mutex<HashMap<MenuId, TrayCommand>>>;

    /// The macOS menu bar's own items (built once), beside the tray's.
    static APP_MENU_COMMANDS: Mutex<Option<HashMap<MenuId, TrayCommand>>> = Mutex::new(None);

    /// macOS: the app's menu bar. Without it winit's default Quit ends the
    /// process outright; this ⌘Q takes the tray's Quit path (pause the
    /// timer, upload what's waiting). Edit gives the server field copy and
    /// paste; Window closes through the same question as the close button.
    #[cfg(target_os = "macos")]
    fn install_app_menu() {
        use tray_icon::menu::accelerator::{Accelerator, Code, Modifiers};
        let about = MenuItem::new("About Hi Day", true, None);
        let quit = MenuItem::new("Quit Hi Day", true, Some(Accelerator::new(Some(Modifiers::SUPER), Code::KeyQ)));
        let separator = PredefinedMenuItem::separator();
        let (hide, hide_others, show_all) = (PredefinedMenuItem::hide(None), PredefinedMenuItem::hide_others(None), PredefinedMenuItem::show_all(None));
        let separator2 = PredefinedMenuItem::separator();
        let app = Submenu::with_items("Hi Day", true, &[&about, &separator, &hide, &hide_others, &show_all, &separator2, &quit]);
        let edit = Submenu::with_items(
            "Edit",
            true,
            &[
                &PredefinedMenuItem::undo(None),
                &PredefinedMenuItem::redo(None),
                &PredefinedMenuItem::separator(),
                &PredefinedMenuItem::cut(None),
                &PredefinedMenuItem::copy(None),
                &PredefinedMenuItem::paste(None),
                &PredefinedMenuItem::select_all(None),
            ],
        );
        let window = Submenu::with_items("Window", true, &[&PredefinedMenuItem::minimize(None), &PredefinedMenuItem::close_window(None)]);
        let (Ok(app), Ok(edit), Ok(window)) = (app, edit, window) else {
            eprintln!("could not build the menu bar");
            return;
        };
        let Ok(menu) = Menu::with_items(&[&app, &edit, &window]) else { return };
        menu.init_for_nsapp();
        let mut map = HashMap::new();
        map.insert(about.id().clone(), TrayCommand::About);
        map.insert(quit.id().clone(), TrayCommand::Quit);
        *APP_MENU_COMMANDS.lock().unwrap_or_else(|e| e.into_inner()) = Some(map);
        // The menu bar keeps pointers into it for the life of the app.
        std::mem::forget(menu);
    }

    #[derive(Clone)]
    pub struct Tray {
        commands: Commands,
    }

    fn icon(recording: bool) -> Option<tray_icon::Icon> {
        // 32px: Windows scales it to the taskbar's size; macOS's menu bar is ~22pt.
        let size = 32;
        tray_icon::Icon::from_rgba(indicator_rgba(recording, size)?, size, size).ok()
    }

    fn build(entries: Vec<Entry>, commands: &mut HashMap<MenuId, TrayCommand>) -> Vec<Box<dyn IsMenuItem>> {
        let mut items: Vec<Box<dyn IsMenuItem>> = Vec::new();
        for entry in entries {
            match entry {
                Entry::Item { label, command } => {
                    // A Windows menu reads "&" as a mnemonic marker, as main escapes.
                    let item = MenuItem::new(label.replace('&', "&&"), true, None);
                    commands.insert(item.id().clone(), command);
                    items.push(Box::new(item));
                }
                Entry::Heading(label) => items.push(Box::new(MenuItem::new(label.replace('&', "&&"), false, None))),
                Entry::Check { label, checked, command } => {
                    let item = CheckMenuItem::new(label, true, checked, None);
                    commands.insert(item.id().clone(), command);
                    items.push(Box::new(item));
                }
                Entry::Separator => items.push(Box::new(PredefinedMenuItem::separator())),
                Entry::Submenu { label, items: children } => {
                    let built = build(children, commands);
                    let refs: Vec<&dyn IsMenuItem> = built.iter().map(|b| b.as_ref()).collect();
                    if let Ok(sub) = Submenu::with_items(label, true, &refs) {
                        items.push(Box::new(sub));
                    }
                }
            }
        }
        items
    }

    fn menu_for(state: &TrayState, commands: &Commands) -> Menu {
        let mut map = HashMap::new();
        let built = build(menu(state), &mut map);
        *commands.lock().unwrap_or_else(|e| e.into_inner()) = map;
        let refs: Vec<&dyn IsMenuItem> = built.iter().map(|b| b.as_ref()).collect();
        Menu::with_items(&refs).unwrap_or_else(|_| Menu::new())
    }

    impl Tray {
        pub fn update(&self, state: TrayState) {
            let commands = self.commands.clone();
            let _ = slint::invoke_from_event_loop(move || {
                ICON.with(|icon| {
                    if let Some(icon) = icon.borrow().as_ref() {
                        icon.set_menu(Some(Box::new(menu_for(&state, &commands))));
                        let _ = icon.set_icon(super::native::icon(state.timer_running));
                        let _ = icon.set_tooltip(Some(tooltip(state.timer_running)));
                    }
                });
            });
        }
    }

    /// Creates the icon once the event loop runs (macOS needs its
    /// application started first). Clicking the icon opens the window on
    /// Windows; the menu has "Open Hi Day" everywhere.
    pub fn spawn(on_command: impl Fn(TrayCommand) + Send + Sync + 'static) -> Option<Tray> {
        let commands: Commands = Arc::default();
        let on_command = Arc::new(on_command);
        {
            let (commands, on_command) = (commands.clone(), on_command.clone());
            MenuEvent::set_event_handler(Some(move |event: MenuEvent| {
                let command = commands.lock().unwrap_or_else(|e| e.into_inner()).get(event.id()).cloned().or_else(|| {
                    APP_MENU_COMMANDS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(event.id()).cloned())
                });
                if let Some(command) = command {
                    on_command(command);
                }
            }));
        }
        {
            let on_command = on_command.clone();
            TrayIconEvent::set_event_handler(Some(move |event: TrayIconEvent| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                    on_command(TrayCommand::Show(None));
                }
            }));
        }
        let tray = Tray { commands };
        let initial = tray.commands.clone();
        let _ = slint::invoke_from_event_loop(move || {
            #[cfg(target_os = "macos")]
            install_app_menu();
            let built = TrayIconBuilder::new()
                .with_tooltip(tooltip(false))
                .with_menu(Box::new(menu_for(&TrayState::default(), &initial)))
                .with_menu_on_left_click(cfg!(target_os = "macos"));
            let built = match icon(false) {
                Some(icon) => built.with_icon(icon),
                None => built,
            };
            match built.build() {
                Ok(icon) => ICON.with(|slot| *slot.borrow_mut() = Some(icon)),
                Err(e) => eprintln!("tray unavailable: {e}"),
            }
        });
        Some(tray)
    }
}
