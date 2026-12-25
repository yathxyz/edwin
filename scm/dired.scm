;;; dired.scm --- navigate a directory snapshot on the filesystem that supplied it

(define-derived-mode dired-mode fundamental-mode "Dired"
  "Browse a directory without editing its listing."
  (set-buffer-read-only! #t))

(define (dired--dir) (vector-ref dired-listing 0))
(define (dired--home) (vector-ref dired-listing 1))
(define (dired--require-listing)
  (unless dired-listing (user-error "Not a Dired buffer"))
  (unless (eq? dired--frame (selected-frame)) (user-error "This Dired page belongs to another frame")))
(define (dired--entry-name)
  (let ((e (dired-current-entry))) (and e (vector-ref e 0))))

(define (dired--page stream limit)
  (let loop ((page (view-stream-next stream limit 4)))
    (if (and (zero? (vector-length (vector-ref page 0))) (vector-ref page 1))
        (loop (view-stream-next stream limit 4)) page)))

(define (dired--window rows)
  (let ((n (vector-length rows)))
    (and (positive? n) (cons (vector-ref (vector-ref rows 0) 0) n))))

;; Read into a private page. In particular do not create/switch a buffer or
;; clear its old contents while I/O is pending, or on a refused refresh.
(define (dired--load origin path at target query previous window)
  (let* ((frame (selected-frame))
         (route (if target
                    (with-current-buffer target (resolve-directory-route frame path origin))
                    (resolve-directory-route frame path origin)))
         (open (lambda (anchor) (view-stream-open frame (vector 'directory route 'dired query anchor #t))))
         (s (open (and window (car window))))
         (installed? #f))
    (unwind-protect
     (let* ((read-page (lambda (stream limit)
                         (when target (with-current-buffer target (directory-view-tie! stream target)))
                         (dired--page stream limit)))
            (limit (if window (cdr window) 32))
            ;; A shorter time/byte slice can split the old page. Read at most
            ;; its former row count before seeking point on the pinned snapshot.
            (page (let scan ((p (read-page s limit)) (left limit))
                    (let* ((rows (vector-ref p 0)) (n (vector-length rows)))
                      (cond ((or (not at) (vector-index (lambda (r) (equal? at (vector-ref r 0))) rows)) p)
                            ((and window (< n left) (vector-ref p 1))
                             (set! previous (cons (dired--window rows) previous))
                             (scan (dired--page s (- left n)) (- left n)))
                            (else
                             (let ((candidate (open at)))
                               (unwind-protect
                                (let* ((q (read-page candidate 32)) (w (dired--window (vector-ref q 0))))
                                  (if (and w (equal? at (car w)))
                                      (begin
                                        (when (positive? n) (set! previous (cons (dired--window rows) previous)))
                                        (view-stream-close! s) (set! s candidate) q)
                                      p))
                                (unless (eq? s candidate) (view-stream-close! candidate)))))))))
            (meta (directory-view-info s))
            (dir (vector-ref meta 0)) (fs (vector-ref meta 6))
            (existing (or target (find (lambda (b)
                                         (and (eq? fs (buffer-local-value 'dired-backend b))
                                              (eq? frame (buffer-local-value 'dired--frame b))
                                              (equal? dir (buffer-directory b))))
                                       (buffer-list))))
            (buf (or existing (get-buffer-create (generate-new-buffer-name
                                                  (string-append (file-path-display (file-path-abbreviate dir (vector-ref meta 1)))
                                                                 (if (string-suffix? "/" dir) "" "/")))))))
       (with-current-buffer buf
         (unless existing (dired-mode))
         (directory-view-tie! s buf)
         (unless dired--marks (set! dired--marks (make-hash-table)) (set! dired--marked-rows (make-hash-table)))
         (unless (eq? route dired--route)
           (let ((stale (filter (lambda (name) (not (directory-keep-entry? s (hash-ref dired--marked-rows name))))
                                (hash-table-keys dired--marks))))
             (for-each (lambda (name)
                         (hash-table-delete! dired--marks name) (hash-table-delete! dired--marked-rows name)) stale)))
         (set-buffer-directory! buf fs meta dired-refresh-buffer)
         (when dired--stream (view-stream-close! dired--stream))
         (set! dired--stream s) (set! dired--frame frame) (set! dired--route route)
         (set! dired-backend fs) (set! dired-listing meta) (set! dired--previous previous)
         (set! dired--filter-text query)
         (dired-install-page! page at)
         (set! installed? #t))
       (unless target
         (switch-to-buffer buf)
         (when (> (vector-ref meta 5) 0) (message "~a" (dired-skipped-message (vector-ref meta 5)))))
       buf)
     (unless installed? (view-stream-close! s)))))

(define (dired-show fs path at)
  (%call-with-editor-io-or-defer dired--load fs path at #f "" '() #f))
(define (dired-refresh-buffer buf #!optional at)
  (with-current-buffer buf (dired--require-listing))
  (dired--load (buffer-local-value 'dired-backend buf) (buffer-directory buf)
               (or at (with-current-buffer buf (dired--entry-name))) buf
               (buffer-local-value 'dired--filter-text buf) (buffer-local-value 'dired--previous buf)
               (with-current-buffer buf
                 (let ((w (dired--window (vector-ref dired--all 0))))
                   (and w (cons (and (pair? dired--previous) (car w)) (if dired--more (cdr w) 32))))))
  #f)

(define-command (dired-next-page)
  "Show the next page of directory entries (])."
  (dired--require-listing)
  (unless dired--more (user-error "No next Dired page"))
  (let ((page (dired--page dired--stream 32)))
    (if (zero? (vector-length (vector-ref page 0)))
        (begin (set! dired--more #f) (dired--draw! (dired--entry-name) 0))
        (begin (set! dired--previous (cons (dired--window (vector-ref dired--all 0)) dired--previous))
               (dired-install-page! page #f)))))
(define-command (dired-previous-page)
  "Show the preceding page of directory entries ([)."
  (dired--require-listing)
  (unless (pair? dired--previous) (user-error "No previous Dired page"))
  (dired--load dired--route (dired--dir) #f (current-buffer)
               dired--filter-text (cdr dired--previous) (car dired--previous))
  #f)

(define (dired--read-start)
  (let ((dir (buffer-directory (current-buffer))))
    (list (read-directory-path "Dired (directory): " dir (or dired-backend (file-backend dir))
                               dired-backend (and dired-backend dir) #t))))
(define (dired--open dirname)
  (if (vector? dirname) (apply dired-show (vector->list dirname))
      (begin
        (unless (and (string? dirname) (not (string-null? dirname))) (user-error "No directory given"))
        (let* ((p (file-path-strip-slash dirname))
               (origin (and dired-backend (file-path-beneath? p (dired--dir)) dired-backend)))
          (dired-show (file-backend p origin) p #f))))
  #f)
(define-command (dired dirname)
  "List DIRNAME: RET opens the file at point or enters a directory, - and ^ go up, f filters names, m and d mark."
  (interactive (dired--read-start))
  (%call-with-editor-io-or-defer dired--open dirname))

(define (dired--enter path at #!optional route)
  (let* ((from (current-buffer)) (to (dired-show (or route dired-backend) path at)))
    (when (and (not (eq? from to)) (memq from (buffer-list)) (not (get-buffer-window from)))
      (kill-buffer from))
    #f))
(define (dired--up)
  (dired--require-listing)
  (let* ((dir (dired--dir)) (parent (file-path-parent dir)))
    (when (file-backend-root? dired-backend dir)
      (user-error "Already at ~a" (file-path-display dir)))
    (dired--enter parent (file-path-base dir))))
(define-command (dired-up-directory)
  "List the parent directory, with point on the directory left (- or ^)."
  (dired--up))
(define (dired--jump)
  (if dired-listing (dired--up)
      (let ((dir (buffer-directory (current-buffer))) (file (buffer-file-name)))
        (dired-show (or (buffer-file-backend (current-buffer)) (file-backend dir))
                    dir (and file (file-path-base file)))
        #f)))
(define-command (dired-jump)
  "List the directory of the current buffer, with point on its file."
  (%call-with-editor-io-or-defer dired--jump))
(define-command (dired-find-file)
  "Visit the file at point, or enter the directory (RET)."
  (dired--require-listing)
  (let* ((e (or (dired-current-entry) (user-error "No file on this line")))
         (result (directory-entry-action! dired--stream e 'visit)))
    (if (vector? result) (dired--enter (vector-ref result 1) #f (vector-ref result 0)) result)))
(define-command (dired-revert)
  "Read the directory again (g r)."
  (dired--require-listing)
  (dired-refresh-buffer (current-buffer)))

(define (dired--describe-targets es plural)
  (if (null? (cdr es)) (file-path-display (vector-ref (car es) 0))
      (format "~a ~a" (length es) plural)))
;; Preflight the complete plan, including the final name inside a destination
;; directory. The checked operations still revalidate at use: this is not a transaction.
;; A TARGET with a trailing slash is a directory: one that is there, or the new name of a single directory.
(define (dired--batch buf s es verb past op target at)
  (let ((dst (and target (file-path-strip-slash target))) (home (dired--home)) (frame (selected-frame)) (keys (make-hash-table))
        (batch (directory-batch-start s op)) (plan '()) (complete? #f) (total (length es)))
    (unwind-protect
     (let ((into? (and dst (directory-batch-into? batch dst))))
       (when (and dst (not into?) (or (> total 1) (not (or (string=? dst target) (vector-ref (car es) 2)))))
         (user-error "~a is not a directory" (file-path-display (file-path-abbreviate dst home))))
       (set! plan
             (map (lambda (e)
                    (let* ((name (vector-ref e 0)) (to (and dst (if into? (file-path-join dst name) dst)))
                           (key (directory-entry-preflight batch e to))
                           (label (file-path-display name)))
                      (when (hash-ref keys key) (user-error "Duplicate batch target: ~a" (file-path-display key)))
                      (hash-table-set! keys key #t)
                      (vector e to (if to (format "~a -> ~a" label (file-path-display (file-path-abbreviate to home))) label))))
                  es))
       (when (> total 1)
         (message "~a one at a time; stop at the first refusal: ~a" verb
                  (string-join (map (lambda (item) (vector-ref item 2)) plan) "; ")))
       (for-each
        (lambda (item)
          (let ((e (vector-ref item 0)))
            (if dst (directory-batch-apply! batch e (vector-ref item 1))
                (unless (directory-batch-apply! batch e #f)
                  (unless (string=? "yes" (string-trim (read-minibuffer-string
                                                        (format "~a is not empty. Delete it and everything in it? (yes or no) " (vector-ref item 2))
                                                        "" #f #t)))
                    (user-error "Kept ~a; deletion stopped" (vector-ref item 2)))
                  (directory-batch-apply! batch e #t)))))
        plan)
       (set! complete? #t))
     (let* ((result (directory-batch-finish! batch)) (n (vector-ref result 0)) (done (list-head plan n)))
       (unwind-protect
        (when (and (positive? n) (eq? frame (selected-frame)) (memq buf (buffer-list)) (eq? s (buffer-local-value 'dired--stream buf)))
          (with-current-buffer buf
            ;; On partial completion the remaining marks can safely be retried.
            (unless (and complete? (eq? op 'copy))
              (for-each (lambda (item) (dired--set-mark (vector-ref item 0) #f)) done))
            (if complete? (dired-refresh-buffer buf at)
                (begin (dired--draw! (dired--entry-name) 0) (ignore-errors (dired-refresh-buffer buf at))))))
        (if (and dst (= total 1) (= n 1))
            (message "~a ~a" past (vector-ref (car done) 2))
            (message "Confirmed: ~a ~a of ~a: ~a" past n total
                     (if (null? done) "none" (string-join (map (lambda (item) (vector-ref item 2)) done) "; "))))
        (when (vector-ref result 1)
          (message "Outcome unknown: ~a; check before retrying" (vector-ref (list-ref plan n) 2)))))))
  #f)
(define (dired--delete es)
  (let ((buf (current-buffer)) (s dired--stream))
    (unless (vector-ref dired-listing 3) (user-error "This listing cannot safely delete files"))
    (if (y-or-n-p (format "Delete ~a~a?" (dired--describe-targets es "files")
                          (if (pair? (cdr es)) " one at a time, stopping at the first refusal" "")))
        (dired--batch buf s es "Delete" "Deleted" 'delete #f #f)
        (message "Nothing deleted"))
    #f))
(define-command (dired-do-delete)
  "Delete the marked files, or the file at point, for good (D)."
  (dired--delete (dired-targets)))
(define-command (dired-do-flagged-delete)
  "Delete the files flagged with d, for good (x)."
  (let ((es (dired-flagged)))
    (when (null? es) (user-error "No files flagged for deletion"))
    (dired--delete es)))

(define (dired--transfer verb past operation)
  (let* ((es (dired-targets)) (buf (current-buffer)) (s dired--stream) (fs dired-backend) (dir (dired--dir))
         (single? (null? (cdr es)))
         (subject (dired--describe-targets es "files"))
         (prompt (format "~a ~a to~a: ~a" verb subject (if single? "" " directory")
                         (if single? "" "(one at a time, stopping at the first refusal) ")))
         (target (read-directory-path prompt dir fs fs))
         (dst (file-path-strip-slash target))
         (at (and (equal? dir (file-path-parent dst)) (file-path-base dst))))
    (unless (eq? (file-path-remote? dst) (file-path-remote? dir))
      (user-error "Cannot transfer between local and SSH directories"))
    (dired--batch buf s es verb past operation target at)))
(define-command (dired-do-rename)
  "Rename the file at point, or move the marked files into a directory (R). Buffers visiting them follow."
  (dired--transfer "Rename" "Renamed" 'rename))
(define-command (dired-do-copy)
  "Copy the file at point, or the marked files into a directory (C). A directory is copied whole."
  (dired--transfer "Copy" "Copied" 'copy))
(define-command (dired-create-directory)
  "Make a directory, with the parents it lacks (+)."
  (dired--require-listing)
  (let* ((buf (current-buffer)) (fs dired-backend) (dir (dired--dir)) (prefix (file-path-join dir ""))
         (p (file-path-strip-slash (read-directory-path "Create directory: " dir fs fs))))
    (unless (eq? (file-path-remote? p) (file-path-remote? dir))
      (user-error "Cannot switch between local and SSH directories"))
    (file-mkdir! fs p)
    (dired-refresh-buffer buf
                          (and (string-prefix? prefix p)
                               (car (string-split (substring p (string-length prefix) (string-length p)) #\/))))))
(define-command (dired-copy-filename-as-kill)
  "Copy the paths of the marked files, or of the file at point (Y)."
  (let ((paths (map (lambda (e) (directory-entry-action! dired--stream e 'path)) (dired-targets))))
    (kill-new (string-join paths "\n"))
    (if (null? (cdr paths)) (message "~a" (car paths)) (message "Copied ~a paths" (length paths)))
    #f))

(for-each set-command-cooperative!
          '(dired dired-jump dired-find-file dired-up-directory dired-revert dired-filter
                  dired-next-page dired-previous-page dired-copy-filename-as-kill
                  dired-do-delete dired-do-flagged-delete dired-do-rename dired-do-copy dired-create-directory))

(unless (memq 'dired-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'dired-mode evil-motion-state-modes)))
(evil-define-key 'motion 'dired-mode
  "RET" 'dired-find-file "-" 'dired-up-directory "^" 'dired-up-directory
  "]" 'dired-next-page "[" 'dired-previous-page
  "f" 'dired-filter "g r" 'dired-revert "q" 'quit-window
  "m" 'dired-mark "u" 'dired-unmark "U" 'dired-unmark-all-marks "t" 'dired-toggle-marks
  "d" 'dired-flag-file-deletion "x" 'dired-do-flagged-delete "D" 'dired-do-delete
  "R" 'dired-do-rename "C" 'dired-do-copy "+" 'dired-create-directory "Y" 'dired-copy-filename-as-kill)
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort))
          '(dired dired-jump dired-find-file dired-up-directory dired-revert dired-filter
                  dired-mark dired-flag-file-deletion dired-unmark dired-unmark-all-marks dired-toggle-marks
                  dired-do-delete dired-do-flagged-delete dired-do-rename dired-do-copy dired-create-directory
                  dired-copy-filename-as-kill))
(provide 'dired)
