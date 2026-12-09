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
| `Tab` / `S-Tab` | Cycle local heading or fence / outline visibility; Tab aligns a table first |
| `zc`, `zo`, `zO`, `za`; `zM`, `zR` | Close, open, open recursively, toggle; close or open all |
| `M-RET` / `C-RET` | Insert a sibling heading or list item; in Emacs or Insert state, split the line at point |
| `M-←` / `M-→` (`M-h` / `M-l`) | Promote / demote an ATX heading and its subtree; Evil `<<` / `>>` changes the heading alone |
| `M-↑` / `M-↓` (`M-k` / `M-j`) | Move a subtree past its sibling |
| `C-x n s` / `C-x n w` | Narrow to the subtree / widen |
| `C-c C-x C-b` | Toggle or add a checkbox; nested task lists get a ` (done/total)` suffix on the parent |
| `C-c C-l` / `C-c C-o` (Evil `RET`) | Insert / follow a link |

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

## Links, notes and tasks

Use `[label](file.md#heading-slug)`, `[label](#heading-slug)` or a URL. Use `[label](brain:UUID)` for a brain record and `[label](brain:markdown-id:ID)` for a stable note ID from front matter or an explicit `{#ID}` heading anchor.

`SPC n r d t` / `dailies-goto-today` opens today’s Markdown daily. `SPC o` / `brain-task-capture` opens a Markdown draft; `C-c C-c` submits it to `brain`, `C-c C-k` cancels it. `SPC m a a` / `brain-agenda` views brain tasks. Markdown checkboxes and board markers do not create or update brain tasks.

GPTel and pi chat notes and `ai-chat-export` use Markdown. The chat send key is `C-c RET` in a chat note.
