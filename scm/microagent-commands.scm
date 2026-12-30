;;; microagent-commands.scm --- AI chat and rewriting in any buffer  -*- scheme -*-
;;
;; Requests go through ai-send from the frame that shows the buffer, attached or not. Only the
;; commands that choose the account and model of the editor owner run there (:where 'server).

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

(defvar microagent-presets
  '(("line-edit" (system . "Edit the selected prose while preserving voice and point of view.")))
  "Named alists of system, temperature, max-tokens, transforms and tools.
Each of transforms takes the messages of ai-send and gives those to send. Tools are names of ai-make-tool.")
(defvar microagent-reply-filter #f
  "Optional procedure from the text of a reply to the text to insert. The reply then comes in one piece.")
(defvar microagent-preset #f "Preset for plain prompts. A marked prompt can override it.")
(defvar-local microagent--ticket #f)
(defvar-local microagent--rewrite #f)

(define (microagent--check-buffer)
  (when (buffer-read-only? (current-buffer)) (user-error "AI chat needs a writable buffer"))
  (when microagent--ticket (user-error "Microagent is already running here")))

(define (microagent--sending start)
  (message "Sending to ~a · ~a · ~a" (assq-ref start 'backend) (assq-ref start 'model) (assq-ref start 'recipient)))

;; Say why a reply stopped, unless it is simply done.
(define (microagent--stopped stop)
  (case (assq-ref stop 'reason)
    ((done) #f)
    ((length) (message "The reply reached its token limit"))
    ((cancelled) (message "Microagent stopped"))
    (else (message "~a" (assq-ref stop 'message)))))

(define (microagent--number attrs preset key)
  (let* ((raw (assq-ref attrs key))
         (value (if raw (string->number raw) (assq-ref preset key))))
    (when (or raw value)
      (unless (and (real? value)
                   (if (eq? key 'temperature) (<= 0 value 2)
                       (and (integer? value) (<= 1 value 65536))))
        (user-error "Microagent: invalid ~a" key)))
    value))

(define (microagent--text block)
  (buffer-substring (vector-ref block 1) (vector-ref block 2)))

(define (microagent--attr block name)
  (or (assq-ref (vector-ref block 4) name)
      (user-error "Microagent: missing tool attribute ~a" name)))

;; The messages of ai-send in BLOCKS. The calls and results that follow each other belong to
;; the answer before them.
(define (microagent--messages blocks)
  (define (role? block role) (eq? (vector-ref block 0) role))
  (define (tool? block) (or (role? block 'call) (role? block 'result)))
  (define (calls blocks)
    (let ((results (filter (lambda (block) (role? block 'result)) blocks)))
      (define (call block)
        (let* ((id (microagent--attr block 'id))
               (result (or (find (lambda (r) (equal? (microagent--attr r 'id) id)) results)
                           (user-error "Microagent: a tool call has no result"))))
          (list (cons 'id id)
                (cons 'name (microagent--attr block 'name))
                (cons 'arguments (%ai-read-tool-fence (microagent--text block) #f))
                (cons 'outcome (assq-ref (vector-ref result 4) 'outcome "ok"))
                (cons 'result (%ai-read-tool-fence (microagent--text result) #t)))))
      (unless (= (* 2 (length results)) (length blocks))
        (user-error "Microagent: a tool result has no call"))
      (map call (filter (lambda (block) (role? block 'call)) blocks))))
  (let loop ((rest blocks) (messages '()))
    (if (null? rest)
        (reverse messages)
        (let* ((block (car rest))
               (assistant? (or (tool? block) (role? block 'assistant)))
               (after (if (tool? block) rest (cdr rest)))
               (tools (if assistant? (take-while tool? after) '())))
          (loop (list-tail after (length tools))
                (cons (list (cons 'role (if assistant? 'assistant 'user))
                            (cons 'text (if (tool? block) "" (microagent--text block)))
                            (cons 'calls (calls tools)))
                      messages))))))

;; The event procedure that writes a reply into BUF at AT. In marked Markdown it writes
;; the markers of docs/microagent.md; elsewhere the text alone, which a property marks.
(define (microagent--writer buf at plain?)
  (let ((end (copy-marker at #t)) (start #f) (wrote? #f))
    (define (write! text)
      (let* ((here (marker-position end)) (follow? (= (point) here)))
        (save-excursion (goto-char here) (insert text))
        (when follow? (goto-char (marker-position end)))
        (set! wrote? #t)))
    (define (write-text! text)
      (unless start
        (write! (if plain? "\n\n" "\n\n<!-- ai:assistant -->\n"))
        (set! start (copy-marker end)))
      (write! text)
      (when plain?
        (put-text-property (marker-position start) (marker-position end) 'ai-role 'assistant)))
    (define (close-text!)
      (when start
        (unless plain?
          (let* ((from (marker-position start))
                 (text (buffer-substring from (marker-position end)))
                 (quoted (%ai-note-answer text)))
            (unless (equal? text quoted)
              (delete-region from (marker-position end))
              (write! quoted))
            (write! "\n<!-- ai:end -->")))
        (set! start #f)))
    (define (write-tool! head fence)
      (close-text!)
      (unless plain? (write! (string-append "\n\n<!-- ai:" head "\" -->\n" fence))))
    (lambda (event)
      (define (get key) (assq-ref event key))
      (when (memq buf (buffer-list))
        (with-current-buffer buf
          (case (get 'kind)
            ((start) (microagent--sending event))
            ((text) (write-text! (if microagent-reply-filter (microagent-reply-filter (get 'text)) (get 'text))))
            ((tool-call)
             (write-tool! (string-append "call id=\"" (get 'id) "\" name=\"" (symbol->string (get 'name)))
                          (string-append "```json\n" (get 'arguments) "\n```")))
            ((tool-result)
             (write-tool! (string-append "result id=\"" (get 'id) "\" outcome=\"" (symbol->string (get 'outcome)))
                          (%ai-tool-fence (get 'text))))
            ((usage)
             (%set-local! 'microagent--usage
                          (string-append (number->string (get 'input)) " in · " (number->string (get 'output)) " out")))
            ((stop)
             (set! microagent--ticket #f)
             (close-text!)
             (set-marker end #f)
             (if (or wrote? (not (eq? (get 'reason) 'done)))
                 (microagent--stopped event)
                 (message "Empty response")))))))))

(define-command (ai-chat)
  "Ask here. Use the region, conversation up to point, or marked Markdown.
The reply is written behind it as it comes; microagent-abort stops it."
  (interactive)
  (microagent--check-buffer)
  (let* ((range (%ai-send-range))
         (plan (%ai-note-regions (point-min) (point-max) (+ 1 (vector-ref range 1)) (+ 1 (vector-ref range 0))))
         (plain? (eq? (vector-ref plan 0) 'plain))
         (blocks (vector-ref plan 1))
         (prompt (last blocks))
         (attrs (vector-ref prompt 4))
         (name (or (assq-ref attrs 'preset) (and plain? microagent-preset)))
         (preset (if name
                     (cdr (or (assoc name microagent-presets) (user-error "Microagent: unknown preset ~a" name)))
                     '()))
         (tools (cond ((not (assq-ref attrs 'tools)) (assq-ref preset 'tools '()))
                      ((equal? (assq-ref attrs 'tools) "off") '())
                      (else (user-error "Microagent: use tools=\"off\" to disable preset tools"))))
         (settings (list (cons 'system (assq-ref preset 'system))
                         (cons 'temperature (microagent--number attrs preset 'temperature))
                         (cons 'max-tokens (microagent--number attrs preset 'max-tokens))
                         (cons 'stream (not microagent-reply-filter)))))
    (when (string-null? (string-trim (microagent--text prompt)))
      (user-error "Type a prompt or select text to send"))
    (let ((messages (fold (lambda (transform messages) (transform messages))
                          (microagent--messages blocks) (assq-ref preset 'transforms '()))))
      (set! microagent--ticket
            (ai-send messages settings tools
                     (microagent--writer (current-buffer) (vector-ref prompt 3) plain?))))
    #f))

(define-command (microagent-abort)
  "Cancel the current buffer's request."
  (interactive)
  (cond (microagent--ticket (ai-cancel microagent--ticket))
        ((%microagent-cancel-login) (message "Sign-in cancelled"))
        (else (message "No active request here"))))

(define (microagent--killed)
  (when microagent--ticket (ai-cancel microagent--ticket)))
(add-hook! 'kill-buffer-hook 'microagent--killed)

(define (microagent--selection)
  (microagent--check-buffer)
  (let* ((range (%ai-send-range))
         (start (+ 1 (vector-ref range 0))) (end (+ 1 (vector-ref range 1))))
    (when (= start end) (user-error "Select the text to rewrite"))
    (vector (copy-marker start) (copy-marker end #t) (buffer-substring start end))))

(define-command (ai-chat-rewrite selection instruction)
  "Have the model rewrite the region. Accept or decline the result with M-x ai-review-rewrite."
  ;; The text is taken before the prompt: another client may edit the buffer while it is open.
  (interactive (let ((selection (microagent--selection)))
                 (list selection (completing-read "Rewrite how: " '()))))
  (when (string-null? (string-trim instruction)) (user-error "Type how to rewrite the text"))
  (microagent--check-buffer)
  (let ((buf (current-buffer)) (text (vector-ref selection 2)))
    (set! microagent--rewrite #f)
    (set! microagent--ticket
          (ai-send (list (list '(role . user) (cons 'text text)))
                   (list (cons 'system (string-append "Rewrite the user's text as told here. Return only the new text.\n\n"
                                                      instruction))
                         '(stream . #f))
                   '()
                   (lambda (event)
                     (when (memq buf (buffer-list))
                       (with-current-buffer buf
                         (case (assq-ref event 'kind)
                           ((start) (microagent--sending event))
                           ((text) (set! microagent--rewrite (cons (assq-ref event 'text) selection)))
                           ((stop)
                            (set! microagent--ticket #f)
                            (unless (eq? (assq-ref event 'reason) 'done) (set! microagent--rewrite #f))
                            (microagent--stopped event)
                            (when (eq? (assq-ref event 'reason) 'done)
                              (cond ((not microagent--rewrite) (message "Empty response"))
                                    ((equal? (car microagent--rewrite) text)
                                     (set! microagent--rewrite #f)
                                     (message "The model returned the same text"))
                                    (else (message "AI rewrite ready: M-x ai-review-rewrite in this buffer")))))))))))
    #f))

(define-command (ai-review-rewrite)
  "Show the change the model wrote for this buffer. Only yes makes it."
  (interactive)
  (when (or microagent--ticket (not microagent--rewrite)) (user-error "No AI rewrite waits in this buffer"))
  (let* ((proposed (car microagent--rewrite)) (selection (cdr microagent--rewrite))
         (start (vector-ref selection 0)) (end (vector-ref selection 1)) (text (vector-ref selection 2))
         (buf (current-buffer)))
    (define (check)
      (unless (equal? (buffer-substring start end) text)
        (set! microagent--rewrite #f)
        (user-error "AI rewrite discarded: its text changed")))
    (check)
    (let ((answer (%ai-review "Apply this AI rewrite? (yes or no; C-v/M-v scroll) "
                              (%ai-rewrite-diff (buffer-name) text proposed (marker-position start)))))
      (with-current-buffer buf
        (when (equal? answer "yes")
          (check)
          (let ((from (marker-position start)))
            (delete-region from (marker-position end))
            (save-excursion (goto-char from) (insert proposed))))
        (set! microagent--rewrite #f)))))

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
  "Set the preset for plain requests."
  (interactive (list (completing-read "Preset: " (cons "plain" (map car microagent-presets)) #f #t)))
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

(for-each set-command-cooperative!
          '(microagent-menu microagent-login microagent-preset-select ai-chat-rewrite ai-review-rewrite))
(provide 'microagent-commands)
;;; microagent-commands.scm ends here
