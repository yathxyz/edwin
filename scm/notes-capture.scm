(defvar note-capture-templates
  '(("n" "note" "%?" ("note"))
    ("c" "concept" "## Claim\n%?\n\n## Context\n\n## Links\n" ("note" "concept"))
    ("p" "project" "## Outcome\n%?\n\n## Notes\n\n## Links\n" ("note" "project"))
    ("s" "source" "## Summary\n%?\n\n## Notes\n\n## Links\n" ("note" "source")))
  "What a new document starts with, as (KEY DESCRIPTION TEXT TAGS). In TEXT, %? is where point goes, %<FORMAT> the date and ${title} the title.")

(define (notes--choose-template templates)
  (cond ((null? templates) (user-error "No note-capture-templates"))
        ((not (every (lambda (t) (and (list? t) (= (length t) 4) (every string? (list-head t 3)) (list? (cadddr t)) (every string? (cadddr t)))) templates))
         (user-error "Each of note-capture-templates is (KEY DESCRIPTION TEXT TAGS), with TAGS a list"))
        ((null? (cdr templates)) (car templates))
        (else (let* ((labels (map (lambda (t) (string-append "[" (car t) "] " (cadr t))) templates))
                     (event (read-editor-key (string-append "Capture template: " (string-join labels "  ") " ")))
                     (key (vector-ref event 0)))
                (when (member key '("C-g" "ESC")) (keyboard-quit))
                (or (assoc (vector-ref event 1) templates) (user-error "Invalid key ~a" key))))))

;; Match the intervening literal text too, so offsets count expanded UTF-16 units.
(define notes--template-token (regexp "([\\s\\S]*?)(?:%<([^>]+)>|\\$\\{(\\w+)\\}|(%\\?)|$)"))
(define (notes--expand-template template date fields)
  (let ((offset 0) (cursor #f))
    (let ((text (regexp-replace notes--template-token template
                                (lambda (_ literal fmt field mark)
                                  (let ((value (cond (fmt (notes--format-day fmt date))
                                                     (field (cond ((assoc field fields) => cdr) (else "")))
                                                     (else ""))))
                                    (set! offset (+ offset (string-length literal)))
                                    (when (and mark (not cursor)) (set! cursor offset))
                                    (set! offset (+ offset (string-length value)))
                                    (string-append literal value))))))
      (vector text (or cursor offset)))))

;; What a document titled TITLE starts with, from a template that is asked for: #(TEXT POINT TAGS).
(define (notes--capture title)
  (let* ((template (notes--choose-template note-capture-templates))
         (body (notes--expand-template (caddr template) (decode-wall-time (current-time) 'local)
                                       (list (cons "title" (if (string? title) title ""))))))
    (vector (vector-ref body 0) (vector-ref body 1) (cadddr template))))
