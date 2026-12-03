# Parallel Scheme and editor jobs

## Ownership and execution

The terminal/window's V8 isolate and edwind's editor isolate own their respective buffers, command state, Scheme globals, hooks and redisplay. A parallel worker is a different V8 isolate on an OS thread, with its own direct Scheme compiler, trampoline, shadow stack and base environment (Scheme prelude, runtime and read-only job primitives; not the editor image). Reuse `EdPool`'s queue, tagged value codec, worker protocol and Node host. Native Edwin needs a transport for that protocol, not another scheduler; use embedded V8 and standard Rust threads, with no Node child process or dependency. Browser workers keep their existing path. Start workers to serve requests, never to fill idle slots at launch. Only the owner edits, invokes editor hooks and renders.

A cooperative thread, as edwind already has, can wait for I/O or a worker without blocking its isolate, but cannot run CPU work in parallel. Keep it for sequencing commands and transactions. Unqualified `make-thread` and `thread-join!` in edwind already refer to cooperative threads; changing their meaning would break existing code. Moving the evaluator to Rust would duplicate the compiler, hygiene, tail calls and conditions and still require a data/ownership boundary. Keep ordinary direct evaluation on its current path with no thread checks added to calls or the trampoline.

## Values and lifetime

Pass normal values as tagged data then structured clone them; symbols and characters are reconstructed in the receiving Scheme. Mutable pairs, vectors and tables are private copies, not shared references. The compatibility codec is a tree encoding: cycles are rejected; repeated references need not preserve `eq?`. A moved result ArrayBuffer is no longer available to its producer. Ports, editor handles other than explicit read-only buffer inputs, continuations, environments, module pointers and native closures cannot be sent. Existing `thread-run` and `future` closure-convert source and supported captures: mutable captured data are copies, not cells in the caller. Prefer explicit arguments and top-level worker functions. Worker-private mutations are not communication; don't rely on worker assignment or a later job seeing them.

A running job doesn't receive global changes. With a warm worker inventory, submission copies ordinary referenced definitions and data; the first cold submissions do so when a worker becomes ready. Use `define-threaded` / `thread-broadcast` for the ordered worker-wide stream; new workers replay it. `define-thread-local` remains an explicit per-worker facility. No mutexes or condition variables across isolates. Edwind's cooperative mutexes stay local to its scheduler.

A job has one outcome: successful value, failure, cancellation, or worker death. A failure carries a condition kind, message and encodable irritants, not live stack frames, handlers, restarts or continuations. Join/touch raises a new local condition. `dynamic-wind` unwinds normally in an isolate on Scheme exit or error; hard cancellation and worker death need not execute `after` thunks. Workers therefore must not hold editor or external resources that require Scheme cleanup. Running cancellation kills only the occupied slot; a later request can start a replacement. Never retry a partially executed Scheme job implicitly or run it on the editor on worker failure. A join timeout stops waiting, not the job.

Native cancellation keeps the slot charged until its OS thread exits; shutdown cancels and joins all workers before disposing of the owner isolate. The native reply transport limits each worker to 64 queued replies and 128 MiB of serialized or transferred payload. Overflow drops that worker's queued replies and reports `thread-died`; removing a worker discards any remaining replies.

In the daemon, after 30 seconds with no pool work, release surplus cache-only workers. Keep a warm slot, preferring one that can run Scheme, and retain any worker that has evaluated Scheme or initialized a `define-thread-local` binding. This policy does not start workers at launch.

## API and editor integration

- Keep `(future body ...)`, `(thread-run proc arg ...)`, `future-cancel` and callback combinators. `(touch f [timeout])` is the conventional wait: blocks only a cooperative daemon thread; a native/browser direct caller must return a future to an explicitly waiting entry point, or use `future-then` and return immediately. `(pmap proc list [chunk])` returns an ordered future, like `parallel-map`.
- `make-worker-thread`, `worker-thread-start!`, `worker-thread-future`, `worker-thread-join!` and `worker-thread-cancel!` give a single-start lifecycle. These aren't SRFI 18 threads and don't repurpose the daemon's cooperative names.
- `(make-channel [capacity])`, `(channel-send! c v)`, `(channel-receive c)` and `(channel-close! c)` provide an owner-side FIFO (64 messages by default). Give a worker the channel by argument or capture for job-scoped, nonblocking sends. Close drains queued messages, then yields EOF. At most 64 receives may wait on an empty channel, independent of its message capacity; excess receives raise `channel-full`, and cancelling a receive releases its place. A channel overflow or send after close fails the producer's future; previously accepted messages remain. Worker receives aren't allowed, so a bounded pool can't deadlock awaiting another pool job.
- A command captures a read-only revision, queues the heavy part and returns immediately if typing is to continue. Returning a pending future from an ordinary interactive command waits, and Edwin's serialized command loop then queues keys. Complete work at a command safe point, check buffer identity and revision, then apply a proposal as a normal owner-side edit/undo group or discard it. Never carry point/undo/command globals across async waits. Do not try to parallelize side-effecting command bodies.
- `(buffer-snapshot [buffer])` captures immutable text and binds the local handle to the buffer object, ID and exact revision. `snapshot-length`, `snapshot-char-code` (one-based UTF-16 offset) and `snapshot-string` work on either side. The wire uses strings, not writable shared memory. Existing buffer jobs still reuse per-worker rope mirrors and deltas.

