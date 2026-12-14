;;; Brain nodes: the node picker, links and backlinks. The host keeps the route, credentials and opening;
;;; a session's queries come back as plain rows with their route generation and request serial.

;; Rows: titles #(ID KIND TITLE ALIAS PATH TAGS); a node #(ID KIND TITLE LINKS), each link #(REL ID KIND TITLE).
(define brain--limit 50)
(define brain--debounce-ms 120)
(define brain--follow-ms 200)
(define brain--backlinks "*brain-backlinks*")

;; A label on one line: a line break or a control character would break a candidate or a heading, and one
;; that turns the direction of text would draw a line as another.
(define brain--control (regexp "[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]+"))
(define (brain--one-line s) (string-trim (regexp-replace brain--control s " ")))
(define (brain--tag-text tags)
  (let ((ts (filter (lambda (t) (not (string-null? t))) (map brain--one-line tags))))
    (if (null? ts) "" (string-append ":" (string-join ts ":") ":"))))
;; Brackets in a label become parentheses, so it cannot end a Markdown link.
(define (brain-link label ref)
  (let ((text (regexp-replace (regexp "\\]") (regexp-replace (regexp "\\[") (brain--one-line label) "(") ")")))
    (string-append "[" (if (string-null? text) ref text) "](brain:" ref ")")))

