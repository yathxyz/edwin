//! The Unix floor: the terminal (/dev/tty in raw mode), signals through a self-pipe, edwind's sockets (a remote
//! edwind's through ssh), and one poll(2) over all of them and the child processes' pipes (proc.rs).

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io::{Error, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::OsStringExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::Instant;

use super::{Ready, ssh_spec, utf8_prefix_len};

pub const CLIENT_EXE: &str = "edwinclient";

/// Signal a process group whose leader we have not yet reaped.
pub(crate) fn signal_process_group(pid: u32, signal: libc::c_int) -> bool {
    // SAFETY: killpg does not access any caller memory.
    unsafe { libc::killpg(pid as libc::pid_t, signal) == 0 }
}

/// Detach from the terminal and pass only standard IO. Interactive editor
/// children die with Edwin; an external opener has an independent lifetime.
#[cfg(target_os = "linux")]
pub(crate) fn configure_child_session(command: &mut std::process::Command, kill_with_parent: bool) {
    use std::os::unix::process::CommandExt;
    // SAFETY: read the parent pid before forking; the pre-exec hook makes no allocations.
    let parent = kill_with_parent.then(|| unsafe { libc::getpid() });
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if let Some(parent) = parent {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                if libc::getppid() != parent {
                    return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
                }
            }
            // SIG_IGN would otherwise persist after exec. Mark, rather than close, the rest of
            // the descriptors so Rust's own close-on-exec pipe can still report an exec failure.
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
            if libc::close_range(3, u32::MAX, libc::CLOSE_RANGE_CLOEXEC as i32) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

/// Darwin has no close_range(CLOEXEC). Inspect the fork child's own descriptor table, including
/// descriptors opened by other threads before fork and descriptors above a lowered soft limit.
#[cfg(target_os = "macos")]
pub(crate) fn configure_child_session(command: &mut std::process::Command) -> std::io::Result<()> {
    use std::io::Error;
    use std::os::unix::process::CommandExt;

    // Darwin's libproc proc_pidinfo wraps the proc_info syscall. A null buffer estimates the
    // size in bytes; allocate before fork, with room for new descriptors including Rust's
    // exec-error pipe. The child fails closed if the table has grown past this budget.
    let size = unsafe {
        libc::proc_pidinfo(libc::getpid(), libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0)
    };
    if size <= 0 {
        return Err(Error::last_os_error());
    }
    let entry = libc::PROC_PIDLISTFD_SIZE;
    let count = size / entry + 32;
    let bytes = count.checked_mul(entry).ok_or_else(|| Error::from_raw_os_error(libc::EMFILE))?;
    let mut fds = Vec::<libc::proc_fdinfo>::with_capacity(count as usize);
    // SAFETY: the hook uses only async-signal-safe operations and the libproc syscall wrapper
    // with an already allocated, correctly aligned buffer. Keep Rust's own exec-error pipe
    // open until exec (mark it CLOEXEC along with all the other non-stdio descriptors).
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(Error::last_os_error());
            }
            libc::signal(libc::SIGPIPE, libc::SIG_DFL);
            let n = libc::proc_pidinfo(
                libc::getpid(), libc::PROC_PIDLISTFDS, 0, fds.as_mut_ptr().cast(), bytes,
            );
            if n <= 0 {
                return Err(Error::last_os_error());
            }
            if n >= bytes || n % entry != 0 {
                return Err(Error::from_raw_os_error(libc::EMFILE));
            }
            for fd in std::slice::from_raw_parts(fds.as_ptr(), (n / entry) as usize) {
                if fd.proc_fd >= 3 && libc::fcntl(fd.proc_fd, libc::F_SETFD, libc::FD_CLOEXEC) < 0 {
                    return Err(Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    Ok(())
}

/// `--daemon` and `--fg-daemon` run edwin-daemon, `--web` edwin-web-local, in place of this program.
pub fn run_daemon(flag: &str) -> String {
    use std::os::unix::process::CommandExt;

    let name = if flag == "--web" { "edwin-web-local" } else { "edwin-daemon" };
    match beside(name) {
        Some(d) => {
            let mut cmd = std::process::Command::new(d);
            if flag == "--fg-daemon" {
                cmd.arg("--fg");
            }
            // The rest of the line, checked by the program before it starts anything.
            cmd.args(std::env::args_os().skip(2));
            let err = cmd.exec();
            format!("cannot start {name}: {err}")
        }
        None => {
            format!("{flag} needs {name} beside edwin (the Nix package installs it with edwind)")
        }
    }
}

/// NAME beside this program (the real file: a link named edwinclient leads here too).
fn beside(name: &str) -> Option<PathBuf> {
    std::env::current_exe()
        .ok()
        .and_then(|e| Some(e.parent()?.join(name)))
        .filter(|d| d.exists())
}

/// The socket of the user's own edwind (`edwin --daemon`): $XDG_RUNTIME_DIR/edwin/edit.sock.
pub fn user_socket() -> Option<OsString> {
    std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|d| !d.is_empty())
        .map(|d| Path::new(&d).join("edwin/edit.sock").into_os_string())
}

pub fn no_daemon(tried: &[OsString]) -> String {
    if tried.is_empty() {
        "no edwind to attach to: neither EDWIN_SOCKET nor XDG_RUNTIME_DIR is set; check --socket or EDWIN_SOCKET. Use `edwin` standalone".into()
    } else {
        format!(
            "no edwind answers at {}; check --socket or EDWIN_SOCKET. Use `edwin` standalone",
            tried.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>().join(" or ")
        )
    }
}

pub fn start_daemon(
    open: impl Fn(&OsStr) -> Result<(OsString, u32), String>,
) -> Result<(OsString, u32), String> {
    // -a: the user's own edwind, started as `edwin --daemon` starts it (it outlives the frame).
    let sock = user_socket().ok_or("-a needs XDG_RUNTIME_DIR for the daemon's socket")?;
    let daemon = beside("edwin-daemon")
        .ok_or("-a needs edwin-daemon beside the edwin program (the Nix package installs it)")?;
    match std::process::Command::new(daemon)
        .stdin(std::process::Stdio::null())
        .status()
    {
        Ok(st) if st.success() => {}
        // It refuses when an edwind already answers there: one another edwinclient -a started meanwhile.
        Ok(st) => return open(&sock).map_err(|_| format!("edwin-daemon failed ({st})")),
        Err(e) => return Err(format!("cannot run edwin-daemon: {e}")),
    }
    let end = Instant::now() + std::time::Duration::from_secs(10);
    while Instant::now() < end {
        if let Ok(c) = open(&sock) {
            return Ok(c);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    Err(format!(
        "the edwind -a started did not answer on {} (its log: ~/.local/state/edwin/edwind.log)",
        sock.to_string_lossy()
    ))
}

pub fn terminal_available() -> bool {
    // The terminal program draws on /dev/tty, whatever the standard descriptors are, so that decides.
    // SAFETY: open and close of a constant path.
    unsafe {
        let fd = libc::open(
            c"/dev/tty".as_ptr(),
            libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC,
        );
        fd >= 0 && libc::close(fd) == 0
    }
}

/// $PWD keeps the user's spelling of the directory (through symlinks), when it still names where we are.
pub fn same_dir(p: &Path) -> bool {
    match (std::fs::metadata(p), std::fs::metadata(".")) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

/// Watch file contents and identity, not metadata-only changes such as a Dired rename.
pub fn file_stamp(p: &Path) -> Option<String> {
    let m = std::fs::metadata(p).ok()?;
    m.is_file().then(|| stamp(&m))
}

pub fn directory_stamp(p: &Path) -> Option<String> {
    let m = std::fs::symlink_metadata(p).ok()?;
    m.is_dir().then(|| stamp(&m))
}

pub fn ai_file_identity(path: &Path, directory: bool) -> Option<String> {
    let m = std::fs::metadata(path).ok()?;
    (if directory { m.is_dir() } else { m.is_file() }).then(|| format!("{}:{}", m.dev(), m.ino()))
}

pub(super) fn stamp(m: &std::fs::Metadata) -> String {
    format!("{}:{}:{}:{}:{}", m.dev(), m.ino(), m.len(), m.mtime(), m.mtime_nsec())
}

/// Open without reading, then compare the stamp of the actual object that will be used by the child.
#[cfg(target_os = "linux")]
pub(crate) fn open_process_path(
    path: &Path,
    expected: &str,
    directory: bool,
) -> std::io::Result<std::fs::File> {
    use std::io::{Error, ErrorKind};
    use std::os::fd::FromRawFd;

    if !path.is_absolute() {
        return Err(Error::new(ErrorKind::InvalidInput, "expected an absolute path"));
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW | if directory { libc::O_DIRECTORY } else { 0 })
        .open(path)?;
    let st = file.metadata()?;
    let expected_kind = if directory { st.is_dir() } else { st.is_file() && st.mode() & 0o111 != 0 };
    if !expected_kind || stamp(&st) != expected {
        return Err(Error::new(ErrorKind::InvalidData, "reviewed path changed"));
    }
    if file.as_raw_fd() >= 3 {
        return Ok(file);
    }
    // Do not let Command's child-side standard I/O setup overwrite the pinned descriptor.
    // SAFETY: fcntl duplicates the live descriptor; on success the new descriptor is ours.
    let fd = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 3) };
    if fd < 0 {
        return Err(Error::last_os_error());
    }
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

pub fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
        _ => false,
    }
}

pub fn file_revision(file: &std::fs::File) -> std::io::Result<String> {
    Ok(revision(&file.metadata()?))
}

/// Validate the read and get its stamp from the same snapshot of the opened file.
pub fn file_stamp_if_revision(file: &std::fs::File, expected: &str) -> std::io::Result<Option<String>> {
    let m = file.metadata()?;
    Ok((revision(&m) == expected).then(|| stamp(&m)))
}

pub(super) fn revision(m: &std::fs::Metadata) -> String {
    listed_stamp_parts(m.dev(), m.ino(), m.len(), (m.mtime(), m.mtime_nsec()), (m.ctime(), m.ctime_nsec()), false)
}

pub(super) fn listed_stamp_parts(dev: u64, ino: u64, size: u64, (mtime, mn): (i64, i64), (ctime, cn): (i64, i64), dir: bool) -> String {
    if dir { format!("{dev}:{ino}:{ctime}.{cn}") }
    else { format!("{dev}:{ino}:{size}:{mtime}:{mn}:{ctime}:{cn}") }
}

pub fn open_for_read(p: &Path, follow_links: bool) -> std::io::Result<std::fs::File> {
    // Even a path checked by the caller can become a FIFO before open. Never wait for its writer.
    // The caller checks the opened descriptor before reading it.
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY | if follow_links { 0 } else { libc::O_NOFOLLOW })
        .open(p)
}

pub fn require_single_link_file(file: &std::fs::File) -> std::io::Result<()> {
    let m = file.metadata()?;
    if !m.is_file() || m.nlink() != 1 {
        return Err(std::io::Error::other("expected an unaliased regular file"));
    }
    Ok(())
}

pub fn append_file(p: &Path, text: &[u8], single_link: bool) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY | if single_link { libc::O_NOFOLLOW } else { 0 })
        .open(p)?;
    if single_link {
        require_single_link_file(&file)?;
    }
    file.write_all(text)
}

