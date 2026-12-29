# Edwin Scheme on editor commands

**Trial result: proceed with the outline port.** On this machine none of the four operations took ten times its TypeScript time, in either evaluator. The closest was the shipped line-by-line paragraph motion in a generator editor (7.60×). A different Scheme implementation using literal searches reached the same destinations in 32.60 rather than 194.84 µs per counted motion. This compares implementations; it does not isolate a language or primitive-crossing penalty. No speed threshold is part of this benchmark.

## Reproduce

From the repository root with Node 24, run `node test/scheme-editor-bench.mts`. `--small` uses 100 lines and one layout to check the workload, not to predict large-file performance. Baseline editor: `57ac537`. Node v24.22.3, Linux x64, Core i5-13500. No workers, rendering, network, CPU pinning or forced GC. These are command times in a headless editor, not key-to-draw latencies or a standalone Scheme VM benchmark.

Each language/mode/layout boots a separate editor. TS uses `L.CMD`; Scheme uses compiled `define-command` bodies and only already-shipped primitives. In both cases each invocation goes through `feedKey('<cmd:name>')` and `whenIdle`, including interactive arguments, command hooks and undo finalization; it does not parse a Scheme expression on each invocation. Each batch starts with the same fresh, writable, unnarrowed Markdown buffer in Emacs state. Ten-line sections contain ATX headings at depths 1–6, prose, links, indented text, lists and blank lines; 10,000 lines, no final newline. This is a private buffer initialized from a string, not a fragmented collaborative rope.

Fixture construction, command registration, buffer setup, result checking and disposal are outside the clock. Each sample is elapsed time divided by actual dispatches. Median of seven samples after three warmups per layout; three independent V8 seeds, matched across languages, alternating process order, concurrent recompilation off. Times are medians of layout medians. Ratios are medians of the **paired layout ratios**, not divisions of the displayed columns. Ranges below are across layouts, not confidence intervals.

## Work and correctness

- **Motion:** move 16 paragraphs per command (or to EOF), across the entire document. The actual `}` motion is already Scheme, not TypeScript. Both line walks test empty/nonempty lines, but TS keeps a local cursor and reads the rope directly; `evil-forward-paragraph` updates editor point, uses `save-excursion` and converts characters for its tests. The bulk-search pair changes the algorithm on **both** sides. A preallocated vector records **every** destination; the line-based oracle checks them, EOF and unchanged text.
- **Operator:** stock `evil-ex-join` versus Scheme reading the same Ex range/bang interactive arguments, deleting the newline and indentation and conditionally inserting a separator. 64 consecutive joins near the midpoint. Checks complete resulting text, point at the final join, modification and one undo node per dispatch. This measures the default two-line join, not every Ex argument.
- **Scan:** collect ordered one-based `(start, level)` rows for all 1,000 outline headings. TS uses the outline's `\n#` rope search and `Markdown.headingLevel`; Scheme uses `string-search-all`, `markdown-at-heading-p` (same lexer) and `skip-chars-forward` for the level. This is ATX outline syntax, not a second Markdown parser. Four scans of each fresh buffer allow normal lexer caches; no result cache. Checks every row and unchanged point and text. This timing does not cover Setext, fenced examples, or arbitrary Markdown syntax distributions.
- **Candidates:** rebuild the production `Complete.fileCandidates("./bench-notes/sec")` results or their Scheme equivalent from `directory-files`. Same real in-memory saved-file store: 1,000 paths plus the exact prefix. Both enumerate/sort, strip the prefix, case-fold, exclude the exact input, match, annotate and cap at 200 of 250 matches. Checks all ordered labels, scores and annotations. Eight fresh result lists; no disk I/O, fuzzy ranking, or popup painting.

## Benchmark output: elapsed µs per command

| Work (commands/sample) | Direct TS | Direct Scheme | Scheme/TS [range] | Generator TS | Generator Scheme | Scheme/TS [range] |
|---|---:|---:|---:|---:|---:|---:|
| Paragraph, line walk (63) | 22.86 | 112.41 | 4.72× [4.71–4.94] | 25.51 | 194.84 | 7.60× [7.08–8.25] |
| Same motion, bulk search (63) | 10.33 | 27.09 | 2.64× [2.34–3.08] | 8.91 | 32.60 | 3.59× [3.43–3.77] |
| Join lines (64) | 43.38 | 54.05 | 1.22× [1.20–1.29] | 43.04 | 54.77 | 1.27× [1.23–1.29] |
| Headings (4) | 270.23 | 938.56 | 3.43× [3.36–3.50] | 236.12 | 1013.44 | 4.49× [3.40–4.76] |
| File candidates (8) | 284.25 | 467.46 | 1.64× [1.61–1.70] | 343.68 | 478.91 | 1.39× [0.95–1.44] |

## Where the time goes

Separate diagnostic batches on the last layout sample V8 self time at a requested 100 µs interval. The executable prints the sample count and five busiest source sites per workload. Samples are sparse on the fastest paths; they locate costs, not precise percentages. For heap traffic, independently sum the change in used V8 heap and the bytes reclaimed during the batch (`v8.GCProfiler`); median of three, per command. This includes dispatch, temporaries and results; it estimates allocation, **not** retained memory, native allocations or time spent allocating.

| Work | KiB/command, direct TS → Scheme | KiB/command, generator TS → Scheme | Where Scheme samples landed |
|---|---:|---:|---|
| Paragraph, line walk | 7.4 → 255.2 | 7.0 → 587.3 | Direct: `makeCall`'s application closure 20%, `char-after` 14%, lambda entry 13%. Generator: loop node 32%, compiled call node 12%, `applyG` 7%. Each visited line tests a Scheme predicate using `save-excursion`. |
| Paragraph, bulk search | 7.3 → 27.9 | 7.3 → 29.7 | The string search skips whole paragraphs. Application closure still accounts for 32% / 34% of direct / generator samples, but far fewer calls and temporaries. |
| Join lines | 18.1 → 21.8 | 18.1 → 24.6 | `lineNo` alone: 43% / 38%. Both pay for line addressing, text changes and undo; Scheme's extra calls are a smaller part of the command. |
| Headings | 297.5 → 1192.0 | 299.3 → 1546.4 | `skipChars` (build/test character-set regexp) 17% / 23%; application closure 18% / 23%. Scheme materializes match positions and filtered result lists and calls back into the editor for each match. TS obtains position and level together. |
| File candidates | 163.0 → 651.7 | 162.6 → 1006.6 | Store enumeration still accounts for 39% / 41%. On top: one callback per file, string primitives, argument frames, and conversion between lists and arrays in `filter-map` and `take`. |

Matched call-cost control: the same compiled 50,000-iteration sum, either adding a lexical point value or calling `(point)` each iteration. Elapsed ns/iteration: **66.8 → 78.4** direct (+11.6); **56.3 → 63.6** generator (+7.3). This estimates the *incremental* cost of a cheap zero-argument primitive at this call site, not a fixed fee for every primitive. `skipChars`, for instance, does real work beyond entering TS. Median GC pause per counted line-walk motion was 3.1 µs direct, 3.7 µs generator; all other median pauses rounded to 0.0 µs. A command can allocate substantially without collecting in that batch. Call dispatch, allocating frames and running primitive bodies overlap: these observations do not support an additive evaluator/FFI/allocator time breakdown.

## What crossed the boundary for the outline port

The commands, including Evil operators, are in `scm/outline-{headings,folds,edit}.scm`.
Scheme decides which headings count as children or siblings, where to move point,
what to edit, what remains visible, and the next step of a cycle. The host owns the
rope, lexer/fence index, closed ranges and supplied fold handles. There is no host
command to compute a subtree, generate the overview or apply a heading edit.

| New host surface | Why the existing interface wasn't enough |
|---|---|
| `buffer-find-string` | A bounded, exact rope search in either direction without moving point, allocating a buffer-sized substring, or clobbering match data. |
| `markdown-heading-level`, `markdown-fence-bounds` | Expose facts from the same cached lexer used by the rest of the editor. The old predicate returned only a boolean at point; duplicating fenced-code and front-matter parsing would introduce a second grammar. |
| `markdown-outline-headings` | Return ordered `#(start level line-end)` lexer facts in one call for a heading picker or whole-outline view. No folding policy, mutable index or new keystroke-time work. |
| `md-valid-fold-header?` (edit callback only) | Classify just the physical header being validated. Ordinary lexer queries remain narrowed even inside the callback. |
| `markdown-list-continuation` | Read the continuation prefix, indentation length and empty-item flag once. `RET` and `M-RET` use the same numbering and lexer mechanism, but keep their different edit policies. |
| `replace-region`, `narrow-to-region` | Use the same read-only, marker, point and restriction semantics as host commands. Delete, `goto-char` and insert change intermediate point; `widen` by itself can't install a restriction. |
| `closed-fold-at`, `owner-fold-at`, `fold-closed?`, `fold-reveal` | Query a closed interval or the actual live owner target and reveal a hidden position. An open target remains toggleable; a closed mode fold may have identical offsets. `fold-hidden-p` alone can't distinguish those states. |
| `fold-ranges` (optional mode-only flag), `replace-fold-range!`, `set-fold-ranges!` | Mode ranges follow edits but owner offsets expire. Repeated `make-fold` calls would create the wrong kind of handle, lose overlap precedence and repeatedly publish intermediate global views. |
| `fold-catalogue-generation` (read-only variable); `buffer-size` (optional whole-buffer flag) | Reset per-buffer cycling on catalogue replacement, not on ordinary edits to visibility; distinguish actual EOF from a restriction without widening. |

