//! edwin: Edwin's JavaScript core on embedded V8, in a terminal (DT1) or a window (DT2, `--gui`); under the name
//! edwinclient, a frame of an edwind, as emacsclient is of an Emacs daemon.
//!
//! The Rust side is the host's floor: the files, the terminal or the window, signals, edwind's socket, child
//! processes and the event loop. Everything Edwin is runs as JavaScript: native/js/prelude.ts, host-native.ts, term.ts and
//! main.ts, which loads the unchanged core from src. All of it is compiled into the binary, with the
//! shipped Scheme.
//!
//! The loop: poll the terminal (or pump the window's events), the signal pipe, the sockets and the children's
//! pipes; hand what arrived
//! to JS; run due timers; run microtasks; write or draw what JS drew; sleep until the next input or timer.

mod ai_http;
mod bridge;
#[cfg(feature = "gui")]
mod gui;
mod module_durability;
mod module_jobs;
mod module_manager;
mod module_payload;
#[cfg(test)]
mod module_tests;
mod modules;
mod natives;
#[cfg(target_os = "linux")]
mod open;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod proc;
mod program;
mod snapshot;
mod sources;
#[cfg(unix)]
mod syntax;
mod sys;
mod workers;

use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::time::Instant;

/// ICU's data, for V8's \p{...} classes and Unicode case folding (build.rs finds it).
#[repr(C, align(16))]
struct Aligned<T: ?Sized>(T);
static ICU_DATA: &Aligned<[u8]> =
    &Aligned(*include_bytes!(concat!(env!("OUT_DIR"), "/icudtl.dat")));
/// The startup snapshot build.rs made: the core loaded and booted with the shipped Scheme.
static SNAPSHOT: &Aligned<[u8]> =
    &Aligned(*include_bytes!(concat!(env!("OUT_DIR"), "/snapshot.bin")));
/// The same for a frame attached to edwind, as far as Ed.bootServed goes without a connection.
static SNAPSHOT_ATTACHED: &Aligned<[u8]> =
    &Aligned(*include_bytes!(concat!(env!("OUT_DIR"), "/snapshot-attached.bin")));

fn main() {
    #[cfg(target_os = "linux")]
    if std::env::args_os().nth(1).as_deref() == Some(OsStr::new(proc::compile_gate::MODE)) {
        std::process::exit(proc::compile_gate::run());
    }
    #[cfg(feature = "gui")]
    gui::run_clipboard_helper();

    // `edwin --daemon` (in the background) and `edwin --fg-daemon` start the user's edwind, as Emacs's do: through
    // edwin-daemon beside this program, which the package installs with edwind. `edwin --web` serves attached
    // Edwin to this user's browser on loopback, through edwin-web-local beside it.
    if let Some(a) = std::env::args_os()
        .nth(1)
        .filter(|a| !is_client() && (a == "--daemon" || a == "--fg-daemon" || a == "--web"))
    {
        eprintln!("edwin: {}", sys::run_daemon(a.to_str().unwrap()));
        std::process::exit(1);
    }
    // V8 runs on a thread whose stack holds the Scheme evaluator's depth cap (R4.34; edwind sizes it alike).
    let code = std::thread::Builder::new()
        .name("edwin".into())
        .stack_size(96 << 20)
        .spawn(run)
        .expect("start the V8 thread")
        .join()
        .unwrap_or(70);
    let code = if code == 256 || code == 257 { restart_image(code) } else { code };
    std::process::exit(code);
}

/// Restart standalone Edwin after restoring the old terminal and dropping the old V8 isolate.
fn restart_image(code: i32) -> i32 {
    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(e) => {
            eprintln!("edwin: cannot restart its Scheme image: {e}");
            return 70;
        }
    };
    let mut command = std::process::Command::new(exe);
    command.arg(if code == 257 { "--gui" } else { "--no-window" });
    #[cfg(unix)]
    let error = {
        use std::os::unix::process::CommandExt;
        command.exec()
    };
    #[cfg(windows)]
    let error = {
        const CHILD: &str = "EDWIN_IMAGE_RESTART_CHILD";
        // The first process holds the console's foreground command until the editor exits.
        // Children requesting another restart return to that same parent rather than nesting.
        if std::env::var_os(CHILD).is_some() {
            return code;
        }
        command.env(CHILD, "1");
        loop {
            match command.status() {
                Ok(status) if status.code() == Some(code) => {}
                Ok(status) => return status.code().unwrap_or(1),
                Err(e) => break e,
            }
        }
    };
    eprintln!("edwin: cannot restart its Scheme image: {error}");
    70
}

