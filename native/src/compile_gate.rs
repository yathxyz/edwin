//! A held compile runs only a trusted gate with an empty environment. An inherited
//! socket binds its launch record to this child. Stdin carries only the release.

use super::{environment, Spec, ST};
use rustix::fs::{accessat, statat, Access, AtFlags, FileType};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
#[cfg(target_os = "linux")]
use std::os::fd::AsFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;
#[cfg(target_os = "linux")]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[cfg(target_os = "linux")]
pub(crate) const MODE: &str = "--edwin-compile-gate";
pub(super) const GO: &[u8; 3] = b"go\n";
const READY: u8 = 1;
// A second independent bound on decoding, even if the helper was invoked from a terminal.
const MAX_RECORD: usize = 2 << 20;
const MAX_COMMAND: usize = 4 * 16384; // up to four OS bytes per editor character

pub(super) struct Offer {
    wire: UnixStream,
    record: Vec<u8>,
    sent: usize,
    pub(super) deadline: Instant,
}

impl Offer {
    pub(super) fn bind(cmd: &mut Command, record: Vec<u8>) -> io::Result<Self> {
        let (wire, child) = UnixStream::pair()?;
        wire.set_nonblocking(true)?;
        // A compile always merges stderr into stdout. Lend the helper descriptor 2 for
        // its private offer; it restores the merge before acknowledging readiness.
        cmd.stderr(Stdio::from(OwnedFd::from(child)));
        Ok(Self { wire, record, sent: 0, deadline: Instant::now() + Duration::from_secs(3) })
    }

    pub(super) fn poll(&self) -> (RawFd, i16) {
        (self.wire.as_raw_fd(), if self.sent < self.record.len() { libc::POLLOUT } else { libc::POLLIN })
    }

    // At most one nonblocking transfer per editor turn, even for an ARG_MAX-sized record.
    // Only the helper's private socket can produce readiness; no part of it is output.
    pub(super) fn advance(&mut self) -> io::Result<bool> {
        if Instant::now() >= self.deadline { return Err(io::ErrorKind::TimedOut.into()) }
        if self.sent < self.record.len() {
            let end = (self.sent + super::CHUNK).min(self.record.len());
            let n = self.wire.write(&self.record[self.sent..end])?;
            if n == 0 { return Err(io::ErrorKind::WriteZero.into()) }
            self.sent += n;
            if self.sent == self.record.len() { self.wire.shutdown(Shutdown::Write)?; }
            return Ok(false);
        }
        let mut ack = [0];
        if self.wire.read(&mut ack)? != 1 || ack[0] != READY { return Err(invalid()) }
        Ok(true)
    }
}

fn find_shell(cwd: &File, path: &OsStr) -> io::Result<PathBuf> {
    let mut denied = false;
    for dir in std::env::split_paths(path) {
        // A slash is essential even for an empty PATH component: exec must not search again.
        let shell = if dir.as_os_str().is_empty() { Path::new(".") } else { &dir }.join("sh");
        let regular = match statat(cwd, &shell, AtFlags::empty()) {
            Ok(st) => FileType::from_raw_mode(st.st_mode) == FileType::RegularFile,
            Err(rustix::io::Errno::NOENT | rustix::io::Errno::NOTDIR) => continue,
            Err(rustix::io::Errno::ACCESS) => { denied = true; continue }
            Err(e) => return Err(e.into()),
        };
        if regular {
            match accessat(cwd, &shell, Access::EXEC_OK, AtFlags::EACCESS) {
                Ok(()) => return Ok(shell),
                Err(rustix::io::Errno::NOENT | rustix::io::Errno::NOTDIR) => continue,
                Err(rustix::io::Errno::ACCESS) => (),
                Err(e) => return Err(e.into()),
            }
        }
        denied = true;
    }
    Err(io::Error::from_raw_os_error(if denied { libc::EACCES } else { libc::ENOENT }))
}

fn invalid() -> io::Error { io::Error::other("invalid compile launch record") }
fn too_large() -> io::Error { io::Error::from_raw_os_error(libc::E2BIG) }

pub(super) fn prepare(spec: &Spec) -> io::Result<(Command, Vec<u8>)> {
    let [program, option, command] = spec.argv.as_slice() else { return Err(invalid()) };
    let cwd = spec.cwd_handle.ok_or_else(invalid)?;
    if program != "sh" || option != "-c" || command.as_bytes().trim_ascii().is_empty() || command.len() > MAX_COMMAND ||
        spec.cwd.is_some() || spec.pty.is_some() || spec.raw_stdout ||
        spec.clear_env || !spec.merge || !spec.lossy || !spec.wait_group || spec.max_bytes.is_some() || spec.timeout.is_some() {
        return Err(io::Error::other("startGate requires a checked non-interactive compile"));
    }
    let env = environment(spec);
    let path = env.get(OsStr::new("PATH")).map_or(OsStr::new("/bin:/usr/bin"), |v| v.as_ref());
    // Check bounds before PATH lookup and before allocating the serialized record. The kernel
    // charges argv/env pointers against ARG_MAX as well as (NUL-terminated) string bytes.
    let arg_max = unsafe { libc::sysconf(libc::_SC_ARG_MAX) };
    #[cfg(target_os = "linux")]
    let string_max = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } * 32; // Linux MAX_ARG_STRLEN
    let mut bytes = command.len() + 1;
    for (k, v) in &env {
        if k.is_empty() || k.as_bytes().contains(&b'=') || k.as_bytes().contains(&0) || v.as_bytes().contains(&0) { return Err(invalid()) }
        let field = k.len() + v.len() + 2; // key, '=', value, NUL
        #[cfg(target_os = "linux")]
        if field as i64 > string_max as i64 { return Err(too_large()) }
        bytes = bytes.checked_add(field).filter(|n| *n <= MAX_RECORD).ok_or_else(too_large)?;
    }
    if command.as_bytes().contains(&0) { return Err(invalid()) }
    let shell = ST.with_borrow(|st| {
        let pin = st.cwds.get(&cwd).ok_or_else(|| io::Error::other("closed compile directory"))?;
        find_shell(&pin.file, path)
    })?;
    bytes += shell.as_os_str().len() + 1;
    if bytes > MAX_RECORD || (bytes + 6 + (5 + env.len()) * size_of::<usize>()) as i64 > arg_max as i64 { return Err(too_large()) }

    // OS bytes, not UTF-8/JSON: the bridge also accepts Unix surrogateescaped names. The
    // validated shape encodes argv[0..2] implicitly; the original command is one literal arg.
    let mut record = Vec::with_capacity(4 + bytes);
    record.extend_from_slice(&(bytes as u32).to_be_bytes());
    for s in [shell.as_os_str(), command] {
        record.extend_from_slice(s.as_bytes()); record.push(0);
    }
    for (k, v) in env {
        record.extend_from_slice(k.as_bytes()); record.push(b'=');
        record.extend_from_slice(v.as_bytes()); record.push(0);
    }
    Ok((runner(), record))
}

