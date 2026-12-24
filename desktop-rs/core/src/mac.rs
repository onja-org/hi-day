//! What macOS knows — the counterparts of Electron's `powerMonitor`,
//! `@paymoapp/active-window`, `desktopCapturer` and `systemPreferences` there.
//!
//! Written on Linux and only type-checked there (no macOS SDK may be used
//! off a Mac): every function here needs a run on a real Mac before it can
//! be trusted. See docs/win-mac-porting.md for what each mirrors.
#![cfg(target_os = "macos")]

use std::ptr::NonNull;
use std::sync::Arc;
use std::time::Duration;

use block2::RcBlock;
use objc2::runtime::AnyObject;
use objc2_app_kit::NSWorkspace;
use objc2_core_foundation::CFArray;
use objc2_core_graphics::{
    kCGNullWindowID, CGDataProvider, CGEventSource, CGEventSourceStateID, CGEventType, CGImage, CGMainDisplayID,
    CGPreflightScreenCaptureAccess, CGRequestScreenCaptureAccess, CGWindowListCopyWindowInfo, CGWindowListOption,
};
use objc2_foundation::{NSArray, NSDictionary, NSDistributedNotificationCenter, NSNotification, NSNumber, NSString};

use crate::capture::Focus;
use crate::os::PowerEvent;

// --- Idle, version, boot --------------------------------------------------------

/// Time since the last keyboard or mouse input in this login session — what
/// `powerMonitor.getSystemIdleTime()` reads (any input event type).
pub fn system_idle() -> Option<Duration> {
    let seconds = CGEventSource::seconds_since_last_event_type(CGEventSourceStateID::CombinedSessionState, CGEventType(u32::MAX));
    (seconds.is_finite() && seconds >= 0.0).then(|| Duration::from_secs_f64(seconds))
}

fn sysctl_string(name: &str) -> Option<String> {
    let name = std::ffi::CString::new(name).ok()?;
    let mut buf = vec![0u8; 256];
    let mut len = buf.len();
    // SAFETY: a buffer and its length; sysctl writes at most `len` bytes.
    let rc = unsafe { libc::sysctlbyname(name.as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) };
    if rc != 0 {
        return None;
    }
    buf.truncate(len);
    let text = String::from_utf8_lossy(&buf).trim_end_matches('\0').trim().to_owned();
    (!text.is_empty()).then_some(text)
}

/// What Node's `os.release()` reports on macOS: the Darwin kernel release
/// ("23.5.0"), not the marketing version.
pub fn os_version() -> Option<String> {
    sysctl_string("kern.osrelease")
}

/// A new value every boot — what auto-start.ts reads with `sysctl`.
pub fn boot_id() -> Option<String> {
    sysctl_string("kern.bootsessionuuid").map(|id| format!("id:{id}"))
}

// --- Permissions ------------------------------------------------------------------

/// Screen Recording: needed for window titles and screenshots. Never prompts.
pub fn screen_recording_granted() -> bool {
    CGPreflightScreenCaptureAccess()
}

/// Asks for Screen Recording (the system dialog, the first time only; after
/// that it's System Settings). The grant takes effect after a relaunch.
pub fn request_screen_recording() -> bool {
    CGRequestScreenCaptureAccess()
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrusted() -> bool;
}

/// Accessibility: needed only to read Firefox's address bar. Never prompts.
pub fn accessibility_trusted() -> bool {
    // SAFETY: no arguments; reads this process's trust.
    unsafe { AXIsProcessTrusted() }
}

/// Asks for Accessibility: puts Hi Day in that list in System Settings
/// (which otherwise doesn't show it) and says where to switch it on.
pub fn request_accessibility() -> bool {
    use objc2_core_foundation::{CFBoolean, CFDictionary, CFString};
    #[link(name = "ApplicationServices", kind = "framework")]
    unsafe extern "C" {
        static kAXTrustedCheckOptionPrompt: &'static CFString;
        fn AXIsProcessTrustedWithOptions(options: &CFDictionary<CFString, CFBoolean>) -> bool;
    }
    // SAFETY: a constant key, and a dictionary that outlives the call.
    unsafe {
        let options = CFDictionary::<CFString, CFBoolean>::from_slices(&[kAXTrustedCheckOptionPrompt], &[CFBoolean::new(true)]);
        AXIsProcessTrustedWithOptions(&options)
    }
}

