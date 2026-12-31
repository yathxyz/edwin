# Tools for a model

A tool is a Scheme procedure a model may ask for. How to make one is in
[the guide](ai-chat.md#a-tool).

- `:args` is an alist of argument and type (`string`, `integer`, `number`, `boolean`, `array`,
  `object`), all required, or a JSON Schema written as an alist.
- `:run` gets the arguments in that order, `#f` for an optional one the model left out. The
  model reads the string it returns, or other data written as Scheme. It runs where the
  accounts are: in edwind for a window of edwind.
- `:tier` is `read`, `write` or `execute` (the default).

A request offers the tools in `ai-chat-tools`, which a preset can set, and no others.
`(ai-tools)` lists those there are. In one request the model may ask `ai-tool-round-limit`
times (20).

## The question before a tool runs

Before a write or execute tool runs, the bottom line says which one waits, and the menu and the
line above a microagent page say so until you answer. `C-c a` and then `y`, or `M-x ai-review`,
shows the call, or the change to a buffer. `yes` runs it, `all` runs it and every further one
of this request, and `no` tells the model so, which goes on. `ai-chat-confirm-tools` changes
when Edwin asks.

## Tools that come with Edwin

No request offers them by itself.

| Name | Tier | |
| --- | --- | --- |
| `list_buffers`, `read_buffer` | read | The buffer you send from, those in `ai-chat-context` and in `ai-chat-tool-buffers`. |
| `edit_buffer`, `insert_text` | write | Change such a buffer. Nothing is saved. |
| `second-brain-search` | execute | Search up to five titles. |
| `second-brain-add` | write | Save a note. |

A buffer tool never touches a file with secrets or one the [rules](ai-backends.md#files-that-stay-here)
of the provider keep here.

The second-brain tools exist when `brain` is set in `edit.json`:
`{"url": "https://brain.example", "credential": "brain-key", "noteTags": []}`. The credential is the
name of a file under `CREDENTIALS_DIRECTORY` with the key of your agents; your own sign-in is
never used. The question shows the recipient, the name of the key, what it can see, and the
search or note. A saved note gets the tag `note` and those in `noteTags`.

## Hooks

`ai-chat-pre-tool-call-functions` get the name, the arguments (an alist) and the tier before
the question. `#f` lets the call be, an alist replaces its arguments and `(deny "reason")`
refuses it.

`ai-chat-post-tool-call-functions` get the name, the arguments, the outcome (`ok`, `denied` or
`error`) and the text. A string replaces what the model reads.

```scheme
(define (no-long-notes name args tier)
  (and (eq? name 'second-brain-add)
       (> (string-length (assq-ref args 'body)) 1000)
       '(deny "Keep the note under 1000 characters")))
(add-hook! 'ai-chat-pre-tool-call-functions 'no-long-notes)
```
