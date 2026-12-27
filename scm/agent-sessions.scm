;;; The list of agents: who wants what, at one glance. The host (src/agent-sessions.ts) keeps the hub, the agents and
;;; their live updates and calls agent-sessions-draw! at every change; here are the groups and their order, the line of
;;; an agent, what is folded, and the commands and keys. The list is a surface of blocks (src/agent-tree.ts): an agent is
;;; the block of its key, so point stays on it, and only lines that differ are written.

;; An agent is a vector: numbers are 0 and strings "" where nothing is known. STATE is Workbench's word (needs_you,
;; stalled, failed, working, waiting, queued, done, turn_ended, unsaid, idle, ended, offline) and SINCE when it began, WHY
;; its reason, PLACE its place in a queue. UNREAD? is a finished one whose work the owner has not read.
(define-syntax agent-sessions--fields
  (syntax-rules () ((_ (name k) ...) (begin (define (name r) (vector-ref r k)) ...))))
(agent-sessions--fields
 (ag-key 0) (ag-parent 1) (ag-id 2) (ag-observed? 3) (ag-state 4) (ag-why 5) (ag-place 6) (ag-ask 7) (ag-permission? 8) (ag-doing 9) (ag-said 10)
 (ag-ended? 11) (ag-unread? 12) (ag-end 13) (ag-since 14) (ag-updated 15) (ag-number 16) (ag-name 17) (ag-type 18) (ag-task 19)
 (ag-project 20) (ag-folder 21) (ag-harness 22) (ag-model 23) (ag-host 24) (ag-epoch 25))
