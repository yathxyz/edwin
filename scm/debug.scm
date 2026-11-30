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

;; Evil state maps precede major mode maps; otherwise Special's RET and q win.
(unless (memq 'backtrace-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'backtrace-mode evil-motion-state-modes)))
(evil-define-key 'motion 'backtrace-mode
  "RET" 'debugger-show-locals "e" 'debugger-eval-in-frame "v" 'debugger-inspect-local
  "r" 'debugger-restart "c" 'debugger-continue-command "q" 'debugger-abort-command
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
(define-key inspector-mode-map (kbd "RET") 'inspector-enter)
(define-key inspector-mode-map (kbd "l") 'inspector-pop)
(define-key inspector-mode-map (kbd "q") 'quit-window)
(define-key inspector-mode-map (kbd "n") 'inspector-next-page)
(define-key inspector-mode-map (kbd "p") 'inspector-previous-page)
(unless (memq 'inspector-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'inspector-mode evil-motion-state-modes)))
(evil-define-key 'motion 'inspector-mode
  "RET" 'inspector-enter "l" 'inspector-pop "q" 'quit-window
  "n" 'inspector-next-page "p" 'inspector-previous-page)

(define-command (inspect-expression value)
  "Evaluate a Scheme expression and inspect its value."
  (interactive (if (and (bound? '%image-server?) (%image-server?))
                   "XInspect expression: " "xInspect expression: "))
  (:where 'server)
  (if (and (bound? '%image-server?) (%image-server?))
      (inspect value)
      (%inspect-eval-local value)))

(define-command (inspector-enter)
  "Enter the part of the inspected object at point."
  (interactive) (:where 'server)
  (let ((n (%number-at-line-start)))
    (if n (%inspect-nth n) (user-error "Point is not on a part"))))

(define-command (inspector-pop)
  "Back to the enclosing object in the inspector."
  (interactive) (:where 'server)
  (%inspect-pop))

(define-command (inspector-next-page)
  "Show the next page of the server inspector."
  (interactive) (:where 'server)
  (if (bound? '%inspect-next) (%inspect-next) (user-error "No next page")))

(define-command (inspector-previous-page)
  "Show the previous page of the server inspector."
  (interactive) (:where 'server)
  (if (bound? '%inspect-prev) (%inspect-prev) (user-error "No previous page")))

(define-command (list-threads)
  "Show every thread of the server image in *Threads* (R4.37)."
  (interactive) (:where 'server)
  (unless (bound? '%threads-text)
    (edwind-required "list-threads" "the shared evaluator thread list belongs to edwind"))
  (%show-special "*Threads*" (%threads-text)))

(define-command (list-clients)
  "Show every connected client in *Clients* (R4.50)."
  (interactive) (:where 'server)
  (unless (bound? '%clients-text)
    (edwind-required "list-clients" "the connected-client list belongs to edwind"))
  (%show-special "*Clients*" (%clients-text)))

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
  "Report the heap, the buffers and the journal sizes (R4.50)."
  (interactive) (:where 'server)
  (let ((r (room-internal)))
    (message "Heap %s of %s MiB; %s buffers, %s chars; journals %s KiB; %s threads"
             (cdr (assq 'heapUsedMiB r)) (cdr (assq 'heapTotalMiB r)) (cdr (assq 'buffers r))
             (cdr (assq 'chars r)) (quotient (cdr (assq 'journalBytes r)) 1024) (cdr (assq 'threads r)))
    r))

(provide 'debug)
;;; debug.scm ends here
