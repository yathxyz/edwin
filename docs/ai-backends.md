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
backend name. File rules apply at send time. No AI hooks run on registration.

Native Edwin and edwind use the same OpenAI-compatible chat, Anthropic Messages,
and llama.cpp infill backends. Standalone `edwin` and `edwin -g` use the local
settings; `edwinclient` uses the daemon's settings, even when it runs on a
different host. Both accept `models` in `edit.json`. Standalone reads
`$EDWIND_CONFIG` if set, otherwise `$EDWIND_CONFIG_EXTRA` if set (the settings
file used by `edwin --daemon`), otherwise `$XDG_CONFIG_HOME/edwin/edit.json`
(`~/.config/edwin/edit.json` by default). The `init.scm` of the editor owner
can register additional backends and set `gptel-backend` and `gptel-model`.

Put a credential *name*, not its value, in the backend's `credential` field.
The owner reads that name from the directory specified by
`CREDENTIALS_DIRECTORY` (systemd's `LoadCredential` also sets it). In Scheme
use `(credential "name")` or `#f` for a loopback backend without a key.
`models.credentials.NAME.origin` can bind a name to an origin for Scheme
registrations. The value never appears in Scheme, logs, or reviews. Do not
put it in Scheme forms, headers, or URLs. Model endpoints must be absolute
HTTP(S) URLs without embedded credentials or fragments; plain HTTP is
loopback-only. Credential-bearing model calls do not follow redirects.

## Browser and published artifact

Direct browser HTTP backends can use `:key 'store` and
`M-x gptel-set-api-key`. The key is stored separately from editor files,
bound to the backend name and exact origin. A browser fallback cannot carry
it to another origin. These commands are not the native credential setup.

Browser-only GPTel has no canonical file identities or initiating-frame
approval channel. Its legacy `gptel-send` and `gptel-rewrite` are outside the
native and daemon source-rules guarantee. They show a separate send review.
Read the recipient, model, messages, and tool specs before typing `yes`.
`PgDn`/`PgUp` or `C-v`/`M-v` scroll the review. A fallback requires a separate review.

Read and write tools require their own approval. Model-proposed Scheme is
absent from standalone tool lists unless `(set! ai-allow-model-scheme #t)`
explicitly enables it and the active browser preset includes `eval_scheme`. Every
invocation opens a full code review. Approval is for that code once; it runs
with your editor permissions, not in a sandbox.
