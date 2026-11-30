# Edwin release highlights

## Unreleased

- [Markdown](markdown.md) is Edwin's only structured note format. Outline editing,
  note links, tasks, Babel, and saved chats use Markdown.
- `SPC o` and `M-x brain-task-add` use the local `brain` CLI in standalone
  Edwin. No daemon is needed for capture, agenda, open tasks or Brain search.
- Standalone desktop Edwin runs Markdown Babel blocks locally after
  confirmation and can tangle them to reviewed files. Shared notes still use
  edwind's Babel and process hub.
- Saved gptel and pi notes work in a fresh standalone workspace. AI requests
  that use edwind's session and disclosure policy explain how to connect.
- [Share a buffer as an offline HTML file](embed.md) or mount Edwin in a page.
  Shared Markdown includes opt-in Scheme runs and can be edited and downloaded.

- Attached gptel and pi check file disclosure through the same policy as AI
  chat. Approvals belong to the initiating editor frame. Model-supplied
  Scheme is hidden by default; enabling it requires full-code review per call.
- ACP launches bind the reviewed executable and directory. Explicit exports
  omit Scheme-generated prompts, and approved rewrites wait for the journal.

- Attached Edwin has [plain AI chat and Scheme sessions](ai-sessions.md).
  Import a saved edwind pi log without changing the original.
  The new request path checks context before sending it to a model.
- `M-x ai-agent` runs scoped local tools in Scheme. Review edits and opt-in
  Brain operations with `M-x ai-review-tool`. See [the worked examples](ai-tools.md).
- Attached Edwin can [preview local inline fills](ai-completion.md) before
  existing text. Accept a word, a line, or the rest; automatic suggestions are
  opt-in and Corfu keeps its keys.
- In attached desktop Edwin, [use a reviewed ACP agent in the same AI chat](ai-external.md).
  Switching drivers keeps the transcript without replaying it.

## 0.1.8

- Language servers, tree-sitter and editable project search.
- Git and Jujutsu views, side-by-side diffs and three-pane conflict resolution.
- Live Scheme tools, ligatures and inline images.

## 0.1.7

- SSH saves work on filesystems without extended attributes.
- Package builds work on those filesystems too.

## 0.1.6

- Open non-UTF-8 and SSH files; open directories from the command line.
- Fuzzy palette, a start screen, tabs and saved layouts.
- Undo history, multiple cursors and installable modules.
