# What remains in the TypeScript editor

Inventory at `e885bf83fe` (same tree as main `aae6a3a`), updated as rows move.
Checked rows are complete. Lines are approximate original source spans for command policy and its immediate helpers,
not estimated savings; mixed rows include host code that stays. Rows can overlap.
“None” means the current Scheme interface can implement the command policy.

| Order | Feature and remaining TypeScript | Rough TS lines | Host interface still missing | Main migration risks |
|---|---|---:|---|---|
| 1 ✓ | Region case conversion is in Scheme; word commands and Evil operators already call it from Scheme | 8 | None: Unicode string primitives and `replace-region` | Unicode length changes; preserve point, narrow bounds, undo, and unaffected anchors in other windows |
| 2 ✓ | Explicit paragraph wrapping (`fill-paragraph`) is in Scheme; auto-fill stays in the host | 20 | None: existing bounded text reads and string operations | Long paragraphs, indentation and comment prefixes; never edit hidden text; preserve one undo step |
| 3 ✓ | `:join` and the shared Normal/Visual line-join routine are in Scheme | 22 | None: line bounds, character access, `replace-region` and the existing Ex interactive spec | Preserve spacing, count, point and dot-repeat policy; narrow bounds; large counts |
| 4 ✓ | Window cycling, previous window and new window now in Scheme | 3 | None; splitting, selecting and displaying a window stay in the host | Follow live window ordering; selecting a window changes which point is current |
| 5 ✓ | Ex sort, move, and copy now in Scheme; no align command to move | 41 | Added `evil-ex-address-line`; sort comparisons reuse host `order-by-columns` | Stable sort/unique/reverse; edits stay within the accessible range |
| 6 ✓ | Quick calculator (`calc-eval`, `quick-calc`, `calc`) is in Scheme | 55 | General double-precision divide, exponentiation and logarithms; significant-digit formatting | Preserve the grammar, IEEE arithmetic, error messages and dedicated history; no `eval` |
| 7 deferred | Help and buffer/message lists (`editor-prims.ts`) | 180 | Effective bindings, lazy procedure metadata, and report-buffer state; see below | Preserve key shadowing, ordering, help buffers and focus; avoid per-command metadata RPCs |
| 8 ✓ | Themes, centered/visual-line modes, ligatures and frame zoom are in Scheme | 85 | `display-preference` and `frame-text-size`; renderer and native sizing stay in the host | Frame-local versus global settings; CSS/terminal parity |
| 9 ✓ | Evil register puts, yank range extraction, and register/mark reports are in Scheme; mark set/go already were | 265 | `evil-read-register` and `evil-store-yank!`; existing marker access and `buffer-set-table!` cover reports | Clipboard grants and automatic registers, kill coalescing, cursor replay and position tracking stay in the host |
| 10 ✓ | Lisp expression/list/defun motions and `transpose-sexps` are in Scheme | 85 | `scan-syntax` reads cached syntax without moving point or crossing the accessible bounds | Scan failures after partial motion, nested syntax/quotes, narrow bounds and repeated scans |
| 11 ✓ | Explicit snippet expansion and the expansion body shared by TAB are in Scheme | 60 | `snippet-definition` returns the registered template or a bounded trigger; TAB detects the trigger in the host | Track the original buffer/window through prompts; commit once, and never resolve a fence excerpt by name |
| 12 | Directional windows, rotation, winner history, tabs and saved layouts (`editor-prims.ts`, `window-tabs.ts`, `window-layouts.ts`) | 550 | Window geometry and point setters for wrappers; transactional tab/layout snapshot and restore APIs | Shared buffers, independent window points, detached previews, native/browser layouts and async restores |
| 13 | Notes (`notes.ts`, `brain.ts`, `brain-status.ts`): date picker, dailies, journal, links, agenda and task commands; not a separate Org major mode | 1,650 | Typed date/wall-clock and structured cancellable Brain record/query interfaces; raw server eval cannot enforce displayed revisions | Attach/detach, stale rows, remote/local paths, save and projection lifetimes |
| 14 | File tree (`file-tree.ts`): backend resolution, pagination, path reader; Dired commands and view policy already in `scm/dired*.scm` | 480 | None for Dired policy; split generic path readers from cancellable listing/routing before moving more | Backend choice, SSH, permissions, C-g, stale listings and save races |
| 15 | Incremental search (`editor-core.ts`/`editor-prims.ts`), Vim search/substitute/global (`evil-ex.ts`) | 520 | Cancellable indexed-match stream, scoped highlight/preview and recursive-input state; keep compiled matcher and replacement workers | Every typed key, Unicode/empty matches, folds, one undo and restoration on quit. `replace-string` is already Scheme; interactive query-replace is not implemented |
| 16 | File save/revert, buffer lifecycle and autorevert (`editor-prims.ts`, `stack.ts`, `browser-recovery.ts`, `sync.ts`) | 850 | Typed save/visit transactions with revision, authorization, key gesture and conflict state | Data loss, local vs served, changes in flight, undo journals, killed buffers; move prompts only once transactions are explicit |
| 17 | Project grep, compilation, shell, formatter and editable grep (`stack.ts`, `compile.ts`, `format.ts`, `proc.ts`) | 1,400 | Structured process/job results, bounded search streams, preview and checked multi-file write transactions | Cancelling process trees, stale hits, diagnostics, remote cwd, atomic writes and lock ownership |
| 18 | LSP navigation, workspace symbols, diagnostics, actions, rename and Eglot lifecycle (`lsp.ts`, `lsp-rpc.ts`) | 2,500 | Snapshot-based requests and versioned workspace edits; existing document-symbol primitive is read-only | Unordered replies, document versions, UTF-16 offsets, multi-file edits and cancellation |
| 19 | Git/JJ status, diff, blame, log and staging (`vc*.ts`, `side-diff*.ts`) | 5,400 | Typed snapshots/streams and checked patch/state-change operations | Partial staging, commit/worktree identity, large diffs, previews and destructive actions |
| 20 | Undo/history/journal UI and jobs list (`history-view.ts`, `jobs.ts`, `job-activity.ts`) | 1,300 | Snapshot/job event streams with owning frame; transaction API for history restoration | Stale generations, collaborative undo and large journals; execution and storage stay host-side |
| 21 | AI chats, agent sessions/transcripts/prompt drafts (`ai.ts`, `agent-*.ts`) | 2,200 | Typed stream/draft/session state with permission, epoch, authorization and cancellation | Stale sessions, duplicate sends, draft durability and permission boundaries |
| 22 | Remaining Markdown commands and structural Lisp edits (`markdown.ts`, `extras.ts`) | 550+ | Bounded syntax spans, indentation and text-object queries; split parser/fold data from edits | Incremental invalidation, nested syntax, folds and key latency; Markdown fences and Babel are out of scope |
| 23 | Scheme REPL and debugger (`scheme-repl.ts`, `scheme-dev.ts`) | 975 | Stable source/frame/restart and scheduler interfaces if moving more UI policy | Recursive input, paused evaluations, stack location lifetimes|
| 24 | Start screen, browser device/recovery, images and widgets (`start-screen.ts`, `browser-*`, `inline-images.ts`, `widgets.ts`) | 800+ | Snapshot/view and consent surfaces where missing; keep device handles, rasterization, DOM and browser lifecycle in host | Browser gesture authorization, responsive layout, async loading and frame destruction |
| Host | Rectangles/Visual Block, multiple cursors, and Evil operator/macro execution (`evil-core.ts`, `multiple-cursors.ts`) | 1,400 | Not proposed: keep block ranges, padding, edit planning and dispatch together. There is no separate Emacs rectangle command family in `src/` | Per-keystroke edit replay, screen columns, tab width, register state, partial edits and grouped undo |
| Host | Motion, comment and fill engines (`editor-prims.ts`, `evil-core.ts`, `extras.ts`, `text.ts`, `syntax.ts`) | 1,000+ | Not proposed for engines. Comment commands and most Evil motion/operator policy already live in Scheme; raw scans and auto-fill remain | Character/line movement is on the keystroke path; layout and syntax caches depend on the rope and window state |
| Host | CAPF/Corfu, minibuffer ranking, display, buffer facade, undo/OT, RPC, file codecs, process I/O and evaluator (`complete.ts`, `fuzzy.ts`, `display.ts`, `editor-core.ts`, `undo-tree.ts`, `ot.ts`, `sync.ts`, `scheme.ts`, etc.) | 15,000+ | Not proposed: leave small composable facts, transactions and callbacks at the boundary | Keep authority and atomicity in one place; don't copy whole ropes, repaint or round-trip per character. Babel transport/sandbox and Markdown fence internals stay put during this work |

### Why row 7 is deferred

One small interface could handle the binding side: `(active-bindings [buffer])`
returns a vector of `#(KEY DEFINITION OWNER)` rows. KEY is the canonical full
key sequence; DEFINITION is the effective symbol or procedure; OWNER names
the active map that supplied it. Derive shadowing and owner from the existing
active-map traversal, preserve map precedence, and leave presentation to Scheme.
`where-is-internal` only looks up keys for one known command and cannot supply
this snapshot.

That does not cover `describe-function` and `describe-key`: both load native
primitive docs on demand in an attached frame. They also need a procedure
description with full arguments, runtime, alias, advice and property data;
the existing docstring and arity getters do not supply that description.
Report buffers also need a way to replace display text and reset history,
and `list-buffers` needs the human-readable mode name. These are separate
interfaces. Row 7 stays in TypeScript; none of those interfaces was added.

Resume with row 12. Keep feature policy in Scheme, not behind a new
command-shaped primitive. Measure both evaluators and test the accessible
range, read-only behavior, undo, two views of one buffer and fence excerpts.
