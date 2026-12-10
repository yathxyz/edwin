;;; cursor-commands.scm --- adjacent-line cursor placement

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

(provide 'cursor-commands)
