//! Screenshots — the counterparts of `screenshot-sampler.ts`,
//! `screenshot-portal.ts`, `screenshot-uploader.ts` and the Wayland grant
//! in `setup-state.ts`.
//!
//! The primary display is captured at the organisation's frequency while a
//! timer runs, as JPEG (quality 70, as before), queued with its image bytes
//! before any upload, then sent: an upload URL from the backend, a PUT
//! straight to object storage, and a record of it back at the backend.
//!
//! On Xorg the screen is read from X11. On Wayland nothing can read the
//! screen without asking: the desktop portal grants it once, interactively
//! (only ever from an explicit click), after which captures are silent.

use std::path::Path;
use std::sync::Arc;
#[cfg(target_os = "linux")]
use std::time::Duration;

use crate::api::{ApiClient, ApiError};
use crate::queue::{QueueSender, QueuedItem, SendOutcome};

pub const SCREENSHOT_KIND: &str = "screenshot";
const MAX_QUEUED_SCREENSHOTS: usize = 500;
const JPEG_QUALITY: u8 = 70;
const SETUP_STATE_FILE: &str = "setup-state.json";

/// Encodes 8-bit RGB pixels as the JPEG every capture source uploads.
pub fn encode_jpeg(rgb: &[u8], width: u32, height: u32) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY)
        .encode(rgb, width, height, image::ExtendedColorType::Rgb8)
        .ok()?;
    Some(out)
}

/// The portal always writes PNG; uploads are always JPEG (the presigned PUT
/// is signed for `image/jpeg`).
pub fn png_to_jpeg(png: &[u8]) -> Option<Vec<u8>> {
    let image = image::load_from_memory_with_format(png, image::ImageFormat::Png).ok()?.to_rgb8();
    encode_jpeg(image.as_raw(), image.width(), image.height())
}

/// X11 ZPixmap pixels (32 bits per pixel) to RGB. `lsb_first` is the
/// server's image byte order: little-endian servers store B, G, R, X.
pub fn bgrx_to_rgb(data: &[u8], lsb_first: bool) -> Vec<u8> {
    data.chunks_exact(4)
        .flat_map(|p| if lsb_first { [p[2], p[1], p[0]] } else { [p[1], p[2], p[3]] })
        .collect()
}

// --- The Wayland grant ---------------------------------------------------------

/// Whether the person has granted the portal screenshot access — kept in
/// `setup-state.json` like the Electron agent, so a migrated install keeps
/// it, and so signing out doesn't take it along.
pub fn wayland_grant_given(data_dir: &Path) -> bool {
    std::fs::read(data_dir.join(SETUP_STATE_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| v.get("waylandScreenshotGranted")?.as_bool())
        .unwrap_or(false)
}

pub fn mark_wayland_grant(data_dir: &Path) {
    let path = data_dir.join(SETUP_STATE_FILE);
    let mut state: serde_json::Value = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(|v: &serde_json::Value| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}));
    state["waylandScreenshotGranted"] = true.into();
    if let Err(e) = crate::write_atomic(&path, state.to_string().as_bytes()) {
        eprintln!("could not record the screenshot grant: {e}");
    }
}

// --- Uploading ------------------------------------------------------------------

/// Uploads queued screenshots, one per batch. Like app events, each is
/// tagged with its owner and never uploaded under anyone else's session.
pub struct ScreenshotSender {
    pub api: Arc<ApiClient>,
    pub token: String,
    pub owner: String,
}

impl QueueSender for ScreenshotSender {
    fn kind(&self) -> &'static str {
        SCREENSHOT_KIND
    }
    fn max_batch_size(&self) -> usize {
        1
    }
    fn max_queued(&self) -> usize {
        MAX_QUEUED_SCREENSHOTS
    }
    fn send(&self, items: &[QueuedItem]) -> SendOutcome {
        let Some(item) = items.first() else { return SendOutcome::Accepted };
        let events = crate::capture::events_for(items, &self.owner);
        let Some(payload) = events.first() else {
            eprintln!("screenshots: dropping one queued under another account");
            return SendOutcome::Discard;
        };
        let Some(captured_at) = payload.get("capturedAt").and_then(|v| v.as_str()) else {
            return SendOutcome::Discard;
        };
        // A row with no image can never succeed: drop it rather than retry forever.
        let Some(jpeg) = &item.blob else {
            eprintln!("screenshots: queued item has no image bytes, dropping");
            return SendOutcome::Discard;
        };
        let (upload_url, storage_key) = match self.api.screenshot_upload_url(&self.token, captured_at) {
            Ok(target) => target,
            // Permanently refused (capture switched off, say): the bytes
            // would otherwise sit on disk forever.
            Err(ApiError::Http { status: 403, .. }) => return SendOutcome::Discard,
            Err(e) => {
                eprintln!("screenshots: no upload URL, will retry: {}", e.message());
                return SendOutcome::Retry;
            }
        };
        // A retry asks for a fresh URL rather than reusing one that may expire.
        if !self.api.put_screenshot(&upload_url, jpeg) {
            eprintln!("screenshots: upload to storage failed, will retry");
            return SendOutcome::Retry;
        }
        match self.api.record_screenshot(&self.token, &storage_key, captured_at) {
            Ok(()) => SendOutcome::Accepted,
            Err(e) => {
                eprintln!("screenshots: uploaded but not recorded, will retry: {}", e.message());
                SendOutcome::Retry
            }
        }
    }
}