/// Stage an ordinary write in the same directory. Links keep their inode and take already encoded bytes.
pub fn write_file(path: &Path, text: &[u8]) -> std::io::Result<()> {
    write_file_inner(path, text, &[], false)
}

pub fn write_private_state(path: &Path, text: &[u8]) -> std::io::Result<()> {
    write_file_inner(path, text, &[], true)
}

/// Add to a file that write_private_state made. Never creates one.
pub fn append_private_state(path: &Path, text: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY | libc::O_NOFOLLOW)
        .open(path)?;
    require_single_link_file(&file)?;
    file.write_all(text)?;
    file.sync_all()
}

pub(crate) fn write_history_record(path: &Path, prefix: &[u8], tail: &[u8]) -> std::io::Result<()> {
    write_file_inner(path, prefix, tail, false)
}

fn write_file_inner(path: &Path, text: &[u8], tail: &[u8], private: bool) -> std::io::Result<()> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => Some(m),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let in_place = meta.as_ref().is_some_and(|m| m.file_type().is_symlink() || m.nlink() > 1);
    if private && in_place {
        return Err(std::io::Error::other("private state must be an unaliased file"));
    }
    let write_in_place = || -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(meta.as_ref().is_some_and(|m| m.file_type().is_symlink()))
            .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
            .open(path)?;
        if !f.metadata()?.is_file() {
            return Err(std::io::Error::other("not a regular file"));
        }
        f.write_all(text)?;
        f.write_all(tail)?;
        f.set_len(text.len() as u64 + tail.len() as u64)?;
        f.sync_all()
    };
    if in_place {
        return write_in_place();
    }
    if meta.as_ref().is_some_and(|m| !m.is_file()) {
        return Err(std::io::Error::other("not a regular file"));
    }
    let dir = path
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temp_name = OsString::from(".");
    temp_name.push(path.file_name().unwrap_or_default());
    temp_name.push(format!(".edwin-{}~", std::process::id()));
    let tmp = dir.join(temp_name);
    let mode = if private { Some(0o600) } else { meta.as_ref().map(|m| m.permissions().mode() & 0o7777) };
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true)
        .create_new(true)
        .mode(mode.unwrap_or(0o666));
    let mut f = opts.open(&tmp)?;
    let done = (|| {
        f.write_all(text)?;
        f.write_all(tail)?;
        if let Some(m) = mode {
            f.set_permissions(std::fs::Permissions::from_mode(m))?;
        }
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return done;
    }
    if private {
        return std::fs::File::open(dir)?.sync_all();
    }
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

// /etc/timezone is only a hint: the copied TZif file is what libc uses.
fn copied_zone(localtime: &Path, hint: &Path, zoneinfo: &Path) -> Option<String> {
    let name = std::fs::read_to_string(hint).ok()?;
    let name = name.trim();
    if name.split('/').any(|part| matches!(part, "" | "." | "..")) { return None; }
    let rules = std::fs::read(zoneinfo.join(name)).ok()?;
    (std::fs::read(localtime).ok()? == rules).then(|| name.to_owned())
}

/// Named zone used by libc's local calendar. Never substitute today's offset:
/// the same offset can describe different days across a DST transition.
pub fn local_time_zone() -> Option<String> {
    let path = match std::env::var("TZ") {
        Ok(tz) => {
            let tz = tz.strip_prefix(':').unwrap_or(&tz);
            if tz.is_empty() { return Some("UTC".into()); }
            if !tz.starts_with('/') { return Some(tz.to_owned()); }
            PathBuf::from(tz)
        }
        Err(std::env::VarError::NotPresent) => PathBuf::from("/etc/localtime"),
        Err(_) => return None,
    };
    match path.canonicalize() {
        Ok(real) => {
            if let Some((_, zone)) = real.to_str()?.rsplit_once("/zoneinfo/") {
                return Some(zone.strip_prefix("posix/").or_else(|| zone.strip_prefix("right/")).unwrap_or(zone).into());
            }
            // Some distributions copy the zone file rather than symlinking it.
            if path != Path::new("/etc/localtime") { return None; }
            copied_zone(&real, Path::new("/etc/timezone"), Path::new("/usr/share/zoneinfo"))
        }
        Err(e) if path == Path::new("/etc/localtime") && e.kind() == std::io::ErrorKind::NotFound => Some("UTC".into()),
        Err(_) => None,
    }
}

pub fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    m.mtime() as f64 * 1000.0 + (m.mtime_nsec() / 1_000_000) as f64
}

