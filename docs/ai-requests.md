# Read a model round from Scheme

In standalone native or attached Edwin, open `M-x scheme-repl` and evaluate
this form. Change the port, path, and model to match a loopback backend you run.
`ai-start` returns an editor job immediately; the editor owner runs the body.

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
browser-only GPTel and artifact sampling have separate adapters and tool loops.

In native and attached Edwin, `ai-chat` accepts an explicit scratch
prompt without a file. A Pi profile without project rules can ask for one-time
approval of the exact current-file prompt. Additional file context still needs
an allowed canonical source. Approve remote file sends in the initiating frame
with `M-x ai-review-disclosure`. A stale or declined snapshot sends
nothing and inserts no separator. For a Scheme `gptel-request`, pass
`:source snap` with `(assq-ref snap 'text)` when the string came from a buffer,
or include a `source` field in each structured message with buffer provenance;
`:project` supplies the project root when needed. Unsourced system and
assistant history are loopback-only.

To observe text, evaluate `(add-hook! 'ai-chunk-hook 'my-chunk)` after defining
`(my-chunk request-id delta scope)`. The scope includes `recipient` and `session`.
A hook's return cannot change the reply. Its errors are reported without dropping
the chunk. Use `(remove-hook! 'ai-chunk-hook 'my-chunk)` to remove it.

## Try a region destination

Evaluate this definition in the editor owner's REPL. Select text in a local
file in standalone Edwin or a shared buffer in an attached frame and run `M-x demo-rewrite`.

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
same buffer and initiating frame. Read the diff (`C-v`/`M-v` or `PgDn`/`PgUp`
to scroll). Type `yes` and `RET` to apply one replacement. Editing or closing
the target invalidates the proposal. Declining, cancelling, or a truncated
answer leaves the region alone.

To render a session log, pass `(ai-destination 'chat (cons session buffer))`
and run the job on that session's queue. The output-only `(ai-destination 'chat
buffer)` still appends deltas at a marker without ever reading the buffer as input.
