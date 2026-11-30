;;; gptel.scm --- gptel's commands, run in edwind  -*- scheme -*-
;;
;; Loaded by server/models.mts into the server image after models.scm, and by a served frame after its own
;; files (src/sync.ts), which learns the commands from it: all are (:where 'server), so a key bound to
;; gptel-send in a frame runs it in edwind, on edwind's backends and credentials. A frame's own gptel-send
;; (src/ai.ts) needs the artifact runtime or a key kept in the browser, and a served frame has neither (R12.2).
;;
;; gptel-send: the region, or the text before point, is the prompt and the answer streams in after it.
;; gptel-abort stops the request running in the buffer. model-usage sums the last 30 days of usage.jsonl
;; (R12.14).

(define-command (gptel-send)
  "Send the region, or the text before point, to the current backend; the answer streams in after it."
  (interactive) (:where 'server)
  (let* ((buf (current-buffer))
         (start (if (region-active-p) (region-beginning) (point-min)))
         (end (if (region-active-p) (region-end) (point)))
         (source (ai-region buf start end))
         (prompt (assq-ref source 'text)))
    (when (string-null? (string-trim prompt)) (signal 'user-error "gptel: nothing to send"))
    (when (%gptel-running? buf) (signal 'user-error "gptel: a request is already running in this buffer (gptel-abort stops it)"))
    (when (buffer-read-only? buf) (signal 'buffer-read-only buf))
    (let ((backend (%current-backend)))
      (gptel-request prompt :source source :buffer buf :position end :separator "\n\n"
                     :callback (lambda (result condition)
                                 (if condition
                                     (message "gptel: ~a" (condition/report-string condition))
                                     (message "gptel: ~a answered (~a tokens)" (assq-ref result 'model)
                                              (+ (assq-ref result 'input-tokens 0) (assq-ref result 'output-tokens 0))))))
      (message "gptel: asking ~a" (assq-ref (ai-backend-info backend) 'name)))))

(define-command (gptel-abort)
  "Stop the gptel request running in this buffer."
  (interactive) (:where 'server)
  (if (%gptel-abort (current-buffer))
      (message "gptel: aborted")
      (message "gptel: no request is running here")))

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
    (user-error "Configure `ai-chat-external-driver` with `ai-agent-client` in edwind's init.scm (see docs/ai-external.md)"))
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

(define-command (model-usage)
  "Show the model usage of the last 30 days (requests, tokens, by model and caller)."
  (interactive) (:where 'server)
  (let* ((u (%model-usage 30))
         (by (lambda (key) (let ((rows (assq-ref u key '())))
                             (string-join (map (lambda (p) (format "~a: ~a requests, ~a in, ~a out"
                                                                   (car p) (assq-ref (cdr p) 'requests 0)
                                                                   (assq-ref (cdr p) 'input-tokens 0) (assq-ref (cdr p) 'output-tokens 0)))
                                               rows)
                                          "; ")))))
    (message "Model usage, ~a days: ~a requests (~a failed), ~a input tokens, ~a output tokens. By model: ~a. By caller: ~a"
             (assq-ref u 'days 30) (assq-ref u 'requests 0) (assq-ref u 'errors 0)
             (assq-ref u 'input-tokens 0) (assq-ref u 'output-tokens 0)
             (by 'by-model) (by 'by-caller))
    u))

(provide 'gptel)
;;; gptel.scm ends here
