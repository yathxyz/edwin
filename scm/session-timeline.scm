;;; Time line: what happened when, how long it took and what ran beside it, as in the network panel of a browser. On the
;;; left when, how long and what, as a tree; on the right a bar for each line, all on one ruler.
(require 'session-panes)
(require 'session-search)

;;;; Time: read from the nodes once for each buffer
;; What fills the time, as parts (KIND START END) in milliseconds. A kind is a number.
(define timeline--reading 1)
(define timeline--editing 2)
(define timeline--running 3)
(define timeline--thinking 4)
(define timeline--waiting 5)
(define timeline--unknown 6)      ; what was done there is not read yet
(define (timeline--kind call)
  (let ((does (sn-does call)))
    (cond ((member does '("read" "search" "web")) timeline--reading)
          ((string=? does "edit") timeline--editing)
          ((string=? does "helper") timeline--waiting)
          (else timeline--running))))

;; A row for each prompt, step, note, helper and abandoned branch. ZERO is where the ruler begins for it: the start of the
;; prompt or branch it is in. A step starts when what was before it ended. WAITED is how long the agent had waited for a
;; prompt, or #f. LIVE? when something in it runs, and so grows with the clock.
(define-record-type <timeline-row> (timeline--row node zero start end parts waited live?) timeline-row?
                    (node tr-node) (zero tr-zero) (start tr-start) (end tr-end) (parts tr-parts) (waited tr-waited) (live? tr-live?))
(define (tr-is? r . kinds) (and (memq (sn-kind (tr-node r)) kinds) #t))
(define (tr-took r) (- (tr-end r) (tr-start r)))
(define (timeline--agent n) (sn-up n 'helper 'branch))      ; the helper or branch N is in, #f for the main agent

;; The rows of what the session itself holds, all rows by key, from how long on a step is slow, until when, and the length of the ruler.
(define-record-type <timeline> (timeline--make rows by-node slow now longest) timeline?
                    (rows timeline-rows) (by-node timeline-by-node) (slow timeline-slow) (now timeline-now) (longest timeline-longest))
(define (timeline--of s)      ; read anew when something came, and every few seconds while something runs
  (let ((t (ss-local s 'timeline)))
    (if (and t (or (< (- (* 1000 (current-time)) (timeline-now t)) 5000) (not (any tr-live? (timeline-rows t))))) t
        (let ((t (timeline--read))) (ss-local! s 'timeline t) t))))
(define (timeline--row-of t n) (hash-table-ref/default (timeline-by-node t) (sn-key n) #f))
(define (timeline--with-ruler t ms) (timeline--make (timeline-rows t) (timeline-by-node t) (timeline-slow t) (timeline-now t) (max 1000 ms)))
(define (timeline--end-of now n) (if (sn-running? n) now (+ (sn-start n) (or (agent-entry-took (sn-row n)) 0))))      ; of a call or a helper

(define (timeline--read)
  (let ((now (* 1000 (current-time))) (by-node (make-string-hash-table)) (steps '()) (latest #f) (live? #f))
    (define (row! n zero start end parts waited)
      (when (sn-busy? n) (set! live? #t))
      (hash-table-set! by-node (sn-key n) (timeline--row n zero start end (if (sn-read? n) parts (list (list timeline--unknown start end))) waited live?))
      (set! latest (max end (or latest end))))
    ;; The rows of NODES, one after the other from BEFORE on; gives when they end and the parts of that time.
    (define (read nodes before zero)
      (let loop ((nodes nodes) (before before) (parts '()))
        (if (null? nodes) (cons before parts)
            (let* ((n (car nodes)) (start (or (sn-start n) before)))
              (case (sn-kind n)
                ((turn branch)
                 (let* ((yours? (not (sn-up n 'helper))) (waited (and yours? latest (- start latest))) (zero (if yours? start zero)))
                   (when yours? (set! latest (max start (or latest start))) (set! live? #f))
                   (let ((in (read (sn-children n) start zero)))
                     (row! n zero start (if yours? (+ start (or (sn-lasted n) 0)) (car in)) (cdr in) waited)
                     (loop (cdr nodes) (if (sn-is? n 'branch) before (car in)) (if (sn-is? n 'branch) parts (append (cdr in) parts))))))
                ((step)
                 (let* ((next (find (lambda (x) (not (sn-is? x 'branch))) (cdr nodes))) (calls (sn-calls n))
                        (until (lambda (c) (let ((end (timeline--end-of now c))) (when (sn-running? c) (set! live? #t)) (if next (min end (sn-start next)) end))))   ; what runs on in the background holds nobody up
                        (end (apply max start (map until calls)))
                        (own (cons (list timeline--thinking before (apply min start (map sn-start calls)))
                                   (map (lambda (c) (list (timeline--kind c) (sn-start c) (until c))) calls))))
                   (row! n zero before end own #f)
                   (set! steps (cons (- end before) steps))
                   (for-each (lambda (h) (let ((in (read (sn-children h) (sn-start h) zero))) (row! h zero (sn-start h) (max (car in) (timeline--end-of now h)) (if (null? (cdr in)) (list (list timeline--thinking (sn-start h) (timeline--end-of now h))) (cdr in)) #f)))
                             (sn-helpers n))
                   (loop (cdr nodes) end (append own parts))))
                (else
                 (let ((own (if (< (- start before) 1000) '() (list (list timeline--waiting before start)))))
                   (row! n zero (min before start) start own #f)
                   (loop (cdr nodes) (max before start) (append own parts)))))))))
    (read (sn-children (session-root)) (sn-start (session-root)) (sn-start (session-root)))
    (let ((rows (map (lambda (n) (hash-table-ref/default by-node (sn-key n) #f)) (sn-children (session-root)))))
      (timeline--make rows by-node (if (null? steps) 0 (list-ref (sort steps >) (quotient (length steps) 10))) now (timeline--ruler-length by-node rows)))))
;; The rows of the helpers and branches in prompt R.
(define (timeline--beside by-node r)
  (let ((out '())) (sn-walk (lambda (n) (when (sn-is? n 'helper 'branch) (set! out (cons (hash-table-ref/default by-node (sn-key n) #f) out)))) (tr-node r)) (reverse out)))
;; How long prompt R goes on, its helpers too.
(define (timeline--length by-node r)
  (- (apply max (tr-end r) (map tr-end (remove (lambda (x) (tr-is? x 'branch)) (timeline--beside by-node r)))) (tr-zero r)))
;; The ruler holds the longest prompt, but at most four times a usual one: a few very long ones would leave the others no room.
(define (timeline--ruler-length by-node rows)
  (let ((lengths (sort (map (lambda (r) (timeline--length by-node r)) (filter (lambda (r) (tr-is? r 'turn)) rows)) <)))
    (if (null? lengths) 1000 (timeline--rounded (min (last lengths) (* 4 (list-ref lengths (quotient (length lengths) 2))))))))
;; A little more than MS, so that the ruler, and with it every bar, stays as it is for a while as the last prompt goes on.
(define (timeline--rounded ms) (let up ((unit 200)) (if (> ms (* 10 unit)) (up (* 10 unit)) (max 1000 (* unit (inexact->exact (ceiling (/ ms unit))))))))

;;;; The chart, STRIP cells wide, at the right
(define (timeline--narrow? width) (< width 70))
(define (timeline--strip-width width) (if (timeline--narrow? width) (- width 16) (max (quotient width 3) (- (quotient width 2) 16))))
(define (timeline--scale t strip) (exact->inexact (/ (timeline-longest t) strip)))      ; milliseconds in a cell
(define (timeline--bar kind)
  (cond ((= kind timeline--thinking) (dim "─")) ((= kind timeline--waiting) (dim "·")) ((= kind timeline--unknown) (dim "░")) (else (cons "▆" (list-ref '(session-bar-1 session-bar-2 session-bar-3) (- kind 1))))))
;; PARTS as bars from ZERO on; whatever ran has at least one cell. FAILED are the calls that failed.
(define (timeline--strip t strip zero parts failed)
  (let ((scale (timeline--scale t strip)) (cells (make-vector strip #f)) (low strip) (high -1) (goes-on? #f))
    (define (cell-of ms round) (inexact->exact (round (/ (- ms zero) scale))))
    (define (add! kind start end)
      (let* ((from (max 0 (cell-of start floor))) (to (max from (- (cell-of end ceiling) 1))))
        (when (>= to strip) (set! goes-on? #t))
        (set! low (min low from)) (set! high (max high (min to (- strip 1))))
        (do ((i from (+ i 1))) ((> i (min to (- strip 1))))
          (unless (vector-ref cells i) (vector-set! cells i (make-vector 7 0)))
          (let ((cell (vector-ref cells i)) (at (+ zero (* scale i))))
            (vector-set! cell kind (+ (vector-ref cell kind) (max 1 (- (min end (+ at scale)) (max start at)))))))))
    ;; What a tool did is seen though most of the time went by in thinking, and an edit, which takes no time, among short calls.
    (define (kind-of cell)
      (let* ((time (lambda (kind) (vector-ref cell kind))) (reads (time timeline--reading)) (runs (time timeline--running)))
        (cond ((and (> (time timeline--editing) 0) (< (+ reads runs) (/ scale 2))) timeline--editing)
              ((> (+ reads runs) 0) (if (> reads runs) timeline--reading timeline--running))
              ((> (time timeline--unknown) 0) timeline--unknown)
              ((> (time timeline--waiting) (time timeline--thinking)) timeline--waiting) (else timeline--thinking))))
    (for-each (lambda (p) (apply add! p)) parts)
    (let ((failed (map (lambda (c) (cell-of (sn-start c) floor)) failed)))
      (if (or (< high 0) (>= low strip)) (if goes-on? (list (make-string (- strip 1) #\space) "→") '())
          (append (if (= low 0) '() (list (make-string low #\space)))      ; most bars are short: only their own cells are looked at
                  (timeline--joined (map (lambda (i)
                                           (let ((cell (vector-ref cells i)))
                                             (cond ((and goes-on? (= i (- strip 1))) (list "→")) ((memv i failed) (cons "✗" 'session-bad)) (cell (timeline--bar (kind-of cell))) (else (list " ")))))
                                         (iota (- high low -1) low))))))))
;; Neighbours of one face as one piece, without the empty end.
(define (timeline--joined bars)
  (let loop ((bars bars) (out '()))
    (cond ((null? bars) (reverse (map (lambda (p) (if (null? (cdr p)) (car p) p)) (if (and (pair? out) (string-prefix? " " (caar out))) (cdr out) out))))
          ((and (pair? out) (eq? (cdar out) (cdar bars))) (loop (cdr bars) (cons (cons (string-append (caar out) (caar bars)) (cdar out)) (cdr out))))
          (else (loop (cdr bars) (cons (car bars) out))))))

(define (timeline--span ms)
  (let ((hours (quotient (inexact->exact (round ms)) 3600000))) (cond ((< hours 24) (span ms)) ((= 0 (remainder hours 24)) (format #f "~ad" (quotient hours 24))) (else (format #f "~ad ~ah" (quotient hours 24) (remainder hours 24))))))
(define (timeline--ruler t strip)
  (let* ((scale (timeline--scale t strip)) (cells (lambda (seconds) (/ (* 1000 seconds) scale)))
         (step (or (find (lambda (m) (>= (cells m) 8)) '(1 2 5 10 20 30 60 120 300 600 1200 1800 3600 7200 14400 28800 86400)) (* 86400 (inexact->exact (ceiling (/ 8 (cells 86400))))))))
    (let loop ((at 0) (line ""))
      (let ((mark (cond ((= at 0) "0") ((and (> at 60) (> (remainder at 60) 0)) (format #f "~am ~as" (quotient at 60) (remainder at 60))) (else (regexp-replace (regexp " 0m$") (timeline--span (* 1000 at)) "")))))
        (if (> (+ (cells at) (string-length mark)) strip) (dim (string-pad-right line strip))
            (loop (+ at step) (string-append (string-pad-right line (inexact->exact (floor (cells at)))) mark)))))))
;; What the bars mean, and the ruler.
(define (timeline--legend t width #!optional strip)
  (let* ((strip (if (default-object? strip) (timeline--strip-width width) strip)) (left (- width strip)) (ruler (list (timeline--ruler t strip)))
         (what (append (append-map (lambda (k) (list (timeline--bar (cdr k)) (string-append " " (car k) "  "))) `(("reading" . 1) ("editing" . 2) ("command" . 3) ("thinking" . 4) ("waiting" . 5) ,@(if (any (lambda (r) (and (pair? (tr-parts r)) (= (caar (tr-parts r)) timeline--unknown))) (timeline-rows t)) '(("not read yet" . 6)) '()))) (list (cons "✗" 'session-bad) " failed"))))
    (if (< (+ (pieces-width what) 1) left) (list (append (timeline--fill what left) ruler))
        (append (if (<= (pieces-width what) width) (list what) (list (take what 6) (drop what 6))) (list (append (timeline--fill '() left) ruler))))))

;;;; Words
(define (timeline--label c)                ; a call in a few words
  (string-append (sn-tool c) " " (agent-tree--one-line (sn-text c))))
(define (timeline--base file) (cond ((string-search-backward "/" file (string-length file)) => (lambda (i) (substring file i (string-length file)))) (else file)))
;; What stands before the words of a note, or for them when they say no more.
(define (timeline--note n)
  (let ((t (agent-entry-tokens (sn-row n))))
    (string-append (sn-tool n) (if t (format #f " from ~a to ~a tokens" (tokens (car t)) (tokens (cdr t))) "") (if (string=? (sn-text n) "") "" ": "))))
(define (timeline--helpers n) (let ((k (length (sn-helpers n)))) (if (= k 0) '() (list (count-of k "helper" "helpers")))))
;; "Read world.ts, boat.ts · $ git log · 2 helpers", without what failed.
(define (timeline--did n)
  (let loop ((calls (remove (lambda (c) (or (string=? (sn-does c) "helper") (sn-failed? c))) (sn-calls n))) (tool #f) (last "") (out '()))
    (if (null? calls) (string-join (append (reverse out) (timeline--helpers n)) " · ")
        (let* ((c (car calls)) (file? (and (member (sn-does c) '("read" "edit")) (pair? (sn-files c)))) (base (if file? (string-join (map timeline--base (sn-files c)) ", ") "")))
          (loop (cdr calls) (and file? (sn-tool c)) base
                (cond ((not (and tool file? (string=? tool (sn-tool c)))) (cons (if file? (string-append (sn-tool c) " " base) (timeline--label c)) out))
                      ((string=? last base) out) (else (cons (string-append (car out) ", " base) (cdr out)))))))))
;; What failed in N itself, not in what ran beside it.
(define (timeline--failures n)
  (append-map (lambda (c) (cond ((session--error? c) (list c)) ((sn-is? c 'step 'turn) (timeline--failures c)) (else '()))) (sn-children n)))
(define (timeline--state n)                ; what stands behind the title of a prompt, a helper or a branch
  (let ((failed (sn-errors n)))
    (append (cond ((sn-busy? n) (list (cons "  running" 'session-agent))) ((sn-stopped? n) (list (dim "  stopped"))) (else '()))
            (cond ((> failed 0) (list (cons (format #f "  ~a failed" failed) 'session-bad)))
                  ((and (sn-is? n 'helper) (sn-failed? (sn-parent n))) (list (cons "  failed" 'session-bad))) (else '())))))
;; All of TEXT in lines of ROOM, or its first paragraph in at most MOST of them, with STATE behind it.
(define (timeline--say room text face most state)
  (let* ((room (min 100 room)) (text (if (string=? text "") "(no words)" text)) (left (- room (pieces-width state))) (all (flow room '() (if most (first-line text) text) face (and most #t)))
         (more? (and most (> (length all) most))) (lines (if more? (take all most) all)) (end (last lines)) (before (take lines (- (length lines) 1))))
    (cond ((and (not more?) (or (null? state) (<= (pieces-width end) left))) (append before (list (append end state))))
          ((eqv? (length lines) most) (append before (list (cons (cons (cut (apply string-append (append (map (lambda (p) (if (pair? p) (car p) p)) end) (if more? '(" …") '()))) left) face) state))))
          (else (append lines (list (cons (cons (string-trim (caar state)) (cdar state)) (cdr state))))))))
;; The lines of N stay as they are while all they are made from does: what is in it, its row R, the ruler of T, SPACE, the fold
;; and the hour shown. To make them anew at each key would be slow.
(define (timeline--kept s key n r t space open? when make)
  (ss-kept s 'lines key (list space open? when (timeline-longest t) (tr-start r) (tr-end r) (and (tr-live? r) (timeline-now t))) (sn-tick n) make))

;; What a helper or a branch is called, in one line.
(define (timeline--title n room open?)
  (let* ((state (timeline--state n)) (room (- room (pieces-width state))))
    (list (cons (if (sn-is? n 'helper) (cons (cut (agent-tree--one-line (sn-text n)) room) 'session-helper)
                    (cons (cut (if open? "abandoned branch" (string-append "abandoned branch: " (first-line (sn-text n)))) room) 'session-fork))
                state))))
;; What the agent said in a step and what it did; what failed has a line of its own under what was said.
(define (timeline--step n room open?)
  (let* ((said (if open? (sn-whole n) (sn-text n))) (did (timeline--did n)) (bad (string-join (map (lambda (c) (string-append "✗ " (timeline--label c))) (timeline--failures n)) " · ")) (failed (if (string=? bad "") '() (list (list (cons (cut bad room) 'session-bad))))))
    (cond ((string=? said "") (if open? (list (list (dim (count-of (length (sn-calls n)) "call" "calls")))) (append (if (string=? did "") (if (null? failed) (list (list (dim "only thought"))) '()) (list (list (cut did room)))) failed)))
          (open? (timeline--say room said #f #f '()))
          (else (let* ((line (cut (panes--title n) room)) (left (- room (string-length line) 3)))
                  (cons (cons line (if (or (< left 12) (string=? did "")) '() (list "   " (dim (cut did left))))) failed))))))
(define (timeline--call n room)
  (let* ((sign (if (sn-failed? n) '(("✗ " . session-bad)) '())) (state (append (cond ((sn-running? n) (list (cons "  running" 'session-agent))) ((sn-stopped? n) (list (dim "  stopped"))) (else '())) (map (lambda (k) (dim (string-append "  " k))) (timeline--helpers n))))
         (label (cut (timeline--label n) (- room (pieces-width sign) (pieces-width state)))))
    (list (append sign (list (if (sn-failed? n) (cons label 'session-bad) label)) state))))

;;;; Lines: when and how long, the place in the tree and the words, then the bar. On a phone the words stand above the rest.
(define timeline--times 15)      ; columns for when and how long
(define (timeline--time when ms) (dim (string-append (string-pad-right when 5) (string-pad-left (if (< ms 1000) "" (timeline--span ms)) 8) "  ")))
(define (timeline--fill pieces width) (append pieces (list (make-string (max 0 (- width (pieces-width pieces))) #\space))))
(define (timeline--room width strip gutter) (- (if (timeline--narrow? width) width (- width strip timeline--times 2)) (pieces-width gutter) 2))      ; for words
(define (timeline--sign open?) (case open? ((#t) (dim "▾ ")) ((#f) (dim "▸ ")) (else "  ")))
;; GUTTER stands before SIGN and under it. WORDS are lines, BARS lines of the chart.
(define (timeline--lines width strip time gutter sign words bars)
  (let ((texts (cons (append gutter (cons sign (car words))) (map (lambda (l) (append gutter (cons "  " l))) (cdr words)))))
    (define (side-by-side texts bars time)
      (if (and (null? texts) (null? bars)) '()
          (let ((left (cons time (if (null? texts) '() (car texts)))))
            (cons (if (null? bars) left (append (timeline--fill left (- width strip)) (car bars)))
                  (side-by-side (if (null? texts) '() (cdr texts)) (if (null? bars) '() (cdr bars)) (make-string timeline--times #\space))))))
    (if (timeline--narrow? width) (append texts (side-by-side '() bars time)) (side-by-side texts bars time))))
(define (timeline--own-strip t strip r) (timeline--strip t strip (tr-zero r) (tr-parts r) (timeline--failures (tr-node r))))
;; A prompt that is closed, and under it what ran BESIDE it, of many the first five.
(define (timeline--closed t width strip when gutter sign r beside)
  (let* ((n (tr-node r)) (some (if (> (length beside) 6) (take beside 5) beside)) (indent (append gutter '("  "))) (did (if (sn-read? n) "" (did-sum (sn-did n)))))      ; what Workbench counted, as long as none of it is here
    (append (timeline--lines width strip (timeline--time when (tr-took r)) gutter sign (timeline--say (timeline--room width strip gutter) (sn-text n) 'session-you 2 (timeline--state n)) (list (timeline--own-strip t strip r)))
            (let loop ((xs some) (before (clock (tr-start r))))
              (if (null? xs) '()
                  (let* ((x (car xs)) (when (clock (tr-start x))))
                    (append (timeline--lines width strip (timeline--time (if (string=? when before) "" when) (tr-took x)) indent "  " (timeline--title (tr-node x) (timeline--room width strip indent) #f) (list (timeline--own-strip t strip x)))
                            (loop (cdr xs) when)))))
            (if (eq? some beside) '() (list (append (timeline--fill '() timeline--times) indent (list (dim (format #f "  and ~a more" (- (length beside) 5)))))))
            (if (string=? did "") '() (list (append (timeline--fill '() (if (timeline--narrow? width) 0 timeline--times)) gutter (list "  " (dim (cut did (timeline--room width strip gutter))))))))))
(define (timeline--prompt-closed t width strip r) (timeline--closed t width strip (clock (tr-start r)) '() "  " r (timeline--beside (timeline-by-node t) r)))

;;;; Layout
(define timeline--pause 600000)      ; a shorter wait for you is not said
(define (timeline--layout s width)
  (let* ((all (timeline--of s)) (strip (timeline--strip-width width)) (target (ss-local s 'target)) (day-before "") (when-before "") (out '()))
    (when (and target (ss-local s 'only) (not (eq? (timeline--agent target) (car (ss-local s 'only))))) (ss-local! s 'only #f))
    (let* ((only (ss-local s 'only)) (space (list width (cond ((not only) "all") ((car only) => sn-key) (else "main")))))
      (define (shown? n)
        (or (not only) (session--prompt? n) (if (car only) (or (sn-within? n (car only)) (sn-within? (car only) n)) (not (timeline--agent n)))))
      (define (item! key depth n open? lines) (set! out (cons (session-item key depth n (case open? ((#t) 'open) ((#f) 'closed) (else #f)) lines) out)))
      ;; What is said of the hour: nothing where it is that of the line above.
      (define (hour! now) (let ((when (if (string=? now when-before) "" now))) (set! when-before now) when))
      (define (when-of n) (ss-kept s 'when (sn-key n) #f (sn-start n) (lambda () (cons (day (sn-start n)) (clock (sn-start n))))))
      ;; MAKE gives the lines of N, which has the row R, from that.
      (define (entry! key depth n r open? make)
        (let ((day (car (when-of n))))
          (unless (string=? day day-before) (item! (string-append "day:" key) depth #f 'never (list (list (cons day 'session-kind)))) (set! day-before day) (set! when-before ""))
          (let ((when (hour! (cdr (when-of n))))) (item! key depth n open? (timeline--kept s key n r all space open? when (lambda () (make when)))))))
      (define (lines when r gutter open? words . more-bars)
        (timeline--lines width strip (timeline--time when (tr-took r)) gutter (timeline--sign open?) words more-bars))
      (define (room gutter) (timeline--room width strip gutter))
      (define (under gutter) (append gutter '("  ")))
      ;; Whether what folds under KEY is open, with THINGS in it and TEXT; 'never when a line shows all there is.
      (define (open?-of key default things text gutter)
        (if (or (pair? things) (> (string-length text) (min 100 (room gutter))) (string-search-forward "\n" text 0)) (ss-open? s key default) 'never))
      (define (each! nodes depth gutter t) (for-each (lambda (n) (when (shown? n) (one! n depth gutter t))) nodes))
      (define (one! n depth gutter t)
        (case (sn-kind n)
          ((turn) (if (sn-up n 'helper) (task! n depth gutter t) (prompt! n depth gutter)))
          ((step) (step! n depth gutter t))
          ((call) (call! n depth gutter t #f))
          ((helper branch) (beside! n depth gutter t))
          ((error) (words! n "✗ " n depth gutter 'session-bad #f t))
          ((thought) (words! n "" n depth gutter 'dired-dim #f t))
          (else (words! n (timeline--note n) n depth gutter 'dired-dim (timeline--row-of all n) t))))
      ;; Under what is open and not here yet: it is read now.
      (define (reading! n depth gutter)
        (unless (sn-read? n)
          (sn-read-later n)
          (item! (string-append "reading:" (sn-key n)) depth #f 'never (list (append (if (timeline--narrow? width) '() (list (timeline--fill '() timeline--times))) gutter '("  ") panes--reading)))))
      (define (waited! r depth gutter)
        (when (and (tr-waited r) (>= (tr-waited r) timeline--pause))
          (item! (string-append "wait:" (sn-key (tr-node r))) (+ depth 1) #f 'never
                 (list (append (list (timeline--time (hour! (clock (- (tr-start r) (tr-waited r)))) (tr-waited r))) gutter (list "  " (dim "waiting for you")))))))
      ;; An open prompt that goes on past the ruler has one of its own.
      (define (prompt! n depth gutter)
        (let* ((r (timeline--row-of all n)) (open? (if (sn-read? n) (open?-of n (> depth 0) (sn-children n) (sn-text n) gutter) (ss-open? s n #f))) (length (ss-kept s 'lengths (sn-key n) (and (tr-live? r) (timeline-now all)) (sn-tick n) (lambda () (timeline--length (timeline-by-node all) r))))
               (long? (> length (timeline-longest all))) (t (if (and (eq? open? #t) long?) (timeline--with-ruler all length) all)))
          (waited! r depth gutter)
          (entry! (sn-key n) depth n r open?
                  (lambda (when)
                    (if (eq? open? #t)
                        (apply lines when r gutter #t (timeline--say (room gutter) (sn-whole n) 'session-you #f (timeline--state n)) (timeline--own-strip t strip r) (if long? (list (list (timeline--ruler t strip))) '()))
                        (timeline--closed t width strip when gutter (timeline--sign open?) r (filter (lambda (x) (shown? (tr-node x))) (timeline--beside (timeline-by-node t) r))))))
          (when (eq? open? #t) (each! (sn-children n) (+ depth 1) (under gutter) t) (reading! n (+ depth 1) (under gutter)))))
      ;; Words that are no more than that, LEAD before them: a note, a thought, an error or the task of a helper. FOLD is what is open
      ;; or closed; the row R has the time that went by for them, or is #f.
      (define (words! n lead fold depth gutter face r t)
        (let ((open? (open?-of fold #f '() (string-append lead (sn-text n)) gutter)) (r (or r (timeline--row n 0 0 0 '() #f #f))))
          (entry! (if (sn? fold) (sn-key n) fold) depth n r open?
                  (lambda (when) (lines when r gutter open? (timeline--say (room gutter) (string-append lead (if (eq? open? #t) (sn-whole n) (sn-text n))) face (if (eq? open? #t) #f 1) '()) (timeline--own-strip t strip r))))))
      ;; What the helper did is seen without all words of its task, so a search for that does not open them.
      (define (task! n depth gutter t)
        (words! n "Task: " (string-append "words:" (sn-key n)) depth gutter 'session-out #f t)
        (each! (sn-children n) depth gutter t))
      ;; A step in which the agent only made one call is that call. A thought has a line where everything is asked for.
      (define (step! n depth gutter t)
        (let* ((r (timeline--row-of all n)) (kids (panes--listed s (sn-children n))) (text (sn-text n)))
          (if (and (string=? text "") (pair? kids) (null? (cdr kids))) (case (sn-kind (car kids)) ((call) (call! (car kids) depth gutter t (tr-start r))) ((thought) (words! (car kids) "" (car kids) depth gutter 'dired-dim r t)) (else (each! kids depth gutter t)))
              (let ((open? (if (pair? (sn-helpers n)) (ss-open? s (sn-key n) #t) (open?-of n #f kids text gutter))))
                (entry! (sn-key n) depth n r open? (lambda (when) (lines when r gutter open? (timeline--step n (room gutter) (eq? open? #t)) (timeline--own-strip t strip r))))
                (when (eq? open? #t) (each! kids (+ depth 1) (under gutter) t))))))
      (define (details n gutter)
        (let ((before (append (if (timeline--narrow? width) '() (list (make-string timeline--times #\space))) gutter '("    "))))
          (map (lambda (l) (append before l)) (call-detail-lines n (min 100 (- width (pieces-width before))) 0))))
      ;; SINCE is when the agent began to think about the call, when it said nothing. The call of a helper is that helper.
      (define (call! n depth gutter t since)
        (if (= 1 (length (sn-children n))) (each! (sn-children n) depth gutter t)
            (let* ((zero (tr-zero (timeline--row-of all (sn-parent n)))) (start (sn-start n)) (end (timeline--end-of (timeline-now all) n)) (open? (ss-open? s n #f))
                   (r (timeline--row n zero (or since start) end (append (if since (list (list timeline--thinking since start)) '()) (list (list (timeline--kind n) start end))) #f (sn-running? n))))
              (entry! (sn-key n) depth n r open?
                      (lambda (when)
                        (append (lines when r gutter open? (timeline--call n (room gutter)) (timeline--strip t strip zero (tr-parts r) (if (sn-failed? n) (list n) '())))
                                (if open? (details n gutter) '()))))
              (when open? (each! (sn-children n) (+ depth 1) (under gutter) t)))))
      ;; A helper or an abandoned branch, with a line beside all that is in it. Of a helper whose work was not saved, what its call says.
      (define (beside! n depth gutter t)
        (let* ((r (timeline--row-of all n)) (open? (ss-open? s n (eqv? (ss-level s) 3))) (alone? (and (null? (sn-children n)) (sn-read? n))) (inner (append gutter (list (cons "│ " (if (sn-is? n 'helper) 'session-helper 'session-fork))))))
          (waited! r depth gutter)
          (entry! (sn-key n) depth n r open? (lambda (when) (append (lines when r gutter open? (timeline--title n (room gutter) open?) (timeline--own-strip t strip r)) (if (and open? alone?) (details (sn-parent n) gutter) '()))))
          (when open? (each! (sn-children n) (+ depth 1) inner t) (reading! n (+ depth 1) inner))))
      (define (legend! key) (item! key 0 #f 'never (timeline--legend all width)))
      (if (null? (sn-children (session-root))) (list (session-item "empty" 0 #f #f (list (list (dim "Nothing was said here yet")))))
          (begin
            (legend! "legend")
            (for-each (lambda (n) (if (session--prompt? n) (prompt! n 0 '()) (one! n 1 '("  ") all))) (sn-children (session-root)))
            (legend! "legend again")
            (for-each (lambda (l) (unless (eq? (car l) 'tokens) (item! (string-append "lacks:" (symbol->string (car l))) 0 #f 'never (cons '() (flow (min width 100) '() (cdr l) 'session-dim #t))))) (session-lacks))
            (reverse out))))))

(define-session-view! 5 'timeline "Time line" "What happened when, how long it took, and what ran at the same time."
  "]s [s slow steps · % first or last line of this agent · o only this agent" timeline--layout '((days? . #t) (levels . ("Only the prompts" "Every step" "Every call, and what the helpers did"))))

;;;; Its own keys
(define (timeline--slow by none)
  (let ((t (timeline--of (session-here))))
    (session--jump (lambda (n) (and (sn-is? n 'step) (>= (tr-took (timeline--row-of t n)) (timeline-slow t)))) by none)))
(define-command (timeline-next-slow) "The next step that is among the slowest tenth (]s)." (interactive) (timeline--slow 1 "Nothing slow after this"))
(define-command (timeline-previous-slow) "The previous step that is among the slowest tenth ([s)." (interactive) (timeline--slow -1 "Nothing slow before this"))
(define-command (timeline-other-end)
  "To the last line that is shown of the agent at point, in this prompt, and from there to its first (%)."
  (interactive)
  (let* ((s (session-here)) (i (session--item)) (n (session--node-here)) (prompt-of (lambda (n) (find session--prompt? (sn-path n))))
         (all (filter (lambda (x) (let ((x (si-node x))) (and x (eq? (timeline--agent x) (timeline--agent n)) (eq? (prompt-of x) (prompt-of n))))) (ss-items s))))
    (session--leave!)
    (session--go (if (eq? i (last all)) (car all) (last all)))))
(define-command (timeline-only-agent)
  "Show only the agent at point, and with the same key all of them again (o)."
  (interactive)
  (let* ((s (session-here)) (n (session--node-here)) (agent (timeline--agent n)) (prompt (find session--prompt? (sn-path n))) (t (timeline--of s)))
    (cond ((ss-local s 'only) (session--settle! s) (ss-local! s 'only #f) (ss-render! s n) (message "All agents"))
          ((or (not prompt) (null? (timeline--beside (timeline-by-node t) (timeline--row-of t prompt)))) (message "Nothing else ran here"))
          (else (session--settle! s) (ss-local! s 'only (list agent)) (when agent (ss-fold! s agent #t)) (ss-render! s n)
                (message (if agent (string-append "Only “" (cut (agent-tree--one-line (sn-text agent)) 60) "”; o shows all agents") "Only the main agent; o shows all agents")))))
  #f)
(for-each (lambda (k) (evil-define-key 'normal 'session-timeline-mode (car k) (cadr k)) (set-command-cooperative! (cadr k)) (put (cadr k) 'evil-repeat 'abort))
          '(("] s" timeline-next-slow) ("[ s" timeline-previous-slow) ("%" timeline-other-end) ("o" timeline-only-agent)))
(provide 'session-timeline)
