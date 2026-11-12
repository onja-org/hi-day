//! macOS notifications through UserNotifications. Only an app bundle can
//! use it (outside one, the framework throws), so a bare binary — `cargo
//! run` — skips them. Permission is asked once, on the first notification.
#![cfg(target_os = "macos")]

use std::sync::Once;

use block2::RcBlock;
use objc2::runtime::Bool;
use objc2_foundation::{NSBundle, NSError, NSString};
use objc2_user_notifications::{UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationRequest, UNUserNotificationCenter};

fn in_bundle() -> bool {
    NSBundle::mainBundle().bundleIdentifier().is_some()
}

pub fn show(title: &str, body: &str) {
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
    let id = NSString::from_str(&format!("hiday-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos())));
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&id, &content, None);
    center.addNotificationRequest_withCompletionHandler(&request, None);
}
