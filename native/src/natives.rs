//! __n: what the JavaScript host gets from Rust. Files throw JS errors with the system's message; reading a
//! missing file gives null, as host.files.read promises.

#[path = "os_string.rs"]
pub mod os_string;
#[path = "directory_io.rs"]
mod directory_io;
use directory_io::{tree_mtime, tree_probe, tree_rows, tree_scan};
#[path = "save_io.rs"]
mod save_io;
use save_io::{state as disk_state_async, write as write_checked_disk_async};
#[cfg(unix)]
#[path = "worktree_index.rs"]
mod worktree_index;
#[cfg(unix)]
use worktree_index::git_index;
#[cfg(unix)]
#[path = "vc_policy.rs"]
mod vc_policy;
#[cfg(unix)]
#[path = "jj_registry.rs"]
mod jj_registry;
#[cfg(unix)]
use vc_policy::{open as git_view_open, close as git_view_close, jj_open as jj_view_open, jj_close as jj_view_close, program as vc_program, toml_copy as jj_toml_copy};

use crate::ai_http::{http_cancel, http_poll, http_start, http_url};
use crate::module_jobs::{
    cancel as module_manage_cancel, installed_dir as module_installed_dir, poll as module_manage_poll,
    start as module_manage_start,
};
use crate::modules::{module_load, module_path, module_suffix};
use crate::sources::load_ai;
use crate::workers::{
    count as worker_count, create as worker_create, post as worker_post, terminate as worker_terminate,
};
#[cfg(target_os = "linux")]
use crate::open;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use crate::proc;
#[cfg(unix)]
use crate::syntax;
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
/// Nothing left that could wake the loop: no terminal, no socket and no child (timers are JS's to report).
pub fn idle_without_work() -> bool {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if proc::count() != 0 {
        return false;
    }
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

fn shipped_source(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let name = arg_str(scope, &args, 0);
    if let Some(text) = sources::js(&name) {
        ret_str(scope, &mut rv, text);
    } else {
        rv.set(v8::null(scope).into());
    }
}

fn shipped_config(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let name = arg_str(scope, &args, 0);
    if let Some((_, text)) = sources::SCM.iter().find(|(file, _)| *file == name) {
        ret_str(scope, &mut rv, text);
    } else {
        rv.set(v8::null(scope).into());
    }
}

/// Resolve against the running executable, never the build tree, cwd, or a path sent by edwind.
fn installed_data_dir(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let exe = std::env::current_exe().ok();
    let dir = exe.as_deref().and_then(Path::parent);
    #[cfg(not(windows))]
    let root = dir.and_then(Path::parent).map(|p| p.join("share/edwin"));
    #[cfg(not(windows))]
    let dir = root.as_deref();
    // On Windows the portable distribution keeps its data beside edwin.exe.
    match dir {
        Some(dir) => ret_os(scope, &mut rv, dir.as_os_str()),
        None => rv.set_null(),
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
fn local_time_zone(scope: &mut v8::HandleScope, _args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    match sys::local_time_zone() {
        Some(zone) => ret_str(scope, &mut rv, &zone),
        None => rv.set_null(),
    }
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

pub(crate) fn encode_utf8(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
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
    let normalize = args.get(1).is_true();
    let _ = with_array_bytes(scope, bytes, |scope, bytes| {
        let Ok(text) = std::str::from_utf8(bytes) else {
            if args.get(2).is_true() {
                return ret_str(scope, &mut rv, &String::from_utf8_lossy(bytes));
            }
            return rv.set_null();
        };
        if normalize {
            // Keep mixed endings literal. Find each LF in the original UTF-8, not a wide V8 string.
            let mut count = 0;
            let all_crlf = text.match_indices('\n').all(|(at, _)| {
                count += 1;
                at > 0 && bytes[at - 1] == b'\r'
            });
            if all_crlf && count != 0 {
                let mut out = Vec::with_capacity(bytes.len() - count);
                let mut start = 0;
                for (at, _) in text.match_indices('\n') {
                    out.extend_from_slice(&bytes[start..at - 1]);
                    start = at;
                }
                out.extend_from_slice(&bytes[start..]);
                // Removing ASCII CR from validated UTF-8 preserves validity.
                let Some(value) = v8::String::new_from_utf8(scope, &out, v8::NewStringType::Normal) else {
                    return throw(scope, "string too long for V8");
                };
                return rv.set(v8::Array::new_with_elements(scope, &[value.into()]).into());
            }
        }
        ret_str(scope, &mut rv, text);
    });
}

#[cfg(unix)]
fn path_from_bytes<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: v8::FunctionCallbackArguments<'s>,
    mut rv: v8::ReturnValue,
) {
    use std::os::unix::ffi::OsStrExt;

    let Ok(bytes) = args.get(0).try_cast::<v8::Uint8Array>() else {
        return throw(scope, "pathFromBytes requires a Uint8Array");
    };
    let _ = with_array_bytes(scope, bytes, |scope, bytes| match os_string::to_js(scope, OsStr::from_bytes(bytes)) {
        Some(path) => rv.set(path.into()),
        None => rv.set_null(),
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

/// At most MAX_BYTES from the byte FROM on. A file that ends before FROM gives none.
fn read_part<'a, R: Read>(file: &'a std::fs::File, max_bytes: u64, from: u64,
    reader: impl FnOnce(&'a std::fs::File) -> R) -> std::io::Result<Vec<u8>> {
    use std::io::{Seek, SeekFrom};

    let size = file.metadata()?.len();
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(usize::try_from(size.saturating_sub(from).min(max_bytes)).map_err(std::io::Error::other)?)
        .map_err(std::io::Error::other)?;
    let mut handle = file;
    handle.seek(SeekFrom::Start(from))?;
    reader(file).take(max_bytes).read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn file_byte_limit(value: v8::Local<v8::Value>) -> Option<u64> {
    let max = v8::Local::<v8::Number>::try_from(value).ok()?.value();
    ((0.0..=9_007_199_254_740_991.0).contains(&max) && max.fract() == 0.0).then_some(max as u64)
}

fn read_regular_file_bytes(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(max) = file_byte_limit(args.get(1)) else { return throw(scope, "invalid file byte limit") };
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let path = Path::new(&path);
    #[cfg(unix)]
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return throw(scope, "not a regular file"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return rv.set_null(),
        Err(e) => return throw(scope, &sys_msg(&e)),
    }
    let file = match sys::open_for_read(path, false) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            rv.set(v8::null(scope).into());
            return;
        }
        Err(e) => return throw(scope, &sys_msg(&e)),
    };
    if args.get(2).is_true() {
        if let Err(e) = sys::require_single_link_file(&file) {
            return throw(scope, &sys_msg(&e));
        }
    }
    let expected = args.get(3);
    let result = (|| {
        if expected.is_undefined() {
            return read_regular_bytes(&file, max);
        }
        let expected = expected.try_cast::<v8::String>()
            .map_err(|_| std::io::Error::other("invalid expected file stamp"))?
            .to_rust_string_lossy(scope);
        let changed = || std::io::Error::other("file changed before or during read");
        let revision = sys::file_revision(&file)?;
        if sys::file_stamp_if_revision(&file, &revision)?.as_deref() != Some(&expected) {
            return Err(changed());
        }
        let bytes = read_regular_bytes(&file, max)?;
        if sys::file_revision(&file)? != revision {
            return Err(changed());
        }
        Ok(bytes)
    })();
    match result {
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
    // One byte of lookahead tells the caller whether the excerpt ends at EOF.
    let limit = PREVIEW_BYTES as u64 + 1;
    let mut bytes = Vec::with_capacity(metadata.len().min(limit) as usize);
    file.take(limit).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

type VisitSnapshot = sys::DiskRead<Vec<u8>>;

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

struct ReadGuard {
    revision: String,
    project: Option<(PathBuf, String)>,
    listed: Option<(String, String)>,
}

fn read_visit(path: &Path, cancelled: &AtomicBool, max_bytes: u64, follow_links: bool, for_export: bool) -> std::io::Result<VisitSnapshot> {
    read_guarded_visit(path, cancelled, max_bytes, follow_links, for_export, None, None)
}

fn read_guarded_visit(path: &Path, cancelled: &AtomicBool, max_bytes: u64, follow_links: bool,
    for_export: bool, guard: Option<&ReadGuard>, excluded: Option<&Path>) -> std::io::Result<VisitSnapshot> {
    check_read_cancelled(cancelled)?;
    let read = |file: &std::fs::File| {
        if let Some(excluded) = excluded { sys::check_visit_access(file, excluded)?; }
        if let Some(guard) = guard {
            if guard.project.is_none() {
                if let Some((parent, entry)) = &guard.listed { sys::check_listed(path, parent, entry)?; }
                if sys::file_revision(file)? != guard.revision { return Err(std::io::Error::other("stale listed file")) }
            }
        }
        let bytes = read_regular_with(file, max_bytes, VisitReader { reader: file, cancelled })?;
        check_read_cancelled(cancelled)?;
        let digest = sys::disk_digest(&bytes);
        Ok((bytes, digest))
    };
    if let Some(ReadGuard { project: Some((root, id)), revision, listed }) = guard {
        let project = sys::ProjectRoot::open(root)?;
        if listed.is_none() && project.identity() != id { return Err(std::io::Error::other("stale project directory")) }
        let rel = path.strip_prefix(root).map_err(|_| std::io::Error::other("file outside project directory"))?;
        let name = project.path.join(rel);
        if let Some((parent, entry)) = listed {
            project.read_listed(&name, id, parent, entry, revision, read)
        } else {
            project.read(&name, revision, read)
        }
    } else {
        sys::read_checked_disk(path, follow_links, for_export, read)
    }
}

const PROJECT_LIMIT: usize = 5_000;
const INVENTORY_BATCH: usize = 128;
const INVENTORY_RAW_LIMIT: usize = 32_768;
const INVENTORY_DIR_LIMIT: usize = 4_096;
const INVENTORY_DEPTH_LIMIT: usize = 64;

#[derive(Default)]
struct ProjectInventory {
    truncated: bool,
    skipped_dirs: u32,
    root: Option<(PathBuf, String)>,
}

fn project_root<'a>(start: &'a Path, home: &Path, cancelled: &AtomicBool) -> std::io::Result<Option<&'a Path>> {
    // Never infer a project at home, above home, or at the volume root. With no marker, only
    // the logical starting directory is a possible fallback.
    for dir in start.ancestors().take(INVENTORY_DEPTH_LIMIT) {
        if dir.parent().is_none() || home.starts_with(dir) {
            break;
        }
        for marker in [".git", ".jj"] {
            check_read_cancelled(cancelled)?;
            // A worktree or submodule can have a .git file rather than a directory.
            if std::fs::symlink_metadata(dir.join(marker)).is_ok_and(|m| m.is_dir() || m.is_file()) {
                return Ok(Some(dir));
            }
        }
    }
    Ok((start.parent().is_some() && start != home).then_some(start))
}

fn project_dependency_dir(name: &OsStr) -> bool {
    matches!(name.as_encoded_bytes(),
        b"node_modules" | b"target" | b"result" | b"__pycache__" | b"dist" | b"build" | b"vendor" | b"venv")
}

const INVENTORY_IGNORE_BYTES: usize = 256 * 1024;
const INVENTORY_IGNORE_FILE_BYTES: usize = 32 * 1024;
const INVENTORY_IGNORE_MATCH_WORK: usize = 4_000_000;

struct InventoryIgnore {
    base_len: usize,
    pattern: Box<[u8]>,
    relative: bool,
    directory: bool,
    include: bool,
}

struct InventoryIgnores {
    rules: Vec<InventoryIgnore>,
    bytes_left: usize,
    matches_left: usize,
}

impl Default for InventoryIgnores {
    fn default() -> Self {
        Self { rules: Vec::new(), bytes_left: INVENTORY_IGNORE_BYTES, matches_left: INVENTORY_IGNORE_MATCH_WORK }
    }
}

fn project_separator(byte: u8) -> bool {
    byte == b'/' || (cfg!(windows) && byte == b'\\')
}

fn ignore_class(pattern: &[u8], byte: u8) -> Option<(usize, bool)> {
    let negated = matches!(pattern.first(), Some(b'!' | b'^'));
    let first = usize::from(negated);
    let end = first + 1 + pattern.get(first + 1..)?.iter().position(|&b| b == b']')?;
    let mut matched = false;
    let mut i = first;
    while i < end {
        let low = pattern[i];
        if i + 2 < end && pattern[i + 1] == b'-' {
            matched |= (low..=pattern[i + 2]).contains(&byte);
            i += 3;
        } else {
            matched |= byte == low;
            i += 1;
        }
    }
    Some((end + 1, matched != negated))
}

// Git-style wildcards on encoded OS bytes. The scan shares a work budget across patterns so
// adversarial wildcards cannot turn the directory/entry bounds into an unbounded match.
fn inventory_glob(mut pattern: &[u8], mut name: &[u8], work: &mut usize) -> Option<bool> {
    let mut component_start = true;
    while let Some((&p, rest)) = pattern.split_first() {
        *work = work.checked_sub(1)?;
        if p == b'*' {
            let extra = rest.iter().take_while(|&&b| b == b'*').count();
            let next = &rest[extra..];
            let globstar = component_start && extra > 0 && (next.is_empty() || next.starts_with(b"/"));
            if globstar && next.is_empty() {
                return Some(true);
            }
            if globstar {
                // **/ matches zero or more whole components.
                let next = &next[1..];
                if inventory_glob(next, name, work)? {
                    return Some(true);
                }
                for (i, &b) in name.iter().enumerate() {
                    *work = work.checked_sub(1)?;
                    if project_separator(b) && inventory_glob(next, &name[i + 1..], work)? {
                        return Some(true);
                    }
                }
                return Some(false);
            }
            for i in 0..=name.len() {
                *work = work.checked_sub(1)?;
                if inventory_glob(next, &name[i..], work)? {
                    return Some(true);
                }
                if name.get(i).is_some_and(|&b| project_separator(b)) {
                    break;
                }
            }
            return Some(false);
        }
        let Some((&b, tail)) = name.split_first() else { return Some(false) };
        pattern = rest;
        let matched = match p {
            b'/' => project_separator(b),
            b'?' => !project_separator(b),
            b'[' if !project_separator(b) => {
                if let Some((consumed, matched)) = ignore_class(rest, b) {
                    *work = work.checked_sub(consumed)?;
                    pattern = &rest[consumed..];
                    matched
                } else {
                    b == b'['
                }
            }
            b'\\' => {
                let Some((&literal, next)) = rest.split_first() else { return Some(false) };
                pattern = next;
                b == literal
            }
            _ => b == p,
        };
        if !matched {
            return Some(false);
        }
        component_start = p == b'/';
        name = tail;
    }
    Some(name.is_empty())
}

impl InventoryIgnores {
    fn read(&mut self, dir: &Path, cancelled: &AtomicBool, status: &mut ProjectInventory, project: Option<&sys::ProjectRoot>) -> std::io::Result<bool> {
        for file in [".gitignore", ".ignore"] {
            check_read_cancelled(cancelled)?;
            let path = dir.join(file);
            let file = match project.map_or_else(|| sys::open_for_read(&path, false), |root| root.open_file(&path)) {
                Ok(file) => file,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                // Git does not follow symlinked ignore files.
                Err(_) if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) => continue,
                Err(_) => {
                    status.skipped_dirs += 1;
                    return Ok(false);
                }
            };
            check_read_cancelled(cancelled)?;
            let limit = self.bytes_left.min(INVENTORY_IGNORE_FILE_BYTES);
            let metadata = match file.metadata() {
                Ok(m) if m.is_file() => m,
                Ok(_) => continue,
                Err(_) => {
                    status.skipped_dirs += 1;
                    return Ok(false);
                }
            };
            if metadata.len() > limit as u64 {
                status.truncated = true;
                return Ok(false);
            }
            check_read_cancelled(cancelled)?;
            let mut data = Vec::new();
            if file.take(limit as u64 + 1).read_to_end(&mut data).is_err() {
                status.skipped_dirs += 1;
                return Ok(false);
            }
            if data.len() > limit {
                status.truncated = true;
                return Ok(false);
            }
            self.bytes_left -= data.len();
            let data = data.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&data);
            for line in data.split(|&b| b == b'\n') {
                let mut pattern = line.strip_suffix(b"\r").unwrap_or(line);
                while let Some(body) = pattern.strip_suffix(b" ") {
                    if body.iter().rev().take_while(|&&b| b == b'\\').count() % 2 == 1 {
                        break;
                    }
                    pattern = body;
                }
                if pattern.starts_with(b"#") {
                    continue;
                }
                let include = pattern.starts_with(b"!");
                if include { pattern = &pattern[1..]; }
                let directory = pattern.ends_with(b"/");
                if directory { pattern = &pattern[..pattern.len() - 1]; }
                let relative = pattern.contains(&b'/');
                if pattern.starts_with(b"/") { pattern = &pattern[1..]; }
                if pattern.is_empty() { continue; }
                if self.rules.len() == 512 || pattern.len() > 256 {
                    status.truncated = true;
                    return Ok(false);
                }
                self.rules.push(InventoryIgnore {
                    base_len: dir.as_os_str().as_encoded_bytes().len(),
                    pattern: pattern.into(), relative, directory, include,
                });
            }
        }
        Ok(true)
    }

    fn ignored(&mut self, path: &Path, leaf: &OsStr, directory: bool) -> Option<bool> {
        for rule in self.rules.iter().rev() {
            if rule.directory && !directory {
                continue;
            }
            let name = if rule.relative {
                let name = &path.as_os_str().as_encoded_bytes()[rule.base_len..];
                if name.first().is_some_and(|&b| project_separator(b)) { &name[1..] } else { name }
            } else {
                leaf.as_encoded_bytes()
            };
            if inventory_glob(&rule.pattern, name, &mut self.matches_left)? {
                return Some(!rule.include);
            }
        }
        Some(false)
    }
}

struct InventoryDir {
    entries: std::fs::ReadDir,
    rule_start: usize,
}

fn scan_inventory(
    start: &Path,
    home: &Path,
    discover: bool,
    cancelled: &AtomicBool,
    checked: bool,
    excluded: Option<&Path>,
    mut publish: impl FnMut(Vec<(PathBuf, Option<String>)>, usize) -> bool,
) -> std::io::Result<ProjectInventory> {
    let mut status = ProjectInventory::default();
    let real_start;
    let start = if checked { real_start = std::fs::canonicalize(start)?; &real_start } else { start };
    let excluded = excluded.map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_owned()));
    let excluded = |path: &Path| excluded.as_ref().is_some_and(|p| path.starts_with(p));
    if discover {
        // A lexical parent of the visited file can be a symlink to home or to a volume root.
        // Inspect the target here, not on the input thread; keep lexical labels for the scan.
        let real = std::fs::canonicalize(start)?;
        check_read_cancelled(cancelled)?;
        if real.parent().is_none()
            || real == home
            || std::fs::canonicalize(home).is_ok_and(|home| real == home)
        {
            return Ok(status);
        }
    }
    let Some(root) = (if discover && !excluded(start) { project_root(start, home, cancelled)? } else { Some(start) }) else {
        return Ok(status);
    };
    check_read_cancelled(cancelled)?;
    let project = checked.then(|| sys::ProjectRoot::open(root)).transpose()?;
    let root = project.as_ref().map_or(root, |p| p.path.as_path());
    if let Some(p) = &project { status.root = Some((p.path.clone(), p.identity().to_owned())); }
    if excluded(root) { return Ok(status) }
    let mut ignores = InventoryIgnores::default();
    let mut dirs = vec![InventoryDir { entries: std::fs::read_dir(root)?, rule_start: 0 }];
    if !ignores.read(root, cancelled, &mut status, project.as_ref())? {
        return Ok(status);
    }
    let mut batch = Vec::new();
    let (mut count, mut raw, mut visited) = (0, 0, 1);
    let mut last_publish = Instant::now();
    while let Some(dir) = dirs.last_mut() {
        check_read_cancelled(cancelled)?;
        let Some(entry) = dir.entries.next() else {
            ignores.rules.truncate(dir.rule_start);
            dirs.pop();
            continue;
        };
        if raw == INVENTORY_RAW_LIMIT {
            status.truncated = true;
            break;
        }
        raw += 1;
        if !batch.is_empty() && last_publish.elapsed() >= Duration::from_millis(8) {
            if !publish(std::mem::take(&mut batch), count) {
                return Ok(status);
            }
            last_publish = Instant::now();
        }
        let Ok(entry) = entry else {
            status.skipped_dirs += 1;
            ignores.rules.truncate(dir.rule_start);
            dirs.pop();
            continue;
        };
        let name = entry.file_name();
        if name.as_encoded_bytes().starts_with(b".") {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() && project_dependency_dir(&name) {
            continue;
        }
        if !kind.is_dir() && !kind.is_file() && !kind.is_symlink() {
            continue;
        }
        let path = entry.path();
        if excluded(&path) { continue; }
        match ignores.ignored(&path, &name, kind.is_dir()) {
            Some(false) => {}
            Some(true) => continue,
            None => {
                status.truncated = true;
                break;
            }
        }
        if kind.is_dir() {
            if visited == INVENTORY_DIR_LIMIT || dirs.len() == INVENTORY_DEPTH_LIMIT {
                status.truncated = true;
                continue;
            }
            visited += 1;
            // Make discoveries visible before a descendant can block in the kernel.
            if !batch.is_empty() && (count == batch.len() || last_publish.elapsed() >= Duration::from_millis(8)) {
                if !publish(std::mem::take(&mut batch), count) {
                    return Ok(status);
                }
                last_publish = Instant::now();
            }
            check_read_cancelled(cancelled)?;
            let Ok(entries) = std::fs::read_dir(&path) else {
                status.skipped_dirs += 1;
                continue;
            };
            let rule_start = ignores.rules.len();
            if ignores.read(&path, cancelled, &mut status, project.as_ref())? {
                dirs.push(InventoryDir { entries, rule_start });
            } else {
                ignores.rules.truncate(rule_start);
            }
            continue;
        }
        // Keep links to files, not links to directories or special files. Never descend a link.
        if kind.is_symlink() {
            check_read_cancelled(cancelled)?;
            if !std::fs::metadata(&path).is_ok_and(|m| m.is_file()) {
                continue;
            }
        }
        if count == PROJECT_LIMIT {
            status.truncated = true;
            break;
        }
        if batch.is_empty() {
            batch.reserve_exact(INVENTORY_BATCH);
        }
        let (path, revision) = if let Some(project) = &project {
            let path = if kind.is_symlink() {
                let Ok(real) = std::fs::canonicalize(path) else { continue };
                if excluded(&real) { continue }
                real
            } else { path };
            let Ok(revision) = project.revision(&path) else { continue };
            (path, Some(revision))
        } else { (path, None) };
        batch.push((path, revision));
        count += 1;
        if batch.len() == INVENTORY_BATCH {
            if !publish(std::mem::take(&mut batch), count) {
                return Ok(status);
            }
            last_publish = Instant::now();
        }
    }
    check_read_cancelled(cancelled)?;
    if !batch.is_empty() {
        publish(batch, count);
    }
    Ok(status)
}

enum FileWork {
    Preview(PathBuf),
    Visit(PathBuf, Option<ReadGuard>, u64, Option<PathBuf>),
    Diagnostic(PathBuf, Option<PathBuf>),
    Regular(PathBuf, u64, Option<PathBuf>),
    Part(PathBuf, u64, u64, Option<PathBuf>),
    Save(save_io::Work),
    Directory(directory_io::Work),
    #[cfg(unix)]
    Index(worktree_index::Work),
    Inventory { start: PathBuf, home: PathBuf, discover: bool, checked: bool, excluded: Option<PathBuf> },
}

impl FileWork {
    fn failed(&self, error: String) -> FileReply {
        match self {
            Self::Preview(_) => FileReply::Preview(None),
            Self::Visit(..) => FileReply::Visit(Err(error)),
            Self::Diagnostic(..) => FileReply::Diagnostic(None),
            Self::Regular(..) => FileReply::Regular(Err(error)),
            Self::Part(..) => FileReply::Part(Err(error)),
            Self::Save(_) => FileReply::Save(Err(std::io::Error::other(error))),
            Self::Directory(_) => FileReply::DirectoryDone(Err(error)),
            #[cfg(unix)]
            Self::Index(_) => FileReply::Index(Err(error)),
            Self::Inventory { .. } => FileReply::InventoryDone(Err(error)),
        }
    }
}

enum FileReply {
    Preview(Option<Vec<u8>>),
    Visit(Result<Option<VisitSnapshot>, String>),
    Diagnostic(Option<sys::DiagnosticIdentity>),
    Regular(Result<Option<Vec<u8>>, String>),
    Part(Result<Option<sys::FilePart>, String>),
    Save(std::io::Result<save_io::Receipt>),
    Names(Vec<(PathBuf, Option<String>)>, usize),
    DirectoryBatch(directory_io::Batch),
    DirectoryDone(Result<directory_io::Status, String>),
    #[cfg(unix)]
    Index(Result<worktree_index::Reply, String>),
    InventoryDone(Result<ProjectInventory, String>),
}

struct FileRequest {
    id: u32,
    work: FileWork,
    cancelled: Arc<AtomicBool>,
}

enum FileMessage {
    Queued(FileRequest),
    History { path: OsString, prefix: save_io::Chunk, tail: Vec<u8>, done: mpsc::Sender<Result<save_io::Chunk, String>> },
}

#[derive(Clone)]
struct FileReplies {
    tx: mpsc::Sender<(u32, FileReply)>,
    #[cfg(unix)]
    wake: Option<sys::FileReplyWaker>,
}

impl FileReplies {
    fn channel() -> (Self, mpsc::Receiver<(u32, FileReply)>) {
        let (tx, rx) = mpsc::channel();
        (Self {
            tx,
            #[cfg(unix)]
            wake: sys::file_reply_waker(),
        }, rx)
    }

    fn can_wake(&self) -> bool {
        #[cfg(unix)]
        { self.wake.is_some() }
        #[cfg(not(unix))]
        { false }
    }

    fn send(&self, id: u32, reply: FileReply) -> bool {
        // Publish first: a wait may consume the byte immediately, then look for the reply.
        if self.tx.send((id, reply)).is_err() {
            return false;
        }
        #[cfg(unix)]
        if let Some(wake) = &self.wake {
            wake.notify();
        }
        true
    }
}

fn file_worker(name: &str, reply: FileReplies) -> std::io::Result<mpsc::Sender<FileMessage>> {
    let (requests, run) = file_worker_loop(reply);
    std::thread::Builder::new().name(name.into()).spawn(run)?;
    Ok(requests)
}

fn file_worker_loop(reply: FileReplies) -> (mpsc::Sender<FileMessage>, impl FnOnce() + Send) {
    let (requests, work) = mpsc::channel::<FileMessage>();
    (requests, move || {
        while let Ok(message) = work.recv() {
            let FileRequest { id, work, cancelled } = match message {
                FileMessage::Queued(request) => request,
                FileMessage::History { path, prefix, tail, done } => {
                    let _ = done.send(publish_history(&path, prefix, &tail));
                    continue;
                }
            };
            if cancelled.load(Ordering::Relaxed) {
                // Even a request cancelled before it starts has to free the lane.
                let completion = match &work {
                    FileWork::Visit(..) => Some(FileReply::Visit(Ok(None))),
                    FileWork::Diagnostic(..) => Some(FileReply::Diagnostic(None)),
                    FileWork::Regular(..) => Some(FileReply::Regular(Ok(None))),
                    FileWork::Part(..) => Some(FileReply::Part(Ok(None))),
                    FileWork::Save(_) => Some(FileReply::Save(Err(std::io::ErrorKind::ConnectionAborted.into()))),
                    FileWork::Directory(_) => Some(FileReply::DirectoryDone(Ok(directory_io::Status::Rows))),
                    #[cfg(unix)]
                    FileWork::Index(_) => Some(FileReply::Index(Err("cancelled".into()))),
                    FileWork::Inventory { .. } => Some(FileReply::InventoryDone(Ok(ProjectInventory::default()))),
                    FileWork::Preview(_) => None,
                };
                if let Some(event) = completion {
                    reply.send(id, event);
                }
                continue;
            }
            let send = |event| !cancelled.load(Ordering::Relaxed) && reply.send(id, event);
            match work {
                FileWork::Preview(path) => { send(FileReply::Preview(read_preview(&path))); }
                FileWork::Save(work) => { reply.send(id, FileReply::Save(work.run(&cancelled))); }
                // The lane needs completion even after the editor has dropped the callback.
                FileWork::Visit(path, guard, limit, excluded) => {
                    let result = read_guarded_visit(&path, &cancelled, limit, true, false, guard.as_ref(), excluded.as_deref());
                    let result = if cancelled.load(Ordering::Relaxed) {
                        Ok(None)
                    } else {
                        result.map(Some).map_err(|e| sys_msg(&e))
                    };
                    reply.send(id, FileReply::Visit(result));
                }
                FileWork::Diagnostic(path, excluded) => {
                    let receipt = sys::diagnostic_identity(&path, excluded.as_deref(), || check_read_cancelled(&cancelled)).ok().filter(|id| {
                        let name = id.real.as_os_str();
                        name.as_encoded_bytes().len() <= DIAGNOSTIC_PATH_LIMIT || os_string::to_utf16(name).len() <= DIAGNOSTIC_PATH_LIMIT
                    });
                    reply.send(id, FileReply::Diagnostic(receipt));
                }
                FileWork::Regular(path, limit, excluded) => {
                    let result = sys::read_regular_snapshot(&path, excluded.as_deref(), |file|
                        read_regular_with(file, limit, VisitReader { reader: file, cancelled: &cancelled }));
                    reply.send(id, FileReply::Regular(result.map_err(|e| sys_msg(&e))));
                }
                FileWork::Part(path, limit, from, excluded) => {
                    let result = sys::read_regular_part(&path, excluded.as_deref(), |file|
                        read_part(file, limit, from, |reader| VisitReader { reader, cancelled: &cancelled }));
                    reply.send(id, FileReply::Part(result.map_err(|e| sys_msg(&e))));
                }
                FileWork::Directory(work) => {
                    let result = work.run(&cancelled, |batch| send(FileReply::DirectoryBatch(batch)));
                    reply.send(id, FileReply::DirectoryDone(result.map_err(|e| sys_msg(&e))));
                }
                #[cfg(unix)]
                FileWork::Index(work) => {
                    reply.send(id, FileReply::Index(work.run().map_err(|e| sys_msg(&e))));
                }
                FileWork::Inventory { start, home, discover, checked, excluded } => {
                    let result = scan_inventory(&start, &home, discover, &cancelled, checked, excluded.as_deref(), |batch, count| {
                        send(FileReply::Names(batch, count))
                    });
                    reply.send(id, FileReply::InventoryDone(result.map_err(|e| sys_msg(&e))));
                }
            }
        }
    })
}

const FILE_LANE_WORKERS: usize = 3;
const INVENTORY_QUEUE_LIMIT: usize = 16;

struct FileWorker {
    requests: mpsc::Sender<FileMessage>,
    active: Option<(u32, Arc<AtomicBool>)>,
}

struct FileLane {
    name: &'static str,
    workers: [Option<FileWorker>; FILE_LANE_WORKERS],
    queued: VecDeque<FileRequest>,
}

impl FileLane {
    fn new(name: &'static str) -> Self {
        Self { name, workers: Default::default(), queued: VecDeque::new() }
    }

    fn cancel(&mut self, id: u32, reply: &FileReplies) {
        self.queued.retain(|request| request.id != id);
        self.dispatch(reply);
    }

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
        // Run one live request at a time per lane. If its OS call outlives cancellation, leave
        // that worker occupied, but let a free worker take the next request.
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
                match file_worker(self.name, reply.clone()) {
                    Ok(requests) => *slot = Some(FileWorker { requests, active: None }),
                    Err(e) => {
                        reply.send(id, request.work.failed(sys_msg(&e)));
                        continue;
                    }
                }
            }
            let worker = slot.as_mut().unwrap();
            if let Err(mpsc::SendError(FileMessage::Queued(request))) = worker.requests.send(FileMessage::Queued(request)) {
                *slot = None;
                reply.send(id, request.work.failed("file I/O worker stopped".into()));
            } else {
                worker.active = Some((id, cancelled));
                return;
            }
        }
    }
}

