;;; Evil selection and editing policy over bounded scans.

;; An empty line is a word: iw is the nothing on it; aw and each further word go on past its line break.
(define (evil--word-object-from-empty-line p count big)
  (let loop ((left count) (stop p))
    (if (<= left 0)
        (list p stop 'exclusive)
        (let* ((run (lambda (p) (evil--class-run-boundary p (point-max) big)))
               (break (if (eqv? (char-after stop) #\return) (+ stop 1) stop))
               (start (if (eqv? (char-after break) #\newline) (+ break 1) stop))
               (word (if (= (evil--cls start big) 0) (run start) start)))
          (and (< start (point-max))
               (loop (- left 1) (if (memv (evil--cls word big) '(1 2)) (run word) word)))))))

(define (evil--word-object count big outer)
  (let ((p (point)) (lo (max (point-min) (line-beginning-position)))
        (hi (min (point-max) (text--content-end (line-end-position)))) (count (or count 1)))
    (if (= p lo hi)
        (evil--word-object-from-empty-line p (if outer count (- count 1)) big)
        (letrec ((end-of-run (lambda (p) (evil--class-run-boundary p hi big)))
                 (start-of-run (lambda (p) (evil--class-run-boundary p lo big)))
                 (blank? (lambda (p) (and (< p hi) (= (evil--cls p big) 0))))
                 (skip-blank (lambda (p) (if (blank? p) (end-of-run p) p))))
          (let* ((beg (start-of-run (+ p 1))) (end (end-of-run p)))
            (cond
             ((not outer)
              (let loop ((left (- count 1)) (stop end))
                (if (and (> left 0) (< stop hi)) (loop (- left 1) (end-of-run stop))
                    (list beg stop 'exclusive))))
             ((blank? p)
              (let loop ((left count) (stop end))
                (if (and (> left 0) (< stop hi))
                    (let ((next (end-of-run stop))) (loop (- left 1) (if (> left 1) (skip-blank next) next)))
                    (list beg stop 'exclusive))))
             (else
              (let loop ((left (- count 1)) (stop end))
                (cond ((and (> left 0) (< stop hi)) (loop (- left 1) (end-of-run (skip-blank stop))))
                      ((blank? stop) (list beg (end-of-run stop) 'exclusive))
                      (else (let ((before (and (> beg lo) (blank? (- beg 1)) (start-of-run beg))))
                              (list (if (and before (> before lo)) before beg) stop 'exclusive))))))))))))

;; In Visual state an object that is selected already is followed by the next one, on the side of point.
(define (evil--more-words count big outer)
  "The characters selected and COUNT more words, or #f if the word at point is not selected as a whole."
  (and (memq (evil-visual-kind) '(char block)) (not (= (mark) (point)))
       (let* ((p (point)) (beg (min (mark) p))
              (end (grapheme-offset-position (max (mark) p) 1 (point-max)))
              (back? (< p (mark)))
              (lo (max (point-min) (line-beginning-position)))
              (hi (min (point-max) (text--content-end (line-end-position))))
              (left (evil--class-run-boundary (+ p 1) lo big)) (right (evil--class-run-boundary p hi big))
              (edge? (lambda (p) (if back? (<= p lo) (>= p hi))))
              (blank? (lambda (p) (= (evil--cls (if back? (- p 1) p) big) 0)))
              (run (lambda (p) (evil--class-run-boundary p (if back? lo hi) big))))
         (and (<= beg left) (>= end right)
              (not (and outer (= beg left) (= end right))) ; aw first takes the blanks beside the word
              (let loop ((n count) (stop (if back? beg end)))
                (if (or (= n 0) (edge? stop))
                    (if back? (list stop end 'exclusive) (list beg stop 'exclusive))
                    (let ((next (run stop)))
                      (loop (- n 1)
                            (if (and outer (not (edge? next)) (or (blank? stop) (blank? next)))
                                (run next)
                                next)))))))))

(define (evil--word-text-object count big outer)
  (or (evil--more-words (or count 1) big outer) (evil--word-object count big outer)))

(define (evil--more-paragraphs count outer)
  "The lines selected and COUNT more paragraphs, or #f if the one at point is not selected as a whole."
  (and (eq? (evil-visual-kind) 'line)
       (let* ((range (evil-visual-range #t)) (beg (car range)) (end (cadr range))
              (back? (< (point) (mark))) (here (evil--paragraph 1 #f)))
         (and (<= beg (car here)) (>= end (cadr here))
              (not (and outer (= beg (car here)) (= end (cadr here))))
              (save-excursion
                (goto-char (if back? beg end))
                (dotimes (_ (if outer (* 2 count) count))
                  (let* ((edge? (if back? bobp eobp))
                         (blank? (lambda () (save-excursion (when back? (forward-line -1)) (evil--blank-line?))))
                         (kind (blank?)))
                    (while (and (not (edge?)) (eq? (blank?) kind)) (forward-line (if back? -1 1)))))
                (if back? (list (point) end 'line) (list beg (point) 'line)))))))

(define (evil--paragraph-text-object count outer)
  (or (evil--more-paragraphs (or count 1) outer) (evil--paragraph count outer)))

(define (evil--block-text rows)
  (string-join (map (lambda (r) (buffer-substring (car r) (cdr r))) rows) "\n"))

;; The first row is edited with the usual Insert keys. On exit, only its
;; surviving, single-line insertion is replayed, at markers that followed it.
;; It ends at LAST, which moves with the text: electric-pair-mode puts some after point.
(define (evil--start-block-insert start rows)
  (let* ((first (copy-marker start)) (last (copy-marker start #t))
         (others (map (lambda (r) (cons (copy-marker (vector-ref r 0)) (vector-ref r 1))) rows))
         (markers (cons* first last (map car others))))
    (when (evil-visual-state?) (evil-exit-visual-state))
    (goto-char start)
    (evil-insert-state
     1 #f
     (lambda (finish?)
       (dynamic-wind
           (lambda () #f)
           (lambda ()
             (when finish?
               (let* ((start (marker-position first))
                      (text (and (not (marker-deleted? first)) (< start (point))
                                 (buffer-substring start (max (point) (marker-position last))))))
                 (when (and text (not (string-contains text "\n")) (pair? others))
                   (let ((target (capture-buffer-edit-target)))
                     (let loop ((rows others) (previous start) (plan '()))
                       (if (null? rows)
                           (apply-buffer-edits! (list->vector (reverse plan)) target)
                           (let* ((row (car rows)) (marker (car row)) (p (marker-position marker)))
                             (if (or (marker-deleted? marker) (<= p previous))
                                 (loop (cdr rows) previous plan)
                                 (loop (cdr rows) p
                                       (cons (vector p p (string-append (make-string (cdr row) #\space) text))
                                             plan))))))))))
             #f) ; the cursor stays after the typed text and goes back one, as at every end of Insert state
           (lambda () (for-each (lambda (m) (set-marker m #f)) markers))))
     (list->vector markers))))

(define (evil--check-block-insert!)
  (when (excerpt-list-buffer?)
    (call-with-checked-text-write
     (lambda () (user-error "Visit the source to insert or change a visual block")))))

(define (evil--block-rows beg end to-eol?)
  "The pieces of the block from BEG to END; with TO-EOL?, each goes on to the end of its line."
  (let ((rows (evil--block-ranges beg end)))
    (if to-eol?
        (map (lambda (r)
               (cons (car r)
                     (save-excursion
                       (goto-char (car r))
                       (max (cdr r) (min (point-max) (text--content-end (line-end-position)))))))
             rows)
        rows)))

(define (evil--block-delete-or-change beg end register change? #!optional to-eol?)
  (when change? (evil--check-block-insert!))
  (let* ((target (capture-buffer-edit-target))
         (rows (evil--block-rows beg end to-eol?))
         (text (evil--block-text rows))
         (column (and change? (evil--block-left-column beg end)))
         (mark-end (max beg (- end 1))))
    (let loop ((rest rows) (plan '()) (sites '()) (deleted 0) (end-mark mark-end))
      (if (null? rest)
          (let ((publish (evil--prepare-delete-yank text 'block register)))
            (apply-buffer-edits! (list->vector (reverse plan)) target)
            (publish)
            (evil--finish-yank text (caar rows) (+ end-mark 1) 'block #t)
            (if change?
                (evil--start-block-insert (caar rows) (reverse sites))
                (goto-char (caar rows))))
          (let* ((a (caar rest)) (z (cdar rest)) (len (- z a))
                 (insert? (and change? (or (eq? rows rest) (< a z) (>= (displayed-column-at a) column)))))
            (loop (cdr rest)
                  (if (or (< a z) insert?) (cons (vector a z "") plan) plan)
                  (if (and insert? (not (eq? rows rest))) (cons (vector (- a deleted) 0) sites) sites)
                  (+ deleted len)
                  (- end-mark (max 0 (- (min mark-end z) a))))))))
  #f)

(define (evil--transform-block beg end f)
  (let ((target (capture-buffer-edit-target))
        (rows (evil--block-ranges beg end)))
    (apply-buffer-edits!
     (list->vector
      (append-map (lambda (r) (text--replacement-edits (car r) (cdr r) (f (buffer-substring (car r) (cdr r))))) rows))
     target)
    (goto-char (caar rows))))

(define (evil--visual-insert-at-edge append?)
  (let ((range (evil-visual-range #t)))
    (if (eq? (caddr range) 'block)
        (let* ((target (capture-buffer-edit-target))
               (rows (evil--block-edge append?))
               (first (vector-ref (car rows) 0))
               (pad (if append? (vector-ref (car rows) 1) 0))
               (others (if append? (cdr rows)
                           (filter (lambda (row) (= (vector-ref row 1) 0)) (cdr rows))))
               (plan (cons (vector first first (make-string pad #\space))
                           (map (lambda (r) (let ((p (vector-ref r 0))) (vector p p ""))) others))))
          (evil--check-block-insert!)
          (apply-buffer-edits! (list->vector plan) target)
          (evil--start-block-insert (+ first pad)
                                    (if (zero? pad) others
                                        (map (lambda (r) (vector (+ (vector-ref r 0) pad) (vector-ref r 1)))
                                             others))))
        (let ((p (if append? (cadr range) (car range))))
          (evil-exit-visual-state)
          (goto-char (if (and append? (> p (car range)) (eqv? (char-before p) #\newline)) (- p 1) p))
          (evil-insert-state))))
  #f)

(define-command (evil-visual-insert)
  "Insert at the left edge of the selection (on every line of a block)."
  (interactive "")
  (evil--visual-insert-at-edge #f))

(define-command (evil-visual-append)
  "Append at the right edge of the selection (on every line of a block)."
  (interactive "")
  (evil--visual-insert-at-edge #t))

(for-each (lambda (command) (put command 'evil-keep-visual-on-error #t))
          '(evil-visual-insert evil-visual-append))

(define (evil--pair-object open close count outer)
  (let ((pair (delimiter-pair-at open close (point) (or count 1))))
    (and pair
         (let ((a (car pair)) (z (cdr pair)))
           (if outer (list a (+ z 1) 'exclusive)
               ;; A line break right after OPEN is not inside, nor is one before CLOSE alone on its line.
               (let* ((line (save-excursion (goto-char z) (line-beginning-position)))
                      (after (save-excursion (goto-char (+ a 1)) (line-end-position)))
                      (open-ends? (and (< after z) (= (text--content-end after) (+ a 1))))
                      (beg (if open-ends? (+ after 1) (+ a 1)))
                      (alone? (and (> line a)
                                   (save-excursion (goto-char line) (skip-chars-forward " \t" z) (= (point) z)))))
                 (cond ((not alone?) (list beg z 'exclusive))
                       ((not open-ends?) (list beg (text--content-end (- line 1)) 'exclusive))
                       ((= beg line) (list beg beg 'exclusive))
                       ;; Visual state selects the characters of whole lines.
                       (else (list beg line (if (evil-visual-state?) 'exclusive 'line))))))))))

(define (evil--next-pair-object open close count outer)
  "Outside a pair: the pair that the COUNTth OPEN after point begins, or #f, also where point is on an OPEN that is never closed."
  (let ((at (and (< (point) (point-max)) (not (eqv? (char-after (point)) open))
                 (buffer-find-string (string open) (+ (point) 1) (point-max) count))))
    (and at (save-excursion
              (goto-char at)
              (let ((r (evil--pair-object open close 1 outer)))
                (and r (>= (car r) at) r))))))

(define (evil--alone range kind)
  "RANGE as an object that takes the place of the selection in Visual state: a pair or a string."
  (and range (append range (list kind))))

(define (evil--object-selection #!optional single?)
  "The selection an object grows from in Visual state, as (BEG END), or #f while it is one character unless SINGLE?."
  (let ((mark (mark)))
    (and mark (evil-visual-state?) (or single? (not (= mark (point))))
         (let ((range (evil-visual-range #t)))
           (if (eq? (caddr range) 'line) range
               (list (min mark (point)) (grapheme-offset-position (max mark (point)) 1 (point-max))))))))

(define (evil--pair-text-object open close count outer)
  (let* ((count (or count 1)) (selection (evil--object-selection))
         (r (or (evil--pair-object open close count outer)
                (evil--next-pair-object open close count outer))))
    (evil--alone
     (if (and r selection)
         (let ((beg (car selection)) (end (cadr selection)))
           (let scan ((n 1))
             (let ((q (evil--pair-object open close n outer)))
               (cond ((not q) r) ; no pair around the selection: the one at point, or after it
                     ((and (<= (car q) beg) (>= (cadr q) end)
                           (or (< (car q) beg) (> (cadr q) end)))
                      (if (= count 1) q (evil--pair-object open close (+ n count -1) outer)))
                     (else (scan (+ n 1)))))))
         r)
     'pair)))

(define (evil--tag-text-object count outer)
  "The text of the COUNTth element around point, with its tags if OUTER. A selection grows to the element around it,
and from the whole text of an element to its tags."
  (let ((count (or count 1)) (selection (evil--object-selection)) (chosen (evil--object-selection #t)))
    (define (around? tag) ; as in Vim, with the < of the closing tag
      (and (< (vector-ref tag 0) (car selection)) (<= (- (cadr selection) 1) (vector-ref tag 2))))
    (define (text? tag)
      (and chosen (= (vector-ref tag 1) (car chosen)) (= (vector-ref tag 2) (cadr chosen))))
    (let find ((tags (let ((all (evil--tags-around (point)))) (if selection (filter around? all) all))) (n count))
      (cond ((null? tags) #f)
            ((> n 1) (find (cdr tags) (- n 1)))
            ((or outer (and (= count 1) (text? (car tags))))
             (evil--alone (list (vector-ref (car tags) 0) (vector-ref (car tags) 3) 'exclusive) 'pair))
            (else (evil--alone (list (vector-ref (car tags) 1) (vector-ref (car tags) 2) 'exclusive) 'pair))))))

(define (evil--quote-object quote-char outer)
  (let ((pair (quote-pair-at quote-char (point))))
    (and pair
         (let ((a (car pair)) (z (cdr pair)))
           (if (not outer) (list (+ a 1) z 'exclusive)
               (save-excursion
                 (goto-char (+ z 1))
                 (skip-chars-forward " \t" (min (point-max) (line-end-position)))
                 (if (> (point) (+ z 1)) (list a (point) 'exclusive)
                     (begin
                       (goto-char a)
                       (skip-chars-backward " \t" (max (point-min) (line-beginning-position)))
                       (list (point) (+ z 1) 'exclusive)))))))))

(define (evil--quote-text-object quote-char outer)
  (let ((r (evil--quote-object quote-char outer)) (mark (mark)))
    ;; A selection with the whole string in it stays as it is.
    (if (and r mark (evil-visual-state?) (<= (min mark (point)) (car r)) (>= (+ (max mark (point)) 1) (cadr r)))
        r
        (evil--alone r 'string))))

;;;; Operators

(define (evil--delete-lines beg end)
  (let ((beg (or (evil--list-line-delete-start beg end)
                 (if (and (= end (point-max)) (> beg (point-min)) (not (eqv? (char-before end) #\newline)))
                     (- beg (if (and (> (- beg 1) (point-min)) (eqv? (char-before (- beg 1)) #\return)) 2 1))
                     beg))))
    (delete-region beg end)
    (goto-char (min beg (point-max)))
    (when (and (eobp) (bolp) (not (bobp))) (forward-line -1))
    (evil--first-non-blank)))

(evil-define-operator (evil-yank beg end type register)
  "Save the text from BEG to END in REGISTER (y)."
  #:no-repeat
  (interactive "<R><x>")
  (evil--yank beg end type register)
  (cond ((not (eq? type 'line)) (goto-char beg))
        ((evil--left-selection-start) => goto-char)))

(evil-define-operator (evil-delete beg end type register)
  "Delete the text from BEG to END, saving it in REGISTER (d)."
  (interactive "<R><x>")
  (if (eq? type 'block)
      (evil--block-delete-or-change beg end register #f)
      (evil--yank beg end type register
                  (lambda ()
                    (if (eq? type 'line)
                        (evil--delete-lines beg end)
                        (begin (delete-region beg end) (goto-char beg)))))))

(evil-define-operator (evil-change beg end type register)
  "Delete the text from BEG to END into REGISTER, then enter Insert state (c).
On whole lines the first line and its indentation stay."
  (interactive "<R><x>")
  (case type
    ((line)
     (evil--yank beg end type register
                 (lambda ()
                   (let ((stop (if (and (> end beg) (eqv? (char-before end) #\newline)) (text--content-end (- end 1)) end)))
                     (goto-char beg)
                     (skip-chars-forward " \t")
                     (delete-region (point) (max (point) stop)))
                   (when (and (lisp-buffer?) (bolp)) (lisp-indent-line))))
     (evil-insert-state)
     (evil--line-opened))
    ((block) (evil--block-delete-or-change beg end register #t))
    (else (evil-delete beg end type register)
          (evil-insert-state))))

(define (evil--shift-block beg end columns)
  (call-with-checked-text-write
   (lambda ()
     (let* ((target (capture-buffer-edit-target))
            (rows (evil--block-ranges beg end)) (edge (evil--block-left-column beg end))
            (edits (save-excursion
                     (filter-map (lambda (r)
                                   (let ((p (car r)))
                                     (goto-char p)
                                     (indent--margin p (vector-ref (display-row-at p) 0) columns #f edge)))
                                 rows))))
       (apply-buffer-edits! (list->vector edits) target)
       (goto-char (caar rows))))))

(define (evil--mark-change beg end change)
  "Run CHANGE on the text from BEG to END, and set the marks [ and ] to its first and last character."
  (let ((stop (copy-marker end)))
    (dynamic-wind
        (lambda () #f)
        (lambda ()
          (change)
          (evil--publish-range-markers! beg (max beg (- (marker-position stop) 1))))
        (lambda () (set-marker stop #f)))))

(define (evil--shift beg end count right #!optional type)
  "Shift the lines or block from BEG to END by COUNT steps of evil-shift-width."
  (let ((columns (* (or count 1) evil-shift-width (if right 1 -1))))
    (if (eq? type 'block) (evil--shift-block beg end columns)
        (begin (indent--shift beg end columns #f)
               (goto-char beg)
               (evil--first-non-blank)))))

(evil-define-operator (evil-shift-right beg end type count)
  "Indent the lines from BEG to END by evil-shift-width columns (>)."
  (interactive "<R><c>")
  (evil--mark-change beg end (lambda () (evil--shift beg end count #t type))))

(evil-define-operator (evil-shift-left beg end type count)
  "Remove evil-shift-width columns of indentation from the lines (<)."
  (interactive "<R><c>")
  (evil--mark-change beg end (lambda () (evil--shift beg end count #f type))))

(evil-define-operator (evil-indent beg end type)
  "Reindent the lines from BEG to END (=): as Lisp in Scheme buffers, else by the buffer's tree."
  (indent--by-mode beg end)
  (when (lisp-buffer?) (deactivate-mark!))
  (goto-char beg)
  (evil--first-non-blank))

(for-each (lambda (command) (put command 'input-at-origin #t))
          '(evil-shift-right evil-shift-left evil-indent))

(for-each (lambda (command) (put command 'evil-ex-count #t))
          '(evil-delete evil-yank evil-shift-right evil-shift-left))

(define (evil--fill beg end save-place?)
  (call-with-checked-text-write
   (lambda ()
     (let* ((target (capture-buffer-edit-target))
            (p (point))
            (a (max (point-min) (%absolute-line-position (line-number-at-pos beg))))
            (z (save-excursion
                 (goto-char (max beg (- end 1)))
                 (min (point-max) (+ 1 (line-end-position)))))
            (groups (fill--region-groups a z)))
       (fill--apply groups target (if save-place? p z))
       (unless save-place?
         (when (and (> (point) a) (bolp)) (backward-char 1))
         (back-to-indentation))))))

(evil-define-operator (evil-fill beg end type)
  "Fill the lines selected by the motion or selection (gq)."
  (evil--fill beg end #f))

(evil-define-operator (evil-fill-and-keep-point beg end type)
  "Fill the selected lines, keeping the cursor on its original text (gw)."
  (evil--fill beg end #t))

(for-each (lambda (command) (put command 'input-at-origin #t))
          '(evil-fill evil-fill-and-keep-point))

(define (evil--case beg end type convert)
  (evil--mark-change beg end
                     (lambda ()
                       (if (eq? type 'block) (evil--transform-block beg end convert)
                           (case--region beg end convert beg)))))

(evil-define-operator (evil-upcase beg end type)
  "Make the text from BEG to END upper case (gU)."
  (evil--case beg end type string-upcase))

(evil-define-operator (evil-downcase beg end type)
  "Make the text from BEG to END lower case (gu)."
  (evil--case beg end type string-downcase))

(evil-define-operator (evil-invert-case beg end type)
  "Toggle the case of the text from BEG to END (g~)."
  (evil--case beg end type (lambda (s) (string-map evil--invert-char-case s))))

(evil-define-operator (evil-rot13 beg end type)
  "Rotate the letters from BEG to END by 13 places (g?)."
  (evil--case beg end type (lambda (s) (string-map evil--rot13-char s))))

(for-each (lambda (command) (put command 'input-at-origin #t))
          '(evil-upcase evil-downcase evil-invert-case evil-rot13))

(evil-define-operator (evil-replace-region beg end type char #!optional target)
  "Replace every character from BEG to END with CHAR (r in Visual state)."
  (interactive "<R><edit-char>")
  (let* ((filled (if (eq? type 'block) (evil--block-overwrite beg end char)
                     (list 0 (vector beg end (evil--overwrite-characters (buffer-substring beg end) char)))))
         (rows (cdr filled)))
    (apply-buffer-edits! (list->vector (append-map (lambda (row) (apply text--replacement-edits (vector->list row))) rows))
                         (or target (capture-buffer-edit-target)))
    (goto-char (+ (vector-ref (car rows) 0) (car filled)))))

(put 'evil-replace-region 'input-at-origin #t)

(define (evil--joined-lines beg end type)
  "How many lines J takes from BEG to END: a block may end on an empty line, which counts too."
  (max 2 (+ (count-lines beg end)
            (if (and (eq? type 'block) (> end beg)
                     (= end (save-excursion (goto-char end) (line-beginning-position))))
                1 0))))

(evil-define-operator (evil-join-lines beg end type)
  "Join the lines from BEG to END with single spaces (J in Visual state)."
  (evil--join beg (evil--joined-lines beg end type) #f))

(evil-define-operator (evil-join-lines-whitespace beg end type)
  "Join the lines from BEG to END, keeping their blanks (gJ in Visual state)."
  (evil--join beg (evil--joined-lines beg end type) #t))

(evil-define-operator (evil-delete-whole-lines beg end type register)
  "Delete the whole lines of the range, or a block to the ends of its lines (D and X in Visual state)."
  (interactive "<R><x>")
  (if (eq? type 'block)
      (evil--block-delete-or-change beg end register #f #t)
      (apply (lambda (b e) (evil-delete b e 'line register)) (evil--whole-lines beg end #t))))

(evil-define-operator (evil-yank-whole-lines beg end type register)
  "Yank the whole lines of the range, or a block as it is (Y in Visual state)."
  #:no-repeat
  (interactive "<R><x>")
  (if (eq? type 'block)
      (evil-yank beg end type register)
      (apply (lambda (b e) (evil-yank b e 'line register)) (evil--whole-lines beg end))))

(evil-define-operator (evil-change-whole-lines beg end type register)
  "Change the whole lines of the range (S and R in Visual state)."
  (interactive "<R><x>")
  (apply (lambda (b e) (evil-change b e 'line register)) (evil--whole-lines beg end #t)))

(evil-define-operator (evil-visual-change-line beg end type register)
  "Change the whole lines of the range, or a block to the ends of its lines (C in Visual state)."
  (interactive "<R><x>")
  (if (eq? type 'block)
      (evil--block-delete-or-change beg end register #t #t)
      (evil-change-whole-lines beg end type register)))

;;;; Commands that act on a fixed range

(define (evil--characters-end count #!optional exact?)
  "The position COUNT characters after point on this line, or its end; with EXACT?, #f when they run out."
  (grapheme-offset-position (point) (or count 1) (min (point-max) (text--content-end (line-end-position))) exact?))

(evil-define-command (evil-delete-char count register)
  "Delete COUNT characters under and after point (x)."
  (interactive "<c><x>")
  (let ((end (evil--characters-end count)))
    (if (= end (point)) (ding) (evil-delete (point) end 'exclusive register))))

(evil-define-command (evil-delete-backward-char count register)
  "Delete COUNT characters before point (X)."
  (interactive "<c><x>")
  (let ((beg (grapheme-offset-position (point) (- (or count 1)) (max (point-min) (line-beginning-position)))))
    (if (= beg (point)) (ding) (evil-delete beg (point) 'exclusive register))))

(evil-define-command (evil-substitute count register)
  "Delete COUNT characters and enter Insert state (s)."
  (interactive "<c><x>")
  (evil-change (point) (evil--characters-end count) 'exclusive register))

(evil-define-command (evil-change-whole-line count register)
  "Change COUNT whole lines, keeping the indentation (S and cc)."
  (interactive "<c><x>")
  (apply (lambda (b e) (evil-change b e 'line register)) (evil--lines count #t)))

(define (evil--end-of-lines count)
  "The end of the line COUNT - 1 lines down, or of the last line: the break after that one is no line."
  (or (evil--list-line-end count)
      (let ((end (line-end-position count)))
        (text--content-end (if (and (= end (point-max)) (> end (line-end-position)) (eqv? (char-before end) #\newline))
                               (- end 1)
                               end)))))

(evil-define-command (evil-change-line count register)
  "Change to the end of the line, COUNT - 1 lines down (C)."
  (interactive "<c><x>")
  (evil-change (point) (evil--end-of-lines (or count 1)) 'exclusive register))

(evil-define-command (evil-delete-line count register)
  "Delete to the end of the line, COUNT - 1 lines down (D)."
  (interactive "<c><x>")
  (evil-delete (point) (evil--end-of-lines (or count 1)) 'exclusive register))

(evil-define-command (evil-yank-line count register)
  "Yank COUNT whole lines (Y)."
  #:no-repeat
  (interactive "<c><x>")
  (apply (lambda (b e) (evil-yank b e 'line register)) (evil--lines count)))

(evil-define-command (evil-replace-char count char)
  "Replace COUNT characters with CHAR (r).  r RET splits the line."
  (interactive "<c><C>")
  (let ((n (or count 1)))
    (delete-region (point) (or (evil--characters-end n #t) (user-error "Not enough characters to replace")))
    (if (eqv? char #\newline)
        (begin
          (delete-region (point) (save-excursion (skip-chars-forward " \t") (point)))
          (evil-newline-and-indent)
          (when (evil--blank-line?) (delete-region (line-beginning-position) (point))))
        (let ((beg (point)))
          (insert (make-string n char))
          (evil--publish-range-markers! beg (- (point) 1))
          (backward-char 1)))))

(evil-define-command (evil-invert-char count)
  "Toggle the case of COUNT characters and move past them (~)."
  (interactive "<c>")
  (let ((beg (point)) (end (evil--characters-end count)))
    (evil--mark-change beg end
                       (lambda () (case--region beg end (lambda (s) (string-map evil--invert-char-case s)) end)))))
(put 'evil-invert-char 'evil-operator #t)

(provide 'evil-edit)
