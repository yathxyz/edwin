use super::{natives, snapshot, ICU_DATA, SNAPSHOT};
use std::path::{Path, PathBuf};

#[test]
fn native_modules_from_scheme() {
    let dir = std::env::var_os("EDWIN_TEST_MODULE_DIR").map(PathBuf::from);
    // Both V8 checks use the same owner thread. Isolates on sibling test threads do not inherit
    // its V8 protection-key permissions. Match the editor's stack reservation as well.
    std::thread::Builder::new()
        .stack_size(96 << 20)
        .spawn(move || exercise(dir.as_deref()))
        .unwrap()
        .join()
        .unwrap();
}

fn scheme_path(path: &Path) -> String {
    let path = path.to_str().expect("fixture path is not UTF-8");
    format!("\"{}\"", path.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(target_os = "linux")]
struct TestLibrary(*mut libc::c_void);

#[cfg(target_os = "linux")]
impl TestLibrary {
    fn open(path: &Path) -> Self {
        let name = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        let handle = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
        assert!(!handle.is_null(), "could not open {}", path.display());
        Self(handle)
    }

    fn finalized_count(&self) -> i32 {
        // The fixture exports this C function, and self keeps the library mapped.
        let symbol = unsafe { libc::dlsym(self.0, c"rejected_module_finalized_count".as_ptr()) };
        assert!(!symbol.is_null());
        let count = unsafe { std::mem::transmute::<_, unsafe extern "C" fn() -> i32>(symbol) };
        unsafe { count() }
    }
}

#[cfg(target_os = "linux")]
impl Drop for TestLibrary {
    fn drop(&mut self) {
        unsafe { libc::dlclose(self.0) };
    }
}

fn expect(scope: &mut v8::HandleScope, evaluator: v8::Local<v8::Function>, source: &str, want: &str) {
    let scope = &mut v8::HandleScope::new(scope);
    let tc = &mut v8::TryCatch::new(scope);
    let text = v8::String::new(tc, source).unwrap();
    let recv = v8::undefined(tc);
    let Some(value) = evaluator.call(tc, recv.into(), &[text.into()]) else {
        let error = tc.stack_trace().or_else(|| tc.exception());
        let message = error.map(|e| e.to_rust_string_lossy(tc));
        panic!("Scheme evaluation failed: {source}\n{message:?}");
    };
    assert_eq!(value.to_rust_string_lossy(tc), want, "{source}");
}

fn exercise(dir: Option<&Path>) {
    snapshot::init_v8(&ICU_DATA.0);
    natives::start_clock(std::time::Instant::now());
    let params = v8::CreateParams::default()
        .external_references(&**natives::external_refs())
        .snapshot_blob(&SNAPSHOT.0[..]);
    let isolate = &mut v8::Isolate::new(params);
    let scope = &mut v8::HandleScope::new(isolate);
    let context = v8::Context::new(scope, Default::default());
    let scope = &mut v8::ContextScope::new(scope, context);
    crate::workers::exercise_retirement(scope);
    #[cfg(any(unix, windows))]
    {
        // JSON strings cannot represent this path in Rust. The GUI callback must use the OS bridge.
        let code = v8::String::new(scope, r#"__n.guiLoadImage(7, "path-\udcff.png")"#).unwrap();
        v8::Script::compile(scope, code, None).unwrap().run(scope).unwrap();
        let actions = crate::bridge::with(|b| std::mem::take(&mut b.actions));
        let [crate::bridge::Action::LoadImage { request: 7, path }] = actions.as_slice() else {
            panic!("the byte-preserving image request did not reach the window");
        };
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            assert_eq!(path.as_bytes(), b"path-\xff.png");
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            assert!(path.encode_wide().eq("path-".encode_utf16().chain([0xdcff]).chain(".png".encode_utf16())));
        }
    }
    let Some(dir) = dir else {
        eprintln!("skipping native module fixtures (set EDWIN_TEST_MODULE_DIR)");
        return;
    };
    assert!(dir.is_absolute(), "EDWIN_TEST_MODULE_DIR must be absolute");
    let suffix = std::env::consts::DLL_SUFFIX;
    let c_file = format!("example-c{suffix}");
    let rust_file = format!("example-rust{suffix}");
    for name in [&c_file, &rust_file] {
        let file = dir.join(name);
        assert!(file.is_file(), "missing module fixture: {}", file.display());
    }
    let code = v8::String::new(scope, "source => L.write(L.evalText(source))").unwrap();
    let evaluator = v8::Local::<v8::Function>::try_from(
        v8::Script::compile(scope, code, None).unwrap().run(scope).unwrap(),
    )
    .unwrap();

    // Seed dladdr with an alias spelling before Scheme opens the canonical path.
    #[cfg(target_os = "linux")]
    let _preloaded = TestLibrary::open(&dir.join("example-c-link.so"));

    expect(scope, evaluator, "(bound? 'example-c-add)", "#f");
    expect(
        scope,
        evaluator,
        &format!("(set! load-path (list {})) (require 'example-c)", scheme_path(dir)),
        "example-c",
    );
    expect(scope, evaluator, "(featurep 'example-c)", "#t");
    expect(scope, evaluator, "(bound? 'example-c-add)", "#t");
    expect(scope, evaluator, "(example-c-add -8 50)", "42");
    expect(scope, evaluator, "(example-c-add 9007199254740993 2)", "9007199254740995");
    expect(scope, evaluator, "(example-c-reverse \"aé中🧪\")", "\"🧪中éa\"");
    expect(scope, evaluator, "(example-c-reverse \"\")", "\"\"");
    expect(scope, evaluator, r#"(string=? (example-c-reverse "a\0b") "b\0a")"#, "#t");
    expect(
        scope,
        evaluator,
        &format!(
            "(define add-before-reload example-c-add) (list (load-module {}) (eq? add-before-reload example-c-add))",
            scheme_path(&dir.join(".").join(&c_file)),
        ),
        "(#t #t)",
    );
    #[cfg(windows)]
    {
        let verbatim = dir.join(&c_file).canonicalize().unwrap();
        assert!(verbatim.to_str().unwrap().starts_with(r"\\?\"));
        expect(
            scope,
            evaluator,
            &format!(
                "(list (load-module {}) (eq? add-before-reload example-c-add))",
                scheme_path(&verbatim),
            ),
            "(#t #t)",
        );
    }
    expect(
        scope,
        evaluator,
        "(condition-case e (example-c-add 1) (error (error-kind e)))",
        "wrong-number-of-arguments",
    );
    expect(
        scope,
        evaluator,
        r#"(guard (e ((module-error? e) (number? (string-contains (error-message e) "integer overflow"))))
              (example-c-add 9223372036854775807 1))"#,
        "#t",
    );
    expect(
        scope,
        evaluator,
        &format!(
            "(guard (e ((module-error? e) (error-kind e))) (load-module {}))",
            scheme_path(&dir.join(format!("no-such-module{suffix}"))),
        ),
        "module-error",
    );
    #[cfg(target_os = "linux")]
    {
        expect(scope, evaluator, "(define (rejected-module-throw) #f) #t", "#t");
        let signaled = TestLibrary::open(&dir.join("failed-init.so"));
        let before = signaled.finalized_count();
        for (file, message) in [
            ("wrong-abi.so", "unsupported native module ABI version"),
            ("failed-init.so", "deliberately failed init"),
            ("failed-init.so", "Previous module initialization failed"),
        ] {
            expect(
                scope,
                evaluator,
                &format!(
                    r#"(guard (e ((module-error? e) (number? (string-contains (error-message e) "{message}"))))
                          (load-module {}))"#,
                    scheme_path(&dir.join(file)),
                ),
                "#t",
            );
        }
        expect(scope, evaluator, "(bound? 'rejected-module-primitive)", "#f");
        scope.low_memory_notification();
        scope.perform_microtask_checkpoint();
        assert_eq!(signaled.finalized_count(), before + 1);
        // A successful Scheme callback above lets init signal its own error. Below, Scheme
        // throws instead; load through a distinct copy so the failed-path cache is not involved.
        for (file, body, kind) in [
            ("failed-status.so", "#f", "module-error"),
            ("failed-throw.so", "(car 17)", "wrong-type-argument"),
        ] {
            let path = dir.join(file);
            let library = TestLibrary::open(&path);
            let before = library.finalized_count();
            expect(
                scope,
                evaluator,
                &format!(
                    "(define (rejected-module-throw) {body})
                     (guard (e (#t (error-kind e))) (load-module {}))",
                    scheme_path(&path),
                ),
                kind,
            );
            scope.low_memory_notification();
            scope.perform_microtask_checkpoint();
            assert_eq!(library.finalized_count(), before + 1, "{file}");
        }
    }
    let completes = v8::String::new(scope, "L.functionNames().includes('example-c-add')").unwrap();
    assert!(
        v8::Script::compile(scope, completes, None)
            .unwrap()
            .run(scope)
            .unwrap()
            .is_true()
    );
    expect(
        scope,
        evaluator,
        r#"(describe-function 'example-c-add)
           (number? (string-contains (buffer-string) "Add two signed 64-bit exact integers."))"#,
        "#t",
    );

    expect(
        scope,
        evaluator,
        &format!("(require 'example-rust \"{rust_file}\")"),
        "example-rust",
    );
    expect(scope, evaluator, "(featurep 'example-rust)", "#t");
    expect(
        scope,
        evaluator,
        r#"(set-buffer (get-buffer-create "*Native Modules Test*"))
           (insert "Draft: café 🧪") (example-rust-buffer-words)"#,
        "3",
    );
    expect(
        scope,
        evaluator,
        r#"(let ((saved buffer-string))
             (dynamic-wind
               (lambda () (global-set! 'buffer-string (lambda () (example-c-reverse "owt eno"))))
               (lambda () (example-rust-buffer-words))
               (lambda () (global-set! 'buffer-string saved))))"#,
        "2",
    );
    expect(
        scope,
        evaluator,
        r#"(let ((saved buffer-string))
             (dynamic-wind
               (lambda () (global-set! 'buffer-string (lambda () (car 17))))
               (lambda () (guard (e ((wrong-type-argument? e) (error-kind e))) (example-rust-buffer-words)))
               (lambda () (global-set! 'buffer-string saved))))"#,
        "wrong-type-argument",
    );
    expect(
        scope,
        evaluator,
        "(define finalized-before (example-rust-finalized-count))
         (define counter (example-rust-make-counter 39))
         (list (example-rust-counter-next counter) (example-rust-counter-next counter))",
        "(40 41)",
    );
    expect(scope, evaluator, r#"(example-rust-save counter (vector "pinned" 7))"#, "()");
    scope.low_memory_notification();
    scope.perform_microtask_checkpoint();
    expect(scope, evaluator, "(example-rust-saved counter)", r#"#("pinned" 7)"#);
    expect(scope, evaluator, "(= (example-rust-finalized-count) finalized-before)", "#t");
    expect(
        scope,
        evaluator,
        "(guard (e ((module-error? e) (error-kind e))) (example-rust-stale counter))",
        "module-error",
    );
    expect(scope, evaluator, "(example-rust-forget counter) (example-rust-saved counter)", "()");
    expect(
        scope,
        evaluator,
        r#"(guard (e ((module-error? e) (number? (string-contains (error-message e) "Rust panic"))))
              (example-rust-panic))"#,
        "#t",
    );
    expect(scope, evaluator, "(example-rust-counter-next counter)", "42");
    expect(scope, evaluator, "(set! counter #f) counter", "#f");
    scope.low_memory_notification();
    scope.perform_microtask_checkpoint();
    expect(scope, evaluator, "(- (example-rust-finalized-count) finalized-before)", "1");
}
