;;; dired-view.scm --- project a filesystem snapshot onto a private buffer

(defvar-local dired-listing #f "The last complete directory snapshot, before display sorting or filtering.")
(defvar-local dired-backend #f "The filesystem that supplied this buffer's snapshot.")
(defvar-local dired--marks #f) ; raw name -> "*" or "D"; hidden rows retain their marks
(defvar-local dired--filter-text "")
(defvar-local dired--all #f)
(defvar-local dired--visible #f)
(defvar-local dired--starts #())

;; Presentation columns: raw entry, raw name, printed name, details, ordinary name face, link annotation.
;; Format metadata once per snapshot, not once per mark or filter keystroke. Raw names never come from the text.
(define (dired--columns entries)
  (let* ((names (table-column entries 0))
         (rows (order-by-columns entries (map-columns not (table-column entries 2 #t))
                                 (map-columns string-downcase names) names))
         (raw (table-column rows 0)) (kind (table-column rows 1 #t)) (dir? (table-column rows 2 #t))
         (prefix (map-columns assq-ref '((dir . "d") (link . "l") (file . "-")) kind "?"))
         (perm (table-column rows 4 file-mode-permissions))
         (size (map-columns string-pad-left (table-column rows 3 file-size-display) 7))
         (time (table-column rows 5 file-mtime-display))
         (details (map-columns string-append " " prefix perm " " size " " time " "))
         (ordinary (map-columns assq-ref '((#t . dired-dir)) dir?
                                (map-columns assq-ref '((link . dired-link)) kind #f)))
         (targets (table-column rows 6 #t))
         (suffix (map-columns string-append (map-columns assq-ref '((#f . "")) targets " -> ")
                              (map-columns file-path-display (map-columns assq-ref '((#f . "")) targets targets)))))
    (vector rows raw (map-columns file-path-display raw) details ordinary suffix)))

(define (dired--apply-filter!)
  (let ((q (string-downcase dired--filter-text)))
    (set! dired--visible
          (if (string-null? q) dired--all
              (let* ((matches (lambda (col) (map-columns string-contains (map-columns string-downcase col) q)))
                     (raw (matches (vector-ref dired--all 1)))
                     (printed (and (string-contains q "\\") (matches (vector-ref dired--all 2)))))
                (vector-map (lambda (col)
                              (cond ((not (vector? col)) col)
                                    (printed (select-by-columns col raw printed))
                                    (else (select-by-columns col raw))))
                            dired--all))))))

(define (dired-skipped-message n)
  (format "Skipped ~a ~a that edwind cannot address as UTF-8" n (if (= n 1) "name" "names")))

(define (dired--header)
  (let ((dir (vector-ref dired-listing 0)) (home (vector-ref dired-listing 1))
        (store (buffer-file-store-label (current-buffer))) (skipped (vector-ref dired-listing 5)))
    (string-append "  " (file-path-display (file-path-abbreviate dir home)) ":"
                   (if (string-null? dired--filter-text) "" (string-append "  (filter: " (file-path-display dired--filter-text) ")"))
                   (if (string-null? store) "" (string-append "  [" store "]"))
                   (if (zero? skipped) "" (string-append "  (" (dired-skipped-message skipped) ")")))))

(define (dired--go-row i)
  (let* ((details (vector-ref dired--visible 3)) (n (vector-length (vector-ref dired--visible 0))))
    (if (zero? n) (goto-char 1)
        (let ((r (max 0 (min i (- n 1)))))
          ;; After the mark cell and the details. Details are ASCII, independent of the raw filename's encoding.
          (goto-char (+ (vector-ref dired--starts (+ r 1)) 1 (string-length (if (vector? details) (vector-ref details r) details))))))))

(define (dired--draw! at fallback-row)
  (let* ((v dired--visible) (names (vector-ref v 1))
         (marked? (positive? (hash-table-size dired--marks)))
         (marks (if marked? (map-columns hash-ref dired--marks names " ") " "))
         (mark-faces (and marked? (map-columns assq-ref '(("D" . dired-flag) ("*" . dired-mark)) marks #f)))
         (name-faces (if marked? (map-columns assq-ref '(("D" . dired-flagged) ("*" . dired-marked)) marks (vector-ref v 4))
                         (vector-ref v 4)))
         (footer? (vector-ref dired-listing 4)))
    (set! dired--starts
          (parameterize ((inhibit-read-only #t))
            (buffer-set-table!
             (vector (vector (dired--header) 'dired-header))
             (vector (vector marks mark-faces) (vector (vector-ref v 3) 'dired-dim)
                     (vector (vector-ref v 2) name-faces) (vector (vector-ref v 5) 'dired-dim))
             (if footer?
                 (vector (vector (format "  (the first ~a names; the directory has more)"
                                         (vector-length (vector-ref dired-listing 2))) 'dired-dim))
                 #()))))
    (dired--go-row (or (and at (hash-ref (column-index names) at)) fallback-row))
    #f))

(define (dired-install-listing! listing reset-filter? at)
  (let ((fallback (- (line-number-at-pos) 2)))
    (set! dired-listing listing)
    (unless dired--marks (set! dired--marks (make-hash-table)))
    (when reset-filter? (set! dired--filter-text ""))
    (set! dired--all (dired--columns (vector-ref listing 2)))
    (unless (zero? (hash-table-size dired--marks))
      (let* ((live (column-index (vector-ref dired--all 1)))
             (old (list->vector (hash-table-keys dired--marks)))
             (gone (map-columns not (map-columns hash-table-contains? live old))))
        (hash-table-fill-keys! dired--marks (select-by-columns old gone))))
    (dired--apply-filter!)
    (dired--draw! at fallback)))

(define (dired-current-entry)
  (and dired--visible
       (let ((i (- (line-number-at-pos) 2)) (rows (vector-ref dired--visible 0)))
         (and (>= i 0) (< i (vector-length rows)) (vector-ref rows i)))))

(define (dired--require-entry)
  (dired--require-listing)
  (or (dired-current-entry) (user-error "No file on this line")))

(define (dired--marked mark)
  (dired--require-listing)
  (if (zero? (hash-table-size dired--marks)) '()
      (let* ((marks (map-columns hash-ref dired--marks (vector-ref dired--visible 1) #f))
             (rows (select-by-columns (vector-ref dired--visible 0) (map-columns equal? marks mark))))
        (vector->list rows))))
(define (dired-targets)
  (let ((es (dired--marked "*"))) (if (null? es) (list (dired--require-entry)) es)))
(define (dired-flagged) (dired--marked "D"))

(define (dired--mark! mark)
  (let ((name (vector-ref (dired--require-entry) 0)) (next (- (line-number-at-pos) 1)))
    (if mark (hash-table-set! dired--marks name mark) (hash-table-delete! dired--marks name))
    (dired--draw! #f next)))
(define-command (dired-mark)
  "Mark the file at point and move down (m)."
  (dired--mark! "*"))
(define-command (dired-flag-file-deletion)
  "Flag the file at point for deletion and move down (d); x deletes the flagged files."
  (dired--mark! "D"))
(define-command (dired-unmark)
  "Take the mark or flag off the file at point and move down (u)."
  (dired--mark! #f))
(define-command (dired-unmark-all-marks)
  "Take every mark and flag off (U)."
  (dired--require-listing)
  (hash-table-clear! dired--marks)
  (dired--draw! #f (- (line-number-at-pos) 2)))
(define-command (dired-toggle-marks)
  "Mark the unmarked files and unmark the marked ones; flags stay (t)."
  (dired--require-listing)
  (let* ((names (vector-ref dired--visible 1))
         (before (map-columns hash-ref dired--marks names)))
    (hash-table-fill-keys! dired--marks (select-by-columns names (map-columns not before)) "*")
    (hash-table-fill-keys! dired--marks (select-by-columns names (map-columns equal? before "*"))))
  (dired--draw! #f (- (line-number-at-pos) 2)))

(define-command (dired-filter)
  "Filter file names as you type (f). Empty input clears the filter; C-g restores it."
  (dired--require-listing)
  (let* ((buf (current-buffer)) (previous dired--filter-text) (entry (dired-current-entry)) (accepted? #f)
         (apply! (lambda (text at)
                   (with-current-buffer buf
                     (unless (string=? dired--filter-text text)
                       (set! dired--filter-text text)
                       (dired--apply-filter!)
                       (dired--draw! at 0))))))
    (call-with-editor-io
     (lambda ()
       (dynamic-wind
           (lambda () #f)
           (lambda ()
             (read-minibuffer-string "Filter file names: " previous (lambda (text) (apply! text #f)) "dired-filter")
             (set! accepted? #t)
             #f)
           (lambda () (unless accepted? (apply! previous (and entry (vector-ref entry 0))))))))))

(provide 'dired-view)
