//! The native EdPool transport. Every worker owns a cold V8 isolate on its own OS thread; only V8's
//! structured-clone bytes and moved ArrayBuffer backing stores go through the channels.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex, OnceLock};
use std::time::Instant;
use v8::{ValueDeserializerHelper, ValueSerializerHelper};

static WORKER_COUNT: LazyLock<usize> = LazyLock::new(|| {
    std::thread::available_parallelism()
        .map_or(1, usize::from)
        .saturating_sub(1)
        .clamp(1, 8)
});

pub fn count(scope: &mut v8::HandleScope, _: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    rv.set(v8::Integer::new(scope, *WORKER_COUNT as i32).into());
}

// The two flags share an atomic modification order: cancellation either sees the published handle
// or the publisher sees cancellation and never starts running scripts.
const CANCELLED: u8 = 1;
const HAS_ISOLATE: u8 = 2;

#[derive(Default)]
struct Control {
    flags: AtomicU8,
    isolate: OnceLock<v8::IsolateHandle>,
}

impl Control {
    fn cancelled(&self) -> bool {
        self.flags.load(Ordering::Acquire) & CANCELLED != 0
    }

    fn publish(&self, isolate: v8::IsolateHandle) -> bool {
        self.isolate.set(isolate).unwrap();
        self.flags.fetch_or(HAS_ISOLATE, Ordering::AcqRel) & CANCELLED == 0
    }

    fn cancel(&self) {
        if self.flags.fetch_or(CANCELLED, Ordering::AcqRel) & HAS_ISOLATE != 0 {
            self.isolate.get().unwrap().terminate_execution();
        }
    }
}

// rusty_v8's SharedRef requires Sync to cross threads, but BackingStore deliberately isn't Sync (it
// exposes the bytes). We only move an owned reference, never borrow the bytes, and pass it back to
// V8, which explicitly supports sharing backing-store ownership across isolates. The sending JS
// object is detached before the reference enters the channel.
struct MovedBuffer(v8::SharedRef<v8::BackingStore>);
unsafe impl Send for MovedBuffer {}

struct Packet {
    bytes: Vec<u8>,
    moved: Vec<MovedBuffer>,
}

struct CloneDelegate;

impl v8::ValueSerializerImpl for CloneDelegate {
    fn throw_data_clone_error<'s>(&self, scope: &mut v8::HandleScope<'s>, msg: v8::Local<'s, v8::String>) {
        let error = v8::Exception::error(scope, msg);
        scope.throw_exception(error);
    }

    fn get_shared_array_buffer_id<'s>(
        &self,
        scope: &mut v8::HandleScope<'s>,
        _: v8::Local<'s, v8::SharedArrayBuffer>,
    ) -> Option<u32> {
        throw(scope, "SharedArrayBuffer is not supported by native workers");
        None
    }
}

impl v8::ValueDeserializerImpl for CloneDelegate {}

impl Packet {
    fn retained_bytes(&self) -> usize {
        self.moved.iter().fold(
            self.bytes.capacity() + self.moved.capacity() * std::mem::size_of::<MovedBuffer>(),
            |total, buffer| total.saturating_add(buffer.0.byte_length()),
        )
    }

