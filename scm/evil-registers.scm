;;; evil-registers.scm --- typed yanks and puts, register and mark reports

(define (evil--finish-yank text beg end kind delete)
  (let ((lines (+ (- (length (string-split text #\newline)) 1) (if (eq? kind 'block) 1 0))))
    (evil--publish-range-markers! (min (point-max) beg) (min (point-max) (if delete beg (max beg (- end 1)))) (not delete))
    (when (> lines 2)
      (cond ((eq? kind 'block) (message "block of ~a lines ~a" lines (if delete "deleted" "yanked")))
            (delete (message "~a fewer lines" lines))
            (else (message "~a lines yanked" lines))))
    text))

(define (evil--yank beg end type register #!optional delete)
  (let* ((kind (if (memq type '(line block)) type 'char))
         (text (if (eq? kind 'block)
                   (evil--block-text (evil--block-ranges beg end))
                   (buffer-substring beg end))))
    (if delete
        (let ((publish (evil--prepare-delete-yank text kind register)))
          (delete)
          (publish))
        (evil-store-yank! text kind register))
    (evil--finish-yank text beg end kind delete)))

(define (evil--repeat-text text n)
  (let loop ((piece text) (n n) (result ""))
    (cond ((<= n 1) (string-append result piece))
          (else (loop (string-append piece piece) (quotient n 2)
                      (if (odd? n) (string-append result piece) result))))))

(define (evil--accessible-bol) (max (point-min) (line-beginning-position)))
(define (evil--accessible-eol)
  (let ((end (min (point-max) (line-end-position))))
    (if (and (eqv? (char-after end) #\newline) (eqv? (char-before end) #\return)) (- end 1) end)))

(define (evil--put-count count)
  (max 1 (if count (truncate count) 1)))

(define (evil--put-line-body text count)
  (evil--repeat-text (if (string-suffix? "\n" text) text (string-append text "\n")) count))

(define (evil--without-final-line-break text)
  (substring text 0 (- (string-length text) (if (string-suffix? "\r\n" text) 2 1))))

(define (evil--put-line-point start)
  (goto-char (max (point-min) (min (point-max) (evil-first-non-blank-position start)))))

(define (evil--paste-line text count after? target)
  (let* ((body (evil--put-line-body text count))
         (at (if after? (save-excursion (evil--end-of-line-or-fold) (min (point) (point-max)))
                 (evil--accessible-bol)))
         (final? (and after? (= at (point-max))))
         (break (and final? (%line-terminator at)))
         (start (if (and after? (not final?)) (+ at 1) at))
         (inserted (if final? (string-append break (evil--without-final-line-break body)) body))
         (first (if final? (+ start (string-length break)) start)))
    (apply-buffer-edits! (vector (vector start start inserted)) target)
    (evil--publish-range-markers! first (max first (+ start (string-length inserted) -1)))
    (evil--put-line-point first)))

;; Project into the surviving row as though its selected gap were deleted.
(define (evil--block-put-plan text top column gaps count)
  (let* ((rows (string-split text #\newline))
         (pieces (if (= count 1) rows (map (lambda (s) (evil--repeat-text s count)) rows)))
         (width (apply max (map string-length pieces))))
    (let loop ((pieces pieces) (gaps gaps) (start top) (delta 0) (first #f) (plan '()))
      (let* ((gap (and (pair? gaps) (car gaps)))
             (rest (if gap (cdr gaps) gaps))
             (tail (if gap (cdr gap) start))
             (row (if gap (display-row-at tail) (display-row-at start column)))
             (eol (vector-ref row 0))
             (next (vector-ref row 1))
             (initial (and gap (displayed-column-at (car gap))))
             (projected (if gap (scan-display-column tail eol initial column)
                            #f))
             (col (if gap (vector-ref projected 1) (vector-ref row 3)))
             (at (if gap (vector-ref projected 0) (vector-ref row 2)))
             (tab? (and (< col column) (< at eol) (eqv? (char-after at) #\tab)))
             (tab-tail (if tab? (- (+ col (- 8 (modulo col 8))) column) 0))
             (piece (car pieces))
             (before (if (or tab? (= at eol)) (max 0 (- column col)) 0))
             (after (+ tab-tail (if (< at eol) (- width (string-length piece)) 0)))
             (insertion (string-append (make-string before #\space) piece (make-string after #\space)))
             (deleted (if gap (- tail (car gap)) 0))
             (first (or first (+ at delta before (- deleted))))
             (joined? (and gap (= at tail)))
             (plan (if (and gap (not joined?)) (cons (vector (car gap) tail "") plan) plan))
             (row-edit (vector (if joined? (car gap) at) (if tab? (+ at 1) at) insertion))
             (row-end (+ at delta (- deleted) before (string-length piece)))
             (delta (+ delta (string-length insertion) (- deleted) (if tab? -1 0)))
             (stop (cdr pieces)))
        (cond
         ((null? stop)
          (vector (list->vector
                   (append (reverse (cons row-edit plan))
                           (map (lambda (r) (vector (car r) (cdr r) "")) rest)))
                  first row-end))
         (next (loop stop rest next delta first (cons row-edit plan)))
         (else
          (let* ((pad (- column (new-line-start-display-column)))
                 (break (%line-terminator eol)))
            (when (< pad 0) (user-error "The displayed column crosses the logical fence body"))
            (let* ((prefix (string-append break (make-string pad #\space)))
                   (extension (string-append prefix (string-join stop prefix)))
                   (plan (if (= at eol)
                             (cons (vector (vector-ref row-edit 0) eol (string-append insertion extension)) plan)
                             (cons (vector eol eol extension) (cons row-edit plan)))))
              (vector (list->vector (reverse plan)) first (+ eol delta (string-length extension)))))))))))

(define (evil--paste-block text count after? target)
  (let* ((top (evil--accessible-bol))
         (column (displayed-column-at (point) after?))
         (put (evil--block-put-plan text top column '() count)))
    (apply-buffer-edits! (vector-ref put 0) target)
    (goto-char (vector-ref put 1))
    (evil--publish-range-markers! (vector-ref put 1) (max (vector-ref put 1) (- (vector-ref put 2) 1)))))

(define (evil--block-line-put-plan text gaps count)
  "Delete GAPS and put the lines TEXT below the last of them."
  (let* ((at (save-excursion (goto-char (cdar (last-pair gaps)))
                             (evil--end-of-line-or-fold)
                             (min (point) (point-max))))
         (final? (= at (point-max)))
         (body (evil--put-line-body text count))
         (break (if final? (%line-terminator at) ""))
         (inserted (if final? (string-append break (evil--without-final-line-break body)) body))
         (start (if final? at (+ at 1)))
         (moved (- start (apply + (map (lambda (r) (- (cdr r) (car r))) gaps)))))
    (vector (list->vector (append (map (lambda (r) (vector (car r) (cdr r) ""))
                                       (filter (lambda (r) (< (car r) (cdr r))) gaps))
                                  (list (vector start start inserted))))
            (+ moved (string-length break))
            (+ moved (string-length inserted)))))

(define (evil--visual-paste-block beg end type text rtype count target save)
  (let* ((block? (eq? type 'block))
         (gaps (if block? (evil--block-ranges beg end)
                   (list (cons (max beg (point-min)) (min end (point-max))))))
         (start (caar gaps))
         (top (save-excursion (goto-char start) (evil--accessible-bol)))
         (old (if block? (evil--block-text gaps) (buffer-substring start (cdar gaps))))
         (block-put? (and (eq? rtype 'block) (not (string=? text ""))))
         (column (and block-put? (if block? (evil--block-left-column beg end) (displayed-column-at start))))
         (body (if block-put? "" (evil--repeat-text text (evil--put-count count))))
         (every-row? (and (eq? rtype 'char) (not (string-contains text "\n"))))
         (line-put? (eq? rtype 'line))
         (put (cond (block-put? (evil--block-put-plan text top column gaps (evil--put-count count)))
                    (line-put? (evil--block-line-put-plan text gaps (evil--put-count count)))
                    (else
                     (vector (list->vector
                              (cons (vector start (cdar gaps) body)
                                    (map (lambda (r) (vector (car r) (cdr r) (if every-row? body "")))
                                         (cdr gaps))))
                             start (+ start (string-length body))))))
         (publish (evil--prepare-delete-yank old (if block? 'block 'char) save)))
    (apply-buffer-edits! (vector-ref put 0) target)
    (publish)
    (evil-exit-visual-state)
    (let ((from (vector-ref put 1)) (to (vector-ref put 2)))
      (unless (= from to) (evil--publish-range-markers! from (max from (- to 1))))
      (cond ((or block-put? every-row?) (goto-char from))
            (line-put? (evil--put-line-point from))
            (else (evil--put-char-point start body)))))
  #f)

(define (evil--put-char-point start body)
  (goto-char (if (string-contains body "\n") start (max start (+ start (string-length body) -1)))))

(define (evil--paste text type count after? #!optional target)
  (unless (string=? text "")
    (let ((n (evil--put-count count))
          (target (or target (capture-buffer-edit-target))))
      (case type
        ((line) (evil--paste-line text n after? target))
        ((block) (evil--paste-block text n after? target))
        (else
         (let ((start (if (and after? (< (point) (evil--accessible-eol)))
                          (grapheme-offset-position (point) 1 (evil--accessible-eol))
                          (point)))
               (body (evil--repeat-text text n)))
           (apply-buffer-edits! (vector (vector start start body)) target)
           (evil--publish-range-markers! start (+ start (string-length body) -1))
           (evil--put-char-point start body))))))
  #f)

(define (evil-get-register register #!optional noerror)
  "Text stored in REGISTER (a character), or #f if empty and NOERROR."
  (let ((row (evil-read-register register 'stored)))
    (cond (row (vector-ref row 0))
          (noerror #f)
          (else (user-error "Register ~a is empty" (or register #\"))))))

(define (evil-register-type register)
  "Type of the text in REGISTER: char, line or block."
  (let ((row (evil-read-register register 'stored)))
    (and row (vector-ref row 1))))

(define (evil--read-put register default?)
  (or (evil-read-register register default?)
      (user-error "Register ~a is empty" (or register #\"))))

(define (evil--put count register after? #!optional indented?)
  (let* ((target (capture-buffer-edit-target))
         (row (evil--read-put register #t))
         (text (vector-ref row 0)) (type (vector-ref row 1)))
    (evil--paste (if (and indented? (eq? type 'line)) (evil--reindent-lines text (current-indentation)) text)
                 type count after? target)))

(define-command (evil-paste-after count register)
  "Paste the text of REGISTER after point, COUNT times (p)."
  (interactive "<c><x>")
  (evil--put count register #t))

(define-command (evil-paste-before count register)
  "Paste the text of REGISTER before point, COUNT times (P)."
  (interactive "<c><x>")
  (evil--put count register #f))

(define (evil--reindent-lines text column)
  "TEXT with its first line at COLUMN and the others as far from it as before; blank lines as they are."
  (define (width blanks)
    (let loop ((chars (string->list blanks)) (at 0))
      (cond ((null? chars) at)
            ((char=? (car chars) #\tab) (loop (cdr chars) (+ at (- 8 (modulo at 8)))))
            (else (loop (cdr chars) (+ at 1))))))
  (let ((change (- column (width (car (regexp-match (regexp "^[ \t]*") text))))))
    (if (zero? change) text
        (regexp-replace (regexp "(?<![^\n])([ \t]*)(?=[^ \t\r\n])" "g") text
                        (lambda (all blanks) (indent--padding 0 (max 0 (+ (width blanks) change))))))))

(define (evil--put-indented count register after?)
  (if (evil-visual-state?) (evil--visual-put count register (if after? #f #\_) #t)
      (evil--put count register after? #t)))

(define-command (evil-paste-after-indented count register)
  "Paste as p does, whole lines with the indentation of this line (]p)."
  (interactive "<c><x>")
  (evil--put-indented count register #t))

(define-command (evil-paste-before-indented count register)
  "Paste as P does, whole lines with the indentation of this line ([p)."
  (interactive "<c><x>")
  (evil--put-indented count register #f))

(define (evil--put-cursor-after count register after?)
  (let* ((visual? (evil-visual-state?)) (row (evil--read-put register #t))
         (line? (or (eq? (vector-ref row 1) 'line) (and visual? (eq? (caddr (evil-visual-range #t)) 'line)))))
    (if visual? (evil--visual-put count register (if after? #f #\_))
        (evil--put count register after?))
    ;; Nothing put sets no mark; whole lines replaced by nothing leave an empty line.
    (when (or line? (not (string-null? (vector-ref row 0))))
      (goto-char (min (point-max) (+ (evil-get-marker #\]) 1)))
      ;; After lines at the end of a text without a final line break there is no next line.
      (when (and (eobp) line?) (beginning-of-line)))))

(define-command (evil-paste-after-cursor-after count register)
  "Paste the text of REGISTER after point, COUNT times, and leave point after it (gp)."
  (interactive "<c><x>")
  (evil--put-cursor-after count register #t))

(define-command (evil-paste-before-cursor-after count register)
  "Paste the text of REGISTER before point, COUNT times, and leave point after it (gP)."
  (interactive "<c><x>")
  (evil--put-cursor-after count register #f))

(define (evil--visual-put-ordinary beg end type text rtype count target save)
  (let* ((old (buffer-substring beg end))
         (line? (eq? type 'line))
         (line-register? (eq? rtype 'line))
         (n (evil--put-count count))
         (body (cond (line? (let ((text (if line-register? text (string-append text (%line-terminator beg)))))
                              (if (string=? text "") text (evil--put-line-body text n))))
                     (else (evil--repeat-text (if line-register? (string-append (%line-terminator beg) text) text) n))))
         (empty? (string=? body ""))
         ;; A final unterminated line stays unterminated; when nothing replaces it, the break before it goes.
         (unterminated? (and line? (= end (point-max)) (not (eqv? (char-before end) #\newline))))
         (start (if (and empty? unterminated? (> beg (point-min)))
                    (- beg (if (and (> (- beg 1) (point-min)) (eqv? (char-before (- beg 1)) #\return)) 2 1))
                    beg))
         (inserted (if (and unterminated? (not empty?)) (evil--without-final-line-break body) body))
         (publish (evil--prepare-delete-yank old (if line? 'line 'char) save)))
    (apply-buffer-edits! (vector (vector start end inserted)) target)
    (publish)
    (evil-exit-visual-state)
    (unless empty?
      (evil--publish-range-markers! start (max start (+ start (string-length inserted) -1))))
    (cond (line?
           (goto-char start)
           (when (and empty? (eobp) (bolp) (not (bobp))) (forward-line -1))
           (evil--put-line-point (if empty? (point) start)))
          (line-register?
           (goto-char start)
           (forward-line 1)
           (evil--put-line-point (point)))
          (else (evil--put-char-point start body)))))

(define (evil--visual-put count register save #!optional indented?)
  "Replace the selection with the text of REGISTER; the replaced text goes to the register SAVE.
INDENTED? gives whole lines the indentation of the selection's first line."
  (let* ((target (capture-buffer-edit-target))
         (row (evil--read-put register #t))
         (rtype (vector-ref row 1))
         (range (evil-visual-range #t))
         (beg (car range)) (end (cadr range)) (type (caddr range))
         (text (if (and indented? (eq? rtype 'line))
                   (evil--reindent-lines (vector-ref row 0) (save-excursion (goto-char beg) (current-indentation)))
                   (vector-ref row 0))))
    (if (or (eq? type 'block) (and (eq? rtype 'block) (not (eq? type 'line))))
        (evil--visual-paste-block beg end type text rtype count target save)
        (evil--visual-put-ordinary beg end type text rtype count target save))))

(define-command (evil-visual-paste count register)
  "Replace the selection with the text of REGISTER, saving the replaced text in the unnamed register (p)."
  (interactive "<c><x>")
  (evil--visual-put count register #f))

(define-command (evil-visual-paste-keep count register)
  "Replace the selection with the text of REGISTER, leaving the registers as they are (P)."
  (interactive "<c><x>")
  (evil--visual-put count register #\_))

(for-each (lambda (command) (put command 'evil-keep-visual-on-error #t))
          '(evil-visual-paste evil-visual-paste-keep evil-paste-after-indented evil-paste-before-indented evil-paste-after-cursor-after evil-paste-before-cursor-after))

(define-command (evil-paste-from-register register)
  "Insert the text of REGISTER (C-r in Insert state)."
  (interactive "c\"")
  (let* ((target (capture-buffer-edit-target))
         (text (vector-ref (evil--read-put register #f) 0))
         (at (point)))
    (unless (string=? text "")
      (apply-buffer-edits! (vector (vector at at text)) target))))

(for-each set-command-cooperative! '(evil-paste-after evil-paste-before evil-paste-after-indented evil-paste-before-indented evil-paste-after-cursor-after evil-paste-before-cursor-after evil-visual-paste evil-visual-paste-keep evil-paste-from-register))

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
                 (let ((row (evil-read-register key 'stored)))
                   (and row (not (string=? (vector-ref row 0) ""))
                        (format #f "~a  \"~a   %.70s"
                                (case (vector-ref row 1) ((line) "l") ((block) "b") (else "c")) key
                                (string-replace (string-replace (vector-ref row 0) "\n" "^J") (string (integer->char 27)) "^[")))))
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
