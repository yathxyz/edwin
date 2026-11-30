//! Remote-file SSH runs in program.rs's worker, with the same executable selection as daemon SSH.

use super::platform;
use std::{fmt::Write, io, process::Command};

#[cfg(unix)]
use std::{
    collections::HashMap,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::{Child, Stdio},
    sync::{LazyLock, Mutex},
    thread,
    time::{Duration, Instant},
};

#[cfg(unix)]
static CONTROLS: LazyLock<Controls> = LazyLock::new(Controls::default);

#[cfg(unix)]
#[derive(Default)]
struct Controls(Mutex<ControlState>);

#[cfg(unix)]
#[derive(Default)]
struct ControlState {
    dir: Option<PathBuf>,
    next: u64,
    active: HashMap<String, HashMap<String, Control>>,
}

#[cfg(unix)]
impl ControlState {
    fn control_path(&mut self) -> io::Result<PathBuf> {
        if self.dir.is_none() {
            // Keep the path short (sockaddr_un) and private, even with a permissive umask.
            let mut name = *b"/tmp/edwin-ssh.XXXXXXXX\0";
            // SAFETY: name is a writable C string with the required trailing Xs.
            if unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null() {
                return Err(io::Error::last_os_error());
            }
            self.dir = Some(std::ffi::OsStr::from_bytes(&name[..name.len() - 1]).into());
        }
        // Never reuse a live path, even if the caller repeats a generation for another authority.
        self.next += 1;
        Ok(self.dir.as_ref().unwrap().join(self.next.to_string()))
    }
}

#[cfg(unix)]
impl Controls {
    fn activate(
        &self,
        dest: &str,
        port: &str,
        generation: u32,
        cmd: &mut Command,
        exit_command: impl FnOnce(&Path) -> io::Result<Command>,
    ) -> io::Result<()> {
        let old = {
            let mut state = self.0.lock().unwrap();
            if let Some(control) = state.active.get(dest).and_then(|ports| ports.get(port)) {
                if control.generation == generation {
                    cmd.arg(&control.socket);
                    return Ok(());
                }
            }
            let socket = state.control_path()?;
            cmd.arg(&socket);
            let exit = exit_command(&socket)?;
            state.active.entry(dest.to_owned()).or_default().insert(
                port.to_owned(),
                Control { generation, socket, exit },
            )
        };
        // The JS queue serializes this authority; don't hold up workers for other destinations.
        if let Some(old) = old {
            old.close();
        }
        Ok(())
    }

    fn retire(&self, dest: &str, port: &str, generation: u32) {
        let old = {
            let mut state = self.0.lock().unwrap();
            let Some(ports) = state.active.get_mut(dest) else { return };
            if !ports.get(port).is_some_and(|control| control.generation == generation) {
                return;
            }
            let old = ports.remove(port).unwrap();
            if ports.is_empty() {
                state.active.remove(dest);
            }
            old
        };
        old.close();
    }

