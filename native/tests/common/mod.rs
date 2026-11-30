//! What the pseudo-terminal and window suites share: edwinclient, and a throwaway edwind to attach it to.

use std::path::Path;

/// CPU consumed by this still-running child, excluding time descheduled by other jobs.
#[cfg(target_os = "linux")]
pub fn cpu_time(pid: libc::pid_t) -> std::time::Duration {
    let mut clock = 0;
    let mut time = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: both calls write to live output variables.
    unsafe {
        assert_eq!(libc::clock_getcpuclockid(pid, &mut clock), 0);
        assert_eq!(libc::clock_gettime(clock, &mut time), 0);
    }
    std::time::Duration::new(time.tv_sec as u64, time.tv_nsec as u32)
}

/// edwinclient for a test: a link of that name in DIR to the binary under test, as the package installs it.
pub fn client(dir: &Path) -> String {
    let link = dir.join("edwinclient");
    let _ = std::fs::remove_file(&link);
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_edwin"), &link).unwrap();
    link.display().to_string()
}

pub fn have_node() -> bool {
    let ok = std::process::Command::new("node")
        .arg("--version")
        .output()
        .is_ok();
    if !ok {
        eprintln!("skipped: no node");
    }
    ok
}

/// A child killed when dropped, so a failing assertion does not leave edwind running (and the test hanging).
pub struct Helper(pub std::process::Child);
impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// tests/edwind-up.mts: an edwind with one note, a.md. Its socket and notes directory; a line to its standard
/// input makes it print a.md as edwind and the disk have it, and stop.
pub struct EdwindUp {
    node: Helper,
    lines: std::io::Lines<std::io::BufReader<std::process::ChildStdout>>,
    pub socket: String,
    pub notes: String,
}

impl EdwindUp {
    pub fn start() -> EdwindUp {
        Self::start_with_init(None)
    }

    pub fn start_with_init(init: Option<&str>) -> EdwindUp {
        Self::start_configured(init, false)
    }

    pub fn start_with_agent_hub() -> EdwindUp {
        Self::start_configured(None, true)
    }

    fn start_configured(init: Option<&str>, agent_hub: bool) -> EdwindUp {
        use std::io::BufRead;
        let helper = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/edwind-up.mts");
        let mut command = std::process::Command::new("node");
        command.arg(&helper).arg(init.unwrap_or(""));
        if agent_hub {
            command.arg("--agent-hub");
        }
        let mut node = Helper(
            command.stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped()).spawn().unwrap(),
        );
        let mut lines = std::io::BufReader::new(node.0.stdout.take().unwrap()).lines();
        let info = lines.next().unwrap().unwrap();
        let field = |k: &str| {
            info.split(&format!("\"{k}\":\""))
                .nth(1)
                .unwrap()
                .split('"')
                .next()
                .unwrap()
                .to_string()
        };
        let (socket, notes) = (field("socket"), field("notes"));
        EdwindUp {
            node,
            lines,
            socket,
            notes,
        }
    }
    /// a.md as edwind and the disk have it, as JSON; edwind stops.
    pub fn finish(mut self) -> String {
        use std::io::Write;
        writeln!(self.node.0.stdin.as_mut().unwrap(), "done").unwrap();
        let after = self.lines.next().unwrap().unwrap();
        let _ = self.node.0.wait();
        after
    }
}
