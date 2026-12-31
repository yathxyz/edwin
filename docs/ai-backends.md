# Providers

What there is beyond `M-x ai-login` in [the guide](ai-chat.md#sign-in).

## Accounts

`ai-login` lists every provider for a chat that Pi knows, ChatGPT and OpenAI first. The name
you choose is the one in the menu, in messages and in `init.scm`: `(set! ai-chat-backend
"ChatGPT")`. Where a provider takes an account and a key, the list has a line for each. Finish
a sign-in in the browser
within five minutes; for ChatGPT port 1455 on this machine must be free. Some
providers also need settings of their cloud or a paid model, so a model in the list may still
be refused. Edwin never asks another provider instead by itself.

Accounts are kept where Pi keeps them, in `~/.pi/agent/auth.json` (`PI_CODING_AGENT_DIR` names
another directory). The file must be yours and private (mode `0600`). An old token is renewed
before a request and stored there under the same lock as the `pi` command uses, so several
Edwins and `pi` can share an account.

A provider also works without an account when its key or cloud profile is around the editor: a
variable such as `XAI_API_KEY`, an AWS profile, Google application credentials. An account
comes first.

A window of edwind uses the accounts and the environment of edwind. When edwind runs on
another machine, sign in there.

When you have not chosen a provider, Edwin takes the account of ChatGPT, then of OpenAI, then
another account. Without an account it takes a key from the environment, that of OpenAI first,
and last a server of your own. It never takes Anthropic by
itself; choose it if you have a key. A Claude subscription is not used. A key that is a shell
command (`!command`) in `auth.json` is not run. A web page that asks a
model through edwind cannot use these accounts.

A temperature or effort that a model refuses is left out, and Edwin says so once. An error
names the provider, the model and what to do next, never the provider's own text, which can
hold secrets.

## A server of your own

```scheme
(ai-make-backend "Work" 'openai-chat
  :url "https://models.example.com"
  :key (credential "work")
  :models '("large" "small"))
```

The second word is the kind of server: `openai-chat`, `anthropic` (Messages) or `llama-infill`
(llama.cpp, for [completion](ai-completion.md), on this machine only). A URL that ends at the
host or at `/v1` gets the usual path, any other is used as it is. The first model is the
default. Nothing is contacted until you send.

**Keys.** Name a key, never write it. For `(credential "work")` do both of these first, or `init.scm`
stops at that line. Put the key in the file `work` of the directory that `CREDENTIALS_DIRECTORY`
names (`LoadCredential` of systemd sets it). Then name in `edit.json` the one address that may get it:

```json
{ "models": { "credentials": { "work": { "origin": "https://models.example.com" } } } }
```

A URL must not hold a key, and plain HTTP is for this machine only.

`(ai-backends)` lists the names, and `(ai-backend-info "Work")` gives the address, the models and
whether it is `usable` now. `edit.json` can hold servers too, under `models`. Edwin alone reads
`$EDWIND_CONFIG`, or `$EDWIND_CONFIG_EXTRA`, or `~/.config/edwin/edit.json`; a window of edwind
uses the one of edwind.

## Files that stay here

What you select or type is sent to the provider the bottom line names. These rules are about
files that you send along or that [tools](ai-tools.md) and [completion](ai-completion.md) read. Files
with secrets (`.env`, keys) are always refused. A `deny` pattern refuses more; once there is an
`allow` pattern, only files that match one are read. `*` and `?` match within a part of the
path, `**` across parts. An account of Pi has no such rules.

```scheme
(ai-make-backend "Writing" 'openai-chat
  :url "http://127.0.0.1:8080/v1"
  :models '("chat-model")
  :file-rules '(((project . "/home/me/novel") (allow "**/*.md") (deny "private/**"))))
```
