//! What Windows knows, through Win32 — the counterparts of Electron's
//! `powerMonitor`, `@paymoapp/active-window`, `desktopCapturer` and
//! `setLoginItemSettings` on Windows.
#![cfg(windows)]

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC, SelectObject,
    BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, SRCCOPY,
};
use windows_sys::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Registry::{
    RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, REG_SZ, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
};
use windows_sys::Win32::System::SystemInformation::{GetTickCount, OSVERSIONINFOW};
use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, EnumChildWindows, GetForegroundWindow, GetMessageW, GetSystemMetrics,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, RegisterClassW, TranslateMessage, MSG, SM_CXSCREEN, SM_CYSCREEN,
    WNDCLASSW, WS_OVERLAPPED,
};

use crate::capture::Focus;
use crate::os::PowerEvent;

/// UTF-16, NUL-terminated, for Win32's `W` functions.
pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn from_wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

// --- Idle ---------------------------------------------------------------------

/// Time since the last keyboard or mouse input in this session — what
/// `powerMonitor.getSystemIdleTime()` reads on Windows.
pub fn system_idle() -> Option<Duration> {
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    // SAFETY: a correctly sized out-struct.
    if unsafe { GetLastInputInfo(&mut info) } == 0 {
        return None;
    }
    // Both are GetTickCount milliseconds; wrapping covers the 49.7-day rollover.
    let now = unsafe { GetTickCount() };
    Some(Duration::from_millis(u64::from(now.wrapping_sub(info.dwTime))))
}

// --- Version and boot ---------------------------------------------------------

/// What Node's `os.release()` reports on Windows: "10.0.22631" (major,
/// minor, build — from RtlGetVersion, which doesn't lie about the version
/// the way GetVersionEx does for unmanifested programs).
pub fn os_version() -> Option<String> {
    type RtlGetVersion = unsafe extern "system" fn(*mut OSVERSIONINFOW) -> i32;
    // SAFETY: ntdll is always loaded; the pointer is RtlGetVersion's, with its signature.
    unsafe {
        let ntdll = GetModuleHandleW(wide("ntdll.dll").as_ptr());
        if ntdll.is_null() {
            return None;
        }
        let f = GetProcAddress(ntdll, c"RtlGetVersion".as_ptr().cast())?;
        let f: RtlGetVersion = std::mem::transmute(f);
        let mut info: OSVERSIONINFOW = std::mem::zeroed();
        info.dwOSVersionInfoSize = std::mem::size_of::<OSVERSIONINFOW>() as u32;
        (f(&mut info) == 0).then(|| format!("{}.{}.{}", info.dwMajorVersion, info.dwMinorVersion, info.dwBuildNumber))
    }
}

/// Counts up by one every boot — what auto-start.ts reads with `reg query`
/// (stored the same way: "id:0x1f").
pub fn boot_id() -> Option<String> {
    let key = wide(r"SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters");
    let value = wide("BootId");
    let mut data: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY: a DWORD-sized out-buffer, size given.
    let status = unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), value.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut data as *mut u32).cast(), &mut size)
    };
    (status == 0).then(|| format!("id:0x{data:x}"))
}

/// Whether Windows writes a 12-hour clock: the short time format's hour is
/// "h", against "H" for 24.
pub fn twelve_hour_clock() -> bool {
    use windows_sys::Win32::Globalization::{GetLocaleInfoEx, LOCALE_SSHORTTIME};
    let mut buffer = [0u16; 80];
    // SAFETY: a null name is the user's own locale; the length is the buffer's.
    let written = unsafe { GetLocaleInfoEx(std::ptr::null(), LOCALE_SSHORTTIME, buffer.as_mut_ptr(), buffer.len() as i32) };
    written > 0 && buffer[..written as usize].contains(&u16::from(b'h'))
}

/// Seconds east of UTC right now, from the system's zone settings — the
/// fallback when the zone has no IANA name chrono-tz knows.
pub fn current_utc_offset_seconds() -> Option<i32> {
    use windows_sys::Win32::System::Time::{GetTimeZoneInformation, TIME_ZONE_INFORMATION};
    const TIME_ZONE_ID_INVALID: u32 = 0xFFFF_FFFF;
    const TIME_ZONE_ID_DAYLIGHT: u32 = 2;
    // SAFETY: a zeroed out-struct of the right type.
    unsafe {
        let mut info: TIME_ZONE_INFORMATION = std::mem::zeroed();
        let which = GetTimeZoneInformation(&mut info);
        if which == TIME_ZONE_ID_INVALID {
            return None;
        }
        let bias = info.Bias + if which == TIME_ZONE_ID_DAYLIGHT { info.DaylightBias } else { info.StandardBias };
        Some(-bias * 60)
    }
}