struct PendingFile {
    receive: v8::Global<v8::Function>,
    cancelled: Arc<AtomicBool>,
    write: bool,
}

impl Drop for PendingFile {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}

struct FileIo {
    preview: Option<mpsc::Sender<FileMessage>>,
    inventory: FileLane,
    directories: FileLane,
    visits: FileLane,
    saves: FileLane,
    save_image: Option<save_io::ImageCache>,
    last_writer: Option<usize>,
    reply: FileReplies,
    replies: mpsc::Receiver<(u32, FileReply)>,
    next_reply: Option<(u32, FileReply)>,
    pending: HashMap<u32, PendingFile>,
    seq: u32,
}

impl FileIo {
    fn new() -> Self {
        let (reply, replies) = FileReplies::channel();
        Self {
            preview: None,
            inventory: FileLane::new("edwin-file-inventory"),
            directories: FileLane::new("edwin-directory"),
            visits: FileLane::new("edwin-file-read"),
            saves: FileLane::new("edwin-file-save"),
            save_image: None,
            last_writer: None,
            reply,
            replies,
            next_reply: None,
            pending: HashMap::new(),
            seq: 0,
        }
    }

    fn queue(&mut self, work: FileWork, receive: v8::Global<v8::Function>) -> std::io::Result<u32> {
        self.seq = self.seq.wrapping_add(1);
        while self.pending.contains_key(&self.seq) || self.visits.active(self.seq) || self.inventory.active(self.seq)
            || self.directories.active(self.seq) || self.saves.active(self.seq) {
            self.seq = self.seq.wrapping_add(1);
        }
        let id = self.seq;
        let cancelled = Arc::new(AtomicBool::new(false));
        let write = matches!(&work, FileWork::Save(job) if job.writes());
        let request = FileRequest { id, work, cancelled: cancelled.clone() };
        // An inventory or slow volume must not starve the bounded preview lane.
        match &request.work {
            FileWork::Save(_) => {
                if self.saves.queued.len() >= INVENTORY_QUEUE_LIMIT {
                    return Err(std::io::Error::other("save I/O queue is full"));
                }
                self.saves.queued.push_back(request);
                self.saves.dispatch(&self.reply);
            }
            FileWork::Visit(..) | FileWork::Regular(..) | FileWork::Part(..) => {
                self.visits.queued.push_back(request);
                self.visits.dispatch(&self.reply);
            }
            FileWork::Directory(_) | FileWork::Diagnostic(..) => {
                if self.directories.queued.len() == INVENTORY_QUEUE_LIMIT {
                    return Err(std::io::Error::other("directory I/O queue is full"));
                }
                self.directories.queued.push_back(request);
                self.directories.dispatch(&self.reply);
            }
            #[cfg(unix)]
            FileWork::Index(_) => {
                if self.directories.queued.len() >= INVENTORY_QUEUE_LIMIT {
                    return Err(std::io::Error::other("directory I/O queue is full"));
                }
                self.directories.queued.push_back(request);
                self.directories.dispatch(&self.reply);
            }
            FileWork::Inventory { .. } => {
                if self.inventory.queued.len() == INVENTORY_QUEUE_LIMIT {
                    return Err(std::io::Error::other("project inventory queue is full"));
                }
                self.inventory.queued.push_back(request);
                self.inventory.dispatch(&self.reply);
            }
            FileWork::Preview(_) => {
                if self.preview.is_none() {
                    self.preview = Some(file_worker("edwin-file-preview", self.reply.clone())?);
                }
                if self.preview.as_ref().unwrap().send(FileMessage::Queued(request)).is_err() {
                    self.preview = None;
                    return Err(std::io::Error::other("file I/O worker stopped"));
                }
            }
        }
        self.pending.insert(id, PendingFile { receive, cancelled, write });
        Ok(id)
    }

    fn cancel(&mut self, id: u32) {
        // Once accepted, only the checked writer can say what reached disk. Keep its
        // callback live even when the caller's editor task is no longer interested.
        if self.pending.get(&id).is_some_and(|p| p.write) { return }
        let Some(pending) = self.pending.remove(&id) else { return };
        drop(pending); // Set the flag before the lane looks for a replacement.
        self.visits.cancel(id, &self.reply);
        self.inventory.cancel(id, &self.reply);
        self.directories.cancel(id, &self.reply);
        self.saves.cancel(id, &self.reply);
    }
}

/// Drop V8 callbacks before disposing the editor isolate, without joining a blocked filesystem call.
pub struct FileIoRuntime;

impl Drop for FileIoRuntime {
    fn drop(&mut self) {
        FILE_IO.with(|io| drop(io.borrow_mut().take()));
        #[cfg(unix)]
        worktree_index::clear();
        #[cfg(unix)]
        vc_policy::clear();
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
    let project = if args.get(3).is_undefined() { None } else {
        let Some(root) = arg_os(scope, &args, 3) else { return };
        Some((root.into(), arg_str(scope, &args, 4)))
    };
    let listed = args.get(5).is_string().then(|| (arg_str(scope, &args, 5), arg_str(scope, &args, 6)));
    let guard = args.get(2).is_string().then(|| ReadGuard { revision: arg_str(scope, &args, 2), project, listed });
    let limit = if args.get(7).is_undefined() { MAX_FILE_BYTES }
        else if let Some(limit) = file_byte_limit(args.get(7)) { limit.min(MAX_FILE_BYTES) }
        else { return throw(scope, "invalid file byte limit") };
    let excluded = if args.get(8).is_undefined() { None } else {
        let Some(p) = arg_os(scope, &args, 8) else { return }; Some(p.into())
    };
    queue_file(scope, args.get(1), rv, FileWork::Visit(path.into(), guard, limit, excluded));
}

const DIAGNOSTIC_PATH_LIMIT: usize = 4096; // UTF-16 units, like the compiler's location parser.
fn diagnostic_identity(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let bounded_path = |scope: &mut v8::HandleScope, i| {
        let Ok(s) = args.get(i).try_cast::<v8::String>() else { throw(scope, "expected diagnostic path"); return None };
        if s.length() > DIAGNOSTIC_PATH_LIMIT { throw(scope, "diagnostic path is too long"); return None }
        arg_os(scope, &args, i).map(PathBuf::from)
    };
    let Some(path) = bounded_path(scope, 0) else { return };
    let excluded = if args.get(2).is_undefined() { None } else {
        let Some(p) = bounded_path(scope, 2) else { return }; Some(p)
    };
    queue_file(scope, args.get(1), rv, FileWork::Diagnostic(path, excluded));
}

fn read_regular_file_async(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let Some(limit) = file_byte_limit(args.get(1)) else { return throw(scope, "invalid file byte limit") };
    let excluded = if args.get(3).is_undefined() { None } else {
        let Some(p) = arg_os(scope, &args, 3) else { return };
        Some(PathBuf::from(p))
    };
    let limit = limit.min(MAX_FILE_BYTES);
    let work = if args.get(4).is_undefined() { FileWork::Regular(path.into(), limit, excluded) } else {
        let Some(from) = file_byte_limit(args.get(4)) else { return throw(scope, "invalid file offset") };
        FileWork::Part(path.into(), limit, from, excluded)
    };
    queue_file(scope, args.get(2), rv, work);
}

fn inventory_files(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(start) = arg_os(scope, &args, 0) else { return };
    let Some(home) = arg_os(scope, &args, 1) else { return };
    let discover = args.get(2).boolean_value(scope);
    let checked = args.get(4).is_true();
    let excluded = if args.get(5).is_undefined() { None } else {
        let Some(path) = arg_os(scope, &args, 5) else { return }; Some(path.into())
    };
    queue_file(scope, args.get(3), rv, FileWork::Inventory { start: start.into(), home: home.into(), discover, checked, excluded });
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
    FILE_IO.with_borrow(|io| io.as_ref().is_some_and(|io| !io.pending.is_empty() || io.next_reply.is_some()))
}

pub fn limit_file_io_wait(ms: f64) -> f64 {
    FILE_IO.with_borrow(|io| {
        let Some(io) = io else { return ms };
        if io.next_reply.is_some() {
            return 0.0;
        }
        if io.pending.is_empty() || io.reply.can_wake() {
            return ms;
        }
        let saving = cfg!(windows) && io.saves.workers.iter().flatten().any(|w| w.active.is_some());
        let poll_ms = if saving { 1.0 } else { 4.0 };
        if ms < 0.0 { poll_ms } else { ms.min(poll_ms) }
    })
}

pub fn pump_file_io(scope: &mut v8::HandleScope) {
    let deadline = Instant::now() + Duration::from_millis(3);
    loop {
        let scope = &mut v8::HandleScope::new(scope);
        let tc = &mut v8::TryCatch::new(scope);
        let next = FILE_IO.with(|io| {
            let mut io = io.borrow_mut();
            let io = io.as_mut()?;
            while let Some((id, reply)) = io.next_reply.take().or_else(|| io.replies.try_recv().ok()) {
                if Instant::now() >= deadline {
                    // wait() may have drained the notification for this reply. Keep it
                    // for the next turn and make that turn run without sleeping.
                    io.next_reply = Some((id, reply));
                    break;
                }
                if matches!(&reply, FileReply::Save(Ok(save_io::Receipt::Written(_)))) {
                    io.last_writer = io.saves.workers.iter().position(|w| w.as_ref()
                        .and_then(|w| w.active.as_ref()).is_some_and(|(active, _)| *active == id));
                }
                let lane = match &reply {
                    FileReply::Visit(_) | FileReply::Regular(_) | FileReply::Part(_) => Some(&mut io.visits),
                    FileReply::Save(_) => Some(&mut io.saves),
                    FileReply::InventoryDone(_) => Some(&mut io.inventory),
                    FileReply::DirectoryDone(_) | FileReply::Diagnostic(_) => Some(&mut io.directories),
                    #[cfg(unix)]
                    FileReply::Index(_) => Some(&mut io.directories),
                    _ => None,
                };
                if let Some(lane) = lane {
                    lane.completed(id);
                    lane.dispatch(&io.reply);
                }
                let Some(pending) = io.pending.get(&id) else { continue };
                let receive = v8::Local::new(tc, &pending.receive);
                if !matches!(&reply, FileReply::Names(..) | FileReply::DirectoryBatch(_)) {
                    io.pending.remove(&id);
                }
                return Some((receive, reply));
            }
            None
        });
        let Some((receive, reply)) = next else { break };
        let null = v8::null(tc).into();
        let mut args = [null; 5];
        let argc = match reply {
            FileReply::Preview(bytes) => {
                args[0] = bytes.and_then(|bytes| byte_array(tc, bytes)).map_or(null, Into::into);
                1
            }
            FileReply::Visit(result) => {
                let mut argc = 3;
                match result {
                    Ok(Some(sys::DiskRead::File { data: bytes, revision, disk })) => {
                        if let Some(bytes) = byte_array(tc, bytes) {
                            args[0] = bytes.into();
                            args[1] = v8::String::new(tc, &revision).unwrap().into();
                            args[3] = disk_file_revision(tc, &disk).into();
                            argc = 4;
                        } else {
                            args[2] = v8::String::new(tc, "byte array too long for V8").unwrap().into();
                        }
                    }
                    Ok(Some(sys::DiskRead::Missing(parent))) => {
                        args[3] = disk_state_object(tc, "missing", &[("parent", &parent)]).into();
                        argc = 4;
                    }
                    Ok(Some(sys::DiskRead::Other(message))) => args[2] = v8::String::new(tc, message).unwrap().into(),
                    Ok(None) => {}
                    Err(error) => args[2] = v8::String::new(tc, &error).unwrap().into(),
                }
                argc
            }
            FileReply::Diagnostic(id) => {
                if let Some(id) = id {
                    let obj = v8::Object::new(tc);
                    let real = os_string::to_js(tc, id.real.as_os_str()).unwrap();
                    set(tc, obj, "real", real.into());
                    set_text(tc, obj, "stamp", &id.stamp);
                    set_text(tc, obj, "entry", &id.entry);
                    set_text(tc, obj, "referent", &id.referent);
                    args[0] = obj.into();
                }
                1
            }
            FileReply::Regular(result) => {
                match result {
                    Ok(Some(bytes)) => match byte_array(tc, bytes) {
                        Some(bytes) => args[0] = bytes.into(),
                        None => args[1] = v8::String::new(tc, "byte array too long for V8").unwrap().into(),
                    },
                    Ok(None) => {}
                    Err(error) => args[1] = v8::String::new(tc, &error).unwrap().into(),
                }
                2
            }
            FileReply::Part(result) => {
                match result {
                    Ok(Some(part)) => match byte_array(tc, part.bytes) {
                        Some(bytes) => {
                            args[0] = bytes.into();
                            args[2] = v8::Number::new(tc, part.size as f64).into();
                            args[3] = v8::String::new(tc, &part.identity).unwrap().into();
                        }
                        None => args[1] = v8::String::new(tc, "byte array too long for V8").unwrap().into(),
                    },
                    Ok(None) => {}
                    Err(error) => args[1] = v8::String::new(tc, &error).unwrap().into(),
                }
                4
            }
            FileReply::Save(result) => {
                match result {
                    Ok(receipt) => args[0] = receipt.to_js(tc).into(),
                    Err(error) => args[1] = save_io::error(tc, &error),
                }
                2
            }
            FileReply::DirectoryBatch(batch) => {
                let partial = matches!(batch, directory_io::Batch::Index(_, true));
                args[0] = batch.to_js(tc).into();
                if partial { args[3] = v8::Boolean::new(tc, true).into(); 4 } else { 1 }
            }
            FileReply::DirectoryDone(status) => {
                match status {
                    Ok(status) => args[1] = status.to_js(tc),
                    Err(error) => args[2] = v8::String::new(tc, &error).unwrap().into(),
                }
                3
            }
            #[cfg(unix)]
            FileReply::Index(result) => {
                match result {
                    Ok(value) => args[0] = value.into_js(tc),
                    Err(error) => args[1] = v8::String::new(tc, &error).unwrap().into(),
                }
                2
            }
            FileReply::Names(batch, count) => {
                let names = v8::Array::new(tc, batch.len() as i32);
                let revisions = batch.first().is_some_and(|(_, r)| r.is_some()).then(|| v8::Array::new(tc, batch.len() as i32));
                for (i, (name, revision)) in batch.iter().enumerate() {
                    if let (Some(a), Some(r)) = (revisions, revision) {
                        let r = v8::String::new(tc, r).unwrap();
                        a.set_index(tc, i as u32, r.into());
                    }
                    let value = os_string::to_js(tc, name.as_os_str()).unwrap().into();
                    names.set_index(tc, i as u32, value);
                }
                args[0] = names.into();
                args[1] = v8::Integer::new_from_unsigned(tc, count as u32).into();
                if let Some(revisions) = revisions { args[4] = revisions.into(); 5 } else { 2 }
            }
            FileReply::InventoryDone(result) => {
                match result {
                    Ok(status) => {
                        let value = v8::Object::new(tc);
                        if let Some((root, identity)) = status.root {
                            let path = os_string::to_js(tc, root.as_os_str()).unwrap();
                            set(tc, value, "root", path.into());
                            set_text(tc, value, "rootIdentity", &identity);
                        }
                        if status.truncated {
                            let key = v8::String::new(tc, "truncated").unwrap().into();
                            let yes = v8::Boolean::new(tc, true).into();
                            value.set(tc, key, yes);
                        }
                        if status.skipped_dirs > 0 {
                            let key = v8::String::new(tc, "skippedDirs").unwrap().into();
                            let count = v8::Integer::new_from_unsigned(tc, status.skipped_dirs).into();
                            value.set(tc, key, count);
                        }
                        args[2] = value.into();
                    }
                    Err(error) => args[3] = v8::String::new(tc, &error).unwrap().into(),
                }
                4
            }
        };
        let recv = v8::undefined(tc).into();
        receive.call(tc, recv, &args[..argc]);
        tc.perform_microtask_checkpoint();
    }
}

#[cfg(test)]
mod file_io_tests {
    use super::*;