pub fn mode(m: &std::fs::Metadata) -> i32 {
    (m.mode() & 0o7777) as i32
}

pub fn remove_file(p: &Path) -> std::io::Result<()> {
    std::fs::remove_file(p)
}

pub fn mkdirs(p: &Path, mode: u32) -> std::io::Result<()> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(mode)
        .create(p)
}

/// Copy a file, a symbolic link (as a link) or a directory with everything in it; a socket, a device or a pipe
/// is refused.
pub fn copy_into(src: &Path, dst: &Path) -> std::io::Result<()> {
    publish_copy(dst, |part| copy_entry(src, part))
}

/// Copy an open file to the new name `dst`.
pub(super) fn copy_bytes(from: &mut std::fs::File, dst: &Path, mode: u32) -> std::io::Result<()> {
    publish_copy(dst, |part| copy_file(from, part, mode))
}

/// Make a copy under a name of its own beside `dst`, which it takes only once it is whole and never from another
/// entry. A copy that fails leaves nothing behind, and nothing of another program's can be in what is removed.
fn publish_copy(dst: &Path, make: impl FnOnce(&Path) -> std::io::Result<()>) -> std::io::Result<()> {
    // Said before the work; take_name has the last word.
    if std::fs::symlink_metadata(dst).is_ok() { return Err(Error::from_raw_os_error(libc::EEXIST)) }
    let random = getrandom::u64().map_err(|e| Error::other(e.to_string()))?;
    let part = dst.with_file_name(super::checked::stage_name(random));
    let copied = make(&part).and_then(|()| match rename_new(&part, dst) {
        Err(e) if matches!(e.raw_os_error(), Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP)) => take_name(&part, dst),
        renamed => renamed,
    });
    if copied.is_err() { let _ = remove_copy(&part); }
    copied
}

fn copy_entry(src: &Path, dst: &Path) -> std::io::Result<()> {
    let m = std::fs::symlink_metadata(src)?;
    let t = m.file_type();
    if t.is_symlink() {
        std::os::unix::fs::symlink(std::fs::read_link(src)?, dst)
    } else if t.is_dir() {
        // Writable while it is filled; the source's permissions once it is.
        std::fs::DirBuilder::new().mode(0o700).create(dst)?;
        for ent in std::fs::read_dir(src)? {
            let ent = ent?;
            copy_entry(&ent.path(), &dst.join(ent.file_name()))?;
        }
        std::fs::set_permissions(dst, std::fs::Permissions::from_mode(m.mode() & 0o777))
    } else if t.is_file() {
        copy_file(&mut std::fs::File::open(src)?, dst, m.mode() & 0o777)
    } else {
        Err(Error::other("Not a file, a link or a directory"))
    }
}

fn copy_file(from: &mut std::fs::File, dst: &Path, mode: u32) -> std::io::Result<()> {
    let mut to = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(dst)?;
    std::io::copy(from, &mut to).map(drop)
}

/// Remove part of a copy, whose directories can have their source's permissions already.
fn remove_copy(path: &Path) -> std::io::Result<()> {
    if !std::fs::symlink_metadata(path)?.is_dir() { return std::fs::remove_file(path) }
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    for ent in std::fs::read_dir(path)? { remove_copy(&ent?.path())?; }
    std::fs::remove_dir(path)
}

/// Rename, but never over another entry.
fn rename_new(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let src = CString::new(src.as_os_str().as_bytes())?;
    let dst = CString::new(dst.as_os_str().as_bytes())?;
    // SAFETY: both names are NUL terminated.
    #[cfg(target_os = "linux")]
    let r = unsafe { libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, src.as_ptr(), libc::AT_FDCWD, dst.as_ptr(), libc::RENAME_NOREPLACE) };
    #[cfg(target_os = "macos")]
    let r = unsafe { libc::renamex_np(src.as_ptr(), dst.as_ptr(), libc::RENAME_EXCL) };
    if r == 0 { Ok(()) } else { Err(Error::last_os_error()) }
}

/// The same on a file system without such a rename (NFS): take the name with an empty entry and replace that.
fn take_name(src: &Path, dst: &Path) -> std::io::Result<()> {
    if std::fs::symlink_metadata(src)?.is_dir() {
        std::fs::create_dir(dst)?; // A directory is never renamed over one that has entries.
    } else {
        std::fs::OpenOptions::new().write(true).create_new(true).open(dst)?;
    }
    std::fs::rename(src, dst)
}

// Linux exposes a pinned directory as a path, so Rust's no-follow recursive removal can use
// it as the parent without resolving any of the directory's original ancestors again.
pub fn dired_stamp(st: &std::fs::Metadata) -> String {
    // Include the directory change time so a newly created directory with a recycled inode
    // cannot validate an old listing. A successful unlink returns the new stamp to Dired.
    listed_stamp_parts(st.dev(), st.ino(), st.len(), (st.mtime(), st.mtime_nsec()), (st.ctime(), st.ctime_nsec()), true)
}

