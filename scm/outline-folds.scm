;;; Outline visibility commands. Positions are one-based; closed ranges include both ends.
(require 'outline-headings)

;; Consulted by the motion hook only if a command moved point inside a closed fold.
(define fold-reveal-command-regexp
  (regexp "search|^consult-|occur|bookmark|xref|imenu|^markdown-|^wiki-follow$|^brain-follow$|^find-|^switch-to-buffer"))

(define (md-valid-fold-header? p)
  (or (> (md-level p) 0)
      (let ((block (markdown-fence-bounds p))) (and block (= (car block) p)))))

(define (md-hide-range s e)
  (when (< s e) (replace-fold-range! s e #t md-valid-fold-header?)))

(define (md-open-range s e) (replace-fold-range! s e #f))

(define (md-closed-on s)
  (let ((f (closed-fold-at s))) (and f (= s (car f)) f)))

(define (md-to-fold-header)
  (let ((f (closed-fold-at (point))))
    (when (and f (> (point) (car f))) (goto-char (md-bol (max (point-min) (car f)))))))

(define (md-show-children s end children)
  (md-open-range s end)
  (for-each (lambda (h)
              (let* ((s (md-eol h)) (e (md-fold-end s (md-subtree-end h))))
                (when e (md-hide-range s e))))
            children))

(define (md-open-heading h recursive?)
  (let ((s (md-eol h)))
    (cond (recursive? (md-open-range s (md-subtree-end h)))
          ((md-closed-on s) (md-show-children s (md-subtree-end h) (md-children h))))))

(define (md-close-heading h)
  (let* ((s (md-eol h)) (end (md-subtree-end h)) (e (md-fold-end s end)))
    (unless e (user-error "E490: No fold found"))
    (md-open-range s end)
    (md-hide-range s e)
    (when (> (point) s) (goto-char h))))

;; An open owner is still a target. Opening it again falls through to the outline at
;; point (not necessarily the owner's header); closing it supersedes native folds.
(define (md-owner-change action)
  (let ((f (and %owner-folds-present (owner-fold-at (point)))))
    (and f
         (begin
           (cond ((memq action '(open open-rec))
                  (if (fold-closed? f) (fold-open f)
                      (let ((h (and (derived-mode-p 'markdown-mode) (md-current (point)))))
                        (when h (md-open-heading h (eq? action 'open-rec))))))
                 ((and (eq? action 'toggle) (fold-closed? f)) (fold-open f))
                 (else (fold-close f) (md-to-fold-header)))
           #t))))

(define (%toggle-owner-fold)
  "Toggle the owner-supplied fold at point, returning #f when there is none."
  (md-owner-change 'toggle))

(define (md-fence-change action)
  (let ((block (and (derived-mode-p 'markdown-mode) (markdown-fence-bounds (point)))))
    (and block
         (let ((s (md-eol (car block))) (e (cdr block)))
           (and (< s e)
                (begin
                  (if (or (memq action '(open open-rec))
                          (and (eq? action 'toggle) (md-closed-on s)))
                      (md-open-range s e)
                      (begin (md-hide-range s e)
                             (when (> (point) s) (goto-char (car block)))))
                  #t))))))

;; Only CHILDREN affects the next local cycle step. External catalogue installation
;; resets both cycles, even if it supplies exactly the same owner offsets again.
(defvar-local md-children-cycle #f "Heading and fold catalogue generation of the last CHILDREN step.")
(defvar-local md-global-cycle-state #f "Last global visibility step and fold catalogue generation.")

(define (md-cycle-heading h)
  (let* ((s (md-eol h)) (end (md-subtree-end h)) (e (md-fold-end s end))
         (closed (and e (md-closed-on s))) (whole (and closed (>= (cdr closed) e)))
         (children (and whole (md-children h)))
         (after-children (and (eq? last-command 'markdown-cycle) md-children-cycle
                              (= h (car md-children-cycle))
                              (= fold-catalogue-generation (cdr md-children-cycle)))))
    (set! md-children-cycle #f)
    (cond ((not e) (message "EMPTY ENTRY"))
          ((and whole (pair? children))
           (md-show-children s end children)
           (set! md-children-cycle (cons h fold-catalogue-generation))
           (message "CHILDREN"))
          ((or whole after-children)
           (md-open-range s end)
           (message (if whole "SUBTREE (NO CHILDREN)" "SUBTREE")))
          (else (md-open-range s end) (md-hide-range s e) (message "FOLDED")))))

(define-command (markdown-cycle)
  "Toggle the owner fold at point, or cycle a headline: folded, children, subtree (TAB)."
  (interactive)
  (cond ((%toggle-owner-fold) #f)
        ((not (derived-mode-p 'markdown-mode)) (indent-for-tab-command))
        ((md-fence-change 'toggle) #f)
        (else (let ((h (md-bol (point))))
                (if (> (md-level h) 0) (md-cycle-heading h) (fold-reveal (point))))
              #f)))

;; Consume a snapshot of lexer facts only on an explicit whole-outline command.
;; Scheme chooses which rows are visible and how much trailing whitespace to hide.
(define (md-view-ranges rows overview?)
  (let ((n (vector-length rows)) (hi (point-max)))
    (define (after-subtree i level)
      (if (and (< i n) (> (vector-ref (vector-ref rows i) 1) level))
          (after-subtree (+ i 1) level) i))
    (let loop ((i 0) (ranges '()))
      (if (= i n) (reverse ranges)
          (let* ((row (vector-ref rows i)) (s (vector-ref row 2))
                 (j (if overview? (after-subtree (+ i 1) (vector-ref row 1)) (+ i 1)))
                 (end (if (= j n) hi (- (vector-ref (vector-ref rows j) 0) 1)))
                 (e (md-fold-end s end)))
            (loop j (if e (cons (cons s e) ranges) ranges)))))))

(define (md-set-view view)
  (if (eq? view 'all) (set-fold-ranges! '() #f)
      (begin
        (set-fold-ranges! (md-view-ranges (markdown-outline-headings) (eq? view 'overview))
                          #t md-valid-fold-header?)
        (md-to-fold-header)))
  #f)

(define-command (markdown-global-cycle)
  "Cycle the visibility of the whole buffer: overview, contents, show all (S-TAB)."
  (interactive)
  (let* ((prev (and (eq? last-command 'markdown-global-cycle) md-global-cycle-state
                    (= fold-catalogue-generation (cdr md-global-cycle-state))
                    (car md-global-cycle-state)))
         (view (case prev ((overview) 'contents) ((contents) 'all) (else 'overview))))
    (md-set-view view)
    (set! md-global-cycle-state (cons view fold-catalogue-generation))
    (message (case view ((overview) "OVERVIEW") ((contents) "CONTENTS") (else "SHOW ALL"))))
  #f)

(define-command (markdown-show-all)
  "Show every line of the buffer."
  (interactive) (md-set-view 'all))

(define-command (markdown-overview)
  "Close all owner folds and disjoint top-level subtrees."
  (interactive) (md-set-view 'overview))

(define-command (markdown-content)
  "Close all owner folds and disjoint entry bodies."
  (interactive) (md-set-view 'contents))

(define (md-change-fold action)
  (unless (or (md-owner-change action) (md-fence-change action))
    (let ((h (and (derived-mode-p 'markdown-mode) (md-current (point)))))
      (unless h (user-error "E490: No fold found"))
      (case action
        ((close) (md-close-heading h))
        ((toggle) (if (md-closed-on (md-eol h)) (md-open-heading h #f) (md-close-heading h)))
        (else (md-open-heading h (eq? action 'open-rec))))))
  #f)

(define-command (evil-close-fold)
  "Close the owner fold at point or hide the current subtree (zc)."
  (interactive) (md-change-fold 'close))

(define-command (evil-open-fold)
  "Open the owner fold at point or show the entry and its child headlines (zo)."
  (interactive) (md-change-fold 'open))

(define-command (evil-open-fold-rec)
  "Open the owner fold at point or show the whole subtree (zO)."
  (interactive) (md-change-fold 'open-rec))

(define-command (evil-toggle-fold)
  "Toggle the owner fold at point or show the children or hide the subtree of its headline (za)."
  (interactive) (md-change-fold 'toggle))

(define-command (evil-close-folds)
  "Close owner folds and disjoint top-level subtrees (zM, zm)."
  (interactive) (markdown-overview))

(define-command (evil-open-folds)
  "Show every line (zR, zr)."
  (interactive) (markdown-show-all))

(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort))
          '(markdown-cycle markdown-global-cycle markdown-show-all markdown-overview markdown-content
                           evil-close-fold evil-open-fold evil-open-fold-rec evil-toggle-fold evil-close-folds evil-open-folds))

(provide 'outline-folds)
