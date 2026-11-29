//! A worker keeps clipboard ownership for writes and dispatches reads to disposable helpers.
//! Each helper has its own deadline: a stalled selection owner cannot hold up later reads.

use crate::sys::Wake;
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use winit::event_loop::EventLoopProxy;

#[cfg(target_os = "linux")]
use arboard::{LinuxClipboardKind, SetExtLinux};
#[cfg(target_os = "linux")]
mod x11;
#[cfg(windows)]
mod windows;

const MAX_READS: usize = 4;
const MAX_READ_BYTES: usize = 4 * 1024 * 1024;
#[cfg(any(target_os = "linux", windows))]
const HELPER_MEMORY_LIMIT: usize = 256 * 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(1);
const POLL_INTERVAL: Duration = Duration::from_millis(5);
const CLOSE_TIMEOUT: Duration = Duration::from_millis(250);
const READ_CLIPBOARD: &str = "--edwin-read-clipboard";
const READ_PRIMARY: &str = "--edwin-read-primary";
const REPLACED_EXIT: i32 = 2;

#[derive(Debug)]
pub(super) struct ClipboardText {
    pub text: String,
    pub replaced: bool,
}

type Reply = (u64, Option<ClipboardText>);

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

    pub(super) fn supported(self) -> bool {
        match self {
            Self::Clipboard => cfg!(any(target_os = "linux", windows)),
            Self::Primary => cfg!(target_os = "linux"),
        }
    }

    fn set(self, cb: &mut arboard::Clipboard, text: String) -> Result<(), arboard::Error> {
        match self {
            Self::Clipboard => cb.set_text(text),
            #[cfg(target_os = "linux")]
            Self::Primary => cb.set().clipboard(LinuxClipboardKind::Primary).text(text),
            #[cfg(not(target_os = "linux"))]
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
            let mut readers: Vec<JoinHandle<()>> = Vec::new();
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
                        readers.retain(|reader| !reader.is_finished());
                        let worker_queue = Arc::clone(&worker_queue);
                        let reader_send = send.clone();
                        let reader_proxy = proxy.clone();
                        match thread::Builder::new().name("edwin-clipboard-read".into()).spawn(move || {
                            let text = read(selection, deadline, &worker_queue.closed);
                            if !worker_queue.closed.load(Ordering::Relaxed) && reader_send.send((id, text)).is_ok() {
                                let _ = reader_proxy.send_event(Wake);
                            }
                        }) {
                            Ok(reader) => readers.push(reader),
                            Err(_) => {
                                if send.send((id, None)).is_ok() {
                                    let _ = proxy.send_event(Wake);
                                }
                            }
                        }
                    }
                }
            }
            for reader in readers {
                let _ = reader.join();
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
        // Do not coalesce across a read: a paste must be dispatched after its preceding copy.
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
        // The UI is already closing. Give the worker time to finish its last writes, reap active
        // readers and let arboard hand the regular X11 clipboard to the clipboard manager.
        let deadline = Instant::now() + CLOSE_TIMEOUT;
        while !self.worker.is_finished() && Instant::now() < deadline {
            thread::sleep(POLL_INTERVAL);
        }
    }
}

fn read(selection: Selection, deadline: Instant, closed: &AtomicBool) -> Option<ClipboardText> {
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
    capture_read(&mut child, deadline, closed).ok()
}

fn read_bounded(mut source: impl Read) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut chunk = [0; 8192];
    loop {
        // Probe for one extra byte without storing it or growing the buffer past the limit.
        let remaining = MAX_READ_BYTES - bytes.len();
        let read_len = chunk.len().min(remaining + 1);
        match source.read(&mut chunk[..read_len]) {
            Ok(0) => return Ok(bytes),
            Ok(n) if n > remaining => {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "clipboard text exceeds size limit"));
            }
            Ok(n) => append_bounded(&mut bytes, &chunk[..n])?,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

fn append_bounded(bytes: &mut Vec<u8>, chunk: &[u8]) -> io::Result<()> {
    let end = bytes.len() + chunk.len();
    if end > MAX_READ_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "clipboard text exceeds size limit"));
    }
    if end > bytes.capacity() {
        let capacity = (2 * bytes.capacity()).max(end).min(MAX_READ_BYTES);
        bytes.try_reserve_exact(capacity - bytes.len()).map_err(io::Error::other)?;
    }
    bytes.extend_from_slice(chunk);
    Ok(())
}

type PipeReader = JoinHandle<io::Result<Vec<u8>>>;

