//! __n: what the JavaScript host gets from Rust. Files throw JS errors with the system's message; reading a
//! missing file gives null, as host.files.read promises.

use crate::modules::{module_load, module_path, module_suffix};
use crate::workers::{
    count as worker_count, create as worker_create, post as worker_post, terminate as worker_terminate,
};
use crate::{bridge, program, sources, sys};
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};

thread_local! {
    static EXIT: Cell<Option<i32>> = const { Cell::new(None) };
    static CLOCK: OnceCell<Instant> = const { OnceCell::new() };
    static FILE_IO: RefCell<Option<FileIo>> = const { RefCell::new(None) };
}

pub fn start_clock(t: Instant) {
    CLOCK.with(|c| {
        let _ = c.set(t);
    });
}
pub fn exit_code() -> Option<i32> {
    EXIT.with(|e| e.get())
}
/// Nothing left that could wake the loop: no terminal and no socket (timers are JS's to report).
pub fn idle_without_work() -> bool {
    !sys::tty_is_open() && sys::sock_count() == 0
}

fn throw(scope: &mut v8::HandleScope, msg: &str) {
    let m = v8::String::new(scope, msg).unwrap();
    let e = v8::Exception::error(scope, m);
    scope.throw_exception(e);
}
fn arg_str(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments, i: i32) -> String {
    args.get(i).to_rust_string_lossy(scope)
}
fn ret_str(scope: &mut v8::HandleScope, rv: &mut v8::ReturnValue, s: &str) {
    match v8::String::new(scope, s) {
        Some(v) => rv.set(v.into()),
        None => throw(scope, "string too long for V8"),
    }
}
/// The system's message without its error number ("Permission denied"). File errors say no path: the caller
/// names the file (the core's "Cannot write NAME: ...").
fn sys_msg(e: &std::io::Error) -> String {
    let m = e.to_string();
    m.split(" (os error").next().unwrap_or(&m).to_string()
}
fn io_msg(path: &str, e: &std::io::Error) -> String {
    format!("{path}: {}", sys_msg(e))
}

/// Compile and run one of the embedded sources; an exception is printed and reported as false.
pub fn run_source(scope: &mut v8::HandleScope, name: &str) -> bool {
    let Some(src) = sources::js(name) else {
        eprintln!("edwin: no embedded source {name}");
        return false;
    };
    let tc = &mut v8::TryCatch::new(scope);
    let code = v8::String::new(tc, src).unwrap();
    let file = if name.starts_with("native/") {
        format!("edwin/{}.ts", name.replacen("native/", "native/js/", 1))
    } else {
        format!("edwin/src/{name}.ts")
    };
    let origin_name = v8::String::new(tc, &file).unwrap();
    let origin = v8::ScriptOrigin::new(
        tc,
        origin_name.into(),
        0,
        0,
        false,
        0,
        None,
        false,
        false,
        false,
        None,
    );
    if v8::Script::compile(tc, code, Some(&origin))
        .and_then(|s| s.run(tc))
        .is_some()
    {
        return true;
    }
    let msg = match tc.exception() {
        Some(e) => {
            let stack = tc.stack_trace().map(|s| s.to_rust_string_lossy(tc));
            stack.unwrap_or_else(|| e.to_rust_string_lossy(tc))
        }
        None => "terminated".into(),
    };
    let _ = sys::tty_close();
    eprintln!("edwin: {file}: {msg}");
    false
}

fn load(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let name = arg_str(scope, &args, 0);
    if !run_source(scope, &name) {
        EXIT.with(|e| e.set(Some(70)));
        throw(scope, &format!("cannot load {name}"));
    }
}

fn print(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let s = arg_str(scope, &args, 0);
    let _ = std::io::stdout().write_all(s.as_bytes());
    let _ = std::io::stdout().flush();
}
fn eprint(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let s = arg_str(scope, &args, 0);
    #[cfg(windows)]
    sys::write_stderr(&s);
    #[cfg(not(windows))]
    let _ = std::io::stderr().write_all(s.as_bytes());
}
fn env(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let k = arg_str(scope, &args, 0);
    if let Ok(v) = std::env::var(&k) {
        ret_str(scope, &mut rv, &v);
    }
}
fn cwd(scope: &mut v8::HandleScope, _args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let d = std::env::var("PWD")
        .ok()
        .filter(|p| Path::new(p).is_absolute() && sys::same_dir(p))
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
        });
    ret_str(scope, &mut rv, &d.unwrap_or_else(|| "/".into()));
}
fn now(scope: &mut v8::HandleScope, _args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let ms = CLOCK.with(|c| {
        c.get()
            .map(|t| t.elapsed().as_secs_f64() * 1000.0)
            .unwrap_or(0.0)
    });
    rv.set(v8::Number::new(scope, ms).into());
}

fn read_file(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let p = arg_str(scope, &args, 0);
    match std::fs::metadata(&p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            rv.set(v8::null(scope).into());
            return;
        }
        Ok(m) if m.is_dir() => return throw(scope, "is a directory"),
        _ => {}
    }
    match std::fs::read(&p) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(s) => ret_str(scope, &mut rv, &s),
            Err(_) => throw(scope, "not UTF-8 text"),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => rv.set(v8::null(scope).into()),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

/// The byte limit is checked on the opened file and enforced even if its reported length is stale.
fn read_regular_text(file: std::fs::File, max_bytes: u64) -> std::io::Result<String> {
    use std::io::{Error, ErrorKind};

    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(Error::other("not a regular file"));
    }
    let too_large = || Error::other(format!("file exceeds {max_bytes} bytes"));
    let size = meta.len();
    if size > max_bytes {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(usize::try_from(size).map_err(Error::other)?)
        .map_err(Error::other)?;
    let mut reader = file.take(max_bytes);
    reader.read_to_end(&mut bytes)?;
    if reader.limit() == 0 {
        // Read at most one extra byte to distinguish an exact fit from an oversize file.
        match reader.into_inner().read_exact(&mut [0]) {
            Ok(()) => return Err(too_large()),
            Err(e) if e.kind() == ErrorKind::UnexpectedEof => {}
            Err(e) => return Err(e),
        }
    }
    String::from_utf8(bytes).map_err(|_| Error::other("not UTF-8 text"))
}

