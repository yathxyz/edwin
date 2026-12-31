;;; ai-chat-settings.scm --- What a request to a model is made with  -*- scheme -*-
;;
;; Each setting is a variable, ai-chat-NAME. set! it for every buffer, setq-local it for one, give it to
;; ai-chat-request or to ai-chat-set-setting! for one request, or put several under a name with
;; ai-chat-make-preset. All of it lives in the frame that shows the buffer.

;; ai-chat-backend and ai-chat-model are made with the backends (src/ai.ts).
(defvar ai-chat-preset #f "Name of the preset in use. Choose one with ai-chat-apply-preset.")
(defvar ai-chat-system 'default
  "What the model is told before the conversation: a text, the name of one in ai-chat-directives, a procedure that gives
the text when a request is sent, a list of the text and turns of yours and of the model in turn, or #f for nothing.")
(defvar ai-chat-directives
  '((default . "You are an assistant inside a text editor. Answer briefly and to the point.")
    (programming . "You are a careful programmer. Give code alone, without explanation or a fence around it, unless asked.")
    (writing . "You are an editor of prose. Keep the voice of the author. Give the text alone, without comment.")
    (rewrite . "Change the user's text as they ask. Give the new text alone, without comment or a fence around it, and keep its indentation."))
  "Texts for ai-chat-system by name. ai-chat-rewrite uses the one named rewrite.")
(defvar ai-chat-temperature #f "How freely the model writes, 0 to 2, or #f for its own default.")
(defvar ai-chat-max-tokens #f "The most tokens of one answer, or #f for no limit of yours.")
(defvar ai-chat-effort #f "How much a reasoning model thinks, a word it knows such as \"low\" or \"high\", or #f for its own default.")
(defvar ai-chat-stream #t "Write the answer while it comes. #f waits for all of it.")
(defvar ai-chat-tools '() "Names of the tools a model may use, each made with ai-make-tool.")
(defvar ai-chat-use-tools #t "#f keeps ai-chat-tools from the model.")
(defvar ai-chat-confirm-tools 'auto "auto asks before a tool that writes or runs something, #t before every tool, #f never.")
(defvar ai-chat-tool-buffers '()
  "Names of further buffers the buffer tools may use, or all for every buffer. They may always use the buffer you send
from and those in ai-chat-context.")
(defvar ai-chat-include-tool-results #f "Write the tools the model used, and what they gave, into the buffer with the answer.")
(defvar ai-chat-context '()
  "What is sent beside the conversation: names of files, buffers, and lists (BUFFER START END) with two markers.
See ai-chat-add-context.")
(defvar ai-chat-use-context 'system "Send ai-chat-context with the system text (system), with your last turn (user), or not (#f).")
(defvar ai-chat-num-messages #f "How many of your last turns, with their answers, are sent. #f sends all.")
(defvar ai-chat-track-response #t "Send earlier answers as the model's own turns. #f sends all text as yours.")
(defvar ai-chat-prompt-prefix ""
  "Text written after an answer for your next turn, and left out of what is sent. A string, or an alist from major modes to strings.")
(defvar ai-chat-response-prefix ""
  "Text written before an answer, and left out of what is sent. A string, or an alist from major modes to strings.")
(defvar ai-chat-response-separator "\n\n"
  "Text between your turn and the answer. A string, or an alist from major modes to strings.")
(defvar ai-chat-mark-turns #f
  "#t puts each turn between comments in a Markdown buffer. A conversation that has such comments goes on with them anyway.")
(defvar ai-chat-save-state #f
  "#t keeps the answers and the settings of a Markdown buffer in a comment at the end of its file.")
(defvar ai-chat-prompt-transform-functions '()
  "Procedures (messages settings) that give the messages to send instead. SETTINGS is an alist of every setting of this
request; set-cdr! on an entry changes it for this request.")
(defvar ai-chat-response-filter-functions '()
  "Procedures that take the text of an answer and give the text to write. While an answer comes they are called again and
again with all of it so far.")
(defvar ai-chat-pre-response-hook '() "Procedures run in the buffer right before an answer is written there.")
(defvar ai-chat-post-stream-hook '() "Procedures run in the buffer each time a piece of an answer was written.")
(defvar ai-chat-post-response-functions '() "Procedures (start end) run in the buffer when an answer was written there.")
(defvar ai-chat-save-state-hook '() "Procedures run in the buffer before ai-chat-save-state writes its comment.")

(defvar ai-chat-settings
  '((preset preset comment)
    (backend backend comment) (model model comment)
    (system system comment) (directives directives)
    (temperature (number 0 2) comment) (max-tokens (integer 1) comment) (effort string comment)
    (stream flag comment)
    (use-tools flag comment) (tools tools) (confirm-tools (choice auto #t #f)) (tool-buffers buffers)
    (include-tool-results flag comment)
    (context context) (use-context (choice system user #f) comment)
    (num-messages (integer 1) comment) (track-response flag)
    (prompt-prefix string) (response-prefix string) (response-separator string)
    (mark-turns flag) (save-state flag)
    (prompt-transform-functions functions) (response-filter-functions functions)
    (pre-response-hook functions) (post-stream-hook functions) (post-response-functions functions)
    (save-state-hook functions))
  "Every setting as (NAME KIND), and comment when a comment in a document may set it. KIND says what the value is: flag (#t
or #f), string, (number LOW HIGH), (integer LOW), (choice VALUE ...), functions, or the name of what it lists.")

(define (ai-chat--setting-row name)
  (or (assq name ai-chat-settings) (user-error "There is no AI chat setting called ~a" name)))
(define (ai-chat-setting-kind name)
  "The kind of value the setting NAME has. See ai-chat-settings."
  (cadr (ai-chat--setting-row name)))

;; What changes a buffer or asks from it is evaluated in its window, see eval-expression.
(for-each (lambda (name) (put name 'in-frame #t))
          '(ai-chat-set-setting! ai-chat-unset-setting! ai-chat-apply-preset ai-chat-remove-preset ai-chat-setting ai-chat-effective-settings
                                 ai-chat-context-add ai-chat-context-remove ai-chat-add-context ai-chat-request ai-chat ai-chat-info ai-chat-state))

;;;; One setting at a time

;; What is set for the next request from this buffer, an alist.
(defvar-local ai-chat--next '())
;; What the preset of a scope replaced: rows (NAME NEW OLD), OLD a list of the value or #f.
(defvar ai-chat-preset-undo '())
;; The preset that the state comment named when the file was opened.
(defvar-local ai-chat--saved-preset #f)

(define (ai-chat--variable name) (symbol-append 'ai-chat- name))
;; A list of the value NAME has in SCOPE itself, or #f.
(define (ai-chat--get name scope)
  (case scope
    ((request) (let ((entry (assq name ai-chat--next))) (and entry (list (cdr entry)))))
    ((buffer) (let ((v (ai-chat--variable name)))
                (and (local-variable-p v)
                     (let ((value (buffer-local-value v (current-buffer))))
                       ;; #t in a list of functions stands for those of all buffers, as in other hooks.
                       (list (if (and (pair? value) (memq #t value))
                                 (append-map (lambda (f) (if (eq? f #t) (default-value v) (list f))) value)
                                 value))))))
    ((global) (list (default-value (ai-chat--variable name))))
    (else (user-error "A setting is for the request, the buffer or global, not ~a" scope))))
(define (ai-chat--drop! name scope)
  (case scope
    ((request) (set! ai-chat--next (remove (lambda (entry) (eq? (car entry) name)) ai-chat--next)))
    ((buffer) (kill-local-variable (ai-chat--variable name)))
    (else (set-default (ai-chat--variable name) #f))))
(define (ai-chat--put! name value scope)
  (case scope
    ((request) (ai-chat--drop! name scope) (set! ai-chat--next (cons (cons name value) ai-chat--next)))
    ((buffer) (%set-local! (ai-chat--variable name) value))
    (else (set-default (ai-chat--variable name) value))))

(define (ai-chat-setting name)
  "The value of the setting NAME for the next request from the current buffer, comments in its text aside."
  (ai-chat--setting-row name)
  (car (any (lambda (scope) (ai-chat--get name scope)) '(request buffer global))))
(define (ai-chat-set-setting! name value scope)
  "Give the setting NAME a VALUE for the next request from this buffer, for this buffer, or for all of them. SCOPE is
request, buffer or global."
  (ai-chat--setting-row name)
  (if (eq? name 'preset)
      (if value (ai-chat-apply-preset value scope) (ai-chat-remove-preset scope))
      (ai-chat--put! name value scope)))
(define (ai-chat-unset-setting! name scope)
  "Take back what ai-chat-set-setting! gave NAME for the request or the buffer."
  (ai-chat--setting-row name)
  (if (eq? name 'preset) (ai-chat-remove-preset scope) (ai-chat--drop! name scope)))

(define (ai-chat-read-value name text)
  "A list of the value that TEXT writes for the setting NAME, or #f when it writes none."
  (let* ((kind (ai-chat-setting-kind name)) (symbol (string->symbol text)) (number (string->number text))
         (known? (lambda (alist) (and (assq symbol alist) (list symbol)))))
    (define (choice values)
      (cond ((assoc text '(("yes" . #t) ("no" . #f))) => (lambda (said) (and (memv (cdr said) values) (list (cdr said)))))
            (else (and (memq symbol values) (list symbol)))))
    (case (if (pair? kind) (car kind) kind)
      ((flag) (choice '(#t #f)))
      ((choice) (choice (cdr kind)))
      ((number) (and number (real? number) (<= (cadr kind) number (caddr kind)) (list number)))
      ((integer) (and number (integer? number) (>= number (cadr kind)) (list number)))
      ((preset) (known? ai-chat-presets))
      ((system) (or (known? (ai-chat-setting 'directives)) (list text)))
      (else (list text)))))
(define (ai-chat-write-value value)
  "The text of VALUE that ai-chat-read-value reads."
  (cond ((eq? value #t) "yes") ((not value) "no") ((symbol? value) (symbol->string value))
        ((number? value) (number->string value)) (else value)))

;;;; Several under a name

(defvar ai-chat-presets '() "The presets as (NAME (KEY . VALUE) ...). Make one with ai-chat-make-preset.")

;; The keys and values of a list of arguments, as an alist. Every key is a setting or one of MORE.
(define (ai-chat--options arguments more who)
  (let loop ((rest arguments) (options '()))
    (cond ((null? rest) (reverse options))
          ((or (not (keyword? (car rest))) (null? (cdr rest))) (user-error "~a: expected names such as :model, each with a value" who))
          (else
           (let ((name (string->symbol (substring (symbol->string (car rest)) 1))))
             (unless (or (memq name more) (assq name ai-chat-settings)) (user-error "~a: there is no setting ~a" who (car rest)))
             (loop (cddr rest) (cons (cons name (cadr rest)) options)))))))

(define (ai-chat-make-preset name . options)
  "Keep settings under NAME: (ai-chat-make-preset 'prose :description \"For stories\" :model \"large\" :temperature 1).
OPTIONS may give any setting of ai-chat-settings, and
 :description  one line for the menu
 :parents      a preset, or a list of them, whose settings come first
 :pre, :post   procedures run before and after ai-chat-apply-preset sets it
A value (:append X) or (:prepend X) adds to the text or list that is set already, and (:function F) is what F makes of it.
When a comment names the preset, the procedures run as you send, and its :confirm-tools counts only where it asks more often."
  (let ((name (if (string? name) (string->symbol name) name)))
    (set! ai-chat-presets
          (append (remove (lambda (preset) (eq? (car preset) name)) ai-chat-presets)
                  (list (cons name (ai-chat--options options '(description parents pre post) "ai-chat-make-preset")))))
    name))

;; The preset NAME after those it builds on, each as in ai-chat-presets.
(define (ai-chat--preset-line name)
  (let* ((preset (or (assq name ai-chat-presets) (user-error "There is no preset called ~a" name)))
         (parents (assq-ref (cdr preset) 'parents '())))
    (append (append-map ai-chat--preset-line (if (list? parents) parents (list parents))) (list preset))))
(define (ai-chat--preset-run line key)
  (for-each (lambda (preset) (let ((run (assq-ref (cdr preset) key))) (when run (run)))) line))

;; What VALUE of a preset makes of OLD, the value that NAME has. Unless RUN? a procedure is not asked, and OLD stays.
(define (ai-chat--preset-value name value old run?)
  (if (and (pair? value) (memq (car value) '(:append :prepend :function)))
      (let ((given (cadr value)))
        (case (car value)
          ((:append) (if (string? given) (string-append (ai-chat--text-of old) given) (append (or old '()) given)))
          ((:prepend) (if (string? given) (string-append given (ai-chat--text-of old)) (append given (or old '()))))
          (else (if run? (given old) old))))
      value))
(define (ai-chat--text-of value)
  (cond ((string? value) value) ((not value) "") (else (car (ai-chat--system-parts value)))))

;; The settings of LINE as an alist, a later preset over an earlier one. RUN? is as for ai-chat--preset-value.
(define (ai-chat--preset-settings line #!optional run?)
  (fold (lambda (entry settings)
          (let* ((name (car entry)) (now (assq name settings)))
            (if (memq name '(description parents pre post)) settings
                (cons (cons name (ai-chat--preset-value name (cdr entry) (if now (cdr now) (ai-chat-setting name)) run?))
                      (remove (lambda (e) (eq? (car e) name)) settings)))))
        '() (append-map cdr line)))

(define (ai-chat-apply-preset name #!optional scope)
  "Set what the preset NAME sets: for all buffers, or in SCOPE (request, buffer or global). The preset that was in use there is
taken back first. What you set afterwards counts more."
  (let ((scope (or scope 'global)) (line (ai-chat--preset-line name)))
    (ai-chat-remove-preset scope)
    (ai-chat--preset-run line 'pre)
    (let ((settings (ai-chat--preset-settings line #t)))
      (ai-chat--put! 'preset-undo (map (lambda (entry) (list (car entry) (cdr entry) (ai-chat--get (car entry) scope))) settings) scope)
      (for-each (lambda (entry) (ai-chat--put! (car entry) (cdr entry) scope)) settings)
      (ai-chat--put! 'preset name scope))
    (ai-chat--preset-run line 'post)
    name))

(define (ai-chat-remove-preset #!optional scope)
  "Take back what the preset in use in SCOPE (global when left out) has set. What was changed since stays."
  (let* ((scope (or scope 'global)) (undo (ai-chat--get 'preset-undo scope)))
    (for-each (lambda (row)
                (let ((name (car row)) (new (cadr row)) (old (caddr row)))
                  (when (equal? (ai-chat--get name scope) (list new))
                    (if old (ai-chat--put! name (car old) scope) (ai-chat--drop! name scope)))))
              (or (and undo (car undo)) '()))
    (when (eq? scope 'buffer) (set! ai-chat--saved-preset #f))
    (ai-chat--drop! 'preset-undo scope)
    (ai-chat--drop! 'preset scope)))

;; SETTINGS of one request with those of the preset they name under them. Its procedures run only when the request is SENT?.
(define (ai-chat--with-preset settings sent?)
  (let ((name (assq-ref settings 'preset)))
    (if (not name) settings
        (let ((line (ai-chat--preset-line name)))
          (when sent? (ai-chat--preset-run line 'pre))
          (let ((all (append settings (ai-chat--preset-settings line sent?))))
            (when sent? (ai-chat--preset-run line 'post))
            all)))))
;; SETTINGS of a document without a confirm-tools that asks no more often than LAYERS do without them.
(define (ai-chat--no-looser settings layers)
  (define (strictness layer) (length (or (memv (assq-ref layer 'confirm-tools) '(#t auto #f)) '())))
  (if (and (assq 'confirm-tools settings)
           (<= (strictness settings) (strictness (find (lambda (layer) (assq 'confirm-tools layer)) layers))))
      (remove (lambda (entry) (eq? (car entry) 'confirm-tools)) settings)
      settings))

;; Every setting of a request, as a new alist. LAYERS are alists, the strongest first. A model goes with the backend it was
;; set for: one from a weaker layer than the backend is left out.
(define (ai-chat--merge layers)
  (define (layer name) (find-tail (lambda (layer) (assq name layer)) layers))
  (let ((settings (map (lambda (row) (cons (car row) (cdr (assq (car row) (car (layer (car row))))))) ai-chat-settings)))
    (when (< (length (layer 'model)) (length (layer 'backend))) (set-cdr! (assq 'model settings) #f))
    settings))
;; The settings that the current buffer, or every buffer, has.
(define (ai-chat--layer scope)
  (filter-map (lambda (row) (let ((value (ai-chat--get (car row) scope))) (and value (cons (car row) (car value))))) ai-chat-settings))

;;;; The system text

;; The parts of a system setting: a text or #f, and any turns that follow it.
(define (ai-chat--system-parts value #!optional directives)
  (cond ((or (not value) (string? value)) (list value))
        ((symbol? value)
         (ai-chat--system-parts (cdr (or (assq value (or directives (ai-chat-setting 'directives)))
                                         (user-error "There is no text called ~a in ai-chat-directives" value)))
                                directives))
        ((procedure? value) (ai-chat--system-parts (value) directives))
        (else value)))

;;;; Context

;; The entries whose buffer still exists.
(define (ai-chat--context entries)
  (filter (lambda (entry) (or (string? entry) (memq (if (pair? entry) (car entry) entry) (buffer-list)))) entries))
(define (ai-chat-context-label entry)
  "How the menu and the model call ENTRY of ai-chat-context."
  (cond ((string? entry) entry)
        ((pair? entry)
         (with-current-buffer (car entry)
           (string-append (buffer-name) ", lines " (number->string (line-number-at-pos (marker-position (cadr entry)) #t))
                          " to " (number->string (line-number-at-pos (max (marker-position (cadr entry)) (- (marker-position (caddr entry)) 1)) #t)))))
        (else (buffer-name entry))))
(define (ai-chat--context-text entry)
  (if (not (pair? entry)) (with-current-buffer entry (buffer-string))
      (with-current-buffer (car entry)
        (let ((shown (and (buffer-narrowed?) (cons (point-min) (point-max)))))
          (when shown (widen))
          (let ((text (buffer-substring (cadr entry) (caddr entry))))
            (when shown (narrow-to-region (car shown) (cdr shown)))
            text)))))
(define (ai-chat-context-string pieces)
  "The text for the model from PIECES, a list of (LABEL . TEXT). Define it anew to put context in other words."
  (string-join
   (cons "The user gives you this to work with:"
         (map (lambda (piece) (let ((fence (ai-chat-fence (cdr piece)))) (string-append (car piece) ":\n" fence "\n" (cdr piece) "\n" fence)))
              pieces))
   "\n\n"))
(define (ai-chat-fence text)
  "A Markdown fence longer than any in TEXT."
  (let loop ((fence "```"))
    (if (string-search-forward fence text 0) (loop (string-append fence "`")) fence)))

(define (ai-chat--same-entry? a b)
  (if (and (pair? a) (pair? b))
      (and (eq? (car a) (car b)) (= (marker-position (cadr a)) (marker-position (cadr b)))
           (= (marker-position (caddr a)) (marker-position (caddr b))))
      (equal? a b)))
(define (ai-chat-context-add entry)
  "Add ENTRY to ai-chat-context, in this buffer alone when it has a context of its own. See ai-chat-context."
  (set! ai-chat-context (append (ai-chat--context ai-chat-context) (list entry))))
(define (ai-chat-context-remove entry)
  "Take ENTRY out of ai-chat-context. #f when it was not there."
  (let ((left (remove (lambda (other) (ai-chat--same-entry? entry other)) ai-chat-context)))
    (and (< (length left) (length ai-chat-context)) (begin (set! ai-chat-context left) #t))))

(define (ai-chat-context-entry)
  "The region as an entry of ai-chat-context, or else this buffer."
  (let ((region (ai-chat--selected)))
    (if region (list (current-buffer) (copy-marker (car region)) (copy-marker (cdr region) #t)) (current-buffer))))
(define-command (ai-chat-add-context #!optional file)
  "Send the region along with every request, or else this buffer, or with C-u a file. A second time takes it out again."
  (interactive (list (and current-prefix-arg (read-file-name "Send which file along: "))))
  (let* ((region (and (not file) (ai-chat--selected)))
         (inside (and (not file) (not region)
                      (find (lambda (entry) (and (pair? entry) (eq? (car entry) (current-buffer)) (<= (marker-position (cadr entry)) (point) (marker-position (caddr entry)))))
                            ai-chat-context)))
         (entry (or file inside (ai-chat-context-entry)))
         (label (ai-chat-context-label entry)))
    (when region (ai-chat--deselect))
    (if (ai-chat-context-remove entry) (message "~a is no longer sent along" label)
        (begin (ai-chat-context-add entry) (message "~a is sent along from now on" label)))))
(set-command-cooperative! 'ai-chat-add-context)

(provide 'ai-chat-settings)
;;; ai-chat-settings.scm ends here
