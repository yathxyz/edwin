# Edwin AI: requests, tools, and hooks

Rewrites, completions, chats, and assistants should differ in the Scheme that connects them.
A request does not edit text or run tools; the caller decides what happens next.

## 1. What exists today

This is the main-based checkout, including the native module and worker changes.
`edwind` is the daemon; an attached frame is a view of its editor state.

| File | What it does now | What is duplicated or tied to a front end |
| --- | --- | --- |
| `scm/ai.scm` | Registers the artifact's `Claude` backend, presets (including the assistant), and keys. Documents other backend constructors. | Does **not** define the shared constructors. Its presets and keys assume the page-side `gptel` commands. The other backends in its header are examples, not registrations. |
| `scm/models.scm` | Daemon-only Scheme constructors and `gptel-request`, wrapping `%make-backend`, `%model-request`, and `%model-stream`. Returns a result or a background thread; callbacks receive cumulative text. | Optional buffer insertion and a buffer-to-thread table are mixed into the request wrapper. This file alone defines the daemon Scheme versions of `gptel-make-openai` and `gptel-make-anthropic`. |
| `src/ai.ts` | Page-side and standalone editor implementation: registry, provider calls, fallback, presets, tools, abort, Org chat, one-shot insert, and rewrite. | The other implementations of `gptel-make-openai`, `gptel-make-anthropic`, and `gptel-backends` are **here**, not in `scm/ai.scm`. Browser key storage and artifact capabilities belong to this host; Org parsing, buffer markers, minibuffer approval, and tool rounds are mixed into this implementation. |
| `server/models.mts`, `scm/gptel.scm`, `src/sync.ts` | A second registry and provider path: daemon config in `edit.json`, origin-bound `credential` handles, two provider formats via `pi-ai`, limits, and usage. Attached frames replace `gptel-send` and `gptel-abort` with daemon commands. | The daemon commands send a selection or text before point; they do not implement the page's Org turn parser. The daemon's `sample` path can round-trip client tools; Scheme `gptel-request` does not expose that tool loop. |
| `src/complete.ts`, `src/pool.ts` | `completion-at-point` and the `corfu-*` popup: paths, buffer words, and Scheme names, with worker-backed word indexes. | Candidate lookup and popup control are internal. `Ed.hooks.beforeKey`, `postCommand`, and `renderOverlay` drive the popup. No model completion, ghost text, or partial accept. Keep ordinary completion independent. |
| `server/agent.mts`, `scm/pi.scm`, `scm/pi-tools.scm` | The daemon already has an agent: `pi-agent-core` runs the loop, Scheme supplies tools and renders events, `:confirm` uses a mailbox, and messages are saved per session. | `pi--session-name` follows the buffer name. Tools such as `read_buffer` and `eval_scheme` overlap with `src/ai.ts`; approval and event shapes differ. `agent-sessions` is a separate hub transcript/steering surface, not the Agent Client Protocol. |

Share the backend value and request contract. Keep distinct host adapters where the
credential or transport really differs. Do not make the artifact pretend to be a daemon.

## 2. Building blocks

The names below are proposals. The Scheme signatures omit types where the values
are clear from the examples. Association lists hold named fields. Examples share
`local-chat` and `local-fill`, two user-configured loopback endpoints; set their
ports and model names to match the servers actually running.

### Backend

`(ai-backend name adapter endpoint model credential file-rules) -> backend`

```scheme
(define local-chat (ai-backend "Local chat" 'openai-chat
  "http://127.0.0.1:8080/v1/chat/completions" "chat-model" #f '()))
(define local-fill (ai-backend "Local fill" 'llama-infill "http://127.0.0.1:8081/infill" "code-model" #f '()))
```

Plain data, no live connection. `openai-chat` names the OpenAI-compatible chat
adapter; `llama-infill` names llama.cpp's prefix/suffix adapter. Anthropic and
artifact adapters use the same shape. `credential` is an opaque handle or `#f`,
never a secret; `file-rules` are allow/deny rules for this recipient (see §5).
Step 1 ships registration and lookup; see [the worked backend example](ai-backends.md).

