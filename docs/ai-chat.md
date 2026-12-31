# Ask a model from any buffer

`ai-chat` sends the selected text, or else the text up to point, and writes the
answer behind it. Nothing else is written. Point stays where it is. Type below the
answer to go on: earlier answers are sent as the model's own turns. One undo takes
an answer back whole, unless you typed while it came.

| Action | Keys | Command |
| --- | --- | --- |
| Send | `C-c i`, in Markdown also `C-c RET`, in Normal and Visual state `SPC g j` | `ai-chat` |
| Choose first how to ask | `SPC g l`; `C-u` before Send where `C-u` is Emacs' own | `ai-chat-menu` |
| Stop | `SPC g k`, in Markdown also `C-c C-k` | `ai-chat-abort` |
| Rewrite the selection | `SPC g r` | `ai-chat-rewrite`, then `ai-review-rewrite` |
| Send a buffer, region or file along | | `ai-chat-add-context` |
| Make a Markdown heading a conversation of its own | | `ai-chat-set-topic` |
| Sign in | | `ai-login` |

In the middle of a word the whole word is sent. In a narrowed buffer only what you
see is sent. The buffer needs no file and no project. When you send, the echo area
says who gets the text; when that fails, it says why. See
[model setup](ai-backends.md) for accounts and endpoints.

`ai-chat-rewrite` asks how to change the selection. When the new text is ready,
`ai-review-rewrite` shows both. `yes` puts it in place, anything else keeps the old.

## The menu

`SPC g l` shows below the text what the next request takes, a line for each key. `C-c a`
does the same on the web and in a window of edwind; in an Edwin of its own the keys for
agents begin with it.

| Group | Keys |
| --- | --- |
| Send | `s` sends, `k` stops the answer |
| Model | `m` provider and model, `i` sign in, `t` temperature, `l` most tokens in an answer, `e` reasoning effort |
| Prompt | `d` instructions, by name or in your own words, `p` preset, `n` how many of your turns are sent |
| Context | `a` add the selection or this buffer, `f` add a file, `x` remove one, `w` how it is sent |
| Tools | `u` use them or not, `o` which, `c` when to ask before one runs |
| Scope | `=` what a change counts for: this request, this buffer or everywhere |

A key changes the value and the menu stays. `s` sends, `q` or `C-g` closes it, and
`C-g` in a question goes back to it. Behind a value stands where it comes from, unless
it counts everywhere. When a comment in the text or a topic counts more than your
change, the last line says so. An answer that is coming is written on when the menu
closes.

The lines are the list `ai-chat-menu-entries`, each `(GROUP KEY WORDS SHOW DO
(VALUE . WORDS) ...)`. `SHOW` is what stands beside the words: a setting, a procedure
(its name or a `lambda`) that gives a value, or `#f`. `DO` is what the key does: a
setting is changed, a procedure is called, and a command closes the menu and runs. The
pairs say values in words. Other texts of the menu are in `ai-chat-menu-texts`. A
change shows the next time the menu is drawn:

```scheme
(set! ai-chat-menu-entries
  (append ai-chat-menu-entries
          '(("Send" "r" "Rewrite the selection" #f ai-chat-rewrite)
            ("Tools" "v" "Write while it comes" stream stream (#t . "yes") (#f . "no")))))
```

## Settings

Every setting is a Scheme variable, `ai-chat-` and its name. `set!` it in `init.scm`
or with `M-:` for every buffer. `setq-local` it for one buffer, for example in a mode
hook, or type `:(setq-local ai-chat-model "large")`:

```scheme
(set! ai-chat-backend "pi-openai-codex")
(set! ai-chat-system "Answer in plain words.")
(add-hook! 'markdown-mode-hook (lambda () (setq-local ai-chat-system 'writing)))
```

| Setting | Value |
| --- | --- |
| `backend`, `model` | Names. `#f` is the first account and its first model. |
| `system` | A text, the name of one in `directives`, a procedure that gives the text, a list of the text and turns of yours and the model's in turn, or `#f`. |
| `directives` | Texts by name: `default`, `programming`, `writing`, `rewrite`. |
| `temperature`, `max-tokens`, `effort` | Passed to the model. `#f` leaves the choice to it. |
| `stream` | `#f` waits for the whole answer. |
| `tools`, `use-tools` | [Tools](ai-tools.md) by name, and `#f` to keep them all from the model. |
| `confirm-tools` | `'auto` asks before a tool that writes or runs something, `#t` before each, `#f` never. |
| `tool-buffers` | Names of more buffers the buffer tools may use, or `'all`. They may use the buffer you send from and those in `context`. |
| `include-tool-results` | `#t` writes the tools used, and what they gave, into the buffer. |
| `context`, `use-context` | What is sent along, and whether with the `'system` text, with your turn (`'user`) or not (`#f`). |
| `num-messages` | How many of your last turns are sent. `#f` is all. |
| `track-response` | `#f` sends earlier answers as text of yours. |
| `response-separator` | The text between your turn and the answer. |
| `prompt-prefix`, `response-prefix` | Written before your next turn and before an answer, and never sent. |
| `mark-turns` | `#t` puts turns between comments in Markdown, see below. |
| `save-state` | `#t` keeps the answers and the settings of a Markdown buffer in a comment at the end of its file. |

A separator or prefix can be an alist from modes to texts:
`'((markdown-mode . "### ") (text-mode . "> "))`.

What counts more, first to last: this request, a comment in the text, the buffer, the
topic, everything else. A model belongs to the backend it was set with.

