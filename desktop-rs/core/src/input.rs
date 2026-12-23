//! Keystrokes, mouse clicks and pointer travel per activity period: the
//! Electron agent's `input-counter.ts` and `input-hook.ts`. Counts only:
//! never which key, what was typed, or where the pointer was or clicked.
//!
//! A period is either really counted or "not available": `take()` gives
//! `None` for any period counting didn't cover from start to end, and the
//! sample then carries no counts, which the web shows as not available,
//! never as 0. The active percentage doesn't come from here and works
//! the same wherever counting can't.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

/// One period's input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InputCounts {
    pub keystrokes: u64,
    pub mouse_clicks: u64,
    /// Distance the pointer travelled, in screen pixels.
    pub mouse_movement: u64,
}

/// Why counting can't run, as Electron names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unavailable {
    /// Wayland blocks global input monitoring. A hook would see only
    /// XWayland apps, giving wrong numbers rather than none.
    Wayland,
    /// macOS without the permission to monitor input.
    Permission,
    /// The hook refused to start (no XInput2, antivirus on Windows).
    Blocked,
    /// No hook on this platform in this build.
    Missing,
}

/// What a hook reports into. Key codes are kept only while the key is
/// held, to tell auto-repeat from a new press; the pointer's last position
/// only to measure the next step. Neither leaves memory.
#[derive(Debug, Default)]
pub struct Tally {
    running: bool,
    /// The hook stopped hearing input (its display went away): what it
    /// counted since isn't a real zero.
    lost: bool,
    keystrokes: u64,
    mouse_clicks: u64,
    mouse_movement: f64,
    held: HashSet<u32>,
    last_point: Option<(f64, f64)>,
}

impl Tally {
    pub fn key_down(&mut self, code: u32) {
        if self.running && self.held.insert(code) {
            self.keystrokes += 1;
        }
    }
    /// The hook can't hear input any more.
    pub fn lose(&mut self) {
        self.lost = true;
    }
    pub fn key_up(&mut self, code: u32) {
        self.held.remove(&code);
    }
    pub fn mouse_down(&mut self) {
        if self.running {
            self.mouse_clicks += 1;
        }
    }
    pub fn mouse_move(&mut self, x: f64, y: f64) {
        if !self.running {
            return;
        }
        if let Some((px, py)) = self.last_point {
            self.mouse_movement += (x - px).hypot(y - py);
        }
        self.last_point = Some((x, y));
    }
    fn take_counts(&mut self) -> InputCounts {
        let counts = InputCounts {
            keystrokes: self.keystrokes,
            mouse_clicks: self.mouse_clicks,
            mouse_movement: self.mouse_movement.round() as u64,
        };
        self.keystrokes = 0;
        self.mouse_clicks = 0;
        self.mouse_movement = 0.0;
        counts
    }
    fn reset(&mut self) {
        self.take_counts();
        self.held.clear();
        self.last_point = None;
    }
}

pub type SharedTally = Arc<Mutex<Tally>>;

fn lock(tally: &SharedTally) -> std::sync::MutexGuard<'_, Tally> {
    tally.lock().unwrap_or_else(|e| e.into_inner())
}

/// A global input hook: reports into the tally between `start` and `stop`.
pub trait InputHook: Send {
    fn start(&mut self, tally: SharedTally) -> Result<(), String>;
    fn stop(&mut self);
}

type Blocker = Box<dyn Fn() -> Option<Unavailable> + Send>;
type LoadHook = Box<dyn FnOnce() -> Option<Box<dyn InputHook>> + Send>;

/// Counts while a timer runs with "Record activity" on: `start` and `stop`
/// follow the activity sampler exactly, and each period it closes `take`s
/// its counts.
pub struct InputCounter {
    tally: SharedTally,
    blocker: Blocker,
    load_hook: Option<LoadHook>,
    hook: Option<Box<dyn InputHook>>,
    running: bool,
    /// Counting has been on for the whole current period.
    whole_period: bool,
    reason: Option<Unavailable>,
}