fn read_regular_file(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Ok(max) = v8::Local::<v8::Number>::try_from(args.get(1)) else {
        return throw(scope, "invalid file byte limit");
    };
    let max = max.value();
    if !(0.0..=9_007_199_254_740_991.0).contains(&max) || max.fract() != 0.0 {
        return throw(scope, "invalid file byte limit");
    }
    let p = arg_str(scope, &args, 0);
    let file = match sys::open_for_regular_read(&p) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            rv.set(v8::null(scope).into());
            return;
        }
        Err(e) => return throw(scope, &sys_msg(&e)),
    };
    match read_regular_text(file, max as u64) {
        Ok(text) => ret_str(scope, &mut rv, &text),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

const PREVIEW_BYTES: usize = 64 * 1024;

fn open_followed_regular(path: &Path) -> std::io::Result<std::fs::File> {
    // Avoid opening special names in the first place. The readers also validate their opened
    // handle: nonblocking open protects them against a FIFO substituted after the metadata call.
    let metadata = std::fs::metadata(path)?;
    if metadata.is_dir() {
        return Err(std::io::Error::other("is a directory"));
    }
    if !metadata.is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_DISK};
        if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK {
            return Err(std::io::Error::other("not a regular file"));
        }
    }
    Ok(file)
}

fn read_preview(path: &Path) -> Option<String> {
    read_preview_handle(open_followed_regular(path).ok()?)
}

fn read_preview_handle(file: std::fs::File) -> Option<String> {
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let limit = PREVIEW_BYTES as u64;
    let mut bytes = Vec::with_capacity(metadata.len().min(limit) as usize);
    file.take(limit).read_to_end(&mut bytes).ok()?;
    match String::from_utf8(bytes) {
        Ok(text) => Some(text),
        Err(error) => {
            let utf8 = error.utf8_error();
            let mut bytes = error.into_bytes();
            if bytes.len() != PREVIEW_BYTES || utf8.error_len().is_some() {
                return None;
            }
            // The excerpt can end midway through a character. Reject invalid UTF-8 elsewhere.
            bytes.truncate(utf8.valid_up_to());
            String::from_utf8(bytes).ok()
        }
    }
}

struct VisitText {
    text: String,
    bom: bool,
    crlf: bool,
}

fn read_visit(path: &Path) -> std::io::Result<Option<VisitText>> {
    let file = match open_followed_regular(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let text = read_regular_text(file, i32::MAX as u64)?;
    let mut bytes = text.into_bytes();
    let bom = bytes.starts_with(b"\xef\xbb\xbf");
    let start = if bom { 3 } else { 0 };
    let mut crlf = false;
    for (i, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            if i == 0 || bytes[i - 1] != b'\r' {
                crlf = false;
                break;
            }
            crlf = true;
        }
    }
    if crlf || bom {
        let mut end = 0;
        for i in start..bytes.len() {
            let byte = bytes[i];
            if !crlf || byte != b'\r' || bytes.get(i + 1) != Some(&b'\n') {
                bytes[end] = byte;
                end += 1;
            }
        }
        bytes.truncate(end);
    }
    // The input was valid UTF-8 and only entire characters (BOM and ASCII CR) were removed.
    let text = unsafe { String::from_utf8_unchecked(bytes) };
    Ok(Some(VisitText { text, bom, crlf }))
}

const PROJECT_LIMIT: usize = 5_000;
const INVENTORY_BATCH: usize = 128;
const CACHE_ENTRIES: usize = 4 * PROJECT_LIMIT;
const CACHE_TTL: Duration = Duration::from_secs(3);

struct Directory {
    modified: Option<std::time::SystemTime>,
    checked: Instant,
    entries: Vec<(String, bool)>,
}

#[derive(Default)]
struct Inventory {
    dirs: HashMap<PathBuf, Directory>,
    entries: usize,
}

impl Inventory {
    fn directory(&mut self, path: &Path, cancelled: &AtomicBool) -> Option<&[(String, bool)]> {
        let modified = std::fs::metadata(path).ok()?.modified().ok();
        if !self.dirs.get(path).is_some_and(|d| {
            modified.is_some() && d.modified == modified && d.checked.elapsed() < CACHE_TTL
        }) {
            let mut entries = Vec::new();
            for entry in std::fs::read_dir(path).ok()?.flatten() {
                if cancelled.load(Ordering::Relaxed) {
                    return None;
                }
                let raw = entry.file_name();
                let name = raw.to_string_lossy();
                if name.starts_with('.') {
                    continue;
                }
                if let Ok(kind) = entry.file_type() {
                    if kind.is_dir()
                        || kind.is_file()
                        || (kind.is_symlink() && !entry.path().is_dir())
                    {
                        entries.push((name.into_owned(), kind.is_dir()));
                    }
                }
            }
            entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            if let Some(old) = self.dirs.remove(path) {
                self.entries -= old.entries.len();
            }
            if self.dirs.len() >= 2 * PROJECT_LIMIT || self.entries + entries.len() > CACHE_ENTRIES {
                self.dirs.clear();
                self.entries = 0;
            }
            self.entries += entries.len();
            self.dirs.insert(path.to_owned(), Directory { modified, checked: Instant::now(), entries });
        }
        Some(&self.dirs.get(path)?.entries)
    }

