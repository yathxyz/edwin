# Standalone Edwin and edwind

`edwin` and `edwin -g` are local editors. They do not look for, start, or connect to edwind. `edwinclient` explicitly attaches a frame to an optional edwind. A feature that does not intrinsically need a shared owner should work in `edwin`; the gaps below are implementation limits, not reasons to require an attachment by design.

## Native coverage

Local file editing, Dired, disk diff and revert, undo, project search, SSH files, compilation, language servers, native modules, editor jobs, Markdown editing and reviewed Babel, Brain CLI commands, model chat, inline completion, and reviewed `ai-agent` turns do not need edwind. `room` reports local buffer sizes, `list-threads` reports the local evaluator and worker pool, the inspector pages through large values, and a cooperative Scheme evaluation can use `future-wait`.

Standalone Edwin indexes `.md` files under `EDWIN_NOTES_DIR` (default `~/notes`; `notes-directory` in `init.scm` can override it). Modified buffers overlay saved files; saves and external file changes update the index. `M-x notes-backlinks`, `notes-tasks`, `notes-grep`, `notes-rebuild`, `markdown-unlinked-mentions`, wiki completion and unopened-note lookup use the local corpus. Attached frames still use their owner's index.

Standalone board requests use the same local notes index and mutation rules as
attached frames. `(notes-board-request COMMAND JSON-ARGUMENTS)` accepts the
board endpoint name and a JSON array, returning Scheme data. Task edits, note
appends and card anchoring update live buffers; fill and journal creation also
save. Review records live under the notes root in `.reviews/`. Workbench's
`open-page` card callback is provided by its embedding host, not by edwind.

On Linux, standalone Edwin owns its persistent PTYs and process list. `make-process`, `start-process` and `start-process-shell-command` start local sessions with filters, sentinels, signals and waits. `list-processes` shows their status. `call-process :size '(COLS . ROWS)` uses a sized PTY; ordinary local calls still use pipes. Sessions end with the editor. Attached frames continue to use the server's hub registry.

Standalone Edwin checkpoints unsaved text in local files under its state directory (`$XDG_STATE_HOME/edwin/recovery`, default `~/.local/state/edwin/recovery`). It batches edits for about 200 ms, writes snapshots atomically, and removes them on save or deliberate discard. After a crash it offers to recover; `M-x recover-unsaved-edits` reopens the offer. If the backing file changed, recovery opens a separate buffer rather than overwriting disk. Set `local-recovery-enabled` to `#f` to opt out.

Standalone `buffer-history` retains local text-file edits across sessions in
`$XDG_STATE_HOME/edwin/file-history` (default `~/.local/state/edwin/file-history`).
Browse by version, time or writer, and use `undo-writer` to undo a writer's last
retained work without undoing other writers' changes. Retention is bounded; large
or protected files and buffers without a journal still have `undo-tree-visualize`
for session undo. Set `local-history-enabled` to `#f` to opt out.

With `global-auto-revert-mode` enabled, a dirty local text buffer merges
non-overlapping external changes against the last accepted disk text. A merge
is a separate, undoable disk edit. Overlapping changes and binary replacements
keep local edits intact and still require an explicit decision before overwriting disk.

`anchor-add!`, `anchor-remove!`, and `buffer-anchors` work on local text-file buffers.
Anchor metadata is stored under `$XDG_STATE_HOME/edwin/anchors` (default
`~/.local/state/edwin/anchors`). Anchors follow edits and use nearby text to
relocate when the file changes on disk.

The native PTY command-catalog test compares standalone Edwin with real frames attached to edwind, both unconfigured and with a steered fake hub. An attached-only `M-x` name fails the test unless it is `list-clients` or `image-restart`. Catalog parity does not assert backend parity: the hub menus have the same command definitions, but local hub operations still lack a backend. Browser/embed capability policies are separate.

## Brain

The visible agenda refreshes about every five seconds when using the local client. The
open-tasks view reads up to 2,000 tasks in pages using one identity per refresh. With the
stock CLI, Edwin reads Brain's HTTP API directly from `BRAIN_URL` (HTTPS or loopback HTTP)
and `BRAIN_TOKEN_FILE` (or `BRAIN_OWNER_TOKEN_FILE` for a `--owner` prefix); custom CLI
adapters can implement `tasks --offset`. Other commands, including task writes and sign-in,
continue to use `brain-program`. A failed refresh keeps the old display and prevents edits
from it until the view is fresh again.

