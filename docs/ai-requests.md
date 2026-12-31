# Settings, hooks, comments and requests

What there is beyond [the guide](ai-chat.md). All of it is Scheme.

## Settings

Each is a variable, `ai-chat-` and the name below.

| Setting | Value |
| --- | --- |
| `backend`, `model` | Names of a provider and a model. `#f` is the first account and its first model. |
| `system` | The instructions: a text, a name in `directives`, a procedure that gives the text, a list of the text and turns of yours and the model's in turn, or `#f`. |
| `directives` | Texts by name. |
| `temperature`, `max-tokens`, `effort` | Passed to the model. `#f` leaves the choice to it. |
| `stream` | `#f` waits for the whole answer. |
| `tools`, `use-tools` | [Tools](ai-tools.md) by name, and `#f` to keep them all from the model. |
| `confirm-tools` | `'auto` asks before a tool that writes or runs something, `#t` before each, `#f` never. |
| `tool-buffers` | Names of more buffers the buffer tools may use, or `'all`. They may always use the buffer you send from and those in `context`. |
| `include-tool-results` | `#t` writes the tools used, and what they gave, into the buffer. |
| `context`, `use-context` | What is sent along, and whether with the instructions (`'system`), with your turn (`'user`) or not (`#f`). |
| `num-messages` | How many of your last turns are sent. `#f` is all. |
| `track-response` | `#f` sends earlier answers as text of yours. |
| `response-separator` | The text between your turn and the answer. |
| `prompt-prefix`, `response-prefix` | Written before your next turn and before an answer, and never sent. |
| `mark-turns` | `#t` puts turns between comments in Markdown, as on a microagent page. |
| `save-state` | `#t` keeps the answers and the settings of a Markdown buffer in a comment at the end of its file. |
| `preset` | The name of the preset in use. Setting it applies nothing, `ai-chat-apply-preset` does. |

A separator or prefix can be an alist from modes to texts:
`'((markdown-mode . "### ") (text-mode . "> "))`. The hooks below are settings too.

`(ai-chat-setting-source 'model)` says where the value that counts here comes from, and
`(ai-chat-effective-settings)` gives all of them. `(ai-chat-set-setting! 'model "large" 'request)`
sets one for the next request, the `buffer` or `global`. A model belongs to the provider it
was set with.

A preset can build on others with `:parents`, and run a procedure before and after it is
applied with `:pre` and `:post`. `(:append X)`, `(:prepend X)` and `(:function F)` start from
what is set already. `ai-chat-remove-preset` takes back what the preset set and you have not
changed since:

```scheme
(ai-chat-make-preset 'careful
  :system '(:append " Check names and dates.")
  :tools '(:append (read_buffer)))
```

`microagent-mode` is Markdown with three settings of its own: `mark-turns` and
`include-tool-results` are `#t`, and `microagent-next-turn`, which moves the cursor, is one of
the `post-response-functions`. Take out in its hook what you do not want:

```scheme
(add-hook! 'microagent-mode-hook
  (lambda () (remove-hook! 'ai-chat-post-response-functions 'microagent-next-turn)))
```

To have some files open as such a page:

```scheme
(set! auto-mode-alist (cons '("\\.chat\\.md$" . microagent-mode) auto-mode-alist))
```

## Hooks

