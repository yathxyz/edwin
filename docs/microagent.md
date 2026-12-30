# AI chat and Microagent in Edwin

**In any writable text buffer**, select a passage or put point at the end of a
prompt. Press `C-c i` in Insert or Emacs state, `SPC g j` in Normal or Visual
state, or run `M-x ai-chat`. The reply appears inline. Continue by typing
below it. `C-c a` opens the action menu.

**For a dedicated session**, use `M-x microagent` or `SPC g a`. The
`*Microagent*` buffer starts in Insert state in `microagent-mode`, derived
from Markdown. Write your first prompt under **Conversation**. Press
`C-c x` to add background in **Context** and again to return to the
conversation. Use the same Send keys as everywhere else. Run `microagent`
again to return to the session.

The context stays editable and accompanies each unselected prompt. The
two section labels, model, preset and token counters stay out of the
request. The mode line shows the current model and preset, then the
provider's input and output token counts for the last completed round
when reported. A selection overrides the context and conversation for
one request. Keep the two headings intact.

## Connect once

Edwin discovers supported accounts in Pi's `auth.json`. If you're already
signed in, start typing. To add an account, press `C-c a` and choose
**Connect provider** or use `M-x microagent-login`. Type part of a provider
name, choose a login method and follow Pi's prompts. For the Codex browser
flow select `openai-codex / OAuth`. API key input is masked. Signing in
does not send your draft.

Use **Model** in the same menu to choose a model on a connected account.
The menu rereads Pi accounts when opened. You can cancel a browser login
with `M-x microagent-abort`.

## Start in scratch

1. Open `*scratch*` and enter Insert mode. Type `Give me two quieter ways to say “she was furious”.`
2. Press `C-c i`. Edwin shows the backend, model and recipient, then inserts the completed reply below your text.
3. Edit a sentence in the answer, move to its end, add a new line and type `Keep the second version. Make it colder.` Press `C-c i` again.

In an ordinary writable text buffer, Send takes the active selection alone.
Without a selection, it reads the accessible text up to point. In Evil normal
state that includes the character under the cursor. Edwin tracks assistant
text with an invisible buffer property. Editing inside a reply preserves its
role. Removing the whole span removes the role. Saving writes just the prose.
Reopening a file starts without those invisible roles. Use the marked form
below if you want to keep roles across visits.

| Action | Keys | Command |
| --- | --- | --- |
| Send | `C-c i` in Insert or `SPC g j` in Normal and Visual | `ai-chat` |
| Send in Markdown | `C-c RET` | `ai-chat` |
| Choose an action | `C-c a` or `SPC g l` | `microagent-menu` |
| Open or resume a Microagent session | `SPC g a` | `microagent` |
| Switch between context and conversation | `C-c x` in Microagent | `microagent-context` |
| Start or clear a Markdown topic | Action menu | `ai-chat-set-topic` |
| Choose provider and model | `SPC g L` | `microagent-model` |
| Connect provider | Action menu | `microagent-login` |
| Choose a preset for plain requests | Action menu | `microagent-preset-select` |
| Mark a prompt in Markdown | `SPC g p` | `microagent-prompt` |
| Cancel | `SPC g k` or Markdown `C-c C-k` | `microagent-abort` |

You can also run each command with `M-x`. Backend, model and plain preset
choices belong to the editor owner and apply across buffers. Pick `plain` to clear the preset.

## Credentials and privacy

Pi AI resolves supported entries in `$PI_CODING_AGENT_DIR/auth.json`, normally
`~/.pi/agent/auth.json`. It prefers a current Codex session. Model calls
read the store. Explicit login saves the selected provider after success. Renew
expiring sessions through Pi or `M-x microagent-login`. Claude subscription credentials
and Antigravity are excluded. See [model setup](ai-backends.md) for local servers, explicit
credentials, or configuration in `init.scm`.

Standalone Edwin runs the SDK in a private Node worker per round. Attached
frames use the credentials on edwind. A frame's scratch buffer stays local.
Only its projected messages and turn settings travel to the owner.

**Send authorizes the displayed recipient to receive the prompt.** No project,
file or second confirmation is required for scratch. Repeating Send includes
the live conversation unless you select a passage. For a saved file, review
the request with `M-x ai-review-disclosure` in the same frame. A standard
Pi profile lets you approve a one-time send of the current file prompt.
The review shows the file, recipient and exact messages. Protected files,
additional file context and configured project restrictions keep their checks.
A hook cannot use a scratch source to authorize other text.

Microagent creates no chat file or transcript journal. Job output can remain
in editor memory and usage accounting records model, token counts, timing
and status. An attached owner processes the request. Provider retention
depends on the service. Opening or saving Markdown runs no model or tool.

## Keep Markdown topics separate

Under a heading, choose **Set topic** in `C-c a` or run
`M-x ai-chat-set-topic`. Run it again to remove the topic comment.
The text of the topic begins after its comment. Nested headings act as
branches. For example, with point after the last sentence here, the
request includes the shared direction and the second ending.

```markdown
# Alternate endings
<!-- ai:topic preset="line-edit" temperature="0.4" -->
Keep the sentences short.

## First ending
Mara leaves.

## Second ending
Mara goes back for the spare key.
```

The first ending stays private. A sibling after the topic starts fresh.
You can edit `preset`, `temperature` and `max-tokens` in the comment.
Per-prompt attributes take precedence. Markdown comments cannot change
the recipient. In ordinary Markdown without topic or turn markers,
headings are just text and Send keeps the usual selection or point rule.

## Mark a conversation inside a draft

1. In a writable Markdown buffer, select a paragraph and run `M-x microagent-prompt`.
   Edwin marks the selection as context and puts point inside an empty prompt.
   Without a selection, the command inserts only the prompt at point.
