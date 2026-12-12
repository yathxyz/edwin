;;; Workspace writing commands. The host checks plans and issues server-edit receipts.

(define (workspace--document site)
  (when (vector-ref site 4) (yield-editor-input))
  ((vector-ref site 0))
  (if (vector-ref site 2) (%workspace-starting-document)
      (let ((target (%language-prepare)))
        (or (and target (document-ref target)) (user-error "The source, point or window changed")))))

(define (workspace--read-name)
  (let* ((site (%workspace-capture 'rename)) (old (vector-ref site 1))
         (doc (workspace--document site))
         (prompt (if (string-null? old) "Rename to: " (string-append "Rename " old " to: "))))
    (list (read-minibuffer-string prompt old #f #t) doc)))

(define (workspace--count result scope)
  (let ((n (vector-ref result 0)) (files (vector-ref result 1)))
    (format #f "~a edit~a in ~a" n (if (= n 1) "" "s")
            (if (string=? scope "files")
                (format #f "~a file~a" files (if (= files 1) "" "s"))
                (string-append "this " scope)))))

(define (workspace--apply plan)
  (document-edits-apply! (vector-ref plan 0) (vector-ref plan 1)))

(define (workspace--rename name doc site)
  (let ((doc (or doc (workspace--document site))))
    (unless (document-at-point? doc) (user-error "The source, point or window changed"))
    (let ((page (language-request doc 'rename (vector name))))
      (when page
        (let* ((row (vector-ref (vector-ref page 1) 0)) (result (workspace--apply row)))
          (after-buffer-edit!
           (lambda ()
             (if (zero? (vector-ref result 0))
                 (message "Nothing to rename: the server's edit changes nothing")
                 (message "Renamed to ~a: ~a, not saved" (vector-ref row 3)
                          (workspace--count result (vector-ref row 2))))))))))
  #f)

(define-command (eglot-rename newname . origin)
  "Rename the identifier at point to NEWNAME. Each target must be synced and unchanged. In a code fence only that fence can be edited. Undo in any affected buffer undoes the whole rename; nothing is saved."
  (interactive (workspace--read-name))
  (let ((name (if (string? newname) (string-trim newname) "")))
    (when (string-null? name) (user-error "No new name given"))
    (%call-with-editor-io-or-defer workspace--rename name (and (pair? origin) (car origin))
                                   (and (null? origin) (%workspace-capture 'rename)))))
(set-command-cooperative! 'eglot-rename)

;; Only a decoded row from this reply can be redeemed. Scheme chooses which
;; kinds to show, its preferred/default ordering and the labels in the reader.
(define (workspace--pick-action preferred rest n only)
  (cond ((zero? n) (if only (user-error "No ~a code actions here" only)
                       (user-error "No code actions here")))
        ((and only (= n 1)) (car (if (pair? preferred) preferred rest)))
        (else
         (let ((used (make-string-hash-table)) (choices (make-string-hash-table))
               (keys (make-vector n)))
           (let loop ((i 0) (rows (append (reverse preferred) (reverse rest))))
             (unless (null? rows)
               (when (and (> i 0) (zero? (modulo i 16))) (yield-editor-input))
               (let* ((row (car rows)) (key (symbol--workspace-label used (vector-ref row 0))))
                 (vector-set! keys i key) (hash-table-set! choices key row)
                 (loop (+ i 1) (cdr rows)))))
           (hash-table-ref choices
                           (picker-read "Code action: " keys #t
                                        `((kind . "eglot-code-action") (order . source)
                                          (annotate . ,(lambda (key) (vector-ref (hash-table-ref choices key) 1))))))))))

(define (workspace--perform row)
  (let* ((chosen (%workspace-select-action row)) (title (vector-ref chosen 0))
         (scope (vector-ref chosen 1)) (plan (vector-ref chosen 2))
         (result (if plan (workspace--apply plan) (vector-ref chosen 3))) (cmd (vector-ref chosen 4))
         (changed (and result (positive? (vector-ref result 0)))))
    (after-buffer-edit!
     (lambda ()
       (message "~a: ~a~a" title
                (cond ((or result cmd)
                       (string-join (append (if result (list (if changed (workspace--count result scope)
                                                                 "its edit changes nothing")) '())
                                            (if cmd (list (string-append cmd " run")) '())) "; "))
                      (else "nothing done"))
                (if changed ", not saved" ""))))))

(define (workspace--actions site only)
  (let* ((doc (workspace--document site))
         (check! (or (vector-ref site 3) (%language-selection-check))))
    (let pages ((page (language-request doc 'codeAction (if only (vector check! only) (vector check!))))
                (preferred '()) (rest '()) (n 0))
      (when page
        (let ((rows (vector-ref page 1)) (more (vector-ref page 2)))
          (do ((i 0 (+ i 1))) ((or (= i (vector-length rows)) (= n 500)))
            (let* ((row (vector-ref rows i)) (kind (vector-ref row 1)))
              (when (or (not only) (string=? only kind) (string-prefix? (string-append only ".") kind))
                (set! n (+ n 1))
                (if (vector-ref row 2) (set! preferred (cons row preferred)) (set! rest (cons row rest))))))
          (if (and more (< n 500)) (pages (language-request doc 'next more) preferred rest n)
              (workspace--perform (workspace--pick-action preferred rest n only)))))))
  #f)

(define (workspace--actions-command only)
  (%call-with-editor-io-or-defer workspace--actions (%workspace-capture 'codeAction) only))

(define-command (eglot-code-actions)
  "Choose a code action for point or the region. All files in the server's edit are checked before any changes. Server commands require confirmation and are never run from an excerpt."
  (workspace--actions-command #f))
(define-command (eglot-code-action-quickfix)
  "Apply the only quick fix or choose one of several."
  (workspace--actions-command "quickfix"))
(define-command (eglot-code-action-organize-imports)
  "Request the language server's organize-imports action explicitly."
  (workspace--actions-command "source.organizeImports"))
(for-each set-command-cooperative! '(eglot-code-actions eglot-code-action-quickfix eglot-code-action-organize-imports))