impl InputCounter {
    /// `blocker` is asked at every start and every period: a permission can
    /// be granted or taken back mid-session. `load_hook` runs once, the
    /// first time counting may start.
    pub fn new(
        blocker: impl Fn() -> Option<Unavailable> + Send + 'static,
        load_hook: impl FnOnce() -> Option<Box<dyn InputHook>> + Send + 'static,
    ) -> Self {
        Self {
            tally: SharedTally::default(),
            blocker: Box::new(blocker),
            load_hook: Some(Box::new(load_hook)),
            hook: None,
            running: false,
            whole_period: false,
            reason: None,
        }
    }

    /// The platform's: XInput2 on X11, low-level hooks on Windows, an event
    /// tap on macOS (with Accessibility allowed), nothing on Wayland.
    pub fn for_this_platform() -> Self {
        Self::new(platform_blocker, platform_hook)
    }

    /// Why counts aren't being collected, `None` while they are.
    pub fn unavailable(&self) -> Option<Unavailable> {
        self.reason
    }

    /// The timer started with Record activity on.
    pub fn start(&mut self) {
        lock(&self.tally).reset();
        self.whole_period = self.try_listen();
    }

    /// The timer stopped, or Record activity went off.
    pub fn stop(&mut self) {
        self.unlisten();
        self.whole_period = false;
        lock(&self.tally).reset();
    }

    /// This period's counts, `None` when it wasn't counted throughout, then
    /// starts the next. A hook that couldn't start is retried here, so a
    /// permission granted mid-session counts from the next period on.
    pub fn take(&mut self) -> Option<InputCounts> {
        let blocked = (self.blocker)();
        let (counts, lost) = {
            let mut tally = lock(&self.tally);
            (tally.take_counts(), tally.lost)
        };
        let counted = self.whole_period && blocked.is_none() && !lost;
        // A revoked permission doesn't stop a hook loudly, it just goes
        // quiet, which would read as a real zero. Nor does a hook whose
        // display went away. Either way it's started afresh if it can be.
        if self.running && (blocked.is_some() || lost) {
            self.unlisten();
        }
        self.whole_period = self.running || self.try_listen();
        counted.then_some(counts)
    }

    fn try_listen(&mut self) -> bool {
        if self.running {
            return true;
        }
        if let Some(blocker) = (self.blocker)() {
            self.reason = Some(blocker);
            return false;
        }
        if let Some(load) = self.load_hook.take() {
            self.hook = load();
        }
        let Some(hook) = self.hook.as_mut() else {
            self.reason = Some(Unavailable::Missing);
            return false;
        };
        // Running before the hook starts: its first report (where the
        // pointer starts) mustn't be dropped.
        {
            let mut tally = lock(&self.tally);
            tally.running = true;
            tally.lost = false;
        }
        if let Err(e) = hook.start(self.tally.clone()) {
            eprintln!("input counts: the hook refused to start: {e}");
            lock(&self.tally).running = false;
            self.reason = Some(Unavailable::Blocked);
            return false;
        }
        self.running = true;
        self.reason = None;
        true
    }

    fn unlisten(&mut self) {
        if !self.running {
            return;
        }
        self.running = false;
        lock(&self.tally).running = false;
        if let Some(hook) = self.hook.as_mut() {
            hook.stop();
        }
    }
}

impl Drop for InputCounter {
    fn drop(&mut self) {
        self.unlisten();
    }
}

fn platform_blocker() -> Option<Unavailable> {
    if cfg!(target_os = "linux") && crate::agent::is_wayland() {
        return Some(Unavailable::Wayland);
    }
    #[cfg(target_os = "macos")]
    if !crate::mac::accessibility_trusted() {
        return Some(Unavailable::Permission);
    }
    None
}

