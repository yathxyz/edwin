//! Local argv programs, supervised off the editor thread. Only our ends of the pipes are
//! nonblocking, so a child (or a descendant that inherits its stdio) cannot stall the supervisor.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io::{self, PipeReader, PipeWriter, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::sys::utf8_prefix_len;

#[path = "remote_ssh.rs"]
mod remote_ssh;

const SSH_OUTPUT_LIMIT: usize = 64 << 20;
const SSH_POLL_LIMIT: usize = 64 << 10;
const SSH_CLOSE_GRACE: Duration = Duration::from_millis(25);
const SSH_ACK_WAIT: Duration = Duration::from_secs(20);
const OUTPUT_LIMIT: usize = 4 << 20; // raw bytes per stream, retained from the beginning
const CHUNK: usize = 8192;
const RUN_LIMIT: usize = 8;

/// The editor validates and encodes one bounded chunk at a time. Sharing the immutable
/// chunks lets a reconnect reuse an upload without flattening or reallocating its bytes.
#[derive(Default)]
pub struct Input {
    chunks: Vec<Vec<u8>>,
    len: usize,
}

impl Input {
    pub fn push(&mut self, bytes: Vec<u8>) {
        if !bytes.is_empty() {
            self.len += bytes.len();
            self.chunks.push(bytes);
        }
    }
}

#[derive(Default)]
struct Upload<'a> {
    chunks: &'a [Vec<u8>],
    pos: usize,
}

impl Upload<'_> {
    fn current(&self) -> &[u8] {
        self.chunks.first().map_or(&[], |chunk| &chunk[self.pos..])
    }

    fn advance(&mut self, n: usize) {
        self.pos += n;
        if self.pos == self.chunks[0].len() {
            self.chunks = &self.chunks[1..];
            self.pos = 0;
        }
    }
}

pub enum Status {
    Exited(Option<i32>),
    Missing(io::Error),
    Timeout,
    Cancelled,
    Error(io::Error),
}

pub struct Update {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: Option<Status>,
    /// Cumulative for this run; stderr overflow does not count.
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub ssh_commit_sent: bool,
}

#[derive(Default)]
struct Pending {
    output: [Vec<u8>; 2],
    read: [usize; 2],
    kept: [usize; 2],
    stdout_truncated: bool,
    stderr_truncated: bool,
    status: Option<Status>,
    ssh: bool,
    save_stdout: bool,
    staged: Option<StagedOutput>,
}

impl Pending {
    fn append(&mut self, stream: usize, bytes: &[u8]) {
        let limit = if self.ssh && stream == 0 { SSH_OUTPUT_LIMIT } else { OUTPUT_LIMIT };
        let n = bytes.len().min(limit - self.kept[stream]);
        let buf = &mut self.output[stream];
        let read = &mut self.read[stream];
        // When a capped SSH poll leaves a backlog, move its unread suffix only if that
        // reclaims substantial space and avoids growing the allocation on this append.
        if *read != 0 && n > buf.capacity() - buf.len() && *read >= buf.len() - *read {
            buf.copy_within(*read.., 0);
            buf.truncate(buf.len() - *read);
            *read = 0;
        }
        buf.extend_from_slice(&bytes[..n]);
        self.kept[stream] += n;
        if n < bytes.len() {
            if stream == 0 { self.stdout_truncated = true; } else { self.stderr_truncated = true; }
        }
    }

    fn take(&mut self, stream: usize, done: bool, raw: bool) -> Vec<u8> {
        let buf = &mut self.output[stream];
        let read = &mut self.read[stream];
        if !self.ssh || (*read == 0 && buf.len() <= SSH_POLL_LIMIT) {
            return take_output(buf, done || raw);
        }
        let end = buf.len().min(*read + SSH_POLL_LIMIT);
        let bytes = &buf[*read..end];
        let n = if raw || (done && end == buf.len()) {
            bytes.len()
        } else {
            utf8_prefix_len(bytes)
        };
        let out = bytes[..n].to_vec();
        *read += n;
        if *read == buf.len() {
            buf.clear();
            *read = 0;
        }
        out
    }
}

