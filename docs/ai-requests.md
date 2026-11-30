# Read a model round from Scheme

In **attached Edwin**, open `M-x scheme-repl` and evaluate this form. Change the
port, path, and model to match a loopback backend you run. `ai-start` returns an
ordinary editor job immediately; it does not run the body in a worker.

```scheme
(begin
  (define demo-backend
    (ai-backend "Local chat" 'openai-chat
      "http://127.0.0.1:8080/v1/chat/completions" "chat-model" #f '()))
  (define demo-job
    (ai-start "Demo question"
      (lambda (cancel)
        (ai-collect
          (ai-request (list (ai-message 'user "Explain a Scheme pair in one sentence."))
                      '() demo-backend '() cancel)
          (ai-destination 'value #f)))))
  #f)
```

Inspect `(job-result demo-job)` when done, or use `(job-wait demo-job)`. `C-g`
stops the foreground wait, not the job. `M-x list-jobs` shows progress; `RET`
shows output, `c` cancels. From Scheme, use `(job-cancel! demo-job)`. Give
`ai-start` an optional shared session identity to run those jobs in submission
order. No session log is created by this argument.

`ai-message` takes `'system`, `'user`, or `'assistant`, a string, and optional
source data. The source stays local. Remote recipients get only typed prompts
by default; [context and file rules](ai-sessions.md) cover explicit disclosure.
Tool schemas in this API still go only to loopback.

Instead of `ai-collect`, call `ai-next` repeatedly inside the same job. It returns
alists with `kind` and `request-id`. `start` has `backend` and `model`; `text` has
`delta`; `tool-call` has `id`, `name` and `arguments`; `usage` has a `usage` alist.
`stop` has `reason` and an optional `condition` (`#f` if none). After it,
`ai-next` returns `#f`. `ai-collect` returns `text`, `calls`, `usage`, `reason`,
`condition`, and `applied`. Calls are data, not executed: the collector returns
them only when `reason` is `tools`. Anthropic and OpenAI chat support this API;
standalone `gptel` and artifact sampling still use their existing adapters and
tool loops.

Attached `gptel-send` snapshots its buffer prompt before sending it. Remote
recipients require an allowed canonical file and approval from the initiating
frame through `M-x ai-review-disclosure`. A stale or declined snapshot sends
nothing and inserts no separator. For a Scheme `gptel-request`, pass
`:source snap` with `(assq-ref snap 'text)` when the string came from a buffer,
or include a `source` field in each structured message with buffer provenance;
`:project` supplies the project root when needed. Unsourced system and
assistant history are loopback-only. For standalone behavior see
[reviewing standalone sends](ai-backends.md#reviewing-standalone-sends).

To observe text, evaluate `(add-hook! 'ai-chunk-hook 'my-chunk)` after defining
`(my-chunk request-id delta scope)`. The scope includes `recipient` and `session`.
A hook's return cannot change the reply. Its errors are reported without dropping
the chunk. Use `(remove-hook! 'ai-chunk-hook 'my-chunk)` to remove it.

## Try a region destination

Evaluate this definition in attached Edwin. Select text in a shared buffer and
run `M-x demo-rewrite`.

```scheme
(define-command (demo-rewrite)
  "Propose a shorter replacement using the loopback backend above."
  (interactive) (:where 'server)
  (unless (region-active-p) (user-error "Select a region first"))
  (let ((snap (ai-region (current-buffer) (region-beginning) (region-end))))
    (ai-start "Demo rewrite" (lambda (cancel)
      (ai-collect
        (ai-request (list (ai-message 'system "Return only the shorter replacement.")
                          (ai-message 'user (assq-ref snap 'text) snap))
                    '() demo-backend '() cancel)
        (ai-destination 'region snap)))))
  #f)
```

When prompted that the rewrite is ready, run `M-x ai-review-rewrite` in the
same buffer and attached frame. Read the diff (`C-v`/`M-v` or `PgDn`/`PgUp` to
scroll). Type `yes` and `RET` to commit a single replacement. Editing or closing
the target invalidates the proposal. Declining, cancelling, or a truncated answer
leaves the region alone. Standalone `M-x gptel-rewrite` opens the same diff
preview automatically after the answer.

To render a session log, pass `(ai-destination 'chat (cons session buffer))`
and run the job on that session's queue. The output-only `(ai-destination 'chat
buffer)` still appends deltas at a marker without ever reading the buffer as input.
