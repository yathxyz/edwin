;;; An agent's session as one tree of nodes, for the views in scm/session-*.scm. Workbench has turned what each harness
;;; stores into the same rows, so nothing here or in a view asks which harness wrote them. A session can be hundreds of
;;; megabytes: its prompts and what came of each are read at once, what is in a prompt when it is opened or in the
;;; background for as much as fits, and every word of an entry when it is looked at.
(require 'agent-tree)

;;;; Rows, more of them than scm/agent-tree.scm names
(define agent-entry-files (agent-entry--field 20))     ; what a read or an edit touched
(define agent-entry-lines (agent-entry--field 21))     ; (ADDED . REMOVED) of an edit, or #f
(define agent-entry-note (agent-entry--field 22))      ; compaction, interruption, notice, agent, task, context, owner, command
(define agent-entry-size (agent-entry--field 23))      ; characters of the entry, for a call with its results
(define agent-entry-did (agent-entry--field 24))       ; what came of a prompt
(define agent-entry-tokens (agent-entry--field 25))    ; (BEFORE . AFTER) of a compaction
(define (did-ref k) (lambda (did) (vector-ref did k)))
(define did-calls (did-ref 0)) (define did-runs (did-ref 1)) (define did-reads (did-ref 2)) (define did-edits (did-ref 3)) (define did-searches (did-ref 4)) (define did-webs (did-ref 5))
(define did-messages (did-ref 6)) (define did-helpers (did-ref 7)) (define did-others (did-ref 8)) (define did-files (did-ref 9)) (define did-failed (did-ref 10))
(define did-ended (did-ref 11)) (define did-answer (did-ref 12))      ; milliseconds, or #f while it runs; (ID . TEXT)

;;;; Nodes
;; KIND: session, turn, step (one round of the agent: what it said and its calls), call, helper, thought, note, error,
;; branch (what was abandoned at a fork). A node stays the same object while the session goes on, whatever comes to it.
(define-record-type <sn>
  (sn--make kind key source row rows text children parent start end errors index last tick entry)
  sn?
  (kind sn-kind) (key sn-key)
  (source sn-source)                          ; the history it is in
  (row sn-row sn-row!) (rows sn-rows sn-rows!) ; the row it stands for; a call's rows are the call and its results
  (text sn-text sn-text!)                     ; what a person reads first; long texts are cut, see sn-whole
  (children sn-children sn-children!)
  (parent sn-parent sn-parent!)
  (start sn-start sn-start!) (end sn-end sn-end!)      ; milliseconds, or #f
  (errors sn-errors sn-errors!)               ; failures in it, without those of helpers
  (index sn-index sn-index!)                  ; place in reading order
  (last sn-last sn-last!)                     ; and that of the last node in it
  (tick sn-tick sn-tick!)                     ; changes with anything in it: what was drawn from it is good for this one
  (entry sn--entry sn--entry!))               ; every word of it as an alist, asked, a string saying why not, or #f
(define-syntax sn-is?                         ; asked so often that it is no procedure
  (syntax-rules (quote)
    ((_ n (quote kind) ...) (let ((x n)) (and x (memq (sn-kind x) '(kind ...)) #t)))
    ((_ n kind) (let ((x n)) (and x (eq? (sn-kind x) kind))))))
(define (sn-agent n) (source-agent (sn-source n)))
(define (sn-id n) (and (sn-row n) (agent-entry-id (sn-row n))))
(define (sn-size n) (apply + (map agent-entry-size (if (sn-is? n 'call) (list (sn-row n)) (sn-rows n)))))      ; without what is in it
(define (sn-all-size n) (apply + (sn-size n) (map sn-all-size (sn-children n))))
(define (sn-note n) (and (sn-row n) (agent-entry-note (sn-row n))))
(define (sn-files n) (if (sn-row n) (agent-entry-files (sn-row n)) '()))
(define (sn-does n) (or (agent-entry-does (sn-row n)) "other"))      ; read, search, edit, run, web, message, helper, other
(define session--notes '((compaction . "Compacted") (interruption . "Interrupted") (notice . "Notice") (agent . "Agent message") (task . "Task") (context . "Context") (owner . "You") (command . "Command")))
(define session--deeds '(("run" . "Run") ("read" . "Read") ("edit" . "Edit") ("search" . "Search") ("web" . "Web") ("message" . "Message") ("helper" . "Helper")))
;; What N is in a word: what a call does, and only for one that is none of these the name of its tool.
(define (sn-tool n)
  (case (sn-kind n)
    ((call) (cond ((assoc (sn-does n) session--deeds) => cdr) (else (agent-entry-label (sn-row n)))))
    ((helper) "Helper") ((thought) "Thought") ((error) "Error")
    ((note) (cond ((assq (sn-note n) session--notes) => cdr) (else (agent-entry-label (sn-row n)))))
    (else "")))
(define (sn-failed? n) (and (sn-is? n 'call 'helper) (equal? (agent-entry-state (sn-row n)) "failed")))
(define (sn-stopped? n) (and (sn-is? n 'call 'helper) (equal? (agent-entry-state (sn-row n)) "stopped")))
(define (sn-running? n) (case (sn-kind n) ((call) (not (agent-entry-state (sn-row n)))) ((helper) (equal? (agent-entry-state (sn-row n)) "running")) (else #f)))
(define (sn-took n) (and (sn-start n) (sn-end n) (- (sn-end n) (sn-start n))))
(define (sn-calls n)                                                 ; the calls in N, not those of helpers
  (append-map (lambda (c) (case (sn-kind c) ((call) (list c)) ((step turn) (sn-calls c)) (else '()))) (sn-children n)))
(define (sn-helpers n) (append-map (lambda (c) (case (sn-kind c) ((helper) (list c)) ((step turn call) (sn-helpers c)) (else '()))) (sn-children n)))
(define (sn-path n) (let up ((n n) (out '())) (if n (up (sn-parent n) (cons n out)) out)))  ; from the session down to N
(define (sn-up n . kinds) (let up ((n n)) (cond ((not n) #f) ((memq (sn-kind n) kinds) n) (else (up (sn-parent n))))))
(define (sn-within? n outer) (and n outer (<= (sn-index outer) (sn-index n) (sn-last outer))))
;; Whether a new session that starts at FORK has N: before a prompt, or after anything else.
(define (sn-kept? n fork)
  (let ((helper (sn-up (sn-parent fork) 'helper)) (left (sn-up n 'branch)))
    (and (or (not helper) (sn-within? n helper)) (or (not left) (sn-within? fork left))
         (if (sn-is? fork 'turn) (< (sn-index n) (sn-index fork)) (or (<= (sn-index n) (sn-index fork)) (sn-within? n fork))))))
(define (sn-walk fn n) (fn n) (for-each (lambda (c) (sn-walk fn c)) (sn-children n)))

;;;; What came of a prompt, or of a helper: Workbench counted it, also where nothing in it was read yet
(define (sn-did n)
  (case (sn-kind n)
    ((turn) (agent-entry-did (sn-row n)))
    ((helper) (or (agent-entry-did (sn-row n)) (let ((in (session--source-of n))) (and in (source-head in) (vector-ref (source-head in) 7)))))
    (else #f)))
(define (did-sum did)                         ; "Read 6 files, searched 2 times, ran 1 command"
  (if (not did) ""
      (agent-tree--capital
       (string-join (filter-map (lambda (d) (let ((k ((car d) did))) (and (> k 0) (agent-tree--deed (cdr d) k (and (eq? (car d) did-edits) (did-files did))))))
                                (list (cons did-reads "read") (cons did-searches "search") (cons did-edits "edit") (cons did-runs "run") (cons did-webs "web") (cons did-messages "message") (cons did-helpers "helper") (cons did-others "other")))
                    ", "))))
;; How long a prompt went on, up to now while it runs; what runs on in the background does not count.
(define (sn-lasted n)
  (let ((did (and (sn-is? n 'turn) (sn-did n))))
    (cond ((not (sn-start n)) #f)
          (did (let ((end (or (did-ended did) (and (sn-busy? n) (* 1000 (current-time))) (sn-end n)))) (and end (max 0 (- end (sn-start n))))))
          (else (sn-took n)))))
(define (turn-did n) (let ((lasted (sn-lasted n)) (did (did-sum (sn-did n)))) (if lasted (string-append did (if (string=? did "") "" "  ") (agent-tree--span lasted)) did)))
(define (sn-answer n) (let ((did (sn-did n))) (and did (did-answer did) (cdr (did-answer did)))))      ; the last words, or #f
;; All of them, or their beginning until the rest is here: Workbench gives 300 bytes with the prompt.
(define (sn-answer-text n)
  (let* ((answer (let ((did (sn-did n))) (and did (did-answer did)))) (source (if (sn-is? n 'helper) (session--source-of n) (sn-source n))) (node (and answer source (session-of-row source (car answer)))))
    (cond ((not answer) #f)
          (node (sn-whole node))
          ((or (not source) (< (string-length (cdr answer)) 60)) (cdr answer))
          (else
           (let* ((key (string-append "answer:" (number->string (car answer)))) (held (session-node (string-append "words:" (source-name source) "/" key))))
             (sn-whole (or held
                           (let ((row (vector-copy (sn-row n))))
                             (for-each (lambda (k v) (vector-set! row k v)) '(0 2 4 5 16) (list (car answer) 'message (cdr answer) #t key))
                             (let ((words (session--node 'words source row '() (cdr answer) '()))) (sn-parent! words n) words)))))))))
;; Why the prompt N has no answer, or that the agent is at it, in a few words.
(define (sn-unanswered n)
  (let ((did (sn-did n)))
    (cond ((sn-busy? n) "It is still at work")
          ((any (lambda (c) (eq? (sn-note c) 'interruption)) (sn-children n)) "Interrupted")
          ((find (lambda (c) (eq? (sn-note c) 'command)) (sn-children n)) => sn-text)      ; what a command of the harness said
          ((and did (= (did-calls did) 0)) "No answer")
          (else "No answer after its last call"))))
(define (session-lacks) (let ((head (source-head (session--main-source)))) (if head (vector-ref head 8) '())))      ; ((WHAT . WHY) ...) of what the session cannot show
;; Whether N is at work now: the last prompt of an agent that runs, until it has ended.
(define (sn-busy? n)
  (or (sn-running? n)
      (and (sn-is? n 'turn) (sn-did n) (not (did-ended (sn-did n))) (not (sn-up n 'branch))
           (let ((src (sn-source n))) (and (source-head src) (equal? (vector-ref (source-head src) 2) "running") (eqv? (sn-id n) (last (source-starts src))))))))

;;;; One history: that of the session's own agent, or of a helper
(define-record-type <source>
  (source--make name agent session node rows by-row crew starts ranges parts revision total head notice busy?)
  source?
  (name source-name)                          ; tells apart the rows of different histories
  (agent source-agent) (session source-session)
  (node source-node source-node!)             ; what holds its prompts: the session, or a helper
  (rows source-rows source-rows!)             ; id -> row
  (by-row source-by-row source-by-row!)       ; id -> node
  (crew source-crew source-crew!)             ; the rows of the helpers it started, in that order
  (starts source-starts source-starts!)       ; ids of the prompts, ascending
  (ranges source-ranges source-ranges!)       ; (FIRST . LAST) of the ids held, ascending and apart
  (parts source-parts source-parts!)          ; id of a prompt, 0 before the first -> the nodes in it
  (revision source-revision source-revision!) (total source-total source-total!) (head source-head source-head!) (notice source-notice source-notice!)
  (busy? source-busy? source-busy!))          ; a page is on its way: #t, or waited when a view asked for another one meanwhile; failed while the views are told that none came

;;;; A session
(define-record-type <session>
  (session--make agent root order nodes sources tick shape most wanted asking places view place asked tree-at from told far far-busy?)
  session?
  (agent session-main-agent)
  (root session--root session--root!) (order session--order session--order!)      ; every node, in reading order
  (nodes session--nodes) (sources session--sources session--sources!)
  (tick session--tick session--tick!)
  (shape session--shape session--shape!)      ; the tick at which nodes came or went last
  (most session--most session--most!)         ; so many rows are read in the background
  (wanted session--wanted session--wanted!) (asking session--asking session--asking!)      ; entries to ask for; how many are on their way
  (places session--places session--places!)   ; where the reader was before each jump, the last first
  (view session--view-shown session--view-shown!)      ; number of the view shown, 0 before any
  (place session--place session--place!)      ; the node point was on in it
  (asked session--asked session--asked!)      ; the query, the same in every view
  (tree-at session--tree-at session--tree-at!) ; the item of the tree it came to
  (from session-from session-from!)           ; the buffer q goes back to
  (told session--told session--told!)         ; called when something came: (FN NEW?)
  (far session--far session--far!) (far-busy? session--far-busy? session--far-busy!))      ; what Workbench finds in all of it, a <far>; whether it is asked now
(define session--now #f)                      ; the session a command or an answer is about
(define (session-root) (session--root session--now))
(define (session-order) (session--order session--now))
(define (session-agent) (session-main-agent session--now))
(define (session-node key) (hash-table-ref/default (session--nodes session--now) key #f))
(define (session--source name) (find (lambda (x) (string=? (source-name x) name)) (session--sources session--now)))
(define (session--source-of helper) (session--source (sn-key helper)))
(define (session-of-row source id) (hash-table-ref/default (source-by-row source) id #f))
(define (session--next-tick!) (let ((k (+ 1 (session--tick session--now)))) (session--tick! session--now k) k))
(define (session--touch! n)                    ; and a helper with the call that started it: they share an entry
  (let ((k (session--next-tick!)))
    (for-each (lambda (c) (when (sn-is? c 'helper) (sn-tick! c k))) (sn-children n))
    (let up ((n n)) (when n (sn-tick! n k) (up (sn-parent n))))))

;;;; Ranges of ids
(define (ranges-add ranges first end)
  (let loop ((rs (sort (cons (cons first end) ranges) (lambda (a b) (< (car a) (car b))))) (out '()))
    (cond ((null? rs) (reverse out))
          ((and (pair? out) (<= (caar rs) (+ 1 (cdar out)))) (loop (cdr rs) (cons (cons (caar out) (max (cdar out) (cdar rs))) (cdr out))))
          (else (loop (cdr rs) (cons (car rs) out))))))
(define (ranges-have? ranges first end) (or (> first end) (any (lambda (r) (<= (car r) first end (cdr r))) ranges)))
(define (ranges-gap ranges first)             ; the first id from FIRST on that is not held
  (let ((r (find (lambda (r) (<= (car r) first (cdr r))) ranges))) (if r (+ 1 (cdr r)) first)))

;;;; From rows to nodes
(define (session--node kind source row rows text children)
  (let* ((key (string-append (symbol->string kind) ":" (source-name source) "/" (if row (agent-entry-key row) "0"))) (all (session--nodes session--now)) (old (hash-table-ref/default all key #f))
         (n (or old (sn--make kind key source row rows text children #f #f #f 0 0 0 0 #f))))
    (when old
      (unless (and (eq? row (sn-row old)) (= (length rows) (length (sn-rows old))) (every eq? rows (sn-rows old))) (sn-tick! old 0) (unless (eq? (sn--entry old) 'asked) (sn--entry! old #f)))
      (sn-row! old row) (sn-rows! old rows) (sn-text! old text)
      (unless (sn-is? old 'helper 'turn 'session) (unless (equal? (map sn-key children) (map sn-key (sn-children old))) (sn-tick! old 0)) (sn-children! old children)))
    (unless old (hash-table-set! all key n))
    (for-each (lambda (c) (sn-parent! c n)) (sn-children n))
    (for-each (lambda (r) (when (< (agent-entry-id r) agent-tree--helpers) (hash-table-set! (source-by-row source) (agent-entry-id r) n))) rows)
    n))
(define (session--said r)
  (let ((text (agent-entry-text r)))
    (cond ((and (agent-entry-is? r 'turn) (string=? (string-trim text) "")) "(no words)")
          ((and (agent-entry-is? r 'note) (string=? text (agent-entry-label r))) "")      ; it says no more than its name
          (else text))))
;; What a call says of itself; of a file read or changed first which, for only some harnesses give a purpose too.
(define (session--call-said r)
  (let ((text (agent-entry-text r)) (files (agent-entry-files r)))
    (if (and (member (agent-entry-does r) '("read" "edit")) (pair? files) (not (member text files)))
        (let ((named (string-append (car files) (if (null? (cdr files)) "" (format #f " and ~a more" (length (cdr files))))))) (if (string-search-forward (car files) text 0) text (string-append named " · " text)))
        text)))
(define (session--starts? r) (or (agent-entry-is? r 'turn) (eq? (agent-entry-note r) 'task)))
;; ROWS, those of one prompt in order, as nodes: steps with their calls, notes and errors.
(define (session--parts source rows)
  (let ((under (make-equal-hash-table)) (parts '()) (step '()))
    (define (below id kind) (filter (lambda (r) (agent-entry-is? r kind)) (reverse (hash-table-ref/default under id '()))))
    (define (call r)
      (let ((id (agent-entry-id r)))
        (let ((helpers (below id 'agent)) (said (session--call-said r)))
          (session--node 'call source r (cons r (below id 'result)) said      ; the call says shortly what its only helper is for
                         (map (lambda (h) (session--node 'helper source h (list h) (if (and (null? (cdr helpers)) (not (string=? said ""))) said (agent-entry-text h)) '())) helpers)))))
    (define (close-step!)
      (when (pair? step)
        (let* ((rs (reverse step)) (said (find (lambda (r) (agent-entry-is? r 'message)) rs)))
          (set! parts (cons (session--node 'step source (or said (car rs)) (if said (list said) '()) (if said (session--said said) "")
                                           (filter-map (lambda (r) (case (agent-entry-kind r) ((tool) (call r)) ((message) #f) (else (session--node (agent-entry-kind r) source r (list r) (session--said r) '())))) rs))
                            parts))
          (set! step '()))))
    (for-each (lambda (r) (when (agent-entry-parent r) (hash-table-set! under (agent-entry-parent r) (cons r (hash-table-ref/default under (agent-entry-parent r) '()))))) rows)
    (for-each
     (lambda (r)
       (case (agent-entry-kind r)
         ((result agent gap) #f)
         ((message tool error thought)
          ;; A round has its words once, before its calls: what is said after them begins the next one.
          (when (and (pair? step) (or (not (eqv? (agent-entry-step r) (agent-entry-step (car step)))) (and (agent-entry-is? r 'message) (any (lambda (x) (not (agent-entry-is? x 'thought))) step)))) (close-step!))
          (set! step (cons r step)))
         (else (close-step!) (set! parts (cons (session--node 'note source r (list r) (session--said r) '()) parts)))))
     rows)
    (close-step!)
    (reverse parts)))
;; The ids of the prompt START up to the next one, as (FIRST . LAST); START 0 is what stands before the first.
(define (source-span source start)
  (let ((next (find (lambda (id) (> id start)) (source-starts source)))) (cons (+ start 1) (- (or next (+ 1 (source-total source))) 1))))
;; The same for every prompt at once, as (START FIRST . LAST), oldest first.
(define (source-spans source)
  (let loop ((starts (cons 0 (source-starts source))) (out '()))
    (if (null? starts) (reverse out)
        (loop (cdr starts) (cons (cons* (car starts) (+ (car starts) 1) (- (if (pair? (cdr starts)) (cadr starts) (+ 1 (source-total source))) 1)) out)))))
(define (source-missing source) (filter-map (lambda (s) (and (not (ranges-have? (source-ranges source) (cadr s) (cddr s))) (car s))) (source-spans source)))      ; prompts not all here
(define (source-holds? source start) (let ((span (source-span source start))) (ranges-have? (source-ranges source) (car span) (cdr span))))
(define (source-rows-of source start)
  (let* ((span (source-span source start)) (own (filter-map (lambda (k) (hash-table-ref/default (source-rows source) (+ (car span) k) #f)) (iota (max 0 (- (cdr span) (car span) -1)))))
         (ids (make-equal-hash-table)))
    (for-each (lambda (r) (when (agent-entry-is? r 'tool) (hash-table-set! ids (agent-entry-id r) #t))) own)
    (append own (filter (lambda (r) (hash-table-contains? ids (agent-entry-parent r))) (source-crew source)))))
;; Put the prompts of SOURCE under its node, each with what of it was read; what was left at a fork stands before the prompt that went on.
(define (session--arrange! source)
  (let ((parts '()))
    (define (add! n) (set! parts (cons n parts)))
    (define (in start) (hash-table-ref/default (source-parts source) start '()))
    (define (turns parts)      ; oldest first, as prompts that hold what follows them
      (let loop ((ps parts) (out '()))
        (cond ((null? ps) (reverse out))
              ((sn-is? (car ps) 'turn)
               (let ((inner (take-while (lambda (p) (not (sn-is? p 'turn))) (cdr ps))))
                 (session--hold! (car ps) inner) (loop (list-tail (cdr ps) (length inner)) (cons (car ps) out))))
              (else (loop (cdr ps) (cons (car ps) out))))))
    (for-each add! (in 0))
    (for-each
     (lambda (id)
       (let* ((r (hash-table-ref/default (source-rows source) id #f)) (after (agent-entry-branch r)) (left? (lambda (p) (> (sn-id p) after))))
         (when (and after (< (+ after 1) id))
           (let ((left (filter left? parts)))
             (when (pair? left)
               (let ((inside (turns (reverse left))))
                 (set! parts (cons (session--node 'branch source (sn-row (car inside)) '() (sn-text (car inside)) inside) (remove left? parts)))))))
         (add! (session--node 'turn source r (list r) (session--said r) '()))
         (for-each add! (in id))))
     (source-starts source))
    (session--hold! (source-node source) (turns (reverse parts)))))
(define (session--hold! n children)
  (unless (and (= (length children) (length (sn-children n))) (every eq? children (sn-children n))) (sn-tick! n 0))
  (sn-children! n children) (for-each (lambda (c) (sn-parent! c n)) children))
;; Number the nodes and sum up what each holds. A tick of 0 is one that changed.
(define (session--settle-all!)
  (let ((count 0) (order '()) (tick (session--next-tick!)))
    (let settle ((n (session-root)))
      (sn-index! n count) (set! count (+ count 1)) (set! order (cons n order))
      (for-each settle (sn-children n))
      (sn-last! n (- count 1))
      (let* ((r (sn-row n)) (at (and r (agent-entry-at r))) (kids (sn-children n)) (starts (filter-map sn-start kids)) (ends (filter-map sn-end kids)) (did (and (sn-is? n 'turn 'helper) (sn-did n))))
        (sn-start! n (or at (and (pair? starts) (apply min starts))))
        (sn-end! n (let ((own (and at (+ at (or (and (sn-is? n 'call 'helper) (agent-entry-took r)) 0))))) (cond ((and did (did-ended did))) ((pair? ends) (apply max (or own 0) ends)) (else own))))
        (sn-errors! n (cond (did (did-failed did)) (else (apply + (if (or (sn-failed? n) (sn-is? n 'error)) 1 0) (map sn-errors (remove (lambda (c) (sn-is? c 'branch 'helper)) kids))))))
        (sn-tick! n (if (= 0 (sn-tick n)) tick (fold-left (lambda (most c) (max most (sn-tick c))) (sn-tick n) kids)))))
    (session--shape! session--now tick)
    (session--order! session--now (list->vector (reverse order)))))

;;;; Taking pages in
(define session--page 1024)
;; Whether two rows say the same: the handle of a helper is a new one in every page.
(define (session--same-row? a b)
  (and a (every (lambda (k) (let ((x (vector-ref a k)) (y (vector-ref b k))) (if (= k 15) (or (eq? x y) (and x y (agent-same? x y))) (equal? x y)))) session--fields)))
(define session--fields (iota 26))
;; PAGE of SOURCE: its rows, and with RANGE? the ids it covers without a hole. Gives whether anything changed.
(define (source-absorb! source page range?)
  (let* ((rows (source-rows source)) (all (append (vector->list (vector-ref page 4)) (vector->list (vector-ref page 3)))) (changed (filter (lambda (r) (not (session--same-row? (hash-table-ref/default rows (agent-entry-id r) #f) r))) all)) (crew (filter (lambda (r) (>= (agent-entry-id r) agent-tree--helpers)) changed))
         (own (filter (lambda (id) (< id agent-tree--helpers)) (map agent-entry-id (vector->list (vector-ref page 3))))) (starts (map agent-entry-id (filter session--starts? changed))) (had (source-starts source)) (total (source-total source)))
    (for-each (lambda (r) (hash-table-set! rows (agent-entry-id r) r)) changed)
    (when (pair? crew)
      (let ((ids (map agent-entry-id crew)))
        (source-crew! source (sort (append crew (remove (lambda (r) (memv (agent-entry-id r) ids)) (source-crew source))) (lambda (a b) (< (agent-entry-id a) (agent-entry-id b)))))))
    (source-revision! source (vector-ref page 0)) (source-total! source (vector-ref page 1)) (source-head! source (vector-ref page 5)) (source-notice! source (vector-ref page 7))
    (source-starts! source (sort (delete-duplicates (append starts had)) <))
    (when (and range? (pair? own)) (source-ranges! source (ranges-add (source-ranges source) (apply min own) (apply max own))))
    ;; The prompts whose rows are other ones now, or are all here for the first time.
    (let ((touched (delete-duplicates (map (lambda (r) (source-start-of source r)) (remove session--starts? changed)))))
      (for-each (lambda (s)
                  (when (and (or (memv (car s) touched) (not (hash-table-contains? (source-parts source) (car s)))) (ranges-have? (source-ranges source) (cadr s) (cddr s)))
                    (hash-table-set! (source-parts source) (car s) (session--parts source (source-rows-of source (car s))))))
                (source-spans source)))
    (or (pair? changed) (not (= total (source-total source))))))
(define (source-start-of source r)            ; the prompt the row R is in
  (let* ((id (let up ((r r)) (if (>= (agent-entry-id r) agent-tree--helpers) (or (agent-entry-parent r) 0) (agent-entry-id r)))))
    (fold-left (lambda (at start) (if (<= start id) start at)) 0 (source-starts source))))
(define (session--took-in! source)            ; after pages were taken in: the nodes stand again
  (session--arrange! source) (session--settle-all!))
(define (session--fresh! source)              ; its transcript was written anew
  (session--far! (source-session source) #f)
  (source-rows! source (make-equal-hash-table)) (source-by-row! source (make-equal-hash-table)) (source-parts! source (make-equal-hash-table)) (source-crew! source '()) (source-starts! source '()) (source-ranges! source '()) (source-total! source 0))

;; The prompts of SOURCE, page after page: READ is called with a query and what to do with the page.
(define (source-read-prompts source read done)
  (let more ((after 0))
    (read `((children . 0) (limit . ,session--page) ,@(if (> after 0) `((after . ,after)) '()))
          (lambda (page)
            (source-absorb! source page #f)
            (let ((ids (map agent-entry-id (vector->list (vector-ref page 3))))) (if (= (length ids) session--page) (more (last ids)) (done)))))))
;; The query for a page with the first row of the prompt START that is not here yet: from there on, or, when what comes soon after
;; is here, up to that, so that reading backwards takes in a whole page each time.
(define (source-query source start)
  (let* ((ranges (source-ranges source)) (from (ranges-gap ranges (car (source-span source start)))) (held (find (lambda (r) (> (car r) from)) ranges)) (half (quotient session--page 2)))
    `((around . ,(max 1 (min (source-total source) (if (and held (<= (- (car held) from) session--page)) (- (car held) half) (+ from half))))) (limit . ,session--page))))
(define (source-read-now source)
  (lambda (query use) (let ((page (agent-read (source-agent source) query))) (if (eq? page 'stale) (user-error "This history was replaced; read it again (gr)") (use page)))))
;; Without waiting: one page at a time for each history. FN is called when it was taken in.
(define (source-ask! source query fn)
  (let ((session session--now))
    (source-busy! source #t)
    (agent-read-later (source-agent source) query
                      (lambda (page)
                        (let ((waited? (eq? (source-busy? source) 'waited)))
                          (source-busy! source #f)
                          (set! session--now session)
                          (cond ((not (vector? page)) (source-failed source page))
                                (else (fn page) (when (and waited? (not (source-busy? source))) (session--tell! #f)))))))))
(define (source-failed source why)
  (if (eq? why 'stale) (begin (session--fresh! source) (session--read-prompts-later source))
      (begin (source-notice! source why) (source-busy! source 'failed) (session--tell! #f) (source-busy! source #f))))      ; drawn again, a view does not ask for it at once again
(define (session--tell! new?) (when (session--told session--now) ((session--told session--now) session--now new?)))
(define (session--read-prompts-later source)
  (source-read-prompts source (lambda (query use) (source-ask! source query use))
                       (lambda () (session--took-in! source) (session--tell! #f) (session--read-more source))))

;;;; What is in a prompt or a helper
(define (session--start-id n) (if (sn-is? n 'turn) (sn-id n) 0))
(define (sn-read? n)                          ; whether all that is in N is here
  (case (sn-kind n)
    ((turn) (source-holds? (sn-source n) (sn-id n)))
    ((helper) (or (not (agent-entry-agent (sn-row n))) (let ((in (session--source-of n))) (and in (source-revision in) (null? (source-missing in))))))
    (else #t)))
(define (session--helper-source! n)
  (or (session--source-of n)
      (let ((in (source--make (sn-key n) (agent-entry-agent (sn-row n)) session--now n (make-equal-hash-table) (make-equal-hash-table) '() '() '() (make-equal-hash-table) #f 0 #f #f #f)))
        (session--sources! session--now (append (session--sources session--now) (list in))) in)))
;; Read what is in N and is not here yet, waiting for it.
(define (sn-read! n)
  (unless (sn-read? n)
    (let* ((helper? (sn-is? n 'helper)) (source (if helper? (session--helper-source! n) (sn-source n))) (read (source-read-now source)))
      (when (and helper? (not (source-revision source))) (source-read-prompts source read (lambda () #f)))
      (for-each (lambda (start)
                  (let more () (unless (source-holds? source start) (let ((before (source-ranges source))) (read (source-query source start) (lambda (page) (source-absorb! source page #t))) (unless (equal? before (source-ranges source)) (more))))))
                (if helper? (source-missing source) (list (sn-id n))))
      (session--took-in! source))))
;; The same without waiting; the views are told when it is here.
(define (sn-read-later n)
  (unless (sn-read? n)
    (let* ((helper? (sn-is? n 'helper)) (source (if helper? (session--helper-source! n) (sn-source n))))
      (if (source-busy? source) (when (eq? (source-busy? source) #t) (source-busy! source 'waited))
          (if (and helper? (not (source-revision source))) (session--read-prompts-later source)
              (let ((start (if helper? (let ((missing (source-missing source))) (and (pair? missing) (car missing))) (sn-id n))))
                (when start (session--read-part source start (lambda () (sn-read-later n))))))))))
(define (session--read-part source start next)
  (let ((before (source-ranges source)))
    (source-ask! source (source-query source start)
                 (lambda (page)
                   (source-absorb! source page #t) (session--took-in! source)
                   (if (equal? before (source-ranges source)) (source-failed source (or (source-notice source) "Workbench does not give the rest of it"))
                       (begin (session--tell! #f) (next)))))))
;; In the background the newest prompts, for as many rows as every view is quick with; the older ones when they are opened.
(define session--background 4000)
;; All of it, for a search. Gives how many prompts are still to come.
(define (session-read-all!)
  (let ((source (session--main-source)))
    (session--most! session--now 1000000000)
    (session--read-more source)
    (length (source-missing source))))

;; What Workbench finds for WORDS, a string, and KIND, error, edit or #f, in every word of the history, also in what is not here.
(define-record-type <far>
  (far--make words kind lines starts state until)
  far?
  (words far-words) (kind far-kind)
  (lines far-lines)                           ; id of a row -> the line with the words
  (starts far-starts far-starts!)             ; the prompts these rows are in
  (state far-state far-state!)                ; asking, done, or unable: then all is read
  (until far-until far-until!))               ; how far it came, when that takes long
(define (session-find! words kind)
  (let ((far (session--far session--now)))
    (if (and far (string=? words (far-words far)) (eq? kind (far-kind far))) far
        (let ((far (far--make words kind (make-equal-hash-table) '() 'asking #f)))
          (session--far! session--now far)
          (unless (session--far-busy? session--now) (session--find-on! far '()))      ; one at a time: while a query is typed only the last one counts
          far))))
(define (session--find-on! far on)
  (let ((session session--now) (source (session--main-source)))
    (session--far-busy! session #t)
    (agent-read-later (source-agent source) `((find . ,(far-words far)) (in . all) (limit . 1024) ,@(if (far-kind far) `((kind . ,(far-kind far))) '()) ,@on)
                      (lambda (page)
                        (set! session--now session) (session--far-busy! session #f)
                        (cond ((not (eq? far (session--far session))) (when (session--far session) (session--find-on! (session--far session) '())))
                              ((eq? page 'stale) (session--far! session #f))      ; replaced while it was searched: the view asks again
                              ((not (vector? page)) (far-state! far 'unable))
                              (else (session--found! source far page)))
                        (session--tell! #f)))))
(define (session--found! source far page)
  (let ((rows (map (lambda (h) (hash-table-set! (far-lines far) (agent-entry-id (vector-ref h 0)) (vector-ref h 1)) (vector-ref h 0)) (vector->list (vector-ref page 2)))) (next (vector-ref page 4)))
    (far-starts! far (delete-duplicates (append (map (lambda (r) (source-start-of source r)) rows) (far-starts far))))
    (far-until! far (vector-ref page 5))
    (if (and next (vector-ref page 3)) (session--find-on! far `((after . ,next) (revision . ,(vector-ref page 0)))) (far-state! far 'done))
    (session--read-more source)))
;; The line of N that FAR has, or #f. Only the session's own history was searched, and a helper's has the same ids.
(define (far-line far n)
  (let ((line (lambda (id) (hash-table-ref/default (far-lines far) id #f))))
    (and (sn-row n) (string=? (source-name (sn-source n)) "") (or (any (lambda (r) (line (agent-entry-id r))) (sn-rows n)) (and (sn-is? n 'helper) (line (sn-entry-id n)))))))
(define (session--far-missing source)         ; prompts with something found that are not here yet
  (let ((far (and (string=? (source-name source) "") (session--far (source-session source)))))
    (if (and far (pair? (far-starts far))) (filter (lambda (s) (memv s (far-starts far))) (source-missing source)) '())))
;; What a search for FAR still waits for, in words, or #f; without one all of the session is read.
(define (session-to-come far)
  (define (reading count) (and (> count 0) (string-append "still reading " (count-of count "prompt" "prompts"))))
  (cond ((or (not far) (eq? (far-state far) 'unable)) (reading (session-read-all!)))
        ((eq? (far-state far) 'done) (let ((source (session--main-source))) (session--read-more source) (reading (length (session--far-missing source)))))
        ((far-until far) => (lambda (at) (string-append "searched up to " (clock at))))
        (else "searching")))
(define (session--held source) (apply + (map (lambda (r) (+ 1 (- (cdr r) (car r)))) (source-ranges source))))
(define (session--read-more source)
  (let ((start (and (not (source-busy? source))
                    (let* ((found (session--far-missing source))
                           (missing (cond ((pair? found) found) ((< (session--held source) (if (string=? (source-name source) "") (session--most session--now) 1000)) (source-missing source)) (else '()))))
                      (and (pair? missing) (last missing))))))
    (when start (session--read-part source start (lambda () (session--read-more source))))))

;;;; Opening a session, and going on with it
(define sessions '())
(define (session-for agent told)              ; the session of AGENT, read now as far as its prompts; it is the one that is meant from here on
  (or (find (lambda (m) (and (agent-same? (session-main-agent m) agent) (begin (set! session--now m) #t))) sessions)
      (let* ((m (session--make agent #f '#() (make-string-hash-table) '() 1 0 session--background '() 0 '() 0 #f "" #f #f told #f #f)) (before session--now))
        (set! session--now m)
        (let ((source (source--make "" agent m #f (make-equal-hash-table) (make-equal-hash-table) '() '() '() (make-equal-hash-table) #f 0 #f #f #f)) (done? #f))
          (session--sources! m (list source))
          (session--root! m (session--node 'session source #f '() (agent-name agent) '()))
          (source-node! source (session-root))
          (unwind-protect
           (begin (source-read-prompts source (source-read-now source) (lambda () #f)) (set! done? #t))
           (unless done? (set! session--now before)))
          (session--took-in! source)
          (set! sessions (cons m sessions))
          (session--read-more source)
          m))))
(define (session--main-source) (car (session--sources session--now)))
;; Whether this Workbench says what came of each prompt; an older one does not, and the tree is what shows its sessions.
(define (session-told?) (let ((starts (filter (lambda (n) (sn-is? n 'turn)) (sn-children (session-root))))) (or (null? starts) (and (sn-did (last starts)) #t))))
(define (session-forget! m) (set! sessions (remove (lambda (x) (eq? x m)) sessions)))
;; What came since the last look, for the session's own history and for those of helpers that run.
(define (session-poll! m)
  (set! session--now m)
  (for-each (lambda (source)
              (when (and (not (source-busy? source)) (source-revision source) (or (string=? (source-name source) "") (sn-running? (source-node source))))
                (source-ask! source `((since . ,(source-revision source)) (limit . ,session--page))
                             (lambda (page)
                               (let* ((total (source-total source)) (last-start (if (pair? (source-starts source)) (last (source-starts source)) 0)) (reset? (vector-ref page 6)) (changed? (source-absorb! source page #t)))
                                 ;; More came than a page holds: prompts may be among what is not here.
                                 (when reset? (source-ask! source `((children . 0) (after . ,last-start) (limit . ,session--page)) (lambda (page) (source-absorb! source page #f) (session--took-in! source) (session--tell! #t))))
                                 (when changed? (session--took-in! source) (session--tell! (> (source-total source) total))))))))
            (session--sources m)))

;;;; Every word of an entry
(define (entry-get e field) (let ((p (and (pair? e) (assq field e)))) (and p (cdr p))))
(define session--asks 4)                      ; so many at a time
;; The entry of N as an alist, or #f: then it is asked for, and the views are told when it is here.
(define (sn-entry n)
  (let ((e (sn--entry n)))
    (cond ((or (pair? e) (null? e)) e)
          ((or e (not (sn-row n))) #f)
          (else (sn--entry! n 'asked) (session--wanted! session--now (append (session--wanted session--now) (list n))) (session--ask-next!) #f))))
(define (session--ask-next!)
  (let ((session session--now) (wanted (session--wanted session--now)))
    (when (and (pair? wanted) (< (session--asking session) session--asks))
      (let* ((n (car wanted)) (source (sn-source n)) (rows (sn-rows n)))
        (session--wanted! session (cdr wanted)) (session--asking! session (+ 1 (session--asking session)))
        (agent-read-later (source-agent source) `((entry . ,(sn-entry-id n)) (revision . ,(source-revision source)))
                          (lambda (e)
                            (set! session--now session)
                            (session--asking! session (- (session--asking session) 1))
                            (sn--entry! n (cond ((eq? e 'stale) #f) ((not (equal? rows (sn-rows n))) #f) (else e)))
                            (session--touch! n)
                            (session--ask-next!)
                            (when (or (= 0 (session--asking session)) (pair? (sn--entry n))) (session--tell! #f)))))
      (session--ask-next!))))
(define (sn-entry-id n) (agent-entry-id (sn-row (if (sn-is? n 'helper) (sn-parent n) n))))      ; a helper is told by the call that started it
(define (sn-entry-now n)                      ; all of it, the longest texts too, waiting for it
  (let ((e (agent-read (sn-agent n) `((entry . ,(sn-entry-id n)) (revision . ,(source-revision (sn-source n))) (whole . #t)))))
    (when (eq? e 'stale) (user-error "This history was replaced; read it again (gr)"))
    e))
(define (sn-fault n) (and (string? (sn--entry n)) (sn--entry n)))      ; why an entry could not be read
;; All that N says, or its beginning until the rest is here.
(define (sn-whole n) (if (and (sn-row n) (agent-entry-more? (sn-row n))) (or (entry-get (sn-entry n) 'text) (sn-text n)) (sn-text n)))
;; What came back of a call, or its beginning.
(define (sn-output n) (session--came-back n (sn-entry n)))
(define (session--came-back n e)
  (let ((out (entry-get e 'output)))
    (cond (out (vector-ref out 0))
          ((and (pair? e) (string=? (sn-does n) "helper")) "")      ; only that it started
          (else (string-join (map agent-entry-text (cdr (sn-rows n))) "\n")))))
(define (sn-says-back n) (session--came-back n (sn--entry n)))      ; the same without asking for it
(define (sn-exit n) (let ((out (entry-get (sn-entry n) 'output))) (and out (vector-ref out 1))))
;; The words of N that are here already, for a search: nothing is asked for.
(define (sn-says n)
  (let ((e (sn--entry n)))
    (string-append
     (if (sn-is? n 'call 'helper 'note) (string-append (sn-tool n) " ") "") (sn-text n) "\n"
     (if (sn-is? n 'call) (string-append (string-join (sn-files n) "\n") "\n") "")
     (if (pair? e)
         (string-join (append (filter-map (lambda (k) (entry-get e k)) '(purpose command path query url text task))
                              (map (lambda (a) (string-append (car a) " " (cdr a))) (or (entry-get e 'args) '())) (map (lambda (c) (vector-ref c 3)) (or (entry-get e 'changes) '()))
                              (let ((out (entry-get e 'output))) (if out (list (vector-ref out 0)) '()))) "\n")
         (string-join (map agent-entry-text (if (pair? (sn-rows n)) (cdr (sn-rows n)) '())) "\n")))))
(provide 'session-model)
