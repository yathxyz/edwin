# Microagent

`M-x microagent` (`SPC g a`) opens an empty Markdown page for a conversation. Type and
send with `C-c RET` or `C-c i`. The answer is written below, and point goes to an empty
line under it for your next turn, unless you moved it meanwhile.

`M-x microagent` again goes to the end of the page you used last. With `C-u`, or in
Normal state a number (`1 SPC g a`), it opens a new one.

## What stands on the page

What you typed, the answers, and the [comments](ai-chat.md#markdown) that say which is
which:

```markdown
<!-- ai:user -->
Who left?
<!-- ai:end -->

<!-- ai:assistant -->
Mara.
<!-- ai:end -->
```

A tool the model used stands there too, with what it gave. The page shows only the
middle of each comment, dimmed: `user`, `assistant`. With point on a comment all of it
is shown and you can change it. A comment that Edwin does not know, or that is broken,
is always shown whole. It counts as text, and the echo area says so when you send.

The file is the whole conversation. Save it, open it again or on another machine, and
send on. To see it as a page there, use `M-x microagent-mode`, or let the name of the
file decide:

```scheme
(set! auto-mode-alist (cons '("\\.chat\\.md$" . microagent-mode) auto-mode-alist))
```

## The line above the text

It shows the provider and model your next turn goes to, what the model does now
(ready, waiting, writing, using a tool, error), the preset, how many texts are sent
along, how many tools the model may use, and the tokens of the last answer and of the
page since you opened it. What is not set is left out. Presets and settings in comments
on the page count.

`microagent-header-parts` is the list of its parts, each a procedure and its text. A
procedure gets the settings of the next turn and gives a value for `~a`, or `#f` to leave
the part out:

```scheme
(define (page-words settings)
  (length (string-split (string-trim (buffer-string)) " ")))
(set! microagent-header-parts
  (append microagent-header-parts '((page-words "~a words"))))
```

Any buffer can have such a line: see [`header-line-format`](live-scheme.md#a-line-above-the-text).

## Changing it

`microagent-mode` is Markdown with a few settings of its own: `ai-chat-mark-turns` and
`ai-chat-include-tool-results` are `#t`, and `microagent-next-turn`, which moves point, is
in `ai-chat-post-response-functions`. Take out in the mode's hook what you do not want:

```scheme
(add-hook! 'microagent-mode-hook
  (lambda () (remove-hook! 'ai-chat-post-response-functions 'microagent-next-turn)))
```

A comment of your own works on the page like the others. This one keeps a note that is
never sent, and that one asks for a short answer:

```scheme
(ai-chat-define-marker 'note :body 'end)
(ai-chat-define-marker 'brief
  :read (lambda (attributes text)
          (list (list 'settings
                      (cons 'system (string-append "Answer in " (assq-ref attributes 'words) " words."))))))
```

```markdown
<!-- ai:note -->
Ask about the ending later.
<!-- ai:end -->
<!-- ai:brief words="ten" -->
Why did she leave?
```

Everything else is as in [any buffer](ai-chat.md).
