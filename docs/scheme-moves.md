# Scheme and TypeScript command inventory

Shipped after 0.8.0. Row numbers are kept for references in
the migration plans. This is a policy inventory, not a count of the host code
used by each command. See [measurements](scheme-speed.md) for individual moves.
The language-document and paged view stream interfaces follow the field,
screen-row and checked frame layout interfaces.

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
| 13 — Notes and dates | Civil dates and prompts; Markdown journal paths and Brain dailies; note capture templates, front matter and cursor placement; ID creation and live-buffer-before-index lookup; Brain node picking, links, backlinks and backlink following; `brain-new-note`, closing a saved held note and what a held-note save shows (saved, confirmed, conflict, unknown outcome); the agenda and open-task layout (sections, day headings, grouping by state, each task's line and its faces) and the agenda keys `t x s d p e :`, `r`, `o`, `q` and `SPC m a`, with their prompts and messages; `brain-task-add` and the task draft (`*Task*`, from `SPC o`, `a` and `RET`): its layout, reading its front matter, its field keys, what changed, and what a save shows; the Brain dashboard (`brain-status`): its commands and keys, `a` through the task draft and `n` through `brain-new-note`, what a save of a task's text shows, the `?` menu, its prompts and the fields each key asks for, section headings and item lines. | Frame clock, Unicode normalization and UUID entropy, Markdown structural scans, per-backend index, checked edits and create-if-absent; Brain sessions, queries and routing, projection visits. The held-note save itself: the route, the draft's opened revision, marking only the sent text clean, and the record of a write whose answer was lost, which is never sent again. The task draft's save: the tab that owns it, the windows it returns to, the revision a change goes against, the fields it may send, the record of a save whose answer was lost, and the fresh yes before a new task is added again. The agenda's reads, paging and polling, the rows it shows with the revision each showed, each window's place, keeping a task's line until what it shows changes or `brain-agenda-task-line` is defined again, and every task change: a change names a displayed row and goes against that row's revision, a lost answer stops the agenda until it is read again, and a refused change stays refused whatever Scheme does. The dashboard's reads, kept rows, overlays, region, undo plans and writes: Scheme names fields for tasks the host picked at point or in the region, the host bounds them as the agenda's, a section that could not be read keeps its rows but takes no change, and a killed dashboard stops its reads. The dashboard's `b`, `a` and `n` save through the held-note save, the task text's own `saveHeld` kind and the task draft, whose words are Scheme's (`brain-task-text-save-outcome` for a task's text). Authenticated journal requests and held-note drafts on reopening remain native; [delivery plan](design/notes-in-scheme.md#delivery). |
| 14 — Dired | Path candidate presentation, directory pages, filtering, marking and choice of file operations. | The listing backend checks the parent, entry and (for a visit) referent. POSIX rename and delete still have a race between the final identity check and the name-based system call; a pinned directory is not a conditional rename or unlink. |
| 15 — Search and Ex ranges | Incremental and Vim search, `occur`, `highlight-all`, replacements, Ex addresses, `:global`/`:vglobal` and print. | Regexp compilation/scanning, bounded revision-pinned matches, highlights, Ex dispatch and checked replay. Replaying a command must not escape its source or run unauthorized effects; [design](design/search-in-scheme.md). |
| 16 — Buffers and file lifecycle | Buffer pickers/cycling, lists, read-only toggle, trailing-blank policy and the save, revert, rename and close commands. Scheme requests one operation and decides whether to ask its issued question. | Receipt validation, authenticating the answer, file I/O, backend grants, recovery, undo storage and auto-revert. A visit uses a resolved backend entry, not a buffer display name. |
| 17 — Processes and diagnostics | Project regexp search, editable grep commands and their prompts; `compile`, `recompile`, `kill-compilation`, compilation pages and diagnostic navigation. Scheme decides when to replace a run and keeps the error list and cursor in its frame. | Checked working directories, environment and process grants, process-group teardown, bounded output and diagnostic parsing, checked file visits and linked edits. Shell execution and shell `grep` stay native. |
| 18 — Language servers | Xref navigation, paged results, visits and back; document and workspace symbol pickers; hover and idle signature display; Flymake lists and diagnostic navigation. Eglot buffer/region formatting in code bodies, rename and code-action selection, including quick fixes and organize imports. | Process management, JSON-RPC, capability and incarnation checks, bounded decoding, projection mapping, checked multi-buffer publication and server-command consent. The host binds a report to its original locations and an edit reply to its original documents. Completion still belongs to the native completion engine. |
| 19 — Version control | Git and Jujutsu status and log commands, paging and row presentation; Git blame; Git/JJ side-by-side comparisons, pane keys, and Git hunk or Visual-line staging and unstaging. The rebase todo's line commands (pick, reword, edit, squash, fixup, drop, move up and down); the time machine's commands, messages and stepping; `diff-files`, `diff-buffers`, `diff-buffer-with-file`, take/push, ours/theirs/both and the ignore toggles (`scm/worktree-history.scm`). `jj-new`, `jj-edit`, `jj-redo`, `jj-describe`, `jj-squash`, `jj-split`, `jj-abandon`, `jj-rebase`, `jj-undo`, the seven `jj-bookmark-*` commands and the five `jj-git-fetch`, `-fetch-all`, `jj-git-push`, `-push-change`, `-push-deleted` (`scm/worktree-jj.scm`): the change at point and split's files, the bookmark names the host read, messages and refresh, through `vc-write-run`. `git-checkout`, `git-branch-create`, `-new`, `-rename`, `-delete`, `git-tag-create`, `-delete`, `git-stash`, `-index`, `-apply`, `-pop`, `-drop` (`scm/worktree-git.scm`): what each says, and the views read again, over the refs and stashes the host read, through `vc-write-run`. `git-fetch`, `-fetch-all`, `git-pull`, `git-push`, `-push-force` (`scm/worktree-git.scm`): when to run and what each says, over the remotes and branches the host read, through `vc-write-run`. `git-commit`, `-amend`, `-reword`, `-fixup`, `git-reset-soft`, `-mixed`, `-hard`, `git-status-discard`, `git-merge`, `-abort`, `git-cherry-pick`, `-skip`, `-abort`, `git-revert`, `-skip`, `-abort`, `git-rebase`, `-upstream`, `-continue`, `-skip` and `-abort` (`scm/worktree-git.scm`): what each says and the views read again, through `vc-write-run`. The section commands of the Git and jj views, `git-status-toggle`, `git-status-next-section`, `-previous-section`, `-next-sibling` and `-previous-sibling` (`scm/worktree-status.scm`), over the sections the host drew. The `vc-conflict-*` commands, the reading of git's and jj's conflict markers and the visit check that turns `vc-conflict-mode` on (`scm/vc-conflict.scm`), buffer edits only. | Pinned worktree discovery, bounded VCS reads, issued row and file identity, linked-pane rendering, fresh input receipts and checked index transactions. Commit detail buffers, whole-file index writes, conflict writers, commit execution and destructive grants remain native; writes [design](design/vc-writes-in-scheme.md): the host write interface (`src/vc-write.ts`) and its JJ kinds `jj-new`, `jj-edit`, `jj-redo`, `jj-describe`, `jj-squash`, `jj-split`, `jj-abandon`, `jj-rebase`, `jj-undo`, `jj-bookmark-*`, `jj-fetch`, `jj-fetch-all`, `jj-push`, `jj-push-change` and `jj-push-deleted`, and its Git kinds `git-checkout`, `git-branch-create`, `-rename`, `-delete`, `git-tag-create`, `-delete`, `git-stash-push`, `-apply` and `-drop`, `git-fetch`, `-fetch-all`, `git-pull`, `-pull-setup`, `git-push`, `-push-setup`, `-push-force`, `git-reset`, `git-discard`, `git-commit`, `git-commit-fixup`, `git-merge`, `git-cherry-pick`, `git-revert`, `git-rebase`, `git-rebase-upstream` and `git-sequence-step` with `%git-ref-read`, the minibuffer reads of the refs and stashes they act on (argv, the remote list and push dry run, the background run of a fetch or push, the bookmark name prompts and the check of every name, the pinned operation as witness, the fresh save question, the destructive question's text, the rebase source mark, the message buffer and the text kept from a failed try, the check of new branch and tag names, where a branch is in use, outcomes). Still native commands: the interactive rebase (`git-rebase-interactive`, its todo's `git-rebase-todo-finish` and `-abort`, and the check of the whole todo before Git reads it), `C-c C-c` and `C-c C-k` in the message buffer (`vc-message-finish`, `-abort`), and `git-status-visit`, whose visits are checked file, directory and revision openings. The view's sections and folds, and the redraw that keeps point on its line (`%git-sections`, `%git-section-toggle!`). The time machine's revision list and `git show` reads, its pinned repository and path, and revision indexes. The comparison engine and the checked take/push edits. |
| 20 — History and jobs | `undo-tree-visualize`, `buffer-history` and `list-jobs`: report pages, selection, commands and keys. Reading metadata does not check out a version, cancel a job or fetch its output. | Undo/journal indexes, version text, diffs and revision-checked checkout; job registry, transport and output bounds. The host binds displayed rows to their actual source before an explicit action. |
| 21 — AI and agents | Model configuration, prompt/tool helpers and Scheme-side UI bindings. Transcript folds (TAB, open/close all), `] ]`/`[ [`, the tool-location picker and the diff report (`scm/agent-transcript.scm`), over views of the displayed incarnation and pages of at most 64 span records tagged with a publication serial. The session list's columns, row layout, groups and their order, group and heading lines, the line point lands on after a redraw, the exited toggle, its commands and keys (`scm/agent-sessions.scm`), over pages of at most 64 shown rows whose handles are bound to the frame, the list and the displayed incarnation. Prompt drafts: compose, recall, open, leave, preview, send, destinations, attachments, named prompts, their pickers, messages, keys and the window configuration a draft view returns to (`scm/agent-prompts.scm`), over draft handles bound to the frame and destinations given only as view or row handles. The history of any agent as a tree (`scm/agent-tree.scm`): how rows become prompts, steps and calls, what is folded, the words of a line, moves, search, `agent-find`, what a message's receipt says, and the keys, over rows, agent handles and pages the host reads. Steering: cancel, remove, mode, config and the quick prompt, their pickers, messages and keys (`scm/agent-sessions.scm`), over view or row handles and indices into at most 64 offers of at most 64 values. Plain chat and browser gptel commands: `ai-chat`, `ai-chat-open`, `ai-chat-import-pi`, `ai-chat-export`, `gptel`, `gptel-chat`, `gptel-chat-open`, `gptel-edit-memory`, `gptel-send`, `gptel-abort`, `gptel-rewrite`, the preset, backend, model and effort pickers and both menus (`scm/ai-commands.scm`, after the native snapshot; `gptel-send` and `gptel-abort` stay in `scm/ai.scm`), over chat view handles bound to the frame and pages of at most 64 out of one listing of at most 1024; topics and pi names of 1 to 256 characters, rewrite instructions of at most 4096. | AI chats, sessions, the transcript journal, spans and fold choices (kept by span id, dropped on a new epoch), the location visit (checked again at the moment of the visit), the session rows (labels of at most 256 units, one line), the per-row layout cache, alignment, finding the line point's session is now on, and opening a row (checked at point, after each answer), the draft store, the exact preview, and the send: the device key that started its command (`Ed.takeFreshKey`, taken once by the command's own thread) or else a fresh y for the destinations it shows, the check that the text and destinations did not change before delivery, and the receipts; the reads of an agent's history and helpers, drawing changed blocks only while keeping point, window start and selection, and sending a message from its own window with a device key pressed there or a fresh y (`agent-tree.ts`); steering's offers and actions (`agent-offers`, `agent-act`, `agent-quick-prompt`): the same device key or fresh y, the incarnation confirmed checked again before dispatch, revive refused, and a running turn as an `Ed.jobs` job whose cancel reaches the hub (`ai.ts`, `agent-*.ts`). For plain chat and gptel: the chat owner's calls, showing a view only in the window still selected after each answer, the note store, the model request with its review, size bound, busy and read-only checks, region capture and cancel, the transport check, and keys (`gptel-set-api-key`, `gptel-confirm`, `gptel-resume`). Need an owner-scoped cancellable event stream with authorization and draft state. |
| 22 — Markdown and Babel | Outline, list/task/link edits and table alignment; Babel commands and tangle-preview entry points. | Bounded syntax/table facts, link resolution, fence and excerpt mapping, execution and export (`markdown.ts`, `babel-core.ts`, `excerpt-list.ts`). Keep file/process permissions, live source identities and edit checks in the host. |
| 23 — Scheme tools | REPL and source evaluation commands, prompt, completion picker, insert/normal keys, history navigation, draft restoration and result placement. Backtrace, locals, inspector, thread and apropos reports; row navigation, help and debugger prompts. | Evaluation, scheduling and interruption, output bounds, transcript/history storage, source coordinates and annotations, symbol search, safe value previews and inspector cursors. The host prints actionable identities, binds input to the displayed row and rechecks ownership, revision and stop before acting. These are authority checks, not presentation. |
| 24 — Start and device views | Scheme appearance and key help used by those views. | Start screen, browser device/recovery, images and widgets. Need view snapshots with permission-scoped actions; browser gestures, loading and rasterization stay host-side. |
| Pickers | Buffer/file/recent/project/command pickers; command palette, bookmarks, line and imenu. | Matching/ranking, minibuffer UI, preview rendering and file/process access. Candidate and choice policy is already in Scheme. |
| Motion and selection | Character and field/line edges, vertical and wrapped-row motion, Evil words/paragraphs/text objects and finds, Snipe, Avy, `H`/`M`/`L` and Visual `o`/`O`. No standalone sentence commands. | Graphemes, field/fold/row queries, viewport and caret-goal state, and the input/overlay ownership of pending keys and labels. |
| Evil editing and comments | Core operators, Visual-block plans, puts, indentation and `M-;`/`gc`; no standalone rectangle, `comment-dwim` or `comment-region` command. | Modal state transitions, Visual restore, Insert lifecycle, macro and `:normal` replay. Further replay policy needs pinned key input; interactive block insertion does not run in excerpt lists. |
| Multiple cursors | Match, skip and region-line commands. | Atomic cursor sets, mouse placement, replay, per-caret state and undo (`multiple-cursors.ts`). A refused visit must not publish the other carets’ edits or goals. |
| Live excerpts | Search/list collection, literal-result paging and tangle-preview commands. | Occurrence mapping, shared edit authorization, source undo/save and projection rendering. Edits cannot reach beyond the live occurrence. |
| Core host | Scheme selects commands and plans edits. | Evaluator, rendering, completion ranking, rope/buffer facade, undo/OT, RPC, file codecs, storage and I/O. Keep these shared mechanisms and authority checks in the host. |
| Small command moves | Side-by-side change navigation (`diff-next-change`, `diff-previous-change`, `] c`, `[ c`, `C-c C-n`, `C-c C-p`) with its count and messages, `diff-close` and `:diffsplit` (`scm/worktree-history.scm`). `scheme-help-at-point` and `scheme-find-definition-at-point`: the name at point or the call around it, the help text, where the definition is and the messages (`scm/debug.scm`). The dashboard's link lists: `brain-status-links-map` (`RET`, `q`) and `brain-status-follow-link` (`scm/brain-agenda.scm`). | The comparison's aligned rows, the change list (conflicts in a three-pane comparison), the row of the change point was last moved to, and closing the comparison tab (`%diff-changes-near`, `%diff-goto-change!`, `%diff-close!`); the file read for `:diffsplit` (`%diff-open-files` with a buffer as LEFT: the size bound, `/ssh:` and binary refusals). A procedure's signature and documentation here and the attached server's (`%scheme-procedure-help`, `%scheme-remote-documentation`), the visit (`%visit-definition`); `*Help*` shown without selecting it (`%show-special`). Which buffers are dashboard link lists and the state their keys apply in (`%brain-status-link-list?`); reading Brain and the open (`%brain-open`, which drops the open when a key arrives meanwhile). |
| Formatting | `format-buffer` (`SPC b f`) and its messages; `format-on-save-mode`, `format-on-save-modes`; `format-on-save-commands` and `format-on-save-buffer?`, which can only narrow what a save formats; the report of a save that went on unformatted (`scm/prog.scm`). | The formatter's argv from `define-formatter`, never readable or settable from the image; the launch (trust, direnv, timeout, output cap); the line diff (`src/format.ts`). `%format-buffer` takes no argument and acts on the current buffer with the formatter the host would choose; it refuses before anything starts as the command did, and needs a caller that can wait. Two at once both start, as before; the later one finds the buffer changed and leaves it. On save the host decides which buffers the typed command writes (none for `:w FILE`; an excerpt's source) and whether each is eligible (mode on, modified, writable, a local file with a formatter); Scheme can drop a command or veto a buffer, never add one. An error in that policy, or in the report, saves unformatted and is reported; only a quit stops the save. The hook stays where the command loop calls it: format, then the save command, `before-save-hook`, the write, `after-save-hook`, and the failure report last. |
| save-place and recentf | What is recorded and when, the limits, the ignored files and whether point is put back (`scm/save-place.scm`): `save-place-mode`, `save-place-ignore-files-regexp`, `save-place-limit`, `recentf-mode`, `recentf-max-saved-items`, `save-place-find-file-hook` and `recentf-track-opened-file` on `find-file-functions`, `recentf-track-opened-file` on `after-write-functions`, `save-place-to-alist` and the `recentf-cleanup` command. | The two stores (`src/stack.ts`): `edwin:places` and `edwin:recentf` with their format, reading them (at most 4 MiB of UTF-8, sound entries only, at most 5000 files of at most 4096 characters; a store that cannot be read leaves the last sound state in memory) and the debounced writes, bounded the same way, flushed on suspend and quit. Scheme names no path and acts only during an event the host reports: `%save-place-restore!`, `%save-place-record!` and `%recentf-record!` take that event's live buffer and key by the file the host named; outside one they do nothing. The restore itself is the host's: only on a fresh visit, only if point has not moved since, clamped, and it promotes the place without writing it. Limits are read as the TypeScript read them (Number, then floored, at most 5000), the same when listing. `%recentf-cleanup!` checks existence and keeps remote files. The host runs `find-file-functions` (BUFFER, FRESH?, FILE) where the restore ran before: ahead of `find-file-hook`'s conflict check and, on a fresh local visit, of showing the buffer, `after-write-functions` (BUFFER, FILE) after a write, and `save-place-to-alist` only after a command that leaves point in a file buffer elsewhere than remembered, outside the minibuffer. Each call is guarded: an error or quit in the policy is reported and the visit, save, kill or exit goes on; the functions stop once their buffer is killed. `recentf-list` and the picker and start-screen lists stay host reads. |
| gptel prompts | Nothing: tried and returned. | The chat-note parse and the one-shot prompt range of the browser `gptel-send` (`src/ai.ts`). What one confirmation may send is the trimmed bodies under this note's own `## You`/`## Assistant` headings outside fences, roles fixed by those headings, or the region, or at most 8000 characters ending at the word at point. Checking a Scheme parser's answer for that provenance means the host parsing the note itself, and checking a Scheme range means the host computing the range itself, so Scheme would only be asked for what the host already knows. The tests pin both (`test/ai-commands-scheme.test.mts`). |
| Lisp indent table | Which Scheme forms indent how: `(put 'NAME 'scheme-indent-function METHOD)` as in Emacs, METHOD an integer from 0 to 32 (distinguished arguments), `defun`, `scheme-let-indent` or `#f` (no entry; a `def…` head is a defun again). The built-in table (`SCHEME_INDENT`) is the properties' defaults, so `get` reads them and an init overrides any (`src/editor-prims.ts` `put`). | The indenter (`lispIndentFor`, `lispIndentEdits`) and its table, a `Map` it reads once per line as before: `put` checks the value and updates the Map, so indenting reads no property and calls no Scheme. Anything else (negative, fractional, over 32, non-finite, a string, list, procedure or other symbol) is refused and leaves the entry; the cap bounds the per-line argument count. A procedure method, as Emacs allows, would mean a Scheme call per line and is not offered. Emacs Lisp, Common Lisp and Clojure tables stay host-only. `LISP_DEFINERS` (highlighting, imenu, the worker lexer) is a different table and is unchanged. |
| `consult-grep` | Nothing: not a duplicate, left in the host. | `src/pool.ts`. It is not `project-find-regexp` under another name: it searches every open buffer (unsaved text and buffers with no file included) and the saved-file store (`Store.list()`), not the project tree; both read the pattern smart-case and fall back to a literal when it does not compile, but `consult-grep` compiles it without the `u` flag; it returns up to 2,000 hits in one list, not pages of 64 with More/Previous; it has its own history, no editable variant and no key (only `M-x`); preview moves the window only for buffer hits. It starts no process. Scheme has no primitive for the worker-pool grep over buffer text and the store, nor for the store's file list, so moving it would mean adding those first; the work split stays as `docs/scheme-speed.md` describes. |

