# Markdown in Edwin

Markdown is Edwin’s only document format. The former note mode, its document syntax, writers, readers and chat importer are removed. Other extensions open without document-mode features. Edwin does not migrate old files.

## Runnable blocks

Open a fence with a language and optional attributes, for example:

````markdown
```scheme name=example in=numbers env=demo tangle=example.scm
(apply + numbers)
```
````

`in=other` binds the stored result of `name=other`; `in=x=other` binds it as `x`. Run the producer first. Edwin writes a fenced `result` immediately below its source, replaces it on rerun, and can remove it without changing the source. `env` selects a reusable session; `tangle=path` writes code beside the note (or to the specified path). Execution and tangling use the host’s confirmation rules.

[Inline widgets and pictures](widgets.md) are available in runnable blocks. Add `live`
to rerun after a widget edits a literal; normal execution approval still applies.

| Keys | Action |
| --- | --- |
| `C-c C-c` / `C-c C-v e` | Run block; the first key also toggles an existing checkbox |
| `C-c C-v b` / `k` / `r` / `t` | Run all / remove result / reset session / tangle |
| `C-c C-v p` | Preview a tangle target without writing it or running the note |
| `Tab` / `S-Tab` | Cycle local heading or fence / outline visibility; Tab aligns a table first |
| `zc`, `zo`, `zO`, `za`; `zM`, `zR` | Close, open, open recursively, toggle; close or open all |
| `M-RET` / `C-RET` | Insert a sibling heading or list item; in Emacs or Insert state, split the line at point |
| `M-←` / `M-→` (`M-h` / `M-l`) | Promote / demote an ATX heading and its subtree; Evil `<<` / `>>` changes the heading alone |
| `M-↑` / `M-↓` (`M-k` / `M-j`) | Move a subtree past its sibling |
| `C-x n s` / `C-x n w` | Narrow to the subtree / widen |
| `C-c C-x C-b` | Toggle or add a checkbox; nested task lists get a ` (done/total)` suffix on the parent |
| `C-c C-l` / `C-c C-o` (Evil `RET`) | Insert / follow a link |

**Tangle preview.** `M-x babel-tangle-preview` asks for a target if the note names
more than one. Editing a unique literal changes the note, not the output file.
Separators, generated indentation, repeated noweb expansions and the normalized
final newline are read-only. `RET` visits their origin. Save the note to keep
your source edits; use `babel-tangle` when you want to write the outputs.
Reopen the preview after a source reload or an ambiguous change to its fences.
The editable text uses logical character positions. For a file-backed note,
visit **all named targets** in this frame first (a visit to a missing file is
enough on hosts that can verify its absence). Preview uses only the identities
and encodings already supplied by those visits; it never opens or stats a
target, expands a path, contacts the daemon, or runs a block. Use literal
spellings as visited, absolute or relative to the note directory. Duplicate
destinations and unverifiable aliases are refused. The Scheme procedure
`(tangle-preview-bytes (current-buffer))` returns the bytes for the current
target format in hex, including any BOM and CRLF, without changing cursor or
origin offsets. A fileless note can preview logical text but has no export
destination or byte guarantee. Unknown identity or format is not treated as
UTF-8. Preview can refuse conflicting spellings among known visits; it cannot
rule out an unvisited case variant on disk.
Each preview uses the same page limits as excerpt lists: 256 writable occurrences,
1,024 pieces and 65,536 UTF-16 units of generated text. An over-limit plan is
refused, not truncated.

**Explicit export.** `babel-tangle` writes **all** named outputs from the
current note, including unsaved edits and named text included by noweb. Widen
a narrowed note first: export neither omits hidden contributors nor silently
includes text outside the restriction. It doesn't run blocks. Output uses the
target's text encoding, BOM and line endings; a character that cannot be
represented is an error. On the desktop, in an attached editor, and on a served
page, review the canonical output paths and answer with a fresh `y` or `n` in
the requesting frame. Typeahead and keyboard macros cannot approve the write.

`edwinclient -e` cannot display this review; run `babel-tangle` in an editor
frame instead. A headless edit-protocol client that implements review may
opt in with `kind: "cli"` and `caps.tangleReview: true` in `hello`. Check for
`caps.tangleReview: true` in `welcome` **before sending** an export command
or Scheme form: old daemons run their own unreviewed implementation. The call
receives an `ask` of kind `tangle-review`; compare the entire `table` of
canonical paths with the intended outputs. On the same connection, answer
that `rid` with `value: false` to decline, or with
`value: {ticket: ask.init.ticket, targets: reviewedPaths}` to commit.
Approval is single-use, expires after two minutes, and cannot be carried
over to another export, connection or editor frame.

