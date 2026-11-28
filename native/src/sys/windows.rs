//! The Windows floor: standard file operations and edwind's local named pipes.

use super::{Ready, SSH_PREFIX};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::fs::{self as winfs, FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::ERROR_NO_DATA;
use windows_sys::Win32::Storage::FileSystem::SECURITY_IDENTIFICATION;
use windows_sys::Win32::System::Pipes::{SetNamedPipeHandleState, PIPE_NOWAIT, PIPE_READMODE_BYTE};
use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;

// V8's GN build lists these imports, but rusty_v8 130.0.1 does not emit them.
// Declare them here so both build.rs (the snapshot generator) and edwin link them.
#[link(name = "advapi32")]
extern "C" {}
#[link(name = "ws2_32")]
extern "C" {}

pub const CLIENT_EXE: &str = "edwinclient.exe";
const PIPE_PREFIX: &str = r"\\.\pipe\";
pub const PIPE_POLL_INTERVAL: Duration = Duration::from_millis(10);
const OUTQ_MAX: usize = 64 << 20;

pub fn user_socket() -> Option<String> {
    // UNLEN (256 UTF-16 code units) plus the terminating NUL, included in len on success.
    let mut name = [0u16; 257];
    let mut len = name.len() as u32;
    // SAFETY: len describes the size of the writable buffer.
    if unsafe { GetUserNameW(name.as_mut_ptr(), &mut len) } == 0 {
        return None;
    }
    let name = String::from_utf16(&name[..len as usize - 1]).ok()?;
    Some(format!("{PIPE_PREFIX}edwin-{name}-edit"))
}

pub fn no_daemon(tried: &[String]) -> String {
    if tried.is_empty() {
        "no edwind to attach to: give --socket PIPE or set EDWIN_SOCKET".into()
    } else {
        format!(
            "no edwind answers at {}; start edwind separately",
            tried.join(" or ")
        )
    }
}

pub fn run_daemon(_flag: &str) -> String {
    "starting edwind with --daemon or --fg-daemon is not supported on Windows yet".into()
}

pub fn start_daemon(
    _open: impl Fn(&str) -> Result<(String, u32), String>,
) -> Result<(String, u32), String> {
    Err("starting edwind with -a is not supported on Windows yet".into())
}

pub fn same_dir(p: &str) -> bool {
    match (fs::canonicalize(p), fs::canonicalize(".")) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

pub fn write_file(p: &str, text: &[u8]) -> io::Result<()> {
    let path = Path::new(p);
    let base = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing file name"))?;
    let tmp = path.with_file_name(format!(
        ".{}.edwin-{}~",
        base.to_string_lossy(),
        std::process::id()
    ));
    let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let written = file.write_all(text).and_then(|()| file.sync_all());
    drop(file);

    let result = written.and_then(|()| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub fn append_file(p: &str, text: &[u8]) -> io::Result<()> {
    OpenOptions::new()
        .append(true)
        .create(true)
        .open(p)?
        .write_all(text)
}

pub fn mtime_ms(m: &Metadata) -> f64 {
    // FILETIME counts 100 ns ticks since 1601-01-01.
    (m.last_write_time() / 10_000) as f64 - 11_644_473_600_000.0
}

pub fn mode(m: &Metadata) -> i32 {
    // Display bits only: these describe the read-only attribute, not the Windows ACL.
    let rw = if m.permissions().readonly() {
        0o444
    } else {
        0o666
    };
    rw | if m.is_dir() { 0o111 } else { 0 }
}

pub fn remove_file(p: &str) -> io::Result<()> {
    if fs::symlink_metadata(p)?.file_type().is_symlink_dir() {
        fs::remove_dir(p)
    } else {
        fs::remove_file(p)
    }
}

pub fn mkdirs(p: &str, _mode: u32) -> io::Result<()> {
    // Windows inherits the parent's ACL rather than applying a Unix mode.
    fs::create_dir_all(p)
}

pub fn copy_into(src: &Path, dst: &Path) -> io::Result<()> {
    let m = fs::symlink_metadata(src)?;
    let t = m.file_type();
    if t.is_symlink_dir() {
        winfs::symlink_dir(fs::read_link(src)?, dst)
    } else if t.is_symlink_file() {
        winfs::symlink_file(fs::read_link(src)?, dst)
    } else if t.is_dir() {
        fs::create_dir(dst)?;
        for ent in fs::read_dir(src)? {
            let ent = ent?;
            copy_into(&ent.path(), &dst.join(ent.file_name()))?;
        }
        fs::set_permissions(dst, m.permissions())
    } else if t.is_file() {
        let mut from = File::open(src)?;
        let mut to = OpenOptions::new().write(true).create_new(true).open(dst)?;
        io::copy(&mut from, &mut to)?;
        to.set_permissions(m.permissions())
    } else {
        Err(io::Error::other("Not a file, a link or a directory"))
    }
}

pub fn install_signals() -> Result<(), &'static str> {
    Err("signal handling is not supported on Windows yet")
}

pub fn terminal_available() -> bool {
    false
}

pub fn tty_is_open() -> bool {
    false
}

pub fn tty_open() -> Result<bool, &'static str> {
    Err("terminal raw mode and input are not supported on Windows yet")
}

pub fn tty_close() -> Result<(), &'static str> {
    Err("restoring terminal mode is not supported on Windows yet")
}

pub fn tty_write(_s: &str) -> Result<(), &'static str> {
    Err("terminal output is not supported on Windows yet")
}

