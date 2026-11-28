//! The native EdPool transport. Every worker owns a cold V8 isolate on its own OS thread; only V8's
//! structured-clone bytes and moved ArrayBuffer backing stores go through the channels.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{mpsc, Arc, LazyLock, OnceLock};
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

struct Worker {
    input: mpsc::Sender<Packet>,
    control: Arc<Control>,
    receive: v8::Global<v8::Function>,
    pending: usize,
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.control.cancel();
        // Dropping `input` below also wakes an idle worker blocked in recv().
    }
}

#[derive(Default)]
struct Host {
    workers: HashMap<Id, Worker>,
    next_id: Id,
    pending: usize,
    replies: Option<(mpsc::Sender<Reply>, mpsc::Receiver<Reply>)>,
}

impl Host {
    fn remove(&mut self, id: Id) -> Option<Worker> {
        let worker = self.workers.remove(&id)?;
        self.pending -= worker.pending;
        Some(worker)
    }
}

thread_local! {
    static HOST: RefCell<Option<Host>> = const { RefCell::new(None) };
}

/// Only the editor runtime has a host; snapshot creation must not start workers. Drop the host
/// before the editor isolate, without joining any worker threads.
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
    let Some(source) = Packet::write(scope, source, None) else { return };
    let result = HOST.with(|h| -> Result<Id, String> {
        let mut h = h.borrow_mut();
        let host = h.as_mut().ok_or("native workers are unavailable during snapshot creation")?;
        if host.workers.len() >= *WORKER_COUNT {
            return Err("native worker limit reached".into());
        }
        let id = host.next_id.checked_add(1).ok_or("native worker identifiers exhausted")?;
        let (send, inbox) = mpsc::channel();
        let control = Arc::new(Control::default());
        let worker_control = control.clone();
        let replies = host.replies.get_or_insert_with(mpsc::channel).0.clone();
        // V8's --stack-size=65536 applies here too. Match the editor's OS-thread stack reservation.
        std::thread::Builder::new()
            .name("edwin-worker".into())
            .stack_size(96 << 20)
            .spawn(move || {
                let mut exit = ReportExit { id, replies, control: worker_control, reason: None };
                exit.reason = run_worker(&exit, source, inbox).err();
            })
            .map_err(|err| format!("could not start native worker: {err}"))?;
        host.next_id = id;
        host.pending += 1;
        host.workers.insert(id, Worker {
            input: send,
            control,
            receive: v8::Global::new(scope, receive),
            pending: 1,
        });
        Ok(id)
    });
    match result {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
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
        let worker = HOST.with(|h| h.borrow_mut().as_mut()?.remove(id));
        drop(worker);
    }
}

pub fn busy() -> bool {
    HOST.with(|h| h.borrow().as_ref().is_some_and(|host| host.pending != 0))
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
    // Yield to input even if a worker floods the channel with progress events.
    for _ in 0..64 {
        let reply = HOST.with(|h| h.borrow().as_ref()?.replies.as_ref()?.1.try_recv().ok());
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
    if let Some(worker) = HOST.with(|h| h.borrow_mut().as_mut()?.remove(id)) {
        let receive = v8::Local::new(scope, &worker.receive);
        drop(worker);
        let error = v8::String::new(scope, error).unwrap();
        let undef = v8::undefined(scope);
        receive.call(scope, undef.into(), &[undef.into(), error.into()]);
    }
}

/// Send an error once even if the thread unwinds unexpectedly. Termination by the editor takes
/// the slot out of the registry first, so even responses already queued cannot reach a new job.
struct ReportExit {
    id: Id,
    replies: mpsc::Sender<Reply>,
    control: Arc<Control>,
    reason: Option<String>,
}

impl Drop for ReportExit {
    fn drop(&mut self) {
        if !self.control.cancelled() {
            let reason = self.reason.take().unwrap_or_else(|| "native worker exited unexpectedly".into());
            let _ = self.replies.send(Reply::Failed(self.id, reason));
        }
    }
}

struct Realm {
    id: Id,
    replies: mpsc::Sender<Reply>,
    clock: Instant,
}

fn post_reply<'s>(scope: &mut v8::HandleScope<'s>, args: v8::FunctionCallbackArguments<'s>, _: v8::ReturnValue) {
    if let Some(packet) = packet_from_args(scope, &args, 0) {
        let realm = scope.get_slot::<Realm>().unwrap();
        let _ = realm.replies.send(Reply::Message(realm.id, packet));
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
    let onmessage = v8::String::new(scope, "onmessage").unwrap();

    turn(scope, move |scope| {
        let source = v8::Local::<v8::String>::try_from(source.read(scope)?).ok()?;
        v8::Script::compile(scope, source, None)?.run(scope)?;
        Some(())
    })?;
    let _ = exit.replies.send(Reply::Finished(exit.id));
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
        let _ = exit.replies.send(Reply::Finished(exit.id));
    }
    Ok(())
}
