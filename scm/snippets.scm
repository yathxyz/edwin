;;; snippets.scm --- explicit expansion and the expansion body shared with TAB

(define snippet--fields (regexp "\\$\\{([0-9]+):([^}]*)\\}"))
(define snippet--refs (regexp "\\$([0-9]+)"))
(define snippet--leading (regexp "^[ \t]*"))
(define snippet--cursor (string (integer->char 0)))

(define (snippet--read-fields template validate!)
  (let ((defaults (make-string-hash-table)) (keys '()) (answers (make-string-hash-table)))
    (regexp-replace snippet--fields template
                    (lambda (whole key default)
                      (unless (hash-table-contains? defaults key)
                        (hash-table-set! defaults key default)
                        (set! keys (cons key keys)))
                      ""))
    (for-each
     (lambda (key)
       (validate!)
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

(define (snippet--indent-text text bol start)
  (let ((prefix (car (regexp-match snippet--leading (buffer-substring bol start)))))
    (if (string=? prefix "") text (string-replace text "\n" (string-append "\n" prefix)))))

(define (snippet--replace start end text lisp?)
  (let* ((first (max (point-min) (line-beginning-position)))
         (text (if (and (not lisp?) (string-search-forward "\n" text 0))
                   (snippet--indent-text text first start)
                   text))
         (cursor (string-contains text snippet--cursor))
         (text (if cursor (string-replace text snippet--cursor "") text))
         (at (+ start (or cursor (string-length text)))))
    (replace-region start end text)
    (if lisp?
        ;; Track $0 through indentation, not relative to the line's end:
        ;; the line can also contain text outside the replacement.
        (let ((marker (copy-marker at #t)))
          (dynamic-wind
              (lambda () #f)
              (lambda ()
                (goto-char first)
                (let loop ((from 0))
                  (when (>= (line-beginning-position) (point-min)) (lisp-indent-line))
                  (let ((next (string-search-forward "\n" text from)))
                    (when next (forward-line 1) (loop (+ next 1)))))
                (goto-char (marker-position marker)))
              (lambda () (set-marker marker #f))))
        (goto-char at))
    #t))

(define (snippet--with-target start end read-template)
  (let* ((buffer (current-buffer)) (window (selected-window)) (displayed (window-buffer window))
         (key (buffer-substring start end)) (lisp? (lisp-dialect)) (excerpt? (excerpt-buffer? buffer))
         ;; A fence command pins its occurrence and version. Keep its logical
         ;; offsets; ordinary buffers use markers to follow unrelated edits.
         (first (and (not excerpt?) (copy-marker start)))
         (last (and (not excerpt?) (copy-marker end #t))))
    (define (validate!)
      (let ((a (if first (marker-position first) start)) (z (if last (marker-position last) end)))
        (unless (and (eq? buffer (current-buffer)) (eq? window (selected-window))
                     (eq? displayed (window-buffer window))
                     ;; A private inline fence is not in the live buffer list.
                     (if excerpt? (excerpt-source-position) (memq buffer (buffer-list)))
                     a z (= z (point)) (<= (point-min) a z (point-max))
                     (string=? key (buffer-substring a z)))
          (user-error "The snippet target changed while reading input"))
        (set! start a)
        (set! end z)))
    (dynamic-wind
        (lambda () #f)
        (lambda ()
          (let* ((template (read-template)) (answers (snippet--read-fields template validate!))
                 (text (snippet--render template answers)))
            (validate!)
            (snippet--replace start end text lisp?)))
        (lambda () (when first (set-marker first #f) (set-marker last #f))))))

(define (snippet--expand-key start end template)
  (snippet--with-target start end (lambda () template)))

(define (snippet--template key)
  (let ((found (snippet-definition key)))
    (unless found (user-error "No snippet ~a" key))
    (vector-ref found 0)))

(define (snippet--read-template)
  (let ((keys (snippet-keys)) (buffer (current-buffer)))
    (when (null? keys) (user-error "No snippets for ~a" (major-mode)))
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
