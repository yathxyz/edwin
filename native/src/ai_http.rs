//! One in-process HTTP(S) hop. JavaScript owns provider policy, credentials, and redirects; this
//! boundary owns URL interpretation, peer selection, wire framing, deadlines, and memory limits.

use crate::natives::throw;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::fmt::Write;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::sync::{mpsc, Arc};
use std::thread::{self, Thread};
use std::time::{Duration, Instant};

const MAX_ACTIVE: usize = 8;
const QUEUE_DEPTH: usize = 8;
const CHUNK_BYTES: usize = 16 * 1024;
const URL_BYTES: usize = 16 * 1024;
const HEADER_BYTES: usize = 64 * 1024;
const REQUEST_BYTES: usize = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES: u32 = 256 * 1024 * 1024;
const MAX_DEADLINE_MS: u32 = 24 * 60 * 60 * 1000;

struct Url {
    text: String,
    host: Range<usize>,
    path: Range<usize>,
    explicit_port: Option<u16>,
    secure: bool,
}

impl Url {
    fn parse(text: &str) -> Option<Self> {
        if text.len() > URL_BYTES || !text.bytes().all(|b| matches!(b, b'!'..=b'~') && !matches!(b, b'#' | b'\\')) {
            return None;
        }
        let (scheme, rest) = text.split_once("://")?;
        let secure = scheme.eq_ignore_ascii_case("https");
        if !secure && !scheme.eq_ignore_ascii_case("http") {
            return None;
        }
        let (authority, target) = rest.split_at(rest.find(['/', '?']).unwrap_or(rest.len()));
        let (host, port) = if let Some(ip) = authority.strip_prefix('[') {
            let (ip, after) = ip.split_once(']')?;
            let port = if after.is_empty() { None } else { Some(after.strip_prefix(':')?) };
            (Host::V6(ip.parse().ok()?), port)
        } else {
            let (name, port) = authority.split_once(':').map_or((authority, None), |(h, p)| (h, Some(p)));
            if let Ok(ip) = name.parse::<Ipv4Addr>() {
                (Host::V4(ip), port)
            } else {
                // Do not let a client or resolver reinterpret legacy decimal/octal/hex IPv4
                // spellings as IP addresses after a different origin has been approved.
                let last = name.rsplit('.').next()?;
                if name.len() > 253 || name.split('.').any(|label| {
                    label.is_empty() || label.len() > 63 || label.starts_with('-') || label.ends_with('-')
                        || !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                }) || last.bytes().all(|b| b.is_ascii_digit())
                    || last.get(..2).is_some_and(|prefix| prefix.eq_ignore_ascii_case("0x"))
                        && last[2..].bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return None;
                }
                (Host::Name(name), port)
            }
        };
        let mut explicit_port = None;
        if let Some(port) = port {
            if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let port: u16 = port.parse().ok()?;
            if port == 0 {
                return None;
            }
            if port != default_port(secure) {
                explicit_port = Some(port);
            }
        }
        let (path, query) = target.split_once('?').map_or((target, None), |(p, q)| (p, Some(q)));
        if !valid_target(path, false) || query.is_some_and(|q| !valid_target(q, true)) {
            return None;
        }
        let mut text = String::with_capacity(text.len() + 1);
        text.push_str(if secure { "https://" } else { "http://" });
        let start_host = text.len();
        match host {
            Host::V4(ip) => write!(text, "{ip}").unwrap(),
            Host::V6(ip) if ip.to_ipv4_mapped().is_some() => {
                let s = ip.segments();
                write!(text, "[::ffff:{:x}:{:x}]", s[6], s[7]).unwrap();
            }
            Host::V6(ip) => write!(text, "[{ip}]").unwrap(),
            Host::Name(name) => text.extend(name.bytes().map(|b| char::from(b.to_ascii_lowercase()))),
        }
        let host = start_host..text.len();
        if let Some(port) = explicit_port {
            write!(text, ":{port}").unwrap();
        }
        let start_path = text.len();
        if path.is_empty() {
            text.push('/');
        } else {
            // Normalize URL dot segments, including the escaped form, without decoding any
            // other byte or changing repeated slashes.
            let mut parts = path[1..].split('/').peekable();
            while let Some(part) = parts.next() {
                match dots(part) {
                    2 => {
                        if let Some(i) = text[start_path..].rfind('/') {
                            text.truncate(start_path + i);
                        }
                    }
                    1 => (),
                    _ => {
                        text.push('/');
                        text.push_str(part);
                        continue;
                    }
                }
                if parts.peek().is_none() {
                    text.push('/');
                }
            }
        }
        let path = start_path..text.len();
        if let Some(query) = query {
            text.push('?');
            text.push_str(query);
        }
        Some(Self { text, host, path, explicit_port, secure })
    }

    fn host(&self) -> &str { &self.text[self.host.clone()] }
    fn origin(&self) -> &str { &self.text[..self.path.start] }
    fn target(&self) -> &str { &self.text[self.path.start..] }
    fn port(&self) -> u16 { self.explicit_port.unwrap_or_else(|| default_port(self.secure)) }
    fn loopback(&self) -> bool {
        matches!(self.host(), "localhost" | "[::1]") || self.host().parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
    }
}

enum Host<'a> { V4(Ipv4Addr), V6(Ipv6Addr), Name(&'a str) }

fn default_port(secure: bool) -> u16 { if secure { 443 } else { 80 } }

