# Edwin build steps

The step logs, moved from the README. They were written while Edwin was the `edwin/` directory of Workbench, so
the `crates/`, `web/`, `tests/`, `docs/DESIGN.md`, `nix/module.nix` and `nix/vm.nix` they name are Workbench's.

## Step E0: the core without a browser (done)

The E0 gate of the edwind spec (§17) passes: `edwin-scheme`, `edwin-headless` with no stubs, and the other checks.

- **Host layer and boot (R4.1, R4.11, R9.1).** `index.html` loads `host-browser.js` (stripped from `host-browser.ts`) first and calls
  `Ed.boot({host, frame})` once the core scripts and Scheme sources have loaded. Boot installs the first window
  on `*scratch*` in the page's existing frame and keeps its input focused if it already was. Passing a destroyed
  frame is rejected without consuming the one boot. Under Node, `require('./src/host-node.cts')` gives `createHost` and
  `loadEdwin`; then `Ed.boot({host})`. Boot loads `emacs`, `evil`, `org`, `ai`, `init`, then the user's
  `~/.config/edwin/init.scm` when the host has one. Each shipped file is a feature, so `(require 'org)` does not load it again.
- **Frames (R9.2, headless part).** Page elements are parts of a frame made by `Ed.makeFrame(root, parts)` and read
  with `frame.el(name)`. `selected-frame` is `#f` with no page. Per-frame window trees and minibuffers come with E3.
- **Language (R4.3–R4.10, R4.31–R4.34).** BigInt exact integers, R7RS ports and buffer ports
  (`open-buffer-output-port`), first-class environments, source locations, weak tables, record printers,
  `provide`/`require` over `load-path`, handlers before unwinding, a condition hierarchy, restarts, and a shadow
  stack capped at 10,000 frames.
- **Markers (R6.11, R6.12).** One routine, `shiftMarkers`, moves point and the other windows' points (after
  markers), the mark, Evil's marks and jumps and the temps (before markers) through every change, and undo
  puts back markers a deletion moved. `copy-marker`, `set-marker`, `marker-insertion-type` and the rest work as in Emacs.
- **Hooks (R4.22, R4.23).** `before-change-functions` and `after-change-functions` run for every change, undo
  included; `(edit-origin)` says `local`, `remote`, `server`, `disk` or `agent` (`Ed.withOrigin` sets it). A
  function that signals is reported and removed. Pre-command, find-file, save, kill-buffer, buffer-list-update,
  window-configuration-change and focus hooks are Scheme hook variables.
- **Advice, modes, buffer-locals (R4.24–R4.26).** `advice-add` with all six kinds; `define-minor-mode`,
  `define-derived-mode`; `make-local-variable`, `setq-local`, `defvar-local`, `buffer-local-value`,
  `kill-local-variable`, `default-value`, `put` and `get`.

Choices E0 made where the spec left one open:
- A minor mode's state is in `NAME-enabled` (without `-mode`), not in `NAME`: Edwin Scheme is a Lisp-1, so the
  variable cannot share the command's name. `define-minor-mode` takes `:variable` to name another.
- Called from Lisp with no argument, a mode command turns the mode on; as a command it toggles (as in Emacs).
- Shadow-stack entries are pushed when a compound procedure is entered, not at each call site, to stay under 10%.
- No rationals: `(exact 2.5)` is 2.5. `guard` tests its clauses before unwinding. The watchdog and `quit` are not
  under `error`, so `error?` is false for them and `guard` with `error?` does not catch them.
- `(newline)` stays the editor command from `emacs.scm`, as in Emacs; write a line break to a port with `write-string`.
- Retiring the localStorage stores and the importer (R4.12) wait for served mode (E3); the core already reaches
  storage only through the host.

## Step E1: edwind, the text daemon (done)

`server/` is edwind: a Node process that loads the core headless, keeps every shared buffer as an Edwin
buffer, sequences edits from any number of clients over `edit.sock`, journals them, saves atomically and watches
the files on disk. `crates/wb-cli` is `wb buf`, `wb eval`, `wb edit` and `wb repl` over the same socket.
`nix/edwind.nix` installs `share/edwin/{src,scm,server}` and `bin/edwind` (the workbench package links them); `nix/module.nix` has
`services.workbench.edit.*` and `workbench-edit.service`; `nix/checks.nix` has `edwin-ot`, `edit-conformance`,
`edit-crash` (about thirteen minutes: 1,000 kills) and `edit-disk`; `nix/vm.nix` step 10 covers R16.18's E1 part.

Layout of `server/`: `launch.mts` (CLI and signal relay), `main.mts` (config, start, listen, `--check`,
`--export`, evaluation, the E1 server commands), `session.mts` (one client: §7 messages), `sequencer.mts`
(rebase, apply, journal, ack, replay, undo),
`buffers.mts` (open, save, revert, disk changes, compaction, index), `journal.mts` (group commit, snapshots, the
image log), `files.mts` (text files, CRLF, atomic save), `paths.mts` (ids and the file authority of R14.8),
`watch.mts` (inotify, the line-then-character diff, the three-way merge), `proto.mts` (constants and field
checks). `src/ot.ts` is the OT library both ends share; `test/edit-client.mts` is the test client.

Running edwind by hand: `edwind --config edit.json` (see `loadConfig` in `main.mts` for the fields of
R15.4). On Unix, `notesDir` is required and the socket's directory must be yours and 0700.

Choices E1 made where the spec left one open, and where it had to deviate:
- **No `--permission` (R14.12).** Node 22 and 24 disable `fsync` and `fdatasync` under the permission model, and the
  journal and atomic save need both (R8.3, R8.7). `bin/edwind` runs with `--disallow-code-generation-from-strings`
  and `--max-old-space-size` (the intrinsics lockdown is in-process, next item); `main.mts` replaces every function of
  `child_process` before running the evaluator (`guardProcesses`, R4.45), and the Authority in `paths.mts` is the
  one check on file writes, with the unit's `ProtectSystem=strict` and `ReadWritePaths` behind it. The
  conformance suite checks the flags in effect and the guard (R16.16).
- **No `--frozen-intrinsics` (R14.11), since 2026-10-16.** The flag made the Scheme evaluator 2.3 times slower
  (gen mode, geometric mean of the server bench: 131 ms against 59): V8 leaves its fast paths for every
  object once any property of `Array.prototype` or `Object.prototype` is read-only. `server/lockdown.mts`
  does the flag's work with Node's own lists in every evaluator realm (`main.mts`, `worker.mts`, the notes
  thread), except that those two prototypes are sealed, not frozen: they take no new keys and lose none (the
  prototype-pollution case), but an assignment over one of their existing methods is no longer refused. The
  functions they hold are frozen. Iterator and generator prototypes keep read-only data properties instead
  of the flag's override accessors, which cost every for-of loop and generator step. The server thread logs
  `"lockdown":"locked"` on its `listen` line; `test/lockdown.test.mts` is the suite.
- **Stack size.** The Scheme cap of 10,000 frames (R4.34) needs about 7 MiB of JS stack in direct mode (about
  8.4 MiB in E2's generator mode); Node's default reaches about 1,500. E1 sized `--stack-size` from `ulimit -s`;
  `launch.mts` runs the server on a worker thread whose stack it sizes itself (32 MiB,
  `EDWIND_STACK_MIB`), so neither `bin/edwind` nor the unit depends on the soft limit. `guard` catches the JS
  stack running out as the `recursion-depth` condition when the stack is smaller than the cap. Browser frames
  keep the browser's depth.
- **Resend and replay acks wait for the disk.** A batch's `(cid, seq)` is recorded when it is applied, but a
  resend arriving before its `fdatasync` returns gets the ack only after it (R7.15 with R8.3). An open waits
  for any pending commit before attaching, then reads the committed state for replay or snapshot.
- **The journal is recoverable without its index entry.** Startup replays indexed journals first, then
  replays unindexed journals with recorded changes. The index timer need not run before an edit is
  acknowledged: the journal and its base are enough to recover its text and version.
- **Journal `ENOSPC`.** An append that fails rolls the batch back (text, history, version) and refuses the edit
  with `read_only` naming the error; the buffer stays read-only until a save or a restart. A save needs no
  append and clears it. Nothing acked is lost (R16.7). `EDWIND_FAULT=enospc-save|enospc-journal` injects the
  failure for the crash suite; the container has no quota filesystem.
- **A whole last journal line without its newline counts;** a torn one is dropped and logged (R16.6).
- **The watchdog interrupt reports as the `timeout` condition** (R14.13), with the deadline 2 s for frames and
  web, 30 s for `wb`; `server-edit` calls have none.
- **`server-edit-done` and `server-edit-abort`** are E1 server commands that finish a `wb edit --wait` (exit 0,
  saving if modified; exit 1) until frames exist (E3); a kill of the buffer also ends it with 1.
- **`name:` ids** attach to Edwin's own buffers; the server's special ones (`*Messages*`, `*scratch*` and the
  like) open read-only with the reason `server special buffer`. Files outside the writable paths open
  read-only with the reason `outside the writable paths` (R14.9); files over 32 MiB open read-only and
  unjournaled; non-UTF-8 files are `not_text`.
- **Undo.** Undoing one's own batch after a later batch of someone else is done by `OT.undoOps`: the inverse,
  transformed through everything after it, with complete undo pairs cancelled (`undo.of`, `undo.ofCid`), so
  a redo after an undo returns the text. A partial undo says so in `msg` (R6.17). Server undo batches are
  `undo: {g: "undo-…", of, ofCid}`.
- **Markers under concurrency (R16.3).** Markers that no deletion reached agree between every replica and the
  server. A marker at the boundary of a deleted range can legitimately differ by the length of a concurrent
  insert landing at that point: both sides apply Edwin's `shiftMarkers` rule, but see the operations in a
  different order. `ot.test.mts` states the property that holds; the frames' point stays where the user expects.
- **Edwin's key-value store** (`storage`) lives in `stateDir/storage.json`; compaction snapshots the text at the
  start of the retained history; journals compact at 4 MiB or 20,000 lines and after a save. The new snapshot
  is written as `<jid>.snap.new` and renamed over `<jid>.snap` once the compacted journal is in place, so a kill
  at any step leaves a journal whose base one of them matches (reload and `--check` try both).
- **`web.json`** is untouched in E1 (`editSocket`, `refusePaths` and the notes forwarding came with E2, R15.5; the
  `/edit` relay is E3); the module writes `refusePaths` into `edit.json` only. `/api/status`'s `edit` block
  (R15.11) came with E2 as well.
- **VM steps left for later phases:** `wb edit --wait` finished from a frame (E3) and the A7 migration dry run
  (E4). The other R16.18 steps run in `nix/vm.nix` step 10. The security suite's socket cases of R16.12 are in
  `edit-conformance` (start refusal) and the VM (another uid).
- **`CRASH_ROUNDS`** sets the kill count of the crash suite (default 1,000); `OT_RUNS` the fast-check runs
  (default 10,000); `EDWIND_LOG=1` streams edwind's log in the test harness.

### Windows: who can connect

On Windows, `socket`, `hubSocket` and `webSocket` are named pipes (`\\.\pipe\NAME`). The default edit
pipe is `\\.\pipe\edwin-USERNAME-edit`; the config, state and notes directories default to
`%APPDATA%\edwin`, `%LOCALAPPDATA%\edwin` and `%USERPROFILE%\notes`, respectively.
The daemon uses `USERPROFILE` for `~` on Windows (falling back to `os.homedir()`), not a
shell's potentially Unix-style `HOME`.

**The pipe is not owner-only.** Node's [`net.Server.listen`](https://nodejs.org/docs/latest-v24.x/api/net.html#ipc-support)
uses libuv, which [creates the duplex pipe with `NULL` security attributes](https://github.com/nodejs/node/blob/v24.22.2/deps/uv/src/win/pipe.c#L540-L550).
[Windows' default pipe ACL](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)
gives the creator, Administrators and LocalSystem full access and grants Everyone and anonymous accounts
read access. Other users can open a read-only connection; that grant does not include the write access
needed to send edit protocol requests. Administrators and LocalSystem can connect bidirectionally.
The username in the pipe name is not access control.

### Windows: file-backed buffer IDs (R6.1, §7)

Canonical IDs use `/` on the wire: `sub/file.txt` relative to `notesDir`, `~/sub/file.txt`
relative to the service home, or `C:/dir/file.txt` for other files. The daemon also accepts
native `\` and mixed separators on input, and translates to native paths in `server/paths.mts`;
it emits an uppercase drive letter and keeps the filesystem's spelling of existing components
rather than lowercasing filenames. On a case-insensitive volume alternate case spellings of an
existing file name the same buffer; a new file keeps its requested name. Unix IDs are unchanged.

Only drive-rooted absolute paths are accepted on Windows, not drive-relative, root-relative,
UNC, or device/extended namespace paths (such as `\\?\`). Empty components, `.` and `..`,
trailing dots or spaces, invalid filename characters (including `:` for alternate streams),
and DOS device names such as `NUL`, `CON.txt` and `COM1` are refused. Existing files and
parent directories are resolved by Windows before containment is checked, expanding 8.3 aliases
when possible; a path that cannot be resolved safely is refused. Write containment uses the
exact case of resolved components, so distinct case-sensitive paths cannot grant access to
one another. Refusals also compare configured spellings without case. A different drive is
outside the notes directory and any write root on the original drive. Explicit absolute IDs
outside the write roots remain read-only unless a refusal rule blocks them altogether.
File operations that act on the link itself (such as delete or rename) refuse a final Windows
symlink when its own spelling cannot be resolved safely. `rename-file` does not move directories
on Windows: its no-overwrite contract reserves the destination first, and Node cannot rename
over that reserved directory.

Private files and directories use Unix modes `0600` and `0700` where applicable. On Windows
the default config and state directories are in the user's profile and new files inherit access
rules from their containing directory. edwind does not set Windows ACLs; if you override these
locations, use directories with suitable access rules.

### Windows: atomic save

edwind flushes a temporary file in the target directory, closes it, and renames it over
the target. [Node's rename contract](https://nodejs.org/docs/latest-v24.x/api/fs.html#fsrenameoldpath-newpath-callback)
covers replacement of an existing file, not replacement of an open target. On Windows,
[libuv uses `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`](https://github.com/nodejs/node/blob/v24.22.2/deps/uv/src/win/fs.c#L2313-L2319);
an [open target can block replacement](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information#remarks).
On failure edwind reports the error, removes the temporary file, and leaves the original
and the unsaved buffer intact; it does not unlink or rewrite the target as a fallback.
The disk suite exercises both an existing target and a held Node read handle. Windows
sharing behavior with other applications and crash durability of the directory entry
are not verified; Node does not provide a Windows directory fsync here.

## Step E2: the Lisp machine (done)

E2 makes the server image a Lisp machine (spec §4 after E0, §5 sessions, §11, §12, R15.6): the evaluator runs
in generator mode so threads can block, be preempted, time out and stop in a debugger; every `call{form}` and
every `(:where 'server)` command is a thread; the image log replicates definitions to frames; the notes index,
the model layer and processes through the hub are server modules with Scheme primitives. `nix/checks.nix` has
the gates `edit-image`, `edit-notes`, `edit-address`, `edwin-bench` (the evaluator budgets), `edit-lisp`,
`edit-process`, `edwin-pool` and `edit-security`; wb-web forwards the notes endpoints and `sample` over `edit.sock`.

Layout added in E2 (`server/` unless said): `threads.mts` (the scheduler, held buffers, ask, timers,
blocking primitives; `scm/threads.scm`), `debug.mts` (the debugger, the inspector, apropos, find-definition,
room, list-threads, list-clients, the primitive registry; `scm/debug.scm`), `image.mts` (the image log and its
replication, `*image-log*`), `notes.mts` and `notes-parse.mts` (the notes index on a worker thread;
`scm/notes-syntax.scm` is the grammar), `worker.mts` and `jobs.mts` (the worker pool's Node host, with
`src/pool.ts`), `scm/address.scm` (block addresses, R6.14), `process.mts` and `hub.mts` (processes through the
hub; `scm/process.scm`), `models.mts` (backends,
`http-request`, credentials, `sample`, usage; `scm/models.scm`). Modules install through the extension points
of `main.mts` (`MODULES`, `defineCommand`, `onMessage`, `statusProviders`, `buffers.on`).

The evaluator in generator mode (R4.38, `src/scheme.ts`): the same compiler produces generator closures, run
with `yield*`, except for nodes that can call no compound procedure (constants, variable references, lambda,
calls to primitives with such arguments), which stay plain closures marked `.d`; a compound procedure keeps a
`gbody` for the generator path and a plain entry that drives it (`driveSync`), so JS callers (hooks, sort
predicates) still call procedures as functions. A thread yields `Block(promise)` (sleep, ask, join, I/O),
`PREEMPT` (its slice is over) or `Suspend(condition)` (the debugger); `ThreadState` and `switchTo` swap the
shadow stack, the handlers, the restarts and the parameter bindings. `loadEdwin(host, {mode: 'gen'})` selects
it; frames and workers stay in direct mode. Budget: the gen/direct geomean of `scheme-bench.mts` is 1.2x
(limit 3x); the shadow stack costs 8.4% (limit 10%). Both suites of `scheme.test.mts` run in both modes.

Choices E2 made where the spec left one open, and where it had to deviate:
- **Command threads are not preempted but do break.** A command thread (one `call{form}`, one server command)
  runs until it finishes, blocks or passes its deadline (R4.39), letting the event loop run every 20 ms so
  messages are read (interrupt, answer, edits to buffers it does not hold); nothing else runs in those breaks,
  since the thread is queued first again. Background threads get 5 ms slices round robin (R4.40). Deadlines
  count runnable time only: a blocked thread does not spend its 2 s (frames) or 30 s (cli).
- **Held buffers (R4.41).** A thread holds a shared buffer from the moment it edits it or makes it current
  (`set-buffer`, `with-current-buffer`, the call's `buf`) until its next blocking point or its end. Its edits
  (Edwin's edit log entries with origin `local`) are then sequenced as one batch in normal form, attributed to
  the caller (`by` with `via: "server"`, the frame's `cid`, R4.28); client edits to a held buffer wait in the
  sequencer and are rebased after it. A hold longer than 250 ms of runnable time ends the thread with the
  `timeout` condition; what it edited is still sequenced. A server batch (`replaceText`, undo, a second
  thread) on a held buffer first flushes the holder's pending edits, so history stays in rope order; the
  holder may then find its positions moved (recorded choice: holds do not block the server itself).
- **Handlers in direct nodes run in place and cannot block.** A primitive error raised from a `.d` node with
  handlers installed runs the handlers synchronously (R4.31 holds), but a handler that blocks there gets
  `cannot-block`; the generator path has no such limit.
- **The server runs on a worker thread** (`launch.mts`) with `resourceLimits.stackSizeMb` 32, so
  the 10,000-frame cap holds whatever `ulimit -s` is; the main thread relays SIGTERM and SIGINT without
  loading the server modules. Logs are
  written synchronously (`fs.writeSync(2, …)`) because a worker's `process.stderr` is an asynchronous relay.
  `--stack-size` left `bin/edwind` and the test flags; `EDWIND_NO_THREAD=1` runs on the main thread.
- **`timeout` and `thread-cancelled` never enter the debugger**; `quit` and `scheme-interrupt` are passive
  as before. `debug-on-error` defaults to true but applies to commands run for frames only: cli calls
  (R13.10) and background threads report. A thread suspended in the debugger is resumed by `interrupt`
  (`quit`) or `thread-kill` as any other; the debugger drops its session.
- **The abort restart ends a thread with the `aborted` condition** in the call's result (R4.37); `thread-join`
  sees `thread-cancelled`. A mutex a finished thread still holds is released.
- **Tail calls shape the backtrace.** `(define (f x) (car x))` shows only `car` at the signal: `f`'s frame is
  gone, as proper tail calls require. Locals by parameter name are those of live frames.
- **`define-command` accepts `(:where w)` after the interactive clause** (`set-command-where!`, both runtimes).
  `Server.command()` tries the JS server commands, then Scheme commands declared `server` or `both`; an
  interactive spec reads its arguments through `ask` when the call carries none. The image's six `image-*`
  commands are declared `server`. Frames send `call{cmd}` for them in E3 (R4.27); until then a frame that
  invokes one locally gets the E1 behaviour.
- **`ask` kinds** are `string`, `completing` (with `table`), `y-or-n`, `yes-or-no`, `number`, `char`; a cli
  caller gets `user-error` from `read-string` and friends (no minibuffer to ask).
- **Timers (R4.46)** accept seconds, `"N sec|min|hour"` and `"HH:MM"`; idle means no input from any client
  (`server.onInput`); each firing is a background thread named after the function.
- **`make-thread` from a thread run for a frame keeps that frame's `by`,** so a background thread's edits count
  as the frame's; timers' threads are the server's.
- **The primitive registry (R4.48)** is built at runtime: `def` captures each primitive's definer in the server
  image (frames skip it), and the registry reports name, arity, documentation, `where` (`server` for module
  primitives and marked ones, else `both`; no primitive is marked `frame` yet, a deviation to fill as frames
  grow), whether it blocks and its source line. `edwind --config … --primitives` prints it; `describe-function`
  says where a procedure runs. Named server commands and the Scheme commands of `debug.scm` are kept apart
  (`thread-list`/`list-threads`, `apropos-list`/`apropos`, `definition-of`/`find-definition`, `room-info`/`room`).
- **The debugger's keys are server commands** (`debug.scm`: `backtrace-mode`, `inspector-mode`); a frame that
  shows `*Backtrace*` runs them through `call{cmd}` with its point (E3 loads `debug.scm` in frames for the
  modes). `wb` reaches the same through `debugger-state`, `debugger-frames`, `debugger-eval`, `debugger-restart`,
  `debugger-continue`, `debugger-abort`, `inspect`.
- **R4.15 amendment (decided 2026-10-14 in the hypernotes thread, for E3 and later):** forms evaluated in a
  note's environment are not definitional for the image log (not appended, not broadcast). `image.record`
  inspects only the heads of top-level `call{form}` forms, so nothing in E2 conflicts; H1 implements it (see
  "Hypernotes H1" below).
- **The notes index parser runs on a dedicated `worker_threads` worker** (not the pool): `notes-grep` and
  `unlinked-mentions` block the calling thread while it searches (the sync channel remains for callers outside
  a thread). The pool's Node host compiles the lexer from a source string inside the worker and duplicates the
  built-in jobs (deviations recorded in `jobs.mts`).
- **The hub client (`hub.mts`, `server.hub`)** connects to `hubSocket` when edit.json names one (with none,
  edwind dials nothing and process primitives raise `hub-error` at once), answers the hello as
  `edwind/<build>`, sends one `watch` (R5.7) and keeps the session summaries current; it reconnects with a
  backoff (250 ms to 5 s, jitter) and re-attaches live processes with `pty.open {resume}` (no
  spawn). An unreachable hub is logged at debug level only. Conditions `hub-error`, `process-error`,
  `stale-object`, `no-leader` sit under `error`; status gains `hub`, `hubVersion`, `hubSessions`.
- **Processes (R4.43–R4.45, `process.mts`, `scm/process.scm`)** are hub PTY sessions with ids `ed-` + 16 base32
  chars; `make-process` takes `:name :command :shell :cwd :env :size :buffer :filter :sentinel :noquery`
  (default shell bash if the hub offers it, size 120x40). Output and exit run filters and sentinels on background
  threads, queued per process so chunks stay ordered; insertion at the process mark ignores read-only (as Emacs
  binds `inhibit-read-only`), with `by {kind: "server", thread: "process NAME"}`. `call-process` and
  `shell-command-to-string` use a PTY with `TERM=dumb NO_COLOR=1` (bash, sh, zsh only), strip ANSI and
  CR, and forget the corpse (`pty.kill forget:true`); `:timeout` signals `timeout`. `accept-process-output`
  returns at once when output arrived since the last call (Emacs). `M-x list-processes` is a server command
  rendering `name:*Process List*`. `kill-process`, like `delete-process`, makes the hub forget the session.
  `pty.resize` is not sent.
- **The §5 session API** (`wb.mts`, `scm/wb.scm`, `wb-*` hooks, `:card`) was removed on 2026-10-19: nothing
  called it (see "Edwin without Workbench").
- **The model layer (§12, R14.4–R14.7)** is `models.mts` with `scm/models.scm`. Backends are objects of two
  kinds, the ones the spec names (`anthropic`: Messages API, `x-api-key`; `openai`: chat completions, bearer);
  the default backend `anthropic` (until 2026-10-19 named `workbench`) is `models.anthropic` of `edit.json`, its models the tier values; a backend
  without a credential is usable only on a loopback origin (a local model server). The key is read from
  `$CREDENTIALS_DIRECTORY/NAME` at request time and never stored on the handle, and that directory is on the
  refusal list, so no client opens a credential file as a buffer; `http-request` takes `:method
  :headers :body :credential :credential-header :timeout :on-chunk`, retries 429/503/529 three times
  (`retry-after`, else 1 s doubling) under a 10 min deadline covering the tool rounds (at most 8). `sample`
  runs on a background thread per stream (`by {kind: "web", cid, device, tab}`), `cancel` interrupts it with
  the `cancelled` condition; four requests run at once and the rest queue (R12.13). One usage line per request,
  success or failure, goes to the log and `stateDir/usage.jsonl`; `model-usage` sums them. The server rebinds
  `gptel-make-anthropic`, `gptel-make-openai`, `gptel-backends` and `gptel-send` that `ai.ts` defines for
  frames, since those use `fetch` and browser-stored keys (R14.4). The commands (`gptel-send`, `gptel-abort`,
  `model-usage`) are in `scm/gptel.scm`, which a served frame loads after its own files, so its keys for
  `gptel-send` (`SPC g j`, `C-c i`, Org's `C-c RET`) run edwind's and not `ai.ts`'s; the rest of `ai.ts`
  (`gptel`, the menus, presets, rewrite) is still the page's own and works in the artifact only. Not in E2: Edwin's built-in tools for gptel
  and the confirmation flow (R12.10–R12.12), `gptel`, `gptel-rewrite` and presets (R12.9) on the server; a
  backend defined in `init.scm` runs before the module loads (define it after, or on feature `models`).
  Thread batches carry an undo group (`undo: {g: "thread-…"}`) so gptel output undoes like any writer's.
  Since 2026-11-09 the two kinds' wire formats are pi-ai's (README, deviations); `http-request` keeps Edwin's own
  HTTP engine, and the model calls keep its rules through the `fetch` pi-ai is given (`fetchFor`).

## Step E3: frames in the browser (done)

E3 puts Edwin into the page cards (spec §9, §10, R8.16–R8.20, R13.7): with `edit.frames` on, every page card
is an Edwin frame on a shared buffer served by edwind, the buffer the agent tools, the notes index and the
`wb` CLI already share. Nothing moves until the flag is on; with it off the CodeMirror page is as before and
the whole browser suite passes in both modes (`node tests/ui.mts <root>` and `WB_FRAMES=1 node tests/ui.mts
<root>`). `nix/checks.nix` gains `edit-anchors`, `edwin-markdown` and `edit-frame`; `ui` and `ui-frames` run the
browser suite in each mode, and the VM test turns `edit.frames` on.

Layout added in E3: `src/sync.ts` (the replica client: `Ed.sync`, `Ed.bootServed`), frames in
`src/editor-core.ts` (`Frame`, `Ed.makeFrame`, one text-change path `applyOps`) and `src/editor-prims.ts`
(frame commands, `Ed.setLeaderKey`, served boot), `src/markdown.ts` and `scm/markdown.scm` (markdown-mode),
`server/anchors.mts` (shared anchors and the frame commands), `console/index.html` (the `/edwin/` console),
`web/app.ts`'s frames block (lazy frames, keys, migration, R13.7 tools), and in wb-web `relay_edit.rs` (the
`/edit` relay), the `frames` key, `/api/info` `edit`/`editUp`, `/edwin/` static files and the board guard.

The wire (§7, R9.16–R9.17): each tab opens one WebSocket to `/edit`; wb-web opens one Unix connection to
`edit.sock` per tab and copies text frames to lines and lines to frames, parsing nothing. Close codes: 1003 for
a binary frame or a frame holding a newline, 1009 over 16 MiB either way, 1011 when edwind closes, 1012 when
wb-web stops, 1013 with no edwind. The browser sends its own `hello` with `kind: "frame"`.

Frames (R9.1–R9.15): a `Frame` owns its window tree, minibuffer, echo area, input textarea and popups; `E.root`,
`E.sel`, `E.mini`, `E.echo` are accessors onto the selected frame, so a frame-less runtime (edwind, the tests)
keeps one implicit tree. `Ed.makeFrame(el, {buffer, kind: "card"|"console", fontSize})` builds the DOM
(`.edwin-frame > .ed-windows + .ed-echo + .ed-presence + textarea.ed-input`, a menubar for the console) and
injects one stylesheet mapping Edwin's faces and markdown-mode's `--md-*` variables onto the board's tokens,
re-rendering on `data-theme` changes; geometry is read through `getBoundingClientRect` so a frame under the
canvas transform places point and popups correctly. The page keeps a frame only for cards in or within one
viewport of the view at zoom ≥ 0.45, at most 24 (LRU), and shows the first 12 raw lines otherwise; a replica
off-screen for 5 min is closed. Enter on a selected card focuses its frame; inside it every key is Edwin's
except the board leader; leader then Esc leaves (`Ed.hooks.leaveFrame`); Esc alone is Evil's. The mode line
shows `•` (unacked), `⚠ offline`, `⚠ disk` and `⟳` (a pending server call); presence from other writers'
`sel` is drawn with a colour per writer, an agent's cursor fading 5 s after its last edit.

The replica (R6.3–R6.23, §7): every text change goes through `applyOps(b, ops, origin)` (rope, markers, log,
change hooks with `(edit-origin)`, redisplay); local edits are grouped per command (an Evil insert session or a
run of self-inserts shares a group) and sent as one unacked batch with a queue behind it, composed while
waiting; incoming batches are transformed against inflight and queue with `ot.ts`, as the `ot-sim` model;
undo on a shared buffer is by group, inverse-transformed through history (`undo: {g, of}`), with the server's
`undo` command as the fallback for groups before the kept history, while local buffers keep snapshot undo.
Hash checks every 50 versions, `bad_edit`, `stale_base`, `read_only`, `slow_client`, `shutting_down` and a
reconnect follow §7; a divergence or a stale base puts the local text in `<name>~offline-<time>`; an image
epoch change hands the unsent batches to the page, which reloads the runtime with them.
Before the socket's close event, the frame skips writes to a closing or closed WebSocket. Unacknowledged
edits stay queued for reconnect; requests that could not be sent fail immediately.

Served boot (R4.11–R4.12): `Ed.bootServed({sources, transport, device, cid, pending})` boots from the eight
Scheme files edwind ships (`/edwin/scm/`), never from browser storage (an in-memory store replaces it),
connects, evaluates the user's `init.scm` from the `user-init` command, replays the image (`image?{from: 0}`;
`on-server` forms skipped), defines the server-only primitives as stubs that signal `server-only`, and binds
`wiki-candidates` (`capf-candidates`), `notes-directory`, `wiki-follow-function` and `resolve-ref-function`.
A `(:where 'server)` command runs on the server without blocking the command loop; `M-:` and friends evaluate
on the server in served mode, `M-x eval-in-frame` locally.

Anchors (R9.12): edwind holds a page's anchors as shared `after` markers (an insert at the anchor advances it,
as CodeMirror's `mapPos` did), moved by every sequenced edit, journaled as one `{"t":"a"}` line per change and
after disk batches, relocated after a disk revert by the prefix+quote rule the page used, sent in `meta` with
`ver`. Commands `anchor-add` (returns the id, which may differ from the requested one), `anchor-remove`,
`anchors`; primitives `anchor-add!`, `anchor-remove!`, `buffer-anchors`. Ink strokes are anchored as
`ink-<stroke>`; the page draws chips and ink at `frame.lineTop(pos)`.

markdown-mode (§10): faces `markdown-*` for the parity table, wiki links and block refs (the resolved text
shown except on the point's line), anchors, `key:: value` fields, priorities; task keywords come from ONE
table in `scm/notes-syntax.scm` shared with Org (`notes-set-task-keywords!` changes both); commands
`markdown-outline-enter` (the first RET on an empty item outdents; at level 0 it ends the list),
`markdown-demote`/`promote`, `markdown-todo-cycle` (`C-c C-t`, `S-<right>`/`S-<left>`), folding, `]] [[ gj gk`,
`wiki-follow`, `wiki-copy-ref`, `wiki-capf`, `journal-today`, imenu, `markdown-unlinked-mentions` (server,
`C-c C-u`; `C-c C-m` is `C-c RET`, which sends a chat).
Font-lock is incremental: 0.6 ms median per keystroke on a 10,000-line page (budget 2 ms).

Migration (R8.16–R8.20, Q3): with the flag on, a page node without `buf` is migrated once on load to
`notes/<slug>.md` under notesDir (`-2`, `-3`… on a clash), an empty file filled by `notes-fill`, which gives a
note the text only while it is empty, in one step (two tabs migrating at once fill it once; a note with other text
is a clash), its anchors re-created at their relocated positions, then `buf` is set and `text`/`anchors` dropped; wb-web's PUT guard keeps `buf` and strips `text`
when an older tab writes the board, and copies the board to `<host>.pre-edwind.json` once before the first
`buf` arrives. The page is held (no frame, no edit) until the board PUT carrying its `buf` is
answered 204, so the file never differs from the text of a board that lost that save; a 412 shows the conflict
bar rather than restarting the migration as R8.17 says.

Choices E3 made where the spec left one open, and where it had to deviate:
- **The focus tab is the enlarged card with its live frame**, not a second frame; the Editor view (Alt-4) is
  the second frame on the same buffer. Font size in cards is fixed at 13 px (no per-card size setting exists).
- **OT undo applies to shared buffers only**; `*scratch*`, `*Messages*` and config buffers keep the snapshot
  undo, so the standalone page and the headless suites are unchanged. Redo is a new plain group with the
  inverse ops transformed through later batches. A thread's edits made for a frame come back as a synthetic
  group `server-<ver>`.
- **A snapshot that arrives while batches are pending is not a loss when its text equals the acknowledged
  text** (edwind restarted without history): the pending batches are resent.
- **The `/edit` relay does not gate on wb-web's control connection**: it connects to `editSocket` and closes
  1013 on failure, so frames are not refused while the control connection backs off.
- **Anchors are `after` markers** (the contract text said `before`; CodeMirror's `mapPos(pos, 1)` behaves as
  `after`). An id already in use yields a server-chosen id; the caller reads it from the result.
- **The board guard treats `buf: null` as absent** and protects only nodes the PUT carries (a deletion stays a
  deletion); the pre-edwind copy is also made when a new node first carries `buf`.
- **`meta` carries `ver`** (not in the §7.3 table) so a frame can map anchor positions through its unacked
  edits. `sel` is sent from the post-command hook, throttled to 50 ms.
- **markdown.scm loads through org.scm's trailing `(require 'markdown)`**, after Org and before `init.scm`;
  Setext headings fold as paragraphs; emphasis markers stay visible as `markdown-markup`.
- **The `(image-server?)` predicate is `#f` in a frame**; `edwin-import-local-config` (importing the old
  browser-stored configuration into `~/.config/edwin/`) is not written: served mode simply never reads it.
- **Notes and files open as pages (decided 2026-10-15, reversing the spec's NG5/D6 as the default opener).** With
  frames on, `noteOpen` (the navigator, tasks, the journal, note ghosts) and `ghostOpen` (file ghosts of this host)
  open an Edwin page card on the file. edwind decides through the server command `visit-id`: the id it would visit
  the file under, or a refusal (the refusal list, not UTF-8, missing), or read-only (outside the writable paths,
  over 32 MiB). A refusal, a read-only answer, a ghost of another host and an edwind that is down keep the Emacs
  card; `open_in_emacs` and the Emacs button still make Emacs cards. A page with a file has an `fsIdent`, so the
  fs perspective shows it under its directory and a drag moves its file.
- **`rename-file` (R4.49, R6.1, R8.1, §7 moved)** is a server command, `[{src, dst}]` as POST /api/mv sends it;
  wb-web's `/api/mv` forwards to it whenever `editSocket` is set (refusals 400, 503 while edwind is down: nothing
  moves behind its back). Both ends pass `checkWrite`, so `/api/mv` is narrower than wb-web's own rule: the source
  may not be in or above the refusal list either, both ends must be in the writable paths, and edwind's own
  directories stay put. Node has no `renameat2`, so the destination is claimed first (an exclusive create, or
  `mkdir` for a directory) and the rename replaces only the claim. Buffers under the source keep their SBuf, jid
  and history and are updated before the first await, so the watcher never sees their files missing (R8.15 for
  renames). The moved records (old id, new id, time, `dir`) live in `index.json`, not only in the `mv` journal
  lines, so they outlive a kill, a compaction and a restart for their 24 h; a directory's record covers the ids
  under it, and an old id is sent on only while nothing is at the old path again. The answer adds `from` and `to`
  (the ids of both ends) for pages whose replicas are closed. No Scheme primitive yet: `rename-file` in a frame is
  still the browser store's.
- **Not in E3**: K4 (Edwin keymaps in the board's conflict checker) waits for the keymaps PR; a display-text
  mechanism in the renderer (block-ref text is a DOM post-pass) and an `imenuItems` hook are left for later.

## Step E4: Edwin is the only editor (done)

E4 retires CodeMirror (spec R9.21; Workbench DESIGN F-A39). With edwind served every page card is a frame, with no
flag: `edit.frames` and wb-web's `frames` key are ignored (the Nix option warns), and `ui-frames` and the
harness's `--frames` are gone, since `ui` runs frames. Without edwind (the demo, `edit.enable` off) pages are
read-only: no text authority runs there, so no editor is offered, and the board's own edits go through
`web/app.ts`'s page API (`pageEdit`, `pageSetText`, ...) to the node's text. The vendor bundle and
`tools/package-lock.json` no longer carry CodeMirror, `@replit/codemirror-vim` or lezer. Edwin's markdown `[[`
completion gains the hook `linkNames`, through which the board adds its card and folder names, so wiki links to
cards that are not files still complete. The address suite (now Workbench's `tests/address.test.mts`) runs the board's buffer addresses over
`TextDoc` (app.ts's line index) instead of `@codemirror/state`.

## Step DT3: attach anywhere (done)

A desktop frame attaches to an edwind on another machine, ex44's in particular, so its notes (and what ex44's
edwind does with them) are edited from the laptop with the laptop's own editor; and `-a` starts the user's own
edwind when none answers, as `emacsclient -a ''` starts an Emacs daemon. Both are edwinclient's since 2026-11-13
("edwin and edwinclient", below).

- **`--remote HOST:SOCKET`** attaches through ssh:
  `edwinclient -c --remote ex44:/run/workbench-edit/edit.sock journal.md`. The program runs
  `ssh -o BatchMode=yes -o ConnectTimeout=10 -W SOCKET -- ssh://HOST`. Unix uses a socket pair; Windows uses
  pipes and owns its `ssh.exe` in a job that ends it when the connection or editor closes. HOST is anything
  ssh takes (`user@host`, `host:port`, a `Host` of `~/.ssh/config`). BatchMode: ssh never asks on the terminal
  the frame holds, so keys come from the agent (or a ControlMaster connection, which also makes each
  connection cheap). edwind's socket directory is mode 0700, so the ssh user must have access to it.
  OpenSSH forwards Unix sockets by default
  (`AllowStreamLocalForwarding`). `EDWIN_SOCKET=ssh://ex44/run/workbench-edit/edit.sock` makes the remote
  edwind the default. On Windows both forms also work with `edwin.exe`. `EDWIN_SSH` overrides the executable,
  optional positional launcher words (as in `wsl.exe ssh`), and SSH options. Edwin splits on spaces without
  shell quoting and places `-o BatchMode=yes` before the override's SSH options.
- **Names.** A FILE argument that is not a path on this machine (not `/…`, `~…`, `./…` or `../…`) is a note on
  the remote host, named as under its notes directory (`journal.md`, `projects/edwin.md`); `./draft.txt` is a file
  here, and so is a full path, even when this machine has a notes directory at the same path. Inside, a full path under the remote notes directory is a note there; other names are files on this
  machine (DT1).
  On Windows absolute drive paths, backslash-rooted paths, and `.\` or `..\` prefixes also name local files.
- **The connection.** The start waits up to 30 s for the remote edwind to answer (a ping before hello, which
  draws an error reply and proves the whole path; since 2026-11-13 a local edwind is asked the same way) and otherwise exits with status 1 and ssh's reason ("Could not
  resolve hostname", "open failed: connect failed"), before the terminal or a window is taken. On Windows
  the diagnostic is written directly to the attached console unless stderr is redirected. The subsequent
  hello must receive welcome within another 30 s; a timeout or a connection that closes before welcome ends the
  client with status 1 and a message naming the edwind, restoring the terminal if taken. After welcome, a dropped connection is retried while the
  editor runs, as the browser's frames retry: the frame keeps its replica, edits wait in its queue, and ssh's
  reason goes in the log (`~/.local/state/edwin/edwin.log`). Remote latency touches only acknowledgements.
- **`-a`, `--start-daemon`.** When no edwind answers on `$EDWIN_SOCKET` or the user's socket, edwinclient runs
  `edwin-daemon` beside the program (DT4), which since 2026-11-15 returns once `$XDG_RUNTIME_DIR/edwin/edit.sock`
  answers ("edwin --daemon waits", below; edwinclient still allows 10 s after it), and attaches.
  The daemon outlives the frame. Without `edwin-daemon` (a cargo build), or if it fails and no edwind answers by
  then, edwinclient says why and exits with status 1 (until 2026-11-13 it edited on its own); a remote
  `$EDWIN_SOCKET` that does not answer ends the search before `-a` is asked. `EDITOR="edwinclient -a"` gives
  every commit message the same buffers as the window.
- **Checked by** `remote_notes_go_through_ssh` (through `tests/fake-ssh`, which joins ssh's standard streams to
  the socket here; also the failure message) and `dash_a_starts_the_daemon_and_attaches` (a stand-in
  `edwin-daemon` beside a copy of the binary; the frame shows in edwind's log); by hand through a real OpenSSH
  10.5 sshd on localhost: the window edited a remote note, saved, survived the remote edwind restarting (it
  reconnected and saved again), and reported a missing socket and an unknown host.
- **Not in DT3:** wb-web's `/edit` over HTTPS. wb-web accepts a frame only from its trusted front proxy (the
  `x-workbench-proxy-secret` header and `publicOrigin`), so a desktop client would need the proxy's own login;
  ssh reaches the same edwind with the user's keys and no new credential. Starting an edwind on the remote host
  (`-a` is local only), and one frame attached to two edwinds at once (`sync.ts` holds one connection per runtime).

## edwin and edwinclient (done)

Asked 2026-11-13: "edwin should be like emacs, edwinclient should be like emacsclient." Until then every `edwin`
attached by itself to the first edwind that answered, and `--standalone` or `EDWIN_NO_ATTACH` kept it apart. The
split is in Edwin itself, on every host, and the terminal stays the default of both programs.

- **One program, two names.** `edwinclient` is `edwin` run under that name (the last part of `argv[0]`). The
  package installs `bin/edwinclient` as a link to `edwin`; a cargo build gets it with
  `ln -s edwin target/release/edwinclient`. `edwin-daemon` is looked for beside the real file, so a link finds it.
- **edwin is emacs.** On Unix it never attaches: `$EDWIN_SOCKET` and the user's socket are not asked, its init file is
  `~/.config/edwin/init.scm`, every file is its own (DT1), and its start restores the snapshot. It keeps `-nw`
  (`-t`, `--no-window`), `-g`, `--geometry`, `-R`, `+LINE`, `-`, `--daemon` and `--fg-daemon`. `--standalone`,
  `--socket`, `--remote`, `-a` and `EDWIN_NO_ATTACH` are gone; given one of edwinclient's options, edwin says it is
  edwinclient's. `programs.edwin.defaultEditor` still sets `EDITOR=edwin`, the editor that never waits on a daemon.
  Windows also accepts `edwin.exe --remote` or a remote `$EDWIN_SOCKET`; otherwise it edits on its own.
- **edwinclient is emacsclient.** It always attaches: to the edwind `--socket PATH` or `--remote HOST:SOCKET`
  names, else to the first of `$EDWIN_SOCKET` and `$XDG_RUNTIME_DIR/edwin/edit.sock` that answers; a remote
  `$EDWIN_SOCKET` (`ssh://…`) that does not answer ends the search with ssh's reason, as `--remote` would. Its frame
  is the one DT1, DT3 and DT4 describe (notes are edwind's, every other file its own, a cold start). The edwind is
  found before anything is drawn: it answers DT3's ping within 30 s, local or remote, so a socket that accepts and
  says nothing, or closes, is no edwind. When none answers, edwinclient says so in one line and exits
  with status 1 without taking the terminal or opening a window: an edwind `--socket` or `--remote` names, with
  why; else the sockets it tried and `edwin --daemon` or `-a` (with neither variable set, `--socket` or
  `XDG_RUNTIME_DIR` and `edwin --daemon`). It never edits on its own. `-a` (`--start-daemon`) starts the user's
  edwind when none answers (DT3), and when that fails says why and exits with status 1; when `edwin-daemon`
  refuses because an edwind answers by then (another `edwinclient -a` started it), edwinclient attaches to that
  one. `-a` has nothing to start for an edwind that `--socket`, `--remote` or a remote `$EDWIN_SOCKET` names.
  `-t` (`-nw`, `--tty`) asks for a terminal frame, the default, and `-c` (`--create-frame`) for a window, which
  `--geometry` sizes; `-g` is edwin's.
  Both a frame and `-e` start the 30 s wait for welcome when they send their first hello. If welcome does not
  arrive, or the connection closes first, edwinclient names the edwind and the reason and exits with status 1;
  a terminal frame logs the diagnostic in `edwin.log` and sends it to stderr (before restoring the terminal
  on Unix, after on Windows). A close after welcome starts the frame's usual reconnect.
- **`-e`, `--eval`.** The arguments after it are Scheme forms, not files (a FILE before it is one too, as
  emacsclient takes it), and at least one must follow it. edwinclient says hello as a client of kind `cli` (device
  `edwinclient`) and sends the forms as `call`s, one after another; a cli client's failing form answers with its
  error at once instead of waiting in the debugger. Each value goes to standard output as `write` prints it,
  followed by a newline: one line a form, unless the printed value holds a newline itself (a symbol's name can).
  The first error goes to standard error and ends the run with status 1; the forms after it are not sent. No frame
  is made and the terminal is not touched. It works with `--socket`, `--remote` and `-a`. A definitional form sent
  this way (`define`, `set!`, `define-key`, `add-hook!`, ...) enters edwind's image log, as `cli@edwinclient`, and
  reaches every frame, as one typed in a frame does.
- **Not taken from emacsclient:** reusing a frame that exists, and `-n` (`--no-wait`). Every edwinclient is a frame
  of its own and blocks until it ends, as `$EDITOR` wants. What an `-e` form writes to its output port is not
  printed, only its value.
- **Checked by** the pseudo-terminal suite: `edwin_never_attaches` (an edwind answers on both sockets; the user's
  init binds a key, the note is written to the disk, and edwind opens nothing for edwin),
  `edwinclient_without_an_edwind_says_so_and_leaves_the_terminal_alone` (also a socket that closes unanswered,
  neither variable set, and `-a` without `edwin-daemon`), `edwinclient_times_out_waiting_for_welcome` and
  `edwinclient_reports_close_before_welcome` (a stub answers the ping then stalls or closes after hello; both a
  frame's terminal restoration and `-e`'s error), `dash_a_starts_the_daemon_and_attaches` (also an
  `edwin-daemon` that refuses because an edwind started meanwhile), `eval_prints_values_and_stops_at_an_error` (a
  definition read back by a second edwinclient), `help_version_and_bad_options_need_no_terminal` (also the
  command lines main.rs and main.ts must read alike), and DT1's and DT3's attached tests, which run edwinclient
  now. The package's install check runs `bin/edwinclient` through its link.
  The window suite's `edwinclient_c_is_a_frame_of_edwind_in_a_window` needs Xvfb, as DT2's tests do. By hand on
  ex44 with the package and a throwaway home: `edwin --daemon`, `edwinclient -e` (the definition was in the image
  log as `cli`), `edwinclient` with no daemon, and `edwin` beside the running daemon (edwind saw no connection).

## `+LINE:COL` on the command line (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package cli-line-col): `edwin +L:C FILE` and `edwinclient +L:C FILE`
start with point on line L, column C, as `emacs +L:C` and `emacsclient +L:C` do; until then `+3:5` was a file name.

- **What it reads.** `+LINE:COL` beside `+LINE` and `+`, in `native/js/main.ts`'s parseArgs, for edwin and
  edwinclient alike (both start through it), in the terminal and the window. As before, the position applies to
  the first file. Any other argument starting with `+` (`+3:`, `+:5`, `+x`) is a file name, as Emacs takes it;
  `./+3:5` or `-- +3:5` names a file that looks like one.
- **COL is characters, from 1.** The point moves COL-1 characters (code points, so a character outside the BMP is
  one) from the start of the line, never past its end: a COL past the end stops there, and in Evil's normal state
  the cursor then sits on the line's last character, as Vim puts it. COL 0 is column 1, as LINE 0 is line 1, and a
  LINE past the last line is the last. Choice: characters, the plan's default. The alternative is display columns
  (a tab to the next multiple of 8, a wide character two cells), what Emacs's `move-to-column` does; changing it is
  the one loop in main.ts's start().
- **main.rs needed no change.** It acts on the command line before V8 only for the window, the edwind and usage
  errors, and an argument that does not start with `-` never sets any of them; so `+3:5` and a malformed `+...`
  are both left to main.ts, which takes the malformed one as a file name and refuses neither. The two readers
  agree without a second parser (062d316's rule: a line main.ts refuses must not attach or start a daemon first).
- **Not in it:** a position per file (`emacs +3 a +5 b`); `+LINE:COL` applies to the first file, as `+LINE` did.
  No new file, so no README layout row; and no check in nix/checks.nix: the tests are the pseudo-terminal suite's,
  which `nix build .#edwin` runs (the package's cargo test).
- **Checked by** the pseudo-terminal suite: `plus_line_col_puts_the_cursor_on_that_cell` (the cell the cursor is
  drawn on for `+3:5` is four right of the one for `+3`, and `x` deletes that character),
  `plus_line_col_counts_characters_and_stops_at_the_line_end` (a character of two UTF-16 units, a column past the
  end, column 0, a line past the last, and `+3:` as a file name) and `edwinclient_plus_line_col_places_the_cursor`
  (attached to a throwaway edwind). `nix build .#edwin` runs them; `edwin-typecheck` checks main.ts.

## edwin --daemon waits, and two starts give one edwind (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `cli-daemon-start`): `edwin --daemon` returned about 350 ms
before its edwind listened, so `edwin --daemon && edwinclient …` could find no edwind; and two starts at once
could both pass the check and both run edwind, the later one taking the socket from the earlier (edwind unlinks a
socket it finds and binds its own) while both use one state directory.

- **A start returns once the socket answers.** `edwin --daemon` (edwin-daemon in the background) starts edwind and
  then waits until something accepts on its socket, up to 30 s. When edwind dies first (or is slower than that) it
  says so with the log's path and exits with status 1. With `EDWIND_CONFIG` the socket is the one edwind reads
  from that config (edwind's own `loadConfig`, so the default and `~` are edwind's).
- **`edwin-daemon --wait`** starts nothing: it returns with status 0 once the user's socket (or `EDWIND_CONFIG`'s)
  accepts, and with status 1 after 30 s. It is for a caller that needs the socket, such as a service's
  `ExecStartPost` (`cli-unit-readiness`).
- **The lock.** Without `EDWIND_CONFIG` a start takes `~/.local/state/edwin/edwind.lock` (`$XDG_STATE_HOME`) with
  flock before its check and keeps it until the edwind it started answers, so a start never sees "nothing answers"
  while another start's edwind is coming up. edwind never gets the descriptor (`9>&-` on both launches): an edwind
  that crashes leaves no lock held, and a start killed mid-way releases it with its process. A start whose edwind
  never answers lets go after its 30 s; another start waits up to 40 s for the lock, then makes its own check.
- **Statuses.** A start that waited on the lock and then finds an edwind answering lost a race: status 3 ("another
  start started the edwind on …"). One that finds an edwind answering at once keeps status 1 ("an edwind already
  runs on …"). After status 0 or 3 the socket answers, so `edwinclient -a`, which attaches after any refusal,
  attaches to the winner.
- **The foreground start** (`edwin --fg-daemon`, what the user service runs) takes the lock for its check as well.
  It cannot keep it across `exec` without edwind inheriting it, so a detached helper (one node process, the same
  wait) holds it until that edwind answers, at most 30 s. A service start and a manual `edwin --daemon` at the same
  moment give one edwind too.
- **Choices.** Status 1 for "already runs" is kept, as the plan's default until the owner agrees otherwise; the
  alternative is status 3 for every refusal because an edwind answers, which `RestartPreventExitStatus=3` in a unit
  would then cover in full (today it covers only the lost race). The lock is held until the socket answers rather
  than only across the check and the `setsid`, as the plan worded it: the shorter hold leaves the 350 ms window in
  which a second start sees nothing answering. The timeouts are fixed (30 s, 40 s for the lock), as edwinclient's
  are, rather than options.
- **Not in it:** a lock under `EDWIND_CONFIG` (that path never checked for a running edwind, and still does not);
  argument checking and usage (`cli-daemon-args-and-edwind-usage`); the unit's readiness (`cli-unit-readiness`).
  edwind's own `stop()` unlinks the socket path last, after it stopped listening, so a new edwind that binds in that
  moment loses its socket. A start does not wait for a stopping edwind to exit; the check waits for each edwind
  it stops to be gone before the next start.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-daemon` (`test/daemon.test.mts`, real edwinds from the
  package under a throwaway `HOME` and `XDG_RUNTIME_DIR`): a start returns with the socket answering and a second
  is refused with status 1, while edwind holds no descriptor of the lock and the lock is free; `edwin --daemon &&
  edwinclient -e 1` prints 1 a hundred times in a row, each with a fresh edwind; two starts at once, five times,
  give statuses 0 and 3 and one edwind, and a second start 50, 150 and 300 ms after the first still gives one; the
  service start and `edwin --daemon` together give one edwind (the service's), and the helper lets the lock go;
  `--wait` returns only once the socket answers; a start and `--wait` whose edwind dies (a socket directory of mode
  755) fail after 30 s and leave the lock free; and `EDWIND_CONFIG` with a socket of its own (and a config edwind
  refuses, refused before anything starts).

## The window's tests in the package check (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package cli-gui-tests-in-check): `native/tests/gui.rs` runs inside
`nix build .#edwin` under Xvfb with xdotool, xprop and lavapipe, instead of skipping there; until then the
sandbox had no display and no GPU adapter, so DT2's window tests and its offscreen renders passed without running.

- **What the check has.** `nix/edwin.nix` gives the check phase Xvfb, xdotool and xprop (`nativeCheckInputs`),
  and Mesa's software Vulkan driver, lavapipe, as the only driver the Vulkan loader sees (`VK_DRIVER_FILES`, the
  `lvp_icd` file of `mesa`). The binary under test is `target/`'s, which gets its RPATH to the window's libraries
  only in `postFixup`, after the tests, so `preCheck` puts them on `LD_LIBRARY_PATH`. Mesa and the X tools are in
  the check's closure only, not the package's.
- **A skip fails there.** cargo test hides what a passing test prints, so a test that skipped and one that ran
  are both `... ok` in a build log. Every skip of the window's tests goes through one function, `skipped` (in
  `native/tests/gui.rs`, and in the render tests of `native/src/gui/mod.rs`), that fails the test when
  `EDWIN_TEST_REQUIRE_GUI` is set; the package's `preCheck` sets it. The skips it covers: no Xvfb or xdotool, an
  Xvfb that did not start, no window (`cannot open a window`: no adapter or no window libraries), no node for the
  edwinclient test, and no font or no adapter for the offscreen renders. Without the variable, as in a plain
  `cargo test` on a machine without Xvfb, they skip as before. Choice: fail on a variable. The alternative is
  `--nocapture` and a grep of the log for `skipped`, which floods the log with every test's output and proves only
  what the grep looks for.
- **Not in it:** the latency budget, `keystroke_to_screen_latency_budget`, stays `#[ignore]`d (timing on a shared
  builder is noise; it runs by hand, as DT2 says). Wayland is still not run (no compositor in the sandbox). xprop is
  there for `cli-window-identity`'s WM_CLASS and title test; no test here calls it yet. No new file, so no README
  layout row; and no check in nix/checks.nix: the tests are the package's own cargo tests, which `nix build
  .#edwin` runs (`nix flake check` does not build the package).
- **Checked by** `nix build .#edwin` on ex44: the log shows `tests/gui.rs` with 3 passed and 1 ignored
  (`keys_and_clicks_edit_and_wq_leaves_zero`, `the_close_button_asks_about_changes`,
  `edwinclient_c_is_a_frame_of_edwind_in_a_window`) and the unit tests `a_model_draws_its_faces_text_and_cursor`
  and `another_writer_is_a_bar_and_a_name_tag` passed, each of which would have failed had it skipped; three
  builds from scratch in a row passed (the window suite takes about 2.3 s). The same build without Xvfb and
  xdotool (the three window tests: `needs Xvfb and xdotool`), and again without the Vulkan driver (the two renders:
  `no graphics adapter`), failed in its check phase.

## edwin-daemon and edwind check their command lines (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `cli-daemon-args-and-edwind-usage`): edwin-daemon read only its
first argument and ignored the rest, so `edwin --daemon FILE` started a daemon and dropped FILE, and an unknown
option was not noticed; `edwind --help` and bare `edwind` answered with one raw usage line and status 2, and said
nothing of how a user starts one.

- **edwin-daemon reads the whole line first**, before `XDG_RUNTIME_DIR`, `EDWIND_CONFIG`, any directory, the lock
  or edwind. `-h`/`--help` prints its usage on stdout with status 0 (also with no `XDG_RUNTIME_DIR`). An unknown
  option (and `--`), or both `--fg` and `--wait`, prints what is wrong and the usage on stderr with status 2. Any
  other argument is a FILE: "the daemon opens no files (FILE); once it runs, edit them with edwinclient FILE",
  status 2. `edwin --daemon` and `edwin --fg-daemon` hand edwin-daemon every argument after themselves (as
  before), so `edwin --daemon --help`, `edwin --daemon --bogus` and `edwin --daemon FILE` get the same answers.
  Status 2 is apart from 1 (did not start, or one already runs) and 3 (another start started it), so a unit's
  `RestartPreventExitStatus=3` (`cli-unit-readiness`) does not cover a usage error. Bare `edwin-daemon`,
  `--fg` and `--wait` are unchanged, and `edwinclient -a` runs it with no arguments.
- **edwind.** `-h`/`--help` prints a usage that says what each option does and that your own edwind starts with
  `edwin --daemon`, on stdout with status 0, wherever it stands on the line (before the config is read). Every
  usage error says what is wrong in one line, then the usage, on stderr with status 2: bare `edwind` (or any line
  without `--config`) says "no --config PATH. To start your own edwind, run `edwin --daemon` ..."; an unknown
  option, `--config` or `--export` with nothing after it, and a file argument each say so. The lines that worked
  (services.edwind's `--config /etc/edwind/edit.json`, `--check`, `--export DIR`, `--write-roots`,
  `--primitives`) parse as before, after `lockdown()` and `guardProcesses()` as before.
- **Choices.** `edwin --daemon FILE` is refused in edwin-daemon, not in native/src/main.rs as the plan's "Where"
  had it: main.rs already hands edwin-daemon the rest of the line, so one reader checks it and the two cannot
  disagree (the alternative, a check in main.rs too, would also need its own copy of the message). The refusal is
  status 2, a usage error, rather than 1. In both programs the line is read in order and the first problem or
  `--help` answers: `--bogus --help` is refused, `--config NONE --help` prints the usage. A FILE is refused
  rather than visited by the new edwind; the alternative, the daemon visiting it at start, would make the start
  open a buffer no frame asked for.
- **Not in it:** `edwin FILE --daemon` (`--daemon` not first) is still main.ts's "unknown option --daemon", status
  2, as before. No new file; the README row of `test/daemon.test.mts` and the edwin-daemon check grew.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-daemon` (`test/daemon.test.mts`): `edwin-daemon --bogus`,
  `edwin --daemon --bogus`, `edwin --fg-daemon -x`, `--fg --wait`, `edwin --fg-daemon --wait` and `--wait --` give
  status 2 with the usage on stderr; `--help` and `-h`, through edwin-daemon and through `edwin --daemon` and
  `--fg-daemon`, give status 0 and the usage on stdout with no `XDG_RUNTIME_DIR` and an `EDWIND_CONFIG` that does
  not exist; `edwin --daemon a.txt`, `--fg-daemon a.txt`, `--daemon +3 a.txt`, `--daemon -` and `edwin-daemon
  --wait a.txt` give status 2 and the FILE message, and a.txt is not made; and in every one of those no edwind
  runs, the socket does not answer, and neither the run directory nor the state directory (with its lock) was
  made. Bare `edwind` gives status 2 and names `edwin --daemon`; `edwind --help`, `-h` and `--config NONE --help`
  give status 0 and the usage on stdout; `--bogus`, `--config X --bogus`, `--config`, `--config X --export` and
  `a.txt` give status 2 with their line and the usage. `edit-lockdown`, `edit-security`, `edit-conformance` (which
  runs `edwind --check`) and `edwin-typecheck` pass with server/main.mts changed.

## The window is edwin, and `--title` names it (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `cli-window-identity`): the window carries app_id and WM_CLASS
`edwin`, and `--title NAME` sets its title, so compositor rules can match the scratch and calculator frames (niri
matches app-id and title; KWin's rules match the window class and title).

- **The name.** `native/src/gui/mod.rs` opens the window with winit's `with_name("edwin", "edwin")`: on X11 that
  is `WM_CLASS(STRING) = "edwin", "edwin"`, on Wayland the xdg-toplevel app_id `edwin` (winit's Wayland side takes
  the same name). Until now X11 got winit's default, the program's name (`edwinclient`'s window was
  `"edwinclient", "edwinclient"`), and Wayland got no app_id at all. Choices: one name for both programs, the plan's
  default (decision 17); the alternative is `edwinclient` for a client's windows, which would let a rule tell a
  frame of edwind from a standalone edwin. Both halves lowercase, so an X11 rule and a Wayland one match the same string
  (an Xwayland window's app-id is usually its class); the alternative is ICCCM's capitalised class,
  `"edwin", "Edwin"`, as Emacs has.
- **`--title NAME`** (and `--title=NAME`), for edwin and edwinclient alike: the window opens with that title and
  keeps it whatever the frame shows; without it the title is `Edwin` until the frame draws, then `BUFFER - Edwin`,
  as before. NAME is the next argument whatever it looks like (as Emacs takes `-T`'s), so it is never a file to
  edit; a missing or empty one is a usage error, status 2 (`--title needs a name`). Both readers of the command line
  take it alike: `main.rs` hands it to the window, `main.ts` checks it and skips it. In a terminal frame, or when no
  window opens and the program falls back to the terminal, it is accepted and does nothing. Choice: ignored there;
  the alternative is the terminal's own title (OSC 2), which nothing asks for.
- **The window's tests** (`native/tests/gui.rs`) find a window by a title of their choosing, and wait for the
  frame's first draw (`startup first draw` in the frame's log, under `EDWIN_TRACE`) as well, since a window titled
  by `--title` is there before the frame draws in it. xprop is checked for with Xvfb and xdotool, so a machine
  without it skips (and the package's check fails) rather than panicking.
- **Not in it:** Wayland's app_id is set but not tested: there is no compositor in the sandbox. The owner checks it
  on niri and Plasma. No `.desktop` file (and so no `StartupWMClass`); the callers that pass `--title`
  (`fleet-org-scratch`, `fleet-calc-key`) are the fleet's; `-n` is `cli-no-wait`. No new file, so no README layout
  row; and no check in nix/checks.nix: the tests are the package's own cargo tests, which `nix build .#edwin` runs.
- **Checked by** `nix build .#edwin` on ex44: `tests/gui.rs` 4 passed, 1 ignored (the latency budget), with
  `the_window_is_edwin_and_title_names_it_for_good` (WM_CLASS `"edwin", "edwin"` and the title `a.txt - Edwin`
  without `--title`; with `--title org-scratch` and with `--title=org-scratch`, WM_CLASS the same and
  `_NET_WM_NAME` and `WM_NAME` still `org-scratch` after the frame drew and an edit) and
  `edwinclient_c_is_a_frame_of_edwind_in_a_window`, now opened with `-c --title org-scratch` as the scratch popup
  will be, asserting the client's WM_CLASS is `"edwin", "edwin"` (it was `"edwinclient", "edwinclient"`) and that
  the title stays. `tests/terminal.rs`: `--title` with no name and `--title=` are status 2 for both programs
  (`help_version_and_bad_options_need_no_terminal`), and `--gui --title b.txt a.txt` with no display edits
  `a.txt` in the terminal and never makes `b.txt` (`a_window_without_a_display_is_the_terminal`). Also
  `nix flake check` (with `edwin-typecheck` over `native/js`).

## The user unit is ready when its socket answers (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `cli-unit-readiness`): programs.edwin's user unit was
`Type=exec`, so systemd called edwind started as soon as `edwin --fg-daemon` was exec'd, about 350 ms before the
socket listened, and a unit ordered `After=edwind.service` could start, connect and find no edwind.

- **Ready means listening.** The unit (`systemd.user.services.edwind` in nix/edwin-module.nix) runs
  `ExecStartPost=edwin-daemon --wait` from the package: the unit stays `activating` until something accepts on
  `$XDG_RUNTIME_DIR/edwin/edit.sock`, and only then is `active`, so units ordered after it, and
  `systemctl --user start edwind` itself, return with the socket answering. The post command gets the unit's own
  environment, so it waits on the socket the foreground start uses.
- **A dead start fails at once.** systemd gives `ExecStartPost` the main process's pid in `MAINPID`, and `--wait`
  gives up as soon as that process is gone (it asks the socket first, so an edwind already answering still counts).
  `Restart=on-failure` starts edwind again a second later, and an edwind that keeps crashing reaches systemd's
  start limit (5 starts in 10 s) and the unit is `failed` (`start-limit-hit`). Without the `MAINPID` check each
  crashed start sat in `start-post` for the full 30 s, `systemctl --user start edwind` and the units after it
  blocked that long, and at one start per 31 s the limit was never reached: it retried forever (measured on ex44
  with transient user units shaped like this one, a real edwind refusing a mode-755 socket directory: with the
  check `failed`, `start-limit-hit` and 5 restarts within 10 s; without it still `activating` after 76 s).
- **A hung start is retried without end.** An edwind that runs but never listens is given up on by `--wait` after
  30 s (well inside systemd's start timeout); systemd stops it and starts it again a second later. One start per
  31 s never reaches the default start limit, so the unit keeps retrying, each start blocking for 30 s, until
  stopped (measured as above with a main process that never listens: a restart every 31 s). The alternative is
  `StartLimitIntervalSec` long enough to count 31 s starts (e.g. 300 s), which would also count the owner's own
  restarts against the limit; not done.
- **Status 3 is not retried.** `RestartPreventExitStatus=3`: the foreground start exits with 3 when it waited on
  the lock while another start (a manual `edwin --daemon`) brought up the edwind on the socket. Retrying would only
  meet that edwind again. The unit is then `failed`, with status 3, while the other edwind serves.
- **Choices.** `ExecStartPost` and the existing `Type=exec` rather than socket activation (systemd holding the
  socket and handing it to edwind, which today binds its own and would need to accept a passed one) or
  `Type=notify` (edwind calling sd_notify, a change to server/main.mts, which ex44's public edwind shares); both
  remain open. `RestartPreventExitStatus=3` rather than `SuccessExitStatus=3`: with the latter a lost race would
  leave the unit `inactive` instead of `failed`; one line to change if the owner prefers it.
- **Not in it:** status 1 from the foreground start ("an edwind already runs", found at once with no wait on the
  lock) is still retried by `Restart=on-failure` until the start limit, then the unit fails, as before
  (cli-daemon-start kept status 1 for that). No test boots a user manager: the check evaluates the unit, and the
  behaviour of `--wait` is the edwin-daemon check's. No new file, so no README layout row.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-module`: the evaluated system's rendered `edwind.service`
  has exactly the lines `ExecStart=…/bin/edwin --fg-daemon`, `ExecStartPost=…/bin/edwin-daemon --wait`,
  `Restart=on-failure`, `RestartPreventExitStatus=3` and `RestartSec=1` among those that start and restart it (the
  same check with the `RestartPreventExitStatus` line removed from the module fails with both sides printed); and
  `nix build .#checks.x86_64-linux.edwin-daemon`, whose `--wait` cases return only once the socket answers, fail
  after 30 s when edwind dies, and fail within 5 s when the edwind `MAINPID` names dies (with an edwind `MAINPID`
  names alive, `--wait` returns once it answers; a `MAINPID` that is not a pid is refused with status 2).

## `-f COMMAND`: a command run in the new frame (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `cli-funcall`): `edwinclient -f NAME` runs the command NAME in
the frame it opens, delivered as the key `<cmd:NAME>`, as `emacsclient`'s callers use `-e '(NAME)'` and `emacs -f
NAME` does. It is the one way the calculator key, the mail notification and the git alias will open Edwin on a
command (`fleet-calc-key`, `mail-fleet-notify-edwin`, `git-fleet-retire`). `-e FORM` stays what it was: forms
evaluated in edwind, with no frame.

- **Both programs.** `-f COMMAND`, `--funcall COMMAND` and `--funcall=COMMAND`, for edwin and edwinclient alike,
  in the terminal and the window. Choice (decision 17, which named no default): edwin too, because
  `git-fleet-retire` makes `mg` `edwin -f vc-status`, and one parser serves both programs; the alternative is
  edwinclient only, a `client &&` in main.ts and an `if client` in main.rs.
- **A name, never a form.** COMMAND is the next argument whatever it looks like (as `--title`'s NAME is), and must
  be made of printable ASCII letters, digits and `! $ % & * + - . / : = ? @ ^ _ ~`: nothing that could open a
  form, a string, a comment or a key name. Anything else (`(delete-file "a.txt")`, `quick calc`, `a;b`) is a
  usage error, status 2, and so is a missing or empty COMMAND. Both readers of the command line check it alike
  (main.rs's `command_name`, main.ts's `COMMAND_NAME`), so a refused `-f` never attaches to edwind, starts one
  with `-a` or opens a window first. The name is only interned, never read or evaluated. Choice: ASCII only,
  which every shipped command name is; the alternative is any character but those, which would need the two
  readers to agree on Unicode's whitespace.
- **When it runs.** After the init files (edwind's for edwinclient, `~/.config/edwin/init.scm` for edwin) and
  the files on the line, once the frame is made and `+LINE[:COL]` has placed point, so `+2 -f upcase-word f.txt`
  acts on line 2. The key is fed before any typed key can reach the frame. A command declared `(:where 'server)` runs in edwind, as from `M-x` (`-f image-log` shows
  edwind's `*image-log*`).
- **A name that is no command** (unbound, or a function that is not interactive, such as `car`) is checked once
  the init files have run and before any file is visited or a frame drawn: the program gives the terminal back,
  says `NAME is not a command` and exits with status 1. Choices: status 1, since the line was well formed and
  only the editor's commands could tell (status 2 stays for usage errors); and exiting rather than opening the
  frame with the error in the echo area (as Emacs does), which is what the package asks for, so a script can
  tell.
- **One `-f`.** A second is a usage error (`-f runs one command; give it once`). Fed together, a second command's
  key would be read by the first's prompt (`find-file`'s minibuffer, an operator) as its answer. Choice: once,
  which every caller in the plan needs; the alternative is Emacs's chain, each command fed only once the one before
  has returned to the top level (src/ai.ts's feedAtTopLevel waits that way).
- **`-f` with `-e`** is a usage error (`-f runs a command in a frame, and -e opens none`). After `-e` every
  argument is a form, so a `-f` there is one, as before.
- **Not in it:** passing arguments to the command (it is called interactively, and prompts in the frame as from
  `M-x`); `-n` is `cli-no-wait`. The `desktop-only` stubs in scm/init.scm are untouched: none of them is this.
  No new file, so no README layout row; and no check in nix/checks.nix: the tests are the pseudo-terminal
  suite's, which `nix build .#edwin` runs.
- **Checked by** `nix build .#edwin` on ex44 (`tests/terminal.rs` 30 passed), with
  `funcall_runs_a_command_in_the_frame` (`+2 -f upcase-word f.txt` makes line 2 `THREE four` with no key typed
  before `:wq`, and `+1 --funcall=funcall-test-mark f.txt` runs a command of the user's init.scm),
  `funcall_of_a_name_that_is_no_command_exits_1` (`no-such-command` and `car`: status 1, `edwin: NAME is not a
  command`, no frame drawn, the terminal left, the file unchanged) and
  `edwinclient_funcall_runs_a_command_in_the_frame` (against a throwaway edwind: `-f upcase-word` edits the file,
  `-f image-log` shows edwind's `*image-log*`, and `-f no-such-command` exits 1 before a frame is drawn).
  `help_version_and_bad_options_need_no_terminal`: a missing or empty name and a form are status 2 for both
  programs, and so is a second `-f`; so are `-f x -e 1` and a refused name after `-c` for edwinclient with no edwind to attach to,
  which shows main.rs refused them before looking for one. Also `nix flake check` (with `edwin-typecheck` over
  `native/js`).

## `edwinclient -n -c`: the window stays, the command returns (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `cli-no-wait`): `edwinclient -n -c` returns at once and leaves
the frame's window open, as `emacsclient -n -c` does, for the callers that must not wait for the frame (the
scratch popup, the calculator key, the mail notification and the shell aliases of phase 2 and 5).

- **What returns, and when.** `-n` and `--no-wait`, edwinclient only. native/src/main.rs first tries what can
  fail while the caller still sees what is said and the status: that a display is set and its libraries load
  (`gui::unavailable`, as the window's fallback asks) and that the display answers (`gui::probe`: winit's event
  loop is built as the window's would be, which connects to it, and dropped; a stale `DISPLAY` or
  `WAYLAND_DISPLAY`, as a tmux or ssh session or a key run after a compositor restart has, is `cannot open a
  window: cannot reach the display: ...`), then that an edwind answers (the same search as a frame's:
  `--socket`, `--remote`, `$EDWIN_SOCKET`, the user's socket, and `-a` starting the user's own), then that the
  frame's log opens. A failure is said on stderr with status 1, before anything is detached, and no frame is
  started. The probe's connection is closed (with a remote edwind's ssh). Then the same program is run again, by the name it was run by (so it is
  edwinclient), with the same command line less each `-n` (removed by its place, so a `--title -n` or a `-f -n`
  value is kept), the same environment and directory, and edwinclient returns 0 without waiting for it. The new
  process is an ordinary `edwinclient -c` from there: it attaches, boots edwind's image and opens the window.
- **Detached.** The frame's process calls `setsid` before its exec: a session of its own, so no controlling
  terminal (the terminal's hangup and keys are not its), and opening `/dev/tty` fails, so a window that cannot
  open is never drawn in the caller's terminal instead (the frame exits 1). Its standard input and output are
  `/dev/null`, and its standard error is appended to its log, the file its console writes to (`EDWIN_LOG`, else
  `edwin.log` in the state directory, `~/.local/state/edwin/edwin.log`; the directory made 0700 and the file 0600
  when missing; main.rs's `frame_log` and prelude.ts name it alike), so what the frame says once detached is kept
  there. Every other descriptor edwinclient inherited is marked close-on-exec (`close_range(3, ~0,
  CLOSE_RANGE_CLOEXEC)`, first of all, before anything is run), so no pipe of the caller's reaches the frame, nor
  edwin-daemon and its edwind with `-a`, nor a remote edwind's ssh: `$(edwinclient -n -c f)`, a `subprocess`
  reading the output, or a unit's journal pipe is not held open until the window closes (or the daemon ends). Not waited for, it is reparented
  when edwinclient exits, so the caller is left no zombie and nothing sits between it and the frame.
- **Refused with status 2**, by both readers of the command line alike, before an edwind is looked for: `-n`
  without a window (`-n leaves the frame in a window of its own: give -c`; `-c ... -t` counts as the terminal, the
  last one winning as before), `-n` with `-` (`-n reads no standard input (-): the frame outlives this command`),
  and `-n` with `-e` (`-n leaves a frame open, and -e opens none`). `--help` and `--version` answer as before.
  `edwin -n` is an unknown option that says edwinclient has it.
- **Choices**, each reversible:
  - `-n` without `-c` is refused. Emacs's `emacsclient -n FILE` visits FILE in a frame the daemon already has;
    an edwind has no frame of the desktop's to reuse, and a detached frame cannot draw in a terminal. The
    alternative is `-n` implying `-c`.
  - `-n -e` is refused; the alternative is to ignore `-n` there, as the forms are answered at once anyway.
  - The checks are made before detaching, and what fails in the frame after it is said only in the frame's log:
    a `-f NAME` that is no command (known only once edwind's init has run), or a window the display refuses after
    all (no GPU adapter, e.g. `VK_DRIVER_FILES` naming no driver), end the frame with status 1 while the caller
    has already seen 0. The display itself is connected to before detaching (milliseconds), so a stale one is
    said to the caller; the GPU adapter is not looked for there, as that is the frame's renderer's start. The
    alternative is a readiness pipe: the caller waits until the frame has drawn, which reports those too but makes
    the caller wait for the frame's cold boot (edwinclient does not start from the snapshot), which is what `-n`
    is for not doing.
  - The frame's standard error is its log, and a log that cannot be opened (an unwritable state directory) is
    status 1 before detaching, so a failure after is never without a trace. The alternative is `/dev/null` then,
    which detaches anyway and loses what the frame says.
  - Re-executed rather than forked: the frame is a fresh process image (the program is two threads by then, and
    a fork keeps only one), and nothing but the command line and the environment crosses over. The probe's connection is not handed over; the frame
    opens its own.
- **Not in it:** no timeout of edwinclient's own: the attach waits as long as a frame's does (30 s for an edwind
  to answer, through ssh too). No line of edwinclient's own in the log: what is there is the frame's (its
  console's lines are timed, its standard error's, such as `edwinclient: NAME is not a command`, are not), and the
  log is never rotated, as before. The fleet's callers (`fleet-org-scratch`, `fleet-calc-key`,
  `mail-fleet-notify-edwin`, `fleet-shell-aliases`) are the fleet's. No new file, so no README layout row; and no
  check in nix/checks.nix: the tests are the package's own cargo tests, which `nix build .#edwin` runs.
- **Checked by** `nix build .#edwin` on ex44: `tests/gui.rs` 5 passed, 1 ignored (the latency budget), with
  `edwinclient_n_returns_at_once_and_the_window_stays`, which runs under `EDWIN_TEST_REQUIRE_GUI` (a skip would
  fail): `-n -c --socket MISSING` says `cannot attach to edwind at MISSING` with status 1 within 1 s and leaves no
  process; `-n -c --socket EDWIND note` with `DISPLAY` naming a display nobody serves (the Xvfb's number with a 7
  after it) says `cannot open a window: cannot reach the display` with status 1 within 1 s and leaves no process;
  `-n -c -f no-such-command-xyz --socket EDWIND note` returns 0 within 1 s, the frame it leaves exits 1, and
  `edwinclient: no-such-command-xyz is not a command` is in `state/edwin/edwin.log`, made 0600 (the log is then
  removed, so the next frame's first draw is its own); `-n -c --title no-wait --socket EDWIND note`, given a pipe's write end that is not close-on-exec and
  with its stdout and stderr read to their ends, returns 0 within 1 s with nothing on stdout, and the pipe's read
  end is at its end at once (nothing holds the caller's descriptor); the test is a subreaper, and the one process
  left is the frame, its child directly (nothing between them), leading a session of its own with no controlling
  terminal (tty_nr 0), `/dev/null` on descriptors 0 and 1 and its log on 2; the window titled `no-wait` appears, draws, is the
  frame's (`_NET_WM_PID`), is WM_CLASS `edwin`, and stays; text typed in it and `:wq` reach edwind's note, the
  frame exits 0, is reaped, and no process is left. `tests/terminal.rs` 31 passed: in
  `help_version_and_bad_options_need_no_terminal`, `edwin -n` and `edwin --no-wait` are unknown options naming
  edwinclient, and edwinclient's `-n a.txt`, `-c --no-wait -t a.txt`, `-n -c -` and `-c -n -e 1` are status 2 with
  no edwind to attach to (refused before one is looked for); `no_wait_without_a_display_says_so_and_leaves_the_terminal_alone`
  (`-n -c a.txt` in a pseudo-terminal with no display: status 1 within 1 s, `cannot open a window: no display`,
  the terminal not taken). The gui test fails without each defence: with the `close_range` call removed the frame
  holds the caller's pipe (`poll 0`), and with the `setsid` line removed the frame shares the build's session (a
  first such run also showed that the test's read of the pipe blocked when poll timed out, hanging instead of
  failing; it now reads only once poll says it will not block). Also `nix flake check` (with `edwin-typecheck`
  over `native/js`). One run of it failed in `edit-agent` (a pi agent's call timed out) and `edit-crash` (R16.5),
  server tests this package does not touch; each then passed twice on its own and the rerun of `nix flake check`
  passed. One `nix build .#edwin` run beside two others failed in `wq_saves_and_exits_zero` alone (ESC and `:`
  read together as `M-:` under the load), a test this package does not touch; the build run alone passed.
- **After review** (the display probe and the frame's log): `nix build .#edwin` on ex44 passed (unit 4, gui.rs 5
  and 1 ignored, terminal.rs 31). The gui test fails without each fix: with `gui::probe` put back to
  `gui::unavailable`, the stale-display run gives status 0; with the frame's standard error put back on
  `/dev/null`, the `-f` frame's message is not in its log. Outside the sandbox, with the built package and a
  throwaway HOME: `DISPLAY=:77 edwinclient -a -n -c --title e1 f` with no server there says `cannot reach the
  display` with status 1 in 19 ms, and the frames that failed after detaching (no Vulkan driver outside the
  sandbox) each left `cannot open a window: cannot draw in the window: ...` in `edwin.log` (0600). One earlier
  build run failed in `keys_and_clicks_edit_and_wq_leaves_zero` alone (`Xvfb did not start` within 10 s, ex44's
  load near 10 from other builds); the next passed. `nix flake check --keep-going` ran 29 checks: all passed but
  `edit-agent` (a pi agent's call timed out, as before), which passed on the rerun. A first run, without
  `--keep-going`, stopped at `edwin-bench` (shadow stack 10.1% against its 10% limit, under the same load), which
  passed in the next.

## Child processes in the desktop program (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `proc-host-spawn`; owner decision 1: the native program may
start child processes, from the TypeScript core only). Until now the desktop program started only its own
helpers: a remote edwind's ssh, edwin-daemon (`--daemon`, `edwinclient -a`) and itself again (`edwinclient -n`). Compile, grep, shell commands, git, jj, formatters and language servers all need one, and
this package gives them one implementation: natives in `native/src/proc.rs`, which `Ed.proc` (proc-frame-api)
builds on. It replaces the plan's git-spawn-native.

- **The natives** (`__n`, typed in `src/core.d.ts`): `procSpawn(argv, {cwd, env, timeout, maxBytes, lossy,
  merge})` returns the child's id, or throws `cannot run PROGRAM: No such file or directory` (a missing program
  or directory is said at once: std's exec-error pipe); `procWrite(id, text)` queues text for its standard input
  and returns false once that is closed; `procCloseStdin(id)` closes it once the queue is written; `procKill(id,
  signal = 'TERM')` signals it and what it started, false when it is not running; `procList()` gives `{id, pid,
  argv}` of each child not yet reported ended. What a child writes reaches `__native.handlers.proc(id, 'out' |
  'err', text)` as it comes; its exit reaches `(id, 'exit', {code, signal, timedOut, truncated, error?})` once,
  after all of its output.
- **argv only.** The program is looked up on `PATH` (the one `env` gives, if it sets one) and run with its
  arguments as they are; no shell sees them. `env` changes the inherited environment, a `null` value removing a
  name; a name that is empty or holds `=` is refused.
- **Never blocking the loop.** The three pipes are non-blocking and polled by `sys::wait` with the terminal, the
  signal pipe and the sockets (and handed to the window's waker thread through `poll_fds`). Input is queued and
  written as the pipe takes it (8 MiB queued for a `cat` that has read nothing returns at once; past 64 MiB not
  yet taken a write throws). Output is read one 64 KiB chunk per pipe per turn, so a child that writes without
  pause (`yes`) never starves the keys.
- **Exits.** SIGCHLD joins the signals on the self-pipe (with `SA_NOCLDSTOP`), only to wake the loop: it is not
  passed to JS. Every turn each child is reaped by its own pid (`try_wait`), never `waitpid(-1)`, which would
  take the ssh child and edwin-daemon's `status()` from std. A reaped child's pipes are read to what it left in
  them (its own output is all there once it has exited), then its exit is reported and the pipes closed: what it
  started and left running, holding the pipe, does not delay the exit.
- **At most 64** children run at once, counted until reaped: the 65th spawn throws `too many processes: at most
  64 run at once`.
- **Ended with the program.** However `run` returns, `proc::kill_all` sends TERM to each child's process group,
  then KILL after 500 ms to what is left, reaping each; a child stuck in the kernel is left to init after another
  500 ms, so quitting never waits past 1 s. A child of a program that dies otherwise (a crash, `panic = abort`,
  SIGKILL) is killed by the kernel (`PR_SET_PDEATHSIG`).
- **The child's start** (`pre_exec`, async-signal-safe calls only): `setsid`, so a session and process group of
  its own and no controlling terminal; `PR_SET_PDEATHSIG(SIGKILL)` (and not run when the parent is already gone);
  SIGPIPE back to its default (Edwin ignores it, and an ignored signal stays ignored across exec; std resets it
  too, the line keeps it so whatever std does); `close_range(3, ~0, CLOSE_RANGE_CLOEXEC)`, so it inherits only its
  three descriptors (marked close-on-exec rather than closed, which keeps std's own exec-error pipe working).
- **Choices**, each reversible:
  - A session of its own rather than only a process group: a git or ssh that would ask on `/dev/tty` fails
    (`No such device or address`) instead of being stopped by SIGTTIN or reading keys from the raw terminal
    Edwin holds, and the signals of a terminal (C-c in a shell around edwin) do not reach it. A signal from
    `procKill`, a timeout or the end goes to the whole group, so what the child started (`sh -c 'a | b'`) ends
    with it. Signals go only to a child not yet reaped, whose pid therefore cannot belong to another process.
  - `timeout` (ms) sends TERM, then KILL 500 ms later to a child that ignores it, and the exit says `timedOut`.
    TERM first gives git the chance to remove its lock files. A timeout too long for the clock is no timeout.
  - `maxBytes` counts output and error together: what is past it is not delivered, the child is killed and the
    exit says `truncated` (a UTF-8 sequence cut at the limit is dropped).
  - Output is UTF-8. Without `lossy`, bytes that are not end the child with `error: 'its output is not UTF-8
    text'` (what came before them is delivered), as `readFile` refuses such a file: a filter or a formatter
    whose output replaces text never writes back changed bytes. With `lossy` (git's output: names and contents
    in any encoding) they become U+FFFD. A sequence split between two reads is one character either way.
  - `merge` sends standard error into the output pipe, interleaved as written (compile's buffer); without it
    the two are separate and their relative order is lost.
  - Standard input is always a pipe; a caller that gives none closes it at once (`procCloseStdin`), as
    proc-frame-api's `run` will.
- **Not in it:** no pseudo-terminal (a shell's or a REPL's own terminal), no `Ed.proc` and no refusal under image
  replay or in web frames (proc-frame-api), no Scheme `make-process` (declined), and nothing in edwind, which
  still never spawns (R4.45). Processes are the desktop program's only; a `--remote` frame's children run on its
  own machine. No detached spawn: every child is ended with the program, so an opener that waits for its viewer
  (bib-open-external) needs one of its own. No new check in nix/checks.nix: the tests are the package's cargo tests, which `nix build .#edwin`
  runs.
- **Checked by** `nix build .#edwin` on ex44: unit tests 17 passed (13 in `proc::tests`), `tests/gui.rs` 5 passed
  and 1 ignored (the latency budget), `tests/terminal.rs` 31 passed. The proc tests drive `sys::wait` as the loop
  does, with coreutils from `PATH`: `echo_gives_its_output_then_its_exit`, `argv_is_never_a_shell_line` (`$HOME;
  touch x` and `` `id` `` come back as written), `error_status_cwd_env_and_merge` (status 2 of `ls` on a missing
  directory, `cwd`, a variable set and one removed, merged error), `a_program_that_cannot_run_is_refused_at_once`,
  `stdin_is_written_as_the_child_takes_it_and_closed` (8 MiB through `cat`, queued in under 1 s, all of it back),
  `kill_ends_the_child_and_what_it_started` (TERM reaches a grandchild in the group; a reaped child takes no
  signal), `the_65th_spawn_is_refused` (64 `sleep`s, then room again after `kill_all`), `no_zombie_after_exit`
  (`/proc/PID` gone, `waitpid` finds nothing), `the_timeout_fires_and_kill_follows_a_child_that_ignores_term`
  (TERM at 200 ms; KILL after a `trap '' TERM`; the loop wakes for the deadline by itself),
  `max_bytes_cuts_the_output_and_ends_the_child` (`yes`, exactly 10,000 bytes),
  `output_that_is_not_utf8_is_an_error_unless_lossy`, `the_child_inherits_only_its_three_descriptors_and_no_terminal`
  (a descriptor of the test's that is not close-on-exec does not reach it; its own session, `tty_nr` 0, SIGPIPE
  not ignored) and `kill_all_ends_every_child_within_its_bound` (one child ignoring TERM; under 2 s). Each defence was also checked by
  taking it out, in a scratch crate that compiles only `sys.rs` and `proc.rs` (`cargo test`, not the package
  build): with the `close_range` call removed the descriptor test fails; with `setsid` removed 6 of the 14 tests
  fail (the group signals, the session check, `kill_all`); with the per-turn reaping removed the 11 tests that
  wait for an exit event fail (most after a 60 s hang); with the SIGPIPE line removed nothing fails, as std
  resets it as well. `nix build .#checks.x86_64-linux.edwin-typecheck` passed (the new
  types in `src/core.d.ts`, `native/js/prelude.ts`). And once through the built program's own JavaScript, with
  a throwaway patch of `native/js/main.ts` (not committed) run from the restored snapshot with a throwaway HOME:
  `sh -c 'cat; echo "$X" >&2; exit 3'` given `hi` and `env: {X: 'y', HOME: null}` gave `out hi`, `err y` and
  `{code: 3, signal: null, timedOut: false, ...}`; `sleep 10` with `timeout: 100` gave `{code: null, signal:
  'TERM', timedOut: true}`; `printf 'ab\377'` with `lossy` gave `ab` and U+FFFD; a missing program, an argv that
  is no array and an unknown signal threw; edwin then exited 0, idle, in 0.12 s.

## The line diff: a buffer replaced by its changed lines (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `lang-line-diff`): `Ed.diffLines` and `Ed.applyLineDiff`, which
replace a buffer's text by the changed line ranges only, keeping point and markers; auto-revert, formatting and
ws-butler (later packages) are to use them.

- **`Rope.diffLines(a, b)`** (src/text.ts, also `Ed.diffLines`): the ops `[pos, del, ins]` that turn A into B, in
  sequential coordinates (each op's position counts the ops before it), ready for `applyOps`. A Myers diff of the
  lines, each line with its newline and compared as a number (one per distinct line), after the common prefix and
  suffix lines are taken off; each hunk is then shrunk by its common characters at both ends, never between the
  halves of a surrogate pair. It is pure and lives in text.ts with the rope, so a worker (which gets `ropeSource`)
  has it too.
- **The limits.** Past 1,000 differing lines, or 5,000,000 units of work (diagonal steps and matched lines), it
  gives up and returns the one span between the common prefix and suffix of characters: the whole replace the
  package's risks ask for, the same span `b.text = ...` changes. The Myers trace keeps only the band of diagonals
  each step reads, so it holds at most about a million numbers. On ex44 a 200,000-line file with 10 to 450
  changed lines diffs in 130 to 200 ms, most of it in splitting and numbering the lines, not in Myers; one with
  2,000 changed lines (past the limit) falls back in 180 ms, a 20,000-line one in 17 ms.
- **`Ed.applyLineDiff(b, text, origin?)`** (src/editor-core.ts): the diff of B's text to TEXT applied as one
  `applyOps` batch by ORIGIN (the current one when absent), so the change hooks, the edit log and undo, `b.ver`,
  the protocol client and redisplay see an ordinary edit, and `shiftMarkers` moves point, the other windows'
  points and every marker: those on a line the diff leaves alone stay on it at their column. Returns the applied
  ops (none when the text is the same).
- **Choices**, each reversible:
  - Whole lines inserted at a line start would leave a before marker there (the mark, Evil's marks, a
    `copy-marker` of type before) on the first inserted line, as an insertion does in Emacs; `applyLineDiff` moves
    such markers past the inserted lines, to stay with the line they were on. Undo puts them back (the undone
    insertion is a deletion ending at them). Redo leaves them before the reinserted lines, as any redone insertion
    does.
  - Neither the read-only flag nor `b.modified` is touched: a revert wants the buffer unmodified and allowed in
    a read-only buffer, a formatter the opposite, so the caller says.
  - The algorithm is in text.ts beside the rope, not in editor-core.ts: text.ts loads first and has no `Ed`, so
    the plan's `Ed.diffLines` is `Rope.diffLines` re-exported; `applyLineDiff` needs `applyOps` and lives in
    editor-core.ts.
- **Differences from Emacs** (`replace-buffer-contents`): its diff is by characters, with a time limit after which
  it does a plain replacement; this one is by lines, then by characters within each changed run of lines, so a
  marker inside a changed line goes to the start of the change (before markers) or past it (after markers, point).
  A last line with no newline that lines are appended after is a changed line: point at its end ends up at the
  end of the appended text.
- **Not in it:** no caller; auto-revert (`proc-auto-revert`), formatting and ws-butler are their own packages.
  `b.text = ...` still changes the one differing span. edwind keeps its own copy of the same algorithm
  (`diffOps` in server/watch.mts, used by its revert and three-way merge); making it use this one touches
  ex44's public edwind and is later work.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-linediff` (new, test/linediff.test.mts, fast-check, 2,000
  runs a property; also passed with `LINEDIFF_RUNS=20000`): for random texts of repeated lines (empty lines, CR,
  astral characters, with and without a final newline) the ops applied to A give B, so does `applyLineDiff` on a
  buffer, both again with the work budget forced to 3 (the whole-replace fallback), and no op starts or ends
  inside a surrogate pair; for A of unique lines and B made from it by deleting, changing and inserting lines,
  point at a random column, the mark and a before marker at the start of a kept line and an after marker at a
  random column of one stay on the same line and column; the lifted marker goes back on undo; a 200,000-line file
  with two changed lines gives two ops, and one with every other line changed gives one span. Taking out the
  marker lift fails two of the cases; taking out the surrogate guard fails the surrogate case. Also
  `edwin-typecheck`, `edwin-headless` and `edwin-pool`, and `nix flake check --keep-going` on ex44: a first run
  failed in `edwin-bench` (shadow stack 12.2% against its 10% limit) and in the package's gui tests (`Xvfb did not
  start`, with `edwin-daemon` waiting on the package), under load from other builds; `nix build .#edwin` alone
  (unit 4, gui.rs 5 and 1 ignored, terminal.rs 31), `edwin-bench` alone (7.7%) and the rerun of `nix flake
  check` then passed. The core files reach edwind and the native program too, but no Scheme primitive is
  added, so nothing new is reachable through `edwinclient -e`.

## The desktop daemon's settings and credentials (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `ai-daemon-models`): the desktop edwind's edwind.json was made
by `edwin-daemon` at each start with five fixed fields, so a desktop could declare no models, brain or hub, and its
user unit loaded no credentials. This is the one way every area extends the desktop edwind.json.

- **Settings.** `programs.edwin.daemon.settings` (nix/edwin-module.nix) is free-form JSON, merged by the module
  system from every module that sets it (the models area and the brain area each add their part), written to the
  store and given to the unit as `EDWIND_CONFIG_EXTRA`. `edwin-daemon` merges that object into the edwind.json it
  writes: its `refusePaths` are added to the daemon's three (so no fragment drops `~/.ssh`), `socket`, `notesDir`,
  `stateDir` and `configDir` stay the daemon's (an assertion in the module, and a refusal with status 1 before
  anything is written in the script), and every other field is taken as given. edwind's `loadConfig` then checks
  the result as it checks any config, so a wrong field fails the start visibly. `EDWIND_CONFIG` and
  `EDWIND_CONFIG_EXTRA` together are refused: the fragment would otherwise be silently ignored. With no settings
  the unit has no `EDWIND_CONFIG_EXTRA` and renders as before.
- **Credentials.** `programs.edwin.daemon.credentials` (name to file) become the unit's `LoadCredential=NAME:FILE`
  lines; settings name them (`models.anthropic.credential`, `models.credentials.NAME`, `brain.readCredential`),
  and edwind reads `$CREDENTIALS_DIRECTORY/NAME` at use. The file is a string, never a Nix path (a path would be
  copied into the world-readable store); the module refuses one in the store, a relative one, one with a colon
  (it would end LoadCredential's path) and a name outside `^[a-z0-9-]{1,32}$`. A user manager runs
  LoadCredential: measured on ex44 (systemd 262) with a transient user unit, the file appears 0400 in
  `/run/user/UID/credentials/UNIT/`, owned by the user. So the file must be readable by the user: a sops secret
  edwind loads needs `owner = "yanni"` on the fleet side (the owner's step; otherwise the unit fails with status
  243/CREDENTIALS). A manual `edwin --daemon` has no `CREDENTIALS_DIRECTORY`: its backends are unusable.
- **The security boundary.** Every process of the user's uid that can open the socket can use what the
  credentials unlock, through `edwinclient -e` and the frame protocol (a request to a backend's origin, a brain
  read), and can read the files in `/run/user/UID/credentials/` directly anyway: same uid is the trust boundary on
  a desktop. What is guaranteed, and tested: no primitive a form or frame can reach returns a credential's bytes,
  from the copy in `$CREDENTIALS_DIRECTORY` or from the file it was loaded from, and none enters the journal of
  the unit (edwind's log), the image log, edwind's state or the store. The module adds every
  `daemon.credentials` file to the fragment's `refusePaths` (after the settings' own; a desktop with credentials
  and no settings gets a fragment of that refusal alone), since the file is readable by the user and a form could
  otherwise `load` it (found in review: `Unbound variable: sk-...`). A credential's path is in the store that way;
  its bytes are not. The authority (server/paths.mts) now resolves each refused path to its real path at every
  check rather than once at start: sops-nix re-points `/run/secrets` to a new `/run/secrets.d/N` at each
  activation and edwind's user unit is not restarted by a switch, so a real path taken at start would leave the
  new generation readable. This also reaches ex44's public edwind (more is refused, nothing less). A limit: with
  sops-nix's `keepGenerations` above its default 1, an older generation's file stays on disk under a real path
  no refusal names; the fleet keeps the default. Another, of the same shape: while an activation writes the new
  generation to `/run/secrets.d/N+1` and before it re-points `/run/secrets`, those files are under no refused
  real path, so a form run in that window and naming `/run/secrets.d/N+1/NAME` could read one. Both close on the
  fleet side by adding `/run/secrets.d` itself to `daemon.settings.refusePaths` on a host that keeps secrets
  there; Edwin names no host's layout.
- **A hole closed in edwind (server/main.mts, ex44's public edwind too).** `load`, `include`, `require` and the
  boot's init.scm read the disk through the host (host-node.cts `readFile`, `userConfig`) with no path check, so
  `(load "$CREDENTIALS_DIRECTORY/anthropic-api-key")` read the key as a symbol and answered `Unbound variable:
  sk-...` to any client, and an init.scm linked to a credential put it in the log. edwind now gives the core a
  host whose two readers go through the authority as a visit does (the real path, then `checkRead`): a refused
  file reads as absent (`Cannot open file`). d45b539 had refused visits only. edwind's other readers were
  checked too: the primitive registry (debug.mts) reads only the shipped tree, and the notes index (notes-parse.mts)
  skips a symlink that leads out of the notes directory. The browser host and the desktop
  program's are unchanged; they hold no credentials.
- **Choices.** `server/main.mts` FIELDS is unchanged: models, brain and hubSocket are already fields, and mail
  was declined (decision 5), so the fragment needs no new one. The merge is shallow apart from `refusePaths`: deep
  merging is the module system's, before the fragment is written. The credentials option has no origin: brain's
  tokens must not be under `models.credentials` (loadConfig refuses that), so origins stay in settings.
- **Not in it:** what a desktop declares (fleet packages); `proc-daemon-hub-option` and `proc-unit-path` add
  their options on top. No user manager is booted by the check: the unit is evaluated, and the daemon script runs
  as the unit runs it.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-daemon-models` (new, with `test/daemon-models.test.mts`):
  the evaluated unit has exactly the two `LoadCredential=` lines; settings from two modules merge into the
  fragment, which is in the store and equals them with the two credential files added to their `refusePaths`; a
  desktop with credentials and no settings has a fragment of the refusal alone; a store, colon or relative file, a
  bad name and `settings.socket` each fail with their assertion message; a desktop without them has neither
  line. Then the package's `edwin-daemon --fg`, with that fragment and a credentials directory as LoadCredential
  makes one, under a throwaway HOME and XDG_RUNTIME_DIR: the written edwind.json holds the fragment and the
  daemon's refusals plus the fragment's, edwind lists the backend as usable and reports the tiers; `load`,
  `include`, `require` (by file and through load-path), `find-file` of the file and of a notes symlink to it,
  `open` and `visit-id` by the protocol, `credential`, `gptel-backend-info`, `model-backends` and `status` give
  no key bytes (brain's token is no handle Scheme can name); `load`, `include`, `require`, `find-file`, `open`
  and `visit-id` of the source file (laid out as sops-nix lays out `/run/secrets`, refused as the module refuses
  it), by its symlink and its real path, give none either, and still none once the symlink is re-pointed to a
  new generation (against the daemon before the fix, `load` of the re-pointed file answers `Unbound variable:
  sk-test-...`); an init.scm that is a credential is not read, and no
  message sent, no line logged and no file under the state and runtime directories holds a key; fragments that set
  `socket` or `notesDir`, are no object or have a non-list `refusePaths`, and EDWIND_CONFIG with a fragment, are
  refused before edwind starts. With the main.mts change put back, the check fails: `(load ...)` answers
  `Unbound variable: sk-test-...`, and the key turns up in what edwind kept. On the first draft also
  passed: `edwin-module`, `edwind-module`, `edit-lockdown`, `edit-security`, `edwin-typecheck`, `edwin-daemon`,
  `nix build .#edwin`, and `nix flake check --keep-going` but for `edwin-bench` (shadow stack 12.5% against its
  10% limit under build load), which passed when run again alone. On the second draft (which changed
  server/paths.mts and nix/edwin-module.nix) `nix build .#edwin` and the whole `nix flake check --keep-going`
  passed, `edwin-bench` included. After the rebase onto lang-line-diff, `edwin-daemon-models`, `edit-lockdown`,
  `edit-security`, `edwin-typecheck`, `edwin-module` and `edwind-module` passed again.

## Ed.proc: child processes for the core's TypeScript (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `proc-frame-api`, on proc-host-spawn; owner decision 1: child
processes from the TypeScript core only, never from image-replayed Scheme, and a `--remote` frame's on its own
machine). `src/proc.ts` is the one way the core starts a program: compile, grep, shell commands, git, jj,
formatters and language servers will all call it, from TypeScript.

- **`Ed.proc.spawn(argv, {cwd, env, timeout, maxBytes, lossy, merge, onOut, onErr})`** starts a child and gives
  `{id, argv, write(text), closeStdin(), kill(signal = 'TERM'), exit}`: `onOut` and `onErr` get its output and
  error as they come (a function that throws is reported, the child goes on), `exit` is a promise of how it
  ended (`{code, signal, timedOut, truncated, error?}`, after all of its output). The options are the natives'
  (proc-host-spawn, above).
- **`Ed.proc.run(argv, {input, ...})`** gives the whole of it: `{out, err, code, signal, timedOut, truncated}`
  once the child has ended. `input` is written to its standard input, which is then closed; without it, closed at
  once, so a program that reads its input never waits for the user.
- **`Ed.proc.available()`** says whether a child can start here now; **`Ed.proc.envFor(dir)`** gives the
  environment changes for a child run in DIR, what direnv exports there (proc-direnv, "direnv for child processes"). Callers pass it as
  `env`; `{quit: false}` makes its wait one C-g does not stop (lsp-direnv's, for a start no command waits on).
- **Where.** The host gives the processes: `host.proc` (spawn, write, closeStdin, kill), which only the desktop
  program has (`native/js/host-native.ts` over the natives, in edwin and in edwinclient's frames). A web frame
  (`host.kind` browser) is refused by name; edwind's Node host has no `host.proc`, so edwind still never spawns
  (R4.45), and neither does anything else on Node but a suite that brings its own.
- **The image never reaches a process (R16.15).** sync.ts replays the image's forms inside `Ed.proc.replay`, and
  edwind's init.scm, which a served frame evaluates as it does the image, too. While it runs and until the loop's
  next turn every entry point (spawn, run, envFor) signals `process-error: No process starts while the image
  replays`. No Scheme primitive reaches Ed.proc (proc-frame-scheme is declined), so a replayed form could reach a
  process only by calling a TypeScript command that starts one: that command is refused whether it starts its
  child at once or after awaits that settle in the same turn.
- **Errors** are the Scheme condition `process-error` (new, under `error`), so Scheme around a command can catch
  it: every refusal, an argv that is not a non-empty list of strings with a program first, and what the natives
  throw (`cannot run PROGRAM: No such file or directory`, 64 already running).
- **`test/fake-proc.mts`** is `host.proc` for the suites: node:child_process with the natives' shape (argv only,
  a session per child, signals to its group, a missing program or directory refused at once, timeout, maxBytes,
  merge, lossy), recording every spawn's argv and options in `calls`. compile, grep and git's suites install it
  on their Node host as this one does.
- **Choices**, each reversible:
  - `run` keeps at most 16 MiB of output and error unless the caller says otherwise (`maxBytes`), so a runaway
    child cannot fill the frame's memory; past it the result says `truncated`.
  - The replay's window is closed by a timer, not at the end of the forms, so the microtasks the replay started
    run under it as well. Both loops order it so: Node's, and the desktop program's (native/src/main.rs), which
    checks for microtasks after every callback, before the timers' tick.
  - The window is the whole frame's, not the replayed forms' alone: a child the user starts in the same turn as
    an image edwind pushes is refused too, with the replay's message, and starts when asked again.
  - A replayed form's command that waits for something outside the turn (a key in the minibuffer, a timer, a
    reply) is no longer refused when it goes on; with a prompt, the user is the one who answers it.
- **Not in it:** no command uses Ed.proc yet (proc-compile and the rest do); no `list-processes` of the frame's
  children and no question on quitting with children running (proc-frame-scheme, declined; the program ends them,
  proc-host-spawn); no pseudo-terminal. **The limit of the refusal:** a procedure the
  image defines and that runs later, outside the replay (a key binding, a hook, a timer), is not told from the
  user's own. Once a command that starts a process exists (proc-compile on), such a procedure that calls it with
  arguments of its own starts that process. Closing it needs procedures to carry where they came from, which the
  evaluator does not; until then the image's forms are only those edwind's own clients wrote.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-proc`, 6 passed: run's output, error, status,
  timeout and options (`echo '$HOME; touch x' '`id`'` comes back as written); spawn's streamed output, input,
  kill and closed input; a missing program or directory and a bad argv as `process-error`; envFor; the refusals
  in a web frame and with no `host.proc`, with nothing spawned; and R16.15 through a real edwind: edwind's
  init.scm and three image forms sent by another client (`(on-frames (probe))`, the same after two awaits, and a
  `define` whose value calls it) all refused with nothing spawned, then the same procedures called by the user
  ran. The gate was checked by taking each defence out: without `Ed.proc.replay` in onImage the at-once probe
  ran; with the window closed at the end of the forms instead of by the timer the after-awaits probe ran.
  `edwin-typecheck`, `edwin-native` (boot.ts's FILES equal host-node.cts's), `edwin-headless`, `edit-frame`,
  `edit-lockdown`, `edit-security`, `edwin-display`, `edit-console` and `edit-image` passed. `nix build .#edwin`:
  unit tests 17 passed, `tests/gui.rs` 5 passed and 1 ignored, `tests/terminal.rs` 31 passed. And once in the
  built program, with a throwaway probe in `native/js/main.ts` (a copy, not committed) under a pty with a
  throwaway HOME and XDG_RUNTIME_DIR: `sh -c 'cat; echo "$X" >&2; exit 3'` with `hi` and `X=y` gave `out hi`,
  `err y`, code 3; a missing program gave `process-error: cannot run ...`; `cat` echoed `x`, then TERM ended it;
  `sleep 10` with `timeout: 100` gave `timedOut`; inside `Ed.proc.replay` a spawn was refused, and so was one
  after two awaits from a replay entered in a timer callback; after the turn `available()` was true again; no
  child was left once edwin exited.

## compile: a command's output in *compilation* (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-compile`). `src/compile.ts` with `Ed.compile.start`: a
command run in the project through Ed.proc (TypeScript only), its output streamed into `*compilation*`, with
recompile and kill. The `compile` desktop-only stub in scm/init.scm goes.

- **`src/compile.ts`** (new, through the seven places of the touch list, after `proc`). `Ed.compile.start(COMMAND,
  [DIR])` runs the shell line COMMAND as `sh -c COMMAND` (`sh` from PATH) in DIR, or in the project of the current
  buffer, and gives the run once its child has started: its command, directory, buffer, `exit` (a promise that
  settles after all of the output is in the buffer) and `kill` (INT unless told). `Ed.compile.recompile()` runs
  the command `*compilation*` shows (else the last one) again in its directory; `Ed.compile.running()` says
  whether one runs. A compilation still running when another starts is killed (KILL) and its late output and
  exit are dropped (each run is told from the one that replaced it).
- **The child.** Through `Ed.proc.spawn` only: argv `['sh', '-c', COMMAND]`, output and error merged so they keep
  their order, decoded lossily (a byte that is not UTF-8 shows as U+FFFD instead of killing the build), no byte
  bound (a long build is not killed for its output), standard input closed at once, `TERM=dumb`, and the changes
  `Ed.proc.envFor` gives for the directory (what direnv exports, proc-direnv). The image never reaches it (R16.15): `start`
  asks `Ed.proc.envFor` before its first wait, which refuses while the image replays, and only after that wait
  kills the old child and spawns the new one, with nothing waiting in between; a refused start leaves a running
  compilation alone. In a web frame and on edwind's Node host there is no process, and `compile` and
  `recompile` say so before reading anything.
- **The directory.** The project: the nearest directory up from the buffer's with a `.git` or a `.jj`, else the
  buffer's own. The buffer's directory is its dired listing's or its file's parent (a relative name resolved by
  the host). A note edwind opens and a listing of edwind's are on edwind's machine, which may not be this one,
  so for those, and for a buffer with no file, it is the program's own directory (`host.files.cwd`). With no
  file system (a test host with no `host.files`) the child starts where the program runs.
- **`*compilation*`**, in `compilation-mode` (derived from `special-mode`, so `q` and the `SPC` leader keys work),
  read-only, in Motion state, shown in another window without selecting it. It starts with a header, `-*- mode:
  compilation; default-directory: "DIR/" -*-`, DIR quoted as a JSON string (a `"` or `\` escaped), `Compilation started at TIME`, a blank line and the command;
  then the output as it comes, taken in batches every 30 ms; then a blank line and the status line: `Compilation
  finished`, `Compilation exited abnormally with code N`, `Compilation interrupted` / `terminated` / `killed`
  (by the signal), each followed by `at TIME, duration S s`, also shown in the echo area. A child that cannot
  start leaves `Compilation failed to start at TIME: REASON` and signals `process-error`. Terminal escapes
  (colours, OSC titles) are dropped. A carriage return starts its line again, as on a terminal: of each line
  only the text after its last `\r` stays, also when the `\r` comes in a later batch than the line's start, so
  `10%\r50%\r100%\n` shows `100%`; `\r\n` is a newline, and a `\r` that ends the output is dropped. An escape
  or a `\r` cut by the end of a batch waits for the rest; a run of `\r` acts as one, and is read in linear time (no regex), so a binary file on stdout does not stall the frame. `b.compile` holds `{command, dir}` for recompile and the
  error parser to come.
- **Large output.** At most 20000 lines and 4 MiB of output are kept: past either the oldest go, below the
  header, and the first time they do the line `[Earlier output dropped: the last 20000 lines and 4 MiB are
  kept]` goes below the header (not a `file:line` shape, for the error parser to come). The cut is at the first
  line start past the bound when one is within 64 KiB of it, else mid-line (never inside a surrogate pair), so
  of a line longer than 4 MiB its last 4 MiB stay. Memory stays bounded under a flood (`yes`, `cat` of a big
  log): a batch is put in the buffer as soon as it reaches 4 MiB, not only every 30 ms, and after each cut, and each batch that starts the last line again, the
  buffer's edit log is dropped (`Ed.forgetLog`, new in src/editor-core.ts), since the log keeps every deleted
  and inserted text until it passes 512 entries, which under a flood was gigabytes (the editor ran out of heap
  on `timeout 6 yes`). What caches a version of the text (the lexer, the worker mirrors) finds the log no
  longer reaching back and starts again from the text, as after any cut at the top. The buffer keeps no undo
  history and is never marked modified.
- **Commands and keys.** `compile` (`SPC c c`, the desktop-only stub removed): reads `Compile command: ` with
  `compile-command` (default `make -k `, then the last command run) and its own history; with one running, asks
  `A compilation process is running; kill it? (y or n)` and stops on n. `recompile` (`g r` in `*compilation*`, as
  evil-collection binds it), asking the same. `kill-compilation` (`C-c C-k` in `*compilation*`): SIGINT to the
  child's process group. Killing the `*compilation*` buffer kills its child (KILL), so none is left behind.
- **Choices and differences from Emacs:** the shell is `sh`, not `$SHELL` or `shell-file-name`: the fleet's login
  shell is nushell, which reads `make && x` differently, and a compile command is a POSIX line. The directory is
  the project's (project-compile's), where Emacs's `compile` uses the buffer's `default-directory`. A compile
  started from code (not the command) with one running kills it without asking, as with
  `compilation-always-kill`. Killing the buffer does not ask. Colours are dropped, not shown
  (`ansi-color-compilation-filter`). The mode line shows no `:run`/`:exit` process state. Emacs keeps every line;
  here the oldest go past 20000 lines or 4 MiB. One `*compilation*` buffer, not one per project.
- **Not in it:** error parsing and next-error from the buffer (proc-compile-errors, below), grep (proc-grep),
  `compilation-scroll-output` (point at the end of the buffer follows the output; elsewhere it stays), colours,
  `compile` with a prefix argument (comint input), `project-compile` as a separate command.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-compile`, `test/compile.test.mts` (18): output
  streamed (the first line is in the buffer while the child still runs, the later one is not), the argv, cwd and
  options the host was given, the header, error merged in order and `Compilation finished`; `SPC c c` read the
  typed command, `exit 2` gives `Compilation exited abnormally with code 2` in the buffer and echo area and
  becomes `compile-command`, and `g r` in `*compilation*` runs the same argv in the same directory into a fresh
  buffer, `q` leaving it; the project found by `.git` and by `.jj` from a nested and a relative file name, and a
  directory with neither; `C-c C-k` gives `Compilation interrupted` with no child left; a compilation started
  over a running one kills it and the old output never shows; `seq 1 25000` keeps 5001..25000 below the header
  and the dropped-output line (once), with no undo kept; 6 MB with no newline kept within 4 MiB, the header and
  status line intact; a 5 MB line keeps its last 4 MiB (less at most 64 KiB) after the dropped-output line; 60 MB
  of `yes` output, with `*compilation*` selected and not, leaves the edit log never above 12 Mi characters
  (sampled through the run; the code before the fix held 142 and 262 million) and 20000 lines kept; colour and
  OSC escapes dropped, `\r\n` a newline, `10%\r50%\r100%\n` as `100%`, a `\r` in a later batch restarting the
  line shown, a `\r\n` split across batches, a final `\r` dropped, a 0xFF byte as U+FFFD, stdin closed; `kill-buffer`
  kills the child; a directory that is not there says `Compilation failed to start` and signals
  `process-error`; inside `Ed.proc.replay` start and recompile are refused, nothing spawned and the running
  compilation untouched, and the same for `(compile "...")` and `(recompile)` evaluated inside it; RET on an
  output line changes nothing; in a web frame and with no `host.proc` `SPC c c` refuses before the minibuffer and
  nothing spawns. The review fix (the flood, the long line, carriage returns; `Ed.forgetLog` in the core) was
  checked again on ex44 with `edwin-compile` (15), `edwin-typecheck`, `edwin-headless`, `edwin-scheme`,
  `edwin-proc`, `edwin-next-error`, `edwin-native`, `edit-security` and `edit-lockdown`; `nix build .#edwin` and
  `nix flake check` were not run again for it. The second review fix (a long run of `\r` took quadratic time in the two regexes, 30 s for 200000; a progress line that only replaces the last line never cut, so its edits stayed in the log while evil's floor pinned it; the header's directory unquoted) adds three tests (18): 400000 `\r` twice around a line in under 5 s with no stall over 1 s (the code before took 84 s), 100 `\r` progress updates with `*compilation*` selected leave at most 2 log entries (before: 33), and a directory `a b "c\d` in the header escaped; `\r\r\r\n` a newline. Re-run on ex44: `edwin-compile` (18), `edwin-typecheck`, `edwin-proc`, `edwin-headless`, `edwin-native`, `edwin-next-error`, `nix build .#edwin` (its GUI test failed once at Xvfb startup under load, then passed on rerun).
  Also passed: `edwin-typecheck`, `edwin-headless` (21; the page's script list), `edwin-proc` (6), `edwin-native`
  (31; boot.ts's file list), `edwin-scheme` (38), `edwin-next-error` (10), `edit-security` (21) and
  `edit-lockdown` (6), since scm/init.scm and scm/evil.scm also run on edwind and the core files load there;
  `nix build .#edwin` (unit 22, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 35), and `nix flake check`:
  every check passed but `edwin-bench`, which failed on the shadow stack (11.1% against its 10%) under the load of
  the full run and passed when built again alone (7.3%; this package does not touch the evaluator).

## compile errors: the places in *compilation* feed next-error (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-compile-errors`). Parse file:line:col for the owner's
toolchains (rustc, tsc, gcc, nix, python) and feed next-error; fixture logs from each tool yield exact
locations, and the parse stays within budget on 10,000 lines.

- **The error list follows the compilation** (src/compile.ts). Each complete line of output is read once, as it
  comes, and the places it names are added to the frame's error list (scm/next-error.scm), so `M-g n`, `M-g p`,
  `:cn`, `:cp` and `:cc` step through them while the command still runs, and a step taken mid-build keeps its
  place as more come. A compilation takes the list over when its child starts (empty until its output names a
  place); a list another producer sets later (a search, a seeded list) is left alone and gets none of the
  compilation's errors. Only output is read: not the header (whose command line or time could look like a
  place), the dropped-output line or the status line. A line cut between two batches is read once it is whole;
  a line a carriage return starts again is read as it ends; the last line is read at exit even with no newline.
- **The shapes** (all fixtures are real output, captured on ex44 from rustc 1.98 via cargo, tsc 7.0, gcc 16 under
  make 4.4, python 3 and nix 2.34, their paths rewritten to /work/fx): rustc's `--> FILE:L:C` under its
  `error[E…]: …` / `warning: …` header (the header is the message; a header holds for the line right below it
  only, so a `-->` or `at` line with none above it is still a place, its own line the message), and `thread '…' panicked at FILE:L:C:`;
  tsc's `FILE(L,C): error TS…` and, with `--pretty` (colours dropped), `FILE:L:C - error TS…`; gcc's and
  clang's `FILE:L:C: …` and `FILE:L: …` (also go, ghc, mypy, pytest's `FILE:L: Error`); nix's `at /FILE:L:C:`
  (ending in a colon, so a JavaScript stack frame `at /f.js:3:4` is none) under its `error: …` header; python's `File "FILE", line N` (no column). A relative name is taken from the
  directory make last said it entered (`make[1]: Entering directory '…'`, popped at `Leaving`; the innermost 64
  are kept, past that the outermost goes), else from the compilation's directory; `./` is dropped; with no directory it stays relative.
- **Not places:** gcc's `note:`, rustc's `note:`/`help:` headers and nix's trace frames (`… while evaluating …`)
  are info, and their places are skipped, as Emacs skips info (`compilation-skip-threshold` 1). A line number 0
  is no place (the line is skipped), a column 0 is none (the line start), and a number past 2^53 is no place.
  A gcc-shaped name must hold a `.` or a `/` (or be a Makefile) and not be only digits and dots, so
  `07:52:09`, `1.2.3:4:`, `localhost:8080:` and URLs are not places; `<stdin>`, `<string>` and nix's `«string»`
  are not files. Messages over 500 characters are cut.
- **Budget and bounds.** Every pattern is anchored at the line start, none nests a quantifier, and a file name
  never holds a colon, so each line costs time linear in what is read of it, and only its first 4096 characters
  are read. Measured on ex44 (best of five): 10,000 lines of mixed output (every fixture and build noise) in
  1.7 ms, the check's bound 20 ms, and read and handed to the error list (the rows into Scheme, checked by
  next-error--entry and appended) in 3.1 ms, bound 50 ms; 1,000 near-miss lines of 100,000 characters (colons,
  digits, parentheses all along) in 4.1 ms, bound 100 ms; 30000 error lines through a compilation stall the
  frame at most 9 ms, bound 250 ms. At most 20000 errors are kept, the first ones, so a flood of error lines
  does not grow the list without bound.
- **Columns in the tool's unit.** An entry is `(FILE LINE [COLUMN [MESSAGE [UNIT]]])`; UNIT `screen` is a
  display column (a tab to the next multiple of 8, a wide character 2, as gcc 11+ counts by default), `utf-16`
  a UTF-16 unit (as tsc counts), `byte` a UTF-8 byte (as nix counts: `u.nix:1:26` on `let a = "ééé"; in a + zz`
  is the `zz` at character 23), `#f` a character. `visit-location` takes the unit as a fourth argument and
  converts on the line it visits, so `a.c:3:17` on `\tint x = y;` lands on the `y` (character column 10), as
  Emacs's `compilation-error-screen-columns` does; a byte or UTF-16 column inside a character is that character.
  GNU-shaped places are `screen`, tsc's `utf-16`, nix's `byte`, the rest (rustc's `-->` and panics, python)
  characters.
- **scm/next-error.scm**: `(next-error-set-list! ENTRIES [OWNER])` records OWNER; new `(next-error-add-to-list!
  OWNER ENTRIES)` appends when the list is still OWNER's (`equal?`), keeping the error last visited, and gives
  the new length, else `#f` and adds nothing; all entries are checked before any is added. A compilation's owner
  is `"compile N"`, one per run. `Ed.compile.errors(TEXT, DIR)` gives the rows the parser finds in TEXT.
- **Choices and differences from Emacs:** a fixed set of shapes in TypeScript, not
  `compilation-error-regexp-alist` (no user-defined patterns). The GNU shape cannot tell gcc from the other
  tools that print it: clang and go count columns in bytes, a tab as one, so on a tab-indented line (all gofmt
  code) their column, read as gcc's display column, lands left of the place, on the tab itself for a place
  near the indent (Emacs does the same with screen columns on; gcc with `-fdiagnostics-column-unit=byte` would
  land right of it). Non-ASCII text before the column moves clang's and go's places the same way. rustc with
  `--message-format=short` prints the GNU shape too but counts characters, so a tab before its column lands left
  of the place as well; its default `-->` lines are read in characters and land exactly. Nix store
  paths stay as printed (they open read-only). Paths holding a colon are not recognised, and in the GNU and
  tsc --pretty shapes neither are paths holding a space (`my dir/a.c:3:4: …`), which keeps prose such as
  `In file included from` out; rustc's `-->`, nix's `at` and python's `File "…"` do take spaces. The message of a python frame is its `File` line, not the exception
  below it. No faces mark the places in `*compilation*`, and `RET` on an error line does not visit it
  (`compile-goto-error`); `M-g n` and `:cc N` do. Only nix's current error format (`at FILE:L:C:` on its own
  line) and rustc's current panic format (1.73+) are read.
- **Not in it:** faces in `*compilation*`, `compile-goto-error` and `compilation-next-error` (moving between
  errors inside the buffer), warnings-only filtering, the old nix and rustc panic formats, grep (proc-grep).
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-compile`, `test/compile.test.mts` (30): each of
  the nine fixtures (test/fixtures/compile: rustc, rustc run with a warning and a panic, tsc, tsc --pretty, gcc
  under make -C, python, nix, nix with a trace frame, nix past non-ASCII text) streamed through `cat` gives its exact rows (file, line,
  column, message), and the same through `Ed.compile.errors`; with no directory names stay relative; a command
  shaped like a place gives none (the header is not read); a place split across two batches, a line restarted
  by `\r` and a last line with no newline; fifteen near misses give only `b.c:2` (column 0 as none) and
  `Makefile:3`; `M-g n` mid-build visits the first error, the later errors are added and the index kept, and
  two more steps land on the tsc error; a list set while a compilation runs keeps none of its errors, and a new
  compilation empties the list; 30000 error lines keep the first 20000 with no stall; the budget above. Added
  after review: the units each fixture's rows carry; `M-g n` through the gcc fixture on a tab-indented `a.c`
  lands on `y` (column 10), the string and `x`; a header names only the place on the line below it (a stale
  header, a note's `info` and a JavaScript stack frame give no wrong place); make's stack keeps 64 levels; a
  refused hand-over to the error list loses no output and a refused new list is reported, not thrown: the
  caller gets the run, `*compilation*` is shown and the status line appears. After a second review: `M-g n`
  through the nix fixture with `ééé` before the error lands on the `zz` (character 23 for nix's byte 26).
  `nix build .#checks.x86_64-linux.edwin-next-error` (11) adds the owner case: added entries keep the place, a
  bad entry adds none, another owner, no owner and an ownerless list take nothing; and (12) columns in unit
  `screen` (tab, wide characters, past the end), `utf-16` (inside a surrogate pair) and `byte` (two-byte and
  four-byte characters, inside one, past the end), a bad unit refused.
  Also run on ex44 after the review fixes, all passing: `edwin-typecheck`, `edwin-headless`, `edwin-scheme`,
  `edit-security`, `edit-lockdown` and `nix build .#edwin` (its install checks included). Not run: the full
  `nix flake check` and the fleet gate.

## grep: rg into *grep*, its rows next-error's (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-grep`, absorbing ui-grep-buffer). `M-s g` runs rg into
`*grep*` with next-error rows; rg must be on PATH, with a clear message when it is not.

- **`grep`** (src/compile.ts, `M-s g` in scm/init.scm, as init.el binds it): reads `Run grep (like this): ` with
  `grep-command`, default `rg -nSH --no-heading --column `, and its own history (`grep-command`, not
  `project-find-regexp`'s), then runs the line as compile does, with `sh` from PATH, in the current buffer's
  directory (its file's or its listing's; in `*grep*` or `*compilation*` the directory its run started in, so
  `M-s g` from `*grep*` refines the last search where it ran, as Emacs's `default-directory` there; else the
  program's), not the project's. `Ed.compile.grep(COMMAND, [DIR])`,
  `Ed.compile.regrep()` and `Ed.compile.grepping()` are the same from code.
- **One machinery, two runs.** compile.ts now has two kinds of run, compilation and grep, each with its own
  buffer, mode, last command and running child: a grep started while a build runs leaves the build alone, and a
  new grep replaces only a running grep. Everything else is compile's: Ed.proc only (the image never reaches it,
  R16.15; no grep in a web frame or on edwind, said before the command is read), output streamed in batches,
  escapes dropped, the line and size bounds, the header (`-*- mode: grep; default-directory: "DIR/" -*-`, `Grep
  started at TIME`, the command), killing `*grep*` kills its child.
- **Standard input is /dev/null** for a grep: the child is `sh -c 'exec </dev/null` + newline + COMMAND`. compile
  closes a pipe, and rg given no path searches a pipe on its standard input instead of the directory, finding
  nothing; `/dev/null` is no pipe, so rg searches the directory.
- **`*grep*`** is in `grep-mode`, derived from `compilation-mode`, so `g r` (recompile: the grep again, in its
  directory), `C-c C-k` (kill-compilation: the grep), `q` and the `SPC` leader keys work there as in
  `*compilation*`. The status line: `Grep finished with matches found` (exit 0), `Grep finished with no matches
  found` (exit 1, no failure), `Grep exited abnormally with code N` (2: a bad pattern, a file it cannot read),
  `Grep interrupted` and the other signals; each with time and duration, in the echo area too.
- **rg not on PATH.** The shell says so (`sh: line 2: rg: command not found`, or dash's and busybox's `not found`)
  and exits 127; then the status line and the echo area say `Grep failed: rg is not on PATH (exit 127)`, naming
  the program the shell did not find (also another one in a pipeline).
- **The rows.** Each line `FILE:LINE:TEXT` is a row of the error list, owner `"grep N"`, so `M-g n`, `M-g p`,
  `:cn`, `:cp` and `:cc` step through them as they come; with `--column` (or `--vimgrep`) in the command,
  `FILE:LINE:COLUMN:TEXT`, the column in rg's unit, UTF-8 bytes (unit `byte`), so a row past a tab or past
  `ééé` lands on the match. Without it a row has no column (`12:30 needle` is text, not a column). The message is
  the matched text. Only grep's shape is read, not compile's: a matched line `x.c:3:4: error: …` is a row of its
  own file, not a place in x.c. FILE is the shortest prefix followed by `:LINE:`; a FILE of digits only is none
  (rg's `LINE:TEXT` for one file searched without `-H`). Relative names are taken from the directory, `./`
  dropped. At most 20000 rows, the first. A carriage return is not a terminal's here, as it is in
  `*compilation*`: rg prints file text raw, so `\r\n` is a newline and a bare `\r` inside a matched line is kept
  (shown `^M`, as Emacs shows it); the row keeps its `FILE:LINE:` prefix and its column.
- **Choices and differences from Emacs:** the default command adds `-H` (with one file named rg would print no
  file name; Emacs appends /dev/null for that) and `--column` (Emacs finds the match column from grep's colour
  escapes, which are dropped here) to the owner's `rg -nS --no-heading `. `grep-command` is not changed by a run;
  the minibuffer history keeps earlier lines. The directory is the buffer's, as Emacs's `grep`
  (`default-directory`); `SPC p g` (project-find-regexp) is the project search. No faces on matches, no
  `RET` on a row (`compile-goto-error`), no context lines read (`-C`), no `--null` parsing: a file name holding
  `:DIGITS:` is misread, and a pattern argument spelled `--column` turns columns on. Exit 127 is named only when
  the shell's own line says which program it did not find. In a file that is not UTF-8, rg's column counts the
  file's raw bytes while the visited buffer holds the lossily decoded text (each bad byte a U+FFFD, three UTF-8
  bytes), so a row past such bytes lands early on its line (two characters per bad byte before it): fixing it
  needs the file's raw bytes, which the buffer no longer has.
- **Not in it:** `rgrep`/`lgrep`/`zgrep` and the find-based commands, editing the results (since "Editing *grep* and writing it back"),
  `grep-find-ignored-directories` (rg follows .gitignore itself), match faces.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-compile` (39), with ripgrep in the check's
  sandbox (nix/checks.nix `suiteWith`) over a copy of `test/fixtures/grep`: `M-s g` offers `grep-command`, the
  typed line runs as `sh -c 'exec </dev/null⏎rg …'` in the buffer's directory with no path given and finds the
  six rows (exact file, line, byte column, message, unit `byte`), the header and `Grep finished with matches
  found`, a gcc-shaped matched line giving its own file's row; `M-g n` six times lands on `needle` each time
  (past two spaces, `12:30 `, a gcc-shaped prefix, `ééé ` and a tab); no match gives `Grep finished with no
  matches found` and an empty list, `'('` gives exit 2 with rg's error in the buffer, without `--column` no
  column, without `-H` no row, `./src` resolved; with only `sh` on PATH the buffer has the shell's line and the
  status and echo area `Grep failed: rg is not on PATH (exit 127)`; a grep run during a compilation leaves it
  running, `g r` in `*grep*` reruns the grep's argv in its directory, `C-c C-k` there gives `Grep interrupted`,
  killing `*grep*` kills only its child, recompile reruns the compilation's command; inside `Ed.proc.replay`
  `Ed.compile.grep`, `regrep` and `(grep …)` spawn nothing, and in a web frame `M-s g` refuses before the
  minibuffer; a matched line `abc\rneedle cr` in `cr file.txt` is a row with its column and `M-g n` lands on
  `needle`, a CRLF file's row has no `\r`, a `\r\n` split between two batches is one newline; `M-s g` from
  `*grep*` with the program's directory elsewhere runs in the last grep's directory; 30000 rows keep the first 20000 with the frame stalled at most 7 ms (bound 250 ms). The 30 earlier
  compile cases pass unchanged. Also passed: `edwin-typecheck`, `edwin-next-error` (12), `edwin-headless` (21),
  `edwin-scheme` (38), `edit-security` (21) and `edit-lockdown` (6), since scm/init.scm also runs on edwind;
  `nix build .#edwin` (unit 22, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 35). Not run: the full
  `nix flake check`.

## Editing *grep* and writing it back (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `ui-grep-edit`): a `*grep*` buffer can be made editable;
applying writes each changed line to its file, refusing files changed since the search. Risk named: data loss if
line numbers drift, so the original line text is checked before writing. The owner's Emacs had wgrep.

- **Where.** src/compile.ts, beside grep: there is no Scheme grep source, and Scheme has no primitive that writes
  a file, so the writing is TypeScript; the keys are in scm/evil.scm and scm/emacs.scm.
- **`grep-edit-mode`**, a buffer-local minor mode of `*grep*`, which stays in `grep-mode`, so `g r` and the other
  grep keys still act on the grep. `C-c C-p` in `*grep*` (wgrep's key; `grep-change-to-grep-edit-mode`) turns it on
  once the grep has ended (refused while it runs, and in any buffer that is not a finished grep's output). The
  buffer becomes writable, in Normal state, lighter ` Edit`. `C-c C-c`, `C-x C-s` and `ZZ` (`grep-edit-finish`)
  write. `C-c C-k` and `ZQ` (`grep-edit-abort`, also `M-x grep-edit-mode` off) give the edits up and put back the
  text as it was. Outside Evil and in Emacs state the keys are in scm/emacs.scm: `C-c C-p` in `grep-mode-map`
  (made in src/compile.ts), `C-c C-c`, `C-x C-s` and `C-c C-k` in the mode's own keymap. Emacs state stays Emacs
  state while editing; otherwise the buffer goes to Normal state and back to Motion state.
- **The rows.** A row is an output line `FILE:LINE:[COLUMN:]TEXT`, read as the error list reads it (the same
  shortest-prefix rule, the column only when the command asked rg for one, FILE from the grep's directory). It is
  read whole: the error list cuts lines at 4096 characters and trims them, the editor does neither. Only the lines
  the output filled are read, kept as line numbers (not offsets, which a written row's new length would move), so
  neither the command line nor the status line can be taken for a row. TEXT is the line of FILE as rg printed it.
- **What can change.** Only the text after a row's prefix is written. A changed line that is no row (the
  header, the command line, the status line) reaches no file, so `C-c C-c` puts it back and says how many. This is
  what lets `:%s/needle/pin/g` over the whole buffer work: the command line holds the pattern and changes too. A
  row whose prefix changed (a file named after the pattern, under that `:%s`) cannot be split into prefix and text
  again, so its file is refused (named, with the line of `*grep*`) and the other files are written. Lines added or
  taken away refuse the whole write, since the rows are found by line number; nothing is written and the echo
  area says so. Deleting a file line through `*grep*` is not possible.
- **When a file is written.** Each file with a changed row is checked on its own, and it is written in one
  `Store.set`. The native write is atomic (a file renamed over it, or written in place for a symbolic link or a
  hard-linked file, as saving does), so a file is either untouched or wholly new. It is written only when all of
  these hold:
  - **Stamp.** Its stamp (`host.files.stamp`: inode, modification time to the nanosecond, size) is the one taken
    during the search, both before and after it is read. The stamp is taken when the file's first row reaches the
    buffer. Files past the error list's 20000 rows are stamped when editing begins.
  - **Text.** Each of its rows' lines in the file read now is still the row's TEXT (a CRLF line's `\r` aside).
    This catches drift even where the host gives no stamp, and also between rg's read and the stamp.
  - **Buffers.** No buffer visiting it (by name or true name) has unsaved changes, and it is not edwind's (a
    shared buffer, or a path the served frame sends to edwind).
  - **Prefixes.** None of its rows had its `FILE:LINE:[COLUMN:]` changed.
  - **Agreement.** Rows of one line (`rg --vimgrep` gives one per match) were not changed to different texts. When
    only one of them changed, that text is written.
  - **Readable.** The file can be read as UTF-8 (a file that is not throws, and it is refused rather than written
    back from a lossy decoding) and it still exists.
  The buffers visiting files are looked up by true name once per `C-c C-c`, not once per file.
  The changed lines are replaced in the text just read. A line that ended in `\r` keeps it, and the native host
  keeps a CRLF file's line ends and byte order mark, as saving does.
- **After `C-c C-c`.** The echo area says `Wrote N lines in M files`, then `; not written: FILE: why` for each
  refused file (`it changed since the search`, `its line N is not what the search found`, `BUFFER has unsaved
  changes to it`, `it is gone`, `it cannot be read (…)`, `two rows of its line N were changed to different texts`,
  `its row on line N of *grep* had its PREFIX changed`, `it is edwind's: edit it there`). Changed lines that are
  no row add `; N changed lines that are no row put back` after the count. With nothing refused the buffer is
  read-only again. With a refusal the editing goes on: the written rows count as the search's from then on (a
  stamp refreshed to the write's), so fixing the cause and pressing `C-c C-c` again writes the rest. `C-c C-k`
  then puts back the refused rows' original text and keeps the written ones. A buffer visiting a written file,
  unmodified, takes the new text through the line diff (point and marks kept, one undo step, the stamp the
  write's, so its next save does not ask about a change on disk).
- **A new grep while editing.** `M-s g` or `g r` with unwritten edits asks `*grep* has edits not written to their
  files; discard them?`. n keeps them, y runs the grep and drops them. `Ed.compile.grep` from code drops them
  without asking.
- **Choices made where the package left one open:**
  - A minor mode, not a major one: `*grep*` stays in `grep-mode`, whose test `recompile` and `kill-compilation`
    use to tell a grep from a compilation.
  - The files are written, not their buffers: an unmodified visiting buffer follows, and a modified one refuses
    its file instead of being edited behind the user's back.
  - A file is stamped when its first row comes (during the run, once per file), so "changed since the search"
    starts as close to rg's read as the output lets; with 3000 files the frame stalls at most a few ms.
  - Both the stamp and every row's line text are checked: the stamp catches a change anywhere in the file, the text
    catches drift where there is no stamp and between rg's read and the stamp.
  - A partial write is no failure: the files that pass are written, the others named, and the editing goes on.
  - Keys: wgrep's (`C-c C-p`, `C-c C-c`, `C-x C-s`, `C-c C-k`) and evil-collection's `ZZ` and `ZQ`; the command
    names are Edwin's own (`grep-change-to-grep-edit-mode` as Emacs 31 names it).
- **Differences from wgrep and Emacs:** wgrep puts the edits into the files' buffers and leaves them unsaved
  (unless `wgrep-auto-save-buffer`). Edwin writes the files and refreshes unmodified visiting buffers, which is
  why it refuses a file whose buffer has unsaved changes. wgrep marks prefixes read-only; Edwin checks them on
  `C-c C-c`. Neither `C-c C-d` (delete the line), `C-c C-r` (undo one region's edit) nor wgrep's faces for changed
  rows are here. There is no `i` key from evil-collection to start the editing: `C-c C-p` (or `M-x
  grep-change-to-grep-edit-mode`) does.
- **Not in it:** editing `*compilation*` or other searches (consult's, project-find-regexp's); context lines
  (`-C`); files edwind owns; deleting lines. Known limits: a row whose file name holds `:DIGITS:` is misread, and
  is then refused by the text check unless the misread file and line happen to hold the same text. A stamp
  unchanged by a write within the same nanosecond with the same size and inode is not seen, but the text check
  still applies. rg prints file names raw (no `--null`), so a file whose name holds a newline can make an output
  line that reads as a row of another file. A name cannot hold `/`, so the forged FILE is the rest of one path
  component: it can only name a file directly in the grep's directory (`..` is a directory, refused as
  unreadable), never one deeper or outside. The text check refuses it unless that file's line holds exactly the
  row's text; a name with a second newline ends the forged row there, so its text can be exactly the victim
  line, and a wide replace over `*grep*` would then write it. Look at the rows before `C-c C-c` in a tree you do
  not trust.
- **Many files.** Each file is its own native atomic write with an fsync (about 1.5 ms each on ex44, so 3000 files
  take seconds), and `C-c C-c` writes them in slices of 5 ms (the background slice, architecture section 6), one
  per turn of the event loop, so the frame is never held past a slice. The first slice runs in the command; while
  the rest run, `*grep*` is read-only in Motion state, the echo area counts the files written, and a second
  `C-c C-c`, `C-c C-k` or a new grep (`g r`, `M-s g`) is refused with `The rows of *grep* are being written`. A
  slice that finds the editing gone (`*grep*` killed, or `Ed.compile.grep` from code) writes no more: the files
  already written stay written. Each buffer's true name is looked up once per `C-c C-c`, with the buffers listed
  again at each slice, so one opened or killed between slices is seen.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edit-grep` (new, test/grep-edit.test.mts, 14 tests: rg
  from the sandbox over a throwaway tree, the Node host with host.files over the real directory, its read and write
  keeping the byte order mark and an all-CRLF file's line ends as host-native.ts does, writes, stamps and true
  names counted):
  - `C-c C-p` makes `*grep*` writable in Normal state with the mode local to it. One row edited by `c w` and two by
    edits, then `C-c C-c` writes three files byte-exact (only the changed lines; a CRLF line keeps its `\r\n`), one
    write per changed file and none for the others, and the buffer is read-only again. `C-c C-p` again after those
    shorter texts finds the same four rows, none from the status line.
  - 3000 files are each stamped once as their rows come, the frame stalled at most 5 ms (33 ms in a rerun while
    a Rust build ran; bound 250 ms).
  - Edits in three files with one of them changed on disk after the search (on a line no row names): that file
    keeps the other program's bytes with no write reaching it, and the other two are written. The echo area names
    it, a second `C-c C-c` refuses it again, and `C-c C-k` gives its rows back while the written rows stay.
  - With the stamp made blind, a line inserted above the rows is refused by the text check (`its line 2 is not
    what the search found`).
  - A visiting buffer with unsaved changes refuses its file. An unmodified one takes the new text, stays
    unmodified, and saves later without asking.
  - An added line writes nothing. A changed prefix refuses its file alone, and a changed header line is put back,
    while another file is written.
  - `C-c C-p`, then `:%s/needle/pin/g` typed in, then `C-c C-c`, with a file named `needle.txt` among the rows:
    the three other files are written, `needle.txt` is refused alone (its prefix changed), and the command line
    and status line are as the grep left them.
  - Outside Evil, `C-c C-p`, typing into a row and `C-c C-c` write it; in Emacs state the buffer stays in Emacs
    state.
  - 200 files written with 50 visiting buffers open take at most 250 true-name lookups (10200 before).
  - A file of mixed line ends keeps the `\r` of its CRLF row's line, and a file with a byte order mark keeps it.
  - Editing is refused while the grep runs and in `*compilation*`, and `C-c C-c` with no change writes nothing.
  - `rg --vimgrep` rows of one line: two different texts are refused, and one changed is written with the other
    row showing it.
  - A latin-1 file is refused with its bytes unchanged. `g r` with edits asks: n keeps them and runs nothing, y
    reruns and drops them.
  - 600 files whose stand-in write holds the thread 3 ms each (2.2 s in all, past the 2 s frame deadline) are
    written in slices: the longest stall 9 ms (bound 250 ms), the command back before the last slice with
    `*grep*` read-only in Motion state and the echo area counting, `C-c C-c`, `C-c C-k` and `g r` refused
    meanwhile and no grep run, then every file written once and the buffer read-only with the editing over.
    Against the one-loop write this test fails (the command returns only after the last file, 1.8 s later).

  Also passed, before the sliced write: `edwin-compile` (39, unchanged), `edwin-typecheck`, `edwin-headless` (21),
  `edwin-scheme` (38), `edwin-autorevert` (11), and `edit-lockdown` (6) and `edit-security` (21), since
  scm/evil.scm and scm/emacs.scm also load on edwind (where the mode is inert: no grep runs there); after it,
  `edwin-typecheck` and `edwin-compile` (39). `nix build .#edwin` after it ran twice under a load of 8 and failed
  both times only at `tests/gui.rs:21` (Xvfb did not start), unit 22 and the gui tests before it passing; the
  change is TypeScript the typecheck covers. Not run: the full `nix flake check`.

## Shell commands: M-!, M-&, M-|, :! and the ! operator (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-shell-command`, on proc-compile): M-!, M-&, M-|, :!
and the ! operator, written in TypeScript over Ed.proc with the key bindings in Scheme. A filter replaces text
only on exit 0. Risk named: this is the one place a shell string the user typed is allowed, so it is refused
under the image's replay.

- **Where.** The last part of src/compile.ts, beside compile and grep, whose directory rule, run machinery
  (streaming, line and byte bounds, kill on buffer kill) and process gate it shares, so there is no new file
  and no touch-list change. The `!` operator is in src/evil-ex.ts, next to `evil-ex`. The keys are `M-!`, `M-&`
  and `M-|` in the global map (scm/emacs.scm), `!` in Normal state and the ex command `!` (scm/evil.scm).
- **The child.** Through `Ed.proc.spawn` only, argv `['sh', '-c', COMMAND]` (`sh` from PATH), in the buffer's
  directory (compile's rule without the project step: a dired listing's directory or the file's parent, else
  the program's own directory), with `TERM=dumb` and the changes `Ed.proc.envFor` gives. Each entry reaches
  `Ed.proc.envFor` before its first wait, so a replayed form is refused (R16.15). In a web frame, on edwind's
  Node host and with no `host.proc`, the commands say so before reading anything.
- **`shell-command` (`M-!`).** Reads `Shell command: ` (its own history, shared by all of these) and waits for
  the child. Standard input is /dev/null (the line starts `exec </dev/null`, so `rg` searches the directory and
  not a pipe), error merged with output, lossy decoding, at most 16 MiB. The output (terminal escapes dropped,
  `\r\n` a newline) is put in `*Shell Command Output*`: one line goes to the echo area, more shows that buffer
  in another window, unselected. No output says `(Shell command succeeded with no output)` or `(Shell command
  exited abnormally with code N, with no output)`, and a failure with output adds the exit status (in brackets
  after one line, in the echo area for more). **C-g** stops the wait and kills the child (KILL to its group,
  through `EdPool.interruptible`). While it waits, the frame draws but other keys wait for the command to end,
  as in Emacs; C-g is the one taken at once. The region's text is written through the host's queue (polled,
  native/src/proc.rs), so a large region does not block the loop. With a prefix argument
  (`C-u M-!`, `(shell-command CMD #t)`) the output is inserted at point, point before it and the mark after,
  under the filter's rules below. A command ending in `&` (not `&&`) runs as `async-shell-command`.
- **`async-shell-command` (`M-&`).** A third kind of compile's run: the output streamed into `*Async Shell
  Command*` (`async-shell-command-mode`, from `special-mode`: read-only, Motion state, `q`), with compile's
  carriage-return handling and bounds (20000 lines, 4 MiB), no header and no error list (the frame's
  next-error list and `compile-command` are left alone), then the line `Shell command finished` / `exited
  abnormally with code N` / `interrupted` with the time and duration. Standard input is /dev/null. `C-c C-k`
  there interrupts it (SIGINT to its group), killing the buffer kills it, and one still running when another
  starts is killed, after asking when the command is typed.
- **`shell-command-on-region` (`M-|`).** The region (Visual state's selection, which it leaves, else point and
  mark) goes to the child's standard input; the output is shown as `M-!` shows it. With a prefix argument
  (`C-u M-|`) the region is replaced.
- **Filters.** `C-u M-|`, `:{range}!CMD`, the `!` operator and `C-u M-!` change the text only when all of these
  hold: the command exited 0, it was not killed, its output was UTF-8 (decoded strictly) and within 16 MiB,
  and the buffer did not change while it ran (a timer's edit, a shared note's remote edit). Otherwise the
  text is left as it was, the output and error go to `*Shell Command Output*`, and the echo area says why,
  ending `; the text is left as it was`. Only the standard output replaces the text: the error never enters
  it, and when the command succeeded the error's first line is shown in the echo area. A read-only buffer is
  refused before anything runs. The replacement is one undo step. Whole-line filters put point on the first
  non-blank of the first line, and a last line with no newline stays without one.
- **`:!` and the `!` operator.** `:!CMD` runs CMD as `M-!` does; `:{range}!CMD` filters those lines
  (`evil-ex-shell-command`). Everything after the `!` is the shell line: the ex parser now takes a leading `!`
  as the command name by itself, so `:!~/bin/x`, `:!<f` or `:!=` are not read as other ex names. `!{motion}`
  (and `!!`, `3!!`) reads the motion, as `>` does, puts point on its first line and opens the ex line with
  `.,.+N!` (`.!` for one line); in Visual state `!` opens it with `'<,'>!`. The command typed after that runs
  as `:{range}!`, with the ex history.
- **Choices and differences from Emacs and Vim:**
  - The shell is `sh`, not `$SHELL` or `shell-file-name`. The plan's "the user's shell" is read as "a shell
    line the user typed": the owner's login shell is nushell, where `sort` is a builtin over structured data,
    so `nu -c sort` would not sort a region's lines. These are POSIX lines, as compile's are.
  - A filter replaces only on exit 0 and only with standard output; Emacs and Vim replace on any exit and
    merge the error in. `C-u M-!` inserts under the same rule; Emacs inserts whatever came.
  - The output is shown in the echo area only when it is one line, not when it fits a resized echo area.
    `*Shell Command Output*` is in fundamental mode, as in Emacs.
  - `M-&` with one running asks to kill it, as compile does; Emacs asks to use a new buffer
    (`async-shell-command-buffer`). There is one `*Async Shell Command*`, its output not an interactive shell
    (no comint input), and it ends with a status line Emacs puts in the echo area instead.
  - The `!` operator opens the ex line, as Vim does; evil reads `!` from its own prompt. Its `.` repeat is
    off.
- **Not in it:** `:!!` (repeat the last shell command) and `%`/`#` expansion to the file name in `:!`; `:r
  !CMD` and `:w !CMD`; `shell-command-on-region`'s error buffer argument and `shell-command-default-error-buffer`;
  `shell-mode`/comint input to `*Async Shell Command*`; `$SHELL`. The server's `shell-command-to-string` and
  `call-process` (scm/process.scm, on the hub) are untouched.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-shell-command`, `test/shell-command.test.mts`
  (8). `C-u M-|` with `sort` over a region in Emacs state replaces it: argv `['sh', '-c', 'sort']`, the
  program's directory, error not merged, strict decoding, `TERM=dumb`, point and mark around the output, one
  `C-/` bringing the text back. `M-|` without the prefix shows `apple` and leaves the text. `M-!` reached from
  Normal state. A failing filter (`exit 3`), a 0xFF byte, a child killed by TERM and 17 MB of output each leave
  the text and the modified flag as they were, with the reason in the echo area and the failing sort's output in
  `*Shell Command Output*`. `:%!` failing leaves it too. A sort writing to its error replaces the text with its
  output only, the error in the echo area. A timer's edit during `sleep 0.3; sort` stops the replacement. A
  read-only buffer is refused with nothing spawned, from Scheme and from `:%!`. A failing filter in `*Shell
  Command Output*` itself keeps its text. `:1,3!sort`, `!j` (the ex line `.,.+1!`, point on the first line),
  `2!!` with `tac`, `V j !` (`'<,'>!`), a last line without a newline kept so, and `:!~/no-such-program` taken
  whole (exit 127). `M-!` shows one line in the echo area with no window, stdin `/dev/null`, merged and lossy;
  three lines with exit 4 shown in another window, unselected, with the status in the echo area; no output, a
  failure with no output, colours dropped; `C-u M-!` inserting at point only on exit 0; `(shell-command ...)`
  and `:!echo` shown, not inserted. C-g during `M-! sleep 30` kills the child, says Quit, and the next `M-!`
  runs. `M-&` streams (the first line before the second), read-only, unselected, no header, the status line,
  `compile-command` and the error list untouched. `M-! echo bg &` runs async. `C-c C-k` gives `Shell command
  interrupted`, and killing the buffer kills its child. Every entry evaluated inside `Ed.proc.replay` is refused
  with process-error, and so is `(evil-ex-execute "%!sort")` (reported), with nothing spawned and the text
  unchanged. In a web frame and with no `host.proc`, `M-!`, `M-&`, `M-|`, `!` and `:%!` refuse before any
  minibuffer and nothing spawns.
  Also passed: `edwin-compile` (39), `edwin-typecheck`, `edwin-headless` (21), `edwin-native` (31),
  `edwin-scheme` (38), `edit-security` (21) and `edit-lockdown` (6) (scm/emacs.scm, scm/evil.scm and
  compile.ts also load on edwind, where every one of these commands refuses since it has no `host.proc`),
  `edit-grep` (14), `edwin-next-error` (12), `edwin-proc` (6), `nix build .#edwin` (unit 22, `tests/gui.rs` 5
  with 1 ignored, `tests/terminal.rs` 35; its first run failed only at Xvfb startup under a load of 9.6, and the
  rerun passed), and `nix flake check`. After the last fix (a failing filter in `*Shell Command Output*` keeps
  its text) `edwin-shell-command`, `edwin-typecheck` and `edwin-compile` were run again and passed. `nix build
  .#edwin` and `nix flake check` were not run again for it.

## Opening a file or URL in the desktop's application (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `bib-open-external`, on proc-host-spawn): one way to hand a
reference's file or URL to the desktop's own application, which Edwin had only as a web frame's new tab (`host.openUrl`, false everywhere else).

- **`Ed.openUrl(target, {confirmed})`** (src/proc.ts) gives null when TARGET is on its way, else why not, as a
  string the caller shows. TARGET is a URL or an absolute file name. It goes to the host's `openUrl(target,
  confirmed)`: the desktop program's is the native `openExternal` (native/src/open.rs), a web frame's opens a new
  tab for http, https and mailto only, and edwind's Node host opens nothing. Org's `org-open-at-point` on an https
  link now goes through it (in a terminal or window frame the link opens in the desktop's browser).
- **Never while the image replays (R16.15).** Under the same gate as `Ed.proc` (the replay and the rest of its
  turn): `Nothing opens while the image replays`. No Scheme primitive reaches it, so `edwinclient -e` cannot ask
  for it either (nor `__n.openExternal`: no Scheme primitive reaches the JavaScript globals). The limit is
  Ed.proc's: a procedure the image defines and that runs later, outside the replay (a key binding, a hook, a
  timer), is not told from the user's own. Today the one command that reaches Ed.openUrl is Org's https link, so
  the most it does is show a web page.
- **The opener** is `xdg-open` found on PATH, run with an argv of exactly `xdg-open TARGET`, never a shell. It
  outlives the call and the program, as the viewer it starts does, so it is not one of proc.rs's children (those
  are ended with the program): its own session (`setsid`, no controlling terminal), SIGPIPE back to its default,
  `close_range(3, ~0, CLOSE_RANGE_CLOEXEC)`, standard input, output and error on /dev/null (a terminal-only
  opener such as w3m fails rather than drawing over the terminal Edwin holds), and a thread that waits for it, so
  it is never a zombie and the loop never waits for it. A missing opener is said at once (`Cannot run xdg-open: No
  such file or directory`); what the opener itself does once started is not seen.
- **What it opens.** Refused at once, whatever the caller says: a target holding a control character, one that
  starts with `-` (it would read as an option), one that is neither a URL nor an absolute file name, a URL holding
  a space, a scheme other than http, https, mailto and file (`javascript:`, `data:`, `ftp:`, `smb:` ...), a mailto
  whose query names an attachment (`attach=`, `attachment=`, escaped or not: some mail programs attach the local
  file it names), a file: URL with a query, a fragment, another machine's host or a broken escape. A file (an
  absolute name, or a file: URL decoded) is opened by its real path, so a symlink named `x.pdf` that leads to a
  `.desktop` file is judged as that file, and the opener gets the path that was checked, which never starts with
  `-`. Never opened: what is not a regular file (a directory, a missing file), a `.desktop` file, a file with any
  execute bit, and a file that starts `#!` or is ELF whatever its name (the desktop's type detection can read the
  content). Opened only when the caller passes `confirmed: true` (the user said so): a file whose extension is not
  on the allow-list of documents (pdf, epub, djvu, ps, eps, odt, ods, odp, odg, doc, docx, xls, xlsx, ppt, pptx,
  rtf), plain text (txt, md, org, csv, tsv, tex, bib, log), images (png, jpg, jpeg, gif, webp, bmp, tif, tiff,
  avif, heic, heif), audio (mp3, ogg, oga, opus, flac, wav, m4a, aac) and video (mp4, m4v, mkv, webm, mov, avi,
  ogv), compared without case.
- **Choices**, each reversible:
  - The confirmation lifts only the type allow-list: `.desktop` files, executables and scripts are never opened
    (as mail-attachments-open has it: a type outside the allow-list can be saved, not opened).
  - HTML and SVG are off the allow-list (a browser runs their scripts); they open with a confirmation.
  - The checks are in the native program, beside the spawn, not in the TypeScript: the one place a file is
    stat'ed and handed on. A file changed between the check and the opener's start (same uid) is not caught.
  - http, https and mailto URLs are handed on as given; only the file: scheme is decoded and checked.
  - Directories are refused, not shown in a file manager: no caller needs one.
  - A web frame's tab is opened with `noopener`, so `window.open` gives null whether or not a popup blocker
    stopped it: it now says nothing went wrong, where it used to say `Could not open (popup blocked?)` every time.
- **Differences from Emacs** (`browse-url`, `browse-url-xdg-open`, citar's and mu4e's openers): no per-scheme
  handler table and no `browse-url-browser-function`; every URL goes to the desktop's default application, and
  Emacs never refused a type.
- **WSL** (an owner question, decision 19, with no default for it in the plan): Edwin finds `xdg-open` on PATH
  and names no other opener. On a WSL host the fleet can put an `xdg-open` on PATH that hands its argument to
  Windows (wslu's `wslview`), or xdg-utils' own `xdg-open`, which uses `wslview` when it finds one; the by-eye
  check on WSL is the owner's.
- **Not in it:** no caller but Org's https links: `SPC y o` and the `citar-open` stub are bib-open-reference's,
  mail parts (and their 0600 files in a private directory) were declined with mail (decision 5), act-at-point was
  declined (decision 18). No Scheme command (`browse-url`) and no confirmation prompt of its own: a caller that
  allows `confirmed` asks first.
- **Checked by**, on ex44: `nix build .#edwin`, whose cargo unit tests (22 passed) include open.rs's five, with a
  fake `xdg-open` (a script writing its argv to a file, handed by its absolute path rather than by changing PATH,
  which the proc tests running beside it read): `the_opener_gets_exactly_its_name_and_the_target` (argv exact for
  an https URL holding `$HOME;` and backquotes, and for a file by its real path through a symlink, a
  `file://localhost` URL with `%20` and a plain name with a space; the opener reaped, `/proc/PID` gone),
  `urls_outside_the_allow_list_and_options_are_refused` (`javascript:` in either case, `data:`, `ftp:`, `-x`,
  `--help`, spaces, newlines, relative names, mailto attachments, a file: URL with a query, a fragment, another
  host, a bad or NUL escape; the fake never runs),
  `programs_scripts_and_desktop_files_are_refused_even_when_confirmed` (a .desktop file, a .pdf with the exec bit,
  a `#!` script named .txt, a .sh, an ELF named .png, a .pdf symlink to the .desktop file, by name and by file:
  URL, confirmed or not; a directory; a missing file), `a_type_off_the_allow_list_opens_only_when_confirmed` (an
  `.HTML` page and an extensionless README refused, then the page allowed when confirmed; a `.PDF` allowed) and
  `an_opener_that_is_not_there_is_said`. Through the built program and its V8 binding,
  `tests/terminal.rs`'s `an_org_https_link_goes_to_xdg_open_on_path`: edwin on a pty with a throwaway HOME and a
  fake `xdg-open` first on PATH (that child's PATH only), whose init.scm makes an Org buffer with an https link
  holding `$HOME;` and backquotes and runs `org-open-at-point`: the fake gets exactly its own name and the URL
  (`tests/terminal.rs` 35 passed, `tests/gui.rs` 5 passed and 1 ignored).
  `nix build .#checks.x86_64-linux.edwin-open` (new, test/open.test.mts, 4 passed): the target and the
  confirmation reach the host as given (only `true` confirms) and its answer comes back; edwind's init.scm and an
  image form sent by another client get `Nothing opens while the image replays` and reach no host, then the same
  procedure typed by the user opens; edwind's Node host opens nothing; an Org https link reaches the host and its
  answer is shown. With the replay line taken out of `Ed.openUrl` the replay test fails. Also `edwin-typecheck`,
  `edwin-proc` (6 passed), `edwin-headless`, `edwin-native`, `edit-lockdown` and `edit-security`, and `nix flake
  check --keep-going` (all 37 checks passed; a first run under load had failed in the package build at gui.rs
  `the_close_button_asks_about_changes` with `Xvfb did not start`, and passed rerun at a quiet time, then again
  on 2026-11-16 on emacs-to-edwin 3a0ea7b).

## direnv for child processes (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-direnv`, on proc-shell-command): `Ed.proc.envFor(dir)`
asks direnv for the directory's environment, kept per .envrc modification time, for compile, grep, formatters and
language servers. Risk named: direnv runs project code only where the owner already allowed it; Edwin never calls
`direnv allow`.

- **`Ed.proc.envFor(dir)`** (src/proc.ts) finds the nearest `.envrc` from DIR up through the host's files
  (`host.files.stamp`) and runs `direnv export json` there, through `Ed.proc.spawn`, so the image's replay gate and
  the web frame's and edwind's refusals apply as to any child; it refuses at once, before any wait, as before.
  What direnv prints on exit 0 is the change set (a value of `null` unsets the variable), which callers pass as
  `env`. compile, grep and the shell commands already did (proc-compile, proc-shell-command), so they now run in
  the project's direnv environment with no change of their own.
- **The plain environment** (`{}`) when there is no `.envrc` from DIR up (direnv is not run at all), when direnv
  is not on PATH or DIR is gone (nothing said; the caller's own child says a missing directory), and when direnv
  fails: a blocked `.envrc` exits 1 and still prints its own `DIRENV_` variables, none of which is used, and the
  echo area gets direnv's error line without its colours, ``direnv: error /p/.envrc is blocked. Run `direnv
  allow` to approve its content; the plain environment is used``. Output that is not a JSON object of strings and
  nulls, and a direnv that takes over 120 s (killed), say so in the same way. Only direnv's own `direnv: error`
  line is ever shown: a failure without one says `direnv ended with code N`, never another line of the error
  output, which is the `.envrc`'s own and may print a token (the echo area is logged in *Messages*). After a
  second a load still going says `direnv: loading /p/.envrc`, and the note is cleared when the load ends unless
  something else was said since.
- **C-g stops it.** A command awaiting a promise holds every key (pool.ts), so compile, grep and the shell
  commands would otherwise freeze the frame for as long as direnv takes, up to the 120 s. The wait is
  `EdPool.interruptible`: C-g kills direnv and the command quits (`Quit`), its own child never started. Nothing
  is kept, and the stopped run is forgotten at once, so an ask made before the killed direnv has ended starts a
  direnv of its own. Every envFor wait is interruptible (but one asked with `{quit: false}`, which lsp-direnv
  added), so C-g quits every caller sharing a run; a stopped run
  never resolves to the plain environment (it is a process-error for any caller still waiting).
- **Kept** per directory with the `.envrc`'s stamp (inode, modification time, size), in this frame's memory only:
  never storage, the image, edwind or a log, since an `.envrc` often exports tokens, and each caller gets its own
  copy. Two asks for one directory and `.envrc` at once run direnv once. Only an allowed `.envrc`'s result is kept, so a
  blocked one is asked again each time and works as soon as the owner runs `direnv allow` in a shell, without
  touching the file.
- **Choices**, each reversible:
  - direnv's own `DIRENV_DIR`, `DIRENV_FILE`, `DIRENV_DIFF` and `DIRENV_WATCHES` are passed on, as a shell with
    the direnv hook would have them, so a child that runs direnv itself sees the environment as loaded.
  - The key is the `.envrc` alone, as the package says: a file it watches (`watch_file`, a flake.lock under
    nix-direnv) changing, or `direnv deny`, takes effect when the `.envrc` changes or in a new frame. A host
    whose files give no stamp asks direnv every time.
  - direnv from PATH (the frame's: the program's own, the unit's for frames edwind's unit starts); no pinned
    path. Timeout 120 s, long enough for nix-direnv building a shell the first time.
- **Not in it:** formatters and language servers (lang-format, lsp-*) do not exist yet; they get the
  environment by calling `Ed.proc.envFor` as compile does. No `.env` files (direnv's `load_dotenv`), no `direnv
  allow`, `deny` or `reload` command, no mode-line indicator. With no `.envrc` above DIR direnv is not asked, so
  a frame started from a shell that had direnv loaded for another project keeps that project's environment for
  its children there.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-proc` (now with direnv on the suite's PATH), 13 passed,
  against a stand-in direnv first on PATH that keeps direnv 2.38's protocol (its blocked output measured on
  ex44 with a throwaway HOME): an allowed `.envrc` puts its bin first on PATH and a program only there runs, by
  `Ed.proc.run` with the environment and through `compile`, and not without it; no `.envrc` up from a directory
  runs no direnv; every call is exactly `direnv export json` in DIR; two asks at once run direnv once; a caller
  changing its copy changes nothing kept; a kept directory runs no direnv again until its `.envrc` is rewritten
  with a later time; a load past a second shows the loading note and clears it when done, a quick one says
  nothing; one past the timeout (the suite shortens the 120 s envFor asks to 300 ms in its stand-in host) is said,
  killed and not kept; C-g during a 60 s direnv rejects envFor with quit and kills it, an ask made at once after
  starts a direnv of its own, and through M-! in a
  buffer under the `.envrc` the command ends with `Quit`, its shell never started, and the next M-! loads the
  environment and runs a program only its PATH has (these three cases failed against the first version of this
  package, the C-g one by waiting the whole 60 s); a failing `.envrc` whose error output has no `direnv: error`
  line shows `direnv ended with code 1` and its output reaches neither the echo area nor *Messages*; a blocked
  `.envrc` gives `{}` (not its `DIRENV_` variables), says direnv's error, compile's
  program is not found, and it is asked again and loads once a marker says it is allowed; unreadable output is
  said; no direnv on PATH gives `{}`; an empty directory is refused, and so is envFor in `Ed.proc.replay`, with
  nothing spawned. And against the real direnv with a throwaway HOME and XDG directories: a blocked `.envrc`
  that would touch a file gives `{}` and the error line, and the file is not there. A `null` (unset) reaches the
  desktop program's spawn as a removal: natives.rs maps null to None and native/src/proc.rs calls `env_remove`
  (read, not run in the program). `edit-grep` failed at first, 13 of 14: its count of stamps per grep ("each
  file once", 3000) now also met the `.envrc` look from the search's directory up, one stamp per level; the count
  leaves out `.envrc` stamps and it passed, 14. Also passed: `edwin-typecheck`, `edwin-compile` (39),
  `edwin-shell-command` (8), `edwin-headless` (21), `edwin-native` (31), `edit-lockdown` (6), `edit-security`
  (21), `nix flake check --keep-going` and `nix build .#edwin` (unit 22, `tests/gui.rs` 5 with 1 ignored,
  `tests/terminal.rs` 35). All of these were run again after the C-g fix, with the same counts; in that
  `nix flake check --keep-going` only `edwin-bench` failed (the shadow stack's cost past its 10% limit, a timing
  under load on ex44, in the Scheme evaluator this package does not touch), and run again alone it passed (7.8%).

## The commit message buffer (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-message-modes`, on lang-evil-minor-maps): the buffer a
commit message is written in, as magit's git-commit-mode gives it: the summary line's length shown, comment lines,
C-c C-c to finish and C-c C-k to abort. It starts `src/vc.ts`, where git and jj will run (git-runner on).

- **`Vc.message({name, text, comment})`** (src/vc.ts, the global `Vc`, which git-runner extends with `Vc.start`)
  opens a buffer named NAME holding TEXT, point at its start, in the selected window, in `vc-message-mode`, and
  gives a promise: the message once the user finishes, null when they abort or kill the buffer. COMMENT is the
  prefix of a comment line: `#` by default (git's), `JJ:` for jj. The opener runs whatever takes the message (git
  commit, jj describe) from TypeScript; Scheme can finish or abort a message, never open one or say what is done
  with it.
- **`vc-message-mode`** (scm/emacs.scm, so no new .scm), derived from text-mode, shown as `Message`, with
  `vc-message-mode-hook`. Its lexer (`H.lexSeg`) shows the summary line in `vc-message-summary`, the characters
  past `vc-message-summary-max-length` (68) and a second line that is not blank in `vc-message-warning`, and the
  comment lines in `cm`, the comment face every mode uses. The two new faces are in display.ts FACES and in
  vc.ts's sheet `vc-css`, which test/display.test.mts now checks against each other.
- **C-c C-c** (`vc-message-finish`) gives the message without its comment lines, cleaned as `git stripspace
  --strip-comments` cleans it (`Vc.cleanMessage`: trailing white space, git's space, tab and CR only, so a no-break
  space, \v and \f stay; runs of blank lines go, leading and trailing ones too; one final newline), and kills the buffer, so the window shows what it showed before.
  **C-c C-k** (`vc-message-abort`) gives null and kills it; killing it any other way (kill-buffer-hook) gives null
  too. Both keys are vc-message-mode-map's, so they work in Normal and in Insert state.
- **Choices**, each reversible:
  - The summary is the first line that is neither blank nor a comment (magit's `git-commit-summary-regexp`), so a
    template that starts with comment lines still has its summary found; the second line is the one after it.
  - The limit is magit's default, 68, in a variable the user can set; a segment drawn from inside the summary line
    counts its columns from the line's start.
  - An empty message (nothing left once cleaned) is refused with `The message is empty: write one, or abort with
    C-c C-k`, and the buffer stays: git would abort the commit, here the user chooses.
  - NAME must not name a live buffer: a second message under the same name, or one over a buffer of the user's, is
    refused and changes nothing. The commands git-commit and jj describe will name their buffers per repository.
  - The buffer opens in Normal state, as any text buffer; evil-collection starts an empty message in Insert
    state, which is left for git-commit to decide.
  - `vc-message-mode` turned on by hand has no commit waiting: C-c C-c and C-c C-k say so and change nothing.
  - A signal from the mode's hooks (a broken `vc-message-mode-hook` in init.scm) kills the new buffer before
    `Vc.message` rethrows it, so no buffer with no message waiting is left to refuse the name.
- **Not in it:** no ZZ and ZQ (with-editor's Evil keys); no scissors line (`commit -v`'s diff below `>8`); no
  trailers (Signed-off-by), message history (M-p, M-n) or fill settings; no comment-syntax entry, so gc does not
  write the opener's prefix. Nothing calls `Vc.message` yet: git-commit and jj describe will. No desktop-only stub
  goes (git-status-view removes vile-vcs-status and vile-magit-status). This package created `test/vc.test.mts`
  and the check `edwin-vc`; git-runner adds its cases there.
- **The limit of the replay refusal.** `vc-message-finish` and `vc-message-abort` are ordinary commands, so a form
  in edwind's image that a frame replays can finish or abort a message being written. What the opener does with
  the message then runs in the same turn, where `Ed.proc` refuses (R16.15), so the commit itself cannot start from
  a replayed form; this relies on that gate and has the limit the Ed.proc section records. The mode, its commands
  and the faces also load in edwind (host-node.cts), where nothing calls `Vc.message` and no process exists.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (new, test/vc.test.mts, 7 passed):
  stripspace's cleaning with `#` and `JJ:`; each face, on the whole buffer and on a segment from inside the
  summary, with the limit at 68 and at 72; a blank or comment second line and jj's prefix; C-c C-c from Insert and
  from Normal state giving the cleaned message, the buffer gone and the window back; C-c C-k and kill-buffer giving
  null; an empty message refused with the buffer kept and nothing given; a name in use (a pending message's, a
  user buffer's) refused with nothing changed; the mode turned on by hand refusing both keys; a signalling
  vc-message-mode-hook leaving no buffer behind; no-break space, \v and \f kept as git stripspace keeps them.
  `edwin-display` (20,
  FACES against `vc-css`), `edwin-typecheck`, `edwin-native` (31, boot.ts's FILES equal host-node.cts's) and
  `edwin-headless` (21) passed. `nix build .#edwin`: unit tests 22 passed, `tests/gui.rs` 5 passed and 1 ignored,
  `tests/terminal.rs` 35 passed. The lexer on a 10,000-line message (a `commit -v`-sized buffer), a keystroke
  then a 4,000-character segment: p50 0.06 ms, at most 1.9 ms over 50 keystrokes, inside the 2 ms budget.
  `nix flake check --keep-going`: all checks passed (`edit-lockdown` 6, `edit-security` 21, `edit-frame` 24,
  `edit-console` 4 and `edit-image` 15 among them: vc.ts and the mode load in edwind too, ex44's public one
  included, and add no server capability).

## Running git and jj (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-runner`, on proc-frame-api and git-message-modes; owner
decision 12): the one way Edwin runs git and jj. Every later git and jj package (status, stage, commit, log, the
jj views) starts its children here, never through `Ed.proc` directly.

- **`Vc.repo(dir)`** (src/vc.ts) gives the repository an absolute directory is in, `{vcs, root}`: the nearest
  directory up from it that holds `.jj` (a jj workspace, colocated or not) or `.git` (a directory, or a worktree's
  or submodule's file), `.jj` first, so a colocated workspace is jj's and a git repository inside a jj workspace is
  git's. It reads the file system through `host.files.tree` and runs nothing, so nothing a repository holds can run
  while it is found; null outside a repository and where the host has no file tree (a web frame, edwind). The
  package text's "host.vcs" is read as this: no new host surface, the processes stay `host.proc`'s through
  `Ed.proc`, so its refusals apply unchanged.
- **`Vc.start(repo, args, opts)`** gives the running child (as `Ed.proc.spawn` does) and **`Vc.run(repo, args,
  opts)`** its whole output, error and exit. Only `git` and `jj` run; ARGS starts with a subcommand name (so no
  global option of the caller's comes before or after Vc's); the child runs in the root, with an environment Vc
  fixes (OPTS can give timeout, maxBytes, lossy, merge, onOut, onErr and input, not cwd or env). The replay
  refusal is checked before anything that waits (`Ed.proc.refusal()`, new), so a call from the image's replay
  starts nothing, at once or after awaits in the same turn.
- **git's hardening.** Every subcommand gets `--no-pager -c core.fsmonitor=false -c core.pager=cat -c
  diff.external= -c alias.SUB=` (SUB the subcommand: git runs a builtin by its name, but looks any other name up
  as the repository's `alias.NAME`, a shell command when it starts with `!`; with the alias emptied git refuses
  the name, `expansion of alias failed`, so a name that is no builtin, a typo or a subcommand an older git
  lacks, runs nothing), and `-c core.hooksPath=/dev/null` unless it is commit, push or the sequencer (merge, rebase,
  cherry-pick, revert, am), which keep the repository's hooks; a subcommand named nowhere gets no hooks. Every
  subcommand is a read unless it is on the write list (commit, push, the sequencer and add, apply, bisect, branch,
  checkout, checkout-index, clean, clone, fetch, hash-object, init, ls-remote, merge-file, mv, notes, pull,
  read-tree, remote, reset, restore, rm, stash, submodule, switch, tag, update-index, worktree: they change the
  work tree, the index, the history or a remote, and keep the repository's drivers, signature programs and
  transport). A read, a name on no list included (reflog, annotate, format-patch, range-diff, grep, verify-commit),
  also gets:
  - `--no-lazy-fetch` (right after `--no-pager`): a partial clone fetches no object it lacks, so a read never runs
    the remote's transport, its core.sshCommand, `remote.*.uploadpack` or credential helper. git passes it on to the
    gits it runs (as GIT_NO_LAZY_FETCH). A git too old to know the switch refuses it and runs nothing. `-c
    protocol.allow=never` stays, but it does not stop such a fetch alone: git gives a repository's
    `protocol.NAME.allow=always` (ext, ssh) precedence over it from any scope.
  - `-c log.showSignature=false`, and each signature program the repository's own configuration names
    (`gpg.program`, `gpg.openpgp.program`, `gpg.ssh.program`, `gpg.x509.program`) set back to the user's (the last
    value from global, system or command scope; git's `gpg`, `ssh-keygen` or `gpgsm` when none). A format such as
    `%G?`, `%GS` or `%GK` verifies the commit's signature with the program of its format, which log.showSignature
    does not cover.
  - each filter driver the repository's own configuration declares (local and worktree scope, include.path files
    included) emptied: `-c filter.NAME.clean= -c filter.NAME.smudge= -c filter.NAME.process= -c
    filter.NAME.required=false`; and each merge driver it declares emptied, `-c merge.NAME.driver=`: `show
    --remerge-diff`, `log --remerge-diff` or `--diff-merges=remerge`, and `-m` or `--diff-merges=on` under a
    `log.diffMerges=remerge` (the repository's or the user's), merge a merge commit's parents again, with the
    driver the `merge` attribute names for each conflicting file. With the driver emptied git fails to run the
    empty command (`error: cannot run : No such file or directory` in *vc-process*), keeps the file as `remerge
    CONFLICT`, shows the diff and exits 0. Each diff driver it declares is emptied too, `-c diff.NAME.textconv=
    -c diff.NAME.command=`: `status -v` prints a diff with the textconv driver and takes no `--no-textconv`. git
    then fails to run the empty program, so `status -v` in such a repository exits 128 and runs nothing. Drivers
    and signature programs are read first, in one `git config --show-scope --null --get-regexp
    '^(filter|merge|diff|gpg|mailmap)\.'` (a driver's key has three parts; merge's and diff's own settings,
    merge.conflictStyle, diff.external, two).
  - the repository's own `mailmap.file` (added by git-blame) set back to the user's (`-c mailmap.file=`, empty
    when the user names none): blame and log read that file, and a FIFO there hangs them.
  - after the subcommand: diff, show, log, diff-tree, diff-files and diff-index get `--no-ext-diff --no-textconv
    --submodule=short`; status, diff, diff-files and diff-index `--ignore-submodules=dirty`; blame and annotate
    `--no-textconv --no-ignore-revs-file` (the second added by git-blame); grep `--no-textconv
    --no-recurse-submodules` (added by git-todos). A read with no such switch (`reflog -p`, `range-diff`) is held by the emptied diff drivers:
    git fails to run the empty textconv program (`reflog -p` exits 128) rather than run the repository's.
    The submodule switches keep a read out of a submodule's work tree: the git that would look there runs under
    the submodule's own configuration, and its filter drivers are not the superproject's to empty. On the command
    line they beat a repository's `submodule.NAME.ignore` and `diff.submodule=diff`. describe has no such switch
    and reads no diff.ignoreSubmodules, and its `--dirty` and `--broken` compare a submodule's work tree (through
    its clean filter) when the submodule's commit has not moved, so those two are refused (below); `describe`
    itself looks at no work tree.

  The environment:
  GIT_TERMINAL_PROMPT=0, GIT_OPTIONAL_LOCKS=0, GIT_EDITOR=false and GIT_SEQUENCE_EDITOR=false (a repository's
  sequence.editor beats GIT_EDITOR; a rebase has the frame as both since the interactive rebase's section), GIT_PAGER=cat, no GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE from Edwin's own
  environment, and LC_MESSAGES=C with LC_ALL and LANGUAGE unset, so git's messages are English.
- **safe.directory.** Vc never sets it. A repository git refuses as owned by someone else (`detected dubious
  ownership`, exit 128) is shown as such: the exit rejects with a user-error `git refuses ROOT as unsafe: it
  belongs to another user (safe.directory)`, said in the echo area too, and nothing is retried.
- **jj's hardening.** Every subcommand gets `--no-pager --color=never --config ui.diff-formatter=:git` (no external
  diff tool) and, since git-jj-log, `--config ui.log-word-wrap=false` (a user's word wrap breaks a template's
  lines at their spaces even with no terminal), JJ_EDITOR=false and GIT_TERMINAL_PROMPT=0. The plan's "fixed templates" are the callers': Vc sets
  none, and every jj call whose output is parsed (git-status-view, git-jj-log and after) gives its own `-T`, so a
  user's `templates.*` settings never change what is parsed. A template runs no program. jj 0.45 keeps a
  repository's settings beside the user's config, out of the repository, but adopts for good a
  `.jj/repo/config.toml` or `.jj/workspace-config.toml` it finds in the repository with no config id beside it
  (checked on the pinned jujutsu: it moves the file beside the user's config and runs its diff tool). Vc looks for
  that first (through a secondary workspace's `.jj/repo` file too) and refuses, running nothing: `jj not run in
  ROOT: FILE is jj settings the repository brings, which jj would take as yours for good (they may run programs).
  Look at them, then run jj there once in a terminal to take them`.
- **Switches that would undo it** are refused before a `--`: `--ext-diff`, `--textconv`, `--paginate`,
  `--show-signature`, `--submodule`, `--ignore-submodules` and `--recurse-submodules` (git takes the last of a
  switch given twice, and `ls-files --recurse-submodules` reads inside submodules), and `--dirty` and `--broken`
  (describe's, which look into a submodule's work tree) for git, and for git any prefix
  of one of them too (`--textc`, `--ignore-sub=none`, `--dirt`): status, cat-file, ls-files and other subcommands take a
  long switch by a prefix, so `--text` is refused as well and a caller says `-a`; `--config`, `--config-file`, `--config-toml`, `--color`, `--tool`, and `-R` and
  `--repository` (another repository than the one looked at) for jj. A caller puts what the user typed (revisions,
  paths) after a `--`.
- **Refused subcommands:** `difftool`, `mergetool`, `help`, `instaweb` and `web--browse` start nothing: each runs a
  program the repository's configuration names (`difftool.NAME.cmd`, `mergetool.NAME.cmd`, `man.NAME.cmd`,
  `browser.NAME.cmd`) and no setting turns that off. `whatchanged` (deprecated) runs nothing either: git 2.55
  looks its name up as an alias first, which Vc empties.
- **`*vc-process*`** logs every child: `$ ` and its whole argv (quoted where a shell would need it), its id and
  root, then its error output (the first 8 KiB) and how it ended (`exit N`, `killed by SIG`, `timed out`, `stopped:
  ...`). Nothing from the environment. The buffer is read-only, never modified, keeps no undo and keeps its last
  256 KiB from a line's start.
- **`edwin-vc`** (nix/checks.nix) uses the existing `suiteWith` (programs on PATH) to bring nixpkgs' git and jujutsu, so the jj option names tested are those of that jujutsu (0.45.1).
- **Choices**, each reversible:
  - Filter drivers are emptied only for read subcommands and only when the repository's own configuration
    declares them: the user's global ones (git-lfs) stay, and add, commit, checkout and the rest keep the
    repository's filters, as the owner expects for writes. The cost: in a repository whose own config declares its
    filter (git-crypt), the read views show what is stored, not the decrypted text; one whose own config declares
    `filter.lfs.*` (`git lfs install --local`) loses LFS in them, so a pointer file whose time changed shows as
    modified.
  - Merge drivers the same way: a repository whose own config declares one gets a plain text merge where a remerge
    diff would have used it, with git's `cannot run` error line in *vc-process*. Refusing `--remerge-diff` and
    `--diff-merges` instead would still have left `-m` under a `log.diffMerges=remerge`, and a log view may well
    pass `-m` or `--diff-merges=first-parent`.
  - Each read subcommand runs one `git config` first to find those drivers and programs (about 2 ms); nothing is
    cached, so a config changed between two reads is never missed.
  - `describe --dirty` and `--broken` are refused rather than made safe: git has no switch that keeps describe out
    of a submodule's work tree, and `-c submodule.NAME.ignore=all` would need the submodules listed first. A
    package that wants a dirty mark reads status, which `--ignore-submodules=dirty` covers.
  - The subcommand is not checked against a list of git's builtins; its alias is emptied instead, so the rule is
    git's own (a builtin runs, anything else is refused) and holds for a subcommand this git lacks. A `git-NAME`
    program on PATH or in git's exec path still runs for a non-builtin NAME: those are the user's programs, not
    the repository's.
  - A repository's own signature program is replaced, not refused: the read views still show a signature's status,
    checked by the user's program.
  - Submodules show in the read views by their commit only, unlike magit: a submodule whose work tree has changes
    but whose commit has not moved shows as unchanged, and a moved one as `Subproject commit` lines, not as the
    diff inside it. Looking inside would run a git under the submodule's configuration.
  - In a partial clone a read of an object the clone lacks fails (git's `missing blob` error, in *vc-process*);
    a fetch (git-remote) or a write that fetches brings it.
  - A jj repository's own settings are refused, not overridden key by key: jj would keep them for good, and a
    setting such as a signing program would run on the next describe whatever Vc overrides. The plan allowed a
    prompt; a refusal is stricter and simpler, and a question asked from outside a running command (a refresh, a
    timer, two jj calls at once) would contend with the command loop for the next key. The user takes the settings
    by running jj there once in a terminal; Vc then runs, and its `ui.diff-formatter=:git` still holds.
  - Output is UTF-8 as Ed.proc gives it (a child whose output is not is stopped) unless the caller passes `lossy`:
    the views (git-status-view, git-log-show) choose for their own commands; a patch built from a diff must not be
    lossy.
- **Not in it:** no command uses the runner yet (git-status-view is the first); no status view, so no
  desktop-only stub goes. `git stash show -p` is a write here (stash is on the write list, by its other
  subcommands) and so runs the repository's textconv driver: a package that shows a stash runs `diff` or `show`
  on it instead. `range-diff` and `format-patch` get no `--no-ext-diff`/`--no-textconv`/submodule switches (a
  package that runs them adds them; the emptied drivers hold meanwhile). `--output=FILE` on diff, log and show is
  not refused: a caller's switch, not the repository's. jj's own git calls (`jj git fetch`, `push`) run git
  under the repository's git config: git-jj-remote decides their hardening. No version floor for git or jj but
  that git knows `--no-lazy-fetch` (one that does not refuses every read).
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (test/vc.test.mts, 20 passed: the 7 of the
  message buffer and 13 of the runner): Vc.repo from a subdirectory, a colocated jj workspace found as jj, a git
  repository inside a jj workspace, a worktree's .git file, none outside one or without a file tree; git status
  (porcelain v2) and jj status with the exact argv (`alias.status=` in it), root and environment, `--no-lazy-fetch`, the driver and signature query first, the diff
  and submodule switches after the subcommand, a jj fixed template, Vc.start's running child; hg, sh, a relative root, a global
  option as the subcommand, `--ext-diff`, `--textconv`, `--ignore-submodules(=none)`, `--submodule=diff`,
  `--recurse-submodules`, describe's `--dirty`, `--dirty=*` and `--broken`, the prefixes `--ignore-sub=none`, `--recurse`, `--textc`, `--text`, `--show-sig` and `--dirt`, jj's `--config=`, `--tool`, `-R`, `-RPATH` and
  `--repository=` refused with no child started, `--ext-diff` after `--` taken as a path; a hostile git fixture
  whose .git/config names marker scripts as core.fsmonitor, core.pager, diff.external, diff.evil.command and
  textconv, filter.evil.clean, smudge and process, gpg.program (log.showSignature on) and, through include.path,
  filter.inc.clean: plain git on it runs fsmonitor, the diff command, textconv, the process filter and the included
  clean filter (the control), and status, diff, log -p and show through Vc exit 0 and run none, the diff still
  shown; the pager on a terminal: plain git log and show under util-linux `script` run core.pager (the control),
  the argv and environment Vc gave log and show, run again under `script`, run nothing of the repository's
  (through Vc itself git writes to a pipe and starts no pager either way); post-checkout runs for plain checkout
  and not through Vc, pre-commit runs for commit through Vc; signature programs: three commits with an OpenPGP,
  an SSH and an x509 signature header and the repository's gpg.program, gpg.ssh.program and gpg.x509.program as
  marker scripts: plain `git log --format=%G?` runs each format's and plain `git log` (log.showSignature) the
  OpenPGP one (the control), and through Vc `%G?` for each, log and show run none; with a global gpg.program the
  read runs the user's program and the argv sets all four keys back; a `--filter=blob:none` clone whose origin is
  `ext::sh -c touch% MARKER` with `protocol.ext.allow=always`: plain git show HEAD~1 runs it (the control), and
  show, log -p, diff HEAD~1 HEAD and cat-file through Vc do not; a superproject whose submodule's own config sets
  a marker clean filter and textconv: with the submodule's file changed and its commit in place, plain `describe
  --dirty` and `--broken` run the clean filter (the control), through Vc both are refused with no child and
  `describe --tags` runs nothing and gives the tag; then the submodule moved on a commit and changed again,
  diff.submodule=diff: plain status runs the clean filter (the control), status, diff, diff-files -p, diff-index
  -p, log -p and show through Vc run nothing, status shows the submodule's new commit and diff its `Subproject
  commit` lines; a repository with a merge commit whose parents conflict on a file with `merge=evil`, and
  merge.evil.driver a marker script: plain `show --remerge-diff`, and plain `log -p -m -1` once
  log.diffMerges=remerge is set, run the driver (the control), and `show --remerge-diff`, `log -p --remerge-diff
  -1`, `log -p --diff-merges=remerge -1`, `log -p -m -1` and `show -m` through Vc exit 0, run nothing, show the
  `remerge CONFLICT` line and carry `merge.evil.driver=`; a repository whose config sets shell aliases `zz`, `st`
  and `status` to marker scripts: plain `git zz` and `git st` run them (the control), through Vc `zz` and `st`
  fail with git's `expansion of alias failed`, running nothing, and status is git's own. Run against the code
  before the review fixes, the signature, partial-clone, submodule, describe, merge-driver and alias cases fail
  (the pager case passes there too: the hardening it proves was already in place); a  hostile jj fixture with a planted .jj/repo/config.toml (pager and diff-formatter scripts): plain jj on a copy
  adopts it and runs the diff tool (the control), Vc refuses it from the workspace, from a secondary workspace and
  for a planted .jj/workspace-config.toml, starting nothing and leaving the file where it was; once plain jj has
  taken it, status, diff, log -p and show through Vc run no tool of it and diff is git's format; an unsafe
  repository (GIT_TEST_ASSUME_DIFFERENT_OWNER) refused as unsafe with one status, no retry, no safe.directory, the
  message in the echo area and git's in *vc-process* (the suite sets a German LC_ALL, but the sandbox likely has no
  German locale data, so this shows the environment Vc sets more than locale independence); under
  Ed.proc.replay, Vc.run of git and jj, Vc.start of commit and a run after two awaits all refused with no child,
  and without host.proc refused; *vc-process*'s argv, id, root, error output and exit, shell quoting, read-only
  with no undo, and kept to 256 KiB from a line's start after 30 runs of 10,000-character arguments.
  `edwin-typecheck`, `edwin-proc` (6), `edit-lockdown` (6) and `edit-security` (21) passed, re-run after the review fixes.
  After the third review's fix (diff drivers emptied; a `status -v` case in the hostile-repository test, whose
  control runs the textconv driver): `edwin-vc` (20) and `nix flake check` passed, every check (`nix build .#edwin`'s
  GUI test failed once at Xvfb startup, then passed on rerun).
  After the fourth review: the submodule test's controls now compare the file's content every time. They had
  failed about one run in eight: the changed file's size differed from its index entry's, so plain git called it
  changed unread and ran the clean filter only when the entry was racily clean. A new case covers reads on no list:
  plain `reflog -p` and `annotate` run the textconv driver, and through Vc they run nothing. A name on no list is a
  read and `add` is a write. Plain `difftool -y`, `difftool HEAD~1 -- a.txt`, `mergetool` (a conflicted merge)
  and `help log` run the repository's tool, man viewer and merge tool. Through Vc, those and `instaweb` and
  `web--browse` are refused with no child started. That case fails against the code before this fix.
  `node --test test/vc.test.mts` passed 60 of 60 runs (21 tests), and the superproject case alone 100 of 100,
  where it had failed 4 of 30 before the fix. `edwin-vc` passed on one build and five `--rebuild` runs, and
  `edwin-typecheck` passed. `nix flake check` failed once, only in `nix build .#edwin`'s gui test (Xvfb did not
  start, so edwin-daemon failed with it), and passed on its rerun.
  Before the review fixes: `nix build .#edwin`: unit tests 22 passed, `tests/gui.rs` 5 passed
  and 1 ignored, `tests/terminal.rs` 35 passed. `nix flake check --keep-going`: every check passed but
  `edwin-bench`, which failed on the shadow-stack budget (19.4% against 10%) while edwin-crash and `nix build
  .#edwin` ran beside it; run again alone it passed (8.6%, generator mode 1.17x). This package does not touch the
  evaluator. Among the passes: `edit-lockdown` 6, `edit-security` 21, `edit-frame` 24, `edit-image` 15,
  `edit-console` 4 (vc.ts loads in edwind, ex44's public one included, where there is no host.proc and no file
  tree: Vc.repo gives null and Vc.start refuses, so no server capability is added).

## Diffs as files and hunks, and partial patches (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-diff-model`, on git-runner): parse unified diffs into
files and hunks and build the partial patches staging applies. The status buffer (git-status-view) shows what
`VcDiff.parse` gives; `s`, `u` and `x` on a file, a hunk or a region (git-stage) apply what `VcDiff.patch` builds.

- **`VcDiff.parse(text)`** (src/vc-diff.ts, new, through the seven places of the touch list, after `vc`; the
  global `VcDiff`) reads what `git diff` prints, and `jj diff --git`, into files: `oldPath` and `newPath`
  (unprefixed and unquoted, null for /dev/null), `status` (modified, added, deleted, renamed, copied, unmerged),
  `oldMode` and `newMode`, `binary`, the `header` lines, the `hunks` and `text`, the file's part of the diff as
  given. A hunk has its @@ line, its starts and counts (an omitted count is 1), and its `lines`, each keeping its
  first character (` `, `-`, `+`, `\`). A hunk is read by the counts of its @@ line, never by what its lines look
  like: a removed `-- x` prints as `--- x`, and a file's line can read `diff --git` or `@@`. A text that is not a
  diff of this shape signals `error` with the line, rather than giving a part of it.
- **`VcDiff.gitArgs`** are the switches a git diff for parse is taken with, after the runner's own: `--no-color
  --src-prefix=a/ --dst-prefix=b/ --no-relative --unified=3 --inter-hunk-context=0`, so the user's or the
  repository's color.diff, diff.noprefix, diff.mnemonicPrefix, diff.relative, diff.context and diff.interHunkContext
  cannot change the shape (with diff.context = 0 every patch, even a whole file's, would fail `git apply`; a -U on
  the command line beats it). diff.algorithm and diff.indentHeuristic still choose which lines pair up, which
  every patch built here survives. A blank context line (diff.suppressBlankEmpty) is read as the context line
  it is, and a C-quoted name (core.quotePath, or a quote, backslash or control character in it) is unquoted, its
  escaped bytes read as UTF-8. A name whose bytes are not UTF-8 is shown one character per byte and the file marked
  `notUtf8`: written back that name would be another file's, so only the whole file, as git printed it, is picked.
- **`VcDiff.patch(files, picks, reverse)`** gives the patch for PICKS, each `{file}` (the whole file), `{file,
  hunk}` or `{file, hunk, lines}` (lines by their index in the hunk's lines), to be applied forwards or, REVERSE,
  with `--reverse`: `git apply --cached` stages a pick of `git diff`, `git apply --cached --reverse` unstages one of
  `git diff --cached`, and `git apply --reverse` discards one of `git diff` from the work tree. Null when nothing is
  picked (git apply refuses empty input). Forwards, a change not picked stays as it was before: a removed line
  becomes context and an added one goes; reversed, it stays as it is after: an added line becomes context and a
  removed one goes. The side the patch is applied to keeps every line, so its starts stand, and the other side's
  move by what the hunks kept before give or take; the counts are the lines written (no `--recount` needed).
- **Choices**, each reversible:
  - A pick that takes every change of a file (all its hunks, or all their lines) is the whole file, given as git
    printed it: its rename, copy, mode change, creation or deletion go with it.
  - A partial pick carries content only, on the path the patch is applied to (the old one forwards, the new one
    reversed): a rename, copy or mode change is not carried, so unstaging a hunk of a staged rename keeps the
    rename staged. A new file staged in part is still created with the lines picked (an intent-to-add entry takes
    it), and unstaged in part it stays with the lines not picked; a deleted file the other way round.
  - Refused with `user-error`: a copy staged in part (its lines belong to a file the patch would have to create
    whole); a pick that would leave a line with no newline before another (a `\ No newline at end of file` line
    whose change is not picked while a change after it is: the result cannot be a file, so the user picks both);
    a binary file whose diff has no data (take it with `--binary`); a conflicted file (`diff --cc`, `* Unmerged
    path`), which is parsed and shown but has no patch. A hunk of a binary file, a mode change or a pure rename
    cannot be picked: they have none, so only the whole file.
  - A `diff --git` line names the file only where no ---/+++ or rename line does (an empty file added or
    deleted, a mode change): unquoted names with spaces are split where the two agree.
  - Picks out of range signal `args-out-of-range`; context lines picked mean nothing, and a hunk with no change
    picked is left out.
- **Not in it:** no buffer, command or key (git-status-view and git-stage). `apply` is on the runner's write
  list, so the user's or the repository's apply.whitespace still applies to these patches: `fix` would change what
  is staged, so git-stage should pass `--whitespace=nowarn`; no word diff, `--color-moved` or
  combined-diff hunks (a conflicted file is whole-only and has no patch); copies need `-C` or diff.renames=copies.
  A text file that is not UTF-8: `Ed.proc` decodes strictly, so its diff fails as the runner reports, and a
  lossy decode would corrupt the patch, so callers keep the strict one. The hunk's function context after the @@
  is kept in `header` but not written into partial patches.
- **Image replay and edwind.** Pure text: nothing here runs a process, so it adds no capability. vc-diff.ts loads
  in edwind too (host-node.cts), ex44's public one included, where it is a parser nothing calls.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (37 passed: git-runner's 21 and
  test/vc-diff.test.mts's 16; edwin-vc is now its own derivation, so fast-check's NODE_PATH reaches this suite
  alone and not the edwind ones), under a throwaway HOME whose .gitconfig sets color.ui and color.diff always,
  diff.noprefix, diff.mnemonicPrefix, diff.suppressBlankEmpty, diff.relative, diff.context = 0 and
  diff.interHunkContext = 10:
  - A hand-written diff parsed: removed and added lines that read `--- x`, `+++ y`, `@@ -1 +1 @@`, `diff --git`
    and `\ ...`, a blank context line, an omitted count, a quoted UTF-8 name with a quote and a space, a rename with
    spaces and no hunk, a mode change, an empty file deleted, a binary file, `diff --cc` and `* Unmerged path`;
    each file's text is its part, and five malformed texts are refused.
  - The control: plain `git diff` under that configuration is coloured and has no prefixes. The same diff
    through Vc with gitArgs parses. Another control: plain `git diff` there gives zero-context hunks; through Vc
    with gitArgs the same change (lines 3-4 and 21 of 30) gives two hunks of three context lines each side, and a
    line, a hunk and the whole file of it each pass `git apply --cached --check`. `jj diff --git` parses: a hunk with no newline at the end, an added file.
  - Picks: null for no pick or for context lines only; refused for picks out of range, a copy staged in part, a
    binary file without data, and a name that is not UTF-8 picked in part (the whole file is given as printed); a
    copy unstaged in part is rewritten to its new path; the no-newline refusal, and the pick beside it that is
    allowed.
  - The property (fast-check, 100 runs each; `VCDIFF_RUNS` raises it, and `VCDIFF_SEED` with `VCDIFF_PATH`
    replays a failure). Up to four files, named with a space, a quote, a tab, a backslash, a UTF-8 letter and a
    directory. Each is changed, added (intent-to-add when staged or discarded), deleted, renamed (unstaging only: a
    work tree has no renames against the index), changed in mode with or without content, or binary. Lines read
    like diff syntax, with CR and blank lines, with and without a final newline. The diff runs through Vc.run
    with gitArgs and `--binary`, and its hunks take each file's old text to its new one. Picks are random: whole
    files, whole hunks, or random lines. Each pick is staged (`git diff`, `git apply --cached`), unstaged (`git
    diff --cached`, `git apply --cached --reverse`) and discarded (`git diff`, `git apply --reverse` onto the work
    tree). Each patch passes `git apply --check` with those switches. Applied, it leaves in the index (or the work
    tree) exactly the blobs and modes the pick means, worked out from the target's own text. A pick is refused
    exactly when that text cannot be a file.
  - Two fixed cases the random runs meet only a few times in a hundred: a line of a staged rename unstaged (the
    rename stays), and the refused pick. A last test checks that the random runs met every status, binary, mode,
    and a part of a changed, added and deleted file. In one measured run each was met 27 times or more (before
    discarding added runs),
    so a miss is not a flake to expect.
  - The parser's one finding from the property was a rename whose names have spaces. Its `diff --git` line is
    ambiguous, so the names now come from the rename lines. The other failures were in the test itself (a tab in a
    name, an empty restore).
- **Other checks:** 300 runs of each property also passed locally, before discarding was added.
  `edwin-typecheck` passed.
  `nix flake check` passed on the final tree, every check. Among them were `edwin-vc` 36, `edit-lockdown` 6,
  `edit-security` 21, `edit-console` 4 and `edit-image` 15. vc-diff.ts loads in edwind and adds no capability.
  `nix build .#edwin` ran too: 22 unit tests passed; `tests/gui.rs` had 5 passed and 1 ignored; `tests/terminal.rs`
  had 35 passed. An earlier `nix flake check`, before the review fixes, failed only in `tests/gui.rs`: two tests
  hit "Xvfb did not start", the known flake. Everything else in that run passed.

## The git status buffer (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-status-view`, on git-diff-model): magit's status buffer,
with sections, folding and refresh, on SPC g g and SPC g G, in place of the desktop-only stubs `vile-vcs-status`
and `vile-magit-status`. It is the first user of the runner (git-runner) and of `VcDiff.parse` (git-diff-model).

- **`vc-status`** (SPC g g) and **`git-status`** (SPC g G), in src/vc-git.ts (new, through the seven places of the
  touch list, after `vc-diff`). The commands take Edwin's own names (owner decision 12); the stubs and their names
  are gone. They look for the repository from the current buffer's directory (`Ed.compile.directory`, new: the
  directory a grep from the buffer runs in, its listing's or its file's, else the program's own; a status
  buffer's is its repository's root). `vc-status` takes the nearest repository, jj first, as `vile-vcs-status` did;
  `git-status` the nearest `.git` alone (`Vc.repo(dir, 'git')`, new), so in a colocated jj workspace it shows the
  git repository's status, as `vile-magit-status` did.
- **The buffer** `*git-status: NAME*` (NAME the root's last component; another repository of the same name gets
  `<2>`), one per repository, in `git-status-mode` (shown as `Git Status`), read-only, in Motion state, with the
  SPC leader. What it shows, magit's sections in magit's order, each only when it has something:
  - `Head:` the branch and its last commit's subject; `(no commit yet)` on an unborn branch; a detached HEAD
    shows its commit's short hash. `Merge:` the upstream and its subject, `(gone)` when it no longer exists.
  - `Untracked files` (git's normal mode: a new directory as `dir/`), `Unmerged paths` (git's words: both
    modified, added by us...), `Unstaged changes` and `Staged changes`, each file with its label (modified, new
    file, deleted, renamed `old -> new`, copied, new type) and, unfolded, its hunks; `Stashes`; `Unpulled from
    U` and `Unpushed to U` (at most 100 each, then `(N more)`), or `Recent commits` (10) when the branch has no
    upstream or it is gone.
  - A folded section with a body ends its heading in `…` (magit's indicator where there is no fringe). Files and
    the stashes start folded, the rest unfolded.
- **Reading.** Only read subcommands, each through `Vc.run` with its hardening: `status --porcelain=v2 --branch
  --show-stash -z --untracked-files=normal --find-renames`, `diff` and `diff --cached` with `VcDiff.gitArgs` and
  `--find-renames`, then `log --format=%h %s` for the head, the upstream, the unpulled and unpushed or recent
  commits, and `log --walk-reflogs` of `refs/stash` for the stashes. `git stash list` and `branch -vv` are not
  used: stash and branch are writes to the runner, which keep the repository's signature programs and drivers.
  The three of status and the diffs run at once, then the logs at once. Each read is bounded (16 MiB, 120 s).
- **Folding and redrawing.** There are no text properties, so the text is drawn from the model again (dired's
  way), each line with a row that says its section, faces and what RET visits. A fold is kept by its section's id
  (the section, the file's path, the hunk's index), so it survives `g r`, and a section folded keeps the folds
  of its parts for when it is unfolded again; the fold of a section gone from an unfolded parent is forgotten.
  Point stays on the line it was on, at the same column, or on the nearest section around it still shown, or on
  the same line number.
- **Keys** (scm/evil.scm, as evil-collection binds magit's): TAB `git-status-toggle` (the innermost section at
  point; a line with nothing under it says `Nothing to fold here`), `g r` `git-status-refresh`, C-j and C-k
  `git-status-next-section` and `-previous-section` (any depth), `g j` and `g k` the next and previous of the
  same depth, RET `git-status-visit` (a file at its first line; on a hunk or a hunk line, the file at that line
  on the new side, a removed line where it was; an untracked directory, its listing; a file not in the work tree,
  a deleted one, is refused with `PATH is not in the work tree`),
  `q` quit-window. SPC g g or SPC g G again, from the status buffer or from any file of the repository, reads it
  again into the same buffer.
- **Refresh.** A refresh started later wins: one that finishes after a newer one draws nothing, nor does one
  whose buffer was killed meanwhile.
- **Faces:** `git-section`, `git-dim` (labels, notes), `git-branch`, `git-remote`, `git-hash`, `git-hunk`,
  `git-added`, `git-removed`, in display.ts FACES and in the sheet `vc-git-css`, which test/display.test.mts checks
  against each other.
- **Choices**, each reversible:
  - SPC g g in a jj workspace (colocated or not) is refused: `ROOT is a jj workspace, and Edwin has no jj view
    yet: SPC g G shows its git repository's status when it is colocated`. Emacs opened majutsu's log there;
    git-jj-log gives `vc-status` its jj view. The `vile-majutsu-status` stub (SPC g J) stays for that package.
  - Outside a repository the command is refused (`Not in a repository: DIR`), where magit asks for one to
    initialise or pick.
  - Names from status, and the commit subjects, are decoded lossily (they are only shown); the diffs strictly:
    a patch must never be built from a lossy text, so a diff that is not UTF-8 shows its files without hunks and
    `(the diff is not shown: its text is not UTF-8)`. The same for a diff past 16 MiB, or one VcDiff.parse
    refuses. The note covers the whole section: one file that is not UTF-8 hides the hunks of all.
  - A control character in a name shows as `?`, so a name with a newline stays on one line.
  - Conflicted files are listed with git's words but show no diff: their combined diff is not parsed into hunks
    (git-diff-model), and conflicts are git-sequencer's and git-conflict's.
  - Headings show no hashes but a detached HEAD's (magit's default).
- **For git-stage**, which lives in the same file: the buffer keeps the parsed diffs (`model.diffs.unstaged` and
  `.staged`, what `VcDiff.patch` picks from) and each file's own part of them, and each line's row its section id
  (file path, hunk index, line index). A status name read lossily must not be passed back to git; the diff's
  names are strict.
- **Not in it:** no staging, discarding, committing or any other write (git-stage on); no commit view (RET on a
  commit does nothing: git-log-show); no in-progress merge or rebase header (git-sequencer); no TODO section
  (git-todos, "The TODO section", added it since); no numbered fold levels (1-4), no S-TAB cycling, no auto-refresh on save; no ignored files; no
  submodule's own changes (the runner shows a submodule by its commit only).
- **Image replay and edwind.** The commands check `Ed.proc.refusal()` first, and every child goes through
  `Vc.run`, which refuses under the image's replay, in a web frame and in edwind (no `host.proc`); `Vc.repo` reads
  the file tree only. vc-git.ts loads in edwind too (host-node.cts), ex44's public one included, where the
  commands refuse and no capability is added.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (46 passed: vc.test.mts's 21, vc-diff's 16
  and test/vc-git.test.mts's 9), with real git and jujutsu:
  - A fixture repository with an upstream (a bare repository, moved on from another clone and fetched), a local
    commit, a stash, a conflicting merge in progress, staged addition, deletion, rename and change, unstaged
    changes (one on a staged file, `sp ace.txt`), an untracked file and directory: SPC g g's text compared whole,
    line by line; only status, diff, log and the runner's config query run, each with the hooks off; the faces of
    a heading, the branch, the upstream, a label and a hash.
  - TAB on a file (its hunk shown, removed and added lines in their faces), on a hunk line (the hunk folds, point
    to its heading), on a section and on the stashes; a section folded, refreshed and unfolded again keeps a.txt
    unfolded; a line with nothing under it, the Head line and a blank line say so and change nothing.
  - `g r` after a new file and a changed one: the new untracked file, a.txt still unfolded with its new hunk,
    point on the same line and column, and on a blank line between sections the same line; SPC g g from the status buffer and from a file deeper in the repository
    reading it again into the one buffer.
  - C-j, C-k, `g j` and `g k`, and their ends; RET on an added and a removed line (the file at lines 4 and 2), on
    a deleted file (refused) and on an untracked directory (its listing); q.
  - A repository with no commit yet; a detached HEAD (and `Recent commits`); a branch with no upstream; an
    upstream that is gone.
  - Refused with no child started: outside a repository, SPC g g in a jj workspace; SPC g G there shows the
    colocated git repository; `vc-status` and `git-status` under `Ed.proc.replay`.
  - The stubs gone (`vile-majutsu-status` kept), SPC g g and SPC g G bound to the new commands.
  - A modified file that is not UTF-8: the note and the files without hunks; a name with a newline shown with
    `?`; a refresh whose buffer is killed while it reads.
  - A repository whose own config names core.fsmonitor, core.pager, diff.external, a diff driver's textconv and
    command, a filter's clean and smudge, gpg.program with log.showSignature, and alias.status, all marker scripts,
    with a stash: plain `git diff` runs them (the control); its status buffer, the stash and the unfolded diff
    (git's own text, not the textconv's) run none.
  - `edwin-display` (20, FACES against `vc-git-css`), `edwin-typecheck`.
- **Refresh cost**, measured on ex44 in the headless runtime (a scratch script, not a check): a repository of
  20,000 files of 50 lines, 500 of them changed and 50 new: a refresh (status, both diffs, log, drawing) took
  48-57 ms; with all 500 files unfolded (30,000 lines) 52 ms; a TAB there 8.6 ms; the lexer on a 4,000-character
  segment p50 0.05 ms.

## Staging and discarding in the git status buffer (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-stage`, on git-status-view): s, u and x in the status
buffer on files, hunks and selected lines, magit's stage, unstage and discard.

- **`git-status-stage`** (s), **`git-status-unstage`** (u) and **`git-status-discard`** (x), in src/vc-git.ts. Each
  acts on what the line at point shows: a part's heading (Untracked files, Unstaged changes, Staged changes,
  Unmerged paths: all its files), a file, or a hunk (its heading or any of its lines: the whole hunk, as in
  magit). In Visual state (v or V) they act on the changed lines selected, which must lie within one hunk
  (`The selection must lie within one hunk`); a selection of context lines only says `No change selected`. The
  selection is left first, back to Motion state. After each, done or failed, the repository is read again.
- **How each is done**, every child through `Vc.run` (the runner's hardening, its log in `*vc-process*`):
  - Whole files and parts by name: stage `git add -- PATHS` (untracked, unstaged and conflicted files; a
    deletion is staged too); unstage `git reset -q -- PATHS` (a rename's or copy's both names; with no commit yet
    reset empties the index entry); discard an unstaged file `git checkout -q -- PATHS` (back to the index), an
    untracked file or directory `git clean -f -d -q -- PATHS`.
  - Hunks and lines by a patch `VcDiff.patch` builds from the diff shown, on standard input of `git apply
    --whitespace=nowarn --no-ignore-whitespace` with `--cached` (stage), `--cached --reverse` (unstage),
    `--reverse` (discard unstaged) or `--reverse --index` (discard staged).
  - Discarding anything staged (a file, a hunk, lines, the whole part) is the reverse patch with `--index`: it
    leaves the index and the work tree as HEAD has them there. git refuses it (`does not match index`) when the
    work tree has further changes to that file, and the refusal is shown as git's (`git apply failed (exit 1):
    see *vc-process*`), nothing changed: the unstaged changes are never thrown away with the staged ones.
- **Discard asks first**, a y or n question naming what goes: `Delete untracked NAME?`, `Delete untracked N
  files?`, `Discard the unstaged changes to NAME?`, `Discard this hunk of NAME?`, `Discard the selected lines of
  NAME?`. n says `Nothing discarded` and runs nothing. The patch is built before the question, so a pick that
  cannot be applied is refused before anything is asked.
- **Names.** Every path goes after `--` as a literal pathspec (`:(literal)NAME`), so `star*.txt` names that file
  and not `starX.txt`; `Vc.start` takes no global `--literal-pathspecs`. The names come from status, read
  lossily (git-status-view): a name holding U+FFFD (one that is not UTF-8, or one that has that character) is
  refused (`NAME: its name is not UTF-8, so Edwin does not give it back to git; use a terminal`), never passed
  back. Hunks and lines come from the diff, read strictly; a part whose diff is not shown (its note) has no hunks
  to pick, and x on one of its staged files is refused for the same reason.
- **The repository's configuration.** `apply` runs with the hooks off. With `--cached` it touches only the index
  and runs no filter; without it, it writes the work tree through the repository's filters, as the runner lets
  every write.
  `--whitespace=nowarn` and `--no-ignore-whitespace` keep a repository's `apply.whitespace=fix` from changing
  the lines staged and `apply.whitespace=error` from refusing them, and `apply.ignoreWhitespace` from matching
  context loosely. add, reset, checkout and clean are the runner's writes: they keep the repository's filter
  drivers (a clean filter on add, a smudge filter on checkout), as git in a terminal does, with the hooks off.
- **Keys** (scm/evil.scm): s, u and x for git-status-mode in Motion and in Visual state (Visual state's own s, u
  and x would come first otherwise).
- **Choices**, each reversible:
  - A conflict: s stages it (`git add`, so it is marked resolved, as magit does); u says `Not staged`; x refuses
    (`A conflict is not discarded here: resolve it, then stage it with s`), where magit offers ours or theirs:
    conflicts are git-sequencer's and git-conflict's.
  - s on a staged line says `Already staged`, u on one that is not `Not staged`, where magit offers the reverse.
  - A selection must lie within one hunk; magit also stages a selection of several files' headings. Not built.
  - `git clean -f -d` leaves an untracked directory that is a repository of its own (it would take `-f -f`), and
    the ignored files under an untracked directory.
  - A staged binary file is unstaged by name, but cannot be discarded (`a binary file needs its diff taken with
    --binary`): the diff shown is read without --binary.
- **Not in it:** S and U (stage or unstage everything from anywhere), stage with intent to add (`git add -N`),
  the lines of an untracked file, discarding a conflict, magit's `k` alias, trash instead of delete, undo of a
  discard.
- **Image replay and edwind.** The commands check `Ed.proc.refusal()` before anything, so under the image's
  replay nothing is asked and no child starts; `Vc.run` refuses there too, in a web frame and in edwind.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (54 passed: vc.test.mts's 21, vc-diff's 16, vc-git's 9 and test/vc-stage.test.mts's 8), test/vc-stage.test.mts with
  real git, each result compared with `git show :PATH` and its blob id with `git hash-object` of the expected text:
  - s on a hunk stages it alone (the other hunk and the work tree left), u on the staged hunk unstages it; both
    by `git apply --cached` with the whitespace switches and the hooks off.
  - V j over two removed lines stages them alone; V on one staged line and u unstages it alone; u on a staged
    line with no selection unstages its hunk; V on an added line alone stages it after the line it replaces; a
    selection across two hunks refused, one of context only says so; the index unchanged by both.
  - s on a file, u on a staged rename (old name back, new name untracked), s on the untracked `star*.txt` (not
    `starX.txt`), s on the Untracked heading (a directory's files too), u on the Staged heading, s on the Unstaged
    heading (a deletion staged); `Already staged`, `Not staged`, `Nothing to stage here`.
  - x on an unstaged hunk: the question, n changes nothing and runs no write; y takes the hunk out of the work
    tree, the index untouched; V x on one added line; x on a modified file and on a deleted one; on `star*.txt`
    alone, on an untracked directory and on the Untracked heading.
  - x on a staged hunk: out of the index and the work tree; on a staged file whose work tree differs, refused
    with nothing changed; on a new file staged (gone from both); on a staged rename (both names back).
  - A conflict: x refused without a question, u `Not staged`, s resolves it. A branch with no commit yet: s and u
    on a file.
  - `apply.whitespace=fix` and `=error` with `apply.ignoreWhitespace=change`: added lines with trailing spaces
    staged as they are.
  - A name that is not UTF-8 refused with nothing added; the three commands under `Ed.proc.replay` refused with no
    child started.
  - `nix flake check -L --keep-going`: all checks passed, `nix build .#edwin` among them (gui tests run), with
    `edwin-typecheck`, `edit-lockdown` (6) and `edit-security` (21). A first `nix flake check` failed only on
    `edwin-bench`, a timing limit (shadow stack 13.1% against 10% under load; 8.2% on the rerun), which this
    package does not touch.

## Committing from the git status buffer (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-commit`, on git-stage): commit, amend, fixup and reword,
the message written in the commit message buffer (git-message-modes).

- **`git-commit`** (c c), **`git-commit-amend`** (c a), **`git-commit-reword`** (c w) and **`git-commit-fixup`**
  (c f), in src/vc-git.ts, bound in git-status-mode's Motion state (scm/evil.scm, evil-collection's magit keys).
  They also run from any buffer of a git repository by M-x (its repository found as SPC g g finds it); in a jj
  workspace they are refused (`ROOT is a jj workspace: describe its change with jj, or commit from SPC g G's
  status buffer`). From a status buffer they act on that buffer's repository, a colocated one's git included.
- **Before any message is written** the repository is read (as the status buffer reads it) and what git would
  refuse is refused: `N conflicted file(s): resolve and stage it/them first`; `Nothing staged: stage changes with
  s first` (c c, c f); `No commit yet: nothing to amend` / `reword` / `fix up`.
- **Save first: ask** (owner decision 12). The changed buffers visiting a file under the repository's root are
  offered in one y or n question (`Save a.txt before committing?`, `Save N changed buffers of ROOT before
  committing?`); y saves them all, n goes on with what the files hold. Buffers outside the repository are not
  asked about. Reword asks nothing: it takes no file. Saving does not stage: what is committed is the index.
- **The message buffer** `*git-commit: NAME*` (Vc.message, vc-message-mode; C-c C-c commits, C-c C-k aborts),
  holding for c c an empty first line, for c a and c w the last commit's message (`git log -1 --format=%B`), then
  `#` lines saying what is done, on which branch and in which repository, and the staged files (`Changes to be
  committed:`, for amend `Staged changes it takes as well:`). The command ends once the buffer is open (commands
  run one at a time, and C-c C-c is another); the commit runs when the message comes, and its failure is
  reported as a command's.
- **How each is done**, through `Vc.run` (commit keeps the repository's hooks, filters and signing, as the runner
  lets commit; GIT_EDITOR stays false, no editor is ever needed):
  - c c `git commit --cleanup=verbatim -F -`, c a with `--amend`, c w with `--amend --only --no-verify`: the
    message on standard input, never in the argv or `*vc-process*`. `--cleanup=verbatim`: Vc.message has
    cleaned it already (git stripspace's way, `#` comments), so the repository's commit.cleanup or
    core.commentChar cannot clean it again.
  - c w changes the message alone: `--only` with no paths leaves the staged changes staged and the tree as it
    was; `--no-verify` (owner decision 12): no pre-commit or commit-msg hook (prepare-commit-msg, post-commit and
    post-rewrite still run: `--no-verify` does not reach them).
  - c f `git commit --fixup=HASH`: the commit on the line at point (Recent commits, Unpushed: each commit line now
    carries its hash; a stash's and an unpulled one's, not in HEAD's history, do not), elsewhere asked for (`Fix up commit (HEAD): `, empty for HEAD).
    What is typed is resolved by `git rev-parse --verify --quiet --end-of-options REV^{commit}` (a read) into a
    full hash, so it never reaches `commit` as a switch (`Not a commit: REV`). The fixup also runs after the
    command ends, its hooks perhaps long.
  - A commit has no bound on its output, only a time (10 minutes): a hook may print as much as it likes (git
    sends it to the error output), and a bound would kill the commit partway. Kept are the first 64 KiB of the
    output (git's summary line first) and the last 64 KiB of the error output (git's or the hook's last words);
    `*vc-process*` keeps the first 8 KiB of the error output, as for every child.
- **A refused commit** (a pre-commit or commit-msg hook said no, or the commit could not start): git's last line
  of error output is said, `git commit failed (exit 1): WHY; the message is kept for the next commit (see
  *vc-process*)`, and the next command of the same kind in that repository opens with that message. It is
  taken when the buffer opens: C-c C-k on it lets it go.
- After a commit, done or not, every status buffer of the repository is read again, and git's line (`[main
  1234567] Subject`) is said.
- **Choices**, each reversible:
  - Reword is of HEAD only; rewording an older commit is a rebase (git-sequencer, git-rebase-todo). Magit's c w
    rewrites an older one through rebase.
  - Fixup only: no `--fixup=amend:` or `reword:` (they want an editor), no squash (c s), no instant fixup (c F)
    or autosquash: the rebase is git-sequencer's.
  - No extend (c e), no `--allow-empty`, no commit transient with switches (`--signoff`, `--no-verify` and the
    rest): the owner's repository settings or a terminal give those.
  - During a merge c c commits the staged resolution with the message written; git's MERGE_MSG is not put in the
    buffer (git-sequencer).
  - A shared buffer (one edwind holds) is saved by edwind; the commit does not wait for its answer, so y to the
    save question does not mean the file is written yet. What is committed is the index all the same; only a hook
    that reads the working tree (a formatter, a linter) may see the file as it was. Its `Wrote FILE` (or why
    not) is said when edwind answers.
- **Not in it:** commit from a jj workspace (git-jj-ops' describe), the diff of what is committed beside the
  message (magit's), commit message history (M-p/M-n), a GPG passphrase prompt (the child has no terminal: the
  user's agent and pinentry answer, or the commit fails and the message is kept).
- **Image replay and edwind.** The commands check `Ed.proc.refusal()` before anything, so under the image's
  replay nothing is read, asked or opened; `Vc.run` refuses in a web frame and in edwind as well.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (62 passed: vc.test.mts's 21, vc-diff's 16,
  vc-git's 9, vc-stage's 8 and test/vc-commit.test.mts's 8), with real git, the log and index read after each:
  - c c: the message buffer's whole text and point; the commit holds the staged file only, its message as written
    with the comment lines left out and white space inside a line kept; git's line said; the status read again;
    the argv `commit --cleanup=verbatim -F -`, the message not in it, the hooks on.
  - c a: the last message in the buffer with the staged file listed; the amended commit holds both files.
  - c w with a staged change and pre-commit and commit-msg hooks: the message changed, the tree unchanged, the change still
    staged, neither hook run; then c f on the first commit's line: `fixup! first`, both hooks run, `--fixup=` its
    full hash.
  - c f from a file buffer: the prompt; `--amend` typed is refused as no commit, with no commit run; RET fixes up
    HEAD.
  - A pre-commit hook that exits 1: its words said, HEAD unchanged, the change still staged; c c again opens with
    the kept message and commits it; the next c c starts empty; C-c C-k starts no commit.
  - A pre-commit hook that prints 3 MB: exiting 1, its last line said (not `exit null`), HEAD unchanged;
    exiting 0, the commit made and git's line said.
  - Save: one changed buffer of the repository asked about by name, y saves it, a buffer outside the repository
    is left; two asked about together, n saves neither and the commit takes the index alone.
  - Refused with no message buffer: nothing staged (c c, c f), no commit yet (c a, c w, c f), then the first
    commit of that repository; a conflict; a jj workspace; the four commands under `Ed.proc.replay` with no child
    started.
  - `nix flake check -L --keep-going`: all checks passed, `nix build .#edwin` among them (its cargo and gui tests
    run), with `edwin-typecheck`, `edwin-display` (20), `edit-lockdown` (6) and `edit-security` (21).

## The git log and commit view (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-log-show`, on git-commit): a log buffer with paging and a
commit view with its diff, magit's log and revision buffers.

- **`git-log`** (`l l` in the status buffer, evil-collection's key for magit's log of the current branch; M-x from
  any buffer of a git repository, found as SPC g g finds it, a jj workspace refused with `ROOT is a jj workspace:
  use jj log, or SPC g G and l l for its git repository's log`) opens `*git-log: NAME*` in `git-log-mode` (`Git
  Log`): a heading `Commits in ROOT`, then a line per commit, `HASH (REFS) SUBJECT  AUTHOR DATE`, newest first,
  the hash, the refs and the author and date in their faces (`git-hash`, `git-branch`, `git-dim`).
- **Paging.** The log is read 256 commits a page: HEAD is resolved once, when the log opens, to its full hash
  (`rev-parse --verify --quiet --end-of-options HEAD^{commit}`), and each page is `git log --no-color
  --encoding=UTF-8 --date=short --format=%H%x00%h%x00%D%x00%an%x00%ad%x00%s --skip=K --max-count=257 HASH --`,
  one commit more than the page to know whether more come. A commit made while paging does not shift the pages:
  no commit is shown twice or skipped. The last line says `(more: + or RET here reads the next 256)`; `+`
  (`git-log-more`) or RET on that line reads the next page. `g r` reads the log again from HEAD, as many commits as
  it shows (a page at least), in the background too.
- **In the background.** `l l`, `+` and `g r` end at once: the buffer says `(reading…)` or `(reading the next 256…)` and
  the page is drawn when git has printed it, so a long or slow history never holds the frame or the keys after it.
  A second `+` while a page is read says `Still reading the log`; `+` at the end says `No more commits`. A read
  started later (`g r`) wins over one still running, and a read whose buffer was killed draws nothing. A read that
  fails says so in the buffer, `(the log could not be read: see *vc-process*)` under the `Commits in ROOT`
  heading (never `No commit yet`, which only a read that found no HEAD says), and in the echo area. The two are told
  apart by `git rev-parse --verify --quiet`'s exit: 1 is no such commit (an unborn HEAD, an unknown name); any
  other failure (128: an unknown repository extension, dubious ownership, a corrupt HEAD) is raised, so the log
  keeps the page it shows under the note and RET on a commit says `git rev-parse failed (exit 128)` instead of
  `Not a commit`. A commit with an empty message has one blank line between its header and its diff.
- **`git-status-visit`** (RET) shows the commit at point in `*git-revision: NAME*` (`git-revision-mode`, `Git
  Revision`), one per repository, replaced by the next commit shown: a commit line of the log, of the status
  buffer (Recent commits, Unpushed, Unpulled, the Head and Merge lines) or a stash's line. The revision buffer
  shows `Commit:` (the full hash), `Parent:` or `Parents:` (RET on one shows it), `Refs:`, `Author:` with the date
  (ISO 8601) and `Committer:` when its name, address or date differs (an amended, rebased or cherry-picked
  commit), each value at column 11, one past the longest label, the message indented by four, then the diff a section per file
  (`modified`, `new file`, `deleted`, `renamed old -> new`, `copied`, a mode change or `(binary)` after the label)
  and its hunks. TAB folds a file or a hunk, C-j, C-k, `g j` and `g k` step through them, RET on a hunk or a line
  visits the work tree's file at that line (a path that is absolute or holds `..`, which a crafted commit's tree
  can name, is refused as `PATH is not in the work tree`), `g r` reads it again, `q` leaves. The status buffer's commands serve
  the three buffers: one drawing, one set of rows, folds and motions, each buffer with its own model.
- **Reading a commit**, two reads at once, like the status buffer's: the header and message by `git show
  --no-patch --no-color --encoding=UTF-8 --date=iso-strict --format=…` (lossy: only shown), the diff by `git show
  --format= --patch --root --diff-merges=first-parent` with `VcDiff.gitArgs` and `--find-renames` (16 MiB, the
  status buffer's notes when it is not shown). The diff is read lossily, where the status buffer's is strict: the
  revision buffer builds no patch, so a file that is not UTF-8 shows its hunks with U+FFFD for each such byte and
  hides none of the other files'. The revision comes from a buffer's line, and is still resolved
  to a full hash by `rev-parse --verify --end-of-options REV^{commit}` before `show` sees it (`Not a commit: REV`);
  c f's resolution is the same function.
- **The repository's configuration.** log, show and rev-parse are the runner's reads: the hooks off, no pager,
  no fsmonitor, no external diff or textconv, the repository's filter and merge drivers emptied, its signature
  programs the user's, `log.showSignature` off and no `%G` in the format (no signature verified), its aliases of
  those names emptied. The format, `--date`, `--no-color`, `--encoding` and `--diff-merges` fix the shape against
  the user's `format.pretty`, `log.date`, `color.ui`, `i18n.logOutputEncoding` and `log.diffMerges` (remerge
  would merge again with the merge drivers), `--root` against `log.showRoot=false`.
- **Choices**, each reversible:
  - No graph and no `--topo-order`: both make git walk the whole history before it prints the first line, which
    paging is for. Commits are in git log's default order.
  - A page is appended (`--skip`) where magit's `+` doubles the count and reads the whole log again.
  - `+` in `git-log-mode` takes the place of evil's `+` motion (next line's first non-blank), which `j` gives.
  - `l l` makes `l` a prefix in the status buffer, as `c` already is: `l` no longer moves right there (`l j` is
    undefined), as in evil-collection's magit, where `l` is the log transient.
  - A merge's diff is against its first parent, where magit shows git's combined diff: the combined diff is not
    read into hunks (git-diff-model), and the first parent's is what the merge brought to the branch. A stash is
    a merge too: its diff is the work tree's change against the commit it was made on.
  - RET on a hunk line of the revision buffer visits the file as the work tree has it, not as the commit had it
    (magit visits the commit's blob).
  - The opening of a revision waits for its two reads (as SPC g g waits for its status): it is one commit,
    bounded at 16 MiB of diff.
- **Not in it:** the log of another branch, of all refs or of a file (`l o`, `l a`, `l f`), log switches (the
  transient), the graph, the reflog, margin toggling, showing a commit typed at a prompt, the blob of a file at a
  commit, the history operations on a log line (git-history-ops), jj's log (git-jj-log).
- **Image replay and edwind.** `git-log`, `git-log-more` and RET check `Ed.proc.refusal()` before anything, and
  every child goes through `Vc.run`, which refuses under the image's replay, in a web frame and in edwind.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (72 passed: vc.test.mts's 21, vc-diff's 16,
  vc-git's 9, vc-stage's 8, vc-commit's 8 and test/vc-log.test.mts's 10), with real git and jujutsu:
  - A 1,000-commit fixture (one `git fast-import` stream), a tag and a branch: `l l` ends with `(reading…)`
    shown; then 256 commits, the first line compared whole, their hashes git log's first 256, the more line, the
    page read as `--skip=0 --max-count=257 FULLHASH --` with the hooks off, no --graph or --topo-order; the faces.
  - Paged to the end by `+` and by RET on the more line: each key ends with the reading line shown, each page's
    hashes git log's, all 1,000 once in order, no more line at the end, `No more commits`, the skips 0, 256, 512,
    768. A probe on a 2 ms timer measured the event loop held at most 4.1-5.1 ms a page, the keys returning in
    3.6-4.2 ms (the last edwin-vc run, alone on ex44); 20-75 ms a page in the flake check's run, under load. Asserted under the 2 s frame deadline, not near the
    measure: it is wall-clock time, which a loaded build host stretches; the background read itself is shown
    deterministically by the reading line after each key. The lexer on 60 lines of the 1,000-line buffer measured
    at 0.04 ms (printed, not asserted).
  - A commit made after the first page: the second page continues from the old tip; `g r` shows the new commit
    first and as many commits as were shown, `(reading…)` while it reads; `+` twice while reading says `Still reading the log` and reads once.
  - RET on a log line: the revision buffer's whole text (header, refs, author, message, a modified file's hunk, a
    rename, an added file); its faces; show with the hooks off, `--root` and `--diff-merges=first-parent`; TAB on
    a file, C-j to its hunk, RET on an added line visits the file at line 2; RET on `Parent:` shows the root
    commit, its files added, in the same buffer; RET on a row whose path is `../outside.txt`, `/etc/passwd` or
    `a/../../x` refused; q.
  - From the status buffer: RET on a recent commit, on the Head line, on a stash (a merge, its work tree change).
  - A merge: `Parents:` with both, its diff against the first parent only; a repository with no commit yet:
    `No commit yet`.
  - An amended commit whose committer and date differ from its author's: the whole revision text, `Committer:
    Other <…> DATE` aligned with the other lines; in it a file holding the bytes `caf\xe9`, shown as `+caf�`, and a
    UTF-8 file, both with their hunks.
  - git not on PATH: `M-x git-log` in a repository with a commit shows `Commits in ROOT` and the could-not-be-read
    line, the echo area `cannot run git`.
  - git starting and refusing the repository (`extensions.bogusext` under repositoryformatversion 1, exit 128)
    after the log was shown: RET on the commit fails `git rev-parse failed (exit 128): see *vc-process*`; `M-x
    git-log` keeps the commit line and adds the could-not-be-read line under it, the same message in the echo
    area, git's `unknown repository extension` in `*vc-process*`.
  - A commit with an empty message (`--allow-empty-message`): header, one blank line, the diff.
  - Refused: outside a repository and in a jj workspace with no child started; `git-log`, `git-log-more` and RET
    on a commit under `Ed.proc.replay`, no child started; a revision that is no commit (`--output=/tmp/x`):
    `Not a commit`.
  - A repository whose own configuration names core.fsmonitor, core.pager, diff.external, a diff driver's
    textconv and command, a filter's clean and smudge, a merge driver, gpg.program with log.showSignature,
    log.diffMerges=remerge and alias.log, alias.show and alias.rev-parse, all a marker script: plain `git show -p`
    of the side commit runs them (the control); its log, the merge's revision buffer (git's own diff against the
    first parent) and its parent's run none.
  - The existing suites unchanged (the status buffer's drawing now shared): vc-git's 9, vc-stage's 8,
    vc-commit's 8.
  - `nix flake check -L --keep-going`, before the review fixes: every check passed but `edwin-bench`, a timing
    limit (shadow stack 16.2% against 10% under load; 8.5% on its rerun, passed), which this package does not
    touch; `nix build .#edwin` among them (its cargo and gui tests run), with `edwin-typecheck`, `edwin-display`
    (20), `edit-lockdown` (6), `edit-security` (21) and `edwin-vc` (70; the paging held the loop 20-75 ms a page
    there, under load). A first run, before the last fixes, also failed once on `edit-crash` (R16.5, random
    SIGKILLs), which passed (7) on the second. After the review fixes (the Committer column, the lossy revision
    diff, the failed log's heading): `edwin-vc` (72), `edwin-typecheck` and `edwin-display`.

## The jj log and change view (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-jj-log`, on git-log-show): src/vc-jj.ts, the jj log as
the status view of a jj workspace, with a change view and its diff, in place of the `vile-majutsu-status`
desktop-only stub; the log parsed from a template, not from graph text.

- **`jj-log`** (SPC g J, where the desktop had majutsu's log; and `vc-status`, SPC g g, in a jj workspace, which
  said `Edwin has no jj view yet` before) opens `*jj-log: NAME*` in `jj-log-mode` (`jj Log`): a heading `Changes
  in ROOT`, then a line per change, `NODE CHANGE COMMIT BOOKMARKS TAGS (conflict) (empty) DESCRIPTION  AUTHOR
  DATE`, in jj log's order. NODE is the one jj's graph would draw: `@` the working copy's, `×` a conflict, `◆`
  immutable, `○` any other. CHANGE is the change id's first 8 letters, its shortest unique prefix in `git-remote`
  and the rest dim, `??` after a divergent one; COMMIT the commit id's first 8 (`git-hash`); bookmarks and tags
  as jj shows them (`main@origin`, `main??`) in `git-branch`; `(no description set)` for an empty description;
  the root is `◆ zzzzzzzz 00000000 root()`. SPC g G stays git's status of a colocated workspace's repository.
- **Parsed from a template.** The log is `jj log --no-graph --limit 257 -T TEMPLATE`, TEMPLATE Edwin's own: one
  JSON array a line, every field through `json()` (the ids, `change_id.shortest(8).prefix()` and `.rest()`, the
  bookmarks and tags joined, the flags `current_working_copy`, `root`, `empty`, `conflict`, `immutable`,
  `divergent`, the author's name, the date as `%Y-%m-%d` in the author's offset, `description.first_line()`). No
  line of graph text is read, so the user's `templates.log`, `ui.graph.style` and date settings change nothing
  read, and a description holding quotes, brackets, newlines or control characters cannot break a line (a
  control character is shown as `?`). Each line is checked whole: a JSON array of that length, each field of
  its type, the change id `[k-z]{32,64}` and the commit id hex; a line of another shape (a user template alias
  that shadows a keyword, say) refuses the read, `jj log printed what Edwin cannot read (see *vc-process*)`, and
  the buffer keeps what it showed.
- **No word wrap.** A user's `ui.log-word-wrap = true` breaks a template's output at its spaces even when jj
  writes to no terminal, which cut the JSON lines: the runner's fixed jj switches (src/vc.ts JJ_BASE) gain
  `--config ui.log-word-wrap=false`, for every jj child.
- **More.** jj log has no `--skip`, so `+` (`jj-log-more`), or RET on the last line `(more: + or RET here reads
  the next 256)`, reads the log again with a limit 256 larger; at the end it says `No more changes`. `g r`
  (`git-status-refresh`) reads it again with the limit it has (256 at least), keeping point on its change's line
  (a line's id is its commit id; a rewritten change's point falls back to the same line number). SPC g g or SPC
  g J with the log open reads it again in that buffer.
- **The change view.** RET (`git-status-visit`) on a change shows it in `*jj-change: NAME*` (`jj-change-mode`,
  `jj Change`), one per workspace, replaced by the next change shown: `Change:` (the full id, `(divergent)`
  after one), `Commit:`, `Parent:` or `Parents:` (the parent's change id's first 8 and its commit id; RET shows
  it), `Bookmarks:`, `Tags:`, `State:` (working copy, root, immutable, empty, conflict, those that hold),
  `Author:` and `Committer:` (when it differs) with ISO 8601 dates in their offsets, each value at column 11; the
  description indented by four; then the diff, a section per file and hunk, drawn, folded (TAB), stepped (C-j,
  C-k, `g j`, `g k`) and visited (RET on a hunk line: the work tree's file at that line, a path that is absolute
  or holds `..` refused) exactly as git's revision buffer is.
- **Reading a change**, one read after the other: the header by `jj log --no-graph --limit 2 -r REV -T
  TEMPLATE` (exactly one line, else `No such change` or `That change is divergent`), then the diff by `jj diff
  --ignore-working-copy --git -r commit_id(HEX)`, parsed by VcDiff.parse (lossy, shown only; 16 MiB, past it a
  note). Every jj command takes a snapshot of the working copy and writes an operation, so two at once would
  race: the header's read takes the snapshot, the diff's takes none. REV is the change's id, so when that
  snapshot rewrites the working copy's change (a file written since the log was drawn), the view shows the
  rewritten commit, not the one the line was drawn from, which the snapshot hides and `commit_id()` would still
  name.
- **What is given back to jj.** Only ids read from the template and checked, and only inside revset functions
  Edwin writes: `change_id(ID)` for a line's or a parent's change, the first read and `g r` of the view alike (so
  the view follows the change as it is rewritten, the working copy's as files change), or `commit_id(HEX)` when
  the change is divergent (the log line's and each parent's `divergent` flag say so). A divergent working copy's
  view, read by its commit id, can show the commit before a snapshot; `g r` on the log reads it again. A bare id would be a symbol, and jj takes a bookmark or tag of that name first:
  a bookmark named like a change id then stands for nothing here. Nothing typed reaches a revset.
- **One drawing.** vc-git.ts gives its drawing to other version control as `VcView` (`open`, `model`, `refresh`,
  `hunks`, `fileHeading`, `shown`, `faces`): jj's buffers are views of kind `ext` with their own model, drawn,
  read again and shown by their `VcViewKind`, folded, stepped and visited by the git buffers' commands and faces.
  vc-git.ts calls `VcJj.log` for SPC g g in a jj workspace; git's `git-log` and commit commands in a jj buffer
  look up the repository around it as before (a jj buffer's repository is never taken for git's), so they say
  `ROOT is a jj workspace: ...` and run nothing.
- **Choices**, each reversible:
  - No graph: the changes are in jj log's order, a line each, with jj's node glyph but no edges and no `~` for
    elided parts. A graph read from text is what the package rules out, and one drawn from the parents is not
    asked.
  - The changes are those of the user's `revsets.log` (jj's default when unset); no revset is asked for.
  - `+` reads the whole log again with a larger limit (jj has no skip; a read that fails keeps the limit it had); it waits for jj, as SPC g g does, where
    git's log reads its pages in the background: a jj log is short by its default revset.
  - Dates are the author's and committer's own offsets (`%Y-%m-%d` in the log, `%Y-%m-%dT%H:%M:%S%:z` in the
    view), as git's log shows them.
  - A merge's diff is jj's, against its parents merged, where git's revision buffer shows the first parent's.
  - The keys are git's buffers' commands (`git-status-visit`, `git-status-refresh`, the motions), bound in the
    jj modes as in git-revision-mode; `+` is `jj-log-more`. Motion state, SPC leader and q as in git's buffers.
- **Not in it:** jj's operations from the log (new, describe, edit, abandon, squash: git-jj-ops; rebase, split,
  undo: git-jj-rewrite; fetch, push, bookmarks: git-jj-remote), the working copy's changes as a separate section,
  a revset typed at a prompt, the operation log, the evolution log, other workspaces' working copies.
- **Image replay and edwind.** `jj-log`, `jj-log-more`, RET and `g r` check `Ed.proc.refusal()` before anything,
  and every child goes through `Vc.run`, which refuses under the image's replay, in a web frame and in edwind.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (84 passed, test/vc-jj.test.mts's 10 among
  them) with nixpkgs' jujutsu 0.45.1 and git, under a throwaway HOME whose jj config sets its own `templates.log`,
  `ui.graph.style = "ascii"` and `ui.log-word-wrap = true` (the control: plain `jj log` prints the user's
  template on an ASCII graph):
  - A fixture workspace: an immutable first change (bookmark `main`, tag `v1`, a body), two children, one
    described `side "quoted" ]["x"]` with a control character on its second line, their merge with a conflict
    in a.txt, and an empty working copy on it. SPC g g: the whole buffer compared with lines built from what jj
    itself prints of each change; one child, `jj log --no-graph --limit 257 -T` with the JSON template and no
    `-r`, after the runner's switches; the order jj's; the faces of the node, the id's prefix and rest, the
    commit id, the bookmark and tag, `(conflict)`, `@` and the heading.
  - RET on a change: the whole change view (header, description, a modified and an added file with their
    hunks), the header read by `change_id(ID)` and then the diff by `commit_id(HEX)` with `--ignore-working-copy`; faces; TAB folds
    a file, C-j steps to the next file and to its hunk, RET on an added line visits b.txt at line 2.
  - The merge: `Parents:` with both and `State: empty, conflict`; RET on the second parent shows it in the same
    buffer, point at its start, its control character as `?`; RET on its parent shows the first change's
    bookmarks, tags, `State: immutable` and body; then the root.
  - `g r` after a `jj new` made outside: the new change first, point kept on its change's line; SPC g g again
    reads it in the same buffer; the working copy's change view after a file is written: `g r` shows the new
    file and the commit id the snapshot made.
  - RET on the working copy's line after a file is written since the log was drawn: `Commit:` is @'s commit after
    the snapshot (not the one the line was drawn from), `State: working copy`, and the new file in the diff.
  - A 17 MiB file in a change: the view shows its header and `(the diff is not shown: it is larger than 16 MiB)`,
    no file.
  - A bookmark named as a change id, on another change: plain jj takes the bookmark (the control); Edwin's view
    shows the right change, and again after `g r`.
  - 300 commits imported from the colocated git repository (302 changes): 256 and the more line, `+` reads with
    `--limit 513` and shows all in jj's order, `+` again says `No more changes`; RET on the more line too. A `+` whose read fails
    (a line of another shape) keeps the limit: `g r` then reads with `--limit 257`.
  - Refused: SPC g J outside a repository and in a git-only one, nothing run; `git-log` and `git-commit` in the jj
    log buffer refused as a jj workspace, nothing run; SPC g G there gives git's status; `jj-log`,
    `jj-log-more`, RET and `g r` under `Ed.proc.replay`, no child started; `vile-majutsu-status` unbound, SPC g J
    `jj-log`.
  - A user template alias `empty` that shadows the keyword: `jj log printed what Edwin cannot read`, the buffer
    unchanged.
  - vc-git's refusal test now expects jj's log from SPC g g in a jj workspace; vc.test.mts's runner argv has the
    word-wrap switch.
  - The fix of RET on the working copy (read by `change_id()`) and of a failed `+`: `edwin-vc` (84) and
    `edwin-typecheck` passed; the flake check below was run on the commit before it.
  - `nix flake check -L --keep-going`: every check passed but `edwin-bench` (shadow stack over its 10% under
    load) and `edit-crash` (R16.5, random SIGKILLs, `the history lost acked batches`), neither touched here; each
    passed when run again alone (`edwin-bench` 9.0%, `edit-crash` 7). Among those that passed: `nix build .#edwin`
    (cargo and gui tests), `edwin-typecheck`, `edwin-vc` (82), `edwin-display` (20), `edwin-headless` (21),
    `edit-lockdown` (6), `edit-security` (21).

## jj new, describe, edit, abandon and squash (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-jj-ops`, on git-jj-log): jj's everyday operations from
the log, each proved by `edwin-vc`.

- **The keys** are majutsu's Evil ones, which the desktop had, bound in `jj-log-mode` and `jj-change-mode`: `o`
  `jj-new`, `c` `jj-describe`, `e` `jj-edit`, `x` `jj-abandon`, `s` `jj-squash`. In the log each acts on the change
  on the line at point; in the change view, on the change it shows. Elsewhere: `No change at point` (the heading,
  the more line), `Not a jj log or change buffer`.
- **What is given to jj** is the line's revset alone, `change_id(ID)` or, for a divergent change, `commit_id(HEX)`
  (git-jj-log's revOf), checked again against its shape, after `-r`: `jj new -r REV`, `jj edit -r REV`, `jj
  abandon -r REV`, `jj describe -r REV --stdin`, `jj squash -r REV [--message=TEXT]`. Nothing typed reaches a
  revset, and every child goes through `Vc.run` (no pager, no colour, git's diff format, `JJ_EDITOR=false`).
- **o** starts a new change on the change at point (majutsu's `O`, new on the revision at point; its `o` opens a
  transient). **e** makes the change the working copy. Both first offer to save the changed buffers visiting
  files of the workspace (`Save a.txt before jj edit?`, one question, n goes on): the new change takes what the
  files hold, and edit rewrites the work tree under them. The offer is git's commit's, moved from vc-git.ts to
  `Vc.offerSave(r, doing)`, its question naming what it is before (`committing` for git, as before).
- **c** reads the change's whole description (`jj log -r REV -T` a JSON template of the ids, the shortest id,
  `description`, `immutable` and the parents' descriptions) and opens `*jj-describe: NAME*` in vc-message-mode
  with it and the comment lines `JJ: Describing ID in ROOT.` and `JJ: C-c C-c describes, C-c C-k aborts. ...`.
  C-c C-c gives the message, without its `JJ:` lines and cleaned as git stripspace cleans it, to `jj describe
  --stdin`; C-c C-k leaves the change as it was. A description jj refuses is said and kept: the next `c` on that
  change starts from it.
- **x** asks `Abandon ID SUBJECT?` (n: `Nothing abandoned`), offers to save, then runs `jj abandon`; its
  descendants move onto its parent, as jj does it.
- **s** squashes the change into its parent. jj asks for the result's description in an editor only when both
  have one; with `JJ_EDITOR=false` that would fail, so then Edwin opens `*jj-squash: NAME*` with the parent's
  description above the change's and gives what is written as one `--message=TEXT` argument (never two
  arguments, which jj could read as a switch: a message that starts `-R` or `--config` stays a message). With one
  description or none, `jj squash -r REV` runs at once and jj keeps the one there is. "Has one" is jj's own rule,
  a description that is not the empty string: one of only whitespace (`jj describe -m ' '` stores " \n") counts,
  so it opens the buffer too rather than letting jj start its editor.
- **Refused before anything is written**: an immutable change for c, x and s (`ID SUBJECT is immutable: jj does
  not describe it`), from the template's `immutable`; for s, a change whose parent is immutable (`The parent of ID
  SUBJECT is immutable: jj does not squash into it`), from the parents' `immutable()`, and a merge (`... is a
  merge: squash it from a terminal, naming the parent with --into`). jj's own refusals (e on the root, a change that became immutable) are said as
  `jj edit failed (exit 1): The root commit ... is immutable (see *vc-process*)`, its `Error:` line.
- **After each**: the workspace's log, then its change view, read again one after the other (every jj command
  snapshots the working copy, so never two at once); a change view whose change is gone (abandoned, squashed
  away) is killed. Then the first line jj printed is said (`Working copy (@) now at: ...`, `Abandoned 1
  commits: ...`), or `jj OP: done`.
- **Choices**, each reversible:
  - Majutsu's Evil keys, not magit's; `o` is new on the change at point, with no transient (no insert-before or
    -after, no several parents, no message given with it).
  - An empty description cannot be given from the buffer: vc-message-mode refuses an empty message, as for git.
    Clearing one is left to a terminal.
  - The squash buffer starts from both descriptions, the parent's first, with Edwin's own `JJ:` lines in place of
    jj's editor text; squash is into the parent only, never with `--into`, and of the whole change.
  - Immutable changes, and for s an immutable parent, are refused from the template's flags rather than from
    jj's error, so no buffer is opened for a description jj would refuse; `--ignore-immutable` is never given.
    e is left to jj (it reads nothing first).
  - No save is offered before c: it changes no file.
  - The operations wait for jj, as the log does; a describe or squash runs once its message is finished, after
    the command that opened the buffer has ended.
- **Not in it:** several changes at once (a Visual selection), new with several parents or `--insert-before` /
  `--insert-after`, squash `--into` or of some files, restore, split, rebase and undo (git-jj-rewrite), bookmarks,
  fetch and push (git-jj-remote), the operation log.
- **Image replay and edwind.** Each command checks `Ed.proc.refusal()` before anything, and every child goes
  through `Vc.run`, which refuses under the image's replay, in a web frame and in edwind.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (94 passed, test/vc-jj-ops.test.mts's 10 among
  them) with nixpkgs' jujutsu 0.45.1 and git, and `edwin-typecheck`, both passed. The suite's workspace: an
  immutable first change (tag `v1`), two described children and an empty working copy:
  - `o` on the second change: `new -r change_id(B)` after the runner's switches; @'s parent is B, the log read
    again in its buffer with the new @, `Working copy (@) now at:` said, the work tree B's.
  - `e` on the third with a changed buffer visiting b.txt: `Save b.txt before jj edit? (y or n)`, n; `edit -r
    change_id(C)`; @ is C, its c.txt in the work tree, b.txt as it was.
  - `c`: the buffer's whole text (description and the two `JJ:` lines), C-c C-c on a message with trailing
    space, blank lines and a `JJ:` line gives `describe -r change_id(B) --stdin` and jj's description is the
    cleaned one; the log shows it. C-c C-k runs nothing. B tagged while its message is written: `jj describe
    failed (exit 1): Commit ... is immutable`, the description unchanged, the next `c` starts from the refused
    message, and after an abort from the description again.
  - `c` in the change view describes the change it shows; the view read again shows it.
  - The immutable first change: c, x and s refused with `ID first is immutable: jj does not ... it`, only reads
    run, no buffer; `e` on the root: jj's refusal said, the operation log unchanged; `o` on the heading `No change
    at point`; `jj-new` in a file's buffer `Not a jj log or change buffer`.
  - `s` on an undescribed change with a file: `squash -r change_id(D)` at once, D gone, its file in C, C's
    description kept. On a described child of C: the `*jj-squash: ws*` buffer with C's description above the
    child's; a message `-R /elsewhere --config ui.editor=evil` and a body given as one `--message=...` argument,
    jj's description exactly that. On a merge: refused, no squash run.
  - `x`: the question `Abandon ID doomed? (y or n)`, n `Nothing abandoned` and nothing run; y: `abandon -r
    change_id(X)`, X gone, its child on X's parent, `Abandoned 1 commits:` said, the open change view of X
    killed, X's line gone from the log.
  - A divergent change (described two ways from one operation): x on the `other side` line gives `abandon -r
    commit_id(HEX)` of that commit; the change id then names the other one alone.
  - Under `Ed.proc.replay`, jj-new, jj-describe, jj-edit, jj-abandon and jj-squash: `while the image replays`,
    no child started.
  - `nix flake check -L --keep-going` on that commit: every check passed but `edwin-bench` (shadow stack 12.7%
    over its 10% under the flake check's load), not touched here, which passed when run again alone (7.2%).
    Among those that passed: `nix build .#edwin` (cargo and gui tests), `edwin-typecheck`, `edwin-vc` (94),
    `edit-lockdown` (6), `edit-security` (21), `edwin-display` (20), `edwin-headless` (21), `edwin-scheme` (38).
    This entry's last bullet was written after it; docs/ is outside the checks' sources.

## jj rebase, split by file, undo and redo (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-jj-rewrite`, on git-jj-ops): history rewriting and the
operation log's undo from jj's log and change view, proved by `edwin-vc`.

- **The keys** are majutsu's Evil ones: `r` `jj-rebase`, `u` `jj-undo`, `C-r` `jj-redo` in `jj-log-mode` and
  `jj-change-mode`; `S` `jj-split` in `jj-change-mode`, in Motion and Visual state. What is given to jj is only
  revsets Edwin built (`change_id(ID)` or `commit_id(HEX)`, git-jj-log's revOf, from the line at point or the
  view's change) and file names read from jj, as `root-file:` filesets; nothing typed reaches a revset. Every
  child goes through `Vc.run` (no pager, no colour, `JJ_EDITOR=false`).
- **r** is a mark, not a transient. On a change with no source marked in the workspace it reads the change
  (immutable: `ID SUBJECT is immutable: jj does not rebase it`), marks it, draws `[rebase source]` at the end of
  its log line and says `Rebasing ID SUBJECT and its descendants: r on the change to put them on, r on it again to
  stop`. The mark is kept by workspace root, outside the log's model, so `g r` keeps it. r on the marked change
  again: `No rebase`. r on another change asks `Rebase ID SUBJECT and its descendants onto ID SUBJECT?`, offers to
  save the workspace's changed buffers, and runs `jj rebase --source SRC --onto DEST`; the log and the change view
  are read again and jj's first line said (`Rebased 2 commits to destination.`). The mark goes as soon as a
  destination is picked, whatever comes of it (n: `Nothing rebased`; a source gone meanwhile: `... is gone:
  nothing rebased`). An immutable destination is normal and allowed; `--ignore-immutable` is never given. jj's
  own refusals (onto a descendant) are said from its `Error:` line. The source can be marked from the change
  view (r there marks the change it shows) and put on from the log.
- **S** in the change view splits the file at point (its heading or any line of its hunks), or every file the
  lines of a Visual selection touch, off the change the view shows: `jj split -r REV --message=TEXT --
  root-file:"NAME"...`. Before anything: the change must be mutable; then the save offer, before the files are
  checked, since a saved file is snapshotted into @ and changes what the change shown has when it is @; then the
  files are read again from jj's own template (`diff.files()`, each name and the name it came from), and a picked
  file the change no longer changes is refused (`NAME is not changed in ID SUBJECT now: g r, then pick again`),
  since jj itself would make an empty change of a fileset matching nothing; picking every file is refused
  (`Every file of ID SUBJECT is picked: nothing would be left`). A rename takes the name it came from too, so it
  moves whole. Each name is quoted as a jj string (`\` and `"` escaped), and a name with a control character or
  U+FFFD (the diff is read lossily: not UTF-8) is never given back. Then `*jj-split: NAME*` in vc-message-mode
  with the change's description and the lines `JJ: Splitting NAMES off ID in ROOT: the description of the change
  that takes them; the rest keeps ID's.` and `JJ: C-c C-c splits, C-c C-k aborts. ...`; C-c C-c gives it as one
  `--message=` argument (jj would otherwise open its editor, which is false here). jj keeps the change id on the
  part split off, so the open change view, read again by it, shows that part; the rest is its child with the old
  description. A message jj refuses is kept for the next S on that change, as describe's is.
- **u** reads jj's last operation (`jj op log --limit 1` with a JSON template of its id and description; the
  read snapshots the working copy, as jj undo's own start would) and asks `Undo jj's last operation,
  DESCRIPTION?`. When the last operation is itself an undo (`undo: restore to operation ID`), jj undo (0.33 on)
  does not undo it but steps further back: it undoes operation ID, the one that undo restored to
  (cli/src/commands/undo.rs). So u then reads that operation (`jj op show ID --no-op-diff`, its id checked to be
  ID) and asks `Undo jj's operation before that too, DESCRIPTION?`. When the last operation is a redo (`redo:
  restore to operation ID`, jj's whole description of it) jj undo undoes the redo itself, so u reads operation
  ID the same way and asks `Undo jj's redo of DESCRIPTION?`. When the operation undo would undo is a snapshot of
  the working copy (files written since jj last looked), it asks `Undo jj's snapshot of the working copy (the
  files written since jj last looked go back as they were)?` instead, since undoing it takes those files' new
  text out of the work tree. On y the last operation is read again, and when it is another one (a file written
  while it asked) nothing is undone: `jj's operations changed while asking: nothing undone`. Else `jj undo`, the
  views read again, its first line said (`Undid operation: ...`). n: `Nothing undone`.
- **C-r** runs `jj redo` at once; with nothing to redo jj's refusal is said (`jj redo failed (exit 1): Nothing to
  redo`).
- **Choices**, each reversible:
  - One rebase shape: `--source` (the change and its descendants) onto one destination. No `-r` (the change
    alone), `-b`, `--insert-after`/`--insert-before`, several destinations, `--skip-emptied` or
    `--simplify-parents`.
  - The rebase source is a mark with a confirmation, not majutsu's transient of selections.
  - No save is offered before u and C-r: a save writes files jj then snapshots, and the undo would undo that
    snapshot instead of the operation the user meant. Unsaved buffers keep their text while the files under
    them change, as after any rewrite outside Edwin. Rebase and split offer the save, as new and edit do.
  - A snapshot is not refused by u, only named: undoing one is how written files are put back.
  - Split is by whole file, into a parent and a child (jj's default), never `--parallel`, `--onto` or
    interactive; picking every file is refused rather than leaving jj to make an empty change.
- **Not in it:** hunk-level split (the plan's risk: not ported), the operation log as a view, `jj op restore` or
  `op revert` of an older operation, restore, rebase of several changes at once, bookmarks, fetch and push
  (git-jj-remote).
- **Image replay and edwind.** Each command checks `Ed.proc.refusal()` before anything, and every child goes
  through `Vc.run`, which refuses under the image's replay, in a web frame and in edwind.
- **VcView** (src/vc-git.ts) gains `selected(b, kind)`, the rows of a Visual selection (leaving Visual state) or
  of the line at point, and `redraw(b)`, a view drawn again from its model without a read (the source mark).
- **Checked by**, on ex44, with nixpkgs' jujutsu 0.45.1 and git: `nix build .#checks.x86_64-linux.edwin-vc` (102
  passed, test/vc-jj-rewrite.test.mts's 8 among them) and `edwin-typecheck`, both passed. The suite's workspace:
  an immutable first change A (tag `v1`), B and C on it, D on A beside them, an empty working copy on C:
  - `r` on C: the message and `[rebase source]` on C's line alone, still there after `g r`; `r` on D: the question
    `Rebase ID third and its descendants onto ID side? (y or n)`, y; `rebase --source change_id(C) --onto
    change_id(D)` after the runner's switches; C's parent D, @ on C, B childless, the work tree with d.txt and
    c.txt, the mark gone. The whole graph (every commit with its parents, jj's own template) differs from before.
  - `u`: `Undo jj's last operation, rebase commit HEX and descendants? (y or n)`, y; `undo`; the graph equal to
    the one before the rebase, commit for commit, d.txt gone from the work tree, `Undid operation:` said. `C-r`:
    `redo`, the graph equal to the rebased one. `C-r` again: jj's `Nothing to redo` said, the operation log
    unchanged. `u` then: `Undo jj's redo of rebase commit HEX and descendants? (y or n)`, read by `op log` then
    `op show`; n: `Nothing undone`. `u` with a file written while it asks, then y: refused, no undo run, the
    file kept.
  - r twice on B: `No rebase`, the mark gone; r on B, r on D, n: `Nothing rebased`; r on A: refused as
    immutable, no mark; D onto its descendant C: jj's `Cannot rebase ... onto descendant ...` said, the
    operation log unchanged; r in B's change view, the mark then on B's log line.
  - `u` after a file is written outside jj: the snapshot question; n keeps the file; y: `undo`, the file gone,
    `Undid operation: ... snapshot working copy` said.
  - `u` three times in a workspace of its own (`new` empty, b.txt written, `new` again): `Undo jj's last
    operation, new empty commit?`, y, jj's `Undid operation:` line naming `new empty commit`, b.txt kept; then
    the snapshot question (the last operation is that undo; jj undo steps back over it to b.txt's snapshot), n:
    `Nothing undone`, u again, y: `snapshot working copy` undone, b.txt gone; then `Undo jj's operation before
    that too, new empty commit?`, y: undone, @ described `one`. Three `undo` calls; the op reads in order: `op
    log`; `op log`, `op show`; `op log`, `op show`; `op log`; `op log`, `op show`; `op log`.
  - `S` on k.txt in the change view of @ (changing m.txt and adding k.txt) with a changed buffer of m.txt that
    holds the committed text: `Save m.txt before jj split? (y or n)`, y; m.txt saved, so @ changes k.txt alone,
    and the pick is refused as every file, no split run, no child made.
  - `S` on the heading of `q"\x.txt` in the change view of a change of five files (`a b.txt`, `q"\x.txt`,
    `-lead.txt`, keep.txt and the rename c.txt -> moved.txt): `*jj-split: ws*` with the description and the two
    `JJ:` lines; C-c C-c gives `split -r change_id(E) --message=the odd one\n -- root-file:"q\"\\x.txt"`; the
    change keeps its id with that file and the new description, its child the other four with `fifth`.
  - Visual from `-lead.txt`'s heading down to `a b.txt`'s: both, `root-file:"-lead.txt" root-file:"a b.txt"`;
    the rename: `root-file:"moved.txt" root-file:"c.txt"`, and the part split off holds the rename whole;
    keep.txt alone: every file, refused; keep.txt after jj restored it in that change: refused as not changed
    now, no split run; S in the immutable first change: refused; `jj-split` in the log: `S splits from the
    change view: ...`.
  - Under `Ed.proc.replay`, jj-rebase, jj-split, jj-undo and jj-redo: `while the image replays`, no child
    started.
  - `nix flake check -L --keep-going`: run whole on d77bd9f, the package's first commit (the first run failed
    only in `nix build .#edwin`'s tests/gui.rs, `Xvfb did not start`, the known flake, and so in edwin-daemon;
    run again it passed whole, edwin-bench at 6.4% under its 10%). On b453f87 the reviewer ran it: every check
    passed but edwin-bench, 11.0% with the other checks building beside it, 8.1% run alone (a load-sensitive
    timing check; the package touches no interpreter code). On the commit after it (the save before split's
    file check, u after C-r) it was started and not run to completion: edwin-vc (102 passed) and
    edwin-typecheck were built alone and passed; the whole run is the reviewer's to report. docs/ is outside the
    checks' sources.

## Branches, checkout, reset, stash and tags (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `git-history-ops`, on git-log-show): history operations from
the status and log buffers, each state git leaves (local changes in the way, a detached HEAD, a stash conflict)
reported exactly, a hard reset asking first.

- **Keys**, in `git-status-mode` and `git-log-mode`, as evil-collection binds magit's transients and their
  suffixes: `b b` `git-checkout`, `b c` `git-branch-create`, `b n` `git-branch-new`, `b x` `git-branch-delete`,
  `b m` `git-branch-rename`; `O s`, `O m`, `O h` `git-reset-soft`, `-mixed`, `-hard` (evil-collection's keys,
  checked against nixpkgs' evil-collection-magit.el: `O` for magit's reset `X`, `x` for its delete `k`, `z` the
  stash prefix with `evil-collection-magit-use-z-for-folds` off, its default); `z z` `git-stash`, `z i` `git-stash-index`, `z a` `git-stash-apply`, `z p`
  `git-stash-pop`, `z k` `git-stash-drop`; `t t` `git-tag-create`, `t x` `git-tag-delete`. Each is also M-x from
  any buffer of a git repository, found as SPC g g finds it; a jj workspace is refused (`ROOT is a jj workspace: jj
  has its own commands for its changes and bookmarks; SPC g G's status buffer works on its git repository`).
- **What they act on.** The commit on point's line (a log line, the status buffer's Head, Merge and commit lines,
  a revision buffer's Parent), never a stash's line; the stash on a stash line. Elsewhere they ask, the default
  in the prompt: for `b b` and `b c`/`b n` a local branch at point's commit (one other than the current branch
  when there are several), else the commit (its hash shown by 7 digits), else for `b c`/`b n` the current
  branch; for `O` and `t t` the commit at point, else `HEAD`; for the stash commands `stash@{0}`. The prompts
  complete local branches, remote branches and tags (`for-each-ref`, a read), but RET takes what is typed (no
  candidate selected at first: a typed `stash@{1}` or `HEAD~1` is never swapped for a candidate it happens to
  match); an empty input takes the default.
- **`b b`**: a local branch becomes HEAD (`git switch --end-of-options NAME`); anything else, a remote branch, a
  tag or a commit, is checked out detached (`git switch --detach HASH`), as magit-checkout does. Said: git's
  `Switched to branch 'NAME'` or `Already on 'NAME'`, or `HEAD detached at HASH SUBJECT`; then `; local changes
  kept in N files` when the switch carried them, and `; N commit(s) left on no branch, the last HASH SUBJECT (b n
  there names it)` when it left a detached HEAD's commits behind. Local changes git would overwrite stop it:
  `Not checked out: your local changes to a.txt would be overwritten; commit or stash them (z z) first`, HEAD and
  the work tree as they were (the untracked files in the way are said the same way).
- **`b c` and `b n`** ask the start, then the name, and create the branch checked out (`git switch -c NAME
  --end-of-options START`) or not (`git branch --end-of-options NAME START`). A start that is a ref's name is
  given as it is, so a remote branch becomes the new branch's upstream (git's `branch.autoSetupMerge`); any other
  revision as its commit's full hash. `Switched to a new branch NAME at HASH SUBJECT`, `Branch NAME created at HASH
  SUBJECT`. **`b x`** deletes a local branch (`branch -d`); one git calls not fully merged only after `Branch NAME
  is not fully merged: delete it anyway?` (`branch -D`), as magit asks. **`b m`** renames one, the current by
  default (`branch -m`).
- **`O s`, `O m`, `O h`**: `git reset -q --soft|--mixed|--hard HASH --`, the branch HEAD is on moved (`main reset
  to HASH SUBJECT (hard)`). The hard reset first asks `Hard reset main to HASH SUBJECT, discarding every
  uncommitted change to tracked files?`, and names the untracked or ignored files it would overwrite, which git
  overwrites without a word: those at a path the commit tracks, those where it has a directory (a file `d` where
  it tracks `d/f`) and those in a directory standing where it has a file (`x/p` where it tracks `x`, whether or not
  the index tracks `x`; a wholly untracked `x/` is named as `the untracked directory x/`, an empty one not at all).
  All read with `ls-tree`, `ls-files --others --directory --no-empty-directory` and `diff --diff-filter=D`, then
  `ls-files --others` in the directories a target path is in: `…, and overwriting 2 untracked files d/y.txt,
  x.txt?` (three named at most); n says `Nothing reset` and starts no write. Two kinds of directory are named
  whole rather than by their files, so the question may name more than the reset overwrites: a nested repository
  (a worktree or clone under the tree, as `.claude/worktrees/*`), which `ls-files` lists as a directory and never
  looks into, and a directory whose name is not UTF-8 (read lossily as U+FFFD, it cannot be given back to git as a
  pathspec, so it is not read).
- **`z z` and `z i`** ask a message (empty: git's) and run `git stash push [--staged] [--message=MSG] --`; git's
  line is said (`Saved working directory and index state On main: MSG`, `No local changes to save`). **`z a` and
  `z p`** apply (and, `pop`, drop) with `--index`, so the staged changes come back staged; when git says the
  index part does not apply (`conflicts in index. Try without --index.`, exit 128, nothing changed) it is run
  once more without, and said: `; its staged changes are unstaged: they did not apply to the index`. A conflict
  is said with its files, from `diff --name-only --diff-filter=U`: `stash@{1} applied with conflicts in a.txt:
  resolve them and stage them (s); the stash is kept (z k drops it)`, the status buffer then showing them under
  Unmerged paths. Local changes in the way: `stash@{0} not popped: your local changes to a.txt would be
  overwritten; …`. While a conflict is left nothing is stashed, applied or popped, the files named
  (`stash@{0} not popped: a.txt is in conflict; resolve and stage it (s) first`), where git says only `could not
  write index`. Nor, when the stash carries staged changes (its index commit's tree differs from its base's:
  `rev-parse --verify STASH^1^{tree}` against `^2^{tree}`), while anything is staged: git 2.56's `--index` then
  fails for any staged file, one the stash does not touch too, and unstages them all (`Index was not unstashed.`,
  its file list indented by two spaces), so Edwin refuses first with the files named (`stash@{0} not popped:
  a.txt is staged, and git would unstage it; commit, unstage (u) or stash (z z) it first`); should git still say
  so (a file staged in between), the message names its files and says that git unstaged the staged changes. A
  stash without staged changes applies with `--index` over a staged file, which stays staged (the common case:
  unstaged work stashed, something staged, the work popped back), so it is not refused. Applying without
  `--index` instead would keep the staged files staged but leave the stash's own staged changes unstaged. **`z
  k`** asks `Drop stash@{0} SUBJECT?` first; git drops by name alone, so after y the name is resolved again and a
  stash pushed or dropped while the question was open refuses the drop with the message below.
  A stash line carries the stash's commit as well
  as its name: when `stash@{N}` names another commit by the time the key comes (a stash pushed or dropped since
  the buffer was drawn), `The stashes changed since stash@{N} was shown: g r reads them again`.
- **`t t`** asks a name, then the commit: `git tag --no-sign --end-of-options NAME HASH`, a lightweight tag even
  where `tag.gpgSign` asks for signed ones (a signed tag is annotated, its message needing an editor, and would
  run the signature program). **`t x`** asks `Delete tag NAME?` (a tag has no reflog to bring it back), then `tag
  -d`.
- **Nothing typed becomes a switch.** A revision is resolved to its commit's full hash by `rev-parse --verify
  --quiet --end-of-options REV^{commit}` before any write (`Not a commit: --merge`); a new branch's or tag's
  name must be one `check-ref-format` (`--branch` for a branch) takes, not start with `-`, and expand to itself
  (`@{-1}` is refused); a stash is one of `log --walk-reflogs refs/stash`'s `stash@{N}`; a ref name read from the
  repository that is not UTF-8, holds a control character or starts with `-` is not offered. Names go after
  `--end-of-options`. The runner refuses the switches that would undo its hardening, as for every command.
- **The repository's configuration.** for-each-ref, symbolic-ref, check-ref-format, rev-parse, log and diff are
  the runner's reads (nothing the repository names runs). switch, branch, reset, stash and tag are writes: they
  keep the repository's filter drivers and the like, as the owner expects of a write, and run with the hooks off
  (`core.hooksPath=/dev/null`: no post-checkout hook), which owner decision 12 keeps for commit, push and the
  sequencer only. After each operation, whether it worked or not, the repository's status buffers are read again
  and its log buffers read again from HEAD, in the background.
- **Choices**, each reversible:
  - `b b` on a remote branch detaches HEAD (magit-checkout's way) instead of git switch's guess of a local
    tracking branch; `b c` from the remote branch makes one.
  - No post-checkout hook on checkout (decision 12's list), where magit runs git's hooks.
  - `b x` asks only for a branch that is not fully merged (magit's way); the hard reset, `z k` and `t x` always.
  - Lightweight tags only.
  - Stash apply and pop try `--index` first (magit's way) and fall back once, saying so.
- **Not in it:** magit's transients and their switches; `b s` (spin-off), `b X` (reset a branch), `b l`; `O k`,
  `O i`, `O w`, `O f` (keep, index, worktree, file); stashing untracked files, `z w`, `z x`, `z b`, `z l`, `z v`;
  annotated or signed tags (they need the message buffer), `t r`, `t p`; acting on several branches or tags at
  once; jj's bookmarks (git-jj-ops, git-jj-remote).
- **Image replay and edwind.** Each command checks `Ed.proc.refusal()` before anything (no child starts under the
  image's replay), and every child goes through `Vc.run`, which refuses under the replay, in a web frame and in
  edwind.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (115 passed, test/vc-history.test.mts's 13 among them;
  the other suites unchanged, the stash line now carrying its stash) and `edwin-typecheck`, with real git and
  jujutsu, over one fixture repository (main, other, then feature, topic, tags and stashes):
  - `b b` to `other` with a.txt changed: the refusal above whole, HEAD `main`, a.txt as it was, one write
    (`switch --end-of-options other`), the status read again; with c.txt changed (the same on both): `Switched
    to branch 'other'; local changes kept in 1 file`, the Head line `other`, the hooks off on switch; back.
  - `b b` on the log line of a commit no branch is at: the prompt offers its hash, `HEAD detached at HASH first`,
    `switch --detach FULLHASH`, the log read again from the new HEAD; a commit made there, the Head line its hash,
    `b b main` names it as left behind.
  - `b c` from a log line: `feature` at that commit, checked out, the log showing `HEAD -> feature`; `b n` from
    `main` as typed: `branch --end-of-options topic main`, HEAD still `feature`; refused before any write: names
    `--force`, `@{-1}` and `a..b`, the start `--output=/tmp/x`; an existing name: git's `a branch named 'topic'
    already exists`.
  - `b x`: `topic` (merged) deleted at once, `other` (unmerged) asked: n keeps it, y deletes it with `-D`;
    `b m` renames `main` to `trunk` (the Head line too) and back.
  - `O s` to a typed `HEAD~1` (the index keeps the change), `O m` to HEAD (the index reset, the work tree kept),
    `O h` from a Recent commits line: the question names the branch, hash and subject, n writes nothing; y to a
    typed full hash leaves a clean tree there; `O h --merge`: `Not a commit`, no write.
  - `O h` to a commit that tracks x.txt and d/y.txt, both untracked in the work tree: the question ends `and
    overwriting 2 untracked files d/y.txt, x.txt?`, n writes nothing and keeps them, y overwrites them as asked.
  - `O h` where a file and a directory change places: an untracked file `d` where the target tracks `d/f` (named,
    whether the index tracks `d/f` or not), an untracked `x/p` where the target tracks `x` (`the untracked
    directory x/`; emptied, not named), and a directory `x/` with `x/p` and `x/q` where the index and the target
    track `x` (named `x/p, x/q`); n keeps each, y on the tracked ones loses what was named.
  - `O h` where the target tracks `sub/file` and `sub/` is now a repository of its own holding an untracked
    `sub/file`: `the untracked directory sub/`; where it tracks a file in a directory named by the byte 0xFF, that
    directory wholly untracked: `the untracked directory �/`; n keeps both.
  - `z z` with a staged and an unstaged change (`push --message=both --`), `No local changes to save`, `z a` on
    the unfolded stash line (both back, a.txt staged again), `z i` (the staged change alone), a stash line whose
    commit no longer matches refused, `z p stash@{1}` after a conflicting commit: `--index` refused by git, run
    again without, the conflict message, the stash kept, `UU a.txt` and `Unmerged paths (1)` shown; then `z p`
    and `z z` refused while the conflict is left, no write run.
  - `z p` with a.txt in the way: refused with the file named, the stash and a.txt as they were; then a.txt staged:
    refused before any write, still `M  a.txt` (the stash, `index`, carries a staged change); a stash of an
    unstaged c.txt alone popped over a staged a.txt: `stash@{0} popped` by one `pop --index`, `M  a.txt` and
    ` M c.txt` after; a stash of a staged c.txt popped with a.txt staged just before git runs: git's refusal said
    with a.txt named and its unstaging, the stash kept; `z k` n, a stash pushed from a shell while the question
    is open (y refused, all three kept), and y;
    a clean push and pop: `stash@{0} popped`.
  - `t t` on a Recent commits line under `tag.gpgSign=true` and a `gpg.program` marker script: a lightweight tag,
    no marker; `-d` refused as a name; `t x` n and y.
  - A jj workspace refused with no child started; the fifteen commands under `Ed.proc.replay` refused, no child
    started.
  - `nix flake check` on the final code (2026-11-17, after the review fixes): all checks passed, exit 0;
    `edwin-vc` 115 of 115.

## Fetch, pull and push (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-remote`, on git-history-ops): remote operations with
their progress in `*vc-process*`, credentials from the user's agent and never prompted in a way that blocks, a
force push that asks and uses `--force-with-lease`.

- **Keys**, in `git-status-mode` and `git-log-mode`, as evil-collection binds magit's transients (f fetch, F pull,
  and p for magit's push P) and their suffixes: `f u` `git-fetch`, `f a` `git-fetch-all`, `F u` `git-pull`, `p u`
  `git-push`, `p f` `git-push-force` (magit's `-f` switch, `--force-with-lease`, as a key of its own). Each is also
  M-x from any buffer of a git repository; a jj workspace is refused (`ROOT is a jj workspace: jj fetches and
  pushes with its own commands: f f, f a, p p, p c and p d in jj's log (SPC g J); SPC g G's status buffer works
  on its git repository`; the keys named since git-jj-remote).
- **In the background.** Each asks what it needs in the command, says `Fetching origin… (see *vc-process*)` and
  ends; git runs meanwhile (up to 30 minutes), so the frame takes keys. When it ends, the repository's status
  buffers are read again and its log buffers read again from HEAD, then what it did is said. One at a time in a
  repository: a second is refused while one runs (`Fetching origin still runs in ROOT: see *vc-process*`), and
  from the moment the first starts, before it has read the upstream (`A remote command still runs in ROOT: see
  *vc-process*`); a question of the first quit with C-g frees the repository again.
- **Progress in `*vc-process*`.** fetch, pull and push run with `--progress` (git has no terminal), and the
  runner's new `progress` option logs their error output as it comes, each line once it ends; a run of updates
  git writes over each other with a carriage return shows as its latest line, replaced in place while nothing else
  is logged after it, so the log holds `Writing objects: 100% (3/3), 250 bytes | …, done.` and no `\r`.
- **`f u`** fetches from the current branch's upstream's remote, or from a remote asked for (origin, else the
  first, by default) when there is none or HEAD is detached: `fetch --progress --porcelain --end-of-options
  REMOTE`. `Fetched origin: 1 ref updated` (the porcelain lines counted), `Fetched origin: nothing new`. **`f a`**:
  `fetch --progress --porcelain --all`, `Fetched all remotes: …`.
- **`F u`** pulls the current branch's upstream into it (`pull --progress`), merging or rebasing as the user's git
  configuration says (pull.rebase, pull.ff). A branch with no upstream is first given one, asked among the remote
  branches (`origin/NAME` by default): `branch --set-upstream-to=refs/remotes/R/B --end-of-options NAME`. Said:
  `Pulled origin/main into main: now at HASH SUBJECT (fast-forward)` (or a merge's subject), `main is up to date
  with origin/main`; diverged branches with nothing configured: `Not pulled: main and origin/main have diverged,
  and your git configuration does not say how to reconcile them (pull.rebase, pull.ff)`; a conflict: `Pulled
  origin/main with conflicts in a.txt: resolve them and stage them (s), then m m commits the merge, m a aborts it`
  (or `…, then r r goes on, r s skips the commit, r a aborts` for a rebase), the status showing them. Refused
  while a conflict is left, and on a detached HEAD. No editor runs: git's merge takes its own message when it has
  no terminal.
- **`p u`** pushes the current branch to its upstream: `push --progress --porcelain --end-of-options REMOTE
  refs/heads/B:refs/heads/UPSTREAM`, an explicit refspec, so a repository's `remote.R.push` or push.default is
  not what decides. With no upstream it asks the remote (`Set upstream of main and push to remote (origin): `) and
  pushes `--set-upstream` to a branch of the same name. Said from the porcelain line: `Pushed main to origin/main
  (abc1234..def5678)`, `…, a new branch there; origin/main is now its upstream`, `origin/main is already at main:
  nothing to push`; rejected: `Not pushed: origin/main has commits main does not: pull them (F u) first, or force
  push (p f)`; the pre-push hook refusing: `Not pushed: the pre-push hook refused it (see *vc-process*)`. Refused: a detached HEAD, an
  upstream that is a local branch.
- **`p f`** needs an upstream, fetched: the lease is the commit its remote-tracking branch is at when asked, and
  the question names what the push discards: `Force push main to origin/main, discarding 1 commit of origin/main
  not in main (the last HASH SUBJECT)?` (`Force push main to origin/main?` when it discards none). n: `Nothing
  pushed`. y: `--force-with-lease=refs/heads/UPSTREAM:OID`, an explicit lease, so a fetch made in between cannot
  widen it; a remote that has moved since: `Not force-pushed: origin/main is no longer where it was when asked
  (someone pushed): f u fetches it, …`; else `Force-pushed main to origin/main (OLD...NEW (forced update))`.
- **Credentials and the transport's programs (owner decision 12), in the runner.** fetch, pull, push, ls-remote
  and remote (GIT_TRANSPORT) get `-c protocol.ext.allow=never` (an `ext::` URL is a command line, and a
  repository's `protocol.allow=always` would allow it) and, read by one `config --show-scope --get-regexp`: the
  repository's credential helpers dropped (`credential.helper=` empties the list, then the user's own, by URL
  too, are named again in order); its core.sshCommand set back to the user's (`ssh` when the user names none); its
  core.askPass set back to the user's (none when the user names none). These settings go in the child's
  environment (GIT_CONFIG_COUNT, GIT_CONFIG_KEY_N, GIT_CONFIG_VALUE_N, command scope as `-c` is), set only when
  the repository names its own: not on the command line, which `*vc-process*` logs and anyone on the host can
  read in /proc, so a helper's string is in neither; and a user's key `-c` could not name (a
  `credential.URL.helper` whose URL holds `=`) is named as it is. Refused, as no later setting undoes them (git
  takes the first one configured): a repository's `remote.R.uploadpack` or `receivepack` (run here, by the
  shell, for a remote that is a path), its core.gitProxy, its core.alternateRefsCommand (run by the shell, when
  the repository has alternates, to list their refs for a fetch's or push's negotiation: git documents no value
  that turns it off), a `remote.R.vcs` that is not a plain name (`ROOT's own configuration names a program as
  origin's uploadpack: not run here (see *vc-process*)`), a remote whose name starts with `-` (`… names a remote
  whose name starts with `-`, which git would take as a switch: …`) and a remote group (`remotes.G`) holding such
  a name (`… names a name starting with `-` in the remote group G, …`): `fetch --all` starts a fetch per remote,
  and a fetch or a push of a group (or of a remote a group of the same name shadows: git 2.56 expands `origin`
  to the group `remotes.origin`, for push too) one per name, each with no `--end-of-options` before the name, so
  that a name `--upload-pack=CMD` or `--receive-pack=CMD` runs CMD. Both are refused for every command
  of GIT_TRANSPORT, whichever remote it is for. A repository's group of plain names is left alone (one of the
  same name as a remote still redirects `f u` and `p u` to its members, as the repository's own `url` could, and
  one that names itself makes git 2.56's push start itself again until its argument list overflows, about 1800
  levels down: it ends with an error, nothing of the repository's run).
  fetch, pull and push also get
  `--no-recurse-submodules`: a submodule's fetch or push would run under the submodule's own configuration. No
  prompt can block: the child has no terminal (its own session), GIT_TERMINAL_PROMPT=0, and git's own askpass is
  the user's; a failure for want of credentials says where they come from: `…: could not read Username for
  'http://…': terminal prompts disabled; git asks no credentials here: they come from your credential helper or
  ssh agent (see *vc-process*)`. Hooks: push keeps them (decision 12); fetch and pull run none
  (`core.hooksPath=/dev/null`, as for every command but commit, push and the sequencer). A GIT_CONFIG_COUNT
  Edwin itself was started with is replaced, for a transport command in a repository that names its own helper,
  sshCommand or askPass.
- **Nothing read becomes a switch.** Remote names come from `config --get-regexp '^remote\..+\.url$'` (a read),
  those holding a control character, not UTF-8 or starting with `-` left out, and go after `--end-of-options`; the
  upstream's branch (branch.B.merge) must be a `refs/heads/` name with no `:` or other character a ref may not
  hold, else the branch counts as having none. The names git itself passes on to the fetches and pushes it
  starts (`f a`'s `--all`, a remote group) come from the repository's configuration, where one starting with `-`
  is refused (above). `fetch --all` reads remotes from the configuration alone: a `.git/remotes/NAME` or
  `.git/branches/NAME` file named `--upload-pack=CMD` is not fetched by it (checked with git 2.56).
- **Choices**, each reversible:
  - The upstream alone (magit's `u` suffixes) and every remote (`f a`); no push-remote (`p p`, `f p`, `F p`) and
    no elsewhere (`f e`, `F e`, `p e`).
  - pull merges or rebases as the user's git configuration says; Edwin adds no `--ff-only` or `--rebase`.
  - pull runs no hooks: decision 12 names commit, push and the sequencer.
  - A push's signature (push.gpgSign) is a write's, kept as the repository has it, as commit's is; push runs the
    repository's hooks anyway.
  - The repository's sshCommand is set back to the user's core.sshCommand, else `ssh`: a user who chooses ssh by
    the GIT_SSH variable alone gets `ssh` in a repository that names its own sshCommand (GIT_SSH_COMMAND still
    beats both).
  - A repository naming its own uploadpack, receivepack, gitProxy, alternateRefsCommand, a vcs helper path, or a
    remote or group name starting with `-` is refused rather than worked around.
- **Not in it:** magit's transients and their switches (`--prune`, `--tags`, `--rebase` and the rest), pushing
  tags (`p t`, `p T`), a refspec typed (`p r`), pushing another branch (`p o`), `f o`, `f r`, `f m`; continuing or
  aborting a pull's merge or rebase (git-sequencer); jj's git fetch and push (git-jj-remote).
- **Image replay and edwind.** Each command checks `Ed.proc.refusal()` before anything (no child starts under the
  image's replay), and every child goes through `Vc.run`, which refuses under the replay, in a web frame and in
  edwind.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-vc` (125 passed, test/vc-remote.test.mts's 10
  among them; the other suites unchanged) and `edwin-typecheck`, with real git and jujutsu, against local bare
  remotes and a loopback HTTP server, nothing reaching the network:
  - `p u` with no upstream: the prompt, the push with `--set-upstream`, the remote and branch.main.merge after;
    the argv whole, the hooks on, `protocol.ext.allow=never`; `*vc-process*` holding `Writing objects: 100%
    (3/3), … done.`, no `\r` and none of the updates before it; the status read again (`Merge:     origin/main
    first`).
  - `p u` to a bare remote whose pre-receive hook writes `the hook waits` and then waits for a file: while git
    still runs, `*vc-process*` holds `Writing objects: 100% (3/3), … done.` and `remote: the hook waits`, the
    remote's main not yet set; the file made, the push ends (`Pushed main to origin/main, a new branch there; …`).
  - `p u` of a new commit with a pre-push hook that exits 1: the hook run (given `origin`), `Not pushed: the pre-push
    hook refused it (see *vc-process*)`, the remote unchanged; with one that exits 0: run again, `Pushed main to
    origin/main (OLD..NEW)`; `F u` of another clone's commit (fast-forward,
    the hooks off, the argv whole), again (`up to date`).
  - `f u` (`1 ref updated`, the status's `Unpulled from origin/main (1)`), again (`nothing new`); `f a` with a
    second remote, `--all`.
  - A push the remote is ahead of: the rejection, the remote kept; `p f` n (no push run); y with the lease the
    tracking branch named and the remote moved past it: refused as stale, the other commit kept; after `f u`, the
    question naming the commit discarded, y: `Force-pushed …`, the argv whole with
    `--force-with-lease=refs/heads/main:OID`, the remote at main.
  - `F u` diverged: git's refusal said; under pull.rebase=false a merge commit, made with no editor; a conflict on
    a.txt said with its file, `Unmerged paths (1)`; `F u` again refused with no pull run.
  - A repository whose own configuration has `protocol.allow=always`, `protocol.ext.allow=always` and an `ext::`
    remote running a marker script: plain git runs it (the control); `f a` fails with git's `transport 'ext' not
    allowed`, no marker. Then each of remote.origin.uploadpack, receivepack (plain git runs both: the controls),
    core.gitProxy, core.alternateRefsCommand with .git/objects/info/alternates naming the bare remote's objects
    (plain git with the hooks off, `protocol.ext.allow=never`, `--no-recurse-submodules` and `--porcelain`,
    as Vc fetches, runs it: the control) and a remote.origin.vcs path: `f u`, `f a`, `F u` and `p u` each
    refused with the message above, no fetch, pull or push run, no marker. Then, written into .git/config, a
    remote named `--upload-pack=MARKER;:` (plain git with `f a`'s switches and `--all` runs the marker: the
    control), and a group `remotes.origin = "--upload-pack=MARKER;: --receive-pack=MARKER;:"` (plain git with
    `f u`'s switches and `--end-of-options origin` runs the first, with `p u`'s the second: the controls): `f u`,
    `f a`, `F u` and `p u` each refused, no fetch, pull or push run, no marker.
  - core.sshCommand of the repository and of the user, both marker scripts, against an `ssh://` remote: plain git
    runs the repository's (the control); `f u` runs the user's alone.
  - A loopback HTTP server answering 401 with `WWW-Authenticate: Basic`, the repository's credential.helper, a
    credential.URL.helper and core.askPass marker scripts (plain git runs all three: the control) and the user's
    global helper and a global `credential.https://example.invalid/a=b.helper` markers: `f u` ends at once with the
    message above, the server asked, the user's helper alone run, the child's environment naming
    `credential.helper` empty, the user's two helpers and `core.askPass` empty, in that order, no helper on its
    command line or in `*vc-process*`; then `f u` in a repository naming no helper fetches, nothing set in its
    environment. The core.sshCommand case checks the environment the same way.
  - Refused: `p u` and `F u` on a detached HEAD, `p f` with no upstream, `p u` with a local upstream, a second
    `git-fetch` started before the first has read its upstream (`A remote command still runs …`) and one while
    the first runs, `f u` asking again after its question was quit with C-g, `git-fetch` in a jj workspace with no child started, the five commands under
    `Ed.proc.replay` with no child started.

## jj git fetch and push, and bookmarks (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-jj-remote`, on git-jj-rewrite and git-remote): remote
operations and bookmark handling from jj's log and change view, tested against a bare remote, proved by `edwin-vc`.

- **Keys**, in `jj-log-mode` and `jj-change-mode`, with the prefixes Edwin's git buffers use (f fetch, p push, b
  branch) and majutsu's suffixes where it has them: `f f` `jj-git-fetch`, `f a` `jj-git-fetch-all`, `p p`
  `jj-git-push`, `p c` `jj-git-push-change`, `p d` `jj-git-push-deleted`; `b c` `jj-bookmark-create`, `b s`
  `jj-bookmark-set`, `b r` `jj-bookmark-rename`, `b d` `jj-bookmark-delete`, `b f` `jj-bookmark-forget`, `b t`
  `jj-bookmark-track`, `b u` `jj-bookmark-untrack`. majutsu's own `G` prefix for its git transient is not taken: in
  Evil's Motion state G goes to the last line, and majutsu's Evil keys never bind it either. The fetch commands also
  work from M-x in any buffer of a jj workspace.
- **Fetch and push in the background**, as git-remote's do: the command says `Fetching… (see *vc-process*)` and
  ends, jj runs (up to 30 minutes) with its error output logged as it comes, then the log and change view are read
  again and what jj reported is said. One at a time in a workspace: a second is refused while one runs (`Pushing
  main to origin still runs in ROOT: see *vc-process*`), and from the moment the first starts reading.
- **`f f`** runs `jj git fetch`, from the remotes jj's configuration names (git.fetch; else origin, or the one
  remote); **`f a`** `jj git fetch --all-remotes`. Said: `Fetched: bookmark: main@origin [updated] tracked` (jj's
  lines, `; ` between them), `Fetched: nothing new`.
- **`p p`** pushes the local bookmarks on the change at point, each as `--bookmark=exact:"NAME"`, so a new one is
  created and tracked on the remote (jj's `--revision` would refuse a new one, saying so with exit 0). None there:
  `No bookmark on ID SUBJECT: b c makes one, p c pushes it under a new one`. **`p c`** is `jj git push --change
  REV`, the bookmark named by jj (`push-` and the change id, or the user's templates.git_push_bookmark). **`p d`**
  is `jj git push --deleted`. The remote is jj's (git.push; else origin, or the one remote).
- **Every push is read first with `--dry-run`.** Nothing to push: `Nothing pushed: WARNING` (jj's warnings, as
  `Refusing to create new remote bookmark ...`) or `Nothing pushed: nothing changed`, and no push runs. When what
  it would do moves a bookmark sideways or backwards on the remote, or deletes one, it asks with jj's lines: `Push
  to origin, bookmark: feat [move sideways from A to B]?`; n: `Nothing pushed`. That is p f's question for git: a
  sideways move is a forced push. jj's own lease holds either way (the remote must be where the last fetch saw
  it). Then: `Pushed to origin: bookmark: feat [add to HEX]`. jj's refusals (no description, a conflict, a private
  commit) are said from its `Error:` line; no `--allow-*` switch is ever given.
- **Bookmarks** act on the change at point (in the log, its line; in the change view, the change shown), its
  revset Edwin's own (git-jj-log's revOf). `b c` asks a name (`Create bookmark at ID SUBJECT: `), `bookmark create
  -r REV -- "NAME"`. `b s` asks a name among the local bookmarks not already there (a new name creates one),
  `bookmark set -r REV -- "NAME"`; when jj refuses a backwards or sideways move it asks `Move bookmark NAME
  backwards or sideways to ID SUBJECT?` and on y runs it again with `--allow-backwards` (n: `Nothing moved`). `b r`
  asks the bookmark (the one at point by default) and the new name, `bookmark rename -- "OLD" "NEW"`. `b d` and `b
  f` ask the bookmark, then `Delete bookmark NAME (p d then deletes it on its remotes)?` or `Forget bookmark NAME
  (jj stops knowing it here; its remotes keep it)?`, `bookmark delete -- exact:"NAME"` (or forget; n: `Nothing
  deleted`, `Nothing forgotten`). `b t` and `b u` ask among the remote bookmarks not tracked, or tracked (the one at
  point by default), `bookmark track -- "NAME"@"REMOTE"` (or untrack). jj's first line is said (`Created 1
  bookmarks pointing to ...`).
- **Nothing typed becomes a switch, a glob or a revset.** Every name goes to jj as a jj string literal, `\` and `"`
  escaped, after `--`; where jj takes a pattern (glob by default) it is `exact:"NAME"`; a remote bookmark is the
  symbol `"NAME"@"REMOTE"`. A name with a control character or U+FFFD is never given to jj. The bookmarks offered
  are read by `jj bookmark list --all-remotes` with a JSON template, the `git` pseudo-remote left out.
- **The transport's programs (owner decision 12), in the runner.** jj 0.45 fetches and pushes by starting git, and
  that git reads the configuration of the git repository jj keeps its commits in: plain jj runs a repository's
  `remote.origin.receivepack` and `uploadpack`, its core.sshCommand and an `ext::` remote it allows (the tests'
  controls). jj takes no `-c` for it, so `Vc.start` gives `jj git fetch` and `jj git push` their settings in jj's
  environment, which jj passes on to that git (GIT_CONFIG_COUNT, KEY_N, VALUE_N, command scope): always
  `protocol.ext.allow=never`, `fetch.recurseSubmodules=false`, `push.recurseSubmodules=no`, and for a fetch
  `core.hooksPath=/dev/null` (fetch runs git's reference-transaction hook); then git-remote's transportOverrides,
  read with `git --git-dir=DIR config` from that repository: its credential helpers dropped for the user's, its
  sshCommand and askPass set back to the user's, and its uploadpack, receivepack, gitProxy, alternateRefsCommand,
  a vcs helper path, a remote or group name starting with `-` refused before jj starts (`ROOT's own configuration
  names a program as origin's receivepack: not run here (see *vc-process*)`). DIR is read from the file system, no
  process run: the store's `git_target` (`../../../.git` when colocated, `git` inside the store when not), the
  store found through `.jj/repo` as jjAdopts finds it (a secondary workspace's `.jj/repo` names it), resolved on
  disk as jj resolves it (onDisk: each `..` taken from its directory's true name, every symlink followed, since the
  native host's names drop `..` as text, so a `.jj` that is a link would otherwise lead to another store), and the
  `git_target` path given to `--git-dir=` as it is, so that git resolves its `..` on disk, as jj's git does. A workspace
  whose store names no git repository is refused. jj reads `git_target` and `.jj/repo` byte for byte, with no
  trimming (`printf 'git ' > store/git_target` sends plain jj's push through a directory `git ` beside `git`), so
  Edwin trims neither: one that is empty, has a control character, or a blank at either end is refused, never
  stripped (jjPathIn), and jjAdopts, which finds the store the same way, refuses it too. A failure for want of credentials says where they come from:
  `jj git fetch failed (exit 1): Git process failed: ...; jj asks no credentials here: they come from your
  credential helper or ssh agent (see *vc-process*)`. transportOverrides now gives its settings as a list
  (configEnv makes the environment), shared by both.
- **Choices**, each reversible:
  - A push runs the repository's hooks as jj's git runs them: not pre-push (jj 0.45 does not run it: a pre-push
    hook in a colocated .git/hooks did not run under plain `jj git push`), but the reference-transaction hook, which
    the git updating the remote-tracking refs runs (checked the same way). Edwin adds none and turns none off for a
    push (decision 12 keeps hooks for push). Since repository code runs on a push anyway, a push's signature
    (push.gpgSign, gpg.program) is left as the repository has it, as git-remote leaves it.
  - Every jj fetch and push replaces a GIT_CONFIG_COUNT Edwin was started with, for that child: the settings above
    are always set.
  - The remote is the one jj's configuration picks; no remote is asked for (`--remote`), and no several at once.
  - A push that only adds or moves forward is not asked; one that moves sideways or backwards, or deletes, is.
  - `b c` and `b s` are both kept, as majutsu has them: create refuses an existing name, set creates or moves.
- **Not in it:** pushing tags, `--all`, `--tracked`, `--named`, push options and the `--allow-*` switches; fetching
  a branch or a tag by pattern, or `--tracked`; `bookmark move --from`, `advance` and `list` as a buffer;
  `--overwrite-existing` on rename, `--include-remotes` on forget; `jj git remote`, clone, init, import and export;
  majutsu's transients.
- **Image replay and edwind.** Each command checks `Ed.proc.refusal()` before anything, and every child goes
  through `Vc.run`, which refuses under the replay, in a web frame and in edwind.
- **Checked by**, on ex44, with nixpkgs' jujutsu 0.45.1 and git: `nix build .#checks.x86_64-linux.edwin-vc` (136
  passed, test/vc-jj-remote.test.mts's 11 among them; the other suites unchanged) and `edwin-typecheck`, both passed, against
  local bare remotes in throwaway workspaces under a throwaway HOME, nothing reaching the network:
  - `f f` after another clone pushed to main: `jj git fetch`, `Fetched: bookmark: main@origin [updated] tracked`,
    main and main@origin at the pushed commit, the log read again; the environment exactly the four settings
    above; the configuration read with `--git-dir=WS/.jj/repo/store/../../../.git`. Again: `Fetched: nothing new`; `f a`:
    `--all-remotes`, `Fetched from every remote: nothing new`.
  - `b c` `feat` on @ (`local work`): the prompt, `bookmark create -r change_id(W) -- "feat"`; `-lead`: `--
    "-lead"`, a bookmark named `-lead` made; `main`: jj's `Bookmark already exists: main` said; `b f` on `-lead`:
    the question, `forget -- exact:"-lead"`. `p p`: the dry run, then `git push --bookmark=exact:"feat"`, `Pushed
    to origin: bookmark: feat [add to HEX]`, the remote's feat at the commit, feat@origin tracked, the push's
    environment without core.hooksPath. `p p` again: `Nothing pushed: nothing changed`, the dry run alone.
  - `b s` `feat` on a sibling: the backwards-or-sideways question, n: `Nothing moved`, feat kept; y:
    `--allow-backwards`, feat on the sibling. `p p`: `Push to origin, bookmark: feat [move sideways from A to B]?`,
    n: `Nothing pushed`, the dry run alone, the remote kept; y: pushed, the remote at B. `b s` `feat` on main's
    change (an ancestor): asked, y; `p p` there: `Push to origin, bookmark: feat [move backward from B to M]?`, y:
    `--bookmark=exact:"feat" --bookmark=exact:"main"`, `Pushed to origin: bookmark: feat [move backward ...]`, the
    remote at M.
  - `p p` with no bookmark at point: refused, no jj git run. `p c`: `--change change_id(W)` dry, then pushed,
    `push-ID` on the remote.
  - `b r` on `push-ID` to `q"x`: `rename -- "push-ID" "q\"x"`, the bookmark of that name there. `b d`: the
    question, n: nothing run; y: `delete -- exact:"push-ID"`, the remote still having it; `p d`: `Push to origin,
    bookmark: push-ID [delete from HEX]?`, y: `--deleted`, the remote branch gone. A branch another clone pushed:
    `f f` says `topic@origin [new] untracked`; `b t` `topic@origin`: `track -- "topic"@"origin"`, topic local and
    tracked; `b u`: untracked; a name not among them: the prompt stays, C-g, nothing run.
  - In the colocated workspace's .git/config, each with plain jj running it first (the control): a receivepack
    marker script: `p d` refused with no jj git push run, `f f` refused too, no marker; an uploadpack: `f a`
    refused, no marker; core.sshCommand of the repository and of the user (global), against an `ssh://` remote:
    `f a` fails with the credentials message, the user's script run, the repository's not, the last setting in the
    environment `core.sshCommand=USER'S`; `protocol.allow=always`, `protocol.ext.allow=always` and an `ext::`
    remote that touches a marker: `f a` fails, `transport 'ext' not allowed` in `*vc-process*`, no marker; a
    reference-transaction hook: `f f` fetches main's new commit, the hook not run.
  - A workspace made with `jj git init --no-colocate`, a receivepack in its store's git/config (plain jj runs it):
    `p p` refused, the configuration read with `--git-dir=WS/.jj/repo/store/git`, no jj git push, no marker, the
    bookmark not on the remote. A secondary workspace of it (`jj workspace add`, its `.jj/repo` a file naming the
    first's): `p p` refused the same way, the first workspace's store read.
  - A `.jj/repo` that is a symlink (`../a/b/c/repo`), so that the store's `../../../.git` is `a/b/.git` on disk
    while the text would say the workspace's own `.git` (a clean repository): a receivepack in `a/b/.git` (plain
    jj runs it): `p p` refused, no marker. The path is given to `git --git-dir=` as it is, `..` and all, for git
    to resolve on disk as jj's git does.
  - A workspace whose `.jj` is a symlink to a secondary workspace's `.jj` (real/w2, its `.jj/repo` the text
    `../../w/.jj/repo`), beside top/w, a copy of real/w whose store names a clean bare repository: plain jj in
    top/w2 runs the receivepack of real/w/.git (the control); `p p` refused, the configuration read from real/w/.git
    alone, no marker. The test's host names files as the native host does (`..` dropped as text, the true name the
    real path), so the suite covers the native host's names.
  - A store whose `git_target` is `git ` (with the space), beside a clean `store/git`, `store/git ` a copy naming a
    receivepack: plain jj pushes through `store/git ` and runs it (the control); `p p` refused (`names no git
    repository it keeps its commits in that Edwin reads as jj does`), no git config read, no jj git push, no
    marker; the same for `git\n`, a blank before an absolute path, a tab and a control character, each beside a
    planted copy. A secondary workspace whose `.jj/repo` has a blank appended, `repo ` beside the clean repo a copy
    naming a receivepack: plain jj runs it (the control); `SPC g J` refused before any jj (`.jj/repo names no jj
    repository Edwin reads as jj does`), the same with a newline appended or a blank before. With the trimming
    reads put back, the first case fails: the push goes through.
  - `p p` to a bare remote whose pre-receive hook waits for a file: while jj runs, `f f` refused (`Pushing main to
    origin still runs in ROOT: see *vc-process*`), no child started; the file made, `Pushed to origin: bookmark:
    main [add to HEX]`. Under `Ed.proc.replay`, the twelve commands: `while the image replays`, no child started.

## Merge, cherry-pick, revert and rebase (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-sequencer`, on git-remote): start, continue, skip and
abort for sequenced operations, with their state shown in the status buffer.

- **Keys**, in `git-status-mode` and `git-log-mode`, as evil-collection binds magit's transients (m merge, A
  cherry-pick, _ revert, r rebase): `m m` `git-merge`, `m a` `git-merge-abort`; `A A` `git-cherry-pick`, `A s`
  `git-cherry-pick-skip`, `A a` `git-cherry-pick-abort`; `_ _` `git-revert`, `_ s` `git-revert-skip`, `_ a`
  `git-revert-abort`; `r e` `git-rebase`, `r u` `git-rebase-upstream`, `r r` `git-rebase-continue`, `r s`
  `git-rebase-skip`, `r a` `git-rebase-abort`. `A A` and `_ _` are bound in Visual state too. Each is also M-x
  from any buffer of a git repository; a jj workspace is refused with git-history-ops' message.
- **Start.** `m m` asks `Merge into main: ` among the branches and tags (the current branch left out; the one at
  point by default) and runs `merge --no-edit --end-of-options NAME` (a ref's name as it is, so git's message
  names it; anything else as its commit's hash). `A A` and `_ _` take the commits selected in Visual state
  (cherry-picked oldest first, reverted newest first; in the status buffer only the lines of its commit lists,
  not the Head, Merge, operation or todo lines), else ask `Cherry-pick commit or range A..B (HASH): ` (the
  commit at point by default): a range `A..B` has both ends resolved and its commits counted (`main..main holds
  no commit` when none), and goes to git as `OID..OID`; then `cherry-pick|revert --no-edit --end-of-options …`.
  `r e` asks `Rebase topic onto: ` and runs `rebase --end-of-options ONTO`; `r u` rebases onto the current
  branch's upstream as last fetched (refused on a detached HEAD, with no upstream, or one not yet fetched).
  Said: `Merged other into main: now at HASH SUBJECT` (with ` (fast-forward)` when git says so), `main already
  has HASH SUBJECT: nothing merged`, `Cherry-picked 2 commits (main..other): main at HASH SUBJECT`, `Reverted
  HASH SUBJECT: …`, `Rebased topic onto main: now at …`, `topic is up to date with main: nothing rebased`.
  Refused while a conflict is left (`No merge started: …`, as git-history-ops' commands are).
- **Stopped.** When git stops, what it stopped on is said: `The merge of HASH SUBJECT stopped with conflicts in
  a.txt: resolve them and stage them (s), then m m commits the merge, m a aborts it`; `Cherry-picking stopped at
  HASH SUBJECT with conflicts in a.txt: …, then A A goes on, A s skips the commit, A a aborts`; `Rebasing stopped
  at HASH SUBJECT (1 of 2) with conflicts in a.txt: …, then r r goes on, r s skips the commit, r a aborts`; a pick
  whose changes HEAD already has: `…: its changes are in HEAD already, so it would commit nothing: KEYS`; any
  other stop with git's reason. F u's conflict message now names m m and m a (or r r, r s and r a).
- **Going on** (`m m`, `A A`, `_ _` while their own operation is in progress, and `r r`): refused while a file is
  still in conflict (`a.txt is still in conflict: resolve it and stage it (s) first`); offers to save the
  repository's changed buffers; asks when a staged file still holds a conflict marker (`diff --cached --check`:
  `a.txt still holds a conflict marker: go on with the rebase, committing it as staged?`, n changes nothing:
  `Nothing done: the rebase is where it was`); then `KIND --continue`. Said: `Merge done: main at HASH SUBJECT`,
  or where git stopped next.
- **Skip and abort ask first**, naming what they discard: `Skip HASH SUBJECT, leaving it out of the rebase (its
  changes here and your resolution of them discarded)?`; `Abort the merge of HASH SUBJECT, putting the index and
  the work tree back as HEAD has them (your resolutions discarded)?`; `Abort the rebase, putting topic back at
  HASH SUBJECT (the commits rebased so far and your resolutions discarded)?`; `Abort the cherry-pick|revert,
  putting HEAD back where it was before it (the commits it made and your resolutions discarded)?`. n: `Nothing
  done: …`. Said after: `Rebase aborted: topic at HASH SUBJECT`. A step for an operation not in progress is
  refused: `No rebase in progress`, `No cherry-pick in progress: a rebase is (r r goes on, r s skips the commit, r
  a aborts)`.
- **The state in the status buffer.** Under the head lines, a line for the operation in progress: `Merging HASH
  SUBJECT`, `Cherry-picking HASH SUBJECT`, `Reverting HASH SUBJECT` (or `…, stopped between two commits`),
  `Rebasing topic onto HASH SUBJECT, stopped at HASH SUBJECT (1 of 2)` (`a detached HEAD`; `…, stopped after N of
  M` with no commit stopped at), `Applying patches with git am (N of M)`; RET on it shows the commit. Then the
  steps left, a section `To cherry-pick (1)`, `To revert (N)` or `To rebase (N)` with lines `pick HASH SUBJECT`
  (RET shows the commit). Read on every refresh (`readSeq`) from where git keeps it, whichever backend and
  worktree: `rev-parse --git-path` for rebase-merge, rebase-apply, sequencer and MERGE_HEAD (a linked worktree's
  own), the files there read through the host. CHERRY_PICK_HEAD, REVERT_HEAD and REBASE_HEAD are read by
  their exact names, as git status reads them, never by git's rules for a name typed (refs/NAME, refs/tags/NAME,
  refs/heads/NAME, ...), under which a branch or a tag named CHERRY_PICK_HEAD would be taken for a pick in
  progress: in a files repository each is the file `rev-parse --git-path` names; in a reftable one
  (`rev-parse --show-ref-format` says `reftable`) each is a root ref, listed by `for-each-ref
  --include-root-refs` with the three names. A merge's MERGE_HEAD is read as the file it is. The sequencer's todo has the current commit as its first line, left out.
- **In the background**, as the remote commands: each asks what it needs in the command, says `Rebasing topic
  onto main… (see *vc-process*)` and ends; git runs meanwhile, with no bound on its output and up to 10 minutes
  (as commit: a bound would kill git partway through a rebase), then the status and log buffers are read again
  and what git did is said. One at a time in a repository, sharing the remote commands' lock: a second is refused
  (`A merge, cherry-pick, revert or rebase still runs in ROOT: see *vc-process*`, or the running one's own
  message); a question quit with C-g frees the repository again.
- **Choices**, each reversible:
  - Going on commits with the message git prepared: Vc's new `keepMessage` option sets GIT_EDITOR to `:` (git's
    no-op editor, for which it starts no program) for merge, cherry-pick, revert and rebase alone, and git cleans
    the message as an edited one, so no `# Conflicts:` lines are left in it. With GIT_EDITOR=false (decision 12's
    default) `rebase --continue` after a conflict fails (`problem with the editor 'false'`), checked with git
    2.56; GIT_SEQUENCE_EDITOR stays false. No message is edited in Edwin: c c commits a merge with one written.
    (Since the interactive rebase, below, a rebase's GIT_EDITOR and GIT_SEQUENCE_EDITOR are the frame's, which
    hands back a message after a pick or an edit as `:` did.)
  - The start key of an operation in progress goes on with it (`m m`, `A A`, `_ _`), as magit's transients
    offer; `r e` and `r u` are refused during a rebase (`r r` goes on).
  - Skip and abort ask first; going on asks only over a staged conflict marker.
  - Hooks run (merge, cherry-pick, revert and rebase are the sequencer of decision 12).
  - The pseudorefs are read as files in a files repository, which any git does, so a status refresh adds no
    version floor there. Only a reftable repository runs `for-each-ref --include-root-refs` (git 2.46 or later;
    with an older git the status buffer says git for-each-ref failed, never a wrong state). A git older than
    2.45 (which has no reftable) does not know `--show-ref-format`; rev-parse prints a switch it does not know
    back (checked with an unknown one on git 2.56), and that is read as a files repository.
  - git am in progress is shown, and every command here refuses with `finish it in a terminal: git am
    --continue, --skip or --abort`.
- **Not in it:** the interactive rebase and its todo (git-rebase-todo, since done: `r i`, below); magit's switches (`--ff-only`,
  `--no-ff`, `-x`, `--signoff`, `--autostash`, the strategies); `m e` (merge, editing its message), `m s`
  (squash), `m p` (preview), `A d`/`A n` (cherry-pick without committing), `r i`, `r f`, `r w`, `r m`; git am
  (`w`); a merge's or pick's message edited before going on; `V` (magit's revert key) is not bound.
- **Image replay and edwind.** Each command checks `Ed.proc.refusal()` before anything (no child starts under the
  image's replay), and every child goes through `Vc.run`/`Vc.start`, which refuse under the replay, in a web frame
  and in edwind.
- **Also changed:** the status buffer of vc-git.test.mts's fixture, which holds a merge conflict, now shows
  `Merging HASH side`, and its read-only check counts `rev-parse` among the reads (as does
  vc-stage.test.mts's `n` check).
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-vc` (147 passed, 0 failed,
  test/vc-sequencer.test.mts's 11 among them) and `nix build .#checks.x86_64-linux.edwin-typecheck` (passed);
  edwin-headless (21 passed) and edit-frame (24 passed), which load scm/evil.scm. With real git 2.55 and
  jujutsu in throwaway repositories under a throwaway HOME. At every step below the status
  header is compared whole (the lines above its first blank one: `Head:` with the branch, or the hash when a
  rebase has detached HEAD, an upstream's `Merge:` line, and the operation's line), against git's own reading:
  - `m m` of a branch with a conflict: the argv whole, hooks on, the header `Merging HASH d on other`, `Unmerged
    paths (1)`; `m m` refused with no write run; staged with `s` (still merging); `m m` commits: `merge
    --continue` with GIT_EDITOR `:`, the message `Merge branch 'other'` with no Conflicts lines, two parents, the
    header with no operation line; a status read meanwhile with GIT_EDITOR false.
  - `m a`: n leaves MERGE_HEAD; y: `merge --abort`, HEAD, the work tree and a clean status back; `m m` of an
    ancestor: `nothing merged`, the revision given as its hash.
  - `A A` of a range `main..other` stopping at its first commit: the header and `To cherry-pick (1)` / `pick HASH
    d on other` before and after staging; `A A` goes on (`cherry-pick --continue`, GIT_EDITOR `:`), both commits
    made, no Conflicts lines. `A s` after asking (`cherry-pick --skip`), the rest picked. A single pick: no todo
    section; `A a` after asking, HEAD back.
  - `_ _` through a conflict and `_ _` again (`Revert "second"`, its message whole); `_ a`; in the log, two
    commits selected with `V j` and reverted newest first.
  - `r e` of two commits, each conflicting: `(1 of 2)` with `To rebase (1)`, then `(2 of 2)` with no todo; while
    stopped, `A A`, `A s`, `m m`, `r u` and `r r` (a conflict left) refused with no write; a resolution staged with
    its markers: asked, n runs nothing; then `r r`: `Rebase done`, the branch on main, its two commits, no
    Conflicts lines.
  - `r u` onto a local upstream (`refs/heads/main`), `r s` after asking, `r a` after asking: the branch back at its
    commit, a clean status.
  - A linked worktree: its merge shown in its own status buffer (its own MERGE_HEAD), none in the main work
    tree's, `m a` there.
  - Refused before any write: `--upload-pack=touch x` as `m m`'s revision, `--x..main` as `A A`'s range; `r r`,
    `r s`, `A s`, `_ a`, `m a` with nothing in progress; `git-fetch` while `git-rebase-upstream` readies; `r e`
    asking again after its question was quit with C-g; `git-merge` in a jj workspace with no child started; the
    thirteen commands under `Ed.proc.replay` with no child started.
  - Nothing in progress, with a branch CHERRY_PICK_HEAD, a tag REVERT_HEAD and a branch REBASE_HEAD: the header
    has no operation line; `m m`, `A A`, `_ _` and `r e` ask for their revision (none refused, no `--continue`);
    `A s`, `_ a` and `r s` say nothing is in progress; no write run. A real pick beside the branch of its name
    is still shown. A rebase stopped by a `break` (no REBASE_HEAD) shows the same header with a branch
    REBASE_HEAD added, and `r s` asks to skip `the commit it stopped at`, naming none. In a reftable repository:
    the branch and tag are no pick; a real pick is shown, read with `for-each-ref --include-root-refs`.
  - In the status buffer, a Visual selection from the Head line over the Merge line to an unpulled commit: `A A`
    picks that commit alone.

## Conflict markers (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-conflict`, on git-sequencer): a minor mode on files with
conflict markers: jump, keep ours, theirs or both; each resolution exact for git's two-way, diff3 and zdiff3
markers and jj's; nested and malformed markers left untouched with a message.

- **`vc-conflict-mode`** (src/vc.ts, lighter ` Conflict`) turns on in a visited file whose text holds a
  conflict (find-file-hook `vc--conflict-check`), and again when a buffer already open is visited again with one
  (`H.visited`, chained after stack.ts's): a file auto-revert reloaded after a merge wrote its markers is caught
  at the next visit, by find-file or by visit-location (the status buffer's RET). Once a resolution leaves no
  conflict it says `No conflict left` and stays on, so `u` brings the markers back with their keys; Emacs's
  smerge-auto-leave turns smerge-mode off there and puts its re-enabling on the undo list, which Edwin's undo
  (snapshots of the text) has no place for. `M-x vc-conflict-mode` turns it off.
- **Keys**, smerge's: `C-c ^ n` `vc-conflict-next`, `C-c ^ p` `vc-conflict-previous`, `C-c ^ u`
  `vc-conflict-keep-ours`, `C-c ^ l` `vc-conflict-keep-theirs`, `C-c ^ a` `vc-conflict-keep-both` (scm/emacs.scm,
  in `vc-conflict-mode-map`; the same five in Normal and Insert state, scm/evil.scm), and in Normal state `] n`
  and `[ n` for next and previous, through lang-evil-minor-maps' per-minor-mode keys.
- **Going to a conflict** puts point on its opening marker's line start: the first one after point, the last one
  before it; `No later conflict` and `No earlier conflict` past the ends. A malformed one is gone to too, and said
  why (below).
- **Keeping** works on the conflict around point (from its opening marker's line to the end of its closing
  marker's line): ours, theirs, or ours then theirs, the base never kept. It is one `Ed.replaceText`, so one change
  for `u`, refused in a read-only buffer; point is left at the start of the kept text. Off a conflict: `No
  conflict at point`.
- **Parsing** (`Vc.conflicts(text)`, a list of `VcConflict`: start, end, style `git`, `jj` or null, ours, theirs,
  why). A marker is a line that starts with a run of 7 or more of one of `< | = > % + \ -`, then a space, a CR or
  the line's end. A conflict runs from a `<` marker to the first `>` marker of exactly its length after it, and
  its other markers are those of that length, so git's conflict-marker-size, and jj's markers made longer than any
  run in the text, are read, and a run of another length is text. A `<` marker that no `>` marker of its length
  follows is text and the reading goes on at the next line: a file jj gave 11-character markers because its text
  holds a `<<<<<<< ` line has that line read as text and jj's conflict after it read. Outside a conflict,
  `=======`, `>>>>>>>` and `|||||||` lines (a setext heading, quoted mail) are text. A git conflict cut short
  (no closing marker) is therefore text too, not refused: the mode does not find it.
  - git's: `<` [`|` base] `=` `>`; ours is between the opening marker and the first separator, theirs between
    `=======` and the closing marker, each byte for byte (CRLF lines kept). zdiff3 is read as diff3. git never
    lengthens its markers, so a side that holds a line of them cannot be told from a marker: a `<` marker inside
    is refused (below); a git conflict that another `>` marker of its length follows before the next `<` marker
    of its length is refused too, since the file reads the same whether that later marker closes it (theirs
    holding a `>>>>>>> ` line) or is text after it (quoted mail after a conflict), and resolving on either reading
    would be a guess that leaves a marker behind or drops a line. The one left: a two-way conflict whose ours
    holds a `||||||| ` line reads exactly as diff3's, and is read as it, that line and the rest of ours taken for
    the base; its sides are then wrong, and nothing in git's format can detect it.
  - jj's (its default style, `diff`, as jj 0.45 writes it): a conflict is jj's when the line after its opening
    marker is `%%%%%%%` or `+++++++` and its markers' labels are jj's, `conflict N of M` and `conflict N of M
    ends`; with any other labels it is git's, so a git conflict whose ours starts with a `+++++++ ` or `%%%%%%% `
    line is read as git's. Side #1 is ours and side #2 theirs, by order: a `+++++++` section is a side
    as it is; a `%%%%%%%` section, with the `\\\\\\\        to:` line after it, is a side as its ` ` and `+` lines
    without their first character. A section whose (to:) label ends `(no terminating newline)` gives its side
    without its last newline.
  - Malformed, found but never resolved, `This conflict WHY: resolve it by hand`: `holds another conflict` (a `<`
    marker of the same length before its closing marker: nested conflicts, or a git conflict whose ours holds a
    `<<<<<<< ` line, which git's markers cannot tell apart), `ends ambiguously, another closing marker of its
    length following it` (git's, above: theirs holding a `>>>>>>> ` line, or a quoted one after the conflict; the
    conflict found runs to the first closing marker), `has its markers out of order, or one missing`
    (git: no `=======`, two, or `|||||||` after it), `has a diff line that starts with neither a space, - nor +`,
    `has N sides, not two`, `is in jj's snapshot style, which is not read here` (`-------`), `has a marker out of
    place` (a `|`, `=` or stray `\` marker in jj's).
- **Choices** where the package left one open, each reversible:
  - jj's marker style: jj's default, `diff` (owner decision 12); jj's `snapshot` and `git` styles are not set
    anywhere here. jj's `git` style writes git's markers, which are read as git's.
  - For jj, ours is side #1 and theirs side #2, as `jj resolve --tool :ours` and `:theirs` name them.
  - Keep both is ours then theirs, the base left out (Emacs's `C-c ^ a`, smerge-keep-all, keeps the base too).
    With diff3 markers the lines both sides added are in each side, so both has them twice, where git merge-file's
    --union has them once; with two-way and zdiff3 markers it is --union's text. A side with no final newline
    (jj's, at the end of a file) gets one before the other side.
  - git ends each side with a newline before the next marker, so a file whose sides had no final newline ends
    with one after a resolution: the markers do not say that it had none.
  - Command names are Edwin's (`vc-conflict-…`), the C-c ^ keys smerge's; `] n` and `[ n` are Edwin's own.
- **Not in it:** no faces on the markers and sides (a minor mode cannot colour inside another mode's lexer), no
  keep-base, no keep for a conflict of three or more sides, no ediff, no `smerge-refine`; the mode does not turn on
  when auto-revert reloads an open buffer, only at its next visit. Nothing runs a process: the mode reads and edits
  the buffer's text alone, in frames and in edwind alike.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-vc` (157 passed, 0 failed,
  test/vc-conflict.test.mts's 10 among them), `edwin-typecheck` (passed), `edwin-scheme` (38 passed),
  `edwin-headless` (21 passed) and `edit-frame` (24 passed), which load scm/evil.scm, and `nix build
  .#edwin` (unit 22, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 35). `nix flake check path:$PWD`: all checks
  passed on its first run, `edwin-lockdown` (6), `edwin-security` (21) and `edwin-display` (20) among them. With git 2.55 and jujutsu 0.45.1
  under a throwaway HOME, in test/vc-conflict.test.mts:
  - git merge-file's two-way, diff3 and zdiff3 markers (two conflicts each), a deletion against a change, sides
    with no final newline, CRLF lines, and `--marker-size=9` over 7-character `=======`, `>>>>>>>` and `|||||||`
    lines: each conflict resolved by its key with point on its last line, the text compared with merge-file's
    `--ours`, `--theirs` and `--union` output (both with diff3 markers compared with its own text, as above);
    and two-way markers whose ours starts with `+++++++ ` and `%%%%%%% ` lines, and with an 8-character
    `<<<<<<<< ` line before the conflict; the mode on at the visit, still on after the last resolution.
  - A real `git merge` with merge.conflictStyle=diff3: C-c ^ u gives merge-file --ours of the index's stages.
  - A jj workspace whose `jj new one two` conflicts (jj's style checked as `diff`): f with a snapshot side #1
    and a diff side #2, then a diff side #1, both with no terminating newline; g with runs of six marker
    characters, so its markers are ten long. C-c ^ u and C-c ^ l give what `jj resolve --tool :ours` and
    `:theirs` write (each undone with `jj undo`); C-c ^ a gives side #1 then side #2.
  - A jj workspace whose file holds a `<<<<<<< sample` line and a `=======` line in the context of its
    conflict, so jj's markers are 11 long: the 7-character line is text, `] n` goes to jj's conflict, and C-c ^ u
    and C-c ^ l give `jj resolve --tool :ours` and `:theirs`'s text, C-c ^ a side #1 then side #2.
  - The eleven malformed and nested texts above (two of them `holds another conflict`: a nested conflict, and a
    `<<<<<<< ` line inside a conflict closed once; two `ends ambiguously`: a `>>>>>>> ` line inside theirs, and
    one after the conflict): each key changes nothing, leaves the buffer unmodified and says why; `] n` goes to
    one and says why. A good conflict after a malformed one is resolved, the mode left on.
  - git merge-file's two-way markers over a theirs that holds a `>>>>>>> q` line (the output checked byte for
    byte): one conflict, refused as `ends ambiguously`, running to that line; each key with point inside it changes
    nothing and says so. Two conflicts with a `>>>>>>> quoted` line after the second: the first is read, the
    second refused. A `>>>>>>>> ` line of another length after a conflict leaves it read.
  - Lines of markers outside a conflict, an opening marker with no closing marker of its length among them: the
    visit leaves the mode off; `No conflict at point`. `Vc.conflicts` reads the git conflict after an
    8-character `<<<<<<<< ` line with no closing marker of its own, and after an unclosed `<<<<<<< ` line before a
    conflict of 9-character markers; a git conflict whose ours starts with `+++++++ x` is git's.
  - `] n`, `[ n`, `C-c ^ n`, `C-c ^ p` over two conflicts and past both ends; `u` brings the markers back; C-c ^ l
    in Insert state; after the last conflict is resolved (`No conflict left`) the mode is still on, `u` brings
    that conflict back and `] n` and C-c ^ l work on it; a buffer given markers while open turns the mode on at its next visit, by find-file and by
    visit-location; a read-only buffer is not changed.
  - In a markdown file with a conflict, the mode on: `] ]` (markdown-mode's) goes to the next heading, `C-c C-t`
    cycles a task, `] b` and `[ b` go to another buffer.

## The interactive rebase (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-rebase-todo`, on git-conflict): git-rebase-todo buffers
with keys to reorder commits and change their actions, the frame serving as GIT_SEQUENCE_EDITOR; proved by an
interactive rebase that reorders and squashes end to end, and by phase 3's exit gate, one scripted test that
stages a hunk, commits, rebases interactively, resolves a conflict, then runs jj describe and squash.

- **`r i` `git-rebase-interactive`**, in `git-status-mode` and `git-log-mode` with the other rebase keys (and
  M-x in any buffer of a git repository; a jj workspace refused as the others are): asks `Rebase interactively
  from commit`, the commit at point by default, and rebases it and those after it up to HEAD (`rebase -i
  --end-of-options PARENT`, or `rebase -i --root` for a root commit) in the background, as `r e` does: `Rebasing
  main interactively from HASH SUBJECT… (see *vc-process*)`, then `Rebased main interactively: now at HASH
  SUBJECT`, `Nothing rebased: main at HASH SUBJECT` when HEAD did not move, or the git-sequencer's `Rebasing
  stopped at …` with its conflict and its next keys. Refused before any write: a commit not in HEAD's history
  (`HASH SUBJECT is not in main's history: r i rebases a commit of it and those after it`), a revision that is no
  commit (`--exec=touch x` among them), an operation in progress, no commit yet, a second remote or sequencer
  command (the todo open counts as the rebase running), a jj workspace, the image's replay.
- **The todo** is git's own file in a buffer `*git-rebase-todo: NAME*` in `git-rebase-todo-mode` (scm/emacs.scm,
  derived from text-mode, lighter `Rebase`), its text exactly as git wrote it (git 2.55 and 2.56 write `pick HASH #
  SUBJECT`), point on the first step, and is plain text: anything can be typed in Insert state. Its keys, as
  evil-collection binds magit's git-rebase-mode, in Normal state (scm/evil.scm): `p`, `r`, `e`, `s`, `f` and `d`
  (`git-rebase-todo-pick`, `-reword`, `-edit`, `-squash`, `-fixup`, `-drop`) set the action of the commit line
  at point, as one change for `u`, point then to the next line; a `fixup -C` or `-c` flag goes with its old
  action; off a pick, reword, edit, squash, fixup or drop line, `Not a commit's line: only pick, reword, edit,
  squash, fixup and drop lines change`. `M-k` and `M-j` (`git-rebase-todo-move-up`, `-move-down`; `M-p` and `M-n`
  in Emacs's keys, scm/emacs.scm) swap the step at point with the step before or after it, comment and blank
  lines between them staying where they are, the column kept, one change; `Not a step of the todo`, `The first
  step already`, `The last step already`. `Z Z` or `C-c C-c` (`git-rebase-todo-finish`) writes the buffer's text
  back to git's file and lets git go on; `Z Q` or `C-c C-k` (`git-rebase-todo-abort`), or killing the buffer
  (kill-buffer-hook `git--rebase-todo-killed`), aborts: git ends with nothing changed and leaves no rebase behind,
  said `Rebase aborted (C-c C-k): nothing changed`. An empty todo is git's `nothing to do`, said as a git failure
  is: `process-error: Not rebased: nothing to do (see *vc-process*)`. In any other buffer the todo commands say `No rebase waits
  for this todo`.
- **A message git asks for** during the rebase: for a reword, a squash or a fixup step (the last line of
  rebase-merge/done), `COMMIT_EDITMSG` in vc-message-mode (`*git-rebase-message: NAME*`), git's text and comments
  as it wrote them, C-c C-c giving it back as written (git cleans it, with its own comment character), C-c C-k
  aborting it: git then stops at that
  commit with its old message, said `Rebasing stopped at HASH SUBJECT (N of M): its message was aborted (C-c
  C-k), so it keeps the one it had: r r goes on, r s skips the commit, r a aborts`. After any other step (`r r`
  after a conflict on a pick or an edit) git's prepared message is handed back as it is, as the git-sequencer's
  `:` editor did, so no `# Conflicts:` lines are left. The todo and message buffers still open when git ends go
  with it.
- **The hand-back** (src/vc.ts, `VcRunOptions.edit`, for git rebase alone; any other use is refused): git runs
  with GIT_SEQUENCE_EDITOR and GIT_EDITOR both a shell function that prints NUL `edwin-edit` NUL ID NUL FILE NUL
  on its standard output, git's, ID its own shell's process id (`$$`), and reads lines on descriptor 3 until one
  starts with its ID: `ID done` ends it with 0, so git takes the file as it is now; `ID abort`, or the end of its
  input (Edwin gone), with 1. The descriptor is one pipe for every child of git, so the id keeps an answer meant
  for one frame from being read by the editor that runs next: Edwin's answer names the frame's id, an editor skips
  the lines that are not its own, and an answer nobody waits for (to a frame an exec line printed and walked away
  from) stays in the pipe harmlessly. An exec line cannot know the id of an editor that has not started yet. A
  frame whose id is no number is left unanswered. git is started by `sh -c 'exec 3<&0 </dev/null
  && exec "$@"'`: the pipe Edwin writes is git's descriptor 3, which git's children (its editors, hooks and exec
  lines) inherit, and git's standard input is /dev/null, as every other git child's input is closed at once, so
  an exec line's command that reads its input (`exec cat`) gets its end at once and can take no answer.
  `*vc-process*` shows git's argv without the `sh` before it. Edwin reads the frames out of git's output (the
  rest goes to `*vc-process*` as before, a frame split across reads put together) and answers them one at a
  time; a frame's start with no two NULs after it within 4096 characters is no frame, and goes on as output (an
  exec line printing it is held back no longer than that). Only the todo and COMMIT_EDITMSG of the repository's
  own git directory (`rev-parse --git-path`, so a linked worktree's own), compared by their true names, are taken;
  a frame naming any other file is left unanswered, so no other file is opened or written. The todo is taken
  once, and only in `r i`'s `rebase -i`, the one rebase git asks it of: a second frame naming it, or one in `r e`,
  `r u`, `r r` or `r s`, is left unanswered too, so no second todo buffer opens and the todo git works from is
  not written over. A frame naming COMMIT_EDITMSG that no editor printed (an exec line's) cannot be told from a
  real one: it is answered as the step git is at asks (handed back unedited after an exec line, which writes
  nothing), to its own id, which no editor reads. A hook's output goes to git's error output, where no frame is
  read; an exec line's reaches git's output. The run's 10-minute bound counts only while no file is being edited (an exec line's
  command counts toward it, as any of git's own work does), and git is never
  killed while one is: a git killed while its todo waits leaves rebase-merge behind with the todo unedited.
- **Choices** where the package left one open, each reversible:
  - Every rebase Edwin runs but its abort (`r e`, `r u`, `r i`, `r r`, `r s`) has the frame as both editors,
    since rebase-merge/interactive is written by a plain `git rebase` too and cannot tell `r r` of an
    interactive rebase from another; a message after a step that is not a reword, squash or fixup is handed back
    unedited, which is the `:` editor's behaviour. Merge, cherry-pick and revert keep `:`. Every other git child
    keeps GIT_EDITOR and GIT_SEQUENCE_EDITOR false (decision 12).
  - The message buffer's text is handed back uncleaned (`Vc.message`'s `raw`), and git cleans it with its own
    comment character (core.commentChar or core.commentString, `auto` included) and the repository's
    commit.cleanup, as it would after any editor: with core.commentChar `;` a `#123 …` line stays in the message
    and a `;` line goes. C-c C-c still refuses a message with nothing but blank and `#` lines; one with only
    another character's comment lines is git's to refuse (`Aborting commit due to empty commit message`, the
    rebase stopping there for `r r`). Unlike `c c`, which cleans with `#` and commits `--cleanup=verbatim`.
  - A todo or message buffer of another rebase under the same name (a repository of the same base name) is left
    alone: the new one is named `…<2>` (generate-new-buffer-name).
  - The frame going away (edwind or the window closed) while git waits ends git's editor with 1: the todo is
    aborted cleanly; a message stops the rebase there, which `r a` aborts. A git killed while the todo waits
    leaves its rebase-merge behind, which `r a` aborts too.
  - The todo is written back as its text is, with no cleaning: git reads its comments and blank lines itself.
  - Command names are Edwin's (`git-rebase-todo-…`, `git-rebase-interactive`), the keys evil-collection's and
    magit's.
- **Not in it:** keys for exec (`x`), break, label, reset, merge and update-ref lines, which are typed as text;
  `u` stays evil's undo, not magit's `git-rebase-undo`; no commit shown from a todo line (magit's RET and SPC);
  no faces on the todo; `git rebase --edit-todo`; magit's `r f` (autosquash), `r w`, `r m`, `r k` and the
  rebase switches (`--autostash`, `--autosquash`, `--rebase-merges`, `--keep-base`); the todo's `# Commands:`
  help is git's, as git wrote it. No editor for any other git command.
- **Image replay and edwind.** `r i` checks `Ed.proc.refusal()` before anything, as the git-sequencer's commands
  do, and git runs through `Vc.start`, which refuses under the replay, in a web frame and in edwind.
- **Also changed:** test/vc-sequencer.test.mts's `r r` check: GIT_EDITOR is now the frame's editor, the same as
  GIT_SEQUENCE_EDITOR, where it was `:`; the git-sequencer's section below says so.
- **Checked by**, on ex44 (the build host), after the reviews' fixes (git's own comment character, a second
  todo of the same name, git's input /dev/null and the answers on descriptor 3, the bounded frame; then the
  frame's id, so that an answer to a stray frame is never read by the next editor, and the todo taken once):
  `nix build .#checks.x86_64-linux.edwin-vc` (168 passed, 0 failed, test/vc-rebase.test.mts's 10 and
  test/vc-flow.test.mts's 1 among them, test/vc-sequencer.test.mts's 11 still passing), `edwin-typecheck`
  (passed), `edwin-scheme` (38 passed), `edwin-headless` (21 passed) and `edit-frame` (24 passed), which load
  scm/evil.scm, and `nix build .#edwin` (unit 22, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 35).
  `nix flake check path:$PWD`: all checks passed. With nixpkgs' git 2.55 and jujutsu 0.45.1 in the check (git
  2.56 when run by hand), under a throwaway HOME, in throwaway repositories:
  - test/vc-rebase.test.mts (10): `r i` from c1 of base, c1, c2, c3: the argv whole, the buffer git's own file, point
    on its first step; `M-k` on c3 with the column kept, `u` and `C-r` over it, `s` on c2, `Z Z`: git's
    combined message in its buffer, the todo buffer gone, the message written; the log, the files of each commit
    and the branch after, both editors the frame's, no host timeout. `r`, `e` and `d`; `f`, a `fixup -C` line
    typed and set back by `p`; a reword's message written, the stop at the edit (the status header and its `To
    rebase` section), `r r` to the end with the drop left out. C-c C-k, Z Q and killing the todo, each with
    HEAD unchanged and no rebase-merge left; an empty todo; a reword's message aborted, then `r a`. A
    pre-rebase hook (which ran) and an exec line each printing a frame for a file outside the repository: the file
    untouched, no buffer opened, the rebase done. With core.commentChar `;`, a reword's message buffer showing
    git's `;` comments, a `#123 keep me` line kept in the commit and a `;` line left out. A second repository
    named `work` (under another directory): its todo `*git-rebase-todo: work*<2>`, the first todo still open and
    its rebase waiting, each aborted alone. A todo of `pick c2`, then exec lines each printing a frame with the
    exec shell's own id, for the todo, for COMMIT_EDITMSG, and for COMMIT_EDITMSG with `x` for an id, each
    lingering two seconds so that Edwin looks at it while git is still at that exec, then `reword c3`: no second
    todo buffer, the reword's message buffer opens (its editor skipped the answer to the exec's COMMIT_EDITMSG
    frame) and its message lands, the three frames with a number for an id looked at (a `rev-parse` each), the
    `x` one not. A todo of `exec cat`, an exec printing a frame's start and 100 kB with
    no NUL, then a reword: cat ends at once, the reword's message buffer still opens, the rebase done. (Each of
    these four failed on the code before its fix.) `r i` on the root commit from the log buffer: `--root`. Refused
    with no rebase run: a commit of another branch, `--exec=touch x`, a rebase in progress (`git rebase -i`
    stopped at an edit), the todo keys in another buffer and off a step, moving past the ends, `git-fetch` while
    the todo is open, a jj workspace, the image's replay.
  - test/vc-flow.test.mts (1), phase 3's exit gate: in a repository of twenty lines, a hunk of two staged with
    `s` and committed with `c c` (the other left in the work tree), then two more commits; `r i` from the first
    with the third moved above the second (`M-k`), the first dropped (`d`) and the second squashed into the
    third (`s`), `Z Z`: git stops at the third with a conflict; RET on its file in the status buffer visits it in
    vc-conflict-mode, `] n` and `C-c ^ l` resolve it, `C-x C-s`, `s` stages it, `r r`: the squash's message
    written, `Rebase done`, the log, the file and a clean status; `jj git init --colocate`, SPC g g shows jj's
    log, `c` describes the working-copy change and `s` squashes it into its parent with the two descriptions
    written as one, read back with jj's own template.

## Blame (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-blame`, on git-rebase-todo): a blame view beside the
file with a jump to the commit, shown as a side buffer (no overlays); proved by edwin-vc on a fixture history.

- **`git-blame`** (`SPC g b` in Normal and Visual state; M-x)
  blames the file the current buffer visits. Its repository is git's around the file (`Vc.repo(dir, 'git')`,
  so a colocated jj workspace is blamed through git and a jj workspace with no git work tree is not in one).
  The blame goes to `*git-blame: PATH*` (`git-blame-mode`, `Git Blame`; PATH the file's from the repository's
  root, `<2>` when another repository's file of that path has one), read-only and in Motion state, one buffer
  a file (by its true name). It takes the window the file was in and the file moves to a new window on its right, so the blame
  reads as the file's left margin; a blame already shown is selected where it is, with no other window.
- **In the background.** The command ends at once with `(blaming PATH…)` as the buffer's text; the blame is
  drawn when git has printed it, point then on the line point was on in the file. A read started later (`g r`,
  `SPC g b` again) wins over one still running, and a read whose buffer was killed draws nothing; while `g r`
  reads, the lines shown stay and `(blaming PATH…)` is a last line under them.
- **The lines.** Line N is the file's line N: its commit's hash (8 characters, `git-hash`), its author (a column
  as wide as the longest author, at most 20, a longer name cut with `…`) and its author date's day in the
  author's own zone (`YYYY-MM-DD`), both `git-dim`, then the line's text as it is, a TAB kept and any other
  control character shown as `?` (a CRLF line's `\r` left out). A line changed and not committed (git's zero
  hash) shows `00000000 Not committed yet`, the hash dim and no day. An empty file says `(the file is empty)`.
- **What is blamed** is the text of the buffer that visits the file when it has changes not saved (`git blame
  --porcelain --contents - -- PATH`, the text on git's standard input), so those lines are the buffer's; else
  the file on disk (`git blame --porcelain -- PATH`), its bytes as committed: a buffer's text decoded from a
  file that is not UTF-8 holds U+FFFD where the file has another byte, and would no longer match the commit.
  Two cases are left: a changed buffer of a file that is not UTF-8 has its lines with such a byte blamed `Not
  committed yet`, and an unchanged buffer whose file changed on disk since it was read is blamed as the disk
  has it. The file is taken by its true name (every symbolic link followed): its repository, PATH, the blame
  buffer it has and the buffer whose text is blamed are the true file's, so a name through a link selects the
  blame the file already has (a link to a file outside the repository blames it in its own repository, or is
  refused outside one). PATH comes after `--`, as one argument. The output is read whole (lossily: it is only shown), each line's group
  `OID ORIG FINAL [COUNT]`, a commit's author, author-time and author-tz from the first group that names it, the
  text after its TAB; lines must come in order, one each, or the blame is refused as `git blame printed a line
  Edwin cannot read`.
- **Keys** in `git-blame-mode` (scm/evil.scm): RET (`git-status-visit`) on a committed line shows its commit in
  the revision buffer (`*git-revision: NAME*`, the git-log-show one, its header, message and diff, `q` back to
  the blame), on a line not committed visits the file at that line; `g r` (`git-status-refresh`) blames again,
  point kept on its line number; `q` leaves; SPC is the leader, as in the other git buffers.
- **Failures** say git's reason: `Not blamed: no such path 'u.txt' in HEAD (see *vc-process*)` for a file git
  does not track, `Not blamed: ` and git's reason with no commit yet; the buffer then says `(the blame could not
  be read: see *vc-process*)` after the lines it had. Refused before any child: a buffer that visits no file
  (`NAME visits no file: git-blame blames a file's lines`; a git view buffer, the blame's own, counts as one),
  a file not in a git repository (`Not in a git repository: DIR`), the image's replay.
- **The repository's configuration.** blame is one of the runner's reads: the hooks off, no pager, no
  fsmonitor, `--no-textconv`, the repository's filter drivers emptied (git runs the clean filter on the
  `--contents` text and on a work-tree file it blames; plain `git blame --contents -` was checked to run it), its alias of
  the name emptied. `--porcelain` fixes the shape against the user's blame.date, blame.showEmail and colouring.
  Two settings that name a file git reads are not followed, as plain `git blame` follows them: a repository
  could point them at any file the user can read (or a FIFO, which hangs git until the 2 minutes are up).
  `blame.ignoreRevsFile`: git dies naming that file's first line that is no commit, which Edwin would show in
  *Messages* and *vc-process*; every value is dropped, the user's too, with `--no-ignore-revs-file` after
  `blame` (and `annotate`), since an empty `-c blame.ignoreRevsFile=` drops none of those before it (checked
  with git 2.56). `mailmap.file`: a repository's is set back to the user's (none when they name none) for every
  read, as its signature programs are; the in-tree `.mailmap`, which git reads without following a link, stays.
- **Choices**, each reversible:
  - `SPC g b`: Edwin's own key, free in the `SPC g` group; the Emacs config binds no blame key.
  - A side buffer with the line's text after the annotation (as vc-annotate draws it) rather than a margin kept
    in step with the file's window: the two windows scroll on their own. Every line names its commit, where
    magit shows a heading for each run of lines of one commit.
  - A buffer with unsaved changes is blamed as shown, those lines not committed yet; nothing is saved or asked.
  - The day is the author's (author-time in author-tz), as `git blame` prints it, not the committer's.
  - No `blame.ignoreRevsFile`, the user's own included (a relative name there is a file the repository holds,
    which may be a link to any file): every line is blamed on the commit that last changed it. Emacs's
    vc-annotate and magit-blame honour it through plain git.
  - The whole blame is read once, bounded by the runner's 16 MiB and 2 minutes; no incremental drawing. The
    porcelain output repeats a header of about 55 bytes for every line, so a file of about 270,000 short lines
    (under 2 MB: 300,000 lines of 7 bytes gave 18.9 MB with git 2.56) already passes 16 MiB: it is not blamed, the buffer saying `(the blame could
    not be read: see *vc-process*)` and the message `git blame failed (its output was too long): see *vc-process*`.
- **Not in it:** overlays, a margin or a gutter in the file's own window (the plan's Risks; owner decision 11
  keeps gutter marks cut); scrolling the two windows together; blaming at another revision or from a line's
  commit's parent (magit's `b` and `B` in its blame); `-w`, `-M` and `-C`; chunk motions (magit's `n` and `p`);
  jj's `jj file annotate` (a jj workspace with no git work tree is refused, a colocated one blamed through git);
  the Emacs keymap (`C-x v g` is unbound).
- **Image replay and edwind.** `git-blame` checks `Ed.proc.refusal()` before anything, and git runs through
  `Vc.run`, which refuses under the replay, in a web frame and in edwind.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-vc` (179 passed, 0 failed,
  test/vc-blame.test.mts's 11 among them), `edwin-typecheck` (passed), `edwin-scheme` (38 passed),
  `edwin-headless` (21 passed) and `edit-frame` (24 passed), which load scm/evil.scm and scm/init.scm. The four
  new or changed blame cases were also run against the code before the fix: each failed. With nixpkgs' git in
  the check (git 2.56 when run by hand), under a throwaway HOME, in throwaway repositories,
  test/vc-blame.test.mts (11):
  - A file of five lines in three commits by Alice (2026-01-01 +0000), Bartholomew Longname-Smythe (23:30 on
    2026-02-03 at -0500, the 4th in UTC) and Carol (00:30 on 2026-03-01 at +0200, February in UTC), its last
    line a TAB, `five` and a BEL: `SPC g b` from line 3 ends with `(blaming f.txt…)` as the text, the blame in
    the left window and selected, the file in a new right one; then the five lines whole (`Bartholomew
    Longnam…`, the days 2026-02-03 and 2026-03-01, `\tfive?`), each line's commit compared with `git blame -l
    --root`'s, point on line 3, the argv after `blame` exactly `--no-textconv --no-ignore-revs-file --porcelain
    -- f.txt` (the buffer unchanged: the file on disk) with the hooks off, the faces of the hash, author and day
    and the plain text.
  - RET on line 2 shows its commit in `*git-revision: hist*` (`Commit:` its full hash, its message), `q` back.
  - A line inserted in the file's buffer and not saved, then `g r`: `(blaming f.txt…)` under the old lines,
    then `00000000 Not committed yet` with a dim hash and no day on line 1, the others shifted, as `git blame
    --contents -` of the buffer's text says, the argv ending `--contents - -- f.txt`; the file on disk
    unchanged; point kept on line 2; RET on line 1 visits the file there.
  - `SPC g b` from the file's window at line 5 with the blame shown: still two windows, one blame buffer, the
    blame selected, read again, point on line 5.
  - `sub/-x y.txt`: `*git-blame: sub/-x y.txt*`, `--` then the path as one argument, point on line 2; then its
    buffer killed and `g r`: the file on disk, no `--contents`.
  - An untracked file: the message and the buffer's could-not-be-read line; a repository with no commit:
    `Not blamed: ` and git's reason; an empty file: `(the file is empty)`; a buffer with no file, the blame buffer itself, a file outside any
    repository and the image's replay each refused with no child started and no window added.
  - A repository whose own configuration names core.fsmonitor, core.pager, diff.external, a textconv, a
    filter's clean, smudge and process, and alias.blame, all a marker script, with `* diff=evil filter=evil`:
    plain `git blame --contents -` runs the clean filter (the control); `SPC g b` and `g r` run none of them.
    Then its blame.ignoreRevsFile names a file outside it holding `SECRET-TOKEN-123` and its mailmap.file a
    FIFO: plain `git blame` dies with `invalid object name: SECRET-TOKEN-123`, still does with `-c
    blame.ignoreRevsFile=`, and hangs on the FIFO alone (the controls); `g r` draws both lines, the token in
    neither *Messages* nor *vc-process*, `mailmap.file=` on the argv, and runs none of the programs.
  - A file of the bytes `63 61 66 e9 0a 78 0a` (not UTF-8), committed, its buffer unchanged: `SPC g b` gives
    both lines its commit (`caf` then U+FFFD shown), as `git blame -l` says; RET on line 1 shows the commit.
  - With the host's true names those of the file system: the file's buffer killed, then visited through a
    symbolic link to the repository's directory, `SPC g b` selects `*git-blame: f.txt*`, with no `<2>`, the
    path `f.txt` after `--`, point on line 2; a line inserted in the linked buffer and `g r` blames its text
    (`--contents`), line 1 `Not committed yet`.

## The time machine (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-timemachine`, on git-blame): a minor mode that shows
earlier versions of the file with n/p, the git-timemachine desktop-only stub removed; proved by edwin-vc, three
revisions stepped, point kept by line.

- **`git-timemachine`** (`SPC g t` in Normal and Visual state, as the Emacs config binds it; M-x) shows the
  committed revisions of the file the current buffer visits. The file is taken by its true name, its repository
  is git's around it (`Vc.repo(dir, 'git')`, so a colocated jj workspace goes through git). The revisions go to
  `*git-timemachine: PATH*` (PATH from the repository's root, `<2>` when another repository's file of that path
  has one) in the window the file was in, one buffer a file: run again from the file, it starts over at the
  newest. The buffer is read-only, in Normal state, in the file's major mode (set from the name, as a visited
  file's is, so its faces are the file's, with no mode hook run) and with `git-timemachine-mode` on (lighter
  ` Timemachine`). It visits no file: nothing saves a revision over the file, and auto-revert, the conflict
  check and the LSP leave it alone.
- **In the background.** The command ends at once with `(reading the revisions of PATH…)` as the text; then
  `git log --no-color --encoding=UTF-8 --format=%x01%H%x00%an%x00%as%x00%s -z --name-only --follow
  --diff-filter=d --diff-merges=first-parent -- :(literal)PATH` lists the revisions, newest first, and the newest
  is read with `git cat-file blob OID:NAME` (NAME the file's name in that commit) and shown, point on the line
  and column point was on in the file. Each step reads its revision the same way; a read asked for later wins
  over one still running, and a read whose buffer was killed or started over shows nothing.
- **The revisions.** Every commit of HEAD's history that changed the file: across renames (`--follow`; each
  revision read by the name it had then), a merge that changed it against its first parent included (the file as
  the merge left it), a commit that deleted it left out (a file deleted and added again steps from the one to the
  other). PATH is a literal pathspec after `--`, so a name with `*`, `[` or `?` names only itself, and a name
  with a leading `-` is no option (in `cat-file` the hash comes first). The output is read whole (lossily: it is
  only shown); an entry not of the shape above is refused as `git log printed a line Edwin cannot read`.
- **Keys** in `git-timemachine-mode` (scm/evil.scm, Normal state, over Normal state's `p` paste and `n`
  search-next): `p` and `C-k` (`git-timemachine-show-previous-revision`) show the older revision, `n` and `C-j`
  (`git-timemachine-show-next-revision`) the newer one, `q` (`git-timemachine-quit`) kills the buffer and shows
  the file's buffer it was started from in its windows. scm/emacs.scm binds `p`, `n` and `q` in the mode's own
  map. Each press goes on from the revision asked for last, so `p p` reads the one two back. At either end the
  key says `This is the oldest revision` or `This is the newest revision` and starts nothing.
- **Point kept by line.** After each step point is on the line number, and column, it was on in the revision
  shown before (the selected window's point when the buffer is in it), the last line when the revision has
  fewer, the line's end when it is shorter, then on the last character as Normal state keeps it; the
  buffer's other windows go to the same place.
- **Which revision.** Each step says it in the echo area, Edwin having no header line: `NAME at HASH (K of N),
  DAY, AUTHOR: SUBJECT`, K counted from the oldest, DAY the author date's day in the author's zone (`%as`).
- **Failures.** A file with no commit that changed it (untracked, or never committed) shows `(PATH has no
  committed revision)` and says so; a repository with no commit, `(the revisions could not be read: see
  *vc-process*)` and `No revisions of PATH: ` with git's reason; a revision git cannot read, `NAME at HASH not
  read: ` with git's reason, the revision shown before kept. Refused before any child: a buffer that visits no
  file (`NAME visits no file: git-timemachine shows a file's revisions`; the time machine's own buffer and the
  git view buffers count as one), a file not in a git repository (`Not in a git repository: DIR`), the image's
  replay; the three step and quit commands run (M-x) elsewhere say `Not a git time machine buffer`.
- **The repository's configuration.** log and cat-file are the runner's reads: the hooks off, no pager, no
  fsmonitor, no external diff, `--no-textconv` after `log`, the repository's filter and diff drivers emptied,
  its signature programs and mailmap.file set back to the user's. `cat-file blob` runs no filter or textconv
  (no `--filters`, no `--textconv`), so a revision is shown as committed. The format, `--follow`, `-z` and
  `--diff-merges` fix the shape against the user's log.follow, log.date, format.pretty, core.quotePath and
  log.diffMerges.
- **Choices**, each reversible:
  - The revision in its own buffer in the file's window, as git-timemachine does, rather than in the file's
    buffer: the file's text, undo and unsaved changes are never touched.
  - `p`/`n` as git-timemachine's own map, `C-k`/`C-j` as evil-collection's (the Emacs config runs
    `evil-collection-init`); evil-collection's `gtg`, `gtt`, `gtc`, `gy`, `gY` and `gb` are not bound.
  - The newest revision is the newest commit that changed the file, not the work tree's text: changes not
    committed are not a revision.
  - Revisions numbered from the oldest (`4 of 4` is the newest).
  - A file not UTF-8 is shown decoded lossily (U+FFFD for a byte that is not), as it is only read.
  - The revision list is read once, whole, bounded by the runner's 16 MiB and 2 minutes, as is each revision; a
    larger one fails with `git log failed (its output was too long)` or `git cat-file failed (…)`.
- **Not in it:** a header line (Edwin has none: the echo area says the revision); going to the nth revision or
  picking one by its subject (`gtg`, `gtt`); copying the hash (`gy`, `gY`); blaming or showing the shown
  revision's commit (`gb`, `c`); jj's file history (a jj workspace with no git work tree is refused, a colocated
  one goes through git); a merge's other parents' sides (the first parent's diff decides); the Emacs keymap
  (`C-x v` has no time machine key).
- **Image replay and edwind.** `git-timemachine` checks `Ed.proc.refusal()` before anything, and git runs through
  `Vc.run`, which refuses under the replay, in a web frame and in edwind.
- **Removed:** the `git-timemachine` desktop-only stub in scm/init.scm; `SPC g t` names the command.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-vc` (189 passed, 0 failed,
  test/vc-timemachine.test.mts's 10 among them), `edwin-typecheck` (passed), `edwin-scheme` (38 passed),
  `edwin-headless` (21 passed) and `edit-frame` (24 passed), which load scm/evil.scm, scm/emacs.scm and
  scm/init.scm; `nix build .#edwin` (passed). With nixpkgs' git in the check (git 2.56 when run by hand), under a throwaway HOME,
  in throwaway repositories, test/vc-timemachine.test.mts (10):
  - A file of five lines (Alice, 2026-01-01), cut to three (Bob, 23:30 on 2026-02-03 at -0500), renamed
    `f.scm` to `g.scm` (Carol) past an unrelated commit, then six lines (Dave): `SPC g t` from line 2, column 3
    looks up `git-timemachine`, ends with `(reading the revisions of g.scm…)` in the one window, then shows
    Dave's revision as `git show` has it, in the file's mode (scheme-mode, so the display lexes it as the file), no file, read-only, Normal state, the mode
    on, point on line 2 column 3, `g.scm at HASH (4 of 4), 2026-04-01, Dave: fourth`; exactly two children, the
    log's argv after `log` and `cat-file blob OID:g.scm`, the hooks off.
  - From line 5: `p` shows Carol's revision, point on its last line at the end; `p` Bob's, read as `f.scm`;
    `C-k` Alice's, point kept on line 1 column 3; `p` at the oldest says so and starts nothing; `n`, `C-j`
    and `n` back to Dave's, a column clamped to a shorter line; `n` at the newest says so and starts nothing;
    the buffer never changed.
  - `p p` reads the revision two back; with the buffer in two windows, the selected window's point is kept and
    the other window goes to it.
  - `q` shows the file's buffer, the time machine's killed; `SPC g t` twice from the file (the second after a
    `p`): one buffer, the newest, point on the file's line.
  - `sub/-x [y]*.txt` beside `sub/-x y-and-more.txt`, both changed twice: only its own two revisions, `--
    :(literal)sub/-x [y]*.txt` on the argv.
  - A file added, deleted and added again: two revisions, the deletion none.
  - A merge of two branches that each changed a line of `m.txt`, then a merge that changed another file only:
    the first merge is the newest revision, the merged text, then main's and side's; the second is none.
  - A revision of the bytes `63 61 66 e9 0a` is shown as `caf` and U+FFFD; with the host's true names those of
    the file system, a file visited through a symbolic link to the repository's directory is `g.scm` after
    `--`, point on its line, and `q` goes back to the linked buffer.
  - Untracked: `(u.txt has no committed revision)`, `p` then says `No revision is shown` with no child; a
    repository with no commit: the could-not-be-read note and `No revisions of e.txt: `; a buffer with no file,
    the time machine's own buffer, a file outside any repository and the image's replay each refused with no
    child started; `git-timemachine-show-previous-revision` elsewhere says `Not a git time machine buffer`.
  - A repository whose configuration names core.fsmonitor, core.pager, diff.external, a textconv and a filter's
    clean, smudge and process, all a marker script, with `* diff=evil filter=evil`: plain `git show --textconv`
    runs the textconv (the control; the others are only present); `SPC g t` and `p` show both revisions as
    committed and run none of them.

## The TODO section (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `git-todos`, on git-timemachine): the TODO and FIXME lines of
the tracked files listed in the status buffer, as magit-todos does in the Emacs config; proved by edwin-vc on a
fixture; `git grep` run once per refresh, for the cost on a large repository.

- **The section.** The status buffer's last section, after the commits, is `TODOs (N)`: a line for each TODO or
  FIXME line of the tracked files as the work tree has them (a change not staged counts, an untracked or ignored
  file does not), `KEYWORD PATH:LINE TEXT`, the keyword padded to six columns, TEXT the rest of the line after the
  keyword's colon, trimmed. They are in git grep's order: by path, then line. RET on one visits the file at that
  line (`git-status-visit`, as on a hunk's line); s, u and x there say `Nothing to stage here`, `Nothing to
  unstage here` and `Nothing to discard here` and run nothing; TAB folds the section, kept folded through `g r`;
  its heading is a section heading as the others are, which `g j`, `g k`, C-j and C-k go to (its lines are no
  sections: C-j and C-k step over them).
  No line found: no section. Faces: the heading `git-section`, the keyword `git-hash`, `PATH:LINE` `git-dim`.
- **What counts.** `TODO` or `FIXME` in capitals, not inside a word (`XTODO:`, `TODOS:` are not), then an
  optional `(...)`, then a colon: `TODO: x`, `FIXME(ann): x`. A keyword with no colon (`TODO later`) is not
  listed, nor `todo:`. Binary files are left out (`-I`).
- **One git grep per read.** Each time the status buffer is read (SPC g g, `g r`, the refresh after a stage,
  commit or any other write), `git grep --no-color --no-column --full-name -n -z -I -E -e '(^|[^[:alnum:]_])(TODO|FIXME)(\([^)]*\))?:'
  --` runs beside status and the two diffs, so on a large repository its time overlaps theirs. The commit
  commands' own read of what is staged (c c, c a, c w, c f) runs none. The runner adds
  `--no-textconv --no-recurse-submodules` after `grep` (src/vc.ts, GIT_AFTER), and, grep being a read, its usual
  hardening: hooks off, no pager, no fsmonitor, no lazy fetch, the repository's filter and diff drivers emptied.
  The switches fix the output's shape against the repository's or the user's grep.patternType (`-E` beats it),
  grep.column, grep.lineNumber, grep.fullName and color.grep; `-z` keeps a name unquoted, so a name with a space,
  a leading `-`, brackets or a newline is read whole (the output is read as `PATH NUL LINE NUL TEXT LF` in turn)
  and visited by its true name, a control character in it shown as `?`.
- **Bounds.** At most 200 lines listed, the rest counted as `(K more)` under them and in the heading's N; a
  line's text cut at 200 characters with `…`. git grep is given 10 s and 16 MiB. When it takes longer, prints
  more, fails, or prints a line Edwin cannot read, the section is one line, `TODOs (the TODOs are not listed:
  REASON)`, `git grep failed (exit 128): see *vc-process*` and the like; the rest of the status is shown as
  ever. Exit 1 (no line found) is no failure.
- **Choices**, each reversible:
  - TODO and FIXME alone, as the plan asks, not magit-todos' whole hl-todo list (HACK, XXX, NOTE, ...); the colon
    as magit-todos' default keyword suffix has it, so prose that names a keyword is not listed.
  - One flat list in git grep's order, unfolded: magit-todos can group by keyword and file, and folds the
    section past 10 items.
  - Tracked files only, the work tree's text (git grep's default), so an untracked or ignored file (a build's
    output) never fills the section.
  - The section at the bottom (magit-todos' default place).
  - Read with the rest of the status, every time: no cache, no asynchronous second pass; the 10 s bound keeps a
    huge repository's status from waiting longer on it.
- **Not in it:** other keywords; a TODO section in jj's log; a jump to the next TODO from a file; org's
  `* TODO` headings without a colon; the submodules' own TODOs; magit-todos' branch-diff mode (TODOs added on the
  branch alone).
- **Image replay and edwind.** git grep runs through `Vc.run`, which refuses under the image's replay, in a web
  frame and in edwind; the status commands check `Ed.proc.refusal()` first.
- **Changed elsewhere:** test/vc-git.test.mts, test/vc-history.test.mts, test/vc-sequencer.test.mts and
  test/vc-stage.test.mts count `grep` among the reads a status refresh runs.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-vc` (196 passed, 0 failed,
  test/vc-todos.test.mts's 7 among them), `edwin-typecheck` (passed), `nix build .#edwin` (passed). With
  nixpkgs' git in the check, under a throwaway HOME, in throwaway repositories, test/vc-todos.test.mts (7):
  - A fixture whose tracked `a.c` holds `// TODO: tidy this`, `// FIXME(me): broken`, `/* FIXME: */`, a TODO of
    250 characters and the lines `// TODO without a colon`, `// TODOS: not the keyword`, `// XTODO: not a word`
    and `// todo: lower case`; `crlf.txt` with CRLF endings; `new\nline.txt`; `sp ace/-lead [x].txt`; a binary
    file, an untracked and an ignored file and a submodule each with a TODO; the repository's grep.patternType
    perl, grep.column, grep.lineNumber false, grep.fullName false, color.grep and color.ui always,
    submodule.recurse, and core.fsmonitor, a textconv and a filter that would leave a marker file. `SPC g g`:
    `TODOs (7)` last, its seven lines exactly (the long one cut at 200 with `…`, the newline shown as `?`), one
    git grep with the argv above after `grep` and the runner's hardening before it, run in the root, no marker.
  - RET visits `sp ace/-lead [x].txt` at line 2 and `new\nline.txt` by its true name; `s` on a TODO line says
    `Nothing to stage here`, `u` and `x` the same, the index's bytes and the buffer unchanged; `g j` from
    `Recent commits` and C-k from the first TODO line go to `TODOs (7)`; TAB folds, `g r` keeps it folded, TAB
    unfolds.
  - A TODO added to a file not staged and a file deleted from the work tree: `g r` runs one git grep and lists
    the new line, not the deleted file's.
  - A repository whose only file says `TODO without a colon`: the status with no section and no note. 205 TODOs:
    `TODOs (205)`, the first 200, `(5 more)`.
  - grep.threads set to a value git refuses: the status shown, its last section `TODOs (the TODOs are not
    listed: git grep failed (exit 128): see *vc-process*)`.
  - A TODO staged: the status lists it; `c c` reads the status for the commit, opens the message buffer and
    starts no git grep.
  - `vc-status` under the image's replay refused, no git grep started.

## JSON-RPC for language servers (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lsp-rpc`, on proc-frame-api; owner decision 2: the LSP client
lives in the frame over real pipes, no hub): Content-Length framing, request ids, cancellation and timeouts, as
frame TypeScript; proved by a property test that any chunking of a message stream decodes identically, and an
oversize header refused.

- **`src/lsp-rpc.ts`** (the global `LspRpc`) is the wire alone: nothing in it starts a process or reaches the
  network, so the image's replay stays refused where a server would start, in `Ed.proc` (R16.15). The language
  client (lsp-sessions) will spawn a server through `Ed.proc.spawn`, hand its output to `receive` and give
  `write` the child's `write`.
- **`LspRpc.encode(msg)`** frames a message: `Content-Length: N\r\n\r\n` and the JSON, N its UTF-8 bytes.
- **`LspRpc.decoder(on)`** gives `{push(chunk)}`: each whole body, in order, to `on`. The hosts hand a child's
  output over as strings while Content-Length counts bytes, so the bytes are counted from the UTF-16 code units
  (one below U+0080, two below U+0800, two for each half of a surrogate pair, else three): the count, and so what
  is decoded, does not depend on where a chunk ends, inside a header, its blank line or a pair included. A body
  that comes in many chunks is kept as the chunks and joined once.
- **The framing's refusals.** Header names in any case; `Content-Type` and other headers are read and ignored.
  `push` signals `lsp-error` (new, under `error`), after giving `on` every body before it, at: a header block
  past 4096 bytes (refused as soon as that many have come with no blank line, not waiting for it), a header that
  is not ASCII or a line that is not `NAME: VALUE`, no `Content-Length`, two, one that is not 1 to 10 digits, a
  body past 64 MiB (refused at its header, before any of it is kept), and a length that ends inside a character.
  A stream that broke cannot be found again: the decoder refuses every push after it.
- **`LspRpc.connect({write, requests, onNotification, onClose})`** gives a connection: `receive(chunk)`,
  `request(method, params?, {timeout})`, `notify(method, params?)`, `close(why?)`, `closed()` (why, or null)
  and `pending()`.
  - **Requests** get ids 1, 2, ... per connection; params absent or null are sent as none (JSON-RPC has
    them an array or an object). `request` gives a promise of the result (null when the server
    gives none) with its `id` and `cancel()`. An error answer rejects with `lsp-error` `METHOD: MESSAGE (CODE)`,
    the code its irritant (lsp-sessions will want -32801, content modified); `"error": null` beside a result,
    which some servers send though JSON-RPC forbids both, is no error. An answer to an id not waiting
    (never asked, cancelled, timed out, or a string id, which Edwin never sends) is dropped.
  - **Cancellation**: `cancel()` rejects with `lsp-error` `METHOD: cancelled` and sends `$/cancelRequest
    {id}`; the server's late answer, a result or its -32800, is dropped. A second cancel sends nothing. The
    promise is `EdPool.interruptible`'s shape, so a command awaiting `EdPool.interruptible(request)` is
    cancelled by C-g.
  - **Timeouts**: 10 s unless the caller names one (`timeout` in ms; 0, Infinity, or past 2^31 - 1 ms, about
    24.8 days, the longest setTimeout takes, is none). Past it the request rejects with `timeout` and `$/cancelRequest` goes to the server, as on cancel. Every way a request
    ends clears its timer.
  - **The server's requests** are answered by `requests[method](params)` (a value or a promise of one; JSON null
    for undefined); a method with no handler (looked up as the object's own key, so `constructor` and
    `__proto__` are no handlers) is answered -32601 method not found, a handler that throws -32603 with its
    error's text. **Notifications** go to `onNotification(method, params)`; one that throws is reported and the
    connection goes on.
  - **A message that is not JSON** (params or a handler's result holding a BigInt, which Edwin's exact integers
    past 2^53 are, a cycle, or a toJSON that throws) fails alone and the connection goes on: its `request`
    rejects with `lsp-error` `METHOD: params that are not JSON` before anything is sent, its `notify` throws
    that, and the server's request it answers gets -32603 `Edwin answered with a result that is not JSON`.
  - **Closing.** `close(why)`, a broken stream (its `lsp-error` text the why) and a write that returns false or
    throws (the child's input closed, or 64 MiB not yet taken; a message that is not JSON is not a write that
    failed, the bullet above) close the connection: every waiting request rejects
    with `lsp-error` `METHOD: WHY`, `onClose(why)` is called once, nothing more is sent or received (the rest
    of the chunk it closed in included: no notification after onClose, no handler run), a later `request`
    rejects and `notify` throws.
  - A body that is not JSON, or is JSON but not an object, is framed correctly and is dropped; the connection
    goes on. A message is told by its fields (`method` with or without `id`, else a response), not by `jsonrpc`;
    one with a `method` that is not a string is dropped, never taken for a response, though its id is waiting.
- **Choices**, each reversible:
  - Strict `\r\n` framing, as the specification has it: a server that ends its header lines with `\n` alone is
    refused, not guessed at.
  - The bounds: 4096 bytes of header (a server's is two short lines) and 64 MiB of body (semantic tokens of a
    large file and a workspace's symbols stay well under it).
  - 10 s for a request when the caller names none, as eglot's jsonrpc-request; initialize and the slow ones
    will name their own in lsp-sessions.
  - No message's body is put into an error or a log: a server's payload holds file text. An error answer's own
    message is shown, cut at 500 characters.
  - The Content-Type's charset is not checked: LSP has only UTF-8, and the hosts decode the child's output as
    UTF-8 already (a child whose output is not is stopped by `Ed.proc`).
- **Not in it:** no server process, session, restart or capability (lsp-sessions); no batches (LSP sends
  none); the server's own `$/cancelRequest` for a request it asked is not acted on (its answer is sent anyway,
  which JSON-RPC allows); no flow control past `Ed.proc`'s 64 MiB of unsent input.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-lsp` (new; 10 passed, 0
  failed, test/lsp-rpc.test.mts, fast-check from the dev dependencies, 1000 runs each, the broken streams 250,
  LSPRPC_RUNS raises them), `edwin-typecheck` (passed), `edwin-headless` (passed), `edit-lockdown`, `edit-security`,
  `edit-console` and `edit-front` (passed), `nix build .#edwin` (passed). test/lsp-rpc.test.mts (10):
  - Random streams of up to 8 requests, notifications and responses (strings of `é`, `€`, an astral character,
    CRLFs, blank lines, `Content-Length: 3` and quotes inside them), each with a header in one of three shapes
    (`content-length:N` in lower case, a Content-Type first): decoded whole they give the bodies and the
    messages sent; cut at up to 30 random places, and at every code unit, they decode the same.
  - The same with each of 11 broken tails after them (a header past the bound, with and without its end; no,
    doubled, negative and 11-digit lengths; a body past 64 MiB; lengths ending inside `é` and between a pair's
    halves; a bare LF in a header; a non-ASCII header): the same bodies before it and the same fault, however
    cut, and nothing after.
  - `encode`'s length equals Node's `Buffer.byteLength`; a lone surrogate is escaped by JSON.stringify.
  - A header of 4096 bytes is read, one of 4097 refused; 4207 bytes with no blank line yet refused before it comes,
    and every push after refused.
  - A notify with null params sent without them. Two requests answered in reverse order, an unknown id, a string
    id, a result with an astral character, an
    error answer (`a: bad params (-32602)`, code -32602), a late answer, an answer with no result (null), a
    result beside `"error": null`, a message with a waiting id and `method` 5 or null (dropped), a body
    that is not JSON and one that is an array, the connection still open.
  - Cancel: rejected, one `$/cancelRequest`, the late -32800 dropped; a timeout of 20 ms: `timeout`, a
    `$/cancelRequest`, the late answer dropped; one answered in time sends none after its time; timeouts of 0
    and 3e9 ms wait; C-g through `EdPool.interruptible` rejects with quit and cancels.
  - The server's `workspace/configuration` answered by its handler, one answered after an await (a string id),
    `window/showDocument`, `constructor` and `__proto__` answered -32601, a throwing handler -32603;
    notifications delivered in order.
  - Params of a BigInt and of a cycle: that request rejects alone, before anything is sent, and the other
    still waiting is answered; a notify of a BigInt throws; handlers returning a cycle and a BigInt answered
    -32603; the connection open and onClose not called.
  - `close`: both waiting requests rejected, the timer of one cleared (no cancel sent after), onClose once, a
    request after it rejected and a notify thrown; a bad Content-Length closing the connection; a write
    returning false and one throwing closing it; a notification that closes the connection, and a -32601 reply
    whose write fails, with more messages in the same chunk: nothing of the rest delivered or handled.
  - A stand-in server as a real child through `Ed.proc.spawn` (test/fake-proc.mts), its own framing over bytes,
    writing three bytes at a time so characters are cut across the client's chunks: three requests at once
    (one a 50-times-repeated text of astral and two- and three-byte characters with CRLFs and
    `Content-Length: 1` in it), the server asking `workspace/configuration` and reporting the answer in a
    notification, `exit` ending it with 0 and no child left.

## Language server sessions (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lsp-sessions`, on lsp-rpc; owner decision 2: the client in the
frame over real pipes, no hub, the other LSP details the plan's defaults): one server process per project root and
server kind over Ed.proc pipes, initialize, shutdown, restart on crash with backoff, idle stop; in standalone edwin
and edwinclient, none in web frames; proved by edwin-lsp with a scripted stand-in server: start, crash-restart
capped, clean shutdown on exit, no child left.

- **`src/lsp.ts`** (new, `Ed.lsp`, through the seven places of the touch list, after `lsp-rpc`) runs the sessions;
  **`scm/lsp.scm`** (new; sources.rs SCM, console/manifest.json, both pages' SCM lists, and CONFIG as a lazy file
  after `next-error.scm` and before `init.scm`, so a user's init.scm can declare a server) holds the declaration
  form. The server table itself is lsp-servers'.
- **`(define-language-server NAME :modes MODES :command ARGV)`** declares server NAME (a symbol: letters, digits and
  `+._-`) for the major modes MODES (a non-empty list) run as ARGV (a non-empty list of strings, the program first,
  looked up on PATH by the host). Declaring NAME again replaces it; of two servers for one mode the one declared
  last serves it. Refused, with `lsp-error`: no `:modes` or `:command`, an unknown option and a keyword with no
  value (signalled by the form in scm/lsp.scm), an empty or non-string one and a name that is not a plain symbol
  (by `%lsp-declare`, src/lsp.ts). **A declaration while the image replays** (`Ed.proc.replaying()`, which
  format-buffer added to src/proc.ts) is skipped: an argv the image declared would otherwise run the next time the user starts a server,
  which is the image reaching a process (R16.15). It is skipped with a message (`define-language-server: NAME is not
  declared while the image replays`), not an error, because a served frame evaluates edwind's init.scm the same way
  inside one handler (src/sync.ts): an error would stop every later form of that file. The limit is Ed.proc's
  (above): a procedure the image defines that runs later, outside the replay (a hook, a timer), and declares a
  server is not told from the user's own. A session copies its argv when it is made, so a later declaration (from
  anywhere) never changes what a running session starts again; `eglot-reconnect` takes the declaration as it is then.
- **Where a server runs.** The root of a buffer is the nearest directory up from its file's with a `.git` or a
  `.jj` (compile's project), else the file's directory. A buffer with no file, a shared buffer, a file edwind
  serves (a note: not on this machine) and a host with no file system get no server (`lsp-error`). One session per
  server and root: a second buffer of the root uses the running process. Every session is made by one function that
  first looks for the root's, so `eglot-reconnect` uses a session `eglot` (or a second reconnect) made for the root
  while the old server was shutting down, rather than making a second process. The old session's buffers go on
  the new one only if they are still live: a buffer killed while the old server shut down was detached by then,
  so its `kill-buffer-hook` found no session, and the reconnect skips it; when none is left the new session gets
  its idle stop like any other, instead of running until quit. `eglot-shutdown-all` or quitting while a reconnect
  waits for its old server ends that reconnect: nothing is started, the echo area says `NAME in ROOT: not started
  again: every language server was shut down`, and `Ed.lsp.reconnect` gives null. Each shutdown of every server
  counts one more, and a reconnect that sees the count changed across its wait starts nothing; a later `eglot`
  starts a server as ever.
- **The child** is `Ed.proc.spawn(ARGV, {cwd: ROOT})`: no output bound and no timeout (a server lives long and a
  workspace's answers are large; lsp-rpc bounds a message at 64 MiB), output and error apart. Its output goes to
  an `LspRpc` connection, which writes to its input. Its error output is the server's own log: the last 64 KiB are
  kept on the session and shown by `eglot-stderr-buffer`, never in the echo area or `*Messages*` (it may hold file
  text). The image never reaches it: every start goes through `Ed.proc`, refused while the image replays, in a web
  frame and on edwind's Node host (`process-error`, before anything is spawned).
- **Initialize.** `initialize` with `processId` null, `clientInfo` Edwin, `rootPath`, `rootUri` and one workspace
  folder (a `file://` URI, each path segment percent-encoded as UTF-8: a root `one two #3 %20 é` is
  `.../one%20two%20%233%20%2520%20%C3%A9`), the client capabilities `general.positionEncodings: ["utf-16"]`,
  `workspace.configuration` and `workspaceFolders`; 30 s for its answer (eglot's `eglot-connect-timeout`). Then
  `initialized`; the server's capabilities are kept on the session (`capabilities`), and the echo area says
  `NAME in ROOT: ready`. The command that starts a server returns once the child runs: no key waits on
  initialize. `Ed.lsp.ready(session)` settles when it has been initialized and rejects when it is shut down or
  given up.
- **The server's requests** answered: `workspace/configuration` with null for each item (the server's defaults;
  settings are lsp-servers'), `workspace/workspaceFolders` with the root, `client/registerCapability`,
  `client/unregisterCapability`, `window/workDoneProgress/create` and `window/showMessageRequest` with null; any
  other `-32601` (lsp-rpc). `window/showMessage` of an error or a warning goes to the echo area as `NAME: error:
  TEXT` (cut at 500 characters); info and log messages, `window/logMessage` and every other notification are
  dropped until a package needs them.
- **A crash** is the child ending, its stream breaking its framing, its input closing, or initialize failing (an
  error answer or no answer in 30 s), when nobody asked it to stop: the child is KILLed if it still runs, every
  request waiting on it rejects, and it is started again after 1 s, then 2, 4, 8 and 16 s. After 5 starts again in
  a row it is given up: the session is `failed`, the echo area says `NAME in ROOT: WHY; it ended 6 times in a row,
  so it is not started again (M-x eglot-reconnect starts it)`, and nothing is scheduled. A server that ran 60 s
  before it ended starts the count again. A start again that is refused (the program gone from PATH, or the image's
  replay window open in that turn) counts as one more end, and as no run, so a program gone from PATH is given up even
  after a healthy run. `eglot` on a failed session starts it again with the
  count at 0.
- **Shutdown** (`eglot-shutdown`, `eglot-shutdown-all`, the idle stop, quitting): the session is forgotten at once
  (a start after it makes a new one); a running server gets `shutdown` (1 s for its answer, then `$/cancelRequest`
  as for any request past its time), then `exit` and its input closed; a child not ended 400 ms later is KILLed
  and given 200 ms more. A server still initializing gets `exit` alone. **On quitting** (native/js/main.ts's
  `quit`, after edwind has confirmed the edits) every session is shut down this way in parallel before the
  program exits, so within about 1.6 s; main.rs's `proc::kill_all` still ends any child left.
- **Idle stop.** `eglot` attaches the buffer to its session; `kill-buffer-hook` detaches it. A session no buffer
  uses is shut down after 5 minutes; a buffer attached in that time keeps it.
- **Commands** (eglot's names, decision 2's default; no keys yet): `eglot` (start this buffer's server, or say
  `already running` or how it is), `eglot-shutdown` (this buffer's server), `eglot-shutdown-all`, `eglot-reconnect`
  (shut down and start afresh, its buffers kept), `eglot-stderr-buffer` (`*EGLOT NAME stderr*`, read-only). They
  are frame commands (TypeScript `CMD`), so in edwinclient they run in the frame, on its machine.
- **Choices**, each reversible:
  - Auto-start trust per project (decision 2): servers start only by `eglot` in this package; starting them on
    visiting a file is lsp-frame-docs's eglot-mode.
  - Idle stop after 5 minutes with no buffer (decision 2's "idle shutdown"); eglot's `eglot-autoshutdown` stops at
    once when the last buffer goes, and is off by default.
  - Starts again with a doubling delay from 1 s, at most 5 in a row, a 60 s run counting as healthy: eglot's
    `eglot-autoreconnect` reconnects only a server that ran 3 s, once per end, with no bound.
  - The bounds on quitting (1 s, 400 ms, 200 ms) keep a quit under the 2 s a frame may block.
  - Only UTF-16 positions are offered (lsp-frame-docs converts).
- **Differences from eglot:** no events buffer (`eglot-events-buffer`): the error output only. The root is the
  `.git`/`.jj` directory, not project.el's (no `.project` markers, no per-server root files). A server is an argv
  (no TCP contact, no function). `processId` is null: the desktop program does not give its pid, and a server whose
  parent dies sees its input close. `window/showMessageRequest` is answered null, not offered as a choice.
  `eglot-shutdown` acts on the current buffer's server and does not ask which. In edwinclient, a server declared in
  edwind's init.scm is skipped (that file is evaluated as the image is) and the rest of the file runs; the standalone
  program's init.scm declares them. Until lsp-servers ships the table in scm/lsp.scm, an edwinclient frame has no
  way to declare a server (its init.scm is replayed, its M-: evaluates on edwind), so there `eglot` answers that no
  server is declared: the edwinclient half is not exercised by any test in this package.
- **Not in it:** documents (didOpen, didChange, didSave, didClose: lsp-frame-docs) and eglot-mode; the server
  table and settings (lsp-servers); direnv's environment (lsp-direnv); watched files; any request past initialize
  and shutdown; a mode-line indicator; a list of the running servers. src/proc.ts is not changed.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-lsp` (27 passed, 0 failed:
  test/lsp-rpc.test.mts's 10 and test/lsp.test.mts's 17, nil from nixpkgs run in the sandbox, not skipped),
  `edwin-typecheck`, `edwin-headless` (21; the pages' and the manifest's file and Scheme lists), `edwin-native`
  (31; boot.ts's FILES equal host-node.cts's), `edwin-proc` (13), `edwin-compile` (39), `edwin-prog` (41),
  `edit-console` (4), `edit-front` (9), `edit-lockdown` (6) and `edit-security` (21), since scm/lsp.scm and
  src/lsp.ts also load in edwind; `nix build .#edwin` (unit 32 and 2 ignored, `tests/gui.rs` 5 and 1
  ignored, `tests/terminal.rs` 37); `nix flake check path:$PWD`: all checks passed, after edwin-bench, a timing
  bound, failed once on a loaded host (the shadow stack 10.5% over its 10% limit) and passed built again alone
  (6.9%). test/lsp.test.mts (17), each against the stand-in server
  (node, its behaviour chosen by its argv) unless named, every test starting with no child left:
  - `eglot` returns with the session `starting`; the argv, the root as cwd, no output bound or timeout; then
    `running` with the server's capabilities, `ready` in the echo area; initialize's `rootUri`, `rootPath`,
    workspace folder, null `processId` and UTF-16 for a root `one two #3 %20 é`; `workspace/configuration`
    answered `[null,null]`; the error output kept; a second buffer of the root on the same process (`already
    running`), another root and another server one process each (3); `eglot-stderr-buffer`.
  - `eglot-shutdown`: shutdown, then exit, the child's code 0, the buffer without a server at once, a second
    `eglot-shutdown` a user-error; `shutdown-all` of two servers within 1.5 s, no child left.
  - A server that ignores exit, and one that answers nothing after initialize: KILLed within the bounds, shutdown
    waited for only when not answered.
  - Ending after each initialize with 3 starts again allowed: 4 processes, `failed`, the message, nothing started
    in the time after; `eglot` starts it again with the count at 0.
  - The delays at 100 ms: gaps of at least 100, 200 and 400 ms between the 4 starts; a wait on it rejected when
    it gives up.
  - A crash once: started again, initialized again by a new process; KILLed after a healthy run, the count starts
    again.
  - A broken Content-Length: the child killed, started again, given up with the framing's reason; an unanswered
    initialize (1.5 s): given up, the child killed.
  - Idle stop at 150 ms: the last buffer killed, another attached in time keeps the session; killed again, it is
    shut down (shutdown, exit) only after its time.
  - `eglot-reconnect`: refused while the image replays with the server left running; then a new process, both
    buffers on it.
  - `eglot-reconnect` racing `eglot` in the root's other buffer, and two reconnects at once: one session, both
    buffers on it, one process, none left after `shutdown-all` (fails with reconnect making its session
    unconditionally: two processes, one in no session, still running after `shutdown-all`).
  - A buffer killed while `eglot-reconnect` waits for the old server, idle at 150 ms: the new session holds only
    the root's other buffer, and stops (shutdown, exit) after that one is killed too; then the root's only buffer
    killed while a reconnect waits: the new session has no buffer and stops after its time, none left (fails with
    the buffers attached unchecked: the dead buffer stays on the session and it runs on).
  - `Ed.lsp.shutdownAll` (as quitting calls it), and in a second test `eglot-shutdown-all`, run while
    `eglot-reconnect` waits for the old server: no spawn after it, no child, no session, the buffer on none, the
    old server's log `initialize, initialized, answer, shutdown, exit`, the message; then `eglot` starts a server
    (both fail without the count: the reconnect starts a server after the shutdown-all, the buffer attached to it,
    still running).
  - The refusals, nothing spawned: `eglot` while the image replays; two declarations there, evaluated as a served
    frame evaluates edwind's init.scm, skipped with the message (the declaration before kept) and the form after
    them run, a web frame, no `host.proc`, a buffer with no file, a shared buffer, a mode with no server; a missing
    program a `process-error` with no session kept; the declaration's own refusals, each an `lsp-error` (fails with
    scm/lsp.scm's `error`: a plain `error` condition).
  - A session started again keeps its argv after the server is declared again.
  - nil: initialize gives `definitionProvider`, a KILL started again with a new process, shutdown and exit end it
    with code 0.
  - A program gone from PATH after a healthy run: each start again refused, given up after the bound (fails with
    the `started` reset before a start again taken out: it retried forever).
  - In the built program (`tests/terminal.rs`, `quitting_shuts_the_language_servers_down`): `edwin -f eglot
    proj/x.nix` with the server declared in init.scm, `:q`, the server's log `initialize, initialized, shutdown,
    exit` and its process ended.

## Document sync and eglot-mode (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-frame-docs`, on lsp-sessions; owner decision 2: the client
in the frame, the other LSP details the plan's defaults): didOpen, didChange (incremental), didSave and didClose;
eglot-mode turns on per language when a server is configured; proved by edwin-lsp: the server's text equals the
buffer's after random edits. Risk named: UTF-16 positions.

- **`src/lsp.ts`** holds it, beside the sessions (no new file); scm/lsp.scm's comments and
  `define-language-server`'s docstring say what a declaration now does. `Ed.lsp` gains `flush(b)` and
  `languageId(mode)`, and `timing.change`.
- **eglot-mode** (`eglot-enabled`, a buffer's minor mode) is the buffer's attachment to a session: on, the
  buffer is a document its server is told of; off (`M-x eglot-mode` again, or the session shut down), it is not.
  `M-x eglot` turns it on in the current buffer, as before starting the server when none runs there.
  **Per language, by itself:** `find-file-hook` and `after-change-major-mode-hook` run `lsp--ensure`, which
  turns eglot-mode on in a buffer whose major mode has a declared server, starting the server for the file's
  project, and off when its new mode has none (or another server, which it then goes to). It does nothing,
  and says nothing, where no server can start: no server for the mode, no file, a shared buffer or a file of
  edwind's, a web frame, edwind's Node host, and the image's replay (`Ed.proc.refusal()`); a start that fails
  (the program missing from PATH) says `eglot: WHY` and the visit goes on. Turning eglot-mode on by hand
  where no server can start signals as `eglot` does (`lsp-error`, `process-error`) and leaves it off.
- **What is told follows the server's `textDocumentSync`.** A number is the change kind, with opening,
  closing and saving told (saves without the text), as VS Code's client takes it; an object says each
  (`openClose`, `change`, `save` true or `{includeText}`); none, or `openClose` not true, tells nothing about
  documents. The client says `textDocument.synchronization.didSave` in initialize.
- **didOpen** is sent once the server is initialized: for every buffer of the session when it becomes ready
  (so again for each start again after a crash, and after `eglot-reconnect`, the new process knowing nothing),
  and at once for a buffer attached while it runs. It carries the file's URI (`Ed.lsp.uri`), the languageId (the
  mode's name less `-mode`, but `cpp`, `javascript`, `typescriptreact` and `shellscript` for c++-, js-, tsx- and
  sh-mode), the buffer's version (`b.ver`) and its text. Edits made before the server is ready, or while it is
  down, are in that text: nothing is sent to a server that is not running.
- **didChange** goes `timing.change` (500 ms, eglot's `eglot-send-changes-idle-time`) after the first edit
  since the last one sent (`hooks.edited` only starts a timer: no work per key), or at once by
  `Ed.lsp.flush(b)`, which a save, a close and the requests of later packages call first. Each document keeps
  the text its server holds; the change is the one range of that text between the common prefix and suffix of
  it and the buffer's, with the buffer's text there (incremental), or the whole text. So every edit since the
  last one sent (undo, a whole-text replacement, a reverted file, an edit log trimmed or forgotten) is one
  change, and it is right by construction rather than by replaying the edit log. The version is `b.ver`, which
  only grows; edits that come back to the text the server holds send nothing.
- **Positions** are LSP's default and the only encoding the client offers (lsp-sessions): a line is counted at
  each `\n`, `\r\n` and lone `\r`, the character in UTF-16 units from the line's start, which is what a
  JavaScript string counts. A range's end is never put between the halves of a surrogate pair nor between a
  `\r` and its `\n`: such a point moves out (the start back, the end on), the range growing by that unit.
- **didSave** after a save (`hooks.wrote`), the pending change sent first, with the text when the server asks
  for it. **write-file to another name** closes the old URI's document and opens the new one, in the session of
  the new file's project when that is another (started if none runs there). A file or mode found changed at a
  flush (set with no hook run) does the same but starts no server, since a flush also runs from a timer after
  edits that may be the image's: it uses the session kept for the new server and root, else turns eglot-mode off.
  While no process may start (the image's replay, a web frame, edwind) the hooks change nothing.
- **didClose** when eglot-mode is turned off, when the buffer is killed (`kill-buffer-hook`), and when its mode
  changes to one another server serves or none does. A session shut down sends none: the server is told
  `shutdown` and `exit`, and its buffers' eglot-mode is off.
- **Choices**, each reversible:
  - Auto-start (decision 2's "auto-start trust per project", the plan's default, which is the owner's Emacs
    `eglot-ensure` on his languages): a server starts in any project whose file is visited once a server is
    declared for the file's mode, with no per-project trust question, as eglot-ensure starts it. A server may run
    the project's code (rust-analyzer's build scripts and proc macros, nixd's flake evaluation, gopls's `go list`):
    visiting a file in an untrusted checkout runs it, as it does in Emacs. Not declaring a server for a mode
    keeps it off there; there is no per-project switch.
  - One change per didChange computed from the server's copy, not one per logged edit: simpler, and right
    when the log is trimmed; it costs a copy of the text per document and a linear scan per change sent, off
    the key path.
  - Version is the buffer's `ver`, not a counter per document.
- **Differences from eglot:** `M-x eglot` turns eglot-mode on in the current buffer only, not in every buffer
  of the project and mode; another buffer turns on when it is visited, or by `M-x eglot` there. eglot-mode's
  hook is not run when it turns on by itself. There is no `eglot-managed-mode` lighter or mode-line indicator.
  `willSave` and `willSaveWaitUntil` are not sent. A buffer whose server needs `openClose` false (rare) gets no
  documents at all, where eglot sends them anyway.
- **Not in it:** any request about a document (definition, hover, completion: the later packages, which call
  `Ed.lsp.flush` first); diagnostics; settings; direnv's environment; watched files.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-lsp` (37 passed, 0 failed:
  test/lsp-rpc.test.mts's 10, test/lsp.test.mts's 17 and test/lsp-docs.test.mts's 10, nil from nixpkgs run in the
  sandbox, not skipped), `edwin-typecheck`, `edwin-headless` (21), `edwin-native` (31), `edwin-prog` (65),
  `edwin-compile` (39), `edwin-proc` (13), `edit-lockdown` (6) and `edit-security` (21), since src/lsp.ts also
  loads in edwind, where every hook here does nothing (no process may start there); `nix build .#edwin` (unit 32
  and 2 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 37); `nix flake check path:$PWD` on the final
  code: every check passed but edwin-proc (envFor's timeout case) and edit-crash (a SIGKILL round), timing
  checks on a loaded host, each built again alone and passed (13 of 13, 7 of 7). A run before it (on a load of 15
  to 30) failed edwin-typecheck, on the suite's own types (fixed), and the timing checks edwin-bench (the shadow
  stack 14.1% over its 10% limit) and edwin-prog (the bracket guard's 2 ms keystroke budget, a median of 5.2 ms):
  on the final code both were built alone and passed (4.5%; 65 of 65, that median 0.7 ms), and the flake check
  took them from the store. test/lsp.test.mts's method logs now hold the didOpen its
  stand-in (sync 1) is sent. test/lsp-docs.test.mts (10), against a stand-in server (node) that keeps its own copy of each
  document: it applies the changes with its own code (lines split at `\n`, `\r\n` and a lone `\r`, UTF-16
  characters, a position past its line's end, a document opened twice, a change or close of one not open and a
  version not above the last each logged as an error, and none may be), and answers `fake/text` with what it holds:
  - Visiting `a.fake` in a project `open é #1`: eglot-mode on at once, the server started by the visit; an edit
    before it is ready is in the didOpen; uri (`/open%20%C3%A9%20%231/a.fake`), languageId `fake`, version,
    text; no didChange after it; the initialize's `synchronization`; languageIds of c++-, tsx- and nix-mode.
  - Known answers (incremental): after `a😀` (3 units), the emoji deleted (2 units), `😀` to `😁` (the same high
    surrogate: the range takes the pair), the lines after a `\r\n` and after a lone `\r`, after a combining mark,
    a character typed between `\r` and `\n` (the range `\rW\n` from before the `\r` to the next line), the three
    deleted (the lone `\r` and the `\n` two line ends); two edits within `timing.change` one didChange, sent only
    once the time has passed. (Each of these mutations of src/lsp.ts fails it, and fails the incremental run
    below: counting `\n` alone as a line end, no move of a range's start out of a pair or a `\r\n`, no move of
    its end.)
  - fast-check, incremental (`{openClose, change: 2, save: {includeText}}`) and whole-text (`1`) sync, 60 runs
    each (LSP_DOC_RUNS; passed at 400 too, outside the sandbox) of up to 25 operations from a random text: inserts, deletes
    and replacements at random places of pieces with `é`, a combining mark, `😀`, `𝄞`, CJK, `\n`, `\r\n`, a
    lone `\r` and a tab, the whole text set, undo and redo (each edit an undo step, as a command makes one; about
    15 to 25 of them in 60 runs, at least one asserted), the edit log forgotten,
    flushes and saves, the changes sent by the idle timer in some runs and by a flush in the rest: the
    server's text is the buffer's after each run; one range (or the whole text) per didChange; saves told, with
    the text or without as asked; no error from the server.
  - save-buffer: the pending didChange then didSave (no text for `save: true`); write-file into a subdirectory:
    didClose of the old URI, didOpen of the new, one session; to another project: its own session, the text
    held there.
  - eglot-mode off: didClose, no session; on again: didOpen of the text edited meanwhile, on the same session;
    a mode another server serves: closed on the first, opened on the second with its languageId; fundamental-mode:
    closed, off, and `eglot-mode` there an `lsp-error` that leaves it off; the mode set with no hook (as a form
    of the image's might) to one whose server has no session: the next flush closes it, eglot-mode off, nothing
    started; a kill: didClose, the session without buffers.
  - A crash after the first didOpen (started again after 100 ms): an edit while it is down, a flush that sends
    nothing; the new process's didOpen holds the edit, no didChange to the dead one, later edits held.
  - No textDocumentSync: nothing about documents (initialize, initialized, shutdown, exit); `{openClose: true}`
    alone: the didOpen, no change, no save; `eglot-shutdown`: eglot-mode off, no didClose.
  - Not turned on by itself: a file whose mode has no server, a buffer with no file, a visit while the image
    replays (no spawn, no error), a web frame, no `host.proc`; a missing program said as `eglot: ...`, the visit
    done.
  - nil from nixpkgs: a file visited (eglot-mode on by itself), a comment of astral characters put first, `x`
    renamed `yy` at both places, its use put behind `/* 😀😀 */`; nil's definition of the use, asked at UTF-16
    units, is the binding at line 2, character 2.
  - The built program's `quitting_shuts_the_language_servers_down` (tests/terminal.rs) is unchanged: its
    stand-in answers no `textDocumentSync`, so its log is still `initialize, initialized, shutdown, exit`.

## Definition, references and implementation (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-xref`, on lsp-frame-docs; owner decision 2: the client in
the frame, the other LSP details the plan's defaults): gd, gr and friends through the server, with a results
buffer and jump back; proved by edwin-lsp.

- **`src/lsp.ts`** holds it, beside the sessions and documents (no new file); the keys are in `scm/evil.scm` and
  `scm/emacs.scm`; `Ed.lsp.timing` gains `request` (10 s).
- **The commands**, each asking the current buffer's server about point: `xref-find-definitions`
  (`textDocument/definition`), `xref-find-references` (`textDocument/references`, with `includeDeclaration`),
  `eglot-find-implementation`, `eglot-find-typeDefinition` and `eglot-find-declaration`. The buffer's pending
  change is sent first (`flush`), and the position is UTF-16 units of the text the server holds. initialize now
  says `definition`, `declaration`, `typeDefinition` and `implementation` with `linkSupport`, and `references`.
- **Keys.** Normal state, while eglot-mode is on (its Evil minor map, so `g r` of dired, git's buffers and
  `*compilation*` is untouched and a buffer with no server has neither): `g d` definitions, `g r` references.
  `C-t` in Normal state (Evil's `pop-tag-mark`) and `M-,` go back; `M-.` and `M-?` are global, as in Emacs.
  `eglot-find-implementation`, `-typeDefinition` and `-declaration` have no key, as in the Emacs config: `M-x`.
- **The answer** may be null, a Location, or a list of Locations or LocationLinks; a link goes to its
  `targetSelectionRange`, else its `targetRange`. Only `file:` URIs with no host (or `localhost`) are places; a
  place of another scheme (`jdt:`, `untitled:`) or a malformed escape is left out, and an answer of only such
  places says `No definitions in a file: the server names N elsewhere`. An item of another shape, a negative or
  fractional position and a place given twice are left out; at most 5000 places are kept. None left: `No
  definitions found` (or references, implementations...). A server whose capabilities lack the method is not
  asked: `NAME gives no implementations`. No server for the buffer: `No language server for this buffer (M-x
  eglot starts one)`. An error answer is signalled as lsp-rpc gives it (`lsp-error`).
- **One place, of a definition's kind** (definition, implementation, type definition, declaration), is visited in
  the selected window: its file (`find-file`), point at its position, counted as the server counts (lines at `\n`,
  `\r\n` and a lone `\r`, UTF-16 units, a character past the line's end its end, one between the halves of a pair
  the pair's start). A file that is not there says `PATH: no such file` and records nothing.
- **References, and several places of any kind**, go to `*xref*` (`xref-mode`, under special-mode: Motion state,
  read-only, q and SPC as there), shown and selected in another window: for each file, in the order the server
  first names it, a heading (its path from the project root, else with `~`), then a row per place by line,
  `LINE: TEXT`, the text of that line trimmed and cut at 200 characters. The text is a visiting buffer's, else
  the file's read with a bound (`host.files.read(path, 4 MiB)`: the desktop program reads only a regular file up to
  it), else none: a FIFO, a device or a large file a server names is never read, and once the files read for one
  list come to 16 MiB the rest are not read. Each file's rows are found in one pass over its text. The echo area says `N references`.
  `RET` (`xref-goto-xref`) visits the row's place in another window (one not showing `*xref*`, a split when there
  is none) and selects it; `o` (`xref-show-location-at-point`) shows it there and stays in `*xref*`; both also in
  Emacs state (`xref-mode-map`). On a heading: `No reference here`. The rows are the error list too
  (`next-error-set-list!` with UTF-16 columns), so `M-g n`, `M-g p` and `:cn` step through them.
- **Jump back.** Each find that found something first records point (a marker, so later edits move it) in one
  history (src/lsp.ts's, for every window it serves), the newest last, at most 50; `xref-go-back` returns to the newest, in its buffer, and
  forgets it; a place in a killed buffer is skipped; with none left, `At the start of the xref history`. A visit
  from `*xref*` records nothing more: back goes to where the list was asked for. The find also records point in
  the buffer's jump list, so `C-o` comes back within one file as before.
- **Waiting.** The command loop holds every key while a find waits, so each wait is quittable (`EdPool.interruptible`:
  C-g quits, cancelling the request, which sends `$/cancelRequest`) and bounded by `timing.request`: a server not
  yet initialized is waited for that long (then `NAME in ROOT: not ready after 10 s`), and its answer that long
  (the request's own timeout, which also cancels it). After the wait, nothing moves if the buffer was killed or
  is no longer current.
- **Choices**, each reversible:
  - `g d` and `g r` only where eglot-mode is on, not globally: Vim's own `gd` (the first match in the buffer) is
    not built, and a buffer with no server has no `g d` (as the owner's Emacs, where it fell to xref's other
    backends, which Edwin has not). The bindings follow evil (`gd`, `C-t`) and evil-collection's find-usages
    binding (`gr`) as remembered; evil-collection's source is not on this host to check.
  - A single reference is listed rather than visited (Emacs's references show the buffer too).
  - A visit converts the position itself rather than through `visit-location`, which counts lines at `\n` only;
    `M-g n` from `*xref*` goes through `visit-location`, so in a file with a lone `\r` its line can differ.
- **Differences from Emacs's xref and eglot:** no identifier prompt (`C-u M-.`), no `xref-go-forward`
  (`C-M-,`), no `xref-find-apropos`; `*xref*` has no `n`/`p` show-and-move, `C-j`/`C-k`, group motions, `g r`
  revert or faces, and is not editable (no `xref-query-replace-in-results`). The history is one for all windows, not a
  window's. `g d` is not bound in Visual state.
- **Not in it:** hover, signature help (lsp-eldoc); symbols (lsp-symbols); a `jdt:`-style URI's contents.
- **Checked by**, on ex44 (the build host): `nix build .#checks.x86_64-linux.edwin-lsp` (47 passed, 0 failed:
  test/lsp-rpc.test.mts 10, test/lsp.test.mts 17, test/lsp-docs.test.mts 10, test/lsp-xref.test.mts 10, nil from
  nixpkgs run in the sandbox, not skipped), `edwin-typecheck`, `edwin-headless` (21), `edwin-scheme` (38) and `nix build .#edwin` (unit 33 passed and 2 ignored, gui 5 and 1, terminal 37), on the final tree; `edit-lockdown` (6), `edit-security` (21), `edwin-compile` (39), `edwin-prog` (65) and `nix flake check path:$PWD` (all passed) on the tree before the one-pass rows, the 16 MiB total and the added assertions. Two waits added to the
  earlier suites, which read a stand-in's log right after the session's state changed and failed now and then
  once four suites ran at once (`a crash once` in test/lsp.test.mts and `a crash:` in test/lsp-docs.test.mts
  now wait for the line), and test/lsp-docs.test.mts's initialize assertion checks `synchronization` alone.
  test/lsp-xref.test.mts (10), against a stand-in (node) that answers each request with what the test wrote for
  its method (a result, an error, or nothing), logs each message and keeps each document's text, so a request's
  position is checked against the text the server holds:
  - initialize's capabilities for the five methods.
  - `g g` and `g U U` still work in a buffer with eglot-mode on; `g d` after an edit not yet sent: the didChange first, the position after `😀` in UTF-16 units, the place in
    another file on line 3 past `\n` and a lone `\r`, after two astral characters; `C-t` back; again and back by
    `M-,`; `C-t` once more: the history is empty.
  - In one buffer: `C-o` comes back; a LocationLink's `targetSelectionRange`, and its `targetRange` without one.
  - `g r`: `includeDeclaration`; `*xref*`'s text exactly (files in the server's order, rows by line, a place given
    twice once, a CRLF file's line, a file out of the project with `~`, a `jdt:` place, a malformed item, a
    negative line and a null left out), `6 references`, the files not open read once each with the bound; `RET`
    on the third row visits it in the other window, `*xref*` still shown; `o` shows a row, `*xref*` still
    selected; `RET` on a heading; `M-g n` the first row, `M-g n M-g p` back to it; `RET` in Emacs state visits a row; `C-t` to where
    `g r` was typed.
  - A single reference listed; two definitions listed, one in a file over 4 MiB and one in a directory, both rows
    with no text; `RET` visits the first.
  - null, `[]`, an `untitled:` place, a malformed escape, an error answer, a file not there and a capability
    missing (not asked) each say so; nothing moved, nothing recorded; a buffer with no server: `M-.` says so.
  - implementation, type definition and declaration by `M-x`; a character between the halves of `𝄞` goes to its
    start; `C-t` twice.
  - C-g while the server does not answer: `Quit`, `$/cancelRequest` sent, the loop free; `timing.request` at
    200 ms: the request times out and is cancelled; keys work after; a server that never answers initialize:
    `slow in ...: not ready after 0.2 s`.
  - `xref-go-back` skips the place of a killed buffer.
  - nil from nixpkgs: `g d` on a use behind a comment of `𝄞` goes to the binding (line 2, character 2), `C-t`
    back, `g r` lists both uses (nil leaves the binding out though asked to include it).
  - These mutations of src/lsp.ts each fail the suite: `\r\n` counted as two line ends, no move out of a
    surrogate pair, no `includeDeclaration`, a link's `targetRange` taken over its `targetSelectionRange`.

## Hover and signature help (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-eldoc`, on lsp-xref; owner decision 2: the client in the
frame, the other LSP details the plan's defaults): signature while typing, hover on K; proved by edwin-lsp and
requests cancelled on movement.

- **`src/lsp.ts`** holds it, beside the cross references (no new file); the key is in `scm/evil.scm`;
  `Ed.lsp.timing` gains `eldoc` (300 ms). The cross references' wait (ready, flush, capability, answer) is one
  helper now, `askAt`, which `eldoc` uses too. initialize now also says `hover` (`contentFormat` plaintext, then
  markdown) and `signatureHelp` (the same formats for documentation, `labelOffsets`, `activeParameterSupport`).
- **Hover.** `eldoc` (`K` in Normal state while eglot-mode is on, its Evil minor map, so `K` stays `evil-lookup`
  in Scheme and in every buffer with no server; `M-x eldoc` elsewhere and in Emacs state) asks
  `textDocument/hover` at point and shows the answer in the echo area, not in `*Messages*`. It waits as the
  finds do: the pending change sent first, the position in UTF-16 units, C-g quits (sending `$/cancelRequest`),
  `timing.request` (10 s) bounds the wait for a starting server and for the answer. The contents may be a
  MarkupContent, a MarkedString (a string or `{language, value}`) or a list of them (joined by a blank line). The
  text is cut at 4096 characters (`…`), line ends made `\n`, every other control character (ESC above all: a
  terminal frame draws the echo area) a blank, Markdown's fence lines (```` ``` ````, `~~~`) left out, a run of
  blank lines one, then trimmed. None left, or a null answer: `No documentation here`. A server whose
  capabilities lack `hoverProvider` is not asked: `NAME gives no hover documentation`. The next key clears it,
  as any message. Nothing is shown if the buffer was killed, is no longer current, or point or the text changed
  while it waited.
- **Signatures while typing.** After each command (H.postCommand; it compares only the buffer, point and the
  buffer's version, never the text), in a buffer that is being typed in (Insert, Replace or Emacs state; any
  without Evil) whose server runs and gives `signatureHelpProvider`: once point or the text changed since the
  last request, a timer of `timing.eldoc` starts; a command before it runs out that moves point or edits starts
  it again, so a run of keys gives one request. When it runs out with point where it was, the pending change is
  sent (flush) and `textDocument/signatureHelp` asked at point, bounded by `timing.request`. There is at most one
  such request: a command that moves point, edits, changes buffer or leaves those states cancels it (the
  timer, or the request, which sends `$/cancelRequest`); its answer, should it still come, is dropped.
- **What it shows**: the active signature (`activeSignature`, else the first) as one line, whitespace runs one
  blank, control characters blanked, cut at 500 characters, its active parameter (the signature's own
  `activeParameter`, else the answer's) between `‹` and `›`: a parameter label of `[start, end]` is that span of
  the signature's label in UTF-16 units (ignored when it lies outside), a string label its first occurrence
  after the label's first `(`. No signatures, or a malformed answer: nothing, and the signature shown before is
  cleared. It is written only while the echo area holds nothing of anyone else's: empty, an Evil state's
  `-- INSERT --`, or the signature shown before; never over the minibuffer, a prompt, an isearch or a message.
  As each key clears the echo area, a command that leaves it empty shows the last signature again (in the same
  buffer, still typing) until the next answer replaces or clears it.
- **Choices**, each reversible:
  - Hover only on K, not on idle as Emacs's eldoc does: the package asks hover on K, and asking the server for
    both on every pause doubles the traffic. K waits as the finds do (the loop holds keys; C-g quits), so it is
    "cancelled on movement" by C-g alone; the signature request is the one that runs in the background and is
    cancelled when point moves.
  - Signatures only while typing (Insert, Replace, Emacs state), not in Normal state as Emacs shows them on
    any idle.
  - 300 ms, not eldoc's 0.5 s idle delay, so a signature comes while typing; trigger characters are not used
    (no immediate request after `(`) and no `SignatureHelpContext` is sent (none is offered in initialize).
  - The active parameter marked by `‹ ›` in plain text: the echo area draws one face.
  - `K` where eglot-mode is on replaces `evil-lookup` (which only knows Scheme names) there, as
    evil-collection's eglot keys bind `K` to the documentation (remembered; its source is not on this host).
- **Differences from Emacs's eldoc and eglot:** no `*eldoc*` buffer (`eldoc-doc-buffer`), so a hover longer than
  the echo area (half the frame) is clipped there; no hover or signature on idle in Normal state; no faces in the
  echo area (Emacs highlights the parameter and the signature's name); no parameter documentation or signature
  count shown; Markdown is shown as its text less the fences (no rendering); `eldoc-echo-area-use-multiline-p`
  has no counterpart (a hover may use several lines, a signature one).
- **Not in it:** diagnostics in the echo area (lsp-diagnostics); `eldoc-box` (declined in the plan); a hover in
  a web frame or edwind (no processes there, so no server).
- **Checked by**, on ex44 (the build host), on the final tree: `nix build .#checks.x86_64-linux.edwin-lsp` (57 passed,
  0 failed: test/lsp-rpc.test.mts 10, test/lsp.test.mts 17, test/lsp-docs.test.mts 10, test/lsp-xref.test.mts 10,
  test/lsp-eldoc.test.mts 10, nil from nixpkgs run in the sandbox, not skipped), `edwin-typecheck`, `nix build
  .#edwin` (unit 35 passed and 2 ignored, gui 5 and 1, terminal 37) and `nix flake check --keep-going path:$PWD`
  (all passed, among them `edwin-headless` 21, `edwin-scheme` 38, `edit-lockdown` 6, `edit-security` 21 and
  `edwin-prog` 65). Twice a flake check failed only `edwin-prog`'s timing tests (the 2 ms bracket-guard budget at
  2.5 and 2.6 ms, and the glob cost bound) at a load average of 17 to 21; rebuilt alone at a load under 4 it passed
  (65), and the flake check after it passed. The suite's waits are wide (a 1 s debounce for the run of keys, a 2 s
  delayed answer for the cancel): six runs of the five suites, three at once at a load of 13, passed it each time.
  test/lsp-eldoc.test.mts (10), against a stand-in (node) that answers each request with what the test wrote for
  its method (a result, a result after a delay, an error, or nothing), logs each message and each request's id,
  and keeps each document's text, so a request's position is checked against the text the server holds:
  - initialize's `hover` and `signatureHelp` capabilities.
  - `K` after an edit not yet sent: one didChange first, the position after `😀` in UTF-16 units, the Markdown
    hover's fences left out and its blank lines one, nothing in `*Messages*`, the next key clears it; a string, a
    `{language, value}`, a list, plaintext with `\r\n` and a lone `\r`, ESC, BEL and a tab blanked, 5000
    characters cut at 4096; null, `''`, `[]`, only fences and a number say `No documentation here`; an error
    answer is shown.
  - A server with no `hoverProvider`: not asked, said; in a buffer with no server `K` is `evil-lookup`.
  - `K` on a server that does not answer: C-g `Quit`, that request's id cancelled; `timing.request` at 200 ms:
    timed out and cancelled; keys work after.
  - Typing: entering Insert state asks; eight keys 20 ms apart under a 1 s debounce give one request, after
    one didChange, at point; the signature `add(a: int, ‹b: int›) -> int` from a `[12, 18]` label, not in
    `*Messages*`; after the next key it is still shown while the next request waits; a null answer clears it;
    in Normal state `h h l` asks nothing.
  - Labels: a string parameter found after `(` (`a(‹a›)`, not the name), `activeSignature` choosing the second
    and its own `activeParameter` over the answer's, an `activeSignature` and `activeParameter` out of range,
    a multi-line label with ESC, an offset past the label's end, a 600-character label cut at 500; no
    signatures, a label not a string and a string answer show nothing.
  - Cancelled on movement: `<left>` while an answer is on its way sends `$/cancelRequest` with its id, the
    answer arriving later is not shown, the new place is asked; an edit and ESC cancel the next ones; every
    request cancelled, by id.
  - The minibuffer opened while a request waits, and a message shown, are left as they are when its answer
    comes.
  - A server with no `signatureHelpProvider` is never asked while typing; a session shut down while a request
    waits leaves nothing shown, its child gone.
  - nil from nixpkgs: `K` on `builtins.toString` shows its documentation, no fences.
  - These mutations of src/lsp.ts each fail the suite: no cancel when point moves (only on leaving the
    state), no debounce (the timer at 0 ms), the signature not shown again after a key.

## Diagnostics (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-diagnostics`, on lsp-eldoc and proc-next-error; owner
decision 2: the client in the frame, the other LSP details the plan's defaults; decision 11: no underlines):
a diagnostics list buffer, counts in the mode line, the message at point, next and previous through next-error;
proved by edwin-lsp. Risk named: no in-text underline.

- **`src/lsp.ts`** holds it, beside hover and signature help (no new file); `scm/next-error.scm` gains
  `next-error-replace-list!`; the list's keys are in `scm/evil.scm` and `scm/emacs.scm`. `Ed.lsp` gains
  `diagnostics(b)` and `timing.diagnostics` (100 ms). initialize now also says `publishDiagnostics` with
  `versionSupport`.
- **What a server publishes** (`textDocument/publishDiagnostics`) is kept per session and file (absolute path; a
  URI of another scheme is left out), replacing that file's last publish; an empty one forgets it. Each item needs
  a range of whole non-negative numbers and a string message, else it is left out; a severity other than 1 to 4,
  or none, is an error; a range ending before its start is empty at its start; the source and code (a string or a
  number) are shown together. Messages, sources and codes have their control characters blanked (`\r\n` and a lone
  `\r` made `\n`), as hover text is. Bounds: 1000 diagnostics a file (the first 1000 of a publish), 2000 files a
  session (a publish for one more is dropped), a message cut at 2000 characters, a source and code at 100.
- **Placed in the buffer.** In the buffer attached to the session that visits the file, each diagnostic's start
  and end become positions in `buffer.temps`, so they follow the edits made after the publish until the next one
  replaces them. A publish is of the text the server holds: when the buffer has an edit it was not told of yet,
  positions after that edit move by its length (the edit taken as one change, from the common prefix and suffix),
  one inside it goes to its start (an end to its end), and at the place of a plain insertion a start goes after
  the inserted text and an end stays before it. Positions are UTF-16 units over `\n`, `\r\n` and a lone `\r`
  (one line-start index a publish), a position between the halves of a surrogate pair at the pair's start. A
  publish whose `version` is older than the one the server was last told of the buffer (its didOpen or the last
  didChange sent: an edit undone before it was sent, or a server that takes no changes, tells it nothing, so the
  document keeps that version beside the buffer's) is about text gone and is dropped; one with no version is
  taken. A buffer attached later (visiting a file the server published for, its
  document opened again) is placed from what is kept.
- **Forgotten** when the server ends (crash or start again: it publishes afresh) and when it is shut down; a buffer's
  positions are released when it stops using its server (eglot-mode off, killed, detached).
- **Mode line**: the counts of the buffer's errors, warnings and notes (information and hints are notes, as
  flymake has them) in its extra field, `E2 W1 N3`, a kind with none left out, nothing when there are none;
  counted at each publish, so a redraw only reads them.
- **At point**: after each command at top level (not in the minibuffer) the buffer's diagnostics whose range holds
  point (an empty range: the characters on either side of it, so one at a line's end shows in Normal state) are
  shown in the echo area, errors first, one `SEVERITY: MESSAGE (SOURCE)` a line, cut at 4096 characters, and again
  when a publish arrives for the current buffer. As with signatures, only while the echo area holds nothing of
  anyone else's (empty, an Evil state's tag, or these): never over the minibuffer, a prompt, an isearch or a
  message; never in `*Messages*`. A signature shown while typing comes first, and replaces it when its answer
  comes. Leaving them clears what they showed.
- **Lists.** `flymake-show-buffer-diagnostics` lists the buffer's in `*Flymake diagnostics for NAME*`, and
  `flymake-show-project-diagnostics` every file's the server published for (open or not) in `*Flymake diagnostics
  for project ROOT*`, shown and selected in another window: for each file (relative to the root when under it) a
  heading, then a row for each diagnostic, `LINE:COL  SEVERITY  MESSAGE  (SOURCE)` by place, the message on one
  line and cut at 500 characters. A placed file's rows are where its diagnostics are now; a file not visited, where
  the server put them. `flymake-diagnostics-buffer-mode` (special-mode, Motion state): RET
  (`flymake-goto-diagnostic`) visits the row's place in another window, `o` (`flymake-show-diagnostic`) shows it,
  `q` quits; *xref*'s row commands share the code. The rows become the error list (owner: the list's name), so
  `M-g n`, `M-g p`, `:cn` step through them. A publish draws the session's lists again `timing.diagnostics` after
  it (a run of publishes, one redraw), point kept on its line, and replaces the error list with
  `next-error-replace-list!` when it is still the list's: the next `M-g n` goes past the error last visited by its
  file, line and column, so fixing it does not go back to the top. A list made after a compile or a search took the
  error list leaves that list alone. After a shutdown a list says `No diagnostics: SERVER in ROOT was shut down`.
- **`next-error-replace-list! OWNER ENTRIES`** (scm/next-error.scm): replaces the list when OWNER set it, as
  `next-error-add-to-list!` adds to it; the entries grouped by file and ordered by line and column. The new place:
  the last entry of the visited error's file at or before its line and column; when that file's entries all come
  after it, the one before them; when the file has none, the start. #f, replacing nothing, for another owner.
- **Choices**, each reversible:
  - flymake's command and buffer names (`flymake-show-buffer-diagnostics`, `flymake-show-project-diagnostics`,
    `flymake-diagnostics-buffer-mode`), as the owner's Emacs used flymake inside eglot buffers (init-prog.el,
    `yath/eglot-managed-diagnostics`). No leader key: the owner's configuration binds none for flymake, so `M-x`,
    then `M-g n` and `M-g p`.
  - A stale versioned publish is dropped rather than shown at shifted places; a server publishes again for the
    version it was last sent.
  - Showing a list makes it the error list; a publish alone never does, so a compile or grep list is not taken over
    while the server works.
  - The message at point is shown at once after a command, not after eldoc's idle delay: it is a lookup in the
    buffer's placed list, with no request.
  - Counts as `E W N` letters in the mode line: Edwin's mode line draws one face, so flymake's coloured counters
    `[2 1 0]` would not say which is which.
- **Differences from Emacs's flymake and eglot:** no underlines, fringe marks or other in-text marking (Edwin has
  no overlays; plan decision 11 keeps them cut); no `flymake-goto-next-error` stepping by place in the source
  buffer (`M-g n` goes through a shown list); the list is plain text, not a tabulated list (no sorting by column, no
  header); pull diagnostics (`textDocument/diagnostic`) and `relatedInformation`, tags (unnecessary, deprecated)
  and `codeDescription` are not used; flymake's other backends (flycheck, checkers run on save) are not ported:
  diagnostics come from language servers only.
- **Not in it:** code actions on a diagnostic (lsp-code-actions); the servers' own settings (lsp-servers);
  diagnostics in a web frame or edwind (no processes there, so no server).
- **Checked by**, on ex44 (the build host), on the final tree: `nix build .#checks.x86_64-linux.edwin-lsp` (64
  passed, 0 failed: test/lsp-rpc.test.mts 10, test/lsp.test.mts 17, test/lsp-docs.test.mts 10,
  test/lsp-xref.test.mts 10, test/lsp-eldoc.test.mts 10, test/lsp-diagnostics.test.mts 7, nil from nixpkgs run in
  the sandbox, not skipped), `edwin-next-error` (13), `edwin-typecheck`, `nix build .#edwin` (unit 35 passed and 2
  ignored, gui 5 and 1, terminal 37) and `nix flake check --keep-going path:$PWD`: every check passed but two
  timing ones, `edwin-prog`'s 2 ms bracket-guard budget (2.29 ms) and `edwin-bench`'s shadow-stack bound (15.4%
  against 10%), at a load average of 5; each rebuilt alone at a load under 2 passed (`edwin-prog` 65, `edwin-bench`
  8.2%). Among the passing: `edwin-headless` 21, `edwin-scheme` 38, `edit-lockdown` 6, `edit-security` 21. An
  earlier tree (before the stale-version fix and a one-line guard in dropping diagnostics) had passed the whole
  flake check, after the same `edwin-prog` budget failed once at a load of 9 (2.53 ms).
  test/lsp-diagnostics.test.mts (7), against a stand-in (node) that publishes what the test wrote after each
  didOpen, didChange and didSave and on a test notification, with the document's version when asked:
  - initialize's `publishDiagnostics`; a publish of every shape placed after `😀` in UTF-16 units, a position inside
    the pair at its start, by place; malformed items (no range, no message, a negative line, null, a number) and
    another URI scheme left out; no severity an error; a backwards range empty; a line past the end at the end;
    ESC and BEL blanked, `\r\n` one line end; source and code joined; the mode line `E2 W4 N3`.
  - At point: two overlapping, the error first; one left as point moves on; nothing when point leaves; an empty
    range at a line's end shown from the character before it; nothing in `*Messages*`; `Quit` from C-g and the
    minibuffer left as they are.
  - Following edits: a line inserted before a publish moves both; a publish with an edit the server was not told
    of placed past it; an insertion not yet sent inside a range widens it, before and after the next publish; a
    publish of version 0 after the change dropped while the newer one is taken; an edit undone before it was sent
    (no didChange) leaves a publish of the version the server holds current; an empty publish clears them and the
    counts.
  - The buffer list's exact text, RET visiting a row in the other window, `M-g n` from its first row; the visited
    error and the one before it fixed, the list drawn again and `M-g n` going on to the next (`(1 of 2) note:
    three`); the rows following an edit not yet sent; another producer's list left alone by a later publish.
  - The project list across two files, one not visited, RET opening it at its row's place, `M-g n` reaching it.
  - Cleared: a shutdown (positions released from `buffer.temps`, no counts, the list saying it was shut down), a
    crash (forgotten until the server started again publishes), eglot-mode off; 1500 diagnostics kept as 1000, a
    3000-character message cut at 2000.
  - nil from nixpkgs: an undefined name an error at exactly its range, counted, shown at point.
  - These mutations of src/lsp.ts each fail the suite: positions not moved for an edit not yet sent (2 tests), a
    stale version not dropped, the version compared with the buffer's last flushed rather than the one the server
    was told of, a redraw not replacing the error list, the echo area written over a message (3),
    diagnostics not forgotten when the server ends.
  test/next-error.test.mts (13: 1 new): `next-error-replace-list!` with nothing visited, the visited error gone,
  still there, its file's entries all after it, its file gone; a bad entry, another owner, no owner and another
  producer's list replacing nothing.

## Workspace edits and rename (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-workspace-edit`, on lsp-diagnostics; owner decision 2: the
client in the frame, the other LSP details the plan's defaults): apply multi-file edits atomically per buffer with
undo, and rename; proved by edwin-lsp: edits across open and unopened files, a version mismatch refused. Risk
named: partial application across files.

- **`src/lsp.ts`** holds it, beside the diagnostics (no new file). initialize now also says
  `workspace.workspaceEdit` with `documentChanges` (no `resourceOperations`, `failureHandling` or
  `changeAnnotationSupport`) and `textDocument.rename` (no `prepareSupport`). `Ed.lsp` is unchanged: the edit is
  applied by a function of the file, which lsp-code-actions will call too.
- **`eglot-rename`** (`M-x`; no key, as in the owner's Emacs) reads the new name in the minibuffer (`Rename NAME
  to: `, with the identifier at point, letters, digits, `_` and `$`, already in it), then asks
  `textDocument/rename` at point as the finds ask (the pending change sent first, UTF-16 positions, C-g quits and
  cancels, `timing.request` bounds the wait for a starting server and for the answer). An empty name: `No new name
  given`. A server whose capabilities lack `renameProvider` is not asked: `NAME gives no renames`; a null answer:
  `NAME renames nothing here`; an error answer is signalled as lsp-rpc gives it. Nothing is done if the buffer was
  killed when the answer comes; if it is open but no longer current, or has left its server, the answer is dropped
  with a message (`Rename to NEW dropped: BUFFER is no longer the current buffer`), since a silent no-op after a
  wait would read as the server having found nothing. Done: `Renamed to NEW: N edits in M files (K visited for
  it), not saved`; an edit that changes nothing: `Nothing to rename: the server's edit changes nothing`.
- **The workspace edit** is its `documentChanges` when it has them (each a document, its version or null, and its
  edits), else its `changes` (edits by URI, no version). Each edit needs a range of whole non-negative numbers and a
  string `newText` (an annotated edit is taken as a plain one). At most 1000 files and 100,000 edits.
- **All of it or none of it.** Every file is checked before any buffer changes, and a refusal changes nothing: the
  echo area says `The server's edit is not applied: WHY` (a user-error), the file named from the project's root,
  with control characters blanked and cut at 200 (a terminal frame draws the echo area; a file name may hold ESC).
  In this order:
  - The edit's shape: a resource operation (`create`, `rename`, `delete`: never offered), a URI that is no
    `file:` path, a file named twice, a version that is not a number, edits that are not a list, a malformed edit,
    and the bounds.
  - Each file must be in the session's root, by its path and by its true name (a link out of the project is
    refused), and on this machine (not edwind's: a shared buffer or a path the served frame sends to edwind).
  - A file a buffer visits (by name or true name): the buffer must be writable. When it is the server's document
    there must be no edit the server was not told of (its text is the one the server holds), its text must be the
    one the server held when the rename was asked (none sent while the server worked, and not opened since: the
    text of each of the session's documents is kept, by path and true name, as the request goes out), and a
    version the edit names must be the one the server was last told of (its didOpen or the last didChange sent).
    When it is no document of this server (eglot-mode off, or another server's), the edit was made against the
    file, so the buffer must have no unsaved change, and it may name no version; was it the server's document when
    the rename was asked, its text must still be the one kept.
  - A file no buffer visits: was it the server's document when the rename was asked (its buffer killed while the
    server worked, so the disk may hold another text than the positions were computed against), it is refused:
    `FILE was closed while the server worked`. Else it must exist, and the edit may name no version of it (a
    server is never told of a file that is not open). It is then visited, only now that the rest has passed, in a buffer of its own without
    being shown: the selected window keeps its buffer, point, start and history. Visiting runs `find-file-hook`,
    so eglot-mode turns on and the server is told of the file (didOpen), as when the user visits it.
  - Then each file's edits against its buffer's text: a place past the end (a line past the last line; the
    start of the line after the last, as a whole-document edit may end, is taken as the end of the text, as eglot
    and VS Code clamp it, any later character there refused), a range ending before it starts
    and two edits that overlap are refused, and a file visited for the edit is killed again (with its didClose),
    so a refusal leaves no buffer it opened. A file that could not be visited (a directory, unreadable) is refused
    the same way.
- **Applied.** Positions are UTF-16 units over `\n`, `\r\n` and a lone `\r`, a character past its line's end that
  end, one between the halves of a pair the pair's start, as the diagnostics place them. A buffer's edits are one
  `applyOps` batch, from the last place to the first, so each range is of the text the server saw; edits at one
  place go insertions first, in the server's order, then the replacement there. Each edit is cut to what it changes
  (the text it keeps at both ends, never splitting a pair or a `\r\n`), so renaming `thing` to `thingTwo` inserts
  `Two` and point inside the name stays where it was. Each buffer's part is one undo step: the current buffer's is
  the command's (as any command's edit), every other buffer gets a step of its own pushed before its batch (as
  auto-revert does). The buffers are modified and left unsaved; their server is told of the change as of any edit
  (didChange after `timing.change`).
- **One turn of the loop.** The check and the apply are synchronous, so nothing changes between them. Visiting a
  file asks every open buffer's true name (`Ed.visit`'s same-file check), so visiting n files asked n²/2 (502,500
  for 1000, 2 s on ex44): while an edit is checked and applied each path's true name is asked of the disk once and
  kept (the host's `truename` wrapped, put back after), so 1000 files visited ask 1001, holding the loop 6 to 119
  ms on ex44. The bound stays 1000 files.
- **Choices**, each reversible:
  - Files not open are visited and left unsaved, as eglot does, rather than written as `*grep*`'s editing writes
    them: so each has its undo step and nothing reaches the disk until the user saves (`:wa` saves them all).
  - Files only in the project: a server that names a file elsewhere (a library, another checkout) is refused,
    the whole edit with it. Visiting a file starts the server its mode has for its project, and a server may run
    the project's code (lsp-frame-docs), so an edit outside the root could start one in a checkout the user never
    opened.
  - No `prepareRename`: the name read is the identifier at point by a pattern of letters, digits, `_` and `$`
    (Edwin's `thing-at-point` takes Lisp's symbol characters, `.` and `-` among them, which would read `pkgs.foo`
    whole); a place the server cannot rename is said by its error answer, after the name is read.
  - A refused edit is refused whole, not applied to the files that pass: the plan's risk is partial application.
  - A version the edit names must match exactly, and a buffer edited while the server worked is refused even with
    no version named (nil sends `changes`, which has none): its change not sent yet, or sent while the request was
    out (an idle timer's flush, auto-revert, a process filter), since positions of another text would land in the
    wrong place. The text kept as the request goes out is compared, not the version, so a document changed and
    changed back before a flush is not refused.
- **Differences from eglot:** no `eglot-confirm-server-edits` prompt or diff preview (the rename is applied, then
  shown by the buffers, unsaved, and undone by `u` in each); no files created, renamed or deleted (eglot does them
  when a server sends them); no `prepareRename` placeholder; no change annotations; the name's minibuffer starts
  with the identifier rather than offering it as the default. The server's own `workspace/applyEdit` request was not
  answered here (lsp-rpc's `-32601`); lsp-code-actions answers it, applying it only while a command the user let
  the server run waits ("Code actions").
- **Not in it:** code actions and their commands (lsp-code-actions); `workspace/applyEdit`; renaming files;
  saving the edited buffers; a web frame or edwind (no processes there, so no server).
- **Checked by**, on ex44 (the build host), on the final tree (on se-match-nonlisp): `edwin-lsp` (75: 11 new; nil
  from nixpkgs run in it) and `edwin-typecheck`; `nix flake check` (every check passed), among them `edit-lockdown`
  (6) and `edit-security` (21), since src/lsp.ts loads in edwind, `edwin-prog` (65), and `.#edwin`'s cargo tests
  (unit 41 and 3 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 37 and 1 ignored). Two keystroke
  budgets failed under the flake check's own parallel builds and passed rebuilt alone: `edwin-structural`'s 2 ms
  `%` (4.45 ms at load average 11.5) and `edwin-prog`'s 2 ms bracket guard (load average 30); the flake check then
  passed with `--max-jobs 1`. The race tests were also run against the code with their checks taken
  out: with the comparison of the text kept at the request gone, `Renamed to thingTwo: 2 edits in 2 files, not
  saved` where the refusal was expected; with the refusal of a document closed while the server worked gone,
  `Renamed to thingTwo: 2 edits in 2 files (1 visited for it), not saved`, the file visited afresh and the
  server's positions applied to text it never held (review finding, second run); with the refusal of a document
  not held at the request but opened since gone, `Renamed to thingTwo: 2 edits in 2 files, not saved` (review
  finding, third run).
  test/lsp-rename.test.mts (11), against a stand-in (node) that answers `textDocument/rename` with what the test
  wrote (a version of `@` given back as the one it was last told of that document, `@-1` one less, filled when
  asked; a `delay` sends the answer that much later), logs each message and keeps each document's text and
  version:
  - initialize's `workspaceEdit` and `rename`.
  - Across three files, two open (one current, one not shown) and one not open, as `documentChanges` with versions
    for the open ones and null for the other: an edit of the current buffer not yet sent goes first; the prompt
    `Rename thing to: ` holds `thing`, `Two` typed makes `thingTwo`, asked at UTF-16 position 7; every file's text
    after, the third's with `😀`, `\r\n`, a lone `\r` and `𝄞`; `7 edits in 3 files (1 visited for it), not saved`;
    point inside the name kept; the visited file not shown and the window's history as it was; all three modified,
    none written; the visited file attached and told (didOpen of the file's text, then a didChange); `u` in the
    current buffer undoes the rename and a second `u` the earlier edit; `u` in each other buffer undoes its part,
    unmodified again, and nothing before it.
  - Refused with every buffer as it was and no buffer left open: a version one less than the server's, a version
    never sent, an open buffer with an edit not sent, a buffer the server does not hold (eglot-mode off) with an
    unsaved change under `changes`, an edit past the last line of the fourth file after the third was visited for
    it (visited, told, closed again); then the same edit with the versions right applied whole, `4 edits in 4
    files (2 visited for it)`.
  - A change sent while the server worked: the stand-in answers 400 ms late with `changes` (no version) for two
    open files; while it waits the other buffer is edited and flushed (its didChange logged after the request):
    refused, `b.fake has changed since the server made the edit`, both buffers as they were then and no buffer
    left; with the edit taken back and sent, the same late answer applied, `2 edits in 2 files`.
  - A document closed while the server worked: `b.fake` open with `XX` inserted and sent (the server holds
    `XXthing`, the disk `thing`), the answer 400 ms late with an edit of `b.fake` at the server's positions; while
    it waits the buffer is killed (its changes thrown away): refused, `b.fake was closed while the server worked`,
    the other buffer unchanged, `b.fake` not visited for it and the file as it was. Then the buffer killed and the
    file visited again with the same `XX` inserted and sent before the answer (1500 ms late) comes: applied,
    `XXthingTwo`.
  - A file opened since the rename was asked: `a.fake` open, `c.fake` not open, both `thing` on disk, the answer
    1500 ms late with `changes` editing both; while it waits `c.fake` is visited, `XX` inserted and sent, and
    `a.fake` made current again: refused, `c.fake has changed since the server made the edit`, `a.fake` unchanged,
    `c.fake`'s buffer `XXthing` and the file as it was.
  - The buffer switched while the server worked: the answer dropped, `Rename to thingTwo dropped: NAME is no
    longer the current buffer`, nothing changed in either buffer.
  - Refused, each saying why: a create, a rename, an `untitled:` URI, a file outside the project, one inside it
    through a link to outside, a missing file, a directory, a backwards range, overlapping edits, a file twice
    (documentChanges taken over changes), an edit with no `newText`, a negative character, edits that are not a list,
    a version of a file not open, an answer that is not an object, a file name with ESC and BEL and a `kind` with
    ESC and a newline (shown blanked), a read-only buffer; no control character in any refusal.
  - Order: three renames on one line given out of order, and on the next line an insert, a replacement and an insert
    at its start, giving `barbaz(barbaz, barbaz)` and `ABE`, `6 edits in 1 file`, one undo step; an edit that
    changes nothing leaves the buffer unmodified; a whole-document edit ending at the start of the line after the
    last applied (and undone), one ending a character later refused; a null answer, an error answer, an empty name, a server with no
    `renameProvider` (not asked).
  - nil from nixpkgs: `x` renamed `yy` in a let behind `/* 𝄞 */` (nil answers `changes`, no version), the three
    places, one undo step.
  - These mutations of src/lsp.ts each fail the suite: no version check, no check of an edit not sent, no check
    of a change sent while the server worked (the text kept at the request not compared), no refusal of a document
    opened since the request (`: ours` made `: false`), the edits applied
    first to last, no undo step pushed for a buffer other than the current one, the buffers visited for a
    refused edit left open, the root checked by path only (not by true name), the file names not cleaned, the
    `kind` not cleaned, the true names not kept (502,500 asked, the loop held 2 s).
  - At the bound: 1000 files, 999 not open, one edit each: all applied, 999 visited, 1001 true names asked (at most
    3000), the loop never held 2 s (a 5 ms ticker's longest gap: 6 to 119 ms over runs).

## Completion (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-completion`, on lsp-workspace-edit; owner decision 2: the
client in the frame): completion at point from the server with additional edits, in the existing completion UI;
proved by edwin-lsp, the keystroke budget holding while a request is pending. Risk named: snippet items are
inserted as plain text.

- **`src/lsp.ts`** holds it, beside the workspace edits, and gives `src/complete.ts` (the corfu popup) a source:
  `Complete.setSource`, with `typed` (after a self-inserted key, never waiting) and `ask` (TAB and `C-SPC`). The
  popup, its keys and its look are unchanged. initialize now also says `textDocument.completion` with
  `completionItem.snippetSupport` false and `contextSupport`; no `resolveSupport`, so a server sends each item's
  `additionalTextEdits` in the answer.
- **The order of sources**, as the owner's Emacs has them (eglot's capf before cape-dabbrev and cape-file): in a
  buffer whose server is running and gives `completionProvider`, its items fill the popup; the words of the
  buffers, the global names and the file names only when it has none (an empty answer, an error answer, no
  answer within `timing.request`, a word it is not asked about). After a
  failure TAB and `C-SPC` show the words and echo the error, or signal the error when there are no words either;
  while typing the words open silently. C-g's quit is not a failure: nothing is offered. A buffer with no
  server, or a server without `completionProvider`, is never asked and completes as before.
- **While typing** (`corfu-auto` on, Insert, Replace or Emacs state, a self-inserted key): once the word before
  point (letters, digits, `_` and `$`; Lisp's symbol characters in a Lisp buffer) has `corfu-auto-prefix` (3)
  characters, one `textDocument/completion` (triggerKind 1, the pending change sent first, UTF-16 positions) is
  asked `timing.completion` (200 ms, corfu-auto-delay) after the last key; each key, a move, leaving Insert
  state or the minibuffer opening cancels a pending one (`$/cancelRequest`), and its late answer is not shown;
  after an edit by no command (a process, auto-revert) nothing is asked, and an answer that comes after one is
  not shown. The answer is shown only if point, the buffer and its
  text are as they were when it was asked. The key itself never waits: it only schedules or filters.
- **The answer kept.** While the user types on in the same word, the kept answer is filtered again without asking
  (by `filterText`, else the label: those it starts, ignoring case, then those holding it), in the server's
  `sortText` order then the label's; at most 200 shown. It is asked again when the word is another one, changed
  before where it was asked, point went back before it, or the buffer is another; with `isIncomplete`, again
  after each key (triggerKind 3), its candidates shown meanwhile. It is forgotten when its buffer is no longer
  current or no longer typed in (ESC).
- **TAB and `C-SPC`** (`completion-at-point`; `indent-for-tab-command` where its indentation changed nothing,
  as before) ask at once and wait, as K waits for the hover: C-g quits and cancels, `timing.request` (10 s) bounds
  the wait and says so (the words offered, as after an error). After a trigger character the server names with no word yet typed, they
  ask with triggerKind 2. A single item goes in at once. An answer to a buffer changed, moved in or left while
  it worked is dropped, nothing inserted; so is an error then.
- **An item goes in** with its `textEdit` (a `TextEdit`, or an `InsertReplaceEdit`'s `insert` range) or else its
  `insertText` or label over the word, stretched over what was typed since the request, and its
  `additionalTextEdits` (an import at the top; at one place in the server's order, an insertion before a
  replacement, as a workspace edit's), all in one `applyOps` batch: one undo step, point after the
  inserted text. Snippets (`insertTextFormat` 2) go in as plain text: `$1`, `$0` and `$VAR` dropped, `${1:x}`
  as `x` (nested too), `${1|a,b|}` as `a`, `\$`, `\}`, `\\` as the character, a malformed `${` as written.
- **Refused, nothing changed** (`The completion is not inserted: WHY`, a user-error): the buffer changed since
  the server answered other than by typing on at point (the text before the request or after point differs, or
  point went back before it); a `textEdit` off point's line or not around where it was asked; an additional edit
  past the last line, ending before it starts, overlapping the item's text, or two overlapping each other; a
  read-only buffer.
- **Left out**: an item that is not an object, has no label or an empty one, a malformed `textEdit` or
  additional edit, text over 10,000 characters (a snippet's measured before it is read, so its nesting is
  bounded too, and it is read in time linear in its length: the end of a choice, `|}`, is looked for only at a
  `${N|` and only until a look finds none), more than 100 additional edits; past 5000 items the rest. Labels
  are cleaned of control characters and cut at 200, the annotation (`detail`, else the kind's name) at 80.
- **Choices**, each reversible:
  - Matching is by start then substring, not orderless or flex: the owner's `orderless` style is a later step for
    the whole popup, not this source.
  - No snippets: the plan's risk taken as named. No `completionItem/resolve`: additional edits come in the answer.
  - TAB waits for the server where it would have opened the words, and right after a trigger character. When
    neither the server nor the words have anything, and nothing changed while it waited, it goes on as before:
    a tab (tab-to-tab-stop) where the line has no indent rules. A server error with no words is signalled instead:
    no tab.
- **Differences from eglot and corfu:** no snippet expansion (yasnippet) or fields; no resolve, so no lazy
  documentation or edits; no auto-open after a trigger character (only TAB and `C-SPC` ask there); no `labelDetails` shown;
  the `insert` range of an InsertReplaceEdit, never
  `replace`; no `commitCharacters`; no `command` run after an item (lsp-code-actions runs a code action's command
  only, "Code actions").
- **Not in it:** snippets, resolve, item commands, documentation popups, orderless matching, a web frame or
  edwind (no processes there, so no server).
- **Checked by**, on ex44 (the build host), on the tree after the third review (the error answer's fallback,
  8c46d60; this entry and the README's row are the only changes after it): `edwin-lsp` (93 passed, none skipped: 18 of them
  test/lsp-completion.test.mts, nil from nixpkgs run in it; load average 0.4 as it started) and `nix flake check
  --max-jobs 2` (all checks passed at the first run, load average 3.5 as it ended), among them `edwin-typecheck`, `edwin-lockdown` (6)
  and `edwin-security` (21), since src/lsp.ts loads in edwind, and `.#edwin`'s cargo tests (unit 41 and 3
  ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 37 and 1 ignored). test/lsp-completion.test.mts
  (18), against a stand-in (node, lsp-eldoc's) that answers `textDocument/completion` with what the test wrote,
  after a `delay` or never:
  - initialize's `completion`, `snippetSupport` false, `contextSupport`.
  - Typing `pri`: one request, its items in the popup in `sortText` order, not the words; `n` filters without
    asking; the item goes in with its import at the top, one `u` undoing both.
  - The kept answer asked again for another word, a word changed before the request, point moved back before
    it, and another buffer with the same text made current by no command.
  - An incomplete answer asked again with triggerKind 3, its candidates shown meanwhile.
  - The words instead: an empty answer, a server with no `completionProvider` (never asked), a word of two
    characters (nothing asked); an error answer (`-32603 boom`) while typing.
  - Snippets as plain text; labels with control characters cleaned and cut.
  - Malformed items and items past each bound left out, the rest shown (a snippet nested 200,000 deep among
    them, as `insertText` and as a `textEdit`; one nested 2500 deep, 10,000 characters, kept); 5001 items: the last left out, 200 shown
    (some matching from the start, some inside), a label cut at 200 and an annotation at 80.
  - An answer of 300 snippets of 10,000 characters (3 MB), each a run of `${1|` that never closes or of
    `${1|a,` closed only at the end: the loop held for under a second from the request to the popup (117 ms in
    edwin-lsp, the JSON of the answer read in it), every item kept, the one chosen inserted as written.
  - TAB and `C-SPC`: a single item inserted; after `.` with no word (triggerKind 2); C-g; past `timing.request`;
    an error answer (`-32603 boom`): the words shown and the error echoed, and with no words the error signalled;
    an answer to text changed meanwhile dropped with nothing inserted; `No completions` when neither has any;
    then TAB there inserts its tab.
  - Cancelled by a move, a key and ESC; a late answer not shown.
  - An edit by no command during the debounce or while the answer is out; the minibuffer open when it comes.
  - Every refusal above, the buffer as it was after each, then an item with a `textEdit` and three additional
    edits before and after it applied whole.
  - Other edits at one place in the server's order (two imports at the top), an insertion there before a
    replacement there (either order), and an item inserted empty at point before an other edit replacing what
    follows point.
  - The budget: 50 keys typed while a request hangs in a 10,000-line buffer, median 0.246 ms (max 0.797 ms) in edwin-lsp (2 ms allowed),
    each cancelling the last.
  - The session shut down while a request waits: nothing left, the words still offered.
  - nil: `toS` typed after `builtins.`, `toString` chosen with RET.
  Each check was also taken out of the code and the suite run: every one made a test fail (43 removals: read-only,
  the text before and after, point back, each condition of the range's line and containment, past the end at the
  start and at the end, backwards, the overlaps, each reason an item is left out, the word's minimum, the
  provider, the trigger character, the checks before asking and on the answer, the drop on the explicit path,
  the cancel on a move, the forgotten answer, each condition of the kept answer fitting, asking again when
  incomplete, the 5000 items kept, the 200 shown, the label's and the annotation's cuts, TAB's tab after nothing
  from the server). The fixes after review were checked the same way: on the old ordering each of the four
  shapes of the one-place test failed, and without the bound before a snippet is read the malformed test did
  (the stack overflowed and the popup never opened). After the second review: with the choice's end looked for
  at every `${N` and again after a look found none (the old scan, square in the text: 17 ms a 10,000-character
  snippet), the 300-snippet test held the loop 3565 ms and failed; with the linear scan, 101 ms run alone. After
  the third review: with the corfu-auto path's fallback on an error taken out of lsp.ts the error-while-typing
  test failed (no popup), and with atPoint's rejection handler taken out of complete.ts the C-SPC error test
  failed (`the words`).

## Code actions (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-code-actions`, on lsp-completion; owner decision 2: the
client in the frame, the other LSP details the plan's defaults): list and apply actions and quick fixes; proved by
edwin-lsp. Risk named: server commands; only workspace edits are applied, and executeCommand asks.

- **`src/lsp.ts`** holds it, beside the workspace edits (no new file). initialize now also says
  `textDocument.codeAction` with `codeActionLiteralSupport` (the kinds `''`, `quickfix`, `refactor`,
  `refactor.extract`, `refactor.inline`, `refactor.rewrite`, `source`, `source.organizeImports`) and
  `isPreferredSupport`, and `workspace.applyEdit` and `workspace.executeCommand`. No `resolveSupport`,
  `dataSupport` or `disabledSupport`: a server then puts each action's edit in its answer. A published diagnostic
  now keeps the object the server sent beside what is shown of it, to give it back.
- **`eglot-code-actions`** (`M-x`; no key, as in the owner's Emacs, where no key is bound to it) asks
  `textDocument/codeAction` as the finds ask (the pending change sent first, UTF-16 positions, C-g quits and
  cancels, `timing.request` bounds the wait for a starting server and for the answer). The range is Evil's visual
  selection, else the active region, else point (an empty range); its ends follow edits while a starting server is
  waited for. `context.diagnostics` holds the diagnostics the server published that touch the range, each as the
  server sent it (its `code`, `source`, `data`, `tags`: quick fixes are matched by them) at its range now;
  `triggerKind` 1. A server whose capabilities lack `codeActionProvider` is not asked: `NAME gives no code
  actions`; a null or empty answer: `No code actions here`; an error answer is signalled as lsp-rpc gives it. The
  answer to a buffer killed meanwhile is dropped; to one no longer current or out of its server, dropped with a
  message (`Code actions dropped: BUFFER is no longer the current buffer`).
- **The list** (`Code action: `, a completing read that takes only one of them): the server's preferred actions
  first (the first selected, so RET takes it), then the rest in the server's order, each by its title, its kind as
  the annotation. A title given twice is numbered (`Inline thing (2)`). Titles and kinds are cleaned of control
  characters and put on one line, cut at 200 and 80. Left out: an item that is not an object, has no title or a
  blank one, an action with `disabled`, a malformed `edit` (not an object) or `command` (no name, `arguments` not a
  list), an action with neither edit nor command (one to be resolved, which is not offered); past 500, the rest.
- **`eglot-code-action-quickfix`** asks with `context.only` `["quickfix"]` and keeps the actions of that kind (or a
  kind under it, `quickfix.x`) alone, as LSP has the client filter them: a bare Command has no kind and is left
  out. A single one is carried out at once; several are listed; none: `No quickfix code actions here`.
- **Carrying an action out.** After the choice, the buffer must still be current and on its server, which must run
  (else `TITLE: dropped, as BUFFER is no longer current or its server no longer runs`, nothing done). Its edit is
  applied as a rename's (see "Workspace edits and rename"): all of it or none, every file checked first, the text
  each of the server's documents had when the actions were asked compared (one changed while the list was open is
  refused), one undo step a buffer, files not open visited unshown, nothing saved. Done: `TITLE: N edits in M
  files (K visited for it), not saved`.
- **A command** (a bare Command, or an action's `command`) is run only by its server, through
  `workspace/executeCommand`, and only:
  - when the server names it among its own (`executeCommandProvider.commands`); any other name (a client-side
    command, `editor.action.*`) is refused before anything is asked or done: `TITLE: NAME is not a command SERVER
    runs, and Edwin runs none of a server's commands itself`;
  - once the user says yes to `TITLE: let SERVER run its command NAME? (y or n)`, asked before the action's edit
    too, so `n` leaves everything as it was (`TITLE: nothing done`) and sends nothing; after it the buffer and
    server are checked again as after the choice.
  The edit goes first, then the pending change of the current buffer and of every buffer the edit changed is sent
  (so the command runs on the text as it now is), and the command is asked with its `arguments` as the server
  gave them, waiting at most `timing.request` (C-g quits and cancels). A refused edit runs no command. An error
  answer is signalled.
- **The server's own edits** (`workspace/applyEdit`) are applied only while a command of its own that the user let
  it run is waiting for its answer, and only from that server: at any other time, or from another server, the
  answer is `{applied: false, failureReason: "Edwin applies a server's edit only while it runs a command the user
  chose"}` and nothing changes. Applied, it is checked and applied as any workspace edit (not against the text at
  the request: the server makes it now); the command's buffer's part joins the command's undo step while it is
  current, every other buffer's is a step of its own; each buffer it changed is sent to the server before the answer
  `{applied: true}`, so the server's next edit of the same file is checked against the text it now holds. A refused one is answered
  `{applied: false, failureReason: WHY}` and said; the command goes on. Done: `TITLE: N edits in M files; NAME
  run, its edits N edits in M files, not saved` (with `; an edit of it refused: WHY` when one was), the command's
  N the edits of all its server edits and M the files they changed, a file edited more than once counted once.
- **Choices**, each reversible:
  - No keys: the owner's Emacs binds none to code actions (`M-x eglot-code-actions` there too).
  - A command the server does not name among its own is refused rather than sent: Edwin runs no command a server
    names, and a server is asked to run only what it says it runs.
  - The question about a command comes before any of the action is done, so declining it leaves the action whole
    undone rather than half applied.
  - No `codeAction/resolve`: initialize does not offer it, so servers send each edit in the answer (nil does); an
    action that would still need one is left out.
- **Differences from eglot:** commands asked about, and only the server's own run (eglot sends any); the server's
  edits refused outside a command (eglot applies them whenever they come, asking as
  `eglot-confirm-server-edits` says); no resolve; no
  `eglot-code-action-organize-imports`, `-extract`, `-inline` or `-rewrite` (`eglot-code-actions` lists those
  kinds with the rest); no code action hints in the margin or mode line; disabled actions left out;
  a single action from `eglot-code-actions` is still listed (as eglot does), from the quick fix command
  carried out at once (as eglot's `eglot-code-action-quickfix`).
- **Not in it:** commands of completion items (still not run, see "Completion"); resolve; the other per-kind
  commands; a web frame or edwind (no processes there, so no server).
- **Checked by**, on ex44 (the build host), on the final tree (this entry's Checked by is the only change after
  the checks ran): `edwin-lsp` (106 passed, none skipped: 13 of them test/lsp-code-actions.test.mts, nil from
  nixpkgs run in it) and `edwin-typecheck`; `nix flake check --max-jobs 2` (all checks passed, load average 0.9
  as it started and 5.4 as it ended), among them `edit-lockdown` and `edit-security`, since src/lsp.ts loads in
  edwind, and `.#edwin`'s cargo tests (unit 41 and 3 ignored, `tests/gui.rs` 5 and 1 ignored,
  `tests/terminal.rs` 37 and 1 ignored). `edwin-lsp` rebuilt fails now and then in test/lsp.test.mts (`a broken
  stream and an initialize past its time`, the known race, and `Ed.lsp.shutdownAll (quitting) while
  eglot-reconnect waits`, one spawn more than counted); the base commit rebuilt three times failed once too. The
  new test fails with either send removed (the server's second edit of a file refused; the other file's change not
  sent before the command). A review found the command's file count summed over its server edits (a file edited
  twice counted twice, `5 edits in 5 files` for three files); it is now the set of buffers they changed, and that
  test fails (`in 5 files`) with the count put back to one a server edit. test/lsp-code-actions.test.mts (13), against a stand-in (node) that answers each request
  with what the test wrote (a delay, `hang`, an error), first sending the requests written beside it
  (`workspace/applyEdit`), each once the one before is answered, publishes the diagnostics written for each
  document it is told of, sends requests when told of a change, can answer initialize late, and logs every
  message, the client's answers to its requests among them:
  - initialize's `codeAction`, `applyEdit` and `executeCommand`.
  - A list at point: the pending edit sent first, the range point's, no diagnostics; preferred first; an item
    that is no object, has no title or a blank one, is disabled, does nothing, has a malformed edit or command
    arguments left out; a title with ESC and a newline cleaned, a kind with BEL; two titles alike numbered; the
    one chosen applied across two files (one visited for it), nothing saved, one `u` a buffer; the second of two
    titles alike applied.
  - The region: Evil's selection (`v j`) and the diagnostics touching it given back with `code`, `source`,
    `data` and `tags` at their range after an edit above them; one outside left out; then the active region.
  - Quick fixes: `only` `["quickfix"]`, a refactor and a bare Command left out, a single one applied at once,
    several listed with the preferred selected (RET takes it), `quickfix.sub` kept, none said.
  - A command: one the server does not name refused, nothing asked; `n` sends nothing and applies nothing; `y`
    applies the edit, sends it before `workspace/executeCommand` with its arguments, the server's two edits
    during it applied (`applied: true`), one `u` undoing the edit and the command's edit in the current buffer
    (a second `u` at the oldest change), the other buffer's step its own.
  - The changes sent on time: the action's edit of an open file other than the current one sent before the
    command; during the command the server's edit of that file, then two edits of the current file and two of a
    file not open (visited for it), each `applied: true`, each later one checked against the text the earlier
    one left; said as `its edits 5 edits in 3 files (1 visited for it)`.
  - The server's edit with a codeAction answer (no command running): `applied: false`, nothing changed; during a
    command, one of a file outside the project refused, answered and said; after an error answer to a command and
    after C-g on one that hangs, an edit is refused again.
  - An edit refused as a buffer was changed and sent while the list was open, its command (said yes to) not run;
    the same edit applied once the text is back.
  - Dropped: the answer to a buffer no longer current (said), killed (nothing said), out of its server (said);
    the server shut down while the list was open; the buffer left while the command was asked about (not run);
    another project's server asking for an edit while this one's command runs: `applied: false`.
  - An error answer, a null answer, 501 actions (500 listed), a server with no `codeActionProvider` (not asked).
  - Titles cut at 200 and kinds at 80; a command with an empty name, bare or in an action, left out.
  - Asked while the server starts: the range follows an edit made before point meanwhile.
  - nil: `Rewrite to indented string` on `"foo"`, one `u`.
  Each check was also taken out of src/lsp.ts and the suite run: every one made a test fail (32 removals: the
  session of the server's edit, edits only during a command, the commands the server names, the question, the
  checks after the choice and after the question, each of the three drops of the answer, disabled actions,
  actions that do nothing, the `only` filter, the bound of 500, the title's and the kind's cleaning and cuts, the
  empty command name, command arguments, the text held at the request, `executing` cleared after the command,
  the command's buffer's undo step, a refused server edit answered rather than thrown, the diagnostics' range
  filter, the diagnostics as published, the numbering, the preferred first, a single quick fix at once, Evil's
  selection, the region, the range's ends following edits, the change sent before the command). The undo test
  was strengthened after "the command's buffer's undo step" first survived (it now checks that a second `u` is at
  the oldest change).

## Symbols (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-symbols`, on lsp-code-actions; owner decision 2: the client
in the frame, the other LSP details the plan's defaults): symbol pickers, removing the consult-eglot-symbols
desktop-only stub; proved by edwin-lsp.

- **`src/lsp.ts`** holds it, after the code actions (no new file). initialize now also says
  `textDocument.documentSymbol` with `hierarchicalDocumentSymbolSupport` and `workspace.symbol`, both with
  `symbolKind.valueSet` 1 to 26 (every SymbolKind); no `resolveSupport`, so a server puts each workspace symbol's
  range in its answer. The wait for a starting server that the finds and the code actions share is now its own
  function (`readyFor`), which `consult-eglot-symbols` uses too.
- **Document symbols: `consult-imenu`** (`SPC i`, `M-g i`, `M-s i`), as eglot gives imenu its index in the owner's
  Emacs. In a buffer whose server gives `documentSymbolProvider`, the pending change is sent and
  `textDocument/documentSymbol` asked (C-g quits and cancels, `timing.request` bounds the wait); the symbols are
  listed under `Go to symbol: ` with the same live preview and jump as before (`C-g` puts point back; the jump is
  recorded for `C-o`). Each is shown by its name, a child under its parent's (`outer.inner`), a SymbolInformation
  under its `containerName` (`Mod.two`), its kind (the SymbolKind's name: `function`, `class`, `field`) as the
  annotation; in the order of the text (symbols at one place in the answer's order), a name given twice numbered
  as consult-imenu numbers it (`last <7>`). A DocumentSymbol is placed at its `selectionRange`'s start, else its
  `range`'s; a SymbolInformation at its location's start, and only one in this file is kept (another file's, or
  another URI scheme's, left out).
- **Else the buffer's own definitions**, as before (its grammar's, its Lisp definers, a Markdown buffer's headings,
  under `Go to definition: `/`Go to heading: `), when the server is not asked or its answer is not used: no server
  for the buffer, a server still starting (it has no capabilities yet, so it is neither waited for nor asked), a
  server without `documentSymbolProvider` (a Markdown buffer whose server gives none keeps its headings), an error answer, no
  answer in `timing.request`, an answer with no symbol of this file, or the buffer changed while it was asked (its
  places would be of another text). The answer to a buffer killed or no longer current meanwhile is dropped:
  `Symbols dropped: BUFFER is no longer the current buffer`.
- **Workspace symbols: `consult-eglot-symbols`** (`SPC p s`, the owner's key; the stub that said it runs on the
  desktop is gone, the key's comment says what it is). It asks the current buffer's server (waiting for one that is
  starting as the finds do; `No language server for this buffer (M-x eglot starts one)` with none, `NAME gives no
  workspace symbols` without `workspaceSymbolProvider`, not asked). `Workspace symbol: ` reads the query: each
  change of the input cancels what is pending (`$/cancelRequest` for a request sent) and asks `workspace/symbol`
  `{query}` `timing.symbols` (200 ms) after it, one request at a time; a blank input is not asked and lists
  nothing; an input back to the one last answered is not asked again. While the candidates are the answer for the
  input shown they are shown in the server's order, as it matched them (`filtered`); after a key and before the
  next answer the minibuffer filters the last answer's. A new answer highlights its first. An error answer is
  flashed after the input (`[…]`) and the candidates stay. Each candidate is the symbol's name (a name given
  twice numbered, `thing (2)`), annotated by its kind, `in CONTAINER` and `FILE:LINE` (relative to the project's
  root, else abbreviated). RET takes the highlighted candidate, so RET typed before the answer for the input takes
  the first of the last answer as filtered. The one chosen is visited as a definition is: its file checked first
  (`FILE: no such file`, nothing recorded), point's place recorded for `xref-go-back` (`M-,`) and the jump list,
  then its file visited with point at its place. Leaving the minibuffer (RET or C-g) cancels the timer and the
  request pending.
- **Bounds and cleaning:** at most 5000 symbols an answer; a DocumentSymbol's children followed 32 levels down;
  names and containers cleaned of control characters and put on one line (a kind is a name from the SymbolKind
  table, none past 26); a name cut at 200 characters, a
  container at 80, and a name under others longer than 200 keeps its end (`…` in place of the start, a surrogate
  pair never split), so children stay told apart. Left out: an item that is not an object, has no name or a blank
  one (its children with it), has no place, or is a WorkspaceSymbol whose location has no range (one to be
  resolved, which initialize does not offer); in a workspace answer a DocumentSymbol (it names no file).
- **Choices**, each reversible:
  - Document symbols through `consult-imenu`, not a command of their own: the owner reaches them by `SPC i` in
    Emacs, where eglot supplies imenu. The server's are used only when it runs and gives them, so imenu never waits
    for a starting server and a Markdown buffer's headings stay when its server gives no symbols.
  - Nothing asked for a blank query: consult asks only past a minimum input; no minimum length beyond one
    non-blank character is set.
  - No preview of a workspace symbol (consult-eglot previews by visiting the file): visiting files as the
    highlight moves would open buffers and attach servers for each.
- **Differences from consult-eglot and eglot's imenu:** no grouping of imenu entries by kind (eglot's
  `Function`/`Variable` submenus; the kind is the annotation); no `consult-async-min-input` of 3; no preview of
  workspace symbols; a starting server's symbols not waited for; no narrowing
  by kind (consult-eglot's `consult-eglot-narrow`).
- **Not in it:** `workspaceSymbol/resolve`; call or type hierarchies; a web frame or edwind (no processes there, so
  no server: `consult-imenu` is as before and `consult-eglot-symbols` says there is no server).
- **Checked by**, on ex44 (the build host), on the final tree after review (this entry's wording the only change
  after the checks ran): `edwin-lsp` (119 passed, none skipped: 13 of them test/lsp-symbols.test.mts, nil from
  nixpkgs run in it; its first build, at load average 14 to 18, failed only lsp.test.mts's known race 'a broken
  stream and an initialize past its time count as ends', the rebuild passed) and `edwin-typecheck`;
  `nix flake check --max-jobs 2` (its first run, at load average 22, failed only `edit-anchors`' R8.12 test,
  which passed when that check was built alone; the second run passed every check, load average 16 as it started
  and 5.3 as it ended), among them `edwin-lockdown` and `edwin-security`, since src/lsp.ts loads in edwind, and
  `.#edwin`'s cargo tests (unit 41 and 3 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 37 and 1
  ignored). Also run outside nix: test/markdown.test.mts and test/prog.test.mts (80 together), which use
  consult-imenu.
  test/lsp-symbols.test.mts (13), against a stand-in (node) that answers each request with what the test wrote (a
  delay, `hang`, an error), can answer initialize late, and logs every message:
  - initialize's `documentSymbol` and `workspace.symbol`, SymbolKind 1 to 26.
  - Document symbols: the pending edit sent first; nested ones under their parent, in the order of the text, a
    DocumentSymbol at its selectionRange (its range with none), UTF-16 places after an emoji; an item that is no
    object, has no name or a blank one (its children with it) or no place left out; a name with ESC and a newline
    cleaned; SymbolKind 12 a `function`, a kind past 26 none; a name given twice numbered; the highlight
    previewed and C-g putting point back; the one chosen visited.
  - SymbolInformation of this file under its container; another file's, another scheme's and one with no range
    left out.
  - The fallback to the buffer's own definitions: no server, no `documentSymbolProvider` (not asked), a server
    starting (not asked), an error, no answer in time, an empty or null answer or one of another file, the text
    changed while asked; then the server's again.
  - Dropped: the answer to a buffer no longer current, and to one killed; C-g quitting the wait (`Quit`, the
    request cancelled, no fallback).
  - Bounds: 41 levels nested give 33; 5001 symbols give 5000.
  - Cuts: a name at 200, a child under a long parent keeping its end, a container at 80, a surrogate pair at the
    cut not split; the same in workspace symbols' names and annotations.
  - Workspace symbols: nothing listed before anything is typed; asked once for `thi` as the keys stopped; the
    server's order kept, names numbered, annotated by kind, container and `FILE:LINE`; a malformed item, another
    scheme's, a rangeless one and a DocumentSymbol left out; the highlight moved while the next input was asked
    for, the new answer's first highlighted; an input back to the one answered not asked again; the second
    chosen visited at its UTF-16 place and `M-,` back; RET before the answer for the input taking the first of the
    last answer as filtered, nothing more asked.
  - A symbol in the same buffer chosen: point there, and `C-o` back to where it was (the jump list); `x`, the
    server's own `x (2)`, then `x` twice more labelled `x (3)` and `x (4)`, past the label taken.
  - A blank input not asked; a request cancelled by the next key (`$/cancelRequest`, the cancellation not flashed)
    and its late answer dropped, the next answer shown unfiltered; an error flashed; C-g cancelling a request that
    waits, and a timer that has not run (nothing asked); the server shut down while the list is open (nothing
    asked).
  - No server; no `workspaceSymbolProvider` (not asked); a place whose file is gone (`no such file`, no place
    recorded for `M-,`).
  - `SPC p s` bound to `consult-eglot-symbols`, the stub gone.
  - nil: `foo`, `bar`, `bar.baz` as fields, `bar.baz` visited; `nil gives no workspace symbols`.
  Each check was also taken out of src/lsp.ts and the suite run: every one made a test fail (31 removals: the
  jump recorded for `C-o` and a label taken skipped past, added after review, and the
  capability, no session, the pending change sent, a quit passed on, the drop, the text changed, this file only,
  an empty answer falling back, the order of the text, the depth, the bound of 5000, a blank name, a place in a
  file, a DocumentSymbol in a workspace answer, the selectionRange, the end of a long nested name kept, the
  container's cut, the surrogate pair at a cut, an answered input not asked again, a blank input not asked, a
  stopped server not asked, a cancelled request not flashed, the highlight reset, the server's order kept
  (`filtered`), the timer and request cancelled on leaving, the file checked before the place is recorded, the
  place recorded for `M-,`, initialize's `documentSymbol`, the SymbolKind table). Four guards a removal showed
  redundant were folded away rather than kept: a check before the drop that the buffer is not killed (a killed
  buffer is in no window, so never the current one), a check that the server runs before document symbols are asked (a starting
  server has no capabilities), a check that an item is an object (one that is not has no name), and a check on a
  workspace answer that its request was still the current one (a request is cancelled whenever the input changes,
  so an answer that arrives is for the input shown).

## The server table (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lsp-servers`, on lsp-symbols; owner decision 2: the client in
the frame, the other LSP details the plan's defaults, pyright the Python server among them): the servers from the
owner's init-prog.el with their settings (nixd, rust-analyzer, gopls, pyright, terraform-ls, clangd, a TypeScript
server, and harper-ls for Markdown buffers, init-prog.el:217-218), tested against real servers; proved by
edwin-lsp: definition and diagnostics from nixd and one more real server in the sandbox, harper-ls's diagnostics on
a Markdown fixture. lsp-sessions left the table to this package, to be where standalone edwin and edwinclient both
see it.

- **The table is in `scm/lsp.scm`**, after `define-language-server`, so every runtime evaluates it as it boots,
  before the user's init.scm: standalone edwin, and each edwinclient frame, which evaluates its own copy of the
  shipped files (`host.config`, the program's `__scm`) in `Ed.boot`, outside the image's replay; edwind's image
  is not involved, so no declaration is skipped there and the server runs on the frame's machine. edwind and the
  web pages evaluate it too, where no process may start, so it only declares. Each server is found on PATH when it
  starts, by its bare name:

  | Server | Modes | Argv |
  |---|---|---|
  | `nixd` | nix-mode | `nixd`, with settings (below) |
  | `rust-analyzer` | rust-mode | `rust-analyzer` |
  | `gopls` | go-mode | `gopls` |
  | `pyright` | python-mode | `pyright-langserver --stdio` |
  | `terraform-ls` | terraform-mode | `terraform-ls serve` |
  | `clangd` | c-mode, c++-mode | `clangd` |
  | `typescript-language-server` | typescript-mode, tsx-mode, js-mode | `typescript-language-server --stdio` |
  | `harper-ls` | markdown-mode | `harper-ls --stdio` |

  Standalone edwin's init.scm declares a name again to change it (a different argv, other settings), or another
  server for the same modes (the one declared last serves them). **An edwinclient frame cannot change the table:**
  it has no init.scm of its own (`Ed.boot({served: true})` skips the user's), and edwind's init.scm, which it
  evaluates as the image replays (src/sync.ts), has every `define-language-server` skipped with the message
  `define-language-server: NAME is not declared while the image replays` (lsp-sessions), since Scheme from the
  image may never choose a process the frame runs (decision 1). So in edwinclient, the fleet's way of running
  Edwin, every server in this table is declared, starts by itself on a visit (see Choices), and keeps the argv and
  settings written here; changing, adding or turning off one there means changing scm/lsp.scm.
- **`define-language-server … :settings SETTINGS`** (new): the server's settings, JSON as Scheme. An alist with
  symbol keys is an object (each key defined as an own property, so `__proto__` is a key like any other; of a key
  given twice the first, as `assq` finds it, so an entry consed in front shadows the one after it; the shadowed
  value is still checked and refused like any other), a vector
  or another proper list an array, a string, a finite number (an exact integer within 2^53), `#t` or `#f`. Or
  SETTINGS is a procedure of the project's root that gives them, called when a session is made for a root (so again
  by `eglot-reconnect`, not when the server is started again after a crash, which keeps the session's). They are
  converted when declared (a procedure's answer when the session is made): anything else (a symbol, a character, a
  procedure, `'()`, an improper list or a circular one, NaN or an infinity, an integer past 2^53, a nesting past
  32 levels) signals `lsp-error` naming the server, and the declaration before is kept (a circular `:modes` or
  `:command` is refused as an empty one); a procedure that signals, or whose answer is
  refused, fails the start before anything is spawned (`eglot: …` on a visit, the error itself from `M-x eglot`),
  no session kept. While the image replays the declaration is skipped as before, its settings not looked at (no
  procedure called, a bad value not even an error).
- **Given to the server two ways, as eglot gives `eglot-workspace-configuration`:** `workspace/configuration` is
  answered item by item from the session's settings by the item's `section`, a dotted path (`nixd`,
  `python.analysis`), all of them for an item with no section or an empty one, null where the path finds nothing
  (an own property of an object at each step; an array is not indexed); and once the server is initialized
  `workspace/didChangeConfiguration` `{settings}` is sent, right after `initialized`. A server with no settings is
  sent no `didChangeConfiguration` and is answered null for every item, as before.
- **nixd's settings** (`lsp--nixd-settings`): `nixd.nixpkgs.expr` is `import (builtins.getFlake "ROOT").inputs.nixpkgs
  { }` when ROOT (the project's root) is a git repository with a `flake.nix`, else `import <nixpkgs> { }`; the
  owner's Emacs (`yath/nixd-nixpkgs-expr`) asked only for the `flake.nix`. `getFlake` on a path copies it into the
  world-readable `/nix/store`: of a git repository (a `.git`, a directory or a worktree's file) the tracked files,
  which are the flake; of any other directory everything in it, untracked files and all, through the path fetcher.
  The session's root is such a directory for a jj-only repository (a `.jj` with no `.git`) and for a file outside
  any repository (its own directory, lsp-sessions), where visiting a `.nix` file would copy, say, a whole home
  directory holding a `flake.nix`; those roots get `<nixpkgs>`, checked by `file-exists?` on ROOT's `.git`. With a
  git root the copy and the fetch of the flake's locked inputs (from the network, as in Emacs) happen as nixd
  evaluates the expression. ROOT is put in a Nix string with `\`, `"`, `$` and newlines escaped (`lsp--nix-string`),
  so no directory's name is read as Nix code. A ROOT whose name holds a `?` or a `#` gets `<nixpkgs>` as well:
  `getFlake` reads its argument as a flake reference, where those begin a query and a fragment (`q?dir=x` would
  name another directory, `h#frag` fails), and the forms that take them percent-encoded (`path:`, the path fetcher
  for a git repository too; `git+file:`) are not worth a second form.
  `lsp--nixd-settings` looks up `lsp--nix-string`, `string-append`, `file-exists?` and `string-index` by their
  global names each time a session opens, outside the replay, so an image that redefines one of them while it
  replays chooses the expression a frame's nixd evaluates (impure: `readFile`, fetches). That is inside the limit
  above (an image-defined hook that runs later can already declare a server and its argv); it is written down here
  as one more way through it, not closed.
- **`file-exists?`** (`file-exists-p`, src/editor-prims.ts) now asks the host's file system (`host.files.exists`,
  a stat) in the desktop program, so a directory exists as in Emacs; before it read the file, which was false of
  every directory. In a page it is still whether the name is saved. scm/lsp.scm was its only caller.
- **Choices**, each reversible:
  - Python: pyright (`pyright-langserver --stdio`), the plan's default (decision 2's answer).
  - TypeScript: typescript-language-server, eglot's own first choice for these modes; it serves js-mode too, as
    eglot's table has it.
  - Every server in the table starts by itself when a file of its modes is visited (lsp-frame-docs's eglot-mode),
    where the owner's Emacs ran `eglot-ensure` only for Nix, Terraform, Markdown, C#, Go and Rust: the plan names
    pyright, clangd and the TypeScript server for the table, and a declared server is one that starts. Not
    declaring one (in this file) is how a mode is kept off. Standalone edwin's init.scm cannot undeclare one, only
    replace it; in edwinclient nothing outside this file can change one (above), so there pyright, clangd and the
    TypeScript server start on a visit as the rest do, and a host without one says so on each visit.
  - A server missing from PATH is said on each visit of a file of its modes (`eglot: process-error: …`), the visit
    going on, as eglot-ensure says it in Emacs; a host without, say, gopls sees that line when it opens Go.
  - nixd's `formatting.command` is not set: Edwin never asks a server to format (`format-buffer` runs alejandra
    itself, the owner's Nix formatter).
  - The settings procedure gets the session's root, which is the nearest directory up from the file that holds a
    `.git` or a `.jj`, else the file's own (lsp-sessions), not the nearest `flake.nix` up from the file as in the
    owner's Emacs: a flake in a subdirectory of a repository falls back to `<nixpkgs>`.
  - A settings value refused as no JSON names what it holds: a circular list is said to be one (it cannot be
    written out), an improper list is written out and the message adds that an object's keys are symbols, since a
    string-keyed alist such as `(("a" . 1))` is the likeliest way to reach it (its entries are pairs, not lists).
- **Differences from the owner's Emacs and eglot:** nixd's option sources (`yath/nixd-known-flake-option-sources`,
  the fleet repository's NixOS and Home Manager options) are not in Edwin: they name one machine's checkout, host
  and user. Standalone edwin's init.scm can declare nixd again with a settings procedure that adds `nixd.options`
  next to `nixpkgs` (a `nixd` entry consed in front of `lsp--nixd-settings`' answer replaces its whole `nixd` object,
  so it carries `nixpkgs` too); in edwinclient there is no way to add
  them yet, since edwind's init.scm cannot declare a server there (above). No `initializationOptions` (none of the owner's servers needs them). Settings are per session (per
  root), not per buffer (eglot's `eglot-workspace-configuration` is a directory-local variable); an item's
  `scopeUri` is not looked at.
- **Not in it:** C# (init-prog.el turns eglot on for csharp-mode but names no program, leaving eglot's table to pick
  one, and the plan does not list it); GDScript (`gdscript-eglot-version` connects to the Godot editor over TCP;
  Edwin's servers are argv only); Java's jdtls (eglot-java, not in the plan's list); the servers on each host's
  PATH (lsp-fleet-path, the fleet repository's); direnv's environment for a server (lsp-direnv).
- **Checked by**, on ex44 (the build host). Before review, on commit 63cb418, `nix flake check path:$PWD
  --max-jobs 2` passed every check. After the review's fixes (the edwinclient limitation written down, the dead
  reconnect fallback deleted, the first of a key given twice, circular lists refused, `?` and `#` in nixd's root),
  on the final code (this Checked by paragraph the only change after the checks ran), with `--max-jobs 2`: `edwin-lsp` (132
  passed, 0 failed, none skipped: 13 of them test/lsp-servers.test.mts, the real nixd, pyright and harper-ls run in
  it), `edwin-typecheck`, `edit-lockdown` (6) and `edit-security` (21) (scm/lsp.scm and src/lsp.ts load in
  edwind), and `nix build .#edwin` (unit 41 and 3 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 39
  and 1 ignored, the two server-table ones among them). The full `nix flake check` was not run again. After the
  second review (the `.git` guard on nixd's `getFlake`, `file-exists?` of a directory, the refusal messages), on
  the final code with `--max-jobs 2`: `edwin-lsp` (133 passed, 0 failed, none skipped: 14 of them
  test/lsp-servers.test.mts, the real nixd, pyright and harper-ls run in it), `edwin-typecheck`, `edit-lockdown`
  (6) and `edit-security` (21) passed, and `nix build .#edwin` passed (unit 41 and 3 ignored, `tests/gui.rs` 5
  and 1 ignored, `tests/terminal.rs` 39 and 1 ignored, the two server-table ones among them: they expect `<nixpkgs>`
  in a `.git` root with no flake.nix, which the change keeps). The full `nix flake check` with `--max-jobs 2` passed on the final code.
  The table's marginal closure in edwin-lsp is nixd (167 MiB with its closure), harper (165 MiB) and pyright (277 MiB, much of it the nodejs the check has already); clangd (clang-tools,
  1.9 GiB), gopls and rust-analyzer (which need their toolchains to do anything) are declared but not run in a check.
  test/lsp-servers.test.mts (14), against a stand-in (node) that asks `workspace/configuration` for the items its
  argv names once initialized, and logs each message:
  - The table as scm/lsp.scm leaves it: the eight servers, their modes and argv in order, nixd's settings a
    procedure and the rest none; every mode it names reached from a file name (`a.nix` … `a.md`).
  - nixd's settings: `<nixpkgs>` in a root with no flake.nix; the root's flake's in one named `fl "a" $b \c ${d}`,
    escaped; a newline escaped; `<nixpkgs>` in roots named `q?dir=x` and `h#frag`, each with a flake.nix.
  - nixd's settings in a root that is no git repository: a `.jj`-only root and a plain directory, each with a
    flake.nix and an untracked file, get `<nixpkgs>`; a worktree's `.git` file gets the flake; `file-exists?` true
    of a file and of a directory, false of what is not there.
  - edwinclient's case: a well-formed `define-language-server 'nixd` (another argv, other settings) evaluated as
    the image replays, as src/sync.ts evaluates edwind's init.scm in a frame: the message said, the shipped nixd's
    argv and settings procedure kept.
  - A key given twice: `((top (a . 1) (a . 2) (n (b . 1)) (n (b . 2))) (top . 0) (__proto__ . 1) (__proto__ . 2))`
    is `{"top":{"a":1,"n":{"b":1}},"__proto__":1}`; a procedure consing `(nixd (extra . #t))` in front of
    `lsp--nixd-settings`' answer gives `{"nixd":{"extra":true}}`.
  - Settings as JSON: an object, an array from a vector and from a list, `#t`/`#f`, 2^53-1, an empty vector, a
    `__proto__` key (an own key in the JSON); `didChangeConfiguration` right after `initialized` with them; the
    items answered: a section, a nested one, a leaf, `#f`, a missing one, a path through a number, through an array,
    through `toString` and `__proto__` (null each), an own `__proto__` key, no section and an empty one (all of them).
  - No settings: no `didChangeConfiguration`, null for each item.
  - A procedure: called with each root once (a second buffer of a root uses its session), its answer the session's
    settings and the server's answers; a KILL started again with the same settings, the procedure not called; then
    `eglot-reconnect` calling it again.
  - The refusals at the declaration, each an `lsp-error` with the earlier declaration kept: a symbol, a symbol and
    an improper list each shadowed by an earlier entry of their key, a string-keyed alist (`(("a" . 1))`, the
    message writing the pair and saying an object's keys are symbols), a character,
    `'()`, a procedure inside, an improper list (written out), an improper list whose car is a cycle through cars
    (not written out: the writer has no guard against one), 10^20, `+nan.0`, 34 levels (32 taken), four circular
    lists (a cycle of two, of one, an alist's entries, a value inside an object; each said to be circular);
    `:settings` with no value; a circular `:modes` and a circular `:command`.
  - A procedure answering a symbol, one answering a circular list, and one that signals: nothing spawned, no session, `eglot: …` said, `M-x eglot`
    signalling.
  - While the image replays: a declaration with a bad value skipped with the message, the one before kept.
  - The table's own servers, from PATH (EDWIN_LSP_SERVERS=1; the check puts nixd 2.9.3, pyright 1.1.414 and harper
    2.12.0 on PATH): nixd's settings `import <nixpkgs> { }`, `x + nosuchname` an error over `nosuchname` (undefined
    variable), `g d` on the use of `x` to its binding; pyright: `nosuchname` an error at its place, `g d` on
    `thing` to its assignment; harper-ls in a markdown-mode buffer: `sentense` marked at its place.
  Each guard was also taken out of src/lsp.ts or scm/lsp.scm and the suite run: every one made a test fail (the
  depth, the finite number, the safe integer, the alist as an object, the proper list, the replay, the own property
  in a section's path, an array not indexed, the empty section, `didChangeConfiguration` only with settings, the
  key defined rather than assigned, the four escapes and the flake.nix test). The guards added after review were
  taken out one at a time the same way, test/lsp-servers.test.mts run alone from a copy of the tree: the first of a
  key given twice, a shadowed value still checked (the skip moved before the conversion), the cycle check in the
  list walk, a circular list not written into the message, the walk for
  `:modes` and for `:command`, the `?` and the `#` in nixd's root, and the replay skip; each made it fail (the
  cycle ones by running out of memory, the file failing). After the second review, in the dev shell (the real
  servers' three tests skipped there): the `.git` guard replaced by `#t` fails the non-git-root test on `jj-only`;
  `file-exists-p` put back to reading the file fails that test and the flake test (a `.git` directory is not
  read); the improper list written out without the flat check fails the refusals test on the cycle through cars
  (`RangeError: Maximum call stack size exceeded` instead of the `lsp-error`).
  In the built program (`tests/terminal.rs`): `the_server_table_starts_nixd_in_edwin` and
  `the_server_table_starts_nixd_in_edwinclient` put a stand-in `nixd` (a shell script running node) first on PATH,
  give no init.scm, and visit `proj/x.nix`; the stand-in's log is `initialize`, `initialized`,
  `workspace/didChangeConfiguration {"nixd":{"nixpkgs":{"expr":"import <nixpkgs> { }"}}}`, `shutdown`, `exit` after
  `:q`, in edwin and in an edwinclient frame of a running edwind alike.

## Watched files: servers hear of the changes Edwin makes or sees (done)

Asked 2026-11-19 (the Emacs-to-Edwin plan, package `lsp-watched-files`, on lsp-servers and proc-auto-revert):
tell servers about file changes the editor makes or sees through auto-revert polling
(`workspace/didChangeWatchedFiles`); no inotify, so limited to the files Edwin knows about; proved by edwin-lsp.

- **The capability.** `initialize` now offers `workspace.didChangeWatchedFiles` `{dynamicRegistration: true,
  relativePatternSupport: true}`. `client/registerCapability` (answered null, as before, for every method) keeps
  the watchers of each `workspace/didChangeWatchedFiles` registration by its id (an id given again replaces
  them), and `client/unregisterCapability` drops them (its list is `unregisterations`, as LSP spells it). Other
  registrations are still not taken up. The watchers are the child's: a crash (start again) and a shutdown drop
  them, and the new child registers its own. With no registration nothing is sent.
- **Who is told what** (src/lsp.ts, `filesChanged`): each change is a path and LSP's type (1 created, 2 changed,
  3 deleted). Every running session whose watchers match it, under its root (below), is sent the batch's matching
  changes in one notification, with the URI made as a document's is (`file://` and the resolved path). That goes by the
  session's registrations, not by which buffers are attached: a `Cargo.toml`, `go.mod` or `pyproject.toml` in a
  buffer with no server, or another server, still reaches rust-analyzer, gopls or pyright. A change is told only
  where auto-revert looks (`Ed.looksAt`): never under the system's temporary directory (sops's decrypted copies)
  or in a --private session.
- **Where the changes come from**, through a new hook, `Ed.hooks.filesChanged`, which lsp.ts sets only while some
  session has a watcher, so with none a write, a look and a listing do what they did before (no extra stat):
  - `Ed.Store.set` and `Ed.Store.del` (src/editor-core.ts), the one way the editor's writes reach the disk: every
    save and write-file, `:w FILE`, Org's and the notes' writes, grep-edit's write-back. A write asks first whether
    the file was there (one `exists` more per write, only while something watches) and is told as changed or
    created; a removal is told as deleted only when the file was there.
  - global-auto-revert-mode's look (src/editor-prims.ts): an unmodified visited file whose stamp moved is told as
    changed (or created, for a buffer visited before its file existed), whether or not its text could be read; a
    file gone is told as deleted once (`b.disk.gone`, so later looks say nothing more), and its return as created,
    with the same stamp too. The buffer itself behaves as before. Edwin's own save takes the new stamp, so the
    look after it tells nothing more. A modified buffer's file is not looked at (as before: no stat more), so a
    change to it by another program is told only by the buffer's save.
  - a dired listing that global-auto-revert-mode follows (src/dired.ts, `fill`), each time it is read again whole:
    the names that came are told as created and the names that went as deleted. That covers dired's own D, R, C
    and + in a listed directory as well as another program's changes there. A listing cut at its 10000 names
    tells nothing, as which names the cut keeps can change while no file changes.
- **The patterns** (LSP's glob syntax) are the server's text, so they are compiled once at registration, bounded,
  and matched without backtracking: `*` (within a segment), `**` (across them; `**/` any leading segments, none
  too), `?` (one character of a segment), `[...]`, `[!...]` and `[^...]` (one character of a set, or not of it;
  a `]` first is a member, a `[` never closed is itself), `{a,b}` nested to any depth. The matcher walks the parts
  over the set of places in the path each can end at, so a match costs the parts times the path's length whatever
  the pattern (`*a` thirty times then `*b` against 400 `a`s is answered no at once). A pattern of more than 1024
  characters, an empty one, an unclosed brace, braces giving more than 64 alternatives, a `kind` outside 0..7, a
  base that is no `file:` URI and any watcher of another shape are dropped, the registration's other watchers
  kept; a session keeps at most 256 alternatives in all, the watchers past that dropped. A `kind` is the
  WatchKind bits (create 1, change 2, delete 4; absent, all three).
- **What a pattern is matched against:** a relative pattern (`{baseUri, pattern}`, the base a URI or a workspace
  folder) against the path relative to its base; a string pattern starting with `/` against the absolute path;
  any other string pattern against the path relative to the session's root. **Only a path under the session's
  root is ever told**, whatever the pattern: a server that registers `/**`, or a base outside its project, does
  not hear of the other files Edwin writes on the machine (dotfiles, other projects). A server watching a
  directory outside its root (a dependency's checkout, say) therefore hears nothing from there; Edwin rarely
  writes there, and the server reads those files itself.
- **Choices made where the package left one open:**
  - A change is sent at once, one notification a batch (a save, a look, a listing read again), not gathered over
    a delay: the changes come from discrete actions, and the look already batches its buffers.
  - The same change can be told twice: a file Edwin writes in a directory a followed listing shows is told by
    the write and again, as created, when the listing is read again; a server reads the file again either way.
  - A directory removed whole is told as the one deleted name; the files in it are not listed one by one.
  - A string pattern not starting with `/` is matched relative to the root, where VS Code matches it against the
    absolute path: `**/*.rs` matches the same files either way, and `*.toml` here means the root's own.
- **Differences from Emacs:** eglot watches the directories a registration's globs reach through file
  notifications (inotify), so it sees any program's change to any watched file; Edwin has no file notifications
  (proc-auto-revert polls) and sees only the files it visits, the directories it lists and its own writes.
- **Not in it:** files no buffer visits and no listing shows, changed by another program (the risk the package
  names); a rename or copy by dired into a directory no listing shows (the source's listing tells the name gone,
  nothing tells the new one); the writes vc-git makes straight to `host.files` (the rebase todo and message files
  under `.git`); a modified buffer's file before it is saved; any registration other than watched files.
  In edwinclient, edwind's notes (`H.servedPath`) are not left out by name: a frame's write there is told to a
  frame-side server only when the notes lie under that server's root on the frame's machine, where the server
  can read them anyway.
- **Checked by**, on ex44 (the build host). On the first code (0a3b3e1 less one assertion), `nix flake check
  --max-jobs 2` passed every check; then `nix build --max-jobs 2 .#edwin` passed (unit 41 and 3 ignored,
  `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 39 and 1 ignored, the auto-revert terminal test among
  them). After the first review (the suite's log read only to its last newline, a test of registration ids and
  methods, `[^...]` tested), `nix build --max-jobs 2` of `.#checks.x86_64-linux.` `edwin-lsp` (145 passed: 12 of
  them test/lsp-watched-files.test.mts), `edwin-typecheck`, `edwin-autorevert` (11 passed), `edit-dired` (26
  passed) and, as editor-core.ts, editor-prims.ts and dired.ts load in edwind, `edit-lockdown` (6 passed) and
  `edit-security` (21 passed). After the second review (a test for each of the four guards named below, no code
  changed), on the final code, `nix build --max-jobs 2` of `edwin-lsp` (146 passed, 0 failed, none skipped: 13 of
  them test/lsp-watched-files.test.mts, new), `edwin-typecheck`, `edwin-autorevert` (11 passed) and `edit-dired`
  (26 passed), the counts from `nix log`; the full flake check and `.#edwin` were not run again after the first
  code (the later code differs from it only in the suite, this entry and a comment in nix/checks.nix). The final
  suite alone, with the flake's nodejs (24.21.0) and a throwaway HOME, XDG_RUNTIME_DIR and TMPDIR, passed 30
  runs of 30.
  test/lsp-watched-files.test.mts (13), against a stand-in (node) that logs each
  message and sends what a `test/send` notification gives it, over a real directory with host.files shaped as
  host-native.ts's (stamps, `temp`, a tree); absence shown by a watched sentinel written after the change. The
  stand-in may be writing the log's last line while the suite reads it, so the suite parses only the lines
  before the last newline (a part line written by hand is not read):
  - the capability offered; with no watcher `Ed.hooks.filesChanged` unset and a write asking no `exists`; once
    one registers, the hook set and a write told as created;
  - saves: an existing file changed, a new one created, a file of a mode with no server reached, another name
    and a `.fake` outside the root not told; `Ed.Store.del` of a file there deleted, of one not there nothing;
  - kinds 1, 2, 4 and 0, each over a create, a change and a delete;
  - a relative pattern by URI and by workspace folder (`*` within its segment, not under the base nothing), a
    base outside the root nothing, an absolute pattern, a string pattern relative to the root (`top/*.fake`);
    `/**` telling a file under the root and not one in HOME;
  - auto-revert's look: changed (the buffer reverted), deleted once over two looks, back as created, a save
    then a look told once, gone and back with the same stamp told as deleted then created, a file visited
    before it existed not told deleted by the looks before it is there and created once it is, a modified
    buffer's file not told;
  - a followed dired listing: another program's new and removed names, then dired's own D and y; a listing cut
    at 10000 names read again (`dired-revert`) with another set kept telling nothing;
  - a listing opened (a directory with a name of a space in it) telling nothing, then a name made there told;
    a listing read again and now cut (a name past the cut still there) telling nothing, read again and no
    longer cut (the names kept out of the cut there all along) telling nothing, and the next read telling again;
  - unregistering one id (the sentinel's kept), a killed child started again holding none (the hook unset, a
    write not told until it registers again), a shutdown dropping them;
  - registrations: watchers registered for another method, or under a number id, not kept; an id given again
    replacing its watchers (the first ones no longer told), and within the 256 (254 under one id, then 254 others
    under the same id, all kept); an unregistration of another method with a watched id keeping its watchers;
  - nothing under the temporary directory or in a --private session, the same file told outside it;
  - the bounds: `kind` 9, a non-string pattern, 1025 characters, an unclosed brace, 128 alternatives, an http
    base and a string dropped beside a watcher kept; 300 watchers keeping 254 beside the 2 held;
  - the globs through `Ed.lsp.globMatches` (each syntax, `[!...]` and `[^...]`, the refusals, 64 alternatives
    kept), and two patterns a backtracking matcher takes exponential time on answered within a second.
  Each guard was also taken out (or its value changed) and the suite run alone: every one made a test fail: the
  `looksAt` filter, the root confinement, the deleted-once flag, the created-on-return, created for a stamp that
  was null, changed versus created on a write, the `exists` asked only while watched, a removal told only of a
  file that was there, the hook set only with watchers, the unwatch in `lost` and in `shutdown`, the unregister,
  the kind bits, the kind's range, the base's `file:` URI, the pattern's length, the unclosed brace, the
  alternatives bound, the session's 256, `?` and sets not matching `/`, the relative pattern being the root's,
  the listing's diff being told; after the first review, each in a scratch copy of that code: the method filter
  in `register`, the string-id check, the `s.watched.delete(id)` before a registration is counted, the method
  filter in `unregister`, the `^` of `[^...]`, and the suite's reading of the log only to its last newline. The
  second review found four guards no test covered one at a time (the suite passed with each taken out alone):
  `fill`'s `b.autoRevert` (without it, opening a listing, whose first fill diffs against no names, tells every
  name in the directory as created), its `!d.truncated` and its `!l.truncated` (the cut-listing test had both
  true, so each alone was unproved; without one, a listing crossing the bound tells the names the cut keeps out as
  deleted or as created) and the look's `b.disk.stamp !== null` (without it, a buffer visiting a file not yet
  there is told deleted at the next look). The tests above cover them; each of the four was then taken out alone
  in a scratch copy of the final tree (both the .ts and the stripped .js) and the suite run alone: each made
  exactly its test fail (12 passed, 1 failed), the changes told being the fault named here. Two guards first written were
  deleted as redundant, untestable: an unwatch at each start (a start
  again always follows `lost` or a new session, both of which have none), and a check that a listing read again
  is of the same directory (a dired buffer only ever lists its own); and a generation check on the registration
  request (an old child's request after `lost` can only fill a session that is not running or is replaced, which
  nothing reads).

## Servers in the project's direnv environment (done)

Asked 2026-11-19 (the Emacs-to-Edwin plan, package `lsp-direnv`, on lsp-watched-files and proc-direnv): server
lookup and start use `Ed.proc.envFor`; proved by edwin-lsp: a server only on the direnv PATH is found.

- **Every start of a server** (src/lsp.ts, `launch`) asks `Ed.proc.envFor` for the session's root: the first
  start in a root, a start again after a crash (lost's timer), the new session eglot-reconnect makes, and a start
  again of a session that had given up. The child is spawned with what direnv gives as its `env`, so its program
  is looked up on that PATH (the desktop program's spawn and the suites' stand-in both look the program up on the
  child's PATH). direnv runs in the root (the nearest directory up with a `.git` or `.jj`), so the `.envrc` used
  is the nearest one at or above the root. envFor's cache means a start again runs no direnv while that `.envrc`
  is unchanged; a changed one is asked again at the next start. With no `.envrc` above the root direnv is not run.
- **The start contract changed.** A start used to spawn at once and throw on a missing program. Now the session
  is kept at once (state `starting`, its buffers attached, eglot-mode on) and the child is spawned when envFor
  answers. A visit never waits for direnv, which can take up to envFor's 120 s for nix-direnv. A second start in
  the root meanwhile (another buffer, M-x eglot) uses the same session: one direnv, one server. A shutdown
  (eglot-shutdown, eglot-shutdown-all, quitting, a reconnect) while direnv runs means that start spawns nothing.
- **Failures.** A missing program (missing on the direnv PATH too), or no environment (envFor rejecting), at a
  start the user or a visit asked for: `eglot: …` is said and the session shut down, so no session is kept, its
  buffers are detached and eglot-mode is off, as before, but once direnv has answered rather than at once. At a
  start again after a crash it counts as an end (lost), as before.
- **Waiting and C-g.** M-x eglot and eglot-reconnect return once the child runs, so a missing program is still
  the command's error (process-error). While they wait for direnv every key is held, as in compile, and C-g quits
  the wait only: the start goes on. A start no command waits on (a visit, eglot-mode, a start again) asks
  envFor with a new option, `{quit: false}`. Without it, envFor registers every wait as interruptible, so a C-g
  typed meanwhile would be swallowed (no keyboard-quit), kill direnv and fail the start. The refusals (the image's
  replay, a web frame, edwind's host, no server for the mode, no file on this machine) still throw at once, before
  any wait.
- **Secrets.** The environment goes to the spawn and nowhere else: it is not kept on the session, logged or
  shown (envFor keeps it in this frame's memory, as before). Only `direnv export json` is ever run, never
  `direnv allow`.
- **Choices made where the package left one open:**
  - The environment is the root's, not the visited file's directory's: there is one server per root, so an
    `.envrc` below the root (a subproject of a monorepo) is not used for that root's server.
  - A C-g that stops a direnv run shared with a command (compile in the same root, which joins envFor's run)
    also fails a server start waiting on that run: it is said, eglot-mode goes off, and M-x eglot starts it again.
  - A session that had given up and fails again when started again is now dropped. Before, it stayed given up and
    the buffer was not attached.
- **Existing tests changed** to the new contract. test/lsp.test.mts awaits M-x eglot before counting spawns; the
  missing program is an `assert.rejects`, and the forgotten session is waited for; the doubling-delays test counts
  only the server's spawns. That last change is needed because those suites' `host.files` give no stamp, so envFor
  tries direnv at every start (not on the check's PATH: the try throws and the environment is plain).
  test/lsp-docs.test.mts counts the visit's spawn once the server is ready, and waits for eglot-mode to go off
  after a missing program. test/format.test.mts waits after visiting a Nix file before toggling format-on-save-mode:
  the visit's start of the table's nixd (missing from that check) now says `eglot: … cannot run nixd` once envFor
  has answered, a moment after the visit, which overwrote the toggle's message. In use, that message likewise comes
  a moment after the visit rather than during it.
- **Differences from Emacs:** envrc.el sets `process-environment` per buffer, from the buffer's directory, and
  eglot starts the server with the environment of the buffer that started it. Here it is always the root's. There
  is no envrc-reload: after editing an `.envrc` or running `direnv allow` in a shell, eglot-reconnect picks it up.
- **Not in it:** a `direnv allow` command; a mode-line indicator; starting running servers again when their
  `.envrc` changes (the next start sees the change).
- **Checked by**, on ex44 (the build host). The full flake check ran on the code before a last comment rewrap in
  src/lsp.ts and the README row's wording; `edwin-lsp` (152 passed) and `edwin-typecheck` were rebuilt on the final
  code. On the code before the rewrap:
  `nix flake check --max-jobs 2 --keep-going` built every check but `edwin-bench`, which failed one timing
  budget ("the shadow stack costs more than the limit") at a load average of 18. Rebuilt alone at a load of 6
  it passed. The counts from `nix log`: `edwin-lsp` 152 passed, 0 failed, none skipped (6 of them
  test/lsp-direnv.test.mts, new), `edwin-format` 16 passed, `edwin-proc` 13 passed, `edwin-typecheck` passed. An
  earlier flake check, on the code before the format.test.mts change, failed only `edwin-format` (the message
  above). `nix build --max-jobs 2 .#edwin` passed on that earlier commit, which differs from the final code only
  in test/format.test.mts and this entry (unit 41 passed and 3 ignored, `tests/gui.rs` 5 and 1 ignored,
  `tests/terminal.rs` 39 and 1 ignored, its stand-in nixd now started after envFor). One earlier `edwin-lsp`
  build failed lsp.test.mts's 'a broken stream and an initialize past its time count as ends' (the hung stand-in
  logged a `$/cancelRequest`), a known occasional race; it passed when rebuilt.
  test/lsp-direnv.test.mts (6, new). It puts a stand-in direnv (node, `export json` only, anything else exits 2)
  first on PATH, and uses a stand-in server reached only through a project's `bin/` and logging its
  `LSP_FROM_DIRENV`, with host.files giving stamps as host-native.ts does. The real direnv is never run.
  - M-x eglot in a file under `sub/` of a project whose `.envrc` is at the root: one direnv,
    `['direnv','export','json']` in the root; the server spawned in the root with the root's `bin` first on PATH and
    the `.envrc`'s variable, initialized and logging it. The same server in a project with no `.envrc`: no direnv,
    `cannot run` rejected by the command, no session kept, eglot-mode off.
  - A crash's start again with the `.envrc` unchanged (no direnv run, the kept environment), then with it
    rewritten (direnv again, the new value), and eglot-reconnect after another rewrite (a new session, the newest
    value in the server's log).
  - A visit while direnv takes 600 ms: eglot-mode on and the session `starting` with no child at once; a second
    buffer of the root turned on by eglot-mode on the same session; one direnv; C-g typed meanwhile leaves direnv
    running; one server, with the environment.
  - M-x eglot during a 600 ms direnv: C-g rejects the command with quit, the session stays `starting`, and the
    server starts once direnv answers.
  - eglot-shutdown during a 300 ms direnv: no server, the session stopped and not kept. Then a session starting
    there reconnected during direnv: one server, the reconnected session's.
  - envFor stubbed to reject: M-x eglot rejects with its error; a visit's eglot-mode goes off, `eglot: …` is
    said, and no session is kept.
  On the final code, each guard was taken out alone in the worktree and the suites run alone (the stripped
  tree, a throwaway HOME,
  XDG dirs and TMPDIR, system direnv off PATH), each making its test fail: the `env` given to the spawn (5 of 6
  fail), the `starting` check before the deferred spawn (the shutdown test and the no-environment test), the
  failure handler on the start (the first and the no-environment test), `{quit: false}` in lsp.ts and its
  handling in proc.ts (the slow-visit and the M-x eglot C-g tests), the `&& p` in the connection's onClose that
  keeps a failed first spawn out of lost (lsp-direnv's first test, and in lsp.test.mts and lsp-docs.test.mts the
  missing-program and gone-program tests), envFor at a start again (the crash test), M-x eglot's wait (three
  tests), and eglot-reconnect's check that a session came back before waiting on it (lsp.test.mts's two
  shutdown-all-while-reconnecting tests). Two guards first written were deleted as unreachable: a gen check beside the `starting` check (a session
  only starts again from lost or from given up, both of which need a child, so no second start is ever pending)
  and a separate settling of a failed start's waiters (the shutdown that follows settles them).

## Backends declared in init.scm reach edwind's models (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `ai-init-backends`): make sure a backend declared in the owner's
init.scm is what edwind's models and agent use, filling what is missing between scm/models.scm, scm/gptel.scm and
server/models.mts, with a backend naming a credential by its LoadCredential name.

- **What was missing.** edwind evaluated init.scm inside `Ed.boot`, before its modules were installed, so
  `gptel-make-openai`, `gptel-make-anthropic` and `credential` were unbound there: a backend in init.scm failed with
  `Unbound variable: credential`, the rest of the file was skipped, and the error went to edwind's `*Messages*`
  only. No backend declared in init.scm had ever reached the models.
- **The fix (server/main.mts, ex44's public edwind too).** edwind boots with `deferUserInit` and runs
  `Ed.loadUserInit()` after the modules are installed and before the image log is replayed: shipped Scheme, the
  modules' Scheme, init.scm, then the image log, whose entries were made after init.scm had run. The file is still
  read through the authority (`host.userConfig`), and safe mode still skips it (`host.userConfig` answers nothing).
  An error is reported in `*Messages*` as before and now in the log too (`start` `init_error`, the error's text,
  which is what the evaluator reports, never a credential's bytes: a handle prints as `#<credential NAME>`), and
  edwind starts all the same. Each form is evaluated with a fresh op budget, as at boot.
- **Credentials.** `(credential NAME)` is unchanged: NAME must be one edit.json binds to an origin
  (`models.credentials.NAME.origin`, or a backend's `credential`). No form binds a key to an origin, so a form
  run by any client sends a key nowhere the configuration did not name (R14.4); an init.scm naming an unbound
  credential is an error reported as above. On a desktop the fleet gives the file as
  `programs.edwin.daemon.credentials.NAME` and the origin as `daemon.settings.models.credentials.NAME.origin`
  (ai-daemon-models), then init.scm names it: `:key (credential "NAME")`.
- **The guard.** Served frames and the desktop program read the same init.scm without the models module (frames
  through `user-init`, before their server stubs exist, with one handler around the whole file), so an unguarded
  `(credential ...)` would end the rest of the owner's init.scm in every frame. Backend forms go under
  `(when (featurep 'models) ...)`: models.scm provides `models` in edwind only. Its header shows the idiom;
  ai-fleet-backends is to use it.
- **What else the new order changes.** The modules' own Scheme (threads.scm, debug.scm, process.scm,
  notes-syntax.scm, models.scm, pi-tools.scm) used to be evaluated after init.scm and overwrote what init.scm set
  with `define` (for example `notes-index-ignore`); now init.scm's settings win. The notes index's first scan
  starts during the notes module's install, so it still uses the shipped ignore list; later scans use
  init.scm's. The buffers restored from their journals, now before init.scm, run no Scheme (their mode is set by
  name, no hook runs), so nothing of init.scm is missed there. On ex44's public edwind init.scm can now call the
  modules' primitives at boot; the image log replayed at the same point already could, and configDir (where
  init.scm lives, writable by edwind) is unchanged, so no client gains a capability it did not have.
- **Not in it:** presets (there are none in edwind yet: `gptel-make-preset` is the frame's src/ai.ts, and
  ai-presets-menus comes later) and mail settings (mail in Edwin was declined, decision 5). gptel.scm and
  server/agent.mts needed no change: gptel's commands and new pi sessions already take the current
  `gptel-backend`. No new file, so no new check: the tests are in the suites `edit-security` and `edit-frame`
  already run.
- **Checked by** `nix build .#checks.x86_64-linux.edit-security`, whose test/models.test.mts now starts an edwind
  per case with an init.scm and a credentials directory: a guarded `gptel-make-openai` on the loopback fake
  endpoint with `:key (credential "local-key")` (bound in edit.json) is listed by `model-backends` and
  `gptel-backends`, usable and current; `gptel-request` reaches `/v1/chat/completions` with `Bearer <key>`; a new
  pi session starts on it; the usage line names it. An init.scm naming an unbound credential, and one that does
  not read, are reported in `*Messages*` and the log, the forms before the error hold, and edwind serves. With
  `EDWIND_SAFE=1` the file is not read. The key is in no message, log line or file edwind kept. With the
  main.mts change put back, the first two of these fail (`Unbound variable: credential`). test/frame.test.mts
  (`edit-frame`) boots a served frame on an edwind whose init.scm has a guarded form: in the frame
  `(featurep 'models)` is false, the guarded form is skipped and the rest runs with no error; in edwind all three
  hold.
  Also passed: `edit-lockdown`, `nix build .#edwin`, and `nix flake check --keep-going` but for `edwin-bench`
  (shadow stack 15.0% against its 10% limit) and `edit-crash` (R16.5's random SIGKILL run: "the history lost
  acked batches"), both under the load of the parallel build; each passed when run again alone (7.8%; 7 of 7).

## next-error: one error list, M-g n and :cn (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `proc-next-error`). A shared error list with M-g n / M-g p
and :cn, :cp, :cc, for the producers that come later (compilation errors, grep, LSP diagnostics).

- **`scm/next-error.scm`** (new; sources.rs SCM, console/manifest.json, both pages' SCM lists, CONFIG as a lazy
  file after `prog.scm` and before `init.scm`, so init.scm can rebind its keys). The frame holds one list;
  `(next-error-set-list! ENTRIES)` replaces it, each entry `(FILE LINE [COLUMN [MESSAGE]])` with LINE and COLUMN
  from 1 and COLUMN in characters, and gives the count. The whole list is checked before it is recorded (a FILE
  that is not a non-empty string, a LINE or COLUMN that is not a positive integer, a MESSAGE that is not a
  string, a wrong length), so a refused list leaves the old one. A new list starts again at its first entry. The
  producers are TypeScript and call it through `L.call`; they expand their relative file names first, since FILE
  is opened as `find-file` opens it.
- **Commands.** `next-error` (`M-g n`, `M-g M-n`) and `previous-error` (`M-g p`, `M-g M-p`) take a prefix count;
  `first-error` goes to the first, or the Nth with a prefix. Ex: `:cn[ext] [N]`, `:cp[revious] [N]` and `:cN[ext]
  [N]`, `:cc [N]` (`:cc` alone visits the current error again, or the first). Each step visits the error's file,
  puts point on its line and column, shows `(I of N) MESSAGE` (`FILE:LINE` when there is none) and records where
  point was in the jump list (`C-o` comes back within that buffer; the jump list is per buffer). A step by key
  pulses the line; an ex step does not, since the command the pulse hook sees is `evil-ex`. Past either end, with no list, with a count past the list or a count that is
  not a positive integer, it refuses and point stays. A file that no longer exists is refused by name, `(I of N)
  FILE: no such file`, with no buffer made and no jump recorded; that error still becomes the current one, so the
  next step goes past it. Whether it exists is asked by `location-missing?` (src/editor-prims.ts) where the frame
  opens the file itself: the desktop program asks its file system (`host.files.exists`, the file not read), a page
  with no edwind its browser store. A file edwind opens is not asked here, since it is on edwind's machine: in a
  served page every location, in the desktop program attached to edwind (local or remote) one under the notes
  directory (`hooks.servedPath`, as its visit hook decides). `:h` lists the ex commands.
- **`visit-location FILENAME LINE [COLUMN]`** (src/editor-prims.ts): visits and puts point on the line and column,
  each clamped (a line past the end goes to the last line, the empty line after a final newline being none; a
  column past the end of its line to its end, which Normal state shows on the last character; a bignum line or
  column is clamped the same way). COLUMN counts characters: a character outside the Basic Multilingual Plane (a
  surrogate pair) is one. In a served frame a note is opened by edwind and the visit answers with a promise, which
  frame Scheme cannot wait on: the primitive places point when the buffer arrives and returns the promise, which
  the command loop waits on; a visit edwind refuses shows edwind's reason and leaves point.
- **Choices and differences from Emacs and Vim:** an error is found by its line number when it is visited, not
  followed by a marker from when the list was made, so lines added above it since move it. Counts on the ex
  commands are an argument (`:cn 3`, `:cc 3`): Vim's leading count (`:3cn`) is parsed as a line range of the
  current buffer, as for every ex command here, and is not supported. Emacs asks for the directory of a file it
  cannot find; here it is refused. Steps do not wrap. The list is the frame's own, not shared with edwind or other
  frames. A note that is gone is not refused: the served visit opens a note as `find-file` does, creating it, so
  it opens as an empty edwind buffer (the file is written only when it is saved). The jump is recorded before a visit
  that waits for edwind, so one edwind refuses still leaves a jump at the unmoved point.
- **Not in it:** the producers (proc-compile-errors, proc-grep, lsp-diagnostics), a list buffer (`:clist`,
  `:copen`), `:cfirst`, `:clast`, `C-x \``, `next-error-follow-mode`, and RET on a row of a producer's buffer.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-next-error`, `test/next-error.test.mts` (10): a
  list seeded across three files, two of them not open, stepped through by `M-g n`, `M-g M-n`, `:cn`, `:cnext 3`,
  `:cp`, `:cp 2`, `:cN`, `M-g p`, `M-g M-p`, `C-u 2 M-g p`, `:cc 1`, `:cc4`, `:cc` and `first-error`, asserting the
  file, line, column and message each time, and that a visited file opens in its mode; the refusals at both ends,
  with an empty list, `:cc 5` of 4, `:cn x` and `:cn 0`, point not moving; a new list starting again; clamping of
  line and column; an edited open buffer counted afresh; a file that is gone; every malformed entry refused with
  the old list kept; `C-o` back after an `M-g n` and after a `:cn` (the `:cn` case fails on the first version,
  which marked the commands `evil-jump`: an ex command runs inside `evil-ex`, so nothing was recorded). Added
  after review, each failing on the version before it: a refused step leaves the jump list as it was; column 3 of
  `😀😀xy` is `x` and column 2 the second emoji, and a bignum line and column are clamped; a served page's note,
  absent from the store, goes to a visit hook that answers 20 ms later and gets point, and one the hook refuses
  leaves point with the hook's message (the version before refused both as `no such file` without calling the
  hook); in the desktop program attached to edwind, with `host.files` and `hooks.servedPath` set as
  native/js/main.ts sets them, a gone note goes to edwind unasked, a gone local file is refused with no file read
  and no buffer made, and a present one is visited.
  Also passed after the review fixes: `edwin-headless` (21; the page's SCM list), `edwin-prog` (17),
  `edwin-scheme` (38), `edwin-typecheck`, `edit-security` (21) and `edit-lockdown` (6), since CONFIG also runs on
  edwind; `nix build .#edwin` (unit 17, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 34; the first try
  failed with Xvfb not starting under load, the retry passed) and `nix flake check` (all checks passed; a run
  before that failed `edit-agent` on a 10 s timeout under load, which passed alone and in the full run after).

## prog-mode and define-language (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `lang-prog-mode`). A base programming mode, and one form that
declares a language: the files that open in it, its comment syntax, its indent width and its hooks. Before, every
file but Scheme, Org and Markdown opened in fundamental-mode.

- **`scm/prog.scm`** (new; sources.rs SCM, console/manifest.json, both pages' SCM lists, and CONFIG as a lazy file
  after `markdown.scm` and before `init.scm`, so the user's init.scm can declare a language again). `prog-mode` is a
  `define-derived-mode` with no parent; `prog-mode-hook` runs in every language's buffers.
- **`(define-language MODE NAME :files REGEXPS [:comment (LINE [BLOCK-START BLOCK-END])] [:indent N] BODY...)`**
  makes MODE, shown as NAME, a mode derived from prog-mode (so it has MODE-map and MODE-hook), puts `(REGEXP . MODE)`
  on `auto-mode-alist` after the entries already there (Markdown and Org stay first), declares the comment syntax
  through `set-comment-syntax!`, and sets `tab-width` (TAB's stops) and `evil-shift-width` (`>` and `<`) to N
  buffer-locally whenever the mode is turned on; BODY runs then too, after prog-mode's. Option values are
  evaluated. Declaring MODE again replaces its patterns, comment syntax, indent and body. It refuses: a MODE that
  is not a symbol, a NAME that is not a non-empty string, no or an empty `:files`, a pattern that is not a
  non-empty string or does not compile as a JavaScript regexp (with no flags, as `auto-mode-alist`'s lookup
  compiles it), an `:indent` that is not a positive integer, a `:comment` that is not a list (and what
  `set-comment-syntax!` refuses), an unknown keyword or one without a value. All of it is checked before anything
  is recorded, so a refused declaration leaves no entry in `languages`, `comment-syntaxes` or `auto-mode-alist`
  and makes no mode.
- **A visit turns the mode on.** `visit` (and the served frame's visit, `src/sync.ts`) set a buffer's mode from
  its name without running the mode; now a mode derived from prog-mode is turned on (`Ed.turnOnVisitedMode`, by
  `switchMajorMode`) before `find-file-hook`, as Emacs's set-auto-mode does, so the indent and hooks apply to a
  file opened by name. `write-file` to a language's name does the same. Other modes (Org, Markdown, Fundamental)
  are set as before, without running their hooks: changing that is not this package's.
- **The languages (decision 8: the plan's default, from init-prog.el and the languages later packages name):**
  Rust 4, Nix 2, Go 4, C (`.c`, `.h`) 4, C++ 4, Java 2 (the Google style init-prog.el formats with), C# 4, Python 4,
  JavaScript 2, TypeScript 2, TSX 2, JSON 2 (`.json`, `.jsonc`, `flake.lock`), YAML 2, TOML 2, Shell 2 (`.sh`,
  `.bash`, `.envrc`), Terraform 2 (`.tf`, `.tfvars`, `.tofu`), GDScript 4, Just 4 (`justfile` in any case,
  `.justfile`, `.just`), Meson 4, NASM 4 (`;`), Nginx 4 (`nginx.conf`, `.conf` under a `nginx/` directory), Typst 2.
  Comments: `//` with `/* */` for the C family, JavaScript, TypeScript and Typst; `#` for the rest, with `/* */` in
  Nix and Terraform; `;` in NASM. Patterns are JavaScript regexps anchored at the end, and at a `/` or the start for
  whole names, because a frame tries the name as given and edwind the base name.
- **Differences from Emacs:** JSON has no comments in Emacs's json-ts-mode; here it takes `//`, the JSONC comment
  (tsconfig.json), as js-json-mode does. C takes `//` rather than c-mode's `/* */`. Go and GDScript indent with
  spaces (gofmt and Godot use tabs; the formatter packages turn them back); there is no `indent-tabs-mode` per
  language, since `>` only ever inserts spaces. The Emacs ts-mode names (rust-ts-mode) are not used: one name per
  language. Matching a file name is case-sensitive: `X.RS`, `x.JSON` and `Main.C` open in fundamental-mode, where
  Emacs retries case-insensitively (`auto-mode-case-fold`) and opens `.C` in c++-mode. A pattern that wants both
  cases says so, as Just's does.
- **edwind loads it too** (CONFIG runs on the server), so a file edwind opens gets its language's mode, and every
  mode is a command in the primitive registry. `edit-security`'s R16.15 test refuses registry names that look like
  a JavaScript escape hatch, among them any starting with `js`; it now exempts exactly `js-mode` and `json-mode`
  (Emacs's names, mode switches only) and asserts each is exactly the mode command define-language makes (a
  command with rust-mode's arguments and source, the mode-switch documentation, a declared language derived from
  prog-mode), and still refuses every other such name.
- **Not in it:** highlighting, indentation rules, imenu (the tree-sitter packages of phase 4), formatting, LSP.
  Scheme, Emacs Lisp, Clojure and Common Lisp stay as they are (`.el` still opens in scheme-mode, `.clj` in
  fundamental-mode; scheme-mode does not derive from prog-mode): lang-lisp-modes does them. No nushell mode (not in
  init-prog.el). No `.editorconfig` (lang-editorconfig) and no `interpreter-mode-alist` (`#!` lines).
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-prog`, `test/prog.test.mts` (17, 7 new): every
  declared language has a sample file name and each opens in its mode by `:e`, and from paths, with names that must
  not be taken (`site.conf`, `x.json.bak`, `init.el`, `.md`, `.org`); a visit makes the indent buffer-local (`>>`
  shifts 4 in Rust, 2 in Nix, 2 in a text buffer), runs prog-mode-hook and the mode's hook once, and not again on a
  second visit; gcc writes `//`, `#` and `;`; BODY sees the indent; a second declaration replaces the first (one with no `:comment` falls back to `#`);
  write-file to `.go`; the refusals, among them a MODE that is not a symbol, a NAME that is not a string and a
  pattern that does not compile, each leaving nothing recorded (these fail on the first version, which recorded a
  string MODE's patterns before define-derived-mode refused it); `X.RS`, `x.JSON` and `Main.C` stay in
  fundamental-mode. After the review fixes, re-run on ex44: `edwin-prog` (17), `edit-security`, `edwin-headless`,
  `edwin-scheme`, `edwin-markdown`, `edwin-typecheck`, `edit-lockdown` and `edit-frame`, all exit 0; `nix build
  .#edwin` and `nix flake check` were not re-run after them. The visit test, BODY, redeclaration and write-file cases fail with
  `turnOnVisitedMode` disabled. The served frame's visit (`src/sync.ts`) has no test of its own: `edit-frame`
  passing shows only that it still opens files. Also passed: `edwin-headless` (21), `edwin-markdown` (20), `edwin-scheme` (38),
  `edwin-typecheck`, `edit-lockdown` (6), `edit-security` (21), `nix build .#edwin` (unit 17, `tests/gui.rs` 5 and 1
  ignored, `tests/terminal.rs` 32) and `nix flake check` (exit 0).

## Tree-sitter grammars from Nix (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-grammar-bundle`). The tree-sitter grammars and query files
of the languages Edwin declares, built by Nix into one directory the edwin package points at, for the tree-sitter
packages after it (lang-syntax-native loads them; highlighting, imenu and indentation use the queries). Nothing in
Edwin reads the directory yet.

- **`nix/grammars.nix`** (new; the flake's `packages.edwin-grammars`): for each of the 22 modes `scm/prog.scm`
  declares, one directory NAME holding `parser.so` (a link to the grammar's library) and `queries/KIND.scm` for the
  standard tree-sitter query kinds the grammar has (highlights, injections, locals, tags), and `grammars.json`,
  mapping each NAME to its `mode`, `symbol` (`tree_sitter_NAME`, the library's entry point), `queries` (the kinds
  there) and `source`. The names: rust, nix, go, c, cpp, java, c_sharp, python, javascript, typescript, tsx, json,
  yaml, toml, bash (sh-mode), hcl (terraform-mode), gdscript, just, meson, nasm, nginx, typst. Every one has
  highlights; the queries add up to 893 patterns. The bundle references the 22 grammar outputs (18 MB) and through
  them only the C libraries they link (glibc, libgcc); the query files are copies, so no source tree stays referenced.
- **Where the grammars and queries come from (decision 8; the plan states no default, so the simplest):**
  nixpkgs' `tree-sitter.builtGrammars`, with each grammar's own queries, composed in the order its
  `tree-sitter.json` lists them, each file followed by a newline: C++'s highlights are C's then its own;
  JavaScript's are its highlights, highlights-jsx and highlights-params; TypeScript's and TSX's were their own then
  JavaScript's (TSX with highlights-jsx between), as tree-sitter-typescript's `tree-sitter.json` names them from
  its node_modules, and since lang-syntax-highlight are JavaScript's first (TSX's then highlights-jsx), their own
  last, as the later pattern wins; their injections are JavaScript's. Just's queries are `queries-src`, which its
  `tree-sitter.json` names (`queries/just` is the copy for Neovim); Typst's are `queries/typst`. HCL and GDScript ship
  no queries: both are Helix's (nixpkgs' `helix`), the grammar at the revision Helix pins
  (`helix.passthru.tree-sitter-grammars`) and the queries from its `runtime/queries`, since Helix's GDScript
  highlights do not compile against nixpkgs' GDScript grammar (6.1.0). Helix's queries use only tree-sitter's own
  predicates (`#match?`, `#set!`), unlike Neovim's (`#lua-match?`). Terraform files use the HCL grammar.
- **Loaded with dlopen from the store, not linked in (decision 8):** each library stays its own file, so a grammar
  can change without rebuilding the program, and the program's build stays as it is. Handed to lang-syntax-native as a
  requirement: load grammars only from this directory, never from a path a buffer or the user's Scheme gives.
- **The package points at it:** `nix/edwin.nix` takes `grammars` and links it as `share/edwin/grammars`, a path the
  program can find from its own executable; the install check tests that `grammars.json` is there. edwind and
  `edwin-web` do not get it: the server never parses, and web frames keep the TypeScript lexers.
- **Differences from Emacs:** the capture names are the grammars' own (and Helix's for HCL and GDScript), not the
  treesit font-lock features of the Emacs modes; lang-syntax-highlight maps them to faces. Query kinds that are an
  editor's own dialect (folds, indents, textobjects) are left out: the indent packages add Edwin's indent queries.
  Left out too: Nix's `locals.scm`, which upstream keeps as comments only (no patterns), and Helix's GDScript
  `tags.scm`, which compiles against neither GDScript revision (`Impossible pattern`).
- **Not in it:** loading or parsing (lang-syntax-native), faces, indentation, the Lisp languages (Scheme, Emacs
  Lisp, Clojure: lang-lisp-modes), nushell (not declared), tree-sitter in web frames.
- **Checked by**, on ex44: `nix build .#edwin-grammars` (22 directories, each a `parser.so` and its `queries/`, and
  `grammars.json`); `nix build .#checks.x86_64-linux.edwin-grammars` (new; `test/grammars.py` with nixpkgs'
  py-tree-sitter 0.25.2, warnings as errors): every mode `scm/prog.scm` declares has exactly one grammar and the
  bundle holds nothing else; each `parser.so` loads, exports its symbol and gives a language of an ABI version
  py-tree-sitter 0.25.2 accepts (13 to 15, the same range as nixpkgs' tree-sitter 0.26.11, whose
  `TREE_SITTER_MIN_COMPATIBLE_LANGUAGE_VERSION` is 13; the Nix grammar is ABI 13, the rest 14 or 15); each query file `grammars.json` lists is there, alone in `queries/`, has patterns
  and compiles against its grammar. It failed on the first bundle, on Nix's empty `locals.scm` and Helix's GDScript
  `tags.scm`, both since left out; Helix's GDScript highlights fail against nixpkgs' GDScript grammar, which is why
  the bundle takes Helix's. Also passed: `nix build .#edwin` (its install
  check finds `share/edwin/grammars/grammars.json`; unit 22, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 35)
  and `nix flake check` (exit 0, all checks passed).

## ws-butler: trailing blanks trimmed on save from the changed lines only (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-ws-butler`): on save, trailing whitespace is removed only
from the lines the session changed. Before, `ws-butler-mode` (src/extras.ts) stripped the trailing blanks of every
line of a Scheme buffer on each save, by replacing the whole text, and did nothing in other programming buffers.

- **`ws-butler-mode`** (now in `scm/prog.scm`, still `#t` by default): with it on, saving a modified, writable buffer
  whose mode derives from prog-mode, or a Scheme buffer (scheme-mode, scheme-interaction-mode), deletes the trailing
  spaces and tabs of the lines that differ from its file, from `before-save-hook`, and leaves every other line as
  it is. This is the scope the owner's Emacs had (`ws-butler-mode` on `prog-mode-hook`, init-ui.el), where Emacs
  Lisp is a prog-mode. `(set! ws-butler-mode #f)` turns it off.
- **Which lines changed: a line diff against the file at save time.** `(buffer-changed-lines)` (src/editor-prims.ts)
  reads the visited file from the store and returns the lines of the buffer that differ from it, as `(FIRST . LAST)`
  line numbers; every line when the file does not exist yet; `#f` for a buffer with no file, a buffer edwind saves
  (`b.shared`: its file is on edwind's side), or a file the store cannot read (the desktop program reads `null` for
  a file that exists but is not UTF-8 or not readable, as for an absent one; `host.files.exists` tells them apart).
  The lines come from `Rope.changedLines` (src/text.ts), the hunks of the same line diff `Rope.diffLines` takes,
  before those are shrunk to characters: an edit at a line's start, a line added and two lines joined are changed
  lines; a hunk that only deletes lines changes none, so the lines around a deleted line are left alone.
- **The trim** (`(delete-trailing-blanks RANGES)`, src/editor-prims.ts): each line's trailing spaces and tabs
  deleted, all of them as one `applyOps` batch, so point, the other windows' points and the markers move as for
  any deletion: point and the mark keep their line and column, and point among the deleted blanks ends up at the
  line's end. The deletions are part of the change that is saved; an unmodified buffer is not touched (before, a
  Scheme buffer was modified by the trim before `save-buffer` said there was nothing to save).
- **Cost**, timed on ex44 in the headless runtime, `(save-buffer)` of a `.ts` file whose every line ends in two
  blanks: one line edited in 100,000 lines 25 ms, in 200,000 lines 72 ms (the line diff); a new file of 100,000
  lines, all trimmed, 0.6 s, of 200,000 lines 1.6 s; 1,500 lines edited across 200,000 (past the diff's limit, so
  every line between the first and last edit is trimmed) 2.0 s. The large cases are the rope's cost per deletion
  (each splice brings its chunk offsets up to date), not the diff.
- **Choices**, each reversible:
  - The baseline is the file as it is now, read at save time, not a record of the session's edits: no state per
    buffer and no hook on every edit, and every way a buffer comes to match its file (a visit, a save, a revert,
    `:e!`) is covered. A line changed and changed back counts as untouched. When another program changed the file
    since the visit, its changed lines count as changed too: the trim runs first, then the save asks about the
    supersession as before.
  - Past the line diff's limits (1,000 differing lines, 5,000,000 units of work) `changedLines` gives the lines from
    the common prefix of characters to the common suffix as one range, so those are trimmed.
  - The decision (the variable, the modes, the hook) is in `scm/prog.scm`, where the plan puts the package; the
    diff and the deletions are two TypeScript primitives, for speed (a first version deleting line by line in
    Scheme took 1.0 s for 100,000 lines). prog.scm runs in edwind too (CONFIG), so a `save-buffer` evaluated in
    edwind's image trims there, reading only the file being saved.
- **Differences from Emacs** (ws-butler.el): Emacs marks the changed lines with text properties as they are edited
  and trims those; here the diff against the file decides. Emacs keeps the blanks before point in the buffer after
  the save (written without them, restored after); here they are deleted from the buffer too, point going to the
  line's end. No `ws-butler-keep-whitespace-before-point`, no trimming of trailing blank lines at the end of the
  file, no `ws-butler-global-exempt-modes`.
- **Not in it:** Org, Markdown and text buffers (not prog-mode, as in the owner's Emacs). Buffers edwind serves
  (a served page's, and the desktop program's under the notes directory): their save is a message to edwind,
  which writes the text without running `save-buffer`, so nothing trims them; before, the frame trimmed a served
  Scheme buffer's every line before sending the save. The first save of a buffer with no file (the name asked
  for by `save-buffer`) trims nothing, as the file is not yet known when `before-save-hook` runs; a buffer opened
  by `:e NEW-FILE` has its file and is trimmed throughout. No per-buffer switch (`ws-butler-mode` is one global
  variable). `write-file` runs no `before-save-hook`, as before. `.editorconfig`'s `trim_trailing_whitespace` is
  lang-editorconfig's.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-prog`, `test/prog.test.mts` (25, 8 new): a
  visited `.nix` file with dirty lines, one line edited and saved, keeps the other lines byte for byte and loses the
  edited line's blanks; an edit at a line's start, an added line and a joined line are trimmed, the lines around a
  deleted line are not; a new `.scm` and a new `.py` file are trimmed throughout (as the headless case still checks); saving an
  unmodified buffer, and one changed and changed back, leaves the file as it was; `ws-butler-mode` `#f`, and `.txt`,
  `.org` and `.md` buffers, trim nothing; point and the mark keep their line and column, point among the trimmed
  blanks goes to the line's end; `buffer-changed-lines` on a visited, a new and a fileless buffer, and
  `Rope.changedLines` with the limit forced to 0 (the one-range fallback); `delete-trailing-blanks` on given lines, a
  last line with no newline, a range past the end, and refused in a read-only buffer. With every line trimmed instead (what a
  Scheme buffer had before) 4 of the 8 fail. Also passed: `edwin-headless` (21, its ws-butler case unchanged),
  `edwin-linediff` (6), `edwin-scheme` (38), `edwin-typecheck`, `edit-security` (21), `edit-lockdown` (6) and
  `nix build .#edwin` (unit 22, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 35), each exit 0; `nix flake check` exit 0 (its first run stopped at `edwin-bench`, whose
  shadow-stack timing was 26.8% against a 10% limit while ex44's load average was 22; built alone it passed at
  7.5%, and the whole check then passed with `--keep-going`).

## Tree-sitter in the native program (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-syntax-native`): tree-sitter 0.26 in the desktop
program, with natives to load a grammar, parse and query, for the tree-sitter packages after it (incremental
reparse, highlighting, imenu, expand-region, indentation). Nothing in the core calls them yet.

- **`native/src/syntax.rs`** (new), on the `tree-sitter` crate 0.26.13 (the runtime linked in, its `std` feature
  for the `#match?` regexes) and `tree-sitter-language`: a grammar of the bundle (`nix/grammars.nix`) loaded by
  its name, a text parsed into a tree, a query of the bundle's run over it. `build.rs` compiles it too, since it
  compiles `natives.rs` for the snapshot; nothing of it runs at startup or in the snapshot.
- **The natives** (`__n`, typed in `src/core.d.ts`): `synLoad(name)` loads NAME's grammar on first use and gives
  its query kinds (`['highlights', 'injections', 'tags']` for Rust); `synParse(name, text)` parses TEXT and gives
  the tree's number; `synQuery(tree, kind, start?, end?)` runs the grammar's KIND query over the tree between
  two string indices and gives `{names, captures}`, `captures` holding four numbers a capture (its index in
  `names`, its start and end, the pattern that matched), in the order of the text; `synFree(tree)` forgets a tree
  (false when there was none). Each throws why it cannot: `no grammar NAME`, `NAME's grammar does not load:
  DLERROR`, `NAME's grammar has no tree_sitter_NAME`, `NAME's grammar has ABI version V; this tree-sitter reads
  13 to 15`, `NAME has no "KIND" query`, `NAME's KIND.scm, line L column C: ...`, `no syntax tree N`.
- **Grammars by name only** (lang-grammar-bundle's requirement): a name is lowercase letters, digits and `_`
  (at most 64), so neither a path nor `..` reaches `dlopen`; the directory is `share/edwin/grammars` beside the
  program's `bin/`, found from the executable the kernel names (`edwinclient`, a link to `edwin`, finds the
  same), never from the environment, a buffer or the user's Scheme. Query kinds are names in the same way, files
  of the grammar's `queries/`. A library is opened with `RTLD_NOW | RTLD_LOCAL` and stays loaded (the language is
  its static data); one that fails (no entry point, a null language, an ABI version outside tree-sitter's 13 to
  15) is closed before anything of it is used.
- **Offsets are JS's string indices:** texts are parsed as UTF-16, as V8 holds them, so a node's extent is half
  its byte offset; the text predicates (`#eq?`, `#match?`, `#any-of?`) are given each node's text as UTF-8.
  lang-syntax-incremental's byte-versus-UTF-16 risk is settled this way.
- **Bounds** (constants in syntax.rs): a parse stops after 1 s (`PARSE_LIMIT`) and a query after 1 s
  (`QUERY_LIMIT`), each with an error rather than holding the frame (tree-sitter's progress callbacks); a query
  keeps at most 1,024 matches in progress (`MATCH_LIMIT`); at most 256 trees are kept (`MAX_TREES`), a parse past
  that refused until one is freed.
- **Choices where the plan left one open:** the grammars are loaded with `dlopen` from the bundle and the
  runtime is linked in, as lang-grammar-bundle settled (decision 8); queries come from the bundle only, compiled
  once per grammar and kind, so no query text crosses the natives; trees keep the text they were parsed from
  (the predicates read it); a parse is whole (incremental reparse is lang-syntax-incremental's). Directives
  (`#set!` and the rest) are not applied: they are the caller's. Nothing in the frame frees a tree for it yet:
  the first package that keeps trees per buffer frees them.
- **Not in it:** node navigation, incremental edits, highlighting and faces, the host or `Ed` interface over the
  natives (the packages after it add what they use), tree-sitter in web frames or edwind. No new check in
  nix/checks.nix: the tests are the package's cargo tests, which `nix build .#edwin` runs.
- **Checked by** `nix build .#edwin` on ex44 (the build's check sets `EDWIN_TEST_GRAMMARS` to the bundle): unit
  tests 29 passed (7 new), `tests/gui.rs` 5 passed and 1 ignored, `tests/terminal.rs` 35 passed. The new ones:
  `syntax::tests::every_grammar_parses_and_queries_its_fixture` (each of the bundle's 22 grammars has a fixture,
  which parses to its root kind with no error, every query kind compiles, and the highlights give one named
  capture, e.g. Rust's `keyword` on `let`, Typst's `markup.heading.1` on `= Title`),
  `offsets_are_utf16_and_predicates_see_the_text` (with `𝔸` and `é` before it, `Foo` is at index 18;
  `#match? "^[A-Z]"` takes `Foo` and not `é`; `#eq? "é"` and `#match? "^𝔸$"` match, which they do not when the
  predicates see the UTF-16 bytes; a range keeps to its captures), `bad_grammars_and_queries_fail_cleanly`
  (names with a path, `..`, capitals or a space; a missing grammar; a file that is no library; another grammar's
  library under the name; libraries the test compiles whose language says ABI 99 and 12; a query naming a node
  the grammar lacks; a kind the bundle lacks), `the_bundle_is_found_beside_the_program`,
  `trees_are_kept_by_number_until_freed` (the 257th tree refused, room again after a free),
  `a_parse_past_its_bound_stops` (64 MiB of JSON: the error after 1 s) and
  `natives::tests::the_syntax_natives_from_javascript` (the natives on an isolate: indices of the JS string,
  errors as JS errors). First draw, measured (not a test) with `EDWIN_TRACE=1` in a 200×50 pseudo-terminal,
  10 starts each, twice, on a quiet ex44 (load 2): medians 22.6 and 24.3 ms before, 23.9 and 22.9 ms after (a
  build before a refactor of how the bundle is found, which runs only at a first synLoad). The committed build,
  20 starts each alternating with the one before, measured while other builds loaded ex44 (load 8 to 37): medians
  54.7 ms before and 57.9 after, fastest 23.2 and 21.8. Nothing of tree-sitter runs before the first draw. The
  program grows by 2.4 MB (66.2 to 68.6). Also passed: `nix flake check` (exit 0).

## EditorConfig: a visited file's .editorconfig sets its indent, fill column, final newline and trimming (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-editorconfig`): src/editorconfig.ts reads `.editorconfig`
up the tree and sets indent, width, final newline and trimming. Before, Edwin read no `.editorconfig`: a file's
indent was its mode's (`define-language :indent`) and the user's.

- **The search** (`EditorConfig.properties`, src/editorconfig.ts, a new core file through the seven-place touch
  list): from the visited file's directory upward, each directory's `.editorconfig` read through the store
  (`Ed.Store.get(path, MAX_FILE)`), stopping after the one whose preamble says `root = true` (any case). Their sections apply from
  the outermost file to the nearest, each file's in order, a later pair replacing an earlier one; a section applies
  when its glob matches the file's path from that `.editorconfig`'s directory. Then the core library's defaults:
  `indent_style = tab` with no `indent_size` gives `indent_size = tab`, a numeric `indent_size` with no
  `tab_width` gives `tab_width`, and `indent_size = tab` takes `tab_width` when there is one.
- **The parser**: blank lines and lines starting with `#` or `;` are skipped; `[NAME]` opens a section (NAME as
  written between the first `[` and the last `]`, spaces kept); `KEY = VALUE` splits at the first `=`, both trimmed,
  the key lowercased, and the value too for the standard properties (`indent_style`, `indent_size`, `tab_width`,
  `end_of_line`, `charset`, `insert_final_newline`, `trim_trailing_whitespace`, `max_line_length`). A `#` or `;`
  inside a value is part of it (the current spec); a byte-order mark and CR LF line ends are read.
- **The globs**: `*` (not `/`), `**`, `?`, `[abc]`, `[a-z]`, `[!abc]`, `{a,b}` (nested, empty parts), `{N1..N2}`
  (signed integers, no leading zero), `\` escapes; a `[` with no `]`, or a `/` before it, and a `{` with one part
  or no closing `}` are themselves; `/**/` matches one `/` or any directories between two. As in the core
  library, a glob is matched against the path with the `.editorconfig` directory's own `/` before it: a glob with
  a `/` from that `/` (with or without a leading `/`), one with none after `/**/`, in any directory below. So a
  leading `**/` or `/**/` (`[**/*.js]`, `[/**/*.md]`) also matches a file in the `.editorconfig`'s own directory.
- **What it sets**, buffer-local, from `find-file-hook` (after the file's mode set its own indent, which it
  overrides), and again from `after-change-major-mode-hook` in a buffer it has already set (a mode switch drops the
  buffer-local values; the files are read again, as `write-file` may have changed the name):
  - `indent_style`: `indent-tabs-mode` (`tab` `#t`, `space` `#f`);
  - `indent_size` (or `tab_width` where it is `tab`): `tab-width`, TAB's stops, and `evil-shift-width`, `>` and `<`;
  - `max_line_length`: `fill-column` (`off` sets nothing);
  - `insert_final_newline`: `require-final-newline`, `#t` or `#f`;
  - `trim_trailing_whitespace = true`: a save of the modified, writable buffer deletes the trailing spaces and tabs
    of every line (`editorconfig--before-save` on `before-save-hook`, through `delete-trailing-blanks`), in any
    mode; `false`: `ws-butler-mode` `#f` in that buffer, so ws-butler leaves even its changed lines.
  - A width is a whole number from 1 to 9999; anything else, `unset` and a property no section gave set nothing,
    so the mode's or the user's value stays.
- **`(editorconfig-properties FILENAME)`**: the properties of an absolute path as a list of `(NAME . VALUE)`
  strings, in the order each was first set; the buffer keeps its own in `b.editorconfig`.
- **Choices**, each reversible:
  - Globs are matched by a table of (pattern node, path position), filled from the path's end, not by a regular
    expression: a `.editorconfig` comes from whatever repository is cloned, and a regexp of nested `*` and braces
    backtracks without bound. The cost is the pattern's length times the path's. On top of it the search stops
    before a file that would bring the sections read in one search past 8,192 (`MAX_GLOBS`), each counted as its
    name's length and 16 more (`SECTION_COST`, the nodes every match adds whatever the name, so a file of empty or
    one-character sections is bounded too; a real file's come to a few hundred). Timed on ex44 in the headless
    runtime (load average 7), against a 4,000-character file name: one 4,001-character pattern of `*a` 0.10 s;
    sections up to the bound of `{a,*a}` patterns 0.15 to 0.20 s, of `[a]` 0.07 s, of `[]` 0.06 s, of `[*]` 0.07 s
    (while a cargo build ran the first two took 0.27 and up to 0.41 s). A file name of a usual length (200
    characters) takes about a twentieth of that. (Timed before the leading-`**/` fix, which adds one `/` to the
    path and at most four nodes to a pattern.)
  - What is read is bounded too, since the search runs on every visit in every directory up to `/` and a cloned
    repository can ship `.editorconfig` as a link to `/dev/stdin` or `/dev/zero`, or as a FIFO: `Ed.Store.get`
    takes a bound, which the desktop program passes to `readFile(path, max)` in native/src/natives.rs. With a
    bound it reads only a regular file (links followed) of at most `MAX_FILE` (1 MiB) bytes: the name is stat'ed
    before the open, so a device, a FIFO or a larger file is never opened; the open does not block and is checked
    again on its descriptor; the read stops at the bound and one byte. A refusal throws, and the search takes the
    file as absent and goes on upward. Without a bound `readFile` is as before. The headless and browser stores
    hold their files in memory, where a text past `MAX_FILE` characters is skipped the same way.
  - Files are read through the store, not the file system: the desktop program reads its disk, edwind its own
    within its path rules, the headless suites their memory store. A buffer with no file, one whose file is
    edwind's (`b.shared`: a served page's, the desktop program's notes), and one whose file is not an absolute path
    (the browser page's stored files) get nothing.
  - `tab_width` sets no display width: Edwin draws a tab 8 columns wide in every buffer (src/display.ts), and its
    `tab-width` is TAB's stop, which is what the indent is. So `tab_width` counts only where `indent_size` is `tab`
    (or absent with `indent_style = tab`), as the indent.
  - `trim_trailing_whitespace = true` trims every line, as Emacs's editorconfig does (`delete-trailing-whitespace`
    on save) and as the property says, not only the changed ones.
- **Differences from Emacs** (editorconfig.el): no per-mode indent variables (`python-indent-offset` and the
  like): Edwin's modes indent by `tab-width` and `evil-shift-width`; `insert_final_newline = false` does not
  delete a final newline that is there, as in Emacs; no `end_of_line` or `charset` (the buffer's text is saved as
  UTF-8 with its own line ends); no `editorconfig-mode` switch and no `editorconfig-exclude-modes`.
- **Not in it:** `end_of_line`, `charset`, `spelling_language` and other properties than those above (they are
  read and kept in `b.editorconfig`, and set nothing); a buffer visited before its `.editorconfig` changed keeps
  the values it got (visit it again, or switch its mode); `write-file` to a new name reads the files only when it
  changes the mode; served buffers (above).
- **Checked by**, on ex44, on this branch rebased onto lang-syntax-incremental (0c405f9):
  `nix build .#checks.x86_64-linux.edwin-prog` (41: `test/prog.test.mts` 25 as before,
  `test/editorconfig.test.mts` 16 new). Four of the 16 run the core library's own test cases from
  editorconfig-core-c's source (`pkgs.editorconfig-core-c.src`, `tests/`, read by the check as
  `EDITORCONFIG_CORE_TESTS`): every `new_ec_test`, `new_ec_test_multiline` and `new_ec_test_full_ec_file_path` of
  its glob (130), parser (33), properties (9) and filetree (24) directories, their `-f` file names and expected
  output regexps taken from its CMakeLists.txt (the cli and meta directories and the version-0.8 case left out).
  The others: globs the core cases leave out (a negated class and `/`, signed and reversed ranges, anchoring;
  a leading `**/` and `/**/` matching in the `.editorconfig`'s own directory and below, `x/**/y` matching `x/y`);
  a hostile pattern, 20 nested files of hostile sections, of empty sections and of one-character sections, and
  one-character sections up to the bound, each under 2 s, the search stopping at the bound, a file past
  `MAX_FILE` skipped; in the editor the nearest file beating the outer one and both beating the mode's indent,
  `indent_style = tab` making TAB insert a tab, `root = true` stopping the search, `unset`, a mode switch keeping
  the values, no values in a buffer with no file or a relative name, `insert_final_newline` both ways (and the
  global value where no section matches), `trim_trailing_whitespace = true` in Markdown and Nix buffers and an
  unmodified buffer untouched, `= false` keeping ws-butler off in that buffer only, and widths out of range
  ignored. `nix build .#edwin` (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 36), exit 0: its
  new `a_hostile_editorconfig_is_not_read` visits a file under a `.editorconfig` that links to `/dev/stdin`, one
  that is a FIFO and one past 1 MiB, each beside a regular one in the directory above whose `indent_style = tab`
  must still apply (TAB inserts a tab). The build before the bound (store path `iqhl8h7r…-edwin-0.1.0`) never
  draws a file under the FIFO (8 s, under `script`, a throwaway HOME and XDG_RUNTIME_DIR) and draws the same file
  without it. A link to `/dev/zero` is not in the test: before the bound it filled memory. Also passed:
  `edwin-typecheck`, `edwin-headless` (21), `edwin-scheme` (38), `edit-security` (21), `edit-lockdown` (6), each exit 0, and
  `nix flake check --keep-going` (all checks passed but `edwin-bench`, 10.2% against its 10% limit, and
  `edit-anchors`, one assertion of R8.12, at a load average near 19; both passed when built again, 7.6% and 10 of
  10). The globs were also compared with editorconfig-core-c 0.12.11's `editorconfig` program over 72,000
  glob and path pairs drawn from a small set of pieces (`**/`, `/**/`, `/`, `*`, `**`, `?`, `{a,b}`, `[ab]`,
  names and directories; no escapes, ranges or malformed brackets): no difference. Nothing here runs in edwind's editing of a served buffer: edwind loads the file, and its hooks run only on a
  frame's visit and `save-buffer`.

## format-buffer: the buffer through its mode's formatter (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-format-buffer`, on lang-editorconfig and proc-direnv):
src/format.ts runs the language's formatter by argv through Ed.proc and applies the result as a line diff; nothing
changes on a non-zero exit. The `apheleia-format-buffer` desktop-only stub goes. Risk named: the Nix formatter is
the owner's choice (answer 8: alejandra).

- **`format-buffer`** (`SPC b f`, src/format.ts, a new core file through the seven places of the touch list, after
  `editorconfig`): the buffer's text on the standard input of its major mode's formatter, run through
  `Ed.proc.spawn` in the file's directory (so the formatter finds its own settings there: `.editorconfig`,
  `rustfmt.toml`, `pyproject.toml`, `.clang-format`) with the changes `Ed.proc.envFor` gives for that directory (what
  direnv exports). What it prints on its standard output takes the buffer's place through `Ed.applyLineDiff`, so
  point, the mark and every marker on a line the formatter leaves alone stay on that line at their column, and
  the change is one undo step. Past the line diff's budget (more than 1000 differing lines, or its work limit:
  `Rope.diffLines`, src/text.ts) the diff is one replacement of everything between the common prefix and suffix;
  then point, the other windows' points and the markers inside it keep their line number and column, clamped to
  the line (in Normal state to its last character) and to the replacement. That is their own line only where the
  formatter changed no line count above them: a first black run over a 1000-line file that adds blank lines
  leaves point that many lines off. The same rule serves a change that is one hunk. The buffer is then modified; the echo area says `Formatted NAME with PROGRAM`, or
  `NAME is formatted already (PROGRAM)` when the output is the text (nothing is touched then).
- **Nothing changes** (text, point, the mark, undo, the modified flag) when the formatter exits non-zero, is killed
  by a signal, runs past 30 s (killed), prints more than 16 MiB or anything that is not UTF-8, prints nothing for a
  buffer that holds something, or is not on PATH (`process-error: cannot run ...`); nor when the file's directory does not exist yet (a new file
  under a new directory: `user-error` `PROGRAM runs in DIR, which does not exist yet; create it first`, nothing
  started); nor when the buffer was changed
  or killed while it ran. The echo area says why with the first non-blank line of the formatter's error output,
  ending `; the buffer is left as it was`; the whole error output, without colours, is in `*Format Output*`.
  alejandra is such a case: on a parse error it prints its input back and exits 1.
- **`(define-formatter MODES COMMAND)`** (scm/prog.scm, through `%format-declare` in src/format.ts): MODES is a
  mode or a list of modes, COMMAND an argv, a list of strings with the program first; the symbol `file` anywhere
  in it stands for the buffer's file name, absolute. `#f` takes the formatter away; declaring a mode again
  replaces it. A malformed declaration signals `error`. The shipped ones:

  | modes | argv |
  |---|---|
  | `nix-mode` | `alejandra --quiet -` |
  | `rust-mode` | `rustfmt --edition=2021 --emit=stdout --quiet` |
  | `go-mode` | `gofmt` |
  | `python-mode` | `black --quiet -` |
  | `c-mode`, `c++-mode` | `clang-format --assume-filename FILE` |
  | `sh-mode` | `shfmt --filename FILE` |

  Each argv was run on ex44 against the nixpkgs build as written here (alejandra 4.0.0, shfmt 3.14.1, black
  26.5.1, rustfmt, clang-format, gofmt): each reads its standard input and writes its standard output. Their
  settings files are data only. prettier is not shipped: it loads a repository's `prettier.config.js`,
  `.prettierrc.cjs` and the plugins its configuration names, so running it in a cloned repository runs that
  repository's code (and format on save would do so unasked); a user who wants it declares it.
- **The image never reaches a formatter (R16.15).** The argv is kept in src/format.ts, not in a Scheme variable,
  and a declaration made while the image replays (`Ed.proc.replaying()`, added to `Ed.proc` here as lsp-sessions
  adds it, the same line) is skipped with `define-formatter: MODES is not declared while the image replays`: an
  argv a replayed form set would otherwise run on the user's next `SPC b f`. Clearing one (`#f`) is never refused,
  as it starts nothing. format-buffer itself asks `Ed.proc.envFor` before its first wait, which refuses while the
  image replays; in a web frame and on edwind's Node host it says `format-buffer: No processes ...` before reading
  anything.
- **Choices**, each reversible:
  - The command is `format-buffer`, with no `apheleia-format-buffer` alias (Emacs names are dropped, as elsewhere).
  - The formatter is looked up by the buffer's major mode alone, not the modes it derives from.
  - Spawned, not `Ed.proc.run`: the wait holds every key (pool.ts), so it is `EdPool.interruptible` and C-g kills
    the formatter (KILL) and quits, the text untouched; `run` gives no handle to kill.
  - The file name is passed as its own argument (`--filename FILE`), always absolute, so a file named `-x` is
    `/dir/-x` and never reads as an option. A buffer with no file, or whose file is edwind's (a shared buffer, a
    served note: not on this machine), refuses a formatter that needs the name, and runs one that does not in the
    program's own directory.
  - Empty output for a buffer that holds something is a failure, not an empty buffer: a formatter that exits 0
    having printed nothing (a wrapper that formats in place, a misconfigured one) would otherwise wipe the buffer.
  - rustfmt is given the 2021 edition: on its standard input it cannot read Cargo.toml's and would take 2015's,
    which does not parse `async fn`. The flag beats a `rustfmt.toml`'s `edition` (checked: with `edition =
    "2015"` there, `async fn` still formats), so a 2024-edition crate is formatted as 2021; redeclare rust-mode's
    formatter for that.
  - Nothing from `.editorconfig` is passed on the command line: the formatters that honour it (shfmt)
    read it from the directory they run in, and Edwin's own reading (src/editorconfig.ts) sets only the buffer's
    indent.
- **Differences from Emacs** (apheleia): no `apheleia-mode` yet (format on save is lang-format-on-save); a
  formatter is one argv on standard input and output, with no in-place formatters writing a temporary file, no
  `npx` or project-local `node_modules/.bin` lookup, and no formatter chains; the result is applied by line diff,
  not apheleia's RCS-patch walk, with the same effect on point within the diff's budget.
- **In an edwinclient frame** the shipped declarations stand: `Ed.bootServed` evaluates scm/prog.scm in
  `Ed.boot`, before it connects and outside any replay; only edwind's init.scm, evaluated after, is replayed.
  Seen in src/sync.ts, not tested through a real edwind.
- **Not in it:** format on save (lang-format-on-save); a region formatter; JavaScript, TypeScript, JSON and YAML
  (prettier, above); terraform (`terraform fmt -`, unfree in
  nixpkgs, so not checked here), Java, C#, TOML, Typst, Just and the other declared languages have no formatter
  until one is declared; a formatter declared in the user's init.scm in an edwinclient frame, where edwind's
  init.scm is evaluated as the image, is skipped as lsp-sessions' declarations are. **For the owner (fleet):**
  alejandra, shfmt and gofmt must be on the frames' PATH; home/edwin-tools.nix has rustfmt, black, clang-tools
  and go, but not alejandra or shfmt.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-format` (new, test/format.test.mts, 11 passed),
  with real alejandra, black and shfmt in the sandbox: alejandra's output in a Nix buffer equal to what it prints
  run directly, its argv and directory, point on a kept line at its column and the mark with its line, one undo
  and redo, a second run changing nothing; past the diff's budget (2000 lines, every other one changed by `sed`) point, the
  mark, an after marker and another window's point on their line and column, one undo, and a column past a line
  made shorter clamped (the case fails on the code before the rule); black on Python; shfmt given `/…/sh/-odd name.sh` as one argument and
  taking its directory's `.editorconfig` (`indent_size = 3`); alejandra on broken Nix, and sh formatters exiting
  2, printing nothing, printing a byte that is not UTF-8, killed by TERM and past 16 MiB, and a program not on
  PATH, each leaving text, point, the mark, undo and the modified flag; a buffer edited and one killed while the
  formatter ran; C-g killing a hung one; a formatter found only on the PATH a stand-in direnv exports for an
  `.envrc` directory, and not found outside it; no formatter for the mode, a read-only buffer and a buffer with no
  file and one whose directory does not exist refused with nothing spawned; malformed declarations; a declaration inside `Ed.proc.replay` skipped (taking
  the check out fails the case) and `(format-buffer)` inside it, in a web frame and with no `host.proc` starting
  nothing; `SPC b f` bound to `format-buffer` and the stub gone.
  Also passed, each exit 0, on the final tree: `edwin-typecheck`, `edwin-native` (31), `edwin-prog` (41). Passed
  before the line-number rule and the directory check, not run again since: `edwin-headless` (21), `edwin-proc` (13), `edwin-shell-command` (8), `edwin-scheme` (38), `edit-security` (21), `edit-lockdown` (6),
  `edit-frame` (24), `edwin-display` (20); `nix build .#edwin` (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1
  ignored, `tests/terminal.rs` 36). Not run: the whole `nix flake check`.

## format-on-save-mode: the formatter before a save (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-format-on-save`, on lang-format-buffer): a minor mode
that formats before saving, off unless enabled per language. Risk named: the default is the owner's choice; the
plan's default (answer 8) is taken: off in every language.

- **`format-on-save-mode`** (src/format.ts, buffer-local, `format-on-save-enabled`, no lighter): with it on, a
  save the user types runs the buffer's formatter first (`format-buffer`'s own run: the mode's `define-formatter`
  argv in the file's directory and direnv environment, the output applied as a line diff), and the formatted
  text is what is written, in one write. `M-x format-on-save-mode` turns it on or off in one buffer.
- **Per language: `format-on-save-modes`** (scm/prog.scm), a list of major modes, empty by default; on
  `prog-mode-hook` a buffer whose major mode is listed turns the mode on, as in `(set! format-on-save-modes
  '(nix-mode rust-mode))` in init.scm. Buffers already open keep their state.
- **Which saves.** Saving is synchronous (`save-buffer`, and its callers that save and go straight on: vc's offer
  to save, org's autosave, `C-x C-c`'s `!`), and a formatter is a child to wait for, which frame Scheme cannot
  do. So the formatting happens before the saving command runs, when the command loop calls it:
  `Ed.callInteractively` (src/editor-core.ts) asks `Ed.hooks.formatOnSave(NAME, ARGS)` after reading the
  arguments, waits for what it gives, runs the command, then says what the formatting came to. Formatted: the
  current buffer for `SPC f s`, `C-x C-s` and `M-x save-buffer`, `:w` without a file name, `:wq`, `:x` and `ZZ`;
  each buffer they save for `:wa`, `:wqa` and `:xa`, one formatter at a time. A buffer is formatted when the mode
  is on in it, it is modified, writable and visits a file on this machine, its major mode has a formatter and
  processes can start here; else it is saved as it is and nothing is said. Every other command costs one table
  lookup and no wait.
- **A failure never holds the save.** A formatter that fails (each case of format-buffer: non-zero exit, signal,
  timeout, too much output, not UTF-8, empty output, not on PATH, the directory missing, the buffer changed
  meanwhile) leaves the text as it was, the save goes on with the text as typed, and after it the echo area says
  `REASON; NAME is saved as it was` in place of `Wrote ...`; the error output is in `*Format Output*`.
- **The wait.** As for `SPC b f`, the save waits for the formatter with every key held, up to its 30 s timeout
  (then it is killed and the save goes on unformatted). `C-g` while a formatter runs kills it and quits the
  command: nothing is saved, the buffer stays modified. After `C-g` in `:wa`, the buffers formatted before it
  keep their formatted text, unsaved and modified.
- **The image (R16.15).** The argv is still define-formatter's alone, never set while the image replays; turning
  the mode on starts nothing. No formatter starts on a save while the image replays (`Ed.proc.available()`), in
  a web frame or on edwind's Node host; the save goes on unformatted. `format-on-save-modes` is a plain Scheme
  variable, and a replayed form may set it: that only chooses which of the declared formatters run on the
  user's own saves, as binding a key to `format-buffer` would.
- **In an edwinclient frame nothing formats on save**: a file visited there is edwind's shared buffer, not a
  file on this machine (`localFile` in src/format.ts, as for `format-buffer`'s file name), so its formatter's
  directory, settings and direnv environment are not known here; the save goes to edwind as typed. Only a
  frame that visits files itself (the desktop program started without edwind) formats on save. `SPC b f`
  still runs a formatter that needs no file name in such a buffer, in the program's own directory.
- **Choices**, each reversible:
  - Off in every language by default; the owner lists the ones wanted.
  - Before the save, not apheleia's after-save format and second write: `:wq`, `:x` and `ZZ` close the buffer or
    end the program right after saving, which would drop an after-save result, and one write is what file
    watchers and auto-revert see.
  - A save from code (`(save-buffer)` in Scheme or `L.call('save-buffer')`: vc's offer to save before a commit,
    org's autosave, `C-x C-c`'s `!`, `:wa`'s loop when called from code) formats nothing: those callers go on
    straight after the save returns. `:w FILE` writes a copy and formats nothing.
  - The commands that format are a table in src/format.ts by name (`save-buffer`, `evil-write`,
    `evil-save-and-quit`, `evil-save-modified-and-close`, `evil-write-all`, `evil-save-and-quit-all`).
- **Differences from Emacs** (apheleia-mode): apheleia formats after the save and writes again, on every save
  however started; here before the save and only for a save the user typed. No global mode; per language by
  `format-on-save-modes`.
- **Not in it:** formatting on save in a shared buffer or a served note (edwind's files, above); the fleet's choice of
  languages (an owner step: `format-on-save-modes` in the fleet's init.scm, with the formatters on the frames'
  PATH, as format-buffer's entry says).
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-format` (test/format.test.mts, 16 passed: the
  11 of format-buffer and 5 new), with real alejandra in the sandbox: off by default (saved as typed, nothing
  spawned); with nix-mode listed, `SPC f s`, `C-x C-s`, `:w`, `:wq` and `ZZ` each one alejandra run and the
  formatted text on disk, the buffer unmodified, point on its line where the buffer stays, `:wq` and `ZZ` closing it; a sh buffer not
  listed, the mode turned off by `M-x format-on-save-mode`, and `:w FILE`, nothing spawned; broken Nix saved as
  typed with alejandra's error and `is saved as it was`, a formatter not on PATH the same; no file, read-only,
  unmodified and a command that does not save given nothing to wait for; `:wa` one run per listed buffer and the
  others as typed; a save from code unformatted; `C-g` on a hung formatter quitting the save, nothing written;
  inside `Ed.proc.replay`, in a web frame and with no `host.proc` saved as typed with nothing spawned, then
  formatted with processes back. Taking the `formatOnSave` call out of `Ed.callInteractively` fails the 5 new
  cases. Also passed, each exit 0, on the final tree: `edwin-typecheck`, `edwin-headless` (21), `edit-frame`
  (24), `edwin-scheme` (38), `edwin-prog` (41), `edit-security` (21), `edit-lockdown` (6), and `nix build .#edwin`
  (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 36). Not run: the whole `nix flake
  check`, and the other suites.

## The Lisp lexer: character literals, [ ] and #; (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `se-lexer`): B1, B4 and B5 of the structural-editing audit
(`docs/emacs-to-edwin/structural-editing-audit.md` in the fleet repository). Before, after `#\` the lexer took
nothing when the character was a delimiter, so `#\(` opened a list and `#\"` a string that ran on through the
file; `[ ]` were not brackets; and `#;` was a one-character token followed by a line comment. Every reader of the
lexer's classes was off: `%`, `C-M-f/b/u/k`, `=` and newline indentation, highlighting and the rainbow depths,
`eval-last-sexp`.

- **Character literals** (`lex`, `src/editor-core.ts`): the character after `#\` belongs to the literal whatever
  it is (`#\(` `#\)` `#\[` `#\]` `#\"` `#\;` `#\'` `` #\` `` `#\,` `#\ ` `#\\`); a name (`#\space`, `#\x41`) runs on
  to the next delimiter only when that first character is not one, so `#\(x` is `#\(` and then `x`. Emacs Lisp's
  `?\(` was already read whole, by the token's backslash escape.
- **`[ ]` are brackets** (class PAR) in Scheme and Emacs Lisp buffers: `forwardSexp`, `backwardSexp`, `upList`,
  `matchParen`, the rainbow depths (`parenDepths`, and its copy in `src/pool.ts` for the main-thread lex job),
  `%` (`evil--jump-item`, `matchBracket` in `src/evil-core.ts`) and show-paren. Both kinds share one depth, as
  Emacs's `scan-lists` counts them, so `C-M-f` crosses `(a ]`; show-paren marks such a pair as a mismatch
  (`parenFlags`), as `show-paren-mode` does. `{ }` stay outside the Lisp lexer.
- **`#;` comments out the next datum**: an atom, a string, a character literal, a quoted datum, a whole list or
  a vector (`#(`, and likewise `#u8(` and `#s(`: a `#` prefix right before a bracket belongs to the list, as
  Edwin's reader takes `#(` whole), over any number of lines and with comments between; the `#;` and its datum
  are class CMT, so they are drawn as a comment and the motions skip them. `#;#;a b` comments out both `a` and
  `b`, as R7RS and Racket read it; a run of `#;` lexes in linear time (each character is classed CMT once).
  A close bracket before any datum (`(a #;)`) ends the list and comments nothing more. A `#;` whose datum the
  text ends inside (`#;(` unclosed) comments out the rest of the buffer, as an unterminated string or `#|` does.
- **`%` in Lisp** looks for the next bracket on the line among the real ones: a `( ) [ ]` in a string, a comment
  or a character literal is passed over, so `%` on `(list #\( x)` goes to the closing `)`.
- **`C-M-f` over comments** skips a run of comment characters, not to the end of the line: `#| ) |#` and
  `#;(b)` in the middle of a line are crossed and the motion goes on to the next datum on it.
- **Choices:**
  - The incremental lex (`lexOf`) still restarts at a column-0 paren the old lex classed as a paren. A datum
    comment keeps that sound: a `#;` still waiting at the end of the re-lexed slice marks the slice dirty and the
    lex runs on to the end, as for an unterminated string, and an unclosed datum is a comment to the end of the
    text, so the classes before an edit never depend on a bracket after it. The random-edit test found the second
    rule: without it, closing a list far below a `#;(` changed the classes above the edit.
  - Exact parity: Emacs's scheme-mode gives `{ }` paren syntax as well; Edwin leaves them as plain characters
    (no audit case uses them, and Emacs Lisp does not).
- **gg=G on `scm/evil.scm`** (1,750 lines at 561495a, the base of this package): with the old lexer it changed
  1,009 lines; with every delimiter character literal made `#\a` (which both lexers read the same) 303. With
  this lexer it changes the same 303 lines as the neutral copy, line for line, so none of the 716 lines the
  literals moved is touched: the 303 are the indenter's own differences from the file's style (the Scheme `if`
  rule and forms with a body on the head line, B3, se-indent's), 10 of which the cascade had hidden. (The audit
  counted 606 cascade lines at 73d9f03; the file has grown since.) In `scm/babel.scm` the changed lines go from
  211 to 25; the other `scm/*.scm` files are unchanged.
- **Not in it:** the text objects, `ds` and `cs` and expreg still scan raw characters (B2, B9, B10:
  `di(-charlit`, `di(-charlit-close`, `di(-elisp-charlit`, `ds(-charlit`, se-pair-objects); the indenter's rules
  (B3, se-indent), though `=G-elisp-vector` now passes, since a line inside a vector lines up under its first
  element once `[` opens a list; `%` in non-Lisp buffers (B11, `pct-nix-string-brace`, se-match-nonlisp). The
  other failing audit cases on these keys are not lexer defects and stay open: `CMb` (`C-M-b` from a Normal-state
  cursor on a `)`), `d-CMf` (`C-M-f` as an operator's motion), `[(` and `pct-clj-string` (`.clj` is not a Lisp
  buffer yet, lang-lisp-modes). A docstring is found from the nearest column-0 paren before an edit, so one whose
  form starts above a column-0 paren inside it can come back as a plain string after an edit; that predates this
  package (it showed on the old lexer under the same random edits) and only changes its colour.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-structural`, the new check and
  `test/structural.test.mts` (36): the audit's 12 cases that failed at 73d9f03 (`pct-charlit-open`, `-close`,
  `-dquote`, `-semicolon`, `pct-datum-comment`, `CMf-charlit`, `CMf-list-with-charlit`, `CMf-elisp-vector`,
  `CMf-scheme-brackets`, `=G-charlit`, `=G-elisp-vector`, `=G-idem-evil-surround-pairs`) and 15 that passed and
  still must, driven by keys; the classes and motions for every delimiter literal, `[ ]`, the `#;` forms (vectors, a run of 200,000 in linear time, an unclosed one
  too) and `#| |#`; `%` passing over a bracket in a literal, a string and a comment; show-paren on matched and mismatched pairs in a model frame; the incremental lex against a whole lex
  after 750 seeded random edits of `#;`, `#\(`, `#\;`, `#(`, brackets, strings and comments (with the depths); the worker
  pool's lex (`Ed.LEX_SOURCE` in a thread) and the main thread's against `Ed.lexOf` on `scm/evil.scm`; gg=G on
  `scm/evil.scm` against its neutral copy; and a keystroke in a 10,000-line Scheme buffer re-lexed in 2 ms
  (median of 50; about 0.15 ms in the check). On the old lexer (561495a) 18 or 19 of the 36 fail: the 2 ms keystroke test is timing-dependent there, passing at a median of 1.6 ms in a full-suite run and failing at about 4.4 ms in two runs of it alone. Also passed: `edwin-typecheck`,
  `edwin-headless` (21), `edwin-display` (20), `edwin-scheme` (38), `edwin-pool` (21), `edwin-prog` (41), `edwin-proc` (13), `edit-lockdown` (6), `edit-security` (21) and `nix build .#edwin` (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 36). `edwin-markdown` (20), `edit-frame` (24), `edwin-syntax` (6), and `nix flake check` (exit 0; two earlier runs each failed one timing test only, `edwin-proc`'s direnv timeout and `edwin-markdown`'s 2 ms font-lock budget at 2.5 ms; `edwin-proc` passed in the second run and `edwin-markdown` alone after it). The whole audit corpus (219 cases) run headless on the old lexer and on this lexer as it was before the `#(` fix (b388475): exactly the 12 cases above go from failing to passing, and no other case changes its result or its output; not rerun since.

## Delimiter text objects through the lexer (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `se-pair-objects`): B2, B9 and B10 of the structural-editing
audit (`docs/emacs-to-edwin/structural-editing-audit.md` in the fleet repository). Before, `i(` `a(` and the other
pair objects counted raw characters, so a `)` in a string, a comment or a character literal closed the list
(`da(` on `(x (foo "a)b" bar) y)` left ` y)`); `ds` and `cs`, and expreg, which call the same scan, went wrong the
same way; `i"` took a quote after an escaped backslash (`"a\\"`) for an escaped quote; and `a(` again in Visual
state selected the same list.

- **Pair objects in Lisp buffers** (`pairObject`, `src/evil-core.ts`): a `( ) [ ]` is a delimiter only when the
  lexer classes it PAR, as `%` already reads it, so brackets in strings, comments, `#;` data, `#\(` and Emacs
  Lisp's `?\(` are passed over; a `{ } < >`, which the Lisp lexer leaves as plain characters, counts outside
  strings, comments and character literals (`#\{`). With point in a string or a comment, the pairs inside that
  string or comment count first, so `di(` still works in a commented-out form (`;; (foo bar)`) and in
  `"a (b) c"`; a count beyond them, or none there, goes on among the lists around the string or comment, so
  `2di(` on the `h` of `(display "(hi)" x)` empties the list. Other buffers keep the raw scan. `ds` and `cs`
  (`evil--surround-bounds`) and expreg call `evil--pair-object` and get the same pairs; `ds` and `cs` needed no
  change in `scm/evil.scm`.
- **Quote objects** (`quoteObject`): a quote is escaped only after an odd run of backslashes, in every buffer, so
  `di"` on `(f "a\\" "b")` empties `"b"` (B9). In a Lisp buffer `i"` and `a"` take the lexer's strings: the one
  point is in, over several lines if it runs over them (a docstring), or else the first that starts after point
  on its line, so `#\"` is never a quote. With point in a comment the comment's line is scanned as in other
  buffers. `'` and `` ` `` stay line-local raw scans: in Lisp they are prefixes, not strings.
- **Visual growth** (`evil--pair-text-object`, B10): the eight pair text objects (`i( a( i[ a[ i{ a{ i< a<`) go
  through it. In Visual state with more than one character selected it takes the COUNTth pair that strictly
  contains the selection, so `va(a(` selects the list around the list, `vi(i(` the inside of the next list out,
  and `vl` then `a(` the list around the selection; from a pair in a string or a comment it grows out to the
  lists around it. With no such pair the text object fails and the selection stays. A linewise selection counts
  as its whole lines, and a pair object (any text object that is not linewise) turns linewise Visual charwise
  (`evil--apply-text-object`), as Vim does, so `V` then `a(`, or `vi(i(` from an inner object that came out
  linewise, selects the pair's text and `d` deletes nothing outside it; before, Visual stayed linewise and `d`
  took the pair's whole lines. `evil--pair-object` itself does not grow: expreg calls it in Visual state for each level.
- **expreg** (`expreg--candidates`, `scm/evil.scm`): in a Lisp buffer the string point is in gives two steps, its
  text and the string with its quotes, between the symbol and the list; a string elsewhere on the line is no step.
- **Choices:**
  - A one-character selection does not grow: it cannot be told from a fresh `v`, and `v` on a one-character
    list's element then `i(` must select that element. So `vi(i(` on `(b)` selects `b` again, where Evil may
    go out to the next list (not checked against Evil).
  - Inside a string or a comment the pairs inside it come first, and a count or Visual growth goes on to the
    lists around it; the audit has no case for it, and Evil's behaviour there was not checked.
  - `ds"` on a string holding a bracket makes that bracket code, as evil-surround does; the balance property test
    leaves `ds"` out for that reason, and every other operator in it keeps the buffer balanced.
- **Not in it:** non-Lisp buffers still scan raw characters for `i(` and the like (`di{` in Nix counts a `}` in a
  string; tree-sitter for brackets is se-match-nonlisp's, B11); expreg in non-Lisp buffers (`expreg-nix-list`,
  audit gap 11); `ds)-keeps-space` and `cs)]-multiline` (B7, se-surround); `dio-symbol` (the symbol object,
  a gap); `i'` and `` i` `` in Lisp.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-structural`, `test/structural.test.mts` now 99
  tests (63 new): the audit's 15 cases that failed at 58df99f (`di(-string-close-paren`, `di(-string-open-paren`,
  `da(-string-paren`, `di(-comment-paren`, `di(-charlit`, `di(-charlit-close`, `di(-elisp-charlit`,
  `di"-escaped-backslash`, `di"-multiline`, `va(a(-expands`, `ds(-string-paren`, `ds(-charlit`, `expreg-string`,
  `expreg-string-paren`, `msg-di(-string`) and 40 that passed there and still must (the other `i( a( i[ i{ i"`,
  `ds`, `cs`, `ys` and expreg cases, with counts, `.`, undo and an unbalanced buffer), driven by keys; every Lisp
  case of the suite that starts balanced ends balanced; 200 seeded random operations (`di( da( di[ da[ ds( ds[
  cs([ cs[( di" da" ci(`) at random points of random balanced Lisp text with strings, literals, `#;` and comments
  leave it balanced; Visual growth (`vi(i(`, `va(a(a(`, `2a(`, `a[` after `a(`, `vl a(`); counts and growth from a
  pair in a string or a comment out to the lists around it (`2di(`, `3di(`, `4di(`, `va(a(`, `va(2a(`); `V a(`,
  `Vj i(`, and `vi(i(` and `vi(a(` from a linewise inner object, which keep to the outer pair; pairs inside a string or
  comment, `{ }` with `#\{`, adjacent strings, `#\"`, `i"` in a comment, and B9 in a Python buffer; expreg's string
  steps; and the Visual-block case operators (`C-v j ~`, `C-v jl U`, `u`, `g?`), which call
  `evil--block-ranges`, a definition in `src/evil-core.ts` this package had dropped by mistake and restored. On
  58df99f 22 of the 99 fail (the 15 cases and the 7 new property and behaviour tests; the block case operators
  pass there, and fail on this package without the restored definition). Also passed in
  the same build: `edwin-typecheck`, `edwin-headless` (21), `edwin-prog` (41), `edwin-scheme` (38),
  `edwin-display` (20), `edwin-pool` (21), `edit-conformance` (29), `edit-lockdown` (6), `edit-security` (21);
  `nix build .#edwin` passed on its second run (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1 ignored,
  `tests/terminal.rs` 36); its first run failed one unit test only, `open.rs`'s
  `the_opener_gets_exactly_its_name_and_the_target` at its `remove_dir_all` cleanup (directory not empty, at a load
  average of 20), in native code this package does not change. At landing, `nix flake check` passed (exit 0) on
  its second run (`--keep-going`); the first stopped at `edit-crash`'s R16.5 (random SIGKILL under a three-client load, "the history
  lost acked batches"), server code this package does not change, which then passed alone.

## Lisp indentation as scheme-mode and emacs-lisp-mode (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `se-indent`): B3 of the structural-editing audit
(`docs/emacs-to-edwin/structural-editing-audit.md` in the fleet repository). Before, `=`, `TAB` and the newline
indentation used a small body table and one rule: a known form's body at +2, anything else under its first
argument. So Scheme `if` put its else branch at +2, a body form on the head line (`(begin (foo)`) did not set the
column for the rest, Emacs Lisp's `use-package` and `with-eval-after-load` lined up under their first argument,
and gg=G on `scm/evil.scm` changed 303 lines once its literals were made neutral.

- **The algorithm** (`lispIndentFor`, `src/editor-core.ts`) is Emacs 31's `calculate-lisp-indent` with
  `scheme-indent-function` or `lisp-indent-function`:
  - With nothing before the line in its list, the line goes one past the open paren.
  - The column a line takes by default is that of the list's second element when it is on the head's line (the
    head is not alone there and no blank follows the paren), else the head's. On a later line it is the first
    sexp of the line holding the last complete sexp.
  - A head that is a list, a vector or a string is data: under the first element, or under that line's first
    sexp. Prefix characters (`'` `` ` `` `,` `#`) are read past, as Emacs reads them, so `('a 'b` is a call.
  - A method of N puts the first N arguments at +4 on lines of their own (only the first and second; a later
    one takes the default column) and the body at +2; `defun` puts the body at +2 when the last sexp is on the
    head's line; Scheme's `let` method treats a named let as two arguments.
  - A line that starts with `:` goes under an earlier `:keyword` that starts a line in the same list, as Emacs does
    for `use-package` and `:hook`.
- **The tables**:
  - `SCHEME_INDENT` is scheme.el's table, including its MIT Scheme forms. To it are added the forms Edwin's own
    Scheme defines (`save-excursion`, `with-current-buffer`, `dolist`, `dotimes`, `while`, `with-mutex`,
    `on-server`, `evil-define-key`, the `evil-define-command`/`motion`/`operator`/`text-object` forms,
    `evil--bind`, `gptel-make-preset` …), each given its Emacs Lisp namesake's method. In Scheme a head of more
    than three characters that starts with `def` and has no method is a defun, as scheme-mode has it.
  - `ELISP_INDENT` holds the `lisp-indent-function` values Emacs 31.1 reports, with `use-package`, gptel,
    transient, evil, general and lispy loaded: the core special forms and macros (`if` 2, `defun` 2,
    `with-eval-after-load` 1, `use-package` defun, `cl-*`, `pcase*`, `when-let*` …) and the macros of those
    packages that the owner's configuration uses. Emacs Lisp no longer has the `def` rule.
- **Dialect**: a buffer whose file (or name) ends in `.el` is indented as Emacs Lisp, the rest as Scheme. A `.el`
  file still opens in Edwin's scheme-mode, and lang-lisp-modes gives it a mode of its own.
- **Lines left alone**: a line that starts inside a string, a `#| |#` comment or a `#;` datum, and a `;;;` line,
  as `lisp-indent-line` leaves them. An empty line stays empty under `=` (`indent-region`,
  `src/editor-prims.ts`), as in Emacs.
- **Edwin's own Scheme files** are not reformatted here. gg=G on the 18 `scm/*.scm` changes 22 lines, each the
  way scheme-mode indents it (checked form by form with Emacs 31.1); the test names each form:
  - `org.scm`, 17 lines: `(define note-capture-templates` and `(define dailies-capture-templates`, whose value
    on the next line goes to +2 (a `define` is a defun), not the file's +6.
  - `evil.scm`, `init.scm` and `markdown.scm`, 1 line each: the second line of a quoted list of symbols
    (`'(dired-mode …`, the modes for `evil-define-key`, `evil-repeat`) goes under the list's second element, as
    for a call, where the file put it under the first.
  - `pi.scm`, 2 lines: `dynamic-wind`'s second and third thunks at +4 (method 3).
  - Every other file is unchanged.
- **Choices** (where Edwin differs from Emacs 31.1, written down in the test):
  - Edwin's own forms have methods that scheme-mode lacks, so `(with-current-buffer b` puts its body at +2 where
    scheme-mode puts it under `b`.
  - A line after a string's last line goes under that line's first sexp. Emacs scans the string's tail as code:
    in `(foo "a⏎b" c⏎d)` it puts `d` at column 0, Edwin puts it under `c`.
  - A vector after a list that closed on its line takes the column `lisp-indent-line` (Emacs's `TAB`) gives.
    Emacs's `indent-region` gives another column there, because it carries a parse state across the closed list.
  - A line inside `#| |#` or a `#;` datum keeps its indentation; Emacs indents it as code.
  - `cl-flet`'s and `cl-labels`' local definitions are indented as calls, not as defuns (Emacs's
    `lisp--local-defform-body-p`); the owner's configuration does not use them.
  - Emacs indents with tabs where `indent-tabs-mode` is on (Customize's `custom.el`); Edwin indents with spaces.
  - No `lisp-indent-local-overrides` and no `(declare (indent …))` read from the buffer: the tables are fixed.
- **Not in it**:
  - `=G-idem-evil-jump-item` stays failing. It is lines 379-387 of `evil.scm` without the form's head, so its first
    line is at top level, and Emacs 31.1 indents it to the same text as Edwin, byte for byte; the test asserts
    that text. The whole form (`=G-idem-jump-item`) keeps its lines.
  - `=G-nix`, `RET-nix` and `RET-py` belong to lang-syntax-indent-*, `=G-rkt` to lang-lisp-modes (`.rkt` is not
    a Lisp buffer), `ysiwf-function` to se-surround, and the org `M-RET` cases to se-org-meta-return.
  - `RET-indent` and `RET-indent-2` fail at 77557e9 and here alike. Insert-state `RET` (`evil-newline-and-indent`)
    indents the new line right but leaves the blank before point at the end of the line it splits
    (`(define (f x) ⏎  (g x))`), which Emacs's `newline-and-indent` drops. That is not an indenter rule.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-structural`; `test/structural.test.mts` now has
  124 tests (25 new):
  - The audit's 10 cases on `=` that failed at 77557e9, driven by keys: `=G-if-scm`, `=G-use-package`,
    `=G-with-eval-after-load`, `=G-idem-evil-comment-op`, `=G-idem-init-prog`, `=G-idem-jump-item`,
    `=G-whole-evil.scm`, `=G-whole-emacs.scm`, `=G-whole-init-prog.el`, `=G-whole-evil.scm-neutralised`. The four
    whole-file cases read the audit's snapshots from `test/fixtures/indent`, with one host and one user name in
    `init-prog.el` replaced.
  - 9 audit cases that passed there and still must: `=G-basic`, `=G-let`, `=G-if-el`, `=G-string`, `=G-comment`,
    `=G-undo`, `=G-unbalanced`, `o-indent`, `TAB-indent`.
  - `=G-idem-evil-jump-item` against Emacs's output.
  - 23 forms whose expectations were checked against Emacs 31.1: Scheme and Emacs Lisp `if`, a body on the head
    line, vectors and brackets, named let, `do`, `dynamic-wind`, the `def` rule in each dialect, `defun`,
    `defcustom`, `gptel-make-openai`, `transient-define-prefix`, `condition-case`, Edwin's own forms, prefixed
    and data heads.
  - Empty lines, `;;;` lines, strings, `#| |#` and `#;` left alone.
  - gg=G on a 184-line Scheme and a 238-line Emacs Lisp corpus compared line by line with Emacs 31.1's
    `indent-region` (`corpus.emacs.scm` and `corpus.emacs.el`), equal everywhere but the 12 lines written down
    as choices.
  - gg=G on every `scm/*.scm`, which changes only the forms listed above.

  On 77557e9, 16 of the 124 fail: the 10 cases and 6 of the new tests. Also by hand, with Emacs 31.1 in batch:
  the owner's 15 `.el` files, indented by Edwin and by Emacs (with those packages loaded), come out the same,
  except `custom.el`, where Emacs's tabs are the only difference. The audit's 216 cases with an expected text,
  run headless with one runner before and after: 148 pass before and 158 after, exactly the 10 above gained and
  none lost. With the runner then fixed to send `Tab` and `Enter` as keys, the final code passes 160 (the 2 more,
  `TAB-indent` and `md-M-x-demote`, had not been driven before; `TAB-indent` passes at 77557e9 in the suite).
  Also passed: `edwin-typecheck`, `edwin-headless` (21), `edwin-prog` (41), `edwin-scheme` (38), `edwin-markdown`
  (20), `edit-babel` (14), `edit-notes` (18), `edit-lockdown` (6), `edit-security` (21) and `nix build .#edwin`
  (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 36), each exit 0;
  and `nix flake check --keep-going --max-jobs 2` on this commit's code, tests and fixtures before these notes were finished (exit 0, "all checks passed!").

## One comment rule for gc and M-; (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `se-comment`): B6 of the structural-editing audit
(`docs/emacs-to-edwin/structural-editing-audit.md` in the fleet repository). lang-comment-syntax and lang-prog-mode
had already given each mode its comment syntax, so `gcc` wrote `//` in `.js` and `<!-- -->` in Markdown, and
`comment-line` no longer hard-coded `;; `. What was left: `gc` took only its own opener as a comment, so `;;; Header`
became `; Header` and `; foo` became `;; ; foo`, while `M-;` stripped any run of `;`.

- **`comment-toggle-lines`** (`scm/emacs.scm`) is the one rule, and `gc`/`gcc` (`evil-comment-operator`,
  `scm/evil.scm`) and `M-;` (`comment-line`) both call it. Over a range of lines: when every non-blank line is a
  comment it strips each, else it comments each non-blank line at its indentation; blank lines are left alone.
- **What counts as a comment** (`comment--opener-re`): an opener of one character repeated counts with any more of
  that character, and is stripped whole with one space after it: `//` and `///`, `#` and `##`. Scheme's `;;`
  counts as any run of `;`, one included, since one `;` starts a Lisp comment and the second is a convention (Emacs's
  `comment-add`). So `;;; Header` gives `Header` and `; foo` gives `foo` under both commands, while `/ x` in `.js`
  is not a comment and is commented to `// / x`. A block opener (`<!--`) counts only as itself and with its closer
  at the end of the line.
- **`M-;` follows `gc` on a region**: `comment-line` takes the region's lines (the last one left out when the region
  ends at its start, as Emacs's) and decides for all of them at once, as Emacs's `comment-or-uncomment-region`
  does; before, it toggled each line on its own. On a blank line it does nothing, as Emacs's `comment-line` with
  `comment-empty-lines` nil. With no region it takes the line and the N-1 after it, no further than the last line;
  a negative N takes the -N lines above, no further than the first (Emacs's meaning), and 0 takes none.
- **`M-;` in Visual state** is `gc` (`evil-visual-state-map`): Evil in Emacs gives `comment-line` a region over the
  selected lines, whereas Edwin's region is the raw point and mark, which in linewise Visual stops at the start
  of the last line and would leave it out.
- **The audit's four `M-;` failures**: `M-;-nix-hex` (`ESC ;` sent as bytes) gave `;; ` in .nix, which
  lang-comment-syntax had already fixed. The other three (`M-;-scm`, `M-;-nix`, `M-;-insert-nix`) came from the
  audit's key delivery, not Edwin: `M` and `-` arrived instead of `M-;`, which fits tmux taking the `;` as its
  command separator. In Normal state they gave "Beginning of buffer" and in Insert state typed `M-`, as the audit
  recorded. The terminal decoder reads `ESC ;` and the kitty key `CSI 59;3u` as `M-;`, `M-;` is `comment-line` in
  `global-map`, and Insert state reaches it; the tests drive them by key, the hex cases through the decoder, and
  check that `M` then `-` on line 1 gives that echo and Insert state types `M-`.
- **Choices** (where Edwin differs from Emacs): `M-;` with a count leaves point where it was; Emacs's
  `comment-line` moves it past the lines. `gca(` on lines of a list comments those whole lines (gc is linewise);
  the audit gave `gca(-multiline` no expected text, and it is not in the suite.
- **Not in it**: in Org, `gc` and `M-;` on `#+TITLE` still strip the `#` (Emacs's `comment-start-skip` needs a
  blank after it), as before. Nothing reads strings or the lexer, so a `#` inside a string at the start of a line
  counts; no `comment-dwim`, `comment-region` or end-of-line comments.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-structural`; `test/structural.test.mts` now has
  150 tests (26 new):
  - The audit's 8 comment cases that failed at 73d9f03, driven by keys: `gcc-js`, `gcc-md`, `gcc-uncomment-;;;`,
    `gcc-uncomment-;`, `M-;-nix`, `M-;-scm`, `M-;-insert-nix`, and `M-;-nix-hex` (its bytes `1b 3b` through the
    terminal decoder).
  - 14 audit cases that passed there and still must: `gcc`, `gcc-toggle`, `gcc-indented`, `3gcc`, `gcj`, `Vjgc`,
    `gcc-dot`, `gcc-undo`, `gcc-nix`, `gcc-py`, `gcc-el`, `gcip`, `M-;-scm-hex`, `M-;-toggle-hex`.
  - `gc` and `M-;` giving the same text on 8 inputs in Scheme, `.js`, `.nix` and Markdown (runs, a mixed range,
    a one-character `/` or `;` that is no comment, closed and unclosed block comments); `M-;` on a Visual
    selection, on an Emacs region of mixed lines, with a count past the last line and on a blank line; the
    decoder's `M-;`, its binding, and what the audit's `M` `-` did; `C-u - M-;` in Emacs state on a commented
    last line, `(comment-line -1)` and `comment-toggle-lines` with -1 lines returning at once and changing nothing
    (a review found the first two running into the 8 s limit), and `-2` and `-5` from the third line.

  On 842e243 (se-indent), 5 of the 150 fail: `gcc-uncomment-;;;`, `gcc-uncomment-;`, the test of `gc` and `M-;`
  giving the same text, the one of `M-;` on a region and the one of a negative count. The other 6 audit cases pass
  there: `gcc-js`, `gcc-md` and `M-;-nix-hex` through lang-comment-syntax and lang-prog-mode, the other `M-;` ones
  once the key is delivered. With the review's fix (the negative count) these 150 pass, and so do `edwin-prog` (41)
  and `edwin-typecheck`. The rest were run on the commit before the fix, whose code differs only in
  `comment-line`'s negative count and the `>=` in `comment-toggle-lines`'s loop (scm/emacs.scm) and whose
  structural suite lacks the 4 tests above; there passed `edwin-headless` (21), `edwin-scheme` (38),
  `edwin-markdown` (20), `edit-lockdown` (6), `edit-security` (21) and `nix build .#edwin` (unit 30 and 1 ignored,
  `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 36), each exit 0, and `nix flake check --keep-going
  --max-jobs 2` on that commit's code and tests before these notes were finished (exit 0, "all checks passed!").

## Surround fixes (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `se-surround`): B7 of the structural-editing audit
(`docs/emacs-to-edwin/structural-editing-audit.md` in the fleet repository). Before, `ys` could not be repeated
with `.` (it ran under `evil-yank`, which is not repeated); `yss)` on an indented line put the indentation inside
the pair; `cs)]` over several lines joined them (`string-trim`); `ds)` took the blanks inside `( foo )`; `ys2e)`
read the `2` as a key and failed; `ysiwf` wrapped in `f`; and `V S)` put the pair on the line itself.
Expected behaviour was checked against evil-surround's own source (evil-surround 20240325.852 from nixpkgs).

- **`.` repeats `ys`** (`surroundEdit`, `src/evil-core.ts`): once a surround has been made, the change being
  recorded for `.` is marked as `evil-surround-region`'s, which is repeated, instead of `evil-yank`'s, which is not.
  `.` replays the keys, so `ysiw)` then `fb.` wraps `bar` too, and a yank alone is still not repeated.
- **A count before the motion** (`ys2e)`, `ys2s)`): read as the operator reader does and multiplied by a count
  before `ys` (`2ys2w)` is `ys4w)`). `.` with a count replaces the count before `ys`.
- **`ysw` wraps as `cw` changes**: the word without the blanks after it, as evil-surround puts itself on
  `evil-change-commands`. `cw` (`motionRange`) is `ce`, except that, as in Vim, point on a word's last character
  counts that word as the first of the count: `cw` there changes that one character and `c2w` goes on to the next
  word's end. So `ysw)` on `ab cd` with point on `b` gives `a(b) cd`, on `a b` gives `(a) b`, and `ys2w)` on
  `a b c` gives `(a b) c`. Before, `e` from a word's end went on to the end of the next word and took it too.
  A count that runs past the buffer's last word stops at that word's end (`evil--forward-word-end-1`,
  `scm/evil.scm`): `e` with no word after point stays, so `ys2w)` on `ab` with point on `b` gives `a(b)` and
  `c2wX` on `x ab` from `$` gives `x aX`, both keeping the final newline. Before, `e` went on to the end of the
  buffer, past the final newline, so the pair or the change took it (`cw` did so on a69f078 too).
- **Lines** (`evil--surround-insert`, `scm/evil.scm`): `yss` and any linewise range of one line are wrapped from
  the first non-blank to the last non-blank, so `yss)` on `  foo bar` gives `  (foo bar)`. More than one line
  (`ysj`, `2yss`, `ysip`), and Visual `S` on lines even on one (`V S)`), put the opening and closing strings on lines
  of their own, at the first line's indentation and without their pad blank: `foo` with `V S)` gives `(`, `foo`, `)`.
- **`ds` and `cs`** (`evil--surround-take`): an opening bracket (`ds(`, `cs([`) also takes the blanks just inside
  the pair; any other character (`ds)`, `cs)]`, `ds"`) leaves them, as evil-surround does, so `ds)` on `( foo )`
  gives ` foo `. Only spaces and tabs are taken, never newlines, and `cs` no longer trims the text it keeps, so
  `cs)]` on `(`, `  foo`, `)` keeps the three lines. A new pair's pad blank (`[ ` ` ]`) is left out next to a
  newline, so `cs([` there gives `[`, `  foo`, `]` and no line ends in a blank.
- **`f`** (the `<surround>` interactive code, `surroundChar`): after `ys{motion}`, `cs{old}` and Visual `S`, `f`
  reads a function name in the minibuffer and wraps the text in a call of it, `name(` and `)`, as evil-surround's
  `evil-surround-function`: `ysiwf g RET` on `foo` gives `g(foo)`, in every mode. `.` replays the name typed;
  `C-g` at the prompt changes nothing. `cs` reads both characters, so the new one never runs as a command, but
  finds the old pair before `f` asks for a name: `cs(f` with no `(` around point fails with `No surrounding (`.
- **Choices** (where Edwin differs from evil-surround):
  - The lines inside a pair put on lines of its own are left as they were; evil-surround runs `indent-region` over
    them (in a Lisp buffer, `foo` would move under the `(`). `=` reindents them. The audit's `VS)-linewise`
    expects them unindented, and the test asserts that.
  - `ds(` and `cs(` take spaces and tabs inside the pair, not newlines; evil-surround takes any whitespace, so its
    `cs([` over several lines joins them, which is what the package asked to stop.
  - The function name is prompted for with `Function: `; evil-surround's prompt is empty.
  - `ds` of a character that is no opening bracket used to take the blanks inside too (`ds"` on `" b "` gave
    `b`); it now keeps them, as evil-surround.
- **Not in it**: `C-f` (`(name ` and `)`, evil-surround's prefix call), `t` and `<` as tags (Edwin's `<` stays
  the pair `< >`), `#` as `#{ }`, and surround over a Visual block, which wraps the block's first to last character
  as before.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-structural`; `test/structural.test.mts` now has
  172 tests (22 new):
  - The audit's 8 surround cases that failed at a69f078, driven by keys: `ys2e)`, `yss)-indented`,
    `ysiwf-function`, `ds)-keeps-space`, `cs)]-multiline`, `VS)-linewise`, `ysiw)-dot` and `yss)-dot`.
  - 8 audit cases that passed there and still must: `ysiw)`, `ysiw(`, `ysiw"`, `ysiwb`, `ysiw*-unknown`,
    `vS)-charwise`, `ysiw)-undo`, `ysiw)-in-el`. The other `ds`, `cs` and `ys` cases of the audit were already
    in the suite from se-pair-objects.
  - Lines (`yss(` with trailing blanks, a tab, no final newline; `2yss)`, `ys2s)`, `ysj{` in Nix, `ysip)`, `ysj)`
    with no final newline), counts (`2ys2w)`, `ys3e)`, `ysw)`), `ysw)` `ys2w)` `ys2W)` `cw` and `c2w` from a
    word's last character, and `ys2w)` and `c2w` there with no word after it, keeping the final newline; Visual `S` on two lines, on one line and charwise;
    `ds(` `ds)` `ds"` `cs)]` `cs(]` `cs([` `cs)[` on one line and over several; `f` with `ys`, `cs` and Visual `S`
    in Scheme, `.js` and Python, `.` and undo after it, `C-g` at its prompt, `cs(f` with no pair asking for no
    name; `.` after `ys` across a yank, a yank alone not repeated, a count inside `ys`'s keys and one given to `.`; every surround case of the audit that
    starts from a balanced Lisp buffer ends balanced.
  - Each case starts with nothing to repeat (`buffer` clears `dotLast`): on a69f078 `yss)-dot` passed by chance, with
    a `.` left over from an earlier case.

  On a69f078 (se-comment), 13 of the 172 fail: the 8 audit cases and 5 of the new behaviour tests. The `cw` and
  `cs(f` cases were added later, inside two of those 5 tests, and fail on 134af95 too. Also passed on the final
  code, each exit 0: `edwin-typecheck`, `edwin-headless` (21), `edwin-scheme` (38), `edwin-prog` (41),
  `edit-conformance` (29), `edit-lockdown` (6), `edit-security` (21) and `nix build .#edwin` (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 36). `nix flake check` was
  not run.

## Org M-RET and the subtree docstrings (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `se-org-meta-return`): B8 and B12 of the structural-editing
audit (`docs/emacs-to-edwin/structural-editing-audit.md` in the fleet repository). Before, `M-RET` on a list item
(`- foo`, `1. foo`, `- [ ] foo`) or a plain line made the new item but left point at the start of the line after
it, so `M-RET bar` gave `- foo`, an empty `- ` and `bar`; and on the last headline of a buffer ending in a newline
it put a blank line before the new headline. The docstrings of `org-promote-subtree` and `org-demote-subtree`
named `<<` and `>>`, which act on the headline alone.

- **Point on the new item** (`org-meta-return`, `src/org.ts`): `Ed.replaceText` moves point past text inserted at
  point, and the item and plain-line branches then added the inserted length a second time. They now place point
  from where it was before the edit, so the text typed goes on the new item, from Normal state (`M-RET`, `M-x
  org-meta-return`), from Insert state at the end of the line, and when splitting a line in the middle.
- **No blank line after the last headline**: the new headline goes before the newline that ends the entry, as it
  already did before the next headline; `* A` then `M-RET B` gives `* A`, `* B`. The same in Markdown (`# A`) and
  for `org-insert-todo-heading`, which goes through `org-meta-return`.
- **Docstrings (B12)**: `org-promote-subtree` names `M-h` and `M-<left>`, `org-demote-subtree` `M-l` and
  `M-<right>`, the keys bound to them, and each says that `<<` or `>>` changes the headline alone. The docstrings
  are those of the commands in `src/org.ts`, where both are defined; no scm file holds them.
- **Choices**: blank lines already at the end of the entry stay above the new headline, and none is added
  (`* A`, blank, then `M-RET B` gives `* A`, blank, `* B`); Org's `org-blank-before-new-entry` is not modelled.
- **Not in it**: the audit's other failing Org and Markdown cases, which are list-structure and Markdown features,
  not B8: `M-l` and `M-j` on a list item (`org-M-l-item`, `org-M-j-item`), `o` continuing a list item
  (`org-o-item`) and `M-l` demoting a Markdown heading (`md-M-l`).
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-structural`; `test/structural.test.mts` now has
  188 tests (16 new):
  - The audit's 8 `M-RET` cases that failed at 73d9f03 and still at 6608209 (se-surround), driven by keys:
    `org-M-RET-heading`, `org-M-RET-item`, `org-M-RET-numbered`, `org-M-RET-checkbox`, `org-M-x-meta-return-last`,
    `org-M-RET-item-middle`, `org-M-x-meta-return-item-last`, `org-M-RET-item-insert-eol`.
  - 5 audit cases that passed there and still must: `org-M-RET-middle`, `org-M-l`, `org-M-h`, `org->>`, `org-<<`.
  - The last headline with a body, at level 2, with no final newline, with a trailing blank line, before a next
    headline after a blank line, and in Markdown; items indented, with `+`, `1)` and a checked box (the new one is
    `[ ]`); a plain line under a headline from Normal state and from the end of the line in Insert state; splitting
    an item and a headline mid-line; `org-insert-todo-heading` on the last headline; the two docstrings, the
    `M-<left>` and `M-<right>` bindings, and `M-l` `M-h` against `>>` on a subtree.

  On 6608209 (se-surround), 11 of the 16 new tests fail: the 8 audit cases and the 3 behaviour tests. Also passed
  on the final code, each exit 0: `edwin-typecheck`, `edwin-headless` (21), `edwin-markdown` (20), `edit-notes` (18)
  and `edwin-scheme` (38), and `nix build .#edwin` (unit 30 and 1 ignored, `tests/gui.rs` 5 and 1 ignored,
  `tests/terminal.rs` 36). `nix flake check` was not run.

## % outside Lisp passes over strings and comments (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `se-match-nonlisp`): B11 of the structural-editing audit
(`docs/emacs-to-edwin/structural-editing-audit.md` in the fleet repository). Before, `%` outside Lisp counted every
bracket. So `{ a = "}"; }` in Nix went from its first `{` to the `}` in the string, and a `)` in a Python comment
or a TypeScript string ended a call.

- **`Ed.codeLexOf`** (`src/editor-core.ts`) classes each character of a programming language's buffer as string,
  comment or code. A buffer counts when its mode derives from `prog-mode`. Comments come from the mode's comment
  syntax, the same `comment-syntax` that `gc` and `M-;` read, so a `set-comment-syntax!` in init.scm changes it
  too. Strings come from a small table of quotes per mode, found by the mode or the nearest mode it derives
  from:
  - Python: `"""` and `'''` over lines; `"` and `'` ending at their line's end.
  - JavaScript, TypeScript, TSX: `"` and `'` on one line, and `` ` `` over lines with `${…}` read as code.
  - Nix: `"…"` and `''…''`, both over lines and both with `${…}` read as code. `''$`, `'''` and `''\` are the
    `''` string's escapes.
  - C, C++, Java, C#: `"` and `'` on one line. Go adds `` ` `` raw strings over lines. Shell: `'` with no escapes
    and `"`, both on one line.
  - Any other programming mode, Rust among them: `"` on one line.

  A backslash escapes the next character except in shell's `'` and Go's `` ` ``. A string left open on a line
  stops there when its quote is a one-line quote, so one stray quote does not hide the rest of the file. A quote
  goes over lines only where the lexer reads every other use of its character. Rust's char literals (`'"'`) and
  raw strings (`r#"…"#`) and shell's here-documents (a `don't` in one) are not read, so Rust and shell keep
  one-line quotes: a wrong guess there costs the rest of its line, not the rest of the file. Nix's `''` opens a
  string only where it does not follow a letter, digit, `_`, `-` or `'`, since a Nix name may end in primes
  (`a'`, `a''`). In shell (`sh-mode` and any mode derived from it) a `#` opens a comment only where it does not
  follow `$`, `{` or a word character, so `$#`, `${#a[@]}` and `a#b` stay code. In every other language whose
  comment is `#` (Python, Nix, YAML, TOML, Terraform and the rest), every `#` in code opens a comment, so `b#)`
  in Python or Nix is a comment. An interpolation's `${` and the `}` that closes it are string, and the code
  between them is code, so `${f({})}` matches inside itself.
- **`%`** (`evil--jump-item`, `matchBracket`, `src/evil-core.ts`): in such a buffer, the first bracket at or after
  point on the line that is code is the one matched, and only brackets that are code count towards the match. A
  line whose only brackets are in a string or a comment gives "No matching bracket on this line" and point
  stays, as it does in Lisp. Lisp buffers still use the Lisp lexer, unchanged.
- **Cost**: the classes are kept for the buffer's version. Typing pays nothing; the first `%` after a change lexes
  the whole buffer once, and `%` again, or after moving, reuses that. On 10,000 lines of Python, TypeScript or
  Nix, `%` after a one-character change took 0.9 to 1.4 ms (median of 50) on ex44; the test holds it to 2 ms.
  Native string search skips to the next possible opener in code, or the escape, closer, interpolation or line
  end inside a string. The lexer checks only those positions in JavaScript.
- **Choices** (where Edwin differs from Emacs and Evil):
  - It uses Edwin's own lexer, not the tree-sitter tree: one path that works in a terminal frame, the window, a
    web frame and edwind alike (the last two have no tree), and that the headless suite can prove.
  - A bracket in a string or a comment is never matched, even with point on it. Vim's matchit matches inside the
    string then; Edwin goes on to the next bracket of code on the line, as its Lisp `%` already did.
  - Text that is not a program (Fundamental, Text, Org, Markdown) still counts every bracket, since quotes and
    `#` mean nothing there.
- **Not in it**: Python's f-string `{…}` and shell's `$(…)` inside `"…"` are string, not code. JavaScript's
  regexp literals (`/\(/`) are code. Rust's raw strings and char literals are not read (Rust's `'` is not a quote,
  because `'a` is a lifetime), nor are C++'s raw strings and C#'s verbatim strings, and Nix's `$${` is not taken
  as an escape. Two one-line mislexes, each costing `%` the rest of its line: C++14's digit separators
  (`1'000` opens a `'` string) and shell's backslash-escaped quote outside quotes (`it\'s` opens one). Only `%`
  reads these classes: outside Lisp the pair text objects, `ds`/`cs` and expreg are as
  before. The audit's `pct-clj-string` (`%` over a string in `.clj`) still fails: `.clj` has no mode yet and opens
  in Fundamental (audit gap 10, not B11).
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-structural`, where `test/structural.test.mts` now
  has 219 tests (31 new):
  - The audit's one B11 case, `pct-nix-string-brace`, which failed at 73d9f03.
  - 27 reproductions driven by keys:
    - Python: a string, an escaped `'`, a `#` comment, a `#` comment right after a word and right after `{`, a
      triple-quoted string over lines, `%` from a closing `]`, and a bracket in a string before the first code
      bracket.
    - TypeScript: a string, `//`, `/* */`, a template string over lines, a call inside an interpolation, and the
      braces inside an interpolation.
    - Nix: `#`, a `#` right after a word, `/* */`, a `''` string over lines, a `''$` escape, and the braces inside
      an interpolation.
    - C: a char literal `')'`.
    - Six guards: shell's `${#a[@]}`; a Rust char literal `'"'` and a shell here-document holding `don't`, each
      leaving the lines after it code; a Python `"""` inside a `#` comment and Nix names ending in `'` and `''`,
      neither opening a string; a `.txt` buffer that still counts the bracket in its quotes.
  - A line whose brackets are all in a comment or a string, in Python, TypeScript and Nix: the message, and
    point stays.
  - The classes of a Python line, kept for the version and made again for another comment syntax; a Nix buffer
    after `set-comment-syntax!`.
  - The 2 ms budget: in 10,000 lines each of Python, TypeScript and Nix, `%` on a block's first line after each
    of 50 one-character changes lands on the right bracket, with a median of at most 2 ms.

  At 13413e9, the tip this package started from, 25 of the 31 new tests fail: all but the six guards. The 188
  earlier tests pass there and still pass. The five tests a review added (`#` after a word or `{` in Python and
  Nix, `"""` in a Python comment, Nix's primed names) each fail at 56d52ce, this package's first commit, where
  every `#` after a word was code and `''` opened a string after a name. Also passed on the final code, each exit 0: `edwin-typecheck`,
  `edwin-prog` (65), `edwin-headless` (21), `edit-lockdown` (6), `edit-security` (21) and `nix build .#edwin`
  (unit 41 and 3 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 37 and 1 ignored). `nix flake
  check` was not run.

## Balanced brackets in Lisp buffers (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-lisp-brackets`): balanced insertion and deletion, the
matching bracket face and the sexp motion primitives for Lisp. Before, typing in a Scheme or Emacs Lisp buffer
was electric-pair-mode's: `(` paired except before a word, `)` was inserted unless the next character was one, `"`
in a string ended it, `;` could comment out the closing brackets of its line, and DEL took a bracket alone unless
the pair was empty, so a few keys left the buffer unbalanced. The audit (`structural-editing-audit.md` in the fleet
repository, "Missing" items 1, 6 and 7) lists the cases; lispy and paredit, which the owner's Emacs uses, were the
model. A Lisp buffer here is `scheme-mode` or `scheme-interaction-mode` (`.scm` and `.el` files), not a minibuffer,
with `electric-pair-mode` on.

- **One guard** (`balanceSpan` and `keepsBalance`, `src/editor-core.ts`): every edit the keys below make is judged
  on a span: the text from the top-level form at or before it (a bracket in column 0) to the one after, when that is
  balanced (no bracket closes more than opened, all closed, no string, `#|` or `#;` left open). When it is not (a
  list in column 0 inside a form, or a buffer being repaired) and the whole buffer is, the span is the innermost
  list around the edit, or at top level the whole text; when neither is, the keys work as they did before
  (electric-pair-mode's), so an unbalanced buffer can be repaired by typing. `balanceSpan` reads all this off the
  classes the buffer's lexer already holds, with no lexing. An edit that would leave its span unbalanced is refused
  with `That would unbalance the brackets` and changes nothing. `keepsBalance` lexes only the piece of text around
  the edit, from the bracket before it to the bracket after it (where the lexer is in its first state), with the
  edit made: when that piece leaves nothing open, still ends with its bracket, changes the depth by as much as
  before and goes no lower than before, the text outside it lexes as before at the same depths, and the edit is
  allowed. Anything else (a `#;` that takes the next datum, an edit that is refused) is judged by lexing the whole
  span with the edit made (`balancedLisp`). So a key costs the piece between two brackets, plus a scan of the
  form's classes; the first version lexed the whole form twice per key, which inside one large indented form (an
  R7RS `define-library`, a long quoted table) grew with the form.
- **Typing** (`self-insert-command`, `src/extras.ts`), in code:
  - `(` and `[` insert the pair, point inside, with a blank between it and an atom before or after it, as lispy's
    `lispy-pair` does (lispy 20230314.1738, the nixpkgs one): `foo` then `(` gives `foo ()`, `(` before `foo` gives `() foo`. No blank after a quote or a `#` prefix
    (`'()`, `#()`, `#u8()`).
  - `)` and `]` move out of the list around point, past its closing bracket, whatever lies between; at top level
    they are refused with `No list to close here`.
  - `"` inserts `""`, point inside. In a string `"` inserts `\"`, and before the string's closing quote steps over
    it, so `"foo"` typed whole comes out as typed.
  - `;` with more code after point on the line puts that code on a line of its own, indented, as paredit's
    semicolon does: `(a b c)` with `;` before `b` gives `(a ;` and ` b c)`. After `#` it is a datum comment.
  - `|` after `#` opens and closes a block comment, `#||#`, point inside.
  - A backslash, in code or a string, reads the next character and inserts the two together (the interactive spec
    reads it), so `#\(`, `?\(` and `\"` never escape the text after point. In a comment it is a plain character.
    A key after it that is no character (`ESC`, `C-g`, `<left>`) inserts nothing and runs as typed, so `\` then
    `ESC` leaves Insert state with the text unchanged; there is no lone backslash to insert.
  - Anything else, and every character in a string or a `;` or `#|` comment, goes in as typed, through the guard.
  - Point between a backslash and the character it escapes is taken past that character first.
- **Replace state** (`R`, the same `self-insert-command`): each character overwrites the one at point, or at a
  line's end is inserted, as evil-core's Replace state does, and that edit goes through the guard first. A bracket,
  a string quote, a `;` or a backslash that would leave a bracket unmatched, and any character over a bracket or a
  string's quote, is refused with `That would unbalance the brackets`; plain characters over plain characters, a
  bracket over the same bracket and brackets or quotes in a string or a comment replace as before. Replace state
  pairs nothing and reads no character after a backslash: the rules above are Insert and Emacs state's. `DEL` there
  (`evil-replace-backspace`) puts the replaced character back before point, wherever point now is; that edit is
  judged too and refused, the character kept for a later `DEL`, when it would unbalance: in `(a ‸bc)`, `R x` then
  `<left>` three times and `DEL` would put the `b` in place of the `(`. Before, Replace state was not guarded:
  `R)` on the `b` of `(a b)`, then `ESC`, gave `(a ))`.
- **Deleting** (`electric-pair-delete`, called by `delete-backward-char` and `delete-forward-char`, so `DEL`,
  `<deletechar>` and Emacs state's `C-d`): a bracket takes its whole list (with the quote before it, for DEL), a
  string's quote its whole string, a backslash or the character it escapes both, and a character literal's `#` or `?`
  the whole literal, and a character of a `#|` or `|#` its whole block comment, so `#|` typed and DEL straight after
  give back the text, as `(` and `"` do. `(foo)` with DEL after the `)` or after the `(` gives nothing; `"a\"b"` with
  DEL after the `\"` gives `"ab"`. `<deletechar>` and `C-d` on a list's closing bracket or a string's closing quote
  from inside delete nothing and move point to the list's opening bracket or the string's opening quote, as lispy's
  `C-d` does by default (`lispy-delete-sexp-from-within` nil): `(a (b c‸) d)` gives `(a ‸(b c) d)`, `'(b‸)` gives
  `'‸(b)`, `(f "abc‸")` gives `(f ‸"abc")`. Everything else is the one character, through the guard: DEL of the
  only `;` of a comment over a `)`, or of the newline before a bracket the comment above would take, is refused. A
  count deletes one at a time and ends at a move to the start, so `C-u 3 C-d` in `(f "ab‸c")` deletes the `c` and
  stops at `(f ‸"ab")`. A negative count deletes the other way by the same rules (`C-u -2 DEL` is `C-u 2 C-d`).
  Outside Lisp buffers DEL still deletes an empty pair whole, as before.
- **RET** (`newline`, `evil-newline-and-indent`, through `lisp-newline-prefix`): inside a `;` comment with more of
  it after point, the new line goes on with the comment, its run of `;` and a blank, so the rest stays a comment.
  A new line the guard refuses (between the `#` and `;` of a datum comment) is refused.
- **The list motions** (`src/editor-prims.ts`, on the lexer's classes, so brackets in strings, comments and character
  literals are not lists): `down-list` (`C-M-d`, negative backward down), `up-list` (forward out, no key, as in Emacs;
  negative is `backward-up-list`), `forward-list` and `backward-list` (`C-M-n`, `C-M-p`, over lists past the atoms
  between), `beginning-of-defun` and `end-of-defun` (`C-M-a`, `C-M-e`, a top-level form being one that starts with a
  bracket in column 0) and `transpose-sexps` (`C-M-t`). A step with nowhere to go signals `scan-error`. A negative
  count goes the other way in each: `(beginning-of-defun -1)` to the start of the next form, or the buffer's end;
  `(end-of-defun -1)` back to the line after the end of the last form that ends before point, or the buffer's start.
  Emacs 31 (`emacs -Q --batch`) agrees on forms with blank lines between them; with none, from inside a form Emacs's
  `end-of-defun -1` skips one more form (`(a)\n(b c)` from inside `(b c)` goes to the buffer's start), and Edwin stops
  at the line after `(a)`. `Ed.upListForward`, `downList`, `backwardDownList`, `nextListStart`, `prevListEnd`,
  `defunBefore`, `defunAfter`, `stringAt`, `inStringAt`, `inCommentAt` and `escapingAt` are the helpers, for the lispy
  packages to build on.
- **The matching bracket face** was already there: se-lexer's show-paren (`parenFlags`, the `paren` and
  `mismatch` faces) reads the lexer, and its test is in `edwin-structural`. It is unchanged.
- **Choices** (where Edwin differs from lispy, paredit or the audit):
  - `ep-(-before-word` expected electric-pair's `(foo`, which is unbalanced; Edwin gives `() foo`.
  - `ep-DEL-open-with-content` expected the list deleted, but its keys (`la`) put point after the `f`, not the
    `(`: DEL deletes the `f`, as lispy's `lispy-delete-backward` does. `ep-DEL-after-open` covers DEL after the `(`.
  - `CMb` (`$` then `C-M-b` on `(a) (b c)`) expected the list. Point is before the character the Normal-state
    cursor covers, the closing `)`, so `C-M-b` crosses `c`, as Emacs's backward-sexp from there does.
  - `)` and `]` close the list around point whatever its kind, as Emacs's scan-lists counts both kinds as one.
  - Inside a `#;` datum comment the characters are the comment's, so `(` there goes in alone and is refused, as the
    datum would no longer end; editing inside a datum comment needs electric-pair-mode off.
  - Joining a line into the `;` comment above it with DEL is allowed when the brackets stay balanced (the comment
    takes a whole list). That is Edwin's own choice; lispy was not checked for it.
  - `{` and `}` are plain characters in Lisp (no bracket to the lexer); electric-pair-mode paired them before, so
    audit case `ep-{` (`i{` on an empty line), which expected and got `{}`, now gives `{`.
  - `C-M-t` is bound globally, as in Emacs, and like `C-M-f` and `C-M-b` reads every buffer with the Lisp lexer, so
    in prose it swaps by that lexer's atoms: `it's ‸a (b) c` in a `.txt` buffer gives `ita 's (b) c`. Other modes'
    sexps wait for their syntax tables or tree-sitter.
  - `C-d` on a closing bracket or quote from inside moves to the start, lispy's default; the package's earlier
    versions deleted the whole list or string, as `lispy-delete-sexp-from-within` t does, so `C-u 3 C-d` in `(f "ab‸c")` could
    delete a whole form. Ending a count at that move is Edwin's own (lispy's count there was not checked). The `|#`
    of a block comment, from inside, still takes the whole comment: lispy has no rule for `#| |#`.
  - A negative count of `DEL` or `C-d` (`C-u -2 DEL` in Emacs state) deletes the other way through the guard; the
    earlier versions passed it to `delete-char`, past the guard.
  - Not guarded:
    - `x`, `d`, `c`, `C-w`, `C-u`, `C-k`, `M-d` and paste: they are lang-lispy-operators'.
    - `DEL` and `C-d` with an active region delete the region as it is (`delete-region`): `(a ‸(b) c)` with
      `C-SPC C-f DEL` in Emacs state gives `(a b) c)`.
    - `C-q` is undefined in Edwin (there is no `quoted-insert`), so `C-q )` says `C-q is undefined` and the `)`
      is typed as any `)` is, through the guard, leaving the list. A literal bracket needs electric-pair-mode off
      (`SPC t e`).
    - A backslash then `DEL`: `DEL` is no character, so the backslash inserts nothing and `DEL` runs as typed,
      deleting the character before point (`(a ‸b)` with `\` then `DEL` gives `(a‸b)`), through the guard as any
      `DEL` does.
- **Not in it**: the Normal-state motions `[(` `])` and atom motions on `W B E` (lang-lispy-motions), `d` with
  any command as a motion (`d-CMf`) and `ep-x-on-paren` (lang-lispy-operators), slurp, barf and the rest
  (lang-lispy-structural), `backward-kill-sexp`, and Clojure's `{ }` (lang-lisp-modes).
- **Checked by**, on ex44, on the one commit rebased onto emacs-to-edwin (39891f7):
  `nix build .#checks.x86_64-linux.edwin-prog` (65 tests, 65 passed: `test/prog.test.mts` now has 49, 24 new, and
  `test/editorconfig.test.mts` 16):
  - 11 audit cases, by id: `ep-DEL-after-close`, `ep-DEL-after-open`, `ep-DEL-open-with-content`,
    `ep-(-before-word`, `ep-"-inside-string`, `CMd-down-list`, `CMn-forward-list`, `CMt-transpose-sexps`,
    `CMa-beginning-of-defun`, `CMb` and `ep-{`; `ep-(-before-word`, `ep-DEL-open-with-content`, `CMb` and `ep-{`
    differ from the audit as written above.
  - Typing: the pairs and their blanks, `)` `]` out of a list over lines, `"` in code and in a string and at its
    end, brackets in strings and comments, `#|`, `{}`; backslashes in code, a string and a comment, point between a
    backslash and what it escapes, `;` before code, at a line's end and after `#`, `)` at top level; a backslash
    then `ESC` (Normal state, text unchanged), `<left>` (point moved, still Insert) and `C-g`; a refused edit and an
    unbalanced buffer typed into as before; on an inner-list span (a list in column 0 inside a form), `)` and `]`
    between the `#` and `;` of a datum comment refused, in a quoted table too, while a letter after the datum and
    DEL turning `#x;` into `#;` go through.
  - Deleting: lists by either bracket, with a quote, empty; strings by either quote and empty; escapes in strings
    and character literals (`#\(`, `#\)`, `#\space`, `?\(`) with DEL and `<deletechar>`; block comments, empty and
    not, by each character of `#|` and `|#`, and `#|` then DEL giving the text back; brackets in comments and strings
    as one character; the refusals, among them the `;` of a comment over `))((`, refused at top level and allowed two
    lists down (where only the whole form, lexed again, decides); an unbalanced buffer; `C-d` and `C-u 2 C-d` in
    Emacs state; `<deletechar>` on a closing `)`, `]` (with a quote before the list) and `"` (of an empty string
    too) from inside moving to the start; `C-u 2 C-d` and `C-u 3 C-d` ending at that move; `C-u -2 DEL` and
    `C-u -1 C-d` in Emacs state, and `C-u -1 DEL` of a comment's `;` over a `)` refused.
  - Replace state: `R` with `)`, `(`, `]`, `"` and `;` over a plain character, a backslash before a `)`, and a
    plain character over a bracket and over a string's quote, refused with the message; plain over plain (a count of
    two), `)` over `)`, `(` in a string, `)` in a comment and a character at a line's end replacing or inserting;
    the reviewer's `R)` then `ESC` on `(a b)`; `DEL` putting back a character away from the replacement refused,
    and right after it allowed.
  - RET in a comment, at a comment's end and in Emacs state; a minibuffer, a Nix buffer, electric-pair-mode off
    and an `.el` buffer.
  - The list motions with counts and their refusals, negative counts of `beginning-of-defun` and `end-of-defun`
    against Emacs 31's answers, and `transpose-sexps`.
  - The property test: 200 random balanced texts of lists, vectors, strings with escapes, character literals,
    `;`, `#|` and `#;` comments, and lists in column 0 (one with a `#;` datum and code after it on its line), in
    `.scm` and `.el`, in Insert, Emacs and Replace state in turn, each given 12 random keys at a random point
    (letters, blanks, brackets, `"`, `;`, `#`, `\`, `|`, `'`, DEL, `<deletechar>`, RET, `C-d` in Emacs state, and
    `<left>` and `<right>` in Replace state), checked balanced after every key; of the 2,400 keys, 1,655 changed the
    text and 335 were refused. With the guard taken out (`keepsBalance` always true) it fails on seed 21's second
    text; with Replace state's guard taken out, for a typed character or for `DEL` putting one back, it fails, as
    does the Replace-state test; with either of `keepsBalance`'s depth conditions on the piece taken out, the
    property test or the `))((` cases fail.
  - The guard's soundness, apart from the keys: 200 more such texts, and at every position of each, 14 edits (a
    letter, each bracket, `"`, `;`, `#`, `|`, `\`, a newline, `#;`, `||#`, `()`, inserted and replacing the
    character there, and that character deleted), judged by `keepsBalance` on `balanceSpan`'s span; every edit it
    accepts must leave the whole text balanced, lexed again. 567,556 edits judged, 2,669 refused that would have
    kept the text balanced (the guard being careful, logged, not a failure). A review found the hole this catches:
    on an inner-list span (a list in column 0 inside a form, where the span is the innermost list around the edit),
    `)` typed between the `#` and `;` of a `#;` datum made `#);`, a `;` comment running past the list's `)` and
    commenting out the line's rest outside the span; the span's own text lexed as balanced. Now a span that ends at
    a list's closing bracket must still end with that bracket after the edit (`balancedLisp`'s `closed`). Before
    the fix 114 of 358,933 edits of a direct fuzz were such unsound accepts, all of this kind; after it none, and
    8 more refusals.
  - The keystroke budget: in a 10,000-line buffer, 50 keys typed and then 50 DEL, each at a median of 2 ms or less
    for the guard. Before each key the buffer's lex is brought up to date untimed, as redisplay does after every
    command, and its time logged apart: that incremental lex restarts at a bracket in column 0, so inside one large
    form it costs in proportion to the form, with or without the guard (about 3 to 4 ms per key inside a 10,000-line
    form on ex44), and is not this package's. The shapes: top-level forms, entries of a list in column 0, column-0
    lists inside those entries, a form left open, and inside one indented form: in an entry of a quoted list, between
    its entries, and in an indented `define` of an R7RS `define-library`. In `edwin-prog` the key medians were
    0.045, 0.036, 0.351, 0.510, 0.902, 0.870 and 1.013 ms, and DEL's 0.038, 0.035, 0.275, 0.479, 0.915, 0.878 and
    0.984 ms (ex44 under a load average near 30). The first version, which lexed
    the whole form twice per key, took 5.055 ms per key in an entry of the indented quoted list (a local `node
    --test` run of this suite on it), so that case fails the budget there.

  Of the second version's tests (5028688), 4 failed on the first version (0858893; both are squashed into this
  commit): the backslash test, the deletion test, the list motions and the budget. Also passed on the final code, in the same `nix build` (exit 0): `edwin-typecheck` and
  `edwin-structural` (188 passed, its 2 ms keystroke budget at a median of 0.102 ms). Then `nix flake check`, on the
  same code with this paragraph's last sentence not yet written: every check passed but `edwin-bench`, whose shadow
  stack overhead came out at 11.8% and then 14.5% (limit 10%) while another worktree's flake check loaded ex44; it
  times `src/scheme.ts` alone, which this package does not change, and passed at 7.9% built again at a lower load,
  after which `nix flake check --keep-going` exited 0.

## Lisp modes: Emacs Lisp, Common Lisp, Clojure and Racket (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-lisp-modes`): Lisp modes with each dialect's indentation
rules and definition forms. Before, only `scheme-mode` and `scheme-interaction-mode` were Lisp buffers, `.el` files
opened in `scheme-mode` (indented as Emacs Lisp by their file name), and `.clj`, `.rkt` and `.lisp` files opened in
`fundamental-mode`: no brackets, no `=` ("No indentation rules for fundamental-mode"), no `%` past a bracket in a
string (the audit's item 71 and its cases `pct-clj-string` and `=G-rkt`). The owner's Emacs (`init-prog.el`) edits
`lisp-mode`, `emacs-lisp-mode`, `scheme-mode`, `racket-mode` and the three Clojure modes with lispy; it has no SLY,
SLIME or geiser, so no mode here evaluates code.

- **The modes** (`scm/prog.scm`, `define-language`, each derived from `prog-mode`, `;;` comments):
  `emacs-lisp-mode` (`.el`), `lisp-mode` (`.lisp`, `.lsp`, `.cl`, `.asd`; `#| |#` block comments), `clojure-mode`
  (`.clj`, `.cljs`, `.cljc`, `.edn`) and `racket-mode` (`.rkt`, `#| |#`). No `:indent`: the Lisp indenter decides
  the columns, and `tab-width` stays 8. `.scm`, `.ss` and `.sld` stay `scheme-mode`.
- **One dialect per buffer** (`lispDialect`, `src/editor-core.ts`, and the `lisp-dialect` primitive): the first
  mode of the buffer's mode chain in a table gives `scheme` (`scheme-mode`, `scheme-interaction-mode`, the
  minibuffer, `racket-mode`), `elisp`, `cl` or `clojure`; anything else is no Lisp. `isLisp` is that, so the lexer,
  the bracket guard, `%`, the sexp and list motions, `=`, show-paren, symbol completion and snippets treat every
  Lisp mode alike; `lisp-buffer?` (`scm/emacs.scm`) is the same test without the minibuffer.
- **The lexer reads each dialect** (`lex`, `markDocstrings`, given the dialect; the buffer's cached classes are
  dropped when its dialect changes, and the worker pool's and edwind's lex jobs (`src/pool.ts`, `server/jobs.mts`)
  are sent it; a dialect that is none of the four, as a job's argument could be, reads as Scheme, the tables having
  no prototype):
  - character literals: `#\c` in Scheme and Common Lisp, `?c` and `?\c` in Emacs Lisp, `\c` in Clojure, so `?\(`
    and `\(` are no brackets;
  - Clojure: `{ }` are brackets beside `( )` and `[ ]` (`#{` a set's prefix, `#?(` a reader conditional's), `,` is a
    blank, `~` and `~@` are quote prefixes, `#"..."` is a string (a regexp), `#_` is the datum comment (`#;`
    elsewhere), and a `^meta` after `defn` does not take the place of the name;
  - a `#` dispatch prefix goes with the list after it, where Emacs's syntax tables read it as an expression prefix
    too: a `#` alone before a bracket (`#(` in every dialect, Emacs Lisp's `#[`, Clojure's `#{`), Clojure's `#?(`
    and `#?@(` and Emacs Lisp's `#s(`. The lexer classes the prefix a quote prefix, so `forward-sexp` and `backward-sexp` cross it with the
    list (`(#(foo %) 1)`: `C-M-f` from after the `(` stops after `%)`, not after `#`) and the indenter counts it as
    one argument (`(when #(x)` then `y` at 2, as clojure-mode, scheme-mode, lisp-mode and emacs-lisp-mode give;
    it was 6). This was the same bug in Scheme, Common Lisp and Emacs Lisp, where Emacs also gives 2, so the fix
    is in every dialect. `#u8(` and Common Lisp's `#2A(` stay a sexp before the list, as Emacs reads them (`(when
    #u8(1)` then `y` at 6), though the datum comment still takes them whole. In Common Lisp the line after a head
    with a prefix goes under the head past it, as cl-indent puts it (`(#(a)` then `1` at 2, `(#'(a)` then `1` at
    3; Scheme and Emacs Lisp 1);
  - each dialect's keywords and defining words (`LISP_KEYWORDS`, `LISP_DEFINERS`): the definers' names get the
    function face, and a docstring after a `defun`, `defmacro`, `defgeneric` (Emacs and Common Lisp), `cl-defun`,
    `defn`, `defmacro`, `defmulti` or `defprotocol` (Clojure) the docstring face.
- **Clojure's `{ }`** (`src/extras.ts`, `src/evil-core.ts`): `{` pairs and `}` leaves the map as `(` and `)` do, a
  `}` that would close a list early is refused, and `%` and `C-M-f` pair braces by the lexer. In the other dialects
  `{` stays a plain character to type (lang-lisp-brackets' choice) and `%` still pairs `{ }` by their text, as before.
- **Indentation by dialect** (`lispIndentFor(t, cls, ls, dialect)`):
  - Scheme and Emacs Lisp: unchanged (se-indent's `scheme-indent-function` and `lisp-indent-function`), now chosen
    by the mode, not the file name.
  - Common Lisp: `common-lisp-indent-function` (Emacs 31.1's `cl-indent.el`) with its specs reduced to a count of
    distinguished arguments (`CL_INDENT`, 70 forms): up to that many at +4, the first body form at +2, the rest under
    the line before. A first argument whose spec gives it an offset of its own takes that when it starts its line
    (`CL_FIRST`): `unwind-protect`'s protected form, `(5 &body)`, at +5 (`(unwind-protect` then `(foo)` at 5, `(bar)`
    at 2), and the `(&whole 6 ...)` or `6` of `multiple-value-bind`, `destructuring-bind`, `with-slots`,
    `with-accessors`, `with-condition-restarts`, `defclass` and `define-condition` at +6 (`(multiple-value-bind` then
    `(a b)` at 6, `(f)` at 4, `x` at 2). The forms with a tagbody (`lisp-indent-tagbody`, `CL_TAGS`): a line among
    `tagbody`'s arguments or after `prog`'s or `prog*`'s lambda list is a tag at +1 when it starts with a symbol or
    word character (`tag`, `:kw`, `1`; not `#'f`, `'x` or `"s"`), else a statement at +3 (`(prog (a)` then `(foo)` at
    3, `tag` at 1); after `do`'s or `do*`'s end test, a tag at +1 and a statement at +2 (`lisp-indent-do`). `cond`'s
    spec, `(&rest (&whole 2 &rest 1))`, is 0 (its first clause at +2, the rest under the
    line before); `ignore-errors` is 0, the Emacs Lisp indent property cl-indent falls back to; `if`'s spec,
    `(&rest nil)`, puts every argument under the line before (its branches align), as no entry does. A head of no
    entry that starts with `def` is a defun, one that starts with `with-`, `without-` or `do-` has one; a package
    prefix is dropped (`cl:defun`); a `defmethod`'s qualifiers, the atoms after its name, are distinguished arguments
    of their own, so its body goes at +2 (`(defmethod f :before ((x a))` then `x` at 2). Walking out through up to
    three lists, as cl-indent does: a list quoted with `'` or written `#(` holds data (its elements under the
    first), the local functions of `flet`, `labels` and `macrolet` and the clauses of `handler-case` and
    `restart-case` are defun-like (`CL_INNER`).
  - Common Lisp lambda lists (`lisp-indent-lambda-list`), in the argument cl-indent's spec marks `&lambda`
    (`CL_LAMBDA`): the second of `defun`, `defmacro`, `defgeneric`, `defsubst`, `deftype`, `define-setf-method`,
    `define-setf-expander`, `define-modify-macro` and `defsetf`, a `defmethod`'s after its qualifiers, the first of
    `lambda`, `:method`, `prog`, `prog*` and `with-compilation-unit`, and the first of a `handler-case` or
    `restart-case` clause. A line there that starts with a lambda-list keyword (`&optional`, `&rest`, `&key`,
    `&allow-other-keys`, `&aux`, `&whole`, `&body`, `&environment`, case folded) goes under the first parameter; any
    other goes at the last keyword before it + 2 (`(defun g (&key (a 1)` then `(key-b 2))` at 12), or under the
    first parameter when there is none (`(defun f (a b` then `c d)` at 10). The keyword is searched for in the text
    of the list before the line, comments too, as Emacs does. A lambda list deeper than three lists (an `flet`
    local function's) and those of a `def` or `with-` head of no entry are not lambda lists to cl-indent, nor here.
  - Common Lisp `loop`, cl-indent's own case (`common-lisp-loop-part-indentation`, before its specs): each line
    directly in an extended loop (one whose first argument starts with a keyword or a word character, or that has
    none) at +6 (`(loop` then `for x in y` at 6), each in a simple loop (`(loop (foo)` then `(bar))`) at +1.
  - Clojure: `clojure-indent-function` (clojure-mode 5.23.0, its default `always-align` style), with its table in
    the legacy spec form its backtracking engine reads (`CLJ_INDENT`, 64 forms): a vector, a map, a set, a reader
    conditional or a list whose head is no symbol holds data, its elements under the first; a number spec N puts
    N special arguments at +4 and the body at +2; `:defn` the body at +2; a list spec one spec per argument, a nested
    list one for the forms inside it, found by walking out through up to three lists
    (`clojure--find-indent-spec-backtracking`), so `deftype`'s, `defrecord`'s, `reify`'s, `letfn`'s and
    `extend-protocol`'s method bodies go at +2. A namespaced name takes its name's spec (`s/when`), an `if-`,
    `when-`, `let-` or `while-` name the spec of `if`, `when`, `let` or `while`; with no spec a head that starts with
    `def` (not `default`) or `with-`, after any namespace, takes the body at +2, a keyword head is a call.
- **Definitions** (`consult-imenu`, `src/editor-prims.ts`): a Lisp buffer's items are its column-0 forms whose head
  is one of its dialect's defining words, by the name after it, past a `'` (`defalias 'f`), a Clojure `^:private`
  and the `(` of a curried `define` or a `defstruct` with options. Scheme's list is the one before.
- **Choices** (where Edwin differs from Emacs):
  - One `clojure-mode` for `.clj`, `.cljs`, `.cljc` and `.edn`; clojure-mode has `clojurescript-mode`,
    `clojurec-mode` and `edn-mode` for the last three. They indent alike there.
  - `racket-mode` is read and indented as Scheme, as Emacs's `scheme-mode` indents a `.rkt` file (the fixture is
    that): the racket-mode package's own table (`for` and `struct` at +2, `module+` as a defun) is not followed.
  - The new modes have no evaluation keys: `C-M-x` and `C-c C-b` stay `scheme-mode-map`'s, so a `.el` buffer, which
    evaluated its text as Edwin Scheme with them before, no longer does.
  - Edwin's global names complete only in Edwin's own Scheme (`scheme-mode`, `scheme-interaction-mode`, the
    minibuffer); a `.rkt` or `.clj` buffer completes from the buffers' words.
  - `.emacs` is not mapped to `emacs-lisp-mode`, and `.bb` (Babashka) not to `clojure-mode`.
  - Common Lisp `loop`: the rule is for the head `loop` alone, and a quoted list stays data. Emacs's test is a
    prefix match on the text `(loop`, made before its quoted-list test, so there `(loop-finish` then `a` goes at 6
    (Edwin 1, a call) and `'(loop` then `for` at 7 (Edwin 2, data).
  - Common Lisp `defmethod` qualifiers: Edwin counts the method's own. Emacs 31.1 counts those of the top-level
    form around the line (`lisp-indent-defmethod` calls `beginning-of-defun`), so the body of a method with
    qualifiers inside a `progn` or `eval-when` goes under the line before there (`(defmethod f :before ((x a))` at
    column 2, then `x` at 13; Edwin 4). And Emacs signals a scan error ("Containing expression ends prematurely")
    on a qualified method's body line that starts with a list (`(defmethod area :around ((s square))` then
    `(call-next-method))`), so it cannot indent that line at all; Edwin puts it at +2. The fixture's qualified
    methods have atoms for bodies, which Emacs indents.
  - Common Lisp, not modelled: the parts of the specs past their count of distinguished arguments and their first
    argument's offset (the `&whole` and `&rest` offsets inside a clause or a binding list, and `do`'s `(&whole nil
    &rest 1)` for its bindings and end test, which puts each under the line before where Edwin puts them at +4: only
    when they start their own lines, `(do` then `((i 0))` at 1 in Emacs, 4 here), and the Emacs Lisp indent
    properties other than `ignore-errors`'s that
    Emacs applies in a `lisp-mode` buffer through the same fallback (`when-let`, `if-let`, `while`: none of them is
    standard Common Lisp, so they are calls here).
  - Clojure: a line that starts inside a `#_` datum is left where it is, as one inside `#;` is in Scheme, and the
    line after the datum goes under that line's first datum (column 9 where Emacs gives 3). A `#_` datum is no
    argument to the indenter, where clojure-mode counts it (`(when #_(x)` then `y` at 4, Emacs 6). Metadata `^:x` is a
    sexp of its own to the motions, where clojure-mode's indentation sees it with the form after it. Only the
    `always-align` style is modelled, and `clojure-indent-function`'s user table (`put-clojure-indent`) has no
    Scheme form here.
  - The tree-sitter grammar bundle has no grammar for the Lisp modes, which the Lisp lexer reads: `test/grammars.py`
    (by a list of the four), `edwin-syntax`'s mode-table test and the native golden-faces and golden-imenu tests
    (`native/src/natives.rs`, all by `Ed.lispDialect`) leave them out, and `Ed.syntax.grammarOf` gives none.
- **Not in it**: evaluating Emacs Lisp, Common Lisp or Clojure (no SLY, CIDER or ielm); `put-clojure-indent` and
  `lisp-indent-function` properties set from Scheme; `clojurescript-mode`, `clojurec-mode` and `edn-mode` as modes
  of their own; Clojure's `fixed` and `align-arguments` styles; lispy's commands in the new modes
  (lang-lispy-structural, -motions, -operators).
- **Checked by**, on ex44, on the final code (this one commit on `emacs-to-edwin` at 7a5f43f), on 2026-11-18:
  `nix build .#checks.x86_64-linux.edwin-prog` (76 tests, 76 passed: `test/prog.test.mts` 60, 11 new, and
  `test/editorconfig.test.mts` 16):
  - The fixtures (`test/fixtures/indent/lisp-modes.lisp`, 213 lines, `.clj` 134 and `.rkt` 32), each GNU Emacs
    31.1's `indent-region` output in `lisp-mode`, `clojure-mode` 5.23.0 and `scheme-mode` (`indent-tabs-mode` nil),
    and Emacs's fixed point too (indenting each again, whole and from its lines unindented, gives it back byte for
    byte): `gg=G` on each fixture changes no line, and `gg=G` on it with every line's leading blanks taken away
    gives it back, but for the lines written in `LISP_DIFFERS`, each with the column Edwin gives it (the `#_` lines
    in `.clj`, one whole and one unindented; none in `.lisp` or `.rkt`). The `.lisp` fixture has qualified methods
    (one and two qualifiers), lambda lists with and without keywords (`&optional`, `&key`, `&rest`, `&whole`, a
    specialized `defmethod`'s, a `handler-case` clause's), an extended and a simple `loop`, `cond` and
    `ignore-errors` with their first argument on a line of its own, `unwind-protect` (alone and in a `defun`),
    `multiple-value-bind`, `destructuring-bind`, `with-slots`, `defclass` and `define-condition` with their first
    argument on a line of its own, `prog`, `tagbody` and `do` with statements and tags (`tag`, `:kw`, `1`, and
    `#'foo` and `'x` as statements).
  - The audit's cases `pct-clj-string` (`%` from the start of `(a ")" b)` to its last `)`, `iX`) and `=G-rkt`.
  - Each extension's mode, dialect, `lisp-buffer?`, `prog-mode` parent and `gcc` comment, a Markdown buffer and
    the minibuffer; the sample table of `define-language`'s test with the new modes, and `.ss` and `.sld` in
    `scheme-mode`.
  - `if` and an unknown `define-foo` in each dialect, Clojure's maps, keyword heads, `s/when` and `defn` arities,
    Common Lisp's quoted list and `flet`; a qualified `defmethod` with a list for its body and one inside a
    `progn` (body at +2), `(loop-finish` and `'(loop` (no loop); `unwind-protect` (alone and in a `defun`) and
    `multiple-value-bind` with their first argument on its own line, `prog`, `tagbody` and `do` with a tag among
    their statements, `(do` with its bindings on the next line (+4).
  - The `#` dispatch prefix, each column checked against `emacs --batch -Q` (31.1; clojure-mode 5.23.0): `(when
    #(x)` then `y` at 2 in Clojure, Scheme and Common Lisp, `(when #{x}`, `(when #?(:clj x)` and `(when #?@(:clj
    [x])` at 2, `(#(foo %)` then `1` at 1 and `(#(foo %) a` then `b` at 10 in Clojure; `(#(a)` then `1` at 1 in
    Scheme and Emacs Lisp, at 2 in Common Lisp, `(#'(a)` at 3 and `(#(a) b` then `c` at 2 there, `'(#(a)` at 2;
    Emacs Lisp's `#s(` and `#[` at 2; `(when #u8(1)` and Common Lisp's `(when #2A((1))` at 6, as before; `(when
    #_(x)` at 4 (Emacs 6, written down above). `forward-sexp` from after the `(` of `(#(foo %) 1)`, `(#{a b} 1)`,
    `(#?(:clj x) 1)`, `(#?@(:clj [x]) 1)`, Scheme's and Common Lisp's `(#(a b) 1)` and Emacs Lisp's `(#s(a b) 1)`
    and `(#[a b] 1)` stops after the list, and `backward-sexp` from there comes back, both by `Ed.forwardSexp` and
    `Ed.backwardSexp` and by the commands; in `(#u8(1 2) 1)` after `#u8`. On the code before the fix (the
    branch's previous version, probed with `Ed.lex`, `Ed.forwardSexp` and `Ed.lispIndentFor`) `(when #(x)` then `y`
    was 6 in all four dialects and `forward-sexp` in `(#(foo %)` stopped at 2, after the `#`.
  - Clojure's braces: `%` on `{` and `}`, `C-M-f` over a map, `{` pairing, `}` leaving the map, `}` at the end of a
    list refused, `%` on `#{`; `{` in Scheme typed alone and `%` there by text; a `.scm` buffer switched to
    `clojure-mode` lexed again.
  - `?\(` and `?\)` in Emacs Lisp, `\(`, `\)` and `#"("` in Clojure, `#\(` in Scheme and Common Lisp, by `%`; `,`
    as a blank to `forward-sexp`.
  - `consult-imenu` in each dialect: `defalias 'g`, `defstruct (point ...)`, `defn ^:private helper`, Racket's
    `define-syntax`.
  - A dialect that is none of the four (`constructor`, `__proto__`, `toString`) lexes as Scheme.

  A first `nix build` of these four checks together (load average 2.2): `edwin-structural` (219 tests) failed only its
  B11 budget, `%` in 10,000 lines of Python at a median of 2.13 ms beside the other three builds, and passed rebuilt
  alone (219 passed, exit 0; Python's median 1.27 ms, TypeScript's 1.29, Nix's 0.93); the same four built again
  then exit 0: `edwin-prog` (76 above), `edwin-syntax` (34 tests, 34 passed), `edwin-structural` (219) and
  `edwin-typecheck`. Then `nix flake check -L --keep-going --max-jobs 2 path:$PWD`: exit 0, "all checks passed!".
  Of its 46 checks 44 were built by these runs (`edwin-grammars` and `edwin-module` came from the store, the same
  derivations already built and passed), among them `edwin-lsp` (75),
  `edwin-headless` (21), `edwin-pool` (21), `edwin-scheme` (38), `edwin-native` (31), `edit-crash` (7),
  `edit-security` (21), `edit-lockdown` (6), `edwin-bench` (shadow stack 6.5%, limit 10%) and `edwin` (the
  package's cargo tests: unit 41 passed and 3 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 37 and
  1 ignored).

## Incremental reparse (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-syntax-incremental`): edits fed to the tree, so that a
reparse costs what the edit touched, for the tree-sitter packages after it (highlighting, imenu, expand-region,
indentation). Nothing draws from the trees yet: lang-syntax-highlight is the first to ask for one.

- **`syntax::edit` and the native `synEdit(tree, pos, del, ins)`** (native/src/syntax.rs, natives.rs, typed in
  `src/core.d.ts`): the tree's kept text has DEL code units at POS replaced by INS; the tree is told of the edit
  (`Tree::edit` with its start, old end and new end in bytes and in points) and parsed again from itself, so
  tree-sitter reuses what the edit left alone. The tree keeps its number. It throws `synEdit: DEL deleted at POS
  goes past syntax tree N's text of LEN`, `synEdit: the position and the length deleted are string indices`
  (negative, a fraction, not a number), `synEdit: the text inserted is not a string` and `no syntax tree N`.
- **Points** are counted as tree-sitter counts a UTF-16 text: a row per line feed, a column in bytes (two a code
  unit). The start point is counted from the kept text (a scan to the edit), the ends from the start and the
  deleted or inserted text. The property test checks them against every node's own points in a whole parse.
- **Byte versus UTF-16 offsets** (the plan's risk) were settled by lang-syntax-native: offsets are JS string
  indices, bytes are twice them. What was left: a JS index can fall between the halves of a surrogate pair, and
  tree-sitter, decoding a lead half, reads the unit after it without counting it as looked at, so a token ending
  at such an edit was reused though its character changed (found by the property test, a YAML retyping of `𝔸`).
  An edit is widened to whole characters first, by the lead half before it and the trail half after it.
- **A reparse past its bound** (`PARSE_LIMIT`, 1 s) frees the tree and throws `parsing NAME took over 1000 ms;
  syntax tree N is freed`: a tree is never left out of step with its text. (Not exercised by a test: no text
  parses whole within the bound and reparses past it reliably.)
- **`src/syntax.ts`, `Ed.syntax.tree(b, grammar)`** (new, through the seven places of the touch list), the edit
  hook on the frame's side: B's tree with GRAMMAR, brought to B's version when asked. It reads the buffer's edit
  log, as the other caches do: `Ed.spanOf` joins every edit since the tree's version into one span, and only that
  span's text crosses (`host.syntax.edit`), not the buffer's. A whole parse instead when the log no longer reaches
  the tree's version (trimmed past it, or forgotten), when the grammar asked for differs, or when the edit throws.
  The trees of killed buffers are freed before the next whole parse (which is when the native side's limit of
  256 trees counts). `host.syntax` (parse, edit, free over the natives) is the desktop program's only
  (native/js/host-native.ts); in a web frame and in edwind `tree` gives null. Nothing of it is reachable from
  Scheme, and it starts no process and reads no file: a grammar is named, and the native side loads it from the
  program's own bundle.
- **Choices:** the edits are read from the log when a tree is asked for, not pushed on each change (the core's
  one `edited` hook belongs to org.ts and markdown.ts), so a run of keystrokes costs one reparse when the tree is
  next wanted; a run of edits crosses as one span, so a reparse is one `Tree::edit` and one parse; the edit and
  its reparse are one native call (no tree is kept edited but not reparsed); the changed ranges of a reparse are
  not returned (lang-syntax-highlight adds them if it needs them).
- **The keystroke budget, measured.** On 10,000 lines (ten-line functions repeated), the median of 50 keystrokes,
  best of three runs, on ex44 under load: Rust about 1.7 to 1.9 ms, C 0.6 ms, JavaScript 1.0 to 1.4 ms, Nix 0.1 to
  1.7 ms, against a whole parse of 20 to 77 ms; on 2026-11-17 at a load average near 3: Rust 0.52 to 0.56 ms, C
  0.24 to 0.26 ms, JavaScript 0.38 to 0.50 ms, Nix 0.03 to 0.44 ms, Python 1.0 to 1.9 ms, against a whole parse of
  19 to 31 ms. Tree-sitter reuses the top-level items but rebuilds the
  repetition holding them (its nodes are fragile: the repetition's reduction is ambiguous in the parse table), so
  a reparse's cost grows with the number of top-level items as well as with the edit. **Python does not keep the
  2 ms budget under load:** 2.4 to 9 ms against a 25 to 50 ms whole parse (its `def` cannot be reused where the indentation
  scanner's state counts, so a reparse re-reads most statements of the file). lang-syntax-highlight and the
  indent packages cannot put a Python reparse on the 2 ms path: they should draw from the last tree and reparse
  after the key.
- **Not in it:** highlighting, faces, queries from `Ed` (lang-syntax-highlight), the changed ranges, a tree for
  the region of an Org source block (lang-src-block-highlight), tree-sitter in web frames or edwind.
- **Checked by** `nix build .#edwin` on ex44 (the build's check sets `EDWIN_TEST_GRAMMARS` to the bundle: unit
  tests 30 passed and 1 ignored (the keystroke budget), 2 of them new, `tests/gui.rs` 5 passed and 1 ignored, `tests/terminal.rs` 35 passed), check
  `edwin-syntax` (new, 6 tests), `nix flake check` (exit 0; it builds `edwin-typecheck`, `edwin-headless`,
  `edit-lockdown` and `edit-security` among the rest, which pass with edwind's Node host loading src/syntax.ts,
  where it does nothing; run before the budget test was ignored, not run again after). The timings quoted above come from runs of the same cargo tests outside the package
  build (opt-level 3, `--nocapture`), since cargo hides a passing test's output in the build log. The new cargo
  tests:
  `syntax::tests::incremental_trees_equal_whole_parses_after_random_edits`, the plan's property: for Rust,
  Python, Bash, YAML, Nix, JSON, JavaScript and C, eight seeds of 60 random edits each (insertions, deletions and
  replacements of tokens, brackets, quotes, line breaks, `é`, `𝔸` and a lone surrogate half; a line deleted and
  retyped a code unit at a time), every edit through `syntax::edit` and compared node by node (kind, field,
  extent in bytes and points, named, error and missing) with a whole parse of the same text, then every edit
  undone the same way, back to the very tree of the source. The trees are equal whenever the whole parse has no
  error (35,600 comparisons gave the whole parse's tree). Where both hold an error the two may recover differently (tree-sitter's own corpus
  tests allow it); that happened only in Bash, 2 times in 4,300 there (120 in 35,000 with 64 seeds, run once), and
  the test bounds it to a tenth. `a_keystroke_in_10000_lines_reparses_within_its_budget`: the numbers above,
  2 ms and a tenth of a whole parse asserted for Rust, C, JavaScript and Nix at the first, middle and last ten
  lines, half a whole parse for Python; the tests that time a parse run one at a time. It is `#[ignore]`d, as
  `tests/gui.rs`'s latency budget is: a wall-clock bound in the package build would fail it on a loaded or slower
  builder. It runs on request and alone, as the package build with only that test (the command is in its doc
  comment: `cargoTestFlags = [ "--bins" ]`, `checkFlags = [ "--ignored" "--nocapture" "keystroke_in_10000_lines" ]`
  over `.#edwin`); its 2026-11-17 run passed with the numbers above. And
  `natives::tests::the_syntax_natives_from_javascript` gained `synEdit`: the edit at JS indices after `𝔸` moves
  the capture along, and its refusals.

## Highlighting from queries (done)

Asked 2026-11-17 (the Emacs-to-Edwin plan, package `lang-syntax-highlight`): the faces of a programming
language's buffer from its tree-sitter grammar's highlights query, through the H.lexSeg chain, with faces for
types, builtins and properties added.

- **`src/syntax.ts` adds a lexSeg** in front of the ones before it: a buffer whose major mode has a grammar of
  the bundle, in a frame whose host has tree-sitter, gets the classes of its shown lines from the grammar's
  `highlights` query run over its tree (`Ed.syntax.tree`, kept in step by the edit log) between the first and
  the last shown character. Only those lines are queried; a capture that overlaps them counts, so a window whose
  first line is inside a block comment or a string begun above it colours it. The classes are kept on the buffer
  (`b._sxl`) until its version or the shown lines change, as dired's are. Every other buffer, mode and frame goes
  to the lexSeg before it.
- **`host.syntax.query(tree, kind, start, end)`** (`src/core.d.ts`, `native/js/host-native.ts` over the
  `synQuery` native lang-syntax-native made). `Ed.syntax.grammarOf(mode)` names a mode's grammar.
- **The mode table** is in `src/syntax.ts` (`GRAMMARS`, the 22 modes scm/prog.scm declares), equal to the
  bundle's `grammars.json` (a test). A mode is looked up by its own name only: a mode derived from rust-mode is
  not highlighted unless it is added there.
- **Capture names to classes** by the longest dotted prefix named in `CLASS` (`function.method.call` is a
  function): keyword, conditional, repeat, markup.heading and punctuation.special (`${` `}`) `kw`; function and
  method `fn`; function.builtin, function.macro, function.special, variable.builtin and attribute `bi` (new);
  string, character and markup.raw `st`; escapes `co`; comment `cm`, comment.documentation `dc`; constant and
  boolean `co`; number `nu`; type, constructor, module, namespace and tag `ty` (new); property, field, label,
  variable.other.member and string.special.key `pr` (new); markup.heading.marker `pa`. variable, operator and
  embedded give no face but take their node (below); punctuation and delimiter (bracket, delimiter) give no face
  and take their node only when no other capture of it does, so Nix's interpolation `}`, captured
  `@punctuation.bracket` before `@punctuation.special`, is `kw` as its `${` is, while a brace captured only as
  punctuation (C#'s interpolation braces, YAML's `|`) still paints no face over the string around it; a name not
  in the table (spell, markup.bold) and one beginning with `_` (a predicate's) take nothing.
- **One capture a node.** Captures are sorted outer node first (by start, then the longer), so a node inside
  another paints over it (an escape in a string, an interpolation's text back to no face); of one node's
  captures (same extent) one wins, punctuation without a face last. Which one is the queries' own convention,
  settled by test: tree-sitter
  0.26's highlighter (`tree-sitter test` on tree-sitter-javascript and on probes for Go, Nix and Rust) lets the
  later pattern win, and scoring both rules against each grammar's own highlight tests with py-tree-sitter gave
  the later all of C (23), C++ (23), C# (892), Java (17) and Python (34) and 46 of 55 for JavaScript, against
  20, 16, 809, 8, 33 and 23 for the earlier, but Nix's own tests pass with the earlier (59 of 63 against 31): its
  generic `(identifier) @variable` comes last. Go's, JSON's, NASM's and Typst's are written the same way (a
  generic pattern after the specific ones: Go's every name, JSON's every key and NASM's every word would be a
  variable or a string), so those five grammars let the earlier pattern win (`EARLIER_WINS`), the rest the
  later. Two nodes of one extent (a node and its only child) count as one node.
- **TypeScript's and TSX's highlights** are composed JavaScript's first (TSX's then JSX's), their own last
  (`nix/grammars.nix`): in their `tree-sitter.json` order JavaScript's generic `(identifier) @variable` came after
  their own patterns and took JSX's tags.
- **Faces `ty`, `bi` and `pr`** (`src/display.ts` FACES and PALETTE, index.html's palettes and rules,
  test/display.test.mts's table): modus-themes' type (cyan-cooler, `#005f5f` and `#6ae4b9` dark), builtin
  (magenta-warmer, `#8f0075` and `#f78fe7`) and property (cyan, `#005e8b` and `#00d3d0`) colours, plain weight.
- **Bounds:** a buffer over 4 Mi characters is not highlighted (`MAX_CHARS`: a whole parse of it may reach
  tree-sitter's 1 s bound, and a redraw must not wait for it); nor are shown lines over 64 Ki characters
  (`MAX_SHOWN`, the text from the window's first shown character to its last, so in practice a minified file's
  one long line): the query, the sort of its captures and the fill cost a keystroke time in proportion to the
  shown text (review measured a 1 Mi-character line in js-mode at 121 ms a keystroke and redraw with a stand-in
  query against 26 ms without, 4 Mi at 554 against 140). A window whose shown text passes the bound (every
  window that shows such a line, as frames ask for the window's rows only) draws all its lines with the lexers
  before this one, its ordinary lines too, much as Emacs's so-long plains the buffer; a window of the same buffer
  that does not show the long line stays highlighted; a buffer whose tree or query fails (no grammar,
  256 trees, a parse past its bound) is not highlighted with that grammar again (switching its mode to another
  grammar's tries again).
- **The 2 ms budget, measured** (`natives::tests::a_key_in_10000_lines_redraws_its_faces_within_its_budget`):
  a keystroke in the first, middle or last ten lines of 10,000 and a redraw of the 60 lines around it with their
  faces, the median of 50, best of three, on ex44 at a load average of 10 to 21 (other builds), three runs: Rust
  0.77 to 0.91 ms, C 0.45 to 0.50, JavaScript 0.66 to 0.81, Nix 0.30 to 1.13, against a fresh buffer's first draw
  (its whole parse) of 20 to 36 ms. **Python does not keep it:** 1.2 to 1.4 ms in the first ten lines, 2.0 to
  2.5 ms in the middle and the last (its reparse, as lang-syntax-incremental found); the test holds Python to half a fresh
  buffer's first draw. A run at a load near 22 measured everything about twice as slow (Rust 2.5 ms), which is
  why the test is ignored in the package build. Opening a file draws after its whole parse: a 10,000-line file
  adds those 20 to 36 ms to the draw that shows it. The program's first draw (no file, or a Scheme or Org one,
  none of which is highlighted from a tree) was not measured again.
- **Choices where the plan left one open:**
  - the golden face runs are a cargo test in the package build (`nix build .#edwin`), not in check
    `edwin-syntax` as the plan says: only the desktop program has tree-sitter, and a check that built the program
    again for them would be a second V8 crate build on every flake check; `edwin-syntax` has the rules with a
    stand-in query and the frame's side of the budget;
  - the real budget test is `#[ignore]`d, as syntax.rs's and tests/gui.rs's wall-clock tests are;
  - the unit tests that run V8 (`natives::tests`) make every isolate on one thread of the test process, which
    sets V8 up first (`on_v8`), as main.rs sets it up and runs it on one thread: V8's platform takes a memory
    protection key (PKU) on the thread that sets it up, and only that thread and the threads it starts may read
    the memory the key guards, so an isolate made on another test thread died with SIGSEGV (`SEGV_PKUERR`, in
    `WasmCodePointerTable::AllocateUninitializedEntry` as the isolate was made) on processors with PKU, as ex44's
    are; `natives::tests::isolates_from_any_test_thread` asks for isolates from threads of its own, one after
    another and two at once;
  - the reparse stays on the keystroke's path (the tree is brought up to date when a window draws): drawing from
    the last tree and reparsing after the key was not built, Python's 2.0 to 2.5 ms in the middle and the last being the cost;
  - modes are looked up by their own name, not their parents';
  - of one node's captures the later pattern wins, the earlier for Go, Nix, JSON, NASM and Typst (above), and
    TypeScript's and TSX's composition changed in nix/grammars.nix, lang-grammar-bundle's file, to suit it;
  - a failure turns the highlighting off for the buffer without a message (a message from a redraw would draw
    again); a buffer over 4 Mi characters is not highlighted (`MAX_CHARS`).
- **Not in it:** web frames and edwind (no tree-sitter: their lexers as before; a Lisp buffer keeps the Scheme
  lexer, which comes before any lexSeg); the injections queries (a language inside another, e.g. a Just recipe's
  shell); the locals queries (a parameter coloured where it is used); `#set!` priorities; markup.bold and
  markup.italic (no face for them); Org source blocks (lang-src-block-highlight). Where a query's own patterns
  disagree with Emacs (TSX's `function Hi` is a constructor, `ty`, as any capitalised name; Go's `len` is a
  function, not a builtin; TOML's pair capture tints the blanks around `=`), the query is kept.
- **Checked by** check `edwin-syntax` (13 passed, 7 new: capture names to faces, which capture wins and
  nesting (with punctuation last), a segment inside a node begun above it, the cache, the fallbacks and the size
  bounds (the buffer's and the shown lines'), the mode table against the bundle's grammars.json, which the check
  now passes as `EDWIN_GRAMMARS`, and the frame's side of the 2 ms budget with a stand-in query, its median 0.19
  to 0.71 ms over the runs made, the most with a package build running beside it), check `edwin-display` (20
  passed: the faces mirror the stylesheet), check `edwin-grammars` (the reordered TypeScript and TSX queries
  compile; not rebuilt after review, as nothing it builds changed), check `edwin-typecheck`, and
  `nix build .#edwin` on ex44 of the final tree (3a01a14, run by the reviewer): passed whole, unit tests 32
  passed and 2 ignored (the two budget tests), `tests/gui.rs` 5 passed and 1 ignored, `tests/terminal.rs` 36
  passed. The unit test
  `natives::tests::the_core_highlights_each_language_as_its_golden_runs` boots the core as the startup snapshot
  holds it, on the real natives and the bundle, and draws each of `test/syntax-faces.txt`'s 22 fixtures with
  `Ed.renderBuffer`: its runs' classes equal the golden ones, each line drawn alone as in the whole, and after
  typed, deleted and restored lines the classes are a fresh buffer's of the same text. In a local
  `cargo test --release` build of the same sources, the unit binary's V8 tests (`natives::`) ran 5 times one test
  at a time and the whole binary 5 times in parallel without a fault (before the fix, 6 of 6 runs one test at a
  time died with SIGSEGV). The budget test
  `natives::tests::a_key_in_10000_lines_redraws_its_faces_within_its_budget` gave the numbers above, run by
  `cargo test --release -- --ignored` outside the package build (as syntax.rs's numbers were), not as the
  package build. The golden runs are a cargo test, not `edwin-syntax`'s: only the desktop program has
  tree-sitter. `nix flake check` on the final tree, rebased on emacs-to-edwin (2026-11-18): exit 0.

## Imenu from the tree (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-syntax-imenu`): the definitions of a programming
language's buffer, for jumping to, from its tree-sitter tree.

- **`Ed.syntax.imenu(b)`** (`src/syntax.ts`) runs the grammar's `tags` query (tree-sitter's code-navigation
  captures, from the bundle) over the buffer's whole tree, kept in step by the edit log as highlighting's is. Each
  match's `@definition.KIND` is paired with that match's `@name`; an item is the name's text (blanks and newlines
  as one space), KIND (function, method, class, interface, module, macro, type, constant) and the earlier start
  of the two, in the order of the text. `@reference.*` and `@doc` captures are left out; so are the query's
  `#strip!` and `#select-adjacent!` directives (only the doc captures use them).
- **A name two patterns capture is listed once**, as the earlier pattern's: Rust's tags take a method by its
  `declaration_list` pattern and again as a function, and TypeScript's and TSX's tags are their own, then
  JavaScript's (`nix/grammars.nix`).
- **`consult-imenu`** (`M-g i`, `M-s i`, `SPC i`) lists these with their kind when the buffer has them
  (`imenuItems` in `src/editor-prims.ts` asks `Ed.syntax.imenu` first): the same prompt, live preview and jump
  as before. It lists its own patterns as before (Lisp definitions, Org headings, paragraphs) when there is no tree
  (a web frame, edwind), the mode has no grammar, the buffer is over highlighting's 4 Mi-character bound
  (`MAX_CHARS`), the grammar has no tags query, or the query fails (its 1 s bound). A grammar with a tags query
  and a buffer with no definitions gives no items ("No definitions found"), not the paragraph patterns. A failed
  tags query leaves the buffer's highlighting on. Markdown's `consult-imenu` (its headings) is unchanged.
- **Match ids from the native side.** The pairing needs to know which captures belong to one match: Nix's tags
  capture the binding's attrpath as `@name` beside, not inside, the function captured as the definition, and
  nested definitions of one pattern (a Python function in a function) make pairing by pattern and position
  ambiguous. So `synQuery` (`native/src/natives.rs`) takes a fifth argument, MATCHES: when true, the result
  also has `matches`, one number per capture (tree-sitter's match id, `Capture::id` in `native/src/syntax.rs`),
  the same for one match's captures. Highlighting does not ask, so its result and cost are unchanged.
  `host.syntax.query` (`native/js/host-native.ts`) and the types (`src/core.d.ts`) pass it through. This is why
  the package touches natives.rs, syntax.rs and host-native.ts, which the plan's Where did not list.
- **Languages:** the eleven grammars of the bundle with a tags query: Rust, Nix, Go, C, C++, Java, C#,
  Python, JavaScript, TypeScript and TSX. JSON, YAML, TOML, Bash, HCL, GDScript, Just, Meson, NASM, nginx and
  Typst have none, so their buffers keep the paragraph patterns. No tags queries were written for them.
- **Differences from Emacs** (its ts-modes' `treesit-simple-imenu`):
  - a flat list with kinds as annotations: no Class.method nesting and no submenus by category. A name defined
    twice is told apart by consult-imenu's `<N>` suffix, as before;
  - what is listed is what the upstream tags queries name. Nix lists only bindings of functions, so a module
    file shows little. C and C++ list a prototype as well as the definition. Java and TypeScript list interface
    method signatures, but Rust does not list a trait's. TypeScript lists neither type aliases nor namespaces,
    and Python's methods are functions;
  - the jump goes to the definition's start, or to the name's when the name comes first (Nix).
- **Choices where the plan left one open:**
  - the golden lists with the real grammars are a cargo test in the package build, as the golden faces are
    (only the desktop program has tree-sitter); check `edwin-syntax` has the rules with a stand-in tags query;
  - pairing by tree-sitter's match id, not by containment;
  - the whole buffer is queried each time consult-imenu runs, with no cache: it runs on a command, not a redraw.
- **Not in it:** imenu in web frames and edwind (no tree-sitter there); `which-func` and breadcrumbs; LSP
  document symbols (lsp-symbols); tags queries written for the grammars without one.
- **Checked by** check `edwin-syntax` (16 passed, 3 new): the stand-in's tags query paired by match (with its
  captures reversed too), a name two patterns take listed once, references and doc captures left out, a name over
  lines listed on one, an edit followed, a buffer with no definitions giving none; null with no host.syntax, a
  mode with no grammar, a grammar with no tags query or a failing one (highlighting still on after either), a
  buffer past 4 Mi characters and a host that gives no matches; and, booted, `M-g i` in a python-mode buffer
  jumping to the definition chosen, and in a scheme-mode buffer (no grammar) to a `define` by editor-prims'
  patterns. `nix build .#edwin` of the final tree: passed, unit tests 33 passed and 2 ignored, `tests/gui.rs` 5
  passed and 1 ignored, `tests/terminal.rs` 37 passed; the unit tests include
  `natives::tests::the_core_lists_each_languages_definitions_as_its_golden_imenu`. That test boots the core
  as the startup snapshot holds it, on the real natives and the bundle, and lists each of
  `test/syntax-imenu.txt`'s 11 fixtures (one per mode whose grammar has a tags query, every such mode and no
  other) as its golden KIND, NAME and line. `natives::tests::the_syntax_natives_from_javascript` checks
  synQuery's matches: one per capture, shared by a match's @name and @definition, and absent unless asked for.
  `nix flake check --keep-going` of the final tree (2026-11-18, load average up to 70 from other builds): every
  check passed except the timing tests of `edwin-prog` (the bracket guard's 2 ms budget, the glob property's
  time) and `edwin-bench`; each passed when rebuilt alone at a load near 4. Check `edwin-typecheck` passed.

## Expand region by the tree (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-syntax-expreg`): the selection grows and shrinks along
the nodes of a programming buffer's tree-sitter tree.

- **`expreg-expand`** (`SPC v`, `scm/evil.scm`) in a buffer with a tree steps through the named nodes holding
  the selection, innermost first, out to the root, then the whole buffer: from `1` in `{ a = [ 1 2 ]; }` it
  selects `1`, then `[ 1 2 ]`, then `a = [ 1 2 ];`, then the attribute set. In Normal state the nodes are those
  holding the character at point; in Visual state, those holding the selection. The small-word step comes
  first only where the innermost node holds it (see the choices). In such a buffer the nodes take the place of the WORD, line and paragraph steps (see the choices). `expreg-contract`
  (`SPC V`) is unchanged: it gives back the selections before each expansion in turn, then leaves Visual state.
  The keys were already bound (`scm/init.scm`); none is added.
- **Where there is no tree** the steps are the ones expreg had: a web frame and edwind (no tree-sitter), a mode with
  no grammar in the bundle, a buffer past highlighting's 4 Mi-character bound (`MAX_CHARS`), a failed parse. The
  Lisp buffers keep their symbol, string and list steps (se-pair-objects); the bundle has no Lisp grammar.
- **`Ed.syntax.nodes(b, from, to)`** (`src/syntax.ts`) gives the extents of the nodes holding FROM..TO as
  `[start, end]` pairs, or null when there is no tree, from the same tree highlighting and imenu use, kept in step
  by the edit log. A failure gives null and leaves the buffer's highlighting alone. The Scheme primitive
  `syntax-node-bounds BEG END` (`src/evil-core.ts`) gives them to `expreg--candidates` as 1-based `(BEG END)` lists,
  or `#f`. It only reads the tree; nothing new reaches a process, a file or the network.
- **A native, `synNodes(tree, start, end)`** (`native/src/natives.rs`, over `syntax::nodes` and `syntax::holders`
  in `native/src/syntax.rs`): the bundle's queries cannot ask for every node around a point, so the tree is walked
  on the native side. It goes from the root down one child at a time, because tree-sitter finds a node's parent by
  starting again from the root. Anonymous nodes (brackets, keywords, operators) are passed through but not listed,
  and an extent is listed once (Python's `expression_statement` and the assignment inside it are one step). An empty
  range is held by the node it is inside, not by one that ends there. `host.syntax.nodes` (`native/js/host-native.ts`)
  and the types (`src/core.d.ts`) pass it through. This is why the package touches natives.rs, syntax.rs,
  host-native.ts and evil-core.ts, which the plan's Where did not list. `synQuery`'s argument check now names the
  native it is in, for synNodes's sake.
- **Choices where the plan left one open:**
  - With a tree, the line and paragraph steps are left out. A line cuts across nodes (`  a)` inside
    `foo(\n  a)`), and a step must hold the one before it, so a line step would hide the nodes larger than it that
    it is not inside: from `a`, `SPC v SPC v` selects `(\n  a)`, where before it took the line. Emacs's expreg mixes
    paragraphs and sentences in; Edwin's steps here are the word, the nodes and the buffer.
  - The WORD step is left out too where there are nodes: the leaf node (an identifier, a number, a string's text)
    is that step, and a WORD such as `a)` is not a node.
  - The small word is kept only where the innermost node holds it. A run of punctuation is one word, so from a
    closing bracket the word is `];` or `]);`, which cuts across nodes; taken first, it would hide every node not
    holding it: from `]` in `{ a = [ 1 2 ]; }` the list would be skipped for the binding. From a bracket the first
    step is the bracket's node.
  - Only named nodes. Emacs's expreg also gives a list's inside without its brackets; here a string's text is a
    step only where the grammar names it (Python's `string_content`), and a list's or an
    argument list's inside is not one.
- **Not in it:** expreg in Lisp buffers by tree (no grammar; their steps are se-pair-objects'), in web frames and
  edwind; subword and sentence steps; a node step through `i(`-style text objects (se-match-nonlisp's). The
  headless suites (`edwin-structural`) have no tree-sitter, so a case there such as `expreg-nix-list` sees the
  old steps (the line); the tree's steps are checked by `edwin-syntax`'s stand-in and the cargo test. No
  `desktop-only` stub in `scm/init.scm` covered expreg, so none is removed.
- **Checked by** check `edwin-syntax` (18 passed, 2 new): `Ed.syntax.nodes` with the stand-in's nodes (innermost
  first, a range over two nodes, a range past the text clamped, an edit crossing as an edit with one parse, null
  with no host.syntax, with no grammar, past 4 Mi characters with no parse, and from a host that throws, the
  buffer still highlighted); and, booted, `SPC v`, `SPC V` and `d` driven by keys: the audit's `expreg-nix-list`
  (`f1 SPC v SPC v d` on `{ a = [ 1 2 ]; }` gives `{ a = ; }`, where the audit's run had taken the line), a third
  step and a contract, growth from a Visual selection (`f[ v f2` and `f[ v f]`), growth from a closing bracket
  (`f] SPC v d` gives `{ a = ; }`, the list, not the word `];`; a second step the binding), a call over two lines grown to
  its arguments and then the call (no line step), and the steps expreg had with no tree (a host that throws, no
  host.syntax). Check `edwin-structural` (188 passed): the Lisp expreg cases unchanged. `nix build .#edwin`:
  unit tests 35 passed and 2 ignored, `tests/gui.rs` 5 passed and 1 ignored, `tests/terminal.rs` 37 passed. The
  unit tests include `syntax::tests::the_nodes_holding_a_range_innermost_first` (Nix's nodes from `1`, a range
  over two nodes, an empty range, past the end, the empty text, a freed tree), the synNodes lines of
  `natives::tests::the_syntax_natives_from_javascript` (indices of the JS string past a surrogate pair, an empty
  range, a negative start, a freed tree), and `natives::tests::expreg_grows_by_the_trees_nodes`, which boots the
  core and steps `(expreg-expand)` out from a point in Nix, Python (into a string: its text, then the string) and
  Rust with the real grammars, and from a closing bracket in Nix (`]`: the list) and Rust (`]` in `g(a[i]);`:
  the index expression, the arguments, the call, the statement), each step's selection compared, then `(expreg-contract)` back to the first and out
  of Visual state. Checks `edwin-typecheck`, `edwin-headless` (21) and `edwin-scheme` (38) passed. Rebased on `lsp-frame-docs`,
  `nix flake check` passed except the timing tests of `edwin-prog` (the bracket guard's 2 ms budget), `edwin-bench`
  and `edit-crash`; each passed when rebuilt alone at a load of 3 to 7.

## Indentation by the tree (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-syntax-indent-engine`): an indent engine driven by
indent queries and the editorconfig width, with rules for Rust, TypeScript and TSX, Go, C and JSON.

- **TAB, `=`, `RET`, `o` and `O`** indent by the buffer's tree in Rust, Go, C, JSON, JavaScript, TypeScript and
  TSX, where before only the Lisp buffers had an indenter. `indent-for-tab-command` (`src/editor-prims.ts`)
  indents the line as it does in Lisp, then completes, and inserts no tab stop when the rules gave the line its
  blanks. `indent-region` and `=` (`evil-indent`, `scm/evil.scm`) re-indent the lines and leave the blank ones
  as they are. `RET` in Insert state (`evil-newline-and-indent`) re-indents the line, takes away the blanks
  before point, and indents the new line. Between a bracket and the pair electric-pair-mode put after it (`{|}`,
  `(|)`, `[|]`), it opens a line between them, at a level more, with the closer at the opener's level. `o` and
  `O` indent the new line the same way and leave the line they open it beside as it is, blanks and all, outside
  Lisp buffers (there `o` re-indents it, as before); so does `newline` (Emacs state, `scm/emacs.scm`). A line inside a string or a
  block comment begun above keeps its blanks. A new line opened inside one takes the line above's blanks, as
  before.
- **Where there are no rules** each command does what it did before: a web frame and edwind (no tree-sitter), a
  mode with no grammar or no indents query, a minibuffer, a buffer past highlighting's 4 Mi-character bound, a
  failed parse or query. `RET` and `O` take the line above's blanks, `=` says "No indentation rules for MODE"
  and TAB goes to the next tab stop. A failure leaves the buffer's highlighting alone.
- **The rules** are queries of Edwin's own, `nix/indents/*.scm`, added to the grammar bundle as each grammar's
  `indents` kind (`nix/grammars.nix`). JavaScript is `javascript.scm` then `jsx.scm`, TypeScript is
  `javascript.scm` then `typescript.scm`, and TSX is all three. Their captures:
  - `@indent`: the lines inside the node, after its first, are one level deeper than its base;
  - `@outdent`: a closing token beginning a line that ends where its node ends (or ends with only a comment after
    it on its line, JavaScript's `} // c`) puts the line at the base;
  - `@align`: C's argument, parameter and initializer lists and parentheses, the lines under the first element
    when it is on the bracket's line; C's `for`, the header's lines after its `(`. `@align.start`: the lines
    under the node's first character, C's operands;
  - `@keep`: strings and comments, and C's `#if` conditions continued with `\`;
  - `@flat`: the node's lines at its base, not a level in (prettier's operands in an `if`'s condition, a
    declarator's value, an arrow's body), unless also `@unflat` (those of a ternary in a `return` or a call);
  - `@chain` and `@chain.root`: rustfmt's method chains, at the chain's base while the root spans lines;
  - `@dedent`: a token or node beginning the line puts it at its holder's base (an `else`, a Go label, a
    `let ... else`'s `else`, a comment between an if's body and its `else`); `@flush`: at the margin (C's
    preprocessor directives, inside a function too);
  - `@brace`: a block's `{` beginning a line is at its item's base (rustfmt's `{` under a multi-line `where` or
    signature);
  - `@either`: a line kept when it is a level deeper than the rules give (gofmt keeps a comment after a case's
    statements at their level or at the next case's);
  - `@continue`: Rust macro bodies' `.` lines (`assert!(x\n    .a()\n    .b())`);
  - `@stem`: C's `for`, so a body begun on the header's last line takes the `for`'s base;
  - `@hang`, `@hang.self` and `@unhang`: prettier's indents begun inside a line (a ternary's branch after `? `, a
    declarator of several, a union member after `| `, a parenthesized operator) add a level for what begins on
    that line, one level however many begin there;
  - `@none`: C's switch body is no level, so its case labels are at the switch's level;
  - `@open`: a node that holds on to the next non-blank character after it. These are a case label (so `RET`
    after `case 1:` goes a level in) and a node whose closing bracket tree-sitter made up (MISSING);
  - `@error`, `@error.open` and `@error.close`: inside an ERROR, the brackets are paired in order, and each one
    left open indents the lines after it.
- **`Ed.syntax.indents(b, from, to)` and `Ed.syntax.indent(b, from, to, blanks)`** (`src/syntax.ts`) take the
  innermost node holding each line's first non-blank character. A line's base is the blanks of the line its
  node starts on, as given in the same pass. That line may itself begin inside a node that closed before this
  one began, such as C's `    b) {` after `int f(int a,`, or Rust's `} else {`; then the base is that node's.
  A level is a tab under `indent-tabs-mode`, else `evil-shift-width` spaces: the language's `:indent`, or the
  `.editorconfig`'s `indent_size` and `indent_style`, which are applied after the mode. Only lines whose blanks
  differ are edited, so re-indenting formatted text makes no edit and leaves the buffer unmodified. The Scheme
  primitives are `syntax-indent-line` and `syntax-indent-region BEG END` (`src/evil-core.ts`). They change only
  leading blanks; nothing new reaches a process, a file or the network. One query covers the lines and the
  non-blank line before them; what a base needs on one of those lines (its `@hang` nodes, a chain's roots, its
  holder) comes from that query. One more query covers each line above them that a base is looked up on, and
  one each ERROR, once a re-indent (`errorOpens`, keyed by the ERROR's extent, the nested ERRORs it finds kept
  too). The review's first run queried the ERROR again from each line a base was looked up on, and a one-line
  query inside an ERROR walks the whole ERROR, so `gg=G` in a file with one unclosed bracket cost about the
  square of its length (the reviewer measured 196 s for 10,026 lines, 130 ms with the bracket closed). A cargo
  test bounds the cost on 10,000 lines of the Rust fixture, its tree already parsed: re-indenting them all takes
  under a second; with an unclosed `fn g() {` and `let x = (` at the top, so that the tree's errors reach to the
  end, indenting one line in the middle takes under 200 ms and re-indenting them all under a second. Measured in
  release on the build host at a load average of about 11: 56 ms, 33 ms and 130 ms (with the ERROR queried once
  but still a query a line, 125 ms, 33 ms and about 1,500 ms; the first engine in a debug build, 2,123 ms,
  1,677 ms and 534,185 ms). The test asserts the bounds and names the times only when it fails. It calls
  `Ed.syntax.indent` and does not drive `gg=G`.
- **Choices where the plan left one open:**
  - The queries are Edwin's own. nixpkgs' grammars ship no indents queries. nvim-treesitter's and Helix's are
    written for their own engines' capture semantics. Neither reproduces rustfmt's, gofmt's, clang-format's and
    prettier's layouts on this engine.
  - Indentation is relative, as in Emacs's tree-sitter modes (`parent-bol` plus an offset): a line follows the
    blanks its node's line has, not a count of the nodes around it. A file indented another way keeps that way
    where its lines are consistent with it.
  - `go-mode` now indents with tabs, as gofmt does (`indent-tabs-mode` `#t` in its mode body, `scm/prog.scm`).
    It had taken spaces and left the tabs to gofmt. An `.editorconfig` still overrides it. `>` and `<`
    (`evil--shift`) still shift by spaces whatever `indent-tabs-mode` is, so in Go they now put spaces before the
    tabs; TAB, `=` or gofmt put the line back. They are unchanged here.
  - C's layout is clang-format's LLVM style at the mode's width of 4: case labels at the switch's level, and
    continued arguments and parameters under the first.
  - `RET` re-indents the line it leaves, and takes away blanks before point, as Emacs's electric-indent-mode does.
    `o` and `O` do not: Vim's `o` leaves the line alone, and Emacs's `open-line` does too. A `}` typed at the
    start of a line is not re-indented as it is typed (see below).
  - A base goes up through every line that begins inside a node closed before the node began, not one line: C's
    `if (a &&\n    (b ||\n     c)) {` puts the block's base on the `if`'s line (before, `gg=G` changed 1,266
    lines of tree-sitter's `query.c` from the third line of one such condition on).
  - Hangs count once per line, so `((a &&` begins one level, as prettier prints it.
  - The tests with the real grammars are cargo tests in `native/src/natives.rs`, as imenu's and expreg's are, since
    `edwin-syntax` has a stand-in for tree-sitter. The plan's Proved by names `edwin-syntax`. It checks the engine
    and the keys with the stand-in's grammar of brackets. The formatted fixtures and the column after `{`, `(` and
    a closing brace in each language are checked by `nix build .#edwin`.
  - The package touches `src/editor-prims.ts`, `src/evil-core.ts`, `src/core.d.ts`, `scm/evil.scm`,
    `scm/emacs.scm`, `nix/grammars.nix` and `native/src/natives.rs`, which the plan's Where did not list. No new
    `src/*.ts` or `.scm` file is added, so the touch lists are unchanged.
- **Not in it:** indenting a line when `}`, `)` or `]` is typed at its start (Emacs's electric-indent chars). The
  line goes to its column on the next TAB, `=` or `RET`. Rules for the other languages of the bundle (Python,
  since in "Python indentation"; Nix, YAML, TOML, Java, C#, C++ and the rest): their buffers keep the old
  behaviour. Emacs's c-mode styles and offsets per syntactic symbol. Indentation inside a multi-line string or
  block comment, which is kept. In web frames and edwind, which have no tree, nothing changes.
- **Risks:** C. clang-format's alignments the rules do not follow: a ternary's `?` and `:` lines under the
  condition, a continued operand nested a level inside another operator (+4 from it), a member (`->symbol`,
  `.actions[...]`) taken on the line after a call, an aligned trailing comment's continuation line, and a braced
  initializer whose first element is on the brace's line. `gg=G` on clang-format's output of 14 tree-sitter
  `lib/src` files (14,176 lines) changes 154 lines (`query.c` 38 of 4,806, `lexer.c` 25 of 469, `wasm_store.c`
  26, `parser.c` 22, `stack.c` 12, `subtree.c` 8, `tree_cursor.c` 7, `get_changed_ranges.c` 6, `node.c` 6,
  `language.c` 4, the other four none); on the reviewer's copies, `query.c` 35 and `lexer.c` 25 (1,257 and 60 at
  the first fix). The C fixture keeps clear of these.
  JavaScript and TypeScript: prettier's layout is matched by enumerated cases (`printBinaryish`'s contexts, the
  same-precedence operators `&& || ?? + - * / | & ^`, arrow chains two deep in a declarator or an assignment);
  output outside them can still move. `gg=G` on prettier's output of 37 of Edwin's `src/*.ts` files (63,452
  lines) changes none. Rust: rustfmt's output of 22 files (13,953 lines: Edwin's `native/src` and crate files)
  changes none. Go: gofmt's output of 8 standard-library files (12,051 lines) changes none; with its blanks taken
  away, a comment gofmt left a level deeper after a case's statements (`@either`) comes back a level up (20 such
  lines, all comments).
  The indent query keeps at most `MATCH_LIMIT` (1,024) matches in progress; past it tree-sitter drops the
  oldest with no error, and a line can come out wrong. At 256 prettier's `src/ai.ts` (2,535 lines) lost matches
  and changed lines; 512 and 1,024 were clean on every corpus file. Nothing bounds a larger or deeper file.
  A tree with errors while typing. A bracket made up by tree-sitter (MISSING) and the brackets inside
  an ERROR are covered, and most cases of the cargo test type into an incomplete text. One case is known wrong:
  with electric-pair-mode off, `RET` after `switch x {` in Go and `switch (x) {` in C gives the new line one level
  too many (the ERROR's open `{` counts, and the switch body's @none is not yet in the tree). The first `case`
  typed and a TAB or `=` put it right. With electric-pair-mode on, the default, the `}` is there and the line is
  right. The cost of one line inside an ERROR grows with the ERROR: its brackets come from one query over all
  of it, and the query over the line itself walks the ERROR's children. In 10,000 lines with an unclosed `{` at
  the top, one line in the middle took 33 ms against 56 ms for re-indenting all 10,000 lines of the closed file
  (release, load average about 11); the cargo test bounds it at 200 ms. The ERROR is queried once a re-indent
  however many lines are asked for, so re-indenting them all took 130 ms.
- **Checked by** check `edwin-syntax` (24 passed, 6 new). With the stand-in's indents query, a grammar of
  brackets:
  - each line by its innermost holder and that holder's base, after an aligned `(a,\n     b) {`;
  - a `@none` list's lines at the block's level, and a closing `}` at its block's base;
  - re-indenting the indented text gives back what it had, with `b.ver` unchanged and the buffer unmodified;
  - the text with its blanks taken away comes back, and point in a line's blanks goes to its first non-blank;
  - the level at 4 and at 2 spaces and as a tab, with the aligned line a tab then spaces, and a string's line
    kept;
  - an open `{` (an ERROR) holding the lines after it;
  - a block's base two closed conditions up (`if (a &&\n    (b ||\n     c)) {`), and the same text from bare;
  - the queries a re-indent makes, by their ranges: a text with an unclosed `{` at the top and twelve blocks
    (each a line a base is looked up on) re-indented whole queries the region once and the ERROR once; one line
    inside it, the line with the non-blank line before it, and the ERROR; a line whose base is on a line above
    those, that line once;
  - null with no host.syntax, with no grammar, with no indents query and from a query that throws, the buffer
    still highlighted;
  - booted, by keys in rust-mode:
    - `a{RET if x {RET g();` gives `fn f() {\n    if x {\n        g();\n    }\n}`, and the blanks before point
      are taken away on `RET`;
    - `RET x` between `(` and `)` gives `    g(\n        x\n    )`;
    - `RET h();` after a closing `}` lands at the level of the block around it;
    - `RET` inside a string takes the line above's blanks;
    - `{RET g(); RET }` with electric-pair-mode off;
    - `o` and `O`, and `o` on an over-indented line with blanks after its last token leaving that line as it
      is, `gg=G` on the bare text, and TAB on one line;
    - a text-mode buffer's `RET` takes the line above's blanks.

  `nix build .#edwin`: unit tests 37 passed (2 new) and 2 ignored, `tests/gui.rs` 5 passed and 1 ignored,
  `tests/terminal.rs` 37 passed. `natives::tests::the_syntax_natives_from_javascript` now lists the `indents`
  kind. `natives::tests::the_core_indents_each_language_as_its_formatter` boots the core and checks, for each
  fixture of `test/fixtures/syntax-indent`:
  - the fixture is as rustfmt 1.9.0 (the dev shell's; 1.10.0 agrees), gofmt (Go 1.26.10), clang-format 21.1.8
    (LLVM, IndentWidth 4) and prettier 3.9.10 formatted it; the Rust and TSX fixtures each have a line with non-ASCII text;
  - re-indenting it makes no edit;
  - with its blanks taken away (but in the lines the rules keep), it comes back re-indented as a region and line
    by line.
  The Rust, Go, C and TypeScript fixtures end with code written for the review's findings and put through the
  formatter (each formatter is a no-op on the whole fixture): method chains in a `let`, in a condition, on an
  operator's either side and in a tail with `.await?` (rustfmt), a `let ... else` and an attribute on a match
  arm; a label and a comment between cases (gofmt); the nested conditions, a long `for` header, a comment before
  `else` and `#ifdef` in a function (clang-format); braceless `if`/`else`/`while` bodies, a ternary and a member
  chain in a declarator and in a `return`, and a broken `if` condition (prettier). That code was written for
  the lines the review found the first engine (91379e7) moving. A gofmt'd switch with a comment a level deeper
  after a case's statements re-indents to itself.

  Then 36 cases of `(evil-newline-and-indent)` after `{`, `(`, `[`, a closing brace, a case label, a JSX
  element, a `let ... else {`, a chain's `{` (Rust and TypeScript), the nested C conditions' `{` and a braceless
  `if (a)`, with the pair after point and without, give the new line, and the closer's line, the formatter's
  blanks. `natives::tests::the_core_reindents_ten_thousand_lines_in_a_second` re-indents 10,000 lines of Rust
  with no change, under 1,000 ms; then with an unclosed `fn g() {` and `let x = (` at the top, one line in the
  middle under 200 ms and all of them under 1,000 ms (the whole-file bound is new: the first engine took
  534,185 ms there in a debug build). Checks `edwin-grammars` (1,152 query patterns; indents for 7 grammars),
  `edwin-typecheck`, `edwin-structural`, `edwin-headless` and `edwin-scheme` passed. `nix flake check` passed
  except `edwin-prog`: its Lisp bracket guard's 2 ms keystroke budget ("inside one large indented form") failed at
  a load average of about 15. It passed when built alone at a load of 1 (65 passed, that case's median 0.67 ms).
  After the second review (the ERROR queried once a re-indent), on the final tree: `edwin-syntax` (24),
  `edwin-grammars`, `edwin-typecheck`, `edwin-structural` (188), `edwin-headless` (21), `edwin-scheme` (38),
  `edwin-prog` (65: its 2 ms keystroke budget failed once at a load average of about 14 and passed built alone at
  7) and `nix build .#edwin` (unit 37 and 2 ignored, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 37)
  passed. Not rerun: `nix flake check`.

## Python indentation (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-syntax-indent-python`): indent rules for Python (block
openers, dedent keywords, continuation lines, hanging brackets), with TAB cycling through the valid levels.

- **TAB, `=`, `RET`, `o`, `O` and `newline` in python-mode** indent by the tree as in the brace languages
  ("Indentation by the tree"), where before they took the line above's blanks. The rules are
  `nix/indents/python.scm` (the bundle's `indents` kind for `python`) and Python's offside rule in
  `src/syntax.ts`.
- **Inside brackets and strings** the query decides, as for the other languages. A bracket's lines go under its
  first element when that is on the bracket's line (`@align`, PEP 8's visual indent). Otherwise they go a level in
  from the bracket's line (black's hanging indent). The brackets of a subscript, of `from x import (...)`, of a
  parenthesized `with` and of a class pattern are no node of their own, so their node is an `@indent`, the import
  and the `with` clause only when they have the brackets (`(import_from_statement "(")`): without them their
  lines are a statement's, so a backslash's line in a bare `from x import a, \` or `with a, \` is the offside
  rule's, kept or a level in like any other backslash's line. The closing
  bracket beginning a line is at that line's level. A string's later lines keep their blanks (a docstring's body).
  An ERROR's open bracket (typing `x = foo(a,`) puts the lines after it a level in. `alignAt` no longer takes a `#`
  after the bracket as the element to align under (`raise E(  # c`, which black follows with a level in). Only C's
  query used `@align` before, and C has no `#` there.
- **A statement's line** is one no bracket or string holds, and the query marks the grammar with `@offside` (on
  `module`). Its blanks are what tree-sitter parses the blocks from, so the tree cannot say where it goes, and while
  typing the tree is often an ERROR. The rule reads the text instead, as Emacs's python-mode does: the code line
  before it (blank and comment lines skipped), and the first line of that one's statement (up through brackets,
  strings and backslashes). It gives the levels Python takes for the line, and the likeliest of them:
  - after a line ending with `:` (outside strings and comments), any level deeper than the statement's, the
    likeliest one level (`evil-shift-width`, or a tab) in from it. A line at another depth keeps it only while
    the statement keeps its own blanks: when this re-indent moved the statement, its block's first line goes to
    the likeliest;
  - for a line beginning with `else`, `elif`, `except` or `finally`, or with `case` and ending with `:`, the
    levels of the statements above it that it can go with, each less deep than every statement after it (`else`
    with `if`, `elif`, `for`, `while`, `try` and `except`; `elif` with `if` and `elif`; `except` with `try` and
    `except`; `finally` with `try`, `except` and `else`; `case` with `case`). The nearest is the likeliest. With
    none, the rule below;
  - else the statement's level or that of a block it is in: the blanks of the statement lines above it, each
    less deep than every one after it, to the margin. These are the text's own blanks, whatever their width and
    whether spaces or tabs (Emacs's python-mode counts them the same way). The likeliest is the statement's own,
    or one block out after a statement beginning with `return`, `pass`, `raise`, `break` or `continue`;
  - a line after a backslash goes a level in from its statement's first line, or to the line above's blanks when
    that one continues too. It keeps its own blanks when they are deeper than its statement's.
- **Which level.** A statement's line that is not blank keeps its blanks when they are one of those levels, and
  otherwise takes the likeliest. This holds for `=`, TAB and the line `RET` leaves, so a re-indent never moves a
  statement into or out of a block, also in a file indented by 2 spaces or by tabs while `evil-shift-width` is
  4 (the levels are read from the text, not counted in `evil-shift-width`). A blank line takes the likeliest, and so does the line `RET` or `newline` opens,
  blank or not (`(syntax-indent-line #t)`, `Ed.syntax.indent`'s HOW `'new'`). So `RET` after `def f():` is a
  level in, after `x = 1` at its level, and after `return 1` a level out. `RET` on a typed `else:` puts it back at
  its `if`'s level and the new line a level in from there.
- **TAB after TAB.** `indent-for-tab-command` goes a level down from the line's blanks (HOW `'cycle'`), and from
  the margin back to the highest level. The levels are the text's own, as above, and after a `:` also the one
  a level in. That is when the last command was TAB and it indented this line by the
  tree, opened no completion, and the buffer has not changed since (`b._tab`, its version and line). A line inside
  a bracket or a string, and a backslash's line, has one level, and TAB again leaves it there.
- **The interface:** `Ed.syntax.indents(b, from, to, how)` and `Ed.syntax.indent(b, from, to, blanks, how)` take
  an optional HOW (`IndentHow`, `'new'` or `'cycle'`, `src/core.d.ts`), used only by an `@offside` grammar's
  statement lines. `syntax-indent-line` takes an optional NEW. Still only leading blanks change; nothing new reaches
  a process, a file or the network.
- **Choices where the plan left one open:**
  - Statement lines from the text, not the tree, as the plan's Risks asks ("rules must work from the previous
    line too"). The query keeps what the tree knows whatever the blanks: brackets, strings and ERRORs.
  - A line keeps a valid level. Emacs's TAB goes to the highest level first. Emacs's `indent-region` re-indents a
    statement's line to the highest level unless the line begins a block or follows a blank or comment line, so it
    moves a `z()` after a nested block into that block. Edwin's `=` changes no block.
  - The dedent of `else:` and the rest comes on `RET`, which re-indents the line it leaves (as in the brace
    languages). Emacs's python-mode dedents as `:` is typed (its electric-indent-chars) and inhibits the
    re-indent of the line left. Here, a typed `else:` left without `RET` stays until TAB, `=` or `RET`.
  - Hanging brackets as black lays them out: a level in from the bracket's line, a `def`'s parameters too
    (not PEP 8's two levels). `case` pairs with `case`, which Emacs 30's python-mode does not do.
  - TAB after TAB does not cycle inside brackets, which Emacs's does.
  - The engine's fixture test takes away all of a fixture's blanks and expects them back. In Python the blanks
    are the blocks, so the Python test takes away only those of the lines beginning inside a bracket (implicit
    line joining: the tree is the same).
  - The package touches `src/editor-prims.ts` (TAB after TAB), `src/evil-core.ts` (`syntax-indent-line`'s
    argument), `src/core.d.ts`, `scm/evil.scm` and `scm/emacs.scm` (the line `RET` and `newline` open),
    `nix/grammars.nix` and `native/src/natives.rs`, beside the plan's query file and `src/syntax.ts`. No new
    `src/*.ts` or `.scm` file, so the touch lists are unchanged.
- **Not in it:** re-indenting as `:` or a closing bracket is typed. Emacs's alignment of a backslash's line with
  an assignment's value or a dotted chain. Cycling inside brackets. PEP 8's visual indent for `from x import (a,`
  (it is an `@indent`: a level in). In web frames and edwind, which have no tree, nothing changes.
- **Risks:** the line's last character (`:` or `\`) is read by a small lexer over the line. A string whose
  f-string fields hold the same quote (Python 3.12) can mislead it, and then that line is not taken for an opener
  or a continued one. An unclosed bracket (an ERROR) holds every line after it a level in, as in the other
  languages. In Python that means `gg=G` with one bracket left open moves the statements after it, so their
  blocks change (undo puts them back). The tests type into incomplete text for each case of the rule, but they do
  not cover every way Python can be half-typed. A line the rule climbs through that is outside the
  queried lines (a statement's first line far above, or the statements an `else` is matched against) costs one
  query each, so `RET` on an `else:` below a long block at the margin is slower than elsewhere; so does a
  dedented line's climb to the statement at its level, and a blank line's after `return` to the block around it.
  The width of a level is not guessed from the file (Emacs's `python-indent-guess-indent-offset`): existing lines
  keep their blocks at any width, but the lines Edwin makes a level in take `evil-shift-width` and
  `indent-tabs-mode`: the line after a `:` that `RET`, `o` or a TAB on a blank line opens, and the first line of
  a block whose opener a re-indent moved. In a 2-space file a new block is 4 spaces in; in a tab-indented file
  with python-mode's spaces, a new block's line is the opener's tabs then 4 spaces, which Python 3 rejects (TabError)
  when a line of the same block is indented by tabs alone. A TAB then leaves it, as its blanks are valid.
- **Checked by** check `edwin-syntax` (26 passed, 2 new). With the stand-in's grammar of brackets and an `@offside`
  capture over the whole text:
  - a Python-like text (an aligned `def f(a,`, `if`/`elif`/`else`, `while`, `try`/`except`/`finally`, a string
    over two lines, a backslash) gives each line its own blanks, and its re-indent makes no edit;
  - 19 texts re-indented: a line under a `:` a level in, a valid level kept, an invalid one to the likeliest,
    `else` back to its `if` and to the nearer of two (`for` and `if`), an `else` after a statement at the margin
    left there, `case` and `finally`, a level out after `return`, a backslash's line a level in or kept deeper, a
    `#` comment's or a string's `:` and `\` not counted, the first line at the margin; and, with
    `evil-shift-width` 4, texts indented by 2 spaces (nested `if`s with a dedented line after each, a `def` with
    an `if` and a line after it, a `return` in a nested block and the line after it, an over-indented line back
    to its level) and by tabs, each unchanged but the over-indented line;
  - HOW `'new'` against the default, a blank line after `return` (flat and nested), and `'cycle'` down from each
    level, from the margin to the top and through an `else`'s two levels; in a 2-space text, a dedented line
    kept, a blank line after `return` one block out, and `'cycle'` down through the text's levels and from the
    margin to the top; a bracket's line keeps its one level;
  - booted, in python-mode by keys: `def f():`, `if a:`, `return 1`, `x = 2` typed with `RET`; a typed `else:`
    put back by `RET`; `TAB TAB` on the new line a level down and, at the margin, staying there; `I TAB TAB` on a
    statement at a valid level keeping it, then a level down, and `TAB` back to the top; `o` after `return`; `gg=G`.

  `nix build .#edwin`: unit tests 38 passed (1 new) and 2 ignored, `tests/gui.rs` 5 passed and 1 ignored,
  `tests/terminal.rs` 37 passed. The run before it, at a load average of about 50, failed only in
  `open::tests::the_opener_gets_exactly_its_name_and_the_target` (a `remove_dir_all` racing the opener's child,
  "Directory not empty"), which this package does not touch; the rerun passed. The new
  `natives::tests::the_core_indents_python_as_black` boots the core with the real grammar and checks:
  - `test/fixtures/syntax-indent/python.py`, which black 26.5.1 leaves unchanged (`black --check`), re-indents
    with no edit; with the blanks of its 40 indented lines that begin inside a bracket taken away, it comes back as a
    region and line by line. It has decorators (one with a multi-line call), nested defs and a class,
    `if`/`elif`/`else`, `for`/`else`, `while`, `try`/`except`/`else`/`finally`, `except*`, a parenthesized
    `with`, `match` with a multi-line class pattern, `async def`/`with`/`for`, comprehensions and dicts over
    lines, `return (...)`, `from x import (...)`, docstrings, a comment after an opening bracket, comments at a
    block's end and between methods, and lines with non-ASCII text;
  - 14 texts: statement lines at levels Python does not take there, backslash lines (an expression's, a bare
    `from x import a, \`'s and a bare `with a as b, \`'s, each kept when deeper than its statement's and a level in
    from bare; the review found the two statements' lines moved to a level in while their nodes were
    unconditional `@indent`s), `from __future__ import (` a level in, and nested blocks indented by 2 spaces and
    by tabs, each left as it is;
  - 21 cases of `RET` (`evil-newline-and-indent`): after `:` in a `def`, a method, a `def` with its parameters
    over lines; after `x = 1`; after `return`, `pass`, `break` and a multi-line `raise`, flat and nested; between
    `(` and `)` and `[` and `]`; after `foo(a,` with no `)` (an ERROR) and before `b)`; inside a list; on a typed
    `else:`, `except E:`, a nested `else:` and `case 2:`; after a backslash; inside a docstring; and before a
    comment;
  - 2 cases of `o` (after `return`, after `if a:`), and 5 of TAB repeated (down through the levels and back, after
    `return`, an `else`'s two levels, a statement at a valid level, a bracket's one level);
  - 10,000 lines of the fixture re-indented with no change, under 1,000 ms (46 ms in a release build).
  `gg=G` (`Ed.syntax.indent` over the whole text, in a scratch test not kept) on black 26.5.1's output of 26
  standard-library files of Python 3.14.7 (`argparse`, `ast`, `asyncio/base_events`, `collections`,
  `configparser`, `csv`, `dataclasses`, `difflib`, `email/message`, `enum`, `functools`, `http/client`,
  `inspect`, `json/decoder`, `logging`, `pathlib/_local`, `pprint`, `shutil`, `string`, `subprocess`,
  `tarfile`, `tempfile`, `textwrap`, `typing`, `unittest/case`, `zipfile`; 45,834 lines) changes none. Before
  `alignAt` passed over a `#`, `subprocess.py` had 3 lines changed (`raise RuntimeError(  # Impossible :)`).
  After the fix that reads a dedented line's levels from the text (the review found 2-space and tab-indented
  code moved into the block above), re-run on the same 26 files of Python 3.14.8 (45,869 lines) in the built
  `edwin -nw` by keys, `g g = G` then `:w`, with a throwaway HOME and XDG_RUNTIME_DIR: none changed, while a
  control file (`if a:\nb\n  c\n`) changed 2 lines; the reviewer's 2-space and tab texts there are unchanged too.
  Checks `edwin-grammars` (1,163 query patterns; indents for 8 grammars, Python's 11), `edwin-typecheck`,
  `edwin-structural`, `edwin-headless`, `edwin-scheme`, `edit-lockdown` and `edit-security` passed.
  `edwin-prog` failed once on its 2 ms Lisp keystroke budget (2.14 ms median) at a load average of about 25 and
  passed built alone at about 12. After the fix, `edwin-syntax` (26 passed), `edwin-typecheck`, `edwin-prog`,
  `edwin-headless`, `edwin-structural`, `edwin-grammars` and `nix build .#edwin` (the counts above) passed again;
  `edwin-scheme`, `edit-lockdown` and `edit-security` were not re-run. Not run: `nix flake check`.

## Nix indentation (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-syntax-indent-nix`): indent rules for Nix (attribute
sets, lists, let/in, lambdas, multi-line strings never re-indented inside) matching the formatter the owner uses,
which is alejandra.

- **TAB, `=`, `RET`, `o`, `O` and `newline` in nix-mode** indent by the tree as in the other languages
  ("Indentation by the tree"). Before, they took the line above's blanks. The rules are `nix/indents/nix.scm`
  (the bundle's `indents` kind for `nix`) with a level of `evil-shift-width` (nix-mode's 2).
- **The layout is alejandra 4.0.0's.**
  - Lines inside an attribute set (`rec` and `let { }` too), a list, a parenthesis, formals, a binding, an
    `inherit`, an interpolation, a `let`, an `if`, a `with` or an `assert` go a level in from the line the node
    begins on.
  - The closing bracket, `in`, `then`, `else` and the `.` of `}.a` go at that line's level.
  - An application's arguments over lines stay at its line's level (`@flat`). So do an `assert`'s condition and
    a `with`'s environment, and the body after `with lib;` or `assert x;` at the first one's level.
  - A selection's `or` line and the rest go a level in.
- **A lambda's body** (`@indent.inner`, a new capture) is a level in from the line the lambda begins on
  (`f = x:` then the body). At the margin it gets no level: a file's `{ pkgs, ... }:` is followed by its body at
  the margin, as alejandra lays it out. That holds only when the chain of bases up to the margin has no blanks.
- **Comment lines between a lambda's `:` and its body** go at the lambda's base, as alejandra keeps them
  (`f = x:`, then `  # c` at the binding's level). A body after them goes at that base too when alejandra would
  have begun it on the `:` line (an attribute set, a list, a parenthesis, a string, a `let` or another lambda),
  and a level in otherwise (`    y;`). Both are `@dedent` captures in the query. In a parenthesis (`map (x:`, or
  `map (x: y:` with the comments after the second lambda's `:`), the comments and the body are a level deeper:
  such a parenthesis is a `@shift`. A third curried lambda in a parenthesis with comments before its body is not
  matched, and its comments and body stay a level shallower than alejandra's.
- **A parenthesis's content** (`@shift`, a new capture, on a parenthesis holding an application, an operation,
  a selection, a `with` or an `assert`) gets a level more for the lines it holds through a node begun on the
  parenthesis's line. That applies when the content begins on that line and either has two lines, or would
  otherwise have a later line at the parenthesis's line's level (a line beginning `}:` or `in` aside). This is
  alejandra's rule: it indents a parenthesis whose lines from the second to the one before the last are not all
  indented. An example is `(lib.recursiveUpdate {`, then `    a = 1;`, `  }`, `  b)`.
  - Deciding re-indents the parenthesis's own lines once, without the shift, from the blanks its line has.
  - Each parenthesis is decided once a re-indent (`Shifts` in `indents`). The decisions share the re-indent's
    ERROR answers, so an unclosed bracket is still queried once.
  - A lambda in a parenthesis is not shifted (alejandra's `(x:` with its body a level in), unless comment
    lines come before its body (above).
- **'' strings, "" strings and block comments** keep their later lines' blanks (`@keep.all`, a new capture),
  including the lines an interpolation inside them holds. Before, a `@keep` node gave way to any holder inside it.
  `@keep.all` is new and used only by Nix, so the other languages' `@keep` is as it was. A string's content is
  never re-indented by `=`, TAB or the line `RET` leaves. TAB on such a line, which no rule indents, inserts blanks
  to the next tab stop, as on any line the rules leave alone (unchanged).
- **While typing** (an incomplete tree):
  - a bracket tree-sitter made up holds on to the next line (`@open`), as in the other languages; so does a
    binding or an `inherit` whose `;` it made up, and a `let` whose body it made up (`let` ... `in` typed, no body
    yet). So `RET` after `a = 1;` in an unclosed `{`, after `a =`, after `in` and after `let` puts the new line
    where alejandra would.
  - In an ERROR, `src/syntax.ts`'s pairing of `@error.open` with `@error.close` changed for every language. A pair
    now holds the lines between its brackets as an `@indent`, and its closer is an `@outdent`. Before, only the
    brackets left open held lines, so in `f {` `a {` `b` `}` the `b` was at the `a {` line's level.
  - Nix's query also captures `let` and `=` as openers and `in` and `;` as closers. `;` pairs only with an `=`
    just before it. `in` pairs with the nearest `let` that no bracket after it is still open in. A closing bracket
    pairs with the nearest bracket, closing the `=` and `let` left open after it. These four tokens are known to
    the engine by their text (`KEYWORD_OPENS`); no other query captures them.
- **Choices where the plan left one open:**
  - alejandra, as the owner chose. nixfmt's layout differs from it and is not followed.
  - The package touches `src/syntax.ts` (the three captures, the ERROR pairs), `nix/grammars.nix`,
    `native/src/natives.rs`, `nix/checks.nix` and the README, beside the plan's query file and tests. No new
    `src/*.ts` or `.scm` file, so the touch lists are unchanged.
- **Not in it, and where Edwin differs from alejandra:**
  - alejandra keeps a line beginning with `or` (a selection's default) where the input put it (at the binding's
    level and a level in from the selection, in two tries). The rules put it
    a level in from the selection's line, so `=` moves an `or` that alejandra left at another depth.
  - alejandra's selections over lines with `.${` begun on a line of its own (`}` then `.${` then the key on
    its own line) and a parenthesised selection with an `or` inside `inherit (`: the rules place these lines a level from
    where alejandra leaves them (3 files of the last nixpkgs sample below).
  - `RET` after a bare `inherit` gives the binding's level, not a level in; alejandra puts the names a level in
    once the `;` is typed, and `=` then does too.
  - Long lines are not broken and short ones not joined: only leading blanks change, as for every language.
  - In web frames and edwind, which have no tree, nothing changes. Emacs's nix-mode indents by its own rules,
    not alejandra's; parity with it is not attempted.
- **Risks:** the `@shift` decision re-indents a parenthesis's lines a second time, so a file of many multi-line
  parentheses costs more than one without (10,000 lines in a release build, in a scratch run: 68 ms for the whole re-indent, 24 ms
  for one line with an unclosed `{` at the top, 97 ms for the whole of that). Each `@shift` parenthesis decides
  by its own nested re-indent, so a whole re-indent grows faster than linearly with nesting depth (in the
  review's measurements: 100 nested `(f {` 120 ms, 200 698 ms, 300 nested parentheses about 4 s), while one line
  at depth 200 took 8 ms and a 6,405-line mkIf/mkMerge module 143 ms for the whole re-indent. A half-typed text whose tree is
  an ERROR is placed by bracket and `let`/`=` pairing only; the cases below are the ones tested.
- **Checked by** check `edwin-syntax` (27 passed, 1 new). With stand-in captures:
  - a lambda's body at the margin and a level in inside a binding;
  - a `@shift` parenthesis over three lines (shifted), with a `}:` line (not), and over two lines;
  - a `@keep.all` string kept whatever `@indent` inside it holds a line, and a `@keep` not;
  - an ERROR's pair of `{` `}` holding its lines and the `{` left open holding the rest; `let`/`in` and `=`/`;`
    pairs; and a `}` closing over an `=` left open in it.

  `nix build .#edwin`: unit tests 39 passed (1 new) and 2 ignored, `tests/gui.rs` 5 passed and 1 ignored,
  `tests/terminal.rs` 37 passed.
  - `natives::tests::the_core_indents_each_language_as_its_formatter` now has
    `test/fixtures/syntax-indent/nix.nix` (177 lines, which alejandra 4.0.0 leaves unchanged, `alejandra
    --check`). It re-indents with no edit. With its blanks taken away (but in the lines of strings and comments
    begun above), it comes back as a region and line by line. It has formals with a default and `@ args`,
    `with lib; let`, a multi-line `inherit (lib)` and `inherit (cfg)`, a block comment, lambdas in bindings, comment lines between
    a lambda's `:` and its body (in a binding, in a parenthesis and in a curried lambda in one), an
    `if`/`then`/`else` chain, a '' string with an interpolation holding a lambda and another '' string,
    `map (name: {`, `++` and `//` chains, an application over lines, shifted parentheses, `}.a`, `or`, an
    `assert` chain with `with`, `let` ... `in` with its body on its own line, and nested attribute sets and lists.
  - The new `natives::tests::the_core_indents_nix_as_alejandra` boots the core with the real grammar:
    - '' strings whose lines sit at no level, with an interpolation holding an attribute set and another
      holding a lambda's '' string, at odd depths. Re-indented as a region with the blanks of the 4 lines outside
      the strings taken away, the text comes back byte for byte. Re-indented line by line, nothing changes;
    - 21 cases of `RET`: between `{` and `}`; after `{` and `[` left open; after a binding in a closed and in an
      unclosed set; after a list's `];` and an element; after `a =` and `a = x:`; `f (x: {` `});`; `with pkgs; [`;
      after `then c`; inside a '' string; after a comment; after `{pkgs, ...}:` (the margin) and
      `{pkgs, ...}: {`; after `let`, a let's binding, `in`, `in {` and a nested `in`;
    - 2 cases of `o` and 2 of TAB;
    - 10,000 lines (the fixture's expression as the value of each of 57 attributes, laid out by a first
      re-indent) re-indented with no change under 1,000 ms; then with `{` and `a = (` typed at the top, one line
      under 200 ms and the whole under 1,000 ms.

  `gg=G` (`Ed.syntax.indent` over the whole text, in a scratch test not kept), as a region, and on the text with
  its blanks taken away as a region and line by line:
  - the 158 `.nix` files of the owner's fleet repository (16,971 lines, all as alejandra 4.0.0 leaves them)
    change none;
  - 420 files of nixpkgs (the flake's input, e7439b6), formatted by alejandra 4.0.0 (27,464 lines), change
    none (before the comment rule above, binutils' 2 comment lines moved);
  - the 160 files of the review's nixpkgs sample (nixos/modules/services, lib and haskell-modules/lib;
    31,701 lines), formatted, change none (before the comment rule, `lib/fixed-points.nix`'s `extends` and
    hylafax's `systemd.nix` moved: their comments and whole lambda body went a level in);
  - 462 more files of nixpkgs (31,728 lines), formatted, change 4: 3 under the `.${` bullet above and 1
    under the `or` bullet.

  Checks `edwin-grammars` (1,190 query patterns; indents for 9 grammars, Nix's 27), `edwin-typecheck`,
  `edwin-structural`, `edwin-headless` (21), `edwin-prog` (65), `edwin-scheme`, `edit-lockdown` and
  `edit-security` passed on the committed tree. Not run: `nix flake check`.

## Indentation for the remaining languages (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-syntax-indent-rest`): indent rules for the rest of the
owner's languages (shell, YAML, TOML, HCL and the others the bundle has), one query file and one fixture each;
a language with no rule keeps the previous line's indent. The owner left the list to the plan's default: the
bundle's language set.

- **TAB, `=`, `RET`, `o`, `O` and `newline`** indent by the tree ("Indentation by the tree") in eight more
  modes. Each has its own query in `nix/indents/` (the bundle's `indents` kind) and a level of the mode's
  `:indent` (`evil-shift-width`). Each follows one formatter's layout:
  - **C++** (`cpp.scm`, after C's `c.scm`): clang-format's LLVM style at the mode's width of 4. A namespace's
    body and an `extern "C"` block are no level. An access label (`public:`) is a level out from the members
    (`@dedent`). A constructor's initializer list (`: a(x), b(y)` after the parameters) is a level in from the
    function's first line, its initializers continued on later lines under the first after the `:`, and the body
    at the function's level (`@align` on a node begun by `:`, `@stem`). A raw string's lines are kept.
  - **Java** (`java.scm`): google-java-format. Blocks, class, interface, enum and switch bodies and a `case`'s
    statements are a level (2) in. A continuation line (arguments, parameters, an assignment's or a
    declaration's value, a chain of calls, a binary or ternary operation, a return value over lines) is two
    levels (+4) in, by a new capture `@indent.twice`; so is a `throws` beginning a line, with the method's or
    constructor's body at its level. A field's, a local variable's or such a method's annotations on lines of
    their own, and the type after them, are at the declaration's level.
  - **C#** (`c_sharp.scm`): CSharpier. Braces on their own lines (`@brace`, as in C), `else`, `catch` and
    `finally` at the statement's level, switch sections and arms, initializers, and arguments over lines a level
    in. Verbatim, raw and interpolated strings are kept.
  - **Shell** (`bash.scm`, sh-mode): shfmt with `-i 2`. Function bodies, `if`/`then`/`elif`/`else`/`fi`,
    loops' `do`/`done`, `case` items (their bodies until `;;`), subshells, command substitutions and arrays are
    a level in. A command continued with `\`, and a pipeline or list continued after `|`, `&&` or `||`, are a
    level in from its first line, every continued line at that one level however tree-sitter-bash nests the parts
    (it reads `a | b | c || d` as `a | (b | c || d)`: a pipeline, list or redirected statement inside another is
    no level, `@none`). A `for`'s words continued with `\` are a level in, its `do` ... `done` at the `for`'s
    level (`@stem`). The comments just before an `elif`, `else` or `fi` stay at the `if`'s level or a level in,
    as shfmt keeps both (`@dedent` and `@either`); other comments in the body are at its level. Here-documents'
    lines are never re-indented (`@keep.all`), nor are strings.
    tree-sitter-bash 0.25.1 parses a here-document piped onward (`cat <<EOF |`, then the command after its
    `EOF`) as piping into the body's first line, the command after `EOF` a statement of its own; that line is
    kept where it is a level in (`@either` on the statement after such a redirect).
  - **TOML** (`toml.scm`): taplo. Arrays and inline tables over lines a level in, their closers at the line's
    level; multi-line strings kept.
  - **HCL** (`hcl.scm`, terraform-mode): `tofu fmt` (hclfmt lays the fixture out the same). Blocks, objects,
    tuples, `for` expressions, function calls and an attribute's value over lines a level in. Heredocs are
    never re-indented.
  - **Meson** (`meson.scm`): `meson format`. `if`/`elif`/`else`/`endif` and `foreach`/`endforeach` bodies,
    calls' arguments, lists and dictionaries a level in.
  - **GDScript** (`gdscript.scm`): gdformat with `--use-spaces=4` (the mode's 4 spaces; gdformat's default is
    tabs). Statement lines are placed by the offside rule as Python's are (`@offside`: a level in after a `:`,
    out after `return`/`pass`/`break`/`continue`, `elif` and `else` at their `if`'s level), and a bracket's lines
    as Python's (`@align`).
- **While typing** (an incomplete tree), each query marks the brackets and block ends tree-sitter made up
  (`@open`), and pairs an ERROR's brackets, as the earlier languages do. So `RET` after `then`, `do`, `else`, an
  unclosed `{`, `(` or `[`, a `case` item's pattern (`a)`), `&&`, a Java or C# `if (a)` without its statement,
  a `case 1:`, Meson's `if a` or `foreach x : y` or GDScript's `func f():` puts the new line a level in; after
  `fi`, `done`, `;;`, `endif` or a closing brace at the block's level.
- **YAML, nginx, Typst, NASM and Just keep the line above's blanks**, as every language did before: `RET`, `o`
  and `O` copy them, `=` says the buffer has no indentation rules and changes nothing, and TAB inserts blanks to
  the next tab stop (unchanged).
  - YAML: indentation is its structure, so it is only kept, never computed (the plan's risk).
  - nginx: the bundled grammar (tree-sitter-nginx 1.0.1, 2026-01-02) parses ordinary blocks (`upstream app {`
    and `server 127.0.0.1:8080;` inside it) as ERRORs, so rules would misplace the lines in them.
  - Just: a recipe's body must keep one indentation per recipe or just refuses the file, and the grammar gives
    no complete-recipe node to hang a safe rule on; left as typed.
  - Typst: not attempted. Its code brackets (`{ }`, `( )`, `[ ]`) are nodes the captures could hold, but its
    markup nests by blanks (a list item under another), which would need a rule of its own; that is left open.
  - NASM: labels and instructions sit where the author puts them, with no block structure to follow; not
    attempted.
- **`@indent.twice`** (new in `src/syntax.ts`): like `@indent` but the lines it holds go two levels in from the
  node's line. Only Java uses it. Closers in it go at its base, as with `@indent`.
- **Two engine changes in `src/syntax.ts`**: `@either` (a line kept when it is a level deeper than the rules
  give) now holds wherever the rules place the line, not only where they put it a level in, so a `@dedent` line
  can be kept a level in (shell's comments before an `elif`); Go's `@either` comments are placed as before. An
  `@align` node begun by `:` aligns its lines after the `:` as after an opening bracket (C++'s initializer
  lists); no earlier query has an `@align` node begun by `:`.
- **Choices where the plan left one open:**
  - Each language's formatter is the one most used with it, at the bundle mode's width: shfmt `-i 2`
    (sh-mode's 2), taplo, `tofu fmt`, clang-format LLVM at 4, google-java-format, CSharpier, `meson format`,
    gdformat `--use-spaces=4`. Each fixture says at its top how it was formatted (`sh.sh` after its shebang), and
    each is that formatter's fixed point (checked with each formatter, below).
  - C++'s access labels: LLVM puts them at `AccessModifierOffset: -2` whatever the width, which a level of 4
    cannot give, so the C++ fixture is formatted with `-4` (a level out). Under plain LLVM `=` moves `public:`
    two columns left.
  - The package touches `src/syntax.ts` (`@indent.twice`, `@either` wherever the rules place a line, `@align`
    after a `:`), `nix/grammars.nix`, `native/src/natives.rs`, `test/syntax.test.mts`, `nix/checks.nix` and the
    README, beside the plan's query files and tests. No new `src/*.ts` or `.scm` file, so the touch lists are
    unchanged.
- **Not in it, and where Edwin differs from the formatters:**
  - Shell: `RET` after a trailing `\` or after `&&` or `|`, inside a function whose `}` is not typed yet (the
    tree an ERROR), gives the line's level, not a level in; once the `}` is typed `=` places it.
  - Java: `RET` after a dangling `int x =` in an unclosed block gives the statement's level, not +4.
  - A here-document's new line (`RET` inside one) takes the line above's blanks.
  - Shell, `=` on the command after a here-document piped onward: kept where shfmt puts it (a level in), but
    not put there from elsewhere; at the statement's level it stays too (above).
  - Shell, `=` where tree-sitter-bash 0.25.1 cannot parse valid text: the region is an ERROR, placed by bracket
    pairing only. `[[ $x =~ ^"declare -a" ]]` (a quoted string in a `=~` pattern) makes the rest of nixpkgs'
    fetchurl `builder.sh` one ERROR, and `=` moves 25 of its 221 lines (shfmt-formatted). In one context, a draft
    of the fixture, it read `wc -l`, a blank line and the `find ... |` after it as one command, and `=` put the
    `find` line a level in; the fixture no longer has that text.
  - nginxfmt's continuation lines (a `log_format` over lines) and anything else nginx: no rules (above).
  - Long lines are not broken and short ones not joined: only leading blanks change, as for every language.
  - In web frames and edwind, which have no tree, nothing changes. Emacs's sh-mode, java-mode and the others
    indent by their own rules (cc-mode's, smie); parity with them is not attempted.
- **Risks:** a half-typed text whose tree is an ERROR is placed by bracket pairing only; the cases below are the
  ones tested. YAML is only kept.
- **Checked by** check `edwin-syntax` (29 passed, 2 new): with stand-in captures, `@indent.twice` lines two
  levels in, a closer at its base and a nested `@indent.twice` from its own line; and `@either` keeping a
  `@dedent` line at its base or a level in (two levels in, it goes to the base), and `@align` after a node's `:`.

  `nix build .#edwin` passed: unit tests 39 passed and 2 ignored (none new: the new checks are in the existing
  fixture test), `tests/gui.rs` 5 passed and 1 ignored, `tests/terminal.rs` 37 passed.
  The real-grammar tests were also run on their own (`cargo test --release --bin edwin the_core_`, the bundle
  from `nix build .#edwin-grammars`, a throwaway HOME and XDG_RUNTIME_DIR): 6 passed.
  - `natives::tests::the_core_indents_each_language_as_its_formatter` has eight more fixtures in
    `test/fixtures/syntax-indent` (each with a non-ASCII line): `cpp.cpp` (95 lines), `java.java` (190),
    `csharp.cs` (114), `sh.sh` (102), `toml.toml` (51), `hcl.tf` (63), `meson.build` (46) and `gdscript.gd` (57).
    Each re-indents with no edit, and with its blanks taken away (but where the rules keep them; in GDScript
    only in the lines inside a bracket, its other blanks being its blocks) comes back as a region and line by
    line. The review's cases are in them: C++ constructor initializer lists (continued after the `:`, and after
    parameters continued over lines); Java `throws` lines after parameters over lines, in a method and a
    constructor, and annotations on lines of their own over a field, a method and a local variable; shell
    pipelines ending in `|| d`, one with a comment line and a redirect (nixpkgs `strip.sh`'s), a `for`'s words
    continued with `\`, and a comment before `elif` at the if's level. With the queries before the fix the test
    fails on the C++, Java and shell fixtures.
  - Its layouts a formatter also leaves, besides the fixture's, gained three: shell comments before `elif`,
    `else` and `fi` a level in, the command after a here-document piped onward, and google-java-format 2.0's
    lambda argument begun on its call's line.
  - Its `RET` cases gained 65: TOML 5, shell 23, HCL 8, C++ 4, Java 8, C# 5, Meson 7, GDScript 5.
  - It checks that every bundle mode with an indents query has a fixture there (Python's is
    `the_core_indents_python_as_black`'s) and none without, and that each bundle mode without one (YAML, nginx,
    Typst, NASM, Just) has no indents, `=` returns #f and changes nothing, and `RET` copies the line above's
    blanks.

  Each fixture is its formatter's fixed point: `clang-format --style='{BasedOnStyle: LLVM, IndentWidth: 4,
  AccessModifierOffset: -4}'` (21.1.8), `shfmt -i 2 -d` (3.14.1), `taplo fmt` (0.10.0), `tofu fmt -check`
  (OpenTofu 1.13.1) and `hclfmt` (2.25.0), `meson format` (1.12.1), `gdformat --use-spaces=4 --check` (gdtoolkit
  4.5.0) and `csharpier format` (1.3.0) leave them unchanged. `java.java` was laid out by `google-java-format`
  1.37.0; the lines the review's fix added were checked with nixpkgs' 2.0.0 only, which leaves them unchanged but
  joins the fixture's `items.forEach(` lambda to its call's line (that layout is one of the kept ones above).

  In a scratch harness not on the branch, re-indenting 94 nixpkgs shell scripts (`pkgs/build-support/setup-hooks`,
  `pkgs/stdenv/generic` and `pkgs/build-support/*/`, each after `shfmt -i 2`, `setup.sh`'s 1,806 lines among
  them) changes none but fetchurl's `builder.sh` (its ERROR, above), and gjf 2.0.0 and clang-format samples of
  the review's cases are unchanged.

  Checks `edwin-grammars` (1,317 query patterns; indents for 17 grammars, 8 of them new), `edwin-typecheck`,
  `edwin-structural` (188), `edit-lockdown` (6) and `edit-security` (21) passed. On landing, `nix flake check`
  passed (`edwin-prog` failed a keystroke budget once at load 19 and passed rebuilt alone). Not run: `gg=G` over
  the owner's own shell, TOML or Terraform files.

## Org source blocks highlighted with their grammars (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-src-block-highlight`): source blocks in notes are
highlighted with the block's grammar. The package is owner-gated; the owner's answer 8 (the plan's default,
tree-sitter grammars and highlighting included) covers it.

- **An Org source block's body is drawn in its language's faces** over the block's background: keywords,
  strings, comments, functions and the rest as the same text in a buffer of that language's mode is drawn
  ("Highlighting from the grammar"), the background (`osb`) kept under them. org.ts's lexer still classifies the
  shown lines; where it gives a block's body `osb`, `Ed.syntax.blockClasses` (src/syntax.ts) lays the grammar's
  classes over it, as the combined classes `osb kw`, `osb st` and so on (appended to org.ts's class table `ON`;
  display.ts draws each class of the name as a layer, the page's CSS does the same).
- **The block's language** is the word after `#+begin_src` (any case), looked up as Org's `org-src-lang-modes`
  does: `LANG-mode`, or the mode of an alias (`sh`, `bash`, `shell` and `zsh` to sh-mode, `js` to js-mode, `ts` to
  typescript-mode, `cpp` and `c++` to c++-mode, `csharp` and `c#` to csharp-mode, `hcl` and `tf` to terraform-mode,
  `yml` to yaml-mode, `jsonc` to json-mode, `py` to python-mode). The mode's grammar is the one its buffers use
  (`grammarOf`). The note's word only looks these tables up: it never reaches the native side as a grammar's
  name. Header arguments after the language (`:results output`) do not matter.
- **One tree each block, of its body alone**, never of the rest of the note: the whole body (the lines between
  `#+begin_src` and `#+end_src`, or a headline, or the buffer's end, which also end a block in org.ts's lexer), so
  a window beginning or ending inside a block still sees a string begun above it; only the shown part is queried.
  Only blocks the window shows are parsed: a note of 200 blocks parses the dozen in view.
- **The block trees** (at most 32, across all buffers; the native side keeps 256 trees in all) are found by
  grammar and text, so a block moved by an edit above it, or shown again, or the same in another buffer, is not
  parsed again; the least recently drawn is freed first. A block edited in place (the same buffer, its body at the
  same position) tells its old tree of the edit, as a buffer's own tree is told: typing in a block is an edit
  and a reparse from the old tree, not a whole parse.
- **Drawn as before** wherever a block cannot be highlighted: no tree-sitter (a web frame, edwind), a language
  with no grammar, a block with no language, a body over 32 Ki characters, a failed parse (kept as failed until
  the block is pushed out, so not tried on every draw) or a failed query. A failure in one block leaves the rest of
  the note, and the note's other blocks, as they were.
- **Two tests the phase 4 gate names, added here** (the plan gives them to the package that touches drawing):
  - `the_first_draw_is_within_40_ms` (native/tests/terminal.rs, ignored as the other wall-clock tests are): edwin
    started from its snapshot in an 80x24 terminal (DT1 measured 200x50), as the package lays it out (a copy of
    the binary beside the bundle `EDWIN_TEST_GRAMMARS` names), the best of five starts each: no file and a plain
    Org note within 40 ms; a note of 40 source blocks in Python, Nix and Rust is printed, not held to it (below).
  - `the_snapshot_stays_within_its_size` (native/src/main.rs): the startup snapshot is capped at 8 MiB.
    It was 7,773,870 bytes before the main merge. The merged snapshot keeps the booted editor state but
    leaves V8 to compile function code on demand, instead of bundling its build-time function code.
    Agent session, transcript and prompt installers are loaded for attached native frames only; standalone
    startup does not put their code in the snapshot.
- **Choices where the plan left one open:**
  - Org only, as the package's title says (below).
  - A block's own tree, not tree-sitter injections into a tree of the note: the bundle has no Org grammar.
  - The bounds (32 trees, 32 Ki characters a body) are guesses at a note's size, generous for notes and well
    inside the native side's 256 trees. A keystroke in a block reparses from its old tree (0.25 ms with the real
    grammars in a note of 200 small blocks); a whole parse of a 32 Ki-character body was not timed.
  - The package touches `src/syntax.ts`, `src/org.ts`, `src/core.d.ts`, `test/syntax.test.mts`,
    `native/src/natives.rs`, `native/src/main.rs`, `native/tests/terminal.rs`, `nix/checks.nix` (the
    `edwin-syntax` comment) and the README; no new `src/*.ts` or `.scm` file, so the touch lists are unchanged.
- **Not in it, and where Edwin differs from Emacs:**
  - **The first draw that shows a block in a language not yet used in the process** loads that grammar and
    compiles its highlights query, as opening a file in that language does: measured on ex44 (load 1.4, 80x24,
    best of five), Python adds about 5 ms, Nix about 3 and Rust about 15 to a start's first draw of 23 to 25 ms, so
    a note showing blocks of all three draws first at 46 to 48 ms, past the 40 ms DT1 measured with no file. A
    plain note, a note whose blocks are in languages already loaded or without a grammar, and every later draw
    are not slowed (a window of 60 lines of blocks drew in 0.5 ms once loaded). Drawing such blocks plain first
    and highlighting them on a later draw was not built: it needs a redraw the core does not ask for today.
  - Markdown fences (```` ```lang ````) are not highlighted: markdown.ts's lexer is untouched.
  - Lisp blocks (`scheme`, `emacs-lisp`, `elisp`) stay plain: Lisp has no grammar in the bundle (Edwin's own lexer
    highlights Lisp buffers), and that lexer works on a whole buffer.
  - Bodies over 32 Ki characters are plain.
  - Emacs's `org-src-fontify-natively` fontifies with the language's major mode's font-lock; here it is the
    grammar's highlights query, which is what that language's buffers in Edwin get too.
  - A block's lines indented under a list item are parsed with their indentation; Python's parse took the
    indented `def` and `return` in the test, but a body whose indentation confuses its grammar may come out
    partly plain.
- **Checked by** check `edwin-syntax` (34 passed, 5 new), with the stand-in host: a body's faces over its
  background, one tree a block of its body alone, the grammar by alias (`sh` to bash, `js` to javascript), the
  elisp, unknown-language and language-less blocks plain; a window begun or ended inside a block (only its part
  queried), a block ended by a headline or by the buffer's end; no tree-sitter, a failed query and a 36,000-
  character body drawn exactly as before; an edit in a block crossing to its tree (no parse), a block moved
  not parsed again, 100 blocks shown in turn keeping 32 trees; and the 2 ms budget in a note of 200 blocks (a
  keystroke in a block and a redraw of 60 lines: median 0.11 ms with the stand-in's query; the keystrokes cross
  as edits, and one window parses its dozen blocks, not 200). Checks `edwin-typecheck`, `edwin-headless` (21),
  `edwin-markdown` (20), `edwin-display` (20), `edit-notes` (18), `edwin-prog` (65) and `edwin-structural` (188),
  `edit-lockdown` (6) and `edit-security` (21) passed.

  `nix build .#edwin` passed: unit tests 41 passed and 3 ignored (2 new and 1 new ignored), `tests/gui.rs` 5 passed
  and 1 ignored, `tests/terminal.rs` 37 passed and 1 ignored (the new first-draw test). The new cargo tests:
  `the_core_highlights_org_source_blocks_with_their_grammars`
  (Python, Nix, Rust, shell and JavaScript blocks with the real grammars, a Python and a JavaScript block indented
  under list items, a Scheme block plain, each line drawn alone as in the whole, a line typed into a block and
  taken back giving a fresh buffer's runs) and `the_snapshot_stays_within_its_size`. Run on their own (a release
  build of the committed sources, the bundle from `nix build .#edwin-grammars`, a throwaway HOME and
  XDG_RUNTIME_DIR, at a load of 2 to 10): the ignored
  `a_key_in_a_note_of_200_blocks_redraws_its_faces_within_its_budget` (the real grammars, Rust, C, JavaScript, Nix
  and Python blocks in turn: a keystroke in a block and a redraw of 60 lines
  0.26 ms; the window's first draw, grammars loaded, 0.5 ms), `the_first_draw_is_within_40_ms` (no file 24.1 ms,
  a plain Org note 28.0, a note of source blocks 45.6) and `a_key_in_10000_lines_redraws_its_faces_within_its_budget`
  again (highlight's capture sort moved into `paint`): Rust 0.76 ms, C 0.44 to 0.46, JavaScript 0.65 to
  0.75, Nix 0.29 to 0.97, Python 1.16 to 2.08 (held to half its fresh draw of 21.1 ms), all passed.

  Not run: `nix flake check` as a whole.

## Comment syntax per mode (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `lang-comment-syntax`). Modes declare their line and block
comment strings, and the comment commands use them: before, `gc` chose `;; ` or `# ` by a `case` on the mode
and `M-;` (`comment-line`) always wrote `;; `, so a Markdown line became a heading and `.nix` got `;;`.

- **`(set-comment-syntax! MODE LINE [BLOCK-START BLOCK-END])`** in `scm/emacs.scm` declares MODE's comments:
  LINE starts a line comment (`";;"`, `"#"`), the two block strings open and close a block comment, and LINE
  is `#f` for a mode with block comments only; it refuses a declaration with neither, and an empty or non-string
  delimiter. `(comment-syntax)` gives the current buffer's `(LINE BLOCK-START BLOCK-END)`: its major mode's
  entry, else the nearest entry of the modes it derives from, else fundamental-mode's. A later declaration for a mode replaces the earlier one.
- **`derived-mode-all-parents`** (`src/editor-prims.ts`, Emacs 30's name) gives a mode and its ancestors,
  nearest first, so the lookup goes by mode order: `derived-mode-p` answers in the order of its arguments.
- **The commands:** `gc`/`gcc` (`scm/evil.scm`) and `M-;` (`comment-line`, `scm/emacs.scm`) take
  `(comment-delimiters)`: the line comment, or a block comment's two strings in a mode with no line comment, and
  put them, with one space of padding, around each line from its indentation (`<!-- one -->`). Uncommenting
  removes both ends. Each command keeps its own uncomment rule: `gc` treats a range as commented when every
  non-blank line starts with the opener (and ends with the closer) and then strips the opener exactly;
  `M-;` treats a line as commented when it starts with the opener and ends with the closer, as `gc` does (so
  `<!-- a` is wrapped again, not stripped), and strips any run of an opener made of one repeated character
  (`;;; Header` and `; x` both uncomment).
- **Declared:** scheme-mode and scheme-interaction-mode `;;`; org-mode and fundamental-mode `#`; markdown-mode
  `<!--` `-->` (in `scm/markdown.scm`, beside the mode). text-mode, and every mode with no entry and no
  ancestor's, take fundamental-mode's `#`, as `gc` did before; Emacs instead refuses where a mode has no
  comment syntax. .nix, .js and the other languages open in fundamental-mode until lang-prog-mode declares
  their own through this table.
- **Not in it (left for se-comment, B6 of docs/emacs-to-edwin/structural-editing-audit.md):** `gc` and `M-;`
  differed on runs (`gc` on `;;; Header` gave `; Header`) until se-comment ("One comment rule for gc and M-;")
  gave them one rule; in Org, `gc` and `M-;` on `#+TITLE` strip the `#`, as `gc` did before
  (Emacs's `comment-start-skip` would not); nothing looks at strings or the lexer, and no `comment-dwim`,
  `comment-region` or end-of-line comments. No buffer-local override of a mode's syntax.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-prog`, the new `test/prog.test.mts` (10): the
  lookup through `derived-mode-all-parents` (a derived mode's own entry beats a newer entry of its parent, one with
  none takes its parent's), the refusals (no comment, an empty or non-string delimiter, a block with one string),
  and `gcc`, Visual `gc`, `gcip` and `M-;` driven by keys in Scheme, .nix, Org, Markdown and a block-only mode,
  with `M-;` still stripping `;;; Header` and `; x` and wrapping an unclosed `<!-- a` again. Also passed:
  `edwin-markdown` (20), `edwin-headless` (21), `edwin-scheme` (38), `edwin-typecheck`, `edit-lockdown` (6),
  `edit-security` (21), `nix build .#edwin` (unit 17, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 31) and
  `nix flake check` (exit 0).

## Evil keys per minor mode (done)

Asked 2026-11-15 (the Emacs-to-Edwin plan, package `lang-evil-minor-maps`; it takes in git-evil-minor-keys). lispy's
keys and git's conflict and time-machine modes need Evil keys that hold only while a minor mode is on, as
`evil-define-key` on a minor mode's keymap gives them in Emacs.

- **`evil-define-key`** takes a minor mode as its KEYMAP, by the mode's name (`'zap-mode`), its keymap's name
  (`'zap-mode-map`) or the keymap itself (`zap-mode-map`), as it took a major mode. The keys go to that mode's
  map for each state named, operator state included.
- **Lookup order** (`src/evil-core.ts`, `mapsFor`): for each state the current state searches (Normal: normal then
  motion; Visual: visual, normal, motion; operator-pending: operator then motion; and so on, unchanged), the maps
  of the minor modes on in the buffer come first, then the major mode's and its parents', then the state's global
  map. A minor mode that is off, or on in another buffer only, adds nothing. Operator-pending reads its motion
  through the same order, so a minor mode's operator and motion keys apply after `d`, `c` or `y`.
- **Choices:** among several minor modes that are on, the one defined first wins (Emacs: the one first in
  `minor-mode-map-alist`). As before, a state's global map still comes before the next state's per-mode maps
  (a global Normal key beats a minor mode's Motion key), which is Evil's order too. A keymap passed by value is
  found by its name, so a mode whose `:keymap` is a keymap made under another name gets the keys under that
  name, not the mode's. No `evil-define-minor-mode-key`: `evil-define-key` on the mode does the same.
- **Not in it:** no `evil-make-overriding-map` or intercept maps; no minor mode uses this yet (lang-lispy-operators,
  the git conflict and time-machine modes do). Every `evil-define-key` already shipped names a major mode, so no
  existing key changes precedence. `scm/evil.scm` and `src/stack.ts` needed no change: `evil-snipe-override-mode`
  is global and rebinds the global Motion map, and j and k under visual-line-mode test the mode in the motion
  itself; neither is a per-buffer key.
- **Checked by**, on ex44: `nix build .#checks.x86_64-linux.edwin-scheme` with two new tests in
  `test/scheme-editor.test.mts`: a minor mode's Normal key (bound by name, by keymap name and by keymap value)
  wins over the major mode's and the global one while the mode is on, and the major mode's or the global one
  comes back when it is off or in another buffer; a minor mode's operator-state key gives `dQ` its motion while
  the mode is on, and the global operator key's motion when it is off. Both fail with the old lookup. The
  suite (38) passed, and so did `edwin-headless` (21), `edwin-typecheck`, `edwin-display` (18), `edit-frame` (23)
  and `nix build .#edwin` (unit 17, `tests/gui.rs` 5 and 1 ignored, `tests/terminal.rs` 31). `nix flake check`:
  all checks passed (`edwin-dired` 22, `edwin-front` 9, `edwin-brain` 34, `edwin-lockdown` 6, `edwin-security` 18 among them).

## Structural editing of Lisp code: slurp, barf, raise, splice, wrap, convolute, clone, join and split (done)

Asked 2026-11-18 (the Emacs-to-Edwin plan, package `lang-lispy-structural`, on lang-lisp-modes and
lang-evil-minor-maps): lispy's structural commands, with the keys the owner's Emacs gives them through lispyville's
`slurp/barf-lispy` and `additional` key themes (items 2, 3 and 9 of the structural-editing audit, in part).

- **`lispy-mode`** (scm/lispy.scm, a buffer-local minor mode, no lighter) is on in every Lisp buffer
  (`lisp-buffer?`: Scheme, Emacs Lisp, Common Lisp, Clojure, Racket, *scratch*) and off in any other: turned on or
  off from `find-file-hook` and `after-change-major-mode-hook`, as eglot-mode is, and in the buffers that exist when
  the file loads. Its keys are Normal-state keys of the mode (lang-evil-minor-maps): `>` lispy-slurp, `<`
  lispy-barf, `M-r` lispy-raise-sexp, `M-R` lispy-raise-list, `M-s` lispy-splice, `M-S` lispy-split, `M-J`
  lispy-join, `M-v` lispy-convolute-sexp and `M-(` lispy-wrap-round. `lispy-clone` has no key (M-x).
- **The edits** are one primitive, `lispy--edit OP N` (src/extras.ts), the commands thin wrappers around it. Each
  works on the buffer's Lisp lexer: it moves whole brackets (with their quote prefixes) or whole expressions, so a
  balanced buffer stays balanced, then indents the lines it moved or changed as `=` would. One command is one undo
  step, and each but wrap is `.`'s repeat. Point is read as the Normal-state cursor shows it: on the character
  after it.
  - **slurp**, with a count: on a list's closing bracket, the expressions after it come in and the bracket and
    cursor move on; inside the list the same, the cursor staying; on its opening bracket, the expressions before
    it come in, the bracket and cursor moving back (lispyville-slurp). A blank goes between unless what comes in
    starts its own line. It stops early when there is nothing more to take.
  - **barf**, with a count: from the closing bracket or inside, the last element goes out, with the comments before
    it (the closing bracket moves before them), the cursor following the bracket only when it was on it; from the
    opening bracket, the first element goes out to the left and the bracket moves on with the cursor. The lines
    indented again run to the end of the line the element went out on: when it carries a line comment, the line
    after that comment's newline too (`(a b ; c\n) d` gives `(a) b ; c\nd`, not `(a) b ; c\n d`).
  - **raise-sexp** (count): the expression at the cursor (the list whose bracket it is on, the string or atom it is
    in, or the expression after a blank or comment) replaces the list around it, keeping that list's quote
    prefixes; the cursor keeps its place in what was raised. **raise-list** (count) does so with the list around
    the cursor, as lispyville-raise-list.
  - **splice**: the list whose bracket the cursor is on, or the list around it, loses its brackets, its quote
    prefixes and the blanks just inside; a blank is put where code would otherwise run together (`a(b)c` gives
    `a b c`). From the opening bracket the cursor goes to the first element, from the closing one to the last.
  - **Escaped blanks.** The space of a character literal (Emacs Lisp's `?\ `, Scheme's `#\ `, Clojure's `\ `) is
    code: splice, slurp, barf and split, which trim the blanks at a list's end or at a cut, keep it, so the bracket
    put after it never joins the literal (`(f (a ?\ ))` spliced gives `(f a ?\ )`, not `(f a ?\)`), and they put
    a blank after it as after any atom (`(f ?\ (a))` slurped from the opening bracket gives `(f (?\  a))`). The
    trims at a list's end take spaces and tabs only, so the newline ending a comment stays.
  - **split**: the list around the cursor becomes two before the expression at the cursor (from the middle of an
    atom, before the atom; on the closing bracket, before it, the second list empty), the second on the next line
    with the same quote prefixes and bracket; in a string, the string becomes two. The blanks at the cut go; when
    they end in a line comment (on its newline, or in the blanks ending it, as after Clojure's ` #;(z) `), the
    first list closes on the line after the comment, so its bracket is code: `(f (a ; c \n   b))` gives `(f (a ; c
    \n    )\n   (b))`, never `(f (a ; c )...`, which would comment the bracket out. **join**: on an opening bracket, the list with the expression before it; on a closing
    bracket, with the one after it; in a string, with the string before it, or else after it, when only blanks lie
    between. Only the two brackets in the middle go (the second list's quote prefix stays, as lispy-join leaves it).
  - **convolute**: `(A (B S C) D)` becomes `(B (A S D) C)`, S the list whose opening bracket the cursor is on or the
    list around it; the cursor goes to the new inner list's opening bracket.
  - **clone** (count): copies of the expression at the cursor, each on a line of its own after it, a blank line
    between for a form in column 0; the cursor stays on the original.
  - **wrap** (`M-(`): the expression at the cursor goes into `( EXPR)`, point after the new bracket, Insert state,
    so the head is typed next.
- **Refusals** (user-error, nothing changed): `Not in a list` (slurp, barf, raise-list, splice, split at top
  level), `Nothing to slurp`, `Nothing to barf` (an empty list, or one of comments only), `No expression here`
  (raise, wrap, clone with nothing after point), `No list to raise out of`, `Cannot split a comment`, `Nothing to
  join here`, `No list to join with`, `The lists are of different kinds` (`(a)` with `[b]`), `Not enough depth to
  convolute`, and `Not a Lisp buffer` for `lispy--edit` (so the M-x commands) anywhere else. A bracket with no
  partner signals scan-error (`Unbalanced parentheses`). In a read-only buffer every command signals
  buffer-read-only with point where it was.
- **Core changes.** `Ed.forwardSexp` and `Ed.backwardSexp` (src/editor-core.ts) read a backslash and the character
  after it as part of an atom, so Emacs Lisp's `a\(b` and Clojure's `\(` are one expression; before, the atom ended
  before the escaped bracket and wrapping or slurping it split the escape from its bracket (the property test found
  it). A backslash in a comment escapes nothing. The rule is the same in every dialect, so every sexp motion
  gets it (Scheme's `#\(` already lexed as one atom). `Ed.replaceText` checks the buffer's read-only state before
  it moves point: before, it set point to the start of the replaced span and only then let `deleteText` signal, so
  a refused edit (`>` in a read-only `(a ‸b) c`) left point on the `)`.
- **Choices and differences from Emacs.** `>` and `<` in Normal state are slurp and barf in Lisp buffers, as
  lispyville's theme makes them, so `>>` and `<<` no longer shift lines there. Visual `>` and `<` still shift:
  the mode binds them to the shifts in Visual state, which otherwise reads the Normal-state maps; and with the
  mode turned off `>>` and `<<` shift again. The `M-` keys reach Visual state through the Normal-state map: they
  act at point, ignoring the region, and Visual state stays. In Normal state in a Lisp buffer `M-s` is splice, so
  the `M-s` prefix (`M-s g` grep, `M-s l`, `M-s i`) is not reached there, and `M-v` is convolute, not
  scroll-down-command, as in the owner's Emacs. Counts are taken by `>`, `<`, `M-r`, `M-R` and clone; the others
  ignore one. join refuses lists of different kinds and split refuses in a comment, where lispy does something;
  convolute's cursor and splice's are Edwin's choice, as are the blanks splice adds.
- **Not in it:** lispy's special keys (one-letter commands at a bracket), drag (`M-j`, `M-k`), `M-t`, the
  `additional-insert` keys (`M-i`, `M-a`, `M-o`, `M-O`), Visual-state and Insert-state forms of these commands,
  lispyville's operators (lang-lispy-operators), and wrapping in `[ ]` or `{ }`.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-lispy`, a new suite (test/lispy.test.mts, 11 tests): the mode
  on in .scm, .el, .clj, .lisp, .rkt and *scratch*, off in .txt, .md and .py and after a change to text-mode;
  `>>` shifting with the mode off, Visual `>` and `<` shifting lines and Visual `M-r` acting at point; each command
  by its key on fixtures, with text and point, counts, comments, quote prefixes, strings, vectors and escaped
  brackets (and a backslash at the end of a comment, which escapes nothing); escaped-space literals in .el, .scm and
  .clj before and after brackets under splice, slurp, barf and split, and a comment's newline kept at a list's end;
  split with a line comment before the cut, without trailing blanks, with them (in .scm, on a closing bracket, in
  .el, and after Clojure's `#;(z) `), and barf of an element with a trailing comment (from inside and from the
  closing bracket), the line after it indented again; `.` after each command but wrap, and `u`; each refusal
  with text and point unchanged, `Not a Lisp buffer` in the minibuffer among them; every command in a read-only
  buffer (the 9 keys and M-x lispy-clone), text, point and Normal state unchanged and `Buffer is read-only`
  echoed; and a property: 1440 commands, random keys with random counts at random points of random balanced Scheme,
  Emacs Lisp, Clojure, Racket and Common Lisp texts (8 seeds, 30 texts each; 37 of them with Clojure's `{ }` or
  `#{ }` read as brackets, 219 with an escaped-space literal, both asserted), every result balanced as its dialect
  reads it, each bracket closed by one of its kind (817 changed the text, 610 refused). Seeds 1019 and 1026 are
  two the reviewer's wider run found: they reach `M-S` after a ` #;(z) ` piece, which Clojure reads as a line
  comment ending in a blank. Each refusal and scan-error site made not to signal fails the suite (23 mutations:
  the 17 `refuse` calls, `Not a Lisp buffer` among them, convolute's `deep` and its 3 calls, `closeOf`'s and
  `openOf`'s scan errors), and so does taking out `|| b.minibuf`, any of the escape checks in the blank trims
  (`spaceAt`, `blankAt`, `escapedBlank` at their 8 sites; the walks where an escaped blank cannot change the result
  use plain `isBlank`), or split's own case for the closing bracket; the new tests and the property fail on the code
  before the escape fix. With split's step past the comment put back to one character (`p0++`), the split fixtures
  and the property (seed 1019, round 27) fail; with barf's reach put back to `c + 1`, the barf fixture fails; with
  `replaceText`'s read-only check taken out, the read-only test fails (point on the `)`). So does taking out the
  sexp core change, its comment guard, the step back over an escape in the
  expression at point, or the Visual-state binding. Also passed: `edwin-prog` (76),
  `edwin-structural` (219), `edwin-scheme` (38), `edwin-headless` (21, its list of shipped Scheme now naming
  lispy), `edwin-typecheck`, `nix build .#edwin` (unit 41 and 3 ignored, `tests/gui.rs` 5 and 1 ignored,
  `tests/terminal.rs` 37 and 1 ignored) and `nix flake check --max-jobs 2` (exit 0; `edwin-dired` 26, `edwin-front`
  9, `edwin-brain` 34, `edwin-lockdown` 6, `edwin-security` 21 among them).

## The desktop daemon can be given a hub (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-daemon-hub-option`; owner decision 3: no desktop hub for
now, the option is still built, off unless set, and no host sets it): let a desktop say which Workbench hub its
edwind uses for processes, as `services.edwind.hubSocket` does for ex44's.

- **`programs.edwin.daemon.hub`** (nix/edwin-module.nix), a socket path or null (the default). Set, the module
  adds `hubSocket` to `daemon.settings`, so it reaches the edwind.json `edwin-daemon` writes through the same
  fragment (`EDWIND_CONFIG_EXTRA`) as models and brain, merged with whatever else settings hold. Unset, nothing is
  added: a desktop without it renders the unit exactly as before, and edwind's hub stays `unconfigured`.
- **Choices.** The path is an absolute one or one under `~/`, the forms edwind's `loadConfig` takes (it expands
  `~/` from the unit's `$HOME`); anything else fails at evaluation with the module's assertion rather than at the
  unit's start. The 108-byte socket limit stays `loadConfig`'s: the module cannot measure a `~/` path before it
  is expanded. No `%t` or `$XDG_RUNTIME_DIR` expansion: the fragment is a JSON file in the store, which systemd
  does not expand, and making `edwin-daemon` expand it would be built for a hub nobody runs (proc-desktop-hub is
  declined); a fleet that ever runs one names its socket in full. Setting `daemon.settings.hubSocket` as well,
  to another path, is the module system's conflicting-definitions error, so the two never disagree silently. No
  `After=` on a hub unit: Edwin names no hub unit, and edwind's hub client retries until the socket answers.
- **Security.** The hub runs what edwind asks of it, and edwind's socket is the user's; the description says to
  name only a socket no other user can open. Nothing changes in edwind or in ex44's public edwind (no server file
  was touched).
- **Not in it:** the hub service on desktops (proc-desktop-hub, declined), any host setting the option, and the
  PATH the unit and hub see (proc-unit-path).
- **Checked by** `nix build .#checks.x86_64-linux.edwin-daemon-models`, extended: a desktop with `daemon.hub =
  "/run/hub/hub.sock"` has a fragment of exactly `{"hubSocket": "/run/hub/hub.sock"}`, one with `"~/hub.sock"`
  keeps it as written, one with a hub and a credential has both `hubSocket` and the credential's refusal; the
  desktop with settings and no hub still has a fragment equal to its settings (no `hubSocket`) and a desktop with
  neither has no `EDWIND_CONFIG_EXTRA`; `"run/hub.sock"` fails with the hub assertion and `"~/hub.sock"` with
  none. The daemon-models suite passed again (5 of 5). With the line that adds `hubSocket` taken out of the
  module, the check fails at evaluation. `nix build .#checks.x86_64-linux.edwin-module` passed too.

## Auto-revert, and a save over a changed file asks (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-auto-revert`, which takes in `ui-auto-revert`):
global-auto-revert-mode, so unmodified buffers follow the file on disk by inode and modification time through the
line diff; saving over a file changed since asks; buffers of a --private session and files under the system's
temporary directory are never polled.

- **The stamp.** The `stat` native (native/src/natives.rs) also gives `ino` and `nsec`, the modification time's
  nanoseconds; `host.files.stamp(name)` (native/js/host-native.ts) is `ino:mtime:nsec:size`, null when there is no
  file. A write in place changes the time (and mostly the size); a file renamed over the old one (git, most
  editors, Edwin's own atomic write) changes the inode too. A buffer keeps the stamp it last read or wrote in
  `b.disk` (src/editor-prims.ts): taken by `visit` and `revert-buffer` (src/evil-ex.ts) before they read the file,
  so a write between the read and the stat leaves an older stamp and the next look reads the file again, by
  `writeTo` after the write (save-buffer, write-file and the saves that go through them) and by each revert. Writing a region to
  another file (`:w FILE`) takes none.
- **global-auto-revert-mode** (src/editor-prims.ts, a global minor mode; scm/init.scm turns it on, as init.el
  did): every `auto-revert-interval` seconds (5, as Emacs) each buffer with a stamp is looked at; an unmodified
  one whose file has another stamp is read again and made the file's text by `Ed.applyLineDiff` with origin
  `disk`, so point, the other windows' points and the marks stay on their lines. The revert is one undo step (a
  snapshot pushed first): undoing it gives the old text back, marked modified. Read-only buffers follow too. The
  echo area says `Reverted FILE`. A modified buffer is never touched. `(auto-revert-buffers)` looks once, now.
- **Save supersession.** `writeTo`, the one place a buffer's text reaches its file, refuses when the visited file's
  stamp is not the buffer's (and the file is still there), and queues `ask-user-about-supersession-threat`, a
  command of its own: `FILE changed on disk; save anyway? (y or n)`. y saves the buffer over that version of the
  file (a further change asks again), n says `FILE not saved` and leaves the disk and the buffer as they are. So
  `:w`, `:wq`, `:x`, `:wa`, C-x C-s, SPC f s, C-x C-c's saves and Org's saves after its commands all ask.
  After an n, each later Org command that saves its buffer meets the refusal and asks again, until the buffer is
  saved (y) or read again (`revert-buffer`).
- **Polling cost.** One stat per buffer with a stamp each interval; a file is read only when its stamp changed,
  and the diff is bounded by the line diff's whole-replace fallback. A version that cannot be read (not UTF-8,
  unreadable) is tried once, not on every look, and a save over it still asks.
- **Never looked at** (no stat, no stamp, no question on save):
  - any buffer of a --private session: `host.private`, a host flag (not a Scheme variable, so neither init.scm
    nor image replay can clear it) that `ui-sensitive-session`'s `edwin --private` is to set; nothing sets it yet;
  - files whose true name is under the system's temporary directory, `$TMPDIR` or else `/tmp` as sops and mktemp
    take it, read when the program starts (`host.files.temp`), for sops's decrypted copies;
  - edwind's buffers (`b.shared`): in edwinclient the notes under edwind's notes directory are edwind's, which
    follows their files itself (server/watch.mts); edwinclient's other files are its own and are looked at;
  - the page and edwind: their hosts have no `stamp`, so the mode does nothing there.
- **Choices made where the package left one open:**
  - The poll is armed by the first buffer with a stamp, and disarmed when a look finds none or the mode is off,
    not at boot: the startup snapshot holds the boot, init.scm included. `auto-revert-interval` is read when the
    poll is armed.
  - The revert is an undo step of its own, so a look is skipped while another is still open: while a command
    runs (`E.running`: an operator waiting for its motion, a command waiting in the minibuffer), and, for a
    buffer, while its insert session is open (insert or replace state). Taken into that step, one u would undo
    the revert with the user's edit, leave the buffer with the new stamp and the old text, and a save would
    write over the other program's version without asking. The next look catches up; an insert session with
    typing in it has made the buffer modified, so it is left alone and a save asks. `(auto-revert-buffers)`
    from M-: returns 0 for the same reason.
  - A file gone from disk is no change: the buffer stays, and saving makes the file again without asking.
  - The question comes after the save is refused, as a command of its own, because Scheme in a frame cannot wait
    (`:w` is Scheme calling `save-buffer`); the refused save's caller stops (`:wq` does not quit). `:w!` asks
    too: Vim's `!` there overrides other refusals, and one y is not much.
  - dired's `yesOrNo` is now `Ed.yesOrNo`, shared with the question.
- **Differences from Emacs:** Emacs asks when a modified buffer's file changed on its first edit
  (`ask-user-about-supersession-threat` from the lock check) and again on save; Edwin asks on save only. Emacs
  compares the modification time alone; Edwin the inode, time and size. No `auto-revert-mode` per buffer, no
  `auto-revert-tail-mode`, no file notifications (a poll only), no `auto-revert-verbose` switch.
- **Not in it:** dired following its directory (since "Dired follows its directory"); `edwin --private` itself
  (`ui-sensitive-session`).
- **Checked by** `nix build .#checks.x86_64-linux.edwin-autorevert` (new, test/autorevert.test.mts: a real
  directory, the Node host with host.files as host-native.ts shapes it, its stamps and reads counted): a file
  renamed over with a line inserted above point updates the buffer with point on its line and column, unmodified,
  the revert undoable as one step; a same-size write in place is seen; a modified buffer is not touched, and `:w`
  then asks, n keeps the disk and the buffer modified, C-x C-s asks again and y writes; a save after the buffer's
  own write and after `revert-buffer` does not ask; a file gone stays in its buffer and saving makes it again;
  under `host.private` and for a file under the temporary directory no stamp is taken (zero stat calls) and nothing
  reverts or asks; a shared buffer takes no stamp; with the mode off nothing follows, and on again the timer
  reverts within its interval; a version that is not UTF-8 is read once over two looks and a save over it asks; a write while insert state is
  open and while `d` waits for its motion is not reverted, the edit after it then saves only after asking, and
  one u takes back the edit alone; a write between `visit`'s read and its stat is reverted by the next look.
  `nix build .#edwin`: the new terminal test `a_buffer_follows_its_file_and_a_save_over_a_change_asks` (the
  program with `auto-revert-interval` 1: a rename reverts the buffer with point kept, a save over a write in place
  asks, n and y; with `$TMPDIR` the file's directory the write is not looked at and `:wq` saves without asking);
  unit 17, gui.rs 5 and 1 ignored, terminal.rs 32 (a first run failed one gui test with `Xvfb did not start` at
  load 27 from other builds; the rerun passed). Also `edwin-typecheck`, `edwin-headless`, `edwin-native`,
  `edit-dired`, `edwin-scheme`, `edwin-linediff`, `edit-frame`, and, as init.scm reaches ex44's public edwind,
  `edit-conformance`, `edit-lockdown` and `edit-security`; and by hand a throwaway edwind (its own HOME,
  XDG_RUNTIME_DIR and TMPDIR) answering `global-auto-revert-enabled` with #t, `(procedure? vile-vcs-status)` with
  #t (init.scm ran past the new line) and `(auto-revert-buffers)` with 0, not in safe mode: the mode is bound
  there and inert (its host has no stamp). No primitive gives Scheme a file's text or stamp:
  `auto-revert-buffers` returns a count.

## The desktop daemon's PATH (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-unit-path`): give the edwind user unit a declared tool
set on its PATH (git, rg, direnv, formatters, language servers), as the Emacs unit set its own PATH.

- **`programs.edwin.daemon.path`** (nix/edwin-module.nix), a list of packages, empty by default. It is the unit's
  NixOS `path`, so the rendered unit's `Environment="PATH=..."` holds each package's bin directory (`lib.getBin`,
  so a package whose bin is an output of its own, as curl's, counts), in the order given.
- **Choices.** The plan said the unit inherits the user manager's PATH; it does not: NixOS gives every unit a
  minimal PATH of its own (coreutils, findutils, grep, sed, systemd; `enableDefaultPath`). That default stays,
  after the listed packages, so the daemon's own scripts keep their tools and a listed package wins a name both
  have. The unit still never sees the user's login PATH or profile: what it can run by name is what the option
  and the default list, nothing a user's shell set. `edwin-daemon` prepends coreutils and util-linux to the PATH
  it is given, so the option reaches edwind unchanged. Empty, the unit is exactly as before.
- **Who sees it.** edwind and the children it starts directly. A desktop edwind starts no processes of its own
  today (they go through a hub, and no desktop has one), and frames are processes of whatever started them, not
  of the unit: the tool list matters for what edwind is later made to run itself.
- **Not in it:** the tool list itself and any host setting it (fleet-edwin-unit-path); a hub unit's PATH
  (proc-desktop-hub, declined); the PATH of frames started by `edwinclient` or `systemd-run --user`
  (fleet-edwin-unit-path's helper).
- **Checked by** `nix build .#checks.x86_64-linux.edwin-daemon-models`, extended: a desktop with `daemon.path =
  [ hello curl ]` has a rendered unit whose PATH starts with hello's and curl's bin directories (curl's `bin`
  output, not its `out`), in that order, keeps every directory of the default PATH, with coreutils after them;
  the desktop without it has neither. The daemon-models suite passed again (5 of 5). With the `path` line taken
  out of the module, the check fails at evaluation. `nix build .#checks.x86_64-linux.edwin-module` passed too.

## Dired follows its directory (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `proc-dired-auto-revert`): dired buffers refresh when the
directory changes.

- **The look** is global-auto-revert-mode's (src/editor-prims.ts), not a timer of its own: a buffer that is not a
  file's can carry `b.autoRevert`, a look of its own the mode runs with the visited files every
  `auto-revert-interval` seconds (and `(auto-revert-buffers)` at once), counted among the buffers read again. The
  mode's rules hold for it: no look while a command runs or the minibuffer is open (a `D` waiting for its y, an
  `R` for its destination), the poll armed by the first buffer that needs it and never at boot, off with the mode.
  `Ed.armPoll` is exported for dired; `Ed.looksAt(path)` is the one test of what the mode may look at, which
  `Ed.diskStamp` now uses too.
- **Reading the listing again** (src/dired.ts `follow`): when the directory's names differ from the listing's, it
  is read again as `g r` does: the marks and flags of the names still there stay on them, a name gone takes its
  mark with it, and point stays on its entry. A listing not shown in any window follows too. Nothing is said in
  the echo area.
- **Fixed on the way:** reading a listing again (`g r`, after D, R, C, +, and now the look) kept point on the
  line it was on rather than its entry, since the name was looked up after the new entries were in; it is now
  read first, so a name made above point no longer moves point onto the entry before it.
- **Polling cost.** A quiet directory costs one lstat a look. The names are read (one readdir, sorted) only when
  the directory's modification time moved since the last look, or while that time is within 2 s of the look that
  read them; a listing is read again only when the names differ. A look that reads 10000 names took 16 ms in the
  Node test; a listing cut at 10000 names is not followed at all.
- **Choices made where the package left one open:**
  - The names tell a change, not the directory's time alone: the kernel moves that time in coarse ticks, so a
    name made in the tick of a read would leave it as it was and the change unseen. The time only spares the
    readdir once it is 2 s older than the read. The listing keeps the names of the very readdir it was drawn
    from, so a name made between that read and a look is caught by the look.
  - Only the desktop program's own directories (the local backend over `host.files.tree`) follow. edwind's
    listings (served mode, and the notes directory when attached) do not: that would be an `fs-list` round trip
    every interval. A --private session's (`host.private`) and those under the temporary directory do not, as
    for files. A directory gone from disk leaves its listing as it was.
  - A listing cut at 10000 names (MAX_ENTRIES) does not follow: it already says it is partial, and its readdir
    is the cost that grows.
  - Silent: no `Reverting buffer` message.
- **Differences from Emacs:** Emacs (global-auto-revert-non-file-buffers with dired-buffer-stale-p) compares the
  directory's modification time; Edwin the names. So, as in Emacs, a listed file whose size or time changed while
  its name stayed is not redrawn until `g r` or a change of names.
- **Not in it:** following edwind's directories; file notifications (still a poll).
- **Checked by** `nix build .#checks.x86_64-linux.edit-dired` (test/dired-local.test.mts, four new tests: a file
  made and one removed by another program show at the next look with the `*` and `D` marks kept on their names
  and point on its entry, which moved down a line; no change counts 0, a write to a listed file's content is no
  change; a listing in no window follows; a directory gone leaves its listing; under the temporary directory and
  under `host.private` no listing is followed; with the mode off nothing follows, on again it does; a directory
  whose time is a minute old costs no readdir over two looks, a name made then is seen, and one made with the
  directory's time put back (the same tick) is still seen; a listing of 10000 names follows, the 10001st name is
  seen and cuts it, and the cut listing then follows no more), with `edwin-autorevert`, `edwin-typecheck`,
  `edwin-headless`, and, as editor-prims.ts reaches ex44's public edwind, `edit-conformance`, `edit-lockdown` and
  `edit-security`; and `nix build .#edwin`.

## One theme for every kind of frame (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `ui-theme-model-frames`): the light/dark choice lives in the
frame model, so every frame kind follows one setting.

- **What was wrong.** `load-theme`, `modus-themes-select`, `modus-themes-toggle` and `disable-theme` set the page's
  `data-theme`, which only the page's stylesheet read. A model frame (the terminal, the window) drew with the
  theme it found out at start (`EDWIN_THEME`, the terminal's background report, `COLORFGBG`, the window's), so
  the commands changed nothing there; and `theme-dark?` read the page alone, where the desktop host always says
  dark, so `modus-themes-toggle` and `custom-enabled-themes` were wrong in a light terminal.
- **The one resolver** is `Ed.display.themeOf(f)` (src/display.ts), used by `frameModel` for every face and
  cursor colour and by `theme-dark?` (src/extras.ts) for the selected frame. In order: the page's `data-theme`
  when it is `light` or `dark` (what the commands set and Meta keeps, or the host page's own in a browser); else,
  for a model frame, what it found out (`Ed.display.setTheme`) or its backend's `theme`; else the host's
  preference (`prefers-color-scheme` on a page). The setting stays where the page's stylesheet reads it, so a page
  frame needs nothing new; `applyTheme`'s `metricsGen` bump redraws the model frames.
- **Choices made where the package left one open:**
  - A chosen theme wins over what the terminal or the window reports, and over `EDWIN_THEME` (which only sets
    the frame's own; the fleet sets it nowhere); `auto` (`disable-theme`) gives each frame its own again.
    `ui-theme-terminal-follow` feeds the frame's own through `setTheme`, so a terminal's later report changes
    nothing while a theme is chosen. As the choice is kept (Meta), one `modus-themes-toggle` holds in later
    sessions too, until `disable-theme`.
  - A theme saved by an earlier session (Meta `theme`), which a terminal or window ignored until now, applies to
    them too from now on.
- **Differences from Emacs:** none in what reaches the frames (Emacs's `load-theme` reaches every frame too);
  Edwin has only the two Modus tinted palettes.
- **Not in it:** following the terminal's colour-scheme reports after start (`ui-theme-terminal-follow`); a theme
  per frame.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-display` (test/display.test.mts, a new test: a terminal
  frame that found out light and a window frame whose backend says light; `load-theme modus-vivendi-tinted` gives
  both dark, the terminal frame's faces equal those of a frame that found out dark itself, the window's default
  face is the dark one, `data-theme` is `dark` for the page and `theme-dark?` is #t, and native/js/term.ts draws
  the dark background and not the light one; `modus-themes-toggle` gives all of it light; `disable-theme` gives
  each frame its own again, and `theme-dark?` is the selected frame's. With `frameModel` as it was, the test
  fails), with `edwin-native`, `edwin-typecheck`, `edwin-headless`, and, as stack.ts and extras.ts load in
  ex44's public edwind, `edit-lockdown` and `edit-security`; and `nix build .#edwin`.

## A terminal frame follows the terminal's light/dark switch (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `ui-theme-terminal-follow`): terminal Edwin reads the
terminal's colour-scheme notification and switches theme.

- **The report** is the colour-scheme notification of Contour, kitty, ghostty, foot and others: native/js/term.ts's
  `enter()` sets mode 2031 (`CSI ? 2031 h`, reports sent unasked whenever the scheme changes) and asks once
  (`CSI ? 996 n`) after the background colour and before the DA1 fence; `leave()` resets it (`CSI ? 2031 l`), so a
  suspended edwin's shell gets no stray reports and the resume asks again. The decoder makes `CSI ? 997 ; 1 n` a
  `{type: 'reply', kind: 'scheme', value: 'dark'}` and `; 2 n` one with `light`; any other `?…n` is dropped.
- **native/js/main.ts** gives a scheme reply to the frame through `Ed.display.setTheme` as it does the background
  reply, so `themeOf` (src/display.ts, unchanged) and the repaint are those of `ui-theme-model-frames`.
- **Choices made where the package left one open:**
  - The later of the two reports wins; at start that is the scheme, which is asked last. After start only the
    scheme is sent unasked, so the background colour is not asked again.
  - `EDWIN_THEME` and a chosen theme (`load-theme`, `modus-themes-toggle`, kept in Meta) win over the reports, as
    they win over the background colour; `disable-theme` lets the frame follow the terminal again.
  - A terminal that does not report (or a tmux that does not pass the mode through) keeps what edwin found out at
    start: the background colour, else `COLORFGBG`, else dark.
- **Differences from Emacs:** Emacs's terminal frames do not read these reports, so here Edwin does more. Edwin's
  window frame is not in this package: it keeps the theme its
  window reported at start.
- **Not in it:** following the desktop's scheme in a window frame; asking the background colour again on a change.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-native` (test/term.test.mts: the decoder's `997;1`, `997;2`
  and dropped `?…n` replies; `enter()`/`leave()` set and reset `?2031`, and ask `?996n` after `OSC 11` and before
  DA1), and `nix build .#edwin`, whose native/tests/terminal.rs has two new tests: a frame started dark (the pty
  answers the background query dark and never the scheme query) repaints with the light palette's background after
  `CSI ? 997 ; 2 n` and with the dark one after `; 1 n`, and resets mode 2031 on leaving; with `EDWIN_THEME=dark` a
  light report draws nothing light. Also `edwin-typecheck` (core.d.ts's new reply kind) and `edwin-display`.
  Nothing here loads in edwind, so `edit-lockdown` and `edit-security` were not needed.

## The jump pulse in terminal and window frames (done)

Asked 2026-11-16 (the Emacs-to-Edwin plan, package `ui-pulse-model-frames`): the jump pulse works from the frame
model in terminal and window frames.

- **The face.** `FACES.pulse` is `{bg: 'pulse'}`, the `--pulse` token of `index.html` (light `#ffdfa0`, dark
  `#5f4f2f`), and `set-face-color! 'pulse` sets it as on the page. It is laid over the current-line face and under
  the text's own classes, the region and the matches (layer 0.5).
- **Where it goes.** `drawWindow` adds `pulse` to the row base of the line `renderBuffer` marks (`line.pulse`, the
  line of `E.pulse` in the selected window), so every row of a wrapped line and the cells after its text carry it,
  as the page's `.ln.pulse` covers the whole line element. The line number keeps its own face: on the page the
  gutter is the line's `::before`, which draws its own background over the line's.
- **Clearing** is extras.ts's, unchanged: its timer drops `E.pulse` after 350 ms and calls `Ed.render`, which
  draws the model frames again; the terminal and the window take the new model with no work of their own.
- **Choices made where the package left one open:**
  - The pulse face lies over the current-line face and under the text's own classes, the region and the matches
    (layer 0.5), as the page's line background lies under its spans.
  - The line number keeps the current-line face during a pulse, as on the page.
  - Pulse scope (decision 18, not answered): the plan's default, the selected window of the selected frame only,
    which is what the page does; the commands on `post-command-pulse` are unchanged.
  - No fade (below).
- **Differences from Emacs and the page:** Emacs's pulse fades over several steps, the page fades by a CSS
  animation of 0.45 s; a cell frame shows the face at full strength until it clears, which is what the page shows
  under `prefers-reduced-motion`. Redrawing a terminal frame for each fade step was not worth it.
- **Not in it:** a fade; a pulse in a window other than the selected one (the page does not pulse those either);
  snipe boxes, still a cell face.
- **Checked by** `nix build .#checks.x86_64-linux.edwin-display`: a new test jumps with `3G` (evil-goto-line is on
  `post-command-pulse`) in a terminal frame and in a window (gui) frame, asserts the jumped-to line's text cells and
  the cells after the text have the pulse colour, the line number keeps the current-line face and the other lines
  do not pulse, then waits 450 ms and asserts the timer redrew the frame with the pulse gone; the face-table test
  now maps `index.html`'s `.ln.pulse` (its reduced-motion rule gives the background) to `FACES.pulse`. Also
  `edwin-typecheck`. display.ts does not load in edwind's server, so `edit-lockdown` and `edit-security` were not
  needed.

## Notes into brain: the projector (done)

Asked 2026-11-10: the roam part of Edwin (nodes, links, backlinks) moves to brain, which already holds tasks,
memories and references. This step is the feed: edwind tells brain what each note file holds. Edwin's own
commands ask brain since the next step, "Nodes from brain".

- **One record per note file (`server/projector.mts`).** `POST <brain>/v1/projection` with `{path, tags, notes}`.
  A note is an entry with an Org id, the file or a heading: `{id, title, aliases, tags, parent, links}`. `parent` is
  the nearest id above it; `links` are the link names written under it (`id:…`, and scheme names such as `task:12`),
  as written, and brain resolves them. No text is sent. A file without ids sends an empty record, and so does a
  file that is gone; brain drops what the path listed before (a note goes when no path lists its id any more), and
  a rename keeps a note's identity because its id moves with it.
- **Gone means gone from disk.** A file is reported gone only when it is in neither the index nor the directory,
  and never while the index is empty. A file the index leaves out (over 4 MiB, unreadable) keeps what brain was
  told of it, and a notes directory that failed to mount deletes nothing. The cost: emptying the directory on
  purpose leaves the last notes in brain, and a file the index left out that is then deleted is reported at the
  next pass, not at once.
- **Only saved text.** A file open in a buffer with unsaved changes waits for its save (autosave is two seconds).
- **A ledger, `stateDir/projector.json`.** Path to the hash of the record brain last took. A restart sends only
  what changed while edwind was down; deleting the file resends every file that exists, which brain takes as no
  change and which also repairs brain after anything else wrote to the notes there. It does not remove the notes
  of a file that went while the ledger was lost.
- **Failures.** One request at a time. A failed one (no answer, 401, 403, 5xx) is retried after one second, then
  doubling up to five minutes, and the file it failed on goes after the others, so one file brain cannot take
  does not hold them up. A record brain refuses (400, 409, 413 with brain's own JSON error: a title that looks
  like a secret) is logged with its path and waits until the file changes; the same status from anything else
  (an error page) is a failure and is retried.
- **Tags** (brain 0.9, 2026-11-11: brain has no scopes). `brain.tags` is a list of tags brain puts on every
  note projected, beside the note's own Org tags; none by default. A record is open to every client of brain
  unless one of its tags hides it, so the notes are kept to the tokens cleared for a tag by naming that tag
  here (`["roam"]`). The list is the same for every file: no line in a file changes it.
- **Config.** `edit.json` `brain: {url, credential, tags}`; in NixOS `services.edwind.brain.{url, tokenFile,
  tags}`. A tag that is not one brain takes (a space, one of `" ( ) , :`, a first `+ - .`, over 64
  characters) is refused at start. The token is a LoadCredential file read for each request. It is not among the credentials Scheme can
  name, and the config refuses a name that is. Plain http is sent only to loopback or to an address of this
  host: the request is bound to leave from the address it goes to, which the kernel allows only for an address
  the host holds, so `http://10.100.0.2:7676` works on the host that holds that address and nowhere else. (The
  first version listed the interfaces instead, which the unit's RestrictAddressFamilies forbids.)
- **The index tells its listeners.** `Notes.onChange` is called after every change of the index. The projector
  compares the whole index with the ledger then (hashes are cached per parse), so it needs no per-file event and
  cannot miss one.

Not in it: files without an id (they are not in brain; give a file an `:ID:` and it is), file and URL links,
Syncthing's conflict copies (skipped: they carry the ids of the file they copy), and a status line for what is
owed (the log has `projector` lines: sent, refused, errors).

## Nodes from brain (done)

Asked 2026-11-10: the commands that found, linked and listed notes read an index the frame built from its own
file store, which is empty in the served browser. They ask brain now, through edwind, and what they find is
every node brain holds, not only notes. The `org-roam-*` commands and variables are gone, with no aliases:
Emacs's names for this are not kept.

- **edwind reads for the frame (`server/brain.mts`).** `brain-titles {q, kind?, limit?}` is brain's
  `GET /v1/titles` and `brain-node REF` its `GET /v1/nodes/REF` (a node id, or `scheme:value` such as
  `org-id:<id>`). The token is `brain.readCredential` (`services.edwind.brain.readTokenFile`), one brain takes
  on its reading routes only and not the projector's; no frame holds it. Without it, or with brain out of
  reach, the answer is the condition `brain-unavailable`; what brain itself refuses is `brain-refused` in
  brain's words. The log has the route and the status, never the query.
- **`brain-node-find` (`SPC n r f`, `src/brain.ts`).** The minibuffer's candidates are brain's names for the
  input: the 50 best, asked for again 120 ms after the typing rests (with nothing typed, the nodes changed
  last). An answer replaces the candidates when it is for the input still shown; a later one for older input is
  dropped. brain's answer for the input shown is listed as brain gave it (the minibuffer's own filter, which
  reads capitals and regexp characters its own way, only narrows an older answer meanwhile), and a highlight
  moved off the first candidate stays on its candidate. `RET` typed ahead of the answer takes nothing from the
  names of an earlier input: brain is asked for what was typed, and the node is the one titled exactly so,
  else brain's first. A candidate is the alias that matched, else the title, annotated with the kind and then the file of
  a note (and `→ Title` after an alias) or the tags of anything else, as Org writes them (`:a:b:`). Two nodes with one name take their kind,
  and the end of their id when the kind is shared too.
- **Opening a node.** A projected note is its file (`props.sources[0]`), visited through edwind and waited for,
  with point on the entry that holds its `:ID:`, unfolded. A note with no `props.sources` is held in brain;
  its body opens as editable Markdown (see "Notes held in brain"). Anything else is a record: `*brain: Title*`
  in `brain-mode`, read only and in Motion state, written as Org (title, kind · `:tags:` · trust, the plain
  props, the body, the links under a heading per relation), so `RET` (`brain-follow`) opens a link and `q` leaves.
- **`brain-node-insert` (`SPC n r i`, `C-c n i`).** `[[id:ORG-ID][Title]]` to a note, `[[brain:UUID][Title]]` to
  anything else; `[Title](id:ORG-ID)` and `[Title](brain:UUID)` in Markdown. A Visual selection is what is
  looked for and stays as the description. The description is on one line with `(` `)` for `[` `]`, which
  would end the link or start another: titles are anyone's who writes to brain.
- **A name brain has no node for makes a note.** Find and insert make it from `note-capture-templates` under
  `note-directory` (the notes root by default), with a new `:ID:`. Where the notes are edwind's the file is
  made through edwind (opened with create, filled, saved), so it is on disk and the projector sends it; the
  file store of a served browser is memory edwind never sees. `dailies-goto-today` and `dailies-goto-date`
  (`SPC n r d t`, `SPC n r d d`; `dailies-directory`, `dailies-capture-templates`) make a daily the same way.
- **`brain-backlinks` (`SPC n r b`, `C-c n l`).** A window on the right with what `brain-node org-id:<id>` says
  of the note at point (the nearest heading at or above point with an `:ID:` in its property drawer, else the
  file's, or the `id:` of a Markdown file's front matter): its title, `* Backlinks (n)` with a line per `linked from` link, then a
  heading per other relation. It follows point into another note 200 ms after point rests. A note brain does
  not know, and a brain that does not answer, are said in that window and not signalled, or every cursor move
  through such a note would be an error.
- **Links (`openLink` in `src/org.ts`).** `brain:UUID` opens that node. `id:ID`: `org.ts` keeps id to file
  for the buffers and the local store. Where there is no edwind, a file there with the id is followed. Where
  the notes are edwind's, an id in one of edwind's buffers that is open is followed at once, and any other is
  asked of brain as `org-id:ID`, also when a file of the frame's own machine holds it (changed 2026-11-11):
  the desktop program attached to an edwind indexes its own files too, and one of them may be a copy of a
  note, or edwind's path of a note, which is no file there. Only when brain has no such note, or cannot be
  asked, is the file there followed, and the echo area says why. `roam:Title` and a bare `[[Title]]` are the
  note whose title or alias is that text, whatever the case, as brain has it: with no brain they find nothing.
- **A note whose file is gone** (added 2026-11-11). brain has a note until the projector has read that its
  file is gone. Opening one asked edwind for the file, which made it again as an empty buffer. Edwin now asks
  edwind first whether the file is there (`fs-stat`) and says that it is not, naming the note and the file.
- **Where there is no brain** (a plain browser, an edwind with no `readCredential`, offline) the three commands
  say so in a sentence and do nothing else; `id:` links to files the frame holds and the dailies work. The directories moved with the names: new notes go to the notes root where they went to `roam/`, and
  dailies to `daily/` where they went to `roam/daily/`, as the notes are laid out on disk; a file store from
  before keeps its old files where they are.
- **What went.** `org-roam-node-find`, `-insert` and `-random`, `org-roam-buffer-toggle`, the `org-roam-backlinks`
  primitive, `org-roam-mode`, the `org-roam-dailies-*` names, and the frame's index of nodes, titles and links;
  it keeps tags and ids, which tag completion and `id:` links need. `org-roam-directory` is
  `note-directory` and `org-roam-capture-templates` is `note-capture-templates`; an init file that names the
  old ones has to be changed.

Not in it: a Markdown `[[wiki link]]` still goes to `wiki-follow-function` (the page's opener), not to brain;
a random node; or completing a link's title while typing it. A note made from a template is in brain once
the projector has sent its file, a moment after the save, so it is not a candidate before that.

## Tasks from brain (done)

Asked 2026-11-10: the tasks are brain's, so that the phone, the agents and Edwin work on one list. Edwin's
agenda was built from the TODO headlines of Org files and its capture wrote new ones into them; both are gone,
and the agenda and a new task are brain's (`brain/docs/API.md` §5), through edwind. Emacs's names are not kept.

- **edwind asks for the frame (`server/brain.mts`).** Two commands read, with the read token
  (`brain.readCredential`): `brain-agenda {from, days?}` is brain's `GET /v1/agenda` (`from` a day, `days` 1 to
  366, 7 by default) and `brain-tasks {state?, q?, tag?, limit?, offset?}` its `GET /v1/tasks`. Two write, with
  a token of their own, `brain.taskCredential` (`services.edwind.brain.taskTokenFile`, the credential
  `brain-task-token`), which brain takes on its task routes only: `brain-task-add FIELDS` is `POST /v1/tasks`
  and `brain-task-set REF FIELDS` is `PATCH /v1/tasks/REF` (`REF` a node id or `task:N`). Only a task's fields
  are passed on (`title`, `body`, `state`, `priority`, `due`, `scheduled`, `recur`, `tags`,
  `waiting_on`, and on a change `add_tags`, `remove_tags` and `base_revision`); brain checks their values, and a task is not
  deleted through edwind. A write says
  `X-Brain-Session: edwind` and is sent once. With no task token the two say `brain-unavailable` in a sentence
  and send nothing. The log has `brain-read` or `brain-write` with the route's name, the status and the time,
  never a title, a query or a token.
- **Who can write.** Every process that can open edwind's socket can call these, as it can read every note
  file: with a task token it adds, changes and closes tasks as that token's actor, under the
  tags the token is cleared for. The token is not the projector's (edwind refuses that configuration) and no
  frame holds it.
- **`brain-agenda` (`SPC m a`, `src/brain.ts`)** asks for one key. `a` is the week: the 7 days from today
  (the frame's local day), a section `Overdue` when something is, a header for each day with what is due or
  scheduled on it (`Due:`, `Scheduled:`, and the time when the value has one), then `Next`, the next actions
  with no date. `t` is every open task, under `Next`, `To do`, `Waiting`, `Hold`, `Someday`, in brain's order
  inside each, asked for 200 at a time up to 2,000 (the first line says when more follow). The buffer is
  `*Agenda*` in `brain-agenda-mode`: read only, in Motion state, in a window of its own below, or in a window
  that is there (the popup it is asked for from, else another). `q` closes a window that was made for the
  agenda and gives any other back what it showed. A task's line has `task:N`, the label, the state,
  `[#P]`, the title on one line, `:tags:` when it has any, and in the list its dates; a task whose trust is not the
  owner's (an agent made it) says `by` and who, after the tags. It is a task like any other: edwind sets no
  trust. The faces come from what the line was built from, not from reading the text
  back, so a title cannot colour itself as something else.
- **Keys there**, each on the task at point: `RET` changes it in a buffer (below) and `o` opens its record,
  read only, with its links and who wrote it; `t` sets the state (then `t n w h s d c`);
  `x` is done; `s` schedules and `d` sets when it is due (the date reader of `org-schedule`: nothing typed is
  today, a typed time is kept; `C-u s` and `C-u d` clear the date, so `C-u` is the prefix argument in this
  buffer and not a scroll); `p` sets the priority (`a b c`, space for none); `e` edits the title; `:` changes its
  tags (it reads `Tags (+a -b): `: `+a` or `a` adds the tag `a`, `-b` removes `b`, and the echo area says the
  tags the task has then; brain refuses a tag that hides and that the token is not cleared for); `a` writes a new task (below); `r` and `g r` ask again; `q` leaves. Each has a command that takes
  the value as an argument (`brain-task-state`, `-done`, `-schedule`, `-due`, `-priority`, `-title`, `-tag`), and after it, optionally, the id of a task the agenda shows: a key that reads in the minibuffer
  names the task it was pressed on, so the change is made to that one wherever point is when the answer comes.
  For a date or a priority `#f` is none; a value that is neither that nor text is an error and nothing is
  sent.
- **A change is made against the revision the line shows** (`base_revision`): brain keeps what changed in the
  task since and writes only the field that was changed here; where both changed that field brain takes this
  one and the echo area says what it replaced (`clashes`). The view is then asked for again, with point on the
  same task in every window that shows it. What brain refuses is a user error in brain's words, and nothing
  changes. A repeating task that is done moves to its next date, as brain does it, and the echo area says so.
  When the change was made and the view could not be asked for again, the echo area says both, and the agenda
  takes no further change until `r` has asked again: its lines are of revisions brain has moved on from, and
  closing a repeating task from one would move it on a second time.
- **`brain-task-capture` (`SPC o`, `a` in the agenda)** writes a task in a buffer of its own (asked
  2026-11-16: the minibuffer took a title and nothing else). The buffer is `*Task*` in `markdown-mode`, in a
  window below, in Insert state on the title:

      ---
      title: 
      state: todo
      ---

  The front matter has a field a line, named as brain names them, and the text under it is the task's body.
  It starts with the two a task always has; `priority`, `scheduled`, `due` and `tags` have a line when they
  have a value, as an Org entry has a `SCHEDULED:` line when it is scheduled (asked 2026-11-16: the empty
  lines of fields that are not needed were in the way). A key that sets one writes its line, in the order
  above, and clearing one takes the line away.
  `tags` starts with those of `brain-task-tags`, when there are any, a string of tags with spaces between (`""` by default: no
  tags, a task every client of brain can read). A Visual selection is the body, and when the note at point has
  an Org id the body ends with `[[id:ORG-ID]]`: the id alone, since a tag may hide the note's title from those
  who can read the task. The minor mode `brain-capture-mode` is on there (`brain-capture-mode-map`, ahead of
  markdown-mode's keys): `C-c C-c` adds the task (`brain-capture-finalize`) and `C-c C-k` drops it
  (`brain-capture-kill`); either kills the buffer and puts the windows back as they were. `C-c C-t` sets the
  state, `C-c ,` the priority, `C-c C-s` and `C-c C-d` when it is scheduled and due, `C-c C-q` the tags, with
  the agenda's prompts, and each writes its line (`brain-capture-state`, `-priority`, `-schedule`, `-due`,
  `-tags`, which take the value as an argument; `#f` is no date or no priority, and its line goes).
- **What is typed there is read as the keys write it.** A state in any case, a priority `a` to `c`, tags with
  spaces or commas between or as a list (`[a, b]`), and a date as brain takes one (`2026-11-20`,
  `2026-11-20T17:00`) or as `org-read-date` reads one (`fri 17:00`, `+2d`), sent as the day it names. `recur`
  and `waiting_on` are taken when a line names them. A field left empty is not sent, so brain's default
  stands. Nothing is dropped without a word: a line that is no field of a task, a field twice, a value brain
  could not take (`Line 3: Later is not a state (…)`), no title, or no front matter is a user error, and so is
  what brain refuses, in brain's words; the buffer stays as it is. The echo area says `task:N added`, the
  task's tags and its dates, and an agenda that a window shows is asked for again. One task is written at a
  time: `SPC o` while one is goes back to its buffer. `C-u` is Evil's in this buffer, so a date is cleared by
  deleting or emptying its line.
- **`brain-task-edit` (`RET` in the agenda)** changes the task at point in the same buffer (asked 2026-11-16:
  a task's text could not be changed from Edwin at all). `*Task*` starts as the task is, in Normal state on
  the title: its title, its state and the other fields it has, a line each, and
  its text below, from the row the agenda shows (brain sends a task's whole text with it). The keys and the
  reading of what is typed are those above. `C-c C-c` sends what differs from what the buffer started with
  and nothing else, against the revision the agenda showed (`base_revision`), so what changed in the task
  meanwhile is kept, and what this change replaced is said, as for the agenda's keys. A field whose line is emptied or deleted is
  cleared, and so is the text; a task keeps a title and a state (`No title`, `No state`). Tags go as those
  added and those removed, so a tag the task was given meanwhile stays. Nothing changed asks brain nothing
  (`task:N: nothing changed`), and `C-c C-k` leaves the task as it was. It is the one buffer: `RET` or `SPC o`
  while a task is written or changed goes back to it. An agenda that does not show the last change opens no
  task until `r` has asked again.
- **`brain-task-add TITLE [BODY]`** adds a task in one call, for Scheme, with the tags of `brain-task-tags`;
  as a command it reads `Task: ` in the minibuffer and takes the body from the selection and the note at
  point, as it did on `SPC o` before the buffer.
- **The agenda follows brain** (added 2026-11-11). A task changed anywhere (the CLI, a phone, an agent,
  another frame) is in an agenda that a window shows, without `r`. The frame calls `brain-tasks-follow ON`
  with true while `*Agenda*` is in a window and with false when it no longer is (looked at after each
  command), and again on every new connection. edwind follows brain's feed of changes for the clients that
  asked (`TaskFeed`, `server/brain.mts`), with the read token: one follower for all of them, started by the
  first and ended when the last one stops or disconnects, which drops the request brain holds. It takes its
  place with `GET /v1/changes?after=now` and then asks `after=CURSOR&kind=task&limit=200&wait=50`, a request
  brain answers when a task changed or after 50 s; edwind gives it 65 s. Requests start at least 1 s apart.
  When brain does not answer, the wait doubles from 1 s to 60 s; the cursor is kept through an outage or a
  5xx, so what changed meanwhile is in the first answer after it, and a refusal or an answer that is not
  brain's makes edwind take a new place. A watcher is sent `{t: 'tasks'}` when the answer has a change, and
  once after every outage: that a task changed, with no id, title or body, and not what brain said of it. The
  log has `brain-read` with `changes`, the status and the time; a failure is logged once until brain answers
  again. The command's value is whether edwind has its place in the feed; with no read token it is
  `brain-unavailable` and nothing is followed. The frame asks edwind to follow before it asks for the agenda,
  so no change falls between the two. On `tasks` it asks for the agenda again once 300 ms have passed without
  another, as `r` does: point stays on its task in every window, and the selected window and the minibuffer are
  not touched. An answer to an earlier question than the one the buffer shows is dropped. When the agenda
  cannot be asked for, the view is left as it is, the echo area says so once, and the agenda takes no change
  until it has been asked for again (by `r`, or by the next change). A change made here comes back through
  the feed too, so the agenda is asked for a second time after it. A frame that is not attached, and one whose
  edwind has no read token, follow nothing: `r` asks again.
- **What went.** The agenda built from files (`org-agenda`, `org-agenda-list`, `org-todo-list`, the
  `org-agenda-*` commands and `org-agenda-mode`, `org-agenda-files`, `org-agenda-start-on-weekday`,
  `org-deadline-warning-days`, `org-super-agenda-groups`), capture into files (`org-capture`,
  `org-capture-finalize`, `org-capture-kill`, `org-capture-templates`, `org-capture-after-finalize-hook`,
  `org-directory`), and what the frame's index kept for them: the headlines of every file with their TODO
  states and dates. The index keeps ids and tags. A headline's TODO keyword, `SCHEDULED:` and `DEADLINE:` are
  still edited in a file (`org-todo`, `org-schedule`, `org-deadline`); they are text there, not tasks.

Not in it: an agenda in no window does not follow brain: it is as brain was when it was last shown or asked
for. No task under a tag the task token is not cleared for.
Editing a task's body, repeat or `waiting_on`, deleting one, and showing closed tasks. A write
is not retried and carries no `client_id`, so a task added while the answer was lost may be added twice by
adding it again.

## Notes held in brain (done)

- **edwind writes for the frame (`server/brain.mts`).** `brain-note-add FIELDS` sends `POST /v1/nodes` with
  `kind: "note"`, `title`, `body` and `tags`. When not supplied, tags come from `services.edwind.brain.noteTags`
  (`[]` by default; this leaves the note open to all brain clients). `brain-note-set ID FIELDS` first reads
  `GET /v1/nodes/ID` to check that the record is a note without `props.sources`, then sends `PATCH /v1/nodes/ID`
  with any supplied `title`, `body` and `tags`, and a required integer `expect_revision`. No other fields are
  passed through. A refusal carries brain's words; on a revision conflict edwind reads back the current
  body if it is still a held note.
- **Who can write.** These commands use `brain.notesCredential` (`services.edwind.brain.notesTokenFile`,
  the `brain-notes-token` credential), a token for held notes, not the reader, projector or task token.
  Any process that can open edwind's socket can call them as that token's actor, under its clearance.
  Without it they answer `brain-unavailable` and send nothing. Each write says `X-Brain-Session: edwind`
  and is sent once, without logging the token, title or text. The node finder still uses the reader token.
- **Editing (`src/brain.ts`).** `M-x brain-new-note` reads a title and opens an empty Markdown buffer;
  its first `C-x C-s` or `:w` creates the note. Other saves send just the body and the revision last read
  or saved. A refused save keeps the changes. On a stale revision the current body opens read-only in
  another window; no automatic merge or overwrite. To reconcile manually, copy your edits aside, close
  the stale draft and reopen the note before applying them. The buffer visits no file: save-as, tangle
  and relative file links refuse, and grep treats it as it does other fileless buffers.

## Brain through the local command line

The daemon requests above are the legacy transport. On a standalone or locally attached
desktop, `scm/brain.scm` builds literal argv for `brain --json`; `src/brain.ts` uses its
output in the existing finder, record, backlinks, agenda and capture buffers. Note and
task bodies go on stdin. The CLI owns authentication and the service URL. The desktop's
native process worker captures both streams off the editor thread and reaps the command
on timeout. The daemon's process guard and the note projector are unchanged.

An SSH client and a browser cannot start a desktop command with daemon-supplied Scheme;
they keep using the existing static credentials. A missing default CLI on a locally
attached desktop, or explicitly setting `brain-program` to `#f`, also uses those credentials.
Auth failures and timed-out writes never fall back or retry.

The CLI has full-text search and recent records, not the title/alias completion endpoint;
it has no task offset and no resumable JSON cursor for empty change feeds. The legacy
finder, paged list and pushed agenda still provide those behaviors. On the CLI transport,
`r` refreshes the agenda. `brain-login` streams the CLI's browser sign-in output; redirects
and credentials stay with the CLI. See the README for settings and installation.

## Dired: directories as buffers (done)

Asked 2026-11-10: Emacs's dired, so directories and paths are navigated in Edwin as in Emacs, with the file
operations.

- **edwind lists and changes directories (`server/fs.mts`).** Five server commands, each taking one object:
  `fs-list {dir}` (entries with kind, size, mtime, mode and a link's target; at most 10,000), `fs-stat {path}`
  (the entry, and for a file the canonical id a frame opens it under), `fs-delete {path, recursive}`,
  `fs-copy {src, dst}` and `fs-mkdir {path}`. Renaming stays `rename-file`. They answer to the path authority
  (`server/paths.mts`): nothing in or on the refusal list is listed or touched, a change must lie inside the
  writable paths, edwind's own directories and anything that holds them are never an operand, and a link is
  removed or copied as a link, never its target. Delete is permanent; copy and rename never overwrite.
- **`src/dired.ts`** draws a listing (mode, size, date, name; directories first, dot files shown) in a read-only
  `dired-mode` buffer named after the directory, one per directory. Motion-state keys: `RET`
  open or enter, `-` up, `g r` refresh, `q` quit, `m` `u` `U` `t` marks, `d` then `x` flag and delete, `D`
  delete, `R` rename or move, `C` copy, `+` new directory, `Y` copy the path. `SPC f d` and `C-x d` ask for a
  directory, `dired-jump` (`C-x C-j`) lists the current buffer's with point on its file. A file needs one `y`
  to delete, a directory with contents a typed `yes`.
- **`find-file` reads a path.** `SPC f f` starts from the current buffer's directory and completes that
  directory's contents; `TAB` walks into the highlighted name, `//` and `/~` restart the path as in Emacs.
  A directory opens as a listing. The minibuffer gained `boundary` (`EdMiniOpts`): where the completed field of
  the input starts, here after the last `/`. Recent files stay on `SPC f r`.
- **The desktop program lists its own directories.** `host.files.tree` (`EdHostTree`) is the second backend:
  four natives (`lstat`, `rename`, `copyTree`, `removeDir`; `mkdirs` takes a mode) under a local `DiredFs` in
  `src/dired.ts` that keeps the same rules (a copy makes every name new, a rename looks first, a link stays a
  link). It has no refusal list: these are the user's files, as in Emacs. A renamed file's buffer follows it and
  keeps its line ends. Attached to edwind, the notes directory and what is under it are edwind's
  (`hooks.servedPath`, `native/js/main.ts`) and every other directory is the program's own; a rename or copy
  stays within the backend of the listing it starts from, so it does not cross to a remote edwind's machine.
  A local `find-file` still answers its buffer at once: only a directory is intercepted.
- **Not in this step:** wdired, chmod, compression, shell commands, previews, a trash, a rename across file
  systems (the system's error is shown), and `edwin DIR` on the command line.

Suites: `test/fs.test.mts`, `test/dired.test.mts`, `test/dired-local.test.mts` (check `edit-dired`), and two
terminal tests in `native/tests/terminal.rs`.

## pi agents: Edwin's AI on pi (done)

Asked 2026-11-09: pi in place of gptel, using an existing agent framework instead of Edwin's own. The model layer's
wire formats became pi-ai's (README, deviations); on top of it `server/agent.mts` runs a pi-agent-core `Agent` per
session, and `scm/pi.scm` makes any markdown note a chat with it.

- **One Scheme thread per run.** pi-agent-core runs its loop on promises, outside the Scheme threads. Each run gets a
  background thread attributed to the agent `pi:<session>` that drains the run's queue in order: text deltas, tool
  starts and ends, tool calls (the Scheme procedure runs on that thread, its result goes back to the agent) and
  confirmations. So the agent's edits, in the chat and in any buffer a tool changes, are one writer's, and every frame
  sees them stream.
- **Model calls** take a slot of the gate, run under the deadline through `fetchFor`, and log one usage line with
  caller `pi` (`Models.agentStream`).
- **Confirmation** (R12.10–R12.12, which the server lacked) is in the note, not the minibuffer: a background thread
  has no call to ask through. The question is written at the end of the chat; C-c RET allows, C-c C-k denies; a no
  becomes the tool's result ("The user declined this tool call.") and the model goes on.
- **Steering** goes through `pi-steer` (a prompt), since C-c RET while a tool waits is the yes.
- **Sessions** are the agent's messages in `stateDir/pi/NAME.json`, written after each run (tmp + rename, 0600); the
  session of a note is found again by name after a restart. `pi-model` keeps the messages and changes backend and
  tier; pi-ai turns Messages API tool blocks into chat-completions tool messages.
- **Tools from init.scm** are kept by `define-pi-tool` until the agent module is installed, then defined after the
  built-in ones, so a tool of the same name replaces a built-in.

Not done: a pi tool to open a note that no buffer shows yet (the agent greps, then reads open buffers), images in
chats, compaction of long sessions (pi-agent-core's transformContext is the hook), and the frame-side `src/ai.ts`
backends, which a later step makes a client of edwind.

## Hypernotes H1: source blocks in notes (done)

Step H1 of `docs/HYPERNOTES.md`: one block engine in edwind for Org and markdown notes (R10.8 widened to
markdown). `server/babel.mts` reads and writes block text; `scm/babel.scm` is the engine, loaded in every runtime
(markdown.scm requires it) so frames know its commands run in edwind. Suite: `test/babel.test.mts` (flake check
`edit-babel`), plus a frame case in `frame.test.mts` and the frame-less case in `markdown.test.mts`.

| Key (markdown-mode, org-mode) | Command | Does |
|---|---|---|
| `C-c C-c` (Org: through `org-ctrl-c-ctrl-c`), `C-c C-v e` | `babel-execute-src-block` | run the block at point (its lines, its `#+name:` line or its result) and store the result |
| `C-c C-v b` | `babel-execute-buffer` | run every block in order from fresh note environments; stop at the first failure |
| `C-c C-v t` | `babel-tangle` | write `tangle=` blocks to their files, relative to the note |
| `C-c C-v k`, `C-c C-v r` | `babel-remove-result`, `babel-reset-environment` | drop the result at point; empty the note's environment |

- **Syntax.** Markdown: ```` ```lang {#id k=v flag} ```` (backticks or tildes; `{.lang #id}` also names the
  language), results ```` ```result {of=id} ```` (`error` marks a failure); a result without `of=` belongs to the
  block right above it. Org: `#+name:`, `#+header:`, `#+begin_src lang :k v`, `#+RESULTS: id` followed by `:`
  lines, a `#+begin_…` block (`#+begin_error` for a failure) or a table; `#+PROPERTY: header-args[:lang]` sets
  defaults, `:session` is `env`. Both read `in=a,x=b` / `:var x=b`, `results=value|output|silent` (Org `table`
  too), `env=`, `noweb`, `noweb-ref`, `tangle`, `eval=no`, `dir`. A markdown front matter `env:` names the
  note's environment.
- **Values.** A value result is the value as `write` prints it, so it reads back exactly; a list of lists is an
  Org table. `in=` gives a block a data fence's value (json as `jsonToScheme` makes it: objects as alists with
  symbol keys, arrays as lists, null as `#f`; csv and tsv as rows with numbers converted; sexp as its datum), a
  named Org table's rows, another block's stored result (never a rerun: "run it first"), or a literal (`n=3`,
  `s="x"`). An unspecified value removes the stale result; `silent` writes nothing.
- **Note environments (the R4.15 amendment).** A scheme block's forms run with `eval` in its note environment,
  a child of the global one, named by `env=`/`:session`, else the note's file. They are not top-level forms of a
  call, so they never enter the image log or reach frames, and their definitions never reach the global
  environment. An environment lasts until edwind restarts; `babel-execute-buffer` forgets the note's
  environments first. The block runs with the note as its current buffer, as Org babel runs Emacs Lisp: Edwin's
  `newline` inserts there, `display` goes to the result.
- **Running.** Commands are server commands; a frame's `call-interactively` now sends any server command to
  edwind (R4.27; the fast path for simple specs used to call it locally). Before the code runs, the command
  passes a blocking point (`thread-yield`), so a long block does not hold the note (R4.41); a marker and the id
  find the block again to store the result. A condition (or a raised object) becomes a failed result with its
  report; quit and the frame deadline are not results. `sh`, `bash`, `zsh` blocks run through `call-process`
  in a hub PTY (R4.44) in the note's directory (`dir=` relative to it), with `in=` bindings as shell
  variables; a non-zero status is a failed result ending in `[exit N]`. `babel-define-executor` adds languages
  (the slot H1k's kernels would use).
- **Tangle** writes through the shared buffer of each file (`%babel-write-file`): the text is replaced as one
  batch and saved, so the authority's write rules apply and open frames see the new text; `tangle=yes` names the
  file after the note (`.scm`, `.sh`, …). Noweb `<<name>>` repeats the reference's line prefix and joins every
  block whose id or `noweb-ref` is `name`; a cycle or a missing name is an error.
- **Agents** run notes with `wb eval '(babel-run "notes/x.md")'` (or `(babel-run FILE ID)` for one block);
  results land in the note as C-c C-c leaves them, and autosave writes the file.
- **Not in H1:** stale marks (a `src` hash), rich results and the display layer (H1d), kernels for other
  languages (H1k), `define-handler` and cards that call the image (H2).

## Step DT4: Edwin from the flake (done)

The flake builds Edwin on its own, as Emacs ships `emacs`, `emacs --daemon` and `emacsclient`:

| Output | What |
|---|---|
| `packages.edwin` (`nix run .#edwin -- FILE`) | `bin/edwin` (terminal, `-g` window), `bin/edwinclient`, `bin/edwin-daemon`, `bin/edwind` (`nix/edwin.nix`) |
| `packages.edwind` (`nix run .#edwind -- --config F`) | edwind alone (`nix/edwind.nix`); the workbench package links it for `services.workbench.edit` |
| `nixosModules.edwin` | `programs.edwin.enable`, `.daemon.enable` (edwind as a systemd user service), `.daemon.notesDir`, `.defaultEditor` |

- **The daemon.** `edwin --daemon` starts the user's edwind in the background (`--fg-daemon` in the foreground,
  which the user service runs) on `$XDG_RUNTIME_DIR/edwin/edit.sock`. Its config is `EDWIND_CONFIG` when set,
  else one written at each start: notes in `EDWIN_NOTES_DIR` (`~/notes`), state in `~/.local/state/edwin/edwind`,
  the user's Scheme in `~/.config/edwin`, the log (background start) in `~/.local/state/edwin/edwind.log`. Since
  2026-11-15 a background start returns once the socket answers, and two starts give one edwind ("edwin --daemon
  waits", above).
- **The client.** `edwinclient` and `edwinclient -c` attach to the edwind `--socket` or `--remote` names, else
  the first that answers on `$EDWIN_SOCKET` or `$XDG_RUNTIME_DIR/edwin/edit.sock` (until 2026-10-19 also
  Workbench's `/run/workbench-edit/edit.sock`), so notes are shared between frames and with the browser. Files
  outside the notes directory stay the program's own (DT1). Until 2026-11-13 there was no separate client: every
  `edwin` attached by itself, and `--standalone` kept one apart ("edwin and edwinclient", above).
- **The build.** The prebuilt V8 (`librusty_v8` 130.0.1) is a fixed-output fetch handed to the `v8` crate as
  `RUSTY_V8_ARCHIVE`, so the build runs offline. The window's libraries (libxkbcommon, Wayland, Vulkan, libGL, X11)
  are added to the binary's RPATH, as winit and wgpu open them at run time. The check phase runs the
  pseudo-terminal suite and, since 2026-11-15, the window's tests on Xvfb and lavapipe (until then they skipped in
  the sandbox: "The window's tests in the package check", above). The flake check `edwin-module`
  evaluates a system with `programs.edwin` (the user unit, `EDITOR`); it does not boot one. Since 2026-11-15 the
  unit is active only once its socket answers ("The user unit is ready when its socket answers", above).
- **The window from Nix** needs the system's GPU drivers where wgpu looks for them: `hardware.graphics.enable` on
  NixOS (`/run/opengl-driver`); elsewhere, Nix's Mesa through `VK_ICD_FILENAMES` or nixGL.

## Step DT2: `edwin --gui`, a window (done)

`edwin -g FILE` (or `--gui`) opens Edwin in a window of its own on the Linux desktop. It is the same program, the
same core and the same model frame as `edwin -nw`; only the backend differs. The terminal stays the default, so
`$EDITOR=edwin` in a terminal is unchanged; `EDITOR="edwin -g"` gives a window that blocks until it closes, as
`gvim -f` does. Without a display, or without the system libraries the window needs, `edwin -g` says why and runs
in the terminal; with no terminal either it exits with status 1.

- **The window.** Rust opens it (winit 0.30, X11 and Wayland) before V8 starts. Each redisplay `native/js/gui.ts`
  hands the model (DT0's format) to Rust as JSON; `src/gui/` draws it with wgpu (Vulkan, else GL) as one instanced
  pass of rectangles and glyphs from an atlas, the glyphs shaped and rasterized by cosmic-text. Text sits on the
  model's cell grid: the cell is the font's advance wide and 1.5 times its size high (the page's line height,
  `EDWIN_LINE_HEIGHT`). The font is `EDWIN_FONT` ("Iosevka 12", "Iosevka" or "12"), else the first of JetBrains Mono
  (the page's), its Nerd Font build, DejaVu Sans Mono and Liberation Mono, at 10.5 points; characters the font lacks
  fall back to the system's fonts (CJK, emoji in colour). `--geometry=COLSxROWS` sets the first size (100x36).
- **Cursor motion.** Within a pane the cursor eases between cells and shapes in 80 ms. Long jumps leave a short
  trailing stretch; one- or two-cell Insert steps snap. Switching panes, changing the grid, and leaving the
  editor for the minibuffer snap to the new cursor. Only the native window animates. In `init.scm`,
  `(define gui-motion #f)` disables all motion and `(define gui-cursor-duration 0)` disables just the cursor
  (durations are in milliseconds, capped at 1000). The window registers the defaults before loading user init.
  Windows reads the system preference at launch; GNOME checks `gsettings` in the background and ignores
  answers that take more than 100 ms.
  **Scroll** slides pane text and gutters over 100 ms, capped at one pane for a distant jump. Modelines,
  dividers and the minibuffer stay still. Reflow, edits and completion popups snap the viewport.
  `(define gui-scroll-duration 0)` disables just scrolling. **Selection** backgrounds fade in and out in
  60 ms (`gui-selection-duration`), and focus transfers between split modelines in 100 ms
  (`gui-focus-duration`). Selection fades out only if the buffer and viewport still match.
  There is no yank highlight. To dump timed frames through the existing offscreen renderer, run from `native/`:
  `EDWIN_TEST_MOTION_DUMP=/tmp/edwin-frames cargo test --release --bin edwin motion_draws -- --nocapture`.
- **Events.** Keys arrive as the page's keydown does (key, code, modifiers) and are named by the core's own
  `Ed.keyName`, so a key means in the window what it means on the page. An input method's preedit is drawn at the
  cursor and its commit inserted as typed text. Mouse, wheel, focus and resize are `Ed.display.input` events, as in
  the terminal. Kills and yanks go to the system clipboard; `C-S-v` pastes from it. The close button runs
  `save-buffers-kill-terminal` (it asks about changed files); a file dropped on the window is visited. The title is
  the buffer's name; the bell asks for attention when the window is not focused; `C-z` iconifies.
- **One loop.** The window's events, edwind's socket and signals share one thread: winit's loop is pumped with the
  next timer as its timeout, and a helper thread wakes it when a descriptor becomes readable.

The parity checklist against the browser frame (DT2's gate), each item with how it was checked:

| Browser frame | Window | Checked by |
|---|---|---|
| Faces: fg, bg, bold, italic, underline, strike, box | yes | `a_model_draws_its_faces_text_and_cursor` (offscreen render of a model dumped from the core) |
| Wide characters, combining marks, emoji | yes | `wide_characters_and_combining_marks_take_their_cells`; screenshot |
| Splits, dividers, a modeline per window, active and inactive | yes | the dumped model (a vertical split); screenshot of `C-x 2` |
| Minibuffer, echo area, multi-line prompts | yes | screenshot of the close button's save prompt |
| Vertico (`M-x`), Corfu (completion at point) | yes | screenshots |
| Cursor per Evil state (box, bar, hbar, half); hollow when unfocused and in other windows | yes | offscreen render (bar); screenshots |
| Region and Visual selection | yes | screenshot of a mouse drag |
| Presence cursors with the writer's name (edwind) | yes | `another_writer_is_a_bar_and_a_name_tag` |
| Keys named as on the page, `C-`, `M-`, Shift | yes | `native.test.mts` (gui.ts); `keys_and_clicks_edit_and_wq_leaves_zero` (xdotool on Xvfb) |
| Mouse: click, drag, wheel | yes | the same test (click); by hand (drag, wheel) |
| Clipboard both ways | yes | by hand, with xclip |
| Resize; HiDPI | yes | by hand (`xdotool windowsize`; `WINIT_X11_SCALE_FACTOR=2`) |
| Leaving: `:wq`, `:q!`, the close button asks about changes | yes | `keys_and_clicks_edit_and_wq_leaves_zero`, `the_close_button_asks_about_changes` |
| Input methods | drawn and inserted | not checked against a real input method (none in the test machine) |
| Wayland | built | only X11 was run (Xvfb) |

The latency budget, fixed for DT2: from a key's arrival in the window to the frame's present, on a 200x50 window of
source text, **p50 at most 10 ms and p99 at most 25 ms** on Mesa's software renderer (lavapipe), the slowest GPU
the window will meet. `cargo test --release -- --ignored latency` measures it (`EDWIN_GUI_LATENCY_LOG=FILE` logs
each key in microseconds). Measured on 2026-10-17 (121 keys: moving, typing, `C-d`): p50 8.3 ms, p99 17.4 ms. Of
one key: the command, redisplay and the model as JSON 2 to 4 ms; parsing 0.1 ms; building the scene 1 to 2 ms; the
software renderer's present 3 to 4 ms (a hardware GPU removes most of that). The compositor's frame comes after.

Build and test: `cargo build --release` builds the window in (the `gui` feature; `--no-default-features` builds the
terminal program alone). It needs, at run time, libxkbcommon, and on X11 libX11, libX11-xcb and libxkbcommon-x11
(winit loads them; `edwin -g` checks for them first), a Vulkan or GL driver, and fontconfig's fonts. `cargo test
--release` runs the window's tests on their own Xvfb when `Xvfb` and `xdotool` are installed, and skips them
otherwise (with `EDWIN_TEST_REQUIRE_GUI` set, as the package's check sets it, a skip fails). The binary is 48.6 MB (37.6 without the window). The window opens in about 100 ms on the software
renderer before the snapshot restores, so the first frame is drawn at about 146 ms (40 ms in a terminal).

Not in DT2: ligatures (each cell is shaped alone, as the grid needs), proportional fonts, the pulse animation,
images, a menubar, opening the window while the snapshot restores, and Nix packaging (DT4, above).

## Step DT1: `edwin` in a terminal (done)

`edwin [-nw] [-R] [+LINE] [FILE]...` is Edwin as a terminal program, meant to stand
in for Vim or Neovim, `$EDITOR` included. `native` is a Rust crate (its own Cargo workspace, so V8 stays out
of the Workbench crates and their Nix build) that embeds V8 (the `v8` crate, 130.0.1, prebuilt) and carries every
source it runs: the unchanged core in `src/`, the shipped Scheme in `scm/`, and `native/js/`. Rust is only the
floor: files, `/dev/tty` in raw mode, signals through a self-pipe, edwind's socket and one `poll(2)` loop. Edwin is
a model frame (DT0) drawn by `native/js/term.ts`.

Build and run (the prebuilt V8 is downloaded by the `v8` crate's build script, or named by `RUSTY_V8_ARCHIVE`; `nix build .#edwin` does it all, see DT4):

    cd native && cargo build --release && ./target/release/edwin FILE
    cargo test --release        # the pseudo-terminal suite (the edwind case needs node)

- **Vim's contract.** `:q` on the last window ends the program, refusing with E37 or E162 while a file has unsaved
  changes; `:q!`, `ZQ` and `:qa!` drop them. `:wq`, `:x`, `ZZ`, `:wqa` save first. `:cq` exits with status 1 (or
  its argument) and saves nothing, so `git commit` aborts. `C-x C-c` asks about each changed file (y, n, !, q),
  then confirms leaving with changes. In a split, `:q` closes the window, as before. The program blocks until it
  ends, so `git`, `sudoedit` and anything else that runs `$EDITOR` work. `+LINE` starts on a line (`+` alone: the
  last; `+LINE:COL` on a character of it, above); `-` edits standard input (`git diff | edwin -`), the terminal being `/dev/tty`. Files the editor is handed by git (`COMMIT_EDITMSG`, `git-rebase-todo`...) start at the top
  (`save-place-ignore-files-regexp`).
- **Files are the disk's.** The host has a file system (`host.files`): the core's `Store` reads and writes paths,
  relative to the directory `edwin` started in, `~` expanded. A buffer's file is the absolute path; it is shown and
  completed by its label (relative under the working directory, `~/...` under home). Saves are atomic (a temporary
  file beside it, the old mode, fsync, rename), except a symlink, a file with other hard links, or one in a
  directory we cannot create files in, which are written in place. CRLF line ends and a byte order mark are kept.
  A saved file ends in a newline (`require-final-newline`, which the program sets and `init.scm` may unset). A file
  that is not UTF-8 is refused. recentf, savehist, save-place and prescient are one JSON file in
  `~/.local/state/edwin/`; the user's Scheme is `~/.config/edwin/init.scm` and `~/.config/edwin/lisp/`.
- **The terminal.** The alternate screen, no autowrap, synchronized output, rows redrawn only when they changed.
  Truecolor when `COLORTERM` or `TERM` says so, else the nearest of the 256 colours, else of the 16
  (`EDWIN_COLOR=truecolor|256|16` overrides). The cursor is the terminal's own, its shape per Evil state (DECSCUSR:
  block, bar, underline) and its colour by OSC 12. The theme follows the background colour the terminal reports
  (OSC 11), else `COLORFGBG`, else dark (`EDWIN_THEME=dark|light` overrides); `EDWIN_DEFAULT_COLORS=1` draws the
  default face in the terminal's own colours. Kills and yanks go to the system clipboard by OSC 52, which reaches it
  over SSH too (`EDWIN_OSC52=0` stops it). Mouse (SGR 1006): a click sets point and selects a window, a drag marks
  a region, the wheel scrolls three lines. Bracketed paste arrives as one insertion; focus events change the cursor.
  The kitty keyboard protocol's first level is asked for, so ESC, `C-i` and `M-` keys are unambiguous where the
  terminal has it; elsewhere a lone ESC waits 25 ms for the rest of a sequence (`EDWIN_ESC_MS`).
- **Signals.** `C-z` suspends in Vim's states (Normal, Motion, Visual, Insert) and `C-x C-z` in every state.
  Edwin writes nothing after returning to the main screen; `fg` re-enters the alternate screen and redraws it
  in full. A resize redraws. On `SIGHUP` (including terminal hangup) or `SIGTERM`, Edwin rescues changed files to
  `~/.local/state/edwin/rescue/` and attempts the same terminal restoration as on quit, even if the tty is gone.
- **Startup.** `build.rs` runs `native/js/boot.ts` (the host, the core, `Ed.boot` with the shipped Scheme, the
  terminal key settings) in a V8 snapshot creator and the binary carries the heap; a start restores it and runs
  `main.ts` for the process (arguments, terminal, directories, storage, then the user's `init.scm`). First draw of a
  200×50 terminal: 155 ms without the snapshot (75 compiling the core, 77 evaluating the Scheme), 40 ms with it
  (`EDWIN_TRACE=1` logs the steps, `EDWIN_NO_SNAPSHOT=1` starts cold). The binary is 37.6 MB: V8, the 5.2 MB
  snapshot and ICU's data (for `\p{...}` in regular expressions).
- **edwind.** A frame attached to an edwind (`edwinclient` since 2026-11-13; until then any `edwin` that found one
  answering) boots served (`Ed.bootServed`), so its image, commands and user init are edwind's. Notes under
  edwind's notes directory are opened through edwind, shared with the browser's frames; every other file stays the
  program's own, so a commit message never needs edwind's write permission. Quitting waits (up to 5 s) until edwind has acknowledged every
  edit. An attached start is cold (the snapshot holds a standalone boot).

Core changes for DT1: `host.files` behind `Store` (and shipped config never read from the working directory);
`kill-emacs`, `suspend-frame`, `can-kill-emacs?`, `display-graphic-p`, `modified-file-buffers` and a JS
`save-buffers-kill-terminal` (the page's still say how to leave); `Ed.display.input(f, ev)`, the input half of the
display seam (keys, paste, focus, mouse, resize in cell terms, as the page's frame wiring does it); `Ed.boot({
deferUserInit})` with `Ed.loadUserInit()` and `hooks.beforeUserInit`; `Ed.reloadPersistent()` (stack.ts's tables,
read again once the program's storage is open); `require-final-newline`; and in `evil.scm` `:cq`, `:wqa`/`:xa`
saving before they quit, and `:q`/`:qa` ending the program where the host can.

Not in DT1: worker threads (jobs run on the main thread, as on a page without workers), the AI commands (no
`fetch` in the program yet), editing files that are not UTF-8, Vim's swap files, the
GUI (DT2), and Nix packaging of the binary (DT4: the prebuilt V8 must come from a fixed-output fetch).

## Step DT0: the display seam (done)

DT0 is the first step of desktop Edwin (the doc "Edwin on the Linux desktop", decided 2026-10-16: build through the
GUI, DT0 then DT1 `edwin -nw` then DT2). A Rust shell will embed V8, run these same files and draw a terminal or a
native window. For that the core must be able to draw a frame that is not a page. DT0 adds that and changes nothing
on the page.

- **Model frames.** `Ed.makeFrame(null, {backend, buffer, kind, theme})` makes a frame with no root element. The
  backend has `size()` → `{cols, rows}`, `draw(model)` and optionally `bell()`. Each redisplay `src/display.ts`
  lays the frame out on that cell grid and calls `draw` with plain data (rows of styled segments, a face table, the
  cursor and its shape, the window rectangles; the header of `display.ts` has the format). `Ed.display.posAt(f, x, y)`
  maps a cell back to a buffer position, the modeline or the echo area, for mouse input. `Ed.display.setTheme` and
  `Ed.display.redraw` are for the backend's theme and size changes.
- **Styled runs.** `renderBuffer(b, {runs: true, html: false})` gives each line its text and its spans as data
  (`{s, e, cls}`, plus the cursor, avy labels, fold ellipsis and end-of-line region). The html of the page is byte
  for byte what it was (a golden corpus of 54 renders was compared before and after, and the suite checks runs against html).
- **Shared logic.** The page and the model now share `windowState`, `scrollStart`, `modelineFields`, `miniView`
  and `echoView` in `editor-core.ts`, so scrolling, the modeline, the minibuffer and the echo area cannot drift
  apart. `evil-ex.ts` gives the which-key bindings as data (`prefixItems`) besides the html, and `stack.ts` says
  when they wait (`prefixWait`).
- **Faces as data.** `FACES` maps every class the renderer, Org and markdown-mode emit, and the modeline and echo
  parts, to a spec in palette tokens with the page's fallback chains. `PALETTE` holds `index.html`'s light and dark
  values. A token set with `set-face-color!` wins, as on the page. `display.test.mts` parses `index.html`, the
  markdown-mode and the Org stylesheets and fails when a face and its rule disagree, or when a class has no face.

Choices made in DT0:

- The cursor is not painted into the cells. The model reports it with its shape (box, bar, hbar, half, hollow) and
  the Evil state's colour, so a terminal can use its own cursor.
- Lines wrap as the page wraps them (after the last space that fits, else anywhere), tabs stop every 8 columns,
  control characters show as `^X`, and East Asian wide characters and emoji take two cells. Truncated lines scroll
  the whole window sideways, as the page's view does.
- Windows share the room equally, as the page's flex layout does. Side-by-side windows get a one-cell divider. The
  echo area takes at most half the rows. The line-number gutter is the widest number plus one cell.
- The completion popup has a border on the page; in cells it has the menu background instead.
- Fixed on the page too: with two or more terms in the minibuffer, only the last term was marked in the candidates
  and the label was escaped twice. Every term is marked now.

Not in DT0 (each is a later step or a known gap): the menubar of a console frame, the pulse animation, markdown block
references drawn as their resolved text (a DOM pass in `markdown.ts`), screen-line motion (`gj`/`gk` in
visual-line-mode falls back to buffer lines in a model frame), and per-character pixel metrics for proportional
fonts (DT2 decides).

## Step AS1: agent sessions in Edwin (done)

Issue #7: Edwin is the complete text interface to the hub's agents and to the sessions harnesses report.
Workbench keeps no second transcript or composer. The HTTP API of Workbench DESIGN §3.8 is the authority;
Edwin never starts or speaks ACP to an agent itself.

**State of the work.** All four original stages, the phone addition and review hardening (AS1.15–20)
are complete. All twelve findings have fixes and regression coverage: incarnation-bound actions/drafts;
bounded incremental replay; serialized/coalesced publication; GET retry/reset/pending reconciliation;
and view/stream teardown. Acknowledged and possibly-sent draft destinations stay excluded across daemon restarts.
Feature gate at `73cef87`: agent 67/67, all three TypeScript projects, native 31 passed with one existing ignored test.
A standalone served frame exercised folds, an external prompt, global permission, off-tail/undo preservation,
cross-publication token redaction and replacement rejection. Measurements and API limitations are below.
No real credential, external network or existing service was used. Earlier baseline records remain;
this review does not claim another full Node run or physical native GUI exercise.
`tools/agent-live.mts` now provides standalone GET-only live-hub inspection, checked against the stub;
it is statically typechecked but never run by a suite.
The owner’s real-hub inspection opened 28,683 events in 493 ms and exposed presentation defects.
The AS1.21–25 rendering follow-up is complete: messages stay open, bookkeeping lives in control state,
current plans/tools keep their visible start order, and the list is bounded/aligned with an exited toggle.
AS-C19/C20 fixtures and a served-frame/CLI smoke cover the real shapes; the directed list suite passes
24/24 and all three TypeScript projects pass. Evidence and API limitations are recorded below.

### Requirements

| Requirement | Contract |
|---|---|
| AS1.1 | edwind owns the HTTP connection and all shared session text. `agentHub: {url, tokenFile}` in edit.json configures it. Require HTTPS except on loopback, or when the operator explicitly sets `allowCleartext: true` **only for an encrypted private network**. Never follow redirects. Reject URL credentials, invalid session IDs, non-integer/unsafe/negative cursors and any destination outside the configured origin and `/v1/` prefix before sending credentials. |
| AS1.2 | Read the bearer token only from its configured file, protect that file through the path authority, and never expose it in buffers, diagnostics, errors, logs or argv. Redact remote responses as well as transport errors. Mutations are not retried: a lost reply may already have acted. |
| AS1.3 | `*Agent Sessions*` lists hub and observed sessions, including state, harness, model, host, project/directory, activity and waiting status. Waiting rows sort first. SSE snapshots replace stale registries; reconnect takes a fresh snapshot, and an outage is visible. Open, start (agent/host/directory), cancel and remove are commands. Only explicit start or revive may run anything. |
| AS1.4 | `*Agent: SID*` is a read-only Markdown-style transcript, shared as `name:*Agent: SID*`. Observed-only records use `*Agent Observed: ID*` and explicitly cannot be steered. All record fields and available tail are inspectable. Closing a frame/buffer never cancels or removes a session. |
| AS1.5 | Journal replay uses epoch plus seq, skips duplicates, handles reset and pinned pending requests, and follows changed headSeq through `events?since=N`. Structure is editor metadata, not Markdown parsing. Prompts and user/assistant messages start open regardless of length; thoughts, tools, their output and diffs start folded to one line. Only current plans are presented, open. Prompt navigation is unaffected by headings or fences inside a prompt. |
| AS1.6 | Streaming uses sequenced edits without undo groups; point and window positions away from the changed end stay put. Scrollback retains at most 32,768 events. On overflow it drops the oldest batch, marks the last dropped sequence visibly and in metadata, and rebuilds spans from the retained tail. Eviction checkpoints the latest steering values and keeps unanswered request details separate from scrollback; old pins can arrive again at the same epoch and head. Each transcript allows at most 32,768 pins outside scrollback and 32,768 entries in an authoritative pending snapshot. Exceeding either limit clears the local transcript and reports an error rather than offering a partial or stale pending list. Reopening reconstructs from the hub journal subject to the same bounds. |
| AS1.7 | Transcript commands unfold, visit a tool's file and line, show its diffs, recall an immutable earlier prompt into a new draft, prompt quickly, cancel, revive, set mode and set a config option (`POST /config {id,value}`). Report 404/405/501 from config as unsupported by this hub. |
| AS1.8 | Pending permissions and elicitations are announced to frames and reachable globally. The picker and details retain sid/createdAt/req; the answer also retains the displayed request's `requestKey`. Permission details show session, incarnation, request, tool and input before offered outcomes. Form elicitation supports string, number, boolean and string-array values; URLs are shown in full and never auto-opened. Edwin refuses stale/replaced/resolved replies at its pre-send check. |
| AS1.9 | Compose in an ordinary shared Markdown buffer with a prompt minor mode: `C-c C-c` sends when steering is enabled, `C-c C-k` abandons the view, retaining the draft. Drafts survive buffer kills and daemon restart; their destinations persist as `{sid,epoch:createdAt}`. Persist a new draft's editor-journal index before exposing it, so acknowledged edits remain discoverable after a crash even if its Markdown write fails. Earlier prompts stay read-only. Only unsent and definitively refused destinations remain eligible in a multi-send. |
| AS1.10 | Attach files as ACP resource links or embedded resources; attach regions and buffers as embedded resources, not pasted text. Preview is the exact JSON blocks and destinations that send uses. Persist attachments with the draft; named prompts can be saved, listed and reused, and one draft can target several sessions. |
| AS1.11 | Any attached terminal/browser/card may open `name:*Agent: SID*` after `agent-session-open SID`; that command returns its canonical buffer id. Browser `Ed.sync.open(id)` and `Ed.setWindowBuffer(buffer)` show it; terminal `edwinclient -e '(agent-session-open "SID")'` materialises it and a frame visits its returned name (or runs `M-x agent-session-open`). No second page-side API token. |
| AS1.12 | A host page needs no Ctrl/Meta keys or Edwin minibuffer. Every transcript presentation action and every session mutation is a named command with explicit buffer/session arguments, through `Ed.agentSessions.rpc`. Presentation stays local; journal reads and mutations stay daemon-owned. Host text-field prompts use the direct text endpoint without creating a draft buffer. |
| AS1.13 | A host can read a session buffer's pending requests, offered outcomes/forms/URLs, incarnation, state, mode and config options, and subscribe to changes. Reply with the req, epoch and requestKey captured when the control was drawn. If Edwin sees a stale incarnation, changed question or no-longer-pending request before sending, it refuses the answer; refresh and review. This check is not atomic with hub acceptance. |
| AS1.14 | Browser taps use the existing frame input route: a tap places point, tapping the rendered fold marker or double-tapping a foldable transcript line toggles its structural fold. Touch scrolling never places/clamps point or becomes a tap, and retains tail-follow eligibility. No agent-only gesture listeners or second renderer. |
| AS1.15 | Every action based on displayed hub-session data carries sid and the shown `createdAt` (called `epoch` on Edwin's wire). Detail/answer, tool location/seq, recall, quick text, mode/config/cancel/remove/revive and durable targets reject a mismatch with “session was replaced”. A legacy SID-only draft is unbound and requires explicit retargeting; it never silently binds after restart. |
| AS1.16 | A response body is at most **32 MiB** and an SSE event, including an unfinished line, at most **1 MiB**, counted as UTF-8 bytes. Abort and visibly report overflow. One rendered journal event contributes at most **1,048,576 UTF-16 code units**, shared by heading, summary, text, JSON and diff; clipping is visibly marked and an incomplete diff is not offered as complete. Preserve surrogate pairs. No disk-backed history store. At most four journal GETs run concurrently, with at most 64 more waiting; excess readers get a queue-limit error. |
| AS1.17 | Redact assembled text before offsets are materialized, preserving UTF-16 length. Cache immutable event/block presentation; active message updates publish only the new suffix (plus any changed redaction overlap), not their growing old body. Per-buffer text-plus-metadata publications are serialized and list redraws coalesce. |
| AS1.18 | Before each draft POST, atomically move its `{sid,epoch}` from the sendable list to “possibly sent”; do not POST if this write fails. Replace that marker with an acknowledgement on success. Neither state can be retargeted for this draft, even after restart. A definite client-error refusal (e.g. busy) restores the destination for manual retry. |
| AS1.19 | Retain a failed open transcript's desired journal head and retry GETs at 250 ms exponential backoff, capped at 5 s. A head decrease also reconciles journal and model facts. Only a same-incarnation, same-head authoritative pending snapshot can retire a request missing a resolution: show “no longer pending; resolution unavailable”, with no invented outcome or actionable stale request. A late matching summary must reconcile too. |
| AS1.20 | Killing a list/transcript/reported buffer disables view-specific following, releases its replay/presentation state and prevents in-flight publications from recreating it. A view generation invalidates queued work; departed-session facts and announcement identities are pruned. Closing a view never steers its agent. Destroy rejected SSE responses/requests immediately; track and destroy every stream attempt at shutdown. |
| AS1.21 | Bookkeeping is state, not conversation: initialization/session, usage, session-info, mode/config and available-command updates produce no transcript block. Latest main-session usage/session info are exposed beside mode/config through the buffer and host state. Invisible bookkeeping does not split matching message chunks. A turn ends with one quiet line naming its stop reason; turn errors name their code and message. Unknown event/update kinds get one folded line naming the kind, with their JSON inside. |
| AS1.22 | Generated headings are human Markdown: tool title first, a short status marker and optional location, no journal sequence numbers. Sequence/request/tool identities remain structural metadata. A tool update whose start was not replayed uses its kind or “tool” and says its start was not replayed, never its opaque call ID as a title. |
| AS1.23 | Tool commands occupy their own fenced line with output below; distinct tool content blocks cannot join a command to its output. Current tool status and all supplied outputs/diffs remain inspectable. Tools keep their original start position across updates; the current plan occupies its latest update’s position, not a superseded plan’s position. |
| AS1.24 | A hub-truncated replay starts with one plain line saying earlier history is unavailable from the hub and that the transcript starts at event N. Detailed gap/from/head data stays in metadata. No backward-pagination workaround is invented. |
| AS1.25 | The sessions list collapses whitespace to one line per cell, caps long cells with an ellipsis, and pads each column to its widest capped value/header. Empty WAIT/model cells retain their columns; absent or literal `unknown` models are blank. Waiting sessions sort first, then other live sessions, then exited sessions; show five exited sessions before a named, keyboard/host-callable expansion toggle. Full identities and values remain metadata, and non-session lines cannot target a session action. |

### Data flow and buffer model

`edit.json / init.scm -> edwind agent client -> authenticated HTTP /v1`.
`/stream -> one current registry -> coalesced shared sessions list`; a changed headSeq (up or down),
incarnation or pending identity schedules a single-flight journal read for that open transcript.
Failed GET catch-up remains dirty and retries; mutations never do. Reconnection replaces registry snapshots
and catches up open transcripts. The stream contains summaries, not journal events.
`journal -> typed event fold -> text + spans -> sequencer -> edit.sock -> every frame`.

The hub's journal remains the only session record. Derived transcripts are special buffers, not files and
not another authoritative journal. Spans carry seq, kind, start/end, fold bounds, tool identity, locations,
diff ranges and prompt identities; frames receive the structure beside the text with its buffer version.
Original prompt blocks stay in the daemon's replay object and recall fetches them by seq, avoiding unbounded
metadata copies. Fold choices are buffer-local within each frame runtime, as Edwin's existing folding is;
separate attached clients choose independently. Markdown is fontification only, never the
source of command targets. An event containing fences or headings cannot manufacture a prompt/tool span.
Whole transcript buffers are read-only, so partial read-only spans are unnecessary. Existing sequenced edits,
markers, metadata, folds and Markdown fontification are reused; missing seams are added, not a second renderer.
The bounded in-memory journal retains the latest events. The text is their human presentation, not a JSON
dump: bookkeeping is projected into controls; superseded plans remain journal events but do not render.
Tool/message/request spans carry their identities even though headings omit sequence numbers.
The current plan is anchored at its latest update, while a tool keeps its original start across updates.
List metadata maps explicit physical line numbers to full session identities rather than parsing padded
or clipped text; its exited-session group line is not an actionable session.
Column caps in frame cells are SESSION 18, WAIT 4, STATE 10, HARNESS 12, MODEL 20,
HOST 16, PROJECT 24 and ACTIVITY 48. Truncation and padding reuse Edwin's display character widths,
including wide/combining Unicode; display clipping never changes the full structural identity.
History-only reconnects now include current structural metadata. Large live changes publish bounded
sequenced chunks, yielding between them rather than overflowing a frame's outbound queue. A pre-kill
buffer hook can veto teardown when draft persistence fails, preserving the acknowledged journal.
The client bounds ingress before concatenating/parsing a complete body or SSE event (AS1.16).
Per-event text is capped visibly during rendering, not silently omitted; the hub journal remains untouched.
The HTTP request deadline is 45 seconds; the stream has 40 seconds to send its initial `ready` before
it is closed. Bytes and SSE heartbeats do not extend either deadline. Each registry (hub, observed,
pending announcements) holds at most 1,024 records; an overflowing stream disconnects with a fixed reason.
Reconnect starts at 250 ms and doubles with ±25% jitter, never exceeding 5 s; five seconds ready resets
the delay. Disagreement between the registry epoch and journal epoch gets three immediate reads in
list facts or transcript replay, followed by 250 ms exponential backoff capped at 5 s.
Immutable rendered blocks/fragments are reused. Growing assistant/thought/user messages render only new
fragments and recheck at most token-length-minus-one old characters for cross-chunk redaction, before
computing the suffix patch. Whole-buffer publication is serialized, including explicit list opens; at most
one superseding list redraw waits behind an active redraw. View generations reject post-kill work.

Measured before this rendering follow-up (with the old long-message folding policy), in the final full run:
8,192 events / 25,141,248 content bytes replayed and
rendered in 18.36 ms in the pure journal fold (5 visible folded lines). A real daemon + frame opened
1,201 events with 1,200 tool folds in 165.3 ms; after live updates including 3 MiB of raw tool output it held
1,205 events / 9,998,712 rendered bytes without reconnect. Off-tail point stayed put and no undo group
was added. These are observed runs, not latency guarantees.

Drafts are ordinary editable daemon buffers backed by private state files, with an adjacent durable record of
`{sid,epoch}` destinations and content blocks. Preview shows those exact pairs. Sending flushes pending
edits, takes the preview snapshot and checks each incarnation again immediately before its POST.
A lost reply or crash during delivery leaves that destination marked “possibly sent” in the recovered
draft, separately from sendable destinations. Check the session journal before composing a new draft;
neither another Send nor an explicit retarget can repeat that delivery from the original draft.
Named prompts are private state records, not edits to old journal events. Resource paths pass the existing file
authority; a remote-host file is not silently read from edwind's host. Resource links identify the agent-side
file; embedding reads an explicitly chosen Edwin-side file/buffer/region.

### Commands and keys

`agentHub.steer` is a boolean, default `false`. In this mode lists and transcripts are read-only;
clients can still compose, save, recall and preview drafts. No hub mutation command or binding is
installed. With `agentHub.steer: true`, **every client admitted to the daemon can steer**, whether a
frame, host page or terminal. An admitted client can already edit the user's files through the daemon.
**Keep steering off until the hub atomically checks the request version and session incarnation at acceptance.**
Edwin compares a permission or elicitation answer with the request the user saw before sending. The
hub does not verify the displayed request on acceptance: a replaced question can receive the old answer.

`M-x agent-sessions`, `agent-session-open`, `agent-session-start`, `agent-session-cancel`,
`agent-session-remove`, `agent-session-revive`, `agent-session-mode`, `agent-session-config`,
`agent-prompt-compose`, `agent-session-quick-prompt`, `agent-session-answer` (global),
`agent-prompt-preview`, `agent-prompt-send`, `agent-prompt-abandon`, `agent-prompt-targets`,
`agent-prompt-attach-file`, `agent-prompt-attach-buffer`, `agent-prompt-attach-region`,
`agent-prompt-save`, `agent-prompt-load`, `agent-session-recall`.

Sessions list, Motion state: `RET` open, `g r`/`r` refresh, `a` start, `c` cancel, `D` remove (confirm),
`p` compose, `!` answer pending, `e` toggle extra exited sessions (`TAB` on its group line), `q` quit.
Host pages call `await Ed.agentSessions.rpc('agent-sessions-toggle-exited')` and receive the canonical
list buffer id; this changes presentation only, never a hub session. Transcript, Motion state: `TAB` fold, `] ]`/`[ [` next/previous
prompt, `RET` visit tool location, `d` diff, `p` compose, `P` quick prompt, `R` recall, `c` cancel,
`!` answer, `m` mode, `o` config option, `v` revive, `g r` refresh, `q` quit. Prompt minor mode takes
precedence over Markdown: `C-c C-c` send, `C-c C-k` abandon, `C-c C-p` preview. Other prompt-engineering
commands are available through M-x, with ordinary editing and completion throughout.
Global `C-c a !` answers pending work and `C-c a p` composes from any buffer (with session completion).

For an already attached page/card, materialise via the shared command, then address a particular frame:

```js
const id = await Ed.agentSessions.rpc('agent-session-open', ['SID']);
const buffer = await Ed.sync.open(id); // name:*Agent: SID*
frame.showBuffer(buffer);             // existing card/frame
// Or create a new browser frame:
const newFrame = Ed.makeFrame(rootElement, { buffer });
```

`Ed.agentSessions.open('SID')` is the selected-frame shortcut. In a terminal, start an ordinary
`edwinclient -t --socket /path/to/edit.sock` frame and run `M-x agent-session-open RET SID RET`.
`edwinclient --socket /path/to/edit.sock -e '(agent-session-open "SID")'` materialises and prints the
canonical name without creating a frame; it does not pretend to be a file argument.

### Host-page commands and touch

Use `await Ed.agentSessions.rpc(command, args)`. Open the canonical transcript as above first for
presentation commands. `id` is `buffer.id`; `sid` is the hub session id; **`epoch` is the session
`createdAt` actually shown**, not a fresh lookup after a choice. Positions are zero-based UTF-16 buffer
offsets. Explicit-buffer presentation commands do not select another frame/window or change an unrelated point.
For a particular unselected card, pass `frame.point()` as the position and apply the returned point with
`frame.setPoint(result.point)`; these existing frame methods do not take keyboard focus.

| Command | Arguments | Result |
|---|---|---|
| `agent-session-toggle-fold` | `[id, position]` | `{bufferId, point, folds:[{s,e}]}` after toggling the containing structural block. |
| `agent-session-open-folds` / `agent-session-close-folds` | `[id]` | The same presentation result after opening/closing every current structural fold. Closing a fold containing point puts point on its summary, not in hidden text. |
| `agent-session-previous-prompt` / `agent-session-next-prompt` | `[id, position]` (position defaults to that buffer's point) | The same result with point at the previous/next structural prompt. No such prompt is a rejected `user-error`. |
| `agent-session-recall` | `[sid, promptSeq, epoch]` | Canonical id of a new durable prompt draft. Get seq and epoch from the displayed `buffer.meta.locals.agentSession`; no Markdown parsing. |
| `agent-session-state` | `[sid]` | The state snapshot described below, refreshed from the daemon/hub. |
| `agent-session-request` | `[sid, req, epoch]` | Current pending request details, including an opaque `requestKey`, tool/input or elicitation form/URL, and offered choices. Reject a replaced incarnation before fetching/using another request. |
| `agent-session-location` | `[{sid, epoch, seq, location}]` | Canonical file buffer id after validating the structural tool event/location and local host; rejects replacement before filesystem access. |
| `agent-session-permission` | `[sid, {req, epoch, requestKey, outcome}]` | Hub JSON acknowledgement. `outcome` is `{outcome:'selected', optionId}` from the shown options, or `{outcome:'cancelled'}`. |
| `agent-session-elicitation` | `[sid, {req, epoch, requestKey, response}]` | Hub JSON acknowledgement. `response` is `{action:'accept', content:{...}}`, `{action:'decline'}` or `{action:'cancel'}`; use the shown form schema. URL requests remain explicit and are never automatically opened. |
| `agent-session-cancel` / `agent-session-remove` / `agent-session-revive` | `[sid, {epoch}]` | Hub JSON acknowledgement (remove ends the session; cancel only cancels its turn). |
| `agent-session-mode` | `[sid, {epoch, modeId}]` | Hub JSON acknowledgement; choose from the shown `modes.availableModes`. |
| `agent-session-config` | `[sid, {epoch, id:optionId, value}]` | Hub JSON acknowledgement; choose from the shown `configOptions`. An old hub's 404/405/501 rejects with an explicit unsupported-config explanation. |
| `agent-session-prompt` | `[sid, {epoch, text, submissionId}]` | Hub JSON acknowledgement. Sends text without opening a draft buffer. `submissionId` identifies one logical submission; it is not sent to the hub. |

For a direct prompt, generate `submissionId` once when the user chooses Send (for example,
`crypto.randomUUID()`; 1–64 ASCII letters, digits, `_` or `-`). **Persist the id with the displayed
sid, epoch and text before calling the RPC.** Keep that tuple across lost replies, page reloads and
reconnections. A definite refusal such as “busy” permits resubmitting that same tuple. Edwin refuses
replays of acknowledged or possibly-sent submissions, even after daemon restart. If delivery is
uncertain, inspect the session before intentionally creating another submission. Never generate a new
id for a retry. A deliberate new send, even of identical text, needs its own id.

RPC failure rejects with Edwin's `user-error` condition and its redacted report. Permission/elicitation
answers require the `requestKey` captured with the exact request the user saw. The daemon rereads the
pending journal event and rejects a changed tool, input, option, URL or form even if a journal reset
reused the same request id, kind and epoch. Refresh and review the new request; do not retry with a new
key automatically. The hub receives the normal `req` and `epoch`, not Edwin's key: only the hub can
arbitrate changes between the final check and the write. Observed records cannot be steered. Mutation acknowledgements are the hub's
JSON, `{}` in the stub; they do not fabricate a new local mode/state before the journal/summary confirms it.
The local replacement report is `Agent session was replaced (stale incarnation); refresh and explicitly select it again`;
resolved requests report `Request is already resolved or no longer pending; refresh the session`.
Other hub refusals retain their HTTP status/code in the redacted report.

`Ed.agentSessions.state(buffer)` synchronously reads the latest daemon metadata snapshot:
`{sid, bufferId, epoch, state, steerable, connection, modeId, modes, configOptions, usage, sessionInfo, pending}`.
`usage` and `sessionInfo` are the latest main-session update payloads without `sessionUpdate`,
or `null` when unavailable; they are also under `buffer.meta.locals.agentSession`.
`pending` contains full permission options or elicitation request/schema/URL plus `req`, `kind`,
`epoch` and `requestKey`, not just the registry's short title. Treat snapshots as read-only. Incarnation changes clear
obsolete choices; disconnected/removed/observed sessions are not steerable. `connection` is the daemon's
hub status string, not an invented agent state. A page can additionally listen to `Ed.sync.on('state', ...)`
for its own connection to edwind.

```js
const dispose = Ed.agentSessions.onChange(buffer, snapshot => {
  drawSessionButtons(snapshot); // called once immediately, then when state metadata changes
});
// A permission button retains the request it was drawn for:
const shown = Ed.agentSessions.state(buffer).pending.find(p => p.kind === 'permission');
await Ed.agentSessions.rpc('agent-session-permission', [
  shown.sid, { req: shown.req, epoch: shown.epoch, requestKey: shown.requestKey,
    outcome: { outcome: 'selected', optionId: shown.options[0].optionId } }
]);
dispose(); // when the card is unmounted
```

Notifications use the existing versioned buffer-metadata path, including state-only SSE changes with no
text edit. Repeated equivalent metadata is not a change; unsubscribe stops callbacks. Fold choices stay
local to the existing frame runtime. Only an agent-enabled frame installs the agent gesture handlers,
and only agent buffers use them. There a movement/cancel/multi-touch is not a tap, and touch scroll
keeps point while the next journal append resumes tail following if point was at the tail.

### Checks

| Check | Observable result |
|---|---|
| AS-C1 | Loopback fake API exercises info, hub and observed snapshots, fragmented SSE, duplicate summaries, removals, disconnect/reconnect, unconfigured/refused commands, remote start and all mutation routes. |
| AS-C2 | Two edit clients/served frames see the same daemon-owned list and transcript; explicit open never spawns; a tool update changes its current state and fold metadata. |
| AS-C3 | Long replay retains supplied ordinary events/content, opens with bounded visible rows, reports measured replay time, and labels hub-truncated history and oversized rendered events explicitly. |
| AS-C4 | Events arriving while point/window start are elsewhere do not steal point; tail point follows; stream edits add no undo group. A prompt containing headings and fences does not change structural navigation or command targets. |
| AS-C5 | A permission announced while another buffer is current can be answered there; req/epoch and offered outcome reach the stub. Elicitation values, cancellation, stale and already-resolved replies remain distinguishable. |
| AS-C6 | C-c C-c sends exactly previewed blocks; C-c C-k and killing/reopening/restarting retain text/resources. Named reuse, recalled prompts and multiple destinations preserve the immutable journal and avoid resending successful destinations after a partial failure. |
| AS-C7 | Config route works on a supporting stub and says unsupported on an older hub. Read-only observed records reject steering. File/line and diff actions use structural data. |
| AS-C8 | A distinctive stub token, including one echoed maliciously in an error/record, appears in no buffer, wire result or daemon log; opening its file (including a symlink) is refused. |
| AS-C9 | Run affected Node suites/type checks at stage boundaries; exercise an actual model frame's displayed folded surface and keys. At the end run the repository's full available suite once and quote its final lines. No external network or real credentials. |
| AS-C10 | A host RPC targets an explicit transcript while another buffer is current: toggle/open/close folds, navigate structural prompts despite injected headings/fences, recall exact immutable blocks, send text without a draft, cancel and set mode/config. Invalid offsets and prompt boundaries fail plainly. |
| AS-C11 | Read/subscription exposes complete offered permission/elicitation and mode/config data; state-only summaries notify without text edits. Replies use the captured req/epoch/requestKey. Changed content fails even after same-epoch request reuse; incarnation reset clears choices, and unsubscribe stops notifications. |
| AS-C12 | Served-frame input tests dispatch tap, drag, cancel, double-tap and scroll through the registered handlers. Agent text supports point placement and fold toggles; modelines and ordinary buffers retain native input. A physical mouse press immediately after a tap is not suppressed. |
| AS-C13 | Reuse the same SID/req under a new createdAt while frame pickers are open and across a retained-draft restart. Details, answers, quick sends, mode/config, recall, file jumps and draft sends reject replacement before action. Permission UI shows authoritative tool/input. Explicit retarget alone binds a new incarnation. |
| AS-C14 | Both Content-Length and chunked responses exceed 32 MiB; an unfinished SSE event exceeds 1 MiB: connections close, refusal is visible and edwind remains usable. Render huge prompts/outputs/plans/diffs/Unicode with the shared per-event budget; incomplete diffs are not complete views. Saturated list facts and transcript opens never exceed four journal GETs. |
| AS-C15 | Split a token across message chunks and recalled prompt text blocks: no buffer/log contains it, and later prompt, fold, location and diff offsets still target displayed text. Growing messages emit suffix-only patches. |
| AS-C16 | Fail the write before POST: no mutation reaches the hub. Crash after a successful receipt: explicit retarget remains refused. Fail the receipt write after a positive reply, then kill the daemon without flushing: restart marks that destination “possibly sent”, never reposts it, and preserves later unsent destinations, text and resources. |
| AS-C17 | Concurrent attached-list replacements keep displayed rows identical to structural command targets. Fail the final journal GET once without another summary: automatic GET retry catches up. A same-incarnation lower head resets transcript/facts. Truncated/later pending snapshots mark lost resolutions unavailable rather than actionable. |
| AS-C18 | Kill list, observed and transcript views during in-flight reads: later completions/summaries do not recreate them, and reopening explicitly works. Repeated 503 SSE responses with ongoing bytes close immediately; shutdown closes all outstanding attempts. |
| AS-C19 | A truncated real-shaped fixture begins mid-tool, includes bookkeeping between messages, interleaves tool/plan updates and ends with a long assistant answer. Assert open prompts/messages/current plans; folded thoughts/tools/unknown JSON; no superseded plan/bookkeeping/sequence headings; safe orphan title; separated command/output; start ordering; quiet end/reasons and one-line truncation. Verify usage/session-info controls and structural offsets/patches. |
| AS-C20 | A real-shaped list fixture has a multi-paragraph activity, unknown/missing models, waiting/live/exited sessions and more than five exited rows. Assert whitespace/ellipsis/column boundaries/empty WAIT, wide/combining Unicode alignment, sort order, default collapse and named/key expansion, and row actions using the correct full identity after redraws. A finished turn, including a reported `done` record without an end marker, is not an exited session. |

### Read-only live-hub inspection

From the checkout, with Node 24 and the checkout's normal dependencies:

```sh
node tools/agent-live.mts URL TOKEN_FILE
node tools/agent-live.mts URL TOKEN_FILE SID
```

The same HTTPS rule applies to this tool. For HTTP across an encrypted private network only, pass
`--allow-cleartext` before the URL. Plain HTTP loopback stubs need no override.

This is a manual tool, not a suite. It constructs `AgentSessions` and real daemon buffers in-process,
under a private temporary state directory removed on success or failure. No user init/image, listening
socket, agent RPC installer or prompt store is loaded. The core modules registering agent start/send/
answer/cancel/remove/mode/config/revive commands are omitted too; a GET-only override additionally
refuses every write before HTTP. Only the feature's token reader consumes credential bytes.

With no SID, print the live list buffer after model-fact reads/publication finish. With SID, wait for
the initial stream snapshot and replay to the latest announced epoch/head, freeze that snapshot,
then print open milliseconds (excluding boot/connection), retained journal event count, spans and
default folds. Print first/last 60 **logical display lines**, without viewport wrapping, cursor or faces,
through the actual frame fold/line/glyph code. Repeat with every fold open, cutting each line to 200
Unicode characters. Short excerpts intentionally overlap. Print the host-page pending/control snapshot,
authoritative replay truncation/from/gaps, and displayed per-event bound-marker occurrences (literal
agent quotations can contain that marker too). Reported/PTY records say journal event count is unavailable.

HTTP/auth failures, including background fact/journal reads or a refused stream, exit nonzero without
partial normal output or dumped headers/response bodies. Hub I/O has a 120-second deadline. Normal
inspection performs only GETs; pending permissions and elicitations are printed, never answered.

### Verification record

**Real-shaped rendering follow-up (AS-C19/C20):** the directed list suite
(`node --test --test-concurrency=1 test/agent-sessions.test.mts`) passes 24/24.
`tsc -p .`, `tsc -p src` and `tsc -p native/js` each exit 0.
A disposable driver opened the shared fixtures through a real daemon and served model frame,
captured the first 40 default-folded transcript lines and the aligned/default-collapsed list,
expanded exited rows through the host RPC and opened the correct hidden row with RET.
Both actual `tools/agent-live.mts` paths succeeded against the stub without changes to the tool.
The driver and its private state were removed. Final output:

```text
render smoke: 40 default transcript lines; exited toggle + RET opened finished-8; 38 HTTP requests, all GET; both live CLI paths succeeded; no token in output/logs
```

**Read-only live tool (manual stub check):** `tsc -p .` exits 0, including `tools/*.mts`.
A disposable driver ran the actual CLI against `test/fake-agent-hub.mts`, outside the suite runner:
list/model/observed records; replay advancing during its first read; exactly 60 first/last frame lines;
all-open Unicode clipping/control glyphs; pending permission/elicitation and mode/config state;
hub/render truncation; reported-only records; 401, 503, partial-list/journal 502, stream refusal and missing SID.
The transcript retained 148 events / 147 spans / 144 default folds, opening in 31.82 ms in this run.
The driver and its private credential/state directory were removed afterward. Final output:

```text
agent-live stub smoke: 9 checks passed; 25 HTTP calls, all GET; token/header output absent
```

**Reviewer-hardening gate (after the last runtime/test edit):**

- All twelve static claims held. Eight directed regressions (findings 4, 5 and 7–12) were also run
  against the unchanged pre-review `0cff9a6` tree: all eight failed. The attached-list race produced
  `the text at 180225 is not the one the op deletes`. The final gate below passes those checks.
- Node v24.21.0, Nix-store dependencies, no external network:
  `NO_COLOR=1 NODE_PATH=tools/node_modules node --test --test-reporter=spec --test-concurrency=1 --test-timeout=30000 test/agent*.test.mts`.
  Final lines, verbatim:

  ```text
  ℹ tests 67
  ℹ suites 0
  ℹ pass 67
  ℹ fail 0
  ℹ cancelled 0
  ℹ skipped 0
  ℹ todo 0
  ℹ duration_ms 37032.907439
  ```

- `tsc -p .`, `tsc -p src`, `tsc -p native/js`: all exit 0 without diagnostics after the last
  runtime/test edit.
- `cargo test --offline --locked --jobs 1 -- --test-threads=1`: 31 passed across three suites,
  one existing ignored test. Private CARGO_HOME/target, exact Cargo.lock vendor catalogue and local
  V8 archive/ICU from the Nix store; shell utilities on PATH. Initial environment attempts exposed
  missing utilities and a read-only copied ICU file, corrected only in the private build environment.
  The final suite's last lines, verbatim:

  ```text
  test wq_saves_and_exits_zero ... ok
  test zz_and_c_x_c_c_save_then_leave ... ok

  test result: ok. 24 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 29.33s
  ```

- Latest long replay: **8,192 events / 25,141,248 content bytes / 49.24 ms / 5 folded visible lines**.
  A real daemon and served frame opened **1,201 events in 189.1 ms**; its final **1,205 events /
  4,755,515 rendered bytes / 1,200 folds** included a visibly bounded 3 MiB live event without reconnect.
  These shared-machine measurements are observations, not latency guarantees.
- A disposable standalone program ran an actual edwind, loopback stub, served model frame and host RPCs
  outside the test runner. It displayed tool folds, answered the shown permission while another buffer
  was current, sent an external-field prompt, streamed off-point with no undo, split a token across
  separate publications, and rejected a retained action after replacement. Output, verbatim:

  ```text
  Agent review live smoke: {"openMs":13.7,"surfaceDraws":11,"folds":6,"pointPreserved":true,"undoGroups":0,"stateNotifications":2,"pending":0,"tokenAbsent":true,"replacementRejected":true}
  ```

- That live scenario exposed a zero-width redaction overlap caused by using a method's arity instead
  of the validated 64-character token width; a separate-publication regression now covers it.
  The affected agent gate also exposed the deferred editor-index window on new durable drafts:
  creation now writes the existing index synchronously before edits can be acknowledged.
  No browser-touch implementation changed in this review; its earlier DOM/Chromium record remains below.

**Original four-stage feature gate (before the phone addition):**

- Node v24.21.0; all three `tsc -p` projects (`.`, `src`, `native/js`) passed without diagnostics.
- `NODE_PATH=tools/node_modules node --test --test-concurrency=2 test/*.test.mts` ran all 36 files with
  default OT_RUNS=10000 and CRASH_ROUNDS=1000. Final lines:

  ```text
  ℹ tests 460
  ℹ suites 1
  ℹ pass 458
  ℹ fail 2
  ℹ cancelled 0
  ℹ skipped 0
  ℹ todo 0
  ℹ duration_ms 1128004.130386
  ```

  The failures are `debug.test.mts` R4.50/R4.48: `server/debug.mts:343` requires `/edwin/` in a captured
  absolute source path, but this worktree's path had no such component.
  `nix/checks.nix:30` documents its check tree's required `edwin` name. Copying the same sources and running
  only `node --test test/debug.test.mts` in `/tmp/edwin-agent-gate.*/edwin` gave 7 passed, 0 failed.
  No debugger code/test was changed. An earlier full-run attempt was cancelled before completion when
  the console/native embedding omissions were found; the numbers above are the completed run after fixes.
- Offline `cargo test --offline --locked --jobs 1 -- --test-threads=1` on the same sources in a private
  `/tmp` tree used the exact Cargo.lock vendor catalogue and V8 archive already in the Nix store.
  Results: 4 unit + 3 GUI-harness + 24 terminal tests passed; the existing GUI latency test is ignored.
  The GUI harness retains its prerequisite-dependent early returns; no physical native GUI window was
  exercised. A separate actual `edwinclient -t` smoke displayed/unfolded a journal and edited, previewed
  and sent a draft into a new immutable prompt heading.
- `node --stack-size=6900 test/scheme-bench.mts`: shadow overhead 6.3% (limit 10%),
  generator/direct 1.19x (limit 3x), `ok`.
- Real Chromium loaded the shipped console scripts, displayed the list and folded transcript, and used
  RET, TAB, typing, C-c C-p and C-c C-c. The new heading appeared after the send. Model-frame checks also
  cover file/line, diffs, recall, off-point/tail streaming, reconnect metadata and bounded live publication.
- All HTTP traffic was loopback stubs; no real credentials or external network. Throwaway scripts and
  private build/fixture directories were removed. Nix system/module evaluation and deployment were not run.

**Phone addition (AS-C10–12):**

- Final pre-commit daemon/prompt gate: `node --test --test-concurrency=2 test/agent-sessions.test.mts test/agent-prompts.test.mts`,
  25 passed, 0 failed, duration_ms 8499.879536.
- `node --test --test-concurrency=2 test/frame.test.mts test/display.test.mts test/console.test.mts`:
  48 passed, 0 failed, duration_ms 4749.63043. The initial combined run exposed a new test's reliance on
  the renderer's incidental fold-line-count cache; the corrected assertion checks the visible folded body
  instead. The browser smoke also caught marker taps not placing point; both point and fold now use the
  common input path, and the regression checks the summary's point placement.
- Actual Chromium, 390×844 with touch enabled, loaded the shipped console runtime against a private
  edwind/fake hub. Trusted touch marker tap opened retained output; double tap closed it. A trusted swipe
  changed viewport start 2802 → 2721 while point stayed 3389 (tail); the next append moved point to 3439
  (new tail) and made it visible. External text-field typing and Send/Allow buttons used no Ctrl/Meta
  events. The captured req/epoch reached the stub unchanged; repeating it rejected with the documented
  no-longer-pending report. Chromium reported no page runtime errors. No physical phone was exercised.
- Throwaway browser fixture, daemon state, Chromium profile and listeners were removed/stopped.
- After implementation commit `c3dacb0`, all three TypeScript projects (`tsc -p .`, `tsc -p src`,
  `tsc -p native/js`) passed without diagnostics.
- The first post-commit all-agent run at concurrency 2 finished 40/41: the unchanged legacy
  `test/agent.test.mts:164` image-agent case hit a 10-second protocol timeout. That case passed in the
  pre-commit combined run, then the unchanged legacy suite passed 3/3 in isolation (duration_ms
  1063.37864). The timeout's cause is unproven; no unrelated code or timeout threshold was changed.
- Final post-commit command: `node --test --test-concurrency=1 test/agent*.test.mts` (all five suites,
  including the legacy pi agent). Final lines:

  ```text
  ℹ tests 41
  ℹ suites 0
  ℹ pass 41
  ℹ fail 0
  ℹ cancelled 0
  ℹ skipped 0
  ℹ todo 0
  ℹ duration_ms 16701.429738
  ```

  This run also opened the 1,201-event daemon transcript in 152.2 ms and delivered its 3 MiB live output
  without reconnect; the 8,192-event / 25,141,248-byte pure replay took 17.91 ms with 5 visible folded lines.

### Open decisions and API constraints

- **Connection:** HTTP in edwind, not `server/hub.mts`. The socket protocol is host-local and deliberately
  process-only; the mesh API provides remote-host reach, observed records and the shared journal authority.
- **Replay ceiling (DESIGN §3.4.4):** `/events` replays at most 4 MiB and has no backward cursor or
  before/limit parameter. Edwin retains supplied events in memory and labels `truncated/from`; a first
  open cannot recover withheld bytes. [Workbench #55](https://github.com/yathxyz/workbench/issues/55)
  tracks backward paging. When the hub supports it, the plain history-unavailable line is the place to
  load earlier history; no loader is built before that API exists. Edwin’s 32 MiB HTTP ceiling can also
  refuse an oversized response; per-event rendered clipping is visible. No disk-backed store is added.
  Reported sessions expose only their bounded tail, not transcriptPath contents over this API.
  No filesystem or direct-agent workaround invents a second record.
  Edwin's own event-count ceiling applies across incremental replies, not just the first read.
  On overflow it keeps the latest 28,672 events (room for further appends) and marks the dropped
  prefix; at most 1,024 recent hub gap descriptors are retained. This bounds event count per view,
  not total daemon memory. Killing the buffer releases its replay/presentation state.
- **Incarnation precondition:** every mutation of an existing session carries the selected `createdAt`
  as `epoch` in its JSON body, including draft prompt POSTs and DELETE. Edwin rechecks the session
  before sending. The hub checks the epoch on permission/elicitation answers, but not the displayed
  request version. A same-incarnation replacement after Edwin's check can receive the answer. Other
  routes may ignore even the epoch. These races require atomic preconditions at the hub, not another
  client-side GET.
- **Receipt durability:** delivery can be ambiguous, including a crash just after recording intent but
  before transmitting. Edwin reports “possibly sent” rather than risking a duplicate. Without hub
  idempotency or reconciliation, it cannot infer a definitive outcome. Receipts are per draft and
  incarnation; they cannot reconstruct sends made before durable receipts were introduced.
- **Config in flight:** the supplied `sessions.rs` has no config route. Send the specified new endpoint and
  explain unsupported responses; never pretend that changing a local model label steered the agent.
- **Transport:** require HTTPS for non-loopback addresses unless `allowCleartext: true` explicitly
  authorizes HTTP over an encrypted private network. Refuse redirects and validate the final origin
  and API path before attaching a bearer token. No automatic terminal attach beyond the named API.
- **Configuration authority:** only edit.json enables the feature. Without `agentHub`, neither runtime
  installs its commands or bindings. No prompt store is opened or locked; ordinary indexed journals
  are recovered and exported as usual, including files under `stateDir/agent-prompts/`. Changing
  the configuration requires restarting the daemon. A configured writer holds the private directory
  lock until shutdown. A competing writer exits 73; a supervising unit must not restart it on 73.
  `--export` and `--primitives` do not take the writer lock. Configured export omits private drafts;
  it does not open the store or copy drafts into the export directory.
- **Model availability:** summaries do not contain the model. A lightweight journal facts cursor follows
  advertised model config options for list rows; observed model data wins when supplied. An absent or
  literal `unknown` model renders as an empty cell, not a guessed agent default.
- **Folds:** existing buffer-local folds are reused, including sharing between cards/windows inside one
  runtime. Separate terminal/browser runtimes have independent choices. No second daemon transcript.

- **Credential and storage boundary:** ordinary editor readers (including directory metadata, note
  indexing, reloads and binary attachment) authorize the opened Linux descriptor, not a pathname
  checked before opening. Hard links and proc aliases do not grant access. Retained draft entries
  must be single-link regular files; writes use atomic rename relative to an opened private directory.
  This is **not a Scheme or process sandbox**. The server evaluator has host file-loading authority;
  process primitives delegate to the configured PTY hub, whose processes have that host account's
  permissions. If either can read the credential, an attached programmer can use that authority.
  Don't grant untrusted clients evaluator/process access; isolate services and credentials with OS
  identities and filesystem permissions when a stronger boundary is required.
- **Tool file authority:** file/line jumps work when the agent's host is this edwind host and its path
  passes Edwin's read authority. The supplied HTTP API has no remote-file endpoint; a remote-host
  location says to open it on that host rather than treating the same path on this machine as its file.
  No implicit SSH connection, mount, credential or host-name mapping is invented.