**Row 19, comparison engine and time machine reads.** The side-by-side
engine stays in TypeScript: it diffs bounded texts off the key path, keeps the
pane alignment and fill rows the renderer draws, and applies take/push as one
checked edit against the source revisions the panes were computed from, refusing
a stale pane. Scheme chooses the command, side and message; it gets the pane
column and count and the number of changes merged, never the texts or hunks.
The time machine's reads stay in TypeScript because they run Git with the
repository and path pinned when it opened, under the read limits and with the
repository's own programs and configuration kept out; each read is ended when
its buffer is killed. Scheme names a revision only by its index in the host's
list (`%git-timemachine-state`, `%git-timemachine-show!`) and formats the
message from fields of at most 1024 characters; the host shows a message of at
most 4096 characters and refuses anything else.

**Row 19, view sections.** `git-status-toggle` (TAB), `git-status-next-section`
(C-j), `-previous-section` (C-k), `-next-sibling` (g j) and `-previous-sibling`
(g k) are Scheme commands in `scm/worktree-status.scm`, for every view drawn
by `src/vc-git.ts`: Git's status, log, revision and blame buffers and jj's
views. `%git-sections` gives the drawing of the view in the current buffer,
checked as the commands' row was before: a token for that drawing, point's
line, the section point is in, and for each section by index its heading's
line and position, its end, its parent's index and whether it folds and is
folded; no section key or path. It lists every section of the drawing, as
the native commands walked them; the drawing itself is the host's, bounded by
its reads. `%git-section-toggle!` takes a token and an
index of that same drawing, refuses another buffer's, an earlier drawing's,
an index out of range and a section with no body, flips only that view's
fold and draws the view again with point on the section's heading. Neither
runs Git or touches the repository. `git-status-visit` (RET) stays native:
it opens a revision, the blamed buffer, or a file or directory checked
against the work tree's listing, which is authority, not presentation.

