;;; evil.scm --- Vim states and keys for Edwin

;; This file is the Vim layer.  The JavaScript core supplies the
;; machinery: states and their keymaps, the operator-pending reader,
;; registers, the . history, macros, / search and the : command line.
;; Every key is bound here, and every motion, text object and operator
;; is defined here, in Scheme.  Change one, then :w and :so to apply it.
;;
;; Commands read their arguments through interactive codes:
;;   <c>  the count, or #f           <x>  the register, or #f
;;   <R>  BEG END TYPE of the motion or text object typed next,
;;        or of the selection in Visual state
;;   <r>  BEG END only               <C>  a character typed next
;;   <L>  BEG END of the ex range, by default the current line
;;   <%>  the same, by default the whole buffer
;;   <%?> the same, by default #f and #f
;;   <a>  the ex argument            <!>  #t after a !
;;   <f>  the ex argument as a file name, with % and # expanded
;;   <F>  the same, or for # by itself the last file's buffer
;;
;; TYPE is exclusive, inclusive, line or block.  BEG and END are
;; already adjusted, so the text is always (buffer-substring BEG END).

;;;; Definers

(define-syntax evil-define-motion
  (syntax-rules (interactive :type :jump)
    ((_ (name . args) doc (interactive spec) #:type type #:jump body ...)
     (begin (define-command (name . args) doc (interactive spec) body ...)
            (set-procedure-property! name 'evil-motion-type 'type)
            (set-procedure-property! name 'evil-jump #t) 'name))
    ((_ (name . args) doc (interactive spec) #:type type body ...)
     (begin (define-command (name . args) doc (interactive spec) body ...)
            (set-procedure-property! name 'evil-motion-type 'type) 'name))
    ((_ (name . args) doc (interactive spec) #:jump body ...)
     (begin (define-command (name . args) doc (interactive spec) body ...)
            (set-procedure-property! name 'evil-motion-type 'exclusive)
            (set-procedure-property! name 'evil-jump #t) 'name))
    ((_ (name . args) doc (interactive spec) body ...)
     (begin (define-command (name . args) doc (interactive spec) body ...)
            (set-procedure-property! name 'evil-motion-type 'exclusive) 'name))
    ((_ (name . args) doc #:type type #:jump body ...)
     (evil-define-motion (name . args) doc (interactive "<c>") #:type type #:jump body ...))
    ((_ (name . args) doc #:type type body ...)
     (evil-define-motion (name . args) doc (interactive "<c>") #:type type body ...))
    ((_ (name . args) doc #:jump body ...)
     (evil-define-motion (name . args) doc (interactive "<c>") #:jump body ...))
    ((_ (name . args) doc body ...)
     (evil-define-motion (name . args) doc (interactive "<c>") body ...))))

(define-syntax evil-define-text-object
  (syntax-rules ()
    ((_ (name . args) doc body ...)
     (begin (define-command (name . args) doc (interactive "<c>")
              (evil--apply-text-object (begin body ...)))
            (set-procedure-property! name 'evil-text-object #t) 'name))))

(define-syntax evil-define-operator
  (syntax-rules (interactive :no-repeat)
    ((_ (name . args) doc #:no-repeat (interactive spec) body ...)
     (begin (define-command (name . args) doc (interactive spec) body ...)
            (set-procedure-property! name 'evil-operator #t)
            (set-procedure-property! name 'evil-repeat 'abort) 'name))
    ((_ (name . args) doc (interactive spec) body ...)
     (begin (define-command (name . args) doc (interactive spec) body ...)
            (set-procedure-property! name 'evil-operator #t) 'name))
    ((_ (name . args) doc body ...)
     (begin (define-command (name . args) doc (interactive "<R>") body ...)
            (set-procedure-property! name 'evil-operator #t) 'name))))

(define-syntax evil-define-command
  (syntax-rules (interactive :no-repeat)
    ((_ (name . args) doc #:no-repeat (interactive spec) body ...)
     (begin (define-command (name . args) doc (interactive spec) body ...)
            (set-procedure-property! name 'evil-repeat 'abort) 'name))
    ((_ (name . args) doc #:no-repeat body ...)
     (begin (define-command (name . args) doc body ...)
            (set-procedure-property! name 'evil-repeat 'abort) 'name))
    ((_ (name . args) doc (interactive spec) body ...)
     (define-command (name . args) doc (interactive spec) body ...))
    ((_ (name . args) doc body ...)
     (define-command (name . args) doc body ...))))

(define (evil-ex-define-cmd name command)
  "Make the ex command NAME run COMMAND.
Brackets mark the part that may be left out, as in \"w[rite]\"."
  (let ((entry (assoc name evil-ex-commands)))
    (if entry
        (set-cdr! entry command)
        (set! evil-ex-commands (append evil-ex-commands (list (cons name command)))))
    command))

(define (evil--define-own-ex-cmd name command)
  "Make the ex command NAME run Edwin's COMMAND, which refuses a range that it would ignore."
  (put command 'evil-ex-own #t)
  (evil-ex-define-cmd name command))

(define (evil--bind map . bindings)
  "Bind each KEY DEF pair of BINDINGS in MAP."
  (let loop ((b bindings))
    (when (pair? b)
      (define-key map (car b) (cadr b))
      (loop (cddr b)))))

;;;; Helpers

(define (evil--first-non-blank)
  "Move point to the first non-blank character of this line."
  (beginning-of-line)
  (skip-chars-forward " \t"))

(define (evil--empty-line?)
  "#t if point is on an empty line."
  (save-excursion (beginning-of-line) (= (point) (text--content-end (line-end-position)))))

(define (evil--blank-line?)
  "#t if the line at point holds only blanks."
  (save-excursion (beginning-of-line) (looking-at "[ \t]*$")))

(define (evil--cls #!optional pos big)
  "Word class of the character at POS: 0 blank, 1 word, 2 other, 3 newline, 4 none."
  (evil--class (char-after (or pos (point))) big))

(define (evil--line-indentation #!optional offset)
  "The leading blanks of the line OFFSET lines away from point."
  (save-excursion
    (forward-line (or offset 0))
    (buffer-substring (point) (begin (skip-chars-forward " \t") (point)))))

(define (evil--lines count #!optional editing?)
  "BEG and END of COUNT whole lines from point, as a list."
  (or (and editing? (evil--list-whole-lines (point) (or count 1)))
      (list (line-beginning-position)
            (min (point-max) (+ 1 (line-end-position (or count 1)))))))

(define (evil--whole-lines beg end #!optional editing?)
  "BEG and END grown to whole lines, as a list."
  (or (and editing? (evil--list-whole-lines beg 1 (max beg (- end 1))))
      (list (save-excursion (goto-char beg) (line-beginning-position))
            (save-excursion (goto-char (max beg (- end 1)))
                            (min (point-max) (+ 1 (line-end-position)))))))

(define (evil--invert-char-case c)
  "C in the other case, one letter for one, as in Vim: ß gives ẞ, not SS, and a letter with no such form stays."
  (if (char-upper-case? c)
      (string-downcase (string c))
      (let ((up (string-upcase (string c))) (n (char->integer c)))
        (if (= (string-length up) (string-length (string c)))
            up
            ;; ẞ, and the Greek capitals with iota, which stand 8 or 9 after the small letters
            (string (or (find (lambda (capital) (equal? (string-downcase (string capital)) (string c)))
                              (map integer->char (list #x1E9E (+ n 8) (+ n 9))))
                        c))))))

(define (evil--rot13-char c)
  (let ((n (char->integer c)))
    (cond ((and (>= n 97) (<= n 122)) (integer->char (+ 97 (modulo (+ (- n 97) 13) 26))))
          ((and (>= n 65) (<= n 90)) (integer->char (+ 65 (modulo (+ (- n 65) 13) 26))))
          (else c))))

;;;; Visual selection corners

(define (evil--place-corners cursor anchor)
  (unless (and (= cursor (grapheme-start-position cursor))
               (= anchor (grapheme-start-position anchor)))
    (user-error "A visual corner splits a grapheme"))
  (set-marker (mark-marker) anchor)
  (goto-char cursor)
  #f)

(define-command (evil-visual-exchange-corners)
  "Move point to the other end of the selection."
  (let ((anchor (mark)))
    (when anchor
      (evil--place-corners
       (grapheme-start-position (max (point-min) (min (point-max) anchor)))
       (grapheme-start-position (point)))))
  #f)

(define-command (evil-visual-rotate)
  "In a block, move point to the other side of the same line."
  (if (eq? (evil-visual-kind) 'block)
      (let ((cursor (point)) (anchor (mark)))
        (when anchor
          (evil--place-corners
           (vector-ref (display-row-at cursor (displayed-column-at anchor)) 2)
           (vector-ref (display-row-at anchor (displayed-column-at cursor)) 2))))
      (evil-visual-exchange-corners))
  #f)

;;;; Motions: characters and lines

(evil-define-motion (evil-backward-char count)
  "Move left COUNT characters, staying on this line (h)."
  (let ((bol (max (point-min) (line-beginning-position))))
    (when (and (<= (point) bol) (not (evil-operator-state?))) (signal 'beginning-of-line))
    (goto-char (grapheme-offset-position (point) (- (or count 1)) bol))))

(evil-define-motion (evil-forward-char count)
  "Move right COUNT characters, staying on this line (l)."
  (let* ((eol (min (point-max) (text--content-end (line-end-position))))
         (bol (max (point-min) (line-beginning-position)))
         (limit (if (or (evil-operator-state?) (evil-insert-state?) (evil-visual-state?)) eol
                    (grapheme-offset-position eol -1 bol))))
    (when (and (>= (point) limit) (not (evil-operator-state?))) (signal 'end-of-line))
    (goto-char (grapheme-offset-position (point) (or count 1) limit))))

(define (evil--after-tab p beg column)
  "P, or the place after the tab at P if COLUMN of the row from BEG is inside that tab."
  (if (and (eqv? (char-after p) #\tab) (< (- (displayed-column-at p) (displayed-column-at beg)) column)) (+ p 1) p))

(define (evil--line-move count #!optional noerror kind)
  (let ((n (motion--count count)) (kind (or kind 'visible)))
    (unless (zero? n)
      (let* ((origin (point)) (target (capture-buffer-edit-target))
             (goal (if (eq? this-command 'evil-end-of-line) 'end (window-goal-column kind)))
             (requested (motion--row target origin n kind (if (eq? goal 'end) 'edge goal)))
             ;; The virtual insertion row after a final LF is not a Vim text row.
             (phantom? (and (positive? n) (< origin (point-max))
                            (= (vector-ref requested 0) (point-max))
                            (eqv? (char-before (point-max)) #\newline)))
             (short (+ (vector-ref requested 5) (if phantom? 1 0)))
             (row (if (and phantom? (not (= short n)))
                      (motion--row target (point-max) -1 kind
                                   (if (eq? goal 'end) 'edge (vector-ref requested 3)))
                      requested))
             (end (vector-ref row 1)))
        (if (= short n)
            (unless noerror (motion--boundary n))
            (let* ((beg (vector-ref row 0))
                   (p (if (eq? goal 'end) end (evil--after-tab (vector-ref row 4) beg (vector-ref row 3))))
                   (last-char (and (= p end) (> end beg)
                                   (or (equal? end (vector-ref row 2))
                                       (evil-normal-state?) (evil-motion-state?)))))
              (goto-char (if last-char (grapheme-offset-position end -1 beg) p))
              (unless (evil-operator-state?)
                (window-goal-column kind (if (eq? goal 'end) 'end (vector-ref row 3))))
              (when (eq? kind 'screen) (set! evil-this-type 'exclusive)))))))
  #f)

(define (evil--line-kind)
  (if (and (bound? 'evil-respect-visual-line-mode) evil-respect-visual-line-mode
           (motion--visual-lines?) (not (evil-operator-state?))
           (not (memq (evil-visual-kind) '(line block))))
      'screen 'visible))

(evil-define-motion (evil-next-line count)
  "Move down COUNT lines, keeping the column (j)."
  #:type line
  (evil--line-move count #f (evil--line-kind)))

(evil-define-motion (evil-previous-line count)
  "Move up COUNT lines, keeping the column (k)."
  #:type line
  (evil--line-move (- (motion--count count)) #f (evil--line-kind)))

(evil-define-motion (evil-next-visual-line count)
  "Move down COUNT displayed rows, keeping the display column (gj)."
  (evil--line-move count #f 'screen))

(evil-define-motion (evil-previous-visual-line count)
  "Move up COUNT displayed rows, keeping the display column (gk)."
  (evil--line-move (- (motion--count count)) #f 'screen))

(for-each (lambda (command) (set-procedure-property! command 'keeps-row-goal #t))
          (list evil-next-line evil-previous-line evil-next-visual-line evil-previous-visual-line
                evil-visual-char evil-visual-line evil-visual-block))

(define (evil--row-first-non-blank)
  "Move to the first non-blank character, whose column j and k keep from here."
  (evil--first-non-blank)
  (unless (evil-operator-state?) (window-goal-column 'visible (displayed-column-at (point)))))

(evil-define-motion (evil-next-line-first-non-blank count)
  "Move down COUNT lines, to the first non-blank character (+ and RET)."
  #:type line
  (evil--line-move (or count 1))
  (evil--row-first-non-blank))

(evil-define-motion (evil-previous-line-first-non-blank count)
  "Move up COUNT lines, to the first non-blank character (-)."
  #:type line
  (evil--line-move (- (or count 1)))
  (evil--row-first-non-blank))

(evil-define-motion (evil-next-line-1-first-non-blank count)
  "Move down COUNT - 1 lines, to the first non-blank character (_)."
  #:type line
  (when (and count (> count 1)) (evil--line-move (- count 1)))
  (evil--first-non-blank))

(evil-define-motion (evil-beginning-of-line count)
  "Move to column 0 (0)."
  (beginning-of-line))

(evil-define-motion (evil-first-non-blank count)
  "Move to the first non-blank character of the line (^)."
  (evil--first-non-blank))

(define (evil--screen-row)
  (motion--row (capture-buffer-edit-target) (point) 0 'screen 'edge))

(evil-define-motion (evil-beginning-of-visual-line count)
  "Move to the first character of the displayed row (g0)."
  (goto-char (vector-ref (evil--screen-row) 0)))

(evil-define-motion (evil-first-non-blank-of-visual-line count)
  "Move to the first non-blank character of the displayed row (g^)."
  (let ((row (evil--screen-row)))
    (goto-char (vector-ref row 0))
    (skip-chars-forward " \t" (vector-ref row 1))))

(evil-define-motion (evil-end-of-visual-line count)
  "Move to the last character of the displayed row, COUNT - 1 rows down (g$)."
  #:type inclusive
  (when (and count (> count 1))
    (evil--line-move (- count 1) #t 'screen)
    (set! evil-this-type 'inclusive))
  (let* ((row (evil--screen-row)) (beg (vector-ref row 0)) (end (vector-ref row 1)))
    (goto-char (if (> end beg) (grapheme-offset-position end -1 beg) beg))))

(evil-define-motion (evil-percentage-of-line count)
  "Move to the column COUNT percent of the line's length, or to its middle (gM). As in Evil, a tab counts as one."
  (let* ((beg (line-beginning-position))
         (column (quotient (* (- (line-end-position) beg) (min 100 (or count 50))) 100)))
    (move-to-column column)
    (goto-char (evil--after-tab (point) beg column))))

(evil-define-motion (evil-goto-char count)
  "Move to the COUNTth character of the buffer; Vim counts bytes (go)."
  #:jump
  (goto-char (min (point-max) (+ (point-min) (or count 1) -1)))
  ;; Past the end is the last character; the row after the final line break is not a line.
  (when (and (eobp) (not (evil-operator-state?)))
    (when (and (bolp) (not (bobp))) (backward-char 1))
    (unless (or (bolp) (evil-visual-state?)) (backward-char 1)))
  (goto-char (grapheme-start-position (point))))

(evil-define-motion (evil-end-of-line count)
  "Move to the last character of the line, COUNT - 1 lines down ($)."
  #:type inclusive
  (when (and count (> count 1)) (evil--line-move (- count 1) #t))
  (end-of-line)
  (unless (or (bolp) (evil-visual-state?)) (backward-char 1))
  (unless (evil-operator-state?) (window-goal-column (evil--line-kind) 'end)))

(evil-define-motion (evil-last-non-blank count)
  "Move to the last non-blank character of the line (g_)."
  #:type inclusive
  (when (and count (> count 1)) (evil--line-move (- count 1) #t))
  (end-of-line)
  (skip-chars-backward " \t")
  (unless (bolp) (backward-char 1)))

(evil-define-motion (evil-goto-column count)
  "Move to column COUNT, counting from 1 (|)."
  (move-to-column (- (or count 1) 1)))

(evil-define-motion (evil-goto-line count)
  "Move to line COUNT, by default the last, at its first non-blank (G)."
  #:type line #:jump
  (if (not count)
      (goto-char (evil--last-line-position))
      (begin
        (goto-char (point-min))
        (forward-line (- count 1))
        (when (and (eobp) (bolp) (not (bobp))) (forward-line -1))))
  (evil--first-non-blank))

(evil-define-motion (evil-goto-first-line count)
  "Move to line COUNT, by default the first, at its first non-blank (gg)."
  #:type line #:jump
  (evil-goto-line (or count 1)))

;;;; Motions: words

;; A word is a run of letters, digits and _ or a run of other non-blank
;; characters.  A WORD is any run of non-blank characters.  An empty line
;; counts as a word too.

(define (evil--word-gap? big)
  "#t on a blank or a line end that is not an empty line."
  (and (memv (evil--cls #f big) '(0 3)) (not (and (bolp) (evil--empty-line?)))))

(define (evil--forward-word-begin-1 big)
  (let ((c (evil--cls #f big)))
    (cond ((memv c '(1 2))
           (goto-char (evil--class-run-boundary (point) (point-max) big)))
          ((and (bolp) (evil--empty-line?)) (forward-line 1)))
    (while (and (not (eobp)) (evil--word-gap? big))
      (forward-char 1))))

(define (evil--forward-word-end-1 big)
  "Move to the end of the next word. With no word before the end of the buffer, go to its last character, so e
(and cw, ysw) never runs onto the final newline; in Visual state after it, as at any line end there."
  (let ((start (point)))
    (unless (eobp) (forward-char 1))
    (while (and (not (eobp)) (memv (evil--cls #f big) '(0 3))) (forward-char 1))
    (if (eobp)
        (begin
          (when (and (bolp) (not (bobp))) (goto-char (text--content-end (- (point) 1))))
          (unless (or (bolp) (evil-visual-state?)) (backward-char 1))
          (when (< (point) start) (goto-char start)))
        (begin
          (goto-char (evil--class-run-boundary (point) (point-max) big))
          (backward-char 1)))))

(define (evil--backward-word-begin-1 big)
  (unless (bobp) (backward-char 1))
  (while (and (not (bobp)) (evil--word-gap? big))
    (backward-char 1))
  (when (memv (evil--cls #f big) '(1 2))
    (goto-char (evil--class-run-boundary (+ (point) 1) (point-min) big))))

(define (evil--backward-word-end-1 big)
  (let ((c (evil--cls #f big)) (empty? (and (bolp) (evil--empty-line?))))
    (when (memv c '(1 2))
      (goto-char (evil--class-run-boundary (+ (point) 1) (point-min) big))
      (unless (bobp) (backward-char 1)))
    ;; Leave an empty line, which is a word of its own.
    (when (and empty? (not (bobp))) (backward-char 1)))
  (while (and (not (bobp)) (evil--word-gap? big))
    (backward-char 1)))

(evil-define-motion (evil-forward-word-begin count #!optional big)
  "Move to the start of the COUNTth next word (w).
After an operator, a word at the end of a line stops at the line end, and an empty line
at the start of the next one, as in Vim."
  (when (and (eobp) (not (evil-operator-state?))) (signal 'end-of-buffer))
  (let ((n (or count 1)))
    (dotimes (i n)
      (let ((start (point)) (line (line-number-at-pos)))
        (evil--forward-word-begin-1 big)
        (when (and (= i (- n 1)) (evil-operator-state?)
                   (> (line-number-at-pos) line))
          (goto-char start)
          (goto-char (text--content-end (line-end-position)))
          (when (= (point) start) (forward-line 1)))))
    ;; The place after a final newline is not a Vim line: stay on the last character, or after it for an operator.
    (when (and (eobp) (bolp) (not (bobp)))
      (goto-char (text--content-end (- (point) 1)))
      (unless (or (bolp) (evil-operator-state?)) (backward-char 1)))))

(evil-define-motion (evil-forward-WORD-begin count)
  "Move to the start of the COUNTth next WORD (W)."
  (evil-forward-word-begin count #t))

(evil-define-motion (evil-forward-word-end count #!optional big)
  "Move to the end of the COUNTth word (e)."
  #:type inclusive
  (when (and (>= (+ (point) 1) (point-max)) (not (evil-operator-state?))) (signal 'end-of-buffer))
  (dotimes (_ (or count 1)) (evil--forward-word-end-1 big)))

(evil-define-motion (evil-forward-WORD-end count)
  "Move to the end of the COUNTth WORD (E)."
  #:type inclusive
  (evil-forward-word-end count #t))

(evil-define-motion (evil-backward-word-begin count #!optional big)
  "Move to the start of the COUNTth previous word (b)."
  (when (bobp) (signal 'beginning-of-buffer))
  (dotimes (_ (or count 1)) (evil--backward-word-begin-1 big)))

(evil-define-motion (evil-backward-WORD-begin count)
  "Move to the start of the COUNTth previous WORD (B)."
  (evil-backward-word-begin count #t))

(evil-define-motion (evil-backward-word-end count #!optional big)
  "Move to the end of the COUNTth previous word (ge)."
  #:type inclusive
  (when (bobp) (signal 'beginning-of-buffer))
  (dotimes (_ (or count 1)) (evil--backward-word-end-1 big)))

(evil-define-motion (evil-backward-WORD-end count)
  "Move to the end of the COUNTth previous WORD (gE)."
  #:type inclusive
  (evil-backward-word-end count #t))

;;;; Motions: finding characters, brackets, paragraphs, screen lines, marks

(define evil-last-find #f
  "The last f, F, t or T as (CHAR FORWARD TILL).")

;; An operator reads its motion before applying the edit. Only publish its
;; repeat state once the operator has actually succeeded.
(define evil--motion-publication #f)
(define (evil--publish-motion thunk)
  (if evil--motion-publication (set! evil--motion-publication thunk) (thunk)))

(define (evil--find count char forward till repeat)
  (let ((n (motion--count count)))
    (when (negative? n) (user-error "Find count must be nonnegative"))
    (unless (zero? n)
      (let* ((needle (string char)) (p (point))
             (lo (max (point-min) (line-beginning-position)))
             (hi (min (point-max) (line-end-position)))
             (bound (if forward hi lo))
             (entry (cond (forward (grapheme-offset-position p (if (and repeat till) 2 1) hi))
                          ((and repeat till) (grapheme-offset-position p -1 lo))
                          (else p)))
             (hit (buffer-find-string needle entry bound n)))
        (unless hit
          (unless repeat (set! evil-last-find (list char forward till)))
          (signal 'search-failed needle))
        (let ((at (grapheme-start-position hit)))
          (goto-char (if till (grapheme-offset-position at (if forward -1 1) (if forward lo hi)) at)))
        (set! evil-this-type (if forward 'inclusive 'exclusive))
        (unless repeat
          (evil--publish-motion (lambda () (set! evil-last-find (list char forward till)))))))))

(evil-define-motion (evil-find-char count char)
  "Move to the COUNTth CHAR to the right on this line (f)."
  (interactive "<c><C>") #:type inclusive
  (evil--find count char #t #f #f))

(evil-define-motion (evil-find-char-backward count char)
  "Move to the COUNTth CHAR to the left on this line (F)."
  (interactive "<c><C>")
  (evil--find count char #f #f #f))

(evil-define-motion (evil-find-char-to count char)
  "Move to just before the COUNTth CHAR to the right (t)."
  (interactive "<c><C>") #:type inclusive
  (evil--find count char #t #t #f))

(evil-define-motion (evil-find-char-to-backward count char)
  "Move to just after the COUNTth CHAR to the left (T)."
  (interactive "<c><C>")
  (evil--find count char #f #t #f))

(for-each (lambda (cmd) (put cmd 'input-at-origin 'key-snapshot))
          '(evil-find-char evil-find-char-backward evil-find-char-to evil-find-char-to-backward))


(evil-define-motion (evil-jump-item count)
  "Move to the bracket matching the next bracket on this line (%).
With COUNT, move to COUNT percent of the way through the buffer."
  #:type inclusive #:jump
  (if count
      (begin
        (set! evil-this-type 'line)
        (evil-goto-line (max 1 (quotient (+ (* count (line-number-at-pos (point-max))) 99) 100))))
      (let ((pos (evil--jump-item)))
        (unless pos (user-error "No matching bracket on this line"))
        (goto-char pos))))

(define (evil--unmatched open close count)
  (goto-char (or (evil--unmatched-delimiter open close count)
                 (user-error "No unmatched ~a" (if (negative? count) close open)))))

(evil-define-motion (evil-previous-open-paren count)
  "Move to the COUNTth ( before point that is not closed ([()."
  #:jump
  (evil--unmatched #\( #\) (or count 1)))

(evil-define-motion (evil-next-close-paren count)
  "Move to the COUNTth ) after point that is not opened (])."
  #:jump
  (evil--unmatched #\( #\) (- (or count 1))))

(evil-define-motion (evil-previous-open-brace count)
  "Move to the COUNTth { before point that is not closed ([{)."
  #:jump
  (evil--unmatched #\{ #\} (or count 1)))

(evil-define-motion (evil-next-close-brace count)
  "Move to the COUNTth } after point that is not opened (]})."
  #:jump
  (evil--unmatched #\{ #\} (- (or count 1))))

(evil-define-motion (evil-backward-section-begin count)
  "Move back to the start of the COUNTth top-level form ([[)."
  #:jump
  (beginning-of-defun (or count 1)))

(evil-define-motion (evil-forward-section-begin count)
  "Move to the start of the COUNTth next top-level form (]])."
  #:jump
  (beginning-of-defun (- (or count 1))))

(define (evil--sentence count)
  (let ((stop (evil--sentence-stop count)))
    (when (= stop (point)) (signal (if (positive? count) 'end-of-buffer 'beginning-of-buffer)))
    (goto-char stop)))

(evil-define-motion (evil-forward-sentence count)
  "Move to the start of the COUNTth next sentence ())."
  #:jump
  (evil--sentence (or count 1)))

(evil-define-motion (evil-backward-sentence count)
  "Move back to the start of the COUNTth sentence (()."
  #:jump
  (evil--sentence (- (or count 1))))

(evil-define-motion (evil-forward-paragraph count)
  "Move past the end of the COUNTth paragraph (})."
  #:jump
  (dotimes (_ (or count 1))
    (while (and (not (eobp)) (evil--blank-line?)) (forward-line 1))
    (while (and (not (eobp)) (not (evil--blank-line?))) (forward-line 1))))

(evil-define-motion (evil-backward-paragraph count)
  "Move before the start of the COUNTth previous paragraph ({)."
  #:jump
  (when (bobp) (signal 'beginning-of-buffer))
  (dotimes (_ (or count 1))
    (beginning-of-line)
    (while (and (not (bobp)) (evil--blank-line?)) (forward-line -1))
    (while (and (not (bobp)) (not (evil--blank-line?))) (forward-line -1))))

(define (evil--screen-line edge count)
  (let* ((rows (window-visible-line-ranges)) (size (length rows))
         (offset (- (max 1 (motion--count count)) 1)))
    (when (zero? size) (user-error "No text lines on screen"))
    (let ((row (list-ref rows (case edge
                                ((top) (min (- size 1) offset))
                                ((bottom) (max 0 (- size 1 offset)))
                                (else (quotient (- size 1) 2))))))
      (goto-char (car row))
      (skip-chars-forward " \t" (cdr row)))))

(evil-define-motion (evil-window-top count)
  "Move to the COUNTth line from the top of the window (H)."
  #:type line #:jump
  (evil--screen-line 'top count))

(evil-define-motion (evil-window-middle count)
  "Move to the middle line of the window (M)."
  #:type line #:jump
  (evil--screen-line 'middle #f))

(evil-define-motion (evil-window-bottom count)
  "Move to the COUNTth line from the bottom of the window (L)."
  #:type line #:jump
  (evil--screen-line 'bottom count))

;;;; Marks and the jump list

;; Preserve marker identity for the retained slots, even if an edit has
;; temporarily collapsed several markers onto the same gap. The latest
;; position replaces all entries on its line, not just its predecessor.
(define (evil--jump-slots entries)
  (let loop ((i (- (vector-length entries) 1)) (room 99) (slots '(-1)))
    (cond ((or (negative? i) (zero? room)) (list->vector slots))
          ((eq? (vector-ref entries i) #t) (loop (- i 1) (- room 1) (cons i slots)))
          (else (loop (- i 1) room slots)))))

;; Only a successful traversal publishes the return address. #f is a dead
;; source; 'same-line is a duplicate in this display; -1 is the new origin.
(define (evil--jump-plan idx entries count backward?)
  (let* ((append? (or (not count) (and backward? (= idx (vector-length entries)))))
         (slots (and append? (evil--jump-slots entries)))
         (size (vector-length (or slots entries))))
    (if (not count) (vector size slots)
        (let* ((step (if backward? (- count) count)) (dir (if (negative? step) -1 1)))
          (let walk ((at (if slots (- size 1) idx)) (n (abs step)))
            (if (zero? n) (vector at slots)
                (let ((next (+ at dir)))
                  (when (< next 0) (user-error "At the start of the jump list"))
                  (when (>= next size) (user-error "At the end of the jump list"))
                  (walk next (if (or slots (vector-ref entries next)) (- n 1) n)))))))))

(define (evil-set-jump #!optional position)
  "Record POSITION (default point) in the selected window's jump list."
  (%window-jump! (or position (point)) #f #f))

(evil-define-command (evil-jump-backward #!optional count)
  "Go to an older position in the jump list (C-o)."
  (interactive "<c>")
  (%window-jump! (point) (truncate (or count 1)) #t))

(evil-define-command (evil-jump-forward #!optional count)
  "Go to a newer position in the jump list (C-i or TAB)."
  (interactive "<c>")
  (%window-jump! (point) (truncate (or count 1)) #f))

(evil-define-command (evil-set-mark char)
  "Set mark CHAR at point (m)."
  #:no-repeat
  (interactive "<C>")
  (evil-set-marker char))

(evil-define-command (evil-goto-last-change count)
  "Go to an older place in this buffer's list of changes (g;)."
  (interactive "<c>")
  (goto-char (%change-position (- (or count 1)))))

(evil-define-command (evil-goto-last-change-reverse count)
  "Go to a newer place in this buffer's list of changes (g,)."
  (interactive "<c>")
  (goto-char (%change-position (or count 1))))

(evil-define-motion (evil-goto-mark char)
  "Move to mark CHAR (`).  `` goes back to where the last jump started."
  (interactive "<C>") #:jump
  (let ((pos (evil-get-marker char)))
    (unless pos (user-error "E20: Mark not set"))
    (goto-char pos)))

(evil-define-motion (evil-goto-mark-line char)
  "Move to the first non-blank of the line of mark CHAR (')."
  (interactive "<C>") #:type line #:jump
  (evil-goto-mark char)
  (evil--first-non-blank))

;;;; Text objects

(define (evil--paragraph count outer)
  (save-excursion
    (beginning-of-line)
    (let ((blank (evil--blank-line?)) (n (or count 1)))
      (while (and (not (bobp))
                  (eq? (save-excursion (forward-line -1) (evil--blank-line?)) blank))
        (forward-line -1))
      (let ((beg (point)) (runs (if outer (* 2 n) n)))
        (dotimes (i runs)
          ;; No blank lines after the last paragraph: take the ones before it.
          (when (and outer (not blank) (eobp) (= i (- runs 1)))
            (goto-char beg)
            (while (and (not (bobp)) (save-excursion (forward-line -1) (evil--blank-line?)))
              (forward-line -1))
            (set! beg (point))
            (goto-char (point-max)))
          (let ((b2 (evil--blank-line?)))
            (while (and (not (eobp)) (eq? (evil--blank-line?) b2))
              (forward-line 1))))
        (list beg (point) 'line)))))

(evil-define-text-object (evil-inner-word count) "A word, or a run of blanks (iw)." (evil--word-text-object count #f #f))
(evil-define-text-object (evil-a-word count) "A word and the blanks after it, or before it at the end of a line (aw)." (evil--word-text-object count #f #t))
(evil-define-text-object (evil-inner-WORD count) "A WORD (iW)." (evil--word-text-object count #t #f))
(evil-define-text-object (evil-a-WORD count) "A WORD and the blanks after it (aW)." (evil--word-text-object count #t #t))
(evil-define-text-object (evil-inner-sentence count) "A sentence, or the blanks between two (is)." (evil--sentence-object count #f))
(evil-define-text-object (evil-a-sentence count) "A sentence and the blanks after it, or before it at the end of a line (as)." (evil--sentence-object count #t))
(evil-define-text-object (evil-inner-paragraph count) "A paragraph, or a run of blank lines (ip)." (evil--paragraph-text-object count #f))
(evil-define-text-object (evil-a-paragraph count) "A paragraph and the blank lines after it, or before it at the end of the text (ap)." (evil--paragraph-text-object count #t))
(evil-define-text-object (evil-inner-paren count) "The text inside ( and ) (i( or ib)." (evil--pair-text-object #\( #\) count #f))
(evil-define-text-object (evil-a-paren count) "The text with its ( and ) (a( or ab)." (evil--pair-text-object #\( #\) count #t))
(evil-define-text-object (evil-inner-bracket count) "The text inside [ and ] (i[)." (evil--pair-text-object #\[ #\] count #f))
(evil-define-text-object (evil-a-bracket count) "The text with its [ and ] (a[)." (evil--pair-text-object #\[ #\] count #t))
(evil-define-text-object (evil-inner-curly count) "The text inside { and } (i{ or iB)." (evil--pair-text-object #\{ #\} count #f))
(evil-define-text-object (evil-a-curly count) "The text with its { and } (a{ or aB)." (evil--pair-text-object #\{ #\} count #t))
(evil-define-text-object (evil-inner-angle count) "The text inside < and > (i<)." (evil--pair-text-object #\< #\> count #f))
(evil-define-text-object (evil-an-angle count) "The text with its < and > (a<)." (evil--pair-text-object #\< #\> count #t))
(evil-define-text-object (evil-inner-tag count) "The text between an opening tag and its closing tag (it)." (evil--tag-text-object count #f))
(evil-define-text-object (evil-a-tag count) "An element, the text with its two tags (at)." (evil--tag-text-object count #t))
(evil-define-text-object (evil-inner-double-quote count) "The text inside double quotes (i\"): in Lisp the string point is in, else the next on this line." (evil--quote-text-object #\" #f))
(evil-define-text-object (evil-a-double-quote count) "A double-quoted string and the blanks after it (a\")." (evil--quote-text-object #\" #t))
(evil-define-text-object (evil-inner-single-quote count) "The text inside single quotes on this line (i')." (evil--quote-text-object #\' #f))
(evil-define-text-object (evil-a-single-quote count) "A single-quoted string and the blanks after it (a')." (evil--quote-text-object #\' #t))
(evil-define-text-object (evil-inner-back-quote count) "The text inside backquotes on this line (i`)." (evil--quote-text-object #\` #f))
(evil-define-text-object (evil-a-back-quote count) "A backquoted string and the blanks after it (a`)." (evil--quote-text-object #\` #t))

(define (evil--join beg count raw)
  "Join COUNT lines starting at BEG. RAW retains indentation and inserts no spaces."
  (goto-char beg)
  (let loop ((left (- (max 2 (or count 2)) 1)))
    (when (> left 0)
      (let* ((after (+ (line-end-position) 1)) (eol (text--content-end (- after 1))))
        (when (< after (point-max))
          (let* ((next (if raw after
                           (save-excursion (goto-char after) (skip-chars-forward " \t") (point))))
                 (first (char-after next))
                 (last (char-before eol))
                 (space? (and (not raw) first (not (memv first '(#\newline #\return #\))))
                              last (not (memv last '(#\space #\tab #\newline)))
                              ;; The joined line grows: look for its start only where the character before cannot tell.
                              (or (not (eqv? last #\return)) (not (= eol (line-beginning-position)))))))
            (replace-region eol next (if space? " " ""))
            (goto-char eol)
            (loop (- left 1)))))))
  #f)

(define-command (evil-ex-join beg end bang)
  "Join the lines (:j). With one line, join it with the next."
  (interactive "<L><!>")
  (let* ((start (max beg (point-min)))
         (last (max start (min (point-max) (- end 1))))
         (count (+ 1 (- (line-number-at-pos last) (line-number-at-pos start)))))
    (evil--join start count bang)))

(put 'evil-ex-join 'evil-repeat 'abort)
(put 'evil-ex-join 'evil-ex-count #t)

(define evil-ex--signed-integer (regexp "-?\\d+"))

(define (evil-ex--sort-number line)
  (let ((hit (regexp-match evil-ex--signed-integer line)))
    (if hit (inexact (string->number (car hit))) -inf.0)))

(define (evil-ex--without-suffix suffix text)
  (if (string-suffix? suffix text) (substring text 0 (- (string-length text) (string-length suffix))) text))

(define (evil-ex--without-cr text) (evil-ex--without-suffix "\r" text))

(define (evil-ex--unique-lines lines key-of)
  (let loop ((lines lines) (previous #f) (out '()))
    (if (null? lines) (reverse out)
        (let ((key (key-of (car lines))))
          (loop (cdr lines) key (if (equal? previous key) out (cons (car lines) out)))))))

(define evil-ex--sort-options (regexp "^[iurn \t]*"))

(define (evil-ex--sort-arguments text)
  "The options of :sort and its pattern or #f: they may stand on both sides of /PATTERN/."
  (let* ((before (car (regexp-match evil-ex--sort-options text)))
         (rest (substring text (string-length before) (string-length text))))
    (define (refuse) (user-error "E475: Invalid argument: ~a" rest))
    (cond ((string-null? rest) (values before #f))
          ((char-alphabetic? (string-ref rest 0)) (refuse))
          (else
           (let* ((parsed (evil-ex-delimited-arguments rest 1)) (after (vector-ref parsed 1)))
             (unless (string=? after (car (regexp-match evil-ex--sort-options after))) (refuse))
             (values (string-append before after) (vector-ref parsed 0)))))))

(define (evil-ex--sort-fields text start stop lines matched?)
  "Of each of LINES, the text from START to STOP, the part after the first match of the pattern TEXT, or with MATCHED? the match.
A line without a match gives an empty string."
  (let* ((old (vector-ref (evil-search-state) 0))
         (source (if (string-null? text) (or old (user-error "E35: No previous regular expression")) text))
         (iterator (search-open (search-compile source 'vim evil-ex-search-case) start stop start 1))
         (count (vector-length lines)) (fields (make-vector count ""))
         (i 0) (beg start) (seen? #f)) ; line I begins at BEG
    (define (add row)
      (let ((size (if (< i count) (string-length (vector-ref lines i)) 0)))
        (cond ((= i count) #f)
              ((> (vector-ref row 0) (+ beg size))
               (set! i (+ i 1)) (set! beg (+ beg size 1)) (set! seen? #f)
               (add row))
              ((not seen?)
               (set! seen? #t)
               (let ((end (min size (- (vector-ref row 1) beg))))
                 (vector-set! fields i (if matched? (substring (vector-ref lines i) (- (vector-ref row 0) beg) end)
                                           (substring (vector-ref lines i) end size))))))))
    (unwind-protect
     (begin (search--each iterator 256 add)
            (unless (search-valid? iterator) (user-error "The text changed during the sort"))
            fields)
     (search-close! iterator))))

(define-command (evil-ex-sort beg end arguments descending?)
  "Sort lines (:sort). Options: i ignore case, n numeric, u unique. :sort! reverses the order.
With /PATTERN/, compare what follows the first match in each line, or with the option r the match itself."
  (interactive "*<%><a><!>")
  (let*-values (((start) (max beg (point-min)))
                ((stop) (min end (point-max)))
                ((text) (buffer-substring start stop))
                ((options pattern) (evil-ex--sort-arguments (or arguments ""))))
    (define (option? name) (string-contains options name))
    ;; A line takes its CR LF along; the comparison is without the CR.
    (let* ((cr? (string-contains text "\r"))
           (open? (not (or (string-suffix? "\n" text) (string-suffix? "\r" text))))
           (body (evil-ex--without-suffix "\n" (if (and cr? open? (string=? (%line-terminator start) "\r\n")) (string-append text "\r") text)))
           (lines (list->vector (string-split body #\newline)))
           (fields (if pattern (evil-ex--sort-fields pattern start stop lines (option? "r")) lines))
           (fields (if cr? (map-columns evil-ex--without-cr fields) fields))
           (fold (if (option? "i") string-downcase identity))
           (keys (cond ((option? "n") (map-columns evil-ex--sort-number fields))
                       ((option? "i") (map-columns fold fields))
                       (else fields)))
           (ordered (vector->list (order-by-columns lines keys)))
           (ordered (if descending? (reverse ordered) ordered))
           (ordered (if (option? "u")
                        (evil-ex--unique-lines ordered (if cr? (lambda (line) (fold (evil-ex--without-cr line))) fold))
                        ordered))
           (sorted (string-join ordered "\n"))
           (output (cond (open? (evil-ex--without-cr sorted))
                         ((string-suffix? "\n" text) (string-append sorted "\n"))
                         (else sorted))))
      (unless (string=? text output) (replace-region start stop output))
      (goto-char start)))
  #f)

;; The text from START to STOP without its last line break, and that break: the
;; one before START when the last line of the buffer has none.
(define (evil-ex--lines start stop)
  (let* ((text (buffer-substring start stop)) (ended? (string-suffix? "\n" text))
         (break (%line-terminator (max (point-min) (- (if ended? stop start) 1)))))
    (values (if ended? (substring text 0 (- (string-length text) (string-length break))) text) break)))

;; Put the lines START to STOP at AT, outside them. The lines between are not
;; rewritten, so the :g targets in them stay. Every mark stays on its line.
(define (evil-ex--move-lines start stop at)
  (let-values (((body break) (evil-ex--lines start stop)))
    (let* ((size (+ (string-length body) (string-length break)))
           (from (- stop size))
           (gap (if (eqv? (char-before at) #\newline) 0 (string-length break)))
           (marks (evil--marks))
           (moved (lambda (pos)
                    (cond ((and (<= start pos) (< pos (+ start size))) (if (< at start) (- pos (- start at)) (+ pos (- at stop) gap)))
                          ((and (< at start) (<= at pos) (< pos start)) (+ pos size))
                          ((and (> at stop) (<= stop pos) (< pos (+ at gap))) (- pos size))
                          (else pos)))))
      (apply-buffer-edits!
       (cond ((= at from) (vector (vector at stop (string-append body break))))
             ((< at start) (vector (vector at at (string-append body break)) (vector from stop "")))
             (else (vector (vector start stop "")
                           (vector at at (if (zero? gap) (string-append body break) (string-append break body)))))))
      (for-each (lambda (mark) (evil-set-marker (car mark) (moved (cadr mark)))) marks))))

(define (evil-ex--transfer-lines beg end address copy?)
  (let* ((lo (point-min)) (hi (point-max))
         (start (max beg lo)) (stop (min end hi))
         (first (line-number-at-pos start))
         (last (line-number-at-pos (max start (- stop 1))))
         (top (line-number-at-pos lo))
         (bottom (line-number-at-pos (max lo (- hi 1))))
         ;; Point can be on the virtual row after a final newline, which has no line to transfer.
         (count (if (> first bottom) 0 (+ 1 (- last first))))
         (line (or (evil-ex-address-line address) (user-error "E14: Invalid address")))
         (target (if (= line 0) (- top 1) line)))
    (unless (or (= line 0) (<= top line bottom)) (user-error "E16: Invalid range"))
    (when (and (not copy?) (<= first target) (< target last))
      (user-error "E134: Cannot move a range of lines into itself"))
    (when (> count 0)
      (let ((at (if (= target bottom) hi (max lo (%absolute-line-position (+ target 1))))))
        (cond (copy?
               (let-values (((body break) (evil-ex--lines start stop)))
                 (replace-region at at (if (or (= at lo) (< at hi) (eqv? (char-before at) #\newline))
                                           (string-append body break)
                                           (string-append break body)))))
              ((or (< at start) (> at stop)) (evil-ex--move-lines start stop at)))))
    (let ((landing (if (and (not copy?) (>= target last)) target (+ target count))))
      (goto-char (%absolute-line-position (max top landing) #t))))
  #f)

(define-command (evil-ex-move beg end address)
  "Move the lines below line ADDRESS (:m ADDRESS, 0 for the top)."
  (interactive "*<L><a>")
  (evil-ex--transfer-lines beg end address #f))

(define-command (evil-ex-copy beg end address)
  "Copy the lines below line ADDRESS (:t ADDRESS or :co ADDRESS)."
  (interactive "*<L><a>")
  (evil-ex--transfer-lines beg end address #t))

(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort)) '(evil-ex-sort evil-ex-move evil-ex-copy))
(for-each (lambda (cmd) (set-command-cooperative! cmd) (put cmd 'input-at-origin #t)) '(evil-ex-sort evil-ex-move evil-ex-copy))

(evil-define-command (evil-join count)
  "Join COUNT lines, at least two, with single spaces (J)."
  (interactive "<c>")
  (evil--join (point) (max 2 (or count 2)) #f))

(evil-define-command (evil-join-whitespace count)
  "Join COUNT lines without changing blanks (gJ)."
  (interactive "<c>")
  (evil--join (point) (max 2 (or count 2)) #t))

;;;; Numbers

(define (evil--pad-number digits width)
  (string-append (make-string (max 0 (- width (string-length digits))) #\0) digits))

(define (evil--number-plus text n)
  "The number TEXT with N added, as wide as it was where zeros lead it: decimal, or 0x and 0b, which have no sign."
  (let ((radix (cond ((string-match? "\\`0[xX]" text) 16) ((string-match? "\\`0[bB]" text) 2) (else #f))))
    (if radix
        (let* ((old (substring text 2))
               (new (number->string (modulo (+ (string->number old radix) n) (expt 2 64)) radix)))
          (string-append (substring text 0 2)
                         (evil--pad-number (if (string=? old (string-downcase old)) new (string-upcase new))
                                           (string-length old))))
        (let* ((old (if (string-prefix? "-" text) (substring text 1) text)) (value (+ (string->number text) n)))
          (string-append (if (negative? value) "-" "")
                         (evil--pad-number (number->string (abs value))
                                           (if (string-prefix? "0" old) (string-length old) 0)))))))

(define (evil--add-to-number n)
  "Add N to the number at or after point on this line; leave point on its last digit."
  (let ((eol (line-end-position)) (start (point)))
    (beginning-of-line)
    (let loop ()
      (cond ((not (re-search-forward "-?\\(0[xX][0-9a-fA-F]+\\|0[bB][01]+\\)\\|-?[0-9]+" eol #t))
             (goto-char start)
             (user-error "No number on this line"))
            ((<= (point) start) (loop))
            (else
             ;; A minus before 0x or 0b is not a part of the number.
             (let* ((group (if (match-beginning 1) 1 0)) (b (match-beginning group)) (new (evil--number-plus (match-string group) n)))
               (replace-region b (match-end group) new)
               (goto-char (+ b (string-length new) -1))))))))

(evil-define-command (evil-increment count)
  "Add COUNT to the number at or after point (C-a and g =)."
  (interactive "<c>")
  (evil--add-to-number (or count 1)))

(evil-define-command (evil-decrement count)
  "Subtract COUNT from the number at or after point (g -)."
  (interactive "<c>")
  (evil--add-to-number (- (or count 1))))

;;;; Entering Insert state

(define (evil--between-pair?)
  "#t when point is between an opening bracket and its closing one, with electric-pair-mode on."
  (and electric-pair-enabled
       (let ((close (assv (char-before) '((#\( . #\)) (#\[ . #\]) (#\{ . #\})))))
         (and close (eqv? (char-after) (cdr close))))))

(evil-define-command (evil-newline-and-indent)
  "Insert a newline, then indent (RET in Insert state): in Lisp as Lisp, and inside a ; comment go on with it; by
the buffer's tree where its grammar has indent rules, the blanks before point taken away first, and between two
brackets of a pair (electric-pair-mode) a line opened between them; elsewhere, and on a line the rules leave alone
(inside a string or a block comment), like the line above."
  (interactive "*")
  (let ((indent (let ((blanks (evil--line-indentation)) (column (- (point) (line-beginning-position))))
                  ;; Within the indentation, what follows point goes to the new line by itself.
                  (if (< column (string-length blanks)) (substring blanks 0 column) blanks)))
        (prefix (lisp-newline-prefix))
        (pair (evil--between-pair?)) (start #f))
    (evil--drop-indentation)
    (set! start (point))
    (cond ((lisp-buffer?) (%insert-line-break) (insert prefix) (lisp-indent-line))
          ((syntax-indent-line)
           (let ((end (point)))
             (skip-chars-backward " \t")
             (delete-region (point) end))
           (set! start (point))
           (%insert-line-break)
           (unless (syntax-indent-line #t) (insert indent))
           (when pair
             (%insert-line-break 1 #t)
             (save-excursion (forward-line 1) (syntax-indent-line))
             (syntax-indent-line)))
          (else (%insert-line-break) (insert indent)))
    (evil--line-opened start)))

(evil-define-command (evil-insert count)
  "Insert before point; COUNT repeats the text (i)."
  (interactive "<c>")
  (evil-insert-state count))

(evil-define-command (evil-append count)
  "Insert after point (a)."
  (interactive "<c>")
  (unless (= (point) (text--content-end (line-end-position))) (forward-char 1))
  (evil-insert-state count))

(evil-define-command (evil-insert-line count)
  "Insert before the first non-blank character of the line (I)."
  (interactive "<c>")
  (evil--first-non-blank)
  (evil-insert-state count))

(evil-define-command (evil-insert-0-line count)
  "Insert at column 0 (gI). In Visual state, move there."
  (interactive "<c>")
  (beginning-of-line)
  (unless (evil-visual-state?) (evil-insert-state count)))

(evil-define-command (evil-append-line count)
  "Insert at the end of the line (A)."
  (interactive "<c>")
  (end-of-line)
  (evil-insert-state count))

(evil-define-command (evil-open-below count)
  "Open a new line below this one and insert there (o): the new line indented, this one left as it is."
  (interactive "<c>")
  (evil--end-of-line-or-fold)
  (if (lisp-buffer?)
      (evil-newline-and-indent)
      (let ((indent (evil--line-indentation)))
        (%insert-line-break)
        (unless (syntax-indent-line) (insert indent))))
  (evil-insert-state count #t)
  (evil--line-opened))

(evil-define-command (evil-open-above count)
  "Open a new line above this one and insert there (O)."
  (interactive "<c>")
  (let ((indent (evil--line-indentation)))
    (beginning-of-line)
    (%insert-line-break 1 #t)
    (cond ((lisp-buffer?) (lisp-indent-line))
          ((syntax-indent-line))
          (else (insert indent))))
  (evil-insert-state count #t)
  (evil--line-opened))

(evil-define-command (evil-insert-resume count)
  "Insert where Insert state was last left (gi)."
  (interactive "<c>")
  (let ((pos (evil-get-marker #\^)))
    (when pos (goto-char pos)))
  (evil-insert-state count))

(evil-define-command (evil-enter-replace-state count)
  "Enter Replace state: typing overwrites, DEL restores (R)."
  (interactive "<c>")
  (evil-replace-state count))

(evil-define-command (evil-delete-backward-word)
  "Delete the word before point (C-w in Insert state); in Replace state go back over it."
  (interactive "*")
  (let ((beg (save-excursion (evil--backward-word-begin-1 #f) (point))))
    (cond ((evil-replace-state?) (evil--replace-back-to beg))
          ((bobp))
          ((bolp) (delete-char -1))
          (else (delete-region (max beg (line-beginning-position)) (point))))))

(define (evil--replace-back-to beg)
  (while (< beg (point)) (evil-replace-backspace)))

(evil-define-command (evil-delete-back-to-indentation)
  "Delete from point back to the indentation, within it to the start of the line, and there the line break
(C-u in Insert state); in Replace state go back over the text."
  (interactive "*")
  (let* ((text (save-excursion (evil--first-non-blank) (point)))
         (beg (cond ((< text (point)) text)
                    ((bolp) (max (point-min) (- (point) 1)))
                    (else (line-beginning-position)))))
    (cond ((evil-replace-state?) (evil--replace-back-to beg))
          ((bobp))
          ((bolp) (delete-char -1))
          (else (delete-region beg (point))))))

(define (evil--shift-while-typing steps)
  "Move this line's indentation STEPS whole multiples of evil-shift-width, point with it."
  (let* ((beg (line-beginning-position)) (from-end (- (line-end-position) (point)))
         (old (save-excursion (evil--first-non-blank) (- (displayed-column-at (point)) (displayed-column-at beg))))
         (part? (and (negative? steps) (positive? (modulo old evil-shift-width))))
         (new (max 0 (* evil-shift-width (+ (quotient old evil-shift-width) steps (if part? 1 0))))))
    (if (evil--empty-line?)
        (insert (indent--padding 0 new))
        (indent--shift beg (line-end-position) (- new old) #f))
    (goto-char (max (line-beginning-position) (- (line-end-position) from-end)))))

(evil-define-command (evil-shift-right-line count)
  "Indent this line to the next multiple of evil-shift-width while typing (C-t in Insert state)."
  (interactive "<c>")
  (evil--shift-while-typing (or count 1)))

(evil-define-command (evil-shift-left-line count)
  "Unindent this line to the multiple of evil-shift-width before while typing (C-d in Insert state)."
  (interactive "<c>")
  (evil--shift-while-typing (- (or count 1))))

;;;; Surround: ys ds cs, and S in Visual state

(define evil-surround-pairs
  '((#\( "(" ")") (#\) "(" ")") (#\b "(" ")")
    (#\[ "[" "]") (#\] "[" "]")
    (#\{ "{" "}") (#\} "{" "}") (#\B "{" "}")
    (#\< "<" ">") (#\> "<" ">")
    (#\" "\"" "\"") (#\' "'" "'") (#\` "`" "`"))
  "Characters that name a pair, with the strings that open and close it.
An opening bracket adds spaces inside; a closing one does not.")

(define (evil--surround-opener? char)
  "Whether CHAR is an opening bracket: it pads a pair it adds, and trims the blanks inside one it takes away."
  (memv char '(#\( #\[ #\{ #\<)))

(define (evil--surround-strings char fname)
  "The opening and closing strings for CHAR, as a pair.  f is a call of the function FNAME around the text;
unknown characters surround with themselves."
  (let ((p (assv char evil-surround-pairs)))
    (cond ((eqv? char #\f) (cons (string-append (or fname "") "(") ")"))
          ((not p) (let ((s (char->string char))) (cons s s)))
          ((evil--surround-opener? char) (cons (string-append (cadr p) " ") (string-append " " (caddr p))))
          (else (cons (cadr p) (caddr p))))))

(define (evil--surround-wrap beg end pair)
  "Put PAIR around the text from BEG to END.  A pad blank is left out where the text starts or ends a line."
  (let ((open (car pair)) (close (cdr pair)))
    (save-excursion
      (goto-char end)
      (insert (if (and (eqv? (char-before end) #\newline) (string-prefix? " " close))
                  (string-trim-left close)
                  close))
      (goto-char beg)
      (insert (if (and (memv (char-after beg) '(#\newline #\return)) (string-suffix? " " open))
                  (string-trim-right open)
                  open)))))

(define (evil--surround-insert beg end type char fname own-lines)
  "Put the pair named by CHAR (f: a call of FNAME) around the text from BEG to END of TYPE.  Lines (type line)
are wrapped from the first line's first non-blank to the last line's last non-blank; more than one line, or
OWN-LINES, puts the pair on lines of their own at the first line's indentation instead."
  (let ((pair (evil--surround-strings char fname)))
    (if (not (eq? type 'line))
        (begin (evil--surround-wrap beg end pair) (goto-char beg))
        (let* ((last (if (and (> end beg) (eqv? (char-before end) #\newline)) (text--content-end (- end 1)) end))
               (break (%line-terminator beg))
               (text-beg (save-excursion (goto-char beg) (skip-chars-forward " \t" last) (point)))
               (indent (buffer-substring beg text-beg)))
          (if (or own-lines (save-excursion (goto-char beg) (search-forward "\n" last #t)))
              (begin
                (save-excursion
                  (goto-char last)
                  (insert break indent (string-trim-left (cdr pair)))
                  (goto-char beg)
                  (insert indent (string-trim-right (car pair)) break))
                (goto-char text-beg))
              (let ((text-end (save-excursion (goto-char last) (skip-chars-backward " \t" text-beg) (point))))
                (evil--surround-wrap text-beg text-end pair)
                (goto-char text-beg)))))))

(evil-define-operator (evil-surround-region beg end type char fname)
  "Put the pair named by CHAR around the text from BEG to END (S in Visual state; ys calls it as an operator).
f prompts for a function name and wraps the text in a call of it.  Linewise, the pair goes on lines of its own."
  (interactive "<R><surround>")
  (evil--surround-insert beg end type char fname (eq? type 'line)))

(define (evil--surround-bounds char)
  "The pair around point that CHAR names, as (OPEN-START OPEN-END CLOSE-START CLOSE-END), or #f."
  (let* ((p (assv char evil-surround-pairs))
         (open (if p (cadr p) (char->string char)))
         (close (if p (caddr p) (char->string char)))
         (r (if (and p (not (string=? open close)))
                (evil--pair-object (string-ref open 0) (string-ref close 0) 1 #t)
                (evil--quote-object (string-ref open 0) #f))))
    (and r
         (if (and p (not (string=? open close)))
             (list (car r) (+ (car r) 1) (- (cadr r) 1) (cadr r))
             ;; the quote object is the inside; the quotes sit just outside it
             (list (- (car r) 1) (car r) (cadr r) (+ (cadr r) 1))))))

(define (evil--surround-take char)
  "Delete the pair named by CHAR around point; return where what it held now starts and ends, as a pair.  An
opening bracket also takes the blanks just inside the pair, a closing one leaves them; newlines stay."
  (let ((b (evil--surround-bounds char)))
    (unless b (user-error "No surrounding ~a" char))
    (let* ((o1 (car b)) (o2 (cadr b)) (c1 (caddr b)) (c2 (cadddr b))
           (trim (evil--surround-opener? char))
           (ib (if trim (save-excursion (goto-char o2) (skip-chars-forward " \t" c1) (point)) o2))
           (ie (if trim (save-excursion (goto-char c1) (skip-chars-backward " \t" ib) (point)) c1)))
      (delete-region ie c2)
      (delete-region o1 ib)
      (cons o1 (- ie (- ib o1))))))

(evil-define-command (evil-surround-delete char)
  "Delete the pair named by CHAR around point (ds).  ds( takes the blanks just inside it too, ds) does not."
  (interactive "<C>")
  (goto-char (car (evil--surround-take char))))

(evil-define-command (evil-surround-change old new fname)
  "Replace the pair OLD around point with the pair NEW (cs); NEW f prompts for a function name.  The blanks inside
go as ds OLD takes them, and the lines inside stay."
  (interactive "<C><surround>")
  (let ((inner (evil--surround-take old)))
    (evil--surround-wrap (car inner) (cdr inner) (evil--surround-strings new fname))
    (goto-char (car inner))))

(define-command (evil-surround-edit)
  "After an operator, s means surround: ys{motion}{char} adds a pair, ds{char} removes one, cs{old}{new} replaces one."
  (user-error "evil-surround-edit is only meaningful after an operator"))
(set-procedure-property! evil-surround-edit 'evil-surround-edit #t)

;;;; Snipe: s and S jump to a pair of characters on screen; ; and , repeat

(define evil-snipe-last #f "The last snipe as (STRING FORWARD TILL).")

(define evil--screen-search-limit 16384)

;; Split at zero-width literal matches so pair starts can overlap. JS split
;; drops the zero-width boundary at offset zero; account for it explicitly.
(define (evil--snipe-in-span pattern text count forward)
  (let ((first (regexp-match-index pattern text)))
    (cond ((not first) (values #f count))
          ((and forward (= count 1)) (values first 0))
          (else
           (let* ((parts (regexp-split pattern text))
                  (leading? (zero? first))
                  (hits (- (length parts) (if leading? 0 1))))
             (if (< hits count) (values #f (- count hits))
                 (let locate ((rest parts) (at 0)
                              (n (- (if forward count (+ 1 (- hits count))) (if leading? 1 0))))
                   (if (zero? n) (values at 0)
                       (locate (cdr rest) (+ at (string-length (car rest))) (- n 1))))))))))

(define (evil--snipe-position count needle forward repeat till)
  (let* ((pattern (regexp (string-append "(?=" (regexp-quote needle) ")")
                          (if (string=? needle (string-downcase needle)) "iu" "u")))
         (rows (window-visible-line-ranges #t))
         (p (point))
         (edge (cond (forward (grapheme-offset-position p (if (and repeat till) 2 1) (point-max)))
                     ((and repeat till) (grapheme-offset-position p -1 (point-min)))
                     (else p)))
         (width (string-length needle)))
    ;; Scan only displayed contiguous spans; a match cannot cross a fold.
    (let scan ((rest (if forward rows (reverse rows))) (left count) (budget evil--screen-search-limit))
      (and (pair? rest)
           (let* ((row (car rest))
                  (lo (if forward (max (car row) edge) (car row)))
                  (hi (if forward (cdr row) (min (cdr row) (+ edge width -1))))
                  (units (- hi lo)))
             (cond ((< units width) (scan (cdr rest) left budget))
                   ((> units budget) (user-error "Too much visible text to search"))
                   (else
                    (let-values (((offset remaining) (evil--snipe-in-span pattern (buffer-substring lo hi) left forward)))
                      (if offset (+ lo offset)
                          (scan (cdr rest) remaining (- budget units)))))))))))

(define (evil--snipe count string forward repeat . till)
  (let ((n (motion--count count))
        (before (and (pair? till) (car till))))
    (when (negative? n) (user-error "Find count must be nonnegative"))
    (unless (zero? n)
      (let ((pos (evil--snipe-position n string forward repeat before)))
        (unless pos (signal 'search-failed string))
        (let ((at (grapheme-start-position pos evil--screen-search-limit)))
          (goto-char (if before
                         (grapheme-offset-position at (if forward -1 1) (if forward (point-min) (point-max)))
                         at)))
        (set! evil-this-type (if forward 'inclusive 'exclusive))
        (unless repeat
          (evil--publish-motion
           (lambda ()
             (set! evil-snipe-last (list string forward before))
             (set! evil-last-find #f))))))))

(define (evil--snipe-till)
  (and (pair? (cddr evil-snipe-last)) (caddr evil-snipe-last)))

(evil-define-motion (evil-snipe-s count c1 c2)
  "Jump forward to the next C1 C2 on screen (s).  ; and , repeat it."
  (interactive "<c><C><C>") #:type inclusive
  (evil--snipe count (string c1 c2) #t #f))

(evil-define-motion (evil-snipe-S count c1 c2)
  "Jump backward to the previous C1 C2 on screen (S)."
  (interactive "<c><C><C>")
  (evil--snipe count (string c1 c2) #f #f))

;; ; and , repeat whichever of f/t or s/S came last.
(evil-define-motion (evil-repeat-find-char count)
  "Repeat the last f, F, t, T, s or S (;)."
  #:type inclusive
  (cond (evil-last-find
         (apply (lambda (char forward till) (evil--find count char forward till #t)) evil-last-find))
        (evil-snipe-last
         (evil--snipe count (car evil-snipe-last) (cadr evil-snipe-last) #t (evil--snipe-till)))
        (else (user-error "No previous f, F, t, T, s or S"))))

(evil-define-motion (evil-repeat-find-char-reverse count)
  "Repeat the last f, F, t, T, s or S the other way (,)."
  (cond (evil-last-find
         (apply (lambda (char forward till) (evil--find count char (not forward) till #t)) evil-last-find))
        (evil-snipe-last
         (evil--snipe count (car evil-snipe-last) (not (cadr evil-snipe-last)) #t (evil--snipe-till)))
        (else (user-error "No previous f, F, t, T, s or S"))))

;; evil-snipe-override-mode: f, F, t and T become one-character snipes over the
;; visible part of the buffer, boxed and repeated with ; and , like s.
(define (evil--snipe-1 count char forward till)
  (evil--snipe count (string char) forward #f till))

(evil-define-motion (evil-snipe-f count char)
  "Jump to the COUNTth CHAR ahead on screen (f under evil-snipe-override-mode)."
  (interactive "<c><C>") #:type inclusive
  (evil--snipe-1 count char #t #f))

(evil-define-motion (evil-snipe-F count char)
  "Jump to the COUNTth CHAR behind on screen (F under evil-snipe-override-mode)."
  (interactive "<c><C>")
  (evil--snipe-1 count char #f #f))

(evil-define-motion (evil-snipe-t count char)
  "Jump to just before the COUNTth CHAR ahead on screen (t under evil-snipe-override-mode)."
  (interactive "<c><C>") #:type inclusive
  (evil--snipe-1 count char #t #t))

(evil-define-motion (evil-snipe-T count char)
  "Jump to just after the COUNTth CHAR behind on screen (T under evil-snipe-override-mode)."
  (interactive "<c><C>")
  (evil--snipe-1 count char #f #t))

(for-each (lambda (cmd) (put cmd 'input-at-origin 'key-snapshot))
          '(evil-snipe-s evil-snipe-S evil-snipe-f evil-snipe-F evil-snipe-t evil-snipe-T))

(define evil--snipe-override #f
  "Non-#f while evil-snipe-override-mode is on.")

(define-command (evil-snipe-override-mode #!optional arg)
  "Toggle f, F, t and T between one-character snipes over the visible part of the buffer and
line-local finds.  With ARG, on when it is positive."
  (interactive "P")
  (set! evil--snipe-override (if arg (> (prefix-numeric-value arg) 0) (not evil--snipe-override)))
  (for-each (lambda (k plain snipe) (define-key evil-motion-state-map k (if evil--snipe-override snipe plain)))
            '("f" "F" "t" "T")
            '(evil-find-char evil-find-char-backward evil-find-char-to evil-find-char-to-backward)
            '(evil-snipe-f evil-snipe-F evil-snipe-t evil-snipe-T))
  evil--snipe-override)


;;;; Comments: gc is an operator, gcc comments the line

(evil-define-operator (evil-comment-operator beg end type)
  "Comment the lines from BEG to END out, in the mode's comment syntax, or back in when they all are (gc).
The rule is comment-toggle-lines's, which M-; uses too."
  (comment--toggle-region beg end)
  (goto-char beg)
  (evil--first-non-blank))

(put 'evil-comment-operator 'input-at-origin 'snapshot)


;;;; Expand region: SPC v grows the selection, SPC V shrinks it again

(define expreg--stack '() "Selections before each expansion, newest first.")

(define (expreg--candidates sel)
  "Candidate regions around point, smallest first, as (BEG . END) pairs. Where the buffer has a syntax tree,
its nodes holding SEL (the selection, or the character at point when it is #f) take the place of the WORD, the
line and the paragraph, and the word is kept only where the innermost node holds it: a run of punctuation, such
as a closing bracket and the semicolon after it, is one word cutting across nodes."
  (let* ((cands '())
         (ns (and (not (lisp-buffer?))
                  (syntax-node-bounds (if sel (car sel) (point)) (if sel (cdr sel) (+ (point) 1)))))
         (nodes (and (pair? ns) ns))
         (word (evil--word-object 1 #f #f)))
    (define (add! r) (when (and r (< (car r) (cadr r))) (push! (cons (car r) (cadr r)) cands)))
    (when (or (not nodes)
              (and word (<= (car (car nodes)) (car word)) (<= (cadr word) (cadr (car nodes)))))
      (add! word))
    (cond ((lisp-buffer?) (add! (symbol-bounds-at-point)))
          (nodes (for-each add! nodes))
          (else (add! (evil--word-object 1 #t #f))))
    (when (lisp-buffer?)
      ;; the string point is in: its text, then the string with its quotes
      (let ((s (evil--quote-object #\" #f)))
        (when (and s (<= (- (car s) 1) (point)) (< (point) (+ (cadr s) 1)))
          (add! s)
          (add! (list (- (car s) 1) (+ (cadr s) 1)))))
      (let loop ((n 1))
        (when (< n 20)
          (let ((inner (evil--pair-object #\( #\) n #f)) (outer (evil--pair-object #\( #\) n #t)))
            (when inner (add! inner) (add! outer) (loop (+ n 1)))))))
    (unless nodes
      (add! (list (line-beginning-position) (min (point-max) (+ 1 (line-end-position)))))
      (add! (evil--paragraph 1 #f)))
    (add! (list (point-min) (point-max)))
    (sort (delete-duplicates cands) (lambda (a b) (< (- (cdr a) (car a)) (- (cdr b) (car b)))))))

(evil-define-command (expreg-expand)
  "Select the smallest region larger than the current selection: word, sexp, list, line, paragraph, buffer, or
where the buffer has a syntax tree, the nodes of the tree around it (SPC v)."
  #:no-repeat
  (let* ((sel (and (evil-visual-state?) (cons (min (point) (mark)) (+ 1 (max (point) (mark))))))
         (next (find (lambda (c) (or (not sel) (and (<= (car c) (car sel)) (>= (cdr c) (cdr sel)) (not (equal? c sel)))))
                     (expreg--candidates sel))))
    (unless next (user-error "Nothing larger to select"))
    (unless (evil-visual-state?) (set! expreg--stack '()))
    (when sel (push! sel expreg--stack))
    (evil-select-region (car next) (cdr next))))

(evil-define-command (expreg-contract)
  "Shrink the selection back to what it was before the last expansion (SPC V)."
  #:no-repeat
  (if (null? expreg--stack)
      (evil-exit-visual-state)
      (let ((prev (pop! expreg--stack)))
        (evil-select-region (car prev) (cdr prev)))))

;;;; Buffers, files and help

(define (evil--shell-line file)
  "The shell line in FILE when it is !COMMAND, else #f."
  (and file (string-prefix? "!" file) (substring file 1 (string-length file))))

(evil-define-command (evil-write file force #!optional beg end)
  "Save the buffer, or write a copy, or the lines of the range, to FILE (:w).
With !COMMAND for FILE, give the text (or the lines of the range) to that shell line instead (:w !COMMAND)."
  #:no-repeat
  (interactive "<fsh><!><%?>")
  (cond ((evil--shell-line file)
         => (lambda (command) (shell-command-on-region (or beg (point-min)) (or end (point-max)) command)))
        ((and file (string-prefix? ">>" file))
         (user-error ":w >> does not append here: use :w !cat >>FILE, or :w ./~a for a file of that name" file))
        ((and beg end (not (and (= beg 1) (= end (+ (buffer-size (current-buffer) #t) 1)))))
         (if file (write-region beg end file) (user-error "E140: Only a part of the buffer: name a file for it")))
        (file (if (buffer-file-name) (write-region #f #f file) (write-file file)))
        ((or (buffer-file-name) (excerpt-buffer?) (brain-note-buffer?)) (save-buffer))
        ((%own-init-file)
         => (lambda (init)
              (user-error "~a is Edwin's own; put your settings in ~a (:e ~a), which runs after it"
                          (buffer-name) init init)))
        (else (user-error "E32: No file name"))))
(set-procedure-property! evil-write 'evil-ex-complete 'file)

(define (evil--quit-program)
  "Exit with status zero, refusing while any buffer has unsaved changes."
  (let ((changed (modified-buffers)))
    (cond ((null? changed) (kill-emacs 0))
          ((memq (current-buffer) changed)
           (user-error "E37: No write since last change (add ! to override)"))
          (else (user-error "E162: No write since last change for buffer \"~a\"" (buffer-name (car changed)))))))

(evil-define-command (evil-quit bang)
  "Close this window (:q). On the last window, exit the terminal or close
the browser's buffer. A browser's scratch buffer stays open.
Type :q! to explicitly discard unsaved changes."
  #:no-repeat
  (interactive "<!>")
  (cond ((quit-leaves-window?) (delete-window))
        ((and bang (or (can-kill-emacs?) (not (equal? (buffer-name) "*scratch*"))))
         (user-error "Type :q! or ZQ using physical keys to discard changes"))
        ((can-kill-emacs?) (evil--quit-program))
        ((and (not (excerpt-list-buffer?)) (buffer-modified?) (not bang))
         (user-error "E37: No write since last change (add ! to override)"))
        ((equal? (buffer-name) "*scratch*")
         (message "Edwin lives in this page; close the tab to leave"))
        (else (kill-buffer))))

(define-command (evil-switch-to-last-file)
  "Go to the file shown here before this one (C-^ and :e #)."
  (switch-to-buffer (or (%last-file-buffer) (user-error "E23: No alternate file"))))

(define-command (evil-window-prev)
  "Select the previous window (C-w W)."
  (other-window -1))

(define-command (evil-window-new)
  "Split the window and show a new empty buffer (C-w n)."
  (split-window-below)
  (other-window 1)
  (set-window-buffer (selected-window) (get-buffer-create (generate-new-buffer-name "*new*"))))

(define (evil--show-file file)
  "Show FILE, a file name or a buffer."
  (if (bufferp file) (switch-to-buffer file) (find-file file)))

(evil-define-command (evil-window-split-file file)
  "Split the window below; show FILE in the new one (:sp)."
  #:no-repeat
  (interactive "<F>")
  (select-window (split-window-below))
  (other-window 1)
  (when file (evil--show-file file)))
(set-procedure-property! evil-window-split-file 'evil-ex-complete 'file)

(evil-define-command (evil-window-vsplit-file file)
  "Split the window to the right; show FILE in the new one (:vs)."
  #:no-repeat
  (interactive "<F>")
  (select-window (split-window-right))
  (other-window 1)
  (when file (evil--show-file file)))
(set-procedure-property! evil-window-vsplit-file 'evil-ex-complete 'file)

(evil-define-command (evil-window-close-others)
  "Make this the only window (:only, C-w o)."
  #:no-repeat
  (delete-other-windows))

(define (evil--save-and-close whole? save)
  "Close this buffer after SAVE. WHOLE? is #f where a file or a range was given."
  (define (own-way finish)
    (if whole? (finish) (user-error "This buffer is saved whole and has no file: no range and no file name here")))
  (cond ((excerpt-list-buffer?) (user-error "Use :w to confirm saving the sources, then :q to close the excerpt list"))
        ((brain-note-buffer?) (own-way brain-note-save-and-quit))
        ((and (bound? 'prompt-window-enabled) prompt-window-enabled) (own-way prompt-window-finish))
        (else (%after-file-save (save)
                                (lambda ()
                                  (when (and (not whole?) (buffer-file-name) (buffer-modified?))
                                    (user-error "E37: Written, but this buffer has changes that are not saved"))
                                  (evil-quit #f))))))

(evil-define-command (evil-save-and-quit #!optional file force beg end)
  "Save, then close this buffer (:wq). With FILE or a range, write as :w does; changes not saved keep the buffer open."
  #:no-repeat
  (interactive "<fsh><!><%?>")
  (evil--save-and-close (not (or file beg)) (lambda () (evil-write file force beg end))))

(evil-define-command (evil-save-modified-and-close #!optional file force beg end)
  "Save if there are changes, then close this buffer (:x and ZZ). With FILE or a range, do as :wq."
  #:no-repeat
  (interactive "<fsh><!><%?>")
  (evil--save-and-close
   (not (or file beg))
   (lambda ()
     (cond ((or file beg) (evil-write file force beg end))
           ((and (or (buffer-file-name) (excerpt-buffer?)) (buffer-modified?)) (save-buffer))))))
(for-each (lambda (command) (set-procedure-property! command 'evil-ex-complete 'file))
          (list evil-save-and-quit evil-save-modified-and-close))

(evil-define-command (evil-quit-without-saving)
  "Close this buffer, dropping changes (ZQ)."
  #:no-repeat
  (evil-quit #t))

(evil-define-command (evil-write-all)
  "Save every buffer that visits a file and has changes (:wa)."
  #:no-repeat
  (when (excerpt-list-buffer?)
    (user-error "Use :w to confirm saving the sources, then :q to close the excerpt list"))
  (let loop ((files (modified-file-buffers)) (n 0))
    (if (null? files)
        (message "Saved ~a buffer~a" n (if (= n 1) "" "s"))
        (%after-file-save (with-current-buffer (car files) (save-buffer))
                          (lambda () (loop (cdr files) (+ n 1)))))))

(evil-define-command (evil-quit-all bang)
  "End the program (:qa). Type :qa! to explicitly discard unsaved changes.
In a page, explain that Edwin cannot close it."
  #:no-repeat
  (interactive "<!>")
  (if (can-kill-emacs?)
      (if bang (user-error "Type :qa! using physical keys to discard changes") (evil--quit-program))
      (message "Edwin lives in this page; close the tab to leave")))

(evil-define-command (evil-save-and-quit-all)
  "Save every changed file, then end the program (:wqa, :xa)."
  #:no-repeat
  (%after-file-save (evil-write-all) (lambda () (evil-quit-all #f))))

(evil-define-command (evil-quit-all-with-error-code code)
  "End the program at once with exit status CODE, 1 by default (:cq).
Nothing is saved: git and other callers read the status as \"abort\"."
  #:no-repeat
  (interactive "<a>")
  (if (can-kill-emacs?)
      (kill-emacs (if (and code (string->number code)) (string->number code) 1))
      (message "Edwin lives in this page; close the tab to leave")))

(evil-define-command (evil-edit file force)
  "Visit FILE (:e), or with # the last file.  With no FILE, reload this buffer's file; :e! drops changes."
  #:no-repeat
  (interactive "<F><!>")
  (cond (file (evil--show-file file))
        ((not (buffer-file-name)) (user-error "E32: No file name"))
        ((and (buffer-modified?) (not force))
         (user-error "E37: No write since last change (add ! to override)"))
        (else (revert-buffer))))
(set-procedure-property! evil-edit 'evil-ex-complete 'file)

(evil-define-command (evil-save-as file)
  "Write the buffer to FILE and visit it (:sav)."
  #:no-repeat
  (interactive "<f>")
  (unless file (user-error "E471: Argument required"))
  (write-file file))
(set-procedure-property! evil-save-as 'evil-ex-complete 'file)

(evil-define-command (evil-read file #!optional beg end above?)
  "Insert the saved file FILE below this line, or the last of the range, or with ABOVE? above it (:r).
With !COMMAND for FILE, insert the output of that shell line and go to its last line (:r !COMMAND)."
  (interactive "<fsh><L><!>")
  (unless file (user-error "E32: No file name"))
  (let* ((buffer (current-buffer)) (origin (copy-marker (point))) (size 0) (separator (%line-terminator))
         (command (evil--shell-line file)) (start #f))
    (unwind-protect
     (begin
       (when end (goto-char (max beg (min (- end 1) (point-max)))))
       (if above? (beginning-of-line) (end-of-line))
       (set! start (point))
       (set! size (if command (call-with-editor-io insert-shell-output command) (call-with-editor-io insert-file-contents file))))
     (begin
       (when (and (= size 0) (marker-position origin)) (with-current-buffer buffer (goto-char origin)))
       (set-marker origin #f)))
    (when (> size 0)
      (with-current-buffer buffer
        (let* ((stop (+ start size)) (last (- stop 1))
               (text-end (cond ((not (eqv? (char-after last) #\newline)) stop)
                               ((and (> last start) (eqv? (char-before last) #\return) (not (eqv? (char-after stop) #\newline))) (- last 1))
                               (else last))))
          (cond (above?
                 (when (= text-end stop) (goto-char stop) (insert separator))
                 (goto-char (if command text-end start)))
                (else
                 ;; The line break after point ends the last line read.
                 (delete-region text-end stop)
                 (goto-char start)
                 (insert separator)
                 (when command (goto-char (+ text-end (string-length separator))))))
          (evil--first-non-blank))))))
(put 'evil-read 'evil-ex-line-0 #t)
(put 'evil-read 'evil-ex-shell-bang #t)
(set-procedure-property! evil-read 'evil-ex-complete 'file)
(set-command-cooperative! 'evil-read)

(evil-define-command (evil-source file)
  "Evaluate FILE, or this buffer (:so)."
  #:no-repeat
  (interactive "<f>")
  (if file (load file) (eval-buffer)))
(set-procedure-property! evil-source 'evil-ex-complete 'file)

(evil-define-command (evil-new-buffer)
  "Show a new empty buffer (:enew)."
  #:no-repeat
  (switch-to-buffer (generate-new-buffer-name "*new*")))

(define (evil--buffer-named name)
  (if (string=? name "#")
      (or (%last-file-buffer) (user-error "E23: No alternate file"))
      (get-buffer name)))

(evil-define-command (evil-buffer name)
  "Show the buffer whose name contains NAME, or with # the last file (:b)."
  #:no-repeat
  (interactive "<a>")
  (if (not name)
      (message "\"~a\"" (buffer-name))
      (let ((exact (evil--buffer-named name)))
        (if exact
            (switch-to-buffer exact)
            (let ((matches (filter (lambda (b) (string-contains (buffer-name b) name)) (buffer-list))))
              (cond ((null? matches) (user-error "E94: No matching buffer for ~a" name))
                    ((pair? (cdr matches)) (user-error "E93: More than one match for ~a" name))
                    (else (switch-to-buffer (car matches)))))))))
(set-procedure-property! evil-buffer 'evil-ex-complete 'buffer)

(evil-define-command (evil-delete-buffer name force)
  "Kill the buffer NAME, # for the last file, or this one (:bd).  :bd! drops unsaved changes."
  #:no-repeat
  (interactive "<a><!>")
  (let ((b (if name (evil--buffer-named name) (current-buffer))))
    (unless b (user-error "E94: No matching buffer for ~a" name))
    (when (and (not force) (buffer-modified? b) (buffer-file-name b))
      (user-error "E89: No write since last change for buffer \"~a\" (add ! to override)" (buffer-name b)))
    (kill-buffer b)))
(set-procedure-property! evil-delete-buffer 'evil-ex-complete 'buffer)

(evil-define-command (evil-file-info)
  "Show the file name, line count and position (:f)."
  #:no-repeat
  (let ((lines (line-number-at-pos (evil--last-line-position))))
    (message "\"~a\"~a ~a line~a --~a%--"
             (or (buffer-file-name) (buffer-name))
             (if (buffer-modified?) " [Modified]" "")
             lines (if (= lines 1) "" "s")
             (quotient (* 100 (line-number-at-pos)) (max 1 lines)))))

(evil-define-command (evil-ex-put beg end register bang)
  "Paste the text of REGISTER on a new line below the last addressed line; with a bang above it (:pu)."
  (interactive "<L><x><!>")
  (let ((text (evil-get-register register)))
    (goto-char (max beg (min (- end 1) (point-max))))
    (evil--paste text 'line 1 (not bang))))

(put 'evil-ex-put 'evil-ex-line-0 #t)

(evil-define-command (evil-ex-mark beg end name)
  "Set mark NAME at the start of the text of the last addressed line (:mark a, :ka)."
  #:no-repeat
  (interactive "<L><a>")
  (cond ((not name) (user-error "E471: Argument required"))
        ((> (string-length name) 1) (user-error "E488: Trailing characters: ~a" name)))
  (evil-set-marker name (evil-first-non-blank-position (max beg (min (- end 1) (point-max))))))

(evil-define-command (evil-ex-left beg end columns)
  "Indent the lines from BEG to END by COLUMNS, or not at all (:left)."
  #:no-repeat
  (interactive "*<L><a>")
  (let ((column (if columns (string->number columns) 0)))
    (unless (and (exact-integer? column) (>= column 0)) (user-error "E474: Invalid argument: ~a" columns))
    (evil--mark-change beg end
                       (lambda ()
                         (indent--shift beg end column #t)
                         (goto-char beg)
                         (evil--first-non-blank)))))

(evil-define-command (evil-lookup)
  "Describe the symbol at point (K). In a code fence with a language server, ask for hover documentation."
  #:no-repeat
  (if (%lsp-body-server?)
      (eldoc)
      (let ((name (thing-at-point 'symbol)))
        (cond ((not name) (user-error "No name at point"))
              ((or (bound? (string->symbol name)) (macro? (string->symbol name))) (describe-function (string->symbol name)))
              (else (user-error "Nothing named ~a" name))))))

(evil-define-command (evil-buffer-menu-visit)
  "In the buffer list, show the buffer on this line; elsewhere move down a line."
  #:no-repeat
  (let ((line (buffer-substring (line-beginning-position) (line-end-position))))
    (if (and (equal? (buffer-name) "*Buffer List*")
             (string-match "^.\\{4\\}\\(.*?\\) +[0-9]+  " line))
        (switch-to-buffer (match-string 1 line))
        (evil-next-line-first-non-blank 1))))

(define evil-quick-reference
  "Edwin key reference                                    q to go back

STATES   Normal: keys are commands.  i a I A o O: Insert state; ESC back.
         v V C-v: Visual (characters, lines, block).  R: Replace.
         C-z: Emacs state, plain Emacs keys; C-z again returns.  Where C-z
         suspends (a terminal), M-x evil-emacs-state goes there.

MOVING   h j k l   w b e ge (W B E gE for WORDs)   0 ^ $ g_ |
         gg G :N   f F t T ; ,   %   { }   H M L   + - RET _
         [( ]) [{ ]} brackets around point   [[ ]] top-level forms
         C-d C-u C-f C-b  C-e C-y  zz zt zb    `a 'a ``  C-o TAB
         g; g, places of changes   gf file named at point   C-^ last file
         A number first repeats a motion: 3w, 5j, 2fx.

SEARCH   /re ?re n N * # g* g# gn  Vim regexps: \\( \\) \\| \\< \\> \\{n,m} \\zs \\ze \\v
         /re/e  /re/s-1  ?re?b+2 end, start or beside it   /re/+1 lines
         :noh hides the highlight.  Smart case unless you :set noic.

OPERATORS take a motion or text object, or act on a selection:
         d delete  c change  y yank  > < shift  = indent
         gu gU g~ case  g? rot13   ! filter through a shell command
         (doubled: dd cc yy >> gUU !!)
TEXT OBJECTS  iw aw iW aW ip ap  i( a( ib  i[ a[  i{ a{ iB  i< a<
         i\" a\" i' a' i` a`         e.g. ciw, da(, yap, >ip, gUiw

EDITING  x X s S C D Y   p P gp gP ]p [p   r R   J gJ   ~   u C-r   .   C-a g- numbers
         \"a before a command uses register a; \"A appends to it.
         qa ... q records a macro into a; @a plays it; @@ again.
         ma sets mark a.  gv reselects.  gi inserts where you left off.

VISUAL   o swaps ends   I A insert on every line of a block
         p replaces     r replaces each character   u U ~ case   J joins

INSERT   C-w delete word   C-u delete to indentation   C-r a paste   C-v the next key as it is
         C-t C-d shift line   C-o one Normal command

WINDOWS  C-h C-j C-k C-l (or C-w h j k l) go left, down, up, right
         C-w s v split   c close   o close the others   w W next, previous
         C-w x exchange with the next   r rotate   H J K L move to that edge
         C-w + - taller, shorter   > < wider, narrower (3 C-w +)   = equal
         C-w u  C-w C-r undo, redo the arrangement

TABS     gt/gT switch tabs; {count}gt selects a tab by number.
         :tabnew [file]  :tabclose [number]  :tabnext [number]
         :tabprevious [count]  :tabfirst  :tablast  :tabmove [number]
         :tabrename [name]  :tabundo

EX       :w [file]  :w !cmd  :q[!]  :wq [file]  :x  :e file  :e!  :sav file
         # is the last file and % this one: :e #  :vs #  :b #  :e %:h/new
         (:p full name  :h directory  :t name  :r no extension  :e extension)
         and in a command: :!wc %  :!cp % %.bak  :make %:r.o  (\\% is the character)
         :r file  :r !cmd  :0r file  :pwd  :make [arguments]
         :b name  :bn  :bp  :bd  :ls  :enew  :wa
         :s/re/new/g  :%s//new/g  :&  :g/re/d  :v/re/d  :g/re/normal A;
         :d :y :> :< :j :m 0 :t $ :pu :normal :noh
         :mark a, :ka mark a line  :left [columns] indents by so much, or 0
         :sort[!] [iunr] [/re/]  by what follows re, or with r by re itself
         :set nu rnu wrap ic scs hls ws sw=4  :reg  :marks  :so
         :cn :cp :cc N next, previous, Nth error (M-g n, M-g p)
         :!cmd runs a shell command   :%!sort filters lines through one
         :(+ 1 2) evaluates Scheme.  :h name describes a procedure.

LEADER   SPC f f find file   SPC b b switch buffer   SPC SPC palette
         SPC h k describe key   SPC e b evaluate buffer  (see init.scm)

FILES    Files are kept in this browser's storage.  emacs.scm, evil.scm
         and init.scm are the configuration; :w saves your copy and it
         loads next time.  M-x reset-config restores the shipped ones.
")

(evil-define-command (evil-help topic)
  "Show the key reference, or describe the procedure TOPIC (:h)."
  #:no-repeat
  (interactive "<a>")
  (cond ((not topic) (evil--show-help-text evil-quick-reference))
        ((bound? (string->symbol topic)) (describe-function (string->symbol topic)))
        ((bound? (string->symbol (string-append "evil-" topic))) (describe-function (string->symbol (string-append "evil-" topic))))
        (else (user-error "E149: Sorry, no help for ~a" topic))))
(set-procedure-property! evil-help 'evil-ex-complete 'function)

;;;; Tab pages

(evil-define-command (evil-ex-tab-new file)
  "Open a tab, optionally visiting FILE (:tabnew, :tabedit)."
  #:no-repeat
  (interactive "<f>")
  (tab-new file))
(set-procedure-property! evil-ex-tab-new 'evil-ex-complete 'file)

(evil-define-command (evil-ex-tab-close number)
  "Close tab NUMBER, or the current tab (:tabclose)."
  #:no-repeat
  (interactive "<a>")
  (tab-close number))

(evil-define-command (evil-ex-tab-next number)
  "Switch to tab NUMBER, or the next tab (:tabnext)."
  #:no-repeat
  (interactive "<a>")
  (evil-tab-next number))

(evil-define-command (evil-ex-tab-previous count)
  "Switch COUNT tabs backward, defaulting to one (:tabprevious)."
  #:no-repeat
  (interactive "<a>")
  (tab-previous count))

(evil-define-command (evil-ex-tab-move number)
  "Move the current tab after tab NUMBER, or to the end (:tabmove)."
  #:no-repeat
  (interactive "<a>")
  (evil-tab-move number))

(evil-define-command (evil-ex-tab-rename name)
  "Rename the current tab; omit NAME to restore its default (:tabrename)."
  #:no-repeat
  (interactive "<a>")
  (tab-rename (or name "")))

(for-each
 (lambda (command) (set-procedure-property! command 'evil-ex-address 'tab))
 (list evil-ex-tab-close evil-ex-tab-next evil-ex-tab-move))

;;;; Ex commands

(for-each
 (lambda (c) (evil--define-own-ex-cmd (car c) (cdr c)))
 '(("w[rite]" . evil-write) ("q[uit]" . evil-quit) ("wq" . evil-save-and-quit)
   ("x[it]" . evil-save-modified-and-close) ("exi[t]" . evil-save-modified-and-close)
   ("wa[ll]" . evil-write-all) ("qa[ll]" . evil-quit-all) ("wqa[ll]" . evil-save-and-quit-all) ("xa[ll]" . evil-save-and-quit-all)
   ("cq[uit]" . evil-quit-all-with-error-code) ("quita[ll]" . evil-quit-all)
   ("e[dit]" . evil-edit) ("ene[w]" . evil-new-buffer) ("sav[eas]" . evil-save-as) ("r[ead]" . evil-read)
   ("so[urce]" . evil-source) ("f[ile]" . evil-file-info) ("pw[d]" . evil-ex-print-directory) ("mak[e]" . evil-ex-make)
   ("b[uffer]" . evil-buffer) ("bn[ext]" . evil-next-buffer) ("bp[revious]" . evil-prev-buffer) ("bN[ext]" . evil-prev-buffer)
   ("bd[elete]" . evil-delete-buffer) ("ls" . list-buffers) ("buffers" . list-buffers) ("files" . list-buffers)
   ("s[ubstitute]" . evil-ex-substitute) ("&" . evil-ex-repeat-substitute) ("&&" . evil-ex-repeat-substitute)
   ("~" . evil-ex-repeat-substitute)
   ("g[lobal]" . evil-ex-global) ("v[global]" . evil-ex-vglobal) ("norm[al]" . evil-ex-normal)
   ("d[elete]" . evil-delete) ("y[ank]" . evil-yank) ("pu[t]" . evil-ex-put) ("j[oin]" . evil-ex-join)
   (">" . evil-shift-right) ("<" . evil-shift-left) ("m[ove]" . evil-ex-move) ("t" . evil-ex-copy) ("co[py]" . evil-ex-copy)
   ("p[rint]" . evil-ex-print) ("sor[t]" . evil-ex-sort) ("noh[lsearch]" . evil-ex-nohighlight) ("se[t]" . evil-ex-set)
   ("reg[isters]" . evil-ex-registers) ("di[splay]" . evil-ex-registers) ("marks" . evil-ex-marks)
   ("ma[rk]" . evil-ex-mark) ("k" . evil-ex-mark) ("le[ft]" . evil-ex-left)
   ("u[ndo]" . evil-undo) ("red[o]" . evil-redo) ("h[elp]" . evil-help)
   ("tabnew" . evil-ex-tab-new) ("tabe[dit]" . evil-ex-tab-new) ("tabc[lose]" . evil-ex-tab-close)
   ("tabn[ext]" . evil-ex-tab-next) ("tabp[revious]" . evil-ex-tab-previous) ("tabN[ext]" . evil-ex-tab-previous)
   ("tabfir[st]" . tab-first) ("tabr[ewind]" . tab-first) ("tabl[ast]" . tab-last)
   ("tabm[ove]" . evil-ex-tab-move) ("tabrename" . evil-ex-tab-rename) ("tabundo" . tab-undo)
   ("undotree" . undo-tree-visualize) ("history" . buffer-history)
   ("diffsplit" . evil-diffsplit)
   ("sp[lit]" . evil-window-split-file) ("vs[plit]" . evil-window-vsplit-file) ("new" . evil-window-new)
   ("on[ly]" . evil-window-close-others) ("clo[se]" . delete-window) ("q[uit]" . evil-quit)
   ("!" . evil-ex-shell-command)))

;;;; Key bindings

(evil--bind evil-motion-state-map
  "h" 'evil-backward-char       "<left>" 'evil-backward-char   "DEL" 'evil-backward-char
  "l" 'evil-forward-char        "<right>" 'evil-forward-char   "SPC" 'evil-forward-char
  "j" 'evil-next-line           "<down>" 'evil-next-line       "g j" 'evil-next-visual-line
  "k" 'evil-previous-line       "<up>" 'evil-previous-line     "g k" 'evil-previous-visual-line
  "w" 'evil-forward-word-begin  "W" 'evil-forward-WORD-begin
  "b" 'evil-backward-word-begin "B" 'evil-backward-WORD-begin
  "e" 'evil-forward-word-end    "E" 'evil-forward-WORD-end
  "g e" 'evil-backward-word-end "g E" 'evil-backward-WORD-end
  "0" 'evil-beginning-of-line   "<home>" 'evil-beginning-of-line
  "g 0" 'evil-beginning-of-visual-line  "g ^" 'evil-first-non-blank-of-visual-line
  "g $" 'evil-end-of-visual-line        "g M" 'evil-percentage-of-line  "g o" 'evil-goto-char
  "^" 'evil-first-non-blank     "$" 'evil-end-of-line          "<end>" 'evil-end-of-line
  "g _" 'evil-last-non-blank    "|" 'evil-goto-column
  "g g" 'evil-goto-first-line   "G" 'evil-goto-line
  "f" 'evil-find-char           "F" 'evil-find-char-backward
  "t" 'evil-find-char-to        "T" 'evil-find-char-to-backward
  ";" 'evil-repeat-find-char    "," 'evil-repeat-find-char-reverse
  "%" 'evil-jump-item
  ")" 'evil-forward-sentence    "(" 'evil-backward-sentence
  "}" 'evil-forward-paragraph   "{" 'evil-backward-paragraph
  "[ (" 'evil-previous-open-paren  "] )" 'evil-next-close-paren
  "[ {" 'evil-previous-open-brace  "] }" 'evil-next-close-brace
  "[ [" 'evil-backward-section-begin  "] ]" 'evil-forward-section-begin
  "H" 'evil-window-top          "M" 'evil-window-middle        "L" 'evil-window-bottom
  "+" 'evil-next-line-first-non-blank  "RET" 'evil-next-line-first-non-blank
  "-" 'evil-previous-line-first-non-blank  "_" 'evil-next-line-1-first-non-blank
  "`" 'evil-goto-mark           "'" 'evil-goto-mark-line
  "/" 'evil-search-forward      "?" 'evil-search-backward
  "n" 'evil-search-next         "N" 'evil-search-previous
  "*" 'evil-search-word-forward "#" 'evil-search-word-backward
  "g *" 'evil-search-unbounded-word-forward  "g #" 'evil-search-unbounded-word-backward
  ":" 'evil-ex
  "g z" 'undo-tree-visualize     "g H" 'buffer-history
  "C-o" 'evil-jump-backward     "TAB" 'evil-jump-forward
  "C-d" 'evil-scroll-down       "C-u" 'evil-scroll-up
  "C-f" 'evil-scroll-page-down  "C-b" 'evil-scroll-page-up
  "<next>" 'evil-scroll-page-down  "<prior>" 'evil-scroll-page-up
  "C-e" 'evil-scroll-line-down  "C-y" 'evil-scroll-line-up
  "z z" 'evil-scroll-line-to-center  "z t" 'evil-scroll-line-to-top
  "z b" 'evil-scroll-line-to-bottom
  "v" 'evil-visual-char         "V" 'evil-visual-line          "C-v" 'evil-visual-block    "C-q" 'evil-visual-block
  "K" 'evil-lookup
  "] b" 'evil-next-buffer       "[ b" 'evil-prev-buffer
  "C-^" 'evil-switch-to-last-file  "C-6" 'evil-switch-to-last-file
  "g f" 'evil-find-file-at-point
  "C-w s" 'split-window-below   "C-w v" 'split-window-right
  "C-w c" 'delete-window        "C-w q" 'evil-quit
  "C-w o" 'delete-other-windows "C-w n" 'evil-window-new
  "C-w w" 'other-window         "C-w W" 'evil-window-prev   "C-w C-w" 'other-window
  "C-w h" 'windmove-left        "C-w j" 'windmove-down
  "C-w k" 'windmove-up          "C-w l" 'windmove-right
  "C-w <left>" 'windmove-left   "C-w <down>" 'windmove-down
  "C-w <up>" 'windmove-up       "C-w <right>" 'windmove-right
  "C-h" 'windmove-left          "C-j" 'windmove-down
  "C-k" 'windmove-up            "C-l" 'windmove-right
  "C-w r" 'evil-window-rotate-downwards "C-w x" 'evil-window-exchange
  "C-w H" 'evil-window-move-far-left    "C-w J" 'evil-window-move-very-bottom
  "C-w K" 'evil-window-move-very-top    "C-w L" 'evil-window-move-far-right
  "C-w +" 'evil-window-increase-height  "C-w -" 'evil-window-decrease-height
  "C-w >" 'evil-window-increase-width   "C-w <" 'evil-window-decrease-width
  "C-w =" 'balance-windows
  "C-w u" 'winner-undo          "C-w C-r" 'winner-redo
  "C-z" 'evil-emacs-state
  "ESC" 'evil-force-normal-state)

(define-key evil-operator-state-map "i" evil-inner-text-objects-map)
(define-key evil-operator-state-map "g n" 'evil-next-match)
(define-key evil-operator-state-map "z" 'evil-snipe-s)
(define-key evil-operator-state-map "Z" 'evil-snipe-S)
(define-key evil-operator-state-map "a" evil-outer-text-objects-map)

(evil--bind evil-inner-text-objects-map
  "w" 'evil-inner-word  "W" 'evil-inner-WORD  "s" 'evil-inner-sentence  "p" 'evil-inner-paragraph
  "(" 'evil-inner-paren ")" 'evil-inner-paren "b" 'evil-inner-paren
  "[" 'evil-inner-bracket "]" 'evil-inner-bracket
  "{" 'evil-inner-curly "}" 'evil-inner-curly "B" 'evil-inner-curly
  "<" 'evil-inner-angle ">" 'evil-inner-angle "t" 'evil-inner-tag
  "\"" 'evil-inner-double-quote "'" 'evil-inner-single-quote "`" 'evil-inner-back-quote)

(evil--bind evil-outer-text-objects-map
  "w" 'evil-a-word  "W" 'evil-a-WORD  "s" 'evil-a-sentence  "p" 'evil-a-paragraph
  "(" 'evil-a-paren ")" 'evil-a-paren "b" 'evil-a-paren
  "[" 'evil-a-bracket "]" 'evil-a-bracket
  "{" 'evil-a-curly "}" 'evil-a-curly "B" 'evil-a-curly
  "<" 'evil-an-angle ">" 'evil-an-angle "t" 'evil-a-tag
  "\"" 'evil-a-double-quote "'" 'evil-a-single-quote "`" 'evil-a-back-quote)

(evil--bind evil-normal-state-map
  "i" 'evil-insert          "a" 'evil-append
  "I" 'evil-insert-line     "A" 'evil-append-line      "g I" 'evil-insert-0-line
  "o" 'evil-open-below      "O" 'evil-open-above
  "g ;" 'evil-goto-last-change "g ," 'evil-goto-last-change-reverse
  "g n" 'evil-select-next-match
  "g i" 'evil-insert-resume "R" 'evil-enter-replace-state
  "g t" 'evil-tab-next      "g T" 'tab-previous
  "d" 'evil-delete          "c" 'evil-change          "y" 'evil-yank
  "x" 'evil-delete-char     "<deletechar>" 'evil-delete-char
  "X" 'evil-delete-backward-char
  "s" 'evil-substitute      "S" 'evil-change-whole-line
  "C" 'evil-change-line     "D" 'evil-delete-line     "Y" 'evil-yank-line
  "p" 'evil-paste-after     "P" 'evil-paste-before
  "g p" 'evil-paste-after-cursor-after  "g P" 'evil-paste-before-cursor-after
  "] p" 'evil-paste-after-indented      "[ p" 'evil-paste-before-indented
  "] P" 'evil-paste-before-indented     "[ P" 'evil-paste-before-indented
  "r" 'evil-replace-char    "~" 'evil-invert-char
  "J" 'evil-join            "g J" 'evil-join-whitespace
  "u" 'evil-undo            "C-r" 'evil-redo
  "g ~" 'evil-invert-case   "g u" 'evil-downcase      "g U" 'evil-upcase
  "g ?" 'evil-rot13
  "g q" 'evil-fill          "g w" 'evil-fill-and-keep-point
  ">" 'evil-shift-right     "<" 'evil-shift-left      "=" 'evil-indent
  "!" 'evil-shell-command
  "." 'evil-repeat
  "q" 'evil-record-macro    "@" 'evil-execute-macro
  "m" 'evil-set-mark
  "&" 'evil-ex-repeat-substitute
  "g v" 'evil-visual-restore
  "g a" 'what-cursor-position
  "C-a" 'evil-increment       "g =" 'evil-increment       "g -" 'evil-decrement
  "Z Z" 'evil-save-modified-and-close  "Z Q" 'evil-quit-without-saving)

(evil--bind evil-visual-state-map
  "ESC" 'evil-exit-visual-state  "C-g" 'evil-exit-visual-state
  "o" 'evil-visual-exchange-corners  "O" 'evil-visual-rotate
  "I" 'evil-visual-insert   "A" 'evil-visual-append
  "x" 'evil-delete          "<deletechar>" 'evil-delete
  "s" 'evil-change
  "D" 'evil-delete-whole-lines  "X" 'evil-delete-whole-lines
  "Y" 'evil-yank-whole-lines
  "S" 'evil-change-whole-lines  "R" 'evil-change-whole-lines  "C" 'evil-visual-change-line
  "p" 'evil-visual-paste    "P" 'evil-visual-paste-keep
  "r" 'evil-replace-region  "J" 'evil-join-lines      "g J" 'evil-join-lines-whitespace
  "u" 'evil-downcase        "U" 'evil-upcase          "~" 'evil-invert-case)
(define-key evil-visual-state-map "i" evil-inner-text-objects-map)
(define-key evil-visual-state-map "g n" 'evil-select-next-match)
(define-key evil-visual-state-map "a" evil-outer-text-objects-map)

(evil--bind evil-insert-state-map
  "ESC" 'evil-normal-state
  "RET" 'evil-newline-and-indent
  "C-w" 'evil-delete-backward-word
  "C-u" 'evil-delete-back-to-indentation
  "C-r" 'evil-paste-from-register
  "C-v" 'quoted-insert          "C-q" 'quoted-insert
  "C-o" 'evil-execute-in-normal-state
  "C-t" 'evil-shift-right-line
  "C-d" 'evil-shift-left-line
  "TAB" 'indent-for-tab-command
  "C-SPC" 'completion-at-point
  "C-z" 'evil-emacs-state)

;; What is typed after : and / may hold the characters of any key.
(define minibuffer-ex-map (make-sparse-keymap))
(define minibuffer-vim-search-map (make-sparse-keymap))
(for-each (lambda (map) (evil--bind map "C-v" 'quoted-insert "C-q" 'quoted-insert))
          (list minibuffer-ex-map minibuffer-vim-search-map))

(evil--bind evil-replace-state-map
  "DEL" 'evil-replace-backspace)

(evil--bind evil-emacs-state-map
  "C-z" 'evil-exit-emacs-state)

(evil-define-key 'motion 'special-mode
  "q" 'quit-window
  "RET" 'evil-buffer-menu-visit)

(set! evil-motion-state-modes (append evil-motion-state-modes '(git-status-mode git-log-mode git-revision-mode git-blame-mode
                                                                jj-log-mode jj-change-mode)))

;; Linked panes keep their buffer's major mode. Only the display knows
;; whether this window is still a comparison pane or only its tab survives.
(define side-diff-map (make-sparse-keymap "side-diff-map"))
(define side-diff-closed-map (make-sparse-keymap "side-diff-closed-map"))
(define side-diff-normal-map (make-sparse-keymap "side-diff-normal-map"))
(set-keymap-parent side-diff-normal-map side-diff-map)
(evil--bind side-diff-map
  "C-c C-n" 'diff-next-change "C-c C-p" 'diff-previous-change
  "C-c C-o" 'diff-take-change "C-c C-d" 'diff-push-change "C-c C-q" 'diff-close
  "C-c 1" 'diff-take-ours "C-c 2" 'diff-take-theirs "C-c 3" 'diff-take-both)
(define-key side-diff-closed-map "C-c C-q" 'diff-close)
(evil--bind side-diff-normal-map "] c" 'diff-next-change "[ c" 'diff-previous-change)

;; git's status buffer (SPC g g), as evil-collection binds magit's: TAB folds
;; the section at point, g r reads the repository again, C-j and C-k step
;; through the sections, g j and g k through those of the same depth.
(evil-define-key 'motion 'git-status-mode
  "TAB" 'git-status-toggle
  "RET" 'git-status-visit
  "D" 'git-compare-side-by-side
  "C-c i" 'git-compare-side-by-side-index
  "C-c c" 'git-compare-side-by-side-conflict
  "g r" 'git-status-refresh
  "C-j" 'git-status-next-section
  "C-k" 'git-status-previous-section
  "g j" 'git-status-next-sibling
  "g k" 'git-status-previous-sibling
  "?" 'git-status-help
  "q" 'quit-window)
;; s, u and x stage, unstage and discard the file, hunk or part at point, and
;; in Visual state the lines selected within one hunk: bound in Visual state
;; too, where evil's own s, u and x would come first.
(evil-define-key '(motion visual) 'git-status-mode
  "s" 'git-status-stage
  "u" 'git-status-unstage
  "x" 'git-status-discard)
;; c c, c a, c w and c f commit, amend, reword and fix up, as evil-collection
;; binds magit's commit transient (c) and its suffixes, in the status and the
;; log buffers: c f there fixes up the commit at point.
(for-each
 (lambda (mode)
   (evil-define-key 'motion mode
     "c c" 'git-commit
     "c a" 'git-commit-amend
     "c w" 'git-commit-reword
     "c f" 'git-commit-fixup))
 '(git-status-mode git-log-mode))
;; l l shows HEAD's log, as evil-collection binds magit's log transient (l)
;; and its suffix.
(evil-define-key 'motion 'git-status-mode
  "l l" 'git-log)
;; Branches, checkout, reset, stash and tags, in the status and the log
;; buffers, as evil-collection binds magit's transients and their suffixes:
;; b (branch), O (reset: magit's X), z (stash; z is no fold prefix in these
;; buffers) and t (tag), with x for delete in b and t as for magit's k.  They
;; act on the commit or the stash at point, or ask.  f (fetch), F (pull) and
;; p (push: magit's P) with u for the upstream, f a for every remote and p f
;; for a force push (magit's -f switch: --force-with-lease) act on the
;; current branch.  m (merge), A (cherry-pick), _ (revert: evil-collection's
;; key for magit's) and r (rebase) start one, m m, A A, _ _ and r r go on
;; with the one in progress, s skips its commit and a aborts it; r e rebases
;; onto a revision, r u onto the upstream, r i interactively from the commit
;; at point.
(for-each
 (lambda (mode)
   (evil-define-key 'motion mode
     "b b" 'git-checkout
     "b c" 'git-branch-create
     "b n" 'git-branch-new
     "b x" 'git-branch-delete
     "b m" 'git-branch-rename
     "O s" 'git-reset-soft
     "O m" 'git-reset-mixed
     "O h" 'git-reset-hard
     "z z" 'git-stash
     "z i" 'git-stash-index
     "z a" 'git-stash-apply
     "z p" 'git-stash-pop
     "z k" 'git-stash-drop
     "t t" 'git-tag-create
     "t x" 'git-tag-delete
     "f u" 'git-fetch
     "f a" 'git-fetch-all
     "F u" 'git-pull
     "p u" 'git-push
     "p f" 'git-push-force
     "m m" 'git-merge
     "m a" 'git-merge-abort
     "A s" 'git-cherry-pick-skip
     "A a" 'git-cherry-pick-abort
     "_ s" 'git-revert-skip
     "_ a" 'git-revert-abort
     "r e" 'git-rebase
     "r i" 'git-rebase-interactive
     "r u" 'git-rebase-upstream
     "r r" 'git-rebase-continue
     "r s" 'git-rebase-skip
     "r a" 'git-rebase-abort)
   ;; A A and _ _ act on the commits selected too
   (evil-define-key '(motion visual) mode
     "A A" 'git-cherry-pick
     "_ _" 'git-revert))
 '(git-status-mode git-log-mode))
;; The log buffer: RET shows the commit at point, + reads the next page
;; (evil-collection's key for magit's longer log), g r reads it again from
;; HEAD.
(evil-define-key 'motion 'git-log-mode
  "RET" 'git-status-visit
  "+" 'git-log-more
  "g r" 'git-status-refresh
  "q" 'quit-window)
;; The revision buffer: its files and hunks fold and step as the status
;; buffer's do; RET on a parent shows it, on a hunk visits the file.
(evil-define-key 'motion 'git-revision-mode
  "TAB" 'git-status-toggle
  "RET" 'git-status-visit
  "D" 'git-compare-side-by-side
  "g r" 'git-status-refresh
  "C-j" 'git-status-next-section
  "C-k" 'git-status-previous-section
  "g j" 'git-status-next-sibling
  "g k" 'git-status-previous-sibling
  "q" 'quit-window)
;; The blame buffer (SPC g b): RET on a line shows the commit that last
;; changed it, g r blames the file again.
(evil-define-key 'motion 'git-blame-mode
  "RET" 'git-status-visit
  "g r" 'git-status-refresh
  "q" 'quit-window)

;; jj's log (SPC g J, SPC g g in a jj workspace): RET shows the change at
;; point, + reads more, g r reads it again.  Its change view folds, steps
;; and visits as git's revision buffer does; RET on a parent shows it.
;; In both, majutsu's Evil keys act on the change at point (the one the
;; view shows): o new, c describe, e edit, x abandon, s squash, r rebase
;; (on the source, then on the change to put it on), u undo and C-r redo.
(evil-define-key 'motion 'jj-log-mode
  "RET" 'git-status-visit
  "+" 'jj-log-more
  "g r" 'git-status-refresh
  "q" 'quit-window)
(for-each (lambda (mode)
            (evil-define-key 'motion mode
              "o" 'jj-new
              "c" 'jj-describe
              "e" 'jj-edit
              "x" 'jj-abandon
              "s" 'jj-squash
              "r" 'jj-rebase
              "u" 'jj-undo
              "C-r" 'jj-redo))
          '(jj-log-mode jj-change-mode))
;; Remotes and bookmarks, with the prefixes git's buffers use: f (fetch) f
;; from jj's remotes and a from all, p (push) p the bookmarks on the change
;; at point, c the change under a new bookmark, d the deletions; b, majutsu's
;; bookmark transient's suffixes: c create, s set, r rename, d delete, f
;; forget, t track, u untrack.
(for-each (lambda (mode)
            (evil-define-key 'motion mode
              "f f" 'jj-git-fetch
              "f a" 'jj-git-fetch-all
              "p p" 'jj-git-push
              "p c" 'jj-git-push-change
              "p d" 'jj-git-push-deleted
              "b c" 'jj-bookmark-create
              "b s" 'jj-bookmark-set
              "b r" 'jj-bookmark-rename
              "b d" 'jj-bookmark-delete
              "b f" 'jj-bookmark-forget
              "b t" 'jj-bookmark-track
              "b u" 'jj-bookmark-untrack))
          '(jj-log-mode jj-change-mode))
;; S, majutsu's too, splits the file at point off the change the view
;; shows, and in Visual state the files selected: bound in Visual state too.
(evil-define-key '(motion visual) 'jj-change-mode
  "S" 'jj-split)
(evil-define-key 'motion 'jj-change-mode
  "TAB" 'git-status-toggle
  "RET" 'git-status-visit
  "D" 'jj-compare-side-by-side
  "C-c c" 'jj-compare-side-by-side-conflict
  "g r" 'git-status-refresh
  "C-j" 'git-status-next-section
  "C-k" 'git-status-previous-section
  "g j" 'git-status-next-sibling
  "g k" 'git-status-previous-sibling
  "q" 'quit-window)

;; *Async Shell Command* (M-&): C-c C-k interrupts its command; q and SPC come from special-mode.
(evil-define-key 'motion 'async-shell-command-mode "C-c C-k" 'kill-compilation)

;; In a grep draft C-c C-c, C-x C-s and ZZ apply to the source buffers without
;; saving them. C-c C-k and ZQ discard the draft.
(evil-define-key 'motion 'grep-mode
  "C-c C-p" 'grep-change-to-grep-edit-mode
  "C-c C-l" 'grep-open-live-excerpts)
(evil-define-key 'motion 'excerpt-list-mode
  "q" 'quit-window
  "RET" 'excerpt-list-go-to-origin
  "C-c C-l" 'excerpt-list-load-more
  "C-c C-s" 'save-source-at-point
  "C-x C-s" 'save-buffer
  "Z Z" 'evil-save-modified-and-close
  "Z Q" 'evil-quit-without-saving
  "C-c C-r" 'excerpt-list-refresh
  "g r" 'excerpt-list-refresh)
(evil-define-key '(normal insert visual) 'grep-edit-mode
  "C-c C-c" 'grep-edit-finish
  "C-x C-s" 'grep-edit-finish
  "C-c C-k" 'grep-edit-abort)
(evil-define-key 'normal 'grep-edit-mode
  "Z Z" 'grep-edit-finish
  "Z Q" 'grep-edit-abort)

;; A rebase's todo, as evil-collection binds magit's git-rebase-mode: in Normal
;; state p, r, e, s, f and d set the action of the commit line at point (in
;; place of evil's paste, replace, end of word, snipe, find and delete), M-k
;; and M-j move the step at point, Z Z hands the todo to git and Z Q aborts.
;; Insert state edits it as text.
(evil-define-key 'normal 'git-rebase-todo-mode
  "p" 'git-rebase-todo-pick
  "r" 'git-rebase-todo-reword
  "e" 'git-rebase-todo-edit
  "s" 'git-rebase-todo-squash
  "f" 'git-rebase-todo-fixup
  "d" 'git-rebase-todo-drop
  "M-k" 'git-rebase-todo-move-up
  "M-j" 'git-rebase-todo-move-down
  "Z Z" 'git-rebase-todo-finish
  "Z Q" 'git-rebase-todo-abort)

;; Conflict markers (vc-conflict-mode): ] n and [ n go to the next and the previous conflict; the
;; C-c ^ keys of scm/emacs.scm hold in Normal and Insert state too.
(evil-define-key 'normal 'vc-conflict-mode
  "] n" 'vc-conflict-next
  "[ n" 'vc-conflict-previous)
(evil-define-key '(normal insert) 'vc-conflict-mode
  "C-c ^ n" 'vc-conflict-next
  "C-c ^ p" 'vc-conflict-previous
  "C-c ^ u" 'vc-conflict-keep-ours
  "C-c ^ l" 'vc-conflict-keep-theirs
  "C-c ^ a" 'vc-conflict-keep-both
  "C-c ^ d u" 'vc-conflict-diff3-keep-ours
  "C-c ^ d l" 'vc-conflict-diff3-keep-theirs
  "C-c ^ d a" 'vc-conflict-diff3-keep-both)

;; The time machine (SPC g t, git-timemachine-mode): p and n show the file's
;; older and newer revision, as git-timemachine's own keys and over evil's
;; search; C-k and C-j as evil-collection binds them; q leaves.
(evil-define-key 'normal 'git-timemachine-mode
  "p" 'git-timemachine-show-previous-revision
  "n" 'git-timemachine-show-next-revision
  "C-k" 'git-timemachine-show-previous-revision
  "C-j" 'git-timemachine-show-next-revision
  "q" 'git-timemachine-quit)

;; Surround, snipe and comments take s, S and gc from the default bindings above.
(define-key evil-normal-state-map "s" 'evil-snipe-s)
(define-key evil-normal-state-map "S" 'evil-snipe-S)
(define-key evil-motion-state-map "s" 'evil-snipe-s)
(define-key evil-motion-state-map "S" 'evil-snipe-S)
(define-key evil-operator-state-map "s" 'evil-surround-edit)
(define-key evil-visual-state-map "S" 'evil-surround-region)
(define-key evil-normal-state-map "g c" 'evil-comment-operator)
(define-key evil-visual-state-map "g c" 'evil-comment-operator)
;; M-; on a selection comments its lines, as comment-line does on the region Evil makes of it in Emacs: Edwin's
;; region is the raw point and mark, which in linewise Visual stop short of the last line.
(define-key evil-visual-state-map "M-;" 'evil-comment-operator)

;; A language server's cross references and hover (src/lsp.ts), as Evil and evil-collection bind them: g d,
;; g r and K (eldoc, in place of evil-lookup) while eglot-mode is on, C-t back (Evil's pop-tag-mark); M-. M-?
;; and M-, are global (scm/emacs.scm). In *xref*, RET visits the row at point and o shows it; q and SPC come
;; from special-mode.
(evil-define-key 'normal 'eglot-mode
  "g d" 'xref-find-definitions
  "g r" 'xref-find-references
  "K" 'eldoc)
(define-key evil-normal-state-map "C-t" 'xref-go-back)
(evil-define-key 'motion 'xref-mode
  "RET" 'xref-goto-xref
  "o" 'xref-show-location-at-point)
;; A diagnostics list (flymake-show-buffer-diagnostics, src/lsp.ts), as *xref*: RET visits the row's place, o
;; shows it.
(evil-define-key 'motion 'flymake-diagnostics-buffer-mode
  "RET" 'flymake-goto-diagnostic
  "o" 'flymake-show-diagnostic)

;;; Avy jumps search only the selected window, in screen order. The key reader
;;; owns the temporary labels; it knows nothing about words, lines, or jumps.
(defvar avy-keys "asdfghjklqwertyuiopzxcvbnm" "Letters used for Avy labels, in order of preference.")
(define avy--symbol-punctuation (string->list "!?*<>=+/-"))
(define (avy--symbol-char? ch)
  (or (word-char? ch) (and (char? ch) (memv ch avy--symbol-punctuation))))
(define avy--ink (regexp "[^ \\t]"))

(define (avy--prefix? constituent? p)
  ;; At a left clip edge the preceding character may be outside the visible
  ;; span. Classify it, but never let a literal match start there.
  (or (not constituent?)
      (and (constituent? (char-after p))
           (or (= p (point-min))
               (let ((wide (and (> p (+ 1 (point-min))) (char-after (- p 2)))))
                 (not (constituent? (if (and wide (> (char->integer wide) #xffff))
                                        wide (char-before p)))))))))

(define (avy--matches rows constituent? query stride)
  (let ((rx (regexp (regexp-quote query) "iu")))
    (let scan ((rest rows) (out '()) (budget evil--screen-search-limit))
      (if (null? rest) (reverse out)
          (let* ((row (car rest)) (beg (car row)) (end (cdr row)) (left (- budget (- end beg))))
            (when (< left 0) (user-error "Too much visible text to label"))
            (let ((text (buffer-substring beg end)))
              (let hits ((at 0) (out out))
                (let ((i (regexp-match-index rx text at)))
                  (if i
                      (let* ((p (+ beg i)) (landing (and (avy--prefix? constituent? p)
                                                         (grapheme-start-position p evil--screen-search-limit))))
                        (hits (+ i stride) (if (and landing (or (null? out) (not (= landing (car out)))))
                                               (cons landing out) out)))
                      (scan (cdr rest) out left))))))))))

(define (avy--choose choices)
  (cond ((null? choices) (user-error "No matches on screen"))
        ((null? (cdr choices)) (car choices))
        (else (read-position-label choices avy-keys))))

(define (avy--jump first second constituent?)
  (let* ((target (capture-buffer-edit-target)) (rows (window-visible-line-ranges (and first #t)))
         (p (avy--choose
             (if first (avy--matches rows constituent? (if second (string first second) (string first))
                                     (string-length (string first)))
                 (map car rows)))))
    (unless (buffer-edit-target-live? target) (user-error "The jump target changed"))
    (let* ((dest (if first p
                     (let* ((end (cdr (assv p rows))) (stop (min end (+ p evil--screen-search-limit)))
                            (ink (regexp-match-index avy--ink (buffer-substring p stop))))
                       (cond (ink (+ p ink)) ((= stop end) end)
                             (else (user-error "Too much indentation on the selected line"))))))
           (landing (grapheme-start-position dest evil--screen-search-limit)))
      (unless (= landing (point))
        (evil-set-jump)
        (goto-char landing)
        (pulse-line)))))

(define-command (avy-goto-char char)
  "Jump to a visible occurrence of CHAR, chosen by its label (SPC a)."
  (interactive "cchar: ")
  (avy--jump char #f #f))
(define-command (avy-goto-char-2 c1 c2)
  "Jump to a visible pair of characters."
  (interactive "cchar 1: \ncchar 2: ")
  (avy--jump c1 c2 #f))
(define-command (avy-goto-line)
  "Jump to a visible line, chosen by its label (SPC l)."
  (avy--jump #f #f #f))
(define-command (avy-goto-symbol-1 char)
  "Jump to a visible symbol starting with CHAR (SPC s)."
  (interactive "cchar: ")
  (avy--jump char #f avy--symbol-char?))
(define-command (avy-goto-word-1 char)
  "Jump to a visible word starting with CHAR."
  (interactive "cchar: ")
  (avy--jump char #f word-char?))

(for-each (lambda (cmd)
            (put cmd 'evil-repeat 'abort)
            (put cmd 'input-at-origin 'key-snapshot)
            (set-command-cooperative! cmd))
          '(avy-goto-char avy-goto-char-2 avy-goto-line avy-goto-symbol-1 avy-goto-word-1))

;;; evil.scm ends here
