;;; An agent's session for the candidate views (2 to 7): one model of nodes, and what every view shares: folds, search
;;; that opens and closes them, fuzzy finding, raw records, context, forks and motion. A view is only a layout: a
;;; procedure that gives the items to show, in order. The present tree (scm/agent-tree.scm) is candidate 1.

;;;; Nodes
;; KIND: session, turn, step (one round of the agent: what it said and its calls), call, helper, note, error, branch (what
;; abandoned at a fork). ROW is the agent-entry it stands for, ROWS all of them; TEXT what a person reads first.
(define-record-type <sn>
  (sn--make kind key agent row rows text children parent start end errors index last words)
  sn?
  (kind sn-kind) (key sn-key)
  (agent sn-agent)                       ; handle of the agent whose history it is in
  (row sn-row) (rows sn-rows)            ; a call's rows are the call and its results
  (text sn-text)
  (children sn-children sn-children!)
  (parent sn-parent sn-parent!)
  (start sn-start sn-start!) (end sn-end sn-end!)      ; milliseconds, or #f
  (errors sn-errors sn-errors!)          ; failed calls in it
  (index sn-index sn-index!)             ; place in reading order
  (last sn-last sn-last!)                ; and that of the last node in it
  (words sn--words sn--words!))          ; everything it says, in small letters, made when first searched