// --- Launch at login ------------------------------------------------------------

const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// Its own value while the preview sits beside Electron (whose value is
/// `io.hiday.app`); at cutover it takes Electron's name, replacing that entry.
pub const RUN_VALUE: &str = "io.hiday.app.rs";

/// The command login runs, quoted as the Run key expects.
pub fn run_command(executable: &std::path::Path) -> String {
    format!("\"{}\"", executable.display())
}

pub fn enable_launch_at_login(executable: &std::path::Path) -> std::io::Result<()> {
    let (key, name, data) = (wide(RUN_KEY), wide(RUN_VALUE), wide(&run_command(executable)));
    // SAFETY: NUL-terminated UTF-16 throughout; the size counts the NUL in bytes.
    let status = unsafe {
        RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32)
    };
    if status == 0 { Ok(()) } else { Err(std::io::Error::from_raw_os_error(status as i32)) }
}

pub fn disable_launch_at_login() {
    let (key, name) = (wide(RUN_KEY), wide(RUN_VALUE));
    // SAFETY: NUL-terminated UTF-16. A missing value is fine.
    unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) };
}

/// What the Run value says now, if anything.
pub fn launch_at_login_command() -> Option<String> {
    let (key, name) = (wide(RUN_KEY), wide(RUN_VALUE));
    let mut buf = vec![0u16; 1024];
    let mut size = (buf.len() * 2) as u32;
    // SAFETY: buffer and its size in bytes.
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size)
    };
    (status == 0).then(|| from_wide(&buf))
}

// --- The window in front --------------------------------------------------------

struct Process(HANDLE);
impl Drop for Process {
    fn drop(&mut self) {
        // SAFETY: a handle OpenProcess gave us.
        unsafe { CloseHandle(self.0) };
    }
}

fn open_process(pid: u32) -> Option<Process> {
    // SAFETY: plain call; a null handle means no access.
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    (!h.is_null()).then_some(Process(h))
}

fn process_path(process: &Process) -> Option<String> {
    let mut buf = vec![0u16; 32_768];
    let mut len = buf.len() as u32;
    // SAFETY: buffer and its length in characters.
    (unsafe { QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) } != 0)
        .then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

fn window_pid(hwnd: HWND) -> u32 {
    let mut pid = 0;
    // SAFETY: an out-param for the pid.
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid
}

fn window_title(hwnd: HWND) -> String {
    // SAFETY: a buffer one longer than the reported length, for the NUL.
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let got = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        String::from_utf16_lossy(&buf[..got.max(0) as usize])
    }
}

fn basename(path: &str) -> &str {
    path.rsplit('\\').next().unwrap_or(path)
}