### Request and job

`(ai-request messages tool-specs backend options cancel) -> stream`  
`(ai-next stream) -> event or end-of-stream`  
`(ai-collect stream destination) -> reply`  
`(ai-start label (lambda (cancel) ...) [session]) -> job`

Step 2 ships these calls on edwind for OpenAI chat and Anthropic. See the
[worked request and rewrite](ai-requests.md). The artifact continues to own
its multi-round sampling bridge; it is not a single-round adapter.

```scheme
(ai-start "Hello" (lambda (cancel)
  (ai-collect (ai-request (list (ai-message 'user "Hello")) '() local-chat '() cancel)
              (ai-destination 'value #f))))
```

`(ai-message role text [source])` labels where data came from, e.g. a region snapshot.
Source labels stay off the wire. Options are plain data, e.g. a token limit or project.
One request is one round: a `start` (request ID, backend, model), ordered `text` deltas
and complete `tool-call` values (ID, name, arguments), `usage` if known, then one `stop`
with `done`, `tools`, `length`, `cancelled`, or `error` (with a condition).
Only a `tools` stop releases calls for dispatch. `ai-collect` forwards events and
returns a `reply` with `text`, `calls`, `usage`, and `reason`; `ai-next` reads raw events.
`tool-specs` carry names, descriptions, and schemas, never tool procedures.