**Row 19, JJ plain writes.** `jj-new`, `jj-edit` and `jj-redo` are Scheme
commands that pass a change target the jj view issued (none for redo) to
`vc-write-run` and say the outcome: jj's first line and a refresh of the
workspace's log and change views (`%jj-refresh-views`) after `done`, jj's
error as a `process-error` after `failed`. The host owns the rest: the argv
pinned with `--at-operation` to the operation the view showed, the save
question (fresh, naming the buffers changed when the plan was made, none
under `.git` or `.jj`, and asked only when nothing else runs in the
repository), the recheck of that operation with a snapshot before the child
(after a `y` to the save question, jj's snapshot of the saved files alone is
taken into the plan), and the outcome. Once `jj new` or `jj edit` has started, stopping the command
does not stop the checkout update after it.
A redefinition must keep the command cooperative
(`set-command-cooperative!`), since it waits for the write.

**Row 19, JJ messages.** `jj-describe`, `jj-squash` and `jj-split` are
Scheme commands of the same shape: the change at point (and, for split, the
change view's file at point or the files of its Visual selection, issued as
`file` targets) go to `vc-write-run`. A plan that needs a message opens the
host's message buffer (`*jj-describe: ws*`) with the host's text, or the text
of a try jj did not take, and `vc-write-commit!` returns `pending` at once:
Scheme says nothing for it. The host keeps the rest: only a fresh `C-c C-c`
in that buffer, in the window it opened in, gives the message; the host then
checks the view's listing, the repository, the per-root slot and the pinned
operation again, runs jj, reads the views again and says the outcome itself.
Scheme passes no text: a plan with options is refused.

