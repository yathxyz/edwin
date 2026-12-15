# AI chat and agent sessions in Scheme

Design for [row 21](../scheme-moves.md). Move command policy and transcript
presentation. Do not move the hub transport, credentials, the event stream,
cancellation, permission answers or process control. Tests use synthetic
sessions and mock agents only. The interfaces below are proposals.

## Starting point

- **Hub sessions.** [`agent-sessions.ts`](../../src/agent-sessions.ts) (list,
  open, start, cancel, remove), [`agent-transcript.ts`](../../src/agent-transcript.ts)
  (folds, `] ]`/`[ [`, tool locations, diffs, recall, touch) and
  [`agent-prompts.ts`](../../src/agent-prompts.ts) (drafts, send, quick prompt,
  answer, mode, config, revive, targets, attachments, named prompts) are
  frame commands. Each calls `Ed.agentSessions.rpc`, which goes to edwind
  (`Ed.sync.call`) or to the in-process `H.localAgentSessions`.
  [`agent-session-owner.mts`](../../server/agent-session-owner.mts) holds the
  registry, journal replay and Markdown rendering, and
  [`agent-prompt-owner.mts`](../../server/agent-prompt-owner.mts) holds drafts
  and the delivery ledger. Edwind ([`server/agent-sessions.mts`](../../server/agent-sessions.mts),
  [`server/agent-prompts.mts`](../../server/agent-prompts.mts)) and native Edwin
  ([`native/js/agent-hub-runtime.mts`](../../native/js/agent-hub-runtime.mts))
  both use these two owners. Host pages such as Workbench call the same
  commands directly through `Ed.agentSessions.rpc` with raw `sid` and
  displayed `epoch` ([steps.md](../steps.md), "Host-page commands and touch").
  That includes `agent-session-prompt`, which delivers text with no draft
  and no view.
- **Session state.** `AgentSessionOwner.follow` reads the hub's SSE registry.
  Each reconnect brings an authoritative snapshot. `replay` pulls
  `sessions/SID/events?since=HEAD` into a `Transcript` and renders it to one
  shared read-only buffer, `*Agent: SID*`. Spans travel in the
  `agentSession` buffer locals. The incarnation is the hub's `createdAt`
  (`epoch`) and the serial is the journal `seq`/`head`. Fold choices are
  frame-local (`presentations`, kept per epoch). The steering state
  (`agentState`) is republished with each metadata change.
- **Drafts.** A draft is a durable Markdown buffer, `*Agent Prompt: ID*`, plus
  a JSON ledger in the private prompt store. Edwind keeps the store in
  `auth.agent.promptStore`; native Edwin keeps it in
  `agent-hub-<sha256(url)>` under the state directory and refuses a directory
  with group or other access. The ledger records `targets`, `acknowledged`,
  `possiblySent` and `intents`, each with a `submissionId`. Before sending,
  `synced` waits for edwind's ack, and `sending` blocks a second concurrent
  send. Each tab keeps the window configuration it restores (`windows`).
- **Plain chat and gptel.** [`ai.ts`](../../src/ai.ts) defines `ai-chat`,
  `ai-chat-open`, `ai-chat-export` and `ai-chat-import-pi` over
  `ai-chat-*-view` in [`server/ai-chat.mts`](../../server/ai-chat.mts). It also
  defines the browser gptel backends, keys and preset/backend/model commands.
  `ai-chat-send`, `gptel-send`, `ai-agent`, external drivers and
  `ai-chat-close-session` are already Scheme `(:where 'server)` commands in
  [`gptel.scm`](../../scm/gptel.scm) and [`ai-agent.scm`](../../scm/ai-agent.scm),
  over the host session log ([`ai-session.mts`](../../server/ai-session.mts)).
  pi ([`pi.scm`](../../scm/pi.scm), [`server/agent.mts`](../../server/agent.mts))
  and external ACP peers ([`ai-acp-pipe.mts`](../../server/ai-acp-pipe.mts))
  keep their frame-owned reviews (`threads.askReview`) and are out of scope.
- **Credentials.** The hub accepts only `agentHub.tokenFile`, a bearer token
  of 64 hex digits (`AgentSessionOwner.token`). It is protected from editor
  reads (`AgentAuthority`, `protectAgentCredential`) and redacted from
  inbound JSON and diagnostics. It is selected by `edit.json`. There is no
  sign-in path.