/// The queue payload for one capture.
pub fn payload(captured_at: &str, owner: &str) -> serde_json::Value {
    crate::capture::owned(serde_json::json!({ "capturedAt": captured_at }), owner)
}

/// Admins pick "N per 10 minutes": the window that promise is kept over —
/// the same ten minutes an activity sample covers and the Screenshots page
/// slices its day into.
pub const PERIOD_MS: i64 = 600_000;

/// Keeps "N per 10 minutes" meaning N. The cadence alone doesn't: tracking
/// starts with a capture, so every stop and start adds one out of turn.
/// Counted against the clock's periods, not the interval's phase, so it
/// lines up with the page's slots; per device.
#[derive(Debug, Default)]
pub struct Quota {
    period: Option<i64>,
    taken: u32,
}

impl Quota {
    pub fn has_room(&self, now_ms: i64, interval_ms: i64) -> bool {
        self.period != Some(now_ms.div_euclid(PERIOD_MS)) || self.taken < max_per_period(interval_ms)
    }

    /// Only a capture that produced an image spends the allowance.
    pub fn record(&mut self, now_ms: i64) {
        let period = now_ms.div_euclid(PERIOD_MS);
        if self.period != Some(period) {
            self.period = Some(period);
            self.taken = 0;
        }
        self.taken += 1;
    }
}

/// What the organisation asked for, read off the interval it set.
fn max_per_period(interval_ms: i64) -> u32 {
    if interval_ms <= 0 {
        return 1;
    }
    ((PERIOD_MS as f64 / interval_ms as f64).round() as u32).max(1)
}

// --- Capturing --------------------------------------------------------------------

#[cfg(target_os = "linux")]
pub use linux::*;

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::collections::HashMap;
    use std::sync::mpsc;

    use x11rb::connection::Connection;
    use x11rb::protocol::randr::ConnectionExt as _;
    use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat, ImageOrder};
    use zbus::zvariant::{OwnedValue, Value};

    /// The primary monitor from X11, as JPEG. `None` with no X display, or
    /// a pixel format other than the 32-bit one every current server uses.
    pub fn capture_x11() -> Option<Vec<u8>> {
        let (conn, screen_num) = x11rb::connect(None).ok()?;
        let screen = conn.setup().roots.get(screen_num)?;
        let root = screen.root;
        // The primary monitor, as Electron's `screen.getPrimaryDisplay()`;
        // the whole root (every monitor side by side) if RandR won't say.
        let (x, y, width, height) = conn
            .randr_get_monitors(root, true)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|r| r.monitors.iter().find(|m| m.primary).or(r.monitors.first()).cloned())
            .map(|m| (m.x, m.y, m.width, m.height))
            .unwrap_or((0, 0, screen.width_in_pixels, screen.height_in_pixels));
        let format = conn.setup().pixmap_formats.iter().find(|f| f.depth == screen.root_depth)?;
        if format.bits_per_pixel != 32 {
            return None;
        }
        let image = conn.get_image(ImageFormat::Z_PIXMAP, root, x, y, width, height, !0).ok()?.reply().ok()?;
        let lsb_first = conn.setup().image_byte_order == ImageOrder::LSB_FIRST;
        encode_jpeg(&bgrx_to_rgb(&image.data, lsb_first), u32::from(width), u32::from(height))
    }

    const PORTAL: &str = "org.freedesktop.portal.Desktop";
    const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";

    /// The screen through the desktop portal, as JPEG. `interactive` shows
    /// GNOME's grant dialog — only ever from an explicit click, since the
    /// portal never re-asks on a later silent call. Waits up to 30s for
    /// that person to answer, 10s otherwise.
    pub fn capture_portal(interactive: bool) -> Option<Vec<u8>> {
        let bus = zbus::blocking::Connection::session().ok()?;
        // The portal answers on a Request object whose path it derives from
        // our name and a token we choose, so listen there before asking —
        // the answer can come before the call returns.
        let token = format!("hiday{}", rand::random::<u32>());
        let sender = bus.unique_name()?.trim_start_matches(':').replace('.', "_");
        let request_path = format!("/org/freedesktop/portal/desktop/request/{sender}/{token}");
        let rule = zbus::MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface("org.freedesktop.portal.Request")
            .ok()?
            .member("Response")
            .ok()?
            .path(request_path.as_str())
            .ok()?
            .build();
        let responses = zbus::blocking::MessageIterator::for_match_rule(rule, &bus, Some(4)).ok()?;
        let (answered, answer) = mpsc::channel();
        std::thread::spawn(move || {
            for message in responses {
                let Ok(message) = message else { continue };
                if let Ok((code, results)) = message.body().deserialize::<(u32, HashMap<String, OwnedValue>)>() {
                    let uri = (code == 0).then(|| results.get("uri").and_then(|v| String::try_from(v.clone()).ok())).flatten();
                    let _ = answered.send(uri);
                    return;
                }
            }
        });

        let mut options: HashMap<&str, Value> = HashMap::new();
        options.insert("handle_token", Value::from(token.as_str()));
        options.insert("interactive", Value::from(interactive));
        bus.call_method(Some(PORTAL), PORTAL_PATH, Some("org.freedesktop.portal.Screenshot"), "Screenshot", &("", options))
            .ok()?;
        let wait = Duration::from_secs(if interactive { 30 } else { 10 });
        let uri = answer.recv_timeout(wait).ok()??;
        let path = file_path_from_uri(&uri)?;
        let png = std::fs::read(&path).ok();
        // The portal leaves it in the person's Pictures folder: never keep it.
        let _ = std::fs::remove_file(&path);
        png_to_jpeg(&png?)
    }
}

