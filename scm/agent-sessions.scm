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

(for-each set-command-cooperative! '(agent-sessions agent-session-open-row agent-sessions-refresh))
(for-each (lambda (c) (put c 'evil-repeat 'abort))
          '(agent-sessions agent-session-open-row agent-sessions-refresh agent-sessions-toggle-exited
                           agent-sessions-toggle-exited-row))
(for-each (lambda (binding) (define-key agent-sessions-mode-map (car binding) (cdr binding)))
          '(("RET" . agent-session-open-row) ("TAB" . agent-sessions-toggle-exited-row)
            ("e" . agent-sessions-toggle-exited) ("r" . agent-sessions-refresh) ("g r" . agent-sessions-refresh)))
(provide 'agent-sessions)