;; A query of SESSION, waited for; its future fails once the session has ended.
(define (brain--ask session query) (vector-ref (future-wait (brain-query session query)) 2))
(define (brain--titles session text) (vector->list (brain--ask session (vector 'titles text #f brain--limit))))
(define (brain--node session ref) (vector-ref (brain--ask session (vector 'node ref)) 0))
;; Whether REPLY answers the latest query of SESSION on its current route.
(define (brain--latest? session reply)
  (let ((state (brain-session-state session)))
    (and state (= (vector-ref state 0) (vector-ref reply 0)) (= (vector-ref state 1) (vector-ref reply 1)))))
(define (brain--call-with-session f)
  (let ((session (brain-attach)))
    (when (eq? session 'unavailable)
      (user-error "This frame cannot run the Brain CLI. Use desktop `edwin` to run it locally."))
    (dynamic-wind (lambda () #f) (lambda () (f session)) (lambda () (brain-detach session)))))

;; The picker's labels in Brain's order, as (LABEL . ROW). A row goes by the alias that matched, else by its
;; title. Where two rows share a label they take their kind, and where that is shared too, the end of their ID.
(define (brain--counts labels)
  (let ((n (make-string-hash-table)))
    (for-each (lambda (l) (hash-table-set! n l (+ 1 (hash-table-ref/default n l 0)))) labels)
    n))
(define (brain--id-tail id)
  (let ((hex (regexp-replace (regexp "[^0-9a-f]" "i") id "")))
    (substring hex (max 0 (- (string-length hex) 8)) (string-length hex))))
(define (brain--label-rows rows)
  (let* ((base (map (lambda (r) (brain--one-line (or (vector-ref r 3) (vector-ref r 2)))) rows))
         (shared (brain--counts base))
         (kinded (map (lambda (l r) (if (> (hash-table-ref shared l) 1) (string-append l " (" (vector-ref r 1) ")") l)) base rows))
         (still (brain--counts kinded))
         (seen (make-string-hash-table)))
    (let loop ((rows rows) (base base) (kinded kinded) (out '()))
      (if (null? rows) (reverse out)
          (let* ((r (car rows))
                 (label (if (> (hash-table-ref still (car kinded)) 1)
                            (string-append (car base) " (" (vector-ref r 1) " " (brain--id-tail (vector-ref r 0)) ")")
                            (car kinded))))
            (if (hash-table-contains? seen label)
                (loop (cdr rows) (cdr base) (cdr kinded) out)
                (begin (hash-table-set! seen label #t)
                       (loop (cdr rows) (cdr base) (cdr kinded) (cons (cons label r) out)))))))))
;; The kind, then where a note is (and its title, when the label is an alias) or the tags of anything else.
(define (brain--annotation r)
  (if (not r) ""
      (string-append (string-pad (vector-ref r 1) 10) " "
                     (if (equal? (vector-ref r 1) "note")
                         (string-append (or (vector-ref r 4) "")
                                        (if (vector-ref r 3) (string-append "  → " (brain--one-line (vector-ref r 2))) ""))
                         (brain--tag-text (vector-ref r 5))))))
(define (brain--named rows text)
  (let ((t (string-downcase text)))
    (find (lambda (r) (or (string=? (string-downcase (vector-ref r 2)) t)
                          (and (vector-ref r 3) (string=? (string-downcase (vector-ref r 3)) t))))
          rows)))
(define brain--task-ref (regexp "^task:(?:\\d{8}-\\d{6}|\\d+)$"))

;; Read a node as (REF . TITLE), REF #f for a new title. Brain is asked once typing rests; only the reply to
;; the latest question on the session's route is shown. RET takes a highlight moved onto a row, a typed task
;; reference, a row of the reply for what was typed, or else asks Brain afresh for the typed title.
(define (brain--pick session prompt initial)
  (let* ((seed (brain--titles session initial))
         (shown (brain--label-rows seed)) (answered initial) (typed initial) (timer #f) (pending #f))
    (define (current?) (or (string=? typed answered) (assoc typed shown)))
    (define (supersede)
      (when timer (timer) (set! timer #f))
      (when pending (future-cancel pending) (set! pending #f)))
    (define (ask text publish flash)
      (set! timer #f)
      (let ((f (brain-query session (vector 'titles text #f brain--limit))))
        (set! pending f)
        (guard (e (else (when (eq? pending f) (set! pending #f) (flash (error-message e)))))
          (let ((reply (future-wait f)))
            (when (and (eq? pending f) (brain--latest? session reply))
              (set! pending #f)
              (let* ((rows (vector->list (vector-ref reply 2)))
                     (old (filter (lambda (r) (not (find (lambda (n) (equal? (vector-ref n 0) (vector-ref r 0))) rows))) seed)))
                (set! shown (brain--label-rows (append rows old)))
                (set! answered text)
                (publish (list->vector (map car shown)) (list->vector (map cdr shown)))))))))
    (define (change text publish flash)
      (set! typed text)
      (supersede)
      (unless (current?)
        (set! timer (%brain-debounce brain--debounce-ms (lambda () (ask text publish flash))))))
    (let* ((read (%brain-read-node prompt initial (list->vector (map car shown)) (list->vector (map cdr shown))
                                    change brain--annotation supersede))
           (text (vector-ref read 0)) (row (vector-ref read 1)) (input (string-trim typed))
           (pick (lambda (r) (cons (vector-ref r 0) (vector-ref r 2)))))
      (cond ((and row (vector-ref read 2)) (pick row))
            ((regexp-match brain--task-ref input) (cons input input))
            (else
             (let* ((timely (current?)) (name (if timely (string-trim text) input)))
               (cond ((and timely row) (pick row))
                     ((string-null? name) (cons #f name))
                     (else (let* ((rows (brain--titles session name))
                                  (hit (or (brain--named rows name) (and (not timely) (pair? rows) (car rows)))))
                             (if hit (pick hit) (cons #f name)))))))))))

(define-command (brain-node-find ref #!optional title)
  "Open the node REF in Brain: a projected note as its file, a held note as editable Markdown, anything else as a record. With REF #f, capture and visit a Markdown note titled TITLE."
  (interactive (let ((choice (brain--call-with-session (lambda (s) (brain--pick s "Node: " ""))))) (list (car choice) (cdr choice))))
  (%brain-open ref (and (string? title) title)))

(define-command (brain-node-insert ref #!optional title beg end description)
  "Insert a Markdown link to REF. With REF #f, create a Markdown note titled TITLE, or a held Brain note inheriting the journal’s hiding tags when linking from a journal. With BEG and END, replace that range and use DESCRIPTION as the label."
  (interactive
   (begin
     (when (buffer-read-only? (current-buffer)) (signal 'buffer-read-only (current-buffer)))
     (let* ((range (and (evil-visual-kind) (evil-visual-range)))
            (text (and range (buffer-substring (car range) (cadr range))))
            (journal (%brain-journal-read-link))
            (choice (if journal (cons (vector-ref journal 0) (vector-ref journal 1))
                        (brain--call-with-session (lambda (s) (brain--pick s "Node: " (or text "")))))))
       (list (car choice) (cdr choice) (and range (car range)) (and range (cadr range)) text))))
  (let ((buffer (current-buffer)) (label (and (string? description) (not (string-null? description)) description)))
    ;; Before a note is made for a link that cannot be written.
    (when (buffer-read-only? buffer) (signal 'buffer-read-only buffer))
    (let* ((ref (and (string? ref) (not (string-null? (string-trim ref))) (string-trim ref)))
           (target (or (%brain-journal-link-target ref title description)
                       (if ref
                           (let ((n (brain--call-with-session (lambda (s) (brain--node s ref)))))
                             (vector (vector-ref n 0) (vector-ref n 2)))
                           (let ((name (string-trim (if (string? title) title ""))))
                             (when (string-null? name) (user-error "No title"))
                             (vector (string-append "markdown-id:" (vector-ref (notes--capture name) 0)) name)))))
           (text (brain-link (or label (vector-ref target 1)) (vector-ref target 0))))
      (with-current-buffer buffer
        (when (integer? beg) (delete-region beg end) (goto-char beg))
        (insert text))))
  #f)
(put 'brain-node-insert 'input-at-origin 'snapshot)

;; The backlinks window: what Brain says links to the note at point, beside it, following point.
(define brain--backlinks-session #f)
(define brain--wanted #f)
(define brain--follow-timer #f)
(define (brain--links-text title links)
  (let ((groups (list (cons "linked from" '()))))
    (vector-for-each
     (lambda (l)
       (let ((g (assoc (vector-ref l 0) groups)))
         (if g (set-cdr! g (cons l (cdr g))) (set! groups (append groups (list (list (vector-ref l 0) l)))))))
     links)
    (string-append
     "# " (brain--one-line title) "\n\n"
     (string-join
      (map (lambda (g)
             (string-join
              (cons (format #f "## ~a (~a)" (if (equal? (car g) "linked from") "Backlinks"
                                                (regexp-replace (regexp "_") (brain--one-line (car g)) " "))
                            (length (cdr g)))
                    (map (lambda (l) (string-append "- " (brain-link (vector-ref l 3) (vector-ref l 1)) " · " (brain--one-line (vector-ref l 2))))
                         (reverse (cdr g))))
              "\n"))
           groups)
      "\n\n")
     "\n")))
;; A note Brain does not know is said in the window: point moving through it must not raise an error each step.
(define (brain--backlinks-text session ref refused-only?)
  (guard (e ((or (not refused-only?) (eq? (error-kind e) 'brain-refused))
             (string-append "# " (brain--one-line ref) "\n\n" (error-message e) "\n")))
    (let ((n (brain--node session ref))) (brain--links-text (vector-ref n 2) (vector-ref n 3)))))
(define (brain--backlinks-session!)
  (unless (and brain--backlinks-session (brain-session-state brain--backlinks-session))
    (let ((s (brain-attach)))
      (when (eq? s 'unavailable) (user-error "This frame cannot run the Brain CLI. Use desktop `edwin` to run it locally."))
      (set! brain--backlinks-session s)))
  brain--backlinks-session)
(define (brain--stop-following)
  (when brain--follow-timer (brain--follow-timer) (set! brain--follow-timer #f))
  (when brain--backlinks-session (brain-detach brain--backlinks-session) (set! brain--backlinks-session #f)))

(define-command (brain-backlinks)
  "Show what links to the note at point, as brain has it, in a side window that follows point, or hide that window: RET there opens a link, q closes it (SPC n r b, C-c n l)."
  (interactive)
  (let* ((rb (get-buffer brain--backlinks)) (w (and rb (get-buffer-window rb))))
    (if w
        (begin (brain--stop-following)
               (if (> (length (window-list)) 1)
                   (let ((sel (selected-window))) (select-window w) (delete-window) (unless (eq? sel w) (select-window sel)))
                   (quit-window)))
        (let ((ref (%brain-note-ref)))
          (unless ref (user-error "No identified Markdown note at point"))
          (brain--stop-following)
          (let* ((session (brain--backlinks-session!)) (text (brain--backlinks-text session ref #t)) (rb (get-buffer-create brain--backlinks)))
            (%brain-show rb text)
            (with-current-buffer rb (goto-char 1))
            (set! brain--wanted ref)
            (%brain-side-window rb)))))
  #f)

;; After a command, once point rests in another note, ask for its backlinks; an overtaken answer is dropped.
(define (brain--follow)
  (let ((rb (get-buffer brain--backlinks)))
    (when (and rb brain--backlinks-session (get-buffer-window rb) (not (eq? (window-buffer) rb)))
      (let ((ref (%brain-note-ref)))
        (when (and ref (not (equal? ref brain--wanted)))
          (set! brain--wanted ref)
          (when brain--follow-timer (brain--follow-timer))
          (set! brain--follow-timer
                (%brain-debounce
                 brain--follow-ms
                 (lambda ()
                   (set! brain--follow-timer #f)
                   (let ((session brain--backlinks-session))
                     (when (and session (brain-session-state session) (get-buffer-window rb))
                       (let ((text (brain--backlinks-text session ref #f)))
                         (when (and (eq? session brain--backlinks-session) (equal? ref brain--wanted) (get-buffer-window rb))
                           (%brain-show rb text)))))))))))))
(add-hook! 'post-command-hook brain--follow)

(define-command (brain-follow)
  "Open the link at point, or the first link of the line (RET in a brain buffer). From the backlinks window it opens in the window beside it."
  (interactive)
  (let ((target (%brain-line-link)))
    (unless target (user-error "No link on this line"))
    (when (equal? (buffer-name) brain--backlinks)
      (let ((others (filter (lambda (w) (not (eq? (window-buffer w) (current-buffer)))) (window-list))))
        (unless (null? others) (select-window (car others)))))
    (%markdown-open-link target)))

(for-each (lambda (c) (put c 'evil-repeat 'abort) (set-command-cooperative! c))
          '(brain-node-find brain-node-insert brain-backlinks brain-follow))
(provide 'brain-nodes)
