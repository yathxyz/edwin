//! Child processes, for the frame's TypeScript (and through it compile, grep, shell commands, git, jj, formatters
//! and language servers): one implementation for every area.
//!
//! A child is an argv run as it is, never through a shell. Its standard IO uses pipes (output and error
//! one pipe when merged) or a PTY. sys::wait polls them with everything else so a child never blocks the loop:
//! what it writes reaches JS as text as it comes, what JS writes is queued and sent as the descriptor takes it.
//! SIGCHLD wakes the loop. Each leader's PID stays unreaped until after the final group signal.
//! Exit follows a bounded output drain (complete only on EOF). For wait_group, exit also reports
//! whether the group's quiescence was verified. MAX_CHILDREN includes these finishing groups.
//!
//! The child starts in a session of its own (setsid), with no controlling terminal unless given a PTY.
//! A pipe child asking for /dev/tty fails instead of fighting Edwin's terminal. A signal sent to the child's
//! process group reaches descendants in that group too; the child inherits no descriptor but its three.

#[path = "compile_gate.rs"]
pub(crate) mod compile_gate;

use crate::program::Pipes;
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, VecDeque};
#[cfg(target_os = "linux")]
use std::ffi::CString;
use std::ffi::{OsStr, OsString};
use std::io::{self, PipeReader, PipeWriter, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child as StdChild, Command, Stdio};
use std::time::{Duration, Instant};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};

/// Children running at once (counted until reaped): a spawn past it is refused.
pub const MAX_CHILDREN: usize = 64;
/// Bytes queued for a child's standard input that it has not taken yet: a write past it is refused.
const STDIN_MAX: usize = 64 << 20;
/// From TERM at a timeout or shutdown to KILL.
const GRACE: Duration = Duration::from_millis(500);
/// One read of a pipe; a busy child is read one chunk per turn of the loop, so it never starves the rest.
const CHUNK: usize = 65536;
/// Time for pipes to reach EOF after the leader exits, and a final bounded nonblocking drain.
const DRAIN_GRACE: Duration = Duration::from_millis(100);
const DRAIN_READS: usize = 32;
/// At most one CHUNK of stdin and this many writes per service turn, even with a very fast reader.
const WRITE_CALLS: usize = 16;
/// The default canonical terminal's EOF key (Ctrl-D).
const PTY_EOF: &[u8] = b"\x04";

/// What to run and how.
#[derive(Default)]
pub struct Spec {
    pub argv: Vec<OsString>,
    pub cwd: Option<OsString>,
    pub cwd_handle: Option<u32>,
    /// Delay this checked compile until its supervisor writes the approval and closes input.
    pub start_gate: bool,
    /// Both are required for a reviewed launch; argv[0] and cwd are the paths to open and check.
    #[cfg(target_os = "linux")]
    pub pin: Option<PathStamps>,
    /// Changes to the inherited environment: a value set, None removed.
    pub env: Vec<(OsString, Option<OsString>)>,
    /// Apply env to an initially empty environment instead of inheriting the editor's environment.
    pub clear_env: bool,
    /// Ended (TERM, then KILL after GRACE) when it runs longer.
    pub timeout: Option<Duration>,
    /// Output and error together, in bytes: past it the child is killed and the rest is not read.
    pub max_bytes: Option<usize>,
    /// Bytes that are not UTF-8 become U+FFFD (git's output: file names and contents in any encoding). Without
    /// it, such output ends the child with an error, so nothing is ever written back changed.
    pub lossy: bool,
    /// Preserve standard output bytes as code units for file content; error output still decodes as text.
    pub raw_stdout: bool,
    /// Standard error into the output pipe, interleaved as written (compile).
    pub merge: bool,
    /// Attach all three standard streams to a new controlling terminal with [columns, rows].
    pub pty: Option<[u16; 2]>,
    /// Withhold exit until even redirected members have finished releasing their resources.
    pub wait_group: bool,
}

#[cfg(target_os = "linux")]
pub struct PathStamps {
    pub executable: String,
    pub cwd: String,
}

/// How a child ended.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Exit {
    /// Its exit status, or None when a signal ended it.
    pub code: Option<i32>,
    pub signal: Option<String>,
    pub signal_number: Option<libc::c_int>,
    pub timed_out: bool,
    pub truncated: bool,
    /// The actual end of stdout was read, rather than dropping the pipe or encountering an error.
    pub stdout_complete: bool,
    pub group_complete: Option<bool>,
    /// Why Edwin stopped it or stopped reading it (output that is not UTF-8).
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Prepared(u32, bool),
    Out(u32, String),
    Err(u32, String),
    Exit(u32, Exit),
}

/// Which of a child's pipes a polled descriptor is.
#[derive(Clone, Copy, PartialEq)]
pub enum Pipe {
    In,
    Out,
    Err,
    Offer,
    Group,
}

#[derive(Default)]
struct Stream {
    file: Option<PipeReader>,
    eof: bool,
    /// An unfinished UTF-8 sequence, kept for the next read.
    carry: Vec<u8>,
}

struct Proc {
    child: StdChild,
    argv: Vec<OsString>,
    stdin: Option<PipeWriter>,
    inq: VecDeque<u8>,
    offer: Option<compile_gate::Offer>,
    gate_approved: Option<bool>,
    /// Close standard input once the queue is written (sending Ctrl-D for a PTY).
    close_stdin: bool,
    pty: bool,
    out: Stream,
    err: Stream,
    bytes: usize,
    max_bytes: Option<usize>,
    lossy: bool,
    raw_stdout: bool,
    /// The timeout; after it has sent TERM, when KILL follows.
    deadline: Option<Instant>,
    /// Present after observing the leader exit with WNOWAIT; the PID is still owned.
    drain_deadline: Option<Instant>,
    wait_group: bool,
    group_check: Option<GroupCheck>,
    terminating: bool,
    timed_out: bool,
    truncated: bool,
    error: Option<String>,
}

#[derive(Default)]
struct State {
    procs: BTreeMap<u32, Proc>,
    next: u32,
    cwds: BTreeMap<u32, CheckedCwd>,
    next_cwd: u32,
}

thread_local! {
    static ST: RefCell<State> = RefCell::new(State::default());
}

fn os_msg(e: &std::io::Error) -> String {
    let m = e.to_string();
    m.split(" (os error").next().unwrap_or(&m).to_string()
}

struct CheckedCwd {
    file: std::fs::File,
    spelling: PathBuf,
    canonical: PathBuf,
}

impl CheckedCwd {
    fn validate(&self) -> io::Result<()> {
        // Get the physical location from the open object, not by resolving the spelling
        // again (it may be an alias into a daemon-served directory).
        #[cfg(target_os = "linux")]
        let location = std::fs::read_link(format!("/proc/self/fd/{}", self.file.as_raw_fd()))?;
        #[cfg(target_os = "macos")]
        let location = {
            let mut buf = [0u8; libc::MAXPATHLEN as usize];
            // SAFETY: F_GETPATH writes a NUL-terminated path into the MAXPATHLEN buffer.
            if unsafe { libc::fcntl(self.file.as_raw_fd(), libc::F_GETPATH, buf.as_mut_ptr()) } < 0 {
                return Err(io::Error::last_os_error());
            }
            let path = std::ffi::CStr::from_bytes_until_nul(&buf).map_err(io::Error::other)?;
            PathBuf::from(OsStr::from_bytes(path.to_bytes()))
        };
        let actual = self.file.metadata()?;
        let named = std::fs::metadata(&self.spelling)?;
        if location != self.canonical || (actual.dev(), actual.ino()) != (named.dev(), named.ino()) {
            return Err(io::Error::other("compile directory changed"));
        }
        Ok(())
    }
}

pub fn open_cwd(path: &Path, canonical: &Path) -> io::Result<u32> {
    if !path.is_absolute() || !canonical.is_absolute() {
        return Err(io::Error::other("expected an absolute compile directory"));
    }
    ST.with_borrow_mut(|st| {
        // There are at most 128 view cursors, including those being admitted.
        if st.cwds.len() >= 128 { return Err(io::Error::other("too many pinned directories")) }
        #[cfg(target_os = "linux")]
        let search = libc::O_PATH;
        #[cfg(target_os = "macos")]
        let search = libc::O_SEARCH;
        let file = std::fs::OpenOptions::new().read(true)
            .custom_flags(search | libc::O_DIRECTORY | libc::O_CLOEXEC).open(path)?;
        let pin = CheckedCwd { file, spelling: path.to_owned(), canonical: canonical.to_owned() };
        pin.validate()?;
        let id = st.next_cwd.checked_add(1).ok_or_else(|| io::Error::other("directory handles exhausted"))?;
        st.next_cwd = id;
        st.cwds.insert(id, pin);
        Ok(id)
    })
}

pub fn cwd_valid(id: u32) -> bool {
    ST.with_borrow(|st| st.cwds.get(&id).is_some_and(|pin| pin.validate().is_ok()))
}

/// Compare file-listing receipts against the issued worktree's open root, not its pathname.
pub fn cwd_revision(id: u32) -> Option<String> {
    ST.with_borrow(|st| Some(crate::sys::dired_stamp(&st.cwds.get(&id)?.file.metadata().ok()?)))
}

pub fn close_cwd(id: u32) {
    ST.with_borrow_mut(|st| { st.cwds.remove(&id); });
}

fn configure_cwd(cmd: &mut Command, id: u32) -> io::Result<()> {
    let fd = ST.with_borrow(|st| -> io::Result<_> {
        let pin = st.cwds.get(&id).ok_or_else(|| io::Error::other("closed compile directory"))?;
        pin.validate()?;
        // Keep above stdio even when the editor started with a closed standard descriptor.
        Ok(rustix::io::fcntl_dupfd_cloexec(&pin.file, 3)?)
    })?;
    // SAFETY: the descriptor stays live across fork; fchdir is async-signal-safe.
    unsafe { cmd.pre_exec(move || {
        if libc::fchdir(fd.as_raw_fd()) < 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }); }
    Ok(())
}

