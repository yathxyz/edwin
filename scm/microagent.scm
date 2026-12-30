;;; microagent.scm --- editable Markdown turns on the editor owner

(defvar microagent-presets
  '(("line-edit" (system . "Edit the selected prose while preserving voice and point of view.")))
  "Named local alists of system, temperature, max-tokens, transforms and tools.
Tools are ai-tool handles explicitly made available by your Scheme configuration.")
(defvar microagent-reply-filter #f
  "Optional procedure from assistant text to insertion text. Runs before Markdown quoting.")
(define (microagent--filter text)
  (if (and microagent-reply-filter (not (string-null? text)))
      (microagent-reply-filter text)
      text))
(defvar-local microagent--job #f)
(defvar microagent-preset #f "Preset for plain prompts. A marked prompt can override it.")

(define (microagent--info)
  (let ((backend (%current-backend)))
    (if backend
        (string-append (or ai-chat-model (assq-ref (ai-backend-info backend) 'model) "default")
                       " · " (or microagent-preset "plain"))
        "C-c a · Connect provider")))

(define (microagent--usage-label reply)
  (let ((usage (assq-ref reply 'usage)))
    (and usage (string-append (number->string (assq-ref usage 'input)) " in · "
                              (number->string (assq-ref usage 'output)) " out"))))

(define (microagent--check-buffer)
  (when (buffer-read-only? (current-buffer)) (user-error "AI chat needs a writable buffer"))
  (when (ai-job-active? microagent--job) (user-error "Microagent is already running here")))

(define (microagent--backend)
  (or (%current-backend)
      (user-error "No model connected. Run M-x microagent-login to connect a provider.")))

(define (microagent--check-done reply)
  (let ((reason (assq-ref reply 'reason)) (c (assq-ref reply 'condition)))
    (unless (eq? reason 'done)
      (user-error "~a" (if c (condition/report-string c) reason)))))

(define (microagent--snapshot buf block)
  (if buf (ai-region buf (vector-ref block 1) (vector-ref block 2))
      (list (cons 'text (vector-ref block 1)))))

(define (microagent--message backend buf role snap)
  (ai-prompt-message role (if buf snap (assq-ref snap 'text)) backend))

(define (microagent--attr block name)
  (or (assq-ref (vector-ref block 4) name)
      (user-error "Microagent: missing tool attribute ~a" name)))

(define (microagent--starts? blocks role)
  (and (pair? blocks) (eq? (vector-ref (car blocks) 0) role)))

(define (microagent--read-call buf block)
  (let ((raw (microagent--snapshot buf block)))
    (list (cons 'id (microagent--attr block 'id))
          (cons 'name (microagent--attr block 'name))
          (cons 'arguments (%ai-read-tool-fence (assq-ref raw 'text) #t)))))

;; Rebuild a reply with its calls, consume the matching results and return the
;; remaining blocks. Recorded calls are data, never passed to ai-dispatch!.
(define (microagent--tool-history session buf blocks text)
  (let collect ((rest blocks) (calls '()))
    (if (microagent--starts? rest 'call)
        (collect (cdr rest) (cons (microagent--read-call buf (car rest)) calls))
        (let ((ordered (reverse calls)))
          (ai-append! session 'reply
                      (list '(reason . tools) (cons 'text text) (cons 'calls ordered)))
          (let results ((pending ordered) (tail rest))
            (if (null? pending)
                tail
                (begin
                  (unless (and (microagent--starts? tail 'result)
                               (equal? (microagent--attr (car tail) 'id) (assq-ref (car pending) 'id)))
                    (user-error "Microagent: missing or mismatched tool result"))
                  (microagent--result session buf (car pending) (car tail))
                  (results (cdr pending) (cdr tail)))))))))

(define (microagent--history session backend buf blocks)
  (let loop ((todo blocks))
    (unless (null? todo)
      (let ((role (vector-ref (car todo) 0)))
        (cond
         ((eq? role 'call) (loop (microagent--tool-history session buf todo "")))
         ((eq? role 'result) (user-error "Microagent: unexpected tool result"))
         ((and (eq? role 'assistant) (microagent--starts? (cdr todo) 'call))
          (loop (microagent--tool-history session buf (cdr todo)
                                          (assq-ref (microagent--snapshot buf (car todo)) 'text))))
         (else
          (ai-append! session 'message
                      (microagent--message backend buf (if (eq? role 'context) 'user role)
                                           (microagent--snapshot buf (car todo))))
          (loop (cdr todo))))))))

(define (microagent--result session buf call block)
  (let* ((source (microagent--snapshot buf block))
         (data (%ai-read-tool-fence (assq-ref source 'text) #f))
         (status (assq-ref (vector-ref block 4) 'outcome "ok"))
         (outcome (cond ((equal? status "ok") 'ok) ((equal? status "denied") 'denied)
                        ((equal? status "error") 'error) (else (user-error "Invalid tool outcome")))))
    (ai-append! session 'result
                (list (cons 'id (assq-ref call 'id)) (cons 'name (assq-ref call 'name))
                      (cons 'sources (and buf source)) (cons 'outcome outcome)
                      (cons (if (eq? outcome 'ok) 'value 'reason) data)))))

(define (microagent--answer text)
  (if (string-null? text) ""
      (string-append "\n\n<!-- ai:assistant -->\n" (%ai-note-answer text) "\n<!-- ai:end -->")))

(define (microagent--call call)
  (string-append "\n\n<!-- ai:call id=\"" (assq-ref call 'id) "\" name=\"" (assq-ref call 'name)
                 "\" -->\n" (%ai-tool-fence (assq-ref call 'arguments) #t)))

(define (microagent--render entry)
  (let ((data (assq-ref entry 'data)))
    (case (assq-ref entry 'kind)
      ((reply)
       (string-append (microagent--answer (microagent--filter (assq-ref data 'text)))
                      (apply string-append (map microagent--call (assq-ref data 'calls)))))
      ((result)
       (let* ((outcome (assq-ref data 'outcome))
              (value (assq-ref data (if (eq? outcome 'ok) 'value 'reason))))
         (string-append "\n\n<!-- ai:result id=\"" (assq-ref data 'id) "\" outcome=\""
                        (symbol->string outcome) "\" -->\n"
                        (%ai-tool-fence (if (and (not (eq? outcome 'ok)) (symbol? value))
                                            (symbol->string value) value) #f))))
      (else ""))))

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

(define (microagent--number attrs preset key)
  (let* ((raw (assq-ref attrs key))
         (value (if raw (string->number raw) (assq-ref preset key))))
    (when (or raw value)
      (unless (and (real? value)
                   (if (eq? key 'temperature) (<= 0 value 2)
                       (and (integer? value) (<= 1 value 65536))))
        (user-error "Microagent: invalid ~a" key)))
    value))

(define (microagent--send)
  (microagent--check-buffer)
  (let* ((range (%ai-send-range))
         (point (+ 1 (vector-ref range 1)))
         (plan (%ai-note-regions (point-min) (point-max) point (+ 1 (vector-ref range 0)))))
    (set! microagent--job (microagent--start (current-buffer) (vector-ref plan 0) (vector-ref plan 1)
                                             (derived-mode-p 'microagent-mode)))
    microagent--job))

;; In an attached frame *scratch* is local. Only the projected messages
;; arrive at the owner. Never put them into a shared buffer or the image log.
(define (microagent--scratch format parts session?)
  (let* ((blocks (map (lambda (p)
                        (vector (string->symbol (car p)) (cadr p) #f #f (caddr p))) parts))
         (job (microagent--start #f (string->symbol format) blocks session?)))
    (dynamic-wind (lambda () #f) (lambda () (job-wait job))
                  (lambda () (when (ai-job-active? job) (job-cancel! job))))))

(define (microagent--start buf format blocks session?)
  (let* ((plain? (eq? format 'plain))
         (pending (reverse blocks))
         (block (car pending))
         (prompt (microagent--snapshot buf block))
         (target (and buf (ai-region buf (vector-ref block 3) (vector-ref block 3))))
         (attrs (vector-ref block 4))
         (name (or (assq-ref attrs 'preset) (and plain? microagent-preset)))
         (preset (if name (cdr (or (assoc name microagent-presets)
                                   (user-error "Microagent: unknown preset ~a" name))) '()))
         (backend (microagent--backend))
         (tools (cond ((not (assq-ref attrs 'tools)) (assq-ref preset 'tools '()))
                      ((equal? (assq-ref attrs 'tools) "off") '())
                      (else (user-error "Microagent: use tools=\"off\" to disable preset tools"))))
         (options (list (cons 'project (%ai-note-project backend prompt))
                        (cons 'model ai-chat-model)
                        (cons 'temperature (microagent--number attrs preset 'temperature))
                        (cons 'max-tokens (microagent--number attrs preset 'max-tokens))
                        (cons 'transforms (assq-ref preset 'transforms '()))))
         (system (assq-ref preset 'system))
         (recipient (%ai-recipient backend ai-chat-model))
         (session (ai-session "Microagent" #f #f)))
    (when (string-null? (string-trim (assq-ref prompt 'text))) (user-error "Type a prompt or select text to send"))
    (when (and plain? (pair? tools)) (user-error "Choose a marked Markdown prompt to record tool calls"))
    (when system (ai-append! session 'message (ai-prompt-message 'system system backend)))
    (microagent--history session backend buf (reverse (cdr pending)))
    (let ((before (length (ai-session-entries session)))
          (input (microagent--message backend buf 'user prompt)))
      (define (run cancel)
        (let* ((dest (ai-destination 'value #f))
               (reply (if (pair? tools)
                          (ai-run-turn session input tools backend options
                                       (lambda (tool args scope) '(allow)) dest cancel)
                          (ai-collect (ai-request (append (ai-history session) (list input))
                                                  '() backend options cancel) dest))))
          (when (eq? (assq-ref reply 'reason) 'tools) (user-error "Tool budget reached or tools unavailable"))
          (microagent--check-done reply)
          (let* ((answer (and (null? tools) (microagent--filter (assq-ref reply 'text))))
                 (text (cond ((pair? tools)
                              (apply string-append (map microagent--render (list-tail (ai-session-entries session) before))))
                             ((string-null? answer) (user-error "Empty response"))
                             (plain? (string-append "\n\n" answer))
                             (else (microagent--answer answer)))))
            (cond (buf
                   (%ai-note-commit target text plain?)
                   (when session?
                     (with-current-buffer buf
                       (%set-local! 'microagent--usage (microagent--usage-label reply)))))
                  (session? (vector text (microagent--usage-label reply)))
                  (else text)))))
      (if buf (message "Sending to ~a" recipient)
          (%ai-announce (string-append "Sending to " recipient)))
      (ai-start (string-append "Microagent · " recipient) run session))))

(define (microagent--selection)
  (microagent--check-buffer)
  (let* ((range (%ai-send-range)) (start (vector-ref range 0)) (end (vector-ref range 1)))
    (when (= start end) (user-error "Select the text to rewrite"))
    (ai-region (current-buffer) (+ 1 start) (+ 1 end))))

;; The reply waits in ai-review-rewrite: nothing is written before it is accepted.
(define (microagent--rewrite snap instruction)
  (microagent--check-buffer)
  (when (string-null? (string-trim instruction)) (user-error "Type how to rewrite the text"))
  (let* ((backend (microagent--backend))
         (recipient (%ai-recipient backend ai-chat-model))
         (messages (list (ai-prompt-message 'system
                           (string-append "Rewrite the user's text as told here. Return only the new text.\n\n" instruction)
                           backend)
                         (ai-prompt-message 'user snap backend)))
         (options (list (cons 'project (%ai-note-project backend snap))
                        (cons 'model ai-chat-model))))
    (define (run cancel)
      (let ((reply (ai-collect (ai-request messages '() backend options cancel) (ai-destination 'region snap))))
        (microagent--check-done reply)
        (when (string-null? (assq-ref reply 'text)) (user-error "Empty response"))
        (when (equal? (assq-ref reply 'text) (assq-ref snap 'text)) (user-error "The model returned the same text"))))
    (message "Sending to ~a" recipient)
    (set! microagent--job (ai-start (string-append "Rewrite · " recipient) run))
    microagent--job))

(provide 'microagent)
