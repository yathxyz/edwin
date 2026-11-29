# Edwin

Edwin is an Emacs-like editor with Evil keys and Org, scripted in its own Scheme. It runs in a terminal, in a
window and in a web page. **edwind**, its text daemon, is one Node service that owns every text buffer on the
host; `edwinclient` and the frames of a web page attach to it, as `emacsclient` frames attach to
`emacs --daemon`, while `edwin` is the editor on its own, as `emacs` is. Workbench is one such page: its page
cards are Edwin frames.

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

See [performance measurements](docs/performance.md) for the private text, redisplay, startup and replication benchmarks, baseline distributions and trade-offs.
See [parallel Scheme and editor jobs](docs/threads.md) for the worker API, revisioned edits, and multicore benchmarks.

Standalone desktop Edwin installs modules by name: `M-x module-install RET edwin-example RET` or
`edwin --module-install edwin-example`. Review the URL, version and SHA-256 before approving. Modules run
with your rights. For fetched metadata, the index over HTTPS is the trust root: a compromised index can
authorize different code. The hash checks agreement with the index, not safety. See [modules](docs/modules.md)
for updates, removal, index configuration and loading hand-placed C, Rust or Scheme modules.

## Graphical display

The native window and browser use the selected font's programming ligatures by default. To disable them,
use `M-x toggle-ligatures` or put `(set-ligatures! #f)` in your init. The terminal's font and ligatures
are controlled by the terminal.

- `M-x image-toggle-inline` toggles the Markdown `![alt](path)` or Org `[[file:…]]` image link at point.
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

Scheme: `(cursors)` returns `(point mark active main)` entries, main first, with one-based
positions. Use `(add-cursor point [mark])`, `(remove-cursor point)`, or `(for-each-cursor thunk)`.
A custom command that acts on the editor rather than at point can set its `multiple-cursors`
procedure property to the symbol `once`.

See [live Scheme development](docs/live-scheme.md) for inline evaluation, the REPL, debugger and source navigation.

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
uses browser storage. Layouts do not back up unsaved text, but restore reuses a matching live buffer
before opening a file. Missing or refused files get an empty buffer and a message. A shared buffer can
only reopen on the daemon recorded for that reference; an older daemon without bounded opens cannot
load a new replica from a layout. Desktop clients restore notes through their attached daemon. Last
sessions are separate for standalone Edwin and for each daemon endpoint.
Native window zoom is a separate window preference: switching tabs or restoring a layout reflows
it at the current zoom. Saved layouts do not change the window's text size.

Restore asks before opening new paths outside the working directory, unusual daemon IDs, or any
`/ssh:…` path, including paths in hidden histories. Answering no leaves the current layout in place.
SSH restores run asynchronously and `C-g` cancels the read. The JSON is limited to 256 KiB, 32 tabs,
128 windows, and 20 history entries per tab or window. New files must be regular, at most 16 MiB each
and within a 64 MiB restore budget. A small terminal shows only the selected pane when splits cannot
fit, and hides the tab strip below four rows.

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

On the desktop, `M-x vc-status` and `M-x vc-log` show local Git or Jujutsu file rows. On a file
row, `d` or `RET` compares it with the indicated source; in status, `i` compares with the Git
index and `c` opens conflict resolution. `l` opens the log from status. You can also run
`diff-file-revision`, `diff-file-index`, or `diff-file-conflict` directly. In the history view,
`D` compares the selected historical state with the live buffer without checking it out.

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
recent files, `SPC p f` for project files, `SPC p g` for project regexp hits with preview, and
`SPC n r f` for Brain nodes. In candidate lists, type part of a name (`ff` can match
`find-file`). Space-separated terms can appear in any order; matching characters are
highlighted, and past picks get a recency and frequency boost. `SPC p g` still reads a
regexp for searching file contents before offering the fuzzy hit picker.
With `prescient-persist-mode` on, saved picks are merged across tabs sharing browser storage
or desktop processes sharing a state directory, so one editor cannot erase another's counts.

Starting standalone Edwin without a file or piped input opens `*Edwin*`, with recent files and
projects and, when available, today's Brain agenda. `RET` opens the current item, `1`–`9` open
numbered items, and `q` goes to `*scratch*`. Put `(set! edwin-start-screen #f)` in `init.scm`
to start in scratch instead.
A restored session takes precedence over the start screen. Recent projects use the same per-project
tab setting as `SPC p p`.

`edwin .` and `edwin DIR` open a Dired listing. The same works in a native window with
`edwin -g DIR`, and in a daemon client with `edwinclient DIR` or `edwinclient -c DIR`.
`RET` opens the entry at point, `-` or `^` goes up, and `f` prompts for a filter (enter an
empty filter to clear it). `+` creates a directory; `d` marks entries for deletion and `x`
asks before deleting them; Edwin refuses a stale listing if the directory was replaced.
On hosts without safe directory-relative deletion, Dired refuses the operation.
`find-file` starts in the listed directory and uses the same file backend. The palette's file
source and project search also start there unless a project root is configured.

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

