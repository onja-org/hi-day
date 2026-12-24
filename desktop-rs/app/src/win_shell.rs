//! Windows toasts that replace and withdraw their own kind (Electron's one
//! Notification per slot, closed before the next), which notify-rust's
//! Windows backend can't: it neither tags a toast nor removes one.

use windows::core::HSTRING;
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

/// Every toast of ours is in this group; the tag is its kind.
const GROUP: &str = "hiday";

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

/// Shows a toast as `tag`, replacing the last one of that tag (on screen
/// and in Action Center). `on_click` runs on a click while it's on screen.
pub fn show_toast(tag: &str, title: &str, body: &str, on_click: impl Fn() + Send + 'static) -> windows::core::Result<()> {
    let xml = format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",
        escape(title),
        escape(body)
    );
    let document = XmlDocument::new()?;
    document.LoadXml(&HSTRING::from(xml))?;
    let toast = ToastNotification::CreateToastNotification(&document)?;
    toast.SetTag(&HSTRING::from(tag))?;
    toast.SetGroup(&HSTRING::from(GROUP))?;
    toast.Activated(&TypedEventHandler::new(move |_, _| {
        on_click();
        Ok(())
    }))?;
    ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(hiday_core::win::APP_ID))?.Show(&toast)
}

/// Takes the toast of `tag` back out of Action Center, read or not.
pub fn withdraw_toast(tag: &str) {
    if let Ok(history) = ToastNotificationManager::History() {
        let _ = history.RemoveGroupedTagWithId(&HSTRING::from(tag), &HSTRING::from(GROUP), &HSTRING::from(hiday_core::win::APP_ID));
    }
}

