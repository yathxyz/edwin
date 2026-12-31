;;; ai-chat-menu.scm --- The menu of ai-chat: a key for each line, and what counts now beside it  -*- scheme -*-
(require 'ai-chat-conversation)
(require 'ai-chat-screen)

(define (ai-chat-menu--say name . parts) (apply format #f (cadr (assq name (ai-chat-screen-rows 'text))) parts))

;;;; What counts now

(defvar ai-chat-menu-scope 'global
  "What a change in the menu counts for: request, buffer or global. The menu remembers the last one.")
(define (ai-chat-menu-scope-text) (ai-chat-menu--say ai-chat-menu-scope))

(define ai-chat-menu--models #f)        ; what can be asked, as ai-models says when the menu opens, or #f when it could not say

(define (ai-chat-menu-prompt)
  "What Send would send from here: selection, topic, text or nothing."
  (let* ((conversation (ai-chat-conversation)) (start (assq-ref conversation 'start)))
    (cond ((not (and start (< start (assq-ref conversation 'end)))) 'nothing)
          ((ai-chat--selected) 'selection)
          ((and (ai-chat--markdown?) (ai-chat--topic (ai-chat--here))) 'topic)
          (else 'text))))

;; ENTRY of the context, in short.
(define (ai-chat-menu--label entry) (if (string? entry) (file-path-base entry) (ai-chat-context-label entry)))
(define (ai-chat-menu--line text) (string-trim (regexp-replace (regexp "\\s+") text " ")))
(define (ai-chat-menu--words value)
  (cond ((list? value) (string-join (map ai-chat-menu--words value) ", "))
        ((procedure? value) (format #f "~a" value))
        (else (ai-chat-menu--line (ai-chat-write-value value)))))

;; What the menu calls the setting NAME, or its name when it has no line there.
(define (ai-chat-menu--name name)
  (let* ((name (if (eq? name 'backend) 'model name)) (entry (find (lambda (entry) (eq? (list-ref entry 4) name)) (ai-chat-screen-rows 'menu))))
    (if entry (string-downcase (caddr entry)) (symbol->string name))))
(define (ai-chat-menu-preset settings conversation)
  "The preset that counts in SETTINGS, with the names of what it sets where another value counts, or #f. CONVERSATION is as
for ai-chat-effective-settings."
  (let* ((preset (assq-ref settings 'preset)) (source (ai-chat-setting-source 'preset conversation))
         (given (cond ((not preset) '())
                      ((memq source '(request buffer global)) (car (or (ai-chat--get 'preset-undo source) '(()))))
                      (else (map (lambda (entry) (list (car entry) (cdr entry))) (ai-chat--preset-settings (ai-chat--preset-line preset))))))
         (without (filter-map (lambda (row) (and (not (equal? (cadr row) (assq-ref settings (car row)))) (ai-chat-menu--name (car row)))) given)))
    (cond ((not preset) #f)
          ((null? without) (symbol->string preset))
          (else (ai-chat-menu--say 'partly preset (string-join (delete-duplicates without) ", "))))))

;; The model that SETTINGS ask, one of WORDS when it cannot be asked.
(define (ai-chat-menu--model settings words)
  (let* ((models (or ai-chat-menu--models '())) (asked (ai-chat-asked-model settings models)))
    (cond ((not ai-chat-menu--models) (assq-ref words 'unknown))
          ((not (car asked)) (assq-ref words (if (null? models) 'none 'not-chosen)))
          ((not (any (lambda (row) (equal? (assq-ref row 'name) (car asked))) models)) (format #f (assq-ref words 'no-account) (car asked)))
          (else (ai-chat-model-label asked)))))

;; What stands beside the words of ENTRY.
(define (ai-chat-menu--value entry settings conversation)
  (let* ((show (list-ref entry 3)) (words (list-tail entry 5))
         (value (cond ((assq show settings) => cdr) (else ((eval show)))))
         (value (if (eq? show 'context) (map ai-chat-menu--label (ai-chat--context value)) value)))
    (cond ((eq? show 'model) (ai-chat-menu--model settings words))
          ((assoc value words) => cdr)
          ((eq? show 'preset) (ai-chat-menu-preset settings conversation))
          ((eq? show 'system)
           (string-append (if (symbol? value) (string-append (symbol->string value) ": ") "")
                          (ai-chat-menu--line (or (car (ai-chat--system-parts value (assq-ref settings 'directives))) ""))))
          (else (ai-chat-menu--words value)))))

(define (ai-chat-menu--draw columns)
  (let* ((conversation (ai-chat-conversation)) (settings (ai-chat-effective-settings '() conversation))
         (entries (ai-chat-screen-rows 'menu)))
    (define (width column) (+ 2 (apply max (map (lambda (entry) (string-length (column entry))) entries))))
    (define widths (map width (list car cadr caddr)))
    (define (from entry)
      (let ((source (and (assq (list-ref entry 3) settings) (ai-chat-setting-source (list-ref entry 3) conversation))))
        (if (memq source '(#f global)) "" (ai-chat-menu--say 'from (ai-chat-menu--say source)))))
    (define (cut text room) (if (<= (string-length text) room) text (string-append (substring text 0 (max 0 (- room 1))) "…")))
    (define (line entry first?)
      (let ((source (from entry)))
        (list "\n" (cons (string-pad-right (if first? (car entry) "") (car widths)) 'fn)
              (cons (string-pad-right (cadr entry) (cadr widths)) 'wk-key)
              (string-pad-right (caddr entry) (caddr widths))
              ;; An entry that fails says so on its line, and the others are there all the same.
              (cons (cut (if (list-ref entry 3) (guard (e (#t (error-message e))) (ai-chat-menu--value entry settings conversation)) "")
                         (- columns (apply + widths) (string-length source)))
                    'st)
              (cons source 'ca))))
    (cdr (append-map (lambda (group)
                       (let ((lines (filter (lambda (entry) (equal? (car entry) group)) entries)))
                         (append-map (lambda (entry) (line entry (eq? entry (car lines)))) lines)))
                     (delete-duplicates (map car entries))))))

;;;; What the keys do

(define (ai-chat-menu-set! name value)
  "Give the setting NAME a VALUE for what the menu's changes count for, so that it counts here, and all that a preset sets with
it. When it does not, because of a comment for example, give a text that says so."
  (for-each (lambda (stronger)
              (ai-chat-unset-setting! name stronger)
              (when (and value (eq? name 'preset))
                (for-each (lambda (entry) (ai-chat-unset-setting! (car entry) stronger)) (ai-chat--preset-settings (ai-chat--preset-line value)))))
            (case ai-chat-menu-scope ((request) '()) ((buffer) '(request)) (else '(request buffer))))
  (ai-chat-set-setting! name value ai-chat-menu-scope)
  (let* ((conversation (ai-chat-conversation)) (now (assq-ref (ai-chat-effective-settings '() conversation) name)))
    (if (equal? now value) #f
        (ai-chat-menu--say 'kept (ai-chat-menu--words now) (ai-chat-menu--say (ai-chat-setting-source name conversation))))))

(define (ai-chat-menu-next-scope)
  (set! ai-chat-menu-scope (case ai-chat-menu-scope ((request) 'buffer) ((buffer) 'global) (else 'request)))
  #f)

;; Ask with PROMPT for one of ROWS, each (WORDS VALUE NOTE), and give its value. OTHER makes one of a text that is no row.
(define (ai-chat-menu--choose prompt rows #!optional other)
  (let* ((text (completing-read prompt (map car rows) #f (not other) ""
                                `((order . source) (annotate . ,(lambda (words) (ai-chat-menu--line (caddr (assoc words rows))))))))
         (row (assoc text rows)))
    (if row (cadr row) (other text))))

(define (ai-chat-menu--change entry)
  (let* ((name (list-ref entry 4)) (label (caddr entry)) (words (list-tail entry 5)) (kind (ai-chat-setting-kind name))
         (settings (ai-chat-effective-settings)) (now (assq-ref settings name)))
    (define (choose prompt more)
      (ai-chat-menu-set! name
                         (ai-chat-menu--choose prompt (append (map (lambda (pair) (list (cdr pair) (car pair) "")) words) more)
                                               (lambda (text)
                                                 (car (or (ai-chat-read-value name text) (user-error "~a" (ai-chat-menu--say 'wrong label text))))))))
    (define (next values) (ai-chat-menu-set! name (cadr (append (or (memv now values) '(#f)) values))))
    (case (if (pair? kind) (car kind) kind)
      ((model) (ai-chat-menu--change-model label settings))
      ((tools) (ai-chat-menu--change-tools now))
      ((flag) (next '(#t #f)))
      ((choice) (next (cdr kind)))
      ((number integer) (choose (apply ai-chat-menu--say (car kind) label (cdr kind)) '()))
      ((system) (choose (ai-chat-menu--say 'system label)
                        (map (lambda (row) (list (symbol->string (car row)) (car row) (car (ai-chat--system-parts (cdr row)))))
                             (assq-ref settings 'directives))))
      ((preset) (choose (ai-chat-menu--say 'ask label)
                        (map (lambda (row) (list (symbol->string (car row)) (car row) (assq-ref (cdr row) 'description ""))) ai-chat-presets)))
      ((string) (choose (ai-chat-menu--say 'ask label) '()))
      (else (next (map car words))))))

(define (ai-chat-menu--change-model label settings)
  (set! ai-chat-menu--models (ai-models))
  (let* ((now (ai-chat-menu--model settings '((none . "") (not-chosen . "") (no-account . ""))))
         (rows (append-map (lambda (backend)
                             (map (lambda (model)
                                    (let* ((one (cons (assq-ref backend 'name) model)) (words (ai-chat-model-label one)))
                                      (list words one (if (equal? words now) (ai-chat-menu--say 'now) ""))))
                                  (assq-ref backend 'models)))
                           ai-chat-menu--models))
         (choice (ai-chat-menu--choose (ai-chat-menu--say 'ask label) (append rows (list (list (ai-chat-menu--say 'sign-in) 'ai-login ""))))))
    (if (symbol? choice) choice
        (let ((kept (ai-chat-menu-set! 'backend (car choice)))) (or (ai-chat-menu-set! 'model (cdr choice)) kept)))))

(define (ai-chat-menu--change-tools now)
  (let ((tools (ai-tools)))
    (if (null? tools) (ai-chat-menu--say 'no-tools)
        (let ((tool (ai-chat-menu--choose
                     (ai-chat-menu--say 'tool)
                     (map (lambda (tool)
                            (let ((name (assq-ref tool 'name)))
                              (list (symbol->string name) name
                                    (string-append (if (memq name now) (string-append (ai-chat-menu--say 'now) ". ") "") (assq-ref tool 'description)))))
                          tools))))
          (ai-chat-menu-set! 'tools (if (memq tool now) (delete tool now) (append now (list tool))))))))

(define (ai-chat-menu--context) (ai-chat--context (assq-ref (ai-chat-effective-settings) 'context)))
(define (ai-chat-menu--add entry)
  (let ((entries (ai-chat-menu--context)))
    (if (any (lambda (other) (ai-chat--same-entry? entry other)) entries) (ai-chat-menu--say 'there (ai-chat-menu--label entry))
        (or (ai-chat-menu-set! 'context (append entries (list entry))) (ai-chat-menu--say 'added (ai-chat-menu--label entry))))))
(define (ai-chat-menu-add-text)
  (let ((entry (ai-chat-context-entry)))
    (ai-chat--deselect)
    (ai-chat-menu--add entry)))
(define (ai-chat-menu-add-file) (ai-chat-menu--add (read-file-name (ai-chat-menu--say 'file))))
(define (ai-chat-menu-remove)
  (let ((entries (ai-chat-menu--context)))
    (if (null? entries) (ai-chat-menu--say 'empty)
        (let* ((all (ai-chat-menu--say 'everything))
               (entry (ai-chat-menu--choose (ai-chat-menu--say 'remove)
                                            (append (map (lambda (entry) (list (ai-chat-context-label entry) entry "")) entries) (list (list all 'all ""))))))
          (or (ai-chat-menu-set! 'context (if (eq? entry 'all) '() (delete entry entries)))
              (ai-chat-menu--say 'removed (if (eq? entry 'all) all (ai-chat-menu--label entry))))))))

;;;; The menu

;; Do what ENTRY says. Gives the text to show, or the command to close the menu for.
(define (ai-chat-menu--do entry)
  (let ((do (list-ref entry 4)))
    (cond ((assq do ai-chat-settings) (ai-chat-menu--change entry))
          ((commandp do) do)
          (else ((eval do))))))

(define-command (ai-chat-menu)
  "Choose how to ask the model, and ask. Each line has a key, and beside it what counts now. A key changes that and the menu
stays, s sends, q or C-g closes it. The lines are in ai-chat-screen."
  (interactive)
  (define trouble
    (guard (e (#t (set! ai-chat-menu--models #f) (error-message e)))
      (set! ai-chat-menu--models (ai-models))
      #f))
  (define (ask-keys ask)
    (let loop ((note trouble))
      (let* ((keys (ai-chat-menu--say 'keys)) (key (ask (if (string? note) (string-append note "   (" keys ")") keys)))
             (entry (find (lambda (entry) (equal? (cadr entry) key)) (ai-chat-screen-rows 'menu))))
        (cond ((equal? key "C-g") #f)
              (entry (let* ((done (catch-quit (lambda () (guard (e (#t (error-message e))) (ai-chat-menu--do entry))))) (result (and done (car done))))
                       (if (and (symbol? result) (commandp result)) result (loop result))))
              ((member key '("q" "ESC")) #f)
              (else (loop (ai-chat-menu--say 'no-key key)))))))
  (let ((command (call-with-key-menu " *AI chat menu*" ai-chat-menu--draw ask-keys)))
    ;; C-u before Send opened this menu, and says no more to what is chosen in it.
    (when command (set! current-prefix-arg #f) (call-interactively command))))
(set-command-cooperative! 'ai-chat-menu)
(put 'ai-chat-menu 'evil-repeat 'abort)

(provide 'ai-chat-menu)
;;; ai-chat-menu.scm ends here
