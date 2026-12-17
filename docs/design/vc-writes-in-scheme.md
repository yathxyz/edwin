# Version-control writes in Scheme

Design for [row 19](../scheme-moves.md). Git and Jujutsu status, log, blame,
comparison panes and hunk staging are already Scheme commands over host
reads, `%git-index-request` and `%git-apply-files!`. This design moves the
commands that change a repository: commit, branch, reset, stash, tag,
sequencer, fetch, pull and push for Git, and the 21 `jj-*` write commands.

It proposes a small host interface. Scheme names one operation from a closed
set and passes handles and bounded text. The host builds the argv, draws any
question, takes the user's answer, checks that nothing changed, runs the
child and returns an outcome. Rebase-todo editing, `git-rebase-interactive`
and the time machine are out of scope, because another change is moving
them now. The interfaces below are proposals; nothing here changes code.

Assumptions. The host runner (`Vc.start`, `Vc.run`) is not rewritten. The
existing confirmations keep their wording. A device key that started a
command counts as fresh input exactly as `Ed.takeFreshKey` defines it today.

## Starting point

### The shared runner

Every Git and JJ child goes through `src/vc.ts`.

- **What can start.** `checkStart` (`src/vc.ts:812`) admits a subcommand
  only if it matches `^[a-z][a-z0-9-]*$`. It refuses the switches in
  `GIT_REFUSED` and `UNDOES` and empties the repository's alias for the
  subcommand (`-c alias.SUB=`). `GIT_BASE` turns off fsmonitor, the pager
  and external diff. `ENV` sets `GIT_EDITOR=false` and no terminal prompt
  (`src/vc.ts:174-264`).
- **Hooks and trust.** Only the commands in `GIT_HOOKED` (commit, push,
  merge, rebase, cherry-pick, revert, am) keep hooks, and only in a trusted
  project. `gitWriteTrust` (`src/vc.ts:466`) asks
  `Ed.proc.requestProjectTrust` when the repository has local drivers,
  filters, gpg settings or hooks. Every other write runs with `NO_HOOKS`
  (`core.hooksPath=/dev/null` and `hook.*.enabled=false`) and
  `submodule.recurse=false`. File and index writes run isolated with
  `VIEW_ENV` and the private `viewSettings` config (`src/vc.ts:508`); a
  configured filter is refused there.
- **Transport.** `transportEnv` (`src/vc.ts:563`) drops repository-local
  credential helpers, `sshCommand` and askpass. It refuses `uploadpack`,
  `receivepack`, `gitProxy`, `alternateRefsCommand` and remotes whose name
  starts with `-`, and sets `protocol.ext.allow=never`. `jjTransportEnv`
  (`src/vc.ts:670`) does the same for `jj git`. `jjAdopts` and
  `jjLocalPolicy` (`src/vc.ts:689`, `:728`) refuse settings a JJ repository
  brings and point `git.subprocess-path` at `/dev/null`.
- **Repository identity.** `gitPlace` (`src/vc.ts:436`) checks rev-parse's
  toplevel, git dir, common dir and hooks path against the files on disk.
  Before a write starts, `Ed.worktreeWriteBinding` (`src/worktree-repo.ts:87`)
  re-reads the `.git` pointer, `commondir` and the `gitdir` backlink and
  refuses on any change. `Vc.worktreeScopeOf` (`src/worktree-repo.ts:10`)
  pins the working directory by descriptor and sets
  `GIT_CEILING_DIRECTORIES`.
- **Order inside `start`.** `start` (`src/vc.ts:903-1034`) prepares the
  environment and then calls the caller's `beforeWrite` (at `:1004`). Then
  `checkTrust` checks trust revocation, and the child spawns. `beforeWrite`
  is the last point where a caller can refuse.
- **Log and bounds.** Children log to `*vc-process*` (256 KiB, 8 KiB of
  error kept per child, `src/vc.ts:295`). The per-call limits are:

  | Call | Timeout | Output |
  |---|---|---|
  | read (`gitProbe`) | 5 s | 1 MiB |
  | JJ write (`OP`) | 120 s | 1 MiB |
  | Git commit and sequencer (`runLong`) | 600 s | 64 KiB head plus 64 KiB error tail |
  | Git remote | 1800 s | 16 MiB |
  | JJ remote | 1800 s | 1 MiB |

### Pinning and fresh input

- **Pinned repositories.** A published Git or JJ view holds its repository
  through `Ed.retainWorktreeRepo`. A native command keeps it with
  `Ed.holdWorktreeRepo` (`src/worktree.ts:88`).
  `Ed.worktreeDisplay.require` (`src/worktree.ts:125`) refuses a row while
  the view's freshness read is pending or failed.
  `Ed.checkWorktreeRepo` (`src/worktree-repo.ts:58`) signals
  `stale-view-stream` once the identity changes.
- **Fresh device keys.** `Ed.takeFreshKey` (`src/editor-core.ts:5613`)
  returns the device key that started the current command, once. It works
  only on the command's own thread, and only while the frame, window and
  selection generation are unchanged. The key is recorded only when every
  key of the sequence came from the keyboard in this generation
  (`src/editor-core.ts:7712`). Scheme calls, keyboard macros, repeats,
  timers and injected keys never carry one.
- **Fresh answers.** `Ed.yesOrNo(q, validate, true)`
  (`src/editor-prims.ts:4150`) accepts only a fresh device key as the answer
  (`Ed.readChar`, `src/editor-core.ts:6170`).
- **Existing consent receipt.** Hunk staging already uses this shape.
  `%worktree-apply-target` captures the issued row, and
  `%worktree-confirm-apply!` asks with `yesOrNo(q, check, true)` and mints a
  single-use `Consent` (`src/worktree-apply.ts:183`). `worktree-apply!`
  refuses any other receipt (`src/worktree-apply.ts:195`). Row 16's
  `buffer-lifecycle-prepare`, `%buffer-lifecycle-question`,
  `%buffer-lifecycle-answer` and `buffer-lifecycle-commit!`
  (`src/buffer-lifecycle.ts:197-287`) are the general form: a plan, then a
  host-drawn question, then a fresh answer, then a commit that consumes the
  plan once.

### Commit messages

`Vc.message` (`src/vc.ts:79`) opens a `vc-message-mode` buffer and returns
a promise of the cleaned text. `vc-message-finish` and `vc-message-abort`
(`src/vc.ts:101`, `:115`) settle it, and killing the buffer aborts. Scheme
can finish or abort a message but cannot open one.

`Vc.offerSave` (`src/vc.ts:1071`) asks before saving the repository's
modified buffers.

### Write operations today

Git commands are in `src/vc-git.ts`, JJ commands in `src/vc-jj.ts`. "Ask"
means a plain `Ed.yesOrNo` (no fresh-input check). "Recheck" means a
`beforeWrite` that re-reads state before spawning.

| Command | Line | Argv (essentials) | Loses or sends | Confirmation today |
|---|---|---|---|---|
| `git-status-discard` | 2577 | `clean -f -d -q --`, `checkout -q --`, or `apply --reverse [--index]` | working-tree changes, untracked files | ask; `checkPreimages` recheck |
| `git-commit`, `-amend`, `-reword`, `-fixup` | 2702-2790 | `commit --cleanup=verbatim -F -` (reword: `--amend --only --no-verify`; fixup: `--fixup=OID`) | amend/reword replace HEAD | `checkRewrite` (HEAD ref and oid) at open, finish and spawn; asks "Rewrite published commit" only when known published (2730) |
| `git-checkout` | 2940 | `switch --no-overwrite-ignore --no-guess --end-of-options B` or `--detach OID` | none (carried changes reported) | none |
| `git-branch-create`, `-new` | 2961 | `switch -c N` or `branch N AT`; name via `check-ref-format` (2919) | none | none |
| `git-branch-delete` | 2974 | `branch -d`, then `-D` | unmerged commits | ask before `-D` (2981); no oid recheck |
| `git-branch-rename` | 2988 | `branch -m OLD NEW` | none | none |
| `git-reset-soft`, `-mixed`, `-hard` | 2999 | `reset -q --MODE OID --` | mixed: staging; hard: uncommitted changes and overwritten untracked files | hard only: ask with the `overwritten` list (3008); no recheck |
| `git-stash`, `-index` | 3079 | `stash push [--staged] [--message=M]` | none | none |
| `git-stash-apply`, `-pop` | 3113 | `stash apply`/`pop --index`, retried without `--index` | pop drops the stash | `checkStash` recheck |
| `git-stash-drop` | 3133 | `stash drop` | the stash | ask (3135); `checkStash` recheck |
| `git-tag-create` | 3143 | `tag --no-sign` | none | none |
| `git-tag-delete` | 3152 | `tag -d` | the tag | ask (3156); no oid recheck |
| `git-fetch`, `-all` | 3272-3381 | `fetch --progress --porcelain [--all \| --end-of-options R]` | contacts a remote | none |
| `git-pull` | 3292-3382 | optional `branch --set-upstream-to`, then `pull --progress` | contacts a remote; merges or rebases by user config | none |
| `git-push` | 3335-3383 | `push --progress --porcelain [--set-upstream] --end-of-options R SRC:REF` | sends commits | none |
| `git-push-force` | 3335-3384 | adds `--force-with-lease=REF:LEASE` | remote commits | ask naming lost commits (3352); `pushDestination` recheck |
| `git-merge`, `-cherry-pick`, `-revert`, `-rebase`, `-rebase-upstream` | 3435-3494, 3784-3793 | `merge --no-edit`, `cherry-pick`/`revert` of commits or `A..B`, `rebase ONTO` | rewrites HEAD; may stop on conflict | none |
| `*-continue`, `*-skip`, `*-abort` | 3526, 3785-3796 | `--continue`, `--skip`, `--abort` | skip and abort lose the stopped work | continue: offer to save, ask if markers remain (3535); skip/abort: ask (3545) |
| `jj-new`, `jj-edit` | 725, 731 | `new REV`, `edit REV` | none | offer to save |
| `jj-redo` | 917 | `redo` | none | none |
| `jj-describe` | 745 | `describe -r REV --stdin` | old description | none |
| `jj-squash` | 757 | `squash --message=` | merges two changes | none |
| `jj-split` | 832 | `split` with `root-file:` filesets | none | none |
| `jj-abandon` | 737 | `abandon REV` | the change | ask (740) |
| `jj-rebase` | 785 | `rebase --source S --onto D` | none (recoverable) | ask (804) |
| `jj-undo` | 904 | `undo`, pinned to the head operation | snapshot changes | ask naming the operation (912) |
| `jj-bookmark-create`, `-rename`, `-track`, `-untrack` | 968-1011 | `bookmark create/rename/track/untrack` | none | none |
| `jj-bookmark-set` | 976 | `bookmark set`, then `--allow-backwards` | old position | ask before backwards (982) |
| `jj-bookmark-delete`, `-forget` | 999 | `bookmark delete`/`forget` | the bookmark | ask (1005) |
| `jj-git-fetch`, `-fetch-all` | 1078 | `git fetch [--all-remotes]` | contacts a remote | none |
| `jj-git-push`, `-push-change`, `-push-deleted` | 1086-1135 | dry-run plan, then `git push` | sends changes | ask only when risky (1112); plan and op recheck |

Every JJ write goes through `writeAt` (`src/vc-jj.ts:673`), which pins
`--at-operation=OP` and runs `workspace update-stale`. `requireOp` refuses
with `stale-view-stream` when the head operation moved. `viewPin` and
`target` (`src/vc-jj.ts:588`, `:607`) bind the change at point to the
frame, window, buffer version and point. `mutable` (`:577`) refuses
immutable changes, and `readInfo` (`:564`) refuses divergent ones.

Git operands come from `readRefs` (`src/vc-git.ts:2845`), which drops names
with control characters or a leading `-`, and from `namedRef` (`:2866`).
Typed revisions go through `resolve`/`commitOf` (`:637`, `:2908`); git
receives only full oids and listed ref names.

## Boundary

### What the interface guarantees

The guarantee covers a Scheme caller whose only route to Git and JJ writes
is the `vc-write-*` primitives. That caller cannot:

- **Choose the command line.** There is no argv parameter.
- **Choose a repository, ref or remote the host did not list.** An operand
  is a handle issued by the host for that repository, or bounded text the
  host validates and resolves before the question.
- **Run a destructive or outward operation the user did not confirm.** A
  destructive operation, a force push or a rewrite of published history
  always gets a host-drawn question that only a fresh device key answers.
  Any other outward operation either runs on the device key sequence that
  started the command, or gets that same question.

That is true even when the caller is a keyboard macro, a page script, or a
command fed text from an agent's buffer. A command redefined or rebound by
Scheme and started by a real key can fetch, pull or push forward unasked.
The design accepts this; see "Outward operations and the starting key".

### What it does not guarantee

It does not sandbox Scheme. `make-process` (`src/process-registry.mts:284`),
`%local-call-process` (`native/js/process-runtime.mts`), `shell-command` and
`async-shell-command` (`src/compile.ts:1952`, `:1962`) run any shell line in
the desktop program. `Ed.proc.refusal` (`src/proc.ts:26`) stops them only in
a browser frame, without a process host, or during replay. Scheme that can
reach them can run `git push --force`.

This weakness is older than this design. It is listed below and in the open
questions. The design does not make it worse: no new primitive takes an
argv, a path or a remote URL.

### Proposed primitives

| Primitive | Role |
|---|---|
| `vc-write-target VIEW KIND` | Issued row under point in a Git or JJ view, as an opaque target. KIND is one of `commit`, `ref`, `stash`, `file`, `change`, `bookmark`, `remote`, `operation`. Refused while `worktreeDisplay.require` refuses. |
| `vc-write-targets VIEW KIND` | The Visual selection as a list of targets, at most 256. |
| `vc-write-choose VIEW KIND PROMPT [DEFAULT-TARGET]` | Host minibuffer completing over the host listing (`readRefs`, `readRemotes`, stashes, bookmarks). Returns a target or `#f`. A typed revision is resolved by the host to one commit oid with a read, never passed on as text. |
| `vc-write-prepare VIEW OP OPERANDS OPTIONS` | Build a plan. It reads but never writes and never asks. It refuses an unknown OP, an operand of the wrong kind or another repository, and bad text. At most 16 plans may be outstanding per task. |
| `%vc-write-question PLAN` | The exact host question, or `#f` for a plain operation. |
| `%vc-write-answer PLAN QUESTION` | Takes the consent this plan's class needs and returns a single-use answer object, or `#f`. |
| `vc-write-commit! PLAN DECISION` | Consume the plan once, recheck it and run. DECISION is the answer object, `'apply` when there was no question, or `#f`/`'cancel`. Returns an outcome. It suspends in generator mode (`L.S.Block`), and the direct evaluator refuses it with `cannot-block`. |
| `vc-write-cancel! PLAN` | Cancel a plan that has not run, or ask the host to stop a running one (see Cancellation). |
| `vc-outcome-kind OUTCOME`, `vc-outcome-text OUTCOME` | The outcome's symbol and its bounded host text. |

A plan is bound to the issuing thread, task, frame and view, and to the
pinned repository (`Ed.holdWorktreeRepo`). Killing the view, closing the
frame, or a new snapshot of the view retires it, as `retire` does for
worktree handles.

### Operations

OP is one symbol from this closed set. Bounded text is at most 255 bytes for
a name and 1 KiB for a stash message. It may not contain NUL, a control
character or U+FFFD, and a name may not start with `-`. Git checks names
with `check-ref-format`; JJ wraps them with `quoted` (`src/vc-jj.ts:926`).