/// `file:///home/a%20b/x.png` → `/home/a b/x.png`.
pub fn file_path_from_uri(uri: &str) -> Option<std::path::PathBuf> {
    let encoded = uri.strip_prefix("file://")?;
    let bytes = encoded.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(b) = u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    Some(std::path::PathBuf::from(String::from_utf8(out).ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn three_per_ten_minutes_means_three_however_often_tracking_restarts() {
        let mut q = Quota::default();
        let interval = 200_000; // 3 per 10 minutes
        let start = 1_800_000_000_000 - 1_800_000_000_000 % PERIOD_MS;
        for i in 0..3 {
            assert!(q.has_room(start + i * 1000, interval));
            q.record(start + i * 1000);
        }
        assert!(!q.has_room(start + 5_000, interval), "a fourth stop-start capture is skipped");
        assert!(q.has_room(start + PERIOD_MS, interval), "the next clock period starts afresh");
    }

    #[test]
    fn the_allowance_is_read_off_the_interval() {
        assert_eq!(max_per_period(600_000), 1);
        assert_eq!(max_per_period(60_000), 10);
        assert_eq!(max_per_period(900_000), 1);
        assert_eq!(max_per_period(0), 1);
    }

    #[test]
    fn x11_pixels_become_rgb_in_either_byte_order() {
        assert_eq!(bgrx_to_rgb(&[1, 2, 3, 0, 4, 5, 6, 0], true), vec![3, 2, 1, 6, 5, 4]);
        assert_eq!(bgrx_to_rgb(&[0, 1, 2, 3], false), vec![1, 2, 3]);
    }

    #[test]
    fn png_from_the_portal_becomes_jpeg() {
        let mut png = Vec::new();
        image::RgbImage::from_pixel(8, 4, image::Rgb([200, 30, 30]))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let jpeg = png_to_jpeg(&png).unwrap();
        assert_eq!(&jpeg[..2], &[0xFF, 0xD8], "a JPEG starts with SOI");
        let back = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((back.width(), back.height()), (8, 4));
    }

    #[test]
    fn portal_uris_decode_to_paths() {
        assert_eq!(
            file_path_from_uri("file:///home/ada/Pictures/Screenshot%20from%202026.png").unwrap(),
            std::path::PathBuf::from("/home/ada/Pictures/Screenshot from 2026.png")
        );
        assert_eq!(file_path_from_uri("https://x"), None);
    }

    #[test]
    fn the_grant_is_kept_beside_other_setup_state() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(SETUP_STATE_FILE), r#"{"somethingElse":1}"#).unwrap();
        assert!(!wayland_grant_given(dir.path()));
        mark_wayland_grant(dir.path());
        assert!(wayland_grant_given(dir.path()));
        let state: serde_json::Value = serde_json::from_slice(&std::fs::read(dir.path().join(SETUP_STATE_FILE)).unwrap()).unwrap();
        assert_eq!(state["somethingElse"], 1, "other setup state survives");
    }

    #[test]
    fn payload_carries_time_and_owner() {
        let p = payload("2026-10-30T08:00:00.000Z", "ada@example.com");
        assert_eq!(p["capturedAt"], "2026-10-30T08:00:00.000Z");
        assert_eq!(crate::capture::events_for(&[QueuedItem { id: 1, payload: p, blob: None, attempts: 0 }], "ada@example.com"),
            vec![serde_json::json!({ "capturedAt": "2026-10-30T08:00:00.000Z" })]);
    }
}
