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

(for-each set-command-cooperative! '(jj-log jj-log-more))
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort)) '(jj-log jj-log-more))
(provide 'worktree-jj)
