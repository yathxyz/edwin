;;; Buffer lifecycle commands keep the selected object across argument prompts.
(define (buffer-close--run buffer ask?)
  (if ask? (buffer-lifecycle--run buffer 'close #f)
      (%buffer-lifecycle-then
       (buffer-lifecycle-prepare buffer 'close #f)
       (lambda (plan)
         (when (%buffer-lifecycle-question plan)
           (buffer-lifecycle-commit! plan 'cancel)
           (user-error "~a: unsaved changes or changed backing file; close the buffer interactively" (buffer-name buffer)))
         (buffer-lifecycle-commit! plan 'apply)))))

(define-command (kill-buffer #!optional buffer-or-name ask?)
  "Kill BUFFER-OR-NAME (default: current buffer). Ask before discarding unsaved changes."
  (interactive
   (let* ((buffer (current-buffer)) (name (buffer-name buffer)) (rows (picker--buffer-table ""))
          (choice (completing-read (format #f "Kill buffer (default ~a): " name) rows #f #t #f
                                   `((default . ,name) (kind . "buffer") (annotate . ,buffer-completion-annotation)))))
     (list (or (hash-table-ref/default rows choice #f) (and (string=? name choice) buffer)
               (user-error "No such buffer: ~a" choice)) #t)))
  (buffer-close--run (cond ((not buffer-or-name) (current-buffer))
                           ((buffer? buffer-or-name) buffer-or-name)
                           (else (or (get-buffer buffer-or-name) (user-error "No such buffer: ~a" buffer-or-name))))
                     ask?))

(define-command (kill-current-buffer #!optional ask?)
  "Kill the current buffer, confirming before discarding unsaved changes."
  (interactive (list #t))
  (kill-buffer (current-buffer) ask?))

(define-command (rename-buffer newname #!optional buffer)
  "Change a buffer’s display name, not the file it visits."
  (interactive (let ((buffer (current-buffer)))
                 (list (read-minibuffer-string "Rename buffer (to new name): " #f #f "buffer-label") buffer)))
  (unless (string? newname) (user-error "Expected a new buffer label"))
  (buffer-lifecycle--run (or buffer (current-buffer)) 'rename newname))

(define-command (rename-visited-file destination #!optional buffer)
  "Move this visited file to a new name. Never replace an existing destination."
  (interactive (let ((buffer (current-buffer)))
                 (list (read-file-name "Rename visited file to: " #f) buffer)))
  (buffer-lifecycle--run (or buffer (current-buffer)) 'rename (vector 'file destination)))

(for-each set-command-cooperative! '(kill-buffer kill-current-buffer rename-buffer rename-visited-file))