For example, an interactive command can compute an edit without holding point, command state or a buffer lock while it waits:

```scheme
(define-command (capitalize-header-in-background)
  "Capitalize the first four UTF-16 code units off the editor thread."
  (let ((snap (buffer-snapshot)))
    (when (>= (snapshot-length snap) 4)
      (future-then
        (thread-run (lambda (s) (list 1 5 (string-upcase (substring (snapshot-string s) 0 4)))) snap)
        (lambda (edit)
          (unless (apply apply-buffer-edit-proposal! snap edit)
            (message "Discarded stale edit"))))))
  #f)
```

`(apply-buffer-edit-proposal! snapshot start end text)` accepts one replacement at one-based offsets `[start, end)`. It returns `#f` on a stale or killed buffer. Even an intervening edit followed by undo invalidates a proposal. Hooks, read-only checks, markers and undo stay on the owner.

### Timers and shared buffers

In a frame (browser or desktop, standalone or attached), `(run-with-timer secs repeat proc arg ...)`
calls `proc` between commands, not at a command's CPU slice or while it is waiting for input.
Keep callbacks synchronous. The callback sees the buffer current **at delivery**, and its text edits have their own undo group.
Use `#f` for a one-shot timer. A positive repeat interval starts after the callback returns;
missed intervals do not accumulate. `(cancel-timer timer)` also cancels a call that is due but
has not run. In edwind itself, timer callbacks instead run as background Scheme threads.
Calling a cooperative command with `call-interactively` from a frame timer queues
it to run between commands, as does opening a directory with `dired` or `find-file`.
The callback does not wait for the result.

A yielding command owns key dispatch, **not an atomic view of the buffers**. Ordinary
future deliveries and frame timers wait. Host callbacks need not: compile/grep writes,
live Scheme result insertion, embedded widget edits, AI inline acceptance and pool
callbacks requested with `:now` can change text or point during a CPU slice or I/O wait.
An attached frame also rebases incoming peer edits against pending local edits before
the command resumes.

`Ed.runCallback` captures the buffer current when it starts, clears `E.noUndo` and finishes
an undo group on that buffer when it returns. If the callback runs inside a suspended
command, do not count on the command's undo suppression surviving or its edits forming
one undo step. Some callers deliberately deliver immediately or temporarily select
a buffer around the call; queuing just `runCallback` would change those semantics.
After a wait, check that the buffer is live and revalidate integer positions, or keep
markers that track edits. Use `buffer-snapshot` with `apply-buffer-edit-proposal!` when
a change must apply only to the exact version you read.

`C-g` throws `command-interrupted` into a frame command waiting on cooperative I/O.
An open prompt handles `C-g` itself. Outside a prompt, the command abandons the
pending result; the underlying request need not stop. Cleanup thunks still run.

### Asynchronous processes

`(process-run-async argv [:timeout seconds] [:on-output proc] [:input text] [:output-file path])`
starts a program with literal string arguments and returns a future immediately. No pool worker is
needed. Stdin is closed by default; `:input` writes up to 4 MiB of UTF-8 before closing it.
`:output-file` publishes raw stdout to a **new** file on successful exit; the result's stdout
is then empty and callbacks receive only stderr. On edwind the destination must pass its
writable-path policy. Each callback receives `'stdout` or `'stderr` and a chunk of UTF-8 text
(not necessarily a line). Use short synchronous callbacks as with `future-then`. On ordinary exit, including a
nonzero code, the value is `#(exit-code stdout stderr)`; the code is `#f` on signal. Capture
is bounded to 4 MiB per stream; overflow is a `process-error`, not a successful partial result.
The run and its `:on-output` callbacks belong to the future, not the buffer
that was current at launch. Killing that buffer neither stops the program nor
discards later chunks. A callback that edits a particular buffer should check
that the buffer is still live.