pub fn listed_revision(st: &std::fs::Metadata) -> String {
    if st.is_dir() { dired_stamp(st) } else { revision(st) }
}

#[cfg(target_os = "linux")]
pub fn listed_source(path: &Path, parent: &str, entry: &str) -> std::io::Result<(std::fs::File, PathBuf)> {
    let stale = || Error::other("Listed directory changed; refresh Dired");
    let (fd, anchor, stamp) = dired_directory(path.parent().ok_or_else(stale)?)?;
    let src = anchor.join(path.file_name().ok_or_else(stale)?);
    if stamp != parent || listed_revision(&std::fs::symlink_metadata(&src)?) != entry { return Err(stale()); }
    Ok((fd, src))
}

#[cfg(target_os = "linux")]
pub fn check_listed(path: &Path, parent: &str, entry: &str) -> std::io::Result<()> {
    listed_source(path, parent, entry).map(drop)
}

#[cfg(target_os = "linux")]
pub fn transfer_listed(path: &Path, dst: &Path, parent: &str, entry: &str, copy: bool) -> std::io::Result<()> {
    let (_parent, src) = listed_source(path, parent, entry)?;
    // POSIX rename/unlink commit by name, not inode: the pinned parent cannot be
    // redirected, but a concurrent exchange after the final lstat cannot be ruled out.
    // Never replace a destination that appeared since Dired chose the name.
    if !copy { return rename_new(&src, dst) }
    let m = std::fs::symlink_metadata(&src)?;
    if m.is_symlink() {
        let link = std::fs::read_link(&src)?;
        if listed_revision(&std::fs::symlink_metadata(&src)?) != entry { return Err(Error::other("Listed link changed")); }
        return std::os::unix::fs::symlink(link, dst);
    }
    let mut fd = open_for_read(&src, false)?;
    let m = fd.metadata()?;
    if listed_revision(&m) != entry { return Err(Error::other("Listed directory changed")); }
    if m.is_dir() { return copy_into(&PathBuf::from(format!("/proc/self/fd/{}/.", fd.as_raw_fd())), dst); }
    if !m.is_file() { return Err(Error::other("Not a regular file")); }
    copy_bytes(&mut fd, dst, m.mode() & 0o777)
}

#[cfg(target_os = "linux")]
pub fn dired_directory(path: &Path) -> std::io::Result<(std::fs::File, PathBuf, String)> {
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?;
    let st = handle.metadata()?;
    let anchored = PathBuf::from(format!("/proc/self/fd/{}", handle.as_raw_fd()));
    Ok((handle, anchored, dired_stamp(&st)))
}

#[cfg(target_os = "linux")]
pub fn dired_remove(
    dir: &Path,
    identity: &str,
    name: &Path,
    recursive: bool,
    entry: Option<&str>,
) -> std::io::Result<(bool, String)> {
    let changed = || std::io::Error::other("Listed directory changed; refresh Dired before deleting");
    let (handle, anchor, actual) = dired_directory(dir).map_err(|e| match e.raw_os_error() {
        Some(libc::ENOENT | libc::ENOTDIR | libc::ELOOP) => changed(),
        _ => e,
    })?;
    if actual != identity {
        return Err(changed());
    }
    let path = anchor.join(name);
    let st = std::fs::symlink_metadata(&path)?;
    if entry.is_some_and(|expected| listed_revision(&st) != expected) { return Err(changed()); }
    if !st.is_dir() {
        std::fs::remove_file(path)?;
    } else if recursive {
        // std uses the Unix *at syscalls and never follows symlinks on recursive removal.
        std::fs::remove_dir_all(path)?;
    } else if let Err(e) = std::fs::remove_dir(path) {
        return match e.raw_os_error() {
            Some(libc::ENOTEMPTY | libc::EEXIST) => Ok((false, actual)),
            _ => Err(e),
        };
    }
    Ok((true, dired_stamp(&handle.metadata()?)))
}

struct Tty {
    file: std::fs::File,
    saved: libc::termios,
    raw: bool,
}

struct Sock {
    stream: UnixStream,
    buf: Vec<u8>,
    /// Bytes sent but not yet taken by the peer: written as the socket accepts them (POLLOUT), so a peer that
    /// stops reading never blocks the loop, and lines still reach it whole and in order.
    outq: Vec<u8>,
    /// The ssh carrying a remote edwind's socket, ended with it.
    ssh: Option<Ssh>,
}

struct Ssh {
    child: std::process::Child,
    /// Its standard error, in a file already unlinked: read when the connection fails.
    stderr: std::fs::File,
}

impl Ssh {
    /// What ssh said (its last lines: why it gave up), or how it ended.
    fn reason(&mut self) -> String {
        use std::io::Seek;
        let mut bytes = Vec::new();
        let _ = self.stderr.seek(std::io::SeekFrom::Start(0));
        let _ = self.stderr.read_to_end(&mut bytes);
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        if !lines.is_empty() {
            return lines[lines.len().saturating_sub(3)..].join("; ");
        }
        match self.child.try_wait() {
            Ok(Some(st)) => format!("ssh ended ({st})"),
            _ => "ssh closed the connection".into(),
        }
    }
}

impl Drop for Sock {
    fn drop(&mut self) {
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
        if let Some(ssh) = self.ssh.as_mut() {
            let _ = ssh.child.kill();
            let _ = ssh.child.wait();
        }
    }
}

/// A peer that leaves this much unread is taken as gone: the socket is shut down and the loop reports it closed.
const OUTQ_MAX: usize = 64 << 20;

