//! The window only queues clipboard work. A worker keeps ownership of Edwin's writes; reads use a
//! disposable process because arboard's Wayland pipe read has no deadline and X11 can also wait on
//! an unresponsive selection owner. Killing a reader never takes down our own clipboard source.

use crate::sys::Wake;
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use winit::event_loop::EventLoopProxy;

#[cfg(all(unix, not(any(target_os = "macos", target_os = "android", target_os = "emscripten"))))]
use arboard::{GetExtLinux, LinuxClipboardKind, SetExtLinux};

const MAX_READS: usize = 4;
const READ_TIMEOUT: Duration = Duration::from_secs(1);
const POLL_INTERVAL: Duration = Duration::from_millis(5);
const CLOSE_TIMEOUT: Duration = Duration::from_millis(250);
const READ_CLIPBOARD: &str = "--edwin-read-clipboard";
const READ_PRIMARY: &str = "--edwin-read-primary";

type Reply = (u64, Option<String>);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Selection {
    Clipboard,
    Primary,
}

impl Selection {
    fn argument(self) -> &'static str {
        match self {
            Self::Clipboard => READ_CLIPBOARD,
            Self::Primary => READ_PRIMARY,
        }
    }

    fn supported(self) -> bool {
        self == Self::Clipboard
            || cfg!(all(unix, not(any(target_os = "macos", target_os = "android", target_os = "emscripten"))))
    }

    fn get(self, cb: &mut arboard::Clipboard) -> Result<String, arboard::Error> {
        match self {
            Self::Clipboard => cb.get_text(),
            #[cfg(all(unix, not(any(target_os = "macos", target_os = "android", target_os = "emscripten"))))]
            Self::Primary => cb.get().clipboard(LinuxClipboardKind::Primary).text(),
            #[cfg(not(all(unix, not(any(target_os = "macos", target_os = "android", target_os = "emscripten")))))]
            Self::Primary => Err(arboard::Error::ClipboardNotSupported),
        }
    }

    fn set(self, cb: &mut arboard::Clipboard, text: String) -> Result<(), arboard::Error> {
        match self {
            Self::Clipboard => cb.set_text(text),
            #[cfg(all(unix, not(any(target_os = "macos", target_os = "android", target_os = "emscripten"))))]
            Self::Primary => cb.set().clipboard(LinuxClipboardKind::Primary).text(text),
            #[cfg(not(all(unix, not(any(target_os = "macos", target_os = "android", target_os = "emscripten")))))]
            Self::Primary => Err(arboard::Error::ClipboardNotSupported),
        }
    }
}

enum Job {
    Read(Selection, u64, Instant),
    Write(Selection, String),
}

#[derive(Default)]
struct Queue {
    jobs: Mutex<VecDeque<Job>>,
    ready: Condvar,
    closed: AtomicBool,
}

impl Queue {
    fn next(&self) -> Option<Job> {
        let mut jobs = self.jobs.lock().unwrap();
        loop {
            if let Some(job) = jobs.pop_front() {
                return Some(job);
            }
            if self.closed.load(Ordering::Relaxed) {
                return None;
            }
            jobs = self.ready.wait(jobs).unwrap();
        }
    }
}

pub(super) struct Clipboard {
    queue: Arc<Queue>,
    worker: JoinHandle<()>,
    replies: mpsc::Receiver<Reply>,
    pending_reads: usize,
}

impl Clipboard {
    pub(super) fn start(proxy: EventLoopProxy<Wake>) -> io::Result<Self> {
        let queue = Arc::new(Queue::default());
        let worker_queue = Arc::clone(&queue);
        let (send, replies) = mpsc::channel();
        let worker = thread::Builder::new().name("edwin-clipboard".into()).spawn(move || {
            let mut owner = None;
            while let Some(job) = worker_queue.next() {
                match job {
                    Job::Write(selection, text) => {
                        if owner.is_none() {
                            match arboard::Clipboard::new() {
                                Ok(cb) => owner = Some(cb),
                                Err(e) => {
                                    super::trace(&format!("cannot open clipboard for writing: {e}"));
                                    continue;
                                }
                            }
                        }
                        if let Err(e) = selection.set(owner.as_mut().unwrap(), text) {
                            super::trace(&format!("cannot write clipboard: {e}"));
                        }
                    }
                    Job::Read(selection, id, deadline) => {
                        let text = read(selection, deadline, &worker_queue.closed);
                        if !worker_queue.closed.load(Ordering::Relaxed) && send.send((id, text)).is_ok() {
                            let _ = proxy.send_event(Wake);
                        }
                    }
                }
            }
        })?;
        Ok(Self { queue, worker, replies, pending_reads: 0 })
    }