/// Whether the program runs as edwinclient: its name, as the package's link bin/edwinclient to edwin gives it.
fn is_client() -> bool {
    std::env::args_os()
        .next()
        .is_some_and(|a| Path::new(&a).file_name() == Some(sys::CLIENT_EXE.as_ref()))
}

fn name() -> &'static str {
    if is_client() {
        "edwinclient"
    } else {
        "edwin"
    }
}

/// The command line as far as this file acts on it before V8 starts. main.ts reads it again, files and all, and
/// is the one that reports what is wrong with it.
struct Args {
    /// A window (edwin -g, edwinclient -c; the last of those and the terminal's options wins), and its size in
    /// cells (--geometry=COLSxROWS).
    window: bool,
    size: (u32, u32),
    /// --title NAME: the window's title, kept whatever the frame shows (compositor rules match it).
    title: Option<String>,
    /// The edwind named by --socket (edwinclient) or --remote (also edwin on Windows).
    /// The address is in the form that sys::sock_open accepts.
    named: Option<OsString>,
    start: bool,
    /// edwinclient -n: where it stands on the line (its places among the arguments after the program's name), so
    /// the detached frame gets the line without it.
    no_wait: Vec<usize>,
    /// edwinclient -e: main.ts evaluates the forms in edwind before it needs the core.
    eval: bool,
    /// --help, --version or a usage error: main.ts answers, and no edwind, terminal or window is opened.
    answer: bool,
}

fn args(client: bool) -> Args {
    let mut o = Args {
        window: false,
        size: (100, 36),
        title: None,
        named: None,
        start: false,
        no_wait: Vec::new(),
        eval: false,
        answer: false,
    };
    let (mut named, mut funcall, mut stdin) = (0, false, false);
    let (mut diff, mut files, mut line) = (false, 0, false);
    let mut naming = |o: &mut Args, k: &str, v: &OsStr| {
        named += 1;
        if v.is_empty() || named > 1 {
            o.answer = true;
        } else if k == "--remote" {
            o.named = Some(remote_address(v));
        } else {
            o.named = Some(v.to_owned());
        }
    };
    // Each argument with its place on the line; an option's value is the next one, whatever it is.
    let mut it = std::env::args_os().skip(1).enumerate();
    let value = |it: &mut std::iter::Enumerate<std::iter::Skip<std::env::ArgsOs>>| {
        it.next().map(|(_, v)| v).unwrap_or_default()
    };
    while let Some((i, a)) = it.next() {
        let text = a.to_str().unwrap_or("");
        match text {
            "--" => {
                if diff {
                    files += it.count();
                }
                break;
            }
            "-h" | "--help" | "--version" => o.answer = true,
            "-R" | "--read-only" => {}
            "-" => stdin = true,
            "--diff" if !client => {
                o.answer |= diff;
                diff = true;
            }
            "-n" | "--no-wait" if client => o.no_wait.push(i),
            "-g" | "--gui" if !client => o.window = true,
            "-nw" | "--no-window" | "-t" if !client => o.window = false,
            "-c" | "--create-frame" if client => o.window = true,
            "-t" | "-nw" | "--tty" if client => o.window = false,
            "-a" | "--start-daemon" if client => o.start = true,
            k @ ("--socket" | "--remote") if client || (cfg!(windows) && k == "--remote") => {
                naming(&mut o, k, &value(&mut it));
            }
            "--title" => titled(&mut o, &value(&mut it)),
            "-f" | "--funcall" => funcalled(&mut o, &mut funcall, &value(&mut it)),
            // The rest are forms, evaluated with no frame, so with no frame for a -f before them either.
            "-e" | "--eval" if client => {
                o.window = false;
                o.eval = true;
                if it.next().is_none() || funcall {
                    o.answer = true;
                }
                break;
            }
            _ => {
                let bytes = a.as_encoded_bytes();
                let parts = sys::split_os_ascii(&a, "=", 1).and_then(|(key, value)| Some((key.to_str()?, value)));
                match parts {
                    Some((k @ ("--socket" | "--remote"), v))
                        if client || (cfg!(windows) && k == "--remote") =>
                    {
                        naming(&mut o, k, v);
                    }
                    Some(("--title", v)) => titled(&mut o, v),
                    Some(("--funcall", v)) => funcalled(&mut o, &mut funcall, v),
                    // As main.ts checks it.
                    Some(("--geometry", g)) => match g.to_str()
                        .and_then(|g| g.split_once('x'))
                        .and_then(|(c, r)| Some((cells(c)?, cells(r)?)))
                    {
                        Some(size) => o.size = size,
                        None => o.answer = true,
                    },
                    _ if bytes.starts_with(b"-") && bytes.len() > 1 => o.answer = true,
                    _ if is_line_arg(text) => line = true,
                    _ => files += 1,
                }
            }
        }
    }
    o.answer |= diff && (files != 2 || stdin || line);
    // -n leaves a window, which nothing but -c opens, and the frame outlives this command's standard input.
    o.answer |= !o.no_wait.is_empty() && (!o.window || stdin);
    o.window &= !o.answer;
    o
}