fn platform_hook() -> Option<Box<dyn InputHook>> {
    #[cfg(target_os = "linux")]
    return Some(Box::new(x11::X11InputHook::new(None)));
    #[cfg(windows)]
    return Some(Box::new(windows::WindowsInputHook::default()));
    #[cfg(target_os = "macos")]
    return Some(Box::new(macos::MacInputHook::default()));
    #[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
    None
}

#[cfg(target_os = "macos")]
pub mod macos {
    //! A listen-only event tap on a thread of its own: it sees each event
    //! after the fact and can neither change nor hold one back. macOS lets
    //! it hear the keyboard only with Accessibility allowed.

    use std::ffi::c_void;
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use objc2_core_foundation::{kCFRunLoopDefaultMode, CFMachPort, CFRunLoop, CFRunLoopRunResult};
    use objc2_core_graphics::{
        CGEvent, CGEventField, CGEventFlags, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventTapProxy, CGEventType,
    };

    use super::{lock, InputHook, SharedTally};

    #[derive(Default)]
    pub struct MacInputHook {
        stop: Option<Arc<AtomicBool>>,
    }

    /// The flag a modifier key sets while it's down. Modifiers don't come as
    /// key presses here but as a change of flags, and uiohook (Electron's)
    /// counts them as keys.
    pub(super) fn modifier_flag(key_code: u32) -> Option<CGEventFlags> {
        match key_code {
            54 | 55 => Some(CGEventFlags::MaskCommand),
            56 | 60 => Some(CGEventFlags::MaskShift),
            58 | 61 => Some(CGEventFlags::MaskAlternate),
            59 | 62 => Some(CGEventFlags::MaskControl),
            57 => Some(CGEventFlags::MaskAlphaShift),
            63 => Some(CGEventFlags::MaskSecondaryFn),
            _ => None,
        }
    }

    const KEY_DOWN: &[CGEventType] = &[CGEventType::KeyDown];
    const CLICKS: &[CGEventType] = &[CGEventType::LeftMouseDown, CGEventType::RightMouseDown, CGEventType::OtherMouseDown];
    // Drags come as their own kind of move: travel while dragging counts.
    const MOVES: &[CGEventType] =
        &[CGEventType::MouseMoved, CGEventType::LeftMouseDragged, CGEventType::RightMouseDragged, CGEventType::OtherMouseDragged];
    const OTHER_KEYS: &[CGEventType] = &[CGEventType::KeyUp, CGEventType::FlagsChanged];

    /// What the tap reports into, until it's told to stop.
    struct Listener {
        tally: SharedTally,
        stop: Arc<AtomicBool>,
    }

    unsafe extern "C-unwind" fn on_event(_: CGEventTapProxy, kind: CGEventType, event: NonNull<CGEvent>, listener: *mut c_void) -> *mut CGEvent {
        // SAFETY: the listener outlives the tap (see `start`), and the event
        // is valid for the length of this call.
        let (listener, e) = unsafe { (&*listener.cast::<Listener>(), event.as_ref()) };
        // Stopping takes its thread a moment: one started since does the counting.
        if listener.stop.load(Ordering::SeqCst) {
            return event.as_ptr();
        }
        let tally = &listener.tally;
        let key = || CGEvent::integer_value_field(Some(e), CGEventField::KeyboardEventKeycode) as u32;
        if kind == CGEventType::TapDisabledByTimeout || kind == CGEventType::TapDisabledByUserInput {
            // macOS switched it off: what's counted since isn't a real zero.
            lock(tally).lose();
        } else if KEY_DOWN.contains(&kind) {
            lock(tally).key_down(key());
        } else if kind == CGEventType::KeyUp {
            lock(tally).key_up(key());
        } else if kind == CGEventType::FlagsChanged {
            let code = key();
            if let Some(flag) = modifier_flag(code) {
                if CGEvent::flags(Some(e)).contains(flag) {
                    lock(tally).key_down(code);
                } else {
                    lock(tally).key_up(code);
                }
            }
        } else if CLICKS.contains(&kind) {
            lock(tally).mouse_down();
        } else if MOVES.contains(&kind) {
            let at = CGEvent::location(Some(e));
            lock(tally).mouse_move(at.x, at.y);
        }
        event.as_ptr()
    }