pub fn tty_flush() -> Result<(), &'static str> {
    Err("flushing terminal output is not supported on Windows yet")
}

pub fn tty_size() -> Result<(u16, u16), &'static str> {
    Err("terminal size and resize are not supported on Windows yet")
}

pub fn suspend() -> Result<(), &'static str> {
    Err("shell job control is not supported on Windows yet")
}

pub fn flush_out() {
    let _ = io::stdout().flush();
}

#[derive(Default)]
struct Pipes {
    next_id: u32,
    open: HashMap<u32, Pipe>,
    errors: HashMap<u32, String>,
}

thread_local! {
    static PIPES: RefCell<Pipes> = RefCell::new(Pipes::default());
}

struct Pipe {
    file: File,
    input: Vec<u8>,
    output: VecDeque<u8>,
    failed: Option<io::Error>,
}

impl Pipe {
    fn connect(path: &str) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(path)?;
        // SAFETY: file owns a live pipe handle; only the mode is changed.
        let mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
        if unsafe {
            SetNamedPipeHandleState(
                file.as_raw_handle(),
                &mode,
                std::ptr::null(),
                std::ptr::null(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            file,
            input: Vec::new(),
            output: VecDeque::new(),
            failed: None,
        })
    }

    fn send(&mut self, line: &str) -> io::Result<()> {
        if line.len() >= OUTQ_MAX - self.output.len() {
            return Err(io::Error::other("named pipe output queue is full"));
        }
        self.output.extend(line.bytes());
        self.output.push_back(b'\n');
        self.flush()
    }

    fn flush(&mut self) -> io::Result<()> {
        while !self.output.is_empty() {
            let (part, _) = self.output.as_slices();
            let n = self.file.write(part)?;
            if n == 0 {
                break; // Pipe buffer is full; try again on the next poll.
            }
            self.output.drain(..n);
        }
        Ok(())
    }

    fn receive(&mut self) -> io::Result<()> {
        let mut buf = [0u8; 65536];
        loop {
            match self.file.read(&mut buf) {
                Ok(0) => return Err(io::ErrorKind::BrokenPipe.into()),
                Ok(n) => self.input.extend_from_slice(&buf[..n]),
                Err(e) if e.raw_os_error() == Some(ERROR_NO_DATA as i32) => return Ok(()),
                Err(e) => return Err(e),
            }
        }
    }

