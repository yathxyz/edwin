//! The platform floor shared by the startup snapshot generator and the executable.

use std::ffi::{OsStr, OsString};

#[cfg(unix)]
#[path = "unix.rs"]
mod unix;
#[cfg(windows)]
#[path = "windows.rs"]
mod windows;

#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
pub use windows::*;

#[cfg(not(target_os = "linux"))]
pub(crate) use checked::{check_listed, transfer_listed};
pub(crate) use checked::{dired_entry, DiredDirectory, DiredRow};
pub(crate) use checked::{rename_destination, rename_visited};

#[path = "checked.rs"]
mod checked;
pub(crate) use checked::{DiskFileRevision, DiskRead, ExpectedDisk, PublishedError, digest_file, disk_digest, entry_identity, preflight_export_metadata, read_checked_disk, write_checked_disk};
pub(crate) use checked::{DiagnosticIdentity, EditorExpected, FilePart, IncompleteWrite, PublishedImage, check_visit_access, diagnostic_identity, editor_disk_state, read_regular_part, read_regular_snapshot};
#[cfg(unix)]
pub(crate) use checked::digest_copy;
pub(crate) use checked::ProjectRoot;
#[cfg(all(test, unix))]
pub(crate) use checked::at_next_commit;

/// Advisory checks for a Dired batch. The operation itself still checks the
/// listed entry and claims its destination exclusively when it commits.
pub(crate) fn preflight_listed(op: &str, src: &std::path::Path, dst: Option<&std::path::Path>, parent: &str, entry: &str) -> std::io::Result<()> {
    use std::{fs, io::{Error, ErrorKind}};
    check_listed(src, parent, entry)?;
    let m = fs::symlink_metadata(src)?;
    match (op, dst) {
        ("delete", None) if !cfg!(target_os = "linux") => return Err(Error::other("Descriptor-relative deletion is not supported on this platform")),
        ("copy", Some(_)) if !m.is_file() && !(cfg!(target_os = "linux") && (m.is_dir() || m.is_symlink())) =>
            return Err(Error::other("This host cannot copy this kind of listed entry")),
        ("copy" | "rename", Some(to)) => match fs::symlink_metadata(to) {
            Ok(_) => return Err(Error::new(ErrorKind::AlreadyExists, "destination exists")),
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        },
        ("delete", None) => (),
        _ => return Err(Error::other("Invalid batch operation")),
    }
    fn parent_of(p: &std::path::Path) -> std::io::Result<&std::path::Path> {
        p.parent().ok_or_else(|| Error::other("Missing operand directory"))
    }
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::{ffi::OsStrExt, fs::MetadataExt}};
        let access = |p: &std::path::Path, flags| {
            let name = CString::new(p.as_os_str().as_bytes())?;
            // SAFETY: name is NUL terminated; access is a read-only permission query.
            if unsafe { libc::access(name.as_ptr(), flags) } == 0 { Ok(()) } else { Err(Error::last_os_error()) }
        };
        let write_dir = libc::W_OK | libc::X_OK;
        if op != "copy" {
            let dir = parent_of(src)?;
            access(dir, write_dir)?;
            let p = fs::metadata(dir)?;
            let uid = unsafe { libc::geteuid() };
            if p.mode() & 0o1000 != 0 && uid != 0 && uid != p.uid() && uid != m.uid() { return Err(ErrorKind::PermissionDenied.into()) }
        } else if !m.is_symlink() {
            access(src, libc::R_OK | (if m.is_dir() { libc::X_OK } else { 0 }))?;
        }
        if let Some(to) = dst {
            let dir = parent_of(to)?;
            access(dir, write_dir)?;
            if op == "rename" && fs::metadata(dir)?.dev() != m.dev() { return Err(Error::other("Cannot rename across filesystems")) }
        }
    }
    #[cfg(windows)]
    if let Some(to) = dst {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
        let mut opts = fs::OpenOptions::new();
        opts.custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        windows::open_disk_file(parent_of(to)?, opts.access_mode(if m.is_dir() { FILE_ADD_SUBDIRECTORY } else { FILE_ADD_FILE }))?;
        if op == "rename" {
            windows::open_disk_file(src, opts.access_mode(DELETE).custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT))?;
        } else { windows::open_for_read(src, false)?; }
    }
    Ok(())
}

