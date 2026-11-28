//! Native module ABI. Module code is trusted in-process code, not a sandbox.

use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr};
use std::io;
use std::mem::{self, MaybeUninit};
use std::path::{Path, PathBuf};
use std::ptr;
use std::rc::Rc;
use std::slice;
use std::sync::Mutex;

type Value = u64;
type Js<'s> = v8::Local<'s, v8::Value>;
type Primitive = unsafe extern "C" fn(*mut Env, usize, *const Value, *mut c_void) -> Value;
type Finalizer = unsafe extern "C" fn(*mut c_void);
type Init = unsafe extern "C" fn(*mut Env) -> c_int;

const ABI_VERSION: u32 = 1;
const SUFFIX: Option<&str> = if cfg!(target_os = "linux") {
    Some(".so")
} else if cfg!(windows) {
    Some(".dll")
} else {
    None
};

/// Must match native/include/edwin-module.h in size, order, and calling convention.
#[repr(C)]
struct Env {
    size: usize,
    abi_version: u32,
    private_data: *mut c_void,
    make_integer: extern "C" fn(*mut Env, i64) -> Value,
    get_integer: extern "C" fn(*mut Env, Value, *mut i64) -> c_int,
    make_float: extern "C" fn(*mut Env, f64) -> Value,
    get_float: extern "C" fn(*mut Env, Value, *mut f64) -> c_int,
    make_boolean: extern "C" fn(*mut Env, c_int) -> Value,
    get_boolean: extern "C" fn(*mut Env, Value, *mut c_int) -> c_int,
    make_string: extern "C" fn(*mut Env, *const c_char, usize) -> Value,
    copy_string: extern "C" fn(*mut Env, Value, *mut c_char, usize) -> usize,
    intern: extern "C" fn(*mut Env, *const c_char, usize) -> Value,
    symbol_name: extern "C" fn(*mut Env, Value, *mut c_char, usize) -> usize,
    nil: extern "C" fn(*mut Env) -> Value,
    is_nil: extern "C" fn(*mut Env, Value) -> c_int,
    cons: extern "C" fn(*mut Env, Value, Value) -> Value,
    car: extern "C" fn(*mut Env, Value) -> Value,
    cdr: extern "C" fn(*mut Env, Value) -> Value,
    make_vector: extern "C" fn(*mut Env, usize, *const Value) -> Value,
    vector_length: extern "C" fn(*mut Env, Value) -> usize,
    vector_ref: extern "C" fn(*mut Env, Value, usize) -> Value,
    make_user_ptr: extern "C" fn(*mut Env, *mut c_void, Option<Finalizer>) -> Value,
    get_user_ptr: extern "C" fn(*mut Env, Value, *mut *mut c_void) -> c_int,
    funcall: extern "C" fn(*mut Env, Value, usize, *const Value) -> Value,
    signal_error: extern "C" fn(*mut Env, *const c_char),
    define_primitive: extern "C" fn(
        *mut Env, *const c_char, i32, i32, *const c_char, Option<Primitive>, *mut c_void,
    ) -> c_int,
    make_global_ref: extern "C" fn(*mut Env, Value) -> Value,
    free_global_ref: extern "C" fn(*mut Env, Value),
}

const ENV: Env = Env {
    size: mem::size_of::<Env>(),
    abi_version: ABI_VERSION,
    private_data: ptr::null_mut(),
    make_integer,
    get_integer,
    make_float,
    get_float,
    make_boolean,
    get_boolean,
    make_string,
    copy_string,
    intern,
    symbol_name,
    nil,
    is_nil,
    cons,
    car,
    cdr,
    make_vector,
    vector_length,
    vector_ref,
    make_user_ptr,
    get_user_ptr,
    funcall,
    signal_error,
    define_primitive,
    make_global_ref,
    free_global_ref,
};

struct Library(*mut c_void);

