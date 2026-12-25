# Edwin performance measurements

**What ships:** exact Scheme search, nearby incremental search and the frame's chunked acknowledged text. **No redisplay change ships.** The renderer and row-cache keys are byte-identical to `c1fe9eec`; no new display measurement was needed. The [display experiments](performance-display.md) record why the candidates were rejected, not a speedup in this release.

## Reproduce

Run from the repository root with Node 24.21 (or compatible Node 24). The replica and standalone-front harnesses need `server`'s pinned dependencies (`npm ci --prefix server`); strip once as the package does: `node tools/strip.mts --in-place src native/js`. No new runtime or npm dependency. Display needs a Chromium executable. Front/replica resource counters use Linux `/proc`; replica also needs `getconf`.

```sh
node tools/text-bench.mts small
node tools/text-bench.mts large
node tools/front-start-bench.mts
CHROMIUM=chromium node tools/display-bench.mts
node tools/replica-bench.mts
node tools/replica-bench.mts . --small-typing
node tools/render-row-bench.mts . styled
```

Text: optional second argument `index`, `find`, `miss` or `replace`; e.g. `node --cpu-prof tools/text-bench.mts large replace`. Display: `SCENARIO`, `SAMPLES`, `WARMUP`; use `PROFILE=1` for a separate sampling run. Replica: put `TMPDIR` on the filesystem to measure; the temporary daemon and sockets are not the installed service. Each harness checks the result of the work, prints JSON, and has no timing pass/fail thresholds. Compare the **same harness** against different source trees (display: `EDWIN_ROOT`, replica: positional source directory, text: put the script in each tree's `tools/`).

Baseline `c1fe9eec`. The five-pair text, front-start and large-replica tables measured `409a0fc8`. The browser experiments compared `d8c8a65`, its literal display revert and several rejected alternatives. Linux 6.18.60, x86-64, 20 logical CPUs, ext4, concurrent unrelated builds. No core reservation, OS cache flush or service tuning. Affinity is specified per experiment. No hardware instruction or lock-wait counters collected. A whole-rope join counts an actual document-sized string allocation, not every V8 allocation. RSS includes runtime and GC, not just retained buffers.

## Ranked findings

|Priority|Observed cost on the unchanged tree|Decision, expected gain and risk|
|---|---|---|
|1. Exact replace after edits|16 MiB, 16 sparse replacements: 16 full joins **per command**. CPU profile: 4,115 samples in `Rope.toString`, 680 in GC, 49 in `searchStr`.|Use the rope's existing exact-match search. Removes up to 256 MiB of joined text per command on this ASCII fixture. Low risk: preserve Scheme bounds/direction/match data; retain whole-string Unicode lowercasing and avoid many-chunk overlap for very long needles.|
|2. Ordinary redisplay vs long lines|Split Markdown: reviewed head vs pure display revert cost a paired median **+50 ms renderer CPU/100 keys**, 9/10 blocks higher, one tie. With only the snapshot/key changes retained, small typing p99 and CPU were higher in 7/10 baseline comparisons.|**Not shipped.** Neither the long-row shortcut nor the unrelated cache guards belong in this performance change. Keep the baseline renderer and file the observed cache defects separately.|
|3. Replica edits on the frame|4 MiB acknowledged revision: ~2.2 ms median for either ack or remote handler in scouting. In two controlled 4 KiB comparisons, the rope cost 4–6 µs of median synchronous ack dispatch.|Keep the independent acknowledged rope. Large warm edits no longer copy a document-sized string. The first large mutation and a small ordinary handler cost are real; total small-file CPU did not move consistently.|
|4. Nearby incremental search after edits|A five-character smart-case search near point still joined all 16 MiB once per search. 80 searches: 484 ms CPU in the initial sample.|Probe 2,048 candidate starts around point with enough overlap for the literal; a far folded search resumes on a flat string. Low scope, but test both directions and Unicode.|
|5. Full misses, vertical scrolling, startup & durable I/O|Full miss on 16 MiB ~5–6 ms median. Browser scroll attribution includes DOM layout. Replay of 12 durable edits typically <1 ms after hello. Each durable batch already carries a journal append, not a file snapshot.|Not all linear work is avoidable: a miss must inspect the text. Investigate retained-row moves and repeated far/missing queries separately. Changing acknowledgement timing, removing a sync, or altering snapshot encoding is not an equivalent optimization.|

The underlying buffer already has ~2 Ki-character chunks and lazily maintained prefix/newline sums. On 16 MiB, an interior overwrite followed by point→line→start had a baseline p95 of 0.026 ms (median of runs) and no joins. A new tree/index would not address the measured pauses.

## Text workloads

Independent process per size/run; four warmups per row. Five interleaved pairs (`BA AB BA AB BA`, B = `c1fe9eec`, A = corrected code). Fixed 8 KiB or 16 MiB input, 16 occurrences at regular intervals. `index`: overwrite near midpoint, read line number and start. `find`: edit, then issue real isearch keys for `token` and RET, alternating directions near `Token`. `miss`: edit then search forward from the beginning for absent `z`. `replace`: invoke shipped Scheme `replace-string`, replacing all 16 `Token` with `Value` or vice versa. Wall time includes command dispatch where used; no DOM, daemon or file I/O.

Each cell is **before → after**, the median across five runs of the indicated statistic. CPU is user + system ms **for all N commands**; throughput is commands/s; Linux VmHWM is the cumulative high-water mark to the end of that row, MiB. ASCII fixture sizes are UTF-16 code units, not a general bound on V8 bytes.

|Size / workload|N/run|p50 ms|p95 ms|p99 ms|CPU ms|commands/s|joins/run|peak MiB|
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|8 KiB index|240|.004 → .003|.012 → .009|.043 → .022|6.9 → 2.3|88178 → 231812|0 → 0|116 → 113|
|8 KiB find|80|.042 → .039|.105 → .067|.763 → .093|9.8 → 7.1|15908 → 23105|80 → 0|116 → 114|
|8 KiB miss|40|.016 → .015|.026 → .030|.034 → .053|1.8 → 2.9|55980 → 43887|40 → 40|116 → 114|
|8 KiB replace|24|.125 → .140|.314 → .203|.632 → .320|12.8 → 11.4|6736 → 6644|384 → 0|116 → 116|
|16 MiB index|240|.011 → .012|.021 → .020|.039 → .052|13.2 → 14.7|35405 → 35068|0 → 0|132 → 133|
|16 MiB find|80|4.821 → .047|6.980 → .074|23.167 → .103|516.4 → 9.1|178 → 19811|80 → 0|485 → 149|
|16 MiB miss|40|5.739 → 5.692|7.654 → 7.939|11.015 → 12.109|269.8 → 276.7|156 → 160|40 → 40|532 → 358|
|16 MiB replace|24|80.964 → 2.960|96.975 → 6.139|103.311 → 6.440|2177.6 → 94.1|11.9 → 291.7|384 → 0|597 → 455|

Run spread (min–max of p50s): 16 MiB find 4.37–7.95 → .042–.051 ms; replace 76.3–118.1 → 2.60–3.28; index .010–.025 → .010–.021; miss 5.24–6.96 → 5.09–6.83. A miss still needs one full join; its p95 and CPU were slightly worse. No demonstrated index or general small-buffer improvement. Small find p99 is the maximum of 80 and varied .102–2.691 → .089–3.050 ms. The search guard keeps invalid start offsets off the chunk path; the benchmark uses valid offsets, while `test/headless.test.mts` covers fractional, negative and oversized offsets.

## Standalone web front

`tools/front-start-bench.mts` starts a **fresh process per observation**, loads `server/front.mts`, has its production `start()` preload the pre-stripped JS/Scheme/console assets and listen on an ephemeral loopback port, completes an authorized GET of `/`, checks its byte count, and stops. This includes Node startup and the benchmark's TS entry point, not the reverse proxy, CLI config parsing, a WebSocket, or a browser. Filesystem cache warm, `NODE_COMPILE_CACHE` unset. Five interleaved pairs of 12 fresh processes per revision (`BA AB BA AB BA`); pooled nearest-rank percentiles over 60 observations per side:

|Spawn to|Baseline p50/p95/p99 ms|After p50/p95/p99 ms|
|---|---:|---:|
|Listening|86.3 / 216.0 / 274.2|86.6 / 179.4 / 187.6|
|Root page received|93.9 / 233.2 / 292.3|93.3 / 195.0 / 203.3|

At `409a0fc8`, process CPU through GET p50 was 137.1 → 135.7 ms; peak RSS p50 98,780 → 98,892 KiB; kernel read characters p50 1,703,331 → 1,707,132, block-device read bytes zero. Listening p50 across batches 79.1–210.0 → 79.9–131.9 ms. No startup code was changed or startup speedup established. The byte counts are for that revision's assets, not a remeasurement after the redisplay revert.

## Browser, replica and daemon

[Browser measurements](performance-display.md) cover all seven historical display cases, including the split syntax-highlighted buffer, motion in folds of the retired outline mode, and the reader whose buffer receives remote appends. [Replica measurements](performance-replica.md) cover private daemon startup, file open/attach, outgoing key → durable ack + peer fanout, incoming edit → applied frame, reconnect/replay, many open buffers and multiple subscribers.

|Optimization commit|Affected path|Before → after|
|---|---|---|
|`996b068`|Exact Scheme search (`replace-string`)|16 MiB, 24 commands: 384 → 0 whole-buffer joins; p50 81.0 → 2.96 ms|
|`750fd80`, `2290335`|Incremental literal search near point|16 MiB, 80 edit-then-searches: 80 → 0 joins; p95 6.98 → .074 ms|
|`77b99ac`|Frame's independent acknowledged text|4 MiB, client CPU for 96 warm local keys 307 → 51 ms; remote handler p99 7.27 → .21 ms; first ack p50 .026 → 1.29 ms|

No change to the wire, journal or FS durability contract. Three production optimizations remain: exact Scheme search, nearby incremental search and the frame's independent acknowledged text. For ordinary replicated typing (4 KiB, 10 interleaved triples, 960 keys/tree), **baseline → head** durable ack p50/p95/p99 was **3.393/8.865/16.104 → 3.322/8.288/21.183 ms**. Mean driver CPU/96 keys was 48.26 → 45.78 ms. In two head/flat-shadow controls, typical ack dispatch really was slower (18/20 paired medians higher); total CPU changed direction. The multi-ms p99 waits were outside synchronous dispatch, not evidence that the rope costs milliseconds to splice. [Per-pair durable results and controls](performance-replica.md).

### Why revert redisplay?

The [browser report](performance-display.md) preserves the per-block measurements for all seven workloads. Each comparison below had ten interleaved blocks, 100 measured keys per browser and scenario, 20 warmup. `A` = baseline, `H` = `d8c8a65`, `R` = H minus both display commits. **R is the renderer that ships.** The long-only candidate `G` and the guard-only candidates `F` and `V` are historical measurements.

1. **There is an attributable ordinary cost.** Split Markdown: H−A DOM p99 +0.45 ms (higher/tied/lower 9/1/0), R−A 0 (4/2/4). H−R renderer CPU +50 ms/100 keys (9/1/0), layout +6.33 ms (9/0/1). Legacy outline motion H−R p99 +0.50 ms (7/1/2). In contrast, H−R small-type CPU was tied at the paired median (5/0/5); many-motion CPU also split 5/0/5. Those comparisons do not reproduce the previously reported +260 and +350 ms/100 as causal effects.
2. **The other optimizations did not do the work.** Separate CDP block coverage during eight measured keys in each scenario: 112 `renderBuffer` calls, no `searchStr`, `foldedIsearch` or `applyToShadow` calls. The rope's `indexOf`/`lastIndexOf` were called 3,648/536 times, but both returned before the changed long-needle branch in every call. Test with `COVERAGE_DIR=./coverage WARMUP=4 SAMPLES=8 EDWIN_ROOT=... CHROMIUM=... node tools/display-bench.mts`; coverage starts before script compilation, resets after warmup. Do not time that run.
3. **The machine can move those metrics without a source change.** Same `A`, ten alternating P-first/E-first pairs, two physical CPUs of one kind for the entire private browser and driver (`taskset -c 8,10` or `16,18`). Per-run median renderer CPU: small-type 525 vs 590 ms/100 (E higher 10/10); many-motion 870 vs 1,065 (9/10). Many-motion DOM p99 10.95 vs 15.30 ms (8/10); small-type layout time moved the *other* way, 100.1 vs 79.4 ms (E higher 2/10). These two-core calibration runs are not directly comparable to unrestricted runs. They establish sensitivity to placement/contention, **not** where an earlier unpinned process ran or a complete explanation of its tails.
4. **Restricting the shortcut was not enough.** `G` skipped only unstyled rows whose text length was at least 8,192 UTF-16 units: the actual cache boundary, where the next row is no longer cached and the isolated saving is large (table below). The short-row/classified builder again filled the old per-character keys and scanned spans; cache identity still had to distinguish mode faces and arbitrary text. Long-type DOM p50 improved by a paired median 5.05 ms; all four ordinary DOM p99 ranges overlapped baseline. But many-motion rAF p95 was **higher in 8/10** (one tie, median +0.55 ms), and the fixed-core 512- and 8,191-unit rows below cost more in **10/10**. Do not trade these costs for uncommon long lines.
5. **Remove the cache guards too.** `270691ef` (`V`) restored the baseline row builder but retained a lexer-name snapshot and new key fields. Small typing p99 and renderer CPU were higher in 7/10 pairs (table below). The experiment did not isolate the snapshot as the cause. The reported shortcut-key collision does not occur with the base keys. Independent wrong renders on baseline belong in [separate correctness issues](performance-display.md#baseline-cache-issues-to-file-separately), not in this performance patch.

**Separating editor CPU from layout.** `taskset -c 19 node tools/render-row-bench.mts TREE plain` or `styled` on this host, using the driver from the measured revisions. Ten fresh A/candidate pairs per column, alternating order, Node 24, main-thread CPU via `process.threadCpuUsage()`, no browser. Plain: move point in a 40-row cached view, one cursor row changes per draw. Styled: edit and render two 15-row Markdown views, or move and render 33 folded rows in the retired outline mode (`legacy-outline` in the CSV; not Markdown). Median **µs per iteration**; `(n)` = candidate slower in n/10 pairs. Each cell has its **own contemporaneous baseline**. This is attribution, not a key-to-DOM measurement.

[Individual CPU attribution and same-binary placement control pairs (CSV)](performance-cpu-controls.csv). `P-E` columns compare the same source on P then E cores, not two revisions; `order` is the actual order of the two invocations.

|Fixture|A → H|A → G|A → V (rejected)|
|---|---:|---:|---:|
|54-unit rows|63.5 → 25.1 (0)|63.1 → 60.8 (1)|64.0 → 64.1 (5)|
|512-unit rows|296.5 → 50.8 (0)|292.5 → 318.0 (10)|296.4 → 301.9 (8)|
|8,191-unit rows|3855 → 622 (0)|3815 → 4060 (10)|3892 → 3876 (5)|
|8,192-unit rows|3844 → 42 (0)|3824 → 41 (0)|3824 → 3948 (10)|
|12,288-unit rows|5774 → 78 (0)|5715 → 62 (0)|5735 → 5881 (10)|
|Split Markdown|248.5 → 259.9 (9)|247.4 → 251.0 (8)|250.5 → 249.7 (4)|
|Legacy outline|227.4 → 233.6 (6)|218.5 → 209.9 (2)|225.2 → 222.4 (4)|

In `V`, measured CPU at 512 units was +5.5 µs per **40-row draw**, and the uncached 8,192/12,288-unit rows were slower than pristine baseline in all ten pairs. The table measures the whole render call, not the isolated cost of a single guard. `F`'s split Markdown control was 251.0 → 260.0 µs (9/10 higher), vs 4/10 with `V`.

**Last rejected candidate vs baseline.** Paired median `V−A`, positive = slower; counts in parentheses are higher/tied/lower in the ten blocks. All eight absolute metric ranges overlapped in every scenario. Small-type p99 and CPU were nevertheless higher in seven blocks. These are not measurements of the shipped renderer.

|Scenario|Key → DOM p99 delta (ms)|Renderer CPU delta (ms/100 keys)|
|---|---:|---:|
|Small typing|+0.15 (7/0/3)|+25 (7/0/3)|
|Many-line motion|−0.30 (2/0/8)|−40 (1/1/8)|
|Split Markdown typing|+0.10 (6/1/3)|+20 (6/0/4)|
|Legacy outline motion|−0.10 (4/0/6)|−20 (1/2/7)|
|Long-line typing|+0.15 (6/0/4)|−5 (4/1/5)|

Next investigations: measure scroll reconciliation independently of layout; test wrapped mega-lines on an actual display; profile repeated **far** case-insensitive misses with Unicode offsets before introducing another search algorithm. Measure concurrent durable writers and slow receivers separately before changing journal batching or transport. The serialized latency measurements include queueing but do not isolate lock wait; process RSS and sampled GC are not exact object-allocation counts.

On the daemon, profile worker-pool initialization and idle collection before rewriting buffer storage. In a separate baseline trace, the last two pool threads became active during the small-file typing sample, and the daemon had 14 major GC events in the 10.5-second idle window. Those costs are not attributable to 64 small buffers. Measuring lazy worker startup would need first-command latency as well as startup RSS.

## Verification

Review regressions were exercised against the pre-review renderer/search and against disposable mutants where the shadow already behaved correctly:

- The delimiter collision was specific to the rejected shortcut. The baseline passes the cursor-class/text test, warm-cache comparisons and changed fold-label test. The old incremental search optimization returned incorrect offsets for non-index points; its flat fallback passed those cases.
- The shadow tests compare against flat `OT.apply`, `transformOps` and `hash` while driving a private daemon and a frame. Hashing the optimistic replica instead of the acknowledged text failed on a remote edit **and**, independently, on an ack while another edit was pending. Removing inverse rollback or dropping validation of the deletion's ending surrogate boundary each failed its regression. None of these faults was present in production.

After restoring the baseline renderer, `node --test test/<name>.test.mts` ran the touched suites one at a time: `scheme-editor` **20/20**, `headless` **27/27**, `display` **21/21**, `frame` **26/26**. No performance threshold is part of a correctness gate.

Then `nix flake check -L --max-jobs 1 --keep-going` finished with **all checks passed**, including typechecking.

## Idle worker pool

Linux x86-64, Node 24.21, five fresh daemon/frame pairs per build. The daemon used the packaged flags
and pre-stripped core files. A headless frame attached over a private Unix socket and opened a 4 KiB
plain-text file; daemon RSS is `/proc/PID/smaps_rollup` 1.5 seconds later. First job is wall time from
a local `call` to its result: `(future-wait (thread-run (lambda () (if (in-thread?) 42 0))))`.

| Startup policy | Idle worker count | Median daemon RSS (MiB) | First job median (range), ms |
|---|---:|---:|---:|
| Warm the whole pool | 6 | 347.9 | 10.0 (7.2–20.1) |
| No warm worker (trial) | 0 | 208.6 | 89.0 (77.4–155.2) |
| Keep one warm | 1 | 227.1 | 9.5 (6.7–10.3) |

The cold tail crossed 150 ms, so the daemon keeps one worker ready in the background. Unserved work
grows the pool up to the existing limit. After 30 seconds with no queued, running, starting or
broadcast work, surplus workers exit unless they have run Scheme jobs or initialized a
`define-thread-local` binding. A new worker replays the broadcast log and rebuilds its mirrors
and caches on demand. Browser workers keep their existing startup policy.

## Served frame attach

Same Node harness and fixture as above. Five interleaved before/after pairs, with one warm worker
on both sides. Wall time starts at Unix-socket connect and ends at `Ed.bootServed` returning ready;
bytes are UTF-8 NDJSON in **both directions**, including newlines, through that point. Local core
loading, the subsequent file open, paint, and the first help/completion request are not timed.

| Attach | Before | After |
|---|---:|---:|
| Median wall time | 25.98 ms | 2.90 ms |
| Median wire bytes | 240,753 | 5,658 |
| Request/response exchanges, including hello | 6 | 1 |

The daemon acknowledges bootstrap support in `welcome`; a frame refuses attach without that
acknowledgement. The response streams init (or its read error), image replay and shared variables in
order, then stub signatures and notes completion state. A resume generation applies only to the same
image epoch. Stub calls still signal `server-only`; help or an annotation fetches the server-only
docstrings once per frame.

## Daemon supervisor and standalone terminal

The daemon used to load its server modules in both the supervisor and its evaluator thread. Five
interleaved pairs with the same idle fixture and one warm worker: a launcher that only parses CLI
arguments and relays signals reduced median daemon RSS from **221.4 to 210.3 MiB**, lower in all five
pairs. Spawn to the first successful socket probe (50 ms polling) was **1,236 to 1,122 ms** at the
median; the paired improvement ranged from 55 to 249 ms.

No terminal asset change. The terminal already skips loading the GUI script. Disabling V8's
startup snapshot was worse: five interleaved pairs of the packaged baseline `edwin -nw` on a
4 KiB file in an 80×24 PTY measured **45.4 vs 62.1 MiB** RSS 1.5 seconds after first draw and
**68 vs 258 ms** from spawn to the first draw containing file text (snapshot vs cold boot, medians).
No change to notes index initialization or cache budgets; those affect live work, not just launch.

## Desktop startup and file opening

Compared the start-screen commit `d83464db44` with the startup and UTF-8 changes on one
Linux i5-13500 workstation. No concurrent benchmark, build or test was launched during
sampling. Fresh editor processes and state directories; warm filesystem cache, private tmux
socket and Xvfb with lavapipe. A fake signed-out Brain was first on PATH.

Two runs per build, in before/after/after/before order. The first-frame terminal measurement is
the `EDWIN_TRACE` first-draw marker used in the terminal latency test; native startup is
spawn to the first nonblank window pixels. File opens time `RET` on `:e` through selection
and redraw, with exact-size BOM/UTF-8/CRLF fixtures. Typing, scrolling and the last key of
each picker use `EDWIN_GUI_LATENCY_LOG`, as in the native latency test. Typing and scrolling
use a 200×50 window on a highlighted 10,000-line TypeScript file. Picker latency ends at
the first present, not completion of the asynchronous palette inventory; both pickers use
the same configured project with 100,000 files.

| Scenario | N/build | p50 ms, before → after | p95 ms, before → after | RSS MiB, before → after |
|---|---:|---:|---:|---:|
| Terminal first frame | 14 | 62.5 → 44.8 | 69.4 → 55.0 | 61.3 → 60.7 |
| Native first frame | 14 | 186.7 → 173.1 | 207.8 → 194.1 | 175.2 → 174.3 |
| Open 1 MiB | 14 | 46.3 → 63.2 | 79.7 → 69.5 | 213.0 → 210.7 |
| Open 16 MiB | 14 | 183.7 → 147.4 | 213.4 → 175.5 | 390.7 → 345.9 |
| TypeScript typing | 260 | 14.6 → 14.6 | 22.2 → 24.3 | 298.6 → 299.5 |
| TypeScript scrolling | 120 | 9.0 → 6.8 | 19.2 → 18.3 | 319.9 → 320.4 |
| `SPC SPC` | 14 | 18.0 → 17.1 | 23.9 → 24.7 | 184.4 → 184.5 |
| `SPC p f` | 14 | 20.9 → 24.9 | 29.3 → 46.3 | 185.8 → 184.8 |

The short-open and project-picker slowdowns did not reproduce in 16 additional interleaved
pairs (median paired deltas −0.1 ms and −3.9 ms respectively). Do not attribute the
typing, scrolling or picker variation to these changes; their code is unchanged.

The desktop snapshot now holds the previously late-loaded renderer and view declarations,
still installed after shipped Scheme. Buffer and parser creation stay on demand. In a
separate 16 MiB baseline probe, changing one CRLF to a lone LF reduced the median open
from 186.3 ms to 131.4 ms. Edwin now normalizes uniform CRLF directly in validated native
UTF-8 rather than allocating and rewriting a full V8 string. Mixed endings remain literal.
The median process high-water mark for the 16 MiB open fell from 418.8 to 373.6 MiB.

## What a person does, counted in instructions (December 2026)

`tools/feel-bench.py` starts the terminal program, does what a person does and counts user-space
instructions and CPU time of the editor per action. The machine was busy with other builds, so wall
times are not compared, except where a section says so; builds take turns within each round.
The changes below are all in main since 5341cf28. Each section names the commits it compares. The window, the browser and the
agent tree were measured on 5341cf28 itself, with scripts built on the bench that are not in the repository.

### Starting

Main 92325209 against the same main with the start fix (3e71051a), six rounds, medians; every row was lower in all six:

|Start with|Main, M instr / CPU ms|Fix|
|---|---:|---:|
|nothing|3,084 / 949|1,436 / 464|
|a small file|3,126 / 959|1,451 / 441|
|code.ts (`src/editor-core.ts`)|4,330 / 1,206|2,882 / 744|
|Markdown, 14,000 lines|3,659 / 1,090|2,455 / 719|
|13 MB log|3,660 / 1,142|2,378 / 724|

Memory after an empty start 139 → 119 MiB (lower in five of six). The binary grows from 80.2 to 90.4 MB.

Part of this comes back at the first use of a feature: the first command palette rose from 1,458 to 1,922 M
(four rounds), and the first project file picker in a folder of 200,000 files, with one key and `C-g`, from about
830 to 1,190 M (six rounds). The start and two openings of that picker together fell from 4,440 to 3,160 M, less in all
six rounds. The likely reason, not traced: the long start had already made V8 optimize the code that both share.

### Attaching to the daemon

A frame of the local edwind loaded all of Edwin's sources at every attach. It now restores a second startup snapshot
(60920fd3, on top of the start fix); `ssh://` frames still load the sources. Main 92325209 against that branch, four
rounds, medians, attaching a terminal with a 14,000-line Markdown file. The figures are the client's own, without the
daemon's work:

|Attach|Main, M instr / CPU ms|Second snapshot|
|---|---:|---:|
|first|4,242 / 621|1,162 / 154|
|again|4,225 / 590|1,160 / 156|

The slowest attach with the snapshot took 1,165 M, the fastest without it 4,204 M. Memory of the attached client
121 → 114 MiB. Starting the daemon, the daemon at rest and typing while attached did not clearly change in instructions.
The binary grows from 90.4 to 111.7 MB. The desktop window was not measured attached.

`-e` sends one form to the daemon and needs none of Edwin's own code, so it restores no snapshot: 35.7 M instructions
against 35.5 M in main; with a snapshot it took 526.6 M (ten runs, medians). A unit test in `native/src/main.rs` holds which
starts restore one.

### Command palette and project files

The picker ranks its whole list each time files arrive, and the list ends at 5,000 files. They came in batches of 128:
40 rankings for a full list whose names are all there at once. Now the first 128 are shown at once, and after them a
batch waits until it is as long as the list so far and takes up to 1,024: 6 rankings. Names that trickle in from a slow
source wait 100 ms at most. 0.24.0 against the change alone (d8ac8a63), six rounds, medians
until the screen has been still for half a second:

|Action|0.24.0, M instr / CPU ms|Fix|
|---|---:|---:|
|command palette, first|1,649 / 602|1,126 / 432|
|command palette, again|1,222 / 360|610 / 209|
|project files, first|495 / 188|457 / 165|
|project files, again|466 / 155|386 / 121|

Keys in the open picker did not clearly change. `test/palette.test.mts` counts the batches of 5,000 files (10 at most).

### Typing in a big file

Profile of 0.24.0 with 30 keys typed into a 13 MB log (160,000 lines): drawing took about 1% of the
work. 52% went to the word list for completion, which a worker made again from the whole text after
every pause, and 32% to crash recovery, which copied and wrote the whole text five times a second
while typing, on the thread that handles the keys (80–245 ms each time).

- Recovery now appends the edits since the last checkpoint to the record when the text is longer than
  64 Ki characters. The interval, the fsync and the atomic first copy are as before. The text is copied
  again when the edits grow to half its length, when the file on disk changed, or when an append failed.
- The word list of a big buffer is made again at most once in 5 s per million characters (10 s at most)
  while it is edited; the first edit after a rest still shows after 150 ms. Words near point do not come
  from this list.

Keys at a person's pace (250 ms of quiet after each), four rounds of 31 keys, the builds taking turns; mean of
all threads per key:

|File|0.24.0, M instr / CPU ms|recovery|recovery and word list|
|---|---:|---:|---:|
|13 MB log|831 / 219|479 / 105|34 / 11|
|code.ts (`src/editor-core.ts`)|172 / 45|148 / 39|55 / 18|
|1 MB JSON, one value per line|131 / 43|109 / 34|59 / 24|
|Markdown, 14,000 lines|141 / 36|134 / 36|108 / 31|

The same on the tree that is merged (0.26.0 with the reconnect repair), 30 keys a round:

|File|Before, M instr / CPU ms|After|
|---|---:|---:|
|13 MB log|868 / 156|25 / 7|
|code.ts|107 / 19|57 / 14|
|1 MB JSON|133 / 26|61 / 16|
|Markdown|151 / 25|108 / 23|

At this pace the time until a key shows did not change, for the work fits between two keys: over ten rounds the medians
of the small file and the Markdown file differ by 0.1 and 0.4 ms, those of two copies of the old build by up to 1.0 ms.
Faster typing meets that work: with 120 ms of quiet after each key, 95% of the keys in the 13 MB log showed within 47 ms
in 0.24.0 and within 17 ms with both changes (four rounds on a busy machine, so only the direction is sure).

A small file (2 KB) did not change (median 5 M). Tests count the work: 1,000 keys in a 300 KB text write one copy
and less than 100 bytes per key after it (`test/native-save-recovery.test.mts`), and five edits in a
1.7 MB text start no new word list (`test/pool.test.mts`).

Seen and left alone: in that Markdown file about a third of a key is the search for runnable blocks,
which reads the whole text (`scan` in `src/widgets.ts`): some 8 ms there, under 1 ms in a note of ordinary length.

### Keys that make the syntax tree costly

The colours come from a tree-sitter tree that each key updates. Most keys take a few milliseconds of it, but one
that leaves the text broken to its end (a lone `}`, a backtick) makes the parser read most of the file again.
Until 0.32.0 the key waited for that, up to one second. Now a key tries the reparse for 5 ms; what takes longer
goes on in one thread, the line is drawn with the colours of the old tree at their new places, and only the cells
whose colour changed are drawn again when the new tree comes. Commands that must be exact (structural selection,
indentation, the list of definitions) still wait for it, for at most one second.

Time from the key to the end of its redraw in a pseudo-terminal, median of 10 in ms, 0.31.0 and this change taking
turns case by case (December 2026; 20 processors at a load of 14 to 32, so read the medians to a few milliseconds
only):

|File, line|Key|As plain text|0.31.0: key / deleting it|Now|
|---|---|---:|---:|---:|
|all-packages.nix (nixpkgs), 941|`}`|2.5|405 / 64|9.6 / 10.1|
|all-packages.nix, 9000|`x`|2.7|11.8 / 13.5|9.7 / 9.8|
|lodash.js, 1|backtick|2.3|114 / 48|8.3 / 3.4|
|lodash.js, 8000|`x`|2.2|6.9 / 7.2|6.6 / 7.8|
|test_typing.py (CPython), 633|`#`|4|111 / 110|9.9 / 10.0|
|parser.ts (TypeScript), 1|backtick|2.3|25 / 64|8.0 / 9.2|
|btree.c (SQLite), 151|`*` after `/`|1.7|30 / 18|8.6 / 9.5|
|validation.go (Kubernetes), 5369|backtick|2.7|39 / 28|9.5 / 9.6|
|acme.sh, 1|`x`|3.6|82 / 83|9.2 / 9.1|

Measured again on the merged tree at a load of 15 to 17, 0.31.0 against 0.32.0: `}` 409 against 8.9 ms, the backtick in
lodash.js 106 against 8.5, `#` 62 against 9.6, `*` after `/` 35 against 8.2.

The new colours follow after what the parse takes: about 0.4 s for the first line of the table, 0.1 s or less for the
others.

5 ms, because over 80% of the letters typed inside a word are then parsed on the key in 6 of 11 files of 10,000 to
63,000 lines (with 3 ms in 4 of them; in all-packages.nix and btree.c a letter takes 8 to 16 ms, so none is). The
edit with its try took 5.1 to 6.7 ms (median of 10) in 12 such worst cases. Freeing a big old tree takes 8 to 50 ms,
so the thread does that too.

An incremental parse can also give another tree than a whole parse of the same correct text; in Go a letter typed and
taken back left wrong colours. So once nothing was edited for half a second the thread parses the text whole, and
that tree is taken where it differs. A key stops that parse. It costs one whole parse per pause (0.05 to
0.7 s of one processor for the files above) and, while it runs, the memory of a second tree.

### Opening a big source file

Until 0.33.0 a file's first parse, which reads all of it, ran where keys are handled, and one that needed more than a
second was given up: the file had no colours. Now the first parse goes the way of the others: tried for 5 ms, then
the thread goes on with it. The text is plain until its tree is there, then the colours come without a key. A file
of up to about 500 lines is parsed within the 5 ms and has its colours in the first drawing, as before.

How long the parse and the colours of the first 50 lines hold the keys, and when the colours of the file are there; median of
7 in ms, the parser code alone without the editor around it (December 2026, load about 15):

|File|Lines|0.32: keys held|Now: keys held|Now: colours there|
|---|---:|---:|---:|---:|
|miniaudio.h|92,621|761|5.4|880|
|made-up C|200,000|987, 2 of 7 given up|6.3|1035|
|avx512f.rs|62,616|329|7.3|396|
|checker.ts (TypeScript)|52,220|288|6.8|306|
|test_driver.py|31,020|164|6.8|161|
|perl-packages.nix (nixpkgs)|29,313|104|7.0|109|
|btree.c (SQLite)|11,466|84|5.8|79|
|lodash.js|17,209|40|6.6|47|
|sds.c|1,496|14|5.3|19|

- Edits made meanwhile are told to the new tree when it comes, and it is parsed again from there.
- A command that must be exact waits for the first parse too, for at most one second; if that is not enough it says so,
  and works once the tree is there.
- The thread takes the newest waiting parse first. Only a file that is drawn, or that a command asks about, is parsed at
  all, so the files a session restores without showing them wait for nothing and hold up nothing; the file just
  shown waits for the one parse that is running.
- A first parse that takes the thread more than 20 s is given up for good: the text stays plain until it is opened again.
- A block of code in a note is parsed the same way, but is waited for when more blocks are shown than trees are
  kept (32), in the view of one block, and in an agent's text; a block is at most 32 Ki characters.

### One very long line

A wrapped line was laid out as one object per character of the whole line at every draw, to show a few rows.
Lines without spaces already had a shortcut; it now takes any line of 4,096 or more printable ASCII characters, with
any number of faces (`longWrap` in `src/display.ts`). It finds where the rows start and makes glyphs for the rows it
paints. Lines with tabs or other characters are laid out as before.

0.25.0's code against the same with the change, four rounds, a JSON file of 0.8 MB on one line; mean of all threads:

|Action|Before, M instr / CPU ms|After|
|---|---:|---:|
|open the file|2,013 / 424|575 / 147|
|type a key, 250 ms of quiet after it|979 / 179|239 / 40|
|move left|826 / 145|119 / 15|

Typing and moving in code.ts did not change (157 and 8 M). The test compares the rows with the ordinary layout and
allows 2,000 characters laid out one by one for a line of 90,000; before the change it was all of them.

### The desktop window

0.25.0 against main 5341cf28, five rounds, on a virtual screen with a software graphics driver. That driver's own drawing
threads are left out of the CPU time but not out of the instructions, so CPU time is the better figure here. Medians, except typing: mean per key.

|Action|0.25.0, CPU ms|5341cf28|
|---|---:|---:|
|start, empty|1,009|528|
|start with code.ts|1,248|805|
|start with Markdown, 14,000 lines|1,094|756|
|type a key in a 13 MB log|147|17|
|type a key in code.ts|35|20|
|type a key in Markdown|35|29|
|command palette, first|528|431|
|command palette, again|280|204|
|project files, first / again|151 / 109|153 / 67|

The first picture of an empty start came after 649 and 430 ms, memory after it was 264 and 216 MiB. Moving by line and by half page
did not clearly change, nor did keys in an open picker. (In the Markdown file many half-page keys did nothing: in these builds `C-d` stops at the end of a code
block. That is a fault, not a speed.) At this pace the time until a key shows did not either (10–14 ms).
A window at rest does almost nothing (0.3 M instructions in 5 s). Times on a real graphics card were not measured.

### The browser version

`edwin --web` with its own daemon and front, in a headless Chromium with a fresh profile; 0.25.0 against 5341cf28, four rounds,
medians of all of the browser's processes:

|Action|0.25.0, M instr / CPU ms|5341cf28|
|---|---:|---:|
|page opens, first visit|4,048 / 1,492|4,071 / 1,337|
|page opens again|4,116 / 1,247|4,150 / 1,413|
|line down in Markdown|50 / 22|50 / 20|
|type a key in Markdown|137 / 36|89 / 33|
|type a key in a long code block|85 / 36|84 / 28|
|page at rest, 10 s|643 / 211|702 / 215|

Nothing here clearly changed; the start fix is a snapshot of the native program and does not reach the page. The page opens in about half a
second. The palette first seemed dearer (320 → 560 M when opened again), but twelve openings in a row cost the same in both (272 and 274 M).

### The agent list and tree

A made-up hub with 301 agents, one of them with a history of 7,500 entries; the terminal program, 0.25.0 against 5341cf28, four
rounds, medians:

|Action|0.25.0, M instr / CPU ms|5341cf28|
|---|---:|---:|
|list opens, first time|419 / 150|782 / 261|
|history opens|5,029 / 1,447|5,819 / 1,753|
|line up in the tree|8 / 4|7 / 5|
|a step arrives, 5 s|500 / 144|491 / 132|
|open tree at rest, 10 s|896 / 240|919 / 337|
|a text file at rest, hub configured, 5 s|8 / 54|8 / 57|

- Only the first opening of the list costs more; the second to fifth cost the same in both (three rounds of their own). As with the
  palette, this is probably work that the start no longer does; not traced. The start saves more than four times as much.
- The history varied from 2,899 to 6,208 M in 0.25.0, so its difference is not established.
- **An open tree was drawn again at every poll.** `agent-tree--poll` runs every 2.5 s and ended in `agent-tree--render!`, which laid out the
  whole history also when nothing came: some 225 M instructions each time in this history. A key at that moment waited for it: one line up in
  twenty cost about 200 M / 55 ms instead of 7 M / 5 ms.
- **A configured hub kept Edwin awake.** `event()` in `native/js/ai-runtime.mts` asked for the next piece of the hub's stream every 8 ms:
  about 1% of a core at rest, against almost nothing without a hub.

Both were so in 0.25.0, and 0.27.0 changes both: the poll draws only when something is new, and after two quiet seconds `event()` asks
every 64 ms. 5341cf28 against the released 0.27.0, three rounds, medians and the 95th percentile of the single keys:

|Action|5341cf28, M instr / CPU ms|0.27.0|
|---|---:|---:|
|a text file at rest, hub connected, 10 s|22 / 124|2.5 / 18|
|open tree at rest, 10 s|809 / 289|149 / 59|
|line up in it|7.8 / 6; 95th 165 / 51|7.7 / 3; 95th 75 / 19|
|open tree, agent running, 10 s|684 / 244|648 / 160|
|line up in it|11 / 6; 95th 225 / 48|11 / 5; 95th 183 / 40|
|a step arrives, 5 s|433 / 158|254 / 142|

- The first three rows held in every round. The machine was busy, so instructions count more than times. The arriving step varied
  from 239 to 692 M in both builds: its difference is not established.
- The price: a model's first words after five quiet seconds come 29 ms after they are sent, not 15 (medians of 12). After no pause or
  one second the builds do not differ clearly (78 and 87 ms, 16 and 15 ms).

### Memory over three hours

One terminal per row, side by side for three hours at a person's pace: four files (TypeScript, Scheme, Markdown, Rust), a
jump, half pages, a search, a picker, and in the editing rows a typed line in each file on every lap. One run on a busy
machine. Anonymous resident memory in MiB; "new" is 5341cf28.

| | Start | 10 min | 1 h | 2 h | End | of it: JavaScript, compiled code, native at the end |
|---|---:|---:|---:|---:|---:|---:|
| 0.24.0, editing | 135 | 292 | 365 | 395 | 397 | 252, 9, 136 |
| new, editing | 112 | 269 | 354 | 364 | 364 (2 h 50) | 221, 9, 134 |
| new, only reading | 111 | 216 | 236 | 243 | 244 | 121, 7, 116 |

- It levels off: the second hour added 10 MiB in the new build editing and 7 reading, and what was left of the third 0 and 1. None of the parts keeps growing at a
  rate that matters.
- What it has taken it keeps: five minutes of rest gave nothing back, and forced collections of the whole heap 4 MiB in 0.24.0 and
  nothing in the reading row. The editing row of the new build ended before that, at a wait for the disk (next section).
- A line down cost about 5 M instructions after ten minutes and at the end. Other actions were not compared.
- An earlier run of one hour with cb43ef06 gave the same picture (0.24.0 331, new 341 editing, 239 reading after an hour).

### Waiting for the disk

Until 0.28.0 all of Edwin's own state was written on the thread that handles the keys, and each write waits until the disk has it
(`fsync` of the file and of its folder). Typing one word of nine letters into a file of 2,000 lines made 17 such waits: the recovery
record, the file's undo history (`file-history`) and the settings store (`storage.json`, also after a search). On a quiet disk a wait
takes about 1 ms and nobody feels it. On a busy one the keys wait as long as the disk does. A watch of 40 minutes with 5341cf28 and
0.24.0 (26,505 keys in each of three editors) found eleven keys that waited longer than 0.4 s, the longest 1.2 s. In ten of them the key
thread slept in the file system: in `fsync`, but also in opening, writing and renaming a file. The eleventh is not explained.

After 0.28.0 one thread (`edwin-state`, `native/src/state_io.rs`) writes the undo history and the settings, in the order they were asked for.

- At most one write of each kind is under way. What changes meanwhile goes with the next one, so a slow disk piles nothing up.
- Quitting, restarting, suspending and a termination signal wait for the last write.
- Recovery still writes on the key thread: its promise is that the text is safe. Its share of the waits is therefore still there.
- `:w` no longer waits for the history record. A kill right after it can lose the last step of the history, not the file.
- With the state folder inside the repository, Git status reads directories only while no such write is under way: a rename
  within its pass over them would refuse the status.

The released 0.27.0 against the change:

|Slow disk|0.27.0|Change|
|---|---:|---:|
|every `fsync` 300 ms longer (strace), 96 keys typed: all waits|41.0 s|11.6 s|
|the same, longest wait|1.50 s|0.30 s|
|the same, median|192 ms|6 ms|
|disk kept busy, 12 minutes: keys that waited over 0.4 s|53 of 8,370|32 of 8,680|
|the same, sum of these waits|40.2 s|22.9 s|
|the same, longest wait|2.28 s|1.79 s|

- In the first test all `fsync` left on the key thread were recovery's.
- The busy disk had 256 MB written and synced every five seconds, and small files made, synced and renamed without a pause. Both editors
  ran side by side, one run. What the key thread waited for was recorded, but not for which file.
- The watch did not cover an editor attached to `edwind`, an agent hub or a language server.
- On a quiet disk typing costs what it did: ten rounds in eight files, instructions within 3% and no difference in time. Pin both builds
  to cores of one kind (`taskset`) for this. Left free on a processor with fast and slow cores, five rounds showed a difference that
  0.27.0 entered twice did not confirm.

### Looked at and left alone

- **Command palette, file and buffer pickers, opened again.** About half of the work is V8's helper threads compiling
  Edwin's code, not collecting garbage. It falls as the pickers are used: buffer list 346 → 90 M over four openings.
  V8 throws away the compiled ranking loop once as it leaves it, about 9 ms of 170 per opening of the palette.
- **To the end of a big log.** 22 → 89 M against the last measured commit. After some 10 jumps the new build takes 5 M; the
  old one was not measured that warm, so warm-up is the likely reason, not a proven one.
- **Next search match.** 8 M when a match is near. A word found once in 13 MB costs a case-insensitive scan of the whole
  text, 155 M or some 50 ms (61 M at the last measured commit). A second way to search is not worth that.
- **The daemon at rest.** It works for the first 20 s (527 M instructions in each 10 s), then 4–5 M per 10 s.
- **Agenda.** Under Node with 1,000 synthetic tasks: 250–280 ms to open, 2–3 ms (median) to the next line.

### Rejected: keeping compiled functions in the startup snapshot

`create_blob` drops the functions' code (`FunctionCodeHandling::Clear`), so `Keep` looked like the way to a cheaper
first use. Against the start fix, four rounds, medians: an empty start 1,445 → 1,392 M, the first command palette
1,922 → 1,893 M, the first project files 444 → 427 M and the second 484 → 597 M; memory after a start 119 → 122 MiB.
A start gains 4% and first use nothing clear.

### Rejected: marking Scheme vectors with a private field

Vectors made by Scheme are remembered in a `WeakSet`. Marking them with a private class field instead
showed in a profile as cheaper. Against 0.24.0, four rounds of the pickers, Git status and start
scenarios: 27,532 → 27,281 M instructions in total (medians, 0.9% less, less in every round). No
action a person waits for changed clearly: the first command palette 1,630 → 1,633 M, an empty start
3,076 → 3,089 M, Git status 457 → 462 M. The lists that seemed cheaper were opened four times
each and varied more than the difference. Not worth a second representation; do not try it again
without a workload dominated by vector allocation.
