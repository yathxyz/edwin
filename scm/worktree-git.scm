;;; worktree-git.scm --- Git's checkout, branches, tags and stashes

;; b b, b c, b n, b m, b x, t t, t x, z z, z i, z a, z p and z k in a Git status
;; or log view: the host reads in the minibuffer what each acts on
;; (%git-ref-read), with its prompts, the row at point as the default and
;; completion, and gives it back as targets of the view and options, which the
;; plan checks again. Deleting a branch not fully merged, deleting a tag,
;; popping and dropping a stash ask the host's question, which only a fresh key
;; answers. They wait for the write, so they run as cooperative commands; the
;; views are read again after anything that may have written, the outcome said
;; first (an error as the refresh ends, even when it is quit), so that a C-g
;; meanwhile does not lose it.
(define git--not-done '((branch-delete . "deleted") (tag-delete . "deleted")
                        (stash-pop . "popped") (stash-drop . "dropped")))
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

(define git--commands '(git-checkout git-branch-create git-branch-new git-branch-delete git-branch-rename
                                     git-stash git-stash-index git-stash-apply git-stash-pop git-stash-drop
                                     git-tag-create git-tag-delete))
(for-each set-command-cooperative! git--commands)
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort)) git--commands)
(provide 'worktree-git)