fn capture_read(child: &mut Child, deadline: Instant, closed: &AtomicBool) -> io::Result<ClipboardText> {
    let pipe = child.stdout.take().expect("piped clipboard helper stdout");
    // Drain in parallel: waiting first would deadlock if the output fills the pipe.
    let (result, reader) = match thread::Builder::new().name("edwin-clipboard-pipe".into())
        .spawn(move || read_bounded(pipe))
    {
        Ok(reader) => {
            let mut reader = Some(reader);
            let result = wait_for_read(child, deadline, closed, &mut reader);
            (result, reader)
        }
        Err(e) => (Err(e), None),
    };
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    // Only the helper owns the write end. Reaping it also releases a reader blocked in read().
    if let Some(reader) = reader {
        let _ = reader.join();
    }
    result
}

fn wait_for_read(
    child: &mut Child,
    deadline: Instant,
    closed: &AtomicBool,
    reader: &mut Option<PipeReader>,
) -> io::Result<ClipboardText> {
    let mut bytes = None;
    loop {
        if closed.load(Ordering::Relaxed) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "clipboard closed"));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "clipboard read timed out"));
        }
        if reader.as_ref().is_some_and(JoinHandle::is_finished) {
            bytes = Some(reader.take().unwrap().join()
                .map_err(|_| io::Error::other("clipboard pipe reader panicked"))??);
        }
        if let Some(status) = child.try_wait()? {
            // The helper can flag malformed UTF-16 it already replaced on Windows.
            let replaced = status.code() == Some(REPLACED_EXIT);
            if !status.success() && !replaced {
                return Err(io::Error::other("clipboard helper failed"));
            }
            if let Some(bytes) = bytes.take() {
                return Ok(match String::from_utf8(bytes) {
                    Ok(text) => ClipboardText { text, replaced },
                    Err(error) => ClipboardText {
                        text: String::from_utf8_lossy(error.as_bytes()).into_owned(),
                        replaced: true,
                    },
                });
            }
        }
        thread::sleep(POLL_INTERVAL.min(remaining));
    }
}

#[cfg(target_os = "linux")]
fn helper_text(selection: Selection) -> Option<Vec<u8>> {
    use wl_clipboard_rs::paste::{self, ClipboardType, MimeType, Seat};
    use wl_clipboard_rs::utils::is_primary_selection_supported;

    // Cap the whole helper as well as the selection bytes, including protocol and decoding overhead.
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: limit points to a live rlimit, and both calls affect only this process.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_AS, &mut limit) != 0 {
            return None;
        }
        limit.rlim_cur = limit.rlim_cur.min(HELPER_MEMORY_LIMIT as _);
        if libc::setrlimit(libc::RLIMIT_AS, &limit) != 0 {
            return None;
        }
    }

    if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        // Match arboard 3.7's backend probe, but read the actual offer pipe under our byte cap.
        // Probe success means data-control is usable, even if primary selection is unsupported.
        if is_primary_selection_supported().is_ok() {
            let kind = match selection {
                Selection::Clipboard => ClipboardType::Regular,
                Selection::Primary => ClipboardType::Primary,
            };
            let (pipe, _) = paste::get_contents(kind, Seat::Unspecified, MimeType::Text).ok()?;
            return read_bounded(pipe).ok();
        }
    }
    x11::text(selection)
}

#[cfg(windows)]
fn helper_text(selection: Selection) -> Option<(Vec<u8>, bool)> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::null;
    use windows_sys::Win32::System::{
        JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_PROCESS_MEMORY},
        Threading::GetCurrentProcess,
    };

    if selection != Selection::Clipboard {
        return None;
    }
    // Cap committed memory even if a delayed rendering or clipboard mapping happens in Win32.
    // SAFETY: the unnamed job becomes owned here; `limits` is the structure for this info class.
    let _job = unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return None;
        }
        let job = OwnedHandle::from_raw_handle(job);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY;
        limits.ProcessMemoryLimit = HELPER_MEMORY_LIMIT;
        if SetInformationJobObject(
            job.as_raw_handle(), JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&limits) as u32,
        ) == 0 || AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) == 0 {
            return None;
        }
        job
    };
    windows::text()
}

#[cfg(not(any(target_os = "linux", windows)))]
fn helper_text(_selection: Selection) -> Option<Vec<u8>> {
    // This native host has no supported, capped retrieval backend on other targets.
    None
}