#[cfg(target_os = "linux")]
impl Library {
    fn open(path: &Path) -> Result<Self, String> {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let path = CString::new(path.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
        // The path was checked and is absolute; the handle owns the loader reference.
        let handle = unsafe { libc::dlopen(path.as_ptr(), libc::RTLD_LOCAL | libc::RTLD_NOW) };
        if handle.is_null() {
            let error = unsafe { libc::dlerror() };
            Err(if error.is_null() {
                "dlopen failed".into()
            } else {
                unsafe { CStr::from_ptr(error) }.to_string_lossy().into_owned()
            })
        } else {
            Ok(Self(handle))
        }
    }

    fn symbol(&self, path: &Path, name: &CStr) -> Option<*mut c_void> {
        let symbol = unsafe { libc::dlsym(self.0, name.as_ptr()) };
        // dlsym also searches dependencies; only accept exports from this object.
        (!symbol.is_null() && self.owns_symbol(path, symbol)).then_some(symbol)
    }

    #[cfg(target_env = "gnu")]
    fn owns_symbol(&self, _path: &Path, symbol: *mut c_void) -> bool {
        const RTLD_DL_LINKMAP: c_int = 2; // glibc <dlfcn.h>, not exported by libc.
        let mut info = MaybeUninit::<libc::Dl_info>::uninit();
        let mut object: *mut c_void = ptr::null_mut();
        let mut owner: *mut c_void = ptr::null_mut();
        // Both calls write opaque link_map pointers. The opened handle keeps its object live.
        unsafe {
            libc::dlinfo(self.0, libc::RTLD_DI_LINKMAP, ptr::from_mut(&mut object).cast()) == 0
                && libc::dladdr1(symbol, info.as_mut_ptr(), &mut owner, RTLD_DL_LINKMAP) != 0
                && !owner.is_null()
                && object == owner
        }
    }

    #[cfg(not(target_env = "gnu"))]
    fn owns_symbol(&self, path: &Path, symbol: *mut c_void) -> bool {
        use std::ffi::OsStr;
        use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};

        let mut info = MaybeUninit::<libc::Dl_info>::uninit();
        let owner = unsafe {
            if libc::dladdr(symbol, info.as_mut_ptr()) == 0 {
                return false;
            }
            let name = info.assume_init().dli_fname;
            if name.is_null() {
                return false;
            }
            OsStr::from_bytes(CStr::from_ptr(name).to_bytes())
        };
        // Without dladdr1, compare filesystem identity so alternate spellings still match.
        match (std::fs::metadata(owner), path.metadata()) {
            (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
            _ => false,
        }
    }
}

#[cfg(windows)]
impl Library {
    fn open(path: &Path) -> Result<Self, String> {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::System::LibraryLoader::{
            LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
        };
        let path: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        // Search dependent DLLs only beside the requested DLL and in System32.
        let handle = unsafe {
            LoadLibraryExW(
                path.as_ptr(),
                ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        if handle.is_null() {
            Err(io::Error::last_os_error().to_string())
        } else {
            Ok(Self(handle))
        }
    }

    fn symbol(&self, _path: &Path, name: &CStr) -> Option<*mut c_void> {
        use windows_sys::Win32::System::LibraryLoader::{
            GetModuleHandleExW, GetProcAddress, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
            GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
        };
        unsafe {
            let symbol = GetProcAddress(self.0, name.as_ptr().cast())? as *mut c_void;
            let mut owner = ptr::null_mut();
            // Exclude forwarded exports, without acquiring another reference.
            let found = GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                symbol.cast(),
                &mut owner,
            );
            (found != 0 && owner == self.0).then_some(symbol)
        }
    }
}

#[cfg(not(any(target_os = "linux", windows)))]
impl Library {
    fn open(_path: &Path) -> Result<Self, String> {
        Err("native modules are not supported on this platform".into())
    }

    fn symbol(&self, _path: &Path, _name: &CStr) -> Option<*mut c_void> {
        None
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        // Only handles that never reached init are released.
        #[cfg(target_os = "linux")]
        unsafe {
            libc::dlclose(self.0);
        }
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::Foundation::FreeLibrary(self.0);
        }
    }
}

fn invalid_path(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

#[cfg(windows)]
fn check_local_path(path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Prefix};
    use windows_sys::Win32::{Storage::FileSystem::GetDriveTypeW, System::WindowsProgramming::DRIVE_REMOTE};

    let mut parts = path.components();
    let drive = match parts.next() {
        Some(Component::Prefix(p)) => match p.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) if path.is_absolute() => drive,
            _ => return Err(invalid_path("expected an absolute local module path")),
        },
        _ => return Err(invalid_path("expected an absolute local module path")),
    };
    if parts.as_path().as_os_str().encode_wide().any(|c| c == 0 || c == b':' as u16) {
        return Err(invalid_path("invalid module path"));
    }
    let root = [drive as u16, b':' as u16, b'\\' as u16, 0];
    if unsafe { GetDriveTypeW(root.as_ptr()) } == DRIVE_REMOTE {
        return Err(invalid_path("network module paths are not supported"));
    }
    Ok(())
}