/// Write on the process worker. The editor publishes only the completed byte stream, in
/// the same poll that delivers success; a cancellation before then wins.
struct StagedOutput { tmp: PathBuf, dst: PathBuf }

impl StagedOutput {
    fn write(dst: PathBuf, bytes: &[u8]) -> io::Result<Self> {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let mut opts = std::fs::OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let tmp = dst.with_file_name(format!(".edwin-pipe-{}-{id}", std::process::id()));
        if tmp == dst { return Err(io::Error::other("Output path is the staging path")); }
        let mut file = opts.open(&tmp)?;
        let stage = Self { tmp, dst };
        let result = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        result.map(|()| stage)
    }

    #[cfg(unix)]
    fn publish(self) -> io::Result<()> {
        // Unlike rename, a hard link cannot replace an existing destination (even a symlink).
        std::fs::hard_link(&self.tmp, &self.dst)
    }

    #[cfg(windows)]
    fn publish(mut self) -> io::Result<()> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileExW;
        let src: Vec<_> = self.tmp.as_os_str().encode_wide().chain([0]).collect();
        let dst: Vec<_> = self.dst.as_os_str().encode_wide().chain([0]).collect();
        if dst[..dst.len() - 1].contains(&0) { return Err(io::Error::other("Output path contains NUL")); }
        // SAFETY: NUL-terminated paths. No REPLACE_EXISTING or cross-volume copying, including on FAT.
        if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 { return Err(io::Error::last_os_error()); }
        self.tmp.clear(); // the name is no longer ours to remove
        Ok(())
    }
}

impl Drop for StagedOutput {
    fn drop(&mut self) { if !self.tmp.as_os_str().is_empty() { let _ = std::fs::remove_file(&self.tmp); } }
}

#[derive(Default)]
struct Shared {
    pending: Mutex<Pending>,
    cancelled: AtomicBool,
    commit: Mutex<SshCommit>,
}

#[derive(Default)]
struct SshCommit {
    authorized: Option<Instant>,
    sent: bool,
}

#[derive(Clone, Copy)]
enum Stdin {
    CloseAfterInput,
    KeepOpen,
    SshWrite,
}

struct Run {
    shared: Arc<Shared>,
    worker: thread::JoinHandle<()>,
}

#[derive(Default)]
struct Programs {
    next: u32,
    runs: HashMap<u32, Run>,
}

thread_local! {
    static PROGRAMS: RefCell<Programs> = RefCell::new(Programs::default());
}

/// Lives on the V8 thread so every exit from the editor loop and boot code cancels its runs,
/// joins their workers, and closes any persistent SSH sessions.
pub struct CancelOnExit;

impl Drop for CancelOnExit {
    fn drop(&mut self) {
        let runs = PROGRAMS.with(|programs| std::mem::take(&mut programs.borrow_mut().runs));
        for run in runs.values() {
            run.shared.cancelled.store(true, Ordering::Relaxed);
        }
        for (_, run) in runs {
            let _ = run.worker.join();
        }
        remote_ssh::cleanup();
    }
}

pub fn start(
    program: OsString,
    args: Vec<OsString>,
    input: Option<Arc<Input>>,
    timeout: Duration,
    ssh: Option<u32>,
    output_file: Option<PathBuf>,
) -> io::Result<u32> {
    PROGRAMS.with(|programs| {
        let mut programs = programs.borrow_mut();
        if programs.runs.len() >= RUN_LIMIT {
            return Err(io::Error::other(format!(
                "too many outstanding programs (limit {RUN_LIMIT})"
            )));
        }
        let started = Instant::now();
        let shared = Arc::new(Shared {
            pending: Mutex::new(Pending { ssh: ssh.is_some(), save_stdout: output_file.is_some(), ..Pending::default() }),
            ..Shared::default()
        });
        let state = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("edwin-program".into())
            .spawn(move || {
                let mut status = run(program, args, input, started, timeout, &state, ssh);
                if let Some(dst) = output_file {
                    let mut pending = state.pending.lock().unwrap();
                    let stdout = std::mem::take(&mut pending.output[0]);
                    if matches!(status, Status::Exited(Some(0))) {
                        if pending.stdout_truncated || pending.stderr_truncated {
                            status = Status::Error(io::Error::other("Process output exceeds capture limit"));
                        } else if state.cancelled.load(Ordering::Relaxed) {
                            status = Status::Cancelled;
                        } else {
                            drop(pending);
                            match StagedOutput::write(dst, &stdout) {
                                Ok(stage) => state.pending.lock().unwrap().staged = Some(stage),
                                Err(e) => status = Status::Error(e),
                            }
                        }
                    }
                }
                state.pending.lock().unwrap().status = Some(status);
            })?;
        programs.next = programs.next.wrapping_add(1);
        while programs.runs.contains_key(&programs.next) {
            programs.next = programs.next.wrapping_add(1);
        }
        let id = programs.next;
        programs.runs.insert(id, Run { shared, worker });
        Ok(id)
    })
}

