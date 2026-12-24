;;; Grammar and spelling for text that is written, not programmed: a prompt for an agent, or any Markdown file with
;;; M-x writing-mode. harper-ls (scm/lsp.scm) reads the text on this machine and nothing leaves it. This says what of
;;; its findings is worth a mark, draws a quiet line under that, and puts one right with a key.

;; Rules that say nothing of use in a text typed fast for a reader who takes it as it is.
(defvar writing-rules-off '("SentenceCapitalization" "CapitalizePersonalPronouns" "Dashes" "LongSentences" "Spaces" "NoFrenchSpaces"
                            "EllipsisLength" "UseEllipsisCharacter" "UnclosedQuotes" "QuoteSpacing" "DiscourseMarkers" "OrthographicConsistency" "Gonna" "Wanna")
  "Rules of harper whose findings are not marked, by name. Those that write a short word out (Expand...) never are.")
(defvar writing-known? #f "In a buffer, a procedure of a word: whether it needs no mark, though harper does not know it.")
(defvar writing-changed-hook '() "Run after the first mark came or the last one went.")

(define writing--left '())                      ; (CODE . TEXT) of what was left as it is, until Edwin ends
;; Each buffer has its own of these.
(define writing--marks '())                     ; the faults that are drawn
(define writing--held #f)                       ; where the word being typed is that waits for its mark, as markers (START . END)
(define writing--from #f)                       ; where the cursor was when putting right began
(define writing--off? #f)                       ; whether the marks are taken away for now
(define writing--places '())                    ; the markers around the fault whose offers are shown
(define writing--kept #f)                       ; the fault whose word was chosen to be kept
(define writing--why #f)                        ; what is wrong with the fault whose offers are shown

(define (writing--text d) (vector-ref d 4))
(define writing--space (regexp "[\\s()\"“”,;]"))
(define writing--program (regexp "[/\\\\_@#$=~<>|+0-9]|^-|.\\.\\w|[a-z][A-Z]"))
(define writing--gap (regexp "\\s+"))
(define writing--quoted (regexp "^\\s*>"))
(define writing--beyond (regexp "[^\\p{L}\\p{M}'’]" "u"))
(define (writing--space? line p) (regexp-match writing--space (substring line p (+ p 1))))
;; What stands around the text of D without a space.
(define (writing--around d)
  (let* ((line (vector-ref d 5)) (at (vector-ref d 6)) (hi (string-length line)))
    (substring line
               (let loop ((s at)) (if (or (= s 0) (writing--space? line (- s 1))) s (loop (- s 1))))
               (let loop ((e (min hi (+ at (string-length (writing--text d)))))) (if (or (>= e hi) (writing--space? line e)) e (loop (+ e 1)))))))
;; What stands before D in its line, the spaces between them left out: its last character, or #f.
(define (writing--before d)
  (let loop ((p (- (vector-ref d 6) 1)))
    (and (>= p 0) (let ((c (substring (vector-ref d 5) p (+ p 1)))) (if (regexp-match writing--gap c) (loop (- p 1)) c)))))
;; A word harper does not know; one that could be two words it does know, or begins with un, has a rule of its own.
(define (writing--spelling? d) (member (vector-ref d 2) '("SpellCheck" "SplitWords" "WrongNegative")))
(define (writing--reason d) (if (writing--spelling? d) (format #f "harper does not know “~a”" (writing--text d)) (vector-ref d 3)))
;; Where a line begins of which harper does not know a third of the words, and three at least: it is not in English.
(define (writing--line d) (- (vector-ref d 0) (vector-ref d 6)))
(define (writing--foreign unknown)
  (define lines (make-equal-hash-table))        ; how many are unknown in a line, and the line
  (for-each (lambda (d) (hash-table-update!/default lines (writing--line d) (lambda (n) (cons (+ (car n) 1) (vector-ref d 5))) '(0 . ""))) unknown)
  (filter (lambda (line)
            (let ((n (hash-table-ref/default lines line #f)))
              (and (>= (car n) 3) (>= (* 3 (car n)) (length (regexp-split writing--gap (string-trim (cdr n))))))))
          (hash-table-keys lines)))
(define (writing--worth? d foreign)
  (let ((code (vector-ref d 2)) (text (writing--text d)))
    (not (or (string=? text "") (member code writing-rules-off) (string-prefix? "Expand" code) (memv (writing--line d) foreign)
             (regexp-match writing--quoted (vector-ref d 5))     ; someone else's words
             (member (cons code text) writing--left)
             (and (not (regexp-match writing--space text)) (regexp-match writing--program (writing--around d)))
             (and (writing--spelling? d)
                  (or (and writing-known? (writing-known? text))
                      ;; a name
                      (let ((before (writing--before d)))
                        (and before (not (string-contains ".!?:*#-" before)) (not (string=? (substring text 0 1) (string-downcase (substring text 0 1))))))))))))
;; What deserves a mark in the current buffer, narrowed or not, as #(START END CODE MESSAGE TEXT LINE COLUMN); and of that what can be gone to.
(define (writing--faults)
  (if writing--off? '()
      (let* ((all (vector->list (%eglot-diagnostics))) (foreign (writing--foreign (filter writing--spelling? all))))
        (filter (lambda (d) (writing--worth? d foreign)) all))))
(define (writing--seen? d) (and (>= (vector-ref d 0) (point-min)) (<= (vector-ref d 1) (point-max))))
(define (writing--seen faults) (filter writing--seen? faults))

(define (writing--typing? d) (and (not (evil-normal-state?)) (<= (vector-ref d 0) (point) (vector-ref d 1)) (writing--seen? d)))
;; A marker moves with every edit for as long as the buffer lives, unless it is let go.
(define (writing--release! markers) (for-each (lambda (m) (set-marker m #f)) markers))
(define (writing--draw!)
  (let* ((faults (writing--faults)) (held (find writing--typing? faults)) (shown (remove writing--typing? faults)) (some? (pair? writing--marks)))
    (when writing--held (writing--release! (list (car writing--held) (cdr writing--held))))
    (setq-local writing--held (and held (cons (copy-marker (vector-ref held 0)) (copy-marker (vector-ref held 1)))))
    (%text-face-ranges 'writing-mark shown)
    (setq-local writing--marks shown)
    (unless (eq? some? (pair? shown)) (run-hooks 'writing-changed-hook))))
(define (writing--changed b) (with-current-buffer b (when writing-enabled (writing--draw!))))
;; The word being typed gets its mark once the cursor is past it. What is wrong stays to be read while the offers are looked through.
(define (writing--past? start end)
  (or (evil-normal-state?) (< (point) start) (< end (point-min)) (> (- (point) end) 30)
      (and (> (point) end) (regexp-match writing--beyond (buffer-substring end (point))))))
(define (writing--after-command)
  (when (and writing--held writing-enabled (writing--past? (marker-position (car writing--held)) (marker-position (cdr writing--held)))) (writing--draw!))
  (when writing--why
    (if (memq this-command '(corfu-next corfu-previous)) (message "~a" writing--why)
        (unless (eq? this-command 'writing-fix) (setq-local writing--why #f)))))

(define-command (writing-toggle) "Take the marks of faults away, or show them again (M-S)." (interactive)
  (setq-local writing--off? (not writing--off?))
  (writing--draw!)
  (message (if writing--off? "Faults are not marked" "Faults are marked"))
  #f)
(define-minor-mode writing-mode
  "Mark faults of grammar and spelling in the buffer with a quiet line under them. M-s goes to one and offers what
to put there, M-S takes the marks away and back; in Normal state ]s and [s go to the next and the one before, z= offers, zg keeps a word."
  :pretty "Writing"
  (setq-local eglot-quiet #t)                    ; and when turned off: then there is nothing to see at all
  (setq-local eglot-diagnostics-function (and writing-enabled writing--changed))
  (if writing-enabled
      (begin (add-hook! 'post-command-hook writing--after-command) (writing--draw!))
      (begin (%text-face-ranges 'writing-mark '()) (setq-local writing--marks '()) (run-hooks 'writing-changed-hook))))

;;;; Going to one and putting it right
(define (writing--need)
  (let ((faults (writing--seen (writing--faults)))) (when (null? faults) (user-error "Nothing is marked")) faults))
;; Where typing goes on the end of a word is still at it; in Normal state the cursor is on the character after.
(define (writing--here faults)
  (find (lambda (d) (and (<= (vector-ref d 0) (point)) ((if (evil-normal-state?) < <=) (point) (vector-ref d 1)))) faults))
(define (writing--after faults from) (or (find (lambda (d) (> (vector-ref d 0) from)) faults) (car faults)))
(define-command (writing-next) "Go to the next marked fault, from the last one to the first (]s)." (interactive)
  (let ((d (writing--after (writing--need) (point)))) (goto-char (vector-ref d 0)) (message "~a" (writing--reason d))) #f)
(define-command (writing-previous) "Go to the marked fault before, from the first one to the last ([s)." (interactive)
  (let* ((faults (reverse (writing--need))) (d (or (find (lambda (d) (<= (vector-ref d 1) (point))) faults) (car faults))))
    (goto-char (vector-ref d 0)) (message "~a" (writing--reason d))) #f)

;; TEXT for START to END; when nothing else is marked, back to where it began.
(define (writing--put! start end text)
  (let ((more (remove (lambda (x) (<= (vector-ref x 0) start end (vector-ref x 1))) (writing--seen (writing--faults)))))
    (goto-char start) (delete-region start end) (insert text)
    (%eglot-send-changes)
    (writing--done! more)))
(define (writing--done! more) (when (and (null? more) writing--from) (goto-char writing--from)))
(define (writing--keep! d)
  (let* ((text (writing--text d)) (more (remove (lambda (x) (string=? (writing--text x) text)) (writing--seen (writing--faults)))))
    (%eglot-execute-command "HarperAddToUserDict" (vector text 'document))
    (writing--done! more)
    (message "“~a” is a word from now on" text)))
(define (writing--leave! d)
  (set! writing--left (cons (cons (vector-ref d 2) (writing--text d)) writing--left))
  (writing--draw!)
  (writing--done! (writing--seen writing--marks)))
;; How far TO is from the typed FROM. Two letters swapped or an apostrophe left out is the likeliest slip, then a letter
;; left out or too many, then another letter in its place.
(define (writing--far from to)
  (let* ((a (string-downcase from)) (b (string-downcase to)) (n (string-length b)))
    (define (added c) (case c ((#\' #\’) 1) ((#\space) 3) (else 2)))
    (define (row-of i before last)                ; the costs of the first I letters of A against each beginning of B
      (let ((row (make-vector (+ n 1) (* 2 i))) (c (string-ref a (- i 1))))
        (do ((j 1 (+ j 1))) ((> j n) row)
          (let ((d (string-ref b (- j 1))))
            (vector-set! row j (min (+ (vector-ref last j) 2) (+ (vector-ref row (- j 1)) (added d)) (+ (vector-ref last (- j 1)) (if (char=? c d) 0 3))
                                    (if (and before (> j 1) (char=? c (string-ref b (- j 2))) (char=? d (string-ref a (- i 2)))) (+ (vector-ref before (- j 2)) 1) 1000)))))))
    (let ((first (make-vector (+ n 1) 0)))
      (do ((j 1 (+ j 1))) ((> j n)) (vector-set! first j (+ (vector-ref first (- j 1)) (added (string-ref b (- j 1))))))
      (let loop ((i 1) (before #f) (last first))
        (if (> i (string-length a)) (vector-ref last n) (loop (+ i 1) last (row-of i before last)))))))
;; What harper would put for D, for an unknown word the likeliest first; what is too long for a word stays as harper has it.
(define (writing--replacements d)
  (let ((rs (vector->list (%eglot-replacements (vector-ref d 0) (vector-ref d 1)))))
    (define (word? text) (<= (string-length text) 40))
    (if (and (writing--spelling? d) (word? (writing--text d)) (every (lambda (r) (word? (vector-ref r 2))) rs))
        (map cdr (sort (map (lambda (r) (cons (writing--far (writing--text d) (vector-ref r 2)) r)) rs) (lambda (x y) (< (car x) (car y)))))
        rs)))
(define (writing--offer! d)
  (let* ((start (vector-ref d 0)) (end (vector-ref d 1)) (offers (make-equal-hash-table)) (names '()))
    (define (offer! name act) (unless (hash-table-contains? offers name) (hash-table-set! offers name act) (set! names (cons name names))))
    (writing--release! writing--places)
    (setq-local writing--places (list (copy-marker start) (copy-marker end)))
    (define places writing--places)
    (goto-char (if (evil-normal-state?) start end))
    (for-each (lambda (r)
                (let* ((s (vector-ref r 0)) (e (vector-ref r 1))
                       (now (string-append (if (< start s) (buffer-substring start s) "") (vector-ref r 2) (if (< e end) (buffer-substring e end) ""))))
                  (offer! (if (string=? (string-trim now) "") "(nothing)" now)
                          (lambda ()
                            (unless (string=? (buffer-substring (car places) (cadr places)) (writing--text d)) (user-error "The text here has changed"))
                            (let ((moved (- (marker-position (car places)) start)))
                              (writing--put! (+ s moved) (+ e moved) (vector-ref r 2)))))))
              (writing--replacements d))
    (when (writing--spelling? d) (offer! (format #f "keep “~a” as a word" (writing--text d)) (lambda () (setq-local writing--kept d) (call-interactively 'writing-keep-word))))
    (offer! "leave it" (lambda () (writing--leave! d)))
    (show-completion-candidates start (reverse names) (lambda (name) ((hash-table-ref offers name))))
    (setq-local writing--why (writing--reason d))
    (message "~a" writing--why)))
(define-command (writing-fix)
  "Offer what to put for the marked fault at point, else for the next one; again goes on to the one after (M-s, z=)."
  (interactive)
  (let ((passed? (memq last-command '(writing-fix corfu-next corfu-previous))) (faults (writing--need)))
    (unless (and writing--from (or passed? (eq? last-command 'corfu-insert)))
      (when writing--from (writing--release! (list writing--from)))
      (setq-local writing--from (copy-marker (point) #t)))
    (writing--offer! (or (and (not passed?) (writing--here faults)) (writing--after faults (point)))))
  #f)
(define-command (writing-keep-word)
  "Keep the marked word at point: harper adds it to its list of your words (zg)."
  (interactive)
  (let ((d (or writing--kept (writing--here (filter writing--spelling? (writing--seen (writing--faults)))) (user-error "No unknown word here"))))
    (setq-local writing--kept #f)
    (writing--keep! d))
  #f)
(for-each set-command-cooperative! '(writing-fix writing-keep-word))
(define-key writing-mode-map "M-s" 'writing-fix)
(define-key writing-mode-map "M-S" 'writing-toggle)
(evil-define-key 'normal 'writing-mode "] s" 'writing-next "[ s" 'writing-previous "z =" 'writing-fix "z g" 'writing-keep-word)
(provide 'writing)
