//! Headless Windows console smoke tests. ConPTY renders its own VT stream; it
//! need not forward Edwin's synchronized-update markers as a Unix pty would.

#![cfg(windows)]

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::io::{self, PipeWriter, Read, Write};
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr::{null, null_mut};
use std::sync::mpsc::{self, Receiver};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Console::{ClosePseudoConsole, CreatePseudoConsole, COORD, HPCON};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcess, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION, PROCESS_SYNCHRONIZE,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTUPINFOEXW,
};

const BIN: &str = env!("CARGO_BIN_EXE_edwin");
const FAILED_SSH: [(&str, &str); 2] = [
    ("EDWIN_SOCKET", "ssh://box/run/edwind.sock"),
    ("EDWIN_SSH", "node.exe windows-ssh.cjs fail -oBatchMode=no"),
];
const SSH_DIAGNOSTIC: &str = "ssh: fixture refused the connection";

fn edwin_path() -> PathBuf {
    let path = std::env::var_os("EDWIN_TEST_EXE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(BIN));
    // Keep a normal Win32 path for the diagnostic test's cmd launcher.
    std::path::absolute(&path)
        .unwrap_or_else(|e| panic!("cannot make test editor path {} absolute: {e}", path.display()))
}

struct PseudoConsole(HPCON);

impl Drop for PseudoConsole {
    fn drop(&mut self) {
        // SAFETY: this is the owned pseudoconsole, and the output reader keeps draining it.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

struct Workdir(PathBuf);

impl Workdir {
    fn new(test: &str) -> Self {
        let path = std::env::temp_dir().join(format!("edwin-conpty-{}-{test}", std::process::id()));
        std::fs::create_dir(&path).expect("create isolated workdir");
        Self(path)
    }
}

impl Drop for Workdir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain([0]).collect()
}

fn spawn_in_console(
    console: &PseudoConsole,
    program: &Path,
    cwd: &Path,
    args: &str,
    extra_env: &[(&str, &str)],
) -> io::Result<OwnedHandle> {
    let bin = wide(program.as_os_str());
    let mut command = vec![b'"' as u16];
    command.extend(program.as_os_str().encode_wide());
    command.extend(format!("\" {args}").encode_utf16().chain([0]));
    let cwd = wide(cwd.as_os_str());
    // Fresh settings and state, with the system directory retained for Windows.
    let mut vars = BTreeMap::from([
        ("EDWIN_THEME", OsString::from("dark")),
        ("HOME", ".".into()),
        ("PATH", std::env::var_os("PATH").expect("PATH")),
        (
            "SYSTEMROOT",
            std::env::var_os("SystemRoot").expect("SystemRoot"),
        ),
        ("XDG_CONFIG_HOME", "./config".into()),
        ("XDG_STATE_HOME", "./state".into()),
    ]);
    vars.extend(extra_env.iter().map(|&(key, value)| (key, value.into())));
    let mut env = Vec::new();
    for (key, value) in vars {
        env.extend(
            key.encode_utf16()
                .chain([b'=' as u16])
                .chain(value.encode_wide())
                .chain([0]),
        );
    }
    env.push(0);
    let mut info = STARTUPINFOEXW::default();
    info.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Attach to ConPTY without explicitly redirecting any of the standard handles.
    let mut child = PROCESS_INFORMATION::default();

    // SAFETY: query the attribute-list size first, supply aligned storage for it,
    // and delete the initialized list after the last use. All process inputs live
    // through CreateProcessW and satisfy its NUL-termination requirements.
    unsafe {
        let mut bytes = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes);
        let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        info.lpAttributeList = storage.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(info.lpAttributeList, 1, 0, &mut bytes) == 0 {
            return Err(io::Error::last_os_error());
        }
        let started = UpdateProcThreadAttribute(
            info.lpAttributeList,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            console.0 as *const _, // This attribute takes the HPCON itself, not its address.
            size_of::<HPCON>(),
            null_mut(),
            null(),
        ) != 0
            && CreateProcessW(
                bin.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &info.StartupInfo,
                &mut child,
            ) != 0;
        let result = if started {
            drop(OwnedHandle::from_raw_handle(child.hThread));
            Ok(OwnedHandle::from_raw_handle(child.hProcess))
        } else {
            Err(io::Error::last_os_error())
        };
        DeleteProcThreadAttributeList(info.lpAttributeList);
        result
    }
}

struct Process(OwnedHandle);

impl Process {
    fn wait(&self, ms: u32) -> io::Result<Option<u32>> {
        let handle = self.0.as_raw_handle();
        // SAFETY: the process handle is live and code is writable.
        unsafe {
            match WaitForSingleObject(handle, ms) {
                WAIT_TIMEOUT => Ok(None),
                WAIT_OBJECT_0 => {
                    let mut code = 0;
                    if GetExitCodeProcess(handle, &mut code) == 0 {
                        return Err(io::Error::last_os_error());
                    }
                    Ok(Some(code))
                }
                _ => Err(io::Error::last_os_error()),
            }
        }
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // SAFETY: the process handle is live. Also works if the process already exited.
        unsafe { TerminateProcess(self.0.as_raw_handle(), 1) };
    }
}

struct Terminal {
    input: PipeWriter,
    console: PseudoConsole,
    output: Receiver<Vec<u8>>,
    reader: JoinHandle<io::Result<()>>,
    transcript: Vec<u8>,
    seen: usize,
}

impl Terminal {
    fn see(&mut self, child: &Process, marker: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            // A marker from an earlier frame is not a synchronization point.
            let bytes = &self.transcript[self.seen..];
            if let Some(offset) = bytes
                .windows(marker.len())
                .position(|bytes| bytes == marker.as_bytes())
            {
                self.seen += offset + marker.len();
                return;
            }
            match self
                .output
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(chunk) => self.transcript.extend(chunk),
                Err(error) => {
                    panic!(
                        "ConPTY did not render {marker:?} ({error}); process status: {:?}; full output: {:?}",
                        child.wait(0),
                        String::from_utf8_lossy(&self.transcript),
                    );
                }
            }
        }
    }

    fn open(cols: i16) -> Self {
        let (pty_input, input) = io::pipe().unwrap();
        let (mut output, pty_output) = io::pipe().unwrap();
        let (send, receive) = mpsc::channel();
        let reader = std::thread::spawn(move || -> io::Result<()> {
            let mut buf = [0; 4096];
            loop {
                let n = output.read(&mut buf)?;
                if n == 0 {
                    return Ok(());
                }
                // Keep draining if the test fails and closes the receiver before ConPTY.
                let _ = send.send(buf[..n].to_vec());
            }
        });
        let mut handle = 0;
        // SAFETY: both pipes are synchronous and live, and handle is writable.
        let hr = unsafe {
            CreatePseudoConsole(
                COORD { X: cols, Y: 24 },
                pty_input.as_raw_handle(),
                pty_output.as_raw_handle(),
                0,
                &mut handle,
            )
        };
        assert!(hr >= 0, "CreatePseudoConsole: HRESULT {hr:#010x}");
        let console = PseudoConsole(handle);
        // ConPTY owns its copies once CreatePseudoConsole succeeds.
        drop((pty_input, pty_output));
        Self {
            input,
            console,
            output: receive,
            reader,
            transcript: Vec::new(),
            seen: 0,
        }
    }

    fn edwin(&self, cwd: &Workdir, args: &str, env: &[(&str, &str)]) -> Process {
        Process(
            spawn_in_console(&self.console, &edwin_path(), &cwd.0, args, env)
                .expect("launch Edwin attached to ConPTY"),
        )
    }

    fn finish(self, child: Process, expected: u32) -> Vec<u8> {
        let Self {
            input,
            console,
            output,
            reader,
            mut transcript,
            ..
        } = self;
        let status = child.wait(10_000);
        drop(child);
        // The reader is already draining. Closing the pseudoconsole can emit its
        // final frame, so keep the pipe open and join only once it reaches EOF.
        drop(console);
        drop(input);
        let drained = reader.join().unwrap();
        transcript.extend(output.into_iter().flatten());
        assert!(
            drained.is_ok(),
            "ConPTY read failed: {drained:?}; Edwin status: {status:?}; full output: {:?}",
            String::from_utf8_lossy(&transcript),
        );
        assert!(
            matches!(status, Ok(Some(code)) if code == expected),
            "expected Edwin exit {expected}, got {status:?} (None means still running); full output: {:?}",
            String::from_utf8_lossy(&transcript),
        );
        transcript
    }
}

