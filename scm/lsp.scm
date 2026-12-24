;;; lsp.scm: language server declarations and cross-reference navigation.
;;; src/lsp.ts owns the sessions, transport, document snapshots, location decoding
;;; and verified local file/body access. The navigation commands below decide what
;;; to show and visit, and share their return history with the workspace picker.

(define (define-language-server name . options)
  "(define-language-server NAME :modes MODES :command ARGV [:settings SETTINGS]) declares the language server NAME
(a symbol) for the major modes MODES (a non-empty list of symbols), run as ARGV (a non-empty list of strings, the
program first). Untrusted projects use only absolute executables resolved outside the project with a clean
environment; trusted ones may use their allowed direnv PATH. Visiting a file in one of MODES starts the server
for its project (one process per project); M-x eglot does so in the current buffer.
SETTINGS are the server's settings, given to it when it asks (workspace/configuration) and once it is initialized
(workspace/didChangeConfiguration): JSON as Scheme (an alist with symbol keys an object, a vector or another list an
array, a string, a number, #t or #f), or a procedure of the project's root that gives them, called when the
server is started in a root (again by eglot-reconnect; not when it is started again after a crash). Declaring
NAME again replaces it; of two servers for one mode the one declared last is used. A missing or malformed option
signals lsp-error. Skipped, with a message, while the image replays."
  (let loop ((o options) (modes #f) (command #f) (settings '()))
    (cond ((null? o)
           (unless modes (signal 'lsp-error "define-language-server: no :modes for" name))
           (unless command (signal 'lsp-error "define-language-server: no :command for" name))
           (apply %lsp-declare name modes command settings))
          ((not (pair? (cdr o))) (signal 'lsp-error "define-language-server: a keyword without a value for" name (car o)))
          ((eq? (car o) :modes) (loop (cddr o) (cadr o) command settings))
          ((eq? (car o) :command) (loop (cddr o) modes (cadr o) settings))
          ((eq? (car o) :settings) (loop (cddr o) modes command (list (cadr o))))
          (else (signal 'lsp-error "define-language-server: unknown option for" name (car o))))))

;;; The servers of the owner's languages (his Emacs's init-prog.el, and eglot's own table for the rest), each
;;; resolved when the server starts, according to the project trust policy. Standalone edwin's
;;; init.scm declares one again to change it, or another for the same modes. An edwinclient frame has no init.scm
;;; of its own (edwind's is evaluated as the image replays, where a declaration is skipped): there this table is
;;; the one used, and changing it means changing this file.

;; S as a Nix string literal: its \, ", $ and newlines escaped, so no directory's name is read as Nix code.
(define (lsp--nix-string s)
  (string-append "\""
                 (string-replace (string-replace (string-replace (string-replace s "\\" "\\\\") "\"" "\\\"") "$" "\\$")
                                 "\n" "\\n")
                 "\""))

;; nixd's settings in ROOT: the nixpkgs its completions come from, ROOT's flake's when ROOT is a git repository
;; (a .git: a directory, or a worktree's file) with a flake.nix, else <nixpkgs>, as the owner's Emacs gave it.
;; getFlake on a path copies it into the store, world-readable: of a git repository the tracked files, which are
;; the flake; of any other directory (a .jj-only repository, or a directory with no repository, the root of a file
;; outside one) everything in it, untracked files and all, so those get <nixpkgs>. A ROOT whose name holds a ? or a
;; # gets <nixpkgs> too: getFlake reads its argument as a flake reference, where those begin a query and a fragment.
(define (lsp--nixd-settings root)
  (list (list 'nixd
              (list 'nixpkgs
                    (cons 'expr
                          (if (and (file-exists? (string-append root "/.git"))
                                   (file-exists? (string-append root "/flake.nix"))
                                   (not (string-index root #\?))
                                   (not (string-index root #\#)))
                              (string-append "import (builtins.getFlake " (lsp--nix-string root) ").inputs.nixpkgs { }")
                              "import <nixpkgs> { }"))))))

(define-language-server 'nixd :modes '(nix-mode) :command '("nixd") :settings lsp--nixd-settings)
(define-language-server 'rust-analyzer :modes '(rust-mode) :command '("rust-analyzer"))
(define-language-server 'gopls :modes '(go-mode) :command '("gopls"))
(define-language-server 'pyright :modes '(python-mode) :command '("pyright-langserver" "--stdio"))
(define-language-server 'terraform-ls :modes '(terraform-mode) :command '("terraform-ls" "serve"))
(define-language-server 'clangd :modes '(c-mode c++-mode) :command '("clangd"))
(define-language-server 'typescript-language-server :modes '(typescript-mode tsx-mode js-mode)
  :command '("typescript-language-server" "--stdio"))
;; harper reads English of one country at a time and marks the spelling of the others.
(defvar harper-dialect "British" "The English harper takes as right: British, American, Canadian, Australian or Indian.")
(define-language-server 'harper-ls :modes '(markdown-mode) :command '("harper-ls" "--stdio")
  :settings (lambda (root) `((harper-ls (dialect . ,harper-dialect)))))

;;;; Cross references

(define-derived-mode xref-mode special-mode "XREF"
  "Locations from a language server. RET visits a row, o shows it, C-c C-l reads the next page."
  (set-buffer-read-only! #t))
(unless (memq 'xref-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'xref-mode evil-motion-state-modes)))
(define-key xref-mode-map "C-c C-l" 'xref-next-page)
(evil-define-key 'motion 'xref-mode "C-c C-l" 'xref-next-page)

(defvar xref--history '())

(define (xref--push! place)
  (set! xref--history (cons place xref--history))
  (when (> (length xref--history) 50)
    (let* ((tail (list-tail xref--history 49)) (old (cadr tail)))
      (when (markerp old) (set-marker old #f))
      (set-cdr! tail '())))
  #f)

(define (xref--goto place)
  (%xref-navigate place 'current))

(define-command (xref-go-back)
  "Go back to the source of the last definition, reference list or workspace symbol (M-, or C-t)."
  (let loop ((entries xref--history))
    (when (null? entries) (user-error "At the start of the xref history"))
    (let* ((entry (car entries))
           (place (if (markerp entry)
                      (let ((b (marker-buffer entry)) (p (marker-position entry)))
                        (and p (memq b (buffer-list)) (cons b p)))
                      (entry))))
      (if (not place) (loop (cdr entries))
          (begin
            (xref--goto place)
            (let discard ()
              (let ((old (car xref--history)))
                (when (markerp old) (set-marker old #f))
                (set! xref--history (cdr xref--history))
                (unless (eq? old entry) (discard))))))))
  #f)

;; Location facts: #(raw-path line column printable-label access preview), one-based.
;; The host resolves the original row's identity, never a pathname supplied by a caller.
(define (xref--heading row)
  (string-append (vector-ref row 3)
                 (case (vector-ref row 4)
                   ((body) " [code body]") ((external) " [outside project]") (else ""))))

(define (xref--draw page)
  (let* ((raw (vector-ref page 1)) (paths (table-column raw 0))
         (rows (order-by-columns raw (map-columns hash-ref (column-index paths) paths)
                                 (table-column raw 1) (table-column raw 2)))
         (errors '()) (steps '()))
    (do ((i (- (vector-length rows) 1) (- i 1))) ((< i 0))
      (let ((row (vector-ref rows i)))
        (unless (eq? (vector-ref row 4) 'external)
          (let ((line (vector-ref row 1)) (text (vector-ref row 5)))
            (set! errors (cons (list (vector-ref row 0) line (vector-ref row 2)
                                     (if (string=? text "") (format "~a:~a" (xref--heading row) line) text)
                                     'utf-16) errors))
            (set! steps (cons row steps))))))
    ;; Scheme chooses the order. The host writes the corresponding text and binds
    ;; each line to its original location in the same revision of its own buffer.
    (let ((place (%xref-publish! page rows)) (steps (list->vector steps)))
      (next-error-set-list! errors "xref"
                            (cons 'prepare (lambda (i)
                                             (let ((dest (%xref-location (vector-ref steps i) #f)))
                                               (lambda () (xref--goto dest))))))
      (%xref-navigate place 'show)
      (window-text-start (capture-buffer-edit-target) 1))))

(define (xref--what kind)
  (case kind ((definition) "definitions") ((references) "references") ((declaration) "declarations")
        ((typeDefinition) "type definitions") ((implementation) "implementations")))

(define (xref--present page first? foreign rejected)
  (let* ((kind (vector-ref page 0)) (what (xref--what kind)) (rows (vector-ref page 1))
         (n (vector-length rows)) (more (vector-ref page 2))
         (skipped (if (zero? rejected) ""
                      (format "(skipped ~a unverified code body location~a)" rejected (if (= rejected 1) "" "s"))))
         (commit-origin (and first? (%xref-origin page))))
    (when (or (not first?) commit-origin)
      (cond ((zero? n)
             (cond ((> rejected 0) (user-error "No verified ~a in a live code body" what))
                   ((> foreign 0) (user-error "No ~a in a file: the server names ~a elsewhere" what foreign))
                   (else (user-error "No ~a found" what))))
            ((and first? (= n 1) (not more) (not (eq? kind 'references))
                  (not (eq? (vector-ref (vector-ref rows 0) 4) 'external)))
             (xref--goto (%xref-location (vector-ref rows 0) #f))
             (when (> rejected 0) (message "~a" skipped)))
            (else
             (xref--draw page)
             (message "~a ~a~a~a" n what (if (zero? rejected) "" (string-append " " skipped))
                      (if more " (C-c C-l for the next page)" ""))))
      (when commit-origin
        (let ((place (commit-origin))) (when place (xref--push! place))))))
  #f)

;; Empty wire pages can consist entirely of duplicates, malformed rows or non-file URIs.
;; Never publish them or record a jump. Each 'next is a separate cancellable input turn.
(define (xref--read doc page first? live?)
  (let loop ((page page) (foreign 0) (rejected 0))
    (when (and page (live?))
      (let ((more (vector-ref page 2))
            (foreign (+ foreign (vector-ref page 3))) (rejected (+ rejected (vector-ref page 4))))
        (if (and more (zero? (vector-length (vector-ref page 1))))
            (loop (language-request doc 'next more) foreign rejected)
            (xref--present page first? foreign rejected))))))

(define (xref--find kind)
  (let* ((target (%language-prepare)) (doc (and target (document-ref target))))
    (when doc
      (xref--read doc (language-request doc kind #()) #t (lambda () (document-at-point? doc)))))
  #f)

(define-command (xref-find-definitions)
  "Go to a single in-project definition at point (g d, M-.), or list the definitions."
  (xref--find 'definition))
(define-command (xref-find-references)
  "List references to the identifier at point, including its declaration (g r, M-?)."
  (xref--find 'references))
(define-command (eglot-find-declaration)
  "Visit or list the declarations of the identifier at point."
  (xref--find 'declaration))
(define-command (eglot-find-implementation)
  "Visit or list the implementations of the identifier at point."
  (xref--find 'implementation))
(define-command (eglot-find-typeDefinition)
  "Visit or list the definitions of the type at point."
  (xref--find 'typeDefinition))

(define-command (xref-next-page)
  "Replace this page of references with the next one (C-c C-l). RET and next-error use the new page."
  (let ((next (%xref-more)) (target (capture-buffer-edit-target)))
    (unless next (user-error "No more reference pages"))
    (let ((doc (car next)))
      (unwind-protect
       (xref--read doc (language-request doc 'next (cdr next)) #f
                   (lambda () (and (document-live? doc) (buffer-edit-target-live? target) (eq? next (%xref-more)))))
       (%xref-clear-more! next))))
  #f)

(define (xref--show-row select?)
  (%xref-navigate (%xref-location #f #t) (if select? 'show 'preview))
  #f)
(define-command (xref-goto-xref)
  "Visit the reference at point in the other window (RET)."
  (xref--show-row #t))
(define-command (xref-show-location-at-point)
  "Show the reference at point in the other window, leaving this list selected (o)."
  (xref--show-row #f))

(for-each set-command-cooperative!
          '(xref-find-definitions xref-find-references eglot-find-declaration
                                  eglot-find-implementation eglot-find-typeDefinition xref-next-page))

(provide 'lsp)
