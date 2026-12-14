;;; Local Markdown IDs: prefer live files to the index and edit only whole notes.

(define (notes--find-id id served?)
  (or (%notes-open-id id served?)
      (let ((indexed (%notes-indexed-id id served?)))
        (or (%notes-open-id id served?) indexed))))

(define (note-id-get)
  "The accessible front matter ID of the current Markdown note, or #f."
  (%notes-front-matter-id))

(define-command (note-id-get-create)
  "Give the current whole Markdown note an ID in its front matter, and return it."
  (interactive)
  (let ((site (%notes-id-site)))
    (unless site (user-error "Note IDs require an unnarrowed Markdown note, not an excerpt"))
    (or (vector-ref site 0)
        (let* ((id (%notes-uuid))
               (field (string-append "id: " id))
               (start (vector-ref site 2))
               (from (or start 1))
               (to (or (vector-ref site 3) from))
               (newline (vector-ref site 4))
               (text (cond ((vector-ref site 1) field)
                           (start (string-append field newline))
                           (else (string-append "---" newline field newline "---" newline newline))))
               (place (and (< from to) (= (point) from) (lambda () (goto-char from)))))
          (apply-buffer-edits! (vector (vector from to text)) (vector-ref site 5) place)
          (message "%s" id)
          id))))

(put 'note-id-get-create 'evil-repeat 'abort)
(provide 'notes-id)
