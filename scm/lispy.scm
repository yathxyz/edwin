;;; lispy.scm: structural editing of Lisp code, as the owner's Emacs has it from lispy and lispyville (key themes
;;; slurp/barf-lispy and additional): lispy-mode, on in every Lisp buffer, and its commands, which slurp, barf,
;;; raise, splice, wrap, convolute, clone, join and split lists. They move brackets whole or take whole
;;; expressions read off the Lisp lexer, so a balanced buffer stays balanced, and reindent the lines they move.
;;; Point is taken as the Normal-state cursor shows it, on the character after it.
;;; Loads after prog.scm, whose Lisp modes it serves.

(define-minor-mode lispy-mode
  "Structural editing keys in a Lisp buffer, in Normal state: > slurps and < barfs, M-r raises the expression at
point, M-R the list around it, M-s splices, M-S splits, M-J joins, M-v convolutes, M-( wraps. On in every Lisp
buffer (lisp-buffer?); turned off, > and < shift lines again.")

(define (lispy--ensure)
  "find-file-hook and after-change-major-mode-hook: lispy-mode on in a Lisp buffer, off in any other."
  (cond ((lisp-buffer?) (unless lispy-enabled (lispy-mode 1)))
        (lispy-enabled (lispy-mode -1))))

(add-hook! 'find-file-hook lispy--ensure)
(add-hook! 'after-change-major-mode-hook lispy--ensure)
;; The buffers made before this file loaded, *scratch* among them.
(for-each (lambda (b) (with-current-buffer b (lispy--ensure))) (buffer-list))

(define (lispy--start span) (vector-ref span 0))
(define (lispy--datum-end span) (vector-ref span 1))
(define (lispy--dispatch span) (vector-ref span 1))
(define (lispy--open span) (vector-ref span 2))
(define (lispy--end span) (vector-ref span 3))

(define (lispy--datum)
  (or (lisp-syntax-facts 'datum (point)) (user-error "No expression here")))

(define (lispy--count count)
  (if (and (integer? count) (> count 0)) count 1))

(define (lispy--line-break? ch p)
  (or (eqv? ch #\newline)
      (and (eqv? ch #\return) (eqv? (char-after (+ p 1)) #\newline))))

;; Indent nonblank lines that start strictly inside the edit. Keep the cursor on
;; its character (or move it to the first nonblank when it was in indentation).
(define (lispy--reindent start end)
  (let ((cursor (point)))
    (goto-char start)
    (let loop ((line (+ 1 (line-end-position))) (end end) (cursor cursor))
      (if (>= line end)
          (goto-char cursor)
          (begin
            (goto-char line)
            (skip-chars-forward " \t")
            (let ((first (point)) (next (char-after)))
              (if (or (not next) (lispy--line-break? next first))
                  (loop (+ 1 (line-end-position)) end cursor)
                  (begin
                    (lisp-indent-line)
                    (let ((change (- (point) first)))
                      (loop (+ 1 (line-end-position)) (+ end change)
                            (cond ((>= cursor first) (+ cursor change))
                                  ((>= cursor line) (point))
                                  (else cursor)))))))))))
  #f)

(define (lispy--replace start end text cursor)
  (replace-region start end text)
  (goto-char cursor)
  (lispy--reindent start (+ start (string-length text))))

(define (lispy--raise start count)
  (let loop ((start start) (left (lispy--count count)) (first? #t))
    (let ((parent (lisp-syntax-facts 'enclosing-list start)))
      (cond
       (parent
        (let* ((end (or (scan-syntax 'sexp start 1) (signal 'scan-error)))
               (text (buffer-substring start end))
               (dest (lispy--dispatch parent))
               (cursor (+ dest (max 0 (- (point) start)))))
          ;; Reader dispatch goes with the bracket; other quote prefixes stay.
          (lispy--replace dest (lispy--end parent) text cursor)
          (when (> left 1) (loop dest (- left 1) #f))))
       (first? (user-error "No list to raise out of")))))
  #f)

(define lispy--blank-chars '(#\space #\tab #\newline #\return #\x0c))
(define lispy--blanks (list->string lispy--blank-chars))

;; Two adjacent pieces must not become one atom. Escaped whitespace (such as
;; Scheme's #\space spelled with an actual space) is part of the atom.
(define (lispy--glue left end right)
  (if (and left right
           (if (char-whitespace? left)
               (and (memv left lispy--blank-chars)
                    (lispy--escaped? (- end 1)))
               (not (memv left '(#\( #\[ #\{))))
           (not (or (char-whitespace? right) (memv right '(#\) #\] #\})))))
      " " ""))

(define (lispy--repeat-text text count)
  (let loop ((left (lispy--count count)) (piece text) (out ""))
    (if (= left 1) (string-append out piece)
        (loop (quotient left 2) (string-append piece piece)
              (if (odd? left) (string-append out piece) out)))))

(define (lispy--skip-forward p chars limit)
  (save-excursion (goto-char p) (skip-chars-forward chars limit) (point)))

(define (lispy--skip-backward p chars limit)
  (save-excursion (goto-char p) (skip-chars-backward chars limit) (point)))

(define (lispy--escaped? p)
  (lisp-syntax-facts 'escaped-character p))

(define (lispy--trim-before p chars limit)
  (let ((edge (lispy--skip-backward p chars limit)))
    (if (and (< edge p) (lispy--escaped? edge)) (+ edge 1) edge)))

(define (lispy--blank-before? p)
  (and (memv (char-before p) lispy--blank-chars) (not (lispy--escaped? (- p 1)))))

(define (lispy--bracket-list p)
  (or (lisp-syntax-facts 'bracket-list p) (signal 'scan-error)))

(define (lispy--reindent-list open)
  (let ((list (lispy--bracket-list open)))
    (lispy--reindent (lispy--start list) (lispy--end list)))
  open)

;; The side is fixed by the original cursor, even when reindentation moves it away
;; from the bracket. Read fresh syntax after each move; an exhausted count is not an error.
(define (lispy--move-boundary count step empty-message)
  (let* ((cursor (point))
         (bracket (lisp-syntax-facts 'bracket-list cursor))
         (list (or bracket (lisp-syntax-facts 'enclosing-list cursor) (user-error "Not in a list")))
         (front? (and bracket (= cursor (lispy--open list))))
         (count (lispy--count count)))
    (let loop ((list list) (left count))
      (let ((next (step list front? bracket)))
        (cond (next (when (> left 1) (loop (lispy--bracket-list next) (- left 1))))
              ((= left count) (user-error empty-message))))))
  #f)

(define (lispy--slurp-one list front? on-bracket?)
  (let* ((open (lispy--open list))
         (after (+ open 1))
         (start (lispy--start list))
         (end (lispy--end list))
         (close (- end 1))
         (empty? (= after close)))
    (if front?
        (let ((prev (scan-syntax 'sexp start -1)))
          (and prev
               (let* ((stop (if empty? (lispy--trim-before start " \t" prev) start))
                      (gap (if (or empty? (lispy--blank-before? start)) "" " "))
                      (head (buffer-substring start after))
                      (next (+ prev (string-length head) -1)))
                 (replace-region prev after (string-append head (buffer-substring prev stop) gap))
                 (goto-char next)
                 (lispy--reindent-list next))))
        (let ((next (scan-syntax 'sexp end 1)))
          (and next
               (let* ((from (lispy--skip-forward end " \t" next))
                      (gap (if (or empty? (lispy--line-break? (char-after from) from)) "" " "))
                      (body (string-append gap (buffer-substring from next)))
                      (cursor (if on-bracket? (+ close (string-length body)) (point))))
                 (replace-region close next (string-append body (char->string (char-after close))))
                 (goto-char cursor)
                 (lispy--reindent-list open)))))))

(define (lispy--barf-one list front? on-bracket?)
  (let* ((open (lispy--open list))
         (after (+ open 1))
         (start (lispy--start list))
         (end (lispy--end list))
         (close (- end 1)))
    (if front?
        (let ((first-end (scan-syntax 'sexp after 1)))
          (and first-end
               (let* ((stop (lispy--skip-forward first-end lispy--blanks close))
                      (body (string-trim-left (buffer-substring after stop)))
                      (gap (if (lispy--blank-before? stop) "" " "))
                      (head (buffer-substring start after))
                      (next (+ start (string-length body) (string-length gap) (string-length head) -1)))
                 (replace-region start stop (string-append body gap head))
                 (goto-char next)
                 (lispy--reindent-list next))))
        (let ((last (scan-syntax 'sexp close -1)))
          (and last
               (let* ((from (lisp-syntax-facts 'trivia-start last))
                      (gap (if (and (= from after) (not (memv (char-after from) lispy--blank-chars))) " " ""))
                      (shift (string-length gap))
                      (cursor (cond (on-bracket? from) ((>= (point) from) (+ (point) 1 shift)) (else (point)))))
                 (replace-region from end (string-append (char->string (char-after close)) gap (buffer-substring from close)))
                 ;; Include the line after a trailing comment's newline.
                 (goto-char (+ end shift))
                 (let ((reach (min (point-max) (line-end-position))))
                   (goto-char cursor)
                   (lispy--reindent start reach))
                 open))))))

(define-command (lispy-slurp count)
  "Slurp COUNT expressions into a list (>): on its opening bracket, the ones before it, the bracket and the cursor
moving back; on its closing bracket, the ones after it, the bracket and the cursor moving on; inside it, the ones
after it, the cursor staying. Stops early when there is nothing more to take."
  (interactive "<c>")
  (lispy--move-boundary count lispy--slurp-one "Nothing to slurp"))

(define-command (lispy-barf count)
  "Barf COUNT expressions out of a list (<): on its opening bracket, its first ones, the bracket and the cursor
moving on; on its closing bracket, its last ones with the comments before them, the bracket and the cursor moving
back; inside it, its last ones, the cursor staying. Stops early when the list is empty."
  (interactive "<c>")
  (lispy--move-boundary count lispy--barf-one "Nothing to barf"))

(define-command (lispy-raise-sexp count)
  "Put the expression at point in place of the list around it, COUNT times (M-r): the list whose bracket the cursor
is on, the string or atom it is in, or the expression after a blank or a comment."
  (interactive "<c>")
  (lispy--raise (lispy--start (lispy--datum)) count))

(define-command (lispy-raise-list count)
  "Put the list around point in place of the list around that, COUNT times (M-R)."
  (interactive "<c>")
  (let ((list (lisp-syntax-facts 'enclosing-list (point))))
    (unless list (user-error "Not in a list"))
    (lispy--raise (lispy--start list) count)))

(define-command (lispy-splice)
  "Take away the brackets of the list whose bracket the cursor is on, or of the list around point, with its quote
prefixes (M-s)."
  (interactive)
  (let* ((p (point))
         (list (or (lisp-syntax-facts 'bracket-list p)
                   (lisp-syntax-facts 'enclosing-list p)
                   (user-error "Not in a list")))
         (start (lispy--start list))
         (open (lispy--open list))
         (end (lispy--end list))
         (close (- end 1))
         (a (lispy--skip-forward (+ open 1) " \t" close))
         (b (lispy--trim-before close " \t" a))
         (inside? (< a b))
         (left (lispy--glue (char-before start) start (char-after (if inside? a end))))
         (right (if inside? (lispy--glue (char-before b) b (char-after end)) ""))
         (first (+ start (string-length left)))
         (last (+ first (max 0 (- b a 1))))
         (cursor (cond ((= p open) first) ((= p close) last)
                       (else (min last (+ first (max 0 (- p a))))))))
    (lispy--replace start end (string-append left (buffer-substring a b) right) cursor)))

(define-command (lispy-split)
  "Split the list around point in two before the expression at point, the second on the next line; in a string,
split the string (M-S)."
  (interactive)
  (let* ((p (point))
         (str (and (> p (point-min)) (lisp-syntax-facts 'string (- p 1)))))
    (cond
     ((and str (or (< p (lispy--datum-end str)) (not (vector-ref str 2))))
      (let* ((cut (if (lispy--escaped? p) (+ p 1) p))
             (nl (%line-terminator cut)))
        (lispy--replace cut cut (string-append "\"" nl "\"") (+ cut 1 (string-length nl)))))
     ((lisp-syntax-facts 'in-comment p) (user-error "Cannot split a comment"))
     (else
      (let* ((bracket (and (memv (char-after p) '(#\) #\] #\})) (lisp-syntax-facts 'bracket-list p)))
             (datum (and (not bracket) (lisp-syntax-facts 'datum p)))
             (cut (if datum (min p (lispy--start datum)) p))
             (parent (or (lisp-syntax-facts 'enclosing-list cut) (user-error "Not in a list")))
             (start (lispy--start parent))
             (head-end (+ 1 (lispy--open parent)))
             (close (- (lispy--end parent) 1))
             (trimmed (lispy--trim-before cut lispy--blanks head-end))
             ;; Leave the newline after a line comment, so the new closing bracket is code.
             (a (if (and (< trimmed cut) (lisp-syntax-facts 'in-comment trimmed))
                    (save-excursion (goto-char trimmed) (+ 1 (line-end-position)))
                    trimmed))
             (b (lispy--skip-forward cut lispy--blanks close))
             (head (buffer-substring start head-end))
             (nl (%line-terminator a))
             (next (+ a 1 (string-length nl))))
        (replace-region a b (string-append (char->string (char-after close)) nl head))
        (goto-char next)
        (lispy--reindent start (or (scan-syntax 'sexp (+ next (string-length head) -1) 1)
                                   (signal 'scan-error))))))))

(define (lispy--join-strings p str)
  (let* ((start (lispy--start str)) (end (lispy--datum-end str))
         (left (lispy--skip-backward start lispy--blanks (point-min)))
         (prev (and (eqv? (char-before left) #\") (lisp-syntax-facts 'string (- left 1)))))
    (if (and prev (vector-ref prev 2) (= (lispy--datum-end prev) left))
        (begin (replace-region (- left 1) (+ start 1) "")
               (goto-char (if (> p start) (- p (- (+ start 2) left)) (- left 1))))
        (let* ((right (lispy--skip-forward end lispy--blanks (point-max)))
               (next (and (vector-ref str 2) (eqv? (char-after right) #\")
                          (lisp-syntax-facts 'string right))))
          (unless (and next (= (lispy--start next) right) (vector-ref next 2))
            (user-error "Nothing to join here"))
          (replace-region (- end 1) (+ right 1) "")
          (goto-char (min p (- end 1))))))
  #f)

(define (lispy--list-ending-at end)
  (and end (memv (char-before end) '(#\) #\] #\})) (lisp-syntax-facts 'bracket-list (- end 1))))

(define (lispy--join-lists p list)
  (let* ((on-open? (= p (lispy--open list)))
         (prev (and on-open? (scan-syntax 'sexp (lispy--start list) -1)))
         (neighbor (lispy--list-ending-at (if on-open? (and prev (scan-syntax 'sexp prev 1))
                                              (scan-syntax 'sexp (+ p 1) 1)))))
    (unless neighbor (user-error "No list to join with"))
    (let* ((left (if on-open? neighbor list)) (right (if on-open? list neighbor))
           (open (lispy--open left)) (close (- (lispy--end left) 1))
           (r-head (lispy--dispatch right)) (r-after (+ (lispy--open right) 1)))
      (unless (string=? (buffer-substring (lispy--dispatch left) (+ open 1)) (buffer-substring r-head r-after))
        (user-error "The lists are of different kinds"))
      ;; The second list's dispatch prefix goes with its bracket; its quotes stay.
      (let* ((gap (buffer-substring (+ close 1) r-head))
             (empty? (or (= close (+ open 1)) (= r-after (- (lispy--end right) 1))))
             (text (if (string-match-p "^[[:space:]]*$" gap)
                       (cond (empty? "") ((string=? gap "") " ") (else gap))
                       gap)))
        (replace-region close r-after text)
        (let ((end (or (scan-syntax 'sexp open 1) (signal 'scan-error))))
          (goto-char (if on-open? open (- end 1)))
          (lispy--reindent (lispy--start left) end))))))

(define-command (lispy-join)
  "Join the list whose opening bracket the cursor is on with the list before it, or the one whose closing bracket it
is on with the list after it; in a string, the string with the one before it, or else after it (M-J)."
  (interactive)
  (let* ((p (point)) (str (lisp-syntax-facts 'string p)))
    (if str (lispy--join-strings p str)
        (lispy--join-lists p (or (lisp-syntax-facts 'bracket-list p) (user-error "Nothing to join here"))))))

(define-command (lispy-convolute-sexp)
  "Swap the list around point's list and its own context: (A (B S C) D) becomes (B (A S D) C), S being the list
whose opening bracket the cursor is on or the list around point (M-v)."
  (interactive)
  (let* ((p (point))
         (s (or (and (memv (char-after p) '(#\( #\[ #\{)) (lisp-syntax-facts 'bracket-list p))
                (lisp-syntax-facts 'enclosing-list p)))
         (inner (and s (lisp-syntax-facts 'enclosing-list (lispy--start s))))
         (outer (and inner (lisp-syntax-facts 'enclosing-list (lispy--start inner)))))
    (unless outer (user-error "Not enough depth to convolute"))
    (let* ((i (lispy--start inner)) (o (lispy--start outer))
           (ss (lispy--start s)) (se (lispy--end s))
           (ic (- (lispy--end inner) 1)) (oc (- (lispy--end outer) 1))
           (after-o (+ (lispy--open outer) 1))
           (head (string-append (buffer-substring i ss) (buffer-substring o after-o)))
           (text (string-append head (buffer-substring after-o i) (buffer-substring ss se)
                                (buffer-substring (+ ic 1) (+ oc 1)) (buffer-substring se (+ ic 1)))))
      (lispy--replace o (+ oc 1) text (+ o (string-length head) -1)))))

(define-command (lispy-clone count)
  "Put COUNT copies of the expression at point after it, each on a line of its own."
  (interactive "<c>")
  (let* ((cursor (point))
         (span (lispy--datum))
         (start (lispy--start span)) (end (lispy--datum-end span))
         (column-zero? (save-excursion (goto-char start) (= start (line-beginning-position))))
         (nl (%line-terminator end))
         (text (lispy--repeat-text (string-append (if column-zero? (string-append nl nl) nl)
                                                  (buffer-substring start end)) count)))
    (lispy--replace end end text cursor)))

(define-command (lispy-wrap-round)
  "Put the expression at point in a new list and type its head (M-(): point goes after the opening bracket, in
Insert state."
  (interactive)
  (let* ((span (lispy--datum)) (start (lispy--start span)) (end (lispy--datum-end span)))
    (lispy--replace start end (string-append "( " (buffer-substring start end) ")") (+ start 1)))
  (evil-insert-state))

(evil-define-key 'normal 'lispy-mode
  ">" 'lispy-slurp
  "<" 'lispy-barf
  "M-r" 'lispy-raise-sexp
  "M-R" 'lispy-raise-list
  "M-s" 'lispy-splice
  "M-S" 'lispy-split
  "M-J" 'lispy-join
  "M-v" 'lispy-convolute-sexp
  "M-(" 'lispy-wrap-round)
;; Visual state reads the Normal-state maps after its own, so the mode's > and < would slurp and barf there too;
;; with a region they shift lines, as everywhere else.
(evil-define-key 'visual 'lispy-mode ">" 'evil-shift-right "<" 'evil-shift-left)

(provide 'lispy)