    fn probe(&mut self, ms: u32) -> Result<(), String> {
        let end = Instant::now() + Duration::from_millis(ms.max(1) as u64);
        self.send(r#"{"t":"ping","rid":"edwin-probe"}"#)
            .map_err(|e| e.to_string())?;
        loop {
            self.flush().map_err(|e| e.to_string())?;
            let received = self.receive();
            if let Some(lf) = self.input.iter().position(|&b| b == b'\n') {
                if self.input.first() != Some(&b'{') {
                    return Err(format!(
                        "not an edwind: {}",
                        String::from_utf8_lossy(&self.input[..lf]).trim()
                    ));
                }
                self.input.drain(..=lf);
                return Ok(());
            }
            received.map_err(|e| e.to_string())?;
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("no answer in {} s", ms / 1000));
            }
            std::thread::sleep(left.min(PIPE_POLL_INTERVAL));
        }
    }
}

pub fn sock_open(path: &str, wait: Option<u32>) -> Result<u32, String> {
    if path.starts_with(SSH_PREFIX) {
        return Err("SSH transport is not supported on Windows yet".into());
    }
    if !path
        .strip_prefix(PIPE_PREFIX)
        .is_some_and(|name| !name.is_empty() && !name.contains(['\\', '\0']))
    {
        return Err(format!("expected a local named pipe ({PIPE_PREFIX}NAME)"));
    }
    let mut pipe = Pipe::connect(path).map_err(|e| e.to_string())?;
    if let Some(ms) = wait {
        pipe.probe(ms)?;
    }
    Ok(PIPES.with(|pipes| {
        let mut pipes = pipes.borrow_mut();
        pipes.next_id += 1;
        let id = pipes.next_id;
        pipes.open.insert(id, pipe);
        id
    }))
}

pub fn sock_send(id: u32, line: &str) -> bool {
    PIPES.with(|pipes| {
        let mut pipes = pipes.borrow_mut();
        let Some(pipe) = pipes.open.get_mut(&id) else {
            return false;
        };
        if pipe.failed.is_some() {
            return false;
        }
        if let Err(e) = pipe.send(line) {
            pipe.failed = Some(e);
            return false;
        }
        true
    })
}

pub fn sock_error(id: u32) -> Option<String> {
    PIPES.with(|pipes| pipes.borrow_mut().errors.remove(&id))
}

pub fn sock_close(id: u32) {
    PIPES.with(|pipes| pipes.borrow_mut().open.remove(&id));
}

pub fn sock_count() -> usize {
    PIPES.with(|pipes| pipes.borrow().open.len())
}

fn poll_pipes() -> Ready {
    let mut ready = Ready::default();
    PIPES.with(|pipes| {
        let Pipes { open, errors, .. } = &mut *pipes.borrow_mut();
        open.retain(|&id, pipe| {
            let result = match pipe.failed.take() {
                Some(e) => Err(e),
                None => pipe.flush().and_then(|()| pipe.receive()),
            };
            if let Some(lf) = pipe.input.iter().rposition(|&b| b == b'\n') {
                for line in pipe.input[..lf].split(|&b| b == b'\n') {
                    ready
                        .socket_lines
                        .push((id, Some(String::from_utf8_lossy(line).into_owned())));
                }
                pipe.input.drain(..=lf);
            }
            if let Err(e) = result {
                if e.kind() != io::ErrorKind::BrokenPipe {
                    errors.insert(id, e.to_string());
                }
                ready.socket_lines.push((id, None));
                return false;
            }
            true
        });
    });
    ready
}

pub fn wait(timeout: i32) -> Ready {
    let end = (timeout >= 0).then(|| Instant::now() + Duration::from_millis(timeout as u64));
    loop {
        let ready = poll_pipes();
        if !ready.socket_lines.is_empty() || timeout == 0 {
            return ready;
        }
        let left = end.map(|t| t.saturating_duration_since(Instant::now()));
        if left.is_some_and(|d| d.is_zero()) {
            return ready;
        }
        if sock_count() == 0 {
            if let Some(left) = left {
                std::thread::sleep(left);
            }
            return ready;
        }
        std::thread::sleep(left.map_or(PIPE_POLL_INTERVAL, |d| d.min(PIPE_POLL_INTERVAL)));
    }
}
