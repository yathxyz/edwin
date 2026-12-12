;;; Save commands. Input policy lives here; a backend approval belongs to the
;;; exact source and receipt, not to a Scheme boolean or a returned filename.

(define-command (save-buffer #!optional filename)
  "Save this buffer. Ask for a filename when it has no save destination. In an excerpt list, offer to save each changed whole source in display order."
  (interactive (if (%save-needs-path?) (list (read-file-name "File to save in: ")) '()))
  (buffer-lifecycle--run (current-buffer) 'save (and filename (vector 'file filename))))

(define-command (write-file filename)
  "Save this buffer to FILENAME and visit it."
  (interactive (begin (when (excerpt-buffer?) (user-error "An excerpt cannot visit or write a file; use save-buffer to save its source"))
                      (list (read-file-name "Write file: "))))
  (buffer-lifecycle--run (current-buffer) 'save (vector 'write-file filename)))

(define-command (save-source-at-point)
  "Save only the whole source at point in an excerpt list, including its changes outside the excerpts."
  (interactive)
  (buffer-lifecycle--run (current-buffer) 'save 'at-point))

;; CHOOSE only accepts a fresh key for this source. SAVE checks its scope
;; again, even when user code replaces this procedure or retains a continuation.
(define (lifecycle-save--whole-source approved? choose save skip stop)
  (if approved? (save #f)
      (choose (lambda (key)
                (cond ((string=? key "y") (save #f)) ((string=? key "!") (save #t))
                      ((string=? key "n") (skip)) (else (stop)))))))

(define (lifecycle-save--shared-review choose overwrite revert diff stop)
  (choose (lambda (key)
            (cond ((string=? key "o") (overwrite)) ((string=? key "r") (revert))
                  ((string=? key "d") (diff)) (else (stop))))))

(define-command (save-buffers-kill-terminal)
  "Offer to save changed files, then leave the editor. A prefix saves all changed files."
  (interactive)
  (buffer-lifecycle--run (current-buffer) 'save 'terminal))

(define (lifecycle-save--exit-choice choose)
  (choose (lambda (key)
            (cond ((string=? key "y") 'save) ((string=? key "!") 'all)
                  ((string=? key "n") 'skip) (else 'stop)))))

(for-each set-command-cooperative! '(save-buffer write-file save-source-at-point save-buffers-kill-terminal))
(provide 'lifecycle-save)
