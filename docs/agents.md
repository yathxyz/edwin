# Running agents

With `agentHub` configured, Edwin shows every coding agent Workbench knows, whatever harness runs it, and their
helpers at any depth. It reads their history as a tree and writes to them. The work is in
`scm/agent-sessions.scm` (the list) and `scm/agent-tree.scm` (the tree); `src/agent-tree.ts` reads, draws and sends.

## The list

`M-x agent-sessions` (`C-c a l`) lists the agents: who, state, project, what it is doing, host, harness and model.
Lines do not wrap; a narrow window shows the first columns.
Those waiting for an answer come first, ended ones last and mostly folded. Helpers stand under the agent that
started them; TAB on their line shows all of them or only those at work.

| Key | |
|---|---|
| RET | open the agent: a session the hub runs as its transcript, any other as its tree |
| P | write a message to the agent on the line |
| / | find an agent by name, task, type, project, host, harness or state and go to its line |

`M-x agent-find` (`C-c a f`) finds an agent the same way from anywhere and opens it. Running ones come first.

## The tree

A turn is a prompt and all that followed. A step is one round of the agent's loop: what it said, and the calls it made.
A step that is finished folds to one line that says what it did and how long that took, such as
`Read 6 files, searched 2 times, ran 1 command  14s`; what the agent said there takes up to four lines. A failed call
stays visible under a closed step. The newest step stays open, and so does one with a helper, an open question or a call
that still runs. A call and its result are one node. A branch left at a fork is one node where it left.

`?` lists the keys in Edwin.

| Key | |
|---|---|
| TAB, `za` / `zo` / `zc` | open or close the node / open / close |
| RET | open what the node is: a helper's own history, a fold, every word of an entry |
| `l` / `h` | open the node, then go into it / close it, then go up |
| `>` / `<` | open one more level / close one |
| S-TAB, `zM` / `zR` | only the turns / folded as at first |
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
what its hit is in, and going on to the next hit closes that again.

`C` lists what the model had in front of it at the entry at point, to the end of that step: how many entries and tokens,
the last compaction, what was attached, and the entries themselves, 256 at a time (`+` for more). On a prompt of your own
it is what came before the prompt. `F` there, or straight from the tree, writes the first prompt of a new session that
keeps just that, in a window titled `Fork after: ...`; your own prompt is the draft. Files are not put back, and the new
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
