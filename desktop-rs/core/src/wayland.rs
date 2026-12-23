//! What Wayland itself says, for desktops that aren't GNOME (KDE Plasma,
//! Sway and others), where Mutter's D-Bus interfaces don't exist: how long
//! since the last input (`ext-idle-notify-v1`), and which screens are
//! connected (`wl_output`).
#![cfg(target_os = "linux")]

use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::{wl_output, wl_registry, wl_seat};
use wayland_client::{Connection, Dispatch, Proxy, QueueHandle, WEnum};
use wayland_protocols::ext::idle_notify::v1::client::{ext_idle_notification_v1, ext_idle_notifier_v1};

/// The compositor says "idle" once there's been no input for this long. Short,
/// so an idle time counted from it is right to the second.
const IDLE_AFTER: Duration = Duration::from_secs(1);

// --- Idle time --------------------------------------------------------------

/// `Some` since when there's been no input; `None` while there is.
type IdleSince = Arc<Mutex<Option<Instant>>>;

struct IdleWatch {
    since: IdleSince,
}

impl Dispatch<ext_idle_notification_v1::ExtIdleNotificationV1, ()> for IdleWatch {
    fn event(
        state: &mut Self,
        _: &ext_idle_notification_v1::ExtIdleNotificationV1,
        event: ext_idle_notification_v1::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let mut since = state.since.lock().unwrap_or_else(|e| e.into_inner());
        match event {
            ext_idle_notification_v1::Event::Idled => *since = Instant::now().checked_sub(IDLE_AFTER),
            ext_idle_notification_v1::Event::Resumed => *since = None,
            _ => {}
        }
    }
}

wayland_client::delegate_noop!(IdleWatch: ignore wl_seat::WlSeat);
wayland_client::delegate_noop!(IdleWatch: ignore ext_idle_notifier_v1::ExtIdleNotifierV1);

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for IdleWatch {
    fn event(_: &mut Self, _: &wl_registry::WlRegistry, _: wl_registry::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

/// Starts listening; `None` without a compositor that can say (GNOME can't).
fn watch_idle() -> Option<Arc<Mutex<Option<IdleSince>>>> {
    let conn = Connection::connect_to_env().ok()?;
    let (globals, mut queue) = registry_queue_init::<IdleWatch>(&conn).ok()?;
    let qh = queue.handle();
    let notifier: ext_idle_notifier_v1::ExtIdleNotifierV1 = globals.bind(&qh, 1..=2, ()).ok()?;
    let seat: wl_seat::WlSeat = globals.bind(&qh, 1..=1, ()).ok()?;
    let timeout = IDLE_AFTER.as_millis() as u32;
    // Version 2 can leave out "stay awake" requests: a video playing isn't
    // someone at the keyboard.
    let _notification = if notifier.version() >= 2 {
        notifier.get_input_idle_notification(timeout, &seat, &qh, ())
    } else {
        notifier.get_idle_notification(timeout, &seat, &qh, ())
    };
    let since = IdleSince::default();
    let mut state = IdleWatch { since: since.clone() };
    queue.roundtrip(&mut state).ok()?;
    let answer = Arc::new(Mutex::new(Some(since)));
    let shared = answer.clone();
    std::thread::spawn(move || {
        while queue.blocking_dispatch(&mut state).is_ok() {}
        // The compositor went away: no answer beats a stale one.
        eprintln!("idle time: the Wayland connection was lost");
        *shared.lock().unwrap_or_else(|e| e.into_inner()) = None;
    });
    Some(answer)
}

/// Time since the last input, where the compositor has `ext-idle-notify`.
/// The first call starts listening, so it reads 0 until a second has gone by.
pub fn idle() -> Option<Duration> {
    static WATCH: OnceLock<Option<Arc<Mutex<Option<IdleSince>>>>> = OnceLock::new();
    let watch = WATCH.get_or_init(watch_idle).as_ref()?;
    let since = watch.lock().unwrap_or_else(|e| e.into_inner()).clone()?;
    let since = *since.lock().unwrap_or_else(|e| e.into_inner());
    Some(since.map_or(Duration::ZERO, |at| at.elapsed()))
}

// --- Screens ------------------------------------------------------------------

/// A screen as the compositor describes it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Output {
    /// The port ("DP-1"), from newer compositors.
    pub name: String,
    pub make: String,
    pub model: String,
    pub width: i32,
    pub height: i32,
}

#[derive(Default)]
struct Outputs(Vec<Output>);

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for Outputs {
    fn event(_: &mut Self, _: &wl_registry::WlRegistry, _: wl_registry::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<wl_output::WlOutput, usize> for Outputs {
    fn event(state: &mut Self, _: &wl_output::WlOutput, event: wl_output::Event, index: &usize, _: &Connection, _: &QueueHandle<Self>) {
        let Some(output) = state.0.get_mut(*index) else { return };
        match event {
            wl_output::Event::Geometry { make, model, .. } => (output.make, output.model) = (make, model),
            wl_output::Event::Mode { flags: WEnum::Value(flags), width, height, .. } if flags.contains(wl_output::Mode::Current) => {
                (output.width, output.height) = (width, height)
            }
            wl_output::Event::Name { name } => output.name = name,
            _ => {}
        }
    }
}

/// The screens the compositor is showing now; `None` without a Wayland one.
pub fn outputs() -> Option<Vec<Output>> {
    let conn = Connection::connect_to_env().ok()?;
    let (globals, mut queue) = registry_queue_init::<Outputs>(&conn).ok()?;
    let qh = queue.handle();
    let found: Vec<(u32, u32)> = globals
        .contents()
        .with_list(|list| list.iter().filter(|g| g.interface == wl_output::WlOutput::interface().name).map(|g| (g.name, g.version)).collect());
    let mut state = Outputs(vec![Output::default(); found.len()]);
    for (index, (name, version)) in found.into_iter().enumerate() {
        globals.registry().bind::<wl_output::WlOutput, _, _>(name, version.min(4), &qh, index);
    }
    queue.roundtrip(&mut state).ok()?;
    Some(state.0)
}
