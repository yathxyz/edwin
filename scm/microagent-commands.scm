;;; microagent-commands.scm --- Microagent commands for frames and owners  -*- scheme -*-
;;
;; Loaded after models.scm in standalone native Edwin and edwind. An attached frame instead
;; routes these (:where 'server) commands to edwind, which owns its models and credentials.

;; The standalone web artifact owns its browser commands. Frames with an
;; editor owner use the same commands as that owner.
(for-each global-unbind!
          '(gptel gptel-send gptel-abort gptel-chat gptel-chat-open gptel-edit-memory
            gptel-set-preset gptel-backend-select gptel-model-select gptel-set-effort
            gptel-preset-menu gptel-menu gptel-set-api-key gptel-rewrite gptel-confirm gptel-resume))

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
      (set! gptel-backend name)
      (set! gptel-model #f)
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
                 (filter %backend-usable? (gptel-backends))))))
    (when (null? rows) (user-error "No model connected. Run M-x microagent-login to connect a provider."))
    rows))

(define-command (microagent-model choice)
  "Choose the provider and model together."
  (interactive (list (completing-read "Model: " (map car (microagent--choices)) #f #t)))
  (:where 'server)
  (let ((row (or (assoc choice (microagent--choices)) (user-error "Model unavailable"))))
    (set! gptel-backend (cadr row))
    (set! gptel-model (caddr row))
    (%microagent-refresh)
    (message "~a" (%ai-recipient (%current-backend) gptel-model))))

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
                          (if session? '(("Context" . microagent-context)) '(("Open Microagent" . microagent)))
                          (if (derived-mode-p 'markdown-mode)
                              '(("Set topic" . ai-chat-set-topic) ("Mark prompt" . microagent-prompt)) '())
                          '(("Cancel" . microagent-abort))))
         (item (completing-read (if session? "Microagent: " "AI chat: ") (map car choices) #f #t)))
    (call-interactively (cdr (assoc item choices)))))

(define-command (ai-agent text)
  "Run a scoped local tool turn. From a file buffer, only that buffer is shared."
  (interactive (begin (%ai-agent-preset ai-agent-preset) "sAI agent message: ")) (:where 'server)
  (ai-agent--submit text))

(define-command (ai-chat-send text)
  "Submit TEXT to the selected driver in this plain chat view."
  (interactive (begin (%ai-chat-send-ready) "sAI message: ")) (:where 'server)
  (%ai-chat-send text)
  #f)

(define-command (ai-chat-use-external)
  "Select the configured external agent for this chat without sending its history."
  (interactive) (:where 'server)
  (unless ai-chat-external-driver
    (user-error "External ACP needs a configured ai-agent-client driver and a native frame that supports reviewed launches (see docs/ai-external.md)"))
  (%ai-chat-driver ai-chat-external-driver)
  (message "External AI selected; the next message starts a fresh agent session"))

(define-command (ai-chat-use-local)
  "Return this chat to its model backend without replaying the external conversation."
  (interactive) (:where 'server)
  (%ai-chat-driver #f)
  (message "Local AI driver selected"))

(define-command (ai-chat-export-to-agent)
  "Review and send original typed messages as a separate external agent turn."
  (interactive) (:where 'server)
  (%ai-chat-export-to-agent)
  #f)

(define-command (ai-chat-close-session)
  "Cancel work and close this plain chat session, retaining its log for inspection."
  (interactive) (:where 'server)
  (%ai-chat-close-session)
  #f)

(define-derived-mode microagent-mode markdown-mode "Microagent"
  "A Markdown session with editable context and a session status line."
  (%microagent-refresh))

(define-command (microagent-context)
  "Move between the session's context section and the end of the conversation."
  (interactive)
  (unless (derived-mode-p 'microagent-mode) (user-error "Open M-x microagent first"))
  (let ((bounds (%microagent-sections)))
    (goto-char (if (< (point) (vector-ref bounds 2))
                   (point-max) (vector-ref bounds 1)))))

(define-command (microagent)
  "Open or resume the dedicated Markdown session."
  (interactive)
  (let ((buf (get-buffer-create "*Microagent*")))
    (set-window-buffer (selected-window) buf)
    (with-current-buffer buf
      (when (= (point-min) (point-max)) (insert "## Context\n\n\n## Conversation\n\n"))
      (if (derived-mode-p 'microagent-mode) (%microagent-refresh)
          (microagent-mode))
      (goto-char (point-max))
      (when (and evil-state (not (eq? evil-state 'insert))) (evil-insert-state))
      (message "C-c i send · C-c x context · C-c a menu"))))

(define-key microagent-mode-map "C-c x" 'microagent-context)

(when (bound? 'evil-insert-state-map)
  (evil-define-key '(normal visual) 'global
    "SPC g j" 'ai-chat "SPC g l" 'microagent-menu
    "SPC g L" 'microagent-model "SPC g a" 'microagent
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