/// A remote edwind: `ssh://DEST/SOCKET`, where DEST is an ssh destination.
pub const SSH_PREFIX: &str = "ssh://";

/// Split around an ASCII delimiter, dropping `skip` delimiter bytes from the suffix.
pub fn split_os_ascii<'a>(value: &'a OsStr, delimiter: &str, skip: usize) -> Option<(&'a OsStr, &'a OsStr)> {
    assert!(!delimiter.is_empty() && delimiter.is_ascii() && skip <= delimiter.len());
    let bytes = value.as_encoded_bytes();
    let i = bytes.windows(delimiter.len()).position(|part| part == delimiter.as_bytes())?;
    // SAFETY: both cuts are at or inside a nonempty ASCII substring of this OsStr.
    Some(unsafe {
        (OsStr::from_encoded_bytes_unchecked(&bytes[..i]), OsStr::from_encoded_bytes_unchecked(&bytes[i + skip..]))
    })
}

/// EDWIN_SSH may name a launcher such as `wsl.exe ssh` followed by SSH options.
pub fn ssh_launcher() -> (String, Vec<String>, Vec<String>) {
    let setting = std::env::var("EDWIN_SSH").unwrap_or_default();
    let mut words = setting.split_ascii_whitespace().peekable();
    let program = words
        .next()
        .unwrap_or(if cfg!(windows) { "ssh.exe" } else { "ssh" });
    let launcher = std::iter::from_fn(|| words.next_if(|word| !word.starts_with('-')))
        .map(str::to_owned)
        .collect();
    (program.to_owned(), launcher, words.map(str::to_owned).collect())
}

fn ssh_command(spec: &OsStr) -> Result<std::process::Command, String> {
    let Some((dest, socket)) = split_os_ascii(spec, "/", 0) else {
        return Err(format!("{SSH_PREFIX}{} names no socket: say HOST:/PATH", spec.to_string_lossy()));
    };
    if dest.is_empty() {
        return Err("no host in the ssh:// address".into());
    }
    let (program, launcher, options) = ssh_launcher();
    // Rust runs batch files through cmd.exe, not as direct children.
    if cfg!(windows)
        && std::path::Path::new(program.trim_end_matches('.'))
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("bat") || ext.eq_ignore_ascii_case("cmd"))
    {
        return Err("EDWIN_SSH must name an executable, not a batch file".into());
    }
    let mut cmd = std::process::Command::new(program);
    // OpenSSH keeps the first value it sees for an option.
    cmd.args(launcher)
        .args(["-o", "BatchMode=yes"])
        .args(options)
        .args(["-o", "ConnectTimeout=10", "-W"])
        .arg(socket)
        .arg("--");
    let mut address = OsString::from(SSH_PREFIX);
    address.push(dest);
    cmd.arg(address);
    Ok(cmd)
}

/// Strip an ASCII protocol prefix without requiring the pathname following it to be Unicode.
pub fn ssh_spec(path: &OsStr) -> Option<&OsStr> {
    let suffix = path.as_encoded_bytes().strip_prefix(SSH_PREFIX.as_bytes())?;
    // SAFETY: this suffix starts immediately after a known nonempty ASCII prefix.
    Some(unsafe { OsStr::from_encoded_bytes_unchecked(suffix) })
}

/// The largest UTF-8 prefix that does not end with an unfinished character. Malformed bytes
/// inside that prefix are not dropped or replaced here.
pub fn utf8_prefix_len(buf: &[u8]) -> usize {
    let start = buf.len().saturating_sub(3);
    if let Some(i) = buf[start..].iter().rposition(|b| b & 0xc0 != 0x80) {
        let split = start + i;
        if std::str::from_utf8(&buf[split..]).is_err_and(|err| err.error_len().is_none()) {
            return split;
        }
    }
    buf.len()
}

#[derive(Default)]
pub struct Ready {
    pub input: Option<OsString>,
    pub signals: Vec<&'static str>,
    pub socket_lines: Vec<(u32, Option<String>)>,
    pub tty_gone: bool,
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub procs: Vec<crate::proc::Event>,
}
