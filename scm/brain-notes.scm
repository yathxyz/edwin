;;; Held Brain notes: a new note's draft, closing a draft once saved, and what a save shows. The host keeps the
;;; route, the revision a draft was opened at and any write whose answer was lost; it has saved, or not, before
;;; Scheme is told.

(define (brain--require)
  (let ((session (brain-attach)))
    (when (eq? session 'unavailable)
      (user-error "This frame cannot run the Brain CLI. Use desktop `edwin` to run it locally."))
    (brain-detach session)))

(define-command (brain-new-note title)
  "Open an empty Markdown buffer titled TITLE, creating a note in brain on its first save."
  (interactive (begin (brain--require) (list (read-minibuffer-string "Note title: " "" #f #t))))
  (brain--require)
  (let ((name (string-trim (if (string? title) title ""))))
    (when (string-null? name) (user-error "No title"))
    (set-window-buffer (selected-window) (%brain-note-draft name)))
  #f)

;; :wq and ZZ in a held note: close it once saved, if the save left it the current buffer.
(define (brain-note-save-and-quit)
  (let ((buffer (current-buffer)))
    (%after-file-save (save-buffer) (lambda () (if (eq? buffer (current-buffer)) (evil-quit #f) #f)))))

;; What the host did with a save of the held note BUFFER, as #(KIND TEXT EXTRA). A save that Brain did not take,
;; or took only in part (rebased: Brain has an earlier save and the note was edited since), fails whatever this
;; returns.
(define (brain-note-save-outcome buffer outcome)
  (let ((text (vector-ref outcome 1)) (extra (vector-ref outcome 2)))
    (case (vector-ref outcome 0)
      ((saved) (message "Saved brain note: ~a" (brain--one-line text)))
      ((unchanged) (message "(No changes need to be saved)"))
      ((confirmed)
       (message (if (buffer-modified-p buffer) "Brain had saved this note: ~a; later edits are not saved yet" "Brain had saved this note: ~a")
                (brain--one-line text)))
      ((conflict)
       (when extra
         (%brain-show-current buffer extra)
         (user-error "~a — current text shown in another window" text))
       (user-error "~a" text))
      ((unknown)
       (user-error (if extra
                       "~a — the note may have been created; look for it in Brain before saving, which asks before creating it again"
                       "~a — the note may have been saved; the next save checks Brain before writing")
                   text))
      ((not-saved) (user-error "~a; save again to send it" text))
      (else (user-error "~a" text)))))

;; The question asked before creating again a note whose create Brain did not confirm. The host asks it with
;; fresh input and creates nothing without a yes.
(define (brain-note-create-again-question buffer)
  "Brain did not confirm creating this note; creating it again may make a duplicate. Create it?")

(put 'brain-new-note 'evil-repeat 'abort)
(set-command-cooperative! 'brain-new-note)
(provide 'brain-notes)