Contracts: [buffer operations](live-scheme.md#reading-and-editing-text-without-moving-point),
[lexer queries](markdown.md) and [fold operations](modules.md#folding-lines-in-a-view).
The Scheme command-name pattern uses ordinary anchors and alternation. There is no
new Scheme list regexp: the shared host lexer preserves Edwin's whitespace and
checkbox rules, including the distinction between configured items and literal prefixes.

### Same three outline commands before and after

Elapsed **µs per dispatched command**, 10,000 lines. Run
`node --random-seed=1 --no-concurrent-recompilation test/markdown-outline-bench.mts direct`
and repeat with `gen`. To reproduce the *before* column, run the identical harness
with `EDWIN_ROOT` pointing at a checkout of `2f977d5`. Each of nine timed batches
(after three warmups) uses a fresh buffer in the editor being measured; the
lexer is warmed before timing. No paint, no owner folds. Reported values are medians.

| Command | Direct TS → Scheme | Generator TS → Scheme | Result checked outside the clock |
|---|---:|---:|---|
| `markdown-next-visible-heading` | 19.96 → 48.06 | 18.13 → 44.25 | Final point after 64 consecutive commands; unchanged text |
| `markdown-promote-subtree` | 126.45 → 152.82 | 111.66 → 179.14 | Complete text after promoting a parent and its one child; point |
| `markdown-content` | 956.67 → 6,990.62 | 1,281.43 → 8,331.48 | All 1,000 closed ranges including the last at EOF; point |

Motion and a two-heading edit stayed below 0.2 ms in both modes. Hiding every
entry added 6–7 ms: one bulk fold publication avoids repeated layout updates,
but Scheme still visits every heading. This is not a key-to-paint or worst-case
latency bound. The input has regular ten-line sections, not a deep or fragmented tree.

The port removed 492 lines and added 178 across production TypeScript (net −314);
it added 502 Scheme lines including the three module loads. The difficult part
wasn't the heading grammar. It was preserving open owner handles, overlapping mode
folds, marker affinity, undo and narrowed EOF without maintaining shadow editor
state in Scheme. Those mechanisms now have direct tests as well as command tests.
For another port, picker actions using `src/complete.ts`'s existing candidate
sources look cheaper than another range-owning mode; the first trial also prices
the cost of building the file candidates themselves. `src/side-diff-algorithm.ts`
looks dearer: its line/word loops have explicit work limits and run in a worker.
Move commands that *request* a diff before moving the algorithm.

### Verification of the initial port

- `node --test test/markdown*.test.mts`: 55 passed, including the 10,000-line
  keystroke budget. No existing test or assertion was changed. A separate comparison
  against `2f977d5` matched all 352 command traces (text, point, echo, folds,
  restriction and Evil state), including sparse levels, fences and EOF. All 26
  commands had retained Scheme source in both evaluators. A standalone Chromium
  frame hid the body on `zc` and showed it again on `zo`.
- `tsc -p .`, `tsc -p src`, `tsc -p native/js`: passed. Nix checks `edwin-markdown`
  (55), `edwin-scheme` (102), `edwin-native` (51) and `edwin-bench` passed.
  The existing benchmark ran all command/eval CPU and wall gates in both modes.
  Shadow-stack overhead: 8.4% geometric mean; generator/direct: 1.15×.
- The full `nix flake check` was **not green**: it stopped in `edwin-format`
  (including a missing `host.files.label` on save). Running `edit-frame` separately
  passed 62/63; its rejected-root inventory case failed. The combined headless,
  display, structural, widget-display and agent-capabilities Node suites passed
  372/373; the exception was `gg=G` on `strudel.scm`. All three failures also
  reproduced on the pre-port commit. These results do not certify the other
  flake checks that did not finish.

## Review rerun

Same harness, same 10,000-line fixtures and Node version. The first table is a
fresh three-way comparison: `2f977d5` (original TypeScript), `8d55ba9` (first
Scheme port) and `9fa3ac9` (review fixes). Times are **µs per command**.

| Command | Direct: TS → first port → reviewed | Generator: TS → first port → reviewed |
|---|---:|---:|
| `markdown-next-visible-heading` | 16.75 → 36.00 → 39.98 | 17.97 → 32.80 → 34.37 |
| `markdown-promote-subtree` | 96.34 → 119.63 → 120.61 | 99.93 → 150.39 → 159.78 |
| `markdown-content` | 768.08 → 5,722.48 → 2,968.64 | 928.62 → 6,519.92 → 5,134.72 |

Contents still visits all 1,000 headings in Scheme and publishes the ranges
once. It now consumes the lexer's start, level and line end in one snapshot.
Local motion and ordinary edits do not build it. The comparison includes the
other review fixes; it is not an isolated timing of the new primitive.

The original four-workload harness on the reviewed tree (µs per command; paired
ratios as above):

| Work | Direct TS → Scheme | Ratio | Generator TS → Scheme | Ratio |
|---|---:|---:|---:|---:|
| Paragraph, line walk | 26.92 → 113.06 | 4.28× | 25.57 → 177.11 | 7.03× |
| Same motion, bulk search | 9.49 → 25.89 | 2.81× | 7.11 → 31.58 | 4.44× |
| Join lines | 42.73 → 52.87 | 1.23× | 41.19 → 53.51 | 1.30× |
| Headings | 226.25 → 1,354.58 | 5.93× | 274.83 → 1,790.49 | 6.50× |
| File candidates | 288.57 → 474.06 | 1.65× | 304.18 → 463.52 | 1.59× |

The headings workload still uses the original public operations (including the
now-Scheme `markdown-at-heading-p`); it does **not** substitute the new snapshot.
To repeat the parity check, run `node test/markdown-outline-trace.mts BEFORE_ROOT`
with `BEFORE_ROOT` a checkout of `2f977d5`. All 352 generator traces matched.

The review rerun passed the `edwin-markdown` (82 tests), `edwin-scheme` (102)
and `edwin-bench` Nix checks. The benchmark gates were unchanged: shadow-stack
overhead was 8.8% (layout minimum 8.0%, limit 10%); generator/direct was 1.18×
(layout minimum 1.16×, limit 3×). The three TypeScript checks passed. The
standalone Chromium frame hid and restored the body in two windows on idle
fold publication, without a keystroke. The structural suite still had the
pre-existing `strudel.scm` indentation failure (221/222 passed).

## Picker commands

The first group is `consult-buffer` (C-x b / SPC b b), `find-file`
(C-x C-f / SPC f f), and `execute-extended-command` (M-x). There is no
usage telemetry; these are the primary buffer, path and command bindings.
Scheme chooses the sources, prompts and actions. The host still matches, ranks,
renders, runs the recursive minibuffer edit and handles file backends.

Run `node --random-seed=1 --no-concurrent-recompilation test/picker-bench.mts direct`
and repeat with `gen`. For the before column set `EDWIN_ROOT` to a checkout of
`b585550`. Node 24.22.3, headless Linux x64 on a Core i5-13500; workers off.
Each run loads 10,000 saved files. Command completion uses the real command
registry; recent and project sources retain their normal limits. This is not
a network or paint benchmark. Each entry is the median of 21 samples after five
warmups, in **ms**: open through the first ranking, type the query through
ranking, press RET through command idle (or through the next prompt for
`project-switch-project`). Each acceptance is checked. Project inventory
settling between opening and typing is outside the clock. The mode is the
editor's evaluator mode; waiting on minibuffer input uses a cooperative thread
in either mode.

| Picker | Direct TS → Scheme (open / filter / accept) | Generator TS → Scheme (open / filter / accept) |
|---|---:|---:|
| `consult-buffer` | 2.101 / 0.974 / 0.079 → 9.807 / 1.493 / 0.225 | 2.290 / 1.044 / 0.112 → 6.644 / 1.381 / 0.165 |
| `find-file` | 2.321 / 0.980 / 0.081 → 3.386 / 1.287 / 0.220 | 2.865 / 1.123 / 0.126 → 4.028 / 1.604 / 0.263 |
| `execute-extended-command` | 0.581 / 0.506 / 0.081 → 0.990 / 0.412 / 0.136 | 0.610 / 0.535 / 0.090 → 1.095 / 0.383 / 0.122 |
| `switch-to-buffer` | 0.025 / 0.034 / 0.025 → 0.040 / 0.047 / 0.038 | 0.027 / 0.034 / 0.027 → 0.034 / 0.036 / 0.030 |
| `consult-recent-file` | 0.034 / 0.072 / 0.030 → 0.084 / 0.128 / 0.056 | 0.035 / 0.070 / 0.032 → 0.056 / 0.087 / 0.041 |
| `bookmark-set` | 0.028 / 0.037 / 0.042 → 0.058 / 0.047 / 0.089 | 0.032 / 0.040 / 0.045 → 0.077 / 0.067 / 0.107 |
| `bookmark-jump` | 0.023 / 0.028 / 0.030 → 0.049 / 0.038 / 0.064 | 0.022 / 0.026 / 0.026 → 0.048 / 0.042 / 0.054 |
| `bookmark-delete` | 0.023 / 0.031 / 0.025 → 0.057 / 0.047 / 0.039 | 0.026 / 0.034 / 0.026 → 0.077 / 0.081 / 0.065 |
| `project-find-file` | 1.136 / 0.059 / 0.048 → 2.230 / 0.142 / 0.146 | 1.216 / 0.073 / 0.060 → 3.202 / 0.217 / 0.186 |
| `project-switch-project` | 1.075 / 0.140 / 0.665 → 1.829 / 0.230 / 1.058 | 1.137 / 0.142 / 0.660 → 1.413 / 0.243 / 0.924 |
| `command-palette` | 2.550 / 2.236 / 0.053 → 2.981 / 3.132 / 0.149 | 3.174 / 2.908 / 0.077 → 3.197 / 3.433 / 0.155 |
| `consult-line` | 1.239 / 1.004 / 0.044 → 6.782 / 1.346 / 0.158 | 1.319 / 1.079 / 0.049 → 8.398 / 1.408 / 0.146 |
| `consult-imenu` | 128.146 / 1.063 / 0.099 → 6.327 / 1.269 / 0.146 | 133.419 / 1.080 / 0.101 → 9.820 / 1.307 / 0.138 |

No measured median crossed 16 ms from below. The largest Scheme median was
9.820 ms. The Imenu opening speedup replaces a per-row linear duplicate check
with a keyed lookup; it is not a language speedup.

The host surfaces below describe the initial port; the review follow-up records
the replacement of the two source-specific readers and the duplicate formatter.

| Host surface | Why the existing interface wasn't enough |
|---|---|
| `completing-read` options | The existing reader didn't expose history/ranking kind, default, display labels, annotations, ordering or selection/exit callbacks. `show-completion-candidates` is point-local Corfu, not the searchable minibuffer. |
| `command-completion-names`, `buffer-completion-names`, `other-buffer` | Snapshot the minibuffer's actual command registry and eligible buffers, and use the selected window's MRU default. `buffer-list` includes internal buffers and doesn't identify the default. |
| `command-completion-annotation`, `buffer-completion-annotation`, `file-completion-annotation`, `file-display-name` | Reuse the host's lazy documentation, buffer metadata, file annotations and escaped path display without duplicating them in Scheme. |
| `saved-file-names` | `directory-files` can read an actual directory on browser or SSH backends; this names the saved-file store and can omit visited paths in one pass. |
| `read-file-name`, `%resolve-visit-path`, `visit-file` | The path reader handles per-directory completion and backend boundaries; path resolution distinguishes a directory from a file and retains its backend. `visit-file` opens a file without repeating that lookup. A plain minibuffer query and `server-eval-async` cannot cover local, browser, SSH and served backends with the same routing. |
| `%dispatch-selected-command`, `current-message` | Plain `call-interactively` does not install the selected command's loop identity, preserve the prefix through that invocation, or replay multiple cursors. Scheme uses the echo state to decide whether to offer a key hint. |
| `bookmark-records`, `store-bookmark!` | No Scheme interface exposed the existing persistent bookmark table. The primitives preserve its disk representation; Scheme chooses how to capture, display, reopen, jump to and forget a record. |
| `%read-preview-candidate` | Static completion tables do not receive paged inventory updates, keep the same highlight across reranks, or cancel stale remote previews. Scheme declares the sources, filter prefixes and group order; the reader streams candidates and returns data, not an action. |
| `%read-project-folder`, `%switch-project-tab` | `project-folders` waits for the entire inventory; the reader must offer the default immediately and cancel on exit. The tab primitive exposes the existing lifecycle result so Scheme can decide whether to open the project-file picker. |
| `%visit-listed-file`, `%open-brain-choice` | A project result must retain its listed local or served backend, not route again by pathname. second-brain commands do not expose opening a specified catalogue ID as a buffer data operation. |
| `%buffer-lines`, `%absolute-line-position`, `%point-preview` | The line picker has always offered absolute lines, even in a narrowed buffer. `buffer-string` is restricted, and `goto-char` in a reader callback would move the minibuffer rather than its originating buffer. The preview restores the old point and window start on request. |
| `%buffer-definitions`, `%markdown-heading-facts`, `%lsp-document-symbols` | Read bulk facts from the existing grammar tags or fallback lexer, Markdown heading index, or the document's LSP. Existing Markdown positions alone have no display title; the LSP may time out or invalidate its result. Scheme chooses the source, distinguishes duplicate labels and moves point. |

`switch-to-buffer` reuses `get-buffer-create` and `set-window-buffer`;
`consult-recent-file` reuses `recentf-list` and the file visitor. Neither adds a primitive.

The in-buffer Corfu keys and CAPF sources (word, path, Scheme, Markdown links
and LSP) stay with the completion engine; these complete text rather than
dispatching a navigator or a command. `:marks` and `:registers` display reports;
the mark motions and register commands read one key, not a candidate list.

Outside this group, grep and workspace-symbol pickers (`consult-grep`,
`project-find-regexp`, `consult-eglot-symbols`) still combine search jobs,
stale-result checks and preview/visit lifecycles in TypeScript. `kill-buffer`
still owns buffer disposal and reference cleanup in the host. Feature-local
prompts (for example LSP code actions, second-brain editors, themes, snippets, VC and
layouts) are not part of this general navigation group.

### Review: assemble and refresh navigation sources in Scheme

The host now exposes `%project-inventory` (cancellable vectors of raw paths)
and `%request-brain-rows` (cancellable query results). The generic
`%read-live-candidates` accepts ordered groups of caller-supplied rows and
append/replace batches, then runs the existing ranker and recursive edit.
Static `completing-read` has no producer lifetime or batch update interface.
`%make-side-preview` owns only the detached window and cancels superseded
reads; `%preview-file-annotation` reports backend/visit metadata without
visiting the file. `picker-project.scm` groups and annotates the rows, derives
and deduplicates project folders, merges second-brain results, and chooses what to
preview and visit. `file-path-display` replaces `file-display-name`.

The same harness, before (`c8f4814`) and after the reader split. `--wide` also
puts the fixture files in separate top-level folders, so the project chooser
ranks up to 5,000 distinct folders. These are **ms** per open / filter / accept
step, with the same warmups and medians as above. The inventory still settles
between open and filter, outside the clock; it publishes bounded batches.

| Picker | Fixture | Direct before → after | Generator before → after |
|---|---|---:|---:|
| `project-find-file` | original | 1.673 / 0.072 / 0.091 → 5.006 / 0.073 / 0.090 | 1.408 / 0.065 / 0.072 → 4.794 / 0.096 / 0.095 |
| `project-switch-project` | original | 1.137 / 0.142 / 0.723 → 3.788 / 0.160 / 0.785 | 1.448 / 0.156 / 0.899 → 3.308 / 0.167 / 0.739 |
| `command-palette` | original | 2.752 / 2.255 / 0.093 → 10.396 / 2.291 / 0.107 | 2.479 / 2.568 / 0.083 → 9.581 / 2.453 / 0.106 |
| `project-find-file` | wide | 1.992 / 0.062 / 0.092 → 4.599 / 0.076 / 0.091 | 1.963 / 0.065 / 0.074 → 4.978 / 0.079 / 0.094 |
| `project-switch-project` | wide | 3.153 / 2.009 / 0.764 → 8.356 / 2.254 / 0.894 | 3.513 / 2.080 / 0.798 → 8.268 / 2.231 / 0.828 |
| `command-palette` | wide | 3.159 / 2.655 / 0.100 → 10.766 / 2.618 / 0.108 | 3.453 / 2.907 / 0.110 → 9.784 / 2.551 / 0.096 |

No measured median step exceeded 16 ms. Both old readers were removed.

## Region case, paragraph fill and line joining

Run `node --random-seed=1 --no-concurrent-recompilation test/scheme-moves-bench.mts direct`
and repeat with `gen`. Set `EDWIN_ROOT` to a checkout of `e885bf83fe` for the
TypeScript baseline. Headless Node 24.22.3 on Linux x64, workers off; these are
median dispatch-to-idle milliseconds (21 samples after five warmups), with
10,000 surrounding lines on each side. Set-up keystrokes, including the
Ex prompt and the operator prefix, are outside the clock. Each edit is checked.
The sparse fixture changes one character in a 64,001-unit region.

| Key/command | Direct: TS → Scheme (ms) | Generator: TS → Scheme (ms) |
|---|---:|---:|
| `upcase-region` | 3.306 → 0.198 | 3.220 → 0.213 |
| `downcase-region` | 3.285 → 0.159 | 3.242 → 0.226 |
| `capitalize-region` | 3.442 → 0.173 | 3.282 → 0.157 |
| `upcase-region` (sparse) | 3.163 → 0.551 | 3.018 → 0.529 |
| `M-u` (`upcase-word`) | 3.441 → 0.198 | 3.249 → 0.221 |
| `M-l` (`downcase-word`) | 3.352 → 0.194 | 3.327 → 0.225 |
| `M-c` (`capitalize-word`) | 3.326 → 0.211 | 3.233 → 0.260 |
| `gUw` | 3.246 → 0.183 | 3.392 → 0.203 |
| `guw` | 3.342 → 0.165 | 3.434 → 0.179 |
| `fill-paragraph` (96 comment lines) | 0.215 → 1.294 | 0.205 → 1.135 |
| `12J` | 0.170 → 0.768 | 0.163 → 0.669 |
| `12gJ` | 0.107 → 0.172 | 0.112 → 0.209 |
| Visual `J` (12 lines) | 0.142 → 0.240 | 0.149 → 0.300 |
| `:.,.+11j` | 0.251 → 0.523 | 0.255 → 0.594 |

Region case uses existing Unicode string operations and replaces just the
changed span. Most of the speedup is avoiding a whole-buffer copy and diff,
not faster character conversion.

Paragraph fill uses existing bounded text reads and string/regexp operations.
The narrowing edges now delimit the paragraph; no temporary widening.
The host still runs automatic fill after self-insert.

Joining uses bounded line positions, skips indentation only for the spaced
variant, and leaves each join in the invoking command's undo group. None of
these moves added a host primitive or crossed 16 ms in the measurements.

## Window commands, Ex line edits, and quick calculator

Run `node --random-seed=1 --no-concurrent-recompilation test/scheme-cheap-bench.mts direct`
and repeat with `gen`. The TypeScript baseline is `8b31af7838` (set `EDWIN_ROOT`
to that checkout). Node 24.22.3 on Linux x64; workers off. Each value is the
median dispatch-to-idle time in milliseconds over 21 samples after five
warmups. The window prefix, Ex input and calculator typing are outside the
clock. Results are checked after each sample.

| Key/command | Direct: TS → Scheme (ms) | Generator: TS → Scheme (ms) |
|---|---:|---:|
| `other-window` (`C-x o`) | 0.031 → 0.052 | 0.027 → 0.125 |
| `evil-window-prev` (`C-w W`) | 0.026 → 0.044 | 0.025 → 0.101 |
| `evil-window-new` (`C-w n`) | 0.040 → 0.060 | 0.078 → 0.062 |
| `:sort` (10,000 lines) | 4.003 → 4.930 | 4.191 → 4.764 |
| `:sort! iu` (10,000 lines) | 8.905 → 9.058 | 8.362 → 10.397 |
| `:sort n` (10,000 lines) | 18.145 → 8.186 | 16.673 → 7.760 |
| `:4999,5001m5010` (10,000-line buffer) | 0.600 → 0.156 | 0.539 → 0.175 |
| `:4999,5001t5010` (10,000-line buffer) | 0.560 → 0.125 | 0.527 → 0.148 |
| `quick-calc` (open / RET) | 0.012 / 0.035 → 0.073 / 0.639 | 0.011 / 0.033 → 0.064 / 0.348 |
| `quick-calc` (32 function calls; open / RET) | 0.016 / 0.067 → 0.079 / 2.227 | 0.020 / 0.075 → 0.077 / 1.546 |

Window selection and the split engine are unchanged; Scheme chooses the next
view and the buffer to display.

The sort input is deterministically shuffled. Calling Scheme from the sort
comparator took 37.814 / 32.445 ms for plain sort (direct / generator),
37.339 / 33.659 ms for `! iu`, and 40.103 / 31.244 ms for `n`. The shipped
version computes each key once in Scheme and uses the existing native
`order-by-columns` comparator. It handles infinite numeric keys as well as
finite ones; lines without a number have key `-inf.0`. Scheme owns sort
options, deduplication, and the edit. Move and copy reuse the Ex address parser
through `evil-ex-address-line` (a line number, not an edit operation); the
existing interactive spec returns the selected range, not a destination
address. Only the affected accessible span is replaced.

The calculator preserves the expression grammar, without invoking the Scheme
reader or evaluator on the input. It uses four general double-precision
operations: `fl/` for IEEE division by zero, `flexpt` to avoid exact large
integer powers, and `fllog2` / `fllog10` to preserve the direct logarithms
rather than change-of-base rounding. The existing formatter gains `%g` for
significant-digit output; ordinary Scheme `format` lacked that conversion.
The host still owns the minibuffer and clipboard. No retained median crossed
16 ms from below.

## Themes and view toggles

`node --random-seed=1 --no-concurrent-recompilation test/scheme-medium-bench.mts MODE appearance`
measures 21 warm command-loop samples on a headless graphical frame. The
minibuffer open and accept steps are timed separately.

| Command | Direct: TS → Scheme (ms) | Generator: TS → Scheme (ms) |
|---|---:|---:|
| `load-theme` (open / RET) | 0.461 / 0.425 → 0.797 / 0.727 | 0.515 / 0.457 → 0.583 / 0.539 |
| `modus-themes-select` (open / RET) | 0.403 / 0.395 → 0.425 / 0.409 | 0.436 / 0.389 → 0.543 / 0.477 |
| `modus-themes-toggle` | 0.288 → 0.307 | 0.285 → 0.322 |
| `disable-theme` | 0.285 → 0.310 | 0.287 → 0.313 |
| `centered-view-mode` | 0.288 → 0.289 | 0.275 → 0.290 |
| `visual-line-mode` | 0.264 → 0.271 | 0.256 → 0.261 |
| `toggle-ligatures` | 0.284 → 0.301 | 0.298 → 0.293 |
| `text-scale-increase` | 0.246 → 0.250 | 0.572 → 0.277 |
| `text-scale-decrease` | 0.220 → 0.245 | 0.556 → 0.261 |
| `text-scale-adjust` (reset) | 0.315 → 0.326 | 0.668 → 0.347 |

`display-preference` exposes renderer settings rather than raw page attributes;
it preserves per-host palette restoration. `theme-dark?` could only query,
and `set-ligatures!` could not read the setting. `frame-text-size` exposes the
selected frame's current and baseline logical sizes; `set-font-size!` did not
provide those and changes the page default on web. No median crossed 16 ms.

## Syntax motions and transpose

The `syntax` group of `test/scheme-medium-bench.mts` uses 10,000 Lisp forms
with point in the middle. It times each command from dispatch to idle.

| Command | Direct: TS → Scheme (ms) | Generator: TS → Scheme (ms) |
|---|---:|---:|
| `forward-sexp` | 0.026 → 0.042 | 0.025 → 0.036 |
| `backward-sexp` | 0.014 → 0.019 | 0.012 → 0.021 |
| `down-list` | 0.011 → 0.015 | 0.009 → 0.015 |
| `up-list` | 0.012 → 0.015 | 0.009 → 0.015 |
| `backward-up-list` | 0.012 → 0.014 | 0.008 → 0.016 |
| `forward-list` | 0.012 → 0.014 | 0.009 → 0.014 |
| `backward-list` | 0.014 → 0.017 | 0.010 → 0.022 |
| `beginning-of-defun` | 0.012 → 0.014 | 0.010 → 0.015 |
| `end-of-defun` | 0.012 → 0.015 | 0.009 → 0.019 |
| `transpose-sexps` | 0.061 → 0.085 | 0.072 → 0.091 |

`scan-syntax` provides positions from the cached lexer without changing point.
The existing Scheme interface offered movement commands, not a way to ask
whether a scan would succeed before moving or editing. Scheme owns counts,
failures, defun endpoints and the replacement; TS scans the bounded logical
rope without copying it. No median crossed 16 ms.

## Evil register and mark commands

The `registers` group measures named-register keys and dispatch of the Ex
reports. Visual put includes entering Visual state and selecting two characters.

| Command | Direct: TS → Scheme (ms) | Generator: TS → Scheme (ms) |
|---|---:|---:|
| Put after (`"ap`) | 0.073 → 0.174 | 0.059 → 0.104 |
| Put before (`"aP`) | 0.038 → 0.060 | 0.028 → 0.055 |
| Visual put | 0.141 → 0.207 | 0.123 → 0.160 |
| Insert register (`C-r a`) | 0.034 → 0.039 | 0.030 → 0.036 |
| `:registers` | 0.029 → 0.112 | 0.031 → 0.160 |
| `:marks` | 0.023 → 0.163 | 0.025 → 0.266 |
| Block put near column 10,000 (two rows) | 0.305 → 0.600 | 0.306 → 0.541 |

`evil-read-register` returns typed text, borrowing the existing host grant for
desktop reads. The existing getters only read stored text or its type.
`evil-store-yank!` uses the existing automatic-register and clipboard write
policy; `evil-set-register` does not update the automatic registers and kill
ring as a yank does. Scheme handles range/layout, reporting and put edits.
Block put uses `move-to-column`, now backed by the host's single-pass
column walker rather than rescanning the prefix at each column.
Mark reports list only accessible marks and clip the displayed line to the
restriction. Emacs kill coalescing, yank-pop state, jump history and macro
key replay remain host responsibilities. No median crossed 16 ms.

## Explicit snippet expansion

The `snippets` group measures a named field, a repeated reference and `$0`.
The minibuffer open, selection and final acceptance are separate samples.

| Command | Direct: TS → Scheme (ms) | Generator: TS → Scheme (ms) |
|---|---:|---:|
| `yas-expand` (open / commit) | 0.017 / 0.050 → 0.095 / 0.187 | 0.013 / 0.045 → 0.081 / 0.162 |
| TAB expansion (open / commit) | 0.021 / 0.034 → 0.071 / 0.108 | 0.016 / 0.028 → 0.061 / 0.081 |
| `yas-insert-snippet` (open / select / commit) | 0.019 / 0.062 / 0.042 → 0.057 / 0.114 / 0.104 | 0.015 / 0.056 / 0.037 → 0.051 / 0.115 / 0.090 |

`snippet-definition` provides registry data. `snippet-keys` only supplied
names; the host's TAB trigger also needs the same bounded trigger lookup.
Scheme owns field prompts, replacement, indentation policy and point
placement. Existing markers and window/buffer objects validate the target
after a prompt. TAB detection and the no-snippet path remain in the host.
No median crossed 16 ms.

## Help and buffer/message lists

`node --random-seed=1 --no-concurrent-recompilation test/scheme-medium-bench.mts MODE help`
measures 21 warm command samples. Reader open and acceptance are separate;
the large fixture adds 10,000 bindings in the active map.

| Command | Direct: TS → Scheme (ms) | Generator: TS → Scheme (ms) |
|---|---:|---:|
| `describe-bindings` | 0.228 → 1.038 | 0.178 → 0.549 |
| `describe-bindings` (10,000 keys) | 4.714 → 7.476 | 5.378 → 8.247 |
| `list-buffers` | 0.026 → 0.270 | 0.029 → 0.195 |
| `view-messages` | 0.029 → 0.083 | 0.033 → 0.039 |
| `describe-browser-keys` | 0.031 → 0.106 | 0.042 → 0.156 |
| `edwin-getting-started` | 0.023 → 0.055 | 0.026 → 0.105 |
| `describe-function` (open / RET) | 0.052 / 1.913 → 0.078 / 3.094 | 0.068 / 2.006 → 0.073 / 2.095 |
| `describe-variable` (open / RET) | 0.037 / 0.469 → 0.042 / 0.611 | 0.036 / 0.485 → 0.055 / 0.682 |
| `where-is` (open / RET) | 0.031 / 0.711 → 0.039 / 0.857 | 0.042 / 1.097 → 0.038 / 0.806 |
| `describe-key` (open / key) | 0.007 / 0.057 → 0.024 / 0.257 | 0.008 / 0.060 → 0.021 / 0.191 |
| `describe-key-briefly` (open / key) | 0.006 / 0.016 → 0.006 / 0.019 | 0.006 / 0.016 → 0.008 / 0.022 |

`active-bindings` supplies effective keys, definitions and owning map
names; `where-is-internal` only finds keys for one known command and
has no map-owner metadata. `call-with-procedure-info` supplies argument
lists, runtime, native module, advice and properties that the existing
arity and docstring getters don't expose. Attached native doc loading
stays in the host, lazy and using its existing cache; network time is
not part of these timings. `buffer-mode-name` and `frame-released-key`
expose display names and the embedding application's reserved key, which
are not the mode symbol and ordinary key bindings. Existing
`buffer-set-table!` does the report write in one transaction; its column
adapter can now use a format string as well as a procedure. No median
crossed 16 ms.

The native startup heap does not retain the parsed help library. Native
Edwin loads it after restoring the snapshot, before user init and image
replay, so commands are registered before the first input.

## Markdown list and task edits

`test/scheme-medium-bench.mts MODE markdown-edit`, with `EDWIN_BENCH_ROWS=2000`
for the parent checkbox count and table alignment. Medians in milliseconds:

| Step | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| Continue a numbered list | 0.086 → 0.126 | 0.087 → 0.304 |
| Toggle a checkbox and recount its siblings | 0.752 → 5.690 | 0.645 → 5.772 |
| Indent a list item | 0.031 → 0.035 | 0.028 → 0.055 |
| Dedent a list item | 0.038 → 0.035 | 0.025 → 0.060 |
| Next task keyword | 0.043 → 0.060 | 0.044 → 0.080 |
| Previous task keyword | 0.040 → 0.061 | 0.033 → 0.098 |
| Align a table (discarded port) | 2.823 → 11.810 | 3.136 → 27.477 |

The discarded table trial crossed 16 ms in generator mode.
`markdown-line-context` and `markdown-list-match` let the accepted list
edits share the cached lexer and configured grammar instead of rescanning
fences or maintaining a second parser. They return facts, not edits.

The discarded format pass is superseded by the batched table port below.

## Markdown table alignment

`test/markdown-table-bench.mts MODE [--distinct] ROWS`, compared with
`main-9`. Numbers are **first key / median / p95**, milliseconds:

| Fixture | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| 200 distinct rows | 4.249 / 0.317 / 2.997 → 11.120 / 1.274 / 4.197 | 4.471 / 0.384 / 3.103 → 11.844 / 0.899 / 4.827 |
| 200 repeated rows | 4.268 / 0.262 / 2.668 → 4.917 / 0.309 / 1.810 | 4.396 / 0.348 / 2.894 → 5.685 / 0.434 / 1.648 |
| 2,000 distinct rows | 9.699 / 2.431 / 10.815 → 20.150 / 6.444 / 10.470 | 9.736 / 2.548 / 10.888 → 19.769 / 6.115 / 10.100 |
| 2,000 repeated rows | 7.822 / 2.026 / 10.439 → 6.067 / 1.185 / 4.131 | 8.806 / 1.931 / 10.360 → 4.849 / 1.258 / 8.019 |

All measured 200-row keystrokes fit the 16 ms budget, including first keys
on the distinct fixture. The first key on 2,000 distinct rows exceeds it.

In a reconstructed generator trial (2,000 rows), formatting took 6.366 ms,
discovery 2.450 ms, width reduction 1.916 ms and replacement/caret work
0.577 ms. The formatter's per-cell calls and intermediate strings, not
buffer publication, were the largest cost. `markdown-table-rows` batches
bounded row discovery, delimiter tokens and cached display widths. Existing
Scheme bulk combinators handle column maxima and row traversal. Scheme
still decides which rows form a table, padding, alignment and point
placement, and uses one existing `replace-region` to commit.

The `scheme-search` cold-profile trial found about 26 ms of V8 tier-up
compilation in an instrumented first key, concentrated in width reduction
and formatting. A prototype changed neither boot nor buffer open and timed
at 10.73–12.02 ms direct / 12.32–12.75 ms generator on the existing
2,000-row distinct fixture. On a four-column mix with Unicode, escaped
pipes and ragged rows, it reached 15.89–16.97 / 16.30–17.19 ms in fresh
processes, with identical output and caret placement. Not shipped: it did
not reliably clear 16 ms. A warm-up risks moving the stall to opening a
buffer; asynchronous work would need to revalidate the table before commit.

## Local Ex options and buffer cycling

`test/scheme-medium-bench.mts MODE ex-local`; values are median milliseconds.

| Step | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| `:set` (open / RET after options and query) | 0.118 / 0.352 → 0.106 / 0.559 | 0.066 / 0.224 → 0.063 / 0.394 |
| `evil-next-buffer` | 0.055 → 0.126 | 0.020 → 0.115 |
| `evil-prev-buffer` | 0.048 → 0.120 | 0.031 → 0.135 |

`buffer-id` provides the creation/served identity not exposed by `buffer-name`.
The Scheme cycle walks the live list once per transition; it does not sort
or pass buffer names back into the host. Ex still owns address resolution,
recursive input and dispatch but gets option completion names from Scheme.

## Directional windows, rotation and tab navigation

`test/scheme-medium-bench.mts MODE window-local`, median milliseconds. The
directional run samples laid-out rectangles, not DOM creation.

| Step | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| `windmove-right` | 0.033 → 0.069 | 0.029 → 0.057 |
| `windmove-left` | 0.015 → 0.023 | 0.014 → 0.037 |
| `windmove-down` | 0.013 → 0.021 | 0.012 → 0.024 |
| `windmove-up` | 0.013 → 0.020 | 0.012 → 0.027 |
| Rotate window buffers and points | 0.016 → 0.024 | 0.015 → 0.025 |
| Tab next / previous | 0.015 / 0.014 → 0.020 / 0.017 | 0.015 / 0.015 → 0.027 / 0.024 |
| Tab first / last | 0.012 / 0.012 → 0.012 / 0.012 | 0.012 / 0.012 → 0.016 / 0.015 |
| `gt` | 0.015 → 0.015 | 0.012 → 0.022 |
| `tab-select` (open / RET) | 0.014 / 0.024 → 0.016 / 0.024 | 0.016 / 0.027 → 0.021 / 0.033 |

`window-geometry` snapshots visible rectangles; the existing window list
has no geometry. `set-window-point!` changes an unselected window without
stealing focus. `tab-count` and `tab-position` provide the tab index and
selection operation while keeping tab activation and lifecycle in the host.

## Adjacent-line cursors

`test/cursor-commands-bench.mts MODE placement`; median milliseconds:

| Key | Active carets | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|---:|
| Next line | 32 | 0.087 → 0.163 | 0.095 → 0.275 |
| Previous line | 32 | 0.028 → 0.078 | 0.029 → 0.124 |
| Next line | 5,000 | 1.531 → 3.065 | 1.306 → 4.133 |
| Previous line | 5,000 | 0.638 → 2.261 | 0.633 → 3.803 |

This initial move added no primitives. At the time, applying 1,023
precomputed secondary placements one at a time took 59.680 / 34.718 ms
(direct / generator), before search. The atomic interface below replaces
that path for bulk placement.

## Atomic cursor sets and match commands

`test/cursor-commands-bench.mts MODE sets` on a 1,024-row buffer. Units:
milliseconds, median before → after; p95 after in parentheses.

| Step | Direct | Generator |
|---|---:|---:|
| 1,024 placements: individual adds → one `cursor-set 'add`¹ | 26.456 → 0.190 (0.335) | 28.662 → 0.167 (0.181) |
| `cursor-set 'set` (1,024 total carets) | — → 0.198 (3.007) | — → 0.185 (2.377) |
| Next match near the end | 0.148 → 1.855 (4.394) | 0.165 → 2.529 (11.781) |
| Skip near the end | 0.142 → 1.371 (1.689) | 0.159 → 2.104 (2.794) |
| All 1,024 matches | 0.209 → 1.980 (3.768) | 0.207 → 3.202 (6.085) |
| Region lines, 1,024 rows | 0.166 → 1.730 (10.495) | 0.305 → 1.267 (9.379) |

¹ The per-caret baseline adds 1,023 secondaries to an existing primary.
The bulk `add` supplies 1,024 secondaries. Both measurements use known
placements, not search.

The old API normalized and scheduled redisplay once per addition.
`cursor-set` reads one window snapshot or validates an entire write before
changing any markers, then normalizes and schedules redisplay once.
Stable secondary IDs let Scheme implement skip even after an intervening
edit shifts the selection. Marker ownership, replay and fence edit guards
remain in the host.

## Atomic single-buffer text edits

`test/atomic-edit-bench.mts MODE`, 200 rows; median milliseconds:

| Edit | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| Trim the specified lines | 0.354 → 0.986 | 0.501 → 0.985 |
| Visual-block change, deletion step | 1.065 → 1.147 | 1.433 → 1.661 |

`apply-buffer-edits!` validates ascending, disjoint ranges in the original
revision. Unlike repeated `replace-region`, it shifts the points/markers
and publishes the complete batch once. Fence drafts use their existing
staging path, with no additional permission to write outside the body.
Whitespace trimming supplies the ranges on behalf of ws-butler and
EditorConfig. Visual-block change also supplies the post-delete insertion
positions; the host still owns Insert-state input and marker lifetime.
In a fence, deletion, primary typing and replica insertion retain their
existing separate undo edges.

## Lispy structural edits

`test/lispy-bench.mts MODE`; median milliseconds:

| Edit | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| Wrap | 0.293 → 0.328 | 0.247 → 0.209 |
| Clone | 0.168 → 0.124 | 0.181 → 0.205 |
| Raise twice | 0.158 → 0.099 | 0.115 → 0.133 |
| Raise-list | 0.088 → 0.057 | 0.082 → 0.094 |
| Splice | 0.185 → 0.105 | 0.138 → 0.195 |
| Convolute | 0.099 → 0.049 | 0.073 → 0.089 |
| Split | 0.122 → 0.108 | 0.098 → 0.149 |
| Join | 0.091 → 0.074 | 0.113 → 0.103 |
| Slurp twice | 0.165 → 0.100 | 0.187 → 0.077 |
| Barf twice | 0.125 → 0.062 | 0.155 → 0.078 |
| Slurp, 24 lines | 1.400 → 1.686 | 1.187 → 1.848 |
| Barf, 24 lines | 3.384 → 3.120 | 2.904 → 3.443 |

`lisp-syntax-facts` exposes the accessible datum at a position, list and
reader-prefix boundaries, string bounds and lexical trivia. `scan-syntax`
does not distinguish those cases, in particular blanks that are escaped
and comments that move with delimiters. Replacement and indentation use
the existing Scheme operations; no command dispatcher remains in the host.

## Evil text objects and Visual-block delete

`test/scheme-medium-bench.mts MODE evil-local` and `MODE delimiters`;
median milliseconds:

| Key / object | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| `diw`, `daw` (short line) | 0.132 / 0.079 → 0.142 / 0.114 | 0.139 / 0.114 → 0.156 / 0.156 |
| `diW`, `daW` | 0.050 / 0.045 → 0.087 / 0.066 | 0.080 / 0.071 → 0.148 / 0.115 |
| `diw`, `daw` (10,000-character word) | 0.221 / 0.229 → 0.254 / 0.219 | 0.256 / 0.276 → 0.304 / 0.305 |
| Visual-block `d` (128 rows) | 0.496 → 0.507 | 0.647 → 0.710 |
| Inner / outer pair | 0.205 / 0.113 → 0.379 / 0.217 | 0.435 / 0.296 → 0.247 / 0.181 |
| Linewise inner pair | 0.100 → 0.263 | 0.311 → 0.254 |
| Inner quote (10,000 characters) | 0.358 → 0.345 | 0.741 → 0.399 |
| Outer quote | 0.093 → 0.094 | 0.269 → 0.155 |

`evil--class-run-boundary` scans a homogeneous run in one rope walk.
`delimiter-pair-at` and `quote-pair-at` return the delimiter positions,
not Evil ranges; existing Scheme syntax scans do not handle these
language/quote distinctions. `evil-visual-range` can now inspect an
active selection without exiting it. Scheme chooses whitespace,
linewise vs characterwise bounds, and Visual growth. Block delete uses
the existing displayed-row ranges and performs the deletes bottom-up;
block change still owns Insert-state multi-caret setup in the host.

## Tab move, rename and close

`test/tab-commands-bench.mts MODE`, median milliseconds for submission:

| Key | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| `C-x t m` | 0.037 → 0.048 | 0.040 → 0.061 |
| `C-x t r` | 0.031 → 0.047 | 0.059 → 0.049 |
| `C-x t 0` | 0.037 → 0.048 | 0.043 → 0.070 |
| `:tabmove 0` | 0.110 → 0.155 | 0.147 → 0.266 |
| `:tabrename` | 0.087 → 0.104 | 0.111 → 0.138 |
| `:tabclose 1` | 0.070 → 0.083 | 0.086 → 0.110 |

Tab indices, title, move and close are now Scheme-accessible; the existing
count/selection operations could neither reorder nor title a tab. Host
operations still commit these changes to the live layout. Scheme owns the
prompts, number bounds and Emacs/Vim index conventions.

## Markdown link insertion

`test/markdown-excerpt-link-bench.mts MODE SURFACE`, 10,000 saved-file
candidates, median milliseconds:

| Evaluator / surface | Open | Filter | Accept target | Edit description | Commit |
|---|---:|---:|---:|---:|---:|
| Direct / excerpt | 2.511 → 3.341 | 2.389 → 1.688 | 0.097 → 0.184 | 0.049 → 0.073 | 0.266 → 0.490 |
| Direct / inline | 2.372 → 2.852 | 2.341 → 1.586 | 0.064 → 0.143 | 0.039 → 0.055 | 0.184 → 0.292 |
| Generator / excerpt | 2.569 → 3.882 | 2.318 → 2.111 | 0.075 → 0.334 | 0.046 → 0.106 | 0.249 → 0.476 |
| Generator / inline | 2.494 → 3.817 | 2.332 → 1.767 | 0.080 → 0.215 | 0.043 → 0.072 | 0.199 → 0.466 |

First-run and p95 measurements after the move were all below 8 ms.
`completing-read` can include the named history in its candidates; previously
history was recall-only unless the caller could read native history state.
`deactivate-mark!` gives mark deactivation a name distinct from the variable
of the same purpose. URL and file opening are unchanged.

## Scrolling, recentering and read-only toggle

`test/scheme-medium-bench.mts MODE view-controls`, median milliseconds:

| Key | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| Half-screen down / up | 0.045 / 0.016 → 0.059 / 0.019 | 0.054 / 0.017 → 0.063 / 0.021 |
| Page down / up | 0.015 / 0.015 → 0.014 / 0.015 | 0.015 / 0.015 → 0.018 / 0.020 |
| Line down | 0.012 → 0.012 | 0.012 → 0.015 |
| Recenter top / center / bottom | 0.008 / 0.008 / 0.008 → 0.009 / 0.009 / 0.008 | 0.009 / 0.009 / 0.008 → 0.010 / 0.013 / 0.012 |
| `recenter` | 0.008 → 0.008 | 0.008 → 0.014 |
| `read-only-mode` | 0.019 → 0.029 | 0.020 → 0.030 |

Scheme had no displayed row count, scrolling operation or way to request
top/bottom recentering. `window-row-count`, `scroll-window-by-lines` and
`recenter-point` expose those operations, keeping comparison panes and display
updates native. Read-only uses the existing predicate and setter. Evil `C-y`
keeps its native clipboard gesture path.

## Incremental search

`node --random-seed=1 --no-concurrent-recompilation test/search-bench.mts MODE isearch`.
Headless key to idle, 21 samples after four warm-ups; median (p95), ms:

| Key | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| Start | 0.020 (0.046) → 0.102 (0.205) | 0.024 (0.053) → 0.154 (0.323) |
| Near hit | 0.008 (0.084) → 0.111 (1.013) | 0.011 (0.092) → 0.101 (0.480) |
| Repeat | 0.007 (0.012) → 0.074 (0.561) | 0.009 (0.015) → 0.065 (0.410) |
| Miss on 4 MiB | 0.167 (0.171) → 1.756 (6.462) | 0.169 (0.175) → 1.376 (3.229) |
| Accept | 0.010 (0.016) → 0.059 (0.094) | 0.013 (0.021) → 0.104 (0.129) |

The first port's direct-mode 4 MiB miss reached 16.347 ms p95. The final
iterator retains the 2 KiB near probe but scans further forward in 64 KiB
rope slices, reporting progress in bounded batches. It does not flatten a
recently edited buffer. Scheme owns the key stack, wrap, repeat and exit;
the host supplies raw input events, revision-bound matches and display.

## Replace commands

`test/search-bench.mts MODE replace`, 200 lines and 400 matches. Headless
median (p95) milliseconds:

| Key | Direct | Generator |
|---|---:|---:|
| Ex substitute, RET | 0.416 (1.490) → 5.531 (10.728) | 0.288 (0.833) → 2.661 (7.853) |
| Ex confirm next | — → 0.046 (0.073) | — → 0.035 (0.040) |
| Ex confirm all | — → 6.368 (8.286) | — → 2.867 (5.857) |
| Query replace all | — → 5.155 (11.349) | — → 3.125 (8.148) |

Query replace and the Ex `c` confirmation did not exist before. Both
accumulate a checked plan in original coordinates; C-g discards it, and
the other exits publish with `apply-buffer-edits!` once. The existing Ex
parser and Vim replacement-template grammar supply typed fields and expanded
capture strings; they do not choose matches or edit buffers.

## Vim search motions

`test/search-bench.mts MODE evil` on a short buffer; median (p95) ms:

| Key | Direct: TS → Scheme | Generator: TS → Scheme |
|---|---:|---:|
| `*` | 0.066 (0.143) → 0.312 (1.484) | 0.073 (0.159) → 0.263 (0.637) |
| `#` | 0.037 (0.121) → 0.209 (0.688) | 0.031 (0.095) → 0.200 (0.833) |
| `n` | 0.026 (0.322) → 0.120 (0.425) | 0.025 (0.318) → 0.136 (0.500) |
| `N` | 0.021 (0.152) → 0.149 (0.585) | 0.022 (0.156) → 0.153 (0.430) |
| `/` preview key | 0.020 (0.047) → 0.069 (0.246) | 0.019 (0.039) → 0.063 (0.366) |
| `/` RET | 0.025 (0.034) → 0.154 (0.850) | 0.025 (0.139) → 0.102 (0.497) |
| `?` RET | 0.024 (0.128) → 0.139 (0.667) | 0.025 (0.135) → 0.089 (0.613) |

Fixed word patterns keep the rope path, including case folding at chunk
boundaries. On each typed key the preview samples only patterns safe on the
editor thread; other patterns use a deadline-limited worker on RET.
Accepted highlights are a bounded sample in the originating window.
Redisplay never executes a user-supplied regexp.

## Occur and highlight-all

`test/search-bench.mts MODE reports`, 200 lines with two matches each.
These commands have no native baseline. Median (p95) milliseconds:

| Key | Direct | Generator |
|---|---:|---:|
| Occur, open matching-line picker | 3.818 (7.304) | 1.757 (6.670) |
| Highlight-all, install 400 spans | 0.905 (12.517) | 0.371 (0.739) |

Occur shows up to 1,000 distinct matching lines in source order. The
selected row is checked against the original revision before moving point.
Highlight-all installs up to 3,000 spans in one window and uses no
additional host primitive.

## Search review follow-up

The benchmark now checks the failing state on a 4 MiB miss, the next match
after a confirmation, and the actual `/` preview span. Same Node invocation
and sample counts as above; median (p95) milliseconds:

| Key | Direct | Generator |
|---|---:|---:|
| Isearch miss, 4 MiB (including input turns) | 5.666 (7.263) | 6.215 (7.665) |
| Ex confirm next | 0.062 (0.077) | 0.048 (0.164) |
| `/` preview key | 0.073 (0.181) | 0.068 (0.170) |
| Ex substitute, 400 changes | 8.658 (15.503) | 5.089 (13.301) |
| Ex confirm all, 400 changes | 6.538 (11.714) | 2.236 (12.403) |
| Query replace all, 400 changes | 4.837 (12.004) | 1.906 (5.202) |

The 400-change Ex cases reached 20–28 ms p95 in an earlier run of the
review changes; the byte-preserving commit still runs as one atomic batch.

## Ex addresses and global replay

`node --random-seed=1 --no-concurrent-recompilation test/search-bench.mts MODE ex`.
Node 24, 200 lines, 100 matches, 21 samples after four warm-ups. Median
(p95) milliseconds from RET to completion, `e49b347` → checked replay:

| Ex operation | Direct | Generator |
|---|---:|---:|
| `/keep/` address | 0.119 (0.444) → 0.311 (2.187) | 0.117 (0.344) → 0.311 (0.657) |
| `g/^drop/p` | 1.640 (3.064) → 3.041 (16.109) | 1.200 (3.120) → 2.592 (7.930) |
| `g/^drop/d` | 3.325 (7.105) → 6.429 (12.519) | 3.137 (6.847) → 4.334 (11.864) |

Direct global print crossed 16 ms at p95, not at the median. Line batches
reuse the deadline-aware iterator's safe local or worker matcher and share
a 500 ms search budget. Matching and nested replay give the input loop turns;
the clock above includes those turns. Print needs no edit draft; modifying
commands publish one checked change or discard the draft on failure.

Step 7 rebase, same benchmark and sample counts: 200-row global print was
3.066 / 19.615 ms p50 / p95 in direct mode and 2.545 / 6.173 ms in generator
mode. Returning line ends in the scan batch gave 2.962 / 19.180 and
1.684 / 3.982 ms. Also skipping per-line capture assembly gave 1.912 / 19.450
and 1.061 / 4.097 ms. Neither brought direct p95 below 16 ms; the print
path was left unchanged.

The later review used 2,000 alternating hit/miss lines (1,000 matches):
`node --random-seed=1 --no-concurrent-recompilation test/search-bench.mts MODE ex-2k`
and `ex-worker-2k`. Node 24, four warm-ups and 21 samples. Times below are
p50 / p95 milliseconds, `f0ff86c` → review patch:

| Ex operation | Direct | Generator |
|---|---:|---:|
| Regexp address | 0.301 / 1.937 → 0.327 / 1.548 | 0.272 / 0.820 → 0.287 / 0.679 |
| Global print | 26.205 / 43.261 → 19.851 / 26.245 | 13.954 / 33.309 → 9.638 / 19.581 |
| Global delete | 58.989 / 131.368 → 23.167 / 36.770 | 34.864 / 61.223 → 14.472 / 31.774 |
| Global print, worker-only regexp | 128.216 / 157.762 → 16.032 / 20.725 | 102.461 / 156.822 → 11.661 / 21.526 |

Plain delete batches original row ranges; the last row still uses the line
operator. Print reuses the scanned line ends. Worker-only patterns now test
bounded batches of independent lines. The 500 ms timeout did not occur on
these inputs. Span composition can still be quadratic and print still reads
one substring per hit. Before the Scheme move, `main-15` plain print/delete
medians were 7.823 / 23.982 ms direct and 7.275 / 26.213 ms generator; that
implementation did not bound regexp execution on the editor thread.

## Visual blocks

`node --random-seed=1 --no-concurrent-recompilation test/rectangle-bench.mts MODE`.
Median milliseconds, `e49b347` → checked edits; selection setup is outside the clock.
The `c` and `A` measurements include typing and Escape, not just one key.

| Operation | Direct, 12 rows | Direct, 200 rows | Generator, 12 rows | Generator, 200 rows |
|---|---:|---:|---:|---:|
| Change, type, Escape | 0.513 → 0.795 | 2.451 → 1.655 | 0.754 → 0.578 | 2.744 → 1.572 |
| Append, type, Escape | 0.199 → 0.389 | 0.479 → 0.623 | 0.233 → 0.447 | 0.416 → 0.900 |
| Block put | 0.807 → 0.633 | 2.963 → 2.604 | 0.385 → 0.313 | 1.941 → 1.371 |

Across these workloads the highest new p95 was 11.769 ms (generator,
200-row put). Block change and insert keep ordinary first-row Insert keys;
Escape checks and commits the replicated rows as a batch.

## Kill and put

Node 24 headless key dispatch on short text, `e49b347` → checked edits.
Median milliseconds; range or register setup was outside the clock and
the benchmark checked the resulting text after each sample.

| Operation | Direct | Generator |
|---|---:|---:|
| Kill region | 0.027 → 0.048 | 0.026 → 0.072 |
| Yank | 0.022 → 0.102 | 0.023 → 0.092 |
| Yank-pop | 0.023 → 0.065 | 0.029 → 0.067 |
| Put after | 0.104 → 0.133 | 0.096 → 0.087 |
| Put before | 0.055 → 0.109 | 0.056 → 0.087 |
| Visual put | 0.205 → 0.226 | 0.199 → 0.188 |
| Final-line put | 0.095 → 0.108 | 0.063 → 0.078 |

These are local register operations, not desktop clipboard grant latency.
Yank-pop checks the exact published range, window and revision. A protected
replacement does not delete the previous yank or rotate the ring.

The review benchmark `node --random-seed=1 --no-concurrent-recompilation
test/excerpt-list-cursor-bench.mts MODE` timed `C-w` on 200 disjoint selected
ranges in one editable occurrence (four warm-ups, 21 samples). Setup is not
timed; each sample checks the source text and single undo group.

| 200 cursors | `f0ff86c` p50 / p95 | Review patch p50 / p95 |
|---|---:|---:|
| Direct | 11.899 / 20.358 ms | 6.826 / 13.340 ms |
| Generator | 12.928 / 19.640 ms | 7.712 / 22.180 ms |

Private visits reuse a marker set and track explicit rebindings. The same
workload traversed 399,000 view-marker entries on both older revisions and
799 after the fix. Generator p95 remains above 16 ms; its median fell.

## Region indentation

`node --random-seed=1 --no-concurrent-recompilation test/indent-fill-bench.mts MODE indent`.
Node 24, 200 changed rows, four warm-ups and 21 samples. p50 / p95 in
milliseconds, `711db4a` → checked indentation. The benchmark checks the
resulting text and excludes input before the final key.

| Operation | Direct | Generator |
|---|---:|---:|
| Lisp `indent-region` | 7.562 / 14.584 → 7.014 / 10.400 | 7.873 / 12.290 → 6.998 / 10.072 |
| Lisp `=G` | 6.541 / 10.981 → 5.666 / 7.747 | 6.886 / 11.501 → 5.624 / 7.581 |
| Python `indent-region` (lexical rules) | 1.242 / 5.349 → 1.575 / 4.625 | 1.303 / 5.788 → 1.313 / 4.587 |
| `200>>` | 0.477 / 2.334 → 0.409 / 0.807 | 0.485 / 1.860 → 0.385 / 1.312 |
| `200<<` | 0.506 / 2.132 → 0.544 / 1.345 | 0.520 / 6.906 → 0.514 / 1.683 |

The Lisp syntax pass lexes once, walks the enclosing-list stack forward
and measures columns through the planned margins. Only the resulting
whitespace changes reach the original buffer. Shifts need no parser.

Review benchmark: `test/indent-fill-bench.mts MODE indent-large ROWS`,
one enclosing form, checked output, p50 / p95 milliseconds.

| Body rows | Mode | `main-17` | `d3c2bf2` | One lex |
|---:|---|---:|---:|---:|
| 200 | Direct | 6.641 / 13.243 | 8.934 / 13.079 | 2.180 / 5.190 |
| 200 | Generator | 8.667 / 13.608 | 8.842 / 12.697 | 1.589 / 6.146 |
| 2,000 | Direct | 592.090 / 667.520 | 653.662 / 1106.428 | 5.579 / 23.828 |
| 2,000 | Generator | 700.120 / 732.830 | 687.373 / 735.848 | 6.286 / 21.312 |

## Filling

`node --random-seed=1 --no-concurrent-recompilation test/indent-fill-bench.mts MODE fill`;
use `fill-existing` on the previous tree. Node 24, p50 / p95 milliseconds,
four warm-ups and 21 samples. Explicit reflow uses 96 comment-prefixed
rows; typing cases use a single line and time one key. No Edit/Undo
policy is in the host key router.

| Operation | Direct | Generator |
|---|---:|---:|
| `fill-paragraph` | 1.056 / 4.611 → 2.388 / 8.922 | 1.240 / 4.341 → 1.336 / 3.987 |
| Auto-fill space | 0.226 / 0.410 → 0.207 / 0.594 | 0.095 / 0.225 → 0.124 / 0.231 |
| Non-space self-insert, auto-fill on | 0.120 / 0.238 → 0.100 / 0.415 | 0.062 / 0.198 → 0.042 / 0.137 |
| `fill-region` (new) | 1.111 / 3.050 | 0.354 / 1.129 |
| `gqG` (new) | 1.505 / 4.298 | 0.369 / 1.855 |
| `gwG` (new) | 0.919 / 1.180 | 0.337 / 3.380 |

Auto-fill and the space it handles are one plan. A refused wrap publishes
neither change, including in an ordinary buffer. Reflow uses the paragraph's
line terminator, preserves inferred prefixes, and leaves blank separators
outside the edit ranges.

After review, the same benchmark with comment boundaries, prefix handling,
display columns and checked typed-handler staging measured:

| Operation | Direct p50 / p95 (ms) | Generator p50 / p95 (ms) |
|---|---:|---:|
| `fill-paragraph` | 2.753 / 6.134 | 3.619 / 6.668 |
| Auto-fill space | 0.183 / 0.299 | 0.191 / 0.403 |
| Non-space self-insert | 0.047 / 0.071 | 0.060 / 0.102 |
| `fill-region` | 1.006 / 2.789 | 0.893 / 5.316 |
| `gqG` | 0.946 / 2.626 | 1.095 / 5.583 |
| `gwG` | 0.872 / 1.937 | 0.801 / 1.600 |

## Case and transpose

`node --random-seed=1 --no-concurrent-recompilation test/scheme-moves-bench.mts MODE case transpose`.
Use only `case` on the previous tree. Node 24, 21 samples after five
warm-ups, p50 / p95 milliseconds. Tests verify the resulting text inside a
20,000-line wrapper, including a one-character change in 64,001 characters.
Case was already in Scheme. The changed commands now use checked writes
and no supplementary character is treated as two independent UTF-16 units.

| Operation | Direct | Generator |
|---|---:|---:|
| Upcase region | 0.285 / 0.662 → 0.344 / 0.768 | 0.255 / 0.974 → 0.298 / 0.912 |
| Downcase region | 0.286 / 0.530 → 0.244 / 0.512 | 0.249 / 0.828 → 0.236 / 0.554 |
| Capitalize region | 0.203 / 0.892 → 0.228 / 0.832 | 0.233 / 0.559 → 0.242 / 0.776 |
| Sparse upcase region | 0.606 / 1.052 → 0.581 / 1.072 | 0.655 / 1.283 → 0.724 / 1.212 |
| `M-u` | 0.265 / 0.481 → 0.458 / 0.675 | 0.292 / 0.506 → 0.424 / 1.027 |
| `M-l` | 0.224 / 0.456 → 0.447 / 0.726 | 0.256 / 0.643 → 0.398 / 1.317 |
| `M-c` | 0.275 / 3.035 → 0.301 / 0.979 | 0.273 / 1.045 → 0.323 / 0.914 |
| `gUw` | 0.238 / 0.430 → 0.250 / 0.415 | 0.290 / 2.103 → 0.298 / 0.760 |
| `guw` | 0.185 / 0.529 → 0.211 / 2.368 | 0.228 / 0.630 → 0.260 / 0.832 |
| `g~w` | 0.175 / 0.651 → 0.212 / 0.528 | 0.205 / 0.715 → 0.287 / 0.844 |
| `5~` | 0.166 / 0.207 → 0.241 / 0.819 | 0.179 / 0.227 → 0.301 / 0.856 |
| Transpose characters | 0.115 / 0.224 → 0.208 / 0.767 | 0.134 / 0.287 → 0.261 / 0.923 |
| Transpose words (new) | 0.288 / 1.107 | 0.587 / 1.413 |
| Transpose lines (new) | 0.203 / 1.028 | 0.236 / 1.100 |

## Character, line-edge and line-local find motions

`node --random-seed=1 --no-concurrent-recompilation test/scheme-motion-bench.mts MODE`;
set `EDWIN_ROOT` to a `main-19` checkout for the baseline. Node 24, 21 samples
after four warm-ups, p50 / p95 milliseconds. Every sample checks the
destination and unchanged text. Prefix keys are outside the timed step.

| Key | Direct before → Scheme | Generator before → Scheme |
|---|---:|---:|
| `C-f` | 0.080 / 0.167 → 0.082 / 0.189 | 0.084 / 0.184 → 0.112 / 0.219 |
| `C-b` | 0.022 / 0.039 → 0.027 / 0.042 | 0.028 / 0.106 → 0.042 / 0.062 |
| `100000 C-f`, ASCII | 0.019 / 0.093 → 0.672 / 0.743 | 0.025 / 0.099 → 0.635 / 0.801 |
| `1024 C-f`, CJK | 0.019 / 0.038 → 0.121 / 0.159 | 0.023 / 0.045 → 0.141 / 0.207 |
| `C-a` | 0.037 / 0.122 → 0.039 / 0.138 | 0.043 / 0.133 → 0.048 / 0.143 |
| `C-e` | 0.019 / 0.078 → 0.028 / 0.094 | 0.030 / 0.155 → 0.030 / 0.107 |
| `f` | 0.041 / 0.077 → 0.033 / 0.121 | 0.032 / 0.126 → 0.042 / 0.130 |
| `F` | 0.043 / 0.127 → 0.020 / 0.154 | 0.020 / 0.082 → 0.029 / 0.258 |
| `t` | 0.013 / 0.092 → 0.020 / 0.130 | 0.016 / 0.068 → 0.035 / 0.144 |
| `T` | 0.013 / 0.014 → 0.021 / 0.045 | 0.016 / 0.085 → 0.023 / 0.102 |
| `1024f` | 0.035 / 0.145 → 0.686 / 4.707 | 0.044 / 0.170 → 0.459 / 5.762 |
| `10000f` | 0.117 / 0.388 → 3.371 / 4.449 | 0.120 / 0.584 → 2.744 / 4.234 |
| `;` | 0.022 / 0.173 → 0.030 / 0.196 | 0.028 / 0.184 → 0.035 / 0.197 |
| `,` | 0.021 / 0.044 → 0.025 / 0.079 | 0.025 / 0.079 → 0.039 / 0.090 |

Scheme owns boundary and count behavior. Grapheme walking, line lookup
and bounded exact search reuse existing host primitives.

The same harness checks both projected corners of a two-row block:

| Key | Direct before → Scheme | Generator before → Scheme |
|---|---:|---:|
| Visual `o` | 0.021 / 0.034 → 0.024 / 0.037 | 0.021 / 0.029 → 0.026 / 0.043 |
| Visual `O` | 0.022 / 0.078 → 0.027 / 0.262 | 0.022 / 0.073 → 0.031 / 0.258 |

Review follow-up (`071b24a` → fixed, same harness and units). The mixed-row
fixture changes a byte outside the timed span before each sample, so the
grapheme cache cannot hide the first move's cost.

| Key | Direct p50 / p95 | Generator p50 / p95 |
|---|---:|---:|
| `100000 C-f`, ASCII | 0.995 / 1.036 → 0.091 / 0.161 | 0.874 / 1.025 → 0.100 / 0.182 |
| One `C-f`, edited mixed 100k row | 0.174 / 0.352 → 0.066 / 0.290 | 0.180 / 0.338 → 0.087 / 0.203 |
| `10000f`, end of buffer | 2.731 / 4.389 → 0.129 / 1.360 | 2.444 / 3.965 → 0.129 / 0.300 |
| `10000f`, interior line end | 2.919 / 3.035 → 0.111 / 0.297 | 2.491 / 2.612 → 0.113 / 0.289 |

Literal count uses one bounded pass. Verified ASCII runs skip the per-unit
walk; mixed text segments locally only at known grapheme boundaries.

## Mark exchange and jump history

`node --random-seed=1 --no-concurrent-recompilation test/mark-jump-bench.mts MODE`;
100 jumps in a 10,000-line buffer. Results are p50 / p95 milliseconds,
`main-19` → Scheme. Prefix keys are measured separately in the harness.

| Key | Direct | Generator |
|---|---:|---:|
| `C-@` | 0.059 / 0.092 → 0.125 / 0.161 | 0.077 / 0.111 → 0.165 / 0.239 |
| `C-x C-x` second key | 0.028 / 0.047 → 0.064 / 0.092 | 0.031 / 0.063 → 0.102 / 0.126 |
| `C-u C-@` second key | 0.026 / 0.038 → 0.044 / 0.074 | 0.024 / 0.037 → 0.086 / 0.113 |
| `G`, recording origin | 0.131 / 0.223 → 0.431 / 0.479 | 0.229 / 0.325 → 0.473 / 0.544 |
| `C-o` | 0.088 / 0.127 → 0.311 / 0.374 | 0.111 / 0.157 → 0.301 / 0.356 |
| `C-i` | 0.032 / 0.053 → 0.101 / 0.143 | 0.039 / 0.063 → 0.130 / 0.156 |

## Checked comment toggle

`test/markdown-excerpt-cost-bench.mts MODE`, eight mapped rows. Times are
milliseconds, `main-19` → the one-plan toggle. Edit count and projection
work assertions were unchanged.

| Mode | First | p50 | p95 |
|---|---:|---:|---:|
| Direct | 10.658 → 5.772 | 2.495 → 1.342 | 4.996 → 2.709 |
| Generator | 5.960 → 5.986 | 1.484 → 1.167 | 3.322 → 3.290 |

## Avy visible-position jumps

`test/avy-bench.mts MODE`, p95 milliseconds, `main-19` → Scheme, Node 24.22.3.
Both versions draw the same 100-column model frame with 20 visible text rows.
Keys drive the command; expected positions come from the fixture, independently of
label assignment. Each sequence is trigger, query key(s), then label key(s).

| Command | Direct | Generator |
|---|---|---|
| Character | .580/.638/.593/.880 → 1.068/3.968/.862/.839 | .784/1.433/.974/1.052 → .565/2.314/.706/.625 |
| Pair | .372/.440/.645/.559/.626 → .295/.251/1.475/.465/.416 | .266/.867/.457/.408/.505 → .315/.299/1.562/.368/.399 |
| Line | .498/.361 → 1.051/.398 | .407/.359 → 1.243/.446 |
| Symbol | .532/.494/.497/.554 → .313/3.536/.275/.365 | .448/.690/.527/.521 → .480/2.086/.309/.455 |
| Word | .369/.853/.325/.495 → .252/2.789/.262/.324 | .482/.555/.526/.399 → .280/2.022/.471/.456 |
| Character, 660 labels | .222/.457/.302/.256 → .304/3.556/.254/.289 | .238/.364/.279/.263 → .256/1.848/.369/.388 |

The last query key includes finding and labeling matches. The literal search
budget is 16,384 UTF-16 units of visible text, excluding clipped or hidden
content. Earlier measurements with a manually assigned last line did not
include redisplay and are not comparable to this fixture.

## Screen motions and Snipe

`node --random-seed=1 --no-concurrent-recompilation test/scheme-screen-motion-bench.mts MODE`.
Node 24.22.3; 10,000 logical lines, a 120-column model frame with 20 displayed
text rows, 21 samples after four warm-ups. The benchmark checks the landing
and unchanged text for every sample. Key p95 in milliseconds, `main-21` → Scheme:

| Key | Direct | Generator |
|---|---:|---:|
| `s`, last query key | 4.400 → 5.839 | 7.071 → 5.881 |
| `S`, last query key | 1.635 → 2.515 | 1.755 → 3.779 |
| `1000s`, overlapping pair | 1.375 → 4.511 | 1.679 → 6.354 |
| Screen `f` | 0.974 → 1.149 | 0.897 → 2.629 |
| Screen `F` | 1.220 → 1.433 | 0.991 → 1.120 |
| Screen `t` | 1.793 → 1.395 | 1.679 → 1.294 |
| Screen `T` | 1.375 → 0.957 | 1.325 → 1.312 |
| `;` | 1.360 → 1.203 | 1.599 → 1.414 |
| `,` | 1.230 → 1.260 | 1.354 → 1.610 |
| `H` | 0.627 → 1.710 | 1.660 → 1.783 |
| `M` | 0.597 → 0.964 | 0.644 → 0.942 |
| `L` | 0.600 → 1.469 | 1.021 → 1.161 |

Both use the same rendered fixture. The new Snipe searches at most 16,384
visible UTF-16 units without flattening the buffer. `H`/`M`/`L` count visible
logical rows, excluding folded-away text. Rendering remains native.

## Fields, vertical motion and scrolling

Original comparison at `2a1eae2`: `node --random-seed=1 --no-concurrent-recompilation test/scheme-line-motion-bench.mts MODE`.
For that script's baseline, set `BASELINE=1 EDWIN_ROOT=/path/to/main-22`. Node 24.22.3,
a model frame with 120 columns and 20 text rows, four warm-ups and 21 samples
per key. The long fixture has a 100,000-character wrapped row and a short
neighbor. Each sample checks the landing position and unchanged text.
For `gj`/`gk` the timed key is `j`/`k` after sending `g`.
Key p95 in milliseconds, `main-22` → Scheme:

| Key | 10,000 lines direct | 10,000 lines generator | Long wrap direct | Long wrap generator |
|---|---:|---:|---:|---:|
| `C-a` | 1.279 → 1.830 | 1.290 → 3.122 | 8.247 → 8.134 | 16.592 → 7.939 |
| `C-e` | 3.456 → 4.105 | 3.584 → 4.170 | 9.280 → 2.922 | 20.000 → 2.914 |
| `C-n` | .933 → .857 | .518 → 1.149 | 11.560 → 2.664 | 23.677 → 2.745 |
| `C-p` | .619 → .781 | .589 → 1.281 | 8.742 → 2.438 | 19.902 → 2.901 |
| `j` | .988 → 1.026 | .948 → 1.368 | 6.645 → 2.725 | 20.905 → 4.331 |
| `k` | .540 → .562 | .825 → 1.006 | 8.922 → 2.877 | 19.877 → 2.224 |
| `gj` | .758 → 1.896 | .764 → 1.056 | 4.558 → 3.173 | 20.520 → 3.049 |
| `gk` | .770 → 1.190 | .925 → 1.797 | 10.704 → 3.148 | 24.235 → 2.497 |
| `C-v` | .301 → .969 | .297 → .777 | 9.134 → 1.816 | 23.936 → 2.286 |
| `M-v` | 2.875 → 3.291 | 2.171 → 5.579 | 12.632 → 3.242 | 19.290 → 2.191 |
| `C-d` (Evil) | .383 → .665 | .461 → 1.117 | .593 → 2.188 | .611 → 2.701 |
| `C-u` (Evil) | .447 → 1.086 | .485 → 1.029 | 4.550 → 2.612 | 18.590 → 2.365 |
| `C-f` (Evil) | .461 → 1.063 | .499 → .775 | .346 → 1.624 | .623 → 1.931 |
| `C-b` (Evil) | 1.310 → 1.484 | 1.350 → 2.431 | 9.754 → 1.725 | 20.413 → 3.930 |
| `C-e` (Evil) | .412 → 1.569 | .510 → 1.724 | .494 → .428 | .839 → .475 |
| `C-y` (Evil) | .313 → 2.017 | .593 → 1.581 | 4.443 → 3.078 | 19.347 → 2.380 |

The old long-fixture commands often took a different path (logical rather
than screen rows). In particular, forward page keys could leave the long row
and no longer draw it. The grid now generates glyphs only for painted rows
of a long uniform wrap, instead of allocating one object per character on
every key.

### After the line-motion review

Same model fixtures and sample count, using the current script. Scroll tests
now assert both the caret and the new viewport start; backward scrolls start
away from the beginning. `gj`/`gk` still time the final key of the sequence.

| Key p95 (ms) | 10,000 lines direct | Generator | Long wrap direct | Generator |
|---|---:|---:|---:|---:|
| `C-a` | 1.286 | 4.076 | 3.209 | 3.396 |
| `C-e` | 1.598 | 1.047 | 1.781 | 3.304 |
| `C-n` | 1.015 | 1.009 | 1.554 | 2.729 |
| `C-p` | .774 | .810 | 2.274 | 3.517 |
| `j` | 1.520 | 1.059 | 1.907 | 3.354 |
| `k` | 1.374 | .860 | 1.847 | 1.837 |
| `gj` | .855 | .848 | 2.165 | 2.770 |
| `gk` | .484 | 1.116 | 1.894 | 1.778 |
| `C-v` | .709 | .760 | 2.096 | 1.734 |
| `M-v` | 1.602 | 1.519 | 3.180 | 1.664 |
| `C-d` (Evil) | 1.740 | 1.820 | 1.567 | 1.691 |
| `C-u` (Evil) | 1.970 | 2.052 | 1.807 | 1.693 |
| `C-f` (Evil) | .840 | 1.242 | 1.703 | 1.547 |
| `C-b` (Evil) | .788 | 1.086 | 1.743 | 2.506 |
| `C-e` (Evil) | .377 | .688 | 1.692 | 1.671 |
| `C-y` (Evil) | 2.050 | .447 | 2.284 | 1.874 |
| 128 consecutive `j` keys | .598 | .618 | 1.791 | 1.897 |

Consecutive traversal does not reset point or viewport between keys. It
asserts the final caret offset and unchanged text.

## Frame layout: winner history

Single-key dispatch through idle, **p95 milliseconds** (20th of 21 samples,
after four warmups per command). Post-review measurement: Node 24.22.3,
Linux x64; workers off, pinned to one performance core (`taskset -c 4`).

| Windows | Winner undo, direct | Undo, generator | Winner redo, direct | Redo, generator |
|---:|---:|---:|---:|---:|
| 2 | 2.915 | 1.485 | 3.570 | 4.040 |
| 20 | 3.015 | 2.550 | 2.990 | 3.579 |
| 200 | 10.510 | 12.850 | 10.156 | 12.781 |

Run `node --random-seed=1 --no-concurrent-recompilation test/scheme-frame-layout-bench.mts direct`
and repeat with `gen`. Undo and redo alternate between two balanced trees
with exactly the indicated number of windows, transposed split directions,
reversed buffer order and different selections. Timing includes drawing all
panes on the 120×40 model frame, not OS presentation. Every sample checks the
tree, buffers, points, starts, selection and drawn window IDs outside the
clock. All twelve measured p95s were below 16 ms.

## Tabs and saved layouts

p95 milliseconds, **direct / generator**. Same post-review setup as Winner; 21
dispatches after four warmups. Run `taskset -c 4 node --random-seed=1 --no-concurrent-recompilation
test/scheme-layout-tabs-bench.mts direct`, then `gen`.

| Action | 2 windows | 20 windows | 200 windows |
|---|---:|---:|---:|
| Tab new | 3.137 / 0.963 | 0.830 / 1.311 | 2.190 / 2.283 |
| Tab close | 0.662 / 0.859 | 0.415 / 1.280 | 0.600 / 0.699 |
| Tab undo | 1.071 / 1.055 | 1.207 / 1.602 | 4.110 / 4.637 |
| Named save, RET | 1.491 / 1.003 | 2.313 / 2.477 | 4.489 / 4.742 |
| Open layout chooser | 1.020 / 0.919 | 1.232 / 0.902 | 4.109 / 3.859 |
| Named restore, RET | 2.275 / 2.114 | 1.699 / 2.222 | 14.276 / 15.389 |
| Session save | 0.515 / 0.396 | 0.300 / 0.367 | 3.442 / 4.115 |
| Session restore | 1.397 / 1.086 | 1.158 / 1.253 | 5.591 / 6.911 |
| Configuration save | 1.109 / 1.288 | 1.974 / 1.719 | 3.524 / 7.052 |
| Configuration restore | 8.432 / 1.635 | 3.019 / 2.392 | 7.398 / 14.472 |

The fixture has one distinct live buffer per pane in a balanced 120×40
model frame. Tab new leaves that frame’s large tab; close parks the large tab;
undo reopens it. Times include dispatch and model draw through idle. Session
save/restore time the suspend/start hooks with in-memory metadata storage,
not disk or network latency. Every restore checks the selected buffer, point,
ordered buffers and drawn window IDs. Each timed named and session save changes
the persisted point; the matching restore must return that exact point. Maximum
measured p95: 15.389 ms (named restore, generator, 200 windows).

## Language documents: xref reads

`node --random-seed=1 --no-concurrent-recompilation test/lsp-xref-bench.mts MODE`
uses the Node frame and a child stdio server. 21 samples after four warm-ups,
10,000 source lines, 5,000 references. Each cell is direct / generator p95
in milliseconds. Dispatch ends when the key's turn yields; publish is measured
from the start of page conversion to the rendered model (from key for local
commands). Wall includes idle turns, pipe I/O and JSON-RPC parsing.

| Command | Dispatch | Publish | Key to model |
|---|---:|---:|---:|
| Definition | 0.12 / 0.21 | 2.22 / 2.43 | 6.06 / 6.70 |
| Declaration | 0.44 / 0.17 | 1.09 / 1.75 | 5.37 / 6.43 |
| Implementation | 0.29 / 0.18 | 1.83 / 2.91 | 5.79 / 7.40 |
| Type definition | 0.11 / 0.75 | 1.16 / 2.24 | 5.06 / 7.25 |
| References, first page | 0.35 / 0.20 | 4.60 / 3.36 | 24.39 / 21.54 |
| References, next page | 0.13 / 0.11 | 14.98 / 2.76 | 16.17 / 3.95 |
| Preview (`o`) | 1.31 / 1.26 | 1.31 / 1.26 | 1.31 / 1.26 |
| Visit (`RET`) | 1.41 / 1.33 | 1.40 / 1.33 | 1.40 / 1.33 |
| Back | 1.12 / 1.25 | 1.11 / 1.25 | 1.11 / 1.25 |

The references response is one RPC message, **not** JSON streaming. Framing
and parsing take place on process delivery. Semantic decoding gets a separate
input turn and visits at most 16 wire entries. The benchmark visits all 313
pages and checks every displayed line, including the final eight entries.

The follow-up benchmark timestamps the **same p95 wall sample** at every
boundary (ms; 10,000 lines, 5,000 references, 16 per page). With Node's
normal concurrent compilation, `taskset -c 4,5 node --random-seed=1
test/lsp-xref-bench.mts MODE` gave:

| First references page | Key → write | Write → first byte | First → last byte | Last → parsed | Parsed → page | Page → draw | Wall |
|---|---:|---:|---:|---:|---:|---:|---:|
| direct | 6.734 | 10.989 | 6.019 | 4.471 | 2.465 | 2.222 | 32.900 |
| generator | 2.841 | 9.559 | 8.076 | 5.446 | 12.350 | 4.794 | 43.067 |

The server prepares and writes one complete JSON-RPC response. Write through
parse alone took 21.479 / 23.081 ms, before Scheme could render even one
row. Reducing the render page cannot bring that wait below 16 ms. Dispatch
p95 was 0.247 / 0.420 ms; page-to-draw p95 was 2.890 / 5.754 ms. The next
page needed no RPC: 8.585 / 8.970 ms end to end. With
`--no-concurrent-recompilation`, first-page wall was 40.633 / 32.349 ms
and next-page wall 34.172 / 8.125 ms. A reduced direct-mode trace showed
V8 synchronously compiling evaluator and renderer functions during slow
turns; these figures are not a worst-case frame-time guarantee.

## Language documents: symbols, documentation and diagnostics

These are p95 milliseconds, direct / generator, on a 120×40 Node model frame
with a child stdio server. Dispatch measures the input turn, not the wait on
the server. The end-to-end columns include that wait. Workspace and signature
debounce are set to zero for timing; the interactive delays are unchanged.

| Command | Dispatch or insert-to-idle | Key to model |
|---|---:|---:|
| `consult-imenu` | 0.368 / 0.343 | 17.969 / 13.403 |
| `consult-eglot-symbols`, query key | 1.505 / 1.916 | 14.488 / 10.327 |
| `eldoc` | 1.145 / 0.791 | 10.364 / 9.036 |
| Idle signature after insertion | 2.322 / 2.279 | 9.635 / 10.751 |

Use `EDWIN_TEST_MODE=direct` or `gen` and
`node --random-seed=1 --no-concurrent-recompilation --test`.
`SYMBOL_BENCH=1 test/lsp-symbols.test.mts` measures 21 warmed samples on
10,000 lines and 16 symbols; page-to-model p95 was 10.936 / 10.392 ms for
imenu and 8.296 / 3.329 ms for workspace symbols. Larger symbol replies are
decoded 16 nodes at a time; imenu preserves a globally searchable list.
`EDWIN_ELDOC_BENCH=1` enables the `eldoc latency` case in
`test/lsp-eldoc.test.mts` (31 warmed samples).

`EDWIN_FLYMAKE_BENCH=1` enables the `Flymake p95` case in
`test/lsp-diagnostics.test.mts`: 1,000 published diagnostics, 16-row pages,
four warm-ups and 21 samples. These commands do not make a server request.

| Flymake command | Key to model, direct / generator (ms) |
|---|---:|
| Source next diagnostic | 7.90 / 9.46 |
| Source previous diagnostic | 9.83 / 12.36 |
| Buffer list | 10.09 / 8.58 |
| Project list | 12.17 / 10.35 |
| Next page | 9.39 / 5.10 |
| Row preview | 2.26 / 2.26 |
| Row visit | 2.44 / 3.52 |
| List next error | 2.69 / 2.35 |
| List previous error | 4.61 / 4.69 |

### After the language-read review

Linux Node frame, two CPUs, normal concurrent compilation, same fixtures and
sample counts as above. Key to rendered model, p95 ms:

| Command | Direct | Generator |
|---|---:|---:|
| Definition / declaration | 5.56 / 7.52 | 5.18 / 5.08 |
| Implementation / type definition | 7.44 / 6.72 | 6.80 / 4.94 |
| Back / preview / visit | 2.00 / 1.71 / 3.55 | 1.31 / 2.24 / 1.36 |
| References: first / next page | 25.73 / 15.27 | 25.50 / 3.30 |
| Document / workspace symbols | 5.90 / 8.15 | 5.35 / 7.46 |
| Hover / signature after insert | 5.86 / 8.40 | 6.38 / 6.94 |
| Next / previous diagnostic in source | 4.91 / 3.77 | 5.65 / 3.60 |
| Buffer / project diagnostics | 5.80 / 6.23 | 4.51 / 5.05 |
| Diagnostic list: page / preview / visit | 3.60 / 1.26 / 1.25 | 2.85 / 1.02 / 1.19 |
| Diagnostic list: next / previous error | 1.54 / 1.51 | 1.31 / 1.22 |

All 5,000 references were rendered over 313 pages. First-page dispatch p95
was 0.20 / 0.17 ms; its page-to-draw p95 was 3.23 / 2.18 ms. On the p95
end-to-end samples, request write through receipt and parse of the complete
JSON-RPC response took 16.50 / 20.82 ms. A smaller render page cannot bring
that round trip under 16 ms. Later pages use the indexed buffer/line lookups
and neither reread file contents nor wait for another response.

## Paged views: Dired, path completion and project grep

The directory runs use 10,000 real files on Linux, headless Node 24.22.3 and
edwind over a local edit-protocol socket. Each open/refresh includes the daemon
scan worker's startup, real directory iteration, transport, client ordering,
page metadata and Scheme rendering. No provider interval is subtracted. These
are warm filesystem-cache timings, not remote-disk or key-to-paint measurements.
Four warmups, then 21 samples. Each cell gives three **independent p95s (ms)**:
end-to-end wall / time inside directory source reads (including waits) / worst
editor event-loop delay within the action. The last measure samples a 1 ms timer
and includes the last gap up to completion; it does not measure daemon loop
delay or prove a worst-case bound. Source time need not account for all I/O:
accepting a choice also validates its identity outside the page reader.

| Action | Direct: wall / source / delay | Generator: wall / source / delay |
|---|---:|---:|
| Dired open | 128.70 / 127.09 / 7.22 | 137.40 / 135.84 / 6.26 |
| Next page | 2.77 / 1.29 / 0.51 | 2.53 / 1.15 / 0.59 |
| Previous page | 3.93 / 1.17 / 0.90 | 3.16 / 1.11 / 0.99 |
| Refresh | 157.27 / 155.77 / 7.41 | 147.62 / 146.39 / 6.01 |
| Type Dired filter | 1.73 / 0.00 / 0.73 | 1.31 / 0.00 / 0.31 |
| Accept Dired filter | 6.19 / 4.43 / 3.17 | 5.93 / 3.43 / 2.06 |
| Path picker open | 159.24 / 158.71 / 6.19 | 127.78 / 126.91 / 6.64 |
| Move | 0.14 / 0.00 / 0.00 | 0.13 / 0.00 / 0.00 |
| Next page | 5.22 / 1.91 / 1.82 | 5.04 / 2.41 / 1.01 |
| Filter dispatch | 0.27 / 0.00 / 0.00 | 0.26 / 0.00 / 0.00 |
| Filter through visible result | 3.22 / 1.78 / 0.78 | 5.35 / 3.94 / 1.92 |
| TAB | 0.72 / 0.00 / 0.00 | 0.60 / 0.00 / 0.00 |
| RET | 0.59 / 0.00 / 0.00 | 0.57 / 0.00 / 0.00 |

**What a page costs depends on the store.** IndexedDB indexes the actual Dired
and picker collation (directory status, folded and raw names, and the picker's
dot-name grouping). Unfiltered pages read only their requested rows; counts
live on the parent, and seeks and common-prefix extrema use indexes. The `/device` grant list
is ordered in memory. A filter may need to inspect nonmatching names; fuzzy
ranking needs all candidate keys because an unseen name could be the best match.
This does not require fetching every candidate's metadata or file contents.
IndexedDB limits its ordering and common-prefix indexes to retained members,
so a completion prefix is based on the displayed inventory, not on excluded
names beyond the cap. A one-time upgrade backfills the indexes from metadata.

Native POSIX/Windows directories, edwind, SSH, OPFS and granted directories
do not expose a cursor in Edwin's order. Opening one indexes **at most 10,000
raw directory entries**, plus one name to distinguish exactly-full from
truncated. Sorting an underlying OS page in isolation would put entries in the
wrong place between pages. Names and directory status (including link-to-directory
checks where applicable) are needed even for page one. Native follow checks use
the same bounded inventory for names, never a partial inventory as a version.
SSH also caps its key stream at 8 MiB, in 16 KiB frames; a wire-limited
inventory is reported as truncated even below 10,000 names.
Metadata for visible rows is fetched separately; a filtered-out file needn't
be opened just to display a different row. These stores do **not** offer
page-sized first-scan latency. The table above measured the edwind path, not
the native worker, browser, or SSH transport.

In a separate Chromium 155 x64 storage check (512 files, 16-row first page),
provider-only median / maximum ms were 0.7 / 1.4 for IndexedDB, 10.5 / 13.8
for OPFS and 1.6 / 2.6 for a granted directory. These are not 10,000-row editor
latencies: the last two stores enumerate the keys before fetching row metadata.

Project grep uses a separate 100,000-line diagnostic buffer with workers off.

| Action (wall p95 ms) | Direct | Generator |
|---|---:|---:|
| Project grep open / first page / filter / more | 0.18 / 4.14 / 0.29 / 3.59 | 0.16 / 2.95 / 0.49 / 3.41 |
| Project grep preview / TAB / RET | 0.39 / 0.30 / 0.97 | 0.29 / 0.42 / 1.02 |
| Compilation stream: read a settled 64-row page | 1.46 | 1.48 |

Run `node --random-seed=1 --no-concurrent-recompilation test/dired-page-bench.mts direct`,
then `gen`; substitute `path-picker-bench`, `project-grep-bench` and
`compile-view-bench` for the other rows. The last row is a primitive measurement,
not an interactive `compile` timing: a real child writes 100,000 lines; after
exit, time 100 pulls after 10 warmups. It excludes process startup and pipe waits.

## Native startup: process launch to the terminal start screen

Loading five modules after snapshot restore instead of baking them into V8's heap
cost **3.09 ms at the median and 2.95 ms at p95** in this comparison. Both
are below the roughly 10 ms regression that would warrant trying a different
module split. This is the default no-file start screen, not a GUI launch, a
file visit, a daemon attachment, or a disk-cold boot.

| Linux terminal build (64 fresh processes each) | Median wall ms | p95 wall ms |
|---|---:|---:|
| `c3d393f`, before moving the modules | 144.771 | 147.637 |
| `f2bd54a`, after | 147.865 | 150.583 |

Same locked Nix release build (`edwin-native-modules`, terminal only) and
embedded snapshot enabled in both. The pre-change snapshot exceeds the
size guard; neither build ran the Rust tests for this measurement, and neither
source tree nor limit was modified. On Linux x86-64 (Core i5-13500), the
driver and editor shared affinity to four distinct performance cores. Each
launch got an empty private home, cwd and XDG state/config paths, but the OS
file cache stayed warm. Two untimed ABBA blocks warmed both builds; the next
32 ABBA blocks balanced run order. No samples discarded from those 32 blocks.
The median averages the two middle samples; p95 is the 61st sorted sample.

**Fence:** monotonic wall time from immediately before `forkpty` to the PTY
master read containing the end of the completed start-screen draw. The driver
answers the background-colour query (OSC 11) and device attributes (DA1) as
in `native/tests/terminal.rs`, without sleeping for the terminal timeout.
The alternate-screen entry and even the first synchronized draw can be too
early: the editor can paint `*scratch*` before its no-file start screen.
Require `RET opens a line;` followed by the synchronized-update terminator
(`ESC [ ? 2026 l`). After timing, send `:q!` and require both alternate-screen
exit and status zero. This includes fork/exec, snapshot restore, editor
initialization and terminal output, not the physical display's refresh.

<details>
<summary>Reproduce from the repository root (NixOS, Python 3.11+)</summary>

```sh
set -e
D=$(mktemp -d /tmp/edwin-first-draw.XXXXXXXX)
expr='((builtins.getFlake ("path:" + builtins.getEnv "SRC")).checks.x86_64-linux.edwin-native-modules).overrideAttrs (_: { doCheck = false; })'
for rev in c3d393f f2bd54a; do
  git archive --prefix="$rev/" "$rev" | tar xf - -C "$D"
  SRC="$D/$rev" nix build --impure --offline --max-jobs 1 --cores 4 \
    --expr "$expr" -o "$D/bin-$rev"
done

cat >"$D/prompt.py" <<'PY'
import math, os, signal, statistics, sys, tempfile, termios, time

clock = time.monotonic_ns
A, B = sys.argv[1:]
end_draw = b'\x1b[?2026l'

def sample(exe):
    with tempfile.TemporaryDirectory() as home:
        env = dict(HOME=home, XDG_STATE_HOME=home+'/state', XDG_CONFIG_HOME=home+'/config',
                   TERM='xterm-256color', PATH='/run/current-system/sw/bin')
        replies = {b'\x1b]11;?': b'\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', b'\x1b[c': b'\x1b[?62;22c'}
        out = bytearray()
        signal.alarm(20)
        start = clock()
        pid, fd = os.forkpty()
        if not pid:
            termios.tcsetwinsize(0, (24, 80))
            os.chdir(home)
            os.execve(exe, [exe, '-nw'], env)
        while True:
            data = os.read(fd, 65536)
            stop = clock()
            assert data
            out.extend(data)
            for query in tuple(replies):
                if query in out:
                    os.write(fd, replies.pop(query))
            title = out.find(b'RET opens a line;')
            if title >= 0 and out.find(end_draw, title) >= 0:
                break
        assert not replies
        os.write(fd, b':q!\r')
        while b'\x1b[?1049l' not in out:
            out.extend(os.read(fd, 65536))
        assert os.waitpid(pid, 0)[1] == 0
        os.close(fd)
        signal.alarm(0)
        return (stop-start)/1e6

rows = {A: [], B: []}
for block in range(34):
    for exe in (A, B, B, A):
        ms = sample(exe)
        if block >= 2:
            rows[exe].append(ms)
for exe, times in rows.items():
    print(exe, 'ms in run order:', times)
    print('n, median, p95:', len(times), statistics.median(times), sorted(times)[math.ceil(.95*len(times))-1])
PY
TMPDIR="$D" taskset -c 2,4,6,8 python3 "$D/prompt.py" \
  "$D/bin-c3d393f/bin/edwin" "$D/bin-f2bd54a/bin/edwin" | tee "$D/timings.txt"
```

</details>

## Paged views: compilation, undo history, the journal and jobs

Linux x64, Core i5-13500, Node 24.22.3. Four warmups and 21 samples per
action. Each cell gives three **independent p95s in milliseconds**: key to
completed action / time in the source, including waits / worst editor-loop
delay during the action. That delay is the lateness of a 1 ms timer, including
the final gap before completion. It is not physical key-to-paint latency.
`0.00` includes times below 0.005 ms. The command loop receives real keys;
async actions wait for a visible result or cancellation, not just dispatch.

| Compilation (default V8 compilation concurrency) | Direct: wall / source / delay | Generator: wall / source / delay |
|---|---:|---:|
| `RET`, start to first 64 diagnostic lines | 116.69 / 110.24 / 1.04 | 120.59 / 114.31 / 1.27 |
| `g r`, `y`, live rerun to new first page | 117.11 / 107.97 / 1.93 | 116.81 / 111.53 / 1.33 |
| `C-c C-k` to child exit and footer | 5.29 / 3.17 / 1.31 | 5.37 / 3.28 / 1.27 |
| Settled `SPC` forward | 0.56 / 0.00 / 0.00 | 0.57 / 0.00 / 0.00 |
| Settled `PageUp` backward | 0.56 / 0.00 / 0.00 | 0.59 / 0.00 / 0.00 |
| `M-g n` next error | 0.81 / 0.00 / 0.00 | 0.63 / 0.01 / 0.00 |
| `M-g p` previous error | 0.66 / 0.00 / 0.00 | 0.64 / 0.00 / 0.00 |

The Node process host starts a real POSIX process group and reads a **100,000-line,
2,600,000-byte** diagnostic log. A settled run kept 20,000 output lines and
20,000 locations (520,268 UTF-16 units, 20,007 lines with headers and footer).
The live buffer fills from bounded background pulls. Showing the first screen
doesn't wait for EOF. Scrolling uses the indexed buffer; stepping checked the
real file stamps and visited different lines of an already-open source. Start
and rerun require 64 lines from a **new PID**; interrupt requires its exit.
These are 100×24 grid-model draws, not a native terminal or GPU measurement.
These figures precede checked replacement and use a local test filesystem.
They do not bound slow filesystems: diagnostic identity is sampled when a
page is consumed, and metadata checks for distinct files can delay input.

For comparison with the older benches, **forcing synchronous V8 optimization**
(`--no-concurrent-recompilation`) produced the following results on the same
log. Rerun **exceeded 16 ms** of loop delay in the generator with this flag. In a
separate 5,000-line trace TurboFan compiled `drawWindow` in 18.9 and 18.7 ms
and `renderText` in 19.6 ms on the foreground thread. The production-style
run above does not force that work onto the thread.

| Compilation (serialized V8 optimization) | Direct: wall / source / delay | Generator: wall / source / delay |
|---|---:|---:|
| Start | 122.29 / 115.80 / 2.18 | 119.31 / 112.14 / 2.19 |
| Live rerun | 115.87 / 108.55 / 14.70 | 116.76 / 109.58 / 17.93 |
| Interrupt | 5.37 / 3.21 / 1.33 | 5.33 / 3.31 / 1.37 |
| Page forward | 1.76 / 0.00 / 0.76 | 1.85 / 0.00 / 0.85 |
| Page backward | 1.09 / 0.00 / 0.09 | 1.09 / 0.00 / 0.09 |
| Next error | 1.84 / 0.01 / 0.84 | 1.33 / 0.01 / 0.33 |
| Previous error | 1.43 / 0.01 / 0.43 | 1.03 / 0.00 / 0.03 |

| Report command (serialized V8 optimization) | Direct: wall / source / delay | Generator: wall / source / delay |
|---|---:|---:|
| Undo tree `g z`, including head preview | 3.00 / 0.08 / 1.38 | 2.80 / 0.07 / 0.85 |
| `80 p` across a page, including preview | 13.66 / 0.56 / 11.34 | 2.70 / 0.58 / 0.72 |
| `[` parent preview | 0.54 / 0.27 / 0.00 | 0.49 / 0.09 / 0.00 |
| Tree `R`, through checkout | 0.69 / 0.13 / 0.00 | 0.71 / 0.13 / 0.00 |
| Journal `g H`, `C-g` during initial inspection | 6.25 / 0.90 / 0.72 | 3.83 / 0.75 / 0.95 |
| Journal `g H`, through latest preview | 3.56 / 0.66 / 1.71 | 3.88 / 0.50 / 1.42 |
| `80 n`, through older journal preview | 3.51 / 0.49 / 0.81 | 3.38 / 0.44 / 0.75 |
| `RET`, through journal reinspection | 3.35 / 0.52 / 0.76 | 3.36 / 0.47 / 0.89 |
| Journal `R`, through replicated restore | 11.43 / 9.91 / 1.46 | 12.12 / 10.19 / 1.30 |
| `list-jobs`, first page | 5.92 / 0.13 / 2.54 | 6.87 / 0.10 / 3.38 |
| Jobs `]`, next | 8.17 / 0.10 / 4.71 | 4.47 / 0.09 / 1.37 |
| Jobs `[`, previous | 5.04 / 0.09 / 1.16 | 5.26 / 0.08 / 1.64 |
| Jobs `g`, refresh | 4.79 / 0.08 / 1.18 | 4.96 / 0.09 / 2.09 |
| Jobs `RET`, local output | 1.21 / 0.00 / 0.21 | 1.77 / 0.00 / 0.77 |
| Jobs `RET`, 16 KiB edwind result | 1.59 / 0.58 / 0.14 | 0.74 / 0.31 / 0.00 |
| Jobs `c`, through refreshed selection | 12.39 / 0.29 / 3.87 | 8.53 / 0.37 / 2.65 |
| `first-error`, from the second diagnostic (5,000-line log) | 1.05 / 0.00 / 0.05 | 0.92 / 0.01 / 0.00 |
| Tree `]`, preferred child | 0.57 / 0.25 / 0.00 | 0.61 / 0.04 / 0.00 |
| Tree `v`, cross-page goto by node id | 13.03 / 1.03 / 10.63 | 3.88 / 1.06 / 1.30 |
| Tree `d`, show unified diff | 0.36 / 0.00 / 0.00 | 0.47 / 0.00 / 0.00 |
| Tree `d`, return to plain preview | 0.29 / 0.00 / 0.00 | 0.32 / 0.00 / 0.00 |
| Tree `D`, compare selected node to live source | 0.54 / 0.00 / 0.00 | 0.47 / 0.00 / 0.00 |
| `C-c C-q`, restore original report panes | 0.52 / 0.00 / 0.00 | 0.65 / 0.00 / 0.00 |
| Tree `q`, dismiss | 0.65 / 0.00 / 0.00 | 0.75 / 0.00 / 0.00 |
| edwind journal `v`, goto by version | 3.30 / 0.35 / 0.75 | 4.02 / 0.56 / 0.95 |
| edwind journal `t`, goto by timestamp | 3.17 / 0.34 / 0.84 | 3.56 / 0.56 / 1.04 |
| edwind journal `G`, latest | 3.01 / 0.87 / 0.65 | 3.07 / 0.60 / 0.83 |
| Local journal `w`, filter writer | 2.89 / 0.10 / 0.93 | 2.80 / 0.10 / 0.82 |
| Local journal `U`, through visible selective undo | 0.64 / 0.16 / 0.00 | 0.76 / 0.14 / 0.00 |
| Same `U`, through durable sidecar checkpoint | 266.06 / 15.03 / 15.12 | 257.15 / 7.04 / 7.18 |
| Jobs `q`, dismiss | 0.35 / 0.00 / 0.00 | 0.37 / 0.00 / 0.00 |

The local tree had 384 retained nodes and displays 64 metadata rows per
page. Journal browsing started with 97 versions after 96 edits on a separate
edwind. It reconstructed only the selected version, not a list of version
texts. Cancellation was fenced on the actual outstanding inspection RPC.
There were 96 real local jobs, 16 displayed rows and one row of lookahead.
Only explicit `RET` fetched remote output. Cancellation includes the existing
activity indicator's scan of running jobs; the timing is not evidence that
all work triggered by cancellation is constant-time.
The comparison used a 16-character historical selection and a 383-character
live source. The local journal fixture used the native retained-history code
and a fresh 97-version sidecar with alternating writers per sample. `U`
removed version 95, kept the next writer's edit, and recorded the undo on
disk. The separate durable measurement includes the existing 250 ms deferred
checkpoint, atomic rename, and file and directory `fsync`.

Reproduce: `node --random-seed=1 test/report-commands-bench.mts MODE compile`
with `MODE` `direct` and `gen`. Add `--no-concurrent-recompilation` before the
script for the comparison and for the `history`, `journal`, `jobs`, `compile-first`,
`history-extra`, `journal-extra`, `local-journal` and `jobs-extra` families.
Source time is the union of overlapping measured intervals (admission, page
reads, file checks, undo replay/checkout or explicit RPCs). No time is
subtracted from wall. Setup, prompt preparation, resets between samples and
human think time are excluded.

Native startup loads the three report modules and `next-error.scm` after
snapshot restore, before user init. With the new `next-error` state baked
in, one Linux build measured 12,451,882 bytes against the unchanged
12,451,840-byte budget. The reserved Windows margin is unchanged.

## Checked language-document writes

Independent p95s in milliseconds, **direct / generator**. Four warmups and
21 samples per command per evaluator. Wall includes prompt keys and rendering
through command completion, but not human think time. RPC is pipe write through
receipt and parsing of the reply; file I/O is measured separately. Loop delay
samples the foreground event loop with a 1 ms timer. These columns are not
additive.

| Eglot command | Wall | Key to send | RPC | File I/O | Loop delay | Render |
|---|---:|---:|---:|---:|---:|---:|
| Format buffer | 7.41 / 6.96 | 1.63 / 1.52 | 0.33 / 0.35 | 0.14 / 0.16 | 3.40 / 3.07 | 3.57 / 3.37 |
| Format region | 4.90 / 4.43 | 1.72 / 1.44 | 0.30 / 0.30 | 0.26 / 0.21 | 1.79 / 1.30 | 1.26 / 1.16 |
| Rename | 9.62 / 7.85 | 4.17 / 3.94 | 0.58 / 0.58 | 0.21 / 0.22 | 2.68 / 2.40 | 4.04 / 3.77 |
| Code actions | 8.24 / 7.84 | 1.76 / 1.89 | 0.38 / 0.37 | 0.21 / 0.22 | 1.97 / 1.87 | 2.06 / 2.12 |
| Quick fix | 6.29 / 5.51 | 1.54 / 1.46 | 0.34 / 0.35 | 0.17 / 0.19 | 1.53 / 1.60 | 1.07 / 1.02 |
| Organize imports | 8.27 / 7.18 | 1.49 / 1.38 | 0.38 / 0.37 | 0.07 / 0.09 | 3.39 / 2.37 | 3.00 / 3.06 |

Headless Node 24.22.3 on Linux, two CPUs, a real child pipe and canned
server replies. Formatting edited a quoted Markdown fence; ordinary
workspace operations edited two open files. The benchmark checks the
published text, displayed model, unchanged disk contents and that one undo
restores every changed source.
These are not screen-paint times or worst-case server latency.

```sh
for m in direct gen; do
  taskset -c 4,5 node --random-seed=1 --no-concurrent-recompilation test/lsp-writes-bench.mts "$m"
done
```

## Worktree streams: Git and Jujutsu

The first table is the original run on `26aa0ad4ab`, not a comparison
against main. Its apparent twofold evaluator difference for blame did not
reproduce in the matched runs below.

Linux x64, Node 24.22.3, Git 2.56.1, jj 0.47.1. Four warmups and 21 measured
commands per cell. Figures are independent p95 **wall / source / maximum
1-ms timer delay**, in milliseconds. Wall ends when the requested page is
visible, not when the command first yields. Source is the union of provider
and supervised child intervals; it is not subtracted. These are headless
editor timings with real repositories and subprocesses, not native frame times.

| Command | Direct | Generator |
|---|---:|---:|
| Git status open | 670.45 / 653.65 / 15.19 | 661.60 / 651.83 / 9.01 |
| Git status refresh | 682.83 / 659.83 / 21.28 | 654.39 / 645.16 / 20.77 |
| Unfold file | 1.79 / 0.00 / 0.79 | 2.76 / 0.00 / 1.76 |
| Fold file | 1.32 / 0.00 / 0.32 | 1.89 / 0.00 / 0.89 |
| Next file page | 552.31 / 540.81 / 10.22 | 549.01 / 539.92 / 7.61 |
| JJ status/log open | 110.64 / 89.15 / 7.83 | 95.07 / 77.63 / 5.40 |
| JJ refresh | 104.38 / 92.75 / 19.57 | 97.62 / 84.78 / 15.40 |
| JJ next page (`+`) | 124.30 / 95.68 / 11.35 | 118.27 / 84.98 / 22.10 |
| JJ final page (`RET`) | 131.70 / 96.26 / 13.10 | 114.70 / 86.00 / 16.13 |
| Git log open | 241.32 / 231.29 / 1.74 | 242.20 / 225.36 / 7.34 |
| Git log refresh | 248.51 / 239.40 / 6.53 | 234.22 / 221.56 / 17.02 |
| Git log next page (`+`) | 130.87 / 122.12 / 3.26 | 122.34 / 115.10 / 3.39 |
| Git log final page (`RET`) | 122.79 / 113.74 / 3.54 | 120.60 / 114.42 / 3.10 |
| Git blame open through last line | 1250.13 / 1218.01 / 33.83 | 570.00 / 552.16 / 13.23 |
| Git blame refresh through last line | 1220.63 / 1190.41 / 10.75 | 575.88 / 547.78 / 17.91 |
| Stage one of two hunks | 1248.38 / 1236.12 / 19.24 | 1252.86 / 1241.31 / 23.52 |
| Unstage same hunk | 1159.25 / 1145.41 / 6.32 | 1144.58 / 1135.96 / 7.71 |

Git status used 160 modified files. Porcelain has no cursor: open/refresh
read a capped inventory; `+` adds identities and patches for another page.
The histories contained 640 imported commits; JJ also had its working change
and root. JJ lacks a topological offset, so `+` reads a bounded prefix again
(at most 4,096 changes, 16 MiB). Blame used 384 lines over three revisions.
Git log reads the next range from its opening commit; blame reads its file
once and passes the checked contents to Git. No provider batch exceeded 64
rows. Hunk timings exercise the existing native commands, their checked
index writes and the resulting status refresh, not a Scheme command migration.

**The 16-ms timer-delay target was not consistently met.** Both evaluators
exceeded it on Git status refresh and staging. Delay sampling found gaps
overlapping source work; subprocess wait time alone does not explain an
editor-thread delay. Local file folding took under 3 ms without VCS I/O.

Reproduce: `node --random-seed=1 --no-concurrent-recompilation
test/worktree-commands-bench.mts MODE FAMILY scale`, with `direct` and `gen`
and families `git-status`, `jj-status`, `git-log`, `git-blame`, `git-apply`.
`VC_BENCH_DELAYS=1` also samples the editor thread during stalls.

### Did the first worktree-stream implementation regress?

Yes. The same fixture and headless process host on `3d3c9bd` and
`26aa0ad4ab` gave these p95 wall times (milliseconds, **direct / generator**).
Each run used four warmups and 21 samples. Refresh ended at publication
of the new rows, even when their text was identical to the old rows. The
hunk fixture contained one modified file with two hunks; the harness
checked the actual index blob after each operation.

| Action | Main | First implementation |
|---|---:|---:|
| Git status open | 318 / 260 | 654 / 660 |
| Git status refresh (current view) | 304 / 259 | 654 / 678 |
| Git status next 64 files | All 160 already visible | 560 / 567 |
| Git status refresh, all 160 visible | 304 / 259 | 990 / 994 |
| Unfold file | 1.38 / 3.02 | 3.62 / 0.98 |
| Fold file | 1.35 / 13.73 | 3.41 / 3.28 |
| Git blame open, all 384 lines | 158 / 122 | 591 / 601 |
| Git blame refresh, all 384 lines | 164 / 168 | 615 / 591 |
| Git log open | 222 / 455 | 368 / 296 |
| Git log refresh | 287 / 455 | 402 / 310 |
| Git log next page | 121 / 252 | 207 / 167 |
| Git log final page | 146 / 233 | 189 / 186 |
| JJ open | 78 / 77 | 210 / 180 |
| JJ refresh | 75 / 76 | 218 / 171 |
| JJ next page | 85 / 78 | 248 / 173 |
| JJ final page | 91 / 94 | 257 / 206 |
| Stage one hunk | 558 / 521 | 1,424 / 1,286 |
| Unstage it | 529 / 529 | 1,324 / 1,156 |

These runs were sequential but not CPU-pinned. The old 1,250 vs 570 ms
blame difference was not reproducible: both evaluators issued exactly
eight config probes, three `rev-parse`, three `ls-files`, and two `blame`
children. An isolated rerun of the original direct benchmark took 591 ms.
Git Trace2 put Git itself at 0.6–1.9 ms per invocation in the matched
blame run; the headless Node process-group supervisor took 52–55 ms
**including** Git. Native Edwin does not start Node to supervise Git.

The original stage/unstage ran 29/27 Git children vs 23/23 on main, and
serialized more of them. Each also prepared and installed a private index
and read two index revisions. Direct-mode mean checked installation was
4.56/4.48 ms, preparation 1.03/0.86 ms, and a revision read 0.42/0.44 ms.
The lock and index comparison did **not** explain the 0.8-second regression.

Original branch, direct mode: **count × mean supervised lifetime in ms**.
The repeated short invocations, not a long-running `git diff` or `git blame`,
accounted for most of the slow source intervals.

| Action | `26aa0ad4ab` subprocesses |
|---|---|
| Status open / refresh | config 7×52–53, rev-parse 4×51, status 52, log 50–51, diff 53 |
| Next file page | config 5×53, rev-parse 4×51, diff 53 |
| Blame open | config 8×54, ls-files 3×54, rev-parse 3×54, blame 2×52 |
| Stage | config 14×54, rev-parse 5×53, diff 4×53, status 3×53, apply 56, log 54, grep 54 |
| Unstage | config 13×54, rev-parse 5×53, diff 3×53, status 3×54, apply 54, log 53, grep 56 |

### What the matched timings measure

The comparison uses the same benchmark driver, repository generator,
checked filesystem fixture and process supervisor for both product trees.
`VC_BENCH_SOURCE` selects the product; `VC_BENCH_FIXTURE` selects the common
test host. `VC_BENCH_TRACE2=1` records Git's own start-to-exit time separately
from the child's supervised lifetime. Four warmups and 21 samples per cell;
the p95 is the twentieth sorted observation. Main's status has no `+`: it
already shows all 160 files at open. Its full-refresh comparator is the
same measurement as its ordinary refresh, not another sample.

The host still yields an input turn between pages, even for an already
buffered reply. On Node this includes a timer interval: an already queued
zero-delay close must run before the next page escapes.

The optimized status batches the visible paths into literal pathspecs. It
shares ancestor identity checks within a synchronous slice, then verifies
the ancestors again before reusing the result. `+` retains the previous
inventory and fetches the next files' patches, not all previous patches.
Simultaneous reads in the same pinned request share a config preflight;
a later batch, another request or a different repository does not.

A hunk operation now refreshes only the named paths (both names for a
rename). Other rows advance to the installed index revision only if the
transaction took the exact displayed predecessor. An intervening write
instead leaves the view stale and tells the user to refresh. Comparing the
whole index under `index.lock` is intentional: changing an unrelated index
entry must still prevent installation. There is no full-status, history
or repository-wide TODO search on the successful hunk path.

Blame sends the descriptor-checked contents to **one** `git blame` instead
of rereading the file with Git for each display page. The host checks HEAD
and the selected path's index stages before and after the read. Main did
neither check. These fences cannot be moved into the middle of the read:
they are what refuse a HEAD or index change while the result is in flight.

### Main versus optimized worktree streams

Alternating images on the same four P-cores (4, 6, 8, 10; not reserved).
Each cell is p95 **wall / source / maximum timer delay**, ms, using the
same flags and fixtures as above. No optimized cell missed 16 ms in this
run; that is a percentile, not a worst-case guarantee.

| Action | Main direct | Optimized direct | Main generator | Optimized generator |
|---|---:|---:|---:|---:|
| Git status open | 244.15 / 242.62 / 20.88 | 303.81 / 292.65 / 5.91 | 246.77 / 244.19 / 19.16 | 303.45 / 293.21 / 5.89 |
| Git status refresh | 233.54 / 231.97 / 8.66 | 302.60 / 292.97 / 5.29 | 237.81 / 236.91 / 9.99 | 310.57 / 295.11 / 6.87 |
| Unfold file | 1.00 / 0 / 0 | 1.86 / 0 / 0.86 | 1.90 / 0 / 0.90 | 0.75 / 0 / 0 |
| Fold file | 1.06 / 0 / 0.06 | 0.70 / 0 / 0 | 1.24 / 0 / 0.24 | 2.01 / 0 / 1.01 |
| Next 64 files | — | 296.52 / 286.24 / 2.54 | — | 302.33 / 291.58 / 4.97 |
| Refresh all 160 files | 233.54 / 231.97 / 8.66 | 326.70 / 308.58 / 8.00 | 237.81 / 236.91 / 9.99 | 325.16 / 307.87 / 6.20 |
| JJ open | 69.81 / 66.79 / 4.33 | 72.76 / 63.70 / 4.94 | 60.97 / 58.83 / 2.73 | 73.06 / 61.34 / 6.75 |
| JJ refresh | 65.96 / 64.76 / 4.21 | 68.88 / 65.06 / 2.57 | 60.47 / 58.61 / 3.89 | 64.11 / 60.24 / 2.60 |
| JJ next page | 70.81 / 68.17 / 3.38 | 83.07 / 74.39 / 3.95 | 63.06 / 60.83 / 3.96 | 74.80 / 65.82 / 4.71 |
| JJ final page | 89.72 / 69.89 / 9.56 | 73.27 / 65.33 / 6.16 | 66.59 / 64.14 / 9.83 | 76.73 / 66.22 / 4.04 |
| Git log open | 198.41 / 196.59 / 8.85 | 105.94 / 98.23 / 6.22 | 201.21 / 192.61 / 5.93 | 106.40 / 98.12 / 6.72 |
| Git log refresh | 196.53 / 194.47 / 8.74 | 107.72 / 100.27 / 4.04 | 192.93 / 191.94 / 4.70 | 111.48 / 99.42 / 5.96 |
| Git log next page | 101.43 / 100.65 / 4.76 | 106.57 / 100.08 / 2.44 | 98.04 / 96.93 / 4.89 | 109.73 / 101.52 / 2.59 |
| Git log final page | 102.28 / 101.28 / 2.63 | 102.15 / 96.94 / 4.73 | 100.18 / 97.80 / 3.02 | 104.90 / 98.81 / 5.86 |
| Blame open, all 384 lines | 96.33 / 94.13 / 3.10 | 312.92 / 294.97 / 5.21 | 97.96 / 96.22 / 3.12 | 324.10 / 298.77 / 5.80 |
| Blame refresh, all 384 lines | 98.65 / 96.44 / 19.37 | 322.74 / 300.58 / 13.12 | 100.45 / 99.21 / 19.63 | 325.06 / 297.49 / 5.91 |
| Stage one hunk | 480.47 / 479.24 / 36.59 | 539.52 / 536.89 / 7.07 | 476.28 / 475.01 / 7.50 | 543.64 / 540.27 / 6.25 |
| Unstage it | 477.25 / 475.89 / 6.94 | 535.71 / 532.69 / 5.34 | 484.10 / 481.80 / 19.00 | 535.70 / 532.24 / 8.30 |

**Where the wall time went.** Direct mode, count × mean supervised child
lifetime in ms, rounded; the generator issues the same children. Lifetimes
overlap. Git Trace2 measures Git itself; child lifetime also includes the
headless Node group keeper, IPC and teardown. Do not extrapolate the
keeper cost to the native editor.

| Action | Main | Optimized |
|---|---|---|
| Status open | config 7×55, status 57, diff 2×57, grep 59, hash-object 51, log 50, rev-parse 51 | config 3×46, rev-parse 2×47, status 48, diff 50, log 47 |
| Status refresh | config 7×54, status 55, diff 2×56, grep 57, hash-object 50, log 52, rev-parse 51 | config 3×47, rev-parse 2×47, status 48, diff 50, log 48 |
| Next file page | — | config 3×47, rev-parse 2×45, diff 48; no status or repository-wide diff |
| Full refresh | Same as status refresh | config 3×46, rev-parse 2×48, status 48, diff 56, log 52, grep 53 |
| Git log open | config 2×47, rev-parse 47, log 48 | config 48, log 46 |
| Blame open | config 46, blame 46 | config 3×47, rev-parse 2×48, ls-files 2×47, blame 46 |
| Blame refresh | config 47, blame 46 | config 3×48, rev-parse 2×48, ls-files 2×48, blame 46 |
| Stage | config 11×53, rev-parse 2×48, hash-object 2×51, status 2×53, diff 3×53, apply 49, grep 55, log 51 | config 5×46, rev-parse 2×45, status 3×49, diff 4×49, apply 48 |
| Unstage | config 11×53, rev-parse 2×48, hash-object 2×50, status 2×52, diff 3×53, apply 49, grep 55, log 50 | config 5×46, rev-parse 2×46, status 3×48, diff 3×48, apply 49 |
| JJ open / refresh / next / final | One `jj log`: 62 / 61 / 63 / 66 | One `jj log`: 59 / 58 / 61 / 61 |

- **Status:** eight children instead of fourteen at open, but the
  post-diff HEAD/config fence is serial. On this host those two children
  take about 93 ms; Git itself takes 0.55 and 1.25 ms. The three
  index receipt reads average 0.61 ms each. At full refresh, the 160
  issued file rows and checked presentation also cost time: the p95
  outside children is 29 ms versus 2 ms on main. Folding uses no child;
  its sub-2.1-ms timings varied by more than 10% in both directions.
- **Blame:** each fence runs one config probe, then `rev-parse` and
  literal-path `ls-files --stage` together. Git takes 1.29 / 0.52 /
  0.46 ms respectively and 0.97 ms for blame itself. Each fence therefore
  adds roughly 95 ms of *supervised* critical path here. Both evaluators
  use the same path. Dropping either fence would accept a stale result.
- **Stage/unstage:** 15/14 processes versus 23/23 on main. The remaining
  difference is in *serial* checks: verify repository and trust, compare
  the selected preimage before and after private `apply`, then bind the
  refreshed rows to the installed index and HEAD. Mean checked index
  prepare/install/revision: 0.58 / 3.18 / 0.59 ms for stage, 0.49 /
  2.57 / 0.22 ms for unstage. Git itself takes about 4 ms to apply,
  under 1 ms per selected status/diff. None of those checks was removed.
- **Paged histories:** Git log opens at the first returned commit;
  continuation still uses that commit. JJ raw `next 1` asks for two
  records (one lookahead); continuation verifies the returned prefix
  before issuing another row. Display open/refresh/next/final take
  4/1/4/3 stream pages instead of 9/5/13/13. JJ next still takes
  12–13 ms p95 outside children versus 2–3 ms on main. This includes
  yielding between pages and checking pinned identity and issued rows.
  Git log next in generator mode likewise had 101.52 ms source in
  109.73 ms wall, versus 96.93 in 98.04 on main.

**The loop, not the child.** Profiling an earlier optimized run reproduced
a 19.72-ms JJ refresh gap: 20.02 ms was V8 optimizing `renderText` on the
editor thread under `--no-concurrent-recompilation`, not a Git read or GC.
With normal concurrent optimization that compilation ran off-thread;
refresh delay was 4.41 ms. Rendering now avoids a redundant cell fill,
repeated color parsing and repacking plain rows' highlight flags. In an
ordinary-JIT matched microbenchmark, 31 cached plain rows went from
38–39 to 27 µs; fresh rows from 46 to 35–36 µs. A separate forced-serial
diagnostic still saw a 19.36-ms final-page gap (4.24 ms with normal JIT).
The table above retains the original forced-serial flag, not the more
favorable normal-JIT figures.

### Cost of a supervised Git child

The earlier 93 ms was **two serial calls**: check the repository's effective
configuration, then `rev-parse`. It was not 93 ms of identity checking or a
90-ms wait after Git exited. Main's 14 children overlapped: 244/14 is a
throughput figure, not the latency of a child. On `fc61165`, one ordinary
headless `rev-parse` measured 49.75 ms median, 52.56 ms p95.

Single-operation latency in **median / p95 ms**, four warmups and 21 serial
samples of `rev-parse --verify HEAD` in a one-commit repository. Git 2.56.1,
Node 24.22.3; headless pinned to CPU 4 and the release terminal to CPUs 0,2.
`Vc.run` includes the config check. Neither the UI nor startup is in this clock.

| Operation | Headless before | Headless after | Native before | Native after |
|---|---:|---:|---:|---:|
| One Git child, ordinary cwd | 49.99 / 51.83 | 22.80 / 24.15 | 1.31 / 4.12 | 1.25 / 4.01 |
| One Git child, pinned cwd | 50.64 / 51.67 | 22.55 / 25.14 | 1.23 / 1.66 | 1.25 / 1.56 |
| `Vc.run`, ordinary repository | 100.43 / 104.23 | 46.89 / 50.04 | 2.81 / 5.45 | 2.66 / 6.91 |
| `Vc.run`, pinned repository | 102.12 / 104.48 | 47.81 / 50.56 | 2.84 / 4.45 | 2.76 / 4.53 |

Headless starts a Node session leader for each child, checked or not. Even
without launching a target, median time to the keeper's ready message fell
from 49.40 to 22.87 ms when the keeper stopped loading Node's TypeScript
stripper. The remaining Node launch keeps ownership of the process group;
the config check and Git child now cost about one **old** child, not one new
child. No timeouts, group teardown or cwd checks changed.

Native uses SIGCHLD and pipe readiness, not a Node keeper. After the change,
scoped config and `rev-parse` took 1.28 and 1.27 ms median from spawn to exit
callback. Last stdout to exit notification on an ordinary child was 0.06 ms.
Neither path requests the optional wait for group drain. Reproduce with
`test/proc-supervision-bench.mts` and `tools/native-proc-bench.js`; the latter
runs inside a private terminal build, not a simulated native host.

### Publication versus eligibility on `fc61165` and the rebased branch

The headless editor now answers two different timing questions: **when are
the new rows visible, and when can I use them?** The read clock stops at
publication of the new model, not the loading message or an identical old
render. Delivery to the headless display backend is recorded separately.
The write clock stops at completed refresh. A new measurement cannot start
until all checks from the preceding action have settled. The driver also
checks the actual Git index after each stage/unstage.

Both images used the new keeper and the same checked filesystem fixture,
Git 2.56.1, JJ 0.47.1, Node 24.22.3, the same four P-cores, seed and JIT
flags as above. Four warmups and 21 samples per command per evaluator;
160 changed paths, 640 commits, 384 blame lines, one file with two hunks
for stage/unstage. `VC_BENCH_DATA` records the individual endpoints and
supervised child lifetimes, including children started *after* publication.

P95 **wall / source / maximum timer delay**, ms. “Next” is the first
continuation and “final” is `RET` on the last continuation row.

| Action | Main direct | Branch direct | Main generator | Branch generator |
|---|---:|---:|---:|---:|
| Git status open | 124.02 / 114.84 / 12.74 | 111.29 / 103.02 / 6.45 | 121.19 / 116.66 / 10.36 | 112.52 / 101.79 / 9.80 |
| Git status refresh | 128.06 / 127.12 / 19.21 | 109.88 / 101.95 / 6.19 | 126.56 / 125.78 / 19.20 | 112.13 / 104.08 / 6.25 |
| Unfold file | 1.85 / 0 / 0.85 | 1.35 / 0 / 0.35 | 2.55 / 0 / 1.55 | 0.79 / 0 / 0 |
| Fold file | 1.58 / 0 / 0.58 | 0.61 / 0 / 0 | 0.96 / 0 / 0 | 0.76 / 0 / 0 |
| Next 64 files | — | 117.50 / 109.58 / 6.70 | — | 113.77 / 102.93 / 7.43 |
| Refresh all 160 files | 128.06 / 127.12 / 19.21 | 116.67 / 103.71 / 2.81 | 126.56 / 125.78 / 19.20 | 119.96 / 107.92 / 3.11 |
| Git blame open | 51.62 / 50.27 / 3.06 | 118.24 / 100.35 / 2.96 | 50.92 / 49.85 / 2.94 | 122.80 / 103.68 / 3.96 |
| Git blame refresh | 50.76 / 48.58 / 1.68 | 117.29 / 100.17 / 5.74 | 54.85 / 50.82 / 1.58 | 119.14 / 101.34 / 3.18 |
| Git log open | 102.41 / 100.13 / 7.21 | 74.48 / 56.34 / 2.91 | 99.48 / 98.72 / 2.28 | 63.33 / 55.13 / 2.07 |
| Git log refresh | 99.46 / 98.14 / 3.03 | 67.76 / 60.23 / 3.33 | 99.91 / 98.79 / 3.03 | 65.07 / 55.53 / 3.15 |
| Git log next | 55.53 / 54.89 / 2.37 | 62.48 / 54.59 / 2.79 | 52.86 / 52.13 / 2.61 | 63.93 / 56.53 / 2.20 |
| Git log final | 53.81 / 53.01 / 3.45 | 59.45 / 54.53 / 5.17 | 52.54 / 51.53 / 2.88 | 62.04 / 57.41 / 6.30 |
| JJ open | 40.18 / 35.58 / 4.47 | 51.04 / 40.86 / 4.07 | 42.13 / 36.80 / 1.21 | 51.93 / 41.43 / 4.64 |
| JJ refresh | 37.68 / 35.89 / 3.73 | 41.73 / 37.84 / 1.68 | 37.46 / 34.84 / 3.71 | 47.98 / 44.40 / 2.31 |
| JJ next | 40.37 / 39.13 / 3.63 | 52.85 / 44.69 / 3.34 | 43.36 / 42.11 / 3.80 | 56.07 / 48.80 / 5.62 |
| JJ final | 42.52 / 41.13 / 4.23 | 49.52 / 43.48 / 4.95 | 41.25 / 39.61 / 1.97 | 55.27 / 48.18 / 4.57 |
| Stage one hunk | 229.88 / 227.92 / 4.92 | 281.64 / 278.36 / 6.51 | 233.17 / 231.92 / 20.89 | 277.41 / 273.56 / 4.98 |
| Unstage it | 244.90 / 243.45 / 20.62 | 272.06 / 268.16 / 4.90 | 237.80 / 236.24 / 5.83 | 275.24 / 271.98 / 5.66 |

P95 **delivery to headless display / row eligible**, ms (branch). All 21
samples delivered a frame. Eligibility includes the command becoming idle.
Log has no HEAD after-check to move: its first returned commit pins the log,
and every continuation reads that commit, not HEAD.

| Read | Direct | Generator |
|---|---:|---:|
| Status open | 111.83 / 162.71 | 113.04 / 161.44 |
| Status refresh | 110.33 / 161.65 | 112.40 / 164.11 |
| Next 64 files | 119.28 / 167.93 | 114.08 / 164.93 |
| Refresh all files | 116.97 / 168.21 | 120.50 / 170.54 |
| Blame open | 123.87 / 175.99 | 128.93 / 185.34 |
| Blame refresh | 120.29 / 173.87 | 125.24 / 175.28 |

**What still misses.** The 10% read and main-speed write targets were not
met everywhere. The highest p95 timer delay on the branch, **including**
the background checks, was 10.53 ms (generator blame refresh).

- Git status requests 32 records per underlying pull instead of 16. On 48
  paths this cut five input turns to three, without changing either set
  of 48 path checks. The user-visible page and host's byte/row caps did
  not change. Six Git children ran before open publication; two after.
- Blame still must establish HEAD and this file's index stages **before**
  starting `git blame --contents`. In the direct p95-open sample this took
  48 ms (config, then parallel `rev-parse` and `ls-files`). Main did not
  do it. The second such check began at 119.5 ms, after publication; it
  cannot retroactively make an unverified row usable. A failed check is
  visible in the mode line until refresh. Literal cursors still verify
  before returning their last page.
- Git log continuation was 6–11 ms slower. In the p95-wall samples,
  5.3–10.5 ms was outside the two children on the branch versus 0.6–1.0
  ms on main. A separate 300-commit direct trace measured 1.1–1.2 ms
  per page turn and 0.3–0.9 ms in repository pin/pointer checks per
  command. A turn between pages lets input and a queued close run.
- JJ still runs one `jj log` per command. With 300 commits, direct open
  spent 5.69 ms yielding for admission and four pages, 0.76 ms verifying
  repository identity, 0.59 ms decoding/issuing and 0.29 ms presenting
  and checking row receipts (medians). Refresh/next spent 2.24/2.21 ms
  yielding and 0.87/1.02 ms checking identity. The previous prefix is
  checked before extending it; unchanged rows are not formatted again.
- Stage/unstage were 27–52 ms slower. Both retained effective-repository
  and trust checks, the index lock, and the selected preimage checks on
  **both** sides of private `git apply`. The second preimage check took
  51/47 ms (stage/unstage, direct p95-wall samples). The installed
  HEAD/split-index fence before publishing the refreshed rows took a
  further 47/50 ms. None of these moved to the background.

### Cost of the repository, snapshot and index checks after `b4242aa`

Same headless host, CPU affinity, versions, flags, warmups, 21 samples and scale fixtures as above. The filesystem and process fixtures now implement the same checked reads, isolated child policy and index proof operations as the host. Deltas compare the individual p95s with the recorded `b4242aa` samples; these are not interleaved runs. Costs include supervision, not just time inside Git or JJ.

| Action | Direct wall / source / timer (ms) | Δ wall | Generator wall / source / timer (ms) | Δ wall |
|---|---:|---:|---:|---:|
| status open | 209.68 / 201.03 / 7.19 | +98.40 | 238.30 / 230.74 / 12.56 | +125.78 |
| status refresh | 209.57 / 202.01 / 9.62 | +99.70 | 221.02 / 213.26 / 10.64 | +108.89 |
| status unfold file | 0.92 / 0.00 / 0.00 | -0.42 | 1.03 / 0.00 / 0.03 | +0.25 |
| status fold file | 1.16 / 0.00 / 0.16 | +0.55 | 1.27 / 0.00 / 0.27 | +0.51 |
| status next file page | 195.94 / 188.65 / 8.07 | +78.44 | 225.28 / 217.57 / 8.38 | +111.51 |
| status refresh all files | 221.51 / 209.16 / 5.26 | +104.84 | 249.31 / 237.79 / 6.21 | +129.35 |
| blame open through last line | 283.06 / 263.06 / 9.79 | +164.82 | 187.01 / 169.36 / 4.84 | +64.21 |
| blame refresh through last line | 267.24 / 248.80 / 7.96 | +149.95 | 195.10 / 177.73 / 6.67 | +75.97 |
| git log open | 267.72 / 255.14 / 5.08 | +193.23 | 211.17 / 203.36 / 7.16 | +147.84 |
| git log refresh | 257.00 / 251.08 / 7.31 | +189.24 | 223.49 / 216.79 / 7.82 | +158.42 |
| git log next page (+) | 137.74 / 130.14 / 3.20 | +75.27 | 122.65 / 116.09 / 4.42 | +58.72 |
| git log final page (RET) | 132.99 / 128.16 / 9.37 | +73.53 | 113.19 / 107.99 / 5.57 | +51.15 |
| jj status/log open | 95.52 / 86.29 / 8.27 | +44.48 | 107.95 / 101.97 / 8.01 | +56.02 |
| jj status/log refresh | 92.73 / 88.87 / 2.79 | +51.00 | 106.09 / 101.84 / 5.34 | +58.11 |
| jj status/log next page (+) | 96.25 / 89.00 / 6.25 | +43.41 | 110.33 / 100.32 / 6.41 | +54.26 |
| jj status/log final page (RET) | 93.78 / 85.23 / 5.52 | +44.27 | 119.97 / 113.56 / 4.76 | +64.69 |
| stage one of two hunks | 744.22 / 734.70 / 13.45 | +462.58 | 801.83 / 783.18 / 13.10 | +524.42 |
| unstage same hunk | 773.32 / 759.17 / 6.95 | +501.25 | 806.16 / 789.79 / 14.60 | +530.93 |

- Read endpoints are publication, not authority to act. On open, p95 action eligibility was 321/347 ms for status, 403/271 ms for blame, and 134/162 ms for JJ (direct/generator). Git log freezes decorations and ancestry up front; later pages do not reread them.
- Status open used 13 Git children across publication and verification versus 8 before: effective repository discovery, exact symbolic HEAD, and a second bounded porcelain inventory. Log open used 6 versus 2, including the decoration snapshot. Blame used 11 versus 8. JJ used one log plus two operation reads versus just the log; it no longer snapshots the dirty working copy. A direct JJ operation read averaged 34 ms supervised.
- Stage used 37 Git children across verification, install and display refresh versus 15 before. In direct mode the two complete index manifests averaged 24 ms each, the selected blob read 23 ms, and the two private applies 24 ms each. These verify the selected change and the rest of the candidate, including opaque extensions. Repository binding and symbolic HEAD are checked again. The native-style prepare/seal/install operations in the headless fixture averaged 1/1/3 ms. Concurrent steps overlap; adding child times does not give command latency.
- Folding still performs no source work. The largest p95 timer delay in this run was 14.60 ms (generator unstage); the additional latency is principally waiting for checked I/O, not time in a key handler.

### Native terminal: key to visible Git result

These are **native Edwin**, not the Node host above. Linux x86-64, i5-13500,
CPUs 4,6,8,10, Git 2.56.1, release terminal build, shipped generator
evaluator, 120×32 PTY. Each cell is **p95 wall ms / Git children**. Time
runs from input dispatch on the live frame until the result has been drawn
and flushed to the PTY, not until the terminal emulator presents pixels.
Counts include children of the command that run after publication; they were
constant across samples. The last column times action eligibility separately.

| Action | Before streams (`fc61165`) | Merged streams (`07138e9`) | After optimization | Eligible p95 ms, before / merged / after |
|---|---:|---:|---:|---:|
| Status open, 160 modified files | 25.7 / 14 | 77.7 / 13 | 71.9 / 13 | 25.5 / 92.8 / 87.0 |
| Blame open, all 384 lines | 12.3 / 2 | 31.2 / 11 | 26.9 / 11 | 11.5 / 36.5 / 39.8 |
| Log open, first 256 of 640 commits | 14.5 / 4 | 14.6 / 6 | 17.4 / 6 | 14.0 / 13.4 / 16.9 |
| Stage one of two hunks | 35.9 / 23 | 190.0 / 37 | 87.2 / 35 | 35.9 / 200.6 / 98.4 |
| Unstage that hunk | 36.0 / 23 | 185.2 / 36 | 87.7 / 34 | 36.0 / 196.6 / 99.8 |

Four warmups, then 21 samples per command per image; nearest-rank p95.
Status used to show 160 files at once; the merged command shows 64 and a
continuation. Blame, log and status opens check the entire result, not a
loading buffer. Stage/unstage start on the same hunk and include repaint of
the updated status. Independent Git reads verify the exact indexed blob and
the unchanged worktree bytes outside each timed interval. Repeating the hunk
measurements in reverse image order gave stage/unstage p95 **84.2/88.3 ms**
after versus **189.3/188.4 ms** on merged main.

Two private `git apply` children are still required: the replay proves the
opaque index extensions, which `ls-files` cannot. Native Edwin now wakes
when the group observer finishes rather than collecting its answer on the
next 20 ms timer. Across the stage samples, supervised `apply` child p95
fell from 23.5 to 2.2 ms. The two index manifests describe **different**
indexes (locked original and sealed candidate); both remain. Reading the
sealed manifest and looking up the selected immutable blob IDs now use one
repository/configuration preflight instead of two. There is still one
bounded `cat-file --batch` for both blobs, and publication still rechecks the
selected preimage, repository binding and lock. No write check runs after
the write it protects.

To reproduce, append `tools/native-worktree-cases.js` and then
`tools/native-worktree-bench.js` to `src/vc.ts` **in a disposable source
tree** before stripping/building the terminal binary (as in
`tools/native-proc-bench.js`). For each `EDWIN_VC_FAMILY` (`status`, `blame`,
`log`, `apply`), set `EDWIN_VC_REPO` to a new absolute path and `EDWIN_VC_FILE`
to the path printed by `python3 tools/native-worktree-fixture.py "$EDWIN_VC_FAMILY" "$EDWIN_VC_REPO"`.
Export those three variables and `EDWIN_LOG`, use an isolated home, and run
`edwin -nw -f native-worktree-bench` on a PTY. The log contains individual
samples, child commands and the publication, paint and eligibility clocks.

### Native terminal: Scheme comparison and hunk commands

Same Linux native PTY and clocks as above. Before = `26f1b3d` (step 1).
Each fixture ran before/after, then after/before, four warmups and 21 measured
executions per image each time. The table pools all 42 samples per cell;
p95 is nearest rank. “Paint” ends when the terminal flushes the correct panes
or updated status. “Eligible” includes the command and any pending view
verification. The two clocks need not finish in that order. Children are
Git or JJ children per command; the counts did not change.

| Action | Paint p95 ms, before → after | Eligible p95 ms, before → after | Children |
|---|---:|---:|---:|
| Status open, 160 modified files | 61.7 → 45.6 | 85.3 → 62.7 | 13 |
| Git status `D` (HEAD) | 39.1 → 38.9 | 39.1 → 38.8 | 9 |
| Git status `C-c i` (index) | 27.9 → 27.3 | 27.8 → 27.3 | 6 |
| Git revision row `D` | 39.0 → 32.1 | 38.9 → 32.1 | 9 |
| Git `diff-file-revision` | 28.1 → 38.7 | 28.0 → 38.7 | 9 |
| `diff-file-index` | 19.8 → 29.3 | 19.8 → 29.2 | 6 |
| Git conflict row `D` | 10.3 → 3.3 | 7.4 → 3.2 | 0 |
| Git conflict row `C-c c` | 6.3 → 4.5 | 6.3 → 4.5 | 0 |
| Git `diff-file-conflict` | 1.8 → 4.1 | 1.5 → 4.1 | 0 |
| JJ working-copy row `D` (first parent) | 52.0 → 57.7 | 51.9 → 57.6 | 4 |
| JJ historical change row `D` | 55.9 → 49.8 | 55.9 → 49.8 | 4 |
| JJ `diff-file-revision` | 41.8 → 41.7 | 41.7 → 41.7 | 3 |
| JJ conflict row `D` | 17.9 → 17.6 | 17.9 → 17.5 | 1 |
| JJ conflict row `C-c c` | 17.5 → 20.3 | 17.5 → 20.2 | 1 |
| JJ `diff-file-conflict` | 2.8 → 4.9 | 1.6 → 4.8 | 0 |
| Stage one of two hunks | 130.7 → 130.6 | 147.1 → 142.1 | 35 |
| Unstage that hunk | 139.1 → 117.9 | 154.0 → 135.4 | 34 |

`git-compare`, `git-conflict`, `jj-compare` and `jj-conflict` are additional
benchmark families. Opens must show the exact immutable pane text and the
original writable target. Closing must restore the original tab and window.
Explicit Git revision/index opens cost an additional 10.6/9.5 ms p95 in
this run; they now pin the issuing repository and file and check their stream
and generated panes through publication. No extra Git child.

For `apply`, the meter sends `y` through device input only after seeing the
question flushed to the terminal. The table excludes the wait for the user,
not the time to ask: question p95 was **1.3 ms** for stage and **1.8 ms** for
unstage. Time from answer to repainted status was **129.8/117.1 ms**. Use
`EDWIN_VC_HUNK_PROMPT=legacy-none` only for the promptless before image.
Independent reads check index membership, mode, blob and unchanged worktree
bytes. These are shared-machine wall times: the step-1 stage binary previously
measured 87.2 ms and measured 130.7 ms in this comparison.

Native Unix file-worker completions used to wait for the next 4 ms poll;
several dependent checked reads could each incur that delay. Replies now
wake the native event loop. With only this change, the 21-sample status p95
went from **52.6 to 22.9 ms**, 13 Git children in both images. The paired
table above measures the whole change, not the isolated wakeup.

### Native terminal: one hunk, key to updated status

| Action | Before checked transaction (`fc61165`) | Merged main (`07138e9`) | Reviewed Scheme hunk command |
|---|---:|---:|---:|
| Stage one of two hunks, p95 ms / Git children | 35.9 / 23 | 206.7 / 37 | 56.2 / 35 |

Same native PTY and `apply` fixture. Three rotations of the three images,
four warmups and 21 measured stages per image per rotation; nearest-rank p95
over 63 stages per image. The clock starts at `s` and ends when the updated
status is flushed. It includes showing the question and processing `y`, but
not the user's time to answer. Both older images staged without a question.
The earlier 87.2 and 130.7 ms figures for the step-1 binary used this same
endpoint on separate shared-machine runs; neither was an eligibility timer.

## Saving a visited local file

### Native terminal after the 0.11.0 merge

Release `942e7f34` and the merged lifecycle build used the same terminal PTY
and filesystem on CPU 10. The two editors alternated saves within each pair:
24 trials, six warmups and 41 measured saves per trial (984 per build and
size). Brackets give the range of trial p95s; the gate compares pooled p95s.

| File | 0.11.0 p95 [range], ms | Merged p95 [range], ms | Change |
|---|---:|---:|---:|
| 1 MB | 42.34 [11.00–93.54] | 39.29 [11.58–101.17] | −7.2% |
| 20 MB | 144.51 [81.63–165.12] | 115.39 [53.52–133.38] | −20.1% |

### Lifecycle review

**All six final comparisons met the 10% limit.** Main `07138e9` and
the reviewed build `415477ee34` ran 24 independent paired trials × 41
measured saves per editor, size and variant (984 observations per cell).
Trial count was fixed before this run. No trimming, early stopping or
changes to the command, filesystem, pairing, CPU or gate. Brackets give
the range of the individual trial p95s; times are wall-clock milliseconds.

| Editor | File | Main p95 [range] | Reviewed p95 [range] | Change |
|---|---:|---:|---:|---:|
| Standalone terminal | 1 MB | 45.70 [11.01–146.84] | 45.98 [11.50–123.99] | +0.6% |
| Standalone terminal | 20 MB | 151.34 [130.88–170.37] | 129.00 [107.68–140.99] | −14.8% |
| Headless direct | 1 MB | 15.84 [5.44–177.72] | 13.96 [4.11–175.66] | −11.9% |
| Headless direct | 20 MB | 101.54 [87.28–116.99] | 80.41 [63.35–118.54] | −20.8% |
| Headless generator | 1 MB | 13.11 [4.18–20.13] | 11.76 [4.70–14.56] | −10.3% |
| Headless generator | 20 MB | 103.93 [88.83–113.37] | 84.39 [67.66–88.77] | −18.8% |

To reproduce, use the paired command below with `--trials 24` and the
reviewed native output `0mks9n8cifscijhw6qgmdf5hrb1jhds2`.

The first review build (`9fe9455540`) missed the limit on generator 1 MB:
10.24 → 12.87 ms (+25.6%). The other five comparisons passed: native 1/20 MB
52.11 → 41.98 / 149.46 → 127.47 ms; headless direct 1/20 MB
12.54 → 12.62 / 88.88 → 66.21 ms; generator 20 MB 93.26 → 71.86 ms.
The synchronous writer now retains the immutable string it submitted instead
of also retaining the rope chunks from before flattening. The asynchronous
writer still pins a rope. The benchmark, checked reads and hashes are unchanged.

The next comparison (`415477ee34`) passed four cells but missed native
1 MB (45.16 → 68.94 ms, +52.7%) and direct 1 MB (7.08 → 9.01 ms,
+27.3%). Native 20 MB was 152.98 → 132.80 ms, direct 20 MB
99.00 → 76.18 ms, and generator 1/20 MB 10.26 → 11.11 /
102.70 → 95.31 ms. In that run the six native 1 MB trial p95s ranged
from 14.60 to 254.03 ms on main and 14.46 to 250.31 ms on the branch.

In a separate CPU-10 trace (21 native 1 MB saves per build), each save
made five fsyncs and no recovery write. Median editor-thread CPU was
10.92 ms on main and 4.16 ms on the branch. A 64.65 ms branch save
spent 10.75 ms in fsync; the editor also waited 25.85 ms to read an
already-signaled worker reply. In a separate 36-save headless-direct
probe, 16.15 ms of the slowest 19.16 ms save was off the editor
thread's CPU. These traces account for individual samples, not the
untraced p95s.

### Initial lifecycle release

**All six save-command p95s passed on the final release `da7a024f68`**,
against fresh measurements of the unmodified `07138e9`. The comparison
uses the same six pairs of editors × 41 measured saves per variant per
cell as the previous paired run. No samples were dropped. Times are
wall-clock milliseconds; brackets give the range of individual trial p95s.

| Editor | File | Before p95 [range] | After p95 [range] | Change |
|---|---:|---:|---:|---:|
| Standalone terminal | 1 MB | 40.47 [12.04–69.82] | 39.88 [12.47–54.73] | −1.4% |
| Standalone terminal | 20 MB | 145.92 [118.40–162.64] | 121.11 [99.85–130.53] | −17.0% |
| Headless direct | 1 MB | 12.47 [4.11–13.40] | 11.78 [4.10–13.83] | −5.5% |
| Headless direct | 20 MB | 90.13 [88.57–93.53] | 66.75 [57.75–78.10] | −25.9% |
| Headless generator | 1 MB | 11.34 [5.32–13.87] | 8.63 [4.41–13.40] | −23.9% |
| Headless generator | 20 MB | 92.61 [86.95–94.26] | 70.26 [68.41–70.51] | −24.1% |

### Previous paired comparison

Before the dispatch and buffer-cleanup fixes, `e9e70ace02` also met the
10% limit against `07138e9` in all six cells. These are the original
results, not combined with or substituted for the final run.

| Editor | File | Before p95 [range] | After p95 [range] | Change |
|---|---:|---:|---:|---:|
| Standalone terminal | 1 MB | 42.10 [13.06–65.43] | 41.19 [14.13–46.82] | −2.2% |
| Standalone terminal | 20 MB | 158.47 [140.95–228.33] | 137.60 [105.06–174.39] | −13.2% |
| Headless direct | 1 MB | 11.00 [4.98–12.57] | 11.28 [4.70–12.52] | +2.5% |
| Headless direct | 20 MB | 100.84 [90.76–113.32] | 75.30 [66.90–85.13] | −25.3% |
| Headless generator | 1 MB | 19.98 [6.13–172.86] | 15.70 [4.58–144.33] | −21.4% |
| Headless generator | 20 MB | 99.99 [88.47–104.08] | 80.58 [69.20–82.29] | −19.4% |

Two live editors, each with its own local file and history, take turns
saving on the same filesystem and CPU. One command finishes and its
disk contents are verified **before** the next starts. The first saver
flips every pair (`AB, BA, …`), and the starting order flips every trial.
Each variant's p95 is calculated over all 246 of its own observations,
not from pairwise ratios. This ordering, sample count and threshold were
fixed before timing the final binary: it exposes the two editors to
more nearly the same disk load, but does not eliminate variability.

`e9e70ace02` stopped serializing and copying the unchanged base
of a retained history record on every save. The standalone host writes
the same durable bytes; fsyncs remain inside the clock. In a separate
native 1 MB run (two pairs of fresh processes, 41 samples per pair),
editor-thread CPU median/p95 went from **7.51/8.75 to 2.38/3.04 ms**;
all Edwin threads combined went from 8.03/10.80 to 5.01/10.53 ms.
These are Linux per-thread scheduler counters bracketing the edit, save,
receipt, and possible redraw, not the command-only wall times above.

### Earlier grouped comparison (same workload)

`07138e9` (old `save-buffer`) versus `d628d7f090` (lifecycle plans). **Five
of six p95 comparisons met the 10% limit. The standalone 1 MB save did
not: 39.08 → 63.25 ms (+61.8%).** Times are wall-clock milliseconds per
`C-x C-s`, not time to return a promise. Brackets show the range of the six
individual trial p95s, not confidence intervals.

| Editor | File | Before p95 [range] | After p95 [range] | Change |
|---|---:|---:|---:|---:|
| Standalone terminal | 1 MB | 39.08 [11.75–57.52] | 63.25 [15.76–69.04] | +61.8% |
| Standalone terminal | 20 MB | 138.90 [77.96–158.05] | 110.23 [49.33–131.67] | −20.6% |
| Headless direct | 1 MB | 8.22 [5.16–8.95] | 7.67 [3.88–10.08] | −6.7% |
| Headless direct | 20 MB | 88.49 [77.96–90.49] | 59.48 [58.74–61.92] | −32.8% |
| Headless generator | 1 MB | 10.82 [4.09–13.68] | 6.78 [3.75–10.71] | −37.3% |
| Headless generator | 20 MB | 93.93 [82.72–98.94] | 69.77 [68.99–70.18] | −25.7% |

Each cell is the nearest-rank p95 of **246 saves**: 41 after six warmups in
each of six fresh editors. Within each trial each before/after pair ran
serially, reversing order on alternate trials. The native executable is the
normal release `edwin -nw` in a 24×80 PTY, with the shipped generator
evaluator, history, recovery and checked disk writer. Headless uses Node
24.21.0, each revision's `test/checked-local-files.mts`, workers off. That
host checks revisions and atomically renames on real disk; it does not
simulate the native writer's fsyncs. Compare within a host, not across them.
Linux 6.18.65, i5-13500. All threads inherited affinity to CPU 10; the core
was **not** exclusively reserved. The files and native state were on the
same ext4 filesystem on mirrored NVMe, not tmpfs.

Exactly 1,000,000 or 20,000,000 bytes of single-link ASCII text, in
100-byte lines ending in LF, mode 0640. Each edit replaces the first byte
with alternating `A`/`B`, outside the clock. Timing starts in the
pre-command hook and ends in the post-command hook, after undo finalization;
it excludes key lookup, the initial dispatch bookkeeping and the final
draw. Before/after-save hooks must each run once. Every save must leave
a clean buffer, a *new* inode, the right mode and link count, and the
expected SHA-256 of **all** installed bytes. These checks warm the page
cache. Headless also checks that exactly one checked write of the target
returned the buffer's installed receipt; an unchecked write is an error.
Auto-revert is off on both revisions. The tiny observation written after
the clock stops is on `/dev/shm`; an earlier probe used the target
filesystem and could disturb its journal. The measured file and the real
history and recovery settings did not move.

### What the native tails measured

- In an earlier asynchronous build, a recovery checkpoint ran in 5 of 21
  traced 20 MB saves, against none before. The median with a checkpoint
  was 128.64 ms, versus 59.29 without. An old timer no longer carries
  over from an already-saved edit to the next dirty generation. Recovery
  stays enabled; the file comparison and durable publication are timed.
- For repeated 20 MB saves, the writer can compare the actual opened
  preimage against its last published bytes when the entire receipt
  matches. It retains at most one image (32 MiB), not all visited files.
  In a separate alternating comparison, median file-worker CPU fell from
  28.67 to 19.29 ms and from 29.15 to 19.37 ms in the reverse order
  (21 observations per run). This is CPU, not time saved from every
  command; it says nothing about first saves or switching files.
- The 1 MB file qualifies for standalone retained history; the 20 MB
  file does not. In 11 traced saves with the history-writer change, all
  five successful fsyncs (parent preflight, staged data, target parent,
  history data, history directory) ran on **one thread**. None was removed
  or deferred past the clock. In a separate four-trial `strace` of the
  final binary and baseline, the slower final trial's 47.80 ms p95
  included 36.48 ms inside fsync; the slower baseline trial's 62.56 ms
  included 46.77 ms there. The faster final trial's 19.04 ms p95 included
  10.04 ms *before* the writer opened its target, including worker
  delivery and encoding. None of the 82 final traced saves wrote recovery.
  These are diagnostic samples, not decompositions of the untraced gate.
- As a separate jitter control, two live editors alternated **individual**
  1 MB saves, never concurrently: median 10.36 → 10.55 ms, p95
  14.46 → 15.47 ms, 61 observations each after six warmups. This changes
  the order of the filesystem's sync callers; it does **not** replace the
  missed comparison above. The probe does not wait for a timer before
  stopping its clock.

### Reproduce

Linux, Python 3.11+ (measured with 3.14.10), and the benchmark driver
from this checkout. Keep the archives, binaries and JSON to rerun without
rebuilding. Both timed standalone artifacts were ordinary `.#edwin`
releases, not Rust tests or builds with checks disabled.

```sh
d=$(mktemp -d)
mkdir "$d/before" "$d/after"
git archive 07138e9 | tar xf - -C "$d/before"
git archive da7a024f68 | tar xf - -C "$d/after"
(cd "$d/before" && nix build .#edwin --max-jobs 1 --cores 4 -o "$d/old")
(cd "$d/after" && nix build .#edwin --max-jobs 1 --cores 4 -o "$d/new")
(cd "$d/before" && nix build --inputs-from . nixpkgs#nodejs_24 \
  --max-jobs 1 --cores 4 -o "$d/node")
taskset -c 10 python3 test/save-bench.py --interleave-saves --native "$d/new/bin/edwin" \
  --node "$d/node/bin/node" --source "$d/after" --data "$d" \
  --baseline "$d/old/bin/edwin" "$d/before" "$d/before.json" \
  --output "$d/after.json" --trials 6
```

Choose an available CPU and keep `--data` on the real filesystem to
measure. The JSON files preserve every timed observation and run settings;
`python3 test/save-bench.py --compare "$d/before.json" "$d/after.json"`
recomputes the gate and exits nonzero if any p95 is more than 10% slower.
To reproduce the earlier grouped table, archive `d628d7f090` for the
after image and omit `--interleave-saves`. Do not mix the two protocols'
JSON. The time-matched runs used the following release outputs (store
hash): `knl4rkrai5q6xw9iibds3qxi7yrwrb1l` for `07138e9`,
`6rixgx2v8z25a5sr3nf3l2c2477lvqi7` for `e9e70ace02`,
`xn749n3rj1i1fcwqlkfn4hxblq2qn972` for `da7a024f68`, and
`gxq2cd70i077rah1d4hkzc1lpq8q4pv8` for Node 24.21.0.

## Editable grep results

Headless Node 24, Linux, real ripgrep and local files. The opening workload
has 2,048 matching lines in 32 files; live excerpts display 80 hits per page.
Times include the visible render, and for `rg` include process startup and
reading its output. Two warm processes on the same CPU alternated AB/BA for
each repetition, with 16 warmups and 81 measured pairs per evaluator.

| Open or page (p95 ms) | Direct, `f3be3b6` → editable | Generator, `f3be3b6` → editable |
|---|---:|---:|
| `rg` through complete results | 68.644 → 69.900 | 62.482 → 65.723 |
| Live excerpts, first page | 3.070 → 1.904 | 2.207 → 1.758 |
| Live excerpts, next page | 2.956 → 3.094 | 2.838 → 2.863 |
| Project picker, first page | 7.943 → 8.250 | 7.118 → 7.187 |
| Project picker, More | 2.251 → 2.097 | 1.899 → 1.829 |

Largest observed p95 increase: 5.19%, generator `rg` through complete
results (median within-pair increase 3.62%). These are measurements, not
a latency guarantee. The opt-in editable project report has no baseline:
in the original measurement (`87570c1a65`), publishing
all 2,048 checked rows took 196.85 / 212.18 ms p95 (direct / generator).

Applying edits leaves **all** changed buffers unsaved. Linux, Node 24.22.3
on one CPU, real `rg` 15.1.0, one changed line in each 2,939-byte file.
Each sample used fresh paths. Times cover `C-c C-c` to the question plus a
fresh `y` to publication, excluding think time. Heap is retained growth
after GC relative to the prepared draft; sampled peak RSS is growth over
that same baseline, measured every 10 ms and at phase ends before GC.

| Files | Previously | Direct ms, median / p95 | Generator ms, median / p95 | Retained heap MiB, direct / gen (median) | Peak RSS growth MiB, direct / gen (p95) |
|---:|---|---:|---:|---:|---:|
| 1 | Unopened | 8.5 / 10.9 | 8.7 / 15.3 | 0.05 / 0.05 | 0.16 / 0.16 |
| 1 | Open | 6.7 / 9.9 | 7.1 / 11.0 | −0.02 / −0.02 | 0 / 0 |
| 100 | Unopened | 118.0 / 136.2 | 119.1 / 160.2 | 1.05 / 1.07 | 9.53 / 16.56 |
| 100 | Open | 49.9 / 58.3 | 49.8 / 57.8 | 0.19 / 0.20 | 0.16 / 0.16 |
| 1,000 | Unopened | 2,104.8 / 2,105.8 | 2,104.6 / 2,159.6 | 10.12 / 10.09 | 10.00 / 6.72 |
| 1,000 | Open | 1,187.3 / 1,190.4 | 1,184.0 / 1,194.1 | −0.46 / −0.41 | 0 / 0 |

Two warmups and nine samples at 1 and 100; one warmup and three samples at
1,000. At these counts p95 is the observed maximum. Peak RSS can miss a spike
within one synchronous turn; the heap delta is net of temporary data released.
The benchmark checks every buffer and disk file and undoes the entire batch
from one visitor. At 1,000 unopened files the question preceded per-file I/O
(p95 **10.6 / 8.0 ms** direct / gen). A separate cold direct sample spent
35 ms in the synchronous linked transaction out of 2.16 s after consent.
Most elapsed time was in staging and checking the visits.

The SSH test transport runs the real Python helper locally, starting a
subprocess for each request; there is no network latency. One direct-mode
sample per size, fresh process, 13–15 UTF-8 bytes per file, all previously
unopened. Every edited buffer was dirty and no write request was sent.

| SSH files | Finish → question | Yes → publication | Retained Node heap Δ | Sampled peak Node RSS Δ |
|---:|---:|---:|---:|---:|
| 100 | 9.540 s | 28.511 s | +2.21 MiB | +1.09 MiB |
| 1,000 | 0.005 s | 382.966 s | +1.18 MiB | +111.85 MiB |

Memory is relative to the draft immediately before finish; it excludes helper
processes and is not a per-file footprint. Large SSH batches take minutes
even without network latency. Above 100 unopened files Edwin asks *before*
per-file verification; declining at that point starts no visits or file reads.

To reproduce, archive `f3be3b6137` into `$BASE`, choose an available `$CPU`,
and run from this checkout:

```sh
for m in direct gen; do
  GREP_BENCH_WARMUP=16 GREP_BENCH_SAMPLES=81 taskset -c "$CPU" node \
    --random-seed=1 --no-concurrent-recompilation test/editable-grep-pair.mts "$m" "$BASE"
  GREP_BENCH_WARMUP=5 GREP_BENCH_SAMPLES=21 taskset -c "$CPU" node \
    --random-seed=1 --no-concurrent-recompilation test/editable-grep-bench.mts "$m" project-report
  for files in 1 100 1000; do
    w=2; n=9; if [ "$files" = 1000 ]; then w=1; n=3; fi
    GREP_BENCH_FILES=$files GREP_BENCH_WARMUP=$w GREP_BENCH_SAMPLES=$n taskset -c "$CPU" node \
      --expose-gc --random-seed=1 --no-concurrent-recompilation test/editable-grep-bench.mts "$m" edits
  done
done
```

## Row 23: REPL submit and history (0.12.2 → Scheme)

Keydown to the first observed Chromium compositor frame displaying the new
REPL rows, in milliseconds (median / p95). `RET` submits `(+ n 17)` and waits
for both the value and the next prompt; `M-p` recalls that form and `M-n`
restores the draft. Same standalone page, headed Chromium 158.0.8127.88 on
1280×1024 Xvfb, CPUs 4–7, 12 warmups and 60 measured samples per cell.

| Evaluator | Key | 0.12.2 (`dcfd034a`) | Scheme commands |
|---|---|---:|---:|
| direct | RET | 48.90 / 63.25 | 51.06 / 64.41 |
| direct | M-p | 46.23 / 62.31 | 46.92 / 61.61 |
| direct | M-n | 44.88 / 64.20 | 43.76 / 63.32 |
| gen | RET | 49.73 / 65.65 | 46.49 / 64.01 |
| gen | M-p | 44.97 / 63.19 | 46.66 / 62.49 |
| gen | M-n | 46.65 / 59.29 | 48.03 / 64.50 |

`test/scheme-repl-screen-bench.mts` serves either stripped checkout, sends
trusted keys and checks the rendered pixels against the expected result.
With a private X display, run `DISPLAY=:99 CHROMIUM=/path/to/chromium node
test/scheme-repl-screen-bench.mts /path/to/stripped-checkout`. This includes
browser scheduling and compositing; it is neither evaluator CPU time nor a
measurement of physical scanout. Largest observed p95 increase: 5.21 ms for
generator `M-n`; the measurements do not establish a speedup.

## Row 23: debugger host boundaries

Standalone Chromium 158, 60 Hz Xvfb, trusted keydown to the first observed
compositor frame showing the saved three-frame error (`F8`) or the new
selected frame (`j`, `k`). A/B/A/B: `ba5d3991` vs. the bound debugger,
12 warmups and 120 samples per key, evaluator and leg; no Nix build activity.
All times are milliseconds. The last column pools 240 samples per version.

| Evaluator | Key | A1 p95 | B1 p95 | A2 p95 | B2 p95 | Pooled median / p95, A → B |
|---|---|---:|---:|---:|---:|---|
| direct | Open | 30.14 | 39.57 | 32.14 | 30.33 | 19.65 / 32.03 → 20.29 / 39.33 |
| direct | Next | 31.20 | 39.82 | 31.34 | 31.93 | 19.44 / 31.34 → 17.89 / 34.08 |
| direct | Previous | 29.86 | 38.44 | 37.97 | 40.37 | 19.58 / 34.15 → 19.80 / 40.37 |
| gen | Open | 31.45 | 37.48 | 30.84 | 29.99 | 19.68 / 31.45 → 20.58 / 31.14 |
| gen | Next | 30.11 | 31.80 | 30.24 | 30.49 | 17.95 / 30.24 → 18.82 / 31.10 |
| gen | Previous | 29.60 | 40.76 | 35.65 | 30.81 | 18.61 / 32.14 → 18.62 / 31.86 |

Generator pooled screen p95 changed by less than 1 ms in each case. Direct
pooled screen p95 increased by 2.74–7.30 ms; its key-to-DOM p95 changed
by at most 0.20 ms. Direct open had the largest screen difference, with
7.00 ms key-to-DOM p95 on both versions.

## Native startup: debugger and inspector

The Linux x86-64 terminal snapshot was 12,416,375 bytes on `4c38d1e7`
and 12,446,507 on `20da585e`. Windows x64 reported 12,609,121 on the
latter: a 162,614-byte difference, larger than the old 128 KiB reserve.
The cap remains 12 MiB; non-Windows builds now reserve 256 KiB for
platform differences. This is a guard against the observed gap, not a
substitute for the Windows test.

Loading `scheme-dev`, `scheme-repl` and `debug.scm` after restore instead
of serializing their startup state reduced the Linux snapshot to
**12,227,433 bytes** (219,074 fewer). These still load before user init:
commands, keymaps and their documentation are not delayed until first use.
Safe mode also gets the shipped commands without evaluating user init.

| Interleaved comparison | Linux terminal build | Median ms | p95 ms |
|---|---|---:|---:|
| Before trim | `4c38d1e7` | 178.28 | 188.19 |
| Before trim | `20da585e` | 177.58 | 189.00 |
| After trim | `4c38d1e7` | 177.24 | 180.00 |
| After trim | Trimmed inspector | 182.14 | 184.39 |

Same launch-to-first-draw PTY harness as above: 64 fresh processes per
build per comparison, interleaved ABBA on four pinned i5-13500 P-cores,
with an empty user configuration and warm OS file cache. The trim costs
4.90 ms at the median and 4.39 ms at p95 relative to its paired main.

## Row 13: civil dates and the date prompt

Synthetic Markdown note, headed Chromium on Linux. An X11 key opens
`notes-insert-date`; a printable key refreshes the minibuffer; `RET` inserts
the date. 64 interleaved samples per cell, main `b99b4e31` → `a09c6fe5`.
DOM is the first matching editor update; paint is the first compositor frame
showing the expected pixels, not monitor scanout. Times are p50/p95 in ms.

| Evaluator | Key | DOM, main → Scheme | Paint, main → Scheme |
|---|---|---:|---:|
| Direct | Open | 3.50/4.50 → 3.20/4.70 | 48.01/62.31 → 49.12/59.38 |
| Direct | Refresh | 3.40/4.90 → 3.30/4.90 | 45.93/64.17 → 49.17/63.26 |
| Direct | Accept | 3.40/5.10 → 3.90/5.80 | 48.88/60.84 → 47.19/60.49 |
| Generator | Open | 3.00/4.10 → 2.80/4.10 | 48.42/64.01 → 49.57/62.51 |
| Generator | Refresh | 3.10/4.30 → 2.80/4.30 | 50.89/65.20 → 46.37/61.54 |
| Generator | Accept | 3.10/5.00 → 2.90/4.70 | 46.09/63.83 → 51.25/64.98 |

No formerly sub-16 ms step crossed 16 ms. Shared host CPU utilization was
31.9% at the median (range 6.0–98.1%); no samples excluded.

## Row 13: file journal, capture templates and local Markdown IDs

`5251bf79` → `b0f17905b3`, 64 keystrokes per cell in alternating blocks.
Headed Chromium 158, Linux/Xvfb, synthetic notes. DOM ends at the expected
editor update; paint ends at the matching compositor frame, not scanout.
Journal visits an existing file on edwind 0.13.2. Template acceptance includes
checked creation and visiting the result on each revision's own edwind;
saved bytes were verified separately. ID commands operate in a local buffer.
The template picker takes a single key; there is no incremental refresh.

| Evaluator | Key | DOM p50/p95, main → Scheme (ms) | Paint p50/p95, main → Scheme (ms) |
|---|---|---:|---:|
| Direct | Open journal | 4.9/10.1 → 5.0/9.4 | 26.1/61.6 → 29.6/60.5 |
| Direct | Open template prompt | 2.9/4.1 → 2.9/4.3 | 22.3/32.2 → 21.0/35.3 |
| Direct | Accept template | 96.0/107.1 → 97.0/111.5 | 110.7/122.1 → 109.1/142.4 |
| Direct | Get ID | 2.8/4.5 → 2.8/4.4 | 29.1/62.0 → 32.4/63.9 |
| Direct | Create ID | 3.0/5.2 → 3.2/5.6 | 25.9/58.4 → 30.2/64.2 |
| Generator | Open journal | 4.5/8.6 → 4.6/10.1 | 33.5/68.5 → 33.3/65.3 |
| Generator | Open template prompt | 2.6/3.8 → 2.8/4.2 | 20.5/34.0 → 22.7/33.7 |
| Generator | Accept template | 92.4/206.6 → 97.3/211.0 | 111.7/230.1 → 111.3/227.0 |
| Generator | Get ID | 2.7/4.7 → 2.7/4.8 | 36.0/61.0 → 35.1/64.1 |
| Generator | Create ID | 3.0/4.9 → 2.7/5.2 | 29.3/58.7 → 29.5/57.9 |

No formerly sub-16 ms step crossed 16 ms. Direct template acceptance had a
20.3 ms higher paint p95 despite a 1.6 ms lower median; the tail varied by block.