```scheme
(define-command (list-worktree)
  (interactive) (:where 'server) ; choose edwind when attached
  (future-then (process-run-async '("git" "status" "--short") :timeout 10
                 :on-output (lambda (stream chunk) (message "~a: ~a" stream chunk)))
    (lambda (result) (message "git exited ~a" (vector-ref result 0))))
  #f) ; leave the command loop available for keys
```

`(future-cancel f)` stops the run and `touch` raises `thread-cancelled`. The **process**
timeout (120 seconds by default) stops the program and fails the future with `timeout`;
`(touch f seconds)` only limits the **wait**. Standalone native `local-process-run` already
supervised the child on a Rust thread and polled asynchronously. It suspends the calling
Scheme command until completion; it does not block the V8/editor thread for 120 seconds.
A nonsuspending caller cannot wait there.
`make-process`/`start-process` already stream through filters and report exit via a sentinel,
but their PTY combines stdout and stderr and their handle isn't a future.

Run this primitive in trusted foreground Scheme, not during image or multiple-cursor replay.
Standalone desktop Edwin uses its existing local program host. In attached frames evaluate
on the daemon (ordinary `M-:` or `edwinclient -e`), **not** `eval-in-frame`. A browser alone
has no process authority. Edwind requires its configured [hub](hub-protocol.md); it never
spawns the program itself. The hub's shell runs the packaged `server/hub-pipe-runner.mts`
with edwind's absolute Node executable, so both paths must be accessible to the hub. The
adapter launches the supplied argv as data and frames the two pipes through the PTY, with an
independent deadline on the hub. Losing the connection fails the run rather than returning
partial output; a kill/forget is retried when the hub reconnects.

### Visible editor jobs

Use `(start-job NAME THUNK [OWNER KIND])` for Scheme work that should appear in `list-jobs`.
`OWNER` defaults to the current buffer; pass a project root string or `#f` for editor-wide
work. `KIND` is `work`, `network`, `ai` or `tangle`. The thunk runs in the existing Scheme
worker pool and cannot edit editor state. Send `thread-report` a fraction, a short string or
a vector `#(count total message)`:

```scheme
(define calculation
  (start-job "Rebuild summary"
    (lambda ()
      (thread-report #(1 3 "Reading inputs"))
      (vector 'total (* 6 7)))
    #f))
```

Use `job-status`, `job-progress`, `job-result`, `job-output`, `job-error`, and `job-cancel!`
on the returned handle. `job-wait` is an explicit foreground wait: `C-g` abandons it without
cancelling the work. To accept keys during work, return immediately instead. A buffer-owned
Scheme job discards a result after its owner's revision changes.

In edwind, [`ai-start`](ai-requests.md) also returns this job handle. Its
producer runs on the cooperative owner scheduler; it can use owner-side
Scheme values and wait for I/O without a worker or a second job registry.

TypeScript uses `Ed.jobs.start({ name, owner, kind }, ctx => …)`, then `job.promise` or, for
an interactive wait, `Ed.jobs.wait(job)`. Register the worker's termination or I/O's abort
with `ctx.onCancel`, call `ctx.progress` and `ctx.write` to supply feedback, and pass
`revision: buffer.ver` for snapshot-dependent results. A producer that mutates the owner
as it streams should use a marker and call `ctx.throwIfCancelled()` before touching editor
state. For anchored output, `placeholder: { buffer, position }` provides a display-only
one-cell indicator until text arrives there. The job registry does not move computation
by itself: the producer runs it on `EdPool` or an asynchronous host API.

For foreground-only requests that are not registered jobs, `Ed.jobs.waitFor(promise, onQuit)`
lets `C-g` abandon the wait using the same input path. Supply `onQuit` only when the request
belongs to that command and should be aborted, not for a shared or background job.

Connected frames negotiate `editorJobs` with edwind. The daemon publishes summaries on
changes, at most every 125 ms; no polling. Fetch output on request while the result is
retained (up to 32 jobs for at most one minute). A bounded snapshot may omit a job; any
frame that saw it run still receives its terminal outcome. The daemon retains authority
over its jobs: a frame disconnect clears its views, not the underlying work. Shared-buffer
placeholders display only at the tagged server revision with no unacknowledged local edits.

### Editor workload: whole-buffer Lisp redisplay

The first profile found 290–382 ms for the local lexer on an 8.73 million UTF-16 code-unit Lisp fixture. Native redisplay uses the asynchronous soft lexer, leaves the initial draw plain, and installs data tagged with the actual mirror revision the job read. It retains incremental relexing and the synchronous path for commands that require syntax immediately. Independent buffers can lex at the same time; a single buffer isn't partitioned.