/// +, +LINE and +LINE:COL, as main.ts reads them. Other names starting with '+' are files.
fn is_line_arg(a: &str) -> bool {
    let Some(n) = a.strip_prefix('+') else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    match n.split_once(':') {
        Some((line, col)) => digits(line) && digits(col),
        None => n.is_empty() || digits(n),
    }
}

/// --title NAME, as main.ts checks it: a name that is not empty.
fn titled(o: &mut Args, v: &OsStr) {
    if v.is_empty() {
        o.answer = true;
    } else {
        o.title = Some(v.to_string_lossy().into_owned());
    }
}

/// -f NAME, as main.ts checks it: given once, and a command's name.
fn funcalled(o: &mut Args, seen: &mut bool, v: &OsStr) {
    o.answer |= *seen || !v.to_str().is_some_and(command_name);
    *seen = true;
}

/// A command's name, never a form: printable ASCII of the kinds a symbol is made of, with nothing that could open
/// a form, a string or a comment.
fn command_name(v: &str) -> bool {
    !v.is_empty()
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!$%&*+-./:=?@^_~".contains(&b))
}

/// A number of --geometry: digits only (no sign), within a u32.
fn cells(n: &str) -> Option<u32> {
    n.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| n.parse().ok())
        .flatten()
}

/// --remote HOST:SOCKET as the address sys::sock_open takes: ssh://HOST/SOCKET.
fn remote_address(r: &OsStr) -> OsString {
    let mut address = OsString::from(sys::SSH_PREFIX);
    if let Some((host, socket)) = sys::split_os_ascii(r, ":/", 1) {
        address.push(host);
        address.push(socket);
    } else {
        address.push(r);
    }
    address
}

/// How long edwinclient waits for an edwind (through ssh, for a remote one) to answer.
const ANSWER_MS: u32 = 30000;

/// edwinclient's edwind: the one --socket or --remote names, else the first of $EDWIN_SOCKET and the user's socket
/// that answers; a remote $EDWIN_SOCKET that does not answer ends the search. With -a, when none does, the user's
/// own is started first, as `emacsclient -a ''` starts an Emacs daemon. Nothing is drawn before this answers, and
/// the connection it opens is the frame's first.
fn attach(a: &Args) -> Result<(OsString, u32), String> {
    let open = |p: &OsStr| {
        sys::sock_open(p, Some(ANSWER_MS))
            .map(|id| (p.to_owned(), id))
            .map_err(|e| format!("cannot attach to edwind at {}: {e}", p.to_string_lossy()))
    };
    let named_failure = |p: &OsStr, reason: String| {
        if sys::ssh_spec(p).is_some() {
            format!("{reason}; check the socket path on the remote host")
        } else {
            format!("{reason}; check --socket or EDWIN_SOCKET")
        }
    };
    if let Some(p) = &a.named {
        return open(p).map_err(|e| named_failure(p, e));
    }
    let env = std::env::var_os("EDWIN_SOCKET").filter(|s| !s.is_empty());
    let mut tried: Vec<OsString> = Vec::new();
    for p in env.into_iter().chain(sys::user_socket()) {
        if tried.contains(&p) {
            continue;
        }
        match open(&p) {
            Ok(c) => return Ok(c),
            // A remote edwind in $EDWIN_SOCKET is the one asked for: why it did not answer (ssh's reason) is the
            // answer, rather than a frame of another edwind, or one -a starts here.
            Err(e) if sys::ssh_spec(&p).is_some() => return Err(named_failure(&p, e)),
            Err(_) => tried.push(p),
        }
    }
    if !a.start {
        return Err(sys::no_daemon(&tried));
    }
    sys::start_daemon(open)
}

