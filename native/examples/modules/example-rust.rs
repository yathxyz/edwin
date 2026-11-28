//! Standalone cdylib; build with rustc --edition=2021 --crate-type cdylib -C panic=unwind.
//! The repr(C) table mirrors native/include/edwin-module.h without a binding generator.

use std::cell::Cell;
use std::ffi::{c_char, c_int, c_void, CStr};
use std::mem::size_of;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::slice;
use std::sync::atomic::{AtomicUsize, Ordering};

type Value = u64;
type Primitive = unsafe extern "C" fn(*mut Env, usize, *const Value, *mut c_void) -> Value;
type Finalizer = unsafe extern "C" fn(*mut c_void);

#[repr(C)]
pub struct Env {
    size: usize,
    abi_version: u32,
    private_data: *mut c_void,
    make_integer: unsafe extern "C" fn(*mut Env, i64) -> Value,
    get_integer: unsafe extern "C" fn(*mut Env, Value, *mut i64) -> c_int,
    make_float: unsafe extern "C" fn(*mut Env, f64) -> Value,
    get_float: unsafe extern "C" fn(*mut Env, Value, *mut f64) -> c_int,
    make_boolean: unsafe extern "C" fn(*mut Env, c_int) -> Value,
    get_boolean: unsafe extern "C" fn(*mut Env, Value, *mut c_int) -> c_int,
    make_string: unsafe extern "C" fn(*mut Env, *const c_char, usize) -> Value,
    copy_string: unsafe extern "C" fn(*mut Env, Value, *mut c_char, usize) -> usize,
    intern: unsafe extern "C" fn(*mut Env, *const c_char, usize) -> Value,
    symbol_name: unsafe extern "C" fn(*mut Env, Value, *mut c_char, usize) -> usize,
    nil: unsafe extern "C" fn(*mut Env) -> Value,
    is_nil: unsafe extern "C" fn(*mut Env, Value) -> c_int,
    cons: unsafe extern "C" fn(*mut Env, Value, Value) -> Value,
    car: unsafe extern "C" fn(*mut Env, Value) -> Value,
    cdr: unsafe extern "C" fn(*mut Env, Value) -> Value,
    make_vector: unsafe extern "C" fn(*mut Env, usize, *const Value) -> Value,
    vector_length: unsafe extern "C" fn(*mut Env, Value) -> usize,
    vector_ref: unsafe extern "C" fn(*mut Env, Value, usize) -> Value,
    make_user_ptr: unsafe extern "C" fn(*mut Env, *mut c_void, Option<Finalizer>) -> Value,
    get_user_ptr: unsafe extern "C" fn(*mut Env, Value, *mut *mut c_void) -> c_int,
    funcall: unsafe extern "C" fn(*mut Env, Value, usize, *const Value) -> Value,
    signal_error: unsafe extern "C" fn(*mut Env, *const c_char),
    define_primitive: unsafe extern "C" fn(
        *mut Env,
        *const c_char,
        i32,
        i32,
        *const c_char,
        Primitive,
        *mut c_void,
    ) -> c_int,
    make_global_ref: unsafe extern "C" fn(*mut Env, Value) -> Value,
    free_global_ref: unsafe extern "C" fn(*mut Env, Value),
}

#[allow(non_upper_case_globals)]
#[no_mangle]
pub static edwin_module_abi_version: u32 = 1;

// Do not let a Rust panic cross into the host. The host turns this signal into
// a Scheme condition after the callback (or module entry point) returns.
fn guarded<T>(env: *mut Env, failure: T, f: impl FnOnce() -> T) -> T {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(value) => value,
        Err(_) => {
            unsafe { ((*env).signal_error)(env, c"example-rust: Rust panic".as_ptr()) };
            failure
        }
    }
}

unsafe fn callback(
    env: *mut Env,
    argc: usize,
    argv: *const Value,
    f: impl FnOnce(&[Value]) -> Value,
) -> Value {
    guarded(env, 0, || {
        // The host may pass NULL rather than an array when argc is zero.
        let args = if argc == 0 {
            &[]
        } else {
            unsafe { slice::from_raw_parts(argv, argc) }
        };
        f(args)
    })
}

unsafe extern "C" fn buffer_words(env: *mut Env, _: usize, _: *const Value, _: *mut c_void) -> Value {
    guarded(env, 0, || unsafe {
        let name = b"buffer-string";
        let symbol = ((*env).intern)(env, name.as_ptr().cast(), name.len());
        let text = ((*env).funcall)(env, symbol, 0, ptr::null());
        let len = ((*env).copy_string)(env, text, ptr::null_mut(), 0);
        if len == usize::MAX {
            return 0;
        }
        let mut bytes = Vec::with_capacity(len);
        if ((*env).copy_string)(env, text, bytes.spare_capacity_mut().as_mut_ptr().cast(), len) != len {
            return 0;
        }
        // The ABI writes exactly len bytes of UTF-8.
        bytes.set_len(len);
        let words = std::str::from_utf8(&bytes).unwrap().split_whitespace().count();
        ((*env).make_integer)(env, words as i64)
    })
}

struct Counter {
    current: Cell<i64>,
    saved: Cell<Value>,
    last_local: Cell<Value>,
}

static FINALIZED: AtomicUsize = AtomicUsize::new(0);

unsafe extern "C" fn finalize_counter(data: *mut c_void) {
    // Finalizers have no env and must likewise not unwind through C.
    let _ = catch_unwind(AssertUnwindSafe(|| {
        unsafe { drop(Box::from_raw(data.cast::<Counter>())) };
        FINALIZED.fetch_add(1, Ordering::Relaxed);
    }));
}

