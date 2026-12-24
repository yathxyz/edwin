//! Transfer encoded editor snapshots to the checked file lane. No V8 handle enters the worker.
use super::{arg_os, disk_file_revision, disk_state_value, queue_file, sys, sys_msg, throw, FileWork, MAX_FILE_BYTES};
use sys::EditorExpected as Expected;
use std::{io, path::PathBuf, sync::{Arc, Mutex}};

// A non-shared ArrayBuffer, detached before dispatch. Retaining its backing store keeps the
// bytes live, and detachment prevents any JS view from mutating them while the worker reads.
pub(super) struct Chunk { store: v8::SharedRef<v8::BackingStore>, start: usize, len: usize }
unsafe impl Send for Chunk {}

impl Chunk {
    pub(super) fn take(scope: &mut v8::HandleScope, value: v8::Local<v8::Value>) -> Option<Self> {
        let Ok(view) = value.try_cast::<v8::Uint8Array>() else {
            throw(scope, "file write requires encoded file bytes"); return None;
        };
        let buffer = view.buffer(scope)?;
        let store = buffer.get_backing_store();
        if store.is_shared() || !buffer.is_detachable() || buffer.was_detached() {
            throw(scope, "file write requires transferable file bytes"); return None;
        }
        let (start, len) = (view.byte_offset(), view.byte_length());
        buffer.detach(None)?;
        if !buffer.was_detached() { throw(scope, "could not transfer file bytes"); return None }
        Some(Self { store, start, len })
    }

    /// Return the transferred view only after its worker has relinquished the store.
    pub(super) fn into_js<'s>(self, scope: &mut v8::HandleScope<'s>) -> v8::Local<'s, v8::Uint8Array> {
        let buffer = v8::ArrayBuffer::with_backing_store(scope, &self.store);
        v8::Uint8Array::new(scope, buffer, self.start, self.len).unwrap()
    }
}

impl AsRef<[u8]> for Chunk {
    fn as_ref(&self) -> &[u8] {
        if self.len == 0 { return &[] }
        // SAFETY: this range was the live view just before detachment. Its non-shared store
        // is retained for self's lifetime and no longer accessible from its former isolate.
        unsafe { std::slice::from_raw_parts(self.store.data().unwrap().as_ptr().cast::<u8>().add(self.start), self.len) }
    }
}

// One image shared by this isolate's serialized writes, even when a cancelled read
// occupies its original lane worker. The editor clones the handle, never locks it.
#[derive(Clone, Default)]
pub(super) struct ImageCache(Arc<Mutex<sys::PublishedImage<Chunk>>>);

enum Op {
    State(Option<sys::DiskFileRevision>, bool),
    Write { expected: Expected, chunks: Vec<Chunk>, allow_read_only: bool, cache: ImageCache },
}

pub(super) struct Work { path: PathBuf, excluded: Option<PathBuf>, op: Op }
pub(super) enum Receipt { State(sys::DiskRead<()>), Written(Arc<sys::DiskFileRevision>) }

impl Work {
    pub(super) fn writes(&self) -> bool { matches!(self.op, Op::Write { .. }) }

    pub(super) fn run(self, cancelled: &std::sync::atomic::AtomicBool) -> io::Result<Receipt> {
        match self.op {
            Op::State(baseline, for_export) => sys::editor_disk_state(&self.path, self.excluded.as_deref(), baseline.as_ref(),
                MAX_FILE_BYTES, for_export, || super::check_read_cancelled(cancelled)).map(Receipt::State),
            Op::Write { chunks, expected, allow_read_only, cache } => {
                // Charge backing stores, not views: a tiny subarray can pin a large
                // buffer. Bound bookkeeping for many small/empty buffers as well.
                let retain = chunks.len() <= 4096 && chunks.iter().try_fold(MAX_FILE_BYTES as usize, |left, c| {
                    if c.store.is_resizable_by_user_javascript() { None } else { left.checked_sub(c.store.byte_length()) }
                }).is_some();
                cache.0.lock().unwrap().write(&self.path, chunks, &expected, MAX_FILE_BYTES,
                    allow_read_only, self.excluded.as_deref(), retain).map(Receipt::Written)
            }
        }
    }
}

