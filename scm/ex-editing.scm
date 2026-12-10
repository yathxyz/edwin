;;; Ex line addresses and global editing policy.

(define (ex--char text i)
  (and (< i (string-length text)) (string-ref text i)))

(define (ex--digits-end text i)
  (let scan ((i i))
    (let ((c (ex--char text i)))
      (if (and c (char<=? #\0 c #\9)) (scan (+ i 1)) i))))

(define (ex--last-line low high)
  ;; A final LF terminates a line; it does not add another addressable line.
  (line-number-at-pos (max low (- high 1))))

(define (ex--offsets text i line)
  (let ((c (ex--char text i)))
    (if (memv c '(#\+ #\-))
        (let* ((first (+ i 1)) (end (ex--digits-end text first))
               (count (if (= first end) 1 (string->number (substring text first end)))))
          (ex--offsets text end ((if (eqv? c #\+) + -) line count)))
        (vector line i))))

(define (ex--address-regexp text i delimiter)
  ;; An unterminated regexp consumes the rest of the address. Only escapes
  ;; of this address's delimiter are removed; the Vim compiler gets the rest.
  (let scan ((i i) (start i) (pieces '()))
    (let ((c (ex--char text i)))
      (cond ((or (not c) (eqv? c delimiter))
             (let ((tail (substring text start i)))
               (values (if (null? pieces) tail (string-join (reverse (cons tail pieces)) ""))
                       (if c (+ i 1) i))))
            ((and (eqv? c #\\) (eqv? (ex--char text (+ i 1)) delimiter))
             (scan (+ i 2) (+ i 2) (cons (substring text (+ i 1) (+ i 2))
                                         (cons (substring text start i) pieces))))
            (else (scan (+ i 1) start pieces))))))

(define (ex--search-time-left expires)
  (let ((ms (- expires (performance-now))))
    (when (<= ms 0) (signal 'search-timeout "Search timed out"))
    ms))

(define (ex--first-match iterator expires)
  (let scan ()
    (let* ((batch (search-next iterator 1 (ex--search-time-left expires)))
           (rows (vector-ref batch 1)))
      (cond ((positive? (vector-length rows)) (vector-ref (vector-ref rows 0) 0))
            ((eq? (vector-ref batch 0) 'done) #f)
            (else (yield-editor-input) (scan))))))

(define (ex--regexp-line regexp line dir)
  (let* ((pattern (search-compile regexp 'vim evil-ex-search-case))
         (low (point-min)) (high (point-max))
         (last (ex--last-line low high))
         (after-last (%absolute-line-position (+ last 1)))
         (last-gap (if (> after-last (%absolute-line-position last)) (min high (- after-last 1)) high))
         (base (max 1 line))
         (start (%absolute-line-position base))
         (next (%absolute-line-position (+ base 1)))
         (forward? (positive? dir))
         (from (if forward? (if (> next start) (max low next) (+ high 1)) (min last-gap (- start 1))))
         (wrap (if forward? low last-gap))
         (origin (point))
         (expires (+ (performance-now) 500)))
    (define (find at)
      (and (<= low at last-gap)
           (let ((iterator (search-open pattern low high at dir)))
             (unwind-protect
              (let ((hit (ex--first-match iterator expires)))
                (unless (and (= origin (point)) (search-valid? iterator))
                  (signal 'search-stale "Ex address target changed"))
                (and hit (<= hit last-gap) (line-number-at-pos hit)))
              (search-close! iterator)))))
    (or (find from) (find wrap) (user-error "E486: Pattern not found: ~a" regexp))))

(define (ex--address text i current)
  (let ((c (ex--char text i)))
    (cond
     ((and c (char<=? #\0 c #\9))
      (let ((end (ex--digits-end text (+ i 1))))
        (ex--offsets text end (string->number (substring text i end)))))
     ((eqv? c #\.) (ex--offsets text (+ i 1) current))
     ((eqv? c #\$) (ex--offsets text (+ i 1) (ex--last-line (point-min) (point-max))))
     ((eqv? c #\')
      (let* ((mark (ex--char text (+ i 1))) (pos (and mark (evil-get-marker mark))))
        (unless pos (user-error "E20: Mark not set"))
        (ex--offsets text (+ i 2) (line-number-at-pos pos #t))))
     ((memv c '(#\/ #\?))
      (let-values (((regexp end) (ex--address-regexp text (+ i 1) c)))
        (ex--offsets text end
                     (ex--regexp-line (if (string-null? regexp) (or (vector-ref (evil-search-state) 0) "") regexp)
                                      current (if (eqv? c #\/) 1 -1)))))
     ((memv c '(#\+ #\-)) (ex--offsets text i current))
     (else #f))))

(define (ex-parse-range text)
  "Return #(LINES INDEX) for the Ex address prefix, without moving point."
  (let skip ((i 0))
    (let ((c (ex--char text i)))
      (cond
       ((memv c '(#\space #\:)) (skip (+ i 1)))
       ((eqv? c #\%)
        (vector (vector (line-number-at-pos (point-min)) (ex--last-line (point-min) (point-max))) (+ i 1)))
       (else
        (let* ((current (line-number-at-pos)) (first (ex--address text i current)))
          (if (not first) (vector #f i)
              (let* ((line (vector-ref first 0)) (end (vector-ref first 1)) (sep (ex--char text end)))
                (if (memv sep '(#\, #\;))
                    (let* ((base (if (eqv? sep #\;) line current))
                           (second (ex--address text (+ end 1) base)))
                      (if second (vector (vector line (vector-ref second 0)) (vector-ref second 1))
                          (vector (vector line base) (+ end 1))))
                    (vector (vector line line) end))))))))))

(define (ex-check-lines lines)
  "Sort the Ex line endpoints and reject an inaccessible range."
  (let* ((a (vector-ref lines 0)) (b (vector-ref lines 1))
         (low (point-min)) (first (min a b)) (last (max a b)))
    (unless (and (>= first (if (buffer-narrowed?) (line-number-at-pos low) 0))
                 (<= last (ex--last-line low (point-max))))
      (user-error "E16: Invalid range"))
    (if (and (<= a b) (> a 0)) lines (vector (max 1 first) (max 1 last)))))

(define (evil-ex-address-line text)
  "Resolve an Ex line address from point, or return #f if there is no address."
  (let ((address (and (string? text) (ex--address (string-trim text) 0 (line-number-at-pos)))))
    (and address (vector-ref address 0))))

;; Collect line starts from one revision. The matcher gives each line its own
;; anchors and lookaround; only Scheme decides whether the row is a target.
(define (ex--global-targets pattern beg end invert?)
  (let ((pin (search-open pattern beg end beg 1))
        (origin (point)) (expires (+ (performance-now) 500)))
    (define (check-owner!)
      (unless (and (= origin (point)) (search-valid? pin))
        (signal 'search-stale "Ex global target changed")))
    (unwind-protect
     (let scan ((start beg) (targets '()))
       (let* ((batch (search-line-batch pin start 256 (ex--search-time-left expires)))
              (next (vector-ref batch 0)) (rows (vector-ref batch 1))
              (targets (let add ((i 0) (acc targets))
                         (if (= i (vector-length rows)) acc
                             (let ((row (vector-ref rows i)))
                               (add (+ i 1) (if (eq? (not (vector-ref row 1)) invert?)
                                                (cons (vector-ref row 0) acc) acc)))))))
         (check-owner!)
         (if next (begin (yield-editor-input) (scan next targets)) targets)))
     (search-close! pin))))

;; Interactive Ex starts a separate Scheme thread for each command. Keep the
;; collector for that replay scope, not as a dynamic parameter of one thread.
(define ex--output
  (let ((output #f))
    (case-lambda
     (() output)
     ((current thunk)
      (let ((saved output))
        (unwind-protect (begin (set! output current) (thunk))
                        (set! output saved)))))))

(define (ex--line-end-after start)
  (let ((next (%absolute-line-position (+ 1 (line-number-at-pos start)))))
    (if (> next start) (min next (point-max)) (point-max))))

(define (ex--printed-line start stop)
  (buffer-substring start (if (and (> stop start) (eqv? (char-before stop) #\newline)) (- stop 1) stop)))

(define (ex--publish-lines lines)
  (let ((output (ex--output)))
    (if output (vector-set! output 0 (append lines (vector-ref output 0)))
        (after-buffer-edit! (lambda () (message "~a" (string-join (reverse lines) "\n")))))))

(define (ex--run-global targets command binding)
  (let ((markers '())
        (run (if (eq? binding 'evil-delete)
                 (lambda (start) (evil-delete start (ex--line-end-after start) 'line #f))
                 (lambda (start) (evil-ex-execute command)))))
    (unwind-protect
     (begin
       ;; Target the original first character, not a copy inserted at its gap.
       (for-each (lambda (start) (set! markers (cons (copy-marker start #t) markers))) targets)
       (let replay ((left markers) (slice (+ (performance-now) 4)))
         (unless (null? left)
           (let ((mark (car left)))
             (unless (marker-deleted? mark)
               (let ((start (marker-position mark)))
                 (goto-char start)
                 (run start))))
           (cond ((null? (cdr left)) #f)
                 ((>= (performance-now) slice)
                  (yield-editor-input)
                  (replay (cdr left) (+ (performance-now) 4)))
                 (else (replay (cdr left) slice))))))
     (for-each (lambda (mark) (set-marker mark #f)) markers))))

(define (ex--physical-end-line)
  (line-number-at-pos (+ (buffer-size #f #t) 1) #t))

(define (ex--replay-global targets command binding)
  (let* ((outer (ex--output)) (output (or outer (vector '())))
         (before (and (not outer) (ex--physical-end-line))))
    (ex--output output
                (lambda () (call-with-buffer-edit-plan! (lambda () (ex--run-global targets command binding)))))
    (unless outer
      (let ((printed (vector-ref output 0)))
        (if (pair? printed) (ex--publish-lines printed)
            (let ((removed (- before (ex--physical-end-line))))
              (when (> removed 2)
                (after-buffer-edit! (lambda () (message "~a fewer lines" removed))))))))))

(define (ex--global beg end invert?)
  (let* ((parsed (evil-ex-delimited-arguments (or (evil-ex-argument) "") 1))
         (regexp (vector-ref parsed 0))
         (text (if (and regexp (not (string-null? regexp))) regexp (vector-ref (evil-search-state) 0)))
         (suffix (string-trim (vector-ref parsed 1)))
         (command (if (string-null? suffix) "p" suffix))
         (low (max beg (point-min))) (high (min end (point-max)))
         (binding (evil-ex-command command)))
    (unless text (user-error "E35: No previous regular expression"))
    (unless (eq? binding 'evil-ex-print) (check-buffer-writable! #t))
    (let ((pattern (search-compile text 'vim evil-ex-search-case)))
      (evil-search-state text 1)
      (let ((targets (if (or (< low high) (zero? (buffer-size #f #t)))
                         (ex--global-targets pattern low high (or invert? (evil-ex-bang?))) '())))
        (when (null? targets) (user-error "E486: Pattern not found: ~a" text))
        (if (eq? binding 'evil-ex-print)
            (begin
              (goto-char (car targets))
              (ex--publish-lines (map (lambda (start) (ex--printed-line start (ex--line-end-after start))) targets)))
            (ex--replay-global targets command binding)))))
  #f)

(define-command (evil-ex-global beg end)
  "Run an Ex command on every line that matches: :g/PATTERN/COMMAND. :g! inverts the match."
  (interactive "<%>")
  (ex--global beg end #f))

(define-command (evil-ex-vglobal beg end)
  "Run an Ex command on every line that does not match: :v/PATTERN/COMMAND."
  (interactive "<%>")
  (ex--global beg end #t))

(define-command (evil-ex-print beg end)
  "Show the lines in the echo area (:p)."
  (interactive "<L>")
  (let* ((start (max beg (point-min))) (stop (min end (point-max)))
         (text (ex--printed-line start stop))
         (output (ex--output)))
    (if output (vector-set! output 0 (cons text (vector-ref output 0))) (message "~a" text)))
  #f)

(for-each (lambda (cmd) (put cmd 'ex-project #t) (put cmd 'checked-edit-replay #t))
          '(evil-ex-global evil-ex-vglobal evil-ex-print))
(for-each (lambda (cmd)
            (set-command-cooperative! cmd)
            (put cmd 'input-at-origin #t)
            (put cmd 'list-search-display #t)
            (put cmd 'evil-repeat 'abort))
          '(evil-ex-global evil-ex-vglobal))

;; Only buffer-local commands can run against a private replay draft.
(for-each (lambda (cmd) (when (bound? cmd) (put cmd 'checked-edit-replay #t)))
          (list 'evil-ex-normal 'evil-ex-substitute 'evil-ex-repeat-substitute 'evil-ex-sort
                'evil-ex-move 'evil-ex-copy 'evil-ex-join 'evil-ex-put 'evil-delete 'evil-delete-line 'evil-yank
                'evil-delete-char 'evil-delete-backward-char 'self-insert-command 'evil-normal-state
                'evil-force-normal-state 'evil-insert 'evil-append 'evil-insert-line 'evil-append-line
                'evil-open-below 'evil-open-above 'evil-replace-char 'evil-change 'evil-change-line
                'forward-char 'backward-char 'forward-line 'beginning-of-line 'end-of-line
                'evil-forward-char 'evil-backward-char 'evil-next-line 'evil-previous-line
                'evil-next-visual-line 'evil-previous-visual-line 'evil-first-non-blank
                'evil-beginning-of-line 'evil-end-of-line 'evil-forward-word-begin 'evil-forward-word-end
                'evil-backward-word-begin 'evil-backward-word-end))