    fn write<'s>(
        scope: &mut v8::HandleScope<'s>,
        data: v8::Local<'s, v8::Value>,
        transfer: Option<v8::Local<'s, v8::Array>>,
    ) -> Option<Self> {
        let serializer = v8::ValueSerializer::new(scope, Box::new(CloneDelegate));
        serializer.write_header();
        let n = transfer.map_or(0, |xs| xs.length());
        let mut buffers = Vec::with_capacity(n as usize);
        if let Some(xs) = transfer {
            let seen = (n > 1).then(|| v8::Set::new(scope));
            for i in 0..n {
                let item = xs.get_index(scope, i)?;
                let Ok(buffer) = v8::Local::<v8::ArrayBuffer>::try_from(item) else {
                    throw(scope, "only ArrayBuffer can be transferred to a native worker");
                    return None;
                };
                if let Some(seen) = seen {
                    if seen.has(scope, item)? {
                        throw(scope, "duplicate ArrayBuffer in transfer list");
                        return None;
                    }
                    seen.add(scope, item)?;
                }
                serializer.transfer_array_buffer(i, buffer);
                buffers.push(buffer);
            }
        }
        if serializer.write_value(scope.get_current_context(), data) != Some(true) {
            return None;
        }
        // Property getters can run during serialization. Validate after that, and don't detach any
        // buffer until validation succeeds for the whole list.
        let mut moved = Vec::with_capacity(buffers.len());
        for buffer in &buffers {
            if !buffer.is_detachable() || buffer.was_detached() {
                throw(scope, "ArrayBuffer cannot be detached");
                return None;
            }
            moved.push(MovedBuffer(buffer.get_backing_store()));
        }
        for buffer in buffers {
            buffer.detach(None)?;
        }
        Some(Self { bytes: serializer.release(), moved })
    }

    fn read<'s>(&self, scope: &mut v8::HandleScope<'s>) -> Option<v8::Local<'s, v8::Value>> {
        let deserializer = v8::ValueDeserializer::new(scope, Box::new(CloneDelegate), &self.bytes);
        let context = scope.get_current_context();
        if deserializer.read_header(context) != Some(true) {
            return None;
        }
        for (i, contents) in self.moved.iter().enumerate() {
            let buffer = v8::ArrayBuffer::with_backing_store(scope, &contents.0);
            deserializer.transfer_array_buffer(i as u32, buffer);
        }
        deserializer.read_value(context)
    }
}

fn throw(scope: &mut v8::HandleScope, msg: &str) {
    let msg = v8::String::new(scope, msg).unwrap();
    let error = v8::Exception::error(scope, msg);
    scope.throw_exception(error);
}

fn packet_from_args<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: &v8::FunctionCallbackArguments<'s>,
    index: i32,
) -> Option<Packet> {
    let transfer = args.get(index + 1);
    let transfer = if transfer.is_undefined() {
        None
    } else if let Ok(xs) = v8::Local::<v8::Array>::try_from(transfer) {
        Some(xs)
    } else {
        throw(scope, "native worker transfer list must be an array");
        return None;
    };
    Packet::write(scope, args.get(index), transfer)
}

type Id = u32;

enum Reply {
    Message(Id, Packet),
    Finished(Id),
    Failed(Id, String),
}

const REPLY_COUNT: usize = 64;
const REPLY_BYTES: usize = 128 << 20;

impl Reply {
    fn id(&self) -> Id {
        match self {
            Self::Message(id, _) | Self::Finished(id) | Self::Failed(id, _) => *id,
        }
    }

    fn retained_bytes(&self) -> usize {
        match self {
            Self::Message(_, packet) => packet.retained_bytes(),
            _ => 0,
        }
    }
}

#[derive(Default)]
struct ReplyBudget {
    count: usize,
    bytes: usize,
}

#[derive(Default)]
struct Replies {
    queue: VecDeque<Reply>,
    // A failed worker keeps its registry entry, but cannot enqueue again.
    workers: HashMap<Id, Option<ReplyBudget>>,
}

impl Replies {
    fn enqueue(&mut self, reply: Reply) {
        self.queue.push_back(reply);
        #[cfg(unix)]
        if self.queue.len() == 1 {
            crate::sys::wake_loop();
        }
    }

    fn push(&mut self, reply: Reply) -> bool {
        let id = reply.id();
        let Some(Some(budget)) = self.workers.get_mut(&id) else { return false };
        let bytes = reply.retained_bytes();
        if budget.count >= REPLY_COUNT || bytes > REPLY_BYTES - budget.bytes {
            self.queue.retain(|r| r.id() != id);
            self.fail(id, "native worker reply transport overflow".into());
            return false;
        }
        budget.count += 1;
        budget.bytes += bytes;
        self.enqueue(reply);
        true
    }

    fn fail(&mut self, id: Id, error: String) {
        if let Some(budget) = self.workers.get_mut(&id) {
            if budget.take().is_some() {
                self.enqueue(Reply::Failed(id, error));
            }
        }
    }

