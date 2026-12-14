;;; Brain's agenda and open tasks: how their lines are laid out, and the keys that change a task. The host
;;; reads the rows, keeps the revision each line showed and makes every change; a change names a row the
;;; agenda shows, and goes to Brain against that row's revision.

;; A task as the host gives it: #(REF TITLE STATE PRIORITY TAGS TRUST BY DUE SCHEDULED), each text on one line
;; and #f for one it has not.
(define (brain-task--text task k) (or (vector-ref task k) ""))
(define (brain-task--tags task)
  (let ((tags (filter (lambda (s) (not (string-null? s))) (vector-ref task 4))))
    (if (null? tags) "" (string-append ":" (string-join tags ":") ":"))))
(define (brain-task--state task)
  (let ((s (brain-task--text task 2))) (if (string-null? s) "todo" s)))
(define brain-task--date-rx (regexp "^([^T]*)T"))
(define (brain-task--date s) (regexp-replace brain-task--date-rx s "$1 "))
;; "due DAY" and "scheduled DAY", for the dates TASK has.
(define (brain-task--dates task)
  (append-map (lambda (k) (let ((v (brain-task--text task k)))
                            (if (string-null? v) '() (list (string-append (if (= k 7) "due " "scheduled ") (brain-task--date v))))))
              '(7 8)))
(define brain-task--time-rx (regexp "^\\d{4}-\\d{2}-\\d{2}T(\\d{2}:\\d{2})(?::\\d{2})?(Z|[+-]\\d{2}:\\d{2})?$"))
;; The time of day of a due or scheduled date as it is written, with its offset when it has one; "" for a day.
(define (brain-task--time s)
  (let ((m (regexp-match brain-task--time-rx s)))
    (if m (string-append (cadr m) (or (caddr m) "")) "")))

;; A line of the agenda is #(TEXT SPANS): SPANS is a list of START END FACE, one after the other. A heading is
;; TEXT in FACE.
(define (brain-agenda--heading text face) (vector text (list 0 (string-length text) face)))

;; A task's line: its reference, LABEL (why it is on this day; OVER marks one that is late), TIME, the state,
;; [#P], the title, :tags:, who made it when it is not the owner's and, with DATES, its dates; what is past
;; the 4096 characters the host takes for a line is not shown.
(define (brain-agenda--task-line task label over time dates)
  (let ((texts '()) (spans '()) (at 0)
        (title (brain-task--text task 1)) (priority (brain-task--text task 3))
        (tags (brain-task--tags task)) (by (brain-task--text task 6)))
    (define (put! s face)
      (let* ((s (if (> (+ at (string-length s)) 4096) (substring s 0 (- 4096 at)) s))
             (end (+ at (string-length s))))
        (when (and face (< at end)) (set! spans (cons* face end at spans)))
        (set! texts (cons s texts))
        (set! at end)))
    (put! "  " #f) (put! (string-pad (vector-ref task 0) 9) 'ref) (put! " " #f)
    (when label (put! (string-pad label 11) (if over 'over 'label)) (put! " " #f))
    (unless (string-null? time) (put! time 'time) (put! " " #f))
    (put! (string-upcase (brain-task--state task)) 'state) (put! " " #f)
    (unless (string-null? priority) (put! (string-append "[#" priority "]") 'pri) (put! " " #f))
    (put! (if (string-null? title) "(no title)" title) #f)
    (unless (string-null? tags) (put! "  " #f) (put! tags 'tags))
    (unless (or (equal? (vector-ref task 5) "owner") (string-null? by)) (put! "  " #f) (put! (string-append "by " by) 'dim))
    (when dates (for-each (lambda (d) (put! "  " #f) (put! d 'time)) (brain-task--dates task)))
    (vector (apply string-append (reverse texts)) (reverse spans))))

(define brain-agenda--ymd-rx (regexp "^(\\d{4})-(\\d{2})-(\\d{2})"))
;; How many days DAY, "YYYY-MM-DD", is before the day FROM; "" for no day.
(define (brain-agenda--late from day)
  (let ((m (and (string? day) (regexp-match brain-agenda--ymd-rx day))))
    (if m
        (number->string (- (notes--ordinal-of from) (apply notes--ordinal (map string->number (cdr m)))))
        "")))

;; The line of one task the agenda shows, #(TEXT SPANS): SECTION is overdue, dated or next on the week, #f on the
;; list of open tasks, WHY due or scheduled and DAY its day; FROM is the day the week starts. The host keeps
;; the line while none of these and nothing the line shows of TASK changes, and while this is not defined again:
;; this is what to define again to change a task's line, as a helper defined again is used only for the lines
;; laid out after.
(define (brain-agenda-task-line from section why day task)
  (case section
    ((overdue) (let ((late (brain-agenda--late from day)))
                 (brain-agenda--task-line task (if (equal? why "scheduled")
                                                   (string-append "Sched. " late "x:")
                                                   (string-append late " d. ago:"))
                                          #t "" #f)))
    ((dated) (let ((scheduled (equal? why "scheduled")))
               (brain-agenda--task-line task (if scheduled "Scheduled:" "Due:") #f
                                        (brain-task--time (brain-task--text task (if scheduled 8 7))) #f)))
    ((next) (brain-agenda--task-line task #f #f "" #f))
    (else (brain-agenda--task-line task #f #f "" #t))))

;; The week from FROM: what is overdue, each of DAYS days with what is due or scheduled on it, then the
;; next actions with no date.
(define (brain-agenda--week from days rows more)
  (let ((overdue '()) (next '()) (dated (make-string-hash-table)) (lines '()) (today #f))
    (define (add! line) (set! lines (cons line lines)))
    (do ((i (- (vector-length rows) 1) (- i 1))) ((< i 0))
      (let ((r (vector-ref rows i)))
        (case (vector-ref r 0)
          ((overdue) (set! overdue (cons i overdue)))
          ((next) (set! next (cons i next)))
          ((dated) (hash-table-set! dated (vector-ref r 2) (cons i (hash-table-ref/default dated (vector-ref r 2) '())))))))
    (add! (brain-agenda--heading (string-append "Agenda for " (number->string days) " days from " (notes--day-string from)
                                                (if more ", and more that are not shown" ""))
                                 'title))
    (unless (null? overdue)
      (add! (brain-agenda--heading "Overdue" 'head))
      (for-each add! overdue))
    (set! today (length lines))
    (do ((k 0 (+ k 1))) ((= k days))
      (let ((day (notes--add-days from k)))
        (add! (brain-agenda--heading (string-append (string-pad (notes--format-day "%A" day) 10) " "
                                                    (notes--format-day "%e %B %Y" day))
                                     (if (= k 0) 'today 'head)))
        (for-each add! (hash-table-ref/default dated (notes--day-string day) '()))))
    (unless (null? next)
      (add! (brain-agenda--heading "Next" 'head))
      (for-each add! next))
    (vector (list->vector (reverse lines)) today)))

;; The open states in the order the task list shows them, with their names; other states follow by theirs.
(define brain-agenda--open '(("next" . "Next") ("todo" . "To do") ("waiting" . "Waiting") ("hold" . "Hold") ("someday" . "Someday")))

;; Every open task by state. MORE: Brain has more than the rows.
(define (brain-agenda--list rows more)
  (let ((groups (make-string-hash-table)) (order (reverse (map car brain-agenda--open))) (lines '()))
    (do ((i 0 (+ i 1))) ((= i (vector-length rows)))
      (let ((state (brain-task--state (vector-ref (vector-ref rows i) 3))))
        (unless (member state order) (set! order (cons state order)))
        (hash-table-set! groups state (cons i (hash-table-ref/default groups state '())))))
    (set! lines (list (brain-agenda--heading (string-append "Open tasks (" (number->string (vector-length rows))
                                                            (if more ", and more that are not shown" "") ")")
                                             'title)))
    (for-each (lambda (state)
                (let ((is (hash-table-ref/default groups state '())) (name (assoc state brain-agenda--open)))
                  (unless (null? is)
                    (set! lines (append is
                                        (list (brain-agenda--heading (string-append (if name (cdr name) state) " ("
                                                                                    (number->string (length is)) ")")
                                                                     'head))
                                        lines)))))
              (reverse order))
    (vector (list->vector (reverse lines)) #f)))

;; What the agenda shows, in order, for the host to show: #(LINES TODAY), each line a heading #(TEXT SPANS) with
;; each FACE in SPANS one of title head today ref label over time state pri tags dim, or the index of a row, whose
;; line brain-agenda-task-line lays out; TODAY is the line to start on, or #f. VIEW is week or list; FROM the day
;; the week starts; ROWS #(SECTION WHY DAY TASK), SECTION overdue, dated or next, or #f on the list; MORE says
;; Brain has more than the rows.
(define (brain-agenda-layout view from days rows more)
  (if (eq? view 'list) (brain-agenda--list rows more) (brain-agenda--week from days rows more)))

;; One key of KEYS, read with PROMPT.
(define (brain-task--key prompt keys)
  (let* ((event (read-editor-key prompt)) (key (vector-ref event 0)))
    (when (member key '("C-g" "ESC")) (keyboard-quit))
    (if (member (vector-ref event 1) keys) (vector-ref event 1) (user-error "Invalid key ~a" key))))
(define brain-task--states
  '(("t" . "todo") ("n" . "next") ("w" . "waiting") ("h" . "hold") ("s" . "someday") ("d" . "done") ("c" . "cancelled")))
(define (brain-task-read-state)
  (cdr (assoc (brain-task--key "State: [t]odo [n]ext [w]aiting [h]old [s]omeday [d]one [c]ancelled " (map car brain-task--states))
              brain-task--states)))
;; "A", "B" or "C", or #f for none.
(define (brain-task-read-priority)
  (let ((k (brain-task--key "Priority: [a] [b] [c], space for none " '("a" "b" "c" "A" "B" "C" " "))))
    (if (equal? k " ") #f (string-upcase k))))
(define (brain-task--given x what)
  (let ((s (if (string? x) (string-trim x) "")))
    (if (string-null? s) (user-error "No ~a" what) s)))

;; Change TASK, a row or the id of a task the agenda shows, or the task at point: FIELDS, an alist, go to Brain
;; against the revision its row showed, and the echo area says what SAY makes of the task Brain answers.
(define (brain-task--change task fields say)
  (let* ((answer (%brain-task-change (%brain-agenda-row (or task #f)) fields))
         (task (vector-ref answer 1)) (refresh (vector-ref answer 3)))
    (message "~a" (string-append (vector-ref task 0) ": " (say task) (vector-ref answer 2)
                                 (if refresh (string-append "; the agenda is not refreshed (r asks again): " refresh) "")))
    #f))
;; How a change that was not made is said: OUTCOME is #(KIND REPORT), KIND unknown when Brain may have made
;; it. The host refuses the change whatever this does, and takes no other until the agenda is read again.
(define (brain-task-change-outcome row outcome)
  (if (eq? (vector-ref outcome 0) 'unknown)
      (user-error "Brain may have made this change: ~a; r asks brain again" (vector-ref outcome 1))
      (user-error "~a" (vector-ref outcome 1))))

;; The view brain-agenda shows when it is given no key: week or list, read after the window it shows it from.
(define (brain-agenda-read-view)
  (if (equal? (brain-task--key "Agenda: [a] agenda  [t] all open tasks " '("a" "t")) "t") 'list 'week))
(define-command (brain-agenda #!optional key)
  "Show brain's tasks: with KEY \"a\" the agenda of the week from today (what is overdue, each day, the next actions), with \"t\" every open task by state (SPC m a)."
  (interactive)
  (%brain-agenda-show (and key (if (string-prefix? "t" key) 'list 'week))))
(define-command (brain-agenda-redo)
  "Ask brain again for what the agenda shows (r, g r)."
  (interactive)
  (%brain-agenda-redo))

;; TASK in the commands below is a task the agenda shows, as a row or its id; the task at point when it is not
;; given. A command that asks for more takes the row at point before it asks, so the change goes against
;; what that row showed when its key was pressed.
(define-command (brain-task-state state #!optional task)
  "Set the state of the task at point: todo, next, waiting, hold, someday, done or cancelled (t)."
  (interactive (let ((row (%brain-agenda-row))) (list (brain-task-read-state) row)))
  (brain-task--change task (list (cons "state" (brain-task--given state "state"))) brain-task--state))
(define-command (brain-task-done #!optional task)
  "Close the task at point as done. A task that repeats moves to its next date instead (x)."
  (interactive)
  (brain-task--change task '(("state" . "done"))
                      (lambda (x)
                        (cond ((equal? (brain-task--state x) "done") "done")
                              ((null? (brain-task--dates x)) (string-append "done; it repeats, " (brain-task--state x)))
                              (else (string-append "done; it repeats, " (string-join (brain-task--dates x) ", ")))))))
;; Set FIELD (due or scheduled) of TASK to WHEN, or clear it for #f.
(define (brain-task--set-date field k when task)
  (brain-task--change task (list (cons field (and when (brain-task--given when "date"))))
                      (lambda (x)
                        (let ((v (brain-task--text x k)))
                          (if (string-null? v) (string-append "not " field) (string-append field " " (brain-task--date v)))))))
(define (brain-task--when prompt)
  (let ((row (%brain-agenda-row))) (list (and (not (vector? current-prefix-arg)) (notes--read-when prompt)) row)))
(define-command (brain-task-schedule when #!optional task)
  "Set when the task at point is scheduled: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f, or C-u, it has none (s)."
  (interactive (brain-task--when "Schedule on (default today): "))
  (brain-task--set-date "scheduled" 8 when task))
(define-command (brain-task-due when #!optional task)
  "Set when the task at point is due: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f, or C-u, it has none (d)."
  (interactive (brain-task--when "Due on (default today): "))
  (brain-task--set-date "due" 7 when task))
(define-command (brain-task-priority priority #!optional task)
  "Set the priority of the task at point: \"A\", \"B\" or \"C\", or #f for none (p)."
  (interactive (let ((row (%brain-agenda-row))) (list (brain-task-read-priority) row)))
  (brain-task--change task (list (cons "priority" (and priority (brain-task--given priority "priority"))))
                      (lambda (x)
                        (let ((p (brain-task--text x 3)))
                          (if (string-null? p) "no priority" (string-append "priority " p))))))
(define-command (brain-task-title title #!optional task)
  "Give the task at point the title TITLE (e)."
  (interactive (let ((row (%brain-agenda-row)))
                 (list (read-minibuffer-string "Title: " (brain-task--text (%brain-task-row-data row) 1)) row)))
  (brain-task--change task (list (cons "title" (brain-task--given title "title"))) (lambda (x) (brain-task--text x 1))))
(define-command (brain-task-tag tags #!optional task)
  "Change the tags of the task at point: TAGS is words with spaces between, where +a or a adds the tag a and -b removes the tag b (:)."
  (interactive (let ((row (%brain-agenda-row))) (list (read-minibuffer-string "Tags (+a -b): " "") row)))
  (let loop ((words (regexp-split (regexp "\\s+") (brain-task--given tags "tags"))) (add '()) (remove '()))
    (if (null? words)
        (brain-task--change task
                            (append (if (null? add) '() (list (cons "add_tags" (reverse add))))
                                    (if (null? remove) '() (list (cons "remove_tags" (reverse remove)))))
                            (lambda (x)
                              (let ((s (brain-task--tags x))) (if (string-null? s) "no tags" s))))
        (let* ((w (car words)) (sign (memv (string-ref w 0) '(#\+ #\-)))
               (tag (if sign (substring w 1 (string-length w)) w)))
          (when (string-null? tag) (user-error "~a names no tag" w))
          (if (eqv? (string-ref w 0) #\-)
              (loop (cdr words) add (cons tag remove))
              (loop (cdr words) (cons tag add) remove))))))

(for-each (lambda (c) (put c 'evil-repeat 'abort) (set-command-cooperative! c))
          '(brain-agenda brain-agenda-redo brain-task-state brain-task-done brain-task-schedule brain-task-due
                         brain-task-priority brain-task-title brain-task-tag))
(provide 'brain-agenda)
