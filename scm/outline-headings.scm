;;; Markdown outline positions and motions. A heading position is its first #;
;;; an end is the newline before the following heading, or point-max.

(define (md-bol p)
  (let* ((lo (point-min)) (nl (buffer-find-string "\n" p lo)))
    (if nl (+ nl 1) lo)))

(define (md-eol p)
  (let ((hi (point-max))) (or (buffer-find-string "\n" p hi) hi)))

(define md-level markdown-heading-level)

(define (markdown-at-heading-p)
  "#t on an outline heading."
  (> (md-level (md-bol (point))) 0))

;; The same bounded literal search works in either direction. Starting the next
;; probe at # excludes this candidate's newline on a forward probe and its #
;; on a backward one. The lexer decides which candidates are actually headings.
(define (md--find-heading from to max-level)
  (let loop ((from from))
    (let ((nl (buffer-find-string "\n#" from to)))
      (and nl
           (let* ((h (+ nl 1)) (level (md-level h)))
             (if (<= 1 level max-level) h (loop h)))))))

(define (md--forward p max-level)
  (let ((lo (point-min)) (hi (point-max)))
    (and (< p hi)
         (or (and (<= p lo) (<= 1 (md-level lo) max-level) lo)
             (md--find-heading (max lo (- p 1)) hi max-level)))))

(define (md--backward p max-level)
  (let ((lo (point-min)))
    (and (> p lo)
         (or (md--find-heading (min p (point-max)) lo max-level)
             (and (<= 1 (md-level lo) max-level) lo)))))

(define (md-next p) (md--forward p 6))
(define (md-prev p) (md--backward p 6))
(define (md-current p) (md-prev (+ p 1)))
(define (md-require-heading) (or (md-current (point)) (user-error "Before first headline")))

(define (md-subtree-end hs)
  (let ((h (md--forward (+ hs 1) (md-level hs))))
    (if h (- h 1) (point-max))))

(define (md-entry-end hs)
  (let ((h (md-next (+ hs 1)))) (if h (- h 1) (point-max))))

;; Levels can be skipped: the first child establishes the deepest level to
;; show. A later shallower child doesn't change that threshold.
(define (md-children hs)
  (let ((parent (md-level hs)))
    (let loop ((h (md-next (+ hs 1))) (limit #f) (out '()))
      (let ((level (and h (md-level h))))
        (if (or (not level) (<= level parent)) (reverse out)
            (let ((child-level (or limit level)))
              (loop (md--forward (+ h 1) child-level) child-level (cons h out))))))))

;; Keep one trailing blank line visible when there are two or more. An entry
;; with only blank lines after the heading has nothing to hide.
(define (md-fold-end eoh eos)
  (let loop ((end eos) (blanks 0))
    (and (> end eoh)
         (let ((blank-start
                (and (char-whitespace? (char-before end))
                     (let ((ls (md-bol end)))
                       (and (or (= ls end) (string-null? (string-trim (buffer-substring ls end)))) ls)))))
           (if blank-start (loop (- blank-start 1) (+ blanks 1))
               (if (>= blanks 2) (- (md-bol eos) 1) eos))))))

(define (md--visible-heading p forward?)
  (let loop ((h (if forward? (md-next (+ p 1)) (md-prev (md-bol p)))))
    (if (and h (fold-hidden-p h))
        (loop (if forward? (md-next (+ h 1)) (md-prev h)))
        h)))

(define (md--move-visible count forward?)
  (let loop ((p (point)) (left (truncate (or count 1))) (moved? #f))
    (let ((h (and (> left 0) (md--visible-heading p forward?))))
      (cond (h (loop h (- left 1) #t))
            (moved? (goto-char p) #f)
            (else (user-error (if forward? "No following headline" "No previous headline")))))))

(define-command (markdown-next-visible-heading #!optional count)
  "Move to the next headline (gj)."
  (interactive "<c>")
  (md--move-visible count #t))

(define-command (markdown-previous-visible-heading #!optional count)
  "Move to the previous headline, or to this entry’s headline from its body (gk)."
  (interactive "<c>")
  (md--move-visible count #f))

(define-command (outline-up-heading #!optional count)
  "Move to the parent headline (gh)."
  (interactive "<c>")
  (let loop ((hs (md-require-heading)) (left (truncate (or count 1))) (moved? #f))
    (let* ((level (md-level hs))
           (parent (and (> left 0) (> level 1) (md--backward hs (- level 1)))))
      (cond (parent (loop parent (- left 1) #t))
            ((and (> left 0) (not moved?) (not (= hs (point))))
             (user-error "Already at top level of the outline"))
            (else (goto-char hs) #f)))))

(define (md--move-same-level count forward?)
  (let* ((hs (md-require-heading)) (level (md-level hs)))
    (let loop ((h hs) (left (truncate (or count 1))))
      (let ((next (and (> left 0) (if forward? (md--forward (+ h 1) level) (md--backward h level)))))
        (if (and next (= (md-level next) level)) (loop next (- left 1))
            (begin (goto-char h) #f))))))

(define-command (markdown-forward-heading-same-level #!optional count)
  "Move to the next headline of the same level (gl)."
  (interactive "<c>")
  (md--move-same-level count #t))

(define-command (markdown-backward-heading-same-level #!optional count)
  "Move to the previous headline of the same level."
  (interactive "<c>")
  (md--move-same-level count #f))

(for-each (lambda (c) (put c 'evil-repeat 'abort))
          '(markdown-next-visible-heading markdown-previous-visible-heading outline-up-heading
                                          markdown-forward-heading-same-level markdown-backward-heading-same-level))

(provide 'outline-headings)