fn environment(spec: &Spec) -> BTreeMap<Cow<'_, OsStr>, Cow<'_, OsStr>> {
    let mut env = BTreeMap::new();
    if !spec.clear_env {
        env.extend(std::env::vars_os().map(|(k, v)| (Cow::Owned(k), Cow::Owned(v))));
    }
    for (k, v) in &spec.env {
        if let Some(v) = v {
            env.insert(Cow::Borrowed(k.as_os_str()), Cow::Borrowed(v.as_os_str()));
        } else {
            env.remove(k.as_os_str());
        }
    }
    env
}

#[cfg(target_os = "linux")]
struct PinnedPaths {
    executable: std::fs::File,
    cwd: std::fs::File,
}

#[cfg(target_os = "linux")]
impl PinnedPaths {
    fn open(program: &OsStr, cwd: Option<&OsStr>, stamps: &PathStamps) -> Result<Self, String> {
        let cwd = cwd.ok_or("a reviewed process requires a working directory")?;
        let open = |path: &OsStr, stamp: &str, directory| {
            crate::sys::open_process_path(Path::new(path), stamp, directory)
                .map_err(|e| format!("cannot pin {}: {}", path.to_string_lossy(), os_msg(&e)))
        };
        Ok(Self {
            executable: open(program, &stamps.executable, false)?,
            cwd: open(cwd, &stamps.cwd, true)?,
        })
    }

