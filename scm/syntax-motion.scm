;;; syntax-motion.scm --- motions and edits over Lisp syntax

(define (syntax--count n)
  (if (or (not n) (null? n)) 1 (truncate n)))

(define (syntax--move kind n failure)
  (let ((direction (if (negative? n) -1 1)))
    (let loop ((left (abs n)))
      (when (> left 0)
        (let ((next (scan-syntax kind (point) direction)))
          (unless next (signal 'scan-error failure))
          (goto-char next)
          (loop (- left 1))))))
  #f)

(define syntax--unbalanced "Containing expression ends prematurely")

(define-command (forward-sexp #!optional n)
  "Move forward over N balanced expressions."
  (interactive "^p")
  (syntax--move 'sexp (syntax--count n) syntax--unbalanced))

(define-command (backward-sexp #!optional n)
  "Move backward over N balanced expressions."
  (interactive "^p")
  (syntax--move 'sexp (- (syntax--count n)) syntax--unbalanced))

(define-command (backward-up-list #!optional n)
  "Move backward out of N levels of parentheses."
  (interactive "^p")
  (syntax--move 'enclosing-list (- (max 0 (syntax--count n))) "Unbalanced parentheses"))

(define-command (up-list #!optional n)
  "Move forward out of N levels of brackets; a negative N moves backward out."
  (interactive "^p")
  (syntax--move 'enclosing-list (syntax--count n) syntax--unbalanced))

(define-command (down-list #!optional n)
  "Move forward down into N levels of brackets (C-M-d); a negative N moves backward down."
  (interactive "^p")
  (syntax--move 'list-entry (syntax--count n) syntax--unbalanced))

(define-command (forward-list #!optional n)
  "Move forward over N lists, past the atoms between (C-M-n)."
  (interactive "^p")
  (syntax--move 'list (syntax--count n) syntax--unbalanced))

(define-command (backward-list #!optional n)
  "Move backward over N lists, past the atoms between (C-M-p)."
  (interactive "^p")
  (syntax--move 'list (- (syntax--count n)) syntax--unbalanced))

(define (syntax--form-end start)
  (let ((end (and start (scan-syntax 'sexp start 1))))
    (and end (cond ((eqv? (char-after end) #\newline) (+ end 1))
                   ((and (eqv? (char-after end) #\return) (eqv? (char-after (+ end 1)) #\newline)) (+ end 2))
                   (else end)))))

(define (syntax--previous-start p)
  (and (> p (point-min)) (scan-syntax 'defun-start (- p 1) -1)))

(define (syntax--previous-end p)
  (let loop ((start (scan-syntax 'defun-start p -1)))
    (and start (let ((end (syntax--form-end start)))
                 (if (and end (< end p)) end (loop (syntax--previous-start start)))))))

(define (syntax--next-end p)
  (let ((end (syntax--form-end (scan-syntax 'defun-start p -1))))
    (if (and end (> end p)) end (syntax--form-end (scan-syntax 'defun-start p 1)))))

;; Language definitions may nest and need not be sexps. Use their actual ends:
;; leaving a method can leave point inside its enclosing class.
(define (syntax--definition-edge ranges p end? backward?)
  (let loop ((i 0) (best #f))
    (if (= i (vector-length ranges)) best
        (let* ((span (vector-ref ranges i)) (s (vector-ref span 0)) (e (vector-ref span 1)))
          (cond ((not end?)
                 (if backward?
                     (if (< s p) (loop (+ i 1) s) best)
                     (if (> s p) s (loop (+ i 1) best))))
                (backward? (loop (+ i 1) (if (and (< e p) (or (not best) (> e best))) e best)))
                ((> s p) (or best e))
                (else (loop (+ i 1) (if (> e p) e best))))))))

(define-command (beginning-of-defun #!optional n)
  "Move back to the start of the top-level form around point, N times (C-M-a). A negative N goes to the next start."
  (interactive "^p")
  (let* ((n (syntax--count n)) (forward? (< n 0)) (ranges (syntax-definition-ranges)))
    (let loop ((left (abs n)))
      (when (> left 0)
        (let ((next (cond (ranges (syntax--definition-edge ranges (point) #f (not forward?)))
                          (forward? (scan-syntax 'defun-start (point) 1))
                          (else (syntax--previous-start (point))))))
          (goto-char (or next (if forward? (point-max) (point-min))))
          (when next (loop (- left 1)))))))
  #f)

(define-command (end-of-defun #!optional n)
  "Move to the line after the top-level form around or after point, N times (C-M-e). A negative N goes to previous ends."
  (interactive "^p")
  (let* ((n (syntax--count n)) (backward? (< n 0))
         (scan (if backward? syntax--previous-end syntax--next-end)) (ranges (syntax-definition-ranges)))
    (let loop ((left (abs n)))
      (when (> left 0)
        (let ((next (if ranges (syntax--definition-edge ranges (point) #t backward?) (scan (point)))))
          (goto-char (or next (if backward? (point-min) (point-max))))
          (when next (loop (- left 1)))))))
  #f)

(define-command (transpose-sexps #!optional n)
  "Swap the expressions before and after point, and leave point after both (C-M-t)."
  (interactive "*p")
  (let loop ((left (syntax--count n)))
    (when (> left 0)
      (let* ((a (scan-syntax 'sexp (point) -1)) (z (scan-syntax 'sexp (point) 1))
             (a-end (and a (scan-syntax 'sexp a 1)))
             (z-start (and z (scan-syntax 'sexp z -1))))
        (unless (and a-end z-start (< a a-end) (<= a-end z-start) (< z-start z))
          (signal 'scan-error "Don't have two things to transpose"))
        (replace-region a z (string-append (buffer-substring z-start z)
                                           (buffer-substring a-end z-start)
                                           (buffer-substring a a-end)))
        (goto-char z)
        (loop (- left 1)))))
  #f)

(provide 'syntax-motion)