#[cfg(feature = "gui")]
type Window = Option<gui::Gui>;
#[cfg(not(feature = "gui"))]
type Window = Option<()>;

/// Opens the window when one was asked for. Without one the program runs in the terminal, as asked by -nw:
/// when no display answers it says so and goes on there, if it has a terminal.
fn open_window(a: &Args) -> Result<Window, i32> {
    if !a.window {
        return Ok(None);
    }
    #[cfg(feature = "gui")]
    {
        let why = match sys::window::unavailable() {
            Some(why) => why,
            None => match gui::Gui::open(a.size, a.title.clone()) {
                Ok(g) => return Ok(Some(g)),
                Err(e) => e,
            },
        };
        fallback(&why)
    }
    #[cfg(not(feature = "gui"))]
    {
        fallback("this edwin was built without the window (the gui feature)")
    }
}

fn fallback(why: &str) -> Result<Window, i32> {
    let tty = sys::terminal_available();
    eprintln!(
        "{}: cannot open a window: {why}{}",
        name(),
        if tty { "; using the terminal" } else { "" }
    );
    if tty {
        Ok(None)
    } else {
        Err(1)
    }
}

/// The frame's log, the file prelude.ts's console appends to (keep the two alike): EDWIN_LOG, else edwin.log in
/// the state directory, its directory made (0700) when missing; opened to append, made 0600.
#[cfg(target_os = "linux")]
fn frame_log() -> Result<std::fs::File, String> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let env = |k: &str| {
        std::env::var_os(k)
            .filter(|v| !v.is_empty())
            .map(std::path::PathBuf::from)
    };
    let path = env("EDWIN_LOG").unwrap_or_else(|| {
        env("XDG_STATE_HOME")
            .unwrap_or_else(|| {
                env("HOME")
                    .unwrap_or_else(|| "/tmp".into())
                    .join(".local/state")
            })
            .join("edwin/edwin.log")
    });
    let made = match path.parent().filter(|d| !d.as_os_str().is_empty()) {
        Some(dir) => std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir),
        None => Ok(()),
    };
    made.and_then(|()| {
        std::fs::OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .open(&path)
    })
    .map_err(|e| format!("cannot open the frame's log {}: {e}", path.display()))
}

