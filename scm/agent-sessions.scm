;;; Agent session list: columns, row layout, groups and their order, and the list commands and keys. The host
;;; keeps the hub, the sessions and their live updates. It calls agent-sessions-row-layout only for a row whose
;;; data changed, or for every row once this procedure, the columns or the groups are replaced, and aligns the
;;; cells it returns, each cut to its column's width with controls blanked.

;; (LABEL . WIDTH) for each column, at most 16 and each at most 256 columns wide.
(define agent-sessions-columns
  '(("SESSION" . 18) ("WAIT" . 4) ("STATE" . 10) ("HARNESS" . 12)
    ("MODEL" . 20) ("HOST" . 16) ("PROJECT" . 24) ("ACTIVITY" . 48)))
;; (GROUP . SHOWN) in display order: a number shows only that many rows of the group until the list is expanded.
(define agent-sessions-groups '((waiting . #f) (active . #f) (exited . 5)))

;; ROW is #(ID OBSERVED? STATE HARNESS MODEL HOST PROJECT ACTIVITY WAITING? EXITED? UPDATED), strings of at most
;; 256 units; ID is a label only. Gives #(GROUP ORDER CELLS): rows sort by group, then ORDER, then ID.
(define (agent-sessions-row-layout row)
  (let ((waiting? (vector-ref row 8)))
    (vector (cond (waiting? 'waiting) ((vector-ref row 9) 'exited) (else 'active))
            (- (vector-ref row 10))
            (list (vector-ref row 0) (if waiting? "WAIT" "") (vector-ref row 2) (vector-ref row 3)
                  (vector-ref row 4) (vector-ref row 5) (vector-ref row 6) (vector-ref row 7)))))
(define (agent-sessions-heading status) (string-append "Agent Sessions — " status))
;; The line above a group's rows, or #f for none.
(define (agent-sessions-group-line group shown total expanded?)
  (and (eq? group 'exited)
       (format #f "Exited sessions — ~a of ~a shown [e / TAB: ~a; agent-sessions-toggle-exited]"
               shown total (if expanded? "show latest 5" "show all"))))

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
  "List hub-run and reported agent sessions, waiting first."
  (interactive)
  (%agent-sessions-open #t)
  #f)
(define-command (agent-session-open-row)
  "Open the session incarnation on this list row (RET)."
  (interactive)
  (let* ((view (agent-list)) (r (and view (agent-sessions--row-at view (line-number-at-pos)))))
    (unless r (user-error "No session on this line"))
    (agent-row-open (vector-ref r 0)))
  #f)
(define-command (agent-sessions-refresh)
  "Refresh the session list, or the current transcript."
  (interactive)
  (unless (and (not (agent-list)) (%agent-session-reopen))
    (%agent-sessions-open #t))
  #f)
(define-command (agent-sessions-toggle-exited #!optional buffer)
  "Show all exited sessions, or only the latest five, in BUFFER or the current session list."
  (interactive)
  (let ((view (or (agent-sessions--list buffer) (user-error "No agent session list here"))))
    (agent-list-expand! (vector-ref view 0) (not (vector-ref view 3))))
  #f)
(define-command (agent-sessions-toggle-exited-row)
  "Toggle exited sessions on the list group line (TAB)."
  (interactive)
  (let* ((view (agent-list)) (heading (and view (assv (line-number-at-pos) (vector-ref view 2)))))
    (unless (and heading (eq? (cdr heading) 'exited))
      (user-error "No exited-session group on this line"))
    (agent-list-expand! (vector-ref view 0) (not (vector-ref view 3))))
  #f)

;; Steering the session the current transcript or session list row shows. The host takes only its VIEW or ROW handle,
;; and a mode or value only as an index into the offers it gave for that handle. A device key pressed on the view or
;; row sends at once; any other start asks a fresh y, and remove always asks. Gives (HANDLE . LABEL).
(define (agent-sessions--here)
  (let ((view (agent-view)) (lst (agent-list)))
    (cond (view (cons (vector-ref view 0) (vector-ref view 1)))
          ((and lst (agent-sessions--row-at lst (line-number-at-pos)))
           => (lambda (r) (when (vector-ref r 3) (user-error "Reported session is read-only and cannot be steered"))
                      (cons (vector-ref r 0) (vector-ref r 2))))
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
  (define-command (agent-session-quick-prompt #!optional text)
    "Send a one-line prompt, or TEXT, to the session shown here through a durable draft (P): at once when a device RET
ends the line, else after a fresh y. A failed or ambiguous delivery leaves the draft for agent-prompt-open."
    (interactive)
    (let ((here (agent-sessions--here)))
      (message (if (agent-quick-prompt (car here) text)
                   (string-append "Prompt sent to " (cdr here))
                   "Prompt not sent; agent-prompt-open reopens its draft")))
    #f)
  (for-each (lambda (c) (set-command-cooperative! c) (put c 'evil-repeat 'abort)) agent-sessions--steering)
  (for-each (lambda (binding) (define-key agent-transcript-mode-map (car binding) (cdr binding)))
            '(("c" . agent-session-cancel) ("m" . agent-session-mode) ("o" . agent-session-config)
              ("P" . agent-session-quick-prompt)))
  (for-each (lambda (binding) (define-key agent-sessions-mode-map (car binding) (cdr binding)))
            '(("c" . agent-session-cancel) ("D" . agent-session-remove))))

(for-each set-command-cooperative! '(agent-sessions agent-session-open-row agent-sessions-refresh))
(for-each (lambda (c) (put c 'evil-repeat 'abort))
          '(agent-sessions agent-session-open-row agent-sessions-refresh agent-sessions-toggle-exited
                           agent-sessions-toggle-exited-row))
(for-each (lambda (binding) (define-key agent-sessions-mode-map (car binding) (cdr binding)))
          '(("RET" . agent-session-open-row) ("TAB" . agent-sessions-toggle-exited-row)
            ("e" . agent-sessions-toggle-exited) ("r" . agent-sessions-refresh) ("g r" . agent-sessions-refresh)))
(provide 'agent-sessions)
