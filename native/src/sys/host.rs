//! The platform floor shared by the startup snapshot generator and the executable.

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

/// A remote edwind: `ssh://DEST/SOCKET`, where DEST is an ssh destination.
pub const SSH_PREFIX: &str = "ssh://";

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

fn ssh_command(spec: &str) -> Result<std::process::Command, String> {
    let Some(i) = spec.find('/') else {
        return Err(format!(
            "{SSH_PREFIX}{spec} names no socket: say HOST:/PATH"
        ));
    };
    let (dest, socket) = spec.split_at(i);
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
        .args(["-o", "ConnectTimeout=10", "-W", socket, "--"])
        .arg(format!("{SSH_PREFIX}{dest}"));
    Ok(cmd)
}

#[derive(Default)]
pub struct Ready {
    pub input: Option<String>,
    pub signals: Vec<&'static str>,
    pub socket_lines: Vec<(u32, Option<String>)>,
    pub tty_gone: bool,
    #[cfg(target_os = "linux")]
    pub procs: Vec<crate::proc::Event>,
}