/// The program's own name for itself — its version resource's
/// FileDescription ("Google Chrome" for chrome.exe), in the first language
/// it lists, else US English or language-neutral. Exactly what
/// `@paymoapp/active-window` reports, so a person's apps read the same
/// whichever agent recorded them.
pub fn file_description(path: &str) -> Option<String> {
    let wpath = wide(path);
    // SAFETY: the version-info calls each get a buffer of the size the first reported.
    unsafe {
        let size = GetFileVersionInfoSizeW(wpath.as_ptr(), std::ptr::null_mut());
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        if GetFileVersionInfoW(wpath.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 {
            return None;
        }
        // The block the translation table names first, then the usual ones:
        // some programs name a block they don't have (Store Notepad lists
        // 0000/04B0 but keeps its strings under 0409/04B0), which is why
        // .NET's FileVersionInfo tries these too.
        let mut blocks = Vec::with_capacity(4);
        let mut translation: *mut core::ffi::c_void = std::ptr::null_mut();
        let mut len = 0u32;
        if VerQueryValueW(data.as_ptr().cast(), wide(r"\VarFileInfo\Translation").as_ptr(), &mut translation, &mut len) != 0 && len >= 4 {
            let pair = translation.cast::<u16>();
            blocks.push((*pair, *pair.add(1)));
        }
        for fallback in [(0x0409, 0x04B0), (0x0409, 0x04E4), (0x0000, 0x04B0)] {
            if !blocks.contains(&fallback) {
                blocks.push(fallback);
            }
        }
        blocks.into_iter().find_map(|(lang, code_page)| {
            let query = wide(&format!(r"\StringFileInfo\{lang:04X}{code_page:04X}\FileDescription"));
            let mut value: *mut core::ffi::c_void = std::ptr::null_mut();
            let mut len = 0u32;
            if VerQueryValueW(data.as_ptr().cast(), query.as_ptr(), &mut value, &mut len) == 0 || len == 0 {
                return None;
            }
            let chars = std::slice::from_raw_parts(value.cast::<u16>(), len as usize);
            Some(from_wide(chars)).filter(|s| !s.is_empty())
        })
    }
}

/// A Store (UWP) app's window belongs to ApplicationFrameHost.exe; the app
/// itself is the packaged process behind one of its child windows.
fn uwp_app_path(frame: HWND) -> Option<String> {
    const APPMODEL_ERROR_NO_PACKAGE: i32 = 15700;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetPackageFamilyName(process: HANDLE, len: *mut u32, name: *mut u16) -> i32;
    }
    unsafe extern "system" fn each(child: HWND, param: LPARAM) -> i32 {
        // SAFETY: `param` is the &mut Option<String> passed below, alive for the call.
        let found = unsafe { &mut *(param as *mut Option<String>) };
        let Some(process) = open_process(window_pid(child)) else { return 1 };
        let mut len = 0u32;
        // SAFETY: asking only for the length; the process handle is live.
        if unsafe { GetPackageFamilyName(process.0, &mut len, std::ptr::null_mut()) } == APPMODEL_ERROR_NO_PACKAGE {
            return 1;
        }
        *found = process_path(&process);
        0
    }
    let mut found: Option<String> = None;
    // SAFETY: the callback only touches `found` during this call.
    unsafe { EnumChildWindows(frame, Some(each), &mut found as *mut Option<String> as LPARAM) };
    found
}

/// The window in front: its app (as named by `file_description`, else the
/// exe's file name) and title. `None` when nothing is in front or its
/// process can't be opened.
pub fn foreground() -> Option<Focus> {
    // SAFETY: plain call.
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_null() {
        return None;
    }
    let title = window_title(hwnd);
    let mut path = process_path(&open_process(window_pid(hwnd))?)?;
    if basename(&path).eq_ignore_ascii_case("ApplicationFrameHost.exe") {
        path = uwp_app_path(hwnd)?;
    }
    let app_name = file_description(&path).unwrap_or_else(|| basename(&path).to_owned());
    Some(Focus { app_name, title })
}

// --- Screenshots ------------------------------------------------------------------

/// The primary monitor (which sits at the virtual screen's origin), in
/// physical pixels — winit makes the process per-monitor DPI aware — as JPEG.
/// Electron took `desktopCapturer`'s first source, which isn't always the
/// primary display.
pub fn capture_primary_screen() -> Option<Vec<u8>> {
    // SAFETY: GDI objects created here are released on every path below.
    unsafe {
        let (width, height) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
        if width <= 0 || height <= 0 {
            return None;
        }
        let screen = GetDC(std::ptr::null_mut());
        if screen.is_null() {
            return None;
        }
        let memory = CreateCompatibleDC(screen);
        let bitmap = CreateCompatibleBitmap(screen, width, height);
        let previous = SelectObject(memory, bitmap);
        let copied = BitBlt(memory, 0, 0, width, height, screen, 0, 0, SRCCOPY | CAPTUREBLT) != 0;
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height, // top-down rows
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..std::mem::zeroed()
        };
        let mut pixels = vec![0u8; width as usize * height as usize * 4];
        SelectObject(memory, previous);
        let rows = if copied {
            GetDIBits(memory, bitmap, 0, height as u32, pixels.as_mut_ptr().cast(), &mut info, DIB_RGB_COLORS)
        } else {
            0
        };
        DeleteObject(bitmap);
        DeleteDC(memory);
        ReleaseDC(std::ptr::null_mut(), screen);
        if rows != height {
            return None;
        }
        // B, G, R, X — the little-endian layout X11 uses too.
        let rgb = crate::screenshot::bgrx_to_rgb(&pixels, true);
        crate::screenshot::encode_jpeg(&rgb, width as u32, height as u32)
    }
}

// --- Sleep, wake, lock, shutdown ----------------------------------------------------

type PowerHandler = Arc<dyn Fn(PowerEvent) + Send + Sync>;
type LockHandler = Arc<dyn Fn(bool) + Send + Sync>;