impl Sock {
    /// Write what the socket accepts now. Err: the peer is gone.
    fn flush(&mut self) -> std::io::Result<()> {
        while !self.outq.is_empty() {
            match self.stream.write(&self.outq) {
                Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
                Ok(k) => {
                    self.outq.drain(..k);
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct State {
    tty: Option<Tty>,
    out: Vec<u8>,
    carry: Vec<u8>,
    socks: HashMap<u32, Sock>,
    file_wake: Option<(UnixStream, FileReplyWaker)>,
    next_sock: u32,
    /// Why a remote socket closed (ssh's last words), until JS asks (sock_error).
    sock_errors: HashMap<u32, String>,
}

thread_local! {
    static ST: RefCell<State> = RefCell::new(State::default());
}

#[derive(Clone)]
pub(crate) struct FileReplyWaker(Arc<UnixStream>);

impl FileReplyWaker {
    pub(crate) fn notify(&self) {
        // write_all retries EINTR. A full nonblocking socket is already readable.
        let _ = (&*self.0).write_all(&[1]);
    }
}

/// File replies live in the worker channel, not in this socket. A nonblocking
/// byte wakes both poll loops. If the socket cannot be created, the file I/O
/// scheduler keeps its bounded polling fallback.
pub(crate) fn file_reply_waker() -> Option<FileReplyWaker> {
    ST.with_borrow_mut(|st| {
        if st.file_wake.is_none() {
            let (r, w) = UnixStream::pair().ok()?;
            r.set_nonblocking(true).ok()?;
            w.set_nonblocking(true).ok()?;
            st.file_wake = Some((r, FileReplyWaker(Arc::new(w))));
        }
        st.file_wake.as_ref().map(|(_, w)| w.clone())
    })
}

static SIG_PIPE: [AtomicI32; 2] = [const { AtomicI32::new(-1) }; 2];

extern "C" fn on_signal(sig: libc::c_int) {
    let b = sig as u8;
    let fd = SIG_PIPE[1].load(Ordering::Relaxed);
    if fd >= 0 {
        // SAFETY: write(2) is async-signal-safe; the fd lives for the process. A
        // full nonblocking pipe is already readable, so dropping a wake is fine.
        unsafe { libc::write(fd, (&b as *const u8).cast(), 1); }
    }
}

/// Promptly wake poll(2) (including the GUI's poll thread) after queueing a worker reply.
pub(crate) fn wake_loop() { on_signal(0); }

const SIGNALS: &[libc::c_int] = &[
    libc::SIGWINCH,
    libc::SIGTSTP,
    libc::SIGCONT,
    libc::SIGHUP,
    libc::SIGTERM,
    libc::SIGINT,
    libc::SIGQUIT,
    libc::SIGCHLD,
];

fn handle(sig: libc::c_int, f: libc::sighandler_t) {
    // SAFETY: a plain sigaction with an empty mask; the handler only writes to the pipe.
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = f;
        // A child's exit wakes the loop (proc.rs reaps it); its stopping does not.
        sa.sa_flags = libc::SA_RESTART
            | if sig == libc::SIGCHLD {
                libc::SA_NOCLDSTOP
            } else {
                0
            };
        libc::sigemptyset(&mut sa.sa_mask);
        libc::sigaction(sig, &sa, std::ptr::null_mut());
    }
}

pub fn install_signals() -> Result<(), &'static str> {
    #[cfg(not(target_os = "macos"))]
    let fds = {
        // SAFETY: pipe2 fills the array; the descriptors live as long as the process.
        let mut fds = [-1; 2];
        if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_NONBLOCK | libc::O_CLOEXEC) } < 0 {
            return Err("cannot open the signal pipe");
        }
        fds
    };
    #[cfg(target_os = "macos")]
    let fds = {
        use std::os::fd::IntoRawFd;

        // Darwin has no pipe2. Rust's pipe handles close-on-exec for both ends.
        let (reader, writer) = std::io::pipe().map_err(|_| "cannot open the signal pipe")?;
        for fd in [reader.as_raw_fd(), writer.as_raw_fd()] {
            // SAFETY: fcntl only reads and updates the owned descriptor's status flags.
            let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
            if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
                return Err("cannot make the signal pipe nonblocking");
            }
        }
        [reader.into_raw_fd(), writer.into_raw_fd()]
    };
    for (slot, fd) in SIG_PIPE.iter().zip(fds) { slot.store(fd, Ordering::Relaxed); }
    for &s in SIGNALS {
        handle(
            s,
            on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
        );
    }
    handle(libc::SIGPIPE, libc::SIG_IGN);
    Ok(())
}

fn signal_name(sig: libc::c_int) -> &'static str {
    match sig {
        libc::SIGWINCH => "WINCH",
        libc::SIGTSTP => "TSTP",
        libc::SIGCONT => "CONT",
        libc::SIGHUP => "HUP",
        libc::SIGTERM => "TERM",
        libc::SIGINT => "INT",
        libc::SIGQUIT => "QUIT",
        _ => "OTHER",
    }
}

/* ---------- the terminal ---------- */

fn make_raw(fd: RawFd, saved: &libc::termios) {
    let mut t = *saved;
    // SAFETY: cfmakeraw edits the struct; tcsetattr applies it to our own tty.
    unsafe {
        libc::cfmakeraw(&mut t);
        t.c_cc[libc::VMIN] = 1;
        t.c_cc[libc::VTIME] = 0;
        libc::tcsetattr(fd, libc::TCSANOW, &t);
    }
}

/// Open /dev/tty and put it in raw mode (no echo, no line editing, no signals from keys, no flow control).
pub fn tty_open() -> Result<bool, &'static str> {
    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
    else {
        return Ok(false);
    };
    let fd = file.as_raw_fd();
    // SAFETY: tcgetattr fills the struct for a descriptor we own.
    let saved = unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut t) != 0 {
            return Ok(false);
        }
        t
    };
    make_raw(fd, &saved);
    ST.with(|s| {
        s.borrow_mut().tty = Some(Tty {
            file,
            saved,
            raw: true,
        })
    });
    Ok(true)
}

/// Give the terminal back as it was.
pub fn tty_close() -> Result<(), &'static str> {
    flush_out();
    ST.with(|s| {
        if let Some(t) = s.borrow_mut().tty.take() {
            // SAFETY: restores the attributes saved at open.
            unsafe { libc::tcsetattr(t.file.as_raw_fd(), libc::TCSADRAIN, &t.saved) };
        }
    });
    Ok(())
}

pub fn tty_write(s: &str) -> Result<(), &'static str> {
    ST.with(|st| {
        let mut st = st.borrow_mut();
        if st.tty.is_some() {
            st.out.extend_from_slice(s.as_bytes());
        }
    });
    Ok(())
}

pub fn tty_flush() -> Result<(), &'static str> {
    flush_out();
    Ok(())
}

pub fn flush_out() {
    ST.with(|st| {
        let mut st = st.borrow_mut();
        if st.out.is_empty() {
            return;
        }
        let out = std::mem::take(&mut st.out);
        if let Some(t) = st.tty.as_mut() {
            let _ = t.file.write_all(&out);
            let _ = t.file.flush();
        }
    });
}

pub fn tty_size() -> Result<(u16, u16), &'static str> {
    ST.with(|st| {
        let st = st.borrow();
        let fd = st.tty.as_ref().map(|t| t.file.as_raw_fd()).unwrap_or(1);
        // SAFETY: TIOCGWINSZ fills a winsize.
        unsafe {
            let mut ws: libc::winsize = std::mem::zeroed();
            if libc::ioctl(fd, libc::TIOCGWINSZ, &mut ws) == 0 && ws.ws_col > 0 && ws.ws_row > 0 {
                Ok((ws.ws_col, ws.ws_row))
            } else {
                Ok((80, 24))
            }
        }
    })
}

