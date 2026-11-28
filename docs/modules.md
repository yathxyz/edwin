# Native modules

A native module is a shared library that runs **with Edwin's full rights**. Load only code and dependencies you trust. Edwin opens an explicitly named filesystem path or a candidate on `load-path`; it does not fetch libraries. The OS still loads the library's dependencies and can run its constructors before Edwin checks the ABI.

## Build and load

Use the single [edwin-module.h](../native/include/edwin-module.h) header (`include/edwin-module.h` in the packaged desktop). Export `EDWIN_MODULE_VERSION` and `edwin_module_init(edwin_env *)`. The module must check the table size and version **inside init**, with `EDWIN_ENV_HAS(env, last_field_used)`, before using the table. Register primitives with `define_primitive` and return zero on success. Names and docstrings are UTF-8. Prefix primitive names to avoid replacing other Scheme bindings.

From the checkout on Linux:

```sh
cc -std=c11 -shared -fPIC -I native/include native/examples/modules/example-c.c -o example-c.so
rustc --edition=2021 --crate-type cdylib -C panic=unwind native/examples/modules/example-rust.rs -o example-rust.so
```

From an x64 MSVC developer prompt on Windows:

```bat
cl /nologo /std:c11 /LD /utf-8 /I native\include native\examples\modules\example-c.c /link /OUT:example-c.dll
rustc --edition=2021 --crate-type cdylib -C panic=unwind native\examples\modules\example-rust.rs -o example-rust.dll
```

In Scheme (use `.dll` on Windows):

```scheme
(load-module "./example-c.so")            ; #t
(example-c-add 20 22)                      ; 42
(example-c-reverse "Edwin")               ; "niwdE"

(set! load-path (cons "." load-path))
(require 'example-c)                       ; example-c, no second init
(require 'example-rust)
(example-rust-buffer-words)                ; word count of the current buffer
(define counter (example-rust-make-counter 10))
(example-rust-counter-next counter)
```

Module paths must be valid UTF-8. `load-module` uses the named path, relative to Edwin's working directory or absolute; `~/` expands to home. `require` searches directories in order, trying `FEATURE.scm` before `FEATURE.so` (Linux) or `FEATURE.dll` (Windows) in each. A Scheme file must call `provide`; a successful native load through `require` provides the requested feature automatically. An explicit filename ending in `.so`, `.dll` or `.dylib` selects native loading, not the Scheme reader. `.dylib` is the macOS suffix; Edwin has no macOS module host. Successfully resolved paths are initialized once per Scheme runtime; symlink aliases share that path. A failed load at a resolved path is not retried until restart. Libraries are not unloaded or hot-reloaded.

A registered primitive is a regular Scheme procedure: function-name completion, `describe-function` and `procedure-documentation` see it. It is not an interactive command by itself; wrap it in `define-command` for `M-x` or a key binding.

## Callback and value lifetimes

- The environment, argument array and local `edwin_value` tokens are valid only for the active init or primitive callback, on the thread running Scheme. Do not save them or pass them to another thread. A nested call to Scheme can reenter the module: use only the nested callback's environment until it returns.
- Save Scheme values with `make_global_ref`; the returned token is valid across callbacks in that module and runtime until `free_global_ref`. This is a GC root, not a serialized value. The same library can be called by separate evaluators, so synchronize shared native state.
- User pointers carry an opaque address. Only the owning module can extract it. On successful construction, Edwin takes responsibility for calling the optional finalizer when the object is collected. Do not depend on when it runs or on process-exit cleanup. A finalizer gets no environment and must not call Scheme or unwind out of native code.
- `funcall` accepts a Scheme procedure or a symbol naming a global procedure; it cannot wait for asynchronous operations. A Scheme error/control transfer from that call is propagated when native code returns. `signal_error` records a `module-error`; the first failure wins. After failure, the remaining env operations do nothing and return their failure sentinel. Return promptly. Zero is not a valid value token.
- Rust modules must catch their own panics inside init, primitives, and finalizers, before they reach the `extern "C"` boundary. An uncaught panic at that boundary aborts Edwin; so does a panic in a module built with `panic=abort`. The Rust example uses `panic=unwind`, catches panics inside the library, and calls `signal_error` when there is an active environment.

## Process and ABI

A module runs in the process evaluating the calling Scheme form. Standalone Edwin (terminal or window) and local Scheme in a native attached frame (e.g. `M-x eval-in-frame`) run modules in the desktop process. Daemon forms (including `edwinclient -e` and normal `M-:` in a served frame) run in Node's `edwind`, which cannot load native modules. Browser frames cannot load them locally either. No forwarding, transfer or replication of a loaded module takes place. An attached desktop evaluates the daemon's shared init and image locally as Scheme: attach only to daemons whose configuration you trust.

ABI 1 uses fixed-width 64-bit integer tokens and signed integer conversion, C `double`, counted UTF-8 strings and symbol names, pairs/nil, vectors, booleans, opaque pointers, and global refs. Scheme integers outside signed 64-bit do not fit the integer accessor; small integral doubles share Edwin's exact-number representation. The host checks the exported ABI version; modules check the environment's version and available prefix size. Compatible fields may be appended; incompatible layout or semantics require a new ABI version. This is not the Emacs ABI: no Emacs binary compatibility, arbitrary-precision numeric conversion, interactive declaration, pending-exit inspection/clearing, or native thread attachment.