#[derive(Default)]
struct Handlers {
    power: Option<PowerHandler>,
    lock: Option<LockHandler>,
}

fn handlers() -> &'static Mutex<Handlers> {
    static HANDLERS: OnceLock<Mutex<Handlers>> = OnceLock::new();
    HANDLERS.get_or_init(Mutex::default)
}

const WM_QUERYENDSESSION: u32 = 0x0011;
const WM_ENDSESSION: u32 = 0x0016;
const WM_POWERBROADCAST: u32 = 0x0218;
const WM_WTSSESSION_CHANGE: u32 = 0x02B1;
const PBT_APMSUSPEND: usize = 0x0004;
const PBT_APMRESUMEAUTOMATIC: usize = 0x0012;
const WTS_SESSION_LOCK: usize = 0x7;
const WTS_SESSION_UNLOCK: usize = 0x8;

unsafe extern "system" fn session_window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let (power, lock) = {
        let h = handlers().lock().unwrap_or_else(|e| e.into_inner());
        (h.power.clone(), h.lock.clone())
    };
    match msg {
        // Windows gives a suspending app about two seconds: the handler
        // writes the stop to disk first, so that's enough.
        WM_POWERBROADCAST => {
            if let Some(power) = power {
                match wparam {
                    PBT_APMSUSPEND => power(PowerEvent::Sleeping),
                    // Sent on every wake (PBT_APMRESUMESUSPEND only follows input).
                    PBT_APMRESUMEAUTOMATIC => power(PowerEvent::Woke),
                    _ => {}
                }
            }
            1
        }
        WM_QUERYENDSESSION => 1,
        // Log off, restart or shut down: the process may be ended as soon as
        // this returns, so the pause happens before it does.
        WM_ENDSESSION => {
            if wparam != 0 {
                if let Some(power) = power {
                    power(PowerEvent::ShuttingDown);
                }
            }
            0
        }
        WM_WTSSESSION_CHANGE => {
            if let Some(lock) = lock {
                match wparam {
                    WTS_SESSION_LOCK => lock(true),
                    WTS_SESSION_UNLOCK => lock(false),
                    _ => {}
                }
            }
            0
        }
        // SAFETY: the default handling for everything else.
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

/// One hidden top-level window on its own thread, for the messages Windows
/// only sends to windows: power broadcasts (which message-only windows
/// never get), session lock changes and the end of the session.
fn ensure_session_window() -> bool {
    static STARTED: OnceLock<bool> = OnceLock::new();
    *STARTED.get_or_init(|| {
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            #[link(name = "wtsapi32")]
            unsafe extern "system" {
                fn WTSRegisterSessionNotification(hwnd: HWND, flags: u32) -> i32;
            }
            #[link(name = "user32")]
            unsafe extern "system" {
                fn RegisterSuspendResumeNotification(recipient: HANDLE, flags: u32) -> *mut core::ffi::c_void;
            }
            const NOTIFY_FOR_THIS_SESSION: u32 = 0;
            const DEVICE_NOTIFY_WINDOW_HANDLE: u32 = 0;
            let class = wide("HiDaySessionWatcher");
            // SAFETY: a window class and window owned by this thread, which
            // then pumps its messages for the life of the process.
            unsafe {
                let instance = GetModuleHandleW(std::ptr::null());
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(session_window_proc),
                    hInstance: instance,
                    lpszClassName: class.as_ptr(),
                    ..std::mem::zeroed()
                };
                RegisterClassW(&wc);
                let hwnd = CreateWindowExW(
                    0,
                    class.as_ptr(),
                    wide("Hi Day session watcher").as_ptr(),
                    WS_OVERLAPPED,
                    0,
                    0,
                    0,
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    instance,
                    std::ptr::null(),
                );
                if hwnd.is_null() {
                    let _ = ready_tx.send(false);
                    return;
                }
                if WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) == 0 {
                    eprintln!("session lock notifications unavailable");
                }
                // Modern Standby machines send suspend/resume only to
                // windows that ask for it.
                RegisterSuspendResumeNotification(hwnd, DEVICE_NOTIFY_WINDOW_HANDLE);
                let _ = ready_tx.send(true);
                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        });
        ready_rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false)
    })
}

/// Sleep, wake and shutdown, calling `on_event` on the watcher's thread
/// while Windows waits for it.
pub fn watch_power(on_event: impl Fn(PowerEvent) + Send + Sync + 'static) -> bool {
    handlers().lock().unwrap_or_else(|e| e.into_inner()).power = Some(Arc::new(on_event));
    ensure_session_window()
}