;; Whether A and B are records of one session, not of two that had its id one after the other.
(define (agent-sessions--same? a b) (and (vector? a) (vector? b) (equal? (ag-key a) (ag-key b)) (equal? (ag-epoch a) (ag-epoch b))))
(define (agent-sessions--state? r . states) (and (member (ag-state r) states) #t))
(define (agent-sessions--quiet text) (cons text 'session-dim))
(define (agent-sessions--some . texts) (or (find (lambda (s) (not (string=? s ""))) texts) ""))

;;;; What a line says
;; The sign of where R stands, one cell wide, as (TEXT . FACE), or as (TEXT . FIELD) one that moves (scm/agent-signs.scm).
(define (agent-sessions-sign r)
  (cond ((agent-sessions--state? r "needs_you") '("●" . session-warn))
        ((agent-sessions--state? r "stalled" "failed") '("✗" . session-bad))
        ((ag-unread? r) '("✓" . session-good))
        ((agent-sessions--state? r "working") (cons "✻" (motion-state (agent-work r))))
        ((agent-sessions--state? r "waiting" "queued") "◦")
        ((agent-sessions--state? r "done" "turn_ended" "unsaid") (agent-sessions--quiet "✓"))
        ((agent-sessions--stopped? r) (agent-sessions--quiet "■"))
        (else (agent-sessions--quiet "·"))))
(define agent-sessions--ends '(("process_gone" . "its process is gone") ("silent" . "no sign of life") ("replaced" . "another took its place") ("parent_ended" . "with the agent that started it")))
(define (agent-sessions--stopped? r) (and (ag-ended? r) (member (ag-end r) '("process_gone" "silent")) #t))
;; The state of R in words and what matters now: ((WORDS . FACE) . TEXT).
(define (agent-sessions-words r)
  (define (is words face . texts) (cons (cons words face) (apply agent-sessions--some texts)))
  (let ((said (regexp-replace (regexp "\\*\\*|`") (ag-said r) "")) (state (ag-state r)) (end (let ((e (assoc (ag-end r) agent-sessions--ends))) (if e (cdr e) ""))))
    (cond ((string=? state "needs_you") (is "Needs you" 'session-warn (if (and (ag-permission? r) (not (string=? (ag-ask r) ""))) (string-append "to allow " (ag-ask r)) (ag-ask r)) (ag-why r)))
          ((string=? state "failed") (is "Failed" 'session-bad (ag-why r)))
          ((string=? state "stalled") (is "Stalled" 'session-bad (ag-why r)))
          ((ag-unread? r) (is "Finished, for you to read" 'session-good said (ag-why r)))
          ((string=? state "working") (is "Working" 'session-agent (ag-doing r) (ag-why r)))
          ((string=? state "waiting") (is "Waiting" 'session-agent (ag-why r) (ag-doing r)))
          ((string=? state "queued") (is "Queued" 'session-agent (string-append (if (> (ag-place r) 0) (format #f "number ~a" (ag-place r)) "") (if (or (= (ag-place r) 0) (string=? (ag-why r) "")) "" ", ") (ag-why r))))
          ((string=? state "done") (is "Finished" 'session-dim said (ag-why r)))
          ((string=? state "turn_ended") (is "Turn over" 'session-dim said (ag-why r)))
          ((string=? state "unsaid") (is "Turn over" 'session-dim "it did not say how things stand"))
          ((string=? state "idle") (is "Idle" 'session-dim))
          ((string=? state "offline") (is "Out of reach" 'session-dim))
          ((agent-sessions--stopped? r) (is "Stopped" 'session-dim end))
          ((ag-ended? r) (is "Ended" 'session-dim said end))
          (else (is state 'session-dim (ag-why r))))))
;; What an agent is called: the task it was given, its title and, for a helper, what kind it is.
(define (agent-sessions-name r)
  (let ((name (ag-name r)) (kind (ag-type r)) (task (ag-task r)))
    (string-append (if (or (string=? task "") (string=? task name)) "" (string-append task ": "))
                   name
                   (if (or (string=? kind "") (string=? kind name)) "" (string-append " (" kind ")")))))
(define (agent-sessions--age ms now)
  (let ((s (quotient (max 0 (- now ms)) 1000)))
    (cond ((= ms 0) "") ((< s 60) (format #f "~as" s)) ((< s 3600) (format #f "~am" (quotient s 60)))
          ((< s 86400) (format #f "~ah" (quotient s 3600))) (else (format #f "~ad" (quotient s 86400))))))
;; TEXT cut or filled to COLUMNS.
(define (agent-sessions--fit text columns)
  (let ((cut (agent-clip text (max 1 columns)))) (string-append cut (make-string (max 0 (- columns (display-string-column cut))) #\space))))
;; The line of R, WIDTH columns wide: its sign, number, title and how many helpers are folded under it, its state and
;; what matters now, from 110 columns on its harness and, with HOSTS columns for it, its host where that is not USUAL,
;; and since when; from 140 columns on what came of it in the last half minute, while it works. NUMBERS is how wide the
;; numbers are, and BRANCH the pieces before the sign of a helper, INDENT columns of them.
(define (agent-sessions-row r indent branch hidden age width numbers usual hosts)
  (let* ((numbers (if (and (> indent 0) (string=? (ag-number r) "")) 0 numbers)) (wide? (>= width 107)) (trace (if (>= width 139) 18 0)) (said (agent-sessions-words r)) (more (if (> hidden 0) (format #f " +~a" hidden) ""))
         (left (min 60 (max 24 (quotient (* 2 width) 5)))) (left (if (and wide? (< width 140)) (- left 6) left))
         (lead (+ indent 2 (if (> numbers 0) (+ numbers 1) 0)))
         (title (agent-clip (agent-sessions-name r) (max 6 (- left lead (string-length more)))))
         (rest (- width left 2 6 trace (if wide? (+ 10 (if (> hosts 0) (+ hosts 2) 0)) 0)))
         (words (agent-clip (caar said) rest)) (room (- rest (display-string-column words) 3))
         (what (if (or (string=? (cdr said) "") (< room 4)) "" (agent-clip (agent-tree--one-line (cdr said)) room))) (what (if (string=? what "") "" (string-append " · " what)))
         (fill (lambda (used columns) (make-string (max 0 (- columns used)) #\space))))
    (append branch (list (agent-sessions-sign r) " ")
            (if (> numbers 0) (list (agent-sessions--quiet (agent-sessions--fit (ag-number r) numbers)) " ") '())
            (list (if (= (agent-sessions--rank-of r) 3) (agent-sessions--quiet title) title) (agent-sessions--quiet more)
                  (fill (+ lead (display-string-column title) (string-length more)) (+ left 2))
                  (cons words (cdar said)) (if (agent-sessions--state? r "needs_you") what (agent-sessions--quiet what))
                  (fill (+ (display-string-column words) (display-string-column what)) rest))
            (cond ((= trace 0) '())
                  ((agent-sessions--state? r "working") (list "  " (cons (make-string 16 #\▁) (motion-trace (agent-work r)))))
                  (else (list (make-string trace #\space))))
            (if wide? (list (agent-sessions--quiet (string-append "  " (agent-sessions--fit (ag-harness r) 8)))) '())
            (if (and wide? (> hosts 0)) (list (agent-sessions--quiet (string-append "  " (agent-sessions--fit (if (string=? (ag-host r) usual) "" (ag-host r)) hosts)))) '())
            (list (agent-sessions--quiet (string-pad-left age 6))))))

;; The lines at the top: how many need the owner, finished and wait to be read, and work; then, when there is something to
;; say, how Edwin stands with the hub, and the filter.
(define (agent-sessions-heading needs unread working status filter)
  (let ((rest (append (if (> unread 0) (list (format #f "~a finished, for you to read" unread)) '()) (if (> working 0) (list (format #f "~a working" working)) '()))))
    (list (append (if (> needs 0) (list (cons (agent-tree--count needs "needs you" "need you") 'session-warn)) (list "Nobody needs you"))
                  (list (agent-sessions--quiet (string-append (if (null? rest) "" " · ") (string-join rest " · "))))
                  (if (string-prefix? "connected (hub up" status) '() (list (agent-sessions--quiet (string-append " · " status))))
                  (if (string=? filter "") '() (list (agent-sessions--quiet " · only ") filter (agent-sessions--quiet " (ESC: all)")))))))

;;;; The agents, those they started beneath them
;; 0 who needs the owner, 1 what waits to be read, 2 what works, 3 what is over. A helper that failed is its agent's care.
(define (agent-sessions--rank-of r)
  (cond ((agent-sessions--state? r "needs_you") 0)
        ((agent-sessions--state? r "stalled" "failed") (if (ag-parent r) 3 0))
        ((ag-unread? r) 1)
        ((agent-sessions--state? r "working" "waiting" "queued") 2)
        (else 3)))
;; A tree is #(RECORD KIDS RANK SINCE SIZE): it stands where the most urgent in it stands, and SIZE counts all below.
(define (at-record t) (vector-ref t 0)) (define (at-kids t) (vector-ref t 1)) (define (at-rank t) (vector-ref t 2))
(define (at-since t) (vector-ref t 3)) (define (at-size t) (vector-ref t 4)) (define (at-key t) (ag-key (at-record t)))
(define (agent-sessions--before? a b)
  (or (< (at-rank a) (at-rank b))
      (and (= (at-rank a) (at-rank b))
           (or (> (at-since a) (at-since b)) (and (= (at-since a) (at-since b)) (string<? (at-key a) (at-key b)))))))
(define (agent-sessions--forest records)
  (let ((by-key (make-string-hash-table)) (below (make-string-hash-table)))
    (define (parent r) (and (ag-parent r) (hash-table-ref/default by-key (ag-parent r) #f)))
    ;; Parents that lead back to the agent itself are no order to show.
    (define (rooted? r) (let up ((r (parent r)) (hops 0)) (cond ((not r) #t) ((> hops 32) #f) (else (up (parent r) (+ hops 1))))))
    (define (tree r)
      (let* ((kids (sort (map tree (hash-table-ref/default below (ag-key r) '())) agent-sessions--before?)) (own (agent-sessions--rank-of r))
             (first (and (pair? kids) (< (at-rank (car kids)) own) (car kids))))
        (vector r kids (if first (at-rank first) own) (if first (at-since first) (ag-since r)) (fold-left (lambda (n k) (+ n 1 (at-size k))) 0 kids))))
    (for-each (lambda (r) (hash-table-set! by-key (ag-key r) r)) records)
    (let ((roots (filter (lambda (r)
                           (let ((p (parent r)))
                             (cond ((and p (rooted? r)) (hash-table-set! below (ag-key p) (cons r (hash-table-ref/default below (ag-key p) '()))) #f)
                                   (else #t))))
                         records)))
      (sort (map tree roots) agent-sessions--before?))))

;;;; What is shown
(define agent-sessions--open (make-string-hash-table))       ; the agents whose helpers are open
(define agent-sessions--folded (make-string-hash-table))     ; the groups folded to their heading
(define agent-sessions--whole (make-string-hash-table))      ; the groups and agents of which all that is over is shown
(define agent-sessions--all? #f)                             ; or everywhere (e)
(define agent-sessions--filter "")
(define (agent-sessions--by) (string->symbol (kept-value "agent-sessions-by" "folder")))
(define (agent-sessions--toggle! table key) (if (hash-table-ref/default table key #f) (hash-table-delete! table key) (hash-table-set! table key #t)))
;; A folder as one reads it: ~ for a home.
(define (agent-sessions--folder r)
  (agent-sessions--some (regexp-replace (regexp "^(/home/[^/]+|/Users/[^/]+|/root)(?=/|$)") (ag-folder r) "~") (ag-project r) "No folder"))
(define agent-sessions--states '((0 . "Needs you") (1 . "Finished, for you to read") (2 . "Working") (3 . "Completed")))
(define (agent-sessions--group-name t) (if (eq? (agent-sessions--by) 'state) (cdr (assv (at-rank t) agent-sessions--states)) (agent-sessions--folder (at-record t))))
;; The TREES, in order, in groups: a list of (NAME TREE ...).
(define (agent-sessions--groups trees)
  (let ((table (make-string-hash-table)) (names '()))
    (for-each (lambda (t)
                (let ((n (agent-sessions--group-name t)))
                  (unless (hash-table-contains? table n) (set! names (cons n names)))
                  (hash-table-set! table n (cons t (hash-table-ref/default table n '())))))
              trees)
    (map (lambda (n) (cons n (reverse (hash-table-ref/default table n '())))) (reverse names))))

;; A block to draw is #(KEY WHAT INDENT HIDDEN BRANCH): WHAT a record, or the lines of a block that is no agent; HIDDEN how
;; many helpers are folded under it, or the key of the first one that a line "… 3 more" stands for; BRANCH, of a helper,
;; (LATER RAIL ...): the keys of those of the same agent below it, and for each agent above, the nearest first, whether
;; its own branch goes on down.
(define agent-sessions--shown '())
(define (agent-sessions--blocks trees heading kept)
  (let ((out '()) (match? (agent-sessions--matcher agent-sessions--filter)) (filter? (not (string=? agent-sessions--filter ""))))
    (define (emit! key what indent hidden branch) (set! out (cons (vector key what indent hidden branch) out)))
    (define (text! key indent hidden . pieces) (emit! key (list (cons (make-string indent #\space) pieces)) indent hidden #f))
    (define (found? t) (or (match? (at-record t)) (any found? (at-kids t))))
    ;; Whether T is shown whatever is folded: it needs the owner, or point is on it, or that is so of one below it.
    (define (must? t) (or (agent-sessions--state? (at-record t) "needs_you") (equal? (at-key t) kept) (any must? (at-kids t))))
    (define (at-point? t) (or (equal? (at-key t) kept) (any at-point? (at-kids t))))
    ;; Show TREES of the group or agent KEY; of those that are over only MOST and one line for the others. RAILS is #f for
    ;; a group, and for an agent as in a BRANCH.
    (define (some! key trees indent most rails)
      (define (over? t) (and (= (at-rank t) 3) (not (must? t))))
      (let* ((whole? (or filter? agent-sessions--all? (hash-table-ref/default agent-sessions--whole key #f)))
             (rest (- (length (filter over? trees)) most)) (seen 0) (first #f))
        (let each ((shown (filter (lambda (t)
                                    (when (and (> rest 1) (over? t))
                                      (set! seen (+ seen 1))
                                      (when (= seen (+ most 1)) (set! first t)))
                                    (or whole? (not first) (not (over? t))))
                                  trees)))
          (when (pair? shown)
            (tree! (car shown) indent (and rails (cons (map at-key (cdr shown)) rails)))
            (each (cdr shown))))
        (when (and first (not filter?) (not agent-sessions--all?))
          (text! (string-append "m:" key) (+ indent 2) (at-key first) (agent-sessions--quiet (if whole? "… fewer" (format #f "… ~a more" rest)))))))
    (define (tree! t indent branch)
      (let* ((key (at-key t)) (open? (and (not filter?) (hash-table-ref/default agent-sessions--open key #f)))
             (kids (cond (filter? (filter found? (at-kids t))) (open? (at-kids t)) (else (filter must? (at-kids t))))))
        (emit! key (at-record t) (min indent 12) (- (at-size t) (fold-left (lambda (n k) (+ n 1 (at-size k))) 0 kids)) branch)
        (some! key kids (+ indent 2) 5 (if branch (cons (pair? (car branch)) (cdr branch)) '()))))
    ;; The sea is of the first block, so that a window which shows the top goes on to.
    (for-each (lambda (line k) (if (= k 0) (emit! "top" (append (agent-sea-lines (map at-key (remove (lambda (t) (ag-ended? (at-record t))) trees))) (list line)) 0 0 #f) (emit! (format #f "top~a" k) (list line) 0 0 #f)))
              heading (iota (length heading)))
    (let ((groups (agent-sessions--groups (if filter? (filter found? trees) trees))))
      (when (null? groups) (text! "b:" 0 0) (text! "none" 0 0 (agent-sessions--quiet (if filter? "No agent matches" "No agents"))))
      (for-each
       (lambda (g)
         (let* ((key (string-append "g:" (car g))) (folded? (and (not filter?) (hash-table-ref/default agent-sessions--folded key #f))) (need (length (agent-sessions--asking (cdr g)))))
           (text! (string-append "b:" (car g)) 0 0)
           (text! key 0 0 (cons (car g) 'dired-header)
                  (agent-sessions--quiet (if folded? (format #f "  … ~a" (agent-tree--count (fold-left (lambda (n t) (+ n 1 (at-size t))) 0 (cdr g)) "agent" "agents")) ""))
                  (if (and folded? (> need 0)) (cons (format #f " · ~a" (if (= need 1) "1 needs you" (format #f "~a need you" need))) 'session-warn) ""))
           ;; An agent that comes into a folded group with point on it stays in sight.
           (some! key (if folded? (filter at-point? (cdr g)) (cdr g)) 0 (if (eq? (agent-sessions--by) 'state) 10 3) #f)))
       groups))
    (reverse out)))

;; The branch before a helper, INDENT columns wide: what it is under, and what goes on beside it.
(define (agent-sessions--branch r indent branch)
  (if (not branch) (list (make-string indent #\space))
      (let* ((later (car branch)) (rails (list-head (cdr branch) (min (length (cdr branch)) (- (quotient indent 2) 1)))))
        (append (map (lambda (on?) (if on? (sign-ink "│ " 'ink 2) "  ")) (reverse rails))
                (list (cons (if (null? later) "╰─" "├─")
                            (motion-sap (agent-work r) (map (lambda (key n) (cons (+ n 1) (agent-work key))) later (iota (length later))) (null? later))))))))

;; What each line was made from the last time, by key: it is made again only when that changed.
(define agent-sessions--made (make-string-hash-table))
(define agent-sessions--shape '())
(define (agent-sessions-draw! buffer)
  "Draw the agents of the list BUFFER again, as they are now."
  (require 'agent-signs)
  (with-current-buffer buffer
    (let* ((lst (agent-list buffer)) (records (vector->list (agent-list-records lst))) (now (real-time)) (width (- (agent-tree-columns) 1)) (kept (agent-tree-key))
           (trees (agent-sessions--forest records)) (numbers (min 6 (fold-left (lambda (n r) (max n (string-length (ag-number r)))) 0 records)))
           (usual (agent-sessions--usual-host records)) (hosts (min 10 (fold-left (lambda (n r) (if (string=? (ag-host r) usual) n (max n (display-string-column (ag-host r))))) 0 records)))
           (shape (list agent-sessions-row agent-sessions-sign agent-sessions-words width numbers usual hosts)) (before agent-sessions--made)
           (counts (agent-sessions--counts trees records)) (heading (agent-sessions-heading (car counts) (cadr counts) (caddr counts) (agent-list-status lst) agent-sessions--filter))
           (blocks (agent-sessions--blocks trees heading kept)) (made (make-string-hash-table)))
      (unless (equal? shape agent-sessions--shape) (set! agent-sessions--shape shape) (set! before (make-string-hash-table)))
      (agent-tree-draw!
       (map (lambda (b)
              (let ((key (vector-ref b 0)) (what (vector-ref b 1)) (indent (vector-ref b 2)) (hidden (vector-ref b 3)) (branch (vector-ref b 4)))
                (if (not (vector? what)) (cons key what)
                    (let* ((age (agent-sessions--age (ag-since what) now)) (is (list what indent hidden age branch)) (was (hash-table-ref/default before key #f)))
                      (hash-table-set! made key is)
                      (cons key (and (not (equal? was is)) (list (agent-sessions-row what indent (agent-sessions--branch what indent branch) hidden age width numbers usual hosts))))))))
            blocks))
      (set! agent-sessions--made made) (set! agent-sessions--shown blocks)
      ;; The first agent once there is one; from one that is gone from here to what it was under, else to its group.
      (when (member kept '(#f "none")) (let ((first (find (lambda (b) (vector? (vector-ref b 1))) blocks))) (when first (agent-sessions--go! (vector-ref first 0)))))
      (unless (or (not kept) (equal? kept (agent-tree-key)) (agent-tree-span kept)) (agent-sessions--go-near! kept records trees))
      (agent-sessions--peek-renew! records)
      (agent-surface-keys! (string-append "Agents by " (symbol->string (agent-sessions--by))) '("SPC peek" "RET open" "/ filter" "? keys"))
      (agent-sessions--beat-on!)))
  #f)
(define (agent-sessions--usual-host records)
  (let ((table (make-string-hash-table)))
    (for-each (lambda (r) (hash-table-update! table (ag-host r) (lambda (n) (+ n 1)) (lambda () 0))) records)
    (let ((all (sort (hash-table->alist table) (lambda (a b) (or (> (cdr a) (cdr b)) (and (= (cdr a) (cdr b)) (string<? (car a) (car b)))))))) (if (null? all) "" (caar all)))))
;; How many need the owner, are finished for them to read, and work. Of helpers only those that need the owner count.
(define (agent-sessions--counts trees records)
  (let ((ranks (append (map (lambda (t) (agent-sessions--rank-of (at-record t))) trees)
                       (append-map (lambda (t) (map (lambda (r) 0) (agent-sessions--asking (at-kids t)))) trees))))
    (map (lambda (k) (length (filter (lambda (r) (= r k)) ranks))) '(0 1 2))))
(define (agent-sessions--asking trees)
  (append-map (lambda (t) (if (= (at-rank t) 0) (append (if (= (agent-sessions--rank-of (at-record t)) 0) (list t) '()) (agent-sessions--asking (at-kids t))) '())) trees))
(define (agent-sessions--go! key) (let ((span (agent-tree-span key))) (when span (goto-char (car span))) (and span #t)))
(define (agent-sessions--go-near! key records trees)
  (let up ((key key))
    (let ((t (find (lambda (t) (string=? (at-key t) key)) trees)) (r (find (lambda (r) (string=? (ag-key r) key)) records)))
      (cond (t (agent-sessions--go! (string-append "g:" (agent-sessions--group-name t))))
            ((not r) #f)
            ((agent-sessions--go! (ag-parent r)) #t)
            (else (up (ag-parent r)))))))

;;;; Commands
(define-command (agent-sessions)
  "List every agent, those that need you first (C-c a l)."
  (interactive)
  (%agent-sessions-open #t)
  #f)
(define (agent-sessions--buffer) (find agent-list (buffer-list)))
(define (agent-sessions--redraw!) (let ((b (agent-sessions--buffer))) (when b (agent-sessions-draw! b))) #f)
;; The record at point, or #f on a line that is no agent.
(define (agent-sessions--at-point)
  (let ((key (agent-tree-key))) (find (lambda (r) (equal? (ag-key r) key)) (vector->list (agent-list-records (or (agent-list) (user-error "No agent session list here")))))))
;; The ROW of R in the list LST, or in the current one: only while R is still the session that it was.
(define (agent-sessions--row r #!optional lst)
  (let ((lst (if (or (default-object? lst) (not lst)) (agent-list) lst)))
    (unless (any (lambda (x) (agent-sessions--same? x r)) (vector->list (agent-list-records lst)))
      (user-error "~a was replaced or is no longer listed; choose it again" (agent-sessions-name r)))
    (agent-list-row lst (ag-key r))))
;; Run ACT in the list: from the peek under it, in its window.
(define (agent-sessions--in-list act)
  (unless (agent-list)
    (let ((w (agent-sessions--list-window))) (if w (select-window w) (user-error "The list of agents is not shown"))))
  (act))
;; Run ACT there on the agent that is meant: the one the peek shows when it was asked there, else the one at point or #f.
(define (agent-sessions--on-agent act)
  (let ((shown (and (eq? (current-buffer) (get-buffer "*Agent Peek*")) agent-sessions--peek-at)))
    (when (symbol? shown) (user-error (agent-sessions--no-agent shown)))
    (agent-sessions--in-list (lambda () (act (or shown (agent-sessions--at-point)))))))
(define (agent-sessions--open-agent row observed?)
  (if observed? (agent-history-open row) (agent-row-open row)))
(define-command (agent-session-open-row)
  "Open the agent at point: the transcript of a session the hub runs, or the history of any other. A heading folds, and a line that counts what is not shown shows it (RET, l)."
  (interactive)
  (agent-sessions--on-agent
   (lambda (r) (if r (agent-sessions--open-agent (agent-sessions--row r) (ag-observed? r)) (agent-sessions-toggle))))
  #f)
(define-command (agent-sessions-toggle)
  "Open or close the helpers of the agent at point; fold the group whose heading this is; show what a line counts (TAB)."
  (interactive)
  (let* ((key (agent-tree-key)) (b (or (find (lambda (b) (equal? (vector-ref b 0) key)) agent-sessions--shown) (user-error "No agent on this line"))) (r (vector-ref b 1)))
    (cond ((vector? r)
           (let ((kids? (find (lambda (x) (equal? (ag-parent x) key)) (vector->list (agent-list-records (agent-list))))))
             (cond (kids? (agent-sessions--toggle! agent-sessions--open key))
                   ((and (ag-parent r) (agent-sessions--go! (ag-parent r))) (hash-table-delete! agent-sessions--open (ag-parent r)))
                   (else (user-error "This agent started no helpers")))))
          ((string-prefix? "g:" key) (agent-sessions--toggle! agent-sessions--folded key))
          ((string-prefix? "m:" key) (agent-sessions--toggle! agent-sessions--whole (substring key 2 (string-length key))))
          (else (user-error "No agent on this line")))
    (agent-sessions--redraw!)
    (when (string-prefix? "m:" key) (agent-sessions--go! (vector-ref b 3))))
  #f)
(define-command (agent-sessions-toggle-exited #!optional buffer)
  "Show all that is over in every group, or only the latest, in BUFFER or the current list (e)."
  (interactive)
  (unless (if (and buffer (not (default-object? buffer))) (and (buffer? buffer) (memq buffer (buffer-list)) (agent-list buffer)) (agent-list)) (user-error "No agent session list here"))
  (set! agent-sessions--all? (not agent-sessions--all?))
  (agent-sessions--redraw!))
(define-command (agent-sessions-group-by)
  "Group the agents by folder, or by state; it is kept for the next time (s)."
  (interactive)
  (kept-value! "agent-sessions-by" (if (eq? (agent-sessions--by) 'state) "folder" "state"))
  (agent-sessions--redraw!))
(define (agent-sessions--group step)
  (let* ((at (point)) (heads (filter-map (lambda (b) (and (string-prefix? "g:" (vector-ref b 0)) (car (agent-tree-span (vector-ref b 0))))) agent-sessions--shown))
         (to (if (> step 0) (find (lambda (p) (> p at)) heads) (find (lambda (p) (< p at)) (reverse heads)))))
    (if to (goto-char to) (user-error (if (> step 0) "No group below" "No group above"))))
  #f)
(define-command (agent-sessions-next-group) "The next group (]], M-<down>)." (interactive) (agent-sessions--group 1))
(define-command (agent-sessions-previous-group) "The heading of this group, or the previous one ([[, M-<up>)." (interactive) (agent-sessions--group -1))
(define-command (agent-sessions-refresh)
  "Refresh the session list, or the current transcript (r)."
  (interactive)
  (unless (and (not (agent-list)) (%agent-session-reopen))
    (%agent-sessions-open #t))
  #f)
(define-command (agent-sessions-quit)
  "Go back to where the list was opened (q, h)."
  (interactive)
  (agent-sessions--in-list (lambda () (agent-sessions--peek-close!) (quit-window)))
  #f)

;;;; The filter
;; What R can be found by, in small letters: of its FIELD, or of all it says.
(define (agent-sessions--texts r field)
  (define (state) (string-append (caar (agent-sessions-words r)) " " (cdr (assv (agent-sessions--rank-of r) agent-sessions--states))))
  (string-downcase
   (string-join (cond ((equal? field "s:") (list (state)))
                      ((equal? field "a:") (list (ag-harness r) (ag-type r)))
                      ((equal? field "n:") (list (agent-sessions-name r)))
                      ((equal? field "o:") (list (ag-host r)))
                      (else (list (agent-sessions-name r) (ag-number r) (agent-sessions--folder r) (ag-project r) (state) (cdr (agent-sessions-words r)))))
                "\n")))
;; Whether a record has every word of FILTER; s: a: n: o: before a word look only at the state, the harness or kind, the
;; name, the host.
(define (agent-sessions--matcher filter)
  (let ((words (map (lambda (w) (let ((field (find (lambda (f) (string-prefix? f w)) '("s:" "a:" "n:" "o:")))) (cons field (if field (substring w 2 (string-length w)) w))))
                    (remove (lambda (w) (string=? w "")) (string-split (string-downcase filter) #\space)))))
    (lambda (r) (every (lambda (w) (string-contains (agent-sessions--texts r (car w)) (cdr w))) words))))
(define (agent-sessions--filter! text)
  (set! agent-sessions--filter (string-trim text))
  (agent-sessions--redraw!))
;; Put point on the agent KEY, and open what hides it.
(define (agent-sessions--reveal! key)
  (let ((records (vector->list (agent-list-records (agent-list)))))
    (define (record key) (find (lambda (r) (equal? (ag-key r) key)) records))
    (unless (agent-sessions--go! key)
      (let up ((r (record key)) (hops 0))
        (when (and r (<= hops 32))
          (if (and (ag-parent r) (record (ag-parent r)))
              (begin (hash-table-set! agent-sessions--open (ag-parent r) #t) (hash-table-set! agent-sessions--whole (ag-parent r) #t) (up (record (ag-parent r)) (+ hops 1)))
              (for-each (lambda (name) (hash-table-delete! agent-sessions--folded (string-append "g:" name)) (hash-table-set! agent-sessions--whole (string-append "g:" name) #t))
                        (cons (agent-sessions--folder r) (map cdr agent-sessions--states))))))
      (agent-sessions--redraw!) (agent-sessions--go! key))))
(define-command (agent-sessions-filter)
  "Show only the agents that have every word typed, as you type: in the title, folder, state or what matters now; s:
state, a: harness or kind, n: name, o: host. RET keeps it, ESC then shows all again, C-g leaves things as they were (/)."
  (interactive)
  (let ((before agent-sessions--filter) (key (agent-tree-key)) (list-buffer (current-buffer)) (done? #f))
    (unwind-protect
     (begin
       (read-minibuffer-string "Only: " before
                               (lambda (text)
                                 (agent-sessions--filter! text)
                                 (with-current-buffer list-buffer
                                   ;; On the agent where point was if it is one of them, else on the first.
                                   (let ((found (filter-map (lambda (b) (let ((r (vector-ref b 1))) (and (vector? r) ((agent-sessions--matcher text) r) (ag-key r)))) agent-sessions--shown)))
                                     (when (pair? found) (agent-sessions--go! (if (member key found) key (car found)))))))
                               "agent-filter")
       (set! done? #t))
     (unless done?
       (agent-sessions--filter! before)
       (with-current-buffer list-buffer (when key (agent-sessions--reveal! key))))))
  #f)
(define-command (agent-sessions-clear)
  "Take the filter away; point keeps its agent. Without one, close the peek (ESC)."
  (interactive)
  (if (string=? agent-sessions--filter "") (agent-sessions--peek-close!)
      (let ((r (agent-sessions--at-point)))
        (agent-sessions--filter! "")
        (when r (agent-sessions--reveal! (ag-key r)))))
  #f)

;;;; The peek: more of the agent at point, in a small window under the list
(define agent-sessions--peek-at #f)                          ; the record shown, 'none, or 'gone when it left the list
(define agent-sessions--peek-more #f)                        ; what came of agent-row-more-later for it
(define agent-sessions--peek-asked #f)                       ; whether an answer is awaited, 'again when it is late for what is shown
(define (agent-sessions--no-agent shown) (if (eq? shown 'gone) "That agent is no longer listed" "No agent on this line"))
(define (agent-sessions--peek-window) (find (lambda (w) (string=? (buffer-name (window-buffer w)) "*Agent Peek*")) (window-list)))
(define (agent-sessions--list-window) (find (lambda (w) (agent-list (window-buffer w))) (window-list)))
(define-derived-mode agent-peek-mode special-mode "Peek")
(define-command (agent-sessions-peek)
  "Show more of the agent at point in a small window under the list, whichever point goes to, or close it (SPC). It only looks: nothing counts as read."
  (interactive)
  (if (agent-sessions--peek-window) (agent-sessions--peek-close!)
      (let ((lst (selected-window)) (rows (window-row-count)) (old (get-buffer "*Agent Peek*")) (before (window-list)))
        (split-window-below)
        (let ((w (find (lambda (w) (not (memq w before))) (window-list))))
          (set-window-buffer w (or old (let ((b (agent-surface "*Agent Peek*" 'agent-peek-mode))) (with-current-buffer b (setq-local display-line-numbers #f)) b)))
          (resize-window w 0 (- (max 6 (min 14 (quotient (* 2 rows) 5))) (window-row-count w)))
          (select-window lst))
        (set! agent-sessions--peek-at #f)
        (agent-sessions--peek-follow)))
  #f)
(define (agent-sessions--peek-close!)
  (let ((w (agent-sessions--peek-window)) (here (selected-window)))
    (when (and w (pair? (cdr (window-list))))
      (select-window w) (delete-window)
      (let ((back (if (eq? w here) (agent-sessions--list-window) here))) (when back (select-window back))))))
;; After every command: the peek shows the agent at point, and goes when the list does.
(define (agent-sessions--peek-follow)
  (let ((w (agent-sessions--peek-window)) (lst (agent-sessions--list-window)))
    (cond ((not w) #f)
          ((not lst) (agent-sessions--peek-close!))
          (else (with-current-buffer (window-buffer lst)
                  (agent-sessions--peek! (or (agent-sessions--at-point) 'none)))))))
(define (agent-sessions--peek! r)
  (unless (eq? r agent-sessions--peek-at)
    (unless (agent-sessions--same? r agent-sessions--peek-at) (set! agent-sessions--peek-more #f))
    (set! agent-sessions--peek-at r)
    (agent-sessions--peek-draw!)
    (agent-sessions--peek-ask!)))
;; With every drawing of the list: the peek shows its agent as it is now, or that it is gone. It goes to another only
;; with point, so that no key pressed in it meets one that was not seen.
(define (agent-sessions--peek-renew! records)
  (when (and (vector? agent-sessions--peek-at) (agent-sessions--peek-window))
    (agent-sessions--peek! (or (find (lambda (r) (agent-sessions--same? r agent-sessions--peek-at)) records) 'gone))))
;; Ask for the rest of the agent shown. One question is under way at a time; what is shown when it ends is asked next.
(define (agent-sessions--peek-ask!)
  (let ((r agent-sessions--peek-at) (b (agent-sessions--buffer)))
    (cond (agent-sessions--peek-asked (set! agent-sessions--peek-asked 'again))
          ((and b (vector? r) (agent-sessions--peek-window))
           (agent-row-more-later (with-current-buffer b (agent-sessions--row r))
                                 (lambda (more)
                                   (let ((again? (eq? agent-sessions--peek-asked 'again)))
                                     (set! agent-sessions--peek-asked #f)
                                     (when (and (agent-sessions--same? r agent-sessions--peek-at) (agent-sessions--peek-window) (not (equal? more agent-sessions--peek-more)))
                                       (set! agent-sessions--peek-more more) (agent-sessions--peek-draw!))
                                     (when again? (agent-sessions--peek-ask!)))))
           (set! agent-sessions--peek-asked #t)))))
(define (agent-sessions--peek-draw!)
  (with-current-buffer (get-buffer "*Agent Peek*")
    (let ((width (- (agent-tree-columns) 1)) (r agent-sessions--peek-at))
      (agent-tree-draw!
       (if (vector? r) (list (cons (ag-key r) (agent-sessions-peek-lines r agent-sessions--peek-more width)))
           (list (list "none" (list (agent-sessions--quiet (agent-sessions--no-agent r)))))))
      (agent-surface-keys! "Peek" (if (vector? r) '("P write to it" "RET open" "SPC close") '("SPC close"))))))
;; The peek of R: MORE is what agent-row-more-later gave, a string saying why it gave nothing, or #f until it is there.
(define (agent-sessions-peek-lines r more width)
  (define (more-of k) (if (vector? more) (vector-ref more k) ""))
  (define (says text . plain?) (if (string=? (string-trim text) "") '() (agent-prose (string-trim text) width (pair? plain?))))
  (let* ((now (real-time)) (said (agent-sessions-words r)) (age (agent-sessions--age (ag-since r) now)) (asks? (agent-sessions--state? r "needs_you"))
         (words (list (car said) (agent-sessions--quiet (cond ((string=? age "") "") (asks? (string-append " · waiting " age)) (else (string-append " · " age)))))))
    (append
     (map (lambda (l) (map (lambda (p) (cons (if (pair? p) (car p) p) 'dired-header)) l)) (agent-prose (agent-sessions-name r) width #t))
     (map (lambda (l) (map (lambda (p) (agent-sessions--quiet (if (pair? p) (car p) p))) l))
          (agent-prose (string-join (filter (lambda (s) (not (string=? s ""))) (list (agent-sessions--folder r) (ag-harness r) (ag-model r) (ag-host r) (ag-number r))) " · ") width #t))
     (list words)
     (cond (asks? (let ((tool (if (or (string=? (more-of 1) "") (not (or (ag-permission? r) (string=? (more-of 0) "")))) "" (string-append (more-of 1) (if (string=? (more-of 2) "") "" ": ") (more-of 2)))))
                    (append (says (agent-sessions--some (more-of 0) (if (string=? tool "") (cdr said) "")))
                            (says tool #t)
                            (list (list (agent-sessions--quiet (if (ag-observed? r) "It is answered where the agent runs." "It is answered in the session: RET, then !")))))))
           ((agent-sessions--state? r "working" "waiting" "queued") (append (says (agent-sessions--some (more-of 3) (cdr said))) (if (string=? (more-of 4) "") '() (cons (list (agent-sessions--quiet "Last said")) (says (more-of 4))))))
           ((agent-sessions--state? r "failed" "stalled") (append (says (agent-sessions--some (more-of 5) (cdr said))) (if (string=? (more-of 4) "") '() (cons (list (agent-sessions--quiet "Last said")) (says (more-of 4))))))
           (else (says (agent-sessions--some (more-of 4) (ag-said r) (cdr said)))))
     (cond ((string? more) (says more))
           ((not more) '())
           (else
            (append
             (append-map (lambda (m) (agent-prose (string-append "You: " (agent-clip (agent-tree--one-line (vector-ref m 1)) (max 10 (- width 6))) "\n" "  " (car (agent-receipt-words m))) width #t))
                         (let ((all (sort (vector-ref more 8) (lambda (a b) (> (or (vector-ref a 2) 0) (or (vector-ref b 2) 0)))))) (if (null? all) '() (list (car all)))))
             (let ((why (cond ((not (bound? 'agent-act)) agent-tree--read-only) ((vector-ref more 6) #f) (else (or (vector-ref more 7) "Workbench gives no reason")))))
               (if why (map (lambda (l) (map (lambda (p) (agent-sessions--quiet (if (pair? p) (car p) p))) l)) (agent-prose (string-append "You cannot write to it: " why) width #t)) '()))))))))

;;;; Time goes on: the ages in the list and, while the peek is open, what it shows
(define agent-sessions--timer #f)
(define (agent-sessions--beat-on!) (unless agent-sessions--timer (set! agent-sessions--timer (run-with-timer 5 5 agent-sessions--beat))))
(define (agent-sessions--beat)
  (let ((b (agent-sessions--buffer)))
    (if (and b (get-buffer-window b))
        (begin (agent-sessions-draw! b)
               (unless agent-sessions--peek-asked (agent-sessions--peek-ask!)))
        (when agent-sessions--timer (cancel-timer agent-sessions--timer) (set! agent-sessions--timer #f)))))      ; until it is in a window again
(define (agent-sessions--fit-windows)
  (let ((b (agent-sessions--buffer)))
    (when (and b (get-buffer-window b)) (agent-sessions--beat-on!))
    (when (and b (get-buffer-window b) (pair? agent-sessions--shape)
               (with-current-buffer b (not (and (= (- (agent-tree-columns) 1) (list-ref agent-sessions--shape 3)) (= (sea--room) sea--size)))))
      (agent-sessions-draw! b)
      (when (and (agent-sessions--peek-window) agent-sessions--peek-at) (agent-sessions--peek-draw!)))))
(add-hook! 'post-command-hook agent-sessions--peek-follow)
(add-hook! 'window-configuration-change-hook agent-sessions--fit-windows)

;;;; Finding any agent
(define (agent-find--before? a b)
  (let ((p (agent-sessions--rank-of a)) (q (agent-sessions--rank-of b))) (or (< p q) (and (= p q) (> (ag-updated a) (ag-updated b))))))
(define (agent-find--line record)
  (string-append (agent-sessions-name record) "  —  "
                 (string-join (filter (lambda (s) (not (string=? s "")))
                                      (list (caar (agent-sessions-words record)) (ag-project record) (ag-host record) (ag-harness record)))
                              " · ")))
(define-command (agent-find)
  "Find any agent, however deep, by words of its name, task, type, project, host or state, and open it (C-c a f)."
  (interactive)
  (let* ((found (make-string-hash-table))
         (lst (agent-list (%agent-sessions-open #f)))
         (lines (map (lambda (r)
                       (let* ((line (agent-find--line r))
                              (key (let again ((key line) (n 2))
                                     (if (hash-table-contains? found key) (again (format #f "~a (~a)" line n) (+ n 1)) key))))
                         (hash-table-set! found key r) key))
                     (sort (vector->list (agent-list-records lst)) agent-find--before?))))
    (when (null? lines) (user-error "The hub lists no agents"))
    (let ((r (hash-table-ref/default found (picker-read "Find agent: " lines #t '((order . ranked))) #f)))
      (when r (agent-sessions--open-agent (agent-sessions--row r lst) (ag-observed? r)))))
  #f)
;;;; Steering
;; The session the current transcript or session list row shows. The host takes only its VIEW or ROW handle,
;; and a mode or value only as an index into the offers it gave for that handle. A device key pressed on the view or
;; row sends at once; any other start asks a fresh y, and remove always asks. Gives (HANDLE . LABEL).
(define (agent-sessions--here)
  (let ((view (agent-view)))
    (cond (view (cons (vector-ref view 0) (vector-ref view 1)))
          ((and (agent-list) (agent-sessions--at-point)) => (lambda (r) (cons (agent-sessions--row r) (ag-id r))))
          (else (user-error "No agent session here")))))
;; The index of the label chosen from LABELS.
(define (agent-sessions--choose prompt labels #!optional initial)
  (let loop ((ls labels) (i 0) (input (completing-read prompt labels #f #t (or initial ""))))
    (cond ((null? ls) (user-error "No such choice"))
          ((equal? (car ls) input) i)
          (else (loop (cdr ls) (+ i 1) input)))))
(define agent-sessions--steering
  '(agent-session-cancel agent-session-remove agent-session-mode agent-session-config agent-session-quick-prompt))
(when (bound? 'agent-act)
  (define-command (agent-session-cancel)
    "Cancel the turn of the session shown here, without ending the session (c)."
    (interactive)
    (message (if (agent-act (car (agent-sessions--here)) 'cancel) "Asked the agent to cancel its turn" "Not cancelled"))
    #f)
  (define-command (agent-session-remove)
    "End and forget the session shown here, after a fresh y."
    (interactive)
    (message (if (agent-act (car (agent-sessions--here)) 'remove) "Session removed" "Not removed"))
    #f)
  (define-command (agent-session-mode)
    "Choose one of the modes the session shown here offers (m)."
    (interactive)
    (let* ((h (car (agent-sessions--here))) (i (agent-sessions--choose "Mode: " (agent-offers h 'mode))))
      (message (if (agent-act h 'mode i) "Mode change sent" "Mode not changed")))
    #f)
  (define-command (agent-session-config)
    "Set one of the configuration options the session shown here offers (o)."
    (interactive)
    (let* ((h (car (agent-sessions--here))) (options (agent-offers h 'config))
           (i (agent-sessions--choose "Option: " (map (lambda (o) (vector-ref o 0)) options)))
           (o (list-ref options i))
           (j (agent-sessions--choose (string-append (vector-ref o 0) ": ") (vector-ref o 2) (vector-ref o 1))))
      (message (if (agent-act h 'config i j) "Option change sent" "Option not changed")))
    #f)
  (define-command (agent-session-quick-prompt #!optional text to)
    "Send a one-line prompt, or TEXT, to the session shown here, or TO (HANDLE . LABEL), through a durable draft (P): at once when a device RET
ends the line, else after a fresh y. A failed or ambiguous delivery leaves the draft for agent-prompt-open."
    (interactive)
    (let ((here (if (or (default-object? to) (not to)) (agent-sessions--here) to)))
      (message (if (agent-quick-prompt (car here) text)
                   (string-append "Prompt sent to " (cdr here))
                   "Prompt not sent; agent-prompt-open reopens its draft")))
    #f)
  (for-each (lambda (c) (set-command-cooperative! c) (put c 'evil-repeat 'abort)) agent-sessions--steering)
  (for-each (lambda (binding) (define-key agent-transcript-mode-map (car binding) (cdr binding)))
            '(("c" . agent-session-cancel) ("m" . agent-session-mode) ("o" . agent-session-config)
              ("P" . agent-session-quick-prompt))))
(define-command (agent-sessions-message)
  "Write to the agent at point, or to the one the peek shows (P)."
  (interactive)
  (agent-sessions--on-agent
   (lambda (r)
     (cond ((not r) (user-error (agent-sessions--no-agent 'none)))
           ((ag-observed? r) (agent-tree-send (agent-sessions--row r)))
           ((commandp 'agent-session-quick-prompt) (agent-session-quick-prompt #f (cons (agent-sessions--row r) (ag-id r))))
           (else (user-error agent-tree--read-only)))))
  #f)

;;;; The sea (scm/agent-signs.scm, which is read when the list is first drawn)
(defvar agent-sea? 'kept "Whether the sea is shown above the list of agents: #t, #f, or kept for as S left it.")
(define (agent-sea--on?) (if (eq? agent-sea? 'kept) (kept-value "agent-sea" #t) agent-sea?))
(define-command (agent-sea-toggle)
  "Show or hide the sea above the list of agents (S)."
  (interactive)
  (require 'agent-signs)
  (let ((on (not (agent-sea--on?))))
    (kept-value! "agent-sea" on)
    (unless (eq? agent-sea? 'kept) (set! agent-sea? on))
    (agent-sessions--redraw!)
    (when (and on (= sea--size 0)) (message "The window is too small for the sea")))
  #f)

;;;; Keys
(define agent-sessions--keys
  '((agent-session-open-row "open the agent; fold a group; show what a line counts" "RET" "l") (agent-sessions-peek "look at it in a small window below, or close that" "SPC")
    (agent-sessions-message "write to it" "P") (agent-session-cancel "cancel its turn" "c") (agent-session-start "start an agent" "a")
    (agent-sessions-filter "show only what matches" "/") (agent-sessions-clear "show all again" "ESC")
    (agent-sessions-toggle "open or close its helpers, or a group" "TAB") (agent-sessions-toggle-exited "all that is over, or only the latest" "e")
    (agent-sessions-group-by "group by folder, or by state" "s") (agent-sessions-next-group "next group" "] ]" "M-<down>") (agent-sessions-previous-group "previous group" "[ [" "M-<up>")
    (agent-sea-toggle "show or hide the sea" "S") (motion-toggle "stop or start all motion" "M")
    (agent-sessions-refresh "ask the hub again" "r" "g r") (agent-sessions-quit "go back" "q" "h") (agent-sessions-help "these keys" "?")))
(define (agent-sessions--keys-here) (filter (lambda (k) (commandp (car k))) agent-sessions--keys))
(define-command (agent-sessions-help)
  "Show the keys of the list in a window of its own (?)."
  (interactive)
  (let ((before (window-list)) (rows (window-row-count)))
    (split-window-below)
    (select-window (find (lambda (w) (not (memq w before))) (window-list)))
    (agent-tree--show "*Agent List Keys*"
                      (string-append
                       "Agents: those that need you first, then what is finished for you to read, what works, and what is over.\n\n"
                       (apply string-append (map (lambda (k) (string-append (string-pad-right (string-join (map (lambda (key) (string-replace key " " "")) (cddr k)) "  ") 16) (cadr k) "\n")) (agent-sessions--keys-here)))
                       "\nA filter is words in any order, each in the title, folder, state or what matters now.\ns:needs a state, a:codex a harness or kind, n:fonts the name, o:birch the host.\n\n"
                       "● needs you   ✗ failed or stalled   ✓ finished   ✻ works, ◩ runs a command   ◦ waits   ■ stopped   · idle or ended\n")
                      agent-list-keys-mode)
    (setq-local display-line-numbers #f)
    (resize-window (selected-window) 0 (- (min (- rows 6) (line-number-at-pos (point-max))) (window-row-count))))
  #f)
(define-derived-mode agent-list-keys-mode special-mode "Keys")
(define-command (agent-list-keys-quit) "Close the window of keys (q)." (interactive)
  (if (pair? (cdr (window-list))) (let ((lst (agent-sessions--list-window))) (delete-window) (when lst (select-window lst))) (quit-window)) #f)
(evil-define-key '(normal motion) 'agent-list-keys-mode "q" 'agent-list-keys-quit "?" 'agent-list-keys-quit)
(evil-define-key '(normal motion) 'agent-peek-mode "SPC" 'agent-sessions-peek "P" 'agent-sessions-message "RET" 'agent-session-open-row "q" 'agent-sessions-peek)
(for-each (lambda (k) (for-each (lambda (key) (define-key agent-sessions-mode-map key (car k))) (cddr k))) (agent-sessions--keys-here))
(for-each (lambda (k) (set-command-cooperative! (car k)) (put (car k) 'evil-repeat 'abort)) (cons '(agent-find) (cons '(agent-sessions) (agent-sessions--keys-here))))
(provide 'agent-sessions)
