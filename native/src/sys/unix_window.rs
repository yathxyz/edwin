use super::Wake;
use std::io;
use std::os::fd::RawFd;
use std::sync::mpsc;
use std::time::Duration;
use winit::event_loop::{EventLoopBuilder, EventLoopProxy};

pub fn configure(builder: &mut EventLoopBuilder<Wake>) {
    // V8's thread is not the process's first; X11 and Wayland do not mind.
    winit::platform::x11::EventLoopBuilderExtX11::with_any_thread(builder, true);
    winit::platform::wayland::EventLoopBuilderExtWayland::with_any_thread(builder, true);
}

/// Why a window cannot be opened, or None: a display to open it on and the system libraries winit loads at
/// run time (it aborts the process when one is missing, so they are looked for first).
pub fn unavailable() -> Option<String> {
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    if !wayland && std::env::var_os("DISPLAY").is_none() {
        return Some("no display (DISPLAY and WAYLAND_DISPLAY are unset)".into());
    }
    let libs: &[&str] = if wayland {
        &["libwayland-client.so.0", "libxkbcommon.so.0"]
    } else {
        &["libX11.so.6", "libX11-xcb.so.1", "libxkbcommon-x11.so.0"]
    };
    let missing: Vec<&str> = libs
        .iter()
        .copied()
        .filter(|l| {
            let c = std::ffi::CString::new(*l).unwrap();
            // SAFETY: dlopen with a valid name; the handle stays open, as winit will open it again.
            unsafe { libc::dlopen(c.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL).is_null() }
        })
        .collect();
    (!missing.is_empty()).then(|| format!("missing system libraries: {}", missing.join(", ")))
}

/// Wakes the pump when the signal pipe or a socket has something: a thread that polls the descriptors it is
/// handed (arm) until main.rs takes them back (disarm), so the two never read the same descriptor at once.
pub struct Waker {
    arm: mpsc::Sender<Vec<(RawFd, i16)>>,
    done: mpsc::Receiver<()>,
    ctl: [RawFd; 2],
}

impl Waker {
    pub fn start(proxy: EventLoopProxy<Wake>) -> Waker {
        let mut ctl = [-1; 2];
        // SAFETY: pipe(2) fills the two descriptors.
        unsafe { libc::pipe(ctl.as_mut_ptr()) };
        let (arm, rx) = mpsc::channel::<Vec<(RawFd, i16)>>();
        let (tx_done, done) = mpsc::channel();
        let ctl_r = ctl[0];
        std::thread::Builder::new()
            .name("edwin-wake".into())
            .spawn(move || {
                while let Ok(fds) = rx.recv() {
                    let mut p: Vec<libc::pollfd> = fds
                        .iter()
                        .chain(std::iter::once(&(ctl_r, libc::POLLIN)))
                        .map(|&(fd, events)| libc::pollfd {
                            fd,
                            events,
                            revents: 0,
                        })
                        .collect();
                    // SAFETY: p is a valid pollfd array for the call.
                    let n = retry_interrupted(|| unsafe { libc::poll(p.as_mut_ptr(), p.len() as libc::nfds_t, -1) } as libc::ssize_t);
                    let ctl_ready = p.last().is_some_and(|c| c.revents != 0);
                    if n > 0 && !(ctl_ready && n == 1) {
                        let _ = proxy.send_event(Wake);
                    }
                    // Wait for disarm's byte, then say the descriptors are main.rs's again.
                    let mut b = [0u8; 1];
                    // SAFETY: reading one byte from our own pipe.
                    retry_interrupted(|| unsafe { libc::read(ctl_r, b.as_mut_ptr().cast(), 1) });
                    if tx_done.send(()).is_err() {
                        break;
                    }
                }
            })
            .expect("start the wake thread");
        Waker { arm, done, ctl }
    }

    pub fn pump<T>(&self, timeout: Option<Duration>, pump: impl FnOnce(Option<Duration>) -> T) -> T {
        self.arm(super::poll_fds());
        let status = pump(timeout);
        self.disarm();
        status
    }

    fn arm(&self, fds: Vec<(RawFd, i16)>) {
        let _ = self.arm.send(fds);
    }
    fn disarm(&self) {
        let b = [1u8];
        // SAFETY: writing one byte to our own pipe.
        retry_interrupted(|| unsafe { libc::write(self.ctl[1], b.as_ptr().cast(), 1) });
        let _ = self.done.recv();
    }
}

// An interrupted poll must not leave the window asleep with nobody watching
// the armed descriptors. The disarm handshake likewise needs its control byte.
fn retry_interrupted(mut call: impl FnMut() -> libc::ssize_t) -> libc::ssize_t {
    loop {
        let result = call();
        if result >= 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
            return result;
        }
    }
}
