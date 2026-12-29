;;; markdown.scm: markdown-mode for the pages of the board (spec §10.1, R10.1-R10.5).
;;;
;;; Grammar lives in notes-syntax.scm; the editor primitives are in markdown.ts and markdown-outline.ts.

(require 'notes-syntax)
(require 'address)
(require 'outline-headings)
(require 'outline-folds)
(require 'outline-edit)

;;;; The mode

(define-derived-mode markdown-mode text-mode "Markdown"
  "Edit Markdown source with syntax faces for headings, lists and tasks, emphasis, code, links and tables.
Markup stays editable and headings and fences fold. Also supports [[wiki links]], ((block references)),
^anchors and key:: fields."
  #f)

;; Markdown has no line comment: gc and M-; wrap each line in an HTML comment, as markdown-mode does.
(set-comment-syntax! 'markdown-mode #f "<!--" "-->")

;;;; Editing commands

(define-command (markdown-outline-enter)
  "RET in a list: a new sibling bullet (a numbered one counts up, a task bullet keeps its [ ]), or on an
empty item outdent it or end the list. In a quote: a new line of the quote, or on an empty line leave the
innermost quote. Before an item's marker, and elsewhere, a plain newline."
  (interactive)
  (let* ((plain? (and (region-active-p) (not (= (point) (mark)))))
         (item (and (not plain?) (md-edit--item #f)))
         (ls (md-bol (point))) (end (md-edit--eol ls))
         (marks (if plain? "" (md-edit--quote-marks ls))) (start (+ ls (string-length marks))))
    (cond ((and (not item) (<= (- (point) ls) (or (string-index marks #\>) +inf.0)))
           (if (evil-insert-state?) (evil-newline-and-indent) (newline)))
          ((and (not item) (>= (point) end) (md-edit--ordinary? ls)
                (not (regexp-match md-edit--nonblank (buffer-substring start end))))
           (replace-region ls end (regexp-replace md-edit--inner-mark marks "")))
          ((not item) (md-edit--quote-line! (point) marks))
          ((and (vector-ref item 5) (>= (point) end))
           (if (>= (- (string-length (vector-ref item 0)) (string-length marks)) 2)
               (delete-region start (+ start 2))
               (replace-region start end "")))
          ((> (point) (vector-ref item 4)) (%insert-line-break) (insert (md-edit--sibling-prefix item)))
          ((>= (point) (or (vector-ref item 3) (vector-ref item 4)))
           (md-edit--item-before! item #f))
          (else
           ;; The indentation left of point is written again, or the item would leave its parent.
           (let* ((indent (vector-ref item 0)) (n (min (string-length indent) (- (point) (md-bol (point))))))
             (%insert-line-break) (insert (substring indent 0 n)))))))

(define-command (markdown-insert-tab)
  "Align a table, indent a list item, or use ordinary indentation."
  (interactive)
  (unless (or (%markdown-table-align) (%markdown-shift-lines 1))
    (indent-for-tab-command)))

(define-command (markdown-outdent-list)
  "S-TAB: dedent the list item at point (or the lines of the region) by up to two spaces."
  (interactive)
  (%markdown-shift-lines -1))

(define-command (markdown-tab)
  "Align a table, toggle an owner range, cycle a heading or fence, or indent a list item."
  (interactive)
  (unless (or (%markdown-table-align) (md-owner-change 'toggle))
    (when (or (markdown-at-heading-p) (not (%markdown-shift-lines 1)))
      (set! this-command 'markdown-cycle)
      (md-cycle-outline))))

(define-command (markdown-todo-cycle)
  "Step the task at point to the next state of markdown-todo-cycle-order (C-c C-t, S-<right>)."
  (interactive)
  (message "TODO state: ~a" (%markdown-todo-cycle #f)))

(define-command (markdown-todo-cycle-backward)
  "Step the task at point to the previous state of markdown-todo-cycle-order (S-<left>)."
  (interactive)
  (message "TODO state: ~a" (%markdown-todo-cycle #t)))

;;;; Links and references

(define (markdown-default-wiki-follow target)
  "Switch to an open page named TARGET, or resolve the title or alias in local notes or second-brain."
  (let ((b (markdown-find-page target)))
    (if b (switch-to-buffer b) (%markdown-open-note-title target))))

(define-command (wiki-follow)
  "Follow the link at point: a [[wiki link]] through wiki-follow-function, a ((reference)) to its block,
a URL or [label](target) as a Markdown link."
  (interactive)
  (let ((lk (markdown-link-at)))
    (unless lk (user-error "No link at point"))
    (evil-set-jump)
    (let ((kind (vector-ref lk 0)) (target (vector-ref lk 1)))
      (cond ((eq? kind 'ref) (markdown-follow-ref))
            ((eq? kind 'wiki)
             (if (procedure? wiki-follow-function)
                 (wiki-follow-function target)
                 (markdown-default-wiki-follow target)))
            (else (%markdown-open-link target))))))

(define-command (markdown-follow-ref)
  "Jump to the block a ((reference)) at point names, in its page."
  (interactive)
  (let ((lk (markdown-link-at)))
    (unless (and lk (eq? (vector-ref lk 0) 'ref)) (user-error "No block reference at point"))
    (evil-set-jump)
    (let ((hit (markdown-resolve-ref-position (vector-ref lk 1))))
      (if hit
          (begin (switch-to-buffer (car hit)) (goto-char (cdr hit)))
          (%markdown-follow-index-ref (vector-ref lk 1))))))

(define-command (markdown-ret)
  "RET in Normal state: follow the link at point, else move to the next line as RET does in Vim."
  (interactive)
  (if (markdown-link-at) (wiki-follow) (evil-next-line-first-non-blank 1)))

(define-command (wiki-copy-ref)
  "Copy a ((reference)) to the block at point: its address Name › Heading ¶N \"quote\" (R6.14)."
  (interactive)
  (let ((ref (markdown-block-ref-at-point)))
    (kill-new ref)
    (message "Copied ~a" ref)))

(define-command (wiki-capf)
  "Complete the [[wiki link]] before point from wiki-candidates and the open pages, closing it with ]]."
  (interactive)
  (unless (%wiki-capf) (user-error "No [[link to complete before point")))

;;;; The index: unlinked mentions (R11.10)

(define-command (markdown-unlinked-mentions)
  "List unlinked mentions of this note in the editor owner's Markdown index."
  (interactive) (:where 'server)
  (unless (bound? 'unlinked-mentions)
    (user-error "This frame has no Markdown notes index. Open the note in standalone desktop Edwin to find unlinked mentions."))
  (let* ((file (or (buffer-file-name) (user-error "This buffer visits no file")))
         (hits (unlinked-mentions file))
         (buf (get-buffer-create "*Unlinked Mentions*")))
    (with-current-buffer buf
      (erase-buffer)
      (insert (format #f "Unlinked mentions of ~a: ~a~%~%" file (length hits)))
      (for-each (lambda (h)
                  (insert (format #f "~a:~a: ~a~%" (vector-ref h 0) (vector-ref h 1) (vector-ref h 3))))
                hits)
      (goto-char (point-min)))
    (pop-to-buffer buf)
    (length hits)))

;;;; Keys

(evil-define-key '(insert) 'markdown-mode
  "RET" 'markdown-outline-enter
  "TAB" 'markdown-insert-tab
  "S-TAB" 'markdown-outdent-list)
(evil-define-key '(normal motion) 'markdown-mode
  "RET" 'markdown-ret
  "TAB" 'markdown-tab
  "S-TAB" 'markdown-global-cycle
  "] ]" 'markdown-next-visible-heading
  "[ [" 'markdown-previous-visible-heading
  "g h" 'outline-up-heading
  "g l" 'markdown-next-visible-heading
  "g j" 'evil-next-visual-line
  "g k" 'evil-previous-visual-line
  "S-<right>" 'markdown-todo-cycle
  "S-<left>" 'markdown-todo-cycle-backward
  "z a" 'evil-toggle-fold "z c" 'evil-close-fold "z o" 'evil-open-fold "z O" 'evil-open-fold-rec
  "z m" 'evil-close-folds "z M" 'evil-close-folds "z r" 'evil-open-folds "z R" 'evil-open-folds)
(evil-define-key '(normal insert visual) 'markdown-mode
  "M-h" 'markdown-promote-subtree "M-l" 'markdown-demote-subtree
  "M-k" 'markdown-move-subtree-up "M-j" 'markdown-move-subtree-down)
(evil-define-key '(normal visual) 'markdown-mode
  ">" 'evil-markdown-demote "<" 'evil-markdown-promote)
(evil-define-key 'visual 'markdown-mode
  "TAB" 'markdown-insert-tab "S-TAB" 'markdown-outdent-list)
(define-key markdown-mode-map "RET" 'markdown-outline-enter)
(define-key markdown-mode-map "TAB" 'markdown-tab)
(define-key markdown-mode-map "S-TAB" 'markdown-global-cycle)
(define-key markdown-mode-map "M-RET" 'markdown-meta-return)
(define-key markdown-mode-map "C-RET" 'markdown-meta-return)
(define-key markdown-mode-map "M-<left>" 'markdown-promote-subtree)
(define-key markdown-mode-map "M-<right>" 'markdown-demote-subtree)
(define-key markdown-mode-map "M-<up>" 'markdown-move-subtree-up)
(define-key markdown-mode-map "M-<down>" 'markdown-move-subtree-down)
(define-key markdown-mode-map "C-c C-n" 'markdown-next-visible-heading)
(define-key markdown-mode-map "C-c C-p" 'markdown-previous-visible-heading)
(define-key markdown-mode-map "C-x n s" 'markdown-narrow-to-subtree)
(define-key markdown-mode-map "C-x n w" 'widen)
(define-key markdown-mode-map "C-c C-x C-b" 'markdown-toggle-checkbox)
(define-key markdown-mode-map "C-c C-l" 'markdown-insert-link)
(define-key markdown-mode-map "C-c n l" 'second-brain-backlinks)
(define-key markdown-mode-map "C-c n i" 'second-brain-node-insert)
(define-key markdown-mode-map "C-c C-t" 'markdown-todo-cycle)
(define-key markdown-mode-map "C-c C-w" 'wiki-copy-ref)
(define-key markdown-mode-map "C-c C-f" 'wiki-follow)
(define-key markdown-mode-map "C-c C-o" 'wiki-follow)
(define-key markdown-mode-map "C-c C-j" 'journal-today)
;; Not C-c C-m: that is C-c RET, the key that sends a chat (pi.scm).
(define-key markdown-mode-map "C-c C-u" 'markdown-unlinked-mentions)
(for-each (lambda (c) (put c 'evil-repeat 'abort))
          '(markdown-tab markdown-ret wiki-follow markdown-follow-ref wiki-copy-ref wiki-capf
            markdown-unlinked-mentions markdown-todo-cycle markdown-todo-cycle-backward))

(define-command (markdown-edit-code-body)
  "Open the logical fence body in another window, without the container indentation. Edits and undo belong to this note; save writes the whole note."
  (interactive)
  (pop-to-buffer (make-fence-excerpt (current-buffer) (point) (format #f "*Excerpt: ~a*" (buffer-name)))))
(define-key markdown-mode-map "C-c C-v '" 'markdown-edit-code-body)

(define-command (excerpt-visit-source)
  "Select the source window, at the position corresponding to point when the fence is still available."
  (interactive)
  (let ((source (or (excerpt-source-buffer) (user-error "No live excerpt source")))
        (p (excerpt-source-position)))
    (pop-to-buffer source)
    (when p (goto-char p))))

(provide 'markdown)

(require 'brain)
(require 'babel)

;; Chat notes with pi agents (pi.scm).
(require 'pi)

;;; markdown.scm ends here
