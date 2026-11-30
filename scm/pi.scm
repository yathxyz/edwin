;;; pi.scm --- Edwin's AI: pi agents in chat notes  -*- scheme -*-
;;
;; Loaded by server/agent.mts into the server image, and by frames, which learn the commands (all (:where 'server))
;; and the keys from it. The agent loop is pi-agent-core's, on edwind's model layer (server/models.mts): any
;; backend gptel-backends lists, Claude by default.
;;
;; A chat is a markdown note. `M-x pi` visits pi/NAME.md (NAME is pi-default-session); any markdown buffer is a
;; chat too, its session named after the buffer. The note reads as a conversation:
;;
;;   ## You
;;
;;   Rename the heading in todo.md to "Later".
;;
;;   ## pi
;;
;;   > tool `edit_buffer` {"name": "todo.md", ...}
;;   Done.
;;
;; C-c RET (pi-send) sends the text after the last "## You" heading. While the agent runs, pi-steer gives it
;; more to consider before its next model call. When a tool needs approval, C-c RET opens its exact review in
;; the frame that sent the prompt, and C-c C-k declines. Otherwise C-c C-k stops that frame's run.
;; pi-model switches the session's backend and tier. Only loopback receives conversation history and tools,
;; and saved tool turns lack live file grants after restart. Remote recipients see a new prompt only,
;; subject to the shared file rules and live disclosure approval.
;;
;; Tools are Scheme procedures (define-pi-tool); the built-in ones are in pi-tools.scm. Local conversation is
;; saved in edwind's stateDir; pi-forget drops it.

(define pi-default-session "chat")
(define pi-system-prompt
  "You are pi, an assistant inside Edwin, an Emacs-like editor scripted in Scheme. The user writes in a markdown note. Use the tools to read and change the user's buffers and notes when that helps; prefer small, exact edits. Answer in markdown, briefly.")

;; Tools defined before edwind's agent module is installed (init.scm runs first) wait here; agent.mts defines
;; them once its primitives exist and sets pi--ready. In a frame they only wait: tools run in edwind.
(define pi--ready #f)
(define pi--pending-tools '())

(define (define-pi-tool name description params proc . keys)
  "Define the agent tool NAME (a symbol or string). PARAMS is a list of (name type \"description\"), type one of
string number integer boolean, all required. PROC gets the arguments as an alist and returns a string for the
model. Custom tools always require an exact live review. :confirm #t requests review for a built-in read tool."
  (let ((tool (list name description params proc
                    (let loop ((k keys)) (cond ((or (null? k) (null? (cdr k))) #f) ((eq? (car k) ':confirm) (cadr k)) (else (loop (cddr k))))))))
    (if pi--ready
        (apply %pi-define-tool tool)
        (begin (set! pi--pending-tools (cons tool pi--pending-tools)) name))))

(define (pi--define-pending-tools!)
  (set! pi--ready #t)
  (for-each (lambda (tool) (apply %pi-define-tool tool)) (reverse pi--pending-tools))
  (set! pi--pending-tools '()))

;; ---------- the chat note ----------

(define (pi--session-name buf)
  (let* ((name (buffer-name buf))
         (base (if (string-suffix? ".md" name) (substring name 0 (- (string-length name) 3)) name))
         (clean (list->string (map (lambda (c) (if (or (char-alphabetic? c) (char-numeric? c) (memv c '(#\. #\_ #\-))) c #\-))
                                   (string->list base)))))
    (if (string-null? clean) "chat" (if (> (string-length clean) 64) (substring clean 0 64) clean))))

(define (pi--require-edwind)
  (unless (bound? '%pi-session)
    (user-error "pi agent turns need edwind for the saved session, model backend and tool approval. Start edwind with `edwin --daemon`, then connect with `edwinclient`.")))

(define (pi--session buf)
  (pi--require-edwind)
  (%pi-session (pi--session-name buf) #f #f #f pi-system-prompt))

;; Ignore headings inside code fences. A Markdown note without a prompt heading is a single prompt.
(define (pi--prompt-start)
  (+ (point-min) (%ai-note-prompt-start (buffer-substring (point-min) (point-max)) #t)))

(define (pi--append buf text)
  (with-current-buffer buf
    (save-excursion (goto-char (point-max)) (insert text))))

(define (pi--append-heading buf heading)
  (with-current-buffer buf
    (let ((fence (%ai-note-close-fence (buffer-substring (point-min) (point-max)))))
      (pi--append buf (string-append (if (string-null? fence) "" (string-append "\n" fence))
                                     "\n\n" heading "\n\n")))))
(define (pi--clip s n) (if (> (string-length s) n) (string-append (substring s 0 n) "…") s))

;; The handler of one run: what the agent does shows up at the end of the note, written by the run's thread
;; (the agent pi:<session>), so every frame sees it and undo-writer undoes it.
(define (pi--handler buf)
  (lambda (kind data)
    (case kind
      ((begin) (pi--append-heading buf "## pi"))
      ((text) (pi--append buf (assq-ref data 'delta "")))
      ((tool-start)
       (pi--append buf (string-append "\n\n> tool `" (assq-ref data 'name "?") "`\n\n")))
      ((tool-end)
       (when (assq-ref data 'error #f)
         (pi--append buf (string-append "> → " (pi--clip (assq-ref data 'result "") 300) "\n\n"))))
      ((done)
       (pi--append-heading buf "## You")
       (message "pi: ~a answered (~a tokens)" (assq-ref data 'model "?")
                (+ (assq-ref data 'input-tokens 0) (assq-ref data 'output-tokens 0))))
      ((error)
       (pi--append-heading buf (string-append "> error: " (condition/report-string data)))
       (pi--append-heading buf "## You")
       (message "pi: ~a" (condition/report-string data)))
      (else #f))))

;; ---------- commands ----------

(define-command (pi)
  "Visit the chat note pi/NAME.md of the default session (pi-default-session)."
  (interactive)
  (let ((file (string-append "pi/" pi-default-session ".md")))
    (when (bound? '%pi-prepare-local-note) (%pi-prepare-local-note file))
    (find-file file)))

;; A chat note under pi/ opens ready to type in: an empty one gets its first heading, and point goes to the
;; end. This is a find-file-hook, not the end of the command, because in a served frame find-file returns
;; before the note has arrived, and what followed it ran in the buffer the user was in.
(define (pi--open-chat)
  (let ((file (or (buffer-file-name) "")))
    (when (and (string-suffix? ".md" file) (or (string-prefix? "pi/" file) (string-search-forward "/pi/" file 0)))
      (when (= (point-min) (point-max)) (insert "## You\n\n"))
      (goto-char (point-max)))))
(add-hook! 'find-file-hook pi--open-chat)

(define-command (pi-send)
  "Send the text after the last \"## You\" heading to this note's pi session; the answer streams in below it.
While a tool waits for approval, open the exact review in the frame that started this run."
  (interactive) (:where 'server)
  (unless (derived-mode-p 'markdown-mode) (user-error "pi-send needs a Markdown buffer"))
  (let* ((buf (current-buffer)) (s (pi--session buf)))
    (cond ((%pi-reviewing? s) (%ai-review-tool))
          ((%pi-running? s) (user-error "pi: the agent is running (pi-steer adds to it, C-c C-k stops it)"))
          (else
           (let* ((source (ai-region buf (pi--prompt-start) (point-max)))
                  (prompt (assq-ref source 'text)))
             (when (string-null? (string-trim prompt)) (user-error "pi: nothing to send after the last \"## You\""))
             (%pi-run s prompt (pi--handler buf) source)
             (message "pi: asking ~a" (assq-ref (%pi-session-info s) 'backend "?")))))))

(define-command (pi-steer text)
  "Give the running agent of this note TEXT to consider before its next model call."
  (interactive (begin (pi--require-edwind) "sSteer pi: ")) (:where 'server)
  (let ((s (pi--session (current-buffer))))
    (unless (%pi-running? s) (user-error "pi: the agent is not running (C-c RET sends)"))
    (%pi-steer s text)
    (pi--append (current-buffer) (string-append "\n\n> steer: " text "\n\n"))))

(define-command (pi-abort)
  "Deny the tool waiting for a yes, or stop the agent of this note."
  (interactive) (:where 'server)
  (let ((result (%pi-abort (pi--session (current-buffer)))))
    (cond ((equal? result "declined") (message "pi: tool declined"))
          (result (message "pi: stopping"))
          (else (message "pi: nothing is running here")))))

(define-command (pi-model backend tier)
  "Switch this note's session to BACKEND and TIER (default, quick, …). Only loopback reuses conversation history."
  (interactive (begin (pi--require-edwind) "sBackend (gptel-backends lists them): \nsTier (default): ")) (:where 'server)
  (%pi-set-model (pi--session (current-buffer)) backend (if (string-null? tier) "default" tier))
  (message "pi: ~a now uses ~a ~a" (pi--session-name (current-buffer)) backend (if (string-null? tier) "default" tier)))

(define-command (pi-forget)
  "Drop this note's pi session and its saved conversation (the note stays)."
  (interactive) (:where 'server)
  (%pi-forget (pi--session (current-buffer)))
  (message "pi: forgot ~a" (pi--session-name (current-buffer))))

(define-command (markdown-chat-send)
  "Send a GPTel chat with GPTel, or another Markdown note with pi."
  (interactive)
  (call-interactively (if (gptel-chat-buffer?) 'gptel-send 'pi-send)))

(define-command (markdown-chat-abort)
  "Abort the GPTel or pi turn in this Markdown note."
  (interactive)
  (call-interactively (if (gptel-chat-buffer?) 'gptel-abort 'pi-abort)))

(define-key markdown-mode-map "C-c RET" 'markdown-chat-send)
(define-key markdown-mode-map "C-c C-k" 'markdown-chat-abort)

(provide 'pi)
;;; pi.scm ends here
