# Edwin

Edwin is an Emacs-like editor with Evil keys and Markdown editing, scripted in its own Scheme.
It runs in a terminal, in a window and in a web page. `edwin` runs the editor on its own, like `emacs`.
**edwind** is an optional Node server that owns shared buffers; `edwinclient` and web frames can attach
to it, as `emacsclient` frames attach to `emacs --daemon`. Workbench is one such page: its page cards
are Edwin frames. See [standalone coverage and remaining gaps](docs/standalone.md).

The design and the decisions are in the doc "Edwin as Workbench's text daemon" (decided 2026-10-12): edwind
replaces the notes index and `sample` of M5 (M5-W1, M5-W2), pages are files in `notesDir`, markdown-mode comes
first, undo undoes your own edits, and the runtime is Node.

Until 2026-10-19 this repository was the `edwin/` directory of [Workbench](https://github.com/yathxyz/workbench),
which now takes it as its flake input `edwin` (its history came along). Two suites compare Edwin with Workbench and
live there: the board's block addresses against `scm/address.scm` (`edit-address`, Workbench's
`tests/address.test.mts`) and `MAX_LINE` against wb-proto's (wb-cli's tests). Workbench's flake check runs this
repository's checks too.

```sh
nix build .#edwin           # bin/edwin (terminal, -g window), bin/edwinclient, bin/edwin-daemon, bin/edwind
nix build .#edwin-web       # the frame runtime a page serves: index.html, manifest.json, src/*.js, scm/*.scm
nix flake check -L          # the suites below, the type check (edwin-typecheck) and programs.edwin
(cd tools && npm ci)        # without nix: typescript, @types/node and fast-check for tsc and the OT suite
```

See [Markdown editing and notes](docs/markdown.md) for outline commands, links, tasks and Babel blocks.
See [performance measurements](docs/performance.md) for the private text, redisplay, startup and replication benchmarks, baseline distributions and trade-offs.
See [parallel Scheme and editor jobs](docs/threads.md) for the worker API, revisioned edits, and multicore benchmarks.

## Live excerpt lists

After a structured `grep` finishes, press `C-c C-l` in `*grep*` to read the matches as live source text.
`RET` visits the source at point. `C-c C-l` replaces the current 80-hit page with the next;
`C-c C-r` (Evil `g r`) reruns the search. A hit whose source can no longer be verified is unavailable.
This is separate from `C-c C-p`, which stages edits to grep results.

In an ordinary source buffer, run `M-x search-open-live-excerpts` to list **literal text**
matches within the accessible part of that buffer. `RET` visits a match; `C-c C-l` continues
the search and replaces the page with up to 80 more matches. If the source changes, run
the command again from the source; the existing page still shows its live ranges.

For a reading list, select a region and run `M-x excerpt-list-add-region`. Repeat in the desired
order, including repeated regions or regions in other buffers, then run `M-x excerpt-list-open`.
If a queued source changes before opening, use `M-x excerpt-list-clear` and select again.
Edit within one hit; repeats update together. Copy can cross separators, but edits cannot, even
between adjacent hits from the same file. At a shared endpoint, motion from inside the hit keeps
that side. `M-x excerpt-list-focus-left` and `excerpt-list-focus-right` choose a side explicitly.
Incremental search, `occur`, and `highlight-all` search the displayed list. Visit a source
before running query-replace, `replace-string`, or Ex substitution: repeated hits are not separate edits.
Undo and redo act on the source under point. If its next group reaches hidden text, visit the
source instead. `C-c C-s` saves only the source at point, **including** hidden edits; `C-x C-s`
asks about each dirty source once in display order: `y` saves it, `n` skips it, `!` saves it
and the rest without asking again, and `q` stops. A conflict stops the remaining saves; earlier
successful writes stand. Closing the list saves nothing. Killing or reloading a source never
retargets an old hit; refresh to select it again.

On an attached frame, a list edit or bounded fence edit waits for edwind to commit one
change to the source. It needs a connected, caught-up replica and a daemon supporting
guarded edits. If another writer got there first, the command refuses; it never retries
at a new location. `C-g` stops waiting. If delivery was uncertain, the daemon may
already have committed the edit: check the source before inserting it again.
`*Refused shared input*` keeps the proposed insertion for copying. Queued editing
keys never fall through to prose when their excerpt disappears. Undo in an excerpt
refuses intervening shared history; visit the source for ordinary collaborative
undo. Save explicitly; the daemon, not the frame, writes its source file.
If another program changed the file, the watcher’s notice is not permission to
overwrite it. Save from the source window to compare, revert, or confirm replacement
of the reviewed disk version. If edwind reports **written; reconciliation required**,
the owner file was written. Retry Save from the source to record the missing
checkpoint, or revert to take the disk version; newer edits are not part of that write.
A local frame refuses an excerpt save if another dirty buffer in that frame visits
the same file. A matching path on an SSH host is not a local alias. For an existing
file, another program can still change its directory entry between the daemon's
final check and rename. That entry is replaced; if it is now a symlink, its target
is not followed. Creating a new file never overwrites a competing entry.
Very long lines are clipped for display, not for copying or jumping. Source syntax colors are
reused when available; cold syntax that would exceed the viewport's context budget stays plain.

## AI in native Edwin

Standalone `edwin` and `edwin -g` host [AI chat and scoped agent turns](docs/ai-sessions.md)
and [inline completion](docs/ai-completion.md) in process. Configure the local
[model backends and origin-bound credentials](docs/ai-backends.md). Attached
frames use edwind's settings and run AI there, with the same disclosure and
approval rules. The [standalone audit](docs/standalone.md) lists separate
legacy and hub features that still lack a native backend. Organising in
standalone Edwin goes through the local `brain` command.

Standalone desktop Edwin installs modules by name: `M-x module-install RET edwin-example RET` or
`edwin --module-install edwin-example`. Review the URL, version and SHA-256 before approving. Modules run
with your rights. For fetched metadata, the index over HTTPS is the trust root: a compromised index can
authorize different code. The hash checks agreement with the index, not safety. See [modules](docs/modules.md)
for updates, removal, index configuration and loading hand-placed C, Rust or Scheme modules.

## Graphical display

The native window and browser use the selected font's programming ligatures by default. To disable them,
use `M-x toggle-ligatures` or put `(set-ligatures! #f)` in your init. The terminal's font and ligatures
are controlled by the terminal.

- `M-x image-toggle-inline` toggles the Markdown `![alt](path)` image link at point.
  With a prefix argument it toggles the buffer's image links. `M-x image-display` shows an image link at
  point or prompts for a path; with a prefix it replaces the source line except while a cursor is on it.
  Scheme: `(image-display "path.png")`, `(image-display "path.jpg" #t)`, `(image-toggle-inline #t)`.
- `M-x image-remove` removes previews on the current line, or all of this buffer's previews with a prefix.
  Previews follow the text, appear in every split showing that buffer, and stay in the requesting frame.
  They don't modify the buffer or travel through edwind.
  In a daemon client, run these commands with `M-x`, or evaluate the Scheme forms with
  `M-x eval-in-frame`; `M-:` evaluates on the daemon, not in the window.
- Native image paths are local to the client and relative to the document when it has a file name.
  Windows previews reject network drives, `SUBST` aliases, and paths through junctions or symlinks.
  In the browser, use `M-x inline-image-grant-file` and refer to that file by its bare name, or use
  `M-x inline-image-grant-directory` and refer to files by paths relative to the picked directory.
  Browser grants last until the page closes; the page neither maps absolute paths nor fetches links.
  PNG and JPEG are limited to 16 MiB and 16 million pixels per image; unavailable or rejected images
  get a one-line note.

## Multiple cursors

The same keys work in Emacs and Evil. The solid cursor is the main one; the mode line counts
the cursors in that window. Other windows on the same buffer have separate cursors.

| Key | Action |
| --- | --- |
| `C-c m n` / `C-c m p` | Add a cursor on the next / previous line at the same column |
| `C-c m f` / `C-c m b` | Select the next / previous occurrence of the word or active selection |
| `C-c m a` | Select every occurrence |
| `C-c m s` | Skip the current occurrence and select the next |
| `C-c m l` | Add a cursor on each line of the active region |
| `Alt`+left-click | Add or remove a secondary cursor at the clicked position |
| `C-g` or Evil Normal `Esc` | Keep just the main cursor |

Editing commands run at each cursor. Kills and unnamed Vim register contents are kept per
cursor, so yanking puts each cursor's own text back. One undo reverts the whole edit and restores
the cursor set. In Evil, occurrence selections open characterwise Visual state, and insert
sessions and `.` repeat work across the set.
Each cursor computes its edit against the same text. Overlapping deletions remove their union;
nonrectangular unions of Visual blocks keep their individual rectangles so no extra text is selected.

Compilation, grep writeback, shell filters, formatting, version-control and language-server
commands run once, using the primary cursor where a position or region is needed. Their edits
move the other cursor markers without repeating the operation. Commands replayed at each
cursor cannot start subprocesses or perform grep writeback or LSP workspace edits.

Scheme: `(cursors)` returns `(point mark active main)` entries, main first, with one-based
positions. Use `(add-cursor point [mark])`, `(remove-cursor point)`, or `(for-each-cursor thunk)`.
A custom command that acts on the editor rather than at point can set its `multiple-cursors`
procedure property to the symbol `once`.

See [live Scheme development](docs/live-scheme.md) for inline evaluation, the REPL, debugger and source navigation.

## Background jobs

`M-x list-jobs` lists active work and up to 32 recent results, retained for at most one minute.
In `*Jobs*`, `c` cancels the job under point, `RET` shows its output or error, and `q` closes the list.
`C-g` stops waiting for a job without cancelling it. Use `c` to stop the underlying work.
Closing a project or killing a buffer cancels its jobs. Failed jobs report once in the echo area.
An attached frame also lists the daemon's jobs; cancelling a daemon job there stops it on edwind.
The jobs list, project actions, tangling, and AI requests run once at the main cursor.
Commands that call `start-job` must not be replayed per cursor; mark them `multiple-cursors` `once`.
Palette file picks leave typing live for local, SSH, and edwind files. A late open does not
replace a newer window selection.

