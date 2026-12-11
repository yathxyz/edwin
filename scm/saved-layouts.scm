;;; Named and session layouts share one capture and one restore policy. Storage contains
;;; references, not buffer contents; only the live buffers identified by the codec can be used.

(define (saved-layout--capture) (frame-layout (selected-frame) 1024))

;; Walk only a fresh host capture. An interactive caller keeps the opaque token,
;; not a mutable vector that could reorder the predecessor graph during the prompt.
(define (saved-layout--save name #!optional prompt-token)
  (let* ((snapshot (saved-layout--capture)) (token (or prompt-token (vector-ref snapshot 0)))
         (plan (vector-ref snapshot 1)) (tabs (vector-ref plan 2))
         (links (vector-map (lambda (tab) (%layout-tab-predecessor token (vector-ref tab 0))) tabs))
         (preferred (let follow ((i (vector-ref plan 1)))
                      (and (>= i 0) (let ((link (vector-ref links i))) (if link (follow link) i))))))
    (let scan ((i 0) (n 0) (selected 0) (out '()))
      (cond ((= i (vector-length tabs)) (%saved-layout-write! name token selected (list->vector (reverse out))))
            ((vector-ref links i) (scan (+ i 1) n selected out))
            (else (scan (+ i 1) (+ n 1) (if (eqv? i preferred) n selected) (cons (vector-ref tabs i) out)))))))

;; Compact a candidate split in its detached vector. Zero survivors remove a split,
;; one removes the divider. Missing siblings must be removed before distributing space.
(define (saved-layout--prune node skip!)
  (if (= (vector-length node) 2)
      (let ((kids (vector-ref node 1)))
        (let scan ((i 0) (n 0))
          (if (= i (vector-length kids))
              (case n ((0) #f) ((1) (vector-ref kids 0))
                    (else (when (< n i) (vector-set! node 1 (vector-copy kids 0 n))) node))
              (let ((kid (saved-layout--prune (vector-ref kids i) skip!)))
                (when kid (vector-set! kids n kid))
                (scan (+ i 1) (if kid (+ n 1) n))))))
      (if (vector-ref node 1) node (begin (skip! node "unavailable") #f))))

(define (saved-layout--install token data)
  (let ((warnings (map (lambda (name) (string-append name " (unavailable history)"))
                       (vector->list (vector-ref data 2)))))
    (define (skip! node reason)
      (if (= (vector-length node) 2)
          (vector-for-each (lambda (kid) (skip! kid reason)) (vector-ref node 1))
          (set! warnings (cons (string-append (vector-ref node 0) " (" reason ")") warnings))))
    (define (report) (string-join (reverse warnings) "; "))
    (define (publish active tabs)
      (frame-layout-apply! token (vector 1 active tabs (vector-ref data 4)))
      (when (pair? warnings) (message "Skipped: ~a" (report))) #t)
    (define (adjust)
      (let* ((tabs (vector->list (vector-ref data 1))) (preferred (list-ref tabs (vector-ref data 0)))
             (live (if (vector-ref data 3)
                       (filter (lambda (tab)
                                 (let ((root (saved-layout--prune (vector-ref tab 2) skip!)))
                                   (vector-set! tab 2 root) root)) tabs)
                       tabs))
             (room (and (pair? live) (%layout-room token (length live))))
             (cols (and room (vector-ref room 0))) (rows (and room (vector-ref room 1))))
        (let scan ((rest live) (n 0) (active 0) (out '()))
          (if (null? rest)
              (begin (when (= n 0) (user-error "No live windows fit; skipped: ~a" (report)))
                     (publish active (list->vector (reverse out))))
              (let* ((tab (car rest)) (selected (vector-ref tab 1)) (i 0) (focus 0)
                     (root (layout--fit (vector-ref tab 2) cols rows selected
                                        (lambda (leaf) (when (eq? leaf selected) (set! focus i))
                                                (set! i (+ i 1)) (vector-set! leaf 0 #f)) skip!)))
                (if root
                    (begin (vector-set! tab 1 focus) (vector-set! tab 2 root)
                           (scan (cdr rest) (+ n 1) (if (eq? tab preferred) n active) (cons tab out)))
                    (scan (cdr rest) n active out)))))))
    (if (vector-ref data 5) (publish (vector-ref data 0) (vector-ref data 1)) (adjust))))

(define (saved-layout--restore name #!optional snapshot)
  (let* ((token (vector-ref (or snapshot (saved-layout--capture)) 0)) (data (%saved-layout-read name token)))
    (and data (saved-layout--install token data))))

(define (saved-layout--prompt restoring?)
  (let ((snapshot (saved-layout--capture)) (names (%saved-layout-names)))
    (when (and restoring? (zero? (vector-length names))) (user-error "No saved layouts"))
    (when restoring? (%saved-layout-pin-names! (vector-ref snapshot 0)))
    (list (completing-read (if restoring? "Restore layout: " "Save layout as: ") names
                           #f restoring? #f '((kind . "layout"))) (if restoring? snapshot (vector-ref snapshot 0)))))

(define-command (layout-save name #!optional prompt-token)
  "Save this frame’s editing tabs and their buffer references as NAME."
  (interactive (saved-layout--prompt #f))
  (unless (string? name) (user-error "A layout needs a name"))
  (saved-layout--save name prompt-token) (message "Saved layout ~a" (string-trim name)) #f)
(define-command (layout-restore name #!optional snapshot)
  "Restore NAME using live buffers only. Skip unavailable panes and ones that do not fit."
  (interactive (saved-layout--prompt #t))
  (unless (string? name) (user-error "A layout needs a name"))
  (saved-layout--restore name snapshot))
(set-command-cooperative! 'layout-save)
(set-command-cooperative! 'layout-restore)

(provide 'saved-layouts)
