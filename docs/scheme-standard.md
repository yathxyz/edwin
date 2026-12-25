# Edwin Scheme

Edwin Scheme targets [R7RS-small](https://standards.scheme.org/corrected-r7rs/), with the differences below and the Edwin libraries listed at the end. This is the editor-independent core, before the editor binds commands such as `newline`. The table also notes where generator or live evaluation differs from ordinary direct evaluation.

List, string and vector maps and `for-each` stop at the shortest input. Copy, conversion and fill ranges include `start` and exclude `end`; omitted bounds mean the beginning and end. `vector-copy!` handles overlap. `equal?` terminates on cycles, and `make-equal-hash-table` finds keys by `equal?`, including after a table is copied.

In a lexical body, `syntax-rules` resolves free identifiers in the transformer's definition scope and keeps introduced binders distinct from caller identifiers. Literal identifiers match by binding, or by name if both are unbound. The table gives limits for extensible environments and live evaluation. Procedural `define-macro` output is not hygienically renamed.

| Difference | Why | What to use instead |
| --- | --- | --- |
| In a first-class Edwin environment, a later `eval` or `load` that introduces a local binding can change which binding an earlier `syntax-rules` transformer sees. | The environment can acquire new names between definition and expansion. | Define the names before installing the transformer; use `set!` to change the value of an existing binding. |
| A traced procedure can get a different expansion if a macro substitutes the same input form under two different local syntax bindings. | Live recompilation can reuse the last expansion of that form for both occurrences. | Pass distinct input forms, or avoid tracing that procedure. |
| After `global-unbind!`, some previously compiled generator-mode calls to a primitive signal `wrong-type-argument` instead of `unbound-variable`, with or without a macro. | The optimized call reads the now-empty global cell as its operator. | Keep the binding while compiled callers may still use it. |
| `call/cc` and `call-with-current-continuation` escape only while the call is active, and only in its own thread; used later they signal `control-error`. | Edwin unwinds the stack; it does not save it for re-entry. | Use them for an early return. Represent resumable work explicitly. |
| Exact integers, including large ones; inexact binary reals, but no exact fractions or non-real complex numbers. A safe whole-valued real is exact even if entered as `2.0`; `write` prints `100.0` as `100`. | Exactness is not a separate tag on a small whole number. Division need not preserve exactness. | Keep an integer numerator and denominator when exact ratios matter. Do not infer input notation from output. |
| Strings are immutable and have value identity. Length, indexing and slice bounds count UTF-16 code units; iteration and character ports consume code points. | Editor positions are code-unit offsets. A supplementary character occupies two offsets. | Iterate over characters; do not use an iteration count as a slice offset. Mutate a vector of characters, then convert it to a string. |
| Some Unicode character predicates approximate the standard properties. `digit-value` recognizes ASCII digits; `char-upcase` can take the first character of an expansion. | Character operations and whole-string operations do not all use the same Unicode tables. | Use ASCII for syntax; use string operations when case mappings can change length. |
| No R7RS library declarations, import sets or `cond-expand`. `features` lists features provided by loaded Edwin files. | Files share an initial environment. | Use `load` or `provide`/`require`; prefix exported names. |
| Textual ports only; no bytevectors, binary ports or byte I/O. | The core port interface transports text. | Use vectors of integers in memory; use a host library for binary I/O. |
| `write` labels cycles, `write-shared` also labels acyclic sharing, and `write-simple` never labels (it signals an error on a cycle). `read` does **not** recognize datum labels. | The printer can describe graphs that the reader cannot reconstruct. | For interchange with Edwin, write an acyclic tree or encode references explicitly. |
| `guard` tests clauses where the condition was raised, before unwinding; the chosen body runs after unwinding. | Outer handlers and the debugger can inspect the live stack. | Make clause tests depend on the condition, not dynamically bound state. |
| No space-safe `delay-force`. | Promises memoize a value but do not forward chains of promises in tail position. | Use `delay`/`force` for individual values; use an explicit loop for a long chain. |

## Names not provided

Compared with [the library export lists](https://standards.scheme.org/corrected-r7rs/r7rs-Z-H-10.html), not an inventory of everything in the editor:

- **`(scheme base)`**: `cond-expand`, `rationalize`; `string-set!`, `string-copy!`, `string-fill!`; `bytevector`, `bytevector?`, `make-bytevector`, `bytevector-length`, `bytevector-u8-ref`, `bytevector-u8-set!`, `bytevector-copy`, `bytevector-copy!`, `bytevector-append`, `utf8->string`, `string->utf8`; `open-input-bytevector`, `open-output-bytevector`, `get-output-bytevector`, `read-bytevector`, `read-bytevector!`, `write-bytevector`, `read-u8`, `peek-u8`, `u8-ready?`. `write-u8` is bound but always signals an error. `binary-port?` is always false.
- **`(scheme lazy)`**: `delay-force`.
- **`(scheme char)`, `(scheme cxr)`, `(scheme inexact)`, `(scheme case-lambda)`, `(scheme write)`, `(scheme read)`**: no absent names. These names are available directly, not via `import`.
- **`(scheme file)`**, **`(scheme process-context)`** and **`(scheme time)`**: the core has only `load`, `file-error?` and `exit`. `exit` always signals an error in the editor. `current-time` gives epoch seconds; the editor adds file commands such as `delete-file`, whose result can be asynchronous.
- `define-library` and `import` are program/library syntax, not missing `(scheme base)` procedures. The other standard libraries are not promised as libraries. In particular `eval` and `interaction-environment` exist, but there is no R7RS `environment` built from import sets.

## Edwin additions

A replacement core must also support the editor's extension groups: feature loading and host hooks; first-class environments and global bindings; procedural macros, keywords, optional arguments and convenience forms; list, string, vector, bitwise, regexp, formatting and hash-table operations (identity, structural and weak keys); record printers and custom textual ports; conditions, restarts and non-local exits; and procedure metadata, source locations, stack inspection and debugging. Buffer, window, command and native-module services are host facilities, not R7RS procedures.

`(error "message" irritant ...)` keeps the message and the original irritants. The existing Edwin extensions also accept a condition to re-raise, or a non-string to print as the message. There is no separate “who” argument to remove.

`(decode-wall-time INSTANT ZONE)` takes epoch seconds, as returned by
`current-time`, and returns `#(YEAR MONTH DAY HOUR MINUTE SECOND OFFSET-MINUTES)`.
It rounds fractions down to a whole second. `ZONE` is `'utc` or `'local`, the
frame runtime's native time zone, independent of any connected backend.
Offsets are minutes east of UTC and may be fractional for historical zones.

`(encode-wall-time CIVIL ZONE DISAMBIGUATION)` returns whole epoch seconds.
Use six integer Gregorian fields (month and day start at 1) or the seven-field
decode result; its offset is metadata, not a zone or a fold selector.
`'reject` signals `wall-time-fold` for a repeated time; `'earlier` and
`'later` choose the first and last instant, respectively. All three signal
`wall-time-gap` for a nonexistent local time. Invalid arguments or instants
outside ±8,640,000,000,000 epoch seconds signal `invalid-wall-time`.

Editor positions are one-based UTF-16 gaps within the accessible buffer.
In `apply-buffer-edits!` and the checked position and range helpers, markers
must point into the target buffer; a foreign marker is not an integer offset.
Batch edit, display-scan and syntax-indentation ranges must be ordered and
accessible. `apply-buffer-edits!` refuses splices inside CRLF or a surrogate
pair and refuses insertion text with unpaired surrogates.
`check-edit-line-range!` checks both supplied positions before finding the
natural line limits; `EXACT?` checks just the half-open span instead. In an
excerpt list the checked span must fit in the active occurrence.

`buffer-field-span TARGET POSITION AFFINITY` reads `#(BEG END FIELD)`, with
`left` or `right` affinity at a field edge. `TARGET` comes from
`capture-buffer-edit-target`. The query checks identity, revision and accessible
occurrence; it reads the field run (or unpropertized gap) clipped to that
range. Cost: O(log property runs), plus log projection lookups for a fence.

`window-text-row TARGET POSITION OFFSET KIND BUDGET [CURSOR [COLUMN]]`
traverses `physical`, `visible` (logical with folds applied), or `screen`
(wrapped text) rows. It returns `#(BEG END NEXT COLUMN LANDING SHORT)`.
`NEXT` is `#f` on the last row; `SHORT` is the signed count left over.
`COLUMN` can be `#f` to use the origin's display column, a nonnegative cell
column (fractional for page fonts), or `edge` when only the row edges are
needed. Positions are whole grapheme and CRLF gaps. Markers must belong to
the target and pass the same safe-integer and range checks as numeric gaps.
The query also checks the live target, point, folds and display geometry. Language
projections stay in their occurrence; a directly displayed list can be
traversed for selection without granting any edit across its seams.
A continuation belongs to one query; resumption may change the budget but
not the other arguments. A completed continuation returns the same answer
if resumed before its target or layout changes. No query moves point or the viewport.

Cached rows use indexed line, gap and column lookups. Closed folds build
their prefix index when published, not on the first motion. An uncached
call takes at most 4,096 index steps, with a 2 ms deadline sampled at
checkpoints. Plain ASCII detection reads at most 128 Ki UTF-16 units per
new line; an unbreakable single-cell run uses arithmetic. Otherwise the
index scans only far enough to answer, returning a continuation for more
work. Screen rows are text rows, not image, widget or comparison spacer
rows. On a page, probes use rendered CSS for logical lines of up to 8,192
UTF-16 units. Mixed-direction column lookup scans the target row's displayed
graphemes in that bounded probe. Longer rows use the cell index.

`window-goal-column KIND [COLUMN]` reads or remembers a column (`end` is also
valid) at the current gap, isolated by window, buffer and editing cursor.
A successful non-vertical command breaks the chain. A refusal keeps the
previous goals, and multi-cursor writes publish only after every caret
succeeds. Lookup and update are constant-time.
`window-text-start TARGET [POSITION]` reads or sets the viewport's text
anchor, including a wrapped subrow. It checks the same target and a whole
accessible grapheme gap and uses indexed line and projection lookups.
`scroll-linked-windows! COUNT MOVE-POINT?` delegates
only to an active linked comparison, which already bounds viewport work.
`read-clipboard SELECTION [CHANGED?]` can ignore the last text the editor
wrote; this adds only a text comparison and does not change clipboard grants.

### Buffer lifecycle

`(buffer-lifecycle-prepare buffer op options)` asks the owning backend for a
plan. `buffer` must be a live buffer object; a name is not an identity. `op`
is `save`, `revert`, `rename`, `close`, `visit` or `grep-edit`. A visit needs a resolved
entry, not a path to guess from a buffer name. Preparation does not publish
anything. Disk inspection can suspend; ordinary in-memory renames need no I/O.

| Operation | Options |
|---|---|
| `close` | `#f`. Discarding user edits, including an unnamed draft, needs a decision. If the backing file changes while the question is open, close requires a new answer about the changed file. |
| `rename` | A new buffer label, or `#(file destination)` for a move without replacement on a checked local backend. |
| `save` | `#f` for the owning destination; `#(file path)` for a first save; `#(write-file path)` to save as; `at-point` for a whole source in an excerpt list. An interactive path must match the host filename reader. |
| `revert` | `#f` to retain the file coding, or an explicit coding. Reload through the owner, not a projection. A native revert checks the visited file identity and rechecks the live parent and leaf after reading. |
| `visit` | A file selection from the checked directory backend. Paths, labels and Scheme procedures are not selections. |
| `grep-edit` | `#f`, on the issuing editable grep report only. Paths, replacements and revision tokens are not accepted as options. The question counts unopened targets. After consent, the host visits them without displaying them, rechecks all sources against the search and applies one unsaved, linked undo step. A failed visit, stale source or ambiguous row refuses the whole plan. The decision never authorizes a disk write. |

`(buffer-lifecycle-commit! plan decision)` consumes the plan even on refusal.
Use `'apply` when no question is required, or `#f` to discard the plan.
A reviewed change needs the opaque answer returned by
`(%buffer-lifecycle-answer plan (%buffer-lifecycle-question plan))`. The
reader checks the exact question and accepts only device input typed after it
was displayed; a Scheme boolean is not consent. An answer cannot be transferred.
The host verifies the issuing window and buffer, backend, dirty generation,
permissions and operation-specific disk receipt before publication. A plan and
its answer belong to the preparing task, including its asynchronous continuations.
Returning, raising an error, or cancelling retires outstanding plans; it does
not undo a write already dispatched. Callers must not retry an uncertain write.

### Live frame layouts

`(frame-layout frame limit)` returns `#(token plan)`. Use `(selected-frame)`
for the current frame (`#f` only in a frameless runtime). An inactive frame can
be inspected without selecting it. `limit` is an exact integer from 1 to 1024:
each tab and each leaf window costs one. The host counts before constructing
the snapshot. Capture is O(tabs + windows); the maximum split depth is 64.

| Version 1 vector | Fields |
|---|---|
| Plan | `#(1 active-tab tabs receipt)`; `tabs` is a nonempty vector; normally `receipt` is `#f`. |
| Tab | `#(origin selected-leaf root)`; `origin` is a tab index in the captured frame, or `#f` for a new tab. |
| Split | `#("h" children)` or `#("v" children)`, at least two children in display order. |
| Leaf | `#(window buffer point start popup?)`; `#f` for a new window, otherwise a captured window of this tab. |

Tab and leaf indices start at **zero**; selected leaves are numbered in display
order within their tab. Point and the first shown text position (including a
wrapped subrow) are **one-based** accessible buffer gaps. Buffer handles are
live objects, never filenames or names to look up.

`(frame-layout-apply! token plan)` requires the originating frame to be current,
with no minibuffer edit. It checks the input generation and every tab, split,
window, displayed buffer revision, point, start and selection against private
capture data. Editing the plan cannot edit those checks. The new tree must fit
the same limit; duplicate identities, invalid indices, dead buffers, and
removing or rebinding a dedicated window are refused. Linked comparison tabs
keep their own panes. Success consumes the token, installs the layout and runs
`window-configuration-change-hook` once. Neither operation visits files.
Failures signal `stale-layout`, `invalid-layout`, `layout-limit`,
`dedicated-window` or the argument/minibuffer error without publishing.

`%layout-history-entry` reads (without popping) the active tab's `undo` or `redo`
entry as `#(selected-leaf root receipt)`, or `#f`. Passing its receipt with
that tree commits the corresponding history change in the same swap. A fresh
history read can substitute a surviving pane’s buffer for a killed one and
reports what it skipped. A plan already naming the killed object cannot install
it. Winner and closed-tab receipts require room for every pane they reinstate.

`%layout-closed-tab` reads the last closure as `#(index tab)` without popping.
Its `closed` origin refers only to the exact tree read with that token; undo
pops it on publication. A `close` receipt removes one tab and parks it (or
disposes a linked comparison); `replace` installs all-new tabs and clears the
closed-tab stack. Omitting a normal tab from an ordinary plan discards it
without changing the closed-tab stack. Unreferenced pristine tab buffers are
reclaimed after publication. A new tab may append `#(name project recent-buffers)` and a
new leaf `#(horizontal-scroll previous-buffers)`; names/projects may be `#f`,
and history vectors hold at most 20 live buffer handles. No vector from the
caller becomes mutable editor state. `%layout-tab-id` identifies a tab across
reordering. `%layout-room` measures the target frame in cells for a proposed
tab count; applying after the measured size changes signals `stale-layout`.

`%layout-save-view TOKEN WINDOW` captures one leaf in the selected tab without
retaining its window. `%layout-resolve-view TOKEN VIEW` returns the five leaf
fields with a surviving window or `#f`, point and start clamped to the buffer’s
accessible range. A detached buffer refuses restoration. Persistent restores
instead recheck file paths and replica owners for every surviving reference,
including history, before publication.

### Language documents

`(document-ref TARGET [POSITION])` pins the attached language document at a
one-based UTF-16 gap; the default is target point. `TARGET` is a buffer or
a live `capture-buffer-edit-target`. A marker must belong to that buffer.
Lookup uses the document table, active occurrence and sorted attached fences;
it does not copy text, start a process or build a parser or line index.
The gap must be accessible and cannot split a surrogate pair or CRLF.
Interactive xref prepares the target asynchronously on first use of a
fence. Lookup returns `#f` if the prepared attachment expired in the
meantime. A bare lookup does not attach a fence.
An explicit gap remains pinned across caret motion. An interactive consumer
can separately require the original caret before publishing a reply. If the
server omits open/close sync, a real file has a local attachment incarnation.
Pinning does no disk I/O. Reads verify its saved revision, canonical path and
accepted disk stamp; unverifiable or edited text and virtual fences cannot be
sent as disk-backed documents.

`(language-request DOCUMENT KIND ARGS)` runs on a suspending thread. For a
server request the client checks the advertised capability before synchronizing
and sending. `C-g` cancels a foreground wait or its RPC, not the shared server.
`(language-capable? DOCUMENT KIND [REQUIRED?])` tests availability without a
request. `#t` signals a missing capability on a live server; a stale pin returns `#f`.
`(document-live? DOCUMENT)` checks the document lease; `(document-at-point?
DOCUMENT)` also checks its original caret, window and focus generation.

| Kind | Arguments | Rows |
|---|---|---|
| `definition`, `references`, `implementation`, `typeDefinition`, `declaration` | `#()` | `#(path line column label access preview)` |
| `documentSymbol` | `#()` | `#(qualified-name kind position)` in the pinned projection |
| `workspaceSymbol` | `#(query)` | `#(name kind container display-path line column)` |
| `hover` | `#()` | Bounded, sanitized text parts |
| `signatureHelp` | `#()` | `#(index fact)` for the default and active signatures; reply also carries the active index. A fact is `#(label local-parameter-advertised? local-parameter global-parameter)` or `#f`. Parameters are bounded labels, UTF-16 spans or `#f`. |
| `diagnostics`, `projectDiagnostics` | `#()` or `#(scope [checkpoint])`; the buffer kind also accepts `#(scope before)` and `#(scope after)` | `#(path line column heading access severity message source offset-or-#f)` from local publications; no RPC. Directional rows are one indexed neighbor per publication batch. |
| `formatting`, `rangeFormatting` | `#()` for a fence body; `#(selection-check)` for a continuous selected range in a body or excerpt | One row with the pinned documents, plans and scope |
| `rename` | `#(new-name)` | One row with the pinned documents, plans, scope and printable name |
| `codeAction` | `#(selection-check [filter])`, where the filter is `"quickfix"` or `"source.organizeImports"` | Action title, kind and preferred flag. Only the original row can redeem its action; editing its fields cannot change the edit or command. |

A reply is `#(kind rows cursor)` or `#f` if stale. Xref pages append the
counts of foreign and rejected locations. Displayed lines and columns start
at one, and access is `project`, `external` or `body`. A row's writable
fields are not authority to visit a different location. Each page inspects
at most 16 wire locations, counting malformed and duplicate entries against
that budget. `(language-request DOCUMENT 'next cursor)` continues the same
reply on a fresh input turn, never by re-querying the server. Cursors are
single-use and bound to that document. Xref refuses more than 5,000 wire
locations. Closing, reattaching, restarting the server or editing the source
invalidates the pin, even when the path or text is unchanged.
Failed, cancelled and permanently stale resumptions consume their cursor; no
partially decoded page can be retried. Empty pages are skipped on separate
input turns. An xref answer with no usable row records no jump or error list.
The host binds a report it created, its revision, and the identity under each
displayed line at publication. Neither a major mode nor a Scheme variable
grants permission to replace a buffer or to follow an external row.

The optional final argument in `ARGS` is an opaque `(%language-task)` for a
prompt or idle display. `(%language-cancel! task)` cancels that owner's RPC
or queued page; it neither installs a foreground quit handler nor retires
other tasks on the same connection. Resume with `#(cursor task)`. A foreground
reader can take over a cursor from its still-live background owner. Display
code checks its own input/echo ownership before publishing a late page.

The selection check for a range request is issued by
`(%language-selection-check)` on the original display. A Scheme procedure
with the same calling convention is not a selection lease.

`(document-edits-apply! DOCUMENTS PLANS)` takes parallel vectors. Each
document is a `document-ref`, not a path. Each ordinary plan is a vector of
`#(BEG END TEXT)` replacements, ordered by increasing gap in the original
logical document. Gaps are one-based; the end is exclusive. A language
server can also return host-prepared plans tied to its request. Pass their
document and plan vectors back together; do not rebuild them from URIs.

The host takes the workspace and editing surface from the issuing window's
caret, not from a supplied document or `set-buffer`. A fence or excerpt can
edit only its active occurrence. Background location resolution does not
count as visiting a file. A file alias does not authorize the real file;
a missing fence owner must still be missing under the same parent.

The writer checks every original range, including protected text removed by
trimming, then rechecks authority after before-change hooks. Adjacent edits
are checked against their combined outer boundaries. Cancelling a language
task also retires its outstanding edit plans.

Multiple ordinary buffers publish through one local transaction. A refused
plan publishes no hook edits or undo groups. Undo from any participating
buffer takes back the whole edit, or reports why it cannot without changing
any of them. The result is `#(EDITS FILES)`; no file is visited, created,
renamed, deleted or saved.

A reply can name 1,000 documents, independent of how many are open. At most
2,048 input edits are accepted, including no-ops. Deleted plus inserted
text is limited to 8,388,608 UTF-16 units (2,097,152 for a mapped write);
formatting and fence projection also limit row count and encoded size
before building replacements. The undo budget can refuse a smaller plan.
A raw write cannot parse a cold Markdown buffer to grant itself ordinary-file
authority. Interactive commands prepare the surface before requesting the edit.

An action's server command is separate authority. Only the originating
server can execute it, only if advertised, and only with the host's
confirmation from input typed after the prompt. Queued Scheme input and
typeahead cannot answer it. A command attached to an edit is not sent until
the edited documents have been sent on the same connection. A fence or
excerpt cannot authorize a server command.
An independent `workspace/applyEdit` request never acquires that consent.

### Brain journal

`(%brain-journal-visit DATE 'day)` resolves the date expression (for example
`"today"` or `"2026-03-01"`) in the local zone before the lookup. A skipped
civil date signals `user-error`. With `#f` and `'previous` or `'next`, it
navigates from the current journal entry. The request uses the configured Brain identity, reads at most
200 rows per page, and never creates an entry. It checks the originating
frame, tab, window and buffer before showing the result. An unsupported
journal or unavailable identity signals `user-error` without visiting a file.

### Paged views

`(view-stream-open owner spec)` captures a request in the selected frame.
`owner` is `(selected-frame)` (`#f` in a frameless runtime) or the live
`(current-buffer)`. The owner controls lifetime, not access: a spec must
pass the same backend, scope and process checks as the command. Image and
multiple-cursor replay cannot open a stream. At most 128 are open in one editor.

`#(directory route ordering query [anchor [exact?]])` takes an opaque
`resolve-directory-route` result for the same owner. `ordering` is `dired`
or `picker`; `query` is at most 4,096 UTF-16 units. `anchor` is a raw
entry name or `#f`; `exact?` starts the page at that name. A route pins its
directory snapshot on first read. Concurrent readers share initialization, not
cursor positions. Picker filtering can reuse that snapshot; Dired refresh
resolves a fresh one. The name is not an action capability.

`#(project-grep pattern)` searches the current project; it cannot specify
another search root. The nonblank pattern is at most 4,096 UTF-16 units.
Use `%project-grep-visit!` with the stream and the issued id and revision;
the editable display fields are not used to resolve the target.
`#(project-grep pattern editable)` explicitly requests complete, checked
matches for a local or SSH results buffer. `(%project-grep-edit-results! stream)`
publishes the retained rows and closes the stream. It accepts neither rows
returned to Scheme nor a read-only navigation stream as edit authority.

`#(compile command)` requires a local source buffer and the native compile
backend. The command is nonblank, NUL-free and at most 16,384 UTF-16 units.
Opening this request needs a suspending caller: it checks the local route and
working directory before returning the stream. The first pull starts the job in
that directory, using the existing environment rules. It does not replace
`*compilation*` or its error list.
Output data is `#("output" text newline?)`; fragments can be shorter than
a line. A slow reader receives `#("gap" discarded-UTF-16-units)` if the
bounded queue overflows. The last row reports `"exit"`, code or `#f`, signal
or `#f`, timeout, truncation, stdout completeness and error text or `#f`.
The interactive consumer preflights its output and parks its page reader
before it can retire a compilation. A replacement command and its environment
cannot execute until the old process group is confirmed stopped. Its handle
belongs to that exact request. Scrolling does not stop or drain the job.
Rerun uses the original checked directory handle.

The read-only `#(history)` request accepts the current widened source buffer.
It reads retained **undo tree metadata**, not version text or the journal.
Each node's data is `#(parent preferred-redo time current?)`, using `#f` for
an absent edge. `#(jobs)` reads listed job metadata only, for the current
buffer or the selected frame's public jobs. Its data is `#(name state kind
owner remote? foreground? elapsed-ms progress)`; owner is a kind/name pair
in a vector and progress is `#f` or `#(fraction count total message)`.
Neither request supplies an action handle. Changes to the tree or job
catalogue invalidate the corresponding read instead of silently shifting rows.

For the interactive reports, `#(history route page first)` seeks into the
retained tree's preorder index (zero-based). `route` is captured from the
source, tab and frame, not constructed from a buffer name. `#(history route
version version-or-#f time-or-#f writer-or-#f offset)` inspects one journal
version. Its text stays with the host for the preview; the returned metadata
is not permission to restore. Writer filtering requires owner support.
An attached frame negotiates `historyReadCancel` before inspecting a journal.
During replay or a pending write, closing a stream interrupts only its own
inspection, not the writer or a read on another frame or connection.
A shared journal restore separately requires `historyRestoreCancel`. Before
apply, quitting leaves source and journal unchanged. Once apply has started,
the frame reports the write's outcome even if the user pressed `C-g`.
`#(jobs anchor)` takes `#f` or a positive job id in the selected frame's
public catalogue. It starts at the anchor if retained, otherwise the first
row. An anchor cannot select an owner or authorize an output read or cancel.

`(view-stream-next stream limit ms)` waits on a cooperative editor thread.
It returns `#(rows continuation)`; use the continuation as the next stream,
or stop at `#f`. Each row is `#(id revision data)`. The id identifies the
row within its source; the revision identifies what it described. A displayed
filename or a mutable data vector is not a receipt for a visit or checkout.
Only one read may be pending. Both budgets must be positive exact integers;
the host clamps them to 64 rows and 4 ms of producer work per slice. The
time budget is not an I/O timeout. A page may be empty before EOF.
The host also caps the returned data at 32 KiB, conservatively charging three
bytes per UTF-16 unit plus scalar/vector overhead. A single oversized row is
refused rather than publishing a truncated name, id or revision.

`(view-stream-close! stream)` releases the cursor, including after EOF, and
is idempotent. Explicit close, owner death and transport loss discard pending
pages and stop the source. A source error terminates that stream without
returning a partial page. A different frame cannot read or close it. Selecting
another frame does not cancel a pending pull or redirect its reply; `C-g`
interrupts the foreground wait in the frame it was addressed to.

`(worktree-open root backend)` opens the local repository discovered for the
issuing window. A literal root must resolve to that repository; `git`, `jj`
and `auto` do not confer permission to run processes. The handle pins the
worktree and its administration directories. `(worktree-snapshot repo kind
filter)` returns a view stream, not text or a shell command. `status`, `log`,
`blame` and `diff` support only their backend's enumerated queries. False
selects the default where supported. Closing a snapshot cancels its own
children; `(worktree-close! repo)` also closes its outstanding snapshots.
Command entry points capture a narrower, single-use origin, kind and filter
before suspending. A publication must match that exact request.

A comparison command opens a `diff` stream with its issued origin. It
returns two pane roles (`snapshot`, `working`) or three (`ours`, `working`,
`theirs`). The working pane is the checked live buffer. Roles, source kind,
file and label describe the request; none authorizes a path lookup. Opening
the panes requires the exhausted stream and matching request, roles and
revision. Point, file and frame are checked again before the tab is shown.

`(worktree-apply! token operations consent)` requires a selection issued for
the current status row, a one-element vector (`stage` or `unstage`), and a
single-use consent receipt from `%worktree-confirm-apply!` for that exact
selection and operation. `#t`, typeahead and input from another frame do not
count. The device key that ran `git-status-stage` or `git-status-unstage` on
that row is itself the consent, and no question is asked. The call
rechecks the file, patch, repository and index; consent cannot bypass
replay or project policy. Git builds a candidate index under its normal
writer lock and only publishes it if verification succeeds.
No procedure accepts argv, an arbitrary patch, or an alternate index path.

`(visit-buffer-location buffer line [column [unit]])` places point in an
already live, widened buffer. It neither looks up a filename nor reopens a
killed buffer. Line and column are positive exact integers, counted from one
and clamped at the end. An omitted or false column means the line start.
The default unit counts characters; `screen`, `utf-16` and `byte` use the
same coordinates as `visit-location`. A checked diagnostic can use this
after resolving a file once, without a second pathname lookup.

## Running the contract

`node --test test/scheme-conformance.test.mts` runs the [numbered Scheme files](../test/scheme-conformance/) in both modes. A wrong value or exception fails a normal `check`. A marked difference that starts returning the R7RS result fails as **unexpectedly conforms**: update the test and this contract together. The `scheme*.test.mts` and `pool.test.mts` suites also exercise Edwin extensions, including the mode-specific differences above.

On another Scheme, put `test/scheme-conformance/` on the library search path and use it as the working directory. Load the numbered files in order in one interaction environment with `(scheme base)`, `case-lambda`, `char`, `cxr`, `inexact`, `lazy`, `read`, `write`, `load`, `repl` and `eval` imported. Allow `load` and `include-ci` to resolve `fixtures/` there. Inspect `conformance-passed`, `conformance-differed` and `conformance-failures`. On a fuller Scheme, “unexpectedly conforms” is useful evidence, not an implementation bug. This suite checks the profile; it is not an R7RS certification.
