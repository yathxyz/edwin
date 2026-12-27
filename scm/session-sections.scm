;;; Sections: like Magit's status buffer. Each prompt is a section, and in it what the agent did is sorted by kind, not by
;;; time: its answer, what it committed and changed, ran, read, its helpers, and last what it said on the way and thought.
;;; What was done several times (a file edited, a command run again) is one line that says how it ended.
(require 'session-view)
(require 'session-panes)

;;;; What came of a prompt
(define (sections--of kind nodes) (filter (lambda (n) (sn-is? n kind)) nodes))
(define (sections--silent? n) (string=? (string-trim (sn-text n)) ""))
(define (sections--answer n)                 ; the step that ends the prompt N, when it only says something and is here
  (let ((did (sn-did n))) (and did (did-answer did) (session-of-row (sn-source n) (car (did-answer did))))))
;; The hash, #f when git was quiet, and the title of what a command committed, as far as its row tells: no entry is asked for.
(define sections--committed (regexp "\\[\\S+(?: \\([^)]*\\))? ([0-9a-f]{7,})\\] (.*?)(?= \\d+ files? changed|\\n|$)"))
(define sections--commit-title (regexp "git commit\\b[^\"]* -\\w*m \"([^\"\n]+)"))
(define (sections--commit n)
  (and (string=? (sn-does n) "run") (not (sn-failed? n)) (string-search-forward "commit" (string-downcase (sn-text n)) 0)
       (let ((told (any (lambda (r) (regexp-match sections--committed (agent-entry-text r))) (cdr (sn-rows n)))) (asked (regexp-match sections--commit-title (sn-text n))))
         (cond (told (cdr told)) (asked (list #f (cadr asked))) (else #f)))))
(define (sections--kind n)
  (let ((does (sn-does n)))
    (cond ((or (pair? (sn-children n)) (string=? does "helper")) 'helped) ((string=? does "edit") 'changed) ((sections--commit n) 'committed) ((string=? does "run") 'ran)
          ((member does '("read" "search" "web")) 'read) (else 'other))))
;; Calls as things: those on the same files, or that say the same, are one. What failed comes first.
(define (sections--name n) (if (and (member (sn-does n) '("read" "edit")) (pair? (sn-files n))) (string-join (sn-files n) ", ") (agent-tree--one-line (sn-text n))))
(define (sections--things calls)
  (let ((by-name (make-string-hash-table)) (names '()))
    (for-each (lambda (c)
                (let* ((name (sections--name c)) (held (hash-table-ref/default by-name name '())))
                  (when (null? held) (set! names (cons name names)))
                  (hash-table-set! by-name name (cons c held))))
              calls)
    (map (lambda (name) (reverse (hash-table-ref/default by-name name '()))) (reverse names))))
(define (sections--end thing)                ; a call that was stopped does not say how it went
  (let ((ran (remove sn-stopped? thing)))
    (cond ((null? ran) 'stopped) ((sn-failed? (last ran)) 'failed) ((sn-running? (last ran)) 'running) ((any sn-failed? ran) 'at-first) (else 'fine))))
(define (sections--failures-first things) (append-map (lambda (end) (filter (lambda (t) (eq? (sections--end t) end)) things)) '(failed at-first running stopped fine)))

;; "7 files changed", "14 commands", "1 failed", "5m", from what Workbench counted: also where nothing of it was read.
(define (sections--facts n)
  (let* ((turns (if (sn-is? n 'branch) (sections--of 'turn (sn-children n)) '())) (dids (filter-map sn-did (if (sn-is? n 'branch) turns (list n)))) (lasted (sn-lasted n)))
    (define (count k one many face) (if (= k 0) '() (list (cons (count-of k one many) face))))
    (define (sum field) (apply + (map field dids)))
    (append (count (length turns) "prompt" "prompts" 'dired-dim)
            (if (= (length dids) 1) (count (sum did-files) "file changed" "files changed" 'dired-dim) '())      ; two prompts can change the same file
            (count (sum did-runs) "command" "commands" 'dired-dim) (count (sum did-helpers) "helper" "helpers" 'dired-dim) (count (sum did-failed) "failed" "failed" 'session-bad)
            (cond ((and (sn-busy? n) (sn-answer n)) (list (cons "running" 'session-agent))) ((sn-stopped? n) (list (dim "stopped"))) (else '()))
            (if lasted (list (dim (span lasted))) '()))))

;;;; Lines
;; The item of N, whose lines are made once for each LOOK.
(define (sections--item s width depth n fold look make)
  (session-item (sn-key n) depth n fold (ss-kept s 'lines (sn-key n) (list width depth fold look (and (sn-busy? n) (floor (/ (current-time) 10)))) (sn-tick n) make)))
(define (sections--wide width) (min width 110))   ; text wider than this is hard to read
(define (sections--under lead) (list (make-string (pieces-width lead) #\space)))
(define (sections--mark bad?) (if bad? '(("✗ " . session-bad)) '()))
(define (sections--fact-lines width under facts)
  (if (null? facts) '()
      (let loop ((line (append under (list (car facts)))) (facts (cdr facts)))
        (cond ((null? facts) (list line))
              ((> (+ (pieces-width line) 3 (string-length (caar facts))) width) (cons line (loop (append under (list (car facts))) (cdr facts))))
              (else (loop (append line (list (dim " · ") (car facts))) (cdr facts)))))))
;; A prompt, helper or branch folded: what was asked, what came of it, and the facts.
(define (sections--summary width lead face n)
  (let* ((of (if (sn-is? n 'branch) (last (sn-children n)) n)) (call (sn-parent n)) (under (sections--under lead)) (wide (sections--wide width))
         (answer (or (sn-answer of) (and (sn-is? n 'helper) (null? (cdr (sn-children call))) (let ((told (sn-says-back call))) (and (not (string=? told "")) told))))))
    (append (brief wide lead (sn-text n) face 2)
            (if answer (brief wide under answer #f 2) (list (append under (list (dim (sn-unanswered of))))))
            (sections--fact-lines wide under (sections--facts n)))))
(define (sections--spaced blocks)            ; an empty line after every block that shows more than its heading
  (let loop ((blocks (filter pair? blocks)) (gap? #t))
    (if (null? blocks) '()
        (let* ((b (car blocks)) (i (car b)))
          (append (list (if gap? (session-item (si-key i) (si-depth i) (si-node i) (si-fold i) (cons '() (si-lines i))) i))
                  (cdr b)
                  (loop (cdr blocks) (or (pair? (cdr b)) (pair? (cdr (si-lines i))))))))))
(define (sections--reading n depth) (list (session-item (string-append "reading:" (sn-key n)) depth #f #f (list (cons (pad depth) panes--reading)))))

;;;; Calls
(define (sections--change calls)           ; "new", "3 edits", "+12", "−3"; how much is known without the entry, that it is new only with it
  (let* ((done (filter (lambda (c) (agent-entry-lines (sn-row c))) (remove sn-failed? calls))) (sum (lambda (part) (apply + (map (lambda (c) (part (agent-entry-lines (sn-row c)))) done)))))
    (define (signed sign k face) (if (= k 0) '() (list (cons (string-append sign (number->string k)) face))))
    (append (if (any (lambda (c) (any (lambda (change) (eq? (vector-ref change 1) 'new)) (or (entry-get (sn--entry c) 'changes) '()))) calls) (list (dim "new")) '())
            (if (pair? (cdr calls)) (list (dim (format #f "~a edits" (length calls)))) '())
            (signed "+" (sum car) 'git-added) (signed "−" (sum cdr) 'git-removed))))
;; What went wrong, in one line. A row has its result in one line and not all of it; the entry is asked for only when the call is opened.
(define (sections--complaint n width depth)
  (let* ((told (agent-tree--one-line (sn-says-back n))) (error (and (string=? (sn-does n) "run") (regexp-match call--error-line told)))
         (said (cond ((or (pair? (sn--entry n)) (string=? told "")) (string-trim (car (call-complaint n))))
                     (error (let* ((at (string-search-forward (car error) told 0)) (word (string-search-backward " " told at))) (substring told (or word 0) (string-length told))))
                     (else told))))
    (list (pad depth) (cons (cut said (- width (* 2 depth))) 'session-bad))))
;; Where what is said about each of THINGS starts: behind the longest text, but a few long ones do not push it far away.
(define (sections--column width things)
  (if (< width 80) 0
      (apply max 0 (map (lambda (t) (let ((k (+ (columns (sections--name (car t))) (pieces-width (sections--mark (any sn-failed? t)))))) (if (< k (quotient width 3)) k 0))) things))))
;; The lines of a thing: its name, in full when OPEN?, and how it went, which has a line of its own when there is no room.
(define (sections--title width depth calls open? column)
  (let* ((n (car calls)) (text (sections--name n)) (mark (sections--mark (any sn-failed? calls))) (lead (append (list (pad depth) (fold-sign (if open? 'open 'closed))) mark))
         (face (and (member (sn-does n) '("read" "edit")) (pair? (sn-files n)) 'session-path))
         (tail (append (cond ((eq? (sections--kind n) 'changed) (sections--change calls)) ((pair? (cdr calls)) (list (dim (format #f "~a times" (length calls))))) (else '()))
                       (case (sections--end calls) ((at-first) (list (dim "failed, fixed later"))) ((running) (list (cons "running" 'session-agent))) ((stopped) (list (dim "stopped"))) (else '()))))
         (space (- column (pieces-width mark) (columns text))) (spread (append-map (lambda (p) (list "  " p)) tail)))
    (if (<= (+ (pieces-width lead) (columns text) (max 0 space) (pieces-width spread)) width)
        (list (append lead (list (if face (cons text face) text) (if (null? tail) "" (make-string (max 0 space) #\space))) spread))
        (append (if open? (flow width lead text face #t) (list (one-line width lead text face '())))
                (if (null? tail) '() (list (append (sections--under lead) (cdr spread))))))))
;; One of several calls of a thing: when it was, and how much it changed, or how long it took and what it gave.
(define (sections--timed width depth n open?)
  (let ((told (agent-tree--one-line (sn-says-back n))))
    (append (list (pad depth) (fold-sign (if open? 'open 'closed))) (sections--mark (sn-failed? n)) (list (dim (clock (sn-start n))))
            (cond ((sn-running? n) (list (cons "  running" 'session-agent)))
                  ((sn-stopped? n) (list (dim "  stopped")))
                  ((eq? (sections--kind n) 'changed) (append-map (lambda (p) (list "  " p)) (sections--change (list n))))
                  ((or (sn-failed? n) (not (eq? (sections--kind n) 'ran))) '())
                  (else (list (dim (string-append "  " (if (>= (or (sn-took n) 0) 1000) (string-append (span (sn-took n)) "  ") "") (cut told (max 12 (- width (* 2 depth) 22)))))))))))
(define (sections--details n width depth)    ; what it was for, if its name does not say that, and all it was given and gave
  (let ((purpose (entry-get (sn-entry n) 'purpose)))
    (append (if (and purpose (not (string=? (agent-tree--one-line purpose) (sections--name n)))) (flow width (list (pad depth)) purpose 'dired-dim #t) '()) (call-detail-lines n width depth))))
;; COLUMN is #f for one of several calls of a thing.
(define (sections--call s width depth n column default)
  (let ((open? (ss-open? s n default)))
    (sections--item s width depth n (if open? 'open 'closed) column
                    (lambda () (append (if column (sections--title width depth (list n) open? column) (list (sections--timed width depth n open?)))
                                       (cond (open? (sections--details n width (+ depth 1))) ((sn-failed? n) (list (sections--complaint n width (+ depth 1)))) (else '())))))))
;; CALLS, and the step at point when it said nothing: it is seen as its first call.
(define (sections--held s calls)
  (let* ((at (ss-local s 'target)) (first (and at (sn-is? at 'step) (sections--silent? at) (find (lambda (c) (sn-is? c 'call)) (sn-children at))))) (if (and first (memq first calls)) (cons at calls) calls)))
(define (sections--thing s width depth group column calls)
  (if (null? (cdr calls)) (list (sections--call s width depth (car calls) column #f))
      (let* ((key (string-append group "/" (sections--name (car calls)))) (open? (ss-open? s key (eqv? (ss-level s) 3) (sections--held s calls))) (edits? (eq? (sections--kind (car calls)) 'changed)))
        (cons (session-item key depth #f (if open? 'open 'closed)
                            (ss-kept s 'lines key (list width depth open? column (length calls)) (apply max (map sn-tick calls))
                                     (lambda () (append (sections--title width depth calls open? column)
                                                        (if (and (not open?) (eq? (sections--end calls) 'failed)) (list (sections--complaint (last (filter sn-failed? calls)) width (+ depth 1))) '())))))
              (if open? (map (lambda (c) (sections--call s width (+ depth 1) c #f (and edits? (sections--default s #t) (not (eqv? (ss-level s) 3))))) calls) '())))))

;;;; Groups
(define (sections--heading width key depth open? text face)
  (session-item key depth #f (if open? 'open 'closed) (flow width (list (pad depth) (fold-sign (if open? 'open 'closed))) text face #t)))
;; What is open in a prompt: OWN, also in one opened by hand when only the prompts are shown.
(define (sections--default s own) (case (ss-level s) ((2) #f) ((3) #t) (else own)))
;; What failed or still runs is seen in a closed group too.
(define (sections--group s width depth key text calls default)
  (if (null? calls) '()
      (let* ((things (sections--failures-first (sections--things calls))) (open? (ss-open? s key (sections--default s default) (sections--held s calls)))
             (shown (if open? things (remove (lambda (t) (memq (sections--end t) '(fine stopped))) things))) (column (sections--column width shown)))
        (cons (sections--heading width key depth open? (text calls) 'session-kind)
              (append-map (lambda (t) (sections--thing s width (+ depth 1) key column t)) shown)))))
(define (sections--commit-item s width depth n)
  (let ((open? (ss-open? s n #f)))
    (sections--item s width depth n (if open? 'open 'closed) #f
                    (lambda () (let ((m (sections--commit n)))
                                 (append (flow width (list (pad depth) (fold-sign (if open? 'open 'closed)) '("Committed " . session-kind) (dim (if (car m) (string-append (car m) " ") ""))) (cadr m) #f #t)
                                         (if open? (sections--details n width (+ depth 1)) '())))))))
;; TEXT, that of N or the beginning of it, whole or its first line; nothing folds where that is all.
(define (sections--said s width depth n label text face default)
  (let* ((wide (sections--wide width)) (room (- wide (* 2 depth) 2 (pieces-width label))) (all? (and (not (agent-entry-more? (sn-row n))) (not (string-search-forward "\n" text 0)) (<= (columns text) room)))
         (fold (cond (all? #f) ((ss-open? s (sn-key n) default) 'open) (else 'closed))) (lead (append (list (pad depth) (fold-sign fold)) label)))
    (sections--item s width depth n fold #f
                    (lambda () (if (eq? fold 'closed) (list (one-line wide lead (first-line text) face '())) (flow wide lead (if all? text (sn-whole n)) face #f))))))
(define (sections--note s width depth n)
  (let* ((word (sn-tool n)) (tokens-of (agent-entry-tokens (sn-row n))) (text (sn-text n))
         (label (append (list (cons word 'session-kind)) (if tokens-of (list (dim (format #f "  ~a to ~a tokens" (tokens (car tokens-of)) (tokens (cdr tokens-of))))) '()) '("  "))))
    (sections--said s width depth n label text #f #f)))
(define (sections--apart s width depth key says nodes face default)      ; what was said on the way, or thought
  (if (null? nodes) '()
      ;; A call that is searched for has its step open too, but it is not seen here: only a step that is gone to counts.
      (let ((open? (ss-open? s key (sections--default s #f) (filter (lambda (n) (eq? n (ss-local s 'target))) nodes))))
        (cons (sections--heading width key depth open? (format #f "~a (~a)" says (length nodes)) (or face 'session-kind))
              (if open? (map (lambda (n) (sections--said s width (+ depth 1) n (list (dim (string-append (clock (sn-start n)) "  "))) (sn-text n) face default)) nodes) '())))))
(define (sections--helpers s width depth key calls)
  (if (null? calls) '()
      (let* ((helpers (append-map (lambda (c) (if (null? (sn-children c)) (list c) (sn-children c))) calls)) (open? (ss-open? s key (sections--default s #t) (append calls helpers))))
        (cons (sections--heading width key depth open? (count-of (length helpers) "helper" "helpers") 'session-kind)
              (if open? (append-map (lambda (n) (if (sn-is? n 'call) (list (sections--call s width (+ depth 1) n 0 #f)) (sections--helper s width (+ depth 1) n))) helpers) '())))))
;; What CHILDREN, the parts of the node OWNER, hold, by kind.
(define (sections--body s width depth owner children)
  (let* ((answer (sections--answer owner)) (steps (sections--of 'step children)) (inside (append-map sn-children steps)) (calls (map (lambda (c) (cons (sections--kind c) c)) (sections--of 'call inside))))
    (define (key what) (string-append (sn-key owner) "/" what))
    (define (of kind) (filter-map (lambda (c) (and (eq? (car c) kind) (cdr c))) calls))
    (define (group kind text default) (list (sections--group s width depth (key (symbol->string kind)) text (of kind) default)))
    (define (each fn nodes) (map (lambda (n) (list (fn n))) nodes))
    (define (said name says nodes face default) (list (sections--apart s width depth (key name) says nodes face default)))
    (sections--spaced
     (append (if (memq answer steps) (list (list (sections--said s width depth answer '() (sn-text answer) #f (sections--default s #t)))) '())
             (each (lambda (n) (sections--said s width depth n (sections--mark #t) (sn-text n) #f #t)) (sections--of 'error inside))
             (each (lambda (n) (sections--commit-item s width depth n)) (of 'committed))
             (group 'changed (lambda (cs) (string-append "Changed " (count-of (length (delete-duplicates (append-map (lambda (c) (if (null? (sn-files c)) (list (sn-text c)) (sn-files c))) cs))) "file" "files"))) #t)
             (group 'ran (lambda (cs) (string-append "Ran " (count-of (length cs) "command" "commands"))) #f)
             (group 'read calls-did #f)
             (list (sections--helpers s width depth (key "helped") (of 'helped)))
             (group 'other calls-did #f)
             (each (lambda (n) (sections--note s width depth n)) (sections--of 'note children))
             (said "said" "Other messages" (remove (lambda (n) (or (eq? n answer) (sections--silent? n))) steps) #f #t)
             (said "thought" "Thoughts" (sections--of 'thought inside) 'session-dim #f)))))

;;;; Sections
;; What is in N, a prompt or a helper that is open, or that it is on its way; READ gives it once it is here.
(define (sections--inside n depth read)
  (sn-read-later n)
  (append (read) (if (sn-read? n) '() (sections--reading n depth))))
(define (sections--turn s width depth n default)
  (let ((open? (ss-open? s n default)))
    (define lead (list (pad depth) (fold-sign (if open? 'open 'closed)) (dim (string-append (clock (sn-start n)) "  "))))
    (append (list (sections--item s width depth n (if open? 'open 'closed) #f
                                  (lambda () (cons '() (if open? (let ((busy (if (sn-busy? n) panes--busy '()))) (flow (- (sections--wide width) (pieces-width busy)) lead (sn-whole n) 'session-you #f busy)) (sections--summary width lead 'session-you n))))))
            (if open? (sections--inside n (+ depth 1) (lambda () (sections--body s width (+ depth 1) n (sn-children n)))) '())
            (append-map (lambda (b) (sections--left s width depth b)) (sections--of 'branch (sn-children n))))))
;; An abandoned branch, a section beside the prompt it follows.
(define (sections--left s width depth n)
  (let* ((open? (ss-open? s n #f)) (turns (sn-children n)) (lead (list (pad depth) (fold-sign (if open? 'open 'closed)) '("Abandoned branch  " . session-fork))))
    (cons (sections--item s width depth n (if open? 'open 'closed) #f
                          (lambda () (cons '() (if open? (flow width lead (string-append (count-of (length turns) "prompt" "prompts") ", not part of what follows") 'dired-dim #t) (sections--summary width lead 'dired-dim n)))))
          (if open? (sections--parts s width (+ depth 1) n) '()))))
(define (sections--parts s width depth n)    ; the prompts of N, its last one open; before the first there may be other things
  (let ((loose (remove (lambda (c) (sn-is? c 'turn 'branch)) (sn-children n))) (end (last (sn-children n))))
    (append (if (null? loose) '() (sections--body s width depth n loose))
            (append-map (lambda (c) (case (sn-kind c) ((turn) (sections--turn s width depth c (eq? c end))) ((branch) (sections--left s width depth c)) (else '()))) (sn-children n)))))
;; A helper has mostly one prompt, its task: what it did stands beside that, not in it. Of one whose work is not saved, what it was given and answered.
(define (sections--helper s width depth n)
  (let* ((open? (ss-open? s n (eqv? (ss-level s) 3))) (lead (append (list (pad depth) (fold-sign (if open? 'open 'closed))) (sections--mark (sn-failed? n)))) (inner (+ depth 1)))
    (define (parts)
      (let ((loose (remove (lambda (c) (sn-is? c 'turn)) (sn-children n))))
        (append (if (null? loose) '() (sections--body s width inner n loose))
                (append-map (lambda (c) (cons (sections--said s width inner c '(("Task  " . session-kind)) (sn-text c) #f #f) (sections--body s width inner c (sn-children c)))) (sections--of 'turn (sn-children n))))))
    (define unsaved? (and (sn-read? n) (null? (sn-children n))))
    (cons (sections--item s width depth n (if open? 'open 'closed) (and unsaved? (sn-tick (sn-parent n)))
                          (lambda () (if open? (append (flow width lead (sn-text n) 'session-helper #t (if (sn-busy? n) panes--busy '())) (if unsaved? (call-detail-lines (sn-parent n) width inner) '()))
                                         (sections--summary width lead 'session-helper n))))
          (if open? (sections--inside n inner parts) '()))))
(define (sections--layout s width)
  (if (null? (sn-children (session-root))) (list (session-item "empty" 0 #f #f (list (list (dim "Nothing was said here yet")))))
      (append (sections--parts s width 0 (session-root))
              (filter-map (lambda (l) (and (not (eq? (car l) 'tokens)) (session-item (string-append "lacks:" (symbol->string (car l))) 0 #f #f (cons '() (flow (sections--wide width) '() (cdr l) 'session-dim #t))))) (session-lacks)))))

;;;; Why
(define-command (sections-why)
  "From something done to what the agent said before it, and from something said to what it did next; pressed again there, back (o)."
  (interactive)
  (let* ((s (session-here)) (from (ss-local s 'why-from)) (n (ss-node-at s)))      ; (FROM . TO) of the last o
    (ss-local! s 'why-from #f)
    (if (and from (eq? n (cdr from))) (ss-reveal! s (car from) #t) (sections--why s n)))
  #f)
(define (sections--why s n)
  (let* ((turn (sn-up n 'turn)) (all (filter (lambda (x) (eq? (sn-up x 'turn) turn)) (vector->list (session-order)))))
    (define (go ok? nodes none) (let ((x (find ok? nodes))) (if x (begin (session--left! n) (ss-local! s 'why-from (cons n x)) (ss-reveal! s x #t)) (user-error none))))
    (cond ((sn-is? n 'call 'thought) (go (lambda (x) (and (sn-is? x 'step) (< (sn-index x) (sn-index n)) (not (sections--silent? x)))) (reverse all) "It said nothing before this"))
          ((sn-is? n 'step) (go (lambda (x) (and (sn-is? x 'call) (> (sn-index x) (sn-index n)))) all "It did nothing after this"))
          (else (user-error "Only for what the agent did or said")))))

(define-session-view! 2 'sections "Sections" "What came of each prompt, sorted by kind and not by time: the answer first, then changes, commands, reading and helpers."
  "o why it did this, and back" sections--layout
  '((levels . ("Prompts and what came of them" "The headings in each prompt" "Everything down to the calls"))))
(evil-define-key 'normal 'session-sections-mode "o" 'sections-why)
(set-command-cooperative! 'sections-why)
(provide 'session-sections)
