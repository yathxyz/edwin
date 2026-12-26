;;; Markdown edits over accessible lines; the host supplies lexer facts and editor I/O.

(define md-edit--literal-item (regexp "^(\\s*(?:>\\s*)*)([-*+]|\\d+[.)])\\s+"))
(define md-edit--numbered (regexp "^([0-9]+)"))
(define md-edit--box (regexp "^\\[[ xX-]\\](?:[ \\t]+|$)"))
(define md-edit--literal-box (regexp "^\\[[ xX-]\\]\\s+"))
(define md-edit--nonblank (regexp "\\S"))
(define md-edit--list-box (regexp "^([ \\t]*)(?:[-+*]|\\d+[.)])[ \\t]+(?:(\\[[ xX-]\\])(?:[ \\t]+|$))?"))
(define (md-edit--checked? box) (and (member box '("[x]" "[X]")) #t))
(define md-edit--counter (regexp " \\(\\d+/\\d+\\)(?=[ \\t]*$)"))

(define (md-edit--eol p)
  (let ((end (md-eol p)))
    (if (and (< p end) (eqv? (char-after end) #\newline) (eqv? (char-before end) #\return))
        (- end 1)
        end)))

(define (md-edit--line p) (buffer-substring p (md-edit--eol p)))
(define (md-edit--ordinary? p) (eq? (markdown-line-context p) 'text))

;; The marks of the quote around the line at P with the blank behind them, or "". A fence inside a quote has the
;; marks of its opening line; a > in any other code is text.
(define md-edit--quote (regexp "^\\s*(?:>\\s*)*>[ \\t]?"))
(define md-edit--inner-mark (regexp ">[ \\t]?$"))
(define (md-edit--quote-marks p)
  (let* ((line (md-edit--line p)) (fence (markdown-fence-bounds p))
         (from (cond (fence (md-edit--line (car fence))) ((md-edit--ordinary? p) line) (else "")))
         (marks (regexp-match md-edit--quote from)))
    (if marks (find (lambda (s) (string-prefix? s line)) (list (car marks) (string-trim-right (car marks)) "")) "")))

;; The item at point as #(INDENT MARKER NEXT-MARKER BOX TEXT-START EMPTY?), or #f. BOX is the position of the checkbox,
;; or #f. The marks of a quote around the item belong to INDENT.
(define (md-edit--item literal?)
  (let* ((p (md-bol (point))) (line (md-edit--line p)) (marks (if literal? "" (md-edit--quote-marks p)))
         (item (if literal? (regexp-match md-edit--literal-item line)
                   (and (not (eq? (markdown-line-context p) 'code))
                        (markdown-list-match (substring line (string-length marks)))))))
    (and item
         (let* ((marker (caddr item))
                (body (if literal? (substring line (string-length (car item))) (cadddr item)))
                (box (regexp-match (if literal? md-edit--literal-box md-edit--box) body))
                (text (if box (substring body (string-length (car box))) body))
                (number (regexp-match md-edit--numbered marker))
                (next (if number
                          (format #f "%d~a" (+ (inexact (string->number (cadr number))) 1)
                                  (substring marker (- (string-length marker) 1)))
                          marker)))
           (vector (string-append marks (cadr item)) marker next
                   (and box (+ p (- (string-length line) (string-length body))))
                   (+ p (- (string-length line) (string-length text)))
                   (not (regexp-match md-edit--nonblank text)))))))

;; Break the line at P, behind a > of its MARKS, and go on in the quote with the same indentation.
(define md-edit--blanks (regexp "^[ \\t]*"))
(define (md-edit--quote-line! p marks)
  (let* ((ls (md-bol p)) (line (md-edit--line ls))
         (lead (string-append marks (car (regexp-match md-edit--blanks (substring line (string-length marks))))))
         (text (string-append (%line-terminator) (substring lead 0 (min (string-length lead) (- p ls))))))
    (replace-region p p text)
    (goto-char (+ p (string-length text)))))

(define (md-edit--sibling-prefix item)
  (string-append (vector-ref item 0) (vector-ref item 2) (if (vector-ref item 3) " [ ] " " ")))

(define (markdown-list-continuation . literal)
  "Return #(SIBLING-PREFIX INDENT EMPTY?) at point, or #f. A true argument uses literal Markdown markers even inside a fence."
  (let ((item (md-edit--item (and (pair? literal) (car literal)))))
    (and item (vector (md-edit--sibling-prefix item) (string-length (vector-ref item 0)) (vector-ref item 5)))))

;; Put an empty sibling above ITEM, which keeps its text and its checkbox. Point goes to the new item if ON-NEW?;
;; otherwise, being behind the marker, it stays in the old one.
(define (md-edit--item-before! item on-new?)
  (let* ((indent (vector-ref item 0)) (marker (vector-ref item 1)) (next (vector-ref item 2))
         (from (+ (md-bol (point)) (string-length indent))) (to (+ from (string-length marker)))
         (tail (- (point) to))
         (new (string-append marker (if (vector-ref item 3) " [ ] " " ")))
         (text (string-append new (%line-terminator) indent next)))
    (replace-region from to text)
    (goto-char (+ from (if on-new? (string-length new) (+ (string-length text) tail))))))

;; A blank line does not end a list; text at the left margin does.
(define (md-edit--list-continues? line)
  (or (not (regexp-match md-edit--nonblank line)) (memv (string-ref line 0) '(#\space #\tab))))

(define (md-edit--checkbox-parent p indent)
  (and (> indent 0) (> p (point-min))
       (let* ((prev (md-bol (- p 1))) (line (md-edit--line prev))
              (item (and (not (eq? (markdown-line-context prev) 'code)) (regexp-match md-edit--list-box line))))
         (cond ((and item (< (string-length (cadr item)) indent)) (cons prev (string-length (cadr item))))
               ((or item (md-edit--list-continues? line)) (md-edit--checkbox-parent prev indent))
               (else #f)))))

(define (md-edit--count-children parent indent)
  (let loop ((p (+ 1 (md-eol parent))) (depth +inf.0) (done 0) (total 0))
    (if (>= p (point-max)) (cons done total)
        (let* ((line (md-edit--line p)) (child (regexp-match md-edit--list-box line)) (next (+ 1 (md-eol p))))
          (cond ((not child) (if (md-edit--list-continues? line) (loop next depth done total) (cons done total)))
                (else (let ((n (string-length (cadr child))) (box (caddr child)))
                        (cond ((<= n indent) (cons done total))
                              ((or (> n depth) (eq? (markdown-line-context p) 'code)) (loop next depth done total))
                              (else (loop next n (+ (if (< n depth) 0 done) (if (md-edit--checked? box) 1 0))
                                          (+ (if (< n depth) 0 total) (if box 1 0))))))))))))

(define (md-edit--toggle-checkbox p add?)
  (let ((item (and (md-edit--ordinary? p) (regexp-match md-edit--list-box (md-edit--line p)))))
    (and item (or (caddr item) add?)
         (let* ((box (caddr item)) (prefix (car item))
                (at (+ p (if box (string-index prefix #\[) (string-length prefix))))
                (parent (md-edit--checkbox-parent p (string-length (cadr item)))))
           (replace-region at (+ at (if box 3 0)) (cond ((not box) "[ ] ") ((md-edit--checked? box) "[ ]") (else "[x]")))
           (when parent
             (let* ((pos (car parent)) (counts (md-edit--count-children pos (cdr parent)))
                    (line (md-edit--line pos)) (existing (regexp-match md-edit--counter line))
                    (start (+ pos (if existing (regexp-match-index md-edit--counter line) (string-length (string-trim-right line))))))
               (replace-region start (+ start (if existing (string-length (car existing)) 0))
                               (format #f " (~a/~a)" (car counts) (cdr counts)))))
           #t))))

(define (%markdown-toggle-checkbox . add)
  (md-edit--toggle-checkbox (md-bol (point)) (and (pair? add) (car add))))

(define-command (markdown-toggle-checkbox)
  "Toggle the task-list checkbox at point or on the selected list items."
  (if (and (evil-visual-state?) (mark))
      (let* ((range (evil-visual-range))
             (targets (let loop ((p (md-bol (max (point-min) (car range)))) (acc '()))
                        (if (>= p (min (point-max) (cadr range))) (reverse acc)
                            (loop (+ 1 (md-eol p)) (cons (copy-marker p) acc))))))
        (dynamic-wind (lambda () #f)
            (lambda () (for-each (lambda (m) (md-edit--toggle-checkbox (marker-position m) #t)) targets))
            (lambda () (for-each (lambda (m) (set-marker m #f)) targets))))
      (unless (%markdown-toggle-checkbox #t) (user-error "Not on a Markdown list item")))
  #f)

(define (%markdown-shift-lines dir)
  "Indent or dedent the current list item or every line of the active region by two spaces."
  (let* ((visual (and (evil-visual-state?) (mark)))
         (range (cond (visual (evil-visual-range)) ((and (region-active?) (not (= (point) (mark)))) (list (region-beginning) (region-end))) (else #f)))
         (first (md-bol (if range (max (point-min) (car range)) (point))))
         (last (md-bol (if (and range (> (cadr range) (car range))) (max first (- (min (cadr range) (point-max)) 1)) first))))
    (and (or range (and (not (eq? (markdown-line-context first) 'code)) (markdown-list-match (md-edit--line first))))
         (begin
           (let shift ((p last))
             (if (> dir 0) (when (regexp-match md-edit--nonblank (md-edit--line p)) (replace-region p p "  "))
                 (let ((n (cond ((not (eqv? (char-after p) #\space)) 0) ((eqv? (char-after (+ p 1)) #\space) 2) (else 1))))
                   (unless (zero? n) (delete-region p (+ p n)))))
             (when (> p first) (shift (md-bol (- p 1)))))
           (when range
             (goto-char (evil-first-non-blank-position first))
             (deactivate-mark!))
           #t))))

(defvar markdown-after-todo-state-change-hook '()
  "Procedures called after markdown-todo-cycle changed a task keyword.")
(define md-edit--task-slot (regexp "^(\\s*)((?:[-*+]|\\d+[.)])\\s+(?:\\[[ xX-]\\]\\s+)?|#{1,6}\\s+)?"))

(define (%markdown-todo-cycle back?)
  "Change the current task to the next or previous configured keyword, returning that keyword."
  (let* ((p (md-bol (point))) (line (md-edit--line p))
         (k (string-length (car (regexp-match md-edit--task-slot line))))
         (tail (substring line k))
         (keyword (find (lambda (word)
                          (and (string-prefix? word tail)
                               (or (= (string-length word) (string-length tail))
                                   (memv (string-ref tail (string-length word)) '(#\space #\tab))))) notes-task-keywords))
         (end (if keyword
                  (let scan ((z (+ k (string-length keyword))))
                    (if (and (< z (string-length line)) (eqv? (string-ref line z) #\space)) (scan (+ z 1)) z)) k))
         (order (map (lambda (v) (format #f "~a" v)) markdown-todo-cycle-order))
         (override (and keyword (find (lambda (entry) (and (pair? entry) (string=? (format #f "~a" (car entry)) keyword))) markdown-todo-columns)))
         (column (and keyword (if override (format #f "~a" (cdr override)) (notes-task-keyword-base keyword))))
         (row (and column (member column order))))
    (unless (regexp-match md-edit--nonblank line) (user-error "Not on a task line"))
    (when (null? order) (user-error "markdown-todo-cycle-order is empty"))
    (let* ((n (length order)) (i (if row (- n (length row)) (if back? 0 -1)))
           (next (list-ref order (modulo (+ i (if back? -1 1)) n))))
      (replace-region (+ p k) (+ p end) (string-append next " "))
      (when (< (point) (+ p k)) (goto-char (+ p k)))
      (guard (e (else (message "~a" (error-message e))))
        (run-hooks 'markdown-after-todo-state-change-hook))
      next)))

(define md-edit--link-label-chars (regexp "[\\[\\]\\\\]"))

(define (md-edit--link-arguments)
  (let* ((buffer (current-buffer))
         (range (cond ((and (evil-visual-state?) (mark)) (evil-visual-range))
                      ((region-active?) (list (region-beginning) (region-end)))
                      (else (list (point) (point)))))
         (beg (car range)) (end (cadr range))
         (files (saved-file-names))
         (target (completing-read "Link: " files #f #f #f
                                  '((kind . "markdown-link") (order . ranked) (include-history . #t))))
         (initial (with-current-buffer buffer (buffer-substring beg end)))
         (label (read-minibuffer-string "Description: " initial #f "markdown-link-label")))
    ;; A name from the list is a file's; what is typed may be a URL, or a file and its #heading.
    (if (member target (vector->list files))
        (list (%markdown-encode-link target #t) (if (equal? label "") target label) beg end)
        (list target label beg end))))

(define-command (markdown-insert-link target label #!optional beg end)
  "Insert a Markdown link, replacing the selected text when given."
  (interactive (md-edit--link-arguments))
  (let* ((beg (if (or (not beg) (null? beg)) (point) beg))
         (end (if (or (not end) (null? end)) beg end))
         (text (cond ((or (not label) (equal? label "") (equal? label 0)) target)
                     ((string? label) label)
                     (else (format #f "~a" label))))
         (link (string-append "[" (regexp-replace md-edit--link-label-chars text "\\$&")
                              "](" (%markdown-encode-link target) ")")))
    (when (evil-visual-state?) (evil-exit-visual-state))
    (replace-region beg end link)
    (goto-char (+ (min beg end) (string-length link)))
    (deactivate-mark!)
    #f))

(set-command-cooperative! 'markdown-insert-link)

;; The lexer supplies physical row bounds, delimiter tokens and measured cells.
;; Only a non-delimiter header followed by a matching delimiter starts a table.
;; A column style records a leading colon as 1 and a trailing colon as 2.
(define (md-edit--table-widths rows styles)
  (let* ((n (vector-length styles)) (count (vector-length rows))
         (minimum (vector-map (lambda (style) (case style ((0) 3) ((3) 5) (else 4))) styles)))
    ;; Reduce corresponding columns in batches to bound the number of arguments to max.
    (let scan ((j 0) (widths minimum) (batch '()) (size 0) (previous #f))
      (cond ((= j count) (if (null? batch) widths (apply vector-map max widths batch)))
            ((= size 128) (scan j (apply vector-map max widths batch) '() 0 previous))
            ((= j 1) (scan (+ j 1) widths batch size previous))
            (else (let ((sizes (vector-ref (vector-ref rows j) 2)))
                    (if (eq? sizes previous) (scan (+ j 1) widths batch size previous)
                        (let* ((missing (- n (vector-length sizes)))
                               (complete (if (> missing 0) (vector-append sizes (make-vector missing 0)) sizes)))
                          (scan (+ j 1) widths (cons complete batch) (+ size 1) sizes)))))))))

(define (md-edit--table-ruler prefix styles widths)
  (let row ((i (- (vector-length styles) 1)) (out '()))
    (if (< i 0) (string-append prefix (string-join out " | ") " |")
        (let* ((style (vector-ref styles i)) (left (or (= style 1) (= style 3))) (right (>= style 2))
               (dashes (- (vector-ref widths i) (if left 1 0) (if right 1 0))))
          (row (- i 1) (cons (string-append (if left ":" "") (make-string dashes #\-) (if right ":" "")) out))))))

(define (md-edit--table-data prefix row styles widths)
  (let* ((cells (vector-ref row 1)) (sizes (vector-ref row 2))
         (n (vector-length widths)) (count (vector-length cells)) (common (min n count))
         (trailing (if (= n count) '()
                       (let fill ((i (- (max n count) 1)) (out '()))
                         (if (< i common) out
                             (fill (- i 1) (cons (if (< i count) (vector-ref cells i) (make-string (vector-ref widths i))) out)))))))
    (let cell ((i (- common 1)) (out trailing))
      (if (< i 0) (string-append prefix (string-join out " | ") " |")
          (let ((word (vector-ref cells i)) (pad (- (vector-ref widths i) (vector-ref sizes i))))
            (cell (- i 1)
                  (cons (if (= pad 0) word
                            (case (vector-ref styles i)
                              ((2) (string-append (make-string pad) word))
                              ((3) (let ((before (quotient pad 2)))
                                     (string-append (make-string before) word (make-string (- pad before)))))
                              (else (string-append word (make-string pad)))))
                        out)))))))

(define (md-edit--table-text rows indent ruler)
  (let* ((n (vector-length ruler)) (styles (make-vector n)) (prefix (string-append indent "| ")))
    (do ((i 0 (+ i 1))) ((= i n))
      (let ((word (vector-ref ruler i)))
        (vector-set! styles i (+ (if (string-prefix? ":" word) 1 0) (if (string-suffix? ":" word) 2 0)))))
    (let* ((widths (md-edit--table-widths rows styles))
           (body (map-columns (lambda (row) (md-edit--table-data prefix row styles widths)) (vector-copy rows 2))))
      (string-join (cons (md-edit--table-data prefix (vector-ref rows 0) styles widths)
                         (cons (md-edit--table-ruler prefix styles widths) (vector->list body))) "\n"))))

(define (%markdown-table-align)
  "Align the Markdown table at point, returning #f if there is no table."
  ;; A named command also works on ordinary text, but a code body owns its editing mode.
  (let ((facts (and (or (not (excerpt-buffer?)) (derived-mode-p 'markdown-mode))
                    (markdown-table-rows (point)))))
    (and facts
         (let ((rows (vector-ref facts 4)))
           (and (>= (vector-length rows) 2)
                (let* ((header (vector-ref rows 0)) (ruler (vector-ref rows 1)) (cells (vector-ref ruler 1)))
                  (and (not (vector-ref header 0)) (vector-ref ruler 0)
                       (= (vector-length (vector-ref header 1)) (vector-length cells))
                       (let* ((start (vector-ref facts 0)) (end (vector-ref facts 1))
                              (text (md-edit--table-text rows (vector-ref facts 3) cells)))
                         (unless (string=? text (buffer-substring start end))
                           (let ((column (- (point) (line-beginning-position))))
                             (replace-region start end text)
                             (goto-char start)
                             (forward-line (vector-ref facts 2))
                             (goto-char (min (+ (point) column) (line-end-position)))))
                         #t))))))))

(provide 'markdown-edit)
