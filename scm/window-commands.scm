;;; Window and tab navigation policy.

(define (windmove--eligible? direction here there)
  (let ((l (vector-ref here 1)) (t0 (vector-ref here 2)) (r (vector-ref here 3)) (b (vector-ref here 4))
        (nl (vector-ref there 1)) (nt (vector-ref there 2)) (nr (vector-ref there 3)) (nb (vector-ref there 4)))
    (case direction
      ((left) (and (<= nr (+ l 1)) (> nb t0) (< nt b)))
      ((right) (and (>= nl (- r 1)) (> nb t0) (< nt b)))
      ((up) (and (<= nb (+ t0 1)) (> nr l) (< nl r)))
      ((down) (and (>= nt (- b 1)) (> nr l) (< nl r))))))

(define (windmove--center-distance a b)
  ;; Use twice the difference in centers; the factor of four cancels when comparing squares.
  (let ((dx (- (+ (vector-ref a 1) (vector-ref a 3)) (+ (vector-ref b 1) (vector-ref b 3))))
        (dy (- (+ (vector-ref a 2) (vector-ref a 4)) (+ (vector-ref b 2) (vector-ref b 4)))))
    (+ (* dx dx) (* dy dy))))

(define (windmove--select direction)
  (let* ((w (selected-window)) (rows (window-geometry)) (here (find (lambda (r) (eq? w (vector-ref r 0))) rows))
         (best (and here
                    (let scan ((rest rows) (best #f) (distance +inf.0))
                      (if (null? rest) best
                          (let ((r (car rest)))
                            (if (and (not (eq? r here)) (windmove--eligible? direction here r))
                                (let ((d (windmove--center-distance here r)))
                                  (if (< d distance) (scan (cdr rest) r d) (scan (cdr rest) best distance)))
                                (scan (cdr rest) best distance))))))))
    (unless best (user-error "No window ~a" direction))
    (select-window (vector-ref best 0)))
  #f)

(define-command (windmove-left) "Select the window to the left (C-w h)." (windmove--select 'left))
(define-command (windmove-right) "Select the window to the right (C-w l)." (windmove--select 'right))
(define-command (windmove-up) "Select the window above (C-w k)." (windmove--select 'up))
(define-command (windmove-down) "Select the window below (C-w j)." (windmove--select 'down))
(alias! 'evil-window-left 'windmove-left)
(alias! 'evil-window-right 'windmove-right)
(alias! 'evil-window-up 'windmove-up)
(alias! 'evil-window-down 'windmove-down)

(define-command (evil-window-rotate-downwards)
  "Rotate the buffers through the windows (C-w r)."
  (let ((windows (window-list)))
    (when (pair? (cdr windows))
      (let* ((reversed (reverse windows))
             (state (map (lambda (w) (cons (window-buffer w) (window-point w))) reversed)))
        (for-each (lambda (w entry)
                    (set-window-buffer w (car entry))
                    (set-window-point! w (cdr entry)))
                  windows (cons (car state) (reverse (cdr state)))))))
  #f)

(define (winner--restore direction)
  (let* ((snapshot (frame-layout (selected-frame) 1024))
         (token (vector-ref snapshot 0))
         (plan (vector-ref snapshot 1))
         (entry (%layout-history-entry token direction)))
    (unless entry
      (user-error (if (eq? direction 'undo) "No earlier window configuration" "No later window configuration")))
    (let ((tab (vector-ref (vector-ref plan 2) (vector-ref plan 1))))
      (vector-set! tab 1 (vector-ref entry 0))
      (vector-set! tab 2 (vector-ref entry 1))
      (vector-set! plan 3 (vector-ref entry 2))
      (frame-layout-apply! token plan))))

(define-command (winner-undo)
  "Go back to the previous window arrangement (C-c <left>)."
  (winner--restore 'undo))
(define-command (winner-redo)
  "Go forward again after winner-undo (C-c <right>)."
  (winner--restore 'redo))

(define tab--decimal (regexp "^[+-]?[0-9]+$"))
(define (tab--absent? arg) (or (not arg) (equal? arg "")))
(define (tab--number arg)
  (if (string? arg)
      (let ((text (string-trim arg)))
        (and (regexp-match tab--decimal text) (string->number text)))
      arg))
(define (tab--default-count args)
  (let* ((arg (and (pair? args) (car args)))
         (value (if (tab--absent? arg) 1 (tab--number arg))))
    (if (and (integer? value) (<= (abs value) 9007199254740991)) value (user-error "Count must be an integer"))))
(define (tab--step count)
  (tab-position (+ 1 (modulo (+ (- (tab-position) 1) count) (tab-count))))
  #f)
(define-command (tab-next . count)
  "Switch to the next tab, wrapping at the end."
  (interactive "p")
  (tab--step (tab--default-count count)))
(define-command (tab-previous . count)
  "Switch to the previous tab, wrapping at the start."
  (interactive "<c>")
  (tab--step (- (tab--default-count count))))
(define-command (evil-tab-next . number)
  "Switch to the next tab, or to tab NUMBER (gt)."
  (interactive "<c>")
  (let ((n (and (pair? number) (car number))))
    (if (tab--absent? n) (tab--step 1) (tab-position n)))
  #f)
(define-command (tab-first) "Switch to the first tab." (tab-position 1) #f)
(define-command (tab-last) "Switch to the last tab." (tab-position (tab-count)) #f)
(define-command (tab-select number)
  "Switch to tab NUMBER, starting at 1."
  (interactive "nSelect tab number: ")
  (tab-position number)
  #f)

(define (tab--checked-position arg first last)
  (let ((n (tab--number arg)))
    (if (and (integer? n) (<= first n last))
        n
        (user-error "Tab number must be an integer from ~a to ~a" first last))))

(define-command (tab-close #!optional number)
  "Close tab NUMBER (default: current), keeping its buffers open."
  (%close-tab-at! (if (tab--absent? number)
                      (tab-position)
                      (tab--checked-position number 1 (tab-count)))))

(define-command (tab-move number)
  "Move the current tab to position NUMBER, starting at 1."
  (interactive "nMove tab to position: ")
  (%move-selected-tab! (tab--checked-position number 1 (tab-count))))

(define-command (evil-tab-move #!optional number)
  "Move this tab after tab NUMBER (0: first; default: last)."
  (let* ((count (tab-count))
         (after (if (tab--absent? number) count (tab--checked-position number 0 count))))
    (%move-selected-tab! (if (>= after (tab-position)) after (+ after 1)))))

(define-command (tab-rename name)
  "Name the current tab NAME; empty restores its default name."
  (interactive "sRename tab (empty for default): ")
  (let ((label (string-trim (display->string name))))
    (%set-selected-tab-name! (and (not (string-null? label)) label))))

(define (window--page-size)
  (max 1 (- (window-row-count) 2)))

(define (window--scroll-plan target count)
  (let* ((old (window-text-start target))
         (top (motion--row target old count 'screen 'edge))
         (first (vector-ref top 0))
         (last (motion--row target first (- (max 1 (window-row-count)) 1) 'screen 'edge)))
    (vector first top last (- count (vector-ref top 5)))))

(define (window--outside-row p top bottom)
  (cond ((< p (vector-ref top 0)) top)
        ((if (vector-ref bottom 2) (>= p (vector-ref bottom 2)) (> p (vector-ref bottom 1))) bottom)
        (else #f)))

(define (window--emacs-page count)
  (unless (or (zero? count) (scroll-linked-windows! count #t))
    (let* ((target (capture-buffer-edit-target)) (p (point))
           (plan (window--scroll-plan target count))
           (top (vector-ref plan 1)) (bottom (vector-ref plan 2))
           (outside (window--outside-row p top bottom)))
      (cond ((zero? (vector-ref plan 3))
             (let ((edge (if (positive? count) (point-max) (point-min))))
               (if (= p edge) (motion--boundary count) (goto-char edge))))
            (else
             (window-text-start target (vector-ref plan 0))
             (when outside (goto-char (vector-ref outside 0)))))))
  #f)

(define (window--page-argument arg)
  (cond ((eq? arg '-) (- (window--page-size)))
        (arg (prefix-numeric-value arg))
        (else (window--page-size))))

(define-command (scroll-up-command #!optional arg)
  "Scroll the text up nearly a full screen, or ARG rows."
  (interactive "^P")
  (window--emacs-page (window--page-argument arg)))

(define-command (scroll-down-command #!optional arg)
  "Scroll the text down nearly a full screen, or ARG rows."
  (interactive "^P")
  (window--emacs-page (- (window--page-argument arg))))

(for-each (lambda (command) (put command 'multiple-cursors 'once))
          '(scroll-up-command scroll-down-command))

(define window--ink (regexp "[^ \\t]"))

(define (window--row-first-ink row)
  (let ((beg (vector-ref row 0)) (end (vector-ref row 1)))
    (let scan ((from beg))
      (let* ((stop (min end (+ from 4096)))
             (at (regexp-match-index window--ink (buffer-substring from stop))))
        (cond (at (grapheme-start-position (+ from at) 8192))
              ((< stop end) (scan stop))
              (else (if (= beg end) beg (grapheme-offset-position end -1 beg))))))))

(define (window--evil-scroll count style)
  (unless (or (zero? count) (scroll-linked-windows! count (not (eq? style 'line))))
    (let* ((target (capture-buffer-edit-target)) (p (point))
           (plan (window--scroll-plan target count))
           (top (vector-ref plan 1)) (bottom (vector-ref plan 2)) (delta (vector-ref plan 3))
           (place (and (not (zero? delta))
                       (cond ((eq? style 'page) (if (positive? delta) top bottom))
                             ((eq? style 'half) (motion--row target p delta 'screen 'edge))
                             (else (window--outside-row p top bottom)))))
           (landing (if place (window--row-first-ink place) p)))
      (window-text-start target (vector-ref plan 0))
      (goto-char landing)))
  #f)

(define window--half-scrolls (make-weak-hash-table))

(define (window--scroll-half direction count)
  (let* ((window (selected-window))
         (rows (or count (hash-table-ref/default window--half-scrolls window #f)
                   (max 1 (quotient (window-row-count) 2)))))
    (window--evil-scroll (* direction rows) 'half)
    (when count (hash-table-set! window--half-scrolls window count))))

(define (window--scroll-page count)
  (* (window--page-size) (motion--count count)))

(define-command (evil-scroll-down #!optional count)
  "Scroll the window and point down half a screen (C-d)."
  (interactive "<c>")
  (window--scroll-half 1 count))
(define-command (evil-scroll-up #!optional count)
  "Scroll the window and point up half a screen (C-u)."
  (interactive "<c>")
  (window--scroll-half -1 count))
(define-command (evil-scroll-page-down #!optional count)
  "Scroll down a screen (C-f)."
  (interactive "<c>")
  (window--evil-scroll (window--scroll-page count) 'page))
(define-command (evil-scroll-page-up #!optional count)
  "Scroll up a screen (C-b)."
  (interactive "<c>")
  (window--evil-scroll (- (window--scroll-page count)) 'page))
(define-command (evil-scroll-line-down #!optional count)
  "Scroll the text up COUNT lines, keeping point on screen (C-e)."
  (interactive "<c>")
  (window--evil-scroll (motion--count count) 'line))

(define-command (evil-scroll-line-up #!optional count)
  "Scroll the text down COUNT lines (C-y). Unprefixed native C-y yanks newer clipboard text instead."
  (interactive "<c>")
  (let* ((p (point)) (target (capture-buffer-edit-target))
         (text (and (not count) (eq? last-command-event 'C-y) (not (buffer-read-only?))
                    (read-clipboard 'clipboard #t))))
    (unless (and (= p (point)) (buffer-edit-target-live? target))
      (user-error "The scroll target changed"))
    (if text (emacs--yank-clipboard-text text target)
        (window--evil-scroll (- (motion--count count)) 'line))))
(set-command-cooperative! 'evil-scroll-line-up)

(define-command (evil-scroll-line-to-top)
  "Scroll so the line with point is at the top (zt)."
  (recenter-point 'top))
(define-command (evil-scroll-line-to-center)
  "Scroll so the line with point is in the middle (zz)."
  (recenter-point 'center))
(define-command (evil-scroll-line-to-bottom)
  "Scroll so the line with point is at the bottom (zb)."
  (recenter-point 'bottom))
(define-command (recenter #!optional arg)
  "Scroll so that the line with point is in the middle of the window."
  (interactive "P")
  (recenter-point 'center))
(alias! 'recenter-top-bottom 'recenter)

(define-command (read-only-mode)
  "Toggle whether the current buffer is read-only."
  (let ((enable? (not (buffer-read-only?))))
    (set-buffer-read-only! enable?)
    (message "Read-Only mode ~a in current buffer" (if enable? "enabled" "disabled")))
  #f)

(provide 'window-commands)
