# Tools for a model

A tool is a Scheme procedure a model may ask for. Make it in `init.scm`, or in
`M-x scheme-repl` to try it. The same file serves standalone Edwin and attached
frames. A tool runs where the accounts are: in edwind for an attached frame.

```scheme
(ai-make-tool 'count_words
  :description "Count the words in a text."
  :args '((text . string))
  :tier 'read
  :run (lambda (text) (length (string-split (string-trim text) " "))))
```

- `:args` is an alist of argument and type (`string`, `integer`, `number`, `boolean`,
  `array`, `object`), all required, or a JSON Schema written as an alist.
- `:run` gets the arguments in that order, `#f` for an optional one the model left
  out. The model reads the string it returns, or other data written as Scheme.
- `:tier` is `read`, `write` or `execute` (the default).

A request offers tools by name: `(ai-send messages '() '(count_words) procedure)`, or
`ai-chat-tools` for [`ai-chat`](ai-chat.md), which a preset can set. They work with every chat
provider. `(ai-tools)` lists the tools there are. The model can only call what the request offered. It may ask for tools
`ai-tool-round-limit` times in one request (20).

## The question before a tool runs

Before a write or execute tool runs, the frame that sent the request says which tool
waits. `M-x ai-review-tool` shows the call with its arguments, and the diff of a
buffer change. Type `yes` to run it, `all` to run it and every further call of this
request, or `no`; the model is told so and goes on. Cancelling the request
closes the question. `confirm-tools` in the [settings](ai-requests.md) changes
when Edwin asks.

## Tools that come with Edwin

No request offers them by itself.

| Name | Tier | |
| --- | --- | --- |
| `list_buffers`, `read_buffer` | read | The buffers named in `resources`, and no others. `ai-chat` names the buffer you send from, those in `ai-chat-context` and `ai-chat-tool-buffers`. |
| `edit_buffer`, `insert_text` | write | Change such a buffer. Nothing is saved. |
| `second-brain-search` | execute | Search up to five titles. |
| `second-brain-add` | write | Save a note. |

A buffer tool never touches a file with secrets (`.env`, keys, credential files) or
one the `file-rules` of the backend keep from it.

The second-brain tools exist when `brain` is set in `edit.json`:
`{"url": "https://brain.example", "credential": "brain-key", "noteTags": []}`. The
credential is the name of a file under `CREDENTIALS_DIRECTORY` with the key of your
agents; your own sign-in is never used. The question shows the recipient, the name
of the key, what it can see, and the query or note. A saved note gets the tag `note`
and those in `noteTags`.

## Hooks

Both are lists of procedures, set in `init.scm`. They run where the tools run.

`ai-chat-pre-tool-call-functions` get the name, the arguments (an alist) and the tier
before the question. `#f` lets the call be, an alist replaces its arguments and
`(deny "reason")` refuses it.

`ai-chat-post-tool-call-functions` get the name, the arguments, the outcome (`ok`,
`denied` or `error`) and the text. A string replaces what the model reads.

```scheme
(define (no-long-notes name args tier)
  (and (eq? name 'second-brain-add)
       (> (string-length (assq-ref args 'body)) 1000)
       '(deny "Keep the note under 1000 characters")))
(add-hook! 'ai-chat-pre-tool-call-functions 'no-long-notes)
```