`ai-start` submits an `ai` job to Edwin's existing registry (`M-x list-jobs`, see
[threads.md](threads.md#visible-editor-jobs)) and returns at once. The body runs on
the editor owner's scheduler, not `start-job`'s worker pool. Use the existing
`job-result`, `job-wait`, `job-cancel!` and `job-progress`; do not add parallel AI
accessors. `(ai-job-active? job)` is the convenience predicate used below: it
includes queued and waiting jobs, and returns false for `#f`. Jobs with the same
session queue before appending any input. Bound the queue and slow the producer.
Cancellation aborts waits and drops late output, but cannot take back a write.
Fallback needs fresh disclosure approval; never switch after output or tool dispatch.

### Tool

`(ai-tool name description schema tier run) -> tool`  
`(ai-tool-spec tool) -> tool-spec`

```scheme
(define word-count (ai-tool 'word-count "Count words in text" '((text . string)) 'read
  (lambda (args scope cancel) (let ((s (string-trim (assq-ref args 'text)))) (if (string-null? s) 0 (length (regexp-split (regexp "\\s+") s)))))))
(ai-tool-spec word-count)
```

The shorthand schema requires a `string` field; full schemas use JSON Schema.
`run` gets validated arguments, a scope (session, canonical project, recipient,
allowed resources) and cancellation. A change to code, schema or tier invalidates
grants. Tiers (`read`, `write`, `execute`) describe effects, not disclosure rights.

### Approval

`(resolver tool args scope) -> (allow) | (deny reason) | (ask reason)`  
`(ai-dispatch! session tools call resolver cancel) -> result`

```scheme
(define (ask-first tool args scope) '(ask "Review this call"))
(define (dispatch-example session call cancel)
  (ai-dispatch! session (list word-count) call ask-first cancel))
```

The dispatcher validates the advertised version, runs the before-tool hook,
revalidates and resolves approval once. Hard limits win over `allow`. `ask` parks
the job and shows final arguments and effects. No eligible frame, cancellation,
or changed target means no run. Log the decision; return call ID, outcome, value
or denial reason, and sources.

### Context

`(ai-context messages transforms scope) -> messages`  
`(transform messages scope) -> messages`

```scheme
(define (brief messages scope)
  (cons (ai-message 'system "Answer in two sentences." 'user-instruction) messages))
(ai-context (list (ai-message 'user "What changed?")) (list brief) '())
```

Apply left to right to messages, not a prompt string. A transform may add a
selection, project excerpts, summary or one-off instruction from approved
snapshots. Preserve sources; don't change the log. Check disclosure after hooks.
Step 3 implements this in edwind. Use the `transforms` request option or call
`ai-context` directly. Keep unchanged prompt objects; label derived file text
with its `ai-region` snapshot or use `ai-sources` for multiple snapshots.
See [the worked context and chat example](ai-sessions.md).

### Session

`(ai-session label parent-entry persist) -> session`  
`(ai-append! session kind data) -> entry`; `(ai-history session) -> messages`  
`(ai-fork! session label) -> child`; `(ai-compact! session cut summary) -> entry`

```scheme
(define scratch-chat (ai-session "Scratch" #f #f))
(ai-append! scratch-chat 'message (ai-message 'user "Start here"))
(ai-history scratch-chat)
```

Entries have an ID, parent ID, kind, and data. `persist` is `#f` for memory or
`(lambda (entry) ...)`, given each detached entry with its session ID for replay.
A failed save does not advance the log. Inspect all entries with
`ai-session-entries`; reconstruct them with `ai-session-replay`. `ai-history`
projects messages and finished replies, not partial replies from failed turns.
Paired tool results join the projection when the dispatcher lands.
Closing a view has no effect; `(ai-session-close! session)` cancels work, not the log.

Compaction summarizes through `cut`, keeps the suffix and retains old entries
for inspection and forks. Never cut inside a call/result pair. `ai-fork!` links to
the parent head but starts with empty history and no grants; pass context explicitly.
Step 3 can create an empty branch via `ai-session` with an explicit parent
entry. The automatic parent-head helper and child hook arrive with step 4.

A stored procedure is versioned data: steps name approved tools and bind inputs
from literals or earlier results. Record the author, review activation diffs,
pin the version for the turn, and run each step through `ai-dispatch!`.

### Destination and completion

`(ai-destination kind target) -> destination`  
`(ai-region buffer start end) -> snapshot`

```scheme
(define (rewrite-target start end)
  (ai-destination 'region (ai-region (current-buffer) start end)))
(define value-target (ai-destination 'value #f))
```

`value` leaves the reply to the caller; `chat` takes a `(session . buffer)` pair,
renders the log and streams a pending answer without reading headings as input.
`region` previews a diff and commits one undo group after a `done` and user
approval. A snapshot carries `text`, buffer identity, bounds, revision and source;
recheck at commit. `ghost` takes a point snapshot and displays without editing.
`ai-chat-view` returns a read-only shared transcript and `ai-chat-submit` is
the plain driver. The original output-only buffer target remains usable.
Region jobs wait for `ai-review-rewrite` in the target buffer on the initiating
frame; edwind checks the revision again after approval.

`(ai-complete prefix suffix context backend options cancel) -> item stream`  
`(ai-inline backend transforms options) -> controller`  
`(ai-inline-trigger! controller instruction)`; `(ai-inline-accept! controller part)`

The stream carries item updates (stable ID, insertion text, final flag) between
start and stop. The controller snapshots bounded prefix and suffix and presents
the chosen item via `ghost`. Accept `all`, `line` (through newline), or `word`
(next editor word with preceding space).
Keep the remainder after acceptance or matching typing. Other edits, point moves,
or a new request invalidate the old stream. Empty or failed streams clear previews.
The ordinary popup has key priority. `automatic` opts into a debounce after typing
and a minimum interval between sends; both triggers run the suppression hook.
Send project excerpts or a one-off instruction only if the adapter can take them.

### External I/O and ownership

`(ai-agent-client argv rules resolver) -> driver`  
`(driver session user-message destination cancel) -> reply`  
`(ai-program argv input cancel) -> stdout or condition`

The Agent Client Protocol uses JSON-RPC (remote procedure calls encoded as JSON)
over the child's input/output pipes. The driver handles initialization, sessions,
updates, permissions and cancel, writing the same log and destination as local chat.
On switch, keep the view but start fresh remote context. Resume only if the peer
supports it. Reject unknown requests; peer tool updates are not local invocations.
`ai-program` is for trusted tools: literal arguments, separate input, bounded time
and output, nonzero status as an error, no shell.

The editor owner runs Scheme tasks, policy, hooks, log writes and buffer effects.
In attached Edwin the daemon owns shared state; the frame owns prompts and ghost
text. Transport and child I/O wait asynchronously. Use workers only for expensive
pure scans or transforms; send snapshots and plain results, not live buffers,
credentials, hooks or tool procedures.

## 3. Hooks

`add-hook!` takes a quoted variable name and a procedure or symbol; it prepends
unless told to append and skips duplicates. `remove-hook!` removes the same value.
`run-hooks` passes no arguments, `%run-hook` passes arguments; both ignore returns.
`#t` in a buffer-local list splices in defaults; `add-hook!` has no local argument.
`find-file-hook` notifies; `after-change-functions` takes a range and old length.
Use these lists, not `Ed.hooks` slots. For return values apply the rules below.

| Hook variable | When | Receives | Return or effect |
| --- | --- | --- | --- |
| `ai-before-request-hook` | After context transforms, before checking disclosure | messages, scope | Each returns replacement messages or `#f` to keep them. |
| `ai-chunk-hook` | Before each text delta reaches its destination | request ID, delta, scope | Observe only; cannot change model text or insertion. |
| `ai-before-tool-hook` | Before approval | tool, args, scope | Chain validated argument replacements; `#f` keeps them, `(deny reason)` stops. |
| `ai-after-tool-hook` | After dispatch finishes, including denial | tool, final args, result, scope | Observe only; cannot turn a denial into success. |
| `ai-turn-end-hook` | When a driver calls `(ai-turn-next session reply)` after logging a final successful reply | session, reply | First user message asks to continue; `#f` passes. The driver owns the budget and append. |
| `ai-compact-hook` | Before appending a compaction entry | session, cut entry, summary | Each can replace the summary; `#f` keeps it, `(deny reason)` vetoes. |
| `ai-session-start-hook`, `ai-session-end-hook` | After creation or after cancellation and close | session, and close reason on end | Observe; not tied to frame lifetime. |
| `ai-sub-agent-spawn-hook` | Before creating the child | parent session, label | `(deny reason)` refuses; `#f` passes. |
| `ai-transport-before-hook`, `ai-transport-after-hook` | At send/receive for any adapter, not per protocol method | recipient, direction, redacted envelope, and outcome on after | Before send may veto, never rewrite; after observes. |
| `ai-completion-suppress-hook` | Before gathering/sending inline context | point snapshot, manual or automatic | First true result suppresses. |
| `ai-completion-accept-hook` | Before an accepted slice is inserted | point snapshot, item, slice, part | `(deny reason)` vetoes; `#f` passes. |

Guard hooks fail closed; report observer errors without changing the result.
Pass explicit scope. Model output cannot install hooks. Recheck targets after waits.

## 4. Assembled examples

The listings use the proposed calls above and Edwin's ordinary Scheme and editor
commands. A command that starts a job returns `#f` so keys keep working.

### a. Rewrite the active region

```scheme
(define-command (rewrite-selection instruction)
  (interactive "sRewrite instruction: ")
  (unless (region-active?) (user-error "Select a region first"))
  (let ((s (ai-region (current-buffer) (region-beginning) (region-end))))
    (ai-start "Rewrite" (lambda (cancel)
      (ai-collect (ai-request (list (ai-message 'system "Return only the replacement.")
                                    (ai-message 'user instruction)
                                    (ai-message 'user (assq-ref s 'text) s))
                              '() local-chat '() cancel)
                  (ai-destination 'region s)))))
  #f)
```

### b. Inline completion

```scheme
(define inline (ai-inline local-fill '() '((automatic . #f))))
(define-command (suggest-here) (ai-inline-trigger! inline #f) #f)
(define-command (take-suggestion) (ai-inline-accept! inline 'all) #f)
(define-command (take-suggestion-line) (ai-inline-accept! inline 'line) #f)
(define-command (take-suggestion-word) (ai-inline-accept! inline 'word) #f)
```

### c. Chat in a buffer

```scheme
(define chat-log (ai-session "Chat" #f #f))
(define (chat-model session prompt destination cancel)
  (ai-append! session 'message prompt)
  (let ((r (ai-collect (ai-request (ai-history session) '() local-chat '() cancel) destination)))
    (ai-append! session 'reply r) r))
(define chat-driver chat-model)
(define-command (chat-send text)
  (interactive "sChat: ")
  (let ((driver chat-driver) (b (get-buffer-create "*AI chat*")))
    (switch-to-buffer b)
    (ai-start "Chat" (lambda (cancel)
      (driver chat-log (ai-message 'user text) (ai-destination 'chat (cons chat-log b)) cancel)) chat-log))
  #f)
```

### d. An agent with two tools and approval

```scheme
(define day-number
  (ai-tool 'day-number "Give the day number in a seven-day cycle" '((day . integer)) 'read
    (lambda (args scope cancel) (modulo (assq-ref args 'day) 7))))
(define (run-agent s prompt tools resolver dest cancel)
  (ai-append! s 'message prompt)
  (let loop ((left 8))
    (let* ((stream (ai-request (ai-history s) (map ai-tool-spec tools) local-chat '() cancel))
           (r (ai-collect stream dest)) (why (assq-ref r 'reason)))
      (ai-append! s 'reply r)
      (cond ((and (> left 1) (eq? why 'tools))
             (for-each (lambda (call)
                         (ai-append! s 'result (ai-dispatch! s tools call resolver cancel)))
                       (assq-ref r 'calls))
             (loop (- left 1)))
            ((eq? why 'done)
             (let ((next (ai-turn-next s r)))
               (if (and next (> left 1))
                   (begin (ai-append! s 'message next) (loop (- left 1))) r)))
            ((eq? why 'tools) (ai-append! s 'note "Tool round limit; no further calls run") r)
            (else r)))))
(define-command (ask-agent text)
  (interactive "sAsk agent: ")
  (let ((s (ai-session "Agent" #f #f)))
    (ai-start "Agent" (lambda (cancel)
      (run-agent s (ai-message 'user text) (list word-count day-number) ask-first
                 (ai-destination 'chat (cons s (get-buffer-create "*AI agent*"))) cancel)) s))
  #f)
```

Unanswered calls at the budget boundary are not projected into a later request as
valid call/result pairs. When cancelled, dispatch refuses any remaining calls.

### e. A child that returns a value

```scheme
(define (ask-child parent text cancel)
  (let ((child (ai-fork! parent "Copy editor")))
    (dynamic-wind (lambda () #f)
      (lambda () (run-agent child (ai-message 'user text) (list word-count)
                            ask-first value-target cancel))
      (lambda () (ai-session-close! child)))))
(ai-start "Ask child" (lambda (cancel) (ask-child chat-log "Count the words in this sentence." cancel)))
```

### f. An external agent in the same buffer

```scheme
(define-command (chat-use-external executable)
  (interactive "sPath to an Agent Client Protocol executable: ")
  (set! chat-driver (ai-agent-client (list executable) '() ask-first)) #f)
(define-command (chat-use-local) (set! chat-driver chat-model))
```

The next `chat-send` still uses `chat-log` and `*AI chat*`. A peer permission
request is mediated by the approval resolver; a peer operation against Edwin's
files or buffers must also go through `ai-dispatch!`. The peer runs its own loop.

### g. An assistant from a key or a timer

```scheme
(define memory-search
  (ai-tool 'brain-search "Search memory" '((query . string)) 'read
    (lambda (args scope cancel)
      (ai-program (list "brain" "--json" "search" "--limit=5" "--" (assq-ref args 'query)) #f cancel))))
(define memory-add
  (ai-tool 'brain-add "Save a memory note" '((title . string) (body . string)) 'write
    (lambda (args scope cancel)
      (ai-program (list "brain" "--json" "add" "--body-file=-" "--" "note" (assq-ref args 'title))
                  (assq-ref args 'body) cancel))))
(define assistant-job #f)
(define assistant-log (ai-session "Assistant" #f #f))
(define (assistant-run text scheduled?)
  (unless (ai-job-active? assistant-job)
    (set! assistant-job (ai-start "Assistant" (lambda (cancel)
      (run-agent assistant-log (ai-message 'user text)
        (if scheduled? (list memory-search) (list memory-search memory-add))
        (if scheduled? (lambda (tool args scope) '(allow)) ask-first)
        (ai-destination 'chat (cons assistant-log (get-buffer-create "*AI assistant*"))) cancel)) assistant-log))))
(define-command (ask-assistant text)
  (interactive "sAssistant: ") (assistant-run text #f) #f)
(global-set-key "C-c A" 'ask-assistant)
(define assistant-timer (run-with-timer 3600 3600
  (lambda () (assistant-run "Search memory for today's reminders and list them." #t))))
```

Starting the timer opts into `brain search` for a configured account, not memory
writes or arbitrary programs. `cancel-timer` stops ticks; `job-cancel!` stops the run.
If `brain` uses a remote service, approve it separately from the model recipient.

## 5. Safety

| Power | Gate |
| --- | --- |
| Read buffers, files, or memory | Check scope before access and again before disclosure. Read is not permission to send. Keep secrets, auth output, and credential files out of all tool results. |
| Edit buffers, write files, or add memory | Approve the exact arguments and target. Prefer a diff, use one attributed editor undo group, and invalidate approval on a changed target. A file or service write needs its own undo/backup if available; don't imply buffer undo reverses it. |
| Launch a program, evaluate Scheme, load a native module | These can run with the user's rights. No generic shell, `eval_scheme`, `image_define`, or `load-module` in default tool lists. User-added execute tools require live per-call approval of the full code or executable, arguments and scope; no timer grants. Native modules are loaded by the user, not a model tool. A worker does not make arbitrary code safe. |
| Start or grant access to an external agent | Approve the executable, directory, environment and recipients before launch; mediate permission prompts and cancel when no owner can answer. Unless isolated by the host, a process can read files or use the network without asking Edwin. Trust the executable or refuse to launch it. |

Use `project-trust` from the in-flight branch as a ceiling, not as tool approval.
Main has no such gate to call today. Until it lands, refuse project-provided AI
configuration and use explicit user scope only. For untrusted projects, don't
load project hooks/procedures or grant project tools, processes, or automatic
context. Trusted projects may narrow tool grants, not expand the user's rules.
Match grants by canonical project and target, tool version, backend and call scope;
recheck on changes and deny symlink or remote-path escapes. Unknown scope denies.

A model can propose a stored procedure or a session-local tool made of those
steps. Show the full definition, version diff, effective tier and reachable
capabilities. Activate only after explicit approval; record the proposal, source
turn, version, decision and activation in the log. No shadowing existing tools.
Undo by appending a revocation and restoring the previous approved version, if any;
replay honors revocations and pending calls must recheck the grant before running.
Never auto-evaluate a proposal or replay it in the editor image. If the user wants
arbitrary Scheme, save the proposal as text for review and load it as user code.

Check outbound messages, attachments, tool results and agent prompts against the
actual recipient, including fallback and redirects. Remote default: typed prompt
text only. Excerpts, filenames, selections and derived text need matching backend
and project rules. Local-only endpoints allow scoped excerpts. Secret exclusions
and deny rules win everywhere. Preserve sources on derived text and memory
results; unknown origin is not public. Show recipient and sources before granting
a send. Log decisions and source IDs, never credentials; protect transcripts.
Edwin cannot promise what a service retains or forwards.
For example, allow `src/**` in one project but deny `src/private/**`; bind those
rules to the backend's endpoint as well as its name.
Step 3 applies these file rules to the single-round path. Remote file sends
also need `M-x ai-review-disclosure` on the initiating frame. The plain chat
never replays a remote transcript by default. Legacy provider loops and
external agent traffic have not moved to this boundary.

## 6. What Edwin must supply

| Facility | Status on main | Use here |
| --- | --- | --- |
| Worker threads | **Present.** `src/pool.ts`, `native/src/workers.rs`, `server/worker.mts`; `thread-run`, `future-then`, and `buffer-snapshot` are already in the checkout. Daemon `server/threads.mts` also has cooperative threads, not CPU parallelism. | Optional pure work; owner-side events and edits. |
| Dynamic modules | **Present on native.** `load-module` in `src/scheme.ts` and `native/src/modules.rs`; `docs/modules.md` describes host limits. | Optional user extensions. Not required for any example or hot Scheme editing. |
| Jobs, progress, cancel | **Present.** `Ed.jobs.start` already tracks asynchronous owner-side producers (including legacy model requests); `list-jobs` shows them in standalone and attached editors. Scheme `start-job` currently submits to the worker pool. | Submit `ai-start` bodies to the same registry on the daemon's cooperative scheduler. Use the existing Scheme job handle and progress/cancel operations. Approval waits are job progress, not tool results. |
| Ghost text | **Missing.** `renderOverlay` has browser popups and display passes but no Scheme ghost insertion at point across native and browser display. | One transient, revision-bound display item, never buffer text; use regular undo for inserts. |
| Timers | **Present.** `run-with-timer`, `cancel-timer` in `src/editor-prims.ts` and `server/threads.mts`; daemon also has `run-at-time`. | Schedule triggers; keep the task out of the timer callback and don't overlap runs. |
| Process I/O and project trust | **Partial / on its way.** `scm/brain.scm` uses native argument-vector launch; daemon `scm/process.scm` wraps terminal processes, not duplex protocol pipes. `project-trust` is in flight, not in this checkout. | Reuse process supervision; add bounded byte pipes for the external driver. No project auto-grants until trust is available. |

## 7. Build order

1. Remove duplicate backend declarations and constructor contracts: one Scheme
   data shape and registry per owner, one place for shared endpoint defaults.
   Import daemon config into it; leave host-specific credentials and encoders in
   adapters. Route existing `gptel` names through it without changing their keys.
2. Add the single-round event stream and run it in the existing editor job registry. Move chat display and
   rewrites to destinations. Keep the existing tool-enabled chat working through
   its current loop while migrating provider formats one at a time. Keep the
   artifact sampling tool bridge where the host owns rounds; don't advertise it
   as supporting a Scheme-driven tool loop unless it can expose single rounds.
3. Add context, disclosure rules, and the append-only session, with an importer
   for old Org chats and daemon pi logs. Keep their commands and original files.
   Ship a plain chat on the new path before moving tool-enabled presets.
4. Ship the sole dispatcher, approval, and the Scheme loop; move local tools and
   compatible presets across together. Then add child sessions, versioned
   procedures and the `brain` example. Keep old-format transcripts readable.
5. Ship the completion source and ghost destination, manual first. Add partial
   acceptance, suppression and opt-in automatic scheduling without changing Corfu.
6. Ship the external protocol driver against the same chat view and permission
   gates. Leave the existing hub viewer and chat behavior intact.

## 8. Questions for the author

1. Make the session log or the chat buffer authoritative? **Log.** Import old
   chats and let edits to past turns make a fork; never silently change history.
2. Can a model define a Scheme tool body live? **Not by default.** Let it propose
   versioned steps over approved tools; user review and ordinary loading for code.
3. How much context should leave the machine? **Typed text only by default.**
   Grant per-backend, per-project file rules rather than a global sharing toggle.
4. Carry history to an external agent on switch? **No.** Keep the same view and
   offer a separate, reviewed export if the user wants continuity.
5. Where should the first general I/O jobs run? **On the editor owner's scheduler.**
   Use workers only for measured pure work; start with the daemon and keep the
   standalone chat path until its nonblocking adapter is ready.