fn valid_target(s: &str, query: bool) -> bool {
    let mut bytes = s.bytes();
    while let Some(b) = bytes.next() {
        match b {
            b'%' => {
                if !(0..2).all(|_| bytes.next().is_some_and(|c| c.is_ascii_hexdigit())) {
                    return false;
                }
            }
            b'?' if query => (),
            b'/' | b'-' | b'.' | b'_' | b'~' | b'!' | b'$' | b'&' | b'\'' | b'(' | b')' | b'*'
            | b'+' | b',' | b';' | b'=' | b':' | b'@' | b'[' | b']' => (),
            b if b.is_ascii_alphanumeric() => (),
            _ => return false,
        }
    }
    true
}

fn dots(mut part: &str) -> usize {
    let mut count = 0;
    while !part.is_empty() && count < 2 {
        if let Some(rest) = part.strip_prefix('.') {
            part = rest;
        } else if part.starts_with("%2e") || part.starts_with("%2E") {
            part = &part[3..];
        } else {
            break;
        }
        count += 1;
    }
    if part.is_empty() { count } else { 0 }
}

fn token(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b'!' | b'#' | b'$' | b'%' | b'&' | b'\''
            | b'*' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~')
    })
}

type Headers = BTreeMap<String, String>;

enum Event {
    Head(u16, Headers),
    Chunk(Vec<u8>),
    End(bool),
}

struct Request {
    url: Url,
    method: String,
    headers: Headers,
    body: String,
    deadline: Instant,
    max_bytes: usize,
}

struct Transfer {
    sender: mpsc::SyncSender<Event>,
    cancel: Arc<AtomicBool>,
    deadline: Instant,
    left: usize,
}

impl Transfer {
    fn remaining(&self) -> Option<Duration> {
        if self.cancel.load(Relaxed) {
            return None;
        }
        self.deadline.checked_duration_since(Instant::now()).filter(|d| !d.is_zero())
    }

    fn put(&self, mut event: Event) -> Result<(), ()> {
        loop {
            match self.sender.try_send(event) {
                Ok(()) => return Ok(()),
                Err(mpsc::TrySendError::Disconnected(_)) => return Err(()),
                Err(mpsc::TrySendError::Full(back)) => event = back,
            }
            thread::park_timeout(self.remaining().ok_or(())?);
        }
    }

    fn head(&self, status: u16, headers: Headers) -> Result<(), ()> {
        self.remaining().ok_or(())?;
        self.put(Event::Head(status, headers))
    }

    fn account(&mut self, len: usize) -> Result<(), ()> {
        self.remaining().ok_or(())?;
        self.left = self.left.checked_sub(len).ok_or(())?;
        Ok(())
    }
}

fn status(line: &str) -> Option<u16> {
    let mut words = line.split_ascii_whitespace();
    if !words.next()?.starts_with("HTTP/") {
        return None;
    }
    let code = words.next()?;
    let status = code.parse().ok()?;
    (code.len() == 3 && (100..600).contains(&status)).then_some(status)
}

fn add_response_header(headers: &mut Headers, line: &str) -> Result<(), ()> {
    let (key, value) = line.split_once(':').ok_or(())?;
    if !token(key.as_bytes()) {
        return Err(());
    }
    let value = value.trim_matches([' ', '\t']);
    let entry = headers.entry(key.to_ascii_lowercase());
    match entry {
        std::collections::btree_map::Entry::Vacant(e) => { e.insert(value.to_owned()); }
        std::collections::btree_map::Entry::Occupied(mut e) => {
            e.get_mut().push_str(", ");
            e.get_mut().push_str(value);
        }
    }
    Ok(())
}

struct Job {
    receiver: mpsc::Receiver<Event>,
    cancel: Arc<AtomicBool>,
    worker: Thread,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.cancel.store(true, Relaxed);
        self.worker.unpark();
    }
}

struct WorkerSlot;
static ACTIVE: AtomicUsize = AtomicUsize::new(0);

impl WorkerSlot {
    fn acquire() -> Option<Self> {
        ACTIVE.fetch_update(Relaxed, Relaxed, |n| (n < MAX_ACTIVE).then_some(n + 1)).ok()?;
        Some(Self)
    }
}

impl Drop for WorkerSlot {
    fn drop(&mut self) { ACTIVE.fetch_sub(1, Relaxed); }
}

thread_local! {
    static JOBS: RefCell<HashMap<u32, Job>> = RefCell::new(HashMap::new());
    static NEXT_ID: Cell<u32> = const { Cell::new(1) };
}

fn start(request: Request) -> Option<u32> {
    JOBS.with(|jobs| {
        let mut jobs = jobs.borrow_mut();
        if jobs.len() >= MAX_ACTIVE {
            return None;
        }
        let slot = WorkerSlot::acquire()?;
        let (sender, receiver) = mpsc::sync_channel(QUEUE_DEPTH);
        let cancel = Arc::new(AtomicBool::new(false));
        let mut transfer = Transfer { sender, cancel: cancel.clone(), deadline: request.deadline, left: request.max_bytes };
        let worker = thread::Builder::new().name("edwin-http".into()).spawn(move || {
            let _slot = slot;
            let ok = platform::perform(request, &mut transfer).is_ok();
            let _ = transfer.put(Event::End(!ok));
        }).ok()?;
        let id = NEXT_ID.with(|next| loop {
            let id = next.get();
            next.set(id.wrapping_add(1).max(1));
            if !jobs.contains_key(&id) { break id; }
        });
        jobs.insert(id, Job { receiver, cancel, worker: worker.thread().clone() });
        Some(id)
    })
}