    fn pop(&mut self) -> Option<Reply> {
        let reply = self.queue.pop_front()?;
        if let Some(Some(budget)) = self.workers.get_mut(&reply.id()) {
            budget.count -= 1;
            budget.bytes -= reply.retained_bytes();
        }
        Some(reply)
    }

    fn remove(&mut self, id: Id) {
        self.workers.remove(&id);
        self.queue.retain(|r| r.id() != id);
    }
}

struct Worker {
    input: mpsc::Sender<Packet>,
    control: Arc<Control>,
    receive: v8::Global<v8::Function>,
    pending: usize,
    thread: std::thread::JoinHandle<()>,
}

impl Worker {
    fn stop(self) -> std::thread::JoinHandle<()> {
        self.control.cancel();
        // The input sender drops here, waking an idle worker blocked in recv().
        self.thread
    }
}

#[derive(Default)]
struct Host {
    workers: HashMap<Id, Worker>,
    next_id: Id,
    pending: usize,
    replies: Option<Arc<Mutex<Replies>>>,
    retiring: Vec<std::thread::JoinHandle<()>>,
}

impl Host {
    fn remove(&mut self, id: Id) -> Option<v8::Global<v8::Function>> {
        let worker = self.workers.remove(&id)?;
        self.pending -= worker.pending;
        self.replies.as_ref().unwrap().lock().unwrap().remove(id);
        let Worker { input, control, receive, thread, .. } = worker;
        control.cancel();
        drop(input);
        self.retiring.push(thread);
        Some(receive)
    }

    fn reap(&mut self) {
        let mut i = 0;
        while i < self.retiring.len() {
            if self.retiring[i].is_finished() {
                let _ = self.retiring.swap_remove(i).join();
            } else {
                i += 1;
            }
        }
    }

    fn has_capacity(&mut self, limit: usize) -> bool {
        self.reap();
        self.workers.len() + self.retiring.len() < limit
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if let Some(replies) = &self.replies {
            *replies.lock().unwrap() = Replies::default();
        }
        self.retiring.extend(self.workers.drain().map(|(_, worker)| worker.stop()));
        for thread in self.retiring.drain(..) {
            let _ = thread.join();
        }
    }
}

thread_local! {
    static HOST: RefCell<Option<Host>> = const { RefCell::new(None) };
}

/// Only the editor runtime has a host; snapshot creation must not start workers. Drop the host
/// and join its workers before the editor isolate is disposed.
pub struct Runtime;

impl Runtime {
    pub fn start() -> Self {
        HOST.with(|host| *host.borrow_mut() = Some(Host::default()));
        Self
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        let host = HOST.with(|h| h.borrow_mut().take());
        drop(host);
    }
}

pub fn create<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: v8::FunctionCallbackArguments<'s>,
    mut rv: v8::ReturnValue,
) {
    let source = args.get(0);
    let Ok(receive) = v8::Local::<v8::Function>::try_from(args.get(1)) else {
        throw(scope, "native worker receiver must be a function");
        return;
    };
    if !source.is_string() {
        throw(scope, "native worker source must be a string");
        return;
    }
    let result = HOST.with(|h| -> Result<Option<Id>, String> {
        let mut h = h.borrow_mut();
        let host = h.as_mut().ok_or("native workers are unavailable during snapshot creation")?;
        if !host.has_capacity(*WORKER_COUNT) {
            return Ok(None);
        }
        let Some(source) = Packet::write(scope, source, None) else { return Ok(None) };
        let id = host.next_id.checked_add(1).ok_or("native worker identifiers exhausted")?;
        let (send, inbox) = mpsc::channel();
        let control = Arc::new(Control::default());
        let worker_control = control.clone();
        let replies = host.replies.get_or_insert_with(Default::default);
        replies.lock().unwrap().workers.insert(id, Some(ReplyBudget::default()));
        let worker_replies = replies.clone();
        // V8's --stack-size=65536 applies here too. Match the editor's OS-thread stack reservation.
        let thread = std::thread::Builder::new()
            .name("edwin-worker".into())
            .stack_size(96 << 20)
            .spawn(move || {
                let mut exit = ReportExit { id, replies: worker_replies, control: worker_control, reason: None };
                exit.reason = run_worker(&exit, source, inbox).err();
            });
        let thread = thread.map_err(|err| {
            replies.lock().unwrap().remove(id);
            format!("could not start native worker: {err}")
        })?;
        host.next_id = id;
        host.pending += 1;
        host.workers.insert(id, Worker {
            input: send,
            control,
            receive: v8::Global::new(scope, receive),
            pending: 1,
            thread,
        });
        Ok(Some(id))
    });
    match result {
        Ok(Some(id)) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Ok(None) => rv.set(v8::null(scope).into()),
        Err(err) => throw(scope, &err),
    }
}

