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
| `M-←` / `M-→` (`M-h` / `M-l`) | Promote / demote an ATX heading and its subtree; Evil `<<` / `>>` changes the heading alone |
| `M-↑` / `M-↓` (`M-k` / `M-j`) | Move a subtree past its sibling |
| `C-x n s` / `C-x n w` | Narrow to the subtree / widen |
| `C-c C-x C-b` | Toggle or add a checkbox; nested task lists get a ` (done/total)` suffix on the parent |
| `C-c C-l` / `C-c C-o` (Evil `RET`) | Insert / follow a link |

## Links, notes and tasks

Use `[label](file.md#heading-slug)`, `[label](#heading-slug)` or a URL. Use `[label](brain:UUID)` for a brain record and `[label](brain:markdown-id:ID)` for a stable note ID from front matter or an explicit `{#ID}` heading anchor.

`SPC n r d t` / `dailies-goto-today` opens today’s Markdown daily. `SPC o` / `brain-task-capture` opens a Markdown draft; `C-c C-c` submits it to `brain`, `C-c C-k` cancels it. `SPC m a a` / `brain-agenda` views brain tasks. Markdown checkboxes and board markers do not create or update brain tasks.

GPTel and pi chat notes and `ai-chat-export` use Markdown. The chat send key is `C-c RET` in a chat note.
