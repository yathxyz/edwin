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
UTF-8. Explicit export also refuses home, variable, glob and remote target
spellings, and checks for duplicate destinations before writing any output.
Each preview uses the same page limits as excerpt lists: 256 writable occurrences,
1,024 pieces and 65,536 UTF-16 units of generated text. An over-limit plan is
refused, not truncated.

**Writing a target on save is a separate opt-in.** In the source note, run
`M-x babel-tangle-arm-on-save`, review the source, target, mode and diff, and
confirm. Arming and typing write nothing. Use `C-x C-s` in the approving frame
to save the note and update the output; a directly invoked `save-source-at-point`
also works in a list. A Scheme call to `save-buffer` (including a wrapper
command), hook, timer, autosave, or save from another frame saves only the note.
It neither publishes nor cancels an already queued interactive save.

Approval covers one target of one source, for this frame's session only.
Changing a contributing header, reloading, renaming or killing the note, or
closing the frame cancels approval. `M-x babel-tangle-disarm-on-save` cancels it
explicitly. Saving output never edits the note or triggers another export.

Name a literal absolute path, or a path relative to the note, on the same host.
There is no home, variable, glob or command expansion. The parent must exist.
On a served frame, visit the target first (also for a not-yet-created file):
access to the source alone does not grant access to the target. An ambiguous
name, symlink or multiply linked target, dirty target buffer, or conflicting
on-disk change stops publication. Inspect the conflict and review again.

A new output uses mode `0644` under the process umask; an existing output
keeps its reviewed mode. Set-ID and world-writable targets are refused.
Creating a missing entry is exclusive. Replacing an existing entry is atomic
but **not** compare-and-swap: Edwin checks the file, staged bytes and pinned
directory immediately before rename. An outside writer can still replace the
entry, modify the stage, or move its directory between that check and the OS
rename. Do not arm an output in a directory where you cannot accept that race.

At the start of a heading, `M-RET` inserts a sibling before it; at its physical
line end it inserts after the entry. In between, it splits the title. Narrowing
cannot turn a partial title into a complete one: a split is refused if its
suffix is inaccessible. Evil Normal moves to line end first and enters Insert.

In Insert or Emacs state, `RET` continues a list item outside fenced code using
`notes-list-item-regexp` (captures: indentation, marker, item text). At the end
of an empty item, it removes two characters of indentation or ends the list.
`M-RET` instead recognizes a literal Markdown bullet even in a fence, and always
creates a sibling. Both preserve indentation and count up an ordered marker.

`(markdown-list-continuation [literal?])` reads the physical line at point
without editing or moving point. It returns `#(sibling-prefix indent-length empty?)`
or `#f`. Indentation length is in UTF-16 code units; an item is empty when only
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
the final caret inside the expansion.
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

`SPC n r d t` / `dailies-goto-today` opens today’s Markdown daily. `SPC o` / `brain-task-capture` opens a Markdown draft; `C-c C-c` submits it to `brain`, `C-c C-k` cancels it. `SPC m a a` / `brain-agenda` views brain tasks. Markdown checkboxes and board markers do not create or update brain tasks.

GPTel and pi chat notes and `ai-chat-export` use Markdown. The chat send key is `C-c RET` in a chat note.
