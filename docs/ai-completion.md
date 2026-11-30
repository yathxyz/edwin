# Inline completion in Edwin

Add this to `init.scm` on the editor owner: the machine running standalone
Edwin, or the edwind host for attached frames. Set the URL and model for
your local llama.cpp `/infill` endpoint. No request is made on configuration.
In an init shared with attached frames, put these settings in `(on-server …)`
for the daemon or guard them with `(featurep 'models)` for either owner.
An unshared standalone init needs no guard.

```scheme
(define local-fill
  (ai-register-backend!
   (ai-backend "Local fill" 'llama-infill
               "http://127.0.0.1:8081/infill" "code-model" #f '())))
(set! ai-inline-controller
      (ai-inline local-fill '() '((max-tokens . 96))))
```

Open a writable file in standalone `edwin` or `edwin -g`, or a shared file in
an attached frame. Put point where you want a fill. `M-x ai-inline-complete`
shows the insertion in muted text,
before the existing text at point. `M-x ai-inline-accept-word` takes the next
editor word and anything before it; `M-x ai-inline-accept-line` takes through the
next newline; `M-x ai-inline-accept` takes the rest. Matching typing also consumes
the preview. `M-x ai-inline-dismiss` or moving point clears it. Each explicit
accept is one undo step and does not save the file. `M-x list-jobs` can inspect
or cancel a running fill. Corfu still owns its usual keys, including `TAB`.

Optional keys and typing-triggered completion, on the frame side:

```scheme
(on-frames
 (global-set-key "C-c a c" 'ai-inline-complete)
 (global-set-key "C-c a w" 'ai-inline-accept-word)
 (global-set-key "C-c a l" 'ai-inline-accept-line)
 (global-set-key "C-c a a" 'ai-inline-accept)
 (global-set-key "C-c a d" 'ai-inline-dismiss)
 ;; Uncomment to opt in. For one buffer, use setq-local there instead.
 ;; (set! ai-inline-automatic #t)
 )
```

Automatic mode debounces typing and leaves at least a second between automatic
sends. The suppression hook runs for both triggers, before reading prefix or
suffix. The accept hook sees the exact proposed slice before insertion. Add
these to the editor owner's init and adapt the conditions:

```scheme
(define (inline-quiet snap trigger)
  (and (eq? trigger 'automatic)
       (string-suffix? ".md" (assq-ref snap 'source))))
(define (no-long-inline-inserts snap item slice part)
  (if (> (string-length slice) 400)
      '(deny "Take a smaller slice first")
      #f))
(add-hook! 'ai-completion-suppress-hook 'inline-quiet)
(add-hook! 'ai-completion-accept-hook 'no-long-inline-inserts)
```

The controller sends at most 4,096 characters of prefix and 1,024 of suffix
(UTF-16 units, without splitting a character), from the current buffer revision.
Loopback and file-deny rules still apply; no chat history, credential values or
buffer paths go to the model. `ai-inline` can take a list of context transforms;
label any excerpts they add with `ai-region` or `ai-sources`. llama.cpp supports
these as `input_extra`, but has no one-off instruction field. The adapter does
not follow redirects. Non-AI completion is unchanged.

For a Scheme driver, run `(ai-inline-trigger! controller)` in an owner-side
command (`:where 'server`) with the calling frame's file selected. The lower-level `(ai-complete prefix
suffix context backend options cancel)` runs inside `ai-start`; pull it with
`ai-next` or pass it to `ai-collect` with `(ai-destination 'ghost
(ai-inline-point))` constructed in that command. Pass a
`source` option containing the `ai-region` snapshot when supplying your own
buffer-derived prefix/suffix. In frame code, `(ai-inline-accept! 'word)` uses the
same guard and undo path as the command.
