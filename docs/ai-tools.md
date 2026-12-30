# Scoped AI tools in Edwin

In standalone Edwin or an attached frame, set the editor owner's current
backend to a loopback model, visit a file buffer and run `M-x ai-agent`.
Only that buffer is in scope. When an edit is proposed, run
`M-x ai-review-tool` on the initiating frame. Review the exact arguments and
buffer diff, then type `yes` to apply one attributed edit, or `no` to decline.
Nothing saves the file. `M-x list-jobs` shows progress (`c` cancels). Reopen the
transcript with `M-x ai-chat-open`; `M-x ai-agent` there continues the session.

The tool driver uses the shared gptel preset catalog (`ai-agent-preset` selects
one; default `assistant`). This assistant advertises only scoped
`list_buffers`, `read_buffer`, `edit_buffer`, and `insert_text`, not the legacy
assistant's whole-store access or automatic memory. The `default`, `quick-lookup`
and `complex` presets retain their tier and sampling options. For editable Markdown turns, attach tools to a
[Microagent preset](microagent.md).

## Paste a tool into `M-x scheme-repl`

Change the endpoint and model to match your loopback backend. This example has no
file, process, or network tool; the only transport is the selected model.

```scheme
(begin
  (define local-tools-model
    (ai-backend "Local tools" 'openai-chat
      "http://127.0.0.1:8080/v1/chat/completions" "chat-model" #f '()))
  (define local-tool-chat (ai-session "Counting" #f #f))
  (define count-words
    (ai-tool 'count_words "Count whitespace-separated words in text."
      '((text . string)) 'read
      (lambda (args scope cancel)
        (let ((text (string-trim (assq-ref args 'text))))
          (if (string-null? text) 0 (length (regexp-split (regexp "\\s+") text)))))))
  (define (allow-local-read tool args scope) '(allow))
  (define local-tool-job
    (ai-agent-submit local-tool-chat "Use count_words on: pairs hold two values"
      (list count-words) local-tools-model '() allow-local-read))
  #f)
```

`ai-run-turn` is the underlying Scheme driver. It collects one round, appends it,
dispatches valid calls, appends their results, and asks again within its budget.
It never retries an effect. Only complete call/result groups can reach the next
request, and tool traffic in this path is loopback-only. A persisted result whose
live provenance is unavailable after replay keeps its call ID but not its payload
on the wire. `ai-fork!` links to the parent head without copying history, tools,
resources, active procedures, or persistence; launch the child on its own queue.

`ai-before-tool-hook` can replace validated arguments or return `(deny reason)`;
`ai-after-tool-hook` observes the result, including denial. `ai-dispatch!` accepts
an authentic, unspent call and its advertised tool version, not an alist from a
model reply pasted into Scheme. A resolver returns `(allow)`, `(ask reason)`, or
`(deny reason)`. Write and execute effects always need live approval, even if the
resolver says `allow`. A trusted tool's optional preparation callback must only
prepare a preview and target recheck, not perform the effect.

The standalone browser artifact has a separate `ai-allow-model-scheme`
setting. Microagent never advertises an evaluator by default. Register
only tools whose code and scope you trust.

## Enable second-brain explicitly

In standalone desktop Edwin, set `brain` in `edit.json`: `{"url": "https://brain.example", "credential":
"brain-key", "noteTags": []}`. The credential is the name of a file under `CREDENTIALS_DIRECTORY` with the key of
your agents: these tools never use your own sign-in. An attached frame uses the `brain` of its edwind, which has the same
fields. A saved note gets the tag `note` and those in `noteTags`.
Paste this after the example above. It adds **search only**. Every search shows the
separate second-brain recipient, the key's name and what it can see, and the query in `ai-review-tool`. To also offer to save
memory notes, replace
`(list (car (ai-brain-tools)))` with `(ai-brain-tools)`; each note needs its own
approval. Do not offer these tools to an unattended timer: no frame means no
service request.

```scheme
(begin
  (define memory-tool-chat (ai-session "second-brain memory" #f #f))
  (define-command (ask-local-memory text)
    (interactive "sMemory question: ") (:where 'server)
    (ai-agent-submit memory-tool-chat text (list (car (ai-brain-tools)))
      local-tools-model '() allow-local-read)
    #f)
  #f)
```

## Review a procedure, not code

A procedure is data, e.g. the following candidate chains one reviewed tool step.
Evaluate the form, then run `M-x ai-review-tool` to review the full definition and
reachable tool versions. After approval, run it from another `ai-start` on the
same session with `(ai-procedure-run! procedure-chat 'count-four (list count-words)
allow-local-read cancel)`. `ai-procedure-revoke!` appends a revocation and restores
the previous approved version, if any. `(field result N)` refers to an earlier
step's result, with one-based indexing. Replaying a journal does not run anything
and does not make an obsolete tool version valid.

```scheme
(begin
  (define procedure-chat (ai-session "Procedures" #f #f))
  (define count-proposal
    (ai-procedure-propose! procedure-chat
      (list '(name . count-four) '(version . 1)
        (cons 'steps (list
          (list '(tool . count_words) (cons 'version (ai-tool-version count-words))
                '(arguments (text literal "pairs hold two values"))))))))
  (define review-job (ai-start "Review count-four" (lambda (cancel)
    (ai-procedure-activate! procedure-chat count-proposal (list count-words) cancel)) procedure-chat))
  #f)
```
