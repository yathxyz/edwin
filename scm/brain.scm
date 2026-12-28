;;; second-brain, asked through its command-line program: `second-brain request METHOD PATH` with the
;;; body on stdin. The host builds each request and reads the JSON it answers.

(defvar brain-program "second-brain"
  "The second-brain executable on PATH or an absolute path. A list adds fixed arguments. #f makes a frame attached to edwind ask with edwind's key.")
(defvar brain-timeout 15
  "Seconds to wait for an answer of second-brain.")
(defvar brain-note-tags '()
  "Tags every new document starts with, beside those of its template. Set hiding tags here to keep new documents private.")
(defvar brain-task-tags ""
  "Space-separated tags initially assigned to a task created by second-brain-task-add or second-brain-task-capture.")
(defvar journal-hiding-tag "prv"
  "Hiding tag required on new second-brain journal entries, in addition to the journal label. Set to #f only to deliberately write open entries.")

(define-derived-mode second-brain-mode markdown-mode "second-brain"
  "Read a second-brain record or backlinks."
  (set-buffer-read-only! #t))
(define-derived-mode second-brain-agenda-mode markdown-mode "Agenda"
  "View and change tasks stored by second-brain."
  (set-buffer-read-only! #t))
(define-derived-mode second-brain-status-mode special-mode "second-brain status"
  "The second-brain dashboard: today's agenda, next and waiting tasks, recent notes and what was done (? lists its keys)."
  (set-buffer-read-only! #t))
(set! evil-motion-state-modes (append evil-motion-state-modes '(second-brain-agenda-mode second-brain-mode second-brain-status-mode)))

(evil-define-key 'motion 'second-brain-agenda-mode
  "C-u" 'universal-argument
  "RET" 'second-brain-task-edit
  "o" 'second-brain-agenda-open
  "t" 'second-brain-task-state
  "x" 'second-brain-task-done
  "s" 'second-brain-task-schedule
  "d" 'second-brain-task-due
  "p" 'second-brain-task-priority
  "e" 'second-brain-task-title
  ":" 'second-brain-task-tag
  "a" 'second-brain-task-capture
  "r" 'second-brain-agenda-redo
  "g r" 'second-brain-agenda-redo
  "q" 'second-brain-agenda-quit)
(evil-define-key 'motion 'second-brain-mode
  "RET" 'second-brain-follow
  "q" 'quit-window)

;; Draft-specific keys take priority over the Markdown map.
(define second-brain-capture-mode-map (make-sparse-keymap "second-brain-capture-mode-map"))
(define-key second-brain-capture-mode-map "C-c C-c" 'second-brain-capture-finalize)
(define-key second-brain-capture-mode-map "C-c C-k" 'second-brain-capture-kill)
(define-key second-brain-capture-mode-map "C-c C-t" 'second-brain-capture-state)
(define-key second-brain-capture-mode-map "C-c ," 'second-brain-capture-priority)
(define-key second-brain-capture-mode-map "C-c C-s" 'second-brain-capture-schedule)
(define-key second-brain-capture-mode-map "C-c C-d" 'second-brain-capture-due)
(define-key second-brain-capture-mode-map "C-c C-q" 'second-brain-capture-tags)

(define (%brain-request method path body cancel #!optional max-ms)
  "Ask second-brain for METHOD PATH with BODY (#f for none). CANCEL receives the cancellation procedure."
  (let ((prefix (cond ((not brain-program) '("second-brain"))
                      ((string? brain-program) (list brain-program))
                      (else brain-program))))
    (unless (and (list? prefix) (pair? prefix) (every string? prefix)
                 (not (string-null? (car prefix))))
      (user-error "Set brain-program to an executable name or a list of an executable and arguments"))
    (unless (and (real? brain-timeout) (> brain-timeout 0) (<= brain-timeout 3600))
      (user-error "Set brain-timeout to a positive number of seconds (at most 3600)"))
    (let ((ms (* 1000 brain-timeout)))
      (%brain-spawn (car prefix) (append (cdr prefix) (list "request" method path)) body
                    (if (number? max-ms) (min ms max-ms) ms) cancel))))

(define (%brain-diagnostic status code stdout stderr detail)
  "Why the program gave no answer, or #f when it gave one."
  (let ((said (string-trim (if (string-null? (string-trim stderr)) stdout stderr))))
    (case status
      ((missing) "The second-brain program was not found. Install it on PATH or set brain-program to its path.")
      ((cancelled) "The question to second-brain was cancelled.")
      ((timeout) (string-append "second-brain did not answer in time." (if (string-null? said) "" (string-append " " (substring said 0 (min 240 (string-length said)))))))
      ((error) (string-append "Cannot run second-brain: " detail))
      (else (cond ((equal? code 0) #f)
                  ((not (string-null? said)) said)
                  (code (format "second-brain exited with status ~a." code))
                  (else "second-brain exited without a status."))))))

;;;; Daily journal

;; Don't trim, split or coerce a typo into another privacy choice.
(define brain--journal-tag-rx
  (regexp "^[^\\s\\x00-\\x1f\\x7f\"(),:+.\\-][^\\s\\x00-\\x1f\\x7f\"(),:]{0,63}$" "u"))

(define (%brain-journal-hiding-tag choice)
  (unless (or (eq? choice #f) (and (string? choice) (regexp-match brain--journal-tag-rx choice)))
    (user-error "Set journal-hiding-tag to a second-brain hiding tag, or explicitly to #f for open entries"))
  choice)

(define-command (dailies-goto-date input)
  "Open the earliest visible second-brain journal entry for a local calendar date, or start an unsaved entry."
  (interactive (list (read-minibuffer-string "Journal date (default today): " #f #f "notes-date")))
  (%brain-journal-visit (or (notes-parse-date input) (user-error "Not a journal date in the local time zone")) 'day))
(set-command-cooperative! 'dailies-goto-date)

(define-command (dailies-goto-today)
  "Open today's second-brain journal entry. A new entry is created only on save."
  (interactive)
  (dailies-goto-date "today"))

(define-command (dailies-goto-yesterday)
  "Open yesterday's second-brain journal entry, or start an unsaved entry."
  (interactive)
  (dailies-goto-date "yesterday"))

(define-command (dailies-goto-tomorrow)
  "Open tomorrow's second-brain journal entry, or start an unsaved entry."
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

(define-minor-mode second-brain-journal-mode
  "Navigate the daily journal from this second-brain Markdown buffer.")
(evil-define-key '(normal motion) 'second-brain-journal-mode
  "[ d" 'dailies-goto-previous
  "] d" 'dailies-goto-next)
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort))
          '(dailies-goto-date dailies-goto-today dailies-goto-yesterday dailies-goto-tomorrow dailies-goto-previous dailies-goto-next))

(define-command (second-brain-whoami)
  "Show whose key second-brain is asked with, and which hiding tags it sees."
  (interactive)
  (let ((text (%brain-whoami)) (buffer (get-buffer-create "*second-brain whoami*")))
    (%brain-show buffer text)
    (set-window-buffer (selected-window) buffer))
  #f)
(put 'second-brain-whoami 'evil-repeat 'abort)
(set-command-cooperative! 'second-brain-whoami)

(provide 'brain)