/// Lock and unlock of this session (Win+L, the lock screen after sleep).
pub fn watch_screen_lock(on_change: impl Fn(bool) + Send + Sync + 'static) -> bool {
    handlers().lock().unwrap_or_else(|e| e.into_inner()).lock = Some(Arc::new(on_change));
    ensure_session_window()
}

// --- Identity for notifications ------------------------------------------------------

/// The app's AppUserModelID: groups its taskbar button and names it on
/// toasts. Its own while the preview sits beside Electron (`io.hiday.app`).
pub const APP_ID: &str = "io.hiday.app.rs";

/// Takes the id for this process and registers its display name, so toasts
/// say "Hi Day" (an unpackaged app without this shows as PowerShell's, or
/// not at all). Per user, idempotent; written at every start.
pub fn register_app_id() {
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SetCurrentProcessExplicitAppUserModelID(id: *const u16) -> i32;
    }
    let id = wide(APP_ID);
    // SAFETY: a NUL-terminated id, copied by the call.
    unsafe { SetCurrentProcessExplicitAppUserModelID(id.as_ptr()) };
    let key = wide(&format!(r"Software\Classes\AppUserModelId\{APP_ID}"));
    let (name, value) = (wide("DisplayName"), wide("Hi Day"));
    // SAFETY: NUL-terminated UTF-16; the size counts the NUL in bytes.
    unsafe {
        RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ, value.as_ptr().cast(), (value.len() * 2) as u32);
    }
    // And its icon: without one, toasts carry a blank square. IconUri takes
    // a PNG on disk, so the app's own is kept in the data folder. (Electron
    // gets it from the Start-menu shortcut its installer makes.)
    const ICON: &[u8] = include_bytes!("../../app/assets/icon.png");
    let dir = crate::data_dir();
    let path = dir.join("notification-icon.png");
    if std::fs::read(&path).ok().as_deref() != Some(ICON) {
        let _ = std::fs::create_dir_all(&dir);
        let _ = crate::write_atomic(&path, ICON);
    }
    if path.is_file() {
        let (name, value) = (wide("IconUri"), wide(&path.to_string_lossy()));
        // SAFETY: as above.
        unsafe {
            RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ, value.as_ptr().cast(), (value.len() * 2) as u32);
        }
    }
}

/// The work area (the screen less the taskbar) of the display a rectangle
/// is most on, in physical pixels: `(x, y, width, height)`. Electron's
/// `screen.getDisplayMatching(bounds).workArea`.
pub fn work_area(x: i32, y: i32, width: i32, height: i32) -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    let rect = RECT { left: x, top: y, right: x + width, bottom: y + height };
    // SAFETY: plain structs, sized as the API asks.
    unsafe {
        let monitor = MonitorFromRect(&rect, MONITOR_DEFAULTTONEAREST);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(monitor, &mut info) == 0 {
            return None;
        }
        let w = info.rcWork;
        Some((w.left, w.top, w.right - w.left, w.bottom - w.top))
    }
}

// --- hiday:// links ------------------------------------------------------------------

const LINK_KEY: &str = r"Software\Classes\hiday";
const LINK_COMMAND_KEY: &str = r"Software\Classes\hiday\shell\open\command";

/// The program a registered command runs, quoted or not.
fn command_program(command: &str) -> &str {
    match command.strip_prefix('"') {
        Some(quoted) => quoted.split('"').next().unwrap_or_default(),
        None => command.split(" \"").next().unwrap_or(command).trim(),
    }
}

fn read_user_string(key: &str) -> Option<String> {
    let key = wide(key);
    let mut buf = [0u16; 1024];
    let mut size = std::mem::size_of_val(&buf) as u32;
    // SAFETY: a buffer and its size in bytes; the key's default value.
    let status = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), std::ptr::null(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut size)
    };
    (status == 0).then(|| from_wide(&buf))
}

