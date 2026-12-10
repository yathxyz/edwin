# Interfaces before the next Scheme moves

Proposed order after the [small local-policy round](../scheme-moves.md). Land each
interface with host-side tests, then move one command family and delete its old
policy. Names below are proposed. Costs are bounds or targets, not measurements.

Use opaque handles for ownership and revisions; ordinary Scheme records for data.
Text ranges are one-based, half-open UTF-16 gaps. A command that pauses keeps its
original frame, window, buffer, point (for key reads) and occurrence. It cannot
reacquire them by name. Validate again at commit, after hooks and before writes.
Cancellation leaves the next live key queued. Distinguish stale, refused,
exhausted and unknown-after-dispatch; never silently retry a write.

## 1. Fields and screen lines

`buffer-field-span TARGET POSITION AFFINITY` → `#(BEG END FIELD)`. Validate the
live buffer, revision, restriction and occurrence and that a marker belongs to
that buffer. Return the contiguous field (including an unpropertized field),
clipped to the accessible occurrence. At a field boundary the caller requests
the left or right side explicitly. Use the existing text-property span index:
O(log runs) plus adjacent equal runs if any; no per-character probe.

`window-text-row TARGET POSITION OFFSET KIND BUDGET [CURSOR]` → a row record
with start, content end and next row gap, or a revision-bound continuation.
`KIND` is physical or screen. Validate the window, buffer, projection and
layout generation (width, font, tabs, wrapping and folds). Count screen rows
through the same layout as painting, including offscreen rows; do not loop
on `window-visible-line-ranges`, which reports only drawn spans. Return whole
grapheme/CRLF gaps. Use the row index on a hit (O(log rows)); for uncached rows
cap layout work and target at most 2 ms of synchronous work per call. Continue
on the editor thread without applying point until the requested row is known.

Unlocks: field-aware `C-a`/`C-e` and their visual-line remappings, including
numeric arguments in either direction. A later patch can use rows for vertical
motion; the renderer and window-local goal column stay native until that patch
has a caller. Test prompt fields, wraps beyond the viewport, folds, a narrowed
quoted fence on both surfaces, and two windows with different widths.

## 2. Layout and buffer lifecycle

`frame-layout FRAME LIMIT` → a versioned tree (tabs, splits, buffer handles,
points, starts and selection). `frame-layout-apply! TOKEN PLAN` checks frame
and live window identities, buffer revisions for saved positions, dedication,
and the complete bounded tree before one swap and one layout notification.
O(tabs + windows); refuse excess before building windows, never open a file here.

`buffer-lifecycle-prepare BUFFER OP OPTIONS` → a typed plan for rename, close,
save, revert or a visit on an already resolved backend. `buffer-lifecycle-commit!
PLAN DECISION` rechecks identity, dirty generation, permissions, path and disk
receipt; a confirmation authorizes only the described change. Validation is
O(affected buffers); reads, hashing and serialization are O(bytes), off the key
path. No guessed file, save retry, or restoring an excerpt by its display name.

Unlocks: winner undo/redo, tab new/undo, saved layout selection and restoration,
then buffer rename, close and save/revert prompts. Keep recovery, undo storage
and file access native. Test a layout whose selected buffer is killed during a
prompt and a save whose bytes or pathname change before consent is used.

## 3. Directory, process and history views

`view-stream-open OWNER SPEC`, `view-stream-next STREAM LIMIT MS`, and
`view-stream-close! STREAM` share lifetime, not authority. `SPEC` is a typed
listing on a resolved directory, a project grep or compile job on an approved
backend, or a read-only history/jobs query. Validate scope, frame, route and
query limits at open. Page rows with stable IDs, revisions and a continuation;
drop late replies on close, and stop the process tree when the owner cancels it.
Apply caller-independent byte and row caps per page. Local paging is O(rows +
returned bytes), bounded per input turn; filesystem, process and journal I/O
run off the key path. Do not fetch a whole log to display one page.

