//! V8 bridge for the standalone module manager. Only bounded local lookup runs on the editor thread.
use crate::module_manager::{self, Job};
use crate::natives::{arg_str, module_management_local, ret_str, throw};
use std::cell::RefCell;
use std::io::{self, BufRead, Read};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};

type Reply = Result<String, String>;
struct Running {
    id: u32,
    job: Arc<Job>,
    reply: mpsc::Receiver<Reply>,
    worker: JoinHandle<()>,
    reading_stdin: bool,
}
#[derive(Default)]
struct Jobs {
    next: u32,
    running: Option<Running>,
}
thread_local! {
    static JOBS: RefCell<Jobs> = RefCell::new(Jobs::default());
}

pub(crate) struct ModuleRuntime;
impl Drop for ModuleRuntime {
    fn drop(&mut self) {
        if let Some(running) = JOBS.with(|j| j.borrow_mut().running.take()) {
            running.job.cancel();
            // Wait for any payload staging and curl process to be cleaned up before Edwin exits.
            // The CLI's stdin reader has no resources to clean up and may still be blocked in read.
            if !running.reading_stdin {
                let _ = running.worker.join();
            }
        }
    }
}

fn approve_on_stdin() -> Reply {
    let mut line = Vec::new();
    io::stdin().lock().take(32).read_until(b'\n', &mut line)
        .map_err(|e| format!("Cannot read module approval: {e}"))?;
    let yes = line.len() < 32 && std::str::from_utf8(&line).is_ok_and(|s| s.trim() == "yes");
    Ok(yes.to_string())
}

// JSON schemas and IO errors can interpolate attacker-controlled names. Preserve readable
// diagnostics, but never return terminal controls, line breaks, or directional overrides.
pub(crate) fn diagnostic(text: &str) -> String {
    use std::fmt::Write;
    let mut safe = String::with_capacity(text.len());
    for c in text.chars() {
        if c.is_control() || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
            write!(safe, "\\u{:04x}", c as u32).unwrap();
        } else {
            safe.push(c);
        }
    }
    safe
}

pub(crate) fn start(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    if !module_management_local() {
        return throw(scope, "Module management is only available in standalone desktop Edwin");
    }
    let input = arg_str(scope, &args, 0);
    let result: Result<u32, String> = JOBS.with(|jobs| {
        let mut jobs = jobs.borrow_mut();
        if jobs.running.is_some() {
            return Err("A module operation is already running".into());
        }
        let reading_stdin = input == r#"{"action":"confirm-cli"}"#;
        let (send, reply) = mpsc::channel();
        let job = Arc::new(Job::default());
        let worker_job = Arc::clone(&job);
        let worker = thread::Builder::new().name("edwin-modules".into()).spawn(move || {
            let reply = if reading_stdin { approve_on_stdin() } else { module_manager::run(&input, &worker_job) };
            let _ = send.send(reply);
        }).map_err(|e| format!("Cannot start module operation: {e}"))?;
        jobs.next = jobs.next.wrapping_add(1);
        let id = jobs.next;
        jobs.running = Some(Running { id, job, reply, worker, reading_stdin });
        Ok(id)
    });
    match result {
        Ok(id) => rv.set(v8::Integer::new_from_unsigned(scope, id).into()),
        Err(error) => throw(scope, &diagnostic(&error)),
    }
}

pub(crate) fn poll(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let id = args.get(0).uint32_value(scope);
    let result: Result<Option<String>, String> = JOBS.with(|jobs| {
        let mut jobs = jobs.borrow_mut();
        let running = jobs.running.as_ref().filter(|r| Some(r.id) == id).ok_or("No such module operation")?;
        let result = match running.reply.try_recv() {
            Ok(reply) => reply,
            Err(mpsc::TryRecvError::Empty) => return Ok(None),
            Err(mpsc::TryRecvError::Disconnected) => Err("Module operation stopped unexpectedly".into()),
        };
        jobs.running = None;
        result.map(Some)
    });
    match result {
        Ok(Some(text)) => ret_str(scope, &mut rv, &text),
        Ok(None) => rv.set_null(),
        Err(error) => throw(scope, &diagnostic(&error)),
    }
}

pub(crate) fn cancel(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let id = args.get(0).uint32_value(scope);
    let accepted = JOBS.with(|jobs| {
        jobs.borrow().running.as_ref().is_some_and(|r| Some(r.id) == id && r.job.cancel())
    });
    rv.set(v8::Boolean::new(scope, accepted).into());
}

pub(crate) fn installed_dir(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let name = arg_str(scope, &args, 0);
    match module_manager::installed_path(&name) {
        Ok(Some(path)) => match path.to_str() {
            Some(p) => ret_str(scope, &mut rv, p),
            None => throw(scope, "The user module directory is not UTF-8"),
        },
        Ok(None) => rv.set_null(),
        Err(error) => throw(scope, &diagnostic(&error)),
    }
}
