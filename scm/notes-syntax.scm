;;; notes-syntax.scm: the one grammar of notes (spec R10.2, R11.2)
;;;
;;; Everything that reads a note agrees here: the notes index (server/notes-parse.mts), markdown-mode's
;;; font-lock (E3) and the tests. The grammar is data: regular-expression source strings in the JavaScript
;;; dialect (no flags; the reader adds them) and lists of keywords. (notes-grammar) returns it as an alist of
;;; name -> value, which the index reads once at install and ships to its parser worker.
;;;
;; Board task keywords (KEYWORD DONE? ALIAS-OF) are local to Markdown notes and the notes index. They do
;; not create or change tasks in Brain's agenda. Change them with notes-set-task-keywords!; DOING and NOW
;; sort with NEXT, and LATER sorts with TODO.
(define notes-task-keyword-table
  '(("TODO" #f #f) ("NEXT" #f #f) ("WAITING" #f #f) ("HOLD" #f #f) ("SOMEDAY" #f #f)
    ("DONE" #t #f) ("CANCELLED" #t #f)
    ("DOING" #f "NEXT") ("NOW" #f "NEXT") ("LATER" #f "TODO")))
(define (notes-task-entry-keyword e) (car e))
(define (notes-task-entry-done? e) (cadr e))
(define (notes-task-entry-alias e) (caddr e))
(define (notes-table-keywords table) (map notes-task-entry-keyword table))
(define (notes-table-done table)
  (map notes-task-entry-keyword (filter notes-task-entry-done? table)))
;; The flat lists the parsers read: every keyword in table order, and the done ones.
(define notes-task-keywords (notes-table-keywords notes-task-keyword-table))
(define notes-done-keywords (notes-table-done notes-task-keyword-table))
;; The keyword an alias stands for (DOING -> NEXT), or the keyword itself.
(define (notes-task-keyword-base kw)
  (let ((e (assoc kw notes-task-keyword-table)))
    (or (and e (notes-task-entry-alias e)) kw)))
(define (notes-set-task-keywords! table)
  (set! notes-task-keyword-table table)
  (set! notes-task-keywords (notes-table-keywords table))
  (set! notes-done-keywords (notes-table-done table))
  table)

;; [[target]] and [[target|label]]. Group 1 is the target, group 2 the label.
;; A target may carry `#Heading` or `#^anchor`.
(define notes-wiki-link-regexp
  "\\[\\[([^\\[\\]\\n|]+?)(?:\\|([^\\[\\]\\n]*))?\\]\\]")
;; ((address)): a block reference by address (`Name#^anchor`, `Name › Heading`, or a bare `^anchor`).
(define notes-block-ref-regexp "\\(\\(([^()\\n]+?)\\)\\)")
;; Markdown inline links [label](target); the parser keeps URLs, note files and Brain links, not images.
(define notes-inline-link-regexp "(?<!!)\\[([^\\]\\n]*)\\]\\(([^)\\s]+)\\)")
;; A block anchor: `^name` at the end of a line.
(define notes-anchor-regexp "(?:^|\\s)\\^([A-Za-z0-9_-]+)\\s*$")
;; key:: value fields (Logseq properties), optionally behind a bullet. Group 1 the key, group 2 the value.
(define notes-field-regexp "^\\s*(?:[-*+]\\s+)?([A-Za-z][\\w-]*)::\\s*(.*?)\\s*$")
;; ATX headings. Group 1 is the marker, group 2 the text.
(define notes-md-heading-regexp "^(#{1,6})[ \\t]+(.*?)[ \\t]*$")
;; Setext underlines (=== or ---) under a text line make a level 1 or 2 heading in Markdown.
(define notes-md-setext-regexp "^(=+|-+)[ \\t]*$")
;; List items: bullets and numbers. Group 1 the indentation, group 2 the marker, group 3 the text.
(define notes-list-item-regexp "^(\\s*)([-*+]|\\d+[.)])\\s+(.*)$")
;; A stable heading identifier `{#id}`, at the end of its text (before a block anchor, if any).
(define notes-heading-id-regexp "[ \\t]+\\{#([A-Za-z0-9_-]+)\\}[ \\t]*$")
;; Inline #tags: group 1 is the tag.
(define notes-inline-tag-regexp "(?:^|[\\s(])#([A-Za-z][\\w/-]*)")
;; Markdown front matter delimiter and the keys read from it.
(define notes-front-matter-regexp "^---\\s*$")
(define notes-front-matter-keys '("title" "tags" "aliases" "alias" "id" "created"))
;; Fenced code: nothing inside is a heading, a task or a link.
(define notes-fence-regexp "^[ \\t]*(`{3,}|~{3,})")
;; Flashcards (the deck syntax of web/app.ts): a block whose fields hold `card:: kind`, with deck::, back::
;; and status::, and `{{c1::text}}` clozes in the body. Kinds: basic, reverse, cloze, type, pen, voice.
(define notes-card-field "card")
(define notes-card-kinds '("basic" "reverse" "cloze" "type" "pen" "voice"))
(define notes-cloze-regexp "\\{\\{c(\\d+)::(.*?)\\}\\}")
;; Journal files: journal/YYYY-MM-DD.md (also daily/ and dailies/).
(define notes-journal-path-regexp "^(?:journal|daily|dailies)/(\\d{4})-(\\d{2})-(\\d{2})\\.md$")
;; A URL.
(define notes-url-regexp "^(?:https?|mailto|ftp):")

;; The index skips these paths (R11.1). A pattern ending in / names a directory anywhere in the tree; `*`
;; matches inside one path segment.
(define notes-index-ignore '(".git/" "node_modules/" "*.sync-conflict-*"))

;; The template of a new journal page (R11.3 POST /api/journal): a string in which <day> is replaced by the
;; day, or a procedure of the day returning the text.
(define journal-template "# <day>\n\n")

;; The generation of the notes index: bumped by edwind on every change (R11.7).
(define notes-generation 0)

(define (notes-grammar)
  "The notes grammar as an alist of name -> regexp source string or keyword list."
  ;; The flat keyword lists are what the index serialises (its golden test fixes these keys); the table they
  ;; come from is notes-task-keyword-table.
  (list (cons 'task-keywords notes-task-keywords)
        (cons 'done-keywords notes-done-keywords)
        (cons 'wiki-link notes-wiki-link-regexp)
        (cons 'block-ref notes-block-ref-regexp)
        (cons 'inline-link notes-inline-link-regexp)
        (cons 'anchor notes-anchor-regexp)
        (cons 'field notes-field-regexp)
        (cons 'md-heading notes-md-heading-regexp)
        (cons 'md-setext notes-md-setext-regexp)
        (cons 'list-item notes-list-item-regexp)
        (cons 'heading-id notes-heading-id-regexp)
        (cons 'inline-tag notes-inline-tag-regexp)
        (cons 'front-matter notes-front-matter-regexp)
        (cons 'front-matter-keys notes-front-matter-keys)
        (cons 'fence notes-fence-regexp)
        (cons 'card-field notes-card-field)
        (cons 'card-kinds notes-card-kinds)
        (cons 'cloze notes-cloze-regexp)
        (cons 'journal-path notes-journal-path-regexp)
        (cons 'url notes-url-regexp)))

(provide 'notes-syntax)