/// Stop the process as the shell's job control expects (C-z): the terminal restored first, raw again after.
pub fn suspend() -> Result<(), &'static str> {
    flush_out();
    let saved = ST.with(|st| {
        st.borrow()
            .tty
            .as_ref()
            .map(|t| (t.file.as_raw_fd(), t.saved))
    });
    if let Some((fd, t)) = saved {
        // SAFETY: restores our own terminal's attributes.
        unsafe { libc::tcsetattr(fd, libc::TCSADRAIN, &t) };
    }
    handle(libc::SIGTSTP, libc::SIG_DFL);
    // SAFETY: raising SIGTSTP with the default action stops us until SIGCONT.
    unsafe { libc::raise(libc::SIGTSTP) };
    handle(
        libc::SIGTSTP,
        on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
    );
    if let Some((fd, t)) = saved {
        make_raw(fd, &t);
    }
    // The SIGCONT that woke us is in the pipe; the caller redraws on return.
    drain_signal(libc::SIGCONT);
    Ok(())
}

fn drain_signal(skip: libc::c_int) {
    let mut keep = Vec::new();
    let mut b = [0u8; 64];
    let fd = SIG_PIPE[0].load(Ordering::Relaxed);
    // SAFETY: reading our own non-blocking pipe.
    loop {
        let n = unsafe { libc::read(fd, b.as_mut_ptr() as *mut libc::c_void, b.len()) };
        if n <= 0 {
            break;
        }
        keep.extend(
            b[..n as usize]
                .iter()
                .copied().filter(|&x| x != 0 && x as libc::c_int != skip),
        );
    }
    for x in keep { on_signal(x as libc::c_int); }
}

pub fn tty_is_open() -> bool {
    ST.with(|st| st.borrow().tty.as_ref().map(|t| t.raw).unwrap_or(false))
}

/* ---------- sockets ---------- */

/// Open edwind's socket at PATH. A remote one runs `ssh -W SOCKET DEST` with its standard input and output on
/// one end of a socket pair, so the rest of this file sees one more Unix socket. With WAIT (ms) this returns once
/// edwind has answered through it, or fails with the reason (ssh's, for a remote one); without, a remote
/// connection is made while the loop runs and a failure is a close (sock_error says why).
pub fn sock_open(path: &OsStr, wait: Option<u32>) -> Result<u32, String> {
    let (stream, mut ssh) = match ssh_spec(path) {
        Some(spec) => {
            let (stream, ssh) = ssh_spawn(spec)?;
            (stream, Some(ssh))
        }
        None => (UnixStream::connect(path).map_err(|e| e.to_string())?, None),
    };
    if let Some(ms) = wait {
        if let Err(e) = probe(&stream, ms) {
            return Err(match &mut ssh {
                Some(ssh) => {
                    let why = if e.is_empty() { ssh.reason() } else { e };
                    let _ = ssh.child.kill();
                    let _ = ssh.child.wait();
                    why
                }
                None if e.is_empty() => "it closed the connection without answering".into(),
                None => e,
            });
        }
    }
    stream.set_nonblocking(true).map_err(|e| e.to_string())?;
    Ok(ST.with(|st| {
        let mut st = st.borrow_mut();
        st.next_sock += 1;
        let id = st.next_sock;
        st.socks.insert(
            id,
            Sock {
                stream,
                buf: Vec::new(),
                outq: Vec::new(),
                ssh,
            },
        );
        id
    }))
}

