# Model setup

[Microagent](microagent.md) uses the editor owner's Pi credentials. In
standalone Edwin or a matching local `edwinclient`, press `C-c a` and choose
**Connect provider**, or run `M-x ai-login`. Choose a provider and
authentication method. Pi handles the provider's login prompts. Native
Edwin masks secrets. For a browser login finish within five minutes.
For ChatGPT via Codex, choose `openai-codex / OAuth` and keep localhost
port 1455 free. No separate Pi installation is required.

The picker is generated from every chat provider in the bundled Pi AI SDK.
A classifier-only provider cannot answer a chat. **Model** shows connected
accounts and their catalog models. Some providers require additional cloud
settings, deployment access or a paid model. Listing a model does not
verify access. Edwin never retries against a different provider automatically.

Accounts are where Pi keeps them, `~/.pi/agent/auth.json`
(`PI_CODING_AGENT_DIR` overrides the directory), and an account made with
the `pi` command works in Edwin. The file must be yours and private (mode
`0600`). Pi renews an expiring token before a request and stores the new one
there, under the same lock as the `pi` command, so several Edwins and `pi`
can use one account. Cancelling a request does not lose a renewed token.

A provider also works without a stored account when Pi finds its key or cloud
profile around the editor: a variable such as `XAI_API_KEY`, an AWS profile,
Google application credentials. A stored account comes before the environment.
For attached frames it is the environment of edwind that counts.

Attached frames use the credentials of edwind. A local client and its daemon
must use the same Pi directory. For a remote connection, sign in on the
daemon host and choose **Model** in the attached frame. Credentials are
never typed into a remote Scheme session.

When you have not chosen a backend, Edwin takes `pi-openai-codex`, then `pi-openai`,
another stored account, one from the environment, and last a backend of your
own. It never takes Pi's Anthropic by itself; choose it if you have an API
key. A Claude subscription is not used, wherever its token is. A key that is a
shell command (`!command`) in `auth.json` is not run. Pi accounts are not
available to web sampling.

A temperature or effort that the model refuses is left out of the request, and
Edwin says so once. An error names the provider, the model and what to do next.
It never repeats the provider's own text, which can hold secrets.

## Your own endpoint

In `init.scm`, or in `M-x scheme-repl` to try it:

```scheme
(ai-make-backend "Local chat" 'openai-chat
  :url "http://127.0.0.1:8080/v1" :models '("chat-model"))
(ai-make-backend "Work" 'openai-chat
  :url "https://models.example.com" :key (credential "work") :models '("large" "small"))
(set! ai-chat-backend "Local chat")
```

The adapter is `openai-chat`, `anthropic` (Messages) or `llama-infill` (llama.cpp
completion, loopback only). A URL that ends at the host or at `/v1` gets the
adapter's usual path; any other is used as it is. The first model is the
default. Evaluating the form again replaces the backend. Nothing is contacted
until you send. The same `init.scm` serves standalone Edwin and attached frames,
which use the one on the daemon's host.

`(ai-backends)` lists the chat backends by name. `(ai-backend-info "Work")` gives
the endpoint, the models, the default `model` and whether it is `usable` now.

Native Edwin and edwind use the same OpenAI-compatible chat, Anthropic Messages,
and llama.cpp infill backends. Standalone `edwin` and `edwin -g` use the local
settings; `edwinclient` uses the daemon's settings, even when it runs on a
different host. Both accept `models` in `edit.json`. Standalone reads
`$EDWIND_CONFIG` if set, otherwise `$EDWIND_CONFIG_EXTRA` if set (the settings
file used by `edwin --daemon`), otherwise `$XDG_CONFIG_HOME/edwin/edit.json`
(`~/.config/edwin/edit.json` by default). `init.scm` can make additional backends
and set `ai-chat-backend` and `ai-chat-model`.

Name a key, never write it. The owner reads that name from the directory in
`CREDENTIALS_DIRECTORY` (systemd's `LoadCredential` also sets it). In Scheme
use `:key (credential "name")`, and leave it out for a local server without a key.
`models.credentials.NAME.origin` in `edit.json` binds the name to the one origin
that may receive it. The value never appears in Scheme, logs, or reviews. Do not
put it in Scheme forms, headers, or URLs. Model endpoints must be absolute
HTTP(S) URLs without embedded credentials or fragments; plain HTTP is
loopback-only. Credential-bearing model calls do not follow redirects.

## Keep files from a backend

Sending a prompt needs no file rules: what you can see and send goes to the recipient the echo area names.
The rules are about files that [buffer tools](ai-tools.md) and [inline completion](ai-completion.md) read by themselves.
Files with secrets are always refused. A `deny` pattern refuses more; once there is an `allow` pattern, only files
that match one are read. `*` and `?` match within a part of the path, `**` across parts. A Pi account has no
such rules.

```scheme
(ai-make-backend "Writing" 'openai-chat
  :url "http://127.0.0.1:8080/v1" :models '("chat-model")
  :file-rules '(((project . "/home/me/novel") (allow "**/*.md") (deny "private/**"))))
```
