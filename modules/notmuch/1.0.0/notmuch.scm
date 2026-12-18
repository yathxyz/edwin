;;; notmuch.scm --- Local mail reader for Edwin -*- scheme -*-
;; SPDX-License-Identifier: GPL-3.0-or-later
;; Origin: the notmuch project's Emacs interface (https://notmuchmail.org/).
;; This Scheme implementation follows its view and key conventions. See LICENSE.

(defvar notmuch-program "notmuch" "Local notmuch executable (not a shell command).")
(defvar notmuch-saved-searches
  '(("inbox" "tag:inbox") ("unread" "tag:unread") ("flagged" "tag:flagged")
    ("sent" "tag:sent") ("drafts" "tag:draft") ("all mail" "*"))
  "Hello entries (NAME QUERY [COUNT-QUERY]).")

(define (notmuch--get object key #!optional default)
  (assoc-ref object key default))

(define (notmuch--safe-text text)
  ;; Mail is data. Do not put terminal controls or bidi overrides in the display.
  (regexp-replace (regexp "[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f\\u202a-\\u202e\\u2066-\\u2069]")
                  text ""))

(define (notmuch--one-line text)
  (string-trim (regexp-replace (regexp "[\\t\\r\\n\\u2028\\u2029]+")
                               (notmuch--safe-text text) " ")))

;; A served frame dispatches commands by name. Keep the MIME tree, row targets,
;; draft state and process authority together in the image that owns the buffer.
(define notmuch--read (if (image-server?) read-string read-minibuffer-string))
(define notmuch--buffer (if (image-server?) get-shared-buffer-create get-buffer-create))
(define (notmuch--present)
  (if (image-server?) (present-buffer (current-buffer)) (switch-to-buffer (current-buffer))))

(define (notmuch--process argv input output-file)
  (call-with-editor-io notmuch--run-process argv input output-file))

(define (notmuch--run-process argv input output-file)
  (let ((run (process-run-async argv :input input :output-file output-file)))
    (notmuch--process-output argv (unwind-protect (touch run) (future-cancel run)))))

(define (notmuch--process-output argv result)
  (let ((code (vector-ref result 0)))
    (if (equal? code 0) (vector-ref result 1)
        (signal (if code 'user-error 'process-error)
                (format "%s: %s: %s" (car argv) (or code "terminated")
                        (notmuch--one-line (vector-ref result 2)))))))

(define (notmuch--run . args)
  (notmuch--process (cons notmuch-program args) #f #f))

(define (notmuch--json . args)
  (parse-json (apply notmuch--run args)))

(define (notmuch--query-term field value)
  (string-append field ":\"" (regexp-replace (regexp "\"") value "\"\"") "\""))

(define (notmuch--tag query changes)
  (unless (and (pair? changes)
               (every (lambda (change)
                        (and (string? change) (> (string-length change) 1)
                             (memv (string-ref change 0) '(#\+ #\-))
                             (not (regexp-match (regexp "[\\x00\\r\\n]") change))))
                      changes))
    (user-error "Specify a nonempty tag without line breaks"))
  (apply notmuch--run (append (list "tag") changes (list "--" query))))

(define (notmuch-bind-key mode key command)
  "Bind KEY to COMMAND in MODE's ordinary and Evil motion maps."
  (let ((map (environment-lookup (interaction-environment)
                                 (string->symbol (string-append (symbol->string mode) "-map")))))
    (define-key map key command)
    (evil-define-key 'motion mode key command)))

(define (notmuch--bind mode map bindings)
  (unless (memq mode evil-motion-state-modes)
    (set! evil-motion-state-modes (cons mode evil-motion-state-modes)))
  (for-each (lambda (entry)
              (define-key map (car entry) (cdr entry))
              (evil-define-key 'motion mode (car entry) (cdr entry)))
            bindings))

(define (notmuch--refresh-keys mode map command)
  (define-key map "g" command)
  (evil-define-key 'motion mode "g r" command)
  (notmuch-bind-key mode "=" command))

(define-derived-mode notmuch-hello-mode special-mode "Notmuch Hello"
  "Saved searches and tags in the local notmuch index.")
(define-derived-mode notmuch-search-mode special-mode "Notmuch Search"
  "One row per thread matching a notmuch query."
  (setq-local truncate-lines #t))

(defvar-local notmuch--query #f "The search query in this buffer.")
(defvar-local notmuch--rows '() "Pairs of buffer line-start positions and the queries they open.")

(define (notmuch--paint-list title lines anchor #!optional alternate)
  ;; LINES contain either headings or (label . query) rows. Restore by identity,
  ;; not by a line number which can change after tagging or an external delivery.
  (let ((rows '()) (target #f) (backup #f))
    (with-inhibit-read-only
      (erase-buffer)
      (insert title "\n\n")
      (for-each
       (lambda (line)
         (if (pair? line)
             (let ((pos (point)))
               (set! rows (cons (cons pos (cdr line)) rows))
               (when (equal? (cdr line) anchor) (set! target pos))
               (when (equal? (cdr line) alternate) (set! backup pos))
               (insert (car line) "\n"))
             (insert line "\n")))
       lines))
    (setq-local notmuch--rows (reverse rows))
    (goto-char (or target backup (and (pair? notmuch--rows) (caar notmuch--rows)) (point-min)))
    (set-buffer-read-only! #t)
    (set-buffer-modified-p #f)
    (notmuch--present)))

(define (notmuch--row-at-point)
  (let ((row (assv (line-beginning-position) notmuch--rows)))
    (and row (cdr row))))

(define (notmuch--require-row)
  (or (notmuch--row-at-point) (user-error "No notmuch entry on this line")))

(define (notmuch--step-row forward?)
  (let* ((here (line-beginning-position))
         (rows (if forward? notmuch--rows (reverse notmuch--rows))))
    (let loop ((remaining rows))
      (when (pair? remaining)
        (let ((pos (caar remaining)))
          (if ((if forward? > <) pos here) (goto-char pos) (loop (cdr remaining))))))))

(define-command (notmuch-next-thread)
  "Move to the next thread or Hello entry."
  (interactive)
  (notmuch--step-row #t)
  (notmuch--present))

(define-command (notmuch-previous-thread)
  "Move to the previous thread or Hello entry."
  (interactive)
  (notmuch--step-row #f)
  (notmuch--present))

(define-command (notmuch-first-thread)
  "Move to the first thread or Hello entry."
  (interactive)
  (when (pair? notmuch--rows) (goto-char (caar notmuch--rows)) (notmuch--present)))

(define-command (notmuch-last-thread)
  "Move to the last thread or Hello entry."
  (interactive)
  (when (pair? notmuch--rows) (goto-char (caar (reverse notmuch--rows))) (notmuch--present)))

(define (notmuch--saved-rows)
  (let loop ((saved notmuch-saved-searches) (rows '()))
    (if (null? saved)
        (reverse rows)
        (let* ((entry (car saved))
               (label (notmuch--one-line (car entry)))
               (query (cadr entry))
               (count-query (if (pair? (cddr entry)) (caddr entry) query))
               (count (string-trim (notmuch--run "count" "--" count-query))))
          (loop (cdr saved) (cons (cons (string-append "  " label " (" count ")") query) rows))))))

(define-command (notmuch-hello)
  "Open the notmuch home screen."
  (interactive)
  (let* ((anchor (and (eq? (major-mode) 'notmuch-hello-mode) (notmuch--row-at-point)))
         (saved (notmuch--saved-rows))
         (tags (notmuch--json "search" "--format=json" "--output=tags" "--" "*")))
    (set-buffer (notmuch--buffer "*notmuch-hello*"))
    (unless (eq? (major-mode) 'notmuch-hello-mode) (notmuch-hello-mode))
    (notmuch--paint-list
     "notmuch   [s] Search   [m] Compose   [RET] Open"
     (append (list "Saved searches") saved (list "" "All tags")
             (map (lambda (tag)
                    (cons (string-append "  " (notmuch--one-line tag)) (notmuch--query-term "tag" tag)))
                  tags))
     anchor)))

(define-command (notmuch)
  "Open the notmuch home screen."
  (interactive)
  (notmuch-hello))

(define-command (notmuch-hello-open)
  "Run the selected saved search or tag query."
  (interactive)
  (notmuch-search (notmuch--require-row)))

(define (notmuch--search-row thread)
  (cons (format "%s  [%s/%s]  %s  %s  (%s)"
                (notmuch--one-line (notmuch--get thread "date_relative" ""))
                (notmuch--get thread "matched" 0) (notmuch--get thread "total" 0)
                (notmuch--one-line (notmuch--get thread "authors" ""))
                (notmuch--one-line (notmuch--get thread "subject" "(no subject)"))
                (string-join (map notmuch--one-line (notmuch--get thread "tags" '())) " "))
        (notmuch--query-term "thread" (notmuch--get thread "thread"))))

(define (notmuch--search-display query anchor #!optional alternate)
  (let ((threads (notmuch--json "search" "--format=json" "--sort=newest-first" "--" query)))
    (set-buffer (notmuch--buffer "*notmuch-search*"))
    (unless (eq? (major-mode) 'notmuch-search-mode) (notmuch-search-mode))
    (setq-local notmuch--query query)
    (notmuch--paint-list (string-append "Search: " (notmuch--one-line query))
                         (if (null? threads) (list "No matching threads.") (map notmuch--search-row threads))
                         anchor alternate)))

(define-command (notmuch-search #!optional query)
  "Search the local notmuch index; without QUERY, prompt for it."
  (interactive)
  (let ((query (string-trim (or query (notmuch--read "Notmuch search: ")))))
    (when (string=? query "") (user-error "Enter a search query (or * for all mail)"))
    (notmuch--search-display query #f)))

(define-command (notmuch-search-by-tag)
  "Search all mail for a tag."
  (interactive)
  (notmuch-search (notmuch--query-term "tag" (notmuch--read "Search for tag: "))))

(define (notmuch--require-search)
  (if (eq? (major-mode) 'notmuch-search-mode) notmuch--query
      (user-error "Not in a notmuch search buffer")))

(define-command (notmuch-search-refresh)
  "Refresh the search and keep the selected thread if it still matches."
  (interactive)
  (notmuch--search-display (notmuch--require-search) (notmuch--row-at-point)))

(define-command (notmuch-search-open)
  "Open the thread at point."
  (interactive)
  (notmuch-show (notmuch--require-row)))

(define-command (notmuch-search-reply)
  "Reply to the sender of the newest message in the thread at point."
  (interactive)
  (let ((ids (notmuch--json "search" "--format=json" "--output=messages" "--limit=1" "--" (notmuch--require-row))))
    (if (pair? ids) (notmuch--reply (notmuch--query-term "id" (car ids)) #f)
        (user-error "No message in the selected thread"))))

(define-command (notmuch-search-reply-all)
  "Reply to all recipients of the newest message in the thread at point."
  (interactive)
  (let ((ids (notmuch--json "search" "--format=json" "--output=messages" "--limit=1" "--" (notmuch--require-row))))
    (if (pair? ids) (notmuch--reply (notmuch--query-term "id" (car ids)) #t)
        (user-error "No message in the selected thread"))))

(define (notmuch--tag-change change prompt)
  (if prompt (string-append change (string-trim (notmuch--read prompt))) change))

;; Resolve the selected identity before asking: another frame can move point
;; in the shared buffer while this frame is in its minibuffer.
(define (notmuch--change-thread-tag change #!optional prompt)
  (let* ((current (notmuch--require-row))
         (query (notmuch--require-search))
         (tail (member current (map cdr notmuch--rows))))
    (notmuch--tag current (list (notmuch--tag-change change prompt)))
    (notmuch--search-display query current (and (pair? (cdr tail)) (cadr tail)))))

(define-command (notmuch-search-add-tag)
  "Add a tag to the thread at point."
  (interactive)
  (notmuch--change-thread-tag "+" "Add tag: "))

(define-command (notmuch-search-remove-tag)
  "Remove a tag from the thread at point."
  (interactive)
  (notmuch--change-thread-tag "-" "Remove tag: "))

(define-command (notmuch-search-archive)
  "Remove the inbox tag from the thread at point."
  (interactive)
  (notmuch--change-thread-tag "-inbox"))

(define-command (notmuch-search-mark-read)
  "Remove the unread tag from the thread at point."
  (interactive)
  (notmuch--change-thread-tag "-unread"))

(define (notmuch--and-query first second)
  (cond ((string=? first "*") second)
        ((string=? second "*") first)
        (else (string-append "(" first ") and (" second ")"))))

(define-command (notmuch-search-filter)
  "Restrict the current search by an additional notmuch expression."
  (interactive)
  (let* ((current (notmuch--require-search))
         (filter (string-trim (notmuch--read "Filter search: "))))
    (unless (string=? filter "") (notmuch-search (notmuch--and-query current filter)))))

(define-command (notmuch-search-filter-by-tag)
  "Restrict the current search to a tag."
  (interactive)
  (let* ((current (notmuch--require-search))
         (tag (string-trim (notmuch--read "Filter by tag: "))))
    (unless (string=? tag "") (notmuch-search (notmuch--and-query current (notmuch--query-term "tag" tag))))))

(define-command (notmuch-search-edit)
  "Edit and rerun the current search expression."
  (interactive)
  (notmuch-search (notmuch--read "Edit search: " (notmuch--require-search))))

(define notmuch--navigation-keys
  '(("n" . notmuch-next-thread) ("p" . notmuch-previous-thread)
    ("<" . notmuch-first-thread) (">" . notmuch-last-thread)
    ("q" . quit-window) ("s" . notmuch-search) ("m" . notmuch-compose)))

(notmuch--bind 'notmuch-hello-mode notmuch-hello-mode-map
              (append notmuch--navigation-keys
                      '(("RET" . notmuch-hello-open) ("t" . notmuch-search-by-tag)
                        ("TAB" . notmuch-next-thread) ("S-TAB" . notmuch-previous-thread))))
(notmuch--refresh-keys 'notmuch-hello-mode notmuch-hello-mode-map 'notmuch-hello)
(evil-define-key 'motion 'notmuch-hello-mode "j" 'notmuch-next-thread "k" 'notmuch-previous-thread)

(notmuch--bind 'notmuch-search-mode notmuch-search-mode-map
              (append notmuch--navigation-keys
                      '(("RET" . notmuch-search-open) ("x" . quit-window)
                        ("+" . notmuch-search-add-tag) ("-" . notmuch-search-remove-tag)
                        ("a" . notmuch-search-archive) ("C-c C-r" . notmuch-search-mark-read)
                        ("l" . notmuch-search-filter) ("t" . notmuch-search-filter-by-tag)
                        ("E" . notmuch-search-edit) ("r" . notmuch-search-reply)
                        ("R" . notmuch-search-reply-all) ("SPC" . scroll-up-command)
                        ("DEL" . scroll-down-command) ("b" . scroll-down-command))))
(notmuch--refresh-keys 'notmuch-search-mode notmuch-search-mode-map 'notmuch-search-refresh)
(evil-define-key 'motion 'notmuch-search-mode "j" 'notmuch-next-thread "k" 'notmuch-previous-thread)

;;;; Show: threads, MIME bodies, and attachment actions

(define (notmuch--mime-type part)
  (string-downcase (notmuch--get part "content-type" "")))

(define (notmuch--mime-explicit-attachment? part)
  (let ((filename (notmuch--get part "filename")))
    (or (and (string? filename) (not (string-null? filename)))
        (string-ci=? (notmuch--get part "content-disposition" "") "attachment"))))

;; A body candidate is a list of (plain . part) and (html . part) segments, each part with
;; string content. A multipart/alternative contributes exactly one child; mixed parts retain order.
(define (notmuch--mime-body part)
  (let ((type (notmuch--mime-type part)) (content (notmuch--get part "content")))
    (cond
     ((notmuch--mime-explicit-attachment? part) '())
     ((and (string? content) (or (string=? type "text/plain") (string=? type "text/html")))
      (list (cons (if (string=? type "text/plain") 'plain 'html) part)))
     ((not (pair? content)) '())
     ((string=? type "multipart/alternative")
      (let choose ((parts content) (fallback '()))
        (if (null? parts) fallback
            (let ((body (notmuch--mime-body (car parts))))
              (if (assq 'plain body) body
                  (choose (cdr parts) (if (null? fallback) body fallback)))))))
     ;; The first related part is the default root. Never render media siblings.
     ((or (string=? type "multipart/related") (string=? type "multipart/signed"))
      (notmuch--mime-body (car content)))
     ((and (string-prefix? "multipart/" type) (not (string=? type "multipart/encrypted")))
      (apply append (map notmuch--mime-body content)))
     (else '()))))

(define (notmuch--html-name-start? c)
  (or (char<=? #\a c #\z) (char<=? #\A c #\Z)))

(define (notmuch--html-name-char? c)
  (or (notmuch--html-name-start? c) (char<=? #\0 c #\9) (memv c '(#\- #\:))))

(define (notmuch--html-tag-end html from length)
  (let scan ((i from) (delimiter #f))
    (if (= i length) length
        (let ((c (string-ref html i)))
          (cond (delimiter (scan (+ i 1) (and (not (char=? c delimiter)) delimiter)))
                ((memv c '(#\' #\")) (scan (+ i 1) c))
                ((char=? c #\>) (+ i 1))
                (else (scan (+ i 1) #f)))))))

(define (notmuch--html-entity name)
  (cond ((assoc name '(("amp" . #\&) ("lt" . #\<) ("gt" . #\>)
                       ("quot" . #\") ("apos" . #\') ("nbsp" . #\space)
                       ("ndash" . #\–) ("mdash" . #\—) ("hellip" . #\…)
                       ("lsquo" . #\‘) ("rsquo" . #\’) ("ldquo" . #\“) ("rdquo" . #\”))) => cdr)
        ((string-prefix? "#" name)
         (let* ((hex? (or (string-prefix? "#x" name) (string-prefix? "#X" name)))
                (digits (substring name (if hex? 2 1) (string-length name)))
                (n (and (not (string-null? digits))
                        (let scan ((i 0) (n 0))
                          (if (= i (string-length digits)) n
                              (let* ((c (char-downcase (string-ref digits i)))
                                     (d (cond ((char<=? #\0 c #\9) (- (char->integer c) 48))
                                              ((and hex? (char<=? #\a c #\f))
                                               (- (char->integer c) 87))
                                              (else #f))))
                                (and d (scan (+ i 1) (+ (* n (if hex? 16 10)) d)))))))))
           (and n (> n 0) (<= n #x10ffff) (not (<= #xd800 n #xdfff)) (integer->char n))))
        (else #f)))

;; Deliberately not an HTML renderer: no DOM, attributes, links, or resource
;; callbacks. Strip markup, ignore non-content elements, and decode visible text.
(define (notmuch--html-text html)
  (notmuch--safe-text
   (call-with-output-string
    (lambda (out)
      (let ((len (string-length html)) (wrote? #f) (space #f))
        (define (boundary c)
          (when (and wrote? (or (not space) (char=? c #\newline))) (set! space c)))
        (define (emit c)
          (if (or (memv c '(#\space #\tab #\newline #\return)) (= (char->integer c) 160))
              (boundary #\space)
              (begin (when space (write-char space out))
                     (set! space #f) (set! wrote? #t) (write-char c out))))
        (let scan ((i 0) (hidden '()))
          (when (< i len)
            (let* ((c (string-ref html i)) (j (+ i 1))
                   (next (and (< j len) (string-ref html j))))
              (cond
               ((and (char=? c #\<) (<= (+ i 4) len)
                     (string=? "<!--" (substring html i (+ i 4))))
                (let ((end (string-search-forward "-->" html (+ i 4))))
                  (scan (if end (+ end 3) len) hidden)))
               ((and (char=? c #\<) next (memv next '(#\! #\?)))
                (scan (notmuch--html-tag-end html (+ j 1) len) hidden))
               ((and (char=? c #\<) next
                     (or (notmuch--html-name-start? next)
                         (and (char=? next #\/) (< (+ j 1) len)
                              (notmuch--html-name-start? (string-ref html (+ j 1))))))
                (let* ((close? (char=? next #\/)) (start (if close? (+ j 1) j))
                       (end (let name-end ((p (+ start 1)))
                              (if (and (< p len) (notmuch--html-name-char? (string-ref html p)))
                                  (name-end (+ p 1)) p)))
                       (name (string-downcase (substring html start end))))
                  (when (and (null? hidden)
                             (member name '("p" "div" "br" "hr" "li" "tr" "ul" "ol" "pre" "blockquote"
                                            "h1" "h2" "h3" "h4" "h5" "h6" "section" "article" "dt" "dd")))
                    (boundary #\newline))
                  (scan (notmuch--html-tag-end html end len)
                        (cond ((and close? (pair? hidden) (string=? name (car hidden))) (cdr hidden))
                              ((and (not close?) (member name '("head" "title" "style" "script" "template"))
                                    (or (null? hidden) (member (car hidden) '("head" "template"))))
                               (cons name hidden))
                              (else hidden)))))
               ((pair? hidden) (scan j hidden))
               ((char=? c #\&)
                (let* ((end (let entity-end ((p j))
                              (and (< p len) (< (- p j) 12)
                                   (let ((d (string-ref html p)))
                                     (cond ((char=? d #\;) p)
                                           ((or (char=? d #\#) (notmuch--html-name-char? d))
                                            (entity-end (+ p 1)))
                                           (else #f))))))
                       (decoded (and end (notmuch--html-entity (substring html j end)))))
                  (emit (or decoded c))
                  (scan (if decoded (+ end 1) j) hidden)))
               (else (emit c) (scan j hidden)))))))))))

;; The most bytes of HTML, as UTF-8, a frame is given to show as a page (docs/design/mail-html.md).
;; A UTF-8 byte count is never below the UTF-16 count, so this also keeps within Workbench's cap.
(define notmuch--html-page-limit 2097152)

(define (notmuch--html-over-page-limit? html)
  (> (string->utf8-length html) notmuch--html-page-limit))

(defvar notmuch-show-html-text-limit 262144
  "Characters of HTML one redraw of an attached show view converts to text.
edwind must finish a frame's command within 2 s; HTML past this budget is named, not converted.")

(define (notmuch--plain-body message #!optional budget)
  "Return MESSAGE's selected body as display-safe plain text, or #f.
BUDGET, a one-element vector, holds the characters of HTML still to be converted; a larger part is named instead."
  (let* ((segments (apply append (map notmuch--mime-body (notmuch--get message "body" '()))))
         (texts (filter (lambda (text) (not (string-null? (string-trim text))))
                        (map (lambda (segment)
                               (let ((text (notmuch--get (cdr segment) "content")))
                                 (cond ((eq? (car segment) 'plain) (notmuch--safe-text text))
                                       ((and (not (default-object? budget))
                                             (> (string-length text) (vector-ref budget 0)))
                                        (format #f "[HTML part ~a: too large to show as text]"
                                                (notmuch--show-attachment-number (cdr segment))))
                                       (else
                                        (unless (default-object? budget)
                                          (vector-set! budget 0 (- (vector-ref budget 0) (string-length text))))
                                        (notmuch--html-text text)))))
                             segments))))
    (and (pair? texts) (string-join texts "\n\n"))))

(define (notmuch--html-parts parts)
  "The text/html leaves of PARTS that are not attachments, in order, the unchosen alternatives included."
  (append-map (lambda (part)
                (let ((type (notmuch--mime-type part)) (content (notmuch--get part "content")))
                  (cond ((notmuch--mime-explicit-attachment? part) '())
                        ((string=? type "text/html") (list part))
                        ((and (string-prefix? "multipart/" type) (list? content)
                              (not (string=? type "multipart/encrypted")))
                         (notmuch--html-parts content))
                        (else '()))))
              parts))

(define (notmuch--mime-attachments parts)
  (apply append
         (map (lambda (part)
                (let ((type (notmuch--mime-type part)) (content (notmuch--get part "content")))
                  (cond ((notmuch--mime-explicit-attachment? part) (list part))
                        ((string-prefix? "multipart/" type)
                         (notmuch--mime-attachments (if (list? content) content '())))
                        ((member type '("text/plain" "text/html" "application/pgp-signature"
                                        "application/pkcs7-signature" "application/x-pkcs7-signature"
                                        "application/pgp-encrypted")) '())
                        (else (list part)))))
              parts)))

(define-derived-mode notmuch-show-mode special-mode "Notmuch Show"
  "Read grouped Notmuch messages and save their MIME attachments."
  (set-buffer-read-only! #t))

(defvar-local notmuch--show-query #f)
(defvar-local notmuch--show-entries '())
(defvar-local notmuch--show-spans '())

;; Each displayed span is #(start entry). Action targets are text properties
;; on the rendered controls, never reconstructed from untrusted message text.
;; Each entry is #(message depth expanded? show-headers? expanded-folds).
(define (notmuch--show-id entry) (notmuch--get (vector-ref entry 0) "id"))
(define (notmuch--show-entry-query entry) (notmuch--query-term "id" (notmuch--show-id entry)))

(define (notmuch--show-fetch query)
  (notmuch--json "show" "--format=json" "--decrypt=false" "--include-html" "--entire-thread=true" "--" query))

(define (notmuch--show-build forest old)
  (define (walk nodes depth rest)
    (if (null? nodes) rest
        (let* ((node (car nodes)) (mail (car node))
               (tail (walk (cadr node) (+ depth 1) (walk (cdr nodes) depth rest))))
          (if (not mail) tail
              (let* ((id (notmuch--get mail "id")) (previous (assoc id old)))
                (cons (if previous
                          (let ((entry (cdr previous)))
                            (vector mail depth (vector-ref entry 2) (vector-ref entry 3) (vector-ref entry 4)))
                          (vector mail depth (and (notmuch--get mail "match") (not (notmuch--get mail "excluded"))
                                                  (member "unread" (notmuch--get mail "tags" '())) #t)
                                  #t '()))
                      tail))))))
  (let* ((entries (let threads ((trees forest))
                    (if (null? trees) '() (walk (car trees) 0 (threads (cdr trees))))))
         (preferred (or (find (lambda (entry) (vector-ref entry 2)) entries)
                        (find (lambda (entry)
                                (and (notmuch--get (vector-ref entry 0) "match")
                                     (not (notmuch--get (vector-ref entry 0) "excluded")))) entries)
                        (and (pair? entries) (car entries)))))
    (when (and (null? old) preferred) (vector-set! preferred 2 #t))
    (cons preferred entries)))

(define (notmuch--show-span-at pos)
  (let next ((spans notmuch--show-spans) (hit #f))
    (if (or (null? spans) (> (vector-ref (car spans) 0) pos)) hit
        (next (cdr spans) (car spans)))))

(define (notmuch--show-span-at-point)
  (notmuch--show-span-at (point)))

(define (notmuch--show-current-entry)
  (let ((span (notmuch--show-span-at-point)))
    (if span (vector-ref span 1) (user-error "No Notmuch message at point"))))

(define (notmuch--show-action-at-point)
  (get-text-property (point) 'notmuch-action))

(define (notmuch--show-attachment-number part)
  (let ((id (notmuch--get part "id")))
    (if (number? id) (number->string id) id)))

(define (notmuch--show-split-while predicate lines)
  (let walk ((rest lines) (head '()))
    (if (and (pair? rest) (predicate (car rest))) (walk (cdr rest) (cons (car rest) head))
        (cons (reverse head) rest))))

(define (notmuch--show-signature? line)
  (or (string=? line "-- ") (string=? line "--")))

(define (notmuch--show-quote? line)
  (string-prefix? ">" (string-trim-left line)))

(define (notmuch--show-insert-body entry text action!)
  (define (fold label n lines)
    (let ((open? (memv n (vector-ref entry 4))))
      (action! 'fold n
               (lambda ()
                 (insert (format #f "[~a~a: ~a line~a]\n" (if open? "-" "+") label
                                 (length lines) (if (null? (cdr lines)) "" "s")))
                 (when open? (insert (string-join lines "\n") "\n"))))))
  (let lines ((rest (string-split (if (string-suffix? "\n" text)
                                      (substring text 0 (- (string-length text) 1)) text)
                                  #\newline))
              (n 0))
    (when (pair? rest)
      (cond ((notmuch--show-signature? (car rest)) (fold "Signature" n rest))
            ((notmuch--show-quote? (car rest))
             (let ((group (notmuch--show-split-while notmuch--show-quote? rest)))
               (fold "Quote" n (car group))
               (lines (cdr group) (+ n 1))))
            (else (let ((group (notmuch--show-split-while
                                (lambda (line) (not (or (notmuch--show-quote? line) (notmuch--show-signature? line))))
                                rest)))
                    (insert (string-join (car group) "\n") "\n")
                    (lines (cdr group) n)))))))

(define (notmuch--show-render entry #!optional target-action)
  ;; Attached, edwind draws the view within a frame command's deadline: bound the HTML converted.
  (let ((target (point-min)) (spans '()) (budget (vector notmuch-show-html-text-limit)))
    (with-inhibit-read-only
      (erase-buffer)
      (insert "Notmuch Show: " (notmuch--one-line notmuch--show-query) "\n\n")
      (when (null? notmuch--show-entries) (insert "No messages.\n"))
      (for-each
       (lambda (item)
         (let* ((mail (vector-ref item 0)) (headers (notmuch--get mail "headers" '()))
                (expanded? (vector-ref item 2)) (start (point)))
           (define (action! kind value write-row)
             (let ((beg (point)))
               (write-row)
               (put-text-property beg (point) 'notmuch-action (cons kind value))
               (when (and (eq? item entry) target-action (eq? kind (car target-action))
                          (equal? value (cdr target-action)))
                 (set! target beg))))
           (when (eq? item entry) (set! target start))
           (insert (make-string (* 2 (min 10 (vector-ref item 1))) #\space)
                   (if expanded? "[-] " "[+] ")
                   (notmuch--one-line (notmuch--get headers "From" "(unknown sender)")) "  "
                   (notmuch--one-line (notmuch--get mail "date_relative" "")) "  "
                   (notmuch--one-line (notmuch--get headers "Subject" "(no subject)")) "  ("
                   (string-join (map notmuch--one-line (notmuch--get mail "tags" '())) " ") ")\n")
           (when expanded?
             (when (vector-ref item 3)
               (for-each (lambda (pair)
                           (when (string? (cdr pair))
                             (insert (notmuch--one-line (car pair)) ": " (notmuch--one-line (cdr pair)) "\n")))
                         headers)
               (insert "\n"))
             (let ((text (if (image-server?) (notmuch--plain-body mail budget) (notmuch--plain-body mail))))
               (when text (notmuch--show-insert-body item text action!)))
             (for-each
              (lambda (part)
                (action! 'attachment part
                         (lambda ()
                           (insert "[Attachment " (notmuch--show-attachment-number part) ": "
                                   (notmuch--one-line (notmuch--get part "filename" "(unnamed)")) " ("
                                   (notmuch--one-line (notmuch--mime-type part)) ")]\n"))))
              (notmuch--mime-attachments (notmuch--get mail "body" '())))
             ;; Attached, a frame can open an HTML part as a page (notmuch-show-html-part).
             (when (image-server?)
               (for-each
                (lambda (part)
                  (action! 'html (notmuch--get part "id")
                           (lambda ()
                             (insert "[HTML part " (notmuch--show-attachment-number part)
                                     (if (notmuch--html-over-page-limit? (notmuch--get part "content" ""))
                                         ": over 2 MiB, too large to open as a page]\n"
                                         ": H opens it as a page]\n")))))
                (notmuch--html-parts (notmuch--get mail "body" '())))))
           (set! spans (cons (vector start item) spans))
           (insert "\n")))
       notmuch--show-entries)
      (setq-local notmuch--show-spans (reverse spans))
      (set-buffer-modified-p #f)
      (goto-char target))
    (notmuch--present)))

(define-command (notmuch-show #!optional query)
  "Show the complete threads containing messages matching QUERY."
  (interactive)
  (let ((query (string-trim (or query (notmuch--read "Notmuch show query: ")))))
    (when (string-null? query) (user-error "Enter a notmuch query"))
    (let* ((result (notmuch--show-build (notmuch--show-fetch query) '()))
           (name (format #f "*Notmuch Show: ~a*" (notmuch--one-line query)))
           (existing (get-buffer name))
           (buf (if (and existing (not (with-current-buffer existing
                                        (equal? notmuch--show-query query))))
                    (notmuch--buffer (generate-new-buffer-name name))
                    (notmuch--buffer name))))
      (set-buffer buf)
      (unless (eq? (major-mode) 'notmuch-show-mode) (notmuch-show-mode))
      (setq-local notmuch--show-query query notmuch--show-entries (cdr result))
      (notmuch--show-render (car result))
      buf)))

(define-command (notmuch-show-refresh)
  "Refresh this view, retaining the current message and expansion choices."
  (interactive)
  (unless notmuch--show-query (user-error "No Notmuch Show query in this buffer"))
  (notmuch--show-refresh-in-buffer (current-buffer) notmuch--show-query))

(define (notmuch--show-refresh-in-buffer buf query)
  (when (and (memq buf (buffer-list))
             (with-current-buffer buf (equal? notmuch--show-query query)))
    (let ((forest (notmuch--show-fetch query)))
      ;; Fetch before entering the synchronous with-current-buffer extent.
      (when (memq buf (buffer-list))
        (with-current-buffer buf
          (when (equal? notmuch--show-query query)
            (let* ((span (notmuch--show-span-at-point))
                   (id (and span (notmuch--show-id (vector-ref span 1))))
                   (old (map (lambda (entry) (cons (notmuch--show-id entry) entry)) notmuch--show-entries))
                   (result (notmuch--show-build forest old))
                   (entry (or (and id (find (lambda (item) (equal? id (notmuch--show-id item))) (cdr result)))
                              (car result))))
              (setq-local notmuch--show-entries (cdr result))
              (notmuch--show-render entry))))))))

(define (notmuch--show-move forward? expanded?)
  (let* ((current (notmuch--show-span-at-point))
         (pos (if current (vector-ref current 0) (point)))
         (spans (if forward? notmuch--show-spans (reverse notmuch--show-spans)))
         (target (find (lambda (span)
                         (and ((if forward? > <) (vector-ref span 0) pos)
                              (or (not expanded?) (vector-ref (vector-ref span 1) 2)))) spans)))
    (if target (begin (goto-char (vector-ref target 0)) (notmuch--present))
        (message (if forward? "No next Notmuch message" "No previous Notmuch message")))))

(define-command (notmuch-show-next-message)
  "Go to the next message summary." (interactive) (notmuch--show-move #t #f))
(define-command (notmuch-show-previous-message)
  "Go to the previous message summary." (interactive) (notmuch--show-move #f #f))
(define-command (notmuch-show-next-open-message)
  "Go to the next expanded message." (interactive) (notmuch--show-move #t #t))
(define-command (notmuch-show-previous-open-message)
  "Go to the previous expanded message." (interactive) (notmuch--show-move #f #t))

(define-command (notmuch-show-toggle-message)
  "Expand or collapse the message at point."
  (interactive)
  (let ((entry (notmuch--show-current-entry)))
    (vector-set! entry 2 (not (vector-ref entry 2)))
    (notmuch--show-render entry)))

(define-command (notmuch-show-toggle-headers)
  "Toggle full headers for the current message."
  (interactive)
  (let ((entry (notmuch--show-current-entry)))
    (if (vector-ref entry 2)
        (vector-set! entry 3 (not (vector-ref entry 3)))
        (begin (vector-set! entry 2 #t) (vector-set! entry 3 #t)))
    (notmuch--show-render entry)))

(define-command (notmuch-show-save-attachment)
  "Save the attachment at point, or choose a part from the current message."
  (interactive)
  (let* ((entry (notmuch--show-current-entry)) (action (notmuch--show-action-at-point))
         (query (notmuch--show-entry-query entry))
         (parts (notmuch--mime-attachments (notmuch--get (vector-ref entry 0) "body" '())))
         (part (cond ((and action (eq? (car action) 'attachment)) (cdr action))
                     ((null? parts) (user-error "This message has no attachments"))
                     ((null? (cdr parts)) (car parts))
                     (else
                      (let ((part-number (string-trim
                                          (notmuch--read
                                           (format #f "Attachment part (~a): "
                                                   (string-join (map notmuch--show-attachment-number parts) ", "))))))
                        (or (find (lambda (part) (string=? part-number (notmuch--show-attachment-number part))) parts)
                            (user-error "No attachment with that part number"))))))
         (path (notmuch--read "Save attachment to: ")))
    (when (string-null? (string-trim path)) (user-error "Enter an attachment destination"))
    (notmuch--process (list notmuch-program "show" "--format=raw" "--decrypt=false" "--exclude=false"
                           (string-append "--part=" (notmuch--show-attachment-number part)) "--" query)
                     #f path)
    (message "Saved attachment to ~a" path)))

(define (notmuch--short text)
  (let ((line (notmuch--one-line text)))
    (if (> (string-length line) 1024) (substring line 0 1024) line)))

(define (notmuch--html-part-target buffer-name pos version)
  "Return (MESSAGE . PART) for the HTML part at POS of a show buffer as a frame saw it at VERSION."
  (let ((buf (and (string? buffer-name) (get-buffer buffer-name))))
    (unless (and buf (with-current-buffer buf (eq? (major-mode) 'notmuch-show-mode)))
      (user-error "Not a notmuch show buffer"))
    (unless (and (exact-integer? version) (eqv? version (buffer-server-version buf)))
      (user-error "The message view changed or is not current; select the message again"))
    (with-current-buffer buf
      (unless (and (exact-integer? pos) (<= (point-min) pos (point-max)))
        (user-error "No notmuch message at that position"))
      ;; Only text properties Edwin drew name a part. Message text, which mail can forge, never does.
      (let* ((span (or (notmuch--show-span-at pos) (user-error "No notmuch message at that position")))
             (mail (vector-ref (vector-ref span 1) 0))
             (parts (notmuch--html-parts (notmuch--get mail "body" '())))
             (action (get-text-property pos 'notmuch-action))
             (part (if (and action (eq? (car action) 'html))
                       (find (lambda (part) (equal? (notmuch--get part "id") (cdr action))) parts)
                       (and (pair? parts) (car parts)))))
        (unless part (user-error "This message has no HTML part"))
        (cons mail part)))))

(define (notmuch--html-page-check html n)
  (when (notmuch--html-over-page-limit? html)
    (user-error (format #f "HTML part ~a is over 2 MiB, too large to open as a page" n)))
  html)

(define (notmuch-show-html-part buffer-name pos version)
  "Return (HTML INFO) for the HTML part at POS in the notmuch show buffer BUFFER-NAME, as a frame saw it
at shared VERSION (buffer-server-version): the part of the HTML line at POS, else the first HTML part of
the message there. HTML is the part's text, untrusted and unrendered, at most 2 MiB. INFO is an alist of
one-line strings: subject, from, date and message-id."
  (let* ((target (notmuch--html-part-target buffer-name pos version))
         (mail (car target)) (part (cdr target))
         (n (notmuch--show-attachment-number part))
         (query (notmuch--query-term "id" (notmuch--get mail "id")))
         (headers (notmuch--get mail "headers" '())))
    (notmuch--html-page-check (notmuch--get part "content" "") n)
    (let* ((meta (notmuch--json "show" "--format=json" "--decrypt=false" "--exclude=false"
                                (string-append "--part=" n) "--" query))
           (charset (string-downcase (notmuch--get meta "content-charset" ""))))
      (unless (string=? (notmuch--mime-type meta) "text/html")
        (user-error "The message changed; select it again"))
      ;; notmuch's JSON drops bytes invalid in a declared UTF-8. The raw part keeps them, and Edwin
      ;; decodes it with U+FFFD for each. Other charsets need notmuch's conversion, so take its JSON.
      ;; Either read is bounded before the size check: on edwind, process-run-async's hub adapter
      ;; kills the child once a stream passes 4 MiB (PIPE_LIMIT, server/hub-pipe-runner.mts) and the
      ;; read fails, so at most 4 MiB is ever held. Raw bytes the JSON dropped can reach that bound.
      (list (notmuch--html-page-check
             (if (member charset '("utf-8" "utf8" "us-ascii" ""))
                 (notmuch--run "show" "--format=raw" "--decrypt=false" "--exclude=false"
                               (string-append "--part=" n) "--" query)
                 (let ((content (notmuch--get (notmuch--json "show" "--format=json" "--decrypt=false"
                                                             "--exclude=false" "--include-html"
                                                             (string-append "--part=" n) "--" query)
                                              "content")))
                   (if (string? content) content (user-error "notmuch returned no HTML for this part"))))
             n)
            (list (cons 'subject (notmuch--short (notmuch--get headers "Subject" "")))
                  (cons 'from (notmuch--short (notmuch--get headers "From" "")))
                  (cons 'date (notmuch--short (notmuch--get headers "Date" "")))
                  (cons 'message-id (notmuch--short (notmuch--get mail "id" ""))))))))

(define-command (notmuch-show-html-page)
  "Open the HTML part at point as a Workbench page: the part of the HTML line at point, else the first
HTML part of the message there. Only a frame attached to edwind inside Workbench can do this."
  (interactive) (:where 'frame)
  (unless (eq? (major-mode) 'notmuch-show-mode) (user-error "Not a notmuch show buffer"))
  (when (image-local?) (user-error "Opening an HTML part as a page needs Edwin attached to edwind"))
  ;; Looked up when the command runs, in the frame: only Workbench's runtime defines it.
  (unless (bound? 'wb-show-mail-html) (user-error "Opening an HTML part as a page needs Workbench"))
  (let ((version (or (buffer-server-version)
                     (user-error "The message view is still updating; try again"))))
    ;; The HTML goes to wb-show-mail-html only: never to a buffer, the kill ring or the echo area.
    ;; So return #f, not the future, whose value an evaluation would show.
    (future-then (server-eval-async (list 'notmuch-show-html-part (buffer-name) (point) version))
                 (lambda (result)
                   (guard (err (else (message "~a" (error-message err))))
                     (wb-show-mail-html (car result) (cadr result))))
                 (lambda (err) (message "~a" (error-message err))))
    #f))

(define-command (notmuch-show-activate)
  "Toggle the fold at point, save the attachment at point, or toggle the message."
  (interactive)
  (let ((action (notmuch--show-action-at-point)))
    (cond ((and action (eq? (car action) 'attachment)) (notmuch-show-save-attachment))
          ((not (and action (eq? (car action) 'fold))) (notmuch-show-toggle-message))
          (else (let* ((entry (notmuch--show-current-entry)) (n (cdr action)) (open (vector-ref entry 4)))
                  (vector-set! entry 4 (if (memv n open) (filter (lambda (id) (not (= n id))) open) (cons n open)))
                  (notmuch--show-render entry (cons 'fold n)))))))

(define-command (notmuch-show-reply)
  "Compose a reply to the sender of the current message."
  (interactive) (notmuch--reply (notmuch--show-entry-query (notmuch--show-current-entry)) #f))
(define-command (notmuch-show-reply-all)
  "Compose a reply to all recipients of the current message."
  (interactive) (notmuch--reply (notmuch--show-entry-query (notmuch--show-current-entry)) #t))

(define (notmuch--show-change-tag change #!optional prompt)
  (let ((buf (current-buffer)) (view-query notmuch--show-query)
        (query (notmuch--show-entry-query (notmuch--show-current-entry))))
    (notmuch--tag query (list (notmuch--tag-change change prompt)))
    (notmuch--show-refresh-in-buffer buf view-query)))

(define-command (notmuch-show-add-tag)
  "Add a tag to the current message."
  (interactive)
  (notmuch--show-change-tag "+" "Add tag: "))
(define-command (notmuch-show-remove-tag)
  "Remove a tag from the current message."
  (interactive)
  (notmuch--show-change-tag "-" "Remove tag: "))
(define-command (notmuch-show-mark-read)
  "Remove the unread tag from the current message."
  (interactive) (notmuch--show-change-tag "-unread"))
(define-command (notmuch-show-archive)
  "Remove the inbox tag from the current message."
  (interactive) (notmuch--show-change-tag "-inbox"))
(define-command (notmuch-show-archive-thread)
  "Remove the inbox tag from all messages currently listed in Show."
  (interactive)
  (when (null? notmuch--show-entries) (user-error "No Notmuch messages in this view"))
  (let ((buf (current-buffer)) (view-query notmuch--show-query))
    (notmuch--tag (string-join (map notmuch--show-entry-query notmuch--show-entries) " OR ") '("-inbox"))
    (notmuch--show-refresh-in-buffer buf view-query)))

(notmuch--bind 'notmuch-show-mode notmuch-show-mode-map
               '(("RET" . notmuch-show-activate) ("TAB" . notmuch-show-toggle-message)
                 ("N" . notmuch-show-next-message) ("P" . notmuch-show-previous-message)
                 ("n" . notmuch-show-next-open-message) ("p" . notmuch-show-previous-open-message)
                 ("] m" . notmuch-show-next-message) ("[ m" . notmuch-show-previous-message)
                 ("h" . notmuch-show-toggle-headers) ("w" . notmuch-show-save-attachment)
                 ("H" . notmuch-show-html-page) ("r". notmuch-show-reply) ("R" . notmuch-show-reply-all)
                 ("+" . notmuch-show-add-tag) ("-" . notmuch-show-remove-tag)
                 ("C-c C-r" . notmuch-show-mark-read) ("a" . notmuch-show-archive)
                 ("A" . notmuch-show-archive-thread) ("s" . notmuch-search)
                 ("m" . notmuch-compose) ("t" . notmuch-search-by-tag)
                 ("q" . quit-window)))
(notmuch--refresh-keys 'notmuch-show-mode notmuch-show-mode-map 'notmuch-show-refresh)


;;; Compose and reply

(defcustom notmuch-sendmail-command #f
  "Sending is disabled unless set to literal argv for a sendmail-style program reading stdin.
It must take recipients only from To, Cc, and Bcc, and strip Bcc before delivery.")
(defcustom notmuch-sent-folder #f
  "Maildir-relative folder for a sent copy, or #f to disable filing.")
(defcustom notmuch-compose-markdown #f
  "Whether a new draft is a Markdown draft, sent as its text plus an HTML part made from it.
C-c m toggles one draft.")
(defvar notmuch-compose-markdown-limit 262144
  "Characters at most in the body of a Markdown draft; a longer one is refused, not sent.")
(defvar notmuch-compose-markdown-seconds 5
  "Seconds at most that making a Markdown draft's HTML may take; past that, sending is refused.")
(defcustom notmuch-default-from #f
  "Configured email for a new message, or #f to use notmuch's user.primary_email.
Replies use the identity selected by notmuch when it matches a configured address.")

(defvar-local notmuch--compose-state #f "Draft's current send/filing state.")
(defvar-local notmuch--compose-pending-copy #f "Draft snapshot and wire text of an already accepted but unfiled message.")
(put 'notmuch--compose-state 'permanent-local #t)
(put 'notmuch--compose-pending-copy 'permanent-local #t)
(define-minor-mode notmuch-compose-markdown-mode
  "Whether this draft is sent as Markdown: its text as written, plus an HTML part made from it."
  :variable 'notmuch--compose-markdown :lighter " Markdown")
(put 'notmuch--compose-markdown 'permanent-local #t)

(define-derived-mode notmuch-compose-mode text-mode "Notmuch Draft"
  "Edit one plain-text mail draft. Separate its headers from its body with an empty line."
  #f)

(define notmuch--compose-address-re
  (let ((atom "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+")
        (label "[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?"))
    (regexp (string-append "^" atom "(?:\\." atom ")*@" label "(?:\\." label ")*$"))))
(define notmuch--compose-header-re (regexp "^([A-Za-z][A-Za-z0-9-]*):(.*)$"))
(define notmuch--compose-header-control-re (regexp "[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f\\u2028\\u2029]"))
(define notmuch--compose-field-names
  '(("from" . "From") ("to" . "To") ("cc" . "Cc") ("bcc" . "Bcc")
    ("subject" . "Subject") ("reply-to" . "Reply-To")
    ("in-reply-to" . "In-Reply-To") ("references" . "References")))
(define notmuch--compose-recipient-fields '("to" "cc" "bcc"))

(define (notmuch--compose-parse text)
  "Parse a draft as (HEADERS . BODY). Header names are lowercase and values unfolded."
  (let ((text (string-replace text "\r\n" "\n")))
    (let loop ((start 0) (head #f) (rest '()))
      (let* ((end (or (string-search-forward "\n" text start)
                      (user-error "Separate mail headers and body with an empty line")))
             (next (+ end 1))
             (line (substring text start end)))
        (cond
         ((string-null? line)
          (cons (reverse (if head (cons head rest) rest)) (substring text next)))
         ((regexp-match notmuch--compose-header-control-re line)
          (user-error "Control character in a mail header"))
         ((memv (string-ref line 0) '(#\space #\tab))
          (unless head (user-error "Mail header continuation without a header"))
          (let ((value (string-trim line)))
            (loop next (if (string-null? value) head
                      (cons (car head) (string-append (cdr head)
                                                     (if (string-null? (cdr head)) "" " ") value)))
                  rest)))
         (else
          (let* ((match (regexp-match notmuch--compose-header-re line))
                 (headers (if head (cons head rest) rest)))
            (unless match (user-error "Malformed mail header (expected Name: value)"))
            (let ((key (string-downcase (cadr match))))
              (when (assoc key headers) (user-error (string-append "Duplicate mail header: " (cadr match))))
              (loop next (cons key (string-trim (caddr match))) headers)))))))))

(define (notmuch--compose-mailboxes value)
  "Parse a list of (ADDRESS . NAME) mailboxes in bare or display-name <address> syntax.
Reject ambiguous/obsolete address forms rather than give sendmail recipients not named in the prompt."
  (define (mailbox text)
    (let* ((angle (regexp-match (regexp "^(.*)<([^<>]+)>$") text))
           (address (if angle (string-trim (caddr angle)) text))
           (phrase (if angle (string-trim (cadr angle)) ""))
           (quoted (regexp-match (regexp "^\"((?:[^\"\\\\]|\\\\.)*)\"$") phrase)))
      (unless (and (regexp-match notmuch--compose-address-re address)
                   (or quoted (not (regexp-match (regexp "[<>@,;:\"()\\[\\]\\\\]") phrase))))
        (user-error "Use email@example.org or Name <email@example.org> in mail address headers"))
      (cons address (if quoted (regexp-replace (regexp "\\\\(.)") (cadr quoted) "$1") phrase))))
  (if (string-null? value) '()
      (let ((len (string-length value)))
        (let loop ((start 0) (i 0) (quoted? #f) (result '()))
          (cond
           ((= i len)
            (when quoted? (user-error "Unclosed quote in a mail address"))
            (reverse (cons (mailbox (string-trim (substring value start i))) result)))
           ((and quoted? (char=? (string-ref value i) #\\))
            (if (< (+ i 1) len) (loop start (+ i 2) #t result)
                (user-error "Unclosed escape in a mail address")))
           ((char=? (string-ref value i) #\") (loop start (+ i 1) (not quoted?) result))
           ((and (not quoted?) (char=? (string-ref value i) #\,))
            (loop (+ i 1) (+ i 1) #f (cons (mailbox (string-trim (substring value start i))) result)))
           (else (loop start (+ i 1) quoted? result)))))))

(define (notmuch--compose-phrase name)
  (if (regexp-match (regexp "^[A-Za-z0-9_ -]+$") name) name
      (string-append "\"" (string-replace (string-replace name "\\" "\\\\") "\"" "\\\"") "\"")))

(define (notmuch--compose-config-values key)
  (filter (lambda (line) (not (string-null? line)))
          (map string-trim (string-split (notmuch--run "config" "get" key) #\newline))))

(define (notmuch--compose-identities)
  "Read (ADDRESS . NAME) identities, primary first, from the active notmuch configuration."
  (let* ((names (notmuch--compose-config-values "user.name"))
         (primary (notmuch--compose-config-values "user.primary_email"))
         (aliases (notmuch--compose-config-values "user.other_email"))
         (name (if (pair? names) (notmuch--one-line (car names)) "")))
    (unless (and (pair? primary) (regexp-match notmuch--compose-address-re (car primary)))
      (user-error "Set a valid notmuch user.primary_email before composing"))
    (map (lambda (address) (cons address name))
         (cons (car primary) (filter (lambda (address) (regexp-match notmuch--compose-address-re address)) aliases)))))

(define (notmuch--compose-identity identities address)
  (and (string? address) (find (lambda (entry) (string-ci=? (car entry) address)) identities)))

(define (notmuch--compose-identity-text identity)
  (if (string-null? (cdr identity)) (car identity)
      (string-append (notmuch--compose-phrase (cdr identity)) " <" (car identity) ">")))

;;; Address book (owned by standalone Edwin or by edwind, never by its clients)

(defcustom notmuch-address-query "*"
  "Notmuch query limiting the messages used for address lookup and completion.")
(defcustom notmuch-address-sent-query "tag:sent"
  "Notmuch query identifying sent messages, within `notmuch-address-query`.")

(define notmuch--address-cache #f)
(define notmuch--address-generation 0)

(define (notmuch--address-forget)
  (set! notmuch--address-cache #f)
  (set! notmuch--address-generation (+ notmuch--address-generation 1))
  #t)

(define (notmuch--address-key)
  (list notmuch-program notmuch-address-query notmuch-address-sent-query notmuch--address-generation))

(define (notmuch--address-less? a b)
  ;; Written-to mailboxes first; compare like counts within each group.
  (let ((sent-a (vector-ref a 3)) (sent-b (vector-ref b 3))
        (received-a (vector-ref a 4)) (received-b (vector-ref b 4)))
    (cond ((not (= sent-a sent-b)) (> sent-a sent-b))
          ((not (= received-a received-b)) (> received-a received-b))
          (else (string<? (vector-ref a 0) (vector-ref b 0))))))

(define (notmuch--address-catalog incoming outgoing)
  (let ((table (make-hash-table)))
    (define (collect rows sent?)
      (for-each
       (lambda (row)
         (let ((address (notmuch--get row "address")))
           (when (and (string? address) (regexp-match notmuch--compose-address-re address))
             (let* ((key (string-downcase address))
                    (name (notmuch--one-line (or (notmuch--get row "name") "")))
                    (count (notmuch--get row "count" 0))
                    (previous (hash-table-ref/default table key #f)))
               (if previous
                   (begin
                     (vector-set! previous 4 count)
                     (when (string-null? (vector-ref previous 2))
                       (vector-set! previous 2 name)))
                   (hash-table-set! table key
                                    (vector key address name (if sent? count 0) (if sent? 0 count))))))))
       rows))
    (collect outgoing #t)
    (collect incoming #f)
    (map (lambda (row)
           (let ((address (vector-ref row 1)) (name (vector-ref row 2)))
             (vector (vector-ref row 0) (string-downcase name)
                     (notmuch--compose-identity-text (cons address name)))))
         (sort (hash-table-values table) notmuch--address-less?))))

(define (notmuch--address-load run receive)
  ;; RUN calls its continuation with stdout. On edwind it suspends this thread;
  ;; standalone starts a future and lets the frame keep dispatching keys.
  (let ((key (notmuch--address-key)))
    (if (and notmuch--address-cache (equal? key (car notmuch--address-cache)))
        (receive (cdr notmuch--address-cache))
        (let ((argv (list (car key) "address" "--format=json" "--deduplicate=address" "--output=count")))
          (run (append argv (list "--output=sender" "--" (cadr key)))
               (lambda (incoming)
                 (run (append argv (list "--output=recipients" "--"
                                        (notmuch--and-query (cadr key) (caddr key))))
                      (lambda (outgoing)
                        (unless (equal? key (notmuch--address-key))
                          (user-error "Address settings or cache changed; retry lookup"))
                        (let ((catalog (notmuch--address-catalog (parse-json incoming) (parse-json outgoing))))
                          (set! notmuch--address-cache (cons key catalog))
                          (receive catalog))))))))))

(define (notmuch--address-matches catalog needle)
  (let ((needle (string-downcase (string-trim needle))))
    (let scan ((rows catalog) (result '()) (left 200))
      (if (or (null? rows) (= left 0)) (reverse result)
          (let ((row (car rows)))
            (if (or (string-search-forward needle (vector-ref row 0) 0)
                    (string-search-forward needle (vector-ref row 1) 0))
                (scan (cdr rows) (cons (vector-ref row 2) result) (- left 1))
                (scan (cdr rows) result left)))))))

(define (notmuch--address-candidates needle)
  (notmuch--address-load
   (lambda (argv next) (next (notmuch--process argv #f #f)))
   (lambda (catalog) (notmuch--address-matches catalog needle))))

;; The frame owns point, restrictions, the popup and the kill ring. Keep just
;; one pending lookup in it so a repeat or C-g also cancels the underlying job.
(define notmuch--address-pending #f)

(define (notmuch--address-cancel)
  (when notmuch--address-pending
    (let ((future (car notmuch--address-pending)))
      (set! notmuch--address-pending #f)
      (when future (future-cancel future)))))

(define (notmuch--address-maybe-quit)
  (when (eq? last-command-event 'C-g) (notmuch--address-cancel)))

(on-frames (add-hook! 'pre-command-hook notmuch--address-maybe-quit))

(define (notmuch--address-request needle receive)
  (notmuch--address-cancel)
  (let ((request (list #f)))
    (define (fail err)
      (when (eq? request notmuch--address-pending)
        (set! notmuch--address-pending #f)
        (message "Address lookup: %s" (error-message err))))
    (define (finish candidates)
      (receive candidates)
      (set! notmuch--address-pending #f))
    (define (track future next)
      (set-car! request future)
      (future-then future
                   (lambda (value)
                     (when (eq? request notmuch--address-pending)
                       (guard (err (else (fail err))) (next value))))
                   fail))
    (set! notmuch--address-pending request)
    (guard (err (else (fail err)))
      (if (image-local?)
          (notmuch--address-load
           (lambda (argv next)
             (track (process-run-async argv)
                    (lambda (result) (next (notmuch--process-output argv result)))))
           (lambda (catalog) (finish (notmuch--address-matches catalog needle))))
          (track (server-eval-async (list 'notmuch--address-candidates needle)) finish))))
  #f)

(define-command (notmuch-address-refresh)
  "Clear the session's notmuch address cache. The next lookup reads the index again."
  (interactive)
  (notmuch--address-cancel)
  (if (image-local?)
      (begin (notmuch--address-forget) (message "Notmuch address cache cleared"))
      (future-then (server-eval-async '(notmuch--address-forget))
                   (lambda (_) (message "Notmuch address cache cleared"))))
  #f)

(define (notmuch--address-target)
  ;; Find the actual header even when narrowing hides its beginning or the
  ;; header/body separator. Widen only for inspection, never for a replacement.
  (define (slot cursor)
    (save-excursion
      (goto-char (point-min))
      (let ((separator (and (not (eqv? (char-after) #\newline))
                            (search-forward "\n\n" #f #t))))
        (and separator (< cursor (- separator 1))
             (begin
               (goto-char cursor)
               (let header ((start (line-beginning-position)))
                 (cond
                  ((memv (char-after start) '(#\space #\tab))
                   (and (> start (point-min))
                        (begin (goto-char (- start 1)) (header (line-beginning-position)))))
                  (else
                   (let ((field (regexp-match notmuch--compose-header-re
                                              (buffer-substring start (line-end-position)))))
                     (and field (member (string-downcase (cadr field)) notmuch--compose-recipient-fields)
                          (let* ((value (+ start (string-length (cadr field)) 1))
                                 (end (let continuation ((end (line-end-position)))
                                        (if (memv (char-after (+ end 1)) '(#\space #\tab))
                                            (begin (goto-char (+ end 1)) (continuation (line-end-position)))
                                            end))))
                            (and (>= cursor value)
                                 (notmuch--address-slot (buffer-substring value end) value cursor)))))))))))))
  (let* ((cursor (point)) (lo (point-min)) (hi (point-max))
         (target (if (= (- hi lo) (buffer-size (current-buffer) #t))
                     (slot cursor)
                     (unwind-protect (begin (widen) (slot cursor)) (narrow-to-region lo hi)))))
    (and target (<= lo (car target) cursor (cadr target) hi) target)))

(define (notmuch--address-slot text start cursor)
  ;; Tokenize commas and quoted strings together: a comma in a display name
  ;; (including inside an unfinished quote) cannot delimit another mailbox.
  (let ((offset (- cursor start)) (length (string-length text)))
    (define (target left right)
      (let* ((part (substring text left right))
             (trimmed (string-trim-left part))
             (begin (+ left (- (string-length part) (string-length trimmed))))
             (end (+ begin (string-length (string-trim-right trimmed))))
             (a (min begin offset))
             (z (max end offset)))
        (list (+ start a) (+ start z) (substring text a offset))))
    (let scan ((i 0) (left 0) (quoted? #f))
      (if (= i length) (target left i)
          (let ((c (string-ref text i)))
            (cond ((and quoted? (char=? c #\\)) (scan (min length (+ i 2)) left #t))
                  ((char=? c #\") (scan (+ i 1) left (not quoted?)))
                  ((and (not quoted?) (char=? c #\,))
                   (if (< i offset) (scan (+ i 1) (+ i 1) #f) (target left i)))
                  (else (scan (+ i 1) left quoted?))))))))

(define (notmuch--address-fragment prefix)
  (let ((angle (regexp-match (regexp "^(?:\"(?:[^\"\\\\]|\\\\.)*\"\\s*|[^\"<>]*)<([^<>]*)>?$") prefix))
        (quote (regexp-match (regexp "^\"((?:[^\"\\\\]|\\\\.)*)\"?$") prefix)))
    (notmuch--one-line (cond (angle (cadr angle))
                             (quote (regexp-replace (regexp "\\\\(.)") (cadr quote) "$1"))
                             (else prefix)))))

(define (notmuch--address-check-writable start end)
  ;; Text properties are metadata in Edwin; honor read-only regions explicitly.
  (when (buffer-read-only?) (user-error "Address target is read-only"))
  (let loop ((i start))
    (when (get-text-property i 'read-only) (user-error "Address target is read-only"))
    (when (< (+ i 1) end) (loop (+ i 1)))))

(define-command (notmuch-complete-address)
  "Complete the mailbox at point in a To, Cc or Bcc draft header."
  (interactive)
  (let* ((target (and (eq? (major-mode) 'notmuch-compose-mode) (notmuch--address-target)))
         (buffer (current-buffer)) (window (selected-window))
         (cursor (point)) (version (buffer-version)))
    (define (still-here?)
      (and (eq? window (selected-window)) (eq? buffer (current-buffer))
           (= version (buffer-version)) (= cursor (point))
           (eq? (major-mode) 'notmuch-compose-mode)
           (<= (point-min) (car target) (cadr target) (point-max))))
    (unless target (user-error "Point is not in an accessible To, Cc or Bcc address"))
    (let ((start (car target)) (end (cadr target)))
      (notmuch--address-check-writable start end)
      (notmuch--address-request
       (notmuch--address-fragment (caddr target))
       (lambda (candidates)
         (when (still-here?)
           (if (null? candidates) (message "No matching notmuch addresses")
               (show-completion-candidates
                start candidates
                (lambda (chosen)
                  (unless (still-here?) (user-error "Address target changed; retry completion"))
                  (notmuch--address-check-writable start end)
                  (replace-region start end chosen)
                  (goto-char (+ start (string-length chosen))))))))))))

(define notmuch--address-picker #f)

(define-command (notmuch--address-pick)
  (interactive)
  (let ((pick notmuch--address-picker))
    (set! notmuch--address-picker #f)
    (when pick (pick))))

(set-command-cooperative! 'notmuch--address-pick)

(define-command (notmuch-address-lookup)
  "Look up a name or partial email address. Copy the choice; with C-u, insert it."
  (interactive)
  (let* ((insert? current-prefix-arg)
         (buffer (current-buffer)) (window (selected-window))
         (cursor (point)) (version (buffer-version))
         (needle (read-minibuffer-string "Look up address: ")))
    (define (same-window?)
      (and (eq? window (selected-window)) (eq? buffer (current-buffer))))
    (notmuch--address-request
     needle
     (lambda (candidates)
       (when (same-window?)
         (if (null? candidates) (message "No matching notmuch addresses")
             (begin
               (set! notmuch--address-picker
                     (lambda ()
                       (when (same-window?)
                         (let ((chosen (completing-read "Choose address: " candidates #f #t)))
                           (if insert?
                               (begin
                                 (unless (and (same-window?) (= cursor (point)) (= version (buffer-version))
                                              (<= (point-min) cursor (point-max)))
                                   (user-error "Address insertion point changed; retry lookup"))
                                 (notmuch--address-check-writable cursor cursor)
                                 (insert chosen))
                               (begin (kill-new chosen) (message "Copied address to the kill ring")))))))
               (call-interactively 'notmuch--address-pick))))))))

(set-command-cooperative! 'notmuch-address-lookup)

(define (notmuch--compose-open from headers citation reply?)
  (let ((draft (notmuch--buffer (generate-new-buffer-name "*notmuch draft*"))))
    (set-buffer draft)
    (notmuch-compose-mode)
    (setq-local notmuch--compose-state 'draft)
    (when notmuch-compose-markdown (setq-local notmuch--compose-markdown #t))
    (insert "From: " from "\nTo: ")
    (let ((recipient-position (point)))
      (insert (notmuch--get headers "To" "") "\n")
      (let ((cc (notmuch--get headers "Cc")))
        (when (and cc (not (string-null? cc))) (insert "Cc: " cc "\n")))
      (insert "Subject: " (notmuch--get headers "Subject" "") "\n")
      (for-each (lambda (key)
                  (let ((value (notmuch--get headers key)))
                    (when (and value (not (string-null? value))) (insert key ": " value "\n"))))
                '("In-Reply-To" "References"))
      (insert "\n")
      (let ((body-position (point)))
        (when citation (insert "\n\n" citation))
        (goto-char (if reply? body-position recipient-position))))
    (set-buffer-modified-p #f)
    (notmuch--present)
    draft))

(define-command (notmuch-compose)
  "Open a new editable mail draft."
  (interactive)
  (let* ((identities (notmuch--compose-identities))
         (identity (if notmuch-default-from
                       (or (notmuch--compose-identity identities notmuch-default-from)
                           (user-error "notmuch-default-from must name a configured notmuch address"))
                       (car identities))))
    (notmuch--compose-open (notmuch--compose-identity-text identity) '() #f #f)))

(define (notmuch--compose-reply-headers reply)
  "Keep the generated public recipients and thread headers, never Bcc or Reply-To."
  (let ((headers (notmuch--get reply "reply-headers")))
    (unless (pair? headers) (user-error "notmuch returned no reply headers"))
    (filter-map (lambda (name)
                  (let ((value (or (notmuch--get headers name)
                                   (and (string=? name "In-Reply-To")
                                        (notmuch--get headers "In-reply-to")))))
                    (and (string? value) (cons name (notmuch--one-line value)))))
                '("From" "To" "Cc" "Subject" "In-Reply-To" "References"))))

(define (notmuch--reply query all?)
  (let* ((reply (notmuch--json "reply" "--format=json" "--decrypt=false"
                               (if all? "--reply-to=all" "--reply-to=sender") "--" query))
         (headers (notmuch--compose-reply-headers reply))
         (original (or (notmuch--get reply "original")
                       (user-error "notmuch returned no original message for this reply")))
         (original-headers (notmuch--get original "headers"))
         (from (notmuch--get headers "From" ""))
         (angle (regexp-match (regexp "<([^<>]+)>$") from))
         (identities (notmuch--compose-identities))
         (identity (or (notmuch--compose-identity identities (if angle (cadr angle) from))
                       (car identities)))
         (body (or (notmuch--plain-body original)
                   ;; `reply` leaves HTML part content out of its JSON.
                   (notmuch--plain-body
                    (notmuch--json "show" "--format=json" "--decrypt=false" "--include-html" "--part=0" "--" query))))
         (citation (and body (not (string-null? body))
                        (string-append (notmuch--one-line (or (notmuch--get original-headers "From") "Someone"))
                                       " wrote:\n"
                                       (string-join (map (lambda (line) (if (string-null? line) ">" (string-append "> " line)))
                                                         (string-split body #\newline)) "\n")))))
    (notmuch--compose-open (notmuch--compose-identity-text identity) headers citation #t)))

;; RFC 2047 Q for non-ASCII subjects/display names; RFC 2045 quoted-printable when
;; the body cannot go verbatim over a 7-bit mail transport. Encode scalar values
;; directly, without splitting a multi-byte character across encoded header words.
(define (notmuch--compose-utf8 code)
  (cond ((< code 128) (list code))
        ((< code 2048) (list (+ 192 (quotient code 64)) (+ 128 (modulo code 64))))
        ((<= #xd800 code #xdfff) '(239 191 189))
        ((< code 65536) (list (+ 224 (quotient code 4096)) (+ 128 (modulo (quotient code 64) 64))
                             (+ 128 (modulo code 64))))
        (else (list (+ 240 (quotient code 262144)) (+ 128 (modulo (quotient code 4096) 64))
                    (+ 128 (modulo (quotient code 64) 64)) (+ 128 (modulo code 64))))))

(define (notmuch--compose-hex-byte byte)
  (let ((hex "0123456789ABCDEF"))
    (string #\= (string-ref hex (quotient byte 16)) (string-ref hex (modulo byte 16)))))

(define (notmuch--compose-q-token char header?)
  (let ((n (char->integer char)))
    (cond ((and header? (= n 32)) "_")
          ((if header? (or (<= 48 n 57) (<= 65 n 90) (<= 97 n 122))
               (and (<= 33 n 126) (not (memv n '(46 61)))))
           (char->string char))
          (else (apply string-append (map notmuch--compose-hex-byte (notmuch--compose-utf8 n)))))))

(define (notmuch--compose-wire-text text)
  (if (not (regexp-match (regexp "[^\\x00-\\x7f]") text)) text
      (let ((out (open-output-string)))
        (display "=?UTF-8?Q?" out)
        (let loop ((chars (string->list text)) (width 0))
          (if (null? chars)
              (begin (display "?=" out) (get-output-string out))
              (let* ((token (notmuch--compose-q-token (car chars) #t))
                     (total (+ width (string-length token))))
                (when (> total 54) (display "?=\n =?UTF-8?Q?" out))
                (display token out)
                (loop (cdr chars) (if (> total 54) (string-length token) total))))))))

(define (notmuch--compose-qp-body text)
  (let ((out (open-output-string)))
    (let loop ((chars (string->list text)) (width 0))
      (cond ((null? chars) (get-output-string out))
            ((char=? (car chars) #\newline) (display "\n" out) (loop (cdr chars) 0))
            (else (let* ((token (notmuch--compose-q-token (car chars) #f))
                         (total (+ width (string-length token))))
                    (when (> total 75) (display "=\n" out))
                    (display token out)
                    (loop (cdr chars) (if (> total 75) (string-length token) total))))))))

(define (notmuch--compose-wire-address mailbox)
  (let ((address (car mailbox)) (name (cdr mailbox)))
    (if (string-null? name) address
        (let ((text (notmuch--compose-wire-text name)))
          (string-append (if (string=? text name) (notmuch--compose-phrase name) text)
                         " <" address ">")))))

(define (notmuch--compose-date seconds)
  ;; UTC Gregorian calendar, using the same epoch as `current-time`.
  (let* ((days (quotient seconds 86400))
         (clock (modulo seconds 86400))
         (weekday (vector-ref '#("Sun" "Mon" "Tue" "Wed" "Thu" "Fri" "Sat") (modulo (+ days 4) 7))))
    (let year-loop ((days-left days) (year 1970))
      (let* ((leap? (and (= (modulo year 4) 0) (or (not (= (modulo year 100) 0)) (= (modulo year 400) 0))))
             (days-in-year (if leap? 366 365)))
        (if (>= days-left days-in-year) (year-loop (- days-left days-in-year) (+ year 1))
            (let month-loop ((d days-left) (month 0))
              (let ((n (if (and (= month 1) leap?) 29
                           (vector-ref '#(31 28 31 30 31 30 31 31 30 31 30 31) month))))
                (if (>= d n) (month-loop (- d n) (+ month 1))
                    (format "~a, ~a ~a ~a ~a:~a:~a +0000" weekday (+ d 1)
                            (vector-ref '#("Jan" "Feb" "Mar" "Apr" "May" "Jun" "Jul" "Aug" "Sep" "Oct" "Nov" "Dec") month)
                            year (number->padded-string (quotient clock 3600) 2)
                            (number->padded-string (modulo (quotient clock 60) 60) 2)
                            (number->padded-string (modulo clock 60) 2))))))))))

(define (notmuch--compose-wire-field name value)
  (let ((line (string-append name ": " value "\n")))
    (when (any (lambda (part) (> (string-length part) 998)) (string-split line #\newline))
      (user-error (string-append name " exceeds the mail header line limit")))
    line))

(define notmuch--compose-html-head "<!doctype html><html><head><meta charset=\"utf-8\"></head><body>\n")
(define notmuch--compose-html-tail "</body></html>\n")

(define (notmuch--compose-html body)
  "The HTML document for a Markdown draft's BODY, or a user-error. Nothing is sent without it."
  (when (> (string-length body) notmuch-compose-markdown-limit)
    (user-error (format "Markdown draft over ~a characters; mail not sent" notmuch-compose-markdown-limit)))
  (let* ((start (real-time))
         (fragment (guard (failure ((not (quit? failure))
                                    (user-error (string-append "Markdown conversion failed; mail not sent: "
                                                               (error-message failure)))))
                     (require 'markdown-html)
                     (markdown->html body))))
    (unless (string? fragment) (user-error "Markdown conversion returned no text; mail not sent"))
    (when (> (- (real-time) start) (* 1000 notmuch-compose-markdown-seconds))
      (user-error (format "Markdown conversion took over ~a s; mail not sent" notmuch-compose-markdown-seconds)))
    (string-append notmuch--compose-html-head fragment notmuch--compose-html-tail)))

(define (notmuch--compose-boundary)
  (format "=_edwin_~a~a" (number->string (random 4294967296) 16) (number->string (random 4294967296) 16)))

(define (notmuch--compose-alternative plain-head plain html)
  "(TOP-LEVEL-CONTENT-TYPE . BODY) of a multipart/alternative of PLAIN, already encoded under PLAIN-HEAD, and HTML."
  (let* ((html (notmuch--compose-qp-body html))
         (boundary (let loop ((tries 0))
                     (when (= tries 16) (user-error "No MIME boundary absent from the message; mail not sent"))
                     (let ((candidate (notmuch--compose-boundary)))
                       (if (or (string-search-forward candidate plain 0) (string-search-forward candidate html 0))
                           (loop (+ tries 1))
                           candidate)))))
    ;; The line break before each delimiter belongs to the delimiter, so a part keeps its last newline.
    (cons (string-append "Content-Type: multipart/alternative; boundary=\"" boundary "\"\n")
          (string-append "\n--" boundary "\n" plain-head "\n" plain
                         "\n--" boundary "\nContent-Type: text/html; charset=UTF-8\n"
                         "Content-Transfer-Encoding: quoted-printable\n\n" html
                         "\n--" boundary "--\n"))))

(define (notmuch--compose-delivery text #!optional markdown?)
  "Build #(transport-message sent-copy confirmation-recipients) from draft TEXT. Never dispatch.
With MARKDOWN?, the body is multipart/alternative: TEXT's body as plain text, and HTML made from it."
  (let* ((parsed (notmuch--compose-parse text)) (headers (car parsed)) (body (cdr parsed)))
    (for-each (lambda (header)
                (unless (assoc (car header) notmuch--compose-field-names)
                  (user-error (string-append "Unsupported draft header: " (car header))))) headers)
    (let* ((mailboxes (lambda (name) (notmuch--compose-mailboxes (notmuch--get headers name ""))))
           (from (mailboxes "from"))
           (recipients (filter-map (lambda (name)
                                     (let ((boxes (mailboxes name))) (and (pair? boxes) (cons name boxes))))
                                   notmuch--compose-recipient-fields))
           (reply-to (mailboxes "reply-to")))
      (unless (= (length from) 1) (user-error "Enter exactly one From address"))
      (when (null? recipients) (user-error "Enter a To, Cc, or Bcc address before sending"))
      (when (regexp-match (regexp "[\\x00\\r]") body) (user-error "NUL or stray CR in draft body"))
      (let* ((address (caar from))
             (time (floor (current-time)))
             (message-id (format "<~a.~a.~a@~a>" time (number->string (random 4294967296) 16)
                                 (number->string (random 4294967296) 16)
                                 (substring address (+ 1 (string-index address #\@)))))
             (common (open-output-string))
             (wire-address-field (lambda (name boxes)
                                   (notmuch--compose-wire-field
                                    name (string-join (map notmuch--compose-wire-address boxes) ",\n "))))
             (bcc (notmuch--get recipients "bcc"))
             (qp? (regexp-match (regexp "[^\\t\\n\\x20-\\x7e]|^\\.$|[ \\t]$|[^\\n]{999}" "mu") body)))
        (display (wire-address-field "From" from) common)
        (for-each (lambda (recipients)
                    (unless (string=? (car recipients) "bcc")
                      (display (wire-address-field (notmuch--get notmuch--compose-field-names (car recipients))
                                                   (cdr recipients)) common))) recipients)
        (when (and bcc (= (length recipients) 1)) (display "To: undisclosed-recipients:;\n" common))
        (when (pair? reply-to) (display (wire-address-field "Reply-To" reply-to) common))
        (display (notmuch--compose-wire-field "Subject" (notmuch--compose-wire-text (notmuch--get headers "subject" ""))) common)
        (for-each (lambda (name)
                    (let ((value (notmuch--get headers name)))
                      (when (and value (not (string-null? value)))
                        (unless (regexp-match (regexp "^<[^<> \\t]+>(?:[ \\t]+<[^<> \\t]+>)*$") value)
                          (user-error (string-append "Invalid message IDs in " name)))
                        (when (regexp-match (regexp "[^\\x20-\\x7e\\t]") value)
                          (user-error (string-append "Non-ASCII message ID in " name)))
                        (display (notmuch--compose-wire-field
                                  (notmuch--get notmuch--compose-field-names name)
                                  (regexp-replace (regexp ">[ \\t]+<") value ">\n <")) common))))
                  '("in-reply-to" "references"))
        (let* ((plain-head (string-append "Content-Type: text/plain; charset=UTF-8\n"
                                          "Content-Transfer-Encoding: " (if qp? "quoted-printable\n" "7bit\n")))
               (ending (if (or (string-null? body) (string-suffix? "\n" body)) "" "\n"))
               (plain (string-append (if qp? (notmuch--compose-qp-body body) body) ending))
               ;; The HTML is made from the text the plain part carries, final newline included.
               (alternative (and (not (default-object? markdown?)) markdown?
                                 (notmuch--compose-alternative
                                  plain-head plain (notmuch--compose-html (string-append body ending)))))
               (head (string-append (get-output-string common)
                                    "Date: " (notmuch--compose-date time) "\nMessage-ID: " message-id "\n"
                                    "MIME-Version: 1.0\n" (if alternative (car alternative) plain-head)))
               (content (if alternative (cdr alternative) (string-append "\n" plain)))
               (copy (string-append head content))
               (transport (if bcc (string-append head (wire-address-field "Bcc" bcc) content) copy)))
          (when (and alternative (> (string->utf8-length transport) 4194304))
            (user-error "Markdown message over 4 MiB; mail not sent"))
          (vector transport
                  copy
                  (string-join
                   (map (lambda (entry)
                          (string-append (notmuch--get notmuch--compose-field-names (car entry)) ": "
                                         (string-join (map car (cdr entry)) ", ")))
                        recipients) "; ")))))))

(define (notmuch--compose-transport)
  (let ((argv notmuch-sendmail-command))
    (unless (and (list? argv) (pair? argv) (every string? argv) (not (string-null? (car argv))))
      (user-error "notmuch-sendmail-command must be a nonempty argv list of strings"))
    (map identity argv)))

(define (notmuch--compose-folder)
  (let ((folder notmuch-sent-folder))
    (when folder
      (unless (and (string? folder) (not (string-null? folder))
                   (not (regexp-match notmuch--compose-header-control-re folder))
                   (not (any (lambda (part) (member part '("" "." ".."))) (string-split folder #\/))))
        (user-error "notmuch-sent-folder must be #f or a maildir-relative folder")))
    folder))

(define (notmuch--compose-state! buffer state)
  (with-current-buffer buffer (setq-local notmuch--compose-state state)))

(define (notmuch--compose-close-sent buffer snapshot)
  ;; The acknowledgement covered this exact text, not anything added while
  ;; sending or filing. Clear only the sent text, not a newly adopted draft.
  (when (memq buffer (buffer-list))
    (with-current-buffer buffer
      (when (and (eq? (major-mode) 'notmuch-compose-mode) (eq? notmuch--compose-state 'sent)
                 (not (buffer-file-name)) (= (buffer-size) (buffer-size buffer #t))
                 (string=? snapshot (buffer-string)))
        (with-inhibit-read-only (erase-buffer))
        (when (and (not (buffer-file-name)) (zero? (buffer-size buffer #t)))
          (kill-buffer buffer))))))

(define (notmuch--compose-file-copy buffer folder pending)
  (notmuch--compose-state! buffer 'filing)
  (guard (failure
          (else (notmuch--compose-state! buffer 'sent)
                (user-error (string-append "Mail was sent, but filing failed (use notmuch-compose-retry-filing): "
                                           (error-message failure)))))
    (notmuch--process (list notmuch-program "insert" "--no-hooks" "--decrypt=false" "--create-folder"
                            (string-append "--folder=" folder) "+sent" "-unread" "-inbox") (cdr pending) #f))
  (when (memq buffer (buffer-list))
    (with-current-buffer buffer (setq-local notmuch--compose-pending-copy #f)))
  (notmuch--compose-state! buffer 'sent)
  (notmuch--compose-close-sent buffer (car pending))
  (message "Mail sent and filed in ~a" folder))

(define (notmuch--compose-confirm recipients argv markdown?)
  ;; A long recipient list can be clipped in the one-line terminal minibuffer.
  (call-with-temporary-buffer
   "*notmuch send confirmation*"
   (string-append "Confirm sending this message to:\n\n"
                  (string-replace (string-replace recipients "; " "\n") ", " ",\n     ")
                  (if markdown?
                      "\n\nParts: text/plain, the Markdown as written; text/html, made from it"
                      "")
                  "\n\nTransport argv: "
                  ;; Quote argument boundaries and escape nonprinting/bidi characters.
                  (string-map (lambda (c) (if (char<=? #\space c #\~) c
                                               (format "\\x%x;" (char->integer c))))
                              (format "~s" argv))
                  "\n\nType yes in the minibuffer to send, or C-g to cancel.\n")
   (lambda (review)
     (set-buffer review)
     (notmuch--present)
     (string=? "yes" (notmuch--read
                      (string-append "Send to " recipients "? (type yes to send): "))))))

(define-command (notmuch-compose-send)
  "Send the current draft, only after confirming its actual envelope recipients."
  (interactive)
  (let ((buffer (current-buffer)))
    (unless (and (eq? (major-mode) 'notmuch-compose-mode) (eq? notmuch--compose-state 'draft))
      (user-error "This buffer is not an unsent notmuch draft"))
    (if (not notmuch-sendmail-command)
        (message "Sending disabled: set notmuch-sendmail-command")
        (notmuch--send-draft buffer))))

(define (notmuch--send-draft buffer)
    (let* ((argv (notmuch--compose-transport))
           (snapshot (buffer-string))
           (markdown? (buffer-local-value 'notmuch--compose-markdown buffer))
           (delivery (notmuch--compose-delivery snapshot markdown?))
           (folder (notmuch--compose-folder)))
      (if (not (notmuch--compose-confirm (vector-ref delivery 2) argv markdown?))
          (message "Mail not sent; draft kept")
          (begin
            (unless (and (memq buffer (buffer-list))
                         (eq? (major-mode buffer) 'notmuch-compose-mode)
                         (eq? (buffer-local-value 'notmuch--compose-state buffer) 'draft)
                         (= (buffer-size buffer) (buffer-size buffer #t))
                         (eq? markdown? (buffer-local-value 'notmuch--compose-markdown buffer))
                         (string=? snapshot (with-current-buffer buffer (buffer-string))))
              (user-error "Draft changed or was closed during confirmation; mail not sent"))
            (let ((previous-read-only (buffer-read-only? buffer)))
              (notmuch--compose-state! buffer 'sending)
              (set-buffer-read-only! #t buffer)
              (guard (failure
                      ((or (quit? failure) (timeout? failure)
                           (and (condition? failure)
                                (memq (access-condition failure 'kind) '(hub-error process-error thread-cancelled))))
                       (notmuch--compose-state! buffer 'delivery-unknown)
                       (user-error "No transport acknowledgement; delivery unknown. Check before resending."))
                      (else (notmuch--compose-state! buffer 'draft)
                            (set-buffer-read-only! previous-read-only buffer)
                            (raise failure)))
                (unless (equal? argv (buffer-local-value 'notmuch-sendmail-command buffer))
                  (user-error "Transport changed during confirmation; mail not sent"))
                (notmuch--process argv (vector-ref delivery 0) #f)))
            ;; The transport has accepted the message. Nothing below may make this draft sendable again.
            (notmuch--compose-state! buffer 'sent)
            (if folder
                (let ((pending (cons snapshot (vector-ref delivery 1))))
                  (with-current-buffer buffer (setq-local notmuch--compose-pending-copy pending))
                  (notmuch--compose-file-copy buffer folder pending))
                (begin (notmuch--compose-close-sent buffer snapshot)
                       (message "Mail sent")))))))

(define-command (notmuch-compose-retry-filing)
  "File this already-sent draft using the current sent folder; do not send it again."
  (interactive)
  (let ((buffer (current-buffer))
        (copy notmuch--compose-pending-copy))
    (unless (and (eq? notmuch--compose-state 'sent) copy)
      (user-error "This buffer has no sent copy waiting to be filed"))
    (let ((folder (or (notmuch--compose-folder) (user-error "Set notmuch-sent-folder to file the sent copy"))))
      (notmuch--compose-file-copy buffer folder copy))))

(define-command (notmuch-compose-toggle-markdown)
  "Toggle whether this draft is sent as Markdown: its text as written, plus an HTML part made from it."
  (interactive)
  (unless (and (eq? (major-mode) 'notmuch-compose-mode) (eq? notmuch--compose-state 'draft))
    (user-error "This buffer is not an unsent notmuch draft"))
  (notmuch-compose-markdown-mode (if notmuch--compose-markdown 0 1))
  (message (if notmuch--compose-markdown "Markdown draft: sent as its text and an HTML part made from it"
               "Plain draft: sent as its text only")))

(define-command (notmuch-compose-discard)
  "Discard the current draft buffer without sending it."
  (interactive)
  (let ((buffer (current-buffer)) (state notmuch--compose-state))
    (unless (and (eq? (major-mode) 'notmuch-compose-mode) (memq state '(draft sent)))
      (user-error "There is no notmuch draft to discard"))
    (kill-buffer buffer #t)))

(define-key notmuch-compose-mode-map "C-c C-c" 'notmuch-compose-send)
(define-key notmuch-compose-mode-map "C-c C-s" 'notmuch-compose-send)
(define-key notmuch-compose-mode-map "C-c C-k" 'notmuch-compose-discard)
(define-key notmuch-compose-mode-map "C-c TAB" 'notmuch-complete-address)
(define-key notmuch-compose-mode-map "C-c m" 'notmuch-compose-toggle-markdown)
(evil-define-key '(normal insert visual replace operator motion emacs) 'notmuch-compose-mode
  "C-c C-c" 'notmuch-compose-send "C-c C-s" 'notmuch-compose-send "C-c C-k" 'notmuch-compose-discard
  "C-c TAB" 'notmuch-complete-address "C-c m" 'notmuch-compose-toggle-markdown)

;; Only a standalone desktop owns its local image. Attached frames use the
;; daemon's commands even for navigation: row and MIME identities aren't text.
(for-each
 (lambda (command)
   (set-command-cooperative! command)
   (unless (image-local?) (set-command-where! command 'server)))
 '(notmuch notmuch-hello notmuch-hello-open
   notmuch-next-thread notmuch-previous-thread notmuch-first-thread notmuch-last-thread
   notmuch-show-next-message notmuch-show-previous-message
   notmuch-show-next-open-message notmuch-show-previous-open-message
   notmuch-show-toggle-message notmuch-show-toggle-headers
   notmuch-search notmuch-search-by-tag notmuch-search-refresh notmuch-search-open
   notmuch-search-reply notmuch-search-reply-all notmuch-search-add-tag notmuch-search-remove-tag
   notmuch-search-archive notmuch-search-mark-read notmuch-search-filter notmuch-search-filter-by-tag
   notmuch-search-edit notmuch-show notmuch-show-refresh notmuch-show-save-attachment
   notmuch-show-activate notmuch-show-reply notmuch-show-reply-all notmuch-show-add-tag
   notmuch-show-remove-tag notmuch-show-mark-read notmuch-show-archive notmuch-show-archive-thread
   notmuch-compose notmuch-compose-send notmuch-compose-discard notmuch-compose-retry-filing
   notmuch-compose-toggle-markdown notmuch-compose-markdown-mode))

;; A shared listing can be repainted with different identities at exactly the
;; same character offsets. Resolve point only against the frame's version.
(for-each (lambda (command) (put command 'server-row-target #t))
          '(notmuch-hello-open notmuch-next-thread notmuch-previous-thread
            notmuch-search-open notmuch-search-reply notmuch-search-reply-all
            notmuch-search-add-tag notmuch-search-remove-tag notmuch-search-mark-read notmuch-search-archive
            notmuch-show-next-message notmuch-show-previous-message
            notmuch-show-next-open-message notmuch-show-previous-open-message
            notmuch-show-toggle-message notmuch-show-toggle-headers notmuch-show-activate notmuch-show-save-attachment
            notmuch-show-reply notmuch-show-reply-all notmuch-show-add-tag notmuch-show-remove-tag
            notmuch-show-mark-read notmuch-show-archive))

;; These commands only position the cursor. Finish the motion before the next
;; key computes its target (e.g. N immediately followed by reply-all).
(for-each (lambda (command) (put command 'server-motion #t))
          '(notmuch-next-thread notmuch-previous-thread notmuch-first-thread notmuch-last-thread
            notmuch-show-next-message notmuch-show-previous-message
            notmuch-show-next-open-message notmuch-show-previous-open-message))

(provide 'notmuch)
