# Modules

Modules run **with Edwin's full rights**. Install and load only code, indexes and dependencies you trust.
Native libraries can also run OS constructors before Edwin checks their ABI.

The separately licensed [notmuch mail module](notmuch.md) ships as an optional Scheme file with its own LICENSE.
The optional [Strudel module](strudel.md) plays Markdown music in browser hosts
using a library you supply.

## Install by name

In standalone desktop Edwin, `M-x module-install RET edwin-example RET` looks up the first-party example.
Read the approval buffer and type `yes` to download it. Installing only writes files; it does not load or
execute the module. Use `(require 'edwin-example)` and then `(edwin-example-hello)` to try it.

| Editor command | Scheme form | Shell command |
| --- | --- | --- |
| `module-install` | `(module-install "edwin-example")` | `edwin --module-install edwin-example` |
| `module-update` | `(module-update "edwin-example")` | `edwin --module-update edwin-example [VERSION]` |
| `module-remove` | `(module-remove "edwin-example")` | `edwin --module-remove edwin-example` |
| `module-list` | `(module-list)` | `edwin --module-list` |
| `module-index-update` | `(module-index-update)` | `edwin --module-index-update` |

Use Scheme forms from an open editor frame, for example with `M-:`. The CLI reads approval from stdin.
An installation requires a `yes` after Edwin shows the name, version, SHA-256, source origin, full URL
and index provenance. Updating also shows the installed version and hash. Use `PageUp` and `PageDown`
to review long approval text without closing the prompt, or `C-g` to cancel the prompt or a download.
Module management is unavailable in edwind, the browser and attached frames.

