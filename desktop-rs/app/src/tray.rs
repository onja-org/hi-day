//! Linux tray via StatusNotifierItem over D-Bus (`ksni`): no GTK, so
//! nothing extra to bundle and no second GUI main loop to run.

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

/// Electron's recording indicator: one icon while a timer runs, another
/// while not, decoded once from the PNGs it ships.
fn indicator(recording: bool) -> Vec<ksni::Icon> {
    use std::sync::OnceLock;
    static ICONS: OnceLock<[Vec<ksni::Icon>; 2]> = OnceLock::new();
    let icons = ICONS.get_or_init(|| {
        [
            decode(include_bytes!("../assets/icon-idle.png")),
            decode(include_bytes!("../assets/icon-recording.png")),
        ]
    });
    icons[usize::from(recording)].clone()
}

/// A PNG as the StatusNotifier's ARGB32 (network order), at a few sizes.
fn decode(png: &[u8]) -> Vec<ksni::Icon> {
    let Ok(image) = image::load_from_memory_with_format(png, image::ImageFormat::Png) else { return vec![dot_icon(32)] };
    [22u32, 32, 48, 64]
        .iter()
        .map(|&size| {
            let rgba = image.resize_exact(size, size, image::imageops::FilterType::Lanczos3).to_rgba8();
            let data = rgba.pixels().flat_map(|p| [p[3], p[0], p[1], p[2]]).collect();
            ksni::Icon { width: size as i32, height: size as i32, data }
        })
        .collect()
}

pub struct HidayTray {
    on_command: Box<dyn Fn(TrayCommand) + Send>,
    pub state: TrayState,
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
        ksni::ToolTip {
            title: if self.state.timer_running { "Hi Day — tracking" } else { "Hi Day — not tracking" }.into(),
            ..Default::default()
        }
    }

    fn activate(&mut self, _x: i32, _y: i32) {
        (self.on_command)(TrayCommand::Show);
    }

    /// Main's tray-menu.ts, minus what this app doesn't have yet (the
    /// compact views, the close choice, the updater).
    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        use ksni::menu::{CheckmarkItem, StandardItem, SubMenu};
        let st = &self.state;
        let item = |label: String, command: fn() -> TrayCommand| -> ksni::MenuItem<Self> {
            StandardItem { label, activate: Box::new(move |t: &mut Self| (t.on_command)(command())), ..Default::default() }.into()
        };
        let heading = |label: String| -> ksni::MenuItem<Self> { StandardItem { label, enabled: false, ..Default::default() }.into() };
        let mut menu: Vec<ksni::MenuItem<Self>> = Vec::new();
        if st.signed_in {
            // One item reading whichever way the timer isn't.
            menu.push(item(if st.timer_running { "Stop timer" } else { "Start timer" }.into(), || TrayCommand::ToggleTimer));
            if st.web_app_url.is_some() {
                menu.push(item("Add time note…".into(), || TrayCommand::OpenWeb(NOTES)));
            }
        }
        menu.push(item("Open Hi Day".into(), || TrayCommand::Show));
        if st.signed_in && !st.recent_projects.is_empty() {
            menu.push(ksni::MenuItem::Separator);
            menu.push(heading("Recent projects".into()));
            for (id, name) in &st.recent_projects {
                let id = id.clone();
                menu.push(
                    StandardItem {
                        label: menu_label(name),
                        activate: Box::new(move |t: &mut Self| (t.on_command)(TrayCommand::TrackProject(id.clone()))),
                        ..Default::default()
                    }
                    .into(),
                );
            }
        }
        if st.signed_in {
            menu.push(ksni::MenuItem::Separator);
            menu.push(heading(format!("Signed in as {}", if st.name.is_empty() { &st.email } else { &st.name })));
            if !st.name.is_empty() {
                menu.push(heading(st.email.clone()));
            }
            if !st.organisation_name.is_empty() {
                menu.push(heading(st.organisation_name.clone()));
            }
            menu.push(item("Sign out…".into(), || TrayCommand::SignOut));
        }
        if st.web_app_url.is_some() {
            menu.push(ksni::MenuItem::Separator);
            menu.push(item("Open dashboard".into(), || TrayCommand::OpenWeb(DASHBOARD)));
            if st.signed_in {
                menu.push(item("Add/Edit time".into(), || TrayCommand::OpenWeb(TIMESHEET)));
            }
        }
        menu.push(ksni::MenuItem::Separator);
        menu.push(
            SubMenu {
                label: "Preferences".into(),
                submenu: {
                    let mut items: Vec<ksni::MenuItem<Self>> = vec![CheckmarkItem {
                        // Named for what it governs: the full window never floats.
                        label: "Always on top (compact views)".into(),
                        checked: st.pin_small,
                        activate: Box::new(|t: &mut Self| (t.on_command)(TrayCommand::TogglePinSmall)),
                        ..Default::default()
                    }
                    .into(), CheckmarkItem {
                        label: "Start Hi Day when you log in".into(),
                        checked: st.launch_at_login,
                        activate: Box::new(|t: &mut Self| (t.on_command)(TrayCommand::ToggleLaunchAtLogin)),
                        ..Default::default()
                    }
                    .into()];
                    // The only way back from a remembered close choice.
                    if st.close_choice_remembered {
                        items.push(item("Ask before closing again".into(), || TrayCommand::ForgetCloseChoice));
                    }
                    if st.signed_in {
                        items.push(
                            CheckmarkItem {
                                label: "Start timer when the computer starts".into(),
                                checked: st.auto_start_timer,
                                activate: Box::new(|t: &mut Self| (t.on_command)(TrayCommand::ToggleAutoStartTimer)),
                                ..Default::default()
                            }
                            .into(),
                        );
                    }
                    items
                },
                ..Default::default()
            }
            .into(),
        );
        menu.push(item("About Hi Day".into(), || TrayCommand::About));
        menu.push(ksni::MenuItem::Separator);
        menu.push(item("Quit".into(), || TrayCommand::Quit));
        menu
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
pub fn spawn(on_command: impl Fn(TrayCommand) + Send + 'static) -> Option<ksni::blocking::Handle<HidayTray>> {
    use ksni::blocking::TrayMethods;
    match (HidayTray { on_command: Box::new(on_command), state: TrayState { auto_start_timer: true, ..Default::default() } }).spawn() {
        Ok(handle) => Some(handle),
        Err(err) => {
            eprintln!("tray unavailable: {err}");
            None
        }
    }
}
