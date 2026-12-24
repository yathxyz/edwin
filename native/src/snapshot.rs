//! The startup snapshot: V8's heap after native/js/boot.ts has loaded the core and booted it with the shipped
//! Scheme. build.rs makes it with this code; main.rs restores it, then runs main.ts for this process.

use crate::natives;

/// V8 as edwin runs it: the evaluator's stack, and ICU's data for \p{...} classes. Making and restoring the
/// snapshot must use the same flags.
pub fn init_v8(icu: &'static [u8]) {
    let _ = v8::icu::set_common_data_74(icu);
    // No code is made from strings (eval, Function): the Scheme in a frame can be another machine's.
    // Embedded ICU has Unicode properties but no zone database. Use the OS
    // for Date's civil calendar, matching the zone reported by the host.
    v8::V8::set_flags_from_string("--stack-size=65536 --no-icu-timezone-data --disallow-code-generation-from-strings");
    let platform = v8::new_default_platform(0, false).make_shared();
    v8::V8::initialize_platform(platform);
    v8::V8::initialize();
}

#[cfg(test)]
pub(crate) fn on_v8<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> R {
    // Sibling test threads do not inherit the V8 initializer's protection-key permissions.
    type Job = Box<dyn FnOnce() + Send>;
    static JOBS: std::sync::LazyLock<std::sync::mpsc::Sender<Job>> = std::sync::LazyLock::new(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("v8".into())
            .stack_size(96 << 20)
            .spawn(move || {
                init_v8(&crate::ICU_DATA.0);
                natives::start_clock(std::time::Instant::now());
                for job in rx {
                    job();
                }
            })
            .unwrap();
        tx
    });
    let (tx, rx) = std::sync::mpsc::channel();
    let job = move || {
        let _ = tx.send(std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)));
    };
    JOBS.send(Box::new(job)).unwrap();
    match rx.recv().expect("the V8 thread stopped") {
        Ok(value) => value,
        Err(panic) => std::panic::resume_unwind(panic),
    }
}

#[allow(dead_code)] // build.rs calls it; the binary only restores
/// Run the snapshot's half of startup in a fresh isolate and serialize it: of the standalone editor, or of a frame
/// ATTACHED to edwind. Err names the source that threw.
pub fn create(attached: bool) -> Result<Vec<u8>, String> {
    let mut iso = v8::Isolate::snapshot_creator(Some(natives::external_refs()), None);
    let failed = (|| -> Result<(), String> {
        let scope = &mut v8::HandleScope::new(&mut iso);
        let context = v8::Context::new(scope, Default::default());
        let scope = &mut v8::ContextScope::new(scope, context);
        natives::install(scope, context);
        let run = |scope: &mut v8::HandleScope, code: &str| {
            let src = v8::String::new(scope, code).unwrap();
            v8::Script::compile(scope, src, None).and_then(|s| s.run(scope)).is_some()
        };
        if attached && !run(scope, "globalThis.EdBootAttach = true") {
            return Err("EdBootAttach was not set".into());
        }
        for name in [
            "native/prelude",
            "native/host-native",
            "native/term",
            "native/boot",
        ] {
            if !natives::run_source(scope, name) {
                return Err(format!("{name} failed while making the startup snapshot"));
            }
            scope.perform_microtask_checkpoint();
        }
        if attached {
            if !run(scope, "Ed.bootFrame()") {
                return Err("Ed.bootFrame failed while making the startup snapshot".into());
            }
            scope.perform_microtask_checkpoint();
        }
        // The editor reports a shipped file that fails or is missing and goes on. In the snapshot that would be
        // every start from this build. Only here: a cold start also loads the user's own libraries, which may fail.
        let src = "Ed.bootErrors.join('\\n')";
        let src = v8::String::new(scope, src).unwrap();
        let why = v8::Script::compile(scope, src, None)
            .and_then(|s| s.run(scope))
            .ok_or("reading the boot messages failed")?
            .to_rust_string_lossy(scope);
        if !why.is_empty() {
            return Err(why);
        }
        if !run(scope, "__native.freeze()") {
            return Err("freeze failed".into());
        }
        scope.set_default_context(context);
        Ok(())
    })();
    if let Err(e) = failed {
        // A snapshot creator may not be dropped without making its blob; this process is ending anyway.
        std::mem::forget(iso);
        return Err(e);
    }
    // Keep the booted editor state, but don't serialize V8's build-time function code.
    iso.create_blob(v8::FunctionCodeHandling::Clear)
        .map(|b| b.to_vec())
        .ok_or_else(|| "V8 made no snapshot".into())
}