(define-syntax sn-is?                  ; asked so often that it is no procedure
  (syntax-rules (quote)
    ((_ n (quote kind) ...) (let ((x n)) (and x (memq (sn-kind x) '(kind ...)) #t)))
    ((_ n kind) (let ((x n)) (and x (eq? (sn-kind x) kind))))))
(define (sn-full row) (vector-ref row 20))
(define (sn-row-tokens row) (vector-ref row 21))
(define (sn-id n) (and (sn-row n) (agent-entry-id (sn-row n))))
(define (sn-tokens n) (apply + (map sn-row-tokens (sn-rows n)))) ; of the node alone, without its children
(define (sn-all-tokens n) (apply + (sn-tokens n) (map sn-all-tokens (sn-children n))))
(define (sn-tool n)                                                 ; "Bash", "Edit"; "search_files" for a tool of a server
  (let ((name (agent-entry-label (sn-row n))))
    (cond ((and (sn-is? n 'note) (agent-entry-is? (sn-row n) 'turn)) "Notice")
          ((string-prefix? "mcp__" name) (substring name (string-search-backward "__" name (string-length name)) (string-length name)))
          (else name))))
;; How the line of a call begins: $ where the command follows, or the tool's name where words say what it is for.
(define (sn-tool-sign n)
  (let ((tool (sn-tool n)) (text (sn-text n)))
    (if (and (string=? tool "Bash") (not (regexp-match (regexp (string-append "\"description\": ?\"" (regexp-quote (substring text 0 (min 16 (string-length text)))))) (sn-input n)))) "$" tool)))
(define (sn-does n) (or (agent-entry-does (sn-row n)) "other"))      ; read, search, edit, run, web, message, helper, other
(define (sn-failed? n) (and (sn-is? n 'call) (equal? (agent-entry-state (sn-row n)) "failed")))
(define (sn-running? n) (case (sn-kind n) ((call) (not (agent-entry-state (sn-row n)))) ((helper) (equal? (agent-entry-state (sn-row n)) "running")) (else #f)))
(define (sn-input n) (sn-full (sn-row n)))                          ; every word of a call's input
(define (sn-output n) (string-join (map sn-full (cdr (sn-rows n))) "\n"))  ; and of what came back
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
(define (sn-says n)            ; all of it as text, a call's JSON with its line breaks and quotes as they are meant
  (if (sn-is? n 'call) (string-append (sn-tool n) " " (sn-text n) "\n" (string-replace (string-replace (sn-input n) "\\n" "\n") "\\\"" "\"") "\n" (sn-output n))
      (string-append (if (sn-is? n 'helper) (string-append (sn-tool n) " ") "") (sn-text n) (if (and (pair? (sn-rows n)) (not (eq? (sn-text n) (sn-full (car (sn-rows n)))))) (string-append "\n" (string-join (map sn-full (sn-rows n)) "\n")) ""))))
(define (sn-search-text n) (or (sn--words n) (let ((w (string-downcase (sn-says n)))) (sn--words! n w) w)))

;;;; The model
(define session--main #f)     ; the root node
(define session--nodes #f)    ; key -> node
(define session--order #f)    ; every node, in reading order
(define session--by-row #f)   ; "AGENT/ROW-ID" -> node
(define (session-node key) (hash-table-ref/default session--nodes key #f))
(define (session--row-key agent id) (string-append (session-agent-id agent) "/" (number->string id)))
(define (session-of-row agent id) (hash-table-ref/default session--by-row (session--row-key agent id) #f))
(define (session--node kind agent row rows text children)
  (let ((n (sn--make kind (string-append (symbol->string kind) ":" (session-agent-id agent) "/" (if row (agent-entry-key row) "0")) agent row rows text children #f #f #f 0 0 0 #f)))
    (for-each (lambda (c) (sn-parent! c n)) children)
    (for-each (lambda (r) (when (< (agent-entry-id r) agent-tree--helpers) (hash-table-set! session--by-row (session--row-key agent (agent-entry-id r)) n))) rows)
    n))
;; All that the row R says: its own text ends after 700 bytes. An empty prompt had only a picture or a file.
(define (session--text r)
  (let* ((text (agent-entry-text r)) (full (sn-full r)) (k (min 100 (max 0 (- (string-length text) 4)))))
    (cond ((and (string? full) (> (string-length full) (string-length text)) (> k 0) (string-prefix? (substring text 0 k) full)) full)
          ((and (agent-entry-is? r 'turn) (string=? (string-trim text) "")) "(no words)")
          (else text))))
;; What stands among the prompts and was not typed by a person; and a command such as /compact as it was typed.
(define session--told-by-program (regexp "^\\s*(\\[Request interrupted|<(system-reminder|local-command|task-notification|bash-std|user-prompt-submit|new-diagnostics))"))
(define session--tags (regexp "</?[a-z][a-z-]*>"))
(define session--slash (regexp "<command-name>\\s*(/?[^<]*?)\\s*</command-name>"))
(define session--slash-with (regexp "<command-args>\\s*([^<]*?)\\s*</command-args>"))
(define (session--prompt-text r)
  (let* ((text (session--text r)) (name (regexp-match session--slash text)) (with (and name (regexp-match session--slash-with text))))
    (cond (name (string-append (cadr name) (if (and with (not (string=? (cadr with) ""))) (string-append " " (cadr with)) "")))
          ((regexp-match session--told-by-program text) (string-trim (regexp-replace session--tags text "")))
          (else text))))
;; The history of AGENT as nodes: turns with their steps; an abandoned branch stands before the turn that went on.
(define (session--read agent)
  (let* ((rows (vector->list (session-rows agent)))
         (main (filter (lambda (r) (< (agent-entry-id r) agent-tree--helpers)) rows))
         (under (make-equal-hash-table)) (parts '()) (step '()))
    (define (below id kind) (filter (lambda (r) (agent-entry-is? r kind)) (reverse (hash-table-ref/default under id '()))))
    (define (of-call? r) (and (agent-entry-is? r 'result) (agent-entry-parent r)))
    (define (call r)
      (let ((id (agent-entry-id r)))
        (session--node 'call agent r (cons r (below id 'result)) (agent-entry-text r) (map helper (below id 'agent)))))
    (define (helper r)
      (session--node 'helper agent r (list r) (agent-entry-text r) (if (agent-entry-agent r) (session--read (agent-entry-agent r)) '())))
    (define (close-step!)
      (when (pair? step)
        (let* ((rs (reverse step)) (said (and (agent-entry-is? (car rs) 'message) (car rs))) (rest (if said (cdr rs) rs)))
          (set! parts (cons (session--node 'step agent (car rs) (if said (list said) '()) (if said (session--text said) "")
                                           (map (lambda (r) (if (agent-entry-is? r 'tool) (call r) (session--node 'error agent r (list r) (session--text r) '()))) rest))
                            parts))
          (set! step '()))))
    ;; Parts, oldest first, as turns that hold what follows them.
    (define (turns parts)
      (let loop ((ps parts) (out '()))
        (cond ((null? ps) (reverse out))
              ((sn-is? (car ps) 'turn)
               (let collect ((rest (cdr ps)) (in '()))
                 (if (and (pair? rest) (not (sn-is? (car rest) 'turn))) (collect (cdr rest) (cons (car rest) in))
                     (begin (sn-children! (car ps) (reverse in)) (for-each (lambda (c) (sn-parent! c (car ps))) in)
                            (loop rest (cons (car ps) out))))))
              (else (loop (cdr ps) (cons (car ps) out))))))
    (for-each (lambda (r) (when (agent-entry-parent r) (hash-table-set! under (agent-entry-parent r) (cons r (hash-table-ref/default under (agent-entry-parent r) '()))))) rows)
    (for-each
     (lambda (r)
       (cond
        ((of-call? r) #f)
        ((agent-entry-is? r 'turn)
         (close-step!)
         (let ((after (agent-entry-branch r)))
           (when (and after (< (+ after 1) (agent-entry-id r)))
             (let* ((left? (lambda (p) (> (sn-id p) after))) (left (filter left? parts)))
               (when (pair? left)
                 (let ((inside (turns (reverse left))))
                   (set! parts (cons (session--node 'branch agent (sn-row (car inside)) '() (sn-text (car inside)) inside) (remove left? parts))))))))
         (set! parts (cons (session--node (if (regexp-match session--told-by-program (agent-entry-text r)) 'note 'turn) agent r (list r) (session--prompt-text r) '()) parts)))
        ((and (agent-entry-step r) (agent-entry-is? r 'message 'tool 'error))
         (when (and (pair? step) (not (eqv? (agent-entry-step r) (agent-entry-step (car step))))) (close-step!))
         (set! step (cons r step)))
        (else (close-step!) (set! parts (cons (session--node 'note agent r (list r) (session--text r) '()) parts)))))
     main)
    (close-step!)
    (turns (reverse parts))))
(define (session-load!)
  (set! session--nodes (make-string-hash-table)) (set! session--by-row (make-string-hash-table))
  (let* ((agent (session-agent)) (root (session--node 'session agent #f '() (agent-name agent) '())) (count 0) (order '()))
    (sn-children! root (session--read agent))
    (for-each (lambda (c) (sn-parent! c root)) (sn-children root))
    (let settle ((n root))
      (sn-index! n count) (set! count (+ count 1)) (set! order (cons n order))
      (hash-table-set! session--nodes (sn-key n) n)
      (for-each settle (sn-children n))
      (sn-last! n (- count 1))
      (let* ((r (sn-row n)) (at (and r (agent-entry-at r))) (kids (sn-children n))
             (starts (filter-map sn-start kids)) (ends (filter-map sn-end kids)))
        (sn-start! n (or at (and (pair? starts) (apply min starts))))
        (sn-end! n (let ((own (and at (+ at (or (and (sn-is? n 'call 'helper) (agent-entry-took r)) 0))))) (if (pair? ends) (apply max (or own 0) ends) own)))
        (sn-errors! n (apply + (if (sn-failed? n) 1 0) (map sn-errors (if (sn-is? n 'helper) '() (remove (lambda (c) (sn-is? c 'branch)) kids)))))))
    (set! session--order (list->vector (reverse order)))
    (set! session--main root) root))

;;; What every view says about a prompt: the same numbers everywhere
;; From its start until its last part was over; what a call before that left running in the background does not count.
(define (sn-lasted n)
  (let ((parts (remove (lambda (c) (sn-is? c 'branch)) (sn-children n))))
    (cond ((not (sn-start n)) #f) ((null? parts) (sn-took n))
          ((any sn-running? (cons (last parts) (sn-calls (last parts)))) (- (* 1000 (current-time)) (sn-start n)))
          ((sn-end (last parts)) => (lambda (end) (- end (sn-start n)))) (else #f))))
;; "Read 6 files, ran 1 command", from the call nodes; for a prompt with how long it took.
(define (calls-did calls) (let ((sum (calls-sum calls))) (substring sum 0 (or (string-search-forward "  " sum 0) (string-length sum)))))
(define (turn-did n) (let ((lasted (sn-lasted n))) (string-append (calls-did (sn-calls n)) (if lasted (string-append "  " (span lasted)) ""))))

;;;; Views
;; LAYOUT is called with the state S and the width in columns, and gives items; START and STOP are called as the view
;; comes and goes; STATUS gives what its mode line says; LEVELS are the words for the three levels; WORDS gives the words of a query to mark; ASK, called with S and a query, shows what matches it, or is none; DRAWN with S when its text is there; DAYS? whether it shows the days itself; MOVED with S and the node when point went to another node. KEYS is the line of keys shown for it.
(define-record-type <session-view> (session--view number name title idea keys layout levels start stop moved words status ask drawn days?) session-view?
  (number session-view-number) (name session-view-name) (title session-view-title) (idea session-view-idea) (keys session-view-keys)
  (layout session-view-layout) (levels session-view-levels) (start session-view-start) (stop session-view-stop) (moved session-view-moved) (words session-view-words) (status session-view-status) (ask session-view-ask) (drawn session-view-drawn) (days? session-view-days?))
(define session--views '())
(define session-common-keys "TAB fold · S-TAB levels · / search, n N · C-o back · s find · J raw · C context · F fork · P write · ? keys")
;; (define-session-view! 2 'sections "Sections" "One sentence." "1-4 level · …" layout `((start . ,fn) (stop . ,fn) (moved . ,fn)))
(define (define-session-view! number name title idea keys layout #!optional more)
  (define (given k) (let ((p (and more (not (default-object? more)) (assq k more)))) (and p (cdr p))))
  (%define-derived-mode (symbol-append 'session- name '-mode) 'session-view-mode title #f)   ; its own keys: evil-define-key 'normal 'session-NAME-mode
  (set! session--views (sort (cons (session--view number name title idea keys layout (or (given 'levels) '("Prompts only" "Prompts and steps" "Everything down to the calls")) (given 'start) (given 'stop) (given 'moved) (or (given 'words) session--words) (or (given 'status) (lambda (s) "")) (or (given 'ask) session--ask!) (or (given 'drawn) (lambda (s) #f)) (given 'days?))
                                   (remove (lambda (v) (= (session-view-number v) number)) session--views))
                             (lambda (a b) (< (session-view-number a) (session-view-number b))))))

;; The state of one view: FOLDS what the reader opened or closed; FORCED the nodes a search has open for now; LEVEL 1
;; prompts, 2 steps, 3 calls, or #f for the view's own; HITS the nodes found; LOCALS what a view keeps for itself.
(define-record-type <ss> (ss--make view buffer items folds forced level query hits fork at locals) ss?
  (view ss-view) (buffer ss-buffer) (items ss-items ss-items!) (folds ss-folds) (forced ss-forced ss-forced!) (level ss-level ss-level!)
  (query ss-query ss-query!) (hits ss-hits ss-hits!) (fork ss-fork ss-fork!) (at ss-at ss-at!) (locals ss-locals))
(defvar-local session--state #f "The view of the session this buffer shows.")
(define session--states '())
(define (session-here) (or session--state (user-error "No session here")))
(define (ss-local s name #!optional value) (hash-table-ref/default (ss-locals s) name (if (default-object? value) #f value)))
(define (ss-local! s name value) (hash-table-set! (ss-locals s) name value))

;;; Items: what a layout gives. KEY is unique in the buffer (often the node's); DEPTH orders motion; NODE what the keys act
;;; on, or #f for a line that is no node; FOLD open, closed or #f; LINES a list of lines, each a list of strings and
;;; (TEXT . FACE).
(define (session-item key depth node fold lines) (vector key depth node fold lines))
(define (si-key i) (vector-ref i 0)) (define (si-depth i) (vector-ref i 1)) (define (si-node i) (vector-ref i 2))
(define (si-fold i) (vector-ref i 3)) (define (si-lines i) (vector-ref i 4))
;; Whether KEY (a node or a string) is open: the search has it open, or as the reader left it, or by the level, or DEFAULT.
;; NODES are those a string stands for: the group is open while the search is at one of them or in it.
(define (ss-open? s key default #!optional nodes)
  (let* ((n (and (sn? key) key)) (key (if n (sn-key n) key)))
    (cond ((member key (ss-forced s)) #t)
          ((and (not (default-object? nodes)) (any (lambda (n) (or (eq? n (ss-local s 'target)) (member (sn-key n) (ss-forced s)))) nodes)) #t)
          ((hash-table-contains? (ss-folds s) key) (hash-table-ref/default (ss-folds s) key #f))
          ((and n (ss-level s)) (case (sn-kind n) ((session) #t) ((turn) (>= (ss-level s) 2)) ((step note branch) (>= (ss-level s) 3)) (else default)))
          (else default))))
(define (ss-fold! s key open?) (hash-table-set! (ss-folds s) (if (sn? key) (sn-key key) key) open?))
(define (ss-hit? s n) (and (pair? (ss-hits s)) (memq n (ss-hits s)) #t))

;; Of NODES each one once.
(define (sn-distinct nodes) (let ((seen (make-string-hash-table))) (filter (lambda (n) (and (not (hash-table-contains? seen (sn-key n))) (begin (hash-table-set! seen (sn-key n) #t) #t))) nodes)))

;;; Pieces for lines
(define (dim s) (cons s 'dired-dim))
(define (pad depth) (make-string (* 2 depth) #\space))
(define (fold-sign fold) (case fold ((open) (dim "▾ ")) ((closed) (dim "▸ ")) (else "  ")))
;; Columns, which are more than characters where the text is Chinese or has pictures in it.
(define session--maybe-wide (regexp "[\u1100-\u11ff\u2300-\u23ff\u2600-\u27bf\u2b00-\u2bff\u2e80-\uffff]"))
(define (columns text) (if (regexp-match session--maybe-wide text) (display-string-column text) (string-length text)))
(define (pieces-width pieces) (fold-left (lambda (sum p) (+ sum (columns (if (pair? p) (car p) p)))) 0 pieces))
(define (cut text most)
  (if (<= (columns text) most) text
      (let shorter ((k (min (string-length text) (max 0 (- most 1)))))
        (let ((over (- (columns (substring text 0 k)) (max 0 (- most 1)))))
          (if (> over 0) (shorter (max 0 (- k (max 1 (quotient over 2))))) (string-append (substring text 0 k) "…"))))))
(define (plain text) (string-join (map (lambda (l) (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) l))) (agent-prose text 400)) " "))
(define (first-line text) (agent-tree--one-line (plain (let* ((t (string-trim text)) (t (if (> (string-length t) 1000) (substring t 0 1000) t))) (cond ((string-search-forward "\n\n" t 0) => (lambda (i) (substring t 0 i))) (else t))))))
;; One line: LEAD, as much of TEXT as fits in WIDTH, TAIL.
(define (one-line width lead text face tail)
  (let ((said (cut (agent-tree--one-line text) (max 12 (- width (pieces-width lead) (pieces-width tail))))))
    (append lead (list (if face (cons said face) said)) tail)))
;; TEXT wrapped to WIDTH, the first line after LEAD, the rest under it. Markdown is shown as what it means unless PLAIN?.
(define (flow width lead text face plain? #!optional tail)
  (let* ((indent (pieces-width lead)) (under (list (make-string indent #\space))) (tail (if (default-object? tail) '() tail)) (lines (agent-prose text (- width indent) plain?)) (end (- (length lines) 1)))
    (map (lambda (l k)
           (let ((said (map (lambda (p) (if (and face (string? p)) (cons p face) p)) l)))
             (append (if (and (null? l) (> k 0)) '() (append (if (= k 0) lead under) said)) (if (= k end) tail '()))))
         lines (iota (+ end 1)))))
(define (clock ms) (if ms (let ((at (decode-wall-time (/ ms 1000) 'local))) (define (two n) (string-pad-left (number->string n) 2 #\0)) (string-append (two (vector-ref at 3)) ":" (two (vector-ref at 4)))) ""))
(define (day ms)                       ; "Tuesday 22 December 2026"
  (let* ((seconds (/ ms 1000)) (at (decode-wall-time seconds 'local)) (days (inexact->exact (floor (/ (+ seconds (* 60 (vector-ref at 6))) 86400)))))
    (format #f "~a ~a ~a ~a" (list-ref '("Thursday" "Friday" "Saturday" "Sunday" "Monday" "Tuesday" "Wednesday") (modulo days 7)) (vector-ref at 2)
            (list-ref '("January" "February" "March" "April" "May" "June" "July" "August" "September" "October" "November" "December") (- (vector-ref at 1) 1)) (vector-ref at 0))))
(define span agent-tree--span)
(define count-of agent-tree--count)
(define (tokens n) (if (< n 1000) (number->string n) (string-append (number->string (quotient (+ n 500) 1000)) "k")))
;; "Read 6 files, searched 2 times, ran 1 command  14s", from the call nodes.
(define (calls-sum calls) (if (null? calls) "" (agent-tree--sum (map sn-row calls))))
;; At most MOST lines of TEXT, taken as it is, then how many more there are.
(define (excerpt width depth text face most)
  (let* ((lines (if (string=? (string-trim text) "") '() (flow width (list (pad depth)) (string-trim-right text) face #t))) (n (length lines)))
    (if (<= n most) lines (append (take lines most) (list (list (pad depth) (dim (string-append (count-of (- n most) "more line" "more lines") " (RET: all)"))))))))
;; The input of a call as a person reads it: a command, a path and what changed. Lines of pieces.
(define (call-input-lines n width depth most)
  (let* ((full (sn-input n)) (json (guard (e (#t #f)) (parse-json full))))
    (define (get k) (let ((v (and (pair? json) (pair? (car json)) (assoc k json)))) (and v (string? (cdr v)) (cdr v))))
    (define (diff sign text face) (map (lambda (l) (list (pad depth) (cons (cut (string-append sign " " l) (- width (* 2 depth))) face))) (string-split-lines text)))
    (cond ((get "command") => (lambda (c) (excerpt width depth (string-append "$ " c) #f most)))
          ((get "old_string") (let ((all (append (diff "-" (get "old_string") 'git-removed) (diff "+" (or (get "new_string") "") 'git-added)))) (if (> (length all) most) (append (take all most) (list (list (pad depth) (dim "… (RET: all)")))) all)))
          ((get "content") => (lambda (c) (excerpt width depth c 'git-added most)))
          ((get "prompt") => (lambda (c) (excerpt width depth c #f most)))
          (else (excerpt width depth full #f most)))))
(define (string-split-lines text) (string-split text #\newline))

;;;; Showing it
(define (ss-windows s) (filter (lambda (w) (eq? (window-buffer w) (ss-buffer s))) (window-list)))
(define (session--start key)
  (let ((span (agent-tree-span key))) (and span (let skip ((p (car span))) (if (and (< p (- (cdr span) 1)) (eqv? (char-after p) #\newline)) (skip (+ p 1)) p)))))
(define (ss-item-at s) (with-current-buffer (ss-buffer s) (let ((key (agent-tree-key))) (and key (find (lambda (i) (string=? (si-key i) key)) (ss-items s))))))
;; The node the keys act on: that of the item at point, or of what that is part of, or else of the nearest one above it, or the first.
(define (ss-node-at s)
  (let* ((i (ss-item-at s)) (above (if i (memq i (reverse (ss-items s))) '()))
         (found (cond ((not i) #f) ((si-node i) i) ((find (lambda (x) (and (si-node x) (< (si-depth x) (si-depth i)))) above) => (lambda (x) x)) (else (or (find si-node above) (find si-node (ss-items s)))))))
    (and found (si-node found))))
(define (ss-item-in items n) (find (lambda (i) (eq? (si-node i) n)) items))
(define (ss-item-of s n) (ss-item-in (ss-items s) n))
;; The item among ITEMS that shows N: its own, or the first in it of a step or call that has none, or that of the innermost node around it.
(define (ss-shown-in items n)
  (define (down n) (or (ss-item-in items n) (and (sn-is? n 'step 'call) (any down (sn-children n)))))
  (let up ((n n)) (and n (or (down n) (up (sn-parent n))))))
(define (ss-shown s n) (ss-shown-in (ss-items s) n))
;; Draw S again; TO is the node point goes to, else it stays where it is.
(define (ss-render! s #!optional to)
  (with-current-buffer (ss-buffer s)
    (let* ((to (and (not (default-object? to)) to))
           (items (let draw ((columns (agent-tree-columns)) (again? #t))
                    (let* ((width (max 30 (- columns (if (< columns 60) 1 2)))) (items (session--from-first (session--with-days s (session--marks s width ((session-view-layout (ss-view s)) s width))))))
                      (agent-tree-draw! (map (lambda (i) (cons (si-key i) (si-lines i))) items))
                      (let ((now (agent-tree-columns))) (if (and again? (<= now width)) (draw now #f) items))))))     ; more digits in the line numbers
      (ss-items! s items)
      (when to
        (let ((i (ss-shown s to)))
          (when i
            (goto-char (session--start (si-key i)))
            (when (ss-hit? s to) (session--to-words! s i))
            (for-each (lambda (w) (set-window-point! w (point))) (ss-windows s))
            (ss-see! s (session--start (si-key i)) (point)))))
      (session--paint s)
      ((session-view-drawn (ss-view s)) s)
      (agent-tree-status! (if (null? (ss-hits s)) (if (string=? (ss-query s) "") ((session-view-status (ss-view s)) s) (string-append "nothing has “" (ss-query s) "”"))
                              (let* ((n (or (ss-local s 'hit) (ss-node-at s))) (k (list-index (lambda (h) (eq? h n)) (ss-hits s)))) (format #f "~a: ~a of ~a" (ss-query s) (if k (+ k 1) "–") (length (ss-hits s)))))))
    (session--follow))
  #f)
;; ITEMS with the day above the first prompt of each, when they are of several. A view that has them itself leaves them out.
(define (session--with-days s items)
  (let ((before #f) (of (lambda (i) (and (= (si-depth i) 0) (sn-is? (si-node i) 'turn) (sn-start (si-node i)) (day (sn-start (si-node i)))))))
    (if (or (session-view-days? (ss-view s)) (ss-local s 'by-size) (not (sn-start session--main)) (string=? (day (sn-start session--main)) (day (sn-end session--main)))) items
        (append-map (lambda (i)
                      (let ((now (of i)))
                        (if (or (not now) (equal? now before)) (list i)
                            (begin (set! before now) (list (session-item (string-append "day:" (si-key i)) 0 #f #f (list '() (list (cons now 'session-kind)))) i)))))
                    items))))
;; ITEMS without an empty line above the first.
(define (session--from-first items)
  (let ((i (and (pair? items) (car items))))
    (if (and i (pair? (si-lines i)) (null? (car (si-lines i)))) (cons (session-item (si-key i) (si-depth i) (si-node i) (si-fold i) (cdr (si-lines i))) (cdr items)) items)))
;; Point to the words searched for, in the line of the item I that has all of them, or the rarest.
(define (session--to-words! s i)
  (let ((words ((session-view-words (ss-view s)) (ss-query s))) (span (agent-tree-span (si-key i))))
    (when (and (pair? words) span)
      (let* ((lines (string-split-lines (string-downcase (buffer-substring (car span) (cdr span))))) (longest (car (sort (list-copy words) (lambda (a b) (> (string-length a) (string-length b))))))
             (has? (lambda (l ws) (every (lambda (w) (string-search-forward w l 0)) ws))) (k (or (list-index (lambda (l) (has? l words)) lines) (list-index (lambda (l) (has? l (list longest))) lines))))
        (when k
          (goto-char (+ (car span) (apply + (map (lambda (l) (+ 1 (string-length l))) (take lines k)))
                        (apply min (filter-map (lambda (w) (string-search-forward w (list-ref lines k) 0)) words)))))))))
;; Scroll so that the line of AT, with up to three more under it, is seen in the windows of S, and what is from FROM on if
;; there is room. ROWS: how many a window will have. AGAIN? places it anew, with no empty rows under the end.
(define (ss-see! s from at #!optional rows again?)
  (let ((here (selected-window)) (line line-number-at-pos))
    (for-each
     (lambda (w)
       (unless (eq? w here) (select-window w))
       (with-current-buffer (ss-buffer s)
         (let* ((rows (if (or (default-object? rows) (not rows)) (window-row-count w) rows)) (under (if (< rows 8) 1 3)) (end (line (point-max))) (at (line at)) (from (max 1 (if (< (- at (line from)) (- rows under 1)) (line from) (- at under)))) (to (min end (+ at under)))
                (top (line (window-text-start (capture-buffer-edit-target)))) (new (cond ((and (not (default-object? again?)) again?) (- at (quotient rows 2))) ((and (>= from top) (< to (+ top rows))) #f)
                                                                             ((and (>= from top) (< to (+ top rows 8))) (- to rows -1)) (else (- at (quotient rows 2))))))
           (when new
             (window-text-start (capture-buffer-edit-target) (save-excursion (goto-char (point-min)) (forward-line (- (max 1 (min from new (- end rows -1))) 1)) (point)))))))
     (ss-windows s))
    (unless (eq? here (selected-window)) (select-window here))))
;; What every view gets: under the hit the search is on, the words it was found by when its own lines do not have them;
;; and the place a fork would start, with all that the new session would not have dimmed.
(define (session--marks s width items)
  (let ((hit (ss-local s 'hit)) (words ((session-view-words (ss-view s)) (ss-query s))) (fork (ss-fork s)))
    (define (fork-line)
      (let ((says (cut "╰──▸ a new session starts here, without the grey " width))) (list (session-item "fork" 0 #f #f (list (list (cons (string-append says (make-string (max 0 (- (min width 100) (string-length says))) #\─)) 'session-fork)))))))
    (define lost #f)      ; how deep the last node stands that is not kept: headings in it are not kept either
    (define (kept? i)
      (cond ((si-node i) => (lambda (n) (let ((kept? (sn-kept? n fork))) (set! lost (cond ((not kept?) (if (and lost (< lost (si-depth i))) lost (si-depth i))) ((and lost (> (si-depth i) lost)) lost) (else #f))) kept?)))
            (else (not (and lost (> (si-depth i) lost))))))
    (define (as-kept i)
      (if (or (not fork) (kept? i)) i
          (session-item (si-key i) (si-depth i) (si-node i) (si-fold i) (map (lambda (l) (map (lambda (p) (dim (if (pair? p) (car p) p))) l)) (si-lines i)))))
    (define (says? i) (let ((text (string-downcase (string-join (map (lambda (l) (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) l))) (si-lines i)) "\n")))) (every (lambda (w) (string-search-forward w text 0)) words)))
    (let ((hit-item (and hit (pair? words) (ss-shown-in items hit)))
          (fork-item (and fork (not (sn-is? fork 'turn)) (let ((all (filter (lambda (i) (and (si-node i) (sn-within? (si-node i) fork))) items))) (if (pair? all) (last all) (ss-shown-in items fork))))))
      (if (not (or hit-item fork)) items
          (append-map
           (lambda (i)
             (append (if (and fork (sn-is? fork 'turn) (eq? i (ss-shown-in items fork))) (fork-line) '())      ; the prompt written anew
                     (list (as-kept i))
                     (if (and (eq? i hit-item) (not (says? i)))
                         (list (session-item (string-append (si-key i) ":found") (+ 1 (si-depth i)) #f #f
                                             (list (list (pad (+ 1 (si-depth i))) (cons "┊ " 'session-fork) (cut (session-found hit words) (- width 4 (* 2 (+ 1 (si-depth i)))))))))
                         '())
                     (if (eq? i fork-item) (fork-line) '())))
           items)))))
;; The line of N's text where the rarest of WORDS stands, a little before it.
(define (session-found n words)
  (let* ((word (car (sort (list-copy words) (lambda (a b) (> (string-length a) (string-length b))))))
         (lines (string-split-lines (sn-says n))) (all (lambda (l) (let ((l (string-downcase l))) (every (lambda (w) (string-search-forward w l 0)) words))))
         (line (or (find all lines) (find (lambda (l) (string-search-forward word (string-downcase l) 0)) lines) "")) (at (or (string-search-forward word (string-downcase line) 0) 0)))
    (string-trim (if (> at 40) (string-append "…" (substring line (- at 30) (string-length line))) line))))
(define (session--words query) (search-first--values (search-first--terms query) 'word 'file))
;; Mark the words searched for where they are seen.
(define (session--paint s)
  (when (eq? (window-buffer (selected-window)) (ss-buffer s))
    (let ((words ((session-view-words (ss-view s)) (ss-query s))))
      (search-highlights!
       (if (null? words) #f
           (let ((text (string-downcase (buffer-string))) (left 800))
             (list->vector
              (append-map (lambda (w)
                            (let loop ((from 0) (out '()))
                              (let ((at (and (> left 0) (string-search-forward w text from))))
                                (if at (begin (set! left (- left 1)) (loop (+ at (string-length w)) (cons (vector (+ at 1) (+ at 1 (string-length w))) out))) out))))
                          words))))))))

;;; Going to a node: what it is folded into opens, for now or, with KEEP?, for good.
(define (ss-reveal! s n #!optional keep?)
  (let ((path (map sn-key (let ((p (sn-path n))) (take p (- (length p) 1))))))
    (ss-forced! s path) (ss-local! s 'target n)
    (ss-render! s n)
    (when (and (not (default-object? keep?)) keep?) (session--settle! s))))

;;;; Search: words in any order in everything a node says, outputs too, and the filters of Search first (search.scm)
(define (session-matches query)
  (let ((asked? (search-first--asked (search-first--terms query) sn-search-text)))
    (if asked? (filter (lambda (n) (and (not (sn-is? n 'session 'branch)) (asked? n))) (vector->list session--order)) '())))
(define (session--ask! s query)
  (let ((n (ss-node-at s)))
    (ss-query! s query) (ss-hits! s (session-matches query)) (ss-local! s 'hit #f) (ss-forced! s '())
    (if n (ss-reveal! s n #t) (ss-render! s))))
(define (session--saved s) (vector (hash-table->alist (ss-folds s)) (ss-node-at s) (ss-query s) (ss-hits s)))
(define (session--back! s saved)
  (ss-local! s 'target #f)
  (hash-table-clear! (ss-folds s)) (for-each (lambda (e) (hash-table-set! (ss-folds s) (car e) (cdr e))) (vector-ref saved 0))
  (ss-forced! s '()) (ss-local! s 'hit #f) (ss-query! s (vector-ref saved 2)) (ss-hits! s (vector-ref saved 3))
  (ss-render! s (vector-ref saved 1)))
(define session--queries '())            ; the queries before, for M-p in the prompt, the last first
(define (session--keep-query! query)
  (let ((query (string-trim query))) (unless (string=? query "") (set! session--queries (cons query (delete query session--queries))))))
;; SEARCH as you type. Edwin stops a search after eight seconds, which would close the prompt under the next letter; no
;; handler sees that stop, so it is told by the clock.
(define (session--in-time search)
  (let ((start (real-time)) (done? #f))
    (call/ec (lambda (leave)
               (unwind-protect (begin (search) (set! done? #t))
                               (unless (or done? (< (- (real-time) start) 7900)) (leave (message "Too many hits to show; type on"))))))))
(define session--searching #f)          ; steps to the next or previous hit while the prompt is open
(define (session--hit! s n) (ss-local! s 'hit n) (if n (ss-reveal! s n) (ss-render! s)))
(define-command (session-search)
  "Search everything said, called and answered as you type (/). Each hit opens what it is folded into and closes it again
when the search goes on; C-s and C-r in the prompt, then n and N, step through the hits; C-g goes back."
  (interactive)
  (let* ((s (session-here)) (saved (session--saved s)) (from (let ((n (vector-ref saved 1))) (if n (sn-index n) 0))) (done? #f))
    (define (changed text)
      (session--in-time
       (lambda ()
         (unless (string=? text (ss-query s))
           (let ((hits (session-matches text)))
             (ss-query! s text) (ss-hits! s hits)
             (if (pair? hits) (session--hit! s (or (find (lambda (n) (>= (sn-index n) from)) hits) (car hits)))
                 (begin (ss-local! s 'hit #f) (ss-forced! s '()) (ss-render! s (vector-ref saved 1)))))))))
    (set! session--searching (lambda (step) (session--step s step)))
    (unwind-protect
     (begin (session--keep-query! (read-minibuffer-string "Search: " "" changed (list->vector session--queries))) (set! done? #t) (session--left! (vector-ref saved 1)))
     (begin (set! session--searching #f) (unless done? (session--back! s saved)))))
  #f)
(define (session--step s by)
  (let* ((hits (ss-hits s)) (n (or (ss-local s 'hit) (ss-node-at s))) (at (if n (sn-index n) 0))
         (next (if (> by 0) (find (lambda (h) (> (sn-index h) at)) hits) (find (lambda (h) (< (sn-index h) at)) (reverse hits)))))
    (when (null? hits) (user-error (if (string=? (ss-query s) "") "Nothing searched for yet; / searches" "No hits")))
    (session--hit! s (or next (if (> by 0) (car hits) (last hits)))))
  #f)
(define (session--search-on by) (if session--searching (session--searching by) (begin (session--leave!) (session--step (session-here) by))))
(define-command (session-search-next) "Go to the next hit (n; C-s in the prompt)." (interactive) (session--search-on 1))
(define-command (session-search-previous) "Go to the previous hit (N; C-r in the prompt)." (interactive) (session--search-on -1))
(define-key minibuffer-local-map "C-s" 'session-search-next)
(define-key minibuffer-local-map "C-r" 'session-search-previous)
(define (session--word-here)                  ; the word at point, or the next one on its line
  (or (thing-at-point 'symbol) (save-excursion (and (re-search-forward "[[:alnum:]]" (line-end-position) #t) (begin (backward-char) (thing-at-point 'symbol))))))
(define (session--search-word by)
  (let ((s (session-here)) (word (or (session--word-here) (user-error "No word here"))))
    (session--leave!) ((session-view-ask (ss-view s)) s (string-downcase word)) (session--step s by)))
(define-command (session-word-next) "Search for the word at point, forward (*)." (interactive) (session--search-word 1))
(define-command (session-word-previous) "Search for the word at point, backward (#)." (interactive) (session--search-word -1))
(define-command (session-clear)
  "End the search: its marks go and what it opened closes, except around point. Without one, take the mark of a fork away (ESC)."
  (interactive)
  (let* ((s (session-here)) (query (ss-query s)))
    (if (string=? query "") (begin (ss-fork! s #f) (ss-render! s))
        (begin (session--keep-query! query) ((session-view-ask (ss-view s)) s "") (message "The search is over; / and then M-p bring “~a” back" (string-trim query)))))
  #f)

;;;; Back to where the reader was before a jump, in whatever view
(define session--places '())   ; the last first
(define (session--left! n) (when (and n (not (and (pair? session--places) (eq? n (car session--places))))) (set! session--places (cons n session--places))))
(define (session--leave!) (session--left! (ss-node-at (session-here))))
(define-command (session-back) "Back to where you were before the last jump or search (C-o)." (interactive)
  (let* ((s (session-here)) (here (ss-node-at s)) (places (if (and (pair? session--places) (eq? here (car session--places))) (cdr session--places) session--places)))
    (when (null? places) (user-error "No earlier place"))
    (set! session--places (cdr places))
    (ss-reveal! s (car places) #t))
  #f)

;;;; Fuzzy finding over every node
(define (session-label n)
  (string-append (clock (sn-start n)) "  "
                 (case (sn-kind n) ((turn) "You: ") ((step) "") ((call) (string-append (if (sn-failed? n) "✗ " "") (sn-tool n) ": ")) ((helper) "helper: ") ((note) "note: ") (else ""))
                 (cut (agent-tree--one-line (sn-text n)) 220)))
(define-command (session-find)
  "Find any entry by a few of its letters (s). The view follows the choice; C-g puts everything back."
  (interactive)
  (let* ((s (session-here)) (saved (session--saved s)) (done? #f)
         (rows (filter-map (lambda (n) (and (not (sn-is? n 'session 'branch)) (not (string=? (sn-text n) "")) (vector (sn-key n) (session-label n) n))) (vector->list session--order))))
    (unwind-protect
     (let ((n (%read-live-candidates "Find: " "session-find" (vector (vector "" (list->vector rows))) (lambda (publish status) (lambda () #f))
                                     `((on-select . ,(lambda (n) (when (and n (not done?)) (ss-reveal! s n))))
                                       (annotate . ,(lambda (n) (let ((t (sn-up (sn-parent n) 'turn))) (if t (cut (agent-tree--one-line (sn-text t)) 48) ""))))))))
       (set! done? #t)
       (when n (session--left! (vector-ref saved 1)) (ss-forced! s '()) (ss-reveal! s n #t)))
     (unless done? (session--back! s saved))))
  #f)

;;;; What the node at point is
(define (session--node-here) (or (ss-node-at (session-here)) (user-error "No entry here")))
(define (session--rows-of n)                  ; all rows a node stands for, a step's calls too
  (append (sn-rows n) (if (sn-is? n 'step) (append-map sn-rows (filter (lambda (c) (sn-is? c 'call 'error)) (sn-children n))) '())))
(define (session--last-row n)                 ; a branch and the session stand for all in them, a helper for the call that started it
  (let ((rows (session--rows-of n))) (cond ((sn-is? n 'helper) (session--last-row (sn-parent n))) ((pair? rows) (last rows)) ((pair? (sn-children n)) (session--last-row (last (sn-children n)))) (else (user-error "No entry here")))))
(define (session--revision agent) (vector-ref (agent-read agent '((limit . 1))) 0))
(define (session-raw n) ; the stored records behind N, one JSON value to a line
  (let ((agent (sn-agent n))) (define revision (session--revision agent))
    (apply string-append (delete-duplicates (map (lambda (r) (agent-read-records agent revision (agent-entry-id r)))
                                                 (filter (lambda (r) (not (agent-entry-is? r 'result))) (let ((rows (session--rows-of n))) (if (null? rows) (list (session--last-row n)) rows))))))))
(define-command (session-record) "Show the stored JSON of the entry at point (J)." (interactive)
  (agent-tree--show "*Agent Record*" (json-lines-pretty (session-raw (session--node-here))) agent-record-mode) #f)
(define-command (session-whole) "Every word of the entry at point in a buffer of its own (RET on a call)." (interactive)
  (let ((n (session--node-here))) (agent-tree--show "*Agent Entry*" (string-join (map sn-full (session--rows-of n)) "\n\n") special-mode)) #f)
(define-command (session-copy) "Copy every word of the entry at point (y)." (interactive)
  (agent-tree--copied (string-join (map sn-full (session--rows-of (session--node-here))) "\n\n")))
(define-command (session-copy-record) "Copy the stored JSON of the entry at point (Y)." (interactive) (agent-tree--copied (session-raw (session--node-here))))
(define-command (session-context)
  "Show what the model had in front of it at the entry at point (C); F there writes the first prompt of a fork."
  (interactive)
  (let* ((n (session--node-here)) (row (session--last-row n)) (agent (sn-agent n))
         (context (agent-read-context agent (session--revision agent) (agent-entry-id row) #f 256)) (buffer (agent-context-buffer)))
    (with-current-buffer buffer (setq-local agent-context--state (vector agent row context (vector->list (vector-ref context 3)) (vector-ref context 4))))
    (switch-to-buffer buffer) (agent-context--draw) (goto-char (point-min)))
  #f)
(define-command (session-fork)
  "Show where a new session would start after the entry at point, and write its first prompt (F). ESC takes the mark away."
  (interactive)
  (let* ((s (session-here)) (n (session--node-here)) (row (session--last-row n)) (agent (sn-agent n)))
    (ss-fork! s n) (ss-render! s)
    (let ((mark (session--start "fork")))      ; the message takes the lower half
      (when mark (ss-see! s (with-current-buffer (ss-buffer s) (point)) mark (max 4 (- (quotient (window-row-count) 2) 3)))))
    (let ((context (vector-copy (agent-read-context agent (session--revision agent) (agent-entry-id row) #f 1))))
      (vector-set! context 1 (session--fork-after n))
      (agent-tree--fork agent row context))))
;; What a new session that starts at N goes on from, in the words the views have for it.
(define (session--fork-after n)
  (let* ((title (lambda (n) (if (sn-is? n 'call) (string-append (sn-tool n) " " (sn-text n)) (sn-text n))))
         (last-of (lambda (n) (if (and (sn-is? n 'step) (string=? (sn-text n) "") (pair? (sn-children n))) (last (sn-children n)) n)))
         (n (if (sn-is? n 'turn) (find (lambda (x) (and (< (sn-index x) (sn-index n)) (sn-is? x 'turn 'step 'call 'note) (sn-kept? x n) (eq? (sn-agent x) (sn-agent n)))) (reverse (vector->list session--order))) n)))
    (if n (first-line (title (last-of n))) "the start")))
(define-command (session-message) "Write a message to the agent (P)." (interactive)
  (let ((n (ss-node-at (session-here)))) (agent-tree-send (if (and n (sn-is? n 'helper)) (agent-entry-agent (sn-row n)) (session-agent)))) #f)

;;;; Folds and motion
(define (session--item) (or (ss-item-at (session-here)) (user-error "Nothing here")))
;; What the search opened stays as it is seen.
(define (session--settle! s)
  (for-each (lambda (k) (ss-fold! s k #t)) (ss-forced s))
  (for-each (lambda (i) (when (and (eq? (si-fold i) 'open) (not (and (si-node i) (string=? (si-key i) (sn-key (si-node i)))))) (ss-fold! s (si-key i) #t))) (ss-items s))
  (ss-forced! s '()) (ss-local! s 'target #f))
(define (session--fold-item! s i open?)
  (session--settle! s)
  (ss-fold! s (si-key i) open?) (when (si-node i) (ss-fold! s (si-node i) open?))
  (ss-render! s))
(define-command (session-toggle) "Open or close what is at point (TAB, za)." (interactive)
  (let* ((s (session-here)) (i (session--item)) (i (if (si-fold i) i (or (session--parent s i) (user-error "Nothing folds here")))))
    (define (size) (line-number-at-pos (point-max)))
    (let ((before (size)))
      (session--fold-item! s i (not (eq? (si-fold i) 'open)))
      (goto-char (session--start (si-key i)))
      (when (> (size) before)      ; what opened is seen, as much as there is room for
        (ss-see! s (point) (save-excursion (forward-line (min (- (size) before) (max 0 (- (window-row-count) 6)))) (point))))
      (when (and (= before (size)) (si-node i) (sn-is? (si-node i) 'call)) (message (if (sn-running? (si-node i)) "Nothing more to see: it still runs" "Nothing more in it")))))
  #f)
(define-command (session-open) "Open what is at point (zo)." (interactive) (when (eq? (si-fold (session--item)) 'closed) (session-toggle)) #f)
(define-command (session-close) "Close what is at point, or what it is part of (zc)." (interactive)
  (let* ((s (session-here)) (i (session--item)) (i (if (eq? (si-fold i) 'open) i (session--parent s i))))
    (when i (session--fold-item! s i #f) (session--go i)))
  #f)
(define-command (session-visit) "Open what is at point: a fold, or every word of a call (RET)." (interactive)
  (let ((i (session--item))) (if (and (si-fold i) (not (and (si-node i) (sn-is? (si-node i) 'call)))) (session-toggle) (session-whole))))
(define (session--items-after s i) (let ((m (memq i (ss-items s)))) (if m (cdr m) '())))
(define (session--items-before s i) (let ((m (memq i (reverse (ss-items s))))) (if m (cdr m) '())))
(define (si-stop? i) (or (si-node i) (si-fold i)))     ; a group's heading is no node, but folds
(define (session--parent s i) (find (lambda (x) (and (< (si-depth x) (si-depth i)) (si-stop? x))) (session--items-before s i)))
(define (session--sibling i items) (let ((x (find (lambda (x) (and (si-stop? x) (<= (si-depth x) (si-depth i)))) items))) (and x (= (si-depth x) (si-depth i)) x)))
(define (session--go i) (goto-char (session--start (si-key i))) #f)
(define (session--walk pick none count)
  (let ((s (session-here)))
    (let loop ((i (session--item)) (left (if (number? count) (max 1 count) 1)) (moved? #f))
      (let ((next (and (> left 0) (pick s i)))) (cond (next (loop next (- left 1) #t)) (moved? (session--go i)) (else (user-error none)))))))
(define-command (session-next #!optional n) "The next entry (C-j, ]])." (interactive "p") (session--walk (lambda (s i) (find si-stop? (session--items-after s i))) "The last entry" n))
(define-command (session-previous #!optional n) "The previous entry (C-k, [[)." (interactive "p") (session--walk (lambda (s i) (find si-stop? (session--items-before s i))) "The first entry" n))
(define-command (session-forward #!optional n) "The next entry of the same level (gj)." (interactive "p") (session--walk (lambda (s i) (session--sibling i (session--items-after s i))) "No next entry here" n))
(define-command (session-backward #!optional n) "The previous entry of the same level (gk)." (interactive "p") (session--walk (lambda (s i) (session--sibling i (session--items-before s i))) "No previous entry here" n))
(define-command (session-up #!optional n) "Up to what this is part of (gh)." (interactive "p") (session--walk session--parent "Nothing above this" n))
(define-command (session-in) "Open what is at point, then go into it (l)." (interactive)
  (let* ((s (session-here)) (i (session--item)))
    (if (eq? (si-fold i) 'closed) (session--fold-item! s i #t)
        (let ((next (find si-stop? (session--items-after s i)))) (when (and next (> (si-depth next) (si-depth i))) (session--go next)))))
  #f)
(define-command (session-out) "Close what is at point, then go up (h)." (interactive)
  (let* ((s (session-here)) (i (session--item)))
    (if (eq? (si-fold i) 'open) (session--fold-item! s i #f) (let ((p (session--parent s i))) (when p (session--go p)))))
  #f)
(define (session-level! s level)
  (let ((n (ss-node-at s)))
    (hash-table-clear! (ss-folds s)) (ss-forced! s '()) (ss-local! s 'target #f) (ss-level! s level) (ss-render! s n)
    (message (if level (list-ref (session-view-levels (ss-view s)) (- level 1)) "Folded as at first"))))
(define-command (session-cycle) "Only the prompts, then the steps, then the calls, then as at first (S-TAB)." (interactive)
  (let ((s (session-here))) (session-level! s (case (ss-level s) ((#f) 1) ((1) 2) ((2) 3) (else #f)))) #f)
(define-command (session-close-all) "Only the prompts (zM)." (interactive) (session-level! (session-here) 1) #f)
(define-command (session-open-all) "Everything down to the calls (zR)." (interactive) (session-level! (session-here) 3) #f)
(define-command (session-more) "One level more everywhere (>)." (interactive) (let ((s (session-here))) (session-level! s (min 3 (+ 1 (or (ss-level s) 1))))) #f)
(define-command (session-less) "One level less everywhere (<)." (interactive) (let ((s (session-here))) (session-level! s (max 1 (- (or (ss-level s) 3) 1)))) #f)
;; The next node in reading order that OK? accepts, folded or not.
(define (session--jump ok? by none)
  (let* ((s (session-here)) (n (ss-node-at s)) (at (if n (sn-index n) 0)) (all (vector->list session--order))
         (next (if (> by 0) (find (lambda (x) (and (> (sn-index x) at) (ok? x))) all) (find (lambda (x) (and (< (sn-index x) at) (ok? x))) (reverse all)))))
    (unless next (user-error none))
    (session--left! n)
    (ss-reveal! s next #t)))
(define (session--error? n) (or (sn-failed? n) (sn-is? n 'error)))
(define (session--edit? n) (and (sn-is? n 'call) (agent-entry-edit? (sn-row n))))
(define (session--prompt? n) (and (sn-is? n 'turn) (eq? (sn-kind (sn-parent n)) 'session)))
(define-command (session-next-prompt) "Your next prompt (]q)." (interactive) (session--jump session--prompt? 1 "No later prompt"))
(define-command (session-previous-prompt) "Your previous prompt ([q)." (interactive) (session--jump session--prompt? -1 "No earlier prompt"))
(define-command (session-next-error) "The next failure (]e)." (interactive) (session--jump session--error? 1 "No later failure"))
(define-command (session-previous-error) "The previous failure ([e)." (interactive) (session--jump session--error? -1 "No earlier failure"))
(define-command (session-next-edit) "The next edit (]d)." (interactive) (session--jump session--edit? 1 "No later edit"))
(define-command (session-previous-edit) "The previous edit ([d)." (interactive) (session--jump session--edit? -1 "No earlier edit"))
(define (session--line n) (goto-char (point-min)) (forward-line (- n 1)))
(define-command (session-first #!optional n) "The first line, or line N (gg)." (interactive "P") (session--leave!) (session--line (if (number? n) n 1)) #f)
(define-command (session-last #!optional n) "The end, or line N (G)." (interactive "P") (session--leave!)
  (if (number? n) (session--line n) (session--go (last (filter si-stop? (ss-items (session-here)))))) #f)
(define-command (session-redraw) "Draw it again (gr)." (interactive) (ss-render! (session-here)) (message "Drawn again") #f)
(define-command (session-quit) "What q does in Edwin (q)." (interactive) (message "In Edwin q goes back to the list of agents; here the numbers show the other views") #f)
(define-command (session-no-insert) "Say how to write to the agent (i)." (interactive) (user-error "This is a record; P writes to the agent"))

(define session--keys
  '((session-toggle "open or close" "TAB" "z a") (session-open "open" "z o") (session-close "close" "z c") (session-visit "open it; every word of a call" "RET") (session-in "open it, then go into it" "l" "g l") (session-out "close it, then go up" "h")
    (session-cycle "prompts, steps, calls, as at first" "S-TAB") (session-more "one level more everywhere" ">") (session-less "one level less everywhere" "<")
    (session-close-all "only the prompts" "z M" "z m") (session-open-all "all down to the calls" "z R" "z r")
    (session-search "search everything as you type; C-s C-r step" "/") (session-search-next "next hit" "n") (session-search-previous "previous hit" "N")
    (session-word-next "search the word at point" "*") (session-word-previous "the same, backward" "#")
    (session-find "find any entry by a few letters" "s") (session-back "back to before the last jump" "C-o") (session-clear "end the search, take the fork mark away" "ESC")
    (session-record "its stored JSON" "J") (session-context "what the model had in front of it here" "C") (session-fork "where a new session would start, and its first prompt" "F")
    (session-message "write to the agent, or the helper at point" "P") (session-copy "copy it" "y") (session-copy-record "copy its JSON" "Y")
    (session-next "next entry" "C-j" "] ]") (session-previous "previous entry" "C-k" "[ [") (session-forward "next of the same level" "g j") (session-backward "previous of the same level" "g k") (session-up "up" "g h")
    (session-next-prompt "your next prompt" "] q") (session-previous-prompt "your previous prompt" "[ q") (session-next-error "next failure" "] e") (session-previous-error "previous failure" "[ e")
    (session-next-edit "next edit" "] d") (session-previous-edit "previous edit" "[ d") (session-first "the start" "g g") (session-last "the end" "G")
    (session-redraw "draw it again" "g r") (session-help "these keys" "?")))
(define session--query-help "In a search: words in any order, in all that was said, run and answered; -word for not. is:failed, is:edit, is:run, is:read,\nis:said, is:you, is:helper, is:running keep one kind; file:NAME what touched a file; in:helper what helpers did.")
(define-command (session-help) "Show the keys (?)." (interactive)
  (agent-tree--show "*Agent Keys*"
                    (string-append (session-view-title (ss-view (session-here))) "\n" (session-view-idea (ss-view (session-here))) "\n\n" (session-view-keys (ss-view (session-here))) "\n\n"
                                   (apply string-append (map (lambda (e) (string-append (string-pad-right (string-join (map (lambda (k) (string-replace k " " "")) (cddr e)) "  ") 14) (cadr e) "\n")) session--keys))
                                   "\n" session--query-help "\n")
                    special-mode) #f)
(define-derived-mode session-view-mode special-mode "Session")
(for-each (lambda (entry)
            (for-each (lambda (key) (evil-define-key 'normal 'session-view-mode key (car entry))) (cddr entry))
            (set-command-cooperative! (car entry)) (put (car entry) 'evil-repeat 'abort))
          session--keys)
(for-each (lambda (key) (evil-define-key 'normal 'session-view-mode key 'session-no-insert)) '("i" "I" "a" "A" "o" "O" "R"))
(evil-define-key 'normal 'session-view-mode "q" 'session-quit)
(evil-define-key 'visual 'session-view-mode "y" 'evil-yank "h" 'evil-backward-char "l" 'evil-forward-char)

;;;; Switching, at the same place
(define session--shown 0)      ; number of the view shown, 0 before any
(define session--place #f)     ; the node point was on
(define session--asked "")     ; the query, the same in every view
(define session--tree-at #f)   ; the tree's item it came to: while it is still there, the place is kept as it was
(define (session-shown) session--shown)
(define (session--view-numbered k) (find (lambda (v) (= (session-view-number v) k)) session--views))
(define (session--state-of v)
  (or (find (lambda (s) (and (eq? (ss-view s) v) (memq (ss-buffer s) (buffer-list)))) session--states)
      (let* ((mode (symbol-append 'session- (session-view-name v) '-mode)) (b (agent-surface (string-append "*" (session-view-title v) "*") mode))
             (s (ss--make v b '() (make-string-hash-table) '() #f "" '() #f #f (make-equal-hash-table))))
        (with-current-buffer b (setq-local session--state s))
        (set! session--states (cons s session--states)) s)))
;; The node the view that is shown now stands on.
(define (session--place-now)
  (cond ((= session--shown 1)
         (let* ((t (find (lambda (t) (pair? (agent-tree--windows t))) (agent-tree--trees))) (i (and t (agent-tree--item-at t)))
                (n (and i (not (equal? (agent-item-key i) session--tree-at)) (memq (agent-item-kind i) '(turn row step run crew)) (pair? (agent-item-rows i)) (car (agent-item-rows i)))))
           (and n (session-of-row (agent-tree--agent t) (agent-tree--record-of t n)))))
        ((> session--shown 1) (let ((s (find (lambda (s) (= session--shown (session-view-number (ss-view s)))) session--states))) (and s (memq (ss-buffer s) (buffer-list)) (ss-node-at s))))
        (else #f)))
(define (session-show k)
  (unless session--main (session-load!))
  (let ((place (or (session--place-now) session--place)) (old (session--view-numbered session--shown)))
    (when (and old (session-view-stop old)) ((session-view-stop old) (session--state-of old)))
    (when (and old (not (eq? (session-view-ask old) 'none))) (set! session--asked (ss-query (session--state-of old))))
    (delete-other-windows)
    (set! session--place place)
    (set! session--shown k)
    (if (= k 1) (session--show-tree place)
        (let* ((v (or (session--view-numbered k) (user-error "This candidate is not ready yet"))) (s (session--state-of v)))
          (switch-to-buffer (ss-buffer s))
          (when (session-view-start v) ((session-view-start v) s))
          (ss-render! s)
          (unless (or (eq? (session-view-ask v) 'none) (string=? (ss-query s) session--asked)) ((session-view-ask v) s session--asked))
          (if (and place (not (sn-is? place 'session))) (ss-reveal! s place #t) (session--go (or (find si-stop? (ss-items s)) (car (ss-items s)))))
          (ss-see! s (point) (point) #f #t)
          (session--follow))))
  #f)
(define (session--show-tree place)
  (let ((main (session-agent)))
    (agent-tree-open main)
    (let* ((agent (if place (sn-agent place) main)) (row (and place (not (sn-is? place 'session)) (sn-row place))) (row (if (and row (sn-is? place 'helper)) #f row)))
      (unless (agent-same? agent main) (agent-tree-open agent (current-buffer)))
      (let ((id (cond (row (agent-entry-id row)) ((sn-is? place 'helper) (agent-entry-parent (sn-row place))) (else #f))))
        (when id (agent-tree--reveal (agent-tree--here) #t id) (recenter-point 'center)))
      (let ((i (agent-tree--item-at (agent-tree--here)))) (set! session--tree-at (and place i (agent-item-key i)))))))
;; Tell the view when point went to another node, or the words to mark are others.
(define (session--follow)
  (let ((s session--state))
    (when (and s (session-view-moved (ss-view s)))
      (let ((n (ss-node-at s)) (at (ss-at s)))
        (unless (and at (eq? (car at) n) (string=? (cdr at) (ss-query s)))
          (ss-at! s (cons n (ss-query s)))
          ((session-view-moved (ss-view s)) s n))))))
(add-hook! 'post-command-hook session--follow)
;; The width changed: lay out again.
(add-hook! 'window-configuration-change-hook
           (lambda ()
             (for-each (lambda (s) (when (and (pair? (ss-windows s)) (pair? (ss-items s)))
                                     (let ((w (with-current-buffer (ss-buffer s) (agent-tree-columns)))) (unless (eqv? w (ss-local s 'columns)) (ss-local! s 'columns w) (ss-render! s)))))
                       session--states)))
(define-command (session-show-1) "The present tree (1)." (interactive) (session-show 1))
(define-command (session-show-2) "Candidate 2." (interactive) (session-show 2))
(define-command (session-show-3) "Candidate 3." (interactive) (session-show 3))
(define-command (session-show-4) "Candidate 4." (interactive) (session-show 4))
(define-command (session-show-5) "Candidate 5." (interactive) (session-show 5))
(define-command (session-show-6) "Candidate 6." (interactive) (session-show 6))
(define-command (session-show-7) "Candidate 7." (interactive) (session-show 7))
(for-each (lambda (k)
            (let ((c (symbol-append 'session-show- (string->symbol (number->string k)))))
              (set-command-cooperative! c) (put c 'evil-repeat 'abort) (global-set-key (string-append "M-" (number->string k)) c)))
          '(1 2 3 4 5 6 7))
;; The frame got another size: the view is laid out again, two windows perhaps the other way round.
(define-command (session-fit) "Lay the view out for the size of the frame." (interactive)
  (let ((s (find (lambda (s) (and (= session--shown (session-view-number (ss-view s))) (pair? (ss-windows s)))) session--states)))
    (when s (session-show session--shown)))
  #f)
(set-command-cooperative! 'session-fit) (put 'session-fit 'evil-repeat 'abort)
;; The present tree has its search on /; s is the same there, so one hand works everywhere.
(evil-define-key 'normal 'agent-tree-mode "s" 'agent-tree-find)
;; There is no list of agents here to go back to, only from a helper's tree to the one it was opened from.
(define-command (session-tree-quit) "Back to the tree this one was opened from (q)." (interactive)
  (if (agent-same? (agent-tree--agent (agent-tree--here)) (session-agent)) (session-quit) (agent-tree-back)))
(evil-define-key 'normal 'agent-tree-mode "q" 'session-tree-quit)
(set-command-cooperative! 'session-tree-quit)
(provide 'session)
