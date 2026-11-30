# Plain chat, context and sessions in Scheme

In `edwin`, `edwin -g`, or an attached frame, `M-x ai-chat` opens a read-only
transcript. `M-x ai-chat-send` asks for the next message; it uses the editor
owner's current GPTel backend but no preset or tools. Standalone Edwin keeps
the log and runs the request in process; attached frames use edwind. `M-x list-jobs`
shows the turn (`c` cancels). `M-x ai-chat-open`
reopens an existing transcript. Killing the view does not cancel the turn;
`M-x ai-chat-close-session` cancels active and queued turns and retains the log.
These commands do not replace gptel or pi.
`M-x ai-chat-export` opens an editable Markdown copy of the finalized history
in the current transcript. Use `M-x write-file` to save it as a `.md` file.
This export is local and never sends anything to a model.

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
  (define chat-demo-job
    (ai-chat-submit chat-demo "What is a Scheme pair?" chat-demo-backend
      (list (cons 'transforms (list chat-demo-brief)))))
  #f)
```

After `(job-wait chat-demo-job)`, open **Pairs** with `M-x ai-chat-open`. Try
`(ai-history chat-demo)` or, from the transcript, `(ai-history (ai-chat-session))`.
The context instruction is not history. If a turn fails or is cancelled after
its prompt was appended, the prompt stays in the log and replayed history;
any partial assistant reply is dropped. Another `ai-chat-submit` on this
session queues before appending its input. Use
`(ai-session-entries chat-demo)` to inspect the full log, including compacted
entries. `(ai-session-replay "Copy" (reverse chat-demo-entries))` reconstructs
it without calling the sink again. A real persistence procedure controls where
it saves each entry; use private storage, and return `#f` or raise on failure.
A failed save does not advance the log. Interactive and imported chats are
in memory unless you use a Scheme persistence procedure.

To revise past text, create a new session with the chosen parent entry and
append your replacement there. The new session starts empty. `ai-compact!`
adds a summary through a cut entry, leaves the suffix, and keeps the old entries.
Neither action edits old entries or parses text from the transcript view.

## Add file context explicitly

Run transforms left to right with the `transforms` request option, or preview
one with `(ai-context messages transforms scope)`. The before-request hooks run
next. Keep unchanged prompt objects; label new or changed file-derived text
with its `ai-region` snapshot (or `(ai-sources snapshot-a snapshot-b)` for all
contributing snapshots). Read a selection explicitly; no project configuration
or file discovery is run on your behalf. A non-file symbol such as
`'user-instruction` is local-only, and only works without a project scope.

The remote default is the fresh typed prompt, not the transcript. To disclose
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
input. Standalone and attached `gptel-send` and `pi-send` use this check for
buffer input. Remote pi does not replay saved messages or tool results.
Loopback pi may reuse live tool history only while
its file sources still pass policy. Tool history loaded from disk has no live
file grants and is not resent.

`ai-before-request-hook` chains message replacements (`#f` keeps them).
`ai-transport-before-hook` can veto a send with `(deny reason)`;
`ai-transport-after-hook` observes its outcome. Transport hooks get a recipient,
direction and redacted envelope, not text, filenames or credentials.
`ai-chunk-hook` still observes deltas. `ai-compact-hook` can rewrite or decline
a summary; `ai-session-start-hook` and `ai-session-end-hook` observe lifecycle.
`ai-turn-end-hook` is consulted only when a custom driver calls `ai-turn-next`;
plain chat never continues on its own.

## Bring over a saved pi chat

Run `M-x ai-chat-import-pi` and enter the saved pi session name. Standalone
reads the `pi/` directory under its state directory; attached frames read the
daemon owner's `pi/` directory. The importer uses finished conversation text,
not tool traffic, provider metadata, or incomplete replies. It opens a new
session with local-only provenance and leaves the original log unchanged.
Imported turns do not count as newly typed prompts.