`node test/threads-bench.mts --lex`: four new 4.85 M-code-unit buffers per sample, warmed workers, same `lexOf(buffer, true)` path as redisplay, a real input key queued before lexing begins. Node headless, i5-13500, 1 warm-up and 5 measured samples; medians in ms with slowest input in parentheses.

| Lex workers | All four buffers | Key to edit |
| ---: | ---: | ---: |
| 0 (owner) | 944 | 944 (993) |
| 1 | 1,367 | 2.6 (17) |
| 2 | 791 | 1.4 (33) |
| 4 | 506 | 17.3 (45) |

Four workers cut elapsed time by 46% versus synchronous lexing. One worker improves input latency, not throughput; transfers, initial rope construction, GC and scheduling still cost time. These measurements exclude terminal output and GUI paint.

Native terminal check (five paired PTYs, terminal-only release binaries): send `:e large.scm` and an insert in the same input batch, then wait for the inserted text in the terminal output. Median fell from 591 ms in `a3323bd1f3` to 83 ms with workers. This includes synchronous file open and drawing; the headless numbers above measure the lex workload separately.

The job-registry cutover keeps the lexer off the editor thread. In a paired
`test/threads-bench.mts --lex-child CHECKOUT 1` comparison against `4a349dce8e` on the
same i5-13500 (Node 24.21, one warmup and five measured samples per checkout), median
key-to-edit was 0.82 ms before and 0.71 ms after (max 5.36 / 6.53 ms). Median wall
time for all four 4.85 M-code-unit buffers was 632 / 642 ms. This is a retention
check, not evidence of a lexer speedup: main already used a worker for this path.

### Editor workload: native first open and project palette

`python3 tools/native-files-latency.py BEFORE AFTER` used an i5-13500 on Linux, Xvfb and
lavapipe, comparing `4a349dce8e` to the job branch. The paired fixture has a 16 MiB
mixed-width UTF-8 file with a BOM and CRLF, and 4,097 project files in 577 directories.
One sample per case; `EDWIN_GUI_LATENCY_LOG` measures key arrival to first present.
The harness also times dispatch to first present and confirms the requested file opens.

| Workload | Key arrival to present, before → after | Dispatch to present, before → after |
| --- | ---: | ---: |
| First open, 16 MiB | 119.3 → 4.8 ms | 122.4 → 9.9 ms |
| First project palette | 53.0 → 16.4 ms | 58.5 → 20.1 ms |
| Repeated project palette | 37.0 → 14.9 ms | 42.2 → 20.4 ms |

The large file became the selected buffer at 125.6 → 147.4 ms: first paint became
responsive, not full load faster. The palette measurements are time to paint the picker,
not time until every path has arrived. The same run selected a deep indexed file from
both palette invocations.

### Editor workload: fuzzy picker ranking

`node test/fuzzy-bench.mts` uses one Node worker and 100,000 synthetic paths. The first query
includes worker startup, transfer of the paths and case folding. Warm queries reuse that
snapshot; the worker ranks matches and returns both indices and packed highlight spans.
The editor materializes the rows; the run excludes directory enumeration and paint.

Linux x64, i5-13500, Node 24.21.0. Fifteen warm samples per query, after three warmups:

| Query | Matches | Warm p50/p95 (ms) |
| --- | ---: | ---: |
| `s` | 100,000 | 47.79 / 70.84 |
| `src` | 100,000 | 43.16 / 49.82 |
| `bm` | 29,168 | 26.61 / 30.34 |
| `wp ts` | 16,664 | 27.96 / 34.21 |
| `ps cmp` | 100,000 | 164.45 / 185.74 |
| `fpk` | 16,668 | 23.60 / 24.78 |
| `ss 42` | 23,677 | 75.81 / 88.85 |
| `xyzq` | 0 | 10.61 / 10.98 |

Cold `s`: 255.66 ms to results, 0.31 ms to queue on the editor thread. Warm editor submission
p95 stayed at or below 0.05 ms. Typing continues while a job runs; intermediate queries are
coalesced. RET and TAB defer the action, not key processing. `C-g` can cancel either.

## Stages and measurements