/// Request cancellation before commit dispatch; the terminal update arrives after cleanup.
pub fn cancel(id: u32) {
    PROGRAMS.with(|programs| {
        if let Some(run) = programs.borrow().runs.get(&id) {
            let commit = run.shared.commit.lock().unwrap();
            if !commit.sent {
                run.shared.cancelled.store(true, Ordering::Relaxed);
            }
        }
    });
}

/// Permit one SSH publication marker, after the editor has validated readiness.
pub fn authorize_ssh_commit(id: u32) {
    PROGRAMS.with(|programs| {
        if let Some(run) = programs.borrow().runs.get(&id) {
            run.shared.commit.lock().unwrap().authorized.get_or_insert_with(Instant::now);
        }
    });
}

fn take_output(buf: &mut Vec<u8>, done: bool) -> Vec<u8> {
    if !done {
        let split = utf8_prefix_len(buf);
        if split == 0 {
            return Vec::new();
        }
        if split < buf.len() {
            let tail = buf.split_off(split);
            return std::mem::replace(buf, tail);
        }
    }
    std::mem::take(buf)
}

pub fn poll(id: u32, raw_stdout: bool) -> Option<Update> {
    PROGRAMS.with(|programs| {
        let mut programs = programs.borrow_mut();
        let run = programs.runs.get(&id)?;
        let mut pending = run.shared.pending.try_lock().ok()?;
        let finished = pending.status.is_some();
        let stdout = if pending.save_stdout { Vec::new() } else { pending.take(0, finished, raw_stdout) };
        let stderr = pending.take(1, finished, false);
        // Deliver even the last stderr callback before publication: it may cancel the future.
        let status = if finished && pending.output.iter().all(Vec::is_empty) && (pending.staged.is_none() || stderr.is_empty()) {
            let status = pending.status.take();
            if let Some(stage) = pending.staged.take() {
                if run.shared.cancelled.load(Ordering::Relaxed) { Some(Status::Cancelled) }
                else { stage.publish().err().map(Status::Error).or(status) }
            } else { status }
        } else {
            None
        };
        let done = status.is_some();
        let stdout_truncated = pending.stdout_truncated;
        let stderr_truncated = pending.stderr_truncated;
        drop(pending);
        let ssh_commit_sent = done && run.shared.commit.lock().unwrap().sent;
        if done {
            let _ = programs.runs.remove(&id).unwrap().worker.join();
        }
        if !done && stdout.is_empty() && stderr.is_empty() {
            return None;
        }
        Some(Update {
            stdout,
            stderr,
            status,
            stdout_truncated,
            stderr_truncated,
            ssh_commit_sent,
        })
    })
}

