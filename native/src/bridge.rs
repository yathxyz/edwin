//! What JS asks of the window (DT2), kept apart from the window itself so that natives.rs, which build.rs
//! compiles into the snapshot maker too, needs no graphics library. The window (gui/) fills this in when it opens
//! and reads it after each turn of JS: the model to draw, the size it has, the actions asked for.

use std::cell::RefCell;
use std::ffi::OsString;

#[cfg_attr(not(feature = "gui"), allow(dead_code))]
pub enum Action {
    Text(String, String),
    LoadImage { request: u64, path: OsString },
}

#[derive(Default)]
pub struct Bridge {
    /// A window is open (the program was started with --gui and the display answered).
    pub open: bool,
    /// The window's size in character cells.
    pub cols: u32,
    pub rows: u32,
    /// Revision of the grid used to convert native pointer coordinates to cells.
    pub grid: u32,
    /// The desktop's theme when the window system says it ("dark" or "light").
    pub theme: Option<String>,
    /// Logical font pixels at startup; an explicit EDWIN_FONT size overrides saved state and init.
    pub font_px: f32,
    pub font_override: bool,
    pub max_font_px: f32,
    pub primary_selection: bool,
    /// The last model drawn (JSON, as display.ts builds it) that the window has not taken yet.
    pub model: Option<String>,
    /// Window actions in request order.
    pub actions: Vec<Action>,
}

thread_local! {
    static BRIDGE: RefCell<Bridge> = RefCell::new(Bridge::default());
}

pub fn with<R>(f: impl FnOnce(&mut Bridge) -> R) -> R {
    BRIDGE.with(|b| f(&mut b.borrow_mut()))
}
