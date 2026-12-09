# Edwin Scheme on editor commands

**Trial result: proceed with the outline port.** On this machine none of the four operations took ten times its TypeScript time, in either evaluator. The closest was the shipped line-by-line paragraph motion in a generator editor (7.60×). How often Scheme enters the editor matters more here than the name of the language: doing the same motion with literal string searches took 32.60 instead of 194.84 µs per counted motion. No speed threshold is part of this benchmark.

## Reproduce

From the repository root with Node 24, run `node test/scheme-editor-bench.mts`. `--small` uses 100 lines and one layout to check the workload, not to predict large-file performance. Baseline editor: `57ac537`. Node v24.22.3, Linux x64, Core i5-13500. No workers, rendering, network, CPU pinning or forced GC. These are command times in a headless editor, not key-to-draw latencies or a standalone Scheme VM benchmark.

Each language/mode/layout boots a separate editor. TS uses `L.CMD`; Scheme uses compiled `define-command` bodies and only already-shipped primitives. In both cases each invocation goes through `feedKey('<cmd:name>')` and `whenIdle`, including interactive arguments, command hooks and undo finalization; it does not parse a Scheme expression on each invocation. Each batch starts with the same fresh, writable, unnarrowed Markdown buffer in Emacs state. Ten-line sections contain ATX headings at depths 1–6, prose, links, indented text, lists and blank lines; 10,000 lines, no final newline. This is a private buffer initialized from a string, not a fragmented collaborative rope.

Fixture construction, command registration, buffer setup, result checking and disposal are outside the clock. Each sample is elapsed time divided by actual dispatches. Median of seven samples after three warmups per layout; three independent V8 seeds, matched across languages, alternating process order, concurrent recompilation off. Times are medians of layout medians. Ratios are medians of the **paired layout ratios**, not divisions of the displayed columns. Ranges below are across layouts, not confidence intervals.

## Work and correctness

- **Motion:** move 16 paragraphs per command (or to EOF), across the entire document. The actual `}` motion is already Scheme, not TypeScript. The line-walk comparison calls the shipped `evil-forward-paragraph` and translates its empty/nonempty line walks to the same TS rope operations. A second pair compares literal `\n\n` search in both languages on the same starts and stops. A preallocated vector records **every** destination; the line-based oracle checks them, EOF and unchanged text.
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