The [bundled index](../modules/index.json) is embedded in Edwin. `module-index-update` explicitly fetches
a replacement from [one fixed HTTPS URL](https://raw.githubusercontent.com/yathxyz/edwin/main/modules/index.json)
and keeps that copy locally. Approvals distinguish the embedded index from the refreshed copy and show
the refresh URL and UTC fetch date when known. Edwin never checks in the background. `module-list` reads
only the local index and installed records. For additional indexes in the editor, set their URLs in `init.scm`:

```scheme
(set! module-index-urls '("https://modules.example.org/index.json"))
```

The management CLI does not run `init.scm`. For CLI install and update, set additional indexes in
`module-indexes.json` beside `init.scm` (normally `~/.config/edwin/module-indexes.json`), as a JSON array.
Edwin reads it with the same text encoding detection as other local files:

```json
["https://modules.example.org/index.json"]
```

Names from the embedded official index and any cached official refresh remain reserved when the
official index drops them. Additional indexes are consulted in order only for unreserved names.
Updates look up the original index, which must still be configured and allowed to supply the name.
An implicit update requires strictly higher SemVer precedence. To select a lower or otherwise unordered
release, give its exact version explicitly, for example `(module-update "edwin-example" "1.0.0")`.
The target must be either an already retained local version or the
version now offered by its index. A retained version is reactivated locally without a download.
Publish changed bytes under a new version, not a new hash for the same version.

Edwin runs `curl` from `PATH`, without a shell or curl config; download commands fail if it is absent.
All downloads use HTTPS and refuse redirects. The index over HTTPS is the trust root for fetched
metadata: a compromised index can supply both a different URL and a new hash. Edwin checks SHA-256
against the exact downloaded bytes before extraction. **The hash proves that the index and the download
agree, not that the module is safe.**

The index maps lowercase module names to objects with `description`, `source`, `version` and lowercase
`sha256` fields. The source URL path ends in `.scm`, `.so`, `.dll` or `.tar`. Single files install as
`NAME.EXT`. An archive must be an uncompressed POSIX USTAR (for example `tar --format=ustar -cf module.tar
NAME.scm support`); place `NAME.scm` or the platform's `NAME.so` / `NAME.dll` at the top level. Archive
members use portable relative ASCII paths, without dot components, links, special files or aliases. The
limits are 256 KiB and 1,024 entries per index, 64 MiB per module download, and 4,096 archive paths and
64 MiB of regular file data when unpacking. The installer stages and validates the whole version before
publishing it.

Managed versions live under `$XDG_DATA_HOME/edwin/managed-modules` (default
`~/.local/share/edwin/managed-modules`, or `%LOCALAPPDATA%\edwin\managed-modules` on Windows).
`require` searches the usual hand-placed `load-path` first, then the active managed version. Updates keep
previous managed versions on disk; `module-remove` removes all managed versions of that name, not anything
on `load-path`. Restart Edwin to use a new version if the feature has already been loaded.
On Unix, Edwin flushes staged files and directories before publication and makes the version durable
before changing the active pointer. Managed-store changes are unavailable on Windows because Edwin
cannot guarantee durable directory publication there. Listing and hand-placed loading still work.

## Folding lines in a view

`(make-fold start end [buffer])` returns a closed fold. Both positions count UTF-16
code units from one and must point **at newlines**: the end of the visible heading,
and the end of the last hidden line. Supplied ranges must be disjoint, even when open.
For example, in `"H\nbody\nend"`, `(make-fold 2 7)` leaves `H` and `end` visible.

Use `(fold-open fold)`, `(fold-close fold)`, `(fold-toggle fold)` and `(delete-fold fold)`.
`(fold-hidden-p [pos])` tests the current buffer, and `(fold-ranges [buffer [mode-only?]])`
lists its closed ranges. The outline keys use the same targets. As in a TypeScript
transcript view, an edit invalidates all supplied folds, including open ones. Create
fresh handles after redrawing the text; a stale handle signals an error rather than
affecting a new range at the old offsets. Folds do not change the text or enter undo.

`make-fold` affects only the editor image that evaluates it. Folds created on
edwind (`edwinclient -e` or ordinary `M-:`) are **not displayed in attached
frames**, even when the buffer is shared. To fold the text in an attached frame,
evaluate `make-fold` in that frame (for example with `M-x eval-in-frame`).

An outline mode can also fold text without supplying owner targets. These operations
use one-based positions in the current buffer:

- `(closed-fold-at pos)` returns closed bounds `(start . end)` on a header or hidden
  line, or `#f`. `(owner-fold-at pos)` instead returns the actual supplied handle,
  even when open, or `#f`. `(fold-closed? handle)` distinguishes its identity from
  a different fold at the same offsets. `(fold-reveal pos)` opens the fold hiding
  `pos` and reports whether it opened one. Query positions must be accessible;
  the fold found there may extend outside the restriction.
- `(fold-ranges #f #t)` lists only closed mode ranges in the current buffer, in
  buffer order. Subtree edits can move these ranges; an edit invalidates owner handles.
- `(replace-fold-range! start end closed? [valid-header?])` removes closed ranges
  intersecting the inclusive interval, optionally installing one mode fold there.
  Both endpoints must be accessible. `(set-fold-ranges! ranges close-owners? [valid-header?])`
  replaces the **whole** closed set, even when narrowed. Supply sorted, disjoint
  `(start . end)` pairs with accessible endpoints. If closing owners, the whole owner
  catalogue is closed and its ranges win overlaps. Unlike supplied handles, mode
  folds can end at EOF or the accessible end rather than a newline.
- An optional synchronous, read-only `valid-header?` receives the **physical** header
  line start when an edit touches that header; false drops the fold. The buffer stays
  narrowed: the start may be before `point-min`, and ordinary position queries still
  respect the restriction. Markdown's validator classifies just the notified line,
  so editing the visible part of a valid title keeps the body folded.
  `fold-catalogue-generation` lets a mode discard its own cycle state when an external
  view replaces its targets.

## Waiting for local I/O from Scheme

Standalone desktop commands can opt in with `(set-command-cooperative! 'my-command)`
after `define-command`. Their bodies can wait for `(read-minibuffer-string prompt [initial])`
without recording input history, or `(local-process-run argv [input [output-file]])`
without blocking redisplay. `argv` is a list of literal strings; no shell is involved.
The result vector contains status, exit code (or `#f`), UTF-8 stdout, stderr and an error
string. With an output filename, a successful command saves raw stdout to a new file
instead. `(parse-json text)` decodes JSON objects to string-keyed alists and arrays to lists.
For a call that **returns immediately** in an ordinary command, see
[`process-run-async`](threads.md#asynchronous-processes). It also works in daemon Scheme.

In daemon Scheme, `(get-shared-buffer-create name)` returns a named buffer in edwind's
ordinary journalled buffer registry. Edit it on the owning thread, then use `(present-buffer buf)`
to show it at its point in the calling frame's selected window. Other frames can open the same
`name:NAME`; they receive its edits, not the calling frame's window selection. `read-string`
asks that frame for input. A CLI evaluation can create the buffer but has no frame to ask or select.

In a frame, Dired is a Scheme caller of these blocking file and prompt operations.
Mark the **outer command**, not just the command it calls:

```scheme
(define-command (visit-project-files)
  (dired "~/src/")
  (message "Directory listing ready"))
(set-command-cooperative! 'visit-project-files)
```

In a suspending evaluation, `(call-with-editor-io proc arg ...)` runs `proc`
on the caller's thread and returns its value or signals its error. It does not
start a background task; a synchronous caller still gets `cannot-block` from it
and from raw blocking primitives such as `file-list-directory`.

From an ordinary command, synchronous frame hook or frame timer, `(dired dir)`,
`(find-file dir)` and `(call-interactively 'dired-jump)` return an unspecified value
and open the listing between commands. In general, `call-interactively` defers a
cooperative command when the caller cannot wait. Errors from deferred work go to
the echo area, not to the caller. Mark the outer command if it needs the result
before continuing; marking a hook or timer procedure does not make its delivery
cooperative.

On edwind, `(get-shared-buffer-create name)` returns an ordinary journalled named buffer.
`(present-buffer buffer)` commits pending edits and selects the buffer at its point in the
calling frame; a CLI caller does not select a window. A server cursor motion which never
prompts may use `(put 'command 'server-motion #t)` so the next key sees the new point.

## Styling buffer text and attaching data

`(put-text-property start end property value [buffer])` sets a symbol-named
property on the half-open range `[start, end)` and returns `value`. Positions
count UTF-16 code units from one, as for `buffer-substring`. The default buffer
is current. `(get-text-property pos property [buffer])` returns the value on
the character at `pos`, or `#f` if absent. `(remove-text-property start end
property [buffer])` returns `#t` if it removed any part of that property.

```scheme
(put-text-property 1 8 'face 'git-section)
(put-text-property 1 8 'target (vector 'commit "84adff2"))
(get-text-property (point) 'target)
```

`face` takes a built-in face name (symbol or string), e.g. `git-section`,
`git-added`, `git-removed`, `diff-word`, `dired-dir` or `kw`. It replaces the
syntax face without covering the selection or cursor. Other keys accept any
Scheme value by reference, including procedures. Overwriting or removing part
of a range preserves both flanks and other keys. An insertion inside a range
extends it; one at either boundary stays outside. Deleting the covered text
drops the property. Properties are not saved to files or copied as text, and
setting them does not mark a buffer modified or enter text undo.
There can be up to 32,768 face runs per buffer so their display metadata fits
on the frame connection; this limit does not apply to other properties.

In a shared buffer, a daemon-side face (set with `edwinclient -e` or normal
`M-:`) is displayed in attached frames. Only the face name and positions
cross the connection, not the associated Scheme objects: read those in the
image that owns them. `M-x eval-in-frame` sets a frame-local face which takes
precedence in that frame. Remove a property in the image that set it.

## Inline widgets

Call `(define-inline-widget name parse draw edit)` from a Scheme module or a
module primitive. `name` is a symbol or string; re-registering a name replaces
its display definition. Register in the editor frame that will display the
widget. This does not define the procedure used when the source runs.

- `(parse syntax call)` receives `'scheme` or `'call` and the exact source text
  of the call. Return `#f`, or `#(start end state)` with zero-based, half-open
  UTF-16 offsets of the editable literal relative to `call`.
- `(draw state)` returns a plain-text label, or `#(label fraction)` to draw a
  slider with a thumb at `fraction` (between 0 and 1).
- `(edit state action)` returns replacement source text or `#f` for no change.
  Buttons and keys send `'activate`, `'prev` or `'next`; a slider drag sends a
  fraction from 0 to 1.

Keep callbacks synchronous and free of side effects: parsing and drawing run
during redisplay, including on opening a buffer. They do not evaluate the
buffer's code. See [Inline widgets and pictures](widgets.md).

## Build and load native libraries by hand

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

`load-module` uses the named path, relative to Edwin's working directory or absolute; `~/` expands to home. Module paths preserve their filesystem spelling, including non-UTF-8 bytes on Unix. `require` searches directories in order, trying `FEATURE.scm` before `FEATURE.so` (Linux) or `FEATURE.dll` (Windows) in each. A Scheme file must call `provide`; a successful native load through `require` provides the requested feature automatically. An explicit filename ending in `.so`, `.dll` or `.dylib` selects native loading, not the Scheme reader. `.dylib` is the macOS suffix; Edwin has no macOS module host. Successfully resolved paths are initialized once per Scheme runtime; symlink aliases share that path. A failed load at a resolved path is not retried until restart. Libraries are not unloaded or hot-reloaded. A frame of an edwind reached over SSH loads none: its Scheme comes from the other machine.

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
