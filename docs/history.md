# Buffer history

Edwin keeps two histories. The **undo tree** follows this editor's undo groups, including Evil insert sessions. The **daemon journal** follows the order in which edwind accepted batches from all writers. A local file does not acquire a journal unless it is opened through edwind.

## Undo tree

Open `M-x undo-tree-visualize`, `C-x U` (Emacs), or `g z` / `:undotree` (Evil).

- `n` / `p`, `j` / `k`, or Up / Down select rows; a numeric prefix moves multiple rows. `[` goes to the parent; `]` follows preferred redo. `v` jumps to a node number; `RET` previews the row at point.
- `*` marks the opening state; arrows identify the parent and preferred redo child. The source window previews the selected node. `d` toggles a diff from the text as it was when the view opened.
- `q` closes the view without changing the buffer. `R` checks out the previewed state and closes. A checkout changes the current branch rather than recording a new node. In a shared buffer it applies the equivalent OT edits, preserving other writers' changes where possible.
- `undo` and Evil `u` follow the parent. `undo-redo` (`C-?` in Emacs) and Evil `C-r` follow the preferred child, normally the branch most recently visited. A numeric prefix on `undo-redo` can pick a child by number (1 = oldest); Evil's count on `C-r` still repeats redo.

In both history views, large diffs are calculated in short steps so navigation stays responsive. The diff preview can omit lines or shorten long ones; it is labeled when truncated and is not a complete patch.

Shared checkout plans in slices and applies one atomic undo group per turn. Quitting the view or editing the source during checkout stops the remaining groups. Already applied groups stay committed and can be undone; an individual large group can still take longer than a normal turn.

The tree is session-local. It retains at most 500 change groups plus a root per buffer. Local edges additionally hold at most 32 Mi UTF-16 units of inserted/deleted text in total. When the tree fills, older groups and branches outside the retained root are pruned, but never the newest group. A message says so once, and `u` says so again at the oldest group that is kept. The view renders a bounded page of rows; expensive local previews use the worker pool where available. Shared undo uses up to 10,000 acknowledged batches (32 Mi UTF-16 units of deltas plus per-op accounting), plus pending edits. A fresh replica snapshot starts a new tree; use the journal for history older than the replica.

The separate editor delta log is cut to 4,096 entries and 4 Mi UTF-16 units per buffer, but not where the running command or Insert session began, so one group can hold 64 Mi units. A larger one becomes the new undo root; incremental readers rebuild from current text.

## Daemon journal

On a writable shared buffer open `M-x buffer-history`, `C-x H` (Emacs), `g H` / `:history` (Evil), or `H` in its undo tree. The daemon refuses to read or restore history if it cannot write the buffer.

- `n` / `p` go older / newer, optionally by a numeric prefix; `v` jumps to a version. `t` accepts an ISO 8601 timestamp, epoch milliseconds, or a relative time such as `5 minutes ago`. `G` selects the latest durable version. The selected version displays its timestamp and writer when recorded.
- `d` compares with the opening text. `q` leaves the live buffer alone. `R` restores the selection as a **new journal batch** and closes. A concurrent edit invalidates the restore; inspect again before retrying. The former head remains independently inspectable.

A version counts one sequenced batch, not one keystroke. A time selects the latest retained version at or before it, clamped to the retained base if too old. The journal keeps the newest 10,000 batches and can extend that window to include the last 24 hours, subject to caps of 100,000 batches and 32 Mi UTF-16 units of encoded operations, plus one base snapshot. Seek checkpoints use up to 16 Mi UTF-16 units per buffer. The retained window, including writer attribution, survives restart and compaction; explicitly killing the daemon buffer deletes its journal. Files that edwind does not journal cannot be scrubbed. History replies and restore batches are subject to the existing protocol message limits.
