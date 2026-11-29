//! Remote-file SSH runs in program.rs's worker, with the same executable selection as daemon SSH.

use super::platform;
use std::{io, process::Command};

#[cfg(unix)]
use std::{os::unix::ffi::OsStrExt, path::PathBuf, sync::Mutex};

#[cfg(unix)]
static CONTROL_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

#[cfg(unix)]
fn control_path(generation: u32) -> io::Result<PathBuf> {
    let mut dir = CONTROL_DIR.lock().unwrap();
    if dir.is_none() {
        // Keep the path short (sockaddr_un) and private, even with a permissive umask.
        let mut name = *b"/tmp/edwin-ssh.XXXXXXXX\0";
        // SAFETY: name is a writable C string with the required trailing Xs.
        if unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null() {
            return Err(io::Error::last_os_error());
        }
        *dir = Some(std::ffi::OsStr::from_bytes(&name[..name.len() - 1]).into());
    }
    Ok(dir.as_ref().unwrap().join(generation.to_string()))
}

pub(super) fn cleanup() {
    #[cfg(unix)]
    if let Some(dir) = CONTROL_DIR.lock().unwrap().take() {
        let _ = std::fs::remove_dir_all(dir);
    }
}

pub(super) fn command(
    dest: &str,
    args: Vec<String>,
    input_len: usize,
    generation: u32,
) -> io::Result<Command> {
    let [port, mut script]: [String; 2] = args.try_into().map_err(|_| {
        io::Error::new(io::ErrorKind::InvalidInput, "SSH requires port and command arguments")
    })?;
    let (program, launcher, options) = crate::sys::ssh_launcher();
    let mut cmd = platform::command(&program)?;
    cmd.args(launcher).args([
        "-T", "-o", "BatchMode=yes", "-o", "NumberOfPasswordPrompts=0",
        "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
        "-o", "RemoteCommand=none", "-o", "StdinNull=no",
    ]);
    #[cfg(unix)]
    cmd.args(["-o", "ControlMaster=auto", "-o", "ControlPersist=60", "-S"])
        .arg(control_path(generation)?);
    #[cfg(windows)]
    {
        // Microsoft OpenSSH does not support connection multiplexing.
        let _ = generation;
        cmd.args(["-o", "ControlMaster=no", "-o", "ControlPath=none"]);
    }
    if !port.is_empty() {
        cmd.args(["-p", &port]);
    }
    if !script.is_empty() {
        // The helper verifies the exact UTF-8 byte count before committing an upload.
        use std::fmt::Write;
        write!(script, " {input_len}").unwrap();
    }
    cmd.args(options)
        .args(["-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "--", dest, &script]);
    Ok(cmd)
}
