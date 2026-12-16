;;; worktree-jj.scm --- the workspace change log

;; A part is a private column number or a fixed label followed by its face.
;; D says which fields are present (nonempty string or true flag). Equal rows
;; in that sense share a layout, never an ID, revision or repository.
(define (worktree--jj-parts d)
  (vector-append
   (cond ((vector-ref d 5) '#("@" BRANCH))
         ((vector-ref d 8) '#("×" REMOVED))
         ((vector-ref d 9) '#("◆" DIM))
         (else '#("○" DIM)))
   '#(" " #f 0 REMOTE 1 DIM)
   (if (vector-ref d 10) '#("??" REMOVED) '#())
   '#(" " #f 2 HASH)
   (if (vector-ref d 6) '#(" " #f "root()" SECTION)
       (vector-append
        (if (vector-ref d 3) '#(" " #f 3 BRANCH) '#())
        (if (vector-ref d 4) '#(" " #f 4 BRANCH) '#())
        (if (vector-ref d 8) '#(" " #f "(conflict)" REMOVED) '#())
        (if (vector-ref d 7) '#(" " #f "(empty)" DIM) '#())
        (if (vector-ref d 13) '#(" " #f 13 #f) '#(" " #f "(no description set)" DIM))
        '#("  " #f 11 DIM " " DIM 12 DIM)))))

(define (worktree--jj-present-page rows)
  (%jj-log-present-page rows worktree--jj-parts))

;; Publish once the complete requested prefix is available. If a later byte
;; slice fails or the origin is lost, the previous display remains untouched.
(define (worktree--jj-pull origin repo stream)
  (let loop ((pages '()))
    (let* ((p (view-stream-next stream 64 4)) (rows (vector-ref p 0))
           (next (if (zero? (vector-length rows)) pages (cons (worktree--jj-present-page rows) pages))))
      (if (vector-ref p 1) (loop next)
          (%worktree-publish! origin repo stream (list->vector (reverse next)))))))

(define (worktree--jj-open origin filter)
  (worktree--with-repo origin 'jj
                       (lambda (repo)
                         (worktree--with-stream origin repo 'status filter
                                                (lambda (stream) (worktree--jj-pull origin repo stream))))) #f)

(define-command (jj-log)
  "Show the log of this jj workspace. RET visits a change; + reads more; g r refreshes."
  (let ((filter (if (eq? (major-mode) 'jj-log-mode) '#(display #f) '#(display))))
    (%call-with-editor-io-or-defer worktree--jj-open (%worktree-origin 'jj 'status filter) filter)))
(define-command (jj-log-more)
  "Read the next page of changes in the jj log."
  (let ((page (%jj-log-page)))
    (if (vector-ref page 1)
        (let ((filter (vector 'display (min (vector-ref page 1) (+ (vector-ref page 0) 256)))))
          (%call-with-editor-io-or-defer worktree--jj-open (%worktree-origin 'jj 'status filter) filter))
        (begin (message "No more changes") #f))))

;; jj new, edit, redo, describe, squash, split, abandon, rebase and undo: the
;; host registers each as an operation and builds its command line; these
;; commands choose the change (and split's files), say how it went and read the
;; views again. new, edit, squash, split, abandon and rebase run after the host
;; offers to save the workspace's changed buffers. abandon, rebase and undo are
;; destructive: the host words their question, which only a fresh key answers.
;; They wait for the write, so they run as cooperative commands. describe,
;; squash (when both changes have a description) and split take a message
;; first: the host opens its buffer from the plan and the outcome is pending
;; here; a fresh C-c C-c there runs the write, and the host says how it went.
(define jj--not-done '(("abandon" . "abandoned") ("rebase" . "rebased") ("undo" . "undone")
                       ("bookmark set" . "moved") ("bookmark delete" . "deleted") ("bookmark forget" . "forgotten")
                       ("git fetch" . "fetched") ("git push" . "pushed")))
(define (jj--said view what outcome)
  (let ((text (vc-outcome-text outcome)))
    (case (vc-outcome-kind outcome)
      ((done) (%jj-refresh-views view)
       (message "~a" (if (string-null? text) (string-append "jj " what ": done") text)))
      ;; n says what was not done; a key that was not fresh says why too
      ((declined)
       (let ((past (assoc what jj--not-done)))
         (message "Nothing ~a~a" (if past (cdr past) "done")
                  (if (string-null? text) "" (string-append ": " text)))))
      ((cancelled) (message "~a" text))
      ((pending) #f)
      ;; a failed or unfinished checkout update follows a write that happened
      ((failed unknown unreached rejected) (%jj-refresh-views view) (signal 'process-error text))
      (else (user-error "~a" text)))))
(define (jj--write view op what targets)
  (jj--said view what (vc-write-run view op targets '())))
(define (jj--view)
  (unless (memq (major-mode) '(jj-log-mode jj-change-mode))
    (user-error "Not a jj log or change buffer"))
  (current-buffer))
(define (jj--on-change op what)
  (let* ((view (jj--view)) (change (vc-write-target view 'change)))
    (unless change (user-error "No change at point"))
    (jj--write view op what (list change))))
(define-command (jj-new)
  "Start a new change on the change at point in the jj log, or the one the change view shows (o): jj new, after offering to save the workspace's changed buffers."
  (jj--on-change 'jj-new "new"))
(define-command (jj-edit)
  "Make the change at point the working copy (e): jj edit, after offering to save the workspace's changed buffers."
  (jj--on-change 'jj-edit "edit"))
(define-command (jj-redo)
  "Redo the operation the last jj undo undid (C-r): jj redo."
  (jj--write (jj--view) 'jj-redo "redo" '()))
(define-command (jj-describe)
  "Describe the change at point (c): its description, written in a buffer (C-c C-c describes, C-c C-k aborts), given to jj describe --stdin."
  (jj--on-change 'jj-describe "describe"))
(define-command (jj-squash)
  "Squash the change at point into its parent (s): jj squash; when both have a description, the one the result gets is written in a buffer."
  (jj--on-change 'jj-squash "squash"))
(define-command (jj-split)
  "Split the file at point, or the files selected, off the change the change view shows (S): jj split by file, the new change's description written in a buffer first."
  (unless (eq? (major-mode) 'jj-change-mode)
    (user-error "S splits from the change view: RET on a change, then S on its files"))
  (let* ((view (current-buffer))
         (files (if (evil-visual-state?)
                    (vc-write-targets view 'file)
                    (let ((file (vc-write-target view 'file))) (if file (list file) '()))))
         (change (vc-write-target view 'change)))
    (unless change (user-error "No change at point"))
    (when (null? files) (user-error "No file at point"))
    (jj--write view 'jj-split "split" (cons change files))))

(define-command (jj-abandon)
  "Abandon the change at point, after asking (x): jj abandon, after offering to save the workspace's changed buffers."
  (jj--on-change 'jj-abandon "abandon"))
(define-command (jj-rebase)
  "Rebase in jj's log (r): on a change, mark it as the source; on another, after asking, rebase the source and its descendants onto it (jj rebase -s -o); on the source again, unmark it. The mark goes once a destination is picked, whatever comes of it."
  (jj--view)
  (let ((marked (%jj-rebase-mark)))
    (cond ((string? marked)
           (message "Rebasing ~a and its descendants: r on the change to put them on, r on it again to stop" marked))
          (marked (jj--on-change 'jj-rebase "rebase"))
          (else (message "No rebase")))))
(define-command (jj-undo)
  "Undo jj's last operation, after saying which (u): jj undo."
  (jj--write (jj--view) 'jj-undo "undo" '()))

;; b c, b s, b r, b d, b f, b t and b u: the host reads the names in the
;; minibuffer (%jj-bookmark-read), with its prompts and completion, and checks
;; them again when they come back as the plan's options. create and set act on
;; the change at point. A set that moves the bookmark backwards or sideways,
;; delete and forget ask the host's question.
(define (jj--bookmark op what which on-change)
  (let* ((view (jj--view))
         (change (and on-change (vc-write-target view 'change))))
    (when (and on-change (not change)) (user-error "No change at point"))
    (let ((names (%jj-bookmark-read which)))
      (jj--said view what (vc-write-run view op (if change (list change) '()) names)))))
(define-command (jj-bookmark-create)
  "Create a bookmark on the change at point (b c), its name asked for: jj bookmark create."
  (jj--bookmark 'jj-bookmark-create "bookmark create" 'create #t))
(define-command (jj-bookmark-set)
  "Set a bookmark, existing or new, to the change at point (b s); one moved backwards or sideways only after asking."
  (jj--bookmark 'jj-bookmark-set "bookmark set" 'set #t))
(define-command (jj-bookmark-rename)
  "Rename a local bookmark (b r), the one on the change at point by default."
  (jj--bookmark 'jj-bookmark-rename "bookmark rename" 'rename #f))
(define-command (jj-bookmark-delete)
  "Delete a local bookmark (b d), after asking; p d then deletes it on its remotes."
  (jj--bookmark 'jj-bookmark-delete "bookmark delete" 'delete #f))
(define-command (jj-bookmark-forget)
  "Forget a local bookmark (b f), after asking: any remote copies stay, untracked; a deletion not yet pushed is dropped."
  (jj--bookmark 'jj-bookmark-forget "bookmark forget" 'forget #f))
(define-command (jj-bookmark-track)
  "Track a remote bookmark (b t), the one on the change at point by default: it becomes the local bookmark of that name."
  (jj--bookmark 'jj-bookmark-track "bookmark track" 'track #f))
(define-command (jj-bookmark-untrack)
  "Stop tracking a remote bookmark (b u)."
  (jj--bookmark 'jj-bookmark-untrack "bookmark untrack" 'untrack #f))

;; f f, f a, p p, p c and p d: the host plans each at the view's operation,
;; reads what it would do (the remotes, a push's dry run) and words the
;; question naming them. A fetch, or a push that only adds bookmarks or moves
;; them forward, asks only when the command was not started by a key pressed on
;; this view; any other push always asks. It runs in the background: the
;; outcome is pending here with what started, and the host says how it went.
(define (jj--remote op what on-change)
  (let* ((view (jj--view))
         (change (and on-change (vc-write-target view 'change))))
    (when (and on-change (not change)) (user-error "No change at point"))
    (let ((outcome (vc-write-run view op (if change (list change) '()) '())))
      (if (eq? (vc-outcome-kind outcome) 'pending)
          (message "~a" (vc-outcome-text outcome))
          (jj--said view what outcome)))))
(define-command (jj-git-fetch)
  "Fetch from the remotes jj's configuration names (f f): jj git fetch, in the background, jj's error output in *vc-process*."
  (jj--remote 'jj-fetch "git fetch" #f))
(define-command (jj-git-fetch-all)
  "Fetch from every remote (f a): jj git fetch --all-remotes, in the background."
  (jj--remote 'jj-fetch-all "git fetch" #f))
(define-command (jj-git-push)
  "Push the bookmarks on the change at point (p p) to the remote jj's configuration names, in the background; a bookmark moved backwards or sideways there only after asking."
  (jj--remote 'jj-push "git push" #t))
(define-command (jj-git-push-change)
  "Push the change at point under a bookmark jj names for it (p c): jj git push --change."
  (jj--remote 'jj-push-change "git push" #t))
(define-command (jj-git-push-deleted)
  "Push the deletion of the bookmarks deleted here (p d), after naming them: jj git push --deleted."
  (jj--remote 'jj-push-deleted "git push" #f))

(define jj--commands '(jj-log jj-log-more jj-new jj-edit jj-redo jj-describe jj-squash jj-split
                              jj-abandon jj-rebase jj-undo jj-bookmark-create jj-bookmark-set
                              jj-bookmark-rename jj-bookmark-delete jj-bookmark-forget
                              jj-bookmark-track jj-bookmark-untrack jj-git-fetch jj-git-fetch-all
                              jj-git-push jj-git-push-change jj-git-push-deleted))
(for-each set-command-cooperative! jj--commands)
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort)) jj--commands)
(provide 'worktree-jj)