On Linux the desktop editor and the SSH file backend preserve non-UTF-8 path bytes. The Node
daemon skips names its filesystem authorization cannot represent and notes the omission in listings.
Malformed subprocess output and clipboard text are decoded with replacement and a notice.

## Editing files over SSH

In desktop Edwin, use `C-x C-f`, `SPC f f` or `:e` with `/ssh:host:/absolute/path` or
`/ssh:user@host#2222:/absolute/path`. You can also pass the name to `edwin -nw`. This opens a file in
your local editor; it does not require edwind on the other host. A directory opens Dired with
or without a trailing slash. `C-x C-f` offers names from the remote directory. To replace a prefilled
local directory in that prompt, clear it or type a second `/` before `ssh:`. `SPC p g` searches the
remote directory tree using Python regular expressions and the same automatic decoding as an SSH
file visit. It searches saved text, skipping binary files and files larger than 64 MiB.
`SPC p f` completes remote filenames.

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

Reads show progress and `C-g` cancels the wait and stops the local SSH process. Remote project
search stops on channel close and has a 30-second server-side deadline. A read is limited to
64 MiB of SSH output. `C-x C-s` or `:w` stages writes privately, preserves the target's owner,
group, mode and access metadata or refuses the save, and syncs the replacement before reporting it
saved. If the file changed or vanished, Edwin asks before replacing it; `M-x remote-check-file`
checks without writing. Edwin saves to the same directory serialize. New files never overwrite a
racing creation. For an existing file, an external writer that ignores the lock can still win the
window between Edwin's final version check and rename; POSIX has no conditional replacement.

A dropped connection leaves edits intact and marks the buffer. Save tries a fresh connection once;
if the rename completed but its reply was lost, the retry asks before writing again.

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

## Rust desktop on Windows

The snapshot builder and the desktop binary share the platform host in `native/src/sys/`.
Windows CI checks and links both the terminal-only and GUI-enabled builds, then requires `edwin.exe --version`
to load the V8 snapshot and print `edwin DT3`. To build locally, strip the JavaScript as above and run
`cargo build --locked` from `native/` (`--no-default-features` for terminal-only). Use Rust 1.100 or newer
with the native MSVC toolchain and omit `--target` so `native/.cargo/config.toml` selects V8's static release
CRT for the snapshot builder as well as the executable.

Run `edwind` separately. `edwinclient.exe` can target a running local daemon at
`\\.\pipe\edwin-USERNAME-edit`, or at a named pipe selected with `EDWIN_SOCKET` or `--socket`.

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
The archive's `VERSION` file carries that version; `edwin.exe --version` still reports the desktop
milestone (`edwin DT3`).

To build and package locally on Windows x64, use PowerShell 7.4+, Node 24, stable MSVC Rust and the Visual
Studio x64 C++ build tools (including their redistributable files). From the repository root:

```powershell
npm ci --prefix server --omit=dev --ignore-scripts --no-bin-links
node tools/strip.mts --in-place src native/js
cargo build --manifest-path native/Cargo.toml --locked --target x86_64-pc-windows-msvc --release --features gui
./tools/package-windows.ps1 -OutputDirectory ../edwin-windows
```

Scoop downloads `edwin-VERSION-windows-x64.zip` from `vVERSION`; its `.sha256` companion contains only the
lowercase digest. The editor embeds its V8 snapshot, ICU data and shipped sources; the archive includes
the app-local MSVC runtime. `edwind.cmd` uses the packaged `server/` (with production `node_modules`),
`src/` (with stripped JavaScript) and `scm/`. It needs Node 22.19.0 or newer on `PATH` (Node 24 is used
in CI), and takes the usual `--config` argument. Node is not included.

## Brain: notes and tasks

Edwin's Brain features require the **`brain` command-line client**. Install it on the desktop's
`PATH`; the pinned nixpkgs does not package it, and the Windows archive does not include it.
The standalone editor and desktop clients of a local daemon launch it on the desktop, not in
edwind. Plain `edwin.exe` works without starting Node or edwind. Windows needs a real `.exe`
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
Brain client that supports the respective subcommand. Edwin does not configure a service URL,
store tokens or issue Brain HTTP requests on this path.

Edwin cancels a CLI search when its input is superseded. JSON replies with truncated or invalid
UTF-8 stdout are refused. A non-authentication timeout includes a short stderr excerpt, if any.

`SPC n r f` finds and opens nodes, `SPC n r i` inserts links, and `SPC n r b` shows backlinks.
`M-x brain-new-note` opens a fileless Markdown draft; saving creates or updates the held note.
`SPC m a` opens the agenda or open tasks, `SPC o` captures a task, and `M-x brain-task-add` adds
one directly. The agenda and capture keys are unchanged. CLI note creation uses `brain-note-tags`:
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
exactly the supplied offsets in order. In Org and Markdown, fold-all closes the owner ranges and adds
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

