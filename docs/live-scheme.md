# Live Scheme development

Evaluate source without leaving the buffer. An annotation at the evaluated form's last line is
not buffer text: it is not saved, copied or added to undo. Editing the evaluated text or the
line showing the annotation removes it. The echo area also reports the value or error. Region
and buffer evaluation return the last value. An Emacs prefix (`C-u`) inserts the printed result instead,
including the bounded representation for long or circular values.
In standalone Edwin an evaluation may ask, for example with `(y-or-n-p "Sure?")` or
`(call-interactively 'goto-line)`. Its question waits until you are between two commands, and then
has the keys until it is answered; `C-g` quits the evaluation.
With multiple cursors, live Scheme commands run once at the primary cursor (using its region
for region evaluation). REPL commands also run once; ordinary editing still uses all cursors.

| Action | Emacs keys | Evil normal/visual keys |
| --- | --- | --- |
| Evaluate preceding expression | `C-x C-e` | `SPC m e e` |
| Evaluate top-level form | `C-M-x` | `SPC m e d` |
| Evaluate region | `C-c C-r` | `SPC m e r` |
| Evaluate buffer | `C-c C-b` | `SPC m e b` |
| Backtrace for last evaluation error | `C-c C-e` | `SPC m e x` |
| Open REPL (`M-x scheme-repl`) | `C-c C-z` | `SPC m e z` |
| Send top-level form to REPL | `C-c C-s` | `SPC m e s` |
| Step through top-level form | `C-c C-t` | `SPC m e t` |
| Break on named procedure | `M-x scheme-breakpoint` | `SPC m e p` |
| Full documentation and definition | `C-c C-d` | `SPC m e h` |
| Jump to definition only | `M-.` | `SPC m e j` |

While you type a call, its argument list appears in the echo area; in large buffers it waits
until you pause typing. `M-x find-definition` prompts for a name; it visits the recorded source
if available, otherwise reports the location.
`M-x apropos` lists bound names matching a regexp, and `M-x inspect-expression` opens the
inspector on an expression's value. Bundled Scheme source is available; embedded JavaScript
and native primitive implementations may not be available to visit.

## REPL

`RET` submits complete input and inserts a newline when the Scheme reader needs more input.
`C-j` in Insert state inserts a newline unconditionally. `M-p` and `M-n` browse input history, retained across
sessions; `TAB` completes a bound name and shows documentation beside the candidates.
`C-c C-i` opens the inspector on the last successful REPL result, even after later source
evaluations. `RET` enters the part on the current line and `l` goes back. In an attached
inspector, `n` and `p` page through large objects. The transcript and prompts are read-only.

The REPL and source evaluation use the same global environment: the local image in standalone
Edwin, or the daemon image in `edwinclient`. `M-x eval-in-frame` and Evil `:(…)` deliberately
address the frame itself. So do `M-:` and `C-x C-e` with a form about the buffer you are in: a
variable that has a value of its own there, `setq-local`, or a call of a procedure whose name has
the property `in-frame`, as in `(put 'my-procedure 'in-frame #t)`. A `begin` of such forms is one
too. A form sent from a source buffer retains its source location and leaves
any draft REPL input intact. Output from the current output port is added during evaluation, before
the result. Attached output has a per-evaluation limit; the transcript marks truncation.
`C-c C-c` in the REPL or `C-g` interrupts the running evaluation.
An attached evaluation also appears in `M-x list-jobs`: `RET` shows its captured output or
error and `c` interrupts that evaluation. If another command is waiting on a background job,
`C-g` abandons that wait first, without interrupting the evaluation or cancelling the job.

## Redefinitions

Evaluate `define`, `define-command`, `define-key` or a hook setup again to change the running
editor. Global references use binding cells. Keymaps and `add-hook!` retain the name of a named
callback, so the next dispatch in an already active mode sees the new procedure. Hook changes
apply on the next firing; redefining a mode does not re-run its initializer on existing buffers.
Re-enter the mode to apply new buffer-local setup.
Update existing maps with `define-key`; if you replace a map object, re-evaluate definitions
that inherited the previous object.

From a shell, `edwinclient -e` inspects the daemon image, not the private state of a particular
frame. This example installs a demo command, lists its bindings, inspects it, then replaces it:

```sh
edwinclient -e '(define-command (demo-greet) (message "Hello"))' \
               '(define-key global-map "C-c 7" demo-greet)'
edwinclient -e '(map (lambda (row) (list (car row) (where-is-internal (car row))))
                     (filter (lambda (row) (eq? (cadr row) (quote command)))
                             (apropos-internal "^demo-")))'
edwinclient -e '(procedure-source demo-greet)'
edwinclient -e '(define-command (demo-greet) (message "Hello again"))'
```