    impl InputHook for MacInputHook {
        fn start(&mut self, tally: SharedTally) -> Result<(), String> {
            let stop = Arc::new(AtomicBool::new(false));
            let (ready, started) = std::sync::mpsc::channel();
            let stopping = stop.clone();
            std::thread::spawn(move || {
                // Boxed so its address holds still; dropped once the tap is.
                let listener = Box::new(Listener { tally, stop: stopping });
                let mask = [KEY_DOWN, OTHER_KEYS, CLICKS, MOVES].concat().iter().fold(0u64, |m, t| m | 1 << t.0);
                // SAFETY: `on_event` matches the callback's signature and
                // `listener` lives until after the tap is invalidated below.
                let tap = unsafe {
                    CGEvent::tap_create(
                        CGEventTapLocation::SessionEventTap,
                        CGEventTapPlacement::TailAppendEventTap,
                        CGEventTapOptions::ListenOnly,
                        mask,
                        Some(on_event),
                        (&*listener as *const Listener).cast_mut().cast(),
                    )
                };
                let source = tap.as_ref().and_then(|t| CFMachPort::new_run_loop_source(None, Some(t), 0));
                let (Some(tap), Some(source), Some(run_loop)) = (tap, source, CFRunLoop::current()) else {
                    let _ = ready.send(Err("macOS refused the event tap".to_owned()));
                    return;
                };
                // SAFETY: reading an immutable CoreFoundation constant.
                let mode = unsafe { kCFRunLoopDefaultMode };
                run_loop.add_source(Some(&source), mode);
                CGEvent::tap_enable(&tap, true);
                // Where the pointer starts: the first step is measured from here.
                let here = CGEvent::location(CGEvent::new(None).as_deref());
                lock(&listener.tally).mouse_move(here.x, here.y);
                let _ = ready.send(Ok(()));
                while !listener.stop.load(Ordering::SeqCst) {
                    if CFRunLoop::run_in_mode(mode, 0.25, false) == CFRunLoopRunResult::Finished {
                        lock(&listener.tally).lose();
                        break;
                    }
                }
                CGEvent::tap_enable(&tap, false);
                tap.invalidate();
                run_loop.remove_source(Some(&source), mode);
            });
            started.recv().map_err(|_| "the input thread ended".to_owned())??;
            self.stop = Some(stop);
            Ok(())
        }

        fn stop(&mut self) {
            if let Some(stop) = self.stop.take() {
                stop.store(true, Ordering::SeqCst);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use objc2_core_foundation::CGPoint;
        use objc2_core_graphics::CGMouseButton;

        /// Against this Mac, for whoever runs it with Accessibility allowed
        /// for their terminal: a Shift tap and a few pixels of pointer.
        #[test]
        #[ignore]
        fn counts_this_macs_input() {
            assert!(crate::mac::accessibility_trusted(), "allow the terminal under Accessibility first");
            let tally = SharedTally::default();
            lock(&tally).running = true;
            let mut hook = MacInputHook::default();
            hook.start(tally.clone()).unwrap();
            let post = |event: Option<objc2_core_foundation::CFRetained<CGEvent>>| {
                CGEvent::post(CGEventTapLocation::HIDEventTap, event.as_deref());
                std::thread::sleep(std::time::Duration::from_millis(60));
            };
            let at = CGEvent::location(CGEvent::new(None).as_deref());
            for down in [true, false] {
                post(CGEvent::new_keyboard_event(None, 56, down));
            }
            for x in [at.x + 6.0, at.x] {
                post(CGEvent::new_mouse_event(None, CGEventType::MouseMoved, CGPoint { x, y: at.y }, CGMouseButton::Left));
            }
            std::thread::sleep(std::time::Duration::from_millis(300));
            let counts = lock(&tally).take_counts();
            hook.stop();
            eprintln!("{counts:?}");
            assert!(counts.keystrokes >= 1, "a modifier alone counts, as in Electron");
            assert!(counts.mouse_movement >= 6);
        }
    }
}

#[cfg(windows)]
pub mod windows {
    //! Low-level keyboard and mouse hooks (what uiohook installs), on a
    //! thread of their own that pumps messages: Windows calls them there.
    //! They only look: every event is passed on untouched.