#[cfg(not(windows))]
fn check_local_path(path: &Path) -> io::Result<()> {
    let bytes = path.as_os_str().as_encoded_bytes();
    if !path.is_absolute() || bytes.starts_with(b"//") {
        return Err(invalid_path("expected an absolute local module path"));
    }
    if bytes.contains(&0) {
        return Err(invalid_path("invalid module path"));
    }
    Ok(())
}

fn canonical_file(path: &Path) -> io::Result<PathBuf> {
    check_local_path(path)?;
    let canonical = path.canonicalize()?;
    check_local_path(&canonical)?;
    if !canonical.metadata()?.is_file() {
        return Err(invalid_path("module path is not a regular file"));
    }
    Ok(canonical)
}

fn path_arg(scope: &mut v8::HandleScope, value: Js) -> io::Result<PathBuf> {
    let text = value.try_cast::<v8::String>().map_err(|_| invalid_path("expected a module path string"))?;
    #[cfg(windows)]
    {
        use std::{ffi::OsString, os::windows::ffi::OsStringExt};
        let mut units = vec![0; text.length()];
        text.write(scope, &mut units, 0, v8::WriteOptions::NO_NULL_TERMINATION);
        Ok(OsString::from_wide(&units).into())
    }
    #[cfg(not(windows))]
    {
        let length = text.utf8_length(scope);
        let mut bytes = Vec::with_capacity(length);
        let written = text.write_utf8_uninit(
            scope,
            bytes.spare_capacity_mut(),
            None,
            v8::WriteOptions::NO_NULL_TERMINATION,
        );
        // V8 initializes exactly the number of bytes it reports writing.
        unsafe { bytes.set_len(written) };
        String::from_utf8(bytes).map(PathBuf::from).map_err(|_| invalid_path("module path is not UTF-8"))
    }
}

fn path_value<'s>(scope: &mut v8::HandleScope<'s>, path: &Path) -> Option<v8::Local<'s, v8::String>> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<_> = path.as_os_str().encode_wide().collect();
        v8::String::new_from_two_byte(scope, &wide, v8::NewStringType::Normal)
    }
    #[cfg(not(windows))]
    {
        v8::String::new(scope, path.to_str()?)
    }
}

fn js_error(scope: &mut v8::HandleScope, message: &str) {
    let text = v8::String::new(scope, message)
        .unwrap_or_else(|| v8::String::new(scope, "native module error").unwrap());
    let ex = v8::Exception::error(scope, text);
    scope.throw_exception(ex);
}

fn module_error(scope: &mut v8::HandleScope, bridge: v8::Local<v8::Function>, message: &str) {
    let op = v8::String::new(scope, "error").unwrap();
    let text = v8::String::new(scope, message)
        .unwrap_or_else(|| v8::String::new(scope, "native module error").unwrap());
    let recv = v8::undefined(scope).into();
    if let Some(error) = bridge.call(scope, recv, &[op.into(), text.into()]) {
        scope.throw_exception(error);
    }
}

pub fn module_suffix(scope: &mut v8::HandleScope, _: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    match SUFFIX {
        Some(suffix) => rv.set(v8::String::new(scope, suffix).unwrap().into()),
        None => rv.set_null(),
    }
}

pub fn module_path(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    match path_arg(scope, args.get(0)).and_then(|p| canonical_file(&p)) {
        Ok(path) => match path_value(scope, &path) {
            Some(path) => rv.set(path.into()),
            None => js_error(scope, "cannot represent the canonical module path"),
        },
        Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => rv.set_null(),
        Err(error) => js_error(scope, &error.to_string()),
    }
}

fn open_module(path: &Path) -> Result<(Library, Init), String> {
    let canonical = canonical_file(path).map_err(|e| e.to_string())?;
    if canonical.as_os_str() != path.as_os_str() {
        return Err("expected the canonical module path".into());
    }
    let library = Library::open(path)?;
    let version = library.symbol(path, c"edwin_module_abi_version")
        .ok_or("missing edwin_module_abi_version export")?;
    // The exported ABI version is a uint32_t; the library stays open for the read.
    let version = unsafe { version.cast::<u32>().read_unaligned() };
    if version != ABI_VERSION {
        return Err(format!("unsupported native module ABI version {version} (expected {ABI_VERSION})"));
    }
    let init = library.symbol(path, c"edwin_module_init").ok_or("missing edwin_module_init export")?;
    // The validated version promises this function signature.
    Ok((library, unsafe { mem::transmute::<*mut c_void, Init>(init) }))
}

