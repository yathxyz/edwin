# Context and sessions in Scheme

A session is a log of messages, replies and tool results that Scheme code keeps
and sends. For conversations in a buffer use [Microagent](microagent.md).
`M-x list-jobs` shows a running turn (`c` cancels).

## Paste into `M-x scheme-repl`

Use a loopback OpenAI-compatible chat endpoint you run; change the port, path
and model. The context instruction is local and applies only to this request.
The sink below collects detached journal entries without writing a file.

```scheme
(begin
  (define chat-demo-backend
    (ai-backend "Local chat" 'openai-chat
      "http://127.0.0.1:8080/v1/chat/completions" "chat-model" #f '()))
  (define chat-demo-entries '())
  (define (chat-demo-save entry)
    (set! chat-demo-entries (cons entry chat-demo-entries))
    #t)
  (define chat-demo (ai-session "Pairs" #f chat-demo-save))
  (define (chat-demo-brief messages scope)
    (cons (ai-message 'system "Use at most two sentences." 'user-instruction)
          messages))
  (define (chat-demo-ask text)
    (ai-start "Pairs"
      (lambda (cancel)
        (ai-append! chat-demo 'message (ai-message 'user text))
        (let ((reply (ai-collect
                       (ai-request (ai-history chat-demo) '() chat-demo-backend
                         (list (cons 'transforms (list chat-demo-brief))) cancel)
                       (ai-destination 'value #f))))
          (ai-append! chat-demo 'reply reply)
          reply))
      chat-demo))
  (define chat-demo-job (chat-demo-ask "What is a Scheme pair?"))
  #f)
```

After `(job-wait chat-demo-job)`, try `(ai-history chat-demo)`.
The context instruction is not history. If a turn fails or is cancelled after
its prompt was appended, the prompt stays in the log and replayed history;
any partial assistant reply is dropped. Another `chat-demo-ask` waits for this
one, because both name the session, before it appends its input. Use
`(ai-session-entries chat-demo)` to inspect the full log, including compacted
entries. `(ai-session-replay "Copy" (reverse chat-demo-entries))` reconstructs
it without calling the sink again. A real persistence procedure controls where
it saves each entry; use private storage, and return `#f` or raise on failure.
A failed save does not advance the log. A session made with `#f` for its
persistence procedure is in memory only.

To revise past text, create a new session with the chosen parent entry and
append your replacement there. The new session starts empty. `ai-compact!`
adds a summary through a cut entry, leaves the suffix, and keeps the old entries.
Neither action edits old entries.

## Add file context explicitly

Run transforms left to right with the `transforms` request option, or preview
one with `(ai-context messages transforms scope)`. The before-request hooks run
next. Keep unchanged prompt objects; label new or changed file-derived text
with its `ai-region` snapshot (or `(ai-sources snapshot-a snapshot-b)` for all
contributing snapshots). Read a selection explicitly; no project configuration
or file discovery is run on your behalf. A non-file symbol such as
`'user-instruction` is local-only, and only works without a project scope.

The remote default is the fresh typed prompt, not the history. To disclose
file context remotely, set an absolute canonical `project` request option and
configure `file-rules` on that backend value, for example:

```scheme
'(((project . "/home/me/project") (allow "src/**") (deny "src/private/**")))
```

`*` and `?` match within a component; `**` spans components. Denies and secret
exclusions win. When notified, run `M-x ai-review-disclosure` on the initiating
frame. Read the endpoint and paths, then type `yes` or decline. Changing or
closing the source while reviewing invalidates the approval. A redirect to a
different endpoint is not followed. No message provenance is encoded as model
input. Microagent uses this check for files. In scratch the explicit prompt
is scoped to the displayed backend and the exact message text. Recorded
tool history requires a loopback backend.

`ai-before-request-hook` chains message replacements (`#f` keeps them).
`ai-transport-before-hook` can veto a send with `(deny reason)`;
`ai-transport-after-hook` observes its outcome. Transport hooks get a recipient,
direction and redacted envelope, not text, filenames or credentials.
`ai-chunk-hook` still observes deltas. `ai-compact-hook` can rewrite or decline
a summary; `ai-session-start-hook` and `ai-session-end-hook` observe lifecycle.
`ai-turn-end-hook` is consulted only when a custom driver calls `ai-turn-next`,
as `ai-run-turn` does.
