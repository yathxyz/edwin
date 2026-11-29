;;; lispy.scm: structural editing of Lisp code, as the owner's Emacs has it from lispy and lispyville (key themes
;;; slurp/barf-lispy and additional): lispy-mode, on in every Lisp buffer, and its commands, which slurp, barf,
;;; raise, splice, wrap, convolute, clone, join and split lists. The edits are src/extras.ts's (lispy--edit): each
;;; moves brackets whole or takes whole expressions, read off the Lisp lexer, so a balanced buffer stays balanced,
;;; and indents the lines it moved. Point is taken as the Normal-state cursor shows it, on the character after it.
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

(define-command (lispy-slurp count)
  "Slurp COUNT expressions into a list (>): on its opening bracket, the ones before it, the bracket and the cursor
moving back; on its closing bracket, the ones after it, the bracket and the cursor moving on; inside it, the ones
after it, the cursor staying. Stops early when there is nothing more to take."
  (interactive "<c>")
  (lispy--edit 'slurp count))

(define-command (lispy-barf count)
  "Barf COUNT expressions out of a list (<): on its opening bracket, its first ones, the bracket and the cursor
moving on; on its closing bracket, its last ones with the comments before them, the bracket and the cursor moving
back; inside it, its last ones, the cursor staying. Stops early when the list is empty."
  (interactive "<c>")
  (lispy--edit 'barf count))

(define-command (lispy-raise-sexp count)
  "Put the expression at point in place of the list around it, COUNT times (M-r): the list whose bracket the cursor
is on, the string or atom it is in, or the expression after a blank or a comment."
  (interactive "<c>")
  (lispy--edit 'raise count))

(define-command (lispy-raise-list count)
  "Put the list around point in place of the list around that, COUNT times (M-R)."
  (interactive "<c>")
  (lispy--edit 'raise-list count))

(define-command (lispy-splice)
  "Take away the brackets of the list whose bracket the cursor is on, or of the list around point, with its quote
prefixes (M-s)."
  (interactive)
  (lispy--edit 'splice))

(define-command (lispy-split)
  "Split the list around point in two before the expression at point, the second on the next line; in a string,
split the string (M-S)."
  (interactive)
  (lispy--edit 'split))

(define-command (lispy-join)
  "Join the list whose opening bracket the cursor is on with the list before it, or the one whose closing bracket it
is on with the list after it; in a string, the string with the one before it, or else after it (M-J)."
  (interactive)
  (lispy--edit 'join))

(define-command (lispy-convolute-sexp)
  "Swap the list around point's list and its own context: (A (B S C) D) becomes (B (A S D) C), S being the list
whose opening bracket the cursor is on or the list around point (M-v)."
  (interactive)
  (lispy--edit 'convolute))

(define-command (lispy-clone count)
  "Put COUNT copies of the expression at point after it, each on a line of its own."
  (interactive "<c>")
  (lispy--edit 'clone count))

(define-command (lispy-wrap-round)
  "Put the expression at point in a new list and type its head (M-(): point goes after the opening bracket, in
Insert state."
  (interactive)
  (lispy--edit 'wrap)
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