    pub(super) fn read(&mut self, selection: Selection, id: u64) -> bool {
        // Count outstanding replies as well as queued and active reads.
        if !selection.supported() || self.pending_reads == MAX_READS || self.worker.is_finished() {
            return false;
        }
        self.pending_reads += 1;
        let job = Job::Read(selection, id, Instant::now() + READ_TIMEOUT);
        self.queue.jobs.lock().unwrap().push_back(job);
        self.queue.ready.notify_one();
        true
    }

    pub(super) fn write(&self, selection: Selection, text: String) {
        if !selection.supported() {
            return;
        }
        let mut jobs = self.queue.jobs.lock().unwrap();
        // Between reads only the latest write to each selection matters. Do not move a write
        // across a read: in particular, a paste immediately following a copy needs that copy.
        for job in jobs.iter_mut().rev() {
            let Job::Write(kind, pending) = job else { break };
            if *kind == selection {
                *pending = text;
                return;
            }
        }
        jobs.push_back(Job::Write(selection, text));
        self.queue.ready.notify_one();
    }

    pub(super) fn try_reply(&mut self) -> Option<Reply> {
        let reply = self.replies.try_recv().ok()?;
        self.pending_reads -= 1;
        Some(reply)
    }
}

impl Drop for Clipboard {
    fn drop(&mut self) {
        {
            let mut jobs = self.queue.jobs.lock().unwrap();
            self.queue.closed.store(true, Ordering::Relaxed);
            jobs.retain(|job| matches!(job, Job::Write(..)));
            self.queue.ready.notify_one();
        }
        // The UI is already closing. Give the worker a bounded chance to reap its reader, finish
        // the last writes and let arboard hand the regular X11 clipboard to the clipboard manager.
        let deadline = Instant::now() + CLOSE_TIMEOUT;
        while !self.worker.is_finished() && Instant::now() < deadline {
            thread::sleep(POLL_INTERVAL);
        }
    }
}

fn read(selection: Selection, deadline: Instant, closed: &AtomicBool) -> Option<String> {
    if closed.load(Ordering::Relaxed) || Instant::now() >= deadline {
        return None;
    }
    let mut cmd = Command::new(std::env::current_exe().ok()?);
    cmd.arg(selection.argument()).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().ok()?;
    let mut pipe = child.stdout.take().unwrap();
    // Drain concurrently: waiting before reading would deadlock on output larger than the pipe.
    let output = thread::Builder::new().name("edwin-clipboard-pipe".into()).spawn(move || {
        let mut bytes = Vec::new();
        pipe.read_to_end(&mut bytes)?;
        Ok::<_, io::Error>(bytes)
    });
    let completed = output.is_ok() && wait_for_read(&mut child, deadline, closed);
    if !completed {
        let _ = child.kill();
        let _ = child.wait();
    }
    let bytes = output.ok()?.join().ok()?.ok()?;
    if completed { String::from_utf8(bytes).ok() } else { None }
}

fn wait_for_read(child: &mut Child, deadline: Instant, closed: &AtomicBool) -> bool {
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() || closed.load(Ordering::Relaxed) {
            return false;
        }
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => thread::sleep(POLL_INTERVAL.min(remaining)),
            Err(_) => return false,
        }
    }
}

/// Internal process entry point, before booting V8, opening the window, or handling user options.
pub(crate) fn run_helper() {
    let arg = std::env::args_os().nth(1);
    let selection = match arg.as_deref() {
        Some(arg) if arg == READ_CLIPBOARD => Selection::Clipboard,
        Some(arg) if arg == READ_PRIMARY => Selection::Primary,
        _ => return,
    };
    let Ok(mut cb) = arboard::Clipboard::new() else { std::process::exit(1) };
    let Ok(text) = selection.get(&mut cb) else { std::process::exit(1) };
    let result = {
        let mut stdout = io::stdout().lock();
        stdout.write_all(text.as_bytes()).and_then(|()| stdout.flush())
    };
    // Never owned a selection, so no clipboard manager handoff is needed in this process.
    std::process::exit(i32::from(result.is_err()));
}
