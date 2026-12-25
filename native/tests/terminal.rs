//! edwin in a pseudo-terminal: the Vim criteria (exit statuses, $EDITOR use), files as the disk has them,
//! the terminal's events, signals, the cold start beside the snapshot; edwin never attaching to edwind, and
//! edwinclient, which always does.
//!
//! Each test runs the binary on a pty in its own directory, answers the terminal queries as a terminal
//! would (DA1, background colour), types keys and waits for the exit status.

use std::ffi::{CString, OsStr, OsString};
use std::io::{BufRead, BufReader, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[path = "babel/mod.rs"]
mod babel;
#[path = "brain_status/mod.rs"]
mod brain_status;
#[path = "standalone_agent_hub/mod.rs"]
mod standalone_agent_hub;
#[path = "standalone_ai/mod.rs"]
mod standalone_ai;
#[path = "standalone_anchors/mod.rs"]
mod standalone_anchors;
#[path = "standalone_board/mod.rs"]
mod standalone_board;
#[path = "standalone_history/mod.rs"]
mod standalone_history;
#[path = "standalone_image/mod.rs"]
mod standalone_image;
#[path = "standalone_merge/mod.rs"]
mod standalone_merge;
#[path = "standalone_projector/mod.rs"]
mod standalone_projector;
#[path = "standalone_scheme_http/mod.rs"]
mod standalone_scheme_http;
#[path = "standalone_usage/mod.rs"]
mod standalone_usage;

mod common;
#[path = "common/remote_files.rs"]
mod remote_files;
#[path = "common/directories.rs"]
mod directories;
use common::{client, have_node, EdwindUp};

const BIN: &str = env!("CARGO_BIN_EXE_edwin");
const ENTER: &[u8] = b"\x1b[?1049h";
const LEAVE: &[u8] = b"\x1b[?1049l";
const DRAWN: &[u8] = b"\x1b[?2026l";
const WAIT_LIMIT: Duration = Duration::from_secs(20);
static PTY_SPAWN: std::sync::Mutex<()> = std::sync::Mutex::new(());

struct Pty {
    fd: RawFd,
    pid: libc::pid_t,
    out: Vec<u8>,
    status: Option<i32>,
    output_closed: bool,
    answer_queries: bool,
}

fn cstr(s: &str) -> CString {
    CString::new(s).unwrap()
}
// Keep the writable descriptor out of the harness: a concurrent fork could otherwise
// hold it until exec, leaving this freshly staged executable temporarily ETXTBSY.
fn install_test_binary(path: &Path) {
    let status = std::process::Command::new("install")
        .args(["-m", "700", BIN])
        .arg(path)
        .status()
        .unwrap();
    assert!(status.success(), "installing test binary: {status}");
}


impl Pty {
    fn spawn(dir: &Path, args: &[&str], extra_env: &[(&str, &str)]) -> Pty {
        Pty::spawn_program(dir, BIN, args, extra_env)
    }
    fn spawn_program(dir: &Path, program: &str, args: &[&str], extra_env: &[(&str, &str)]) -> Pty {
        Self::spawn_os(dir, OsStr::new(program), args.iter().map(OsStr::new), extra_env)
    }
    fn spawn_os<'a>(
        dir: &Path, program: &'a OsStr, args: impl IntoIterator<Item = &'a OsStr>,
        extra_env: &[(&str, &str)],
    ) -> Pty {
        let mut env: Vec<(String, OsString)> = vec![
            ("HOME".into(), dir.as_os_str().to_owned()),
            ("XDG_STATE_HOME".into(), dir.join("state").into_os_string()),
            ("XDG_CONFIG_HOME".into(), dir.join("config").into_os_string()),
            ("TERM".into(), "xterm-256color".into()),
            ("PATH".into(), std::env::var_os("PATH").unwrap_or_default()),
        ];
        for (k, v) in extra_env {
            env.retain(|(a, _)| a != k);
            if !v.is_empty() {
                env.push((k.to_string(), (*v).into()));
            }
        }
        let envp: Vec<CString> = env.iter().map(|(k, v)| {
            CString::new([k.as_bytes(), b"=", v.as_bytes()].concat()).unwrap()
        }).collect();
        let mut envp_ptrs: Vec<*const libc::c_char> = envp.iter().map(|c| c.as_ptr()).collect();
        envp_ptrs.push(std::ptr::null());
        let argv: Vec<CString> = std::iter::once(program)
            .chain(args)
            .map(|arg| CString::new(arg.as_bytes()).unwrap())
            .collect();
        let mut argv_ptrs: Vec<*const libc::c_char> = argv.iter().map(|c| c.as_ptr()).collect();
        argv_ptrs.push(std::ptr::null());
        let bin = &argv[0];
        let cwd = CString::new(dir.as_os_str().as_bytes()).unwrap();
        let mut ws = libc::winsize {
            ws_row: 24,
            ws_col: 80,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        let mut fd: RawFd = -1;
        let spawn = PTY_SPAWN.lock().unwrap();
        // SAFETY: the child only calls chdir and execve (async-signal-safe) with data prepared before fork.
        let pid = unsafe { libc::forkpty(&mut fd, std::ptr::null_mut(), std::ptr::null_mut(), &mut ws) };
        assert!(pid >= 0, "forkpty failed");
        if pid == 0 {
            unsafe {
                libc::chdir(cwd.as_ptr());
                libc::execve(bin.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr());
                libc::_exit(127);
            }
        }
        // SAFETY: fd is the new master. Other children must not keep it open on hangup.
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) }, 0);
        drop(spawn);
        Pty {
            fd,
            pid,
            out: Vec::new(),
            status: None,
            output_closed: false,
            answer_queries: true,
        }
    }
    /// Read one available chunk, answering terminal queries even if a read split one in two.
    fn read_output(&mut self, timeout: Duration) -> bool {
        let mut p = libc::pollfd {
            fd: if self.output_closed { -1 } else { self.fd },
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd; a negative fd makes poll wait without reading.
        let n = unsafe { libc::poll(&mut p, 1, timeout.as_millis() as i32) };
        if n <= 0 {
            assert!(n == 0 || std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted);
            return false;
        }
        let mut b = [0u8; 65536];
        // SAFETY: reading into a local buffer.
        let k = unsafe { libc::read(self.fd, b.as_mut_ptr().cast(), b.len()) };
        if k <= 0 {
            if k < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted { return false; }
                assert_eq!(err.raw_os_error(), Some(libc::EIO), "reading PTY: {err}");
            }
            self.output_closed = true;
            return false;
        }
        let before = self.out.len();
        self.out.extend_from_slice(&b[..k as usize]);
        if self.status.is_none() && self.answer_queries {
            for (query, reply) in [
                (b"\x1b]11;?".as_slice(), b"\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\".as_slice()),
                (b"\x1b[c".as_slice(), b"\x1b[?62;22c".as_slice()),
            ] {
                if contains(&self.out[before.saturating_sub(query.len() - 1)..], query) {
                    self.send_raw(reply);
                }
            }
        }
        true
    }
    /// Spend time past an intentionally tested deadline, servicing the terminal meanwhile.
    fn pump(&mut self, ms: u64) {
        let end = Instant::now() + Duration::from_millis(ms);
        while let Some(left) = end.checked_duration_since(Instant::now()) {
            self.read_output(left);
        }
    }
    fn drain_output(&mut self) {
        assert!(self.status.is_some(), "drain output after waiting for exit");
        while self.read_output(Duration::ZERO) {}
    }
    /// Wait for the first complete draw.
    fn ready(&mut self) -> &mut Self {
        self.wait_for(0, DRAWN);
        self
    }
    #[track_caller]
    fn wait_until<T>(&mut self, what: &str, mut condition: impl FnMut(&Self) -> Option<T>) -> T {
        let end = Instant::now() + WAIT_LIMIT;
        loop {
            if let Some(value) = condition(self) { return value; }
            self.reap(false);
            if self.status.is_some() {
                self.drain_output();
                if let Some(value) = condition(self) { return value; }
            }
            assert!(
                Instant::now() < end && self.status.is_none(),
                "waiting for {what}; status: {:?}; screen tail: {:?}",
                self.status,
                tail(&self.out)
            );
            self.read_output(Duration::from_millis(20));
        }
    }
    #[track_caller]
    fn wait_for(&mut self, from: usize, needle: &[u8]) {
        self.wait_until(&format!("{:?}", String::from_utf8_lossy(needle)), |t| {
            contains(&t.out[from..], needle).then_some(())
        });
    }
    #[track_caller]
    fn keys_until(&mut self, keys: &str, needle: &[u8]) {
        let from = self.out.len();
        self.keys(keys);
        self.wait_for(from, needle);
    }
    fn send_raw(&self, mut s: &[u8]) {
        while !s.is_empty() {
            // SAFETY: writing a local buffer to our pty.
            let n = unsafe { libc::write(self.fd, s.as_ptr().cast(), s.len()) };
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted { continue; }
                panic!("writing keys to PTY: {err}");
            }
            assert!(n > 0, "PTY write made no progress");
            s = &s[n as usize..];
        }
    }
    fn keys(&mut self, s: &str) -> &mut Self {
        self.send_raw(s.as_bytes());
        self
    }
    /// Kitty's unambiguous Escape key, not a timed guess that a raw ESC was consumed.
    fn esc(&mut self) -> &mut Self {
        self.keys("\x1b[27u")
    }
    fn reap(&mut self, block: bool) {
        if self.status.is_some() {
            return;
        }
        let mut st = 0;
        // SAFETY: waiting for our own child.
        let r = unsafe { libc::waitpid(self.pid, &mut st, if block { 0 } else { libc::WNOHANG }) };
        if r == self.pid {
            self.status = Some(if libc::WIFEXITED(st) {
                libc::WEXITSTATUS(st)
            } else {
                128 + libc::WTERMSIG(st)
            });
        }
    }
    /// The exit status, waiting for the child while servicing the terminal.
    fn exit(&mut self) -> i32 {
        let end = Instant::now() + WAIT_LIMIT;
        while self.status.is_none() {
            self.reap(false);
            if self.status.is_some() {
                break;
            }
            assert!(
                Instant::now() < end,
                "edwin did not exit; screen tail: {:?}",
                tail(&self.out)
            );
            self.read_output(Duration::from_millis(20));
        }
        self.status.unwrap()
    }
    fn assert_final_leave(&mut self, visits: usize) {
        assert_eq!(self.said_after_leave(visits), "", "after leaving the alternate screen");
    }
    /// Only what is said after the alternate screen is left stays for the person to read.
    fn said_after_leave(&mut self, visits: usize) -> String {
        self.drain_output();
        let count = |seq: &[u8]| self.out.windows(seq.len()).filter(|w| *w == seq).count();
        assert_eq!(count(ENTER), visits, "alternate screen enters");
        assert_eq!(count(LEAVE), visits, "alternate screen leaves");
        let left = self.out.windows(LEAVE.len()).rposition(|w| w == LEAVE).unwrap();
        String::from_utf8_lossy(&self.out[left + LEAVE.len()..]).into_owned()
    }
    fn signal(&self, sig: libc::c_int) {
        // SAFETY: signalling our own child.
        unsafe { libc::kill(self.pid, sig) };
    }
    fn resize(&self, cols: u16, rows: u16) {
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        // SAFETY: TIOCSWINSZ on our pty master. The kernel sends the program its SIGWINCH.
        unsafe { libc::ioctl(self.fd, libc::TIOCSWINSZ, &ws) };
    }
    fn hangup(&mut self) {
        let fd = std::mem::replace(&mut self.fd, -1);
        // SAFETY: closing our pty master.
        unsafe { libc::close(fd) };
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        if self.status.is_none() {
            self.signal(libc::SIGKILL);
            self.reap(true);
        }
        if self.fd != -1 {
            self.hangup();
        }
    }
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}
fn tail(b: &[u8]) -> String {
    String::from_utf8_lossy(&b[b.len().saturating_sub(400)..]).into_owned()
}

