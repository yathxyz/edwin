;;; Emacs kill-ring and yank commands, loaded after the native startup snapshot.

;;;; Kill and yank

(define (emacs--kill-position where)
  (if (marker? where) (or (marker-position where) (error "Marker does not point anywhere")) (truncate where)))

(define-command (kill-region beg end)
  "Kill the text between BEG and END. Consecutive kills append; a backward kill prepends."
  (interactive "r")
  (call-with-checked-text-write
   (lambda ()
     (let* ((a (emacs--kill-position beg))
            (z (emacs--kill-position end))
            (lo (min a z)) (hi (max a z))
            (text (buffer-substring lo hi))
            (append? (eq? last-command 'kill-region)))
       (when (and (buffer-read-only?) (not (inhibit-read-only))
                  (not (or (excerpt-buffer?) (excerpt-list-buffer?))))
         (kill-new text)
         (signal 'buffer-read-only (current-buffer)))
       (apply-buffer-edits! (vector (vector lo hi "")) (capture-buffer-edit-target))
       (let ((remember (lambda ()
                         (if (and append? (> (kill-ring-length) 0))
                             (kill-append text (> a z))
                             (kill-new text)))))
         (if (replaying-cursors?) (remember) (after-mapped-edit! remember)))
       (set! this-command 'kill-region)
       (deactivate-mark!))))
  #f)

(define-command (kill-ring-save beg end)
  "Save the region in the kill ring without deleting it."
  (interactive "r")
  (kill-new (buffer-substring beg end))
  (deactivate-mark!)
  #f)
(alias! 'copy-region-as-kill 'kill-ring-save)

;; Keep the exact inserted range, even if a command clamps point in Normal
;; state or the private edit relocates when all cursor visits are merged.
(define emacs--yank-ranges (make-hash-table))

(define (emacs--commit-yank start end text target remember)
  (let ((finish (+ start (string-length text)))
        (id (editing-cursor-id))
        (replay? (replaying-cursors?)))
    (apply-buffer-edits! (vector (vector start end text)) target)
    (goto-char finish)
    (push-mark start #t)
    (when replay? (remember))
    (let ((first (copy-marker start))
          (last (copy-marker finish #t)))
      (after-buffer-edit!
       (lambda ()
         (unless replay? (remember))
         (when (= id 0)
           (hash-table-walk emacs--yank-ranges
                            (lambda (_ row)
                              (set-marker (vector-ref row 1) #f)
                              (set-marker (vector-ref row 2) #f)))
           (hash-table-clear! emacs--yank-ranges))
         (hash-table-set! emacs--yank-ranges id (vector (capture-buffer-edit-target) first last))))))
  (set! this-command 'yank)
  #f)

(define (emacs--insert-yank text target remember)
  ;; Cursor replay replaces an active region, but must not delete it before
  ;; the replacement is known and the whole splice can be checked.
  (if (and (replaying-cursors?) (region-active?) (not (evil-visual-state?)))
      (emacs--commit-yank (region-beginning) (region-end) text target remember)
      (emacs--commit-yank (point) (point) text target remember)))

(define (emacs--yank-clipboard-text text #!optional target)
  (emacs--insert-yank text (or target (capture-buffer-edit-target))
                      (lambda ()
                        (if (and (> (kill-ring-length) 0) (string=? (current-kill 0) text))
                            (set! kill-ring-index 0)
                            (%push-kill! text)))))

(define (emacs--yank-selection selection)
  (let* ((target (capture-buffer-edit-target))
         (text (read-clipboard selection)))
    (and text (emacs--yank-clipboard-text text target))))

(define-command (system-clipboard-yank)
  "Insert text from the native system clipboard."
  (interactive "*")
  (emacs--yank-selection 'clipboard))

(define-command (primary-yank)
  "Insert text from the native primary selection."
  (interactive "*")
  (emacs--yank-selection 'primary))

(define-command (yank #!optional arg)
  "Insert the system clipboard or the most recent kill; leave the mark at the start."
  (interactive "*P")
  (set! this-command #f) ; A canceled or refused read did not yank anything.
  (let* ((target (capture-buffer-edit-target))
         (text (and (not arg) (not (replaying-cursors?)) (read-clipboard 'clipboard))))
    (if text (emacs--yank-clipboard-text text target)
        (let ((index (if (number? arg) (- (truncate arg) 1) 0)))
          (emacs--insert-yank (current-kill index) target
                              (lambda () (set! kill-ring-index index)))))))

(define-command (yank-pop #!optional n)
  "Replace the text just yanked with an earlier kill."
  (interactive "*p")
  (unless (eq? last-command 'yank)
    (user-error "Previous command was not a yank"))
  (let* ((row (hash-ref emacs--yank-ranges (editing-cursor-id)))
         (target (and row (vector-ref row 0)))
         (start (and row (marker-position (vector-ref row 1))))
         (end (and row (marker-position (vector-ref row 2)))))
    (unless (and target (buffer-edit-target-live? target)
                 start end (<= (point-min) start end (point-max)))
      (user-error "The last yank is no longer here"))
    (let ((index (+ kill-ring-index (if n (truncate n) 1))))
      (emacs--commit-yank start end (current-kill index) target
                          (lambda () (set! kill-ring-index index))))))

(for-each set-command-cooperative! '(yank system-clipboard-yank primary-yank))

(define-command (kill-line #!optional arg)
  "Kill the rest of the line.  If only blanks remain, kill the newline too.
With a numeric prefix ARG, kill that many whole lines."
  (interactive "*P")
  (kill-region (point)
               (or (%list-kill-line-end (and arg (prefix-numeric-value arg)))
                   (begin
                     (cond (arg (forward-line (prefix-numeric-value arg)))
                           ((eobp) (signal 'end-of-buffer))
                           ((looking-at "[ \t]*$") (forward-line 1))
                           (else (end-of-line)))
                     (point)))))

(define-command (zap-to-char n char)
  "Kill up to and including the Nth next occurrence of CHAR."
  (interactive "*p\ncZap to char: ")
  (kill-region (point)
               (begin (search-forward (char->string char) #f #f n)
                      (point))))

