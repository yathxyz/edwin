mod host;
pub use host::*;

#[cfg(feature = "gui")]
#[path = "unix_window.rs"]
pub mod window;

#[cfg(feature = "gui")]
#[derive(Debug)]
pub struct Wake;
