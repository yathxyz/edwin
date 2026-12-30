;;; microagent-commands.scm --- Microagent commands for frames and owners  -*- scheme -*-
;;
;; Loaded after models.scm in standalone native Edwin and edwind. An attached frame instead
;; routes these (:where 'server) commands to edwind, which owns its models and credentials.

(define-command (ai-review-rewrite)
  "Review the pending AI rewrite for this buffer on the calling frame."
  (interactive) (:where 'server)
  (%ai-review-rewrite))

(define-command (ai-review-disclosure)
  "Review the model recipient and file sources awaiting approval on this frame."
  (interactive) (:where 'server)
  (%ai-review-disclosure))

(define-command (ai-review-tool)
  "Review the exact tool operation or procedure awaiting approval on this frame."
  (interactive) (:where 'server)
  (%ai-review-tool))

(define (microagent--prompt)
  (unless (derived-mode-p 'markdown-mode) (user-error "Mark prompts in Markdown buffers"))
  (let* ((selected (region-active-p))
         (start (if selected (region-beginning) (point)))
         (end (if selected (region-end) start))
         (body (buffer-substring start end))
         (prefix (if (or (= start (point-min)) (equal? (buffer-substring (- start 1) start) "\n")) "" "\n"))
         (context (if selected (string-append "<!-- ai:context -->\n" body "\n<!-- ai:end -->\n\n") ""))
         (head (string-append prefix context "<!-- ai:user -->\n")))
    (when (and selected (or (string-search-forward "<!-- ai:" body 0)
                            (not (string-null? (%ai-note-close-fence body)))))
      (user-error "Select plain context without markers or unfinished fences"))
    (when selected (deactivate-mark!) (delete-region start end))
    (goto-char start)
    (insert (string-append head "\n<!-- ai:end -->\n"))
    (goto-char (+ start (string-length head)))))

(define-command (microagent-prompt)
  "Insert a Markdown prompt here. With a selection, mark it as context first."
  (interactive)
  (microagent--prompt))

(define-command (ai-chat-set-topic)
  "Start a separate conversation at this Markdown heading. Repeat to clear it."
  (interactive)
  (unless (derived-mode-p 'markdown-mode) (user-error "Choose a Markdown heading"))
  (let* ((eol (md-eol (md-require-heading)))
         (tag "<!-- ai:topic -->")
         (at (min (+ eol 1) (point-max)))
         (line (buffer-substring at (md-eol at))))
    (save-excursion
      (if (string-prefix? "<!-- ai:topic " line)
          (delete-region at (min (point-max) (+ 1 (md-eol at))))
          (begin (goto-char eol) (insert (string-append "\n" tag)))))))

(define-command (ai-chat #!optional format parts session?)
  "Ask here. Use the region, conversation up to point, or marked Markdown."
  (interactive) (:where 'server)
  (if (default-object? format)
      (begin (microagent--send) #f)
      (microagent--scratch format parts (eq? session? #t))))

(define-command (ai-chat-rewrite snap instruction)
  "Have the model rewrite the region. Accept or decline the result with M-x ai-review-rewrite."
  ;; The text is taken before the prompt: another client may edit the buffer while it is open.
  (interactive (let ((snap (microagent--selection)))
                 (list snap (completing-read "Rewrite how: " '()))))
  (:where 'server)
  (microagent--rewrite snap instruction)
  #f)

(define-command (microagent-abort)
  "Cancel the current buffer's request."
  (interactive) (:where 'server)
  (cond ((ai-job-active? microagent--job) (job-cancel! microagent--job))
        ((and (bound? '%microagent-cancel-login) (%microagent-cancel-login))
         (message "Sign-in cancelled"))
        (else (message "No active request here"))))

(define-command (microagent-login choice)
  "Connect a Pi provider or select a newly signed-in account on edwind."
  (interactive (list (completing-read "Connect provider: " (%pi-logins) #f #t))) (:where 'server)
  (let ((name (%microagent-login choice)))
    (when name
      (set! ai-chat-backend name)
      (set! ai-chat-model #f)
      (%microagent-refresh)
      (message "~a" (%ai-recipient (%current-backend) #f)))))

(define (microagent--choices)
  (%pi-refresh)
  (let ((rows
         (apply append
                (map (lambda (name)
                       (map (lambda (model)
                              (list (string-append name " / " model) name model))
                            (assq-ref (ai-backend-info name) 'models)))
                     (filter %backend-usable? (ai-backends))))))
    (when (null? rows) (user-error "No model connected. Run M-x microagent-login to connect a provider."))
    rows))

(define-command (microagent-model choice)
  "Choose the provider and model together."
  (interactive (list (completing-read "Model: " (map car (microagent--choices)) #f #t)))
  (:where 'server)
  (let ((row (or (assoc choice (microagent--choices)) (user-error "Model unavailable"))))
    (set! ai-chat-backend (cadr row))
    (set! ai-chat-model (caddr row))
    (%microagent-refresh)
    (message "~a" (%ai-recipient (%current-backend) ai-chat-model))))

(define-command (microagent-preset-select name)
  "Set the owner's preset for plain requests."
  (interactive (list (completing-read "Preset: " (cons "plain" (map car microagent-presets)) #f #t)))
  (:where 'server)
  (unless (or (equal? name "plain") (assoc name microagent-presets)) (user-error "Unknown preset"))
  (set! microagent-preset (and (not (equal? name "plain")) name))
  (%microagent-refresh)
  (message "Preset: ~a" name))

(define-command (microagent-menu)
  "Select a Microagent action."
  (interactive)
  (let* ((session? (derived-mode-p 'microagent-mode))
         (choices (append '(("Send" . ai-chat) ("Model" . microagent-model)
                            ("Preset" . microagent-preset-select) ("Connect provider" . microagent-login))
                          (if session? '() '(("Open Microagent" . microagent)))
                          (if (derived-mode-p 'markdown-mode)
                              '(("Set topic" . ai-chat-set-topic) ("Mark prompt" . microagent-prompt)) '())
                          '(("Cancel" . microagent-abort))))
         (item (completing-read (if session? "Microagent: " "AI chat: ") (map car choices) #f #t)))
    (call-interactively (cdr (assoc item choices)))))

(define-derived-mode microagent-mode markdown-mode "Microagent"
  "A Markdown conversation with the model, preset and tokens in its mode line."
  (%microagent-refresh))

(define-command (microagent)
  "Open or resume the dedicated Markdown conversation."
  (interactive)
  (let ((buf (get-buffer-create "*Microagent*")))
    (set-window-buffer (selected-window) buf)
    (with-current-buffer buf
      (if (derived-mode-p 'microagent-mode) (%microagent-refresh)
          (microagent-mode))
      (goto-char (point-max))
      (when (and evil-state (not (eq? evil-state 'insert))) (evil-insert-state))
      (message "C-c i send · C-c a menu"))))

(when (bound? 'evil-insert-state-map)
  (evil-define-key '(normal visual) 'global
    "SPC g j" 'ai-chat "SPC g l" 'microagent-menu
    "SPC g L" 'microagent-model "SPC g a" 'microagent
    "SPC g r" 'ai-chat-rewrite
    "SPC g k" 'microagent-abort "SPC g p" 'microagent-prompt)
  (define-key evil-insert-state-map "C-c i" 'ai-chat)
  (define-key evil-normal-state-map "C-c c" 'microagent)
  (global-set-key "C-c a" 'microagent-menu)
  (global-set-key "C-c i" 'ai-chat)
  (for-each (lambda (map)
              (define-key map "C-c RET" 'ai-chat)
              (define-key map "C-c C-k" 'microagent-abort))
            (list markdown-mode-map microagent-mode-map)))

(set-command-cooperative! 'microagent-menu)
(set-command-cooperative! 'microagent-login)
(provide 'microagent-commands)
;;; microagent-commands.scm ends here
