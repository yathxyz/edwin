;;; Git log and blame. Commands select their display immediately; Git and the
;;; bounded pulls run in the background. The final count describes the complete
;;; page, not a way to name a file, choose a commit, or manufacture a row.
;; Layout can set punctuation, column widths and faces, never row contents.
(define (worktree--history-width kind rows width)
  (if (eq? kind 'log) 0
      (let loop ((i 0) (w width))
        (if (or (= w 20) (= i (vector-length rows))) w
            (loop (+ i 1) (max w (min 20 (string-length (vector-ref (vector-ref (vector-ref rows i) 2) 0)))))))))
(define (worktree--history-layout width) (vector 5 3 2 " " "  " "(" ")" width))
(define (worktree--history-pull origin kind filter)
  (worktree--with-repo origin 'git
                       (lambda (repo)
                         (worktree--with-stream origin repo kind filter
                                                (lambda (stream)
                                                  (let loop ((count 0) (width 0))
                                                    (let* ((page (view-stream-next stream 64 4))
                                                           (rows (vector-ref page 0)) (end (+ count (vector-length rows)))
                                                           (w (worktree--history-width kind rows width)))
                                                      (if (vector-ref page 1) (loop end w)
                                                          (%worktree-publish! origin repo stream end (worktree--history-layout w))))))))))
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
(provide 'worktree-history)