/// Keep native callback addresses valid until isolate teardown, even after failed init.
#[derive(Default)]
struct Modules(Vec<Box<Module>>);

struct Module {
    bridge: v8::Global<v8::Function>,
    globals: RefCell<HashMap<Value, v8::Global<v8::Value>>>,
    primitives: RefCell<Vec<Box<NativePrimitive>>>,
}

struct NativePrimitive {
    module: *const Module,
    fun: Primitive,
    data: *mut c_void,
}

pub fn module_load<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: v8::FunctionCallbackArguments<'s>,
    _: v8::ReturnValue,
) {
    let Ok(bridge) = args.get(1).try_cast::<v8::Function>() else {
        return js_error(scope, "expected a native module bridge");
    };
    let (library, init) = match path_arg(scope, args.get(0)).map_err(|e| e.to_string()).and_then(|path| {
        open_module(&path).map_err(|e| format!("{}: {e}", path.display()))
    }) {
        Ok(opened) => opened,
        Err(error) => return module_error(scope, bridge, &error),
    };
    let Some(prefix) = fresh_prefix() else {
        return module_error(scope, bridge, "native module handle space exhausted");
    };
    let module = Box::new(Module {
        bridge: v8::Global::new(scope, bridge),
        globals: RefCell::new(HashMap::new()),
        primitives: RefCell::new(Vec::new()),
    });
    if scope.get_slot::<Modules>().is_none() {
        scope.set_slot(Modules::default());
    }
    let modules = scope.get_slot_mut::<Modules>().unwrap();
    modules.0.push(module);
    let module_ptr = ptr::from_ref(modules.0.last().unwrap().as_ref());
    // Boxes retain their addresses and are never removed; no isolate slot is borrowed across JS.
    let module = unsafe { &*module_ptr };
    let tc = &mut v8::TryCatch::new(scope);
    let mut frame = Frame::new(tc, module, bridge, prefix, true);
    let mut env = frame.env();
    // Init may leak native code to Scheme (including finalizers) even when it fails.
    mem::forget(library);
    let status = unsafe { init(&mut env) };
    if status != 0 && frame.failure.is_none() {
        frame.fail(format!("edwin_module_init returned {status}"));
    }
    let failure = frame.failure;
    if failure.is_some() || tc.has_caught() {
        module.globals.borrow_mut().clear();
    }
    if !tc.has_caught() {
        if let Some(failure) = failure {
            module_error(tc, bridge, failure.message());
        }
    }
    if tc.has_caught() {
        tc.rethrow();
    }
}

// Low bits are a one-based local index (zero marks a global root). One synchronized counter
// makes tags unique across reentrant calls, modules, and isolates, without retaining old frames.
const INDEX_BITS: u32 = 24;
const INDEX_MASK: Value = (1 << INDEX_BITS) - 1;
static NEXT_TAG: Mutex<Value> = Mutex::new(1);

fn fresh_prefix() -> Option<Value> {
    let mut next = NEXT_TAG.lock().unwrap();
    if *next > Value::MAX >> INDEX_BITS {
        return None;
    }
    let prefix = *next << INDEX_BITS;
    *next += 1;
    Some(prefix)
}

enum Failure {
    Message(Cow<'static, str>),
    Exception,
}

impl Failure {
    fn message(&self) -> &str {
        match self {
            Self::Message(message) => message,
            Self::Exception => "native module operation failed",
        }
    }
}

struct Frame<'a, 's> {
    scope: &'a mut v8::HandleScope<'s>,
    module: &'a Module,
    bridge: v8::Local<'s, v8::Function>,
    prefix: Value,
    initializing: bool,
    locals: Vec<Js<'s>>,
    failure: Option<Failure>,
}

impl<'a, 's> Frame<'a, 's> {
    fn new(
        scope: &'a mut v8::HandleScope<'s>,
        module: &'a Module,
        bridge: v8::Local<'s, v8::Function>,
        prefix: Value,
        initializing: bool,
    ) -> Self {
        Self { scope, module, bridge, prefix, initializing, locals: Vec::new(), failure: None }
    }