`apropos-internal` takes a regexp; `""` matches all names. `where-is-internal` reports the
bindings in the daemon's selected buffer; `lookup-key` queries a particular keymap.
`procedure-source` takes a procedure and returns its retained lambda as data, or `#f` when
there is no Scheme source. It does not reconstruct comments, a docstring, the interactive
spec or captured values. Use `procedure-documentation` for the docstring and
`find-definition-location` for a recorded file and line.

Edwind journals successful top-level `define-command` and `define-key` forms and sends them
in order to attached frames. The next local key dispatch uses the new definition; later
frames replay it on attach. A `begin` mixing definitions with ordinary calls is not journaled.

Redefinition does not rewrite an active stack frame, a captured lexical binding, a saved procedure
object, a procedure copied into another binding, or a macro expansion in code already compiled.
Re-evaluate callers after modifying a macro, and re-register anonymous callbacks when replacing
them. `defvar` and `defcustom` keep existing values; use `set!` to change one. Existing record
instances keep their original type. Host primitives and native modules are not hot-replaced by
editing their implementation source.

## Where new behaviour goes

Start new editor behaviour in Scheme: commands, modes, bindings, prompts, view layout and face selection.
Keep mechanisms in TypeScript/Rust: storage, rendering, protocols, filesystem authority and measured hot loops.
When Scheme needs a mechanism, expose a general operation and test it independently of the mode.

The [editor command measurements](scheme-speed.md) compare both evaluators with TypeScript on motion,
editing, a Markdown outline scan and completion. They distinguish the cost per command from the cost of
calling a primitive in a loop.

For example, `scm/dired.scm` decides which entries a command acts on and when deletion needs a second
confirmation. `scm/dired-view.scm` chooses the sort, mark column, file details, link annotation and faces.
The host supplies raw directory snapshots, anchored file operations, path completion and a bulk table writer.
Neither visiting nor deleting parses a displayed filename. In an attached listing, try
`edwinclient -e '(procedure-source dired-mark)'`; a replacement `define-command` reaches the open frame.

Measured on Linux x86-64 (Core i5-13500), release terminal build, 3,000 empty files in a temporary
directory, warm filesystem. Each sample starts a fresh frame and presses `RET` on the directory in
its parent listing. The endpoint is the first 80×24 terminal draw showing the entries. Attached runs
use a real edwind over a Unix socket. Medians of nine pairs, alternating which version runs first:

| Frame | RET to draw, 0.6.0 → 0.6.1 | Longest non-poll interval on frame thread |
|---|---:|---:|
| Standalone | 15.94 → 15.44 ms | 15.46 → 15.10 ms |
| Attached | 19.57 → 18.41 ms | 9.65 → 8.56 ms |

The initial Scheme view took 20.85 and 26.67 ms respectively. The general table operations now
format repeated metadata once, broadcast uniform columns and install text and face ranges in one
edit. Slow local metadata scans give the event loop a turn between batches. These measurements
are not a bound on a cold or remote filesystem.

## A line above the text

`header-line-format` is the line above the text of a window: a text, a procedure that gives one, or
`#f` for no such line. `set!` it for one buffer, `set-default` for all of them.

```scheme
(add-hook! 'text-mode-hook
  (lambda ()
    (set! header-line-format
      (lambda () (string-append (buffer-name) "  line " (number->string (line-number-at-pos)))))))
```

The procedure is called in the buffer, at the window's point, each time the window is drawn, so it has
to be quick and cannot wait for anything. An error in it is shown in the line.

## Reading and editing text without moving point

`(buffer-find-string literal from to)` searches the accessible current buffer for
an exact, case-sensitive literal; reverse the endpoints to search backwards.
It returns the one-based match start or `#f`, without changing point or match
data. The whole literal must fit. Use it for positional scans on the rope;
existing `search-forward` and `search-backward` also move point.

`(replace-region start end text)` uses the editor's range replacement, including
read-only checks, markers, undo and point adjustment. It doesn't move point to
the insertion site first. `(narrow-to-region start end)` restricts subsequent
editing and display to a subrange; `widen` removes the restriction.
`(buffer-size [buffer [whole?]])` normally measures the accessible region;
pass `#t` for `whole?` to distinguish a narrowed boundary from physical EOF
without widening. Positions and sizes here count UTF-16 code units.

## Stepping and interruption

