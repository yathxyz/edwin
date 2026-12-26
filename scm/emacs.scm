;;; emacs.scm --- the editor prelude, plus plain Emacs commands and keys

;; Edwin is scripted in Scheme: a Lisp-1 with lexical scope, closures and
;; proper tail calls.  Commands are procedures with an interactive spec.
;;
;;   (define-command (name arg ...)
;;     "Docstring."
;;     (interactive "spec")     ; optional; omit it for a command with no arguments
;;     body ...)
;;
;; The spec reads the arguments the way Emacs does: "p" the prefix count,
;; "r" the region, "sPrompt: " a string, "bBuffer: " a buffer name,
;; "fFile: " a file, "kKey: " a key, "C" a command, "a" a procedure,
;; "v" a variable, "x" a Scheme datum.  evil.scm adds <c> <x> <R> <C>
;; and the ex codes.  Several codes are joined with newlines.  A leading
;; * signals an error in a read-only buffer.  The spec may also be an
;; expression that returns the list of arguments.
;;
;; Positions are 1-based like Emacs: (point) (point-min) (point-max).
;; Characters are Scheme chars: (char-after) returns #\a, insert accepts
;; strings and chars.  Keymap entries are symbols, looked up when the key
;; is pressed, so redefining a command takes effect at once.

;;;; The prelude

