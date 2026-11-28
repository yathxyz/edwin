//! Local argv programs, supervised off the editor thread. Only our ends of the pipes are
//! nonblocking, so a child (or a descendant that inherits its stdio) cannot stall the supervisor.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::{self, PipeReader, PipeWriter, Read, Write};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const OUTPUT_LIMIT: usize = 4 << 20; // raw bytes per stream, retained from the beginning
const CHUNK: usize = 8192;

pub enum Status {
    Exited(Option<i32>),
    Missing(io::Error),
    Timeout,
    Error(io::Error),
}

pub struct Update {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: Option<Status>,
    pub truncated: bool,
}

#[derive(Default)]
struct Pending {
    output: [Vec<u8>; 2],
    kept: [usize; 2],
    truncated: bool,
    status: Option<Status>,
}

impl Pending {
    fn append(&mut self, stream: usize, bytes: &[u8]) {
        let n = bytes.len().min(OUTPUT_LIMIT - self.kept[stream]);
        self.output[stream].extend_from_slice(&bytes[..n]);
        self.kept[stream] += n;
        self.truncated |= n < bytes.len();
    }
}

struct Run {
    pending: Arc<Mutex<Pending>>,
    started: Instant,
    timeout: Duration,
}

#[derive(Default)]
struct Programs {
    next: u32,
    runs: HashMap<u32, Run>,
}

thread_local! {
    static PROGRAMS: RefCell<Programs> = RefCell::new(Programs::default());
}

pub fn start(
    program: String,
    args: Vec<String>,
    input: Option<String>,
    timeout: Duration,
) -> io::Result<u32> {
    let started = Instant::now();
    let pending = Arc::new(Mutex::new(Pending::default()));
    let worker = Arc::clone(&pending);
    thread::Builder::new()
        .name("edwin-program".into())
        .spawn(move || {
            let status = run(program, args, input, started, timeout, &worker);
            worker.lock().unwrap().status = Some(status);
        })?;
    Ok(PROGRAMS.with(|programs| {
        let mut programs = programs.borrow_mut();
        programs.next = programs.next.wrapping_add(1);
        let id = programs.next;
        programs.runs.insert(id, Run { pending, started, timeout });
        id
    }))
}

/// Leave an unfinished UTF-8 character for the next poll. Invalid UTF-8 (including an incomplete
/// sequence at EOF or the capture limit) is decoded lossily by the bridge.
fn take_output(buf: &mut Vec<u8>, done: bool) -> Vec<u8> {
    if !done {
        let start = buf.len().saturating_sub(3);
        if let Some(i) = buf[start..].iter().rposition(|b| b & 0xc0 != 0x80) {
            let split = start + i;
            if std::str::from_utf8(&buf[split..]).is_err_and(|err| err.error_len().is_none()) {
                if split == 0 {
                    return Vec::new();
                }
                let tail = buf.split_off(split);
                return std::mem::replace(buf, tail);
            }
        }
    }
    std::mem::take(buf)
}

pub fn poll(id: u32) -> Option<Update> {
    PROGRAMS.with(|programs| {
        let mut programs = programs.borrow_mut();
        let run = programs.runs.get(&id)?;
        let mut pending = run.pending.try_lock().ok()?;
        let status = pending.status.take().or_else(|| {
            // The deadline also covers filesystem work in spawn and OS termination/reaping, which
            // may still be finishing on the worker. They never hold the pending-output lock.
            (run.started.elapsed() >= run.timeout).then_some(Status::Timeout)
        });
        let done = status.is_some();
        let stdout = take_output(&mut pending.output[0], done);
        let stderr = take_output(&mut pending.output[1], done);
        let truncated = pending.truncated;
        drop(pending);
        if done {
            programs.runs.remove(&id);
        }
        (done || !stdout.is_empty() || !stderr.is_empty()).then_some(Update {
            stdout,
            stderr,
            status,
            truncated,
        })
    })
}

fn run(
    program: String,
    args: Vec<String>,
    input: Option<String>,
    started: Instant,
    timeout: Duration,
    pending: &Mutex<Pending>,
) -> Status {
    let remaining = || timeout.saturating_sub(started.elapsed());
    let mut input = input.as_deref().unwrap_or("").as_bytes();
    let mut command = match platform::command(&program) {
        Ok(command) => command,
        Err(err) => return Status::Error(err),
    };
    command.args(args);
    let mut pipes = match Pipes::new(&mut command, !input.is_empty()) {
        Ok(pipes) => pipes,
        Err(err) => return Status::Error(err),
    };
    if remaining().is_zero() {
        return Status::Timeout;
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Status::Missing(err),
        Err(err) => return Status::Error(err),
    };
    drop(command); // the command owns the editor's copies of the child's pipe ends
    let mut buf = [0; CHUNK];
    let outcome = pipes.drive(&mut child, &mut input, remaining, pending, &mut buf);
    match outcome {
        Ok(Some(status)) => Status::Exited(status.code()),
        other => {
            drop(pipes.stdin.take());
            let _ = child.kill(); // if it raced with exit, wait still reaps it
            let _ = child.wait();
            let _ = pipes.drain(pending, &mut buf);
            match other {
                Err(err) => Status::Error(err),
                Ok(_) => Status::Timeout,
            }
        }
    }
}

struct Pipes {
    stdin: Option<PipeWriter>,
    output: [Option<PipeReader>; 2],
}

