//! macOS notifications through UserNotifications. Only an app bundle can
//! use it (outside one, the framework throws), so a bare binary — `cargo
//! run` — skips them. Permission is asked once, on the first notification.
#![cfg(target_os = "macos")]

use std::sync::{Once, OnceLock};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, ClassType};
use objc2_foundation::{NSArray, NSBundle, NSError, NSString};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification, UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
    UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};

fn in_bundle() -> bool {
    NSBundle::mainBundle().bundleIdentifier().is_some()
}

/// Calls `on_click` when one of our notifications is clicked, including one
/// left from before a restart, and shows them while Hi Day is in front too
/// (macOS otherwise drops those). Set before the app finishes launching.
pub fn on_click(on_click: impl Fn() + Send + Sync + 'static) {
    if !in_bundle() || ON_CLICK.set(Box::new(on_click)).is_err() {
        return;
    }
    // SAFETY: `new` on a plain NSObject subclass.
    let delegate: Retained<Delegate> = unsafe { msg_send![Delegate::class(), new] };
    UNUserNotificationCenter::currentNotificationCenter().setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The centre holds it weakly: it lives as long as the app.
    std::mem::forget(delegate);
}

static ON_CLICK: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

define_class!(
    // SAFETY: NSObject has no subclassing requirements; no ivars, no Drop.
    #[unsafe(super(NSObject))]
    #[name = "HiDayNotificationDelegate"]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn clicked(&self, _center: &UNUserNotificationCenter, _response: &UNNotificationResponse, done: &block2::DynBlock<dyn Fn()>) {
            if let Some(on_click) = ON_CLICK.get() {
                on_click();
            }
            done.call(());
        }

        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn in_front(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            done: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            done.call((UNNotificationPresentationOptions::Banner | UNNotificationPresentationOptions::List,));
        }
    }
);

/// Shows it in place of the last one with the same `id`.
pub fn show(id: &str, title: &str, body: &str) {
    if !in_bundle() {
        eprintln!("notification (not shown outside an app bundle): {title}: {body}");
        return;
    }
    let center = UNUserNotificationCenter::currentNotificationCenter();
    static ASKED: Once = Once::new();
    ASKED.call_once(|| {
        let done = RcBlock::new(|granted: Bool, _error: *mut NSError| {
            if !granted.as_bool() {
                eprintln!("notifications: not allowed in System Settings");
            }
        });
        center.requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &done);
    });
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(title));
    content.setBody(&NSString::from_str(body));
    let id = NSString::from_str(id);
    center.removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&[id.clone()]));
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
    center.addNotificationRequest_withCompletionHandler(&request, None);
}

/// Takes the notification `id` back out of Notification Centre.
pub fn withdraw(id: &str) {
    if in_bundle() {
        UNUserNotificationCenter::currentNotificationCenter()
            .removeDeliveredNotificationsWithIdentifiers(&NSArray::from_retained_slice(&[NSString::from_str(id)]));
    }
}
