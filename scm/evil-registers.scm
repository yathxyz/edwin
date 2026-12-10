;;; evil-registers.scm --- typed yanks and puts, register and mark reports

(define (evil--yank beg end type register #!optional delete)
  (let* ((kind (if (memq type '(line block)) type 'char))
         (text (if (eq? kind 'block)
                   (string-join (map (lambda (span) (buffer-substring (car span) (cdr span)))
                                     (evil--block-ranges beg end)) "\n")
                   (buffer-substring beg end)))
         (lines (+ (- (length (string-split text #\newline)) 1) (if (eq? kind 'block) 1 0))))
    (if delete
        (let ((publish (evil--prepare-delete-yank text kind register)))
          (delete)
          (publish))
        (evil-store-yank! text kind register))
    (evil-set-marker #\[ beg)
    (evil-set-marker #\] (max beg (- end 1)))
    (when (> lines 2)
      (cond ((eq? kind 'block) (message "block of ~a lines ~a" lines (if delete "deleted" "yanked")))
            (delete (message "~a fewer lines" lines))
            (else (message "~a lines yanked" lines))))
    text))

(define (evil--repeat-text text n)
  (let loop ((piece text) (n n) (result ""))
    (cond ((<= n 1) (string-append result piece))
          (else (loop (string-append piece piece) (quotient n 2)
                      (if (odd? n) (string-append result piece) result))))))

(define (evil--accessible-bol) (max (point-min) (line-beginning-position)))
(define (evil--accessible-eol)
  (let ((end (min (point-max) (line-end-position))))
    (if (and (eqv? (char-after end) #\newline) (eqv? (char-before end) #\return)) (- end 1) end)))

(define (evil--put-marks beg)
  (evil--publish-put-markers! beg (max beg (- (point) 1))))

(define (evil--paste-line text count after?)
  (let ((body (evil--repeat-text (if (string-suffix? "\n" text) text (string-append text "\n")) count)))
    (if after?
        (begin (evil--end-of-line-or-fold) (goto-char (min (point) (point-max))))
        (goto-char (evil--accessible-bol)))
    (let* ((final? (and after? (eobp)))
           (start (begin (when after? (if final? (%insert-line-break) (forward-char))) (point))))
      (insert (if final?
                  (substring body 0 (- (string-length body) (if (string-suffix? "\r\n" body) 2 1)))
                  body))
      (evil--put-marks start)
      (goto-char (evil-first-non-blank-position start)))))

(define (evil--paste-block text after? block-column)
  (let* ((pieces (string-split text #\newline))
         (width (apply max (map string-length pieces)))
         (column (or block-column (+ (evil--put-column #f) (if (and after? (< (point) (evil--accessible-eol))) 1 0))))
         (top (evil--accessible-bol)))
    (let loop ((pieces pieces) (start top) (beg #f))
      (goto-char start)
      (when (< (evil--move-to-put-column column) column)
        (goto-char (evil--accessible-eol))
        (let ((pad (- column (evil--put-column #f))))
          (when (> pad 0) (insert (make-string pad #\space)))))
      (let* ((beg (or beg (point)))
             (piece (car pieces))
             (pad (if (< (point) (evil--accessible-eol)) (max 0 (- width (string-length piece))) 0)))
        (insert piece (make-string pad #\space))
        (if (null? (cdr pieces))
            (evil--put-marks beg)
            (begin
              (goto-char (line-end-position))
              (if (eobp) (%insert-line-break) (forward-char))
              (loop (cdr pieces) (point) beg)))))
    (goto-char top)
    (evil--move-to-put-column column)))

(define (evil--paste text type count after? #!optional block-column)
  (unless (string=? text "")
    (let ((n (max 1 (if count (truncate count) 1))))
      (case type
        ((line) (evil--paste-line text n after?))
        ((block) (evil--paste-block text after? block-column))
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

(define (evil--visual-paste text rtype count)
  (let* ((range (evil-visual-range))
         (beg (car range)) (end (cadr range)) (type (caddr range))
         (column (and (eq? type 'block) (eq? rtype 'block) (evil--put-column #t))))
    (evil-delete beg end type #f)
    (cond ((eq? type 'line)
           (evil--paste (if (eq? rtype 'line) text (string-append text "\n")) 'line count (>= beg (point-max))))
          ((eq? rtype 'line)
           (evil--paste (string-append "\n" text) 'char count #f)
           (forward-line 1)
           (evil--first-non-blank))
          (else (evil--paste text rtype count #f column)))))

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