fn contains(output: &[u8], marker: &str) -> bool {
    output
        .windows(marker.len())
        .any(|bytes| bytes == marker.as_bytes())
}

#[test]
fn conpty_draws_accepts_input_and_quits() {
    let cwd = Workdir::new("local");
    std::fs::create_dir_all(cwd.0.join("config/edwin")).unwrap();
    std::fs::write(
        cwd.0.join("config/edwin/init.scm"),
        "(set! brain-program #f)\n",
    )
    .unwrap();
    let mut tty = Terminal::open(80);
    let child = tty.edwin(&cwd, "-nw", &[]);
    tty.see(&child, "*Edwin*");
    tty.input.write_all(b"q").unwrap();
    tty.see(&child, "*scratch*");
    tty.input.write_all(b"i").unwrap();
    tty.see(&child, "INSERT");
    tty.input.write_all("é".as_bytes()).unwrap();
    tty.see(&child, "é");
    tty.input.write_all(b"\x1b").unwrap();
    tty.see(&child, "NORMAL"); // Wait for the new frame, not the initial Normal mode.
    tty.input.write_all(b"\x18\x03").unwrap(); // C-x C-c: Ctrl-C must reach the editor as a key.
    tty.see(&child, "Exit and discard unsaved changes in *scratch*?");
    tty.input.write_all(b"y").unwrap();
    tty.finish(child, 0);
}