/// edwinclient -n: what can fail is tried here, while the caller still sees what is said and the status: the window's
/// display (connected to and closed again), an edwind that answers (started first with -a), and the frame's log.
/// Then the same command line without -n runs detached, as the frame, and this returns at once. The frame has its
/// own session, so no controlling terminal and none of the terminal's signals; its standard input and output are
/// /dev/null, and its standard error is appended to its log, so what it says once detached (no GPU adapter, a -f
/// NAME that is no command) is kept; and no other descriptor of the caller's reaches it, so a caller reading this
/// command's output to its end is not held until the frame closes.
#[cfg(target_os = "linux")]
fn detach(a: &Args) -> i32 {
    use std::os::unix::process::CommandExt;
    // Every descriptor the caller left open past 0-2 is marked close-on-exec, before anything is run: the frame,
    // and with -a edwin-daemon and its edwind, or a remote edwind's ssh, get none of them. (This program opened
    // none of its own yet, and what it opens from here is close-on-exec already.)
    // SAFETY: close_range on this process's own descriptors.
    if unsafe { libc::close_range(3, u32::MAX, libc::CLOSE_RANGE_CLOEXEC as i32) } < 0 {
        eprintln!(
            "edwinclient: cannot keep its descriptors from the frame: {}",
            std::io::Error::last_os_error()
        );
        return 1;
    }
    // A display that does not answer (a stale DISPLAY or WAYLAND_DISPLAY) is said here, with status 1. This process
    // opens no window after the probe, which winit's one event loop per process would refuse.
    #[cfg(feature = "gui")]
    let no_window = gui::probe();
    #[cfg(not(feature = "gui"))]
    let no_window = Some("this edwin was built without the window (the gui feature)".to_string());
    if let Some(why) = no_window {
        eprintln!("edwinclient: cannot open a window: {why}");
        return 1;
    }
    match attach(a) {
        // The frame opens its own connection; this one (and a remote edwind's ssh) is closed first.
        Ok((_, id)) => sys::sock_close(id),
        Err(why) => {
            eprintln!("edwinclient: {}", natives::printable(&why));
            return 1;
        }
    }
    let log = match frame_log() {
        Ok(f) => f,
        Err(why) => {
            eprintln!("edwinclient: {why}");
            return 1;
        }
    };
    let Ok(exe) = std::env::current_exe() else {
        eprintln!("edwinclient: cannot find its own program");
        return 1;
    };
    let mut cmd = std::process::Command::new(exe);
    // The name it was run by, which makes it edwinclient (current_exe is edwin, where the link leads).
    cmd.arg0(std::env::args_os().next().unwrap_or_default());
    // Every argument but -n, each in its place: an option's value that reads -n stays.
    cmd.args(
        std::env::args_os()
            .skip(1)
            .enumerate()
            .filter(|(i, _)| !a.no_wait.contains(i))
            .map(|(_, v)| v),
    );
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(log);
    // SAFETY: setsid is async-signal-safe, as between fork and exec it must be.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    // Not waited for: once this returns the frame is init's (or a subreaper's) to reap.
    match cmd.spawn() {
        Ok(_) => 0,
        Err(e) => {
            eprintln!("edwinclient: cannot start the frame: {e}");
            1
        }
    }
}

/// The program, and then the end of every interactive child it started, however it returns.
fn run() -> i32 {
    let code = run_program();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    proc::kill_all();
    code
}

/// Whether the user's own ~/.config/edwin/lisp has a library by the name of a shipped one: `require` prefers it, and the
/// snapshot already holds the shipped one, so such a start is a cold one. Some file systems ignore case.
fn replaces_shipped_scheme() -> bool {
    let set = |name| std::env::var_os(name).filter(|v| !v.is_empty()).map(std::path::PathBuf::from);
    let home = || set("HOME").or_else(|| if cfg!(windows) { set("USERPROFILE") } else { None });
    let Some(config) = set("XDG_CONFIG_HOME").or_else(|| Some(home()?.join(".config"))) else {
        return false;
    };
    let Ok(files) = std::fs::read_dir(config.join("edwin/lisp")) else {
        return false;
    };
    files.flatten().any(|file| {
        let name = std::path::PathBuf::from(file.file_name()).with_extension("scm");
        sources::SCM.iter().any(|(shipped, _)| name.as_os_str().eq_ignore_ascii_case(shipped))
    })
}

/// The core decides as it loads whether edwind's Scheme may run programs here (host-native.ts). The snapshot holds the
/// answer for an edwind on this machine, so a frame of a remote one starts cold. So does -e, which never loads the
/// core: restoring it took 15 times the work of the whole command.
fn snapshot_for(client: bool, eval: bool, edwind: Option<&OsStr>) -> Option<&'static Aligned<[u8]>> {
    match edwind {
        _ if eval => None,
        Some(address) if sys::ssh_spec(address).is_none() => Some(SNAPSHOT_ATTACHED),
        None if !client => Some(SNAPSHOT),
        _ => None,
    }
}