    fn scan(
        &mut self,
        root: PathBuf,
        skip_build: bool,
        cancelled: &AtomicBool,
        mut publish: impl FnMut(Vec<String>, usize) -> bool,
    ) {
        let mut dirs = VecDeque::from([root]);
        let mut batch = Vec::new();
        let (mut count, mut visited) = (0, 0);
        while let Some(path) = dirs.pop_front() {
            if cancelled.load(Ordering::Relaxed) {
                return;
            }
            visited += 1;
            if let Some(entries) = self.directory(&path, cancelled) {
                // JS already has the absolute path to the root. Keep a slash between names;
                // the host normalizes the native separators on Windows.
                let parent = path.to_string_lossy();
                let sep = if parent.ends_with('/') || (cfg!(windows) && parent.ends_with('\\')) {
                    ""
                } else {
                    "/"
                };
                for (name, dir) in entries {
                    if cancelled.load(Ordering::Relaxed) {
                        return;
                    }
                    if *dir {
                        if visited + dirs.len() < PROJECT_LIMIT
                            && !(skip_build && matches!(name.as_str(), "node_modules" | "target" | "result" | "__pycache__" | "dist" | "build"))
                        {
                            dirs.push_back(path.join(name));
                        }
                        continue;
                    }
                    if batch.is_empty() {
                        batch.reserve_exact(INVENTORY_BATCH);
                    }
                    batch.push(format!("{parent}{sep}{name}"));
                    count += 1;
                    if batch.len() == INVENTORY_BATCH && !publish(std::mem::take(&mut batch), count) {
                        return;
                    }
                    if count == PROJECT_LIMIT {
                        break;
                    }
                }
            }
            if count == PROJECT_LIMIT {
                break;
            }
        }
        if !batch.is_empty() && !cancelled.load(Ordering::Relaxed) {
            publish(batch, count);
        }
    }
}

enum FileWork {
    Preview(PathBuf),
    Visit(PathBuf),
    Inventory(PathBuf, bool),
}

enum FileReply {
    Preview(Option<String>),
    Visit(Result<Option<VisitText>, String>),
    Names(Vec<String>, usize),
    InventoryDone,
}

struct FileRequest {
    id: u32,
    work: FileWork,
    cancelled: Arc<AtomicBool>,
}

type FileReplies = mpsc::Sender<(u32, FileReply)>;

fn file_worker(name: &str, reply: FileReplies) -> std::io::Result<mpsc::Sender<FileRequest>> {
    let (requests, work) = mpsc::channel::<FileRequest>();
    std::thread::Builder::new().name(name.into()).spawn(move || {
        let mut inventory = Inventory::default();
        while let Ok(FileRequest { id, work, cancelled }) = work.recv() {
            if cancelled.load(Ordering::Relaxed) {
                continue;
            }
            let send = |event| !cancelled.load(Ordering::Relaxed) && reply.send((id, event)).is_ok();
            match work {
                FileWork::Preview(path) => { send(FileReply::Preview(read_preview(&path))); }
                FileWork::Visit(path) => { send(FileReply::Visit(read_visit(&path).map_err(|e| sys_msg(&e)))); }
                FileWork::Inventory(path, skip_build) => {
                    inventory.scan(path, skip_build, &cancelled, |batch, count| send(FileReply::Names(batch, count)));
                    send(FileReply::InventoryDone);
                }
            }
        }
    })?;
    Ok(requests)
}

struct PendingFile {
    receive: v8::Global<v8::Function>,
    cancelled: Arc<AtomicBool>,
}

impl Drop for PendingFile {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}

struct FileIo {
    workers: [Option<mpsc::Sender<FileRequest>>; 3],
    reply: FileReplies,
    replies: mpsc::Receiver<(u32, FileReply)>,
    pending: HashMap<u32, PendingFile>,
    text: VecDeque<(u32, VisitText, usize)>,
    seq: u32,
}

impl FileIo {
    fn new() -> Self {
        let (reply, replies) = mpsc::channel();
        Self {
            workers: [None, None, None],
            reply,
            replies,
            pending: HashMap::new(),
            text: VecDeque::new(),
            seq: 0,
        }
    }

    fn queue(&mut self, work: FileWork, receive: v8::Global<v8::Function>) -> std::io::Result<u32> {
        // An inventory or slow volume must not starve the bounded preview lane.
        let (slot, name) = match &work {
            FileWork::Preview(_) => (0, "edwin-file-preview"),
            FileWork::Visit(_) => (1, "edwin-file-read"),
            FileWork::Inventory(..) => (2, "edwin-file-inventory"),
        };
        if self.workers[slot].is_none() {
            self.workers[slot] = Some(file_worker(name, self.reply.clone())?);
        }
        self.seq = self.seq.wrapping_add(1);
        while self.pending.contains_key(&self.seq) {
            self.seq = self.seq.wrapping_add(1);
        }
        let id = self.seq;
        let cancelled = Arc::new(AtomicBool::new(false));
        if self.workers[slot].as_ref().unwrap().send(FileRequest { id, work, cancelled: cancelled.clone() }).is_err() {
            self.workers[slot] = None;
            return Err(std::io::Error::other("file I/O worker stopped"));
        }
        self.pending.insert(id, PendingFile { receive, cancelled });
        Ok(id)
    }
}

/// Drop V8 callbacks before disposing the editor isolate, without joining a blocked filesystem call.
pub struct FileIoRuntime;

impl Drop for FileIoRuntime {
    fn drop(&mut self) {
        FILE_IO.with(|io| drop(io.borrow_mut().take()));
    }
}