    fn cleanup(&self) {
        let ControlState { dir, active, .. } = std::mem::take(&mut *self.0.lock().unwrap());
        let mut exits: Vec<_> = active
            .into_values()
            .flat_map(HashMap::into_values)
            .filter_map(Control::begin_exit)
            .collect();
        // Start all control clients before waiting, so stuck launchers don't add up at shutdown.
        wait_for_exits(&mut exits);
        if let Some(dir) = dir {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

#[cfg(unix)]
struct Control {
    generation: u32,
    socket: PathBuf,
    exit: Command,
}

#[cfg(unix)]
impl Control {
    fn close(self) {
        if let Some(exit) = self.begin_exit() {
            wait_for_exits(&mut [exit]);
        }
    }

    fn begin_exit(mut self) -> Option<Closing> {
        // No socket to talk to if the master never started or its ControlPersist elapsed.
        if !self.socket.exists() {
            return None;
        }
        match platform::spawn(&mut self.exit) {
            Ok((child, ())) => Some(Closing { child: Some(child), socket: self.socket }),
            Err(_) => {
                let _ = std::fs::remove_file(self.socket);
                None
            }
        }
    }
}

#[cfg(unix)]
struct Closing {
    child: Option<Child>,
    socket: PathBuf,
}

#[cfg(unix)]
fn wait_for_exits(exits: &mut [Closing]) {
    let deadline = Instant::now() + Duration::from_millis(500);
    wait_for_exits_until(exits, || Instant::now() >= deadline);
}

#[cfg(unix)]
fn wait_for_exits_until(exits: &mut [Closing], mut expired: impl FnMut() -> bool) {
    loop {
        let mut running = false;
        for exit in exits.iter_mut() {
            let Some(child) = exit.child.as_mut() else { continue };
            match child.try_wait() {
                Ok(Some(_)) => (),
                Ok(None) if !expired() => {
                    running = true;
                    continue;
                }
                _ => {
                    platform::terminate(child, &());
                    let _ = child.wait();
                }
            }
            exit.child = None;
            let _ = std::fs::remove_file(&exit.socket);
        }
        if !running {
            return;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

pub(super) fn cleanup() {
    #[cfg(unix)]
    CONTROLS.cleanup();
}

pub(super) fn retire(dest: &str, port: &str, generation: u32) {
    #[cfg(unix)]
    CONTROLS.retire(dest, port, generation);
    #[cfg(windows)]
    let _ = (dest, port, generation);
}

struct Launcher {
    program: String,
    prefix: Vec<String>,
    options: Vec<String>,
}

impl Launcher {
    fn batch(&self) -> io::Result<Command> {
        let mut cmd = platform::ssh_command(&self.program)?;
        // BatchMode is not inherited by the ssh spawned by ProxyJump. The askpass
        // override is, and the platform launcher also takes away the terminal/console.
        // Arbitrary ProxyCommand launchers can still override that environment or open
        // their own terminal; these settings aren't a sandbox for external commands.
        cmd.env("SSH_ASKPASS_REQUIRE", "never").args(&self.prefix).args([
            "-T", "-o", "BatchMode=yes", "-o", "NumberOfPasswordPrompts=0",
            "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no",
            "-o", "RemoteCommand=none", "-o", "StdinNull=no",
        ]);
        Ok(cmd)
    }

    fn destination(&self, cmd: &mut Command, dest: &str, port: &str) {
        if !port.is_empty() {
            cmd.args(["-p", port]);
        }
        cmd.args(&self.options)
            .args(["-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "--", dest]);
    }

    #[cfg(unix)]
    fn exit(&self, dest: &str, port: &str, socket: &Path) -> io::Result<Command> {
        let mut cmd = self.batch()?;
        cmd.arg("-S").arg(socket).args(["-O", "exit"]);
        self.destination(&mut cmd, dest, port);
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        Ok(cmd)
    }

    fn transfer(
        &self,
        dest: &str,
        port: &str,
        mut script: String,
        input_len: usize,
        generation: u32,
        #[cfg(unix)] controls: &Controls,
    ) -> io::Result<Command> {
        let mut cmd = self.batch()?;
        #[cfg(unix)]
        {
            cmd.args(["-o", "ControlMaster=auto", "-o", "ControlPersist=60", "-S"]);
            controls.activate(dest, port, generation, &mut cmd, |socket| {
                self.exit(dest, port, socket)
            })?;
        }
        #[cfg(windows)]
        let _ = generation; // Microsoft OpenSSH does not support connection multiplexing.
        self.destination(&mut cmd, dest, port);
        // The helper verifies the exact UTF-8 byte count before committing an upload.
        write!(script, " {input_len}").unwrap();
        cmd.arg(script);
        Ok(cmd)
    }
}

pub(super) fn command(
    dest: &str,
    port: &str,
    script: String,
    input_len: usize,
    generation: u32,
) -> io::Result<Command> {
    let (program, prefix, options) = crate::sys::ssh_launcher();
    Launcher { program, prefix, options }.transfer(
        dest, port, script, input_len, generation,
        #[cfg(unix)]
        &CONTROLS,
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;

    const FAKE_SSH: &str = r#"
label=$1 log=$2
shift 2
[ "$SSH_ASKPASS_REQUIRE" = never ] || exit 2
[ "$1 $2 $3" = '-T -o BatchMode=yes' ] || exit 3
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do
    case "$1" in
        -S) socket=$2; shift ;;
        -O) op=$2; shift ;;
        -p) port=$2; shift ;;
        -J) jump=$2; shift ;;
    esac
    shift
done
[ "$1" = -- ] || exit 7
shift
[ -n "$socket" ] && [ "$jump" = relay ] || exit 4
if [ "$op" = exit ]; then
    [ "$#" = 1 ] && [ -e "$socket" ] || exit 5
    printf '%s %s %s %s\n' "$label" "$1" "$port" "$socket" >> "$log"
else
    [ "$#" = 2 ] && [ "$2" = 'helper 0' ] || exit 6
    : > "$socket"
    printf '%s' "$socket"
fi
"#;

    struct Fixture<'a> {
        controls: &'a Controls,
        log: PathBuf,
    }

    impl<'a> Fixture<'a> {
        fn new(controls: &'a Controls) -> Self {
            // Keep the log outside the socket directory so it survives editor cleanup.
            let mut log_dir = ControlState::default();
            log_dir.control_path().unwrap();
            Self { controls, log: log_dir.dir.unwrap().join("log") }
        }

        fn transfer(&self, label: &str, port: &str, generation: u32) -> String {
            let launch = Launcher {
                program: "/bin/sh".into(),
                prefix: ["-c", FAKE_SSH, "fake-ssh", label, self.log.to_str().unwrap()]
                    .into_iter().map(str::to_owned).collect(),
                options: ["-J", "relay"].into_iter().map(str::to_owned).collect(),
            };
            let output = launch.transfer("host", port, "helper".into(), 0, generation, self.controls)
                .unwrap().output().unwrap();
            assert!(output.status.success(), "{output:?}");
            String::from_utf8(output.stdout).unwrap()
        }

        fn log(&self) -> String {
            fs::read_to_string(&self.log).unwrap()
        }
    }

    impl Drop for Fixture<'_> {
        fn drop(&mut self) {
            self.controls.cleanup();
            let _ = fs::remove_dir_all(self.log.parent().unwrap());
        }
    }

    #[test]
    fn retires_old_generation_and_exits_live_masters_at_shutdown() {
        let f = Fixture::new(&CONTROLS);
        let first = f.transfer("original", "2222", 10);
        assert_eq!(f.transfer("changed-launcher", "2222", 10), first);
        let other_port = f.transfer("other", "2223", 10);
        assert_ne!(first, other_port);
        let next = f.transfer("replacement", "2222", 11);
        assert_ne!(first, next);
        let first_log = format!("original host 2222 {first}\n");
        assert_eq!(f.log(), first_log);
        assert!(!Path::new(&first).exists());
        assert!(Path::new(&other_port).exists());

        f.controls.retire("host", "2222", 10); // already obsolete, must not touch generation 11
        assert!(Path::new(&next).exists());
        f.controls.retire("host", "2222", 11);
        let retired_log = format!("{first_log}replacement host 2222 {next}\n");
        assert_eq!(f.log(), retired_log);

        let expired = f.transfer("expired", "2224", 12);
        fs::remove_file(expired).unwrap();
        drop(super::super::CancelOnExit);
        assert_eq!(f.log(), format!("{retired_log}other host 2223 {other_port}\n"));
        assert!(!Path::new(&other_port).parent().unwrap().exists());
    }

    #[test]
    fn stuck_control_command_is_bounded_killed_and_reaped() {
        let mut state = ControlState::default();
        let socket = state.control_path().unwrap();
        fs::write(&socket, "").unwrap();
        let mut child = platform::ssh_command("/bin/sh").unwrap()
            .args(["-c", "read -r line"]).stdin(Stdio::piped()).spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let pid = child.id() as libc::pid_t;
        let (finished, done) = std::sync::mpsc::channel();
        let watchdog = thread::spawn(move || {
            let timed_out = done.recv_timeout(Duration::from_secs(10)).is_err();
            drop(stdin); // let a regressed wait finish
            timed_out
        });
        let mut checks = 0;
        wait_for_exits_until(&mut [Closing { child: Some(child), socket: socket.clone() }], || {
            checks += 1;
            checks == 3
        });
        let _ = finished.send(());
        assert!(!watchdog.join().unwrap(), "cleanup waited for the stalled command to exit");
        assert_eq!(checks, 3, "cleanup must give the command a chance to exit until its deadline");
        assert!(!socket.exists());
        fs::remove_dir(state.dir.unwrap()).unwrap();
        // SAFETY: signal zero only tests whether the fake control process still exists.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
    }

    #[test]
    fn prompt_protections_are_inherited_by_proxy_child() {
        let prefix = vec![
            "-c".into(),
            r#"/bin/sh -c 'test "$SSH_ASKPASS_REQUIRE" = never && ! ( : < /dev/tty ) 2>/dev/null' || exit 2
               exec "$0" --exact "$1""#.into(),
            std::env::current_exe().unwrap().into_os_string().into_string().unwrap(),
            format!("{}::ssh_session_probe", module_path!().split_once("::").unwrap().1),
        ];
        let output = Launcher { program: "/bin/sh".into(), prefix, options: Vec::new() }.batch()
            .unwrap().env("EDWIN_TEST_SSH_SESSION_PROBE", "1").output().unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"), "{output:?}");
    }

    #[test]
    fn ssh_session_probe() {
        if std::env::var_os("EDWIN_TEST_SSH_SESSION_PROBE").is_some() {
            // SAFETY: these calls query the calling test process's own identity.
            unsafe {
                assert_eq!(libc::getsid(0), libc::getpid());
                assert_eq!(libc::getpgrp(), libc::getpid());
            }
        }
    }
}