    fn env(&mut self) -> Env {
        Env { private_data: ptr::from_mut(self).cast(), ..ENV }
    }

    fn fail(&mut self, message: impl Into<Cow<'static, str>>) {
        if self.failure.is_none() {
            self.failure = Some(Failure::Message(message.into()));
        }
    }

    fn reject<T>(&mut self, message: &'static str) -> Option<T> {
        self.fail(message);
        None
    }

    fn check<T>(&mut self, value: Option<T>, message: &'static str) -> Option<T> {
        if value.is_none() {
            self.fail(message);
        }
        value
    }

    fn keep(&mut self, value: Js<'s>) -> Option<Value> {
        let index = self.locals.len() as Value + 1;
        if index > INDEX_MASK {
            return self.reject("too many local native module handles");
        }
        self.locals.push(value);
        Some(self.prefix | index)
    }

    fn get(&mut self, id: Value) -> Option<Js<'s>> {
        let index = id & INDEX_MASK;
        let value = if id == 0 {
            None
        } else if index == 0 {
            self.module.globals.borrow().get(&id).map(|value| v8::Local::new(self.scope, value))
        } else if id & !INDEX_MASK == self.prefix {
            self.locals.get(index as usize - 1).copied()
        } else {
            None
        };
        self.check(value, "invalid or expired native module handle")
    }

    fn text(&mut self, text: &str) -> Option<v8::Local<'s, v8::String>> {
        let value = v8::String::new(self.scope, text);
        self.check(value, "native module string is too long")
    }

    fn call<const N: usize>(&mut self, name: &str, args: impl FnOnce(Js<'s>) -> [Js<'s>; N]) -> Option<Js<'s>> {
        let op = v8::String::new(self.scope, name).unwrap();
        let recv = v8::undefined(self.scope).into();
        self.bridge.call(self.scope, recv, &args(op.into()))
    }

    fn array(&mut self, value: Value) -> Option<v8::Local<'s, v8::Array>> {
        let value = self.get(value)?.try_cast::<v8::Array>().ok();
        self.check(value, "expected a vector")
    }

    fn call_args(&mut self, n: usize, values: *const Value) -> Option<v8::Local<'s, v8::Array>> {
        if n > INDEX_MASK as usize {
            return self.reject("too many native module arguments");
        }
        if n == 0 {
            return Some(v8::Array::new(self.scope, 0));
        }
        if values.is_null() {
            return self.reject("null native module argument array");
        }
        // The caller provides a readable array for this operation, with no ownership transfer.
        let values = unsafe { slice::from_raw_parts(values, n) };
        let mut elements = Vec::with_capacity(n);
        for &value in values {
            elements.push(self.get(value)?);
        }
        Some(v8::Array::new_with_elements(self.scope, &elements))
    }

    fn input_text<'b>(&mut self, input: &'b [u8]) -> Option<&'b str> {
        self.check(std::str::from_utf8(input).ok(), "expected valid UTF-8 from native module")
    }

    fn copy_text(&mut self, value: Js<'s>, buffer: *mut c_char, size: usize) -> Option<usize> {
        let text = self.check(value.try_cast::<v8::String>().ok(), "expected a string")?;
        let len = text.utf8_length(self.scope);
        if len != 0 && !buffer.is_null() && size >= len {
            // The caller provides writable space; the destination need not be initialized.
            let buffer = unsafe { slice::from_raw_parts_mut(buffer.cast::<MaybeUninit<u8>>(), len) };
            text.write_utf8_uninit(
                self.scope,
                buffer,
                None,
                v8::WriteOptions::NO_NULL_TERMINATION | v8::WriteOptions::REPLACE_INVALID_UTF8,
            );
        }
        Some(len)
    }

    fn write_output<T>(&mut self, out: *mut T, value: T) -> Option<c_int> {
        if out.is_null() {
            return self.reject("null native module output pointer");
        }
        // A successful getter writes a value of the promised type to the caller's output slot.
        unsafe { out.write(value) };
        Some(1)
    }
}

