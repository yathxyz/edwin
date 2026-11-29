//! __n: what the JavaScript host gets from Rust. Files throw JS errors with the system's message; reading a
//! missing file gives null, as host.files.read promises.

#[path = "os_string.rs"]
pub mod os_string;

use crate::module_jobs::{
    cancel as module_manage_cancel, installed_dir as module_installed_dir, poll as module_manage_poll,
    start as module_manage_start,
};
use crate::modules::{module_load, module_path, module_suffix};
use crate::workers::{
    count as worker_count, create as worker_create, post as worker_post, terminate as worker_terminate,
};
use crate::{bridge, program, sources, sys};
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::ffi::{OsStr, OsString};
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

pub(crate) fn throw(scope: &mut v8::HandleScope, msg: &str) {
    let m = v8::String::new(scope, msg).unwrap();
    let e = v8::Exception::error(scope, m);
    scope.throw_exception(e);
}
pub(crate) fn arg_str(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments, i: i32) -> String {
    args.get(i).to_rust_string_lossy(scope)
}
fn arg_os(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments, i: i32) -> Option<OsString> {
    let text = args.get(i).to_string(scope)?;
    let result = os_string::from_js(scope, text);
    if result.is_none() {
        throw(scope, "path or argument contains an unpaired UTF-16 surrogate outside the surrogateescape range");
    }
    result
}
pub(crate) fn ret_os(scope: &mut v8::HandleScope, rv: &mut v8::ReturnValue, value: &OsStr) {
    match os_string::to_js(scope, value) {
        Some(text) => rv.set(text.into()),
        None => throw(scope, "string too long for V8"),
    }
}
fn byte_array<'s>(scope: &mut v8::HandleScope<'s>, bytes: Vec<u8>) -> Option<v8::Local<'s, v8::Uint8Array>> {
    let len = bytes.len();
    if len > v8::Uint8Array::MAX_LENGTH {
        return None;
    }
    let buffer = if bytes.is_empty() {
        v8::ArrayBuffer::empty(scope)
    } else {
        let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
        v8::ArrayBuffer::with_backing_store(scope, &store)
    };
    v8::Uint8Array::new(scope, buffer, 0, len)
}
fn ret_bytes(scope: &mut v8::HandleScope, rv: &mut v8::ReturnValue, bytes: Vec<u8>) {
    match byte_array(scope, bytes) {
        Some(bytes) => rv.set(bytes.into()),
        None => throw(scope, "byte array too long for V8"),
    }
}
fn with_array_bytes<'s, R>(
    scope: &mut v8::HandleScope<'s>,
    array: v8::Local<'s, v8::Uint8Array>,
    read: impl FnOnce(&mut v8::HandleScope<'s>, &[u8]) -> R,
) -> Option<R> {
    let len = array.byte_length();
    if len == 0 {
        return Some(read(scope, &[]));
    }
    let store = array.buffer(scope).unwrap().get_backing_store();
    if store.is_shared() {
        if len > i32::MAX as usize {
            throw(scope, "shared byte array is too large for V8");
            return None;
        }
        let mut bytes = vec![0; len];
        // CopyContents reads shared backing memory without creating an aliased Rust slice.
        array.copy_contents(&mut bytes);
        return Some(read(scope, &bytes));
    }
    // SAFETY: the view lies within its retained backing store; it is not shared with another isolate
    // and none of the callbacks below can reenter JS, resize, detach or write the buffer.
    let bytes = unsafe {
        std::slice::from_raw_parts(store.data().unwrap().as_ptr().cast::<u8>().add(array.byte_offset()), len)
    };
    Some(read(scope, bytes))
}
pub(crate) fn ret_str(scope: &mut v8::HandleScope, rv: &mut v8::ReturnValue, s: &str) {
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
fn io_msg(path: &OsStr, e: &std::io::Error) -> String {
    format!("{}: {}", path.to_string_lossy(), sys_msg(e))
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
    let Some(k) = arg_os(scope, &args, 0) else { return };
    if let Some(v) = std::env::var_os(k) {
        ret_os(scope, &mut rv, &v);
    }
}
fn cwd(scope: &mut v8::HandleScope, _args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let path = std::env::var_os("PWD")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && sys::same_dir(p))
        .or_else(|| std::env::current_dir().ok());
    ret_os(scope, &mut rv, path.as_deref().unwrap_or_else(|| Path::new("/")).as_os_str());
}
fn now(scope: &mut v8::HandleScope, _args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let ms = CLOCK.with(|c| {
        c.get()
            .map(|t| t.elapsed().as_secs_f64() * 1000.0)
            .unwrap_or(0.0)
    });
    rv.set(v8::Number::new(scope, ms).into());
}

const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

fn check_read_cancelled(cancelled: &AtomicBool) -> std::io::Result<()> {
    if cancelled.load(Ordering::Relaxed) {
        // Read::read_to_end retries Interrupted, so use a terminal error.
        return Err(std::io::ErrorKind::ConnectionAborted.into());
    }
    Ok(())
}

fn open_file_for_read(path: &Path) -> std::io::Result<std::fs::File> {
    open_file_for_read_checked(path, None)
}

