;;; Agent list: columns, row layout, groups and their order, and the list commands and keys. The host keeps the
;;; hub, the sessions and their live updates, and shows an agent beneath the one that started it. It calls
;;; agent-sessions-row-layout only for a row whose data changed, or for every row once this procedure, the columns or
;;; the groups are replaced, and aligns the cells it returns, each cut to its column's width with controls blanked.
;;; Wherever a string is laid out here, (TEXT . FACE) gives it a face.

;; (LABEL . WIDTH) for each column, at most 16 and each at most 256 columns wide. Lines do not wrap: what matters less
;; stands further right, where a narrow window ends.
(define agent-sessions-columns
  '(("AGENT" . 56) ("STATE" . 24) ("PROJECT" . 20) ("ACTIVITY" . 40) ("HOST" . 12) ("HARNESS" . 10) ("MODEL" . 18)))
;; (GROUP . SHOWN) in display order: a number shows only that many rows of the group until the list is expanded.
(define agent-sessions-groups '((waiting . #f) (active . #f) (exited . 5)))

;; What a state is called and its face.
(define agent-sessions-states
  '(("running" "running" . git-added)
    ("waiting_permission" "waiting for permission" . dired-mark)
    ("waiting_input" "waiting for an answer" . dired-mark)
    ("background" "waiting on a process" . git-added)
    ("background_agents" "waiting on its helpers" . git-added)
    ("done" "finished" . dired-dim)
    ("exited" "ended" . dired-dim)
    ("ended" "ended" . dired-dim)
    ("error" "failed" . ba-over)))
(define (agent-state-words state)
  (let ((known (assoc state agent-sessions-states))) (or (and known (cdr known)) (cons (or state "") 'dired-dim))))

;; ROW is #(ID OBSERVED? STATE HARNESS MODEL HOST PROJECT ACTIVITY WAITING? EXITED? UPDATED NAME TYPE TASK), strings of
;; at most 256 units; ID is a label only. Gives #(GROUP ORDER CELLS): rows sort by group, then ORDER, then ID.
(define (agent-sessions-row-layout row)
  (let ((waiting? (vector-ref row 8)) (over? (vector-ref row 9)) (state (vector-ref row 2)))
    (define (quiet text) (cons text 'dired-dim))
    (vector (cond (waiting? 'waiting) (over? 'exited) (else 'active))
            (- (vector-ref row 10))
            (list (if over? (quiet (agent-sessions-name row)) (agent-sessions-name row))
                  (agent-state-words (cond ((and waiting? (not (string-prefix? "waiting" state))) "waiting_permission")
                                           ((and over? (not (assoc state agent-sessions-states))) "ended")
                                           (else state)))
                  (vector-ref row 6)
                  (if waiting? (cons (vector-ref row 7) 'dired-mark) (quiet (vector-ref row 7)))
                  (quiet (vector-ref row 5)) (quiet (vector-ref row 3)) (quiet (vector-ref row 4))))))
;; An agent's name, with the task it was given and, for a helper, what kind it is.
(define (agent-sessions-name row)
  (let ((name (vector-ref row 11)) (kind (vector-ref row 12)) (task (vector-ref row 13)))
    (string-append (if (or (string=? task "") (string=? task name)) "" (string-append task ": "))
                   name
                   (if (or (string=? kind "") (string=? kind name)) "" (string-append " (" kind ")")))))
(require 'agent-signs)       ; the lines between the heading and the rows, and signs for a row
(define (agent-sessions-heading status) (cons (string-append "Agents — " status) 'ba-title))
;; The line above a group's rows, or #f for none; and the one beneath an agent whose ended helpers are not shown.
(define (agent-sessions-group-line group shown total expanded?)
  (and (eq? group 'exited)
       (cons (format #f "Ended — ~a of ~a shown [e / TAB: ~a]" shown total (if expanded? "show the latest 5" "show all"))
             'dired-header)))
(define (agent-sessions-helpers-line hidden depth)
  (cons (format #f "~a~a ended helper~a [e / TAB: show]" (make-string (* 2 depth) #\space) hidden (if (= hidden 1) "" "s"))
        'dired-dim))

;; The line point goes to when the list is redrawn: NEW-LINE is where its session's row is now, or #f when that row
;; is no longer shown, and OLD-LINE the line point was on.
(define (agent-sessions-point-line new-line old-line) (or new-line old-line))

;; (agent-list) is #(LIST ROWS GROUP-LINES EXPANDED?), GROUP-LINES (LINE . GROUP); a row record is #(ROW LINE ID OBSERVED? WAITING? EXITED?).
(define (agent-sessions--row-at view line)
  (let loop ((lo 0) (hi (vector-ref view 1)))
    (and (< lo hi)
         (let* ((mid (quotient (+ lo hi) 2))
                (r (vector-ref (agent-rows (vector-ref view 0) mid 1) 0))
                (at (vector-ref r 1)))
           (cond ((= at line) r) ((< at line) (loop (+ mid 1) hi)) (else (loop lo mid)))))))
(define (agent-sessions--list buffer)
  (cond ((not buffer) (agent-list))
        ((and (buffer? buffer) (memq buffer (buffer-list))) (agent-list buffer))
        (else #f)))

(define-command (agent-sessions)
  "List every agent with the helpers it started beneath it, those that wait for you first."
  (interactive)
  (%agent-sessions-open #t)
  #f)
(define (agent-sessions--open row observed?)
  (if observed? (agent-history-open row) (agent-row-open row)))
(define-command (agent-session-open-row)
  "Open the agent on this list row (RET): the transcript of a session the hub runs, or the history of any other agent."
  (interactive)
  (let* ((view (agent-list)) (r (and view (agent-sessions--row-at view (line-number-at-pos)))))
    (unless r (user-error "No agent on this line"))
    (agent-sessions--open (vector-ref r 0) (vector-ref r 3)))
  #f)

;; Those that wait for the owner come first, then what runs, then the latest.
(define (agent-find--rank record)
  (let ((state (vector-ref record 2)))
    (cond ((vector-ref record 8) 0) ((string=? state "running") 1) ((string-prefix? "background" state) 2)
          ((vector-ref record 9) 4) (else 3))))
(define (agent-find--before? a b)
  (let ((p (vector-ref a 2)) (q (vector-ref b 2)))
    (or (< (agent-find--rank p) (agent-find--rank q))
        (and (= (agent-find--rank p) (agent-find--rank q)) (> (vector-ref p 10) (vector-ref q 10))))))
(define (agent-find--line record)
  (string-append (agent-sessions-name record) "  —  "
                 (string-join (filter (lambda (s) (not (string=? s "")))
                                      (list (car (list-ref (vector-ref (agent-sessions-row-layout record) 2) 1))
                                            (vector-ref record 6) (vector-ref record 5) (vector-ref record 3)))
                              " · ")))
(define-command (agent-find)
  "Find any agent, however deep, by words of its name, task, type, project, host or state, and open it (C-c a f)."
  (interactive)
  (let* ((found (make-string-hash-table))
         (view (agent-list (%agent-sessions-open #f)))
         (lines (map (lambda (row)
                       (let* ((line (agent-find--line (vector-ref row 2)))
                              (key (let again ((key line) (n 2))
                                     (if (hash-table-contains? found key) (again (format #f "~a (~a)" line n) (+ n 1)) key))))
                         (hash-table-set! found key row) key))
                     (sort (vector->list (agent-list-all (vector-ref view 0))) agent-find--before?))))
    (when (null? lines) (user-error "The hub lists no agents"))
    (let ((row (hash-table-ref/default found (picker-read "Find agent: " lines #t '((order . ranked))) #f)))
      (when row (agent-sessions--open (vector-ref row 0) (vector-ref (vector-ref row 2) 1)))))
  #f)
(define-command (agent-sessions-refresh)
  "Refresh the session list, or the current transcript."
  (interactive)
  (unless (and (not (agent-list)) (%agent-session-reopen))
    (%agent-sessions-open #t))
  #f)
(define-command (agent-sessions-toggle-exited #!optional buffer)
  "Show every ended agent, or only the latest five, in BUFFER or the current list (e)."
  (interactive)
  (let ((view (or (agent-sessions--list buffer) (user-error "No agent session list here"))))
    (agent-list-expand! (vector-ref view 0) (not (vector-ref view 3))))
  #f)
(define-command (agent-sessions-toggle-exited-row)
  "Show or hide ended agents, on a line that counts them (TAB)."
  (interactive)
  (let* ((view (agent-list)) (heading (and view (assv (line-number-at-pos) (vector-ref view 2)))))
    (unless (and heading (eq? (cdr heading) 'exited))
      (user-error "This line counts no ended agents"))
    (agent-list-expand! (vector-ref view 0) (not (vector-ref view 3))))
  #f)

;; Steering the session the current transcript or session list row shows. The host takes only its VIEW or ROW handle,
;; and a mode or value only as an index into the offers it gave for that handle. A device key pressed on the view or
;; row sends at once; any other start asks a fresh y, and remove always asks. Gives (HANDLE . LABEL).
(define (agent-sessions--here)
  (let ((view (agent-view)) (lst (agent-list)))
    (cond (view (cons (vector-ref view 0) (vector-ref view 1)))
          ((and lst (agent-sessions--row-at lst (line-number-at-pos)))
           => (lambda (r) (cons (vector-ref r 0) (vector-ref r 2))))
          (else (user-error "No agent session here")))))
;; The index of the label chosen from LABELS.
(define (agent-sessions--choose prompt labels #!optional initial)
  (let loop ((ls labels) (i 0) (input (completing-read prompt labels #f #t (or initial ""))))
    (cond ((null? ls) (user-error "No such choice"))
          ((equal? (car ls) input) i)
          (else (loop (cdr ls) (+ i 1) input)))))
(define agent-sessions--steering
  '(agent-session-cancel agent-session-remove agent-session-mode agent-session-config agent-session-quick-prompt))
(when (bound? 'agent-act)
  (define-command (agent-session-cancel)
    "Cancel the turn of the session shown here, without ending the session (c)."
    (interactive)
    (message (if (agent-act (car (agent-sessions--here)) 'cancel) "Asked the agent to cancel its turn" "Not cancelled"))
    #f)
  (define-command (agent-session-remove)
    "End and forget the session shown here, after a fresh y (D)."
    (interactive)
    (message (if (agent-act (car (agent-sessions--here)) 'remove) "Session removed" "Not removed"))
    #f)
  (define-command (agent-session-mode)
    "Choose one of the modes the session shown here offers (m)."
    (interactive)
    (let* ((h (car (agent-sessions--here))) (i (agent-sessions--choose "Mode: " (agent-offers h 'mode))))
      (message (if (agent-act h 'mode i) "Mode change sent" "Mode not changed")))
    #f)
  (define-command (agent-session-config)
    "Set one of the configuration options the session shown here offers (o)."
    (interactive)
    (let* ((h (car (agent-sessions--here))) (options (agent-offers h 'config))
           (i (agent-sessions--choose "Option: " (map (lambda (o) (vector-ref o 0)) options)))
           (o (list-ref options i))
           (j (agent-sessions--choose (string-append (vector-ref o 0) ": ") (vector-ref o 2) (vector-ref o 1))))
      (message (if (agent-act h 'config i j) "Option change sent" "Option not changed")))
    #f)
  (define-command (agent-sessions-message)
    "Send the agent on this list row a message (P)."
    (interactive)
    (let* ((view (agent-list)) (r (and view (agent-sessions--row-at view (line-number-at-pos)))))
      (unless r (user-error "No agent on this line"))
      (if (vector-ref r 3) (agent-tree-send (vector-ref r 0)) (agent-session-quick-prompt)))
    #f)
  (define-command (agent-session-quick-prompt #!optional text)
    "Send a one-line prompt, or TEXT, to the session shown here through a durable draft (P): at once when a device RET
ends the line, else after a fresh y. A failed or ambiguous delivery leaves the draft for agent-prompt-open."
    (interactive)
    (let ((here (agent-sessions--here)))
      (message (if (agent-quick-prompt (car here) text)
                   (string-append "Prompt sent to " (cdr here))
                   "Prompt not sent; agent-prompt-open reopens its draft")))
    #f)
  (for-each (lambda (c) (set-command-cooperative! c) (put c 'evil-repeat 'abort)) (cons 'agent-sessions-message agent-sessions--steering))
  (for-each (lambda (binding) (define-key agent-transcript-mode-map (car binding) (cdr binding)))
            '(("c" . agent-session-cancel) ("m" . agent-session-mode) ("o" . agent-session-config)
              ("P" . agent-session-quick-prompt)))
  (for-each (lambda (binding) (define-key agent-sessions-mode-map (car binding) (cdr binding)))
            '(("c" . agent-session-cancel) ("D" . agent-session-remove) ("P" . agent-sessions-message))))

(for-each set-command-cooperative! '(agent-sessions agent-find agent-session-open-row agent-sessions-refresh))
(for-each (lambda (c) (put c 'evil-repeat 'abort))
          '(agent-sessions agent-find agent-session-open-row agent-sessions-refresh agent-sessions-toggle-exited
                           agent-sessions-toggle-exited-row))
(for-each (lambda (binding) (define-key agent-sessions-mode-map (car binding) (cdr binding)))
          '(("RET" . agent-session-open-row) ("/" . agent-find) ("TAB" . agent-sessions-toggle-exited-row)
            ("e" . agent-sessions-toggle-exited) ("S" . agent-sea-toggle) ("M" . motion-toggle) ("r" . agent-sessions-refresh) ("g r" . agent-sessions-refresh)))
(provide 'agent-sessions)
