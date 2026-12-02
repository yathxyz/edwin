;;; dired.scm --- navigate a directory snapshot on the filesystem that supplied it

(define-derived-mode dired-mode fundamental-mode "Dired"
  "Browse a directory without editing its listing."
  (set-buffer-read-only! #t))

(define (dired--dir) (vector-ref dired-listing 0))
(define (dired--home) (vector-ref dired-listing 1))
(define (dired--require-listing)
  (unless dired-listing (user-error "Not a Dired buffer")))
(define (dired--entry-name)
  (let ((e (dired-current-entry))) (and e (vector-ref e 0))))

(define (dired--install buf fs listing reset? at)
  (with-current-buffer buf
    (setq-local dired-backend fs)
    (set-buffer-directory! buf fs listing dired-refresh-buffer)
    (when reset? (goto-char 1))
    (dired-install-listing! listing reset? at)))

(define (dired--show fs path at)
  (let* ((listing (file-list-directory fs path))
         (dir (vector-ref listing 0))
         (existing (find (lambda (b)
                           (and (eq? fs (buffer-local-value 'dired-backend b))
                                (equal? dir (buffer-directory b))))
                         (buffer-list)))
         (name (string-append (file-path-display (file-path-abbreviate dir (vector-ref listing 1)))
                              (if (string-suffix? "/" dir) "" "/")))
         (buf (or existing (get-buffer-create (generate-new-buffer-name name)))))
    (unless existing (with-current-buffer buf (dired-mode)))
    (dired--install buf fs listing #t at)
    (switch-to-buffer buf)
    (when (> (vector-ref listing 5) 0) (message "~a" (dired-skipped-message (vector-ref listing 5))))
    buf))

;; Entry points called by find-file and the directory watcher can also run outside
;; a Scheme command. Never hold with-current-buffer across the filesystem wait.
(define (dired-show fs path at) (call-with-editor-io dired--show fs path at))
(define (dired--refresh buf at)
  (let* ((fs (buffer-local-value 'dired-backend buf))
         (listing (file-list-directory fs (buffer-directory buf))))
    (dired--install buf fs listing #f (or at (with-current-buffer buf (dired--entry-name))))
    #f))
(define (dired-refresh-buffer buf) (call-with-editor-io dired--refresh buf #f))

(define (dired--read-start)
  (let ((dir (buffer-directory (current-buffer))))
    (list (read-directory-path "Dired (directory): " dir (or dired-backend (file-backend dir))
                               dired-backend (and dired-backend dir)))))
(define-command (dired dirname)
  "List DIRNAME: RET opens the file at point or enters a directory, - and ^ go up, f filters names, m and d mark."
  (interactive (call-with-editor-io dired--read-start))
  (unless (and (string? dirname) (not (string-null? dirname))) (user-error "No directory given"))
  (let* ((p (file-path-strip-slash dirname))
         (origin (and dired-backend (file-path-beneath? p (dired--dir)) dired-backend)))
    (call-with-editor-io (lambda () (dired--show (file-backend p origin) p #f) #f))))

(define (dired--enter path at)
  (let* ((from (current-buffer)) (to (dired--show dired-backend path at)))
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
  (call-with-editor-io dired--up))
(define-command (dired-jump)
  "List the directory of the current buffer, with point on its file."
  (call-with-editor-io
   (lambda ()
     (if dired-listing (dired--up)
         (let ((dir (buffer-directory (current-buffer))) (file (buffer-file-name)))
           (dired--show (or (buffer-file-backend (current-buffer)) (file-backend dir))
                        dir (and file (file-path-base file)))
           #f)))))
(define-command (dired-find-file)
  "Visit the file at point, or enter the directory (RET)."
  (dired--require-listing)
  (let* ((e (or (dired-current-entry) (user-error "No file on this line")))
         (p (file-path-join (dired--dir) (vector-ref e 0))))
    (if (vector-ref e 2) (call-with-editor-io dired--enter p #f)
        (call-with-editor-io file-visit dired-backend p))))
(define-command (dired-revert)
  "Read the directory again (g r)."
  (dired--require-listing)
  (dired-refresh-buffer (current-buffer)))

(define (dired--describe-targets es plural)
  (if (null? (cdr es)) (file-path-display (vector-ref (car es) 0))
      (format "~a ~a" (length es) plural)))
(define (dired--delete es)
  (let ((buf (current-buffer)) (fs dired-backend) (dir (dired--dir))
        (identity (vector-ref dired-listing 3)) (done 0) (finished? #f))
    (unless identity (user-error "This listing cannot safely delete files"))
    (if (not (y-or-n-p (format "Delete ~a?" (dired--describe-targets es "files"))))
        (message "Nothing deleted")
        (begin
          ;; A successful removal changes the directory identity. Don't obtain a new
          ;; one by pathname between files, or after asking the recursive question.
          (unwind-protect
           (begin
             (for-each
              (lambda (e)
                (let* ((name (vector-ref e 0)) (r (file-remove-at! fs dir identity name #f)))
                  (when (and (not (vector-ref r 0))
                             (string=? "yes" (string-trim (read-minibuffer-string
                                                           (format "~a is not empty. Delete it and everything in it? (yes or no) " (file-path-display name))
                                                           "" #f #t))))
                    (set! r (file-remove-at! fs dir identity name #t)))
                  (when (vector-ref r 0) (set! identity (vector-ref r 1)) (set! done (+ done 1)))))
              es)
             (set! finished? #t))
           (if finished? (dired--refresh buf #f)
               (when (> done 0) (ignore-errors (dired--refresh buf #f)))))
          (message "Deleted ~a of ~a" done (length es))))
    #f))
(define-command (dired-do-delete)
  "Delete the marked files, or the file at point, for good (D)."
  (call-with-editor-io dired--delete (dired-targets)))
(define-command (dired-do-flagged-delete)
  "Delete the files flagged with d, for good (x)."
  (let ((es (dired-flagged)))
    (when (null? es) (user-error "No files flagged for deletion"))
    (call-with-editor-io dired--delete es)))

(define (dired--transfer verb past operation)
  (let* ((es (dired-targets)) (buf (current-buffer)) (fs dired-backend) (dir (dired--dir))
         (home (dired--home)) (single? (null? (cdr es)))
         (subject (dired--describe-targets es "files"))
         (prompt (format "~a ~a to~a: " verb subject (if single? "" " directory")))
         (dst (file-path-strip-slash (read-directory-path prompt dir fs fs)))
         (at (and (equal? dir (file-path-parent dst)) (file-path-base dst))))
    (unless (eq? (file-path-remote? dst) (file-path-remote? dir))
      (user-error "Cannot transfer between local and SSH directories"))
    (unless (or single? (file-directory? fs dst))
      (user-error "~a is not a directory" (file-path-abbreviate dst home)))
    (unwind-protect
     (for-each (lambda (e) (operation fs (file-path-join dir (vector-ref e 0)) dst)) es)
     (dired--refresh buf at))
    (message "~a ~a to ~a" past subject (file-path-abbreviate dst home))
    #f))
(define-command (dired-do-rename)
  "Rename the file at point, or move the marked files into a directory (R). Buffers visiting them follow."
  (call-with-editor-io dired--transfer "Rename" "Renamed" file-rename!))
(define-command (dired-do-copy)
  "Copy the file at point, or the marked files into a directory (C). A directory is copied whole."
  (call-with-editor-io dired--transfer "Copy" "Copied" file-copy!))
(define-command (dired-create-directory)
  "Make a directory, with the parents it lacks (+)."
  (dired--require-listing)
  (call-with-editor-io
   (lambda ()
     (let* ((buf (current-buffer)) (fs dired-backend) (dir (dired--dir)) (prefix (file-path-join dir ""))
            (p (file-path-strip-slash (read-directory-path "Create directory: " dir fs fs))))
       (unless (eq? (file-path-remote? p) (file-path-remote? dir))
         (user-error "Cannot switch between local and SSH directories"))
       (file-mkdir! fs p)
       (dired--refresh buf
                       (and (string-prefix? prefix p)
                            (car (string-split (substring p (string-length prefix) (string-length p)) #\/))))))))
(define-command (dired-copy-filename-as-kill)
  "Copy the paths of the marked files, or of the file at point (Y)."
  (let ((paths (map (lambda (e) (file-path-join (dired--dir) (vector-ref e 0))) (dired-targets))))
    (kill-new (string-join paths "\n"))
    (if (null? (cdr paths)) (message "~a" (car paths)) (message "Copied ~a paths" (length paths)))
    #f))

(unless (memq 'dired-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'dired-mode evil-motion-state-modes)))
(evil-define-key 'motion 'dired-mode
  "RET" 'dired-find-file "-" 'dired-up-directory "^" 'dired-up-directory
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