impl Receipt {
    pub(super) fn to_js<'s>(&self, scope: &mut v8::HandleScope<'s>) -> v8::Local<'s, v8::Object> {
        match self {
            Self::State(state) => disk_state_value(scope, state),
            Self::Written(disk) => disk_file_revision(scope, disk),
        }
    }
}

pub(super) fn error<'s>(scope: &mut v8::HandleScope<'s>, error: &io::Error) -> v8::Local<'s, v8::Value> {
    let published = error.get_ref().is_some_and(|e| e.is::<sys::PublishedError>());
    let incomplete = error.get_ref().is_some_and(|e| e.is::<sys::IncompleteWrite>());
    let message = if published || incomplete { error.to_string() } else { sys_msg(error) };
    let message = v8::String::new(scope, &message).unwrap();
    let exception = v8::Exception::error(scope, message);
    if published || incomplete {
        let object = exception.cast::<v8::Object>();
        let yes = v8::Boolean::new(scope, true);
        let key = v8::String::new(scope, "unknownAfterDispatch").unwrap();
        object.create_data_property(scope, key.into(), yes.into());
        if published {
            let key = v8::String::new(scope, "published").unwrap();
            object.create_data_property(scope, key.into(), yes.into());
        }
    }
    exception
}

fn revision(scope: &mut v8::HandleScope, value: v8::Local<v8::Value>) -> Option<Expected> {
    let Ok(object) = value.try_cast::<v8::Object>() else {
        throw(scope, "expected a writable disk revision"); return None;
    };
    let text = |scope: &mut v8::HandleScope, key| {
        let key = v8::String::new(scope, key)?.into();
        let value = object.get(scope, key)?;
        let Ok(value) = value.try_cast::<v8::String>() else { throw(scope, "invalid disk revision field"); return None };
        Some(value.to_rust_string_lossy(scope))
    };
    let kind = text(scope, "kind")?;
    let parent = text(scope, "parent")?;
    match kind.as_str() {
        "missing" => Some(Expected::Missing(parent)),
        "file" => {
            let links_key = v8::String::new(scope, "links")?.into();
            let Some(links) = object.get(scope, links_key)?.try_cast::<v8::Number>().ok().map(|n| n.value())
                .filter(|&n| n >= 1.0 && n <= 9_007_199_254_740_991.0 && n.fract() == 0.0) else {
                throw(scope, "missing or invalid link count"); return None;
            };
            let read_only_key = v8::String::new(scope, "readOnly")?.into();
            Some(Expected::File(sys::DiskFileRevision { parent, links: links as u64,
                read_only: object.get(scope, read_only_key)?.is_true(), location: text(scope, "location")?,
                identity: text(scope, "identity")?, content: text(scope, "content")?,
                permissions: text(scope, "permissions")?, stamp: text(scope, "stamp")?,
            }))
        }
        _ => { throw(scope, "expected a writable disk revision"); None }
    }
}

fn excluded(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments, index: i32) -> Option<Option<PathBuf>> {
    if args.get(index).is_undefined() { Some(None) } else { Some(Some(arg_os(scope, args, index)?.into())) }
}

pub(super) fn state(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let Some(excluded) = excluded(scope, &args, 2) else { return };
    let baseline = if args.get(3).is_undefined() { None } else {
        match revision(scope, args.get(3)) {
            Some(Expected::File(disk)) => Some(disk),
            Some(Expected::Missing(_)) => None,
            None => return,
        }
    };
    let op = Op::State(baseline, args.get(4).is_true());
    queue_file(scope, args.get(1), rv, FileWork::Save(Work { path: path.into(), excluded, op }));
}

