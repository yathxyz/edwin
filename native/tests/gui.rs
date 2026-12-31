//! edwin in a window (DT2), on a virtual X display: keys and the mouse as a person sends them (xdotool), the
//! close button, the keystroke-to-screen latency budget, edwinclient -c and -n -c, and the window's WM_CLASS and
//! --title.
//!
//! Each test starts its own Xvfb. Without Xvfb, xdotool or xprop, or without a GPU adapter (lavapipe will do), the
//! tests say so and pass, unless EDWIN_TEST_REQUIRE_GUI is set (the package's check sets it): then they fail.
#![cfg(feature = "gui")]

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

mod common;

const BIN: &str = env!("CARGO_BIN_EXE_edwin");

/// TEST cannot run here, for WHY: it passes, saying so on its standard error, or fails under EDWIN_TEST_REQUIRE_GUI.
/// (cargo test hides a passing test's output, so a skip and a run look alike in a build log.)
fn skipped(test: &str, why: &str) {
    assert!(
        std::env::var_os("EDWIN_TEST_REQUIRE_GUI").is_none(),
        "{test}: cannot run ({why}), and EDWIN_TEST_REQUIRE_GUI is set"
    );
    eprintln!("{test}: skipped ({why})");
}

fn has(program: &str, arg: &str) -> bool {
    Command::new(program)
        .arg(arg)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok()
}

/// A virtual X display, stopped when dropped.
struct Display {
    name: String,
    xvfb: Child,
}

