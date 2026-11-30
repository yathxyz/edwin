# Register an AI backend from Scheme

Evaluate this in `M-x scheme-repl` (`RET` submits a form). In an attached Edwin
frame this is the daemon's REPL; in standalone Edwin it is the local editor's.
Registration and inspection do not contact the endpoint.

```scheme
(begin
  (ai-register-backend!
    (ai-backend "Local chat" 'openai-chat
      "http://127.0.0.1:8080/v1/chat/completions" "chat-model" #f '()))
  (let ((backend (ai-backend-ref "Local chat")))
    (list (gptel-backends)
          (assq-ref (ai-backend-info backend) 'endpoint)
          (assq-ref (ai-backend-info backend) 'model))))
```

Change the URL and model for your local server. Evaluate the form again to replace
the registration without restarting. Once a server is listening, evaluate
`(set! gptel-backend "Local chat")` in the same REPL. `M-x gptel-chat` starts
a saved Markdown chat in `roam/chats/`; `M-x gptel` opens a standalone scratch
chat. Type below `## You`. `C-c RET` sends and `C-c C-k` aborts in a GPTel
chat; `SPC g j` and insert-state `C-c i` also send in other buffers.
`M-x list-jobs` shows the request. To keep the setup, put the registration and
`set!` in your own `init.scm`.

`ai-backend` constructs data; `ai-register-backend!` binds it to an adapter on
that editor owner and registers it by name. `ai-backend-info` also accepts a
backend name. In attached Edwin, file rules apply at send time. No AI
hooks run on registration.

Existing `gptel-make-openai`, `gptel-make-anthropic` and artifact constructors
register in the same catalog. edwind imports `models` from `edit.json` there too.
Do not put secrets in Scheme forms, headers, or URLs. HTTP model endpoints
must be absolute URLs without embedded credentials or fragments. Standalone
endpoints cannot have a query string; edwind permits non-secret query options.
Use either `:url` or the legacy host/path options, not both. edwind accepts
only an opaque `credential` handle or `#f`; a configured credential is bound
to one exact origin. Credential-bearing model calls do not follow redirects.

For standalone HTTP backends, use `gptel-make-openai` or
`gptel-make-anthropic` with `:key 'store` (the default), or use `:key #f`
for unauthenticated requests. `M-x gptel-set-api-key` reads the key with
masked input and stores it outside the editor file namespace for the selected
backend name and its exact scheme, host, and port. Renaming a backend or
moving it to another origin does not transfer its key. Name-only keys from
older versions are not reused or migrated: enter the key again for the new
origin-bound store. Direct standalone HTTP requests do not follow redirects,
and a key-bearing request cannot fall back to a backend on another origin.

## Reviewing standalone sends

Standalone Edwin and the published artifact do not have edwind's canonical
project and file identities or its initiating-frame approval channel. Their
legacy `gptel-send` and `gptel-rewrite` are **outside the edwind source-rules
and approval guarantee**. Before every send they show the recipient, model,
message text (including chat history or memory if included), and applicable
tool specs in a read-only review. `PgDn`/`PgUp` or `C-v`/`M-v` scroll it; type
`yes` to send exactly the reviewed messages to that recipient. An available
fallback needs a separate review. Commands and bindings remain the same.

Read and write tools require their own approval. Model-proposed Scheme is
absent from standalone tool lists unless `(set! ai-allow-model-scheme #t)`
explicitly enables it and the active preset includes `eval_scheme`. Every
invocation opens a full code review. Approval is for that code once; it runs
with your editor permissions, not in a sandbox.
