;;; ai-chat.scm --- Ask a model from any buffer  -*- scheme -*-
;;
;; ai-chat sends the region, or the text up to point, and the answer is written behind it. ai-chat-request is the
;; procedure under it, for commands of your own. Everything here runs in the frame that shows the buffer; ai-send takes the
;; request to the editor owner, which has the backends and the tools.
(require 'ai-chat-conversation)
(require 'ai-chat-menu)

;;;; Requests

;; A request and its answer. INFO is an alist of what is known of it, CANCEL a procedure or #f once it is over.
(define-record-type ai-chat-answer
  (ai-chat--answer buffer info cancel) ai-chat-answer?
  (buffer ai-chat--answer-buffer) (info ai-chat-answer-info) (cancel ai-chat--answer-cancel ai-chat--answer-cancel!))
(define (ai-chat--note! answer key value) (set-cdr! (assq key (ai-chat-answer-info answer)) value))

(defvar-local ai-chat--running '())     ; the answers that are not over, the latest first
(defvar-local ai-chat--latest #f)
(for-each (lambda (name) (put name 'permanent-local #t)) '(ai-chat--running ai-chat--latest))

(define (ai-chat-state)
  "What the model does for this buffer: ready, waiting, writing, tool (it uses one), asking (it waits for your yes before it
does) or error (the last request failed)."
  (let ((status (assq-ref (ai-chat-info) 'status)))
    (cond ((ai-chat--asks) 'asking) ((memq status '(waiting writing tool error)) status) (else 'ready))))
(define (ai-chat-info)
  "What is known of the latest request from this buffer, as an alist: status (waiting, writing, tool, or how it ended: done,
length, cancelled, error), ticket (as ai-send gives it), backend, model, recipient, input-tokens, output-tokens, error (a
text), and markers: point, where point was when you asked, and start and end around the answer written here. Empty before the
first."
  (if ai-chat--latest (ai-chat-answer-info ai-chat--latest) '()))
;; The ticket of the latest request from this buffer, when a tool of it waits for your yes.
(define (ai-chat--asks)
  (let ((ticket (assq-ref (ai-chat-info) 'ticket))) (and ticket (%ai-asks ticket))))

(define (ai-chat-cancel answer)
  "End ANSWER, which ai-chat-request gave. #f when it was over."
  (let ((cancel (ai-chat--answer-cancel answer))) (and cancel (begin (cancel) #t))))
(define (ai-chat--cancel-all)
  (for-each ai-chat-cancel ai-chat--running))
(add-hook! 'kill-buffer-hook 'ai-chat--cancel-all)

(define (ai-chat--call-all functions . arguments)
  (for-each (lambda (f) (apply (if (symbol? f) (eval f) f) arguments)) functions))
(define (ai-chat-filter text settings)
  "TEXT of an answer after the ai-chat-response-filter-functions of SETTINGS."
  (fold (lambda (f text) ((if (symbol? f) (eval f) f) text)) text (assq-ref settings 'response-filter-functions)))

;; The messages of PROMPT: a text, or a list of texts, yours and the model's in turn, or of messages.
(define (ai-chat--prompt-messages prompt)
  (let loop ((rest (if (string? prompt) (list prompt) prompt)) (role 'user) (messages '()))
    (if (null? rest) (reverse messages)
        (loop (cdr rest) (if (eq? role 'user) 'assistant 'user)
              (cons (if (string? (car rest)) (ai-chat-message role (car rest)) (car rest)) messages)))))
(define (ai-chat--yours? message) (eq? (assq-ref message 'role) 'user))
;; The last COUNT turns of yours with what the model answered, all when COUNT is #f.
(define (ai-chat--last-turns messages count)
  (let loop ((rest (reverse messages)) (left (or count -1)) (kept '()))
    (if (or (null? rest) (= left 0)) kept
        (loop (cdr rest) (if (ai-chat--yours? (car rest)) (- left 1) left) (cons (car rest) kept)))))
(define (ai-chat--add-to-last-turn text messages)
  (let loop ((rest (reverse messages)) (after '()))
    (cond ((null? rest) (append messages (list (ai-chat-message 'user text))))
          ((ai-chat--yours? (car rest))
           (append (reverse (cdr rest)) (list (ai-chat-message 'user (string-append text "\n\n" (assq-ref (car rest) 'text)))) after))
          (else (loop (cdr rest) (cons (car rest) after))))))

(define (ai-chat-request prompt . options)
  "Ask a model and return at once an answer that ai-chat-cancel ends. PROMPT is a text; a list of texts, yours and the
model's in turn; a list of messages as for ai-send; or #f for what ai-chat would send from here. OPTIONS may give any setting
of ai-chat-settings, as in :model \"large\" :system \"Be brief\", and
 :callback  a procedure (response info), called in the buffer. RESPONSE is a text of the answer: all of it, or with :stream #t
            each piece as it comes and then #t. It is (tool-call . CALL) or (tool-result . RESULT) when the model uses a tool,
            abort when you ended the request, and #f when it failed. INFO is as ai-chat-info gives it. The procedure cannot wait,
            and it is not called once the buffer is killed.
            Without :callback the answer is written into the buffer.
 :buffer    the buffer the request belongs to, the current one when left out
 :position  where the answer is written, point when left out
 :in-place  #t to write the answer over the selection, or over your last turn when PROMPT is #f"
  (let* ((options (ai-chat--options options '(callback buffer position in-place) "ai-chat-request"))
         (callback (assq-ref options 'callback))
         (given (if (and callback (not (assq 'stream options))) (cons (cons 'stream #f) options) options)))
    (with-current-buffer (assq-ref options 'buffer (current-buffer))
      (let* ((here (ai-chat-conversation given (not prompt)))
             (turns (if prompt (ai-chat--prompt-messages prompt) (ai-chat--prompt-of here)))
             (settings (if prompt (ai-chat-effective-settings given '((comment) (topic)) #t) (assq-ref here 'settings)))
             (answer (ai-chat--answer (current-buffer)
                                      (map (lambda (key) (cons key #f))
                                           '(status ticket backend model recipient input-tokens output-tokens error point start end)) #f))
             (respond (if callback (ai-chat--caller answer callback (assq-ref settings 'stream))
                          (ai-chat--writer answer settings (ai-chat--place here prompt options)))))
        (ai-chat--note! answer 'point (copy-marker (point)))
        (ai-chat--send answer (ai-chat--last-turns turns (and (not prompt) (assq-ref settings 'num-messages))) settings respond
                       (if prompt '() (assq-ref here 'warnings)))
        (unless prompt (set! ai-chat--next '())) ; what the menu sets for one request is for what you send
        answer))))

;; The turns of CONVERSATION, if the last one is yours.
(define (ai-chat--prompt-of conversation)
  (let ((messages (assq-ref conversation 'messages)))
    (cond ((and (assq-ref conversation 'start) (not (string-null? (string-trim (assq-ref (last messages) 'text))))) messages)
          ((and (pair? messages) (not (ai-chat--yours? (last messages))))
           (user-error "Type your next turn after the answer, or select the text to ask about"))
          (else (user-error "Type a prompt, or select the text to ask about")))))

;; Where an answer is written, as an alist: at; over, the text it takes the place of and where that is; marked?, and the turn
;; it has to mark first.
(define (ai-chat--place conversation prompt options)
  (when (buffer-read-only? (current-buffer)) (user-error "The answer cannot be written here: this buffer is read-only"))
  (define (markers from to) (cons (copy-marker from) (copy-marker to)))
  (let* ((selection (ai-chat--selected)) (turn (cons (assq-ref conversation 'start) (assq-ref conversation 'end)))
         (over (and (assq-ref options 'in-place) (if prompt (and selection (ai-chat--without-line-end selection)) turn)))
         (old (and over (buffer-substring (car over) (cdr over)))))
    (list (cons 'at (copy-marker (cond ((assq-ref options 'position)) (over (cdr over)) ((not prompt) (assq-ref conversation 'answer))
                                       (selection (cdr selection)) (else (point)))))
          (cons 'over (and over (cons old (markers (car over) (cdr over)))))
          (cons 'marked? (and (not over) (assq-ref conversation 'marked?)))
          (cons 'turn (and (not over) (not prompt) (assq-ref conversation 'mark?) (markers (car turn) (cdr turn)))))))

(define (ai-chat--send answer turns settings respond warnings)
  (define (setting name) (assq-ref settings name))
  (define asking "")                    ; what the echo area says while the model answers
  (define (add! key count) (ai-chat--note! answer key (+ count (or (assq-ref (ai-chat-answer-info answer) key) 0))))
  (define (over! status)
    (ai-chat--note! answer 'status status)
    (ai-chat--answer-cancel! answer #f)
    (set! ai-chat--running (delete answer ai-chat--running)))
  (define (event! event)
    (define (field key) (assq-ref event key))
    (define (handle)
      (case (field 'kind)
        ((start)
         (for-each (lambda (key) (ai-chat--note! answer key (field key))) '(backend model recipient))
         (set! asking (message "Asking ~a at ~a~a" (ai-chat-model-label (cons (field 'backend) (field 'model))) (field 'recipient)
                               (apply string-append (map (lambda (warning) (string-append ". " warning)) warnings)))))
        ((text) (ai-chat--note! answer 'status 'writing) (respond (field 'text)))
        ((tool-call) (ai-chat--note! answer 'status 'tool) (respond (cons 'tool-call event)))
        ((tool-result) (ai-chat--note! answer 'status 'waiting) (respond (cons 'tool-result event)))
        ((usage) (add! 'input-tokens (field 'input)) (add! 'output-tokens (field 'output)))
        ((stop)
         (over! (field 'reason))
         (when (and (null? warnings) (equal? (current-message) asking)) (message #f))
         (case (field 'reason)
           ((error) (ai-chat--note! answer 'error (field 'message)) (respond #f))
           ((cancelled) (message "The answer was stopped") (respond 'abort))
           (else
            (when (eq? (field 'reason) 'length) (message "The answer is not complete: it reached the most tokens it may have"))
            (respond #t))))))
    (cond ((memq (ai-chat--answer-buffer answer) (buffer-list)) (with-current-buffer (ai-chat--answer-buffer answer) (handle)))
          ((eq? (field 'kind) 'stop) (over! (field 'reason)))))
  (let* ((turns (fold (lambda (f turns) ((if (symbol? f) (eval f) f) turns settings)) turns (setting 'prompt-transform-functions)))
         (system (ai-chat--system-parts (setting 'system) (setting 'directives)))
         (turns (append (ai-chat--prompt-messages (cdr system)) turns))
         (context (if (setting 'use-context) (ai-chat--context (setting 'context)) '()))
         (files (filter string? context))
         (tools (if (setting 'use-tools) (or (setting 'tools) '()) '()))
         (buffers (if (null? tools) '() (ai-chat--tool-buffers context (setting 'tool-buffers)))))
    ;; SETTLED is who read the files, where there are any: nobody else is asked.
    (define (go! texts settled)
      (let* ((extra (and (pair? context)
                         (ai-chat-context-string
                          (map (lambda (entry)
                                 (cons (ai-chat-context-label entry)
                                       (if (string? entry) (cdr (assoc entry texts)) (ai-chat--context-text entry))))
                               context))))
             (yours? (eq? (setting 'use-context) 'user))
             (ticket (ai-send
                      (if (and extra yours?) (ai-chat--add-to-last-turn extra turns) turns)
                      (append (list (cons 'system (if (and extra (not yours?))
                                                      (string-append (if (car system) (string-append (car system) "\n\n") "") extra)
                                                      (car system)))
                                    (cons 'resources buffers))
                              (map (lambda (name) (or (assq name settled) (assq name settings)))
                                   '(backend model temperature max-tokens effort stream confirm-tools)))
                      tools event!)))
        (ai-chat--note! answer 'ticket ticket)
        (ai-chat--answer-cancel! answer (lambda () (ai-cancel ticket)))))
    (if (null? files) (go! '() '())
        (let ((waiting? #t))
          (define (stop! reason text)
            (when waiting?
              (set! waiting? #f)
              (event! (list (cons 'kind 'stop) (cons 'reason reason) (cons 'message text)))))
          (ai-chat--answer-cancel! answer (lambda () (stop! 'cancelled #f)))
          (%ai-read-files (setting 'backend) (setting 'model) files
                          (lambda (problem texts settled)
                            (when waiting?
                              (guard (e (#t (stop! 'error (error-message e)) (message "~a" (error-message e))))
                                (when problem (user-error "~a" problem))
                                (with-current-buffer (ai-chat--answer-buffer answer) (go! texts settled))))))))
    (ai-chat--note! answer 'status 'waiting)
    (set! ai-chat--latest answer)
    (set! ai-chat--running (cons answer ai-chat--running))))

;; The buffers that the tools of a request may use.
(define (ai-chat--tool-buffers context more)
  (delete-duplicates
   (append (list (current-buffer))
           (filter-map (lambda (entry) (cond ((string? entry) #f) ((pair? entry) (car entry)) (else entry))) context)
           (if (eq? more 'all) (filter (lambda (buffer) (not (string-prefix? " " (buffer-name buffer)))) (buffer-list))
               (filter-map get-buffer (or more '()))))))

;; What gives CALLBACK the answer.
(define (ai-chat--caller answer callback stream?)
  (let ((text "") (between ""))
    (lambda (response)
      (if (and (string? response) (not stream?))
          (begin (set! text (string-append text between response)) (set! between ""))
          (begin
            (when (and (pair? response) (not (string-null? text))) (set! between "\n\n"))
            (callback (if (and (eq? response #t) (not stream?)) text response) (ai-chat-answer-info answer)))))))

;; Put your turn between START and END, two markers, between the comments of a turn.
(define (ai-chat--mark-turn! start end)
  (let* ((text (buffer-substring start end)) (line (if (= (marker-position start) (md-bol start)) "" "\n"))
         (block (string-append line (ai-chat--write-marker 'user '() text))) (at (string-search-forward text block 0)))
    (if (not at) (replace-region start end block)
        (begin (replace-region end end (substring block (+ at (string-length text))) #t)
               (replace-region start start (substring block 0 at))))))

;; What writes an answer into the buffer at PLACE. All of it is one undo step.
(define (ai-chat--writer answer settings place)
  (define (setting name) (assq-ref settings name))
  (define marked? (assq-ref place 'marked?))
  (define over (assq-ref place 'over))
  (define end (assq-ref place 'at))    ; behind what was written so far
  (define (here) (marker-position end))
  (define separator (ai-chat--by-mode (setting 'response-separator)))
  (define empty? #t)
  (define part 0)                       ; how many texts there were, between which the model used tools
  (define open? #f)                     ; in a piece: the text of a round, or the comment of a tool
  (define text "")                      ; the text of this round
  (define shown "")                     ; what the buffer has of this piece
  (define last #f)                      ; where the text before end begins that was written last
  (define (taken-back?) (and last (= (marker-position last) (here))))
  (define (write! from text role)
    (unless (and (= from (here)) (string-null? text))
      (when last (set-marker last #f))
      (set! last (and (not (string-null? text)) (copy-marker from))))
    (replace-region from end text #t)
    (set-marker end (+ from (string-length text)))
    (when (and role (not marked?)) (put-text-property from end 'ai-role role)))
  ;; Make this piece NEW, and change only what differs. What you wrote at its end meanwhile stays.
  (define (show! new role)
    (let* ((same (string-prefix-length shown new)) (old (substring shown same)) (from (- (here) (string-length old))))
      (write! (if (and (>= from (point-min)) (equal? (buffer-substring from (here)) old)) from (here)) (substring new same) role)
      (set! shown new)))
  (define (begin! comment?)
    (cond (open? #f)
          ((not empty?) (write! (here) (if marked? (ai-chat--new-line "\n\n" (here)) "\n\n") 'assistant))
          (else
           (ai-chat--call-all (setting 'pre-response-hook))
           (let ((turn (assq-ref place 'turn)) (behind (copy-marker end #t)))
             (when turn (ai-chat--mark-turn! (car turn) (cdr turn)))
             (when over
               (unless (equal? (buffer-substring (cadr over) (cddr over)) (car over)) (user-error "The text has changed since: ask again"))
               (delete-region (cadr over) (cddr over)))
             (set-marker end behind)
             (set-marker behind #f))
           (unless over
             (let* ((comment? (or marked? comment?)) (behind (if comment? "\n\n" (if (= (here) (md-bol (here))) separator ""))))
               (write! (here) (if comment? (ai-chat--new-line separator (here)) separator) #f)
               (write! (here) (ai-chat--by-mode (setting 'response-prefix)) #f)
               ;; the next line of the text stays one
               (unless (or (= (here) (point-max)) (eqv? (char-after (here)) #\newline)) (replace-region end end behind #t))))
           (ai-chat--note! answer 'start (copy-marker end))))
    (set! empty? #f)
    (set! open? #t))
  (define (end!) (set! open? #f) (set! text "") (set! shown ""))
  (define (tool! kind attributes body)
    (end!)
    (when (setting 'include-tool-results)
      (begin! #t)
      (show! (ai-chat--write-marker kind attributes body) 'tool)
      (end!)))
  (define (write-response! response)
    (cond ((taken-back?) (ai-chat-cancel answer)) ; by an undo, for example
          ((string? response)
           (set! text (string-append text response))
           (unless open? (set! part (+ part 1)))
           (let* ((filtered (ai-chat-filter text settings)) (attributes (if (= part 1) '() (list (cons 'part (number->string part)))))
                  ;; string-append: a filter that gives no text fails here, before anything is changed
                  (new (if marked? (ai-chat--write-marker 'assistant attributes filtered) (string-append filtered))))
             (begin! #f)
             (show! new 'assistant))
           (ai-chat--call-all (setting 'post-stream-hook)))
          ((pair? response)
           (let* ((event (cdr response)) (id (cons 'id (assq-ref event 'id))) (outcome (assq-ref event 'outcome)))
             (if (eq? (car response) 'tool-call)
                 (tool! 'used (list (cons 'tool (symbol->string (assq-ref event 'name))) id) (assq-ref event 'arguments))
                 (tool! 'result (if (eq? outcome 'ok) (list id) (list (cons 'outcome (symbol->string outcome)) id)) (assq-ref event 'text)))))
          (empty? (when (eq? response #t) (message "The model gave an empty answer")))
          (else
           (let ((start (assq-ref (ai-chat-answer-info answer) 'start)) (stop (copy-marker end))
                 (prefix (ai-chat--by-mode (setting 'prompt-prefix))))
             (ai-chat--note! answer 'end stop)
             (%ai-share-roles)
             (unless (or over (string-null? prefix)) (write! (here) (string-append separator prefix) #f))
             (ai-chat--call-all (setting 'post-response-functions) (marker-position start) (marker-position stop))))))
  (lambda (response)
    (when (eq? (current-buffer) (ai-chat--answer-buffer answer))
      (undo-together answer (lambda () (write-response! response))))))
;; SEPARATOR without the line ends that stand before AT already, so that what follows begins a line. The comment that ends a
;; turn counts as one of two: a microagent page shows it as an empty line.
(define (ai-chat--new-line separator at)
  (let* ((before (buffer-substring (max (point-min) (- at (string-length separator) 15)) at))
         (text (regexp-replace (regexp "\\n+$") before "")) (ends (- (string-length before) (string-length text)))
         (comment? (and (string-suffix? "<!-- ai:end -->" text) (string-prefix? "\n\n" separator)))
         (have (min (string-length separator) (if comment? (+ ends 1) ends)))
         (rest (if (string-prefix? (make-string have #\newline) separator) (substring separator have) separator)))
    (if (or (> ends 0) (= at (point-min)) (string-suffix? "\n" rest)) rest (string-append rest "\n"))))

;;;; Commands

(define (ai-chat--check-free)
  (cond ((ai-chat--asks) (user-error "The model waits for your yes here: C-c a, then y"))
        ((pair? ai-chat--running) (user-error "The model is still answering here: C-c a, then k, stops it"))))

(define-command (ai-chat #!optional menu)
  "Ask the model: send the region, or else what stands before point. The answer is written behind it while it comes, and your
next turn goes after that. ai-chat-abort stops it. With C-u choose first how to ask."
  (interactive "P")
  (if menu (call-interactively 'ai-chat-menu)
      (begin (ai-chat--check-free)
             (ai-chat-request #f)
             (ai-chat--deselect)
             #f)))

(define-command (ai-chat-abort)
  "Stop the answers for this buffer, or else a sign-in that waits."
  (interactive)
  (cond ((pair? ai-chat--running) (ai-chat--cancel-all))
        ((%ai-cancel-login) (message "Sign-in cancelled"))
        (else (message "No model is answering here"))))

;; The new text for a part of this buffer: (TEXT START END OLD), with two markers.
(defvar-local ai-chat--rewrite #f)

;; REGION, START and END, without the line end behind its last line, which stays whatever the model writes.
(define (ai-chat--without-line-end region)
  (cons (car region) (+ (car region) (string-length (regexp-replace (regexp "\\n+$") (buffer-substring (car region) (cdr region)) "")))))
(define (ai-chat--rewrite-region)
  (let ((region (ai-chat--without-line-end (or (ai-chat--selected) (user-error "Select the text to rewrite")))))
    (ai-chat--check-free)
    (when (buffer-read-only? (current-buffer)) (user-error "This buffer is read-only"))
    (list (copy-marker (car region)) (copy-marker (cdr region) #t) (buffer-substring (car region) (cdr region)))))

(define-command (ai-chat-rewrite region instruction)
  "Have the model write the region anew. ai-review shows the change, and only yes makes it."
  ;; The text is taken before the question: another client may edit the buffer while it is open.
  (interactive (let ((region (ai-chat--rewrite-region)))
                 (list region (completing-read "Rewrite how: " '()))))
  (when (string-null? (string-trim instruction)) (user-error "Type how to rewrite the text"))
  (let ((old (caddr region)) (settings (ai-chat-effective-settings '() '((comment) (topic)))))
    (set! ai-chat--rewrite #f)
    (ai-chat-request (list old "How do you want this text changed?" instruction) ':system 'rewrite ':use-tools #f
                     ':callback
                     (lambda (response info)
                       (when (string? response)
                         (let ((new (regexp-replace (regexp "\\n+$") (ai-chat-filter response settings) "")))
                           (cond ((string-null? new) (message "The model gave an empty answer"))
                                 ((equal? new old) (message "The model gave the same text"))
                                 (else (set! ai-chat--rewrite (cons new region))
                                       (message "The new text is ready: C-c a, then y, in this buffer")))))))
    (ai-chat--deselect)
    #f))

(define (ai-chat-waiting)
  "What waits for your yes, and ai-review shows: tool, the model wants to use one; rewrite, a new text for this buffer; or
nothing."
  (cond ((ai-chat--asks) 'tool) (ai-chat--rewrite 'rewrite) ((%ai-asks) 'tool) (else 'nothing)))
(define-command (ai-review)
  "Show what waits for your yes, what the model wants to do with a tool or the new text it wrote for this buffer, and ask."
  (interactive)
  (case (ai-chat-waiting)
    ((tool) (%ai-review-tool (or (ai-chat--asks) (%ai-asks))))
    ((rewrite) (ai-chat--review-rewrite))
    (else (user-error "Nothing waits for your yes here"))))
(define (ai-chat--review-rewrite)
  (let* ((rewrite ai-chat--rewrite) (new (car rewrite)) (start (cadr rewrite)) (end (caddr rewrite)) (old (cadddr rewrite))
         (buffer (current-buffer)))
    (define (check)
      (unless (equal? (buffer-substring start end) old)
        (set! ai-chat--rewrite #f)
        (user-error "The text has changed since: ask for the rewrite again")))
    (check)
    (let ((answer (%ai-review "Make this change? (y or n; C-v/M-v scroll) "
                              (%ai-rewrite-diff (buffer-name) old new (line-number-at-pos (marker-position start) #t)))))
      (with-current-buffer buffer
        (set! ai-chat--rewrite rewrite)
        (when (member answer '("y" "yes"))
          (check)
          (let ((from (marker-position start)))
            (replace-region from end new #t)
            (ai-chat--call-all (ai-chat-setting 'post-response-functions) from (+ from (string-length new)))))
        (set! ai-chat--rewrite #f)))))

(define-command (ai-login choice)
  "Sign in to a provider of models, or use an account made since."
  (interactive (list (completing-read "Sign in to: " (%pi-logins) #f #t))) (:where 'server)
  (let ((name (%ai-login choice))) (when name (ai-login--done name))))
;; Ask the provider NAME from now on, which you have signed in to.
(define (ai-login--done name)
  (set-default 'ai-chat-backend name)
  (set-default 'ai-chat-model #f)
  (message "Signed in. C-c i asks ~a" (ai-chat-model-label (cons name (assq-ref (ai-backend-info name) 'model)))))

(for-each set-command-cooperative! '(ai-chat ai-login ai-chat-rewrite ai-review))

;;;; Kept in the file

(define (ai-chat--state-line)
  (let ((at (buffer-find-string "<!-- ai:state " (point-max) (point-min))))
    (and at (= at (md-bol at)) (string-null? (string-trim (buffer-substring (md-eol at) (point-max)))) (ai-chat--markdown?) at)))
(define (ai-chat--save-state)
  (when (and (ai-chat--markdown?) (ai-chat-setting 'save-state))
    (ai-chat--call-all (ai-chat-setting 'save-state-hook))
    (%ai-take-roles)
    (let* ((old (ai-chat--state-line))
           (end (if old (- old 1) (point-max)))
           (answers (map (lambda (range) (string-append (number->string (car range)) "-" (number->string (cadr range))))
                         (filter (lambda (range) (eq? (caddr range) 'assistant)) (text-property-ranges 'ai-role (point-min) end))))
           (settings (filter-map (lambda (row)
                                   (let ((value (and (memq 'comment row) (not (eq? (car row) 'preset)) (ai-chat--get (car row) 'buffer))))
                                     (and value (or (string? (car value)) (not (or (procedure? (car value)) (pair? (car value)))))
                                          (cons (car row) (ai-chat-write-value (car value))))))
                                 ai-chat-settings))
           (preset (if ai-chat--saved-preset (list (cons 'preset (symbol->string ai-chat--saved-preset))) '()))
           (line (ai-chat--write-marker 'state (append (if (null? answers) '() (list (cons 'answers (string-join answers " ")))) preset settings) "")))
      (unless (and old (equal? (string-trim (buffer-substring old (point-max))) line))
        (replace-region end (point-max) (string-append (if (or old (equal? (char-before end) #\newline)) "" "\n") (if old "\n" "") line "\n") #t)))))
(define (ai-chat--restore-state)
  (let* ((at (ai-chat--state-line)) (line (and at (regexp-match ai-chat--comment-line (buffer-substring at (md-eol at))))))
    (when line
      (for-each
       (lambda (entry)
         (if (eq? (car entry) 'answers)
             (for-each (lambda (range)
                         (let ((ends (map string->number (string-split range "-"))))
                           (when (and (= (length ends) 2) (every integer? ends) (<= (point-min) (car ends) (cadr ends) at))
                             (put-text-property (car ends) (cadr ends) 'ai-role 'assistant))))
                       (string-split (cdr entry) " "))
             (for-each (lambda (setting)
                         (if (eq? (car setting) 'preset) (set! ai-chat--saved-preset (cdr setting))
                             (ai-chat-set-setting! (car setting) (cdr setting) 'buffer)))
                       (ai-chat--comment-settings (list entry) (lambda (at why) (message "~a" why))))))
       (ai-chat--attributes (caddr line))))))
;; Last, since the places of the answers are those of the text that is written.
(add-hook! 'before-save-hook 'ai-chat--save-state #t)
(add-hook! 'find-file-hook 'ai-chat--restore-state)
;; A new buffer has become one that other windows can open.
(add-hook! 'after-save-hook '%ai-share-roles)

;;;; Keys

(when (bound? 'evil-insert-state-map)
  (evil-define-key '(normal visual) 'global
    "SPC g j" 'ai-chat "SPC g l" 'ai-chat-menu "SPC g k" 'ai-chat-abort "SPC g r" 'ai-chat-rewrite)
  (define-key evil-insert-state-map "C-c i" 'ai-chat)
  (global-set-key "C-c a" 'ai-chat-menu)
  (global-set-key "C-c i" 'ai-chat)
  (define-key markdown-mode-map "C-c RET" 'ai-chat)
  (define-key markdown-mode-map "C-c C-k" 'ai-chat-abort))

(provide 'ai-chat)
;;; ai-chat.scm ends here