/// System Settings → Privacy & Security, at a pane (Electron's SETTINGS_DEEP_LINKS).
pub fn privacy_settings_url(pane: &str) -> String {
    let anchor = match pane {
        "accessibility" => "Privacy_Accessibility",
        "automation" => "Privacy_Automation",
        _ => "Privacy_ScreenCapture",
    };
    format!("x-apple.systempreferences:com.apple.preference.security?{anchor}")
}

/// Whether an app is installed, wherever it was put.
pub fn app_installed(bundle_id: &str) -> bool {
    NSWorkspace::sharedWorkspace().URLForApplicationWithBundleIdentifier(&NSString::from_str(bundle_id)).is_some()
}

/// Whether this Mac writes a 12-hour clock: its region's, or what Settings
/// says instead. "j" asks for the hour as preferred, "a" is its AM/PM.
pub fn twelve_hour_clock() -> bool {
    use objc2_foundation::{NSDateFormatter, NSLocale};
    let locale = NSLocale::currentLocale();
    NSDateFormatter::dateFormatFromTemplate_options_locale(&NSString::from_str("j"), 0, Some(&locale)).is_some_and(|f| f.to_string().contains('a'))
}

// --- The Dock, and being opened again --------------------------------------------

/// "●" on the Dock icon while tracking, as Electron's. Main thread only.
pub fn set_dock_badge(tracking: bool) {
    let Some(main) = objc2::MainThreadMarker::new() else { return };
    let label = tracking.then(|| NSString::from_str("●"));
    objc2_app_kit::NSApplication::sharedApplication(main).dockTile().setBadgeLabel(label.as_deref());
}

/// Calls `on_open` when macOS asks the running app to come back: a click on
/// its Dock icon, opening it again, or a `hiday://` link. winit passes none
/// of these on. Main thread, once the app has started: AppKit installs its
/// own handlers as it does.
pub fn watch_reopen(on_open: impl Fn() + Send + Sync + 'static) {
    use objc2::{define_class, msg_send, rc::Retained, runtime::NSObject, sel, ClassType};
    use std::sync::OnceLock;
    static ON_OPEN: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();
    define_class!(
        // SAFETY: NSObject has no subclassing requirements; no ivars, no Drop.
        #[unsafe(super(NSObject))]
        #[name = "HiDayReopenHandler"]
        struct ReopenHandler;
        impl ReopenHandler {
            #[unsafe(method(opened:reply:))]
            fn opened(&self, _event: &AnyObject, _reply: &AnyObject) {
                if let Some(on_open) = ON_OPEN.get() {
                    on_open();
                }
            }
        }
    );
    if ON_OPEN.set(Box::new(on_open)).is_err() {
        return;
    }
    const fn code(c: &[u8; 4]) -> u32 {
        u32::from_be_bytes(*c)
    }
    let Some(manager) = objc2::runtime::AnyClass::get(c"NSAppleEventManager") else { return };
    // SAFETY: the documented signatures; the manager doesn't retain its
    // handler, so it's leaked to live as long as the app.
    unsafe {
        let handler: Retained<ReopenHandler> = msg_send![ReopenHandler::class(), new];
        let manager: Retained<AnyObject> = msg_send![manager, sharedAppleEventManager];
        for (class, id) in [(b"aevt", b"rapp"), (b"GURL", b"GURL")] {
            let _: () = msg_send![&*manager, setEventHandler: &*handler, andSelector: sel!(opened:reply:), forEventClass: code(class), andEventID: code(id)];
        }
        std::mem::forget(handler);
    }
}

