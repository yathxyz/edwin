//! One headless Windows console smoke test. ConPTY renders its own VT stream; it
//! need not forward Edwin's synchronized-update markers as a Unix pty would.

#![cfg(windows)]

use std::ffi::OsStr;
use std::io::{self, Read, Write};
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
use windows_sys::Win32::System::Console::{ClosePseudoConsole, CreatePseudoConsole, COORD, HPCON};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, UpdateProcThreadAttribute, WaitForSingleObject,
    CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTUPINFOEXW,
};

const BIN: &str = env!("CARGO_BIN_EXE_edwin");

struct PseudoConsole(HPCON);

impl Drop for PseudoConsole {
    fn drop(&mut self) {
        // SAFETY: this is the owned pseudoconsole, and the output reader keeps draining it.
        unsafe { ClosePseudoConsole(self.0) };
    }
}

struct Workdir(PathBuf);

impl Drop for Workdir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn wide(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain([0]).collect()
}

fn spawn_edwin(console: &PseudoConsole, cwd: &Path) -> io::Result<OwnedHandle> {
    let bin = wide(OsStr::new(BIN));
    let mut command = wide(OsStr::new(&format!("\"{BIN}\" -nw")));
    let cwd = wide(cwd.as_os_str());
    // Fresh settings and state, with the system directory retained for Windows.
    let system_root = std::env::var_os("SystemRoot").expect("SystemRoot");
    let env: Vec<u16> = "EDWIN_THEME=dark\0HOME=.\0SystemRoot="
        .encode_utf16()
        .chain(system_root.encode_wide())
        .chain("\0XDG_CONFIG_HOME=./config\0XDG_STATE_HOME=./state\0\0".encode_utf16())
        .collect();
    let mut info = STARTUPINFOEXW::default();
    info.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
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

fn see(output: &Receiver<Vec<u8>>, marker: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut transcript = Vec::new();
    while let Ok(chunk) = output.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        transcript.extend(chunk);
        if transcript
            .windows(marker.len())
            .any(|bytes| bytes == marker.as_bytes())
        {
            return;
        }
    }
    let tail = &transcript[transcript.len().saturating_sub(1024)..];
    panic!(
        "ConPTY did not render {marker:?}; output tail: {:?}",
        String::from_utf8_lossy(tail)
    );
}

#[test]
fn conpty_draws_accepts_input_and_quits() {
    let path = std::env::temp_dir().join(format!("edwin-conpty-{}", std::process::id()));
    std::fs::create_dir(&path).expect("create isolated workdir");
    let cwd = Workdir(path);
    let (pty_input, mut input) = io::pipe().unwrap();
    let (mut output, pty_output) = io::pipe().unwrap();
    let (send, receive) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut buf = [0; 4096];
        while let Ok(n @ 1..) = output.read(&mut buf) {
            // Keep draining if the test fails and closes the receiver before ConPTY.
            let _ = send.send(buf[..n].to_vec());
        }
    });
    let mut handle = 0;
    // SAFETY: both pipes are synchronous and live, and handle is writable.
    let hr = unsafe {
        CreatePseudoConsole(
            COORD { X: 80, Y: 24 },
            pty_input.as_raw_handle(),
            pty_output.as_raw_handle(),
            0,
            &mut handle,
        )
    };
    assert!(hr >= 0, "CreatePseudoConsole: HRESULT {hr:#010x}");
    let console = PseudoConsole(handle);
    let child = spawn_edwin(&console, &cwd.0);
    drop((pty_input, pty_output));
    let child = child.expect("launch Edwin attached to ConPTY");

    see(&receive, "*scratch*");
    input.write_all("ié".as_bytes()).unwrap();
    see(&receive, "é");
    input.write_all(b"\x1b").unwrap();
    see(&receive, " NORMAL ");
    input.write_all(b"\x18\x03").unwrap(); // C-x C-c: Ctrl-C must reach the editor as a key.

    let mut code = 0;
    // SAFETY: child is a live process handle and code is writable.
    unsafe {
        assert_eq!(
            WaitForSingleObject(child.as_raw_handle(), 10_000),
            WAIT_OBJECT_0,
            "Edwin did not quit"
        );
        assert_ne!(GetExitCodeProcess(child.as_raw_handle(), &mut code), 0);
    }
    assert_eq!(code, 0, "Edwin exit code");
    drop(input);
    drop(console);
    reader.join().unwrap();
}
