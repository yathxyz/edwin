;;; Documents of second-brain: the picker, links and backlinks. The host keeps the way second-brain is asked and opens documents;
;;; a session's queries come back as plain rows with their route generation and request serial.

;; Rows: titles #(ID TITLE PLACE TAGS NAMED?), NAMED? #f for one that has what was typed only in its text; a node
;; #(ID TITLE LINKS), each link #(SECTION TARGET-or-#f TITLE NOTE).
(define brain--limit 50)
(define brain--debounce-ms 120)
(define brain--follow-ms 200)
(define brain--backlinks "*second-brain-backlinks*")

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
    (string-append "[" (if (string-null? text) ref text) "](id:" ref ")")))

;; A query of SESSION, waited for; its future fails once the session has ended.
(define (brain--ask session query) (vector-ref (future-wait (brain-query session query)) 2))
(define (brain--titles session text) (vector->list (brain--ask session (vector 'titles text brain--limit))))
(define (brain--node session ref) (vector-ref (brain--ask session (vector 'node ref)) 0))
;; Whether REPLY answers the latest query of SESSION on its current route.
(define (brain--latest? session reply)
  (let ((state (brain-session-state session)))
    (and state (= (vector-ref state 0) (vector-ref reply 0)) (= (vector-ref state 1) (vector-ref reply 1)))))
(define (brain--call-with-session f)
  (%brain-require)
  (let ((session (brain-attach)))
    (dynamic-wind (lambda () #f) (lambda () (f session)) (lambda () (brain-detach session)))))

;; The picker's labels in second-brain's order, as (LABEL . ROW): its title. Where two rows share a title they take their
;; tags, and where those are shared too, the end of their ID.
(define (brain--counts labels)
  (let ((n (make-string-hash-table)))
    (for-each (lambda (l) (hash-table-set! n l (+ 1 (hash-table-ref/default n l 0)))) labels)
    n))
(define (brain--id-tail id)
  (let ((hex (regexp-replace (regexp "[^0-9a-f]" "i") id "")))
    (substring hex (max 0 (- (string-length hex) 8)) (string-length hex))))
(define (brain--label-rows rows)
  (let* ((base (map (lambda (r) (brain--one-line (vector-ref r 1))) rows))
         (shared (brain--counts base))
         (tagged (map (lambda (l r) (if (> (hash-table-ref shared l) 1) (string-append l " (" (brain--about r) ")") l)) base rows))
         (still (brain--counts tagged))
         (seen (make-string-hash-table)))
    (let loop ((rows rows) (base base) (tagged tagged) (out '()))
      (if (null? rows) (reverse out)
          (let* ((r (car rows))
                 (label (if (> (hash-table-ref still (car tagged)) 1)
                            (string-append (car base) " (" (string-trim (string-append (brain--about r) " " (brain--id-tail (vector-ref r 0)))) ")")
                            (car tagged))))
            (if (hash-table-contains? seen label)
                (loop (cdr rows) (cdr base) (cdr tagged) out)
                (begin (hash-table-set! seen label #t)
                       (loop (cdr rows) (cdr base) (cdr tagged) (cons (cons label r) out)))))))))
;; What a row is: where it is kept when it is no document, and its tags.
(define (brain--about r)
  (string-trim (string-append (if (equal? (vector-ref r 2) "document") "" (string-append (brain--one-line (vector-ref r 2)) " "))
                              (brain--tag-text (vector-ref r 3)))))
(define (brain--annotation r) (if r (brain--about r) ""))
(define (brain--named rows text)
  (let ((t (string-downcase text)))
    (find (lambda (r) (string=? (string-downcase (vector-ref r 1)) t)) rows)))
(define brain--task-ref (regexp "^task:(?:\\d{8}-\\d{6}|\\d+)$"))

;; Read a node as (REF . TITLE), REF #f for a new title. second-brain is asked once typing rests; only the reply to
;; the latest question on the session's route is shown. RET takes a highlight moved onto a row, a typed task
;; reference, a row of the reply for what was typed, or else asks second-brain afresh for the typed title.
(define (brain--pick session prompt initial)
  (let* ((shown (brain--label-rows (brain--titles session initial))) (answered initial) (typed initial) (timer #f) (pending #f))
    (define (current?) (or (string=? typed answered) (assoc typed shown)))
    (define (supersede)
      (when timer (timer) (set! timer #f))
      (when pending (future-cancel pending) (set! pending #f)))
    (define (ask text publish flash)
      (set! timer #f)
      (let ((f (brain-query session (vector 'titles text brain--limit))))
        (set! pending f)
        (guard (e (else (when (eq? pending f) (set! pending #f) (flash (error-message e)))))
          (let ((reply (future-wait f)))
            (when (and (eq? pending f) (brain--latest? session reply))
              (set! pending #f)
              (set! shown (brain--label-rows (vector->list (vector-ref reply 2))))
              (set! answered text)
              (publish (list->vector (map car shown)) (list->vector (map cdr shown))))))))
    (define (change text publish flash)
      (set! typed text)
      (supersede)
      (unless (current?)
        (set! timer (%brain-debounce brain--debounce-ms (lambda () (ask text publish flash))))))
    (let* ((read (%brain-read-node prompt initial (list->vector (map car shown)) (list->vector (map cdr shown))
                                   change brain--annotation supersede))
           (text (vector-ref read 0)) (row (vector-ref read 1)) (input (string-trim typed))
           (pick (lambda (r) (cons (vector-ref r 0) (vector-ref r 1)))))
      (cond ((and row (vector-ref read 2)) (pick row))
            ((regexp-match brain--task-ref input) (cons input input))
            (else
             (let* ((timely (current?)) (name (if timely (string-trim text) input)))
               (cond ((and timely row (vector-ref row 4)) (pick row))
                     ((string-null? name) (cons #f name))
                     (else (let* ((rows (brain--titles session name))
                                  (hit (or (brain--named rows name) (and (not timely) (pair? rows) (vector-ref (car rows) 4) (car rows)))))
                             (if hit (pick hit) (cons #f name)))))))))))

;; The same choice from a journal entry J: the title is asked for alone, kept in no history and searched on RET, so
;; the entry's text is in no question.
(define (brain--pick-from-journal session j)
  (let ((name (string-trim (read-minibuffer-string (string-append "Title (RET searches; a new document copies the selection and " (vector-ref j 1) "): ") "" #f #f))))
    (cond ((string-null? name) (user-error "No title"))
          ((regexp-match brain--task-ref name) (cons name name))
          (else (let ((hit (brain--named (brain--titles session name) name)))
                  (if hit (cons (vector-ref hit 0) (vector-ref hit 1)) (cons #f name)))))))

(define-command (second-brain-node-find ref #!optional title)
  "Open the document REF in second-brain as editable Markdown; a file or an address opens as a record. With REF #f, start a new document titled TITLE from one of note-capture-templates; second-brain gets it on its first save."
  (interactive (let ((choice (brain--call-with-session (lambda (s) (brain--pick s "Document: " ""))))) (list (car choice) (cdr choice))))
  (if (and (string? ref) (not (string-null? (string-trim ref))))
      (%brain-open ref)
      (let ((new (notes--capture title)))
        (%brain-note-draft title (vector-ref new 0) (vector-ref new 1) (vector-ref new 2)))))

(define-command (second-brain-node-insert ref #!optional title beg end description)
  "Insert a Markdown link to the document REF. With REF #f, make one titled TITLE at once: from one of note-capture-templates, or, linking from a journal entry, with DESCRIPTION as its text and the tags that hide the entry. With BEG and END, replace that range and use DESCRIPTION as the label."
  (interactive
   (begin
     (when (buffer-read-only? (current-buffer)) (signal 'buffer-read-only (current-buffer)))
     (let* ((range (and (evil-visual-kind) (evil-visual-range)))
            (text (and range (buffer-substring (car range) (cadr range))))
            (journal (%brain-journal-privacy))
            (choice (brain--call-with-session
                     (lambda (s) (if journal (brain--pick-from-journal s journal) (brain--pick s "Document: " (or text "")))))))
       (list (car choice) (cdr choice) (and range (car range)) (and range (cadr range)) text))))
  (let ((buffer (current-buffer)) (label (and (string? description) (not (string-null? description)) description)))
    ;; Before a document is made for a link that cannot be written.
    (when (buffer-read-only? buffer) (signal 'buffer-read-only buffer))
    (let* ((ref (and (string? ref) (not (string-null? (string-trim ref))) (string-trim ref)))
           (target (cond (ref (brain--call-with-session (lambda (s) (brain--node s ref))))
                         ((%brain-journal-privacy) (%brain-note-create title (or label "") '("note")))
                         (else (let ((new (notes--capture title))) (%brain-note-create title (vector-ref new 0) (vector-ref new 2))))))
           (text (brain-link (or label (vector-ref target 1)) (vector-ref target 0))))
      (with-current-buffer buffer
        (when (integer? beg) (delete-region beg end) (goto-char beg))
        (insert text))))
  #f)
(put 'second-brain-node-insert 'input-at-origin 'snapshot)

;; The backlinks window: what second-brain says links to the note at point, beside it, following point.
(define brain--backlinks-session #f)
(define brain--wanted #f)
(define brain--follow-timer #f)
(define (brain--links-text title links)
  (let ((groups (list (list "Backlinks"))))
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
              (cons (format #f "## ~a (~a)" (car g) (length (cdr g))) (map brain--link-line (reverse (cdr g))))
              "\n"))
           groups)
      "\n\n")
     "\n")))
(define (brain--link-line l)
  (let ((target (vector-ref l 1)) (title (vector-ref l 2)) (note (brain--one-line (vector-ref l 3))))
    (string-append "- " (cond ((not target) (brain--one-line title))
                              ((string-prefix? "id:" target) (brain-link title (substring target 3 (string-length target))))
                              (else target))
                   (if (string-null? note) "" (string-append " · " note)))))
;; A note second-brain does not know is said in the window: point moving through it must not raise an error each step.
(define (brain--backlinks-text session ref refused-only?)
  (guard (e ((or (not refused-only?) (eq? (error-kind e) 'brain-refused))
             (string-append "# " (brain--one-line ref) "\n\n" (error-message e) "\n")))
    (let ((n (brain--node session ref))) (brain--links-text (vector-ref n 1) (vector-ref n 2)))))
(define (brain--backlinks-session!)
  (unless (and brain--backlinks-session (brain-session-state brain--backlinks-session))
    (%brain-require)
    (set! brain--backlinks-session (brain-attach)))
  brain--backlinks-session)
(define (brain--stop-following)
  (when brain--follow-timer (brain--follow-timer) (set! brain--follow-timer #f))
  (when brain--backlinks-session (brain-detach brain--backlinks-session) (set! brain--backlinks-session #f)))

(define-command (second-brain-backlinks)
  "Show what links to the note at point, as second-brain has it, in a side window that follows point, or hide that window: RET there opens a link, q closes it (SPC n r b, C-c n l)."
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
    (when (and rb brain--backlinks-session (%brain-command-level?)
               (get-buffer-window rb) (not (eq? (window-buffer) rb)))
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
                         (when (and (eq? session brain--backlinks-session) (brain-session-state session)
                                    (equal? ref brain--wanted) (get-buffer-window rb))
                           (%brain-show rb text)))))))))))))
(add-hook! 'post-command-hook brain--follow)

(define-command (second-brain-follow)
  "Open the link at point, or the first link of the line (RET in a second-brain buffer). From the backlinks window it opens in the window beside it."
  (interactive)
  (let ((target (%brain-line-link)))
    (unless target (user-error "No link on this line"))
    (when (equal? (buffer-name) brain--backlinks)
      (%brain-select-beside (current-buffer)))
    (%markdown-open-link target)))

(for-each (lambda (c) (put c 'evil-repeat 'abort) (set-command-cooperative! c))
          '(second-brain-node-find second-brain-node-insert second-brain-backlinks second-brain-follow))
(provide 'brain-nodes)