    use std::sync::Mutex;

    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetCursorPos, GetMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, KBDLLHOOKSTRUCT, MSG,
        MSLLHOOKSTRUCT, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_QUIT,
        WM_RBUTTONDOWN, WM_SYSKEYDOWN, WM_SYSKEYUP, WM_XBUTTONDOWN,
    };

    use super::{lock, InputHook, SharedTally};

    /// The hooks' callbacks take no context, so the tally they report into is here.
    static TALLY: Mutex<Option<SharedTally>> = Mutex::new(None);

    fn with_tally(f: impl FnOnce(&mut super::Tally)) {
        if let Some(tally) = TALLY.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            f(&mut lock(tally));
        }
    }

    unsafe extern "system" fn on_key(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            // SAFETY: for a non-negative code, lparam points at this struct.
            let key = unsafe { (*(lparam as *const KBDLLHOOKSTRUCT)).vkCode };
            match wparam as u32 {
                WM_KEYDOWN | WM_SYSKEYDOWN => with_tally(|t| t.key_down(key)),
                WM_KEYUP | WM_SYSKEYUP => with_tally(|t| t.key_up(key)),
                _ => {}
            }
        }
        // SAFETY: passes the event on as it came.
        unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
    }

    unsafe extern "system" fn on_mouse(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            match wparam as u32 {
                WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN => with_tally(super::Tally::mouse_down),
                WM_MOUSEMOVE => {
                    // SAFETY: for a non-negative code, lparam points at this struct.
                    let at = unsafe { (*(lparam as *const MSLLHOOKSTRUCT)).pt };
                    with_tally(|t| t.mouse_move(f64::from(at.x), f64::from(at.y)));
                }
                _ => {}
            }
        }
        // SAFETY: as above.
        unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
    }

    #[derive(Default)]
    pub struct WindowsInputHook {
        thread: Option<(u32, std::thread::JoinHandle<()>)>,
    }

    impl InputHook for WindowsInputHook {
        fn start(&mut self, tally: SharedTally) -> Result<(), String> {
            *TALLY.lock().unwrap_or_else(|e| e.into_inner()) = Some(tally);
            let (ready, started) = std::sync::mpsc::channel();
            let handle = std::thread::spawn(move || {
                // SAFETY: both callbacks match their hook's signature, and
                // the hooks are removed on the thread that set them.
                unsafe {
                    let module = GetModuleHandleW(std::ptr::null());
                    let keys = SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0);
                    let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module, 0);
                    if keys.is_null() || mouse.is_null() {
                        let error = std::io::Error::last_os_error();
                        for hook in [keys, mouse] {
                            if !hook.is_null() {
                                UnhookWindowsHookEx(hook);
                            }
                        }
                        let _ = ready.send(Err(error.to_string()));
                        return;
                    }
                    // Where the pointer starts: the first step is measured from here.
                    let mut at = std::mem::zeroed();
                    if GetCursorPos(&mut at) != 0 {
                        with_tally(|t| t.mouse_move(f64::from(at.x), f64::from(at.y)));
                    }
                    let _ = ready.send(Ok(GetCurrentThreadId()));
                    let mut msg: MSG = std::mem::zeroed();
                    while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {}
                    UnhookWindowsHookEx(keys);
                    UnhookWindowsHookEx(mouse);
                }
            });
            match started.recv() {
                Ok(Ok(id)) => {
                    self.thread = Some((id, handle));
                    Ok(())
                }
                Ok(Err(e)) => Err(e),
                Err(_) => Err("the input thread ended".into()),
            }
        }

        fn stop(&mut self) {
            if let Some((id, handle)) = self.thread.take() {
                // SAFETY: asks that thread's message loop to end.
                unsafe { PostThreadMessageW(id, WM_QUIT, 0, 0) };
                // Gone before a restart sets new ones: two pairs would count twice.
                let _ = handle.join();
            }
            *TALLY.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
    }
}