unsafe extern "C" fn make_counter(
    env: *mut Env,
    argc: usize,
    argv: *const Value,
    _: *mut c_void,
) -> Value {
    unsafe {
        callback(env, argc, argv, |args| {
            let mut current = 0;
            if ((*env).get_integer)(env, args[0], &mut current) == 0 {
                return 0;
            }
            let data = Box::into_raw(Box::new(Counter {
                current: Cell::new(current),
                saved: Cell::new(0),
                last_local: Cell::new(0),
            }));
            let value = ((*env).make_user_ptr)(env, data.cast(), Some(finalize_counter));
            if value == 0 {
                // Ownership transfers only if the host makes the user pointer.
                drop(Box::from_raw(data));
            }
            value
        })
    }
}

unsafe fn with_counter(
    env: *mut Env,
    argc: usize,
    argv: *const Value,
    f: impl FnOnce(&Counter, &[Value]) -> Value,
) -> Value {
    unsafe {
        callback(env, argc, argv, |args| {
            let mut data = ptr::null_mut();
            if ((*env).get_user_ptr)(env, args[0], &mut data) == 0 {
                return 0;
            }
            // The host checks ownership. Counter is this module's only user-pointer type.
            f(&*data.cast::<Counter>(), args)
        })
    }
}

unsafe extern "C" fn counter_next(
    env: *mut Env,
    argc: usize,
    argv: *const Value,
    _: *mut c_void,
) -> Value {
    unsafe {
        with_counter(env, argc, argv, |counter, _| {
            let Some(next) = counter.current.get().checked_add(1) else {
                ((*env).signal_error)(env, c"example-rust-counter-next: counter overflow".as_ptr());
                return 0;
            };
            counter.current.set(next);
            ((*env).make_integer)(env, next)
        })
    }
}

unsafe extern "C" fn finalized_count(env: *mut Env, _: usize, _: *const Value, _: *mut c_void) -> Value {
    guarded(env, 0, || unsafe {
        ((*env).make_integer)(env, FINALIZED.load(Ordering::Relaxed) as i64)
    })
}

unsafe extern "C" fn save(env: *mut Env, argc: usize, argv: *const Value, _: *mut c_void) -> Value {
    unsafe {
        with_counter(env, argc, argv, |counter, args| {
            let global = ((*env).make_global_ref)(env, args[1]);
            if global == 0 {
                return 0;
            }
            let old = counter.saved.replace(global);
            if old != 0 {
                ((*env).free_global_ref)(env, old);
            }
            counter.last_local.set(args[1]);
            ((*env).nil)(env)
        })
    }
}

unsafe extern "C" fn saved(env: *mut Env, argc: usize, argv: *const Value, _: *mut c_void) -> Value {
    unsafe {
        with_counter(env, argc, argv, |counter, _| {
            let value = counter.saved.get();
            if value == 0 {
                ((*env).nil)(env)
            } else {
                value
            }
        })
    }
}

unsafe extern "C" fn forget(env: *mut Env, argc: usize, argv: *const Value, _: *mut c_void) -> Value {
    unsafe {
        with_counter(env, argc, argv, |counter, _| {
            let old = counter.saved.replace(0);
            if old != 0 {
                ((*env).free_global_ref)(env, old);
            }
            ((*env).nil)(env)
        })
    }
}

unsafe extern "C" fn stale(env: *mut Env, argc: usize, argv: *const Value, _: *mut c_void) -> Value {
    unsafe { with_counter(env, argc, argv, |counter, _| counter.last_local.get()) }
}

unsafe extern "C" fn deliberate_panic(env: *mut Env, _: usize, _: *const Value, _: *mut c_void) -> Value {
    guarded(env, 0, || panic!("deliberate panic inside example-rust"))
}

/// # Safety
/// `env` must point to an Edwin ABI environment supplied for module initialization.
#[no_mangle]
pub unsafe extern "C" fn edwin_module_init(env: *mut Env) -> c_int {
    if env.is_null()
        || unsafe { (*env).size } < size_of::<Env>()
        || unsafe { (*env).abi_version } != edwin_module_abi_version
    {
        return 1;
    }
    let primitives: [(&CStr, i32, &CStr, Primitive); 9] = [
        (c"example-rust-buffer-words", 0, c"Count whitespace-delimited words in the current buffer.", buffer_words),
        (c"example-rust-make-counter", 1, c"Make an owned native counter starting at N.", make_counter),
        (c"example-rust-counter-next", 1, c"Increment COUNTER and return the new value.", counter_next),
        (c"example-rust-finalized-count", 0, c"Return how many example counters have been finalized.", finalized_count),
        (c"example-rust-save", 2, c"Save VALUE in a global reference attached to COUNTER; release it with example-rust-forget.", save),
        (c"example-rust-saved", 1, c"Return the value saved on COUNTER, or the empty list.", saved),
        (c"example-rust-forget", 1, c"Release COUNTER's saved global reference.", forget),
        (c"example-rust-stale", 1, c"Return a previous call's local handle, provoking an error.", stale),
        (c"example-rust-panic", 0, c"Panic inside Rust without unwinding into Edwin.", deliberate_panic),
    ];
    guarded(env, 1, || {
        for (name, arity, doc, callback) in primitives {
            if unsafe {
                ((*env).define_primitive)(
                    env, name.as_ptr(), arity, arity, doc.as_ptr(), callback, ptr::null_mut(),
                )
            } == 0
            {
                return 1;
            }
        }
        0
    })
}
