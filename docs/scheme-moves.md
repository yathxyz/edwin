# What remains in the TypeScript editor

Inventory of shipped command policy, updated on `scheme-fields-and-screen-lines`.
Checked rows are complete. Lines are approximate source spans for command policy and its immediate helpers,
not estimated savings; mixed rows include host code that stays. Rows can overlap.
“None” means the current Scheme interface can implement the command policy.

| Order | Feature and remaining TypeScript | Rough TS lines | Host interface still missing | Main migration risks |
|---|---|---:|---|---|
| 1 ✓ | Region and word case, Evil `~ g~ gu gU`, and character, word and line transposes are Scheme | 0 TS changed | None; character classification and checked splices are already available | UTF-16 boundaries, length changes, CRLF and point placement. Transpose keeps separators outside the edit ranges. |
| 2 ✓ | `fill-paragraph`, `fill-region`, `gq`, `gw` and auto-fill are Scheme | −25 / +8 TS | `self-insert-handlers` lets a synchronous handler take over one typed insertion; key dispatch stays native | Preserve inferred prefixes, line endings and blank separators; one checked edit per command |
| 3 ✓ | `:join` and the shared Normal/Visual line-join routine are in Scheme | 22 | None: line bounds, character access, `replace-region` and the existing Ex interactive spec | Preserve spacing, count, point and dot-repeat policy; narrow bounds; large counts |
| 4 ✓ | Window cycling, previous window and new window now in Scheme | 3 | None; splitting, selecting and displaying a window stay in the host | Follow live window ordering; selecting a window changes which point is current |
| 5 ✓ | Ex sort, move, and copy now in Scheme; no align command to move | 41 | Added `evil-ex-address-line`; sort comparisons reuse host `order-by-columns` | Stable sort/unique/reverse; edits stay within the accessible range |
| 6 ✓ | Quick calculator (`calc-eval`, `quick-calc`, `calc`) is in Scheme | 55 | General double-precision divide, exponentiation and logarithms; significant-digit formatting | Preserve the grammar, IEEE arithmetic, error messages and dedicated history; no `eval` |
| 7 ✓ | Help and buffer/message lists (`scm/help.scm`) | — | Effective key bindings, lazy procedure metadata and small frame/buffer facts | Verified in both evaluators, including two views of a narrowed, read-only fence excerpt |
| 8 ✓ | Themes, centered/visual-line modes, ligatures and frame zoom are in Scheme | 85 | `display-preference` and `frame-text-size`; renderer and native sizing stay in the host | Frame-local versus global settings; CSS/terminal parity |
| 9 ✓ | Emacs kill, copy, yank, yank-pop and the buffer-local mark ring; Evil puts, register/mark reports and per-window jump history are Scheme. There is no separate point-to-register family. | Jump/mark move: −34 / +33 TS | Tracked jump origins follow their source buffer and displayed occurrence. Named marker storage, automatic registers, clipboard grants and kill coalescing stay native. | Narrowed jump targets, marker affinity, repeated excerpts and clipboard ownership |
| 10 ✓ | Lisp expression/list/defun motions and `transpose-sexps` are in Scheme | 85 | `scan-syntax` reads cached syntax without moving point or crossing the accessible bounds | Scan failures after partial motion, nested syntax/quotes, narrow bounds and repeated scans |
| 11 ✓ | Explicit snippet expansion and the expansion body shared by TAB are in Scheme | 60 | `snippet-definition` returns the registered template or a bounded trigger; TAB detects the trigger in the host | Track the original buffer/window through prompts; commit once, and never resolve a fence excerpt by name |
| 12 Partial | Directional selection, rotation, tab selection/move/rename/close, scrolling policy and recentering moved. Winner history, tab creation/restoration and saved layouts remain (`editor-prims.ts`, `window-tabs.ts`, `window-layouts.ts`) | 470 | Versioned frame-layout snapshot and atomic restore | Preserve points and MRU per window, nested previews and all tabs; defer file-opening authority |
| 13 Design only | Notes dailies, journal, links, agenda, tasks and date picker (`notes.ts`, `brain.ts`, `brain-status.ts`); not a separate Org major mode | 1,650 | Typed cancellable Brain sessions with displayed revisions and date/wall-clock values; see [design](design/notes-in-scheme.md) | Stale rows, attach/detach, standalone/attached/Workbench ownership, projection and save lifetimes |
| 14 Host | Dired command/view policy is Scheme. Backend path resolution, path reader, listing and routing stay (`file-tree.ts`) | 480 | Cancellable paginated directory listing scoped to a resolved backend handle | SSH, permissions, C-g and stale paths |
| 15 ✓ | Search, replacements, Ex addresses, `:global`/`:vglobal` and `:print` are Scheme. Regexp compilation/scanning and painting stay native. | Ex/global: −212 / +337 TS | Revision-pinned edit plans and bounded line-isolated search batches | Nested replay refuses commands that cannot run against a local draft; see [search design](design/search-in-scheme.md) |
| 16 Partial | Buffer switching, cycling, lists, read-only toggle and save-time trailing-blank policy are Scheme. Save/revert, buffer-name and kill lifecycle, autorevert and recovery stay (`editor-prims.ts`, `stack.ts`, `browser-recovery.ts`, `sync.ts`) | 800+ | Revision-checked buffer/file lifecycle transaction with explicit conflicts | Data loss, backend choice, browser gesture grants, killed buffers and undo journals |
| 17 Host | Project grep, compilation, shell, formatter and editable grep (`stack.ts`, `compile.ts`, `format.ts`, `proc.ts`) | 1,400 | Bounded cancellable process/job stream with revisioned source locations | Process trees, stale diagnostics, remote cwd; multi-file writes additionally require a checked transaction |
| 18 Host | LSP navigation, workspace symbols, diagnostics, actions, rename and Eglot lifecycle (`lsp.ts`, `lsp-rpc.ts`) | 2,500 | Versioned LSP document/request and WorkspaceEdit interface | Unordered replies, UTF-16 offsets, multi-file edits and cancellation; read-only document-symbol facts already exist |
| 19 Host | Git/JJ status, diff, blame, log and staging (`vc*.ts`, `side-diff*.ts`) | 5,400 | Versioned worktree snapshot with validated patch operations | Partial staging, commit/worktree identity, previews, destructive actions and process authority |
| 20 Host | Undo/history/journal UI and jobs list (`history-view.ts`, `jobs.ts`, `job-activity.ts`) | 1,300 | Revisioned history/job snapshots and event subscription tied to the owning frame | Stale generations, collaborative undo and large journals; execution and storage stay host-side |
| 21 Host | AI chats, agent sessions/transcripts and prompt drafts (`ai.ts`, `agent-*.ts`) | 2,200 | Cancellable, owner-scoped session event stream with permission state | Stale sessions, duplicate sends, draft durability and network authorization |
| 22 Partial | Markdown list/task/link edits and table alignment, plus all ten Lispy commands, are Scheme. Link opening and fence internals stay (`markdown.ts`) | 150+ | `markdown-table-rows` supplies bounded tokens and display widths; moving more requires permission-scoped link resolution | First key on 200 distinct rows: 11.120 / 11.844 ms. Link opening has file/URL/Brain authority; fences and Babel are out of scope |
| 23 Host | Scheme REPL and debugger (`scheme-repl.ts`, `scheme-dev.ts`) | 975 | Stable paused-evaluation handles for source, frames, resume and restart | Recursive input, scheduler ownership and stack-location lifetimes |
| 24 Host | Start screen, browser device/recovery, images and widgets (`start-screen.ts`, `browser-*`, `inline-images.ts`, `widgets.ts`) | 800+ | Renderable view snapshot with permission-scoped action handles | Gesture authorization, asynchronous load, responsive layout and frame lifetime; DOM and rasterization stay host-side |
| Moved | Multiple-cursor matching, skipping and line placement are Scheme. The window snapshot and atomic set/add/remove, mouse, replay and undo live in `multiple-cursors.ts` | — | `cursor-set` supplies stable identities and commits one normalized set | Preserve one redisplay, edit guards, and independent points in different windows |
| Partial | Evil words, text objects, Visual-block edits and `o`/`O`, buffer cycling, Ex print, options and search policy are Scheme. There are no standalone rectangle commands. | This round's corners: −6 / +3 TS | `evil-visual-kind` reads the selection shape; existing display-column facts project its two corners. Visual restore and mode transitions stay with modal state; macro and `:normal` policy would need public pinned key replay. | Selection validity, dot-repeat, operator-pending input and window-local cursor positions |
| Moved | Emacs character and line-edge motions, Evil line-local `f/F/t/T` and repeats, and Avy character, pair, line and symbol/word jumps are Scheme. Evil paragraph motions were already Scheme; there are no standalone sentence commands. | Basic motions: −22 TS. Avy: −68 / +82 TS | Basic motions reuse grapheme, line and literal scans. Avy uses `window-visible-line-ranges` and `read-position-label`: the host owns visible geometry, label input and overlays. | Accessible bounds, folded lines, Unicode positions, and keeping a waiting motion bound to its original target |
| Moved | `comment-line` (`M-;`) and Evil `gc` now use one checked Scheme plan. No `comment-dwim` or `comment-region` command is shipped. | 0 TS changed | Existing delimiter facts and pinned batch writer; the syntax lexer stays native. | No partial toggle on read-only text or a seam; retain CRLF and point |
| Moved | Screen-wide Snipe (`s`/`S`, optional `f`/`F`/`t`/`T`, `;`/`,`) and Evil `H`/`M`/`L` are Scheme. | −36 / +39 TS | No new primitives. `window-visible-line-ranges` supplies clipped intervals in the active display or language projection. | Overlapping literal matches, folds, projection seams, counted motions and pending input. |
| Moved | Field-aware `C-a`/`C-e`, `C-n`/`C-p`, Evil `j`/`k`/`gj`/`gk`, and Emacs and Evil scroll commands are Scheme. | −154 / +508 TS for this round | Field and row queries, viewport and caret-goal state, and linked diff and clipboard access remain native. | Bounded wrap indexing, whole-grapheme display columns, independent windows, and refusal before changing point or start |
| Host | Ranking, display, buffer facade, undo/OT, RPC, file codecs, process I/O and evaluator (`complete.ts`, `fuzzy.ts`, `display.ts`, `editor-core.ts`, `undo-tree.ts`, `ot.ts`, `sync.ts`, `scheme.ts`, etc.) | 15,000+ | Not proposed: define small facts and checked commits at the boundary, not a second editor engine | Preserve authority and atomicity; no full-rope copying, repaint or round-trip per character |
| Moved | Explicit region indentation and rigid shifts, including Evil `>` `<` `=`, plan and publish in Scheme. | −26 / +73 TS | `syntax-indentation` supplies Lisp or tree-derived margins without editing; `check-edit-line-range!` checks natural rows in a list occurrence. TAB and native Lisp and tree rules stay. | One undo group, narrow boundaries, checked fence/excerpt writes |

`apply-buffer-edits!` now owns local replacement, block and yank plans.
`call-with-buffer-edit-plan!` stages nested Ex editing against one revision.
Neither interface grants file or process authority or edits several buffers;
composing edits for rows 17–19 still needs document revisions and checked
multi-buffer transactions.

Editable excerpt lists accept one-occurrence block edits, puts, kills and yanks
through the checked source writer. Interactive block insert/append/change and
modifying Ex global commands ask to visit the source; global printing can span
the list.

TAB arbitration and modal replay still depend on native input or syntax
state. Defer notes until its owner resolves the design.

Fields and screen rows were the first interface round. The remaining rounds
wait for owner review: layout and buffer lifecycle, process and history views,
LSP, version control, notes, and agent views.
That does not count the renderer, authority checks, storage, or other host
mechanisms as migration work.
