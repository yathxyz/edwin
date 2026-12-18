;;; ai-commands.scm --- the plain chat and browser gptel commands
;;; The host keeps the request: keys, endpoints, the stream, its review and its cancellation. This file loads
;;; after the native startup snapshot is restored; gptel-send and gptel-abort stay in ai.scm, before gptel.scm.

;;; What gptel-send sends.  The host calls these once per send with text it took from the buffer, checks
;;; what they return and builds the request; its review shows that request and nothing else is sent.

(define gptel--you-rx (regexp "^## You[ \\t]*$" ""))
(define gptel--assistant-rx (regexp "^## Assistant(?: — .+)?[ \\t]*$" ""))
(define gptel--fence-rx (regexp "^ {0,3}(`{3,}|~{3,})(.*)$" ""))
(define (gptel--chat-role line)
  (cond ((regexp-match gptel--you-rx line) 'user)
        ((regexp-match gptel--assistant-rx line) 'assistant)
        (else #f)))
;; The fence open after LINE, given the fence OPEN before it (#f outside one): CommonMark's backtick and
;; tilde fences, indented at most three spaces; a backtick fence's info string has no backtick.
(define (gptel--next-fence line open)
  (let ((m (regexp-match gptel--fence-rx line)))
    (cond ((not m) open)
          (open (if (and (string-prefix? open (cadr m)) (string-null? (string-trim (caddr m)))) #f open))
          ((or (not (char=? (string-ref (cadr m) 0) #\`)) (not (string-search-forward "`" (caddr m) 0))) (cadr m))
          (else #f))))

(define (gptel-note-turns text)
  "The turns of the chat note TEXT, oldest first, as a list of (ROLE . CONTENT).
A turn starts at a \"## You\" (ROLE user) or \"## Assistant\" or \"## Assistant — LABEL\" (ROLE assistant)
heading outside a code fence; CONTENT is the trimmed text up to the next one. Text before the first heading
and empty turns are left out. The host refuses any other ROLE, a CONTENT that is not a nonempty string, more
turns than TEXT has lines and more text than TEXT has."
  (define (close role body turns)
    (let ((content (and role (string-trim (string-join (reverse body) "\n")))))
      (if (and content (not (string-null? content))) (cons (cons role content) turns) turns)))
  (let loop ((lines (string-split text #\newline)) (fence #f) (role #f) (body '()) (turns '()))
    (if (null? lines)
        (reverse (close role body turns))
        (let* ((line (car lines))
               (heading (and (not fence) (gptel--chat-role line))))
          (if heading
              (loop (cdr lines) fence heading '() (close role body turns))
              (loop (cdr lines) (gptel--next-fence line fence) role (if role (cons line body) body) turns))))))

(define gptel--wordish-rx (regexp "[\\p{L}\\p{N}_.,;:!?'\"-]" "u"))
(define (gptel-prompt-bounds text point region)
  "Where the one-shot prompt in TEXT lies, as (START . END), offsets from 0; the answer goes at END. TEXT is
the buffer up to the end of the region, or else of point's line; REGION is the active region as (START . END),
or #f. With a region, the region. Otherwise the prompt ends at the end of the word at POINT, as
gptel--at-word-end does (under Evil's normal state the cursor character is after point and belongs to the
prompt), and is at most its last 8000 characters. The host refuses a range outside the region, or, without
one, ending before POINT or past its line, or over 8000."
  (or region
      (let loop ((end point))
        (if (and (< end (string-length text))
                 (regexp-match-index gptel--wordish-rx (string (string-ref text end))))
            (loop (+ end 1))
            (cons (max 0 (- end 8000)) end)))))

(define (gptel--insert-state)
  (when (and evil-state (not (eq? evil-state 'insert))) (evil-insert-state)))

(define-command (gptel-rewrite start end instruction #!optional target)
  "Ask the model to rewrite the region per INSTRUCTION; the result replaces it after confirmation."
  (interactive (let ((t (%gptel-page-rewrite-target)))
                 (list (vector-ref t 1) (vector-ref t 2) (read-minibuffer-string "Rewrite instruction: " "" #f #t) (vector-ref t 0))))
  (%gptel-page-rewrite (if (default-object? target) #f target) start end instruction))

(define-command (gptel)
  "Open the *gptel* Markdown chat buffer (not file-backed)."
  (interactive)
  (let ((b (get-buffer-create "*gptel*")))
    (set-major-mode! 'markdown-mode b)
    (with-current-buffer b
      (when (= (buffer-size) 0)
        (insert "## You\n\n")
        (set-buffer-modified-p #f)))
    (set-window-buffer (selected-window) b)
    (with-current-buffer b (goto-char (point-max)) (gptel--insert-state))
    #f))

;; Saved chats: TIMESTAMP-SLUG.md under gptel-chat-directory, the stamp local time and the date UTC.
(define (gptel--slug topic)
  (let* ((plain (regexp-replace (regexp "[\\u0300-\\u036f]") (%notes-nfkd (string-downcase topic)) ""))
         (slug (regexp-replace (regexp "^_+|_+$") (regexp-replace (regexp "[^a-z0-9]+") plain "_") "")))
    (if (string=? slug "") "chat" slug)))
(define (gptel--digits fields from to)
  (apply string-append
         (map (lambda (i) (let ((n (number->string (vector-ref fields i))))
                            (if (< (string-length n) 2) (string-append "0" n) n)))
              (iota (- to from) from))))
(define (gptel--show-note b)
  (when b
    (with-current-buffer b (goto-char (point-max)) (gptel--insert-state)))
  b)
(define-command (gptel-chat topic)
  "Start a saved assistant chat about TOPIC in roam/chats/."
  (interactive (list (read-minibuffer-string "Chat topic: " "" #f #t)))
  (let ((topic (string-trim (regexp-replace (regexp "[\\r\\n]+") topic " "))))
    (when (string=? topic "") (user-error "No topic given"))
    (let ((local (decode-wall-time (current-time) 'local)))
      (gptel--show-note
       (%gptel-new-chat (string-append gptel-chat-directory (number->string (vector-ref local 0)) (gptel--digits local 1 6)
                                       "-" (gptel--slug topic) ".md")
                        topic)))))
(define-command (gptel-chat-open file)
  "Open a saved Markdown chat by title."
  (interactive (let ((files (map (lambda (f) (cons (string-append (vector-ref f 1) "  (" (vector-ref f 0) ")") (vector-ref f 0)))
                                 (%gptel-chat-files))))
                 (when (null? files) (user-error "No saved chats yet (gptel-chat starts one)"))
                 (list (cdr (assoc (completing-read "Chat: " (map car files) #f #t #f '((kind . "gptel-chat")))
                                   files)))))
  (%gptel-visit-note file))
(define-command (gptel-edit-memory)
  "Visit the assistant memory file."
  (interactive)
  (%gptel-visit-memory))

;; Plain chats live with the editor owner (native Edwin or edwind); a frame holds view handles only.
(define-command (ai-chat topic)
  "Start a plain, log-backed chat."
  (interactive (begin (%ai-chat-ready) (list (read-minibuffer-string "AI chat topic: " "" #f #t))))
  (%ai-chat-show 'new topic (selected-window))
  #f)
;; Every listed chat as #(VIEW LABEL), out of one listing of at most 1024, a page of 64 at a time.
(define (ai-chat--views)
  (let ((listing (%ai-chat-listing)))
    (let loop ((acc '()))
      (let ((records (%ai-chat-views listing (length acc) 64)))
        (if (null? records) acc (loop (append acc records)))))))
(define-command (ai-chat-open #!optional view)
  "Reopen a plain chat without changing its history."
  (interactive)
  (let ((view (if (default-object? view)
                  (let ((records (ai-chat--views)))
                    (when (null? records) (user-error "No AI chats; use M-x ai-chat or import one"))
                    (let ((input (completing-read "AI chat: " (map (lambda (r) (vector-ref r 1)) records) #f #t #f
                                                  '((kind . "ai-chat")))))
                      (vector-ref (find (lambda (r) (equal? (vector-ref r 1) input)) records) 0)))
                  view)))
    (%ai-chat-show 'reopen view (selected-window))
    #f))
(define-command (ai-chat-import-pi name)
  "Read a saved pi log into a new AI session; it remains available to pi."
  (interactive (begin (%ai-chat-ready) (list (read-minibuffer-string "Saved pi session name: " "" #f #t))))
  (%ai-chat-show 'import-pi name (selected-window))
  #f)
(define-command (ai-chat-export)
  "Open an editable Markdown copy of the finalized AI chat; use write-file to save it."
  (interactive)
  (%ai-chat-export (current-buffer) (selected-window))
  #f)

;; Picks: each choice is a name the host lists; the host checks it again when it is used.
(define-command (gptel-set-preset name)
  "Make NAME the active preset."
  (interactive (list (completing-read "Preset: " (gptel-presets) #f #t #f
                                      (list '(kind . "gptel-preset") '(order . ranked) (cons 'annotate %gptel-preset-description)))))
  (%gptel-preset-description name)
  (set! gptel-preset name)
  (message "gptel preset: ~a" name)
  #f)
(define (gptel--backend-summary name)
  (let* ((info (ai-backend-info name)) (models (assq-ref info 'models)))
    (string-append (symbol->string (assq-ref info 'adapter))
                   (if (null? models) ""
                       (string-append "  " (string-join (list-head models (min 3 (length models))) ", ")
                                      (if (> (length models) 3) ", ..." ""))))))
(define-command (gptel-backend-select name)
  "Use backend NAME for gptel requests."
  (interactive (list (completing-read "Backend: " (gptel-backends) #f #t #f
                                      (list '(kind . "gptel-backend") '(order . ranked) (cons 'annotate gptel--backend-summary)))))
  (unless (member name (gptel-backends)) (user-error "gptel-backend-select: no such backend (gptel-backends lists them)"))
  (when (eq? (assq-ref (ai-backend-info name) 'adapter) 'llama-infill)
    (user-error "Use an inline completion controller for llama-infill"))
  (set! gptel-backend (assq-ref (ai-backend-info name) 'name))
  (set! gptel-model #f)
  (%gptel-backend-announce gptel-backend))
(define (gptel--models)
  (if (member gptel-backend (gptel-backends)) (assq-ref (ai-backend-info gptel-backend) 'models) '()))
(define-command (gptel-model-select name)
  "Use model NAME, one the current backend lists, with it; empty resets to the preset's choice."
  (interactive (list (completing-read (string-append "Model for " gptel-backend ": ") (gptel--models) #f #f #f
                                      '((kind . "gptel-model") (order . ranked)))))
  (let ((name (string-trim name)))
    (unless (or (string=? name "") (member name (gptel--models)))
      (user-error "~a does not list the model ~a" gptel-backend name))
    (set! gptel-model (if (string=? name "") #f name))
    (message (if gptel-model (string-append "gptel model: " name) "gptel model: preset default"))
    #f))
(define-command (gptel-set-effort level)
  "Set the thinking effort for Claude backends."
  (interactive (list (completing-read "Effort (Claude): " '("low" "medium" "high" "none") #f #t #f '((kind . "gptel-effort") (order . ranked)))))
  (unless (member level '("low" "medium" "high" "none")) (user-error "No effort level ~a" level))
  (set! gptel-effort (if (string=? level "none") #f level))
  (message "gptel effort: ~a" level)
  #f)

;; Menus: KEY  LABEL picks a command, run as if called with M-x.
(define gptel--preset-menu
  '(("n" "new assistant chat" gptel-chat) ("o" "open saved chat" gptel-chat-open) ("M" "edit memory" gptel-edit-memory)
    ("p" "set preset" gptel-set-preset) ("b" "select backend" gptel-backend-select) ("m" "select model" gptel-model-select)
    ("k" "set api key" gptel-set-api-key) ("e" "set effort (Claude)" gptel-set-effort)))
(define gptel--menu
  '(("s" "send" gptel-send) ("r" "rewrite region" gptel-rewrite) ("a" "abort" gptel-abort) ("c" "new chat buffer" gptel)
    ("p" "set preset" gptel-set-preset) ("b" "select backend" gptel-backend-select) ("m" "select model" gptel-model-select)
    ("k" "set api key" gptel-set-api-key) ("e" "set effort (Claude)" gptel-set-effort)))
(define (gptel--pick items)
  (let* ((label (lambda (it) (string-append (car it) "  " (cadr it))))
         (title (string-append "gptel [" (format #f "~a" gptel-preset) " | " gptel-backend
                               (if gptel-model (string-append " " gptel-model) "") "]: "))
         (pick (completing-read title (map label items) #f #t #f '((kind . "gptel-menu") (order . ranked))))
         (it (find (lambda (it) (or (equal? (label it) pick) (equal? (car it) pick))) items)))
    (list (and it (caddr it)))))
(define-command (gptel-preset-menu command)
  "Chat, preset, backend, model and key picks (SPC g l)."
  (interactive (gptel--pick gptel--preset-menu))
  (and command (call-interactively command)))
(define-command (gptel-menu command)
  "Send, rewrite, abort and settings (SPC g L)."
  (interactive (gptel--pick gptel--menu))
  (and command (call-interactively command)))

(for-each set-command-cooperative!
          '(gptel-rewrite gptel-chat gptel-chat-open gptel-edit-memory ai-chat ai-chat-open ai-chat-import-pi ai-chat-export
                          gptel-set-preset gptel-backend-select gptel-model-select gptel-set-effort gptel-preset-menu gptel-menu))
