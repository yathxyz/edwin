mod host;
pub use host::*;

#[cfg(all(feature = "gui", unix))]
#[path = "unix_window.rs"]
pub mod window;
#[cfg(all(feature = "gui", windows))]
#[path = "windows_window.rs"]
pub mod window;

#[cfg(feature = "gui")]
#[derive(Debug)]
pub struct Wake;
