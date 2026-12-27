;;; Candidate 2, Sections: like Magit's status buffer. Each prompt is a section, and in it what the agent did is sorted by
;;; kind, not by time: its answer, what it committed and changed, ran, read, its helpers, and last what it said on the way.
;;; What was done several times (a file edited, a command run again) is one line that says how it ended.

;;;; What came of a prompt
;; What MAKE says of N, worked out once: a session has hundreds of calls, and each redraw asks for them again.
(define sections--known (make-string-hash-table))
(define (sections--once what n make)
  (let ((key (string-append what (sn-key n))))
    (unless (hash-table-contains? sections--known key) (hash-table-set! sections--known key (make n)))
    (hash-table-ref/default sections--known key #f)))
(define (sections--silent? n) (string=? (string-trim (sn-text n)) ""))
(define (sections--of kind nodes) (filter (lambda (n) (sn-is? n kind)) nodes))
(define (sections--answer n)                 ; the step that ends N, when it only says something
  (let ((turns (sections--of 'turn (sn-children n))) (steps (sections--of 'step (sn-children n))))
    (cond ((pair? turns) (sections--answer (last turns)))
          ((and (pair? steps) (null? (sn-children (last steps))) (not (sections--silent? (last steps)))) (last steps))
          (else #f))))
;; The hash, #f when git was quiet, and the title of what a command committed.
(define sections--committed (regexp "\\[\\S+(?: \\([^)]*\\))? ([0-9a-f]{7,})\\] (.*)"))
(define sections--commit-title (regexp "git commit\\b[^\"]* -\\w*m \"([^\"\n]+)"))
(define (sections--commit n)
  (and (string=? (sn-does n) "run") (not (sn-failed? n)) (string-search-forward "git commit" (sn-text n) 0)
       (let ((told (regexp-match sections--committed (sn-output n))) (asked (regexp-match sections--commit-title (sn-text n))))
         (cond (told (cdr told)) (asked (list #f (cadr asked))) (else #f)))))
(define (sections--kind n)
  (sections--once "kind " n
    (lambda (n)
      (let ((does (sn-does n)))
        (cond ((string=? does "edit") 'changed) ((sections--commit n) 'committed) ((string=? does "run") 'ran)
              ((member does '("read" "search" "web")) 'read) ((pair? (sn-children n)) 'helped) (else 'other))))))
(define (sections--calls kind calls) (filter (lambda (c) (eq? (sections--kind c) kind)) calls))
;; Calls as things: those on the same file, or of the same command, are one. What failed comes first.
(define (sections--things calls)
  (map (lambda (text) (filter (lambda (c) (string=? (sn-text c) text)) calls)) (delete-duplicates (map sn-text calls))))
(define (sections--end thing) (cond ((sn-failed? (last thing)) 'failed) ((sn-running? (last thing)) 'running) ((any sn-failed? thing) 'at-first) (else 'fine)))
(define (sections--ended end things) (filter (lambda (t) (eq? (sections--end t) end)) things))
(define (sections--failures-first things) (append-map (lambda (end) (sections--ended end things)) '(failed at-first running fine)))

(define (sections--took n) (let ((lasted (sn-lasted n))) (if lasted (span lasted) "")))
(define (sections--errors steps) (sections--of 'error (append-map sn-children steps)))
(define (sections--facts n)                  ; "7 files changed", "14 commands", "1 failed", "5m"
  (let* ((calls (sn-calls n)) (things (sections--things calls)) (errors (sections--errors (sections--of 'step (sn-children n)))) (took (sections--took n)))
    (define (count k one many face) (if (= k 0) '() (list (cons (count-of k one many) face))))
    (append (count (length (sections--things (sections--calls 'changed calls))) "file changed" "files changed" 'dired-dim)
            (count (+ (length (sections--calls 'ran calls)) (length (sections--calls 'committed calls))) "command" "commands" 'dired-dim)
            (count (length (sn-helpers n)) "helper" "helpers" 'dired-dim)
            (let ((failed (+ (length errors) (length (filter sn-failed? calls)))) (fixed (apply + (map (lambda (t) (length (filter sn-failed? t))) (sections--ended 'at-first things)))))
              (if (= failed 0) '() (list (cons (string-append (format #f "~a failed" failed) (cond ((= fixed 0) "") ((= fixed failed) ", fixed later") (else (format #f ", ~a fixed later" fixed)))) (if (= fixed failed) 'dired-dim 'session-bad)))))
            (if (string=? took "") '() (list (dim took))))))

;;;; Lines
(define (sections--sign open?) (fold-sign (if open? 'open 'closed)))
;; The item of N; its lines are made once for each way they can look.
(define (sections--item width depth n open? column make)
  (session-item (sn-key n) depth n (if open? 'open 'closed) (sections--once (format #f "~a ~a ~a ~a " width depth open? column) n (lambda (n) (make)))))
(define (sections--wide width) (min width 110))   ; text wider than this is hard to read
(define (sections--brief width lead text face most)   ; the first MOST lines of TEXT
  (let ((lines (flow (- width 2) lead (first-line text) face #f)))
    (if (<= (length lines) most) lines
        (append (take lines (- most 1)) (list (append (list-ref lines (- most 1)) (list (if face (cons " …" face) " …"))))))))
(define (sections--fact-lines width under facts)
  (if (null? facts) '()
      (let loop ((line (append under (list (car facts)))) (facts (cdr facts)))
        (cond ((null? facts) (list line))
              ((> (+ (pieces-width line) 3 (string-length (caar facts))) width) (cons line (loop (append under (list (car facts))) (cdr facts))))
              (else (loop (append line (list (dim " · ") (car facts))) (cdr facts)))))))
;; Something folded that has an answer: what was asked, what came of it, and the facts.
(define (sections--summary width lead text face n)
  (let ((answer (sections--answer n)) (under (list (make-string (pieces-width lead) #\space))) (wide (sections--wide width)))
    (append (sections--brief wide lead text face 2)
            (if answer (sections--brief wide under (sn-text answer) #f 2) (list (append under (list (dim (if (any sn-running? (sn-calls n)) "No answer yet" "No answer"))))))
            (sections--fact-lines wide under (sections--facts n)))))
(define (sections--spaced blocks)            ; an empty line after every block that shows more than its heading
  (let loop ((blocks (filter pair? blocks)) (gap? #t))
    (if (null? blocks) '()
        (let* ((b (car blocks)) (i (car b)))
          (append (list (if gap? (session-item (si-key i) (si-depth i) (si-node i) (si-fold i) (cons '() (si-lines i))) i))
                  (cdr b)
                  (loop (cdr blocks) (or (pair? (cdr b)) (pair? (cdr (si-lines i))))))))))

;;;; Changes
(define (sections--field n name)             ; of a call's input, when it is a string
  (let* ((json (sections--once "input " n (lambda (n) (guard (e (#t #f)) (parse-json (sn-input n)))))) (v (and (pair? json) (pair? (car json)) (assoc name json))))
    (and v (string? (cdr v)) (cdr v))))
(define (sections--lines text) (if (string=? text "") '() (string-split-lines (if (string-suffix? "\n" text) (substring text 0 (- (string-length text) 1)) text))))
;; OLD and NEW, lists of lines, as (SIGN . LINE): the longest common part stays.
(define (sections--compare old new)
  (let* ((a (list->vector old)) (b (list->vector new)) (n (vector-length a)) (m (vector-length b)) (wide (+ m 1)) (best (make-vector (* (+ n 1) wide) 0)))
    (define (at i j) (vector-ref best (+ (* i wide) j)))
    (define (same? i j) (string=? (vector-ref a i) (vector-ref b j)))
    (do ((i (- n 1) (- i 1))) ((< i 0))
      (do ((j (- m 1) (- j 1))) ((< j 0))
        (vector-set! best (+ (* i wide) j) (if (same? i j) (+ 1 (at (+ i 1) (+ j 1))) (max (at (+ i 1) j) (at i (+ j 1)))))))
    (let walk ((i 0) (j 0))
      (cond ((and (= i n) (= j m)) '())
            ((and (< i n) (< j m) (same? i j)) (cons (cons "  " (vector-ref a i)) (walk (+ i 1) (+ j 1))))
            ((and (< i n) (or (= j m) (>= (at (+ i 1) j) (at i (+ j 1))))) (cons (cons "- " (vector-ref a i)) (walk (+ i 1) j)))
            (else (cons (cons "+ " (vector-ref b j)) (walk i (+ j 1))))))))
(define (sections--new? n) (string-prefix? "File created" (sn-output n)))
(define (sections--diff n)
  (sections--once "diff " n
    (lambda (n)
      (let ((old (sections--field n "old_string")) (whole (sections--field n "content")))
        (cond (old (sections--compare (sections--lines old) (sections--lines (or (sections--field n "new_string") ""))))
              (whole (map (lambda (l) (cons (if (sections--new? n) "+ " "  ") l)) (sections--lines whole)))
              (else '()))))))
(define (sections--change calls)           ; "new, 24 lines" or "3 edits  +12 −3"
  (let* ((done (remove sn-failed? calls)) (written (filter (lambda (c) (sections--field c "content")) done)) (edits (remove (lambda (c) (memq c written)) done))
         (signs (map car (append-map sections--diff edits))))
    (define (signed sign shown face) (let ((k (length (filter (lambda (x) (string=? x sign)) signs)))) (if (= k 0) '() (list (cons (string-append shown (number->string k)) face)))))
    (append (if (null? written) '() (list (dim (string-append (if (any sections--new? written) "new, " "rewritten, ") (count-of (length (sections--diff (last written))) "line" "lines")))))
            (if (> (length edits) 1) (list (dim (format #f "~a edits" (length edits)))) '())
            (signed "+ " "+" 'git-added) (signed "- " "−" 'git-removed))))
(define (sections--diff-lines n width depth)
  (let* ((most 40) (diff (sections--diff n)) (more (- (length diff) most)))
    (append (map (lambda (l) (list (pad depth) (cons (cut (string-append (car l) (cdr l)) (- width (* 2 depth))) (cond ((string=? (car l) "+ ") 'git-added) ((string=? (car l) "- ") 'git-removed) (else 'dired-dim)))))
                 (if (> more 0) (take diff most) diff))
            (if (> more 0) (list (list (pad depth) (dim (string-append (count-of more "more line" "more lines") " (RET: all)")))) '()))))

;;;; Calls
(define sections--error-line (regexp "([Ee]rror|ERROR)( \\w+)?: \\S"))
;; What a failed call came back with, a command from the line that says what is wrong.
(define (sections--complaint n)
  (let ((lines (remove (lambda (l) (string=? (string-trim l) "")) (string-split-lines (sn-output n)))))
    (cond ((null? lines) '("It gave no reason"))
          ((not (string=? (sn-does n) "run")) lines)
          (else (let from ((ls lines)) (cond ((null? ls) (list (last lines))) ((regexp-match sections--error-line (car ls)) ls) (else (from (cdr ls)))))))))
(define (sections--complaint-line n width depth) (list (pad depth) (cons (cut (string-trim (car (sections--complaint n))) (- width (* 2 depth))) 'session-bad)))
(define (sections--details n width depth)
  (define (output)
    (if (sn-failed? n) (let ((lines (sections--complaint n))) (append (excerpt width depth (string-trim (car lines)) 'session-bad 4) (excerpt width depth (string-join (cdr lines) "\n") 'session-out 12)))
        (excerpt width depth (sn-output n) 'session-out 12)))
  (case (sections--kind n)
    ((changed) (append (if (null? (sections--diff n)) (call-input-lines n width depth 40) (sections--diff-lines n width depth)) (if (sn-failed? n) (output) '())))
    ((other) (append (call-input-lines n width depth 12) (output)))
    (else (output))))
(define (sections--mark calls) (if (any sn-failed? calls) '(("✗ " . session-bad)) '()))
;; Where what is said about each of THINGS starts: behind the longest text, but a few long ones do not push it far away.
(define (sections--column width things)
  (if (< width 80) 0
      (apply max 0 (map (lambda (t) (let ((k (+ (string-length (sn-text (car t))) (pieces-width (sections--mark t))))) (if (< k (quotient width 3)) k 0))) things))))
;; The lines of a thing: its text, in full when OPEN?, how it went, and what a command is for. How it went has a line of
;; its own when there is no room; what it is for is left out then, but not when OPEN?.
(define (sections--title width depth calls open? column)
  (let* ((n (car calls)) (text (sn-text n)) (mark (sections--mark calls)) (lead (append (list (pad depth) (sections--sign open?)) mark))
         (face (and (member (sn-tool n) '("Read" "Edit" "Write" "MultiEdit" "NotebookEdit")) 'session-path)) (under (list (make-string (pieces-width lead) #\space)))
         (tail (append (cond ((eq? (sections--kind n) 'changed) (sections--change calls)) ((pair? (cdr calls)) (list (dim (format #f "~a times" (length calls))))) (else '()))
                       (case (sections--end calls) ((at-first) (list (dim "failed, fixed later"))) ((running) (list (dim "still running"))) (else '()))))
         (why (let ((why (sections--field n "description"))) (if why (list (dim why)) '())))
         (room (- width (pieces-width lead) (max (string-length text) (- column (pieces-width mark))))))
    (define (spread pieces) (append-map (lambda (p) (list "  " p)) pieces))
    (define (fits? pieces) (<= (pieces-width (spread pieces)) room))
    (define (beside pieces)
      (list (append lead (list (if face (cons text face) text) (if (null? pieces) "" (make-string (max 0 (- column (pieces-width mark) (string-length text))) #\space))) (spread pieces))))
    (define (below pieces) (if (null? pieces) '() (list (append under (list (car pieces)) (spread (cdr pieces))))))
    (define purpose (if (and open? (pair? why)) (flow width under (caar why) 'dired-dim #t) '()))
    (cond ((or (string-search-forward "\n" text 0) (not (fits? tail)))
           (append (if open? (flow width lead text face #t) (list (one-line width lead text face '()))) (below tail) purpose))
          ((fits? (append tail why)) (beside (append tail why)))
          (else (append (beside tail) purpose)))))
;; COLUMN is #f for one of several calls of a thing, which is told by its time and, a command, by how long it took and the last line it gave.
(define (sections--call s width depth n column default)
  (let ((open? (ss-open? s n default)))
    (define (timed) (append (list (pad depth) (sections--sign open?)) (sections--mark (list n)) (list (dim (clock (sn-start n)))) (cond ((eq? (sections--kind n) 'changed) (append-map (lambda (p) (list "  " p)) (sections--change (list n))))
                                  ((sn-running? n) (list (dim "  running")))
                                  ((not (eq? (sections--kind n) 'ran)) '())
                                  (else (let ((lines (string-split-lines (string-trim-right (sn-output n)))))
                                          (list (dim (string-append "  " (if (>= (or (sn-took n) 0) 1000) (string-append (span (sn-took n)) "  ") "") (cut (agent-tree--one-line (last lines)) (max 12 (- width (* 2 depth) 22))))))))))) 
    (sections--item width depth n open? column
      (lambda () (append (if column (sections--title width depth (list n) open? column) (list (timed)))
                         (cond (open? (sections--details n width (+ depth 1))) ((sn-failed? n) (list (sections--complaint-line n width (+ depth 1)))) (else '())))))))
;; CALLS, and the step at point when it said nothing: it is seen as its first call.
(define (sections--held s calls)
  (let ((at (ss-local s 'target)))
    (if (and at (sn-is? at 'step) (sections--silent? at) (pair? (sn-children at)) (memq (car (sn-children at)) calls)) (cons at calls) calls)))
(define (sections--thing s width depth group column calls)
  (if (null? (cdr calls)) (list (sections--call s width depth (car calls) column #f))
      (let* ((key (string-append group "/" (sn-text (car calls)))) (open? (ss-open? s key (eqv? (ss-level s) 3) (sections--held s calls))) (edits? (eq? (sections--kind (car calls)) 'changed)))
        (cons (session-item key depth #f (if open? 'open 'closed)
                            (append (sections--title width depth calls open? column)
                                    (if (and (not open?) (eq? (sections--end calls) 'failed)) (list (sections--complaint-line (last calls) width (+ depth 1))) '())))
              (if open? (map (lambda (c) (sections--call s width (+ depth 1) c #f (and edits? (sections--default s #t) (not (eqv? (ss-level s) 3))))) calls) '())))))

;;;; Groups
(define (sections--heading width key depth open? text)
  (session-item key depth #f (if open? 'open 'closed) (flow width (list (pad depth) (sections--sign open?)) text 'session-kind #t)))
;; What is open in a prompt: OWN, also in one opened by hand when only the prompts are shown.
(define (sections--default s own) (case (ss-level s) ((2) #f) ((3) #t) (else own)))
;; What failed or still runs is seen in a closed group too.
(define (sections--group s width depth key text calls default)
  (if (null? calls) '()
      (let* ((things (sections--failures-first (sections--things calls))) (open? (ss-open? s key (sections--default s default) (sections--held s calls)))
             (shown (if open? things (remove (lambda (t) (eq? (sections--end t) 'fine)) things))) (column (sections--column width shown)))
        (cons (sections--heading width key depth open? (text calls))
              (append-map (lambda (t) (sections--thing s width (+ depth 1) key column t)) shown)))))
(define (sections--reading calls)            ; "Read 3 files, searched once"
  (agent-tree--capital
   (string-join (filter-map (lambda (does)
                              (let ((cs (filter (lambda (c) (string=? (sn-does c) does)) calls)))
                                (and (pair? cs) (agent-tree--deed does (length cs) (and (not (any (lambda (c) (string=? (sn-tool c) "Bash")) cs)) (length (sections--things cs)))))))
                            '("read" "search" "web")) ", ")))
(define (sections--commit-item s width depth n)
  (let ((m (sections--commit n)) (open? (ss-open? s n #f)))
    (sections--item width depth n open? #f
      (lambda () (append (flow width (list (pad depth) (sections--sign open?) '("Committed " . session-kind) (dim (if (car m) (string-append (car m) " ") ""))) (cadr m) #f #t)
                         (if open? (sections--details n width (+ depth 1)) '()))))))
(define (sections--said s width depth n label default)      ; something said, whole or its first line
  (let* ((open? (ss-open? s (sn-key n) default)) (lead (append (list (pad depth) (sections--sign open?)) label)))
    (sections--item width depth n open? #f
      (lambda () (if open? (flow (sections--wide width) lead (sn-text n) #f #f) (list (one-line width lead (first-line (sn-text n)) #f '())))))))
(define (sections--on-the-way s width depth key steps)
  (if (null? steps) '()
      ;; A call that is searched for has its step open too, but it is not seen here: only a step that is gone to counts.
      (let ((open? (ss-open? s key (sections--default s #f) (filter (lambda (n) (eq? n (ss-local s 'target))) steps))))
        (cons (sections--heading width key depth open? (string-append "Other messages (" (number->string (length steps)) ")"))
              (if open? (map (lambda (n) (sections--said s width (+ depth 1) n (list (dim (string-append (clock (sn-start n)) "  "))) #t)) steps) '())))))
(define (sections--helpers s width depth key calls)
  (if (null? calls) '()
      (let* ((helpers (append-map sn-children calls)) (open? (ss-open? s key (sections--default s #t) (append calls helpers))))
        (cons (sections--heading width key depth open? (count-of (length helpers) "helper" "helpers"))
              (if open? (append-map (lambda (n) (sections--helper s width (+ depth 1) n)) helpers) '())))))
;; What CHILDREN, the parts of the node OWNER, hold, by kind.
(define (sections--body s width depth owner children)
  (let* ((answer (sections--answer owner)) (steps (sections--of 'step children)) (calls (sections--of 'call (append-map sn-children steps))))
    (define (key what) (string-append (sn-key owner) "/" what))
    (define (group kind text default) (list (sections--group s width depth (key (symbol->string kind)) text (sections--calls kind calls) default)))
    (define (each fn nodes) (map (lambda (n) (list (fn n))) nodes))
    (sections--spaced
     (append (if (memq answer steps) (list (list (sections--said s width depth answer '() (sections--default s #t)))) '())
             (each (lambda (n) (sections--said s width depth n '(("✗ " . session-bad)) #t)) (sections--errors steps))
             (each (lambda (n) (sections--commit-item s width depth n)) (sections--calls 'committed calls))
             (group 'changed (lambda (cs) (string-append "Changed " (count-of (length (sections--things cs)) "file" "files"))) #t)
             (group 'ran (lambda (cs) (string-append "Ran " (count-of (length cs) "command" "commands"))) #f)
             (group 'read sections--reading #f)
             (list (sections--helpers s width depth (key "helped") (sections--calls 'helped calls)))
             (group 'other (lambda (cs) (count-of (length cs) "other call" "other calls")) #f)
             (each (lambda (n) (sections--said s width depth n (list (cons (string-append (agent-entry-label (sn-row n)) "  ") 'session-kind)) #f)) (sections--of 'note children))
             (list (sections--on-the-way s width depth (key "said") (remove (lambda (n) (or (eq? n answer) (sections--silent? n))) steps)))))))

;;;; Sections
(define (sections--turn s width depth n default)
  (let ((open? (ss-open? s n default)) (branches (sections--of 'branch (sn-children n))))
    (define lead (list (pad depth) (sections--sign open?) (dim (string-append (clock (sn-start n)) "  "))))
    (append (list (sections--item width depth n open? #f
                    (lambda () (cons '() (if open? (flow (sections--wide width) lead (sn-text n) 'session-you #f) (sections--summary width lead (sn-text n) 'session-you n))))))
            (if open? (sections--body s width (+ depth 1) n (sn-children n)) '())
            (append-map (lambda (b) (sections--left s width depth b)) branches))))
;; An abandoned branch, a section beside the prompt it follows.
(define (sections--left s width depth n)
  (let* ((open? (ss-open? s n #f)) (turns (sn-children n)) (lead (list (pad depth) (sections--sign open?) '("Abandoned branch  " . session-fork))))
    (cons (sections--item width depth n open? #f
            (lambda () (cons '() (if open? (flow width lead (string-append (count-of (length turns) "prompt" "prompts") ", not part of what follows") 'dired-dim #t)
                                     (sections--summary width lead (sn-text n) 'dired-dim n)))))
          (if open? (sections--parts s width (+ depth 1) n) '()))))
(define (sections--parts s width depth n)    ; the turns of N, its last one open; before the first there may be other things
  (let ((loose (remove (lambda (c) (sn-is? c 'turn 'branch)) (sn-children n))) (end (last (sn-children n))))
    (append (if (null? loose) '() (sections--body s width depth n loose))
            (append-map (lambda (c) (case (sn-kind c) ((turn) (sections--turn s width depth c (eq? c end))) ((branch) (sections--left s width depth c)) (else '()))) (sn-children n)))))
;; A helper has mostly one prompt, its task: what it did stands beside that, not in it.
(define (sections--helper s width depth n)
  (let* ((open? (ss-open? s n (eqv? (ss-level s) 3))) (lead (list (pad depth) (sections--sign open?))) (inner (+ depth 1)))
    (define (part c)
      (cons (sections--said s width inner c '(("Task  " . session-kind)) #f)
            (sections--body s width inner c (sn-children c))))
    (cons (sections--item width depth n open? #f
            (lambda () (if open? (flow width lead (sn-text n) 'session-helper #t) (sections--summary width lead (sn-text n) 'session-helper n))))
          (if open? (append-map part (sections--of 'turn (sn-children n))) '()))))
(define (sections--layout s width) (sections--parts s width 0 session--main))

;;;; Why
(define-command (sections-why)
  "From something done to what the agent said before it, and from something said to what it did next; pressed again there, back (o)."
  (interactive)
  (let* ((from sections--why-from) (back (and from (eq? (ss-node-at (session-here)) (cdr from)) (car from)))) (set! sections--why-from #f)
    (if back (ss-reveal! (session-here) back #t) (sections--why)))
  #f)
(define sections--why-from #f)              ; (FROM . TO) of the last o
(define (sections--why)
  (let* ((s (session-here)) (n (ss-node-at s)) (turn (sn-up n 'turn)) (all (filter (lambda (x) (eq? (sn-up x 'turn) turn)) (vector->list session--order))))
    (define (go ok? nodes none) (let ((x (find ok? nodes))) (if x (begin (session--left! n) (set! sections--why-from (cons n x)) (ss-reveal! s x #t)) (user-error none))))
    (cond ((sn-is? n 'call) (go (lambda (x) (and (sn-is? x 'step) (< (sn-index x) (sn-index n)) (not (sections--silent? x)))) (reverse all) "It said nothing before this"))
          ((sn-is? n 'step) (go (lambda (x) (and (sn-is? x 'call) (> (sn-index x) (sn-index n)))) all "It did nothing after this"))
          (else (user-error "Only for what the agent did or said")))))

(define-session-view! 2 'sections "Sections" "What came of each prompt, sorted by kind and not by time: the answer first, then changes, commands, reading and helpers."
  "o why it did this, and back" sections--layout
  '((levels . ("Prompts and what came of them" "The headings in each prompt" "Everything down to the calls"))))
(evil-define-key 'normal 'session-sections-mode "o" 'sections-why)
(set-command-cooperative! 'sections-why)