    #[cfg(unix)]
    pub(super) fn wait_for_file_wake(fd: std::os::fd::RawFd, ms: i32) -> bool {
        let mut p = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        loop {
            let n = unsafe { libc::poll(&mut p, 1, ms) };
            if n >= 0 {
                return p.revents & libc::POLLIN != 0;
            }
            assert_eq!(std::io::Error::last_os_error().kind(), std::io::ErrorKind::Interrupted);
        }
    }

    #[cfg(unix)]
    pub(super) fn file_wake_channel() -> (FileReplies, mpsc::Receiver<(u32, FileReply)>, std::os::fd::RawFd) {
        let prior = sys::poll_fds();
        let (reply, result) = FileReplies::channel();
        // Watch only the new thread-local descriptor; skip the process-wide signal
        // pipe, which could be initialized by a concurrent subprocess test.
        let (fd, _) = sys::poll_fds().into_iter().skip(1).find(|f| !prior[1..].contains(f)).unwrap();
        (reply, result, fd)
    }

    #[cfg(unix)]
    #[test]
    fn file_wake_inventory_batch_and_completion_each_notify() {
        let path = std::env::temp_dir().join(format!("edwin-wake-inventory-{}", std::process::id()));
        std::fs::create_dir(&path).unwrap();
        std::fs::write(path.join("one"), "").unwrap();
        let (reply, result, fd) = file_wake_channel();
        let worker = file_worker("edwin-test-inventory-wake", reply).unwrap();
        worker.send(FileMessage::Queued(FileRequest {
            id: 1,
            work: FileWork::Inventory { start: path.clone(), home: path.clone(), discover: false, checked: false, excluded: None },
            cancelled: Arc::new(AtomicBool::new(false)),
        })).unwrap();
        assert!(matches!(result.recv_timeout(Duration::from_secs(2)), Ok((1, FileReply::Names(..)))));
        assert!(matches!(result.recv_timeout(Duration::from_secs(2)), Ok((1, FileReply::InventoryDone(Ok(_))))));
        std::fs::remove_dir_all(path).unwrap();
        assert!(wait_for_file_wake(fd, 500));
        // Take just one notification, independently of wait() which can drain them together.
        let mut byte = 0u8;
        assert_eq!(unsafe { libc::read(fd, (&mut byte as *mut u8).cast(), 1) }, 1);
        assert!(wait_for_file_wake(fd, 500), "the inventory batch did not notify independently of completion");
        sys::wait(0);
        assert!(!wait_for_file_wake(fd, 0));
    }

    #[cfg(unix)]
    #[test]
    fn file_wake_disconnected_lane_reports_its_error() {
        let (reply, result, fd) = file_wake_channel();
        let mut lane = FileLane::new("edwin-test-dead-lane");
        let (requests, worker) = mpsc::channel();
        drop(worker);
        lane.workers[0] = Some(FileWorker { requests, active: None });
        lane.queued.push_back(FileRequest {
            id: 1,
            work: FileWork::Regular(PathBuf::new(), 0, None),
            cancelled: Arc::new(AtomicBool::new(false)),
        });
        lane.dispatch(&reply);
        assert!(wait_for_file_wake(fd, 500), "the editor would sleep through a worker failure");
        assert!(matches!(result.try_recv(), Ok((1, FileReply::Regular(Err(message))))
            if message == "file I/O worker stopped"));
    }

    #[cfg(unix)]
    fn with_file_io(f: impl FnOnce(&mut v8::HandleScope) + Send + 'static) {
        crate::snapshot::on_v8(move || {
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            let _runtime = FileIoRuntime;
            FILE_IO.with(|io| *io.borrow_mut() = Some(FileIo::new()));
            f(scope);
        });
    }

    #[cfg(unix)]
    fn file_io_script<'s>(scope: &mut v8::HandleScope<'s>, source: &str) -> v8::Local<'s, v8::Value> {
        let js = v8::String::new(scope, source).unwrap();
        v8::Script::compile(scope, js, None).unwrap().run(scope).unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn file_wake_outstanding_read_preserves_editor_timeout() {
        with_file_io(|scope| {
            let receive = v8::Local::<v8::Function>::try_from(file_io_script(scope, "() => {}")).unwrap();
            FILE_IO.with(|io| {
                io.borrow_mut().as_mut().unwrap().pending.insert(1, PendingFile {
                    receive: v8::Global::new(scope, receive),
                    cancelled: Arc::new(AtomicBool::new(false)),
                    write: false,
                });
            });
            pump_file_io(scope);
            assert_eq!(limit_file_io_wait(-1.0), -1.0, "an outstanding read must not set a polling timeout");
            assert_eq!(limit_file_io_wait(75.0), 75.0);
            // A missing wake socket (also the non-Unix path) still needs a timer.
            FILE_IO.with_borrow_mut(|io| io.as_mut().unwrap().reply.wake = None);
            assert_eq!(limit_file_io_wait(-1.0), 4.0);
            assert_eq!(limit_file_io_wait(75.0), 4.0);
            assert_eq!(limit_file_io_wait(1.0), 1.0);
        });
    }

    #[cfg(unix)]
    #[test]
    fn file_wake_budgeted_pump_services_backlog_after_wait_drains_socket() {
        with_file_io(|scope| {
            let receive = v8::Local::<v8::Function>::try_from(file_io_script(scope, r#"
                let turns = 0;
                () => {
                    if (++turns === 1) {
                        const deadline = Date.now() + 10;
                        while (Date.now() < deadline) {}
                    }
                }
            "#)).unwrap();
            FILE_IO.with(|io| {
                let mut io = io.borrow_mut();
                let io = io.as_mut().unwrap();
                for id in 1..=2 {
                    io.pending.insert(id, PendingFile {
                        receive: v8::Global::new(scope, receive),
                        cancelled: Arc::new(AtomicBool::new(false)),
                        write: false,
                    });
                    assert!(io.reply.send(id, FileReply::Preview(None)));
                }
            });
            sys::wait(0);
            let mut turns = 0;
            for _ in 0..10 {
                pump_file_io(scope);
                turns = file_io_script(scope, "turns").int32_value(scope).unwrap();
                if turns != 0 { break }
            }
            assert_eq!(turns, 1, "the slow callback must use up this turn's reply budget");
            assert_eq!(limit_file_io_wait(-1.0), 0.0, "there is no wake left for the queued reply");
            sys::wait(0);
            pump_file_io(scope);
            assert_eq!(file_io_script(scope, "turns").int32_value(scope), Some(2));
            assert_eq!(limit_file_io_wait(-1.0), -1.0);
        });
    }

    #[test]
    fn preview_reads_a_bounded_byte_prefix() {
        let path = std::env::temp_dir().join(format!("edwin-preview-text-{}", std::process::id()));
        let mut bytes = vec![b'x'; PREVIEW_BYTES - 1];
        bytes.extend_from_slice("€".as_bytes());
        bytes.push(0xff);
        std::fs::write(&path, &bytes).unwrap();
        let excerpt = read_preview(&path).unwrap();
        assert_eq!(excerpt, &bytes[..=PREVIEW_BYTES]);
        std::fs::write(&path, &bytes[..PREVIEW_BYTES]).unwrap();
        assert_eq!(read_preview(&path).as_deref(), Some(&bytes[..PREVIEW_BYTES]));
        std::fs::write(&path, b"text\xff\xe2").unwrap();
        assert_eq!(read_preview(&path).as_deref(), Some(&b"text\xff\xe2"[..]));
        std::fs::write(&path, b"").unwrap();
        assert_eq!(read_preview(&path).as_deref(), Some(&b""[..]));
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn diagnostic_worker_observes_metadata_even_when_the_file_is_too_large_to_visit() {
        let path = std::env::temp_dir().join(format!("edwin-diagnostic-metadata-{}", std::process::id()));
        std::fs::File::create(&path).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
        #[cfg(unix)]
        let (reply, completion, fd) = file_wake_channel();
        #[cfg(not(unix))]
        let (reply, completion) = FileReplies::channel();
        let worker = file_worker("edwin-test-diagnostic", reply).unwrap();
        worker.send(FileMessage::Queued(FileRequest { id: 1, work: FileWork::Diagnostic(path.clone(), None),
            cancelled: Arc::new(AtomicBool::new(false)) })).unwrap();
        #[cfg(unix)]
        assert!(wait_for_file_wake(fd, 5000), "diagnostic reply did not wake the idle frame");
        let (1, FileReply::Diagnostic(Some(id))) = completion.recv_timeout(Duration::from_secs(5)).unwrap()
            else { panic!("no diagnostic receipt") };
        assert_eq!(id.real.canonicalize().unwrap(), path.canonicalize().unwrap());
        #[cfg(windows)]
        assert!(!id.real.as_os_str().as_encoded_bytes().contains(&b'\\'), "expected editor path spelling");
        assert_eq!(Some(id.stamp), sys::file_stamp(&path));
        assert_eq!(id.entry, sys::dired_entry(&path).unwrap().revision);
        assert_eq!(id.referent, sys::file_revision(&std::fs::File::open(&path).unwrap()).unwrap());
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
        assert!(matches!(read_visit(&path, &AtomicBool::new(false), MAX_FILE_BYTES, true, false),
            Ok(sys::DiskRead::Other("not a regular file"))));
        let opened = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&path)
            .unwrap();
        assert_eq!(read_preview_handle(opened), None);
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn completed_file_read_wakes_an_idle_native_frame() {
        let (reply, result, fd) = file_wake_channel();
        let worker = file_worker("edwin-test-file-wake", reply).unwrap();
        for cancelled in [false, true] {
            worker.send(FileMessage::Queued(FileRequest { id: 1, work: FileWork::Regular(std::env::current_exe().unwrap(), 1, None),
                cancelled: Arc::new(AtomicBool::new(cancelled)) })).unwrap();
            // A capped or cancelled read still needs to wake the frame to free the lane.
            assert!(wait_for_file_wake(fd, 500), "file reply did not wake the frame");
            let (id, event) = result.try_recv().unwrap();
            assert_eq!(id, 1);
            assert!(if cancelled { matches!(event, FileReply::Regular(Ok(None))) }
                else { matches!(event, FileReply::Regular(Err(_))) });
            sys::wait(0);
            assert!(!wait_for_file_wake(fd, 0), "an idle frame would spin after reading its reply");
        }
    }

    #[test]
    fn offloaded_visit_preserves_raw_bytes_and_exact_disk_versions() {
        let path = std::env::temp_dir().join(format!("edwin-offloaded-visit-{}", std::process::id()));
        let (reply, completion) = FileReplies::channel();
        let worker = file_worker("edwin-test-read", reply).unwrap();
        worker.send(FileMessage::Queued(FileRequest {
            id: 0,
            work: FileWork::Visit(path.clone(), None, MAX_FILE_BYTES, None),
            cancelled: Arc::new(AtomicBool::new(true)),
        })).unwrap();
        let (id, event) = completion.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(id, 0);
        assert!(matches!(event, FileReply::Visit(Ok(None))));
        let read = || {
            worker.send(FileMessage::Queued(FileRequest {
                id: 1,
                work: FileWork::Visit(path.clone(), None, MAX_FILE_BYTES, None),
                cancelled: Arc::new(AtomicBool::new(false)),
            })).unwrap();
            let (id, event) = completion.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(id, 1);
            let FileReply::Visit(result) = event else { panic!("expected a visit result") };
            result
        };
        let check = |bytes: &[u8]| {
            std::fs::write(&path, bytes).unwrap();
            let sys::DiskRead::File { data, revision, disk } = read().unwrap().unwrap() else { panic!("expected a file") };
            assert_eq!(data, bytes);
            let file = std::fs::File::open(&path).unwrap();
            assert_eq!(revision, sys::file_revision(&file).unwrap());
            assert_eq!(Some(disk.stamp), sys::file_stamp(&path));
            assert_eq!(disk.content, sys::disk_digest(bytes));
            revision
        };
        let text = format!("\u{feff}{}", "text 😸\r\n".repeat(256 * 1024));
        let revision = check(text.as_bytes());
        assert_ne!(check("\u{feff}mixed\r\nnewlines\nlast\r".as_bytes()), revision);
        check(b"\xff");
        check(b"");
        std::fs::File::create(&path).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
        assert_eq!(read().err(), Some(format!("file exceeds {MAX_FILE_BYTES} bytes")));
        std::fs::remove_file(&path).unwrap();
        assert!(matches!(read().unwrap(), Some(sys::DiskRead::Missing(_))));
        std::fs::create_dir(&path).unwrap();
        assert!(matches!(read().unwrap(), Some(sys::DiskRead::Other("is a directory"))));
        std::fs::remove_dir(path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn inventory_preserves_raw_paths_and_applies_ignore_rules() {
        use std::fs::{create_dir_all, remove_dir_all, write};
        use std::os::unix::{ffi::OsStrExt, fs::symlink};

        let root = std::env::temp_dir().join(format!("edwin-incremental-inventory-{}", std::process::id()));
        let raw = Path::new(OsStr::from_bytes(b"b\xff"));
        let stable_file = raw.join("stable.txt");
        create_dir_all(root.join(raw)).unwrap();
        create_dir_all(root.join("a/node_modules")).unwrap();
        create_dir_all(root.join("vendor")).unwrap();
        write(root.join(".gitignore"), "*.txt\n!**/stable.txt\n!a/first.txt\n/a/raw[0-9]\n").unwrap();
        write(root.join("a/.gitignore"), "!keep.txt\n").unwrap();
        write(root.join("a/first.txt"), "").unwrap();
        write(root.join("a/keep.txt"), "").unwrap();
        write(root.join("a/raw7"), "").unwrap();
        write(root.join("a/node_modules/stable.txt"), "").unwrap();
        write(root.join("vendor/stable.txt"), "").unwrap();
        write(root.join("ignored.txt"), "").unwrap();
        write(root.join(raw).join(".hide"), "").unwrap();
        write(root.join(&stable_file), "").unwrap();
        symlink(root.join(raw), root.join("same-directory")).unwrap();
        symlink(root.join(&stable_file), root.join("file-link")).unwrap();
        let cancelled = AtomicBool::new(false);
        let scan = || {
            let mut files = Vec::new();
            let status = scan_inventory(&root, &root, false, &cancelled, false, None, |batch, count| {
                assert!(batch.len() <= INVENTORY_BATCH);
                files.extend(batch.into_iter().map(|(path, _)| path.strip_prefix(&root).unwrap().to_owned()));
                assert_eq!(files.len(), count);
                true
            }).unwrap();
            assert!(!status.truncated);
            assert_eq!(status.skipped_dirs, 0);
            files.sort_unstable();
            files
        };
        assert_eq!(scan(), [
            PathBuf::from("a/first.txt"), PathBuf::from("a/keep.txt"), stable_file.clone(), PathBuf::from("file-link"),
        ]);
        write(root.join("a/new"), "").unwrap();
        assert_eq!(scan(), [
            PathBuf::from("a/first.txt"), PathBuf::from("a/keep.txt"), PathBuf::from("a/new"), stable_file,
            PathBuf::from("file-link"),
        ]);
        // A checked scan of the same fixture returns only readable identities, and does not
        // cross the excluded store even through the in-project file alias.
        let project = sys::ProjectRoot::open(&root).unwrap();
        let mut files = Vec::new();
        let status = scan_inventory(&root, &root, false, &cancelled, true, Some(&root.join(raw)), |batch, _| {
            for (path, revision) in batch {
                assert_eq!(revision, Some(project.revision(&path).unwrap()));
                files.push(path.strip_prefix(&project.path).unwrap().to_owned());
            }
            true
        }).unwrap();
        assert_eq!(status.root, Some((project.path.clone(), project.identity().to_owned())));
        files.sort_unstable();
        assert_eq!(files, [Path::new("a/first.txt"), Path::new("a/keep.txt"), Path::new("a/new")]);
        remove_dir_all(root).unwrap();
    }

    #[test]
    fn project_root_chooses_nearest_marker_and_never_uses_home_or_volume() {
        use std::fs::{create_dir, create_dir_all, remove_dir_all, write};

        let parent = std::env::temp_dir().join(format!("edwin-inventory-discovery-{}", std::process::id()));
        let home = parent.join("home");
        let repo = home.join("repo");
        let nearest = repo.join("nested");
        let start = nearest.join("deep");
        create_dir_all(&start).unwrap();
        create_dir(parent.join(".jj")).unwrap();
        create_dir(home.join(".git")).unwrap();
        write(repo.join(".git"), "gitdir: ../metadata\n").unwrap();
        create_dir(nearest.join(".jj")).unwrap();
        let cancelled = AtomicBool::new(false);
        assert_eq!(project_root(&start, &home, &cancelled).unwrap(), Some(nearest.as_path()));
        assert_eq!(project_root(&repo, &home, &cancelled).unwrap(), Some(repo.as_path()));
        remove_dir_all(nearest.join(".jj")).unwrap();
        std::fs::remove_file(repo.join(".git")).unwrap();
        assert_eq!(project_root(&start, &home, &cancelled).unwrap(), Some(start.as_path()));
        assert_eq!(project_root(&home, &home, &cancelled).unwrap(), None);
        let volume = parent.ancestors().last().unwrap();
        assert_eq!(project_root(volume, &home, &cancelled).unwrap(), None);
        remove_dir_all(parent).unwrap();
    }

    #[test]
    fn inventory_detects_the_first_match_beyond_the_limit_and_honors_cancel() {
        use std::fs::{File, create_dir, remove_dir_all};

        let root = std::env::temp_dir().join(format!("edwin-inventory-limit-{}", std::process::id()));
        create_dir(&root).unwrap();
        for i in 0..PROJECT_LIMIT {
            File::create(root.join(i.to_string())).unwrap();
        }
        let cancelled = AtomicBool::new(false);
        let scan = || {
            let mut seen = 0;
            let status = scan_inventory(&root, &root, false, &cancelled, false, None, |batch, count| {
                assert!(batch.len() <= INVENTORY_BATCH);
                seen += batch.len();
                assert_eq!(seen, count);
                true
            }).unwrap();
            assert_eq!(seen, PROJECT_LIMIT);
            status.truncated
        };
        assert!(!scan(), "exactly the limit is not partial");
        File::create(root.join("extra")).unwrap();
        assert!(scan(), "one more match means the visible inventory is partial");
        let result = scan_inventory(&root, &root, false, &cancelled, false, None, |batch, _| {
            assert!(!batch.is_empty() && batch.len() <= INVENTORY_BATCH);
            cancelled.store(true, Ordering::Relaxed);
            true
        });
        assert!(matches!(result, Err(e) if e.kind() == std::io::ErrorKind::ConnectionAborted));
        remove_dir_all(root).unwrap();
    }

    #[test]
    fn inventory_lane_can_run_again_while_a_cancelled_worker_stays_occupied() {
        let mut lane = FileLane::new("edwin-test-inventory");
        let (reply, completion) = FileReplies::channel();
        let (blocked_requests, _blocked_worker) = mpsc::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        lane.workers[0] = Some(FileWorker { requests: blocked_requests, active: Some((1, cancelled.clone())) });
        let home = std::env::temp_dir();
        lane.queued.push_back(FileRequest {
            id: 2,
            work: FileWork::Inventory { start: home.clone(), home, discover: true, checked: false, excluded: None },
            cancelled: Arc::new(AtomicBool::new(false)),
        });
        lane.dispatch(&reply);
        assert!(!lane.active(2));
        cancelled.store(true, Ordering::Relaxed);
        lane.cancel(1, &reply);
        assert!(lane.active(1));
        assert!(lane.active(2));
        let (id, event) = completion.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(id, 2);
        assert!(matches!(event, FileReply::InventoryDone(Ok(_))));
        lane.completed(id);
        assert!(!lane.active(2));
    }
}

fn disk_state_object<'s>(scope: &mut v8::HandleScope<'s>, kind: &str, fields: &[(&str, &str)]) -> v8::Local<'s, v8::Object> {
    let value = v8::Object::new(scope);
    for (key, text) in std::iter::once(("kind", kind)).chain(fields.iter().copied()) {
        let key = v8::String::new(scope, key).unwrap().into();
        let text = v8::String::new(scope, text).unwrap().into();
        value.set(scope, key, text);
    }
    value
}

fn disk_file_revision<'s>(scope: &mut v8::HandleScope<'s>, disk: &sys::DiskFileRevision) -> v8::Local<'s, v8::Object> {
    let value = disk_state_object(scope, "file", &[
        ("parent", &disk.parent), ("location", &disk.location), ("identity", &disk.identity),
        ("content", &disk.content), ("stamp", &disk.stamp), ("permissions", &disk.permissions),
    ]);
    let links = v8::Number::new(scope, disk.links as f64);
    set(scope, value, "links", links.into());
    if disk.read_only {
        let key = v8::String::new(scope, "readOnly").unwrap();
        let yes = v8::Boolean::new(scope, true);
        value.set(scope, key.into(), yes.into());
    }
    value
}

fn entry_identity(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    match sys::entry_identity(Path::new(&path)) {
        Ok(Some(id)) => ret_str(scope, &mut rv, &id),
        Ok(None) => rv.set(v8::null(scope).into()),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

fn disk_state_value<'s>(scope: &mut v8::HandleScope<'s>, state: &sys::DiskRead<()>) -> v8::Local<'s, v8::Object> {
    match state {
        sys::DiskRead::Missing(parent) => disk_state_object(scope, "missing", &[("parent", parent)]),
        sys::DiskRead::Other(_) => disk_state_object(scope, "other", &[]),
        sys::DiskRead::File { disk, .. } => disk_file_revision(scope, disk),
    }
}

fn disk_state(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let result = sys::read_checked_disk(Path::new(&path), true, args.get(1).is_true(), |file| Ok(((), sys::digest_file(file, MAX_FILE_BYTES)?)));
    let state = match result { Ok(state) => state, Err(e) => return throw(scope, &sys_msg(&e)) };
    if matches!(state, sys::DiskRead::File { .. }) && args.get(1).is_true() && !args.get(2).is_undefined() {
        let parent = arg_str(scope, &args, 2);
        let identity = arg_str(scope, &args, 3);
        if let Err(e) = sys::preflight_export_metadata(Path::new(&path), &parent, &identity) {
            return throw(scope, &sys_msg(&e));
        }
    }
    rv.set(disk_state_value(scope, &state).into());
}

fn read_checked_disk(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let (max_bytes, follow_links) = if args.get(1).is_undefined() { (MAX_FILE_BYTES, true) } else {
        let Some(max) = file_byte_limit(args.get(1)) else { return throw(scope, "invalid file byte limit") };
        (max, args.get(2).is_true())
    };
    let result = read_visit(Path::new(&path), &AtomicBool::new(false), max_bytes, follow_links, args.get(3).is_true());
    match result {
        Ok(sys::DiskRead::Missing(parent)) => {
            let value = disk_state_object(scope, "missing", &[("parent", &parent)]);
            rv.set(v8::Array::new_with_elements(scope, &[value.into()]).into());
        }
        Ok(sys::DiskRead::File { data, revision, disk }) => {
            let Some(bytes) = byte_array(scope, data) else { return throw(scope, "byte array too long for V8") };
            let disk = disk_file_revision(scope, &disk);
            let version = v8::String::new(scope, &revision).unwrap();
            rv.set(v8::Array::new_with_elements(scope, &[disk.into(), bytes.into(), version.into()]).into());
        }
        Ok(sys::DiskRead::Other(reason)) => throw(scope, reason),
        Err(e) => throw(scope, &sys_msg(&e)),
    }
}

fn write_checked_disk<'s>(scope: &mut v8::HandleScope<'s>, args: v8::FunctionCallbackArguments<'s>, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let parent = arg_str(scope, &args, 2);
    let (location, identity, content, permissions);
    let for_export = args.get(3).is_true();
    let expected = if args.get(4).is_undefined() {
        sys::ExpectedDisk::Missing { parent: &parent }
    } else {
        location = arg_str(scope, &args, 4);
        identity = arg_str(scope, &args, 5);
        content = arg_str(scope, &args, 6);
        permissions = arg_str(scope, &args, 7);
        let Some(links) = args.get(8).integer_value(scope).and_then(|n| u64::try_from(n).ok()) else {
            return throw(scope, "missing or invalid link count");
        };
        sys::ExpectedDisk::File { parent: &parent, location: &location, identity: &identity, content: &content, permissions: &permissions, links }
    };
    let Ok(bytes) = args.get(1).try_cast::<v8::Uint8Array>() else {
        return throw(scope, "writeCheckedDisk requires encoded file bytes");
    };
    let Some(result) = with_array_bytes(scope, bytes, |_, bytes| {
        sys::write_checked_disk(Path::new(&path), bytes, expected, MAX_FILE_BYTES, for_export, args.get(9).is_true())
    }) else { return };
    match result {
        Ok(disk) => rv.set(disk_file_revision(scope, &disk).into()),
        Err(e) => {
            let exception = save_io::error(scope, &e);
            scope.throw_exception(exception);
        }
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
    let exclusive = args.get(2).is_true();
    let write = |bytes: &[u8]| {
        if !exclusive {
            return sys::write_file(path, bytes);
        }
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        opts.open(path)?.write_all(bytes)
    };
    let result = if let Ok(bytes) = value.try_cast::<v8::Uint8Array>() {
        let Some(written) = with_array_bytes(scope, bytes, |_, bytes| write(bytes)) else { return };
        written
    } else {
        let Some(text) = value.to_string(scope) else { return };
        write(&os_string::js_utf8(scope, text, true))
    };
    if let Err(e) = result {
        throw(scope, &sys_msg(&e));
    }
}

fn publish_history(path: &OsStr, prefix: save_io::Chunk, tail: &[u8]) -> Result<save_io::Chunk, String> {
    sys::write_history_record(Path::new(path), prefix.as_ref(), tail).map_err(|e| io_msg(path, &e))?;
    Ok(prefix)
}

fn write_history_record(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let Some(text) = args.get(2).to_string(scope) else { return };
    let tail = os_string::js_utf8(scope, text, true);
    let Some(prefix) = save_io::Chunk::take(scope, args.get(1)) else { return };
    // History owns a lease and must finish publishing before returning. Reuse the
    // previous document writer for this sequential commit (disk journals batch
    // fsyncs by writer), but never queue behind an unrelated, possibly blocked save.
    let worker = FILE_IO.with_borrow(|io| {
        let io = io.as_ref()?;
        let w = io.saves.workers[io.last_writer?].as_ref()?;
        w.active.is_none().then(|| w.requests.clone())
    });
    let result = if let Some(worker) = worker {
        let (done, reply) = mpsc::channel();
        if worker.send(FileMessage::History { path, prefix, tail, done }).is_err() {
            return throw(scope, "file I/O worker stopped before publishing history");
        }
        // A private reply, not the editor event queue: never pump JS under the lease.
        reply.recv().unwrap_or_else(|_| Err("history publication outcome unknown; reconcile with disk".into()))
    } else {
        publish_history(&path, prefix, &tail)
    };
    match result {
        Ok(prefix) => rv.set(prefix.into_js(scope).into()),
        Err(message) => throw(scope, &message),
    }
}

fn write_private_state(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let text = arg_str(scope, &args, 1);
    if sys::write_private_state(Path::new(&path), text.as_bytes()).is_err() {
        throw(scope, "Cannot commit private state");
    }
}

fn append_private_state(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let text = arg_str(scope, &args, 1);
    if sys::append_private_state(Path::new(&path), text.as_bytes()).is_err() {
        throw(scope, "Cannot append private state");
    }
}

fn append_file(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let Some(p) = arg_os(scope, &args, 0) else { return };
    let t = arg_str(scope, &args, 1);
    let r = sys::append_file(Path::new(&p), t.as_bytes(), args.get(2).is_true());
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

// Dropping the isolate closes outstanding leases; process exit also closes the OS handles.
#[derive(Default)]
struct StateLocks {
    next: u32,
    files: HashMap<u32, std::fs::File>,
}

fn lock_state_file(path: &Path, create: bool) -> std::io::Result<Option<std::fs::File>> {
    use std::fs::{OpenOptions, TryLockError};
    use std::io::{Error, ErrorKind};
    #[cfg(windows)]
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileType, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_TYPE_DISK,
    };

    let invalid_path = || Error::other("invalid state lock path");
    // Require an actual final filename: a trailing slash or `/.` would move it out of
    // the scope of the final-component no-follow flag.
    if !path.file_name().is_some_and(|name| {
        path.as_os_str().as_encoded_bytes().ends_with(name.as_encoded_bytes())
    }) {
        return Err(invalid_path());
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(create).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    #[cfg(windows)]
    let path = {
        use std::os::windows::{ffi::{OsStrExt, OsStringExt}, fs::OpenOptionsExt};
        use std::path::{Component, Prefix};

        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        let path = if path.as_os_str().as_encoded_bytes().starts_with(b"//?/") {
            // The JS host spells canonical Windows paths with forward slashes.
            let wide: Vec<_> = path.as_os_str().encode_wide()
                .map(|c| if c == u16::from(b'/') { u16::from(b'\\') } else { c })
                .collect();
            PathBuf::from(OsString::from_wide(&wide))
        } else {
            // Resolve DOS device aliases before restricting the namespace.
            std::path::absolute(path)?
        };
        match path.components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {}
                Prefix::UNC(_, share) | Prefix::VerbatimUNC(_, share) => {
                    let share = share.to_str().unwrap_or("").trim_end_matches([' ', '.']);
                    if share.eq_ignore_ascii_case("pipe") || share.eq_ignore_ascii_case("mailslot") {
                        return Err(invalid_path());
                    }
                }
                _ => return Err(invalid_path()),
            },
            _ => return Err(invalid_path()),
        }
        // Do not lock an alternate data stream instead of the file.
        if !path.file_name().is_some_and(|name| !name.as_encoded_bytes().contains(&b':')) {
            return Err(invalid_path());
        }
        path
    };

    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if !create && e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let nonregular = || Error::other("not a regular file");
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: the File owns the open handle.
        if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK {
            return Err(nonregular());
        }
    }
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(nonregular());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & (FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(nonregular());
        }
    }
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => Err(e),
    }
}

