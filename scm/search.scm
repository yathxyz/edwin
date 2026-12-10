;;; Search command policy. Match iterators, input, and overlay painting live in the host.

(define (search--first pattern low high start direction)
  (let ((iterator (search-open pattern low high start direction)))
    (unwind-protect
     (let scan ((quota 64))
       (let* ((result (search-next iterator 1 120)) (rows (vector-ref result 1)))
         (cond ((positive? (vector-length rows)) (vector-ref rows 0))
               ((eq? (vector-ref result 0) 'done) #f)
               ((zero? quota) (yield-editor-input) (scan 64))
               (else (scan (- quota 1))))))
     (search-close! iterator))))

;; An immutable key-stack row: #(text direction failing? wrapped? match point).
(define (isearch--run initial-direction)
  (let* ((origin (point)) (low (point-min)) (high (point-max))
         (display (search-display)) (state (vector "" initial-direction #f #f #f origin))
         (stack '()) (accept? #f) (cancel? #t))
    (define (text) (vector-ref state 0))
    (define (direction) (vector-ref state 1))
    (define (failed?) (vector-ref state 2))
    (define (wrapped?) (vector-ref state 3))
    (define (match) (vector-ref state 4))
    (define (paint position)
      (search-display! display (text) (direction) (failed?) (wrapped?) (match) position))
    (define (save) (set! stack (cons state stack)))
    (define (pop)
      (set! state (car stack)) (set! stack (cdr stack))
      (paint (vector-ref state 5)))
    (define (find query dir again? wrap?)
      (let* ((from (cond (wrap? (if (positive? dir) low high))
                         (again? (if (positive? dir) (point) (- (if (match) (vector-ref (match) 0) (point)) 1)))
                         ((match) (vector-ref (match) 0))
                         (else origin)))
             (found (and (not (string-null? query)) (search--first (search-compile query 'literal 'smart) low high from dir)))
             (to (and found (vector-ref found (if (positive? dir) 1 0)))))
        (set! state (vector query dir (and (not (string-null? query)) (not found))
                            (or wrap? (wrapped?)) (or found (match)) (or to (point))))
        (paint to)))
    (define (append-word)
      (let* ((from (if (match) (vector-ref (match) 1) (point)))
             (limit (min high (+ from 1024)))
             (end (save-excursion (goto-char from) (skip-chars-forward "A-Za-z0-9_" limit) (point))))
        (when (< from high)
          (save)
          (find (string-append (text) (buffer-substring from (if (= end from) (+ end 1) end))) (direction) #f #f))))
    (unwind-protect
     (begin
       (paint #f)
       (let loop ()
         (when (search-display-live? display)
           (let* ((event (read-editor-key)) (key (vector-ref event 0))
                  (ch (vector-ref event 1)) (command (vector-ref event 2)))
             (when (search-display-live? display)
               (cond
                ((string=? key "C-g")
                 (if (and (failed?) (pair? stack))
                     (begin (let rewind () (when (and (failed?) (pair? stack)) (pop) (rewind))) (loop))
                     (message "Quit")))
                ((memq command '(isearch-forward isearch-backward))
                 (save)
                 (let ((dir (if (eq? command 'isearch-forward) 1 -1)))
                   (if (string-null? (text)) (find (search-history) dir #f #f)
                       (find (text) dir #t (and (= dir (direction)) (failed?)))))
                 (loop))
                ((string=? key "DEL") (when (pair? stack) (pop)) (loop))
                ((string=? key "RET") (set! accept? #t))
                ((string=? key "C-w") (append-word) (loop))
                ((and ch (not (member ch '("\n" "\t"))))
                 (save) (find (string-append (text) ch) (direction) #f #f) (loop))
                (else (unread-editor-key! key (vector-ref event 3)) (set! accept? #t)))))))
       (set! cancel? (not accept?))
       (when accept?
         (unless (string-null? (text)) (search-history (text)))
         (unless (= origin (point))
           (set-mark (max low (min high origin)))
           (deactivate-mark!)
           (message "Mark saved where search started"))))
     (when (and cancel? (search-display-live? display)) (paint origin))
     (search-display-close! display))))

(define-command (isearch-forward)
  "Search forward as you type. C-s again for the next match, RET to stop, C-g to go back."
  (isearch--run 1))
(define-command (isearch-backward)
  "Search backward as you type."
  (isearch--run -1))
(set-command-cooperative! 'isearch-forward)
(set-command-cooperative! 'isearch-backward)

;; The row callback runs in the owning command. Yield between bounded batches,
;; never between the final ownership check and the atomic edit.
(define (search--each iterator batch-size visit!)
  (let scan ((quota 8))
    (let ((result (search-next iterator batch-size 120)))
      (vector-for-each visit! (vector-ref result 1))
      (unless (eq? (vector-ref result 0) 'done)
        (if (zero? quota) (begin (yield-editor-input) (scan 8)) (scan (- quota 1)))))))

(define (search--confirm row prompt)
  (goto-char (vector-ref row 0))
  (search-highlights! #() row #f #f #t)
  (let ask ()
    (let ((key (vector-ref (read-editor-key prompt) 0)))
      (cond ((member key '("y" "SPC")) 'yes)
            ((member key '("n" "DEL")) 'no)
            ((string=? key "!") 'all)
            ((string=? key ".") 'last)
            ((member key '("q" "RET" "ESC")) 'stop)
            ((string=? key "C-g") (keyboard-quit))
            (else (ask))))))

;; CHOOSE? selects the entries before prompting (e.g. first match per line).
;; EDITS receives the accepted matches in original coordinates, not a mutable buffer.
(define (search--plan pattern beg end confirm? choose? edits finish!)
  (let* ((iterator (search-open pattern beg end beg 1)) (window (selected-window))
         (origin (point)) (all? (not confirm?)) (accepted '()) (complete? #f)
         (n 0) (last-line 0) (lines 0))
    (unwind-protect
     (begin
       (call/ec
        (lambda (done)
          (search--each
           iterator (if confirm? 32 256)
           (lambda (row)
             (let ((line (line-number-at-pos (vector-ref row 0))))
               (when (choose? row line)
                 (let ((choice (if all? 'yes (search--confirm row "Replace? y n ! . q"))))
                   (unless (or all? (search-valid? iterator)) (user-error "Search target changed before replacement"))
                   (when (eq? choice 'stop) (done #f))
                   (when (eq? choice 'all) (set! all? #t))
                   (unless (eq? choice 'no)
                     (when (>= n 65536) (user-error "Too many replacements; use a smaller range"))
                     (set! accepted (cons row accepted))
                     (set! n (+ n 1))
                     (unless (= line last-line) (set! lines (+ lines 1)) (set! last-line line)))
                   (when (eq? choice 'last) (done #f)))))))))
       (let* ((rows (list->vector (reverse accepted))) (plan (edits rows))
              (last (and (> n 0) (vector-ref (vector-ref rows (- n 1)) 1))))
         (unless (search-valid? iterator) (user-error "Search target changed before replacement"))
         (let ((end (if (and last (positive? (vector-length plan))) (copy-marker last #t) last)))
           (unwind-protect
            (begin
              (unless (zero? (vector-length plan)) (apply-buffer-edits! plan #t))
              (set! complete? #t)
              (finish! end n lines))
            (when (markerp end) (set-marker end #f))))))
     (when confirm?
       (search-highlights! #f #f window #f #t)
       (when (and (not complete?) (search-valid? iterator)) (goto-char origin)))
     (search-close! iterator))))

(define (search--literal-edits rows replacement)
  (when (> (* (vector-length rows) (string-length replacement)) (* 2 1024 1024))
    (user-error "Replacement plan is too large; use a smaller range"))
  (if (= (vector-length rows) 0) #()
      (vector-map (lambda (row) (vector (vector-ref row 0) (vector-ref row 1) replacement)) rows)))

(define-command (query-replace from to)
  "Ask which occurrences of the literal FROM to replace with TO, from point onward. C-g discards the plan."
  (interactive "*sQuery replace: \nsReplace with: ")
  (check-buffer-writable!)
  (when (string-null? from) (user-error "Search string is empty"))
  (let* ((beg (if (region-active?) (region-beginning) (point)))
         (end (if (region-active?) (region-end) (point-max))))
    (search--plan (search-compile from 'literal 'smart) (max beg (point-min)) (min end (point-max)) #t (lambda (row line) #t)
                  (lambda (rows) (search--literal-edits rows to))
                  (lambda (end n lines)
                    (when end (goto-char end))
                    (message "Replaced ~a occurrence~a" n (if (= n 1) "" "s"))))))
(set-command-cooperative! 'query-replace)

(define (search--replacement-template template)
  (let scan ((start 0) (i 0) (out '()))
    (cond
     ((>= (+ i 1) (string-length template))
      (reverse (cons (substring template start (string-length template)) out)))
     ((char=? (string-ref template i) #\\)
      (let ((c (string-ref template (+ i 1))))
        (cond
         ((or (char=? c #\&) (char=? c #\0))
          (scan (+ i 2) (+ i 2) (cons #t (cons (substring template start i) out))))
         ((char<=? #\1 c #\9)
          (scan (+ i 2) (+ i 2) (cons (substring template start i) out)))
         (else (scan start (+ i 1) out)))))
     (else (scan start (+ i 1) out)))))

(define-command (replace-string from to)
  "Replace every literal FROM after point with TO. \\& and \\0 insert the matched text."
  (interactive "*sReplace string: \nsReplace with: ")
  (check-buffer-writable!)
  (when (string-null? from) (user-error "Search string is empty"))
  (let ((template (search--replacement-template to))
        (casing (if (and (bound? 'case-fold-search) (global-ref 'case-fold-search)) 'smart 'sensitive)))
    (save-excursion
      (search--plan
       (search-compile from 'literal casing) (point) (point-max) #f
       (lambda (row line) #t)
       (lambda (rows)
         (let ((size (apply + (map (lambda (part) (string-length (if (eq? part #t) from part))) template))))
           (when (> (* (vector-length rows) size) (* 2 1024 1024))
             (user-error "Replacement plan is too large; use a smaller range")))
         (vector-map
          (lambda (row)
            (let* ((matched (vector-ref (vector-ref row 2) 0))
                   (text (string-join (map (lambda (part) (if (eq? part #t) matched part)) template) "")))
              (vector (vector-ref row 0) (vector-ref row 1) text))) rows))
       (lambda (end n lines) (message "Replaced ~a occurrence~a" n (if (= n 1) "" "s")))))))
(set-command-cooperative! 'replace-string)

(define (search--vim-edits replacement rows)
  (let ((rendered (vim-expand-replacements replacement (vector-map (lambda (row) (vector-ref row 2)) rows))))
    (let scan ((i (- (vector-length rows) 1)) (out '()))
      (if (< i 0) (list->vector out)
          (let* ((row (vector-ref rows i)) (text (vector-ref rendered i)))
            (scan (- i 1)
                  (if (string=? text (vector-ref (vector-ref row 2) 0)) out
                      (cons (vector (vector-ref row 0) (vector-ref row 1) text) out))))))))

(define evil--last-substitution #f)
(define evil--substitute-flags (regexp "^[&cegiInp#lr]*$"))
(define (evil--substitute-flag? flags c) (and (string-index flags c) #t))

(define (evil--substitute beg end pattern replacement flags)
  (let* ((old (evil-search-state)) (text (if (or (not pattern) (string-null? pattern)) (vector-ref old 0) pattern))
         (low (max beg (point-min))) (high (min end (point-max)))
         (glob? (evil--substitute-flag? flags #\g)) (count? (evil--substitute-flag? flags #\n))
         (ask? (and (not count?) (evil--substitute-flag? flags #\c)))
         (flags-case (cond ((evil--substitute-flag? flags #\i) "\\c")
                           ((evil--substitute-flag? flags #\I) "\\C") (else "")))
         (previous-line #f) (seen? #f))
    (unless count? (check-buffer-writable!))
    (unless text (user-error "E35: No previous regular expression"))
    (when (> low high) (user-error "E16: Invalid range"))
    (let ((handle (search-compile (string-append flags-case text) 'vim evil-ex-search-case))
          (artificial-end? (and (> high low) (eqv? (char-before high) #\newline))))
      (evil-search-state text (vector-ref old 1))
      (set! evil--last-substitution (vector text replacement flags))
      (search--plan
       handle low high ask?
       (lambda (row line)
         (and (or (not artificial-end?) (< (vector-ref row 0) high))
              (or glob? (not (eqv? line previous-line)))
              (begin (set! seen? #t) (set! previous-line line) #t)))
       (lambda (rows)
         (cond ((not seen?)
                (unless (evil--substitute-flag? flags #\e) (user-error "E486: Pattern not found: ~a" text)) #())
               (count? #())
               (else (search--vim-edits replacement rows))))
       (lambda (end n lines)
         (cond
          (count? (message "~a match~a on ~a line~a" n (if (= n 1) "" "es") lines (if (= lines 1) "" "s")))
          (end
           (goto-char end) (beginning-of-line) (skip-chars-forward " \t" (line-end-position))
           (when (or (> n 1) (> lines 1))
             (message "~a substitution~a on ~a line~a" n (if (= n 1) "" "s") lines (if (= lines 1) "" "s"))))))))))

(define (evil--repeat-substitution beg end flags)
  (let ((last (or evil--last-substitution (user-error "E35: No previous regular expression"))))
    (evil--substitute beg end (vector-ref last 0) (vector-ref last 1)
                      (string-append (if (or (string-prefix? "&" flags) (equal? (evil-ex-name) "&&"))
                                         (vector-ref last 2) "")
                                     (string-join (string-split flags #\&) "")))))

(define-command (evil-ex-substitute beg end arg)
  "Replace Vim regexp matches in the Ex range. Flags include g (all), c (confirm), i/I (case), n (count), e (quiet miss)."
  (interactive "<L><a>")
  (check-buffer-writable! #t)
  (if (or (not arg) (regexp-match evil--substitute-flags arg))
      (evil--repeat-substitution beg end (or arg ""))
      (let ((parsed (evil-ex-delimited-arguments arg 2)))
        (evil--substitute beg end (vector-ref parsed 0) (or (vector-ref parsed 1) "")
                          (string-trim (vector-ref parsed 2))))))
(define-command (evil-ex-repeat-substitute beg end flags)
  "Repeat the last :s on the given lines. && keeps its flags."
  (interactive "<L><a>")
  (check-buffer-writable! #t)
  (evil--repeat-substitution beg end (or flags "")))
(for-each (lambda (cmd) (set-command-cooperative! cmd) (put cmd 'ex-project #t) (put cmd 'evil-repeat 'abort))
          '(evil-ex-substitute evil-ex-repeat-substitute))

(define (search--sample pattern low high from direction limit)
  (let ((iterator (search-open pattern low high from direction)))
    (unwind-protect (vector-ref (search-next iterator limit 3) 1)
                    (search-close! iterator))))

(define (evil--search-position pattern low high origin direction wrap?)
  (let ((row (search--first pattern low high (+ origin direction) direction)))
    (cond (row (cons row #f))
          (wrap? (let ((wrapped (search--first pattern low high (if (positive? direction) low high) direction)))
                   (and wrapped (cons wrapped #t))))
          (else #f))))

(define (evil--paint-search pattern current)
  ;; Automatic highlights are a bounded sample. A complex/large regexp can
  ;; still be accepted via its worker, but repaint never executes that regexp.
  (let ((rows (ignore-errors (search--sample pattern (point-min) (point-max) (point-min) 1 256))))
    (search-highlights! (or rows #()) current #f 'evil-ex-search-highlight-all)))

(define (evil--search count query direction remember?)
  (let* ((old (evil-search-state)) (text (if (or (not query) (string-null? query)) (vector-ref old 0) query))
         (low (point-min)) (high (point-max)))
    (unless text (user-error "E35: No previous regular expression"))
    (let ((pattern (search-compile text 'vim evil-ex-search-case)) (last #f) (wrapped? #f) (at (point)))
      (when remember? (evil-search-state text direction))
      (do ((i (or count 1) (- i 1))) ((<= i 0))
        (let ((candidate (evil--search-position pattern low high at direction evil-search-wrap)))
          (unless candidate (user-error "E486: Pattern not found: ~a" text))
          (set! last (car candidate))
          (set! at (vector-ref last 0))
          (set! wrapped? (or wrapped? (cdr candidate)))))
      (goto-char at)
      (evil--paint-search pattern #f)
      (message "~a" (if wrapped?
                        (if (positive? direction) "search hit BOTTOM, continuing at TOP" "search hit TOP, continuing at BOTTOM")
                        (string-append (if (positive? direction) "/" "?") text)))))
  #f)

(define (evil--read-search direction)
  (let ((origin (point)) (window (selected-window)))
    (unwind-protect
     (read-minibuffer-string
      (if (positive? direction) "/" "?") #f
      (lambda (text)
        (search-highlights! #f #f #f #f #t)
        (unless (string-null? text)
          (ignore-errors
            (let* ((handle (search-compile text 'vim evil-ex-search-case)) (low (point-min)) (high (point-max))
                   (hits (search--sample handle low high (+ origin direction) direction 1))
                   (first (if (> (vector-length hits) 0) hits
                              (search--sample handle low high (if (positive? direction) low high) direction 1))))
              (search-highlights! (search--sample handle low high low 1 256)
                                  (and (> (vector-length first) 0) (vector-ref first 0)) #f #f #t)))))
      "vim-search" #t)
     (search-highlights! #f #f window #f #t))))

(evil-define-motion (evil-search-forward count pattern)
  "Search forward for the Vim regexp PATTERN (/)."
  (interactive (list (prefix-numeric-value current-prefix-arg) (evil--read-search 1))) #:jump
  (evil--search count pattern 1 #t))
(evil-define-motion (evil-search-backward count pattern)
  "Search backward for the Vim regexp PATTERN (?)."
  (interactive (list (prefix-numeric-value current-prefix-arg) (evil--read-search -1))) #:jump
  (evil--search count pattern -1 #t))
(evil-define-motion (evil-search-next . counts)
  "Repeat the last search in the same direction (n)." #:jump
  (evil--search (and (pair? counts) (car counts)) #f (vector-ref (evil-search-state) 1) #f))
(evil-define-motion (evil-search-previous . counts)
  "Repeat the last search in the other direction (N)." #:jump
  (evil--search (and (pair? counts) (car counts)) #f (- (vector-ref (evil-search-state) 1)) #f))

(define evil--search-word-character (regexp "^[\\p{L}\\p{N}_]$"))
(define (evil--word-char-at? at)
  (let ((ch (char-after at))) (and ch (regexp-match-index evil--search-word-character (string ch)))))
(define (evil--search-word count direction)
  (let* ((low (max (point-min) (line-beginning-position))) (high (min (point-max) (line-end-position)))
         (at (let seek ((p (point)))
               (cond ((>= p high) (user-error "E348: No string under cursor"))
                     ((evil--word-char-at? p) p)
                     (else (seek (+ p 1))))))
         (beg (let seek ((p at)) (if (and (> p low) (evil--word-char-at? (- p 1))) (seek (- p 1)) p)))
         (end (let seek ((p at)) (if (and (< p high) (evil--word-char-at? p)) (seek (+ p 1)) p))))
    (goto-char beg)
    (evil--search count (string-append "\\<" (buffer-substring beg end) "\\>") direction #t)))

(evil-define-motion (evil-search-word-forward . counts)
  "Search forward for the word under point (*)." #:jump
  (evil--search-word (and (pair? counts) (car counts)) 1))
(evil-define-motion (evil-search-word-backward . counts)
  "Search backward for the word under point (#)." #:jump
  (evil--search-word (and (pair? counts) (car counts)) -1))

(for-each set-command-cooperative!
          '(evil-search-forward evil-search-backward evil-search-next evil-search-previous
                                evil-search-word-forward evil-search-word-backward))

(define-command (evil-ex-nohighlight)
  "Hide search highlighting in the selected window until the next search (:noh)."
  (search-highlights! #f))

(define (search--bounded-rows iterator limit project)
  (let ((out '()) (size 0))
    (let ((complete?
           (call/ec (lambda (done)
                      (search--each iterator 128
                                    (lambda (row)
                                      (let ((record (project row)))
                                        (when record
                                          (when (= size limit) (done #f))
                                          (set! out (cons record out))
                                          (set! size (+ size 1))))))
                      #t))))
      (values (list->vector (reverse out)) complete?))))

(define-command (occur pattern)
  "Pick a line matching the Emacs regexp PATTERN in the accessible buffer. RET visits its first match."
  (interactive (list (read-minibuffer-string "Occur (regexp): " #f #f "occur-pattern" #t)))
  (when (string-null? pattern) (user-error "Search string is empty"))
  (let* ((low (point-min)) (high (point-max))
         (handle (search-compile pattern 'emacs 'smart))
         (iterator (search-open handle low high low 1))
         (previous #f))
    (define (project row)
      (let* ((at (vector-ref row 0)) (line (line-number-at-pos at)))
        (and (not (eqv? line previous))
             (begin
               (set! previous line)
               (save-excursion
                 (goto-char at)
                 (let* ((start (max low (line-beginning-position)))
                        (end (min (+ start 200) high (line-end-position))))
                   (vector (format #f "~a: ~a" line (buffer-substring start end)) at)))))))
    (unwind-protect
     (let-values (((rows complete?) (search--bounded-rows iterator 1000 project)))
       (when (zero? (vector-length rows)) (user-error "No matching line"))
       (let* ((names (vector-map (lambda (row) (vector-ref row 0)) rows))
              (chosen (completing-read (if complete? "Occur: " "Occur (first 1000 lines): ") names #f #t #f
                                       '((order . source))))
              (index (hash-ref (column-index names) chosen)))
         (unless (search-valid? iterator) (user-error "Occur source changed; rerun occur"))
         (goto-char (vector-ref (vector-ref rows index) 1))))
     (search-close! iterator))))

(define-command (highlight-all pattern)
  "Highlight up to 3,000 matches of the Emacs regexp PATTERN in the selected window. Empty input clears it."
  (interactive (list (read-minibuffer-string "Highlight (regexp, empty to clear): " #f #f "highlight-pattern" #t)))
  (if (string-null? pattern) (search-highlights! #f)
      (let* ((low (point-min)) (handle (search-compile pattern 'emacs 'smart))
             (iterator (search-open handle low (point-max) low 1)))
        (unwind-protect
         (let-values (((rows complete?) (search--bounded-rows iterator 3000 (lambda (row) row))))
           (unless (search-valid? iterator) (user-error "Highlight source changed"))
           (search-highlights! rows)
           (message "Highlighted ~a~a matches" (if complete? "" "the first ") (vector-length rows)))
         (search-close! iterator)))))

(set-command-cooperative! 'occur)
(set-command-cooperative! 'highlight-all)

(provide 'search)