fn queue_file(
    scope: &mut v8::HandleScope,
    receive: v8::Local<v8::Value>,
    mut rv: v8::ReturnValue,
    work: FileWork,
) {
    let Ok(receive) = v8::Local::<v8::Function>::try_from(receive) else {
        return throw(scope, "file I/O requires a callback");
    };
    let receive = v8::Global::new(scope, receive);
    match FILE_IO.with(|io| io.borrow_mut().get_or_insert_with(FileIo::new).queue(work, receive)) {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

fn preview_file(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let path = PathBuf::from(arg_str(scope, &args, 0));
    queue_file(scope, args.get(1), rv, FileWork::Preview(path));
}

fn visit_file(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let path = PathBuf::from(arg_str(scope, &args, 0));
    queue_file(scope, args.get(1), rv, FileWork::Visit(path));
}

fn inventory_files(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let path = PathBuf::from(arg_str(scope, &args, 0));
    let skip_build = args.get(1).boolean_value(scope);
    queue_file(scope, args.get(2), rv, FileWork::Inventory(path, skip_build));
}

fn cancel_file_io(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    if let Some(id) = args.get(0).uint32_value(scope) {
        FILE_IO.with(|io| {
            if let Some(io) = io.borrow_mut().as_mut() {
                io.pending.remove(&id);
                io.text.retain(|(text_id, ..)| *text_id != id);
            }
        });
    }
}

pub fn file_io_busy() -> bool {
    FILE_IO.with(|io| io.borrow().as_ref().is_some_and(|io| !io.pending.is_empty()))
}

pub fn limit_file_io_wait(ms: f64) -> f64 {
    const POLL_MS: f64 = 4.0;
    if !file_io_busy() {
        ms
    } else if ms < 0.0 {
        POLL_MS
    } else {
        ms.min(POLL_MS)
    }
}

pub fn pump_file_io(scope: &mut v8::HandleScope) {
    const CHUNK_BYTES: usize = 128 * 1024;
    let deadline = Instant::now() + Duration::from_millis(3);
    while Instant::now() < deadline {
        let scope = &mut v8::HandleScope::new(scope);
        let tc = &mut v8::TryCatch::new(scope);
        let next = FILE_IO.with(|io| {
            let mut io = io.borrow_mut();
            let io = io.as_mut()?;
            loop {
                if let Ok((id, reply)) = io.replies.try_recv() {
                    let Some(pending) = io.pending.get(&id) else { continue };
                    let receive = v8::Local::new(tc, &pending.receive);
                    let null = v8::null(tc).into();
                    let mut args = [null; 3];
                    match reply {
                        FileReply::Preview(text) => {
                            args[0] = text.as_deref().and_then(|text| v8::String::new(tc, text)).map_or(null, Into::into);
                            io.pending.remove(&id);
                        }
                        FileReply::Visit(Ok(Some(text))) => {
                            io.text.push_back((id, text, 0));
                            continue;
                        }
                        FileReply::Visit(Ok(None)) | FileReply::InventoryDone => { io.pending.remove(&id); }
                        FileReply::Visit(Err(error)) => {
                            args[2] = v8::String::new(tc, &error).unwrap().into();
                            io.pending.remove(&id);
                        }
                        FileReply::Names(batch, count) => {
                            let names = v8::Array::new(tc, batch.len() as i32);
                            for (i, name) in batch.iter().enumerate() {
                                let value = v8::String::new(tc, name).unwrap().into();
                                names.set_index(tc, i as u32, value);
                            }
                            args[0] = names.into();
                            args[1] = v8::Integer::new_from_unsigned(tc, count as u32).into();
                        }
                    }
                    return Some((receive, args));
                }
                let (id, text, cursor) = io.text.front_mut()?;
                let receive = v8::Local::new(tc, &io.pending.get(id)?.receive);
                let mut end = (*cursor + CHUNK_BYTES).min(text.text.len());
                while !text.text.is_char_boundary(end) {
                    end -= 1;
                }
                let chunk = v8::String::new(tc, &text.text[*cursor..end]).unwrap().into();
                *cursor = end;
                let (null, shape) = (v8::null(tc).into(), text.bom as i32 | ((text.crlf as i32) << 1));
                let flags = if end == text.text.len() {
                    io.pending.remove(id);
                    io.text.pop_front();
                    v8::Integer::new(tc, shape).into()
                } else {
                    null
                };
                return Some((receive, [chunk, flags, null]));
            }
        });
        let Some((receive, args)) = next else { break };
        let recv = v8::undefined(tc).into();
        receive.call(tc, recv, &args);
        tc.perform_microtask_checkpoint();
    }
}

#[cfg(test)]
mod file_io_tests {
    use super::*;

    #[test]
    fn preview_reads_a_bounded_utf8_prefix() {
        let path = std::env::temp_dir().join(format!("edwin-preview-text-{}", std::process::id()));
        let mut bytes = vec![b'x'; PREVIEW_BYTES - 1];
        bytes.extend_from_slice("€".as_bytes());
        bytes.push(0xff);
        std::fs::write(&path, &bytes).unwrap();
        let excerpt = read_preview(&path).unwrap();
        assert_eq!(excerpt.as_bytes(), &bytes[..PREVIEW_BYTES - 1]);
        std::fs::write(&path, b"text\xff").unwrap();
        assert_eq!(read_preview(&path), None);
        std::fs::write(&path, b"text\xe2").unwrap();
        assert_eq!(read_preview(&path), None);
        std::fs::write(&path, b"").unwrap();
        assert_eq!(read_preview(&path).as_deref(), Some(""));
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn preview_rejects_a_fifo_even_after_open() {
        use std::ffi::CString;
        use std::os::unix::{ffi::OsStrExt, fs::OpenOptionsExt};
        let path = std::env::temp_dir().join(format!("edwin-preview-fifo-{}", std::process::id()));
        let name = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert_eq!(read_preview(&path), None);
        let opened = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&path)
            .unwrap();
        assert_eq!(read_preview_handle(opened), None);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn offloaded_visit_preserves_file_shape_and_complete_utf8() {
        let path = std::env::temp_dir().join(format!("edwin-offloaded-visit-{}", std::process::id()));
        let (reply, completion) = mpsc::channel();
        let worker = file_worker("edwin-test-read", reply).unwrap();
        let read = || {
            worker.send(FileRequest {
                id: 1,
                work: FileWork::Visit(path.clone()),
                cancelled: Arc::new(AtomicBool::new(false)),
            }).unwrap();
            let (id, event) = completion.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(id, 1);
            let FileReply::Visit(result) = event else { panic!("expected a visit result") };
            result
        };
        let text = "text 😸\r\n".repeat(256 * 1024);
        std::fs::write(&path, format!("\u{feff}{text}")).unwrap();
        let visit = read().unwrap().unwrap();
        assert!(visit.bom && visit.crlf);
        assert_eq!(visit.text, text.replace("\r\n", "\n"));
        std::fs::write(&path, "\u{feff}mixed\r\nnewlines\nlast\r").unwrap();
        let visit = read().unwrap().unwrap();
        assert!(visit.bom && !visit.crlf);
        assert_eq!(visit.text, "mixed\r\nnewlines\nlast\r");
        std::fs::write(&path, b"\xff").unwrap();
        assert_eq!(read().err().as_deref(), Some("not UTF-8 text"));
        std::fs::remove_file(&path).unwrap();
        assert!(read().unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn inventory_reuses_unchanged_directories_and_refreshes_one_changed_directory() {
        use std::fs::{File, create_dir_all, remove_dir_all, write};
        use std::os::unix::fs::symlink;
        use std::time::SystemTime;

        let root = std::env::temp_dir().join(format!("edwin-incremental-inventory-{}", std::process::id()));
        let changed = root.join("a");
        let stable = root.join("b");
        create_dir_all(&changed).unwrap();
        create_dir_all(&stable).unwrap();
        write(changed.join("first.txt"), "").unwrap();
        write(stable.join("stable.txt"), "").unwrap();
        write(stable.join(".hide"), "").unwrap();
        symlink(&stable, root.join("same-directory")).unwrap();
        symlink(stable.join("stable.txt"), root.join("file-link")).unwrap();
        let mut inventory = Inventory::default();
        let cancelled = AtomicBool::new(false);
        let prefix = format!("{}/", root.display());
        let scan = |inventory: &mut Inventory| {
            let mut files = Vec::new();
            inventory.scan(root.clone(), false, &cancelled, |batch, count| {
                files.extend(batch.into_iter().map(|path| path.strip_prefix(prefix.as_str()).unwrap().to_owned()));
                assert_eq!(files.len(), count);
                true
            });
            files
        };
        assert_eq!(scan(&mut inventory), ["file-link", "a/first.txt", "b/stable.txt"]);
        let stable_checked = inventory.dirs[&stable].checked;
        write(changed.join("new.txt"), "").unwrap();
        // Force a different stamp even on mounts whose mtime resolution is coarse.
        File::open(&changed).unwrap().set_modified(SystemTime::UNIX_EPOCH).unwrap();
        assert_eq!(scan(&mut inventory), ["file-link", "a/first.txt", "a/new.txt", "b/stable.txt"]);
        assert_eq!(inventory.dirs[&stable].checked, stable_checked);
        remove_dir_all(root).unwrap();
    }
}

fn write_file(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let p = arg_str(scope, &args, 0);
    let t = arg_str(scope, &args, 1);
    if let Err(e) = sys::write_file(&p, t.as_bytes()) {
        throw(scope, &sys_msg(&e));
    }
}
fn append_file(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let p = arg_str(scope, &args, 0);
    let t = arg_str(scope, &args, 1);
    let r = sys::append_file(&p, t.as_bytes());
    if let Err(e) = r {
        throw(scope, &io_msg(&p, &e));
    }
}

// Lock a sidecar, not storage.json: an atomic replacement changes the data file's inode.
fn with_storage_lock(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let path = arg_str(scope, &args, 0);
    let Ok(update) = v8::Local::<v8::Function>::try_from(args.get(1)) else {
        return throw(scope, "storage update must be a function");
    };
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path);
    let lock = match lock.and_then(|file| file.lock().map(|()| file)) {
        Ok(lock) => lock,
        Err(e) => return throw(scope, &io_msg(&path, &e)),
    };
    let recv = v8::undefined(scope).into();
    update.call(scope, recv, &[]);
    drop(lock);
}
fn set(scope: &mut v8::HandleScope, o: v8::Local<v8::Object>, k: &str, v: v8::Local<v8::Value>) {
    let key = v8::String::new(scope, k).unwrap();
    o.set(scope, key.into(), v);
}
fn stat(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let p = arg_str(scope, &args, 0);
    match std::fs::metadata(&p) {
        Ok(m) => {
            let o = v8::Object::new(scope);
            let dir = v8::Boolean::new(scope, m.is_dir()).into();
            set(scope, o, "dir", dir);
            let size = v8::Number::new(scope, m.len() as f64).into();
            set(scope, o, "size", size);
            let mtime = v8::Number::new(scope, sys::mtime_ms(&m)).into();
            set(scope, o, "mtime", mtime);
            let mode = v8::Integer::new(scope, sys::mode(&m)).into();
            set(scope, o, "mode", mode);
            rv.set(o.into());
        }
        Err(_) => rv.set(v8::null(scope).into()),
    }
}
/// The file's true name: the absolute path with every symbolic link resolved. For a file that does not exist
/// yet, its directory's true name and its own name; null when the directory does not exist either.
fn realpath(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let p = std::path::PathBuf::from(arg_str(scope, &args, 0));
    let t = std::fs::canonicalize(&p).ok().or_else(|| {
        let (dir, name) = (p.parent()?, p.file_name()?);
        Some(std::fs::canonicalize(dir).ok()?.join(name))
    });
    match t.and_then(|t| t.to_str().map(|s| s.to_owned())) {
        Some(t) => {
            let v = v8::String::new(scope, &t).unwrap();
            rv.set(v.into());
        }
        None => rv.set(v8::null(scope).into()),
    }
}
fn read_dir(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let p = arg_str(scope, &args, 0);
    match std::fs::read_dir(&p) {
        Ok(rd) => {
            let arr = v8::Array::new(scope, 0);
            for (i, ent) in rd.flatten().enumerate() {
                let name = ent.file_name().to_string_lossy().into_owned();
                let dir = ent
                    .file_type()
                    .map(|t| t.is_dir() || (t.is_symlink() && ent.path().is_dir()))
                    .unwrap_or(false);
                let pair = v8::Array::new(scope, 2);
                let n = v8::String::new(scope, &name).unwrap().into();
                pair.set_index(scope, 0, n);
                let d = v8::Boolean::new(scope, dir).into();
                pair.set_index(scope, 1, d);
                arr.set_index(scope, i as u32, pair.into());
            }
            rv.set(arr.into());
        }
        Err(e) => throw(scope, &io_msg(&p, &e)),
    }
}
fn remove(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let p = arg_str(scope, &args, 0);
    if let Err(e) = sys::remove_file(&p) {
        if e.kind() != std::io::ErrorKind::NotFound {
            throw(scope, &io_msg(&p, &e));
        }
    }
}
/// Make a directory and the parents it lacks. On Unix the default mode is 0700, narrowed by the umask.
fn mkdirs(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let p = arg_str(scope, &args, 0);
    let mode = if args.length() > 1 {
        args.get(1).uint32_value(scope).unwrap_or(0o700)
    } else {
        0o700
    };
    if let Err(e) = sys::mkdirs(&p, mode) {
        throw(scope, &io_msg(&p, &e));
    }
}
/// One name as dired lists it, a final symbolic link not followed: its kind, size, time and permission bits,
/// and for a link its target as written and whether it leads to a directory. null when nothing is there.
fn lstat(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let p = arg_str(scope, &args, 0);
    let Ok(m) = std::fs::symlink_metadata(&p) else {
        rv.set(v8::null(scope).into());
        return;
    };
    let t = m.file_type();
    let kind = if t.is_dir() {
        "dir"
    } else if t.is_file() {
        "file"
    } else if t.is_symlink() {
        "link"
    } else {
        "other"
    };
    let o = v8::Object::new(scope);
    let v = v8::String::new(scope, kind).unwrap().into();
    set(scope, o, "kind", v);
    let v = v8::Number::new(scope, m.len() as f64).into();
    set(scope, o, "size", v);
    let v = v8::Number::new(scope, sys::mtime_ms(&m)).into();
    set(scope, o, "mtime", v);
    let v = v8::Integer::new(scope, sys::mode(&m)).into();
    set(scope, o, "mode", v);
    if t.is_symlink() {
        if let Ok(target) = std::fs::read_link(&p) {
            let v = v8::String::new(scope, &target.to_string_lossy())
                .unwrap()
                .into();
            set(scope, o, "target", v);
        }
        if std::fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false) {
            let v = v8::Boolean::new(scope, true).into();
            set(scope, o, "dir", v);
        }
    }
    rv.set(o.into());
}
/// Rename or move within a file system. A destination that exists is replaced, as rename(2) does: the
/// caller looks first.
fn rename(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let (src, dst) = (arg_str(scope, &args, 0), arg_str(scope, &args, 1));
    if let Err(e) = std::fs::rename(&src, &dst) {
        throw(scope, &io_msg(&src, &e));
    }
}
fn copy_tree(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let (src, dst) = (arg_str(scope, &args, 0), arg_str(scope, &args, 1));
    if let Err(e) = sys::copy_into(Path::new(&src), Path::new(&dst)) {
        throw(scope, &io_msg(&src, &e));
    }
}
/// Remove a directory: an empty one, or with a true second argument everything in it (links are removed,
/// never followed).
fn remove_dir(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let p = arg_str(scope, &args, 0);
    let r = if args.get(1).boolean_value(scope) {
        std::fs::remove_dir_all(&p)
    } else {
        std::fs::remove_dir(&p)
    };
    if let Err(e) = r {
        throw(scope, &io_msg(&p, &e));
    }
}
fn read_stdin(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let mut b = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut b);
    ret_str(scope, &mut rv, &String::from_utf8_lossy(&b));
}

fn tty_open(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    match sys::tty_open() {
        Ok(opened) => rv.set(v8::Boolean::new(scope, opened).into()),
        Err(e) => throw(scope, e),
    }
}
fn tty_close(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Err(e) = sys::tty_close() {
        throw(scope, e);
    }
}
fn tty_write(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let s = arg_str(scope, &args, 0);
    if let Err(e) = sys::tty_write(&s) {
        throw(scope, e);
    }
}
fn tty_flush(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Err(e) = sys::tty_flush() {
        throw(scope, e);
    }
}
fn tty_size(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let (c, r) = match sys::tty_size() {
        Ok(size) => size,
        Err(e) => return throw(scope, e),
    };
    let arr = v8::Array::new(scope, 2);
    let a = v8::Integer::new(scope, c as i32).into();
    arr.set_index(scope, 0, a);
    let b = v8::Integer::new(scope, r as i32).into();
    arr.set_index(scope, 1, b);
    rv.set(arr.into());
}
fn suspend(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Err(e) = sys::suspend() {
        throw(scope, e);
    }
}
fn exit(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let code = args.get(0).int32_value(scope).unwrap_or(0);
    sys::flush_out();
    EXIT.with(|e| e.set(Some(code & 255)));
}
fn sock_open(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let p = arg_str(scope, &args, 0);
    match sys::sock_open(&p, None) {
        Ok(id) => rv.set(v8::Integer::new(scope, id as i32).into()),
        Err(e) => throw(scope, &format!("{p}: {e}")),
    }
}
fn sock_send(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let line = arg_str(scope, &args, 1);
    rv.set(v8::Boolean::new(scope, sys::sock_send(id, &line)).into());
}
/// Why remote socket ID closed (ssh's last line), or null.
fn sock_error(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    match sys::sock_error(id) {
        Some(e) => rv.set(v8::String::new(scope, &e).unwrap().into()),
        None => rv.set_null(),
    }
}
fn sock_close(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    sys::sock_close(id);
}

/* ---------- main.rs finds edwind before taking the terminal ---------- */
thread_local! {
    static CLIENT: Cell<bool> = const { Cell::new(false) };
    static EDWIND: std::cell::RefCell<Option<(String, u32)>> = const { std::cell::RefCell::new(None) };
}
/// The executable name and the initial connection (none for standalone or for a usage answer).
pub fn set_attachment(client: bool, edwind: Option<(String, u32)>) {
    CLIENT.with(|c| c.set(client));
    EDWIND.with(|e| *e.borrow_mut() = edwind);
}
/// Whether the program runs as edwinclient.
fn client(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    rv.set(v8::Boolean::new(scope, CLIENT.with(|c| c.get())).into());
}
fn windows(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    rv.set(v8::Boolean::new(scope, cfg!(windows)).into());
}
/// [address, connection] of edwinclient's edwind, or null.
fn edwind(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    match EDWIND.with(|e| e.borrow().clone()) {
        Some((addr, id)) => {
            let a: v8::Local<v8::Value> = v8::String::new(scope, &addr).unwrap().into();
            let i: v8::Local<v8::Value> = v8::Integer::new_from_unsigned(scope, id).into();
            rv.set(v8::Array::new_with_elements(scope, &[a, i]).into());
        }
        None => rv.set_null(),
    }
}

/* ---------- the window (DT2): through the bridge, so this file needs no graphics library ---------- */
/// Grid, theme and launch font of the open window, or null when the program runs in a terminal.
fn gui_size(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let size = bridge::with(|b| b.open.then(|| {
        (b.cols, b.rows, b.grid, b.theme.clone(), b.font_px, b.font_override, b.max_font_px, b.primary_selection)
    }));
    match size {
        Some((cols, rows, grid, theme, font_px, font_override, max_font_px, primary_selection)) => {
            let o = v8::Object::new(scope);
            let c = v8::Integer::new_from_unsigned(scope, cols).into();
            set(scope, o, "cols", c);
            let r = v8::Integer::new_from_unsigned(scope, rows).into();
            set(scope, o, "rows", r);
            let revision = v8::Integer::new_from_unsigned(scope, grid).into();
            set(scope, o, "grid", revision);
            let px = v8::Number::new(scope, f64::from(font_px)).into();
            set(scope, o, "fontPx", px);
            let forced = v8::Boolean::new(scope, font_override).into();
            set(scope, o, "fontOverride", forced);
            let limit = v8::Number::new(scope, f64::from(max_font_px)).into();
            set(scope, o, "maxFontPx", limit);
            let primary = v8::Boolean::new(scope, primary_selection).into();
            set(scope, o, "primarySelection", primary);
            if let Some(t) = theme {
                let t = v8::String::new(scope, &t).unwrap().into();
                set(scope, o, "theme", t);
            }
            rv.set(o.into());
        }
        None => rv.set(v8::null(scope).into()),
    }
}
/// The model to draw, as JSON (the window draws the last one it was given after this turn of JS).
fn gui_draw(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let json = arg_str(scope, &args, 0);
    bridge::with(|b| b.model = Some(json));
}
/// Queues a window action for the end of this JS turn.
fn gui_action(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let name = arg_str(scope, &args, 0);
    let arg = if args.length() > 1 {
        arg_str(scope, &args, 1)
    } else {
        String::new()
    };
    bridge::with(|b| b.actions.push((name, arg)));
}
fn args(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let argv = v8::Array::new(scope, 0);
    for (i, a) in std::env::args().skip(1).enumerate() {
        let v = v8::String::new(scope, &a).unwrap();
        argv.set_index(scope, i as u32, v.into());
    }
    rv.set(argv.into());
}

/* ---------- standalone argv programs ---------- */
thread_local! {
    static SSH_INPUTS: std::cell::RefCell<(u32, std::collections::HashMap<u32, std::sync::Arc<program::Input>>)> = Default::default();
}

fn ssh_input_create(scope: &mut v8::HandleScope, _: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let id = SSH_INPUTS.with_borrow_mut(|(next, inputs)| {
        loop {
            *next = next.wrapping_add(1);
            if let std::collections::hash_map::Entry::Vacant(e) = inputs.entry(*next) {
                e.insert(Default::default());
                return *next;
            }
        }
    });
    rv.set(v8::Integer::new_from_unsigned(scope, id).into());
}

fn ssh_input_append(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    let Some(id) = args.get(0).uint32_value(scope) else { return };
    let Ok(text) = v8::Local::<v8::String>::try_from(args.get(1)) else {
        return throw(scope, "SSH upload requires a string chunk");
    };
    if text.length() > 65_536 {
        return throw(scope, "SSH upload chunk is too large");
    }
    let mut utf16 = vec![0; text.length()];
    text.write(scope, &mut utf16, 0, v8::WriteOptions::NO_NULL_TERMINATION);
    let Ok(piece) = String::from_utf16(&utf16) else {
        return throw(scope, "SSH upload contains an unpaired UTF-16 surrogate");
    };
    let ok = SSH_INPUTS.with_borrow_mut(|(_, inputs)| {
        let Some(target) = inputs.get_mut(&id).and_then(std::sync::Arc::get_mut) else { return false };
        target.push(piece.into_bytes());
        true
    });
    if !ok {
        throw(scope, "Invalid SSH upload handle");
    }
}

fn ssh_input_drop(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    if let Some(id) = args.get(0).uint32_value(scope) {
        SSH_INPUTS.with_borrow_mut(|(_, inputs)| inputs.remove(&id));
    }
}

fn program_start(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let name = arg_str(scope, &args, 0);
    let Ok(array) = v8::Local::<v8::Array>::try_from(args.get(1)) else {
        return throw(scope, "program arguments must be an array");
    };
    let mut argv = Vec::with_capacity(array.length() as usize);
    for i in 0..array.length() {
        let Some(value) = array.get_index(scope, i) else {
            return; // the array access already threw
        };
        if !value.is_string() {
            return throw(scope, "program arguments must be strings");
        }
        argv.push(value.to_rust_string_lossy(scope));
    }
    let ssh = if args.get(4).is_undefined() { None } else { args.get(4).uint32_value(scope) };
    let input = if args.get(2).is_null() {
        None
    } else if ssh.is_some() {
        let Some(id) = args.get(2).uint32_value(scope) else { return };
        let Some(bytes) = SSH_INPUTS.with_borrow(|(_, inputs)| inputs.get(&id).cloned()) else {
            return throw(scope, "Invalid SSH upload handle");
        };
        Some(bytes)
    } else {
        let mut input = program::Input::default();
        input.push(arg_str(scope, &args, 2).into_bytes());
        Some(std::sync::Arc::new(input))
    };
    let Some(ms) = args.get(3).number_value(scope) else {
        return;
    };
    if !ms.is_finite() || ms < 0.0 {
        return throw(scope, "program timeout must be a finite nonnegative number");
    }
    match program::start(name, argv, input, Duration::from_millis(ms.ceil() as u64), ssh) {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Err(err) => throw(scope, &sys_msg(&err)),
    }
}

fn set_text(scope: &mut v8::HandleScope, obj: v8::Local<v8::Object>, key: &str, text: &str) {
    let value = v8::String::new(scope, text).unwrap();
    set(scope, obj, key, value.into());
}

fn program_poll(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let Some(update) = program::poll(id) else {
        return rv.set(v8::null(scope).into());
    };
    let obj = v8::Object::new(scope);
    let bytes = v8::Integer::new_from_unsigned(scope, update.stdout.len() as u32);
    set(scope, obj, "stdoutBytes", bytes.into());
    match std::str::from_utf8(&update.stdout) {
        Ok(text) => set_text(scope, obj, "stdout", text),
        Err(_) => {
            set_text(scope, obj, "stdout", &String::from_utf8_lossy(&update.stdout));
            let invalid = v8::Boolean::new(scope, true).into();
            set(scope, obj, "stdoutInvalidUtf8", invalid);
        }
    }
    set_text(scope, obj, "stderr", &String::from_utf8_lossy(&update.stderr));
    if let Some(outcome) = update.status {
        use program::Status;
        let status = match outcome {
            Status::Exited(code) => {
                if let Some(code) = code {
                    let value = v8::Integer::new(scope, code).into();
                    set(scope, obj, "code", value);
                }
                "exited"
            }
            Status::Missing(err) => {
                set_text(scope, obj, "error", &sys_msg(&err));
                "missing"
            }
            Status::Timeout => "timeout",
            Status::Cancelled => "cancelled",
            Status::Error(err) => {
                set_text(scope, obj, "error", &sys_msg(&err));
                "error"
            }
        };
        set_text(scope, obj, "status", status);
        let truncated = v8::Boolean::new(scope, update.stdout_truncated).into();
        set(scope, obj, "stdoutTruncated", truncated);
    }
    rv.set(obj.into());
}

fn program_cancel(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(id) = args.get(0).uint32_value(scope) {
        program::cancel(id);
    }
}

/// Every native, by its name on __n. The startup snapshot refers to them by their place in this list, so the
/// binary that made it and the one that restores it must agree: both are built from this file. (A macro, as
/// V8 wants each callback as its own zero-sized function item, not a function pointer.)
macro_rules! natives {
    ($m:ident) => {
        $m!(
            "load" load, "args" args, "print" print, "eprint" eprint, "env" env, "cwd" cwd, "now" now,
            "readFile" read_file, "writeFile" write_file, "appendFile" append_file, "stat" stat, "realpath" realpath, "readDir" read_dir,
            "previewFile" preview_file, "visitFile" visit_file, "inventoryFiles" inventory_files, "cancelFileIo" cancel_file_io,
            "remove" remove, "mkdirs" mkdirs, "lstat" lstat, "rename" rename, "copyTree" copy_tree, "removeDir" remove_dir, "readStdin" read_stdin, "ttyOpen" tty_open, "ttyClose" tty_close,
            "ttyWrite" tty_write, "ttyFlush" tty_flush, "ttySize" tty_size, "suspend" suspend, "exit" exit,
            "sockOpen" sock_open, "sockSend" sock_send, "sockClose" sock_close, "sockError" sock_error, "guiSize" gui_size,
            "guiDraw" gui_draw, "guiAction" gui_action, "client" client, "edwind" edwind,
            "windows" windows, "workerCount" worker_count, "workerCreate" worker_create,
            "workerPost" worker_post, "workerTerminate" worker_terminate,
            "moduleSuffix" module_suffix, "modulePath" module_path, "moduleLoad" module_load,
            "programStart" program_start, "programPoll" program_poll, "programCancel" program_cancel,
            "withStorageLock" with_storage_lock,
            "sshInputCreate" ssh_input_create, "sshInputAppend" ssh_input_append, "sshInputDrop" ssh_input_drop,
            "readRegularFile" read_regular_file
        )
    };
}

/// The natives as V8's external references (for making and restoring the snapshot).
pub fn external_refs() -> &'static v8::ExternalReferences {
    static REFS: std::sync::OnceLock<v8::ExternalReferences> = std::sync::OnceLock::new();
    REFS.get_or_init(|| {
        use v8::MapFnTo;
        macro_rules! refs {
            ($($name:literal $f:ident),*) => { vec![$(v8::ExternalReference { function: $f.map_fn_to() }),*] };
        }
        v8::ExternalReferences::new(&natives!(refs))
    })
}

/// Put __n (the natives) and __scm (the shipped Scheme) on the global object.
pub fn install(scope: &mut v8::HandleScope, context: v8::Local<v8::Context>) {
    let n = v8::Object::new(scope);
    macro_rules! put {
        ($($name:literal $f:ident),*) => {$(
            let func = v8::Function::new(scope, $f).unwrap();
            set(scope, n, $name, func.into());
        )*};
    }
    natives!(put);
    let scm = v8::Object::new(scope);
    for (name, text) in sources::SCM {
        let v = v8::String::new(scope, text).unwrap();
        set(scope, scm, name, v.into());
    }
    let g = context.global(scope);
    set(scope, g, "__n", n.into());
    set(scope, g, "__scm", scm.into());
}
