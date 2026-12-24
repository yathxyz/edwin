//! Writes of Edwin's own state (the settings and local history) on one thread, in the order they were asked for,
//! so that a slow disk never holds up a key. A callback brings the outcome; quitting waits for that same callback.
use super::{arg_os, io_msg, lock_state_file, open_file_for_read, os_string, read_regular_bytes, save_io::Chunk, sys, throw, MAX_FILE_BYTES};
use std::{cell::RefCell, ffi::OsString, io::ErrorKind, path::{Path, PathBuf}, sync::mpsc, time::{Duration, Instant}};

const MAX_HISTORY_FILES: usize = 64;
const MAX_HISTORY_BYTES: u64 = 64 * 1024 * 1024;
/// How long a write waits for another Edwin to finish its own. Quitting waits for this thread, so never for ever.
const LOCK_WAIT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 5 });

enum Work {
    History { root: PathBuf, path: PathBuf, expected: Option<String>, prefix: Chunk, tail: Vec<u8> },
    Settings { path: PathBuf, expected: Option<String>, text: Vec<u8> },
}

/// What the callback gets: an error, the file's stamp, and what belongs to the kind of write.
struct Reply { error: Option<String>, stamp: Option<String>, data: Data }

enum Data {
    /// The history prefix, given back to its owner.
    Prefix(Chunk),
    /// The settings were written.
    Written,
    /// Another Edwin wrote the settings first. This is its text (none: the file is gone); nothing was written.
    Newer(Option<String>),
}

impl Work {
    fn run(self) -> Reply {
        match self {
            Self::History { root, path, expected, prefix, tail } => {
                let (stamp, error) = match write_history(&root, &path, expected.as_deref(), prefix.as_ref(), &tail) {
                    Ok(None) => (None, None),
                    // The record is on disk even when the old ones could not be cleared.
                    Ok(Some((stamp, pruned))) => (Some(stamp), pruned.err()),
                    Err(error) => (None, Some(error)),
                };
                Reply { error, stamp, data: Data::Prefix(prefix) }
            }
            Self::Settings { path, expected, text } => match write_settings(&path, expected.as_deref(), &text) {
                Ok((stamp, data)) => Reply { error: None, stamp, data },
                Err(error) => Reply { error: Some(error), stamp: None, data: Data::Written },
            },
        }
    }
}

type Pruned = Result<(), String>;

/// None when another Edwin holds the lock all the time.
fn wait_for_lock(path: &Path) -> std::io::Result<Option<std::fs::File>> {
    let end = Instant::now() + LOCK_WAIT;
    loop {
        let lock = lock_state_file(path, true)?;
        if lock.is_some() || Instant::now() >= end { return Ok(lock) }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// None when another Edwin keeps the lease.
fn write_history(root: &Path, path: &Path, expected: Option<&str>, prefix: &[u8], tail: &[u8]) -> Result<Option<(String, Pruned)>, String> {
    let at = |p: &Path, e| io_msg(p.as_os_str(), &e);
    sys::mkdirs(root, 0o700).map_err(|e| at(root, e))?;
    if !std::fs::symlink_metadata(root).map_err(|e| at(root, e))?.is_dir() {
        return Err("local history directory is not a local directory".into());
    }
    let lock = root.join("write.lock");
    let Some(_lease) = wait_for_lock(&lock).map_err(|e| at(&lock, e))? else { return Ok(None) };
    match std::fs::symlink_metadata(path) {
        Ok(_) if sys::file_stamp(path).as_deref() != expected => return Err("local history was advanced by another editor".into()),
        Ok(m) if !m.is_file() => return Err("local history record must be a regular file".into()),
        Err(e) if e.kind() != ErrorKind::NotFound => return Err(at(path, e)),
        _ => {}
    }
    sys::write_history_record(path, prefix, tail).map_err(|e| at(path, e))?;
    let stamp = sys::file_stamp(path).ok_or("cannot read local history record")?;
    Ok(Some((stamp, prune_history(root).map_err(|e| at(root, e)))))
}

fn prune_history(root: &Path) -> std::io::Result<()> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(hash) = name.to_str().and_then(|n| n.strip_suffix(".json")) else { continue };
        if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) { continue }
        let meta = entry.metadata()?;
        if meta.is_file() { files.push((meta.modified()?, entry.path(), meta.len())); }
    }
    files.sort();
    let (mut size, mut count) = (files.iter().map(|f| f.2).sum::<u64>(), files.len());
    for (_, path, len) in files {
        if size <= MAX_HISTORY_BYTES && count <= MAX_HISTORY_FILES { break }
        std::fs::remove_file(path)?;
        size -= len;
        count -= 1;
    }
    Ok(())
}

