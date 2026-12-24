//! Bringing a Wayland window forward with an XDG activation token.
//!
//! A Wayland app can't raise itself: winit's `focus_window` does nothing
//! there. The compositor raises a surface handed a token from something
//! the person did — a notification click, a tray click, a launcher — via
//! `xdg_activation_v1.activate`. winit only does that when it creates a
//! window, so this does it for the existing one: a second connection on
//! winit's own `wl_display` (libwayland allows that), with winit's
//! `wl_surface` taken from the window's handle.

use slint::winit_030::winit::raw_window_handle::{HasDisplayHandle, HasWindowHandle, RawDisplayHandle, RawWindowHandle};
use slint::winit_030::winit::window::Window;
use std::cell::RefCell;
use std::mem::ManuallyDrop;
use wayland_backend::client::{Backend, ObjectId};
use wayland_client::globals::{registry_queue_init, GlobalListContents};
use wayland_client::protocol::{wl_registry::WlRegistry, wl_surface::WlSurface};
use wayland_client::{Connection, Dispatch, EventQueue, Proxy, QueueHandle};
use wayland_protocols::xdg::activation::v1::client::xdg_activation_v1::XdgActivationV1;

struct State;

impl Dispatch<WlRegistry, GlobalListContents> for State {
    fn event(_: &mut Self, _: &WlRegistry, _: <WlRegistry as Proxy>::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

impl Dispatch<XdgActivationV1, ()> for State {
    fn event(_: &mut Self, _: &XdgActivationV1, _: <XdgActivationV1 as Proxy>::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {}
}

struct Activation {
    conn: Connection,
    queue: EventQueue<State>,
    global: XdgActivationV1,
}

thread_local! {
    /// Bound once: a registry can't be destroyed, so binding per use would
    /// leak one each time. The UI thread's only (the window lives there).
    /// Never dropped: it rides on winit's display, which winit may have
    /// disconnected by the time a thread-local's destructor runs at exit,
    /// and tearing down a queue on a closed display touches freed memory.
    static ACTIVATION: RefCell<Option<ManuallyDrop<Activation>>> = const { RefCell::new(None) };
}

/// Whether the window is a Wayland one (an X11 window under XWayland isn't).
pub fn is_wayland_window(window: &Window) -> bool {
    matches!(window.window_handle().map(|h| h.as_raw()), Ok(RawWindowHandle::Wayland(_)))
}

/// Asks the compositor to bring `window` forward with `token`. Errors say
/// which step failed, never the token.
pub fn activate(window: &Window, token: &str) -> Result<(), String> {
    let RawDisplayHandle::Wayland(display) = window.display_handle().map_err(|e| e.to_string())?.as_raw() else {
        return Err("not a Wayland display".into());
    };
    let RawWindowHandle::Wayland(surface) = window.window_handle().map_err(|e| e.to_string())?.as_raw() else {
        return Err("not a Wayland window".into());
    };
    ACTIVATION.with(|cell| {
        let mut cell = cell.borrow_mut();
        if cell.is_none() {
            // winit's display is alive now: we're inside its window's handle.
            // (Past that, see ACTIVATION: this is never torn down.)
            let backend = unsafe { Backend::from_foreign_display(display.display.as_ptr().cast()) };
            let conn = Connection::from_backend(backend);
            let (globals, queue) = registry_queue_init::<State>(&conn).map_err(|e| format!("registry: {e}"))?;
            let global: XdgActivationV1 = globals.bind(&queue.handle(), 1..=1, ()).map_err(|e| format!("xdg_activation_v1: {e}"))?;
            *cell = Some(ManuallyDrop::new(Activation { conn, queue, global }));
        }
        let activation = cell.as_mut().expect("bound above");
        // winit's surface, alive while the window is (we're inside its handle).
        let id = unsafe { ObjectId::from_ptr(WlSurface::interface(), surface.surface.as_ptr().cast()) }.map_err(|e| format!("surface: {e}"))?;
        let surface = WlSurface::from_id(&activation.conn, id).map_err(|e| format!("surface: {e}"))?;
        activation.global.activate(token.to_owned(), &surface);
        activation.queue.roundtrip(&mut State).map_err(|e| format!("roundtrip: {e}"))?;
        Ok(())
    })
}
