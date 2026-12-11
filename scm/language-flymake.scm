;;; Flymake consumes pages of published facts. File names and positions in a row are labels,
;;; not authority: every visit uses the bound publication/target behind that very row.
(define-derived-mode flymake-diagnostics-buffer-mode special-mode "Flymake diagnostics"
  "Published diagnostics. RET visits, o previews, C-c C-l reads the next page."
  (set-buffer-read-only! #t))
(unless (memq 'flymake-diagnostics-buffer-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'flymake-diagnostics-buffer-mode evil-motion-state-modes)))
(define-key flymake-diagnostics-buffer-mode-map "C-c C-l" 'flymake-next-page)
(evil-define-key 'motion 'flymake-diagnostics-buffer-mode "C-c C-l" 'flymake-next-page)

(defvar-local flymake--scope #f)
(defvar-local flymake--kind #f)
(defvar-local flymake--errors #f)
(defvar-local flymake--more #f)
(defvar-local flymake--start #f)
(defvar-local flymake--refresh #f)

(define (flymake--prepare-step b index)
  (unless (memq b (buffer-list)) (user-error "The diagnostic list is no longer available"))
  (let* ((rows (buffer-local-value 'flymake--errors b))
         (place (%flymake-location (vector-ref rows index) #f)))
    (lambda () (xref--goto place))))

;; #(display-path line column heading access severity message source offset). Group and align just
;; this page, not all the diagnostics of the project. Slots and steps share the actual rows.
(define (flymake--draw b scope kind doc page how stopped)
  (let* ((raw (if page (vector-ref page 1) #())) (n (vector-length raw))
         (rows (order-by-columns raw (table-column raw 0) (table-column raw 1)
                                 (table-column raw 2) (table-column raw 5)))
         (more (and page (vector-ref page 2)))
         (slots '()) (errors '()) (steps '()) (last #f))
    (do ((i 0 (+ i 1))) ((= i n))
      (let* ((row (vector-ref rows i)) (path (vector-ref row 0))
             (external? (eq? (vector-ref row 4) 'external))
             (sev (vector-ref #("" "error" "warning" "note" "note") (vector-ref row 5)))
             (msg (vector-ref row 6)))
        (unless (equal? last path)
          (set! last path) (set! slots (cons #f slots)))
        (set! slots (cons row slots))
        (unless external?
          (set! steps (cons row steps))
          (set! errors (cons (list path (vector-ref row 1) (vector-ref row 2) (string-append sev ": " msg) 'utf-16) errors)))))
    (let* ((empty (cond (stopped (format "No diagnostics: ~a was shut down" stopped))
                        (more "No diagnostics on this page") (else "No diagnostics")))
           (position
            ;; Keep a surviving selected row even if a diagnostic above it was fixed.
            (with-current-buffer b
              (let* ((new (list->vector (reverse slots)))
                     (old (- (line-number-at-pos) 1))
                     (selected (and (eq? how 'refresh) (%flymake-report-row b old)))
                     (line (if (eq? how 'refresh)
                               (let seek ((i 0))
                                 (cond ((or (not selected) (= i (vector-length new))) old)
                                       ((equal? (vector-ref new i) selected) i)
                                       (else (seek (+ i 1)))))
                               (if (zero? n) 0 1)))
                     (p (%flymake-publish! b scope page rows empty line)))
                (setq-local flymake--errors (list->vector (reverse steps)))
                (setq-local flymake--scope scope) (setq-local flymake--kind kind)
                (setq-local flymake--more (and more (cons doc more)))
                (setq-local flymake--start (and page (vector-ref page 3)))
                (goto-char p) p))))
      (if (eq? how 'refresh)
          (begin (next-error-replace-list! b (reverse errors))
                 (for-each (lambda (w) (when (eq? (window-buffer w) b) (set-window-point! w position))) (window-list)))
          (begin
            (next-error-set-list! (reverse errors) b (cons 'prepare (lambda (i) (flymake--prepare-step b i))))
            (set-window-point! (if (eq? how 'open) (pop-to-buffer b) (selected-window)) position)
            (window-text-start (capture-buffer-edit-target) 1)
            (message "~a diagnostic~a~a" n (if (= n 1) "" "s") (if more " (C-c C-l for the next page)" ""))))
      (unless stopped (%flymake-watch! b scope))))
  #f)

(define (flymake--show project?)
  (let* ((target (capture-buffer-edit-target)) (caret (point)) (source (%flymake-source project?))
         (kind (if project? 'projectDiagnostics 'diagnostics)))
    (when source
      (let* ((scope (vector-ref source 0)) (doc (vector-ref source 1))
             (page (language-request doc kind (vector scope))))
        (when (and page (buffer-edit-target-live? target) (= (point) caret) (document-live? doc))
          (flymake--draw (%flymake-report scope project?) scope kind doc page 'open #f)))))
  #f)
(define-command (flymake-show-buffer-diagnostics)
  "List published diagnostics for this buffer, without starting a server. RET visits, o previews, M-g n and p step."
  (flymake--show #f))
(define-command (flymake-show-project-diagnostics)
  "List published diagnostics for this buffer's project, one page at a time (C-c C-l)."
  (flymake--show #t))
(define-command (flymake-next-page)
  "Show the next page of this diagnostic publication; stepping uses the new page."
  (let ((next flymake--more) (target (capture-buffer-edit-target)) (b (current-buffer)))
    (unless next (user-error "No more diagnostic pages"))
    (unwind-protect
     (let ((page (language-request (car next) 'next (cdr next))))
       (when (and page (document-live? (car next)) (buffer-edit-target-live? target) (eq? next flymake--more))
         (flymake--draw b flymake--scope flymake--kind (car next) page 'next #f)))
     (when (eq? next (buffer-local-value 'flymake--more b))
       (with-current-buffer b (setq-local flymake--more #f)))))
  #f)
(define (flymake--show-row select?)
  (%xref-navigate (%flymake-location #f #t) (if select? 'show 'preview))
  #f)
(define-command (flymake-goto-diagnostic)
  "Visit the diagnostic on the row at point in another window (RET)." (flymake--show-row #t))
(define-command (flymake-show-diagnostic)
  "Preview the diagnostic on the row at point without leaving the list (o)." (flymake--show-row #f))

;; The indexed read yields a candidate from each attached batch. Never move while paging:
;; only the nearest verified candidate in this same accessible occurrence can commit.
(define (flymake--step forward?)
  (let* ((origin (capture-buffer-edit-target)) (caret (point)) (src (%flymake-source #f)))
    (when src
      (let* ((scope (vector-ref src 0)) (doc (vector-ref src 1))
             (first (language-request doc 'diagnostics (vector scope (if forward? 'after 'before)))))
        (let loop ((page first) (best #f))
          (when (and page (document-live? doc) (buffer-edit-target-live? origin) (= (point) caret))
            (let ((rows (vector-ref page 1)) (next (vector-ref page 2)))
              (do ((i 0 (+ i 1))) ((= i (vector-length rows)))
                (let ((row (vector-ref rows i)))
                  (when (or (not best) ((if forward? < >) (vector-ref row 8) (vector-ref best 8)))
                    (set! best row))))
              (cond (next (loop (language-request doc 'next next) best))
                    (best (goto-char (%flymake-source-point best)))
                    (else (user-error "No ~a diagnostic" (if forward? "next" "previous"))))))))))
  #f)
(define-command (flymake-goto-next-error)
  "Move to the next published diagnostic in this source or excerpt." (flymake--step #t))
(define-command (flymake-goto-prev-error)
  "Move to the previous published diagnostic in this source or excerpt." (flymake--step #f))

;; A publish notification starts a separate read, never a continuation on a stale cursor.
;; Capture and commit synchronously; do not hold a with-current-buffer across suspension.
(define (flymake--changed b scope stopped)
  (when (eq? scope (buffer-local-value 'flymake--scope b))
    (let ((task (%language-task)) (kind (buffer-local-value 'flymake--kind b))
          (start (buffer-local-value 'flymake--start b)))
      (with-current-buffer b
        (when flymake--refresh (%language-cancel! flymake--refresh))
        (setq-local flymake--refresh task))
      (let* ((doc (and (not stopped) (%flymake-document scope)))
             (page (and doc (language-request doc kind (if start (vector scope start task) (vector scope task))))))
        (when (and (or stopped (and page (document-live? doc))) (memq b (buffer-list))
                   (eq? task (buffer-local-value 'flymake--refresh b)) (eq? start (buffer-local-value 'flymake--start b))
                   (eq? scope (buffer-local-value 'flymake--scope b)))
          (flymake--draw b scope kind doc page 'refresh stopped)))))
  #f)
(for-each set-command-cooperative! '(flymake-show-buffer-diagnostics flymake-show-project-diagnostics
                                                                     flymake-next-page flymake-goto-next-error flymake-goto-prev-error))