fn run_program() -> i32 {
    let client = is_client();
    let mut args = args(client);
    if client && !args.no_wait.is_empty() && !args.answer {
        #[cfg(target_os = "linux")]
        return detach(&args);
        #[cfg(not(target_os = "linux"))]
        {
            eprintln!("edwinclient: --no-wait is only supported on Linux");
            return 2;
        }
    }
    if cfg!(windows) && !client && args.named.is_none() {
        args.named = std::env::var_os("EDWIN_SOCKET").filter(|s| sys::ssh_spec(s).is_some());
    }
    let edwind = if !args.answer && (client || args.named.is_some()) {
        match attach(&args) {
            Ok(c) => Some(c),
            Err(why) => {
                let why = natives::printable(&why);
                #[cfg(windows)]
                {
                    // Attach is probed before opening the terminal; if this changes,
                    // restore the console before writing the final diagnostic.
                    let _ = sys::tty_close();
                    sys::write_stderr(&format!("{}: {why}\n", name()));
                }
                #[cfg(not(windows))]
                eprintln!("{}: {why}", name());
                return 1;
            }
        }
    } else {
        None
    };
    let snapshot = if std::env::var_os("EDWIN_NO_SNAPSHOT").is_some() || replaces_shipped_scheme() {
        None
    } else {
        snapshot_for(client, args.eval, edwind.as_ref().map(|(address, _)| address.as_os_str()))
    };
    natives::set_attachment(client, edwind);
    snapshot::init_v8(&ICU_DATA.0);
    natives::start_clock(Instant::now());
    let signals = sys::install_signals();
    let mut params = v8::CreateParams::default().external_references(&**natives::external_refs());
    if let Some(snapshot) = snapshot {
        params = params.snapshot_blob(&snapshot.0[..]);
    }
    let window = match open_window(&args) {
        Ok(w) => w,
        Err(code) => return code,
    };
    let isolate = &mut v8::Isolate::new(params);
    let _workers = workers::Runtime::start();
    let scope = &mut v8::HandleScope::new(isolate);
    let context = v8::Context::new(scope, Default::default());
    let scope = &mut v8::ContextScope::new(scope, context);
    let _programs = program::CancelOnExit;
    let _file_io = natives::FileIoRuntime;
    let _module_jobs = module_jobs::ModuleRuntime;
    let fresh: &[&str] = &[
        "native/prelude",
        "native/host-native",
        "native/term",
        "native/main",
    ];
    let names = if snapshot.is_some() {
        &fresh[3..]
    } else {
        natives::install(scope, context);
        fresh
    };
    for name in names {
        if !natives::run_source(scope, name) {
            let _ = sys::tty_close();
            return 70;
        }
        scope.perform_microtask_checkpoint();
        if let Some(code) = natives::exit_code() {
            let _ = sys::tty_close();
            return code;
        }
    }
    if let Err(why) = signals {
        eprintln!("{}: {why}", name());
    }
    #[cfg(feature = "gui")]
    if let Some(gui) = window {
        return gui_loop(scope, context, gui);
    }
    #[cfg(not(feature = "gui"))]
    let _ = window;
    let code = event_loop(scope, context);
    let _ = sys::tty_close();
    code
}

fn global_fn<'s>(
    scope: &mut v8::HandleScope<'s>,
    obj: v8::Local<v8::Object>,
    name: &str,
) -> v8::Local<'s, v8::Function> {
    let k = v8::String::new(scope, name).unwrap();
    v8::Local::<v8::Function>::try_from(obj.get(scope, k.into()).unwrap())
        .unwrap_or_else(|_| panic!("__native.{name} is not a function"))
}

