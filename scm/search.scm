;;; Search command policy. Match iterators, input, and overlay painting live in the host.

;; At most four 256 KiB probes, or one short CPU slice, before an input turn.
(define search--probe-quantum 4)
(define search--slice-ms 4)

(define (search--first pattern low high start direction #!optional end-bound)
  (let ((iterator (search-open pattern low high start direction)))
    (unwind-protect
     (let scan ((quota search--probe-quantum) (expires (+ (performance-now) search--slice-ms)))
       (let* ((result (search-next iterator 1 120)) (rows (vector-ref result 1)))
         (cond ((and (positive? (vector-length rows))
                     (or (not end-bound) (<= (vector-ref (vector-ref rows 0) 1) end-bound)))
                (vector-ref rows 0))
               ((eq? (vector-ref result 0) 'done) #f)
               ((and (> quota 1) (< (performance-now) expires)) (scan (- quota 1) expires))
               (else (yield-editor-input) (scan search--probe-quantum (+ (performance-now) search--slice-ms))))))
     (search-close! iterator))))

(define isearch--history '())

(define (search-history #!optional text regexp? casing)
  "Return the most recent isearch text, or record TEXT with its search options."
  (when text
    (let* ((entry (list text regexp? (or casing (search--case))))
           (items (cons entry (filter (lambda (item) (not (equal? item entry))) isearch--history))))
      (set! isearch--history (if (> (length items) 32) (take items 32) items))))
  (if (pair? isearch--history) (caar isearch--history) ""))

(define isearch--regexp-metacharacters (regexp "[.*+?\\[\\]\\\\^$]"))

(define (isearch--run initial-direction)
  (let* ((origin (point)) (low (point-min)) (high (point-max))
         (display (search-display))
         ;; #(text direction failing? wrapped? match point regexp? casing end-bound history-index)
         (state (vector "" initial-direction #f #f #f origin #f (search--case) origin -1))
         (stack '()) (accept? #f) (cancel? #t))
    (define (text) (vector-ref state 0))
    (define (direction) (vector-ref state 1))
    (define (failed?) (vector-ref state 2))
    (define (wrapped?) (vector-ref state 3))
    (define (match) (vector-ref state 4))
    (define (regexp?) (vector-ref state 6))
    (define (casing) (vector-ref state 7))
    (define (paint position)
      (search-display! display (text) (direction) (failed?) (wrapped?) (match) position
                       (and (not (regexp?)) (casing))))
    (define (save) (set! stack (cons state stack)))
    (define (pop)
      (set! state (car stack)) (set! stack (cdr stack))
      (paint (vector-ref state 5)))
    (define (find query dir regexp? casing again? wrap? recall)
      (let* ((reset? (>= recall 0))
             (forward? (positive? dir))
             (previous (and (not reset?) (match)))
             (bound (cond (wrap? high) (reset? origin) ((not (= dir (direction))) (point))
                          (else (vector-ref state 8))))
             (from (cond (wrap? (if forward? low high))
                         ((and again? (not forward?)) (- (if previous (vector-ref previous 0) (point)) 1))
                         (again? (+ (point) (if (and previous (= (vector-ref previous 0) (vector-ref previous 1))) 1 0)))
                         (previous (vector-ref previous 0))
                         (else origin)))
             (pattern (and (not (string-null? query))
                           (guard (e ((eq? (error-kind e) 'invalid-regexp) #f))
                             (search-compile query (if regexp? 'emacs 'literal) casing))))
             ;; Preserve actual regexp anchors: the scan range still ends at HIGH.
             (found (and pattern
                         (search--first pattern low high
                                        (if (or forward? regexp? (not (integer? from))) from
                                            (min from (- bound (string-length query))))
                                        dir (and (not forward?) bound))))
             (to (and found (vector-ref found (if forward? 1 0)))))
        (set! state (vector query dir (and (not (string-null? query)) (not found))
                            (or wrap? (and (not reset?) (wrapped?))) (or found previous) (or to (point))
                            regexp? casing bound recall))
        (paint to)))
    (define (append-query extra quote?)
      (unless (string-null? extra)
        (save)
        (find (string-append (text) (if (and quote? (regexp?)) (regexp-replace isearch--regexp-metacharacters extra "\\$&") extra))
              (direction) (regexp?) (casing) #f #f -1)))
    (define (append-word)
      (let* ((from (if (match) (vector-ref (match) 1) (point)))
             (limit (min high (+ from 1024)))
             (word (and (< from high) (vim-keyword-bounds from from limit))))
        (when word (append-query (buffer-substring from (vector-ref word 1)) #t))))
    (define (recall i dir)
      (when (and (>= i 0) (< i (length isearch--history)))
        (let ((entry (list-ref isearch--history i)))
          (save)
          (find (car entry) dir (cadr entry) (caddr entry) #f #f i))))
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
                 (let ((dir (if (eq? command 'isearch-forward) 1 -1)))
                   (if (string-null? (text)) (recall 0 dir)
                       (begin (save) (find (text) dir (regexp?) (casing) #t (and (= dir (direction)) (failed?)) -1))))
                 (loop))
                ((string=? key "DEL") (when (pair? stack) (pop)) (loop))
                ((string=? key "RET") (set! accept? #t))
                ((string=? key "C-w") (append-word) (loop))
                ((string=? key "C-y")
                 (let ((ring kill-ring)) (when (pair? ring) (append-query (car ring) #t)))
                 (loop))
                ((string=? key "M-r")
                 (save) (find (text) (direction) (not (regexp?)) (casing) #f #f -1) (loop))
                ((string=? key "M-c")
                 (save)
                 (find (text) (direction) (regexp?)
                       (if (or (eq? (casing) 'insensitive)
                               (and (eq? (casing) 'smart) (string=? (text) (string-downcase (text)))))
                           'sensitive 'insensitive)
                       #f #f -1)
                 (loop))
                ((member key '("M-p" "M-n"))
                 (recall (+ (vector-ref state 9) (if (string=? key "M-p") 1 -1)) (direction)) (loop))
                ((and ch (not (member ch '("\n" "\t")))) (append-query ch #f) (loop))
                (else (unread-editor-key! key (vector-ref event 3)) (set! accept? #t)))))))
       (set! cancel? (not accept?))
       (when accept?
         (unless (string-null? (text)) (search-history (text) (regexp?) (casing)))
         (unless (= origin (point))
           (set-mark (max low (min high origin)))
           (deactivate-mark!)
           (message "Mark saved where search started"))))
     (when cancel? (search-display-restore! display))
     (search-display-close! display))))

(define-command (isearch-forward)
  "Search forward as you type. C-s again for the next match, RET to stop, C-g to go back."
  (isearch--run 1))
(define-command (isearch-backward)
  "Search backward as you type."
  (isearch--run -1))
(for-each (lambda (cmd) (set-command-cooperative! cmd) (put cmd 'input-at-origin #t))
          '(isearch-forward isearch-backward))

;; The row callback runs in the owning command. Yield between bounded batches,
;; never between the final ownership check and the atomic edit.
(define (search--each iterator batch-size visit!)
  (let scan ((quota search--probe-quantum) (expires (+ (performance-now) search--slice-ms)))
    (let ((result (search-next iterator (if (procedure? batch-size) (batch-size) batch-size) 120)))
      (vector-for-each visit! (vector-ref result 1))
      (unless (eq? (vector-ref result 0) 'done)
        (if (and (> quota 1) (< (performance-now) expires))
            (scan (- quota 1) expires)
            (begin (yield-editor-input) (scan search--probe-quantum (+ (performance-now) search--slice-ms))))))))

(define (search--confirm row protocol)
  (goto-char (vector-ref row 0))
  (search-highlights! #() row #f #f #t)
  (let* ((vim? (eq? protocol 'vim))
         (prompt (if vim? "Replace? y n a l q" "Replace? y n ! . q ^")))
    (let ask ((notice ""))
      (let ((key (vector-ref (read-editor-key (string-append notice prompt)) 0)))
        (cond
         ((or (string=? key "y") (and (not vim?) (string=? key "SPC"))) 'yes)
         ((or (string=? key "n") (and (not vim?) (string=? key "DEL"))) 'no)
         ((string=? key (if vim? "a" "!")) 'all)
         ((string=? key (if vim? "l" ".")) 'last)
         ((member key '("q" "RET" "ESC")) 'stop)
         ((string=? key "C-g") (keyboard-quit))
         ((and (not vim?) (string=? key "^")) 'back)
         ((and (not vim?) (member key '("C-r" "E" "u" "U" ",")))
          (ask (string-append key " not supported. ")))
         (else (ask "")))))))

(define search--replacement-budget (* 2 1024 1024))

(define (search--capture-cost row)
  (let* ((captures (vector-ref row 2)) (cost (vector-length captures)))
    (vector-for-each (lambda (capture) (when capture (set! cost (+ cost (string-length capture))))) captures)
    cost))

;; CHOOSE? filters scan order before prompting. With no EDITS procedure,
;; count transient rows only. FINISH! receives the mapped position and quit flag.
(define (search--plan pattern beg end confirmation choose? edits finish! #!optional retain)
  (let* ((iterator (search-open pattern beg end beg 1)) (window (selected-window))
         (origin (point)) (emacs? (eq? confirmation 'emacs))
         (all? (not confirmation)) (accepted '()) (complete? #f)
         (trail '()) (trail-cost 0) (capture-cost 0)
         (quit #f) (n 0) (last-line 0) (lines 0))
    (define (record row line)
      (when edits
        (when (>= n 262144) (user-error "Too many replacements; use a smaller range"))
        (let ((saved (if retain (retain row) row)))
          (set! capture-cost (+ capture-cost (search--capture-cost saved)))
          (when (> capture-cost search--replacement-budget)
            (user-error "Replacement plan is too large; use a smaller range"))
          (set! accepted (cons saved accepted))))
      (set! n (+ n 1))
      (unless (or emacs? (= line last-line))
        (set! lines (+ lines 1))
        (set! last-line line)))
    (unwind-protect
     (begin
       (call/ec
        (lambda (done)
          (define (ask row line pending)
            (let ((choice (if all? 'yes (search--confirm row confirmation))))
              (unless (or all? (search-valid? iterator))
                (user-error "Search target changed before replacement"))
              (case choice
                ((stop) (set! quit (vector-ref row 0)) (done #f))
                ((back)
                 (if (null? trail)
                     (ask row line pending)
                     (let* ((entry (car trail)) (prev (car entry)))
                       (set! trail (cdr trail))
                       (when (cdr entry)
                         (set! accepted (cdr accepted))
                         (set! n (- n 1))
                         (set! capture-cost (- capture-cost (search--capture-cost prev))))
                       (ask prev line (cons row pending)))))
                (else
                 (unless (eq? choice 'no) (record row line))
                 (when (eq? choice 'last) (done #f))
                 (when (and emacs? (not all?))
                   (if (eq? choice 'all) (set! trail '())
                       (set! trail (cons (cons row (not (eq? choice 'no))) trail))))
                 (when (eq? choice 'all) (set! all? #t))
                 (when (pair? pending) (ask (car pending) line (cdr pending)))))))
          (define (visit row)
            (let ((line (if emacs? 0 (line-number-at-pos (vector-ref row 0)))))
              (when (choose? row line)
                (if all? (record row line)
                    (begin
                      (when emacs?
                        (set! trail-cost (+ trail-cost (search--capture-cost row)))
                        (when (> trail-cost search--replacement-budget)
                          (user-error "Replacement plan is too large; use a smaller range")))
                      (ask row line '()))))))
          (search--each iterator (lambda () (if all? 256 32)) visit)))
       (let* ((plan (and edits (edits (list->vector (reverse accepted)))))
              (last (or quit (and (pair? accepted) (vector-ref (car accepted) 1))))
              (changed? (and plan (positive? (vector-length plan)))))
         (unless (search-valid? iterator) (user-error "Search target changed before replacement"))
         (let ((position (if (and last changed?) (copy-marker last #t) last)))
           (unwind-protect
            (begin
              (when changed? (apply-buffer-edits! plan iterator))
              (set! complete? #t)
              (finish! position n lines (and quit #t)))
            (when (markerp position) (set-marker position #f))))))
     (when confirmation
       (search-highlights! #f #f window #f #t)
       (when (and (not complete?) (search-valid? iterator)) (goto-char origin)))
     (search-close! iterator))))

(defvar case-fold-search #t "Whether lowercase searches are case-insensitive.")
(defvar case-replace #t "Whether a lowercase query replacement adopts the case of folded matches.")

(define (search--case) (if case-fold-search 'smart 'sensitive))

(define (search--case-replacement matched replacement)
  (cond ((string=? matched (string-downcase matched)) replacement)
        ((string=? matched (string-upcase matched)) (string-upcase replacement))
        ((string=? matched (string-titlecase matched)) (string-titlecase replacement))
        (else replacement)))

(define (search--literal-edits rows replacement adjust-case?)
  (let ((size 0))
    (vector-map
     (lambda (row)
       (let ((to (if adjust-case?
                     (search--case-replacement (vector-ref (vector-ref row 2) 0) replacement)
                     replacement)))
         (set! size (+ size (string-length to)))
         (when (> size search--replacement-budget)
           (user-error "Replacement plan is too large; use a smaller range"))
         (vector (vector-ref row 0) (vector-ref row 1) to)))
     rows)))

(define-command (query-replace from to)
  "Ask which occurrences of the literal FROM to replace with TO, from point onward. C-g discards the plan."
  (interactive (begin (check-buffer-writable! #t) "*sQuery replace: \nsReplace with: "))
  (check-buffer-writable! #t)
  (check-buffer-writable!)
  (when (string-null? from) (user-error "Search string is empty"))
  (let* ((beg (if (region-active?) (region-beginning) (point)))
         (end (if (region-active?) (region-end) (point-max))))
    (search--plan (search-compile from 'literal (search--case)) (max beg (point-min)) (min end (point-max))
                  'emacs (lambda (row line) #t)
                  (lambda (rows)
                    (search--literal-edits rows to (and case-fold-search case-replace
                                                        (string=? from (string-downcase from))
                                                        (string=? to (string-downcase to)))))
                  (lambda (end n lines quit?)
                    (when end (goto-char end))
                    (message "Replaced ~a occurrence~a" n (if (= n 1) "" "s"))))))
(set-command-cooperative! 'query-replace)
(put 'query-replace 'input-at-origin #t)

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
  "Replace every literal FROM in the active region or after point. \\& and \\0 insert the matched text."
  (interactive (begin (check-buffer-writable! #t) "*sReplace string: \nsReplace with: "))
  (check-buffer-writable! #t)
  (check-buffer-writable!)
  (when (string-null? from) (user-error "Search string is empty"))
  (let ((template (search--replacement-template to))
        (beg (if (region-active?) (region-beginning) (point)))
        (end (if (region-active?) (region-end) (point-max))))
    (save-excursion
      (search--plan
       (search-compile from 'literal (search--case)) (max beg (point-min)) (min end (point-max)) #f
       (lambda (row line) #t)
       (lambda (rows)
         (let ((size (apply + (map (lambda (part) (string-length (if (eq? part #t) from part))) template))))
           (when (> (* (vector-length rows) size) search--replacement-budget)
             (user-error "Replacement plan is too large; use a smaller range")))
         (vector-map
          (lambda (row)
            (let* ((matched (vector-ref (vector-ref row 2) 0))
                   (text (string-join (map (lambda (part) (if (eq? part #t) matched part)) template) "")))
              (vector (vector-ref row 0) (vector-ref row 1) text))) rows))
       (lambda (end n lines quit?) (message "Replaced ~a occurrence~a" n (if (= n 1) "" "s")))))))
(set-command-cooperative! 'replace-string)
(put 'replace-string 'input-at-origin #t)

(define (search--vim-edits replacement rows)
  (let ((rendered (vim-expand-replacements replacement (vector-map (lambda (row) (vector-ref row 2)) rows))))
    (let scan ((i (- (vector-length rows) 1)) (out '()))
      (if (< i 0) (list->vector out)
          (let* ((row (vector-ref rows i)) (text (vector-ref rendered i)))
            (scan (- i 1)
                  (if (string=? text (vector-ref (vector-ref row 2) 0)) out
                      (cons (vector (vector-ref row 0) (vector-ref row 1) text) out))))))))

(define evil--last-substitution #f)
(define evil--substitute-suffix (regexp "^(&?)([cegiInp#lr]*)(?:[ \t]*([0-9]+))?$"))
(define (evil--substitute-flag? flags c) (and (string-index flags c) #t))

(define (evil--substitute-args parsed keep?)
  (let* ((inherit? (or keep? (string=? (cadr parsed) "&")))
         (old (if (and inherit? evil--last-substitution) (vector-ref evil--last-substitution 2) ""))
         (number (cadddr parsed)) (count (and number (string->number number))))
    (when (and number (not (and (integer? count) (> count 0))))
      (user-error "E939: Positive count required"))
    (let scan ((more (string->list (caddr parsed))) (flags (string->list old)))
      (if (null? more) (values (list->string flags) count)
          (let ((c (car more)) (rest (cdr more)))
            (cond
             ((and (memv c '(#\c #\g)) (memv c flags))
              (scan rest (filter (lambda (flag) (not (eqv? flag c))) flags)))
             ((memv c '(#\i #\I))
              (scan rest (cons c (filter (lambda (flag) (not (memv flag '(#\i #\I)))) flags))))
             (else (scan rest (if (memv c flags) flags (cons c flags))))))))))

(define (evil--substitute-range beg end count)
  (if (not count) (values beg end)
      (save-excursion
        (goto-char (max beg (- end 1)))
        (let ((start (line-beginning-position)))
          (forward-line (min count (- (point-max) (point-min))))
          (values start (point))))))

(define (evil--substitute-print flags)
  (let ((number? (evil--substitute-flag? flags #\#)) (list? (evil--substitute-flag? flags #\l)))
    (message "~a~a~a" (if number? (format #f "~a " (line-number-at-pos)) "")
             (buffer-substring (line-beginning-position) (line-end-position)) (if list? "$" ""))))

(define (evil--substitute beg end pattern replacement flags)
  (let* ((old (evil-search-state)) (text (if (or (not pattern) (string-null? pattern)) (vector-ref old 0) pattern))
         (low (max beg (point-min))) (high (min end (point-max)))
         (glob? (evil--substitute-flag? flags #\g)) (count? (evil--substitute-flag? flags #\n))
         (ask? (and (not count?) (evil--substitute-flag? flags #\c)))
         (flags-case (cond ((evil--substitute-flag? flags #\i) "\\c")
                           ((evil--substitute-flag? flags #\I) "\\C") (else "")))
         (previous-line #f) (consumed-end #f) (seen? #f))
    (unless count? (check-buffer-writable!))
    (unless text (user-error "E35: No previous regular expression"))
    (when (> low high) (user-error "E16: Invalid range"))
    (let ((handle (search-compile (string-append flags-case text) 'vim evil-ex-search-case))
          (artificial-end? (and (> high low) (eqv? (char-before high) #\newline))))
      (evil-search-state text (vector-ref old 1))
      (set! evil--last-substitution (vector text replacement flags))
      (search--plan
       handle low high (and ask? 'vim)
       (lambda (row line)
         (let ((start (vector-ref row 0)) (end (vector-ref row 1)))
           (and (or (not artificial-end?) (< start high))
                (not (and (= start end) (eqv? consumed-end start)))
                (begin
                  (set! consumed-end (and (< start end) end))
                  (and (or glob? (not (eqv? line previous-line)))
                       (begin (set! seen? #t) (set! previous-line line) #t))))))
       (and (not count?) (lambda (rows) (search--vim-edits (vector-ref replacement 0) rows)))
       (lambda (end n lines quit?)
         (unless (or seen? (evil--substitute-flag? flags #\e))
           (user-error "E486: Pattern not found: ~a" text))
         (cond
          (count? (message "~a match~a on ~a line~a" n (if (= n 1) "" "es") lines (if (= lines 1) "" "s")))
          (end
           (goto-char end)
           (unless quit? (beginning-of-line) (skip-chars-forward " \t" (line-end-position)))
           (cond ((and (not quit?) (or (evil--substitute-flag? flags #\p) (evil--substitute-flag? flags #\#)
                                       (evil--substitute-flag? flags #\l)))
                  (evil--substitute-print flags))
                 ((or (> n 1) (> lines 1))
                  (message "~a substitution~a on ~a line~a" n (if (= n 1) "" "s") lines (if (= lines 1) "" "s")))))))
       (lambda (row) (vim-retain-replacement-captures row (vector-ref replacement 1)))))))

(define (evil--substitute-suffix-parse flags)
  (or (regexp-match evil--substitute-suffix flags)
      (user-error "E488: Trailing characters in substitute flags: ~a" flags)))

(define (evil--repeat-substitution beg end parsed)
  (let* ((name (evil-ex-name))
         (last (or evil--last-substitution (user-error "E35: No previous regular expression"))))
    (let-values (((flags count) (evil--substitute-args parsed (equal? name "&&"))))
      (let-values (((low high) (evil--substitute-range beg end count)))
        (evil--substitute low high
                          (if (or (equal? name "~") (evil--substitute-flag? flags #\r)) #f (vector-ref last 0))
                          (vector-ref last 1) flags)))))

(define-command (evil-ex-substitute beg end arg)
  "Replace Vim regexp matches in the Ex range. Flags include g (all), c (confirm), i/I (case), n (count), e (quiet miss)."
  (interactive "<L><a>")
  (check-buffer-writable! #t)
  (let* ((arg (or arg "")) (repeat (regexp-match evil--substitute-suffix arg)))
    (if repeat (evil--repeat-substitution beg end repeat)
        (let ((parsed (evil-ex-delimited-arguments arg 2)))
          (let-values (((flags count) (evil--substitute-args (evil--substitute-suffix-parse
                                                              (string-trim (vector-ref parsed 2))) #f)))
            (let-values (((low high) (evil--substitute-range beg end count)))
              (evil--substitute low high (vector-ref parsed 0)
                                (vim-prepare-replacement (or (vector-ref parsed 1) "")
                                                         (and evil--last-substitution (vector-ref evil--last-substitution 1)))
                                flags)))))))
(define-command (evil-ex-repeat-substitute beg end flags)
  "Repeat the last substitution on the given lines. && keeps its flags; ~ uses the last search pattern."
  (interactive "<L><a>")
  (check-buffer-writable! #t)
  (evil--repeat-substitution beg end (evil--substitute-suffix-parse (or flags ""))))
(for-each (lambda (cmd)
            (set-command-cooperative! cmd) (put cmd 'input-at-origin #t)
            (put cmd 'ex-project #t) (put cmd 'evil-repeat 'abort))
          '(evil-ex-substitute evil-ex-repeat-substitute))

(define (search--probe pattern low high from direction limit)
  (let ((iterator (search-open pattern low high from direction)))
    (unwind-protect (search-next iterator limit 3)
                    (search-close! iterator))))

(define (search--sample pattern low high from direction limit)
  (vector-ref (search--probe pattern low high from direction limit) 1))

(define (evil--search-no-stop? at from)
  "#t if Normal state would not stop at AT: after the last line break, or at the end of the line whose last character is FROM."
  (save-excursion
    (goto-char at)
    (if (bolp) (and (eobp) (not (bobp)))
        (and from (eolp) (= at (+ from 1))))))

(define (evil--search-position pattern low high origin direction wrap? again? landing)
  (define (first-from start wrapped?)
    (let ((row (search--first pattern low high start direction)))
      (if (and row
               (or (and (evil-normal-state?)
                        (evil--search-no-stop? (vector-ref row 0) (and again? (not wrapped?) origin)))
                   ;; When repeated, not a match whose offset leads to where the search began, or behind it.
                   (and landing (not wrapped?) (<= (* direction (- (landing row) origin)) 0))))
          (first-from (+ (vector-ref row 0) direction) wrapped?)
          row)))
  (let ((row (first-from (+ origin direction) #f)))
    (cond (row (cons row #f))
          (wrap? (let ((wrapped (first-from (if (positive? direction) low high) #t)))
                   (and wrapped (cons wrapped #t))))
          (else #f))))

(define evil--search-offset-form (regexp "^([esb]?)([-+]?)([0-9]*)$"))

(define (evil--search-offset text)
  "The offset TEXT of a search as (TYPE . LANDING): the motion's type, and a procedure from a match to its place."
  (let* ((form (or (regexp-match evil--search-offset-form text)
                   (user-error "Invalid search offset: ~a (in a pattern, / is \\/)" text)))
         (sign (caddr form)) (digits (cadddr form))
         (count (cond ((not (string-null? digits)) (string->number (string-append sign digits)))
                      ((string=? sign "+") 1) ((string=? sign "-") -1) (else 0)))
         (low (point-min)) (high (point-max)))
    (if (string-null? (cadr form))
        (cons 'line (lambda (row)
                      (let ((line (+ count (line-number-at-pos (vector-ref row 0)))))
                        (max low (%absolute-line-position (max 1 (min line (ex--last-line low high))))))))
        (cons 'inclusive
              (lambda (row)
                (let ((start (vector-ref row 0)))
                  (grapheme-offset-position
                   (if (string=? (cadr form) "e") (grapheme-start-position (max start (- (vector-ref row 1) 1))) start)
                   count (if (negative? count) low (max start (- high 1))))))))))

(define (evil--paint-search pattern current)
  ;; Automatic highlights are a bounded sample. A complex/large regexp can
  ;; still be accepted via its worker, but repaint never executes that regexp.
  (let ((rows (ignore-errors (search--sample pattern (point-min) (point-max) (point-min) 1 256))))
    (search-highlights! (or rows #()) current #f 'evil-ex-search-highlight-all)))

(define (evil--search count query direction offset)
  "Go to the COUNTth match of QUERY, of the last pattern if empty, or to the next one of the last search if #f."
  (let* ((old (evil-search-state)) (text (if (or (not query) (string-null? query)) (vector-ref old 0) query))
         (place (and (not (string-null? offset)) (evil--search-offset offset)))
         ;; As in Vim and Evil, only an offset within the line keeps n from finding the same match again.
         (landing (and place (eq? (car place) 'inclusive) (cdr place)))
         (low (point-min)) (high (point-max)))
    (unless text (user-error "E35: No previous regular expression"))
    (let ((pattern (search-compile text 'vim evil-ex-search-case)) (last #f) (wrapped? #f) (at (point)))
      (when query (evil-search-state text direction offset))
      (do ((i (or count 1) (- i 1))) ((<= i 0))
        (let ((candidate (evil--search-position pattern low high at direction evil-search-wrap (not query) (and (not last) (or (not query) (string-null? query)) landing))))
          (unless candidate (user-error "E486: Pattern not found: ~a" text))
          (set! last (car candidate))
          (set! at (vector-ref last 0))
          (set! wrapped? (or wrapped? (cdr candidate)))))
      (goto-char (if (and place last) ((cdr place) last) at))
      (when place (set! evil-this-type (car place)))
      (evil--paint-search pattern last)
      (message "~a" (if wrapped?
                        (if (positive? direction) "search hit BOTTOM, continuing at TOP" "search hit TOP, continuing at BOTTOM")
                        (let ((prompt (if (positive? direction) "/" "?")))
                          (string-append prompt text (if place (string-append prompt offset) "")))))))
  #f)

(define (evil--split-search query direction)
  "What was typed after / or ? as #(PATTERN OFFSET). Nothing at all is the last pattern with its offset."
  (if (string-null? query) (vector query (vector-ref (evil-search-state) 2))
      (evil-ex-delimited-arguments (string-append (if (positive? direction) "/" "?") query) 1)))

(define (evil--search-typed count query direction)
  (let ((parts (evil--split-search query direction)))
    (evil--search count (vector-ref parts 0) direction (vector-ref parts 1))))

(define (evil--read-search direction)
  (let ((origin (point)) (window (selected-window)))
    (unwind-protect
     (read-minibuffer-string
      (if (positive? direction) "/" "?") #f
      (lambda (text)
        (search-highlights! #f #f #f #f #t)
        (unless (string-null? text)
          (ignore-errors
            (let* ((typed (vector-ref (evil--split-search text direction) 0))
                   (handle (search-compile (if (string-null? typed) (vector-ref (evil-search-state) 0) typed) 'vim evil-ex-search-case))
                   (low (point-min)) (high (point-max))
                   (result (search--probe handle low high (+ origin direction) direction 1))
                   (hits (vector-ref result 1))
                   (first (if (and (zero? (vector-length hits)) evil-search-wrap (eq? (vector-ref result 0) 'done))
                              (search--sample handle low high (if (positive? direction) low high) direction 1)
                              hits)))
              (search-highlights! (or (ignore-errors (search--sample handle low high low 1 256)) #())
                                  (and (> (vector-length first) 0) (vector-ref first 0)) #f #f #t)))))
      "vim-search" #t)
     (search-highlights! #f #f window #f #t))))

(evil-define-motion (evil-search-forward count pattern)
  "Search forward for the Vim regexp PATTERN (/). An offset may follow it: /RE/e+1 (from the end), /RE/s-1 (start), /RE/2 (lines)."
  (interactive (list (prefix-numeric-value current-prefix-arg) (evil--read-search 1))) #:jump
  (evil--search-typed count pattern 1))
(evil-define-motion (evil-search-backward count pattern)
  "Search backward for the Vim regexp PATTERN (?). An offset may follow it: ?RE?e+1 (from the end), ?RE?s-1 (start), ?RE?2 (lines)."
  (interactive (list (prefix-numeric-value current-prefix-arg) (evil--read-search -1))) #:jump
  (evil--search-typed count pattern -1))
(for-each (lambda (cmd) (put cmd 'input-at-origin #t)) '(evil-search-forward evil-search-backward))
(evil-define-motion (evil-search-next . counts)
  "Repeat the last search in the same direction (n)." #:jump
  (let ((last (evil-search-state)))
    (evil--search (and (pair? counts) (car counts)) #f (vector-ref last 1) (vector-ref last 2))))
(evil-define-motion (evil-search-previous . counts)
  "Repeat the last search in the other direction (N)." #:jump
  (let ((last (evil-search-state)))
    (evil--search (and (pair? counts) (car counts)) #f (- (vector-ref last 1)) (vector-ref last 2))))

(define (evil--search-word count direction #!optional anywhere?)
  (let* ((low (max (point-min) (line-beginning-position))) (high (min (point-max) (line-end-position)))
         (word (vim-keyword-bounds (point) low high)))
    (unless word (user-error "E348: No string under cursor"))
    (let ((beg (vector-ref word 0)) (end (vector-ref word 1)))
      (goto-char beg)
      (let ((text (buffer-substring beg end)))
        (evil--search count (if anywhere? text (string-append "\\<" text "\\>")) direction "")))))

(evil-define-motion (evil-search-word-forward . counts)
  "Search forward for the word under point (*)." #:jump
  (evil--search-word (and (pair? counts) (car counts)) 1))
(evil-define-motion (evil-search-word-backward . counts)
  "Search backward for the word under point (#)." #:jump
  (evil--search-word (and (pair? counts) (car counts)) -1))
(evil-define-motion (evil-search-unbounded-word-forward . counts)
  "Search forward for the word under point, also within words (g*)." #:jump
  (evil--search-word (and (pair? counts) (car counts)) 1 #t))
(evil-define-motion (evil-search-unbounded-word-backward . counts)
  "Search backward for the word under point, also within words (g#)." #:jump
  (evil--search-word (and (pair? counts) (car counts)) -1 #t))

(define (evil--next-match at)
  "Bounds of the match of the last search at AT, else of the next one, as a text object's range."
  (let ((text (or (vector-ref (evil-search-state) 0) (user-error "E35: No previous regular expression")))
        (low (point-min)) (high (point-max)))
    (let* ((pattern (search-compile text 'vim evil-ex-search-case))
           (iterator (search-open pattern low high (max low (line-beginning-position)) 1))
           (size 0) ; Of a batch: small at first, for the match is mostly near, and the text after it long.
           (row (or (unwind-protect
                     (call/ec
                      (lambda (found)
                        (search--each iterator (lambda () (set! size (min 128 (+ size size 1))) size)
                                      (lambda (row) (when (> (vector-ref row 1) at) (found row))))
                        #f))
                     (search-close! iterator))
                    (and evil-search-wrap (search--first pattern low high low 1))
                    (user-error "E486: Pattern not found: ~a" text))))
      (list (vector-ref row 0) (vector-ref row 1) 'exclusive))))

(evil-define-text-object (evil-next-match count)
  "The match of the last search at point, or the next one (gn): cgn changes it, and . the one after."
  (evil--next-match (point)))
(define-command (evil-select-next-match)
  "Select the match of the last search at point, or the next one (gn). In Visual state, extend the selection to the end of the next match."
  (if (evil-visual-state?)
      (goto-char (max (point-min) (- (cadr (evil--next-match (+ (point) 1))) 1)))
      (let ((match (evil--next-match (point))))
        (evil-select-region (car match) (cadr match)))))

(for-each set-command-cooperative!
          '(evil-search-forward evil-search-backward evil-search-next evil-search-previous
                                evil-search-word-forward evil-search-word-backward
                                evil-search-unbounded-word-forward evil-search-unbounded-word-backward
                                evil-next-match evil-select-next-match))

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

;; These read the whole displayed composition, not the language of the hit at
;; point. A wait still belongs to the original window and display revision.
(for-each (lambda (cmd) (put cmd 'list-search-display #t))
          '(isearch-forward isearch-backward occur highlight-all evil-search-forward evil-search-backward
                            evil-search-next evil-search-previous evil-search-word-forward evil-search-word-backward
                            evil-search-unbounded-word-forward evil-search-unbounded-word-backward
                            evil-next-match evil-select-next-match))

(provide 'search)