fn write_settings(path: &Path, expected: Option<&str>, text: &[u8]) -> Result<(Option<String>, Data), String> {
    let at = |p: &Path, e| io_msg(p.as_os_str(), &e);
    if let Some(dir) = path.parent() { sys::mkdirs(dir, 0o700).map_err(|e| at(dir, e))?; }
    // Lock a sidecar, not the file: an atomic replacement changes the file's inode.
    let mut lock = OsString::from(path);
    lock.push(".lock");
    let lock = PathBuf::from(lock);
    let Some(_lock) = wait_for_lock(&lock).map_err(|e| at(&lock, e))? else {
        return Err(format!("another Edwin keeps {} locked", lock.display()));
    };
    let stamp = sys::file_stamp(path);
    if stamp.as_deref() != expected {
        return match open_file_for_read(path).and_then(|file| read_regular_bytes(&file, MAX_FILE_BYTES)) {
            // A lossy reading would go back over the file.
            Ok(bytes) => match String::from_utf8(bytes) {
                Ok(text) => Ok((stamp, Data::Newer(Some(text)))),
                Err(_) => Err(format!("repair or remove {}, which cannot be read: not UTF-8 text", path.display())),
            },
            Err(e) if e.kind() == ErrorKind::NotFound => Ok((None, Data::Newer(None))),
            Err(e) => Err(at(path, e)),
        };
    }
    sys::write_file(path, text).map_err(|e| at(path, e))?;
    Ok((sys::file_stamp(path), Data::Written))
}

struct Pending { id: u32, receive: v8::Global<v8::Function>, reply: mpsc::Receiver<Reply> }

#[derive(Default)]
struct Writer { requests: Option<mpsc::Sender<(Work, mpsc::Sender<Reply>)>>, pending: Vec<Pending>, seq: u32, can_wake: bool }

thread_local! { static WRITER: RefCell<Writer> = RefCell::default(); }

impl Writer {
    fn start(&mut self, work: Work, receive: v8::Global<v8::Function>) -> std::io::Result<u32> {
        if self.requests.is_none() {
            let (requests, jobs) = mpsc::channel::<(Work, mpsc::Sender<Reply>)>();
            let wake = sys::file_reply_waker();
            self.can_wake = wake.is_some();
            std::thread::Builder::new().name("edwin-state".into()).spawn(move || {
                while let Ok((work, done)) = jobs.recv() {
                    let _ = done.send(work.run());
                    if let Some(wake) = &wake { wake.notify(); }
                }
            })?;
            self.requests = Some(requests);
        }
        let (done, reply) = mpsc::channel();
        if self.requests.as_ref().unwrap().send((work, done)).is_err() {
            self.requests = None;
            return Err(std::io::Error::other("state writer stopped"));
        }
        self.seq = self.seq.wrapping_add(1);
        self.pending.push(Pending { id: self.seq, receive, reply });
        Ok(self.seq)
    }

    fn take_finished(&mut self) -> Option<(v8::Global<v8::Function>, Option<Reply>)> {
        self.pending.iter().enumerate().find_map(|(i, p)| match p.reply.try_recv() {
            Ok(reply) => Some((i, Some(reply))),
            Err(mpsc::TryRecvError::Disconnected) => Some((i, None)),
            Err(mpsc::TryRecvError::Empty) => None,
        }).map(|(i, reply)| (self.pending.remove(i).receive, reply))
    }
}

pub(super) fn busy() -> bool { WRITER.with_borrow(|w| !w.pending.is_empty()) }

/// Without a wake socket the editor has to look for replies.
pub(super) fn needs_polling() -> bool { WRITER.with_borrow(|w| !w.pending.is_empty() && !w.can_wake) }

/// Drop the callbacks before their isolate. The thread ends when its last write has.
pub(super) fn clear() { WRITER.take(); }

