;;; snippets.scm --- explicit expansion and the expansion body shared with TAB

(define snippet--fields (regexp "\\$\\{([0-9]+):([^}]*)\\}"))
(define snippet--refs (regexp "\\$([0-9]+)"))
(define snippet--leading (regexp "^[ \t]*"))
(define snippet--cursor (string (integer->char 0)))

(define (snippet--read-fields template)
  (let ((defaults (make-string-hash-table)) (keys '()) (answers (make-string-hash-table)))
    (regexp-replace snippet--fields template
                    (lambda (whole key default)
                      (unless (hash-table-contains? defaults key)
                        (hash-table-set! defaults key default)
                        (set! keys (cons key keys)))
                      ""))
    (for-each
     (lambda (key)
       (let* ((default (hash-table-ref defaults key))
              (answer (read-minibuffer-string (string-append default ": ") "" #f (string-append "snippet " default))))
         (hash-table-set! answers key (if (string=? answer "") default answer))))
     (sort (reverse keys) (lambda (a b) (< (string->number a) (string->number b)))))
    answers))

(define (snippet--render template answers)
  (regexp-replace snippet--refs
                  (regexp-replace snippet--fields template
                                  (lambda (whole key default) (hash-table-ref/default answers key default)))
                  (lambda (whole key) (if (string=? key "0") snippet--cursor (hash-table-ref/default answers key "")))))

(define (snippet--indent-text text start)
  (let* ((bol (max (point-min) (line-beginning-position)))
         (prefix (car (regexp-match snippet--leading (buffer-substring bol start)))))
    (if (string=? prefix "") text (string-replace text "\n" (string-append "\n" prefix)))))

(define (snippet--replace start end text lisp?)
  (let* ((cursor (or (string-contains text snippet--cursor) (string-length text)))
         (before (substring text 0 cursor))
         (text (string-replace text snippet--cursor ""))
         (line (string-count before #\newline))
         (from-end (- (or (string-index text #\newline cursor) (string-length text)) cursor))
         (first (max (point-min) (line-beginning-position)))
         (lines (+ 1 (string-count text #\newline))))
    (replace-region start end (if (and (not lisp?) (> lines 1)) (snippet--indent-text text start) text))
    (when lisp?
      (goto-char first)
      (let loop ((left lines))
        (when (>= (line-beginning-position) (point-min)) (lisp-indent-line))
        (when (> left 1) (forward-line 1) (loop (- left 1)))))
    (goto-char first)
    (forward-line line)
    (goto-char (max (point-min) (line-beginning-position) (- (min (point-max) (line-end-position)) from-end)))
    #t))

(define (snippet--at-origin? buffer window)
  (and (eq? buffer (current-buffer)) (eq? window (selected-window))
       (memq buffer (buffer-list))
       (or (not (excerpt-buffer? buffer)) (excerpt-source-position))))

;; Keep both ends through the reader. A replaced key, a changed view or a
;; cancelled field cannot turn the eventual replacement into an unrelated edit.
(define (snippet--with-target start end read-template)
  (let ((buffer (current-buffer)) (window (selected-window))
        (key (buffer-substring start end)) (lisp? (lisp-dialect))
        (first (copy-marker start)) (last (copy-marker end #t)))
    (dynamic-wind
        (lambda () #f)
        (lambda ()
          (let* ((template (read-template)) (answers (snippet--read-fields template))
                 (a (marker-position first)) (z (marker-position last)))
            (unless (and (snippet--at-origin? buffer window) a z (= z (point))
                         (<= (point-min) a z (point-max))
                         (string=? key (buffer-substring a z)))
              (user-error "The snippet target changed while reading input"))
            (snippet--replace a z (snippet--render template answers) lisp?)))
        (lambda () (set-marker first #f) (set-marker last #f)))))

(define (snippet--expand-key start end template)
  (snippet--with-target start end (lambda () template)))

(define (snippet--template key)
  (let ((found (snippet-definition key)))
    (unless found (user-error "No snippet ~a" key))
    (vector-ref found 0)))

(define (snippet--read-template)
  (let ((keys (snippet-keys)) (buffer (current-buffer)))
    (when (null? keys) (user-error "No snippets for ~a" major-mode))
    (let ((templates (make-string-hash-table)))
      (for-each (lambda (key) (hash-table-set! templates key (snippet-definition key buffer))) keys)
      (vector-ref
       (hash-table-ref templates
                       (completing-read "Snippet: " keys #f #t #f
                                        `((kind . "snippet")
                                          (annotate . ,(lambda (key)
                                                         (let* ((row (hash-table-ref templates key)) (doc (vector-ref row 1)))
                                                           (if (string=? doc "") (car (string-split (vector-ref row 0) #\newline)) doc)))))))
       0))))

(define-command (yas-expand)
  "Expand the snippet key before point (TAB in Insert state)."
  (interactive "*")
  (let ((row (snippet-definition)))
    (unless row (user-error "No snippet key before point"))
    (snippet--expand-key (vector-ref row 0) (vector-ref row 1) (vector-ref row 2)))
  #f)

(define-command (yas-insert-snippet #!optional key)
  "Insert the snippet KEY at point, asking for its fields."
  (interactive "*")
  (snippet--with-target (point) (point) (if key (lambda () (snippet--template key)) snippet--read-template))
  #f)

(for-each set-command-cooperative! '(yas-expand yas-insert-snippet))

(provide 'snippets)