fn poll(id: u32) -> Option<Event> {
    JOBS.with(|jobs| {
        let mut jobs = jobs.borrow_mut();
        let job = jobs.get(&id)?;
        let event = match job.receiver.try_recv() {
            Ok(event) => event,
            Err(mpsc::TryRecvError::Empty) => return None,
            Err(mpsc::TryRecvError::Disconnected) => Event::End(true),
        };
        job.worker.unpark();
        if matches!(event, Event::End(_)) {
            jobs.remove(&id);
        }
        Some(event)
    })
}

fn cancel(id: u32) {
    JOBS.with(|jobs| { jobs.borrow_mut().remove(&id); });
}

fn js_string(scope: &mut v8::HandleScope, value: v8::Local<v8::Value>, max_bytes: usize) -> Option<String> {
    let value = v8::Local::<v8::String>::try_from(value).ok()?;
    if value.length() > max_bytes || value.utf8_length(scope) > max_bytes {
        return None;
    }
    Some(value.to_rust_string_lossy(scope))
}

fn js_request(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments) -> Option<Request> {
    let url = Url::parse(&js_string(scope, args.get(0), URL_BYTES)?)?;
    // Only the hub adapter supplies this opt-in, from validated edit.json settings.
    if !url.secure && !url.loopback() && !args.get(6).is_true() {
        return None;
    }
    let method = js_string(scope, args.get(1), 64)?;
    if !token(method.as_bytes()) || method.eq_ignore_ascii_case("CONNECT") {
        return None;
    }
    let object = v8::Local::<v8::Object>::try_from(args.get(2)).ok()?;
    let names = object.get_own_property_names(scope, Default::default())?;
    if names.length() > 256 {
        return None;
    }
    let body = js_string(scope, args.get(3), REQUEST_BYTES)?;
    if method.eq_ignore_ascii_case("HEAD") && !body.is_empty() {
        return None;
    }
    let mut headers = Headers::new();
    let mut remaining = HEADER_BYTES;
    for i in 0..names.length() {
        let key = names.get_index(scope, i)?;
        let name = js_string(scope, key, remaining)?;
        if !token(name.as_bytes()) {
            return None;
        }
        remaining = remaining.checked_sub(name.len() + 4)?;
        let value = object.get(scope, key)?;
        let value = js_string(scope, value, remaining)?;
        if !value.bytes().all(|b| b == b'\t' || matches!(b, b' '..=b'~')) {
            return None;
        }
        remaining -= value.len();
        let name = name.to_ascii_lowercase();
        if name == "content-length" {
            if value.parse::<usize>().ok()? != body.len() {
                return None;
            }
            continue; // Only the transport generates wire framing.
        }
        if matches!(name.as_str(), "host" | "transfer-encoding" | "connection" | "expect" | "upgrade" | "trailer" | "te" | "keep-alive")
            || name.starts_with("proxy-") || headers.insert(name, value).is_some()
        {
            return None;
        }
    }
    let deadline_ms = v8::Local::<v8::Number>::try_from(args.get(4)).ok()?.value();
    let max_bytes = v8::Local::<v8::Number>::try_from(args.get(5)).ok()?.value();
    if !(0.0 < deadline_ms && deadline_ms <= f64::from(MAX_DEADLINE_MS))
        || !(0.0..=f64::from(MAX_RESPONSE_BYTES)).contains(&max_bytes) || max_bytes.fract() != 0.0
    {
        return None;
    }
    let deadline = Instant::now() + Duration::from_millis(deadline_ms.ceil() as u64);
    Some(Request { url, method, headers, body, deadline, max_bytes: max_bytes as usize })
}

fn text<'s>(scope: &mut v8::HandleScope<'s>, s: &str) -> v8::Local<'s, v8::String> {
    v8::String::new(scope, s).unwrap()
}

fn field<'s>(
    scope: &mut v8::HandleScope<'s>,
    object: v8::Local<'s, v8::Object>,
    key: &str,
    value: v8::Local<'s, v8::Value>,
) {
    let key = text(scope, key);
    object.create_data_property(scope, key.into(), value);
}

pub fn http_url(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(url) = js_string(scope, args.get(0), URL_BYTES).and_then(|s| Url::parse(&s)) else {
        rv.set_null();
        return;
    };
    let object = v8::Object::new(scope);
    let port = url.explicit_port.map(|p| p.to_string()).unwrap_or_default();
    let query = &url.text[url.path.end..];
    for (key, value) in [
        ("url", url.text.as_str()), ("protocol", if url.secure { "https:" } else { "http:" }),
        ("hostname", url.host()), ("port", &port), ("origin", url.origin()),
        ("pathname", &url.text[url.path.clone()]), ("search", if query == "?" { "" } else { query }),
    ] {
        let key = text(scope, key);
        let value = text(scope, value);
        object.create_data_property(scope, key.into(), value.into());
    }
    rv.set(object.into());
}

pub fn http_start(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let request = {
        let guarded = &mut v8::TryCatch::new(scope);
        // Do not propagate an exception thrown by a getter on the supplied header record.
        js_request(guarded, &args)
    };
    match request.and_then(start) {
        Some(id) => rv.set_uint32(id),
        None => throw(scope, "cannot start HTTP request"),
    }
}

