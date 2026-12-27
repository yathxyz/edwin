# Standalone Edwin and edwind

`edwin` and `edwin -g` are local editors. They do not look for, start, or connect to edwind. `edwinclient` explicitly attaches a frame to an optional edwind. A feature that does not intrinsically need a shared owner should work in `edwin`; the gaps below are implementation limits, not reasons to require an attachment by design.

## Browser files

Build `nix build .#edwin-web` and serve the output directory over HTTPS (or HTTP on `127.0.0.1`). No edwind is needed. **Browser files** (`/browser/`) are private to the browser profile and origin. Edwin uses the origin-private filesystem (OPFS), or IndexedDB where the browser has no writable OPFS. Successful saves survive reloads; denied or full storage leaves edits unsaved and reports why. Clearing site data removes both files and drafts, and the browser may evict site data. Download important files to keep an independent copy.

For multiple consoles on one origin, [configure a fixed mount or the page directory below each mount](embed.md#serve-the-packaged-console-under-a-prefix) to separate their sockets, files and drafts.

Edwin checks a Browser file again before saving or reverting it. Its OPFS checks cover files managed by Edwin tabs under the same origin lock; do not modify that private tree from another application. If a checked save cannot obtain the lock or record the revision, it refuses rather than switching stores. If the browser loses the acknowledgment for a write, inspect the file before trying another save.

- Use **Find file** (`M-x find-file`), **Save** (`M-x save-buffer`), or `:e` and `:w`. An unnamed buffer asks for a filename when saved from **Save**. `M-x write-file` and `:saveas` save under another name. Relative paths in a file buffer start in its directory.
- Use **Files** (`M-x dired-jump`) to browse the current directory. In Dired, `RET` visits, `+` creates a directory, `R` renames, and `D` deletes after confirmation. The command picker and file prompts work with [touch](touch.md). `SPC p f` finds and previews files in the current store.
- Where supported, **Open device file** (`M-x open-device-file`) and **Open device folder** (`M-x open-device-folder`) grant access to the selected item for this tab. The picker cannot verify that an external application has not replaced a device file, even one whose bytes are unchanged. Edwin therefore refuses to save back to it or revert a buffer from it. Save a copy under `/browser/`, or use **Download** (`M-x download-buffer`) to export after a confirming tap, click, or key press. Download does not mark the buffer saved. **Import file** (`M-x import-device-file`) makes a copy in **Browser files** without requiring a writable device picker.
- Edwin checkpoints unsaved local edits, including unnamed buffers, and offers them after a reload or crash. If the file changed or its device grant is unavailable, the text opens in a separate buffer without overwriting the file. `M-x recover-unsaved-edits` offers the drafts again; set `local-recovery-enabled` to `#f` to opt out. Edits made immediately before a crash may not have reached the checkpoint.

An attached frame defaults to **Server** files. An existing **Browser files** or **Device** buffer stays in its own store; use explicit `/browser/` or `/device/` paths to reach those stores from an attached frame. The mode line and file prompts identify the store.

The `edwin-browser-files` Nix check serves the static package to headless Chromium and tests both storage backends, write refusal, recovery, touch actions and routing with a real attached frame.

## Attached Edwin in your browser

`edwin --web` opens attached Edwin in a browser on your own machine. It needs no server or proxy:

```
$ edwin --web
Open Edwin with this link (it works once):
http://edwin-3f9c….localhost:43261/.edwin/login?key=…
```

It starts your own edwind as `edwin --daemon` does, unless one already answers on
`$XDG_RUNTIME_DIR/edwin/edit.sock`. It then serves Edwin on loopback only (127.0.0.1 and ::1, on a free port)
until you press Ctrl-C; edwind keeps running. Open the link in your browser. The first visit signs that tab in
and loads the editor. Reloading the tab keeps it signed in. The link does not work a second time, and a new tab
opened on the same address cannot reach edwind. For another tab or browser, run `edwin --web` again; each run
prints its own link, and all of them attach to the same edwind. `--listen 127.0.0.1:PORT` (or `[::1]:PORT`) picks
the port; any other address is refused.

`edwin --web` is meant for a single-user machine. The link is printed to this terminal only. Anyone who has it before you use it can open your editor as you, and
that includes running programs as your user. Do not paste it elsewhere. Other users on the machine cannot use the
session. Programs running as you can, as they can use your files anyway. Once you stop it, another user on a
shared machine could take over its address, so close its tabs when you stop it. edwind's socket and its directory
must be yours and writable by no one else, or `edwin --web` refuses to use them. The browser must resolve `*.localhost`
to loopback, as current Chromium and Firefox do. [The design note](design/front-local.md) lists what is checked
and why.

To serve Edwin to other machines, use `services.edwind.front` behind an authenticating proxy instead.

## Native coverage

Local file editing, Dired, disk diff and revert, undo, project search, SSH files, compilation, language servers, native modules, editor jobs, Markdown editing and reviewed Babel, Brain CLI commands, model chat, inline completion, and reviewed `ai-agent` turns do not need edwind. `room` reports local buffer sizes, `list-threads` reports the local evaluator and worker pool, the inspector pages through large values, and a cooperative Scheme evaluation can use `future-wait`.

SSH visits, disk checks, and reverts work on hosts whose Python lacks extended-attribute APIs. SSH saves, exports, and recovery writes need those APIs to verify permissions; Edwin refuses to write when it cannot verify them.

A new file can be visited over SSH in a directory that does not exist yet; its save asks before it makes the directory. Until the directory exists there is no recovery copy. When the file or its directory was replaced since it was read, or a directory’s permissions changed, the save asks; when a link on the way leads elsewhere, it is refused. SSH saves check the path and file again after authorization, and Dired renames never replace an existing destination. Other programs need not honor Edwin’s lock, and POSIX cannot make either a replacing save or a no-clobber rename conditional on the old file’s identity. A program that changes a name in the final syscall window can still cause the wrong file to be moved or overwritten. Edwin reports detectable races as unconfirmed rather than trying to roll them back. Verify the remote file (and both paths for a rename) before retrying.

Standalone Edwin indexes `.md` files under `EDWIN_NOTES_DIR` (default `~/notes`; `notes-directory` in `init.scm` can override it). Modified buffers overlay saved files; saves and external file changes update the index. `M-x notes-backlinks`, `notes-tasks`, `notes-grep`, `notes-rebuild`, `markdown-unlinked-mentions`, wiki completion and unopened-note lookup use the local corpus. `notes-tasks` lists the board's tasks: list items and headings that begin with a task word, as in `- [ ] TODO Buy milk`; a plain `- [ ]` box is not one. Attached frames still use their owner's index.

Standalone board requests use the same local notes index and mutation rules as
attached frames. `(notes-board-request COMMAND JSON-ARGUMENTS)` accepts the
board endpoint name and a JSON array, returning Scheme data. Task edits and note
appends update live buffers; fill and journal creation also save. Workbench's
`open-page` card callback is provided by its embedding host, not by edwind.

On Linux and in the terminal-only macOS build, standalone Edwin owns its
persistent PTYs and process list. `make-process`, `start-process` and
`start-process-shell-command` start local sessions with filters, sentinels,
signals and waits. `list-processes` shows their status. `call-process :size
'(COLS . ROWS)` uses a sized PTY; ordinary local calls still use pipes. Edwin
cleans up its sessions when it exits normally. Attached frames use the
server's hub registry for these Scheme process commands.

Local saves check the approved file and its permissions before writing. A save
to a new name never replaces an existing entry. A replacing save checks the
destination immediately before publishing, but Linux and macOS do not
make that rename conditional on the checked destination still being there.
Another writer can replace the entry in that gap. On Linux and macOS, Edwin can
detect some displacements after publication, such as when the approved
single-link file still has a name. It cannot tell when another application
unlinks the approved file and briefly puts its own file in that slot.

Renaming a visited file never overwrites the destination. On Linux and macOS,
another process can still change the source name between the final check and
the move. A directory or an alias in the path can be redirected after a check;
pinning the parent keeps the operation in that directory, which may no longer be
reachable at the same path.
A replacing save keeps the file's owner, group, mode and (on Linux) access list.
Saving through symbolic or hard links, or a file whose owner or group you may not
give to a new file, writes the open file in place, not a replacement entry. The write still reaches that file if its name changes, and
concurrent writers to the same inode are not locked out.

Edwin checks the resulting bindings and reports changes it can detect without
trying to undo another process's work. On Linux and macOS a visited-file move
also flushes both affected directories (once when they are the same). “File
moved, durability unconfirmed” means the move happened but the directory
changes might not survive a crash. After a post-write or post-move warning,
inspect the paths before retrying.

Standalone Edwin checkpoints unsaved local edits under `$XDG_STATE_HOME/edwin/recovery` (default `~/.local/state/edwin/recovery`). It batches edits for about 200 ms. If a checked save of those exact bytes is already in flight, it keeps the previous recovery record and waits at most one more interval. A failed save keeps the draft; a successful save or deliberate discard removes the record. After a crash it offers to recover; `M-x recover-unsaved-edits` reopens the offer. If the backing file changed, recovery opens a separate buffer rather than overwriting disk. Set `local-recovery-enabled` to `#f` to opt out.

Standalone `buffer-history` retains local text-file edits across sessions in
`$XDG_STATE_HOME/edwin/file-history` (default `~/.local/state/edwin/file-history`).
Browse by version, time or writer, and use `undo-writer` to undo a writer's last
retained work without undoing other writers' changes. Retention is bounded; large
or protected files and buffers without a journal still have `undo-tree-visualize`
for session undo. Set `local-history-enabled` to `#f` to opt out.
Saving does not wait for the history: a kill right after it can lose the last history step, never the file.

With `global-auto-revert-mode` enabled, a dirty local text buffer merges
non-overlapping external changes against the last accepted disk text. A merge
is a separate, undoable disk edit. Overlapping changes and binary replacements
keep local edits intact and still require an explicit decision before overwriting disk.

A followed Dired listing queues one refresh when polling detects changed directory names.
It reads the directory again at the next top-level command boundary, after queued keys.
While a minibuffer prompt is open the listing keeps its old contents; dismissing or
completing the prompt lets an **already queued** refresh run. A poll first attempted
inside the prompt skips the lookup; the next poll must detect the change. Watched-file
notifications derived from differences between complete listings wait for the read too.

`anchor-add!`, `anchor-remove!`, and `buffer-anchors` work on local text-file buffers.
Anchor metadata is stored under `$XDG_STATE_HOME/edwin/anchors` (default
`~/.local/state/edwin/anchors`). Anchors follow edits and use nearby text to
relocate when the file changes on disk.

Scheme `http-request` runs directly from standalone Edwin. It streams chunks
to `:on-chunk`, accepts origin-bound `(credential NAME)` handles, and refuses
credentialed redirects to another origin. Plain HTTP is limited to loopback.
`model-usage` reads a persistent `usage.jsonl` in the configured state directory
and groups chat, GPTel and infill usage by model, caller and backend.
`model-requests` shows current requests.

Standalone has its own Scheme image journal and checkpoints under
`$XDG_STATE_HOME/edwin/scheme-image`. Definitions evaluated interactively
replay after `init.scm`, except those run from a file in the configuration
folder, which is its own record: of such a file only what the journal already
has a value of is recorded. `image-log`, `image-problems`, `image-compact`,
`image-reset`, `image-save-to-init`, `image-revert-entry`, `image-checkpoint`,
`image-generations`, `image-rollback` and `image-restart` manage that image.
Rollback and restart relaunch Edwin after you save or discard any modified
buffers. Set `EDWIN_IMAGE_SAFE=1` to skip init and replay for recovery.

On Linux, [reviewed external ACP agents](ai-external.md) connect directly to
standalone Edwin over the approved child's stdio. The initiating frame reviews
the pinned executable, directory and literal arguments, plus stdin for
`ai-program`. ACP permissions are once-only and chat export is typed-only.
Platforms without executable pinning cannot launch these reviewed children.

Markdown `pi` runs in the local AI owner. `pi-send`, `pi-steer`, `pi-abort`,
`pi-model`, `pi-forget`, and non-GPTel Markdown chat bindings use the local
session. `define-pi-tool` registers reviewed tools for loopback models.
Finished session text is saved in `pi/` under the configured state directory
or `$XDG_STATE_HOME/edwin`. `ai-chat-import-pi` reads that local saved text;
it does not import tool traffic or grant typed provenance.

### Agent hub sessions

Standalone `edwin` and `edwin -g` connect directly to Workbench with the same
`agentHub` settings as edwind: `url`, an absolute `tokenFile`, and optional
`steer: true`. Use `edit.json` in Edwin's config directory or the existing
`EDWIND_CONFIG` / `EDWIND_CONFIG_EXTRA` override. Use HTTPS beyond loopback
unless `allowCleartext: true` explicitly permits HTTP inside an encrypted
private network. The client does not follow redirects with the credential.

`M-x agent-sessions` lists the agents, those that need you first; `RET` opens a transcript that follows the
hub's updates. With steering enabled, `agent-session-answer` handles pending
requests, `agent-session-cancel` stops a turn, and `agent-session-remove` ends
and forgets a session after confirmation. Use `agent-prompt-compose` or
`agent-session-quick-prompt` to send. Agents the hub does not run open as a
tree, and `P` writes to them: see `docs/agents.md`.

Pending deliveries live in a private, single-writer directory per hub URL under
`stateDir` (default `$XDG_STATE_HOME/edwin`, or `~/.local/state/edwin`). Edwin
records the submission ID, session incarnation, and exact content before
sending. If the reply is lost, reopen the draft with `agent-prompt-open` and
run `agent-prompt-send` again, including after a crash. Edwin checks the hub's
receipt first. It sends nothing if already accepted, and otherwise resubmits
the original content with the same ID only after an authoritative negative
receipt. A missing or unreadable receipt response does not trigger a resend.

Safe prompt delivery requires the hub to advertise
`promptDelivery: "idempotency-key-v1"` from `GET /v1/info`. It must accept
`submissionId` on `POST /v1/sessions/:sid/prompt`, atomically deduplicate
delivery by `(sid, epoch, submissionId)`, and report a durable
`{ "accepted": boolean }` from
`GET /v1/sessions/:sid/epochs/:epoch/prompt_receipts/:submissionId`. A hub
must not report an expired or unknown receipt history as a negative. Older
hubs still support listing, transcripts, and steering, but neither standalone
nor edwind sends prompts without this capability.

### Command catalog

The native PTY command-catalog test checks that standalone exposes core editor,
notes, history, image, model, and agent commands. It compares actual attached
frames, both unconfigured and with a steered loopback fake hub, and allows only
`list-clients` as an attached-only `M-x` name. A command in the catalog is not
proof that its backend works locally. Browser/embed capability policies are separate.

## Brain

The visible agenda refreshes about every five seconds when using the local client. The
open-tasks view shows up to 2,000 tasks. Your lists, notes, journal, task writes and sign-in all
use `brain-program`, and so the identity of that client (Brain 0.26.1 or later). A program that
an AI tool starts has `BRAIN_AGENT=1` in its environment: a Brain client in it acts as an agent,
with `BRAIN_TOKEN_FILE`, never with your sign-in. A failed refresh keeps the old display and prevents edits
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
| Shared-state Scheme scheduling and introspection | Worker futures, local timers, the debugger and inspector work locally. `make-thread`/join/kill and the thread roster, shared-state mutexes/mailboxes/timeouts/idle timers, debugger-session selection, the primitive registry and heap statistics still need the same scheduler and instrumentation in the local owner. |

## What attaching adds

Frames attached to the same owner can share live buffers, buffer-local state, edit
sequencing and presence. Local layouts work without an attachment. A layout that
references a live shared buffer can reopen that reference on its original owner;
opening its filename instead could show older disk text.
`defvar-shared`, `on-server` and `on-frames` can replicate values and definitions
across attached runtimes. In standalone Edwin those forms work in one image,
with no remote frames to update.

## Actual server controls and protocols

Starting/restarting edwind, attaching/detaching/reconnecting frames (including remote `edwinclient --remote`), enumerating clients, daemon health, server buffer export, and external `server-edit` requests with a waiter concern an actual server. Frame bootstrap, replication, job forwarding, Brain notifications, the browser `sample`/tool callback protocol, and agent/process relay messages are transport mechanisms. A local editor needs the underlying editing or AI behavior, not those messages.