fn with_frame<T>(env: *mut Env, op: impl FnOnce(&mut Frame<'_, '_>) -> Option<T>) -> Option<T> {
    // Only the current synchronous ABI call owns this env, on the isolate thread. Reentry through
    // Scheme creates a separate Frame; the old env cannot be used until control returns to it.
    let frame = unsafe { &mut *(*env).private_data.cast::<Frame<'_, '_>>() };
    if frame.failure.is_some() {
        return None;
    }
    let result = op(frame);
    if result.is_none() && frame.failure.is_none() {
        // V8 returned an empty handle, usually on a JS throw. The enclosing TryCatch retains it.
        frame.failure = Some(Failure::Exception);
    }
    result
}

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

extern "C" fn make_integer(env: *mut Env, value: i64) -> Value {
    with_frame(env, |f| {
        let value = if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&value) {
            v8::Number::new(f.scope, value as f64).into()
        } else {
            v8::BigInt::new_from_i64(f.scope, value).into()
        };
        f.keep(value)
    }).unwrap_or(0)
}

extern "C" fn get_integer(env: *mut Env, value: Value, out: *mut i64) -> c_int {
    with_frame(env, |f| {
        let value = f.get(value)?;
        let integer = if let Ok(number) = value.try_cast::<v8::Number>() {
            let number = number.value();
            (number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER as f64).then_some(number as i64)
        } else if let Ok(bigint) = value.try_cast::<v8::BigInt>() {
            let (number, lossless) = bigint.i64_value();
            lossless.then_some(number)
        } else {
            None
        };
        let integer = f.check(integer, "expected a signed 64-bit exact integer")?;
        f.write_output(out, integer)
    }).unwrap_or(0)
}

extern "C" fn make_float(env: *mut Env, value: f64) -> Value {
    with_frame(env, |f| {
        let value = v8::Number::new(f.scope, value);
        f.keep(value.into())
    }).unwrap_or(0)
}

extern "C" fn get_float(env: *mut Env, value: Value, out: *mut f64) -> c_int {
    with_frame(env, |f| {
        let number = f.get(value)?.try_cast::<v8::Number>().ok();
        let number = f.check(number, "expected a number")?;
        f.write_output(out, number.value())
    }).unwrap_or(0)
}

extern "C" fn make_boolean(env: *mut Env, value: c_int) -> Value {
    with_frame(env, |f| {
        let value = v8::Boolean::new(f.scope, value != 0);
        f.keep(value.into())
    }).unwrap_or(0)
}

extern "C" fn get_boolean(env: *mut Env, value: Value, out: *mut c_int) -> c_int {
    with_frame(env, |f| {
        let value = f.get(value)?;
        if !value.is_boolean() {
            return f.reject("expected a boolean");
        }
        f.write_output(out, value.is_true().into())
    }).unwrap_or(0)
}

extern "C" fn make_string(env: *mut Env, input: *const c_char, n: usize) -> Value {
    with_frame(env, |f| {
        let text = read_text(f, input, n)?;
        f.keep(text.into())
    }).unwrap_or(0)
}

extern "C" fn copy_string(env: *mut Env, value: Value, buffer: *mut c_char, size: usize) -> usize {
    with_frame(env, |f| {
        let value = f.get(value)?;
        f.copy_text(value, buffer, size)
    }).unwrap_or(usize::MAX)
}

fn read_text<'s>(f: &mut Frame<'_, 's>, input: *const c_char, n: usize) -> Option<v8::Local<'s, v8::String>> {
    let bytes = if n == 0 {
        &[]
    } else if input.is_null() || n > i32::MAX as usize {
        return f.reject("invalid native module string buffer");
    } else {
        // The caller provides n readable bytes, which need not be NUL terminated.
        unsafe { slice::from_raw_parts(input.cast::<u8>(), n) }
    };
    let text = f.input_text(bytes)?;
    f.text(text)
}

extern "C" fn intern(env: *mut Env, input: *const c_char, n: usize) -> Value {
    with_frame(env, |f| {
        let text = read_text(f, input, n)?;
        let value = f.call("intern", |op| [op, text.into()])?;
        f.keep(value)
    }).unwrap_or(0)
}

extern "C" fn symbol_name(env: *mut Env, value: Value, buffer: *mut c_char, size: usize) -> usize {
    with_frame(env, |f| {
        let value = f.get(value)?;
        let name = f.call("symbolName", |op| [op, value])?;
        f.copy_text(name, buffer, size)
    }).unwrap_or(usize::MAX)
}

extern "C" fn nil(env: *mut Env) -> Value {
    with_frame(env, |f| {
        let value = f.call("nil", |op| [op])?;
        f.keep(value)
    }).unwrap_or(0)
}

