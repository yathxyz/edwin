# Running agents

With `agentHub` configured, Edwin shows every coding agent Workbench knows, whatever harness runs it, and their
helpers at any depth. It reads their history as a tree and writes to them. The work is in
`scm/agent-sessions.scm` (the list), `scm/session-view.scm` and the other `session-` files (a session) and `scm/agent-tree.scm`
(the tree); `src/agent-tree.ts` reads, draws and sends.

## The list

`M-x agent-sessions` (`C-c a l`) lists the agents: who, state, project, what it is doing, host, harness and model.
Lines do not wrap; a narrow window shows the first columns.
Those waiting for an answer come first, ended ones last and mostly folded. Helpers stand under the agent that
started them; TAB on their line shows all of them or only those at work.

| Key | |
|---|---|
| RET | open the agent: a session the hub runs as its transcript, any other as described below |
| P | write a message to the agent on the line |
| / | find an agent by name, task, type, project, host, harness or state and go to its line |
| S | show or hide the sea |
| M | stop or start all motion |

The sea is the three rows above the list. Each agent that no other one started is a boat on it. The boat shows what the
agent is at: `●` it thinks, `◩` a command of its runs, `◆` it waits for you, `◌` it waits for other work, `✗` its last
turn failed, `✓` it is done, `·` it rests. Under a boat that works the water goes slowly up and down, also during a long
thought. It is rough where something just happened: a prompt, a call that began or ended, a question. All of this comes from
what Workbench reports; nothing is made up. When nobody works, the water is flat. In a window of fewer than twelve rows
there is no sea.

Edwin keeps for the next start whether you had the sea shown. To decide it in `init.scm`, write `(set! agent-sea? #f)` or
`(set! agent-sea? #t)`. `(set! motion-moves? #f)` there stops everything that moves in Edwin, the signs of running jobs
too; `M-x motion-toggle` does it for now. Nothing moves either while your system asks for reduced motion, or while
the window or the page can not be seen.

`M-x agent-find` (`C-c a f`) finds an agent the same way from anywhere and opens it. Running ones come first.

## A session

A session opens as the list of your prompts, each with what came of it: how long it took, the answer, what failed, how many files
changed and commands ran. Beside the list stands the whole entry that point is on. It is the same for every harness: a call is named
by what it did and to what, and what a harness does not keep is said once, at your prompt.

| Key | |
|---|---|
| RET | open a closed prompt; on any other line go and read what stands beside it, `q` goes back |
| `C-M-v`, M-PageDown / M-PageUp | scroll what stands beside the list, from the list |
| `t` / `c` | the time line / the context beside the list instead of the entry; again: the entry, at the place gone to |
| `p` | one pane or two. With one, and in a window under 80 columns, what is read takes the place of the list until `q` |
| `/` | keep only what has the words, in all that was said, run and answered; `ESC` shows everything again |
| `fe` `fd` `fr` `fa` `fu` `fh` | keep only failures, edits, commands, what the agent said, your prompts, helpers |
| `r` | the stored JSON instead of the readable entry, until pressed again |
| `s`, `C-o` | find an entry by a few letters; back to before the last jump |

The keys of the tree below for folding, moving, copying, writing and forking do the same here; `?` lists all of them.

The time line shows when each prompt and step ran, how long it took and what ran at the same time. The context shows what your next prompt
is sent together with and what takes the room. Both go with the list, and the list with them.

Whether there are two panes and what stands beside the list is kept for the next session and the next start. To have it always the same,
set it in `init.scm`: `(define session-panes 1)`, `(define session-beside 'time)` (`'entry`, `'time` or `'context`).

Other forms of the same session have no keys: `M-x session-show-1` (the tree), `session-show-2` (what came of each prompt, by kind),
`session-show-3` (an index of every entry) and `session-show-4` (only what matches). A Workbench that does not give the entries of a
session yet gets the tree.

## The tree

