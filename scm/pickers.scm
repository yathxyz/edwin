;;; Candidate composition and actions for minibuffer pickers. Ranking and the
;;; recursive edit belong to completing-read; path resolution belongs to the host.

(define (picker-read prompt table require? options)
  (completing-read prompt table #f require? #f options))

(define-command (switch-to-buffer buffer-or-name)
  "Display BUFFER-OR-NAME in the window, creating it if needed."
  (interactive "BSwitch to buffer: ")
  (let ((buffer (get-buffer-create buffer-or-name)))
    (set-window-buffer (selected-window) buffer)
    buffer))

(define (picker--buffer-key? key) (string-prefix? "b " key))
(define (picker--file-key? key) (string-prefix? "f " key))
(define (picker--label key) (substring key 2 (string-length key)))

(define (picker--buffer-annotation key)
  (let ((name (picker--label key)))
    (if (picker--buffer-key? key)
        (string-append "Buffer  " (buffer-completion-annotation name))
        (string-append "File    " (file-completion-annotation name)))))

(define-command (consult-buffer choice)
  "Switch to a buffer or a saved file, chosen from one list (SPC b b)."
  (interactive
   (list (picker-read "Switch to: "
                      (append (map (lambda (name) (string-append "b " name))
                                   (vector->list (buffer-completion-names)))
                              (map (lambda (name) (string-append "f " name))
                                   (vector->list (saved-file-names #t))))
                      #f `((kind . "consult-buffer") (order . ranked)
                           (default . ,(string-append "b " (buffer-name (other-buffer))))
                           (label . ,picker--label) (annotate . ,picker--buffer-annotation)))))
  (if (picker--file-key? choice)
      (visit-file (picker--label choice) #t)
      (begin (switch-to-buffer (if (picker--buffer-key? choice) (picker--label choice) choice)) #f)))

(define (picker--open-target target file background)
  (cond ((vector? target) (apply dired-show (vector->list target)))
        (target (target))
        (else (visit-file file background))))

(define-command (find-file filename #!optional background)
  "Visit FILENAME, or list it when it is a directory (dired). BACKGROUND leaves input available while opening the file."
  (interactive (list (read-file-name "Find file: ") #t))
  (let ((target (%resolve-visit-path filename background)))
    (if (pair? target)
        (%call-with-editor-io-or-defer
         (lambda () (call-with-editor-io picker--open-target
                                         (call-with-editor-io (lambda () (cdr target)))
                                         filename background)))
        (picker--open-target target filename background))))

(define (picker--command-prompt prefix)
  (cond ((not prefix) "M-x ")
        ((vector? prefix) "C-u M-x ")
        (else (format #f "~a M-x " prefix))))

(define-command (execute-extended-command command-name)
  "Read a command name in the minibuffer and run it."
  (interactive
   (list (picker-read (picker--command-prompt current-prefix-arg)
                      (command-completion-names) #t
                      `((kind . "command") (order . ranked)
                        (annotate . ,command-completion-annotation)))))
  (let ((command (string->symbol command-name)))
    (%dispatch-selected-command
     command
     (lambda ()
       (unless (current-message)
         (let ((keys (where-is-internal command)))
           (when (pair? keys)
             (message "You can run the command ‘~a’ with ~a" command-name (car keys)))))
       #f))))

(for-each set-command-cooperative! '(consult-buffer find-file execute-extended-command))

(define-command (consult-recent-file file)
  "Visit a recently opened file (SPC f r)."
  (interactive
   (list (picker-read "Recent file: " (recentf-list) #t
                      `((kind . "file") (label . ,file-path-display) (incremental . #t)))))
  (visit-file file #t))

(define (picker--bookmark-annotation record)
  (format #f "~a L~a" (or (vector-ref record 1) (vector-ref record 0))
          (- (vector-ref record 2) 1)))

(define-command (bookmark-set name)
  "Remember this place under NAME (SPC b m)."
  (interactive
   (list (picker-read "Bookmark name: " (bookmark-records) #f
                      `((kind . "bookmark") (default . ,(buffer-name)) (order . ranked)))))
  (store-bookmark! name (vector (buffer-name) (buffer-file-name) (point)))
  (message "Set bookmark ~a" name)
  #f)

(define (picker--land-bookmark name buffer position)
  (unless (buffer? buffer) (user-error "The buffer of bookmark ~a is gone" name))
  (switch-to-buffer buffer)
  (goto-char position)
  (pulse-line))

(define-command (bookmark-jump name)
  "Go to the bookmark NAME (SPC RET)."
  (interactive
   (let ((records (bookmark-records)))
     (list (picker-read "Jump to bookmark: " records #t
                        `((kind . "bookmark") (order . ranked)
                          (annotate . ,(lambda (name)
                                         (picker--bookmark-annotation (hash-table-ref records name)))))))))
  (let* ((record (or (hash-table-ref/default (bookmark-records) name #f)
                     (user-error "No bookmark named ~a" name)))
         (buffer (get-buffer (vector-ref record 0)))
         (file (vector-ref record 1))
         (position (vector-ref record 2)))
    (if (or buffer (not file))
        (picker--land-bookmark name buffer position)
        (%call-with-editor-io-or-defer
         (lambda () (picker--land-bookmark name (call-with-editor-io find-file file) position))))))

(define-command (bookmark-delete name)
  "Forget the bookmark NAME."
  (interactive
   (list (picker-read "Delete bookmark: " (bookmark-records) #t
                      '((kind . "bookmark") (order . ranked)))))
  (store-bookmark! name #f))

(for-each set-command-cooperative! '(consult-recent-file bookmark-set bookmark-jump bookmark-delete))

(require 'picker-project)
(require 'picker-position)

(provide 'pickers)
