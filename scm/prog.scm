;;; prog.scm: prog-mode, the mode every programming language's mode derives from, and define-language,
;;; which declares one language: the files that open in it, its comment syntax and its indent width; and
;;; define-formatter, which names the program format-buffer runs on a mode's buffers, and
;;; format-on-save-modes, the languages formatted before each save.
;;;
;;; A language's mode is a define-derived-mode of prog-mode, so it has the usual NAME-map and NAME-hook, and
;;; prog-mode-hook runs in every one of them. Visiting a file turns its mode on (Ed.visit), so the indent width
;;; and the hooks apply to files opened by name as well as to M-x NAME. The file patterns go on
;;; auto-mode-alist, after the entries already there. Loads before init.scm, so the user's init.scm can
;;; declare a language again to change it.

(define-derived-mode prog-mode #f "Prog"
  "Major mode for program text: the parent of every mode define-language makes."
  #f)

(define languages '()
  "Each declared language, newest first: (MODE FILES INDENT TABS), INDENT #f and TABS 'inherit when not set.")

(define (language--check mode name files comment indent tabs)
  "Check the declaration's mode, name, file patterns, indent width and tab style. set-comment-syntax! checks COMMENT."
  (unless (symbol? mode)
    (error "define-language: the mode is not a symbol:" mode))
  (unless (and (string? name) (> (string-length name) 0))
    (error "define-language: the name is not a non-empty string for" mode name))
  (unless (and (pair? files) (list? files)
               (let all ((f files)) (or (null? f) (and (string? (car f)) (> (string-length (car f)) 0) (all (cdr f))))))
    (error "define-language: :files needs a non-empty list of regexp strings for" mode files))
  (for-each (lambda (re)
              (unless (ignore-errors (regexp re ""))
                (error "define-language: :files has a pattern that is not a JavaScript regexp for" mode re)))
            files)
  (unless (or (not indent) (and (exact-integer? indent) (> indent 0)))
    (error "define-language: :indent is neither #f nor a positive integer for" mode indent))
  (unless (or (eq? tabs 'inherit) (boolean? tabs))
    (error "define-language: :indent-tabs must be a boolean or 'inherit for" mode tabs))
  (unless (or (not comment) (pair? comment))
    (error "define-language: :comment needs a list (LINE [BLOCK-START BLOCK-END]) for" mode comment)))

(define (language--declare! mode name options)
  "Record MODE's language, shown as NAME. Its language and comment syntax replace earlier declarations, and
its file patterns replace earlier ones on auto-mode-alist, after the other entries."
  (let loop ((o options) (files #f) (comment #f) (indent #f) (tabs 'inherit))
    (cond ((null? o)
           (language--check mode name files comment indent tabs)
           ;; With no :comment the mode takes prog-mode's lookup, not an earlier declaration's.
           (if comment
               (apply set-comment-syntax! mode comment)
               (set! comment-syntaxes (filter (lambda (e) (not (eq? (car e) mode))) comment-syntaxes)))
           (set! languages (cons (list mode files indent tabs)
                                 (filter (lambda (l) (not (eq? (car l) mode))) languages)))
           (set! auto-mode-alist
                 (append (filter (lambda (e) (not (eq? (cdr e) mode))) auto-mode-alist)
                         (map (lambda (re) (cons re mode)) files))))
          ((not (pair? (cdr o))) (error "define-language: a keyword without a value for" mode (car o)))
          ((eq? (car o) :files) (loop (cddr o) (cadr o) comment indent tabs))
          ((eq? (car o) :comment) (loop (cddr o) files (cadr o) indent tabs))
          ((eq? (car o) :indent) (loop (cddr o) files comment (cadr o) tabs))
          ((eq? (car o) :indent-tabs) (loop (cddr o) files comment indent (cadr o)))
          (else (error "define-language: unknown option for" mode (car o))))))

(define (language--set-up mode)
  "Apply MODE's declared indentation settings to the current buffer."
  (let ((l (assq mode languages)))
    (when l
      (let ((w (caddr l)) (tabs (cadddr l)))
        (when w
          (setq-local tab-width w)
          (setq-local evil-shift-width w))
        (unless (eq? tabs 'inherit) (setq-local indent-tabs-mode tabs))))))

(define-macro (define-language mode name . rest)
  "(define-language MODE NAME :files REGEXPS [:comment (LINE [BLOCK-START BLOCK-END])] [:indent N] [:indent-tabs TABS] BODY...)
declares a language: MODE, shown as NAME, derives from prog-mode; a file whose name matches one of REGEXPS
(JavaScript regexps, tried on the name as given) opens in it; :comment is its set-comment-syntax!; :indent N
sets TAB's stops and > and < to N columns, and :indent-tabs sets indent-tabs-mode (#t, #f, or 'inherit). BODY runs
each time the mode is turned on, after prog-mode's. The option values are evaluated. Declaring MODE again replaces all of it."
  (let loop ((r rest) (kw '()))
    (if (and (pair? r) (keyword? (car r)))
        (if (pair? (cdr r))
            (loop (cddr r) (cons (cadr r) (cons (car r) kw)))
            (error "define-language: a keyword without a value for" mode (car r)))
        (let ((nm (gensym "name")))
          `(let ((,nm ,name))
             (language--declare! ',mode ,nm (list ,@(reverse kw)))
             (define-derived-mode ,mode prog-mode ,nm (language--set-up ',mode) ,@r)
             ',mode)))))

;;;; The languages (from the desktop's init-prog.el, and those the plan's later packages name)

;; Indent widths follow each language's usual formatter (rustfmt, alejandra, black, prettier, terraform fmt,
;; just --fmt, the Google Java style init-prog.el formats with). Go indents with tabs, as gofmt does: a level of
;; its indent rules (src/syntax.ts) is a tab. GDScript's formatter uses tabs too; here it takes spaces.
(define-language rust-mode "Rust" :files '("\\.rs$") :comment '("//" "/*" "*/") :indent 4)
(define-language nix-mode "Nix" :files '("\\.nix$") :comment '("#" "/*" "*/") :indent 2)
(define-language go-mode "Go" :files '("\\.go$") :comment '("//" "/*" "*/") :indent 4 :indent-tabs #t)
(define-language c-mode "C" :files '("\\.[ch]$") :comment '("//" "/*" "*/") :indent 4)
(define-language c++-mode "C++" :files '("\\.(cc|cpp|cxx|hh|hpp|hxx)$") :comment '("//" "/*" "*/") :indent 4)
(define-language java-mode "Java" :files '("\\.java$") :comment '("//" "/*" "*/") :indent 2)
(define-language csharp-mode "C#" :files '("\\.cs$") :comment '("//" "/*" "*/") :indent 4)
(define-language python-mode "Python" :files '("\\.pyi?$") :comment '("#") :indent 4)
(define-language js-mode "JavaScript" :files '("\\.(js|mjs|cjs|jsx)$") :comment '("//" "/*" "*/") :indent 2)
(define-language typescript-mode "TypeScript" :files '("\\.(ts|mts|cts)$") :comment '("//" "/*" "*/") :indent 2)
(define-language tsx-mode "TSX" :files '("\\.tsx$") :comment '("//" "/*" "*/") :indent 2)
;; JSON has no comments; // is the one JSONC files (tsconfig.json, editor settings) take, as Emacs's
;; js-json-mode has it.
(define-language json-mode "JSON" :files '("\\.jsonc?$" "(^|/)flake\\.lock$") :comment '("//") :indent 2)
(define-language yaml-mode "YAML" :files '("\\.ya?ml$") :comment '("#") :indent 2)
(define-language toml-mode "TOML" :files '("\\.toml$") :comment '("#") :indent 2)
(define-language sh-mode "Shell" :files '("\\.(sh|bash)$" "(^|/)\\.envrc$") :comment '("#") :indent 2)
(define-language terraform-mode "Terraform" :files '("\\.(tf|tfvars|tofu)$") :comment '("#" "/*" "*/") :indent 2)
(define-language gdscript-mode "GDScript" :files '("\\.gd$") :comment '("#") :indent 4)
(define-language just-mode "Just" :files '("(^|/)\\.?[jJ][uU][sS][tT][fF][iI][lL][eE]$" "\\.just$") :comment '("#") :indent 4)
(define-language meson-mode "Meson" :files '("(^|/)meson\\.build$" "(^|/)meson(_options\\.txt|\\.options)$") :comment '("#") :indent 4)
(define-language nasm-mode "NASM" :files '("\\.nasm$") :comment '(";") :indent 4)
(define-language nginx-mode "Nginx" :files '("(^|/)nginx\\.conf$" "/nginx/.+\\.conf$") :comment '("#") :indent 4)
(define-language typst-mode "Typst" :files '("\\.typ$") :comment '("//" "/*" "*/") :indent 2)

;; The Lisps besides Edwin's own Scheme (scheme-mode, .scm .ss .sld): each mode is read as its dialect (lisp-dialect)
;; by the lexer, the bracket guard, the list motions, = and consult-imenu, its indentation that of its Emacs mode
;; (src/editor-core.ts, lispIndentFor), so no :indent. Racket is read as Scheme; .edn as Clojure; ClojureScript and
;; .cljc are Clojure too. None evaluates its code: C-M-x and C-c C-b stay Edwin Scheme's (scheme-mode-map).
(define-language emacs-lisp-mode "ELisp" :files '("\\.el$") :comment '(";;"))
(define-language lisp-mode "Lisp" :files '("\\.(lisp|lsp|cl|asd)$") :comment '(";;" "#|" "|#"))
(define-language clojure-mode "Clojure" :files '("\\.(clj|cljs|cljc|edn)$") :comment '(";;"))
(define-language racket-mode "Racket" :files '("\\.rkt$") :comment '(";;" "#|" "|#"))

;;;; Language editing in logical fence bodies

(define (fence-language-mode label)
  "Return the editing mode for the info-string language LABEL, or #f for a language without an editing mode."
  (let ((mode (%fence-language-mode-name label)))
    (and mode (or (eq? mode 'scheme-mode) (assq mode languages)) mode)))

;; Use extensions known to identify the language of a sibling file. A few
;; recognized labels select a dialect within the same editing mode. No suffix
;; is inferred from a label or a regexp; Meson uses special filenames instead.
(define (fence-document-extension mode label)
  (case mode
    ((rust-mode) "rs") ((nix-mode) "nix") ((go-mode) "go")
    ((c-mode) "c") ((c++-mode) "cpp") ((java-mode) "java") ((csharp-mode) "cs")
    ((python-mode) "py") ((js-mode) "js") ((typescript-mode) "ts") ((tsx-mode) "tsx")
    ((json-mode) (if (string=? label "jsonc") "jsonc" "json"))
    ((yaml-mode) "yaml") ((toml-mode) "toml")
    ((sh-mode) (if (string=? label "zsh") "zsh" "sh"))
    ((terraform-mode) (if (string=? label "hcl") "hcl" "tf"))
    ((gdscript-mode) "gd") ((just-mode) "just") ((nasm-mode) "nasm")
    ((nginx-mode) "conf") ((typst-mode) "typ")
    ((scheme-mode) "scm") ((emacs-lisp-mode) "el") ((lisp-mode) "lisp") ((racket-mode) "rkt")
    ((clojure-mode)
     (cond ((string=? label "cljs") "cljs")
           ((string=? label "cljc") "cljc")
           ((string=? label "edn") "edn")
           (else "clj")))
    (else #f)))

(define (fence-language-setup mode)
  "Set up the current fileless fence buffer as MODE, without running mode bodies, hooks or file-visit logic."
  (set-major-mode! mode)
  (language--set-up mode)
  (when (lisp-buffer?) (setq-local lispy-enabled #t))
  mode)

(define (fence-editing-key key state)
  "Fallback binding for KEY in an editing STATE (#f for Emacs keys without Evil); otherwise #f."
  (let ((insert? (memq state '(insert replace))))
    (and (or insert? (not state) (eq? state 'emacs))
         (cond ((string=? key "TAB") 'indent-for-tab-command)
               ((string=? key "RET") (if insert? 'evil-newline-and-indent 'newline))
               (else #f)))))

(define (fence-container-commands)
  "Commands whose container binding takes priority over a fence language binding."
  '(save-buffer write-file save-buffers-kill-terminal revert-buffer
                evil-write evil-write-all evil-save-and-quit evil-save-modified-and-close evil-save-and-quit-all
                undo undo-redo evil-undo evil-redo
                eldoc xref-find-definitions xref-find-references eglot eglot-reconnect eglot-shutdown
                babel-execute-src-block babel-execute-buffer babel-remove-result babel-reset-environment babel-tangle
                babel-tangle-preview
                markdown-select-code-body markdown-edit-code-body excerpt-visit-source))

(define (fence-editing-commands)
  "Editing commands that operate on one logical fence body, including named invocations."
  '(self-insert-command clipboard-yank system-clipboard-yank primary-yank yank yank-pop
                        newline open-line indent-for-tab-command lisp-indent-line indent-region format-buffer
                        indent-rigidly dedent-region notes-insert-date
                        fill-paragraph fill-region evil-fill evil-fill-and-keep-point
                        markdown-outline-enter markdown-insert-tab markdown-outdent-list markdown-toggle-checkbox
                        markdown-todo-cycle markdown-todo-cycle-backward
                        eglot-rename eglot-code-actions eglot-code-action-quickfix eglot-code-action-organize-imports
                        eglot-format-buffer eglot-format-region
                        delete-char delete-backward-char delete-forward-char kill-line kill-word backward-kill-word kill-region
                        transpose-chars transpose-words transpose-lines
                        delete-horizontal-space just-one-space delete-trailing-whitespace
                        upcase-region downcase-region capitalize-region upcase-word downcase-word capitalize-word comment-line
                        move-beginning-of-line move-end-of-line next-line previous-line scroll-up-command scroll-down-command
                        evil-scroll-down evil-scroll-up evil-scroll-page-down evil-scroll-page-up
                        evil-scroll-line-down evil-scroll-line-up
                        forward-sexp backward-sexp backward-up-list up-list down-list forward-list backward-list
                        beginning-of-defun end-of-defun transpose-sexps kill-sexp
                        lispy-slurp lispy-barf lispy-raise-sexp lispy-raise-list lispy-splice lispy-split lispy-join
                        lispy-convolute-sexp lispy-clone lispy-wrap-round
                        evil-newline-and-indent evil-open-below evil-open-above evil-jump-item
                        evil-insert evil-append evil-insert-line evil-append-line evil-enter-replace-state
                        evil-normal-state evil-emacs-state evil-visual-insert evil-visual-append
                        evil-delete evil-change evil-yank evil-delete-char evil-delete-backward-char evil-substitute
                        evil-delete-line evil-change-line evil-change-whole-line evil-yank-line
                        evil-delete-whole-lines evil-change-whole-lines evil-yank-whole-lines
                        evil-shift-right evil-shift-left evil-shift-right-line evil-shift-left-line evil-indent evil-comment-operator
                        evil-replace-char evil-replace-region evil-replace-backspace evil-delete-backward-word evil-delete-back-to-indentation
                        evil-upcase evil-downcase evil-invert-char evil-invert-case evil-rot13 evil-increment evil-decrement
                        evil-join evil-join-whitespace evil-join-lines evil-paste-before evil-paste-after evil-visual-paste
                        evil-paste-from-register evil-surround-region evil-surround-delete evil-surround-change
                        isearch-forward isearch-backward
                        query-replace replace-string evil-ex-substitute evil-ex-repeat-substitute
                        evil-ex-global evil-ex-vglobal evil-ex-print
                        evil-search-forward evil-search-backward evil-search-next evil-search-previous
                        evil-search-word-forward evil-search-word-backward
                        occur highlight-all
                        completion-at-point corfu-next corfu-previous corfu-insert corfu-quit yas-expand yas-insert-snippet))

(define (excerpt-list-block-commands)
  "Visual block plans that need both displayed corners in a raw excerpt list."
  '(evil-delete evil-change evil-upcase evil-downcase evil-invert-case evil-rot13
                evil-replace-region evil-visual-paste))

;;;; Formatters: format-buffer (SPC b f) runs the buffer's mode's formatter. The host (src/format.ts) keeps
;;;; the argv, the launch and the line diff; the commands, format-on-save-mode and what is said are here.

(define (define-formatter modes command)
  "(define-formatter MODES COMMAND) makes COMMAND the formatter format-buffer runs in buffers of MODES (a mode, or
a list of modes). COMMAND is an argv: a list of strings, the program first (found on PATH, and on the PATH the
directory's direnv gives), and the symbol file anywhere for the buffer's file name, absolute. The formatter gets
the buffer's text on its standard input and prints it formatted on its standard output; it runs in the file's
directory, only with project trust. #f for COMMAND takes MODES' formatter away. Declaring a mode again replaces
its formatter. Skipped, with a message, while the image replays."
  (%format-declare modes command))

;; Each reads its standard input and writes its standard output, and finds its own settings from the file's
;; directory, settings that are data only (.editorconfig, rustfmt.toml, pyproject.toml, .clang-format): no
;; prettier, which loads a repository's prettier.config.js and plugins and so runs its code. Nix's is alejandra
;; (the owner's choice). rustfmt is told the 2021 edition, since on its standard input it cannot read Cargo.toml's
;; and would take 2015's, which does not parse async fn; the flag beats a rustfmt.toml's edition.
(define-formatter 'nix-mode '("alejandra" "--quiet" "-"))
(define-formatter 'rust-mode '("rustfmt" "--edition=2021" "--emit=stdout" "--quiet"))
(define-formatter 'go-mode '("gofmt"))
(define-formatter 'python-mode '("black" "--quiet" "-"))
(define-formatter '(c-mode c++-mode) '("clang-format" "--assume-filename" file))
(define-formatter 'sh-mode '("shfmt" "--filename" file))

(define-command (format-buffer)
  "Format the buffer with its major mode's formatter (define-formatter), run in the file's directory with the buffer's text on its standard input (SPC b f). Its output takes the buffer's place line by line, so point stays on an unchanged line (past 1000 changed lines, on its line number); nothing changes when it fails."
  (let* ((name (buffer-name))
         (r (%format-buffer))
         (kind (vector-ref r 0)) (prog (vector-ref r 1)))
    (message "~a" (case kind
                    ((formatted) (string-append "Formatted " name " with " prog))
                    ((unchanged) (string-append name " is formatted already (" prog ")"))
                    (else (string-append (vector-ref r 2) "; the buffer is left as it was"))))
    (eq? kind 'formatted)))
(set-command-cooperative! 'format-buffer)

;; Format on save: off in every language unless its mode is listed here.
(define format-on-save-modes '()
  "The major modes whose buffers turn format-on-save-mode on as the mode starts, so that a save typed by the user
(SPC f s, C-x C-s, :w, :wq, :x, ZZ, :wa) runs format-buffer first in a trusted project.
Empty: no language formats on save unless listed, as in (set! format-on-save-modes '(nix-mode rust-mode))
in init.scm. Buffers already open keep their state; M-x format-on-save-mode turns it on or off in one buffer.")

(define-minor-mode format-on-save-mode
  "Toggle formatting this buffer with its mode's formatter (format-buffer) before a save typed by the user: SPC f s, C-x C-s, :w, :wq, :x, ZZ, :wa. format-on-save-modes turns it on per language. The state is format-on-save-enabled."
  :pretty "Format on save")

(define (format-on-save--turn-on)
  "On prog-mode-hook: turn format-on-save-mode on when the buffer's major mode is in format-on-save-modes."
  (when (memq (major-mode) format-on-save-modes) (format-on-save-mode 1)))

(add-hook! 'prog-mode-hook format-on-save--turn-on)

(define (format-on-save--current args) (list (current-buffer)))
(define format-on-save-commands
  (list (cons 'save-buffer format-on-save--current)
        (cons 'evil-write (lambda (args)
                            (if (or (null? args) (not (car args)) (null? (car args))) (list (current-buffer)) '())))
        (cons 'evil-save-and-quit format-on-save--current)
        (cons 'evil-save-modified-and-close
              (lambda (args) (if (buffer-modified-p) (list (current-buffer)) '())))
        (cons 'evil-write-all (lambda (args) (buffer-list)))
        (cons 'evil-save-and-quit-all (lambda (args) (buffer-list))))
  "The commands whose saves format first, each with a procedure from the command's arguments to the buffers it saves.
Only a command the user runs formats (the command loop asks before running it); a save from code formats nothing.
:w FILE writes a copy and formats nothing. A typed save-buffer, and a save from an excerpt list, format the buffer
the save approved, whatever the procedure returns; without its entry they format nothing.")

(define (format-on-save-buffer? buffer)
  "Whether a save formats BUFFER first: format-on-save-mode is on in it, it is modified and writable, and
%format-ready? (its mode has a formatter, it visits a file on this machine, processes can start here)."
  (and (minor-mode-active-p 'format-on-save-mode buffer)
       (buffer-modified-p buffer)
       (not (buffer-read-only? buffer))
       (%format-ready? buffer)))

(define (format-on-save-report failures)
  "Say, once the save is done, why each of FAILURES, pairs of a buffer's name and what went wrong, was saved unformatted."
  (message "~a" (string-join (map (lambda (f) (string-append (cdr f) "; " (car f) " is saved as it was")) failures)
                             "; ")))

;;;; ws-butler: trailing blanks removed on save from the lines that changed, and from no others

(define (delete-trailing-blanks ranges)
  "Remove trailing spaces and tabs from the specified inclusive line RANGES, in one change."
  (let* ((lo (point-min)) (hi (point-max))
         (first (line-number-at-pos lo)) (last (line-number-at-pos hi))
         (edits '()) (done (- first 1)))
    (save-excursion
      (for-each
       (lambda (range)
         (let ((start (max (+ done 1) (car range))) (stop (min last (cdr range))))
           (when (<= start stop)
             (goto-char (%absolute-line-position start))
             (do ((line start (+ line 1))) ((> line stop))
               (let ((beg (max lo (line-beginning-position)))
                     (end (line-end-position)))
                 (when (<= end hi)
                   (goto-char end)
                   (skip-chars-backward " \t" beg)
                   (when (< (point) end) (set! edits (cons (vector (point) end "") edits)))))
               (when (< line stop) (forward-line 1)))
             (set! done stop))))
       ranges))
    (apply-buffer-edits! (list->vector (reverse edits)))))

(define ws-butler-mode #t
  "Non-#f: saving a programming buffer (a mode derived from prog-mode) or a Scheme buffer removes the trailing
spaces and tabs of the lines that differ from its file (buffer-changed-lines) and leaves the other lines as they are.")

(define (ws-butler--before-save)
  "On before-save-hook: with ws-butler-mode on, trim the changed lines of a modified, writable programming or
Scheme buffer."
  (when (and ws-butler-mode
             (buffer-modified-p)
             (not (buffer-read-only?))
             (or (derived-mode-p 'prog-mode) (lisp-buffer?)))
    (let ((ranges (buffer-changed-lines)))
      (when (pair? ranges) (delete-trailing-blanks ranges)))))

(add-hook! 'before-save-hook ws-butler--before-save)
