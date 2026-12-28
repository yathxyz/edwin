;;; Project navigation and the combined command palette.
;;; A reader row is #(key label choice); a choice carries the kind and raw data.

;;; The host owns the picker cursor and its raw path receipts. Present one raw
;;; key per row in page order; the minibuffer escapes it only for display.
(define (picker--path-names rows)
  (vector-map (lambda (row)
                (let* ((e (vector-ref row 2)) (name (vector-ref e 0)))
                  (if (vector-ref e 2) (string-append name "/") name)))
              rows))

(define (picker--path-annotation e)
  (if (vector-ref e 2) ""
      (string-append (string-pad-left (file-size-display (vector-ref e 3)) 7)
                     "  " (file-mtime-display (vector-ref e 5)))))

;;; COMMON covers the query, not merely the visible page.
(define (picker--path-tab field common sole? selected)
  (cond (sole? common)
        ((and (string-prefix? field common) (> (string-length common) (string-length field))) common)
        (else selected)))

(define (picker--visit-project-file file backend)
  (if (or (equal? backend "local") (equal? backend "served"))
      (%visit-listed-file file backend)
      (visit-file file #t)))

(define (picker--project-file-prompt root)
  (if root
      (string-append "Find file in " (file-path-display root) ": ")
      "Find file: "))

(define (picker--file-row kind prefix backend file)
  (let ((label (file-path-display file)))
    (vector (string-append prefix file) label (vector kind file label backend))))

(define (picker--skip-notice n singular plural)
  (and (> n 0) (format #f "skipped ~a ~a" n (if (= n 1) singular plural))))

(define (picker--file-stream inventory name group prefix publish status)
  (let ((start (vector-ref inventory 2))
        (backend (vector-ref inventory 1))
        (count 0))
    (start name
           (lambda (files)
             (set! count (+ count (vector-length files)))
             (let ((rows (vector-map (lambda (file) (picker--file-row 'project-file prefix backend file)) files)))
               (publish (vector (vector group rows)))))
           (lambda (truncated? skipped-names skipped-dirs)
             (let* ((parts (filter-map (lambda (x) x)
                                       (list (and truncated? (format #f "Showing first ~a files (inventory limit reached)" count))
                                             (picker--skip-notice skipped-names "non-UTF-8 name" "non-UTF-8 names")
                                             (picker--skip-notice skipped-dirs "unreadable directory" "unreadable directories"))))
                    (notice (and (pair? parts) (string-join parts "; "))))
               (when notice (status notice))
               notice)))))

(define (picker--preview-choice preview choice)
  (if (not choice) (preview #f)
      (let ((value (vector-ref choice 1)))
        (case (vector-ref choice 0)
          ((buffer) (preview (vector 'buffer value)))
          ((recent-file project-file) (preview (vector 'file value (vector-ref choice 2) (vector-ref choice 3))))
          ((brain-note brain-task) (preview (vector 'brain value (vector-ref choice 2))))
          ((command) (preview (vector 'command value)))))))

(define (picker--project-file-arguments)
  (let* ((inventory (%project-inventory #f))
         (preview (%make-side-preview))
         (choice
          (%read-live-candidates
           (picker--project-file-prompt (%project-searched-root)) "file" '#(#("" #()))
           (lambda (publish status)
             (let ((cancel (picker--file-stream inventory "Project files" 0 "" publish status)))
               (lambda () (cancel) (preview #f))))
           `((annotate . ,(lambda (row) (%preview-file-annotation (vector-ref row 1) (vector-ref row 3))))
             (on-select . ,(lambda (row) (picker--preview-choice preview row)))))))
    (unless choice (user-error "No project file selected"))
    (list (vector-ref choice 1) (vector-ref choice 3))))

(define-command (project-find-file file #!optional backend)
  "Find a project file with live preview (SPC p f)."
  (interactive (picker--project-file-arguments))
  (picker--visit-project-file file backend))

(define (picker--top-folder path)
  (let* ((first (if (string-prefix? "/browser/" path) 9 0))
         (slash (string-index path #\/ first)))
    (and slash (> slash first) (substring path 0 (+ slash 1)))))

(define (picker--project-annotation dir) (if (string=? dir "/") "default project" ""))

(define (picker--read-known-project dirs)
  (%read-live-candidates
   "Switch to project: " "project"
   (vector (vector "" (vector-map (lambda (dir) (vector dir dir dir)) (vector-append dirs (vector "/")))))
   (lambda (publish status) (lambda () #f))
   `((order . unfiltered) (annotate . ,picker--project-annotation))))

(define (picker--read-project-folder)
  "Without files of a machine there are no repositories: the folders of the store are its projects."
  (let* ((seen (make-string-hash-table))
         (count 0)
         (start (vector-ref (%project-inventory #t) 2)))
    (%read-live-candidates
     "Switch to project: " "project" '#(#("" #(#("/" "/" "/"))))
     (lambda (publish status)
       (start "Project folders"
              (lambda (files)
                (let ((rows '()))
                  (vector-for-each
                   (lambda (path)
                     (let ((dir (picker--top-folder path)))
                       (when (and dir (not (hash-table-contains? seen dir)))
                         (hash-table-set! seen dir #t)
                         (set! count (+ count 1))
                         (set! rows (cons (vector dir dir dir) rows)))))
                   files)
                  (when (pair? rows) (publish (vector (vector 0 (list->vector (reverse rows))))))))
              (lambda (truncated? skipped-names skipped-dirs)
                (when truncated? (status (format #f "Showing first ~a project folders found" count)))
                #f)))
     `((order . unfiltered) (annotate . ,picker--project-annotation)))))

(define-command (project-switch-project dir)
  "Switch to a project of the recent files (/ for the default workspace), opening a file picker unless its project tab already exists (SPC p p)."
  (interactive (list (let ((known (%known-projects)))
                       (if known (picker--read-known-project known) (picker--read-project-folder)))))
  (unless (%switch-project-tab (if (string=? dir "/") #f dir))
    (call-interactively 'project-find-file))
  #f)

(define (picker--palette-annotation choice)
  (let* ((value (vector-ref choice 1))
         (kind (vector-ref choice 0))
         (category (case kind ((buffer) "Buffer") ((recent-file) "Recent file") ((project-file) "Project file")
                         ((brain-note) "Note") ((brain-task) "Task") ((command) "Command")))
         (detail (case kind
                   ((buffer) (buffer-completion-annotation (buffer-name value)))
                   ((recent-file project-file) (%preview-file-annotation value (vector-ref choice 3)))
                   ((brain-note brain-task) (vector-ref choice 3))
                   ((command) (command-completion-annotation value)))))
    (if (string=? detail "") category (string-append category "  " detail))))

(define (picker--palette-buffers)
  (list->vector
   (filter-map (lambda (buffer)
                 (let ((name (buffer-name buffer)))
                   (and (not (string-prefix? " " name))
                        (vector (string-append "b:" name) name (vector 'buffer buffer)))))
               (buffer-list))))

(define (picker--palette-groups)
  (vector (vector "b:" (picker--palette-buffers))
          (vector "r:" (list->vector (map (lambda (file) (picker--file-row 'recent-file "r:" #f file)) (recentf-list))))
          '#("f:" #()) '#("n:" #()) '#("t:" #())
          (vector "c:" (vector-map (lambda (name) (vector (string-append "c:" name) name (vector 'command name)))
                                   (command-completion-names)))))

(define (picker--publish-brain publish recent found)
  (let ((seen (make-string-hash-table)) (notes '()) (tasks '()))
    (define (collect row)
      (let* ((id (vector-ref row 0)) (kind (vector-ref row 1)) (title (vector-ref row 2))
             (note? (equal? kind "note")))
        (when (and (or note? (equal? kind "task")) (not (hash-table-contains? seen id)))
          (hash-table-set! seen id #t)
          (let ((entry (vector (string-append (if note? "n:" "t:") title " [second-brain " id "]") title
                               (vector (if note? 'brain-note 'brain-task) id title (vector-ref row 3)))))
            (if note? (set! notes (cons entry notes)) (set! tasks (cons entry tasks)))))))
    (vector-for-each collect recent)
    (vector-for-each collect found)
    (publish (vector (vector 3 (list->vector (reverse notes)) #t)
                     (vector 4 (list->vector (reverse tasks)) #t)))))

(define picker--brain-history-suffix (regexp " \\[(?:second-brain|Brain) [^\\]]+\\]$")   ; a saved history may still say Brain)

(define (picker--brain-group? group) (or (= group 3) (= group 4)))

(define (picker--palette-read)
  (let ((inventory (%project-inventory #f)) (preview (%make-side-preview))
        (publish #f) (recent '#()) (found '#()) (typed "") (cancel-search #f))
    (define (receive-recent rows)
      (set! recent rows)
      (picker--publish-brain publish recent found))
    (define (receive-search rows)
      (set! found rows)
      (picker--publish-brain publish recent found))
    (define (changed input query group exact?)
      (if exact?
          (when cancel-search (cancel-search) (set! cancel-search #f))
          (let* ((trimmed (string-trim query))
                 (next (if (and (>= (string-length trimmed) 2) (or (< group 0) (picker--brain-group? group))) trimmed "")))
            (unless (string=? next typed)
              (set! typed next)
              (when cancel-search (cancel-search) (set! cancel-search #f))
              (unless (zero? (vector-length found)) (receive-search '#()))
              (unless (string=? next "") (set! cancel-search (%request-brain-rows next 120 receive-search)))))))
    (%read-live-candidates
     "Palette (b:/r:/f:/c:/n:/t:) " "command-palette" (picker--palette-groups)
     (lambda (write status)
       (set! publish write)
       (let ((cancel-recent (%request-brain-rows "" 0 receive-recent))
             (cancel-files (picker--file-stream inventory "Palette project files" 2 "f:" publish status)))
         (lambda () (cancel-recent) (when cancel-search (cancel-search)) (cancel-files) (preview #f))))
     `((annotate . ,picker--palette-annotation)
       (on-change . ,changed)
       (normalize-query . ,(lambda (query group)
                             (if (picker--brain-group? group) (regexp-replace picker--brain-history-suffix query "") query)))
       (on-select . ,(lambda (choice) (picker--preview-choice preview choice)))))))

(define-command (command-palette)
  "Search buffers (b:), recent files (r:), project files (f:), second-brain notes (n:), tasks (t:) and commands (c:)."
  (interactive)
  (%call-with-editor-io-or-defer
   (lambda ()
     (let ((choice (picker--palette-read)))
       (when choice
         (let ((value (vector-ref choice 1)))
           (case (vector-ref choice 0)
             ((buffer)
              (unless (memq value (buffer-list)) (user-error "Buffer ~a is no longer live" (buffer-name value)))
              (switch-to-buffer value))
             ((recent-file) (visit-file value #t))
             ((project-file) (call-with-editor-io picker--visit-project-file value (vector-ref choice 3)))
             ((brain-note brain-task)
              (let ((buf (%open-brain-choice value)))
                (when (and buf (not (eq? buf (window-buffer)))) (switch-to-buffer buf))))
             ((command) (call-with-editor-io execute-extended-command value))))))
     #f)))

(for-each set-command-cooperative! '(project-find-file project-switch-project command-palette))

(provide 'picker-project)