| OP | Operands and text | Class |
|---|---|---|
| `git-checkout` | ref or commit | plain |
| `git-branch-create` | new name, commit, `switch?` | plain |
| `git-branch-rename` | ref, new name | plain |
| `git-branch-delete` | ref | plain if merged, destructive if `-D` is needed |
| `git-tag-create` | new name, commit | plain |
| `git-tag-delete` | tag ref | destructive |
| `git-stash-push` | message, `staged?` | plain |
| `git-stash-apply` | stash, `pop?` | plain; destructive with `pop?` (row 8) |
| `git-stash-drop` | stash | destructive |
| `git-reset` | commit, mode `soft` \| `mixed` \| `hard` | soft plain; mixed and hard destructive |
| `git-discard` | file or hunk target | destructive |
| `git-commit` | mode `new` \| `amend` \| `reword` \| `fixup`, fixup commit | plain; destructive when rewriting a published commit |
| `git-merge`, `git-cherry-pick`, `git-revert`, `git-rebase` | commit, commits or upstream | plain |
| `git-sequence-step` | `continue` \| `skip` \| `abort` | continue plain; skip and abort destructive |
| `git-fetch` | remote or `all` | outward |
| `git-pull` | none (current branch's upstream), or a remote to set as upstream | outward |
| `git-push` | remote, `set-upstream?`, `force?` | outward; destructive and outward with `force?` |
| `jj-new`, `jj-edit` | change | plain |
| `jj-redo` | none | plain |
| `jj-describe`, `jj-squash`, `jj-split` | change; split adds file targets | plain |
| `jj-rebase` | source change, destination change | destructive |
| `jj-abandon` | change | destructive |
| `jj-undo` | none (head operation) | destructive |
| `jj-bookmark-create`, `-rename`, `-track`, `-untrack` | change or bookmark, new name | plain |
| `jj-bookmark-set` | bookmark, change | plain if forward, destructive if backwards or sideways |
| `jj-bookmark-delete`, `-forget` | bookmark | destructive |
| `jj-fetch` | `default` \| `all` | outward |
| `jj-push` | `bookmarks` (on a change) \| `change` \| `deleted` | outward; destructive and outward when the dry run moves a bookmark sideways or backward, or deletes one |

How an operation gets its class:
- **Outward:** it contacts a remote and rewrites nothing published: Git
  fetch, pull and forward push, JJ fetch and forward push.
- **Destructive and outward:** a force push, a JJ push that moves a
  bookmark sideways or backward or deletes one, or any other rewrite of
  published history.
- **Destructive:** it does either of these:
  - loses working-tree, index or stash content, a tag, an unmerged branch,
    or remote commits;
  - already asks a question today (JJ abandon, rebase, undo, bookmark
    delete; Git sequencer skip and abort).

  JJ operations can be undone from the operation log. They stay
  destructive only where they already ask, so that no question disappears.
- **Plain:** everything else. Git merge, cherry-pick, revert and rebase
  rewrite HEAD but leave `ORIG_HEAD` and the reflog to restore it. They stay
  plain, as today.

`prepare` computes the class from the plan, not from the caller. A
branch-delete plan probes `branch --merged`. A bookmark-set plan compares
positions. A push plan runs the JJ dry run or reads the lease.

### Outward operations and the starting key

A fresh starting key proves the user pressed a real key, not which command
it ran: Scheme can rebind `j` in a status buffer to a push. That gap is
accepted on purpose, and it rests on one dependency. While `make-process`
and `shell-command` stay open to Scheme, the same Scheme can run `git push`
with no key at all, so a question on every fetch and push would cost a `y`
without closing a real path. The agent send path accepted the same trade.
If row 17 later gates the process calls, revisit this rule. Destructive
operations, force pushes and rewrites of published history never use the
starting key; they always ask a question needing fresh input.

## Authority rules

| Rule | Today | Host enforcement |
|---|---|---|
| No argv from Scheme | Native commands build argv. | The host maps OP to argv in one table; `checkStart` still applies. Operands are handles; text is validated, then resolved or quoted. |
| Only listed repositories, refs, remotes | `readRefs`, `readRemotes`, `target` and `viewPin` in native code. | A target carries its repository's pin and the listing generation that issued it. `prepare` refuses a target from another view or repository. Remotes come only from `readRemotes` or JJ's configured list. |
| Plain operations | Run at once. | Run at once. `prepare` still pins the repository, and for JJ the operation. |
| Outward operations | No question unless forced or risky. | The rule of the agent send path (row 21). If `Ed.takeFreshKey()` returns the key sequence that started the command, the operation runs unasked. That sequence must have come from the device in this frame and window, in this input generation. `prepare` captures the repository, remote and refs at that key, and `beforeWrite` rechecks them. Otherwise the host asks `yesOrNo(q, check, true)` naming the remote, the refs and the commit count. Otherwise covers a macro, queued keys, a Scheme call without a fresh key, and a page script. |
| Destructive operations | A plain yesOrNo, sometimes without recheck. | Always ask `yesOrNo(q, check, true)`, naming what is lost: oids, file list, stash subject, operation. The starting key does not count. The plan records the lost set, and `beforeWrite` recomputes it and compares. |
| Destructive and outward | Force push and risky JJ push ask plainly. | The destructive rule, with the question naming the remote and the lost remote commits. |
| Question text is host-owned | Built natively. | `%vc-write-question` returns it; the answer is refused unless QUESTION is that exact string. Scheme can decline to ask but cannot word the question. |
| Project trust is not consent | Hooks run after `requestProjectTrust`. | Unchanged, and kept separate: a yes to the operation does not grant trust, and a trust question during dispatch cannot answer the operation. |
| Message text is captured by the host | `Vc.message` buffer. | Same buffer. `vc-message-finish` settles a message only on a fresh device key, or a fresh y when it was called otherwise. Scheme cannot pass message text to a commit. |
| Saving buffers is consent too | `offerSave` asks plainly. | The plan lists the modified buffers. The save question is fresh, and saving runs `save-buffer` on exactly those buffers. |

### When the repository changes between question and dispatch

`prepare` records a witness. After the answer, `commit!` checks it in
`beforeWrite`, which runs after trust prompts and immediately before spawn:

- the pinned identity (`Ed.checkWorktreeRepo`), then
  `Ed.worktreeWriteBinding` inside `Vc.start`;
- **Git:**
  - HEAD's ref and oid;
  - each operand ref's oid;
  - the stash oid;
  - the index revision for discard (`Ed.worktreeIndexMatches`);
  - for a hard reset, the `overwritten` list and the dirty tracked paths;
  - for push, `pushDestination` and the lease;
- **JJ:** the operation id (`requireOp`), the change's commit id, the
  bookmark target, and for push the dry-run plan.

Any difference is the outcome `stale`. Nothing runs, and the answer is
spent. Where Git or JJ can compare and swap themselves, the plan also uses
that: `--force-with-lease`, `--at-operation`, and `update-ref -d REF OLD`
for tag deletion. A recheck alone still leaves a window between the read
and the child.

### Outcomes

| Kind | Meaning | Did anything run? |
|---|---|---|
| `done` | Exit 0 and the expected result. Text is the host summary (new HEAD, pushed refs, operation id). | yes |
| `declined` | The user answered n at the operation's question, or it was answered by a key that was not fresh (a macro's or queued `y`; the text says so). `C-g` there gives `cancelled` (row 5 as built). | no |
| `refused` | `prepare` or the answer was invalid (wrong handle, bad name, no fresh input at the save question, immutable change). | no |
| `stale` | The witness changed. | no |
| `untrusted` | The project trust needed for hooks or exec was refused. | no |
| `stopped` | A merge, cherry-pick, revert, rebase or stash apply stopped on conflicts. The sequencer state is named. | yes |
| `unreached` | Transport failed before the remote answered (no route, authentication). It keeps the credential hint of `unreached` (`src/vc-git.ts:3230`). | contacted, nothing sent |
| `rejected` | The remote or Git refused (non-fast-forward, hook, lease). | yes, without effect |
| `failed` | Non-zero exit for another reason. Bounded error text. | maybe |
| `cancelled` | Cancelled before spawn. | no |
| `unknown` | Killed, timed out or truncated after spawn. The write may have happened, so refresh the view. | maybe |

Scheme sees only the kind and at most 4 KiB of host text. The text has
ANSI and control characters removed, and remote `remote:` lines are marked
as remote. Full output stays in `*vc-process*` under its existing limits.
A Scheme caller cannot raise any limit in the table above.

### Cancellation and teardown

- **Before spawn,** `vc-write-cancel!`, `C-g` during the question, killing
  the view or closing the frame cancels the plan. The outcome is
  `cancelled`, and nothing has run.
- **After spawn,** every write is an `Ed.jobs` job owned by the view. Today
  only foreground runs are; `backgroundOp` (`src/vc-git.ts:3243`) and JJ's
  `remoteOp` have no cancel path.
  - Remote operations can be cancelled from `list-jobs` or `C-g`. The host
    kills the process group. The outcome is `unknown` unless the porcelain
    output shows nothing was sent.
  - Local writes (index, refs, sequencer) are not cancelled once spawned.
    Killing `git` mid-write leaves `index.lock` or a half-applied
    sequencer. The job shows as non-cancellable, and teardown waits for it
    under its existing timeout.
- **Busy slots.** The per-root busy slot (`busy`, `src/vc-git.ts:3185`;
  `remoteBusy` in JJ) stays in the host. A second write on the same root is
  `refused` while one runs.
- **Exit and kill.** Editor exit and buffer kill never cancel a local write.
  They kill remote ones, which yields `unknown`.

### Commit messages and other buffers

For `git-commit`, `jj-describe`, `jj-squash` (when both changes have a
description) and `jj-split`, `commit!` opens the host message buffer:
`Vc.message` with the host template and any kept failed message. It returns
`pending` at once, since a command that waited for the message would hold the
keys the message is written with; the host runs the write on a fresh finish
and says its outcome (row 4 as built).

- **Finishing.** `vc-message-finish` must be started by a fresh device key
  (`Ed.takeFreshKey`). Otherwise it asks a fresh y that shows the summary
  line. `beforeFinish` keeps `checkRewrite` and the JJ window check, and
  its "Rewrite published commit" question becomes fresh.
- **A rebound key can still finish.** Scheme can rebind a key to
  `vc-message-finish`, and a fresh press of that key would then finish the
  message. This is accepted because a commit or describe is local and can
  be undone, and because the message is in a buffer the user is looking at.
  Rewriting a published commit still asks a fresh question.
- **What Scheme can do.** It can insert text into the buffer, as any
  buffer allows. It cannot settle the buffer without the user's key, and it
  cannot open a message buffer that is not tied to a plan.

Stash messages and new names are short bounded text arguments, not buffers.
They are shown in the question when the class asks one.

## What stays in the host

- **The runner.** `Vc.start`/`Vc.run`, `checkStart`, `GIT_REFUSED`,
  `UNDOES`, hooks and `NO_HOOKS`, `viewSettings`, filters, transport
  environments, `jjAdopts`/`jjLocalPolicy`, and `*vc-process*`.
- **Identity, trust and plans.** Repository identity and pinning, project
  trust and exec trust, the OP-to-argv table, witness reads and their
  rechecks.
- **Questions and consent.** Question text, fresh consent and the answer
  objects.
- **Reads that decide the class or the question.** `overwritten`
  (`src/vc-git.ts:3020`), `published`, `checkRewrite`, `checkStash`,
  `checkPreimages`, `pushPlan` (`src/vc-jj.ts:1086`), `pushDestination`
  (`src/vc-git.ts:3326`), `mutable`, `readInfo`, and JJ's `filesOf`.
- **The message buffer.** `Vc.message`, its kept map, `cleanMessage`.
- **Running state.** Busy slots, jobs and cancel, and outcome parsing
  (push porcelain, sequencer state).

**Moves to Scheme:**
- the commands and keys, and operand choice from rows and Visual selections;
- the JJ rebase source mark's command (the mark itself stays the host's, see
  row 5 as built), which goes `stale` when the operation moves;
- the order of prompts, the messages shown for each outcome, and the
  refresh of status and log after `done` or `stopped`;
- the `vc-conflict-*` commands (`src/vc.ts:1117-1282`), which are buffer
  edits and need no write interface.