## Boundary

**Scheme** gets the command definitions and their prompts and completion
labels, the session-list layout and grouping (waiting first, exited toggle),
transcript fold and prompt navigation, location and diff pickers, the diff
report layout, the draft workflow (compose, open, abandon, preview layout,
named prompts, restoring the window configuration), mode and config pickers,
key bindings, and the choice of which displayed session a command addresses.
For chat, `ai-chat*` and the browser gptel commands become Scheme definitions
over the existing session primitives.

**The host** keeps HTTP/SSE, the token and redaction, journal reads, Markdown
rendering and span computation (bounded and cached in `Transcript`), shared
buffer publication, the delivery ledger and receipts, attachment authority
checks, permission and elicitation answers, cancel/remove/revive dispatch,
browser touch gestures (row 24) and job control.

Scheme receives bounded plain data: strings of at most 256 UTF-16 units with
controls blanked, integers, booleans, symbols and opaque handles. It never
receives sids as authority, request options, URLs to open, or credentials.

| Proposed operation | Contract |
|---|---|
| `agent-view BUFFER` | `#(VIEW SID EPOCH HEAD SERIAL STATE STEERABLE? OBSERVED? PENDING-COUNT)` or `#f`. VIEW is single-connection and bound to (writer, frame, buffer incarnation, sid, epoch). The SID string is a label only. |
| `agent-spans VIEW FROM COUNT` | At most 64 records `#(ID SEQ KIND START END FOLD-START FOLD-END FOLDED? RECALLABLE? N-LOCATIONS N-DIFFS)`, plus the SERIAL they belong to and a continuation. A newer SERIAL makes the old page stale. |
| `agent-rows LIST FROM COUNT` | At most 64 session-list rows: label cells as `listColumns` caps them, waiting, state, and a ROW handle bound to the displayed epoch. Observed rows carry no steering handle. |
| `agent-act HANDLE ACTION ARG` | A cancellable future (the notes design's wait mechanism, never a Promise). ACTION is one of `cancel`, `remove`, `revive`, `mode`, `config`, `recall`, `visit-location`, `diff`. ARG is an index into a host-issued offer list, never a free id. The result is `#(accepted RECEIPT)`, `refused`, `stale`, `not-owner`, `cancelled` or `unknown-outcome`. The host derives sid and epoch from HANDLE. |
| `agent-answer VIEW` | Opens the host review for the oldest pending request in that view and returns `answered`, `declined`, `stale` or `none`. Scheme cannot pass an outcome. |
| `agent-draft TARGET-HANDLE` / `agent-draft-send DRAFT` | Opens or creates a durable draft for a target from a displayed row or view. Send returns `#(SENT REMAINING POSSIBLY-SENT)` receipts and requires fresh typed input (below). |
| `agent-watch VIEW CALLBACK` | A coalesced `(EPOCH HEAD SERIAL)` notification on the editor loop. Disposed with the view, on detach and on frame close. An invalidation is not a snapshot. |

`requireIdempotency` must be true on every route. Today edwind passes `false`
(`server/agent-prompts.mts:installPrompts`) and native Edwin passes `true`.

## Authority rules

| Rule | Today | Host enforcement |
|---|---|---|
| Neither transcript text nor Scheme answers a permission or elicitation | `agent-session-answer` is Scheme-callable and picks the option with `Ed.readMini`, which has no fresh-input mode, so macro replay can drive it. `requestKey` is a content hash that `agent-session-request` hands back, not authority. The server checks neither the client nor how the answer was entered. | Reuse the `lifecycle-review` shape (`threads.mts:lifecycleReview`, `sync.ts` ask handler). The host mints a receipt for one (writer, frame, sid, epoch, req, requestKey) and renders the request itself. Options are read with `readChar` digit choices and `freshInputOnly`. The server accepts an outcome only with that receipt and from that connection. Transcript text stays structural and never yields a target. |
| End, restart or steer only what is displayed | `targetOrRead` takes a Scheme-supplied SID that nothing displays and uses the current epoch from `agent-session-list`. So `(agent-session-quick-prompt TEXT SID)`, `-mode`, `-config` and `-revive` can address a session and incarnation that no one saw. The server command `agent-session-prompt` delivers text to any raw sid and epoch. | Scheme actions take a VIEW or ROW handle only, and the host refuses a raw sid from Scheme. Remove and revive confirmations use fresh input. The raw-sid server commands stay a host-page API (trusted page JS, never bound into Scheme), owner-checked per writer. |
| A replaced session (same sid, new `createdAt`) receives nothing meant for the old one | Guarded hub routes carry `epoch` and fail with 409 `stale`. `revive` is unguarded (comment in `installAgentSessionCommands`). Legacy delivery on edwind has no receipt route. | Every handle carries the epoch. The host rechecks it against the registry before dispatch and the hub rechecks it at dispatch. Revive needs an epoch-guarded hub route; until the hub has one, revive is refused. Delivery is idempotent only (`deliverIdempotent`). |
| One client neither reads nor steers another client's session | Server commands ignore the client (`install` passes `_c`). `*Agent: SID*` buffers, drafts, `ai-chat-view-list` and `ai-chat-reopen-view` are daemon-wide, and `notify` sends pending-request titles to every frame. `editor-job-cancel` cancels any listed job. | The owner is the daemon-issued writer (`Client.cid`). It survives a resume, and `writer_replaced` retires the old connection. Sessions started through Edwin, their drafts, transcript buffers (named per owner) and chat views record that owner. Other writers get `not-owner` and are not notified. CLI connections never steer. |
| Cancel works while Scheme runs or is redefined | Cancel is a TS command bound in the transcript map. | Cancel dispatch stays host code (`agent-act` → `epochs/E/cancel`, `editor-job-cancel` scoped to its owner). `list-jobs c` and `C-g` reach it without calling user Scheme. The Scheme command is only a wrapper. A direct-mode loop that monopolises the frame thread cannot be interrupted mid-allocation (row 23), so the frame cannot dispatch while it spins. When attached, the owner can still cancel from another connection, and the hub's own timeout still applies. Standalone has one process: `C-g` between generator steps works, but a spinning direct-mode loop blocks cancel until it returns. |

Credentials follow the notes design. A Brain or model client signs in by
default. A narrow token is selected only by a new, dedicated host environment
variable, which does not exist yet. Today `edit.json` selects `tokenFile`
and there is no sign-in path (PR 0). Scheme, frame options and prompts cannot
select or see either credential.

## Event stream

1. **Order.** The registry is ordered by SSE arrival, and a reconnect is a full
   snapshot. Each transcript is ordered by journal `seq` within one epoch.
   `Transcript.apply` resets on a new epoch or `reset`, and `EpochDisagreement`
   backs off after three mismatching reads. Scheme sees only rendered state
   tagged `(EPOCH, HEAD, SERIAL)`. SERIAL increments on each publication, so
   it orders publications, not events.
2. **Bounds.** Keep the existing limits: SSE events of 1 MiB, replies of
   32 MiB, 4 concurrent journal reads with up to 64 waiters, 32,768 retained
   events, and 1 Mi units rendered per event. `publishView` applies patches in
   chunks of 65,536 units and yields between them. `agent-spans` pages
   replace the full span list that each `sendMeta` now carries. That list is
   O(events) per update and is JSON-compared in `H.bufferMeta`.
3. **Backpressure.** Publication is pull-based. `replay` coalesces through the
   `replaying` map: a burst of registry events runs one read loop per
   session until it reaches the registry head. `agent-watch` delivers at most one
   pending notification per view per editor turn. When Scheme falls behind it
   skips serials; it does not queue them.
4. **Late events.** After cancel, the hub's journal records what happened.
   Nothing is synthesised locally. After a detach, frame close or killed view
   (`killed`, the `views` map identity and `valid()`), later reads are dropped
   before they publish. A handle from a retired view returns `stale`. A
   pending `agent-act` future that is cancelled after dispatch returns
   `unknown-outcome`, never a retry.
5. **Consistency.** The frame installs metadata only when `ver === b.sver`
   (`agent-transcript.ts:install`). The host applies a `TranscriptPatch` only
   when `previousHead`/`previousEpoch` match, and otherwise falls back to a
   diff. A Scheme redraw (folds, point after navigation) reads spans with
   the current SERIAL. If SERIAL changed between page reads, it restarts from
   page 0. Fold choices are keyed by span id and dropped on a new epoch.

## Drafts

- An unsent prompt lives only in the host prompt store. A Scheme buffer
  holds no copy. Text and attachments survive reload, frame close,
  reattachment and daemon restart (`agent-prompt-open` reopens a killed
  draft). Window configurations and fold choices are per tab and are lost
  on reload.
- A draft records the owner, its targets with epochs, and its
  acknowledged, possibly-sent and pending intents. After a restart, a pending
  intent is resolved by its hub receipt (`prompt_receipts/SUBMISSION`) before
  any other target is tried. A possibly-sent target is never retried.
- Each target enters a draft through a host-issued ROW or VIEW handle, or
  through a host target review that uses fresh input. `agent-prompt-targets`
  no longer accepts Scheme strings. A target whose epoch has changed is kept
  but refused at send with `stale`. The user must retarget it explicitly.
- Two frames of one owner editing one draft share one buffer through OT, as
  they do now. Send snapshots the flushed text (`snapshot`), and `sending`
  refuses a second send or edit while one is in flight. The other frame's
  view gets the ledger update through `updateMeta`. A send from a frame whose
  input generation moved on (`draftOrigin.live`) does nothing. Another
  writer's draft is `not-owner`.

## Deployment and ownership

| Runtime | Routing and lifecycle |
|---|---|
| Standalone desktop | `installStandaloneAgentHub` runs both owners in process. The owner is the local editor; one writer. Plain chat and gptel use `H.localAi`. Same Scheme commands; handles never leave the process. |
| Attached desktop | Edwind owns the hub connection, the store and the chat logs. `caps.agentHub.steer` gates steering. Handles are per connection; a reconnect re-issues them, and `writer_replaced` retires the old ones. Brain sign-in or the token is the daemon's own. |
| Browser and Workbench | Workbench cards are browser frames attached to edwind (`console/index.html`, `Ed.bootServed`) and follow the attached rules. Each card is its own frame, so it gets its own handles and drafts view. Closing a card disposes its watches, not the draft. A browser without edwind has no hub. Its gptel backends (`window.claude`, `mcp`, stored keys) stay page-host code, and only command definitions move. |

## Delivery

Each PR deletes the TypeScript it replaces and runs under both evaluators
(direct and generator). Measure at the keystroke: open, fold toggle, `] ]`,
list redraw, RET on a row, compose, and send to receipt. Measure each on a
synthetic transcript of 32,768 events. Stop a move that pushes a previously
sub-16 ms step above 16 ms. Every test uses `test/fake-agent-hub.mts`,
synthetic sessions and mock ACP agents only.

| PR | Acceptance test |
|---|---|
| 0. Sign-in by default (host only; deletes nothing) | Without the variable, `tokenFile` is never opened and steering reports that sign-in is needed; with it, the fake hub accepts the token. No frame option or Scheme call selects either path. The token appears in no view, span, row, receipt or error. |
| 1. Ownership and handles (host only; deletes nothing) | Writers A and B attach. B lists, opens, drafts, answers or cancels A's session or job and gets `not-owner`, with no notification for B. A resume keeps A's handles. `writer_replaced` makes the old connection's handles `stale`. CLI steering is refused. B's host-page `agent-session-prompt` or `-permission` naming A's sid is refused. |
| 2. Fresh-input answers and guarded actions | Delete the `readMini` answer path from `agent-prompts.ts`. Scheme calls `agent-session-answer`, then replays the keys as a keyboard macro: nothing is answered. A receipt presented by another connection is refused. A permission rewritten after display (new `requestKey`) is refused. Replacing the sid with a new `createdAt` between view and act gives `stale` for cancel, remove, mode, config, revive and send. Revive without a hub guard is refused. Edwind refuses legacy delivery. |
| 3. Transcript folds and navigation | `agent-view`, `agent-spans` and `agent-watch`. TAB, `] ]`, `[ [`, open/close all, and the location and diff pickers move to Scheme. Delete their CMDs from `agent-transcript.ts`; the touch code stays. Append 500 events during a fold redraw: the stale page restarts and no fold lands on the wrong span. A new epoch drops the fold choices. A redefined `RET` passing another span's location index or another view's handle is refused. Text inside an agent message containing a heading, fence or path yields no target. |
| 4. Session list | `agent-rows` and the list commands and keys move to Scheme; delete those parts of `agent-sessions.ts`. Exited toggle and waiting-first order. RET on an observed row opens it read-only. A row whose session was replaced opens only the new epoch after an explicit refresh. A redefined `RET` that passes another row's handle, or a sid string, is refused. |
| 5. Drafts and send | Compose, open, abandon, preview, targets, attach and named prompts move to Scheme. Two frames of one owner edit one draft. Send from one; the other's concurrent edit is refused or stays dirty. A lost reply after dispatch leaves the target possibly-sent, and a restart resolves it by receipt with no resend. A Scheme `(agent-prompt-send ID)` without fresh input does not deliver. Rebinding `R` to recall into a draft targeting another view, or a Scheme sid in `agent-prompt-targets`, is refused. Delivered without rows 0 and 1, so no two-owner case: `scm/agent-prompts.scm` over `agent-draft`, `agent-draft-send` and their kin; a device key that starts the send command in the draft (or a device RET ending a quick prompt) sends at once, any other start asks a fresh y naming the destinations, and the owner refuses the send when the text or destinations differ from what was confirmed. |
| 6. Steering and cancel | Quick prompt, mode, config, remove, revive and cancel commands. Redefine `agent-session-cancel` and rebind `c` to a looping procedure: cancel from `list-jobs`, and from a second connection of the same writer, still reaches the hub. A late journal event after cancel or frame close publishes nothing into the closed view. Delivered without rows 0 and 1: `scm/agent-sessions.scm` over `agent-offers`, `agent-act` and `agent-quick-prompt`, taking view or row handles and offer indices only; a device key on the view or row acts at once, any other start asks a fresh y naming the session and choice, remove always asks, and revive stays refused. A running turn is an `Ed.jobs` job (`Agent turn SID`) the owner ends with the turn, the view or itself; its cancel, from any frame's `list-jobs`, posts the guarded cancel, and shutting jobs down cancels nothing. "Same writer" waits for row 1. |
| 7. Plain chat and browser gptel commands | Move the `ai-chat*` and gptel command definitions from `ai.ts` into Scheme over the existing `ai-chat-*-view` commands and page adapters. B cannot list, reopen or export A's chat. Close a frame mid-stream: the turn continues for its owner and no other frame receives it. No API key passes through Scheme (browser `gptel-set-api-key` remains host UI). Delivered without rows 0 and 1, so no two-owner case: `scm/ai-commands.scm` (after the native snapshot) holds the commands over `%ai-chat-listing` (one listing of at most 1024, paged 64 at a time by `%ai-chat-views`), `%ai-chat-show`, `%ai-chat-export`, `%gptel-page-send`, `%gptel-page-abort`, `%gptel-page-rewrite` and their kin; a chat is reopened only by a view handle the frame listed, never by an id string, and a view opens only in the window its command started from while that window is still selected; a chat started or an export made after another window was chosen says where it is. A frame that closes mid-turn leaves the turn to its owner's session, which no other frame receives unless it opens the view. Pickers choose only names the host lists; `gptel-set-api-key`, the review and the request stay host. |

## Open questions

| Question | Recommendation |
|---|---|
| Who owns hub sessions started outside Edwin? | The daemon owner. List them read-only to every frame of that daemon, and allow steering only from a frame after a fresh-input claim. The claim then binds them to that writer. |
| Can Scheme automation ever send a prompt or answer a request? | No, not in this move. Sending needs fresh typed input in the frame that displays the target. Revisit only with an explicit per-session grant that the host reviews. |
| How does the hub learn the Brain/model sign-in? | Host configuration outside Scheme (PR 0). Keep `tokenFile` only behind the new environment variable. Until the hub accepts sign-in, steering is off by default and says why; the hub change is a dependency, not a Scheme API. |
| What replaces the host-page RPC contract in steps.md? | Keep `Ed.agentSessions.rpc` for trusted page JS, owner-checked on the server. The presentation commands it reaches (`agent-session-toggle-fold` etc.) become Scheme commands with the same arguments and results, so a Workbench card needs no change. |
| Do multi-target drafts survive? | Yes. Each target is added by its own displayed handle or a fresh-input target review, and is rechecked per epoch at send. |
| Should span computation move to Scheme too? | No. Rendering and spans stay with `Transcript`, which is bounded, cached and patch-based. Scheme lays out folds and navigation over pages. Revisit only if a measured redraw stays under 16 ms in generator mode. |