pub(super) fn write(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 0) else { return };
    let Some(expected) = revision(scope, args.get(2)) else { return };
    let allow_read_only = args.get(3).is_true();
    let Some(excluded) = excluded(scope, &args, 5) else { return };
    let data = args.get(1);
    let chunks = if let Ok(list) = data.try_cast::<v8::Array>() {
        let count = list.length();
        let mut chunks = Vec::new();
        for i in 0..count {
            let Some(value) = list.get_index(scope, i) else { return };
            let Some(chunk) = Chunk::take(scope, value) else { return };
            chunks.push(chunk);
        }
        chunks
    } else {
        let Some(chunk) = Chunk::take(scope, data) else { return };
        vec![chunk]
    };
    let cache = super::FILE_IO.with_borrow_mut(|runtime| runtime.get_or_insert_with(super::FileIo::new)
        .save_image.get_or_insert_with(ImageCache::default).clone());
    queue_file(scope, args.get(4), rv, FileWork::Save(Work { path: path.into(), excluded,
        op: Op::Write { expected, chunks, allow_read_only, cache } }));
}

#[cfg(test)]
mod tests {
    use crate::natives;
    use crate::sys;
    use std::{fs, path::{Path, PathBuf}, time::{Duration, Instant}};

    fn directory(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("edwin-async-save-{label}-{:016x}", getrandom::u64().unwrap()));
        fs::create_dir(&path).unwrap();
        path
    }

    /// Crash recovery hides a failed append by writing the whole text again, so ask the system call itself.
    #[test]
    fn private_state_is_appended_to_and_never_created() {
        let dir = directory("append");
        let path = dir.join("record.json");
        assert!(sys::append_private_state(&path, b"none\n").is_err());
        assert!(!path.exists());
        sys::write_private_state(&path, b"text\n").unwrap();
        sys::append_private_state(&path, b"one\n").unwrap();
        sys::append_private_state(&path, b"two\n").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"text\none\ntwo\n");
        fs::remove_dir_all(&dir).unwrap();
    }

    fn exercise(dir: &Path, body: &'static str, setup: impl FnOnce(&Path) + Send + 'static) -> String {
        let dir = dir.to_owned();
        crate::snapshot::on_v8(move || {
            let isolate = &mut v8::Isolate::new(v8::CreateParams::default());
            let scope = &mut v8::HandleScope::new(isolate);
            let context = v8::Context::new(scope, Default::default());
            let scope = &mut v8::ContextScope::new(scope, context);
            let _runtime = natives::FileIoRuntime;
            natives::install(scope, context);
            let global = context.global(scope);
            let name = natives::os_string::to_js(scope, dir.as_os_str()).unwrap();
            natives::set(scope, global, "dir", name.into());
            setup(&dir);
            let helpers = r#"
                let result = 'pending';
                const assert = (ok, why) => { if (!ok) throw Error(why) };
                const call = start => new Promise((ok, fail) => start((value, error) => {
                    if (error === null) return ok(value);
                    fail(value === null && error instanceof Error ? error : Error('bad failure callback'));
                }));
                const state = (path, secret, hint, strict = false) => call(cb => __n.diskStateAsync(path, cb, secret, hint, strict));
                const save = (path, bytes, expected, override = false, secret) =>
                    call(cb => __n.writeCheckedDiskAsync(path, bytes, expected, override, cb, secret));
                const refused = async (work, reason) => {
                    try { await work } catch (e) {
                        assert(!e.unknownAfterDispatch && !e.published && reason.test(e.message), e.message);
                        return;
                    }
                    throw Error('unexpected write or read success');
                };
            "#;
            let script = format!("{helpers}\n(async () => {{ {body} }})().then(() => result = 'ok', e => result = String(e));");
            let script = v8::String::new(scope, &script).unwrap();
            v8::Script::compile(scope, script, None).unwrap().run(scope).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while natives::file_io_busy() {
                assert!(Instant::now() < deadline, "save callback did not complete");
                natives::pump_file_io(scope);
                std::thread::yield_now();
            }
            let script = v8::String::new(scope, "result").unwrap();
            v8::Script::compile(scope, script, None).unwrap().run(scope).unwrap().to_rust_string_lossy(scope)
        })
    }

    #[cfg(unix)]
    #[test]
    fn file_wake_save_and_revert_publish_each_receipt_before_waking() {
        use super::{Expected, ImageCache, Op, Receipt, Work, MAX_FILE_BYTES};
        use natives::file_io_tests::{file_wake_channel, wait_for_file_wake};
        use natives::{file_worker, FileMessage, FileReply, FileRequest, FileWork};
        use std::sync::{Arc, atomic::AtomicBool};

        let dir = directory("wake");
        let path = dir.join("note");
        fs::write(&path, b"before save").unwrap();
        let (reply, result, fd) = file_wake_channel();
        let worker = file_worker("edwin-test-lifecycle-wake", reply).unwrap();
        let receive = |work, operation: &str| {
            assert!(!wait_for_file_wake(fd, 0), "unexpected wake before {operation}");
            worker.send(FileMessage::Queued(FileRequest {
                id: 1,
                work,
                cancelled: Arc::new(AtomicBool::new(false)),
            })).unwrap();
            // This descriptor is also in the window waker's poll set. A bounded
            // assertion wait is not a fallback: no editor pump runs until it signals.
            assert!(wait_for_file_wake(fd, 5000), "{operation} did not wake the idle frame");
            let (id, receipt) = result.try_recv().unwrap();
            assert_eq!(id, 1);
            {
                // wait() also drains the process-global signal pipe. Don't take
                // SIGCHLD out from under a parallel subprocess test.
                #[cfg(any(target_os = "linux", target_os = "macos"))]
                let _signals = crate::proc::tests::serial();
                sys::wait(0);
            }
            assert!(!wait_for_file_wake(fd, 0), "terminal wait did not drain {operation}'s wake");
            receipt
        };
        let save_io = |op| FileWork::Save(Work { path: path.clone(), excluded: None, op });
        let FileReply::Save(Ok(Receipt::State(sys::DiskRead::File { disk, .. }))) =
            receive(save_io(Op::State(None, false)), "save preflight")
        else { panic!("no save preflight receipt") };
        let write = Op::Write {
            expected: Expected::File(disk), chunks: Vec::new(), allow_read_only: false, cache: ImageCache::default(),
        };
        let FileReply::Save(Ok(Receipt::Written(_))) = receive(save_io(write), "checked write")
        else { panic!("no checked write receipt") };
        assert_eq!(fs::metadata(&path).unwrap().len(), 0);

        fs::write(&path, b"revert to this").unwrap();
        let FileReply::Visit(Ok(Some(sys::DiskRead::File { data, disk, .. }))) =
            receive(FileWork::Visit(path.clone(), None, MAX_FILE_BYTES, None), "revert read")
        else { panic!("no revert read receipt") };
        assert_eq!(data, b"revert to this");
        let expected_content = disk.content.clone();
        let FileReply::Save(Ok(Receipt::State(sys::DiskRead::File { disk: verified, .. }))) =
            receive(save_io(Op::State(Some(disk), false)), "revert recheck")
        else { panic!("no revert recheck receipt") };
        assert_eq!(verified.content, expected_content);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn history_publication_replaces_before_return_and_reports_a_failed_write() {
        let dir = directory("history");
        let result = exercise(&dir, r#"
            const file = dir + '/note', journal = dir + '/journal';
            await save(file, Uint8Array.of(7), await state(file));
            const original = Uint8Array.of(9, 195, 169, 7).subarray(1, 3);
            let prefix = __n.writeHistoryRecord(journal, original, 'previous');
            assert(original.byteLength === 0 && prefix.byteOffset === 1 && prefix.byteLength === 2, 'lost transferred prefix bounds');
            prefix = __n.writeHistoryRecord(journal, prefix, '😀\n');
            assert(__n.readFileBytes(journal).join() === '195,169,240,159,152,128,10', 'wrong prefix, tail, or publication order');
            const bad = file + '/journal';
            try { __n.writeHistoryRecord(bad, prefix, 'cannot publish'); }
            catch (e) { assert(e instanceof Error && e.message.includes('journal'), 'missing write error'); return; }
            throw Error('failed history publication returned success');
        "#, |_| {});
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
    }

    #[test]
    fn async_save_owns_subviews_and_rechecks_old_bytes_and_parent() {
        let dir = directory("checked");
        fs::create_dir(dir.join("sub")).unwrap();
        let result = exercise(&dir, r#"
            const file = dir + '/note', missing = await state(file);
            const a = Uint8Array.of(9, 0, 255, 7), b = Uint8Array.of(2, 8);
            const saved = await call(cb => {
                const id = __n.writeCheckedDiskAsync(file, [a.subarray(1, 3), b.subarray(0, 1)], missing, false, cb);
                assert(a.byteLength === 0 && b.byteLength === 0, 'not transferred');
                __n.cancelFileIo(id); // not permission to suppress a dispatched write's receipt
            });
            assert(JSON.stringify(saved) === JSON.stringify(await state(file)), 'wrong publication receipt');
            assert(__n.readFileBytes(file).join() === '0,255,2', 'lost view bounds or chunk order');
            __n.appendFile(file, 'x');
            const changed = await state(file, undefined, saved);
            assert(changed.identity === saved.identity && changed.content !== saved.content, 'stale metadata hint');
            await refused(save(file, Uint8Array.of(7), saved), /changed on disk/);
            const absent = dir + '/sub/new', vacant = await state(absent);
            __n.rename(dir + '/sub', dir + '/old');
            __n.mkdirs(dir + '/sub');
            await refused(save(absent, Uint8Array.of(9), vacant), /changed on disk/);
        "#, |_| {});
        let bytes = fs::read(dir.join("note"));
        let new_exists = dir.join("sub/new").exists();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
        assert_eq!(bytes.unwrap(), [0, 255, 2, b'x']);
        assert!(!new_exists);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn strict_async_state_rechecks_spelling() {
        let dir = directory("strict-spelling");
        let result = exercise(&dir, r#"
            const file = dir + '/note';
            await save(file, Uint8Array.of(7), await state(file));
            const expected = await state(file, undefined, undefined, true);
            __n.writeFile(dir + '/NOTE', 'other');
            await refused(state(file, undefined, expected, true), /case variant/);
        "#, |_| {});
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
    }

    #[cfg(unix)]
    #[test]
    fn async_save_rechecks_all_retained_bytes_even_with_an_equal_length_inode() {
        let dir = directory("exact-preimage");
        let file = dir.join("note");
        fs::write(&file, b"start").unwrap();
        fs::hard_link(&file, dir.join("linked")).unwrap();
        let result = exercise(&dir, r#"
            const file = dir + '/note';
            const chunks = () => [new Uint8Array(0), new Uint8Array(65537).fill(1), Uint8Array.of(9)];
            const first = await save(file, chunks(), await state(file));
            const saved = await save(file, chunks(), first);
            assert(first.identity === saved.identity, 'did not retain hard-linked inode');
            const external = __n.readFileBytes(file);
            external[65537] = 8;
            __n.writeFile(file, external);
            await refused(save(file, Uint8Array.of(0), saved), /changed on disk/);
        "#, |_| {});
        let external = fs::read(dir.join("linked")).unwrap();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
        assert_eq!(external.len(), 65538);
        assert_eq!(external.last(), Some(&8));
    }

    #[cfg(unix)]
    #[test]
    fn async_save_guards_the_credential_inode_and_read_only_consent() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = directory("permissions");
        let secret = dir.join("secret");
        let file = dir.join("file");
        fs::write(&secret, b"private").unwrap();
        symlink(&secret, dir.join("alias")).unwrap();
        symlink(&dir, dir.join("elsewhere")).unwrap();
        fs::write(&file, b"original").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();
        let result = exercise(&dir, r#"
            const secret = dir + '/secret', alias = dir + '/alias', file = dir + '/file';
            const privateFile = /Private file: access refused/;
            await refused(state(alias, secret), privateFile);
            await refused(save(alias, Uint8Array.of(9), __n.diskState(alias), true, secret), privateFile);
            const reserved = dir + '/future', alternate = dir + '/elsewhere/future';
            await refused(state(alternate, reserved), privateFile);
            await refused(save(alternate, Uint8Array.of(7), __n.diskState(alternate), false, reserved), privateFile);
            const s = await state(file, secret);
            await refused(save(file, Uint8Array.of(2), s, false, secret), /Permission denied/);
            await refused(save(file, Uint8Array.of(3), {...s, permissions:'stale'}, true, secret), /changed on disk/);
            const receipt = await save(file, Uint8Array.of(4), s, true, secret);
            assert(receipt.readOnly && receipt.content === (await state(file)).content, 'lost permission receipt');
        "#, |_| {});
        let private = fs::read(secret).unwrap();
        let saved = fs::read(&file).unwrap();
        let mode = fs::metadata(file).unwrap().permissions().mode();
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
        assert_eq!(private, b"private");
        assert_eq!(saved, [4]);
        assert_eq!(mode & 0o777, 0o444);
    }

    #[cfg(unix)]
    #[test]
    fn async_save_refuses_a_rebound_symlink_referent_directory() {
        let dir = directory("rebound-alias");
        fs::create_dir(dir.join("target")).unwrap();
        fs::create_dir(dir.join("next")).unwrap();
        fs::write(dir.join("target/note"), b"keep").unwrap();
        fs::hard_link(dir.join("target/note"), dir.join("next/note")).unwrap();
        std::os::unix::fs::symlink("target/note", dir.join("alias")).unwrap();
        let result = exercise(&dir, r#"
            const alias = dir + '/alias', observed = await state(alias);
            __n.rename(dir + '/target', dir + '/previous');
            __n.rename(dir + '/next', dir + '/target');
            const moved = await state(alias, undefined, observed);
            assert(observed.identity === moved.identity && observed.location !== moved.location, 'referent directory not bound');
            await refused(save(alias, Uint8Array.of(9), observed), /changed on disk/);
        "#, |_| {});
        let bytes = fs::read(dir.join("alias"));
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
        assert_eq!(bytes.unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[test]
    fn async_save_reports_unknown_after_dispatch_without_retrying() {
        let dir = directory("postcommit");
        let result = exercise(&dir, r#"
            const file = dir + '/file', observed = await state(file);
            try { await save(file, Uint8Array.of(88), observed); }
            catch (e) {
                assert(e.published === true && e.unknownAfterDispatch === true && /unexpected final link count/.test(e.message), e.message);
                return;
            }
            throw Error('postcommit verification failure was lost');
        "#, |dir| {
            let dir = dir.to_owned();
            natives::FILE_IO.with_borrow_mut(|runtime| {
                let io = runtime.get_or_insert_with(natives::FileIo::new);
                let (requests, run) = natives::file_worker_loop(io.reply.clone());
                io.saves.workers[0] = Some(natives::FileWorker { requests, active: None });
                std::thread::spawn(move || {
                    sys::at_next_commit(false, move || fs::hard_link(dir.join("file"), dir.join("extra")).unwrap());
                    run();
                });
            });
        });
        let bytes = fs::read(dir.join("extra"));
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(result, "ok");
        assert_eq!(bytes.unwrap(), [88]);
    }
}