**Should not move at all:**
- the rebase editor protocol (`rebaseEditor`, `src/vc-git.ts:3591`; the
  frame as Git's editor, `src/vc.ts:852-897`);
- transport and credential handling;
- the trust question.

## Weaknesses found

These weaknesses predate this design. Row 1 closes the native confirmation,
outward-consent, reset, ref-delete, message-finish, save and trust gaps (1–7
and 10); later rows retain those checks as commands move.

1. **Confirmations do not require fresh input.** Every Git and JJ question
   calls `Ed.yesOrNo(q)` without `freshInputOnly`, so a keyboard macro or
   queued keys can answer it. The affected questions are discard, hard
   reset, `branch -D`, tag delete, stash drop, sequencer skip and abort, the
   marker question at continue, force push, published rewrite, JJ abandon,
   rebase, undo, bookmark backwards, delete and forget, and risky JJ push.
2. **Outward operations ask nothing.** Git fetch, pull and plain push, and
   JJ fetch and forward push, run unasked even from a macro or a timer.
3. **Hard reset is not rechecked.** It computes `overwritten` and asks, but
   it has no `beforeWrite`: HEAD, the target and the overwritten list are
   not rechecked before `reset --hard`. Mixed reset drops staging without a
   question.
4. **`branch -D` and `tag -d` are not rechecked.** They do not compare the
   ref's oid between the question and the dispatch.
5. **`vc-message-finish` takes any caller.** It is an ordinary command, so
   Scheme or a macro can call it to complete a pending commit or describe.
6. **`Vc.offerSave` asks plainly.** It uses a non-fresh yesOrNo and then
   saves.
7. **Pull writes during preparation.** It writes `--set-upstream-to`
   (`src/vc-git.ts:3301`) before anything is confirmed.
8. **Typed revisions are not shown.** Fixup, checkout, reset, merge and
   rebase accept any revision expression through `resolve`/`commitOf`. Only
   full oids reach the write, but the question names a description, not the
   expression the user typed.
9. **Background Git operations cannot be cancelled.** They are not jobs.
10. **The trust questions are not fresh.** `Ed.proc.requestProjectTrust`
    (`src/proc.ts:317`) and `requireExecTrust` (`src/vc-git.ts:382`) ask
    with a non-fresh yesOrNo. A macro can therefore grant the trust that
    lets hooks and rebase `exec` steps run.
11. **Scheme can already run any Git command.** The process primitives
    above take a shell line from any Scheme caller in the desktop program.

## Delivery

Each row:
- deletes the TypeScript commands it replaces;
- runs its tests under both evaluators, direct and generator, with a mock
  `Ed.host.proc` and real throwaway Git and JJ repositories built by the
  test;
- redefines the moved command as a hostile procedure in at least one case;
- has a line estimate: host TypeScript added/removed, plus Scheme.

"Second reading" means an independent security reading by a second model
before merge.

| Row | Commands | Acceptance cases | Lines | Second reading |
|---|---|---|---|---|
| 1. Fresh confirmations in place (implemented) | All native commands listed in weakness 1; `vc-message-finish`; `offerSave`; both trust questions; native fetch, pull and push; reset and ref-delete rechecks | A macro or queued `y` is refused; a device `n` declines and a fresh `y` works. A Scheme call of `vc-message-finish` asks; a macro's `y` leaves the message pending. A reset or deletion with a changed witness is stale. Pull sets its upstream only after consent. | Native TS only | yes |
| 2. Host write interface (implemented) | none moved; adds the primitives, targets, witnesses, outcomes, jobs | A target from another view, another repository or an older listing is `refused`. A plan is used once; a second `commit!` is `refused`. A plan from another thread or task is `refused`. QUESTION differing by one character is `refused`. More than 16 plans is `refused`. Killing the view while a plan waits gives `cancelled`. The direct evaluator gets `cannot-block`. | +480 TS, +60 Scheme | yes |
| 3. JJ plain changes (implemented) | `jj-new`, `jj-edit`, `jj-redo` | A redefined `jj-new` passing a change handle from a closed view is `refused`. An operation made by another `jj` between plan and commit gives `stale`. Unsaved buffers are listed in a fresh save question. `jj-redo` with nothing to redo gives `failed` with JJ's text. | +30/-60 TS, +70 Scheme | no |
| 4. JJ messages (implemented) | `jj-describe`, `jj-squash`, `jj-split` | The message buffer opens from the plan only. Scheme inserting text and calling `vc-message-finish` without a fresh key leaves it pending. An immutable or divergent change is `refused`. Split with a file target from another change is `refused`. A failed describe keeps the text for the next try. | +40/-120 TS, +110 Scheme | yes |
| 5. JJ destructive (implemented) | `jj-abandon`, `jj-rebase`, `jj-undo` | A macro `y` is `declined`. The starting key alone does not consent. The question names the change or the operation. Undo after another operation was added gives `stale`. A rebase source mark kept across an operation change gives `stale`. A rebase onto a descendant of the source is `refused` by `prepare`. | +40/-110 TS, +90 Scheme | yes |
| 6. JJ bookmarks (implemented) | `jj-bookmark-create`, `-set`, `-rename`, `-delete`, `-forget`, `-track`, `-untrack` | Names with a control character, U+FFFD or a leading `-` are `refused`. A forward set runs at once. A backwards set asks fresh and rechecks the bookmark target. Delete and forget always ask. A bookmark name typed through a macro still asks before deleting. Track of a remote bookmark the host did not list is `refused`. | +50/-120 TS, +120 Scheme | no |
| 7. JJ remotes (implemented) | `jj-git-fetch`, `jj-git-fetch-all`, `jj-git-push`, `jj-git-push-change`, `jj-git-push-deleted` | A fetch or forward push started by a device key runs with no question. The same command run from a keyboard macro, from queued keys, from a Scheme call or by a page script asks a fresh y naming the remote and bookmarks, and a macro's `y` there is `declined`. A key started in another window, or before a selection change, does not count. A bookmark moved between that key and dispatch gives `stale`. A sideways move or deletion always asks fresh, even on a device key, and names what the remote loses. A remote added between plan and commit gives `stale`. Cancel during fetch gives `unknown` and frees the busy slot. Remote output with ANSI and control characters arrives stripped and at most 4 KiB. | +70/-130 TS, +100 Scheme | yes |
| 8. Git branches, tags, checkout, stash | `git-checkout`, `git-branch-create`, `-new`, `-rename`, `-delete`, `git-tag-create`, `-delete`, `git-stash`, `-index`, `-apply`, `-pop`, `-drop` | A branch name rejected by `check-ref-format` or starting with `-` is `refused`. `-D` asks fresh with the unmerged count. The branch moved after the question gives `stale`. Tag delete uses `update-ref -d` with the old oid, so a moved tag is not deleted. A stash reordered after the plan gives `stale`. Pop with a conflict gives `stopped` and keeps the stash. | +90/-230 TS, +170 Scheme | no |
| 9. Git reset and discard | `git-reset-soft`, `-mixed`, `-hard`, `git-status-discard` | Mixed and hard ask fresh. Hard lists overwritten untracked files. A file modified or created after the question gives `stale` and nothing changes. HEAD moved by another process gives `stale`. Discard of an unmerged path or gitlink is `refused`. A hostile `git-status-discard` passing a file target from another status view is `refused`. | +60/-110 TS, +80 Scheme | yes |
| 10. Git commit | `git-commit`, `-amend`, `-reword`, `-fixup` | The message is only what the host buffer held at a fresh `C-c C-c`. Amend after HEAD moved gives `stale`. Rewriting a published commit asks fresh. Fixup with a typed revision shows the resolved short oid in the question. An untrusted project with hooks gives `untrusted`, and a commit-msg hook rejection gives `rejected` with bounded text. A timeout gives `unknown`. | +60/-150 TS, +110 Scheme | yes |
| 11. Git sequencer | `git-merge`, `-merge-abort`, `git-cherry-pick`, `-skip`, `-abort`, `git-revert`, `-skip`, `-abort`, `git-rebase`, `-rebase-upstream`, `-rebase-continue`, `-skip`, `-abort` | A conflict gives `stopped` naming the sequencer. Skip and abort ask fresh and recheck the sequencer state. Continue with markers left asks fresh. A Visual selection of commits passes only issued commit targets. A range `A..B` typed by the user resolves both ends before the plan. Rebase-todo commands are untouched. | +80/-220 TS, +150 Scheme | no |
| 12. Git remotes | `git-fetch`, `-fetch-all`, `git-pull`, `git-push`, `-push-force` | Fetch, pull and plain push started by a device key run with no question. Started from a macro, queued keys, Scheme or a page script, they ask a fresh y naming the remote and refs. The upstream ref or local branch moved between that key and dispatch gives `stale`. Pull sets the upstream only at dispatch, after consent. When pull asks, the question says merge or rebase from the user's configuration. Force push asks fresh even on a device key, names the lost remote commits and sends `--force-with-lease`. A remote named `-x` or with `uploadpack` set is `refused`. Cancel during push gives `unknown`. | +90/-200 TS, +130 Scheme | yes |
| 13. Conflict markers (implemented) | `vc-conflict-*` | Run under both evaluators on a buffer with nested and unterminated markers. No Git child runs. | -160 TS, +140 Scheme | no |

Row 2 as built (`src/vc-write.ts`, `scm/vc-write.scm`, `test/vc-write.test.mts`) took these readings where
the design left a choice:

- Operation kinds are registered from host code only; an OP no row registered yet is `refused`. The tests
  register test-only kinds the same way (they write refs with `git update-ref` in throwaway repositories);
  Scheme cannot reach the table.
- Targets come from the views that list them today: the commit or stash on point's row and the commits of
  the Visual selection in Git views, and the change on point's line in a JJ log or change view. The other
  kinds (`ref`, `file`, `bookmark`, `remote`, `operation`) issue nothing until a row needs them.
  `vc-write-choose` chooses a commit in a Git view: the refs are offered, and what is typed is resolved
  by `rev-parse --verify` after `--end-of-options` to the full hash, which is all the target carries.
  Choosing other kinds, and choosing in a JJ view, is refused until the rows that list them (6, 8, 12).
- A target is valid while its view shows the listing it was issued from: a refresh, a new snapshot or a
  redraw refuses it, even when the row is still there.
- OPERANDS are targets only; OPTIONS is a list of at most 8 symbols, booleans or strings (at most 1 KiB,
  no control character or U+FFFD). Each kind's prepare checks its own names further.
- `vc-write-prepare` and `%vc-write-answer` wait as well as `vc-write-commit!`, so all three give
  `cannot-block` under the direct evaluator; `vc-write-prepare` returns an outcome (`refused`, `stale`)
  instead of signalling, and `vc-outcome-kind` of a plan is `#f`.
- `%vc-write-question` is `#f` for a plain plan and for an outward one prepared on the starting key. Only
  an outward kind takes that key, at prepare, so it is spent once per command.
- A plan's checks split into `refused` (another task, frame, window, input generation or listing) and
  `stale` (the repository's identity, or the kind's witness, changed). The witness is checked in
  `beforeWrite` before every child the run starts.
- A plan retired while a call is using it (the view killed or the frame closed while the question waits,
  the task cancelled) ends `cancelled`; one retired while unused is gone, so a later use is `refused`.
- `vc-write-commit!` runs the plan as a quiet job owned by the view and waits for it. It takes the same
  per-root slot (`Vc.busy`) as Git's background commands and JJ's remote commands, so one of them at a
  time runs in a repository. A local write is fenced from cancellation once its child exists; a remote
  one is killed on cancel, no further child starts, and it ends `unknown`. A refusal inside `Vc.start`
  before a process exists keeps its own outcome.
- The host refuses a plan whose question is not one line of at most 512 characters free of control,
  format (bidi, zero-width) and separator characters. A plan that ended at its question (declined,
  refused, stale, cancelled) is not asked again, and `vc-write-commit!` reports how it ended.
- Of the outcome kinds, row 2 produces `done`, `declined`, `refused`, `stale`, `cancelled`, `failed` and
  `unknown`. `untrusted`, `stopped`, `unreached` and `rejected` are defined for the rows whose operations
  can end that way.

Row 3 as built (`src/vc-jj.ts`, `scm/worktree-jj.scm`, tests in `test/vc-jj-ops.test.mts` and
`test/vc-jj-rewrite.test.mts`):

- The kinds `jj-new` and `jj-edit` take one `change` target, `jj-redo` none; all three are plain. The argv is
  today's (`new -r REV`, `edit -r REV`, `redo`) with `--at-operation` set to the operation the view's listing
  was read at, then `workspace update-stale`, as `writeAt` runs it. To give that operation to `prepare`, a
  view now names it (`VcWriteView.op`) and `prepare` gets the view; a kind does not read the current operation
  at prepare, so an operation made after the listing is caught too.
- The witness is that operation, read with a snapshot of the working copy right before the child, as before:
  a file written or a jj operation made since gives `stale` with jj's "refresh with g r" text. The commit id
  needs no witness of its own: the target is `commit_id(...)`, resolved at the pinned operation. After the
  write succeeds, its own operation is the approved state, so the checkout update is not stale.
- The save question stays the host's: a kind names its phrase (`VcWritePrepared.save`), `prepare` lists the
  repository's changed buffers, and `vc-write-commit!` asks it fresh before the run and saves only those.
  Saving them is a snapshot to jj, a new operation; see the save-question follow-up below for how that is taken
  into the plan. A macro's or queued `y` is `refused`; `n` goes on unsaved.
- Outcomes: `done` with jj's first line (empty when jj said nothing; Scheme then says `jj new: done`);
  `failed` with today's text, `jj redo failed (exit 1): Nothing to redo (see *vc-process*)`, which Scheme
  signals as a `process-error`, or "completed, but the checkout was not updated" when only the update failed.
  A timeout, kill or cut output is now `unknown` (it was a failure), as the outcome table says.
- Scheme refreshes the log and change views of the workspace (`%jj-refresh-views`) only after `done`.
- These writes now take the per-root slot, so `jj new` while a JJ fetch or push runs in the repository is
  `refused`.
- The commands are cooperative and do not defer: a caller that cannot wait gets `cannot-block`, and nothing
  runs after an image replay ends.
- Retiring a plan (killing its view, C-g) once a local write has spawned does not cancel it: `retire` leaves
  the decision to the running use's abort, so `jj new` and its checkout update both run and the outcome is
  what they did. The views are read again through any still-open view of the workspace recorded when the plan
  was made, so a killed view still refreshes the others. When C-g interrupts the command waiting in
  `vc-write-commit!`, no Scheme is left to take the outcome: the host says it, and after `done` calls the
  kind's `refresh` (`VcWritePrepared.refresh`), as the command would have.
- `vc-write-commit!` checks the per-root slot before the save question and again after it; the question goes
  when the plan is retired (`cancelled`). It names the files to save, bounded, and leaves out buffers under
  `.git` and `.jj`.
- A checkout update that fails, times out, is killed or is cut after a successful write says "jj new completed,
  but the checkout was not updated" (`failed`) or "... the checkout update did not finish" (`unknown`).
- Follow-up, done after row 5: after the host saved the listed buffers, `vc-write-commit!` tells the kind the
  files it saved (`VcWritePrepared.saved`, called only when `Vc.offerSave`, which now returns whether it saved,
  saved them). A JJ kind reads jj's head with a snapshot and takes it into the plan only when it is exactly one
  new operation: a working-copy snapshot whose single parent is the pinned operation, made by that read (its
  command line carries a random mark, and jj records the command line in the operation's attributes, compared
  whole with the argv the host spawned, escaped as jj escapes it, so a snapshot another jj made first is not
  taken, even with the mark in its own command line), that changed nothing but the working-copy commit (`jj op
  show` lists that commit and that working copy alone: no bookmark, tag, git ref or other commit, so a bookmark on
  it or a descendant rebased with it is not taken either), changing (by `jj diff` between the two working-copy
  commits) no path but the saved files. The plan is then made again at that
  operation with the same targets, every change target still visible there (a target the save rewrote, such as
  the working-copy commit `S` splits, is not, so that stays `stale`), and must ask the same question; the write
  is pinned to it. Anything else leaves the plan pinned where it was, and the witness gives `stale`. What it
  cannot tell: a process that rewrote one of the saved files between the save and the host's snapshot (the
  snapshot holds the file's bytes then, not the buffer's).

Row 4 as built (`src/vc-write.ts`, `src/vc-jj.ts`, `scm/worktree-jj.scm`, tests in `test/vc-jj-ops.test.mts`
and `test/vc-jj-rewrite.test.mts`):

- The kinds `jj-describe` and `jj-squash` take one `change` target, `jj-split` a `change` target and then 1 to
  256 `file` targets (`VcWriteOp.rest`). All three are plain, take no options (a plan with any is `refused`, so
  Scheme cannot pass message text) and keep today's argv: `describe -r REV --stdin` with the message on
  standard input, `squash -r REV` or `squash -r REV --message=TEXT`, `split -r REV --message=TEXT -- FILESETS`,
  each pinned with `--at-operation` and followed by `workspace update-stale`, as for row 3. Squash and split
  offer to save first; describe does not, as before.
- A JJ change view issues `file` targets: the file of the line at point (`vc-write-target`), or the files of the
  Visual selection (`vc-write-targets`, which leaves Visual state, as `S` did). The log issues none. A file
  target is valid only while the change view shows the listing it came from, so a file of another change (the
  view since moved on, or another view) is `refused` as any stale target. `prepare` also checks every file
  against what the change changed at the pinned operation, and adds a rename's source.
- `prepare` reads the change at the pinned operation and refuses an immutable change, an immutable parent and
  a merge (squash), and now a divergent one (all three). The design asked for the refusal; natively the commit
  id picked one side. `readInfo` reads jj's `divergent` flag for it.
- The message (`VcWritePrepared.message`): the kind gives the buffer name, its text (its template or the text
  kept from a try jj did not take) and the comment prefix. `vc-write-commit!` asks the save question, checks
  the witness (the pinned operation, with a snapshot) and only then opens `Vc.message` in the selected window,
  so a stale plan never asks for a message. Natively describe and squash checked the operation only at
  `C-c C-c`.
- The design said the future settles when the message settles. It cannot: a command waiting in
  `vc-write-commit!` holds the keys the message is written with. So `vc-write-commit!` returns the new outcome
  kind `pending` as soon as the buffer is open, and Scheme says nothing for it. On a fresh finish (the
  existing `vc-message-finish` rule: a fresh key in that buffer, or a fresh y) in the window it opened in, the
  host checks the view's listing, the repository, replay and the per-root slot, holds the repository again and
  runs the write. It says the outcome itself, as for a quit command: after `done`, `failed` or `unknown` it reads
  the views again; `done` is jj's first line or `jj describe: done`, `failed` and `unknown` are
  `process-error`s, the rest user errors. The window, input generation and point are not checked at finish
  (the message buffer has the window by then); the listing check covers a refresh, a kill or another change.
- The text kept from a try is held by the kind (by workspace root, kind and change id, the last 16 only),
  told through `VcWriteMessage.keep`: dropped once a buffer opens with it, kept again when a finish is refused
  (the buffer stays open; aborting it then leaves the text for the next try, so a buffer whose window went is
  not lost) or a finished message's run ends other than `done`. A run that ends `done` drops it.
- `VcWriteMessage.check` refuses at finish a message the run could not give: squash and split pass it as one
  argument, so a NUL or more than 128 KiB is refused there, the buffer kept open, rather than failing at spawn.
- `vc-message-finish` refuses a buffer that is narrowed or has a closed fold (for every message, Git's
  included): the message given is the whole buffer, so none of it may be hidden from the person finishing it.
- A quit while `vc-write-commit!` checks the witness before the buffer opens cancels the plan, as during the
  save question: no buffer opens after the command was interrupted.
- Only a plan opens a message buffer: no primitive opens one, a plan alone opens nothing, and a buffer Scheme
  makes in `vc-message-mode` under the same name has no waiting write, so `C-c C-c` there does nothing and a
  plan whose name is taken is `refused`.
- These writes take the per-root slot, so they are refused while a jj fetch or push runs, at commit and again
  at finish.
- After `failed` and `unknown` the views are read again too (by Scheme for squash without a message, by the
  host otherwise), since a failed checkout update follows a write that happened; row 3's commands do the same.

Row 5 as built (`src/vc-write.ts`, `src/vc-jj.ts`, `scm/worktree-jj.scm`, tests in `test/vc-jj-ops.test.mts`,
`test/vc-jj-rewrite.test.mts` and `test/vc-write.test.mts`):

- The kinds `jj-abandon` (one `change` target), `jj-rebase` (one `change` target, the destination) and `jj-undo`
  (none) are `destructive` and take no options. Their argv is today's: `abandon -r REV`,
  `rebase --source SRC --onto DEST`, `undo`, each pinned with `--at-operation` and followed by
  `workspace update-stale`, as for row 3. Abandon and rebase offer to save first; undo does not, as before.
  `writeKind` takes `{ rest, asks, more }`; a plan gives its question (a plan with one is `destructive`), for
  undo the operation it pins to and its stale text.