/// Leaves `scheme` links to `bundle_id` where that app is installed.
pub fn leave_links_to(scheme: &str, bundle_id: &str) {
    use objc2_core_foundation::{CFRetained, CFString};
    #[link(name = "CoreServices", kind = "framework")]
    unsafe extern "C" {
        fn LSCopyDefaultHandlerForURLScheme(scheme: &CFString) -> Option<NonNull<CFString>>;
        fn LSSetDefaultHandlerForURLScheme(scheme: &CFString, bundle_id: &CFString) -> i32;
    }
    if NSWorkspace::sharedWorkspace().URLForApplicationWithBundleIdentifier(&NSString::from_str(bundle_id)).is_none() {
        return;
    }
    let (scheme_ref, wanted) = (CFString::from_str(scheme), CFString::from_str(bundle_id));
    // SAFETY: a "Copy" function: the string is ours to release.
    let current = unsafe { LSCopyDefaultHandlerForURLScheme(&scheme_ref).map(|p| CFRetained::from_raw(p)) };
    if current.is_some_and(|c| c.to_string().eq_ignore_ascii_case(bundle_id)) {
        return;
    }
    // SAFETY: two valid strings.
    let status = unsafe { LSSetDefaultHandlerForURLScheme(&scheme_ref, &wanted) };
    if status != 0 {
        eprintln!("{scheme}:// links: could not leave them to {bundle_id} ({status})");
    }
}

// --- The app in front -----------------------------------------------------------------

/// The frontmost app as NSWorkspace names it (`localizedName`, as
/// @paymoapp/active-window does), with its pid and bundle id.
pub struct Frontmost {
    pub name: String,
    pub pid: i32,
    pub bundle_id: String,
}

pub fn frontmost() -> Option<Frontmost> {
    let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    Some(Frontmost {
        name: app.localizedName()?.to_string(),
        pid: app.processIdentifier(),
        bundle_id: app.bundleIdentifier().map(|b| b.to_string()).unwrap_or_default(),
    })
}

/// The title of `pid`'s topmost on-screen window that has one, from the
/// window server — readable only with Screen Recording. A popup without a
/// title is skipped for the window under it, as @paymoapp does.
pub fn window_title(pid: i32) -> String {
    let options = CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
    let Some(list) = CGWindowListCopyWindowInfo(options, kCGNullWindowID) else { return String::new() };
    // SAFETY: CFArray and NSArray are toll-free bridged; each element is a
    // dictionary of window properties keyed by strings.
    let windows: &NSArray<NSDictionary<NSString, AnyObject>> = unsafe { &*(&*list as *const CFArray as *const NSArray<_>) };
    let (pid_key, name_key) = (NSString::from_str("kCGWindowOwnerPID"), NSString::from_str("kCGWindowName"));
    for window in windows.iter() {
        let owner = window.objectForKey(&pid_key).and_then(|o| o.downcast::<NSNumber>().ok()).map(|n| n.intValue());
        if owner != Some(pid) {
            continue;
        }
        if let Some(name) = window.objectForKey(&name_key).and_then(|o| o.downcast::<NSString>().ok()) {
            let name = name.to_string();
            if !name.is_empty() {
                return name;
            }
        }
    }
    String::new()
}

/// The window in front for a sample, and whether its title was withheld
/// for want of Screen Recording (then reported as `permission-denied`).
pub fn foreground() -> Option<(Focus, bool)> {
    let app = frontmost()?;
    let granted = screen_recording_granted();
    let title = if granted { window_title(app.pid) } else { String::new() };
    Some((Focus { app_name: app.name, title }, !granted))
}

// --- Screenshots ------------------------------------------------------------------------

/// The main display at full resolution, as JPEG; `None` without Screen
/// Recording (macOS would hand back only the wallpaper).
pub fn capture_main_display() -> Option<Vec<u8>> {
    if !screen_recording_granted() {
        return None;
    }
    #[allow(deprecated)] // ScreenCaptureKit is async-only; this still works through macOS 15.
    let image = objc2_core_graphics::CGDisplayCreateImage(CGMainDisplayID())?;
    let (width, height) = (CGImage::width(Some(&image)), CGImage::height(Some(&image)));
    let (bits, stride) = (CGImage::bits_per_pixel(Some(&image)), CGImage::bytes_per_row(Some(&image)));
    if bits != 32 || width == 0 || height == 0 {
        return None;
    }
    let provider = CGImage::data_provider(Some(&image))?;
    let data = CGDataProvider::data(Some(&provider))?.to_vec();
    if data.len() < stride * height {
        return None;
    }
    // 32-bit little-endian (the norm) is B, G, R, A; big-endian is A, R, G, B.
    const BYTE_ORDER_MASK: u32 = 0x7000;
    const BYTE_ORDER_32_LITTLE: u32 = 0x2000;
    let little = CGImage::bitmap_info(Some(&image)).0 & BYTE_ORDER_MASK == BYTE_ORDER_32_LITTLE;
    let mut rgb = Vec::with_capacity(width * height * 3);
    for row in data.chunks(stride).take(height) {
        for p in row[..width * 4].chunks_exact(4) {
            rgb.extend_from_slice(&if little { [p[2], p[1], p[0]] } else { [p[1], p[2], p[3]] });
        }
    }
    crate::screenshot::encode_jpeg(&rgb, width as u32, height as u32)
}

