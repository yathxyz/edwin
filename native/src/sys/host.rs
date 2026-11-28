//! The platform floor shared by the startup snapshot generator and the executable.

#[cfg(unix)]
#[path = "unix.rs"]
mod unix;
#[cfg(windows)]
#[path = "windows.rs"]
mod windows;

#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
pub use windows::*;

/// A remote edwind: `ssh://DEST/SOCKET`, where DEST is an ssh destination.
pub const SSH_PREFIX: &str = "ssh://";

#[derive(Default)]
pub struct Ready {
    pub input: Option<String>,
    pub signals: Vec<&'static str>,
    pub socket_lines: Vec<(u32, Option<String>)>,
    pub tty_gone: bool,
}
