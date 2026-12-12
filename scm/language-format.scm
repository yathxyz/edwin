;;; Eglot formats only the current fence or one selected excerpt range. The
;;; external format-buffer command owns real-file formatting.
(define (eglot--format region?)
  (let ((list? (excerpt-list-buffer?)))
    (cond ((and list? (not region?))
           (user-error "The server's edit is not applied: format a range in the excerpt, or visit the source to format it"))
          ((not (or list? (excerpt-buffer?)))
           (user-error "LSP fence formatting requires an editable code body; use format-buffer for a file")))
    (when (and region? (eq? (evil-visual-kind) 'block))
      (user-error (if list? "The server's edit is not applied: the selection extends outside one continuous excerpt"
                      "The server's edit is not applied: select one continuous range of code to format")))
    (check-buffer-writable!)
    (when (and region? (not list?) (not (evil-visual-state?))
               (not (and (region-active?) (not (= (point) (mark))))))
      (user-error "The server's edit is not applied: select one continuous range of code to format"))
    (%call-with-editor-io-or-defer eglot--run-format region? (capture-buffer-edit-target) (point)
                                   (and region? (%language-selection-check)))))

(define (eglot--run-format region? origin caret check!)
  (unless (and (buffer-edit-target-live? origin) (= (point) caret))
    (user-error "The server's edit is not applied: its excerpt, source, point or window changed"))
  (when check! (check!))
  (let* ((target (%language-prepare)) (doc (and target (document-ref target))))
    (when check! (check!))
    (let ((page (and doc (language-request doc (if region? 'rangeFormatting 'formatting) (if check! (vector check!) #())))))
      (unless page (user-error "The server's edit is not applied: its excerpt, source, point, window or document version changed"))
      (when check! (check!))
      (let* ((row (vector-ref (vector-ref page 1) 0))
             (result (document-edits-apply! (vector-ref row 0) (vector-ref row 1))))
        (after-buffer-edit!
         (lambda ()
           (when (and region? (evil-visual-state?)) (evil-exit-visual-state))
           (message (cond ((zero? (vector-ref result 0)) "No formatting changes")
                          ((eq? (vector-ref row 2) 'excerpt) "Formatted excerpt; source not saved")
                          (else "Formatted fence code; note not saved"))))))))
  #f)

(define-command (eglot-format-region)
  "Ask the fence's language server to format just the selected code."
  (eglot--format #t))
(define-command (eglot-format-buffer)
  "Ask the fence's language server to format its logical body, not the Markdown file."
  (eglot--format #f))
(for-each set-command-cooperative! '(eglot-format-region eglot-format-buffer))
