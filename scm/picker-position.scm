;;; Position pickers share a recursive reader; only the selected destination is
;;; passed to the command. Candidates use whole-buffer positions even when narrowed.

(define (position-picker--read prompt choices position options)
  (let ((preview (%point-preview)))
    (picker-read prompt choices #t
                 `((on-select . ,(lambda (key input) (when key (preview (position key)))))
                   (on-exit . ,(lambda (choice) (unless choice (preview #f))))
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
  (let* ((buffer (current-buffer))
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
                                 '((kind . "consult-line"))))))))

(define-command (consult-line line)
  "Jump to a line chosen by searching its text, with live preview (SPC s s)."
  (interactive (position-picker--line-arguments))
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

(define (position-picker--imenu-arguments rows prompt headings?)
  (let ((choices (make-string-hash-table))
        (count (vector-length rows)))
    (when (zero? count)
      (user-error (if headings? "No headings found in this buffer" "No definitions found in this buffer")))
    (let ((table (lambda () (position-picker--imenu-table choices rows count headings?)))
          (position (lambda (key) (vector-ref (hash-table-ref choices key) 2)))
          (annotate (if headings? (lambda (key) "heading")
                        (lambda (key) (vector-ref (hash-table-ref choices key) 1)))))
      (list (position (position-picker--read prompt table position
                                             `((kind . "imenu") (annotate . ,annotate))))))))

(define (position-picker--read-definition)
  (let ((symbols (%lsp-document-symbols)))
    (cond (symbols (position-picker--imenu-arguments symbols "Go to symbol: " #f))
          ((derived-mode-p 'markdown-mode)
           (position-picker--imenu-arguments (%markdown-heading-facts) "Go to heading: " #t))
          (else (position-picker--imenu-arguments (%buffer-definitions) "Go to definition: " #f)))))

(define-command (consult-imenu position)
  "Jump to a definition or heading in this buffer, with live preview (SPC s i). Use document symbols when its language server provides them."
  (interactive (position-picker--read-definition))
  (evil-set-jump)
  (goto-char position)
  (evil-scroll-line-to-top))

(for-each set-command-cooperative! '(consult-line consult-imenu))

(provide 'picker-position)
