;;; evil-registers.scm --- typed yanks and puts, register and mark reports

(define (evil--yank beg end type register #!optional deleted?)
  (let* ((kind (if (memq type '(line block)) type 'char))
         (text (if (eq? kind 'block)
                   (string-join (map (lambda (span) (buffer-substring (car span) (cdr span)))
                                     (evil--block-ranges beg end)) "\n")
                   (buffer-substring beg end)))
         (lines (+ (- (length (string-split text #\newline)) 1) (if (eq? kind 'block) 1 0))))
    (evil-store-yank! text kind register deleted?)
    (evil-set-marker #\[ beg)
    (evil-set-marker #\] (max beg (- end 1)))
    (when (> lines 2)
      (cond ((eq? kind 'block) (message "block of ~a lines ~a" lines (if deleted? "deleted" "yanked")))
            (deleted? (message "~a fewer lines" lines))
            (else (message "~a lines yanked" lines))))
    text))

(define (evil--repeat-text text n)
  (let loop ((piece text) (n n) (result ""))
    (cond ((<= n 1) (string-append result piece))
          (else (loop (string-append piece piece) (quotient n 2)
                      (if (odd? n) (string-append result piece) result))))))

(define (evil--accessible-bol) (max (point-min) (line-beginning-position)))
(define (evil--accessible-eol) (min (point-max) (line-end-position)))

(define (evil--put-marks beg)
  (evil-set-marker #\[ beg)
  (evil-set-marker #\] (max beg (- (point) 1))))

(define (evil--paste-line text count after?)
  (let ((body (evil--repeat-text (if (string-suffix? "\n" text) text (string-append text "\n")) count)))
    (if after?
        (begin (evil--end-of-line-or-fold) (goto-char (min (point) (point-max))))
        (goto-char (evil--accessible-bol)))
    (let ((start (+ (point) (if after? 1 0))))
      (cond ((not after?) (insert body))
            ((eobp) (insert "\n" (substring body 0 (- (string-length body) 1))))
            (else (goto-char start) (insert body)))
      (evil--put-marks start)
      (goto-char (evil-first-non-blank-position start)))))

(define (evil--paste-block text after?)
  (let* ((pieces (string-split text #\newline))
         (width (apply max (map (lambda (s) (vector-length (string->vector s))) pieces)))
         (column (+ (current-column) (if (and after? (< (point) (evil--accessible-eol))) 1 0)))
         (top (evil--accessible-bol)))
    (let loop ((pieces pieces) (start top))
      (goto-char start)
      (move-to-column column)
      (goto-char (point))
      (let ((end (evil--accessible-eol)))
        (when (or (< (current-column) column) (>= (point) end))
          (goto-char end)
          (insert (make-string (max 0 (- column (current-column))) #\space))))
      (let* ((piece (car pieces))
             (pad (if (< (point) (evil--accessible-eol)) (max 0 (- width (string-length piece))) 0)))
        (insert piece (make-string pad #\space)))
      (unless (null? (cdr pieces))
        (goto-char (evil--accessible-eol))
        (if (eobp) (insert "\n") (forward-char))
        (loop (cdr pieces) (point))))
    (goto-char top)
    (move-to-column column)
    (goto-char (point))))

(define (evil--paste text type count after?)
  (unless (string=? text "")
    (let ((n (max 1 (if count (truncate count) 1))))
      (case type
        ((line) (evil--paste-line text n after?))
        ((block) (evil--paste-block text after?))
        (else
         (when (and after? (< (point) (evil--accessible-eol))) (goto-char (+ (point) 1)))
         (let ((start (point)) (body (evil--repeat-text text n)))
           (insert body)
           (evil--put-marks start)
           (goto-char (if (string-contains body "\n") start (max start (- (point) 1)))))))))
  #f)

(define (evil--read-put register default?)
  (or (evil-read-register register default?)
      (user-error "Register ~a is empty" (or register #\"))))

(define-command (evil-paste-after count register)
  "Paste the text of REGISTER after point, COUNT times (p)."
  (interactive "<c><x>")
  (let ((row (evil--read-put register #t)))
    (evil--paste (vector-ref row 0) (vector-ref row 1) count #t)))

(define-command (evil-paste-before count register)
  "Paste the text of REGISTER before point, COUNT times (P)."
  (interactive "<c><x>")
  (let ((row (evil--read-put register #t)))
    (evil--paste (vector-ref row 0) (vector-ref row 1) count #f)))

(define-command (evil-visual-paste count register)
  "Replace the selection with the text of REGISTER, saving the replaced text in the unnamed register."
  (interactive "<c><x>")
  (let ((row (evil--read-put register #t)))
    (evil--visual-paste (vector-ref row 0) (vector-ref row 1) count)))

(define-command (evil-paste-from-register register)
  "Insert the text of REGISTER (C-r in Insert state)."
  (interactive "c\"")
  (insert (vector-ref (evil--read-put register #f) 0)))

(for-each set-command-cooperative! '(evil-paste-after evil-paste-before evil-visual-paste evil-paste-from-register))

(defvar-local evil--report-kind #f)

(define (evil--register-report kind name header rows)
  (let ((buffer (or (find (lambda (b) (eq? (buffer-local-value 'evil--report-kind b) kind)) (buffer-list))
                    (get-buffer-create (generate-new-buffer-name name)))))
    (with-current-buffer buffer
      (unless (eq? major-mode 'special-mode) (special-mode))
      (setq-local evil--report-kind kind)
      (widen)
      (parameterize ((inhibit-read-only #t))
        (buffer-set-table! (vector (vector header #f))
                           (vector (vector (list->vector (if (null? rows) '("") rows)) #f))))
      (set-buffer-read-only! #t)
      (goto-char (point-min)))
    (pop-to-buffer buffer))
  #f)

(define-command (evil-ex-registers)
  "List the registers and their contents (:reg)."
  (evil--register-report
   'registers "*Registers*" "Type Name Content"
   (filter-map (lambda (key)
                 (let ((text (evil-get-register key #t)))
                   (and text (not (string=? text ""))
                        (format #f "~a  \"~a   %.70s"
                                (case (evil-register-type key) ((line) "l") ((block) "b") (else "c")) key
                                (string-replace (string-replace text "\n" "^J") (string (integer->char 27)) "^[")))))
               (string->list "\"0123456789abcdefghijklmnopqrstuvwxyz-.:/"))))

(define-command (evil-ex-marks)
  "List the accessible marks in this buffer (:marks)."
  (evil--register-report
   'marks "*Marks*" "mark  line   col  text"
   (filter-map (lambda (key)
                 (let ((where (evil-get-marker key)))
                   (and where (<= (point-min) where (point-max))
                        (save-excursion
                          (goto-char where)
                          (format #f " ~a  %5d  %4d  %.60s" (if (eqv? key #\`) #\' key)
                                  (line-number-at-pos) (current-column)
                                  (buffer-substring (evil--accessible-bol) (evil--accessible-eol)))))))
               (string->list ".<>ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^`abcdefghijklmnopqrstuvwxyz"))))

(provide 'evil-registers)
