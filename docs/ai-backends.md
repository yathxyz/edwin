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
`(set! gptel-backend "Local chat")` in the same REPL. In an Org buffer, `C-c RET`
sends and `C-c C-k` aborts; `SPC g j` and insert-state `C-c i` also send.
`M-x list-jobs` shows the request. To keep the setup, put the registration and
`set!` in your own `init.scm`.

`ai-backend` constructs data; `ai-register-backend!` binds it to an adapter on
that editor owner and registers it by name. `ai-backend-info` also accepts a
backend name. File rules are data only until the disclosure gate lands. No AI
hooks run on registration.

Existing `gptel-make-openai`, `gptel-make-anthropic` and artifact constructors
register in the same catalog. edwind imports `models` from `edit.json` there too.
Do not put secrets in the form or URL. edwind accepts only an opaque `credential`
handle or `#f`; the legacy browser constructors and `gptel-set-api-key` keep
browser authentication in the browser adapter.
