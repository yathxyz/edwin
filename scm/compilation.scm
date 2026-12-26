;;; Compilation reports. Stage the destination and park the page reader before
;;; replacing a build. Reading subsequent pages must not hold the key loop.
(defvar compile-command "make -k " "The command compile offers: the last one it ran.")
(define-derived-mode compilation-mode special-mode "Compilation"
  "Output of a local build. SPC pages forward; C-c C-k interrupts."
  (set-buffer-read-only! #t))
(define-key compilation-mode-map "C-c C-k" 'kill-compilation)
(evil-define-key 'motion 'compilation-mode
  "SPC" 'scroll-up-command "g r" 'recompile "C-c C-k" 'kill-compilation)
(define compilation--views (make-weak-hash-table))
(define compilation--implicit (vector))
(define (compilation--frame) (or (selected-frame) compilation--implicit))
(define (compilation--last) (hash-table-ref/default compilation--views (compilation--frame) #f))

(define (compilation--prepare stream i)
  (%compilation-location stream i (next-error--state)))

(define (compilation--status x)
  (let ((sig (or (vector-ref x 5) (vector-ref x 1))) (code (vector-ref x 0)))
    (cond (sig (cond ((equal? sig "INT") "Compilation interrupted")
                     ((equal? sig "TERM") "Compilation terminated")
                     ((equal? sig "KILL") "Compilation killed")
                     ((equal? sig "HUP") "Compilation hung up")
                     (else (string-append "Compilation killed by SIG" sig))))
          ((equal? code 0) "Compilation finished")
          (else (format #f "Compilation exited abnormally with code ~a" code)))))

(define (compilation--read stream)
  (when (%compilation-await-publication stream)
    (let loop ((adding? #t))
      (let* ((page (view-stream-next stream 64 4))
             (batch (%compilation-consume! stream (vector-ref page 0)))
             (places (vector-ref batch 0)) (exit (vector-ref batch 1))
             ;; Once a handover refuses, never alias a later label to a skipped
             ;; native index. The displayed output remains independent of the list.
             (adding? (and adding? (or (zero? (vector-length places))
                                       (guard (e (else (message "~a" (error-message e)) #f))
                                         (next-error--append! stream places))))))
        (if exit
            (let ((status (compilation--status exit)) (err (vector-ref exit 4)))
              (%compilation-finish! stream (format #f "\n~a at ~a, duration ~a s~a\n" status
                                                   (vector-ref exit 2) (vector-ref exit 3)
                                                   (if err (string-append " (" err ")") "")))
              (message "~a" status))
            (loop adding?))))))

;; Resolve display policy before publication; only the checked endpoint can bind
;; the run's real buffer. Never give a caller a half-installed report.
(define (compilation--display) 'other-window)

(define (compilation--start request)
  (let* ((frame (compilation--frame)) (prior (compilation--last))
         (stream (view-stream-open (current-buffer) request)) (installed? #f))
    (unwind-protect
     (begin
       (let* ((meta (%compilation-info stream)) (command (vector-ref meta 0))
              (header (format #f "-*- mode: compilation; default-directory: ~a -*-\nCompilation started at ~a\n\n~a\n"
                              (vector-ref meta 1) (vector-ref meta 2) command)))
         (%compilation-stage! stream header (compilation--display))
         (%compilation-read-in-background stream)
         (view-stream-next stream 1 4)
         (unless (eq? prior (compilation--last)) (user-error "Another compilation was started"))
         (%compilation-install! stream)
         (hash-table-set! compilation--views frame stream)
         (set! compile-command command)
         (guard (e (else (message "~a" (error-message e))))
           (next-error-set-list! '() stream (cons 'prepare (lambda (i) (compilation--prepare stream i)))))
         (set! installed? #t)
         stream))
     (unless installed? (view-stream-close! stream)))))

(define (compilation--confirm)
  (when (and (%compilation-running?) (not (y-or-n-p "A compilation process is running; kill it?")))
    (user-error "A compilation is running")))
(define (compilation--read-command)
  (%compilation-can-start)
  (let* ((origin (%compilation-origin)) (cmd (read-minibuffer-string "Compile command: " compile-command #f "compile")))
    (compilation--confirm) (list cmd origin)))
(define-command (compile command #!optional origin)
  "Run COMMAND in this buffer's local project; display its output and diagnostics as they arrive."
  (interactive (compilation--read-command))
  (%compilation-can-start)
  (%call-with-editor-io-or-defer compilation--start (%compilation-request command origin))
  #f)
(define-command (evil-ex-make arguments)
  "Run the command compile offers, or make with ARGUMENTS, where % is this buffer's file (:make)."
  (interactive "<make>")
  (%compilation-can-start)
  (compilation--confirm)
  (compile (if arguments (string-append "make " arguments) compile-command)))
(define (compilation--repeat-request)
  (let ((last (compilation--last)))
    (unless last (user-error "No compilation to run again: run compile first"))
    (%compilation-repeat last)))
(define (compilation--repeat-plan)
  (if (eq? (%compilation-control-kind) 'compile)
      (cons 'compile (compilation--repeat-request))
      (cons 'output (%output-repeat-request))))
(define-command (recompile #!optional plan)
  "Repeat the last compilation in its original directory. In grep and async shell output repeat that run."
  (interactive (begin (%compilation-can-start)
                      (let ((p (compilation--repeat-plan)))
                        (if (eq? (car p) 'compile) (compilation--confirm) (%output-confirm-restart (cdr p)))
                        (list p))))
  (%compilation-can-start)
  (let ((p (or plan (compilation--repeat-plan))))
    (%call-with-editor-io-or-defer (if (eq? (car p) 'compile) compilation--start %output-repeat!) (cdr p)))
  #f)
(define-command (kill-compilation)
  "Interrupt the current compilation, grep or async shell process group."
  (interactive)
  (if (eq? (%compilation-control-kind) 'compile)
      (if (%compilation-running?) (%compilation-interrupt! (compilation--last)) (user-error "No compilation is running"))
      (%output-interrupt!)))
(for-each set-command-cooperative! '(compile recompile evil-ex-make))
(provide 'compilation)
