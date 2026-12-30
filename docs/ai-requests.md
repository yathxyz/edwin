# Send a request from Scheme

`(ai-send MESSAGES SETTINGS TOOLS PROCEDURE)` sends messages to a model and calls
PROCEDURE with each event of the answer while the model writes. It runs in the
frame, standalone or attached, needs no buffer, file or project, and returns a
ticket at once. `(ai-cancel TICKET)` ends the request; so do closing its frame and
losing the connection to edwind. [`ai-chat-request`](ai-chat.md) is built on it: it adds
the settings, hooks and presets of `ai-chat` and writes into a buffer.

This writes an answer at the end of `*scratch*` as it comes:

```scheme
(define answer-ticket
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

**Messages** are alists. `role` is `user` or `assistant`, `text` a string. An
assistant message that used tools has `calls`, a list of alists with `id`, `name`,
`arguments` (JSON text), `outcome` (`ok`, `denied` or `error`) and `result`.

**Settings** is an alist of any of these. A setting that is `#f` or missing is not set.

| Setting | Value |
| --- | --- |
| `backend`, `model` | Names. Without them, `ai-chat-backend` and `ai-chat-model` of the editor owner. |
| `system` | The system prompt. |
| `temperature`, `max-tokens`, `effort` | Passed to the model. |
| `stream` | `#f` gives the text of each round in one piece. |
| `confirm-tools` | `auto`, the default, asks before a write or execute tool; `#t` before every tool; `#f` never. |
| `resources` | Names of the buffers the buffer tools may use, also those only this frame has. |

**Tools** are names made with [`ai-make-tool`](ai-tools.md).

**Events** come in order, each an alist with a `kind`:

| Kind | Fields |
| --- | --- |
| `start` | `backend`, `model`, `recipient` |
| `text` | `text`, the next piece |
| `tool-call` | `id`, `name`, `arguments` (JSON text) |
| `tool-result` | `id`, `name`, `outcome`, `text` |
| `usage` | `input` and `output` tokens of one round |
| `stop` | `reason`: `done`, `length`, `cancelled` or `error`; `message`: why, or `#f` |

`stop` comes last and once, also when the request could not be sent. PROCEDURE is
not called before `ai-send` returns, cannot wait, and ends the request if it fails.
The message of an `error` is also shown in the echo area of the window that asked, so
PROCEDURE need not say it.

## Hooks around the transport

`ai-transport-before-hook` and `ai-transport-after-hook` are lists of procedures, set
in `init.scm`. They get the recipient, `send` or `receive`, and counts, never text
or credentials; the second also gets the outcome. `(deny "reason")` from the first
stops a send.