Use literal local filenames: no home, variable, glob or remote spellings.
Unlike an ordinary file visit, export refuses linked leaves, multiply linked
targets, ambiguous case variants (including a neighbor of a missing file),
and modified target visitors. On Unix, exports also refuse set-ID and
world-writable targets. Save or revert a competing edit and rerun the
command. edwind checks write authority before reading an output, even to
determine its format. A source or target visitor that changes or is reopened
while the prompt is displayed needs a new confirmation.

All destinations are checked before the first output is written. Each file
is then checked and written separately: a conflict at a later file does not
roll back earlier writes. Desktop export and exports within edwind's notes
directory can create missing directories after confirmation. The first
missing component is rechecked before directory creation and the target
checked afterward, but creating directories is not
atomic with those checks. If another process moves or links a parent during
creation, directories can be left behind. Pre-create the directories when
their location must be fixed in advance.

At the start of a heading, or inside its `#` marker, `M-RET` inserts a sibling
before it; at its physical line end it inserts after the entry. In between, it
splits the title. Narrowing
cannot turn a partial title into a complete one: a split is refused if its
suffix is inaccessible. Evil Normal moves to line end first and enters Insert.

In Insert or Emacs state, `RET` continues a list item outside fenced code using
`notes-list-item-regexp` (captures: indentation, marker, item text). At the end
of an empty item, it removes two characters of indentation or ends the list.
`M-RET` instead recognizes a literal Markdown bullet even in a fence, and always
creates a sibling. Both preserve indentation and count up an ordered marker.
Before or inside an item's marker, `RET` is a plain line break and `M-RET` inserts
an empty item above. Where the item's text starts, both put the empty item above,
so a checkbox stays with its text; `RET` inside a checkbox does the same.

In a quote both keys start the new line with the `>` marks of this one, and a list
item continues inside them. `RET` on an empty quoted line removes the innermost `>`,
so a second `RET` ends the quote; `M-RET` always adds a line. `o` and `O` open a
plain line in a quote, as they do in a list.

`(markdown-list-continuation [literal?])` reads the physical line at point
without editing or moving point. It returns `#(sibling-prefix indent-length empty?)`
or `#f`. Indentation length is in UTF-16 code units and includes the marks of a quote around the item; an item is empty when only
whitespace follows its marker and optional checkbox. By default a checkbox must
be followed by a space, tab or line end. The literal-prefix form (`#t`, used by
`M-RET`) requires whitespace after the checkbox but also accepts JavaScript
whitespace such as a nonbreaking space.

Outline commands are live Scheme: `outline-headings.scm` contains motion and
subtree boundaries, `outline-folds.scm` the visibility commands, and
`outline-edit.scm` the text edits. Use `procedure-source` on the command itself.
The host lexer answers structural questions without retokenizing the buffer in Scheme:
`(markdown-heading-level pos)` returns 1–6 at an accessible ATX heading start,
otherwise 0 (including front matter and fenced code). `(markdown-fence-bounds pos)`
returns `(opening-line-start . closing-line-end)`, clipped at `point-max`, or
`#f` if there is no accessible opener. Both use one-based buffer positions.
`(markdown-outline-headings)` snapshots the accessible ATX headings in buffer order
as a vector of `#(start level line-end)` rows; line ends are clipped to `point-max`.
The snapshot contains no visibility decisions or fold ranges. Use the scalar
queries for local motion; the whole-outline commands request a snapshot once.

## Language servers in code fences

