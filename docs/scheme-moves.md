# Scheme and TypeScript command inventory

Shipped after 0.8.0. Row numbers are kept for references in
the migration plans. This is a policy inventory, not a count of the host code
used by each command. See [measurements](scheme-speed.md) for individual moves.
The frame interface follows the field and screen-row interfaces.

| Row / family | In Scheme | In TypeScript, and why |
|---|---|---|
| 1 — Case and transpose | Emacs word/region case, character/word/line transpose; Evil `~`, `g~`, `gu`, `gU`, `g?`. | Unicode and display geometry, tracked positions and checked edits are shared mechanisms, not command policy. |
| 2 — Fill | `fill-paragraph`, `fill-region`, Evil `gq`/`gw`, auto-fill, prefix and column choices. | Typed-key dispatch and checked edit publication; one typed space and its wrap must commit together, including on shared sources. |
| 3 — Join | `:join` and Normal/Visual line-join policy. | Buffer and range access and the Ex dispatcher. |
| 4 — Windows | Window cycling, previous/new window, directional selection and rotation. | Window tree, splits, frame geometry and changing the selected window. |
| 5 — Ex line edits | `:sort`, `:move`, `:copy`; no standalone align command is shipped. | Column-aware sort comparison and checked splices; these keep large sorts and rewrites bounded. |
| 6 — Calculator | `quick-calc`, `calc`, `calc-eval`: grammar, errors and history. | General number operations and formatting; input is not evaluated as Scheme. |
| 7 — Help and lists | Key and procedure help, where-is, apropos, buffer and message lists, `:help`. | Structured active bindings and lazy native docs, whose data belongs to the running editor; buffer/frame facts. |
| 8 — Appearance | Theme commands, centered and visual-line modes, ligature toggle and zoom policy. | Font metrics, viewport size and painting for each frame/backend. |
| 9 — Kill ring, registers and marks | Emacs kill/copy/yank/yank-pop, mark ring and exchange; Evil put, mark/register reports and per-window jump history. No separate point-to-register family. | Automatic registers, tracked markers, clipboard permissions and kill coalescing; jump targets must still refer to the same live source and occurrence. |
| 10 — Lisp | Expression, list and defun motions/selection, `transpose-sexps`, Lispy edits. | Bounded syntax scans and cached lexer/parser state, without moving point. |
| 11 — Snippets | Explicit expansion and the expansion body shared by TAB. | Trigger detection and arbitration between TAB users; language-server snippets need checked projected edits. |
| 12 — Layouts and tabs | Tab new/close/undo, select/move/rename, winner undo/redo, named and session layouts, and temporary Brain/agent window configurations. Scheme chooses which panes, tab and point to restore. Text paging, viewport commands and recentering. | Live window identities, rendering, bounds and atomic publication; winner and closed-tab stacks commit with the tree. Storage, format validation and resolving already-live buffer identities remain host facilities. An explicit `:tabnew FILE` can visit a file; layout restore cannot. No window-configuration register commands are shipped. |
| 13 — Notes and dates | Note syntax and prompt helpers; daily Brain journal commands, date selection, previous/next entry policy and journal keymap. No separate Org major mode. | Frame-local clock and zone, authenticated journal requests, held Markdown buffers and revision-checked saves. File journal, links, agenda, tasks and date picker (`notes.ts`, `brain.ts`, `brain-status.ts`); [design](design/notes-in-scheme.md). |
| 14 — Dired | Directory view, commands and choice of file operations. | Path reader, resolved backends, listing and actual file operations (`file-tree.ts`); paginated listings would need cancellation and a backend-scoped handle. |
| 15 — Search and Ex ranges | Incremental and Vim search, `occur`, `highlight-all`, replacements, Ex addresses, `:global`/`:vglobal` and print. | Regexp compilation/scanning, bounded revision-pinned matches, highlights, Ex dispatch and checked replay. Replaying a command must not escape its source or run unauthorized effects; [design](design/search-in-scheme.md). |
| 16 — Buffers and file lifecycle | Buffer pickers/cycling, lists, read-only toggle and save-time trailing-blank policy. | Save/revert, rename/kill lifecycle, autorevert, recovery and browser/shared file handling. Need revision-checked lifecycle operations that preserve undo and surface conflicts. |
| 17 — Processes and diagnostics | `next-error`/`previous-error`/`first-error` and their Evil counterparts. | Project grep, editable grep, compilation, shell and formatters (`stack.ts`, `compile.ts`, `proc.ts`, `format.ts`). Need cancellable job output with revisioned locations; writes across files additionally need checked transactions. |
| 18 — Language servers | `consult-imenu` consumes document-symbol facts. | Eglot lifecycle, LSP navigation, diagnostics, workspace symbols, completion/actions and rename (`lsp.ts`, `lsp-rpc.ts`). Need typed requests and checked document edits across versions and projections. |
| 19 — Version control | Key bindings and entry points from the Scheme UI. | Git/Jujutsu status, diff, blame, logs, staging and comparisons (`vc*.ts`, `side-diff*.ts`). Need versioned worktree views and checked patches; process authority stays in the host. |
| 20 — History and jobs | Commands use shared undo and job facilities. | Undo history/journal views, job list/activity, storage and execution (`history-view.ts`, `jobs.ts`, `job-activity.ts`). Views need revisioned snapshots and subscriptions tied to a frame. |
| 21 — AI and agents | Model configuration, prompt/tool helpers and Scheme-side UI bindings. | AI chats, sessions/transcripts, prompt drafts and delivery (`ai.ts`, `agent-*.ts`). Need an owner-scoped cancellable event stream with authorization and draft state. |
| 22 — Markdown and Babel | Outline, list/task/link edits and table alignment; Babel commands and tangle-preview entry points. | Bounded syntax/table facts, link resolution, fence and excerpt mapping, execution and export (`markdown.ts`, `babel-core.ts`, `excerpt-list.ts`). Keep file/process permissions, live source identities and edit checks in the host. |
| 23 — Scheme tools | Scheme-side debugging commands and key/UI helpers. | REPL, debugger and evaluator control (`scheme-repl.ts`, `scheme-dev.ts`). Need stable handles for paused frames, source locations and resume/restart. |
| 24 — Start and device views | Scheme appearance and key help used by those views. | Start screen, browser device/recovery, images and widgets. Need view snapshots with permission-scoped actions; browser gestures, loading and rasterization stay host-side. |
| Pickers | Buffer/file/recent/project/command pickers; command palette, bookmarks, line and imenu. | Matching/ranking, minibuffer UI, preview rendering and file/process access. Candidate and choice policy is already in Scheme. |
| Motion and selection | Character and field/line edges, vertical and wrapped-row motion, Evil words/paragraphs/text objects and finds, Snipe, Avy, `H`/`M`/`L` and Visual `o`/`O`. No standalone sentence commands. | Graphemes, field/fold/row queries, viewport and caret-goal state, and the input/overlay ownership of pending keys and labels. |
| Evil editing and comments | Core operators, Visual-block plans, puts, indentation and `M-;`/`gc`; no standalone rectangle, `comment-dwim` or `comment-region` command. | Modal state transitions, Visual restore, Insert lifecycle, macro and `:normal` replay. Further replay policy needs pinned key input; interactive block insertion does not run in excerpt lists. |
| Multiple cursors | Match, skip and region-line commands. | Atomic cursor sets, mouse placement, replay, per-caret state and undo (`multiple-cursors.ts`). A refused visit must not publish the other carets’ edits or goals. |
| Live excerpts | Search/list collection, literal-result paging and tangle-preview commands. | Occurrence mapping, shared edit authorization, source undo/save and projection rendering. Edits cannot reach beyond the live occurrence. |
| Core host | Scheme selects commands and plans edits. | Evaluator, rendering, completion ranking, rope/buffer facade, undo/OT, RPC, file codecs, storage and I/O. Keep these shared mechanisms and authority checks in the host. |

Temporary window configurations retain a tab identity and detachable view
handles, not a frame or its DOM. Scheme chooses which panes to keep in the
available room. Winner and tab undo instead require the entire tree to fit.
