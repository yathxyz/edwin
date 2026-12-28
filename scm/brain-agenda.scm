;;; second-brain's agenda and open tasks: how their lines are laid out, and the keys that change a task. The host
;;; reads the rows and makes every change; a change names a row the agenda shows, and goes to second-brain against what
;;; that row showed.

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

;; Every open task by state. MORE: second-brain has more than the rows.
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
;; second-brain has more than the rows.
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

;; Change TASK, a row or the id of a task the agenda shows, or the task at point: FIELDS, an alist, go to second-brain
;; against what its row showed, and the echo area says what SAY makes of the task then.
(define (brain-task--change task fields say)
  (let* ((answer (%brain-task-change (%brain-agenda-row (or task #f)) fields))
         (task (vector-ref answer 0)))
    (message "~a" (brain-task--refreshed (string-append (vector-ref task 0) ": " (say task) (vector-ref answer 1)) (vector-ref answer 2)))
    #f))
;; The view second-brain-agenda shows when it is given no key: week or list, read after the window it shows it from.
(define (brain-agenda-read-view)
  (if (equal? (brain-task--key "Agenda: [a] agenda  [t] all open tasks " '("a" "t")) "t") 'list 'week))
(define-command (second-brain-agenda #!optional key)
  "Show second-brain's tasks: with KEY \"a\" the agenda of the week from today (what is overdue, each day, the next actions), with \"t\" every open task by state (SPC m a)."
  (interactive)
  (%brain-agenda-show (and key (if (string-prefix? "t" key) 'list 'week))))
(define-command (second-brain-agenda-redo)
  "Ask second-brain again for what the agenda shows (r, g r)."
  (interactive)
  (%brain-agenda-redo))

;; TASK in the commands below is a task the agenda shows, as a row or its id; the task at point when it is not
;; given. A command that asks for more takes the row at point before it asks, so the change goes against
;; what that row showed when its key was pressed.
(define-command (second-brain-task-state state #!optional task)
  "Set the state of the task at point: todo, next, waiting, hold, someday, done or cancelled (t)."
  (interactive (let ((row (%brain-agenda-row))) (list (brain-task-read-state) row)))
  (brain-task--change task (list (cons "state" (brain-task--given state "state"))) brain-task--state))
(define-command (second-brain-task-done #!optional task)
  "Close the task at point as done (x)."
  (interactive)
  (brain-task--change task '(("state" . "done")) brain-task--state))
;; Set FIELD (due or scheduled) of TASK to WHEN, or clear it for #f.
(define (brain-task--set-date field k when task)
  (brain-task--change task (list (cons field (and when (brain-task--given when "date"))))
                      (lambda (x)
                        (let ((v (brain-task--text x k)))
                          (if (string-null? v) (string-append "not " field) (string-append field " " (brain-task--date v)))))))
(define (brain-task--when prompt)
  (let ((row (%brain-agenda-row))) (list (and (not (vector? current-prefix-arg)) (notes--read-when prompt)) row)))
(define-command (second-brain-task-schedule when #!optional task)
  "Set when the task at point is scheduled: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f, or C-u, it has none (s)."
  (interactive (brain-task--when "Schedule on (default today): "))
  (brain-task--set-date "scheduled" 8 when task))
(define-command (second-brain-task-due when #!optional task)
  "Set when the task at point is due: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f, or C-u, it has none (d)."
  (interactive (brain-task--when "Due on (default today): "))
  (brain-task--set-date "due" 7 when task))
(define-command (second-brain-task-priority priority #!optional task)
  "Set the priority of the task at point: \"A\", \"B\" or \"C\", or #f for none (p)."
  (interactive (let ((row (%brain-agenda-row))) (list (brain-task-read-priority) row)))
  (brain-task--change task (list (cons "priority" (and priority (brain-task--given priority "priority"))))
                      (lambda (x)
                        (let ((p (brain-task--text x 3)))
                          (if (string-null? p) "no priority" (string-append "priority " p))))))
(define-command (second-brain-task-title title #!optional task)
  "Give the task at point the title TITLE (e)."
  (interactive (let ((row (%brain-agenda-row)))
                 (list (read-minibuffer-string "Title: " (brain-task--text (%brain-task-row-data row) 1)) row)))
  (brain-task--change task (list (cons "title" (brain-task--given title "title"))) (lambda (x) (brain-task--text x 1))))
(define-command (second-brain-task-tag tags #!optional task)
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

(define-command (second-brain-agenda-open)
  "Open the document of the task at point, with all its fields (o)."
  (interactive)
  (%brain-agenda-open (%brain-agenda-row)))
(define-command (second-brain-agenda-quit)
  "Close the agenda popup, or restore the view it displaced (q)."
  (interactive)
  (unless (%brain-agenda-return) (quit-window))
  #f)

;; SAID, and whether the agenda was read again after it: REFRESH is #f, or why not, or #t when that is not said.
(define (brain-task--refreshed said refresh)
  (cond ((string? refresh) (string-append said "; the agenda is not refreshed (r asks again): " refresh))
        (refresh (string-append said "; the agenda is not refreshed (r asks again)"))
        (else said)))
(define (brain-task--words s)
  (filter (lambda (w) (not (string-null? w))) (regexp-split (regexp "[\\s,]+") s)))
(define (brain-task--named-tags)
  (if (string? brain-task-tags) (brain-task--words brain-task-tags) (user-error "brain-task-tags is not a string of tags")))
(define (brain-task--added task)
  (let ((tags (brain-task--tags task)))
    (apply string-append "Task " (vector-ref task 0) " added" (if (string-null? tags) "" (string-append " " tags))
           (map (lambda (k field) (let ((v (brain-task--text task k))) (if (string-null? v) "" (string-append ", " field " " (brain-task--date v)))))
                '(8 7) '("scheduled" "due")))))
(define-command (second-brain-task-add title #!optional body)
  "Add a second-brain task with the tags of brain-task-tags, plus any hiding tags inherited from the journal. Interactively copy the Visual selection and a link to the identified note at point. Use second-brain-task-capture (SPC o) to edit the other fields."
  (interactive (let ((about (%brain-task-about)) (j (%brain-journal-privacy)))
                 (list (read-minibuffer-string (if j (string-append "Task title (copies any selection; " (vector-ref j 1) "): ") "Task: ") "" #f (not j))
                       (if (string-null? about) #f about))))
  (let ((tags (brain-task--named-tags)))
    (%brain-task-add (append (list (cons "title" (brain-task--given title "title")))
                             (if (null? tags) '() (list (cons "tags" tags)))
                             (if (and (string? body) (not (string-null? (string-trim body)))) (list (cons "text" body)) '())))))
;; What an added TASK is said as: TASK as the agenda has it, or the date of the journal it was copied from, and
;; REFRESH as brain-task--refreshed takes it.
(define (brain-task-added task refresh)
  (brain-task--refreshed (if (string? task) (string-append "Journal " task ": task added") (brain-task--added task)) refresh))

;;; The task draft, *Task*: a new task, or one second-brain has, written in a buffer of its own. Its fields are in the
;;; front matter, a line each, and its text below; it starts with a title and a state, and another field has a
;;; line when it has a value. A field can be typed, with dates as fri 17:00 or +2d and tags separated by spaces;
;;; an empty one is not sent. The host opens and closes it, keeps the tab it belongs to and saves it: a change
;;; goes against what second-brain had when the draft was opened, and a save whose answer was lost can be sent again.
(define brain-task--listed '("title" "state"))
(define brain-task--fields (append brain-task--listed '("priority" "scheduled" "due" "tags" "waiting_on")))
;; The draft as the host keeps it: #(BUFFER REF PRIVACY WAS DONE CURRENT LOST), WAS (FIELDS . BODY) as it was opened.
(define (brain-task--draft) (or (%brain-task-draft-state) (user-error "No task is being written (SPC o writes one)")))
(define (brain-task--keys d)
  (let ((ref (vector-ref d 1)) (privacy (vector-ref d 2)))
    (cond ((vector-ref d 4)
           (string-append (brain-task--saved ref (vector-ref d 4)) "; "
                          (if (vector-ref d 5) "C-c C-c retries the return to your windows" "later edits kept; C-c C-k can discard the draft")))
          (ref (string-append "C-c C-c saves " ref ", C-c C-k leaves it as it was"))
          (else (string-append "C-c C-c adds the task" (if privacy (string-append " (copies the selection; " privacy ")") "") ", C-c C-k drops it")))))

;; The front matter of the draft: #(LINES CLOSE FIELDS), FIELDS an alist of (NAME VALUE . LINE). A line that is no
;; field of a task is an error that names it, so nothing typed is left out of the task without a word.
(define brain-task--field-rx (regexp "^([a-z_]+):(.*)$"))
(define (brain-task--matter)
  (let* ((lines (list->vector (regexp-split (regexp "\n") (buffer-string)))) (n (vector-length lines))
         (close (and (string=? (string-trim (vector-ref lines 0)) "---")
                     (let loop ((i 1)) (cond ((= i n) #f) ((string=? (string-trim (vector-ref lines i)) "---") i) (else (loop (+ i 1))))))))
    (unless close (user-error "The fields of the task are between two lines of ---, the first at the top"))
    (let loop ((i 1) (fields '()))
      (if (= i close)
          (vector lines close (reverse fields))
          (let ((m (regexp-match brain-task--field-rx (vector-ref lines i))))
            (cond ((string-null? (string-trim (vector-ref lines i))) (loop (+ i 1) fields))
                  ((not (and m (member (cadr m) brain-task--fields)))
                   (user-error "Line ~a is not a field of a task (~a)" (+ i 1) (string-join brain-task--fields ", ")))
                  ((assoc (cadr m) fields) (user-error "Line ~a: ~a is there twice" (+ i 1) (cadr m)))
                  (else (loop (+ i 1) (cons (cons (cadr m) (cons (string-trim (caddr m)) i)) fields)))))))))
;; Without the blank lines around it; the first line keeps its indentation, which in Markdown has a meaning.
(define brain-task--leading-blank-rx (regexp "^(?:[ \\t]*\\n)+"))
(define (brain-task--body m)
  (regexp-replace brain-task--leading-blank-rx
                  (string-trim-right (string-join (list-tail (vector->list (vector-ref m 0)) (+ (vector-ref m 1) 1)) "\n")) ""))
(define (brain-task--line f) (string-append "Line " (number->string (+ (cddr f) 1)) ": "))
(define brain-task--when-rx (regexp "^\\d{4}-\\d{2}-\\d{2}(T\\d{2}:\\d{2}(:\\d{2})?(Z|[+-]\\d{2}:\\d{2})?)?$"))
;; VALUE of the field KEY as second-brain takes it and the draft shows it, or an error that starts with WHERE; a date
;; written in full is kept as it is. Tags may be written as a list ([a, b]), as a note's front matter has them.
(define (brain-task--value key value where journal)
  (define (no what) (user-error "~a~a is not ~a" where (if journal "The field" value) what))
  (cond ((equal? key "state")
         (let ((s (string-downcase value))) (if (member s (map cdr brain-task--states)) s (no "a state (todo, next, waiting, hold, someday, done, cancelled)"))))
        ((equal? key "priority") (let ((p (string-upcase value))) (if (member p '("A" "B" "C")) p (no "a priority (A, B or C)"))))
        ((member key '("scheduled" "due"))
         (cond ((regexp-match brain-task--when-rx value) value)
               ((notes--parse-iso value))
               (else (no "a date (2026-10-20, 2026-10-20T10:00, or as fri 10:00, +2d)"))))
        ((equal? key "tags") (string-join (brain-task--words (regexp-replace (regexp "^\\[|\\]$" "g") value "")) " "))
        ((equal? key "title") (brain--one-line value))
        (else value)))
;; What the draft says of a new task, as second-brain-task-add takes it.
(define (brain-task--new journal)
  (let* ((m (brain-task--matter))
         (out (filter-map (lambda (f)
                            (let ((v (if (string-null? (cadr f)) "" (brain-task--value (car f) (cadr f) (brain-task--line f) journal))))
                              (and (not (string-null? v)) (cons (car f) (if (equal? (car f) "tags") (brain-task--words v) v)))))
                          (vector-ref m 2)))
         (body (brain-task--body m)))
    (unless (assoc "title" out) (user-error "No title"))
    (if (string-null? body) out (append out (list (cons "text" body))))))
;; What the draft changed of the task WAS, as a change takes it: a field whose line is as it was is left out, and
;; one that is empty now is cleared. Tags go as those added and those removed, so a tag second-brain was given meanwhile
;; stays.
(define (brain-task--changed was)
  (let* ((m (brain-task--matter)) (fields (vector-ref m 2)) (body (brain-task--body m)))
    (append
     (append-map
      (lambda (k)
        (let* ((f (assoc k fields)) (now (if f (cadr f) "")) (before (or (assoc-ref (car was) k) "")))
          (if (equal? now before)
              '()
              (let ((v (if (string-null? now) "" (brain-task--value k now (brain-task--line f) #f))))
                (cond ((equal? k "tags")
                       (let* ((has (brain-task--words (string-downcase before))) (wants (brain-task--words (string-downcase v)))
                              (add (filter (lambda (w) (not (member w has))) wants))
                              (remove (filter (lambda (w) (not (member w wants))) has)))
                         (append (if (null? add) '() (list (cons "add_tags" add))) (if (null? remove) '() (list (cons "remove_tags" remove))))))
                      ((and (member k brain-task--listed) (string-null? v)) (user-error "No ~a" k))
                      (else (list (cons k (if (string-null? v) #f v)))))))))
      brain-task--fields)
     (if (equal? body (cdr was)) '() (list (cons "text" (if (string-null? body) #f body)))))))
;; Write VALUE, as typed, as the field KEY of the draft; "" is no value. A field that has no line gets one where
;; the fields are in their order, and one that is emptied loses it.
(define (brain-task--set key value)
  (let ((d (brain-task--draft)))
    (with-current-buffer (vector-ref d 0)
      (let* ((v (if (string-null? value) "" (brain-task--value key value "" (vector-ref d 2))))
             (m (brain-task--matter)) (lines (vector-ref m 0)) (f (assoc key (vector-ref m 2)))
             (at (lambda (n) (let loop ((i 0) (a 1)) (if (= i n) a (loop (+ i 1) (+ a (string-length (vector-ref lines i)) 1))))))
             (later (find (lambda (k) (assoc k (vector-ref m 2))) (cdr (member key brain-task--fields))))
             (to (if later (cddr (assoc later (vector-ref m 2))) (vector-ref m 1))))
        (cond ((and f (string-null? v) (not (member key brain-task--listed))) (replace-region (at (cddr f)) (at (+ (cddr f) 1)) ""))
              (f (replace-region (at (cddr f)) (+ (at (cddr f)) (string-length (vector-ref lines (cddr f)))) (string-append key ": " v)))
              ((not (string-null? v)) (replace-region (at to) (at to) (string-append key ": " v "\n"))))
        (message "~a" (cond ((string-null? v) (string-append "No " key)) ((vector-ref d 2) (string-append key " set")) (else (string-append key ": " v))))))
    #f))

;; Show the draft with VALUES, an alist of fields, and BODY: a change to the task ROW showed, or with ROW #f a new one.
(define (brain-task--write values body row)
  (%brain-task-draft (string-append "---\ntitle: " (or (assoc-ref values "title") "") "\n"
                                    (string-join (filter-map (lambda (k) (let ((v (or (assoc-ref values k) "")))
                                                                           (and (or (member k brain-task--listed) (not (string-null? v))) (string-append k ": " v))))
                                                             (cdr brain-task--fields))
                                                 "\n")
                                    "\n---\n\n" (if (string-null? body) "" (string-append body "\n")))
                     12 row (cons values body))
  (message "~a" (brain-task--keys (%brain-task-draft-state)))
  #f)
;; One task is written at a time: go back to it, when there is one.
(define (brain-task--resumed)
  (and (%brain-task-draft-resume)
       (begin (message "A task is being written already: ~a" (brain-task--keys (%brain-task-draft-state))) #t)))
(define-command (second-brain-task-capture)
  "Draft a second-brain task from the Visual selection and a link to the identified note at point. It starts with brain-task-tags; copies from a journal always retain its hiding tags, even if the draft tags are edited. C-c C-c adds; C-c C-k drops (SPC o, a)."
  (interactive)
  (let ((text (%brain-task-about)))
    (unless (brain-task--resumed)
      (let ((j (%brain-journal-privacy)) (tags (brain-task--named-tags)))
        (when (evil-visual-state?) (evil-exit-visual-state))
        (brain-task--write (list (cons "state" "todo") (cons "tags" (string-join (if j (delete-duplicates (append tags (vector-ref j 2))) tags) " ")))
                           text #f))))
  #f)
(define-command (second-brain-task-edit #!optional task)
  "Change the task at point in a buffer of its own, as second-brain-task-capture writes a new one: its title, its state and the other fields it has in the front matter, and its text below. C-c C-c saves what was changed there, and C-c C-k leaves the task as it was (RET)."
  (interactive)
  (let ((row (%brain-agenda-row (or task #f))))
    (unless (brain-task--resumed)
      (let ((f (%brain-task-fields row))) (brain-task--write (vector-ref f 0) (vector-ref f 1) (vector-ref f 2)))))
  #f)

;; What a saved draft is said as: the task REF named was saved, or with REF #f a new one added. OUTCOME is
;; #(KIND TASK ALSO ...), TASK the task as second-brain has it, or the date of the journal it was copied from, and ALSO what
;; somebody else changed beside it.
(define (brain-task--saved ref outcome)
  (let ((task (vector-ref outcome 1)))
    (cond ((string? task) (string-append "Journal " task ": task added"))
          (ref (string-append (vector-ref task 0) ": saved" (vector-ref outcome 2)))
          (else (brain-task--added task)))))
;; How a save of the draft for the task REF (#f for a new one) is said. OUTCOME is #(KIND TEXT EXTRA STAY REFRESH).
;; KIND saved: TEXT and EXTRA as brain-task--saved takes them, STAY #f when the draft was left, #t when it was edited
;; since and kept, or why the windows could not be returned to, and REFRESH as brain-task--refreshed takes it.
;; Otherwise nothing was saved, TEXT says why, and the draft stays whatever this does: conflict, with the task as
;; second-brain has it now as EXTRA; unknown, second-brain may have it; refused or unavailable.
(define (brain-task-draft-outcome ref outcome)
  (let ((text (vector-ref outcome 1)) (stay (vector-ref outcome 3)))
    (case (vector-ref outcome 0)
      ((saved)
       (let ((said (brain-task--saved ref outcome)))
         (message "~a" (cond ((eq? stay #t) (string-append said "; later edits kept; C-c C-k can discard the draft"))
                             (stay (string-append said "; could not return to your windows" (if (string-null? stay) "" (string-append ": " stay))
                                                  ". C-c C-c retries only the return."))
                             (else (brain-task--refreshed said (vector-ref outcome 4)))))))
      ((conflict) (let ((now (vector-ref outcome 2)))
                    (user-error "~a. The draft is kept; second-brain has ~a as ~a, ~a; C-c C-c again puts yours over it"
                                text (vector-ref now 0) (brain-task--text now 1) (brain-task--state now))))
      ((unknown) (user-error "~a; it may have been saved, and C-c C-c again is safe" text))
      (else (user-error "~a" text)))))
(define-command (second-brain-capture-finalize)
  "Add the task being written to second-brain, or save what was changed of the one being changed, and leave its buffer. A field second-brain cannot take is said with its line, and what second-brain refuses in its words: the buffer stays as it is (C-c C-c)."
  (interactive)
  (let* ((d (brain-task--draft)) (ref (vector-ref d 1)))
    (if (vector-ref d 4)
        (brain-task-draft-outcome ref (%brain-task-draft-save #f))
        (let ((fields (with-current-buffer (vector-ref d 0)
                        (if ref (brain-task--changed (vector-ref d 3)) (brain-task--new (vector-ref d 2))))))
          (if (and ref (null? fields))
              (begin (%brain-task-draft-leave) (message "~a: nothing changed" ref))
              (brain-task-draft-outcome ref (%brain-task-draft-save fields))))))
  #f)
(define-command (second-brain-capture-kill)
  "Ask before dropping the task draft and returning to the original windows (C-c C-k)."
  (interactive)
  (let ((d (brain-task--draft)))
    (cond ((and (vector-ref d 4) (vector-ref d 5)) (second-brain-capture-finalize))
          ((%brain-task-draft-discard "Discard this task draft?")
           (message "~a" (cond ((vector-ref d 4) (string-append (brain-task--saved (vector-ref d 1) (vector-ref d 4)) "; later edits dropped"))
                               ((vector-ref d 6) (string-append "The draft is dropped; second-brain may have its last save" (if (vector-ref d 1) (string-append " of " (vector-ref d 1)) "")))
                               ((vector-ref d 1) (string-append (vector-ref d 1) " is as it was"))
                               (else "The task is dropped"))))))
  #f)
(define-command (second-brain-capture-state state)
  "Set the state of the task being written: todo, next, waiting, hold, someday, done or cancelled (C-c C-t)."
  (interactive (begin (brain-task--draft) (list (brain-task-read-state))))
  (brain-task--set "state" (brain-task--given state "state")))
(define-command (second-brain-capture-priority priority)
  "Set the priority of the task being written: \"A\", \"B\" or \"C\", or #f for none (C-c ,)."
  (interactive (begin (brain-task--draft) (list (brain-task-read-priority))))
  (brain-task--set "priority" (if priority (brain-task--given priority "priority") "")))
(define-command (second-brain-capture-schedule when)
  "Set when the task being written is scheduled: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f it has none, as when its line is emptied by hand (C-c C-s)."
  (interactive (begin (brain-task--draft) (list (notes--read-when "Schedule on (default today): "))))
  (brain-task--set "scheduled" (if when (brain-task--given when "date") "")))
(define-command (second-brain-capture-due when)
  "Set when the task being written is due: WHEN is a day (2026-10-20) or a day and a time (2026-10-20T10:00), read in the minibuffer, today by default. With WHEN #f it has none, as when its line is emptied by hand (C-c C-d)."
  (interactive (begin (brain-task--draft) (list (notes--read-when "Due on (default today): "))))
  (brain-task--set "due" (if when (brain-task--given when "date") "")))
(define-command (second-brain-capture-tags tags)
  "Set the tags of the task being written: TAGS is words with spaces between, \"\" for none (C-c C-q)."
  (interactive (let ((d (brain-task--draft)))
                 (list (read-minibuffer-string (if (vector-ref d 2) (string-append "Tags (task " (vector-ref d 2) "): ") "Tags: ")
                                               (with-current-buffer (vector-ref d 0)
                                                 (let ((f (assoc "tags" (vector-ref (brain-task--matter) 2)))) (if f (cadr f) "")))
                                               #f (not (vector-ref d 2))))))
  (brain-task--set "tags" (if (string? tags) tags "")))

;; The second-brain dashboard (M-x second-brain-status). The host reads it and makes its changes, each against what its row
;; showed; these say what its keys ask for and how its lines read.
(define brain-status--sections
  '((agenda . "Today’s agenda") (next . "Next tasks") (waiting . "Waiting") (notes . "Recently changed") (done . "Recently done")))
(define (brain-status-heading section count folded error)
  "The heading of SECTION (agenda, next, waiting, notes or done) with COUNT rows, FOLDED or not; ERROR is why it could not be read, or #f."
  (string-append (if folded "▸ " "▾ ") (cdr (assq section brain-status--sections)) " (" (number->string count) ")"
                 (if error (string-append " ! " error) "")))
(define (brain-status-item-line item)
  "The line of ITEM, #(KIND REF STATE PRIORITY TITLE TAGS DUE SCHEDULED): KIND task or note, TAGS a list, the rest strings, \"\" for none."
  (let* ((v (lambda (i) (vector-ref item i))) (task? (eq? (v 0) 'task))
         (given (lambda (i prefix) (if (and task? (not (string-null? (v i)))) (list (string-append prefix (v i))) '()))))
    (string-join (append (if task? (list (v 1) (string-upcase (v 2))) '("note"))
                         (map (lambda (p) (string-append "[#" p "]")) (given 3 ""))
                         (list (if (string-null? (v 4)) "(no title)" (v 4)))
                         (if (null? (v 5)) '() (list (string-append ":" (string-join (v 5) ":") ":")))
                         (given 6 "due ") (given 7 "scheduled "))
                 "  ")))

;; Change the tasks at point or in the region: READ is given #(PICK COUNT TITLE) and answers the fields to set.
(define (brain-status--change read)
  (let* ((pick (%brain-status-pick)) (fields (read pick)))
    (if (null? fields) (message "No second-brain changes") (%brain-status-change (vector-ref pick 0) fields))
    #f))
(define (brain-status--tags text)
  (let loop ((words (filter (lambda (w) (not (string-null? w))) (regexp-split (regexp "\\s+") (string-downcase text))))
             (add '()) (remove '()))
    (if (null? words)
        (append (if (null? add) '() (list (cons "add_tags" (reverse add))))
                (if (null? remove) '() (list (cons "remove_tags" (reverse remove)))))
        (let* ((w (car words)) (tag (if (memv (string-ref w 0) '(#\+ #\-)) (substring w 1 (string-length w)) w)))
          (when (string-null? tag) (user-error "No tag in ~a" w))
          (if (eqv? (string-ref w 0) #\-)
              (loop (cdr words) add (cons tag remove))
              (loop (cdr words) (cons tag add) remove))))))
(define-command (second-brain-status)
  "Show the second-brain dashboard, read again from second-brain."
  (interactive)
  (%brain-status-show))
(define-command (second-brain-status-fold) "Fold or unfold the section at point (TAB)." (interactive) (%brain-status-fold))
(define-command (second-brain-status-refresh) "Read the dashboard again (g)." (interactive) (%brain-status-refresh))
(define-command (second-brain-status-done)
  "Mark the tasks at point or in the region done (x)."
  (interactive)
  (brain-status--change (lambda (pick) '(("state" . "done")))))
(define-command (second-brain-status-state)
  "Set the state of the tasks at point or in the region (t)."
  (interactive)
  (brain-status--change (lambda (pick) (list (cons "state" (brain-task-read-state))))))
(define-command (second-brain-status-priority)
  "Set or clear the priority of the tasks at point or in the region (p)."
  (interactive)
  (brain-status--change (lambda (pick) (list (cons "priority" (brain-task-read-priority))))))
(define-command (second-brain-status-due)
  "Set or clear the due date of the tasks at point or in the region (d)."
  (interactive)
  (brain-status--change (lambda (pick) (list (cons "due" (notes--read-date-field "due"))))))
(define-command (second-brain-status-schedule)
  "Set or clear the scheduled date of the tasks at point or in the region (s)."
  (interactive)
  (brain-status--change (lambda (pick) (list (cons "scheduled" (notes--read-date-field "scheduled"))))))
(define-command (second-brain-status-tag)
  "Add tags to the tasks at point or in the region, or remove them: +a or a adds a, -b removes b (:)."
  (interactive)
  (brain-status--change (lambda (pick) (brain-status--tags (read-minibuffer-string "Tags (+tag -tag): " "")))))
(define-command (second-brain-status-title)
  "Give the tasks at point or in the region a title (e)."
  (interactive)
  (brain-status--change
   (lambda (pick)
     (let* ((prefill (or (vector-ref pick 2) "")) (input (read-minibuffer-string "Title: " prefill)))
       (if (and (vector-ref pick 2) (equal? input prefill))
           '()
           (list (cons "title" (brain-task--given input "title"))))))))
(define-command (second-brain-status-add-task)
  "Write a next task in the task draft, as SPC o does; C-c C-c adds it, C-c C-k drops it (a)."
  (interactive)
  (unless (brain-task--resumed)
    (brain-task--write (list (cons "state" "next") (cons "tags" (string-join (brain-task--named-tags) " "))) "" #f))
  #f)
(define-command (second-brain-status-add-note)
  "Write a new document in a draft of its own, as second-brain-new-note does; its first save creates it (n)."
  (interactive)
  (call-interactively 'second-brain-new-note))
(define-command (second-brain-status-undo) "Undo the last change made from the dashboard (u)." (interactive) (%brain-status-undo))
(define-command (second-brain-status-open) "Open the item at point to read or change it; C-x C-s saves it (RET, b)." (interactive) (%brain-status-visit))
(define-command (second-brain-status-follow) "Follow the link of the item at point, or list them when it has several (o)." (interactive) (%brain-status-links #f))
(define-command (second-brain-status-backlinks) "List the backlinks of the item at point (l)." (interactive) (%brain-status-links #t))
(define-command (second-brain-status-quit) "Quit the dashboard's window (q)." (interactive) (quit-window) #f)
;; The lists o and l show (several outgoing links, or backlinks): RET follows the second-brain link on the line, q leaves.
;; The host gives these keys to a list it showed, outside Normal state, and opens a link only while its window
;; still shows the list and no minibuffer is open.
(define second-brain-status-links-map (make-sparse-keymap "second-brain-status-links-map"))
(define-key second-brain-status-links-map "RET" 'second-brain-status-follow-link)
(define-key second-brain-status-links-map "q" 'quit-window)
(define-command (second-brain-status-follow-link)
  "Follow the link on this row of a second-brain status link list."
  (interactive)
  (unless (%brain-status-link-list?) (user-error "Not in a second-brain status link list"))
  (let ((target (%brain-line-link)))
    (cond ((not target) (user-error "No link on this line"))
          ((string-prefix? "id:" target)
           (guard (e ((error? e) (message "second-brain link: ~a" (condition/report-string e)) #f))
             (%brain-status-open-link (substring target 3 (string-length target)))))
          (else (%markdown-open-link target)))))
(define brain-status--keys
  '(("TAB" second-brain-status-fold "Fold or unfold section") ("g" second-brain-status-refresh "Refresh") ("x" second-brain-status-done "Mark done")
    ("t" second-brain-status-state "Change state") ("p" second-brain-status-priority "Set priority") ("d" second-brain-status-due "Set or clear due date")
    ("s" second-brain-status-schedule "Set or clear scheduled date") (":" second-brain-status-tag "Add or remove tags") ("e" second-brain-status-title "Edit title")
    ("b" second-brain-status-open "Edit item") ("a" second-brain-status-add-task "Add task") ("n" second-brain-status-add-note "Add note")
    ("u" second-brain-status-undo "Undo last second-brain change") ("RET" second-brain-status-open "Open item") ("o" second-brain-status-follow "Follow outgoing link")
    ("l" second-brain-status-backlinks "Show backlinks") ("q" second-brain-status-quit "Quit window") ("?" second-brain-status-help "Show this menu")))
(define-command (second-brain-status-help)
  "Show the dashboard's keys below it, and run the one pressed next (?)."
  (interactive)
  (let* ((entries (filter (lambda (k) (not (equal? (car k) "?"))) brain-status--keys))
         (b (get-buffer-create " *second-brain status keys*")) (origin (selected-window)) (before (window-list)))
    (%brain-show b (let loop ((es entries) (rows '("" "second-brain status keys   (ESC or C-g dismiss)")))
                     (if (null? es)
                         (string-append (string-join (reverse rows) "\n") "\n")
                         (let ((cell (lambda (e) (string-pad-right (string-append (string-pad-right (car e) 4) " " (caddr e)) 33))))
                           (loop (if (null? (cdr es)) '() (cddr es))
                                 (cons (string-trim-right (string-append (cell (car es)) (if (null? (cdr es)) "" (cell (cadr es)))))
                                       rows))))))
    (split-window-below)
    (let* ((w (find (lambda (x) (not (memq x before))) (window-list)))
           (key (dynamic-wind (lambda () (set-window-buffer w b))
                    (lambda () (vector-ref (read-editor-key "second-brain action: ") 0))
                    (lambda () (select-window w) (delete-window) (select-window origin) (kill-buffer b))))
           (action (assoc key entries)))
      (cond ((member key '("ESC" "C-g")) #f)
            (action (call-interactively (cadr action)))
            (else (user-error "No second-brain action for ~a" key))))))
(for-each (lambda (k)
            (define-key second-brain-status-mode-map (car k) (cadr k))
            (evil-define-key '(motion visual) 'second-brain-status-mode (car k) (cadr k)))
          brain-status--keys)
(evil-define-key 'visual 'second-brain-status-mode "ESC" '%brain-status-exit-visual "C-g" '%brain-status-exit-visual)

(for-each (lambda (c) (put c 'evil-repeat 'abort) (set-command-cooperative! c))
          '(second-brain-agenda second-brain-agenda-redo second-brain-task-state second-brain-task-done second-brain-task-schedule second-brain-task-due
                                second-brain-task-priority second-brain-task-title second-brain-task-tag second-brain-agenda-open second-brain-agenda-quit
                                second-brain-task-add second-brain-task-capture second-brain-task-edit second-brain-capture-finalize second-brain-capture-kill
                                second-brain-capture-state second-brain-capture-priority second-brain-capture-schedule second-brain-capture-due second-brain-capture-tags
                                second-brain-status second-brain-status-fold second-brain-status-refresh second-brain-status-done second-brain-status-state second-brain-status-priority
                                second-brain-status-due second-brain-status-schedule second-brain-status-tag second-brain-status-title second-brain-status-add-task
                                second-brain-status-add-note second-brain-status-undo second-brain-status-open second-brain-status-follow second-brain-status-backlinks
                                second-brain-status-quit second-brain-status-help second-brain-status-follow-link))
(put 'second-brain-task-add 'input-at-origin 'snapshot)
(provide 'brain-agenda)