**Row 19, JJ destructive writes.** `jj-abandon` (`x`), `jj-rebase` (`r`)
and `jj-undo` (`u`) are Scheme commands of the same shape, over destructive
kinds: the host words the question from what it read (the change's id and
subject, both changes of a rebase, or the operation undo would go back over,
escaped and cut at 120 characters), and only a fresh key answers it; a
macro's or queued `y` is `declined`, and `vc-write-commit!` with `apply`
is `refused`. The rebase source mark stays the host's (`%jj-rebase-mark`):
`r` marks the change at point, unmarks it, or hands the mark to the
`jj-rebase` plan made next on another change in the same view and listing
(a plan made in another buffer is `refused`), whose
`prepare` refuses a mark taken at another operation as `stale` and a
destination that is the source or descends from it as `refused`. Scheme
says the outcome, `Nothing abandoned`, `Nothing rebased` or `Nothing
undone` after `declined`. Undo's plan reads jj's head without a snapshot;
files written since make its `y` `stale`.

**Row 19, JJ bookmarks.** `jj-bookmark-create`, `-set`, `-rename`,
`-delete`, `-forget`, `-track` and `-untrack` (`b c` … `b u`) are Scheme
commands of the same shape. The host reads the names in the minibuffer
(`%jj-bookmark-read`, its prompts and completion as before) and Scheme gives
them back to `vc-write-run` as options; the plan checks each again (not empty,
no space at an end, no leading `-`, at most 255 bytes, no control character
or U+FFFD) and against the bookmarks jj lists at the view's operation, and
passes it to jj quoted, or `exact:` where jj would take a pattern. Create,
rename and track are plain; a set that moves the bookmark backwards or
sideways, delete and forget ask the host's question, which names the bookmark
and the change it is on.

