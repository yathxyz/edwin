;;; worktree-git.scm --- Git's checkout, branches, tags, stashes, resets, discards, commits, merges, cherry-picks, reverts, rebases, fetches, pulls and pushes

;; b b, b c, b n, b m, b x, t t, t x, z z, z i, z a, z p, z k, O s, O m and O h
;; in a Git status or log view: the host reads in the minibuffer what each acts
;; on (%git-ref-read), with its prompts, the row at point as the default and
;; completion, and gives it back as targets of the view and options, which the
;; plan checks again. x in the status view takes the file, hunk or part at point,
;; or the lines of the Visual selection, as the view's own target. Deleting a
;; branch not fully merged, deleting a tag, popping and dropping a stash, a
;; mixed or hard reset and a discard ask the host's question, which only a fresh
;; key answers. They wait for the write, so they run as cooperative commands; the
;; views are read again after anything that may have written, the outcome said
;; first (an error as the refresh ends, even when it is quit), so that a C-g
;; meanwhile does not lose it. In the status and the log view, c c, c a and
;; c w open the host's message buffer for the commit their plan reads (an
;; amend or reword of a published commit asks first); only a fresh C-c C-c
;; pressed there commits, and the host says the outcome. c f commits the
;; staged changes as a fixup of the commit at point, or one asked for, which
;; the host asks about, in the background. m m, A A, _ _, r e and r u start a
;; merge, a cherry-pick, a revert or a rebase on what the host reads (the
;; commits of a Visual selection for A and _), or go on with the same one in
;; progress; m a, A s, A a, _ s, _ a, r r, r s and r a go on with, skip in or
;; abort the one in progress. They run in the background: the host says when
;; they start and how they end (a conflict stops them, what to do then said).
;; f u, f a, F u, p u and p f fetch, pull and push the same way: the host reads
;; the remote (or, for a branch with no upstream, asks for one), the refs and
;; the URL git will use, and runs them unasked only on the device key that
;; started the command, else after a fresh y; a force push always asks.
(define git--not-done '((branch-delete . "deleted") (tag-delete . "deleted")
                        (stash-pop . "popped") (stash-drop . "dropped")
                        (reset-mixed . "reset") (reset-hard . "reset") (discard . "discarded")
                        (amend . "amended") (reword . "reworded") (fixup . "committed")
                        (merge . "done: the merge is where it was")
                        (cherry-pick . "done: the cherry-pick is where it was")
                        (revert . "done: the revert is where it was")
                        (rebase . "done: the rebase is where it was")
                        (fetch . "fetched") (fetch-all . "fetched") (pull . "pulled")
                        (push . "pushed") (push-force . "pushed")))