In an attached window `M-:` and `C-x C-e` evaluate in the daemon. `set!`, `define`,
`add-hook!` and `ai-chat-make-preset` reach every window from there. What is for one
buffer or asks a model runs in the window: `:(…)`, `M-x eval-in-frame`, or a command.

From Scheme, `(ai-chat-setting 'model)` is what counts here,
`(ai-chat-setting-scope 'model)` says where it comes from, and
`(ai-chat-set-setting! 'model "large" 'request)` sets it for the next request, the
`buffer` or `global`. `ai-chat-settings` lists every setting with its kind of value.

## Presets

A preset is a name for several settings:

```scheme
(ai-chat-make-preset 'prose
  :description "For stories"
  :system 'writing
  :temperature 1)
(ai-chat-make-preset 'continuity
  :parents 'prose
  :system '(:append " Check names and dates.")
  :tools '(story-note))
```

`(ai-chat-apply-preset 'prose)` sets them for all buffers, with `'buffer` or
`'request` for less. `ai-chat-remove-preset` takes back what the preset set and you
have not changed since. The variable `ai-chat-preset` only holds the name; setting it
applies nothing. `:pre` and `:post` are procedures run around it. `(:append X)`,
`(:prepend X)` and `(:function F)` start from what is set already.

## Hooks

| Hook | Its procedures |
| --- | --- |
| `ai-chat-prompt-transform-functions` | get the messages and the settings (an alist, `set-cdr!` changes one) and give the messages to send |
| `ai-chat-response-filter-functions` | get the text of an answer and give the text to write |
| `ai-chat-pre-response-hook` | run before an answer is written |
| `ai-chat-post-stream-hook` | run after each piece |
| `ai-chat-post-response-functions` | get the start and end of the finished answer |
| `ai-chat-save-state-hook` | run before the state is saved |
| `ai-chat-pre-tool-call-functions`, `ai-chat-post-tool-call-functions` | see [tools](ai-tools.md) |

A list for one buffer can hold `#t` for the procedures of all buffers:
`(setq-local ai-chat-post-response-functions '(#t my-procedure))`.

While an answer comes, a response filter is called again and again with all of the
text so far, so it can also change what came in two pieces:

```scheme
(add-hook! 'ai-chat-response-filter-functions
  (lambda (text) (regexp-replace (regexp "\\*\\*(.*?)\\*\\*") text "_$1_")))
```

## A command of your own

`(ai-chat-request PROMPT ...)` takes every setting as an option, and `:callback`,
`:buffer`, `:position` and `:in-place`. Without a callback the answer is written at
point. `#f` as the prompt is what `ai-chat` would send.

```scheme
(define-command (word-meaning word)
  "Say in the echo area what WORD means."
  (interactive "sWord: ")
  (ai-chat-request word
    :system "Explain the word in one short sentence."
    :use-context #f
    :callback (lambda (answer info)
                (when (string? answer) (message "~a" answer))))
  #f)
```

It returns at once. `ai-chat-cancel` ends what it returned. The callback gets the text
(with `:stream #t` piece by piece and then `#t`), `(tool-call . CALL)`,
`(tool-result . RESULT)`, `abort`, or `#f` when the request failed, and what is known
of the request. `ai-send` under it is described in [requests](ai-requests.md).

`(ai-chat-state)` is what the model does for this buffer: `ready`, `waiting`,
`writing`, `tool` or `error`. `(ai-chat-info)` has the backend, model, recipient,
tokens, error and place of the last answer and where point was when you asked,
`(ai-chat-tokens)` the tokens of all of them, and `(ai-chat-conversation)` what would
be sent from here.

## What is sent along

`ai-chat-add-context` adds the region or the buffer, with `C-u` a file, and a second
time takes it out again. `ai-chat-context` is the list. With `setq-local` a buffer has
one of its own. A file with secrets, or one the `file-rules` of the backend keep from
it, is refused and nothing is sent. The text of a buffer you add is sent as it is.

## Markdown

**Topics.** `ai-chat-set-topic` puts a comment under a heading. From there only the
text of that heading is sent: what stands above and beside the way to point is not.
The comment can have settings:

```markdown
# Alternate endings
<!-- ai:topic temperature="0.4" preset="prose" -->
Keep the sentences short.

## First ending
Mara leaves.

## Second ending
Mara goes back for the spare key.
```

With point after the last sentence, the second ending is sent and the first is not.

**Turns between comments.** With `ai-chat-mark-turns`, or once a buffer has such
comments, each turn stands between two and the file keeps the whole conversation.
Text between turns is not sent. A turn can have settings of its own:

```markdown
Private note.

<!-- ai:user temperature="0.4" use-tools="no" -->
Try a metaphor.
<!-- ai:end -->

<!-- ai:assistant -->
The lock had forgotten her.
<!-- ai:end -->
```

| Comment | Meaning |
| --- | --- |
| `ai:user`, `ai:assistant` … `ai:end` | A turn. |
| `ai:context` … `ai:end` | Text for the model beside your turn. |
| `ai:call`, `ai:result` | A tool the model used and what it gave, each with a fenced text below. |
| `ai:preset name="…"` | A preset for the turns that follow. |
| `ai:topic` | See above. |
| `ai:state` | What `save-state` keeps. |

A comment that is not understood counts as text, and the echo area says so. A comment
can set `preset`, `backend`, `model`, `system`, `temperature`, `max-tokens`, `effort`,
`stream`, `use-tools`, `include-tool-results`, `use-context` and `num-messages`, no
tools and no hooks. `ai-chat-define-marker` adds a comment of your own:

```scheme
(ai-chat-define-marker 'draft :body 'end
  :read (lambda (attributes text)
          (list (list 'messages (ai-chat-message 'user (string-append "My draft: " text))))))
```
