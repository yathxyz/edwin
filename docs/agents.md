# Running agents

With `agentHub` configured, Edwin shows every coding agent Workbench knows, whatever harness runs it, and their
helpers at any depth. It reads their history as a tree and writes to them. The work is in
`scm/agent-sessions.scm` (the list), `scm/session-view.scm` and the other `session-` files (a session) and `scm/agent-tree.scm`
(the tree); `src/agent-tree.ts` reads, draws and sends.

## The list

`M-x agent-sessions` (`C-c a l`) lists the agents. The line at the top counts those that need you, those finished for you to
read and those that work. Each agent is one line: a sign, its number in Workbench, its title, how it stands and what matters now
(the question it asks, what it runs, or the first words of what it made), and for how long. From 110 columns on the harness
is there too, and the host where it is not the usual one.

    3 need you · 1 finished, for you to read · 3 working

    ~/garden
    ● 11a Lay the beds out     Needs you · Which side gets the tomatoes?      3m
    ✓ 13c Count the seeds      Finished, for you to read · There are 41 …    12m
    ✻ 14d Water plan +2        Working · Reads the rain records               4m

The agents stand in groups by folder, or by state (`s`; it is kept for the next start). In a group come first those that
need you, then what is finished for you to read, then what works, then the latest. Of what is over only a few are shown and one line
counts the others. Helpers are folded under the agent that started them, which shows how many there are; one that needs you is
always shown.

"Finished, for you to read" is said of an agent that ended its turn with nothing left to do and whose work you have not
opened in Workbench. Opening it here, or looking at it, does not count as reading.

| Key | |
|---|---|
| RET, `l` | open the agent: a session the hub runs as its transcript, any other as described below |
| SPC | look at the agent at point in a small window that goes with point; again: close it |
| `P` | write a message to it, also from that window |
| TAB | open or close its helpers; on a heading fold the group; on "… 4 more" show them |
| `s` / `e` | group by folder or state / show all that is over, or only the latest |
| `]]` `[[`, `M-<down>` `M-<up>` | next, previous group |
| `/` | show only the agents with every word typed, in title, folder, state or what matters now; ESC shows all again |
| `a` / `x` | start an agent with a task, see below / drop the line of a start that did not come about |
| `c` / `r` | cancel its turn / ask the hub again |
| `S` / `M` | show or hide the sea / stop or start all motion |
| `q`, `h` | go back |
| `?` | all keys |

In a filter `s:needs` looks only at the state, `a:codex` at the harness or kind, `n:seeds` at the name and `o:birch` at the host.

The small window shows the whole title, folder, harness and host, then the whole question and how long it waits, what the
agent does now, or its last answer; then what became of your last message, or why no message can reach it. Permission requests are not
answered from the list: `C-c a !` answers those of sessions the hub runs, and any other is answered where the agent runs.
`M-x agent-session-remove` ends and forgets a session the hub runs.

`M-x agent-find` (`C-c a f`) finds an agent the same way from anywhere and opens it. Running ones come first.

### A new agent

`a` opens a line at the bottom. Type what the agent should do and press RET: it starts with that as its first prompt. The line
says what it would run with: the agent, what it asks you before it acts, and the folder, which is that of the agent or group at
point, else the last one used. Nothing is sent before RET. A blank line starts nothing, and `C-g` and ESC leave the line.

    New agent (claude: asks before changes, ~/garden): Water the beds by the wall

| Key in the line | |
|---|---|
| `M-a` | the next agent the hub offers, those on other hosts too |
| `M-r` | its next mode: how much it asks |
| `M-i` | choose the folder, by its full path; `C-g` there leaves it as it was |
| `M-e` | go on in a window, for a task of several lines; `C-c C-c` starts the agent, `C-c C-k` drops the text |

Where Workbench gives an agent its own copy of the project, the line above says so: "works in a copy of the last commit, without 3
changed files". What you have not committed, new files too, the agent does not see. The number is there when Edwin runs on that
machine itself. A folder without Git cannot be copied: the line says that no agent can start there, and RET sends nothing. An
agent on another host works in the folder itself.

A text that begins with `s:`, `a:`, `n:` or `o:` is not sent: it filters the list, as after `/`.

"Its own settings" means that Edwin asks for no mode, and Claude Code and Codex do as they are set up on that host. omp then
approves everything by itself, and the line says so; it has no other mode to choose here. "NEVER ASKS" is the mode in which
Claude Code or Codex does anything without a question.

What you choose with these keys is kept for the next start, the mode for each agent. To decide it in `init.scm`:
`(set! agent-start-agent "codex")`, `(set! agent-start-mode "plan")` (the id of a mode; `#f` for the agent's own settings; an
agent without that mode follows its own settings) and `(set! agent-start-folder "/home/me/garden")`.

Until the session is there a line at the top of the list stands for it, and you can go on working. Point goes from that line to the
session, if you left it there; the session is not opened. If no answer comes, or the hub is busy, Edwin asks again for ten
minutes. All of these are one request to the hub, so no second agent starts, also when the connection to edwind breaks
meanwhile. Then the line says one of these:

- **Not started**, with what the hub said. `a` brings the task back with its agent, mode and folder, to be changed and sent again; one of
  several lines comes back in the window. Where the hub names a session that ended, that session and its worktree are left as they are.
- **Not known whether it started**. RET on the line asks again for the same start. `x` drops the line, and ends nothing at the hub.

These lines are kept in edwind, or in Edwin itself where it runs alone, until that ends. `M-x agent-session-start` starts an
agent without a task and opens it.

### What moves

The three rows above the list are the sea. Each agent that no other one started and that is not over is a boat on it. The boat
shows what the agent is at: `✻` it thinks, `◩` a command of its runs, `●` it needs you, `◦` it waits, `✗` it stalled or
failed, `✓` its turn is over, `·` it rests. Under a boat that works the water goes slowly up and down, also during a long
thought. It is rough where something just happened: a prompt, a call that began or ended, a question. All of this comes from
what Workbench reports; nothing is made up. When nobody works, the water is flat. In a window with fewer than twelve rows there
is no sea.

In the list only the sign of an agent that works moves. Helpers hang on a branch under the agent that started them, and when
something happens to one a light runs up its branch. From 140 columns on the line of an agent that works also has its last
half minute: each cell is two seconds, higher where more happened, `✗` where a call failed.

Edwin keeps for the next start whether you had the sea shown. To decide it in `init.scm`, write `(set! agent-sea? #f)` or
`(set! agent-sea? #t)`. `(set! motion-moves? #f)` there stops everything that moves in Edwin, the signs of running jobs
too; `M-x motion-toggle` does it for now. Nothing moves either while your system asks for reduced motion, or while
the window or the page can not be seen.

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

While the agent works, a light runs slowly over the row it is at, and quickly when something just happened. During a long thought
the open prompt ends with `At work`. A helper stands on a branch: its sign breathes while it works, and each event sends a light up
the branch. When nothing of this moves, Workbench has not heard that the agent works. `M` stops all motion.

`/` looks in every word, also in output that is too long for the list, and reads only the prompts with something in them. While it is
not done, the first line says how far it is. This needs Workbench 0.2.47; with an older one the whole session is read first, and what
an output says after its beginning is not found.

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
it asks `C-c a !` answers. When no session can start from an entry, both say why. After a lost answer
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
- To start an agent with a task, a Workbench that takes `text` and `key` in `POST /v1/sessions`. An older one refuses such a request, and
  the list says "This Workbench cannot start an agent with a task yet"; nothing is started then.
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