/// Internal process entry point, before booting V8, opening the window, or handling user options.
pub(crate) fn run_helper() {
    let arg = std::env::args_os().nth(1);
    let selection = match arg.as_deref() {
        Some(arg) if arg == READ_CLIPBOARD => Selection::Clipboard,
        Some(arg) if arg == READ_PRIMARY => Selection::Primary,
        _ => return,
    };
    #[cfg(windows)]
    let data = helper_text(selection);
    #[cfg(not(windows))]
    let data = helper_text(selection).map(|bytes| (bytes, false));
    let Some((bytes, replaced)) = data else { std::process::exit(1) };
    let result = {
        let mut stdout = io::stdout().lock();
        stdout.write_all(&bytes).and_then(|()| stdout.flush())
    };
    // Never owned a selection, so no clipboard manager handoff is needed in this process.
    std::process::exit(if result.is_err() { 1 } else if replaced { REPLACED_EXIT } else { 0 });
}

#[cfg(test)]
mod tests {
    use super::*;

    const HELPER_MODE: &str = "EDWIN_CLIPBOARD_TEST_HELPER";

    #[test]
    fn clipboard_helper_process() {
        match std::env::var(HELPER_MODE).as_deref() {
            Ok("healthy") => {
                let mut stdout = io::stdout().lock();
                stdout.write_all("healthy clipboard ✓".as_bytes()).unwrap();
                stdout.flush().unwrap();
                std::process::exit(0);
            }
            Ok("malformed") => {
                let mut stdout = io::stdout().lock();
                stdout.write_all(b"malformed \xff clipboard").unwrap();
                stdout.flush().unwrap();
                std::process::exit(0);
            }
            Ok("oversize") => {
                let mut stdout = io::stdout().lock();
                let chunk = [b'x'; 8192];
                for _ in 0..=MAX_READ_BYTES / chunk.len() {
                    if stdout.write_all(&chunk).is_err() {
                        break; // Rejected by the pipe reader. Remain alive until the supervisor kills us.
                    }
                }
            }
            Ok("stall") => {}
            _ => return, // The test runner also invokes this test in its own process.
        }
        loop {
            thread::park();
        }
    }

    fn spawn_helper(mode: &str) -> Child {
        // Invoke this test binary rather than depending on a shell or a host clipboard.
        let (_, module) = module_path!().split_once("::").unwrap();
        Command::new(std::env::current_exe().unwrap())
            .arg("--exact").arg(format!("{module}::clipboard_helper_process")).arg("--nocapture")
            .env(HELPER_MODE, mode)
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
            .spawn().unwrap()
    }

    fn assert_killed_and_reaped(child: &mut Child) {
        #[cfg(unix)]
        {
            // SAFETY: a null status is allowed; WNOHANG ensures this test cannot block.
            let waited = unsafe { libc::waitpid(child.id() as libc::pid_t, std::ptr::null_mut(), libc::WNOHANG) };
            assert_eq!(waited, -1, "supervisor still owns a live child or zombie");
            assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ECHILD));
        }
        assert!(!child.try_wait().unwrap().unwrap().success());
    }

    fn assert_healthy_paste(closed: &AtomicBool) {
        let mut healthy = spawn_helper("healthy");
        let result = capture_read(&mut healthy, Instant::now() + Duration::from_secs(5), closed).unwrap();
        // libtest writes a header to the child stdout before invoking the helper.
        assert!(result.text.ends_with("healthy clipboard ✓"), "{:?}", result.text);
        assert!(!result.replaced);
    }

    #[test]
    fn malformed_utf8_clipboard_is_pasted_with_replacement() {
        let mut child = spawn_helper("malformed");
        let result = capture_read(&mut child, Instant::now() + Duration::from_secs(5), &AtomicBool::new(false)).unwrap();
        assert!(result.replaced);
        assert!(result.text.ends_with("malformed � clipboard"), "{:?}", result.text);
    }

    #[test]
    fn clipboard_receiver_allows_exact_limit_and_rejects_larger_stream() {
        let exact = read_bounded(io::repeat(b'x').take(MAX_READ_BYTES as u64)).unwrap();
        assert_eq!(exact.len(), MAX_READ_BYTES);
        assert_eq!(read_bounded(io::repeat(b'x')).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn clipboard_oversize_stdout_kills_helper_and_next_paste_succeeds() {
        let closed = AtomicBool::new(false);
        let mut child = spawn_helper("oversize");
        let error = capture_read(&mut child, Instant::now() + Duration::from_secs(5), &closed).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        assert_killed_and_reaped(&mut child);
        assert_healthy_paste(&closed);
    }

    #[test]
    fn clipboard_timeout_reaps_helper_and_next_paste_succeeds() {
        let closed = AtomicBool::new(false);
        let mut child = spawn_helper("stall");
        let error = capture_read(&mut child, Instant::now() + Duration::from_millis(30), &closed).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert_killed_and_reaped(&mut child);
        assert_healthy_paste(&closed);
    }
}
