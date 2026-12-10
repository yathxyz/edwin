;;; Window-local cursor placement and match policy.

(define (cursor--edge next? lower upper)
  (let ((all (cursors)) (outward? (if next? > <)))
    (let loop ((edge (caar all)) (rest (cdr all)))
      (if (null? rest) edge
          (let ((p (caar rest)))
            (loop (if (and (<= lower p upper) (outward? p edge)) p edge)
                  (cdr rest)))))))

(define (cursor--add-adjacent-line next?)
  (let* ((lower (point-min)) (upper (point-max))
         (column (current-column))
         (edge (cursor--edge next? lower upper))
         (target
          (save-excursion
            (goto-char edge)
            (let ((boundary (if next? (line-end-position) (line-beginning-position))))
              (and (if next? (< boundary upper) (> boundary lower))
                   (begin
                     (goto-char (+ boundary (if next? 1 -1)))
                     (move-to-column column)
                     (let ((at (point)))
                       (when (and (memq evil-state '(normal motion)) (eolp) (not (bolp)))
                         (set! at (- at 1)))
                       (max lower (min upper at)))))))))
    (and target (add-cursor target))))

(define-command (cursor-add-next-line)
  "Add a cursor on the next line at the same column."
  (cursor--add-adjacent-line #t))

(define-command (cursor-add-previous-line)
  "Add a cursor on the previous line at the same column."
  (cursor--add-adjacent-line #f))

;; Reconciliation can shift or merge cursors after an edit. Remember a cursor
;; identity, not its old coordinate. Unrelated set changes start a new search.
(define cursor--matches (make-key-weak-eqv-hash-table))
(define cursor--word (regexp "^[\\p{L}\\p{N}\\p{M}_]$"))

(define (cursor--word-char? text i size)
  (and (<= 0 i) (< i size)
       (regexp-match-index cursor--word (substring text i (+ i 1)))))

(define (cursor--word-range text at size)
  (let ((lo (let loop ((i at))
              (if (cursor--word-char? text (- i 1) size) (loop (- i 1)) i)))
        (hi (let loop ((i at))
              (if (cursor--word-char? text i size) (loop (+ i 1)) i))))
    (cons lo hi)))

(define (cursor--selection start size visual)
  (vector (+ start size (if visual -1 0)) start #t visual))

(define (cursor--collect-matches text needle base occupied word? direction from visual)
  (let ((len (string-length needle)) (size (string-length text)))
    (let scan ((start 0) (out '()))
      (let ((i (string-search-forward needle text start)))
        (if (not i) out
            (let* ((position (+ base i))
                   (valid (and (not (hash-table-contains? occupied position))
                               (or (not word?)
                                   (not (or (cursor--word-char? text (- i 1) size)
                                            (cursor--word-char? text (+ i len) size)))))))
              (cond ((= direction 0)
                     (scan (+ i len) (if valid (cons (cursor--selection position len visual) out) out)))
                    ((> direction 0)
                     (if (and valid (> position from)) position (scan (+ i len) out)))
                    ((>= position from) out)
                    (else (scan (+ i len) (if valid position out))))))))))

(define (cursor--select-matches direction skip?)
  (let* ((window (selected-window))
         (snapshot (cursor-set))
         (version (vector-ref snapshot 0))
         (rows (vector-ref snapshot 1))
         (primary (vector-ref rows 0))
         (base (point-min)) (limit (point-max))
         (text (buffer-substring base limit))
         (a (max base (min limit (vector-ref primary 5))))
         (z (max base (min limit (vector-ref primary 6))))
         (word? (= a z))
         (span (if word? (cursor--word-range text (- (point) base) (string-length text))
                   (cons (- a base) (- z base))))
         (start (+ base (car span)))
         (needle (substring text (car span) (cdr span)))
         (visual (and (memq evil-state '(normal visual)) 'char))
         (occupied (make-hash-table))
         (session (hash-table-ref/default cursor--matches window #f))
         (continued (and session (= version (vector-ref session 0))
                         (string=? needle (vector-ref session 1))))
         (last-id (and continued (vector-ref session 3)))
         (last #f))
    (when (string-null? needle) (user-error "No word or active selection at point"))
    (when continued (set! word? (vector-ref session 2)))
    (hash-table-set! occupied start #t)
    (do ((i 1 (+ i 1))) ((= i (vector-length rows)))
      (let* ((row (vector-ref rows i)) (pos (vector-ref row 5)))
        (when (<= base pos limit)
          (hash-table-set! occupied pos #t)
          (when (eqv? (vector-ref row 0) last-id) (set! last pos)))))
    (let* ((from (or last start))
           (found (cursor--collect-matches text needle base occupied word? direction from visual))
           (len (string-length needle)))
      (when (and (not (= direction 0)) (null? found))
        (user-error (if (> direction 0) "No next match" "No previous match")))
      (let* ((move-primary? (and skip? (= from start)))
             (adds (cond ((= direction 0) (list->vector (reverse found)))
                         (move-primary? #())
                         (else (vector (cursor--selection found len visual)))))
             (remove (and skip? last (vector last-id)))
             (result (cursor-set 'add adds remove
                                 (cursor--selection (if move-primary? found start) len visual))))
        (hash-table-set! cursor--matches window
                         (vector (vector-ref result 0) needle word?
                                 (or (vector-ref result 1) (and (not skip?) last last-id)))))))
  #f)

(define-command (cursor-add-next-match)
  "Select the next occurrence of the word or active region."
  (cursor--select-matches 1 #f))
(define-command (cursor-add-previous-match)
  "Select the previous occurrence of the word or active region."
  (cursor--select-matches -1 #f))
(define-command (cursor-add-all-matches)
  "Select all occurrences of the word or active region."
  (cursor--select-matches 0 #f))
(define-command (cursor-skip-match)
  "Drop the current occurrence and select the next one instead."
  (cursor--select-matches 1 #t))

(define (cursor--caret point)
  (vector point #f #f #f))

(define-command (cursor-add-region-lines)
  "Add one cursor per line of the active region."
  (let* ((lo (point-min)) (hi (point-max))
         (primary (vector-ref (vector-ref (cursor-set) 1) 0))
         (beg (max lo (min hi (vector-ref primary 5))))
         (end (max lo (min hi (vector-ref primary 6))))
         (column (current-column)))
    (when (= beg end) (user-error "No active region"))
    (let* ((first (save-excursion (goto-char beg) (max lo (line-beginning-position))))
           (last (save-excursion (goto-char (- end 1)) (max lo (line-beginning-position))))
           (main (min last (max first (line-beginning-position))))
           (at #f)
           (adds
            (save-excursion
              (let loop ((line first) (out '()))
                (goto-char line)
                (let ((next (+ (line-end-position) 1)))
                  (move-to-column column)
                  (let* ((row (cursor--caret (max lo (min hi (point)))))
                         (rows (if (= line main) (begin (set! at row) out) (cons row out))))
                    (if (> next last) rows (loop next rows))))))))
      (cursor-set 'add (list->vector (reverse adds)) #f at)))
  #f)

(provide 'cursor-commands)