fn ssh_workdir(test: &str) -> Workdir {
    let cwd = Workdir::new(test);
    let fixture = std::env::var_os("EDWIN_TEST_SSH_FIXTURE")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/windows-ssh.cjs"));
    std::fs::copy(&fixture, cwd.0.join("windows-ssh.cjs"))
        .unwrap_or_else(|e| panic!("cannot copy SSH fixture {}: {e}", fixture.display()));
    cwd
}

#[test]
fn remote_ssh_draws_a_note_reconnects_and_quits() {
    let cwd = ssh_workdir("ssh");
    std::fs::write(cwd.0.join("local.txt"), "local file\n").unwrap();
    let mut tty = Terminal::open(80);
    let child = tty.edwin(
        &cwd,
        "-nw --remote box:/run/edwind.sock fixture.md .\\local.txt",
        &[("EDWIN_SSH", "node.exe windows-ssh.cjs serve -oBatchMode=no")],
    );
    tty.see(&child, "Remote first connection");
    std::fs::write(cwd.0.join("drop-ssh"), "").unwrap();
    tty.see(&child, "After reconnect");
    tty.input.write_all(b"\x1a").unwrap(); // C-z reports unsupported without leaving the screen.
    tty.see(&child, "Shell suspend is not supported on Windows");
    let pid = std::fs::read_to_string(cwd.0.join("ssh.pid"))
        .unwrap()
        .parse()
        .unwrap();
    // SAFETY: the returned process handle, if non-null, is newly owned.
    let ssh = unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        assert!(!handle.is_null(), "the reconnected SSH process is gone");
        OwnedHandle::from_raw_handle(handle)
    };
    // SAFETY: ssh owns the process handle for both waits.
    unsafe {
        assert_eq!(WaitForSingleObject(ssh.as_raw_handle(), 0), WAIT_TIMEOUT);
    }
    tty.input.write_all(b"\x18\x03").unwrap();
    let output = tty.finish(child, 0);
    // ConPTY need not forward the editor's alternate-screen transitions verbatim.
    if contains(&output, "\x1b[?1049h") {
        assert!(
            contains(&output, "\x1b[?1049l"),
            "alternate screen was not left"
        );
    }
    unsafe {
        assert_eq!(
            WaitForSingleObject(ssh.as_raw_handle(), 5_000),
            WAIT_OBJECT_0,
            "SSH process survived Edwin"
        );
    }
}

#[test]
fn remote_ssh_reports_stderr_without_entering_alternate_screen() {
    let cwd = ssh_workdir("ssh-fail");
    // Use a batch file instead of passing nested quotes and redirections in /c.
    // Save Edwin's status before waiting for the parent to observe the diagnostic.
    std::fs::write(
        cwd.0.join("edwin-console.cmd"),
        concat!(
            "@echo off\r\n",
            "\"%EDWIN_TEST_EXE%\" -nw 2>CON\r\n",
            "set \"EDWIN_TEST_STATUS=%ERRORLEVEL%\"\r\n",
            "pause <CON >NUL\r\n",
            "exit /b %EDWIN_TEST_STATUS%\r\n",
        ),
    )
    .expect("write ConPTY launcher");
    let mut tty = Terminal::open(120);
    // Explicitly bind stderr to the attached console: the Actions runner's
    // standard error can otherwise receive the diagnostic instead of ConPTY.
    let cmd = PathBuf::from(std::env::var_os("SystemRoot").expect("SystemRoot"))
        .join("System32")
        .join("cmd.exe");
    let exe = edwin_path();
    let env = [FAILED_SSH[0], FAILED_SSH[1], ("EDWIN_TEST_EXE", exe.to_str().unwrap())];
    let child = Process(
        spawn_in_console(
            &tty.console,
            &cmd,
            &cwd.0,
            r"/d /v:off /c .\edwin-console.cmd",
            &env,
        )
        .expect("launch Edwin with console stderr"),
    );
    tty.see(&child, SSH_DIAGNOSTIC);
    tty.input.write_all(b"\r").unwrap(); // Release cmd's pause.
    let output = tty.finish(child, 1);
    assert!(
        !contains(&output, "\x1b[?1049h"),
        "Edwin exited 1 but entered the alternate screen; full output: {:?}",
        String::from_utf8_lossy(&output),
    );
}

#[test]
fn remote_ssh_preserves_redirected_stderr_without_a_console() {
    let cwd = ssh_workdir("ssh-stderr");
    let output = Command::new(edwin_path())
        .creation_flags(CREATE_NO_WINDOW)
        .current_dir(&cwd.0)
        .envs(FAILED_SSH)
        .output()
        .expect("run Edwin with redirected stderr");
    assert!(
        output.status.code() == Some(1) && contains(&output.stderr, SSH_DIAGNOSTIC),
        "expected exit 1 and SSH diagnostic; status: {}; stdout: {:?}; stderr: {:?}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
}
