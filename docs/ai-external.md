# An external agent in the same AI chat

Use desktop Edwin on Linux, either standalone (`edwin`, `edwin -g`) or
attached (`edwinclient`). Put this in the chat owner's `init.scm`: the
editor's for standalone, or the daemon's for attached frames. The canonical
absolute paths are on the desktop that will run the executable. Set
`recipient` to the service you intend the agent to contact, or `local-only`
for a peer you've configured to stay local.

```scheme
(on-server
 (define (review-external-tool tool args scope)
   '(ask "Review this operation"))
 (set! ai-chat-external-driver
       (ai-agent-client
        '("/absolute/path/to/your-acp-agent")
        '((directory . "/absolute/path/to/workspace")
          (recipient . "local-only"))
        review-external-tool)))
```

1. `M-x ai-chat-new-log` opens a log-backed chat; `M-x ai-chat-open` reopens an existing
   one. In that view, run `M-x ai-chat-use-external`, then `M-x ai-chat-send`.
2. Run `M-x ai-review-tool` from the initiating frame. Review the executable,
   literal arguments, directory, declared recipient and empty inherited
   environment. Type `yes` to launch. Subsequent turns on the same live peer
   do not launch another process. A peer that needs permission pauses at the
   same review command; `yes` grants the displayed **once-only** option. A
   resolver may deny a request but may not skip live review.
3. `M-x ai-chat-export-to-agent` is a separate turn. It sends a Markdown
   document containing only original typed user messages, after
   `M-x ai-review-disclosure` shows the exact text.
   Scheme-supplied prompts (including hook continuations), imports, replays,
   replies, files and tool results are not exported.
   For any other continuity, type a summary you have reviewed yourself.
4. `M-x ai-chat-use-local` switches back in place. Neither switch replays the
   other driver's context; the transcript remains visible. `M-x list-jobs`
   can cancel a turn. `M-x ai-chat-close-session` cancels work and closes the
   peer, retaining the local log. After interruption, the same frame can
   resume with `session/load` only if the peer advertised it; otherwise it
   starts a fresh peer session. Reconnecting an editor does not transfer an
   existing peer to a new connection.

Standalone desktop Edwin owns the job, chat log, and bounded stdio pipes.
When attached, edwind owns the job and chat log, but the approving desktop
still launches the child and relays its stdio. Web and remote attachment
frames cannot launch a child. No shell, inherited environment, MCP servers,
or Edwin file or terminal capabilities are passed to the peer. Peer tool
updates do not invoke Edwin commands. Linux binds the reviewed executable
and working directory by descriptor; platforms without that pinning cannot
launch the reviewed child. For a script, approve the compiled interpreter
as the executable; reviewed direct shebang launch is refused. Pinning does
not freeze the contents of the executable or other files.

**This is not a sandbox.** The executable has the desktop user's own
filesystem and network rights; the declared recipient is what you approve, not
an enforced network allowlist. Use a separately isolated peer if you do not
want it to have those rights. Do not put credentials in argv, stdin or chat.

A Scheme driver is a procedure: use it inside `(ai-start label body session)`
with `(driver session (ai-message 'user text) destination cancel)`. It accepts a
`value` destination or that session's `chat` destination. It runs the existing
`ai-before-request-hook`, `ai-transport-before-hook`, `ai-transport-after-hook`
and `ai-chunk-hook`; none receive peer subprocess stderr or protocol internals.
The request hook may veto, but cannot add context to an external turn. The
per-driver resolver receives a tool descriptor alist, JSON argument data, and
scope. The peer runs its own loop; Edwin does not use continuation hooks to
start extra external turns.

For a trusted Scheme tool, `(ai-program argv input cancel [directory])` uses
the same live launch review, showing literal stdin too. It returns bounded
stdout on exit zero and signals on failure. Use an absolute executable and
keep input under 2 KiB. If used as an AI tool, declare it `execute`; the regular
tool gate still applies before this separate launch review.