extern "C" fn is_nil(env: *mut Env, value: Value) -> c_int {
    with_frame(env, |f| {
        let value = f.get(value)?;
        let is_nil = f.call("isNil", |op| [op, value])?;
        Some(is_nil.is_true().into())
    }).unwrap_or(0)
}

extern "C" fn cons(env: *mut Env, a: Value, b: Value) -> Value {
    with_frame(env, |f| {
        let (a, b) = (f.get(a)?, f.get(b)?);
        let value = f.call("cons", |op| [op, a, b])?;
        f.keep(value)
    }).unwrap_or(0)
}

fn pair_part(env: *mut Env, pair: Value, part: &str) -> Value {
    with_frame(env, |f| {
        let pair = f.get(pair)?;
        let value = f.call(part, |op| [op, pair])?;
        f.keep(value)
    }).unwrap_or(0)
}

extern "C" fn car(env: *mut Env, pair: Value) -> Value {
    pair_part(env, pair, "car")
}

extern "C" fn cdr(env: *mut Env, pair: Value) -> Value {
    pair_part(env, pair, "cdr")
}

extern "C" fn make_vector(env: *mut Env, n: usize, values: *const Value) -> Value {
    with_frame(env, |f| {
        let array = f.call_args(n, values)?;
        f.keep(array.into())
    }).unwrap_or(0)
}

extern "C" fn vector_length(env: *mut Env, value: Value) -> usize {
    with_frame(env, |f| Some(f.array(value)?.length() as usize)).unwrap_or(usize::MAX)
}

extern "C" fn vector_ref(env: *mut Env, value: Value, index: usize) -> Value {
    with_frame(env, |f| {
        let array = f.array(value)?;
        if index >= array.length() as usize {
            return f.reject("native module vector index out of bounds");
        }
        let element = array.get_index(f.scope, index as u32)?;
        f.keep(element)
    }).unwrap_or(0)
}

extern "C" fn make_user_ptr(env: *mut Env, data: *mut c_void, finalizer: Option<Finalizer>) -> Value {
    with_frame(env, |f| {
        let payload = if data.is_null() {
            v8::null(f.scope).into()
        } else {
            v8::External::new(f.scope, data).into()
        };
        let value = f.call("makeUser", |op| [op, payload])?;
        let object = f.check(value.try_cast::<v8::Object>().ok(), "module bridge did not wrap user pointer")?;
        let id = f.keep(value)?;
        if let Some(finalizer) = finalizer {
            // Keep the weak handle in its own finalizer until GC or isolate teardown. Using the
            // Scheme wrapper as the weak key ensures that a live Scheme value keeps data alive.
            let owner = Rc::new(Cell::new(None));
            let retained = Rc::clone(&owner);
            let weak = v8::Weak::with_guaranteed_finalizer(f.scope, object, Box::new(move || {
                retained.take();
                // The library is pinned and the module transferred ownership on success.
                unsafe { finalizer(data) };
            }));
            owner.set(Some(weak));
        }
        Some(id)
    }).unwrap_or(0)
}

extern "C" fn get_user_ptr(env: *mut Env, value: Value, out: *mut *mut c_void) -> c_int {
    with_frame(env, |f| {
        let value = f.get(value)?;
        let payload = f.call("getUser", |op| [op, value])?;
        let data = if payload.is_null() {
            ptr::null_mut()
        } else {
            let external = f.check(payload.try_cast::<v8::External>().ok(), "expected a module user pointer")?;
            external.value()
        };
        f.write_output(out, data)
    }).unwrap_or(0)
}

extern "C" fn funcall(env: *mut Env, proc: Value, n: usize, args: *const Value) -> Value {
    with_frame(env, |f| {
        let proc = f.get(proc)?;
        let args = f.call_args(n, args)?;
        let result = f.call("call", |op| [op, proc, args.into()])?;
        f.keep(result)
    }).unwrap_or(0)
}

extern "C" fn signal_error(env: *mut Env, message: *const c_char) {
    with_frame(env, |f| {
        if message.is_null() {
            return f.reject("null native module error message");
        }
        // The caller's NUL-terminated string is copied before control returns to the module.
        let message = unsafe { CStr::from_ptr(message) }.to_bytes();
        let message = f.input_text(message)?;
        f.fail(message.to_owned());
        Some(())
    });
}