fn deliver(scope: &mut v8::HandleScope, receive: v8::Global<v8::Function>, reply: Option<Reply>) {
    let scope = &mut v8::HandleScope::new(scope);
    let Reply { error, stamp, data } = reply.unwrap_or_else(||
        Reply { error: Some("state writer stopped".into()), stamp: None, data: Data::Written });
    let null = v8::null(scope).into();
    let mut args: [v8::Local<v8::Value>; 3] = [null, null, v8::undefined(scope).into()];
    for (arg, text) in args.iter_mut().zip([error, stamp]) {
        if let Some(text) = text { *arg = v8::String::new(scope, &text).unwrap().into(); }
    }
    match data {
        Data::Written => {}
        Data::Prefix(prefix) => args[2] = prefix.into_js(scope).into(),
        Data::Newer(None) => args[2] = null,
        Data::Newer(Some(text)) => match v8::String::new(scope, &text) {
            Some(text) => args[2] = text.into(),
            None => args[0] = v8::String::new(scope, "file too long for V8").unwrap().into(),
        },
    }
    let receive = v8::Local::new(scope, receive);
    let this = v8::undefined(scope).into();
    receive.call(scope, this, &args);
}

pub(super) fn pump(scope: &mut v8::HandleScope) {
    while let Some((receive, reply)) = WRITER.with_borrow_mut(Writer::take_finished) {
        let tc = &mut v8::TryCatch::new(scope);
        deliver(tc, receive, reply);
        tc.perform_microtask_checkpoint();
    }
}

fn start(scope: &mut v8::HandleScope, receive: v8::Local<v8::Function>, mut rv: v8::ReturnValue, work: Work) {
    let receive = v8::Global::new(scope, receive);
    match WRITER.with_borrow_mut(|w| w.start(work, receive)) {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Err(e) => throw(scope, &super::sys_msg(&e)),
    }
}

fn optional_text(scope: &mut v8::HandleScope, value: v8::Local<v8::Value>) -> Option<String> {
    (!value.is_null()).then(|| value.to_rust_string_lossy(scope))
}

pub(super) fn write_history_record(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(root) = arg_os(scope, &args, 0) else { return };
    let Some(path) = arg_os(scope, &args, 1) else { return };
    let expected = optional_text(scope, args.get(2));
    let Some(tail) = args.get(4).to_string(scope) else { return };
    let tail = os_string::js_utf8(scope, tail, true);
    let Ok(receive) = args.get(5).try_cast::<v8::Function>() else { return throw(scope, "a state write needs a callback") };
    let Some(prefix) = Chunk::take(scope, args.get(3)) else { return };
    start(scope, receive, rv, Work::History { root: root.into(), path: path.into(), expected, prefix, tail });
}

pub(super) fn write_settings_file(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let expected = optional_text(scope, args.get(1));
    let Some(text) = args.get(2).to_string(scope) else { return };
    let text = os_string::js_utf8(scope, text, true);
    let Ok(receive) = args.get(3).try_cast::<v8::Function>() else { return throw(scope, "a state write needs a callback") };
    start(scope, receive, rv, Work::Settings { path: path.into(), expected, text });
}

/// Whether a write has yet to bring its outcome.
pub(super) fn state_writing(_scope: &mut v8::HandleScope, _args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    rv.set_bool(busy());
}

/// Block until the write ID is over and call its callback before returning.
pub(super) fn wait_state_write(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    let id = args.get(0).uint32_value(scope).unwrap_or(0);
    let Some(pending) = WRITER.with_borrow_mut(|w| {
        let at = w.pending.iter().position(|p| p.id == id)?;
        Some(w.pending.remove(at))
    }) else { return };
    let reply = pending.reply.recv().ok();
    deliver(scope, pending.receive, reply);
}

#[cfg(test)]
mod tests {
    use super::super::save_io::tests::{directory, exercise};
    use std::fs;