pub fn http_poll(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(event) = args.get(0).uint32_value(scope).and_then(poll) else {
        rv.set_null();
        return;
    };
    let object = v8::Object::new(scope);
    match event {
        Event::Head(status, headers) => {
            let code = v8::Integer::new_from_unsigned(scope, u32::from(status));
            field(scope, object, "status", code.into());
            let h = v8::Object::new(scope);
            let null = v8::null(scope);
            h.set_prototype(scope, null.into());
            for (key, value) in headers {
                let key = text(scope, &key);
                let value = text(scope, &value);
                h.create_data_property(scope, key.into(), value.into());
            }
            field(scope, object, "headers", h.into());
        }
        Event::Chunk(bytes) => {
            let len = bytes.len();
            let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
            let array = v8::ArrayBuffer::with_backing_store(scope, &store);
            let chunk = v8::Uint8Array::new(scope, array, 0, len).unwrap();
            field(scope, object, "chunk", chunk.into());
        }
        Event::End(error) => {
            let yes = v8::Boolean::new(scope, true);
            field(scope, object, "done", yes.into());
            if error {
                field(scope, object, "error", yes.into());
            }
        }
    }
    rv.set(object.into());
}

pub fn http_cancel(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _rv: v8::ReturnValue) {
    if let Some(id) = args.get(0).uint32_value(scope) { cancel(id); }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::ffi::{c_char, c_int, c_long, c_void, CStr, CString};
    use std::sync::LazyLock;

    // The small stable easy-interface ABI. Options are typed by the CURLOPTTYPE ranges in
    // curl/curl.h; curl_off_t used by the progress callback is a signed 64-bit integer.
    #[link(name = "curl")]
    extern "C" {
        fn curl_global_init(flags: c_long) -> c_int;
        fn curl_easy_init() -> *mut c_void;
        fn curl_easy_cleanup(easy: *mut c_void);
        fn curl_easy_setopt(easy: *mut c_void, option: c_int, ...) -> c_int;
        fn curl_easy_perform(easy: *mut c_void) -> c_int;
        fn curl_slist_append(list: *mut c_void, value: *const c_char) -> *mut c_void;
        fn curl_slist_free_all(list: *mut c_void);
    }

    const WRITEDATA: c_int = 10001;
    const URL: c_int = 10002;
    const PROXY: c_int = 10004;
    const WRITEFUNCTION: c_int = 20011;
    const POSTFIELDS: c_int = 10015;
    const HTTPHEADER: c_int = 10023;
    const HEADERDATA: c_int = 10029;
    const CUSTOMREQUEST: c_int = 10036;
    const NOPROGRESS: c_int = 43;
    const NOBODY: c_int = 44;
    const FOLLOWLOCATION: c_int = 52;
    const XFERINFODATA: c_int = 10057;
    const POSTFIELDSIZE: c_int = 60;
    const SSL_VERIFYPEER: c_int = 64;
    const CAINFO: c_int = 10065;
    const HEADERFUNCTION: c_int = 20079;
    const SSL_VERIFYHOST: c_int = 81;
    const NOSIGNAL: c_int = 99;
    const TIMEOUT_MS: c_int = 155;
    const HTTP_CONTENT_DECODING: c_int = 158;
    const PROTOCOLS: c_int = 181;
    const RESOLVE: c_int = 10203;
    const XFERINFOFUNCTION: c_int = 20219;
    const REQUEST_TARGET: c_int = 10266;

    struct Easy(*mut c_void);
    impl Drop for Easy {
        fn drop(&mut self) { unsafe { curl_easy_cleanup(self.0) }; }
    }

    impl Easy {
        fn new() -> Result<Self, ()> {
            static INIT: LazyLock<bool> = LazyLock::new(|| unsafe { curl_global_init(3) == 0 });
            if !*INIT {
                return Err(());
            }
            let ptr = unsafe { curl_easy_init() };
            if ptr.is_null() { Err(()) } else { Ok(Self(ptr)) }
        }

        fn number(&self, option: c_int, value: c_long) -> Result<(), ()> {
            (unsafe { curl_easy_setopt(self.0, option, value) } == 0).then_some(()).ok_or(())
        }

        fn ptr(&self, option: c_int, value: *const c_void) -> Result<(), ()> {
            (unsafe { curl_easy_setopt(self.0, option, value) } == 0).then_some(()).ok_or(())
        }

        fn str(&self, option: c_int, value: &CStr) -> Result<(), ()> { self.ptr(option, value.as_ptr().cast()) }

        fn data_callback(&self, option: c_int, f: unsafe extern "C" fn(*const u8, usize, usize, *mut c_void) -> usize) -> Result<(), ()> {
            (unsafe { curl_easy_setopt(self.0, option, f) } == 0).then_some(()).ok_or(())
        }
    }

    #[derive(Default)]
    struct List(*mut c_void);
    impl List {
        fn append(&mut self, value: &CStr) -> Result<(), ()> {
            let ptr = unsafe { curl_slist_append(self.0, value.as_ptr()) };
            if ptr.is_null() { return Err(()); }
            self.0 = ptr;
            Ok(())
        }
    }
    impl Drop for List {
        fn drop(&mut self) { unsafe { curl_slist_free_all(self.0) }; }
    }

    struct State<'a> {
        transfer: &'a mut Transfer,
        header_budget: usize,
        status: Option<u16>,
        headers: Headers,
        head_sent: bool,
    }

    impl State<'_> {
        fn header(&mut self, bytes: &[u8]) -> Result<(), ()> {
            self.header_budget = self.header_budget.checked_sub(bytes.len()).ok_or(())?;
            if self.head_sent { return Ok(()); } // Chunked trailers are not response headers.
            let line = bytes.strip_suffix(b"\n").ok_or(())?;
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            let line = String::from_utf8_lossy(line);
            if line.is_empty() {
                let code = self.status.take().ok_or(())?;
                if code == 101 { return Err(()); }
                if code < 200 { self.headers.clear(); return Ok(()); }
                self.transfer.head(code, std::mem::take(&mut self.headers))?;
                self.head_sent = true;
            } else if self.status.is_none() {
                self.status = Some(status(&line).ok_or(())?);
            } else {
                add_response_header(&mut self.headers, &line)?;
            }
            Ok(())
        }

        fn body(&mut self, bytes: &[u8]) -> Result<(), ()> {
            if !self.head_sent || bytes.len() > CHUNK_BYTES { return Err(()); }
            self.transfer.account(bytes.len())?;
            if !bytes.is_empty() { self.transfer.put(Event::Chunk(bytes.to_vec()))?; }
            Ok(())
        }
    }

    // libcurl invokes callbacks synchronously from the easy handle's worker thread. The backing
    // body and lists and this state outlive the handle, including cleanup on an error.
    unsafe fn data_callback(ptr: *const u8, size: usize, count: usize, data: *mut c_void,
        consume: impl FnOnce(&mut State<'_>, &[u8]) -> Result<(), ()>) -> usize
    {
        let Some(len) = size.checked_mul(count).filter(|&len| len != 0) else { return 0; };
        let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
        let state = unsafe { &mut *data.cast::<State<'_>>() };
        if consume(state, bytes).is_ok() { len } else { 0 }
    }

    unsafe extern "C" fn header(ptr: *const u8, size: usize, count: usize, data: *mut c_void) -> usize {
        unsafe { data_callback(ptr, size, count, data, |state, bytes| state.header(bytes)) }
    }

    unsafe extern "C" fn body(ptr: *const u8, size: usize, count: usize, data: *mut c_void) -> usize {
        unsafe { data_callback(ptr, size, count, data, |state, bytes| state.body(bytes)) }
    }

    unsafe extern "C" fn progress(data: *mut c_void, _: i64, _: i64, _: i64, _: i64) -> c_int {
        let state = unsafe { &*data.cast::<State<'_>>() };
        state.transfer.remaining().is_none().into()
    }

    fn ca_file() -> Option<CString> {
        use std::os::unix::ffi::OsStrExt;
        let env = std::env::var_os("SSL_CERT_FILE").filter(|p| !p.is_empty());
        if let Some(path) = env {
            return CString::new(path.as_bytes()).ok();
        }
        let system = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];
        system.into_iter().chain(option_env!("EDWIN_CA_BUNDLE"))
            .find(|path| std::path::Path::new(path).is_file()).and_then(|path| CString::new(path).ok())
    }

    pub(super) fn perform(request: Request, transfer: &mut Transfer) -> Result<(), ()> {
        let mut headers = List::default();
        for (name, value) in &request.headers {
            let line = if value.is_empty() { format!("{name};") } else { format!("{name}: {value}") };
            headers.append(&CString::new(line).map_err(|_| ())?)?;
        }
        if !request.headers.contains_key("content-type") { headers.append(c"Content-Type:")?; }
        if !request.headers.contains_key("accept") { headers.append(c"Accept:")?; }
        headers.append(c"Expect:")?;
        let mut resolve = List::default();
        if request.url.host() == "localhost" {
            resolve.append(&CString::new(format!("localhost:{}:127.0.0.1", request.url.port())).map_err(|_| ())?)?;
        }
        let mut state = State { transfer, header_budget: HEADER_BYTES, status: None, headers: Headers::new(), head_sent: false };
        let data: *mut State<'_> = &mut state;
        let easy = Easy::new()?;
        easy.str(URL, &CString::new(request.url.text.as_str()).map_err(|_| ())?)?;
        easy.str(REQUEST_TARGET, &CString::new(request.url.target()).map_err(|_| ())?)?;
        easy.str(CUSTOMREQUEST, &CString::new(request.method.as_str()).map_err(|_| ())?)?;
        // Explicitly turn off proxy environment variables, redirects, and content decoding.
        easy.str(PROXY, c"")?;
        easy.number(PROTOCOLS, 3)?; // CURLPROTO_HTTP | CURLPROTO_HTTPS
        easy.number(FOLLOWLOCATION, 0)?;
        easy.number(HTTP_CONTENT_DECODING, 0)?;
        easy.number(NOSIGNAL, 1)?;
        easy.number(SSL_VERIFYPEER, 1)?;
        easy.number(SSL_VERIFYHOST, 2)?;
        if request.url.secure {
            if let Some(ca) = ca_file() { easy.str(CAINFO, &ca)?; }
        }
        if !resolve.0.is_null() { easy.ptr(RESOLVE, resolve.0)?; }
        easy.ptr(HTTPHEADER, headers.0)?;
        if request.method.eq_ignore_ascii_case("HEAD") {
            easy.number(NOBODY, 1)?;
        } else if !request.body.is_empty() || request.method.eq_ignore_ascii_case("POST") {
            easy.number(POSTFIELDSIZE, request.body.len() as c_long)?;
            let data = if request.body.is_empty() { c"".as_ptr().cast() } else { request.body.as_ptr() };
            easy.ptr(POSTFIELDS, data.cast())?;
        }
        easy.data_callback(HEADERFUNCTION, header)?;
        easy.ptr(HEADERDATA, data.cast())?;
        easy.data_callback(WRITEFUNCTION, body)?;
        easy.ptr(WRITEDATA, data.cast())?;
        easy.ptr(XFERINFODATA, data.cast())?;
        let progress: unsafe extern "C" fn(*mut c_void, i64, i64, i64, i64) -> c_int = progress;
        if unsafe { curl_easy_setopt(easy.0, XFERINFOFUNCTION, progress) } != 0 { return Err(()); }
        easy.number(NOPROGRESS, 0)?;
        let remaining = unsafe { &*data }.transfer.remaining().ok_or(())?;
        easy.number(TIMEOUT_MS, remaining.as_millis().max(1) as c_long)?;
        let ok = unsafe { curl_easy_perform(easy.0) } == 0;
        drop(easy);
        (ok && state.head_sent && state.transfer.remaining().is_some()).then_some(()).ok_or(())
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_IO_PENDING};
    use windows_sys::Win32::Networking::WinHttp::*;

    struct Handle(*mut c_void);
    impl Handle {
        fn new(ptr: *mut c_void) -> Result<Self, ()> {
            if ptr.is_null() { Err(()) } else { Ok(Self(ptr)) }
        }
    }
    impl Drop for Handle {
        fn drop(&mut self) { unsafe { WinHttpCloseHandle(self.0) }; }
    }

    type Notices = mpsc::Sender<(u32, u32)>;
    const FLAGS: u32 = WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING | WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE
        | WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE | WINHTTP_CALLBACK_STATUS_READ_COMPLETE | WINHTTP_CALLBACK_STATUS_DATA_AVAILABLE
        | WINHTTP_CALLBACK_STATUS_REQUEST_ERROR;

    unsafe extern "system" fn notice(_: *mut c_void, context: usize, state: u32, info: *mut c_void, mut len: u32) {
        if context == 0 { return; }
        let ptr = context as *mut Notices;
        if state == WINHTTP_CALLBACK_STATUS_DATA_AVAILABLE {
            if info.is_null() || len != 4 { return; }
            len = unsafe { *info.cast::<u32>() };
        }
        if state == WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING {
            // WinHTTP guarantees this is the last callback and all request buffers are free to
            // release at this point. It now owns and drops the callback context exactly once.
            let notices = unsafe { Box::from_raw(ptr) };
            let _ = notices.send((state, len));
        } else {
            let _ = unsafe { &*ptr }.send((state, len));
        }
    }

    struct AsyncRequest {
        handle: Option<Handle>,
        notices: mpsc::Receiver<(u32, u32)>,
        context: usize,
    }

    impl AsyncRequest {
        fn new(handle: Handle) -> Result<Self, ()> {
            let (tx, notices) = mpsc::channel();
            let context = Box::into_raw(Box::new(tx)) as usize;
            let ok = option(handle.0, WINHTTP_OPTION_CONTEXT_VALUE, &context).and_then(|()| {
                let old = unsafe { WinHttpSetStatusCallback(handle.0, Some(notice), FLAGS, 0) };
                if old.is_some_and(|f| f as usize == usize::MAX) { Err(()) } else { Ok(()) }
            });
            if ok.is_err() {
                drop(unsafe { Box::from_raw(context as *mut Notices) });
                return Err(());
            }
            Ok(Self { handle: Some(handle), notices, context })
        }

        fn ptr(&self) -> *mut c_void { self.handle.as_ref().unwrap().0 }

        fn wait(&self, expected: u32, transfer: &Transfer) -> Result<u32, ()> {
            loop {
                let remaining = transfer.remaining().ok_or(())?;
                match self.notices.recv_timeout(remaining.min(Duration::from_millis(20))) {
                    Ok((state, len)) if state == expected => return Ok(len),
                    Err(mpsc::RecvTimeoutError::Timeout) => (),
                    _ => return Err(()),
                }
            }
        }
    }

    impl Drop for AsyncRequest {
        fn drop(&mut self) {
            drop(self.handle.take());
            while let Ok((state, _)) = self.notices.recv() {
                if state == WINHTTP_CALLBACK_STATUS_HANDLE_CLOSING { break; }
            }
        }
    }

    fn option<T>(handle: *mut c_void, name: u32, value: &T) -> Result<(), ()> {
        let size = std::mem::size_of::<T>() as u32;
        (unsafe { WinHttpSetOption(handle, name, (value as *const T).cast(), size) } != 0).then_some(()).ok_or(())
    }

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain([0]).collect() }

    fn begun(ok: i32) -> Result<(), ()> {
        (ok != 0 || unsafe { GetLastError() } == ERROR_IO_PENDING).then_some(()).ok_or(())
    }

    fn response_headers(handle: *mut c_void) -> Result<(u16, Headers), ()> {
        let mut bytes = 0;
        unsafe { WinHttpQueryHeaders(handle, WINHTTP_QUERY_RAW_HEADERS_CRLF, null(), null_mut(), &mut bytes, null_mut()) };
        if bytes == 0 || bytes as usize > HEADER_BYTES * 2 { return Err(()); }
        let mut raw = vec![0u16; (bytes as usize).div_ceil(2)];
        let ok = unsafe { WinHttpQueryHeaders(handle, WINHTTP_QUERY_RAW_HEADERS_CRLF, null(), raw.as_mut_ptr().cast(), &mut bytes, null_mut()) };
        if ok == 0 { return Err(()); }
        let len = raw.iter().position(|&ch| ch == 0).unwrap_or(raw.len());
        let header_string = String::from_utf16_lossy(&raw[..len]);
        if header_string.len() > HEADER_BYTES { return Err(()); }
        let mut lines = header_string.split("\r\n");
        let code = status(lines.next().ok_or(())?).filter(|&code| code >= 200).ok_or(())?;
        let mut headers = Headers::new();
        for line in lines.take_while(|line| !line.is_empty()) { add_response_header(&mut headers, line)?; }
        Ok((code, headers))
    }

    pub(super) fn perform(request: Request, transfer: &mut Transfer) -> Result<(), ()> {
        let session = Handle::new(unsafe { WinHttpOpen(null(), WINHTTP_ACCESS_TYPE_NO_PROXY, null(), null(), WINHTTP_FLAG_ASYNC) })?;
        let timeout = transfer.remaining().ok_or(())?.as_millis().max(1) as i32;
        if unsafe { WinHttpSetTimeouts(session.0, timeout, timeout, timeout, timeout) } == 0 { return Err(()); }
        let host = wide(request.url.host());
        let connection = Handle::new(unsafe { WinHttpConnect(session.0, host.as_ptr(), request.url.port(), 0) })?;
        let flags = WINHTTP_FLAG_ESCAPE_DISABLE | WINHTTP_FLAG_ESCAPE_DISABLE_QUERY
            | if request.url.secure { WINHTTP_FLAG_SECURE } else { 0 };
        let handle = Handle::new(unsafe { WinHttpOpenRequest(connection.0, wide(&request.method).as_ptr(),
            wide(request.url.target()).as_ptr(), null(), null(), null(), flags) })?;
        option(handle.0, WINHTTP_OPTION_DISABLE_FEATURE, &(WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_AUTHENTICATION))?;
        option(handle.0, WINHTTP_OPTION_MAX_RESPONSE_HEADER_SIZE, &(HEADER_BYTES as u32))?;
        if request.url.host() == "localhost" {
            // Override only the resolution name. Keep the configured Host, TLS SNI, and system
            // certificate/hostname verification. Fail closed if the OS rejects the override.
            let address = wide("127.0.0.1");
            if unsafe { WinHttpSetOption(handle.0, WINHTTP_OPTION_RESOLUTION_HOSTNAME, address.as_ptr().cast(), (address.len() * 2) as u32) } == 0 {
                return Err(());
            }
        }
        let mut headers = Vec::new();
        for (name, value) in &request.headers {
            headers.extend(name.encode_utf16());
            headers.extend(": ".encode_utf16());
            headers.extend(value.encode_utf16());
            headers.extend("\r\n".encode_utf16());
        }
        // Drop order matters: WinHTTP retains the body and the most recent read buffer until
        // HANDLE_CLOSING even when cancellation interrupts a wait.
        let mut buffer = Vec::<u8>::with_capacity(CHUNK_BYTES);
        let handle = AsyncRequest::new(handle)?;
        let body_len = request.body.len() as u32;
        let header_data = if headers.is_empty() { null() } else { headers.as_ptr() };
        let body_data = if body_len == 0 { null() } else { request.body.as_ptr().cast() };
        begun(unsafe { WinHttpSendRequest(handle.ptr(), header_data, headers.len() as u32,
            body_data, body_len, body_len, handle.context) })?;
        handle.wait(WINHTTP_CALLBACK_STATUS_SENDREQUEST_COMPLETE, transfer)?;
        begun(unsafe { WinHttpReceiveResponse(handle.ptr(), null_mut()) })?;
        handle.wait(WINHTTP_CALLBACK_STATUS_HEADERS_AVAILABLE, transfer)?;
        let (status, headers) = response_headers(handle.ptr())?;
        transfer.head(status, headers)?;
        loop {
            // Read only what is currently available; a full-sized read can otherwise wait
            // for more data while a streaming provider is between events.
            begun(unsafe { WinHttpQueryDataAvailable(handle.ptr(), null_mut()) })?;
            let available = handle.wait(WINHTTP_CALLBACK_STATUS_DATA_AVAILABLE, transfer)?;
            let size = if available == 0 { CHUNK_BYTES as u32 } else { available.min(CHUNK_BYTES as u32) };
            begun(unsafe { WinHttpReadData(handle.ptr(), buffer.as_mut_ptr().cast(), size, null_mut()) })?;
            let len = handle.wait(WINHTTP_CALLBACK_STATUS_READ_COMPLETE, transfer)? as usize;
            if len == 0 { break; }
            if len > size as usize { return Err(()); }
            transfer.account(len)?;
            // READ_COMPLETE means WinHTTP has initialized these bytes and stopped writing.
            unsafe { buffer.set_len(len) };
            transfer.put(Event::Chunk(std::mem::replace(&mut buffer, Vec::with_capacity(CHUNK_BYTES))))?;
        }
        transfer.remaining().map(|_| ()).ok_or(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};

    #[test]
    fn canonicalizes_without_reinterpreting_authority() {
        let url = Url::parse("HTTPS://EXAMPLE.org:00443/a//b/../%2E/c%2fd?access=%2F").unwrap();
        assert_eq!(url.origin(), "https://example.org");
        assert_eq!(url.host(), "example.org");
        assert_eq!(url.target(), "/a//c%2fd?access=%2F");
        assert_eq!(url.port(), 443);
        let url = Url::parse("http://[0:0:0:0:0:0:0:1]:8080?").unwrap();
        assert!(url.loopback());
        assert_eq!(url.text, "http://[::1]:8080/?");
        for url in [
            "http://user@example.org", "http://@example.org", "http://127.1", "http://0127.0.0.1",
            "http://0x7f000001", "http://2130706433", "http://local%68ost", "http://localhost.",
            "http://[::1%25en0]", "http:///localhost", "http://localhost\\@evil.invalid", "http://localhost:0",
            "http://localhost/#", "http://localhost/foo%2", "http://localhost/a b", "file:///etc/passwd",
        ] {
            assert!(Url::parse(url).is_none(), "{url}");
        }
    }

    fn next_event(id: u32) -> Event {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(event) = poll(id) {
                return event;
            }
            assert!(Instant::now() < until, "no HTTP event");
            thread::sleep(Duration::from_millis(2));
        }
    }

    fn socket(listener: TcpListener) -> BufReader<TcpStream> {
        let stream = listener.accept().unwrap().0;
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        BufReader::new(stream)
    }

    fn read_head(stream: &mut BufReader<TcpStream>) -> String {
        let mut head = String::new();
        loop {
            let start = head.len();
            assert_ne!(stream.read_line(&mut head).unwrap(), 0);
            if &head[start..] == "\r\n" {
                return head;
            }
        }
    }

    #[test]
    fn streams_raw_hop_without_following_redirect() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (resume, wait) = mpsc::channel();
        let server = thread::spawn(move || {
            let mut stream = socket(listener);
            let headers = read_head(&mut stream).to_ascii_lowercase();
            assert!(headers.starts_with("post /stream%2f?value=abc http/1.1\r\n"));
            assert!(headers.contains(&format!("\r\nhost: localhost:{port}\r\n")));
            assert!(headers.contains("\r\nx-test: harmless\r\n"));
            let mut body = [0; 4];
            stream.read_exact(&mut body).unwrap();
            assert_eq!(&body, b"a\0b!");
            stream.get_mut().write_all(b"HTTP/1.1 302 Found\r\nLocation: /not-followed\r\n\
                X-List: a\r\nX-List: b\r\nContent-Length: 4\r\nConnection: close\r\n\r\nab").unwrap();
            wait.recv_timeout(Duration::from_secs(5)).unwrap();
            stream.get_mut().write_all(b"\xffd").unwrap();
        });
        let id = start(Request {
            url: Url::parse(&format!("http://LOCALHOST:{port}/stream%2f?value=abc")).unwrap(),
            method: "POST".into(),
            headers: Headers::from([("x-test".into(), "harmless".into())]),
            body: "a\0b!".into(),
            deadline: Instant::now() + Duration::from_secs(5),
            max_bytes: 4,
        }).unwrap();
        let Event::Head(code, headers) = next_event(id) else { panic!("body or end before headers") };
        assert_eq!(code, 302);
        assert_eq!(headers["location"], "/not-followed");
        assert_eq!(headers["x-list"], "a, b");
        let mut body = Vec::new();
        while body.len() < 2 {
            let Event::Chunk(bytes) = next_event(id) else { panic!("stream did not return the partial body") };
            body.extend(bytes);
        }
        assert_eq!(&body, b"ab");
        resume.send(()).unwrap();
        loop {
            match next_event(id) {
                Event::Chunk(bytes) => body.extend(bytes),
                Event::End(false) => break,
                _ => panic!("stream did not finish"),
            }
        }
        assert_eq!(&body, b"ab\xffd");
        assert!(poll(id).is_none());
        server.join().unwrap();
    }

    #[test]
    fn caps_raw_response_size() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut stream = socket(listener);
            read_head(&mut stream);
            stream.get_mut().write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc").unwrap();
        });
        let id = start(Request {
            url: Url::parse(&format!("http://{addr}")).unwrap(),
            method: "GET".into(),
            headers: Headers::new(),
            body: String::new(),
            deadline: Instant::now() + Duration::from_secs(5),
            max_bytes: 2,
        }).unwrap();
        assert!(matches!(next_event(id), Event::Head(200, _)));
        let mut seen = 0;
        loop {
            match next_event(id) {
                Event::Chunk(bytes) => { seen += bytes.len(); assert!(seen <= 2); }
                Event::End(true) => break,
                _ => panic!("oversize response succeeded"),
            }
        }
        assert!(poll(id).is_none());
        server.join().unwrap();
    }

    #[test]
    fn cancellation_closes_an_incomplete_response() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut stream = socket(listener);
            read_head(&mut stream);
            stream.get_mut().write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n").unwrap();
            // Read through EINTR; only EOF or a reset proves the peer disconnected.
            match stream.read_exact(&mut [0]) {
                Err(e) if matches!(e.kind(), std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::ConnectionReset) => (),
                other => panic!("HTTP client did not close on cancellation: {other:?}"),
            }
        });
        let id = start(Request {
            url: Url::parse(&format!("http://{addr}")).unwrap(),
            method: "GET".into(),
            headers: Headers::new(),
            body: String::new(),
            deadline: Instant::now() + Duration::from_secs(20),
            max_bytes: 4,
        }).unwrap();
        assert!(matches!(next_event(id), Event::Head(200, _)));
        cancel(id);
        assert!(poll(id).is_none());
        server.join().unwrap();
    }
}