fn run(
    program: OsString,
    mut args: Vec<OsString>,
    input: Option<Arc<Input>>,
    started: Instant,
    timeout: Duration,
    state: &Shared,
    ssh: Option<u32>,
) -> Status {
    let remaining = || {
        if state.cancelled.load(Ordering::Relaxed) {
            return Err(Status::Cancelled);
        }
        let time = timeout.saturating_sub(started.elapsed());
        if time.is_zero() {
            Err(Status::Timeout)
        } else {
            Ok(time)
        }
    };
    let len = input.as_ref().map_or(0, |input| input.len);
    let input = Upload { chunks: input.as_ref().map_or(&[], |input| input.chunks.as_slice()), pos: 0 };
    if let Some(generation) = ssh {
        let stdin = match args.get(2).map(OsString::as_os_str) {
            Some(mode) if mode == "keep-stdin" => Stdin::KeepOpen,
            Some(mode) if mode == "ssh-write" => Stdin::SshWrite,
            _ => Stdin::CloseAfterInput,
        };
        if !matches!(stdin, Stdin::CloseAfterInput) { args.remove(2); }
        let [port, script]: [OsString; 2] = match args.try_into() {
            Ok(args) => args,
            Err(_) => return Status::Error(io::Error::new(
                io::ErrorKind::InvalidInput, "SSH requires port and command arguments",
            )),
        };
        let (Some(program), Ok(port), Ok(script)) = (program.to_str(), port.into_string(), script.into_string()) else {
            return Status::Error(io::Error::new(
                io::ErrorKind::InvalidInput, "SSH host, port and command must be valid Unicode",
            ));
        };
        let status = match remaining() {
            Ok(_) => run_command(
                remote_ssh::command(program, &port, script, len, generation),
                input, stdin, &remaining, state,
            ),
            Err(status) => status,
        };
        if matches!(status, Status::Exited(Some(255)) | Status::Timeout) {
            // The JS connection queue discards this generation even without a follow-up request.
            remote_ssh::retire(program, &port, generation);
        }
        status
    } else if let Err(status) = remaining() {
        status
    } else {
        let command = platform::command(&program).map(|mut command| {
            command.args(args);
            command
        });
        run_command(command, input, Stdin::CloseAfterInput, &remaining, state)
    }
}

fn run_command(
    command: io::Result<Command>,
    mut input: Upload<'_>,
    stdin: Stdin,
    remaining: &impl Fn() -> Result<Duration, Status>,
    state: &Shared,
) -> Status {
    let spawn_error = |err: io::Error| {
        if err.kind() == io::ErrorKind::NotFound {
            Status::Missing(err)
        } else {
            Status::Error(err)
        }
    };
    let spawn = || {
        remaining()?;
        let mut command = command.map_err(spawn_error)?;
        let pipe_stdin = !input.chunks.is_empty() || !matches!(stdin, Stdin::CloseAfterInput);
        let pipes = Pipes::new(&mut command, pipe_stdin, false).map_err(Status::Error)?;
        remaining()?;
        let (child, group) = platform::spawn(&mut command).map_err(spawn_error)?;
        // `command` drops here, including its copies of the child's pipe ends.
        Ok((child, group, pipes))
    };
    let (mut child, group, mut pipes) = match spawn() {
        Ok(process) => process,
        Err(status) => return remaining().err().unwrap_or(status),
    };
    let mut buf = [0; CHUNK];
    let outcome = pipes.drive(&mut child, &mut input, stdin, remaining, state, &mut buf);
    drop(pipes.stdin.take());
    let status = match outcome {
        Ok(status) => Status::Exited(status.code()),
        Err(status) => {
            // Give a supervised remote search a chance to see channel EOF before
            // force-killing the transport. This wait is on the program worker only.
            let closed = if matches!(stdin, Stdin::KeepOpen) {
                let until = Instant::now() + SSH_CLOSE_GRACE;
                loop {
                    if matches!(child.try_wait(), Ok(Some(_))) { break true; }
                    let left = until.saturating_duration_since(Instant::now());
                    if left.is_zero() { break false; }
                    thread::sleep(left.min(Duration::from_millis(5)));
                }
            } else {
                false
            };
            if !closed {
                platform::terminate(&mut child, &group);
            }
            match child.wait() {
                Ok(_) => status,
                Err(err) => Status::Error(err),
            }
        }
    };
    // Drain queued bytes, never wait for EOF. Bound the final pass in case a
    // descendant is still writing, while letting each pipe empty its kernel buffer.
    for _ in 0..(1 << 20) / CHUNK {
        match pipes.drain(&state.pending, &mut buf) {
            Ok(true) => (),
            Err(err) if matches!(status, Status::Exited(_)) => return Status::Error(err),
            _ => break,
        }
    }
    status
}

