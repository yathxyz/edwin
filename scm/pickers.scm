;;; Candidate composition and actions for minibuffer pickers. Ranking and the
;;; recursive edit belong to completing-read; path resolution belongs to the host.

(define (picker-read prompt table require? options)
  (completing-read prompt table #f require? #f options))

;; Keep the buffer objects behind the prompt's names so a selected row cannot
;; resolve to a different buffer after a kill and name reuse.
(define (picker--buffer-table prefix)
  (let ((table (make-string-hash-table)))
    (for-each (lambda (buffer)
                (let ((name (buffer-name buffer)))
                  (unless (string-prefix? " " name)
                    (let ((key (string-append prefix name)))
                      (unless (hash-table-contains? table key)
                        (hash-table-set! table key buffer))))))
              (buffer-list))
    table))

(define (picker--read-buffer-arguments prompt table default buffer options)
  (let ((choice (picker-read prompt table #f (cons (cons 'default default) options))))
    (list (or (hash-table-ref/default table choice #f)
              (and (string=? choice default) buffer)
              choice))))

(define (picker--switch-buffer-arguments)
  (let* ((buffer (other-buffer))
         (name (buffer-name buffer))
         (prompt (if (string=? name "") "Switch to buffer: "
                     (format #f "Switch to buffer (default ~a): " name))))
    (picker--read-buffer-arguments
     prompt (picker--buffer-table "") name buffer
     `((kind . "buffer") (order . ranked) (annotate . ,buffer-completion-annotation)))))

(define-command (switch-to-buffer buffer-or-name)
  "Display BUFFER-OR-NAME in the window, creating it if needed."
  (interactive (picker--switch-buffer-arguments))
  (let ((buffer (get-buffer-create buffer-or-name)))
    (when (and (buffer? buffer-or-name) (not (memq buffer (buffer-list))))
      (user-error "Buffer ~a is no longer live" (buffer-name buffer)))
    (set-window-buffer (selected-window) buffer)
    buffer))

(set-command-cooperative! 'switch-to-buffer)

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
   (let ((table (picker--buffer-table "b "))
         (buffer (other-buffer)))
     (vector-for-each (lambda (name) (hash-table-set! table (string-append "f " name) #f))
                      (saved-file-names #t))
     (picker--read-buffer-arguments
      "Switch to: " table (string-append "b " (buffer-name buffer)) buffer
      `((kind . "consult-buffer") (order . ranked)
        (label . ,picker--label) (annotate . ,picker--buffer-annotation)))))
  (cond ((buffer? choice) (switch-to-buffer choice) #f)
        ((picker--file-key? choice) (visit-file (picker--label choice) #t))
        ((picker--buffer-key? choice)
         (let* ((name (picker--label choice))
                (buffer (or (get-buffer name) (user-error "Buffer ~a is no longer live" name))))
           (switch-to-buffer buffer)
           #f))
        (else (switch-to-buffer choice) #f)))

(define (picker--open-target target file background)
  (cond ((vector? target) (apply dired-show (vector->list target)))
        (target (target))
        (else (visit-file file background))))

(define-command (find-file filename #!optional background)
  "Visit FILENAME, or list it when it is a directory (dired). BACKGROUND leaves input available while opening the file."
  (interactive (list (read-file-name "Find file: " #t) #t))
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
  (interactive (string-append "C" (picker--command-prompt current-prefix-arg)))
  (let ((command (if (symbol? command-name) command-name (string->symbol command-name))))
    (%dispatch-selected-command
     command
     (lambda ()
       (unless (current-message)
         (let ((keys (where-is-internal command)))
           (when (pair? keys)
             (message "You can run the command ‘~a’ with ~a" (symbol->string command) (car keys)))))
       #f))))

(for-each set-command-cooperative! '(consult-buffer find-file execute-extended-command))

(define-command (consult-recent-file file)
  "Visit a recently opened file (SPC f r)."
  (interactive
   (list (picker-read "Recent file: " (recentf-list) #t
                      `((kind . "file") (label . ,file-path-display) (incremental . #t)))))
  (visit-file file #t))

;; An excerpt label describes a place; it cannot identify the occurrence after
;; the view dies. Mark its bookmark explicitly, even when its owner is gone.
(defvar-local picker--unavailable-bookmark #f)

(define (picker--show-unavailable-bookmark name)
  (let ((buffer
         (or (find (lambda (b) (buffer-local-value 'picker--unavailable-bookmark b)) (buffer-list))
             (get-buffer-create (generate-new-buffer-name "*Unavailable excerpt bookmark*")))))
    (switch-to-buffer buffer)
    (setq-local picker--unavailable-bookmark #t)
    (set-buffer-read-only! #t)
    (message "Excerpt of bookmark ~a is unavailable" name)
    #f))

(define (picker--bookmark-annotation record)
  (cond ((not record) "")
        ((eq? (vector-ref record 0) 'excerpt)
         (string-append (vector-ref record 1) " [unavailable]"))
        (else (format #f "~a L~a" (or (vector-ref record 1) (vector-ref record 0))
                      (- (vector-ref record 2) 1)))))

(define (picker--bookmark-location)
  (if (or (excerpt-buffer?) picker--unavailable-bookmark)
      (vector 'excerpt (buffer-name))
      (vector (buffer-name) (buffer-file-name) (point))))

(define-command (bookmark-set name #!optional location)
  "Remember this place under NAME (SPC b m)."
  (interactive
   (let ((location (picker--bookmark-location)))
     (list (picker-read "Bookmark name: " (bookmark-records) #f
                        `((kind . "bookmark") (default . ,(buffer-name)) (order . ranked)))
           location)))
  (store-bookmark! name (or location (picker--bookmark-location)))
  (message "Set bookmark ~a" name)
  #f)

(define (picker--land-bookmark name buffer position)
  (unless (buffer? buffer) (user-error "The buffer of bookmark ~a is gone" name))
  (if (excerpt-buffer? buffer)
      (picker--show-unavailable-bookmark name)
      (begin (switch-to-buffer buffer)
             (goto-char position)
             (pulse-line))))

(define-command (bookmark-jump name)
  "Go to the bookmark NAME (SPC RET)."
  (interactive
   (list (picker-read "Jump to bookmark: " (bookmark-records) #t
                      `((kind . "bookmark") (order . ranked)
                        (annotate . ,(lambda (name) (picker--bookmark-annotation (bookmark-records name))))))))
  (let ((record (or (bookmark-records name) (user-error "No bookmark named ~a" name))))
    (if (eq? (vector-ref record 0) 'excerpt)
        (picker--show-unavailable-bookmark name)
        (let ((buffer (get-buffer (vector-ref record 0)))
              (file (vector-ref record 1))
              (position (vector-ref record 2)))
          (if (or (and buffer (not (excerpt-buffer? buffer))) (not file))
              (picker--land-bookmark name buffer position)
              (%call-with-editor-io-or-defer
               (lambda () (picker--land-bookmark name (call-with-editor-io find-file file) position))))))))
(define-command (bookmark-delete name)
  "Forget the bookmark NAME."
  (interactive
   (list (picker-read "Delete bookmark: " (bookmark-records) #t
                      '((kind . "bookmark") (order . ranked)))))
  (store-bookmark! name #f))

(for-each set-command-cooperative! '(consult-recent-file bookmark-set bookmark-jump bookmark-delete))

(require 'picker-project)
(require 'picker-position)

;; These pickers carry their own captured origin across the minibuffer and
;; reject stale targets themselves; their result never edits the current text.
(for-each (lambda (cmd) (put cmd 'captures-picker-target #t))
          '(bookmark-set consult-line consult-imenu))

(provide 'pickers)
