;;; The reader classifies input. The evaluator runs independently of the command that
;;; submits it; no Scheme command loop or wait stands between a running form and C-g.
(define-derived-mode scheme-repl-mode scheme-mode "Scheme REPL")
(set-keymap-parent scheme-repl-mode-map #f)
(defvar scheme-repl-prompt "scheme> ")
(define (scheme-repl--setup b)
  (with-current-buffer b
    ;; RET must see the form the person typed, including unmatched delimiters.
    (setq-local corfu-auto #f) (setq-local electric-pair-enabled #f)))
(define (scheme-repl--busy) (message "Scheme is evaluating; C-c C-c interrupts") #f)
(define (scheme-repl--declined) (message "Scheme is already evaluating") #f)
(define (scheme-repl--ready) (or (%repl-input-start) (scheme-repl--busy)))

;; Printed output is streamed verbatim. Start the result on a fresh line even
;; after a display without a newline. Only bounded previews, not live values, arrive here.
(define (scheme-repl--entry kind text at-bol?)
  (let ((body (case kind ((quit) "Interrupted") ((error) (string-append "Error: " text)) (else text))))
    (string-append (if at-bol? "" "\n") body
                   (if (or (string-null? body) (string-suffix? "\n" body)) "" "\n"))))
(define (scheme-repl--submission text source line)
  (string-append (if source
                     (format #f "; from ~a~a\n~a" (string-replace (string-replace source "\r" " ") "\n" " ")
                             (if line (format #f ":~a" line) "") text)
                     "")
                 (if (string-suffix? "\n" text) "" "\n")))

(defvar scheme-repl--history #f)
(defvar-local scheme-repl--index -1)
(defvar-local scheme-repl--draft "")
(define (scheme-repl--entries)
  (unless scheme-repl--history (set! scheme-repl--history (%repl-stored-inputs))) scheme-repl--history)
(define (scheme-repl--reset-history!)
  (setq-local scheme-repl--index -1) (setq-local scheme-repl--draft ""))
(define (scheme-repl--remember! buf text)
  (let* ((old (scheme-repl--entries)) (n (vector-length old)))
    (unless (and (> n 0) (string=? text (vector-ref old 0)))
      (set! scheme-repl--history (vector-append (vector text) (if (< n 100) old (vector-copy old 0 99))))))
  (with-current-buffer buf (scheme-repl--reset-history!))
  (%repl-store-input! text))

(define-command (scheme-repl)
  "Open the live Scheme REPL. RET submits input, TAB completes, and C-c C-c interrupts."
  (let ((b (%repl-buffer)))
    (corfu-quit) (pop-to-buffer b) (goto-char (point-max))
    (when (and (%repl-input-start) (eq? evil-state 'normal)) (evil-insert-state 1)) b))
(define (scheme-repl--display-sent b)
  (set-window-point! (pop-to-buffer b #f) (+ 1 (buffer-size b #t))))
;; This mode command visits the owning REPL; it never adopts the current buffer.
(define-command (scheme-repl-mode) "Open the live Scheme REPL in its major mode." (scheme-repl))
(define-command (scheme-repl-submit)
  "Submit the current Scheme input, or continue on a new line if it is incomplete."
  (let ((start (scheme-repl--ready)))
    (when start
      (if (< (point) start) (goto-char (point-max))
          (let ((text (%repl-input)))
            (case (%repl-input-kind text)
              ((incomplete) (goto-char (point-max)) (insert "\n"))
              ((empty) (%repl-new-prompt!) (scheme-repl--reset-history!))
              (else (%repl-evaluate! text))))))) #f)
(define-command (scheme-repl-newline)
  "Insert a newline in the current Scheme REPL input without submitting it."
  (interactive "*") (when (scheme-repl--ready) (insert "\n")) #f)
(define-command (scheme-repl-interrupt)
  "Interrupt the active Scheme evaluation."
  (unless (%repl-interrupt!) (message "No Scheme evaluation to interrupt")) #f)
(define-command (scheme-repl-inspect-last-result)
  "Inspect the last successful Scheme REPL result."
  (when (and (scheme-repl--ready) (not (%repl-inspect!))) (message "No Scheme REPL result to inspect")) #f)

(define (scheme-repl--move delta arrow?)
  (let ((start (%repl-input-start)))
    (cond ((and arrow? (or (not start) (< (point) start)
                           (if (> delta 0) (> (line-number-at-pos) (line-number-at-pos start))
                               (< (line-number-at-pos) (line-number-at-pos (point-max))))))
           (if (> delta 0) (previous-line 1) (next-line 1)))
          ((not start) (scheme-repl--busy))
          (else
           (let* ((entries (scheme-repl--entries))
                  (i (max -1 (min (- (vector-length entries) 1) (+ scheme-repl--index delta)))))
             (if (= i scheme-repl--index) (ding)
                 (begin
                   (when (= scheme-repl--index -1) (setq-local scheme-repl--draft (%repl-input)))
                   (%repl-replace-input! (if (< i 0) scheme-repl--draft (vector-ref entries i)))
                   (setq-local scheme-repl--index i)))) #f))))
(define-command (scheme-repl-previous-input) "Recall the preceding Scheme REPL input." (scheme-repl--move 1 #f))
(define-command (scheme-repl-next-input) "Recall the next Scheme REPL input or restore the pending draft." (scheme-repl--move -1 #f))
(define-command (scheme-repl-up) "Move up, or recall history at the first input line." (scheme-repl--move 1 #t))
(define-command (scheme-repl-down) "Move down, or recall history at the last input line." (scheme-repl--move -1 #t))

(define (scheme-repl--complete target span)
  (let ((table (%repl-bindings)))
    (when (and (buffer-edit-target-live? target) (%repl-input-start))
      (let ((name (completing-read "Complete Scheme name: " table #f #t (vector-ref span 1)
                                   `((kind . "scheme-repl-completion") (order . ranked)
                                     (annotate . ,(lambda (k) (hash-table-ref/default table k "")))))))
        (when (and (buffer-edit-target-live? target) (%repl-input-start))
          (let ((text (object->string (string->symbol name))) (beg (vector-ref span 0)))
            (replace-region beg (vector-ref span 2) text) (goto-char (+ beg (string-length text)))))))) #f)
(define-command (scheme-repl-complete)
  "Complete a bound Scheme name at point, showing candidate documentation."
  (interactive "*")
  (when (scheme-repl--ready)
    (let ((span (%repl-name-span)))
      (if span (%call-with-editor-io-or-defer scheme-repl--complete (capture-buffer-edit-target) span)
          (goto-char (point-max))))) #f)
(set-command-cooperative! 'scheme-repl-complete)

(for-each (lambda (binding) (define-key scheme-repl-mode-map (car binding) (cdr binding)))
          '(("RET" . scheme-repl-submit) ("TAB" . scheme-repl-complete)
            ("C-SPC" . scheme-repl-complete) ("C-c C-c" . scheme-repl-interrupt)
            ("C-c C-i" . scheme-repl-inspect-last-result) ("M-p" . scheme-repl-previous-input) ("M-n" . scheme-repl-next-input)))
(let ((input (make-sparse-keymap "scheme-repl-mode-input-map")))
  (set-keymap-parent input scheme-repl-mode-map)
  (define-key input "C-j" 'scheme-repl-newline)
  (define-key input "<up>" 'scheme-repl-up) (define-key input "<down>" 'scheme-repl-down)
  (for-each (lambda (state) (evil-set-mode-state-map! 'scheme-repl-mode state input)) '(insert emacs))
  (for-each (lambda (state) (evil-set-mode-state-map! 'scheme-repl-mode state scheme-repl-mode-map)) '(motion normal)))
(put 'scheme-repl-submit 'evil-repeat 'abort)
(provide 'scheme-repl)