pub fn post<'s>(scope: &mut v8::HandleScope<'s>, args: v8::FunctionCallbackArguments<'s>, _: v8::ReturnValue) {
    let Some(id) = args.get(0).uint32_value(scope) else { return };
    let Some(packet) = packet_from_args(scope, &args, 1) else { return };
    let sent = HOST.with(|h| {
        let mut h = h.borrow_mut();
        let Some(host) = h.as_mut() else { return false };
        let Some(worker) = host.workers.get_mut(&id) else { return false };
        if worker.input.send(packet).is_err() {
            return false;
        }
        worker.pending += 1;
        host.pending += 1;
        true
    });
    if !sent {
        throw(scope, "native worker has stopped");
    }
}

pub fn terminate(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    if let Some(id) = args.get(0).uint32_value(scope) {
        HOST.with(|h| {
            if let Some(host) = h.borrow_mut().as_mut() { host.remove(id); }
        });
    }
}

pub fn busy() -> bool {
    HOST.with(|h| h.borrow().as_ref().is_some_and(|host| host.pending != 0 || !host.retiring.is_empty()))
}

/// Bound terminal/window sleep only when there is work in flight. Idle workers block in recv(),
/// and the editor uses its ordinary input/timer wait without a worker polling timer.
pub fn limit_wait(ms: f64) -> f64 {
    const POLL_MS: f64 = 4.0;
    if !busy() {
        ms
    } else if ms < 0.0 {
        POLL_MS
    } else {
        ms.min(POLL_MS)
    }
}

pub fn pump(scope: &mut v8::HandleScope) {
    HOST.with(|h| {
        if let Some(host) = h.borrow_mut().as_mut() { host.reap(); }
    });
    // Yield to input even if a worker floods the channel with progress events.
    for _ in 0..64 {
        let reply = HOST.with(|h| h.borrow().as_ref()?.replies.as_ref()?.lock().unwrap().pop());
        let Some(reply) = reply else { break };
        if let Reply::Finished(id) = reply {
            HOST.with(|h| {
                let mut h = h.borrow_mut();
                let host = h.as_mut().unwrap();
                if let Some(worker) = host.workers.get_mut(&id) {
                    worker.pending -= 1;
                    host.pending -= 1;
                }
            });
            continue;
        }
        let scope = &mut v8::HandleScope::new(scope);
        let tc = &mut v8::TryCatch::new(scope);
        match reply {
            Reply::Finished(_) => unreachable!(),
            Reply::Failed(id, error) => fail(tc, id, &error),
            Reply::Message(id, packet) => {
                let receive = HOST.with(|h| {
                    let h = h.borrow();
                    let worker = h.as_ref()?.workers.get(&id)?;
                    Some(v8::Local::new(tc, &worker.receive))
                });
                if let Some(receive) = receive {
                    if let Some(data) = packet.read(tc) {
                        let recv = v8::undefined(tc);
                        receive.call(tc, recv.into(), &[data]);
                    } else {
                        tc.reset();
                        fail(tc, id, "could not deserialize native worker message");
                    }
                }
            }
        }
        tc.perform_microtask_checkpoint();
    }
}

fn fail(scope: &mut v8::HandleScope, id: Id, error: &str) {
    if let Some(receive) = HOST.with(|h| h.borrow_mut().as_mut()?.remove(id)) {
        let receive = v8::Local::new(scope, &receive);
        let error = v8::String::new(scope, error).unwrap();
        let undef = v8::undefined(scope);
        receive.call(scope, undef.into(), &[undef.into(), error.into()]);
    }
}

