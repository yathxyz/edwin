;;; babel.scm --- the block engine of notes (hypernotes H1, docs/HYPERNOTES.md; spec R10.8, R14.15)  -*- scheme -*-
;;
;; Markdown source fences carry info-string attributes (```scheme name=example in=data). Results use
;; ```result {of=example} fences. src/babel-core.ts supplies the reader and writer; this file holds the
;; executors, note environments, commands and keys.
;;
;; A block runs only on an explicit command or Scheme call, never on open, save or export (R14.15).
;; Attached frames send commands to edwind, where shell blocks run in a card-less hub PTY.
;; Registered browser-frame executors handle their languages locally without writing a Babel result.
;; Standalone desktop Edwin confirms before running note code locally and uses native pipes for shell blocks.
;;
;; Note environments (decision 4 of HYPERNOTES.md, the R4.15 amendment): the forms of a scheme block are
;; evaluated with eval in the note's environment, a child of the global one. They are not the top-level forms
;; of a call, so they never enter the image log or reach frames. An environment lasts until its Edwin
;; process exits; babel-execute-buffer runs the note from fresh environments.

;;;; Blocks

(define (babel--get alist key)
  "The value of KEY (a symbol) in ALIST, or #f."
  (let ((p (assq key alist))) (and p (cdr p))))

(define (babel-block-attr blk name)
  "The info-string attribute NAME (a string) of BLK: a string, #t for a bare flag, or #f."
  (let ((p (assoc name (babel--get blk 'attrs)))) (and p (cdr p))))

(define (babel--attr-words blk name)
  "The words of BLK's attribute NAME, for example results=\"output silent\"."
  (let ((v (babel-block-attr blk name)))
    (if (string? v) (filter (lambda (w) (not (string-null? w))) (string-split v #\space)) '())))

(define (babel--check)
  (unless (or (bound? '%babel-localize) (and (bound? '%image-server?) (%image-server?)))
    (user-error "This frame cannot run Babel blocks. Open the note in standalone desktop Edwin to run them.")))

(define (babel--org-source?)
  (string-suffix? ".org" (string-downcase (or (buffer-file-name) (buffer-name)))))

(define (babel--check-document)
  (babel--check)
  (unless (and (not (babel--org-source?)) (derived-mode-p 'markdown-mode))
    (user-error "Babel runs in Markdown buffers")))

(define (babel--document)
  (babel--check-document)
  (%babel-document (buffer-string)))

(define (babel-blocks)
  "The fenced blocks of the current Markdown buffer, as alists: kind (src or data), lang, id, begin, end,
line, body, code (the body with noweb references expanded when the block asks for it), attrs, vars, result."
  (cdr (babel--document)))

(define (babel--find blocks id)
  "The block of BLOCKS named ID, or #f."
  (let loop ((bs blocks))
    (cond ((null? bs) #f)
          ((equal? (babel--get (car bs) 'id) id) (car bs))
          (else (loop (cdr bs))))))

(define (babel--within? x pos)
  (and x (<= (babel--get x 'begin) pos) (< pos (babel--get x 'end))))

(define (babel-block-at-point)
  "The block whose source or result fence contains point, or #f."
  (babel--block-at-point (babel-blocks)))

(define (babel--block-at-point blocks)
  (let ((p (point)))
    (let loop ((bs blocks))
      (cond ((null? bs) #f)
            ((or (babel--within? (car bs) p) (babel--within? (babel--get (car bs) 'result) p)) (car bs))
            (else (loop (cdr bs)))))))

(define (babel--block-at blocks pos blk)
  "BLK again among BLOCKS after the note changed: the block of the same name, else the one that begins at POS
(BLK's marker) with BLK's language and body. #f when it is gone."
  (let ((id (babel--get blk 'id)))
    (if id
        (babel--find blocks id)
        (let loop ((bs blocks))
          (cond ((null? bs) #f)
                ((and (= (babel--get (car bs) 'begin) pos)
                      (equal? (babel--get (car bs) 'lang) (babel--get blk 'lang))
                      (equal? (babel--get (car bs) 'body) (babel--get blk 'body)))
                 (car bs))
                (else (loop (cdr bs))))))))

(define (babel--name blk)
  (or (babel--get blk 'id) (format #f "the block at line ~a" (babel--get blk 'line))))

;;;; Note environments

;; Environment name -> environment. env= on a fence overrides the document's front matter env:;
;; otherwise, blocks share an environment named by the file or buffer.
(define babel-environments (make-equal-hash-table))

(define (babel-environment-name blk)
  "The name of the environment BLK runs in."
  (babel--environment-name (babel-block-attr blk "env")))

(define (babel--environment-name e)
  (if (and (string? e) (not (string=? e "none"))) e (or (buffer-file-name) (buffer-name))))

(define (babel-environment name)
  "The note environment NAME, made on first use as a child of the global environment."
  (or (hash-table-ref/default babel-environments name #f)
      (let ((env (make-environment system-global-environment)))
        (hash-table-set! babel-environments name env)
        env)))

(define (babel-forget-environment name)
  "Drop the note environment NAME; the next block that runs in it starts from an empty one."
  (hash-table-delete! babel-environments name))

;;;; Values: in=

(define (babel--literal ref)
  "REF as a literal value when it is one (a number, a \"string\", a 'datum), else #f wrapped in a list."
  (cond ((string->number ref) => list)
        ((and (> (string-length ref) 1) (memv (string-ref ref 0) '(#\" #\')))
         (let ((x (read (open-input-string (if (char=? (string-ref ref 0) #\') (substring ref 1 (string-length ref)) ref)))))
           (list x)))
        (else #f)))

(define (babel--results-output? blk)
  (and (member "output" (babel--attr-words blk "results")) #t))

(define (babel-block-value blk)
  "The value BLK gives a block that names it in in=: its data or its stored result."
  (let ((lang (babel--get blk 'lang)))
    (if (eq? (babel--get blk 'kind) 'data)
        (%babel-data (string->symbol lang) (babel--get blk 'body))
        (let ((r (babel--get blk 'result)))
          (cond ((not r) (user-error "~a has no result yet: run it first" (babel--name blk)))
                ((babel--get r 'error) (user-error "~a failed when it last ran" (babel--name blk)))
                ((babel--get r 'image) (%drawing-image-value (babel--get r 'text)))
                ((and (string=? lang "scheme") (not (babel--results-output? blk))) (%babel-data 'result (babel--get r 'text)))
                (else (%babel-data 'text (babel--get r 'text))))))))

(define (babel--bindings blk blocks)
  "BLK's in= bindings as (name . value)."
  (map (lambda (v)
         (let ((lit (babel--literal (cdr v))))
           (cons (car v)
                 (if lit (car lit)
                     (let ((b (babel--find blocks (cdr v))))
                       (unless b (user-error "~a: no block named ~a" (babel--name blk) (cdr v)))
                       (babel-block-value b))))))
       (babel--get blk 'vars)))

;;;; Executors

;; Language -> (lambda (code blk bindings env) ...) returning (tag . payload): tag value (a Scheme value),
;; image (a drawing), output (text) or error (text, stored as a failed result). A condition the executor signals
;; is stored as a failed result too. ENV is the note environment of BLK. babel-define-executor adds a language.
(define babel-executors '())

(define (babel-define-executor lang proc)
  "Run blocks of LANG (a string) with PROC: (PROC code blk bindings env) -> (value . v), (image . drawing), (output . text) or (error . text)."
  (set! babel-executors (cons (cons lang proc) (filter (lambda (e) (not (string=? (car e) lang))) babel-executors)))
  lang)

(define (babel-define-frame-executor lang run stop)
  "Register a browser-frame executor for LANG (a string), without changing the note executor.
RUN receives the block's code, whether this is a live update, and the 1-based position of the opening fence.
STOP is called with no arguments. Neither procedure stores a Babel result."
  (unless (bound? '%babel-register-frame-executor)
    (user-error "Frame Babel executors require a browser frame"))
  (%babel-register-frame-executor lang run stop))

(define (babel--read-all code)
  (let ((p (open-input-string code)))
    (let loop ((acc '()))
      (let ((x (read p)))
        (if (eof-object? x) (reverse acc) (loop (cons x acc)))))))

(define (babel-execute-scheme code blk bindings env)
  "Evaluate the forms of CODE in ENV, after defining BINDINGS there: the last value, or the output with
results=output."
  (for-each (lambda (b) (eval (list 'define (string->symbol (car b)) (list 'quote (cdr b))) env)) bindings)
  (let* ((forms (babel--read-all code))
         (value (if #f #f))
         (out (with-output-to-string
                (lambda () (for-each (lambda (f) (set! value (eval f env))) forms)))))
    (cond ((babel--results-output? blk) (cons 'output out))
          ((drawing? value) (cons 'image value))
          (else (cons 'value value)))))

(define (babel--shell-text v)
  "V as text for a shell variable: rows as tab-separated lines, a list as lines."
  (cond ((string? v) v)
        ((number? v) (number->string v))
        ((and (list? v) (pair? v) (list? (car v)))
         (string-join (map (lambda (row) (string-join (map babel--shell-text row) "\t")) v) "\n"))
        ((list? v) (string-join (map babel--shell-text v) "\n"))
        (else (call-with-output-string (lambda (p) (write v p))))))

(define (babel--directory-of file)
  (let ((i (string-search-backward "/" file (string-length file))))
    (if i (substring file 0 (max 1 (- i 1))) #f)))

(define (babel--expand-path p dir)
  (cond ((string-prefix? "/" p) p)
        ((or (string=? p "~") (string-prefix? "~/" p)) (%babel-expand-home p))
        (dir (string-append dir "/" p))
        (else (user-error "~a is relative, and this buffer visits no file" p))))

(define (babel-block-directory blk)
  "The directory a shell block runs in: its dir= relative to the note, else the note's directory."
  (let ((d (babel-block-attr blk "dir")))
    (if (bound? '%babel-local-directory)
        (%babel-local-directory (and (string? d) d))
        (let ((dir (and (buffer-file-name) (babel--directory-of (buffer-file-name)))))
          (if (string? d) (babel--expand-path d dir) dir)))))

(define (babel-execute-shell code blk bindings env)
  "Run CODE in the note's directory with BINDINGS as shell variables. Return its merged stdout and stderr
as a result; a status other than 0 makes it a failed result."
  (let* ((lang (babel--get blk 'lang))
         (vars (apply string-append
                      (map (lambda (b)
                             (unless (regexp-match (regexp "^[A-Za-z_][A-Za-z0-9_]*$") (car b))
                               (user-error "~a: ~a is not a shell variable name" (babel--name blk) (car b)))
                             (string-append (car b) "=" (%shell-quote-argument (babel--shell-text (cdr b))) "\n"))
                           bindings)))
         (dir (babel-block-directory blk))
         (opts (append (if (member lang '("bash" "zsh")) (list ':shell lang) '())
                       (if (and dir (or (bound? '%babel-local-directory) (string-prefix? "/" dir))) (list ':cwd dir) '()))))
    (call-with-values (lambda () (apply call-process-to-string (string-append vars code) opts))
      (lambda (status out)
        (if (eqv? status 0)
            (cons 'output out)
            (cons 'error (string-append out (if (or (string-null? out) (string-suffix? "\n" out)) "" "\n")
                                        (format #f "[exit ~a]" status))))))))

(babel-define-executor "scheme" babel-execute-scheme)
(for-each (lambda (l) (babel-define-executor l babel-execute-shell)) '("sh" "bash" "zsh"))

(define (babel--executor blk)
  (let ((e (assoc (babel--get blk 'lang) babel-executors))) (and e (cdr e))))

(define (babel--runnable? blk)
  (and (eq? (babel--get blk 'kind) 'src)
       (babel--executor blk)
       (not (member (babel-block-attr blk "eval") '("no" "never")))))

;;;; Results

(define (babel--chomp s)
  (let loop ((n (string-length s)))
    (if (and (> n 0) (memv (string-ref s (- n 1)) '(#\newline #\return))) (loop (- n 1)) (substring s 0 n))))

(define (babel--payload outcome)
  "What OUTCOME of an executor stores: a string or #f for nothing."
  (let ((tag (car outcome)) (v (cdr outcome)))
    (cond ((eq? tag 'value)
           (cond ((eq? v (if #f #f)) #f)
                 (else (call-with-output-string (lambda (p) (write v p))))))
          ((eq? tag 'image) (%drawing-image-payload v))
          (else (let ((s (babel--chomp v))) (if (and (string-null? s) (not (eq? tag 'error))) #f s))))))

(define (babel--condition-text c)
  (if (error-object? c)
      (condition/report-string c)
      (string-append "raised " (call-with-output-string (lambda (p) (write c p))))))

(define (babel--replace beg end text)
  (unless (string=? (buffer-substring beg end) text)
    (save-excursion (goto-char beg) (delete-region beg end) (insert text))))

(define (babel--store blk payload error? image?)
  "Write PAYLOAD as BLK's result, or remove it when PAYLOAD is #f. Return the new result's beginning."
  (let ((r (babel--get blk 'result)) (end (babel--get blk 'end)))
    (if (not payload)
        (begin (when r (babel--remove-result blk)) #f)
        (let ((text (%babel-result-text (babel--get blk 'id) payload error? image?)))
          (if r
              (let ((start (babel--get r 'begin)))
                (babel--replace start (babel--get r 'end) text)
                start)
              (save-excursion
                (goto-char end)
                (let ((gap (if (and (> end 1) (not (eqv? (char-before) #\newline))) "\n\n" "\n")))
                  (insert gap text
                          (if (or (>= (point) (point-max)) (eqv? (char-after) #\newline)) "" "\n"))
                  (+ end (string-length gap)))))))))

(define (babel--remove-result blk)
  (let ((r (babel--get blk 'result)) (end (babel--get blk 'end)))
    (when r
      (let* ((start (babel--get r 'begin))
             (beg (if (and (<= end start) (string-null? (string-trim (buffer-substring end start)))) end start)))
        (delete-region beg (babel--get r 'end))))))

;;;; Running

(define (babel--approve scope)
  (or (not (bound? '%babel-local-confirm))
      (%babel-local-confirm scope)
      (begin (message "Babel execution cancelled") #f)))

(define (babel-execute-block blk)
  "Run BLK, a block of the current buffer as babel-blocks returns it, and store its result under it. #t
when it ran without a condition, #f when its result is a failure."
  (babel--execute-block blk #t))

(define (babel--execute-block blk ask?)
  (babel--check-document)
  (let ((exec (babel--executor blk)))
    (unless (eq? (babel--get blk 'kind) 'src)
      (user-error "~a is data: nothing runs it" (babel--name blk)))
    (unless exec
      (user-error "No executor for ~a blocks (babel-define-executor)" (babel--get blk 'lang)))
    (when (member (babel-block-attr blk "eval") '("no" "never"))
      (user-error "~a says eval=no" (babel--name blk)))
    (when (babel--get blk 'code-error) (user-error "~a" (babel--get blk 'code-error)))
    (and (or (not ask?) (babel--approve (babel--name blk)))
         (let ((silent (member "silent" (babel--attr-words blk "results"))))
           (when (bound? '%babel-local-prepare) (%babel-local-prepare (and silent #t)))
           (let ((marker (copy-marker (babel--get blk 'begin) #t)))
             (dynamic-wind
                 (lambda () #f)
                 (lambda ()
                   (let* ((outcome
                           (guard (c ((and (condition? c) (eq? (error-kind c) 'cannot-block)) (raise c))
                                     (#t (cons 'error (babel--condition-text c))))
                             (let ((bindings (babel--bindings blk (babel-blocks)))
                                   (env (babel-environment (babel-environment-name blk))))
                               ;; On edwind, let waiting edits in (R4.41); the marker and id find the block after.
                               (unless (bound? '%babel-localize) (thread-yield))
                               (exec (babel--get blk 'code) blk bindings env))))
                          (error? (eq? (car outcome) 'error))
                          (image? (eq? (car outcome) 'image))
                          (payload (babel--payload outcome)))
                     (unless silent
                       (let ((now (babel--block-at (babel-blocks) (marker-position marker) blk)))
                         (unless now (user-error "~a was removed while it ran" (babel--name blk)))
                         (let ((start (babel--store now payload error? image?)))
                           (when image? (%drawing-image-register (cdr outcome) start payload)))))
                     (message (if error? "~a failed: ~a" "~a: ~a") (babel--name blk)
                              (cond (image? "drawing result")
                                    (payload (car (string-split payload #\newline)))
                                    (else "no result")))
                     (not error?)))
                 (lambda () (set-marker marker #f))))))))

(define-command (babel-execute-src-block)
  "Run the source block at point and store its result under it (C-c C-c)."
  (interactive) (:where 'server)
  (let ((blk (babel-block-at-point)))
    (unless blk (user-error "No source block at point"))
    (babel-execute-block blk)))

(define-command (%babel-execute-widget-block start source)
  "Run the block starting at START if its source still matches SOURCE."
  (interactive) (:where 'server)
  (let ((blk (find (lambda (b) (= start (babel--get b 'begin))) (babel-blocks))))
    (if (and blk (string=? source (buffer-substring start (babel--get blk 'end))))
        (babel-execute-block blk)
        (begin (message "The widget's block changed before it could run") #f))))

(define-command (babel-execute-buffer)
  "Run every source block of the note in order from fresh note environments, storing each result; stop at
the first that fails (C-c C-v b)."
  (interactive) (:where 'server)
  (let ((runnable (filter babel--runnable? (babel-blocks))))
    (if (and (pair? runnable) (not (babel--approve "all runnable source blocks")))
        0
        (let ((marks (map (lambda (b) (cons (copy-marker (babel--get b 'begin) #t) b)) runnable)))
          (dynamic-wind
              (lambda () #f)
              (lambda ()
                (for-each (lambda (b) (babel-forget-environment (babel-environment-name b))) runnable)
                (let loop ((ms marks) (n 0))
                  (if (null? ms)
                      (begin (message "Ran ~a block~a" n (if (= n 1) "" "s")) n)
                      (let ((b (babel--block-at (babel-blocks) (marker-position (caar ms)) (cdar ms))))
                        (cond ((not b) (loop (cdr ms) n))
                              ((babel--execute-block b #f) (loop (cdr ms) (+ n 1)))
                              (else (message "Stopped at ~a: it failed (~a ran before it)" (babel--name b) n)
                                    n))))))
              (lambda () (for-each (lambda (m) (set-marker (car m) #f)) marks)))))))

(define-command (babel-remove-result)
  "Remove the stored result of the block at point (C-c C-v k)."
  (interactive) (:where 'server)
  (let ((blk (babel-block-at-point)))
    (unless blk (user-error "No source block at point"))
    (unless (babel--get blk 'result) (user-error "~a has no result" (babel--name blk)))
    (babel--remove-result blk)
    #t))

(define-command (babel-reset-environment)
  "Forget the note environment of the block at point (or of the note), so its next run starts empty (C-c C-v r)."
  (interactive) (:where 'server)
  (let* ((doc (babel--document))
         (blk (babel--block-at-point (cdr doc)))
         (name (if blk (babel-environment-name blk) (babel--environment-name (car doc)))))
    (babel-forget-environment name)
    (message "Environment ~a is empty now" name)
    name))

(define (babel--base-name file)
  (let* ((i (string-search-backward "/" file (string-length file)))
         (f (if i (substring file i (string-length file)) file))
         (j (string-search-backward "." f (string-length f))))
    (if (and j (> j 1)) (substring f 0 (- j 1)) f)))

(define-derived-mode tangle-preview-mode excerpt-list-mode "Tangle Preview"
  "Live output of one tangle target. Edit a literal to change the note; RET visits the origin."
  #f)

(define-command (tangle-preview-go-to-origin)
  "Visit the source of the literal or generated output at point."
  (interactive)
  (let ((origin (tangle-origin (current-buffer) (point))))
    (unless origin (user-error "This output no longer has a live origin; reopen its preview"))
    (switch-to-buffer (car origin))
    (goto-char (cdr origin))))

(define-key tangle-preview-mode-map "RET" 'tangle-preview-go-to-origin)

(define (babel--choose-tangle-target note base)
  (let ((names (tangle-target-names note base)))
    (unless (pair? names) (user-error "No block of this note has tangle="))
    (if (null? (cdr names)) (car names) (completing-read "Tangle target: " names #f #t))))

(define (babel--read-target)
  (let* ((note (current-buffer)) (win (selected-window))
         (token (excerpt-source-token note))
         (base (babel--base-name (or (buffer-file-name) (buffer-name))))
         (name (babel--choose-tangle-target note base)))
    (unless (and (eq? win (selected-window)) (eq? note (window-buffer win))
                 (eq? token (excerpt-source-token note)))
      (user-error "The source or window changed; choose the target again"))
    (list name)))

(define-command (babel-tangle-preview target)
  "Show TARGET's live export without writing a file or executing any block."
  (interactive (babel--read-target))
  (let* ((note (current-buffer))
         (base (babel--base-name (or (buffer-file-name) (buffer-name))))
         (view (make-tangle-preview note base target)))
    (with-current-buffer view (tangle-preview-mode))
    (switch-to-buffer view)
    view))
(set-command-cooperative! 'babel-tangle-preview)

(define-command (babel-tangle)
  "Write tangled blocks to files relative to the Markdown or Org note (C-c C-v t). Return their paths."
  (interactive) (:where 'server)
  (babel--check)
  (unless (or (babel--org-source?) (derived-mode-p 'markdown-mode))
    (user-error "Babel tangles Markdown or Org notes"))
  (let* ((file (or (buffer-file-name) (user-error "This buffer visits no file to tangle relative to")))
         (dir (babel--directory-of file))
         (ids (%babel-tangle (buffer-string) (babel--base-name file) dir file)))
    (if ids (message "Tangled ~a" (string-join ids ", ")) (message "Babel tangle cancelled"))
    ids))

(define (babel-run file . id)
  "Run the Markdown note FILE (a local path in standalone Edwin, or a daemon note path in edwind): every
block, or only the block named ID. The results land in the note as C-c C-c leaves them."
  (babel--check)
  (with-current-buffer (%babel-note-buffer file)
    (if (and (pair? id) (car id))
        (let ((b (babel--find (babel-blocks) (car id))))
          (unless b (user-error "~a has no block named ~a" file (car id)))
          (babel-execute-block b))
        (babel-execute-buffer))))

(define (babel--with-save-target target choose action)
  (unless (and (buffer-file-name) (not (buffer-narrowed?))
               (or (derived-mode-p 'markdown-mode) (string-suffix? ".org" (string-downcase (buffer-file-name)))))
    (user-error "Visit and widen the source Markdown or Org file to manage its outputs"))
  (unless (bound? '%babel-arm-target)
    (user-error "This host cannot provide checked tangle-on-save writes"))
  (let* ((note (current-buffer)) (token (excerpt-source-token note))
         (window (and (bound? '%babel-localize) (selected-window)))
         (base (babel--base-name (buffer-file-name)))
         (name (or target (choose note base))))
    (unless (and (eq? note (current-buffer)) (eq? token (excerpt-source-token note))
                 (or (not window) (and (eq? window (selected-window)) (eq? note (window-buffer window)))))
      (user-error "The tangle source or window changed; start again"))
    (action base name)))

(define-command (babel-tangle-arm-on-save #!optional target)
  "Review and arm one target of this note. Only explicit source saves can write it."
  (interactive) (:where 'server)
  (let ((path (babel--with-save-target target babel--choose-tangle-target
                                       (lambda (base name) (%babel-arm-target base name)))))
    (if path (message "Tangle on save armed: ~a" path) (message "Tangle on save cancelled"))
    path))

(define-command (babel-tangle-disarm-on-save #!optional target)
  "Stop updating TARGET on save. Disarming never writes a file."
  (interactive) (:where 'server)
  (let ((path (babel--with-save-target target
                                       (lambda (_note _base) (read-string "Disarm tangle target (as named in the note): "))
                                       (lambda (base name) (%babel-disarm-target base name)))))
    (message "Tangle on save disarmed: ~a" path)
    path))

(when (bound? '%babel-localize)
  (require 'process)
  (for-each %babel-localize '(babel-execute-src-block %babel-execute-widget-block babel-execute-buffer babel-tangle
                                                      babel-tangle-arm-on-save babel-tangle-disarm-on-save babel-run))
  (for-each (lambda (c) (set-command-where! c 'frame)) '(babel-remove-result babel-reset-environment)))

;;;; Keys

(define-command (markdown-select-code-body)
  "Select the raw body of the closed code or data fence at point (C-c C-v s).
Point may be on its opener, including for an empty body. Delimiters and the final line separator are not selected."
  (interactive)
  (let ((body (%markdown-fence-body-bounds (point))))
    (unless body (user-error "No accessible closed code body at point"))
    (push-mark (cdr body) #t #t)
    (goto-char (car body))))

(define-command (markdown-ctrl-c-ctrl-c)
  "Toggle the Markdown checkbox on this line, or run the source block at point (C-c C-c)."
  (interactive) (:where 'frame)
  (or (%markdown-toggle-checkbox)
      (and (bound? '%babel-execute-frame-block-at-point)
           (%babel-execute-frame-block-at-point))
      (call-interactively 'babel-execute-src-block)))

(define-key markdown-mode-map "C-c C-c" 'markdown-ctrl-c-ctrl-c)
(define-key markdown-mode-map "C-c C-v e" 'babel-execute-src-block)
(define-key markdown-mode-map "C-c C-v b" 'babel-execute-buffer)
(define-key markdown-mode-map "C-c C-v t" 'babel-tangle)
(define-key markdown-mode-map "C-c C-v p" 'babel-tangle-preview)
(define-key markdown-mode-map "C-c C-v k" 'babel-remove-result)
(define-key markdown-mode-map "C-c C-v r" 'babel-reset-environment)
(define-key markdown-mode-map "C-c C-v s" 'markdown-select-code-body)
(for-each (lambda (c) (put c 'evil-repeat 'abort))
          '(markdown-ctrl-c-ctrl-c babel-execute-src-block babel-execute-buffer babel-remove-result babel-reset-environment
                                   babel-tangle babel-tangle-preview babel-tangle-arm-on-save babel-tangle-disarm-on-save markdown-select-code-body))

(provide 'babel)
;;; babel.scm ends here