Org highlighting looks back at most 65,536 UTF-16 code units from the start of a window. If an owner
fold hides a block opener and more than that much text after it, a window starting beyond the fold
can highlight the following lines differently from one starting at the heading. Folding does not
build a block index.

## Buffer history

See [Buffer history](docs/history.md) for branching undo and the daemon journal scrubber.

## Layout

| Path | What |
| --- | --- |
| `src/*.js` | the editor, in [the page's script order](index.html) |
| `scm/*.scm` | the shipped Scheme configuration (`emacs`, `evil`, `org`, `ai`, `init`, and `notes-syntax`, `address`, `markdown`, `babel`, `brain` through `require`), fetched by `index.html` and the console from `scm/` |
| `index.html` | the page: styles and the script tags. It loads `src/*.js` and fetches `scm/*.scm` relative to itself, so serving this directory runs it, and a published copy keeps the `src/` and `scm/` paths |
| `src/host-browser.ts`, `src/host-node.cts` | the host layer (R4.1): storage, the shipped Scheme, page attributes, suspend, clipboard, scheduling. The core reaches the page only through it and through frame objects |
| `test/headless.mts` | loads and boots the editor in Node on `host-node.cts` (no page objects exist in the process) and drives it with keys |
| `test/headless.test.mts` | the headless suite: `node --test test/headless.test.mts`, or `nix build .#checks.x86_64-linux.edwin-headless` |
| `test/standalone.test.mts`, `test/row-offsets.test.mts` | boot the standalone page, edit `*scratch*`, and hit-test rendered text in private headless Chromium. `nix build .#checks.x86_64-linux.edwin-standalone` supplies DejaVu locally; external fonts are blocked. |
| `test/scheme.test.mts`, `test/scheme-editor.test.mts` | the Scheme language and editor-level forms (`edwin-scheme`) |
| `test/scheme-bench.mts` | evaluator budgets (`edwin-bench`): geometric means of median paired evaluator-thread CPU-time ratios; at most 10% shadow-stack overhead (R4.34) and 3× direct time in generator mode |
| `src/ot.ts` | the OT library (ops, transform, rebase, undo, markers, hash) shared by edwind and its clients (E1) |
| `server/*.mts` | edwind, the text daemon (E1; see "Step E1" below) |
| `test/ot.test.mts`, `test/ot-sim.mts` | the OT properties with fast-check (`edwin-ot`; needs `NODE_PATH` at `tools/node_modules`) |
| `test/conformance.test.mts`, `test/crash.test.mts`, `test/disk.test.mts`, `test/edit-client.mts` | the edwind gate suites (`edit-conformance`, `edit-crash`, `edit-disk`) and their client |
| `src/display.ts`, `test/display.test.mts` | the display seam (DT0, see below): frames with no page, drawn on a cell grid for a terminal or native backend (`edwin-display`) |
| `native/` | `edwin`, the desktop program (DT1 to DT4, see below): a Rust crate with its own Cargo workspace that embeds V8 and these files; `native/js/` is its JavaScript (prelude, host, terminal, window, startup), `native/src/gui/` the window, `native/tests/` its pseudo-terminal and virtual-display suites (`cargo test`) |
| `test/term.test.mts`, `test/native.test.mts` | the terminal encoder and decoder, and the core's seams for the program: files on a disk, exit statuses, input events (`edwin-native`) |
| `docs/hub-protocol.md` | the protocol edwind speaks to a hub, the process server that runs its PTYs (R4.45) |
| `console/manifest.json` | what a page that hosts frames loads, in order: `files` (the scripts) and `scm` (the Scheme sources), with `api` 1; `edwin-web` ships it as `manifest.json` |
| `server/agent-sessions.mts`, `src/agent-sessions.ts` | daemon-owned mesh agent sessions (`agentHub: {url, tokenFile}`); `M-x agent-sessions`, Step AS1 |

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
  live shared list; RET opens a read-only, structurally folded journal. `p` composes an ordinary durable
  Markdown draft (`C-c C-p` preview, `C-c C-k` leave retaining it). By default clients can read sessions
  and write and keep drafts, but cannot send them. With `agentHub.steer: true`, **every client admitted to
  the daemon can steer**. This includes answering permission questions, so agents running as the daemon's
  user can answer them too. Admission already permits editing the user's files through the daemon.
  Workbench v0.1.14 and later refuse prompts, mode and config changes, cancel and remove for a replaced
  session. They also refuse an answer unless its `req` and `epoch` match the published question.
  These guards are the hub's: an older Workbench hub or another server at the configured URL may lack them,
  so keep `steer` off unless the hub is known to enforce them.
  If the hub refuses a guarded action, Edwin does not retry without the guard.
  Revive has no hub-side guard: if the hub replaces the session after Edwin checks it, revive can act on the replacement.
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
- **Task rows carry `fields`**: every `key::` field (and Org property) of a task, by its lowercased key, in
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
  in `scm/gptel.scm`, which a served frame loads, so `SPC g j`, `C-c i` and Org's C-c RET run them in edwind.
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