/// Send an error once even if the thread unwinds unexpectedly. Termination by the editor takes
/// the slot out of the registry first, so even responses already queued cannot reach a new job.
struct ReportExit {
    id: Id,
    replies: Arc<Mutex<Replies>>,
    control: Arc<Control>,
    reason: Option<String>,
}

impl Drop for ReportExit {
    fn drop(&mut self) {
        if !self.control.cancelled() {
            let reason = self.reason.take().unwrap_or_else(|| "native worker exited unexpectedly".into());
            self.replies.lock().unwrap().fail(self.id, reason);
        }
    }
}

struct Realm {
    id: Id,
    replies: Arc<Mutex<Replies>>,
    clock: Instant,
}

fn post_reply<'s>(scope: &mut v8::HandleScope<'s>, args: v8::FunctionCallbackArguments<'s>, _: v8::ReturnValue) {
    if let Some(packet) = packet_from_args(scope, &args, 0) {
        let realm = scope.get_slot::<Realm>().unwrap();
        if !realm.replies.lock().unwrap().push(Reply::Message(realm.id, packet)) {
            scope.terminate_execution();
        }
    }
}

fn now(scope: &mut v8::HandleScope, _: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let ms = scope.get_slot::<Realm>().unwrap().clock.elapsed().as_secs_f64() * 1000.0;
    rv.set(v8::Number::new(scope, ms).into());
}

fn import_scripts(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    let Ok(source) = v8::Local::<v8::String>::try_from(args.get(0)) else {
        throw(scope, "native worker importScripts expects JavaScript source text");
        return;
    };
    // The pool sends trusted source, not a URL. This callback never resolves a path or does I/O.
    if let Some(script) = v8::Script::compile(scope, source, None) {
        script.run(scope);
    }
}

fn set(scope: &mut v8::HandleScope, obj: v8::Local<v8::Object>, name: &str, value: v8::Local<v8::Value>) {
    let key = v8::String::new(scope, name).unwrap();
    obj.set(scope, key.into(), value);
}

fn turn(scope: &mut v8::HandleScope, f: impl FnOnce(&mut v8::HandleScope) -> Option<()>) -> Result<(), String> {
    let scope = &mut v8::HandleScope::new(scope);
    let tc = &mut v8::TryCatch::new(scope);
    if f(tc).is_some() {
        tc.perform_microtask_checkpoint();
        if !tc.has_caught() {
            return Ok(());
        }
    }
    Err(tc.message().map_or_else(
        || "native worker could not run its message handler".into(),
        |message| message.get(tc).to_rust_string_lossy(tc),
    ))
}