extern "C" fn define_primitive(
    env: *mut Env, name: *const c_char, min: i32, max: i32, doc: *const c_char,
    fun: Option<Primitive>, data: *mut c_void,
) -> c_int {
    with_frame(env, |f| {
        if !f.initializing {
            return f.reject("native module primitives can only be defined during init");
        }
        if name.is_null() || doc.is_null() || min < 0 || (max != -1 && max < min) {
            return f.reject("invalid native module primitive definition");
        }
        let fun = f.check(fun, "null native module primitive callback")?;
        // Both strings are NUL-terminated for this call; V8 owns its resulting strings.
        let (name, doc) = unsafe { (CStr::from_ptr(name), CStr::from_ptr(doc)) };
        let name = f.input_text(name.to_bytes())?;
        let name = f.text(name)?;
        let doc = f.input_text(doc.to_bytes())?;
        let doc = f.text(doc)?;
        let min = v8::Integer::new(f.scope, min);
        let max = v8::Integer::new(f.scope, max);
        let address = {
            let mut primitives = f.module.primitives.borrow_mut();
            primitives.push(Box::new(NativePrimitive { module: f.module, fun, data }));
            ptr::from_ref(primitives.last().unwrap().as_ref()).cast_mut().cast()
        };
        let external = v8::External::new(f.scope, address);
        let callback = v8::Function::builder(invoke_primitive)
            .data(external.into())
            .constructor_behavior(v8::ConstructorBehavior::Throw)
            .build(f.scope)?;
        f.call("define", |op| [op, name.into(), min.into(), max.into(), doc.into(), callback.into()])?;
        Some(1)
    }).unwrap_or(0)
}

fn invoke_primitive<'s>(
    scope: &mut v8::HandleScope<'s>,
    args: v8::FunctionCallbackArguments<'s>,
    mut rv: v8::ReturnValue,
) {
    let external = args.data().cast::<v8::External>();
    // Callback data is set only in define_primitive, and both boxes outlive all V8 calls.
    let primitive = unsafe { &*external.value().cast::<NativePrimitive>() };
    let module = unsafe { &*primitive.module };
    let bridge = v8::Local::new(scope, &module.bridge);
    let Ok(array) = args.get(0).try_cast::<v8::Array>() else {
        return module_error(scope, bridge, "expected native primitive arguments");
    };
    let argc = array.length() as usize;
    if argc > INDEX_MASK as usize {
        return module_error(scope, bridge, "too many native primitive arguments");
    }
    let Some(prefix) = fresh_prefix() else {
        return module_error(scope, bridge, "native module handle space exhausted");
    };
    let tc = &mut v8::TryCatch::new(scope);
    let mut frame = Frame::new(tc, module, bridge, prefix, false);
    frame.locals.reserve_exact(argc);
    let mut argv = Vec::with_capacity(argc);
    for i in 0..argc {
        let Some(value) = array.get_index(frame.scope, i as u32) else {
            tc.rethrow();
            return;
        };
        frame.locals.push(value);
        argv.push(prefix | (i as Value + 1));
    }
    let args = if argv.is_empty() { ptr::null() } else { argv.as_ptr() };
    let mut env = frame.env();
    // Frame and argv are valid for this synchronous invocation; no C or Rust unwind may cross it.
    let id = unsafe { (primitive.fun)(&mut env, argc, args, primitive.data) };
    let result = if frame.failure.is_none() { frame.get(id) } else { None };
    let failure = frame.failure;
    if let Some(value) = result {
        rv.set(value);
    } else {
        if !tc.has_caught() {
            let message = failure.as_ref().map_or("native module operation failed", Failure::message);
            module_error(tc, bridge, message);
        }
        tc.rethrow();
    }
}

extern "C" fn make_global_ref(env: *mut Env, value: Value) -> Value {
    with_frame(env, |f| {
        let value = f.get(value)?;
        let id = f.check(fresh_prefix(), "native module handle space exhausted")?;
        let root = v8::Global::new(f.scope, value);
        f.module.globals.borrow_mut().insert(id, root);
        Some(id)
    }).unwrap_or(0)
}

extern "C" fn free_global_ref(env: *mut Env, id: Value) {
    with_frame(env, |f| {
        let value = f.module.globals.borrow_mut().remove(&id);
        f.check(value, "invalid or expired native module global reference")?;
        Some(())
    });
}