// --- Sleep, wake, power off, lock ----------------------------------------------------------

/// Runs `handler` off the observer's (main) thread but waits for it, up to
/// three seconds: long enough to write a stop before the machine sleeps,
/// short enough that the UI never hangs on a slow network.
fn run_bounded<T: Copy + Send + 'static>(handler: &Arc<dyn Fn(T) + Send + Sync>, value: T) {
    let (handler, (tx, rx)) = (handler.clone(), std::sync::mpsc::channel());
    std::thread::spawn(move || {
        handler(value);
        let _ = tx.send(());
    });
    let _ = rx.recv_timeout(Duration::from_secs(3));
}

/// NSWorkspace's will-sleep, did-wake and will-power-off, delivered on the
/// main run loop (Slint's event loop). The observers live for the process.
/// Also the app's own will-terminate: a quit from the Dock, Activity Monitor
/// or an Apple Event ends the process without returning from the event
/// loop, so it's handled as a power-off (the timer paused first), as
/// Electron's before-quit catches it. Hi Day's own Quit never gets here.
pub fn watch_power(on_event: impl Fn(PowerEvent) + Send + Sync + 'static) -> bool {
    use objc2_app_kit::{
        NSApplicationWillTerminateNotification, NSWorkspaceDidWakeNotification, NSWorkspaceWillPowerOffNotification,
        NSWorkspaceWillSleepNotification,
    };
    let handler: Arc<dyn Fn(PowerEvent) + Send + Sync> = Arc::new(on_event);
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    // SAFETY: the notification names are AppKit's constants.
    let names = unsafe {
        [
            (NSWorkspaceWillSleepNotification, PowerEvent::Sleeping),
            (NSWorkspaceDidWakeNotification, PowerEvent::Woke),
            (NSWorkspaceWillPowerOffNotification, PowerEvent::ShuttingDown),
        ]
    };
    for (name, event) in names {
        let handler = handler.clone();
        let block = RcBlock::new(move |_: NonNull<NSNotification>| run_bounded(&handler, event));
        // SAFETY: a block that only calls a thread-safe handler; no object filter.
        let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block) };
        std::mem::forget(token);
    }
    let block = RcBlock::new(move |_: NonNull<NSNotification>| run_bounded(&handler, PowerEvent::ShuttingDown));
    // SAFETY: as above; the app's own notification centre.
    let token = unsafe {
        objc2_foundation::NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(NSApplicationWillTerminateNotification),
            None,
            None,
            &block,
        )
    };
    std::mem::forget(token);
    true
}

/// The screen lock, from the distributed notifications loginwindow posts.
pub fn watch_screen_lock(on_change: impl Fn(bool) + Send + Sync + 'static) -> bool {
    let handler: Arc<dyn Fn(bool) + Send + Sync> = Arc::new(on_change);
    let center = NSDistributedNotificationCenter::defaultCenter();
    for (name, locked) in [("com.apple.screenIsLocked", true), ("com.apple.screenIsUnlocked", false)] {
        let handler = handler.clone();
        let block = RcBlock::new(move |_: NonNull<NSNotification>| handler(locked));
        let name = NSString::from_str(name);
        // SAFETY: as above.
        let token = unsafe { center.addObserverForName_object_queue_usingBlock(Some(&name), None, None, &block) };
        std::mem::forget(token);
    }
    true
}

/// Lets a process with no running event loop (the URL side-car) see
/// NSWorkspace's frontmost app change: it's updated from the run loop.
pub fn spin_run_loop() {
    use objc2_core_foundation::{kCFRunLoopDefaultMode, CFRunLoop};
    // SAFETY: reading an immutable CoreFoundation constant.
    let mode = unsafe { kCFRunLoopDefaultMode };
    CFRunLoop::run_in_mode(mode, 0.0001, true);
}