impl Pipes {
    fn new(command: &mut Command, input: bool) -> io::Result<Self> {
        let stdin = if input {
            let (rx, tx) = io::pipe()?;
            platform::prepare_writer(&tx)?;
            command.stdin(Stdio::from(rx));
            Some(tx)
        } else {
            command.stdin(Stdio::null());
            None
        };
        let (stdout, out) = io::pipe()?;
        let (stderr, err) = io::pipe()?;
        platform::prepare_reader(&stdout)?;
        platform::prepare_reader(&stderr)?;
        command.stdout(Stdio::from(out)).stderr(Stdio::from(err));
        Ok(Self { stdin, output: [Some(stdout), Some(stderr)] })
    }

    fn drain(&mut self, pending: &Mutex<Pending>, buf: &mut [u8]) -> io::Result<bool> {
        let mut progress = false;
        for (stream, reader) in self.output.iter_mut().enumerate() {
            let Some(pipe) = reader else { continue };
            match platform::read_available(pipe, buf) {
                Ok(0) => *reader = None,
                Ok(n) => {
                    pending.lock().unwrap().append(stream, &buf[..n]);
                    progress = true;
                }
                Err(e) if e.kind() == io::ErrorKind::BrokenPipe => *reader = None,
                Err(e) if would_wait(&e) => (),
                Err(e) => return Err(e),
            }
        }
        Ok(progress)
    }

    fn drive(
        &mut self,
        child: &mut Child,
        input: &mut &[u8],
        remaining: impl Fn() -> Duration,
        pending: &Mutex<Pending>,
        buf: &mut [u8],
    ) -> io::Result<Option<ExitStatus>> {
        loop {
            if remaining().is_zero() {
                return Ok(None);
            }
            if let Some(status) = child.try_wait()? {
                // Drain queued bytes, never wait for EOF. Bound the final pass in case a
                // descendant is still writing, while letting each pipe empty its kernel buffer.
                for _ in 0..(1 << 20) / CHUNK {
                    if remaining().is_zero() || !self.drain(pending, buf)? {
                        break;
                    }
                }
                return Ok(Some(status));
            }
            let mut progress = self.drain(pending, buf)?;
            if let Some(pipe) = self.stdin.as_mut() {
                match pipe.write(&input[..input.len().min(CHUNK / 2)]) {
                    Ok(n) => {
                        progress |= n != 0;
                        *input = &input[n..];
                        if input.is_empty() {
                            self.stdin = None; // end of input
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::BrokenPipe => self.stdin = None,
                    Err(e) if would_wait(&e) => (),
                    Err(e) => return Err(e),
                }
            }
            if !progress {
                thread::sleep(remaining().min(Duration::from_millis(5)));
            }
        }
    }
}

fn would_wait(err: &io::Error) -> bool {
    matches!(err.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted)
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::os::fd::{AsRawFd, RawFd};
    use std::os::unix::process::CommandExt;

    pub fn command(program: &str) -> io::Result<Command> {
        let mut command = Command::new(program);
        command.process_group(0); // the editor handles terminal signals itself
        Ok(command)
    }

    fn nonblocking(fd: RawFd) -> io::Result<()> {
        // SAFETY: these fcntl operations only read and update the live fd's status flags.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            if flags == -1 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) == -1 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }

    pub fn prepare_writer(pipe: &PipeWriter) -> io::Result<()> {
        nonblocking(pipe.as_raw_fd())
    }

    pub fn prepare_reader(pipe: &PipeReader) -> io::Result<()> {
        nonblocking(pipe.as_raw_fd())
    }

    pub fn read_available(pipe: &mut PipeReader, buf: &mut [u8]) -> io::Result<usize> {
        pipe.read(buf)
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::os::windows::{io::AsRawHandle, process::CommandExt};
    use std::path::Path;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::System::Pipes::{PeekNamedPipe, SetNamedPipeHandleState, PIPE_NOWAIT};
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    pub fn command(program: &str) -> io::Result<Command> {
        // An explicit .exe suffix also constrains Rust's PATH lookup to executables. Rust
        // normally launches .bat/.cmd via cmd.exe (including names Windows strips dots from).
        let invalid = || {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "program must name a Windows .exe, not a batch file or other script",
            )
        };
        let path = Path::new(program);
        let Some(name) = path.file_name() else {
            return Err(invalid());
        };
        if program.ends_with([' ', '.', '/', '\\'])
            || name.eq_ignore_ascii_case(".bat")
            || name.eq_ignore_ascii_case(".cmd")
        {
            return Err(invalid());
        }
        let mut command = match path.extension() {
            Some(ext) if ext.eq_ignore_ascii_case("exe") => Command::new(program),
            None => Command::new(format!("{program}.exe")),
            _ => return Err(invalid()),
        };
        command.creation_flags(CREATE_NO_WINDOW);
        Ok(command)
    }

    pub fn prepare_writer(pipe: &PipeWriter) -> io::Result<()> {
        // SAFETY: the live write handle is ours and the mode is only changed on this end.
        if unsafe { SetNamedPipeHandleState(pipe.as_raw_handle(), &PIPE_NOWAIT, null(), null()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn prepare_reader(_pipe: &PipeReader) -> io::Result<()> {
        Ok(()) // the read handles are probed before any ReadFile
    }

    pub fn read_available(pipe: &mut PipeReader, buf: &mut [u8]) -> io::Result<usize> {
        let mut available = 0;
        // SAFETY: the handle is live and only the available byte count is requested.
        if unsafe {
            PeekNamedPipe(pipe.as_raw_handle(), null_mut(), 0, null_mut(), &mut available, null_mut())
        } == 0 {
            return Err(io::Error::last_os_error());
        }
        if available == 0 {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        // There is no other reader, so these bytes cannot disappear before the read.
        let n = (available as usize).min(buf.len());
        pipe.read(&mut buf[..n])
    }
}