impl Display {
    fn start(test: &str) -> Option<Display> {
        if !has("Xvfb", "-help") || !has("xdotool", "version") || !has("xprop", "-version") {
            skipped(test, "needs Xvfb, xdotool and xprop");
            return None;
        }
        // Let Xvfb choose an unused display and publish its number only when ready.
        // A synthetic key release may be descheduled; do not turn one test press into repeated input.
        let dir = workdir(&format!("{test}-xvfb"));
        let selected = dir.join("display");
        let log = dir.join("stderr");
        let xvfb = Command::new("Xvfb")
            .args(["-displayfd", "1", "-screen", "0", "1920x1200x24", "-nolisten", "tcp", "-noreset", "-r"])
            .stdout(std::fs::File::create(&selected).unwrap())
            .stderr(std::fs::File::create(&log).unwrap())
            .spawn();
        let xvfb = match xvfb {
            Ok(child) => child,
            Err(err) => {
                skipped(test, &format!("cannot launch Xvfb: {err}"));
                return None;
            }
        };
        let mut d = Display { name: String::new(), xvfb };
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(value) = std::fs::read_to_string(&selected) {
                if let Some(n) = value.strip_suffix('\n').and_then(|s| s.parse::<u32>().ok()) {
                    d.name = format!(":{n}");
                    return Some(d);
                }
            }
            if d.xvfb.try_wait().unwrap().is_some() || Instant::now() > deadline {
                let stderr = std::fs::read_to_string(&log).unwrap_or_default();
                skipped(test, &format!("Xvfb did not start: {stderr}"));
                return None;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn xdo(&self, args: &[&str]) -> String {
        let o = Command::new("xdotool")
            .args(args)
            .env("DISPLAY", &self.name)
            .output()
            .unwrap();
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    /// The X property PROP of window WIN, as xprop prints it: `NAME(TYPE) = VALUE`.
    fn prop(&self, win: &str, prop: &str) -> String {
        let o = Command::new("xprop")
            .args(["-id", win, prop])
            .env("DISPLAY", &self.name)
            .output()
            .expect("xprop");
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }
    fn focus(&self, win: &str) {
        self.xdo(&["mousemove", "300", "300"]);
        self.xdo(&["windowfocus", win]);
        wait_for("the window to have X input focus", || self.xdo(&["getwindowfocus"]) == win);
    }
}

impl Drop for Display {
    fn drop(&mut self) {
        let _ = self.xvfb.kill();
        let _ = self.xvfb.wait();
    }
}

/// edwin --gui (or edwinclient -c) in DIR on display D.
struct Edwin<'a> {
    d: &'a Display,
    child: Child,
    log: PathBuf,
    win: String,
    cell: (i32, i32),
}

impl<'a> Edwin<'a> {
    /// Runs edwin --gui with ARGS and waits for its window; None when no window could open here (no GPU adapter).
    fn open(d: &'a Display, dir: &Path, args: &[&str], env: &[(&str, &str)]) -> Option<Edwin<'a>> {
        Edwin::open_program(d, dir, BIN, "--gui", args, env, FRAME_TITLE)
    }

    /// PROGRAM with FLAG (the one asking for a window) and ARGS, as open; the window is the one whose title
    /// matches the regular expression TITLE.
    fn open_program(
        d: &'a Display,
        dir: &Path,
        program: &str,
        flag: &str,
        args: &[&str],
        env: &[(&str, &str)],
        title: &str,
    ) -> Option<Edwin<'a>> {
        let log = dir.join("stderr.log");
        // The frame's own log (console, EDWIN_TRACE's steps): this run's alone.
        let trace = dir.join("state/edwin/edwin.log");
        let _ = std::fs::remove_file(&trace);
        let child = Command::new(program)
            .arg(flag)
            .args(args)
            .current_dir(dir)
            .env("DISPLAY", &d.name)
            .env_remove("WAYLAND_DISPLAY")
            .env("HOME", dir)
            .env("XDG_STATE_HOME", dir.join("state"))
            .env("XDG_CONFIG_HOME", dir.join("config"))
            .env_remove("EDWIN_SOCKET")
            .env_remove("XDG_RUNTIME_DIR")
            .env("EDWIN_TRACE", "1")
            .envs(env.iter().copied())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(&log).unwrap())
            .spawn()
            .unwrap();
        let mut e = Edwin {
            d,
            child,
            log,
            win: String::new(),
            cell: (0, 0),
        };
        let deadline = Instant::now() + Duration::from_secs(20);
        while e.win.is_empty() {
            if let Ok(Some(_)) = e.child.try_wait() {
                // No window can open here (no GPU adapter): skipped. Any other early end is a failure.
                let err = e.stderr();
                assert!(
                    err.contains("cannot open a window"),
                    "{program} ended before its window appeared: {err}"
                );
                skipped(program, &format!("no window here: {err}"));
                return None;
            }
            assert!(
                Instant::now() < deadline,
                "the window did not appear: {}",
                e.stderr()
            );
            std::thread::sleep(Duration::from_millis(100));
            e.win = d
                .xdo(&["search", "--name", title])
                .lines()
                .next()
                .unwrap_or("")
                .to_string();
        }
        // A window titled by --title is there before the frame has drawn in it, so the frame's first draw is waited
        // for too.
        while !std::fs::read_to_string(&trace)
            .unwrap_or_default()
            .contains("startup first draw")
        {
            assert!(
                Instant::now() < deadline,
                "the frame did not draw: {}",
                e.stderr()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        // The trace line says the cell's size: "... cell 8x21, scale 1".
        let err = e.stderr();
        let cell = err
            .split("cell ")
            .nth(1)
            .and_then(|s| s.split(',').next())
            .unwrap_or("8x21");
        let (w, h) = cell.split_once('x').unwrap();
        e.cell = (w.parse().unwrap(), h.parse().unwrap());
        d.focus(&e.win);
        Some(e)
    }

    fn stderr(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }

    fn typed(&self, s: &str) -> &Self {
        // Send key chords for ASCII input. `xdotool type` can change keyboard mappings
        // that a delayed client has not consumed yet; the US Xvfb keymap is already enough.
        let keys = s.chars().map(|ch| match ch {
            'A'..='Z' => format!("shift+{}", ch.to_ascii_lowercase()),
            ' ' => "space".to_string(),
            ':' => "shift+semicolon".to_string(),
            '>' => "shift+period".to_string(),
            '!' => "shift+1".to_string(),
            _ => ch.to_string(),
        }).collect::<Vec<_>>();
        let mut args = vec!["key"];
        args.extend(keys.iter().map(String::as_str));
        self.d.xdo(&args);
        self
    }

    fn key(&self, k: &str) -> &Self {
        self.d.xdo(&["key", k]);
        self
    }

    /// A click on the cell at (COL, ROW).
    fn click(&self, col: i32, row: i32) -> &Self {
        let (x, y) = (
            2 + col * self.cell.0 + self.cell.0 / 2,
            2 + row * self.cell.1 + self.cell.1 / 2,
        );
        self.d.xdo(&[
            "mousemove",
            "--window",
            &self.win,
            &x.to_string(),
            &y.to_string(),
            "click",
            "1",
        ]);
        self
    }

    fn exit(&mut self) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(s) = self.child.try_wait().unwrap() {
                return s.code().unwrap_or(-1);
            }
            assert!(
                Instant::now() < deadline,
                "edwin did not leave: {}",
                self.stderr()
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// What a window manager sends when the close button is pressed.
    fn close_button(&self) {
        use x11rb::connection::Connection;
        use x11rb::protocol::xproto::{ClientMessageEvent, ConnectionExt, EventMask};
        let (c, _) = x11rb::connect(Some(&self.d.name)).unwrap();
        let atom = |n: &str| {
            c.intern_atom(false, n.as_bytes())
                .unwrap()
                .reply()
                .unwrap()
                .atom
        };
        let (protocols, delete) = (atom("WM_PROTOCOLS"), atom("WM_DELETE_WINDOW"));
        let win: u32 = self.win.parse().unwrap();
        let ev = ClientMessageEvent::new(32, win, protocols, [delete, 0, 0, 0, 0]);
        c.send_event(false, win, EventMask::NO_EVENT, ev)
            .unwrap()
            .check()
            .unwrap();
        c.flush().unwrap();
    }
}

/// The title a window has once the frame has drawn in it, without --title: "BUFFER - Edwin".
const FRAME_TITLE: &str = " - Edwin$";
/// The WM_CLASS of every window, whichever program opened it.
const WM_CLASS: &str = r#"WM_CLASS(STRING) = "edwin", "edwin""#;

impl Drop for Edwin<'_> {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn workdir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("edwin-gui-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}
fn read(p: impl AsRef<Path>) -> String {
    std::fs::read_to_string(p).unwrap()
}

#[track_caller]
fn wait_for(what: &str, mut ready: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(20);
    while !ready() {
        assert!(Instant::now() < end, "waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn keys_and_clicks_edit_and_wq_leaves_zero() {
    let Some(d) = Display::start("keys") else {
        return;
    };
    let dir = workdir("keys");
    std::fs::write(dir.join("a.txt"), "hello world\nsecond line\n").unwrap();
    let Some(mut e) = Edwin::open(&d, &dir, &["a.txt"], &[]) else {
        return;
    };
    e.typed("Atyped").key("Escape");
    // A click past the end of the second line puts point on its last character (Vim's normal state).
    e.click(60, 1).typed("x");
    e.typed("gg").key("ctrl+v").typed("jI> ").key("Escape");
    e.typed(":wq").key("Return");
    assert_eq!(e.exit(), 0, "{}", e.stderr());
    assert_eq!(
        read(dir.join("a.txt")),
        "> hello worldtyped\n> second lin\n"
    );
}

#[test]
fn the_ai_chat_menu_stays_open_for_the_next_key() {
    let Some(d) = Display::start("menu") else {
        return;
    };
    let dir = workdir("menu");
    std::fs::create_dir_all(dir.join("config/edwin")).unwrap();
    std::fs::write(dir.join("config/edwin/init.scm"), r#"
(define-command (fixture-settings) (insert (format #f " ~a ~a" ai-chat-temperature ai-chat-use-tools)))
(define-key evil-insert-state-map "C-c z" 'fixture-settings)
(define-command (fixture-asked) (write-region #f #f "asked"))
(define-key minibuffer-local-map "C-c z" 'fixture-asked)
"#).unwrap();
    let Some(mut e) = Edwin::open(&d, &dir, &["a.txt"], &[]) else {
        return;
    };
    // The temperature, a question ended with C-g, whether to use tools, and out.
    e.typed("iset").key("Escape").key("space").typed("glt1").key("Return");
    // C-g waits for the question: one that comes before it closes the menu.
    e.typed("t").key("ctrl+c").typed("z");
    wait_for("the question", || dir.join("asked").exists());
    e.key("ctrl+g").typed("uq");
    e.typed("A").key("ctrl+c").typed("z").key("Escape").typed(":wq").key("Return");
    assert_eq!(e.exit(), 0, "{}", e.stderr());
    assert_eq!(read(dir.join("a.txt")), "set 1 #f\n");
}

#[cfg(target_os = "linux")]
#[test]
fn a_press_queued_behind_focus_is_applied_once_in_order() {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{ConnectionExt, InputFocus};

    let Some(d) = Display::start("keys-after-focus") else {
        return;
    };
    let dir = workdir("keys-after-focus");
    let file = dir.join("a.txt");
    std::fs::write(&file, "base\n").unwrap();
    let Some(mut e) = Edwin::open(&d, &dir, &["a.txt"], &[]) else {
        return;
    };
    e.typed("A");
    // Queue a focus change and keys while the editor is stopped. At FocusIn, X11
    // will report y as already down even though its actual press is still queued.
    let pid = e.child.id() as libc::pid_t;
    let mut status = 0;
    // SAFETY: this test owns the child and only waits for it to stop.
    unsafe {
        assert_eq!(libc::kill(pid, libc::SIGSTOP), 0);
        assert_eq!(libc::waitpid(pid, &mut status, libc::WUNTRACED), pid);
    }
    assert!(libc::WIFSTOPPED(status));
    let (x, screen) = x11rb::connect(Some(&d.name)).unwrap();
    for window in [x.setup().roots[screen].root, e.win.parse().unwrap()] {
        x.set_input_focus(InputFocus::PARENT, window, x11rb::CURRENT_TIME)
            .unwrap().check().unwrap();
    }
    e.typed("x");
    d.xdo(&["keydown", "y"]);
    // SAFETY: resume the same child. Keep y down through focus handling; Xvfb has repeat disabled.
    assert_eq!(unsafe { libc::kill(pid, libc::SIGCONT) }, 0);
    e.key("Escape").typed(":wq").key("Return");
    assert_eq!(e.exit(), 0, "{}", e.stderr());
    assert_eq!(read(file), "basexy\n");
}

#[test]
fn the_close_button_asks_about_changes() {
    let Some(d) = Display::start("close") else {
        return;
    };
    let dir = workdir("close");
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    let init = dir.join("config/edwin");
    std::fs::create_dir_all(&init).unwrap();
    std::fs::write(init.join("init.scm"), r#"
      (define-command (fixture-make-dirty)
        (goto-char (point-min))
        (end-of-line)
        (insert "two")
        (write-region (point-min) (point-max) "dirty-checkpoint"))
      (define (fixture-close-entered)
        (when (eq? this-command 'save-buffers-kill-terminal)
          (write-region #f #f "close-entered")))
      (add-hook! 'pre-command-hook fixture-close-entered)
      (global-set-key "<f7>" 'fixture-make-dirty)
      (define-command (fixture-checkpoint)
        (write-region #f #f "checkpoint"))
      (define-command (fixture-unexpected-q)
        (write-region #f #f "unexpected-q"))
      (global-set-key "<f8>" 'fixture-checkpoint)
      (define-key evil-normal-state-map "q" 'fixture-unexpected-q)
    "#).unwrap();
    let Some(mut e) = Edwin::open(&d, &dir, &["a.txt"], &[]) else {
        return;
    };
    e.close_button();
    assert_eq!(e.exit(), 0, "with no changes the window closes at once");
    let Some(mut e) = Edwin::open(&d, &dir, &["a.txt"], &[]) else {
        return;
    };
    let dirty = dir.join("dirty-checkpoint");
    e.key("F7");
    wait_for("the edited buffer to reach its checkpoint", || dirty.is_file());
    assert_eq!(read(&dirty), "onetwo\n");
    let entered = dir.join("close-entered");
    let request_close = || {
        let _ = std::fs::remove_file(&entered);
        e.close_button();
        wait_for("the close command to enter the editor", || entered.is_file());
    };
    request_close();
    // q cancels the save prompt, not a command in the editing buffer. A following
    // command proves the frame returned to editing after consuming the answer.
    e.key("q").key("F8");
    wait_for("the checkpoint after cancelling close", || dir.join("checkpoint").is_file());
    assert!(!dir.join("unexpected-q").exists(), "close did not ask about the changed file");
    assert_eq!(read(dir.join("a.txt")), "one\n");
    request_close();
    e.key("y");
    assert_eq!(e.exit(), 0);
    assert_eq!(read(dir.join("a.txt")), "onetwo\n");
}

/// edwinclient -c: a frame of edwind in a window of its own; what is typed in it reaches edwind's note. It is
/// opened as the scratch popup opens it (--title), and its WM_CLASS is edwin's, not the program's name (winit's
/// default is argv[0]'s).
#[test]
fn edwinclient_c_is_a_frame_of_edwind_in_a_window() {
    if !common::have_node() {
        skipped("client", "no node");
        return;
    }
    let Some(d) = Display::start("client") else {
        return;
    };
    let dir = workdir("client");
    let ready = dir.join("client-insert-ready");
    let init = format!(
        r#"(define-command (client-zoom-override)
             (goto-char (point-max))
             (insert "custom zoom key \n")
             (backward-char 1)
             (evil-insert-state)
             (write-region #f #f {ready:?}))
           (global-set-key "C-0" 'client-zoom-override)
           (global-set-key "<f10>" 'save-buffer)"#,
    );
    let up = common::EdwindUp::start_with_init(Some(&init));
    let c = common::client(&dir);
    let note = format!("{}/a.md", up.notes);
    let args = ["--title", "notes-scratch", "--socket", &up.socket, &note];
    let Some(mut e) = Edwin::open_program(&d, &dir, &c, "-c", &args, &[], "^notes-scratch$") else {
        return;
    };
    assert_eq!(d.prop(&e.win, "WM_CLASS"), WM_CLASS);
    e.key("ctrl+0");
    wait_for("the attached frame to enter Insert through its custom binding", || ready.is_file());
    e.typed("typed in the window").key("Escape").key("F10");
    wait_for("the saved shared note", || {
        std::fs::read_to_string(&note)
            .is_ok_and(|s| s == "# Shared page\ncustom zoom key typed in the window\n")
    });
    assert_eq!(
        d.prop(&e.win, "_NET_WM_NAME"),
        r#"_NET_WM_NAME(UTF8_STRING) = "notes-scratch""#
    );
    e.close_button();
    assert_eq!(e.exit(), 0, "{}", e.stderr());
    assert_eq!(
        up.finish(),
        r##"{"server":"# Shared page\ncustom zoom key typed in the window\n","disk":"# Shared page\ncustom zoom key typed in the window\n","opened":["a.md"]}"##
    );
}

/// A window on an edwind of another machine: the paste key hands the clipboard over, a copy by a key goes out, and one
/// by a timer does not.
#[cfg(target_os = "linux")]
#[test]
fn a_window_over_ssh_uses_the_clipboard_at_a_key_only() {
    if !common::have_node() || !has("xclip", "-version") {
        skipped("remote-clipboard", "needs node and xclip");
        return;
    }
    let Some(d) = Display::start("remote-clipboard") else {
        return;
    };
    let dir = workdir("remote-clipboard");
    let file = dir.join("local.txt");
    std::fs::write(&file, "\n").unwrap();
    std::fs::write(dir.join("copied"), "from elsewhere").unwrap();
    let xclip = || {
        let mut c = Command::new("xclip");
        c.args(["-selection", "clipboard"]).env("DISPLAY", &d.name).stderr(Stdio::null());
        c
    };
    let clipboard = || String::from_utf8(xclip().arg("-o").output().unwrap().stdout).unwrap();
    let from = std::fs::File::open(dir.join("copied")).unwrap();
    assert!(xclip().arg("-i").stdin(from).stdout(Stdio::null()).status().unwrap().success());
    let up = common::EdwindUp::start_with_init(Some(
        r#"(kill-new "at the start")
           (run-with-timer 0 #f (lambda () (kill-new "from a timer")))
           (global-set-key "<f10>" 'save-buffer)
           (define-command (odd-name) (switch-to-buffer (get-buffer-create (string #\a (integer->char 0) #\b))))
           (global-set-key "<f8>" 'odd-name)
           (define-command (copy-and-quit) (kill-new "copied last") (kill-emacs) (kill-new "after the end"))
           (global-set-key "<f9>" 'copy-and-quit)"#,
    ));
    let ssh = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-ssh");
    let (c, remote) = (common::client(&dir), format!("box:{}", up.socket));
    let args = ["--remote", &remote, "./local.txt"];
    let env = [("EDWIN_SSH", ssh.to_str().unwrap())];
    let Some(mut e) = Edwin::open_program(&d, &dir, &c, "-c", &args, &env, FRAME_TITLE) else {
        return;
    };
    assert_eq!(clipboard(), "from elsewhere");
    e.typed("i").key("ctrl+shift+v");
    // The text arrives from the program's reader: saved again until it is there.
    wait_for("the pasted text in the saved file", || {
        e.key("F10");
        read(&file) == "from elsewhere\n"
    });
    assert_eq!(clipboard(), "from elsewhere");
    e.key("Escape").typed("yy");
    wait_for("the copied line on the clipboard", || clipboard() == "from elsewhere\n");
    e.key("F8");
    // The window stays until its notice has been on the screen for two seconds.
    e.key("F9");
    wait_for("the last copy on the clipboard", || clipboard() == "copied last");
    let copied = Instant::now();
    assert_eq!(e.exit(), 0, "{}", e.stderr());
    assert!(copied.elapsed() >= Duration::from_millis(1700), "closed after {:?}", copied.elapsed());
}

/// A process of this test's, killed and reaped when dropped, unless reaped before (0).
#[cfg(target_os = "linux")]
struct Pid(i32);
#[cfg(target_os = "linux")]
impl Drop for Pid {
    fn drop(&mut self) {
        if self.0 > 0 {
            // SAFETY: a signal to, and a wait for, a process this test made its own.
            unsafe {
                libc::kill(self.0, libc::SIGKILL);
                libc::waitpid(self.0, std::ptr::null_mut(), 0);
            }
        }
    }
}

/// The fields of /proc/PID/stat after the command's name: [state, ppid, pgrp, session, tty_nr, ...], or none
/// when there is no such process.
#[cfg(target_os = "linux")]
fn proc_stat(pid: i32) -> Vec<String> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
    match s.rfind(") ") {
        Some(i) => s[i + 2..].split(' ').map(str::to_string).collect(),
        None => Vec::new(),
    }
}

/// The processes whose parent is this test's process and whose working directory is DIR.
#[cfg(target_os = "linux")]
fn children_in(dir: &Path) -> Vec<i32> {
    let (me, here) = (std::process::id().to_string(), dir.canonicalize().unwrap());
    std::fs::read_dir("/proc")
        .unwrap()
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<i32>().ok())
        .filter(|&pid| {
            proc_stat(pid).get(1) == Some(&me)
                && std::fs::read_link(format!("/proc/{pid}/cwd")).is_ok_and(|c| c == here)
        })
        .collect()
}

/// edwinclient -n -c returns before closing the window, with status 0, and the window stays: a frame of edwind in a
/// process of its own session (so with no controlling terminal), with /dev/null for its standard input and output,
/// its log for its standard error, and none of the caller's other descriptors, so reading the command's output to
/// its end, as `$(...)` does, is not held until the window closes. Nothing is left between the frame and the caller
/// (this test is a subreaper: the frame is its child once edwinclient has returned) and nothing is left over: the
/// frame saves a shared edit, exits 0 and is reaped. What can fail before it returns (no edwind answering, a display that does
/// not answer) is said with status 1, and no frame is left; what fails in the frame after (-f NAME that is no
/// command) is in its log.
#[cfg(target_os = "linux")]
#[test]
fn edwinclient_n_returns_at_once_and_the_window_stays() {
    use std::os::fd::RawFd;

    if !common::have_node() {
        skipped("no-wait", "no node");
        return;
    }
    let Some(d) = Display::start("no-wait") else {
        return;
    };
    let up = common::EdwindUp::start_with_init(Some(
        r#"(define-command (detached-frame-edit)
             (goto-char (point-max))
             (insert "typed without waiting\n")
             (save-buffer))
           (global-set-key "<f9>" 'detached-frame-edit)"#,
    ));
    let dir = workdir("no-wait");
    let c = common::client(&dir);
    let note = format!("{}/a.md", up.notes);
    // edwinclient with ARGS and an optional inherited descriptor. Observe both its exit and EOF on
    // its streams before interacting with any detached frame.
    let edwinclient = |args: &[&str], extra: Option<RawFd>, env: &[(&str, &str)]| {
        let mut cmd = Command::new(&c);
        cmd.args(args)
            .current_dir(&dir)
            .env("DISPLAY", &d.name)
            .env_remove("WAYLAND_DISPLAY")
            .env("HOME", &dir)
            .env("XDG_STATE_HOME", dir.join("state"))
            .env("XDG_CONFIG_HOME", dir.join("config"))
            .env_remove("EDWIN_SOCKET")
            .env_remove("XDG_RUNTIME_DIR")
            .env_remove("EDWIN_LOG")
            .env("EDWIN_TRACE", "1")
            .envs(env.iter().copied())
            .stdin(Stdio::null());
        if let Some(fd) = extra {
            // SAFETY: fcntl is async-signal-safe. Only this child gets FD: it is close-on-exec everywhere else, so
            // the other tests' children do not hold it.
            unsafe {
                std::os::unix::process::CommandExt::pre_exec(&mut cmd, move || {
                    libc::fcntl(fd, libc::F_SETFD, 0);
                    Ok(())
                });
            }
        }
        let (send, done) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let _ = send.send(cmd.output()); });
        done.recv_timeout(Duration::from_secs(20))
            .expect("edwinclient did not exit and close its output before the frame left")
            .unwrap()
    };
    // SAFETY: prctl on this process. The frame, orphaned when edwinclient returns, becomes this process's child.
    assert_eq!(
        unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) },
        0
    );

    // No edwind answers: said here, with status 1, and no frame is started.
    let missing = dir.join("missing.sock").display().to_string();
    let o = edwinclient(&["-n", "-c", "--socket", &missing, &note], None, &[]);
    let err = String::from_utf8_lossy(&o.stderr).to_string();
    assert_eq!(o.status.code(), Some(1), "{err}");
    assert!(
        err.contains(&format!("edwinclient: cannot attach to edwind at {missing}")),
        "{err}"
    );
    assert_eq!(children_in(&dir), Vec::<i32>::new(), "a frame was left");

    // A display that does not answer (a stale DISPLAY), with an edwind that does: said here, with status 1, as the
    // display is connected to before detaching, and no frame is started.
    let stale = ":65535";
    assert!(!Path::new("/tmp/.X11-unix/X65535").exists());
    let o = edwinclient(
        &["-n", "-c", "--socket", &up.socket, &note],
        None,
        &[("DISPLAY", stale)],
    );
    let err = String::from_utf8_lossy(&o.stderr).to_string();
    assert_eq!(o.status.code(), Some(1), "{err}");
    assert!(
        err.contains("edwinclient: cannot open a window: cannot reach the display"),
        "{err}"
    );
    assert_eq!(children_in(&dir), Vec::<i32>::new(), "a frame was left");

    // What fails only in the frame, once detached (a -f NAME that is no command, known once edwind's init has run),
    // is in its log: the caller saw 0, the frame ends with 1, and its standard error was appended to edwin.log.
    let log = dir.join("state/edwin/edwin.log");
    let o = edwinclient(
        &[
            "-n",
            "-c",
            "-f",
            "no-such-command-xyz",
            "--socket",
            &up.socket,
            &note,
        ],
        None,
        &[],
    );
    let err = String::from_utf8_lossy(&o.stderr).to_string();
    assert_eq!(o.status.code(), Some(0), "{err}");
    let frames = children_in(&dir);
    assert_eq!(frames.len(), 1, "the frame, the one child left: {frames:?}");
    let mut frame = Pid(frames[0]);
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut st = 0;
    // SAFETY: a wait for the frame, this test's child, without blocking.
    while unsafe { libc::waitpid(frame.0, &mut st, libc::WNOHANG) } != frame.0 {
        assert!(Instant::now() < deadline, "the frame did not leave");
        std::thread::sleep(Duration::from_millis(50));
    }
    frame.0 = 0;
    assert!(
        libc::WIFEXITED(st) && libc::WEXITSTATUS(st) == 1,
        "the frame's status: {st}"
    );
    let said = std::fs::read_to_string(&log).unwrap_or_default();
    if said.contains("cannot open a window") {
        skipped("no-wait", &format!("no window here: {said}"));
        return;
    }
    assert!(
        said.contains("edwinclient: no-such-command-xyz is not a command"),
        "the frame's log: {said}"
    );
    assert_eq!(
        std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&log).unwrap().permissions())
            & 0o777,
        0o600
    );
    // The next frame's first draw is its own.
    std::fs::remove_file(&log).unwrap();

    // A descriptor of the caller's that is not close-on-exec, as a caller's leaked pipe would be.
    let mut fds = [0; 2];
    // SAFETY: pipe2 into a two-element array.
    assert_eq!(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) }, 0);
    let args = [
        "-n",
        "-c",
        "--title",
        "no-wait",
        "--socket",
        &up.socket,
        &note,
    ];
    let o = edwinclient(&args, Some(fds[1]), &[]);
    // SAFETY: the write end, which the test has no more use for.
    unsafe { libc::close(fds[1]) };
    let err = String::from_utf8_lossy(&o.stderr).to_string();
    assert_eq!(o.status.code(), Some(0), "{err}");
    assert!(o.stdout.is_empty(), "{:?}", o.stdout);
    let frames = children_in(&dir);
    assert_eq!(frames.len(), 1, "the frame, the one child left: {frames:?}");
    let mut frame = Pid(frames[0]);
    let pid = frame.0;
    // Nothing holds the pipe's write end now: its read end is at its end at once.
    let mut p = libc::pollfd {
        fd: fds[0],
        events: libc::POLLIN,
        revents: 0,
    };
    let mut b = [0u8; 1];
    // SAFETY: poll of one descriptor, a read into a buffer of its size (only once poll says it will not block), and
    // the close of the test's own.
    let (n, got) = unsafe {
        let n = libc::poll(&mut p, 1, 0);
        let got = if n == 1 {
            libc::read(fds[0], b.as_mut_ptr().cast(), 1)
        } else {
            -1
        };
        libc::close(fds[0]);
        (n, got)
    };
    assert!(
        n == 1 && got == 0,
        "the frame holds the caller's descriptor (poll {n}, read {got})"
    );

    let deadline = Instant::now() + Duration::from_secs(20);
    let win = loop {
        let mut st = 0;
        // SAFETY: a wait for the frame, this test's child, without blocking.
        if unsafe { libc::waitpid(pid, &mut st, libc::WNOHANG) } == pid {
            frame.0 = 0;
            // The -f frame above had a window, so this one should have: why it ended is in its log.
            panic!(
                "the frame ended ({st}) before its window appeared: {}",
                std::fs::read_to_string(&log).unwrap_or_default()
            );
        }
        assert!(Instant::now() < deadline, "the window did not appear");
        if let Some(w) = d.xdo(&["search", "--name", "^no-wait$"]).lines().next() {
            break w.to_string();
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    while !std::fs::read_to_string(&log)
        .unwrap_or_default()
        .contains("startup first draw")
    {
        assert!(Instant::now() < deadline, "the frame did not draw");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(
        d.prop(&win, "_NET_WM_PID"),
        format!("_NET_WM_PID(CARDINAL) = {pid}"),
        "the window is the frame's"
    );
    assert_eq!(d.prop(&win, "WM_CLASS"), WM_CLASS);
    let stat = proc_stat(pid);
    assert_eq!(
        stat[1],
        std::process::id().to_string(),
        "nothing between the frame and its caller"
    );
    assert_eq!(stat[3], pid.to_string(), "the frame leads a session of its own");
    assert_eq!(stat[4], "0", "the frame has no controlling terminal");
    // Standard input and output are /dev/null, and standard error is its log.
    let log_at = log.canonicalize().unwrap();
    for (fd, at) in [(0, Path::new("/dev/null")), (1, Path::new("/dev/null")), (2, &log_at)] {
        assert_eq!(
            std::fs::read_link(format!("/proc/{pid}/fd/{fd}")).unwrap(),
            at,
            "descriptor {fd}"
        );
    }
    // The window stays, and is a frame of edwind.
    d.focus(&win);
    assert_eq!(d.xdo(&["search", "--name", "^no-wait$"]), win);
    d.xdo(&["key", "F9"]);
    wait_for("the detached frame to save its edit", || {
        std::fs::read_to_string(&note).is_ok_and(|s| s == "# Shared page\ntyped without waiting\n")
    });
    d.xdo(&["key", "Escape", "colon", "q", "Return"]);
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut st = 0;
    // SAFETY: as above.
    while unsafe { libc::waitpid(pid, &mut st, libc::WNOHANG) } != pid {
        assert!(Instant::now() < deadline, "the frame did not leave");
        std::thread::sleep(Duration::from_millis(50));
    }
    frame.0 = 0;
    assert!(
        libc::WIFEXITED(st) && libc::WEXITSTATUS(st) == 0,
        "the frame's status: {st}"
    );
    assert_eq!(children_in(&dir), Vec::<i32>::new(), "something was left");
    assert_eq!(
        up.finish(),
        r##"{"server":"# Shared page\ntyped without waiting\n","disk":"# Shared page\ntyped without waiting\n","opened":["a.md"]}"##
    );
}

/// The window's WM_CLASS is edwin's, and --title NAME (or --title=NAME) is its title for good, as compositor rules
/// match a scratch or calculator frame by the two; without it the title follows the frame. Wayland's app_id,
/// set from the same name, has no compositor to show it here.
#[test]
fn the_window_is_edwin_and_title_names_it_for_good() {
    let Some(d) = Display::start("identity") else {
        return;
    };
    let dir = workdir("identity");
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    let Some(mut e) = Edwin::open(&d, &dir, &["a.txt"], &[]) else {
        return;
    };
    assert_eq!(d.prop(&e.win, "WM_CLASS"), WM_CLASS);
    assert_eq!(
        d.prop(&e.win, "_NET_WM_NAME"),
        r#"_NET_WM_NAME(UTF8_STRING) = "a.txt - Edwin""#
    );
    e.close_button();
    assert_eq!(e.exit(), 0, "{}", e.stderr());
    let init = dir.join("config/edwin");
    std::fs::create_dir_all(&init).unwrap();
    std::fs::write(init.join("init.scm"), r#"
      (define-command (title-checkpoint)
        (goto-char (point-min))
        (end-of-line)
        (insert "two")
        (write-region (point-min) (point-max) "title-checkpoint"))
      (define-command (title-save-and-quit)
        (save-buffer)
        (kill-emacs))
      (global-set-key "<f8>" 'title-checkpoint)
      (global-set-key "<f10>" 'title-save-and-quit)
    "#).unwrap();
    let checkpoint = dir.join("title-checkpoint");
    let presents = dir.join("title-presents");
    let env = [("EDWIN_GUI_LATENCY_LOG", presents.to_str().unwrap())];
    for (i, flag) in [
        &["--title", "notes-scratch"][..],
        &["--title=notes-scratch"][..],
    ].into_iter().enumerate() {
        let args = [flag, &["a.txt"]].concat();
        let _ = std::fs::remove_file(&checkpoint);
        let _ = std::fs::remove_file(&presents);
        let Some(mut e) = Edwin::open_program(&d, &dir, BIN, "--gui", &args, &env, "^notes-scratch$")
        else {
            return;
        };
        assert_eq!(d.prop(&e.win, "WM_CLASS"), WM_CLASS, "{flag:?}");
        // The frame draws, which without --title names the window after the buffer, and the title stays.
        e.key("F8");
        wait_for("the editor checkpoint", || checkpoint.is_file());
        assert_eq!(read(&checkpoint), format!("one{}\n", "two".repeat(i + 1)), "{}", e.stderr());
        let presented = || std::fs::read_to_string(&presents).unwrap_or_default().lines().count();
        let before = presented();
        e.key("h");
        wait_for("a present after the title checkpoint", || presented() > before);
        for (prop, value) in [
            (
                "_NET_WM_NAME",
                r#"_NET_WM_NAME(UTF8_STRING) = "notes-scratch""#,
            ),
            ("WM_NAME", r#"WM_NAME(STRING) = "notes-scratch""#),
        ] {
            assert_eq!(d.prop(&e.win, prop), value, "{flag:?}");
        }
        e.key("F10");
        assert_eq!(e.exit(), 0, "{}", e.stderr());
    }
    assert_eq!(read(dir.join("a.txt")), "onetwotwo\n");
}

#[cfg(target_os = "linux")]
#[test]
fn x11_incremental_clipboard_accepts_the_limit_and_rejects_one_extra_byte() {
    if !has("xclip", "-version") {
        skipped("clipboard-incr", "needs xclip");
        return;
    }
    let Some(d) = Display::start("clipboard-incr") else { return };
    let dir = workdir("clipboard-incr");
    let path = dir.join("selection");
    const MAX_BYTES: usize = 4 * 1024 * 1024;
    let mut text = vec![b'a'; MAX_BYTES];
    for accepted in [true, false] {
        if !accepted { text.push(b'b'); }
        std::fs::write(&path, &text).unwrap();
        assert!(Command::new("xclip").args(["-i", "-selection", "clipboard"])
            .env("DISPLAY", &d.name).stdin(std::fs::File::open(&path).unwrap())
            .stdout(Stdio::null()).stderr(Stdio::null()).status().unwrap().success());
        let read = Command::new(BIN).arg("--edwin-read-clipboard")
            .env("DISPLAY", &d.name).env_remove("WAYLAND_DISPLAY")
            .current_dir(&dir).output().unwrap();
        assert_eq!(read.status.success(), accepted);
        if accepted { assert_eq!(read.stdout, text); }
        else { assert!(read.stdout.is_empty()); }
    }
}

/// Compare a 200x50 window full of source to an 80x24 window on the same X display.
/// Each input waits for its present before the next is sent; elapsed latency is reported,
/// but the comparison uses process CPU to exclude descheduling and compositor waits.
/// Run on request with `cargo test --release -- --ignored latency`.
#[cfg(target_os = "linux")]
#[test]
#[ignore]
fn keystroke_to_screen_latency_budget() {
    let Some(d) = Display::start("latency") else {
        return;
    };
    let measure = |geometry| {
        let dir = workdir(geometry);
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/display.ts");
        std::fs::copy(src, dir.join("big.js")).unwrap();
        let init = dir.join("config/edwin");
        std::fs::create_dir_all(&init).unwrap();
        std::fs::write(init.join("init.scm"), "(set! gui-cursor-duration 0)\n(set! gui-scroll-duration 0)\n").unwrap();
        let lat = dir.join("latency.log");
        let env = [("EDWIN_GUI_LATENCY_LOG", lat.to_str().unwrap())];
        let mut e = Edwin::open(&d, &dir, &[geometry, "big.js"], &env)?;
        let mut cpu = Vec::new();
        let mut wall = Vec::new();
        let pid = e.child.id() as libc::pid_t;
        for (i, key) in ["j", "k", "ctrl+d", "ctrl+u"].into_iter().cycle().take(72).enumerate() {
            let start = common::cpu_time(pid);
            e.key(key);
            let mut elapsed = 0;
            wait_for("a present for the key just sent", || {
                let text = std::fs::read_to_string(&lat).unwrap_or_default();
                let Some(line) = text.split_terminator('\n').nth(i) else { return false };
                if !text.ends_with('\n') { return false; }
                elapsed = line.parse().unwrap();
                true
            });
            let work = common::cpu_time(pid) - start;
            if i >= 8 {
                cpu.push(work);
                wall.push(elapsed);
            }
        }
        assert_eq!(read(&lat).lines().count(), 72, "one measured present per key");
        e.typed(":q!").key("Return");
        assert_eq!(e.exit(), 0);
        cpu.sort_unstable();
        wall.sort_unstable();
        let (p50, p99) = (32, 63);
        eprintln!("{geometry}: p50/p99 {:?}/{:?} CPU; {}/{} us elapsed",
            cpu[p50], cpu[p99], wall[p50], wall[p99]);
        Some((cpu[p50], cpu[p99]))
    };
    let Some((small50, small99)) = measure("--geometry=80x24") else { return };
    let (big50, big99) = measure("--geometry=200x50").expect("the large window can also present");
    // Cell count grows 5.2x; leave slack for the p99 while rejecting superlinear frame work.
    assert!(big50 <= small50 * 6 && big99 <= small99 * 8,
        "large window p50/p99 {big50:?}/{big99:?} CPU vs small window {small50:?}/{small99:?} CPU");
}