The mode line shows activity after 300 ms, with a count in the selected window and an indicator
on the job's buffer. Work with known progress shows a short bar. Set `(set-animations! #f)` to
keep indicators static; the browser also respects the system's reduced-motion preference.
`(set! job-spinner-style 'ascii)` selects the default set (`ascii`, `dots`, or `bar`).
Use `(set-job-spinner-style! 'network 'dots)` for a kind, or define your own one-cell frames with
`(define-spinner-frames! 'cycle "1234")`. See [the job API](docs/threads.md#visible-editor-jobs).

## Tabs and saved layouts

A tab is a set of split windows with its own selected window, buffer history, and window undo/redo.
Buffers are shared: closing a tab does not close its buffers or discard edits. The bar at the top
shows each tab's number and name (the project or selected buffer by default); `*` marks unsaved
changes. Left click selects a tab, and middle click closes it when the front end reports that button.

| Action | Evil | Emacs |
| --- | --- | --- |
| New tab | `:tabnew [file]` | `C-x t 2` |
| Close | `:tabclose [number]` | `C-x t 0` |
| Next / previous | `gt` / `gT` | `C-x t o` / `C-x t O` or `C-x t p` |
| Select by number | `{number}gt` or `:tabnext {number}` | `C-x t RET` |
| Move | `:tabmove [number]` | `C-x t m` |
| Rename | `:tabrename name` | `C-x t r` |
| Reopen last closed | `:tabundo` | `C-x t u` |

Tab numbers start at 1. In Evil, `:tabmove N` moves after the original tab N (`0` first, no
argument last); the Emacs command takes the final position. An empty name restores the default.

`M-x layout-save` saves the tabs, splits, and each file window's point and scroll position under a
name. `M-x layout-restore` picks a name and replaces the frame's tabs. Desktop layouts are readable
JSON under `$XDG_STATE_HOME/edwin/layouts/` (default `~/.local/state/edwin/layouts/`); the web page
uses browser storage. Layouts do not back up unsaved text. Restore only uses already-open buffers:
files must still have the recorded path and shared replicas must belong to the recorded daemon.
It never opens a file or connects to a server. Last sessions are separate for standalone Edwin
and for each daemon endpoint.
Native window zoom is a separate window preference: switching tabs or restoring a layout reflows
it at the current zoom. Saved layouts do not change the window's text size.

Restore names panes it skipped because their buffers are missing or their splits won't fit.
It collapses empty splits and drops empty tabs; if nothing can be restored, your current layout
and history stay unchanged. A later resize can still make a small terminal show just the
selected pane. The tab strip hides below four rows.
A failed session restore keeps the saved session until you explicitly save a layout
or change the layout. Winner and tab undo require the whole saved split to fit.

All three settings default to `#f`. Enable any of them in `init.scm`:

```scheme
(set! tab-bar-show-always #t)           ; show the bar even with one tab
(set! project-switch-use-tabs #t)       ; project-switch-project (SPC p p) reuses a tab per project
(set! layout-restore-last-session #t)  ; save on exit and restore on startup without file/stdin args
```

## Side-by-side diff and merge

Use `M-x diff-files`, `M-x diff-buffers`, `M-x diff-buffer-with-file`, `:diffsplit FILE`, or
`edwin --diff LEFT RIGHT`. A comparison opens in its own tab. Panes scroll together, do not wrap,
and show filler rows, line colours, and word highlights. Select a pane by clicking it or with
`C-x o` / `C-w w`. Closing the comparison returns to the opening tab without discarding edits.
Saved layouts omit comparison tabs. Replacing a comparison pane's buffer ends the comparison.
Comparison panes show image links as source text so inline previews never shift aligned rows.

| Action | Evil | Emacs (also works in Evil) |
| --- | --- | --- |
| Next / previous change | `]c` / `[c` | `C-c C-n` / `C-c C-p` |
| Take a change into this pane | `do` | `C-c C-o` |
| Push a change into the other pane | `dp` | `C-c C-d` |
| Resolve with ours / theirs / both | | `C-c 1` / `C-c 2` / `C-c 3` |
| Close comparison | `:tabclose` | `C-c C-q` |

An active selection applies the command to every hunk intersecting it; use the `C-c` chords
in Evil visual state. A merge is one ordinary undo step in the destination buffer. Snapshots
from disk, history, a revision, or the index are read-only. In a three-pane conflict only the
centre result is writable; save it normally after resolving the marker blocks.
Navigation and merging require a single cursor. Hunks use the destination file's encoding and
line endings; a hunk that cannot be represented in a Latin-1 destination is refused.

On the desktop, use `D` on a file row in Git status (`M-x vc-status`) to compare with HEAD,
or `C-c i` to compare with the Git index. In the Git or Jujutsu log, `RET` opens the revision
or change; `D` on a file row compares it with the working buffer. In Jujutsu's working-copy
change view, `D` compares with the first parent. `D` on an unmerged working file opens three
panes; `C-c c` explicitly opens conflict resolution on a working file row. You can also run
`diff-file-revision`, `diff-file-index`, or `diff-file-conflict` directly. In the undo history
view, `D` compares the selected historical state with the live buffer without checking it out.

`M-x diff-toggle-ignore-whitespace` and `M-x diff-toggle-ignore-case` change the current
comparison. Set `diff-ignore-whitespace` or `diff-ignore-case` in Scheme to default them on.
`(diff-start LEFT RIGHT)` accepts buffers or their names. `(diff-changes)` returns one list per
hunk with `(START END)` for each pane, using one-based buffer positions and exclusive ends.

Edits trigger a debounced re-diff. While it runs, the panes show an updating message and keep
their scroll anchor. Large comparisons use a worker. A pane over 8 Mi UTF-16 code units or
400,000 lines, a line over 8,192 UTF-16 code units, or a diff over the work limit is refused.
Binary files aren't supported. `/ssh:` file entry points cannot read those paths; already-open
text buffers can be compared without another file read.

## Pickers and startup

Open the command palette with **`SPC SPC`** in Evil normal or visual state (also on the
start screen), or **`C-]`** in the Emacs map. Results are grouped by source. Type a prefix to
show just one group:

| Prefix | Source |
| --- | --- |
| `b:` | Open buffers |
| `r:` | Recently visited files |
| `f:` | Project files (`project-root`, or the default file inventory) |
| `c:` | Commands, with their active key bindings |
| `n:` | Brain notes |
| `t:` | Brain tasks |

Use `C-n`/`C-p` (or the arrow keys) to move, `RET` to open or run, and `C-g` to cancel.
The other pane previews the selected item without changing the tab's window tree or history.
Brain results arrive separately and are omitted when Brain is unavailable.
SSH recent files keep their full `/ssh:…` names. The project source lists SSH files in the
background when `project-root` is remote or the current buffer visits a remote file or
directory. Highlighting an unopened SSH file reads up to 64 KiB; `RET` visits it normally.

The individual pickers still work: `M-x` for commands, `SPC b b` for buffers, `SPC f r` for
recent files, `SPC p f` for background project-file search with live preview, `SPC p g` for
project regexp hits with preview, and `SPC n r f` for Brain nodes. In candidate lists, type
part of a name (`ff` can match `find-file`). Space-separated terms can appear in any order;
matching characters are highlighted, and past picks get a recency and frequency boost. `SPC p g` still reads a
regexp for searching file contents before offering the fuzzy hit picker.

`SPC p f` streams at most 5,000 files, with a separate traversal limit for sparse or
mostly ignored trees. The picker reports when the inventory was cut short. It skips
hidden and common dependency/build directories and does not descend into directory
symlinks. `C-g` stops the listing and discards late results. On desktop, `project-root`
overrides discovery of an enclosing Git or Jujutsu workspace; otherwise Edwin starts
from the current file's directory (or its working directory) and stays there if no
workspace is found. It does not recurse into the home directory or a volume root as a
fallback. Browser frames use their saved files or the attached daemon's workspace.
With `prescient-persist-mode` on, saved picks are merged across tabs sharing browser storage
or desktop processes sharing a state directory, so one editor cannot erase another's counts.

Starting standalone Edwin without a file or piped input opens `*Edwin*`: recent files and projects,
actions for the current project, Brain's agenda and next tasks when available, key hints and release
highlights. `RET` runs the action at point, `1`–`9` open numbered items, and `q` goes to `*scratch*`.
Scratch starts empty in Markdown mode; set `initial-major-mode` and `initial-scratch-message` in
`init.scm` to customize it. The Keys section's **Getting started** entry has the Vim quick reference
and Scheme examples (`M-x edwin-getting-started`).
A restored session takes precedence. Recent projects use the same per-project tab setting as
`SPC p p`. See [start screen customization](docs/start-screen.md) to reorder, extend or disable it.

`edwin .` and `edwin DIR` open a Dired listing. The same works in a native window with
`edwin -g DIR`, and in a daemon client with `edwinclient DIR` or `edwinclient -c DIR`.
`RET` opens the entry at point, `-` or `^` goes up, and `f` prompts for a filter (enter an
empty filter to clear it). `+` creates a directory; `d` marks entries for deletion and `x`
asks before deleting them; Edwin refuses a stale listing if the directory was replaced.
On hosts without safe directory-relative deletion, Dired refuses the operation.
`find-file` starts in the listed directory and uses the same file backend. The palette's file
source and project search also start there unless a project root is configured.
The [implementation boundary](docs/live-scheme.md#where-new-behaviour-goes) uses Dired as its worked example.

## File encodings

Edwin recognizes UTF-8 and UTF-8/UTF-16 byte-order marks. Otherwise it opens malformed
UTF-8 as Latin-1, one character per byte. It writes back the buffer's encoding, BOM, and
line endings; mixed LF/CRLF endings are kept verbatim. Non-default encodings appear in the
mode line. NUL-containing data and recognized binary formats open read-only in a byte view.
`M-x revert-buffer-with-coding-system` rereads the file with a chosen encoding. Plain
`revert-buffer` keeps that override as long as the on-disk revision has not changed.
`M-x set-buffer-file-coding-system` changes the next save. Choices are `utf-8`, `utf-8-bom`,
`utf-16le`, `utf-16be`, and `latin-1`. The UTF-16 save choices write a BOM. Saving as Latin-1
refuses characters outside that encoding instead of replacing them.
Named `:w` copies preserve the format; a name for the visited file uses the normal save path.
Local saves stage regular single-link files beside the original before replacing it. A symlink
or hard link is written in place, only after encoding succeeds. Desktop and daemon file visits
refuse non-regular files and files larger than 32 MiB.

When edwind saves an ordinary visited file, it checks the last accepted bytes, file identity,
permissions visible to Node, and link count; if the file or its parent changed unexpectedly,
it refuses the save. Linux also pins the parent directory. On other hosts edwind rechecks
the canonical parent by name; this is **not** a pinned rename. No host locks out external
writers between the last check and replacement.

An explicit Unix save can still fill a previously visited **empty** file whose mode was
narrowed to owner-write-only (`0200`). The daemon verifies the original empty-byte receipt,
inode, single link, owner, group, size and modification time, and keeps `0200`. The same
parent may have lost access bits but not gained any or changed its sticky/set-ID bits.
It must still allow writing and searching. If edwind cannot get a handle to sync that
directory, it refuses before changing the file. Autosave and export do not use this exception.

On Unix, edwind keeps staged bytes owner-only and syncs the containing directory. If
the file was written but its final state or durability cannot be confirmed, inspect the
file and revert before saving again. On Windows, ordinary edwind saves inherit the target
directory's ACL: use a private directory for sensitive files. Node cannot promise a private
stage in a shared Windows directory, verify ACL changes, or sync directory entries there.
These limits concern the Node daemon, not the native Windows editor's checked writer.
Guarded excerpt saves and checked Babel exports through edwind still require Linux directory handles.

On Linux the desktop editor and the SSH file backend preserve non-UTF-8 path bytes. The Node
daemon skips names its filesystem authorization cannot represent and notes the omission in listings.
Malformed subprocess output and clipboard text are decoded with replacement and a notice.

## Project tool trust

Projects are untrusted by default. Desktop Edwin remembers the answer to “Trust this project to run
its own tools?” in the user state directory, keyed by the canonical project root. `M-x project-trust`
grants trust explicitly; `M-x project-untrust` revokes it for future operations.

- Formatters can discover executable config or plugins even when their program is outside the project.
  Until trusted, Edwin skips external formatting, including format-on-save, and saves the original text.
- Language-server autostart uses an absolute executable outside the project and does not inherit
  direnv or language search paths for an untrusted launch. This is not a sandbox for the server.
- Git writes in an untrusted project do not run project hooks or repository-defined drivers.
  Commands that require them are refused unless the project is trusted.

Editable `M-s g` results require a supported literal `rg` command. Writeback keeps the file's
encoding and line endings when the raw search rows match the decoded file. On Unix, it
also keeps filename bytes. Arbitrary shell output can be navigated but not written back.

Edwin applies LSP workspace edits only when it can verify the server's last-sent baseline for every
target. Open and sync the affected files before a workspace rename. Unsolicited server edits are
refused; an external cross-reference is opened only after you choose it and does not auto-start a
language server in the destination project.

## Known limits

- Native tree-sitter keeps a contiguous UTF-16 copy of the text. A small edit can still scan the
  prefix or move the suffix, taking time proportional to file size. A timed-out incremental parse
  is not retried synchronously at the same revision.
- The external document opener passes a private snapshot, not the editable source path.
  Successful handoffs leave the snapshot in the system temporary directory for the viewer.

## Editing files over SSH

In desktop Edwin, use `C-x C-f`, `SPC f f` or `:e` with `/ssh:host:/absolute/path` or
`/ssh:user@host#2222:/absolute/path`. You can also pass the name to `edwin -nw`. This opens a file in
your local editor; it does not require edwind on the other host. A directory opens Dired with
or without a trailing slash. `C-x C-f` offers names from the remote directory. To replace a prefilled
local directory in that prompt, clear it or type a second `/` before `ssh:`. `SPC p g` searches the
remote directory tree using Python regular expressions and the same automatic decoding as an SSH
file visit. It searches saved text, skipping binary files and files larger than 64 MiB.
`SPC p f` fuzzy-finds files under the remote project root and previews the selection.
Both commands bound traversal, skip hidden and common dependency/build directories,
and honor Git exclusions when Git is available on the remote host. `C-g` cancels a
project-file listing and stops its SSH request.
Compile, shell commands, formatters, local version control and language servers do not run against SSH paths.

Edwin uses the system OpenSSH client (`ssh.exe` on Windows) and the user's SSH config and agent.
The remote system needs a POSIX login shell and `python3` (3.8 or later). Edwin sends a helper with
each operation. Linux provides the ACL checks and atomic no-clobber renames; a host without the
needed filesystem primitives refuses the affected operation. Accept the host key and arrange
noninteractive authentication before opening files. OpenSSH runs with `BatchMode=yes`, no local
controlling terminal on Unix, and `SSH_ASKPASS_REQUIRE=never` inherited by `ProxyJump`. Custom
`ProxyCommand` launchers remain responsible for not prompting.
On Unix, SSH reuses a private `ControlMaster` socket per destination and port, with a 60-second idle
timeout. Edwin asks masters to exit when it retires their connections or shuts down. Windows uses
the same `EDWIN_SSH`/`ssh.exe` route without multiplexing because Microsoft OpenSSH does not
provide it. The file client is not available to browser frames or a client attached to a remote edwind.

Reads show progress. `C-g` abandons a foreground wait; cancel the transfer in `*Jobs*` to
stop it. Remote project search stops on channel close and has a 30-second server-side
deadline. A read is limited to 64 MiB of SSH output. `C-x C-s` or `:w` stages writes privately,
preserves the target's owner, group, mode and access metadata or refuses the save, and syncs the
replacement before reporting it saved. If the file changed or vanished, Edwin asks before
replacing it; `M-x remote-check-file` checks without writing. Edwin saves to the same directory
serialize. New files never overwrite a racing creation. For an existing file, an external writer
that ignores the lock can still win the window between Edwin's final version check and rename;
POSIX has no conditional replacement. A symlink substituted in that interval is
itself replaced; Edwin does not follow it to overwrite its target.

Before commit authorization, cancelling the upload cannot publish it. After authorization the
job waits for acknowledgement; a lost acknowledgement or forced exit reports an unknown outcome.
Edwin will not silently retry an authorized commit. Check the remote file before retrying.

By default the first save in a visit creates a private backup beside the target (`name~`, or a
versioned name if occupied). Each idle modified buffer auto-saves to its own private `#name.ID#`
sibling without overwriting the original. Visit that sibling to recover the edits; a successful
save removes only that buffer's recovery copy. `make-backup-files`, `auto-save-default`
and `remote-auto-save-delay` control this behaviour. Scheme file operations on SSH paths are asynchronous:
the command loop waits for a returned Promise, but a Scheme `begin` or `if` does not implicitly await it.

## TypeScript

edwind (`server/*.mts`) and the suites (`test/*.mts`) are TypeScript that Node 24 runs as it is: Node strips
the types at load, and `tsc -p .` (flake check `edwin-typecheck`, `--strict`) checks them. The rules that keep
that working:
- **Erasable syntax only** (`erasableSyntaxOnly`): no `enum`, `namespace`, parameter properties or `import =`.
  Stripping then leaves every line and column where it was, so stack traces and `defAt` locations match the source.
- **Class fields are `declare`d** (`declare x: T;`). A plain `x: T;` defines the field at construction and changes
  behaviour.
- **Relative imports name the `.mts` file** (`allowImportingTsExtensions`); type-only imports use `import type`.
- **`any` is marked**: every one carries `// any: <reason>`. Most are the aliases in `main.mts` (`Ed`, `Lisp`,
  `EdBuffer`, `SchemeValue`) for the core in `src`, which the server loads through `vm` and so sees untyped.
- The unit sets `NODE_COMPILE_CACHE` (`CacheDirectory=edwind`), so only the first start after a deploy
  pays for stripping (about 240 ms).

The core (`src/*.ts`) and desktop Edwin's JavaScript (`native/js/*.ts`) are TypeScript too, checked by
`tsc -p src` and `tsc -p native/js`. They are classic scripts (no `import` or `export`) that share
globals; the types they hand each other are in `src/core.d.ts`. The browser, Node's `vm` and V8 run the `NAME.js`
that `tools/strip.mts` makes beside each `NAME.ts`, so a page, desktop Edwin's build (`build.rs` refuses a missing or
stale `.js`) and the nix packages all strip first. In a checkout:

    node tools/strip.mts --in-place src native/js

`host-node.cts` loads a `.js` only when it is at least as new as its `.ts`, and strips the `.ts` itself otherwise,
so edwind and the suites need no step. `src/host-node.cts` is checked with the server (`tsc -p .`).

Packaged edwind includes an exclusive-rename binding for a first save on filesystems without
hard links. For the same capability in a source checkout, run `npm run --prefix server build:rename`
with node-gyp's Python and C/C++ toolchain installed. Without the binding, first saves require hard links.

The strip step also prepares the shared AI modules for native V8. Direct Cargo
builds on Unix need the libcurl linker library; Windows uses system WinHTTP.

On macOS, use `cargo build --locked --no-default-features` from `native/` for
the terminal editor. This build supports local pipes and PTYs; the Unix GUI
host uses Linux window-system interfaces.

## Rust desktop on Windows

The snapshot builder and the desktop binary share the platform host in `native/src/sys/`.
Windows CI checks and links both the terminal-only and GUI-enabled builds, then requires `edwin.exe --version`
to load the V8 snapshot and print the Edwin release version. To build locally, strip the JavaScript as above and run
`cargo build --locked` from `native/` (`--no-default-features` for terminal-only). Use Rust 1.100 or newer
with the native MSVC toolchain and omit `--target` so `native/.cargo/config.toml` selects V8's static release
CRT for the snapshot builder as well as the executable.

Run `edwind` separately. `edwinclient.exe` can target a running local daemon at
`\\.\pipe\edwin-USERNAME-edit`, or at a named pipe selected with `EDWIN_SOCKET` or `--socket`.

The streaming child-process backend is available on Linux and in the terminal-only macOS build.
LSP, Git/Jujutsu buffers, compile, grep, shell commands, and formatters require that backend;
the interactive Git editor bridge also uses POSIX shell and file-descriptor conventions.
Tree-sitter's grammar bundle currently uses Unix `.so` libraries,
and the external opener requires `xdg-open`. Those paths are disabled on Windows; Brain still uses the
cross-platform argv runner.

For a Linux edwind, run `edwin.exe --remote user@host:/run/user/1000/edwin/edit.sock journal.md`.
To make it the default in PowerShell, set `$env:EDWIN_SOCKET = 'ssh://user@host/run/user/1000/edwin/edit.sock'`.
Edwin runs `ssh.exe` from `PATH` in batch mode; set up keys and accept the host key first. To use WSL SSH,
set `$env:EDWIN_SSH = 'wsl.exe ssh'`. Edwin splits the override on spaces without shell quoting, so a program
path containing spaces cannot be given this way. Put the executable on `PATH` and use its name instead.

Native file saves sync a temporary sibling and rename it over the old file. The replacement inherits the
directory's ACL and replaces the named entry rather than updating other hard links or following symlinks.
New directories inherit Windows ACLs rather than Unix modes.
`edwin.exe` uses the attached Windows console: raw VT input, Unicode VT output, and the visible viewport
size. It polls the viewport every 100 ms for resize notifications because changes to the visible window
need not change the console buffer size. CI requires console logic unit tests and attempts experimental
ConPTY smoke tests separately, including SSH attach, reconnect, and startup failure. Terminal suspend/resume,
general process signal handling, and starting a local edwind with `--daemon`, `--fg-daemon`, or `-a` are not
supported on Windows.

### Releasing for Windows

The Windows release version is `[package].version` in `native/Cargo.toml`. Update it and refresh
`native/Cargo.lock` before pushing `vVERSION`. The tag must match. The **Windows release** workflow also
accepts `VERSION` (without `v`) on manual dispatch, which builds the artifacts but never publishes a release.
The archive's `VERSION` file and `edwin.exe --version` carry that version.

To build and package locally on Windows x64, use PowerShell 7.4+, Node 24, stable MSVC Rust and the Visual
Studio x64 C++ build tools (including their redistributable files). From the repository root:

```powershell
npm ci --prefix server --omit=dev --ignore-scripts --no-bin-links
npm run --prefix server build:rename
node tools/strip.mts --in-place src native/js
cargo build --manifest-path native/Cargo.toml --locked --target x86_64-pc-windows-msvc --release --features gui
./tools/package-windows.ps1 -OutputDirectory ../edwin-windows
```

Scoop downloads `edwin-VERSION-windows-x64.zip` from `vVERSION`; its `.sha256` companion contains only the
lowercase digest. The editor embeds its V8 snapshot, ICU data and shipped sources. The native host
reads shipped Scheme text on demand from the binary rather than preloading it into the snapshot.
The archive includes the app-local MSVC runtime. `edwind.cmd` uses the packaged `server/` (with production `node_modules`),
`src/` (with stripped JavaScript) and `scm/`. It needs Node 22.19.0 or newer on `PATH` (Node 24 is used
in CI), and takes the usual `--config` argument. Node is not included.

## Brain: notes and tasks

Desktop Edwin uses the **`brain` command-line client** for Brain commands. Install it on the
desktop's `PATH`; the pinned nixpkgs does not package it, and the Windows archive does not
include it. Both standalone and attached desktop frames launch it on the desktop.
Plain `edwin.exe` works without starting Node or edwind. Windows needs a real `.exe`
(not a `.cmd` or `.bat` file); a Python installation can use `python.exe` as the executable:

```scheme
(require 'brain)
(set! brain-program '("C:/Program Files/Python/python.exe" "-X" "utf8" "C:/Brain/brain_cli.py"))
;; Or a single executable, with no quoting around spaces inside the string:
;; (set! brain-program "C:/Program Files/Brain/brain.exe")
(set! brain-timeout 15)                 ; seconds; login gets at least five minutes
(set! brain-note-tags '("private"))     ; use a hiding tag your Brain identity can write
```

`M-x brain-login` delegates browser sign-in to Brain and streams its URL and prompts into
`*brain login*`. Sign-in output stays in that buffer, not the echo area or `*Messages*`.
Open the URL in a browser if Brain doesn't open it. If your client requires
typed terminal input, run `brain login` in an external terminal. Use `M-x brain-whoami` to see
the active identity and clearance and `M-x brain-logout` to sign out. These commands require a
Brain client that supports the respective subcommand. Edwin does not store a copy of the token.

Edwin cancels a CLI search when its input is superseded. JSON replies with truncated or invalid
UTF-8 stdout are refused. Ordinary CLI timeouts may include a short stderr
excerpt; journal diagnostics do not quote the service response.

The visible agenda refreshes automatically. With the standard CLI, standalone open tasks
use Brain's paginated HTTP API directly, with `BRAIN_URL` (HTTPS or loopback HTTP) and
`BRAIN_TOKEN_FILE`, or `BRAIN_OWNER_TOKEN_FILE` with `--owner`. Custom CLI adapters can expose
`tasks --offset` instead. See [standalone Brain configuration](docs/standalone.md#brain).

`SPC n r f` finds and opens nodes, `SPC n r i` inserts links, and `SPC n r b` shows backlinks.
The Node prompt also accepts Brain task references such as `task:20261201-151207`
and legacy references such as `task:45`.
`M-x brain-new-note` opens a fileless Markdown draft; saving creates or updates the held note.
`SPC n r d t` opens today's [Brain journal](docs/markdown.md#links-notes-and-tasks)
for writing; the first nonblank save requires clearance for `journal-hiding-tag`
(default `"prv"`). The standard native Brain connection can use HTTP directly;
custom CLI adapters must accept journal Markdown on stdin (`--body-file=-`).
`SPC m a` opens the agenda or open tasks, `SPC o` captures a task, and `M-x brain-task-add` adds
one directly. All three work in standalone `edwin` and in attached frames; `C-c C-c` submits
the capture and `C-c C-k` discards it. CLI note creation uses `brain-note-tags`:
no tags by default, which leaves a note open to all Brain clients. The CLI's interactive `new`
defaults and edwind's `noteTags` do not apply to `add note`.

`M-x brain-status` opens the local CLI dashboard. It shows the signed-in identity, today's
agenda (including overdue tasks), next and waiting tasks, recently changed notes, and recently
done tasks. `TAB` folds the current section; `g` refreshes without losing folds or point on an
item that is still visible. `?` opens the action menu; press a listed key to use it or `Esc` to
dismiss it. The keys work in Evil Motion state and in Emacs. Evil Normal state retains its
usual motions.

| Key | Action |
| --- | --- |
| `x`, `t`, `p` | Mark done, change state, or set priority (`SPC` clears priority) |
| `d`, `s` | Set due or scheduled date (`+3d`, `mon`, `2026-12-04`; blank clears) |
| `:`, `e` | Change tags (`+tag -tag`) or edit title |
| `b`, `RET` | Edit the body in a Markdown buffer (`C-x C-s` saves to Brain), or open the item |
| `a`, `n` | Add a next task or a blank note |
| `o`, `l` | Follow an outgoing link or list backlinks |
| `u`, `q` | Undo the last write or quit the window |

All actions are also `M-x brain-status-*` commands. The task-field keys apply the same change
to every distinct task in the active region (or Evil Visual selection), skipping notes and
headings. Reselect if a refresh changed which tasks the region covers. A refused write rolls
back its row; a timeout or unusable reply leaves the outcome unknown, so Edwin rereads the item
or lists. Check the result before retrying, especially after a creation: the retry may duplicate it.

`u` can reverse ordinary task-field and held-body edits, but cannot delete creations, rewind
recurrence, or erase completion history. Brain's note edit takes an expected revision. Its task
edit takes only a merge base, so Edwin rereads each task immediately before saving its body or
applying its inverse, and refuses if the revision or affected fields differ. This is **not atomic**:
another client can still write between that read and the merge. A reported clash does not undo
the server write or mark the draft saved. When Brain supplies the replaced body, Edwin shows it
without replacing the draft. Dirty drafts and saves in progress block killing the draft or
exiting Edwin.

The CLI adapter exposes body editing for Brain-held notes, but not title or tag edits on
notes. Use `RET` to visit a projected note's source file instead. The open and done queries
read one page (up to 200 tasks each); the recent sections show up to 20 items each. If an
installed CLI refuses a query, the section shows the error and keeps its previous rows.

**Legacy transport.** Browser frames and desktop clients attached by SSH still use the daemon's
existing `brain.readCredential`, `brain.taskCredential` and `brain.notesCredential` settings.
SSH edwind supplies Scheme config and image entries; those must not start programs on the desktop.
For a local daemon, `(set! brain-program #f)` selects its static credentials for data commands.
If the default `brain` is missing, an attached desktop also tries the old daemon path. A custom
executable that is missing, a sign-in failure, a timeout or a refusal does not switch credentials.
The note projector is unchanged.

**CLI gaps.** `search` and `recent` replace title completion; they don't offer the daemon's
partial-title/alias ranking or matching path annotations. `tasks` has no offset, so the CLI
open-task list shows up to 200 rows and marks a full page. `changes --json` does not return
the cursor on an empty response, so CLI agendas refresh with `r` or after an Edwin write.
Title/alias completion, task pagination and pushed agenda updates remain available on the
legacy transport.

## Host-supplied folds

`Ed.setBufferFolds(buffer, ranges)` replaces the closed folds in every window on that buffer, including
read-only buffers. For example, on `"Tool\noutput\nNext\n"`, `[{s: 4, e: 11}]` leaves `Tool` and `Next`
visible. Both offsets count UTF-16 code units from zero and must point to actual newline characters.
Pass a plain array of plain `{s, e}` objects, ordered and disjoint (`s < e`, then `e < next.s`).
Invalid ranges throw without replacing the previous folds. Getters or proxies that edit the buffer or
call the setter during a read are unsupported: the setter never publishes a malformed list, but it
cannot undo those side effects. `[]` clears the folds. If there are neither closed folds nor owner
targets, `[]` does nothing: it preserves the outline cycle and does not queue a draw. The setter neither
selects the buffer nor edits it. Point, mark and selection stay at their text offsets, even if hidden;
subsequent navigation uses the usual fold rules.

`Ed.getBufferFolds(buffer)` returns a detached list of the currently closed `{s, e}` ranges, including
folds made by the mode (which can also end at EOF). Immediately after a successful setter, that list is
exactly the supplied offsets in order. In Markdown, fold-all closes the owner ranges and adds
disjoint outline folds; an overlapping outline fold does not replace an owner range. Normal-state `za`
toggles a supplied fold without requiring a heading; an explicit mode binding still takes precedence.
`zo` and `zO` open a closed owner fold directly. With the owner target open, they use the outline
command at point, even if a native fold has exactly the owner's offsets. Direct owner toggles and
undo redraw on the next frame without waiting for a pending keyboard command to finish.
With owner ranges, a keyboard fold command may draw the same state twice: once from the input loop
and once from the queued draw. Buffers without owner ranges draw as before.

An edit, including undo or a remote edit, forgets the supplied ranges, open or closed. After appending
text, reinstall the full list inside the same `Ed.runCallback` as the append. It renders in `finally`:
wrapping only the append can show one unfolded frame. Without `Ed.runCallback`, keep both calls in
the same task with no synchronous render between them. Mode-created folds follow the mode's usual edit rules.

## Mail

The separately licensed [notmuch module](docs/notmuch.md) ships with Edwin. Put
`(require 'notmuch)` in `init.scm`, then type `M-x notmuch`. Standalone desktop runs
the CLI locally. Attached frames use shared edwind buffers and a process hub on the
mailbox host. Sending is disabled until a transport is configured.

## Buffer history

See [Buffer history](docs/history.md) for branching undo and the daemon journal scrubber.

## Layout

| Path | What |
| --- | --- |
| `src/*.js` | the editor, in [the page's script order](index.html) |
| `scm/*.scm` | the shipped Scheme configuration, including `emacs`, `evil`, `ai`, `init`, `notes-syntax`, `address`, `markdown`, `babel`, `brain`, programming modes (`prog`), Lisp structural editing (`lispy`), the shared navigation list (`next-error`), and language server declarations (`lsp`); fetched by `index.html` and the console from `scm/` |
| `index.html` | the page: styles and the script tags. It loads `src/*.js` and fetches `scm/*.scm` relative to itself, so serving this directory runs it, and a published copy keeps the `src/` and `scm/` paths |
| `src/host-browser.ts`, `src/host-node.cts` | the host layer (R4.1): storage, the shipped Scheme, page attributes, suspend, clipboard, scheduling. The core reaches the page only through it and through frame objects |
| `test/headless.mts` | loads and boots the editor in Node on `host-node.cts` (no page objects exist in the process) and drives it with keys |
| `test/headless.test.mts` | the headless suite: `node --test test/headless.test.mts`, or `nix build .#checks.x86_64-linux.edwin-headless` |
| `test/standalone.test.mts`, `test/row-offsets.test.mts` | boot the standalone page, edit `*scratch*`, and hit-test rendered text in private headless Chromium. `nix build .#checks.x86_64-linux.edwin-standalone` supplies DejaVu locally; external fonts are blocked. |
| `test/scheme-conformance/`, `test/scheme*.test.mts` | the portable [Edwin Scheme contract](docs/scheme-standard.md) in both evaluators, language extensions and editor-level forms (`edwin-scheme`) |
| `scm/markdown-html.scm`, `test/scheme-markdown-html.test.mts` | `(markdown->html text)`: Markdown to an HTML body for mail written in Markdown ([design](docs/design/mail-html.md#markdown-compose)), every character escaped, raw HTML as text, links only to http, https and mailto; its examples, random text checked for well-formed and safe output, and 200 KB inputs under a time bound, in both evaluators (`edwin-scheme`) |
| `test/prog.test.mts` | programming modes: `define-language` (`scm/prog.scm`), each declared file name opening in its mode with its indent and hooks, each mode's comment syntax (`set-comment-syntax!` in `scm/emacs.scm`) with `gc`, `gcc` and `M-;` using it, ws-butler trimming on save only the lines that differ from the file (`buffer-changed-lines`, `delete-trailing-blanks`, `Rope.changedLines`), and balanced brackets in Lisp buffers: typing, Replace state, `DEL`, `C-d` and `RET` keeping them balanced (`src/extras.ts`, the balance guard `balanceSpan` and `keepsBalance` in `src/editor-core.ts`) with a property test over random keys in Insert, Emacs and Replace state, one of the guard's soundness over every edit at every point of random texts against the whole text lexed again, and bounds on class scans and re-lexed text per key; the list motions `down-list`, `forward-list`, `beginning-of-defun`, `end-of-defun`, `transpose-sexps` and `up-list` (`src/editor-prims.ts`); and the Lisp modes `emacs-lisp-mode`, `lisp-mode`, `clojure-mode` and `racket-mode` (`scm/prog.scm`), each read as its dialect (`lispDialect` in `src/editor-core.ts`: character syntax, Clojure's `{ }`, imenu) and indented as its Emacs mode, against Emacs 31.1's output in `test/fixtures/indent/lisp-modes.*` (`edwin-prog`) |
| `test/structural.test.mts` | structural editing in Lisp buffers, the fix track of the Emacs-to-Edwin plan: the audit's cases by id, the Lisp lexer (character literals, `[ ]`, `#;`) through `%`, the sexp motions, `=` and show-paren, the pair and quote text objects, `ds`, `cs` and expreg through the lexer with Visual `a(` growing and the buffer kept balanced, the Lisp indenter against Emacs 31's scheme-mode and emacs-lisp-mode (`test/fixtures/indent`, gg=G on every `scm/*.scm`), `gc`, `gcc` and `M-;` sharing one comment rule (`comment-toggle-lines`), `ys`, `ds`, `cs` and Visual `S` (counts, `.`, lines, inner blanks, `f`), `%` outside Lisp passing over brackets in strings and comments (Python, TypeScript, Nix and others) with bounded work on 10,000 lines, the incremental lex against a whole one, and the worker pool's lexer (`edwin-structural`) |
| `test/lisp-indent-table.test.mts` | `(put 'NAME 'scheme-indent-function METHOD)`: the built-in Scheme indent table as the properties' defaults, adding, overriding and removing (`#f`) an entry, hostile values (negative, fractional, over 32, non-finite, strings, lists, circular lists, procedures) refused with the table unchanged, inherited object names as plain names, and 2,000 rows at the largest method, in both evaluators (`edwin-lisp-indent-table`) |
| `scm/lispy.scm`, `src/extras.ts`, `test/lispy.test.mts` | structural editing of Lisp code (lang-lispy-structural): `lispy-mode`, on in every Lisp buffer, its Normal-state keys `>` and `<` (slurp, barf), `M-r` and `M-R` (raise the expression, the list), `M-s` (splice), `M-S` (split), `M-J` (join), `M-v` (convolute) and `M-(` (wrap), and `lispy-clone`, all through `lispy--edit` in `src/extras.ts`; fixtures, every refusal, `.` and `u`, and a property of random commands on random balanced Scheme, Emacs Lisp and Clojure text keeping it balanced (`edwin-lispy`) |
| `nix/grammars.nix`, `test/grammars.py` | `edwin-grammars`: the tree-sitter grammar of each language `scm/prog.scm` declares but the Lisps, which the Lisp lexer reads (nixpkgs', Helix's for HCL and GDScript), a `parser.so` and its query files per language and `grammars.json` naming each one's mode, entry point and query kinds; the edwin package links it as `share/edwin/grammars`. Its check loads every grammar and compiles every query against it (`edwin-grammars`) |
| `test/next-error.test.mts` | the error list (`scm/next-error.scm`): a list seeded across files stepped through by `M-g n`, `M-g p`, `:cn`, `:cp` and `:cc`, its ends and refusals, clamping, a producer adding to and replacing its own list, and a visit that waits for edwind (`edwin-next-error`) |
| `test/scheme-bench.mts` | `edwin-bench`: key dispatch and plain eval in direct and generator editors, each workload within 10% of 0.5.5 on thread CPU and wall time (`--commands`). `--evaluators` warms each variant in its own V8 isolate, times both orders, and compares total thread CPU per workload, including natural GC. The median of five layout geomeans must put shadow-stack overhead at ≤10%; the generator/direct limit is 3× in the best layout. Nix pins the evaluator to one allowed CPU when possible and labels unpinned readings. |
| `src/ot.ts` | the OT library (ops, transform, rebase, undo, markers, hash) shared by edwind and its clients (E1) |
| `server/*.mts` | edwind, the text daemon (E1; see "Step E1" below) |
| `test/ot.test.mts`, `test/ot-sim.mts` | the OT properties with fast-check (`edwin-ot`; needs `NODE_PATH` at `tools/node_modules`) |
| `test/linediff.test.mts` | the line diff (`Rope.diffLines` in `src/text.ts`) and `Ed.applyLineDiff` with fast-check: the diff of A gives B, markers on unchanged lines stay (`edwin-linediff`; needs `NODE_PATH` as `edwin-ot`) |
| `test/autorevert.test.mts` | auto-revert and save supersession on the desktop program's files: another program's write reaches an unmodified buffer with point kept, a modified one's save asks, a --private session and the temporary directory are never looked at (`edwin-autorevert`) |
| `test/fs.test.mts`, `test/dired.test.mts`, `test/dired-local.test.mts` | directories: edwind's fs-* commands and their refusals, dired and find-file over edwind and over the desktop program's own files, whose listings follow their directories (`edit-dired`) |
| `test/conformance.test.mts`, `test/crash.test.mts`, `test/disk.test.mts`, `test/edit-client.mts` | the edwind gate suites (`edit-conformance`, `edit-crash`, `edit-disk`) and their client |
| `src/display.ts`, `test/display.test.mts` | the display seam (DT0, see below): frames with no page, drawn on a cell grid for a terminal or native backend, the one theme setting every frame shows, and the jump pulse as a line face (`edwin-display`) |
| `native/` | `edwin`, the desktop program (DT1 to DT4, see below): a Rust crate with its own Cargo workspace that embeds V8 and these files; `native/js/` is its JavaScript (prelude, host, terminal, window, startup), `native/src/gui/` the window, `native/src/proc.rs` its child processes (argv only, for the core's TypeScript), `native/src/syntax.rs` tree-sitter (the bundle's grammars loaded by name, texts parsed as UTF-16, queries run, a tree edited and parsed again from itself; its cargo tests parse and query a fixture per grammar, and natives.rs's draw each language's golden faces, list its golden definitions, step expreg through its nodes and re-indent its formatted fixture in the booted core), `native/src/open.rs` its opener (`xdg-open`, after the checks of what it is handed), `native/tests/` its pseudo-terminal and virtual-display suites (`cargo test`) |
| `test/daemon.test.mts` | `edwin --daemon` from the package: it returns once the socket answers, two starts give one edwind, `--wait` (`edwin-daemon`); the command lines of `edwin-daemon` and `edwind` (refusals with status 2, `--help`, bare `edwind`) |
| `test/daemon-models.test.mts` | programs.edwin.daemon's settings, credentials, hub and path (`edwin-daemon-models`, whose module part also checks daemon.hub's hubSocket and daemon.path's PATH in the unit file): the module's fragment merged into the edwind.json `edwin-daemon` writes, and no form or frame request (load, include, require, a visit, a symlink, init.scm, the models' introspection) reaching a credential's bytes |
| `src/proc.ts`, `test/proc.test.mts`, `test/fake-proc.mts` | `Ed.proc`, argv-only desktop child processes; none in web frames, edwind or image replay. `Ed.proc.envFor` revalidates allowed `.envrc` environments through `direnv export json` before reuse. The process suite exercises project trust, direnv, and the stand-in host used by other suites (`edwin-proc`). |
| `test/open.test.mts` | `Ed.openUrl` (in `src/proc.ts`): a URL or a file in the desktop's application through the host, nothing while the image replays (`edwin-open`; the opener's own checks are `native/src/open.rs`'s cargo tests) |
| `src/vc.ts`, `scm/vc-conflict.scm`, `test/vc.test.mts`, `test/vc-conflict.test.mts` | version control for git and jj: the commit message buffer (`Vc.message`, `vc-message-mode` in `scm/emacs.scm`: summary, overlong and second-line faces, comment lines, C-c C-c gives the message, C-c C-k aborts) and the runner every git and jj child goes through (`Vc.repo` finds the repository, jj first; `Vc.start` and `Vc.run` run only git and jj, hardened against the repository's own configuration, logged to `*vc-process*`); its suite with nixpkgs' git and jujutsu (`edwin-vc`); `vc-conflict-mode`, on in a visited file that holds git's or jj's conflict markers (its commands and the marker reader Scheme in `scm/vc-conflict.scm`, buffer edits that start no child): `] n` and `[ n` (C-c ^ n, C-c ^ p) go to a conflict, C-c ^ u, C-c ^ l and C-c ^ a keep ours, theirs or both, nested and malformed markers refused; `test/vc-conflict.test.mts` comparing each resolution with git merge-file's and jj resolve's, in both evaluators (`edwin-vc`) |
| `src/vc-diff.ts`, `test/vc-diff.test.mts` | diffs as files and hunks (`VcDiff.parse` over `git diff` and `jj diff --git`, with `VcDiff.gitArgs` against the user's diff configuration) and the partial patches staging applies (`VcDiff.patch`: files, hunks or lines picked, forwards to stage, reversed to unstage or discard); fast-check over real git in `edwin-vc` |
| `src/vc-git.ts`, `test/vc-git.test.mts`, `test/vc-commit.test.mts`, `test/vc-log.test.mts`, `test/vc-git-reset.test.mts`, `test/vc-git-remotes.test.mts`, `test/vc-git-sequencer.test.mts`, `test/vc-rebase.test.mts`, `test/vc-flow.test.mts`, `test/vc-blame.test.mts`, `test/vc-timemachine.test.mts`, `test/vc-todos.test.mts` | git's status buffer (`vc-status`, SPC g g, a jj workspace's log there; `git-status`, SPC g G, git's even in a colocated jj workspace): the head and its upstream, the untracked files, the conflicts, the unstaged and staged changes with their hunks, the stashes, the commits to pull and to push (or the recent ones), read with status, diff and log through the runner; TAB folds a section, a file's hunks or a hunk, `g r` reads it again keeping folds and point, C-j, C-k, `g j` and `g k` move between sections, RET visits the file at a hunk's line; s, u and x stage, unstage and discard (after asking) a file, a hunk, a whole part or the lines selected in Visual state, by name (add, reset, checkout, clean) or by a patch through `git apply`; c c, c a, c w and c f commit, amend, reword and fix up, the message written in vc-message-mode and given to `git commit -F -`; its suite over a fixture repository with every section, and `test/vc-stage.test.mts` comparing the index with the blob each action must leave, `test/vc-commit.test.mts` comparing the log after each commit; `l l` HEAD's log (`git-log`), read 256 commits a page in the background from the tip it opened on, `+` or RET on its last line the next page, and RET on a commit the revision buffer, its header, message and diff against the first parent by file and hunk, folded and stepped as the status buffer's; `test/vc-log.test.mts` paging a 1,000-commit fixture with the event loop measured; in the status and log buffers b b, b c, b n, b x and b m check out (a local branch, else detached), create, delete and rename branches, O s, O m and O h reset (hard after asking), z z, z i, z a, z p and z k stash, apply, pop and drop (a conflict or local changes in the way said with their files), t t and t x tag and delete a tag, on the commit or stash at point or one asked for; `test/vc-git-refs.test.mts` and `test/vc-git-reset.test.mts` comparing the refs, index and work tree after each; f u, f a, F u, p u and p f fetch (the upstream's remote, every remote), pull and push the current branch with its upstream (p u setting one), in the background with git's progress in `*vc-process*`, the force push asking first with an explicit lease, the transport's programs and credentials the user's alone, Scheme in `scm/worktree-git.scm` over the write interface (a device key runs them unasked, any other start asks; the push pins the commit with an explicit refspec); `test/vc-git-remotes.test.mts` against local bare remotes and a loopback HTTP server; m m, A A, _ _, r e and r u merge, cherry-pick (the commits selected, one or a range asked for), revert and rebase (onto a revision or the upstream), the same key going on with its own operation in progress, A s, _ s and r s skipping its commit and m a, A a, _ a and r a aborting it (after asking, the files whose changes they discard named), Scheme in `scm/worktree-git.scm` over the write interface, the operation in progress the status header's line and its steps left a `To rebase` section; `test/vc-git-sequencer.test.mts` taking each through a conflict to its end and to its abort; r i rebases interactively from the commit at point, the frame git's sequence editor and editor (`Vc.start`'s `edit`: git's frames on its output, the answers on its descriptor 3), the todo a text buffer in `git-rebase-todo-mode` (p, r, e, s, f and d set a commit line's action, M-k and M-j (M-p, M-n) move a step, Z Z or C-c C-c hands it to git, Z Q or C-c C-k aborts), a reword's or squash's message written in vc-message-mode; `test/vc-rebase.test.mts` reordering, squashing, rewording, stopping at an edit, dropping and aborting, and `test/vc-flow.test.mts`, phase 3's exit gate: a hunk staged and committed, an interactive rebase through a conflict resolved by vc-conflict-mode, then jj describe and squash in the same repository colocated; SPC g b (`git-blame`) blames the file the buffer visits beside it, `git blame --porcelain` of the file (of the buffer's text when it has changes not saved) read in the background into `*git-blame: PATH*` (`git-blame-mode`), a line for each of the file's with its commit's short hash, author and day, RET showing the commit in the revision buffer, `g r` blaming again; `test/vc-blame.test.mts` on a fixture history of three authors in three time zones (`edwin-vc`); SPC g t (`git-timemachine`) shows the file's committed revisions (`git log --follow`, each read with `git cat-file blob`) one at a time in `*git-timemachine: PATH*`, in the file's mode with `git-timemachine-mode` on, `p` and `n` (C-k and C-j) stepping to the older and newer one in the background with point kept on its line and column, `q` leaving; `test/vc-timemachine.test.mts` on a fixture file of four revisions renamed in the third (`edwin-vc`); the status buffer's last section, `TODOs (N)`, the `TODO:` and `FIXME:` lines of the tracked files read by one `git grep` each time the status is read, RET visiting one; `test/vc-todos.test.mts` on a fixture under a repository configuration that would change git grep's output or run a program (`edwin-vc`) |
| `src/vc-jj.ts`, `test/vc-jj.test.mts`, `test/vc-jj-ops.test.mts`, `test/vc-jj-rewrite.test.mts`, `test/vc-jj-remote.test.mts` | jj's log (`jj-log`, SPC g J, and SPC g g in a jj workspace): a change per line, node, change id, commit id, bookmarks, tags, states, description, author and date, read by `jj log --no-graph` with Edwin's template, every field a JSON value, never from the graph text; `+` or RET on the last line reads 256 more, `g r` reads it again; RET on a change shows it in `*jj-change: NAME*`, its header, description and diff (`jj diff --git`) by file and hunk, folded, stepped and visited as git's revision buffer is (VcView, shared with src/vc-git.ts), bound to its issued commit and JJ operation. Log and change reads use the last recorded working-copy snapshot, not unsnapshotted edits; a row whose operation changed requires a refresh; o, c, e, x and s on the change at point (or the one the change view shows) run jj new, describe, edit, abandon (after asking) and squash into the parent, a description written in vc-message-mode and given on standard input, a squash of two descriptions as one `--message=`, the log and view read again after each; r on a change marks it as a rebase's source and r on another rebases it with its descendants there (`jj rebase --source --onto`), S in the change view splits the file at point or the files selected off the change (`jj split` with `root-file:` filesets, the description written first), u undoes jj's last operation after naming it (after an undo, the earlier one jj undo goes back over; a snapshot of the working copy said as such), C-r redoes; f f and f a fetch (`jj git fetch`), p p pushes the bookmarks on the change at point, p c the change under a bookmark jj names, p d the deletions, in the background, a backwards or sideways move or a deletion on the remote asked first; b c, b s, b r, b d, b f, b t and b u create, set, rename, delete, forget, track and untrack a bookmark, every name given to jj quoted (`exact:` where it takes a pattern), the git jj starts for the transport given the runner's settings in its environment (`test/vc-jj-remote.test.mts`, against local bare remotes); its suites on fixture workspaces under a user jj config that reshapes jj's own log, and the operations' and rewrites' results read back with jj's own template, the graph after a rebase, its undo and its redo among them (`edwin-vc`) |
| `src/compile.ts`, `test/compile.test.mts` | `compile`: a shell command run in the project through `Ed.proc`, its output streamed into `*compilation*` with a status line on exit, `recompile` (`g r`) and `kill-compilation` (`C-c C-k`), and the places errors name in its output (rustc, tsc, gcc, nix, python) fed to next-error as they come; `grep` (`M-s g`): rg in the buffer's directory into `*grep*`, its rows the error list, and `*grep*` edited and written back (`grep-edit-mode`, `C-c C-p`, `C-c C-c` writes each changed row to its file unless the file changed since the search); the shell commands (`M-!`, `M-&`, `M-\|`, `:!`; `test/shell-command.test.mts`); its suite on `test/fake-proc.mts`, the tool logs in `test/fixtures/compile` and the tree in `test/fixtures/grep` (`edwin-compile`, with ripgrep) |
| `test/grep-edit.test.mts` | editing `*grep*` with a real rg over a throwaway tree: rows of three files written back, and the refusals (a file changed since the search, a drifted line, a visiting buffer with unsaved changes, a changed prefix or added lines) with nothing of a refused file written (`edit-grep`) |
| `test/shell-command.test.mts` | the shell commands in `src/compile.ts` (`M-!`, `M-&`, `M-\|`, `:!`, `:{range}!`) and the `!` operator in `src/evil-ex.ts`: output in the echo area or `*Shell Command Output*`, `*Async Shell Command*`, `sort` over a region, a failing filter leaving the text as it was, C-g killing the child, and the refusals (the image's replay, a web frame, no `host.proc`) (`edwin-shell-command`) |
| `src/lsp-rpc.ts`, `test/lsp-rpc.test.mts` | `LspRpc`, JSON-RPC as language servers speak it: Content-Length framing counted in UTF-8 bytes over the string chunks a child's output comes in (a header past 4096 bytes, a body past 64 MiB and a broken length refused, the connection closed), requests by id, error answers, cancellation and timeouts sending `$/cancelRequest`, the server's requests and notifications; no process of its own (the language client runs the server through `Ed.proc`); fast-check over random chunkings and a stand-in server as a real child (`edwin-lsp`) |
| `src/syntax.ts`, `test/syntax.test.mts`, `test/syntax-faces.txt`, `test/syntax-imenu.txt`, `nix/indents/`, `test/fixtures/syntax-indent` | `Ed.syntax`, a buffer's syntax tree kept in step with its text: the edits since the tree's version, joined by the edit log into one span, cross to the desktop program's tree-sitter (`host.syntax`), which parses again from the old tree; a whole parse only when the log cannot say what changed; null with no `host.syntax` (a web frame, edwind); highlighting, a lexSeg giving the shown lines the faces of the grammar's highlights captures (faces `ty`, `bi`, `pr` added for types, builtins and properties); imenu, `consult-imenu`'s definitions from the grammar's tags query (`Ed.syntax.imenu`); expreg, `SPC v` growing the selection by the nodes holding it (`Ed.syntax.nodes`, `synNodes`); indentation, TAB, `=`, `RET`, `o` and `O` in Rust, Go, C, C++, Java, C#, JSON, JavaScript, TypeScript, TSX, Python, GDScript, Nix, shell, TOML, HCL and Meson by Edwin's own indents queries (each as its formatter lays it out; YAML, nginx, Typst, NASM and Just keep the line above's blanks) (`nix/indents/`, `Ed.syntax.indent`), a level `evil-shift-width` spaces or a tab, Python's statement lines by the statement before them (`@offside`) with TAB after TAB a level down, Nix as alejandra lays it out (`@indent.inner`, `@shift`) with its '' strings never re-indented, Java's continuation lines two levels in (`@indent.twice`); Markdown fenced code highlighted with its language's grammar over the fence's background (`Ed.syntax.blockClasses`, for `src/markdown.ts`'s lexer: a tree per body, at most 32 kept, an edit in place crossing to the block's tree, bodies past 32 Ki characters plain); fast-check over edits, undo and forgotten logs and the highlighting's rules with a stand-in `host.syntax` (`edwin-syntax`); the golden faces and imenu lists of each language with the real grammars (`syntax-faces.txt`, `syntax-imenu.txt`), and each formatted fixture of `test/fixtures/syntax-indent` re-indented unchanged, are cargo tests in `native/src/natives.rs` that boot the core |
| `src/editorconfig.ts`, `test/editorconfig.test.mts` | EditorConfig: a visited file's `.editorconfig` files, read through the store from its directory up to the one with `root = true`, setting its buffer's `indent-tabs-mode`, `tab-width` and `evil-shift-width`, `fill-column`, `require-final-newline` and its trimming on save (`trim_trailing_whitespace`), again after a major mode switch; `editorconfig-properties`; globs matched by a table, not a regexp, so a hostile pattern costs its length times the path's; its suite runs the glob, parser, properties and filetree cases of editorconfig-core-c's own tests (`edwin-prog`) |
| `src/format.ts`, `scm/prog.scm`, `test/format.test.mts` | `format-buffer` (`SPC b f`, a Scheme command over `%format-buffer`): the buffer's text through its mode's formatter (`define-formatter` in `scm/prog.scm`: alejandra, rustfmt, gofmt, black, clang-format, shfmt) run through `Ed.proc` in the file's directory with its direnv environment, the output applied as a line diff (`Ed.applyLineDiff`; past its budget of 1000 changed lines, point and the markers keep their line number and column instead of their line); nothing changes when the formatter fails, and a declaration while the image replays is skipped; `format-on-save-mode`, on for the languages in `format-on-save-modes` (none by default), formats before a save typed by the user (`SPC f s`, `C-x C-s`, `:w`, `:wq`, `:x`, `ZZ`, `:wa`), through `Ed.hooks.formatOnSave` in `Ed.callInteractively`, which asks Scheme's `format-on-save-commands` and `format-on-save-buffer?` (`edwin-format`, with alejandra, black and shfmt) |
| `src/lsp.ts`, `scm/lsp.scm`, `test/lsp.test.mts` | language server sessions: `define-language-server` (skipped with a message, returning null, while the image replays), one server process per project root and server through `Ed.proc`, initialize, a crash started again with a doubling delay up to 5 times, the idle stop, shutdown and exit (KILL past their bounds, also when the program quits); `eglot`, `eglot-shutdown`, `eglot-shutdown-all`, `eglot-reconnect`, `eglot-stderr-buffer`; a scripted stand-in server and nil from nixpkgs (`edwin-lsp`) |
| `src/lsp.ts`, `test/lsp-docs.test.mts` | documents: `eglot-mode` (on by itself when a visited file's mode has a declared server), didOpen once the server is initialized (again after each start again), didChange as one range or the whole text after 500 ms or `Ed.lsp.flush`, didSave and didClose, as the server's `textDocumentSync` asks; UTF-16 positions over `\n`, `\r\n` and a lone `\r`; fast-check against a stand-in server's own copy and nil (`edwin-lsp`) |
| `src/lsp.ts`, `test/lsp-xref.test.mts` | cross references: `xref-find-definitions` (`g d`, `M-.`), `xref-find-references` (`g r`, `M-?`), `eglot-find-implementation`, `eglot-find-typeDefinition` and `eglot-find-declaration` ask the buffer's server at point (C-g quits, 10 s bound); one place of a definition's kind is visited, references and several places are listed by file in `*xref*` (`xref-mode`: RET visits, o shows, M-g n steps); `xref-go-back` (`M-,`, `C-t`) across buffers; Locations and LocationLinks, file: URIs only; a stand-in server and nil (`edwin-lsp`) |
| `src/lsp.ts`, `test/lsp-eldoc.test.mts` | hover and signature help: `eldoc` (`K` where eglot-mode is on) shows the hover at point in the echo area (C-g quits, 10 s bound); while typing (Insert, Replace or Emacs state) the active signature of the call at point, its active parameter between ‹ and ›, asked for 300 ms after the last command, one request at a time, cancelled when point moves; server text cut and its control characters blanked; a stand-in server and nil (`edwin-lsp`) |
| `src/lsp.ts`, `test/lsp-diagnostics.test.mts` | diagnostics: what the server publishes, placed in the buffer and following its edits until the next publish (a stale version dropped), counted in the mode line (`E2 W1 N3`), shown at point in the echo area; `flymake-show-buffer-diagnostics` and `flymake-show-project-diagnostics` list them (`flymake-diagnostics-buffer-mode`: RET visits, o shows), the list the error list (M-g n), redrawn on each publish with the place kept (`next-error-replace-list!`, scm/next-error.scm); no underline; a stand-in server and nil (`edwin-lsp`) |
| `src/lsp.ts`, `test/lsp-rename.test.mts` | workspace edits and rename: `eglot-rename` asks the buffer's server and applies its workspace edit (documentChanges or changes) to every file it names or to none, each file checked first (in the project, also by true name; on this machine; writable; the version and text the server made it against, a document changed or closed while it worked refused; ranges that neither run past the end nor overlap); one batch and one undo step a buffer, a file not open visited unshown, nothing saved; no file created, renamed or deleted; a stand-in server and nil (`edwin-lsp`) |
| `src/lsp.ts`, `src/complete.ts`, `test/lsp-completion.test.mts` | completion: the server's items in the completion popup before the words and file names (which it falls back to when the server has none or fails: an error answer or no answer in 10 s); while typing with `corfu-auto`, once a word has `corfu-auto-prefix` characters, one `textDocument/completion` 200 ms after the last key, cancelled by the next, the keys never waiting; the answer filtered again as the word grows (by filterText, start first, then anywhere), asked again only when incomplete; `C-SPC` and `TAB` ask and wait (also after a trigger character; C-g quits, 10 s bound); an item inserted with its textEdit (on point's line, around where it was asked, stretched over what was typed since) and additionalTextEdits, all or none, one undo step; snippets as plain text; a stand-in server and nil (`edwin-lsp`) |
| `src/lsp.ts`, `test/lsp-code-actions.test.mts` | code actions: `eglot-code-actions` asks the buffer's server for the actions at point or of the region (Evil's selection, the active region), with the diagnostics there as the server published them, lists them (the preferred first, titles cleaned and cut) and carries out the one chosen; `eglot-code-action-quickfix` the quick fixes alone, a single one at once; an action's edit applied as a rename's (all or none, one undo step a buffer, nothing saved); its command run by the server only when the server names it among its own and the user says yes, the server's `workspace/applyEdit` applied only while that command runs; no keys (M-x); a stand-in server and nil (`edwin-lsp`) |
| `src/lsp.ts`, `test/lsp-symbols.test.mts` | symbols: `consult-imenu` (`SPC i`, `M-g i`) lists the buffer's server's document symbols when it gives them (children under their parent, `outer.inner`, in the order of the text), else the buffer's own definitions as before (no server, a server starting or without them, an error, no answer in 10 s, none, the text changed meanwhile); `consult-eglot-symbols` (`SPC p s`) asks the server for the workspace's symbols matching what is typed, 200 ms after the last key, one request at a time, and visits the one chosen as a definition is visited (`M-,` comes back); a stand-in server and nil (`edwin-lsp`) |
| `scm/lsp.scm`, `src/lsp.ts`, `test/lsp-servers.test.mts` | the server table, evaluated by edwin and by each edwinclient frame alike: nixd (its nixpkgs the root's flake's, else `<nixpkgs>`), rust-analyzer, gopls, pyright, terraform-ls, clangd, typescript-language-server and harper-ls (Markdown), each found on PATH (in edwinclient the table as shipped: edwind's init.scm cannot redeclare a server there); `define-language-server`'s `:settings` (JSON as Scheme, or a procedure of the root), answered by section to `workspace/configuration` and sent in `workspace/didChangeConfiguration`; a stand-in server, and the table's nixd, pyright and harper-ls (`edwin-lsp`); stand-in `nixd`s found on PATH by edwin and edwinclient (`tests/terminal.rs`) |
| `src/lsp.ts`, `src/editor-core.ts`, `src/editor-prims.ts`, `src/file-tree.ts`, `test/lsp-watched-files.test.mts` | watched files: a server's `workspace/didChangeWatchedFiles` registrations (globs as strings or relative to a base, by kind), told of the files Edwin writes or removes through `Ed.Store`, the visited files auto-revert's look finds changed, gone or back, and the names a followed dired listing gains or loses; nothing under the temporary directory or in a --private session; no inotify (`edwin-lsp`) |
| `src/lsp.ts`, `src/proc.ts`, `test/lsp-direnv.test.mts` | Language server startup and restart use the project tool trust decision: clean environment and an absolute outside executable when untrusted, revalidated direnv environment when trusted. Visits do not wait on background startup (`edwin-lsp`). |
| `test/models.test.mts` | the model layer against a real edwind and a loopback backend (`edit-security`): credentials, http-request, backends, sample, gptel, usage, and the backends an init.scm declares, which edwind loads after its modules |
| `test/term.test.mts`, `test/native.test.mts` | the terminal encoder and decoder (with the colour-scheme reports a terminal frame follows), and the core's seams for the program: files on a disk, exit statuses, input events (`edwin-native`) |
| `docs/hub-protocol.md` | the protocol edwind speaks to a hub, the process server that runs its PTYs (R4.45) |
| `console/manifest.json` | what a page that hosts frames loads, in order: `files` (the scripts) and `scm` (the Scheme sources), with `api` 1; `edwin-web` ships it as `manifest.json` |
| `server/agent-sessions.mts`, `src/agent-sessions.ts` | daemon-owned mesh agent sessions (`agentHub: {url, tokenFile}`); `M-x agent-sessions`, Step AS1 |
| `scm/agent-tree.scm`, `src/agent-tree.ts` | the history of any running coding agent or helper as a tree, and messages to it (`docs/agents.md`) |

These files came from the published Edwin artifact (version 1791768765, 2026-10-12). From now on this directory is
the source.

## Edwin without Workbench

Since 2026-10-19 Edwin is its own repository, and Workbench depends on it, never the reverse. Edwin is the Emacs
replacement: it grows the features an Emacs user expects without depending on external extensions. Workbench uses it as an
edit.sock client.
- **No default hub.** edwind connects to a process hub only when edit.json names `hubSocket`. With none, as under
  `edwin --daemon`, it dials no process hub, and process primitives raise `hub-error` (code `unconfigured`) at once.
- **The §5 session API is gone**: `wb.mts`, `scm/wb.scm` (sessions, cards, `acp-prompt`, `shell-run`, the `wb-*`
  hooks, feature `wb-hub`), board watching, and `:card` on processes. Nothing in Workbench or here called it.
  `boardsDir` was ignored with a warning for one release; since Workbench's module stopped writing it, edwind
  refuses it like any unknown field.
- **The hub protocol is Edwin's**: `docs/hub-protocol.md` specifies what edwind speaks to a hub (version 1, the
  messages edwind already used). Workbench's wb-hub serves it unchanged; `test/fake-hub.mts` is a reference
  server, without the ACP messages it served for the session API.
- **Agent sessions** (Step AS1): `agentHub: {"url":"https://host-a:PORT","tokenFile":"/private/api-token"}`
  in edit.json configures the session API. Never put token contents in init. `M-x agent-sessions` opens the
  live shared list of the hub's sessions and of every coding agent reported to it, with their helpers beneath.
  RET on a hub session opens a read-only, structurally folded journal; on any other agent its history as a tree, from
  which `P` writes to it (`docs/agents.md`). `p` composes an ordinary durable
  Markdown draft (`C-c C-p` preview, `C-c C-k` leave retaining it). By default clients can read sessions
  and write and keep drafts, but cannot send them. With `agentHub.steer: true`, **every client admitted to
  the daemon can steer**. This includes answering permission questions, so agents running as the daemon's
  user can answer them too. Admission already permits editing the user's files through the daemon.
  Workbench v0.1.14 and later refuse prompts, mode and config changes, cancel and remove for a replaced
  session. They also refuse an answer unless its `req` and `epoch` match the published question.
  These guards are the hub's: an older Workbench hub or another server at the configured URL may lack them,
  so keep `steer` off unless the hub is known to enforce them.
  If the hub refuses a guarded action, Edwin does not retry without the guard.
  Revive is refused: the hub's revive route cannot be bound to a session incarnation.
  `C-c C-c` then sends a draft and `C-c a !` answers permissions/elicitations. Resource attachments,
  named reuse and several destinations are `agent-prompt-*` commands. Drafts live under stateDir/agent-prompts.
  Only configured prompt-store writers take the exclusive lock. Without `agentHub`, startup, recovery
  and live export use the ordinary editor paths; nothing reserves `stateDir/agent-prompts/`.
  With `agentHub` configured, the daemon's file commands refuse to open or write the hub token and daemon
  config, to keep their contents out of buffers, journals and other frames. This is not a security boundary:
  clients admitted to the daemon have its user's file access. Protect the token with file permissions.

  On NixOS, set `services.edwind.agentHub = { url = "https://hub.example"; tokenFile = "/run/secrets/agent-hub"; };`.
  The module loads the token as a systemd credential and sets `RestartPreventExitStatus=73` so the service
  does not retry when another writer owns the store. Set that restart policy on custom agent-enabled units too.
  `agent-session-open SID` returns `name:*Agent: SID*`, which any attached frame/card can show through
  `Ed.sync.open(id)` and `Ed.setWindowBuffer(buffer)`. The HTTP API does not restore the removed §5 socket API.
  For HTTP outside loopback, explicitly set `allowCleartext: true` **only on an encrypted private network**.
  For a read-only live check, run `node tools/agent-live.mts [--allow-cleartext] URL TOKEN_FILE [SID]` from this checkout
  (Node 24). Without SID it prints the session list; with SID it prints replay metrics, first/last
  60 frame-visible lines with default/all-open folds, host control state and truncation notices.
  It uses temporary state, loads no user init, installs no agent mutation commands and permits GET only.
  All-open lines are cut to 200 Unicode characters; errors exit nonzero without dumping headers.
- **Task rows carry `fields`**: every `key::` field of a task, by its lowercased key, in
  `notes-tasks`, `notes-task` and the reply of `notes-task-set`. The rows no longer single out `session`,
  `dispatched` and `target`, which only Workbench's dispatch gives a meaning.
- **`sample` takes `caller`**: the label of the request in the usage log (`[a-z0-9-]`, 1 to 32), `web` when the
  message names none. It was always `board`.
- **Edwin's own defaults**: `socket` defaults to `$XDG_RUNTIME_DIR/edwin/edit.sock` (where `edwin --daemon`
  listens; required when that is unset) and `stateDir` to `~/.local/state/edwin/edwind`, no longer Workbench's
  paths. The default backend is named `anthropic`, like the `models.anthropic` it comes from (it was
  `workbench`). The build id comes from `EDWIND_BUILD`. A CLI writer is labelled by its session alone. The
  desktop client (`edwinclient` since 2026-11-13) no longer falls back to Workbench's socket, and `--remote` must
  name the socket (`HOST:/PATH`).
- **`edwin-web` ships `manifest.json`**: the runtime's scripts and Scheme sources in load order, with `api` 1,
  so a page that hosts frames reads the list from the runtime it serves instead of keeping its own copy.
  `api` changes only when a page has to load the runtime differently.
- **The model layer speaks through pi-ai** (`@earendil-works/pi-ai`, pinned in `server/package.json`, packaged as
  `nix/edwind-deps.nix`): the `anthropic` kind is its `anthropic-messages` API and `openai` its
  `openai-completions`. Edwin keeps backends, tiers, the gate, the deadline, the retry, the tool loop, usage and
  the credential rules (R14.4–R14.7): pi-ai gets a placeholder for the key and Edwin's own `fetch`, which posts
  to the backend's URL only and puts the key in on the credential's origin. Requests now carry pi-ai's shape
  (prompt-cache marks, adaptive thinking when an effort is given). `:stream nil` no longer changes anything:
  pi-ai always streams. Iterator and generator prototypes keep only `next` read-only under the lockdown, since
  the openai SDK assigns `return` on an async generator.
- **pi agents in chat notes** (`server/agent.mts`, `scm/pi.scm`, `scm/pi-tools.scm`): `M-x pi` visits
  `pi/chat.md`; any markdown note is a chat, its session named after the buffer. C-c RET (`pi-send`) sends the text
  after the last `## You`; a pi-agent-core agent runs the loop on edwind's model layer and its text, tool calls and
  questions stream into the note as the writer `pi:<session>`. Tools are Scheme (`define-pi-tool`): `list_buffers`,
  `read_buffer`, `edit_buffer` and `eval_scheme` (both ask first: C-c RET allows, C-c C-k denies), `grep_notes`.
  `pi-steer` adds to a running agent, `pi-abort` stops it, `pi-model` changes backend and tier mid-session (pi-ai
  converts the conversation, tool calls included), `pi-forget` drops it. Sessions are saved in
  `stateDir/pi/NAME.json` (0600). gptel's commands stay as they were, one-shot, on the same model layer; they are
  in `scm/gptel.scm`, which a served frame loads, so `SPC g j` and `C-c i` run them in edwind.
- **Image generations and safe mode** (`server/image.mts`): Edwin's image is the shipped Scheme (read-only, in the
  package) plus `init.scm` plus the image log replayed on top, so a snapshot is a copy of `image.jsonl`, not a heap
  dump. `stateDir/generations/` holds the copies (`<id>.jsonl`, `index.jsonl`); one is made at every start that
  replayed cleanly, before compaction, revert, reset and rollback, and by `M-x image-checkpoint`. Equal logs share
  a copy; the newest 32 are kept (`EDWIND_IMAGE_GENERATIONS`). `M-x image-generations` lists them, `image-rollback`
  puts one back (the log before it becomes a generation too) and restarts edwind, `image-restart` restarts it alone:
  edwind exits with 75 and the service manager (`Restart=on-failure`) starts it again; the journals keep unsaved
  text. Two starts in a row that end before settling (30 s up, or a clean stop) make the next start safe mode: no
  `init.scm`, no replay, frames get a `safe-` epoch and a message; `EDWIND_SAFE=1` forces it. The epoch line keeps a
  generation floor, so entry numbers never repeat after a rollback. Entries record the build they were made in.
- **pi agents on the image** (`scm/pi-tools.scm`): `apropos`, `describe` (documentation, location, image entries,
  shipped source), `read_source` (the shipped tree only, `%edwin-source`), `image_log`, `image_define` (asks; evaluates
  definitional forms and logs them as `pi:<session>` through `%image-record`, so they persist and reach frames),
  `image_checkpoint`, `image_generations` and `image_rollback` (asks; no restart, which stays the user's).
  `eval_scheme` stays the exploratory tool: what it defines is the server's only and gone at the next start.

## Build steps

What each step built (E0-E4, DT0-DT4, edwin and edwinclient, Hypernotes H1) and the choices it made where the
spec left one open or had to deviate are in [docs/steps.md](docs/steps.md).