2. Type a request. Run `M-x ai-chat` with point inside it. Edwin inserts
   the complete reply immediately after that prompt in a single edit.
3. Edit the answer like any paragraph. Place point below the answer and run
   `M-x microagent-prompt` again to continue. Save normally when you want to keep it.

You can also write the markers by hand. The heading and the private note in
this example stay out of the default request.

```markdown
# The spare key

Private note — decide later who changed the locks.

<!-- ai:context -->
Mara still carried the spare key. She was sad that the lock had changed.
<!-- ai:end -->

<!-- ai:user preset="line-edit" temperature="0.4" -->
Keep the first sentence. Replace the explanation with one physical detail.
<!-- ai:end -->
```

The model gets a system instruction from the preset, the excerpt as a user
message and the request as another user message. A possible insertion is

```markdown
<!-- ai:assistant -->
Mara still carried the spare key. Each night she turned it once in the air
before dropping it into the blue dish.
<!-- ai:end -->
```

## What Send includes in marked Markdown

- Edwin rebuilds all marked messages in order through the prompt at point.
  Between prompts it uses the preceding prompt. Before the first it uses the
  first. Later turns stay in the document. Sending an earlier prompt inserts
  another answer there and preserves the old answer.
- An active selection **at Send** sends only the selected text, even in a
  marked conversation. To include a persistent excerpt, use `ai:context`,
  clear the selection and send from the prompt.
- Put each marker on its own line at column zero, with spaces and double
  quotes as shown. Close each user, assistant and context region with
  `<!-- ai:end -->`. Use fenced code to show literal examples. The scanner
  skips backtick and tilde fences, initial YAML front matter and block comments.
  It recognizes this small convention without parsing arbitrary embedded HTML.
  Markdown renderers may hide comments but the region bodies remain visible.
- The current user marker overrides the topic defaults. The built-in
  `line-edit` asks the model to preserve voice and point of view. Omit
  `preset` for plain chat. Use `temperature="0.4"` (0–2), `max-tokens="256"`
  (1–65536) or `tools="off"` for one turn. Provider limits may be lower.
  Markdown cannot register a backend, define a tool or evaluate Scheme.

Use `M-x list-jobs` to monitor a request or press `c` there to cancel.
Only one request runs per buffer. Cancellation, an incomplete response, a
budget stop or an intervening edit discards the pending insertion. Already
executed tool effects cannot be undone by cancellation. There is no autosave.

## Add a local continuity tool

The preset list is deliberately separate from broad agent presets. Only add
tools you trust for **any** document whose prompt you choose to send. A
document can select a named preset. Read tools in it can run automatically.
Edwin still requires review for write and execute tools. The default list
exposes no tools and passes no editor buffer as a tool resource.

Evaluate this example in `M-x scheme-repl` on the editor owner. It shares one
invented fact and reads no files.

```scheme
(begin
  (define story-note
    (ai-tool 'story-note "Look up a continuity fact by chapter and keyword."
      '((chapter . integer) (query . string)) 'read
      (lambda (args scope cancel)
        (if (and (= (assq-ref args 'chapter) 4)
                 (equal? (assq-ref args 'query) "blue dish"))
            "The blue dish broke on moving day. She kept the largest piece."
            "No matching note."))))
  (set! microagent-presets
    (cons (list "continuity" (cons 'tools (list story-note)))
          microagent-presets)))
```

Now add a prompt below the assistant answer.

```markdown
<!-- ai:user preset="continuity" -->
Use story-note with chapter 4 and query "blue dish". Suggest one correction.
<!-- ai:end -->
```

If the model calls the tool, the finished turn includes records like these
and the assistant's response.

````markdown
<!-- ai:call id="c1" name="story-note" -->
```json
{"chapter":4,"query":"blue dish"}
```

<!-- ai:result id="c1" outcome="ok" -->
```json
"The blue dish broke on moving day. She kept the largest piece."
```
````

Each record ends with its JSON fence. For parallel calls, keep the calls
together followed by matching results in the same order. Outcomes are `ok`
(the default), `error` or `denied`. On the next send Edwin turns those records
back into provider calls and tool messages. Editing a record changes what the
model sees. It never authorizes or repeats a call. A new model response can
request a fresh call if tools are enabled. Results become part of the document,
so review them before sharing it.

## Extension points and limits

`scm/microagent.scm` maps regions to `ai-region` snapshots and ordinary
`ai-message` values in a temporary `ai-session`. Plain chat uses `ai-request`
and `ai-collect`. Tool presets use [ai-run-turn](ai-tools.md) with up to eight
model rounds and sixteen calls per send. A preset can supply `system`,
`temperature`, `max-tokens`, `tools` and an ordered `transforms` list.
[Request transforms and hooks](ai-sessions.md) receive normal messages.
Preserve source snapshots when transforming file text. Trusted hooks can add
context beyond the default projection.

Live tools and recorded tool history require a loopback backend. The document
cannot opt out of those checks.

A trusted Scheme procedure can change assistant text before insertion. For
example, to strip leading and trailing spaces from each completed reply, use

```scheme
(set! microagent-reply-filter string-trim)
```

Restore `#f` to preserve the original text. Markdown quoting runs after the
filter. For input changes, use the preset's `transforms` or `ai-before-request-hook`.
The provider receives ordinary messages and structured tool calls.

## Other AI commands

The editable workflow replaces the old GPTel and Pi chat commands in native
and attached Edwin. Existing saved notes and sessions remain untouched.
`ai-chat-new-log` provides a read-only transcript for queued jobs and reviewed ACP
handoffs. `ai-agent` scopes reviewed tools to a file. Both share the owner’s
request primitives. Browser-only artifacts still have their separate GPTel
interface. The lower-level `gptel-request` function remains available to
existing Scheme callers.
