;;; eldoc: display a bounded, plain-text hover; debounce one signature at point.
;;; Only decoded text and UTF-16 label spans cross the language read boundary.

(define eldoc--fences (regexp "^[ \\t]*(?:```|~~~)[^\\n]*(?:\\n|$)" "gm"))
(define eldoc--trailing (regexp "[^\\S\\n]+$" "gm"))
(define eldoc--blanks (regexp "\\n{3,}"))
(define eldoc--spaces (regexp "\\s+"))
(define eldoc--high-surrogate (regexp "[\\uD800-\\uDBFF]$" ""))
(define (eldoc--cut text n)
  (if (<= (string-length text) n) text
      (string-append (regexp-replace eldoc--high-surrogate (substring text 0 n) "") "…")))

(define (eldoc--hover doc first)
  ;; The separator counts toward the bound. A page of unusable markup need not
  ;; be the last page. Never join, strip fences, or publish a stale partial answer.
  (let pages ((page first) (parts '()) (used 0))
    (when (and page (document-at-point? doc))
      (let ((rows (vector-ref page 1)) (next (vector-ref page 2)))
        (do ((i 0 (+ i 1))) ((or (= i (vector-length rows)) (> used 4096)))
          (let ((s (vector-ref rows i)))
            (set! used (+ used (string-length s) (if (null? parts) 0 2)))
            (set! parts (cons s parts))))
        (if (and next (<= used 4096)) (pages (language-request doc 'next next) parts used)
            (let* ((raw (eldoc--cut (string-join (reverse parts) "\n\n") 4096))
                   (text (string-trim (regexp-replace eldoc--blanks
                                                      (regexp-replace eldoc--trailing (regexp-replace eldoc--fences raw "") "") "\n\n"))))
              (when (string-null? text) (user-error "No documentation here"))
              (%eldoc-echo! 'hover text page)))))))

(define-command (eldoc)
  "Show the documentation at point from the buffer's language server in the echo area. C-g quits."
  (let* ((target (%language-prepare)) (doc (and target (document-ref target))))
    (when doc (eldoc--hover doc (language-request doc 'hover #()))))
  #f)
;; Evil's K on a cold fence is evil-lookup, which calls eldoc before its server is attached.
(for-each (lambda (cmd) (set-command-cooperative! cmd) (put cmd 'captures-picker-target #t)) '(eldoc evil-lookup))

(define (eldoc--parameter-span label parameter)
  (if (not (string? parameter)) parameter
      (let* ((open (or (string-contains label "(") 0))
             (i (string-contains (substring label open) parameter)))
        (and i (vector (+ open i) (+ open i (string-length parameter)))))))

(define (eldoc--signature page)
  ;; Only two wire indexes are of interest, even for thousands of overloads.
  ;; Prefer the active one when present, otherwise the first signature.
  (let* ((rows (vector-ref page 1)) (n (vector-length rows))
         (candidate (and (> n 1) (vector-ref rows 1)))
         (row (and (positive? n)
                   (vector-ref (if (and candidate (equal? (vector-ref candidate 0) (vector-ref page 3)))
                                   candidate (vector-ref rows 0)) 1))))
    (and row
         (let* ((label (vector-ref row 0))
                (parameter (vector-ref row (if (vector-ref row 1) 2 3)))
                (span (eldoc--parameter-span label parameter))
                (s (if span
                       (let ((a (vector-ref span 0)) (z (vector-ref span 1)))
                         (string-append (substring label 0 a) "‹" (substring label a z) "›" (substring label z)))
                       label))
                (text (eldoc--cut (string-trim (regexp-replace eldoc--spaces s " ")) 500)))
           (and (not (string-null? text)) text)))))

(define eldoc--site #f) ; pending or already asked at this exact caret
(define eldoc--task #f)
(define eldoc--last #f) ; (document . page) while a signature owns the echo
(define (eldoc--release!)
  (when eldoc--last (set! eldoc--last #f) (%eldoc-echo! 'release)))
(define (eldoc--cancel!)
  (when eldoc--task
    (%eldoc-timer! #f) (%language-cancel! eldoc--task) (set! eldoc--task #f))
  (set! eldoc--site #f))
(define (eldoc--retired!)
  (when (and eldoc--site (not (document-live? eldoc--site))) (eldoc--cancel!))
  (when (and eldoc--last (not (document-live? (car eldoc--last)))
             (not (%eldoc-same-file? (cdr eldoc--last)))) (eldoc--release!)))

(define (eldoc--ask doc task)
  (when (and (eq? task eldoc--task) (document-at-point? doc) (%eldoc-typing?))
    (let ((page (guard (e ((memq (error-kind e) '(timeout lsp-error user-error)) #f))
                  (language-request doc 'signatureHelp (vector task)))))
      (when (eq? task eldoc--task)
        (set! eldoc--task #f)
        (when (and page (document-at-point? doc) (%eldoc-typing?))
          (let ((text (eldoc--signature page)))
            (cond ((not text) (when (and eldoc--last (%eldoc-echo! 'diagnostic #f page)) (set! eldoc--last #f)))
                  ((%eldoc-echo! 'signature text page) (set! eldoc--last (cons doc page))))))))))

(define (eldoc--after-command refused?)
  (let* ((typing? (and (not refused?) (%eldoc-typing?)))
         (same? (and typing? eldoc--site (document-at-point? eldoc--site))))
    (when eldoc--last
      (if (and typing? (or (document-at-point? (car eldoc--last)) (%eldoc-same-file? (cdr eldoc--last))))
          (%eldoc-echo! 'restore) (eldoc--release!)))
    (unless same?
      (eldoc--cancel!)
      (when typing?
        (let ((doc (%language-document-if-ready (current-buffer))))
          (when (and doc (language-capable? doc 'signatureHelp))
            (let ((task (%language-task)))
              (set! eldoc--task task) (set! eldoc--site doc)
              (%eldoc-timer! (lambda () (eldoc--ask doc task))))))))))