fn ssh_spawn(spec: &OsStr) -> Result<(UnixStream, Ssh), String> {
    use std::os::fd::OwnedFd;
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let mut cmd = super::ssh_command(spec)?;
    let err = |e: std::io::Error| e.to_string();
    let (ours, theirs) = UnixStream::pair().map_err(err)?;
    let name = std::env::temp_dir().join(format!(
        "edwin-ssh-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let stderr = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&name)
        .map_err(err)?;
    let _ = std::fs::remove_file(&name);
    // Its own process group: the terminal's signals are edwin's to handle.
    let child = cmd
        .stdin(Stdio::from(OwnedFd::from(theirs.try_clone().map_err(err)?)))
        .stdout(Stdio::from(OwnedFd::from(theirs)))
        .stderr(Stdio::from(stderr.try_clone().map_err(err)?))
        .process_group(0)
        .spawn()
        .map_err(|e| format!("cannot run {}: {e}", cmd.get_program().to_string_lossy()))?;
    Ok((ours, Ssh { child, stderr }))
}

/// Wait up to MS for edwind to answer (through ssh, for a remote one): a ping before hello draws an error reply,
/// which proves the whole path and leaves the connection as new (edwind takes hello next). Err("") when the
/// other end closed (ssh gave up: its reason is in its standard error), else what went wrong here.
fn probe(stream: &UnixStream, ms: u32) -> Result<(), String> {
    let mut s = stream;
    s.write_all(b"{\"t\":\"ping\",\"rid\":\"edwin-probe\"}\n")
        .map_err(|_| String::new())?;
    stream
        .set_read_timeout(Some(std::time::Duration::from_millis(ms.max(1) as u64)))
        .map_err(|e| e.to_string())?;
    let mut b = [0u8; 4096];
    let mut got = Vec::new();
    loop {
        match s.read(&mut b) {
            Ok(0) => return Err(String::new()),
            Ok(k) => {
                got.extend_from_slice(&b[..k]);
                if got.contains(&b'\n') {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                return Err(format!("no answer in {} s", ms / 1000));
            }
            Err(_) => return Err(String::new()),
        }
    }
    // The reply is the only line edwind sends before hello; anything after it would be out of protocol.
    if !got.starts_with(b"{") {
        return Err(format!(
            "not an edwind: {}",
            String::from_utf8_lossy(&got).trim()
        ));
    }
    stream.set_read_timeout(None).map_err(|e| e.to_string())
}

/// Why the remote socket ID closed, once.
pub fn sock_error(id: u32) -> Option<String> {
    ST.with(|st| st.borrow_mut().sock_errors.remove(&id))
}

pub fn sock_send(id: u32, line: &str) -> bool {
    ST.with(|st| {
        let mut st = st.borrow_mut();
        let Some(s) = st.socks.get_mut(&id) else {
            return false;
        };
        s.outq.extend_from_slice(line.as_bytes());
        s.outq.push(b'\n');
        if s.flush().is_err() || s.outq.len() > OUTQ_MAX {
            // The next wait sees the hang-up and reports the socket closed (the protocol client reconnects).
            s.outq.clear();
            let _ = s.stream.shutdown(std::net::Shutdown::Both);
            return false;
        }
        true
    })
}

pub fn sock_close(id: u32) {
    // Dropping it shuts the socket down (and ends its ssh).
    ST.with(|st| st.borrow_mut().socks.remove(&id));
}

pub fn sock_count() -> usize {
    ST.with(|st| st.borrow().socks.len())
}

/// The descriptors wait() watches besides the terminal, with the events it waits for: the signal pipe and the
/// sockets, writable too while output is queued (the window's loop has another thread watch them while it waits on
/// the display).
#[allow(dead_code)]
pub fn poll_fds() -> Vec<(RawFd, i16)> {
    let mut fds = vec![(SIG_PIPE[0].load(Ordering::Relaxed), libc::POLLIN)];
    ST.with(|st| {
        let st = st.borrow();
        if let Some((r, _)) = &st.file_wake { fds.push((r.as_raw_fd(), libc::POLLIN)); }
        fds.extend(st.socks.values().map(|s| {
            let out = if s.outq.is_empty() { 0 } else { libc::POLLOUT };
            (s.stream.as_raw_fd(), libc::POLLIN | out)
        }))
    });
    crate::proc::poll_fds(|fd, events| fds.push((fd, events)));
    fds
}

/* ---------- waiting ---------- */

/// Leave a partial UTF-8 character for the next read. Preserve malformed bytes so JS can
/// distinguish lossy clipboard pastes from literal U+FFFD originating in correctly encoded input.
fn decode(carry: &mut Vec<u8>, bytes: &[u8]) -> OsString {
    let mut packet = Vec::with_capacity(carry.len() + bytes.len());
    packet.extend_from_slice(carry);
    packet.extend_from_slice(bytes);
    let end = utf8_prefix_len(&packet);
    carry.clear();
    carry.extend_from_slice(&packet[end..]);
    packet.truncate(end);
    OsString::from_vec(packet)
}

/// Wait up to TIMEOUT ms (-1: forever), or until a child's timeout is due, for input, a signal, socket data or a
/// child's output or exit, and collect what arrived.
pub fn wait(timeout: i32) -> Ready {
    let mut ready = Ready::default();
    let timeout = match crate::proc::until_deadline() {
        Some(d) => {
            let ms = d.as_micros().div_ceil(1000).min(i32::MAX as u128) as i32;
            if timeout < 0 {
                ms
            } else {
                timeout.min(ms)
            }
        }
        None => timeout,
    };
    ST.with(|st| {
        let mut st = st.borrow_mut();
        let mut fds: Vec<libc::pollfd> = Vec::new();
        let sig_fd = SIG_PIPE[0].load(Ordering::Relaxed);
        fds.push(libc::pollfd {
            fd: sig_fd,
            events: libc::POLLIN,
            revents: 0,
        });
        let tty_fd = st
            .tty
            .as_ref()
            .filter(|t| t.raw)
            .map(|t| t.file.as_raw_fd());
        if let Some(fd) = tty_fd {
            fds.push(libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            });
        }
        let ids: Vec<u32> = st.socks.keys().copied().collect();
        for id in &ids {
            let s = &st.socks[id];
            fds.push(libc::pollfd {
                fd: s.stream.as_raw_fd(),
                events: libc::POLLIN | if s.outq.is_empty() { 0 } else { libc::POLLOUT },
                revents: 0,
            });
        }
        let wake = st.file_wake.as_ref().map(|(r, _)| {
            let i = fds.len();
            fds.push(libc::pollfd { fd: r.as_raw_fd(), events: libc::POLLIN, revents: 0 });
            i
        });
        let (children, tags) = {
            let children = fds.len();
            let tags = crate::proc::add_fds(&mut fds);
            (children, tags)
        };
        // SAFETY: fds is a valid array of pollfd for the duration of the call.
        let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
        if n <= 0 {
            // Nothing is ready, but a child may be past its timeout or have exited.
            for p in fds.iter_mut() {
                p.revents = 0;
            }
        }
        if wake.is_some_and(|i| fds[i].revents & libc::POLLIN != 0) {
            // Both callers pump the reply channel after wait(), even if there were other events.
            if let Some((r, _)) = &mut st.file_wake { let _ = r.read(&mut [0; 256]); }
        }
        if fds[0].revents & libc::POLLIN != 0 {
            let mut b = [0u8; 64];
            // SAFETY: reading our own non-blocking pipe.
            let k = unsafe { libc::read(sig_fd, b.as_mut_ptr() as *mut libc::c_void, b.len()) };
            // Worker replies and SIGCHLD just wake the loop. Neither is JS input.
            for &x in b
                .iter()
                .take(k.max(0) as usize)
                .filter(|&&x| x != 0 && x as libc::c_int != libc::SIGCHLD)
            {
                let name = signal_name(x as libc::c_int);
                if !ready.signals.contains(&name) {
                    ready.signals.push(name);
                }
            }
        }
        let mut i = 1;
        if tty_fd.is_some() {
            let re = fds[i].revents;
            i += 1;
            if re & libc::POLLIN != 0 {
                let mut b = [0u8; 65536];
                let k = st.tty.as_mut().unwrap().file.read(&mut b).unwrap_or(0);
                if k == 0 {
                    ready.tty_gone = true;
                } else {
                    ready.input = Some(decode(&mut st.carry, &b[..k]));
                }
            } else if re & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
                ready.tty_gone = true;
            }
            if ready.tty_gone {
                if let Some(t) = st.tty.as_mut() {
                    t.raw = false;
                }
            }
        }
        for id in ids {
            let re = fds[i].revents;
            i += 1;
            if re == 0 {
                continue;
            }
            let mut closed = re & (libc::POLLHUP | libc::POLLERR) != 0 && re & libc::POLLIN == 0;
            if let Some(s) = st.socks.get_mut(&id) {
                if re & libc::POLLOUT != 0 && s.flush().is_err() {
                    closed = true;
                }
                let mut b = [0u8; 65536];
                loop {
                    match s.stream.read(&mut b) {
                        Ok(0) => {
                            closed = true;
                            break;
                        }
                        Ok(k) => s.buf.extend_from_slice(&b[..k]),
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => {
                            closed = true;
                            break;
                        }
                    }
                }
                while let Some(p) = s.buf.iter().position(|&c| c == b'\n') {
                    let line: Vec<u8> = s.buf.drain(..=p).collect();
                    ready.socket_lines.push((
                        id,
                        Some(String::from_utf8_lossy(&line[..line.len() - 1]).into_owned()),
                    ));
                }
            }
            if closed {
                if let Some(mut s) = st.socks.remove(&id) {
                    if let Some(ssh) = s.ssh.as_mut() {
                        let _ = ssh.child.kill();
                        let _ = ssh.child.wait();
                        let why = ssh.reason();
                        st.sock_errors.insert(id, why);
                    }
                }
                ready.socket_lines.push((id, None));
            }
        }
        crate::proc::service(&fds[children..], &tags, &mut ready.procs);
    });
    ready
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixListener;

    #[test]
    fn a_copy_that_fails_leaves_nothing_behind() {
        let dir = std::env::temp_dir().join(format!("edwin-failed-copy-{}", std::process::id()));
        let (src, dst) = (dir.join("src"), dir.join("dst"));
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("a"), "a").unwrap();
        std::fs::write(src.join("sub/b"), "b").unwrap();
        let _socket = UnixListener::bind(src.join("sub/socket")).unwrap();
        assert!(copy_into(&src, &dst).is_err());
        assert!(!dst.exists(), "part of a tree was left");
        // Reading a directory fails once the new file is made, as a full disk does.
        assert!(copy_bytes(&mut std::fs::File::open(&src).unwrap(), &dst, 0o600).is_err());
        assert!(!dst.exists(), "part of a file was left");
        // What was there before is not the copy's to remove.
        std::fs::create_dir(&dst).unwrap();
        std::fs::write(dst.join("kept"), "").unwrap();
        assert!(copy_into(&src, &dst).is_err());
        assert!(copy_into(&src.join("a"), &dst.join("kept")).is_err());
        assert!(dst.join("kept").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_failed_copy_removes_read_only_directories_and_nothing_of_another_program() {
        let dir = std::env::temp_dir().join(format!("edwin-failed-copy-private-{}", std::process::id()));
        let (src, dst) = (dir.join("src"), dir.join("dst"));
        let mode = |p: &Path, mode| std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
        std::fs::create_dir_all(src.join("locked")).unwrap();
        std::fs::write(src.join("locked/a"), "a").unwrap();
        mode(&src.join("locked"), 0o555);
        // Another program takes the name while the copy is made.
        let copied = publish_copy(&dst, |part| {
            copy_entry(&src, part)?;
            assert!(!dst.exists(), "part of a copy had the name");
            std::fs::create_dir(&dst)?;
            std::fs::write(dst.join("other"), "kept")
        });
        assert!(copied.is_err());
        assert_eq!(std::fs::read(dst.join("other")).unwrap(), b"kept");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "part of a tree was left");
        assert!(take_name(&src.join("locked/a"), &dst.join("other")).is_err());
        assert_eq!(std::fs::read(dst.join("other")).unwrap(), b"kept");
        std::fs::remove_dir_all(&dst).unwrap();

        copy_into(&src, &dst).unwrap();
        assert_eq!(std::fs::metadata(dst.join("locked")).unwrap().mode() & 0o777, 0o555);
        take_name(&dst, &dir.join("moved")).unwrap();
        assert!(dir.join("moved/locked/a").exists() && !dst.exists());
        mode(&dir.join("moved/locked"), 0o755);
        mode(&src.join("locked"), 0o755);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn terminal_input_is_delivered_while_compile_offer_is_pending() {
        use crate::proc;
        use std::os::fd::OwnedFd;
        let _guard = proc::tests::serial();
        let dir = std::env::temp_dir().canonicalize().unwrap();
        let cwd = proc::open_cwd(&dir, &dir).unwrap();
        let job = proc::spawn(proc::Spec {
            argv: ["sh", "-c", ":"].map(Into::into).into(),
            cwd_handle: Some(cwd), start_gate: true, merge: true, lossy: true, wait_group: true,
            ..proc::Spec::default()
        }).unwrap();
        proc::close_cwd(cwd);
        // No poll yet: even an immediately scheduled helper has not received its offer.
        // Freeze it so this wait cannot succeed merely because the startup was fast.
        assert!(proc::kill(job, libc::SIGSTOP));
        let early = proc::write(job, b"go\n").unwrap();
        let (input, mut keys) = std::io::pipe().unwrap();
        ST.with_borrow_mut(|s| s.tty = Some(Tty {
            file: OwnedFd::from(input).into(), raw: true,
            // SAFETY: this test descriptor is a pipe; these settings are never applied.
            saved: unsafe { std::mem::zeroed() },
        }));
        keys.write_all(b"q").unwrap();
        let turn = wait(100);
        ST.with_borrow_mut(|s| s.tty = None);
        assert!(proc::kill(job, libc::SIGKILL));
        let end = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let exit = loop {
            assert!(std::time::Instant::now() < end, "cancelled gate was not reaped");
            if let Some(exit) = wait(100).procs.into_iter().find_map(|e| match e {
                proc::Event::Exit(i, x) if i == job => Some(x), _ => None,
            }) { break exit }
        };
        assert_eq!(turn.input.as_deref(), Some(OsStr::new("q")));
        assert!(!turn.procs.iter().any(|e| matches!(e, proc::Event::Prepared(i, _) if *i == job)),
            "input was held until the stopped helper's handshake timed out");
        assert!(!early, "spawn awaited the ACK or admitted approval before it");
        assert_eq!(exit.group_complete, Some(true));
    }

    #[test]
    fn copied_localtime_must_match_the_named_zone() {
        let root = std::env::temp_dir().join(format!("edwin-copied-zone-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let zoneinfo = root.join("zoneinfo");
        std::fs::create_dir_all(zoneinfo.join("Test")).unwrap();
        let localtime = root.join("localtime");
        let hint = root.join("timezone");
        std::fs::write(&localtime, b"synthetic west rules").unwrap();
        std::fs::write(zoneinfo.join("Test/West"), b"synthetic west rules").unwrap();
        std::fs::write(zoneinfo.join("Test/East"), b"synthetic east rules").unwrap();
        for (name, expected) in [("Test/East", None), ("../localtime", None), ("Test/West", Some("Test/West"))] {
            std::fs::write(&hint, format!("{name}\n")).unwrap();
            assert_eq!(copied_zone(&localtime, &hint, &zoneinfo).as_deref(), expected);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_peer_that_stops_reading_never_blocks_a_send() {
        let path = std::env::temp_dir().join(format!("edwin-sock-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        let id = sock_open(path.as_os_str(), None).unwrap();
        let (mut peer, _) = listener.accept().unwrap();
        let (allow_read, ready) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            // Keep the peer idle until the entire send has returned. Closing it on timeout
            // also releases a regressed blocking writer rather than hanging the test.
            ready.recv_timeout(std::time::Duration::from_secs(10)).expect("send blocked behind an idle peer");
            let mut v = Vec::new();
            peer.read_to_end(&mut v).unwrap();
            v
        });
        let line = "x".repeat(1 << 16);
        // 4 MB, far more than the socket buffer holds, while the peer reads nothing.
        for _ in 0..64 {
            assert!(sock_send(id, &line), "send failed before the peer started reading");
        }
        assert!(ST.with(|st| !st.borrow().socks[&id].outq.is_empty()), "the peer never applied backpressure");
        allow_read.send(()).unwrap();
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while ST.with(|st| !st.borrow().socks[&id].outq.is_empty()) {
            assert!(std::time::Instant::now() < end, "queued output did not drain");
            wait(100);
        }
        sock_close(id);
        let got = reader.join().unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(got.len(), 64 * ((1 << 16) + 1));
        assert!(got
            .split(|&c| c == b'\n')
            .take(64)
            .all(|l| l.len() == 1 << 16));
    }
}
