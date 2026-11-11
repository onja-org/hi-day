//! Linux tray via StatusNotifierItem over D-Bus (`ksni`): no GTK, so
//! nothing extra to bundle and no second GUI main loop to run.

use crate::TrayCommand;

pub struct HidayTray {
    on_command: Box<dyn Fn(TrayCommand) + Send>,
    /// Preferences that only mean something while signed in are shown then.
    pub signed_in: bool,
    pub auto_start_timer: bool,
}

impl ksni::Tray for HidayTray {
    fn id(&self) -> String {
        "io.hiday.app".into()
    }

    fn title(&self) -> String {
        "Hi Day".into()
    }

    fn icon_pixmap(&self) -> Vec<ksni::Icon> {
        vec![dot_icon(32)]
    }

    fn activate(&mut self, _x: i32, _y: i32) {
        (self.on_command)(TrayCommand::Show);
    }

    fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
        use ksni::menu::StandardItem;
        vec![
            StandardItem {
                label: "Open Hi Day".into(),
                activate: Box::new(|tray: &mut Self| (tray.on_command)(TrayCommand::Show)),
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "Start / Stop timer".into(),
                activate: Box::new(|tray: &mut Self| (tray.on_command)(TrayCommand::ToggleTimer)),
                ..Default::default()
            }
            .into(),
            ksni::menu::SubMenu {
                label: "Preferences".into(),
                submenu: if self.signed_in {
                    vec![ksni::menu::CheckmarkItem {
                        label: "Start timer when the computer starts".into(),
                        checked: self.auto_start_timer,
                        activate: Box::new(|tray: &mut Self| (tray.on_command)(TrayCommand::ToggleAutoStartTimer)),
                        ..Default::default()
                    }
                    .into()]
                } else {
                    vec![StandardItem { label: "Sign in to change preferences".into(), enabled: false, ..Default::default() }.into()]
                },
                ..Default::default()
            }
            .into(),
            StandardItem {
                label: "About Hi Day".into(),
                activate: Box::new(|tray: &mut Self| (tray.on_command)(TrayCommand::About)),
                ..Default::default()
            }
            .into(),
            ksni::MenuItem::Separator,
            StandardItem {
                label: "Quit".into(),
                activate: Box::new(|tray: &mut Self| (tray.on_command)(TrayCommand::Quit)),
                ..Default::default()
            }
            .into(),
        ]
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
    match (HidayTray { on_command: Box::new(on_command), signed_in: false, auto_start_timer: true }).spawn() {
        Ok(handle) => Some(handle),
        Err(err) => {
            eprintln!("tray unavailable: {err}");
            None
        }
    }
}
