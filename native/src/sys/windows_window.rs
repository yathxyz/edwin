use super::{sock_count, Wake, PIPE_POLL_INTERVAL};
use std::time::Duration;
use winit::event_loop::{EventLoopBuilder, EventLoopProxy};
use winit::platform::windows::EventLoopBuilderExtWindows;

pub fn configure(builder: &mut EventLoopBuilder<Wake>) {
    builder.with_any_thread(true);
}

pub fn unavailable() -> Option<String> {
    // No X11/Wayland preflight; winit reports Windows window errors itself.
    None
}

pub struct Waker;

impl Waker {
    pub fn start(_proxy: EventLoopProxy<Wake>) -> Self {
        Self
    }

    pub fn pump<T>(
        &self,
        timeout: Option<Duration>,
        pump: impl FnOnce(Option<Duration>) -> T,
    ) -> T {
        // Named pipes are polled after each pump. Only cap the wait while a pipe is open.
        let timeout = if sock_count() == 0 {
            timeout
        } else {
            Some(timeout.map_or(PIPE_POLL_INTERVAL, |t| t.min(PIPE_POLL_INTERVAL)))
        };
        pump(timeout)
    }
}