    fn configure(self, cmd: &mut Command, spec: &Spec) -> io::Result<()> {
        let argv = ExecStrings::new(
            spec.argv.iter().map(|a| CString::new(a.as_bytes())).collect::<Result<_, _>>()?,
        );
        // Command's pre-exec hooks run before it installs the requested environment.
        let envp = ExecStrings::new(
            environment(spec).into_iter().map(|(k, v)| {
                let mut kv = Vec::with_capacity(k.len() + v.len() + 2);
                kv.extend_from_slice(k.as_bytes());
                kv.push(b'=');
                kv.extend_from_slice(v.as_bytes());
                CString::new(kv)
            }).collect::<Result<_, _>>()?,
        );
        // SAFETY: no allocations after fork. The files and C strings stay live in the hook;
        // both pinned descriptors are CLOEXEC, as are all the non-stdio descriptors marked in
        // the session hook. Always return an error if exec fails; never fall back to a pathname.
        unsafe {
            cmd.pre_exec(move || {
                if libc::fchdir(self.cwd.as_raw_fd()) < 0 {
                    return Err(io::Error::last_os_error());
                }
                libc::syscall(
                    libc::SYS_execveat, self.executable.as_raw_fd(), c"".as_ptr(),
                    argv.as_ptr(), envp.as_ptr(), libc::AT_EMPTY_PATH,
                );
                // Linux refuses shebang scripts at a CLOEXEC fd, since their interpreter would
                // need the descriptor after exec. Do not clear CLOEXEC to make them run.
                Err(io::Error::last_os_error())
            });
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
struct ExecStrings {
    _strings: Vec<CString>,
    pointers: Vec<*const libc::c_char>,
}

#[cfg(target_os = "linux")]
impl ExecStrings {
    fn new(strings: Vec<CString>) -> Self {
        let mut pointers = Vec::with_capacity(strings.len() + 1);
        pointers.extend(strings.iter().map(|s| s.as_ptr()));
        pointers.push(std::ptr::null());
        Self { _strings: strings, pointers }
    }

    fn as_ptr(&self) -> *const *const libc::c_char {
        self.pointers.as_ptr()
    }
}

// SAFETY: each pointer refers to immutable bytes owned by this struct; moving a CString does
// not move its allocation, and the pointer array is neither modified nor exposed to safe code.
#[cfg(target_os = "linux")]
unsafe impl Send for ExecStrings {}
#[cfg(target_os = "linux")]
unsafe impl Sync for ExecStrings {}

/// Start ARGV. Err says why it could not run (no such program, a directory that is not there, too many).
pub fn spawn(spec: Spec) -> Result<u32, String> {
    let Some(_) = spec.argv.first() else {
        return Err("no program to run".into());
    };
    if count() >= MAX_CHILDREN {
        return Err(format!(
            "too many processes: at most {MAX_CHILDREN} run at once"
        ));
    }
    for (k, _) in &spec.env {
        let bytes = k.as_bytes();
        if bytes.is_empty() || bytes.contains(&b'=') || bytes.contains(&0) {
            return Err(format!("not an environment variable's name: {k:?}"));
        }
    }
    #[cfg(target_os = "linux")]
    {
        if spec.start_gate && spec.pin.is_some() { return Err("conflicting process launch modes".into()) }
        let pinned = spec.pin.as_ref()
            .map(|stamps| PinnedPaths::open(&spec.argv[0], spec.cwd.as_deref(), stamps))
            .transpose()?;
        spawn_opened(spec, pinned)
    }
    #[cfg(target_os = "macos")]
    spawn_opened(spec)
}

fn pty_stdio(cmd: &mut Command, [cols, rows]: [u16; 2]) -> io::Result<Pipes> {
    fn own_fd(fd: RawFd) -> io::Result<OwnedFd> {
        if fd < 0 {
            Err(io::Error::last_os_error())
        } else {
            // SAFETY: the call returning this descriptor transfers ownership on success.
            Ok(unsafe { OwnedFd::from_raw_fd(fd) })
        }
    }
    // Both ends are CLOEXEC at open, so a concurrent spawn cannot inherit them across exec.
    // Only the master is nonblocking; children see normal blocking terminal operations.
    let master_flags = libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC | libc::O_NONBLOCK;
    let slave_flags = libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC;
    #[cfg(target_os = "linux")]
    let master = own_fd(unsafe { libc::posix_openpt(master_flags) })?;
    #[cfg(target_os = "macos")]
    let master = own_fd(unsafe { libc::open(c"/dev/ptmx".as_ptr(), master_flags) })?;
    let fd = master.as_raw_fd();
    if unsafe { libc::grantpt(fd) } < 0 || unsafe { libc::unlockpt(fd) } < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: TIOCGPTPEER takes open flags and returns the blocking slave in the master's devpts instance.
    #[cfg(target_os = "linux")]
    let slave = own_fd(unsafe {
        libc::ioctl(fd, libc::TIOCGPTPEER, slave_flags)
    })?;
    #[cfg(target_os = "macos")]
    let slave = {
        // Darwin uses the slave pathname of this live master. Use the same ioctl as ptsname(3)
        // with our own 128-byte buffer instead of libc's shared static buffer.
        let mut path = [0 as libc::c_char; 128];
        // SAFETY: TIOCPTYGNAME writes the NUL-terminated slave path into this sized buffer.
        if unsafe { libc::ioctl(fd, libc::TIOCPTYGNAME.into(), path.as_mut_ptr()) } < 0 {
            return Err(io::Error::last_os_error());
        }
        own_fd(unsafe { libc::open(path.as_ptr(), slave_flags) })?
    };
    let size = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    // SAFETY: TIOCSWINSZ reads the live winsize through this pointer.
    if unsafe { libc::ioctl(slave.as_raw_fd(), libc::TIOCSWINSZ, &size) } < 0 {
        return Err(io::Error::last_os_error());
    }
    cmd.stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    // Separate handles let the existing read and write paths close independently.
    Ok(Pipes {
        stdin: Some(PipeWriter::from(master.try_clone()?)),
        output: [Some(PipeReader::from(master)), None],
    })
}

fn spawn_opened(
    spec: Spec,
    #[cfg(target_os = "linux")] pinned: Option<PinnedPaths>,
) -> Result<u32, String> {
    let program = &spec.argv[0];
    let err = |e: io::Error| format!("cannot run {}: {}", program.to_string_lossy(), os_msg(&e));
    #[cfg(target_os = "linux")]
    let reviewed = pinned.is_some();
    #[cfg(target_os = "macos")]
    let reviewed = false;
    // A reviewed hook always execs by descriptor or reports an error, never invokes the dummy program.
    let regular = || Command::new(if reviewed { OsStr::new("/") } else { program });
    let (mut cmd, record) = if spec.start_gate {
        let (runner, record) = compile_gate::prepare(&spec).map_err(err)?;
        (runner, Some(record))
    } else { (regular(), None) };
    if let Some(id) = spec.cwd_handle {
        if reviewed || spec.cwd.is_some() { return Err("conflicting process working directories".into()) }
        configure_cwd(&mut cmd, id).map_err(|e| format!("cannot use checked directory: {}", os_msg(&e)))?;
    }
    if !reviewed && !spec.start_gate {
        cmd.args(&spec.argv[1..]);
        if let Some(d) = &spec.cwd {
            cmd.current_dir(d);
        }
        if spec.clear_env {
            cmd.env_clear();
        }
        for (k, v) in &spec.env {
            match v {
                Some(v) => cmd.env(k, v),
                None => cmd.env_remove(k),
            };
        }
    }
    let Pipes { stdin, output: [out, err_out] } = match spec.pty {
        Some(size) => pty_stdio(&mut cmd, size),
        None => Pipes::new(&mut cmd, true, spec.merge),
    }.map_err(err)?;
    let offer = record.map(|r| compile_gate::Offer::bind(&mut cmd, r)).transpose().map_err(err)?;
    #[cfg(target_os = "linux")]
    crate::sys::configure_child_session(&mut cmd, true);
    #[cfg(target_os = "macos")]
    crate::sys::configure_child_session(&mut cmd).map_err(err)?;
    if spec.pty.is_some() {
        // SAFETY: Rust has installed stdio and the session hook has called setsid. Only an ioctl
        // on the slave is needed; this hook must precede any pinned exec.
        unsafe {
            cmd.pre_exec(|| {
                if libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as _, std::ptr::null::<libc::c_void>()) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(target_os = "linux")]
    if let Some(paths) = pinned {
        paths.configure(&mut cmd, &spec).map_err(err)?;
    }
    let child = cmd.spawn().map_err(|e| {
        if reviewed && e.raw_os_error() == Some(libc::ENOENT) {
            format!("cannot run {}: pinned launch needs a native executable with an available loader; \
                for a script, approve its native interpreter and pass the script as an argument",
                program.to_string_lossy())
        } else {
            err(e)
        }
    })?;
    // The child's ends, which the parent must not hold (or no EOF ever comes), go with the command.
    drop(cmd);
    let p = Proc {
        child,
        argv: spec.argv,
        stdin,
        inq: VecDeque::new(),
        offer,
        gate_approved: spec.start_gate.then_some(false),
        close_stdin: false,
        pty: spec.pty.is_some(),
        out: Stream {
            file: out,
            ..Stream::default()
        },
        err: Stream {
            file: err_out,
            ..Stream::default()
        },
        bytes: 0,
        max_bytes: spec.max_bytes,
        lossy: spec.lossy,
        raw_stdout: spec.raw_stdout,
        deadline: spec.timeout.and_then(|t| Instant::now().checked_add(t)),
        drain_deadline: None,
        wait_group: spec.wait_group,
        group_check: None,
        terminating: false,
        timed_out: false,
        truncated: false,
        error: None,
    };
    let id = ST.with(|st| {
        let mut st = st.borrow_mut();
        st.next += 1;
        let id = st.next;
        st.procs.insert(id, p);
        id
    });
    Ok(id)
}

impl Proc {
    /// SIG to the child's process group (it leads one: setsid), while the child is not reaped, so its pid
    /// cannot have been given to another process.
    fn signal(&self, sig: libc::c_int) -> bool {
        crate::sys::signal_process_group(self.child.id(), sig)
    }
    fn offer_result(&mut self, id: u32, result: io::Result<bool>, ev: &mut Vec<Event>) {
        let ok = match result {
            Ok(false) => return,
            Ok(true) => !self.close_stdin,
            Err(e) if matches!(e.kind(), io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock) => return,
            Err(e) => {
                self.error = Some(format!("compile gate did not become ready: {}", os_msg(&e)));
                self.stdin = None;
                self.signal(libc::SIGKILL);
                false
            }
        };
        self.offer = None;
        ev.push(Event::Prepared(id, ok));
    }
    /// Write what the descriptor takes now; a child that closed its input gets no more.
    fn flush(&mut self) {
        let Some(f) = self.stdin.as_mut() else {
            self.inq.clear();
            return;
        };
        let mut remaining = CHUNK;
        for _ in 0..WRITE_CALLS {
            let bytes = self.inq.as_slices().0;
            let pending_eof = bytes.is_empty() && self.pty && self.close_stdin;
            let bytes = if pending_eof { PTY_EOF } else { bytes };
            let n = bytes.len().min(remaining);
            if n == 0 {
                break;
            }
            match f.write(&bytes[..n]) {
                Ok(k) if k != 0 => {
                    if pending_eof {
                        self.stdin = None;
                        return;
                    }
                    self.inq.drain(..k);
                    remaining -= k;
                }
                Err(e) if was_interrupted(&e) => continue,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return,
                _ => {
                    self.inq.clear();
                    self.stdin = None;
                    return;
                }
            }
        }
        if self.inq.is_empty() && self.close_stdin && !self.pty {
            self.stdin = None;
        }
    }
    /// Stop reading it and end it: its output went past max_bytes, or is not UTF-8.
    fn stop(&mut self) {
        self.signal(libc::SIGKILL);
        for stream in [&mut self.out, &mut self.err] {
            stream.file = None;
            stream.carry.clear();
        }
        self.stdin = None;
        self.inq.clear();
    }
    /// Read up to READS chunks of one pipe, as events. EOF closes it.
    fn pull(&mut self, id: u32, which: Pipe, reads: usize, ev: &mut Vec<Event>) {
        let mut b = [0; CHUNK];
        for _ in 0..reads {
            let s = if which == Pipe::Err {
                &mut self.err
            } else {
                &mut self.out
            };
            let Some(f) = s.file.as_mut() else { return };
            let k = match f.read(&mut b) {
                Ok(k) => k,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return,
                Err(e) if was_interrupted(&e) => continue,
                // A PTY master may report EIO instead of a zero-length read when its last slave closes.
                Err(e) if self.pty && e.raw_os_error() == Some(libc::EIO) => 0,
                Err(e) => {
                    s.file = None;
                    s.carry.clear();
                    self.error = Some(format!("cannot read its output: {}", os_msg(&e)));
                    return;
                }
            };
            if k == 0 {
                s.eof = true;
                s.file = None;
                if self.pty {
                    self.stdin = None;
                    self.inq.clear();
                }
                let rest = std::mem::take(&mut s.carry);
                if !rest.is_empty() {
                    // It ended inside a UTF-8 sequence.
                    if self.lossy {
                        self.emit(id, which, "\u{fffd}".into(), ev);
                    } else {
                        self.not_utf8();
                    }
                }
                return;
            }
            let mut k = k;
            if let Some(m) = self.max_bytes {
                let room = m.saturating_sub(self.bytes);
                if k > room {
                    k = room;
                    self.truncated = true;
                }
            }
            self.bytes += k;
            let s = if which == Pipe::Err {
                &mut self.err
            } else {
                &mut self.out
            };
            let (text, bad) = if self.raw_stdout && which == Pipe::Out {
                (b[..k].iter().copied().map(char::from).collect(), false)
            } else if self.lossy {
                (decode_lossy(&mut s.carry, &b[..k]), false)
            } else {
                decode_strict(&mut s.carry, &b[..k])
            };
            self.emit(id, which, text, ev);
            if bad {
                self.not_utf8();
                return;
            }
            if self.truncated {
                // An unfinished sequence at the cut is dropped with the rest.
                self.stop();
                return;
            }
        }
    }
    fn not_utf8(&mut self) {
        self.error = Some("its output is not UTF-8 text".into());
        self.stop();
    }
    fn emit(&self, id: u32, which: Pipe, text: String, ev: &mut Vec<Event>) {
        if text.is_empty() {
            return;
        }
        ev.push(if which == Pipe::Err {
            Event::Err(id, text)
        } else {
            Event::Out(id, text)
        });
    }
}

fn was_interrupted(e: &io::Error) -> bool {
    e.kind() == io::ErrorKind::Interrupted
}

/// Unlike Child::try_wait, observe exit without releasing the PID that identifies the group.
fn leader_exited(child: &StdChild) -> io::Result<bool> {
    loop {
        // SAFETY: waitid gets a writable siginfo; WNOHANG leaves si_pid zero if there is no exit.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        if unsafe {
            libc::waitid(
                libc::P_PID,
                child.id() as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        } == 0 {
            return Ok(unsafe { info.si_pid() } != 0);
        }
        let e = io::Error::last_os_error();
        if !was_interrupted(&e) {
            return Err(e);
        }
    }
}

/// An observer, never a signal handle. The editor keeps the WNOWAIT leader until it has the
/// result. Dropping the owner on editor shutdown also stops the worker. Table walks and waits
/// for a task in kernel exit must not block the editor.
struct GroupCheck {
    result: Receiver<io::Result<()>>,
    wake: PipeReader,
    _owner: Sender<()>,
}

impl GroupCheck {
    fn start(group: u32) -> io::Result<Self> {
        let (send, result) = mpsc::channel();
        let (owner, cancel) = mpsc::channel();
        let (wake, notify) = io::pipe()?;
        std::thread::Builder::new().name("compile-exit".into()).spawn(move || {
            let check = (|| {
                #[cfg(target_os = "linux")]
                check_proc_visibility()?;
                let mut delay = Duration::from_millis(5);
                while group_active(group)? {
                    if cancel.recv_timeout(delay) != Err(mpsc::RecvTimeoutError::Timeout) { break; }
                    delay = (delay * 2).min(Duration::from_millis(250));
                }
                Ok(())
            })();
            let _ = send.send(check);
            // Publish first. Closing the writer wakes poll even if it hasn't armed the fd yet.
            drop(notify);
        })?;
        Ok(Self { result, wake, _owner: owner })
    }
}

#[cfg(target_os = "linux")]
fn check_proc_visibility() -> io::Result<()> {
    // Enumerating a partial PID namespace or a hidepid mount cannot certify an empty group.
    let mounts = std::fs::read("/proc/self/mountinfo")?;
    let full = mounts.split(|&b| b == b'\n').filter_map(|line| {
        let mut fields = line.split(|&b| b == b' ');
        let root = fields.nth(3)?;
        if fields.next()? != b"/proc" { return None }
        fields.find(|f| *f == b"-")?;
        if root != b"/" || fields.next()? != b"proc" { return Some(false) }
        let opts = fields.nth(1)?;
        Some(!opts.split(|&b| b == b',').any(|o|
            o.starts_with(b"hidepid=") && o != b"hidepid=0" && o != b"hidepid=off"))
    }).last().unwrap_or(false);
    let status = std::fs::read("/proc/self/status")?;
    let pid = std::process::id().to_string();
    let ns_pid = status.split(|&b| b == b'\n').find_map(|s| s.strip_prefix(b"NSpid:"));
    if !full || std::fs::read_link("/proc/self")? != Path::new(&pid) ||
        ns_pid.is_some_and(|p| p.trim_ascii() != pid.as_bytes()) {
        return Err(io::Error::other("cannot inspect all process group members"));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn group_active(group: u32) -> io::Result<bool> {
    let belongs = |pid| {
        let pgid = unsafe { libc::getpgid(pid) };
        if pgid < 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::ESRCH) { return Err(e) }
        }
        Ok(pgid == group as i32)
    };
    for entry in std::fs::read_dir("/proc")? {
        let name = entry?.file_name();
        let Some(pid) = name.to_str().and_then(|s| s.parse::<libc::pid_t>().ok()) else { continue };
        // SAFETY: getpgid is a read-only query. No observed PID is ever signalled.
        if pid == group as i32 || !belongs(pid)? { continue }
        // A zombie leader can still have live threads. Linux makes its pidfd readable only
        // after the entire thread group exits, independently of whether init reaps zombies.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) } as RawFd;
        if fd < 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(libc::ESRCH) { continue }
            return Err(e);
        }
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        if !belongs(pid)? { continue }
        let mut poll = libc::pollfd { fd: fd.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        let n = unsafe { libc::poll(&mut poll, 1, 0) };
        if n < 0 { return Err(io::Error::last_os_error()) }
        if poll.revents & (libc::POLLIN | libc::POLLHUP) == 0 { return Ok(true) }
    }
    Ok(false)
}

#[cfg(target_os = "macos")]
fn group_active(group: u32) -> io::Result<bool> {
    let mut pids = vec![0 as libc::pid_t; 32];
    let count = loop {
        let bytes = i32::try_from(size_of_val(pids.as_slice())).map_err(io::Error::other)?;
        // libproc returns a PID count; a full buffer may have omitted a live member.
        unsafe { *libc::__error() = 0 };
        let n = unsafe { libc::proc_listpgrppids(group as _, pids.as_mut_ptr().cast(), bytes) };
        if n <= 0 {
            let e = io::Error::last_os_error();
            return if e.raw_os_error() == Some(0) { Ok(false) } else { Err(e) };
        }
        if (n as usize) < pids.len() { break n as usize }
        pids.resize(pids.len() * 2, 0);
    };
    for &pid in &pids[..count] {
        if pid == group as i32 { continue }
        let mut info: libc::proc_bsdshortinfo = unsafe { std::mem::zeroed() };
        let bytes = size_of_val(&info) as i32;
        let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDT_SHORTBSDINFO, 0,
            (&mut info as *mut libc::proc_bsdshortinfo).cast(), bytes) };
        if n != bytes {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(libc::ESRCH) { continue }
            return Err(e);
        }
        if info.pbsi_pgid == group && info.pbsi_status != libc::SZOMB { return Ok(true) }
    }
    Ok(false)
}

/// The process API's opt-in lossy mode replaces malformed bytes, unlike terminal input.
fn decode_lossy(carry: &mut Vec<u8>, bytes: &[u8]) -> String {
    carry.extend_from_slice(bytes);
    let end = crate::sys::utf8_prefix_len(carry);
    let text = String::from_utf8_lossy(&carry[..end]).into_owned();
    carry.drain(..end);
    text
}

/// Bytes to text, a sequence split between reads kept for the next. true: bytes that are not UTF-8 (the text
/// is what came before them).
fn decode_strict(carry: &mut Vec<u8>, bytes: &[u8]) -> (String, bool) {
    carry.extend_from_slice(bytes);
    match std::str::from_utf8(carry) {
        Ok(s) => {
            let t = s.to_owned();
            carry.clear();
            (t, false)
        }
        Err(e) => {
            let good = e.valid_up_to();
            let t = String::from_utf8_lossy(&carry[..good]).into_owned();
            carry.drain(..good);
            (t, e.error_len().is_some())
        }
    }
}

/// Queue TEXT for the child's standard input. False if its input is closed.
pub fn write(id: u32, bytes: &[u8]) -> Result<bool, String> {
    ST.with(|st| {
        let mut st = st.borrow_mut();
        let Some(p) = st.procs.get_mut(&id) else {
            return Ok(false);
        };
        if p.stdin.is_none() || p.close_stdin || p.offer.is_some() {
            return Ok(false);
        }
        if let Some(approved) = &mut p.gate_approved {
            if *approved || bytes != compile_gate::GO { return Ok(false) }
            *approved = true;
            return Ok(true);
        }
        if bytes.len() > STDIN_MAX - p.inq.len() {
            return Err(format!(
                "process {id} has not taken the {} MiB already sent to it",
                STDIN_MAX >> 20
            ));
        }
        p.inq.extend(bytes.iter().copied());
        Ok(true)
    })
}

/// Close the child's standard input once what was written reaches it, or send Ctrl-D to a PTY.
pub fn close_stdin(id: u32) {
    ST.with(|st| {
        if let Some(p) = st.borrow_mut().procs.get_mut(&id) {
            if p.gate_approved.take() == Some(true) { p.inq.extend(compile_gate::GO); }
            p.close_stdin = true;
            if p.inq.is_empty() && !p.pty {
                p.stdin = None;
            }
        }
    })
}

/// A signal by its name (TERM or SIGTERM), among those a user sends.
pub fn signal_number(name: &str) -> Option<libc::c_int> {
    Some(match name.strip_prefix("SIG").unwrap_or(name) {
        "TERM" => libc::SIGTERM,
        "KILL" => libc::SIGKILL,
        "INT" => libc::SIGINT,
        "HUP" => libc::SIGHUP,
        "QUIT" => libc::SIGQUIT,
        "STOP" => libc::SIGSTOP,
        "CONT" => libc::SIGCONT,
        "USR1" => libc::SIGUSR1,
        "USR2" => libc::SIGUSR2,
        _ => return None,
    })
}

fn signal_name(sig: libc::c_int) -> String {
    match sig {
        libc::SIGHUP => "HUP",
        libc::SIGINT => "INT",
        libc::SIGQUIT => "QUIT",
        libc::SIGILL => "ILL",
        libc::SIGTRAP => "TRAP",
        libc::SIGABRT => "ABRT",
        libc::SIGBUS => "BUS",
        libc::SIGFPE => "FPE",
        libc::SIGKILL => "KILL",
        libc::SIGUSR1 => "USR1",
        libc::SIGSEGV => "SEGV",
        libc::SIGUSR2 => "USR2",
        libc::SIGPIPE => "PIPE",
        libc::SIGALRM => "ALRM",
        libc::SIGTERM => "TERM",
        _ => return format!("SIG{sig}"),
    }
    .into()
}

/// SIG to the child ID and what it started. false: no such child running.
pub fn kill(id: u32, sig: libc::c_int) -> bool {
    ST.with_borrow_mut(|st| st.procs.get_mut(&id).is_some_and(|p| {
        let sent = p.signal(sig);
        if sent && sig == libc::SIGKILL && p.offer.take().is_some() { p.stdin = None; }
        sent
    }))
}

/// The OS PID of a child that has not been reaped; no allocation or argv copy.
pub fn pid(id: u32) -> Option<u32> {
    ST.with(|st| st.borrow().procs.get(&id).map(|p| p.child.id()))
}

/// The children not yet reported ended: id, pid, argv.
pub fn list() -> Vec<(u32, u32, Vec<OsString>)> {
    ST.with(|st| {
        st.borrow()
            .procs
            .iter()
            .map(|(&id, p)| (id, p.child.id(), p.argv.clone()))
            .collect()
    })
}

pub fn count() -> usize {
    ST.with(|st| st.borrow().procs.len())
}

/// How long until a child's timeout (or its KILL) is due, for the loop's sleep.
pub fn until_deadline() -> Option<Duration> {
    let now = Instant::now();
    ST.with(|st| {
        st.borrow()
            .procs
            .values()
            .flat_map(|p| {
                // After KILL, the observer's descriptor wakes the loop instead of the drain timer.
                let drain = p.drain_deadline.filter(|_| p.group_check.is_none() && (!p.terminating || p.deadline.is_none()));
                [p.offer.as_ref().map(|o| o.deadline), p.deadline, drain].into_iter().flatten()
            })
            .min()
            .map(|d| d.saturating_duration_since(now))
    })
}

/// The children's pipes for poll(2), each with what it is: output and error to read, input while bytes wait.
pub fn add_fds(fds: &mut Vec<libc::pollfd>) -> Vec<(u32, Pipe)> {
    let mut tags = Vec::new();
    each_pipe(|fd, events, id, which| {
        fds.push(libc::pollfd { fd, events, revents: 0 });
        tags.push((id, which));
    });
    tags
}

/// The window's wake thread needs the descriptors but not their process ids.
pub fn poll_fds(mut add: impl FnMut(RawFd, i16)) {
    each_pipe(|fd, events, _, _| add(fd, events));
}

fn each_pipe(mut add: impl FnMut(RawFd, i16, u32, Pipe)) {
    ST.with(|st| {
        for (&id, p) in &st.borrow().procs {
            if let Some(check) = &p.group_check {
                add(check.wake.as_raw_fd(), libc::POLLIN, id, Pipe::Group);
            }
            if let Some(offer) = &p.offer {
                let (fd, events) = offer.poll();
                add(fd, events, id, Pipe::Offer);
            }
            if let Some(f) = p.stdin.as_ref().filter(|_| !p.inq.is_empty() || (p.pty && p.close_stdin)) {
                add(f.as_raw_fd(), libc::POLLOUT, id, Pipe::In);
            }
            if let Some(f) = &p.out.file {
                add(f.as_raw_fd(), libc::POLLIN, id, Pipe::Out);
            }
            if let Some(f) = &p.err.file {
                add(f.as_raw_fd(), libc::POLLIN, id, Pipe::Err);
            }
        }
    });
}

/// After poll: read and write what is ready, end the children past their timeout, reap the ones that exited
/// (each by its pid, every turn: a SIGCHLD only wakes the loop) and report each one's exit after its output.
pub fn service(fds: &[libc::pollfd], tags: &[(u32, Pipe)], ev: &mut Vec<Event>) {
    ST.with(|st| {
        let mut st = st.borrow_mut();
        for (pfd, &(id, which)) in fds.iter().zip(tags) {
            if pfd.revents == 0 {
                continue;
            }
            let Some(p) = st.procs.get_mut(&id) else {
                continue;
            };
            match which {
                Pipe::In => p.flush(),
                Pipe::Offer => {
                    if let Some(offer) = &mut p.offer {
                        let result = offer.advance();
                        p.offer_result(id, result, ev);
                    }
                }
                Pipe::Out | Pipe::Err => p.pull(id, which, 1, ev),
                Pipe::Group => {} // The exit pass below collects the result.
            }
        }
        let now = Instant::now();
        st.procs.retain(|&id, p| {
            if p.offer.as_ref().is_some_and(|o| o.deadline <= now) {
                p.offer_result(id, Err(io::ErrorKind::TimedOut.into()), ev);
            }
            if p.drain_deadline.is_none() {
                match leader_exited(&p.child) {
                    Ok(true) => {
                        p.drain_deadline = Some(now + DRAIN_GRACE);
                        p.stdin = None;
                        p.inq.clear();
                        if !p.terminating {
                            p.deadline = None;
                        }
                    }
                    Ok(false) => (),
                    Err(e) => {
                        // Nothing else reaps these children. If ownership is lost, never signal the group.
                        ev.push(Event::Exit(id, Exit {
                            timed_out: p.timed_out,
                            truncated: p.truncated,
                            stdout_complete: p.out.eof,
                            group_complete: p.wait_group.then_some(false),
                            error: Some(format!("its exit status was lost: {}", os_msg(&e))),
                            ..Exit::default()
                        }));
                        return false;
                    }
                }
            }
            if p.deadline.is_some_and(|d| d <= now) {
                if p.terminating {
                    p.signal(libc::SIGKILL);
                    p.deadline = None;
                } else {
                    p.timed_out = true;
                    p.terminating = true;
                    p.signal(libc::SIGTERM);
                    p.deadline = Some(now + GRACE);
                }
            }
            let Some(drain_deadline) = p.drain_deadline else { return true };
            if p.terminating && p.deadline.is_some() {
                return true;
            }
            if p.out.file.is_some() || p.err.file.is_some() {
                if now < drain_deadline {
                    return true;
                }
                // Don't mistake an idle open pipe or one still full after this budget for EOF.
                p.pull(id, Pipe::Out, DRAIN_READS, ev);
                p.pull(id, Pipe::Err, DRAIN_READS, ev);
            }
            // Also clean up descendants that closed both pipes. Never signal after reaping the leader.
            if !p.terminating && p.group_check.is_none() {
                p.signal(libc::SIGKILL);
            }
            let mut group_complete = None;
            if p.wait_group {
                p.out.file = None;
                p.err.file = None;
                let result = match &p.group_check {
                    Some(check) => match check.result.try_recv() {
                        Ok(done) => done,
                        Err(TryRecvError::Empty) => return true,
                        Err(TryRecvError::Disconnected) => Err(io::Error::other("group observer stopped")),
                    },
                    None => match GroupCheck::start(p.child.id()) {
                        Ok(check) => { p.group_check = Some(check); return true; }
                        Err(e) => Err(e),
                    },
                };
                group_complete = Some(result.is_ok());
                if let Err(e) = result { p.error = Some(format!("cannot verify process group exit: {e}")); }
            }
            let status = p.child.wait();
            let signal_number = status.as_ref().ok().and_then(|s| s.signal());
            let exit = Exit {
                code: status.as_ref().ok().and_then(|s| s.code()),
                signal: signal_number.map(signal_name),
                signal_number,
                timed_out: p.timed_out,
                truncated: p.truncated,
                stdout_complete: p.out.eof,
                group_complete: group_complete.map(|ok| ok && status.is_ok()),
                error: p.error.take().or_else(|| status.err().map(|e| format!("its exit status was lost: {}", os_msg(&e)))),
            };
            ev.push(Event::Exit(id, exit));
            false
        });
    })
}

/// End every child (the program ends): TERM to each one's process group, KILL after GRACE to what is left, and
/// each reaped. Bounded: a child that will not die (stuck in the kernel) is left to init after another GRACE.
pub fn kill_all() {
    ST.with(|st| {
        let mut st = st.borrow_mut();
        if st.procs.is_empty() {
            return;
        }
        for p in st.procs.values() {
            p.signal(libc::SIGTERM);
        }
        // A dead leader tells us nothing about its descendants. Keep every PID until after KILL.
        std::thread::sleep(GRACE);
        for p in st.procs.values() {
            p.signal(libc::SIGKILL);
        }
        let end = Instant::now() + GRACE;
        while !st.procs.is_empty() && Instant::now() < end {
            st.procs
                .retain(|_, p| matches!(p.child.try_wait(), Ok(None)));
            if !st.procs.is_empty() {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        st.procs.clear();
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::sys;
    #[cfg(target_os = "linux")]
    use std::os::unix::fs::PermissionsExt;

    /// The tests share the signal pipe (one per process): one at a time, so none takes another's wake-up.
    pub(crate) fn serial() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        static SIGNALS: std::sync::Once = std::sync::Once::new();
        SIGNALS.call_once(|| sys::install_signals().unwrap());
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn run(argv: &[&str], f: impl FnOnce(&mut Spec)) -> u32 {
        let mut spec = Spec {
            argv: argv.iter().copied().map(OsString::from).collect(),
            ..Spec::default()
        };
        f(&mut spec);
        spawn(spec).unwrap()
    }

    fn wait_ready(id: u32) {
        let end = Instant::now() + LONG;
        while Instant::now() < end {
            for event in sys::wait(100).procs {
                match event {
                    Event::Prepared(i, ok) if i == id => { assert!(ok); return; }
                    Event::Exit(i, x) if i == id => panic!("compile gate exited before readiness: {x:?}"),
                    _ => {}
                }
            }
        }
        panic!("no preparation acknowledgement from {id}");
    }

    /// Run the loop until ID's exit (at most LIMIT): its output, error and exit.
    fn finish(id: u32, limit: Duration) -> (String, String, Exit) {
        let (mut out, mut err) = (String::new(), String::new());
        let end = Instant::now() + limit;
        while Instant::now() < end {
            for e in sys::wait(100).procs {
                match e {
                    Event::Out(i, t) if i == id => out.push_str(&t),
                    Event::Err(i, t) if i == id => err.push_str(&t),
                    Event::Exit(i, x) if i == id => return (out, err, x),
                    _ => {}
                }
            }
        }
        panic!("process {id} did not end in {limit:?}: out {out:?} err {err:?}");
    }

    #[test]
    fn raw_stdout_preserves_blob_bytes_and_decodes_stderr_as_text() {
        let _g = serial();
        let id = run(
            &["sh", "-c", r#"printf '\000\377\303\251\r\n'; printf '\303\251\n' >&2"#],
            |s| s.raw_stdout = true,
        );
        let (out, err, x) = finish(id, Duration::from_secs(10));
        assert_eq!(x.code, Some(0));
        assert_eq!(out, "\0\u{ff}\u{c3}\u{a9}\r\n");
        assert_eq!(err, "é\n");
    }

    const LONG: Duration = Duration::from_secs(10);

    #[cfg(target_os = "linux")]
    fn reaped(pid: u32) -> bool {
        // A zombie is still in /proc (state Z): only a reaped child is gone.
        !std::path::Path::new(&format!("/proc/{pid}")).exists()
    }

    #[cfg(target_os = "macos")]
    fn reaped(pid: u32) -> bool {
        darwin_process_status(pid).is_none()
    }

    #[cfg(target_os = "macos")]
    fn darwin_process_status(pid: u32) -> Option<u32> {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: proc_pidinfo fills a writable proc_bsdinfo for a process that still exists.
        let n = unsafe {
            libc::proc_pidinfo(pid as _, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size)
        };
        (n == size).then_some(info.pbi_status)
    }

    #[cfg(target_os = "linux")]
    fn running(pid: u32) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| !s.contains(") Z "))
    }

    #[cfg(target_os = "macos")]
    fn running(pid: u32) -> bool {
        darwin_process_status(pid).is_some_and(|s| s != libc::SZOMB)
    }

    fn assert_stopped(pid: u32) {
        let end = Instant::now() + Duration::from_secs(2);
        while running(pid) {
            assert!(Instant::now() < end, "the group member {pid} still runs");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    const GROUP_WITH_TERM_IGNORED: &str =
        "trap '' TERM; sleep 10 & trap - TERM; printf '%s\\n' \"$!\"; wait";

    fn read_pid(id: u32) -> u32 {
        let end = Instant::now() + Duration::from_secs(2);
        let mut output = String::new();
        while Instant::now() < end {
            for event in sys::wait(25).procs {
                if let Event::Out(i, text) = event {
                    if i == id {
                        output.push_str(&text);
                    }
                }
            }
            if output.ends_with('\n') {
                return output.trim().parse().unwrap();
            }
        }
        panic!("no pid from process {id}");
    }

    #[test]
    fn pty_has_a_sized_controlling_terminal_and_drains_through_eof() {
        let _g = serial();
        let shell = test_shell();
        let cwd = std::env::current_dir().unwrap();
        #[cfg(target_os = "linux")]
        let pin = PathStamps {
            executable: sys::file_stamp(&shell).unwrap(),
            cwd: sys::directory_stamp(&cwd).unwrap(),
        };
        let id = spawn(Spec {
            argv: vec![
                shell.into_os_string(),
                "-ec".into(),
                r#"test -t 0 && test -t 1 && test -t 2 || exit 2
                   stty -echo
                   printf '%s\n' "$$"
                   IFS= read -r line
                   if IFS= read -r extra; then exit 3; fi
                   stty size </dev/tty
                   printf 'input: %s\n' "$line"
                   printf 'stderr\n' >&2"#.into(),
            ],
            cwd: Some(cwd.into_os_string()),
            #[cfg(target_os = "linux")]
            pin: Some(pin),
            pty: Some([123, 45]),
            timeout: Some(LONG),
            ..Spec::default()
        }).unwrap();
        ST.with(|st| {
            let st = st.borrow();
            let p = &st.procs[&id];
            for fd in [p.stdin.as_ref().unwrap().as_raw_fd(), p.out.file.as_ref().unwrap().as_raw_fd()] {
                // SAFETY: both fcntl queries only read flags of the still-owned descriptors.
                let status = unsafe { libc::fcntl(fd, libc::F_GETFL) };
                let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
                assert!(status >= 0 && status & libc::O_NONBLOCK != 0);
                assert!(flags >= 0 && flags & libc::FD_CLOEXEC != 0);
            }
        });
        assert_eq!(pid(id), Some(read_pid(id)));
        assert!(write(id, b"one line\n").unwrap());
        close_stdin(id);
        close_stdin(id);
        assert!(!write(id, b"late").unwrap());
        let (out, err, exit) = finish(id, LONG);
        assert_eq!(out, "45 123\r\ninput: one line\r\nstderr\r\n");
        assert_eq!(err, "");
        assert_eq!(exit, Exit { code: Some(0), stdout_complete: true, ..Exit::default() });
        assert_eq!(pid(id), None);
    }

    #[test]
    fn stdout_is_complete_only_after_eof_and_normal_exit_cleans_the_group() {
        let _g = serial();
        let other = run(&["cat"], |s| s.timeout = Some(LONG));
        for (script, complete) in [
            ("sleep 10 & printf '%s\\n' \"$!\"", false),
            ("sleep 10 </dev/null >/dev/null 2>&1 & printf '%s\\n' \"$!\"", true),
        ] {
            let id = run(&["sh", "-c", script], |_| {});
            let leader = pid(id).unwrap();
            let (out, err, exit) = finish(id, Duration::from_secs(2));
            assert_eq!(err, "");
            assert_eq!(exit.code, Some(0));
            assert_eq!(exit.stdout_complete, complete);
            assert!(reaped(leader));
            assert_stopped(out.trim().parse().unwrap());
            assert!(!kill(id, libc::SIGKILL), "an ended job owns no group");
        }
        assert!(write(other, b"still running\n").unwrap());
        close_stdin(other);
        assert_eq!(finish(other, LONG).0, "still running\n");
    }

    // Both POSIX backends must include a redirected, INT-ignoring grandchild in their
    // completion receipt. On Linux, hold it in the kernel exit stop to distinguish delivery
    // of SIGKILL from actual resource release, even on a lightly loaded test machine.
    #[test]
    fn compile_group_exit_waits_for_redirected_member_to_finish_dying() {
        let _g = serial();
        let other = run(&["cat"], |s| s.timeout = Some(LONG));
        let id = run(&["sh", "-c", "trap '' INT; sleep 10 </dev/null >/dev/null 2>&1 & \
            trap 'exit 23' INT; echo $!; wait"], |s| s.wait_group = true);
        let member = read_pid(id) as libc::pid_t;
        assert!(kill(id, libc::SIGINT));
        #[cfg(target_os = "linux")]
        {
            // Observe the shell exit without servicing (and therefore cleaning) this group yet.
            let deadline = Instant::now() + LONG;
            while !ST.with_borrow(|st| leader_exited(&st.procs[&id].child)).unwrap() {
                assert!(Instant::now() < deadline, "the interrupted shell did not exit");
                std::thread::sleep(Duration::from_millis(1));
            }
            // SAFETY: seize only our fixture's own descendant; read/write no tracee memory.
            if unsafe { libc::ptrace(libc::PTRACE_SEIZE, member, 0, libc::PTRACE_O_TRACEEXIT) } == 0 {
                let mut early = false;
                loop {
                    early |= sys::wait(10).procs.iter().any(|e| matches!(e, Event::Exit(i, _) if *i == id));
                    let mut status = 0;
                    if unsafe { libc::waitpid(member, &mut status, libc::__WALL | libc::WNOHANG) } == member {
                        assert_eq!(status >> 16, libc::PTRACE_EVENT_EXIT);
                        break;
                    }
                    assert!(Instant::now() < deadline, "the supervisor did not kill the redirected member");
                }
                assert_eq!(unsafe { libc::ptrace(libc::PTRACE_DETACH, member, 0, 0) }, 0);
                assert!(!early, "reported completion while a SIGKILLed group member still owned its files");
            } else {
                let e = io::Error::last_os_error();
                assert_eq!(e.raw_os_error(), Some(libc::EPERM), "cannot trace test fixture: {e}");
                eprintln!("sandbox forbids tracing: exercising the redirected group without an exit stop");
            }
        }
        let exit = finish(id, LONG).2;
        assert_eq!((exit.code, exit.group_complete), (Some(23), Some(true)), "{exit:?}");
        assert!(!running(member as u32));
        assert!(!kill(id, libc::SIGKILL));
        assert!(write(other, b"still running\n").unwrap());
        close_stdin(other);
        assert_eq!(finish(other, LONG).0, "still running\n");
    }

    #[test]
    fn checked_exit_wakes_an_idle_loop_after_the_leader_and_pipes_are_done() {
        let _g = serial();
        let id = run(&["true"], |s| s.wait_group = true);
        let end = Instant::now() + LONG;
        loop {
            // No regular ticks or other jobs: the long timeout is only a watchdog for a lost wake.
            let ready = sys::wait(LONG.as_millis() as i32);
            assert!(Instant::now() < end, "no wake for checked process exit");
            for event in ready.procs {
                if let Event::Exit(i, x) = event {
                    assert_eq!(i, id);
                    assert_eq!(x, Exit { code: Some(0), stdout_complete: true, group_complete: Some(true), ..Exit::default() });
                    return;
                }
            }
        }
    }

    #[test]
    fn echo_gives_its_output_then_its_exit() {
        let _g = serial();
        let id = run(&["echo", "hello", "wörld"], |_| {});
        let (out, err, x) = finish(id, LONG);
        assert_eq!(out, "hello wörld\n");
        assert_eq!(err, "");
        assert_eq!(
            x,
            Exit {
                code: Some(0),
                stdout_complete: true,
                ..Exit::default()
            }
        );
        assert_eq!(count(), 0);
    }

    #[test]
    fn argv_is_never_a_shell_line() {
        let _g = serial();
        let id = run(&["echo", "$HOME; touch x", "`id`"], |_| {});
        assert_eq!(finish(id, LONG).0, "$HOME; touch x `id`\n");
    }

    pub(super) struct PinTestDir(pub(super) PathBuf);

    impl PinTestDir {
        pub(super) fn new() -> Self {
            let path = std::env::temp_dir().join("edwin-proc-pin.XXXXXXXX");
            let mut name = path.as_os_str().as_bytes().to_vec();
            name.push(0);
            // SAFETY: mkdtemp writes the suffix of this private, writable C string.
            let dir = unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) };
            assert!(!dir.is_null(), "{}", io::Error::last_os_error());
            Self(OsStr::from_bytes(&name[..name.len() - 1]).into())
        }
    }

    impl Drop for PinTestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn compile_gate_holds_command_and_environment_until_released() {
        let _g = serial();
        let root = PinTestDir::new();
        let dir = root.0.canonicalize().unwrap();
        let pin = open_cwd(&dir, &dir).unwrap();
        std::fs::create_dir(dir.join("tools")).unwrap();
        std::os::unix::fs::symlink(test_shell(), dir.join("tools/sh")).unwrap();
        let marker = dir.join("private-command-marker");
        let value = "a ' \" $HOME\n$(exit 22)\\";
        let spec = || Spec {
            argv: vec!["sh".into(), "-c".into(),
                r#"printf '%s\n%s\n%s' "$$" "${HOME-unset}" "$VALUE" > private-command-marker; if IFS= read -r unexpected; then exit 23; fi"#.into()],
            env: vec![("PATH".into(), Some("tools".into())), ("HOME".into(), None), ("VALUE".into(), Some(value.into()))],
            cwd_handle: Some(pin), start_gate: true, merge: true, lossy: true, wait_group: true,
            ..Spec::default()
        };
        let id = spawn(spec()).unwrap();
        wait_ready(id);
        assert!(!write(id, b"wrong\n").unwrap());
        close_stdin(id);
        assert_eq!(finish(id, LONG).2.code, Some(125));
        assert!(!marker.exists());

        let id = spawn(spec()).unwrap();
        wait_ready(id);
        let leader = pid(id).unwrap();
        #[cfg(target_os = "linux")]
        for name in ["cmdline", "environ"] {
            let bytes = std::fs::read(format!("/proc/{leader}/{name}")).unwrap();
            for private in [value.as_bytes(), b"private-command-marker", b"PATH=tools"] {
                assert!(!bytes.windows(private.len()).any(|s| s == private), "gate leaked {name}");
            }
        }
        assert!(write(id, b"go\n").unwrap());
        assert!(!write(id, b"go\n").unwrap());
        assert!(!marker.exists());
        close_stdin(id);
        let (out, _, exit) = finish(id, LONG);
        assert_eq!((exit.code, exit.group_complete), (Some(0), Some(true)), "{out} {exit:?}");
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), format!("{leader}\nunset\n{value}"));
        std::fs::remove_file(&marker).unwrap();
        let id = spawn(spec()).unwrap();
        wait_ready(id);
        assert!(write(id, b"go\n").unwrap());
        assert!(kill(id, libc::SIGKILL));
        assert_eq!(finish(id, LONG).2.signal_number, Some(libc::SIGKILL));
        assert!(!marker.exists());

        let mut bad = spec();
        bad.env[0].1 = Some("missing".into());
        assert!(spawn(bad).is_err(), "missing sh admitted a replacement");
        let mut bad = spec();
        bad.argv[0] = "/bin/sh".into();
        assert!(spawn(bad).is_err(), "not the compile argv");
        let mut bad = spec();
        bad.pty = Some([80, 24]);
        assert!(spawn(bad).is_err(), "gate accepted an interactive terminal");
        let mut bad = spec();
        bad.env.push(("NOT_VALID".into(), Some("a\0b".into())));
        assert!(spawn(bad).is_err(), "NUL in environment silently changed the launch");
        close_cwd(pin);
        assert!(spawn(spec()).is_err());
        assert_eq!(count(), 0);
    }

    #[test]
    fn compile_gate_timeout_refuses_release_and_reaps_the_stalled_helper() {
        let _g = serial();
        let root = PinTestDir::new();
        let dir = root.0.canonicalize().unwrap();
        let cwd = open_cwd(&dir, &dir).unwrap();
        let id = run(&["sh", "-c", ": > released"], |s| {
            s.cwd_handle = Some(cwd); s.start_gate = true; s.wait_group = true; s.merge = true; s.lossy = true;
        });
        close_cwd(cwd);
        assert!(kill(id, libc::SIGSTOP));
        // Expire the offer without a three-second wall-clock sleep.
        ST.with_borrow_mut(|s| s.procs.get_mut(&id).unwrap().offer.as_mut().unwrap().deadline = Instant::now());
        assert!(sys::wait(0).procs.contains(&Event::Prepared(id, false)));
        assert!(!write(id, b"go\n").unwrap());
        let (out, err, exit) = finish(id, LONG);
        assert_eq!(exit.group_complete, Some(true));
        assert!(exit.error.as_deref().is_some_and(|e| e.contains("did not become ready")));
        assert!(!out.contains('\x01') && err.is_empty() && !dir.join("released").exists());
    }

    #[test]
    fn compile_directory_rejects_rebinding_and_child_uses_descriptor_after_preflight() {
        let _g = serial();
        let root = PinTestDir::new();
        let dir = root.0.canonicalize().unwrap().join("work");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("marker"), "original").unwrap();
        let id = open_cwd(&dir, &dir).unwrap();
        let reader = || spawn(Spec {
            argv: vec!["cat".into(), "marker".into()], cwd_handle: Some(id), ..Spec::default()
        });
        let (out, err, exit) = finish(reader().unwrap(), LONG);
        assert_eq!(exit.code, Some(0), "{err}"); assert_eq!(out, "original");
        let mut cmd = Command::new(test_shell());
        cmd.args(["-c", "cat marker"]);
        configure_cwd(&mut cmd, id).unwrap();
        std::fs::rename(&dir, root.0.join("old")).unwrap();
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("marker"), "replacement").unwrap();
        assert!(reader().is_err());
        close_cwd(id);
        assert!(configure_cwd(&mut Command::new(test_shell()), id).is_err());
        let result = cmd.output().unwrap();
        assert!(result.status.success()); assert_eq!(result.stdout, b"original");
    }

    pub(super) fn test_shell() -> PathBuf {
        std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|dir| dir.join("sh"))
            .find(|path| path.is_file())
            .unwrap()
            .canonicalize()
            .unwrap()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reviewed_launch_uses_the_opened_executable_and_cwd_after_replace() {
        let _g = serial();
        let root = PinTestDir::new();
        let exe = root.0.join("reviewed");
        let cwd = root.0.join("work");
        // A parallel fork could inherit the writable fd from an in-process copy and
        // hold it until exec, causing ETXTBSY even after our thread closed its copy.
        let installed = Command::new("install")
            .args(["-m", "700"])
            .arg(test_shell())
            .arg(&exe)
            .status()
            .unwrap();
        assert!(installed.success(), "installing reviewed executable: {installed}");
        std::fs::create_dir(&cwd).unwrap();
        std::fs::write(cwd.join("marker"), b"").unwrap();
        let pin = PathStamps {
            executable: sys::file_stamp(&exe).unwrap(),
            cwd: sys::directory_stamp(&cwd).unwrap(),
        };
        let opened = PinnedPaths::open(exe.as_os_str(), Some(cwd.as_os_str()), &pin).unwrap();

        std::fs::rename(&cwd, root.0.join("original-work")).unwrap();
        std::fs::create_dir(&cwd).unwrap();
        assert!(PinnedPaths::open(exe.as_os_str(), Some(cwd.as_os_str()), &pin).is_err());
        std::fs::rename(&exe, root.0.join("original-executable")).unwrap();
        std::fs::write(&exe, b"\0").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(sys::open_process_path(&exe, &pin.executable, false).is_err());

        let command = format!(
            r#"test -f marker && test ! -e /proc/self/fd/{} && test ! -e /proc/self/fd/{} && printf '%s\n' "$0" "$EDWIN_PIN_TEST""#,
            opened.executable.as_raw_fd(), opened.cwd.as_raw_fd(),
        );
        let id = spawn_opened(
            Spec {
                argv: vec![exe.clone().into_os_string(), "-c".into(), command.into()],
                cwd: Some(cwd.into_os_string()),
                pin: Some(pin),
                clear_env: true,
                env: vec![("EDWIN_PIN_TEST".into(), Some("literal value".into()))],
                timeout: Some(LONG),
                ..Spec::default()
            },
            Some(opened),
        )
        .unwrap();
        let (out, err, exit) = finish(id, LONG);
        assert_eq!(exit.code, Some(0), "{err}");
        assert_eq!(out, format!("{}\nliteral value\n", exe.display()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reviewed_launch_refuses_shebang_instead_of_leaking_descriptors() {
        let _g = serial();
        let root = PinTestDir::new();
        let exe = root.0.join("script");
        let shell = test_shell();
        std::fs::write(&exe, format!("#!{}\nexit 0\n", shell.display())).unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        let error = spawn(Spec {
            argv: vec![exe.clone().into_os_string()],
            cwd: Some(root.0.clone().into_os_string()),
            pin: Some(PathStamps {
                executable: sys::file_stamp(&exe).unwrap(),
                cwd: sys::directory_stamp(&root.0).unwrap(),
            }),
            ..Spec::default()
        }).unwrap_err();
        assert!(error.contains("approve its native interpreter"), "{error}");
        assert_eq!(count(), 0);
        let id = run(&[exe.to_str().unwrap()], |_| {});
        assert_eq!(finish(id, LONG).2.code, Some(0));
    }

    #[test]
    fn error_status_cwd_env_and_merge() {
        let _g = serial();
        let id = run(&["ls", "/no/such/dir"], |_| {});
        let (out, err, x) = finish(id, LONG);
        assert_eq!(out, "");
        assert!(err.contains("/no/such/dir"), "{err}");
        #[cfg(target_os = "linux")]
        assert_eq!(x.code, Some(2));
        #[cfg(target_os = "macos")]
        assert_eq!(x.code, Some(1));
        let id = run(&["pwd"], |s| s.cwd = Some("/".into()));
        assert_eq!(finish(id, LONG).0, "/\n");
        std::env::set_var("EDWIN_PROC_TEST_GONE", "1");
        let id = run(&["env"], |s| {
            s.env = vec![
                ("EDWIN_PROC_TEST".into(), Some("a b".into())),
                ("EDWIN_PROC_TEST_GONE".into(), None),
            ]
        });
        let out = finish(id, LONG).0;
        assert!(out.lines().any(|l| l == "EDWIN_PROC_TEST=a b"), "{out}");
        assert!(!out.contains("EDWIN_PROC_TEST_GONE"), "{out}");
        let inherited_path = std::env::var_os("PATH").unwrap();
        let env = std::env::split_paths(&inherited_path).map(|dir| dir.join("env"))
            .find(|path| path.is_file()).unwrap();
        let id = run(&[env.to_str().unwrap()], |s| {
            s.clear_env = true;
            s.env = vec![("EDWIN_PROC_TEST".into(), Some("only this".into()))];
        });
        assert_eq!(finish(id, LONG).0, "EDWIN_PROC_TEST=only this\n");
        let id = run(&["ls", "/dev", "/no/such/dir"], |s| s.merge = true);
        let (out, err, _) = finish(id, LONG);
        assert!(
            out.contains("/no/such/dir") && out.lines().any(|line| line == "null"),
            "{out}"
        );
        assert_eq!(err, "");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn spawn_preserves_os_bytes_in_program_cwd_argv_and_env() {
        use std::os::unix::ffi::OsStringExt;

        let _g = serial();
        let sh = test_shell();
        let root = std::env::temp_dir().join(format!("edwin-proc-raw-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let cwd = root.join(std::ffi::OsStr::from_bytes(b"cwd-\xff"));
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::write(cwd.join("marker"), b"").unwrap();
        let exe = root.join(std::ffi::OsStr::from_bytes(b"sh-\xff"));
        std::os::unix::fs::symlink(sh, &exe).unwrap();
        let raw = OsString::from_vec(vec![0xff]);
        let id = spawn(Spec {
            argv: vec![
                exe.into_os_string(),
                "-c".into(),
                r#"raw=$(printf '\377'); test "$1" = "$raw" && test "$EDWIN_RAW" = "$raw" && test -f marker"#.into(),
                "sh".into(),
                raw.clone(),
            ],
            cwd: Some(cwd.into_os_string()),
            env: vec![("EDWIN_RAW".into(), Some(raw.clone()))],
            ..Spec::default()
        }).unwrap();
        assert_eq!(list()[0].2.last(), Some(&raw));
        let (_, err, exit) = finish(id, LONG);
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(exit.code, Some(0), "{err}");
    }

    #[test]
    fn a_program_that_cannot_run_is_refused_at_once() {
        let _g = serial();
        let e = spawn(Spec {
            argv: vec!["edwin-no-such-program".into()],
            ..Spec::default()
        })
        .unwrap_err();
        assert!(e.starts_with("cannot run edwin-no-such-program: "), "{e}");
        let e = spawn(Spec {
            argv: vec!["pwd".into()],
            cwd: Some("/no/such/dir".into()),
            ..Spec::default()
        })
        .unwrap_err();
        assert!(e.contains("No such file or directory"), "{e}");
        assert!(spawn(Spec::default()).is_err());
        let bad = Spec {
            argv: vec!["env".into()],
            env: vec![("A=B".into(), Some("c".into()))],
            ..Spec::default()
        };
        assert!(spawn(bad).is_err());
        assert_eq!(count(), 0);
    }

    #[test]
    fn stdin_is_written_as_the_child_takes_it_and_closed() {
        let _g = serial();
        let id = run(&["cat"], |_| {});
        assert!(write(id, b"line one\n").unwrap());
        // Queue the entire write without flushing bytes to a pipe. The event loop will drain it.
        let big = vec![b'x'; 8 << 20];
        assert!(write(id, &big).unwrap());
        ST.with(|st| assert_eq!(st.borrow().procs[&id].inq.len(), 9 + big.len()));
        close_stdin(id);
        assert!(!write(id, b"late").unwrap());
        let (out, _, x) = finish(id, LONG);
        assert_eq!(x.code, Some(0));
        assert_eq!(out.len(), 9 + (8 << 20));
        assert!(out.starts_with("line one\nxxx"));
    }

    #[test]
    fn kill_ends_the_child_and_what_it_started() {
        let _g = serial();
        for pty in [None, Some([80, 24])] {
            // sh is the child here only to start a grandchild; the argv is still one program and its arguments.
            let id = run(&["sh", "-c", "sleep 30 & echo $!; wait"], |s| s.pty = pty);
            let gpid = read_pid(id);
            let pid = list()[0].1;
            assert_eq!(list()[0].2, ["sh", "-c", "sleep 30 & echo $!; wait"].map(OsString::from));
            assert!(kill(id, signal_number("TERM").unwrap()));
            let (_, _, x) = finish(id, LONG);
            assert_eq!(x.code, None);
            assert_eq!(x.signal.as_deref(), Some("TERM"));
            assert_eq!(x.signal_number, Some(libc::SIGTERM));
            assert!(reaped(pid));
            assert_stopped(gpid);
            // Reaped: no signal reaches the pid again.
            assert!(!kill(id, libc::SIGKILL));
        }
    }

    #[test]
    fn the_65th_spawn_is_refused() {
        let _g = serial();
        let ids: Vec<u32> = (0..MAX_CHILDREN)
            .map(|_| run(&["sleep", "30"], |_| {}))
            .collect();
        let e = spawn(Spec {
            argv: vec!["true".into()],
            ..Spec::default()
        })
        .unwrap_err();
        assert!(e.contains("too many processes"), "{e}");
        let pids: Vec<u32> = list().iter().map(|l| l.1).collect();
        kill_all();
        assert_eq!(count(), 0);
        assert!(pids.iter().all(|&p| reaped(p)));
        // Room again once they are gone.
        let id = run(&["true"], |_| {});
        assert_eq!(finish(id, LONG).2.code, Some(0));
        assert!(!ids.contains(&id));
    }

    #[test]
    fn no_zombie_after_exit() {
        let _g = serial();
        let id = run(&["true"], |_| {});
        let pid = list()[0].1;
        let (_, _, x) = finish(id, LONG);
        assert_eq!(x.code, Some(0));
        assert!(reaped(pid));
        assert!(list().is_empty());
        // Nothing left that waitpid could take.
        // SAFETY: waitpid on our own (reaped) child.
        let r = unsafe { libc::waitpid(pid as libc::pid_t, std::ptr::null_mut(), libc::WNOHANG) };
        assert_eq!(r, -1);
    }

    #[test]
    fn the_timeout_fires_and_kill_follows_a_child_that_ignores_term() {
        let _g = serial();
        let id = run(&["sleep", "30"], |s| {
            s.timeout = Some(Duration::from_millis(200))
        });
        assert!(until_deadline().is_some(), "the child timeout must wake the event loop");
        let (_, _, x) = finish(id, LONG);
        assert!(x.timed_out);
        assert_eq!(x.signal.as_deref(), Some("TERM"));
        // Arm this deadline only after the child installed its TERM handler.
        let id = run(&["sh", "-c", "trap '' TERM; printf '%s\\n' $$; exec sleep 30"], |_| {});
        read_pid(id);
        let deadline = Instant::now();
        ST.with(|st| st.borrow_mut().procs.get_mut(&id).unwrap().deadline = Some(deadline));
        service(&[], &[], &mut Vec::new());
        ST.with(|st| {
            let st = st.borrow();
            let p = &st.procs[&id];
            assert!(p.terminating && p.timed_out, "the timeout must first send TERM");
            assert!(p.deadline.is_some_and(|d| d >= deadline + GRACE), "no grace period before KILL");
        });
        let (_, _, x) = finish(id, LONG);
        assert!(x.timed_out);
        assert_eq!(x.signal.as_deref(), Some("KILL"));
    }

    #[test]
    fn timeout_keeps_the_group_after_term_ends_only_the_leader() {
        let _g = serial();
        let id = run(&["sh", "-c", GROUP_WITH_TERM_IGNORED], |s| {
            s.timeout = Some(Duration::from_millis(300));
        });
        let leader = list()[0].1;
        let (out, _, exit) = finish(id, Duration::from_secs(2));
        assert!(exit.timed_out);
        assert_eq!(exit.signal.as_deref(), Some("TERM"));
        assert!(reaped(leader));
        assert_stopped(out.trim().parse().unwrap());
    }

    #[test]
    fn max_bytes_cuts_the_output_and_ends_the_child() {
        let _g = serial();
        for pty in [None, Some([80, 24])] {
            let id = run(&["yes"], |s| {
                s.max_bytes = Some(10_000);
                s.pty = pty;
            });
            let (out, _, x) = finish(id, LONG);
            assert_eq!(out.len(), 10_000);
            assert!(x.truncated);
            assert!(!x.stdout_complete);
            assert_eq!(x.signal.as_deref(), Some("KILL"));
        }
    }

    #[test]
    fn output_that_is_not_utf8_is_an_error_unless_lossy() {
        let _g = serial();
        let id = run(&["printf", "ok\\377\\376 rest"], |_| {});
        let (out, _, x) = finish(id, LONG);
        assert_eq!(out, "ok");
        assert_eq!(x.error.as_deref(), Some("its output is not UTF-8 text"));
        let id = run(&["printf", "ok\\377 rest \\303"], |s| s.lossy = true);
        let (out, _, x) = finish(id, LONG);
        assert_eq!(out, "ok\u{fffd} rest \u{fffd}");
        assert_eq!(
            x,
            Exit {
                code: Some(0),
                stdout_complete: true,
                ..Exit::default()
            }
        );
        // A sequence split between two writes is one character.
        let id = run(
            &["sh", "-c", "printf '\\303'; sleep 0.1; printf '\\251'"],
            |_| {},
        );
        let (out, _, x) = finish(id, LONG);
        assert_eq!(out, "é");
        assert_eq!(x.error, None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_child_inherits_only_its_three_descriptors_and_no_terminal() {
        let _g = serial();
        // A descriptor of ours that is not close-on-exec.
        // SAFETY: open and later close of our own descriptor.
        let fd = unsafe { libc::open(c"/dev/null".as_ptr(), libc::O_RDONLY) };
        assert!(fd > 2);
        let id = run(&["ls", "/proc/self/fd"], |_| {});
        let (out, _, _) = finish(id, LONG);
        unsafe { libc::close(fd) };
        // ls's own descriptor on the directory it reads is the fourth.
        let fds: Vec<&str> = out.lines().collect();
        assert!(fds.len() <= 4 && fds[..3] == ["0", "1", "2"], "{fds:?}");
        // Its own session, so no controlling terminal; SIGPIPE not ignored (bit 13 of SigIgn).
        let id = run(&["cat", "/proc/self/stat", "/proc/self/status"], |_| {});
        let (out, _, _) = finish(id, LONG);
        let stat: Vec<&str> = out
            .lines()
            .next()
            .unwrap()
            .rsplit(") ")
            .next()
            .unwrap()
            .split(' ')
            .collect();
        let (pid, sid, tty) = (out.split(' ').next().unwrap(), stat[3], stat[4]);
        assert_eq!(pid, sid, "the child leads its own session");
        assert_eq!(tty, "0", "no controlling terminal");
        let ign = out
            .lines()
            .find_map(|l| l.strip_prefix("SigIgn:"))
            .unwrap()
            .trim();
        assert_eq!(
            u64::from_str_radix(ign, 16).unwrap() & (1 << 12),
            0,
            "SigIgn {ign}"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_child_inherits_neither_an_unmarked_descriptor_nor_a_terminal() {
        let _g = serial();
        let file = std::fs::File::open("/dev/null").unwrap();
        // SAFETY: duplicate a live descriptor without CLOEXEC. Own the returned descriptor on success.
        let fd = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD, 32) };
        assert!(fd >= 32, "{}", io::Error::last_os_error());
        let inherited = unsafe { OwnedFd::from_raw_fd(fd) };
        let id = run(&["/bin/ls", "/dev/fd"], |_| {});
        let (out, err, exit) = finish(id, LONG);
        assert_eq!(exit.code, Some(0), "{exit:?}; stderr: {err:?}");
        assert!(!out.lines().any(|line| line.parse::<RawFd>().ok() == Some(inherited.as_raw_fd())), "{out}");

        let id = run(&["sh", "-c", "if ( : </dev/tty ) 2>/dev/null; then exit 2; fi"], |_| {});
        let (_, err, exit) = finish(id, LONG);
        assert_eq!(exit.code, Some(0), "{exit:?}; stderr: {err:?}");
    }

    #[test]
    fn kill_all_ends_every_child_within_its_bound() {
        let worker = std::thread::spawn(|| {
            let _g = serial();
            run(&["sleep", "30"], |_| {});
            run(
                &["sh", "-c", "trap '' TERM; while :; do sleep 0.05; done"],
                |_| {},
            );
            let group = run(&["sh", "-c", GROUP_WITH_TERM_IGNORED], |_| {});
            let grandchild = read_pid(group);
            let pids: Vec<u32> = list().iter().map(|l| l.1).collect();
            kill_all();
            assert_eq!(count(), 0);
            assert!(pids.iter().all(|&p| reaped(p)));
            assert_stopped(grandchild);
        });
        let end = Instant::now() + LONG;
        while !worker.is_finished() {
            assert!(Instant::now() < end, "shutdown did not finish");
            std::thread::sleep(Duration::from_millis(10));
        }
        worker.join().unwrap();
    }
}