fn event_loop(scope: &mut v8::HandleScope, context: v8::Local<v8::Context>) -> i32 {
    let g = context.global(scope);
    let k = v8::String::new(scope, "__native").unwrap();
    let nat = g.get(scope, k.into()).unwrap().to_object(scope).unwrap();
    let (tick, next, input) = (
        global_fn(scope, nat, "tick"),
        global_fn(scope, nat, "next"),
        global_fn(scope, nat, "input"),
    );
    let signal = global_fn(scope, nat, "signal");
    let sock = global_fn(scope, nat, "sock");
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let child = global_fn(scope, nat, "proc");
    let recv: v8::Local<v8::Value> = nat.into();
    let mut next_ms: f64 = 0.0;
    loop {
        sys::flush_out();
        if let Some(code) = natives::exit_code() {
            return code;
        }
        let next_wait = workers::limit_wait(natives::limit_file_io_wait(next_ms));
        let timeout = if next_wait < 0.0 {
            -1
        } else {
            next_wait.ceil().min(i32::MAX as f64) as i32
        };
        let ready = sys::wait(timeout);
        for sig in ready.signals {
            let scope = &mut v8::HandleScope::new(scope);
            let s = v8::String::new(scope, sig).unwrap();
            let tc = &mut v8::TryCatch::new(scope);
            signal.call(tc, recv, &[s.into()]);
            tc.perform_microtask_checkpoint();
        }
        if let Some(text) = ready.input {
            let scope = &mut v8::HandleScope::new(scope);
            let s = natives::os_string::to_js(scope, &text).unwrap();
            let tc = &mut v8::TryCatch::new(scope);
            input.call(tc, recv, &[s.into()]);
            tc.perform_microtask_checkpoint();
        }
        if ready.tty_gone {
            // The terminal hung up without a SIGHUP reaching us (a closed pty): the same path.
            let scope = &mut v8::HandleScope::new(scope);
            let s = v8::String::new(scope, "HUP").unwrap();
            signal.call(scope, recv, &[s.into()]);
        }
        for (id, line) in ready.socket_lines {
            let scope = &mut v8::HandleScope::new(scope);
            let a0 = v8::Integer::new(scope, id as i32).into();
            let a1 = match line {
                Some(l) => v8::String::new(scope, &l).unwrap().into(),
                None => v8::null(scope).into(),
            };
            let tc = &mut v8::TryCatch::new(scope);
            sock.call(tc, recv, &[a0, a1]);
            tc.perform_microtask_checkpoint();
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        for ev in ready.procs {
            let scope = &mut v8::HandleScope::new(scope);
            let a = natives::proc_event(scope, ev);
            let tc = &mut v8::TryCatch::new(scope);
            child.call(tc, recv, &a);
            tc.perform_microtask_checkpoint();
        }
        workers::pump(scope);
        natives::pump_file_io(scope);
        if natives::exit_code().is_some() {
            continue;
        }
        let scope = &mut v8::HandleScope::new(scope);
        let tc = &mut v8::TryCatch::new(scope);
        tick.call(tc, recv, &[]);
        tc.perform_microtask_checkpoint();
        next_ms = next
            .call(tc, recv, &[])
            .and_then(|v| v.number_value(tc))
            .unwrap_or(-1.0);
        if natives::idle_without_work() && next_ms < 0.0 && !workers::busy() && !natives::file_io_busy() {
            // No terminal, socket, timer or outstanding background work.
            return natives::exit_code().unwrap_or(0);
        }
    }
}

/// The window's loop: the terminal loop's steps, with the window's events pumped where the terminal is polled.
#[cfg(feature = "gui")]
fn gui_loop(
    scope: &mut v8::HandleScope,
    context: v8::Local<v8::Context>,
    mut gui: gui::Gui,
) -> i32 {
    let g = context.global(scope);
    let k = v8::String::new(scope, "__native").unwrap();
    let nat = g.get(scope, k.into()).unwrap().to_object(scope).unwrap();
    let (tick, next, signal, sock) = (
        global_fn(scope, nat, "tick"),
        global_fn(scope, nat, "next"),
        global_fn(scope, nat, "signal"),
        global_fn(scope, nat, "sock"),
    );
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let child = global_fn(scope, nat, "proc");
    let k = v8::String::new(scope, "gui").unwrap();
    let on_event = nat
        .get(scope, k.into())
        .and_then(|v| v8::Local::<v8::Function>::try_from(v).ok());
    let recv: v8::Local<v8::Value> = nat.into();
    let mut next_ms: f64 = 0.0;
    loop {
        gui.present();
        if let Some(code) = natives::exit_code() {
            return code;
        }
        if gui.closed() {
            // The system took the window away: as the terminal hanging up.
            let scope = &mut v8::HandleScope::new(scope);
            let s = v8::String::new(scope, "HUP").unwrap();
            signal.call(scope, recv, &[s.into()]);
            return natives::exit_code().unwrap_or(1);
        }
        let next_wait = workers::limit_wait(natives::limit_file_io_wait(next_ms));
        let timeout = (next_wait >= 0.0)
            .then(|| std::time::Duration::from_micros((next_wait * 1000.0) as u64));
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let timeout = match (timeout, proc::until_deadline()) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        gui.pump(timeout);
        let ready = sys::wait(0);
        for sig in ready.signals {
            let scope = &mut v8::HandleScope::new(scope);
            let s = v8::String::new(scope, sig).unwrap();
            let tc = &mut v8::TryCatch::new(scope);
            signal.call(tc, recv, &[s.into()]);
            tc.perform_microtask_checkpoint();
        }
        for (id, line) in ready.socket_lines {
            let scope = &mut v8::HandleScope::new(scope);
            let a0 = v8::Integer::new(scope, id as i32).into();
            let a1 = match line {
                Some(l) => v8::String::new(scope, &l).unwrap().into(),
                None => v8::null(scope).into(),
            };
            let tc = &mut v8::TryCatch::new(scope);
            sock.call(tc, recv, &[a0, a1]);
            tc.perform_microtask_checkpoint();
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        for ev in ready.procs {
            let scope = &mut v8::HandleScope::new(scope);
            let a = natives::proc_event(scope, ev);
            let tc = &mut v8::TryCatch::new(scope);
            child.call(tc, recv, &a);
            tc.perform_microtask_checkpoint();
        }
        if let Some(f) = on_event {
            for ev in gui.take_events() {
                let scope = &mut v8::HandleScope::new(scope);
                let s = v8::String::new(scope, &ev).unwrap();
                let tc = &mut v8::TryCatch::new(scope);
                f.call(tc, recv, &[s.into()]);
                tc.perform_microtask_checkpoint();
            }
        }
        workers::pump(scope);
        natives::pump_file_io(scope);
        if natives::exit_code().is_some() {
            continue;
        }
        let scope = &mut v8::HandleScope::new(scope);
        let tc = &mut v8::TryCatch::new(scope);
        tick.call(tc, recv, &[]);
        tc.perform_microtask_checkpoint();
        next_ms = next
            .call(tc, recv, &[])
            .and_then(|v| v.number_value(tc))
            .unwrap_or(-1.0);
    }
}

#[cfg(test)]
mod tests {
    /// Restoring the startup snapshot costs time and memory at every start, but loading the same sources after it
    /// costs far more: leaving 9 MiB of modules and Scheme out took 2.9 billion instructions and 138 MiB to the first
    /// draw, against 1.1 billion and 112 MiB with them in (docs/performance.md). So raise this when features need it;
    /// do not move sources out of the snapshot to stay under it.
    const SNAPSHOT_MAX: usize = 24 << 20;
    // At 20da585e Windows x64 used 12,609,121 bytes vs 12,446,507 on Linux
    // (terminal). Reserve more than that 162,614-byte gap for build variation.
    const WINDOWS_MARGIN: usize = 256 << 10;

    #[test]
    fn only_a_start_that_needs_the_core_restores_a_snapshot() {
        let [local, remote] = ["/run/edwin/edit.sock", "ssh://host/run/edit.sock"].map(|s| Some(std::ffi::OsStr::new(s)));
        let is = |got: Option<&super::Aligned<[u8]>>, want: &super::Aligned<[u8]>| got.is_some_and(|got| std::ptr::eq(got, want));
        assert!(is(super::snapshot_for(false, false, None), super::SNAPSHOT));
        assert!(is(super::snapshot_for(true, false, local), super::SNAPSHOT_ATTACHED));
        for (client, eval, edwind) in [(true, true, local), (true, false, remote), (true, false, None)] {
            assert!(super::snapshot_for(client, eval, edwind).is_none(), "{client} {eval} {edwind:?}");
        }
    }

    #[test]
    fn the_snapshot_stays_within_its_size() {
        let max = SNAPSHOT_MAX - if cfg!(target_os = "linux") { WINDOWS_MARGIN } else { 0 };
        for n in [super::SNAPSHOT.0.len(), super::SNAPSHOT_ATTACHED.0.len()] {
            assert!(n <= max, "a snapshot is {n} bytes, over this platform's budget of {max}");
        }
    }
}
