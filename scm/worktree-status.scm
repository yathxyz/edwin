;; Releasing by the issued origin matters: a redefined primitive can return
;; somebody else's live stream. Never read or close the substitute.
(define (worktree--with-repo origin backend consumer)
  (unwind-protect
   (consumer (%worktree-receipt origin (worktree-open origin backend)))
   (%worktree-release-origin! origin)))
(define (worktree--with-stream origin repo kind filter consumer)
  (consumer (%worktree-receipt origin repo (worktree-snapshot repo kind filter))))

;;; Git status presentation. Each issued record contains its semantic fields
;;; in order. A layout alternates #(punctuation face) and field faces; it has
;;; no slot for a path, patch, commit, or replacement field value.
;; Padding is content-free and bounded by the heading columns below. The
;; plan vectors themselves remain fresh for row-local face customization.
(define worktree--status-spaces
  (let ((spaces (make-vector 11)))
    (do ((i 0 (+ i 1))) ((= i 11) spaces)
      (vector-set! spaces i (make-string i #\space)))))
(define (worktree--status-pad n) (vector (vector-ref worktree--status-spaces (max 0 n)) 0))
(define (worktree--status-layout row)
  (let* ((d (vector-ref row 2)) (kind (vector-ref d 0))
         (empty '#("" 0)) (space '#(" " 0))
         (pieces
          (case kind
            ((space) (vector empty))
            ((branch detached upstream gone)
             (vector empty 2 (worktree--status-pad (- 10 (string-length (vector-ref d 1))))
                     (case kind ((branch) 3) ((detached) 5) (else 4)) space (if (eq? kind 'gone) 2 0) empty))
            ((section stash-section) '#(#("" 0) 1 #(" (" 1) 1 #(")" 1)))
            ((title) (vector empty 1 empty))
            ((operation) (vector empty 1 empty 0 empty))
            ((step) (vector empty 0 empty 5 empty 0 empty))
            ((file)
             (let* ((n (string-length (vector-ref d 1))) (gap (worktree--status-pad (if (zero? n) 0 (max 1 (- 11 n))))))
               (if (= (vector-length d) 3) (vector empty 2 gap 0 empty)
                   (vector empty 2 gap 0 empty 0 empty 0 empty))))
            ((commit) (vector empty 5 space 0 empty))
            ((note) '#(#("(" 2) 2 #(")" 2)))
            ((remaining) '#(#("(" 2) 2 #(" " 2) 2 #(")" 2)))
            ((unavailable) '#(#("" 0) 1 #(" (" 0) 2 #(")" 2)))
            ((mark) (vector empty 5 (worktree--status-pad (- 6 (string-length (vector-ref d 1)))) 2 '#(":" 2) 2
                            (if (string=? "" (vector-ref d 4)) empty space) 0 empty))
            (else (user-error "Unrecognized Git status record")))))
    (vector (vector-ref row 0) (vector-ref row 1) pieces (or (eq? kind 'file) (eq? kind 'stash-section)))))

(define (worktree--status-pull origin repo stream)
  (let loop ((pages '()))
    (let* ((page (view-stream-next stream 32 4)) (chunk (vector-map worktree--status-layout (vector-ref page 0)))
           (all (cons chunk pages)))
      (cond ((vector-ref page 1) (loop all))
            ((null? pages) (%worktree-publish! origin repo stream chunk))
            (else (%worktree-publish! origin repo stream (apply vector-append (reverse all))))))))
(define (worktree--open-status origin backend filter source)
  ;; A killed origin cannot publish, including a refresh finishing after q.
  (guard (e ((not (memq source (buffer-list))) #f))
    (worktree--with-repo origin backend
                         (lambda (repo)
                           (worktree--with-stream origin repo 'status filter
                                                  (lambda (stream)
                                                    (if (eq? (%worktree-backend repo) 'jj) (worktree--jj-pull origin repo stream)
                                                        (worktree--status-pull origin repo stream))))))) #f)
(define (worktree--status backend filter)
  (%call-with-editor-io-or-defer worktree--open-status (%worktree-origin backend 'status filter) backend filter (current-buffer)))
(define-command (vc-status)
  "Show Git status, or a jj workspace's log."
  (worktree--status 'auto '#(display)))
(define-command (git-status)
  "Show Git status even in a colocated jj workspace, keeping folds and point."
  (worktree--status 'git '#(display)))
(define-command (git-status-more)
  "Read the next page of changed files and keep previously displayed files."
  (worktree--status 'git '#(more)))
(define-command (git-status-refresh)
  "Read this status or history view again, keeping folds and point."
  (case (major-mode)
    ((git-status-mode) (worktree--status 'git '#(display)))
    ((jj-log-mode) (jj-log))
    ((git-log-mode git-blame-mode) (worktree--history-refresh))
    (else (%call-with-editor-io-or-defer %worktree-refresh-other))))
(for-each (lambda (c) (set-command-cooperative! c) (put c 'evil-repeat 'abort))
          '(vc-status git-status git-status-more git-status-refresh))
(evil-define-key 'motion 'git-status-mode "+" 'git-status-more)

;; The request captures the row and any Visual selection synchronously.
;; Do not retry a refused hunk as a whole-file operation.
(define (worktree--index-edit request op)
  (if (not request)
      (message (if (eq? op 'stage) "Nothing to stage here" "Nothing to unstage here"))
      (let ((target (vector-ref request 1)))
        (case (vector-ref request 0)
          ((hunk)
           (let ((consent (%worktree-confirm-apply! target op)))
             (when consent (worktree-apply! target (vector op) consent))))
          ((files)
           (unless (%git-apply-files! target op) (message (if (eq? op 'stage) "Already staged" "Not staged"))))
          (else (user-error "Invalid status selection"))))) #f)
(define-command (git-status-stage)
  "Stage the file or section at point. For a hunk or its selected lines, confirm the index edit."
  (%call-with-editor-io-or-defer worktree--index-edit (%git-index-request 'stage) 'stage))
(define-command (git-status-unstage)
  "Unstage the file or section at point. For a hunk or its selected lines, confirm the index edit."
  (%call-with-editor-io-or-defer worktree--index-edit (%git-index-request 'unstage) 'unstage))
(for-each (lambda (c) (put c 'evil-repeat 'abort)) '(git-status-stage git-status-unstage))
(provide 'worktree-status)
