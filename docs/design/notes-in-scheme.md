# Notes and second-brain commands in Scheme

Design for [row 13](../scheme-moves.md). Move editor policy, not the notes index,
second-brain credentials, process access or the shared-buffer owner. This is Markdown
and second-brain, not an Org major mode. The interfaces below are proposals.

**Since 2026-12-28** Edwin speaks to `second-brain`, which has documents and tags instead of nodes, held notes,
projected notes and tasks with revisions of their own. What was built is under
[Documents of second-brain](../steps.md#documents-of-second-brain-done); where this text differs, that one is right. The boundary
between Scheme and the host is as drawn here.

## Starting point

- [`notes.ts`](../../src/notes.ts) owns the date prompt/history, calendar shorthand,
  note-ID commands, template selection and expansion, dailies and `journal-today`.
  The date picker is a minibuffer read, not a calendar widget. `findId` searches
  open Markdown buffers on the chosen backend first, then the daemon index, native
  index or browser store. `makeFile` takes different paths locally and on edwind.
- [`notes-syntax.scm`](../../scm/notes-syntax.scm) already exports the Markdown
  grammar. [`server/notes.mts`](../../server/notes.mts) maintains the shared index;
  [`docs/standalone.md`](../standalone.md#native-coverage) documents the native
  index and local board fallback. A Markdown task keyword, a Workbench board
  task and a second-brain task must not be treated as the same record or revision.
- [`brain.ts`](../../src/brain.ts) owns node picking, links/backlinks, projection
  opening and held-note drafts, agenda/list display, and task capture/edit. A
  projected note follows its source path, after an existence check on the visit
  backend. A held note is a fileless Markdown draft keyed by node ID. The draft's
  opening revision is not advanced just by reopening it. `%brain-request` in
  [`brain.scm`](../../scm/brain.scm) already constructs literal CLI arguments.
- [`brain-status.ts`](../../src/brain-status.ts) is a native dashboard. It retains
  a failed section's rows, overlays writes, and reconciles each result. Agenda
  refresh separately compares text, task IDs and task revisions.
  edwind holds the key and passes the frame's requests on ([`server/brain.mts`](../../server/brain.mts)).

## Boundary

### Clock and files

- Reuse `(current-time)` (epoch seconds, [`src/scheme.ts`](../../src/scheme.ts)).
  Add a checked civil-time conversion: `(decode-wall-time INSTANT ZONE)` returns
  `#(YEAR MONTH DAY HOUR MINUTE SECOND OFFSET-MINUTES)`; `(encode-wall-time
  CIVIL ZONE DISAMBIGUATION)` returns epoch seconds or a typed invalid/gap/fold
  condition. Support `'local` and `'utc` first. The clock comes from the frame,
  not from the transport answering a Graph query. Keep the existing public
  `journal-day-string` milliseconds argument; convert it once at that boundary.
- Scheme owns date-only arithmetic, weekday and signed interval grammar, defaults,
  history, template `%<…>` formatting and the decision whether to emit a date or
  date-time. Internal date-only values are `#(YEAR MONTH DAY)`; optional hour and
  minute are separate, never a midnight instant. Preserve the current overflow
  of relative months/years and the shorthand `24:mm` rule: the civil day rolls
  forward and the stored time is `00:mm`, while ISO `T24:mm` is refused. Preserve
  explicitly entered task timestamps, including offsets (`brain.ts:whenOf`).
- Retain host services for UUID entropy, backend-scoped indexed ID lookup, path
  resolution and file I/O. Use one backend-bound create-if-absent operation for
  capture: input is resolved target plus initial text; result is `created(VISIT)
  | exists(VISIT) | error`. It must not replace an existing empty file. Opening
  a listed projection must not create it, even if it disappears after lookup.
  Scheme builds paths and text; the actual writer keeps path checks and the
  shared owner/OT save path. Return an open plan rather than selecting a window.
- Scheme may inspect or edit the accessible portion of the current logical
  buffer. Operations requiring whole-file front matter reject a narrowed or
  excerpt target rather than silently reaching through to the source. Normal
  inserts work within a fence excerpt; after a prompt validate the frame, window,
  buffer, restriction and marker before one undo transaction. Use buffer objects
  and stable IDs, never a display name to resolve an excerpt.

### second-brain sessions, queries and updates

Use an opaque session and typed records. Do not expose a caller-supplied URL,
credential, arbitrary CLI argument list, or arbitrary `server-eval-async` form.
A second-brain client signs in by default. Only the dedicated host environment
variable selects a narrow token instead. Selecting a backend does not select
a credential; Scheme, frame options and prompts cannot override this choice.

| Proposed operation | Contract |
|---|---|
| `brain-attach FRAME` | Acquire a session for the frame's already configured route. Return a route generation and capabilities (`read`, `task-write`, `held-note-write`, `watch`, supported query filters), or `unavailable`. No implicit connect, login or credential prompt. |
| `brain-detach SESSION` | Idempotently invalidate this generation, cancel reads, release task feed/poll leases. Never close the shared socket, sign out, kill drafts or erase undo. A new route or daemon epoch requires a new session. |
| `brain-query SESSION QUERY` | Cancellable future of typed `titles(text, kind?, limit)`, `node(ref)`, `agenda(from, days)` or `tasks(filter, limit, offset)`. Bounds are validated at the host; retain the existing 200-row task page. Return generation, records and continuation/exhaustion, not preformatted candidates or report text. Unsupported filters are explicit errors. |
| `brain-watch SESSION CALLBACK` | Optional scoped invalidation stream; coalesce notifications, deliver on the editor loop. Use host polling where there's no feed. Unsubscribe on view disposal/detach. An invalidation isn't a snapshot or a write acknowledgement. |
| `brain-mutate SESSION MUTATION` | Typed task-create, task-patch, held-note-create and held-note-patch. Update requires the captured ID and displayed/draft revision. Return typed success with canonical record/revision, conflict (current revision and authorized current value if available), refusal, or outcome unknown. |

- A node is `id`, `kind`, `title`, optional body, identifiers, tags, trust,
  revision, typed fields and links `(relation, target-id, target-kind, title)`.
  Model a held note and a projected note explicitly. A task adds number (legacy
  integer or UTC creation stamp), editable fields, and optional agenda placement
  (`why`, `day`). Titles are summaries: [`brain.ts`](../../src/brain.ts) does not
  have revisions for `BrainRow`; only a fetched record or task row can authorize
  a write. Revisions are per record, not a total order or a query snapshot ID.
- Channel errors include cancelled, disconnected, unavailable, invalid request,
  not found, refused, conflict and unknown write outcome. Reuse the evaluator's
  cancellable future/wait mechanism in both execution modes: no Promise as a
  Scheme value. Stop work on cancel if possible and always drop late publication.
  CLI searches already pass a stop callback. Today ordinary daemon `sync.call`
  has no second-brain-specific caller cancellation: `server/brain.mts:install` only
  drops the feed subscription on client disconnect. Add scoped read cancellation
  or drop the reply locally until the daemon can abort per-request HTTP.
- Cancelling or disconnecting from a dispatched write says nothing about commit.
  After an ambiguous outcome keep the draft, invalidate/freeze the affected row,
  and require a fresh read before another write. No automatic replay, credential
  fallback or retry. A timeout before a known dispatch is distinct from a timeout
  after dispatch. Only confirmed success updates a draft's base revision; a typed
  conflict does not change it.
- Use existing availability and credential rules: `brain.ts:request/useCli`,
  `brain.scm:%brain-request` and `server/brain.mts:BrainClient`. Keep credential
  reads, output bounds, redaction, process kill/timeout, auth commands and daemon
  HTTP in the host. Put `base_revision`/`expect_revision` in the typed operation;
  the backend still enforces the task merge or note CAS. Do not replace those
  server checks with a fetch-then-write comparison in Scheme.

### Displayed revisions and stale rows

1. A picker/refresh has a scope, route generation and request serial. Install
   only the latest reply for that scope and live buffer/window. Deduplicate pages
   by ID; with offset paging there is no consistent cross-page snapshot. Do not
   combine pages from different backends or identities. Match a selection by ID
   (by ID plus placement for duplicate agenda rows), not label or index. If a
   selected row vanishes, clear it; RET must not accept its replacement. A typed
   literal lookup is a separate action. A title hit opens through a fresh node read.
2. Publish text and row metadata together. A row is `(session-generation, id,
   revision-or-#f, placement, freshness)`. Each window reanchors its own point
   and start; don't overwrite a sibling's positions with the selected window's.
   Keep the last good rows on error, visibly stale and read-only for mutations.
   Stale rows may be opened by stable ID after a fresh read, never automatically
   promoted to a new revision for an in-progress edit. Read-only report buffers
   gain no user undo history from refreshes.
3. Capture the displayed ID and revision **before** the prompt/await. If refresh
   removes the row or switches session, refuse; if it supersedes its revision,
   require review or submit the original base to backend conflict/merge policy.
   Never re-read point or swap in a fresh base just before submitting. Send only
   edited fields (tags as add/remove deltas). A draft keeps its own opened base;
   reopening it never overwrites text. Save marks only the sent text clean; local
   edits made while waiting remain dirty.
4. A pending task overlay is not a writable snapshot. Allow one outstanding
   mutation per ID; don't let older queries erase it. On confirmed success,
   reconcile against the acknowledged revision and refresh authoritative agenda
   placement. On conflict/unknown outcome preserve the draft and refresh; undo of
   a second-brain update is a new revision-checked mutation, not editor text undo. Held
   note conflicts show the current body separately. Projection saves remain file
   saves under file/OT revisions, never second-brain held-note writes.
5. The task draft as shipped leaves two of these open. After a typed conflict
   the next save sends the draft against the revision it was opened at, and the
   backend's merge decides; it does not stop for review. A lost `done` on a task
   that repeats reads as a conflict when the next save checks it, as second-brain has
   moved the task on to its next date; the draft is kept. A state sent from the
   draft of a task that repeats is refused once the agenda shows the task at a
   later revision; with the agenda stale or not showing it, nothing checks this.

## Deployment and ownership

| Runtime | Routing and lifecycle |
|---|---|
| Standalone desktop | Plain notes, date and journal commands must work without second-brain or edwind. second-brain CLI is local (`brain-program`, optional fixed argv) and serves every view and write. While a view is visible use scoped follow/poll; cancelling a command must not switch buffers later. |
| Attached desktop | Defaults to the same desktop CLI. `brain-program = #f` selects the daemon route; only failure to start the default executable can trigger the existing legacy fallback, not refusal or timeout. Projected source paths and the default notes index still use edwind; keep the explicit local Markdown-ID fallback. A socket drop invalidates the daemon generation, not a still-valid local CLI session. |
| Browser and Workbench | A browser has no local second-brain CLI. The attached frame uses edwind's configured second-brain roles and task feed. Browser-local Markdown editing remains independent. Workbench cards are Edwin frames; use the embedding host's `open-page` callback for a Workbench page, not a new server command. The repo's browser analog is `console/index.html` (`Ed.bootServed` over `/edit`). Dispose per-frame work on card removal, but refcount the underlying subscription if several frames share it. Offline cards may keep a stale view and local drafts; neither can silently change backend. |

Frame attachment is already host-owned: [`src/sync.ts`](../../src/sync.ts)
`start`, `onClose`, `close` manage transport; `started` is not `online`.
`brain-attach`/`brain-detach` acquire/release a *feature lease*, not new transport
commands or a second-brain login. This proposal adds no operation to attach a
file to a node or convert a projected note to a held note.

Move command definitions, prompts, templates, node/link labels, backlinks
following policy, agenda grouping and draft/section workflow into Scheme.
Keep index workers, Markdown structural scanning/fence maps, renderer/face
installation, the supported save hooks, file/process/HTTP authority, daemon
projection and session transport in the host. The host can return bounded facts
and install a bulk report; it must not assemble the picker or dashboard.

## Delivery

Each PR deletes the command implementation it replaces. Run both evaluators.
Measure open/accept/refresh separately at the keystroke boundary; keep bounded
batching and stop any migration with a previously sub-16 ms step above 16 ms.

| PR | Acceptance test |
|---|---|
| 1. Civil time and date prompt | Freeze frame time at a leap day and run relative/weekday, invalid dates, DST, `24:mm`, empty/default and C-g cases. Date insertion in a narrowed fence excerpt changes only accessible text, is one undo group, leaves the sibling view valid, and refuses read-only. |
| 2. Journal, dailies, templates and local IDs | Two frames race capture at one path, including an existing empty file. One creation at most; no overwritten text. Open unsaved ID wins over the index; journal opens in standalone and attached backends. Whole-file ID writes from excerpts are refused. |
| 3. Typed sessions, read-only nodes, links and backlinks | Deliver an old picker result after a newer query, C-g and frame detach; none may publish, choose row zero or display a buffer. Cover native CLI, edwind, and a Workbench embed fixture with two cards and one closed. A disappearing projection is not recreated. |
| 4. Held-note drafts and saves | Two frames edit the same held note; stale save exposes current text without replacing local edits. Simulate a lost reply after commit; the operation isn't replayed. A normal projected file uses the original file save route. |
| 5. Agenda, open tasks and capture/edit | Page across 200 rows with a duplicate and a revision-only change. Retain the same row per window; use the displayed revision for field and recurring-state changes. A refresh error blocks mutation; capture handoff preserves its draft on conflict. |
| 6. Native dashboard and reconciliation | One section fails while another refreshes; stale rows cannot be changed and late reads cannot overwrite a pending write. Confirmed rows update by revision; undo refuses when a newer edit intervened. Close/reopen two views without a leaked feed. Delivered as test/brain-status.test.mts, with commands, keys and lines in Scheme. The dashboard has no feed or poll (it reads on open and `g`), so the leak tested is its reads, stopped when it is killed. Its task changes go through the agenda's (one task being changed at a time, a lost answer never sent again and no change until the view is read again). Its body saves go through `saveHeld` (a held note's draft, or a task's text against the revision it was read at, refused when second-brain's text changed since), `a` through the task draft and `n` through a held note's draft, each with the one lost-write rule: not sent again, checked by the next save, and an add made again only after a fresh yes. With this the notes group's delivery rows are all done. |

## Open questions

| Question | Recommendation |
|---|---|
| Which zone for an attached frame? | Start with the frame's local zone, as `Notes.now` does. Explicit offsets and UTC identifiers are not reinterpreted. Add named zones only for a stated multi-user requirement. |
| How exact is task paging? | Retain bounded offset paging and stable IDs. Advertise snapshot/cursor support only when every participating backend can honor it; refresh rather than fake a snapshot. |
| Can an old dashboard row still perform a field-disjoint merge? | Freeze failed sections. For a live edit already submitted with its reviewed base, preserve second-brain's merge semantics; never silently upgrade the base or re-run a recurring action. |
| Is `notes-board-request` the new typed interface? | No. Keep compatibility for the existing notes board; it accepts endpoint names and JSON array arguments, not typed second-brain records or revision tokens. Move only shared grammar and view policy for row 13. |
| Should Workbench set a second-brain identity or manage the daemon from Scheme? | No. Keep grants and routing in the host; expose capability changes and lease disposal only. Test the actual embedding contract downstream alongside the in-repo console/edwind test. |