/// Blocking pipes for the child, nonblocking ends for Edwin. The interactive
/// supervisor polls the same Unix pipe setup as the one-shot worker.
pub(crate) struct Pipes {
    pub stdin: Option<PipeWriter>,
    pub output: [Option<PipeReader>; 2],
}

impl Pipes {
    pub(crate) fn new(command: &mut Command, pipe_stdin: bool, merge: bool) -> io::Result<Self> {
        let stdin = if pipe_stdin {
            let (rx, tx) = io::pipe()?;
            platform::prepare_writer(&tx)?;
            command.stdin(Stdio::from(rx));
            Some(tx)
        } else {
            command.stdin(Stdio::null());
            None
        };
        let (stdout, out) = io::pipe()?;
        let stderr = if merge {
            command.stderr(Stdio::from(out.try_clone()?));
            None
        } else {
            let (stderr, err) = io::pipe()?;
            platform::prepare_reader(&stderr)?;
            command.stderr(Stdio::from(err));
            Some(stderr)
        };
        platform::prepare_reader(&stdout)?;
        command.stdout(Stdio::from(out));
        Ok(Self { stdin, output: [Some(stdout), stderr] })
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
        input: &mut Upload<'_>,
        stdin: Stdin,
        remaining: impl Fn() -> Result<Duration, Status>,
        state: &Shared,
        buf: &mut [u8],
    ) -> Result<ExitStatus, Status> {
        let mut ack_deadline: Option<Instant> = None;
        loop {
            let mut time = remaining()?;
            if let Some(deadline) = ack_deadline {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(Status::Timeout);
                }
                time = time.min(left);
            }
            if let Some(status) = child.try_wait().map_err(Status::Error)? {
                return Ok(status);
            }
            let mut progress = self.drain(&state.pending, buf).map_err(Status::Error)?;
            if let Some(pipe) = self.stdin.as_mut() {
                if !input.chunks.is_empty() {
                    let bytes = input.current();
                    match pipe.write(&bytes[..bytes.len().min(CHUNK / 2)]) {
                        Ok(n) => {
                            progress |= n != 0;
                            input.advance(n);
                            if input.chunks.is_empty() && matches!(stdin, Stdin::CloseAfterInput) {
                                self.stdin = None;
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => self.stdin = None,
                        Err(e) if would_wait(&e) => (),
                        Err(e) => return Err(Status::Error(e)),
                    }
                } else if matches!(stdin, Stdin::SshWrite) {
                    // Order cancellation and the single nonblocking write under the same lock.
                    // Once accepted by the SSH child's pipe, the byte may reach the remote helper
                    // even if the channel later fails. Keep waiting for its acknowledgement.
                    let mut commit = state.commit.lock().unwrap();
                    if let Some(authorized) = commit.authorized {
                        let deadline = authorized + SSH_ACK_WAIT;
                        if Instant::now() >= deadline {
                            return Err(Status::Timeout);
                        }
                        remaining()?;
                        match pipe.write(b"!") {
                            Ok(1) => {
                                commit.sent = true;
                                ack_deadline = Some(deadline);
                                self.stdin = None;
                                progress = true;
                            }
                            Ok(_) => (),
                            Err(e) if e.kind() == io::ErrorKind::BrokenPipe => self.stdin = None,
                            Err(e) if would_wait(&e) => (),
                            Err(e) => return Err(Status::Error(e)),
                        }
                    }
                }
            }
            if !progress {
                thread::sleep(time.min(Duration::from_millis(5)));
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

    pub fn command(program: &OsStr) -> io::Result<Command> {
        let mut command = Command::new(program);
        command.process_group(0); // the editor handles terminal signals itself
        Ok(command)
    }

    pub fn ssh_command(program: &str) -> io::Result<Command> {
        let mut command = Command::new(program);
        // Unlike process_group(0), setsid also detaches the controlling tty, including for
        // OpenSSH's ProxyJump subprocess. The new session still has a killable process group.
        // SAFETY: setsid is async-signal-safe and does not touch Rust process state.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        Ok(command)
    }

    pub fn spawn(command: &mut Command) -> io::Result<(Child, ())> {
        Ok((command.spawn()?, ()))
    }

    pub fn terminate(child: &mut Child, _: &()) {
        if !crate::sys::signal_process_group(child.id(), libc::SIGKILL) {
            let _ = child.kill();
        }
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
    use std::ffi::OsString;
    use std::os::windows::io::{AsRawHandle, OwnedHandle};
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::System::JobObjects::TerminateJobObject;
    use windows_sys::Win32::System::Pipes::{PeekNamedPipe, SetNamedPipeHandleState, PIPE_NOWAIT};

    pub fn command(program: &OsStr) -> io::Result<Command> {
        Ok(Command::new(resolve(program, || std::env::var_os("PATH"))?))
    }

    // spawn_in_job also launches this command with CREATE_NO_WINDOW.
    pub fn ssh_command(program: &str) -> io::Result<Command> {
        command(OsStr::new(program))
    }

    fn resolve(program: &OsStr, search: impl FnOnce() -> Option<OsString>) -> io::Result<PathBuf> {
        // Rust normally launches .bat/.cmd via cmd.exe. Always use an absolute
        // .exe path, so CreateProcess cannot look in implicit search locations.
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
        if program.as_encoded_bytes().last().is_some_and(|&b| matches!(b, b' ' | b'.' | b'/' | b'\\'))
            || name.eq_ignore_ascii_case(".bat")
            || name.eq_ignore_ascii_case(".cmd")
        {
            return Err(invalid());
        }
        let suffixed;
        let executable = match path.extension() {
            Some(ext) if ext.eq_ignore_ascii_case("exe") => path,
            None if name.eq_ignore_ascii_case(".exe") => path,
            None => {
                suffixed = {
                    let mut name = program.to_owned();
                    name.push(".exe");
                    name
                };
                Path::new(&suffixed)
            }
            _ => return Err(invalid()),
        };
        if path.parent() != Some(Path::new("")) {
            return std::path::absolute(executable);
        }
        let search = search();
        search
            .as_deref()
            .into_iter()
            .flat_map(std::env::split_paths)
            .filter(|dir| !dir.as_os_str().is_empty())
            .filter_map(|dir| std::path::absolute(dir.join(executable)).ok())
            .find(|candidate| candidate.is_file())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, format!("{} not found in PATH", program.to_string_lossy()))
            })
    }

    pub fn spawn(command: &mut Command) -> io::Result<(Child, OwnedHandle)> {
        // No kill-on-close: normal exit can leave browser/helpers running.
        // On forced exit we explicitly terminate this job before waiting.
        crate::sys::spawn_in_job(command, false)
    }

    pub fn terminate(child: &mut Child, job: &OwnedHandle) {
        // SAFETY: the unnamed job handle is owned by this worker.
        if unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
            let _ = child.kill();
        }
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

    #[test]
    fn bare_names_use_only_directories_in_path() {
        let exe = std::env::current_exe().unwrap();
        let name = exe.file_name().unwrap();
        let stem = exe.file_stem().unwrap();
        for search in [None, Some(OsString::from(";;"))] {
            assert_eq!(
                resolve(name, || search).unwrap_err().kind(),
                io::ErrorKind::NotFound
            );
        }

        let search = || Some(std::env::join_paths([exe.parent().unwrap()]).unwrap());
        let absolute = std::path::absolute(&exe).unwrap();
        assert_eq!(resolve(name, search).unwrap(), absolute);
        assert_eq!(resolve(stem, search).unwrap(), absolute);

        let explicit = Path::new(".").join(name);
        assert_eq!(
            resolve(explicit.as_os_str(), || None).unwrap(),
            std::path::absolute(&explicit).unwrap()
        );
        assert_eq!(
            resolve(OsStr::new("script.cmd"), search).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn raw_file_publishes_only_at_successful_poll_and_never_replaces() {
        let dir = std::env::temp_dir().join(format!("edwin-pipe-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let dst = dir.join("attachment");
        let launch = |bytes: &[u8]| {
            let mut input = Input::default();
            input.push(bytes.to_vec());
            let id = start("cat".into(), vec![], Some(Arc::new(input)),
                Duration::from_secs(3), None, Some(dst.clone())).unwrap();
            let end = Instant::now() + Duration::from_secs(5);
            while !PROGRAMS.with_borrow(|p| p.runs[&id].worker.is_finished()) {
                assert!(Instant::now() < end, "program worker did not finish");
                thread::sleep(Duration::from_millis(1));
            }
            id
        };
        let raw = b"\xff\0\r\n";
        let id = launch(raw);
        assert!(!dst.exists());
        cancel(id);
        assert!(matches!(poll(id, false).unwrap().status, Some(Status::Cancelled)));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        let update = poll(launch(raw), false).unwrap();
        assert!(matches!(update.status, Some(Status::Exited(Some(0)))));
        assert!(update.stdout.is_empty());
        assert!(matches!(poll(launch(b"replacement"), false).unwrap().status, Some(Status::Error(_))));
        assert_eq!(std::fs::read(&dst).unwrap(), raw);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_file(dst).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn output_retains_each_partial_four_byte_character() {
        let owl = "🦉".as_bytes();
        for split in 1..owl.len() {
            let mut buf = b"text".to_vec();
            buf.extend_from_slice(&owl[..split]);
            assert_eq!(take_output(&mut buf, false).as_slice(), b"text");
            assert!(take_output(&mut buf, false).is_empty());
            assert_eq!(buf.as_slice(), &owl[..split]);
            buf.extend_from_slice(&owl[split..]);
            assert_eq!(take_output(&mut buf, false).as_slice(), owl);
        }
        let mut buf = owl[..3].to_vec();
        assert!(std::str::from_utf8(&take_output(&mut buf, true)).is_err());
    }

    #[test]
    fn stderr_overflow_does_not_mark_stdout_truncated() {
        let mut pending = Pending {
            kept: [OUTPUT_LIMIT; 2],
            ..Pending::default()
        };
        pending.append(1, b"stderr overflow");
        assert!(!pending.stdout_truncated);
        assert!(pending.stderr_truncated);
        pending.append(0, b"stdout overflow");
        assert!(pending.stdout_truncated);
    }

    #[test]
    fn ssh_polls_split_both_streams_without_splitting_utf8_or_losing_terminal_data() {
        let owl = "🦉".as_bytes();
        let mut stdout = vec![b'a'; SSH_POLL_LIMIT - 2];
        stdout.extend_from_slice(owl);
        stdout.resize(2 * SSH_POLL_LIMIT + 2, b'b');
        let mut stderr = vec![b'c'; 2 * SSH_POLL_LIMIT + 2];
        stderr.extend_from_slice(&owl[..2]); // malformed EOF must still be reported
        let mut pending = Pending { ssh: true, ..Pending::default() };
        pending.append(0, &stdout);
        pending.append(1, &stderr);
        pending.status = Some(Status::Exited(Some(0)));
        PROGRAMS.with(|programs| {
            programs.borrow_mut().runs.insert(1, Run {
                shared: Arc::new(Shared {
                    pending: Mutex::new(pending),
                    ..Shared::default()
                }),
                worker: thread::spawn(|| ()),
            });
        });

        let mut collected = [Vec::new(), Vec::new()];
        for i in 0..3 {
            let update = poll(1, false).unwrap();
            assert!(update.stdout.len() <= SSH_POLL_LIMIT);
            assert!(update.stderr.len() <= SSH_POLL_LIMIT);
            assert!(std::str::from_utf8(&update.stdout).is_ok());
            if i < 2 {
                assert!(update.status.is_none());
                assert!(std::str::from_utf8(&update.stderr).is_ok());
            } else {
                assert!(matches!(update.status, Some(Status::Exited(Some(0)))));
                assert!(std::str::from_utf8(&update.stderr).is_err());
            }
            collected[0].extend(update.stdout);
            collected[1].extend(update.stderr);
        }
        assert_eq!(collected, [stdout, stderr]);
        assert!(poll(1, false).is_none());
    }

    #[test]
    fn raw_ssh_stdout_polls_an_exact_byte_prefix_without_waiting_for_utf8() {
        let mut pending = Pending { ssh: true, ..Pending::default() };
        pending.append(0, &[0xf0, 0x9f]);
        assert_eq!(pending.take(0, false, true), [0xf0, 0x9f]);
        let mut bytes = vec![0xff; SSH_POLL_LIMIT - 1];
        bytes.extend_from_slice(&[0xc3, 0xa9, 0, 0x80]);
        pending.append(0, &bytes);
        assert_eq!(pending.take(0, false, true), &bytes[..SSH_POLL_LIMIT]);
        assert_eq!(pending.take(0, true, true), &bytes[SSH_POLL_LIMIT..]);
    }

    #[test]
    fn local_program_polls_keep_the_uncapped_output() {
        let mut pending = Pending::default();
        pending.append(0, &vec![b'a'; 2 * SSH_POLL_LIMIT]);
        assert_eq!(pending.take(0, true, false).len(), 2 * SSH_POLL_LIMIT);
    }

    #[cfg(unix)]
    #[test]
    fn query_stdin_probe() {
        use std::os::fd::AsRawFd;
        use std::os::unix::net::UnixStream;

        let Some(gate) = std::env::var_os("EDWIN_TEST_PROGRAM_STDIN_GATE") else { return };
        let mut gate = UnixStream::connect(gate).unwrap();
        println!("probe-ready");
        gate.read_exact(&mut [0]).unwrap();
        let stdin = io::stdin();
        let mut p = libc::pollfd { fd: stdin.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: poll reads and updates one live stdin descriptor.
        let n = unsafe { libc::poll(&mut p, 1, 0) };
        assert!(n >= 0);
        println!("{}", if n == 0 { "probe-open" } else { "probe-eof" });
        assert_eq!(stdin.read_line(&mut String::new()).unwrap(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn query_stdin_stays_open_until_cancellation() {
        use std::os::unix::net::UnixListener;

        let gate = std::env::temp_dir().join(format!("edwin-stdin-{}", std::process::id()));
        let _ = std::fs::remove_file(&gate);
        let listener = UnixListener::bind(&gate).unwrap();
        let probe = format!("{}::query_stdin_probe", module_path!().split_once("::").unwrap().1);
        for keep_stdin in [false, true] {
            let mut state = Shared::default();
            let released = std::cell::Cell::new(false);
            let deadline = Instant::now() + Duration::from_secs(10);
            let remaining = || {
                let output = &state.pending.lock().unwrap().output[0];
                let has = |mark: &[u8]| output.windows(mark.len()).any(|w| w == mark);
                if !released.get() && has(b"probe-ready\n") {
                    listener.accept().unwrap().0.write_all(b"!").unwrap();
                    released.set(true);
                }
                if keep_stdin && has(b"probe-open\n") {
                    return Err(Status::Cancelled);
                }
                deadline.checked_duration_since(Instant::now()).ok_or(Status::Timeout)
            };
            let command = platform::ssh_command(std::env::current_exe().unwrap().to_str().unwrap())
                .map(|mut command| {
                    command.args(["--exact", &probe, "--nocapture"])
                        .env("EDWIN_TEST_PROGRAM_STDIN_GATE", &gate);
                    command
                });
            let mode = if keep_stdin { Stdin::KeepOpen } else { Stdin::CloseAfterInput };
            let status = run_command(command, Upload::default(), mode, &remaining, &state);
            let stdout = &state.pending.get_mut().unwrap().output[0];
            let stdout = String::from_utf8_lossy(stdout);
            if keep_stdin {
                assert!(matches!(status, Status::Cancelled), "stdin did not stay open: {stdout:?}");
                assert!(stdout.lines().any(|line| line == "probe-open"), "{stdout:?}");
            } else {
                assert!(matches!(status, Status::Exited(Some(0))), "stdin did not reach EOF: {stdout:?}");
                assert!(stdout.lines().any(|line| line == "probe-eof"), "{stdout:?}");
            }
        }
        std::fs::remove_file(gate).unwrap();
    }
}
