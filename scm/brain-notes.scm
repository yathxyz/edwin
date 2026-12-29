;;; Documents of second-brain as drafts: starting one, closing one once saved, and what a save says. The host keeps what
;;; a draft was read as and what was sent without an answer; it has saved, or not, before Scheme is told.

(define-command (second-brain-new-note title)
  "Open a new document titled TITLE as a Markdown buffer. second-brain gets it on its first save."
  (interactive (begin (%brain-require) (list (read-minibuffer-string "Note title: " "" #f #t))))
  (%brain-note-draft title "" 0 '("note"))
  #f)

;; :wq and ZZ in a draft: close it once saved, if the save left it the current buffer.
(define (brain-note-save-and-quit)
  (let ((buffer (current-buffer)))
    (%after-file-save (save-buffer) (lambda () (if (eq? buffer (current-buffer)) (evil-quit #f) #f)))))

;; What came of a save of the draft BUFFER, as #(KIND LABEL TEXT): KIND saved or unchanged, TEXT what somebody
;; else changed beside it ("" for nothing); conflict, the newest version is in another window; unknown, refused or
;; unavailable. A save that second-brain did not take fails whatever this returns.
(define (brain-note-save-outcome buffer outcome)
  (let ((label (brain--one-line (vector-ref outcome 1))) (text (vector-ref outcome 2)))
    (case (vector-ref outcome 0)
      ((saved) (message "Saved in second-brain: ~a~a~a" label text (if (buffer-modified-p buffer) "; later edits are not saved yet" "")))
      ((unchanged) (message "(No changes need to be saved)"))
      ((conflict) (user-error "~a: ~a. The other window shows what second-brain has now; saving again puts yours over it" label text))
      ((unknown) (user-error "~a: ~a; it may have been saved, and saving again is safe" label text))
      (else (user-error "~a: ~a" label text)))))

(put 'second-brain-new-note 'evil-repeat 'abort)
(set-command-cooperative! 'second-brain-new-note)
(provide 'brain-notes)
