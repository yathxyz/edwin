;;; Date-only readers share calendar grammar, not persisted minibuffer history.
(define notes--date-history '())

(define (notes--parse-iso text)
  (let ((parsed (notes--parse text (current-time)))) (and parsed (notes--iso parsed))))

(define (notes--read-civil prompt default)
  (let* ((journal (%notes-journal-date))
         (text (read-minibuffer-string prompt #f #f (and (not journal) (list->vector notes--date-history)))))
    (unless (or journal (string=? text "") (and (pair? notes--date-history) (equal? text (car notes--date-history))))
      (set! notes--date-history (cons text (list-head notes--date-history (min 99 (length notes--date-history))))))
    (or (notes--parse (if (and default (string=? text "")) default text) (current-time))
        (if journal (user-error "Journal ~a: invalid date" journal) (user-error "Not a date: ~a" text)))))

(define (notes-read-date #!optional prompt default)
  "Read a date, defaulting to today; return YYYY-MM-DD."
  (notes--day-string (vector-ref (notes--read-civil (or prompt "Date: ") default) 0)))

(define (notes--read-when prompt)
  (notes--iso (notes--read-civil prompt #f)))

;; The dashboard uses its existing named history; blank means clear, not today.
(define (notes--read-date-field field)
  (let ((text (string-trim (read-minibuffer-string
                            (string-append field ": +3d, mon, YYYY-MM-DD; blank clears: ") #f #f "notes-date"))))
    (and (not (string=? text "")) (or (notes--parse-iso text) (user-error "Not a date: ~a" text)))))

(define-command (notes-insert-date)
  "Insert a date, including the time if entered, in ISO format."
  (interactive)
  (check-buffer-writable!)
  (let ((target (capture-buffer-edit-target)) (at (point-marker)))
    (unwind-protect
     (let ((text (notes--read-when "Date (default today): ")))
       (apply-buffer-edits! (vector (vector at at text)) target))
     (set-marker at #f))))
(set-command-cooperative! 'notes-insert-date)

(define (journal-file-name day)
  "The Markdown journal page for DAY under notes-directory."
  (let ((dir (or notes-directory "")))
    (string-append dir (if (or (string-null? dir) (string-suffix? "/" dir)) "" "/") "journal/" day ".md")))

(define-command (journal-today)
  "Open today's Markdown journal file on this frame's file backend, making its directory when it is missing."
  (interactive)
  (let* ((file (journal-file-name (journal-day-string))) (dir (file-path-parent file))
         (fs (guard (e (#t #f)) (file-backend dir)))) ; a host without directories needs none
    (when (and fs (not (file-directory? fs dir))) (file-mkdir! fs dir))
    (find-file file)))
(set-command-cooperative! 'journal-today)
(put 'journal-today 'evil-repeat 'abort)