#[cfg(target_os = "macos")]
fn runner() -> Command {
    // Darwin has no /proc/self/exe. Never reopen Edwin's mutable pathname. The
    // interpreter is on the sealed system volume; if absent, spawn itself fails.
    perl_runner(Path::new("/usr/bin/perl"))
}

#[cfg(any(target_os = "macos", test))]
fn perl_runner(interpreter: &Path) -> Command {
    let mut cmd = Command::new(interpreter);
    cmd.env_clear().args(["-f", "-e", include_str!("compile_gate.pl"), "--"])
        .arg(MAX_RECORD.to_string()).arg(MAX_COMMAND.to_string())
        .arg(OsStr::from_bytes(&[READY])).arg(OsStr::from_bytes(GO));
    cmd
}

#[cfg(target_os = "linux")]
fn runner() -> Command {
    // The kernel resolves the running image, not argv[0], PATH, or a replaceable filename.
    let mut cmd = Command::new("/proc/self/exe");
    cmd.env_clear();
    #[cfg(not(test))]
    cmd.arg(MODE);
    #[cfg(test)] // libtest replaces main; exercise the same runner through its test entry.
    cmd.args(["--exact", "proc::compile_gate::test_entry", "--ignored"]);
    cmd
}

#[cfg(target_os = "linux")]
fn offered(wire: &mut UnixStream) -> io::Result<Command> {
    let mut len = [0; 4];
    wire.read_exact(&mut len)?;
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 || len > MAX_RECORD { return Err(invalid()) }
    let mut record = vec![0; len];
    wire.read_exact(&mut record)?;
    if wire.read(&mut [0])? != 0 { return Err(invalid()) }
    let mut fields = record.strip_suffix(&[0]).ok_or_else(invalid)?.split(|&b| b == 0);
    let shell = Path::new(OsStr::from_bytes(fields.next().ok_or_else(invalid)?));
    let command = fields.next().filter(|s| !s.is_empty() && s.len() <= MAX_COMMAND).ok_or_else(invalid)?;
    if shell.file_name() != Some(OsStr::new("sh")) || !shell.as_os_str().as_bytes().contains(&b'/') { return Err(invalid()) }
    let mut cmd = Command::new(shell);
    cmd.arg0("sh").arg("-c").arg(OsStr::from_bytes(command)).env_clear().stdin(Stdio::null());
    for field in fields {
        let eq = field.iter().position(|&b| b == b'=').filter(|i| *i != 0).ok_or_else(invalid)?;
        cmd.env(OsStr::from_bytes(&field[..eq]), OsStr::from_bytes(&field[eq+1..]));
    }
    Ok(cmd)
}

#[cfg(target_os = "linux")]
fn approved() -> io::Result<Command> {
    let mut wire = UnixStream::from(io::stderr().as_fd().try_clone_to_owned()?);
    wire.peer_addr()?; // An ordinary Ed.proc launch has pipes or a PTY, never an offer socket.
    let cmd = offered(&mut wire)?;
    let mut input = File::from(io::stdin().as_fd().try_clone_to_owned()?);
    // SAFETY: restore the compile's merged descriptors; wire owns a CLOEXEC duplicate.
    if unsafe { libc::dup2(libc::STDOUT_FILENO, libc::STDERR_FILENO) } < 0 { return Err(io::Error::last_os_error()) }
    wire.write_all(&[READY])?;
    drop(wire);
    // The release is committed by closing the pipe after the three fixed bytes.
    let mut go = [0; 3];
    input.read_exact(&mut go)?;
    if &go != GO || input.read(&mut [0])? != 0 { return Err(invalid()) }
    Ok(cmd)
}

#[cfg(target_os = "linux")]
pub(crate) fn run() -> i32 {
    let Ok(mut cmd) = approved() else { return 125 };
    let e = cmd.exec();
    eprintln!("edwin: cannot run sh: {e}");
    if e.kind() == io::ErrorKind::NotFound { 127 } else { 126 }
}

#[cfg(all(test, target_os = "linux"))]
#[test]
#[ignore = "entry for the compile-gate child, not a standalone test"]
fn test_entry() {
    if std::env::args().nth(1).as_deref() == Some("--exact") { std::process::exit(run()) }
}

#[cfg(test)]
#[path = "compile_gate_tests.rs"]
mod tests;