/// Points `hiday://` at `exe`, unless another program that's still there has
/// it: Electron writes this same key at every start, and keeps it.
pub fn claim_link_scheme(exe: &std::path::Path) -> std::io::Result<()> {
    let wanted = format!("\"{}\" \"%1\"", exe.display());
    let current = read_user_string(LINK_COMMAND_KEY);
    if current.as_deref() == Some(wanted.as_str()) {
        return Ok(());
    }
    if let Some(other) = current.as_deref().map(command_program) {
        let other = std::path::Path::new(other);
        if other != exe && other.exists() {
            return Ok(());
        }
    }
    let set = |key: &str, name: Option<&str>, value: &str| {
        let (key, name, data) = (wide(key), name.map(wide), wide(value));
        // SAFETY: NUL-terminated UTF-16; the size counts the NUL in bytes.
        let status = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ref().map_or(std::ptr::null(), |n| n.as_ptr()),
                REG_SZ,
                data.as_ptr().cast(),
                (data.len() * 2) as u32,
            )
        };
        if status == 0 { Ok(()) } else { Err(std::io::Error::from_raw_os_error(status as i32)) }
    };
    set(LINK_KEY, None, "URL:Hi Day")?;
    set(LINK_KEY, Some("URL Protocol"), "")?;
    set(LINK_COMMAND_KEY, None, &wanted)
}

// --- The taskbar button --------------------------------------------------------------

/// The recording dot on the taskbar button while tracking (16×16
/// RGBA), or nothing: Electron's `setOverlayIcon`. The window's own thread.
pub fn set_overlay_icon(hwnd: isize, rgba: Option<&[u8]>, description: &str) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::HWND as Hwnd;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{ITaskbarList3, TaskbarList};
    use windows::Win32::UI::WindowsAndMessaging::{CreateIcon, DestroyIcon, HICON};
    // winit has COM initialised on this thread (drag and drop, or its
    // absence, aside: CoCreateInstance then says so, and there's no dot).
    // SAFETY: a live window handle and bytes that outlive the call; the
    // taskbar copies the icon, so it's destroyed straight after.
    unsafe {
        let taskbar: ITaskbarList3 = CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
        taskbar.HrInit().map_err(|e| e.to_string())?;
        let icon = match rgba {
            Some(rgba) if rgba.len() == 16 * 16 * 4 => {
                let bgra: Vec<u8> = rgba.chunks_exact(4).flat_map(|p| [p[2], p[1], p[0], p[3]]).collect();
                // One bit per pixel; the alpha channel is what counts.
                let mask = [0u8; 16 * 16 / 8];
                CreateIcon(None, 16, 16, 1, 32, mask.as_ptr(), bgra.as_ptr()).map_err(|e| e.to_string())?
            }
            _ => HICON::default(),
        };
        let set = taskbar.SetOverlayIcon(Hwnd(hwnd as *mut _), icon, &HSTRING::from(description));
        if !icon.is_invalid() {
            let _ = DestroyIcon(icon);
        }
        set.map_err(|e| e.to_string())
    }
}

// --- Logs ---------------------------------------------------------------------------

/// A windowed program has no console: point standard error at `file`, so
/// every `eprintln!` lands there. Rust looks the handle up on each write.
pub fn redirect_stderr(file: std::fs::File) {
    use std::os::windows::io::IntoRawHandle;
    use windows_sys::Win32::System::Console::{SetStdHandle, STD_ERROR_HANDLE};
    // SAFETY: the handle is leaked into the process's standard error for good.
    unsafe { SetStdHandle(STD_ERROR_HANDLE, file.into_raw_handle() as HANDLE) };
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_version_and_the_idle_time() {
        let version = super::os_version().expect("RtlGetVersion");
        assert_eq!(version.split('.').count(), 3, "{version}");
        // Under Wine there may be no input at all; it must still answer.
        let _ = super::system_idle();
    }

    #[test]
    fn names_a_program_by_its_description() {
        let exe = std::env::current_exe().unwrap();
        // A Rust test binary has no version resource: no description.
        assert_eq!(super::file_description(&exe.to_string_lossy()), None);
        assert_eq!(super::basename(r"C:\Program Files\Google\Chrome\Application\chrome.exe"), "chrome.exe");
    }

    #[test]
    fn reads_the_program_out_of_a_link_command() {
        assert_eq!(super::command_program(r#""C:\Users\a b\Hi Day\Hi Day.exe" "%1""#), r"C:\Users\a b\Hi Day\Hi Day.exe");
        assert_eq!(super::command_program(r#"C:\hiday.exe "%1""#), r"C:\hiday.exe");
    }

    #[test]
    fn quotes_the_login_command() {
        assert_eq!(super::run_command(std::path::Path::new(r"C:\Users\a b\hiday.exe")), "\"C:\\Users\\a b\\hiday.exe\"");
    }
}