fn open_file_for_read_checked(path: &Path, cancelled: Option<&AtomicBool>) -> std::io::Result<std::fs::File> {
    if let Some(flag) = cancelled {
        check_read_cancelled(flag)?;
    }
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Err(std::io::Error::other(if meta.is_dir() { "is a directory" } else { "not a regular file" }));
    }
    if let Some(flag) = cancelled {
        check_read_cancelled(flag)?;
    }
    sys::open_for_read(path, true)
}

fn read_file(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    match open_file_for_read(Path::new(&path)).and_then(|file| read_regular_bytes(&file, MAX_FILE_BYTES)) {
        Ok(bytes) => ret_str(scope, &mut rv, &String::from_utf8_lossy(&bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => rv.set_null(),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

fn read_file_bytes(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let revision_requested = args.get(1).is_true();
    let result = open_file_for_read(Path::new(&path)).and_then(|file| {
        let bytes = read_regular_bytes(&file, MAX_FILE_BYTES)?;
        let revision = revision_requested.then(|| sys::file_revision(&file)).transpose()?;
        Ok((bytes, revision))
    });
    match result {
        Ok((bytes, None)) => ret_bytes(scope, &mut rv, bytes),
        Ok((bytes, Some(revision))) => {
            let Some(bytes) = byte_array(scope, bytes) else { return throw(scope, "byte array too long for V8") };
            let revision = v8::String::new(scope, &revision).unwrap();
            rv.set(v8::Array::new_with_elements(scope, &[bytes.into(), revision.into()]).into());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => rv.set_null(),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

fn encode_utf8(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(text) = args.get(0).to_string(scope) else { return };
    let bytes = os_string::js_utf8(scope, text, true);
    ret_bytes(scope, &mut rv, bytes);
}

pub(crate) fn decode_utf8<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: v8::FunctionCallbackArguments<'s>,
    mut rv: v8::ReturnValue,
) {
    let Ok(bytes) = args.get(0).try_cast::<v8::Uint8Array>() else {
        return throw(scope, "decodeUtf8 requires a Uint8Array");
    };
    let _ = with_array_bytes(scope, bytes, |scope, bytes| match std::str::from_utf8(bytes) {
        Ok(text) => ret_str(scope, &mut rv, text),
        Err(_) => rv.set_null(),
    });
}

/// The byte limit is checked on the opened file and enforced even if its reported length is stale.
pub(crate) fn read_regular_bytes(file: &std::fs::File, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    read_regular_with(file, max_bytes, file)
}

fn read_regular_with(file: &std::fs::File, max_bytes: u64, reader: impl Read) -> std::io::Result<Vec<u8>> {
    use std::io::{Error, ErrorKind};

    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(Error::other("not a regular file"));
    }
    let too_large = || Error::new(ErrorKind::FileTooLarge, format!("file exceeds {max_bytes} bytes"));
    let size = meta.len();
    if size > max_bytes {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(usize::try_from(size).map_err(Error::other)?)
        .map_err(Error::other)?;
    let mut reader = reader.take(max_bytes);
    reader.read_to_end(&mut bytes)?;
    if reader.limit() == 0 {
        // Read at most one extra byte to distinguish an exact fit from an oversize file.
        match reader.into_inner().read_exact(&mut [0]) {
            Ok(()) => return Err(too_large()),
            Err(e) if e.kind() == ErrorKind::UnexpectedEof => {}
            Err(e) => return Err(e),
        }
    }
    Ok(bytes)
}

fn read_regular_file_bytes(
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
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let file = match sys::open_for_read(Path::new(&path), false) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            rv.set(v8::null(scope).into());
            return;
        }
        Err(e) => return throw(scope, &sys_msg(&e)),
    };
    match read_regular_bytes(&file, max as u64) {
        Ok(bytes) => ret_bytes(scope, &mut rv, bytes),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

const PREVIEW_BYTES: usize = 64 * 1024;

fn read_preview(path: &Path) -> Option<Vec<u8>> {
    read_preview_handle(open_file_for_read(path).ok()?)
}

fn read_preview_handle(file: std::fs::File) -> Option<Vec<u8>> {
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    let limit = PREVIEW_BYTES as u64;
    let mut bytes = Vec::with_capacity(metadata.len().min(limit) as usize);
    file.take(limit).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

struct VisitSnapshot {
    bytes: Vec<u8>,
    revision: String,
}

struct VisitReader<'a, R> {
    reader: R,
    cancelled: &'a AtomicBool,
}

impl<R: Read> Read for VisitReader<'_, R> {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        check_read_cancelled(self.cancelled)?;
        let len = bytes.len().min(64 * 1024);
        self.reader.read(&mut bytes[..len])
    }
}

fn read_visit(path: &Path, cancelled: &AtomicBool) -> std::io::Result<Option<VisitSnapshot>> {
    let file = match open_file_for_read_checked(path, Some(cancelled)) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    check_read_cancelled(cancelled)?;
    let revision = sys::file_revision(&file)?;
    check_read_cancelled(cancelled)?;
    let bytes = read_regular_with(&file, MAX_FILE_BYTES, VisitReader { reader: &file, cancelled })?;
    check_read_cancelled(cancelled)?;
    if sys::file_revision(&file)? != revision {
        return Err(std::io::Error::other("file changed while reading"));
    }
    Ok(Some(VisitSnapshot { bytes, revision }))
}

const PROJECT_LIMIT: usize = 5_000;
const INVENTORY_BATCH: usize = 128;
const CACHE_ENTRIES: usize = 4 * PROJECT_LIMIT;
const CACHE_TTL: Duration = Duration::from_secs(3);

struct Directory {
    modified: Option<std::time::SystemTime>,
    checked: Instant,
    entries: Vec<(OsString, bool)>,
}

#[derive(Default)]
struct Inventory {
    dirs: HashMap<PathBuf, Directory>,
    entries: usize,
}

impl Inventory {
    fn directory(&mut self, path: &Path, cancelled: &AtomicBool) -> Option<&[(OsString, bool)]> {
        let modified = std::fs::metadata(path).ok()?.modified().ok();
        if !self.dirs.get(path).is_some_and(|d| {
            modified.is_some() && d.modified == modified && d.checked.elapsed() < CACHE_TTL
        }) {
            let mut entries = Vec::new();
            for entry in std::fs::read_dir(path).ok()?.flatten() {
                if cancelled.load(Ordering::Relaxed) {
                    return None;
                }
                let name = entry.file_name();
                if name.as_encoded_bytes().starts_with(b".") {
                    continue;
                }
                if let Ok(kind) = entry.file_type() {
                    if kind.is_dir()
                        || kind.is_file()
                        || (kind.is_symlink() && !entry.path().is_dir())
                    {
                        entries.push((name, kind.is_dir()));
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
        mut publish: impl FnMut(Vec<PathBuf>, usize) -> bool,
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
                for (name, dir) in entries {
                    if cancelled.load(Ordering::Relaxed) {
                        return;
                    }
                    if *dir {
                        if visited + dirs.len() < PROJECT_LIMIT
                            && !(skip_build && matches!(
                                name.to_str(),
                                Some("node_modules" | "target" | "result" | "__pycache__" | "dist" | "build")
                            ))
                        {
                            dirs.push_back(path.join(name));
                        }
                        continue;
                    }
                    if batch.is_empty() {
                        batch.reserve_exact(INVENTORY_BATCH);
                    }
                    batch.push(path.join(name));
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
    Preview(Option<Vec<u8>>),
    Visit(Result<Option<VisitSnapshot>, String>),
    Names(Vec<PathBuf>, usize),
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
            if cancelled.load(Ordering::Relaxed) && !matches!(&work, FileWork::Visit(_)) {
                continue;
            }
            let send = |event| !cancelled.load(Ordering::Relaxed) && reply.send((id, event)).is_ok();
            match work {
                FileWork::Preview(path) => { send(FileReply::Preview(read_preview(&path))); }
                // The lane needs completion even after the editor has dropped the callback.
                FileWork::Visit(path) => {
                    let result = read_visit(&path, &cancelled);
                    let result = if cancelled.load(Ordering::Relaxed) {
                        Ok(None)
                    } else {
                        result.map_err(|e| sys_msg(&e))
                    };
                    let _ = reply.send((id, FileReply::Visit(result)));
                }
                FileWork::Inventory(path, skip_build) => {
                    inventory.scan(path, skip_build, &cancelled, |batch, count| send(FileReply::Names(batch, count)));
                    send(FileReply::InventoryDone);
                }
            }
        }
    })?;
    Ok(requests)
}

const VISIT_WORKERS: usize = 3;

struct VisitWorker {
    requests: mpsc::Sender<FileRequest>,
    active: Option<(u32, Arc<AtomicBool>)>,
}

#[derive(Default)]
struct VisitLane {
    workers: [Option<VisitWorker>; VISIT_WORKERS],
    queued: VecDeque<FileRequest>,
}

impl VisitLane {
    fn active(&self, id: u32) -> bool {
        self.workers.iter().flatten().any(|w| w.active.as_ref().is_some_and(|(n, _)| *n == id))
    }

    fn completed(&mut self, id: u32) {
        for worker in self.workers.iter_mut().flatten() {
            if worker.active.as_ref().is_some_and(|(n, _)| *n == id) {
                worker.active = None;
                break;
            }
        }
    }

    fn dispatch(&mut self, reply: &FileReplies) {
        // Run one live visit at a time. If its OS call outlives cancellation, leave that worker
        // occupied, but let a free worker take the next request, up to the fixed lane capacity.
        if self.workers.iter().flatten().any(|w| {
            w.active.as_ref().is_some_and(|(_, cancel)| !cancel.load(Ordering::Relaxed))
        }) {
            return;
        }
        while !self.queued.is_empty() {
            let Some(slot) = self.workers.iter_mut().find(|w| w.as_ref().is_none_or(|w| w.active.is_none())) else {
                return;
            };
            let request = self.queued.pop_front().unwrap();
            let (id, cancelled) = (request.id, request.cancelled.clone());
            if slot.is_none() {
                match file_worker("edwin-file-read", reply.clone()) {
                    Ok(requests) => *slot = Some(VisitWorker { requests, active: None }),
                    Err(e) => {
                        let _ = reply.send((id, FileReply::Visit(Err(sys_msg(&e)))));
                        continue;
                    }
                }
            }
            let worker = slot.as_mut().unwrap();
            if worker.requests.send(request).is_ok() {
                worker.active = Some((id, cancelled));
                return;
            }
            *slot = None;
            let _ = reply.send((id, FileReply::Visit(Err("file I/O worker stopped".into()))));
        }
    }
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
    preview: Option<mpsc::Sender<FileRequest>>,
    inventory: Option<mpsc::Sender<FileRequest>>,
    visits: VisitLane,
    reply: FileReplies,
    replies: mpsc::Receiver<(u32, FileReply)>,
    pending: HashMap<u32, PendingFile>,
    seq: u32,
}

impl FileIo {
    fn new() -> Self {
        let (reply, replies) = mpsc::channel();
        Self {
            preview: None,
            inventory: None,
            visits: VisitLane::default(),
            reply,
            replies,
            pending: HashMap::new(),
            seq: 0,
        }
    }

    fn queue(&mut self, work: FileWork, receive: v8::Global<v8::Function>) -> std::io::Result<u32> {
        self.seq = self.seq.wrapping_add(1);
        while self.pending.contains_key(&self.seq) || self.visits.active(self.seq) {
            self.seq = self.seq.wrapping_add(1);
        }
        let id = self.seq;
        let cancelled = Arc::new(AtomicBool::new(false));
        let request = FileRequest { id, work, cancelled: cancelled.clone() };
        // An inventory or slow volume must not starve the bounded preview lane.
        let (slot, name) = match &request.work {
            FileWork::Visit(_) => {
                self.visits.queued.push_back(request);
                self.visits.dispatch(&self.reply);
                self.pending.insert(id, PendingFile { receive, cancelled });
                return Ok(id);
            }
            FileWork::Preview(_) => (&mut self.preview, "edwin-file-preview"),
            FileWork::Inventory(..) => (&mut self.inventory, "edwin-file-inventory"),
        };
        if slot.is_none() {
            *slot = Some(file_worker(name, self.reply.clone())?);
        }
        if slot.as_ref().unwrap().send(request).is_err() {
            *slot = None;
            return Err(std::io::Error::other("file I/O worker stopped"));
        }
        self.pending.insert(id, PendingFile { receive, cancelled });
        Ok(id)
    }

    fn cancel(&mut self, id: u32) {
        let Some(pending) = self.pending.remove(&id) else { return };
        drop(pending); // Set the flag before the lane looks for a replacement.
        self.visits.queued.retain(|request| request.id != id);
        self.visits.dispatch(&self.reply);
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
    let Some(path) = arg_os(scope, &args, 0) else { return };
    queue_file(scope, args.get(1), rv, FileWork::Preview(path.into()));
}

fn visit_file(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    queue_file(scope, args.get(1), rv, FileWork::Visit(path.into()));
}

fn inventory_files(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let skip_build = args.get(1).boolean_value(scope);
    queue_file(scope, args.get(2), rv, FileWork::Inventory(path.into(), skip_build));
}

fn cancel_file_io(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    if let Some(id) = args.get(0).uint32_value(scope) {
        FILE_IO.with(|io| {
            if let Some(io) = io.borrow_mut().as_mut() {
                io.cancel(id);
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
    let deadline = Instant::now() + Duration::from_millis(3);
    while Instant::now() < deadline {
        let scope = &mut v8::HandleScope::new(scope);
        let tc = &mut v8::TryCatch::new(scope);
        let next = FILE_IO.with(|io| {
            let mut io = io.borrow_mut();
            let io = io.as_mut()?;
            while Instant::now() < deadline {
                let (id, reply) = io.replies.try_recv().ok()?;
                if matches!(&reply, FileReply::Visit(_)) {
                    io.visits.completed(id);
                    io.visits.dispatch(&io.reply);
                }
                let Some(pending) = io.pending.get(&id) else { continue };
                let receive = v8::Local::new(tc, &pending.receive);
                if !matches!(&reply, FileReply::Names(..)) {
                    io.pending.remove(&id);
                }
                return Some((receive, reply));
            }
            None
        });
        let Some((receive, reply)) = next else { break };
        let null = v8::null(tc).into();
        let mut args = [null; 3];
        let argc = match reply {
            FileReply::Preview(bytes) => {
                args[0] = bytes.and_then(|bytes| byte_array(tc, bytes)).map_or(null, Into::into);
                1
            }
            FileReply::Visit(result) => {
                match result {
                    Ok(Some(VisitSnapshot { bytes, revision })) => {
                        if let Some(bytes) = byte_array(tc, bytes) {
                            args[0] = bytes.into();
                            args[1] = v8::String::new(tc, &revision).unwrap().into();
                        } else {
                            args[2] = v8::String::new(tc, "byte array too long for V8").unwrap().into();
                        }
                    }
                    Ok(None) => {}
                    Err(error) => args[2] = v8::String::new(tc, &error).unwrap().into(),
                }
                3
            }
            FileReply::Names(batch, count) => {
                let names = v8::Array::new(tc, batch.len() as i32);
                for (i, name) in batch.iter().enumerate() {
                    let value = os_string::to_js(tc, name.as_os_str()).unwrap().into();
                    names.set_index(tc, i as u32, value);
                }
                args[0] = names.into();
                args[1] = v8::Integer::new_from_unsigned(tc, count as u32).into();
                2
            }
            FileReply::InventoryDone => 2,
        };
        let recv = v8::undefined(tc).into();
        receive.call(tc, recv, &args[..argc]);
        tc.perform_microtask_checkpoint();
    }
}

#[cfg(test)]
mod file_io_tests {
    use super::*;

    #[test]
    fn preview_reads_a_bounded_byte_prefix() {
        let path = std::env::temp_dir().join(format!("edwin-preview-text-{}", std::process::id()));
        let mut bytes = vec![b'x'; PREVIEW_BYTES - 1];
        bytes.extend_from_slice("€".as_bytes());
        bytes.push(0xff);
        std::fs::write(&path, &bytes).unwrap();
        let excerpt = read_preview(&path).unwrap();
        assert_eq!(excerpt, &bytes[..PREVIEW_BYTES]);
        std::fs::write(&path, b"text\xff\xe2").unwrap();
        assert_eq!(read_preview(&path).as_deref(), Some(&b"text\xff\xe2"[..]));
        std::fs::write(&path, b"").unwrap();
        assert_eq!(read_preview(&path).as_deref(), Some(&b""[..]));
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
        assert_eq!(read_visit(&path, &AtomicBool::new(false)).err().as_ref().map(sys_msg).as_deref(), Some("not a regular file"));
        let opened = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&path)
            .unwrap();
        assert_eq!(read_preview_handle(opened), None);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn offloaded_visit_preserves_raw_bytes_and_exact_disk_revision() {
        let path = std::env::temp_dir().join(format!("edwin-offloaded-visit-{}", std::process::id()));
        let (reply, completion) = mpsc::channel();
        let worker = file_worker("edwin-test-read", reply).unwrap();
        worker.send(FileRequest {
            id: 0,
            work: FileWork::Visit(path.clone()),
            cancelled: Arc::new(AtomicBool::new(true)),
        }).unwrap();
        let (id, event) = completion.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(id, 0);
        assert!(matches!(event, FileReply::Visit(Ok(None))));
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
        let check = |bytes: &[u8]| {
            std::fs::write(&path, bytes).unwrap();
            let visit = read().unwrap().unwrap();
            assert_eq!(visit.bytes, bytes);
            let file = std::fs::File::open(&path).unwrap();
            assert_eq!(visit.revision, sys::file_revision(&file).unwrap());
            visit.revision
        };
        let text = format!("\u{feff}{}", "text 😸\r\n".repeat(256 * 1024));
        let revision = check(text.as_bytes());
        assert_ne!(check("\u{feff}mixed\r\nnewlines\nlast\r".as_bytes()), revision);
        check(b"\xff");
        check(b"");
        std::fs::File::create(&path).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
        assert_eq!(read().err(), Some(format!("file exceeds {MAX_FILE_BYTES} bytes")));
        std::fs::remove_file(&path).unwrap();
        assert!(read().unwrap().is_none());
        std::fs::create_dir(&path).unwrap();
        assert_eq!(read().err().as_deref(), Some("is a directory"));
        std::fs::remove_dir(path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn inventory_reuses_unchanged_directories_and_refreshes_one_changed_directory() {
        use std::fs::{File, create_dir_all, remove_dir_all, write};
        use std::os::unix::{ffi::OsStrExt, fs::symlink};
        use std::time::SystemTime;

        let root = std::env::temp_dir().join(format!("edwin-incremental-inventory-{}", std::process::id()));
        let changed = root.join("a");
        let stable_name = Path::new(OsStr::from_bytes(b"b\xff"));
        let stable = root.join(stable_name);
        let stable_file = stable_name.join("stable.txt");
        create_dir_all(&changed).unwrap();
        create_dir_all(&stable).unwrap();
        write(changed.join("first.txt"), "").unwrap();
        write(stable.join("stable.txt"), "").unwrap();
        write(stable.join(".hide"), "").unwrap();
        symlink(&stable, root.join("same-directory")).unwrap();
        symlink(stable.join("stable.txt"), root.join("file-link")).unwrap();
        let mut inventory = Inventory::default();
        let cancelled = AtomicBool::new(false);
        let scan = |inventory: &mut Inventory| {
            let mut files = Vec::new();
            inventory.scan(root.clone(), false, &cancelled, |batch, count| {
                files.extend(batch.into_iter().map(|path| path.strip_prefix(&root).unwrap().to_owned()));
                assert_eq!(files.len(), count);
                true
            });
            files
        };
        assert_eq!(scan(&mut inventory), [PathBuf::from("file-link"), PathBuf::from("a/first.txt"), stable_file.clone()]);
        let stable_checked = inventory.dirs[&stable].checked;
        write(changed.join("new.txt"), "").unwrap();
        // Force a different stamp even on mounts whose mtime resolution is coarse.
        File::open(&changed).unwrap().set_modified(SystemTime::UNIX_EPOCH).unwrap();
        assert_eq!(scan(&mut inventory), [
            PathBuf::from("file-link"), PathBuf::from("a/first.txt"), PathBuf::from("a/new.txt"), stable_file,
        ]);
        assert_eq!(inventory.dirs[&stable].checked, stable_checked);
        remove_dir_all(root).unwrap();
    }
}

fn write_file<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: v8::FunctionCallbackArguments<'s>,
    _rv: v8::ReturnValue,
) {
    let Some(p) = arg_os(scope, &args, 0) else { return };
    let value = args.get(1);
    let path = Path::new(&p);
    let result = if let Ok(bytes) = value.try_cast::<v8::Uint8Array>() {
        let Some(written) = with_array_bytes(scope, bytes, |_, bytes| sys::write_file(path, bytes)) else { return };
        written
    } else {
        let Some(text) = value.to_string(scope) else { return };
        sys::write_file(path, &os_string::js_utf8(scope, text, true))
    };
    if let Err(e) = result {
        throw(scope, &sys_msg(&e));
    }
}
fn append_file(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Some(p) = arg_os(scope, &args, 0) else { return };
    let t = arg_str(scope, &args, 1);
    let r = sys::append_file(Path::new(&p), t.as_bytes());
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
    let Some(path) = arg_os(scope, &args, 0) else { return };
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
    let Some(p) = arg_os(scope, &args, 0) else { return };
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
fn same_file(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(a) = arg_os(scope, &args, 0) else { return };
    let Some(b) = arg_os(scope, &args, 1) else { return };
    rv.set(v8::Boolean::new(scope, sys::same_file(Path::new(&a), Path::new(&b))).into());
}

/// The file's true name: the absolute path with every symbolic link resolved. For a file that does not exist
/// yet, its directory's true name and its own name; null when the directory does not exist either.
fn realpath(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(p) = arg_os(scope, &args, 0).map(PathBuf::from) else { return };
    let t = std::fs::canonicalize(&p).ok().or_else(|| {
        let (dir, name) = (p.parent()?, p.file_name()?);
        Some(std::fs::canonicalize(dir).ok()?.join(name))
    });
    match t {
        Some(t) => ret_os(scope, &mut rv, t.as_os_str()),
        None => rv.set(v8::null(scope).into()),
    }
}
fn read_dir(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(p) = arg_os(scope, &args, 0) else { return };
    match std::fs::read_dir(&p) {
        Ok(rd) => {
            let arr = v8::Array::new(scope, 0);
            for (i, ent) in rd.flatten().enumerate() {
                let dir = ent
                    .file_type()
                    .map(|t| t.is_dir() || (t.is_symlink() && ent.path().is_dir()))
                    .unwrap_or(false);
                let pair = v8::Array::new(scope, 2);
                let name = ent.file_name();
                let Some(n) = os_string::to_js(scope, &name) else {
                    return throw(scope, "file name too long for V8");
                };
                pair.set_index(scope, 0, n.into());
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
    let Some(p) = arg_os(scope, &args, 0) else { return };
    if let Err(e) = sys::remove_file(Path::new(&p)) {
        if e.kind() != std::io::ErrorKind::NotFound {
            throw(scope, &io_msg(&p, &e));
        }
    }
}
/// Make a directory and the parents it lacks. On Unix the default mode is 0700, narrowed by the umask.
fn mkdirs(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let Some(p) = arg_os(scope, &args, 0) else { return };
    let mode = if args.length() > 1 {
        args.get(1).uint32_value(scope).unwrap_or(0o700)
    } else {
        0o700
    };
    if let Err(e) = sys::mkdirs(Path::new(&p), mode) {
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
    let Some(p) = arg_os(scope, &args, 0) else { return };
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
            let Some(v) = os_string::to_js(scope, target.as_os_str()) else {
                return throw(scope, "link target too long for V8");
            };
            set(scope, o, "target", v.into());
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
    let Some(src) = arg_os(scope, &args, 0) else { return };
    let Some(dst) = arg_os(scope, &args, 1) else { return };
    if let Err(e) = std::fs::rename(&src, &dst) {
        throw(scope, &io_msg(&src, &e));
    }
}
fn copy_tree(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Some(src) = arg_os(scope, &args, 0) else { return };
    let Some(dst) = arg_os(scope, &args, 1) else { return };
    if let Err(e) = sys::copy_into(Path::new(&src), Path::new(&dst)) {
        throw(scope, &io_msg(&src, &e));
    }
}
/// List the names from the same open directory whose identity we return for Dired deletion.
fn tree_list(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(p) = arg_os(scope, &args, 0) else { return };
    let path = Path::new(&p);
    #[cfg(target_os = "linux")]
    let pinned = if Path::new("/proc/self/fd").is_dir() {
        match sys::dired_directory(path) {
            Ok(dir) => Some(dir),
            Err(e) => return throw(scope, &io_msg(&p, &e)),
        }
    } else {
        None
    };
    #[cfg(target_os = "linux")]
    let (source, identity) = pinned.as_ref().map_or((path, None), |(_, anchor, id)| {
        (anchor.as_path(), Some(id.as_str()))
    });
    #[cfg(not(target_os = "linux"))]
    let (source, identity): (&Path, Option<&str>) = (path, None);
    let entries = match std::fs::read_dir(source) {
        Ok(entries) => entries,
        Err(e) => return throw(scope, &io_msg(&p, &e)),
    };
    let names = v8::Array::new(scope, 0);
    for (i, ent) in entries.flatten().enumerate() {
        let Some(n) = os_string::to_js(scope, &ent.file_name()) else {
            return throw(scope, "file name too long for V8");
        };
        names.set_index(scope, i as u32, n.into());
    }
    let o = v8::Object::new(scope);
    set(scope, o, "names", names.into());
    if let Some(id) = identity {
        set_text(scope, o, "identity", id);
    } else {
        let none = v8::null(scope).into();
        set(scope, o, "identity", none);
    }
    rv.set(o.into());
}
fn tree_remove(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let (Some(dir), Some(name)) = (arg_os(scope, &args, 0), arg_os(scope, &args, 2)) else { return };
    let entry = Path::new(&name);
    if entry.file_name() != Some(name.as_os_str()) {
        return throw(scope, "Expected one directory entry name");
    }
    #[cfg(target_os = "linux")]
    {
        let id = arg_str(scope, &args, 1);
        let recursive = args.get(3).boolean_value(scope);
        match sys::dired_remove(Path::new(&dir), &id, entry, recursive) {
            Ok((removed, id)) => {
                let o = v8::Object::new(scope);
                let value = v8::Boolean::new(scope, removed).into();
                set(scope, o, "deleted", value);
                set_text(scope, o, "identity", &id);
                rv.set(o.into());
            }
            Err(e) => throw(scope, &io_msg(&dir, &e)),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (&dir, &mut rv);
        throw(scope, "Descriptor-relative deletion is not supported on this platform");
    }
}
fn read_stdin(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let mut b = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut b);
    let text = String::from_utf8_lossy(&b);
    let obj = v8::Object::new(scope);
    set_text(scope, obj, "text", &text);
    let invalid = v8::Boolean::new(scope, matches!(text, std::borrow::Cow::Owned(_)));
    set(scope, obj, "invalidUtf8", invalid.into());
    rv.set(obj.into());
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
    let Some(p) = arg_os(scope, &args, 0) else { return };
    match sys::sock_open(&p, None) {
        Ok(id) => rv.set(v8::Integer::new(scope, id as i32).into()),
        Err(e) => throw(scope, &format!("{}: {e}", p.to_string_lossy())),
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
    static EDWIND: std::cell::RefCell<Option<(OsString, u32)>> = const { std::cell::RefCell::new(None) };
}
/// The executable name and the initial connection (none for standalone or for a usage answer).
pub fn set_attachment(client: bool, edwind: Option<(OsString, u32)>) {
    CLIENT.with(|c| c.set(client));
    EDWIND.with(|e| *e.borrow_mut() = edwind);
}
pub(crate) fn module_management_local() -> bool {
    !CLIENT.with(Cell::get) && EDWIND.with(|e| e.borrow().is_none())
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
    EDWIND.with_borrow(|edwind| match edwind {
        Some((addr, id)) => {
            let Some(a) = os_string::to_js(scope, addr) else { return throw(scope, "address too long for V8"); };
            let i: v8::Local<v8::Value> = v8::Integer::new_from_unsigned(scope, *id).into();
            rv.set(v8::Array::new_with_elements(scope, &[a.into(), i]).into());
        }
        None => rv.set_null(),
    });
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
    bridge::with(|b| b.actions.push(bridge::Action::Text(name, arg)));
}

/// Image paths, unlike display text, cross into Rust using the platform's lossless path spelling.
fn gui_load_image(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Ok(id) = args.get(0).try_cast::<v8::Number>() else {
        return throw(scope, "invalid image request ID");
    };
    let id = id.value();
    if !(1.0..=9_007_199_254_740_991.0).contains(&id) || id.fract() != 0.0 {
        return throw(scope, "invalid image request ID");
    }
    let Some(path) = arg_os(scope, &args, 1) else { return };
    bridge::with(|b| b.actions.push(bridge::Action::LoadImage { request: id as u64, path }));
}
fn args(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let argv = v8::Array::new(scope, 0);
    for (i, a) in std::env::args_os().skip(1).enumerate() {
        let Some(v) = os_string::to_js(scope, &a) else { return throw(scope, "argument too long for V8"); };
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

fn ssh_input_append<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: v8::FunctionCallbackArguments<'s>,
    _: v8::ReturnValue,
) {
    let Some(id) = args.get(0).uint32_value(scope) else { return };
    const CHUNK_LIMIT: usize = 65_536;
    let value = args.get(1);
    let piece = if let Ok(bytes) = value.try_cast::<v8::Uint8Array>() {
        if bytes.byte_length() > CHUNK_LIMIT {
            return throw(scope, "SSH upload chunk is too large");
        }
        let Some(piece) = with_array_bytes(scope, bytes, |_, bytes| bytes.to_vec()) else { return };
        piece
    } else if let Ok(text) = value.try_cast::<v8::String>() {
        if text.length() > CHUNK_LIMIT {
            return throw(scope, "SSH upload chunk is too large");
        }
        let piece = os_string::js_utf8(scope, text, false);
        if std::str::from_utf8(&piece).is_err() {
            return throw(scope, "SSH upload contains an unpaired UTF-16 surrogate");
        }
        piece
    } else {
        return throw(scope, "SSH upload requires a string or Uint8Array chunk");
    };
    let ok = SSH_INPUTS.with_borrow_mut(|(_, inputs)| {
        let Some(target) = inputs.get_mut(&id).and_then(std::sync::Arc::get_mut) else { return false };
        target.push(piece);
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
    let Some(name) = arg_os(scope, &args, 0) else { return };
    let Ok(array) = v8::Local::<v8::Array>::try_from(args.get(1)) else {
        return throw(scope, "program arguments must be an array");
    };
    let mut argv = Vec::with_capacity(array.length() as usize);
    for i in 0..array.length() {
        let Some(value) = array.get_index(scope, i) else {
            return; // the array access already threw
        };
        let Ok(text) = value.try_cast::<v8::String>() else {
            return throw(scope, "program arguments must be strings");
        };
        let Some(arg) = os_string::from_js(scope, text) else {
            return throw(scope, "program argument contains an unpaired UTF-16 surrogate outside the surrogateescape range");
        };
        argv.push(arg);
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

fn set_program_stream(scope: &mut v8::HandleScope, obj: v8::Local<v8::Object>, key: &str, flag: &str, bytes: &[u8]) {
    let text = String::from_utf8_lossy(bytes);
    if matches!(text, std::borrow::Cow::Owned(_)) {
        let invalid = v8::Boolean::new(scope, true).into();
        set(scope, obj, flag, invalid);
    }
    set_text(scope, obj, key, &text);
}

fn program_poll(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let raw_stdout = args.get(1).boolean_value(scope);
    let Some(update) = program::poll(id, raw_stdout) else {
        return rv.set(v8::null(scope).into());
    };
    let obj = v8::Object::new(scope);
    let bytes = v8::Integer::new_from_unsigned(scope, update.stdout.len() as u32);
    set(scope, obj, "stdoutBytes", bytes.into());
    if raw_stdout {
        let stdout = v8::String::new_from_one_byte(scope, &update.stdout, v8::NewStringType::Normal).unwrap();
        set(scope, obj, "stdout", stdout.into());
    } else {
        set_program_stream(scope, obj, "stdout", "stdoutInvalidUtf8", &update.stdout);
    }
    set_program_stream(scope, obj, "stderr", "stderrInvalidUtf8", &update.stderr);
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
        if update.ssh_commit_sent {
            let sent = v8::Boolean::new(scope, true).into();
            set(scope, obj, "sshCommitSent", sent);
        }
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

fn ssh_commit_authorize(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    if let Some(id) = args.get(0).uint32_value(scope) {
        program::authorize_ssh_commit(id);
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
            "readFileBytes" read_file_bytes, "readRegularFileBytes" read_regular_file_bytes, "sameFile" same_file,
            "decodeUtf8" decode_utf8, "encodeUtf8" encode_utf8,
            "remove" remove, "mkdirs" mkdirs, "lstat" lstat, "rename" rename, "copyTree" copy_tree,
            "treeList" tree_list, "treeRemove" tree_remove, "readStdin" read_stdin, "ttyOpen" tty_open, "ttyClose" tty_close,
            "ttyWrite" tty_write, "ttyFlush" tty_flush, "ttySize" tty_size, "suspend" suspend, "exit" exit,
            "sockOpen" sock_open, "sockSend" sock_send, "sockClose" sock_close, "sockError" sock_error, "guiSize" gui_size,
            "guiDraw" gui_draw, "guiAction" gui_action, "guiLoadImage" gui_load_image, "client" client, "edwind" edwind,
            "windows" windows, "workerCount" worker_count, "workerCreate" worker_create,
            "workerPost" worker_post, "workerTerminate" worker_terminate,
            "moduleSuffix" module_suffix, "modulePath" module_path, "moduleLoad" module_load,
            "moduleInstalledDir" module_installed_dir, "moduleManageStart" module_manage_start,
            "moduleManagePoll" module_manage_poll, "moduleManageCancel" module_manage_cancel,
            "programStart" program_start, "programPoll" program_poll, "programCancel" program_cancel,
            "sshCommitAuthorize" ssh_commit_authorize,
            "withStorageLock" with_storage_lock,
            "sshInputCreate" ssh_input_create, "sshInputAppend" ssh_input_append, "sshInputDrop" ssh_input_drop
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

#[cfg(test)]
mod visit_cancellation_tests {
    use super::*;

    #[test]
    fn cancelled_visit_releases_the_queue_but_not_the_worker_slot() {
        // Receiving the work without publishing completion represents a worker stuck in an OS call.
        let mut visits = VisitLane::default();
        let lanes = visits.workers.each_mut().map(|slot| {
            let (requests, work) = mpsc::channel();
            *slot = Some(VisitWorker { requests, active: None });
            work
        });
        let (reply, _) = mpsc::channel();
        for id in 1..=VISIT_WORKERS as u32 + 1 {
            visits.queued.push_back(FileRequest {
                id,
                work: FileWork::Visit(PathBuf::new()),
                cancelled: Arc::new(AtomicBool::new(false)),
            });
        }
        visits.dispatch(&reply);
        assert_eq!(visits.queued.len(), VISIT_WORKERS);
        for (i, lane) in lanes.iter().enumerate() {
            let active = lane.try_recv().unwrap();
            assert_eq!(active.id, i as u32 + 1);
            visits.dispatch(&reply);
            assert_eq!(visits.queued.len(), VISIT_WORKERS - i);
            active.cancelled.store(true, Ordering::Relaxed);
            visits.dispatch(&reply);
        }
        assert_eq!(visits.queued.len(), 1, "no fourth thread can be created");
        visits.completed(1);
        visits.dispatch(&reply);
        assert_eq!(lanes[0].try_recv().unwrap().id, VISIT_WORKERS as u32 + 1);
        assert!(visits.queued.is_empty());
    }

    #[test]
    fn visit_reader_checks_cancellation_between_bounded_reads() {
        struct CancelOnRead<'a>(&'a AtomicBool);
        impl Read for CancelOnRead<'_> {
            fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
                assert_eq!(bytes.len(), 64 * 1024);
                self.0.store(true, Ordering::Relaxed);
                Ok(bytes.len())
            }
        }
        let cancelled = AtomicBool::new(false);
        let mut reader = VisitReader { reader: CancelOnRead(&cancelled), cancelled: &cancelled };
        let mut bytes = vec![0; 128 * 1024];
        assert_eq!(reader.read(&mut bytes).unwrap(), 64 * 1024);
        assert_eq!(reader.read(&mut bytes).unwrap_err().kind(), std::io::ErrorKind::ConnectionAborted);
    }
}