The opt-in [`ai-brain-tools`](ai-tools.md#enable-brain-explicitly) use the same Brain
URL and token-file configuration directly, without following redirects. Each query or note is reviewed separately; reads
return at most five titles and keep their Brain-memory provenance.

To publish saved Markdown metadata and links, set `brain.projector` to `"standalone"` in
`edit.json`, with `brain.url` (HTTPS or loopback HTTP), `brain.credential` (a file name
under `CREDENTIALS_DIRECTORY`), and optional `brain.tags`. One editor per state directory
publishes while running; all publishers for that corpus and destination should use the
same configuration. The separate `standalone-projector.json` ledger lives in the
configured state directory or `$XDG_STATE_HOME/edwin`. Unsaved edits are not published,
and an empty or unavailable notes directory does not trigger deletions.

## Remaining gaps

| Surface | What standalone is missing, and what moving it would take |
| --- | --- |
| Agent hub (`agentHub`), `agent-sessions`, `agent-session-*`, and `agent-prompt-*` | The server owns hub credentials, session inventory/epochs, waiting and exited grouping, reported and ACP transcript views (folds, navigation, diffs, same-host locations, recall), and steering (start/cancel/remove/revive, mode/config, permission and elicitation). It also owns durable draft compose/open/preview/abandon, templates, file/buffer/region attachments, multi-target delivery and delivery receipts. Extract a hub client with local transcript publication, scoped file authority, and single-owner draft storage. `ai-agent` runs a local scoped tool turn, not a mesh session. |
| Reviewed external ACP, `ai-agent-client`, `ai-program`, `ai-chat-use-external`, `ai-chat-export-to-agent` | The desktop already launches the process for an attached frame; edwind owns the protocol turn and reviews. Share the ACP driver with the local AI owner and extract the pinned launch/pipe adapter. Keep literal argv and stdin approval, cancellation, process/frame ownership, and typed-only export. |
| Legacy Markdown pi and saved pi import | `pi` opens a note locally. `pi-send`, `pi-steer`, `pi-abort`, `pi-model`, `pi-forget`, non-GPTel Markdown send/abort bindings, saved-session lookup, and `define-pi-tool` dispatch lack the old `%pi-*` runtime. Reuse the local AI owner for note turns and add saved history and steering; replace image-specific pi tools separately. `ai-chat-import-pi` still reads only in the attached image that owns the log. Share the text-only parser and add a bounded, regular-file, identity-checked local reader; don't migrate raw tool data or promote imported text to typed provenance. |
| Model usage, request inspection, and Scheme HTTP | Local `model-usage` counts bounded in-memory GPTel usage only; no persisted or per-model/backend/caller ledger, and no live `%model-requests`. `credential?`, `credential-name`, `credential-origin`, `credential-available?`, and legacy `gptel-tiers` are missing, not credential loading itself. Move credential metadata and accounting into the common provider/owner layers without exposing keys. General Scheme `http-request` additionally needs a host-neutral, bounded HTTP adapter with origin, redirect, cancellation, and credential checks; the local model transport is not a general Scheme API. |
| Scheme image management | `image-log`, `image-problems`, `image-compact`, `image-reset`, `image-save-to-init`, `image-revert-entry`, `image-checkpoint`, `image-generations` and `image-rollback` operate on the served image log. A local journal/replay and checkpoint store would let these manage one editor image. Until then use `init.scm` and version control. `declare-definitional`, `defvar-shared`, `on-server`/`on-frames` replication and fan-out naturally apply to served runtimes. |
| Shared-state Scheme scheduling and introspection | Worker futures, local timers, the debugger and inspector work locally. `make-thread`/join/kill and the daemon thread roster, shared-state mutexes/mailboxes/timeouts/idle timers, full restart and debugger-session selection, daemon primitive registry and daemon heap statistics rely on its scheduler or image. Port reusable scheduler and instrumentation to the local owner rather than duplicating the worker pool. |

## What attaching adds

Frames attached to the same owner can share live buffers, buffer-local state, edit
sequencing and presence. Local layouts work without an attachment. A layout that
references a live shared buffer can reopen that reference on its original owner;
opening its filename instead could show older disk text.

## Actual server controls and protocols

Starting/restarting edwind, attaching/detaching/reconnecting frames (including remote `edwinclient --remote`), enumerating clients, daemon health, server buffer export, and external `server-edit` requests with a waiter concern an actual server. Frame bootstrap, replication, job forwarding, Brain notifications, the browser `sample`/tool callback protocol, and agent/process relay messages are transport mechanisms. A local editor needs the underlying editing or AI behavior, not those messages.