| Hook | Its procedures |
| --- | --- |
| `ai-chat-prompt-transform-functions` | get the messages and the settings (an alist, `set-cdr!` changes one) and give the messages to send |
| `ai-chat-response-filter-functions` | get the text of an answer and give the text to write |
| `ai-chat-pre-response-hook` | run before an answer is written |
| `ai-chat-post-stream-hook` | run after each piece |
| `ai-chat-post-response-functions` | get the start and end of the finished answer |
| `ai-chat-save-state-hook` | run before the state is saved |
| `ai-chat-pre-tool-call-functions`, `ai-chat-post-tool-call-functions` | see [tools](ai-tools.md#hooks) |

While an answer comes, a filter is called again and again with all of the text so far. A
list for one buffer can hold `#t` for the procedures of all buffers:
`(setq-local ai-chat-post-response-functions '(#t my-procedure))`.

## Comments

In a Markdown buffer that has such comments, only the turns between them are sent, and what
stands below the last one.

| Comment | Meaning |
| --- | --- |
| `ai:user`, `ai:assistant` … `ai:end` | A turn. `part="2"` is where an answer goes on after a tool. |
| `ai:context` … `ai:end` | Text for the model beside your turn. |
| `ai:used`, `ai:result` | A tool the model used and what it gave, each with a fenced text below. |
| `ai:preset name="…"` | A preset for the turns that follow. |
| `ai:topic` | Below a heading: what stands above that heading and beside the way to the cursor is not sent. |
| `ai:state` | What `save-state` keeps. |

A preset that a comment names runs its procedures when you send, not when the file is opened or
drawn, and its `confirm-tools` counts only where it asks more often than your own setting.

`ai:user` and `ai:topic` can set `preset`, `backend`, `model`, `system`, `temperature`,
`max-tokens`, `effort`, `stream`, `use-tools`, `include-tool-results`, `use-context` and
`num-messages`:

```markdown
# Other endings
<!-- ai:topic temperature="0.4" -->
Keep the sentences short.

## First ending
Mara leaves.

## Second ending
Mara goes back for the key.
```

From the last line the second ending is sent and the first is not.

A comment with another name is yours and is sent as you typed it, as text. One with a name from
the table that is not written like this counts as text too, and the bottom line says so when
you send.

`ai-chat-define-marker` adds a comment. `:body` says what belongs to it: `end`, the lines up to
`ai:end`; `fence`, the fenced text below; or nothing. `:read` gives what it means: `messages`,
`settings` for that turn and those after it, and `turn`, settings for that turn. Without
`:read` it is never sent:

```scheme
(ai-chat-define-marker 'note :body 'end)
(ai-chat-define-marker 'draft :body 'end
  :read (lambda (attributes text)
          (list (list 'messages (ai-chat-message 'user (string-append "My draft: " text))))))
```

## ai-chat-request

`(ai-chat-request PROMPT ...)` returns at once; `ai-chat-cancel` ends what it returned. PROMPT is
a text, a list of texts, yours and the model's in turn, a list of messages, or `#f` for what
`ai-chat` would send. It takes every setting as an option, and:

| Option | |
| --- | --- |
| `:callback` | Gets the answer, and what is known of the request. The answer is a text (with `:stream #t` piece by piece and then `#t`), `(tool-call . CALL)`, `(tool-result . RESULT)`, `abort`, or `#f` when it failed. It cannot wait, and it is not called once the buffer is killed. |
| `:buffer`, `:position` | The buffer it belongs to, and where the answer is written there. |
| `:in-place` | `#t` writes the answer over the selection or over your turn, if that has not changed meanwhile. |

`(ai-chat-state)` is what the model does for this buffer: `ready`, `waiting`, `writing`, `tool`,
`asking` (a tool waits for your yes) or `error`. `(ai-chat-info)` has the provider, model, tokens, error and place of the last answer,
and `(ai-chat-conversation)` what would be sent from here.

## ai-send

`(ai-send MESSAGES SETTINGS TOOLS PROCEDURE)` is what `ai-chat-request` is built on. It knows
nothing of buffers, presets or hooks. It calls PROCEDURE with each event of the answer and
gives a ticket for `ai-cancel`. This writes an answer at the end of `*scratch*`:

```scheme
(define (explain-pairs)
  (ai-send
    '(((role . user) (text . "Explain a Scheme pair in one sentence.")))
    '((system . "Answer in plain words.") (max-tokens . 200))
    '()
    (lambda (event)
      (case (assq-ref event 'kind)
        ((text)
         (with-current-buffer "*scratch*"
           (save-excursion (goto-char (point-max)) (insert (assq-ref event 'text)))))
        ((stop) (message "~a" (or (assq-ref event 'message) (assq-ref event 'reason))))))))
```

What messages, settings and events hold is in its help: `M-x describe-function` on `ai-send`.

`ai-transport-before-hook` and `ai-transport-after-hook` are lists of procedures. They get the
recipient, `send` or `receive`, and counts, never text or keys; the second also gets the
outcome. `(deny "reason")` from the first stops a send.
