;;; help.scm --- describe procedures, variables and bindings, and list buffers

(define help--reports (make-string-hash-table))

(define (help--name definition)
  (cond ((symbol? definition) (symbol->string definition))
        ((procedure? definition) (or (procedure-name definition) "anonymous"))
        (else (format #f "~s" definition))))

(define (help--report name groups notice)
  (let* ((old (hash-table-ref/default help--reports name #f))
         (buffer (if (memq old (buffer-list)) old (get-buffer-create (generate-new-buffer-name name)))))
    (hash-table-set! help--reports name buffer)
    (with-current-buffer buffer
      (unless (eq? (major-mode) 'special-mode) (special-mode))
      (widen)
      (parameterize ((inhibit-read-only #t)) (apply buffer-set-table! groups))
      (set-buffer-read-only! #t)
      (set-mark #f)
      (goto-char (point-min)))
    (pop-to-buffer buffer)
    (when notice (message notice)))
  #f)

(define (help--one-column text-or-column)
  (vector (vector (if (and (string? text-or-column) (string-contains text-or-column "\n"))
                      (list->vector (string-split text-or-column #\newline)) text-or-column) #f)))

(define (help--text text notice)
  (let* ((lines (string-split text #\newline))
         (rows (if (string-suffix? "\n" text) (reverse (cdr (reverse lines))) lines)))
    (help--report "*Help*" (list (help--one-column (list->vector rows))) notice)))

(define (evil--show-help-text text)
  "Show TEXT in the *Help* buffer."
  (help--text text "q returns to the previous buffer"))

(define (help--signature name args)
  (cond ((not args) (format #f "(~a)" name))
        ((string? args) (if (string=? args "") (format #f "(~a)" name) (format #f "(~a ~a)" name args)))
        (else (format #f "~s" (cons (string->symbol name) args)))))

(define (help--keys keys introduction)
  (if (null? keys) "" (format #f "~a~a.\n\n" introduction (string-join keys ", "))))

(define (help--runtime runtime args native)
  (case runtime
    ((server) "It runs on the server.\n\n")
    ((frame) "It runs in frames.\n\n")
    ((both) "It runs in every runtime.\n\n")
    (else (if (and (string? args) (not native)) "It runs in every runtime.\n\n" ""))))

(define (help--native native)
  (if (not native) ""
      (let ((min (vector-ref native 1)) (max (vector-ref native 2)))
        (format #f "It runs in this native editor; loaded from ~a.\nArity: ~a.\n\n" (vector-ref native 0)
                (cond ((not max) (format #f "~a or more" min))
                      ((= min max) min)
                      (else (format #f "~a to ~a" min max)))))))

(define (help--details definition name info)
  (let* ((f (vector-ref info 0)) (args (vector-ref info 1)) (runtime (vector-ref info 2))
         (native (vector-ref info 3)) (advice (vector-ref info 4)) (properties (vector-ref info 5))
         (canonical (procedure-name f))
         (kind (cond (native "a native module primitive")
                     ((string? args) "a built-in procedure written in JavaScript")
                     (else "a procedure defined in Scheme"))))
    (string-append
     (if (and canonical (not (string=? canonical name))) (format #f "~a is an alias for ‘~a’.\n\n" name canonical) "")
     (format #f "~a is ~a~a.\n\n" name (if (command? f) "an interactive command, " "") kind)
     (help--runtime runtime args native) (help--native native)
     (help--keys (where-is-internal definition) "It is bound to ")
     (help--signature name args) "\n\n" (or (procedure-documentation f) "Not documented.") "\n"
     (if (zero? (vector-length advice)) ""
         (string-append "\nThis procedure has advice:\n"
                        (string-join (map (lambda (row) (format #f "  ~a ~a" (vector-ref row 0) (help--name (vector-ref row 1))))
                                          (vector->list advice)) "\n")))
     (if (zero? (vector-length properties)) ""
         (string-append "\nProperties: "
                        (string-join (map (lambda (row) (format #f "~a = ~s" (vector-ref row 0) (vector-ref row 1)))
                                          (vector->list properties)) ", ") "\n")))))

(define (help--describe definition heading)
  (let ((name (help--name definition)) (window (selected-window)) (origin (window-buffer)))
    (if (and (symbol? definition) (macro? definition))
        (help--text (format #f "~a~a is a macro.\n\n~a\n" heading name (or (variable-documentation definition) "Not documented.")) "Type q to close")
        (call-with-procedure-info
         definition
         (lambda (info)
           ;; A native doc read must not open help in a window reused while it was waiting.
           (if (not (and (eq? window (selected-window)) (eq? origin (window-buffer)))) #f
               (help--text (string-append heading (if info (help--details definition name info)
                                                      (format #f "~a is not defined as a procedure." name)))
                           "Type q to close")))))))

(define-command (describe-function function)
  "Show the documentation of FUNCTION."
  (interactive "aDescribe function: ")
  (help--describe function ""))

(define-command (describe-variable variable)
  "Show the value and documentation of VARIABLE."
  (interactive "vDescribe variable: ")
  (help--text (format #f "~a’s value is ~a\n\n~a\n" variable
                      (if (bound? variable) (format #f "~s" (global-ref variable)) "unbound")
                      (or (variable-documentation variable) "Not documented as a variable.")) "Type q to close"))

(define-command (describe-key key)
  "Show which command KEY runs, with its documentation."
  (interactive "kDescribe key: ")
  (let ((rows (active-bindings (window-buffer) key)))
    (if (zero? (vector-length rows)) (begin (message "~a is undefined" key) #f)
        (let* ((row (vector-ref rows 0)) (definition (vector-ref row 1)))
          (help--describe definition (format #f "~a runs the command ~a (found in ~a).\n\n"
                                             key (help--name definition) (vector-ref row 2)))))))

(define-command (describe-key-briefly key)
  "Show which command KEY runs in the echo area."
  (interactive "kDescribe key briefly: ")
  (let ((rows (active-bindings (window-buffer) key)))
    (if (zero? (vector-length rows)) (message "~a is undefined" key)
        (message "~a runs the command ~a" key (vector-ref (vector-ref rows 0) 1))))
  #f)

(define-command (where-is command)
  "Show the keys that run COMMAND."
  (interactive "CWhere is command: ")
  (let ((keys (where-is-internal command)))
    (if (null? keys) (message "~a is not on any key" (help--name command))
        (message "~a is on ~a" (help--name command) (string-join keys ", "))))
  #f)

(define-command (describe-bindings)
  "List every key binding active in the current buffer."
  (let* ((buffer (window-buffer))
         (groups (list (help--one-column "") (help--one-column (format #f "Key bindings for ~a" (buffer-name buffer))))))
    (vector-for-each
     (lambda (group)
       (let ((owner (vector-ref group 0)) (rows (vector-ref group 1)))
         (set! groups (cons (help--one-column owner) groups))
         (set! groups (cons (help--one-column (make-string (string-length owner) #\-)) groups))
         (set! groups (cons (vector (vector (table-column rows 0 "%-18s") #f)
                                    (vector (table-column rows 1 help--name) #f)) groups))
         (set! groups (cons (help--one-column "") groups))))
     (active-bindings buffer 'grouped))
    (help--report "*Help*" (reverse groups) "Type q to close")))

(define-command (list-buffers)
  "Show a list of buffers."
  (let* ((selected (window-buffer))
         (visible (filter (lambda (b) (not (string-prefix? " " (buffer-name b)))) (buffer-list)))
         (rows (map (lambda (b)
                      (format #f "~a~a~a %-18s %7d  %-17s ~a"
                              (if (eq? b selected) "." " ") (if (buffer-read-only? b) "%" " ")
                              (if (buffer-modified? b) "*" " ") (buffer-name b) (buffer-size b #t)
                              (buffer-mode-name b) (or (buffer-file-name b) "")))
                    visible)))
    (help--report "*Buffer List*"
                  (list (help--one-column "CRM Buffer                Size  Mode              File")
                        (help--one-column "--- ------                ----  ----              ----")
                        (help--one-column (if (null? rows) #() (list->vector (string-split (string-join rows "\n") #\newline))))) #f)))

(define-command (view-messages)
  "Show the *Messages* buffer."
  (let* ((name "*Messages*")
         (buffer (find (lambda (b) (and (not (excerpt-buffer? b)) (string=? name (buffer-name b)))) (buffer-list))))
    (set-window-buffer (selected-window) (or buffer (get-buffer-create (generate-new-buffer-name name)))))
  #f)

(define-command (describe-browser-keys)
  "List the keys the browser keeps for itself and their alternatives (R9.8). The installed app (PWA) gets most of them."
  (help--text
   (string-append
    "Keys the browser keeps (they never reach Edwin in a tab; the installed app gets most of them):\n\n"
    (string-join
     (map (lambda (row) (apply format #f "%-20s %-34s ~a" row))
          '(("Key" "The browser" "Instead")
            ("C-w" "closes the tab" "C-<backspace> or M-DEL deletes a word; in Evil, C-w in Insert state works only in the installed app")
            ("C-t" "opens a tab" "C-x C-t (transpose-lines) is reachable; use M-x transpose-chars")
            ("C-n" "opens a window" "use <down> or j; C-x b for buffers")
            ("C-q" "quits the browser (some)" "use M-x quoted-insert")
            ("C-S-v" "the browser pastes" "the pasted text goes to the buffer, as a paste event")
            ("M-<left> M-<right>" "history navigation (some browsers)" "use M-b and M-f, or C-<left> and C-<right>")
            ("F1 ... F12" "browser functions (some)" "rebind with (global-set-key \"<f5>\" ...) where the browser lets the key through")))
     "\n")
    (format #f "\n\nThe board leader (~a) is released to the page: set-mark-command stays on C-@.\n" (frame-released-key)))
   "Type q to close"))

(define-command (edwin-getting-started)
  "Show the Vim quick reference and examples for scripting Edwin in Scheme."
  (help--text
   "Edwin: a small Emacs in the browser, scripted in Scheme, driven by Vim keys.

You are in Normal state.  i a o enter Insert state; ESC returns.
Motions: h j k l w b e 0 $ gg G f t % { }   Search: / ? n N * #
Operators take a motion or text object: dw ci( yap >ip gUiw
Visual: v V C-v.  Repeat: .   Macros: qa ... q @a   Undo: u C-r
Ex: :w :e file :b name :s/a/b/g :%s :g/re/d :normal :sort :ls :h

Every key runs a Scheme procedure.  evil.scm defines the Vim layer,
emacs.scm the plain Emacs commands, init.scm your settings and the
SPC leader keys (SPC f f, SPC b b, SPC h k ...).  Open one with
:e evil.scm, change it, then :w and :source.
In the browser, C-z switches the buffer between Evil and plain Emacs keys.

Try the examples in a Scheme buffer (M-x scheme-interaction-mode).
Evaluate Scheme: put point on a closing paren and press C-x C-e,
press C-j to insert the value, or type :(+ 1 2) at the ex prompt.

(+ 1 2 3)

(define-command (shout count)
  \"Upcase the next COUNT words, then say so.\"
  (interactive \"<c>\")
  (let ((n (or count 1)))
    (upcase-word n)
    (message \"Shouted ~a word~a\" n (if (= n 1) \"\" \"s\"))))

(evil-define-key 'normal 'global \"SPC s\" 'shout)
"
   "Type q to close"))

(for-each set-command-cooperative! '(describe-function describe-key))

(provide 'help)