**Row 19, JJ remotes.** `jj-git-fetch` (`f f`), `-fetch-all` (`f a`),
`jj-git-push` (`p p`), `-push-change` (`p c`) and `-push-deleted` (`p d`) are
Scheme commands of the same shape, in a jj log or change view. Scheme passes
the change at point (for `p p` and `p c`) and nothing else; the host reads the
remotes, or the push's dry run, at the view's operation, words the question
naming them whole, and builds the argv (the remote by name, `--bookmark=exact:"NAME"`
for each local bookmark on the change, `p c`'s bookmark by the name planned).
Any other push always asks, naming the commits the remote drops. A fetch, or a push whose dry run only adds
bookmarks or moves them forward, runs unasked on the device key that started
the command on the log unchanged with point unmoved, and asks a fresh `y`
otherwise. `vc-write-commit!` returns `pending`
with what started, and the host runs jj in the background, says the outcome
and reads the views again. Killing the view or cancelling the job stops it.

**Row 23, debugger.** `debug.scm` formats the backtrace, restart descriptions,
locals and questions. `[` and `]` request frame pages. Each render reads
at most 32 rows per page via `debugger-page`; local rows have optional child
handles for data parts. Each handle is single-use, checked against the
displayed stop or saved error, and expires when the layout returns, even if
the stop is still live. The callback receives strings, numbers, booleans and
read handles, never lexical environments, procedures or inspected objects.
The host prints each frame's identity and maps that same record to the row.
A layout cannot close a buffer or run its kill hooks. Reading a
lexical preview examines at most 64 scopes and 256 slots, including shadowed
bindings. An ellipsis indicates more locals; evaluation still uses the real
environment.

The explicit inspector shows up to 64 parts. Scheme receives bounded copies
in at most two 32-row reads, and can reorder whole parts. The host prints each
number, label and value from the record that `RET` enters. The host also owns
the cursor for `n`/`p` and the parent path for `l`. One inspection is limited
to 16 path entries and 1,024 parts across pages and descents. The report
marks truncation; previously displayed pages and the path back remain usable.
On the daemon each display belongs to one connection, including CLI connections.
A local inspected from a backtrace loses its authority when that view is retired.
An explicit `(inspector-object)` in the owner's REPL retrieves the actual
Scheme value. Keeping it, or calling `(inspect (inspector-object))` to start
a separate inspection, does not keep the original debugger stop alive.
Another client's REPL cannot retrieve it, and layout code does not receive it.

Edwind's thread report still lists all live threads, including other clients'
threads, in 32-row pages (`[` and `]`). A name, wait reason and the four-character
client prefix are display data. `RET` visits the captured shared buffer, `d`
opens the captured stop, and `i` interrupts; none acts on another client's or
an ownerless thread. Each connection gets a private report. A key carries its
original row and page receipt. Leaving or redrawing the report retires the
receipt; replacing a stop invalidates actions on that stop.
The host prints the thread ID and name together and maps that same record to
the row. The Scheme layout can pad and reorder records, not relabel them.
`threads-layout-source`, when set, is the source of a Scheme procedure taking
`(total start rows)`. It runs in a fresh bare evaluator with the shipped
`%threads-layout` and no editor, scheduler, file reader or shared variables.

Apropos retains each host's regexp search, ordering and symbol visibility.
The Scheme formatter receives copies of at most 32 rows at a time: text,
not bindings or procedures. Previews are single-line, at most 256 UTF-16
units per field. For the text report edwind counts every match, retains the
first 8,192 in display order, and reads documentation only for those rows.
Truncation is visible; the structured search still returns its full results.
Collecting metadata does not invoke getters, printers or user conversions.

Page limits bound the host data handed to the layout, not arbitrary Scheme
running in the shared image. A layout uses the ordinary evaluator primitives:
`make-vector`, for example, allocates and fills its result synchronously.
A deadline checked between evaluator steps cannot interrupt that allocation.
This limitation also applies to ordinary edwind evaluations.

A backtrace command names an operation on the stop that was **displayed**.
The host binds the two before dispatch through the shared image. A tag on the
owner's display identifies the client, evaluation and stop; a subscription,
stop notification, frame number or backtrace buffer ID is not a substitute.
Two consecutive stops can display identical text in the same buffer.
Continue, step and restart consume a live stop and retire its pending work;
a saved error is inspectable, not resumable. A CLI connection has no special
authority over stops. `C-g` interrupts the owner's evaluation independently.
A debugger source visit needs the reader's origin and revision; ordinary
definition lookup uses a separate message and may still visit by name.

**Existing display callbacks.** Read pages copy bounded previews from known
allocations and own data slots, never through an accessor or a foreign proxy.
Live condition reports use evaluator-captured data, not getters on the thrown
object. An unrecognized error is opaque.
Simply opening an inspector page, entering a part or changing pages does not
invoke a getter, custom printer or `__inspect`. Only `x` on the host's warning
row runs the getter or hook captured for that row; a help line cannot authorize
it. This applies to saved errors too: *inspect-only* rules out continue, step
and restart, not explicitly reading a value. Edwind does not enumerate
arbitrary objects as a fallback. If `__inspect` is a getter, `x` inspects
its return value; it does not call a function the getter returns. If it is
a method, `x` calls that method and reads at most 64 report entries from an
array or synchronous generator. It does not look up a custom iterator.
The standalone inspector does not invoke `__inspect`. Edwind renders restart
reports through `restartReport`: a string is data; a procedure runs (a Scheme
report writes to a string port, a host report receives the restart). None of
these hooks is a general preview facility to export to Scheme.

Temporary window configurations retain a tab identity and detachable view
handles, not a frame or its DOM. Scheme chooses which panes to keep in the
available room. Winner and tab undo instead require the entire tree to fit.

Device and OPFS handles identify a location, not an inode. Dired reads the listed
file snapshot. For a mutation it rechecks the handle and metadata; replacing a
file with one of identical metadata may be indistinguishable on those backends.

Editable grep commands and their prompts are Scheme. The search provider
keeps the original source rows and receipts; labels and edited filenames
grant no authority. `grep-edit-finish` uses the lifecycle prepare/decision/
commit protocol. The question counts the unopened targets; above 100 it
appears before any per-file reads. Local and SSH visits use the checked
file reader without changing the displayed buffer. Newly visited text is
limited to 64 Mi UTF-16 code units per plan. After the last visit, all sources
are checked again. `document-edits-apply!`'s in-memory transaction publishes
the edits as one linked undo step. A stale file, failed visit or ambiguous row
refuses the whole batch. A failed batch retires its private visits, but never
discards a buffer someone visited or edited independently. Only an ordinary
save writes a changed file.