In `*Backtrace*`, use `s` to step into, `n` to step over, `o` to step out, `c` to continue, and
`q` to abort. `RET` displays locals for the frame at point; `e` evaluates in that frame, and `v`
inspects a local. The source pane highlights the current expression when its buffer is available.
A backtrace saved after an evaluation error is a snapshot; there is no running frame to continue.
Each attached frame has its own live backtrace. Invoking `kill-buffer` on the
displayed live backtrace aborts that stop. Closing the buffer from Scheme does
not abort it, and dismissing a saved backtrace does not affect a live job.
Stepping can reuse the same backtrace buffer. Commands act on the stop that
was displayed, not the buffer ID or the latest stop notification. A key, prompt
answer or close request for an earlier pause cannot act on its successor.
Resuming a stop also cancels its outstanding prompts and frame evaluations;
an answer to an old prompt cannot change a local at the next pause.
Unsubscribing by buffer ID alone never aborts. A debugger source location
does not authorize visiting a replacement buffer, even one with the same name.
A file/line label without an editor revision (for example, installed library
code) can still be displayed in a trace. It is not a checked debugger jump.
Ordinary `find-definition` uses a separate message. With an older daemon,
a name-only source message no longer opens a buffer; use matching versions.

Use matching frame and daemon versions for backtrace commands. A frame without
the owner's display receipt cannot control the stop. `q` and close-to-abort on
a step stop also work with versions supporting the earlier checked-abort
protocol. **`C-g` still interrupts the evaluation independently of the view.**

At the protocol level, a CLI debugging its own evaluation must keep the
connection open and send the backtrace buffer and `ctx.debugStop` from its
`display` message. A thread number, a new `edwinclient -e` connection or a
raw Scheme debugger primitive cannot stand in for that receipt.

Put `(break)` in a procedure body to stop at that expression. Set or clear a procedure breakpoint
with `M-x scheme-breakpoint` / `M-x scheme-clear-breakpoint`, or `(breakpoint 'name)` /
`(clear-breakpoint 'name)`. `(trace 'name)` and `(untrace 'name)` enable or disable logging calls
and returns during Scheme evaluation, with indentation by call depth. `M-x scheme-trace` and
`M-x scheme-untrace` prompt for a name. Named breakpoints and traces follow redefinitions.
Tail calls replace their caller's stack frame, so stepping out follows the actual stack. The trace
logs a tail transfer (`↪`) immediately rather than retaining a pending return for a dead frame.

**Source evaluation and the REPL** use bounded generator slices. `C-g` aborts the
live evaluation (an attached frame sends an interrupt for its pending request).
Cleanup continues cooperatively without stopping at breakpoints. Changes made to
the editor before the interrupt remain in effect.

**Interactive commands** keep ownership of key dispatch. Browser, native standalone
and attached frames use the generator evaluator. Their ordinary Scheme commands
use compiled bodies, not the live debugger. Short commands need no timer turn;
long commands yield at Scheme safe points so the host can receive `C-g`. `C-g`
does not interrupt the cleanup of an interrupt already being unwound. A key
received then stays queued. Once a handler finishes normally, a later safe point
can deliver the next interrupt. A prompt or foreground job wait has its own quit
behavior. `init.scm` commands need no cooperative-I/O opt-in for interruption.

The default headless editor uses the direct evaluator, as do Scheme pool workers.
An ordinary direct command runs synchronously: it retains the evaluator watchdog
but does **not** poll for `C-g` while running. See [threads](threads.md#timers-and-shared-buffers)
for edits that can arrive during a generator command's yield.

`command-interrupted` is a subtype of `quit`, not `error`. An `error?` guard lets
it through. A `command-interrupted?`, `quit?`, or catch-all (`else` or `#t`)
clause still catches it; re-raise it if the command should stop.

**In edwind**, `C-g` in the calling frame requests the existing daemon `quit`
condition. A separate `edwinclient -e` can instead deliver `command-interrupted`
to the command on its owner thread. Inspect `(map (lambda (t) (list (thread-number t)
(thread-name t))) (all-threads))`, then, for example, interrupt thread 17 if
it is still running:

```scheme
(let ((t (find (lambda (t) (= (thread-number t) 17)) (all-threads))))
  (and t (thread-interrupt t (make-condition 'command-interrupted "Interrupted by client"))))
```

These are Scheme safe points, not forced preemption inside a synchronous host
or native primitive (including Scheme callbacks it invokes synchronously).
This includes an already compiled call that inlined a synchronous primitive: if
you redefine that primitive as a Scheme procedure that must suspend, re-evaluate
the calling definition too.
