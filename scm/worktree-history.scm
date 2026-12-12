;;; Git log and blame. Commands select their display immediately; Git and the
;;; bounded pulls run in the background. The final count describes the complete
;;; page, not a way to name a file, choose a commit, or manufacture a row.
;; Layout can set punctuation, column widths and faces, never row contents.
;; Blame shrinks the author column to the longest issued name, up to this width.
(define (worktree--history-layout) (vector 5 3 2 " " "  " "(" ")" 20))
(define (worktree--history-pull origin kind filter)
  (worktree--with-repo origin 'git
                       (lambda (repo)
                         (worktree--with-stream origin repo kind filter
                                                (lambda (stream)
                                                  (let loop ((count 0))
                                                    (let* ((page (view-stream-next stream 64 4))
                                                           (end (+ count (vector-length (vector-ref page 0)))))
                                                      (if (vector-ref page 1) (loop end)
                                                          (%worktree-publish! origin repo stream end)))))))))
(define (worktree--history-refresh)
  (%git-history-start! (if (eq? (major-mode) 'git-log-mode) 'log 'blame) 'refresh))
(define (worktree--history-open request kind auto?)
  (let ((origin (vector-ref request 0)))
    (worktree--with-repo origin (vector-ref request 1)
                         (lambda (repo)
                           (if (eq? (%worktree-backend repo) 'git)
                               (%git-history-display! origin repo kind)
                               (if auto?
                                   (worktree--with-stream origin repo 'log #f (lambda (stream) (worktree--jj-pull origin repo stream)))
                                   (user-error "This is a jj workspace: use jj log, or SPC g G and l l for its git repository's log")))))) #f)
(define-command (vc-log)
  "Show the Git or Jujutsu log for the current repository."
  (%call-with-editor-io-or-defer worktree--history-open (%git-history-request 'log) 'log #t))
(define-command (git-log)
  "Show HEAD's history one page at a time; + reads more and RET shows a commit."
  (%call-with-editor-io-or-defer worktree--history-open (%git-history-request 'log) 'log #f))
(define-command (git-log-more)
  "Read the next page from the log's original tip, in the background."
  (case (%git-log-state)
    ((reading) (message "Still reading the log"))
    ((end) (message "No more commits"))
    (else (%git-history-start! 'log 'next))) #f)
(define-command (git-blame)
  "Blame the file beside its buffer, including unsaved edits; RET visits a line's commit."
  (%call-with-editor-io-or-defer worktree--history-open (%git-history-request 'blame) 'blame #f))
(for-each set-command-cooperative! '(vc-log git-log git-blame))
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort)) '(vc-log git-log git-log-more git-blame))
;; The native time-machine mode installs its keymap after snapshot restore.
(define-key git-timemachine-mode-map "p" 'git-timemachine-show-previous-revision)
(define-key git-timemachine-mode-map "n" 'git-timemachine-show-next-revision)
(define-key git-timemachine-mode-map "q" 'git-timemachine-quit)

;; Compare only the alternatives issued for the original row. A status rename
;; can have different HEAD/index spellings; neither spelling is an argument.
(define (worktree--compare-pull origin repo stream)
  (let pages ((kind #f) (revision #f))
    (let* ((page (view-stream-next stream 3 4)) (rows (vector-ref page 0)))
      (do ((i 0 (+ i 1))) ((= i (vector-length rows)))
        (let ((row (vector-ref rows i)))
          (set! kind (vector-ref (vector-ref row 2) 0))
          (set! revision (vector-ref row 1))))
      (if (vector-ref page 1) (pages kind revision)
          (%worktree-publish-panes! origin repo stream
                                    (if (eq? kind 'conflict) '#(ours working theirs) '#(snapshot working))
                                    revision 'working)))))
(define (worktree--compare-stream origin repo)
  (worktree--with-stream origin repo 'diff #f
                         (lambda (stream) (worktree--compare-pull origin repo stream))))
(define (worktree--compare-open origin backend)
  (worktree--with-repo origin backend (lambda (repo) (worktree--compare-stream origin repo))))
(define (worktree--compare-row backend action row)
  (let* ((type (car row)) (key (if (eq? action 'default)
                                   (case type ((git-status) 'head) ((jj-current) 'parent)
                                         ((git-unmerged jj-conflict) 'conflict) (else 'revision))
                                   action))
         (choice (assq key (cdr row))))
    (unless choice
      (user-error (case key ((index) "No index entry here; open the side-by-side conflict for an unmerged file")
                        ((conflict) "No working-copy conflict at point")
                        ((parent) "This change has no first parent to compare")
                        (else "No comparison for this file row"))))
    (%call-with-editor-io-or-defer worktree--compare-open (cadr choice) backend)))

;; Capture in the synchronous interactive spec as well as the callable entry:
;; even asking an outer, non-suspending Scheme caller to defer must not give
;; the command a later row, window, or file buffer.
(define-command (git-compare-side-by-side #!optional row)
  "Compare the file at point with the displayed HEAD or revision; show both sides of an unresolved conflict."
  (interactive (list (%git-compare-row)))
  (worktree--compare-row 'git 'default (or row (%git-compare-row))))
(define-command (git-compare-side-by-side-index #!optional row)
  "Compare the Git status file at point with its index entry."
  (interactive (list (%git-compare-row)))
  (worktree--compare-row 'git 'index (or row (%git-compare-row))))
(define-command (git-compare-side-by-side-conflict #!optional row)
  "Open the Git status file at point as a three-pane text conflict."
  (interactive (list (%git-compare-row)))
  (worktree--compare-row 'git 'conflict (or row (%git-compare-row))))
(define-command (jj-compare-side-by-side #!optional row)
  "Compare the file with the first parent of the working copy or the displayed historical change; open conflicts in three panes."
  (interactive (list (%jj-compare-row)))
  (worktree--compare-row 'jj 'default (or row (%jj-compare-row))))
(define-command (jj-compare-side-by-side-conflict #!optional row)
  "Open conflict panes for the jj working-copy file at point."
  (interactive (list (%jj-compare-row)))
  (worktree--compare-row 'jj 'conflict (or row (%jj-compare-row))))

(define (worktree--compare-file request)
  (let ((origin (vector-ref request 0)) (backend (vector-ref request 1)) (has-file? (vector-ref request 2)))
    (if (not backend)
        (%worktree-local-conflict! origin (and (not has-file?) (read-file-name "Compare file: " #t)))
        (worktree--with-repo
         origin backend
         (lambda (repo)
           (unless has-file?
             (%worktree-comparison-answer! origin repo 'file (read-file-name "Compare file: " #t)))
           (unless (vector-ref request 3)
             (%worktree-comparison-answer!
              origin repo 'revision
              (read-minibuffer-string "Compare with revision: "
                                      (if (eq? (%worktree-backend repo) 'git) "HEAD" "first_parent(@)") #f #t)))
           (worktree--compare-stream origin repo))))))
(define-command (diff-file-revision file revision #!optional request)
  "Compare a live local file with its read-only revision."
  (interactive (list #f #f (%worktree-file-comparison 'revision #f #f)))
  (%call-with-editor-io-or-defer worktree--compare-file (or request (%worktree-file-comparison 'revision file revision))))
(define-command (diff-file-index #!optional file request)
  "Compare a live local file with its read-only Git index entry."
  (interactive (list #f (%worktree-file-comparison 'index #f #f)))
  (%call-with-editor-io-or-defer worktree--compare-file (or request (%worktree-file-comparison 'index file #f))))
(define-command (diff-file-conflict #!optional file request)
  "Open a local conflicted file with ours, the live result, and theirs."
  (interactive (list #f (%worktree-file-comparison 'conflict #f #f)))
  (%call-with-editor-io-or-defer worktree--compare-file (or request (%worktree-file-comparison 'conflict file #f))))
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort))
          '(git-compare-side-by-side
            git-compare-side-by-side-index git-compare-side-by-side-conflict
            jj-compare-side-by-side jj-compare-side-by-side-conflict
            diff-file-revision diff-file-index diff-file-conflict))

(provide 'worktree-history)