(define (git--said view which outcome)
  (let ((text (vc-outcome-text outcome)))
    (case (vc-outcome-kind outcome)
      ((done) (message "~a" text) (%git-refresh-views view))
      ;; n says what was not done; a key that was not fresh says why too
      ((declined)
       (let ((past (assq which git--not-done)))
         (message "Nothing ~a~a" (if past (cdr past) "done")
                  (if (string-null? text) "" (string-append ": " text)))))
      ((cancelled) (message "~a" text))
      ((pending) #f)
      ;; a conflict: what to do next is said, the stash kept
      ((stopped) (message "~a" text) (%git-refresh-views view))
      ((failed unknown) (unwind-protect (%git-refresh-views view) (signal 'process-error text)))
      ((stale) (unwind-protect (%git-refresh-views view) (user-error "~a" text)))
      (else (user-error "~a" text)))))
(define (git--write op which)
  (let* ((view (current-buffer)) (read (and (%git-ref-check view) (%git-ref-read view which))))
    (git--said view which (vc-write-run view op (car read) (cadr read)))))

(define (git--commit mode)
  (let ((view (current-buffer)))
    (%git-ref-check view)
    (git--said view mode (vc-write-run view 'git-commit '() (list mode)))))

;; a merge, cherry-pick, revert or rebase says that it runs in the background
(define (git--seq-said view which outcome)
  (if (eq? (vc-outcome-kind outcome) 'pending)
      (message "~a" (vc-outcome-text outcome))
      (git--said view which outcome)))
(define (git--sequence which)
  (let* ((view (current-buffer)) (read (and (%git-ref-check view) (%git-ref-read view which))))
    (git--seq-said view which (vc-write-run view (car read) (cadr read) (caddr read)))))
(define (git--step which step)
  (let ((view (current-buffer)))
    (%git-ref-check view)
    (git--seq-said view which (vc-write-run view 'git-sequence-step '() (list which step)))))

(define-command (git-commit)
  "Commit the staged changes (c c) with a message written in a buffer: C-c C-c commits, C-c C-k aborts."
  (git--commit 'new))
(define-command (git-commit-amend)
  "Amend HEAD's commit with the staged changes (c a), its message edited in a buffer; a published commit only after asking."
  (git--commit 'amend))
(define-command (git-commit-reword)
  "Reword HEAD's commit (c w): its message alone, edited in a buffer, no hook run and the staged changes left; a published commit only after asking."
  (git--commit 'reword))
(define-command (git-commit-fixup)
  "Commit the staged changes as a fixup of the commit at point, or one asked for (c f), for git rebase --autosquash; one asked for only after asking, with the commit it names."
  (git--write 'git-commit-fixup 'fixup))

(define-command (git-checkout)
  "Check out a branch or a revision (b b), the branch or commit at point by default: a local branch becomes HEAD, anything else is checked out detached. Local changes git would overwrite stop it."
  (git--write 'git-checkout 'checkout))
(define-command (git-branch-create)
  "Create a branch and check it out (b c), starting at the branch or commit at point, or the current branch."
  (git--write 'git-branch-create 'branch-create))
(define-command (git-branch-new)
  "Create a branch without checking it out (b n), starting at the branch or commit at point, or the current branch."
  (git--write 'git-branch-create 'branch-new))
(define-command (git-branch-delete)
  "Delete a local branch (b x), the one at point by default; one not fully merged only after asking, with how many of its commits would be lost."
  (git--write 'git-branch-delete 'branch-delete))
(define-command (git-branch-rename)
  "Rename a local branch (b m), the current one by default."
  (git--write 'git-branch-rename 'branch-rename))
(define-command (git-stash)
  "Stash the local changes, staged and unstaged (z z), under a message asked for. Untracked files stay."
  (git--write 'git-stash-push 'stash))
(define-command (git-stash-index)
  "Stash the staged changes alone (z i), under a message asked for."
  (git--write 'git-stash-push 'stash-index))
(define-command (git-stash-apply)
  "Apply the stash at point, or one asked for (z a), its staged changes staged again; a conflict is said, the stash kept."
  (git--write 'git-stash-apply 'stash-apply))
(define-command (git-stash-pop)
  "Apply the stash at point, or one asked for, and drop it (z p), after asking; on a conflict it is kept."
  (git--write 'git-stash-apply 'stash-pop))
(define-command (git-stash-drop)
  "Drop the stash at point, or one asked for (z k), after asking."
  (git--write 'git-stash-drop 'stash-drop))
(define-command (git-tag-create)
  "Tag the commit at point, or one asked for (t t), with a lightweight tag."
  (git--write 'git-tag-create 'tag-create))
(define-command (git-tag-delete)
  "Delete a tag (t x), after asking."
  (git--write 'git-tag-delete 'tag-delete))
(define-command (git-reset-soft)
  "Reset HEAD to the commit at point, or one asked for (O s): the index and the work tree stay."
  (git--write 'git-reset 'reset-soft))
(define-command (git-reset-mixed)
  "Reset HEAD and the index to the commit at point, or one asked for (O m), after asking, with the staged files named: the work tree stays."
  (git--write 'git-reset 'reset-mixed))
(define-command (git-reset-hard)
  "Reset HEAD, the index and the work tree to the commit at point, or one asked for (O h), after asking, with every file whose changes are lost named, and every untracked file it overwrites."
  (git--write 'git-reset 'reset-hard))
(define-command (git-status-discard)
  "Discard what is at point, after asking (x): delete an untracked file or directory; put an unstaged file, hunk or the selected lines back as the index has them; take a staged one out of both the index and the work tree (refused where the work tree has other changes there). On a part's heading, every file of it, each named in the question. A conflict and a submodule are not discarded."
  (unless (eq? (major-mode) 'git-status-mode) (user-error "Not a git status buffer"))
  (let ((view (current-buffer)))
    (%git-ref-check view)
    (let ((files (if (evil-visual-state?)
                     (vc-write-targets view 'file)
                     (let ((file (vc-write-target view 'file))) (if file (list file) '())))))
      (if (null? files)
          (message "Nothing to discard here")
          (git--said view 'discard (vc-write-run view 'git-discard files '()))))))
(define-command (git-merge)
  "Merge a branch or a revision into HEAD (m m), the one at point by default, with git's message; while a merge is in progress, commit it. In the background; a conflict is said with its files."
  (git--sequence 'merge))
(define-command (git-merge-abort)
  "Abort the merge in progress (m a), after asking, with the files whose changes are lost named: the index and the work tree back as HEAD has them."
  (git--step 'merge 'abort))
(define-command (git-cherry-pick)
  "Cherry-pick the commits selected, or a commit or a range A..B asked for (A A), the commit at point by default; while a cherry-pick is in progress, go on with it. In the background; a conflict is said with its files."
  (git--sequence 'cherry-pick))
(define-command (git-cherry-pick-skip)
  "Skip the commit the cherry-pick in progress stopped at (A s), after asking, and go on with the rest."
  (git--step 'cherry-pick 'skip))
(define-command (git-cherry-pick-abort)
  "Abort the cherry-pick in progress (A a), after asking: HEAD back where it was before it."
  (git--step 'cherry-pick 'abort))
(define-command (git-revert)
  "Revert the commits selected, or a commit or a range A..B asked for (_ _), the commit at point by default, each by a commit of its own with git's message; while a revert is in progress, go on with it."
  (git--sequence 'revert))
(define-command (git-revert-skip)
  "Skip the commit the revert in progress stopped at (_ s), after asking, and go on with the rest."
  (git--step 'revert 'skip))
(define-command (git-revert-abort)
  "Abort the revert in progress (_ a), after asking: HEAD back where it was before it."
  (git--step 'revert 'abort))
(define-command (git-rebase)
  "Rebase HEAD onto a branch or a revision (r e), the one at point by default; refused with uncommitted changes. In the background; a conflict is said with its files."
  (git--sequence 'rebase))
(define-command (git-rebase-upstream)
  "Rebase the current branch onto its upstream (r u), as last fetched; refused with uncommitted changes."
  (let ((view (current-buffer)))
    (%git-ref-check view)
    (git--seq-said view 'rebase (vc-write-run view 'git-rebase-upstream '() '()))))
(define-command (git-rebase-continue)
  "Go on with the rebase in progress (r r): refused while a conflict is left; asks when a staged file still holds a conflict marker."
  (git--step 'rebase 'continue))
(define-command (git-rebase-skip)
  "Skip the commit the rebase in progress stopped at (r s), after asking, with every uncommitted change it discards named, and go on with the rest."
  (git--step 'rebase 'skip))
(define-command (git-fetch)
  "Fetch from the current branch's upstream's remote, or one asked for (f u), in the background: its progress in *vc-process*."
  (git--sequence 'fetch))
(define-command (git-fetch-all)
  "Fetch from every remote (f a), in the background."
  (git--sequence 'fetch-all))
(define-command (git-pull)
  "Fetch the current branch's upstream and merge or rebase it into the branch (F u), as your git configuration says; a branch with no upstream is given one asked for. In the background: its progress in *vc-process*."
  (git--sequence 'pull))
(define-command (git-push)
  "Push the current branch to its upstream (p u), or to a remote asked for, which becomes its upstream. In the background: its progress in *vc-process*."
  (git--sequence 'push))
(define-command (git-push-force)
  "Force push the current branch to its upstream (p f), always after asking, with the commits it would discard named: --force-with-lease, so a push someone made since is not overwritten."
  (git--sequence 'push-force))
(define-command (git-rebase-abort)
  "Abort the rebase in progress (r a), after asking, with every uncommitted change it discards named: the branch back where it was before it."
  (git--step 'rebase 'abort))

(define git--commands '(git-checkout git-branch-create git-branch-new git-branch-delete git-branch-rename
                                     git-stash git-stash-index git-stash-apply git-stash-pop git-stash-drop
                                     git-tag-create git-tag-delete
                                     git-reset-soft git-reset-mixed git-reset-hard git-status-discard
                                     git-commit git-commit-amend git-commit-reword git-commit-fixup
                                     git-merge git-merge-abort git-cherry-pick git-cherry-pick-skip git-cherry-pick-abort
                                     git-revert git-revert-skip git-revert-abort git-rebase git-rebase-upstream
                                     git-rebase-continue git-rebase-skip git-rebase-abort
                                     git-fetch git-fetch-all git-pull git-push git-push-force))
(for-each set-command-cooperative! git--commands)
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort)) git--commands)
(provide 'worktree-git)
