;;; Position pickers share a recursive reader. Candidates use whole-buffer
;;; positions even when narrowed.

(define (position-picker--excerpt-available? origin)
  (let ((buffer (car origin))
        (window (cdr origin)))
    (and (eq? buffer (window-buffer window))
         (or (eq? window (selected-window)) (memq window (window-list)))
         (with-current-buffer buffer (excerpt-source-position)))))

(define (position-picker--check-origin origin)
  ;; The recursive reader can return in a fallback buffer instead of its origin.
  (when (and origin
             (not (and (eq? (car origin) (current-buffer))
                       (eq? (cdr origin) (selected-window))
                       (position-picker--excerpt-available? origin))))
    (user-error "The picker’s excerpt is no longer available")))

(define (position-picker--excerpt-origin)
  (and (excerpt-buffer?)
       (let ((origin (cons (current-buffer) (selected-window))))
         (position-picker--check-origin origin)
         origin)))

(define (position-picker--read prompt choices position options origin #!optional live?)
  (let ((preview (%point-preview)))
    (define (show key)
      ;; Even restoring an old preview must not scroll a window that was reused.
      (when (and (or (not live?) (live?))
                 (or (not origin) (position-picker--excerpt-available? origin)))
        (preview (and key (position key)))))
    (picker-read prompt choices #t
                 `((on-select . ,(lambda (key input) (when key (show key))))
                   (on-exit . ,(lambda (choice) (unless choice (show #f))))
                   ,@options))))

(define (position-picker--line-key lines line width)
  (let ((text (vector-ref lines (- line 1))))
    (and (not (string=? "" (string-trim text)))
         (string-append (string-pad-left (number->string line) width) " " text))))

(define (position-picker--line-table lines count width)
  ;; Walk backward to build the list in source order without reversing it.
  (let ((choices '()))
    (do ((line count (- line 1))) ((zero? line) choices)
      (let ((key (position-picker--line-key lines line width)))
        (when key (set! choices (cons key choices)))))))

(define (position-picker--line-arguments)
  (let* ((origin (position-picker--excerpt-origin))
         (buffer (current-buffer))
         (current (line-number-at-pos))
         (lines (%buffer-lines))
         (count (vector-length lines))
         (width (string-length (number->string count)))
         (default (position-picker--line-key lines current width))
         (line-number (lambda (key) (string->number (substring key 0 width)))))
    (list
     (line-number
      (position-picker--read "Go to line: " (lambda () (position-picker--line-table lines count width))
                             (lambda (key) (%absolute-line-position (line-number key) #f buffer))
                             (if default `((kind . "consult-line") (default . ,default))
                                 '((kind . "consult-line")))
                             origin))
     origin)))

