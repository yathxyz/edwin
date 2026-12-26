;;; Structural editing of Markdown headings and their folded entries.
(require 'outline-folds)

;; Detach mode folds in the edited subtree. A before-marker stays on a heading
;; when a # is inserted at its beginning. Owner offsets expire on the first edit.
(define (md-keeping-folds start end edit)
  (let ((saved '()))
    (dynamic-wind
        (lambda () #f)
        (lambda ()
          (for-each
           (lambda (range)
             (let ((s (car range)) (e (cdr range)))
               (when (and (>= s start) (<= e end))
                 (let* ((hs (md-bol s)) (entry? (eqv? e (md-fold-end s (md-entry-end hs)))))
                   (set! saved (cons (cons (copy-marker hs) entry?) saved))
                   (md-open-range s e)))))
           (fold-ranges #f #t))
          (edit)
          (for-each
           (lambda (item)
             (let ((hs (marker-position (car item))))
               (when (and (= hs (md-bol hs)) (> (md-level hs) 0))
                 (let* ((s (md-eol hs))
                        (end (if (cdr item) (md-entry-end hs) (md-subtree-end hs)))
                        (e (md-fold-end s end)))
                   (when e (md-hide-range s e))))))
           (reverse saved)))
        (lambda () (for-each (lambda (item) (set-marker (car item) #f)) saved)))))

;; Work from the bottom up, so a change never invalidates a pending position.
(define (md-change-level hs delta subtree?)
  (let* ((end (and subtree? (md-subtree-end hs)))
         (heads (let collect ((h hs) (rev '()))
                  (let ((level (md-level h)))
                    (when (= level 0) (user-error "Not at a headline"))
                    (unless (<= 1 (+ level delta) 6)
                      (user-error "Markdown headings must be between levels 1 and 6")))
                  (let ((rev (cons h rev)) (next (and end (< h end) (md-next (+ h 1)))))
                    (if (and next (<= next end)) (collect next rev) rev))))
         (dest (point)))
    (define (edit)
      (for-each (lambda (h)
                  (if (> delta 0)
                      (begin (goto-char h) (insert "#") (when (>= dest h) (set! dest (+ dest 1))))
                      (begin (delete-region h (+ h 1)) (when (> dest h) (set! dest (- dest 1))))))
                heads))
    ;; A heading line alone cannot contain a complete fold.
    (if subtree? (md-keeping-folds hs end edit) (edit))
    (goto-char dest)
    #f))

(define-command (markdown-promote-subtree)
  "Promote the headline at point and its subtree by one level (M-h, M-<left>); << promotes the headline alone."
  (interactive)
  (md-change-level (md-require-heading) -1 #t))

(define-command (markdown-demote-subtree)
  "Demote the headline at point and its subtree by one level (M-l, M-<right>); >> demotes the headline alone."
  (interactive)
  (md-change-level (md-require-heading) 1 #t))

(define-command (markdown-promote)
  "Promote the headline at point by one level, leaving its subtree alone."
  (interactive)
  (md-change-level (md-require-heading) -1 #f))

(define-command (markdown-demote)
  "Demote the headline at point by one level, leaving its subtree alone."
  (interactive)
  (md-change-level (md-require-heading) 1 #f))

(define (md-shift beg end type count delta)
  ;; A Visual-line range can include the newline just beyond the restriction.
  (let* ((lo (point-min)) (hi (point-max))
         (beg (min hi (max lo beg))) (end (min hi (max lo end)))
         (heads (if (derived-mode-p 'markdown-mode)
                    (let collect ((ls (md-bol beg)) (rev '()))
                      (if (>= ls (max end (+ beg 1))) rev
                          (collect (+ (md-eol ls) 1) (if (> (md-level ls) 0) (cons ls rev) rev))))
                    '())))
    (if (null? heads)
        ((if (> delta 0) evil-shift-right evil-shift-left) beg end type count)
        (let ((pt (point))
              (n (max 1 (cond ((number? count) count) ((string? count) (or (string->number count) 1)) (else 1)))))
          (for-each (lambda (h) (dotimes (_ n) (md-change-level h delta #f))) heads)
          (goto-char pt)
          #f))))

(evil-define-operator (evil-markdown-demote beg end type #!optional count)
  "Demote the headlines in the range, or indent its lines (>)."
  (interactive "<R><c>")
  (md-shift beg end type count 1))

(evil-define-operator (evil-markdown-promote beg end type #!optional count)
  "Promote the headlines in the range, or dedent its lines (<)."
  (interactive "<R><c>")
  (md-shift beg end type count -1))

;; A newline terminating the file stays at EOF. A newline immediately before
;; the end of a restriction is ordinary entry text if another one follows it, as
;; after a subtree. Otherwise it ends the last line, and stays before the text
;; outside the restriction.
(define (md-before-final-newline end)
  (if (and (eqv? (char-before end) #\newline) (not (%markdown-line-end? end))) (- end 1) end))

(define (md-move-subtree down?)
  (let* ((hs (md-require-heading)) (level (md-level hs)) (offset (- (point) hs))
         (s1 (if down? hs
                 (let loop ((h (md-prev hs)))
                   (if (and h (> (md-level h) level)) (loop (md-prev h)) h))))
         (s2 (if down? (+ 1 (md-subtree-end hs)) hs)))
    (unless (and s1 (< s2 (point-max)) (= level (md-level (if down? s2 s1))))
      (user-error "Cannot move past superior level or buffer limit"))
    ;; Swap A, newline, B as one command, with the original final newline (if any).
    (let* ((end (md-subtree-end s2)) (b-end (md-before-final-newline end))
           (b-size (- b-end s2)) (a-shift (+ b-size 1))
           (folds (filter-map
                   (lambda (range)
                     (let ((s (car range)) (e (cdr range)))
                       (cond ((and (>= s s2) (<= e end))
                              (cons (+ s1 (- s s2)) (+ s1 (- (min e b-end) s2))))
                             ((and (>= s s1) (< e s2))
                              (cons (+ s a-shift) (+ e a-shift)))
                             (else #f))))
                   (fold-ranges #f #t))))
      (replace-region s1 end (string-append (buffer-substring s2 b-end) "\n"
                                            (buffer-substring s1 (- s2 1)) (if (< b-end end) "\n" "")))
      (for-each (lambda (r) (md-hide-range (car r) (cdr r))) folds)
      (goto-char (+ s1 offset (if down? a-shift 0)))
      #f)))

(define-command (markdown-move-subtree-down)
  "Move the subtree at point past the next one of its level (M-j)."
  (interactive)
  (md-move-subtree #t))

(define-command (markdown-move-subtree-up)
  "Move the subtree at point before the previous one of its level (M-k)."
  (interactive)
  (md-move-subtree #f))

(define (md-heading-prefix level) (string-append (make-string level #\#) " "))
(define md--heading-marker (regexp "^#+[ \\t]*"))
(define (md--title-start ls)
  (+ ls (string-length (car (regexp-match md--heading-marker (buffer-substring ls (md-eol ls)))))))

(define-command (markdown-meta-return)
  "Insert a new headline or list item after this one, or split the line at point (M-RET)."
  (interactive)
  (let ((from-normal (memq evil-state '(normal motion visual))))
    (when (evil-visual-state?) (evil-exit-visual-state))
    ;; M-RET splits through the physical EOL, not just the visible part of a
    ;; title. Normal goes to EOL first, so it appends rather than splitting.
    (let* ((ls (md-bol (point))) (le (%physical-line-end))
           (p (if from-normal le (point))) (level (md-level ls))
           (item (and (= level 0) (< p le) (md-edit--item #t))))
      (when from-normal (goto-char p))
      (cond ((and (> level 0) (< p le) (< p (md--title-start ls)))
             (let ((prefix (md-heading-prefix level)))
               (replace-region ls ls (string-append prefix "\n"))
               (goto-char (+ ls (string-length prefix)))))
            ((and (> level 0) (= p le))
             (let ((end (md-before-final-newline (md-entry-end ls))) (prefix (md-heading-prefix level)))
               (replace-region end end (string-append "\n" prefix))
               (goto-char (+ end 1 (string-length prefix)))))
            ((and item (<= p (vector-ref item 4)))
             (md-edit--item-before! item (< p (vector-ref item 4))))
            ((and (= level 0) (not (markdown-list-continuation #t)) (not (string-null? (md-edit--quote-marks ls))))
             (let ((marks (md-edit--quote-marks ls)))
               (md-edit--quote-line! (max p (+ ls (string-length marks))) marks)))
            (else
             (let* ((item (and (= level 0) (markdown-list-continuation #t)))
                    (prefix (cond (item (vector-ref item 0)) ((> level 0) (md-heading-prefix level))
                                  (else (let ((hs (md-current ls))) (md-heading-prefix (if hs (md-level hs) 1)))))))
               ;; Replacing the suffix, rather than only inserting before it, retains
               ;; the original marker behavior for the text split onto the new line.
               (replace-region p le (string-append "\n" prefix (buffer-substring p le)))
               (goto-char (+ p 1 (string-length prefix)))))))
    (when from-normal (evil-insert-state))
    #f))

(define-command (markdown-narrow-to-subtree)
  "Restrict editing and display to the current Markdown subtree."
  (interactive)
  (let* ((hs (md-require-heading)) (end (md-subtree-end hs)))
    (fold-reveal hs)
    (narrow-to-region hs end)))

(provide 'outline-edit)
