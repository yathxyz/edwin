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
          (ex--offsets text end (and line ((if (eqv? c #\+) + -) line count))))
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
            ((and (eqv? c #\\) (ex--char text (+ i 1)))
             (if (eqv? (string-ref text (+ i 1)) delimiter)
                 (scan (+ i 2) (+ i 2) (cons (substring text (+ i 1) (+ i 2))
                                             (cons (substring text start i) pieces)))
                 (scan (+ i 2) start pieces)))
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
      (let* ((mark (ex--char text (+ i 1))) (pos (and current mark (evil-get-marker mark))))
        (when (and current (not pos)) (user-error "E20: Mark not set"))
        (ex--offsets text (+ i 2) (and pos (line-number-at-pos pos #t)))))
     ((memv c '(#\/ #\?))
      (let-values (((regexp end) (ex--address-regexp text (+ i 1) c)))
        (ex--offsets text end
                     (and current
                          (ex--regexp-line (if (string-null? regexp) (or (vector-ref (evil-search-state) 0) "") regexp)
                                           current (if (eqv? c #\/) 1 -1))))))
     ((memv c '(#\+ #\-)) (ex--offsets text i current))
     (else #f))))

(define (ex--parse-range text current)
  ;; A false base locates the command without resolving marks or searching
  ;; from the wrong row. Global resolves relative addresses at each target.
  (let skip ((i 0))
    (let ((c (ex--char text i)))
      (cond
       ((memv c '(#\space #\:)) (skip (+ i 1)))
       ((eqv? c #\%)
        (vector (vector (line-number-at-pos (point-min)) (ex--last-line (point-min) (point-max))) (+ i 1)))
       (else
        (let ((first (if (memv c '(#\, #\;)) (vector current i) (ex--address text i current))))
          (if (not first) (vector #f i)
              (let* ((line (vector-ref first 0)) (end (vector-ref first 1)) (sep (ex--char text end)))
                (if (memv sep '(#\, #\;))
                    (let* ((base (and current (if (eqv? sep #\;) line current)))
                           (second (ex--address text (+ end 1) base)))
                      (if second (vector (vector line (vector-ref second 0)) (vector-ref second 1))
                          (vector (vector line base) (+ end 1))))
                    (vector (vector line line) end))))))))))

(define (ex-parse-range text)
  "Return #(LINES INDEX) for the Ex address prefix, without moving point."
  (ex--parse-range text (line-number-at-pos)))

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
        (origin (point)))
    (define (check-owner!)
      (unless (and (= origin (point)) (search-valid? pin))
        (signal 'search-stale "Ex global target changed")))
    (unwind-protect
     (let scan ((start beg) (targets '()))
       (let* ((batch (search-line-batch pin start 256 500))
              (next (vector-ref batch 0)) (rows (vector-ref batch 1))
              (targets (let add ((i 0) (acc targets))
                         (if (= i (vector-length rows)) acc
                             (let ((row (vector-ref rows i)))
                               (add (+ i 1) (if (eq? (not (vector-ref row 1)) invert?)
                                                (cons row acc) acc)))))))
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

(define (ex--delete-global targets)
  ;; Plain :d cannot move another target onto a different row. Submit all
  ;; complete rows except the last together in original coordinates. Let the
  ;; real operator handle EOF, the final caret and change marks on the last.
  (let* ((last (car targets)) (earlier (reverse (cdr targets)))
         (plan (make-vector (length earlier))))
    (let scan ((left earlier) (i 0) (removed 0) (slice (+ (performance-now) 4)))
      (if (null? left)
          (let ((beg (- (vector-ref last 0) removed)) (end (- (vector-ref last 2) removed)))
            (unless (zero? i) (apply-buffer-edits! plan))
            (goto-char beg)
            (evil-delete beg end 'line #f))
          (let* ((row (car left)) (beg (vector-ref row 0)) (end (vector-ref row 2)))
            (vector-set! plan i (vector beg end ""))
            ;; Registers rotate in forward execution order, on the private draft.
            (evil-store-yank! (buffer-substring beg end) 'line #f #t)
            (scan (cdr left) (+ i 1) (+ removed (- end beg))
                  (if (< (performance-now) slice) slice
                      (begin (yield-editor-input) (+ (performance-now) 4)))))))))

(define (ex--run-global targets command)
  (let ((markers '()))
    (unwind-protect
     (begin
       ;; Target the original first character, not a copy inserted at its gap.
       ;; The newline before it tells whether the line was joined to another. A
       ;; line that keeps its two newlines is there, whatever became of its text.
       (for-each (lambda (row)
                   (let* ((beg (vector-ref row 0)) (end (vector-ref row 3))
                          (next (and (pair? markers) (cadar markers)))) ; the last line comes first
                     (set! markers (cons (list (copy-marker beg #t) (copy-marker (max (point-min) (- beg 1)) #t)
                                               (if (and next (= (marker-position next) end)) next (copy-marker end #t)))
                                         markers))))
                 targets)
       (let replay ((left markers) (slice (+ (performance-now) 4)))
         (unless (null? left)
           (let* ((mark (caar left)) (newline (cadar left)) (joined? (marker-deleted? newline))
                  (at (cond ((not (marker-deleted? mark))
                             ;; An earlier line's keys may have put text before that character.
                             (save-excursion (goto-char mark)
                                             (and (or (not joined?) (bolp)) (line-beginning-position))))
                            ((or joined? (marker-deleted? (caddar left))) #f)
                            (else (+ (marker-position newline) 1)))))
             (set-marker mark #f) (set-marker newline #f)
             (when at
               (goto-char at)
               (evil-ex-execute command)))
           (cond ((null? (cdr left)) #f)
                 ((>= (performance-now) slice)
                  (yield-editor-input)
                  (replay (cdr left) (+ (performance-now) 4)))
                 (else (replay (cdr left) slice))))))
     (for-each (lambda (line) (for-each (lambda (m) (set-marker m #f)) line)) markers))))

(define (ex--physical-end-line)
  (line-number-at-pos (+ (buffer-size #f #t) 1) #t))

(define (ex--replay-global targets command plain-delete?)
  (let* ((outer (ex--output)) (output (or outer (vector '())))
         (before (and (not outer) (ex--physical-end-line))))
    (ex--output output
                (lambda () (call-with-buffer-edit-plan!
                            (lambda ()
                              (if plain-delete? (ex--delete-global targets) (ex--run-global targets command))
                              ;; Said here, so that on how many lines keys failed is said after it.
                              (unless (or outer (pair? (vector-ref output 0)))
                                (let ((removed (- before (ex--physical-end-line))))
                                  (when (> removed 2) (message "~a fewer lines" removed))))))))
    (unless (or outer (null? (vector-ref output 0))) (ex--publish-lines (vector-ref output 0)))))

(define (ex--read-global targets command addressed? motion?)
  (let ((last (vector-ref (car targets) 0)))
    (if (not addressed?)
        (let ((lines (map (lambda (row) (buffer-substring (vector-ref row 0) (vector-ref row 3))) targets)))
          (goto-char last)
          (ex--publish-lines lines))
        ;; Resolve the whole read-only replay before publishing its output or
        ;; moving point. In particular, never dispatch nested code on a list.
        (let ((pin (capture-buffer-edit-target)) (origin (point)) (ordered (reverse targets)))
          (define (check-owner!)
            (unless (and (= origin (point)) (buffer-edit-target-live? pin))
              (signal 'search-stale "Ex global target changed")))
          (let loop ((left ordered) (lines '()) (dest last) (slice (+ (performance-now) 4)))
            (cond ((null? left)
                   (check-owner!)
                   (if motion?
                       (for-each (lambda (row) (evil-set-jump (vector-ref row 0))) ordered)
                       (ex--publish-lines lines))
                   (goto-char dest))
                  ((>= (performance-now) slice)
                   (yield-editor-input)
                   (check-owner!)
                   (loop left lines dest (+ (performance-now) 4)))
                  (else
                   (let* ((at (vector-ref (car left) 0))
                          (range (ex-check-lines (vector-ref (ex--parse-range command (line-number-at-pos at)) 0)))
                          (end-line (%absolute-line-position (vector-ref range 1))))
                     (if motion?
                         (loop (cdr left) lines (evil-first-non-blank-position end-line) slice)
                         (let ((beg (max (point-min) (%absolute-line-position (vector-ref range 0))))
                               (end (ex--line-end-after end-line)))
                           (loop (cdr left) (cons (ex--printed-line beg end) lines)
                                 (if (= beg end-line at) at (max beg (evil-first-non-blank-position end-line))) slice)))))))))))

(define (ex--global beg end invert?)
  (let* ((parsed (evil-ex-delimited-arguments (or (evil-ex-argument) "") 1))
         (regexp (vector-ref parsed 0))
         (text (if (and regexp (not (string-null? regexp))) regexp (vector-ref (evil-search-state) 0)))
         (suffix (string-trim-left (vector-ref parsed 1))) ; a blank at the end may be a key of :normal
         (command (if (string-null? suffix) "p" suffix))
         (low (max beg (point-min))) (high (min end (point-max)))
         (address (ex--parse-range command #f))
         (addressed? (vector-ref address 0))
         (tail (string-trim (substring command (vector-ref address 1))))
         (motion? (and addressed? (or (string-null? tail) (string=? tail "|"))))
         (binding (evil-ex-command tail #t))
         (plain-delete? (and (not addressed?) (eq? binding 'evil-delete) (eq? binding (evil-ex-command tail))))
         (read? (or motion? (eq? binding 'evil-ex-print))))
    (unless text (user-error "E35: No previous regular expression"))
    (unless read? (check-buffer-writable! #t))
    (let ((pattern (search-compile text 'vim evil-ex-search-case)))
      (evil-search-state text 1)
      (let ((targets (if (or (< low high) (zero? (buffer-size #f #t)))
                         (ex--global-targets pattern low high (or invert? (evil-ex-bang?))) '())))
        (when (null? targets) (user-error "E486: Pattern not found: ~a" text))
        (if read? (ex--read-global targets command addressed? motion?)
            (ex--replay-global targets command plain-delete?)))))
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
  "Show the lines in the echo area (:p) and go to the last of them. The line at point alone leaves point."
  (interactive "<L>")
  (let* ((start (max beg (point-min))) (stop (min end (point-max)))
         (text (ex--printed-line start stop))
         (output (ex--output)))
    (if output (vector-set! output 0 (cons text (vector-ref output 0)))
        (begin
          (let ((last (max start (save-excursion (goto-char (max start (- stop 1))) (line-beginning-position)))))
            (unless (= start last (line-beginning-position))
              (goto-char (max start (evil-first-non-blank-position last)))))
          (message "~a" text))))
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
                'evil-ex-move 'evil-ex-copy 'evil-ex-left 'evil-ex-join 'evil-ex-put 'evil-delete 'evil-delete-line 'evil-yank
                'evil-delete-char 'evil-delete-backward-char 'self-insert-command 'evil-normal-state
                'evil-force-normal-state 'evil-insert 'evil-append 'evil-insert-line 'evil-insert-0-line 'evil-append-line
                'evil-open-below 'evil-open-above 'evil-newline-and-indent 'evil-insert-resume 'evil-enter-replace-state
                'evil-set-mark 'evil-replace-char 'evil-invert-char 'evil-change 'evil-change-line
                'forward-char 'backward-char 'forward-line 'beginning-of-line 'end-of-line
                'evil-forward-char 'evil-backward-char 'evil-next-line 'evil-previous-line
                'evil-next-visual-line 'evil-previous-visual-line 'evil-first-non-blank
                'evil-beginning-of-line 'evil-end-of-line 'evil-forward-word-begin 'evil-forward-word-end
                'evil-backward-word-begin 'evil-backward-word-end
                'evil-forward-WORD-begin 'evil-forward-WORD-end 'evil-backward-WORD-begin 'evil-backward-WORD-end
                'evil-last-non-blank 'evil-goto-column 'evil-goto-first-line 'evil-goto-line
                'evil-find-char 'evil-find-char-backward 'evil-find-char-to 'evil-find-char-to-backward
                'evil-repeat-find-char 'evil-repeat-find-char-reverse 'evil-jump-item
                'evil-forward-sentence 'evil-backward-sentence 'evil-forward-paragraph 'evil-backward-paragraph
                'evil-previous-open-paren 'evil-next-close-paren 'evil-previous-open-brace 'evil-next-close-brace
                'evil-next-line-first-non-blank 'evil-previous-line-first-non-blank 'evil-next-line-1-first-non-blank
                'evil-inner-word 'evil-inner-WORD 'evil-inner-sentence 'evil-inner-paragraph 'evil-inner-paren
                'evil-inner-bracket 'evil-inner-curly 'evil-inner-angle 'evil-inner-tag 'evil-inner-double-quote
                'evil-inner-single-quote 'evil-inner-back-quote
                'evil-a-word 'evil-a-WORD 'evil-a-sentence 'evil-a-paragraph 'evil-a-paren
                'evil-a-bracket 'evil-a-curly 'evil-an-angle 'evil-a-tag 'evil-a-double-quote
                'evil-a-single-quote 'evil-a-back-quote
                'evil-shift-right 'evil-shift-left 'evil-upcase 'evil-downcase 'evil-invert-case 'evil-rot13
                'evil-paste-after 'evil-paste-before 'evil-paste-after-indented 'evil-paste-before-indented 'evil-paste-after-cursor-after 'evil-paste-before-cursor-after
                'evil-join 'evil-join-whitespace 'evil-substitute 'evil-change-whole-line 'evil-yank-line
                'evil-increment 'evil-decrement
                'evil-visual-char 'evil-visual-line 'evil-visual-block 'evil-exit-visual-state
                'evil-visual-insert 'evil-visual-append 'evil-visual-exchange-corners 'evil-visual-rotate 'evil-visual-paste 'evil-visual-paste-keep
                'evil-replace-region 'evil-join-lines 'evil-join-lines-whitespace 'evil-delete-whole-lines
                'evil-yank-whole-lines 'evil-change-whole-lines 'evil-visual-change-line
                ;; These two type keys: each command they type is looked up here again.
                'evil-repeat 'evil-execute-macro))