#[cfg(target_os = "linux")]
pub mod x11 {
    //! XInput2 raw events, which reach a client whatever window has focus.
    //! Keys and buttons come as they are pressed; travel is measured from
    //! the pointer's position on screen, since raw motion is in device
    //! units, not pixels.

    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use x11rb::connection::Connection;
    use x11rb::protocol::xinput::{ConnectionExt as _, EventMask, XIEventMask};
    use x11rb::protocol::xproto::ConnectionExt as _;
    use x11rb::protocol::Event;

    use super::{lock, InputHook, SharedTally};

    /// XIAllMasterDevices: each press once, from the pointer and keyboard
    /// the person sees, not again from the physical device behind them.
    const ALL_MASTER_DEVICES: u16 = 1;
    /// How often the pointer's position is read while it moves: travel
    /// between readings is measured straight.
    const POLL: Duration = Duration::from_millis(20);

    pub struct X11InputHook {
        display: Option<String>,
        stop: Option<Arc<AtomicBool>>,
    }

    impl X11InputHook {
        /// `display` as `x11rb::connect` takes it; `None` for `$DISPLAY`.
        pub fn new(display: Option<&str>) -> Self {
            Self { display: display.map(str::to_owned), stop: None }
        }
    }

    impl InputHook for X11InputHook {
        fn start(&mut self, tally: SharedTally) -> Result<(), String> {
            let (conn, screen) = x11rb::connect(self.display.as_deref()).map_err(|e| e.to_string())?;
            let root = conn.setup().roots.get(screen).ok_or("no screen")?.root;
            let version = conn.xinput_xi_query_version(2, 2).map_err(|e| e.to_string())?.reply().map_err(|e| e.to_string())?;
            if version.major_version < 2 {
                return Err("XInput2 isn't available".into());
            }
            let mask = XIEventMask::RAW_KEY_PRESS
                | XIEventMask::RAW_KEY_RELEASE
                | XIEventMask::RAW_BUTTON_PRESS
                | XIEventMask::RAW_MOTION;
            conn.xinput_xi_select_events(root, &[EventMask { deviceid: ALL_MASTER_DEVICES, mask: vec![mask] }])
                .map_err(|e| e.to_string())?
                .check()
                .map_err(|e| e.to_string())?;
            conn.flush().map_err(|e| e.to_string())?;
            let stop = Arc::new(AtomicBool::new(false));
            self.stop = Some(stop.clone());
            std::thread::spawn(move || {
                // Where the pointer starts: the first step is measured from here.
                if let Ok(Ok(p)) = conn.query_pointer(root).map(|c| c.reply()) {
                    lock(&tally).mouse_move(f64::from(p.root_x), f64::from(p.root_y));
                }
                while !stop.load(Ordering::SeqCst) {
                    let mut moved = false;
                    loop {
                        match conn.poll_for_event() {
                            Ok(Some(Event::XinputRawKeyPress(e))) => lock(&tally).key_down(e.detail),
                            Ok(Some(Event::XinputRawKeyRelease(e))) => lock(&tally).key_up(e.detail),
                            // 4 to 7 are the wheel's steps, not clicks.
                            Ok(Some(Event::XinputRawButtonPress(e))) if !(4..=7).contains(&e.detail) => {
                                lock(&tally).mouse_down()
                            }
                            Ok(Some(Event::XinputRawMotion(_))) => moved = true,
                            Ok(Some(_)) => {}
                            Ok(None) => break,
                            Err(e) => {
                                eprintln!("input counts: the display connection was lost ({e})");
                                lock(&tally).lose();
                                return;
                            }
                        }
                    }
                    if moved {
                        if let Ok(Ok(p)) = conn.query_pointer(root).map(|c| c.reply()) {
                            lock(&tally).mouse_move(f64::from(p.root_x), f64::from(p.root_y));
                        }
                    }
                    std::thread::sleep(POLL);
                }
            });
            Ok(())
        }