(define-syntax define-command
  (syntax-rules (interactive :where)
    ((_ (name . args) (interactive spec) (:where w) body ...)
     (begin (define (name . args) body ...) (set-interactive! 'name (lambda () spec)) (set-command-where! 'name w) 'name))
    ((_ (name . args) (interactive) (:where w) body ...)
     (begin (define (name . args) body ...) (set-interactive! 'name "") (set-command-where! 'name w) 'name))
    ((_ (name . args) doc (interactive spec) (:where w) body ...)
     (begin (define (name . args) doc body ...) (set-interactive! 'name (lambda () spec)) (set-command-where! 'name w) 'name))
    ((_ (name . args) doc (interactive) (:where w) body ...)
     (begin (define (name . args) doc body ...) (set-interactive! 'name "") (set-command-where! 'name w) 'name))
    ((_ (name . args) (:where w) body ...)
     (begin (define (name . args) body ...) (set-interactive! 'name "") (set-command-where! 'name w) 'name))
    ((_ (name . args) doc (:where w) body ...)
     (begin (define (name . args) doc body ...) (set-interactive! 'name "") (set-command-where! 'name w) 'name))
    ((_ (name . args) (interactive spec) body ...)
     (begin (define (name . args) body ...) (set-interactive! 'name (lambda () spec)) 'name))
    ((_ (name . args) (interactive) body ...)
     (begin (define (name . args) body ...) (set-interactive! 'name "") 'name))
    ((_ (name . args) doc (interactive spec) body ...)
     (begin (define (name . args) doc body ...) (set-interactive! 'name (lambda () spec)) 'name))
    ((_ (name . args) doc (interactive) body ...)
     (begin (define (name . args) doc body ...) (set-interactive! 'name "") 'name))
    ((_ (name . args) body ...)
     (begin (define (name . args) body ...) (set-interactive! 'name "") 'name))))

(define-syntax save-excursion
  (syntax-rules () ((_ body ...) (%save-excursion (lambda () body ...)))))

(define-syntax with-current-buffer
  (syntax-rules () ((_ buffer body ...) (%with-current-buffer buffer (lambda () body ...)))))

(define-syntax with-inhibit-read-only
  (syntax-rules () ((_ body ...) (parameterize ((inhibit-read-only #t)) body ...))))

(define (add-hook! hook f . append?)
  "Add procedure F to the list held by the variable named HOOK."
  (%add-hook hook f (and (pair? append?) (car append?))))

(define (remove-hook! hook f)
  "Remove F from the hook named HOOK."
  (%remove-hook hook f))

(define (run-hooks . hooks)
  "Call every procedure in each HOOK."
  (for-each %run-hook hooks))

(define (region-beginning-or-point) (if (region-active?) (region-beginning) (point)))

;;;; Small helpers

(define (word-char? c)
  "#t if the character C is part of a word."
  (and (char? c) (or (char-alphabetic? c) (char-numeric? c) (char=? c #\_))))

(define (lisp-buffer?)
  "#t if the current buffer holds Lisp code (Scheme, Emacs Lisp, Common Lisp or Clojure: lisp-dialect), the
minibuffer aside."
  (and (lisp-dialect) (not (eq? (major-mode) 'minibuffer-mode))))

(define (region-or-line)
  "The active region, or the current line, as two values."
  (if (region-active?)
      (values (region-beginning) (region-end))
      (values (line-beginning-position) (min (point-max) (+ 1 (line-end-position))))))

;;;; Mark and point

(define (mark--checked-position pos)
  (unless pos (user-error "No mark set in this buffer"))
  (unless (= pos (grapheme-start-position pos))
    (user-error "The marked position splits a grapheme"))
  pos)

;; Language settings can be shared by two focused views of the same fence;
;; mark history, like the mark itself, belongs to the actual buffer object.
(defvar mark--rings (make-weak-hash-table))
(define (mark-ring) (hash-table-ref/default mark--rings (current-buffer) '()))

(define (push-mark #!optional pos nomsg activate)
  "Push the old mark and set the mark at POS (default point)."
  (let ((old (%push-mark! pos nomsg activate)))
    (when old
      (let ((ring (cons old (mark-ring))))
        (when (> (length ring) 16)
          (let ((tail (list-tail ring 15)))
            (set-marker (cadr tail) #f)
            (set-cdr! tail '())))
        (hash-table-set! mark--rings (current-buffer) ring)))
    #f))

(define (pop-mark)
  "Rotate the mark ring, installing the next older mark without activating it."
  (let ((ring (mark-ring)))
    (when (pair? ring)
      (let ((old (and (mark) (copy-marker (mark-marker)))) (next (car ring)))
        (set-marker (mark-marker) next)
        (set-marker next #f)
        (hash-table-set! mark--rings (current-buffer) (if old (append (cdr ring) (list old)) (cdr ring))))))
  (deactivate-mark!))

(define-command (set-mark-command #!optional arg)
  "Activate the mark at point; repeat to deactivate. With C-u visit the current mark and pop the ring."
  (interactive "P")
  (cond (arg (goto-char (mark--checked-position (mark))) (pop-mark))
        ((and (eq? last-command 'set-mark-command) (mark-active?) (= (point) (mark)))
         (deactivate-mark!))
        (else (push-mark (mark--checked-position (point)) #f #t))))

(define-command (exchange-point-and-mark)
  "Put the mark where point is and point where the mark was."
  (let ((dest (mark--checked-position (mark))))
    (set-mark (mark--checked-position (point)))
    (goto-char dest)
    #f))

;;;; Words

(define (text--high-surrogate? c) (and c (<= #xd800 (char->integer c) #xdbff)))
(define (text--low-surrogate? c) (and c (<= #xdc00 (char->integer c) #xdfff)))

(define (text--content-end e)
  (if (and (eqv? (char-after e) #\newline) (eqv? (char-before e) #\return)) (- e 1) e))

(define (word--position p n #!optional exact?)
  (let* ((forward? (positive? n)) (limit (if forward? (point-max) (point-min)))
         (step (if forward? 1 -1)))
    ;; An attached accent belongs to its letter; an isolated accent isn't a word.
    (define (skip p word?)
      (if (= p limit) p
          (let* ((next (or (grapheme-offset-position p step limit #t)
                           (user-error "The accessible range splits a grapheme")))
                 (at (if forward? p next)))
            (if (eq? word? (word-char? (char-after at))) (skip next word?) p))))
    (let loop ((p p) (left (abs n)))
      (if (zero? left) p
          (let ((start (skip p #f)))
            (if (= start limit) (and (not exact?) limit)
                (loop (skip start #t) (- left 1))))))))

(define-command (forward-word #!optional n)
  "Move point forward N words, or backward if N is negative."
  (interactive "^p")
  (goto-char (word--position (point) (or n 1)))
  #f)

(define-command (backward-word #!optional n)
  "Move point backward N words."
  (interactive "^p")
  (goto-char (word--position (point) (- (or n 1))))
  #f)

(define-command (kill-word n)
  "Kill text from point to the end of the Nth word."
  (interactive "*p")
  (kill-region (point) (begin (forward-word n) (point))))

(define-command (backward-kill-word n)
  "Kill text from point back to the start of the Nth word."
  (interactive "*p")
  (kill-word (- n)))

(define (case--common-length limit equal-edge?)
  (let loop ((lo 0) (hi limit))
    (if (= lo hi) lo
        (let ((n (quotient (+ lo hi 1) 2)))
          (if (equal-edge? n) (loop n hi) (loop lo (- n 1)))))))

(define (case--slice-edge text index)
  (if (and (> index 0) (< index (string-length text))
           (text--high-surrogate? (string-ref text (- index 1)))
           (text--low-surrogate? (string-ref text index)))
      (- index 1) index))

(define (text--same-length-edits beg end text)
  "Edits that put TEXT in place of the text from BEG to END, as long as it, parted at Evil's marks so that each stays there.
The line breaks stay too: a line that keeps its breaks is still the line that :g or :norm is to visit."
  (let ((old (buffer-substring beg end)))
    (let loop ((from beg) (cuts (sort (filter (lambda (p) (and (< beg p end) (every (lambda (s) (= (case--slice-edge s (- p beg)) (- p beg))) (list old text)))) (map cadr (evil--marks))) <)) (edits '()))
      (let ((i (- from beg)))
        (cond ((= from end) (reverse edits))
              ((and (pair? cuts) (<= (car cuts) from)) (loop from (cdr cuts) edits))
              ((and (memv (string-ref old i) '(#\newline #\return)) (eqv? (string-ref old i) (string-ref text i)))
               (loop (+ from 1) cuts edits))
              (else
               (let* ((newline (string-search-forward "\n" old i))
                      (line-end (cond ((not newline) end)
                                      ((and (> newline i) (eqv? (string-ref old (- newline 1)) #\return)) (+ beg newline -1))
                                      (else (+ beg newline))))
                      (to (min (max line-end (+ from 1)) (if (pair? cuts) (car cuts) end))))
                 (loop to cuts (cons (vector from to (substring text i (- to beg))) edits)))))))))

(define (text--same-breaks? a b)
  (define (cr? text i) (and (> i 0) (eqv? (string-ref text (- i 1)) #\return)))
  (let loop ((i 0))
    (let ((x (string-search-forward "\n" a i)))
      (and (eqv? x (string-search-forward "\n" b i)) (or (not x) (and (eq? (cr? a x) (cr? b x)) (loop (+ x 1))))))))

(define (text--replacement-edits beg end text)
  "Edits that put TEXT in place of the text from BEG to END: line by line when it has as many, as ß grows to SS."
  (define (cr? line) (string-suffix? "\r" line))
  (let ((old (buffer-substring beg end)))
    (if (and (= (string-length text) (- end beg)) (text--same-breaks? old text)) (text--same-length-edits beg end text)
        (let ((old (string-split old "\n")) (new (string-split text "\n")))
          (if (or (null? (cdr old)) (not (= (length old) (length new))) (not (every (lambda (a b) (eq? (cr? a) (cr? b))) old new)))
              (list (vector beg end text))
              (let loop ((beg beg) (old old) (new new) (edits '()))
                (if (null? old) (apply append (reverse edits))
                    (let* ((to (car new)) (end (+ beg (string-length (car old)))) (cr (if (cr? to) 1 0)))
                      (loop (+ end 1) (cdr old) (cdr new)
                            (if (string=? (car old) to) edits
                                (cons (text--replacement-edits beg (- end cr) (substring to 0 (- (string-length to) cr))) edits)))))))))))

(define (case--region start end convert #!optional place)
  (call-with-checked-text-write
   (lambda ()
     (let* ((target (capture-buffer-edit-target)) (old (buffer-substring start end))
            (new (convert old))
            (beg (min (if (marker? start) (marker-position start) (truncate start))
                      (if (marker? end) (marker-position end) (truncate end))))
            (old-len (string-length old)) (new-len (string-length new)))
       (check-edit-line-range! beg (+ beg old-len) #t)
       (if (string=? old new)
           (when place (goto-char (grapheme-start-position place)))
           ;; Keep the unchanged edges, but never leave half a scalar behind.
           (let* ((common (min old-len new-len))
                  (pre (case--slice-edge old
                                         (case--common-length common (lambda (n) (string-prefix? (substring old 0 n) new)))))
                  (suffix (case--common-length (- common pre) (lambda (n) (string-suffix? (substring old (- old-len n)) new))))
                  (stop (- old-len suffix))
                  (suf (if (= (case--slice-edge old stop) stop) suffix (- suffix 1)))
                  (mapped (and place (if (>= place (+ beg old-len)) (+ place (- new-len old-len)) place))))
             (apply-buffer-edits!
              (list->vector (text--replacement-edits (+ beg pre) (+ beg (- old-len suf)) (substring new pre (- new-len suf))))
              target (lambda () (goto-char (grapheme-start-position (or mapped (point)))))))))))
  #f)

(define (case--word n convert)
  (let* ((p (point)) (end (word--position p n)))
    (case--region p end convert (if (negative? n) p end))))

(define-command (upcase-region start end)
  "Convert the region to upper case."
  (interactive "*r")
  (case--region start end string-upcase))

(define-command (downcase-region start end)
  "Convert the region to lower case."
  (interactive "*r")
  (case--region start end string-downcase))

(define-command (capitalize-region start end)
  "Capitalize the words in the region."
  (interactive "*r")
  (case--region start end string-titlecase))

(define-command (upcase-word n)
  "Convert the next N words to upper case."
  (interactive "*p")
  (case--word n string-upcase))

(define-command (downcase-word n)
  "Convert the next N words to lower case."
  (interactive "*p")
  (case--word n string-downcase))

(define-command (capitalize-word n)
  "Capitalize the next N words."
  (interactive "*p")
  (case--word n string-titlecase))

;;;; Indentation

(define (indent--range beg end)
  ;; Check marker ownership before converting either endpoint.
  (line-number-at-pos beg)
  (line-number-at-pos end)
  (let* ((a (if (marker? beg) (marker-position beg) (truncate beg)))
         (z (if (marker? end) (marker-position end) (truncate end)))
         (lo (min a z)) (last (max lo (- (max a z) 1))))
    (check-edit-line-range! lo last)
    (save-excursion
      (goto-char lo)
      (let ((s (%physical-line-start)))
        (cons (if (< s (point-min)) (+ (line-end-position) 1) s) last)))))

(define (indent--by-mode beg end)
  (call-with-checked-text-write
   (lambda ()
     (let* ((target (capture-buffer-edit-target)) (p (point))
            (range (indent--range beg end)) (a (car range)) (z (cdr range))
            (lisp? (lisp-buffer?))
            (rows (syntax-indentation (min a z) (min (point-max) (+ z 1)) (if lisp? 'lisp 'tree))))
       (unless rows (user-error "No indentation rules for ~a" (major-mode)))
       (cond
        ((> a z) #f) ; the only row's margin was outside the restriction
        (lisp? (apply-buffer-edits! rows target))
        (else
         (let loop ((i 0) (delta 0) (point #f) (edits '()))
           (if (= i (vector-length rows))
               (apply-buffer-edits! (list->vector (reverse edits)) target
                                    (and point (lambda () (goto-char point))))
               (let* ((row (vector-ref rows i)) (s (vector-ref row 0)) (e (vector-ref row 1))
                      (text (vector-ref row 2)) (len (string-length text)))
                 (loop (+ i 1) (+ delta (- len (- e s)))
                       (if (<= s p e) (+ s delta len) point)
                       (if (string=? text (buffer-substring s e)) edits (cons row edits))))))))))))

;; Physical tabs occupy cells up to the next multiple of eight, independently
;; of tab-width (the interval used by the soft TAB command).
(define (indent--padding from to)
  (let ((tabs (if indent-tabs-mode (- (quotient to 8) (quotient from 8)) 0)))
    (if (zero? tabs) (make-string (- to from) #\space)
        (string-append (make-string tabs #\tab) (make-string (modulo to 8) #\space)))))

;; Shift the whitespace at P, never taking cells before the requested EDGE
;; (which can land inside a tab). The caller preserves point over the scan.
(define (indent--margin p end columns absolute? edge)
  (and (< p end) (or absolute? (not (zero? columns)))
       (let ((start (displayed-column-at p)))
         (skip-chars-forward " \t" end)
         (let* ((q (point))
                (old (if (= p q) start (vector-ref (scan-display-column p q start +inf.0) 1)))
                (floor (if edge (max start (min edge old)) start))
                (to (if absolute? (+ start columns) (max floor (+ old columns)))))
           (and (or absolute? (not (= old to)))
                (let ((text (indent--padding start to)))
                  (and (or (not (= old to)) (not (string=? text (buffer-substring p q))))
                       (vector p q text))))))))

(define (indent--shift beg end columns absolute?)
  (call-with-checked-text-write
   (lambda ()
     (let ((target (capture-buffer-edit-target)) (range (indent--range beg end)))
       (apply-buffer-edits!
        (save-excursion
          (let loop ((p (car range)) (plan '()))
            (if (> p (cdr range)) (list->vector (reverse plan))
                (begin
                  (goto-char p)
                  (let* ((line-end (line-end-position))
                         (e (min (point-max) (text--content-end line-end)))
                         (row (indent--margin p e columns absolute? #f)))
                    (loop (+ line-end 1) (if row (cons row plan) plan)))))))
        target)))))

(define-command (indent-region beg end #!optional column)
  "Indent the region by its mode's rules, or to an absolute COLUMN with a prefix."
  (interactive "*r\nP")
  (if column
      (let ((col (if (vector? column) (prefix-numeric-value column) column)))
        (unless (and (exact-integer? col) (>= col 0)) (user-error "Expected a non-negative indentation column"))
        (indent--shift beg end col #t))
      (indent--by-mode beg end))
  (deactivate-mark!))

(define-command (indent-rigidly beg end columns)
  "Shift the lines in the region by COLUMNS, negative to remove indentation."
  (interactive "*r\np")
  (indent--shift beg end columns #f))

(define-command (dedent-region beg end columns)
  "Remove COLUMNS of leading indentation from the lines in the region."
  (interactive "*r\np")
  (indent-rigidly beg end (- (abs columns))))

;;;; Paragraphs

(defvar fill-column 70 "Column at which to wrap paragraphs or auto-fill.")
(defvar fill-prefix #f "An explicit leader repeated when filling lines that start with it.")
(defvar sentence-end-double-space #t "Preserve two spaces after sentence punctuation when filling.")

(define-minor-mode auto-fill-mode
  "Toggle wrapping as you type past fill-column (SPC y a). The state is auto-fill-enabled."
  :pretty "Auto fill" :lighter " Fill")

(define (fill--column)
  (let ((n (if (string? fill-column) (string->number fill-column) fill-column)))
    (if (and (real? n) (not (nan? n)) (not (zero? n))) n 70)))

(define (fill--typed-space spaces)
  (and auto-fill-enabled
       (let* ((p (point)) (start (max (point-min) (line-beginning-position)))
              (text (buffer-substring start p)))
         (and (> (display-string-column spaces (display-string-column text)) (fill--column))
              (let ((row (fill--line start text (fill--rules) #t)))
                (and row
                     (let* ((body (+ start (string-length (vector-ref row 2))))
                            (break (save-excursion
                                     (skip-chars-backward " \t" body)
                                     (skip-chars-backward "^ \t" body)
                                     (let ((end (point)))
                                       (skip-chars-backward " \t" body)
                                       (and (> (point) body) (cons (point) end))))))
                       (and break
                            (begin
                              (call-with-checked-text-write
                               (lambda ()
                                 (check-edit-line-range! p p)
                                 (apply-buffer-edits!
                                  (vector (vector (car break) (cdr break)
                                                  (string-append (%line-terminator p) (vector-ref row 3)))
                                          (vector p p spaces))
                                  (capture-buffer-edit-target))))
                              #t)))))))))

(unless self-insert-handlers (set! self-insert-handlers (make-string-hash-table)))
(defvar fill--installed-space-handler #f)
(let ((previous (hash-table-ref/default self-insert-handlers " " #f)))
  (unless (and previous (eq? previous fill--installed-space-handler))
    (set! fill--installed-space-handler
          (lambda (spaces) (or (fill--typed-space spaces) (and previous (previous spaces)))))
    (hash-table-set! self-insert-handlers " " fill--installed-space-handler)))

(define fill--prose-leader (regexp "^([ \t]*)(;+|#+|//+|>+)?[ \t]*"))
(define fill--item (regexp "^(?:[-+*]|[0-9]+[.)])(?:[ \t]+|$)"))
(define fill--spaces (regexp "(\\s+)"))
(define fill--newline (regexp "(\\r?\\n)"))
(define fill--sentence-end (regexp "[.!?][\"')\\]]*$"))

(define (fill--rules)
  ;; In prose the conventional punctuation is literal. In a language mode
  ;; it must also be that mode's line opener, in an actual comment.
  (and (or (lisp-buffer?) (derived-mode-p 'prog-mode))
       (let* ((syntax (comment-syntax)) (open (car syntax)))
         (cons (regexp (string-append "^([ \t]*)(" (if open (comment--opener-re open) "(?!)") ")?[ \t]*"))
               syntax))))

(define (fill--line start text rules typed?)
  ;; A row records its source position, bytes, first and continuation leaders.
  ;; A separator (including a bare comment opener or list marker) has no row.
  (let* ((m (regexp-match (if rules (car rules) fill--prose-leader) text))
         (base (car m)) (marker (caddr m))
         (rest (substring text (string-length base)))
         (list-marker (regexp-match fill--item rest))
         (configured (and (string? fill-prefix) (not (string-null? fill-prefix))
                          (not (string-contains fill-prefix "\n")) (not (string-contains fill-prefix "\r"))
                          fill-prefix))
         (explicit? (and configured (not list-marker) (string-prefix? configured text)
                         (or (not marker) (string-prefix? (string-trim-right base) configured))))
         (prefix (if explicit? configured base))
         (tail (if explicit? (substring text (string-length prefix)) rest))
         (item (or list-marker (and explicit? (regexp-match fill--item tail))))
         (leader (if item (string-append prefix (car item)) prefix)))
    (and (not (string-null? (string-trim (if item (substring tail (string-length (car item))) tail))))
         (not (markdown-verbatim-line? start))
         (not (and configured (string=? (string-trim-right text) (string-trim-right configured))))
         (or (not rules)
             (let ((kind (syntax-text-class-at (+ start (string-length (cadr m))))))
               (if marker
                   (and (eq? kind 'comment)
                        (not (and (cadddr rules) (string-contains text (cadddr rules)))))
                   (and (not typed?) (eq? kind 'code)
                        ;; An inline opener or block delimiter must not move
                        ;; to another row or swallow the following code.
                        (not (any (lambda (delim) (and delim (string-contains text delim))) (cdr rules)))))))
         (vector start text leader
                 (cond (item (string-append prefix
                                            (make-string (- (display-string-column leader)
                                                            (display-string-column prefix)) #\space)))
                       ;; A prose paragraph may have an unprefixed first row
                       ;; and an explicit hanging prefix. Never introduce a
                       ;; comment or list marker this way.
                       ((and configured (not explicit?) (not rules) (not marker)
                             (not (caddr (regexp-match fill--prose-leader configured)))
                             (not (regexp-match fill--item (string-trim configured)))) configured)
                       (else leader))))))

(define (fill--continues? left right)
  (and left right (string=? (vector-ref left 3) (vector-ref right 2))))

(define (fill--region-groups beg end)
  (unless (= beg end) (check-edit-line-range! beg (- end 1)))
  (let ((rules (fill--rules)))
    (let loop ((lines (regexp-split fill--newline (buffer-substring beg end)))
               (at beg) (group '()) (groups '()))
      (let* ((text (car lines)) (row (fill--line at text rules #f))
             (join? (and (pair? group) (fill--continues? (car group) row)))
             (groups (if (or join? (null? group)) groups (cons (reverse group) groups)))
             (group (cond (join? (cons row group)) (row (list row)) (else '()))))
        (if (null? (cdr lines)) (reverse (if (null? group) groups (cons (reverse group) groups)))
            (loop (cddr lines) (+ at (string-length text) (string-length (cadr lines))) group groups))))))

(define (fill--paragraph-rows)
  (let ((lo (point-min)) (hi (point-max)) (rules (fill--rules)))
    (define (row)
      (let ((s (max lo (line-beginning-position)))
            (e (min hi (text--content-end (line-end-position)))))
        (fill--line s (buffer-substring s e) rules #f)))
    (save-excursion
      (let ((here (row)) (p (point)))
        (and here
             (let above ((rows (list here)))
               (let ((prev (and (> (vector-ref (car rows) 0) lo)
                                (begin (goto-char (- (vector-ref (car rows) 0) 1)) (row)))))
                 (if (fill--continues? prev (car rows)) (above (cons prev rows))
                     (begin
                       (goto-char p)
                       (let below ((last here) (rest '()))
                         (let* ((e (line-end-position))
                                (next (and (< e hi) (begin (goto-char (+ e 1)) (row)))))
                           (if (fill--continues? last next) (below next (cons next rest))
                               (append rows (reverse rest))))))))))))))

(define (fill--wrap rows width newline point)
  ;; While emitting each unchanged word, translate an interior point by its
  ;; offset in that word rather than its old offset in the paragraph.
  (let* ((row (car rows)) (start (vector-ref row 0)) (leader (vector-ref row 2))
         (continuation (vector-ref row 3)) (line-break (string-append newline continuation))
         (margin (display-string-column continuation))
         (initial (save-excursion
                    (goto-char start)
                    (let ((bol (max (point-min) (line-beginning-position))))
                      (if (= bol start) 0 (display-string-column (buffer-substring bol start))))))
         (column (display-string-column leader initial))
         (used (string-length leader)) (parts (list leader)) (previous #f)
         (mapped (and (<= start point (+ start used)) (- point start))))
    (for-each
     (lambda (row)
       (let* ((prefix (string-length (vector-ref row 2)))
              (at (+ (vector-ref row 0) prefix))
              (body (substring (vector-ref row 1) prefix)))
         (let loop ((tokens (regexp-split fill--spaces body)) (at at) (gap "\n"))
           (let* ((word (car tokens)) (length (string-length word)))
             (unless (zero? length)
               (let* ((sep (cond ((not previous) "")
                                 ((and sentence-end-double-space
                                       (or (> (string-length gap) 1) (string=? gap "\n"))
                                       (regexp-match fill--sentence-end previous)) "  ")
                                 (else " ")))
                      (cells (display-string-column word))
                      (next (+ column (string-length sep) cells))
                      (wrap? (and previous (> next width)))
                      (before (if wrap? line-break sep))
                      (offset (+ used (string-length before))))
                 (when (and (not mapped) (<= start point (+ at length)))
                   (set! mapped (+ offset (max 0 (- point at)))))
                 (set! parts (cons word (cons before parts)))
                 (set! used (+ offset length))
                 (set! column (if wrap? (+ margin cells) next))
                 (set! previous word)))
             (when (pair? (cdr tokens))
               (let ((gap (cadr tokens)))
                 (loop (cddr tokens) (+ at length (string-length gap)) gap)))))))
     rows)
    (cons (string-join (reverse parts) "") (or mapped used))))

(define (fill--apply groups target p)
  (let ((width (fill--column)))
    (let loop ((groups groups) (plan '()) (delta 0) (point p))
      (if (null? groups)
          (let ((place (lambda () (goto-char (grapheme-start-position point)))))
            (if (null? plan) (place)
                (apply-buffer-edits! (list->vector (reverse plan)) target place)))
          (let* ((rows (car groups)) (a (vector-ref (car rows) 0))
                 (last (car (last-pair rows))) (z (+ (vector-ref last 0) (string-length (vector-ref last 1))))
                 (result (fill--wrap rows width (%line-terminator a) p))
                 (text (car result))
                 (change (- (string-length text) (- z a))))
            (if (and (zero? change) (string=? (buffer-substring a z) text))
                (loop (cdr groups) plan delta point)
                (loop (cdr groups) (cons (vector a z text) plan) (+ delta change)
                      (cond ((>= p z) (+ point change)) ((>= p a) (+ a delta (cdr result))) (else point)))))))))

(define-command (fill-region beg end)
  "Wrap paragraphs in the region to fill-column, preserving separators, comment and list leaders."
  (interactive "*r")
  (call-with-checked-text-write
   (lambda ()
     (line-number-at-pos beg)
     (line-number-at-pos end)
     (let* ((target (capture-buffer-edit-target)) (p (point))
            (a (if (marker? beg) (marker-position beg) (truncate beg)))
            (z (if (marker? end) (marker-position end) (truncate end)))
            (groups (fill--region-groups (min a z) (max a z))))
       (fill--apply groups target p))))
  #f)

(define-command (fill-paragraph)
  "Re-wrap the accessible paragraph at point to fill-column (SPC y w)."
  (interactive "*")
  (call-with-checked-text-write
   (lambda ()
     (let ((target (capture-buffer-edit-target)) (rows (fill--paragraph-rows)))
       (when rows
         (let* ((final (car (last-pair rows))) (end (+ (vector-ref final 0) (string-length (vector-ref final 1)))))
           (check-edit-line-range! (vector-ref (car rows) 0) (- end 1))
           (fill--apply (list rows) target (point)))))))
  #f)

;;;; Lines and editing

(define-command (newline #!optional n)
  "Insert N newlines.  In Scheme buffers, indent the new line, and inside a ; comment go on with it; where the
buffer's grammar has indent rules, indent it by the tree."
  (interactive "*p")
  (let ((prefix (lisp-newline-prefix)))
    (%insert-line-break (or n 1))
    (insert prefix))
  (if (lisp-buffer?) (lisp-indent-line) (syntax-indent-line #t)))

(define-command (open-line n)
  "Insert N newlines after point without moving point."
  (interactive "*p")
  (%insert-line-break n #t))

(define-command (delete-backward-char n)
  "Delete the active region, or the N characters before point.
Between an empty pair of brackets or quotes, delete both.  In a Lisp
buffer a bracket takes its list and a quote its string, and the brackets
stay balanced (electric-pair-delete)."
  (interactive "*p")
  (cond ((region-active?) (delete-region (region-beginning) (region-end)))
        ((electric-pair-delete n) #t)
        (else (delete-char (- n)))))

(define-command (delete-forward-char n)
  "Delete the active region, or the N characters after point.  In a Lisp
buffer a bracket takes its list and a quote its string, a closing bracket
or quote from inside moves point to the start of its list or string and
deletes nothing, and the brackets stay balanced (electric-pair-delete)."
  (interactive "*p")
  (cond ((region-active?) (delete-region (region-beginning) (region-end)))
        ((electric-pair-delete n #t) #t)
        (else (delete-char n))))

;; Keep the separator at its original logical place and validate both
;; replacements before changing either.
(define (transpose--exchange a b s e p #!optional lines?)
  (unless (<= a b s e) (user-error "The ranges to transpose overlap"))
  (if lines? (check-edit-line-range! a (max a (- e 1))) (check-edit-line-range! a e #t))
  (let* ((target (capture-buffer-edit-target))
         (left (buffer-substring a b)) (right (buffer-substring s e)))
    (apply-buffer-edits! (if (string=? left right) '#()
                             (vector (vector a b right) (vector s e left)))
                         target (lambda () (goto-char (grapheme-start-position p))))))

(define (transpose--mark)
  (or (mark) (user-error "Set the mark to choose the other item")))

(define (transpose--units p n bound)
  (or (grapheme-offset-position p n bound #t) (user-error "Not enough accessible characters to transpose")))

(define-command (transpose-chars n)
  "Move the character before point across N characters (default one).
On a line end with N=1 swap the two before it. With zero, swap the characters at point and mark."
  (interactive "*p")
  (call-with-checked-text-write
   (lambda ()
     (let* ((p (grapheme-start-position (point))) (lo (point-min)) (hi (point-max)))
       (if (zero? n)
           (let* ((m (grapheme-start-position (transpose--mark))) (start (min p m)) (next (max p m)))
             (unless (= start next)
               (transpose--exchange start (transpose--units start 1 hi) next (transpose--units next 1 hi) p)))
           (let* ((at-end? (and (= n 1) (= p (min hi (text--content-end (line-end-position))))))
                  (b (if at-end? (transpose--units p -1 lo) p))
                  (a (transpose--units b -1 lo)))
             (if (positive? n)
                 (let ((end (transpose--units b n hi))) (transpose--exchange a b b end end))
                 (let ((start (transpose--units a n lo))) (transpose--exchange start a a b start)))))))))

(define (transpose--word-position p n)
  (or (word--position p n #t) (user-error "Not enough accessible words to transpose")))

(define (transpose--word p)
  (let ((a (transpose--word-position p -1)))
    (cons a (transpose--word-position a 1))))

(define-command (transpose-words n)
  "Drag the word preceding point across N words, keeping the separator.
With zero, exchange the words preceding point and mark."
  (interactive "*p")
  (call-with-checked-text-write
   (lambda ()
     (let* ((p (point)) (word (transpose--word p)) (a (car word)) (b (cdr word)))
       (cond ((zero? n)
              (let* ((other (transpose--word (transpose--mark)))
                     (left (if (< a (car other)) word other)) (right (if (eq? left word) other word)))
                (unless (= (car left) (car right))
                  (transpose--exchange (car left) (cdr left) (car right) (cdr right) p))))
             ((positive? n)
              (let* ((first (transpose--word-position b 1)) (next (transpose--word-position first -1))
                     (end (if (= n 1) first (transpose--word-position first (- n 1)))))
                (transpose--exchange a b next end end)))
             (else
              (let* ((previous (transpose--word-position a -1)) (end (transpose--word-position previous 1))
                     (start (if (= n -1) previous (transpose--word-position previous (+ n 1)))))
                (transpose--exchange start end a b start))))))))

(define (transpose--line p offset)
  (save-excursion
    (goto-char p)
    (unless (zero? (forward-line offset)) (user-error "Not enough accessible lines to transpose"))
    (let ((a (%physical-line-start)) (b (%physical-line-end)))
      (unless (<= (point-min) a b (point-max)) (user-error "Line crosses the accessible range"))
      (cons a (text--content-end b)))))

(define-command (transpose-lines n)
  "Move the line before point across N lines, keeping their line endings.
With a negative N move the current line backward; with zero exchange the lines at point and mark."
  (interactive "*p")
  (call-with-checked-text-write
   (lambda ()
     (let ((p (point)))
       (cond ((zero? n)
              (let* ((m (transpose--mark)) (left (transpose--line (min p m) 0)) (right (transpose--line (max p m) 0)))
                (unless (= (car left) (car right))
                  (transpose--exchange (car left) (cdr left) (car right) (cdr right) p #t))))
             ((positive? n)
              (let* ((left (transpose--line p -1)) (right (transpose--line p 0))
                     (end (cdr (transpose--line p (- n 1)))))
                (transpose--exchange (car left) (cdr left) (car right) end
                                     (grapheme-offset-position end 1 (point-max)) #t)))
             (else
              (let ((start (car (transpose--line p n))) (end (cdr (transpose--line p -1)))
                    (right (transpose--line p 0)))
                (transpose--exchange start end (car right) (cdr right) start #t))))))))

(define-command (back-to-indentation)
  "Move point to the first non-blank character on this line."
  (interactive "^")
  (beginning-of-line)
  (skip-chars-forward " \t"))

(define-command (delete-horizontal-space)
  "Delete all spaces and tabs around point."
  (interactive "*")
  (skip-chars-backward " \t")
  (delete-region (point) (begin (skip-chars-forward " \t") (point))))

(define-command (just-one-space)
  "Replace the spaces and tabs around point with a single space."
  (interactive "*")
  (delete-horizontal-space)
  (insert " "))

;;;; Comment syntax per mode

(define comment-syntaxes '()
  "Each mode's comment syntax, newest first: (MODE LINE BLOCK-START BLOCK-END), #f where the mode has none.")

(define (set-comment-syntax! mode line . block)
  "Declare MODE's comments: LINE starts a line comment (\";;\", \"#\"), and BLOCK, when given, is the two
strings that open and close a block comment (\"/*\" \"*/\"). LINE is #f for a mode with block comments only.
Every string must be non-empty. A mode with no declaration of its own takes the nearest one of the modes it
derives from."
  (unless (or line (pair? block))
    (error "set-comment-syntax!: neither a line comment nor both block delimiters for" mode))
  (unless (or (not line) (comment--delimiter? line))
    (error "set-comment-syntax!: the line comment is neither #f nor a non-empty string for" mode line))
  (unless (or (null? block)
              (and (= (length block) 2) (comment--delimiter? (car block)) (comment--delimiter? (cadr block))))
    (error "set-comment-syntax!: a block comment needs two non-empty strings for" mode block))
  (let ((open (and (pair? block) (car block)))
        (close (and (pair? block) (cadr block))))
    (set! comment-syntaxes (cons (list mode line open close) comment-syntaxes))))

(define (comment--delimiter? s)
  "Whether S can delimit a comment: a non-empty string."
  (and (string? s) (> (string-length s) 0)))

(define (comment-syntax)
  "The current mode's comment syntax, inherited through its parents. A fence without a language mode
uses the source mode's delimiters; other undeclared modes fall back to fundamental-mode."
  (let* ((mode (major-mode))
         (source (and (eq? mode 'fundamental-mode) (excerpt-source-buffer))))
    (let loop ((modes (derived-mode-all-parents (if source (major-mode source) mode))))
      (cond ((null? modes) (cdr (assq 'fundamental-mode comment-syntaxes)))
            ((assq (car modes) comment-syntaxes) => cdr)
            (else (loop (cdr modes)))))))

(define (comment-delimiters)
  "The strings the comment commands put around a line, (OPEN . CLOSE): the line comment's start and \"\",
or a block comment's two delimiters in a mode with no line comment."
  (let ((s (comment-syntax)))
    (if (car s) (cons (car s) "") (cons (cadr s) (caddr s)))))

(define (comment--opener-re open)
  "A regexp for OPEN: when OPEN is one character repeated, OPEN and any more of it (// ///, # ##), and for ;; any
run of ; (a Lisp comment needs one, the second is the convention Emacs's comment-add writes); else OPEN itself."
  (let* ((c (string-ref open 0))
         (least (if (char=? c #\;) ";" open)))
    (if (string=? open (make-string (string-length open) c))
        (string-append (regexp-quote least) (regexp-quote (char->string c)) "*")
        (regexp-quote open))))

(define (comment--splices rows uncomment? prefix suffix)
  ;; Rows are in reverse source order. Change just the delimiters, so the
  ;; text, properties and markers between them do not need replacing.
  (let loop ((rows rows) (plan '()))
    (if (null? rows) (list->vector plan)
        (let* ((row (car rows)) (beg (vector-ref row 0)) (end (vector-ref row 1))
               (a (vector-ref row 2)) (z (vector-ref row 3))
               (tail (if uncomment?
                         (if (< z end) (cons (vector z end "") plan) plan)
                         (if suffix (cons (vector end end suffix) plan) plan))))
          (loop (cdr rows) (cons (if uncomment? (vector beg a "") (vector beg beg prefix)) tail))))))

(define (comment--check-block-row text open close start end a)
  ;; Only strip a single, non-overlapping pair. A stray token (even in a
  ;; quoted string) could terminate a newly inserted comment or become code.
  (when (if a
            (let ((body (+ start (string-length open))) (tail (- end (string-length close))))
              (or (> body tail)
                  (not (equal? tail (buffer-find-string close body end)))
                  (buffer-find-string open body tail)))
            (or (string-contains text open) (string-contains text close)))
    (user-error "Cannot toggle ambiguous block comment delimiters")))

(define (comment--plan beg lines)
  (let* ((delims (comment-delimiters)) (open (car delims)) (close (cdr delims))
         (prefix (string-append open " ")) (suffix (and (not (string-null? close)) (string-append " " close)))
         (leader (regexp (string-append "^([ \t]*)(" (if suffix (regexp-quote open) (comment--opener-re open)) " ?)?")))
         (list? (excerpt-list-buffer?)) (hi (point-max)) (size (buffer-size #f #t)))
    (save-excursion
      (check-edit-line-range! beg beg #t)
      (goto-char beg)
      ;; A hit can look like EOF even when the counted line is hidden.
      (when list? (evil--list-line-end lines))
      (let ((first (%physical-line-start)))
        (when (and suffix (block-comment-continuation? first open close))
          (user-error "Cannot toggle lines inside a block comment"))
        (let scan ((s first) (left lines) (rows '()) (uncomment? #t))
          (let* ((eol (%physical-line-end))
                 (end (if (and (<= eol size) (string=? (%line-terminator) "\r\n")) (- eol 1) eol))
                 (text (buffer-substring s end))
                 (m (regexp-match leader text))
                 (start (+ s (string-length (cadr m))))
                 (a (and (caddr m) (string-suffix? close text) (+ start (string-length (caddr m)))))
                 ;; The opener and closer may share their one padding space.
                 (z (if (and a suffix (<= a (- end (string-length close))))
                        (max a (- end (string-length (if (string-suffix? suffix text) suffix close)))) end))
                 (blank? (= start end))
                 (next-rows (if blank? rows (cons (vector start end a z) rows)))
                 (all-commented? (and uncomment? (or blank? a))))
            (when (and suffix (not blank?))
              (when (and (pair? rows) (if a (not uncomment?) uncomment?))
                (user-error "Cannot mix block comments with uncommented lines"))
              (comment--check-block-row text open close start end a))
            (if (or (= left 1) (>= eol hi))
                (begin
                  (when list?
                    (check-edit-line-range! first s)
                    (check-edit-line-range! first end #t))
                  (comment--splices next-rows all-commented? prefix suffix))
                (begin
                  (goto-char (+ eol 1))
                  (scan (point) (- left 1) next-rows all-commented?)))))))))

(define (comment-toggle-lines beg lines)
  "Comment out the LINES lines from the one BEG is on, in the mode's comment syntax, or back in when every
non-blank one is commented. An opener of one character repeated counts and strips with any more of it, and ;;
as any run of ;, so ;;; Header, ; x and /// x are comments and / x is not. Block delimiters must be a single
pair on every non-blank line or absent from every line; ambiguous or mixed blocks are refused. gc and M-; both use this."
  (when (positive? lines)
    (call-with-checked-text-write
     (lambda ()
       (let ((target (capture-buffer-edit-target)))
         (apply-buffer-edits! (comment--plan beg lines) target))))))

(define (comment--toggle-region beg end)
  (unless (= beg end)
    (call-with-checked-text-write
     (lambda ()
       ;; Check both original endpoints before rounding the selection to rows.
       (check-edit-line-range! beg end #t)
       (comment-toggle-lines beg (+ 1 (- (line-number-at-pos (- end 1)) (line-number-at-pos beg))))))))

(set-comment-syntax! 'fundamental-mode "#")
(set-comment-syntax! 'scheme-mode ";;")
(set-comment-syntax! 'scheme-interaction-mode ";;")

(define-command (comment-line n)
  "Toggle a comment, in the mode's comment syntax, on the current line and the N-1 after it, or on the lines of
the region: as gc, they are uncommented when every non-blank one is commented, else commented. A negative N
takes the -N lines above the current one, as Emacs's; 0 takes none."
  (interactive "*p")
  (cond ((region-active?)
         (comment--toggle-region (region-beginning) (region-end)))
        ((< n 0)
         ;; A negative count reaches the natural rows above, not the current
         ;; row. Only the true first row can truncate that request in a list.
         (when (excerpt-list-buffer?) (evil--list-line-end (+ n 1)))
         (let ((above (min (- n) (- (line-number-at-pos) (line-number-at-pos (point-min))))))
           (comment-toggle-lines (line-beginning-position (- 1 above)) above)))
        (else (comment-toggle-lines (point) n))))

(define-command (delete-trailing-whitespace)
  "Delete spaces and tabs at the end of every line."
  (interactive "*")
  (save-excursion
    (goto-char (point-min))
    (while (re-search-forward "[ \t]+$" #f #t)
      (replace-match ""))))

;;;; Moving around

(define (motion--count n)
  (cond ((marker? n) (or (marker-position n) (error "Marker does not point anywhere")))
        ((not n) 1)
        ((real? n) (truncate n))
        (else (signal 'wrong-type-argument "expected an integer" n))))

(define (motion--character count)
  (unless (zero? count)
    (let* ((start (point)) (forward? (positive? count))
           (limit (if forward? (point-max) (point-min)))
           (goal (and (<= (abs count) (abs (- limit start)))
                      (grapheme-offset-position start count limit #t))))
      (if goal (goto-char goal)
          (signal (if forward? 'end-of-buffer 'beginning-of-buffer)))))
  #f)

(define-command (forward-char #!optional n)
  "Move point N characters forward, counting a grapheme or CRLF as one."
  (interactive "^p")
  (motion--character (motion--count n)))

(define-command (backward-char #!optional n)
  "Move point N characters backward, counting a grapheme or CRLF as one."
  (interactive "^p")
  (motion--character (- (motion--count n))))

(define-command (beginning-of-line #!optional n)
  "Move point to the accessible beginning of the line N-1 lines away."
  (interactive "^p")
  (goto-char (grapheme-start-position (max (point-min) (line-beginning-position (motion--count n)))))
  #f)

(define-command (end-of-line #!optional n)
  "Move point to the accessible end of the line N-1 lines away, before its line break."
  (interactive "^p")
  (goto-char (grapheme-start-position (min (point-max) (line-end-position (motion--count n)))))
  #f)

(define (motion--row target pos offset kind column)
  (let resume ((cursor #f))
    (let ((row (window-text-row target pos offset kind 4096 cursor column)))
      (if (vector? row) row (resume row)))))

(define (motion--visual-lines?)
  (and (bound? 'visual-line-enabled) visual-line-enabled))

(define (motion--emacs-row-kind)
  (if (motion--visual-lines?) 'screen 'visible))

(define (motion--line-edge end? count)
  (let* ((p (point)) (target (capture-buffer-edit-target)) (offset (- (motion--count count) 1))
         (row (motion--row target p offset (if (motion--visual-lines?) 'screen 'physical) 'edge))
         (beg (vector-ref row 0)) (end (vector-ref row 1))
         (edge (cond ((not end?) beg)
                     ((and (> end beg) (equal? end (vector-ref row 2)))
                      (grapheme-offset-position end -1 beg))
                     (else end))))
    ;; Do not cross a field on this line. At a shared boundary pick the
    ;; unpropertized side, or prefer the side faced by this edge.
    (when (<= beg p end)
      (let* ((left (buffer-field-span target p 'left)) (right (buffer-field-span target p 'right))
             (field (cond ((= p (vector-ref left 0)) right)
                          ((= p (vector-ref right 1)) left)
                          ((and (vector-ref left 2) (not (vector-ref right 2))) right)
                          ((and (vector-ref right 2) (not (vector-ref left 2))) left)
                          (end? left)
                          (else right)))
             (limit (if end? (min edge (vector-ref field 1)) (max edge (vector-ref field 0)))))
        (set! edge (if (and (not end?) (= limit p (vector-ref field 0))
                            (not (eq? (vector-ref left 2) (vector-ref right 2)))
                            (eq? this-command last-command)
                            (eq? this-command 'move-beginning-of-line))
                       (vector-ref (motion--row target p 0 'physical 'edge) 0)
                       limit))))
    (unless (= edge (grapheme-start-position edge 8192))
      (user-error "The field boundary splits a grapheme"))
    (goto-char edge))
  #f)

(define-command (move-beginning-of-line #!optional n)
  "Move to the beginning of the current field or line. With N, move N−1 rows first."
  (interactive "^p")
  (motion--line-edge #f n))

(define-command (move-end-of-line #!optional n)
  "Move to the end of the current field or line. With N, move N−1 rows first."
  (interactive "^p")
  (motion--line-edge #t n))

(define (motion--boundary count)
  (signal (if (positive? count) 'end-of-buffer 'beginning-of-buffer)))

(define (motion--emacs-line count)
  (unless (zero? count)
    (let* ((kind (motion--emacs-row-kind))
           (goal (window-goal-column kind))
           (row (motion--row (capture-buffer-edit-target) (point) count kind (if (eq? goal 'end) #f goal))))
      (unless (zero? (vector-ref row 5)) (motion--boundary count))
      (goto-char (vector-ref row 4))
      (window-goal-column kind (vector-ref row 3))))
  #f)

(define-command (next-line #!optional n)
  "Move down N rows, keeping the display column."
  (interactive "^p")
  (motion--emacs-line (motion--count n)))

(define-command (previous-line #!optional n)
  "Move up N rows, keeping the display column."
  (interactive "^p")
  (motion--emacs-line (- (motion--count n))))

(set-procedure-property! next-line 'keeps-row-goal #t)
(set-procedure-property! previous-line 'keeps-row-goal #t)

(define-command (other-window #!optional count)
  "Select the COUNTth next window (C-x o, M-o), wrapping around."
  (interactive "p")
  (let* ((windows (window-list))
         (selected (selected-window))
         (step (cond ((marker? count) (or (marker-position count) (error "Marker does not point anywhere")))
                     (count (truncate count))
                     (else 1)))
         (index (list-index (lambda (window) (eq? window selected)) windows)))
    (select-window (list-ref windows (modulo (+ index step) (length windows)))))
  #f)

(alias! 'evil-window-next 'other-window)

(define-command (beginning-of-buffer)
  "Move point to the start of the buffer; leave the mark where it was."
  (interactive "^")
  (push-mark)
  (goto-char (point-min)))

(define-command (end-of-buffer)
  "Move point to the end of the buffer; leave the mark where it was."
  (interactive "^")
  (push-mark)
  (goto-char (point-max)))

(define-command (mark-whole-buffer)
  "Put point at the start and the mark at the end of the buffer."
  (interactive)
  (push-mark (point-max) #t #t)
  (goto-char (point-min)))

(define-command (goto-line line)
  "Move point to the start of LINE."
  (interactive "nGoto line: ")
  (goto-char (point-min))
  (forward-line (- line 1)))

(define-command (kill-sexp n)
  "Kill the N balanced expressions after point."
  (interactive "*p")
  (kill-region (point) (begin (forward-sexp n) (point))))

;;;; The minibuffer

(define-command (kill-whole-input)
  "Delete everything typed in the minibuffer (C-u)."
  (interactive "*")
  (delete-region (point-min) (point-max)))

;;;; Information

(define-command (what-cursor-position)
  "Describe the character after point and where point is."
  (interactive)
  (let ((c (char-after)))
    (message "Char: ~a point=~a of ~a (~a%) column=~a"
             (if c (format "~s (~a, #x~a)" c (char->integer c) (number->string (char->integer c) 16)) "end of buffer")
             (point) (- (point-max) 1)
             (if (= (point-max) 1) 0 (quotient (* 100 (- (point) 1)) (- (point-max) 1)))
             (current-column))))

(define-command (count-words-region start end)
  "Count lines, words and characters in the region."
  (interactive "r")
  (let ((words 0))
    (save-excursion
      (goto-char start)
      (while (< (point) end)
        (forward-word 1)
        (when (<= (point) end) (inc! words))))
    (let ((lines (count-lines start end)) (chars (- end start)))
      (message "Region has ~a line~a, ~a word~a, and ~a character~a"
               lines (if (= lines 1) "" "s") words (if (= words 1) "" "s") chars (if (= chars 1) "" "s")))))

(define-command (insert-date)
  "Insert today's date as YYYY-MM-DD."
  (interactive "*")
  (insert (format-time-string "%F")))

;;;; Key bindings

(for-each
 (lambda (binding) (global-set-key (car binding) (cdr binding)))
 '(("C-f" . forward-char)            ("C-b" . backward-char)
   ("<right>" . forward-char)        ("<left>" . backward-char)
   ("C-n" . next-line)               ("C-p" . previous-line)
   ("<down>" . next-line)            ("<up>" . previous-line)
   ("C-a" . move-beginning-of-line)  ("C-e" . move-end-of-line)
   ("<home>" . move-beginning-of-line) ("<end>" . move-end-of-line)
   ("M-f" . forward-word)            ("M-b" . backward-word)
   ("M-m" . back-to-indentation)
   ("M-<" . beginning-of-buffer)     ("M->" . end-of-buffer)
   ("C-v" . scroll-up-command)       ("M-v" . scroll-down-command)
   ("<next>" . scroll-up-command)    ("<prior>" . scroll-down-command)
   ("C-l" . recenter-top-bottom)
   ("M-g g" . goto-line)             ("M-g M-g" . goto-line)
   ("RET" . newline)                 ("C-j" . newline)
   ("TAB" . indent-for-tab-command)  ("C-o" . open-line)
   ("DEL" . delete-backward-char)    ("C-d" . delete-forward-char)
   ("<deletechar>" . delete-forward-char)
   ("C-k" . kill-line)               ("M-d" . kill-word)
   ("M-DEL" . backward-kill-word)    ("C-DEL" . backward-kill-word)
   ("C-w" . kill-region)             ("C-x C-k" . kill-region)
   ("M-w" . kill-ring-save)
   ("C-y" . yank)                    ("M-y" . yank-pop)
   ("C-SPC" . set-mark-command)      ("C-@" . set-mark-command)
   ("C-x C-x" . exchange-point-and-mark)
   ("C-x h" . mark-whole-buffer)
   ("C-t" . transpose-chars)         ("M-z" . zap-to-char)
   ("M-t" . transpose-words)         ("C-x C-t" . transpose-lines)
   ("M-u" . upcase-word)             ("M-l" . downcase-word)
   ("M-c" . capitalize-word)
   ("M-\\" . delete-horizontal-space) ("M-SPC" . just-one-space)
   ("M-;" . comment-line)            ("C-x C-;" . comment-line)
   ("C-/" . undo)                    ("C-_" . undo)
   ("C-x u" . undo)                  ("C-?" . undo-redo)
   ("C-x U" . undo-tree-visualize)   ("C-x H" . buffer-history)
   ("C-g" . keyboard-quit)           ("C-u" . universal-argument)
   ("C-s" . isearch-forward)         ("C-r" . isearch-backward)
   ("M-%" . query-replace)
   ("M-!" . shell-command)           ("M-&" . async-shell-command)
   ("M-|" . shell-command-on-region)
   ("M-x" . execute-extended-command)
   ("C-]" . command-palette)
   ("M-:" . eval-expression)         ("C-x C-e" . eval-last-sexp)
   ("C-M-f" . forward-sexp)          ("C-M-b" . backward-sexp)
   ("C-M-u" . backward-up-list)      ("C-M-k" . kill-sexp)
   ("C-M-d" . down-list)             ("C-M-t" . transpose-sexps)
   ("C-M-n" . forward-list)          ("C-M-p" . backward-list)
   ("C-M-a" . beginning-of-defun)    ("C-M-e" . end-of-defun)
   ("C-M-\\" . indent-region)
   ("C-x b" . consult-buffer)        ("C-x k" . kill-buffer)
   ("M-s l" . consult-line)          ("M-s i" . consult-imenu)
   ("M-g i" . consult-imenu)         ("M-g r" . consult-recent-file)
   ("M-." . xref-find-definitions)   ("M-?" . xref-find-references)
   ("M-," . xref-go-back)
   ("C-x C-b" . list-buffers)
   ("C-x C-f" . find-file)           ("C-x C-s" . save-buffer)
   ("C-x p f" . project-find-file)   ("C-x p g" . project-find-regexp)
   ("C-x d" . dired)                 ("C-x C-j" . dired-jump)
   ("C-x C-w" . write-file)          ("C-x C-q" . read-only-mode)
   ("C-x =" . what-cursor-position)  ("M-=" . count-words-region)
   ("C-x C-+" . text-scale-adjust)  ("C-x C-=" . text-scale-adjust)
   ("C-x C--" . text-scale-adjust)  ("C-x C-0" . text-scale-adjust)
   ("C-h k" . describe-key)          ("C-h c" . describe-key-briefly)
   ("C-h f" . describe-function)     ("C-h v" . describe-variable)
   ("C-h b" . describe-bindings)     ("C-h w" . where-is)
   ("C-h e" . view-messages)
   ("C-x C-c" . save-buffers-kill-terminal)
   ("C-x 2" . split-window-below)     ("C-x 3" . split-window-right)
   ("C-x 0" . delete-window)          ("C-x 1" . delete-other-windows)
   ("C-x o" . other-window)           ("M-o" . other-window)
   ("C-x t 2" . tab-new)            ("C-x t 0" . tab-close)
   ("C-x t o" . tab-next)           ("C-x t O" . tab-previous)
   ("C-x t p" . tab-previous)       ("C-x t RET" . tab-select)
   ("C-x t m" . tab-move)           ("C-x t r" . tab-rename)
   ("C-x t u" . tab-undo)
   ("C-c <left>" . winner-undo)       ("C-c <right>" . winner-redo)
   ("C-c m n" . cursor-add-next-line) ("C-c m p" . cursor-add-previous-line)
   ("C-c m f" . cursor-add-next-match) ("C-c m b" . cursor-add-previous-match)
   ("C-c m a" . cursor-add-all-matches) ("C-c m l" . cursor-add-region-lines)
   ("C-c m s" . cursor-skip-match)
   ("C-c d" . insert-date)))

;; Scheme buffers
(define-key scheme-mode-map "C-M-x" 'eval-defun)
(define-key scheme-mode-map "C-c C-b" 'eval-buffer)
(define-key scheme-mode-map "C-c C-r" 'eval-region)
(define-key scheme-mode-map "C-c C-z" 'scheme-repl)
(define-key scheme-mode-map "C-c C-s" 'scheme-send-form)
(define-key scheme-mode-map "C-c C-t" 'scheme-step-form)
(define-key scheme-mode-map "C-c C-d" 'scheme-help-at-point)
(define-key scheme-mode-map "M-." 'scheme-find-definition-at-point)
(global-set-key "C-c C-e" 'scheme-debug-last-error)
(define-key scheme-interaction-mode-map "C-j" 'eval-print-last-sexp)

;; Help, buffer list and other read-only buffers
(define-key special-mode-map "q" 'quit-window)
(define-key special-mode-map "n" 'next-line)
(define-key special-mode-map "p" 'previous-line)
(define-key special-mode-map "SPC" 'scroll-up-command)

;; Commit messages (src/vc.ts opens the buffer): C-c C-c gives the message, C-c C-k aborts
(define-derived-mode vc-message-mode text-mode "Message"
  "Major mode for writing a commit message: the summary line, the part of it past
vc-message-summary-max-length and a second line that is not blank are shown, and comment lines are left out."
  #f)
(define-key vc-message-mode-map "C-c C-c" 'vc-message-finish)
(define-key vc-message-mode-map "C-c C-k" 'vc-message-abort)

;; A rebase's todo (src/vc-git.ts opens it for r i): a plain text buffer; C-c C-c hands it back to git, C-c C-k
;; aborts the rebase, M-p and M-n move the step at point (magit's keys)
(define-derived-mode git-rebase-todo-mode text-mode "Rebase"
  "Major mode for a rebase's todo, which git waits for: each line a step, in order.  C-c C-c rebases as it says,
C-c C-k aborts the rebase."
  #f)
(define-key git-rebase-todo-mode-map "C-c C-c" 'git-rebase-todo-finish)
(define-key git-rebase-todo-mode-map "C-c C-k" 'git-rebase-todo-abort)
(define-key git-rebase-todo-mode-map "M-p" 'git-rebase-todo-move-up)
(define-key git-rebase-todo-mode-map "M-n" 'git-rebase-todo-move-down)

;; Conflict markers (scm/vc-conflict.scm turns vc-conflict-mode on in a visited file that holds one), smerge's keys:
;; C-c ^ n and C-c ^ p go to the next and the previous conflict, C-c ^ u, C-c ^ l and C-c ^ a keep ours, theirs, both
;; C-c ^ d u/l/a do the same only for a known Git diff3 or zdiff3 conflict.
(define-key vc-conflict-mode-map "C-c ^ n" 'vc-conflict-next)
(define-key vc-conflict-mode-map "C-c ^ p" 'vc-conflict-previous)
(define-key vc-conflict-mode-map "C-c ^ u" 'vc-conflict-keep-ours)
(define-key vc-conflict-mode-map "C-c ^ l" 'vc-conflict-keep-theirs)
(define-key vc-conflict-mode-map "C-c ^ a" 'vc-conflict-keep-both)
(define-key vc-conflict-mode-map "C-c ^ d u" 'vc-conflict-diff3-keep-ours)
(define-key vc-conflict-mode-map "C-c ^ d l" 'vc-conflict-diff3-keep-theirs)
(define-key vc-conflict-mode-map "C-c ^ d a" 'vc-conflict-diff3-keep-both)

;; An editable grep draft has private row identities. The lifecycle question
;; authorizes editing the visiting buffers, never saving them.
(define-minor-mode grep-edit-mode
  "Toggle editing of checked grep results. Delete whole result rows to skip them, or edit the text after their prefixes. Turning this mode off discards the draft."
  :lighter " Edit"
  (%grep-edit-set! grep-edit-enabled))

(define-command (grep-change-to-grep-edit-mode)
  "Edit checked grep results. C-c C-c reviews the change; C-c C-k discards it."
  (interactive)
  (grep-edit-mode 1)
  (message "Editing ~a: C-c C-c reviews the changes, C-c C-k discards them" (buffer-name (current-buffer)))
  #f)

(define-command (grep-edit-finish)
  "Review and apply changed grep rows to their visiting buffers without saving. All sources must still match the held search."
  (interactive)
  (%buffer-lifecycle-then
   (buffer-lifecycle--run (current-buffer) 'grep-edit #f)
   (lambda (result)
     (when result
       (let ((lines (vector-ref result 0)) (buffers (vector-ref result 1)))
         (if (zero? lines)
             (message "(No source changes to apply)")
             (message "Edited ~a line~a in ~a buffer~a; use ordinary save commands to write them to disk"
                      lines (if (= lines 1) "" "s")
                      buffers (if (= buffers 1) "" "s")))))
     #f)))

(define-command (grep-edit-abort)
  "Discard this grep draft and restore the original read-only search results."
  (interactive)
  (%grep-edit-abort!)
  (message "Grep edits discarded")
  #f)

(set-command-cooperative! 'grep-edit-finish)
(for-each (lambda (command) (put command 'evil-repeat 'abort))
          '(grep-change-to-grep-edit-mode grep-edit-finish grep-edit-abort))
(define-key grep-mode-map "C-c C-p" 'grep-change-to-grep-edit-mode)
(define-key grep-edit-mode-map "C-c C-c" 'grep-edit-finish)
(define-key grep-edit-mode-map "C-x C-s" 'grep-edit-finish)
(define-key grep-edit-mode-map "C-c C-k" 'grep-edit-abort)

(define-derived-mode excerpt-list-mode text-mode "Live Excerpts"
  "Edit live source excerpts. RET visits the origin. C-c C-s saves just the whole source at point.
C-x C-s asks about each dirty whole source in display order:
y saves it, n skips it, ! saves it and the remaining sources, and q stops."
  #f)
(defvar-local excerpt-list--grep-page #f)
(defvar-local excerpt-list--search-page #f)
(defvar excerpt-list--draft '())

(define (excerpt-list--display view grep-page offset search-page)
  (with-current-buffer view
    (excerpt-list-mode)
    (setq-local excerpt-list--grep-page grep-page)
    (setq-local excerpt-list--search-page search-page))
  (switch-to-buffer view)
  (goto-char (+ (point-min) offset))
  view)

(define (excerpt-list--show name pieces grep-page offset #!optional search-page)
  (excerpt-list--display (compose-excerpts name pieces) grep-page offset search-page))

(define-command (excerpt-list-go-to-origin)
  "Visit the live source character at point. Labels, separators and unavailable ranges have no origin."
  (let ((origin (projection-location (current-buffer) (point))))
    (unless origin
      (if excerpt-list--grep-page
          (user-error "No live source at point; C-c C-r refreshes the search")
          (user-error "No live source at point")))
    (switch-to-buffer (car origin))
    (goto-char (cdr origin))))

(define (excerpt-list--show-grep from window search start replace?)
  (let* ((page (%grep-excerpt-fetch search start 80))
         (end (vector-ref page 0))
         (total (vector-ref page 1)))
    ;; Never steal a window back after a source visit or refresh waited for I/O.
    (when (and (eq? window (selected-window)) (eq? from (window-buffer window))
               (memq from (buffer-list)))
      (let* ((header (if (= total 0)
                         "No recorded hits. C-c C-r reruns grep.\n"
                         (format "Hits ~a-~a of ~a. RET visits a hit; C-c C-r reruns grep.\n"
                                 (+ start 1) end total)))
             (view (%grep-excerpt-compose page "*Grep Excerpts*" header
                                          (and (< end total) "\nC-c C-l loads the next page.\n"))))
        (excerpt-list--display view (vector search end total) (if (= total 0) 0 (string-length header)) #f)
        (when replace? (kill-buffer from))
        view))))

(define-command (grep-open-live-excerpts)
  "Open the first page of live match excerpts from this completed structured grep (C-c C-l).
RET on a match visits its source; C-c C-l loads the next page, C-c C-r reruns the same search.
Edits apply to the source under point. Changed or unverifiable hits are shown as unavailable."
  (let ((from (current-buffer)))
    (%call-with-editor-io-or-defer excerpt-list--show-grep from (selected-window)
                                   (%grep-excerpt-search from) 0 #f)))

;; Only unfinished scans are registered: #(source page-or-#f cursor).
;; A closed page keeps neither its source object nor its iterator.
(define excerpt-list--search-scans '())
(define excerpt-list--page-size 80)

(define (excerpt-list--close-search! scan status)
  (when (memq scan excerpt-list--search-scans)
    (search-close! (vector-ref scan 2))
    (vector-set! scan 0 #f)
    (vector-set! scan 1 #f)
    (vector-set! scan 2 status)
    (set! excerpt-list--search-scans (delq scan excerpt-list--search-scans))))

(add-hook! 'kill-buffer-hook
           (lambda ()
             (let ((dead (current-buffer)))
               (for-each (lambda (scan)
                           (when (or (eq? dead (vector-ref scan 0)) (eq? dead (vector-ref scan 1)))
                             (excerpt-list--close-search! scan 'stale)))
                         excerpt-list--search-scans))))

(define (excerpt-list--search-stale)
  (user-error "Live excerpt search is stale; rerun search-open-live-excerpts in the source"))

(define (excerpt-list--still-showing? from window)
  (and (eq? window (selected-window)) (eq? from (current-buffer))
       (eq? from (window-buffer window))))

(define (excerpt-list--show-search scan from window shown)
  (let ((keep? #f))
    (unwind-protect
     (let collect ((cursor (vector-ref scan 2)) (room excerpt-list--page-size) (pieces '()))
       (when (excerpt-list--still-showing? from window)
         (unless (search-valid? cursor) (excerpt-list--search-stale))
         (let* ((result (search-next cursor room 120))
                (source (vector-ref result 2))
                (token (vector-ref result 3))
                (next (vector-ref result 4)))
           (vector-for-each
            (lambda (row)
              (set! pieces (cons "\n" (cons (vector source (vector-ref row 0) (vector-ref row 1) token) pieces)))
              (set! room (- room 1)))
            (vector-ref result 1))
           (cond ((and next (positive? room))
                  (yield-editor-input)
                  (collect next room pieces))
                 ((excerpt-list--still-showing? from window)
                  (unless (search-valid? cursor) (excerpt-list--search-stale))
                  (cond ((null? pieces)
                         (excerpt-list--close-search! scan #f)
                         (message (if shown "No more matches" "No matching text")))
                        (else
                         (let* ((end (+ (or shown 0) (- excerpt-list--page-size room)))
                                (header (format "Matches ~a-~a. RET visits a match.~a\n"
                                                (+ (or shown 0) 1) end
                                                (if next " C-c C-l continues the search." "")))
                                (view (excerpt-list--show "*Search Excerpts*" (cons header (reverse pieces))
                                                          #f (string-length header) (cons scan end))))
                           (if next
                               (begin
                                 (vector-set! scan 1 view)
                                 (vector-set! scan 2 next)
                                 (set! keep? #t))
                               (excerpt-list--close-search! scan #f))
                           (when shown (kill-buffer from))
                           view))))))))
     (unless keep? (excerpt-list--close-search! scan 'stale)))))

(define (excerpt-list--open-search source window pattern)
  (when (excerpt-list--still-showing? source window)
    (let* ((low (point-min))
           (scan (vector source #f (search-open pattern low (point-max) low 1 source))))
      (set! excerpt-list--search-scans (cons scan excerpt-list--search-scans))
      (excerpt-list--show-search scan source window #f))))

(define-command (search-open-live-excerpts text)
  "Open an editable page of literal TEXT matches from the accessible source buffer.
RET visits a match; C-c C-l continues the search. If the source changes, run this command again."
  (interactive "sLive excerpts (literal text): ")
  (when (excerpt-buffer? (current-buffer)) (user-error "Search from the physical source buffer"))
  (when (string-null? text) (user-error "Search string is empty"))
  (%call-with-editor-io-or-defer excerpt-list--open-search (current-buffer) (selected-window)
                                 (search-compile text 'literal (if case-fold-search 'smart 'sensitive))))
(put 'search-open-live-excerpts 'input-at-origin #t)

(define (excerpt-list--next-search from window page)
  (let* ((scan (car page)) (cursor (vector-ref scan 2)))
    (cond ((eq? cursor 'stale) (excerpt-list--search-stale))
          ((not cursor) (user-error "No more matches"))
          (else (excerpt-list--show-search scan from window (cdr page))))))

(define-command (excerpt-list-load-more)
  "Replace this match page with the next page; only displayed matches keep live ranges."
  (cond (excerpt-list--search-page
         (%call-with-editor-io-or-defer excerpt-list--next-search (current-buffer) (selected-window)
                                        excerpt-list--search-page))
        (excerpt-list--grep-page
         (let ((page excerpt-list--grep-page))
           (when (= (vector-ref page 1) (vector-ref page 2)) (user-error "No more grep hits"))
           (%call-with-editor-io-or-defer excerpt-list--show-grep (current-buffer) (selected-window)
                                          (vector-ref page 0) (vector-ref page 1) #t)))
        (else (user-error "Not a search excerpt list"))))

(define (excerpt-list--refresh from window search)
  (excerpt-list--show-grep from window (%grep-excerpt-refresh search) 0 #t))

(define-command (excerpt-list-refresh)
  "Rerun the same grep in its original directory and open a fresh first page (C-c C-r, Evil g r).
Refreshing never reverts or saves a source buffer."
  (let ((page (or excerpt-list--grep-page (user-error "Not a grep excerpt list"))))
    (%call-with-editor-io-or-defer excerpt-list--refresh (current-buffer) (selected-window)
                                   (vector-ref page 0))))

(define-command (excerpt-list-add-region begin end)
  "Queue the active region for a reading list. Repeat to add ranges in order, even from different buffers.
Source edits before opening invalidate their queued ranges; open with excerpt-list-open."
  (interactive (if (region-active?) (list (region-beginning) (region-end))
                   (user-error "Select a region to add to the excerpt list")))
  (let ((source (current-buffer)))
    (when (excerpt-buffer? source) (user-error "Select the region in its source buffer"))
    (unless (<= (point-min) begin end (point-max)) (user-error "Region is outside the accessible source"))
    (when (= begin end) (user-error "Select a nonempty region"))
    (set! excerpt-list--draft
          (cons (vector source begin end (excerpt-source-token source)) excerpt-list--draft))
    (message "Region queued; M-x excerpt-list-open opens the reading list")))

;; Keep a stale slot to refuse the draft as a whole, not a reference to a killed buffer.
(define (excerpt-list--unqueue-killed)
  (let ((dead (current-buffer)))
    (set! excerpt-list--draft
          (map (lambda (entry) (and entry (not (eq? dead (vector-ref entry 0))) entry))
               excerpt-list--draft))))
(add-hook! 'kill-buffer-hook excerpt-list--unqueue-killed)

(define-command (excerpt-list-clear)
  "Discard all queued regions without touching their source buffers or open excerpt lists."
  (set! excerpt-list--draft '())
  (message "Excerpt queue cleared"))

(define-command (excerpt-list-open)
  "Open an editable reading list from the queued regions in their original order, then clear the queue.
RET visits the source at point. If a queued region became stale, clear the queue and select it again."
  (when (null? excerpt-list--draft) (user-error "No queued regions; use excerpt-list-add-region"))
  (let ((live (buffer-list)))
    (let loop ((entries (reverse excerpt-list--draft)) (pieces '()))
      (if (null? entries)
          (let ((view (excerpt-list--show "*Reading Excerpts*" (reverse pieces) #f 0)))
            (set! excerpt-list--draft '())
            view)
          (let* ((entry (car entries))
                 (source (and entry (vector-ref entry 0))))
            (unless (and source (memq source live)
                         (= (excerpt-source-token source) (vector-ref entry 3))
                         (with-current-buffer source
                           (<= (point-min) (vector-ref entry 1) (vector-ref entry 2) (point-max))))
              (user-error "Queued regions are stale; use excerpt-list-clear and select them again"))
            (loop (cdr entries)
                  (cons entry
                        (if (pair? pieces) (cons "\n\n---\n\n" pieces) pieces))))))))

(for-each set-command-cooperative!
          '(grep-open-live-excerpts search-open-live-excerpts excerpt-list-load-more excerpt-list-refresh))
(define-key grep-mode-map "C-c C-l" 'grep-open-live-excerpts)
(define-key excerpt-list-mode-map "RET" 'excerpt-list-go-to-origin)
(define-key excerpt-list-mode-map "C-c C-l" 'excerpt-list-load-more)
(define-key excerpt-list-mode-map "C-c C-s" 'save-source-at-point)
(define-key excerpt-list-mode-map "C-x C-s" 'save-buffer)
(define-key excerpt-list-mode-map "C-c C-r" 'excerpt-list-refresh)

;; *xref* (src/lsp.ts), out of Evil and in Emacs state: RET visits the row at point, o shows it
(define-key xref-mode-map "RET" 'xref-goto-xref)
(define-key xref-mode-map "o" 'xref-show-location-at-point)
;; A diagnostics list (src/lsp.ts), the same
(define-key flymake-diagnostics-buffer-mode-map "RET" 'flymake-goto-diagnostic)
(define-key flymake-diagnostics-buffer-mode-map "o" 'flymake-show-diagnostic)

;; The minibuffer
(define-key minibuffer-local-map "RET" 'exit-minibuffer)
(define-key minibuffer-local-map "C-j" 'exit-minibuffer)
(define-key minibuffer-local-map "TAB" 'minibuffer-complete)
(define-key minibuffer-local-map "C-g" 'abort-minibuffers)
(define-key minibuffer-local-map "ESC" 'abort-minibuffers)
(define-key minibuffer-local-map "M-RET" 'exit-minibuffer-input)
(define-key minibuffer-local-map "M-p" 'previous-history-element)
(define-key minibuffer-local-map "M-n" 'next-history-element)
(define-key minibuffer-local-map "C-n" 'minibuffer-next)
(define-key minibuffer-local-map "C-p" 'minibuffer-previous)
(define-key minibuffer-local-map "C-j" 'minibuffer-next)
(define-key minibuffer-local-map "C-k" 'minibuffer-previous)
(define-key minibuffer-local-map "<down>" 'minibuffer-next)
(define-key minibuffer-local-map "<up>" 'minibuffer-previous)
(define-key minibuffer-local-map "M-<" 'minibuffer-first)
(define-key minibuffer-local-map "M->" 'minibuffer-last)
(define-key minibuffer-local-map "C-v" 'minibuffer-scroll-down)
(define-key minibuffer-local-map "M-v" 'minibuffer-scroll-up)
(define-key minibuffer-local-map "<next>" 'minibuffer-scroll-down)
(define-key minibuffer-local-map "<prior>" 'minibuffer-scroll-up)
(define-key minibuffer-local-map "C-w" 'backward-kill-word)
(define-key minibuffer-local-map "C-u" 'kill-whole-input)


;;; --- image log (E2) ---

;; The image log (spec 4.4): a definitional form evaluated in the server image is logged with a
;; generation and evaluated by every frame runtime in order, so one image spans many runtimes and
;; survives restarts.  The primitives %image-server?, %declare-definitional, %share-variable and
;; %image-command exist in the server image only (server/image.mts); a frame has none of them, which
;; is how a form learns where it runs.  The commands below run in the server image.

(define (image-server?)
  "#t in the server image (edwind), #f in a frame runtime."
  (if (bound? '%image-server?) (%image-server?) (not (selected-frame))))

(define (image-local?)
  "#t when this standalone Edwin owns its Scheme image."
  (and (bound? '%image-local?) (%image-local?)))

(define (edwind-required name reason)
  "Report that NAME is unavailable in this runtime and explain why."
  (signal 'server-only name reason))

(define (declare-definitional head)
  "Make forms whose head is the symbol HEAD definitional (R4.14): logged and replicated like define."
  (when (or (image-server?) (image-local?)) (%declare-definitional head))
  head)

(define-syntax on-server
  (syntax-rules ()
    ((_ body ...) (if (or (image-server?) (image-local?)) (begin body ...) #f))))

(define-syntax on-frames
  (syntax-rules ()
    ((_ body ...) (if (image-server?) #f (begin body ...)))))

(define-syntax defvar-shared
  (syntax-rules ()
    ((_ name init) (defvar-shared name init #f))
    ((_ name init doc)
     (begin (define name init)
            (when (image-server?) (%share-variable 'name doc))
            'name))))

(define (image-result-field r key)
  "The value under the symbol KEY in the alist R an image command returned, or #f."
  (let ((p (and (pair? r) (assq key r)))) (and p (cdr p))))

(define (image--require-server)
  (unless (bound? '%image-command)
    (edwind-required "image commands" "this runtime does not own a Scheme image")))

(define (image--command . args)
  (image--require-server)
  (apply %image-command args))

(define-command (image-log)
  "Show the image log in the read-only buffer *image-log*: every entry with its
generation, time and origin, newest last."
  (interactive) (:where 'server)
  (image--command "image-log")
  (message "Image log: see the buffer *image-log*"))

(define-command (image-compact)
  "Drop image-log entries superseded by a later definition of the same name.
Attached frames reload their runtimes; standalone uses the new log on its next start."
  (interactive) (:where 'server)
  (let ((r (image--command "image-compact")))
    (message "Image compacted: ~a dropped, ~a kept" (image-result-field r 'dropped) (image-result-field r 'kept))))

(define-command (image-reset confirm)
  "Move the image log aside as image.<time>.jsonl and start fresh at generation 0.
Attached frames reload their runtimes; standalone uses the new log on its next start.
CONFIRM must be the string yes."
  (interactive (begin (image--require-server) "sReset the image log (the old log is kept aside)? Type yes: ")) (:where 'server)
  (if (equal? confirm "yes")
      (let ((r (image--command "image-reset" #t)))
        (message "Image reset; the old log is ~a" (image-result-field r 'archived)))
      (message "Image reset cancelled")))

(define-command (image-save-to-init confirm)
  "Append the live image-log entries to init.scm in the config directory, then
reset the log.  CONFIRM must be the string yes."
  (interactive (begin (image--require-server) "sSave the image log to init.scm and reset it? Type yes: ")) (:where 'server)
  (if (equal? confirm "yes")
      (let ((r (image--command "image-save-to-init" #t)))
        (message "~a entries saved to ~a; image reset" (image-result-field r 'saved) (image-result-field r 'file)))
      (message "Image save cancelled")))

(define-command (image-problems)
  "List the image-log entries that failed at replay (R4.19) with their errors."
  (interactive) (:where 'server)
  (let ((problems (image--command "image-problems")))
    (if (null? problems)
        (message "Every image entry replayed")
        (begin
          (for-each (lambda (p)
                      (message "#~a ~a: ~a" (image-result-field p 'gen) (image-result-field p 'origin) (image-result-field p 'error)))
                    problems)
          (message "~a image entries failed at replay; see *Messages*" (length problems))))))

(define-command (image-revert-entry gen)
  "Remove the image-log entry with generation GEN. Attached frames reload.
The image owner uses the new log on its next start."
  (interactive (begin (image--require-server) "nRevert image entry (generation): ")) (:where 'server)
  (let ((r (image--command "image-revert-entry" gen)))
    (message "Image entry ~a reverted: ~a" gen (image-result-field r 'form))))

;; Generations: copies of the image log to step back through (server/image.mts).  One is made at every
;; start that replayed cleanly, before compaction, revert, reset and rollback, and by image-checkpoint.

(define-command (image-checkpoint label)
  "Copy the image log as it is now into a new generation, named LABEL (may be
empty).  image-rollback returns to it later."
  (interactive (begin (image--require-server) "sCheckpoint label (empty for none): ")) (:where 'server)
  (let ((r (image--command "image-checkpoint" (if (and (string? label) (> (string-length label) 0)) label #f))))
    (message "Image generation ~a: ~a entries" (image-result-field r 'id) (image-result-field r 'entries))))

(define (image-generations-text)
  "The generations as image-generations lists them, newest first."
  (let ((gens (reverse (image--command "image-generations"))))
    (if (null? gens)
        "No image generation yet.  M-x image-checkpoint makes one.\n"
        (string-append
         "Image generations, newest first (M-x image-rollback ID returns to one):\n\n"
         (string-join
          (map (lambda (g)
                 (format "~a  ~a entries, up to gen ~a  ~a  ~a~a"
                         (image-result-field g 'id) (image-result-field g 'entries) (image-result-field g 'gen)
                         (image-result-field g 'reason) (image-result-field g 'origin)
                         (let ((l (image-result-field g 'label))) (if (string? l) (string-append "  \"" l "\"") ""))))
               gens)
          "\n")
         "\n"))))

(define-command (image-generations)
  "List the image generations in the buffer *image-generations*."
  (interactive) (:where 'server)
  (%show-special "*image-generations*" (image-generations-text)))

(define-command (image-rollback id confirm)
  "Replace the image log by generation ID, keeping a copy of the old log.
Restart the image owner to load it. CONFIRM must be the string yes."
  (interactive (begin (image--require-server) "nRoll the image back to generation: \nsRoll back and restart the Scheme image? Type yes: ")) (:where 'server)
  (if (equal? confirm "yes")
      (let ((r (image--command "image-rollback" id #t #t)))
        (message "Image rolled back to generation ~a; the image owner restarts" (image-result-field r 'id)))
      (message "Image rollback cancelled")))

(define-command (image-restart confirm)
  "Rebuild the Scheme image from the shipped Scheme, init.scm and the image log.
Leaves safe mode. CONFIRM must be the string yes."
  (interactive (begin (image--require-server) "sRestart the Scheme image? Type yes: ")) (:where 'server)
  (if (equal? confirm "yes")
      (begin (image--command "image-restart" #t) (message "The image owner restarts"))
      (message "Restart cancelled")))

;;; emacs.scm ends here