fn try_state_lock(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let file = match lock_state_file(Path::new(&path), args.get(1).is_true()) {
        Ok(Some(file)) => file,
        Ok(None) => return rv.set_null(),
        Err(e) => return throw(scope, &io_msg(&path, &e)),
    };
    if scope.get_slot::<StateLocks>().is_none() {
        scope.set_slot(StateLocks::default());
    }
    let locks = scope.get_slot_mut::<StateLocks>().unwrap();
    let Some(token) = locks.next.checked_add(1) else {
        return throw(scope, "state lock token space exhausted");
    };
    locks.next = token;
    locks.files.insert(token, file);
    rv.set(v8::Integer::new_from_unsigned(scope, token).into());
}

fn release_state_lock(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let value = args.get(0);
    if !value.is_uint32() {
        return;
    }
    let Some(token) = value.uint32_value(scope) else { return };
    if let Some(locks) = scope.get_slot_mut::<StateLocks>() {
        locks.files.remove(&token);
    }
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

fn ai_file_identity(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    match sys::ai_file_identity(Path::new(&path), args.get(1).is_true()) {
        Some(key) => ret_str(scope, &mut rv, &key),
        None => rv.set_null(),
    }
}

fn ai_sha256(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(text) = args.get(0).to_string(scope) else { return };
    let bytes = os_string::js_utf8(scope, text, true);
    ret_str(scope, &mut rv, &crate::module_manager::sha256(&bytes));
}

#[cfg(target_os = "linux")]
fn proc_pins_available(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    rv.set(v8::Boolean::new(scope, true).into());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_start_gate_available(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    rv.set(v8::Boolean::new(scope, true).into());
}

/// An opaque version stamp for a regular file (or a directory when requested).
fn file_stamp(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let path = Path::new(&path);
    #[cfg(target_os = "linux")]
    let stamp = if args.get(1).is_true() {
        sys::directory_stamp(path)
    } else {
        sys::file_stamp(path)
    };
    #[cfg(not(target_os = "linux"))]
    let stamp = sys::file_stamp(path);
    match stamp {
        Some(stamp) => ret_str(scope, &mut rv, &stamp),
        None => rv.set_null(),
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
            let limit = if args.get(1).is_uint32() { args.get(1).uint32_value(scope).unwrap() as usize } else { usize::MAX };
            for (i, ent) in rd.take(limit).flatten().enumerate() {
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
    match sys::dired_entry(Path::new(&p)) {
        Ok(row) => rv.set(directory_io::row_object(scope, row).into()),
        Err(_) => rv.set_null(),
    }
}

fn path_absent(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let absent = std::fs::symlink_metadata(path)
        .is_err_and(|e| matches!(e.kind(), NotFound | NotADirectory));
    rv.set(v8::Boolean::new(scope, absent).into());
}

fn rename_visited_disk(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(dst) = arg_os(scope, &args, 0) else { return };
    let protected = if args.get(1).is_null() { None } else {
        let Some(p) = arg_os(scope, &args, 1) else { return }; Some(PathBuf::from(p))
    };
    if args.length() == 2 {
        return match sys::rename_destination(Path::new(&dst), protected.as_deref()) {
            Ok(parent) => ret_str(scope, &mut rv, &parent), Err(e) => throw(scope, &io_msg(&dst, &e)),
        };
    }
    let Some(src) = arg_os(scope, &args, 2) else { return };
    let dst_parent = arg_str(scope, &args, 3);
    let parent = arg_str(scope, &args, 4);
    let identity = arg_str(scope, &args, 5);
    let stamp = arg_str(scope, &args, 6);
    let content = arg_str(scope, &args, 7);
    let permissions = arg_str(scope, &args, 8);
    let Some(links) = args.get(9).integer_value(scope).and_then(|n| u64::try_from(n).ok()) else {
        return throw(scope, "missing or invalid link count");
    };
    let disk = sys::DiskFileRevision { parent: parent.clone(), location: parent, identity, stamp, content, permissions, links, read_only: false };
    match sys::rename_visited(Path::new(&src), Path::new(&dst), &dst_parent, disk, protected.as_deref()) {
        Ok(outcome) => {
            let result = v8::Object::new(scope);
            let revision = disk_file_revision(scope, &outcome.revision);
            set(scope, result, "revision", revision.into());
            if let Some(warning) = outcome.durability_warning {
                let value = v8::String::new(scope, &warning).unwrap();
                set(scope, result, "durabilityWarning", value.into());
            }
            rv.set(result.into());
        }
        Err(e) => throw(scope, &io_msg(&src, &e)),
    }
}

fn tree_preflight(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let op = arg_str(scope, &args, 0);
    let Some(src) = arg_os(scope, &args, 1) else { return };
    let dst = if args.get(2).is_null() { None } else {
        let Some(p) = arg_os(scope, &args, 2) else { return };
        Some(PathBuf::from(p))
    };
    let parent = arg_str(scope, &args, 3);
    let entry = arg_str(scope, &args, 4);
    if let Err(e) = sys::preflight_listed(&op, Path::new(&src), dst.as_deref(), &parent, &entry) {
        throw(scope, &io_msg(&src, &e));
    }
}

/// Rename or move within a file system. A destination that exists is replaced, as rename(2) does: the
/// caller looks first.
fn listed_transfer(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments, src: &Path, dst: &Path, copy: bool) -> bool {
    if !args.get(2).is_string() { return false; }
    let parent = arg_str(scope, args, 2);
    let entry = arg_str(scope, args, 3);
    if let Err(e) = sys::transfer_listed(src, dst, &parent, &entry, copy) { throw(scope, &e.to_string()); }
    true
}
fn rename(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let Some(src) = arg_os(scope, &args, 0) else { return };
    let Some(dst) = arg_os(scope, &args, 1) else { return };
    if listed_transfer(scope, &args, Path::new(&src), Path::new(&dst), false) { return; }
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
    if listed_transfer(scope, &args, Path::new(&src), Path::new(&dst), true) { return; }
    if let Err(e) = sys::copy_into(Path::new(&src), Path::new(&dst)) {
        throw(scope, &io_msg(&src, &e));
    }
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
        let expected = args.get(4).is_string().then(|| arg_str(scope, &args, 4));
        match sys::dired_remove(Path::new(&dir), &id, entry, recursive, expected.as_deref()) {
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
    let restart = args.get(1).is_true();
    EXIT.with(|e| e.set(Some(if restart { 256 + (code & 1) } else { code & 255 })));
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

/* ---------- child processes (proc.rs): argv only, never a shell ---------- */
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_open_cwd(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let (Some(path), Some(canonical)) = (arg_os(scope, &args, 0), arg_os(scope, &args, 1)) else {
        return throw(scope, "invalid compile directory");
    };
    match proc::open_cwd(Path::new(&path), Path::new(&canonical)) {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Err(e) => throw(scope, &format!("cannot pin compile directory: {e}")),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_cwd_valid(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    rv.set(v8::Boolean::new(scope, proc::cwd_valid(id)).into());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_cwd_revision(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    match proc::cwd_revision(id) {
        Some(stamp) => rv.set(v8::String::new(scope, &stamp).unwrap().into()),
        None => rv.set_null(),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_close_cwd(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    proc::close_cwd(args.get(0).uint32_value(scope).unwrap_or(0));
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// procSpawn(argv, options): the child's id; throws on failure.
fn proc_spawn(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let spec = {
        let tc = &mut v8::TryCatch::new(scope);
        let spec = proc_spec(tc, &args);
        if tc.has_caught() {
            tc.rethrow();
            return;
        }
        spec
    };
    match spec.and_then(proc::spawn) {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Err(e) => throw(scope, &e),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// Option K of O, unless it is undefined or null.
fn opt<'s>(
    scope: &mut v8::HandleScope<'s>,
    o: v8::Local<v8::Object>,
    k: &str,
) -> Result<Option<v8::Local<'s, v8::Value>>, &'static str> {
    let key = v8::String::new(scope, k).unwrap();
    let value = o.get(scope, key.into()).ok_or("procSpawn: cannot read option")?;
    Ok((!value.is_null_or_undefined()).then_some(value))
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// A count of milliseconds or bytes: a number, finite and not negative.
fn amount(scope: &mut v8::HandleScope, v: v8::Local<v8::Value>, k: &str) -> Result<f64, String> {
    v.number_value(scope)
        .filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or(format!(
            "procSpawn: {k} is not a number of milliseconds or bytes"
        ))
}
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_spec<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: &v8::FunctionCallbackArguments,
) -> Result<proc::Spec, String> {
    let argv = v8::Local::<v8::Array>::try_from(args.get(0))
        .map_err(|_| "procSpawn: argv is not an array")?;
    let mut spec = proc::Spec::default();
    for i in 0..argv.length() {
        let v = argv
            .get_index(scope, i)
            .and_then(|v| v.try_cast::<v8::String>().ok())
            .ok_or("procSpawn: argv holds strings only")?;
        let arg = os_string::from_js(scope, v).ok_or("procSpawn: invalid argv string")?;
        spec.argv.push(arg);
    }
    let Ok(opts) = v8::Local::<v8::Object>::try_from(args.get(1)) else {
        return Ok(spec);
    };
    let get = |scope: &mut v8::HandleScope<'s>, k: &str| opt(scope, opts, k);
    if let Some(v) = get(scope, "cwd")? {
        spec.cwd = Some(proc_arg(scope, v).ok_or("procSpawn: invalid cwd")?);
    }
    if let Some(v) = get(scope, "cwdHandle")? {
        if !v.is_uint32() { return Err("procSpawn: invalid cwdHandle".into()) }
        spec.cwd_handle = Some(v.uint32_value(scope).ok_or("procSpawn: invalid cwdHandle")?);
    }
    #[cfg(target_os = "linux")]
    if let Some(v) = get(scope, "pin")? {
        let pin = v.try_cast::<v8::Object>().map_err(|_| "procSpawn: invalid pin")?;
        let stamp = |scope: &mut v8::HandleScope<'s>, key: &str| -> Result<String, String> {
            let text = opt(scope, pin, key)?
                .and_then(|v| v.try_cast::<v8::String>().ok())
                .ok_or_else(|| format!("procSpawn: invalid pin.{key}"))?;
            Ok(text.to_rust_string_lossy(scope))
        };
        spec.pin = Some(proc::PathStamps {
            executable: stamp(scope, "executable")?,
            cwd: stamp(scope, "cwd")?,
        });
    }
    // Darwin cannot execute the approved executable by descriptor. Never run its pathname instead.
    #[cfg(target_os = "macos")]
    if get(scope, "pin")?.is_some() {
        return Err("procSpawn: reviewed process pinning is not supported on macOS".into());
    }
    if let Some(v) = get(scope, "env")? {
        let env =
            v8::Local::<v8::Object>::try_from(v).map_err(|_| "procSpawn: env is not an object")?;
        let names = env
            .get_own_property_names(scope, Default::default())
            .ok_or("procSpawn: env has no names")?;
        for i in 0..names.length() {
            let k = names.get_index(scope, i).ok_or("procSpawn: cannot read environment name")?;
            let v = env.get(scope, k).ok_or("procSpawn: cannot read environment value")?;
            let k = proc_arg(scope, k).ok_or("procSpawn: invalid environment name")?;
            let v = if v.is_null_or_undefined() {
                None
            } else {
                Some(proc_arg(scope, v).ok_or("procSpawn: invalid environment value")?)
            };
            spec.env.push((k, v));
        }
    }
    if let Some(v) = get(scope, "timeout")? {
        // Too long for a Duration is no timeout at all (the loop would never get there).
        spec.timeout =
            std::time::Duration::try_from_secs_f64(amount(scope, v, "timeout")? / 1000.0).ok();
    }
    if let Some(v) = get(scope, "maxBytes")? {
        spec.max_bytes = Some(amount(scope, v, "maxBytes")? as usize);
    }
    if let Some(v) = get(scope, "pty")? {
        let error = "procSpawn: pty must be [columns, rows], each an integer in 1..65535";
        let size = v.try_cast::<v8::Array>().ok().filter(|a| a.length() == 2).ok_or(error)?;
        let dimension = |scope: &mut v8::HandleScope<'s>, i| {
            size.get_index(scope, i)
                .and_then(|v| v.try_cast::<v8::Number>().ok())
                .map(|v| v.value())
                .filter(|v| (1.0..=f64::from(u16::MAX)).contains(v) && v.fract() == 0.0)
                .map(|v| v as u16)
                .ok_or(error)
        };
        spec.pty = Some([dimension(scope, 0)?, dimension(scope, 1)?]);
    }
    spec.clear_env = get(scope, "clearEnv")?.is_some_and(|v| v.boolean_value(scope));
    spec.lossy = get(scope, "lossy")?.is_some_and(|v| v.boolean_value(scope));
    spec.raw_stdout = get(scope, "rawStdout")?.is_some_and(|v| v.boolean_value(scope));
    spec.merge = get(scope, "merge")?.is_some_and(|v| v.boolean_value(scope));
    if let Some(v) = get(scope, "startGate")? {
        if !v.is_boolean() { return Err("procSpawn: startGate must be boolean".into()) }
        spec.start_gate = v.boolean_value(scope);
    }
    spec.wait_group = get(scope, "waitGroup")?.is_some_and(|v| v.boolean_value(scope));
    Ok(spec)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_arg<'s>(scope: &mut v8::HandleScope<'s>, value: v8::Local<'s, v8::Value>) -> Option<OsString> {
    let text = value.to_string(scope)?;
    os_string::from_js(scope, text)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// procWrite(id, text): queued for the child's standard input; false once that is closed.
fn proc_write(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let text = arg_str(scope, &args, 1);
    match proc::write(id, text.as_bytes()) {
        Ok(b) => rv.set(v8::Boolean::new(scope, b).into()),
        Err(e) => throw(scope, &e),
    }
}
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn proc_close_stdin(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    proc::close_stdin(id);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// procKill(id, signal = 'TERM'): to the child and what it started; false when it is not running.
fn proc_kill(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let name = if args.get(1).is_undefined() {
        "TERM".to_string()
    } else {
        arg_str(scope, &args, 1)
    };
    match proc::signal_number(&name) {
        Some(sig) => rv.set(v8::Boolean::new(scope, proc::kill(id, sig)).into()),
        None => throw(scope, &format!("procKill: no signal {name}")),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// procPid(id): the OS child PID, or null once the process no longer exists.
fn proc_pid(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    rv.set(match proc::pid(id) {
        Some(pid) => v8::Integer::new_from_unsigned(scope, pid).into(),
        None => v8::null(scope).into(),
    });
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// procList(): [{id, pid, argv}] of the children not yet reported ended.
fn proc_list(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let arr = v8::Array::new(scope, 0);
    for (i, (id, pid, argv)) in proc::list().into_iter().enumerate() {
        let o = v8::Object::new(scope);
        let v = v8::Integer::new_from_unsigned(scope, id).into();
        set(scope, o, "id", v);
        let v = v8::Integer::new_from_unsigned(scope, pid).into();
        set(scope, o, "pid", v);
        let a = v8::Array::new(scope, argv.len() as i32);
        for (j, s) in argv.iter().enumerate() {
            let Some(v) = os_string::to_js(scope, s) else {
                return throw(scope, "argument too long for V8");
            };
            a.set_index(scope, j as u32, v.into());
        }
        set(scope, o, "argv", a.into());
        arr.set_index(scope, i as u32, o.into());
    }
    rv.set(arr.into());
}
/* ---------- the desktop's opener (open.rs): xdg-open TARGET, after its checks ---------- */
#[cfg(target_os = "linux")]
/// openExternal(target, confirmed = false): null once the opener has started, else why not.
fn open_external(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let Ok(target) = args.get(0).try_cast::<v8::String>() else {
        return ret_str(scope, &mut rv, "Nothing to open");
    };
    let Some(target) = os_string::from_js(scope, target) else {
        return ret_str(scope, &mut rv, "Not opened: invalid path or URL string");
    };
    match open::open(&target, args.get(1).boolean_value(scope)) {
        Ok(()) => rv.set(v8::null(scope).into()),
        Err(e) => ret_str(scope, &mut rv, &e),
    }
}

/* ---------- tree-sitter (syntax.rs): the bundle's grammars by name, trees by number ---------- */
#[cfg(unix)]
fn str_array<'s>(scope: &mut v8::HandleScope<'s>, items: &[String]) -> v8::Local<'s, v8::Array> {
    let a = v8::Array::new(scope, items.len() as i32);
    for (i, s) in items.iter().enumerate() {
        let v = v8::String::new(scope, s).unwrap().into();
        a.set_index(scope, i as u32, v);
    }
    a
}

#[cfg(unix)]
/// synLoad(name): the query kinds of NAME's grammar, which is loaded on first use; throws when it cannot be.
fn syn_load(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let name = arg_str(scope, &args, 0);
    match syntax::grammar(&name) {
        Ok(g) => rv.set(str_array(scope, g.kinds()).into()),
        Err(e) => throw(scope, &e),
    }
}

#[cfg(unix)]
/// synParse(name, text): TEXT parsed with NAME's grammar; the tree's number, for synQuery and synFree.
fn syn_parse(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let name = arg_str(scope, &args, 0);
    let Ok(s) = v8::Local::<v8::String>::try_from(args.get(1)) else {
        return throw(scope, "synParse: the text is not a string");
    };
    let mut text = vec![0u16; s.length()];
    s.write(scope, &mut text, 0, v8::WriteOptions::NO_NULL_TERMINATION);
    match syntax::parse(&name, text) {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Err(e) => throw(scope, &e),
    }
}

#[cfg(unix)]
/// A string index: a number, finite and not negative (undefined: none); WHO is the native, for the error.
fn index(
    scope: &mut v8::HandleScope,
    v: v8::Local<v8::Value>,
    who: &str,
) -> Result<Option<usize>, String> {
    if v.is_undefined() {
        return Ok(None);
    }
    v.number_value(scope)
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| Some(n as usize))
        .ok_or_else(|| format!("{who}: start and end are string indices"))
}

#[cfg(unix)]
/// synQuery(tree, kind, start = 0, end = its length, matches = false): the captures of the grammar's KIND query
/// that overlap [start, end), in the order of the text, as {names, captures}: captures holds four numbers per
/// capture (its index in names, its start and end as indices of the parsed string, the pattern that matched).
/// With MATCHES true there is also matches, a number per capture that the captures of one match share (imenu
/// pairs a tags query's @name with its @definition by it; highlighting does not ask for it).
fn syn_query(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let kind = arg_str(scope, &args, 1);
    let found = index(scope, args.get(2), "synQuery").and_then(|start| {
        let end = index(scope, args.get(3), "synQuery")?;
        syntax::query(id, &kind, start.unwrap_or(0), end)
    });
    let (names, caps) = match found {
        Ok(r) => r,
        Err(e) => return throw(scope, &e),
    };
    let o = v8::Object::new(scope);
    let v = str_array(scope, &names).into();
    set(scope, o, "names", v);
    let flat = v8::Array::new(scope, (caps.len() * 4) as i32);
    for (i, c) in caps.iter().enumerate() {
        for (j, n) in [
            c.capture as f64,
            c.start as f64,
            c.end as f64,
            c.pattern as f64,
        ]
        .into_iter()
        .enumerate()
        {
            let v = v8::Number::new(scope, n).into();
            flat.set_index(scope, (i * 4 + j) as u32, v);
        }
    }
    set(scope, o, "captures", flat.into());
    if args.get(4).is_true() {
        let ids = v8::Array::new(scope, caps.len() as i32);
        for (i, c) in caps.iter().enumerate() {
            let v = v8::Integer::new_from_unsigned(scope, c.id).into();
            ids.set_index(scope, i as u32, v);
        }
        set(scope, o, "matches", ids.into());
    }
    rv.set(o.into());
}

#[cfg(unix)]
/// synNodes(tree, start, end = start): the extents of the tree's named nodes that hold [start, end), innermost
/// first, out to the root, each once (syntax::nodes), as two numbers each, indices of the parsed string: the
/// steps expreg grows a selection by.
fn syn_nodes(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let found = index(scope, args.get(1), "synNodes").and_then(|start| {
        let start = start.unwrap_or(0);
        let end = index(scope, args.get(2), "synNodes")?.unwrap_or(start);
        syntax::nodes(id, start, end.max(start))
    });
    let spans = match found {
        Ok(r) => r,
        Err(e) => return throw(scope, &e),
    };
    let flat = v8::Array::new(scope, (spans.len() * 2) as i32);
    for (i, (s, e)) in spans.into_iter().enumerate() {
        for (j, n) in [s, e].into_iter().enumerate() {
            let v = v8::Number::new(scope, n as f64).into();
            flat.set_index(scope, (i * 2 + j) as u32, v);
        }
    }
    rv.set(flat.into());
}

#[cfg(unix)]
/// synEdit(tree, pos, del, ins): the tree's text changed, DEL code units at POS replaced by INS, and the tree parsed
/// again from itself (syntax::edit). Returns false if it timed out and freed the tree; ordinary errors throw.
fn syn_edit(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let mut count = |i: i32| {
        args.get(i)
            .number_value(scope)
            .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0)
            .map(|n| n as usize)
    };
    let (Some(pos), Some(del)) = (count(1), count(2)) else {
        return throw(
            scope,
            "synEdit: the position and the length deleted are string indices",
        );
    };
    let Ok(s) = v8::Local::<v8::String>::try_from(args.get(3)) else {
        return throw(scope, "synEdit: the text inserted is not a string");
    };
    let mut ins = vec![0u16; s.length()];
    s.write(scope, &mut ins, 0, v8::WriteOptions::NO_NULL_TERMINATION);
    match syntax::edit(id, pos, del, &ins) {
        Ok(true) => {}
        Ok(false) => rv.set(v8::Boolean::new(scope, false).into()),
        Err(e) => throw(scope, &e),
    }
}

#[cfg(unix)]
/// synFree(tree): the tree forgotten; false when there was none.
fn syn_free(
    scope: &mut v8::HandleScope,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    rv.set(v8::Boolean::new(scope, syntax::free(id)).into());
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
/// A child's event as the arguments of __native.proc: (id, 'out' | 'err', text) or (id, 'exit', {code, signal,
/// signalNumber?, timedOut, truncated, stdoutComplete, error?}).
pub fn proc_event<'s>(
    scope: &mut v8::HandleScope<'s>,
    ev: proc::Event,
) -> [v8::Local<'s, v8::Value>; 3] {
    let (id, kind, data): (u32, &str, v8::Local<v8::Value>) = match ev {
        proc::Event::Prepared(id, ok) => (id, "prepared", v8::String::new(scope, if ok { "ready" } else { "failed" }).unwrap().into()),
        proc::Event::Out(id, t) => (id, "out", v8::String::new(scope, &t).unwrap().into()),
        proc::Event::Err(id, t) => (id, "err", v8::String::new(scope, &t).unwrap().into()),
        proc::Event::Exit(id, x) => {
            let o = v8::Object::new(scope);
            let v = match x.code {
                Some(c) => v8::Integer::new(scope, c).into(),
                None => v8::null(scope).into(),
            };
            set(scope, o, "code", v);
            let v = match &x.signal {
                Some(s) => v8::String::new(scope, s).unwrap().into(),
                None => v8::null(scope).into(),
            };
            set(scope, o, "signal", v);
            if let Some(n) = x.signal_number {
                let v = v8::Integer::new(scope, n).into();
                set(scope, o, "signalNumber", v);
            }
            let v = v8::Boolean::new(scope, x.timed_out).into();
            set(scope, o, "timedOut", v);
            let v = v8::Boolean::new(scope, x.truncated).into();
            set(scope, o, "truncated", v);
            let v = v8::Boolean::new(scope, x.stdout_complete).into();
            set(scope, o, "stdoutComplete", v);
            if let Some(complete) = x.group_complete {
                let v = v8::Boolean::new(scope, complete).into();
                set(scope, o, "groupComplete", v);
            }
            if let Some(e) = &x.error {
                let v = v8::String::new(scope, e).unwrap().into();
                set(scope, o, "error", v);
            }
            (id, "exit", o.into())
        }
    };
    let id = v8::Integer::new_from_unsigned(scope, id).into();
    let kind = v8::String::new(scope, kind).unwrap().into();
    [id, kind, data]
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
    let output_file = if args.get(5).is_undefined() { None } else {
        let Some(path) = arg_os(scope, &args, 5) else { return };
        Some(PathBuf::from(path))
    };
    match program::start(name, argv, input, Duration::from_millis(ms.ceil() as u64), ssh, output_file) {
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
        let truncated = v8::Boolean::new(scope, update.stderr_truncated).into();
        set(scope, obj, "stderrTruncated", truncated);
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
            "load" load, "shippedSource" shipped_source, "shippedConfig" shipped_config,
            "loadAi" load_ai, "installedDataDir" installed_data_dir,
            "aiHttpStart" http_start, "aiHttpPoll" http_poll, "aiHttpCancel" http_cancel, "aiHttpUrl" http_url,
            "args" args, "print" print,
            "eprint" eprint, "env" env, "cwd" cwd, "now" now, "localTimeZone" local_time_zone,
            "readFile" read_file, "writeFile" write_file, "appendFile" append_file, "stat" stat,
            "writePrivateState" write_private_state, "appendPrivateState" append_private_state,
            "writeHistoryRecord" write_history_record,
            "fileStamp" file_stamp, "sameFile" same_file, "realpath" realpath, "readDir" read_dir,
            "aiFileIdentity" ai_file_identity, "aiSha256" ai_sha256,
            #[cfg(target_os = "linux")] "procPinsAvailable" proc_pins_available,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procStartGateAvailable" proc_start_gate_available,
            #[cfg(unix)] "gitIndex" git_index,
            #[cfg(unix)] "gitViewOpen" git_view_open, #[cfg(unix)] "gitViewClose" git_view_close,
            #[cfg(unix)] "jjTomlCopy" jj_toml_copy,
            #[cfg(unix)] "jjViewOpen" jj_view_open, #[cfg(unix)] "jjViewClose" jj_view_close,
            #[cfg(unix)] "vcProgram" vc_program,
            "previewFile" preview_file, "visitFile" visit_file, "inventoryFiles" inventory_files, "cancelFileIo" cancel_file_io,
            "diagnosticIdentity" diagnostic_identity,
            "readFileBytes" read_file_bytes, "readRegularFileBytes" read_regular_file_bytes,
            "readRegularFileAsync" read_regular_file_async,
            "diskState" disk_state, "readCheckedDisk" read_checked_disk, "writeCheckedDisk" write_checked_disk,
            "diskStateAsync" disk_state_async, "writeCheckedDiskAsync" write_checked_disk_async,
            "entryIdentity" entry_identity,
            "decodeUtf8" decode_utf8, "encodeUtf8" encode_utf8,
            #[cfg(unix)] "pathFromBytes" path_from_bytes,
            "remove" remove, "mkdirs" mkdirs, "lstat" lstat, "rename" rename, "copyTree" copy_tree,
            "pathAbsent" path_absent, "treePreflight" tree_preflight,
            "renameVisitedDisk" rename_visited_disk,
            "treeScan" tree_scan, "treeRows" tree_rows, "treeProbe" tree_probe, "treeMtime" tree_mtime, "treeRemove" tree_remove,
            "readStdin" read_stdin, "ttyOpen" tty_open, "ttyClose" tty_close,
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
            "tryStateLock" try_state_lock, "releaseStateLock" release_state_lock,
            "sshInputCreate" ssh_input_create, "sshInputAppend" ssh_input_append, "sshInputDrop" ssh_input_drop,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procSpawn" proc_spawn,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procOpenCwd" proc_open_cwd,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procCwdValid" proc_cwd_valid,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procCwdRevision" proc_cwd_revision,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procCloseCwd" proc_close_cwd,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procWrite" proc_write,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procCloseStdin" proc_close_stdin,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procKill" proc_kill,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procList" proc_list,
            #[cfg(any(target_os = "linux", target_os = "macos"))] "procPid" proc_pid,
            #[cfg(target_os = "linux")] "openExternal" open_external,
            #[cfg(unix)] "synLoad" syn_load,
            #[cfg(unix)] "synParse" syn_parse,
            #[cfg(unix)] "synQuery" syn_query,
            #[cfg(unix)] "synFree" syn_free,
            #[cfg(unix)] "synEdit" syn_edit,
            #[cfg(unix)] "synNodes" syn_nodes
        )
    };
}

/// The natives as V8's external references (for making and restoring the snapshot).
pub fn external_refs() -> &'static v8::ExternalReferences {
    static REFS: std::sync::OnceLock<v8::ExternalReferences> = std::sync::OnceLock::new();
    REFS.get_or_init(|| {
        use v8::MapFnTo;
        macro_rules! refs {
            ($( $(#[$attr:meta])* $name:literal $f:ident),*) => {
                vec![$( $(#[$attr])* v8::ExternalReference { function: $f.map_fn_to() }),*]
            };
        }
        v8::ExternalReferences::new(&natives!(refs))
    })
}

/// Put __n on the global object. Shipped Scheme text stays in the binary until it is requested.
pub fn install(scope: &mut v8::HandleScope, context: v8::Local<v8::Context>) {
    let n = v8::Object::new(scope);
    macro_rules! put {
        ($( $(#[$attr:meta])* $name:literal $f:ident),*) => {$(
            $(#[$attr])*
            {
                let func = v8::Function::new(scope, $f).unwrap();
                set(scope, n, $name, func.into());
            }
        )*};
    }
    natives!(put);
    let version = v8::String::new(scope, env!("CARGO_PKG_VERSION")).unwrap();
    set(scope, n, "version", version.into());
    let g = context.global(scope);
    set(scope, g, "__n", n.into());
}

#[cfg(test)]
mod tests {
    use crate::snapshot::on_v8;

    #[cfg(target_os = "linux")]
    #[test]
    fn checked_native_distinguishes_refusal_from_published_failure_in_javascript() {
        use std::fs;
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if unsafe { libc::geteuid() } == 0 { return }
        for fail_unlink in [false, true] {
            let dir = std::env::temp_dir().join(format!("edwin-commit-error-{}-{fail_unlink}", std::process::id()));
            fs::create_dir(&dir).unwrap();
            let path = dir.join("saved");
            let target = path.clone();
            if !fail_unlink { fs::set_permissions(&dir, fs::Permissions::from_mode(0o300)).unwrap(); }
            let message = on_v8(move || {
                if fail_unlink {
                    let parent = target.parent().unwrap().to_owned();
                    super::sys::at_next_commit(true, move || {
                        let stage = fs::read_dir(parent).unwrap().map(|e| e.unwrap().path()).find(|p| p.is_dir()).unwrap();
                        // The completed inode is now at BOTH names. Deny the subsequent unlinkat.
                        fs::set_permissions(stage, fs::Permissions::from_mode(0o500)).unwrap();
                    });
                }
                let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
                let scope = &mut v8::HandleScope::new(isolate);
                let context = v8::Context::new(scope, Default::default());
                let scope = &mut v8::ContextScope::new(scope, context);
                super::install(scope, context);
                let path = super::os_string::to_js(scope, target.as_os_str()).unwrap();
                let global = context.global(scope);
                super::set(scope, global, "path", path.into());
                let code = v8::String::new(scope, r#"
                    try { __n.writeCheckedDisk(path, Uint8Array.of(42), __n.diskState(path).parent, false); 'clean success' }
                    catch (err) { (err.published === true ? 'published: ' : 'refused: ') + err.message }
                "#).unwrap();
                v8::Script::compile(scope, code, None).unwrap().run(scope).unwrap().to_rust_string_lossy(scope)
            });
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
            // Directory sync is preflighted. An unreadable parent never reaches rename;
            // failure to unlink the stage, on the other hand, happens after publication.
            if fail_unlink {
                assert_eq!(fs::read(&path).unwrap(), [42]);
                assert!(message.starts_with("published: File was written; "), "{message}");
                assert!(message.contains("staging cleanup failed"), "{message}");
                assert_eq!(fs::metadata(&path).unwrap().nlink(), 2);
                let stage = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().path()).find(|p| p.is_dir()).unwrap();
                fs::set_permissions(stage, fs::Permissions::from_mode(0o700)).unwrap();
            } else {
                assert!(!path.exists());
                assert!(message.starts_with("refused: ") && message.contains("Permission denied"), "{message}");
            }
            fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn bounded_queued_reads_check_the_opened_file() {
        let dir = std::env::temp_dir().join(format!("edwin-bounded-queued-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("f"), b"abcd").unwrap();
        std::os::unix::fs::symlink("f", dir.join("alias")).unwrap();
        let real = dir.canonicalize().unwrap();
        let outcome = on_v8(move || {
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            super::install(scope, context);
            let _runtime = super::FileIoRuntime;
            let global = context.global(scope);
            let name = super::os_string::to_js(scope, real.as_os_str()).unwrap();
            super::set(scope, global, "dir", name.into());
            let js = v8::String::new(scope, r#"
                const out = [], alias = dir + '/alias', entry = __n.lstat(alias), parent = __n.lstat(dir);
                for (const [i, max] of [3, 4].entries()) __n.visitFile(alias,
                    (bytes, rev, err) => { out[i] = err || bytes.join(); },
                    entry.referent, undefined, undefined, parent.revision, entry.revision, max);
                const file = dir + '/f', regular = __n.lstat(file);
                for (const [i, root] of [parent.revision, 'stale'].entries()) __n.visitFile(file,
                    (bytes, rev, err) => { out[i + 2] = err ? 'refused' : bytes.join(); },
                    regular.revision, dir, root, parent.revision, regular.revision, 4);
                for (const [i, [name, limit]] of [[file, 3], [file, 4], [alias, 4], [dir + '/missing', 0]].entries())
                    __n.readRegularFileAsync(name, limit, (bytes, err) => {
                        out[i + 4] = err || (bytes === null ? 'missing' : bytes.join());
                    });
                __n.readRegularFileAsync(file, 4, (_bytes, err) => { out[8] = err; }, file);
                for (const [i, [name, limit, from]] of [[file, 2, 0], [file, 9, 3], [file, 4, 4], [file, 4, 9], [alias, 4, 0], [dir + '/missing', 4, 1], [dir, 4, 0]].entries())
                    __n.readRegularFileAsync(name, limit, (bytes, err, size, identity) => {
                        out[i + 12] = err || (bytes === null ? 'missing' : `${bytes.join()}/${size}/${typeof identity}`);
                    }, undefined, from);
                __n.readRegularFileAsync(file, 4, (_bytes, err) => { out[19] = err; }, file, 1);
                for (const from of [-1, 1.5, 2 ** 53, 'x', null]) {
                    try { __n.readRegularFileAsync(file, 4, () => {}, undefined, from); out[20] = 'accepted ' + from; }
                    catch (e) { out[20] ??= e.message; }
                }
                __n.diagnosticIdentity(alias, id => {
                    out[9] = id.real === file && id.entry === entry.revision && id.referent === regular.revision &&
                        id.stamp === __n.fileStamp(file);
                    __n.visitFile(alias, (_bytes, _rev, err) => { out[10] = err; },
                        id.referent, undefined, undefined, undefined, undefined, undefined, file);
                });
                __n.diagnosticIdentity(alias, id => { out[11] = id === null; }, file);
            "#).unwrap();
            v8::Script::compile(scope, js, None).unwrap().run(scope).unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while super::file_io_busy() {
                assert!(std::time::Instant::now() < deadline, "file read did not complete");
                super::pump_file_io(scope);
                std::thread::yield_now();
            }
            let js = v8::String::new(scope, "out.join('|')").unwrap();
            v8::Script::compile(scope, js, None).unwrap().run(scope).unwrap().to_rust_string_lossy(scope)
        });
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(outcome, "file exceeds 3 bytes|97,98,99,100|97,98,99,100|refused|file exceeds 3 bytes|97,98,99,100|not a regular file|missing|Private file: access refused|true|Private file: access refused|true|\
97,98/4/string|100/4/string|/4/string|/4/string|not a regular file|missing|not a regular file|Private file: access refused|invalid file offset");
    }

    #[cfg(unix)]
    #[test]
    fn raw_paths_round_trip_through_file_natives() {
        use std::os::unix::ffi::OsStrExt;

        let dir = std::env::temp_dir().join(format!("edwin-raw-natives-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let real = dir.canonicalize().unwrap();
        let path = real.join(std::ffi::OsStr::from_bytes(b"raw-\xff.txt"));
        let target = path.file_name().unwrap();
        let link = real.join("link.txt");
        std::os::unix::fs::symlink(target, &link).unwrap();
        let result = on_v8(move || {
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            super::install(scope, context);
            let dir = super::os_string::to_js(scope, real.as_os_str()).unwrap();
            let global = context.global(scope);
            super::set(scope, global, "dir", dir.into());
            let body = v8::String::new(scope, r#"
                const assert = (ok, what) => { if (!ok) throw new Error(what); };
                const leaf = __n.pathFromBytes(Uint8Array.of(114, 97, 119, 45, 255, 46, 116, 120, 116));
                assert(leaf === 'raw-\udcff.txt', 'surrogateescape');
                const p = dir + '/' + leaf, link = dir + '/link.txt';
                assert(__n.realpath(p) === p && __n.fileStamp(p) === null, 'missing path');
                __n.writeFile(p, Uint8Array.of(0xff, 13, 10));
                assert(__n.realpath(link) === p, 'symlink target');
                const old = __n.fileStamp(p);
                assert(old && old === __n.fileStamp(link), 'stamp through symlink');
                const [bytes, revision] = __n.readFileBytes(link, true);
                assert(bytes.join() === '255,13,10' && revision && revision === __n.readFileBytes(p, true)[1], 'snapshot through symlink');
                assert(__n.sameFile(p, link), 'identity through symlink');
                assert(__n.readRegularFileBytes(p, 3).join() === '255,13,10', 'exact byte limit');
                const error = (p, limit) => {
                    try { __n.readRegularFileBytes(p, limit); } catch (e) { return e.message; }
                };
                assert(error(p, 2) === 'file exceeds 2 bytes', 'oversize file');
                assert(error(link, 3) === 'not a regular file', 'bounded reads do not follow symlinks');
                __n.writeFile(p, Uint8Array.of(0xff));
                assert(__n.fileStamp(p) !== old, 'stamp after replacement');
                assert(__n.readFileBytes(link, true)[1] !== revision, 'revision after replacement');
                'ok';
            "#).unwrap();
            let tc = &mut v8::TryCatch::new(scope);
            match v8::Script::compile(tc, body, None).and_then(|s| s.run(tc)) {
                Some(v) => v.to_rust_string_lossy(tc),
                None => tc.exception().unwrap().to_rust_string_lossy(tc),
            }
        });
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_spawn_preserves_throwing_getters_and_starts_nothing() {
        on_v8(|| {
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            super::install(scope, context);
            let body = v8::String::new(scope, r#"
                const exception = new Error('test getter');
                const fail = () => { throw exception; };
                const before = __n.procList().length;
                [
                  { get env() { fail(); } },
                  { env: { get EDWIN_TEST() { fail(); } } },
                  { env: { EDWIN_TEST: { toString: fail } } },
                  { get pin() { fail(); } },
                  { pin: { executable: 'test stamp', get cwd() { fail(); } } },
                ].every(opts => {
                  try { __n.procSpawn(['/bin/true'], opts); }
                  catch (caught) { return caught === exception && __n.procList().length === before; }
                  return false;
                });
            "#).unwrap();
            let value = v8::Script::compile(scope, body, None).unwrap().run(scope).unwrap();
            assert!(value.is_true());
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn proc_spawn_refuses_reviewed_pins_without_launching() {
        on_v8(|| {
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            super::install(scope, context);
            let body = v8::String::new(scope, r#"
                const before = __n.procList().length;
                let error;
                try { __n.procSpawn(['/bin/true'], { cwd: '/', pin: { executable: 'stamp', cwd: 'stamp' } }); }
                catch (caught) { error = caught.message; }
                error === 'procSpawn: reviewed process pinning is not supported on macOS' &&
                  __n.procList().length === before;
            "#).unwrap();
            let value = v8::Script::compile(scope, body, None).unwrap().run(scope).unwrap();
            assert!(value.is_true());
        });
    }

    /// Isolates asked for from test threads of their own, one after another and two at once, each run on the V8
    /// thread: none faults for want of the memory protection key V8 set up there.
    #[test]
    fn isolates_from_any_test_thread() {
        let run = |n: i32| {
            on_v8(move || {
                let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
                let scope = &mut v8::HandleScope::new(isolate);
                let context = v8::Context::new(scope, Default::default());
                let scope = &mut v8::ContextScope::new(scope, context);
                let code = v8::String::new(scope, &format!("{n} * 2")).unwrap();
                let v = v8::Script::compile(scope, code, None)
                    .unwrap()
                    .run(scope)
                    .unwrap();
                v.int32_value(scope).unwrap()
            })
        };
        assert_eq!(std::thread::spawn(move || run(1)).join().unwrap(), 2);
        assert_eq!(std::thread::spawn(move || run(2)).join().unwrap(), 4);
        let both = [3, 4].map(|n| std::thread::spawn(move || run(n)));
        assert_eq!(both.map(|t| t.join().unwrap()), [6, 8]);
    }
}

#[cfg(all(test, unix))]
mod syntax_tests {
    use crate::snapshot::on_v8;

    /// The tree-sitter natives as JS calls them, on an isolate of its own: the string's indices come back, the
    /// errors are JS errors.
    #[test]
    fn the_syntax_natives_from_javascript() {
        let dir = crate::syntax::tests::bundle();
        let result = on_v8(move || {
            crate::syntax::use_dir(&dir);
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            super::install(scope, context);
            let tc = &mut v8::TryCatch::new(scope);
            let code = v8::String::new(tc, JS).unwrap();
            match v8::Script::compile(tc, code, None).and_then(|s| s.run(tc)) {
                Some(v) => v.to_rust_string_lossy(tc),
                None => tc.exception().unwrap().to_rust_string_lossy(tc),
            }
        });
        assert_eq!(result, "ok");
    }

    const JS: &str = r#"
      const eq = (a, b, what) => {
        if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)}, not ${JSON.stringify(b)}`);
      };
      const err = f => { try { f(); return 'no error'; } catch (e) { return e instanceof Error ? e.message : 'not an Error'; } };
      eq(__n.synLoad('rust'), ['highlights', 'indents', 'injections', 'tags'], 'kinds');
      const text = 'fn 𝔸() { let é = Foo; }\n';
      const t = __n.synParse('rust', text);
      eq(typeof t, 'number', 'tree');
      const spans = r => {
        const out = [];
        for (let i = 0; i < r.captures.length; i += 4) out.push([r.names[r.captures[i]], text.slice(r.captures[i + 1], r.captures[i + 2])]);
        return out;
      };
      const all = spans(__n.synQuery(t, 'highlights'));
      for (const c of [['keyword', 'fn'], ['function', '𝔸'], ['keyword', 'let'], ['constructor', 'Foo']])
        if (!all.some(s => s[0] === c[0] && s[1] === c[1])) throw new Error(`no ${c} in ${JSON.stringify(all)}`);
      const r = __n.synQuery(t, 'highlights', text.indexOf('Foo'), text.indexOf(';'));
      eq(r.captures.length % 4, 0, 'four numbers a capture');
      eq(spans(r).filter(s => s[0] === 'constructor'), [['constructor', 'Foo']], 'a range');
      // Asked for, a match a capture, one match's captures sharing it: 𝔸's @name and @definition.function.
      const tg = __n.synQuery(t, 'tags', 0, text.length, true);
      eq(tg.matches.length * 4, tg.captures.length, 'a match a capture');
      const first = k => { for (let i = 0; i < tg.captures.length; i += 4) if (tg.names[tg.captures[i]] === k) return i / 4; return -1; };
      eq(text.slice(tg.captures[4 * first('name') + 1], tg.captures[4 * first('name') + 2]), '𝔸', 'the name');
      eq(tg.matches[first('name')], tg.matches[first('definition.function')], 'one match');
      eq('matches' in __n.synQuery(t, 'tags'), false, 'not asked for');
      // The named nodes holding a range, innermost first, as pairs of the string's indices: é, its let, the block.
      const ns = __n.synNodes(t, text.indexOf('é'), text.indexOf('é') + 1), steps = [];
      for (let i = 0; i < ns.length; i += 2) steps.push(text.slice(ns[i], ns[i + 1]));
      eq(steps.slice(0, 3), ['é', 'let é = Foo;', '{ let é = Foo; }'], 'the nodes');
      eq(__n.synNodes(t, text.indexOf('é')).slice(0, 2), ns.slice(0, 2), 'an empty range: the node it is inside');
      eq(err(() => __n.synNodes(t, -1, 2)), 'synNodes: start and end are string indices', 'a negative start');
      eq(err(() => __n.synLoad('../rust')), 'no grammar "../rust": a grammar\'s name is letters, digits and _', 'a path');
      eq(err(() => __n.synLoad('nosuch')), 'no grammar nosuch', 'a missing grammar');
      eq(err(() => __n.synParse('rust', 5)), 'synParse: the text is not a string', 'not a string');
      eq(err(() => __n.synQuery(t, 'highlights', -1)), 'synQuery: start and end are string indices', 'a negative start');
      eq(err(() => __n.synQuery(t, 'folds')), 'rust has no "folds" query', 'a kind the bundle lacks');
      // An edit at indices of the JS string: 𝔸 is two of them, and the edit after it moves Foo along.
      const at = text.indexOf('Foo'), edited = text.slice(0, at) + 'Bar' + text.slice(at + 3);
      eq(__n.synEdit(t, at, 3, 'Bar'), undefined, 'an edit');
      const after = __n.synQuery(t, 'highlights'), got = [];
      for (let i = 0; i < after.captures.length; i += 4) got.push([after.names[after.captures[i]], edited.slice(after.captures[i + 1], after.captures[i + 2])]);
      if (!got.some(s => s[0] === 'constructor' && s[1] === 'Bar') || got.some(s => s[1] === 'Foo')) throw new Error(`after the edit: ${JSON.stringify(got)}`);
      eq(err(() => __n.synEdit(t, edited.length, 1, '')), `synEdit: 1 deleted at ${edited.length} goes past syntax tree ${t}'s text of ${edited.length}`, 'past the end');
      eq(err(() => __n.synEdit(t, -1, 0, '')), 'synEdit: the position and the length deleted are string indices', 'a negative position');
      eq(err(() => __n.synEdit(t, 0.5, 0, '')), 'synEdit: the position and the length deleted are string indices', 'a fraction');
      eq(err(() => __n.synEdit(t, 0, 0, 5)), 'synEdit: the text inserted is not a string', 'not a string');
      eq([__n.synFree(t), __n.synFree(t)], [true, false], 'freed once');
      eq(err(() => __n.synEdit(t, 0, 0, 'x')), `no syntax tree ${t}`, 'editing a freed tree');
      eq(err(() => __n.synQuery(t, 'highlights')), `no syntax tree ${t}`, 'a freed tree');
      eq(err(() => __n.synNodes(t, 0, 1)), `no syntax tree ${t}`, 'the nodes of a freed tree');
      'ok'
    "#;

    /// Boot with the native host and shipped Scheme, finish native startup, then evaluate CODE.
    /// Returns its value as a string or what it threw.
    fn with_core(code: String) -> String {
        let dir = crate::syntax::tests::bundle();
        on_v8(move || {
            crate::syntax::use_dir(&dir);
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            super::install(scope, context);
            for name in ["native/prelude", "native/host-native", "native/term", "native/boot"] {
                assert!(super::run_source(scope, name), "{name} failed");
                scope.perform_microtask_checkpoint();
            }
            // Use the driver's restore step rather than loading individual command dependencies.
            let setup = v8::String::new(scope, "Ed.finishStartup()").unwrap();
            v8::Script::compile(scope, setup, None).unwrap().run(scope).unwrap();
            let tc = &mut v8::TryCatch::new(scope);
            let code = v8::String::new(tc, &code).unwrap();
            match v8::Script::compile(tc, code, None).and_then(|s| s.run(tc)) {
                Some(v) => v.to_rust_string_lossy(tc),
                None => tc.exception().unwrap().to_rust_string_lossy(tc),
            }
        })
    }

    /// Faces from the grammars' highlights queries (src/syntax.ts) as a frame draws them, for each mode of the
    /// bundle: the classes of Ed.renderBuffer's runs for each fixture of test/syntax-faces.txt are its golden
    /// runs; each line drawn alone (a window whose first line is inside a comment or string begun above it) has
    /// the classes it has in the whole; and after edits, the classes are those of a fresh buffer of the same text
    /// (the tree kept in step through the edit log). Every mode scm/prog.scm declares but the Lisp modes has a fixture.
    #[test]
    fn the_core_highlights_each_language_as_its_golden_runs() {
        let golden = include_str!("../../test/syntax-faces.txt");
        let prog = include_str!("../../scm/prog.scm");
        let code = format!(
            "const GOLDEN = {}, PROG = {};\n{}",
            js_str(golden),
            js_str(prog),
            GOLDEN_JS
        );
        assert_eq!(with_core(code), "ok");
    }

    /// A keystroke in 10,000 lines sends one character's edit to the existing tree and queries only the
    /// 60-line viewport. The parser's own work relative to a fresh parse is tested in syntax.rs.
    #[test]
    fn a_key_in_10000_lines_redraws_its_faces_within_its_budget() {
        let _alone = crate::syntax::tests::heavy();
        let blocks: Vec<String> = crate::syntax::tests::BLOCKS
            .iter()
            .map(|(name, block, word)| {
                format!("[{}, {}, {}]", js_str(name), js_str(block), js_str(word))
            })
            .collect();
        let out = with_core(format!(
            "const BLOCKS = [{}];\n{SYNTAX_WORK_JS}\n{}",
            blocks.join(", "),
            BUDGET_JS
        ));
        eprintln!("{out}");
        assert!(out.ends_with("\nok"), "{out}");
    }

    const SYNTAX_WORK_JS: &str = r#"
      const Ed = globalThis.Ed, syn = Ed.host.syntax;
      let work;
      const reset = () => work = { parses: 0, parsed: 0, edits: 0, edited: 0, queries: 0, queried: 0 };
      reset();
      const parse = syn.parse, edit = syn.edit, query = syn.query;
      syn.parse = (grammar, text) => {
        work.parses++; work.parsed += text.length;
        return parse(grammar, text);
      };
      syn.edit = (id, at, del, ins) => {
        work.edits++; work.edited += del + ins.length;
        return edit(id, at, del, ins);
      };
      syn.query = (id, kind, start, end, matches) => {
        work.queries++; work.queried += end - start;
        return query(id, kind, start, end, matches);
      };
    "#;

    const BUDGET_JS: &str = r#"
      const MODE = { rust: 'rust-mode', c: 'c-mode', javascript: 'js-mode', nix: 'nix-mode', python: 'python-mode' };
      for (const [grammar, block, word] of BLOCKS) {
        const text = block.repeat(1000);
        const b = Ed.getBufferCreate(`budget-${grammar}`);
        Ed.replaceText(b, 0, b.rope.length, text);
        Ed.switchMajorMode(b, MODE[grammar]);
        for (const [place, no] of [['first', 0], ['middle', 500], ['last', 999]]) {
          const at = no * block.length + block.indexOf(word) + word.length;
          const o = { from: Math.max(0, no - 3) * block.length, count: 60, runs: true, html: false };
          if (!Ed.renderBuffer(b, o).some(l => l.runs.some(r => r.cls === 'kw'))) throw new Error(`${grammar}: no keyword drawn`);
          for (let i = 0; i < 8; i++) {
            reset();
            if (i % 2 === 0) Ed.replaceText(b, at, at, 'z'); else Ed.replaceText(b, at, at + 1, '');
            Ed.renderBuffer(b, o);
            if (work.parses || work.edits !== 1 || work.edited !== 1 ||
                work.queries !== 1 || !(work.queried > 0 && work.queried <= 7 * block.length))
              throw new Error(`${grammar} at ${place}, edit ${i}: ${JSON.stringify(work)}`);
          }
        }
        Ed.closeServerBuffer(b);
      }
      'syntax incremental viewport work\nok'
    "#;

    /// TEXT as a JavaScript string literal.
    fn js_str(text: &str) -> String {
        let mut out = String::from("\"");
        for c in text.encode_utf16() {
            match c {
                0x22 => out.push_str("\\\""),
                0x5c => out.push_str("\\\\"),
                0x20..=0x7e => out.push(c as u8 as char),
                _ => out.push_str(&format!("\\u{c:04x}")),
            }
        }
        out.push('"');
        out
    }

    const GOLDEN_JS: &str = r#"
      const Ed = globalThis.Ed;
      if (!Ed.host.syntax) throw new Error('the native host has no syntax');
      /* The fixtures: "=== MODE", its text, "---", then one "CLASS<tab>TEXT" line a run with a face. */
      const fixtures = [];
      for (const part of GOLDEN.split(/^=== /m).slice(1)) {
        const nl = part.indexOf('\n'), mode = part.slice(0, nl).trim(), rest = part.slice(nl + 1);
        const sep = rest.indexOf('\n---\n');
        if (sep < 0) throw new Error(`${mode}: no ---`);
        const want = rest.slice(sep + 5).split('\n').filter(l => l && !l.startsWith('#'));
        fixtures.push({ mode, text: rest.slice(0, sep + 1), want });
      }
      /* The Lisp modes have no grammar: the Lisp lexer reads them (Ed.lispDialect). */
      const modes = [...PROG.matchAll(/^\(define-language (\S+) /gm)].map(m => m[1]).filter(m => !Ed.lispDialect({ mode: m }));
      const have = fixtures.map(f => f.mode);
      if (JSON.stringify([...modes].sort()) !== JSON.stringify([...have].sort()))
        throw new Error(`modes ${modes} but fixtures for ${have}`);
      let n = 0;
      const buffer = (mode, text) => {
        const b = Ed.getBufferCreate(`golden-${++n}`);
        Ed.replaceText(b, 0, b.rope.length, text);
        Ed.switchMajorMode(b, mode);
        b.pt = b.rope.length;
        return b;
      };
      /* The faced runs of lines FROM (a position) on, COUNT of them: [class, text] each. */
      const runs = (b, from = 0, count = 100000) => {
        const out = [];
        for (const l of Ed.renderBuffer(b, { from, count, runs: true, html: false }))
          for (const r of l.runs) if (!r.k && r.cls) out.push([r.cls, l.text.slice(r.s, r.e)]);
        return out;
      };
      const lines = b => Ed.renderBuffer(b, { from: 0, count: 100000, runs: true, html: false });
      const errors = [];
      for (const f of fixtures) {
        const b = buffer(f.mode, f.text);
        if (b.mode !== f.mode) { errors.push(`${f.mode}: the buffer is in ${b.mode}`); continue; }
        const got = runs(b).map(([c, t]) => `${c}\t${t}`);
        if (JSON.stringify(got) !== JSON.stringify(f.want))
          errors.push(`${f.mode}: the runs are\n${got.join('\n')}`);
        /* Each line drawn as a window's first line. */
        const whole = lines(b);
        for (const l of whole) {
          const alone = Ed.renderBuffer(b, { from: l.o, count: 1, runs: true, html: false })[0];
          if (JSON.stringify(alone.runs) !== JSON.stringify(l.runs)) errors.push(`${f.mode}: line at ${l.o} drawn alone differs`);
        }
        /* Edits: a line typed in the middle a character at a time, a line deleted, an edit undone by hand. */
        const mid = f.text.indexOf('\n', f.text.length >> 1) + 1;
        for (const ch of 'x = 1;\n') { Ed.replaceText(b, mid, mid, ch); runs(b, 0, 3); }
        runs(b);
        Ed.replaceText(b, mid, mid + 7, '');
        const first = b.rope.indexOf('\n') + 1;
        Ed.replaceText(b, 0, first, '');
        runs(b);
        Ed.replaceText(b, 0, 0, f.text.slice(0, first));
        const after = runs(b), fresh = runs(buffer(f.mode, b.rope.toString()));
        if (b.rope.toString() !== f.text) errors.push(`${f.mode}: the edits did not give the text back`);
        if (JSON.stringify(after) !== JSON.stringify(fresh)) errors.push(`${f.mode}: after edits the runs differ from a fresh buffer's`);
      }
      errors.length ? errors.join('\n\n') : 'ok'
    "#;

    /// Markdown's fenced code highlighted with the real grammars (Ed.syntax.blockClasses, markdown.ts's
    /// lexer): Python, Nix, Rust, shell and JavaScript, including fences under list items and an unclosed
    /// fence. Keywords, strings and comments keep the code-block background, including the Scheme
    /// lexer's faces. Prose keeps its Markdown faces. Each line drawn alone agrees with the whole,
    /// and after a line is typed into a block and taken back, the runs are a fresh buffer's.
    #[test]
    fn the_core_highlights_markdown_fences_with_their_grammars() {
        assert_eq!(with_core(MARKDOWN_FENCES_JS.to_string()), "ok");
    }

    const MARKDOWN_FENCES_JS: &str = r#"
      const Ed = globalThis.Ed;
      const NOTE = [
        '# Blocks', 'Plain def text.',
        '```python', '# Inside the fence', 'def f(x):', '    """Doc', '    string."""', '    return x  # note', '```',
        '```nix', '{ pkgs, ... }: let a = "b"; in a', '```',
        '~~~RUST,no_run options', 'fn main() { let v = 1; }', '~~~~',
        '```sh', 'if true; then echo "x"; fi', '```',
        '- an item', '  ```js', '  const y = "z";', '  ```',
        '- another', '  ```python', '  def h():', '      return "w"', '  ```',
        '```scheme', '(define (g) 1)', '```',
        '~~~python', '# Not a heading', 'answer = "tail"',
      ].join('\n');
      let n = 0;
      const buffer = text => {
        const b = Ed.getBufferCreate(`markdown-fences-${++n}.md`);
        Ed.replaceText(b, 0, b.rope.length, text);
        Ed.switchMajorMode(b, 'markdown-mode');
        return b;
      };
      const runs = (b, from = 0, count = 100000) => {
        const out = [];
        for (const l of Ed.renderBuffer(b, { from, count, runs: true, html: false }))
          for (const r of l.runs) if (!r.k && r.cls) out.push([r.cls, l.text.slice(r.s, r.e)]);
        return out;
      };
      const code = 'markdown-code-block', face = name => `${code} ${name}`;
      const errors = [];
      const b = buffer(NOTE), got = runs(b), has = (cls, text) => got.some(([c, t]) => c === cls && t === text);
      for (const [name, text] of [['kw', 'def'], ['fn', 'f'], ['kw', 'return'], ['cm', '# note'],
        ['cm', '# Inside the fence'], ['kw', 'let'], ['kw', 'in'], ['st', '"b"'], ['kw', 'fn'], ['fn', 'main'],
        ['kw', 'if'], ['kw', 'fi'], ['kw', 'const'], ['st', '"z"'], ['cm', '# Not a heading'], ['st', '"tail"']])
        if (!has(face(name), text)) errors.push(`no ${face(name)} ${text}`);
      if (!got.some(([c, t]) => c.startsWith(code + ' ') && t.includes('Doc'))) errors.push('the docstring has no face');
      if (got.some(([c, t]) => c.startsWith(code + ' ') && /Plain|item/.test(t))) errors.push('a code face in prose');
      if (!has(face('kw'), 'define') || !has(face('fn'), 'g')) errors.push('the scheme block lost its Lisp faces');
      /* The indented Python fence (under a list item): its lines' faces as they come. */
      const ind = NOTE.indexOf('  def h');
      const indented = runs(b, ind, 2).filter(([c]) => c.startsWith(code + ' '));
      const expected = [['kw', 'def'], ['fn', 'h'], ['kw', 'return'], ['st', '"w"']].map(([c, t]) => [face(c), t]);
      if (JSON.stringify(indented) !== JSON.stringify(expected))
        errors.push('the indented python block: ' + JSON.stringify(indented));
      for (const l of Ed.renderBuffer(b, { from: 0, count: 100000, runs: true, html: false })) {
        const alone = Ed.renderBuffer(b, { from: l.o, count: 1, runs: true, html: false })[0];
        if (JSON.stringify(alone.runs) !== JSON.stringify(l.runs)) errors.push(`the line at ${l.o} drawn alone differs`);
      }
      const at = NOTE.indexOf('    return'), typed = '    y = [1, "2"]\n';
      for (let i = 0; i < typed.length; i++) { Ed.replaceText(b, at + i, at + i, typed[i]); runs(b, 0, 12); }
      if (!runs(b).some(([c, t]) => c === face('st') && t === '"2"')) errors.push('the typed string has no face');
      Ed.replaceText(b, at, at + typed.length, '');
      if (b.rope.toString() !== NOTE) errors.push('the edits did not give the text back');
      if (JSON.stringify(runs(b)) !== JSON.stringify(runs(buffer(NOTE)))) errors.push('after edits the runs differ from a fresh buffer\'s');
      errors.length ? errors.join('\n') + '\n' + got.map(r => r.join('\t')).join('\n') : 'ok'
    "#;

    /// Repeated edits inside a visible fence in a 200-fence note must not reparse other fences or
    /// query outside the 60-line viewport.
    #[test]
    fn a_key_in_a_note_of_200_blocks_redraws_its_faces_within_its_budget() {
        let _alone = crate::syntax::tests::heavy();
        let blocks: Vec<String> = crate::syntax::tests::BLOCKS
            .iter()
            .map(|(name, block, _)| format!("[{}, {}]", js_str(name), js_str(block)))
            .collect();
        let out = with_core(format!(
            "const BLOCKS = [{}];\n{SYNTAX_WORK_JS}\n{}",
            blocks.join(", "),
            MARKDOWN_BUDGET_JS
        ));
        eprintln!("{out}");
        assert!(out.ends_with("\nok"), "{out}");
    }

    const MARKDOWN_BUDGET_JS: &str = r#"
      const LANG = { rust: 'rust', c: 'c', javascript: 'js', nix: 'nix', python: 'python' };
      let note = '';
      for (let i = 0; i < 200; i++) {
        const [grammar, block] = BLOCKS[i % BLOCKS.length];
        note += `## Block ${i}\n~~~${LANG[grammar]}\n${block}~~~\n`;
      }
      const b = Ed.getBufferCreate('markdown-budget.md');
      Ed.replaceText(b, 0, b.rope.length, note);
      Ed.switchMajorMode(b, 'markdown-mode');
      const head = note.indexOf('## Block 100\n'), at = note.indexOf('\n', note.indexOf('~~~', head)) + 2;
      const o = { from: note.indexOf('## Block 97\n'), count: 60, runs: true, html: false };
      reset();
      if (!Ed.renderBuffer(b, o).some(l => l.runs.some(r => r.cls === 'markdown-code-block kw'))) throw new Error('no keyword drawn');
      const viewport = work.queried;
      for (let i = 0; i < 8; i++) {
        reset();
        if (i % 2 === 0) Ed.replaceText(b, at, at, 'z'); else Ed.replaceText(b, at, at + 1, '');
        Ed.renderBuffer(b, o);
        // Identical fences can share a tree, in which case the changed fence may need its own parse.
        if ((i === 0 && work.parses + work.edits !== 1) || work.parses + work.edits > 1 ||
            work.parsed > BLOCKS[0][1].length + 1 ||
            work.edited > 1 || !(work.queries > 0 && work.queried <= viewport + 60))
          throw new Error(`Markdown fence edit ${i}: ${JSON.stringify(work)} (viewport ${viewport})`);
      }
      'Markdown incremental viewport work\nok'
    "#;

    /// Imenu from the grammars' tags queries (Ed.syntax.imenu, src/syntax.ts), for each mode of the bundle
    /// whose grammar has one: the definitions of each fixture of test/syntax-imenu.txt, as KIND, NAME and line,
    /// are its golden list. Every such mode has a fixture, and no other mode does.
    #[test]
    fn the_core_lists_each_languages_definitions_as_its_golden_imenu() {
        let golden = include_str!("../../test/syntax-imenu.txt");
        let prog = include_str!("../../scm/prog.scm");
        let code = format!(
            "const GOLDEN = {}, PROG = {};\n{}",
            js_str(golden),
            js_str(prog),
            IMENU_JS
        );
        assert_eq!(with_core(code), "ok");
    }

    const IMENU_JS: &str = r#"
      const Ed = globalThis.Ed;
      /* The fixtures: "=== MODE", its text, "---", then one "KIND<tab>NAME<tab>LINE" line a definition. */
      const fixtures = [];
      for (const part of GOLDEN.split(/^=== /m).slice(1)) {
        const nl = part.indexOf('\n'), mode = part.slice(0, nl).trim(), rest = part.slice(nl + 1);
        const sep = rest.indexOf('\n---\n');
        if (sep < 0) throw new Error(`${mode}: no ---`);
        const want = rest.slice(sep + 5).split('\n').filter(l => l && !l.startsWith('#'));
        fixtures.push({ mode, text: rest.slice(0, sep + 1), want });
      }
      /* The Lisp modes have no grammar: the Lisp lexer reads them (Ed.lispDialect). */
      const modes = [...PROG.matchAll(/^\(define-language (\S+) /gm)].map(m => m[1])
        .filter(m => !Ed.lispDialect({ mode: m }) && globalThis.__n.synLoad(Ed.syntax.grammarOf(m)).includes('tags'));
      const have = fixtures.map(f => f.mode);
      if (JSON.stringify([...modes].sort()) !== JSON.stringify([...have].sort()))
        throw new Error(`modes with tags ${modes} but fixtures for ${have}`);
      const errors = [];
      let n = 0;
      for (const f of fixtures) {
        const b = Ed.getBufferCreate(`imenu-${++n}`);
        Ed.replaceText(b, 0, b.rope.length, f.text);
        Ed.switchMajorMode(b, f.mode);
        const items = Ed.syntax.imenu(b);
        if (!items) { errors.push(`${f.mode}: no items`); continue; }
        const got = items.map(it => `${it.kind}\t${it.name}\t${Ed.lineNo(b.rope, it.pos)}`);
        if (JSON.stringify(got) !== JSON.stringify(f.want)) errors.push(`${f.mode}: the definitions are\n${got.join('\n')}`);
      }
      errors.length ? errors.join('\n\n') : 'ok'
    "#;

    /// The fixtures of test/fixtures/syntax-indent, each as its formatter left it (rustfmt, gofmt, clang-format,
    /// prettier, alejandra, shfmt -i 2, taplo, tofu fmt, google-java-format, CSharpier, meson format, gdformat
    /// --use-spaces=4), as a JavaScript object of mode to text.
    fn indent_fixtures() -> String {
        let files = [
            ("rust-mode", include_str!("../../test/fixtures/syntax-indent/rust.rs")),
            ("go-mode", include_str!("../../test/fixtures/syntax-indent/go.go")),
            ("c-mode", include_str!("../../test/fixtures/syntax-indent/c.c")),
            ("json-mode", include_str!("../../test/fixtures/syntax-indent/json.json")),
            ("js-mode", include_str!("../../test/fixtures/syntax-indent/javascript.js")),
            ("typescript-mode", include_str!("../../test/fixtures/syntax-indent/typescript.ts")),
            ("tsx-mode", include_str!("../../test/fixtures/syntax-indent/tsx.tsx")),
            ("nix-mode", include_str!("../../test/fixtures/syntax-indent/nix.nix")),
            ("c++-mode", include_str!("../../test/fixtures/syntax-indent/cpp.cpp")),
            ("java-mode", include_str!("../../test/fixtures/syntax-indent/java.java")),
            ("csharp-mode", include_str!("../../test/fixtures/syntax-indent/csharp.cs")),
            ("sh-mode", include_str!("../../test/fixtures/syntax-indent/sh.sh")),
            ("toml-mode", include_str!("../../test/fixtures/syntax-indent/toml.toml")),
            ("terraform-mode", include_str!("../../test/fixtures/syntax-indent/hcl.tf")),
            ("meson-mode", include_str!("../../test/fixtures/syntax-indent/meson.build")),
            ("gdscript-mode", include_str!("../../test/fixtures/syntax-indent/gdscript.gd")),
        ];
        let body: Vec<String> = files.iter().map(|(m, t)| format!("{}: {}", js_str(m), js_str(t))).collect();
        format!("{{{}}}", body.join(", "))
    }

    /// The indent engine (Ed.syntax.indent, src/syntax.ts) with the real grammars and the bundle's indents
    /// queries: re-indenting each formatted fixture changes nothing (no edit at all); the fixture with its
    /// blanks taken away (but in the lines the rules keep: strings and comments begun above; in GDScript only
    /// the lines inside a bracket) comes back, re-indented as a region and line by line from the top; RET
    /// (evil-newline-and-indent) after {, ( and a closing brace, with the bracket's pair after point
    /// (electric-pair-mode) and without, and after each language's block openers and closers, puts the new line at
    /// the column of the language's formatter; every bundle mode with an indents query has a fixture; and each
    /// bundle mode without one (YAML, nginx, Typst, NASM, Just, ...) keeps the line above's blanks.
    #[test]
    fn the_core_indents_each_language_as_its_formatter() {
        let code = format!(
            "const FIXTURES = {}, PROG = {};\n{}",
            indent_fixtures(),
            js_str(include_str!("../../scm/prog.scm")),
            INDENT_JS
        );
        assert_eq!(with_core(code), "ok");
    }

    const INDENT_JS: &str = r#"
      const Ed = globalThis.Ed, S = globalThis.Scheme;
      const errors = [];
      let n = 0;
      const buffer = (mode, text) => {
        const b = Ed.getBufferCreate(`indent-${++n}`);
        Ed.replaceText(b, 0, b.rope.length, text);
        Ed.switchMajorMode(b, mode);
        Ed.setWindowBuffer(b);
        return b;
      };
      const firstDiff = (a, b) => {
        const x = a.split('\n'), y = b.split('\n');
        const i = x.findIndex((l, k) => l !== y[k]);
        return `line ${i + 1}: ${JSON.stringify(x[i])}, not ${JSON.stringify(y[i])}`;
      };
      /* GDScript's statement lines are placed by the offside rule, as Python's are: their blanks are its blocks. */
      const OFFSIDE = new Set(['gdscript-mode']);
      /* Whether each line of TEXT begins inside a bracket, outside strings and # comments. */
      const bracketed = text => {
        const inside = [];
        for (let i = 0, depth = 0, q = null; i < text.length; i++) {
          if (i === 0 || text[i - 1] === '\n') inside.push(depth > 0 && q === null);
          const c = text[i];
          if (q !== null) { if (text.startsWith(q, i)) { i += q.length - 1; q = null; } else if (c === '\\') i++; continue; }
          if (c === '#') { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue; }
          if (c === '"' || c === "'") { q = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c; i += q.length - 1; continue; }
          if ('([{'.includes(c)) depth++;
          else if (')]}'.includes(c)) depth--;
        }
        return inside;
      };
      /* Every mode of the bundle with an indents query has a fixture (Python's is the_core_indents_python_as_black's),
         and no other mode does. */
      const modes = [...PROG.matchAll(/^\(define-language (\S+) /gm)].map(m => m[1]);
      const ruled = modes.filter(m => Ed.syntax.grammarOf(m) && globalThis.__n.synLoad(Ed.syntax.grammarOf(m)).includes('indents'));
      const have = [...Object.keys(FIXTURES), 'python-mode'];
      if (JSON.stringify([...ruled].sort()) !== JSON.stringify([...have].sort()))
        errors.push(`modes with indents ${ruled} but fixtures for ${have}`);
      /* Modes without a query keep each line's blanks: = reports that it has
         no rules, and RET takes the line above's blanks. */
      for (const mode of modes.filter(m => Ed.syntax.grammarOf(m) && !ruled.includes(m))) {
        const text = 'a:\n   b: 1\n', b = buffer(mode, text);
        if (Ed.syntax.indents(b, 0, text.length) !== null) errors.push(`${mode}: indents without rules`);
        const point = b.pt = text.indexOf('1');
        const refusal = S.evalString("(guard (e ((user-error? e) (error-message e))) (evil-indent 1 (point-max) 'line) #f)");
        if (refusal !== `No indentation rules for ${mode}` || b.rope.toString() !== text || b.pt !== point)
          errors.push(`${mode}: = without rules: ${JSON.stringify([refusal, b.rope.toString(), b.pt])}`);
        b.pt = text.indexOf('1') + 1;
        S.evalString('(evil-newline-and-indent)');
        if (b.rope.toString() !== 'a:\n   b: 1\n   \n') errors.push(`${mode}: RET without rules: ${JSON.stringify(b.rope.toString())}`);
      }
      for (const [mode, text] of Object.entries(FIXTURES)) {
        const b = buffer(mode, text), ver = b.ver;
        b.modified = false;
        const want = Ed.syntax.indents(b, 0, text.length);
        if (!want) { errors.push(`${mode}: no indent rules`); continue; }
        S.evalString('(indent-region 1 (point-max))');
        if (b.ver !== ver || b.modified || b.rope.toString() !== text)
          errors.push(`${mode}: re-indenting the formatted text changed it: ${firstDiff(b.rope.toString(), text)}`);
        /* Its blanks taken away but where the rules keep them; in an offside language only in the lines that begin
           inside a bracket. */
        const lines = text.split('\n'), inside = OFFSIDE.has(mode) ? bracketed(text) : null;
        const bare = lines.map((l, i) => want.want[i] === null || (inside && !inside[i]) ? l : l.replace(/^[ \t]+/, '')).join('\n');
        const r = buffer(mode, bare);
        S.evalString('(indent-region 1 (point-max))');
        if (r.rope.toString() !== text) errors.push(`${mode}: re-indenting the bare text as a region: ${firstDiff(r.rope.toString(), text)}`);
        const l = buffer(mode, bare);
        for (let ls = 0; ls < l.rope.length; ls = Ed.eol(l.rope, ls) + 1) Ed.syntax.indent(l, ls, ls, false);
        if (l.rope.toString() !== text) errors.push(`${mode}: re-indenting the bare text line by line: ${firstDiff(l.rope.toString(), text)}`);
      }
      /* Layouts a formatter also leaves, besides its fixture's, which re-indenting leaves where they are: a comment
         after a case's statements at their level (gofmt keeps it there or at the case's); the comments before an
         elif, an else or a fi at the body's level (shfmt keeps them there or at the if's); the command after a
         here-document piped onward a level in (tree-sitter-bash parses it as a statement of its own); a lambda
         argument begun on its call's line (google-java-format 2.0 lays it out so, the fixture's 1.37 on a line of
         its own). */
      const KEPT = [
        ['go-mode', 'package main\n\nfunc f(x int) {\n\tswitch x {\n\tcase 1:\n\t\tg()\n\t\t// still one\n\tcase 2:\n\t\th()\n\t// before the default\n\tdefault:\n\t}\n}\n'],
        ['sh-mode', 'if a; then\n  b\n  # c\nelif d; then\n  e\n  # f\n  # g\nelse\n  h\n  # i\nfi\n'],
        ['sh-mode', 'f() {\n  cat <<EOF |\nx\nEOF\n    grep x\n  y\n}\n'],
        ['java-mode', 'class A {\n  void f() {\n    items.forEach(item -> {\n      process(item);\n    });\n  }\n}\n'],
      ];
      for (const [mode, text] of KEPT) {
        const b = buffer(mode, text);
        Ed.syntax.indent(b, 0, text.length, false);
        if (b.rope.toString() !== text) errors.push(`${mode}: re-indenting gofmt's comments changed them: ${firstDiff(b.rope.toString(), text)}`);
      }
      /* [mode, text with | for point, the blanks of the line point is on after RET, those of the line after it
         or null] */
      const CASES = [
        ['rust-mode', 'fn main() {|', '    ', null],
        ['rust-mode', 'fn main() {|}', '    ', ''],
        ['rust-mode', 'fn main() {\n    let x = foo(|', '        ', null],
        ['rust-mode', 'fn main() {\n    let x = foo(|)\n}\n', '        ', '    '],
        ['rust-mode', 'fn main() {\n    if a {\n        b\n    }|', '    ', null],
        ['rust-mode', 'fn main() {\n    if a {\n        b\n    }|\n}\n', '    ', ''],
        ['rust-mode', 'fn a() {\n}|\nfn b() {}\n', '', ''],
        ['rust-mode', 'fn main() {\n    match x {|}\n}\n', '        ', '    '],
        ['rust-mode', 'impl A {\n    fn f(&self) {|\n}\n', '        ', ''],
        ['rust-mode', 'fn f() {\n    let Some(y) = x else {|\n}\n', '        ', ''],
        ['rust-mode', 'fn f() {\n    let n = items\n        .iter()\n        .then(async {|});\n}\n', '            ', '        '],
        ['go-mode', 'func main() {|', '\t', null],
        ['go-mode', 'func main() {|}', '\t', ''],
        ['go-mode', 'func main() {\n\tx := foo(|)\n}\n', '\t\t', '\t'],
        ['go-mode', 'func main() {\n\tswitch x {|}\n}\n', '\t', '\t'],
        ['go-mode', 'func main() {\n\tswitch x {\n\tcase 1:|\n\t}\n}\n', '\t\t', '\t'],
        ['go-mode', 'func main() {\n\tif a {\n\t\tb()\n\t}|', '\t', null],
        ['c-mode', 'int main(void) {|}', '    ', ''],
        ['c-mode', 'int main(void) {\n    foo(|', '        ', null],
        ['c-mode', 'int main(void) {\n    if (a) {\n        b();\n    }|', '    ', null],
        ['c-mode', 'int main(void) {\n    if (a &&\n        (b +\n         c)) {|}\n}\n', '        ', '    '],
        ['c-mode', 'int main(void) {\n    switch (x) {|}\n}\n', '    ', '    '],
        ['c-mode', 'int main(void) {\n    switch (x) {\n    case 1:|\n    }\n}\n', '        ', '    '],
        ['json-mode', '{|}', '  ', ''],
        ['json-mode', '{\n  "a": [|', '    ', null],
        ['json-mode', '{\n  "a": [\n    1\n  ]|', '  ', null],
        ['typescript-mode', 'function f() {|}', '  ', ''],
        ['typescript-mode', 'function f() {\n  const x = foo(|', '    ', null],
        ['typescript-mode', 'function f() {\n  if (a) {\n    b();\n  }|', '  ', null],
        ['typescript-mode', 'class A {|}', '  ', ''],
        ['typescript-mode', 'function f() {\n  if (a)|\n}\n', '    ', ''],
        ['typescript-mode', 'function f() {\n  const x = items\n    .map((y) => {|});\n}\n', '      ', '    '],
        ['js-mode', 'function f() {\n  return [|]\n}\n', '    ', '  '],
        ['js-mode', 'switch (x) {\n  case 1:|\n}\n', '    ', ''],
        ['tsx-mode', 'const a = (\n  <div>|', '    ', null],
        ['tsx-mode', 'const a = (\n  <div>\n    <p>x</p>|\n  </div>\n);\n', '    ', '  '],
        ['toml-mode', 'a = [|', '  ', null],
        ['toml-mode', 'a = [|]', '  ', ''],
        ['toml-mode', 'a = [\n  1,|\n]\n', '  ', ''],
        ['toml-mode', '[t]\na = 1|', '', null],
        ['toml-mode', 'a = { b = [|] }', '  ', ''],
        ['sh-mode', 'f() {|', '  ', null],
        ['sh-mode', 'f() {|}', '  ', ''],
        ['sh-mode', 'if true; then|', '  ', null],
        ['sh-mode', 'if true; then|\nfi\n', '  ', ''],
        ['sh-mode', 'if true; then\n  a|', '  ', null],
        ['sh-mode', 'if true; then\n  a\nelse|', '  ', null],
        ['sh-mode', 'if true; then\n  a\n  else|\nfi\n', '  ', ''],
        ['sh-mode', 'if true; then\n  a\n  fi|', '', null],
        ['sh-mode', 'for x in a b; do|', '  ', null],
        ['sh-mode', 'for x in a b; do|\ndone\n', '  ', ''],
        ['sh-mode', 'while true; do\n  a\n  done|', '', null],
        ['sh-mode', 'case $x in\na)|', '  ', null],
        ['sh-mode', 'case $x in\na)|\nesac\n', '  ', ''],
        ['sh-mode', 'case $x in\na)\n  b\n  ;;|\nesac\n', '', ''],
        ['sh-mode', 'case $x in|\nesac\n', '', ''],
        ['sh-mode', 'f() {\n  cmd --a \\\n    --b|', '  ', null],
        ['sh-mode', 'x=$(|)', '  ', ''],
        ['sh-mode', 'arr=(|', '  ', null],
        ['sh-mode', 'f() {\n  cat <<EOF|\nEOF\n}\n', '  ', ''],
        ['sh-mode', 'f() {\n  if a; then\n    b\n  fi|\n}\n', '  ', ''],
        ['sh-mode', 'case $x in\na)\n  b|\nesac\n', '  ', ''],
        ['sh-mode', 'f() {\n  case $x in\n  a)|\n  esac\n}\n', '    ', '  '],
        ['sh-mode', 'a &&|', '  ', null],
        ['terraform-mode', 'resource "a" "b" {|', '  ', null],
        ['terraform-mode', 'resource "a" "b" {|}', '  ', ''],
        ['terraform-mode', 'locals {\n  a = {|', '    ', null],
        ['terraform-mode', 'locals {\n  a = [|]\n}\n', '    ', '  '],
        ['terraform-mode', 'locals {\n  a = f(|)\n}\n', '    ', '  '],
        ['terraform-mode', 'locals {\n  a = 1|\n}\n', '  ', ''],
        ['terraform-mode', 'a {\n  b {\n    c = 1\n  }|\n}\n', '  ', ''],
        ['terraform-mode', 'locals {\n  a = <<EOT|\nEOT\n}\n', '  ', ''],
        ['c++-mode', 'namespace a {|}', '', ''],
        ['c++-mode', 'class A {|};', '    ', ''],
        ['c++-mode', 'class A {\npublic:|\n};\n', '    ', ''],
        ['c++-mode', 'void f() {\n    auto g = [](int a) {|};\n}\n', '        ', '    '],
        ['java-mode', 'class A {|}', '  ', ''],
        ['java-mode', 'class A {\n  void f() {|\n}\n', '    ', ''],
        ['java-mode', 'class A {\n  void f() {\n    g(|);\n  }\n}\n', '        ', '    '],
        ['java-mode', 'class A {\n  void f() {\n    switch (x) {|}\n  }\n}\n', '      ', '    '],
        ['java-mode', 'class A {\n  void f() {\n    switch (x) {\n      case 1:|\n    }\n  }\n}\n', '        ', '    '],
        ['java-mode', 'class A {\n  void f() {\n    if (a)|\n  }\n}\n', '      ', '  '],
        ['java-mode', 'class A {\n  void f() {\n    x.forEach(y -> {|});\n  }\n}\n', '      ', '    '],
        ['java-mode', 'class A {\n  void f() {\n    int x =\n        1;|\n  }\n}\n', '    ', '  '],
        ['csharp-mode', 'class A\n{|}', '    ', ''],
        ['csharp-mode', 'class A\n{\n    void F()\n    {\n        if (a)|\n    }\n}\n', '            ', '    '],
        ['csharp-mode', 'class A\n{\n    void F()\n    {\n        if (a)\n            {|}\n    }\n}\n', '            ', '        '],
        ['csharp-mode', 'class A\n{\n    void F()\n    {\n        switch (x)\n        {\n            case 1:|\n        }\n    }\n}\n', '                ', '        '],
        ['csharp-mode', 'class A\n{\n    void F()\n    {\n        G(|);\n    }\n}\n', '            ', '        '],
        ['meson-mode', 'if a|', '    ', null],
        ['meson-mode', 'if a\n    b()|\nendif\n', '    ', ''],
        ['meson-mode', 'if a\n    b()\n    else|\nendif\n', '    ', ''],
        ['meson-mode', 'if a\n    b()\n    endif|', '', null],
        ['meson-mode', 'foreach x : y|', '    ', null],
        ['meson-mode', 'project(|)', '    ', ''],
        ['meson-mode', 'a = [|', '    ', null],
        ['gdscript-mode', 'func f():|', '    ', null],
        ['gdscript-mode', 'func f():\n    return 1|', '', null],
        ['gdscript-mode', 'func f():\n    if a:\n        b()\n        else:|', '        ', null],
        ['gdscript-mode', 'func f():\n    g(|)', '        ', '    '],
        ['gdscript-mode', 'func f():\n    match x:\n        0:|', '            ', null],
      ];
      const blanks = l => l.slice(0, l.length - l.trimStart().length);
      for (const [mode, src, want, after] of CASES) {
        const b = buffer(mode, src.replace('|', ''));
        b.pt = src.indexOf('|');
        S.evalString('(evil-newline-and-indent)');
        const t = b.rope, ls = Ed.bol(t, b.pt), le = Ed.eol(t, b.pt);
        const line = t.slice(ls, le), next = le < t.length ? t.slice(le + 1, Ed.eol(t, le + 1)) : null;
        const got = [blanks(line), after === null ? null : blanks(next ?? '')];
        if (b.pt !== ls + got[0].length) errors.push(`${mode} ${JSON.stringify(src)}: point is not after the blanks`);
        if (got[0] !== want || got[1] !== after) errors.push(`${mode} ${JSON.stringify(src)}: ${JSON.stringify(t.toString())}`);
      }
      errors.length ? errors.join('\n') : 'ok'
    "#;

    /// Ed.syntax.indent over 10,000 lines of Rust (the fixture repeated, its tree parsed first): the whole
    /// re-indent, with no change to make, within a second; and with an unclosed `fn g() { let x = (` typed at
    /// the top (the tree's errors reaching to the end), one line in the middle indented within 200 ms and the
    /// whole re-indent (gg=G in a file with one unclosed bracket) within a second too, so that the cost of an
    /// ERROR stays about linear in its length (each ERROR's brackets queried once a re-indent, not once a line, and
    /// no query over one line inside it for the lines asked for).
    /// The bounds are loose for a loaded build host; a failure names the times.
    #[test]
    fn the_core_reindents_ten_thousand_lines_in_a_second() {
        let code = format!("const FIXTURES = {};\n{}", indent_fixtures(), INDENT_BIG_JS);
        for attempt in 1..=3 {
            let got = with_core(code.clone());
            let ms: Vec<f64> = got.split(' ').map(|m| m.parse().unwrap_or_else(|_| panic!("{got}"))).collect();
            assert_eq!(ms.len(), 3, "{got}");
            if ms[0] < 1000.0 && ms[1] < 200.0 && ms[2] < 1000.0 { break; }
            assert!(attempt < 3, "{got} ms");
        }
    }

    const INDENT_BIG_JS: &str = r#"
      const Ed = globalThis.Ed, one = FIXTURES['rust-mode'];
      const text = one.repeat(Math.ceil(10000 / one.split('\n').length));
      const b = Ed.getBufferCreate('indent-big');
      Ed.replaceText(b, 0, b.rope.length, text);
      Ed.switchMajorMode(b, 'rust-mode');
      Ed.syntax.tree(b, 'rust');
      const ver = b.ver, t0 = Date.now();
      Ed.syntax.indent(b, 0, text.length, false);
      const ms = Date.now() - t0, changed = b.ver !== ver;
      Ed.replaceText(b, 0, 0, 'fn g() {\n    let x = (\n');
      Ed.syntax.tree(b, 'rust');
      const mid = Ed.bol(b.rope, Math.floor(b.rope.length / 2)), t1 = Date.now();
      Ed.syntax.indent(b, mid, mid, true);
      const line = Date.now() - t1, t2 = Date.now();
      Ed.syntax.indent(b, 0, b.rope.length, false);
      const all = Date.now() - t2;
      changed ? `the re-indent changed the text` : `${ms} ${line} ${all}`
    "#;

    /// Nix's indentation (nix/indents/nix.scm) with the real grammar, beside the fixture the test above re-indents:
    /// the content of '' strings is never re-indented (gg=G over text whose other lines lost their blanks gives
    /// alejandra's layout back with every string as it was, interpolations at odd depths too, and so does a
    /// re-indent of each line on its own); RET, o and TAB give the new line alejandra's blanks, complete text and
    /// half-typed; and 10,000 lines of the fixture in a list re-indent within a second, and with an unclosed
    /// `{ a = (` typed at the top one line within 200 ms and the whole within a second.
    #[test]
    fn the_core_indents_nix_as_alejandra() {
        let code = format!(
            "const FIXTURE = {};\n{}",
            js_str(include_str!("../../test/fixtures/syntax-indent/nix.nix")),
            NIX_JS
        );
        assert_eq!(with_core(code), "ok");
    }

    const NIX_JS: &str = r#"
      const Ed = globalThis.Ed, S = globalThis.Scheme;
      const errors = [];
      let n = 0;
      const buffer = text => {
        const b = Ed.getBufferCreate(`nix-${++n}`);
        Ed.replaceText(b, 0, b.rope.length, text);
        Ed.switchMajorMode(b, 'nix-mode');
        Ed.setWindowBuffer(b);
        return b;
      };
      const firstDiff = (a, b) => {
        const x = a.split('\n'), y = b.split('\n');
        const i = x.findIndex((l, k) => l !== y[k]);
        return `line ${i + 1}: ${JSON.stringify(x[i])}, not ${JSON.stringify(y[i])}`;
      };
      /* '' strings whose lines the rules would move if they applied: blanks at no level, an interpolation holding
         an attribute set and another '' string, each at odd depths. BARE is the text with the blanks of the lines
         outside the strings taken away (named here, not found by the rules). */
      const STRINGS = [
        '{',
        "  a = ''",
        '      odd',
        '    ${',
        '          {b = 1;}.b',
        '    }',
        '     x',
        "  '';",
        "  b = ps: ''",
        '  low',
        "        ${lib.concatMapStrings (p: ''",
        '    deep ${p}',
        "  '') ps}",
        '   end',
        "  '';",
        '}',
        '',
      ].join('\n');
      const OUTSIDE = new Set([0, 1, 8, 15]);
      const bare = STRINGS.split('\n').map((l, i) => OUTSIDE.has(i) ? l.trimStart() : l).join('\n');
      const s = buffer(bare);
      Ed.syntax.indent(s, 0, bare.length, false);
      if (s.rope.toString() !== STRINGS) errors.push(`gg=G around '' strings: ${firstDiff(s.rope.toString(), STRINGS)}`);
      const each = buffer(STRINGS);
      for (let ls = 0; ls < each.rope.length; ls = Ed.eol(each.rope, ls) + 1) Ed.syntax.indent(each, ls, ls, false);
      if (each.rope.toString() !== STRINGS) errors.push(`= on each line around '' strings: ${firstDiff(each.rope.toString(), STRINGS)}`);
      /* [text with | for point, the text after the keys with | for point] */
      const RET = [
        ['{|}', '{\n  |\n}'],
        ['{\n  a = {|', '{\n  a = {\n    |'],
        ['{\n  a = 1;|\n}', '{\n  a = 1;\n  |\n}'],
        ['{\n  a = {\n    b = 1;|\n}', '{\n  a = {\n    b = 1;\n    |\n}'],
        ['{\n  imports = [\n    ./a.nix\n  ];|\n}', '{\n  imports = [\n    ./a.nix\n  ];\n  |\n}'],
        ['{\n  a = [|]', '{\n  a = [\n    |\n  ]'],
        ['{\n  a = [\n    1|\n  ];\n}', '{\n  a = [\n    1\n    |\n  ];\n}'],
        ['{\n  a =|\n}', '{\n  a =\n    |\n}'],
        ['{\n  a = x:|\n}', '{\n  a = x:\n    |\n}'],
        ['{\n  a = f (x: {|});\n}', '{\n  a = f (x: {\n    |\n  });\n}'],
        ['{\n  a = with pkgs; [|]\n}', '{\n  a = with pkgs; [\n    |\n  ]\n}'],
        ['{\n  a =\n    if b\n    then c|\n}', '{\n  a =\n    if b\n    then c\n    |\n}'],
        ["{\n  a = ''\n    foo|\n  '';\n}", "{\n  a = ''\n    foo\n    |\n  '';\n}"],
        ['{\n  # c|\n  a = 1;\n}', '{\n  # c\n  |\n  a = 1;\n}'],
        ['{pkgs, ...}:|', '{pkgs, ...}:\n|'],
        ['{pkgs, ...}: {|}', '{pkgs, ...}: {\n  |\n}'],
        ['let|', 'let\n  |'],
        ['let\n  a = 1;|', 'let\n  a = 1;\n  |'],
        ['let\n  a = 1;\nin|', 'let\n  a = 1;\nin\n  |'],
        ['let\n  a = 1;\nin {|}', 'let\n  a = 1;\nin {\n  |\n}'],
        ['{\n  a = let\n    b = 1;\n  in|\n}', '{\n  a = let\n    b = 1;\n  in\n    |\n}'],
      ];
      const run = (src, form) => {
        const c = buffer(src.replace('|', ''));
        c.pt = src.indexOf('|');
        S.evalString(form);
        return c.rope.slice(0, c.pt) + '|' + c.rope.slice(c.pt, c.rope.length);
      };
      for (const [src, want] of RET) {
        const got = run(src, '(evil-newline-and-indent)');
        if (got !== want) errors.push(`RET in ${JSON.stringify(src)}: ${JSON.stringify(got)}`);
      }
      for (const [src, want] of [
        ['{\n  a = 1;|\n  b = 2;\n}', '{\n  a = 1;\n  |\n  b = 2;\n}'],
        ['{\n  a = {|\n    b = 1;\n  };\n}', '{\n  a = {\n    |\n    b = 1;\n  };\n}'],
      ]) {
        const got = run(src, '(evil-open-below 1)');
        if (got !== want) errors.push(`o in ${JSON.stringify(src)}: ${JSON.stringify(got)}`);
      }
      for (const [src, want] of [
        ['{\na = 1;|\n}', '{\n  a = 1;|\n}'],
        ['{\n  a = [\n1|\n  ];\n}', '{\n  a = [\n    1|\n  ];\n}'],
      ]) {
        const got = run(src, '(indent-for-tab-command)');
        if (got !== want) errors.push(`TAB in ${JSON.stringify(src)}: ${JSON.stringify(got)}`);
      }
      /* 10,000 lines: the fixture's expression, many times, each the value of an attribute (laid out by a first
         re-indent). */
      const body = FIXTURE.slice(FIXTURE.indexOf('\n') + 1).trimEnd(), count = Math.ceil(10000 / body.split('\n').length);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const big = buffer('{\n' + Array.from({ length: count }, (_, i) => `a${i} = ${body};\n`).join('') + '}\n');
        Ed.syntax.indent(big, 0, big.rope.length, false);
        const ver = big.ver, t0 = Date.now();
        Ed.syntax.indent(big, 0, big.rope.length, false);
        const ms = Date.now() - t0, changed = big.ver !== ver;
        Ed.replaceText(big, 0, 0, '{\n  a = (\n');
        Ed.syntax.tree(big, 'nix');
        const mid = Ed.bol(big.rope, Math.floor(big.rope.length / 2)), t1 = Date.now();
        Ed.syntax.indent(big, mid, mid, true);
        const line = Date.now() - t1, t2 = Date.now();
        Ed.syntax.indent(big, 0, big.rope.length, false);
        const all = Date.now() - t2;
        if (changed) errors.push('re-indenting 10,000 laid-out lines changed them');
        if (big.rope.toString().split('\n').length < 10000) errors.push('fewer than 10,000 lines');
        if (ms < 1000 && line < 200 && all < 1000) break;
        if (attempt === 3) errors.push(`10,000 lines: ${ms} ms, one line with an unclosed { ${line} ms, all ${all} ms`);
      }
      errors.length ? errors.join('\n') : 'ok'
    "#;

    /// Python's indentation (nix/indents/python.scm and the offside rules of src/syntax.ts) with the real grammar:
    /// the black-formatted fixture re-indents to itself with no edit; with the blanks of the lines inside brackets
    /// taken away it comes back (a statement's blanks are what the tree is parsed from, so they are not taken
    /// away); statement lines at a level Python does not take there go to the likeliest; RET after a `:`, inside
    /// brackets, after return and pass and on a typed else, except or case, and `o`, give the new line (and the
    /// line left) black's blanks; TAB after TAB goes a level down and back to the top; and 10,000 lines of the
    /// fixture re-indent within a second.
    #[test]
    fn the_core_indents_python_as_black() {
        let code = format!(
            "const FIXTURE = {};\n{}",
            js_str(include_str!("../../test/fixtures/syntax-indent/python.py")),
            PYTHON_JS
        );
        assert_eq!(with_core(code), "ok");
    }

    const PYTHON_JS: &str = r#"
      const Ed = globalThis.Ed, S = globalThis.Scheme;
      const errors = [];
      let n = 0;
      const buffer = text => {
        const b = Ed.getBufferCreate(`python-${++n}`);
        Ed.replaceText(b, 0, b.rope.length, text);
        Ed.switchMajorMode(b, 'python-mode');
        Ed.setWindowBuffer(b);
        return b;
      };
      const firstDiff = (a, b) => {
        const x = a.split('\n'), y = b.split('\n');
        const i = x.findIndex((l, k) => l !== y[k]);
        return `line ${i + 1}: ${JSON.stringify(x[i])}, not ${JSON.stringify(y[i])}`;
      };
      const b = buffer(FIXTURE), ver = b.ver;
      b.modified = false;
      if (Ed.syntax.indent(b, 0, FIXTURE.length, false) === null) errors.push('no indent rules');
      if (b.ver !== ver || b.modified || b.rope.toString() !== FIXTURE)
        errors.push(`re-indenting black's text changed it: ${firstDiff(b.rope.toString(), FIXTURE)}`);
      /* The lines that begin inside a bracket, outside strings: a count of open brackets at each line's start. */
      const inside = [];
      for (let i = 0, depth = 0, q = null; i < FIXTURE.length; i++) {
        if (i === 0 || FIXTURE[i - 1] === '\n') inside.push(depth > 0 && q === null);
        const c = FIXTURE[i];
        if (q !== null) { if (FIXTURE.startsWith(q, i)) { i += q.length - 1; q = null; } else if (c === '\\') i++; continue; }
        if (c === '#') { while (i + 1 < FIXTURE.length && FIXTURE[i + 1] !== '\n') i++; continue; }
        if (c === '"' || c === "'") { q = FIXTURE.startsWith(c.repeat(3), i) ? c.repeat(3) : c; i += q.length - 1; continue; }
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
      }
      const bare = FIXTURE.split('\n').map((l, i) => inside[i] ? l.trimStart() : l).join('\n');
      if (bare === FIXTURE) errors.push('nothing taken away');
      const r = buffer(bare);
      Ed.syntax.indent(r, 0, bare.length, false);
      if (r.rope.toString() !== FIXTURE) errors.push(`re-indenting the bracket lines as a region: ${firstDiff(r.rope.toString(), FIXTURE)}`);
      const l = buffer(bare);
      for (let ls = 0; ls < l.rope.length; ls = Ed.eol(l.rope, ls) + 1) Ed.syntax.indent(l, ls, ls, false);
      if (l.rope.toString() !== FIXTURE) errors.push(`re-indenting the bracket lines line by line: ${firstDiff(l.rope.toString(), FIXTURE)}`);
      /* [text, the text re-indented]: a statement's blanks that Python does not take there go to the likeliest. */
      const FIX = [
        ['def f():\nx = 1\n', 'def f():\n    x = 1\n'],
        ['def f():\n    x = 1\n      y = 2\n', 'def f():\n    x = 1\n    y = 2\n'],
        ['if a:\n    b\n  c\n', 'if a:\n    b\n    c\n'],
        ['if a:\n    b\n    else:\n        c\n', 'if a:\n    b\nelse:\n    c\n'],
        ['def f():\n    return 1\n        x = 2\n', 'def f():\n    return 1\nx = 2\n'],
        ['x = 1 + \\\n2\n', 'x = 1 + \\\n    2\n'],
        ['x = 1 + \\\n        2\n', 'x = 1 + \\\n        2\n'],
        ['from x import a, \\\n        b\n', 'from x import a, \\\n        b\n'],
        ['from x import a, \\\nb\n', 'from x import a, \\\n    b\n'],
        ['with a as b, \\\n     c as d:\n    pass\n', 'with a as b, \\\n     c as d:\n    pass\n'],
        ['with a as b, \\\nc as d:\npass\n', 'with a as b, \\\n    c as d:\n    pass\n'],
        ['from __future__ import (\nannotations,\n)\n', 'from __future__ import (\n    annotations,\n)\n'],
        ['if a:\n  if b:\n    c\n  d\ne\n', 'if a:\n  if b:\n    c\n  d\ne\n'],
        ['if a:\n\tb\n\tif c:\n\t\td\n\te\n', 'if a:\n\tb\n\tif c:\n\t\td\n\te\n'],
      ];
      for (const [text, want] of FIX) {
        const f = buffer(text);
        Ed.syntax.indent(f, 0, text.length, false);
        if (f.rope.toString() !== want) errors.push(`${JSON.stringify(text)}: ${JSON.stringify(f.rope.toString())}`);
      }
      /* [text with | for point, the text after RET with | for point] */
      const CASES = [
        ['def f():|', 'def f():\n    |'],
        ['class A:\n    def f(self):|', 'class A:\n    def f(self):\n        |'],
        ['def f():\n    x = 1|', 'def f():\n    x = 1\n    |'],
        ['def f():\n    return 1|', 'def f():\n    return 1\n|'],
        ['def f():\n    if a:\n        return 1|', 'def f():\n    if a:\n        return 1\n    |'],
        ['for x in y:\n    pass|', 'for x in y:\n    pass\n|'],
        ['while a:\n    if b:\n        break|', 'while a:\n    if b:\n        break\n    |'],
        ['def f():\n    raise E(\n        "x"\n    )|', 'def f():\n    raise E(\n        "x"\n    )\n|'],
        ['x = foo(|)', 'x = foo(\n    |\n)'],
        ['x = [|]', 'x = [\n    |\n]'],
        ['def f():\n    x = foo(a,|', 'def f():\n    x = foo(a,\n        |'],
        ['x = foo(a,|b)', 'x = foo(a,\n        |b)'],
        ['items = [\n    1,|\n]\n', 'items = [\n    1,\n    |\n]\n'],
        ['def f(\n    a,\n):|', 'def f(\n    a,\n):\n    |'],
        ['if a:\n    b\n    else:|', 'if a:\n    b\nelse:\n    |'],
        ['try:\n    a()\n    except E:|', 'try:\n    a()\nexcept E:\n    |'],
        ['if a:\n    if b:\n        c\n        else:|', 'if a:\n    if b:\n        c\n    else:\n        |'],
        ['match x:\n    case 1:\n        a\n        case 2:|', 'match x:\n    case 1:\n        a\n    case 2:\n        |'],
        ['x = 1 + \\|', 'x = 1 + \\\n    |'],
        ['def f():\n    """Doc|"""', 'def f():\n    """Doc\n    |"""'],
        ['def f():\n    x = 1|  # c', 'def f():\n    x = 1\n    |# c'],
      ];
      const run = (src, form) => {
        const c = buffer(src.replace('|', ''));
        c.pt = src.indexOf('|');
        S.evalString(form);
        return c.rope.slice(0, c.pt) + '|' + c.rope.slice(c.pt, c.rope.length);
      };
      for (const [src, want] of CASES) {
        const got = run(src, '(evil-newline-and-indent)');
        if (got !== want) errors.push(`RET in ${JSON.stringify(src)}: ${JSON.stringify(got)}`);
      }
      for (const [src, want] of [
        ['def f():\n    return 1|', 'def f():\n    return 1\n|'],
        ['def f():\n    if a:|\n        b', 'def f():\n    if a:\n        |\n        b'],
      ]) {
        const got = run(src, '(evil-open-below 1)');
        if (got !== want) errors.push(`o in ${JSON.stringify(src)}: ${JSON.stringify(got)}`);
      }
      /* TAB, then TAB again: the likeliest level, then each level down, then the top again. */
      const tabs = (src, count) => {
        const c = buffer(src.replace('|', ''));
        c.pt = src.indexOf('|');
        const out = [];
        for (let i = 0; i < count; i++) {
          S.evalString('(indent-for-tab-command)');
          S.evalString("(set! last-command 'indent-for-tab-command)");
          const ls = Ed.bol(c.rope, c.pt), line = c.rope.slice(ls, Ed.eol(c.rope, ls));
          out.push(line.slice(0, line.length - line.trimStart().length));
        }
        S.evalString("(set! last-command #f)");
        return JSON.stringify(out);
      };
      const TABS = [
        ['def f():\n    if a:\n        b()\n|', 4, ['        ', '    ', '', '        ']],
        ['def f():\n    if a:\n        return\n|', 4, ['    ', '', '        ', '    ']],
        ['if a:\n    if b:\n        c\n        else:|', 3, ['    ', '', '    ']],
        ['def f():\n    x = 1\n    |y = 2', 3, ['    ', '', '    ']],
        ['x = foo(\n|', 2, ['    ', '    ']],
      ];
      for (const [src, count, want] of TABS) {
        const got = tabs(src, count);
        if (got !== JSON.stringify(want)) errors.push(`TAB ${count} times in ${JSON.stringify(src)}: ${got}`);
      }
      /* 10,000 lines: the whole re-indent with nothing to change. */
      const big = FIXTURE.repeat(Math.ceil(10000 / FIXTURE.split('\n').length)), g = buffer(big);
      Ed.syntax.tree(g, 'python');
      const gv = g.ver, t0 = Date.now();
      Ed.syntax.indent(g, 0, big.length, false);
      const ms = Date.now() - t0;
      if (g.ver !== gv) errors.push('the 10,000 lines changed');
      if (ms > 1000) errors.push(`the 10,000 lines took ${ms} ms`);
      errors.length ? errors.join('\n') : 'ok'
    "#;

    /// expreg-expand (SPC v, scm/evil.scm) with the real grammars: from a point, the selections it steps through
    /// are the named nodes around it, then the buffer, each larger than the one before; expreg-contract (SPC V)
    /// gives them back in turn.
    #[test]
    fn expreg_grows_by_the_trees_nodes() {
        assert_eq!(with_core(EXPREG_JS.into()), "ok");
    }

    const EXPREG_JS: &str = r#"
      const Ed = globalThis.Ed, S = globalThis.Scheme, EvilCore = globalThis.EvilCore;
      /* [mode, text, the text point starts on, the selections, as texts] */
      const CASES = [
        ['nix-mode', '{ a = [ 1 2 ]; }\n', '1', ['1', '[ 1 2 ]', 'a = [ 1 2 ];', '{ a = [ 1 2 ]; }', '{ a = [ 1 2 ]; }\n']],
        ['python-mode', 'x = foo(\n  a, "b c")\ny = 2\n', 'b', ['b', 'b c', '"b c"', '(\n  a, "b c")', 'foo(\n  a, "b c")', 'x = foo(\n  a, "b c")', 'x = foo(\n  a, "b c")\ny = 2\n']],
        ['rust-mode', 'fn f() {\n    let x = g(1, 2);\n}\n', '2', ['2', '(1, 2)', 'g(1, 2)', 'let x = g(1, 2);', '{\n    let x = g(1, 2);\n}', 'fn f() {\n    let x = g(1, 2);\n}', 'fn f() {\n    let x = g(1, 2);\n}\n']],
        /* From a closing bracket: the bracket's node, not the word of punctuation ("];", "]);") cutting across nodes. */
        ['nix-mode', '{ a = [ 1 2 ]; }\n', ']', ['[ 1 2 ]', 'a = [ 1 2 ];', '{ a = [ 1 2 ]; }', '{ a = [ 1 2 ]; }\n']],
        ['rust-mode', 'fn f() {\n    g(a[i]);\n}\n', ']', ['a[i]', '(a[i])', 'g(a[i])', 'g(a[i]);', '{\n    g(a[i]);\n}', 'fn f() {\n    g(a[i]);\n}', 'fn f() {\n    g(a[i]);\n}\n']],
      ];
      const sel = b => b.rope.slice(Math.min(b.mark, b.pt), Math.max(b.mark, b.pt) + 1);
      const errors = [];
      let n = 0;
      for (const [mode, text, from, want] of CASES) {
        const b = Ed.getBufferCreate(`expreg-${++n}`);
        Ed.replaceText(b, 0, b.rope.length, text);
        Ed.switchMajorMode(b, mode);
        Ed.setWindowBuffer(b);
        b.pt = text.indexOf(from);
        const got = [];
        for (let i = 0; i < want.length + 2; i++) {
          try { S.evalString('(expreg-expand)'); } catch (e) { const m = S.errorMessage(e); if (!/Nothing larger/.test(m)) got.push(m); break; }
          const s = sel(b);
          if (got.length && s === got[got.length - 1]) break;
          got.push(s);
        }
        if (JSON.stringify(got) !== JSON.stringify(want)) { errors.push(`${mode}: the steps are ${JSON.stringify(got)}`); continue; }
        const back = [];
        for (let i = 1; i < want.length; i++) { S.evalString('(expreg-contract)'); back.push(sel(b)); }
        if (JSON.stringify(back) !== JSON.stringify(want.slice(0, -1).reverse())) errors.push(`${mode}: contracting gives ${JSON.stringify(back)}`);
        S.evalString('(expreg-contract)');
        if (EvilCore.stateOf(b) !== 'normal') errors.push(`${mode}: contracting past the first step leaves ${EvilCore.stateOf(b)} state`);
      }
      errors.length ? errors.join('\n') : 'ok'
    "#;
}

#[cfg(test)]
mod visit_cancellation_tests {
    use super::*;

    #[test]
    fn cancelled_visit_releases_the_queue_but_not_the_worker_slot() {
        // Receiving the work without publishing completion represents a worker stuck in an OS call.
        let mut visits = FileLane::new("test-file-read");
        let lanes = visits.workers.each_mut().map(|slot| {
            let (requests, work) = mpsc::channel();
            *slot = Some(FileWorker { requests, active: None });
            work
        });
        let (reply, _) = FileReplies::channel();
        for id in 1..=FILE_LANE_WORKERS as u32 + 1 {
            visits.queued.push_back(FileRequest {
                id,
                work: FileWork::Visit(PathBuf::new(), None, MAX_FILE_BYTES, None),
                cancelled: Arc::new(AtomicBool::new(false)),
            });
        }
        visits.dispatch(&reply);
        assert_eq!(visits.queued.len(), FILE_LANE_WORKERS);
        for (i, lane) in lanes.iter().enumerate() {
            let FileMessage::Queued(active) = lane.try_recv().unwrap() else { panic!("expected visit") };
            assert_eq!(active.id, i as u32 + 1);
            visits.dispatch(&reply);
            assert_eq!(visits.queued.len(), FILE_LANE_WORKERS - i);
            active.cancelled.store(true, Ordering::Relaxed);
            visits.dispatch(&reply);
        }
        assert_eq!(visits.queued.len(), 1, "no fourth thread can be created");
        visits.completed(1);
        visits.dispatch(&reply);
        let FileMessage::Queued(active) = lanes[0].try_recv().unwrap() else { panic!("expected queued visit") };
        assert_eq!(active.id, FILE_LANE_WORKERS as u32 + 1);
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