Use `M-x eldoc`, `M-.` (definition), or `M-?` (references) in a body, in
the note or its focused excerpt. `M-x eglot` attaches the block explicitly.
Edwin uses the server declared for the fence's editing mode and the local
note's project and trust settings. No process starts just because a fence is
displayed. Fileless, remote, shared and binary sources cannot start a server.
Edwin chooses the sibling's extension for the editing mode or a recognized
dialect (for example, `.sh` for Bash and `.cs` for C#). It refuses attachment
when no extension is known, even if a server is configured for the mode.

The server sees one unsaved sibling document per occurrence, with no
Markdown prefixes and no file created by Edwin. Two views of
the same block share diagnostics and a document. Relative imports resolve
from the note's directory. Distinct documents do not imply distinct language
scopes: for example, TypeScript treats top-level declarations in script-mode
fences as globals in the same project. An explicit `export {}` makes a
TypeScript fence a module when its declarations should stay private.
Changing the language or retiring the occurrence closes the document.
A maximum of 16 body documents can be open at once. The next attachment is
refused rather than evicting an active block. Use `C-u 0 M-x eglot-mode` in a
block, or close its note, to free a slot.

Edwin watches for a real file appearing at an active sibling name. When it
detects one, it closes the body document and never reuses that name for a
body. This is observation, not a file lock: another process can create the
file, and a server reading directly from disk could see it before Edwin
detects the collision.

Definitions in real files retain the usual file-visit protections; a
virtual name never opens a file. Signature help follows the typing caret.

In the note or a focused excerpt, `completion-at-point` can apply a server's
replacement, additional edits (for example an import), and snippet fields.
Numbered snippet fields are prompted before any text is inserted; `$0` sets
the final caret inside the expansion. A function goes in with empty parentheses
and asks for none of its parameters.
Use `eglot-rename` for a rename confined to this block and `eglot-code-actions`
for edit-only actions. Use `eglot-code-action-organize-imports` to request
import organization from servers that offer it only when asked explicitly.
`eglot-format-region` and `eglot-format-buffer` format the selection or the whole logical body.
These are not the external `format-buffer` command. Formatting preserves
line endings and the spelling of surviving Markdown prefixes wherever the
new code can be represented with them. New rows use the fence's indentation.

The editor checks every range against the document sent to the server.
Changing the note, losing the initiating window, or retiring the occurrence
cancels the edit, including while a prompt or menu is open. Success is one
undo step on the note; the edit does not save it. A range outside the body
or restriction, another document, a file operation, or an attached server
command refuses the whole edit. Unsolicited `workspace/applyEdit` requests
have no originating editor action and are refused. For a project-wide
rename, start from an actual code file instead.

## Links, notes and tasks

Use `[label](file.md#heading-slug)`, `[label](#heading-slug)` or a URL. Use `[label](brain:UUID)` for a brain record and `[label](brain:markdown-id:ID)` for a stable note ID from front matter or an explicit `{#ID}` heading anchor.

| Brain journal key | Opens |
|---|---|
| `SPC n r d t` | Today, in the machine’s local time zone |
| `SPC n r d d` | A date from the minibuffer |
| `SPC n r d y` / `SPC n r d m` | Yesterday / tomorrow |
| `[ d` / `] d` | Previous / next day with a visible entry (Normal state in a journal buffer) |

Edwin opens the earliest visible entry on the chosen local day, with point at
the end. The mode line gives its date and privacy and flags days with multiple
visible entries. A date skipped by the local time zone is refused, not
silently moved to another day. On an empty day you get a fileless Markdown
draft. `C-x C-s` creates the entry on its first nonblank save. A later save
checks the record and revision. A conflict shows Brain’s current text in the
saving frame without overwriting your draft or your comparison edits.

New entries carry the label `journal` and the hiding tag `prv`. To use
another configured hiding tag, set `(set! journal-hiding-tag "diary")`
before opening the draft. If your Brain identity lacks clearance, the draft
stays unsaved. Only `(set! journal-hiding-tag #f)` opts into writing open
entries. A buffer keeps its original privacy requirements even if the setting
changes. These rules also apply when you open the entry by ID or from Brain
status. Tasks and notes made from private journal text inherit its hiding
tags. Edwin asks before using a journal selection as a Brain search query.

Journal drafts are not autosaved to disk. Save before closing Edwin. Journal
kills and Evil text registers are local to the buffer, not saved in kill
history or copied automatically to the system clipboard. Frames belonging
to one user can share a draft; they are not a privacy boundary.

**Service limits.** Brain has no atomic “create if absent” operation.
Independent writers, or writers who cannot see one another’s entries, can
create two entries for a day. Brain also cannot pin a service identity or
require a hiding tag to remain effective throughout a write. Keep the same
Brain profile and hiding-tag configuration while editing. After creating a
private entry, Edwin reads back the record and rechecks the tag’s hiding
status. If Edwin warns that the entry may be open, check it in Brain before
retrying: the write may already have succeeded.

`SPC n j j` (`journal-today`) still visits `journal/YYYY-MM-DD.md` on disk.

`SPC o` / `brain-task-capture` opens a Markdown task draft; `C-c C-c` submits it to Brain, `C-c C-k` cancels it. `SPC m a a` / `brain-agenda` views Brain tasks. Markdown checkboxes and board markers do not create or update Brain tasks.

GPTel and pi chat notes and `ai-chat-export` use Markdown. The chat send key is `C-c RET` in a chat note.
