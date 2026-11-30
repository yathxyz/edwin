;;; ai-agent.scm --- plain Scheme driver over single model rounds on the editor owner

(defvar ai-agent-preset 'assistant
  "Shared gptel preset used by M-x ai-agent. Only its scoped tool capabilities are available.")

(define (ai-run-turn session prompt tools backend options resolver destination cancel)
  "Run one prompt with a bounded tool loop. Log before dispatch and before another round."
  (unless (%ai-loopback-backend? backend) (user-error "AI tool turns require a loopback backend"))
  (let ((specs (map ai-tool-spec tools)))
    (ai-append! session 'message prompt)
    (let loop ((rounds 8) (calls-left 16))
      (let* ((r (ai-collect (ai-request (ai-history session) specs backend options cancel) destination))
             (why (assq-ref r 'reason))
             (calls (assq-ref r 'calls)))
        (ai-append! session 'reply r)
        (cond
         ((eq? why 'tools)
          (if (or (<= rounds 1) (> (length calls) calls-left))
              (begin (ai-append! session 'note "Tool budget reached; no remaining calls ran.") r)
              (begin
                (for-each (lambda (call)
                            (ai-append! session 'result (ai-dispatch! session tools call resolver cancel)))
                          calls)
                (loop (- rounds 1) (- calls-left (length calls))))))
         ((eq? why 'done)
          (let ((next (and (> rounds 1) (ai-turn-next session r))))
            (if next (begin (ai-append! session 'message next) (loop (- rounds 1) calls-left)) r)))
         (else r))))))

(define (ai-agent-submit session text tools backend options resolver)
  "Queue TEXT on a loopback SESSION. TOOLS are explicit and OPTIONS may scope file buffers."
  (unless (%ai-loopback-backend? backend) (user-error "AI tool turns require a loopback backend"))
  (when (string-null? (string-trim text)) (user-error "Enter an AI message first"))
  (let ((dest (ai-destination 'chat (cons session (ai-chat-view session))))
        (prompt (%ai-interactive-message text)))
    (ai-start "AI agent" (lambda (cancel)
                           (let ((r (ai-run-turn session prompt tools backend options resolver dest cancel)))
                             (let ((c (assq-ref r 'condition))) (if c (user-error (condition/report-string c)) r)))) session)))

(define (ai-agent--submit text)
  (let* ((buffer (current-buffer))
         (view (ai-chat-session buffer))
         (preset (%ai-agent-preset ai-agent-preset))
         (session (or view (ai-session (string-append "Agent: " (buffer-name buffer)) #f #f)))
         (buffers (%ai-agent-buffers session (if view #f buffer)))
         (system (assq-ref preset 'system))
         (options (append
                   (assq-ref preset 'options)
                   (list (cons 'resources buffers))
                   (if (string-null? system) '()
                       (list (cons 'transforms (list (lambda (messages scope)
                                                       (cons (ai-message 'system system 'preset-instruction) messages)))))))))
    (ai-agent-submit session text (assq-ref preset 'tools) (assq-ref preset 'backend) options
                     (lambda (tool args scope) '(allow)))
    (message "AI agent: M-x ai-chat-open shows the transcript; M-x list-jobs shows progress")
    #f))

(provide 'ai-agent)
