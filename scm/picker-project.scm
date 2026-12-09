;;; Project navigation and the combined command palette.

(define (picker--visit-project-file file backend)
  (if (or (equal? backend "local") (equal? backend "served"))
      (%visit-listed-file file backend)
      (visit-file file #t)))

(define (picker--project-file-prompt root)
  (if root
      (string-append "Find file in " (file-display-name root) ": ")
      "Find file: "))

(define-command (project-find-file file #!optional backend)
  "Find a project file with live preview (SPC p f)."
  (interactive
   (let ((choice (%read-preview-candidate picker--project-file-prompt "file"
                                          '#(#(project-file "" "")) "Project files")))
     (unless choice (user-error "No project file selected"))
     (list (vector-ref choice 1) (vector-ref choice 2))))
  (picker--visit-project-file file backend))

(define-command (project-switch-project dir)
  "Switch to a project (/ for the default workspace), opening a file picker unless its project tab already exists (SPC p p)."
  (interactive (list (%read-project-folder "Switch to project: " "project" "/" "default project")))
  (unless (%switch-project-tab (if (string=? dir "/") #f dir))
    (call-interactively 'project-find-file))
  #f)

(define-command (command-palette)
  "Search buffers (b:), recent files (r:), project files (f:), Brain notes (n:), tasks (t:) and commands (c:)."
  (interactive)
  (%call-with-editor-io-or-defer
   (lambda ()
     (let ((choice (%read-preview-candidate "Palette (b:/r:/f:/c:/n:/t:) " "command-palette"
                                            '#(#(buffer "b:" "Buffer")
                                               #(recent-file "r:" "Recent file")
                                               #(project-file "f:" "Project file")
                                               #(brain-note "n:" "Note")
                                               #(brain-task "t:" "Task")
                                               #(command "c:" "Command"))
                                            "Palette project files")))
       (when choice
         (let ((value (vector-ref choice 1)))
           (case (vector-ref choice 0)
             ((buffer) (switch-to-buffer value))
             ((recent-file) (visit-file value #t))
             ((project-file) (call-with-editor-io picker--visit-project-file value (vector-ref choice 2)))
             ((brain-note brain-task)
              (let ((buf (%open-brain-choice value)))
                (when (and buf (not (eq? buf (window-buffer)))) (switch-to-buffer buf))))
             ((command) (call-with-editor-io execute-extended-command value))))))
     #f)))

(for-each set-command-cooperative! '(project-find-file project-switch-project command-palette))

(provide 'picker-project)