(define-command (consult-line line #!optional origin)
  "Jump to a line chosen by searching its text, with live preview (SPC s s)."
  (interactive (position-picker--line-arguments))
  (position-picker--check-origin origin)
  (evil-set-jump)
  (goto-char (%absolute-line-position line #t))
  (recenter))

(define (position-picker--unique-name choices next name ordinal)
  (if (hash-table-contains? choices name)
      (let loop ((i (max ordinal (hash-table-ref/default next name ordinal))))
        (let ((key (string-append name " <" (number->string i) ">")))
          (cond ((hash-table-contains? choices key) (loop (+ i 1)))
                (else (when (> i ordinal) (hash-table-set! next name (+ i 1))) key))))
      name))

(define (position-picker--imenu-table choices rows count headings?)
  (let ((next (make-string-hash-table)))
    (do ((i 0 (+ i 1))) ((= i count) choices)
      (let* ((row (vector-ref rows i))
             (title (vector-ref row 0))
             (name (if headings?
                       (string-append (make-string (* 2 (- (vector-ref row 1) 1)) #\space) title)
                       title)))
        (hash-table-set! choices (position-picker--unique-name choices next name (+ i 1)) row)))))

(define (position-picker--imenu-arguments rows prompt headings? origin live?)
  (let ((choices (make-string-hash-table))
        (count (vector-length rows)))
    (when (zero? count)
      (user-error (if headings? "No headings found in this buffer" "No definitions found in this buffer")))
    (let ((table (lambda () (position-picker--imenu-table choices rows count headings?)))
          (position (lambda (key) (vector-ref (hash-table-ref choices key) 2)))
          (annotate (if headings? (lambda (key) "heading")
                        (lambda (key) (vector-ref (hash-table-ref choices key) 1)))))
      (list (position (position-picker--read prompt table position
                                             `((kind . "imenu") (annotate . ,annotate))
                                             origin live?))
            origin #f live?))))

(define (position-picker--local-definitions origin live?)
  (position-picker--check-origin origin)
  (if (derived-mode-p 'markdown-mode)
      (position-picker--imenu-arguments (%markdown-heading-facts) "Go to heading: " #t origin live?)
      (position-picker--imenu-arguments (%buffer-definitions) "Go to definition: " #f origin live?)))

(define-command (consult-imenu position #!optional origin resolve live?)
  "Jump to a definition or heading in this buffer, with live preview (SPC s i). Use document symbols when its language server provides them."
  (interactive (symbol--imenu-arguments (position-picker--excerpt-origin)))
  (position-picker--check-origin origin)
  (when (and live? (not (live?))) (user-error "Symbols dropped: the document changed"))
  (when resolve (set! position (or (resolve) (user-error "Symbols dropped: the document changed"))))
  (evil-set-jump)
  (goto-char position)
  (evil-scroll-line-to-top))

(define (project-grep--choose stream pattern)
  (define (read-page)
    (view-stream-next stream 64 4))
  (let pages ((page (read-page)) (before '()) (after '()))
    (let* ((table (make-string-hash-table))
           (rows (vector-ref page 0))
           (more "More matches…") (back "Previous matches…"))
      (when (and (zero? (vector-length rows)) (null? before) (not (vector-ref page 1)))
        (user-error "No matches for ~a" pattern))
      (vector-for-each
       (lambda (r) (hash-table-set! table (vector-ref (vector-ref r 2) 3) r))
       rows)
      (when (or (vector-ref page 1) (pair? after)) (hash-table-set! table more #f))
      (when (pair? before) (hash-table-set! table back #f))
      (let* ((preview (lambda (key input)
                        (let ((r (and key (hash-table-ref/default table key #f))))
                          (%project-grep-preview! stream (and r (vector-ref r 0)) (and r (vector-ref r 1))))))
             (key (picker-read "Match: " table #t `((kind . "grep-match") (defer-history . #t) (order . unfiltered) (on-select . ,preview)))))
        (cond ((equal? key more)
               (preview #f #f)
               (pages (if (pair? after) (car after) (read-page)) (cons page before) (if (pair? after) (cdr after) '())))
              ((equal? key back)
               (preview #f #f)
               (pages (car before) (cdr before) (cons page after)))
              (else (let ((r (hash-table-ref table key)))
                      (%project-grep-visit! stream (vector-ref r 0) (vector-ref r 1))
                      (%record-completion! "grep-match" key))))))))

(define (project-grep--read editable?)
  (let* ((root (%project-searched-root))
         (pattern (read-minibuffer-string (if root (string-append "Find regexp in " (%project-grep-field root) ": ") "Find regexp: ")
                                          #f #f "grep"))
         (stream (view-stream-open (current-buffer)
                                   (if editable? (vector 'project-grep pattern 'editable)
                                       (vector 'project-grep pattern)))))
    (unwind-protect
     (if editable? (%project-grep-edit-results! stream) (project-grep--choose stream pattern))
     (view-stream-close! stream))))

(define-command (project-find-regexp #!optional file line col window record)
  "Search the current project. Preview or visit a match on this page, or choose More matches to continue. To edit results, use project-find-regexp-editable."
  (interactive)
  (if file (%visit-grep-position file line col window record) (%call-with-editor-io-or-defer project-grep--read #f)))

(define-command (project-find-regexp-editable)
  "Search the current project into *Project Grep*. Use C-c C-p there to edit the matching lines."
  (interactive)
  (%call-with-editor-io-or-defer project-grep--read #t))

(add-hook! 'post-command-pulse 'project-find-regexp)
(for-each set-command-cooperative! '(consult-line consult-imenu project-find-regexp project-find-regexp-editable))

(provide 'picker-position)