fn run_worker(exit: &ReportExit, source: Packet, inbox: mpsc::Receiver<Packet>) -> Result<(), String> {
    if exit.control.cancelled() {
        return Ok(());
    }
    let isolate = &mut v8::Isolate::new(v8::CreateParams::default().allow_atomics_wait(false));
    if !exit.control.publish(isolate.thread_safe_handle()) {
        return Ok(());
    }
    isolate.set_slot(Realm { id: exit.id, replies: exit.replies.clone(), clock: Instant::now() });
    let scope = &mut v8::HandleScope::new(isolate);
    let context = v8::Context::new(scope, Default::default());
    let scope = &mut v8::ContextScope::new(scope, context);
    let global = context.global(scope);
    set(scope, global, "self", global.into());
    let post_message = v8::Function::new(scope, post_reply).unwrap();
    set(scope, global, "postMessage", post_message.into());
    let import = v8::Function::new(scope, import_scripts).unwrap();
    set(scope, global, "importScripts", import.into());
    let performance = v8::Object::new(scope);
    let now = v8::Function::new(scope, now).unwrap();
    set(scope, performance, "now", now.into());
    set(scope, global, "performance", performance.into());
    // The editor's pure UTF-8 codec; worker isolates get no native I/O.
    let native = v8::Object::new(scope);
    let decode = v8::Function::new(scope, crate::natives::decode_utf8).unwrap();
    set(scope, native, "decodeUtf8", decode.into());
    let encode = v8::Function::new(scope, crate::natives::encode_utf8).unwrap();
    set(scope, native, "encodeUtf8", encode.into());
    set(scope, global, "__n", native.into());
    let onmessage = v8::String::new(scope, "onmessage").unwrap();

    turn(scope, move |scope| {
        let source = v8::Local::<v8::String>::try_from(source.read(scope)?).ok()?;
        v8::Script::compile(scope, source, None)?.run(scope)?;
        Some(())
    })?;
    if !exit.replies.lock().unwrap().push(Reply::Finished(exit.id)) {
        return Ok(());
    }
    while let Ok(packet) = inbox.recv() {
        if exit.control.cancelled() {
            break;
        }
        turn(scope, |scope| {
            let data = packet.read(scope)?;
            let event = v8::Object::new(scope);
            set(scope, event, "data", data);
            let global = scope.get_current_context().global(scope);
            let onmessage = v8::Local::new(scope, onmessage);
            let receive =
                v8::Local::<v8::Function>::try_from(global.get(scope, onmessage.into())?).ok()?;
            receive.call(scope, global.into(), &[event.into()])?;
            Some(())
        })?;
        if !exit.replies.lock().unwrap().push(Reply::Finished(exit.id)) {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) use tests::exercise_retirement;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overflow_replaces_replies_with_one_failure_and_removal_discards_old_packets() {
        let mut replies = Replies::default();
        for id in 1..=3 {
            replies.workers.insert(id, Some(ReplyBudget::default()));
        }
        let message = |id, bytes| Reply::Message(id, Packet { bytes: Vec::with_capacity(bytes), moved: Vec::new() });
        for _ in 0..REPLY_COUNT {
            assert!(replies.push(message(1, 0)));
        }
        assert!(replies.push(message(2, REPLY_BYTES / 2 + 1)));
        assert!(replies.push(message(3, 1)));
        assert!(!replies.push(message(1, 0)));
        assert!(!replies.push(message(2, REPLY_BYTES / 2 + 1)));
        replies.fail(1, "duplicate failure".into());
        replies.remove(3);
        assert!(!replies.push(message(3, 0)));
        for id in 1..=2 {
            let Some(Reply::Failed(actual, message)) = replies.pop() else { panic!("overflow must be delivered") };
            assert_eq!(actual, id);
            assert!(message.contains("transport overflow"));
        }
        assert!(replies.pop().is_none());
    }

    pub(crate) fn exercise_retirement(scope: &mut v8::HandleScope) {
        let runtime = Runtime::start();
        fn ignore(_: &mut v8::HandleScope, _: v8::FunctionCallbackArguments, _: v8::ReturnValue) {}
        let receive = v8::Function::new(scope, ignore).unwrap();
        let (release, blocked) = mpsc::channel();
        let retired = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let exited = retired.clone();
        let (input, inbox) = mpsc::channel();
        let thread = std::thread::spawn(move || {
            // Model a worker which remains in a native callback after cancellation.
            assert!(inbox.recv().is_err());
            blocked.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
            exited.store(true, Ordering::Release);
        });
        HOST.with(|h| {
            let mut h = h.borrow_mut();
            let host = h.as_mut().unwrap();
            host.replies = Some(Default::default());
            host.workers.insert(1, Worker {
                input, control: Default::default(), receive: v8::Global::new(scope, receive), pending: 0, thread,
            });
            assert!(host.remove(1).is_some());
            assert!(!host.has_capacity(1));

            let (input, inbox) = mpsc::channel();
            let thread = std::thread::spawn(move || {
                // Shutdown must cancel active workers before joining a retiring worker.
                assert!(inbox.recv().is_err());
                release.send(()).unwrap();
            });
            host.workers.insert(2, Worker {
                input, control: Default::default(), receive: v8::Global::new(scope, receive), pending: 0, thread,
            });
        });
        drop(runtime);
        assert!(retired.load(Ordering::Acquire));
    }
}