    #[test]
    fn history_moves_its_prefix_and_refuses_a_record_it_does_not_know() {
        let dir = directory("history");
        let result = exercise(&dir, r#"
            const root = dir + '/history', journal = root + '/' + 'a'.repeat(64) + '.json';
            const write = (stamp, prefix, tail, wait) => {
                let reply;
                const id = __n.writeHistoryRecord(root, journal, stamp, prefix, tail, (...args) => { reply = args; });
                assert(!reply, 'a reply before the write was waited for');
                __n.waitStateWrite(id);
                return reply;
            };
            const original = Uint8Array.of(9, 195, 169, 7).subarray(1, 3);
            let [error, stamp, prefix] = write(null, original, 'previous');
            assert(error === null && stamp === __n.fileStamp(journal), String(error));
            assert(original.byteLength === 0 && prefix.byteOffset === 1 && prefix.byteLength === 2, 'lost transferred prefix bounds');
            const known = stamp;
            [error, stamp, prefix] = write(stamp, prefix, '😀\n');
            assert(error === null && __n.readFileBytes(journal).join() === '195,169,240,159,152,128,10', 'wrong prefix or tail');
            [error, stamp, prefix] = write(known, prefix, 'older');
            assert(error === 'local history was advanced by another editor' && stamp === null && prefix.byteLength === 2, String(error));
            const lease = __n.tryStateLock(root + '/write.lock', true);
            [error, stamp, prefix] = write(null, prefix, 'no lease');
            __n.releaseStateLock(lease);
            assert(error === null && stamp === null, 'wrote without the lease');
            assert(__n.readFileBytes(journal).length === 7, 'a refused write changed the record');
        "#, |_| {});
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
    }

    /// Another Edwin's lock, held for MS on a thread of its own.
    fn held(lock: std::path::PathBuf, ms: u64) -> std::thread::JoinHandle<()> {
        fs::create_dir_all(lock.parent().unwrap()).unwrap();
        let file = fs::File::create(lock).unwrap();
        file.lock().unwrap();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(ms));
            drop(file);
        })
    }

    #[test]
    fn a_write_waits_for_another_editors_lock_but_not_for_ever() {
        let dir = directory("locks");
        let locks = [("history/write.lock", 300), ("state/storage.json.lock", 600)]
            .map(|(name, ms)| held(dir.join(name), ms));
        let result = exercise(&dir, r#"
            const file = dir + '/state/storage.json', root = dir + '/history', journal = root + '/' + 'a'.repeat(64) + '.json';
            const wait = start => { let reply; __n.waitStateWrite(start((...args) => { reply = args; })); return reply; };
            const [failed, stamp] = wait(reply => __n.writeHistoryRecord(root, journal, null, Uint8Array.of(97), 'b', reply));
            assert(failed === null && stamp !== null && stamp === __n.fileStamp(journal), 'the record was given up');
            const [error, first] = wait(reply => __n.writeSettingsFile(file, null, 'one', reply));
            assert(error === null && first !== null, String(error));
            const lease = __n.tryStateLock(file + '.lock', true);
            const [kept] = wait(reply => __n.writeSettingsFile(file, first, 'two', reply));
            __n.releaseStateLock(lease);
            assert(kept.endsWith('storage.json.lock locked') && __n.readFile(file) === 'one', String(kept));
        "#, |_| {});
        for lock in locks { lock.join().unwrap(); }
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
    }

    #[test]
    fn settings_come_back_when_another_editor_wrote_first() {
        let dir = directory("settings");
        let result = exercise(&dir, r#"
            const file = dir + '/state/storage.json';
            const write = (stamp, text) => new Promise(ok => __n.writeSettingsFile(file, stamp, text, (...args) => ok(args)));
            const [error, first, none] = await write(null, 'one');
            assert(error === null && none === undefined && first === __n.fileStamp(file), String(error));
            const [, second] = await write(first, 'two');
            const [, now, newer] = await write(first, 'three');
            assert(now === second && newer === 'two' && __n.readFile(file) === 'two', 'wrote over another editor');
            __n.writeFile(file, Uint8Array.of(123, 255, 125));
            const [broken] = await write(second, 'four');
            assert(/cannot be read: not UTF-8/.test(broken) && __n.readFileBytes(file).join() === '123,255,125', String(broken));
            __n.remove(file);
            const [, gone, missing] = await write(second, 'four');
            assert(gone === null && missing === null && __n.pathAbsent(file), 'a missing file is not known');
        "#, |_| {});
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
    }

    #[test]
    fn old_history_records_go_first() {
        let dir = directory("prune");
        let name = |i: usize| dir.join(format!("{i:064x}.json"));
        for i in 0..super::MAX_HISTORY_FILES + 2 {
            fs::File::create(name(i)).unwrap()
                .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1000 - i as u64)).unwrap();
        }
        fs::write(dir.join("other.json"), "").unwrap();
        super::prune_history(&dir).unwrap();
        assert!(name(super::MAX_HISTORY_FILES - 1).exists() && !name(super::MAX_HISTORY_FILES).exists());
        assert!(!name(super::MAX_HISTORY_FILES + 1).exists() && dir.join("other.json").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