A turn is a prompt and all that followed. A step is one round of the agent's loop: what it said, and the calls it made.
A step that is finished folds to one line that says what it did and how long that took, such as
`Read 6 files, searched 2 times, ran 1 command  14s`; what the agent said there takes up to four lines. A failed call
stays visible under a closed step with what went wrong, on up to six lines; where Workbench sent only the start of it, the
line says which key shows the rest. Opened, only the lines of its output that say what went wrong are red. What was said is
broken at 100 columns, titles, calls and output at the edge of the window. The newest step stays open, and so does one with a helper, an open question or a call
that still runs. A call and its result are one node. A branch left at a fork is one node where it left.

`?` lists the keys in Edwin.

| Key | |
|---|---|
| TAB, `za` / `zo` / `zc` | open or close the node / open / close |
| RET | open what the node is: a helper's own history, a fold, every word of an entry |
| `l` / `h` | open the node, then go into it / close it, then go up |
| `>` / `<` | open one more level / close one |
| S-TAB | only the prompts; again: their steps too, everything down to the calls, folded as at first |
| `zM` / `zR` | only the prompts / folded as at first |
| `C-j` `]]` / `C-k` `[[` | next / previous node |
| `gj` `C-M-n` / `gk` `C-M-p` | next / previous node of the same parent |
| `gh` `C-M-u` / `gl` `C-M-d` | up to the parent / down to the first child |
| `]q` `[q`, `]e` `[e`, `]d` `[d`, `]m` | your prompts, errors, edits, the latest message |
| `G`, `f` | the end; while point is on the last node it follows what comes |
| `/`, `n`, `N` | find in the whole history, in folds and what is not loaded too |
| `in`, `an` | text objects: the node's text, the node with what is shown under it |
| `y` / `Y` | copy the node's text / its stored JSON, byte for byte |
| `J` | show its stored JSON |
| `P` | write to the helper at point, or else to this agent |
| `C` | what the model had in front of it at the entry |
| `F` | start a new session after the entry |
| `b` | back to where this history was opened from |

New entries do not move point, the window or a selection; the mode line says how many there are. A search opens only
what its hit is in; going on to the next hit, or leaving the search with ESC or `C-g`, closes that again.

`C` lists what the model had in front of it at the entry at point, to the end of that step: how many entries and tokens,
the last compaction, what was attached, and the entries themselves, 256 at a time (`+` for more). On a prompt of your own
it is what came before the prompt. `F` there, or straight from the tree, writes the first prompt of a new session that
keeps just that, in a window titled `Fork after: ...` with what was said or done last before it; your own prompt is the
draft. While that window is open, a line in the tree shows where the new session starts. Files are not put back, and the new
session asks before it acts, whatever the first one was allowed. Sending the prompt opens the new session's history; what
it asks is answered from its row in the list. When no session can start from an entry, both say why. After a lost answer
send the same words again: until Edwin, or the daemon it is attached to, ends, that does not start a second session.

## Messages

`P` opens a window for the message. Its name says who it is for. `C-c C-c` or `ZZ` sends, `C-c C-k` or `ZQ` drops the
message; leaving the window another way keeps it as that agent's draft until Edwin ends. In Edwin only that window
sends, and it takes a key pressed there. When Scheme, a macro or a timer starts the command, it asks first, and only a
`y` pressed after the question sends. `Ed.agentSessions.rpc`, which pages use, refuses messages and forks. A daemon
asks nothing: where `agentHub.steer` is on, every program admitted to it may send.

After `C-g` the message is still on its way. When it has arrived, its window closes; if you have written more there, that
stays, not sent. After a lost answer send the same words again: they arrive once. That promise holds until Edwin, or the
daemon it is attached to, ends. With 1024 messages unanswered, a new one is refused; one that failed before it was sent
is not among them.

The message then stands at the end of the agent's history with what Workbench knows of it: not asked for yet, handed
over and when, missed because the agent ended, or unknown. It gives way to the agent's own record of it once there is
one. An agent that cannot be reached says
why.

## What it needs

- `agentHub.url` and `agentHub.tokenFile`, as for `agent-sessions`. The token needs the scope `read`, and `control` to
  send. `agentHub.steer: true` allows sending; without it `P` says so.
