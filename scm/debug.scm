;;; debug.scm --- debugger, inspector and Scheme introspection commands  -*- scheme -*-
;;
;; In served frames these commands run in edwind, with the current point of the
;; frame's buffer. Standalone Edwin supplies local implementations of the same primitives.

;; The frame or part number at the start of the current line: "  3:   (proc ...)" -> 3.
(define (%number-at-line-start)
  (save-excursion
    (beginning-of-line)
    (if (looking-at "^ *\\([0-9]+\\):") (string->number (match-string 1)) #f)))

(define (%backtrace-frame)
  (or (%number-at-line-start) (user-error "Point is not on a stack frame")))

;; Layout consumes only bounded copies. A child or continuation is a read of
;; this invocation's page, not a way to select a frame, restart or evaluation.
(define (%debug-local-lines handle separator assignment)
  (let* ((page (debugger-page handle))
         (parts (vector-map
                 (lambda (row)
                   (let* ((fields (vector-ref row 0)) (name (vector-ref fields 0)) (value (vector-ref fields 1)))
                     (if value (string-append name assignment value) name)))
                 (vector-ref page 0))))
    (let ((text (string-join (vector->list parts) separator)))
      (cond ((> (string-length text) 4000) (string-append (substring text 0 4000) "…"))
            ((vector-ref page 1) (string-append text " …"))
            (else text)))))

;; Return argument decorations only. The host writes each frame's identity and
;; maps its physical line to that same frame; a policy never supplies a row.
(define (%debug-frame-lines style handle)
  (let ((local? (string=? style "local")))
    (vector-map
     (lambda (row)
       (if (and local? (vector-ref (vector-ref row 0) 0))
           ""
           (%debug-local-lines (vector-ref row 1) " " "=")))
     (vector-ref (debugger-page handle) 0))))

(define (%debug-local-header error reason)
  (format "~a\n\nRET locals, e evaluate, v inspect, s step, n over, o out, c continue, q abort, [/] frame pages\n\n"
          (if error (string-append "Debugger entered: " error) (string-append "Stopped: " reason))))

(define (%debug-daemon-header kind condition report id name type client continuable? restarts frames?)
  (let ((step? (string=? kind "step")) (saved? (string=? kind "saved")))
    (string-append
     (format "Debugger ~a: ~a\n~a\n\nThread ~a (~a, ~a~a) ~a~a.\n\n"
             (if step? "stopped" "entered") condition report id name type
             (if client (string-append ", for " client) "") (if saved? "has ended" "is suspended")
             (if continuable? "; the condition is continuable (c)" ""))
     (if (zero? (vector-length restarts)) ""
         (string-append "Restarts:\n"
                        (string-join (vector->list (vector-map (lambda (r) (apply format "  ~a: [~a] ~a" (vector->list r))) restarts)) "\n")
                        "\n\n"))
     "Backtrace (innermost first; RET locals, e eval, v inspect, [/] frame pages, "
     (cond (step? "s/n/o step, c continue, q abort") (saved? "q dismiss") (else "r restart, c continue, q abort"))
     "):\n" (if frames? "" "  (no Scheme frames)\n"))))

(define (%debug-prompt action)
  (cond ((string=? action "eval") "Eval in frame: ")
        ((string=? action "inspect") "Inspect local: ")
        ((string=? action "restart") "Restart number: ")
        (else (user-error "Unknown debugger action"))))

(define (%scheme-help-text signature body file line)
  (string-append signature "\n\n" (or body "Not documented.") "\n"
                 (if file (format "\n~a:~a\n" file line) "")))
;; Help at point: the name at point when it names a procedure or a macro, else the call around point.
(define (scheme-help--name-char? c)
  (and (char? c) (not (char-whitespace? c)) (not (memv c '(#\( #\) #\[ #\] #\{ #\} #\" #\; #\' #\` #\,)))))
(define (scheme-help--name-end from)
  (let loop ((p from)) (if (scheme-help--name-char? (char-after p)) (loop (+ p 1)) p)))
;; The head of the list around point, ending at or before point; with OPENING?, of the list whose
;; parenthesis point is on.
(define (scheme-help--call-at-point opening?)
  (let* ((here (point))
         (on-opening (and opening? (eqv? (char-after here) #\()
                          (eqv? (scan-syntax 'enclosing-list (+ here 1) -1) here)))
         (open (if on-opening here (scan-syntax 'enclosing-list here -1))))
    (and open
         (let* ((start (let skip ((p (+ open 1)))
                         (let ((c (char-after p))) (if (and (char? c) (char-whitespace? c)) (skip (+ p 1)) p))))
                (end (scheme-help--name-end start)))
           (and (< start end) (or on-opening (<= end here)) (buffer-substring start end))))))
(define (scheme-help--name-at-point)
  (let* ((here (point))
         (start (let loop ((p here)) (if (scheme-help--name-char? (char-before p)) (loop (- p 1)) p)))
         (name (buffer-substring start (scheme-help--name-end here))))
    (if (or (%scheme-procedure-help name) (macro? (string->symbol name))) name
        (or (scheme-help--call-at-point #t) name))))
;; The attached server is asked only for what is not known here.
(define (scheme-help--at-point doc?)
  (let ((name (scheme-help--name-at-point)))
    (when (string-null? name) (user-error "No Scheme name at point"))
    (let* ((sym (string->symbol name))
           (proc (%scheme-procedure-help name))
           (local (find-definition-location sym))
           (file (and local (car local)))
           (remote (and (not (and proc (vector-ref proc 1) file)) (%scheme-remote-documentation name)))
           (loc (cond (file (list file (cadr local) (cadddr local)))
                      ((and remote (vector-ref remote 2) (vector-ref remote 3))
                       (list (vector-ref remote 2) (vector-ref remote 3) (or (vector-ref remote 4) 0)))
                      (else #f)))
           (args (and remote (vector-ref remote 0)))
           ;; Shown after the visit, as the window it leaves is where *Help* goes beside.
           (help (lambda (found)
                   (when doc?
                     (%show-special "*Help*"
                                    (%scheme-help-text
                                     (cond (proc (vector-ref proc 0))
                                           ((and args (not (string-null? args))) (string-append "(" name " " args ")"))
                                           (else name))
                                     (or (if proc (vector-ref proc 1) (variable-documentation sym)) (and remote (vector-ref remote 1)))
                                     (and loc (car loc)) (and loc (cadr loc)))
                                    #f))
                   #f)))
      (if loc
          (%visit-definition (car loc) (or (cadr loc) 1) (caddr loc) help)
          (begin (help #f) (message "No source location for ~a" name) #f)))))
(define-command (scheme-help-at-point)
  "Show full documentation for the Scheme name at point and visit its definition."
  (interactive)
  (scheme-help--at-point #t))
(define-command (scheme-find-definition-at-point)
  "Visit the definition of the Scheme name at point."
  (interactive)
  (scheme-help--at-point #f))
(for-each set-command-cooperative! '(scheme-help-at-point scheme-find-definition-at-point))

;; Named dispatch binds the displayed stop before command lookup, like step.
(define-command (debugger-next-page) "Next page of stack frames." (interactive) (:where 'server)
  (user-error "Select a displayed debugger stop"))
(define-command (debugger-previous-page) "Previous page of stack frames." (interactive) (:where 'server)
  (user-error "Select a displayed debugger stop"))

(define-derived-mode backtrace-mode special-mode "Backtrace"
  "Inspect Scheme call frames, resume or abort the evaluation.")
(define-key backtrace-mode-map (kbd "RET") 'debugger-show-locals)
(define-key backtrace-mode-map (kbd "e") 'debugger-eval-in-frame)
(define-key backtrace-mode-map (kbd "v") 'debugger-inspect-local)
(define-key backtrace-mode-map (kbd "r") 'debugger-restart)
(define-key backtrace-mode-map (kbd "c") 'debugger-continue-command)
(define-key backtrace-mode-map (kbd "q") 'debugger-abort-command)
(define-key backtrace-mode-map (kbd "s") 'debugger-step-into)
(define-key backtrace-mode-map (kbd "n") 'debugger-step-over)
(define-key backtrace-mode-map (kbd "o") 'debugger-step-out)
(define-key backtrace-mode-map (kbd "]") 'debugger-next-page)
(define-key backtrace-mode-map (kbd "[") 'debugger-previous-page)

;; Evil state maps precede major mode maps; otherwise Special's RET and q win.
(unless (memq 'backtrace-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'backtrace-mode evil-motion-state-modes)))
(evil-define-key 'motion 'backtrace-mode
  "RET" 'debugger-show-locals "e" 'debugger-eval-in-frame "v" 'debugger-inspect-local
  "r" 'debugger-restart "c" 'debugger-continue-command "q" 'debugger-abort-command
  "]" 'debugger-next-page "[" 'debugger-previous-page
  "s" 'debugger-step-into "n" 'debugger-step-over "o" 'debugger-step-out)

(define-command (debugger-show-locals)
  "Show the locals of the stack frame at point by parameter name."
  (interactive) (:where 'server)
  (let ((locals (debugger-locals (%backtrace-frame))))
    (if (null? locals)
        (message "No locals in this frame")
        (message "%s" (string-join (map (lambda (p) (string-append (symbol->string (car p)) " = " (write-preview (cdr p)))) locals) "; ")))))

(define-command (debugger-eval-in-frame form)
  "Evaluate FORM in the lexical environment of the stack frame at point."
  (interactive "xEval in frame: ") (:where 'server)
  (if (and (bound? '%image-server?) (%image-server?))
      (let ((v (debugger-eval (%backtrace-frame) form)))
        (message "%s" (write-preview v))
        v)
      (%debugger-eval-local (%backtrace-frame) form)))

(define-command (debugger-inspect-local name)
  "Open the inspector on the local NAME of the stack frame at point."
  (interactive "SInspect local: ") (:where 'server)
  (let ((p (assq name (debugger-locals (%backtrace-frame)))))
    (if p (inspect (cdr p)) (user-error "No local named %s in this frame" name))))

(define-command (debugger-restart index)
  "Invoke restart number INDEX of the thread in the debugger."
  (interactive "nRestart number: ") (:where 'server)
  (let ((r (debugger-invoke-restart index)))
    (%debugger-refresh)
    (message "Invoked restart %s" r)))

(define-command (debugger-continue-command)
  "Continue stepping or resume a continuable condition."
  (interactive) (:where 'server)
  (debugger-continue)
  (%debugger-refresh)
  (message "Continued"))

(define-command (debugger-abort-command)
  "Abort a suspended evaluation or close a saved backtrace."
  (interactive) (:where 'server)
  (debugger-abort)
  (%debugger-refresh)
  (message "Aborted"))

(define-command (debugger-step-into)
  "Run to the next Scheme expression, entering calls."
  (interactive) (:where 'server)
  (debugger-step-mode 'into))

(define-command (debugger-step-over)
  "Run to the next Scheme expression at this stack depth or shallower."
  (interactive) (:where 'server)
  (debugger-step-mode 'over))

(define-command (debugger-step-out)
  "Run until the current Scheme frame returns."
  (interactive) (:where 'server)
  (debugger-step-mode 'out))

(define-derived-mode inspector-mode special-mode "Inspector"
  "Inspect the components of a Scheme value.")
(define (%inspector-layout style depth page more? handle)
  (define (order key)
    (let ((p (debugger-page key)))
      (append (map (lambda (r) (vector-ref (vector-ref r 0) 0)) (vector->list (vector-ref p 0)))
              (if (vector-ref p 1) (order (vector-ref p 1)) '()))))
  (vector (if (string=? style "local")
              (format "\nPage ~a~a; p previous, RET enters a part, l returns to its parent.\n"
                      (+ page 1) (if more? " (n for more)" ""))
              (format "Path depth ~a (RET enters a part, l pops, q quits)\nPage ~a~a\n"
                      depth (+ page 1)
                      (cond ((and (> page 0) more?) " (p previous, n next)") ((> page 0) " (p previous)")
                            (more? " (n next)") (else ""))))
          (list->vector (order handle))))
(define-key inspector-mode-map (kbd "x") 'inspector-run-explicit)
(define-key inspector-mode-map (kbd "RET") 'inspector-enter)
(define-key inspector-mode-map (kbd "l") 'inspector-pop)
(define-key inspector-mode-map (kbd "q") 'quit-window)
(define-key inspector-mode-map (kbd "n") 'inspector-next-page)
(define-key inspector-mode-map (kbd "p") 'inspector-previous-page)
(unless (memq 'inspector-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'inspector-mode evil-motion-state-modes)))
(evil-define-key 'motion 'inspector-mode
  "RET" 'inspector-enter "l" 'inspector-pop "q" 'quit-window "x" 'inspector-run-explicit
  "n" 'inspector-next-page "p" 'inspector-previous-page)

(define-command (inspect-expression value)
  "Evaluate a Scheme expression and inspect its value."
  (interactive (if (and (bound? '%image-server?) (%image-server?))
                   "XInspect expression: " "xInspect expression: "))
  (:where 'server)
  (if (and (bound? '%image-server?) (%image-server?))
      (inspect value)
      (%inspect-eval-local value)))

;; Dispatch binds the part and permitted operation before consulting mutable Scheme.
(define-command (inspector-enter) "Enter the displayed part." (interactive) (:where 'server) (user-error "Select an inspector row"))
(define-command (inspector-pop) "Return to the parent." (interactive) (:where 'server) (user-error "Select an inspector"))
(define-command (inspector-next-page) "Next parts." (interactive) (:where 'server) (user-error "Select an inspector"))
(define-command (inspector-previous-page) "Previous parts." (interactive) (:where 'server) (user-error "Select an inspector"))
(define-command (inspector-run-explicit) "Run the indicated getter or inspection hook." (interactive) (:where 'server) (user-error "Use x at the warning"))

(define (%local-threads-report status)
  (let ((busy (vector-ref status 4)))
    (string-append
     (format "Local Scheme evaluator: ~a\nWorker pool: ~a/~a workers, ~a jobs queued\n"
             (vector-ref status 0) (vector-ref status 1) (vector-ref status 2) (vector-ref status 3))
     (if (zero? (vector-length busy)) ""
         (format "Busy worker slots: ~a\n" (string-join (map number->string (vector->list busy)) ", "))))))

(define-command (list-threads)
  "Show evaluator and worker status in *Threads*; in edwind, list the shared image's threads."
  (interactive) (:where 'server)
  (if (bound? '%show-threads)
      (%show-threads)
      (%show-special "*Threads*" (%local-threads-report (%local-thread-status)))))
(define-derived-mode threads-mode special-mode "Threads"
  "Visit, inspect or interrupt an owned daemon thread.")
(define-command (threads-visit) "Visit the buffer of the displayed thread." (interactive) (:where 'server) (user-error "Select a thread report row"))
(define-command (threads-debug) "Show the displayed thread's captured debugger stop." (interactive) (:where 'server) (user-error "Select a suspended thread report row"))
(define-command (threads-interrupt) "Interrupt the displayed thread." (interactive) (:where 'server) (user-error "Select a thread report row"))
(define-command (threads-next-page) "Show the next page of threads." (interactive) (:where 'server) (user-error "Select a thread report"))
(define-command (threads-previous-page) "Show the previous page of threads." (interactive) (:where 'server) (user-error "Select a thread report"))
(define-key threads-mode-map (kbd "RET") 'threads-visit)
(define-key threads-mode-map (kbd "d") 'threads-debug)
(define-key threads-mode-map (kbd "i") 'threads-interrupt)
(define-key threads-mode-map (kbd "]") 'threads-next-page)
(define-key threads-mode-map (kbd "[") 'threads-previous-page)
(unless (memq 'threads-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'threads-mode evil-motion-state-modes)))
(evil-define-key 'motion 'threads-mode
  "RET" 'threads-visit "d" 'threads-debug "i" 'threads-interrupt
  "]" 'threads-next-page "[" 'threads-previous-page)

(define-command (list-clients)
  "Show every connected client in *Clients* (R4.50)."
  (interactive) (:where 'server)
  (unless (bound? '%clients-text)
    (edwind-required "list-clients" "the connected-client list belongs to edwind"))
  (%show-special "*Clients*" (%clients-text)))

;; Save the formatter and its primitives independently of later user definitions.
(%install-apropos-layout
 (let ((fmt string-format) (join string-join) (map-rows vector-map)
       (as-list vector->list) (at vector-ref) (same? string=?) (= =))
   (lambda (count title rows more?)
     (define (line row)
       (let ((name (at row 0)) (kind (at row 1)) (where (at row 2)) (doc (at row 3)))
         (if count (fmt "%-34s %-9s%-7s %s\n" name kind where doc)
             (fmt "~a  ~a~a~a\n" name kind (if (same? doc "") "" "  ") doc))))
     (if title
         (if count (fmt "~a match~a for ~a\n\n" count (if (= count 1) "" "es") title)
             (fmt "Apropos: ~a\n\n" title))
         (fmt "~a~a" (join (as-list (map-rows line rows)) "") (if more? "…\n" ""))))))

(define-command (apropos pattern)
  "List the commands, procedures, variables and macros whose names match PATTERN."
  (interactive "sApropos (regexp): ") (:where 'server)
  (%show-special "*Apropos*" (%apropos-text pattern)))

(define-command (find-definition name)
  "Show where NAME is defined: a Scheme procedure's source location or a primitive's line in edwin/src."
  (interactive "aFind definition of: ") (:where 'server)
  (let ((loc (find-definition-location name)))
    (cond ((not loc) (user-error "No definition found for %s" name))
          ((car loc)
           (%visit-definition (car loc) (or (cadr loc) 1)
                              (if (pair? (cdddr loc)) (cadddr loc) 0))
           (if (cadr loc)
               (message "%s is defined at %s:%s" name (car loc) (cadr loc))
               (message "%s is defined in %s" name (car loc)))
           loc)
          (else (message "%s is a %s without a recorded location" name (list-ref loc 2)) loc))))

(define-command (room)
  "Report buffer sizes; in edwind also report the heap, journals and threads."
  (interactive) (:where 'server)
  (let ((r (room-internal)))
    (if (assq 'heapUsedMiB r)
        (message "Heap %s of %s MiB; %s buffers, %s chars; journals %s KiB; %s threads"
                 (cdr (assq 'heapUsedMiB r)) (cdr (assq 'heapTotalMiB r)) (cdr (assq 'buffers r))
                 (cdr (assq 'chars r)) (quotient (cdr (assq 'journalBytes r)) 1024) (cdr (assq 'threads r)))
        (message "Local frame: %s buffers, %s chars" (cdr (assq 'buffers r)) (cdr (assq 'chars r))))
    r))

(provide 'debug)
;;; debug.scm ends here
