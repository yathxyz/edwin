;;; Edwin's Brain command-line client. The desktop runs literal argv; the
;;; existing record, agenda and capture buffers consume the service JSON.

(defvar brain-program "brain"
  "Brain executable on PATH or an absolute path. A list adds fixed arguments, e.g. (\"python.exe\" \"C:/Brain/brain.py\"). #f selects the attached frame's legacy identity, or the default CLI when standalone.")
(defvar brain-timeout 15
  "Seconds to wait for a Brain command. Browser-based login gets at least five minutes.")
(defvar brain-note-tags '()
  "Tags for notes created by the CLI. No tags by default; set hiding tags before saving private notes.")
(defvar brain-task-tags ""
  "Space-separated tags initially assigned to a task created by brain-task-add or brain-task-capture.")
(defvar journal-hiding-tag "prv"
  "Hiding tag required on new Brain journal entries, in addition to the journal label. Set to #f only to deliberately write open entries.")

(define-derived-mode brain-mode markdown-mode "Brain"
  "Read a Brain record or backlinks."
  (set-buffer-read-only! #t))
(define-derived-mode brain-agenda-mode markdown-mode "Agenda"
  "View and change tasks stored by Brain."
  (set-buffer-read-only! #t))
(define-derived-mode brain-status-mode special-mode "Brain Status"
  "The Brain dashboard: today's agenda, next and waiting tasks, recent notes and what was done (? lists its keys)."
  (set-buffer-read-only! #t))
(set! evil-motion-state-modes (append evil-motion-state-modes '(brain-agenda-mode brain-mode brain-status-mode)))

(evil-define-key 'motion 'brain-agenda-mode
  "C-u" 'universal-argument
  "RET" 'brain-task-edit
  "o" 'brain-agenda-open
  "t" 'brain-task-state
  "x" 'brain-task-done
  "s" 'brain-task-schedule
  "d" 'brain-task-due
  "p" 'brain-task-priority
  "e" 'brain-task-title
  ":" 'brain-task-tag
  "a" 'brain-task-capture
  "r" 'brain-agenda-redo
  "g r" 'brain-agenda-redo
  "q" 'brain-agenda-quit)
(evil-define-key 'motion 'brain-mode
  "RET" 'brain-follow
  "q" 'quit-window)

;; Draft-specific keys take priority over the Markdown map.
(define brain-capture-mode-map (make-sparse-keymap "brain-capture-mode-map"))
(define-key brain-capture-mode-map "C-c C-c" 'brain-capture-finalize)
(define-key brain-capture-mode-map "C-c C-k" 'brain-capture-kill)
(define-key brain-capture-mode-map "C-c C-t" 'brain-capture-state)
(define-key brain-capture-mode-map "C-c ," 'brain-capture-priority)
(define-key brain-capture-mode-map "C-c C-s" 'brain-capture-schedule)
(define-key brain-capture-mode-map "C-c C-d" 'brain-capture-due)
(define-key brain-capture-mode-map "C-c C-q" 'brain-capture-tags)

(define (%brain-run args input output cancel #!optional max-ms)
  "Run brain with ARGS and INPUT (#f for EOF). OUTPUT receives chunks; CANCEL receives the cancellation procedure."
  (let ((prefix (cond ((not brain-program) '("brain"))
                      ((string? brain-program) (list brain-program))
                      (else brain-program))))
    (unless (and (list? prefix) (pair? prefix) (every string? prefix)
                 (not (string-null? (car prefix))))
      (user-error "Set brain-program to an executable name or a list of an executable and arguments"))
    (unless (and (real? brain-timeout) (> brain-timeout 0) (<= brain-timeout 3600))
      (user-error "Set brain-timeout to a positive number of seconds (at most 3600)"))
    (let ((ms (* 1000 (if output (max 300 brain-timeout) brain-timeout))))
      (%brain-spawn (car prefix) (append (cdr prefix) args) input
                    (if (number? max-ms) (min ms max-ms) ms) output cancel))))

(define (%brain-option name value)
  (string-append "--" name "=" (if (string? value) value (number->string value))))

(define (%brain-options fields names)
  (apply append
         (map (lambda (name)
                (let ((entry (assoc name fields)))
                  (if entry (list (%brain-option name (cdr entry))) '())))
              names)))

(define (%brain-tags flag tags)
  (map (lambda (tag) (%brain-option flag tag)) tags))

(define (%brain-task-options fields)
  (append
   (map (lambda (entry)
          (%brain-option (car entry) (or (cdr entry) "none")))
        (filter (lambda (entry)
                  (member (car entry) '("state" "priority" "due" "scheduled" "recur" "waiting-on" "base-revision")))
                fields))
   (%brain-tags "tag" (or (assoc-ref fields "tags") (assoc-ref fields "add-tags") '()))
   (%brain-tags "untag" (or (assoc-ref fields "remove-tags") '()))))

(define (%brain-request operation ref fields cancel #!optional max-ms)
  "Build and run one of the editor's Brain JSON requests."
  (let* ((body (assoc "body" fields))
         (body-args (if body '("--body-file=-") '()))
         (args
          (case operation
            ((brain-titles)
             (let ((q (assoc-ref fields "q")) (opts (%brain-options fields '("limit" "kind"))))
               (if (string-null? (string-trim q)) (cons "recent" opts)
                   (append '("search") opts (list "--" q)))))
            ((brain-node brain-journal-node) (list "show" "--" ref))
            ((brain-journal-whoami) '("whoami"))
            ((brain-journal-list)
             (append '("journal" "list") (%brain-options fields '("to" "after" "limit"))
                     (list "--" (assoc-ref fields "date"))))
            ((brain-journal-add)
             (let* ((choice (assoc "hiding-tag" fields))
                    (tag (and choice (cdr choice))))
               (unless (and choice (or (eq? tag #f) (and (string? tag) (not (string-null? (string-trim tag))))))
                 (user-error "A journal create needs an explicit hiding tag or #f"))
               (unless (and body (string? (cdr body)) (not (string-null? (string-trim (cdr body)))))
                 (user-error "A journal entry needs a nonblank Markdown body"))
               ;; The writer was checked before dispatch. Never put the journal text on argv.
               (append '("journal" "add") (%brain-options fields '("tz"))
                       (%brain-tags "tag" (if (or (not tag) (string=? tag "journal")) '("journal") (list "journal" tag)))
                       body-args (list "--" (assoc-ref fields "date")))))
            ((brain-agenda) (cons "agenda" (%brain-options fields '("from" "days"))))
            ((brain-tasks)
             (append '("tasks") (%brain-options fields '("state" "limit"))
                     (if (> (or (assoc-ref fields "offset") 0) 0) (%brain-options fields '("offset")) '())))
            ((brain-task-add)
             (append '("task" "add") (%brain-task-options fields) body-args
                     (list "--" (assoc-ref fields "title"))))
            ((brain-task-set)
             (append '("task" "set") (%brain-options fields '("title")) (%brain-task-options fields) body-args
                     (list "--" ref)))
            ((brain-note-add)
             (unless (and (list? brain-note-tags) (every string? brain-note-tags))
               (user-error "Set brain-note-tags to a list of tag strings"))
             (append '("add") (%brain-tags "tag" (delete-duplicates (append brain-note-tags (or (assoc-ref fields "tags") '())))) body-args
                     (list "--" "note" (assoc-ref fields "title"))))
            ((brain-note-set)
             (append '("edit") (%brain-options fields '("expect-revision")) body-args (list "--" ref)))
            (else (user-error "Unknown Brain operation: ~a" operation)))))
    (%brain-run (cons "--json" args) (if body (or (cdr body) "") #f) #f cancel max-ms)))

(define brain--unsigned
  (regexp "not (signed|logged) in|BRAIN_(OWNER_)?TOKEN_FILE is not set|cannot read the token|HTTP 401" "i"))

(define (%brain-diagnostic status code stdout stderr detail auth)
  ;; Auth output can contain a one-time browser URL. Only the login buffer may show it.
  (case status
    ((missing) (list 'brain-program-missing "Brain program not found. Install brain on PATH or set brain-program to its executable path."))
    ((cancelled) (list 'brain-unavailable "Brain command cancelled."))
    ((timeout)
     (let ((excerpt (if auth "" (string-trim (substring stderr 0 (min 240 (string-length stderr)))))))
       (list 'brain-unavailable
             (if (string-null? excerpt) "Brain command timed out."
                 (string-append "Brain command timed out. " excerpt)))))
    ((error) (list 'brain-unavailable (string-append "Cannot run brain: " detail)))
    (else
     (if (equal? code 0) #f
         (let ((text (string-trim (if (string-null? (string-trim stderr)) stdout stderr))))
           (cond ((equal? auth "login")
                  (list 'brain-refused "Brain login failed. See *brain login* for details."))
                 ((regexp-match brain--unsigned text)
                  (list 'brain-unavailable (if auth "Not signed in. Run M-x brain-login."
                                               (string-append text " — Run M-x brain-login."))))
                 (auth (list 'brain-refused (format "Brain ~a failed." auth)))
                 ((string-null? text)
                  (list 'brain-unavailable (if code (format "Brain exited with status ~a." code) "Brain exited without a status.")))
                 (else (list 'brain-refused text))))))))

;;;; Daily journal

;; The Brain tag grammar (also used for edwind's configured note tags). Don't
;; trim, split or coerce a typo into another privacy choice.
(define brain--journal-tag-rx
  (regexp "^[^\\s\\x00-\\x1f\\x7f\"(),:+.\\-][^\\s\\x00-\\x1f\\x7f\"(),:]{0,63}$" "u"))

(define (%brain-journal-hiding-tag choice)
  (unless (or (eq? choice #f) (and (string? choice) (regexp-match brain--journal-tag-rx choice)))
    (user-error "Set journal-hiding-tag to a Brain hiding tag, or explicitly to #f for open entries"))
  choice)

(define (%brain-journal-check-clearance tag hiding)
  (unless (or (eq? tag #f) (assoc tag hiding))
    (user-error "This Brain token is not cleared for the journal hiding tag"))
  tag)

(define (%brain-journal-range date direction)
  (case direction
    ((day) (list date #f))
    ((previous) (list "0001-01-01" date))
    ((next) (list date "9999-12-31"))
    (else (user-error "Unknown journal direction: ~s" direction))))

(define (%brain-journal-select date direction best entries)
  ;; Pages are ordered by instant, then UUID, not by authored day. A tie
  ;; marks the earliest row as multiple; a closer day starts a fresh count.
  (let ((closer? (case direction
                   ((day) string=?)
                   ((previous) string>?)
                   ((next) string<?)
                   (else (user-error "Unknown journal direction: ~s" direction)))))
    (let loop ((rows entries) (best best) (best-date (and best (assoc-ref best "date"))))
      (if (null? rows) best
          (let* ((row (car rows)) (day (assoc-ref row "date")))
            (cond ((not (closer? date day)) (loop (cdr rows) best best-date))
                  ((equal? day best-date)
                   (loop (cdr rows)
                         (if (or (assoc-ref best "multiple") (equal? (assoc-ref row "id") (assoc-ref best "id"))) best
                             (cons (cons "multiple" #t) best))
                         best-date))
                  ((or (not best) (closer? day best-date)) (loop (cdr rows) row day))
                  (else (loop (cdr rows) best best-date))))))))

(define-command (dailies-goto-date input)
  "Open the earliest visible Brain journal entry for a local calendar date, or start an unsaved entry."
  (interactive (list (read-minibuffer-string "Journal date (default today): " #f #f "notes-date")))
  (%brain-journal-visit (or (notes-parse-date input) (user-error "Not a journal date in the local time zone")) 'day))
(set-command-cooperative! 'dailies-goto-date)

(define-command (dailies-goto-today)
  "Open today's Brain journal entry. A new entry is created only on save."
  (interactive)
  (dailies-goto-date "today"))

(define-command (dailies-goto-yesterday)
  "Open yesterday's Brain journal entry, or start an unsaved entry."
  (interactive)
  (dailies-goto-date "yesterday"))

(define-command (dailies-goto-tomorrow)
  "Open tomorrow's Brain journal entry, or start an unsaved entry."
  (interactive)
  (dailies-goto-date "tomorrow"))

(define-command (dailies-goto-previous)
  "From a journal entry, open the preceding stored journal day."
  (interactive)
  (%brain-journal-visit #f 'previous))

(define-command (dailies-goto-next)
  "From a journal entry, open the following stored journal day."
  (interactive)
  (%brain-journal-visit #f 'next))

(define-minor-mode brain-journal-mode
  "Navigate the daily journal from this Brain Markdown buffer.")
(evil-define-key '(normal motion) 'brain-journal-mode
  "[ d" 'dailies-goto-previous
  "] d" 'dailies-goto-next)
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort))
          '(dailies-goto-date dailies-goto-today dailies-goto-yesterday dailies-goto-tomorrow dailies-goto-previous dailies-goto-next))

;; Do not add desktop-only commands to a browser frame or to the daemon registry.
(when (bound? '%brain-auth)
  (define-command (brain-login)
    "Sign in using the local brain program. Follow the browser or the URL in *brain login*."
    (interactive)
    (%brain-auth "login"))

  (define-command (brain-logout)
    "Sign out using the local brain program."
    (interactive)
    (%brain-auth "logout"))

  (define-command (brain-whoami)
    "Show the identity and clearance reported by the local brain program."
    (interactive)
    (%brain-auth "whoami")))

(provide 'brain)