/// A fresh directory for one test.
fn workdir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("edwin-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}
fn read(p: impl AsRef<Path>) -> String {
    std::fs::read_to_string(p).unwrap()
}

#[test]
fn evil_discard_requires_keys_on_the_terminal() {
    let d = workdir("evil-discard");
    for (name, keys) in [("ex.txt", ":q!\r"), ("normal.txt", "ZQ")] {
        let file = d.join(name);
        std::fs::write(&file, "original\n").unwrap();
        let mut t = Pty::spawn(&d, &["-nw", name], &[]);
        t.ready().keys("A-draft").esc().keys_until(":q\r", b"E37");
        t.keys_until(":(evil-quit #t)\r", b"physical keys");
        assert_eq!(t.keys(keys).exit(), 0);
        assert_eq!(read(file), "original\n");
    }
}

#[test]
fn restored_editor_publishes_checked_git_status() {
    let d = workdir("scheme-worktree");
    let run = |args: &[&str]| assert!(std::process::Command::new("git").current_dir(&d)
        .args(args).status().unwrap().success());
    run(&["init", "-q"]);
    std::fs::write(d.join("tracked.txt"), "staged\n").unwrap();
    run(&["add", "--", "tracked.txt"]);
    std::fs::write(d.join("tracked.txt"), "working\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "tracked.txt"], &[]);
    t.ready().keys_until(" gg", b"Unstaged changes");
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn restored_editor_blames_the_opened_regular_file() {
    let d = workdir("scheme-blame");
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").current_dir(&d)
            .env_clear().env("PATH", std::env::var_os("PATH").unwrap()).env("HOME", &d)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args(["-c", "user.name=BlameAuthor", "-c", "user.email=blame@example.invalid"])
            .args(args).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        out.stdout
    };
    git(&["init", "-q"]);
    std::fs::write(d.join("tracked.txt"), "a regular file\n").unwrap();
    git(&["add", "--", "tracked.txt"]);
    git(&["commit", "-qm", "Blamed revision"]);
    let oid = git(&["rev-parse", "HEAD"]);
    let mut t = Pty::spawn(&d, &["-nw", "tracked.txt"], &[]);
    t.ready().keys_until(" gb", &oid[..8]);
    t.wait_for(0, b"BlameAuthor");
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn scheme_fold_hides_and_reveals_terminal_rows() {
    let d = workdir("scheme-fold");
    std::fs::write(d.join("view.txt"), "header\nsecret detail\nvisible\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "view.txt"], &[]);
    t.ready();
    t.keys_until(":(make-fold 7 21)\r", b"[...]");
    t.keys_until("za", b"secret detail");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn fence_excerpt_edits_and_saves_the_note_from_its_own_window() {
    let d = workdir("fence-excerpt");
    let file = d.join("view.md");
    std::fs::write(&file, "```python\none\n```\nprose\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "view.md"], &[]);
    t.ready().keys_until("\x1bxmarkdown-edit-code-body\r", b"*Excerpt:");
    t.keys("A-two").esc().keys_until(":w\r", b"Wrote view.md");
    assert_eq!(read(&file), "```python\none-two\n```\nprose\n");
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn python_keys_in_the_note_and_the_excerpt_keep_the_container_indent() {
    let d = workdir("fence-language-indent");
    let file = d.join("view.md");
    std::fs::write(&file, "  ```python\n  if ready:\n  value = 1\n  ```\nprose\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "view.md"], &[]);
    t.ready().keys_until("2j^", b"Python");
    t.keys("i\t").esc().keys_until(":w\r", b"Wrote view.md");
    assert_eq!(read(&file), "  ```python\n  if ready:\n      value = 1\n  ```\nprose\n");
    t.keys_until("\x1bxmarkdown-edit-code-body\r", b"*Excerpt:");
    t.keys("gggcc").keys_until(":w\r", b"Wrote view.md");
    assert_eq!(read(&file), "  ```python\n  # if ready:\n      value = 1\n  ```\nprose\n");
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

fn quit_leaves_terminal(name: &str, keys: &str) {
    let d = workdir(name);
    std::fs::write(d.join("a.txt"), "first line\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "a.txt"], &[]);
    t.ready().keys(keys);
    assert_eq!(t.exit(), 0);
    t.assert_final_leave(1);
}

#[test]
fn keyboard_quit_unwinds_a_running_scheme_command() {
    let d = workdir("scheme-command-interrupt");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(d.join("config/edwin/init.scm"), r#"
        (define (spin-until-key step)
          (guard (e ((command-interrupted? e) (write-region #f #f (string-append step ".caught"))))
            (dynamic-wind (lambda () #f)
              (lambda () (write-region #f #f (string-append step ".entered")) (do () (#f)))
              (lambda () (insert "cleaned")))))
        (define (spin-three-times prefix)
          (do ((i 0 (+ i 1))) ((= i 3)) (spin-until-key (string-append prefix (number->string i)))))
        (define-command (spin-here) (spin-three-times "here"))
        (define-command (spin-as-owner) (:where 'server) (spin-three-times "owner"))
        (global-set-key "C-x J" 'spin-here)
        (global-set-key "C-x K" 'spin-as-owner)
    "#).unwrap();
    std::fs::write(d.join("sample.txt"), "end\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "sample.txt"], &[]);
    t.ready();
    for (key, prefix) in [("\x18J", "here"), ("\x18K", "owner")] {
        t.keys(key);
        for i in 0..3 {
            // Seeing the published name is not a receipt: unlinking it here can
            // make write-region fail its final link-count check. Only observe it.
            let entered = d.join(format!("{prefix}{i}.entered"));
            let caught = d.join(format!("{prefix}{i}.caught"));
            t.wait_until("command entered its dynamic extent", |_| entered.exists().then_some(()));
            t.keys("\x07");
            t.wait_until("Scheme guard caught the keyboard interrupt", |_| caught.exists().then_some(()));
        }
    }
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("sample.txt")), format!("{}end\n", "cleaned".repeat(6)));
}

/// M-: evaluates beside the command loop. Its question shows, and the answer does not go into the file.
#[test]
fn a_question_of_an_evaluated_expression_is_asked() {
    let dir = workdir("evaluated-question");
    std::fs::write(dir.join("a.txt"), "text\n").unwrap();
    let mut t = Pty::spawn(&dir, &["-nw", "a.txt"], &[]);
    t.ready().keys_until("\x1b:(and (y-or-n-p \"Sure?\") (y-or-n-p \"Quite?\") (message \"answered\"))\r", b"Sure?");
    t.keys_until("y", b"Quite?");
    t.keys_until("y", b"answered");
    t.keys("ZZ");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(dir.join("a.txt")), "text\n");
}

#[test]
fn prescient_choices_merge_across_native_processes() {
    let d = workdir("shared-prescient");
    let state = d.join("state/edwin");
    std::fs::create_dir_all(&state).unwrap();
    let storage = state.join("storage.json");
    std::fs::write(
        &storage,
        r#"{"edwin:prescient":"{\"tick\":0,\"kinds\":{}}"}"#,
    )
    .unwrap();
    std::fs::write(d.join("a.txt"), "one\ntwo\n").unwrap();
    let mut a = Pty::spawn(&d, &["-nw", "a.txt"], &[]);
    let mut b = Pty::spawn(&d, &["-nw", "a.txt"], &[]);
    let mut stale = Pty::spawn(&d, &["-nw", "a.txt"], &[]);
    a.ready();
    b.ready();
    stale.ready();
    a.keys("\x1bxbeginning-of-buffer\r\x1bxbeginning-of-line\r");
    b.keys("\x1bxend-of-buffer\r\x1bxbeginning-of-line\r");
    a.send_raw(b"\x18\x03");
    b.send_raw(b"\x18\x03");
    assert_eq!(a.exit(), 0);
    assert_eq!(b.exit(), 0);

    // The third process opened storage before either update, then flushes only unrelated tables.
    stale.keys("\x18\x03");
    assert_eq!(stale.exit(), 0);
    let saved = read(storage);
    for (key, count) in [
        ("beginning-of-buffer", 1),
        ("end-of-buffer", 1),
        ("beginning-of-line", 2),
    ] {
        assert!(saved.contains(&format!(r#"\"{key}\":[{count},"#)), "{saved}");
    }
    assert!(saved.contains(r#"\"tick\":4,"#), "{saved}");
}

/// A held settings lock stands for a disk that takes its time.
#[test]
fn a_settings_write_under_way_holds_up_no_key_but_does_hold_up_quitting() {
    let d = workdir("slow-settings");
    let state = d.join("state/edwin");
    std::fs::create_dir_all(&state).unwrap();
    let storage = state.join("storage.json");
    // JSON.stringify writes a lone surrogate, which a file name that is not UTF-8 brings, as an escape.
    std::fs::write(&storage, r#"{"kept \ud800":"value \udfff"}"#).unwrap();
    std::fs::write(d.join("a.txt"), "one\ntwo\n").unwrap();
    let lock = std::fs::File::create(state.join("storage.json.lock")).unwrap();
    lock.lock().unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "a.txt"], &[]);
    t.ready();
    t.keys("\x1bxend-of-buffer\r");
    t.pump(1500); // The choice is saved after half a second; its write now waits for the lock.
    t.keys_until("\x1b:(message \"still %d\" (+ 40 2))\r", b"still 42");
    t.send_raw(b"\x18\x03");
    t.pump(1500);
    t.reap(false);
    assert!(t.status.is_none(), "quit before the settings were written");
    assert!(!read(&storage).contains("end-of-buffer"));
    drop(lock);
    assert_eq!(t.exit(), 0);
    let saved = read(&storage);
    assert!(saved.contains(r#"\"end-of-buffer\":[1,"#), "{saved}");
    assert!(saved.contains(r#""kept \ud800":"value \udfff""#), "{saved}");
}

#[test]
fn git_status_reads_no_directory_while_edwin_writes_its_state_there() {
    let d = workdir("status-and-state");
    let state = d.join("state/edwin");
    std::fs::create_dir_all(&state).unwrap();
    let run = |args: &[&str]| assert!(std::process::Command::new("git").current_dir(&d)
        .args(args).status().unwrap().success());
    run(&["init", "-q"]);
    std::fs::write(d.join("tracked.txt"), "staged\n").unwrap();
    run(&["add", "--", "tracked.txt"]);
    std::fs::write(d.join("tracked.txt"), "working\n").unwrap();
    let lock = std::fs::File::create(state.join("storage.json.lock")).unwrap();
    lock.lock().unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "tracked.txt"], &[]);
    t.ready();
    t.keys("\x1bxend-of-buffer\r");
    t.pump(1500); // The write of this choice now waits for the lock.
    let from = t.out.len();
    t.keys(" gg");
    t.pump(1500);
    assert!(!contains(&t.out[from..], b"Unstaged changes"), "the status was read during the write");
    drop(lock);
    t.wait_for(from, b"Unstaged changes");
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn git_status_does_not_wait_for_state_written_outside_the_repository() {
    let d = workdir("status-beside-state");
    let repo = d.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let state = d.join("state/edwin");
    std::fs::create_dir_all(&state).unwrap();
    let run = |args: &[&str]| assert!(std::process::Command::new("git").current_dir(&repo)
        .args(args).status().unwrap().success());
    run(&["init", "-q"]);
    std::fs::write(repo.join("tracked.txt"), "staged\n").unwrap();
    run(&["add", "--", "tracked.txt"]);
    std::fs::write(repo.join("tracked.txt"), "working\n").unwrap();
    let lock = std::fs::File::create(state.join("storage.json.lock")).unwrap();
    lock.lock().unwrap();
    let mut t = Pty::spawn(&repo, &["-nw", "tracked.txt"],
        &[("HOME", d.to_str().unwrap()), ("XDG_STATE_HOME", d.join("state").to_str().unwrap())]);
    t.ready();
    t.keys("\x1bxend-of-buffer\r");
    t.pump(1500); // The write of this choice now waits for the lock.
    t.keys_until(" gg", b"Unstaged changes");
    drop(lock);
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn unreadable_settings_are_never_replaced() {
    let d = workdir("unreadable-settings");
    let state = d.join("state/edwin");
    std::fs::create_dir_all(&state).unwrap();
    let storage = state.join("storage.json");
    std::fs::write(&storage, r#"{"edwin:one":"1","edwin:tw"#).unwrap();
    std::fs::write(d.join("a.txt"), "one\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "a.txt"], &[]);
    t.ready();
    t.keys_until("\x1bxend-of-buffer\r", b"Settings are not saved: repair or remove ");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(&storage), r#"{"edwin:one":"1","edwin:tw"#);
}

#[test]
fn settings_are_saved_again_when_the_unreadable_file_is_gone() {
    let d = workdir("removed-settings");
    let state = d.join("state/edwin");
    std::fs::create_dir_all(&state).unwrap();
    let storage = state.join("storage.json");
    std::fs::write(&storage, "[]").unwrap();
    std::fs::write(d.join("a.txt"), "one\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "a.txt"], &[]);
    t.ready().keys_until("\x1bxend-of-buffer\r", b"Settings are not saved: repair or remove ");
    std::fs::remove_file(&storage).unwrap();
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
    let saved = read(&storage);
    assert!(saved.contains("end-of-buffer"), "{saved}");
}

#[test]
fn c_x_c_c_leaves_terminal_silent() {
    quit_leaves_terminal("leave-c-x-c-c", "\x18\x03");
}

#[test]
fn q_leaves_terminal_silent() {
    quit_leaves_terminal("leave-q", ":q\r");
}

#[test]
fn qa_bang_leaves_terminal_silent() {
    quit_leaves_terminal("leave-qa", ":qa!\r");
}

#[test]
fn zz_leaves_terminal_silent() {
    quit_leaves_terminal("leave-zz", "ZZ");
}

#[test]
fn wq_saves_and_exits_zero() {
    let d = workdir("wq");
    std::fs::write(d.join("a.txt"), "hello\nworld\n").unwrap();
    let mut t = Pty::spawn(&d, &["a.txt"], &[]);
    t.ready().keys("Ofirst").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("a.txt")), "first\nhello\nworld\n");
}

#[test]
fn cq_exits_nonzero_and_saves_nothing() {
    let d = workdir("cq");
    std::fs::write(d.join("COMMIT_EDITMSG"), "msg\n").unwrap();
    let mut t = Pty::spawn(&d, &["COMMIT_EDITMSG"], &[]);
    t.ready().keys_until("dd:q\r", b"E37");
    t.keys(":cq\r");
    assert_eq!(t.exit(), 1);
    t.assert_final_leave(1);
    assert_eq!(read(d.join("COMMIT_EDITMSG")), "msg\n");
    let mut t = Pty::spawn(&d, &["COMMIT_EDITMSG"], &[]);
    t.ready().keys(":cq 3\r");
    assert_eq!(t.exit(), 3);
    t.assert_final_leave(1);
}

/// D as the home of a Claude Code session of this process, which so stands where Claude Code does: made up, its last
/// answer ANSWER.
#[cfg(target_os = "linux")]
fn claude_session(d: &Path, answer: &str) {
    let (sessions, project) = (d.join(".claude/sessions"), d.join(".claude/projects/-made-up"));
    std::fs::create_dir_all(&sessions).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    let stat = read("/proc/self/stat");
    let started = stat.rsplit(')').next().unwrap().split_whitespace().nth(19).unwrap();
    std::fs::write(sessions.join(format!("{}.json", std::process::id())), format!(r#"{{"sessionId":"made-up","cwd":"/made/up","procStart":"{started}"}}"#)).unwrap();
    std::fs::write(project.join("made-up.jsonl"), [
        r#"{"type":"user","uuid":"a","parentUuid":null,"timestamp":"2026-01-05T09:00:00Z","message":{"role":"user","content":"Water the beds"}}"#.to_string(),
        format!(r#"{{"type":"assistant","uuid":"b","parentUuid":"a","timestamp":"2026-01-05T09:01:00Z","message":{{"role":"assistant","content":[{{"type":"text","text":"{answer}"}}]}}}}"#),
    ].map(|l| l + "\n").concat()).unwrap();
}

/// However the prompt is left, the agent gets the prompt and nothing of the pane.
#[cfg(target_os = "linux")]
#[test]
fn the_prompt_window_gives_back_the_prompt_alone() {
    for (n, (keys, code, text)) in [
        (":wq\r", 0, "Hi draft"), ("ZZ", 0, "Hi draft"), (":x\r", 0, "Hi draft"), ("\x18\x03", 0, "Hi draft"),
        (":cq\r", 1, "draft"), (":q!\r", 0, "draft"), ("ZQ", 0, "draft"),
        // From within the pane.
        ("\x1bo:wq\r", 0, "Hi draft"), ("\x1boZZ", 0, "Hi draft"), ("\x1bo\x18\x03", 0, "Hi draft"), ("\x1bo:cq\r", 1, "draft"),
    ].into_iter().enumerate() {
        let d = workdir(&format!("prompt-window-{n}"));
        claude_session(&d, "The beds are wet.");
        std::fs::write(d.join("claude-prompt-1.md"), "draft").unwrap();
        let mut t = Pty::spawn(&d, &["-f", "prompt-window", "claude-prompt-1.md"], &[]);
        t.ready().wait_for(0, b"The beds are wet.");
        t.keys_until("iHi ", b"INSERT");
        // :q!, :cq and ZQ hold for the text and the window seen when they were typed.
        t.keys_until("\x1b[27u", b"NORMAL");
        let keys = keys.strip_prefix("\x1bo").map_or(keys, |rest| { t.keys_until("\x1bo", b"NORMAL"); rest });
        t.keys(keys);
        assert_eq!(t.exit(), code, "{keys:?}");
        // As every file it saves, it ends with a line break.
        assert_eq!(read(d.join("claude-prompt-1.md")).trim_end_matches('\n'), text, "{keys:?}");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn two_prompts_in_one_edwind_keep_their_conversations() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let mut frames = ["one", "two"].map(|name| {
        let d = workdir(&format!("prompt-window-{name}"));
        claude_session(&d, &format!("The answer of {name}."));
        std::fs::write(d.join("claude-prompt-1.md"), "").unwrap();
        let t = Pty::spawn_program(&d, &client(&d), &["--socket", &up.socket, "-f", "prompt-window", "claude-prompt-1.md"], &[]);
        (name, d, t)
    });
    for (name, _, t) in &mut frames {
        t.ready().wait_for(0, format!("The answer of {name}.").as_bytes());
        t.keys(&format!("iFor {name}"));
    }
    for (name, d, t) in &mut frames {
        t.keys("\x18\x03");
        assert_eq!(t.exit(), 0);
        assert_eq!(read(d.join("claude-prompt-1.md")).trim_end(), format!("For {name}"));
    }
    up.finish();
}

#[test]
fn q_refuses_changes_until_bang() {
    let d = workdir("q");
    std::fs::write(d.join("b.txt"), "one\n").unwrap();
    let mut t = Pty::spawn(&d, &["b.txt"], &[]);
    t.ready().keys_until("x:q\r", b"E37");
    assert!(t.status.is_none(), ":q left with changes");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("b.txt")), "one\n");
}

#[test]
fn zz_and_c_x_c_c_save_then_leave() {
    let d = workdir("zz");
    std::fs::write(d.join("z.txt"), "z\n").unwrap();
    let mut t = Pty::spawn(&d, &["z.txt"], &[]);
    t.ready().keys("Atwo").esc().keys("ZZ");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("z.txt")), "ztwo\n");
    let mut t = Pty::spawn(&d, &["z.txt"], &[]);
    t.ready().keys_until("x\x18\x03", b"Save file ");
    t.keys("y");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("z.txt")).len(), 4);
}

#[test]
fn a_new_file_ends_in_a_newline() {
    let d = workdir("new");
    let mut t = Pty::spawn(&d, &["sub-new.txt"], &[]);
    t.ready();
    assert!(contains(&t.out, b"[New]"));
    t.keys("ihi").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("sub-new.txt")), "hi\n");
}

fn dirty_excerpt_list(t: &mut Pty) {
    t.resize(180, 24);
    t.ready().keys("Ax").esc();
    t.keys_until(":(switch-to-buffer (compose-excerpts \"*Native Authority*\" (list (vector (current-buffer) 1 2))))\r",
        b"*Native Authority*");
}

#[test]
fn list_save_never_creates_a_dangling_link_referent() {
    let d = workdir("list-save-dangling");
    let mut t = Pty::spawn(&d, &["note.txt"], &[("TMPDIR", "/nonexistent")]);
    dirty_excerpt_list(&mut t);
    let path = d.join("note.txt");
    std::os::unix::fs::symlink("unvisited.txt", &path).unwrap();
    t.keys_until("\x1bxsave-source-at-point\r", b"Saved:");
    assert!(!d.join("unvisited.txt").exists());
    assert!(std::fs::symlink_metadata(&path).unwrap().is_symlink());
    assert_eq!(t.keys(":qa!\r").exit(), 0);
}

#[test]
fn list_save_refuses_same_size_changed_bytes_with_restored_mtime() {
    use std::fs::{File, FileTimes};
    let d = workdir("list-save-stamp");
    let path = d.join("note.txt");
    std::fs::write(&path, "before\n").unwrap();
    let mut t = Pty::spawn(&d, &["note.txt"], &[("TMPDIR", "/nonexistent")]);
    dirty_excerpt_list(&mut t);
    let mtime = std::fs::metadata(&path).unwrap().modified().unwrap();
    std::fs::write(&path, "theirs\n").unwrap();
    File::open(&path).unwrap().set_times(FileTimes::new().set_modified(mtime)).unwrap();
    assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), mtime);
    t.keys_until("\x1bxsave-source-at-point\r", b"Saved:");
    assert_eq!(read(&path), "theirs\n");
    assert_eq!(t.keys(":qa!\r").exit(), 0);
}

#[test]
fn list_save_asks_before_replacing_a_read_only_file_and_preserves_mode() {
    use std::os::unix::fs::PermissionsExt;
    let d = workdir("list-save-permission");
    let path = d.join("note.txt");
    std::fs::write(&path, "before\n").unwrap();
    let mut t = Pty::spawn(&d, &["note.txt"], &[("TMPDIR", "/nonexistent")]);
    dirty_excerpt_list(&mut t);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
    t.keys_until("\x1bxsave-source-at-point\r", b"read-only");
    assert_eq!(read(&path), "before\n");
    t.keys_until("n", b"Saved: none");
    assert_eq!(read(&path), "before\n");
    t.keys_until("\x1bxsave-source-at-point\r", b"read-only");
    t.keys_until("y", b"Failed: none");
    assert_eq!(read(&path), "beforex\n");
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o444);
    assert_eq!(t.keys(":qa!\r").exit(), 0);
}

#[test]
fn files_keep_their_line_ends_mode_and_links() {
    use std::os::unix::fs::PermissionsExt;
    let d = workdir("shape");
    std::fs::write(d.join("dos.txt"), "\u{feff}one\r\ntwo\r\n").unwrap();
    std::fs::write(d.join("target.txt"), "t\n").unwrap();
    std::os::unix::fs::symlink("target.txt", d.join("link.txt")).unwrap();
    std::fs::set_permissions(d.join("target.txt"), std::fs::Permissions::from_mode(0o640)).unwrap();
    let mut t = Pty::spawn(&d, &["dos.txt"], &[]);
    t.ready()
        .keys("Ax")
        .esc()
        .keys(":w\r:e link.txt\r")
        .keys("Ay")
        .esc()
        .keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(
        std::fs::read(d.join("dos.txt")).unwrap(),
        "\u{feff}onex\r\ntwo\r\n".as_bytes()
    );
    assert!(
        std::fs::symlink_metadata(d.join("link.txt"))
            .unwrap()
            .file_type()
            .is_symlink(),
        "the link was replaced by a file"
    );
    assert_eq!(read(d.join("target.txt")), "ty\n");
    assert_eq!(
        std::fs::metadata(d.join("target.txt"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o640
    );
}

fn utf16_bom(text: &str, little_endian: bool) -> Vec<u8> {
    let mut bytes = Vec::with_capacity((text.len() + 1) * 2);
    for cp in "\u{feff}".encode_utf16().chain(text.encode_utf16()) {
        bytes.extend(if little_endian { cp.to_le_bytes() } else { cp.to_be_bytes() });
    }
    bytes
}

#[test]
fn write_file_forces_byte_exact_round_trips_without_text_edits() {
    let d = workdir("coding-roundtrip");
    let cases = [
        ("with-bom.txt", "\u{feff}utf8-bom-é\n".as_bytes().to_vec()),
        ("little.txt", utf16_bom("little-endian 🦉\r\n", true)),
        ("big.txt", utf16_bom("big-endian 🦉\n", false)),
        ("latin.txt", b"latin caf\xe9\n".to_vec()),
        ("malformed.txt", b"malformed \xc3(\xff\r\n".to_vec()),
        ("dos.txt", b"crlf text\r\nsecond line\r\n".to_vec()),
    ];
    for (name, bytes) in &cases {
        std::fs::write(d.join(name), bytes).unwrap();
    }
    let mut t = Pty::spawn(&d, &[cases[0].0], &[]);
    t.ready();
    for (i, (name, bytes)) in cases.iter().enumerate() {
        if i > 0 {
            t.keys(&format!(":e {name}\r"));
        }
        let copy = format!("{name}.copy");
        let from = t.out.len();
        // :saveas invokes write-file, which writes even though the buffer is not modified.
        t.keys(&format!(":sav {copy}\r"));
        t.wait_for(from, format!("Wrote {copy}").as_bytes());
        assert_eq!(&std::fs::read(d.join(copy)).unwrap(), bytes, "{name}");
    }
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn export_shared_html_uses_the_live_buffer_without_saving_it() {
    let d = workdir("shared-html");
    std::fs::write(d.join("note.md"), "# Note\n").unwrap();
    let mut t = Pty::spawn(&d, &["note.md"], &[]);
    t.ready().keys("A </script><b>literal</b>").esc();
    t.keys_until("\x1bxexport-shared-html\r", b"Export shared HTML to:");
    t.keys_until("copy.html\r", b"Wrote copy.html");
    let html = read(d.join("copy.html"));
    let data = html
        .split_once("id=\"edwin-data\">")
        .unwrap()
        .1
        .split_once("</script>")
        .unwrap()
        .0;
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(data).unwrap(),
        serde_json::json!({"text": "# Note </script><b>literal</b>\n", "mode": "markdown", "keys": "plain"})
    );
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("note.md")), "# Note\n");
}

#[test]
fn terminal_strudel_can_export_but_cannot_play() {
    let d = workdir("shared-strudel");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(require 'strudel)\n(set! strudel-library \"https://music.example.test/runner.html\")\n",
    )
    .unwrap();
    std::fs::write(d.join("song.md"), "```strudel\nnote(\"c3\")\n```\n").unwrap();
    let mut t = Pty::spawn(&d, &["song.md"], &[]);
    t.ready();
    t.keys_until("\x1bxstrudel-stop\r", b"Strudel sound needs the browser");
    t.keys_until("\x1bxexport-shared-html\r", b"Export shared HTML to:");
    t.keys_until("song.html\r", b"Wrote song.html");
    let html = read(d.join("song.html"));
    let policy = html.split_once("Content-Security-Policy\" content=\"").unwrap().1
        .split_once('"').unwrap().0;
    assert!(policy.ends_with("; frame-src https://music.example.test"));
    assert!(!policy.contains("unsafe-eval"));
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_notes_backlinks_use_disk_and_unsaved_markdown() {
    let d = workdir("standalone-notes-backlinks");
    let notes = d.join("corpus");
    std::fs::create_dir(&notes).unwrap();
    let source = "# Source\n\nSaved source [[Target]]\n";
    for (file, text) in [
        ("target.md", "# Target\n\nOnly in target.\n"),
        ("alt.md", "---\nid: offline-note-id\n---\n# Alternate\n\nUnopened alternate note. ^alt-anchor\n- TODO Corpus task\n"),
        ("source.md", source),
        ("external.md", "# External\n\nTarget occurs here without a link.\n"),
        ("ignored.txt", "# Ignored\n\n[[Target]]\n"),
    ] {
        std::fs::write(notes.join(file), text).unwrap();
    }
    let mut t = Pty::spawn(
        &d,
        &["corpus/target.md"],
        &[("EDWIN_NOTES_DIR", notes.to_str().unwrap())],
    );
    let backlinks = "\x1bxnotes-backlinks\r";
    t.ready().wait_for(0, b"Only in target.");
    t.keys_until(backlinks, b"source.md:3:");
    t.keys_until("\x18o\x1bxmarkdown-unlinked-mentions\r", b"Target occurs here without a link.");
    t.keys_until("\x1bxnotes-tasks\r", b"TODO Corpus task");
    t.keys_until("\x1bxnotes-grep\r", b"Notes grep regexp:");
    t.keys_until("Unopened alternate note\r", b"alt.md:6:");
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys_until(
        concat!(
            r#"(let ((text (markdown-resolve-ref "Alternate#alt-anchor"))) (if (equal? text "Unopened alternate note.") (string-append "Unopened reference" " resolved") (error "Unexpected preview" text)))"#,
            "\r",
        ),
        b"Unopened reference resolved",
    );

    // The dirty Markdown source replaces its saved link; the .txt link is not indexed.
    t.keys_until(":e corpus/source.md\r", b"Saved source");
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys_until(
        concat!(
            r##"(begin (erase-buffer) (insert "# Source\n\n[[Alternate]]\n") (goto-char 14) "##,
            r#"(let ((old (notes-backlinks "Target")) (new (notes-backlinks "Alternate"))) "#,
            r#"(if (and (null? old) (equal? (map (lambda (link) (cdr (assq 'srcFile link))) new) '("source.md"))) "#,
            r#"(string-append "Unsaved overlay" " indexed") (error "Unexpected backlinks" old new))))"#,
            "\r",
        ),
        b"Unsaved overlay indexed",
    );
    t.keys_until("\x1bxwiki-follow\r", b"Unopened alternate note.");
    assert_eq!(read(notes.join("source.md")), source);

    // Replace an unvisited note from outside the editor, after the first queries built the index.
    let replacement = notes.join("pending.tmp");
    let external = notes.join("external.md");
    std::fs::write(&replacement, "# External\n\nChanged on disk.\n[[Target]]\n").unwrap();
    std::fs::rename(&replacement, &external).unwrap();
    t.keys_until(":e corpus/target.md\r", b"Only in target.");
    t.keys_until(backlinks, b"external.md:4:");

    std::fs::remove_file(external).unwrap();
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys_until(
        concat!(
            r#"(let ((links (notes-backlinks "Target"))) (if (null? links) "#,
            r#"(string-append "Deleted backlink" " gone") (error "Unexpected backlinks" links)))"#,
            "\r",
        ),
        b"Deleted backlink gone",
    );
    t.keys(":qa!\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(notes.join("source.md")), source);
}

#[test]
fn large_interactive_visit_preserves_utf16_bom_and_crlf_when_saved() {
    let d = workdir("large-visit-coding");
    std::fs::write(d.join("origin.txt"), "original buffer\n").unwrap();
    let body = "More text with é and 𝄞.\r\n".repeat(8192);
    let file = d.join("large.txt");
    std::fs::write(&file, utf16_bom(&format!("café header\r\n{body}"), false)).unwrap();
    let mut t = Pty::spawn(&d, &["origin.txt"], &[]);
    t.ready();
    let from = t.out.len();
    t.keys(":e large.txt\r");
    t.wait_for(from, "café header".as_bytes());
    let from = t.out.len();
    t.keys("A!").wait_for(from, b"-- INSERT --");
    let from = t.out.len();
    t.esc().wait_for(from, b"\x1b[2 q");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(std::fs::read(file).unwrap(), utf16_bom(&format!("café header!\r\n{body}"), false));
}

#[test]
fn explicit_revert_and_save_coding_override_auto_detection() {
    let d = workdir("coding-commands");
    let p = d.join("coding.txt");
    std::fs::write(&p, "café\r\n").unwrap();
    let mut t = Pty::spawn(&d, &["coding.txt"], &[]);
    t.ready().wait_for(0, "café".as_bytes());
    let from = t.out.len();
    t.keys("\x1bxrevert-buffer-with-coding-system\r");
    t.wait_for(from, b"Coding system:");
    t.keys("latin-1\r");
    t.wait_for(from, "cafÃ©".as_bytes());
    let from = t.out.len();
    t.keys("\x1bxrevert-buffer-with-coding-system\r");
    t.wait_for(from, b"Coding system:");
    t.keys("utf-8\r");
    t.wait_for(from, "café".as_bytes());
    let from = t.out.len();
    t.keys("\x1bxset-buffer-file-coding-system\r");
    t.wait_for(from, b"Coding system:");
    t.keys("utf-16be\r").keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(std::fs::read(p).unwrap(), utf16_bom("café\r\n", false));
}

#[test]
fn named_evil_writes_keep_the_format_and_save_the_visited_alias() {
    let d = workdir("named-write");
    let original = d.join("original.txt");
    std::fs::write(&original, utf16_bom("one\r\n", true)).unwrap();
    std::fs::hard_link(&original, d.join("alias.txt")).unwrap();
    std::fs::write(d.join("binary.dat"), b"a\0\xff").unwrap();
    let mut t = Pty::spawn(&d, &["original.txt"], &[]);
    t.ready().keys("Ax").esc().keys(":w alias.txt\r");
    t.wait_for(0, b"Wrote original.txt");
    assert_eq!(std::fs::read(&original).unwrap(), utf16_bom("onex\r\n", true));
    let from = t.out.len();
    t.keys(":w copy.txt\r").wait_for(from, b"Wrote copy.txt");
    assert_eq!(std::fs::read(d.join("copy.txt")).unwrap(), utf16_bom("onex\r\n", true));
    let from = t.out.len();
    t.keys(":e binary.dat\r").wait_for(from, b"Binary file opened read-only");
    let from = t.out.len();
    t.keys(":w ./binary.dat\r").wait_for(from, b"Buffer is read-only");
    assert_eq!(std::fs::read(d.join("binary.dat")).unwrap(), b"a\0\xff");
    assert_eq!(t.keys(":q\r").exit(), 0);
}

#[test]
fn local_encoding_failure_does_not_touch_a_linked_target() {
    use std::os::unix::fs::{symlink, MetadataExt};
    let d = workdir("linked-encode-failure");
    let target = d.join("target.txt");
    let original = b"caf\xe9\r\n";
    std::fs::write(&target, original).unwrap();
    std::fs::hard_link(&target, d.join("hard.txt")).unwrap();
    symlink("target.txt", d.join("soft.txt")).unwrap();
    let inode = std::fs::metadata(&target).unwrap().ino();
    for path in ["hard.txt", "soft.txt"] {
        let mut t = Pty::spawn(&d, &[path], &[]);
        t.resize(160, 24);
        t.ready().keys("A€").esc().keys(":w\r");
        t.wait_for(0, b"cannot be saved as Latin-1");
        assert_eq!(std::fs::read(&target).unwrap(), original);
        assert_eq!(std::fs::metadata(d.join(path)).unwrap().ino(), inode);
        assert_eq!(t.keys(":q!\r").exit(), 0);
    }
}

#[test]
fn ordinary_save_never_falls_back_to_an_in_place_write() {
    use std::os::unix::fs::PermissionsExt;
    if unsafe { libc::geteuid() } == 0 { return; } // Root can create staging files in a 0555 directory.
    let d = workdir("save-no-staging-permission");
    let folder = d.join("locked");
    let file = folder.join("note.txt");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(&file, b"original\n").unwrap();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o555)).unwrap();
    let mut t = Pty::spawn(&d, &["locked/note.txt"], &[]);
    t.resize(160, 24);
    t.ready().keys("Ax").esc().keys(":w\r");
    t.wait_for(0, b"Permission denied");
    assert_eq!(std::fs::read(&file).unwrap(), b"original\n");
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn local_plain_revert_reuses_only_the_unchanged_read_override() {
    let d = workdir("local-read-coding");
    let p = d.join("coding.txt");
    let bytes = b"A\0B\0";
    std::fs::write(&p, bytes).unwrap();
    let mut t = Pty::spawn(&d, &["coding.txt"], &[]);
    t.resize(160, 24);
    t.ready().wait_for(0, b"Binary file opened read-only");
    let from = t.out.len();
    t.keys("\x1bxrevert-buffer-with-coding-system\r");
    t.wait_for(from, b"Coding system:");
    t.keys("utf-16le\r");
    t.wait_for(from, b"reloaded");
    let from = t.out.len();
    t.keys(":(set-buffer-file-coding-system 'latin-1)\r");
    t.keys("\x1bxrevert-buffer\r").wait_for(from, b"Discard edits");
    t.keys("y").wait_for(from, b"reloaded");
    t.keys(":w copy.txt\r").wait_for(from, b"Wrote copy.txt");
    assert_eq!(std::fs::read(d.join("copy.txt")).unwrap(), bytes);
    std::fs::write(&p, b"changed on disk").unwrap();
    let from = t.out.len();
    t.keys("\x1bxrevert-buffer\r").wait_for(from, b"changed on disk");
    assert_eq!(t.keys(":q\r").exit(), 0);
}

#[test]
fn ordinary_local_open_refuses_a_sparse_file_over_the_byte_limit() {
    let d = workdir("native-size-cap");
    let huge = std::fs::File::create(d.join("huge.txt")).unwrap();
    huge.set_len(1024 * 1024 * 1024).unwrap();
    let mut t = Pty::spawn(&d, &["huge.txt"], &[]);
    t.ready().wait_for(0, b"file exceeds 33554432 bytes");
    assert_eq!(t.keys(":q\r").exit(), 0);
}

#[test]
fn session_restore_bounds_state_and_never_opens_unvisited_files() {
    let d = workdir("layout-regular");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(set! edwin-start-screen #f)\n(set! layout-restore-last-session #t)\n",
    )
    .unwrap();
    let layouts = d.join("state/edwin/layouts");
    std::fs::create_dir_all(&layouts).unwrap();
    let session = layouts.join("session-local.json");
    let layout = |name: &str| {
        format!(
            r#"{{"version":1,"selected":0,"tabs":[{{"selected":0,"root":{{"buffer":{{"kind":"file","name":"{name}"}},"point":0,"start":0,"hscroll":0,"previous":[]}},"history":[]}}]}}"#
        )
    };

    // The limit is in on-disk bytes, including a BOM and CRLF. An exact fit is allowed.
    let mut exact = format!("\u{feff}{}\r\n", layout("shape.txt")).into_bytes();
    exact.resize(256 * 1024, b' ');
    std::fs::write(&session, &exact).unwrap();
    let shape = d.join("shape.txt");
    std::fs::write(&shape, "must not be visited\n").unwrap();
    let mut t = Pty::spawn(&d, &[], &[]);
    t.ready().keys_until(":(with-current-buffer \"*Messages*\" (number? (string-contains (buffer-string) \"shape.txt\")))\r", b"#t");
    t.keys_until(":(and (not (get-buffer \"shape.txt\")) (buffer-name))\r", b"*scratch*");
    assert_eq!(t.keys(":q\r").exit(), 0);

    // One more byte of valid JSON whitespace exceeds the layout-state cap.
    exact.push(b' ');
    std::fs::write(&session, exact).unwrap();
    let mut t = Pty::spawn(&d, &[], &[]);
    t.ready().wait_for(0, b"file exceeds 262144 bytes");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);

    let fifo = cstr(d.join("waiting.pipe").to_str().unwrap());
    // SAFETY: fifo is a NUL-terminated name in this test's own directory.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    std::fs::write(&session, layout("waiting.pipe")).unwrap();
    let mut t = Pty::spawn(&d, &[], &[]);
    // Neither restore nor startup blocks for a writer, and no placeholder is created.
    t.ready().keys_until(":(with-current-buffer \"*Messages*\" (number? (string-contains (buffer-string) \"waiting.pipe\")))\r", b"#t");
    t.keys_until(":(buffer-name)\r", b"*scratch*");
    assert_eq!(t.keys(":q\r").exit(), 0);

    // A normal visit must not wait for a writer either.
    let mut t = Pty::spawn(&d, &["waiting.pipe"], &[]);
    t.ready().wait_for(0, b"not a regular file");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);

    // The state file itself is untrusted too.
    std::fs::remove_file(&session).unwrap();
    let name = cstr(session.to_str().unwrap());
    // SAFETY: name is a NUL-terminated path in this test's own directory.
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    let mut t = Pty::spawn(&d, &[], &[]);
    t.ready().wait_for(0, b"not a regular file");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

/// Dired on the program's own files: the natives behind host.files.tree.
#[test]
fn dired_lists_and_changes_the_programs_own_directories() {
    let d = workdir("dired");
    std::fs::create_dir_all(d.join("sub/deep")).unwrap();
    std::fs::write(d.join("a.txt"), "a\n").unwrap();
    std::fs::write(d.join("b.txt"), "one\r\ntwo\r\n").unwrap();
    std::fs::write(d.join("sub/in.txt"), "inside\n").unwrap();
    std::os::unix::fs::symlink("in.txt", d.join("sub/ln")).unwrap();
    let mut t = Pty::spawn(&d, &["b.txt"], &[]);
    t.ready();
    // SPC f d offers the working directory; the listing shows a name with its mode and size.
    t.keys_until(" fd", b"Dired (directory):");
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"drwx");
    t.wait_for(from, b"-rw-");
    // Rename the open file: its buffer follows, and keeps its line ends.
    t.keys_until("/b.txt\rR", b"Rename b.txt to:");
    t.keys_until("c.txt\r", b"Renamed b.txt");
    // Copy a directory with a link in it, make directories, delete a file and a directory with contents.
    t.keys_until("/sub\rC", b"Copy sub to:");
    t.keys_until("copy\r", b"Copied sub");
    t.keys_until("+", b"Create directory:");
    t.keys("made/deeper\r");
    t.wait_until("created made/deeper", |_| d.join("made/deeper").is_dir().then_some(()));
    t.keys_until("/a.txt\rD", b"Delete a.txt?");
    t.keys_until("y", b"Deleted 1 of 1");
    t.keys_until("/sub\rD", b"Delete sub?");
    t.keys_until("y", b"is not empty.");
    t.keys_until("yes\r", b"Deleted 1 of 1");
    t.keys(":b c.txt\r").keys("Gothree").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert!(!d.join("b.txt").exists());
    assert_eq!(read(d.join("c.txt")), "one\r\ntwo\r\nthree\r\n");
    assert_eq!(read(d.join("copy/in.txt")), "inside\n");
    assert_eq!(
        std::fs::read_link(d.join("copy/ln")).unwrap(),
        Path::new("in.txt")
    );
    assert!(d.join("copy/deep").is_dir());
    assert!(d.join("made/deeper").is_dir());
    assert!(!d.join("a.txt").exists());
    assert!(!d.join("sub").exists());
}

#[test]
fn one_file_under_two_names_is_one_buffer() {
    let d = workdir("names");
    std::fs::write(d.join("real.txt"), "one\n").unwrap();
    std::os::unix::fs::symlink(d.join("real.txt"), d.join("alias.txt")).unwrap();
    let mut t = Pty::spawn(&d, &["real.txt"], &[]);
    t.ready();
    t.keys("Ax").esc();
    t.keys(":e ./alias.txt\r").keys("Ay").esc();
    t.keys(":e sub/../real.txt\r")
        .keys("Az")
        .esc()
        .keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("real.txt")), "onexyz\n");
    assert!(std::fs::symlink_metadata(d.join("alias.txt"))
        .unwrap()
        .file_type()
        .is_symlink());
}

#[test]
fn binary_files_open_read_only_and_refuse_writes() {
    let d = workdir("binary");
    std::fs::write(d.join("x.bin"), b"binary marker\n\0\xff\x80").unwrap();
    let mut t = Pty::spawn(&d, &["x.bin"], &[]);
    t.ready().wait_for(0, b"Binary file opened read-only (byte view)");
    t.wait_for(0, b"binary marker");
    t.keys("x").keys(":sav copy.bin\r").keys(":q\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(std::fs::read(d.join("x.bin")).unwrap(), b"binary marker\n\0\xff\x80");
    assert!(!d.join("copy.bin").exists());
}

// The Unix V8 bridge supports arbitrary filename bytes. Darwin filesystems may reject
// ill-formed UTF-8 names at creation instead of passing the bytes through.
#[cfg(target_os = "linux")]
#[test]
fn non_utf8_argv_cwd_symlink_and_dired_paths_round_trip() {
    let root = workdir("surrogate-paths");
    let d = root.join(OsStr::from_bytes(b"cwd-\x80"));
    std::fs::create_dir(&d).unwrap();
    let name = OsStr::from_bytes(b"file-\xff-\xef\xbf\xbd.txt");
    let alias = OsStr::from_bytes(b"alias-\xc3.txt");
    let similar = d.join("file-�-�.txt");
    std::fs::write(&similar, "different file\n").unwrap();
    std::fs::write(d.join(name), "original file\n").unwrap();
    std::os::unix::fs::symlink(name, d.join(alias)).unwrap();

    let mut t = Pty::spawn_os(&d, OsStr::new(BIN), [name, alias], &[]);
    t.ready().wait_for(0, b"original file");
    t.keys("Ax").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0, "{:?}", tail(&t.out));
    assert_eq!(read(d.join(name)), "original filex\n");
    assert_eq!(read(similar), "different file\n");
    assert_eq!(std::fs::read_link(d.join(alias)).unwrap().as_os_str(), name);

    let victim = OsStr::from_bytes(b"listed-\x81.txt");
    let names = d.join("names");
    std::fs::create_dir(&names).unwrap();
    std::fs::write(names.join(victim), "listed byte name\n").unwrap();
    let mut t = Pty::spawn(&d, &["names"], &[]);
    t.ready().wait_for(0, b"listed-");
    let from = t.out.len();
    t.keys("\r").wait_for(from, b"listed byte name");
    t.keys("A saved").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0, "{:?}", tail(&t.out));
    assert_eq!(read(names.join(victim)), "listed byte name saved\n");
}

#[cfg(target_os = "linux")]
#[test]
fn multicursor_save_preserves_encoding_and_filename_bytes() {
    let d = workdir("mc-coding");
    let name = OsStr::from_bytes(b"mc-\xff.txt");
    let similar = d.join("mc-�.txt");
    std::fs::write(d.join(name), b"caf\xe9\r\nth\xe9\r\n").unwrap();
    std::fs::write(&similar, "different file\n").unwrap();

    let mut t = Pty::spawn_os(&d, OsStr::new(BIN), [name], &[]);
    draw_containing(&mut t, DRAWN);
    t.resize(132, 24);
    draw_containing(&mut t, b"\x1b[2J"); // Wait for the 132-column frame before adding a cursor.
    t.keys("\x03mn"); // C-c m n
    let draw = draw_containing(&mut t, b"2 cursors");
    assert!(draw.contains("latin-1"));
    t.keys("iX").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0, "{:?}", tail(&t.out));
    assert_eq!(std::fs::read(d.join(name)).unwrap(), b"Xcaf\xe9\r\nXth\xe9\r\n");
    assert_eq!(read(similar), "different file\n");
}

#[cfg(target_os = "linux")]
#[test]
fn edwinclient_can_attach_through_a_non_utf8_socket_option() {
    let d = workdir("raw-socket");
    let socket = d.join(OsStr::from_bytes(b"edit-\xff.sock"));
    let listener = UnixListener::bind(&socket).unwrap();
    let c = client(&d);
    let mut inline = OsString::from("--socket=");
    inline.push(socket.as_os_str());
    for args in [
        &[OsStr::new("--socket"), socket.as_os_str(), OsStr::new("-e"), OsStr::new("1")][..],
        &[inline.as_os_str(), OsStr::new("-e"), OsStr::new("1")][..],
    ] {
        let mut t = Pty::spawn_os(&d, OsStr::new(&c), args.iter().copied(), &[]);
        let mut peer = accept_peer(&listener);
        expect_message(&mut peer, "\"t\":\"ping\"");
        peer.get_mut()
            .write_all(b"{\"t\":\"error\",\"code\":\"hello\",\"msg\":\"hello first\"}\n")
            .unwrap();
        expect_message(&mut peer, "\"t\":\"hello\"");
        drop(peer);
        assert_eq!(t.exit(), 1);
    }
}

/// A cloned repository decides what the .editorconfig search reads on every visit: a link to the terminal
/// (/dev/stdin, whose read never ends), a FIFO (whose open blocks) and a file past the 1 MiB bound are each
/// refused unread, as if absent, and the search goes on to the directory above, whose tab style applies.
/// (A link to /dev/zero is the terminal's case; it is not tested here, since before the bound it filled memory.)
#[test]
fn a_hostile_editorconfig_is_not_read() {
    let d = workdir("editorconfig");
    std::fs::write(
        d.join(".editorconfig"),
        "root = true\n[*]\nindent_style = tab\ntab_width = 4\n",
    )
    .unwrap();
    for sub in ["stdin", "fifo", "big"] {
        std::fs::create_dir(d.join(sub)).unwrap();
        std::fs::write(d.join(sub).join("a.txt"), "x\n").unwrap();
    }
    std::os::unix::fs::symlink("/dev/stdin", d.join("stdin/.editorconfig")).unwrap();
    let fifo = cstr(&d.join("fifo/.editorconfig").display().to_string());
    // SAFETY: a valid C string.
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let big = format!(
        "[*]\nindent_style = space\n{}",
        "# padding\n".repeat((1 << 20) / 10 + 1)
    );
    std::fs::write(d.join("big/.editorconfig"), big).unwrap();
    for sub in ["stdin", "fifo", "big"] {
        let mut t = Pty::spawn(&d.join(sub), &["a.txt"], &[]);
        t.ready().keys("i\t").esc().keys(":wq\r");
        assert_eq!(t.exit(), 0, "{sub}");
        assert_eq!(read(d.join(sub).join("a.txt")), "\tx\n", "{sub}");
    }
}

#[test]
fn plus_line_starts_on_that_line() {
    let d = workdir("args");
    std::fs::write(d.join("l.txt"), "1\n2\n3\n").unwrap();
    let mut t = Pty::spawn(&d, &["+2", "l.txt"], &[]);
    t.ready().keys("dd:wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("l.txt")), "1\n3\n");
}

/// The cell the last draw left the cursor on: the CSI y;x H before the cursor is shown (term.ts draw).
fn cursor_cell(out: &[u8]) -> (u32, u32) {
    let s = String::from_utf8_lossy(out);
    let end = s.rfind("H\x1b[?25h").expect("a drawn cursor");
    let start = s[..end].rfind("\x1b[").unwrap() + 2;
    let (y, x) = s[start..end].split_once(';').unwrap();
    (y.parse().unwrap(), x.parse().unwrap())
}

#[test]
fn plus_line_col_puts_the_cursor_on_that_cell() {
    let d = workdir("linecol");
    std::fs::write(d.join("l.txt"), "one\ntwo\nthree four\n").unwrap();
    // +3 gives the line's first cell, whatever sits left of the text; +3:5 is four cells on.
    let mut t = Pty::spawn(&d, &["+3", "l.txt"], &[]);
    t.ready();
    let (y, x) = cursor_cell(&t.out);
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
    let mut t = Pty::spawn(&d, &["+3:5", "l.txt"], &[]);
    t.ready();
    assert_eq!(
        cursor_cell(&t.out),
        (y, x + 4),
        "screen tail: {:?}",
        tail(&t.out)
    );
    t.keys("x:wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("l.txt")), "one\ntwo\nthre four\n");
}

#[test]
fn plus_line_col_counts_characters_and_stops_at_the_line_end() {
    for (text, arg, after) in [
        // One character that is two UTF-16 units.
        ("a\u{1F600}bc\n", "+1:3", "a\u{1F600}c\n"),
        // Past the end of the line: on its last character, as Vim puts it; not onto the next line.
        ("abc\nde\n", "+1:99", "ab\nde\n"),
        // Column 0 is the first, as line 0 is.
        ("ab\ncd\n", "+2:0", "ab\nd\n"),
        // Past the last line: on the last.
        ("ab\ncd\n", "+9:2", "ab\nc\n"),
    ] {
        let d = workdir("linecol-chars");
        std::fs::write(d.join("l.txt"), text).unwrap();
        let mut t = Pty::spawn(&d, &[arg, "l.txt"], &[]);
        t.ready().keys("x:wq\r");
        assert_eq!(t.exit(), 0, "{arg}");
        assert_eq!(read(d.join("l.txt")), after, "{arg} on {text:?}");
    }
    // Anything else after + is a file name, as Emacs takes it: main.rs and main.ts both leave it to the files.
    let d = workdir("linecol-name");
    let mut t = Pty::spawn(&d, &["+3:"], &[]);
    t.ready().keys("ihi").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("+3:")), "hi\n");
}

#[test]
fn command_catalog_keeps_editor_commands_visible_in_standalone() {
    fn catalog(t: &mut Pty, dir: &Path) -> std::collections::BTreeSet<String> {
        t.ready().keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
        t.keys("(begin (require 'markdown) (with-current-buffer (get-buffer-create \" *command-catalog*\") (insert (%apropos-text \"^\")) (write-region #f #f \"commands.out\")))\r");
        let path = dir.join("commands.out");
        let written = t.wait_until("written command catalog", |_| std::fs::read_to_string(&path).ok());
        t.keys(":q!\r");
        assert_eq!(t.exit(), 0);
        written
            .lines()
            .filter_map(|line| {
                let (name, rest) = line.split_once("  ")?;
                (rest == "command" || rest.starts_with("command  ")).then(|| name.to_owned())
            })
            .collect()
    }
    // Enumerate commands, not backends. Configured services are exercised separately.
    const ATTACHMENT_ONLY: &[&str] = &["list-clients"];
    let d = workdir("commands-standalone");
    let standalone = catalog(&mut Pty::spawn(&d, &[], &[]), &d);
    for name in [
        "find-file", "ai-agent", "ai-chat-use-external", "ai-chat-export-to-agent", "ai-chat-import-pi",
        "pi-send", "pi-steer", "pi-abort", "pi-model", "pi-forget", "brain-status",
        "notes-backlinks", "notes-grep", "notes-tasks", "notes-rebuild",
        "markdown-unlinked-mentions", "wiki-capf", "wiki-follow", "list-processes",
        "recover-unsaved-edits", "buffer-history", "undo-writer", "model-usage",
        "image-checkpoint", "image-generations", "image-rollback", "image-restart",
        "agent-sessions", "agent-session-open", "agent-session-answer", "agent-session-cancel",
        "agent-session-remove", "agent-prompt-compose", "agent-prompt-open", "agent-prompt-send",
    ] {
        assert!(standalone.contains(name), "standalone command missing: {name}");
    }
    if !have_node() {
        return;
    }
    for hub_enabled in [false, true] {
        let up = if hub_enabled { EdwindUp::start_with_agent_hub() } else { EdwindUp::start() };
        let d = workdir("commands-attached");
        let c = client(&d);
        let attached = catalog(&mut Pty::spawn_program(&d, &c, &["--socket", &up.socket], &[]), &d);
        up.finish();
        assert!(attached.contains("find-file") && attached.contains("ai-agent"));
        assert_eq!(attached.contains("agent-session-start"), hub_enabled);
        let missing: Vec<_> = attached.difference(&standalone)
            .filter(|name| !ATTACHMENT_ONLY.contains(&name.as_str()))
            .collect();
        assert!(missing.is_empty(), "hub enabled {hub_enabled}: attached-only editor commands: {missing:?}");
    }
}

#[test]
fn standalone_processes_use_native_ptys_and_report_their_lifecycle() {
    #[track_caller]
    fn eval(t: &mut Pty, form: &str, result: &[u8]) {
        t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
        t.keys(&form.replace('\n', " "));
        t.keys_until("\r", result);
    }

    let d = workdir("standalone-processes");
    let mut t = Pty::spawn(&d, &[], &[]);
    t.ready();
    eval(
        &mut t,
        r#"(begin
          (define fixture-output "")
          (define fixture-event #f)
          (define fixture-process
            (make-process :name "pty-fixture" :shell "sh" :buffer "*pty-fixture*"
              :command "stty -echo && trap 'printf final; trap - INT; kill -s INT \"$$\"' INT && printf first && IFS= read -r line && printf '%s' \"$line\" && IFS= read -r line"
              :filter (lambda (p text) (set! fixture-output (string-append fixture-output text)))
              :sentinel (lambda (p event)
                (set! fixture-event event)
                (set! fixture-output (string-append fixture-output "|sentinel")))))
          (define (await-fixture-output expected)
            (let loop ()
              (unless (equal? fixture-output expected)
                (unless (accept-process-output fixture-process 5)
                  (error "Unexpected PTY output" fixture-output))
                (loop))))
          (await-fixture-output "first")
          (list (process? fixture-process) (process-live-p fixture-process)
                (eq? fixture-process (get-process "pty-fixture"))
                (eq? fixture-process (get-buffer-process "*pty-fixture*"))))"#,
        b"(#t #t #t #t)",
    );

    t.keys_until("\x1bxlist-processes\r", b"pty-fixture");
    eval(
        &mut t,
        r#"(let* ((text (with-current-buffer "*Process List*" (buffer-string)))
                  (row (cadr (string-split text #\newline)))
                  (fields (filter (lambda (s) (not (string-null? s))) (string-split row #\space)))
                  (pid (string->number (cadr fields))))
             (list (equal? (car fields) (process-name fixture-process))
                   (and (integer? pid) (> pid 0) (= pid (process-id fixture-process)))
                   (caddr fields) (cadddr fields)))"#,
        br#"(#t #t "run" "*pty-fixture*")"#,
    );

    // Wait for the input-driven output before Ctrl-C flushes input. The trap
    // writes one last chunk before dying with SIGINT; the sentinel must follow it.
    eval(
        &mut t,
        r#"(begin
          (process-send-string fixture-process "second\n")
          (await-fixture-output "firstsecond")
          (interrupt-process fixture-process)
          (list (process-wait fixture-process 5) (process-status fixture-process)
                (process-exit-status fixture-process) (process-live-p fixture-process)
                fixture-output fixture-event))"#,
        br#"(2 signal 2 #f "firstsecondfinal|sentinel" "interrupt\n")"#,
    );

    eval(
        &mut t,
        r#"(let* ((p (start-process "argv-fixture" "*argv*" "sh"
                         "-c" "printf '%s' \"$1\"; exit 7" "sh" "space 'quoted'"))
                  (status (process-wait p 5)))
             (list status (process-status p)
                   (with-current-buffer "*argv*" (car (string-split (buffer-string) #\newline)))))"#,
        br#"(7 exit "space 'quoted'")"#,
    );
    eval(
        &mut t,
        r#"(let* ((p (start-process-shell-command "kill-fixture" "*kill*" "printf ready; exec cat"))
                  (output (accept-process-output p 5))
                  (live (process-live-p p)))
             (kill-process p)
             (list output live (process-wait p 5) (process-status p)
                   (get-process "kill-fixture") (memq p (process-list))))"#,
        b"(#t #t 9 deleted #f #f)",
    );
    eval(
        &mut t,
        r#"(let ((status (call-process "test -t 0 && test -t 1 && stty size"
                            :shell "sh" :size '(77 . 23) :timeout 5 :buffer "*size-fixture*")))
             (list status (with-current-buffer "*size-fixture*" (buffer-string))))"#,
        br#"(0 "23 77\n")"#,
    );
    t.keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_argv_future_streams_while_the_editor_accepts_keys() {
    let d = workdir("argv-future");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("init.scm"), r#"
(define-command (start-pipe-fixture)
  (interactive)
  (let ((f (process-run-async
             '("sh" "-c" "printf '%s' \"$1\"; printf ready >&2; while [ ! -f release ]; do sleep 0.02; done; exit 7"
               "fixture" "$var; 'quoted'")
             :on-output (lambda (stream text)
                          (when (and (eq? stream 'stderr) (equal? text "ready"))
                            (message "Pipe is streaming"))))))
    (future-then f (lambda (v)
      (when (equal? v #(7 "$var; 'quoted'" "ready")) (message "Pipe finished with both streams")))))
  #f)
(define-key evil-normal-state-map "Q" 'start-pipe-fixture)
"#).unwrap();
    std::fs::write(d.join("during.txt"), "before\n").unwrap();
    let mut t = Pty::spawn(&d, &["during.txt"], &[]);
    t.ready().keys_until("Q", b"Pipe is streaming");
    t.keys_until("Aduring-run", b"during-run");
    t.esc();
    let from = t.out.len();
    std::fs::write(d.join("release"), "").unwrap();
    t.wait_for(from, b"Pipe finished with both streams");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert!(read(d.join("during.txt")).contains("during-run"));
}

#[test]
fn standalone_debug_tools_page_and_wait_without_a_daemon() {
    let d = workdir("standalone-debug-tools");
    let mut t = Pty::spawn(&d, &[], &[]);
    t.ready().keys_until("\x1bxroom\r", b"Local frame:");
    t.keys_until("\x1bxlist-threads\r", b"Local Scheme evaluator:");
    t.keys_until("\x1bxinspect-expression\r", b"Inspect expression:");
    t.keys_until("(let ((v (make-vector 65 #f))) (vector-set! v 64 '(page-two-value)) v)\r", b"Page 1 (n for more)");
    t.keys_until("n", b"64:  64 = (page-two-value)");
    t.keys_until("\r", b"car = page-two-value");
    t.keys_until("l", b"64:  64 = (page-two-value)");
    t.keys_until("p", b"Page 1 (n for more)");
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys_until(
        "(let* ((ch (make-channel)) (f (channel-receive ch))) (guard (e ((timeout? e) #t)) (future-wait f 0) (error \"did not time out\")) (channel-send! ch 'waiting) (string-append \"receiver was still \" (symbol->string (future-wait f))))\r",
        b"receiver was still waiting",
    );
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn restored_debug_commands_are_ready_for_init_and_safe_mode_funcall() {
    let d = workdir("debug-init");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("init.scm"), r#"
(when (command? 'list-threads)
  (set! %local-threads-report (lambda (status) "Custom thread report\n")))
"#).unwrap();
    for (safe, expected) in [("0", "Custom thread report"), ("1", "Local Scheme evaluator:")] {
        let mut t = Pty::spawn(&d, &["-nw", "-f", "list-threads"], &[("EDWIN_IMAGE_SAFE", safe)]);
        t.ready().wait_for(0, expected.as_bytes());
        t.keys("\x18\x03");
        assert_eq!(t.exit(), 0);
    }
}

#[test]
fn edwinclient_plus_line_col_places_the_cursor() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("linecol-client");
    std::fs::write(d.join("l.txt"), "one\ntwo words\n").unwrap();
    let c = client(&d);
    let mut t = Pty::spawn_program(&d, &c, &["--socket", &up.socket, "+2:5", "l.txt"], &[]);
    t.wait_for(0, b"two words");
    t.keys("x:wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("l.txt")), "one\ntwo ords\n");
    up.finish();
}

/// -f COMMAND runs that command in the frame once the file is open and +LINE has placed point, with no key typed;
/// the user's init.scm can define the command.
#[test]
fn funcall_runs_a_command_in_the_frame() {
    let d = workdir("funcall");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(define-command (funcall-test-mark)\n  \"Insert a mark.\"\n  (interactive \"*\")\n  (insert \"<f>\"))\n",
    )
    .unwrap();
    std::fs::write(d.join("f.txt"), "one two\nthree four\n").unwrap();
    for (args, changed, after) in [
        (
            &["+2", "-f", "upcase-word", "f.txt"][..],
            b"THREE".as_slice(),
            "one two\nTHREE four\n",
        ),
        (
            // +1: save-place would start where the first run left.
            &["+1", "--funcall=funcall-test-mark", "f.txt"][..],
            b"<f>".as_slice(),
            "<f>one two\nTHREE four\n",
        ),
    ] {
        let mut t = Pty::spawn(&d, args, &[]);
        t.wait_for(0, changed);
        t.keys(":wq\r");
        assert_eq!(t.exit(), 0, "{args:?}: screen tail: {:?}", tail(&t.out));
        assert_eq!(read(d.join("f.txt")), after, "{args:?}");
    }
}

/// A name that is no command (nothing by that name, or a function that is not a command) ends edwin with status 1
/// and says so, before a frame is drawn or a file touched, and gives the terminal back.
#[test]
fn funcall_of_a_name_that_is_no_command_exits_1() {
    let d = workdir("funcall-none");
    std::fs::write(d.join("f.txt"), "one\n").unwrap();
    for name in ["no-such-command", "car"] {
        let mut t = Pty::spawn(&d, &["-f", name, "f.txt"], &[]);
        assert_eq!(t.exit(), 1, "{name}");
        t.drain_output();
        let said = format!("edwin: {name} is not a command");
        assert!(contains(&t.out, said.as_bytes()), "{:?}", tail(&t.out));
        assert!(!contains(&t.out, b"\x1b[?2026l"), "a frame was drawn");
        assert!(contains(&t.out, b"\x1b[?1049l"), "the terminal was kept");
    }
    assert_eq!(read(d.join("f.txt")), "one\n");
}

/// edwinclient -f: the command runs in the new frame of edwind, a command declared (:where 'server) runs in edwind
/// and answers there, and a name that is no command ends the client with status 1 before a frame is drawn.
#[test]
fn edwinclient_funcall_runs_a_command_in_the_frame() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("funcall-client");
    std::fs::write(d.join("f.txt"), "one two\n").unwrap();
    let c = client(&d);
    let sock = up.socket.clone();
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["--socket", &sock, "-f", "upcase-word", "f.txt"],
        &[],
    );
    t.wait_for(0, b"ONE");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0, "screen tail: {:?}", tail(&t.out));
    assert_eq!(read(d.join("f.txt")), "ONE two\n");
    // image-log is edwind's: its answer is the buffer *image-log*, which the frame then shows.
    let mut t = Pty::spawn_program(&d, &c, &["--socket", &sock, "-f", "image-log"], &[]);
    t.wait_for(0, b"*image-log*");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["--socket", &sock, "-f", "no-such-command", "f.txt"],
        &[],
    );
    assert_eq!(t.exit(), 1);
    t.drain_output();
    assert!(
        contains(&t.out, b"edwinclient: no-such-command is not a command"),
        "{:?}",
        tail(&t.out)
    );
    assert!(!contains(&t.out, b"\x1b[?2026l"), "a frame was drawn");
    assert_eq!(read(d.join("f.txt")), "ONE two\n");
    up.finish();
}

#[test]
fn a_dash_edits_standard_input() {
    let d = workdir("stdin");
    let mut t = Pty::spawn_program(
        &d,
        "/bin/sh",
        &["-c", &format!("printf 'piped text\\377\\n' | {BIN} -")],
        &[],
    );
    t.ready().wait_for(0, b"Standard input contained invalid UTF-8");
    t.keys(":w out.txt\r:q\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("out.txt")), "piped text�\n");
}

// A partial redraw can start at any column. Count both copies within one physical
// row and synchronized draw, even when unchanged cells before them were skipped.
fn side_diff_paired_row(out: &[u8], marker: &[u8]) -> Option<usize> {
    let (mut row, mut hits) = (0, 0);
    for part in out.split(|&b| b == b'\x1b') {
        let Some(csi) = part.strip_prefix(b"[") else {
            continue;
        };
        let Some(end) = csi.iter().position(|b| (b'@'..=b'~').contains(b)) else {
            continue;
        };
        let params = &csi[..end];
        match csi[end] {
            b'H' => {
                let next = std::str::from_utf8(params)
                    .ok()?
                    .split_once(';')?
                    .0
                    .parse()
                    .ok()?;
                if next != row {
                    row = next;
                    hits = 0;
                }
            }
            b'h' | b'l' if params == b"?2026" => row = 0,
            _ => {}
        }
        if row != 0 {
            hits += csi[end + 1..]
                .windows(marker.len())
                .filter(|w| *w == marker)
                .count();
            if hits >= 2 {
                return Some(row);
            }
        }
    }
    None
}

fn wait_for_side_diff_row(t: &mut Pty, from: usize, marker: &[u8]) -> usize {
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(row) = side_diff_paired_row(&t.out[from..], marker) {
            return row;
        }
        assert!(
            Instant::now() < end && t.status.is_none(),
            "no aligned row for {:?}; screen tail: {:?}",
            String::from_utf8_lossy(marker),
            tail(&t.out)
        );
        t.pump(20);
    }
}

#[test]
fn side_diff_cli_aligns_merges_undoes_and_restores_the_tab() {
    let d = workdir("side-diff");
    let common = "seam-alpha\nseam-beta\nseam-gamma\nseam-delta\nseam-epsilon\n";
    let left = format!("common-start\nleft-one\n{common}left-two\ncommon-end\n");
    let right = format!("common-start\nright-one\nright-extra\n{common}right-two\ncommon-end\n");
    let merged = format!("common-start\nright-one\nright-extra\n{common}left-two\ncommon-end\n");
    std::fs::write(d.join("left.txt"), &left).unwrap();
    std::fs::write(d.join("right work.txt"), &right).unwrap();
    std::fs::write(d.join("prior.txt"), "prior-head\nprior-middle\nprior-tail\n").unwrap();
    let mut t = Pty::spawn(
        &d,
        &["-nw", "--diff", "--", "left.txt", "right work.txt"],
        &[],
    );
    t.ready();
    let start = wait_for_side_diff_row(&mut t, 0, b"common-start");
    assert_eq!(wait_for_side_diff_row(&mut t, 0, b"seam-alpha"), start + 3);
    assert_eq!(wait_for_side_diff_row(&mut t, 0, b"common-end"), start + 9);

    // Give the normal tab a buffer and point of its own, then return to the comparison.
    t.keys("gt").keys(":e prior.txt\r").keys("jgt");
    let from = t.out.len();
    t.keys("gg]cdo");
    wait_for_side_diff_row(&mut t, from, b"right-extra");
    t.keys("G[cdp");
    let from = t.out.len();
    t.keys(":wa\r");
    t.wait_for(from, b"Saved 2 buffers");
    assert_eq!(read(d.join("left.txt")), merged);
    assert_eq!(read(d.join("right work.txt")), merged);

    let from = t.out.len();
    t.keys("\x03\x11");
    t.wait_for(from, b"prior-middle");
    t.keys("dd:w\r").keys(":b left.txt\r").keys("u:wq\r");
    assert_eq!(t.exit(), 0);
    t.assert_final_leave(1);
    assert_eq!(read(d.join("prior.txt")), "prior-head\nprior-tail\n");
    assert_eq!(read(d.join("left.txt")), left);
    assert_eq!(read(d.join("right work.txt")), merged);
}

#[test]
fn side_diff_cli_merges_with_each_destination_encoding_and_line_endings() {
    let d = workdir("side-diff-encoding");
    let common = "seam alpha\nseam beta\nseam gamma\n";
    let left = format!("heading\ncafé old\n{common}late café\nending\n");
    let right = format!("heading\ncafé new\ninserted\n{common}early café\nending\n");
    let merged = format!("heading\ncafé new\ninserted\n{common}late café\nending\n");
    let latin1 = |s: &str| s.chars().map(|c| u8::try_from(c as u32).unwrap()).collect::<Vec<_>>();
    let wide = |s: &str| utf16_bom(&s.replace('\n', "\r\n"), false);
    std::fs::write(d.join("latin.txt"), latin1(&left)).unwrap();
    std::fs::write(d.join("wide.txt"), wide(&right)).unwrap();
    let mut t = Pty::spawn(&d, &["--diff", "latin.txt", "wide.txt"], &[]);
    t.ready();
    wait_for_side_diff_row(&mut t, 0, b"seam alpha");
    let from = t.out.len();
    t.keys("gg]cdo");
    wait_for_side_diff_row(&mut t, from, b"inserted");
    t.keys("G[cdp");
    let from = t.out.len();
    t.keys(":wa\r");
    t.wait_for(from, b"Saved 2 buffers");
    assert_eq!(std::fs::read(d.join("latin.txt")).unwrap(), latin1(&merged));
    assert_eq!(std::fs::read(d.join("wide.txt")).unwrap(), wide(&merged));
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn side_diff_takes_crlf_from_mixed_input_without_doubling_cr() {
    let d = workdir("side-diff-mixed");
    std::fs::write(d.join("uniform.txt"), b"\xef\xbb\xbfold\r\nkeep\r\n").unwrap();
    std::fs::write(d.join("mixed.txt"), b"new\r\nkeep\n").unwrap();
    let mut t = Pty::spawn(&d, &["--diff", "uniform.txt", "mixed.txt"], &[]);
    t.ready();
    wait_for_side_diff_row(&mut t, 0, b"keep");
    t.keys("ggdo:w\r").wait_for(0, b"Wrote uniform.txt");
    assert_eq!(
        std::fs::read(d.join("uniform.txt")).unwrap(),
        b"\xef\xbb\xbfnew\r\nkeep\r\n"
    );
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn side_diff_preserves_symlink_target_format_on_save() {
    let d = workdir("side-diff-link-format");
    std::fs::write(d.join("target.txt"), b"\xef\xbb\xbfold\r\nkeep\r\n").unwrap();
    std::os::unix::fs::symlink("target.txt", d.join("alias.txt")).unwrap();
    std::fs::write(d.join("source.txt"), b"new\nkeep\n").unwrap();
    let mut t = Pty::spawn(&d, &["--diff", "alias.txt", "source.txt"], &[]);
    t.ready();
    wait_for_side_diff_row(&mut t, 0, b"keep");
    t.keys("ggdo:w\r").wait_for(0, b"Wrote alias.txt");
    assert_eq!(
        std::fs::read(d.join("target.txt")).unwrap(),
        b"\xef\xbb\xbfnew\r\nkeep\r\n"
    );
    assert_eq!(
        std::fs::read_link(d.join("alias.txt")).unwrap(),
        PathBuf::from("target.txt")
    );
    t.keys(":qa\r");
    assert_eq!(t.exit(), 0);
}

/// An allowed ordinary pipe launch (including one relaying untrusted stdin) cannot use
/// the internal helper as a new way to execute a command. It needs the private offer socket.
#[cfg(target_os = "linux")]
#[test]
fn compile_gate_cli_rejects_an_unbound_offer() {
    let d = workdir("compile-gate-unbound");
    let (reader, mut writer) = std::io::pipe().unwrap();
    let record = b"/bin/sh\0: > unapproved\0";
    writer.write_all(&(record.len() as u32).to_be_bytes()).unwrap();
    writer.write_all(record).unwrap();
    writer.write_all(b"go\n").unwrap();
    drop(writer);
    let output = std::process::Command::new(BIN).arg("--edwin-compile-gate").current_dir(&d)
        .stdin(std::process::Stdio::from(reader)).output().unwrap();
    assert_eq!(output.status.code(), Some(125));
    assert!(!d.join("unapproved").exists());
}

#[test]
fn side_diff_cli_has_help_and_rejects_invalid_arity() {
    let d = workdir("side-diff-arity");
    let o = std::process::Command::new(BIN)
        .arg("--help")
        .output()
        .unwrap();
    assert!(o.status.success());
    assert!(contains(&o.stdout, b"--diff LEFT RIGHT"));
    for args in [
        &["--diff"][..],
        &["--diff", "one"][..],
        &["-g", "--diff", "one", "two", "three"][..],
    ] {
        let mut t = Pty::spawn(&d, args, &[]);
        assert_eq!(t.exit(), 2, "{args:?}: {}", tail(&t.out));
        t.drain_output();
        assert!(contains(&t.out, b"--diff needs exactly two file names"));
        assert!(!contains(&t.out, ENTER));
    }
}

#[cfg(feature = "gui")]
#[test]
fn a_window_without_a_display_is_the_terminal() {
    let d = workdir("nodisplay");
    std::fs::write(d.join("a.txt"), "one\n").unwrap();
    // --title names the window that did not open: its NAME is not a file to edit.
    let mut t = Pty::spawn(&d, &["--gui", "--title", "b.txt", "a.txt"], &[]);
    t.ready().keys("Atwo").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert!(
        contains(&t.out, b"cannot open a window: no display"),
        "{}",
        tail(&t.out)
    );
    assert_eq!(read(d.join("a.txt")), "onetwo\n");
    assert!(!d.join("b.txt").exists());
    // With no terminal either (a new session has no controlling terminal) there is nothing to draw on.
    let mut cmd = std::process::Command::new(BIN);
    cmd.args(["--gui", "a.txt"])
        .current_dir(&d)
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY");
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        std::os::unix::process::CommandExt::pre_exec(&mut cmd, || {
            libc::setsid();
            Ok(())
        });
    }
    let o = cmd.output().unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&o.stderr).contains("cannot open a window: no display"));
}

#[test]
fn help_version_and_bad_options_need_no_terminal() {
    let o = std::process::Command::new(BIN)
        .arg("--help")
        .output()
        .unwrap();
    assert!(o.status.success());
    assert!(String::from_utf8_lossy(&o.stdout).starts_with("Usage: edwin"));
    let o = std::process::Command::new(BIN)
        .arg("--version")
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&o.stdout).starts_with("edwin "));
    let o = std::process::Command::new(BIN)
        .arg("--frobnicate")
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&o.stderr).contains("unknown option --frobnicate"));
    // edwin never attaches: edwinclient's options, and the removed --standalone, are unknown to it.
    for opt in [
        "--socket=/x",
        "--remote",
        "-a",
        "--standalone",
        "-n",
        "--no-wait",
    ] {
        let o = std::process::Command::new(BIN).arg(opt).output().unwrap();
        assert_eq!(o.status.code(), Some(2), "{opt}");
        let err = String::from_utf8_lossy(&o.stderr);
        assert!(
            err.contains(&format!(
                "unknown option {opt} (edwin never attaches to edwind; edwinclient does)"
            )),
            "{err}"
        );
    }
    let o = std::process::Command::new(BIN)
        .args(["-g", "--geometry=99999999999x1"])
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&o.stderr).contains("--geometry wants COLSxROWS"));
    for args in [&["-g", "--title"][..], &["--title=", "a.txt"][..]] {
        let o = std::process::Command::new(BIN).args(args).output().unwrap();
        assert_eq!(o.status.code(), Some(2), "{args:?}");
        assert!(
            String::from_utf8_lossy(&o.stderr).contains("edwin: --title needs a name"),
            "{args:?}"
        );
    }
    // -f takes a command's name, never a form; main.rs refuses what main.ts refuses, so no window opens first.
    for (args, said) in [
        (&["-f"][..], "edwin: -f needs a command's name"),
        (
            &["--funcall=", "a.txt"][..],
            "edwin: --funcall needs a command's name",
        ),
        (
            &["-f", "(delete-file \"a.txt\")", "a.txt"][..],
            "edwin: -f takes a command's name, not (delete-file \"a.txt\")",
        ),
        (
            &["-g", "--funcall=quick calc"][..],
            "edwin: --funcall takes a command's name, not quick calc",
        ),
        (
            &["-f", "upcase-word", "--funcall=kill-line", "a.txt"][..],
            "edwin: -f runs one command; give it once",
        ),
    ] {
        let o = std::process::Command::new(BIN).args(args).output().unwrap();
        assert_eq!(o.status.code(), Some(2), "{args:?}");
        assert!(
            String::from_utf8_lossy(&o.stderr).contains(said),
            "{args:?}: {}",
            String::from_utf8_lossy(&o.stderr)
        );
    }
    // A non-option path with non-UTF-8 bytes must not stop help from answering.
    let o = std::process::Command::new(BIN)
        .arg("--help")
        .arg(OsStr::from_bytes(b"\xff"))
        .output()
        .unwrap();
    assert!(o.status.success());
    assert!(o.stdout.starts_with(b"Usage: edwin"));
    // edwinclient answers these with no edwind to attach to; -g is edwin's.
    let d = workdir("client-help");
    let c = client(&d);
    let o = std::process::Command::new(&c)
        .arg("--help")
        .env_remove("EDWIN_SOCKET")
        .env_remove("XDG_RUNTIME_DIR")
        .output()
        .unwrap();
    assert!(o.status.success());
    assert!(String::from_utf8_lossy(&o.stdout).starts_with("Usage: edwinclient"));
    for (args, said) in [
        (
            &["-g"][..],
            "edwinclient: unknown option -g (edwinclient --help lists them)",
        ),
        (&["-e"][..], "edwinclient: -e needs a form"),
        (&["a.txt", "-e"][..], "edwinclient: -e needs a form"),
        // main.rs reads --geometry as main.ts does: neither a sign nor a number past a u32.
        (
            &["--geometry=+5x5", "a.txt"][..],
            "edwinclient: --geometry wants COLSxROWS, not +5x5",
        ),
        (
            &["-c", "--geometry=99999999999x1", "a.txt"][..],
            "edwinclient: --geometry wants COLSxROWS, not 99999999999x1",
        ),
        (&["--socket"][..], "edwinclient: --socket needs a path"),
        (&["-c", "--title"][..], "edwinclient: --title needs a name"),
        (
            &["--title=", "a.txt"][..],
            "edwinclient: --title needs a name",
        ),
        (
            &["--socket=/a", "--remote", "h:/b"][..],
            "give one of them once",
        ),
        // -f as edwin takes it; refused before edwinclient looks for an edwind (which would be status 1).
        (&["-f"][..], "edwinclient: -f needs a command's name"),
        (
            &["-f", "(kill-emacs)", "a.txt"][..],
            "edwinclient: -f takes a command's name, not (kill-emacs)",
        ),
        (
            &["-c", "--funcall=a;b"][..],
            "edwinclient: --funcall takes a command's name, not a;b",
        ),
        (
            &["-f", "upcase-word", "-e", "1"][..],
            "edwinclient: -f runs a command in a frame, and -e opens none",
        ),
        (
            &["-c", "-f", "upcase-word", "-f", "kill-line"][..],
            "edwinclient: -f runs one command; give it once",
        ),
        // -n leaves a window, and only a window, behind; refused before it looks for an edwind or detaches.
        (
            &["-n", "a.txt"][..],
            "edwinclient: -n leaves the frame in a window of its own: give -c",
        ),
        (
            &["-c", "--no-wait", "-t", "a.txt"][..],
            "edwinclient: -n leaves the frame in a window of its own: give -c",
        ),
        (
            &["-n", "-c", "-"][..],
            "edwinclient: -n reads no standard input (-): the frame outlives this command",
        ),
        (
            &["-c", "-n", "-e", "1"][..],
            "edwinclient: -n leaves a frame open, and -e opens none",
        ),
    ] {
        let o = std::process::Command::new(&c)
            .args(args)
            .env_remove("EDWIN_SOCKET")
            .env_remove("XDG_RUNTIME_DIR")
            .output()
            .unwrap();
        assert_eq!(o.status.code(), Some(2), "{args:?}");
        assert!(
            String::from_utf8_lossy(&o.stderr).contains(said),
            "{args:?}: {}",
            String::from_utf8_lossy(&o.stderr)
        );
    }
}

/// `edwinclient -n -c` reports an unavailable window before it detaches or takes the terminal.
#[test]
fn no_wait_without_a_display_says_so_and_leaves_the_terminal_alone() {
    let d = workdir("no-wait-no-display");
    let c = client(&d);
    let run = d.join("run");
    std::fs::create_dir_all(&run).unwrap();
    let socket = run.join("daemon.sock");
    let daemon = UnixListener::bind(&socket).unwrap();
    daemon.set_nonblocking(true).unwrap();
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["-n", "-c", "--socket", socket.to_str().unwrap(), "a.txt"],
        &[("XDG_RUNTIME_DIR", run.to_str().unwrap())],
    );
    assert_eq!(t.exit(), 1);
    t.drain_output();
    assert_eq!(
        daemon.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock,
        "the unavailable display must be reported before contacting edwind",
    );
    let why = if cfg!(feature = "gui") {
        "no display (DISPLAY and WAYLAND_DISPLAY are unset)"
    } else {
        "this edwin was built without the window (the gui feature)"
    };
    let message = format!("edwinclient: cannot open a window: {why}");
    assert!(contains(&t.out, message.as_bytes()), "{:?}", tail(&t.out));
    assert!(!contains(&t.out, b"\x1b[?1049h"), "the terminal was taken");
    assert!(!d.join("a.txt").exists());
}

fn module_update_fixture(dir: &Path, source: &str) -> PathBuf {
    let data = dir.join("data");
    let root = data.join("edwin/managed-modules");
    let module = root.join("sample");
    let installed = module.join("versions/2.0.0");
    std::fs::create_dir_all(installed.join("payload")).unwrap();
    std::fs::write(installed.join("payload/sample.scm"), "(provide 'sample)\n").unwrap();
    let entry = serde_json::json!({
        "description": "A module approval fixture",
        "source": "https://downloads.example.test/previous.scm",
        "version": "2.0.0",
        "sha256": "a".repeat(64),
    });
    std::fs::write(
        installed.join("record.json"),
        serde_json::json!({"entry": entry, "index": null}).to_string(),
    )
    .unwrap();
    std::fs::write(module.join("current"), "2.0.0").unwrap();
    // This is an old-format refreshed index, with no stored fetch date.
    std::fs::write(
        root.join("index.json"),
        serde_json::json!({
            "sample": {
                "description": "A module approval fixture",
                "source": source,
                "version": "1.0.0",
                "sha256": "b".repeat(64),
            }
        })
        .to_string(),
    )
    .unwrap();
    data
}

#[cfg(target_os = "linux")]
#[test]
fn module_configuration_and_managed_paths_preserve_encoding() {
    use std::os::unix::fs::PermissionsExt;

    let work = workdir("module-byte-paths");
    let home = work.join(OsStr::from_bytes(b"home-\xff"));
    let config = home.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    let indexes = r#"["https://extra.example.test/index.json"]"#;
    std::fs::write(config.join("module-indexes.json"), utf16_bom(indexes, true)).unwrap();
    let curl = work.join("curl");
    std::fs::write(&curl, r#"#!/bin/sh
case "$*" in
  *" --url https://extra.example.test/index.json") ;;
  *) exit 1 ;;
esac
printf '%s' '{"sample":{"description":"Extra index fixture","source":"https://downloads.example.test/sample.scm","version":"1.0.0","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}'
"#).unwrap();
    std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o700)).unwrap();
    let o = std::process::Command::new(BIN)
        .args(["--module-install", "sample"])
        .current_dir(&home)
        .env_clear()
        .env("PATH", &work)
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join("config"))
        .output().unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert!(contains(&o.stderr, b"Index URL: \"https://extra.example.test/index.json\""), "{}", tail(&o.stderr));
    assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "Installation cancelled.");

    let data = module_update_fixture(&home, "https://downloads.example.test/sample.scm");
    let local = home.join(".local");
    std::fs::create_dir(&local).unwrap();
    std::fs::rename(data, local.join("share")).unwrap();
    let payload = local.join("share/edwin/managed-modules/sample/versions/2.0.0/payload/sample.scm");
    std::fs::write(payload, b"(define (sample-message) \"loaded managed caf\xe9\")\n(provide 'sample)\n").unwrap();
    std::fs::write(home.join("base.txt"), "initial text\n").unwrap();
    let mut t = Pty::spawn(&home, &["base.txt"], &[]);
    t.ready().wait_for(0, b"initial text");
    let from = t.out.len();
    t.keys("\x1b:(begin (require 'sample) (sample-message))\r");
    t.wait_for(from, "loaded managed café".as_bytes());
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn module_cli_reads_data_only_config_without_executing_init() {
    let d = workdir("module-cli-config");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    let sentinel = d.join("init-ran");
    std::fs::write(
        config.join("init.scm"),
        format!("(write-region #f #f {sentinel:?})\n(error \"module CLI executed init.scm\")\n"),
    )
    .unwrap();
    let data = module_update_fixture(&d, "https://downloads.example.test/sample.scm");
    let run = |args: &[&str]| {
        std::process::Command::new(BIN)
            .args(args)
            .current_dir(&d)
            .env_clear()
            .env("HOME", &d)
            .env("XDG_CONFIG_HOME", d.join("config"))
            .env("XDG_DATA_HOME", &data)
            .env("TZ", "EST5")
            .output()
            .unwrap()
    };

    let update = ["--module-update", "sample", "1.0.0"];
    // With no config and stdin closed, get a plan and then decline rather than running init.
    let out = run(&update);
    assert_eq!(out.status.code(), Some(1));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("New version: \"1.0.0\""), "{err}");
    assert!(err.contains("Index provenance: refreshed (fetch date unavailable)"), "{err}");
    assert!(err.contains("Approve?"), "{err}");
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "Update cancelled.");
    assert!(!sentinel.exists(), "module management executed init.scm");

    let indexes = config.join("module-indexes.json");
    for (text, expected) in [
        ("[\"https://extra.example.test/index.json\",]".to_owned(), "JSON"),
        ("{\"urls\":[]}".to_owned(), "at most eight URL strings"),
        ("[null]".to_owned(), "at most eight URL strings"),
        ("[\"\", \"\", \"\", \"\", \"\", \"\", \"\", \"\", \"\"]".to_owned(), "at most eight URL strings"),
        (format!("[{}]", " ".repeat(128 * 1024)), "bytes"),
    ] {
        std::fs::write(&indexes, text).unwrap();
        let out = run(&update);
        assert_eq!(out.status.code(), Some(1));
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(err.contains("module-indexes.json") && err.contains(expected), "{err}");
        assert!(!err.contains("Approve?"), "{err}");
    }

    std::fs::write(indexes, "[\"https://extra.example.test/index.json\"]").unwrap();
    let out = run(&update);
    assert_eq!(out.status.code(), Some(1));
    assert!(contains(&out.stderr, b"Approve?"), "{}", tail(&out.stderr));

    let root = data.join("edwin/managed-modules");
    let index: serde_json::Value = serde_json::from_str(&read(root.join("index.json"))).unwrap();
    std::fs::write(
        root.join("official.json"),
        serde_json::json!({"index": index, "reserved": ["sample"], "fetched_at": 1704067200u64}).to_string(),
    )
    .unwrap();
    let out = run(&update);
    let err = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1));
    assert!(err.contains("Index provenance: refreshed (fetched 2024-01-01 UTC)"), "{err}");
    assert!(err.contains("Index URL: \"https://raw.githubusercontent.com/"), "{err}");
    assert!(err.contains("Approve?"), "{err}");

    let out = run(&["--module-update", "sample", "1.0.1"]);
    assert_eq!(out.status.code(), Some(1));
    assert!(contains(&out.stderr, b"1.0.1"), "{}", tail(&out.stderr));
    assert!(!contains(&out.stderr, b"Approve?"), "{}", tail(&out.stderr));
    assert!(!sentinel.exists(), "module management executed init.scm");
}

#[test]
fn module_cli_displays_bad_remote_index_fields_as_literal_text() {
    use std::os::unix::fs::PermissionsExt;

    let d = workdir("module-error-escaping");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("module-indexes.json"), r#"["https://extra.example.test/index.json"]"#)
        .unwrap();
    let curl = d.join("curl");
    std::fs::write(&curl, r#"#!/bin/sh
case " $* " in
  *" --max-redirs 0 "*) ;;
  *) exit 1 ;;
esac
printf '%s' '{"sample":{"\u001b[2J\u009b\u202e":true}}'
"#).unwrap();
    std::fs::set_permissions(&curl, std::fs::Permissions::from_mode(0o700)).unwrap();
    let o = std::process::Command::new(BIN)
        .args(["--module-install", "sample"])
        .current_dir(&d)
        .env_clear()
        .env("PATH", &d)
        .env("HOME", &d)
        .env("XDG_CONFIG_HOME", d.join("config"))
        .env("XDG_DATA_HOME", d.join("data"))
        .output()
        .unwrap();
    let stderr = String::from_utf8(o.stderr).unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert!(stderr.contains(r"\u001b[2J\u009b\u202e"), "{stderr:?}");
    assert!(!stderr.contains(['\u{001b}', '\u{009b}', '\u{202e}']), "{stderr:?}");
    assert!(!stderr.contains("Approve?"), "{stderr:?}");
}

#[test]
fn module_approval_shows_provenance_and_pages_through_a_long_url() {
    let d = workdir("module-approval");
    let source = format!(
        "https://downloads.example.test:8443/{}/approval-tail.scm",
        "a".repeat(1510)
    );
    let data = module_update_fixture(&d, &source);
    std::fs::write(d.join("base.txt"), "previous buffer\n").unwrap();
    let mut t = Pty::spawn(
        &d,
        &["base.txt"],
        &[("XDG_DATA_HOME", data.to_str().unwrap())],
    );
    t.ready();
    let from = t.out.len();
    t.resize(72, 10);
    t.wait_for(from, b"\x1b[?2026l");

    let from = t.out.len();
    t.keys("\x1bxmodule-update\r");
    t.wait_for(from, b"Module to update:");
    let from = t.out.len();
    t.keys("sample\r");
    t.wait_for(from, b"Version (empty for newest):");
    let from = t.out.len();
    t.keys("1.0.0\r");
    t.wait_for(from, b"Approve this operation?");
    let provenance = b"Index provenance: refreshed (fetch date unavailable)";
    let authority = b"Source authority: \"downloads.example.test:8443\"";
    assert!(contains(&t.out[from..], provenance), "{}", tail(&t.out));
    assert!(contains(&t.out[from..], authority), "{}", tail(&t.out));
    assert!(contains(&t.out[from..], b"Index authority: \"raw.githubusercontent.com\""));
    assert!(!contains(&t.out[from..], b"approval-tail.scm"));

    let from = t.out.len();
    for _ in 0..8 {
        t.keys_until("\x1b[6~", DRAWN);
        if contains(&t.out[from..], b"approval-tail.scm")
            && contains(&t.out[from..], b"raw.githubusercontent.com/yathxyz") {
            break;
        }
    }
    t.wait_for(from, b"approval-tail.scm");
    t.wait_for(from, b"raw.githubusercontent.com/yathxyz");

    let from = t.out.len();
    for _ in 0..8 {
        t.keys_until("\x1b[5~", DRAWN);
        if contains(&t.out[from..], provenance) && contains(&t.out[from..], authority) {
            break;
        }
    }
    t.wait_for(from, provenance);
    t.wait_for(from, authority);
    let from = t.out.len();
    t.keys("no\r");
    t.wait_for(from, b"Update cancelled.");
    t.wait_for(from, b"previous buffer");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

fn recovery_records(d: &Path) -> Vec<PathBuf> {
    let entries = match std::fs::read_dir(d.join("state/edwin/recovery")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(e) => panic!("reading recovery journal: {e}"),
    };
    entries
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension() == Some(OsStr::new("json")))
        .collect()
}

#[test]
fn sigkill_recovers_unsaved_edits_on_standalone_startup() {
    const BEFORE: &str = "original\n";
    const AFTER: &str = "original recovered\n";
    let d = workdir("standalone-recovery");
    let file = d.join("note.txt");
    std::fs::write(&file, BEFORE).unwrap();
    let file = file.canonicalize().unwrap();

    let mut t = Pty::spawn(&d, &["note.txt"], &[]);
    t.ready().keys("A recovered");
    let record = t.wait_until("published recovery record with the complete edit", |_| {
        let records = recovery_records(&d);
        let [path] = records.as_slice() else { return None; };
        let record: serde_json::Value = serde_json::from_str(&read(path)).unwrap();
        (record["text"].as_str() == Some(AFTER)).then_some(record)
    });
    assert_eq!(record["file"].as_str(), file.to_str());
    assert!(record.get("stamp").is_some(), "missing stamp in {record}");
    t.signal(libc::SIGKILL);
    assert_eq!(t.exit(), 128 + libc::SIGKILL);
    assert_eq!(std::fs::read(&file).unwrap(), BEFORE.as_bytes());

    // Reuse HOME without asking startup to visit the affected file.
    let mut t = Pty::spawn(&d, &[], &[]);
    t.wait_for(0, b"Recover unsaved edits for");
    let from = t.out.len();
    t.keys_until("y", b"Recovered unsaved edits for note.txt");
    t.wait_for(from, AFTER.strip_suffix('\n').unwrap().as_bytes());
    t.keys_until(":w\r", b"Wrote note.txt");
    assert_eq!(std::fs::read(&file).unwrap(), AFTER.as_bytes());
    t.wait_until("no recovery records after saving", |_| {
        recovery_records(&d).is_empty().then_some(())
    });
    assert_eq!(t.keys(":q\r").exit(), 0);
}

/// Edits a big file until its recovery record holds appended lines, and kills the editor. CUT ends the record in
/// the middle of a letter of its last line, as an append the kill interrupted leaves it.
fn sigkill_recovers_appended_edits(name: &str, cut: bool) {
    use std::os::unix::fs::MetadataExt;
    let d = workdir(name);
    let file = d.join("big.txt");
    let line = "größe der zeile\n";
    std::fs::write(&file, line.repeat(20_000)).unwrap();
    let appended = |path: &Path| -> String {
        let bytes = std::fs::read(path).unwrap();
        let whole = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
        std::str::from_utf8(&bytes[..whole]).unwrap().lines().skip(1).flat_map(|line| {
            let line: serde_json::Value = serde_json::from_str(line).unwrap();
            line["edits"].as_array().unwrap().iter().map(|e| e[2].as_str().unwrap().to_owned()).collect::<Vec<_>>()
        }).collect()
    };

    let mut t = Pty::spawn(&d, &["big.txt"], &[]);
    t.ready().keys("Aeins");
    let copied = t.wait_until("a copy of the whole text", |_| {
        let records = recovery_records(&d);
        let [path] = records.as_slice() else { return None; };
        read(path).contains("zeileeins").then(|| std::fs::metadata(path).unwrap())
    });
    for (keys, all) in [("zwei", "zwei"), ("dreiö", "zweidreiö")] {
        t.keys(keys);
        t.wait_until("the later edits appended to the same file", |_| {
            let path = &recovery_records(&d)[0];
            (appended(path) == all).then(|| assert_eq!(std::fs::metadata(path).unwrap().ino(), copied.ino()))
        });
    }
    t.signal(libc::SIGKILL);
    assert_eq!(t.exit(), 128 + libc::SIGKILL);
    let path = &recovery_records(&d)[0];
    if cut {
        let bytes = std::fs::read(path).unwrap();
        let letter = bytes.windows(2).rposition(|w| w == "ö".as_bytes()).unwrap();
        std::fs::write(path, &bytes[..letter + 1]).unwrap();
    }
    let kept = appended(path);
    assert!(kept.starts_with("zwei") && (kept == "zweidreiö") != cut, "{kept}");

    let mut t = Pty::spawn(&d, &[], &[]);
    t.wait_for(0, b"Recover unsaved edits for");
    t.keys_until("y", b"Recovered unsaved edits for big.txt");
    t.keys_until(":w\r", b"Wrote big.txt");
    assert_eq!(read(&file), format!("größe der zeileeins{kept}\n{}", line.repeat(19_999)));
    assert_eq!(t.keys(":q\r").exit(), 0);
}

#[test]
fn sigkill_recovers_the_edits_appended_to_the_record_of_a_big_file() {
    sigkill_recovers_appended_edits("big-recovery", false);
}

#[test]
fn sigkill_halfway_through_an_appended_line_recovers_the_edits_before_it() {
    sigkill_recovers_appended_edits("big-recovery-cut", true);
}

fn terminal_loss_rescues_changes(name: &str, sig: Option<libc::c_int>, code: i32) {
    let d = workdir(name);
    std::fs::write(d.join("r.txt"), "r\n").unwrap();
    let mut t = Pty::spawn(&d, &["r.txt"], &[]);
    t.ready().keys_until("Arescued", b"rrescued");
    if let Some(sig) = sig {
        t.signal(sig);
        assert_eq!(t.exit(), code);
        t.assert_final_leave(1);
    } else {
        // Once the master closes there is no reader left for the leave string.
        t.hangup();
        assert_eq!(t.exit(), code);
    }
    assert_eq!(read(d.join("r.txt")), "r\n");
    let records = recovery_records(&d);
    assert_eq!(records.len(), 1, "recovery records: {records:?}");
    let record: serde_json::Value = serde_json::from_str(&read(&records[0])).unwrap();
    assert_eq!(record["text"].as_str(), Some("rrescued\n"));
}

#[test]
fn sigterm_rescues_changes_and_exits_143() {
    terminal_loss_rescues_changes("term", Some(libc::SIGTERM), 143);
}

#[test]
fn sighup_rescues_changes_and_exits_1() {
    terminal_loss_rescues_changes("hup", Some(libc::SIGHUP), 1);
}

#[test]
fn terminal_hangup_rescues_changes_and_exits_1() {
    terminal_loss_rescues_changes("hangup", None, 1);
}

#[test]
fn terminal_events_clipboard_mouse_paste_resize() {
    let d = workdir("events");
    std::fs::write(d.join("m.txt"), "alpha beta\ngamma delta\n").unwrap();
    let mut t = Pty::spawn(&d, &["m.txt"], &[("COLORTERM", "truecolor")]);
    t.ready();
    assert!(
        contains(&t.out, b"\x1b[?1049h")
            && contains(&t.out, b"\x1b[?2004h")
            && contains(&t.out, b"\x1b[?1006h")
    );
    assert!(contains(&t.out, b"48;2;"), "truecolor backgrounds");
    t.keys_until("yy", b"\x1b]52;c;YWxwaGEgYmV0YQo=");
    // Line numbers take the first cells: column 6 of row 2 is a few characters into "gamma delta".
    t.keys("\x1b[<0;9;2M\x1b[<0;9;2m");
    t.keys_until("\x1b[200~PASTE\x1b[201~", b"PASTE");
    let from = t.out.len();
    t.resize(100, 30);
    t.wait_for(from, b"\x1b[2J");
    t.wait_for(from, b"\x1b[30;1H");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    let text = read(d.join("m.txt"));
    assert!(
        text.starts_with("alpha beta\ng") && text.contains("PASTE") && text.ends_with("delta\n"),
        "{text:?}"
    );
}

/// The default background of the Modus palettes (src/display.ts PALETTE), as truecolor SGR.
const DARK_BG: &[u8] = b"48;2;13;14;28";
const LIGHT_BG: &[u8] = b"48;2;251;247;240";

#[test]
fn the_frame_follows_the_terminals_colour_scheme_reports() {
    let d = workdir("scheme");
    std::fs::write(d.join("s.txt"), "scheme\n").unwrap();
    let mut t = Pty::spawn(&d, &["s.txt"], &[("COLORTERM", "truecolor")]);
    // The pty answers the background query dark and never the scheme query: a terminal that does not
    // report its scheme stays on what it found out.
    t.ready();
    assert!(
        contains(&t.out, b"\x1b[?2031h") && contains(&t.out, b"\x1b[?996n"),
        "edwin asks for colour-scheme reports"
    );
    assert!(contains(&t.out, DARK_BG) && !contains(&t.out, LIGHT_BG));
    let from = t.out.len();
    t.keys_until("\x1b[?997;2n", LIGHT_BG);
    let out = &t.out[from..];
    assert!(
        contains(&out, LIGHT_BG) && !contains(&out, DARK_BG),
        "a light report repaints light: {:?}",
        tail(&out)
    );
    let from = t.out.len();
    t.keys_until("\x1b[?997;1n", DARK_BG);
    let out = &t.out[from..];
    assert!(
        contains(&out, DARK_BG) && !contains(&out, LIGHT_BG),
        "a dark report repaints dark: {:?}",
        tail(&out)
    );
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
    assert!(
        contains(&t.out, b"\x1b[?2031l"),
        "leaving stops the reports"
    );
}

#[test]
fn edwin_theme_wins_over_the_terminals_scheme_reports() {
    let d = workdir("scheme-forced");
    std::fs::write(d.join("s.txt"), "scheme\n").unwrap();
    let mut t = Pty::spawn(
        &d,
        &["s.txt"],
        &[("COLORTERM", "truecolor"), ("EDWIN_THEME", "dark")],
    );
    t.ready();
    t.keys("\x1b[?997;2nlx");
    let edited = draw_containing(&mut t, b"sheme");
    assert!(
        contains(edited.as_bytes(), DARK_BG) && !contains(edited.as_bytes(), LIGHT_BG),
        "EDWIN_THEME=dark stays dark on the edited row: {:?}",
        tail(edited.as_bytes())
    );
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
}

// The encoder writes each changed ASCII row as CUP followed by SGR runs. Read the
// styles of those cells, ignoring the hardware cursor's final CUP.
fn terminal_row_faces(screen: &str, row: usize) -> Vec<&str> {
    let marker = format!("\x1b[{row};1H\x1b[0;");
    let start = screen
        .rfind(&marker)
        .unwrap_or_else(|| panic!("row {row} not painted: {:?}", tail(screen.as_bytes())))
        + marker.len()
        - "0;".len();
    screen[start..]
        .split("\x1b[")
        .map_while(|run| {
            let (face, text) = run.split_once('m')?;
            face.bytes()
                .all(|c| c.is_ascii_digit() || c == b';')
                .then_some((face, text))
        })
        .flat_map(|(face, text)| text.chars().map(move |_| face))
        .collect()
}

#[track_caller]
fn draw_containing(t: &mut Pty, needle: &[u8]) -> String {
    let (start, end) = t.wait_until(&format!("draw containing {:?}", String::from_utf8_lossy(needle)), |t| {
        let mut start = 0;
        for (at, _) in t.out.windows(DRAWN.len()).enumerate().filter(|(_, b)| *b == DRAWN) {
            let end = at + DRAWN.len();
            if contains(&t.out[start..end], needle) { return Some((start, end)); }
            start = end;
        }
        None
    });
    let draw = String::from_utf8_lossy(&t.out[start..end]).into_owned();
    t.out.drain(..end);
    draw
}

#[track_caller]
fn project_picker_key(t: &mut Pty, key: &str, rendered: &[u8]) {
    let start = Instant::now();
    t.keys_until(key, rendered);
    let elapsed = start.elapsed();
    assert!(elapsed < Duration::from_millis(100), "project picker key {key:?}: {elapsed:?}");
}

#[cfg(target_os = "linux")]
#[test]
fn project_file_finder_cancels_while_the_project_marker_syscall_is_blocked() {
    let d = workdir("project-file-slow-marker");
    let cwd = d.join("work");
    std::fs::create_dir(&cwd).unwrap();
    let lib = d.join("stall.so");
    let source = d.join("stall.c");
    std::fs::write(&source, r#"
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
static void stall(const char *p) {
    const char *arm = getenv("EDWIN_TEST_STALL_ARM");
    if (!arm || !p) return;
    size_t n = strlen(p);
    if (n >= 4 && !strcmp(p + n - 4, "/.jj") && access(arm, F_OK) == 0) {
        write(2, "PROJECT MARKER BLOCKED\n", 23);
        sleep(2);
    }
}
int lstat64(const char *p, struct stat64 *s) {
    stall(p);
    return ((int (*)(const char *, struct stat64 *))dlsym(RTLD_NEXT, "lstat64"))(p, s);
}
int statx(int f, const char *p, int flags, unsigned mask, struct statx *s) {
    stall(p);
    return ((int (*)(int, const char *, int, unsigned, struct statx *))dlsym(RTLD_NEXT, "statx"))(f, p, flags, mask, s);
}
"#).unwrap();
    assert!(std::process::Command::new("cc").args(["-shared", "-fPIC"])
        .arg(&source).arg("-o").arg(&lib).arg("-ldl").status().unwrap().success());
    let arm = d.join("arm");
    let mut t = Pty::spawn(&cwd, &[], &[
        ("HOME", d.to_str().unwrap()),
        ("LD_PRELOAD", lib.to_str().unwrap()),
        ("EDWIN_TEST_STALL_ARM", arm.to_str().unwrap()),
    ]);
    t.ready();
    std::fs::write(&arm, "").unwrap();
    t.keys_until(" pf", b"PROJECT MARKER BLOCKED");
    project_picker_key(&mut t, "%", b"%");
    project_picker_key(&mut t, "\x07", b"Quit");
    assert_eq!(t.keys(":q!\r").exit(), 0);
    std::fs::remove_dir_all(d).unwrap();
}

#[test]
fn project_file_finder_previews_regular_files_and_skips_unsafe_descendants() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let d = workdir("project-file-finder");
    let project = d.join("project");
    std::fs::create_dir(&project).unwrap();
    let denied = project.join("denied");
    std::fs::create_dir(&denied).unwrap();
    std::fs::write(denied.join("hidden.txt"), "must not preview\n").unwrap();
    std::fs::set_permissions(&denied, std::fs::Permissions::from_mode(0)).unwrap();
    let unreadable = std::fs::read_dir(&denied).is_err();
    symlink(".", project.join("again")).unwrap();
    std::fs::write(project.join("00-alpha.txt"), "ALPHA EXCERPT\n").unwrap();
    std::fs::write(project.join("01-beta.txt"), "BETA EXCERPT\n").unwrap();
    std::fs::write(project.join("origin.txt"), "ORIGIN TEXT\n").unwrap();
    std::fs::write(project.join(OsStr::from_bytes(b"raw-probe-\xff.txt")), "RAW PATH EXCERPT\n").unwrap();
    let mut t = Pty::spawn(&project, &["origin.txt"], &[("HOME", d.to_str().unwrap())]);
    t.ready().wait_for(0, b"ORIGIN TEXT");
    t.keys_until(" pf", b"Find file in ");
    t.keys_until("alpha", b"ALPHA EXCERPT");
    t.keys_until("\x07", b"Quit");
    t.keys_until(" pf", b"Find file in ");
    t.keys_until("beta", b"BETA EXCERPT");
    t.keys_until("\x07", b"Quit");
    t.keys_until(" pf", b"Find file in ");
    t.keys_until("raw-probe", b"RAW PATH EXCERPT");
    assert!(!contains(&t.out, b"again/"));
    if unreadable {
        assert!(!contains(&t.out, b"hidden.txt"));
    }
    project_picker_key(&mut t, "%", b"%");
    project_picker_key(&mut t, "\x07", b"Quit");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
    std::fs::set_permissions(denied, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::remove_dir_all(d).unwrap();
}

#[test]
fn project_file_finder_falls_back_to_the_current_directory_not_home_or_its_parent() {
    let d = workdir("project-file-no-root");
    let home = d.join("home");
    let cwd = home.join("work");
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir(home.join(".git")).unwrap();
    std::fs::create_dir(d.join(".jj")).unwrap();
    std::fs::write(cwd.join("work-local.txt"), "FALLBACK EXCERPT\n").unwrap();
    std::fs::write(home.join("home-sentinel.txt"), "MUST NOT READ HOME\n").unwrap();
    std::fs::write(d.join("parent-sentinel.txt"), "MUST NOT READ PARENT\n").unwrap();
    let mut t = Pty::spawn(&cwd, &[], &[("HOME", home.to_str().unwrap())]);
    t.ready();
    t.keys_until(" pf", b"Find file in ");
    t.keys_until("work", b"FALLBACK EXCERPT");
    t.keys_until("\x7f\x7f\x7f\x7fsentinel\r", b"No match");
    assert!(!contains(&t.out, b"home-sentinel.txt"));
    assert!(!contains(&t.out, b"parent-sentinel.txt"));
    project_picker_key(&mut t, "%", b"%");
    project_picker_key(&mut t, "\x07", b"Quit");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
    std::fs::remove_dir_all(d).unwrap();
}

#[test]
fn project_file_finder_limits_a_flat_200k_entry_directory_and_keeps_keys_responsive() {
    struct RemoveTree(PathBuf);
    impl Drop for RemoveTree {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    let d = RemoveTree(workdir("project-file-large-flat"));
    let project = d.0.join("project");
    std::fs::create_dir(&project).unwrap();
    std::fs::create_dir(project.join(".git")).unwrap();
    for i in 0..200_000 {
        std::fs::File::create(project.join(format!("bulk-{i:06}.txt"))).unwrap();
    }
    let mut t = Pty::spawn(&project, &[], &[("HOME", d.0.to_str().unwrap())]);
    t.ready();
    t.keys_until(" pf", b"Find file in ");
    t.wait_for(0, b"bulk-"); // The picker is on screen and has received a batch.
    project_picker_key(&mut t, "%", b"%");
    project_picker_key(&mut t, "\x07", b"Quit");

    let reopened = t.out.len();
    t.keys_until(" pf", b"Find file in ");
    t.wait_for(reopened, b"Showing first 5000 files");
    t.keys_until("\x07", b"Quit");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn multiple_cursors_render_and_edit_in_the_terminal() {
    let d = workdir("multiple-cursors");
    std::fs::write(d.join("mc.txt"), "alpha beta\ngamma delta\nalpha omega\n").unwrap();
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(config.join("init.scm"), "(set! display-line-numbers #f)").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "mc.txt"], &[("COLORTERM", "truecolor")]);
    let before = draw_containing(&mut t, DRAWN);
    let main = "\x1b[1;1H\x1b[?25h";
    assert!(before.contains(main));
    let row2 = terminal_row_faces(&before, 2);
    let row3 = terminal_row_faces(&before, 3);

    t.keys("\x03mn"); // C-c m n
    let added = draw_containing(&mut t, b"2 cursors");
    assert!(added.contains(main), "the hardware cursor stays on the main point");
    let added2 = terminal_row_faces(&added, 2);
    assert_ne!(added2[0], row2[0], "secondary cursor paints its cell");
    assert_eq!(added2[1], row2[1], "the cell beside it is unchanged");

    let alt_click = "\x1b[<8;3;3M\x1b[<8;3;3m"; // Alt+left button, column 3, row 3
    t.keys(alt_click);
    let clicked = draw_containing(&mut t, b"3 cursors");
    assert!(clicked.contains(main), "Alt+click does not move the main point");
    let clicked3 = terminal_row_faces(&clicked, 3);
    assert_ne!(clicked3[2], row3[2], "Alt+click paints the clicked cell");
    assert_eq!(clicked3[3], row3[3]);
    t.keys(alt_click);
    let unclicked = draw_containing(&mut t, b"2 cursors");
    assert_eq!(terminal_row_faces(&unclicked, 3), row3);

    t.keys("\x07"); // C-g
    let cleared = draw_containing(&mut t, b"\x1b[2;1H\x1b[0;");
    assert!(!cleared.contains(" cursors"));
    assert_eq!(terminal_row_faces(&cleared, 2), row2);

    t.keys("\x03mf"); // C-c m f selects the two occurrences of "alpha"
    let selected = draw_containing(&mut t, b"2 cursors");
    assert!(selected.contains("\x1b[1;5H\x1b[?25h"));
    let selected_main = terminal_row_faces(&selected, 1);
    let selected_other = terminal_row_faces(&selected, 3);
    assert_ne!(selected_main[1], terminal_row_faces(&before, 1)[1]);
    assert_ne!(selected_other[1], row3[1]);
    assert_eq!(selected_main[1], selected_other[1], "both use the region face");
    assert_ne!(selected_other[4], selected_other[1], "secondary caret on the region");
    assert_eq!(selected_other[6], row3[6], "outside the selection");

    t.keys("cX\x1b[27u");
    draw_containing(&mut t, b"NORMAL");
    // A changed mode tag need not repaint the unchanged cursor count. Resize for a complete row.
    t.resize(81, 24);
    assert!(draw_containing(&mut t, b"2 cursors").contains("NORMAL"));
    t.keys("\x1b[27u"); // Normal-state ESC collapses the cursors.
    let escaped = draw_containing(&mut t, b"\x1b[3;1H\x1b[0;");
    assert!(!escaped.contains(" cursors"));
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("mc.txt")), "X beta\ngamma delta\nX omega\n");
}

#[test]
fn terminal_paste_replaces_malformed_bytes_and_notices_only_once() {
    let d = workdir("paste-encoding");
    std::fs::write(d.join("paste.txt"), "").unwrap();
    let mut t = Pty::spawn(&d, &["paste.txt"], &[]);
    let warning = b"Clipboard text contained invalid UTF-8";
    t.ready().keys_until("i\x1b[200~\u{fffd}\x1b[201~", "\u{fffd}".as_bytes());
    assert!(!contains(&t.out, warning), "valid UTF-8 was diagnosed");
    let from = t.out.len();
    t.send_raw(b"\x1b[200~\xc3");
    t.send_raw(b"x\xff\x1b[201~");
    t.wait_for(from, warning);
    let from = t.out.len();
    t.send_raw(b"\x1b[200~\xfe\n\x1b[201~");
    t.wait_for(from, "\u{fffd}x\u{fffd}\u{fffd}".as_bytes());
    // Exercise the legacy lone ESC too: wait for the normal-mode block cursor before typing ':'.
    t.keys_until("\x1b", b"\x1b[2 q");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    t.drain_output();
    assert!(!contains(&t.out[from..], warning), "second malformed paste warned again");
    assert_eq!(read(d.join("paste.txt")), "\u{fffd}\u{fffd}x\u{fffd}\u{fffd}\n");
}

#[test]
fn a_size_changed_there_and_back_draws_the_whole_screen_again() {
    let d = workdir("resize-back");
    std::fs::write(d.join("a.txt"), "first line of the text\n").unwrap();
    let mut t = Pty::spawn(&d, &["a.txt"], &[]);
    t.ready();
    t.wait_for(0, b"first line of the text");
    // Both changes are over before edwin asks for the size, but the terminal has already cut its rows.
    let from = t.out.len();
    t.signal(libc::SIGWINCH);
    t.wait_for(from, b"first line of the text");
}

#[test]
fn suspend_is_silent_until_fg_and_then_redraws() {
    let d = workdir("suspend");
    std::fs::write(d.join("a.txt"), "first line\n").unwrap();
    let bash = std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|dir| dir.join("bash"))
        .find(|path| path.is_file())
        .expect("bash for job control");
    // forkpty starts an orphaned process group, where SIGTSTP does not stop the editor. Run it
    // under a job-control shell and silence the shell's own job messages.
    let script = r#"
        exec 3>&2 2>/dev/null
        "$1" -nw a.txt 2>&3
        : > suspended
        read -r command
        [ "$command" = fg ] && fg >/dev/null 2>&1
    "#;
    let mut t = Pty::spawn_program(
        &d,
        bash.to_str().unwrap(),
        &["--noprofile", "--norc", "-ic", script, "bash", BIN],
        &[],
    );
    t.ready();
    t.send_raw(b"\x1a");
    t.wait_for(0, LEAVE);
    t.wait_until("shell to regain the foreground", |_| d.join("suspended").exists().then_some(()));
    while t.read_output(Duration::ZERO) {}
    let left = t.out.windows(LEAVE.len()).position(|w| w == LEAVE).unwrap() + LEAVE.len();
    assert_eq!(
        t.out.len(),
        left,
        "bytes after suspend: {:?}",
        tail(&t.out)
    );

    t.send_raw(b"fg\n");
    t.wait_for(left, b"\x1b[?2026l");
    let after_resume = &t.out[left..];
    let entered = after_resume
        .windows(ENTER.len())
        .position(|w| w == ENTER)
        .expect("fg re-enters the alternate screen");
    let frame = &after_resume[entered + ENTER.len()..];
    assert!(contains(frame, b"\x1b[?2026h\x1b[?25l\x1b[0m\x1b[2J\x1b[1;1H"));
    assert!(contains(frame, b"first line") && contains(frame, b"\x1b[24;1H"));
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
    t.assert_final_leave(2);
}

#[test]
fn the_cold_start_works_as_the_snapshot_does() {
    let d = workdir("cold");
    std::fs::write(d.join("c.txt"), "cold\n").unwrap();
    let mut t = Pty::spawn(&d, &["c.txt"], &[("EDWIN_NO_SNAPSHOT", "1")]);
    t.ready().keys("Aer").esc().keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("c.txt")), "colder\n");
}

/// Making the snapshot fails on a shipped file that does not load. A start must not: here the file is the user's own,
/// which a start prefers to the shipped one of its name, in the snapshot or not.
#[test]
fn a_start_prefers_and_survives_a_broken_library_of_the_user() {
    let d = workdir("broken-library");
    let lisp = d.join("config/edwin/lisp");
    std::fs::create_dir_all(&lisp).unwrap();
    std::fs::write(lisp.join("picker-project.scm"), "(define broken").unwrap();
    std::fs::write(d.join("c.txt"), "still here\n").unwrap();
    for env in [&[][..], &[("EDWIN_NO_SNAPSHOT", "1")]] {
        let mut t = Pty::spawn(&d, &["c.txt"], env);
        t.ready().wait_for(0, b"still here");
        t.keys_until(":b *Messages*\r", b"Error in pickers.scm");
        t.keys(":q!\r");
        assert_eq!(t.exit(), 0);
        let mut t = Pty::spawn(&d, &["--module-list"], env);
        assert_eq!(t.exit(), 0);
    }
}

fn loaded_after_snapshot(log: &str) -> Vec<&str> {
    log.lines()
        .filter_map(|l| l.split_once("startup loads ").or_else(|| l.split_once("startup reads ")))
        .map(|(_, name)| name)
        .collect()
}

/// A source outside the startup snapshot is compiled and evaluated again at every start: with 90 of them left out, a
/// start took more than twice the work. A new one belongs in native/js/boot.ts or CONFIG, not in main.ts.
#[test]
fn a_start_loads_almost_nothing_after_the_snapshot() {
    let d = workdir("start-loads");
    std::fs::write(d.join("plain.txt"), "Plain text\n").unwrap();
    let mut t = Pty::spawn(&d, &["plain.txt"], &[("EDWIN_TRACE", "1")]);
    t.ready().wait_for(0, b"Plain text");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
    let log = read(d.join("state/edwin/edwin.log"));
    assert_eq!(loaded_after_snapshot(&log), [
        "brain-status", "native/module-manager", "native/remote-files",
        // Installed with the agent settings of edit.json.
        "agent-transcript.scm", "agent-prompts.scm", "agent-tree.scm", "agent-sessions.scm",
        "native/recovery",
    ]);
}

/// The same for a frame of the edwind on this machine, which has a snapshot of its own.
#[test]
fn an_attached_start_loads_almost_nothing_after_the_snapshot() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("attached-start-loads");
    std::fs::write(d.join("plain.txt"), "Plain text\n").unwrap();
    let mut t = Pty::spawn_program(&d, &client(&d), &["--socket", &up.socket, "plain.txt"], &[("EDWIN_TRACE", "1")]);
    t.ready().wait_for(0, b"Plain text");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
    let log = read(d.join("state/edwin/edwin.log"));
    assert!(!log.contains("startup core loaded"), "the frame started cold");
    assert_eq!(loaded_after_snapshot(&log), ["brain-status", "native/module-manager", "native/remote-files"]);
    up.finish();
}

#[test]
fn file_first_loads_markdown_only_when_scratch_is_visited() {
    let d = workdir("file-first-scratch");
    std::fs::write(d.join("plain.txt"), "Started in a text file\n").unwrap();
    let mut t = Pty::spawn(&d, &["-nw", "plain.txt"], &[]);
    t.ready().wait_for(0, b"Started in a text file");
    t.keys_until(
        ":(list (buffer-name) (featurep 'markdown))\r",
        b"(\"plain.txt\" #f)",
    );
    t.keys(":b *scratch*\r");
    t.keys_until(
        ":(list (major-mode) (buffer-string) (featurep 'markdown))\r",
        b"(markdown-mode \"\" #t)",
    );
    t.keys("i# Scratch heading\rScratch body").esc().keys("gg");
    t.keys_until("\t", b"[...]");
    t.keys_until("\t", b"Scratch body");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn native_init_sets_scheme_scratch_mode_and_contents() {
    let d = workdir("scheme-scratch-init");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(
        config.join("init.scm"),
        r#"(set! edwin-start-screen #f)
(set! initial-major-mode 'scheme-interaction-mode)
(set! initial-scratch-message "(+ 20 22)")
"#,
    )
    .unwrap();
    let mut t = Pty::spawn(&d, &["-nw"], &[]);
    t.ready().keys_until(
        ":(list (buffer-name) (major-mode) (buffer-string) (featurep 'markdown))\r",
        b"(\"*scratch*\" scheme-interaction-mode \"(+ 20 22)\" #f)",
    );
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn a_shipped_library_can_be_loaded_after_startup() {
    for env in [&[][..], &[("EDWIN_NO_SNAPSHOT", "1")][..]] {
        let d = workdir("shipped-library");
        let mut t = Pty::spawn(&d, &[], env);
        t.ready().keys_until(
            ":(begin (require 'threads) (when (bound? 'thread-join!) (message \"Shipped library ~a\" 'loaded)))\r",
            b"Shipped library loaded",
        );
        t.keys(":q!\r");
        assert_eq!(t.exit(), 0);
    }
}

#[test]
fn scheme_workers_start_on_demand_and_return_values_through_the_terminal_host() {
    let d = workdir("scheme-workers");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(
        config.join("init.scm"),
        r#"
(define-command (worker-smoke)
  (interactive)
  (if (not (= (thread-count) 0))
      (message "Unexpected idle worker")
      (when (bound? '%brain-spawn)
        (future-then
          (future (vector (in-thread?) (+ 9007199254740992 1) "🐝" (bound? '%brain-spawn)))
          (lambda (v)
            (when (equal? v #(#t 9007199254740993 "🐝" #f)) (message "Worker result OK"))))))
  #f)
(define-key evil-normal-state-map "Q" 'worker-smoke)
(define spinning #f)
(define-command (worker-spin)
  (interactive)
  (set! spinning (future (message "Worker is running") (let spin () (spin))))
  #f)
(define-command (worker-stop)
  (interactive)
  (when (future-cancel spinning) (message "Worker stopped"))
  #f)
(define-key evil-normal-state-map "W" 'worker-spin)
(define-key evil-normal-state-map "X" 'worker-stop)
"#,
    )
    .unwrap();
    std::fs::write(d.join("busy.txt"), "before\n").unwrap();
    for cold in ["", "1"] {
        let mut t = Pty::spawn(&d, &["busy.txt"], &[("EDWIN_NO_SNAPSHOT", cold)]);
        t.ready();
        let start = t.out.len();
        t.send_raw(b"Q");
        t.wait_for(start, b"Worker result OK");
        let start = t.out.len();
        t.send_raw(b"W");
        t.wait_for(start, b"Worker is running");
        let start = t.out.len();
        t.send_raw(b"Abusy-marker");
        t.wait_for(start, b"busy-marker");
        t.esc();
        let start = t.out.len();
        t.send_raw(b"X");
        t.wait_for(start, b"Worker stopped");
        t.keys(":wq\r");
        assert_eq!(t.exit(), 0);
    }
    assert!(read(d.join("busy.txt")).contains("busy-marker"));
}

#[test]
fn background_jobs_show_progress_and_can_be_cancelled_from_the_jobs_buffer() {
    let d = workdir("background-jobs");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(
        config.join("init.scm"),
        r#"
(define background-probe #f)
(define-command (start-background-probe)
  (interactive)
  (set! background-probe
    (start-job "Background probe" (lambda ()
      (thread-report #(2 5 "indexing-fixture"))
      (display "Worker output fixture")
      (let spin () (spin)))))
  #f)
(define-command (wait-background-probe) (interactive) (job-wait background-probe))
(define-key evil-normal-state-map "Q" 'start-background-probe)
(define-key evil-normal-state-map "W" 'wait-background-probe)
"#,
    )
    .unwrap();
    std::fs::write(d.join("jobs.txt"), "test file\n").unwrap();
    let mut t = Pty::spawn(&d, &["jobs.txt"], &[]);
    t.ready();
    let from = t.out.len();
    t.send_raw(b"Q");
    t.wait_for(from, b"Jobs ");
    let from = t.out.len();
    t.keys("W\x07\x1bxlist-jobs\r");
    t.wait_for(from, b"Background probe");
    t.wait_for(from, b"running");
    t.wait_for(from, b"2/5 indexing-fixture");
    let from = t.out.len();
    t.keys("c");
    t.wait_for(from, b"cancelled");
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"Worker output fixture");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn the_user_init_runs_and_settings_persist() {
    let d = workdir("init");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(define-key evil-normal-state-map \"Q\" 'evil-quit-all-with-error-code)\n",
    )
    .unwrap();
    std::fs::write(d.join("p.txt"), "a\nb\nc\nd\n").unwrap();
    let mut t = Pty::spawn(&d, &["p.txt"], &[]);
    t.ready().keys("jj:q\r");
    assert_eq!(t.exit(), 0);
    // save-place put point back on line 3; the init's Q leaves with status 1.
    let mut t = Pty::spawn(&d, &["p.txt"], &[]);
    t.ready().keys("dd:w\rQ");
    assert_eq!(t.exit(), 1);
    assert_eq!(read(d.join("p.txt")), "a\nb\nd\n");
}

#[test]
fn shipped_help_is_available_before_user_init() {
    let d = workdir("help-init");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(define-key evil-normal-state-map \"Q\" describe-browser-keys)\n",
    ).unwrap();
    std::fs::write(d.join("p.txt"), "a note\n").unwrap();
    let mut t = Pty::spawn(&d, &["p.txt"], &[]);
    t.ready().keys_until("Q", b"Keys the browser keeps");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn restored_commands_are_available_during_user_init() {
    let d = workdir("restored-commands-init");
    let config = d.join("config/edwin");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::write(
        config.join("init.scm"),
        r#"(set! edwin-start-screen #f)
(set! initial-major-mode 'fundamental-mode)
(if (and (command? 'undo-tree-visualize) (command? 'tab-new) (command? 'layout-save))
    (set! initial-scratch-message "History, tabs and layouts ready during init"))
"#,
    )
    .unwrap();
    for env in [&[][..], &[("EDWIN_NO_SNAPSHOT", "1")][..]] {
        let mut t = Pty::spawn(&d, &["-nw"], env);
        t.ready().wait_for(0, b"History, tabs and layouts ready during init");
        t.keys(":q\r");
        assert_eq!(t.exit(), 0);
    }
}

/// global-auto-revert-mode in the program: another program's write (a new file renamed over the old one: a new
/// inode) reaches the unmodified buffer, point on its line; saving a changed buffer over a file changed since asks.
/// A file under $TMPDIR is never looked at.
#[test]
fn a_buffer_follows_its_file_and_a_save_over_a_change_asks() {
    let d = workdir("autorevert");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(set! auto-revert-interval 1)\n",
    )
    .unwrap();
    std::fs::create_dir_all(d.join("tmp")).unwrap();
    let (a, tmp) = (d.join("a.txt"), d.join("tmp").display().to_string());
    std::fs::write(&a, "one\nfixture row\n").unwrap();
    let mut t = Pty::spawn(&d, &["+2", "a.txt"], &[("TMPDIR", &tmp)]);
    t.ready();
    std::fs::write(d.join("a.new"), "zero\none\nfixture row\n").unwrap();
    std::fs::rename(d.join("a.new"), &a).unwrap();
    t.wait_for(0, b"Reverted a.txt");
    // Point stayed on the fixture row, now line 3: delete inside a word so
    // the whole expected row cannot match a queued pre-edit redraw.
    t.keys_until("lx", b"fxture row");
    std::fs::write(&a, "outside\n").unwrap();
    t.keys_until(":w\r", b"changed on disk; save anyway?");
    t.keys_until("n", b"a.txt not saved");
    assert_eq!(read(&a), "outside\n", "n keeps the other program's file");
    t.keys_until(":w\r", b"changed on disk; save anyway?");
    t.keys_until("y", b"Wrote a.txt");
    assert_eq!(read(&a), "zero\none\nfxture row\n");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);

    // $TMPDIR exempts files from passive polling, but not from an explicit save's conflict check.
    std::fs::rename(&a, d.join("tmp/a.txt")).unwrap();
    std::fs::write(d.join("control.txt"), "before\n").unwrap();
    let mut t = Pty::spawn(&d, &["tmp/a.txt", "control.txt"], &[("TMPDIR", &tmp)]);
    t.ready();
    std::fs::write(d.join("tmp/a.txt"), "sops\n").unwrap();
    // An eligible file in the same editor proves the poll ran after the change.
    std::fs::write(d.join("control.txt"), "after the poll\n").unwrap();
    t.wait_for(0, b"Reverted control.txt");
    assert!(!contains(&t.out, b"Reverted tmp/a.txt"));
    t.keys_until("ggx:wq\r", b"tmp/a.txt changed on disk; save anyway?");
    assert_eq!(read(d.join("tmp/a.txt")), "sops\n", "a pending save cannot overwrite the change");
    t.keys("y");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("tmp/a.txt")), "ero\none\nfxture row\n");
}

#[test]
fn scheme_evaluation_displays_inline_results_and_discards_them_on_edit() {
    let d = workdir("scheme-inline");
    let path = d.join("live.scm");
    let text = "(+ 417900 32)\n(car 5)\n";
    std::fs::write(&path, text).unwrap();
    let mut t = Pty::spawn(&d, &["live.scm"], &[]);
    t.ready();
    let shown = t.out.len();
    t.keys(" med");
    t.wait_for(shown, "⇒ 417932".as_bytes());
    assert_eq!(read(&path), text, "an overlay must not write buffer text");
    let error = t.out.len();
    t.keys("j med");
    t.wait_for(error, "⇒ car: expected pair, got 5".as_bytes());
    t.keys(" mex");
    t.wait_for(error, b"*Backtrace*");
    t.keys("q");

    t.keys("ggA annotation-invalidated").esc();
    draw_containing(&mut t, b"annotation-invalidated");
    t.resize(84, 24);
    let redraw = draw_containing(&mut t, b"\x1b[2J");
    assert!(redraw.contains("annotation-invalidated"));
    assert!(
        !redraw.contains("⇒ 417932"),
        "editing the annotated line must clear its overlay"
    );
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn scheme_definition_visit_keeps_the_source_file_coding() {
    let d = workdir("scheme-source-coding");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(load \"definition.scm\")\n",
    )
    .unwrap();
    let bytes = utf16_bom("; café source marker\r\n(define (coding-source) 42)\r\n", false);
    std::fs::write(d.join("definition.scm"), &bytes).unwrap();
    std::fs::write(d.join("call.scm"), "(coding-source)\n").unwrap();
    let mut t = Pty::spawn(&d, &["call.scm"], &[]);
    t.ready().keys(" mej");
    t.wait_for(0, b"source marker");
    let from = t.out.len();
    t.keys(":sav copy.scm\r");
    t.wait_for(from, b"Wrote copy.scm");
    assert_eq!(std::fs::read(d.join("copy.scm")).unwrap(), bytes);
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn scheme_repl_reads_multiline_forms_streams_and_recalls_history() {
    let d = workdir("scheme-repl");
    std::fs::write(d.join("live.scm"), "(define (twice n) (+ n n))\n").unwrap();
    let mut t = Pty::spawn(&d, &["live.scm"], &[]);
    t.ready().keys(" med");
    let open = t.out.len();
    t.keys(" mez");
    t.wait_for(open, b"scheme>");
    let multiline = t.out.len();
    t.keys("(+ (twice 11)\r 700000)\r");
    t.wait_for(multiline, b"700022");
    let streaming = t.out.len();
    t.keys("(begin (display (string-append \"streamed-\" \"before-return\\n\")) (let loop () (loop)))\r");
    t.wait_for(streaming, b"streamed-before-return");
    let interrupted = t.out.len();
    t.keys("\x03\x03");
    t.wait_for(interrupted, b"Interrupted");
    let next = t.out.len();
    t.keys("(+ 123000 456)\r");
    t.wait_for(next, b"123456");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);

    let mut t = Pty::spawn(&d, &["live.scm"], &[]);
    t.ready().keys(" mez");
    t.wait_for(0, b"scheme>");
    let recalled = t.out.len();
    t.keys("\x1bp");
    t.wait_for(recalled, b"123000");
    t.keys("\x18\x03");
    t.wait_for(recalled, b"Exit and discard unsaved changes in *Scheme REPL*?");
    t.keys("y");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_backend_registration_selects_a_local_model() {
    let d = workdir("ai-backends");
    let mut t = Pty::spawn(&d, &["-f", "scheme-repl"], &[]);
    t.wait_for(0, b"scheme>");
    let from = t.out.len();
    t.keys(concat!(
        "(begin (ai-register-backend! (ai-backend \"Fixture\" 'openai-chat ",
        "\"http://127.0.0.1:8080/v1/chat/completions\" \"m\" #f '())) ",
        "(set! gptel-backend \"Fixture\") ",
        "(let ((info (gptel-backend-info))) ",
        "  (and (assq-ref info 'usable) (equal? (assq-ref info 'models) '(\"m\")) (+ 1234 4567))))\r"
    ));
    // An evaluated number is a single syntax-colored segment, unlike a printed list.
    t.wait_for(from, b"5801");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_gptel_creates_saved_notes_in_a_fresh_workspace() {
    let d = workdir("gptel-saved-notes");
    let root = d.join("roam/chats");
    assert!(!root.exists());

    let mut t = Pty::spawn(&d, &["-nw", "-f", "gptel-chat"], &[]);
    t.wait_for(0, b"Chat topic:");
    let from = t.out.len();
    t.keys("Offline fixture\r");
    t.wait_for(from, b"gptel-preset");

    let chat = std::fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.to_string_lossy().ends_with("-offline_fixture.md"))
        .unwrap();
    assert!(read(chat).contains("# Offline fixture\n"));
    assert!(read(root.join("memory.md")).contains("# Assistant memory\n"));
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_pi_note_can_be_saved_without_a_daemon() {
    let d = workdir("pi-local-note");
    let note = d.join("pi/chat.md");
    assert!(!note.exists());

    let mut t = Pty::spawn(&d, &["-nw", "-f", "pi"], &[]);
    t.wait_for(0, b"chat.md");
    t.keys("\x18\x13");
    let text = t.wait_until("saved local pi note", |_| std::fs::read_to_string(&note).ok());
    assert_eq!(text, "## You\n\n");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

/// A local CLI with a space in its name. Keep the argv and stdin as seen by the process, not as displayed by
/// Edwin. The fixture makes no network requests.
fn brain_fixture(name: &str, init: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;

    let d = workdir(name);
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        format!("(set! edwin-start-screen #f)\n{init}"),
    )
    .unwrap();
    let bin = d.join("fixture brain");
    std::fs::write(
        &bin,
        r#"#!/bin/sh
set -eu
printf '%s\n' "$@" > argv
wait_with_helper() {
  read -r stat < "/proc/$$/stat"
  printf '%s\n' "$stat" > direct.stat
  sleep 30 &
  helper=$!
  read -r stat < "/proc/$helper/stat"
  printf '%s\n' "$stat" > helper.stat
  printf '%s\n' 'fixture was waiting' >&2
  wait "$helper"
}
case "$1" in
  "fixed words") [ "$2" = "--fixed" ]; shift 2 ;;
  signed-out|signed-out-auth) printf '%s\n' 'brain: not signed in; run `brain login`' >&2; exit 1 ;;
  refused) printf '%s\n' 'brain: fixture scope denied' >&2; exit 1 ;;
  untranslated) printf '%s\n' 'This is not JSON'; exit 0 ;;
  truncated)
    [ "$2" = --json ] && [ "$3" = whoami ] || exit 2
    json='{"actor_name":"Fixture User","trust":"owner"}'
    padding=$((4194304 - ${#json}))
    printf '%s' "$json"
    printf "%${padding}s" ''
    printf '%s' 'extra bytes'
    exit 0 ;;
  invalid-utf8|invalid-utf8-repeat)
    [ "$2" = --json ] && [ "$3" = whoami ] || exit 2
    if [ "$1" = invalid-utf8 ]; then name=Bad; else name=Again; fi
    printf '{"actor_name":"%s \377","trust":"owner"}\n' "$name"
    exit 0 ;;
  slow-task)
    [ "$2" = --json ] && [ "$3" = task ] && [ "$4" = add ] || exit 2
    wait_with_helper
    exit 0 ;;
  slow-login)
    [ "$2" = login ] || exit 2
    wait_with_helper
    exit 0 ;;
  failed-login)
    [ "$2" = login ] || exit 2
    printf '%s\n' 'https://example.invalid/private-brain-sign-in'
    exit 1 ;;
esac
if [ "$1" = --json ]; then shift; fi
case "$1" in
  whoami)
    printf '%s\n' '{"actor_name":"Fixture User","trust":"owner"}' ;;
  recent)
    printf '%s\n' '{"results":[]}' ;;
  search)
    case "$*" in
      *' -- old') wait_with_helper ;;
      *' -- older') printf '%s\n' '{"results":[{"id":"fixture","kind":"note","title":"older fixture result"}]}' ;;
      *) exit 2 ;;
    esac ;;
  task)
    [ "$2" = add ]
    cat > body
    printf '%s\n' '{"id":"fixture-task","revision":1,"number":42,"title":"-title with spaces","tags":[]}' ;;
  login)
    printf '%s\n' 'https://example.invalid/brain-sign-in'
    polls=0
    while [ ! -f finish-login ]; do
      [ "$polls" -lt 15 ]
      polls=$((polls + 1))
      sleep 1
    done
    : > login-finished
    printf '%s\n' 'Signed in to brain.' >&2 ;;
  *)
    printf 'Unexpected command: %s\n' "$*" >&2; exit 2 ;;
esac
"#,
    )
    .unwrap();
    std::fs::set_permissions(bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    d
}

#[test]
fn brain_cli_passes_literal_argv_and_utf8_stdin() {
    let d = brain_fixture(
        "brain-argv",
        r#"(set! brain-program "./fixture brain")
(define-command (test-write-whoami)
  (with-current-buffer "*brain whoami*" (write-region #f #f "whoami.out")))
(define-command (test-add-task)
  (set! brain-program '("./fixture brain" "fixed words" "--fixed"))
  (brain-task-add "-title with spaces" "\n  café 🦉\nline two\r\n\n"))
(define-key global-map "C-x B" 'brain-whoami)
(define-key global-map "C-x W" 'test-write-whoami)
(define-key global-map "C-x T" 'test-add-task)
"#,
    );
    let mut t = Pty::spawn(&d, &["-nw"], &[]);
    t.ready().keys_until("\x18B", b"Fixture User");
    t.keys("\x18W");
    t.wait_for(0, b"Wrote whoami.out");
    assert_eq!(
        read(d.join("whoami.out")).trim_end(),
        "{\n  \"actor_name\": \"Fixture User\",\n  \"trust\": \"owner\"\n}"
    );
    assert_eq!(read(d.join("argv")), "--json\nwhoami\n");
    let from = t.out.len();
    t.keys("\x18T");
    t.wait_for(from, b"task:42 added");
    assert_eq!(
        read(d.join("argv")),
        "fixed words\n--fixed\n--json\ntask\nadd\n--body-file=-\n--\n-title with spaces\n"
    );
    assert_eq!(
        std::fs::read(d.join("body")).unwrap().as_slice(),
        "\n  café 🦉\nline two\r\n\n".as_bytes()
    );
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn brain_cli_reports_actionable_failures() {
    let d = brain_fixture(
        "brain-errors",
        r#"(define-command (test-brain-error mode)
  (interactive "sMode: ")
  (set! brain-program (if (string=? mode "missing")
                         "./missing brain" (list "./fixture brain" mode)))
  (if (member mode '("missing" "signed-out" "refused"))
      (brain-task-add "fixture task")
      (brain-whoami)))
(define-key global-map "C-x B" 'test-brain-error)
"#,
    );
    let mut t = Pty::spawn(&d, &["-nw"], &[]);
    t.ready().resize(132, 24);
    for (mode, expected) in [
        ("missing", "brain-program"),
        ("signed-out", "not signed in"),
        ("signed-out-auth", "Not signed in. Run M-x brain-login."),
        ("refused", "fixture scope denied"),
        ("untranslated", "invalid JSON"),
        ("truncated", "stdout was truncated"),
    ] {
        let from = t.out.len();
        t.keys("\x18B").keys(&format!("{mode}\r"));
        t.wait_for(from, expected.as_bytes());
        if mode == "signed-out" {
            t.wait_for(from, b"M-x brain-login");
        } else if mode == "signed-out-auth" {
            assert!(!contains(&t.out[from..], b"brain: not signed in"));
        }
    }
    let from = t.out.len();
    t.keys("\x18B").keys("invalid-utf8\r");
    t.wait_for(from, "Bad �".as_bytes());
    t.keys_until("\x18B", b"Mode:");
    t.keys_until("invalid-utf8-repeat\r", "Again �".as_bytes());
    t.keys(":(with-current-buffer \"*Messages*\" (write-region #f #f \"messages.out\"))\r");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
    assert_eq!(
        read(d.join("messages.out")).matches("Subprocess output contained malformed UTF-8").count(),
        1
    );
}

#[test]
fn brain_cli_login_displays_url_before_the_process_exits() {
    let d = brain_fixture(
        "brain-login",
        "(define-key global-map \"C-x B\" 'brain-login)\n",
    );
    std::os::unix::fs::symlink("fixture brain", d.join("brain")).unwrap();
    let path = std::env::join_paths(
        std::iter::once(d.clone())
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())),
    )
    .unwrap();
    let mut t = Pty::spawn(&d, &["-nw"], &[("PATH", path.to_str().unwrap())]);
    t.ready().keys("\x18B");
    t.wait_for(0, b"https://example.invalid/brain-sign-in");
    assert!(!d.join("login-finished").exists());
    std::fs::write(d.join("finish-login"), "").unwrap();
    t.wait_for(0, b"Signed in to brain.");
    assert!(d.join("login-finished").exists());
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn brain_cli_failed_login_keeps_url_out_of_messages_and_echo() {
    let d = brain_fixture(
        "brain-login-failed",
        r#"(set! brain-program '("./fixture brain" "failed-login"))
(define-command (test-write-login-buffers)
  (with-current-buffer "*brain login*" (write-region #f #f "login.out"))
  (with-current-buffer "*Messages*" (write-region #f #f "messages.out")))
(define-key global-map "C-x B" 'brain-login)
(define-key global-map "C-x W" 'test-write-login-buffers)
"#,
    );
    let url = "https://example.invalid/private-brain-sign-in";
    let mut t = Pty::spawn(&d, &["-nw"], &[]);
    t.ready();
    // One text row hides the URL in the login buffer; the echo row is still visible.
    let from = t.out.len();
    t.resize(132, 3);
    t.wait_for(from, b"\x1b[?2026l");
    let from = t.out.len();
    t.keys("\x18B");
    t.wait_for(from, b"Brain login failed");
    assert!(!contains(&t.out[from..], url.as_bytes()), "URL echoed");
    let from = t.out.len();
    t.keys("\x18W");
    t.wait_for(from, b"messages.out");
    assert!(read(d.join("login.out")).contains(url));
    let messages = read(d.join("messages.out"));
    assert!(messages.contains("Brain login failed"));
    assert!(!messages.contains(url), "URL logged in *Messages*");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

// The fixture records /proc stat before it waits, so polling does not depend on the reader
// getting scheduled before the timeout. Start time distinguishes the process from a reused PID.
#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq, Eq)]
struct BrainFixturePid {
    pid: libc::pid_t,
    start: u64,
}

#[cfg(target_os = "linux")]
impl BrainFixturePid {
    fn parse(stat: &str) -> Option<(Self, u8)> {
        let (head, fields) = stat.rsplit_once(") ")?;
        let (pid, _) = head.split_once(" (")?;
        let mut fields = fields.split_ascii_whitespace();
        let state = fields.next()?.as_bytes()[0];
        let start = fields.nth(18)?.parse().ok()?; // /proc stat field 22
        Some((
            Self {
                pid: pid.parse().ok()?,
                start,
            },
            state,
        ))
    }

    fn state(&self) -> Option<u8> {
        let stat = std::fs::read_to_string(format!("/proc/{}/stat", self.pid)).ok()?;
        let (process, state) = Self::parse(&stat)?;
        (process == *self).then_some(state)
    }

    fn assert_stopped(&self) {
        let end = Instant::now() + Duration::from_secs(3);
        // Orphans may remain as zombies until the system's reaper gets to them.
        while !matches!(self.state(), None | Some(b'Z')) {
            assert!(Instant::now() < end, "{self:?} is still running");
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(target_os = "linux")]
struct BrainFixtureGroup(PathBuf);

#[cfg(target_os = "linux")]
impl BrainFixtureGroup {
    fn recorded(&self, name: &str) -> Option<BrainFixturePid> {
        let stat = std::fs::read_to_string(self.0.join(name)).ok()?;
        BrainFixturePid::parse(stat.strip_suffix('\n')?).map(|(p, _)| p)
    }

    fn started(&self, t: &mut Pty) -> [BrainFixturePid; 2] {
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            if let (Some(direct), Some(helper)) =
                (self.recorded("direct.stat"), self.recorded("helper.stat"))
            {
                return [direct, helper];
            }
            assert!(
                Instant::now() < end && t.status.is_none(),
                "Brain fixture did not start both processes; screen tail: {:?}",
                tail(&t.out)
            );
            t.pump(20);
        }
    }
}

#[cfg(target_os = "linux")]
impl Drop for BrainFixtureGroup {
    fn drop(&mut self) {
        for name in ["direct.stat", "helper.stat"] {
            if let Some(p) = self.recorded(name) {
                if !matches!(p.state(), None | Some(b'Z')) {
                    // SAFETY: the recorded fixture process is still present.
                    unsafe { libc::kill(p.pid, libc::SIGKILL) };
                }
            }
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn brain_cli_timeout_reaps_the_program_and_kills_its_helper() {
    let d = brain_fixture(
        "brain-timeout-group",
        r#"(set! brain-program '("./fixture brain" "slow-task"))
(set! brain-timeout 2)
(define-command (test-add-task) (brain-task-add "fixture task"))
(define-key global-map "C-x B" 'test-add-task)
"#,
    );
    let group = BrainFixtureGroup(d.clone());
    let mut t = Pty::spawn(&d, &["-nw"], &[]);
    t.ready().resize(132, 24);
    let from = t.out.len();
    t.keys("\x18B");
    let [direct, helper] = group.started(&mut t);
    t.wait_for(from, b"timed out");
    assert_eq!(direct.state(), None, "Brain CLI not reaped at timeout");
    t.wait_for(from, b"fixture was waiting");
    helper.assert_stopped();
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[cfg(target_os = "linux")]
#[test]
fn brain_cli_editor_exit_kills_login_and_its_helper() {
    let d = brain_fixture(
        "brain-exit-group",
        r#"(set! brain-program '("./fixture brain" "slow-login"))
(define-key global-map "C-x B" 'brain-login)
"#,
    );
    let group = BrainFixtureGroup(d.clone());
    let mut t = Pty::spawn(&d, &["-nw"], &[]);
    t.ready().keys("\x18B");
    let [direct, helper] = group.started(&mut t);
    // Terminal signals can exit while the login command is still awaiting its result.
    t.signal(libc::SIGTERM);
    assert_eq!(t.exit(), 143);
    direct.assert_stopped();
    helper.assert_stopped();
}

#[cfg(target_os = "linux")]
#[test]
fn brain_cli_new_search_retires_the_superseded_search() {
    let d = brain_fixture(
        "brain-superseded-search",
        r#"(set! brain-program "./fixture brain")
(define-key global-map "C-x B" 'brain-node-find)
"#,
    );
    let group = BrainFixtureGroup(d.clone());
    let mut t = Pty::spawn(&d, &["-nw"], &[]);
    t.ready().keys("\x18B");
    t.wait_for(0, b"Node:");
    t.keys("old");
    let [direct, helper] = group.started(&mut t);
    let from = t.out.len();
    t.keys("er");
    t.wait_for(from, b"fixture result");
    direct.assert_stopped();
    helper.assert_stopped();
    t.signal(libc::SIGTERM);
    assert_eq!(t.exit(), 143);
}

/// edwin is the editor on its own, as emacs is: an edwind answering on $EDWIN_SOCKET and on the user's socket is
/// not asked, the note is the disk's file, and the user's own init.scm runs.
#[test]
fn edwin_never_attaches() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("never");
    std::fs::create_dir_all(d.join("run/edwin")).unwrap();
    std::os::unix::fs::symlink(&up.socket, d.join("run/edwin/edit.sock")).unwrap();
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        "(define-key evil-normal-state-map \"Q\" 'evil-quit-all-with-error-code)\n",
    )
    .unwrap();
    let b = Path::new(&up.notes).join("b.md");
    std::fs::write(&b, "b\n").unwrap();
    let run = d.join("run");
    let mut t = Pty::spawn(
        &d,
        &[b.to_str().unwrap()],
        &[
            ("EDWIN_SOCKET", &up.socket),
            ("XDG_RUNTIME_DIR", run.to_str().unwrap()),
        ],
    );
    t.ready().keys("Aedited").esc().keys(":w\rQ");
    assert_eq!(t.exit(), 1, "the user's init.scm did not bind Q");
    assert_eq!(read(&b), "bedited\n");
    // edwind opened only a.md, for the helper: nothing of edwin's.
    let after = up.finish();
    assert!(after.ends_with(r#""opened":["a.md"]}"#), "edwind: {after}");
}

/// edwinclient with no edwind to attach to says so on one line and exits 1, without taking the terminal or
/// editing on its own; -a without edwin-daemon beside the program says why it cannot start one.
#[test]
fn edwinclient_without_an_edwind_says_so_and_leaves_the_terminal_alone() {
    let d = workdir("no-edwind");
    let c = client(&d);
    let (run, missing) = (d.join("run"), d.join("missing.sock"));
    std::fs::create_dir_all(&run).unwrap();
    let env = [
        ("XDG_RUNTIME_DIR", run.to_str().unwrap()),
        ("EDWIN_SOCKET", missing.to_str().unwrap()),
    ];
    let mut t = Pty::spawn_program(&d, &c, &["a.txt"], &env);
    assert_eq!(t.exit(), 1);
    t.drain_output();
    let said = format!(
        "edwinclient: no edwind answers at {} or {}/edwin/edit.sock; check --socket or EDWIN_SOCKET",
        missing.display(),
        run.display()
    );
    assert!(contains(&t.out, said.as_bytes()), "{:?}", tail(&t.out));
    assert!(contains(&t.out, b"Use `edwin` standalone"));
    assert!(!contains(&t.out, b"--daemon"));
    assert!(!contains(&t.out, b"\x1b[?1049h"), "the terminal was taken");
    assert!(!d.join("a.txt").exists());
    // A socket that accepts but is no edwind (it closes each connection unanswered) does not answer either.
    let mute = d.join("mute.sock");
    let listener = std::os::unix::net::UnixListener::bind(&mute).unwrap();
    std::thread::spawn(move || listener.incoming().for_each(drop));
    let mute = mute.to_str().unwrap();
    for args in [
        &["--socket", mute, "a.txt"][..],
        &["--socket", mute, "-e", "1"],
    ] {
        let mut t = Pty::spawn_program(&d, &c, args, &env);
        assert_eq!(t.exit(), 1, "{args:?}");
        t.drain_output();
        let said = format!(
            "edwinclient: cannot attach to edwind at {mute}: it closed the connection without answering"
        );
        assert!(contains(&t.out, said.as_bytes()), "{:?}", tail(&t.out));
        assert!(contains(&t.out, b"check --socket or EDWIN_SOCKET"));
        assert!(!contains(&t.out, b"\x1b[?1049h"), "the terminal was taken");
    }
    // Neither socket is known: report the configuration and the standalone alternative.
    let o = std::process::Command::new(&c)
        .arg("a.txt")
        .env_remove("EDWIN_SOCKET")
        .env_remove("XDG_RUNTIME_DIR")
        .output()
        .unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&o.stderr).contains("neither EDWIN_SOCKET nor XDG_RUNTIME_DIR is set"),
        "{}",
        String::from_utf8_lossy(&o.stderr)
    );
    let mut t = Pty::spawn_program(&d, &c, &["-a", "-c", "a.txt"], &env);
    assert_eq!(t.exit(), 1);
    t.drain_output();
    assert!(
        contains(
            &t.out,
            b"edwinclient: -a needs edwin-daemon beside the edwin program"
        ),
        "{:?}",
        tail(&t.out)
    );
    assert!(!contains(&t.out, b"\x1b[?1049h"), "the terminal was taken");
}

const TEST_WELCOME_MS: u64 = 500;
const WELCOME: &[u8] = b"{\"t\":\"welcome\",\"proto\":1,\"build\":\"test\",\"boot\":\"boot\",\"imageEpoch\":\"epoch\",\"gen\":0,\"caps\":{}}\n";
const FRAME_WELCOME: &[u8] = b"{\"t\":\"welcome\",\"proto\":1,\"writer\":\"terminal-writer\",\"resume\":\"private\",\"build\":\"test\",\"boot\":\"boot\",\"imageEpoch\":\"epoch\",\"gen\":0,\"caps\":{\"bootstrap\":true}}\n";

fn accept_peer(listener: &UnixListener) -> BufReader<UnixStream> {
    let mut fd = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: one valid listener; a missing reconnect must fail the test, not hang it.
    assert_eq!(unsafe { libc::poll(&mut fd, 1, 5000) }, 1, "no connection");
    let (stream, _) = listener.accept().unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    BufReader::new(stream)
}

fn expect_message(peer: &mut BufReader<UnixStream>, field: &str) {
    let mut line = String::new();
    peer.read_line(&mut line).unwrap();
    assert!(line.contains(field), "expected {field}, got {line:?}");
}

/// A private socket for this client. Return when the stub has seen hello, not when the process starts.
fn hello(name: &str, eval: bool) -> (Pty, UnixListener, BufReader<UnixStream>) {
    let d = workdir(name);
    let socket = d.join("edit.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let mut args = vec!["--socket", socket.to_str().unwrap()];
    if eval {
        args.extend(["-e", "1"]);
    }
    let t = Pty::spawn_program(
        &d,
        &client(&d),
        &args,
        &[("EDWIN_TEST_WELCOME_MS", &TEST_WELCOME_MS.to_string())],
    );
    let mut peer = accept_peer(&listener);
    expect_message(&mut peer, "\"t\":\"ping\"");
    peer.get_mut()
        .write_all(b"{\"t\":\"error\",\"code\":\"hello\",\"msg\":\"hello first\"}\n")
        .unwrap();
    expect_message(&mut peer, "\"t\":\"hello\"");
    (t, listener, peer)
}

/// The ping proves reachability, not that hello will get a welcome. Both a frame and -e must give up, name
/// the daemon and return the terminal when it stalls or closes after hello.
fn welcome_failure(closes: bool) {
    use std::io::Read;

    for eval in [false, true] {
        let name = if closes { "welcome-close" } else { "welcome-timeout" };
        let (mut t, listener, mut peer) = hello(name, eval);
        // No first draw is expected. Late query replies would be echoed by the restored tty.
        t.answer_queries = false;
        if closes {
            drop(peer);
        } else {
            let mut rest = Vec::new();
            peer.read_to_end(&mut rest).expect("no timeout after hello");
            assert!(rest.is_empty(), "sent requests before welcome: {rest:?}");
        }
        assert_eq!(t.exit(), 1, "screen tail: {:?}", tail(&t.out));
        let why = if closes {
            "connection closed before welcome"
        } else {
            "no welcome in 0.5 s"
        };
        let addr = listener.local_addr().unwrap();
        let socket = addr.as_pathname().unwrap().display();
        let said = format!("edwinclient: cannot attach to edwind at {socket}: {why}");
        if eval {
            t.drain_output();
            assert_eq!(String::from_utf8_lossy(&t.out), format!("{said}\r\n"));
        } else {
            assert_eq!(t.said_after_leave(1), format!("{said}\r\n"));
            // SAFETY: tcgetattr writes a termios to our pty master's local buffer.
            let mut term = std::mem::MaybeUninit::<libc::termios>::uninit();
            assert_eq!(unsafe { libc::tcgetattr(t.fd, term.as_mut_ptr()) }, 0);
            let term = unsafe { term.assume_init() };
            let modes = libc::ECHO | libc::ICANON | libc::ISIG;
            assert_eq!(term.c_lflag & modes, modes, "tty still raw");
        }
    }
}

#[test]
fn edwinclient_times_out_waiting_for_welcome() {
    welcome_failure(false);
}

#[test]
fn edwinclient_reports_close_before_welcome() {
    welcome_failure(true);
}

#[test]
fn frame_gives_up_when_edwind_stops_after_its_welcome() {
    let (mut t, listener, mut peer) = hello("welcome-then-gone", false);
    t.answer_queries = false;
    let addr = listener.local_addr().unwrap();
    let socket = addr.as_pathname().unwrap().to_owned();
    peer.get_mut().write_all(FRAME_WELCOME).unwrap();
    drop(peer);
    drop(listener);
    std::fs::remove_file(&socket).unwrap();
    assert_eq!(t.exit(), 1, "screen tail: {:?}", tail(&t.out));
    let socket = socket.display();
    assert_eq!(t.said_after_leave(1),
        format!("edwinclient: cannot attach to edwind at {socket}: it stopped while the frame was starting\r\n"));
}

#[test]
fn frame_explains_an_unsupported_bootstrap() {
    let (mut t, _listener, mut peer) = hello("welcome-legacy-frame", false);
    t.answer_queries = false;
    peer.get_mut().write_all(WELCOME).unwrap();
    assert_eq!(t.exit(), 70);
    let said = t.said_after_leave(1);
    assert!(said.contains("edwind does not support frame bootstrap"), "{said:?}");
}

#[test]
fn frame_shows_an_init_read_error_on_first_draw() {
    let (mut t, _listener, mut peer) = hello("welcome-init-error", false);
    peer.get_mut().write_all(FRAME_WELCOME).unwrap();
    peer.get_mut()
        .write_all(
            b"{\"t\":\"bootstrap-init\",\"userInit\":null,\"userInitError\":\"Access refused\"}\n\
              {\"t\":\"bootstrap-ready\",\"stubs\":[],\"candidates\":[]}\n",
        )
        .unwrap();
    t.ready();
    assert!(
        contains(&t.out, b"Cannot read ~/.config/edwin/init.scm: Access refused"),
        "{:?}",
        tail(&t.out)
    );
}

#[test]
fn frame_answers_ping_after_welcome_deadline() {
    let (mut t, _listener, mut peer) = hello("welcome-frame", false);
    peer.get_mut().write_all(FRAME_WELCOME).unwrap();
    // Leave the streamed bootstrap incomplete past the welcome deadline.
    peer.get_mut()
        .write_all(b"{\"t\":\"bootstrap-init\",\"userInit\":null}\n")
        .unwrap();
    t.pump(TEST_WELCOME_MS + 100);
    assert_eq!(t.status, None, "{:?}", tail(&t.out));
    peer.get_mut()
        .write_all(b"{\"t\":\"ping\",\"rid\":\"late\"}\n")
        .unwrap();
    expect_message(&mut peer, "\"t\":\"pong\",\"rid\":\"late\"");
}

#[test]
fn eval_prints_result_after_welcome_deadline() {
    let (mut t, _listener, mut peer) = hello("welcome-eval", true);
    peer.get_mut().write_all(WELCOME).unwrap();
    expect_message(&mut peer, "\"rid\":\"e0\"");
    t.pump(TEST_WELCOME_MS + 100);
    assert_eq!(t.status, None, "{:?}", tail(&t.out));
    peer.get_mut()
        .write_all(b"{\"t\":\"result\",\"rid\":\"e0\",\"value\":\"1\"}\n")
        .unwrap();
    assert_eq!(t.exit(), 0);
    t.drain_output();
    assert_eq!(t.out, b"1\r\n");
}

#[test]
fn frame_reconnects_when_welcome_is_immediately_followed_by_close() {
    let (_t, listener, mut peer) = hello("welcome-reconnect", false);
    peer.get_mut().write_all(FRAME_WELCOME).unwrap();
    drop(peer);
    expect_message(&mut accept_peer(&listener), "\"t\":\"hello\"");
}

/// edwinclient -e: each form evaluated in edwind as a client of kind cli and its value printed, with no terminal;
/// a definition stays in edwind's image for the next client; the first error ends the run with status 1.
#[test]
fn eval_prints_values_and_stops_at_an_error() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("eval");
    let c = client(&d);
    let run = |args: &[&str]| {
        let mut cmd = std::process::Command::new(&c);
        cmd.arg("--socket")
            .arg(&up.socket)
            .args(args)
            .current_dir(&d)
            .env_clear()
            .env("HOME", &d)
            .env("PATH", std::env::var("PATH").unwrap_or_default());
        // SAFETY: setsid is async-signal-safe.
        unsafe {
            std::os::unix::process::CommandExt::pre_exec(&mut cmd, || {
                libc::setsid();
                Ok(())
            });
        }
        let o = cmd.output().unwrap();
        let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
        (o.status.code(), text(&o.stdout), text(&o.stderr))
    };
    let (code, out, err) = run(&["-e", "(+ 1 2)", "\"two\"", "(define edwinclient-test 41)"]);
    assert_eq!(code, Some(0), "{err}");
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines.len(), 3, "{out:?}");
    assert_eq!(lines[..2], ["3", "\"two\""]);
    let (code, out, err) = run(&["--eval", "(+ edwinclient-test 1)", "(car 5)", "(+ 1 1)"]);
    assert_eq!(code, Some(1));
    assert_eq!(out, "42\n");
    assert!(
        err.starts_with("edwinclient: ") && err.lines().count() == 1,
        "{err:?}"
    );
    up.finish();
}

/// An attached terminal dispatches its existing binding against the live image, without reconnecting.
#[test]
fn cli_redefines_a_command_in_attached_terminals() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("live-image");
    let c = client(&d);
    let eval = |forms: &[&str]| {
        let out = std::process::Command::new(&c)
            .args(["--socket", &up.socket, "-e"])
            .args(forms)
            .current_dir(&d)
            .env("HOME", &d)
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap()
    };
    eval(&[
        r#"(define-command (pty-image-key) (message "first-body"))"#,
        r#"(define-key global-map "C-c 7" pty-image-key)"#,
    ]);
    let frame = || {
        let mut t = Pty::spawn_program(&d, &c, &["--socket", &up.socket], &[]);
        t.ready().keys_until("\x037", b"first-body");
        t
    };
    let mut frames = [frame(), frame()];
    assert_eq!(
        eval(&[
            r#"(map car (filter (lambda (row) (eq? (cadr row) 'command)) (apropos-internal "^pty-image-key$")))"#,
            "(where-is-internal 'pty-image-key)",
            "(procedure-source pty-image-key)",
            r#"(define-command (pty-image-key) (message "second-body"))"#,
        ]),
        "(pty-image-key)\n(\"C-c 7\")\n(lambda () (message \"first-body\"))\npty-image-key\n"
    );
    for t in &mut frames {
        t.wait_for(0, b"Image changed by cli@edwinclient");
        t.keys_until("\x037", b"second-body");
        t.keys(":q!\r");
        assert_eq!(t.exit(), 0);
    }
    up.finish();
}

/// Attaching to edwind needs Node and edwind's test harness (test/edit-client.mts); skipped without node.
#[test]
fn edwinclient_notes_go_through_edwind_and_other_files_stay_local() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let (socket, notes) = (up.socket.clone(), up.notes.clone());
    let d = workdir("attach");
    std::fs::write(d.join("local.txt"), "local-only\n").unwrap();
    // The note named through a link to the notes directory and a dot segment: still edwind's note.
    std::os::unix::fs::symlink(&notes, d.join("notes-link")).unwrap();
    let c = client(&d);
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["--socket", &socket, "./notes-link/./a.md", "local.txt"],
        &[],
    );
    t.ready().wait_for(0, b"a.md\" 1L,");
    t.keys("Gotyped in the terminal").esc().keys_until(":w\r", b"Wrote ");
    t.keys_until(":e local.txt\r", b"local-only");
    t.keys("Aedited").esc().keys_until(":w\r", b"Wrote ");
    // One burst can leave edits queued behind an unacknowledged batch when :wq runs.
    t.keys(":b a.md\rGoand quit\x1b[27u:wq\r");
    assert_eq!(t.exit(), 0);
    t.assert_final_leave(1);
    assert_eq!(read(d.join("local.txt")), "local-onlyedited\n");
    // A save edwind refuses keeps the program open, as Vim stays when :wq cannot write; :q! still leaves.
    let b = Path::new(&notes).join("b.md");
    std::fs::write(&b, "b\n").unwrap();
    let mut t = Pty::spawn_program(&d, &c, &["--socket", &socket, "./notes-link/b.md"], &[]);
    t.ready().wait_for(0, b"b.md\" 1L,");
    t.keys_until("Gonot written", b"not written");
    t.esc();
    std::fs::remove_file(&b).unwrap();
    std::fs::create_dir(&b).unwrap();
    // :wq now awaits the save itself; the file error returns before quit is called.
    t.keys_until(":wq\r", b"file-error:");
    assert!(b.is_dir(), "the refused save must not replace the new occupant");
    t.reap(false);
    assert!(t.status.is_none(), "edwinclient quit after a refused save");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
    t.assert_final_leave(1);
    assert_eq!(
        up.finish(),
        r##"{"server":"# Shared page\ntyped in the terminal\nand quit\n","disk":"# Shared page\ntyped in the terminal\nand quit\n","opened":["a.md","b.md"]}"##
    );
}

#[test]
fn a_local_layout_does_not_select_an_attached_replica_of_the_same_note() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("layout-attached");
    let note = Path::new(&up.notes).join("a.md");
    let mut local = Pty::spawn(&d, &[note.to_str().unwrap()], &[]);
    local.ready();
    local.keys(":(layout-save \"local note\")\r").keys(":q\r");
    assert_eq!(local.exit(), 0);

    let c = client(&d);
    let mut attached = Pty::spawn_program(&d, &c, &["--socket", &up.socket, note.to_str().unwrap()], &[]);
    attached.ready();
    attached.keys("Gounsaved-daemon-edit").esc().keys_until(":b *scratch*\r", b"*scratch*");
    attached.keys(":(layout-restore \"local note\")\r");
    attached.keys_until(":(string=? (buffer-name) \"*scratch*\")\r", b"#t");
    attached.keys_until(":b a.md\r", b"unsaved-daemon-edit");
    assert_eq!(attached.keys(":q!\r").exit(), 0);
    assert_eq!(read(&note), "# Shared page\n");
    up.finish();
}

/// In edwinclient, dired asks edwind about the notes directory and lists every other directory itself.
#[test]
fn edwinclient_dired_asks_edwind_about_the_notes_only() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let (socket, notes) = (up.socket.clone(), up.notes.clone());
    let d = workdir("attach-dired");
    std::fs::write(d.join("local.txt"), "local\n").unwrap();
    let c = client(&d);
    let mut t = Pty::spawn_program(&d, &c, &["--socket", &socket, "local.txt"], &[]);
    t.ready().wait_for(0, b"\"local.txt\"");
    // The program's own directory: the rename is done here.
    t.keys_until(" fd", b"Dired (directory):");
    t.keys_until("\r", b"-rw-");
    t.keys_until("/local.txt\rR", b"Rename local.txt to:");
    t.keys_until("moved.txt\r", b"Renamed local.txt");
    // The notes directory, typed after the offered one (a path starts again at //): edwind's commands.
    t.keys_until(" fd", b"Dired (directory):");
    t.keys_until(&format!("{notes}/\r"), b"a.md");
    t.keys_until("+", b"Create directory:");
    t.keys("made\r");
    t.wait_until("created notes/made", |_| Path::new(&notes).join("made").is_dir().then_some(()));
    t.keys_until("/a.md\rC", b"Copy a.md to:");
    t.keys_until("copy.md\r", b"Copied a.md");
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
    assert!(!d.join("local.txt").exists());
    assert_eq!(read(d.join("moved.txt")), "local\n");
    assert!(Path::new(&notes).join("made").is_dir());
    assert_eq!(read(Path::new(&notes).join("copy.md")), "# Shared page\n");
    // edwind logs the changes it makes: the two in the notes, and not the rename.
    let after = up.finish();
    assert!(
        after.contains(r##""fs":["mkdir","copy"]"##),
        "edwind ran: {after}"
    );
}

/// The Node options the helpers need here (Node 22 runs .mts files only with --experimental-strip-types).
fn node_options() -> String {
    std::env::var("NODE_OPTIONS").unwrap_or_default()
}

/// --remote HOST: the edwind on another machine, through ssh (tests/fake-ssh stands in for it, with HOST here).
#[test]
fn remote_notes_go_through_ssh() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("remote");
    std::fs::write(d.join("local.txt"), "local-only\n").unwrap();
    let ssh = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-ssh");
    let ssh = format!("{} -oBatchMode=no", ssh.display());
    let remote = format!("box:{}", up.socket);
    // The same path on both machines here: as an argument, a full path is a file on this machine all the same.
    let here = format!("{}/here.md", up.notes);
    std::fs::write(&here, "here\n").unwrap();
    std::fs::write(d.join("other.txt"), "not handed over\n").unwrap();
    // A note is named as it is under the remote notes directory; ./local.txt is a file on this machine.
    let c = client(&d);
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["--remote", &remote, "a.md", "./local.txt", &here],
        &[("EDWIN_SSH", &ssh), ("NODE_OPTIONS", &node_options())],
    );
    t.ready().wait_for(0, b"a.md\" 1L,");
    t.keys("Gotyped over ssh").esc().keys_until(":w\r", b"Wrote ");
    t.keys_until(":e ./local.txt\r", b"local-only");
    t.keys("Aedited").esc().keys_until(":w\r", b"Wrote ");
    // Of this machine's files the frame has only those named on the command line.
    let from = t.out.len();
    t.keys_until(":e ./other.txt\r", b"plain edwin");
    assert!(!contains(&t.out[from..], b"not handed over"));
    // Scheme supplied by the SSH daemon cannot access the desktop process host, even in a local buffer.
    let from = t.out.len();
    t.keys(":!touch forbidden-proc\r");
    t.wait_for(from, b"No process here");
    assert!(!d.join("forbidden-proc").exists());
    // Back to the note by its full path on the remote host.
    t.keys_until(&format!(":e {}/a.md\r", up.notes), b"typed over ssh");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(d.join("local.txt")), "local-onlyedited\n");
    assert!(!d.join("a.md").exists(), "the note was written here");
    // ssh's reason when it cannot connect, and exit status 1, before the terminal is taken.
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["--remote", "unreachable:/run/edwind.sock", "a.md"],
        &[("EDWIN_SSH", &ssh), ("NODE_OPTIONS", &node_options())],
    );
    assert_eq!(t.exit(), 1);
    t.drain_output();
    assert!(!contains(&t.out, b"\x1b[?1049h"), "the terminal was taken");
    assert!(
        contains(&t.out, b"Could not resolve hostname unreachable"),
        "screen tail: {:?}",
        tail(&t.out)
    );
    // An address without a socket names no edwind there.
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["--remote", "box", "a.md"],
        &[("EDWIN_SSH", &ssh), ("NODE_OPTIONS", &node_options())],
    );
    assert_eq!(t.exit(), 1);
    t.drain_output();
    assert!(
        contains(&t.out, b"names no socket"),
        "screen tail: {:?}",
        tail(&t.out)
    );
    assert_eq!(
        up.finish(),
        r##"{"server":"# Shared page\ntyped over ssh\n","disk":"# Shared page\ntyped over ssh\n","opened":["a.md"]}"##
    );
}

/// edwinclient -a: no edwind answers, so it starts the user's (edwin-daemon beside the program; here one that runs
/// tests/edwind-at.mts) and attaches to it, as emacsclient -a '' does. When edwin-daemon refuses because an edwind
/// started meanwhile answers (BEATEN: the stand-in starts one and fails, as the real one does when another
/// edwinclient -a was first), edwinclient attaches to that one.
#[test]
fn dash_a_starts_the_daemon_and_attaches() {
    if !have_node() {
        return;
    }
    let d = workdir("dash-a");
    let bin = d.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    install_test_binary(&bin.join("edwin"));
    std::os::unix::fs::symlink("edwin", bin.join("edwinclient")).unwrap();
    let helper = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/edwind-at.mts");
    let (run, notes, pidfile) = (d.join("run"), d.join("notes"), d.join("edwind.pid"));
    std::fs::create_dir_all(&notes).unwrap();
    std::fs::write(notes.join("a.md"), "# Mine\n").unwrap();
    let script = format!(
        "#!/bin/sh\nmkdir -p -m 700 \"$XDG_RUNTIME_DIR/edwin\"\n\
         EDWIND_LOG=1 python3 -c 'import subprocess, sys; subprocess.Popen(sys.argv[1:], start_new_session=True)' \
         node {} \"$XDG_RUNTIME_DIR/edwin/edit.sock\" {} {p} </dev/null >>{p}.launcher.log 2>&1 || exit 1\n\
         [ -z \"$BEATEN\" ] && exit 0\nleft=400\nwhile [ ! -s {p} ] && [ \"$left\" -gt 0 ]; do sleep 0.05; left=$((left - 1)); done\n\
         [ -s {p} ] || exit 1\necho 'edwin: an edwind already runs' >&2; exit 1\n",
        helper.display(),
        notes.display(),
        p = pidfile.display()
    );
    std::fs::write(bin.join("edwin-daemon"), script).unwrap();
    std::fs::set_permissions(
        bin.join("edwin-daemon"),
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
    std::fs::create_dir_all(&run).unwrap();
    let mut t = Pty::spawn_program(
        &d,
        bin.join("edwinclient").to_str().unwrap(),
        &["-a", "notes/a.md"],
        &[
            ("XDG_RUNTIME_DIR", run.to_str().unwrap()),
            ("NODE_OPTIONS", &node_options()),
        ],
    );
    t.ready().wait_for(0, b"notes/a.md\" 1L,");
    let pid: libc::pid_t = t.wait_until("daemon pid", |_| {
        std::fs::read_to_string(&pidfile).ok()?.trim().parse().ok()
    });
    t.keys("Gothrough the daemon\x1b[27u:wq\r");
    let code = t.exit();
    // The daemon outlives the frame, as Emacs's does; the test stops it.
    // SAFETY: a signal to the helper this test started.
    assert_eq!(unsafe { libc::kill(pid, libc::SIGTERM) }, 0);
    assert_eq!(code, 0);
    assert_eq!(read(notes.join("a.md")), "# Mine\nthrough the daemon\n");
    // The note went through it: the terminal attached as a frame.
    let log = d.join("edwind.pid.log");
    let end = Instant::now() + Duration::from_secs(10);
    while !log.exists() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    let log = std::fs::read_to_string(&log).unwrap_or_else(|err| {
        let launcher = std::fs::read_to_string(pidfile.with_extension("pid.launcher.log")).unwrap_or_default();
        panic!("daemon did not publish {}: {err}; launcher output: {launcher}", log.display());
    });
    assert!(
        log.contains(r#""kind":"frame","device":"terminal""#),
        "edwind log: {log}"
    );
    std::fs::remove_file(&pidfile).unwrap();
    let o = std::process::Command::new(bin.join("edwinclient"))
        .args(["-a", "-e", "(+ 1 2)"])
        .current_dir(&d)
        .env_clear()
        .env("HOME", &d)
        .env("PATH", std::env::var("PATH").unwrap_or_default())
        .env("XDG_RUNTIME_DIR", &run)
        .env("NODE_OPTIONS", node_options())
        .env("BEATEN", "1")
        .output()
        .unwrap();
    let pid: i32 = std::fs::read_to_string(&pidfile)
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0);
    if pid > 0 {
        // SAFETY: a signal to the helper this test started.
        unsafe { libc::kill(pid, libc::SIGTERM) };
    }
    let err = String::from_utf8_lossy(&o.stderr);
    assert!(err.contains("an edwind already runs"), "{err}");
    assert_eq!(o.status.code(), Some(0), "{err}");
    assert_eq!(String::from_utf8_lossy(&o.stdout), "3\n");
}

/// A Markdown https link goes to the desktop's opener (native/src/open.rs): the `xdg-open` found on PATH, given
/// exactly the URL as its one argument, never through a shell.
#[test]
fn a_markdown_https_link_goes_to_xdg_open_on_path() {
    use std::os::unix::fs::PermissionsExt;
    let d = workdir("open");
    let bin = d.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let fake = bin.join("xdg-open");
    std::fs::write(
        &fake,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$0\" \"$@\" > {0}/argv.tmp\nmv {0}/argv.tmp {0}/argv\n",
            d.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let url = "https://example.org/a?b=$HOME;touch%20x&c=$USER";
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        format!("(switch-to-buffer \"links.md\")\n(markdown-mode)\n(insert \"[paper]({url})\")\n(goto-char 3)\n(wiki-follow)\n"),
    )
    .unwrap();
    let path = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let mut t = Pty::spawn(&d, &[], &[("PATH", &path)]);
    t.ready();
    let end = Instant::now() + Duration::from_secs(10);
    while !d.join("argv").exists() {
        assert!(
            Instant::now() < end,
            "xdg-open never ran; screen tail: {:?}",
            tail(&t.out)
        );
        t.pump(20);
    }
    assert_eq!(read(d.join("argv")), format!("{}\n{url}\n", fake.display()));
    t.keys(":qa!\r");
    assert_eq!(t.exit(), 0, "screen tail: {:?}", tail(&t.out));
}

/// A language server M-x eglot started (here by -f) is told shutdown and exit when edwin quits, and has ended by
/// the time edwin has: the stand-in server logs each message it gets, with its pid.
#[test]
fn quitting_shuts_the_language_servers_down() {
    if !have_node() {
        return;
    }
    let d = workdir("lsp-quit");
    std::fs::create_dir_all(d.join("config/edwin")).unwrap();
    std::fs::create_dir_all(d.join("proj/.git")).unwrap();
    std::fs::write(d.join("proj/x.nix"), "1\n").unwrap();
    let server = d.join("server.cjs");
    let log = d.join("log");
    std::fs::write(
        &server,
        r#"const fs = require('fs'), log = process.argv[2];
const note = s => fs.appendFileSync(log, process.pid + ' ' + s + '\n');
const send = m => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write('Content-Length: ' + b.length + '\r\n\r\n'); process.stdout.write(b); };
let buf = Buffer.alloc(0);
process.stdin.on('data', d => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const n = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString('latin1'))[1]);
    if (buf.length < end + 4 + n) return;
    const m = JSON.parse(buf.subarray(end + 4, end + 4 + n).toString('utf8'));
    buf = buf.subarray(end + 4 + n);
    note(m.method);
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } });
    else if (m.method === 'shutdown') send({ jsonrpc: '2.0', id: m.id, result: null });
    else if (m.method === 'exit') process.exit(0);
  }
});
setInterval(() => {}, 1000);
"#,
    )
    .unwrap();
    std::fs::write(
        d.join("config/edwin/init.scm"),
        format!(
            "(define-language-server 'fake :modes '(nix-mode) :command '(\"node\" {:?} {:?}))\n",
            server.display().to_string(),
            log.display().to_string()
        ),
    )
    .unwrap();
    let mut t = Pty::spawn(&d, &["-f", "eglot", "proj/x.nix"], &[]);
    t.ready();
    let end = Instant::now() + Duration::from_secs(10);
    while !(log.exists() && read(&log).contains(" initialized\n")) {
        assert!(
            Instant::now() < end,
            "the server was never initialized; screen tail: {:?}",
            tail(&t.out)
        );
        t.pump(20);
    }
    t.keys(":q\r");
    assert_eq!(t.exit(), 0, "screen tail: {:?}", tail(&t.out));
    let got = read(&log);
    let methods: Vec<&str> = got
        .lines()
        .map(|l| l.split_once(' ').unwrap().1)
        .collect();
    assert_eq!(methods, ["initialize", "initialized", "shutdown", "exit"]);
    #[cfg(target_os = "linux")]
    {
        let pid: libc::pid_t = got.split_once(' ').unwrap().0.parse().unwrap();
        // Ended: gone, or a zombie its new parent has not reaped yet.
        let running = || {
            std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .map(|s| !s.rsplit_once(") ").is_some_and(|(_, r)| r.starts_with('Z')))
                .unwrap_or(false)
        };
        let end = Instant::now() + Duration::from_secs(2);
        while running() {
            assert!(Instant::now() < end, "the server {pid} is still running");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

/// A stand-in `nixd` in D/bin, for the shipped server table to find on PATH: it logs each message it gets (the
/// settings of a workspace/didChangeConfiguration with it) to D/log. The PATH to give the program, and the log.
fn table_nixd(d: &Path) -> (String, PathBuf) {
    std::fs::create_dir_all(d.join("bin")).unwrap();
    std::fs::create_dir_all(d.join("proj/.git")).unwrap();
    std::fs::write(d.join("proj/x.nix"), "1\n").unwrap();
    let log = d.join("log");
    let _ = std::fs::remove_file(&log);
    std::fs::write(
        d.join("server.cjs"),
        r#"const fs = require('fs'), log = process.argv[2];
const note = s => fs.appendFileSync(log, s + '\n');
const send = m => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write('Content-Length: ' + b.length + '\r\n\r\n'); process.stdout.write(b); };
let buf = Buffer.alloc(0);
process.stdin.on('data', d => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    const n = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString('latin1'))[1]);
    if (buf.length < end + 4 + n) return;
    const m = JSON.parse(buf.subarray(end + 4, end + 4 + n).toString('utf8'));
    buf = buf.subarray(end + 4 + n);
    note(m.method === 'workspace/didChangeConfiguration' ? m.method + ' ' + JSON.stringify(m.params.settings) : m.method);
    if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } });
    else if (m.method === 'shutdown') send({ jsonrpc: '2.0', id: m.id, result: null });
    else if (m.method === 'exit') process.exit(0);
  }
});
setInterval(() => {}, 1000);
"#,
    )
    .unwrap();
    let nixd = d.join("bin/nixd");
    std::fs::write(
        &nixd,
        format!(
            "#!/bin/sh\nexec node {:?} {:?}\n",
            d.join("server.cjs").display().to_string(),
            log.display().to_string()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&nixd, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let path = format!(
        "{}:{}",
        d.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    (path, log)
}

/// What the stand-in of table_nixd logged once the program in T has quit: the server started by visiting
/// proj/x.nix, with nixd's settings from the table, then shut down.
fn table_nixd_quit(t: &mut Pty, log: &Path) {
    let end = Instant::now() + Duration::from_secs(10);
    while !(log.exists() && read(log).contains("initialized\n")) {
        assert!(
            Instant::now() < end,
            "nixd was never initialized; screen tail: {:?}",
            tail(&t.out)
        );
        t.pump(20);
    }
    t.keys(":q\r");
    assert_eq!(t.exit(), 0, "screen tail: {:?}", tail(&t.out));
    assert_eq!(
        read(log),
        "initialize\ninitialized\nworkspace/didChangeConfiguration {\"nixd\":{\"nixpkgs\":{\"expr\":\"import <nixpkgs> { }\"}}}\nshutdown\nexit\n"
    );
}

/// The shipped server table (scm/lsp.scm) is the program's own: visiting a Nix file in edwin, with no init.scm,
/// starts the `nixd` found on PATH with the table's settings.
#[test]
fn the_server_table_starts_nixd_in_edwin() {
    if !have_node() {
        return;
    }
    let d = workdir("lsp-table");
    let (path, log) = table_nixd(&d);
    let mut t = Pty::spawn(&d, &["proj/x.nix"], &[("PATH", &path)]);
    t.ready();
    table_nixd_quit(&mut t, &log);
}

/// The same in an edwinclient frame: the frame evaluates its own scm/lsp.scm, not edwind's image, so the table is
/// there and the server runs on the frame's machine.
#[test]
fn the_server_table_starts_nixd_in_edwinclient() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("lsp-table-client");
    let (path, log) = table_nixd(&d);
    let c = client(&d);
    let mut t = Pty::spawn_program(
        &d,
        &c,
        &["--socket", &up.socket, "proj/x.nix"],
        &[("PATH", &path)],
    );
    t.ready();
    table_nixd_quit(&mut t, &log);
    up.finish();
}

/// Compare first-draw CPU work for the packaged snapshot and a cold boot in an 80x24 terminal.
/// The note with source blocks also loads grammars and compiles their queries; report it separately.
/// Run on request with `-- --ignored first_draw`.
#[cfg(target_os = "linux")]
#[test]
#[ignore]
fn the_snapshot_reduces_first_draw_work() {
    let grammars = PathBuf::from(
        std::env::var_os("EDWIN_TEST_GRAMMARS")
            .expect("set EDWIN_TEST_GRAMMARS to a grammar bundle (nix build .#edwin-grammars)"),
    );
    let d = workdir("first-draw");
    std::fs::create_dir_all(d.join("prog/bin")).unwrap();
    std::fs::create_dir_all(d.join("prog/share/edwin")).unwrap();
    let bin = d.join("prog/bin/edwin");
    install_test_binary(&bin);
    std::os::unix::fs::symlink(&grammars, d.join("prog/share/edwin/grammars")).unwrap();
    let mut blocks = String::from("# Blocks\n");
    for i in 0..40 {
        let (lang, body) = [
            ("python", "def f(x):\n    return x + 1  # one\n"),
            ("nix", "{ pkgs, ... }: let a = \"b\"; in a\n"),
            ("rust", "fn main() { let v = 1; }\n"),
        ][i % 3];
        blocks += &format!("\n## Block {i}\n\n```{lang}\n{body}```\n");
    }
    std::fs::write(d.join("blocks.md"), blocks).unwrap();
    std::fs::write(
        d.join("plain.md"),
        "# A heading\nSome *text*.\n\n".repeat(40),
    )
    .unwrap();
    let log = d.join("state/edwin/edwin.log");
    let first_draw = |args: &[&str], cold: &str| {
        let mut samples = [Duration::ZERO; 3];
        for sample in &mut samples {
            let _ = std::fs::remove_file(&log);
            let mut t = Pty::spawn_program(&d, bin.to_str().unwrap(), args, &[
                ("EDWIN_TRACE", "1"), ("EDWIN_NO_SNAPSHOT", cold),
            ]);
            t.ready();
            let elapsed = t.wait_until("startup first draw trace", |_| {
                std::fs::read_to_string(&log).ok()?.lines().find_map(|line| {
                    line.split("startup first draw ").nth(1)?.strip_suffix(" ms")?.parse::<f64>().ok()
                })
            });
            *sample = common::cpu_time(t.pid);
            eprintln!("{args:?} (cold={cold:?}): first draw in {elapsed:.1} ms, {sample:?} CPU");
            t.keys(":q!\r");
            assert_eq!(t.exit(), 0, "screen tail: {:?}", tail(&t.out));
        }
        samples.sort_unstable();
        samples[1]
    };
    for args in [&[][..], &["plain.md"][..]] {
        let snap = first_draw(args, "");
        let cold = first_draw(args, "1");
        assert!(snap * 2 < cold, "{args:?}: snapshot {snap:?} CPU vs cold boot {cold:?}");
    }
    first_draw(&["blocks.md"], "");
}
