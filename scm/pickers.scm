;;; Candidate composition and actions for minibuffer pickers. Ranking and the
;;; recursive edit belong to completing-read; path resolution belongs to the host.

(define (picker-read prompt table require? options)
  (completing-read prompt table #f require? #f options))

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

(provide 'pickers)
