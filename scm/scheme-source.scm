;;; Source evaluation and its presentation. The native scheduler delivers only
;;; a status and printable text; source edits and annotations use checked spans.

(define scheme-source--line-breaks (regexp "[\r\n\t]+"))
(define scheme-source--controls (regexp "[\\x00-\\x1f\\x7f]"))

(define (scheme-source--annotate span anchor text error?)
  (when anchor
    (let ((label (regexp-replace scheme-source--controls
                                 (regexp-replace scheme-source--line-breaks text " ") "�")))
      (%scheme-source-annotate! span anchor
                                (string-append "  ⇒ " (if (> (string-length label) 160)
                                                          (string-append (substring label 0 159) "…") label))
                                error?))))

(define (scheme-source--echo status text)
  (message "~a" (if (eq? status 'quit) "Quit" text))
  #f)

(define (scheme-source--run span insertion whole? step?)
  (%scheme-source-evaluate! span (and insertion #t) step?
                            (lambda (status text name)
                              (cond ((eq? status 'quit) (scheme-source--echo status text))
                                    ((eq? status 'error)
                                     (scheme-source--annotate span (%scheme-source-tail-position span) text #t)
                                     (scheme-source--echo status text))
                                    (else
                                     (if insertion
                                         (%scheme-source-insert! span (if (eq? insertion 'line) (string-append "\n" text "\n") text))
                                         (scheme-source--annotate span (%scheme-source-tail-position span) text #f))
                                     (message "~a" (if whole? (string-append text " — Evaluated " name) text)))))))

(define (scheme-source--at kind at insertion step?)
  (let ((span (guard (condition
                      (else (let ((report (%scheme-source-read-error! condition)) (here (point)))
                              (scheme-source--annotate (%scheme-source-span-at 'line here) here report #t)
                              (scheme-source--echo 'error report))))
                (%scheme-source-span-at kind at))))
    (and span (scheme-source--run span insertion #f step?))))

(define-command (eval-last-sexp #!optional insert?)
  "Evaluate the expression before point. With a prefix, insert its value."
  (interactive "P")
  (scheme-source--at 'last-sexp (point) (and insert? 'inline) #f))

(define-command (eval-print-last-sexp)
  "Evaluate the expression before point and insert its value on a fresh line."
  (interactive "*")
  (scheme-source--at 'last-sexp (point) 'line #f))

(define-command (eval-defun #!optional insert?)
  "Evaluate the top-level form at point. With a prefix, insert its value."
  (interactive "P")
  (scheme-source--at 'top-level (point) (and insert? 'inline) #f))

(define (%eval-widget-form offset)
  "Evaluate the top-level Scheme form containing the widget at OFFSET."
  (scheme-source--at 'top-level offset #f #f))

(define-command (eval-region start end #!optional insert?)
  "Evaluate every form in the region. With a prefix, insert its final value."
  (interactive "r\nP")
  (let* ((buffer (current-buffer))
         (limit (+ 1 (buffer-size buffer #t)))
         (from (max 1 (min limit (min start end))))
         (to (max 1 (min limit (max start end))))
         (span (%scheme-source-span buffer from to)))
    (deactivate-mark!)
    (scheme-source--run span (and insert? 'inline) #f #f)))

(define-command (eval-buffer #!optional buffer insert?)
  "Evaluate the buffer. With a prefix, insert its final value."
  (interactive (list #f current-prefix-arg))
  (scheme-source--run (%scheme-source-span buffer 1 (+ 1 (buffer-size buffer #t)))
                      (and insert? 'inline) #t #f))

(define-command (scheme-send-form)
  "Send the top-level form at point to the Scheme REPL."
  (%scheme-source-send! (%scheme-source-span-at 'top-level (point))))

(define (scheme-source--eval-expression form local?)
  (%scheme-evaluate-text! (call-with-output-string (lambda (port) (write form port))) local? scheme-source--echo))

;; In a window of edwind these are for the buffer shown there.
(for-each (lambda (name) (put name 'in-frame #t)) '(setq-local make-local-variable kill-local-variable))

(define-command (eval-expression form)
  "Evaluate FORM and show its value. In a window of edwind it is evaluated there, but for a form about this buffer alone: one
of its own variables, setq-local, or a call of a procedure that (put 'NAME 'in-frame #t) names."
  (interactive "xEval: ")
  (scheme-source--eval-expression form #f))

(define-command (eval-in-frame form)
  "Evaluate FORM in this frame, not on its daemon."
  (interactive "xEval in frame: ")
  (scheme-source--eval-expression form #t))

(define (%eval-scheme-in-frame text)
  "Evaluate Scheme TEXT in the frame and show its result."
  (%scheme-evaluate-frame-text text scheme-source--echo))
