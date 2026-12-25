;;; Agent prompt drafts: compose, open, leave, preview, send, destinations, resources and named prompts. The host
;;; keeps the draft store, the send with its fresh-input check, and the receipts. Scheme holds DRAFT handles and targets a draft
;;; only at a transcript VIEW or a session list ROW handle; it keeps the window configuration a draft view returns to.

;; A record: #(DRAFT KEY NAME TARGETS POSSIBLY-SENT PENDING), the lists destination labels.
(define (agent-prompt--warning r)
  (define (part items before after)
    (if (pair? items) (string-append before (string-join items ", ") after) ""))
  (if r
      (string-append (part (vector-ref r 4) " Possibly sent to " "; will not resend.")
                     (part (vector-ref r 5) " Unconfirmed: " "; send checks the hub receipt first."))
      ""))
(define (agent-prompt--label r)
  (string-append (vector-ref r 1) "  " (or (vector-ref r 2) (string-join (vector-ref r 3) ", ")) (agent-prompt--warning r)))

;; Every record a paged primitive (PAGE FROM COUNT) gives as #(TOTAL RECORDS), at most 1024.
(define (agent-prompt--all page)
  (let loop ((from 0) (acc '()))
    (let* ((p (page from 64)) (records (vector-ref p 1)) (acc (append acc records)))
      (if (or (null? records) (>= (length acc) (min 1024 (vector-ref p 0)))) acc (loop (length acc) acc)))))
(define (agent-prompt--pick prompt records label)
  (let* ((labels (map label records))
         (input (completing-read prompt labels #f #t)))
    (let loop ((rs records) (ls labels))
      (cond ((null? rs) (user-error "No such choice"))
            ((equal? (car ls) input) (car rs))
            (else (loop (cdr rs) (cdr ls)))))))

;; The draft the current buffer edits, else the only one, else a chosen one.
(define (agent-prompt--record)
  (or (agent-draft-at)
      (let ((all (agent-prompt--all agent-drafts)))
        (cond ((null? all) (user-error "No prompt drafts; use agent-prompt-compose first"))
              ((null? (cdr all)) (car all))
              (else (agent-prompt--pick "Prompt draft: " all agent-prompt--label))))))
(define (agent-prompt--draft draft)
  (if draft draft (vector-ref (agent-prompt--record) 0)))

;; Destinations this frame can name: open transcripts, then rows of the session list.
(define (agent-prompt--rows)
  (let* ((b (get-buffer "*Agent Sessions*")) (view (and b (agent-list b))))
    (if view
        (let loop ((from 0) (acc '()))
          (let ((page (agent-rows (vector-ref view 0) from 64)))
            (if (null? page) acc (loop (+ from (length page)) (append acc page)))))
        '())))
(define (agent-prompt--destinations)
  (let* ((views (filter-map (lambda (b) (let ((v (agent-view b))) (and v (cons (vector-ref v 1) (vector-ref v 0)))))
                            (buffer-list)))
         (rows (filter-map (lambda (r) (and (not (vector-ref r 3)) (not (assoc (vector-ref r 2) views))
                                            (cons (vector-ref r 2) (vector-ref r 0))))
                           (agent-prompt--rows))))
    (append views rows)))
;; The session the current transcript or session list row shows, else a chosen one.
(define (agent-prompt--target)
  (let ((view (agent-view)) (lst (agent-list)))
    (cond (view (vector-ref view 0))
          (lst (let ((line (line-number-at-pos)))
                 (let loop ((rows (agent-prompt--rows)))
                   (cond ((null? rows) (user-error "No agent session on this line"))
                         ((= (vector-ref (car rows) 1) line) (vector-ref (car rows) 0))
                         (else (loop (cdr rows)))))))
          (else (let ((choices (agent-prompt--destinations)))
                  (when (null? choices) (user-error "Open an agent session or the session list first"))
                  (cdr (agent-prompt--pick "Agent session: " choices car)))))))

;; Each tab keeps, per draft shown in it, #(SAVED SENT): the window configuration leaving restores, and the result
;; of a send whose restore was refused, so that trying again restores without sending again.
(define agent-prompt--views (make-weak-hash-table))
(define (agent-prompt--tab)
  (let* ((snap (frame-layout (selected-frame) 1024)) (plan (vector-ref snap 1)))
    (%layout-tab-id (vector-ref snap 0) (vector-ref plan 1))))
(define (agent-prompt--entry draft)
  (let ((e (assq draft (hash-table-ref/default agent-prompt--views (agent-prompt--tab) '())))) (and e (cdr e))))
(define (agent-prompt--forget! draft)
  (let ((tab (agent-prompt--tab)))
    (hash-table-set! agent-prompt--views tab
                     (filter (lambda (e) (not (eq? (car e) draft))) (hash-table-ref/default agent-prompt--views tab '())))))
(define (agent-prompt--show draft saved window)
  (let ((buffer (agent-draft-show draft window)))
    (when buffer
      (unless (agent-prompt--entry draft)
        (let ((tab (agent-prompt--tab)))
          (hash-table-set! agent-prompt--views tab
                           (cons (cons draft (vector saved #f)) (hash-table-ref/default agent-prompt--views tab '())))))
      (message (string-append (if (bound? 'agent-draft-send) "C-c C-c sends; " "")
                              "C-c C-k leaves this durable draft; C-c C-p previews exact blocks."
                              (agent-prompt--warning (agent-draft-at buffer)))))))
;; Return from the draft's view: restore the configuration it was opened from, or show another buffer.
(define (agent-prompt--leave draft)
  (let ((entry (agent-prompt--entry draft)) (here (agent-draft-at)))
    (cond (entry (%window-configuration-restore! (vector-ref entry 0)) (agent-prompt--forget! draft))
          ((and here (eq? (vector-ref here 0) draft)) (switch-to-buffer (other-buffer))))))
;; Run (F) with the window configuration and window it starts from.
(define (agent-prompt--opening f)
  (let ((saved (%window-configuration-save)) (window (selected-window)))
    (agent-prompt--show (f) saved window)))

(define-command (agent-prompt-compose)
  "Compose a durable Markdown draft for the session shown here, or a chosen one; no journal text is changed (C-c a p)."
  (interactive)
  (agent-prompt--opening (lambda () (agent-draft (agent-prompt--target))))
  #f)
(define-command (agent-session-recall)
  "Recall the prompt at or before point into a new editable draft for this transcript's session (R)."
  (interactive)
  (let ((view (or (agent-view) (user-error "Not an agent transcript"))))
    (agent-prompt--opening (lambda () (agent-draft-recall (vector-ref view 0)))))
  #f)
(define-command (agent-prompt-open #!optional draft)
  "Reopen a durable draft, including one whose buffer was killed."
  (interactive)
  (agent-prompt--opening (lambda () (agent-prompt--draft draft)))
  #f)
(define-command (agent-prompt-abandon #!optional draft)
  "Leave this draft view without sending or deleting the durable draft (C-c C-k)."
  (interactive)
  (let ((draft (agent-prompt--draft draft)))
    (agent-draft-leave draft)
    (agent-prompt--leave draft))
  #f)
(define-command (agent-prompt-preview #!optional draft)
  "Show the exact JSON content blocks and destinations that send will snapshot (C-c C-p)."
  (interactive)
  (agent-draft-preview (agent-prompt--draft draft))
  #f)
(when (bound? 'agent-draft-send)
  (define-command (agent-prompt-send #!optional draft)
    "Send the draft to its destinations, then leave its view (C-c C-c). Pressed on the device it sends at once; reached
any other way it asks a fresh y. Any failure retains the draft;
successful destinations are removed from it durably."
    (interactive)
    (let* ((draft (agent-prompt--draft draft)) (entry (agent-prompt--entry draft))
           (result (or (and entry (vector-ref entry 1)) (agent-draft-send draft))))
      (if (not result)
          (message "Prompt not sent")
          (begin
            (when entry (vector-set! entry 1 result))
            (agent-prompt--leave draft)
            (message (string-append "Prompt sent to " (string-join (vector-ref result 0) ", ") "; draft retained."
                                    (if (pair? (vector-ref result 2))
                                        (string-append " Possibly sent to " (string-join (vector-ref result 2) ", ")
                                                       "; will not resend.")
                                        ""))))))
    #f))
(define agent-prompt--done "(done choosing)")
(define-command (agent-prompt-targets #!optional draft)
  "Choose the draft's destinations one at a time from open transcripts and the session list, then (done choosing)."
  (interactive)
  (let ((draft (agent-prompt--draft draft)) (choices (agent-prompt--destinations)))
    (when (null? choices) (user-error "Open an agent session or the session list first"))
    (let loop ((chosen '()))
      (let ((left (filter (lambda (c) (not (memq (cdr c) chosen))) choices)))
        (let ((input (and (pair? left)
                          (completing-read (format #f "Add destination (~a chosen): " (length chosen))
                                           (append (if (null? chosen) '() (list agent-prompt--done)) (map car left))
                                           #f #t))))
          (if (or (not input) (equal? input agent-prompt--done))
              (message "Destinations: ~a" (string-join (agent-draft-targets draft (reverse chosen)) ", "))
              (loop (cons (cdr (assoc input left)) chosen)))))))
  #f)
(define-command (agent-prompt-attach-file)
  "Attach an agent-side file URI as a link, or embed an Edwin-side file; never pasted into prompt text."
  (interactive)
  (let* ((draft (agent-prompt--draft #f))
         (embed? (equal? (completing-read "Attach file (link/embed): " '("link" "embed") #f #t "link") "embed"))
         (file (if embed? (read-file-name "Embed Edwin file: ") (read-minibuffer-string "Agent-side absolute path or URI: ")))
         (mime (read-minibuffer-string "MIME type: " "text/plain")))
    (agent-draft-attach draft (vector file embed? mime)))
  (message "File attached as a resource")
  #f)
(define-command (agent-prompt-attach-buffer #!optional buffer)
  "Attach BUFFER, or the current buffer, to a draft as an immutable embedded resource."
  (interactive)
  (let ((source (or buffer (current-buffer))))
    (agent-draft-attach (agent-prompt--draft #f) source))
  (message "Buffer attached as a resource")
  #f)
(define-command (agent-prompt-attach-region)
  "Attach the current region to a draft as an immutable resource; it is never inserted into prompt text."
  (interactive)
  (agent-draft-attach (agent-prompt--draft #f) 'region)
  (message "Region attached as a resource")
  #f)

(define (agent-prompt--named) (agent-prompt--all agent-named-prompts))
(define-command (agent-prompt-save #!optional name)
  "Save the draft's exact text and resource blocks as a named reusable prompt."
  (interactive)
  (let* ((draft (agent-prompt--draft #f))
         (name (or name (completing-read "Save prompt as: " (map (lambda (n) (vector-ref n 1)) (agent-prompt--named))))))
    (agent-draft-save draft name)
    (message "Saved prompt ~a" name))
  #f)
(define-command (agent-prompt-load)
  "Reuse a named prompt and its resources in a new draft for the session shown here, or a chosen one."
  (interactive)
  (let ((names (agent-prompt--named)))
    (when (null? names) (user-error "No named prompts have been saved"))
    (let ((named (vector-ref (agent-prompt--pick "Reuse prompt: " names (lambda (n) (vector-ref n 1))) 0)))
      (agent-prompt--opening (lambda () (agent-draft (agent-prompt--target) named)))))
  #f)
(define-command (agent-prompt-list)
  "List saved prompt names; agent-prompt-load reuses one."
  (interactive)
  (let ((names (agent-prompt--named)) (buf (get-buffer-create "*Agent Named Prompts*")))
    (with-current-buffer buf
      (set-buffer-read-only! #f)
      (erase-buffer)
      (insert (if (null? names) "No named prompts have been saved.\n"
                  (apply string-append (map (lambda (n) (string-append (vector-ref n 1) "\n")) names))))
      (goto-char (point-min))
      (special-mode)
      (set-buffer-read-only! #t))
    (pop-to-buffer buf))
  #f)

(define agent-prompt--commands
  '(agent-prompt-compose agent-session-recall agent-prompt-open agent-prompt-abandon agent-prompt-preview
                         agent-prompt-targets agent-prompt-attach-file agent-prompt-attach-buffer agent-prompt-attach-region
                         agent-prompt-save agent-prompt-load agent-prompt-list))
(for-each (lambda (c) (set-command-cooperative! c) (put c 'evil-repeat 'abort))
          (if (bound? 'agent-draft-send) (cons 'agent-prompt-send agent-prompt--commands) agent-prompt--commands))
(for-each (lambda (binding) (define-key agent-prompt-mode-map (car binding) (cdr binding)))
          (append '(("C-c C-k" . agent-prompt-abandon) ("C-c C-p" . agent-prompt-preview))
                  (if (bound? 'agent-draft-send) '(("C-c C-c" . agent-prompt-send)) '())))
(for-each (lambda (binding) (define-key global-map (car binding) (cdr binding)))
          '(("C-c a p" . agent-prompt-compose) ("C-c a l" . agent-sessions) ("C-c a f" . agent-find)))
(define-key agent-transcript-mode-map "p" 'agent-prompt-compose)
(define-key agent-transcript-mode-map "R" 'agent-session-recall)
(define-key agent-sessions-mode-map "p" 'agent-prompt-compose)
(provide 'agent-prompts)
