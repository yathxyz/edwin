(define-command (revert-buffer)
  "Reload the visited file. Ask before discarding interactive edits."
  (interactive)
  (buffer-lifecycle--run (current-buffer) 'revert #f))

(define-command (revert-buffer-with-coding-system coding)
  "Reload the visited file using CODING, without changing its bytes on disk."
  (interactive (list (completing-read "Coding system: " '("utf-8" "utf-8-bom" "utf-16le" "utf-16be" "latin-1") #f #t)))
  (buffer-lifecycle--run (current-buffer) 'revert coding))

(for-each set-command-cooperative! '(revert-buffer revert-buffer-with-coding-system))