- A Workbench that serves `/v1/observed/{id}/tree`, and `/v1/observed/{id}/message` with `/messages`. Without
  them the list still works, and opening an agent says that the route is missing. `C` and `F` need `?context=` of the tree
  route and `/v1/observed/{id}/fork`; without them they say that they are not available yet.

## The prompt window

Claude Code, Codex and omp open the prompt you are writing in your editor with Ctrl+G. With `edwin -f prompt-window`, or
`edwinclient -f prompt-window` for a frame of edwind, as that editor (`$VISUAL` or `$EDITOR`), the agent's last answer stands
beside the prompt, or above it in a terminal of less than 120 columns. You can type at once; the answer comes when it is read.

These keys work in the prompt, also in Insert state, and in the pane. The bar `▌` marks where you are in the pane.

| Key | |
|---|---|
| `C-↓` `C-↑` | next, previous paragraph; in the overview the next, previous prompt |
| `M-PageDown` `M-PageUp` | a page on, back (`C-M-v` too) |
| `M-q` | quote in the prompt what has the bar, or what is selected in the pane |
| `M-?` | go to the next question the agent asks there and quote it; again: the one after |
| `M-p` `M-n` | the answer before, after; `M-n` on the last one also looks for a newer one |
| `M-i` | the overview: every prompt and what came of it; again: the answer to the prompt with the bar |
| `M-/` | show only the prompts with some words in them or in what came of them; `M-/ RET` shows all again |
| `M-r` | hide the pane, show it again |
| `M-o` | go to the pane, where `RET` opens an entry into its steps and calls, `/` narrows, `T` shows the session in Workbench's tree (see above) and `q` goes back |

Faults of grammar and spelling get a quiet line under them once you are past the word. harper finds them on this machine;
nothing is sent anywhere, and without `harper-ls` on the PATH there are no lines. Code, paths, names, quotations, lines in
another language and words the agent used are left alone.

| Key | |
|---|---|
| `M-s` | go to the marked fault here or after this, and choose with `C-n` `C-p` `RET` what to put; `M-s` again passes over it. After the last one you are back where you were writing |
| `]s` `[s` | next, previous fault, in Normal state |
| `M-S` | take the lines away, show them again |
| `z=` `zg` | in Normal state: what to put for this one; keep this word as one of yours |

harper takes British spelling as right; `(set! harper-dialect "American")` in `init.scm` changes that, and
`(set! prompt-window-writing? #f)` leaves out the lines. `M-x writing-mode` marks faults in any Markdown file.

`:wq`, `ZZ` and `C-x C-c` give the prompt back to the agent, from the pane too; `:cq` gives back nothing changed. No
completions come up by themselves; TAB completes a word, also from the answer. To leave the names of the keys out of the
pane's mode line, put `(define prompt-window-keys? #f)` in `init.scm`.

The conversation is read from the session's own file on this machine, its end first, so a long one opens as fast as a short
one. Nothing is written to it, and no Workbench is needed but for `T`. Which session it is, Edwin sees from the program that
started it; where that is no such agent, or outside Linux, the prompt opens alone. A part of a conversation that you left by going back
is not shown.

Codex keeps its sessions in a server in the background unless told not to, and then nothing says which session a window of it
shows. Edwin looks at the sessions which that server has open now, in the folder you started Codex in. If there is one, it is
shown, with its first prompt in the mode line so that you see which it is. If there are several, or one may be missing (a session
without a prompt yet, or Codex started with `--cd`, `--worktree` or `--remote`), the pane lists them, the newest first: `C-↓` `C-↑`
and `M-i` take one, or `None of these`. You can go on typing meanwhile. If there is none, the prompt opens alone. A session stays
open for about a minute after you left it, and one you resumed from another folder counts as being there: if the title is not
the one you expect, `M-r` puts it away. `codex --no-daemon` leaves no doubt.

With `--no-daemon`, for a minute after `/new` or `/resume` and beside a side conversation, Codex has more than one session open;
Edwin then says that it cannot tell which one asked, and shows none.

The files are `native/js/prompt-session.ts` (finds and reads the session) and `scm/prompt-window.scm`.