- A destructive `prepare` checks the view's operation is still jj's head (no snapshot) before it reads anything
  else, so a question is never asked about a listing jj has moved on from (natively `x` and `r` checked after
  the `y`). The witness, the pinned operation with a snapshot, is checked again before the child.
- The questions are the host's, built from what `prepare` read: `Abandon ID SUBJECT?`, `Rebase ID SUBJECT and
  its descendants onto ID SUBJECT?`, and undo's four, as natively: `Undo jj's last operation, DESC?`, `Undo
  jj's operation before that too, DESC?` after an undo, `Undo jj's redo of DESC?` after a redo, and the snapshot
  one. A subject or operation description is its first line, with control, format (bidi, zero-width) and
  separator characters escaped as `\u{…}`, cut at 120 characters with `…` (`asked`); natively only C0 controls
  were escaped, and the question check would refuse the rest.
- Undo reads jj's head without a snapshot (natively it took one, which records an operation without asking:
  a plan reads, never writes), and the write is pinned to that head. Files written since are recorded by the
  witness's snapshot after the `y`, so the plan is `stale` with "The jj operation changed, or files were
  written, since the question; refresh with g r, then u again", as is an operation made while it asks; `u`
  again then names that snapshot. Nothing in this design asks the question to name a pending snapshot.
- The rebase source mark is not a target in a buffer-local variable, as this design first said: a target is
  valid only while its view shows the same listing, the mark is drawn into the log (a redraw), lives across
  `g r` and is set in a change view and used in the log. It stays the host's, by workspace root, with the
  operation it was taken at. The blocking primitive `%jj-rebase-mark` (no arguments, the view at point) marks
  the change and returns how it is named, unmarks it and returns `#f`, or, on another change, unmarks it and
  returns `#t`; the source is then taken (once) by the next `jj-rebase` plan made in that view's current
  listing (`writeKind`'s `more`, which adds it as a second change operand). `prepare` gives `refused` with no
  source taken, its listing gone, or the plan made in another buffer than the one the mark was taken in (the
  view is told by `VcWriteView`, mapped to its buffer by the JJ view factory), `stale` ("mark the source
  again") when the source was marked at another operation than the destination's listing, and `refused` when
  the destination is the source, is divergent, or descends from it (`DEST & SRC::` read at the pinned
  operation); natively jj refused that after the `y`.
- Divergent changes are refused for abandon and for both ends of a rebase, as row 4 does for its kinds:
  natively `x` acted on one side by its commit id, and the question could not say which.
- `%vc-write-answer`: `n` is `declined` with no text (the command says "Nothing abandoned", "Nothing rebased"
  or "Nothing undone"); a key that was not fresh is `declined` with the reason ("Confirmation requires fresh
  input in this frame"), which the command adds after its "Nothing …"; `C-g` is `cancelled` ("Quit"). Row 2
  gave `refused` for a non-fresh key; this row's acceptance names it `declined`. The save question keeps
  `refused`.
- `%vc-write-answer` checks the per-root slot before it asks, so a question is never asked while a jj fetch or
  push runs in the workspace; `vc-write-commit!` still checks it again.
- `C-g` while `prepare` reads quits the command itself (no outcome reaches Scheme) and retires the plan, as for
  row 4; at the question it ends `cancelled`. Once the child has started, stopping the command (`C-g`, killing
  the view) leaves the write and the checkout update to run, and the host says the outcome once.

Row 6 as built (`src/vc-jj.ts`, `scm/worktree-jj.scm`, tests in `test/vc-jj-remote.test.mts` and
`test/vc-jj-ops.test.mts`):

- The kinds `jj-bookmark-create` and `jj-bookmark-set` take one `change` target and one name; `-rename` no
  target and two names (old, new); `-delete` and `-forget` no target and one name; `-track` and `-untrack` no
  target and two (the bookmark and its remote). The table above gave rename, delete, forget and track a `bookmark`
  target; the simplest reading that keeps authority in the host passes the typed name as an option instead and
  has the host check it against what jj lists at the view's operation, so no `bookmark` targets are issued yet.
  `writeKind` takes `takes`, the number of names; any other count, or an option that is not text, is `refused`.
- A name is refused (`refused`, "NAME: Edwin does not give this name to jj; use a terminal") when it is empty,
  has a space at either end, starts with `-`, or is over 255 bytes; control and format characters and U+FFFD are
  already refused by `vc-write-prepare`'s option check. This also refuses deleting or forgetting a bookmark so
  named that jj made elsewhere: the design's rule is for every name. Natively `-lead` was created, quoted.
- The argv is today's, pinned with `--at-operation` and followed by `workspace update-stale`, as row 3:
  `bookmark create -r REV -- "NAME"`, `bookmark set -r REV [--allow-backwards] -- "NAME"`, `bookmark rename --
  "OLD" "NEW"`, `bookmark delete|forget -- exact:"NAME"`, `bookmark track|untrack -- "NAME"@"REMOTE"`. jj 0.45.1
  takes a quoted name with no prefix as a glob where it takes a pattern (`delete -- '"ab*"'` deleted `ab*`, `abc`
  and `abd`), hence `exact:`; create, set and rename take a quoted name literally, and `NAME@REMOTE` is resolved
  exactly (`"ab*"@"origin"` matched nothing beside `abc@origin`). The tests make `a|b`, `glob:*`, `x@origin`,
  `sp ace`, `q"x`, `ab*` and `abc`, and delete `ab*` alone.
- Classes: create, rename, track and untrack are plain. Set is plain when the bookmark is new here, or its target
  is an ancestor of the change (`commit_id(OLD) & ::REV`, read at the pinned operation), else destructive with
  `Move bookmark NAME backwards or sideways to ID SUBJECT?` (a conflicted bookmark counts as sideways). Natively
  `b s` ran jj first and asked only after jj refused; now nothing runs before the `y`. Delete and forget always ask:
  `Delete bookmark NAME, on ID SUBJECT (p d then deletes it on its remotes)?` and `Forget bookmark NAME, on ID
  SUBJECT (any remote copies stay, untracked)?`, `conflicted` or `deleted here` in place of `on ID SUBJECT`; a
  bookmark deleted here is asked about with `(p d then no longer deletes it on its remotes)` instead, since jj
  0.45.1 drops the pending deletion with it (and forgetting a tracked bookmark leaves `NAME@REMOTE` known,
  untracked). The name is shown whole, so two names never ask the same question: a checked name has no control or
  format character, and 255 bytes fit the 512-character limit beside the id (up to 64) and the subject, escaped
  and cut by `asked` at 120. A kind's class now follows from whether its plan has
  a question (`writeKind`'s `asks` only adds the no-snapshot head check before the plan reads, for set, delete,
  forget and the row 5 kinds).
- Checks at prepare, against `jj bookmark list --all-remotes` at the pinned operation: rename's old name and
  delete's name must be present local bookmarks, forget's a local one (present or deleted here), track's pair an
  untracked remote bookmark and untrack's a tracked one; otherwise `refused` ("The local bookmark NAME is not in
  this listing; nothing done"). `b t` on a remote bookmark whose local namesake points elsewhere makes the local
  bookmark conflicted, with no question, as the native command did. The listing reads a bookmark's target with
  `stringify(if(normal_target, ...))`: jj 0.45.1's `json()` of that `if` fails on a bookmark deleted here. The witness is the pinned operation with a snapshot, so a bookmark moved by another
  jj between plan and write gives `stale`, at the question or after it.
- The prompts and completion stay the host's: the new blocking primitive `%jj-bookmark-read WHICH` reads, in the
  current jj view, what `b WHICH` needs with today's prompts and candidates (the change at point's bookmarks
  first) and returns the names as a list, which the command passes to `vc-write-run` as the options. It refuses
  while the per-root slot is held, so nothing is asked then. The plan checks every name again, so a redefined
  command passing its own text gains nothing a typed name would not.
- Nothing is offered for saving: bookmarks change no files.
- The commands join `jj--commands` (cooperative, `evil-repeat` `abort`); `n` says `Nothing moved`, `Nothing
  deleted` or `Nothing forgotten`. They now take the per-root slot, so they are refused while a jj fetch or push
  runs, before any prompt.

Row 7 as built (`src/vc-jj.ts`, `src/vc-write.ts`, `scm/worktree-jj.scm`, tests in
`test/vc-jj-remote.test.mts`):

- Five kinds, not two with a mode option: `jj-fetch` and `jj-fetch-all` (no target), `jj-push` and
  `jj-push-change` (one `change` target), `jj-push-deleted` (no target). None takes an option, so a redefined
  command cannot name a remote or a bookmark at all; any option is `refused`. `writeKind` takes `remote`: the kind
  is `outward` (it takes the starting key) and its plan is `remote`.
- The commands work in a jj log or change view only (the keys were bound only there); natively `f f`, `f a` and
  `p d` also ran from a file buffer of the workspace. Simplest reading: a file buffer issues no rows and no
  operation, so nothing there is a view the write interface admits.
- The plan, at the view's operation: fetch reads `jj git remote list` (each line a name, quoted by jj when it is
  not a plain symbol, then the URL; any other line is unreadable). `f f` then chooses its remotes as jj 0.45 does:
  `git.fetch` (read by `jj config list git.fetch`, with the configuration the fetch itself runs with, the user's,
  not the isolated one of other reads), else the only remote, else `origin`; each is passed as
  `--remote=exact:"NAME"`, so question and argv agree. `git.fetch` entries are patterns to jj: one that is not a
  plain name of a listed remote (a glob, a pattern kind, a name jj quotes), an empty list, or no `origin` among
  several remotes, is `refused` rather than guessed at. `f a` passes every listed remote the same way, not
  `--all-remotes`, so a remote added after the last check is not fetched from and the argv is the question; a
  remote whose name jj quotes makes `f a` `refused`. (`exact:"origin"` matches `origin` on jj 0.45.1: the tests
  fetch through it.) Push chooses its remote the same way, from `git.push` (a name), and passes
  it as `--remote=NAME` to both dry runs and the push itself (push's `--remote` is a literal name, not a pattern:
  `--remote='exact:"x"'` names a remote called `exact:"x"`; jj 0.45.1 also falls back to the only remote,
  checked), so a `git.push` changed after the plan cannot send it
  elsewhere; the dry run's remote must be that one. Its args (`p p`: `--bookmark=exact:"NAME"` for each present,
  unconflicted local bookmark on the change, read with `readBookmarks`; `p c`: see below; `p d`: `--deleted`)
  and `jj git push ARGS --dry-run` read at that operation; nothing to push is `refused` ("Nothing pushed: nothing
  changed"), more than one destination remote unreadable. `p c` names its bookmark once, at the plan: a first dry
  run of `--change commit_id(X)` says `Creating bookmark NAME for revision …` (jj's `templates.git_push_bookmark`,
  read with the user's configuration), and from then on the plan, the check and the push pass
  `--named=NAME=commit_id(X)`, which creates that bookmark and fails if one of that name appeared meanwhile; a
  template changed after the plan cannot rename it. When the bookmark already exists and matches its remote,
  nothing is pushed ("Nothing pushed: nothing changed"); when it exists and has moved, the dry run's one line
  names it and it is passed as `--bookmark=exact:"NAME"`, after checking it is on the
  change. jj prints the name bare only when it is a plain symbol (`review+ID` is; `a@b` it quotes), and the
  bare form is what `--named` takes back: a name it quotes is `refused`. The dry run is read strictly: before the plan only `Creating bookmark … for revision …`,
  `Bookmark … already matches …`, `Warning: …` and `Hint: …` lines (or `Nothing changed.` alone at the end), then
  `Changes to push to REMOTE:`, each line `  bookmark: NAME [add to|move forward/backward/sideways from … to …|delete
  from …]`, and `Dry-run requested, not pushing.` last; any other line makes the plan unreadable (`refused`
  before a question). All run pinned with `--at-operation`, then `workspace update-stale`, as row 3.
- Class: fetch is `outward`. A push is `outward` only when every line of the dry run is `bookmark: NAME [add to
  HEX]` or `[move forward from HEX to HEX]` as jj 0.45.1 words them; sideways, backward and delete are
  `destructive-outward` and always asks, naming what the remote loses: the dry run's lines, then, once for the
  whole push, `dropping N commits as of the last fetch: ID SUBJECT, …` (the exact count, the first three, subjects
  escaped and cut at 40 characters), or `dropping no commit as of the last fetch`. Those are the commits reachable
  from an old position of a destructive line and from no tip the remote has after the push: the push's new
  positions (bookmarks it adds or moves, forward or not) and the remote's other bookmarks as last fetched
  (`::(OLD | …) ~ ::(NEW | … | remote_bookmarks(~exact:"N1" & ~exact:"N2" …, remote=exact:"REMOTE")) ~ root()` at
  the plan's operation, every name of the push excluded), so two deleted bookmarks on one commit drop it
  together and one the same push adds keeps it. Commits are named `commit_id(HEX)`, which a bookmark or tag named
  like the id cannot shadow (a bare `HEX` resolves to such a bookmark first, checked) and which jj refuses when
  ambiguous. What the remote holds now may differ from the last fetch: the words say so. When the ids and
  subjects would take the question past 512 characters it says the count alone; a log that cannot be read
  refuses the plan. A push classed forward that the remote has overtaken (the workspace not fetched) is sent as
  `--bookmark=exact:` without force, so jj's own lease refuses it: `rejected`, the remote unchanged.
- The starting key: `Ed.takeFreshKey` gives it only in the frame, window and selection generation it was pressed
  in (a window showing another buffer bumps the generation, and the view must be the selected window's buffer);
  `vc-write-prepare` adds that the view is at the version it had then (a refresh that changed its text, with point
  put back, asks) and point is where it was. Rows 3–6 have no outward kind, so only these kinds see the change.
- Questions: `Fetch from NAMES?`, `Fetch from every remote
  (NAMES)?` and `Push to REMOTE, LINE; LINE?`. Names and lines are shown whole, each control, format and separator
  character escaped as `\u{..}` (`whole`, the escape of `asked` without its cut), so two different names never
  ask the same question; a question over 512 characters is `refused`. `f f` asks `Fetch from NAMES?`, the remotes
  it passes.
- Witness: the plan read again first, the remote list and the setting unchanged (fetch) or the dry run's remote,
  lines and remote list unchanged (push), then the pinned operation with a snapshot (`requireOp`) last, as close
  to the spawn as it can be (the native order: the plan read again in `beforeWrite`, then `writeAt`'s `verify`).
  An operation made while the plan was read again is then still seen. A change gives `stale` with today's texts: "The jj
  operation changed; refresh with g r before acting" (fetch, another jj operation), "The jj fetch remotes changed; nothing fetched. Review them again" (a remote
  added, or its URL changed, seen first by the list read again), and "The jj push plan changed; nothing pushed. Review it again" (push, either). The
  witness raises it as the host's own `stale`, so the text is said without the `stale-view-stream:` prefix.
- Background: for a `remote` plan `vc-write-commit!` starts the job and returns `pending` with `NAME… (see
  *vc-process*)`, which Scheme says; the plan leaves its task (the command's end does not stop it), the repository
  stays held until the run ends, and the host says the outcome with `say`, reading the views again after any end
  of a remote run. C-g once the command has ended stops nothing; killing the view (its job is the view's) or
  cancelling the job kills jj: `unknown`, said once, the slot freed. Natively killing the log did not stop it. Once
  the remote child has ended, dispatch takes the job's commit fence, so the local children after it (`workspace
  update-stale`) run to their end whatever is cancelled or killed meanwhile. A cancel that lands after the remote
  child's process ended but before Edwin saw the end (its kill a no-op) does not stop the checkout update either:
  jj's run marks it `recover`, a child that runs though the plan was cancelled after a remote child ended by
  itself, and that no cancel kills (another remote child would still be refused). The outcome says what the
  remote run did and, apart, what became of the checkout update. A remote plan cancelled while its planning reads run (a quit, its view killed) frees the
  root's remote slot at once; the reads finish (they write nothing) and the plan is then refused.
- Outcomes: jj's own report as today (`Fetched: …`, `Pushed to origin: …`). A failure is told by jj's own lines
  and its exit status alone, never by what the remote prints: one that wanted credentials is `unreached` (with
  today's hint; only whole lines of git's own HTTP diagnostics, `fatal: could not read Username for '…': terminal
  prompts disabled` and `fatal: Authentication failed for '…'`, and of ssh's, `git: Permission denied (…).` and
  `git: Host key verification failed.`, count, so a server's `fatal: remote error: Authentication failed` is
  `failed`), one jj says the remote refused (`Warning: The remote rejected the following updates:`) or its
  lease did (`unexpectedly moved on the remote`) is `rejected`, the rest `failed`. Each carries the remote's
  `remote:` lines (a remote printing "Authentication failed" in them is still `rejected`), which the outcome's bound marks as `[remote]`, strips and cuts at 4 KiB; in its `remote:` lines
  jj 0.45.1 shows C0 and ESC in caret notation but passes format and C1 characters such as U+202E and U+009B, which
  the bound removes; its `git:` lines, ssh's and the server's text, come raw). `*vc-process*`
  gets a remote run's error output with escape sequences, control and format characters removed;
  `say` and `jj--said` give `unreached` and `rejected` as a `process-error`, as natively. The second remote
  command while one runs is refused in prepare, before any read or question, with today's text; while another
  remote plan of the root is live (prepared, asking, waiting to run) `vc-write-prepare` refuses it too ("Another
  remote command is in progress in this repository; nothing done"), the plan's end, however it ends, freeing it.
- The environment: the children go through `Vc.start` with the runner's `jjTransportEnv`, as the native
  commands' `Vc.run` did; a test compares it with a direct `Vc.run` of the same argv.
- jj 0.45.1, checked: `--bookmark='"ab*"'` is a glob (it pushed `ab*` and `abc`); `--bookmark=exact:"ab*"`,
  `exact:"a@b"`, `exact:"q\"x"` and `exact:"glob:*"` match that name only. `git fetch --remote` repeats and takes
  `exact:"NAME"`; a remote name with `*` cannot be added. The dry run of `--deleted` and `--change` contacts no
  remote. jj quotes a bookmark name that is not a plain symbol in its push lines (`"ab*"`), escapes a tab but not
  U+202E (which `whole` escapes).
- What remains, accepted:
  - A change to a remote's URL or `pushurl` in Git's configuration between the last comparison and the spawn is
    not bound to the child: jj reads the configuration as it starts.
  - `git.fetch` and `git.push` set in a conditional scope (`[[--scope]]` with `--when.commands = ["git
    fetch"]`) are invisible to `jj config list` (checked on 0.45.1: it reports no value, while `jj git push`
    uses it). Edwin then chooses as if they were not set. The remote it passes is always the one its question
    names, so this can only make it differ from plain jj's choice, never from its own question. It is not
    detected: the scopes live in any of the user's configuration files.
  - The commits a destructive push drops are counted against the remote's bookmarks as last fetched; the
    question says "as of the last fetch".

Row 8 as built (`src/vc-git.ts`, `src/vc-write.ts`, `scm/worktree-git.scm`, tests in
`test/vc-git-refs.test.mts`; the resets were still native then, see Row 9 as built):

- Nine kinds: `git-checkout` (one `ref` or `commit`), `git-branch-create` (`ref` or `commit`; a name and
  `switch?`), `git-branch-rename` (`ref`; a name), `git-branch-delete` (`ref`), `git-tag-create` (`commit`; a
  name), `git-tag-delete` (`ref`), `git-stash-push` (a message and `staged?`), `git-stash-apply` (`stash`;
  `pop?`) and `git-stash-drop` (`stash`). An operand slot may now list several kinds (`VcWriteOp.operands`), for
  the two that take a ref or a commit. Each kind checks the shape of its options; any other is `refused`.
- The refs a command acts on are read in the minibuffer by the host, as the native prompts did: `%git-ref-read
  VIEW WHICH` asks with the native prompts, defaults (the row at point) and completion, then returns the targets
  and options for `vc-write-prepare`. A ref, or the commit a typed revision names, becomes a target of the
  view through `Ed.vcWriteIssuer`; the branch `b x` deletes carries the commit the picker listed it at
  (`VcWriteIssued.oid`). The issuer is bound to the listing the view showed when the read began, so a
  view read again while the minibuffer is open refuses it ("The view or its listing changed; nothing chosen"),
  and so does a log that is still finishing its read. The read holds the repository (`Ed.holdWorktreeRepo`) as
  `historyOp` did. `vc-write-choose`, which gives commits only, could not offer refs, and stashes have no
  prompt there. `%git-ref-check VIEW` refuses before any prompt and without waiting: a view the interface does
  not admit, a jj view (today's text), the image's replay, and a fetch or push running in the repository.
- New names are checked again by the kind, whoever calls it: a branch name must pass `check-ref-format --branch`
  and expand to itself, a tag name `check-ref-format refs/tags/NAME`; neither may start with `-` or be over 255 bytes. Names go after
  `--end-of-options`. The stash message is passed as `--message=MSG`, so it may start with `-`. The interface's
  option bound (1 KiB, no control characters) covers NUL and newlines.
- `b x` closes the `branch -D` gap. The open question below recommended keeping `branch -D` with an oid recheck
  in `beforeWrite`, which leaves the window between the check and git's own read; this overrides it. The kind runs
  `update-ref --no-deref -d refs/heads/NAME OID`, a compare-and-swap on OID, the commit the picker listed the
  branch at; a branch at another commit when the plan reads it is `stale` ("Branch NAME changed since it was
  listed; nothing deleted"). Then it removes the branch's settings with `config --local --no-includes
  --remove-section -- branch.NAME`, where "no such section" is not a failure; the runner classes that exact form
  as a write. Right before that child the kind reads `refs/heads/NAME` again: a branch of that name created again
  since the delete keeps the settings, and the outcome says they were left. A removal cut (killed, timed out) is
  `unknown` and says whether the settings were removed is not known. A branch moved between the last check and
  git's read makes `update-ref` fail, and the kind then reads the ref again and returns `stale` ("Branch NAME
  changed while asking; nothing deleted").
- Whether the branch is merged is read once: the tip, HEAD, the upstream (`%(upstream)`, the tracking ref git's
  rule merges against) and the commits they are at. The reference is the upstream when it is set and resolves,
  else HEAD. The count `rev-list --count TIP ^BASE` is of exactly those commits, and decides the class: a merged
  branch is deleted at once, as before; an unmerged one asks "Branch NAME is not fully merged (N commits not on
  REF): delete it anyway?". The witness reads the same things again before each child, as its last read (after
  the worktrees below), so an upstream rewound or re-pointed, or HEAD moved, after the count is `stale` ("Branch NAME's upstream or HEAD changed while asking;
  nothing deleted").
- `update-ref` does not do `branch -d`'s checks, so the kind does them itself, at the plan and again in the
  witness. The worktrees are found from git's files in the common directory: the main worktree (skipped when
  `core.bare` is true, as git skips a bare main worktree; read by `git config --file COMMON/config --includes
  --type=bool --get core.bare`, so git's parser decides, and refused when that cannot be read) and each entry under `worktrees/`, one
  whose directory is gone included, as `git branch -D` counts it. What each has checked out is its HEAD file; in
  a reftable repository, where every HEAD file is git's stub `ref: refs/heads/.invalid`, it is `git symbolic-ref
  HEAD` run by Edwin in that worktree (this one, or another by the directory its `gitdir` names). From there each
  symbolic ref is followed by `git symbolic-ref --no-recurse` run in that same worktree, whose own refs
  (`refs/worktree/…`) a hop may name, at most 5 deep as git does, and every ref of the chain is protected. For a
  worktree whose directory is gone, a hop through a ref of the common store is read here, and one through that
  worktree's own refs is refused. A worktree's `rebase-merge/head-name`, `rebase-apply/head-name`, `rebase-merge/update-refs`
  and `BISECT_START` are read too. A branch in use is `refused` ("Not deleted: NAME is checked out in PATH", "…
  is being rebased in a worktree …", "… is being bisected …"). Anything that cannot be read is refused ("Cannot
  tell what PATH has checked out; nothing deleted"): a HEAD that is neither a ref nor a commit, a longer chain, a
  reftable worktree whose directory is gone. The worktrees come from the files, not from git, because Edwin's
  reads run git against an isolated copy of the common directory with no `worktrees/` in it, so `for-each-ref`'s
  `%(worktreepath)` is empty there; for the same reason `core.bare` is read from the config file, not the copy,
  which says `bare = false`.
- `t x` runs `update-ref --no-deref -d refs/tags/NAME OID`. A tag moved before the spawn is `stale` from the
  witness; one moved after it is `stale` from git's refusal.
- Stashes are named by their commit. A stash target carries its `stash@{N}` and its oid; the plan reads the
  stash list and requires both, and the witness checks before each child that `refs/stash@{N}` still resolves
  to that oid. Apply runs `stash apply --index OID` (once more without `--index` on git's "conflicts in index"),
  and git takes the commit there. Drop takes no commit: `stash drop` refuses one ("is not a stash reference"),
  so drop and the drop after a pop name `refs/stash@{N}`, checked against the oid just before. git's own line
  for it, `Dropped refs/stash@{N} (OID)`, is then compared with the stash's oid: another program pushing a stash
  as the drop child spawns shifts the places, and git drops another stash (the pushed one, or the one above).
  Unless the stash list (`log --walk-reflogs refs/stash`) has that commit again already, put back by another
  program, it is stored again at once (`stash store -m SUBJECT OID`, the witness not checking the places for
  that child): as the newest stash, with its commit's subject as message, not at its old place. The outcome is
  `failed`: "stash@{N} not dropped: the stashes moved as the drop started (another program pushed one), and git
  dropped another (OID SUBJECT); it is stored again, as the newest stash (stash@{0}) with its commit's subject as
  message, and the one asked about (OID) is kept: g r shows where", or "…; it is in the stash list again
  already, so it was not stored again, …". If storing it again fails, the outcome says so with the oid and the `git stash store` that recovers
  it; a line git did not print as expected is `unknown`.
- Pop is `destructive` and asks "Pop stash@{N} SUBJECT (applied, then dropped)?", which departs from the table
  above (`plain`): it drops the stash, and the rules make every destructive kind ask. It runs as two children,
  apply then drop. A conflict ends it after the apply as `stopped` with the native text, and the stash is kept. A
  drop that fails, or whose check finds the list changed, says "applied, but not dropped: …; z k drops it"
  (`failed`). A drop that ends unknown says so.
- Questions name branches, tags and stash subjects whole, each control, format and separator character escaped
  as `\u{..}` and each backslash doubled (`whole`), so a subject holding the six characters `\u{202e}` never reads
  as one holding the character. A question over 512 characters is `refused` by the interface, not cut; the stash
  kinds refuse one themselves, saying what to run instead ("stash@{N} is not dropped here: its subject is too long
  to ask about whole; git stash drop stash@{N} drops it", and `git stash pop` for `z p`).
- `z i` with nothing staged: git fails with "No staged changes" (on its output or its error, by version); that is
  said as it is, `done`, as "No local changes to save" is.
- Outcomes: the native texts, except that a checkout or `b c` git refuses (local changes in the way among them)
  and an apply or pop that local changes are in the way of are now `failed`, said as `process-error` (natively a
  `user-error` when local changes were in the way). Keeping that a `user-error` would take an outcome kind the
  host does not say after a C-g (`refused`), so the change is announced instead. A branch delete that is done
  ends in "." as natively. `git--said` reads the views again after done, stopped, failed, unknown and stale; it
  says done and stopped before the refresh, and signals failed, unknown and stale from an `unwind-protect` around
  it, so a C-g during the refresh does not lose the outcome. Once a child runs, the outcome of a command quit with
  C-g is said by the host; `stopped` is now among the outcomes it says (`wrote`), since a conflict is a write.
- Each command needs a Git status or log view. Natively M-x worked from any buffer of the repository.
- Buffers visiting files a checkout changes are left as the native command left them: not written, not
  reverted; only the status and log views are read again.
- What remains, accepted:
  - Stash drop by position: git takes no oid, so a stash pushed by another client between the witness's check of
    `refs/stash@{N}` and git's read shifts it, and git drops the wrong one. That is detected from git's line and
    the dropped stash stored again, as the newest rather than at its old place, its reflog date now; nothing is
    lost unless storing it fails, which is said with its oid. git itself resolves `stash@{N}` before it deletes
    the entry, so a push inside git's own drop can still remove a different entry while git prints the approved
    oid; and two entries of the same commit cannot be told apart, so the check cannot say which of them went.
  - A moved worktree that was not repaired (its `gitdir` names a directory that no longer has it) is a worktree
    whose directory is gone: in a reftable repository its HEAD cannot be read, so every branch delete is refused
    until `git worktree repair` or `git worktree prune`.
  - A refresh of the views that fails after a write is reported after the write's outcome, as its own error.
  - A branch created from a ref (`b c` on a remote branch) passes the ref's name, so that git sets the upstream.
    A ref moved between the witness and git's read gives the new start.
  - Checkout runs `git switch`, which reads HEAD and the index itself. The witness checks HEAD and the ref just
    before the spawn, and git refuses to overwrite local changes. A detached checkout (a tag, a remote branch, a
    commit) switches to the commit of the object the witness checks; an attached one (`git switch BRANCH`)
    re-reads the branch's tip itself, so a branch moved between the witness and git's read is checked out at its
    new commit. git has no conditional switch to close that.
  - Branch delete's in-use check is a read, not a lock: a worktree that checks the branch out between the
    witness and `update-ref` is not seen (as for `git branch -d`, whose check is not under the ref lock either).
    The settings removal is guarded by a read just before its child; a branch created again and given settings
    between that read and git's write loses its new settings.
  - The fetch and push exclusion (`Vc.busy`) is keyed by the worktree's root, not by the repository's common
    directory, so a linked worktree can delete a tag or pop a stash while the main worktree fetches, as before
    row 8. Keying by the common directory was not done here: the key is read and set in the write interface, the
    native remote and sequencer commands and the jj commands, where a colocated jj workspace shares the root key
    with Git views of the same directory and would no longer share a common-directory key, and the suites set it
    by path.

Row 9 as built (`src/vc-git.ts`, `scm/worktree-git.scm`, tests in `test/vc-git-reset.test.mts`, the discard's
hunk, line and preimage cases still in `test/vc-stage.test.mts`; `test/vc-history.test.mts` is gone):

- Two kinds. `git-reset` takes one `commit` and one option, the symbol `soft`, `mixed` or `hard`; any other
  option is `refused`. `git-discard` takes one `file` and no options. `O s`, `O m` and `O h` read their commit
  through `%git-ref-read` (`reset-soft`, `reset-mixed`, `reset-hard`) with the native prompts, defaults and
  completion, as row 8's commands do. `x` takes the `file` target at point, or each in a Visual selection.
- `file` is a new target kind of the Git status view. Its value is the row's part, path, hunk and selected
  lines as JSON; the kind maps it back through the view's current model, so the generic check (this view, this
  listing) is what refuses a target from another status view or an older listing, before any question.
- One read builds the question and is the witness. For a reset it is HEAD (its ref and commit), the sequencer
  state, for `mixed` and `hard` the index file's revision (pinned before status reads it), the tracked files with
  changes and, for `hard`, the untracked files it would overwrite (`overwritten`, unchanged). Each file a hard
  reset discards or overwrites is also identified on disk (`statusPlaces`), so a dirty file written again with the
  same status is `stale` too. The witness re-reads all of it in `beforeWrite`, after the question, and any
  difference is `stale`. For a discard the witness is the native preimage check (`checkPreimages`), built once at
  prepare and run again in `beforeWrite`.
- Compare-and-swap HEAD. `O s` does not run `git reset --soft`: it runs `git update-ref -m "reset: moving to
  OID" --stdin` with `update refs/heads/BRANCH NEW OLD` and `update ORIG_HEAD OLD` (`option no-deref` and
  `update HEAD NEW OLD` when HEAD is detached; OLD is the zero oid on an unborn branch, which must then still not exist), so a branch moved after the witness
  is not moved; update-ref failing with HEAD moved is `stale`. Updating the branch through its own name still
  writes HEAD's reflog. `git reset --mixed` and `--hard` have no compare-and-swap form; after the child the kind
  reads ORIG_HEAD, which git reset sets to the commit it moved from, and one that is not the commit the witness
  read is `unknown` and says so (on an unborn branch there is no ORIG_HEAD to check) ("…but HEAD may have moved as git reset started: ORIG_HEAD is at X, not Y; git
  reflog shows where it was").
- Special states. A merge, cherry-pick or revert in progress refuses every mode, naming the key that aborts it: a
  reset there leaves the sequencer's state pointing at commits HEAD no longer has. The markers are read for
  themselves (`readSeq` past a rebase), not by the status's precedence, so a merge started while a rebase is
  stopped refuses too. `O s` is refused over a conflicted index (any unmerged entry in the status read: a stash
  pop's conflict, a rebase or `git am -3` stopped at one), as `git reset --soft` refuses it. A rebase or am stopped is
  allowed, since resetting while stopped at an edit is how a commit is split; HEAD is then detached and the
  outcome says "HEAD reset to …". An unborn branch is created by `O s` and filled by `O m`. A linked worktree
  resets its own HEAD and work tree.
- Hard resets that cannot be verified are refused, not asked: a lost path inside a repository of its own (which
  `ls-files` does not look into) or with a name that is not UTF-8 has no identity to witness, so a question about
  it could never be honoured; a file marked assume-unchanged (`ls-files -v`, a lower-case tag) has changes status
  does not show, which git reset overwrites. The refusal names the paths and the `git reset --hard OID` to run in
  a terminal. Skip-worktree files are left: git leaves them or fails. The branch HEAD names is read as bytes and
  decoded strictly as UTF-8 for the question, the witness and update-ref's input; one that is not UTF-8 is refused
  (the read before the prompt refuses it already).
- The target is pinned: the witness first checks the commit still exists, so one pruned while the question is open
  is `stale` ("The commit to reset to is gone; nothing reset").
- Questions. Commit subjects go through `whole` (controls, bidi, backslashes escaped); paths through `pathLabel`,
  which escapes the same and the list separators. Every file is named, sorted and deduplicated, each a directory
  holds by its own name (the leaves the witness reads: `overwritten`'s files for `O h`, the status's untracked
  paths for `x`). `O m` says which staged versions the work tree does not have (a file with both a staged and an
  unstaged change: lost) and names the intent-to-add entries it drops; `O h` does not name a submodule's unstaged
  change, whose checkout git leaves. A discard of a hunk or of selected lines names the part, the hunk by its
  header numbers (`@@ -a,b +c,d @@`, without the function context, which is file text) and the lines' count and
  range in the hunk, all from the host's own record of the target, so a target Scheme kept for another hunk of the
  same file is asked about as itself; a question over
  512 characters is refused, saying what to run instead (`git reset --MODE OID` in a terminal for a reset; `x` on
  each file for a part; `git clean -f -d -- DIR/` for one untracked directory; git in a terminal for one file
  whose name alone is too long).
- Odd paths. Discard passes literal pathspecs after `--` to `checkout` and `clean`, and hunks and lines as a
  patch on `git apply`'s stdin, as the native command did; the suite discards `-f`, `new\nline`, `:(glob)*` and
  `*` one by one, whole and by hunk, tracked and untracked, and checks the others are untouched.
- Discards refused before the question: a conflict, a submodule, a whole unstaged intent-to-add file or the
  rename it shows as (the index holds none of its content: checkout would empty the file and not restore the
  rename's source), and a tracked file whose place a directory has taken (checkout would delete the directory with
  the ignored files in it, which the status does not list). Each refusal says what to do by hand.
- Partial results. A discard is one child (`checkout`, `clean` or `apply` over every file of the part). It is not
  split into a child per file: the witness of each file includes its parent directories, so discarding one file
  would make the next one's witness `stale`. A child that fails or is cut after git started reads again what it
  may have written, for one file as for many: for `clean` each untracked leaf on disk ("Deleted d1/f, d2/h, but
  not d2/ro/g: WHY"), for `checkout` and `apply` the status and each file's entry on disk (one written but still
  shown is `unknown`); `failed`, or `unknown` when cut or when it cannot be read; git clean's own warning is the
  reason. A clean that leaves a directory because it holds ignored files says so ("…; u/ is left, holding files
  git ignores"). A mixed or hard reset that fails reads its plan again: "Not reset" only when HEAD, the index and
  every file are as read, else it says git changed the index or the work tree before it failed (git reset
  writes them before it takes the branch's lock). "Between children" does not arise in row 9.
- Busy and cancel are the interface's: refused while a fetch or push runs, before anything is asked; C-g or a
  killed view at the plan or the question is said once with nothing written; once the child has passed
  `beforeWrite` the write is fenced and runs to its end, and the host says its outcome. The outcome is said before
  the views are read again.

Accepted limits, plainly:

  - `O m` and `O h` cannot stop git reset from moving a HEAD another process moved between the witness and git's
    own read: the window is the spawn, and the outcome is `unknown` with where ORIG_HEAD is, not `stale`.
  - `O s`'s compare-and-swap is on the branch HEAD named at the witness. If another process re-points HEAD to a
    different branch in that window, the old branch is moved and HEAD is not; update-ref offers no way to check a
    symbolic ref and update its referent in one transaction (`symref-verify HEAD` with an update of its referent is
    refused as two updates of HEAD).
  - A discard's witness is a read, not a lock: a file written between `beforeWrite` and git's own read is
    discarded as git finds it, and a hunk can then apply at another place with matching context (`git apply`
    looks for its context). The same holds for a reset's final witness: an edit landing between it and git's
    write can still be lost.
  - Switching HEAD to another branch at the same commit after the witness is not seen by `O m` and `O h`
    (ORIG_HEAD is the same commit), and on an unborn branch there is no ORIG_HEAD to check.
  - Losses status cannot see: on a case-insensitive filesystem an untracked `notes` overwritten by the target's
    `Notes` is not named (the names are matched as bytes), and under `core.fileMode=false` a mode-only change is
    not named. Under a sparse checkout the question can name an overwrite of a path the checkout does not
    materialize (an overclaim, not a loss).
  - `O s` by update-ref does not do git reset's other bookkeeping, such as removing a pending `SQUASH_MSG`.
  - A cancelled write runs to its end; the user cannot stop git once it has started.

Row 10 as built (`src/vc-git.ts`, `src/vc-write.ts`, `src/vc.ts`, `scm/worktree-git.scm`, tests in
`test/vc-git-commit.test.mts`, which replaces `test/vc-commit.test.mts`):

- Two kinds, not one. `vc-write-prepare` takes an exact operand count per kind (or 1 to 256 more), so a kind
  whose fixup alone takes a commit cannot be one kind. `git-commit` takes no operand and one option, the symbol
  `new`, `amend` or `reword`; any other option, a string among them, is refused ("git-commit: not the options it
  takes"), so Scheme has no way to hand over message text. `git-commit-fixup` takes one `commit` target and no
  option. `c c`, `c a` and `c w` open the host's message buffer from the plan (`pending`); `c f` runs in the
  background (a new `background` flag on the prepared plan, run as a remote write is: `pending`, the host says the
  outcome), since a commit's hooks may take long.
- The message. Only a fresh `C-c C-c` pressed in the host's buffer, on the text it then holds, gives it, wherever
  the buffer was shown meanwhile (leaving it for another buffer and coming back does not matter). A non-fresh finish
  (a macro's, or a command that changed the text or called `vc-message-finish` itself) is refused, not asked as row 4
  asks for a jj message: a y/n question quotes only the summary, so it could not show the whole message approved. A
  narrowed buffer or closed fold refuses. It goes on `git commit -F -`'s standard input with `--cleanup=verbatim`;
  the template, kept message (by root, mode, HEAD's raw ref and commit, for a new commit too, so a message written
  on one branch is not offered on another; the last 16 kept) and NUL check are the native ones. The message plan is `rowless`: `finished` skips the listing check, so
  staging more (which reads the status again) while the message is written does not refuse the commit, as natively
  it did not. The repository stays held while the buffer is open, so a view read again keeps the pinned
  repository.
- The witness is HEAD as git holds it: the raw ref (`statusRef`, bytes), the commit, and the merge, cherry-pick,
  revert, rebase or am in progress read by git's own files (`readSeq` with `pastRebase`, and the rebase state
  separately), not by display precedence, with every commit `MERGE_HEAD` lists, in order (a merge aborted and begun
  again with the same first head is another merge). It runs when the plan is made, before the message buffer opens, and in
  `beforeWrite`, so any of them changing while the message is written is `stale` for every mode, a new commit too
  ("HEAD changed since c c read it (…); nothing committed"); the message is kept. An amend, reword or fixup is
  refused while a merge, cherry-pick or revert is in progress; `c c` concludes it and its template says so. A
  branch whose name is not UTF-8 is refused for every mode (it is named in the template and the question).
- Published. Amend and reword read whether a remote-tracking ref has the commit, else the upstream; when one does,
  the class is destructive and the question, asked before the message buffer opens, names the commit (`whole`
  subject) and the ref ("Amend published commit 1a2b3c4 fix (it is in origin/main)?"); over 512 characters it is
  refused with what to run. A plan made unpublished checks again in its witness, so a fetch while the message is
  written is `stale` ("… is now known to be published …; nothing amended: c a again asks first"). This replaces
  the native question after `C-c C-c`.
- Fixup. `%git-ref-read` gains `fixup`: refused before the prompt as the plan refuses (`ready`), the commit on the
  line at point taken as it is (the native rows: not an unpulled commit's line, nor HEAD's or the upstream's; in the
  log every commit's line), else read at "Fix up commit (HEAD): ". Only the target that reader issued from the line
  at point carries `picked` on the host's issued record, and only such a plan is plain. Any other commit target is
  asked about, whatever issued it (typed at that prompt or through `vc-write-choose`, which also carries `typed`;
  the row `vc-write-target` gives; another command's reader, such as the reset's): "Commit the staged changes as a
  fixup of 1a2b3c4 fix, the commit main~2 names?", or without the last clause when nothing was typed. The absence
  of a mark is no provenance; Scheme can neither set nor clear one. A commit not in HEAD's history is refused. `c c`,
  `c a`, `c w` and `c f` are bound in the log view as in the status view.
- After git commit. git commit has no compare-and-swap of HEAD; after it, HEAD is read again: done only when it
  names the same raw ref and the new commit's parents are exactly the planned ones: the old commit's (amend,
  reword), else the commit the witness read followed by every `MERGE_HEAD` commit it read, in order (a new commit, a
  fixup, a merge's conclusion). An amend or reword must also have replaced the commit the witness read: the ref's
  reflog (`REF@{1}`, `HEAD@{1}` when detached) holds that commit just before the new one, so a branch moved as git
  started to another commit with the same parents is `unknown`, not done. Otherwise `unknown`, naming where HEAD
  is. A failure reads HEAD again too: moved is `unknown` (the message then kept for HEAD as it was, not offered at
  the new HEAD); else "HEAD unchanged", never "nothing written", since a pre-commit hook may have changed the index
  or the work tree.
- Hooks. `c w` runs none, trusted or not: its child runs with `hooks: false`, which gives git the `NO_HOOKS`
  settings (`core.hooksPath=/dev/null` and every `hook.EVENT.enabled=false`, which hold in a linked worktree as in
  the main one), so `prepare-commit-msg`, which `--no-verify` does not skip, cannot replace the message, and a hook
  asks for no project trust (drivers and signing still do). `c c`, `c a` and `c f` run the hooks of a trusted
  project; an untrusted one runs none of them (asked first, as before). After a commit that ends done, the message
  git stored (`cat-file commit`, what follows the header) is compared with the one finished in the buffer (`c f`:
  `fixup! ` and the commit's subject); another is said plainly: "[main 1a2b3c4] other; git stored another message
  than the one written: a hook changed it (git show shows it)". The outcome stays `done` (the commit is where it was
  planned), the written message let go. `c f` runs with `--cleanup=whitespace` (git's own default for a message
  not edited), so a `commit.cleanup=verbatim` setting does not leave a blank line that would read as a hook's
  change; a stored message that cannot be read is not said to differ.
- Published refs are read lossily; a name holding U+FFFD (a byte that is not UTF-8, or the character itself) could
  be another ref's, so it is neither named in the question nor resolved: refused, saying to amend in a terminal.
- Outcomes. `rejected`: git exited 1, printed no `error:` or `fatal:` line of its own, stdout not "nothing to
  commit", HEAD unchanged, and a hook could have run (`Vc.hooked`: a trusted project, with a hook file or a `hook.*`
  setting for a commit's events; never for `c w`): a hook refused (git 2.56 prints nothing of its own then). With no
  hook to run, git's own refusals that print no `error:` line (an amend that would leave the commit empty) are
  "git commit failed (exit 1): …". The text is the last line of the error output, which the child keeps as a 64 KiB tail (a new
  `kept` bound on the interface's child, as `runLong` has: the head of the output, the tail of the error output),
  so a hook printing megabytes is not cut short and its reason is said; the views are read again after it, since a
  pre-commit hook may have changed the index first. Any other failure is `failed`. `untrusted`:
  `gitWriteTrust`'s refusal (trust declined or revoked) is now marked by `Vc` and `outcomeOf` maps it to
  `untrusted`; native callers still see a user-error. Since commit outcomes are said by the host, the kind is
  tested through a checkout with a filter driver, which Scheme waits for. `unknown`: a timeout (600 s), signal or
  cut output.
- Busy. A commit takes the per-root slot while it runs, so a fetch or push is refused meanwhile and a commit is
  refused while one runs. The message buffer takes no slot.
- Hostile Scheme, tested: text as an option, a commit target from the log used in the status view, one kept past
  `g r`, a fixup chosen through `vc-write-choose` committed with `apply` (refused: the plan asks), and text
  inserted by Scheme before calling `vc-message-finish` (refused), a fixup of a commit the reset's reader issued for
  a revision typed (asked).
- The background `c f`: its job is owned by the view. Killed (or the job cancelled) before git starts, nothing is
  written (cancelled); once git has started, a local commit runs to its end and its outcome is said (tested: the
  view killed while a pre-commit hook waits).

Accepted limits, plainly:

  - Between the last witness and git's own read of HEAD a commit can still land on a HEAD another process moved;
    the post-check turns that into `unknown`, not `stale`, and the commit is made.
  - `rejected` is inferred: a hook that prints `error: …` at the start of a line is said as `failed`, and where a
    hook could have run, git exiting 1 for a reason of its own without such a line (an amend that would leave the
    commit empty) is still said as a hook's refusal.
  - The amend and reword post-check needs the ref's reflog: with `core.logAllRefUpdates=false` (or a reflog
    expired to one entry) every amend and reword is said as `unknown`, though made as planned.
  - A merge whose `MERGE_HEAD` lists a commit that is an ancestor of another parent, without `MERGE_MODE`'s
    `no-ff`, is concluded by git with that parent left out (git's `reduce_heads`); the parents are then not the
    planned ones and the outcome is `unknown`.
  - A message a hook changed is said, not prevented: the commit is made with the hook's message (a trusted
    project's hooks are the user's own, such as one adding a `Change-Id:` trailer).
  - `rejected` asks again after git exits whether a hook could have run (`Vc.hooked`), not what the child was
    started with: a hook added or removed while git ran is misjudged.
  - The message is `fresh` (refused unless a fresh `C-c C-c` in its buffer) for git commit only; jj's messages keep
    row 4's rules (the window it was opened in, a non-fresh finish asked).
  - `c w` of a commit that changes nothing (`--allow-empty`) is refused by git ("would make it empty"), as natively;
    it is said as git's failure.
  - Assume-unchanged and skip-worktree files lose nothing here: a commit takes the index, and their work-tree
    changes stay where they are.
  - Published is known locally only (remote-tracking refs and the upstream); a commit pushed elsewhere without a
    tracking ref is not asked about, as natively.
  - The message is kept in memory only, per Edwin process, the last 16.
  - A rebound key that runs `vc-message-finish` on a fresh press still finishes (as row 4 accepted).

Row 11 as built (`src/vc-git.ts`, `scm/worktree-git.scm`, tests in `test/vc-git-sequencer.test.mts`, which replaces
`test/vc-sequencer.test.mts`):

- Six kinds. `git-merge` and `git-rebase` take one `ref` or `commit` target, `git-rebase-upstream` none (the host
  reads the upstream), `git-cherry-pick` and `git-revert` 1 to 256 `commit` targets, and `git-sequence-step` none,
  with two symbols as options: the operation (`merge`, `cherry-pick`, `revert`, `rebase`) and the step (`continue`,
  `skip`, `abort`; a merge has no skip). Every kind runs in the background (`pending`, the host says the outcome),
  as `c f` does; the Scheme commands say the pending text, as the native ones did.
- The reader. `%git-ref-read` gains `merge`, `cherry-pick`, `revert` and `rebase`, and for these returns the kind
  too: `git-sequence-step` with `(KIND continue)` when the same operation is in progress (the native "the same key
  goes on"), else the start, on the commits of the Visual selection (A, _), else on what it asks with the native
  prompts. A ref is issued with the object it was at, a typed revision as its commit with `typed`; a typed range
  `A..B` as one target `OID..OID`, both ends resolved by the reader, marked `range` with the command's kind on the
  issued record. Only the reader sets it: a range is refused anywhere else (another kind's, mixed with commits),
  and every other commit target must be a full hash that names a commit.
- Selection order. A commit row from the Visual selection carries its line (`at`) and the selection it was issued
  from (`sel`, one object per `vc-write-targets` call or reader selection; issued record only); commits taken
  together must all carry one line and one selection, and are given to git in the order shown, oldest first for a
  pick, newest first for a revert. Two targets at point, one from another command's reader, or rows of two
  selections are refused, since nothing says the order the user saw.
- Reader binding. Every target `%git-ref-read` issues carries the command it was read for (`read`). The six kinds
  refuse a target read for another command ("git-revert: a commit read for another command"), so a commit typed at
  `m m`'s prompt cannot be given to a revert. Other kinds (reset, checkout, branch, tag, stash, fixup) do not check
  `read`; their targets are commits or refs they validate themselves, as before.
- Pinning. A ref target must still be at the object it was issued at (else `stale`). `m m` gives git the object the
  ref was at (the commit; an annotated tag's own object, so git keeps its native tag handling and puts the tag's
  message in the merge's), never its name, with the message git would give the name (`-m`, from `git
  fmt-merge-msg`: "Merge branch 'other'", "Merge tag 'v1'" and the tag's message); the witness reads the ref again, and once it has passed nothing git does reads the ref. That
  also closes a fetch in a linked work tree (whose busy slot is its own, by root) moving the ref between the
  witness and git: the merge is of the commit chosen. `r e` and `r u` give git the commit; their plan checks after
  its baseline that the ref is still at it, and `r u`'s witness also reads which upstream the branch has
  (`branch.NAME.remote`/`merge`), so a changed mapping is `stale`.
- What is in progress is read by each operation's own files, not git status's precedence: the rebase (rebase-merge
  or rebase-apply), `MERGE_HEAD`'s commits, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `MERGE_AUTOSTASH` (read exactly, as
  files or reftable root refs), a sequencer stopped between steps, and `sequencer/head`; the rebase's head-name is
  read whole but for its line's end (a branch name may end in a no-break space). A start runs with none of them; a
  step with its own operation's alone, so a merge beside a cherry-pick is refused for every step: "finish them with
  git in a terminal". Two cases behind a rebase are the rebase's own: a `CHERRY_PICK_HEAD` at the commit the rebase
  stopped at (`REBASE_HEAD`; git leaves one where an interactive rebase's pick became empty, and `git rebase
  --continue` goes on), and a `MERGE_HEAD` where the last line of the rebase's `done` is a `merge` (`rebase -r`).
  Another `MERGE_HEAD` behind a rebase (a merge begun by hand at an edit stop) refuses `r r` and `r s`; `r a`,
  which ends both, still asks.
- Refused outright, the terminal command named: any step of a merge holding an autostash (`MERGE_AUTOSTASH`, from
  `merge.autoStash`) or of a rebase holding one (`rebase-merge/autostash` or `rebase-apply/autostash`), since ending
  them applies a stash the question could not name; `r r` and `r s` of a rebase that also moves other branches
  (a non-empty `rebase-merge/update-refs`; `r a` is allowed, as an abort moves no other branch); every rebase step
  while the rebase's branch is not at its `orig-head` (another client moved it while the rebase was stopped: an
  abort would move it back, going on would overwrite it), read before asking and again by the witness.
- The witness of a start is all of that, HEAD's raw ref and commit, the pinned refs and git status's records of the
  index and work tree; of going on, that and the staged and conflicted records, read before the marker check, so a
  marker staged after `diff --check` looked is `stale`; of a skip or abort, that and the read the question was made
  from (`resetRead`), each file's entry on disk included; of a rebase step, also its branch's tip. The key holds
  the identity on disk (device, inode, change time, size) of `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, the
  `sequencer` directory and `sequencer/head`, so an operation quit and begun again at the same commits while asking
  is another. Any change while asking is `stale`, nothing run.
- Questions. Skip and abort always ask, with the native text and a clause naming what they discard, from
  `resetRead`: a merge abort and a pick's or revert's skip and abort are git's `reset --merge` (the staged and
  conflicted files; other files' unstaged changes stay, which git refuses to touch where a reset file has some), a
  rebase's skip and abort a hard reset (every uncommitted change). Refused before asking where git would refuse:
  an untracked file a rebase's reset would overwrite ("git rebase --abort would overwrite the untracked file d.txt,
  which it refuses: move it away first"), and a file with changes staged and changes not staged a `reset --merge`
  would lose ("d.txt has changes staged and changes not staged, which git merge --abort refuses to discard; …").
  Refused, never asked: a file marked assume-unchanged, a file that cannot be
  verified, an index that cannot, a question over 512 characters, a rebase branch whose head-name is not UTF-8
  (checked as read: the file's size against the decoded text's UTF-8 length, since the file codec falls back to
  Latin-1). Going on asks only when a staged file holds a conflict marker, naming the files.
- Deviations. Merge and rebase pass `--no-autostash`: an autostash would be popped by an abort the question could
  not name. A rebase passes `--no-update-refs`, `--no-rebase-merges` and `--no-autosquash`, so it moves its own
  branch only, as the question and post-check assume; those are `r i`'s. `r e` and `r u` refuse uncommitted
  changes (git refused them too, unless it stashed). Aborts run with `hooks: false`: no `post-checkout` hook, even
  in a trusted project. Programs the configuration names are another matter: in an untrusted project with a local
  filter (`clean`, `smudge`, `process`), merge driver, diff setting or gpg setting, every step and start, the abort
  included, asks for project trust before git runs (`gitWriteTrust` in `src/vc.ts`, which `hooks: false` does not
  bypass), and on n nothing runs ("git merge in … needs project trust to run its configured drivers; not written",
  tested with a smudge filter; this was so before this round). Hooks run only in a trusted project; an exec line in
  a rebase todo needs trust, asked in the run and checked by the witness; every git runs with `core.fsmonitor=false`
  and an empty `diff.external`; rerere runs no program. Those are the program-running settings checked; no others
  were audited for this row. A merge refused by `pre-merge-commit` (git prints "Not committing
  merge; use 'git commit' to complete the merge.", and a hook could have run) is `rejected`.
- After git. A start that ended with nothing in progress is checked: HEAD on the same raw ref, and a merge HEAD at
  the target (fast-forward), a merge commit whose parents are exactly the old HEAD and the target, or unchanged
  with the target already in it; a pick or revert of N commits with `HEAD~N` the old HEAD; a rebase with the onto
  commit in HEAD's history. Going on is checked likewise (a merge's parents against the `MERGE_HEAD` read; a pick or
  revert with `HEAD~K` the old HEAD, K the commit it stopped at, when going on, and those left in its todo; a rebase
  back on its branch); an abort with HEAD where it began (the merge's HEAD, `sequencer/head`, the rebase's
  `orig-head` on its branch). Anything else is `unknown`, never done. With the operation still in progress after git,
  it is `stopped`, naming where and the keys: at a conflict; at a commit that would be empty (for a pick or revert
  only "A s skips the commit, A a aborts", as git's going on refuses it); with a resolution rerere recorded staged
  ("… stopped with the resolution rerere recorded staged in a.txt: check it, then m m commits the merge, …"); at an
  edit; and any other stop after git wrote (an exec line failing) with git's reason. A failure with nothing changed
  is `failed` with git's reason (its `error:`/`fatal:` line, else a `warning:` line, else its first line on stderr,
  else its last on stdout: "Not reverted: nothing to commit, working tree clean"), and, the operation still in
  progress, where it is stopped and its keys ("The rebase did not go on: Unable to create '….lock': File exists.
  (see *vc-process*); Rebasing stopped at … (1 of 2): r r goes on, …"). Something changed with nothing in progress
  after is `unknown` ("but git changed HEAD, the index, the work tree or what is in progress before it failed");
  `The pre-rebase hook refused to rebase` is `rejected`.
- Editors. A merge, pick and revert take git's prepared message (`keepMessage`); a rebase going on may reach a
  reword or squash, written in the frame's message buffer as natively (`rebaseEditor`, its buffers disposed of when
  git exits, shared with `r i`); its exec lines need project trust, asked in the run, checked in the witness.
- Busy. Each takes the per-root slot while it runs, so the remote commands and the other writes are refused
  meanwhile; `r i` keeps the native slot. The slot is per work tree, not per common git directory: a linked work
  tree's fetch can run beside a merge. Nothing of row 11 depends on that, since `m m` gives git the pinned commit.
- Hostile Scheme, tested: a target kept past `g r`, one from the log used in the status view, a range typed for a
  cherry-pick used for a revert, a reset, or with another commit, two commits at point, a typed commit from the
  reset's reader beside one at point, a branch moved after the reader read it, `apply` for an abort, and options as
  text, a merge skip, one symbol or an unknown operation; a macro's y to a skip, an abort or a marker question; a
  commit read by `m m`'s reader given to a revert; rows of two Visual selections taken together.

Accepted limits, plainly:

  - Between the last witness and git's own reads another process can still change the repository; the post-check
    turns that into `unknown`, not `stale`, and git's write is made.
  - `rejected` for a merge is inferred from git's own line and whether a hook could run, as row 10 infers it.
  - A rebase whose todo is rewritten by a hook between steps is checked only by where it ends (its branch, the onto
    commit in its history), not commit by commit.
  - A merge's done check needs the target as the second parent: an octopus or a `MERGE_MODE` that drops a head
    reduces the parents and is `unknown`.
  - Merge and rebase from a ref with a name that is not UTF-8 are not reachable from the prompt (completion and typed
    names are text); a branch HEAD is on with such a name is only named in messages, never in a question.
  - The marker question names staged files git's `diff --check` reports; a marker git does not count (another
    marker size) is not asked about, as natively.
  - The identity of the operation's files is their entry on disk; a reftable repository's pseudorefs have none, so
    there an operation quit and begun again at the same commits, with the same staged content, while asking is
    not told apart.
  - `m m`'s message is `git fmt-merge-msg`'s, run as a read with the isolated config: the user's `merge.log`,
    `merge.branchdesc` and `merge.suppressDest` are not read (the default suppresses " into main"/"master").
  - `r i` with `rebase.updateRefs` (or `--update-refs` in a terminal) cannot be gone on with by `r r` or `r s`.
  - A typed range is pinned by its two ends and its count; a shallow repository deepened while asking can change
    which commits git walks between them.
  - A pick's or revert's done check counts commits on the old HEAD; it does not compare each commit with the one
    picked.
  - `r i` stays native; the shared helpers it uses (`seqSaid` over the new outcome, `rebaseEditor`) are the kinds'.
  - A reword or squash message that `r r` or `r s` reaches is written in `rebaseEditor`'s buffer, shared with `r i`,
    which keeps row 4's rules, not row 10's: it is not `fresh`, so a finish that is not a fresh `C-c C-c` is asked
    about rather than refused, and the message is not seen by the plan's witness.

Row 12 as built (`src/vc-git.ts`, `scm/worktree-git.scm`, tests in `test/vc-git-remotes.test.mts`, which replaces
`test/vc-remote.test.mts`):

- Seven kinds, all `outward` and `remote` (run through `background()`, pending, the host says the outcome):
  `git-fetch` (one `remote` target), `git-fetch-all` (none), `git-pull` (none: the host reads the upstream),
  `git-pull-setup` (one `ref` target, a remote-tracking branch), `git-push` (none), `git-push-setup` (one `remote`
  target) and `git-push-force` (none, class `destructive-outward`). None takes options. The setup kinds exist
  because a kind's operand count is fixed. Scheme's five commands (`git-fetch`, `-fetch-all`, `git-pull`,
  `git-push`, `-push-force`) call `%git-ref-read`, which returns the kind with its targets: the setup kind when the
  branch has no upstream, after the native prompts ("Fetch from remote", "Set upstream of B and push to remote",
  "Set upstream of B and pull from"). A target carries the command it was read for (`read`), and each kind refuses a
  target read for another ("git-fetch: a remote read for another command").
- Consent. Fetch, pull and plain push take the starting key (`takeFreshKey`): a device key on the view as it is runs
  them with no question, and only when the host dispatched that key to the kind's own command (`EdFreshKey.command`
  against `VcWriteOp.command`: `git-fetch`, `git-fetch-all`, `git-pull`, `git-push`; jj's `jj-git-fetch`, … alike).
  A command of Scheme's own that calls `vc-write-run` for the kind is asked, and so is `M-x git-fetch`. Any other
  start (a macro, queued or unread keys, Scheme's `call-interactively`, a page's `<cmd:…>`) asks a fresh y. Force
  push is `destructive-outward`, so it asks even after a device key. The question names the remote, its effective
  URL (`git remote get-url --all`, so `insteadOf` and `pushInsteadOf` applied; for a push every push URL; user info,
  query and fragment removed), the proxy git reaches it through when one is set (any scope), and what moves: "Fetch
  from origin (URL: +refs/heads/*:refs/remotes/origin/*)?" (each remote's refspecs; a remote with none fetches its
  HEAD to FETCH_HEAD alone), "Pull origin/trunk, tracked as origin/main (URL) into main (rebase; set it as
  upstream)?" (the tracking name only when it differs), "Push main to origin/main (URL) at 1a2b3c4?". A fetch question
  past 512 characters is refused, not shortened; a force push names hashes, then refuses.
- Freshness. The question, the initial witness and git's argv are built from one reading of the remote
  (`remoteRead`: its name, URLs, push URLs, refspecs, every transport setting and the symbolic refs under its
  tracking refs, in `sig`). The witness re-reads at dispatch: for a fetch, each remote by name (so `f a`'s remotes
  swapping is stale even when their URLs are equal); for a pull, HEAD and its branch, the pull settings, the
  upstream and its raw settings, the remote-tracking ref and the remote; for a push, the branch, its commit, the
  upstream, the remote-tracking ref and the remote; for a setup's upstream write, the branch, its commit and its
  raw upstream settings. Any change is `stale`, and git does not run. A push reads the branch and the
  remote-tracking ref once each: the commit pushed and the lease are peeled from the ids read, which the witness
  holds, so a move between two reads cannot pair one commit in the question and argv with another in the witness.
- Pull is a fetch of the upstream branch alone (`fetch … --end-of-options REMOTE refs/heads/X`), then row 11's merge
  or rebase plan on the commit fetched, read from `FETCH_HEAD`'s porcelain line, so the commit is pinned and row 11's
  guards (in-progress refusal, clean tree for a rebase, post-checks, conflict and stop texts) apply. The mode comes
  from `branch.B.rebase`, else `pull.rebase`, and `pull.ff`, parsed as git pull parses them (`maybeBool`: any case
  of true/yes/on, false/no/off, '' false, an integer with an optional unit); a value git refuses is refused in git's
  words ("invalid value for 'pull.rebase': 'foo'", `preserve` among them), `merges`/`m` is refused (git pull in a
  terminal), `interactive`/`i` is refused pointing at `r i`. A rebase pull rebases `--onto=FETCHED FORK` where FORK is
  `git merge-base --fork-point TRACKING HEAD`, read at prepare (before the fetch moves TRACKING), as git pull does;
  with no fork point, onto the commit fetched. Project trust the merge or rebase needs (drivers, hooks:
  `Vc.writeTrust`) is asked before the fetch child; declined, nothing is fetched. A merge or rebase refused before
  its child spawns (trust revoked, stale) is "Fetched X; not merged: …", not "the write may have happened". Diverged
  with nothing configured, or with `pull.ff=only`, is refused after the fetch, as git refuses it, and before any
  upstream is written. The merge message is git pull's ("Merge branch 'main' of URL"). A setup pull writes the
  upstream after the fetch, once the diverged and `pull.ff=only` checks pass, and before the merge or rebase plan
  is built, never before consent; a refusal of that plan afterwards (clean tree, an operation begun) leaves it
  written.
  This overrides the open question's recommendation to keep `git pull` as one child, as the task asked.
- The upstream a setup gives (pull and push) is one `git branch --set-upstream-to=TRACKING -- B` when the
  remote-tracking ref is there (git writes `.remote` and `.merge` together, `.rebase` under its own
  `branch.autoSetupRebase`), else the `config --local --no-includes --replace-all` writes of row 12's first cut. It
  is read again afterwards: an upstream that is not the one planned (a worktree's own setting, another write) is
  `unknown`.
- Push pins `<oid>^{commit}:refs/heads/X` (`push --porcelain --no-follow-tags --no-signed --no-mirror --no-atomic
  --end-of-options REMOTE OID^{commit}:REF`): a bare hex source is a ref name first to git, so a branch named as the
  commit would be pushed instead; `^{commit}` is an object expression no ref shadows. `remote.N.push`,
  `push.default`, `push.followTags` and mirror settings push nothing else. A setup push writes the upstream after the
  push. Force push adds `--force-with-lease=REF:OID`, OID the remote-tracking commit the question showed; the
  question names up to three lost commits (`rev-list OID..LEASE`) "and N more". In a shallow clone, a commit of
  `OID..LEASE` with no parents here (the shallow boundary) refuses it: the count would stop there. A lease someone
  pushed past is rejected by git, and said so.
- Outcomes. A fetch's porcelain `!` lines are refusals, not updates: they are not counted or post-read, and are
  named with why (a tag: would clobber existing tag; otherwise non-fast-forward when the old commit is not an
  ancestor), with git's reason; such a fetch is `rejected`, one that reports updates then fails otherwise is
  `unknown`; `done` only after the post-read finds every updated ref where git's porcelain said it put it. git's
  reason (`reason`) takes the indented lines a sentence goes on with ("…; try running 'git remote prune origin' to
  remove …"). A push whose URLs report different results is `unknown`; with several push URLs the message says the
  update one made, not another's "already there"; a rejected ref (non-fast-forward, stale lease, the remote's hook)
  is `rejected`; a push that ends with no status line is `unknown` ("Not known whether main was pushed…") unless git
  says it did not reach the remote's repository (credentials, host, path), which is `unreached` or `failed`; "remote
  failed to report status" is `unknown`; a push whose tracking ref is not at the source afterwards is `unknown`.
  Cancel during a push kills git: `unknown` ("Killed by KILL; the write may have happened"). A credentials failure is
  `unreached` with "git asks no credentials here: … (git fetch in a terminal asks them)".
- Waiting. A remote child that prints nothing for `Vc.remoteQuiet` (20 s) has the echo area say "Fetching origin:
  waiting on the remote, nothing from it for 20 s: M-x list-jobs, then c, cancels it", again after each such stretch; the
  30-minute bound stays.
- The busy slot. Besides `Vc.busy` (per root), each remote kind names its common git directory (`prepared.shared`,
  `Vc.commonDir`): while one runs, a fetch, pull or push (and so a setup's upstream write) in any work tree sharing
  that directory is refused, at prepare and before asking or running.
- The isolated read configuration now carries `remotes.*`, `remote.*.skipfetchall` and `branch.autosetuprebase`:
  without them the group check, `f a`'s skip list and the setup rebase read nothing, silently. They are names and
  booleans; no program or file is named by them.

Deviations from the native commands:

  - `F u` is fetch plus `m m`/`r u`, not `git pull`: its conflict and stop texts are row 11's, and a pull during a
    merge or rebase is refused with that operation's keys. It does not stash: with `rebase.autoStash` a dirty tree is
    refused before asking (a rebase pull), and a merge pull is refused by git when the changes are in the way.
  - In a trusted project `F u` runs the hooks `m m` and `r u` run (reference-transaction, pre-merge-commit,
    prepare-commit-msg, commit-msg, post-merge); `git pull` runs them too, but the first cut ran none.
  - A pull whose upstream is a local branch is refused ("m m merges it, r u rebases onto it").
  - `f a` fetches the remotes by name with `--multiple`, honouring `skipFetchAll`, and passes `--no-prune-tags`.
  - Remote rejections and unreachable remotes are process-errors, not messages.
  - An untrusted project's push to a local path or `file://` URL is refused: git runs that repository's own hooks
    for a local transport, and `core.hooksPath` does not reach them (local_repo_env clears it).
  - An HTTP redirect is not followed (`http.followRedirects=false` for every transport child, unless the user's
    own configuration or a trusted project's sets it): git's default follows the first request's redirect to any
    host.
  - The busy text is the interface's ("X still runs in this repository; nothing done").
  - `M-x git-fetch` from a buffer that is not a Git view is refused, as in row 11.
  - `branch.<n>.pushRemote` and `remote.pushDefault` are ignored: `p u` pushes to the upstream's remote, and the
    question and the message name it.
  - `p u` pushes to the upstream's branch, whatever its name: `main` whose upstream is `origin/trunk` pushes to
    `trunk` (git's `push.default=simple` would refuse), and the question and the message say "origin/trunk".

Threat list, checked:

  - Transport programs: the repository's own `uploadpack`, `receivepack`, `core.gitProxy`,
    `core.alternateRefsCommand`, any `vcs`, `sshCommand`, `askPass` and credential helpers are refused or dropped by
    `transportEnv` (tested through f u, f a, F u and p u, with plain git as control). `GIT_SSH` is cleared and ssh
    runs with `BatchMode=yes`; `ext::` is never allowed. Remote helpers: every URL (after `insteadOf`) is classified
    as git's `transport_get` does (`transportOf`): any `NAME::` is a helper, `ssh::` and `file::` too, and so is a
    `NAME://` whose scheme is not exactly (case and all) https, http, ssh, git, file, git+ssh or ssh+git (`SSH://`
    runs `git-remote-SSH`), a scheme's first character a letter or a digit, as git's; it is refused naming
    `git-remote-NAME`, and any `remote.N.vcs` is refused naming the helper (tested: `foo::`, `foo://`, `insteadOf`
    to `foo::`, `vcs=foo`, `ssh::`, `file::`, `SSH://`, `1x::`, `1x://`, `::`, each with its `git-remote-NAME` on
    PATH as control). The untrusted local-push check uses the same classification: `file::PATH` is a helper, not a
    local push.
  - Transport settings: for a network child, the repository's own (local, worktree, included) `http.*` (by URL
    too), `remote.N.proxy`/`proxyAuthMethod`/`vcs`, `ssh.*`, `credential.*`, `protocol.*` and `fetch`/`transfer.bundleURI`
    are refused, naming the key, in a project not trusted, at prepare (`Vc.transportConfig`) and again at spawn
    (`transportEnv`). The allowlist: `credential.helper` (dropped, the user's kept), `protocol.version` (wire format
    only) and `url.*.insteadOf` (its URL is the one shown and checked). Not in the class: `submodule.*` (no
    recursion), `uploadpack.*`/`receive.*` (serving side), `core.sshCommand`/`askPass` (overridden). In a trusted
    project they apply, and the question names the proxy. The user's global and system settings apply (tested: a
    global `http.proxy` is used in a project not trusted; a repository's `http.proxy`, `remote.origin.proxy`,
    `http.<url>.proxy`, `http.cookieFile` with `saveCookies`, `sslVerify`, `extraHeader`, `curloptResolve`,
    `followRedirects`, `sslCAInfo` and an included `http.proxy` refused, the proxy server and the cookie file
    untouched).
  - Redirection: the question shows the effective URL; `insteadOf` and a `pushurl` that differs are both shown and
    witnessed (a change before dispatch is `stale`, tested); an HTTP redirect is not followed (tested against a
    loopback server redirecting to another; the user's own `followRedirects=true` is honoured).
  - Display: user info, query and fragment are not shown; a proxy's user info is not shown either, with a scheme
    or without (`user:password@host:port`, which git takes; tested in the question, *Messages* and *vc-process*); a
    configured URL or rewrite holding a line feed is refused (git lists URLs a line).
  - Submodules: `--no-recurse-submodules`, `submodule.recurse=false`.
  - Hooks: a fetch runs none; a push's `pre-push` only in a trusted project; the remote's own hooks for a local
    remote only in a trusted project (see deviations); a pull's merge or rebase hooks only in a trusted project, its
    trust asked before the fetch.
  - Names: remotes and branches with control characters, U+FFFD or a leading `-` are refused; a remote that a group of
    the same name shadows is refused; a fetch refspec writing outside `refs/remotes/N/` is refused, and one writing
    to `refs/remotes/N/HEAD` (git writes through it, tested with plain git as control); a symbolic ref under
    `refs/remotes/N/` (but `HEAD` naming one there) is refused for fetch and push alike. `for-each-ref` leaves out a
    symbolic ref whose target is missing, and git writes through one all the same, creating the target, by an
    explicit refspec's destination and by a push's tracking update (a glob refspec skips any symbolic
    destination): those refs, which git writes by name, are each read with `symbolic-ref --no-recurse`, which
    reports a dangling one, and refused when symbolic, `HEAD` too (tested: a push and an explicit refspec through
    a dangling one).
  - Refspecs and leases: explicit `OID^{commit}:refs/heads/X` (tested with a branch named as the commit);
    `--force-with-lease=REF:OID`; a shallow boundary inside `SOURCE..LEASE` refused.
  - Consent: a device key counts for its own command alone (tested with a Scheme command of its own).
  - No hang: `GIT_TERMINAL_PROMPT=0`, askpass empty, ssh batch mode, a 30-minute bound, the terminal hint on
    `unreached` (tested against a loopback server answering 401), and the waiting message after `Vc.remoteQuiet`
    of silence (tested against one that never answers).
  - Races: one remote command per common git directory and one write per root while it runs; between the last
    witness and git's own reads another process can still move a ref or a setting, which the lease (force push), the
    post-read (`unknown`) or the upstream's read-back (`unknown`) catches.

Guards removed in a scratch copy (a `git worktree add`), each making its test fail: pull's `outward` class (a macro's
y pulled), force push's `destructive-outward` class (a device key force-pushed unasked), the push witness and the
pull witness (a move before dispatch ran git), the explicit lease (`--force` pushed past someone's commit), the group,
refspec and untrusted local push refusals, the check that a fetch's remote was read for `f u`, and each of the
review cases at the end of the suite (`review A` … `review S`) with its own fix reverted.

Accepted limits, plainly:

  - Writes outside Edwin: between the witness and git's own reads another process can change the configuration;
    git reads it again itself. The lease, the post-read and the read-back catch what moved refs or the upstream; a
    changed URL in that window is not caught.
  - A remote command in one work tree does not hold off a local write (merge, rebase, commit) in another work tree
    of the same repository: those write that work tree's HEAD and index, and refs a fetch does not write
    (`refs/heads/*`), so the two do not touch the same refs; a branch's upstream settings written by the other work
    tree's branch commands are caught by the setup's witness.
  - Several push URLs are all pushed to; the question lists them, and mixed results are `unknown`, as is a push
    where one URL rejects and git says nothing, or not clearly, of another ("at one of its URLs git said …, and it
    may have been pushed there"): git writes no status line for a URL whose connection went after the pack.
  - A dangling symbolic ref under `refs/remotes/N/` that only a glob refspec reaches is not found (for-each-ref
    omits it); git skips it as a glob destination, so nothing is written through it.
  - The pull's merge message names the URL as the question shows it (user info, query and fragment removed), not
    git's raw URL.
  - A trusted project's own transport settings apply; only a proxy is named in the question.
  - Tags: a fetch follows tags as git's configuration says (`tagOpt`, auto-follow), and the question does not name
    them; a tag git refuses to move is named in the outcome.
  - Redefining the command itself (`git-push`) in Scheme still runs it unasked on its key: the key is bound to the
    command's name, not its definition.

Row 13 as built (`scm/vc-conflict.scm`, `src/vc.ts`, tests in `test/vc-conflict.test.mts`, now run in both
evaluators):

- The eight commands (`vc-conflict-next`, `-previous`, `vc-conflict-keep-ours`, `-theirs`, `-both` and their
  `vc-conflict-diff3-keep-*` forms) are `define-command`s of the same names and docs, bound by the same lines of
  `scm/emacs.scm` and `scm/evil.scm`. The marker reader moved with them, its rules unchanged (the file's comment is
  the one `src/vc.ts` had); so did the visit check, now a Scheme function on `find-file-hook`. No write interface
  and no child: a resolution is one `replace-region`, one undo step, point at the conflict's start.
- Kept in the host: `vc-conflict-mode` itself, because `scm/emacs.scm` and `scm/evil.scm` load into the startup
  snapshot and bind keys in its map before an after-snapshot file loads; and a bridge in `H.visited` that calls the
  Scheme check when a buffer already open is visited again (a merge wrote markers into its file), since that hook
  is the host's. `Vc.conflicts` is gone; the suite reads conflicts only through the commands.
- The check at a visit runs on every file, so it reads least: one string search for a line that starts with
  `<<<<<<<`, and only when one is there the `<` and `>` lines, each found by string search, until a closing marker
  of an opening marker's length follows it (a conflict, well formed or not, is exactly that). A file of 120,000
  `-------` or `=======` lines is checked in under a millisecond, and so is one that also holds a conflict; a 1 MB
  file of 2,000 conflicts in about 10 ms (both evaluators; the suite asserts under 300 ms). The commands' reader
  looks at the `<` and `>` lines and at the other marker-shaped lines only between an opening marker and its
  closing marker: `] n` in a file of 120,000 `-------` lines and one conflict takes 1 to 2 ms, in 2,000 conflicts
  40 to 60 ms; one conflict around 120,000 `=======` lines still takes about half a second, each of them a marker.
- The commands read the whole text in a narrowed buffer too (`%buffer-lines` when it is narrowed), so a conflict
  outside the restriction still counts ("No conflict left" is not said while one is there) and resolving one that
  crosses the restriction is refused as the native edit refused it ("Outside the narrowed buffer"). One difference:
  `] n` and `[ n` towards a conflict outside the restriction stop at its edge (`goto-char` clamps), where the native
  commands put point outside it.
- Pinned before the move, on the TypeScript commands, and passing unchanged after it in both evaluators: git's and
  jj's markers resolved as `git merge-file` and `jj resolve` resolve them, nested, unterminated and malformed
  markers refused with their messages, labels, CRLF, a closing marker on a last line with no newline and point at
  the end, read-only's message, point after each command, one undo step, `.` repeating a resolution, a narrowed
  buffer, and no child started by any key (a control shows `host.proc` counting a child `Ed.proc` starts).

## Open questions

| Question | Recommendation |
|---|---|
| Should the process primitives (`make-process`, `call-process`, `shell-command`) be gated, given they bypass this interface? | Yes, but as its own change under row 17, not here. Recommend they require the starting fresh key or a fresh y when the caller was not started by a device key. Until then, describe this interface as a guarantee for the write path, not a sandbox. Once they are gated, revisit the starting-key rule for outward operations. |
| Should Scheme be able to supply commit message text, for example from an agent? | No. Scheme may insert text into the host message buffer like any other buffer. The message stays in a buffer the user sees until a fresh key finishes it. That key may be a rebound one (see Commit messages), and the commit is local. |
| Can `git pull` stay one child, or should it become fetch plus merge or rebase? | Overridden by row 12 (see Row 12 as built): fetch of the upstream branch, then row 11's merge or rebase on the commit fetched. The recommendation was: keep `git pull`; the plan reads `pull.rebase` and `branch.NAME.rebase` and names the result in the question; its upstream write moves to dispatch. |
| Should branch delete use `update-ref -d` like tags? | Overridden by row 8 (see Row 8 as built): it uses `update-ref -d` with the old oid, then removes the config section, and checks where the branch is in use itself. The recommendation was: no; `branch -D` also removes the branch's config section; keep it and recheck the oid in `beforeWrite`; the remaining window is local and small. |
| Should a local write be cancellable after spawn? | No. Killing Git mid-write leaves locks and half-applied state. Make it non-cancellable with its existing timeout; cancel remote operations only. |
