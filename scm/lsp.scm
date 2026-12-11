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
(define-language-server 'harper-ls :modes '(markdown-mode) :command '("harper-ls" "--stdio"))

;;;; Cross references

(define-derived-mode xref-mode special-mode "XREF"
  "Locations from a language server. RET visits a row, o shows it, C-c C-l reads the next page."
  (set-buffer-read-only! #t))
(unless (memq 'xref-mode evil-motion-state-modes)
  (set! evil-motion-state-modes (cons 'xref-mode evil-motion-state-modes)))
(define-key xref-mode-map "C-c C-l" 'xref-next-page)
(evil-define-key 'motion 'xref-mode "C-c C-l" 'xref-next-page)

(defvar-local xref--slots #f) ; one genuine location per displayed row, #f for headings
(defvar-local xref--more #f)  ; only an unfinished listing holds (document . cursor)
(defvar xref--history '())

(define (xref--push! place)
  (set! xref--history (cons place xref--history))
  (when (> (length xref--history) 50)
    (let* ((tail (list-tail xref--history 49)) (old (cadr tail)))
      (when (markerp old) (set-marker old #f))
      (set-cdr! tail '())))
  #f)

(define (xref--goto place)
  (let ((w (selected-window)))
    (set-window-buffer w (car place))
    (set-window-point! w (cdr place)))
  (car place))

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

(define (xref--visitor rows)
  ;; next-error's address can only select a row from this bounded page.
  (lambda (path line col)
    (let loop ((i 0))
      (when (= i (vector-length rows)) (user-error "No such reference on this page"))
      (let ((row (vector-ref rows i)))
        (if (and (equal? path (vector-ref row 0)) (equal? line (vector-ref row 1))
                 (equal? col (vector-ref row 2)) (not (eq? (vector-ref row 4) 'external)))
            (xref--goto (%xref-location row #f))
            (loop (+ i 1)))))))

(define (xref--draw doc page what)
  (let* ((raw (vector-ref page 1)) (cursor (vector-ref page 2)) (paths (table-column raw 0))
         (rows (order-by-columns raw (map-columns hash-ref (column-index paths) paths)
                                 (table-column raw 1) (table-column raw 2)))
         (lines '()) (slots '()) (errors '()) (previous #f) (width 0)
         (b (if (eq? (major-mode) 'xref-mode) (current-buffer)
                (or (find (lambda (b) (buffer-local-value 'xref--slots b)) (buffer-list))
                    (get-buffer-create (generate-new-buffer-name "*xref*"))))))
    ;; Walk backwards: the last line number of each file gives that group's width.
    (do ((i (- (vector-length rows) 1) (- i 1))) ((< i 0))
      (let* ((row (vector-ref rows i)) (path (vector-ref row 0))
             (line (vector-ref row 1)) (num (number->string line))
             (text (vector-ref row 5)))
        (unless (equal? path previous)
          (set! previous path) (set! width (+ 2 (string-length num))))
        (set! lines (cons (string-append (string-pad-left num width) ": " text) lines))
        (set! slots (cons row slots))
        (unless (eq? (vector-ref row 4) 'external)
          (set! errors (cons (list path line (vector-ref row 2)
                                   (if (string=? text "") (format "~a:~a" (xref--heading row) num) text)
                                   'utf-16) errors)))
        (when (or (zero? i) (not (equal? path (vector-ref (vector-ref rows (- i 1)) 0))))
          (set! lines (cons (xref--heading row) lines))
          (set! slots (cons #f slots)))))
    (let ((position
           (with-current-buffer b
             (unless (eq? (major-mode) 'xref-mode) (xref-mode))
             (widen)
             (let* ((texts (list->vector (if (null? lines) (list (format "No ~a on this page" what)) lines)))
                    (starts (parameterize ((inhibit-read-only #t))
                              (buffer-set-table! (vector (vector texts #f))))))
               (setq-local xref--slots (list->vector slots))
               (setq-local xref--more (and cursor (cons doc cursor)))
               (vector-ref starts (if (null? slots) 0 1))))))
      (next-error-set-list! errors "xref" (xref--visitor rows))
      (set-window-point! (pop-to-buffer b) position)
      (window-text-start (capture-buffer-edit-target) 1))))

(define (xref--what kind)
  (case kind ((definition) "definitions") ((references) "references") ((declaration) "declarations")
        ((typeDefinition) "type definitions") ((implementation) "implementations")))

(define (xref--present doc page first?)
  (let* ((kind (vector-ref page 0)) (what (xref--what kind)) (rows (vector-ref page 1))
         (n (vector-length rows)) (more (vector-ref page 2))
         (foreign (vector-ref page 3)) (rejected (vector-ref page 4))
         (skipped (if (zero? rejected) ""
                      (format "(skipped ~a unverified code body location~a)" rejected (if (= rejected 1) "" "s"))))
         (commit-origin (and first? (%xref-origin page))))
    (when (or (not first?) commit-origin)
      (cond ((and first? (zero? n) (not more))
             (cond ((> rejected 0) (user-error "No verified ~a in a live code body" what))
                   ((> foreign 0) (user-error "No ~a in a file: the server names ~a elsewhere" what foreign))
                   (else (user-error "No ~a found" what))))
            ((and first? (= n 1) (not more) (not (eq? kind 'references))
                  (not (eq? (vector-ref (vector-ref rows 0) 4) 'external)))
             (xref--goto (%xref-location (vector-ref rows 0) #f))
             (when (> rejected 0) (message "~a" skipped)))
            (else
             (xref--draw doc page what)
             (message "~a ~a~a~a" n what (if (zero? rejected) "" (string-append " " skipped))
                      (if more " (C-c C-l for the next page)" ""))))
      (when commit-origin (xref--push! (commit-origin)))))
  #f)

(define (xref--find kind)
  (let* ((target (%language-prepare)) (doc (and target (document-ref target))))
    (when doc
      (let ((page (language-request doc kind #())))
        (when page (xref--present doc page #t)))))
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
  (let ((next xref--more) (target (capture-buffer-edit-target)))
    (unless next (user-error "No more reference pages"))
    (let ((page (language-request (car next) 'next (cdr next))))
      (when (and page (buffer-edit-target-live? target) (eq? next xref--more))
        (xref--present (car next) page #f))))
  #f)

(define (xref--show-row select?)
  (let* ((i (- (line-number-at-pos) 1))
         (row (and xref--slots (< i (vector-length xref--slots)) (vector-ref xref--slots i))))
    (unless row (user-error "No reference here"))
    ;; Resolve before changing the layout: a dead projection or refused file changes no window.
    (let ((place (%xref-location row #t)) (here (selected-window)))
      (set-window-point! (pop-to-buffer (car place)) (cdr place))
      (unless select? (select-window here))))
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
