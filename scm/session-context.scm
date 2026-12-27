;;; Context: the session as what its next prompt is sent together with: how big that is and what takes the room. Every row
;;; has its size in characters, its share of the whole and a bar. What is not sent is dimmed: what a compaction replaced, an
;;; abandoned branch, and what stands after an end the reader chose. Of a long session what was said since its last compaction
;;; is read when this is shown, and until it is here the view says so.
(require 'session-view)

;;;; What is in it
;; An entry is what has a size of its own: a prompt, words of the agent, a call with its results, a note.
(define context--kinds      ; name and face, in the order of the bars
  '#(("Your prompts" . session-bar-1) ("Said and thought" . session-bar-4) ("Read and searched" . session-bar-5) ("Commands, other tools" . session-bar-3) ("Edits" . session-bar-2) ("Helpers, notes" . session-helper)))
(define (context--kind n)
  (case (sn-kind n)
    ((turn) 0) ((step thought) 1)
    ((call) (let ((does (sn-does n))) (cond ((member does '("read" "search" "web")) 2) ((string=? does "edit") 4) ((member does '("helper" "message")) 5) (else 3))))
    (else 5)))
(define (context--own n) (if (or (null? (sn-rows n)) (sn-is? n 'helper)) '() (list n)))
;; The entries in N, without those that have a context of their own: helpers' and abandoned branches.
(define (context--entries s n)
  (ss-kept s 'context-entries (sn-key n) #f (sn-tick n)
           (lambda () (append (context--own n) (append-map (lambda (c) (context--entries s c)) (remove (lambda (c) (sn-is? c 'helper 'branch)) (sn-children n)))))))
(define (context--all s nodes) (append-map (lambda (n) (context--entries s n)) nodes))
(define (context--sum entries) (fold-left (lambda (sum n) (+ sum (sn-size n))) 0 entries))
(define (context--compaction? n) (and (sn-is? n 'note) (eq? (sn-note n) 'compaction)))
;; The end of the context is where a new session would start: before a prompt, or after a round with all its calls.
(define (context--round n) (if (sn-is? n 'call 'helper) (or (sn-up n 'step) n) n))
(define (context--end s) (let ((n (ss-fork s))) (and n (not (sn-up (sn-parent n) 'helper)) (context--round n))))
;; The entries on the way to END, or to now with #f, oldest first.
(define (context--way s end)
  (let ((limit (cond ((not end) (vector-length (session-order))) ((sn-is? end 'turn) (- (sn-index end) 1)) (else (sn-last end)))) (path (if end (sn-path end) '())))
    (let within ((n (session-root)))
      (append (filter (lambda (e) (<= (sn-index e) limit)) (context--own n))
              (append-map (lambda (c) (if (or (> (sn-index c) limit) (sn-is? c 'helper) (and (sn-is? c 'branch) (not (memq c path)))) '() (within c))) (sn-children n))))))
;; What is sent at END: ENTRIES those from the last compaction on, IN them by key, TOTAL their size; MISSING the prompts among
;; them that are not here yet, START? whether what stands before the first one is not either.
(define-record-type <sent> (sent--make entries in total compaction missing start?) sent?
                    (entries sent-entries) (in sent-in) (total sent-total) (compaction sent-compaction) (missing sent-missing) (start? sent-start?))
(define (context--sent s end)
  (ss-kept s 'context-sent (if end (sn-key end) "now") #f (session--shape (ss-model s))
           (lambda ()
             (let* ((way (context--way s end)) (compaction (find context--compaction? (reverse way))) (entries (if compaction (memq compaction way) way))
                    (in (make-string-hash-table)) (away (context--away s)))
               (for-each (lambda (n) (hash-table-set! in (sn-key n) #t)) entries)
               (sent--make entries in (context--sum entries) compaction (filter (lambda (n) (and (sn-is? n 'turn) (hash-table-contains? away (sn-id n)))) entries)
                           (and (not compaction) (hash-table-contains? away 0)))))))
(define (context--in? sent n) (hash-table-contains? (sent-in sent) (sn-key n)))
(define (context--away s)                ; the ids of the prompts that are not here yet
  (ss-kept s 'context-away "" #f (session--shape (ss-model s))
           (lambda () (let ((t (make-equal-hash-table))) (for-each (lambda (id) (hash-table-set! t id #t)) (source-missing (session--main-source))) t))))
(define (context--unread? s n)
  (and (sn-is? n 'turn 'helper) (if (and (sn-is? n 'turn) (eq? (sn-source n) (session--main-source))) (hash-table-contains? (context--away s) (sn-id n)) (not (sn-read? n)))))

;;;; Reading what is missing, a page at a time; every page draws the view again
(define (context--read! sent)
  (let ((source (session--main-source)))
    (cond ((pair? (sent-missing sent)) (sn-read-later (last (sent-missing sent))))
          ((and (sent-start? sent) (not (source-busy? source))) (session--read-part source 0 (lambda () #f))))))
(define (context--partial? sent) (or (pair? (sent-missing sent)) (sent-start? sent)))
;; The tokens Workbench knows of SENT, those of the agent's last answer in it; asked for when that is another one.
(define (context--tokens s sent end)
  (let* ((source (session--main-source)) (n (or end (and (pair? (sent-entries sent)) (last (sent-entries sent))))) (key (if end (sn-key end) "now")) (known (ss-local s 'context-tokens)))
    (when (and n (or end (not (context--unread? s n))) (not (assq 'tokens (session-lacks))))
      (let ((id (agent-entry-id (session--last-row n))) (model (ss-model s)))
        (unless (equal? (cons key id) (ss-local s 'context-measured))
          (ss-local! s 'context-measured (cons key id))
          (agent-read-later (source-agent source) `((context . ,id) (revision . ,(source-revision source)) (limit . 1))
                            (lambda (c)
                              (when (and (vector? c) (equal? (cons key id) (ss-local s 'context-measured)))
                                (ss-local! s 'context-tokens (cons key (vector-ref c 5)))
                                (set! session--now model) (session--tell! #f)))))))
    (and known (string=? (car known) key) (cdr known))))

;;;; The state of one layout
;; SENT is what this context has, NOW that of the next prompt; a full bar of BAR columns stands for SCALE, and what is under
;; SMALL is not told of by itself.
(define-record-type <context> (context--make s width sent now scale small bar) context?
                    (s cx-s) (width cx-width) (sent cx-sent) (now cx-now) (scale cx-scale) (small cx-small) (bar cx-bar))
(define (context--begin s width sent now)
  (context--make s width sent now
                 (apply max 1 (map (lambda (n) (context--sum (filter (lambda (e) (context--in? sent e)) (context--entries s n)))) (sn-children (session-root))))
                 (max 1 (quotient (max (sent-total sent) (sent-total now)) 50)) (cond ((>= width 130) 24) ((>= width 75) 14) (else 5))))
(define (context--narrow? c) (< (cx-width c) 75))
(define (context--pad c depth) (if (context--narrow? c) (make-string depth #\space) (pad depth)))

;;;; Numbers and bars
(define (context--number n)
  (define (tenths unit) (let ((t (quotient (+ n (quotient unit 20)) (quotient unit 10)))) (format #f "~a.~a" (quotient t 10) (remainder t 10))))
  (cond ((< n 1000) (number->string n)) ((< n 9950) (string-append (tenths 1000) "k")) ((< n 999500) (tokens n)) (else (string-append (tenths 1000000) "M"))))
(define (context--characters n) (string-append (context--number n) (if (= n 1) " character" " characters")))
(define (context--share n total) (let ((k (if (> total 0) (quotient (+ (* 200 n) total) (* 2 total)) 0))) (if (and (= k 0) (> n 0)) "<1%" (string-append (number->string k) "%"))))
(define (context--of-kinds entries)
  (let ((v (make-vector 6 0))) (for-each (lambda (n) (let ((k (context--kind n))) (vector-set! v k (+ (vector-ref v k) (sn-size n))))) entries) v))
(define (context--face k) (cdr (vector-ref context--kinds k)))
;; A bar for ENTRIES, cut into kinds, and behind it, hollow, the ALSO characters that go with the next prompt too.
(define (context--bar c entries also)
  (let* ((room (cx-bar c)) (kinds (context--of-kinds entries)) (total (context--sum entries)))
    (define (eighths n) (min (* 8 room) (quotient (* 8 room n) (cx-scale c))))
    (let* ((all (if (> total 0) (max 1 (eighths total)) 0)) (full (quotient all 8)) (part (remainder all 8)) (used (+ full (if (> part 0) 1 0)))
           (hollow (if (> also 0) (max 0 (- (quotient (+ (eighths (+ total also)) 7) 8) used)) 0)))
      (let loop ((k 0) (sum 0) (at 0) (face #f) (out '()))
        (if (< k 6)
            (let* ((n (vector-ref kinds k)) (sum (+ sum n)) (to (if (= sum total) full (min full (quotient (+ (eighths sum) 4) 8)))))
              (loop (+ k 1) sum to (if (> n 0) (context--face k) face) (if (> to at) (cons (cons (make-string (- to at) #\█) (context--face k)) out) out)))
            (append (reverse out)
                    (if (> part 0) (list (cons (string (string-ref " ▏▎▍▌▋▊▉" part)) face)) '())
                    (list (dim (make-string hollow #\░)) (make-string (- room used hollow) #\space))))))))
;; What stands left of a row for the entries ALL: their size, what share of the whole that is (no room for it on a phone), a bar.
(define (context--lead c all)
  (let* ((sent (filter (lambda (n) (context--in? (cx-sent c) n)) all)) (gone? (null? sent)) (size (context--sum (if gone? all sent))) (unread? (any (lambda (n) (context--unread? (cx-s c) n)) all))
         (says (string-append (string-pad-left (if unread? "…" (context--number size)) 5)
                              (if (context--narrow? c) " " (string-append (string-pad-left (if (or gone? unread?) "" (context--share size (sent-total (cx-sent c)))) 5) " ")))))
    (append (list (if gone? (dim says) says))
            (context--bar c sent (context--sum (filter (lambda (n) (and (context--in? (cx-now c) n) (not (context--in? (cx-sent c) n)))) all)))
            (list " "))))
(define (context--lead-width c) (+ 7 (cx-bar c) (if (context--narrow? c) 0 5)))

;;;; Rows
;; TAIL behind the last of LINES, or under it when there is no room.
(define (context--under width lines lead tail)
  (let ((end (last lines)))
    (cond ((null? tail) lines) ((> (+ (pieces-width end) (pieces-width tail)) width) (append lines (list (cons (make-string (- (pieces-width lead) 2) #\space) tail))))
          (else (append (take lines (- (length lines) 1)) (list (append end tail)))))))
;; An item for the entries ALL, kept by its key for the commands. TEXT is one line, or wrapped when WHOLE?.
(define (context--row c key depth node fold all text whole? face tail)
  (hash-table-set! (ss-local (cx-s c) 'context-rows) key all)
  (let* ((width (- (cx-width c) 1)) (lead (append (context--lead c all) (list (context--pad c depth) (fold-sign fold)))) (sent? (any (lambda (n) (context--in? (cx-sent c) n)) all))
         (tail (if sent? tail (map (lambda (p) (dim (if (pair? p) (car p) p))) tail))) (face (if sent? face 'dired-dim)))
    (session-item key depth node fold (if whole? (context--under width (flow width lead text face (or (not sent?) (and node (sn-is? node 'call)))) lead tail) (list (one-line width lead text face tail))))))
(define (context--sign open?) (if open? 'open 'closed))
(define (context--spread pieces) (append-map (lambda (p) (list "  " p)) pieces))
(define (context--failed nodes) (let ((k (apply + (map sn-errors (remove (lambda (n) (sn-is? n 'branch)) nodes))))) (if (> k 0) (list (cons (format #f "✗ ~a failed" k) 'session-bad)) '())))
(define (context--each c nodes depth) (append-map (lambda (n) (context--node c n depth)) nodes))
(define (context--words text) (agent-tree--one-line (plain (if (> (string-length text) 2000) (substring text 0 2000) text))))
;; A prompt on two lines at most.
(define (context--title c depth text) (cut (context--words text) (- (* 2 (- (cx-width c) (context--lead-width c) (* 2 depth) 5)) 18)))
;; What N is in one line; of a note its word once.
(define (context--says n)
  (let ((word (sn-tool n)) (text (if (sn-is? n 'call) (agent-tree--one-line (sn-text n)) (context--words (sn-text n)))))      ; a command is no Markdown
    (string-append (if (or (sn-failed? n) (sn-is? n 'error)) "✗ " "") (cond ((sn-is? n 'call) (string-append word " " text)) ((and (context--compaction? n) (agent-entry-more? (sn-row n))) (string-append word ": its summary stands for all before it")) ((string=? word text) word) (else (string-append word ": " text))))))
(define (context--state n) (cond ((sn-running? n) (list (cons "running" 'session-good))) ((sn-stopped? n) (list (dim "stopped"))) (else '())))
(define (context--biggest nodes) (fold-left (lambda (most n) (if (> (sn-size n) (sn-size most)) n most)) (car nodes) (cdr nodes)))
(define (context--big? c n) (and (sn-is? n 'call) (>= (sn-size n) (cx-small c)) (or (context--in? (cx-sent c) n) (context--in? (cx-now c) n))))
;; The big calls among ENTRIES, seen though what they are in is closed.
(define (context--big c entries depth)
  (if (ss-level (cx-s c)) '() (append-map (lambda (n) (context--call c n depth "big: ")) (filter (lambda (n) (context--big? c n)) entries))))
(define (context--call c n depth #!optional label)
  (let* ((big? (not (default-object? label))) (open? (ss-open? (cx-s c) n #f)) (width (- (cx-width c) 1)) (under (quotient (+ (if (context--narrow? c) 4 (context--lead-width c)) (* 2 depth) 3) 2))
         (row (context--row c (sn-key n) depth n (context--sign open?) (list n) (string-append (if big? label "") (context--says n)) open? (cond ((sn-failed? n) 'session-bad) (big? 'dired-dim) (else #f)) (context--spread (context--state n)))))
    (if (not open?) (list row)
        (cons (session-item (sn-key n) depth n 'open (append (si-lines row) (call-detail-lines n width under)))
              (context--each c (sn-children n) (+ depth 1))))))
;; Words: the agent's, a thought, an error or a note, whole when open.
(define (context--said c n depth face)
  (let* ((open? (ss-open? (cx-s c) (sn-key n) #f)) (step? (sn-is? n 'step 'turn)) (tokens (and (context--compaction? n) (agent-entry-tokens (sn-row n)))))
    (list (context--row c (sn-key n) depth n (context--sign open?) (list n)
                        (cond ((and open? step?) (sn-whole n)) (open? (string-append (sn-tool n) ": " (sn-whole n))) (step? (context--words (sn-text n))) (else (context--says n)))
                        (or open? (context--compaction? n)) face
                        (if (and tokens (car tokens) (cdr tokens)) (list (dim (string-append "  " (context--number (car tokens)) " tokens became " (context--number (cdr tokens))))) '())))))
;; A round: what was said, with its calls in it. One that said nothing is told by its biggest call.
(define (context--step c n depth)
  (let* ((kids (sn-children n)) (silent? (null? (sn-rows n))) (open? (ss-open? (cx-s c) n #f)) (all (context--entries (cx-s c) n)) (did (calls-did (sn-calls n))))
    (define (row all text whole? face tail) (context--row c (sn-key n) depth n (context--sign open?) all text whole? face (context--spread tail)))
    (define (closed)
      (if silent?
          (let* ((biggest (context--biggest kids)) (failed? (session--error? biggest)))
            (row all (context--says biggest) #f (and failed? 'session-bad)
                 (append (if (and (context--narrow? c) (> (sn-errors n) 0)) '() (list (dim (format #f (if (context--narrow? c) "+~a" "and ~a more") (- (length kids) 1)))))
                         (if (and failed? (= (sn-errors n) 1)) '() (context--failed (list n))))))
          (row all (first-line (sn-text n)) #f #f (append (if (context--narrow? c) '() (list (dim did))) (context--failed (list n))))))
    (cond ((null? kids) (context--said c n depth #f))
          ((and silent? (null? (cdr kids))) (context--node c (car kids) depth))
          ((not open?) (list (closed)))
          (else (cons (row (if silent? all (list n)) (cond ((not silent?) (sn-whole n)) ((string=? did "") "Thought") (else did)) (not silent?) #f '()) (context--each c kids (+ depth 1)))))))
(define (context--ends-in? c nodes) (let ((end (context--end (cx-s c)))) (and end (any (lambda (n) (sn-within? end n)) nodes))))
(define (context--reading c n depth)          ; under N, which is open: what is in it is on its way
  (if (not (context--unread? (cx-s c) n)) '()
      (begin (sn-read-later n) (list (session-item (string-append "reading:" (sn-key n)) depth #f #f (list (list (pad depth) (dim "reading …"))))))))
(define (context--turn c n depth children)
  (let* ((open? (ss-open? (cx-s c) n (context--ends-in? c children))) (all (cons n (context--all (cx-s c) (remove (lambda (x) (sn-is? x 'branch)) children)))))
    (cons (context--row c (sn-key n) depth n (context--sign open?) all (if open? (sn-whole n) (context--title c depth (sn-text n))) #t 'session-you
                        (if open? '() (context--spread (context--failed children))))
          (if open? (append (context--parts c children (+ depth 1)) (context--reading c n (+ depth 1))) (context--big c all (+ depth 1))))))
;; What has a context of its own: one quiet line, and all of it when opened.
(define (context--apart c n depth says)
  (let* ((open? (ss-open? (cx-s c) n (context--ends-in? c (sn-children n)))) (all (if (context--unread? (cx-s c) n) (list n) (context--all (cx-s c) (sn-children n)))) (sent? (any (lambda (n) (context--in? (cx-sent c) n)) all)))
    (cons (context--row c (sn-key n) depth n (context--sign open?) all (string-append (if sent? (agent-tree--capital says) (string-append "Not sent, " says)) (context--words (sn-text n))) #f 'dired-dim (context--spread (context--state n)))
          (if open? (append (context--parts c (sn-children n) (+ depth 1)) (context--reading c n (+ depth 1))) '()))))
(define (context--node c n depth)
  (case (sn-kind n)
    ((turn) (context--turn c n depth (sn-children n))) ((step) (context--step c n depth)) ((call) (context--call c n depth))
    ((helper) (context--apart c n depth "a helper’s own history: ")) ((branch) (context--apart c n depth "an abandoned branch: "))
    (else (context--said c n depth (case (sn-kind n) ((error) 'session-bad) ((thought) 'session-dim) (else 'session-kind))))))
;; A row for the entries ALL of NODES, which are not all of NODE, or stand together only here, with #f; ROWS gives what is under it, FOLDED is what is seen of that when it is closed.
(define (context--group c key depth node nodes all text face tail rows #!optional folded)
  (let ((open? (ss-open? (cx-s c) key (context--ends-in? c nodes) nodes)))
    (cons (context--row c key depth node (context--sign open?) all text #t face (context--spread tail))
          (cond (open? (rows)) ((default-object? folded) '()) (else folded)))))
;; Rounds that take little room stand together in one row, so that the big ones are seen.
(define (context--parts c nodes depth)
  (define (small? n) (and (not (ss-level (cx-s c))) (sn-is? n 'step) (< (context--sum (context--entries (cx-s c) n)) (cx-small c))))
  (let loop ((nodes nodes) (out '()))        ; OUT is the last first
    (if (null? nodes) (reverse out)
        (let* ((few (take-while small? nodes)) (k (length few)))
          (if (< k 2) (loop (cdr nodes) (append (reverse (context--node c (car nodes) depth)) out))
              (loop (list-tail nodes k)
                    (append (reverse (context--group c (string-append "few " (sn-key (car few))) depth #f few (context--all (cx-s c) few)
                                                     (let ((did (calls-did (append-map sn-calls few)))) (string-append (format #f "~a small steps" k) (if (string=? did "") "" ": ") did)) 'dired-dim (context--failed few)
                                                     (lambda () (context--each c few (+ depth 1)))))
                            out)))))))

;;;; The layout
(define (context--in-time c)
  (let* ((s (cx-s c)) (top (sn-children (session-root))) (summary (sent-compaction (cx-sent c))) (turn (and summary (or (sn-up summary 'turn) summary))))
    (if (not (memq turn top)) (context--parts c top 0)
        (let* ((parts (sn-children turn)) (goes-on (cdr (or (memq summary parts) (list summary)))) (before (remove (lambda (n) (or (eq? n summary) (memq n goes-on))) parts))
               (whole (take-while (lambda (n) (not (eq? n turn))) top)) (split (if (eq? turn summary) '() (list turn))) (prompts (length (filter session--prompt? (append whole split)))))
          (append (if (and (null? whole) (null? split)) '()
                      (context--group c "gone" 0 #f (append whole before (if (null? goes-on) split '())) (append (context--all s whole) (append-map context--own split) (context--all s before)) (format #f "Compacted, not sent any more: ~a up to ~a" (count-of prompts "prompt" "prompts") (clock (sn-start summary))) 'dired-dim '()
                                      (lambda () (append (context--each c whole 1) (append-map (lambda (t) (context--turn c t 1 before)) split)))))
                  (context--node c summary 0)
                  (if (null? goes-on) '()
                      (context--group c "goes on" 0 turn goes-on (context--all s goes-on) (context--title c 0 (string-append "Still on: " (sn-text turn))) 'session-you
                                      (context--failed goes-on) (lambda () (context--parts c goes-on 1)) (context--big c (context--all s goes-on) 1)))
                  (context--parts c (cdr (memq turn top)) 0))))))
;; The biggest entries of this context first.
(define context--most 200)
(define (context--biggest-first s) (let ((all (sort (sent-entries (context--sent s (context--end s))) (lambda (a b) (> (sn-size a) (sn-size b)))))) (if (> (length all) context--most) (take all context--most) all)))
(define (context--by-size c)
  (let* ((shown (context--biggest-first (cx-s c))) (left (- (length (sent-entries (cx-sent c))) (length shown))))
    (append (append-map (lambda (n) (case (sn-kind n) ((turn) (context--said c n 0 'session-you)) ((step) (context--said c n 0 #f)) (else (context--node c n 0)))) shown)
            (list (session-item "rest" 0 #f #f
                                (list (list (dim (string-append (if (= left 0) "" (format #f "~a, ~a together. " (count-of left "smaller entry" "smaller entries") (context--characters (- (sent-total (cx-sent c)) (context--sum shown)))))
                                                                "All in the order of time: S")))))))))

(define (context--legend c)
  (let* ((kinds (context--of-kinds (sent-entries (cx-sent c)))) (total (sent-total (cx-sent c)))
         (all (sort (filter (lambda (e) (> (car e) 0)) (map (lambda (k) (list (vector-ref kinds k) (car (vector-ref context--kinds k)) (context--face k))) (iota 6))) (lambda (a b) (> (car a) (car b)))))
         (wide (if (context--narrow? c) (- (quotient (cx-width c) 2) 1) 0)))
    (let fill ((es all) (line '()) (used 0))
      (if (null? es) (list (reverse line))
          (let* ((e (car es)) (text (string-append " " (cadr e) " " (if (context--narrow? c) "" (string-append (context--number (car e)) " (")) (context--share (car e) total) (if (context--narrow? c) "" ")"))) (text (string-pad-right text (max (+ (if (context--narrow? c) 1 3) (string-length text)) (- wide 1)))) (k (+ 1 (string-length text))))
            (if (and (pair? line) (> (+ used k) (+ 3 (cx-width c)))) (cons (reverse line) (fill es '() 0))
                (fill (cdr es) (cons text (cons (cons "■" (caddr e)) line)) (+ used k))))))))
;; All that is sent as one bar over the whole width, cut into the kinds; hollow what goes with the next prompt and not with this.
(define (context--whole-bar c)
  (let* ((kinds (context--of-kinds (sent-entries (cx-sent c)))) (width (min 160 (- (cx-width c) 1))) (all (max 1 (sent-total (cx-sent c)) (sent-total (cx-now c)))))
    (let loop ((k 0) (sum 0) (at 0) (out '()))
      (if (= k 6) (reverse (cons (dim (make-string (- width at) #\░)) out))
          (let* ((n (vector-ref kinds k)) (sum (+ sum n)) (to (max (if (and (> n 0) (< at width)) (+ at 1) at) (quotient (+ (* sum width) (quotient all 2)) all))))
            (loop (+ k 1) sum to (if (> to at) (cons (cons (make-string (- to at) #\█) (context--face k)) out) out)))))))
;; How far this can be told: the tokens where they are known, and what is not here yet.
(define (context--known c)
  (let* ((s (cx-s c)) (end (context--end s)) (tokens (context--tokens s (cx-sent c) end)) (lacks (assq 'tokens (session-lacks))) (source (session--main-source))
         (partial (find context--partial? (list (cx-sent c) (cx-now c)))) (left (if partial (length (sent-missing partial)) 0)) (what (if (= left 0) "what stands before the first prompt" (string-append (if (= left 1) "" "up to ") (count-of left "prompt" "prompts")))))
    (append (if partial
                (list (cons (if (memq (source-busy? source) '(#t waited)) (string-append "Still reading " what ", back to the last compaction; until then the numbers are too small.")
                                (string-append "The numbers are too small: " what " could not be read" (if (source-notice source) (string-append " (" (source-notice source) ")") "") "; gr tries again."))
                            'session-fork)) '())
            (list (cons (string-append (cond ((and tokens (> (car tokens) 0)) (format #f "~a tokens went in for the last answer ~a, the agent’s instructions and tools among them." (context--number (car tokens)) (if end "before that" "here")))
                                             (else "The agent’s instructions and tools are sent too and are not counted here."))
                                       (if lacks (string-append " " (cdr lacks)) ""))
                        'dired-dim)))))
(define (context--head c)
  (let* ((s (cx-s c)) (end (context--end s)) (narrow? (context--narrow? c)) (at-least (lambda (sent) (string-append (if (context--partial? sent) "at least " "") (context--characters (sent-total sent))))))
    (list (session-item "head" 0 #f #f
                        (append (flow (cx-width c) '() (if end (format #f "A new session from the line below would start with ~a; your next prompt goes with ~a" (at-least (cx-sent c)) (at-least (cx-now c)))
                                                           (string-append (agent-tree--capital (at-least (cx-now c))) " are sent with your next prompt")) 'dired-header #t)
                                (append-map (lambda (p) (flow (cx-width c) '() (car p) (cdr p) #t)) (context--known c))
                                (list '() (context--whole-bar c))
                                (context--legend c)
                                (list '() (list (dim (string-append (string-pad-right (if narrow? " size" " size share") (context--lead-width c))
                                                                    (if (ss-local s 'by-size) "  The biggest first (S: by time)" "  By time (S: the biggest first)"))))))))))
;; Its fold is only for the keys that move, which stop at what folds.
(define (context--next c)
  (let ((says "Your next prompt goes here "))
    (list (session-item "next" 0 #f 'end (list (list (string-pad-left (context--number (sent-total (cx-sent c))) 5) "  " (cons (string-append says (make-string (max 0 (- (min 100 (cx-width c)) 8 (string-length says))) #\─)) 'session-fork)))))))
(define (context--layout s width)
  (ss-local! s 'context-rows (make-string-hash-table))
  (let ((sent (context--sent s (context--end s))) (now (context--sent s #f)) (target (ss-local s 'target)))
    (context--read! sent) (context--read! now)
    (when (and target (ss-local s 'by-size) (not (memq target (context--biggest-first s)))) (ss-local! s 'by-size #f))      ; what is not in the list by size is shown where it is
    (let ((c (context--begin s width sent now)))
      (append (context--head c) (if (ss-local s 'by-size) (context--by-size (context--make s width sent now (apply max 1 (map sn-size (sent-entries sent))) (cx-small c) (cx-bar c))) (context--in-time c)) (if (ss-fork s) '() (context--next c))))))

;;;; Commands
;; The node a new session from the item at point would start at, or #f: of rows that stand together the last.
(define (context--end-here s)
  (let* ((i (session--item)) (all (hash-table-ref/default (ss-local s 'context-rows) (si-key i) '())))
    (cond ((string=? (si-key i) "fork") (ss-fork s)) ((string=? (si-key i) "next") (let ((all (sent-entries (context--sent s #f)))) (and (pair? all) (context--round (last all)))))
          ((and (si-node i) (string=? (si-key i) (sn-key (si-node i)))) (context--round (si-node i))) ((pair? all) (context--round (last all))) (else #f))))
(define-command (context-end)
  "Count as if the session had ended at point: before a prompt, after anything else (E). Again, or on the last line, it ends now."
  (interactive)
  (let* ((s (session-here)) (i (session--item)) (n (and (not (member (si-key i) '("next" "fork"))) (context--end-here s))) (end (and n (not (eq? n (ss-fork s))) n)))
    (when (and end (sn-up (sn-parent end) 'helper)) (user-error "A helper has a context of its own; C shows it"))
    (ss-fork! s end) (ss-render! s (si-node i))
    (message (if end "~a up to here; F writes the first prompt of a new session from here" "~a are sent with your next prompt") (context--characters (sent-total (context--sent s end)))))
  #f)
(define-command (context-by-size) "The biggest first, and back to the order of time (S)." (interactive)
  (let* ((s (session-here)) (n (ss-node-at s)))
    (ss-local! s 'target #f) (ss-local! s 'by-size (not (ss-local s 'by-size)))
    (ss-render! s n))
  #f)
(define-command (context-fork) "Show where a new session would start after what is at point, and write its first prompt (F)." (interactive)
  (let ((s (session-here))) (session--fork! s (or (context--end-here s) (user-error "No entry here")))))
(define (context--at-next?) (string=? (si-key (session--item)) "next"))
(define-command (context-message) "Write the next prompt, or to the helper at point (P)." (interactive)
  (if (context--at-next?) (begin (session--can! (session-root) 'message) (agent-tree-send (session-agent))) (session-message)) #f)
(define-command (context-visit) "Open what is at point; on the last line, write the next prompt, or the first of a new session (RET)." (interactive)
  (cond ((context--at-next?) (context-message)) ((string=? (si-key (session--item)) "fork") (context-fork)) (else (session-visit))))

(define-session-view! 6 'context "Context" "What your next prompt is sent together with: how big it is and what takes the room."
  "S the biggest first · E count as if it ended here, again: now · F a new session from here" context--layout
  `((levels . ("Your prompts, with all that followed" "Every step" "Every call"))
    (status . ,(lambda (s) (let ((sent (context--sent s (context--end s)))) (string-append (context--characters (sent-total sent)) (if (context--partial? sent) ", still reading" "")))))))
(for-each (lambda (k) (evil-define-key 'normal 'session-context-mode (car k) (cadr k)) (set-command-cooperative! (cadr k)) (put (cadr k) 'evil-repeat 'abort))
          '(("E" context-end) ("S" context-by-size) ("F" context-fork) ("P" context-message) ("RET" context-visit)))
(provide 'session-context)