Unlocks: path picker/listing policy around Dired (its commands already use
Scheme), project grep and compilation controls, undo/history and job reports.
Keep shell execution/grants and history checkout native. Defer editable grep
publication until round 4. Test disconnect during a page and a stale row whose
file path or history slot is reused.

## 4. LSP documents and multi-buffer writes

`document-ref TARGET [POSITION]` → a pinned document/position with server
generation, source revision and projection map. Use indexed lookups, no text
copy. `language-request DOCUMENT KIND ARGS` validates ready session, advertised
capability, document incarnation and request bounds; return a typed cancellable
reply. Decode at most one bounded result page per input turn.

`document-edits-apply! DOCUMENTS PLANS` checks all revisions, overlaps, protected
text, projected boundaries and workspace permissions before the first splice.
Check again after hooks; use the existing checked mapped writer for one body.
For multiple sources require a transaction from the owning backend or refuse
before writing. Validation is O(documents + edits + changed bytes) for sorted
plans, with explicit caps. Parsing and server I/O stay off the key path.

Unlocks: Eglot/xref navigation, workspace symbols and Flymake lists first;
rename, code actions and editable grep only after checked publication can be
proved. Test a delayed reply on a reopened fence and a stale second file in a
multi-file action; refusal must publish no edit or undo group in any file.

## 5. Version control

`worktree-open ROOT BACKEND` → a repository handle from the existing resolver.
`worktree-snapshot REPO KIND FILTER` opens a round-3 stream of typed status,
log, blame or diff records with revision tokens for HEAD/index/working inputs.
`worktree-apply! TOKEN OPERATIONS CONSENT` accepts only enumerated operations
and verifies repository identity, path, captured patch/context and current
revision at the operation boundary. No raw argv; never promise rollback for a
backend that cannot provide it. Snapshot work scales with the requested rows
and patch bytes; submit only a bounded plan, with all VCS I/O off the key path.

Unlocks: Git/JJ status, blame, log and compare views, then hunk staging and
unstaging. Keep conflict writers, commit execution and destructive grants in
the host. Test an index change between rendering a hunk and accepting it.

## 6. Notes and Brain

Use the [notes contract](notes-in-scheme.md): `decode-wall-time INSTANT ZONE`
and `encode-wall-time CIVIL ZONE DISAMBIGUATION` validate a civil value and DST
fold/gap policy in bounded local work (no network). `brain-attach FRAME` and
`brain-detach SESSION` bind and release the configured route and generation;
local handle work is constant apart from cancelling its live requests.
`brain-query SESSION QUERY` returns capped pages; `brain-mutate SESSION
MUTATION` validates capabilities, record ID and displayed revision and delegates
compare-and-set to the owner. Work is one bounded reply/record per call plus
asynchronous backend I/O. No exposed credentials or raw CLI or daemon eval.

Unlocks: date picker, dailies and journal first, then node/link lookups, agenda
and task commands. Keep held drafts and reports on the revision they displayed;
test route replacement during refresh in standalone, edwind and Workbench.
Wait for the notes owner before starting this round.

## 7. Agent and other owned sessions

`session-view-open OWNER KIND ID` and `session-view-next SESSION LIMIT MS`
return typed rows/events with incarnation and sequence, reusing round 3.
`session-action! SESSION EXPECTED ACTION` validates ownership, current turn or
pause identity and the grant for that action before sending. Bound page work by
rows and bytes; action validation is constant apart from bounded payload checks,
with asynchronous transport. Close releases subscriptions without ending an
agent or resuming an evaluation. Render and paint in the host.

Unlocks: agent list, transcript and draft views first; then actions against a
specific turn. The same lifetime pattern can support debugger frame lists;
resume/restart, agent prompts and network grants stay native until their
capabilities can be represented. Test a reused session ID and an out-of-order
reply. Do not treat modal input, clipboard permissions, or a worker callback
as ordinary command policy: keep replay and input scheduling in the host.