        fn stop(&mut self) {
            if let Some(stop) = self.stop.take() {
                stop.store(true, Ordering::SeqCst);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// A hook driven by the test through the tally it was handed.
    struct FakeHook {
        handed: Arc<Mutex<Option<SharedTally>>>,
        refuse: bool,
        starts: Arc<AtomicUsize>,
    }
    impl InputHook for FakeHook {
        fn start(&mut self, tally: SharedTally) -> Result<(), String> {
            self.starts.fetch_add(1, Ordering::SeqCst);
            if self.refuse {
                return Err("refused".into());
            }
            *self.handed.lock().unwrap() = Some(tally);
            Ok(())
        }
        fn stop(&mut self) {}
    }

    struct Rig {
        counter: InputCounter,
        handed: Arc<Mutex<Option<SharedTally>>>,
        blocked: Arc<AtomicBool>,
        starts: Arc<AtomicUsize>,
    }
    impl Rig {
        fn new(refuse: bool) -> Self {
            let handed = Arc::new(Mutex::new(None));
            let blocked = Arc::new(AtomicBool::new(false));
            let starts = Arc::new(AtomicUsize::new(0));
            let (h, b, s) = (handed.clone(), blocked.clone(), starts.clone());
            let counter = InputCounter::new(
                move || b.load(Ordering::SeqCst).then_some(Unavailable::Permission),
                move || Some(Box::new(FakeHook { handed: h, refuse, starts: s }) as Box<dyn InputHook>),
            );
            Self { counter, handed, blocked, starts }
        }
        fn input(&self, f: impl FnOnce(&mut Tally)) {
            f(&mut lock(self.handed.lock().unwrap().as_ref().unwrap()));
        }
    }

    #[test]
    fn counts_presses_clicks_and_travel_and_a_held_key_once() {
        let mut rig = Rig::new(false);
        rig.counter.start();
        rig.input(|t| {
            t.key_down(38);
            t.key_down(38); // auto-repeat
            t.key_up(38);
            t.key_down(38);
            t.key_down(40);
            t.mouse_down();
            t.mouse_move(0.0, 0.0);
            t.mouse_move(300.0, 400.0);
            t.mouse_move(300.0, 410.0);
        });
        assert_eq!(rig.counter.take(), Some(InputCounts { keystrokes: 3, mouse_clicks: 1, mouse_movement: 510 }));
        // The next period starts from nothing.
        assert_eq!(rig.counter.take(), Some(InputCounts { keystrokes: 0, mouse_clicks: 0, mouse_movement: 0 }));
    }

    #[test]
    fn nothing_is_counted_outside_start_and_stop() {
        let mut rig = Rig::new(false);
        rig.counter.start();
        rig.counter.stop();
        rig.input(|t| {
            t.key_down(1);
            t.mouse_down();
        });
        assert_eq!(rig.counter.take(), None);
    }

    #[test]
    fn a_blocked_period_is_not_available_never_zero_and_counting_resumes_after() {
        let mut rig = Rig::new(false);
        rig.blocked.store(true, Ordering::SeqCst);
        rig.counter.start();
        assert_eq!(rig.counter.unavailable(), Some(Unavailable::Permission));
        assert_eq!(rig.counter.take(), None);
        // Granted mid-session: the period now open started without counting.
        rig.blocked.store(false, Ordering::SeqCst);
        assert_eq!(rig.counter.take(), None);
        rig.input(|t| t.mouse_down());
        assert_eq!(rig.counter.take().map(|c| c.mouse_clicks), Some(1));
        // Taken back mid-period: that period isn't counted.
        rig.input(|t| t.mouse_down());
        rig.blocked.store(true, Ordering::SeqCst);
        assert_eq!(rig.counter.take(), None);
    }

    #[test]
    fn a_hook_that_goes_deaf_is_not_available_not_zero_and_is_started_again() {
        let mut rig = Rig::new(false);
        rig.counter.start();
        rig.input(|t| t.mouse_down());
        rig.input(|t| t.lose());
        assert_eq!(rig.counter.take(), None);
        assert_eq!(rig.starts.load(Ordering::SeqCst), 2, "started afresh for the next period");
        rig.input(|t| t.mouse_down());
        assert_eq!(rig.counter.take().map(|c| c.mouse_clicks), Some(1));
    }

    #[test]
    fn a_hook_that_refuses_reports_blocked_and_is_tried_again_each_period() {
        let mut rig = Rig::new(true);
        rig.counter.start();
        assert_eq!(rig.counter.unavailable(), Some(Unavailable::Blocked));
        assert_eq!(rig.counter.take(), None);
        assert_eq!(rig.starts.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn no_hook_is_missing() {
        let mut counter = InputCounter::new(|| None, || None);
        counter.start();
        assert_eq!(counter.unavailable(), Some(Unavailable::Missing));
        assert_eq!(counter.take(), None);
    }

    /// Needs Xvfb and xdotool, which this test starts and drives:
    /// `hiday_core-* --ignored --exact input::tests::x11_hook_counts_real_input`.
    #[test]
    #[ignore]
    #[cfg(target_os = "linux")]
    fn x11_hook_counts_real_input() {
        use std::process::{Command, Stdio};
        use std::time::Duration;
        let mut server = Command::new("Xvfb").arg(":94").stderr(Stdio::null()).spawn().expect("Xvfb");
        std::thread::sleep(Duration::from_millis(800));
        let xdotool = |args: &[&str]| {
            assert!(Command::new("xdotool").args(args).env("DISPLAY", ":94").status().unwrap().success());
            std::thread::sleep(Duration::from_millis(150));
        };
        xdotool(&["mousemove", "0", "0"]);
        let mut counter = InputCounter::new(|| None, || Some(Box::new(x11::X11InputHook::new(Some(":94"))) as Box<dyn InputHook>));
        counter.start();
        assert_eq!(counter.unavailable(), None);
        std::thread::sleep(Duration::from_millis(200));
        xdotool(&["key", "a"]);
        xdotool(&["key", "b"]);
        xdotool(&["keydown", "c"]);
        xdotool(&["keydown", "c"]);
        xdotool(&["keyup", "c"]);
        xdotool(&["click", "1"]);
        xdotool(&["click", "3"]);
        xdotool(&["click", "4"]); // a wheel step
        xdotool(&["click", "5"]);
        // Relative, through XTest as a mouse would be: an absolute
        // `mousemove` warps the pointer, which no device reports.
        xdotool(&["mousemove_relative", "--", "300", "400"]);
        std::thread::sleep(Duration::from_millis(200));
        let counts = counter.take();
        eprintln!("counted: {counts:?}");
        assert_eq!(counts, Some(InputCounts { keystrokes: 3, mouse_clicks: 2, mouse_movement: 500 }));
        // The display goes away mid-period: that period isn't a real zero.
        xdotool(&["key", "d"]);
        server.kill().unwrap();
        server.wait().unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(counter.take(), None);
        counter.stop();
    }
}