1. Make the existing pool demand-driven; implement the V8 native transport. Test the same Scheme values on both hosts, measure cold first request, warm no-op and incremental RSS. Keep a separate worker startup snapshot only if its measured improvement repays build/blob cost; do not restore the editor snapshot in workers.
2. Expose the API above and verify completion/cancellation ordering, condition delivery, queueing and worker loss.
3. Exercise revisioned text reads, reject stale proposals and offload a measured workload. Record single/multi-worker elapsed time and actual key-to-edit latency while work is in flight.
4. Measure 1/2/4/8 workers on fixed total Scheme work, with startup distinguished from warmed runs. Measure tagged list/vector/string copying and use `fixed overhead / (1 - 1/workers)` as the theoretical lower bound on serial work for breaking even; also measure the real crossover. Compare ordinary commands and idle worker count/RSS against the original checkout. Record runtime, CPU and methodology alongside the numbers.

### First pool measurement

Three fresh Node 24.20.0 processes loaded the checkout (including in-process TS stripping). The first no-op Scheme future took 79–83 ms and brought RSS up by 33.7–33.9 MiB (process-wide marginal RSS, including worker startup and parsing). The mean of 50 warm no-op requests was 0.053–0.095 ms. A boot with no requests starts zero pool workers. These are cold/warm end-to-end costs, not measures of V8 isolate allocation alone.

Five paired native PTYs on the same host: idle anonymous RSS medians were 16.44 MiB before and 16.46 MiB after, with zero workers. Total RSS was 45.30 versus 45.74 MiB. The first trivial future took 47–61 ms from key press through terminal echo (median 51 ms); the median warmed echo was 5 ms. The process gained about 16 MiB RSS after one worker and 20 trivial futures. Native workers load the small Scheme base from source rather than restoring the editor snapshot; there is no separate worker snapshot.

### Fixed-work Scheme benchmark

`node test/threads-bench.mts`: 1,048,576 Scheme loop iterations in 32 inputs, 4 inputs per job. Direct Scheme is an ordinary `map` on the owner. Linux x64, i5-13500 (14 physical cores, 20 logical), Node 24.20.0. Each row starts a fresh process; throughput is the median of seven measured runs after four warm-ups. Speedup is relative to one worker, not the ordinary `map` row. The benchmark sets the worker cap explicitly.

| Workers | Wall (ms) | Speedup | Fixed batch overhead (ms) |
| ---: | ---: | ---: | ---: |
| 0 (direct) | 484.5 | — | — |
| 1 | 321.7 | 1.00× | 2.38 |
| 2 | 172.9 | 1.86× | 1.59 |
| 4 | 121.4 | 2.65× | 1.54 |
| 8 | 91.5 | 3.51× | 2.29 |

- Warm round trips with one worker: 0.11 ms for a ping, 0.22 ms for a scalar echo, 12.0 ms for a 512-row nested list/vector, and 11.7 ms for 2.74 M UTF-16 code units of mixed text. After its first request the worker added about 34 MiB RSS; the startup request in the larger matrix took 206–264 ms. The after-workload RSS of the eight-worker process was 652 MiB, including V8 heaps, compiled code and payloads; idle requests don't prepay this.
- The zero-work eight-job batch minus direct `map` is the fixed overhead column. The idealized break-even is 2.1–3.2 ms of serial CPU for 2–8 warmed workers, absent payload costs. In the sweep, 2 and 8 workers first beat every higher tested serial point at about 6 ms of serial work; 4 first did so at 96 ms (previous sample 13 ms). There is no universal cut-off. Group cheap work and amortize cold start and any large copies separately.
- `node test/threads-bench.mts --commands ../original-checkout` compared three pairs of fresh processes against `a3323bd1f3`. Median of process medians for ordinary insert/backspace and model redisplay: 0.561 ms versus 0.594 ms before; the run distributions overlap. One second after boot the new owner was at 122–124 MiB RSS with zero workers; the original was at 272–303 MiB with 4–5 ready and 5–6 already started. Neither runtime modifies the evaluator hot path.

Verification: Node pool (30 cases), daemon Lisp scheduler (20), browser standalone/row offsets (7), strict TypeScript for all three projects, and the native PTY test (restored and cold editor boots, typed edit during a spinning worker, and cancellation). `nix flake check --no-build --offline` evaluated successfully. The full offline build could not reach the suites after the pinned Nix bootstrap's TinyCC source failed its fixed-output hash check.

### Next

1. Make the first cold submission capture bindings at the same point as a warm submission; make worker-local persistent state explicit rather than relying on reused evaluator globals.
2. Measure the merged idle policy against warm latency and reassess read-only text transport if it can beat mirror deltas without exposing writable memory.
3. Move project-wide file reads/search to background jobs without holding the command loop; partition a single buffer's syntax only at safe restart points.
