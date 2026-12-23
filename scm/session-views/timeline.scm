;;; Candidate 5, Time line: what happened when, how long it took and what ran beside it. Time goes down. On the left a lane
;;; for the main agent, for each helper and for what was left at a fork, as in git log --graph; beside them bars.

;;;; Time: read from the nodes once for each buffer
;; What fills the time, as parts (KIND START END) in milliseconds. A kind is a number: its colour is session-bar-KIND.
(define timeline--reading 1)
(define timeline--editing 2)
(define timeline--running 3)
(define timeline--thinking 4)
(define timeline--waiting 5)
(define (timeline--face kind) (symbol-append 'session-bar- (string->symbol (number->string kind))))
(define (timeline--kind call)
  (let ((does (sn-does call)))
    (cond ((member does '("read" "search" "web")) timeline--reading)
          ((string=? does "edit") timeline--editing)
          ((string=? does "helper") timeline--waiting)
          (else timeline--running))))

;; A row: TYPE is turn, step, note, helper, back (its result came), branch or quiet; LANE the helper or branch it runs in, #f
;; for the main agent; WITHIN what must be open for it to be seen; BEFORE the time from which it counts, END when it was over.
(define-record-type <timeline-row> (timeline--row type key node lane within before start end parts) timeline-row?
  (type tr-type) (key tr-key) (node tr-node) (lane tr-lane) (within tr-within) (before tr-before) (start tr-start) (end tr-end) (parts tr-parts))
(define (tr-is? r . types) (and (memq (tr-type r) types) #t))
(define (tr-took r) (- (tr-end r) (tr-before r)))
(define (tr-prompt? r) (and (tr-is? r 'turn) (not (tr-lane r))))
(define (timeline--lane n) (sn-up n 'helper 'branch))
(define (timeline--within n)
  (filter (lambda (x) (or (sn-is? x 'helper 'branch) (session--prompt? x))) (if (sn-parent n) (sn-path (sn-parent n)) '())))

;; What the layout needs of the session: every row in order of time, those of the nodes by key, the slow steps, and until when.
(define-record-type <timeline> (timeline--make rows by-node slow now longest) timeline?
  (rows timeline-rows) (by-node timeline-by-node) (slow timeline-slow) (now timeline-now) (longest timeline-longest))
(define (timeline--of s) (or (ss-local s 'timeline) (let ((t (timeline--read))) (ss-local! s 'timeline t) t)))

(define (timeline--read)
  (let ((now (* 1000 (current-time))) (rows '()) (by-node (make-string-hash-table)))
    (define (add! type n before start end parts)
      (let ((row (timeline--row type (if (eq? type 'back) (string-append "back:" (sn-key n)) (sn-key n)) (if (eq? type 'back) (sn-parent n) n)
                                (timeline--lane n) (timeline--within n) before start end parts)))
        (unless (eq? type 'back) (hash-table-set! by-node (sn-key n) row))
        (set! rows (cons row rows))))
    (define (end-of n) (if (sn-running? n) now (+ (sn-start n) (or (agent-entry-took (sn-row n)) 0))))
    ;; The rows of NODES, one after the other in one lane from BEFORE on; gives when they end and the parts of that time.
    (define (read-lane nodes before)
      (let loop ((nodes nodes) (before before) (parts '()))
        (if (null? nodes) (cons before parts)
            (let* ((n (car nodes)) (next (find (lambda (x) (not (sn-is? x 'branch))) (cdr nodes))) (start (sn-start n)))
              (case (sn-kind n)
                ((turn branch)
                 (let ((in (read-lane (sn-children n) start)))
                   (add! (sn-kind n) n start start (car in) (cdr in))
                   (if (sn-is? n 'branch) (loop (cdr nodes) before parts) (loop (cdr nodes) (car in) (append parts (cdr in))))))
                ((step)
                 (let* ((calls (sn-calls n)) (until (lambda (c) (if next (min (end-of c) (sn-start next)) (end-of c))))   ; what runs on in the background holds nobody up
                        (end (apply max start (map until calls)))
                        (own (cons (list timeline--thinking before (apply min (if (null? calls) (list start) (map sn-start calls))))
                                   (map (lambda (c) (list (timeline--kind c) (sn-start c) (until c))) calls))))
                   (add! 'step n before start end own)
                   (for-each read-helper (sn-helpers n))
                   (loop (cdr nodes) end (append parts own))))
                (else
                 (let ((own (list (list timeline--waiting before start))))
                   (add! 'note n before start start own)
                   (loop (cdr nodes) start (append parts own)))))))))
    (define (read-helper n)
      (let ((in (read-lane (sn-children n) (sn-start n))) (end (end-of n)))
        (add! 'helper n (sn-start n) (sn-start n) end (cdr in))
        (add! 'back n (sn-start n) end end '())))
    ;; Where nothing ran for a minute.
    (define (quiet rows)
      (let loop ((rows rows) (until #f) (out '()))
        (cond ((null? rows) out)
              ((tr-is? (car rows) 'turn 'helper)
               (let ((start (tr-start (car rows))))
                 (loop (cdr rows) (max (or until 0) (tr-end (car rows)))
                       (if (and until (> (- start until) 60000))
                           (cons (timeline--row 'quiet (string-append "quiet:" (tr-key (car rows))) #f #f '() until until start '()) out) out))))
              (else (loop (cdr rows) until out)))))
    (define (in-time rows) (sort rows (lambda (a b) (or (< (tr-start a) (tr-start b)) (and (= (tr-start a) (tr-start b)) (tr-node a) (or (not (tr-node b)) (< (sn-index (tr-node a)) (sn-index (tr-node b)))))))))
    (read-lane (sn-children session--main) (sn-start session--main))
    (let* ((rows (in-time rows)) (steps (filter (lambda (r) (tr-is? r 'step)) rows))
           (by-length (sort (map tr-took steps) >)) (limit (list-ref by-length (quotient (length steps) 10))))
      (timeline--make (in-time (append (quiet rows) rows)) by-node (filter (lambda (r) (>= (tr-took r) limit)) steps) now
                      (apply max (map (lambda (r) (apply max (map (lambda (x) (- (tr-end x) (tr-start (if (tr-is? x 'branch) x r)))) (cons r (timeline--beside by-node r)))))
                                      (filter tr-prompt? rows)))))))
;; The rows of the helpers and forks in prompt R.
(define (timeline--beside by-node r)
  (let ((out '())) (sn-walk (lambda (n) (when (sn-is? n 'helper 'branch) (set! out (cons (hash-table-ref/default by-node (sn-key n) #f) out)))) (tr-node r)) (reverse out)))

;;;; Bars
;; A step's or call's: as long as the logarithm of its time, up to an hour, so that seconds and half hours are both seen.
(define (timeline--log ms most) (min most (/ (* most (log (+ 1 (/ ms 1000)))) (log 3601))))
(define (timeline--glyph kind) (cond ((= kind timeline--thinking) #\▁) ((= kind timeline--waiting) #\░) (else #\▆)))
(define (timeline--cells kind n) (cons (make-string n (timeline--glyph kind)) (timeline--face kind)))
(define (timeline--fill pieces width) (append pieces (list (make-string (max 0 (- width (pieces-width pieces))) #\space))))
(define (timeline--bar parts took width running?)
  (let* ((sums (filter-map (lambda (kind) (let ((sum (apply + (map (lambda (p) (if (= (car p) kind) (- (caddr p) (cadr p)) 0)) parts)))) (and (assv kind parts) (cons kind sum)))) (list 4 5 1 2 3)))
         (all (max 1 (apply + (map cdr sums)))) (cells (timeline--log took (- width 1))))
    (let loop ((sums sums) (left (- width 1)) (out '()))
      (if (null? sums) (timeline--fill (reverse (if running? (cons (cons "▶" (timeline--face timeline--running)) out) out)) width)
          (let ((n (min left (max 1 (inexact->exact (round (/ (* cells (cdar sums)) all))))))) (loop (cdr sums) (- left n) (cons (timeline--cells (caar sums) n) out)))))))
;; The marks of that scale.
(define (timeline--log-ruler width)
  (timeline--ruler width (map (lambda (m) (cons (timeline--log (* 1000 (car m)) (- width 1)) (cdr m))) (if (< width 12) '((1 . "1s") (60 . "1m") (3600 . "1h")) '((1 . "1s") (10 . "10s") (60 . "1m") (600 . "10m") (3600 . "1h"))))))
(define (timeline--ruler width marks)
  (let loop ((marks marks) (line ""))
    (if (null? marks) (dim (string-pad-right line width))
        (let ((at (max (string-length line) (min (- width (string-length (cdar marks))) (inexact->exact (floor (caar marks)))))))
          (loop (cdr marks) (string-append (string-pad-right line at) (cdar marks)))))))

;; A prompt's strip: its time from left to right, a cell for each SCALE milliseconds. What ran most in a cell colours it; how
;; much of the cell it ran is the height; a low line is thinking. Edits take no time, so among short calls they come first.
(define (timeline--strip parts from scale failures)
  (let* ((end (apply max from (map caddr parts))) (n (max 1 (inexact->exact (ceiling (/ (- end from) scale))))) (cells (list->vector (map (lambda (i) (make-vector 6 0)) (iota n)))))
    (define (cell-of ms) (min (- n 1) (max 0 (inexact->exact (floor (/ (- ms from) scale))))))
    (define failed (map (lambda (c) (cell-of (sn-start c))) failures))
    (define (piece i)
      (let* ((cell (vector-ref cells i)) (tools (list 1 2 3)) (time (lambda (k) (vector-ref cell k))) (ran (apply + (map time tools))) (share (/ ran scale)))
        (cond ((memv i failed) (cons "✗" 'session-bad))
              ((> (time timeline--waiting) (/ scale 2)) (cons "░" (timeline--face timeline--waiting)))
              ((= ran 0) (cons "▁" (timeline--face timeline--thinking)))
              (else (cons (string (string-ref "▂▃▄▅▆▇" (min 5 (inexact->exact (floor (* 6 share)))))) (timeline--face (if (and (< share 0.25) (> (time timeline--editing) 0)) timeline--editing (car (sort tools (lambda (a b) (> (time a) (time b))))))))))))
    (for-each (lambda (p)
                (do ((i (cell-of (cadr p)) (+ i 1))) ((> i (cell-of (caddr p))))
                  (let ((cell (vector-ref cells i)) (ran (- (min (caddr p) (+ from (* scale (+ i 1)))) (max (cadr p) (+ from (* scale i))))))
                    (vector-set! cell (car p) (+ (vector-ref cell (car p)) (max 0 ran))))))
              parts)
    (map piece (iota n))))

;;;; Words
(define (timeline--label c)                ; a call in a few words
  (cond ((string=? (sn-tool c) "Bash") (string-append "$ " (agent-tree--one-line (sn-text c)))) (else (string-append (sn-tool c) " " (agent-tree--one-line (sn-text c))))))
(define (timeline--base c) (let ((text (agent-tree--one-line (sn-text c)))) (cond ((string-search-backward "/" text (string-length text)) => (lambda (i) (substring text i (string-length text)))) (else text))))
;; "Read world.ts, boat.ts · $ git log", what failed first; helpers have lines of their own.
(define (timeline--did calls)
  (let loop ((calls (filter (lambda (c) (not (string=? (sn-does c) "helper"))) (append (filter sn-failed? calls) (remove sn-failed? calls)))) (tool #f) (last "") (out '()))
    (if (null? calls) (reverse out)
        (let* ((c (car calls)) (same? (and (equal? tool (sn-tool c)) (not (string=? tool "Bash")))) (file? (member (sn-does c) '("read" "edit")))
               (text (cond (same? (timeline--base c)) ((and file? (not (string=? (sn-tool c) "Bash"))) (string-append (sn-tool c) " " (timeline--base c))) (else (timeline--label c)))))
          (loop (cdr calls) (and (not (sn-failed? c)) (sn-tool c)) (timeline--base c)
                (if (and same? (string=? last text)) out (cons (if (sn-failed? c) (cons (string-append "✗ " text) 'session-bad) (cons text 'session-out)) (if (null? out) out (cons (dim (if same? ", " " · ")) out)))))))))
(define (timeline--clip pieces width)
  (let loop ((ps pieces) (left width) (out '()))
    (if (null? ps) (reverse out)
        (let* ((p (car ps)) (text (if (pair? p) (car p) p)) (n (string-length text)) (as (lambda (t) (if (pair? p) (cons t (cdr p)) t))))
          (cond ((and (<= n left) (or (< n left) (null? (cdr ps)))) (loop (cdr ps) (- left n) (cons p out)))
                (else (reverse (cons (as (cut (string-append text (if (null? (cdr ps)) "" " ")) (max 1 left))) out))))))))
;; TEXT in at most MOST lines of WIDTH.
(define (timeline--clamp text width most face)
  (let* ((lines (flow width '() text face #t)) (n (length lines)))
    (if (<= n most) lines
        (append (take lines (- most 1)) (list (list (let ((l (string-append (plain-line (list-ref lines (- most 1))) " …"))) (if face (cons (cut l width) face) (cut l width)))))))))
(define (plain-line pieces) (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) pieces)))
;; The lines of an entry stay as they are for the same KEY, SPACE, fold and hour shown; to make them anew at each key would be slow.
(define (timeline--kept s key space open? when make)
  (let ((table (or (ss-local s 'lines) (let ((new (make-string-hash-table))) (ss-local! s 'lines new) new))) (id (format #f "~a ~a ~a ~a" key space open? when)))
    (or (hash-table-ref/default table id #f) (let ((lines (make))) (hash-table-set! table id lines) lines))))

;;;; Layout
;; The columns to the right of the lanes: when, how long, the bar, then the words. On a phone the bar and the words.
(define (timeline--narrow? width) (< width 70))
(define (timeline--bar-width width) (cond ((timeline--narrow? width) 9) ((< width 120) 17) (else 23)))
(define (timeline--strip-width width) (if (>= width 120) (quotient width 2) (- width 12)))
(define (timeline--scale t strip-width) (/ (timeline-longest t) strip-width))

;; LINES of words beside LEAD, and under it where there is more than one.
(define (timeline--beside-lead lead lines)
  (let ((under (list (make-string (pieces-width lead) #\space)))) (cons (append lead (car lines)) (map (lambda (l) (append under l)) (cdr lines)))))
(define (timeline--lead t width when took slow? bar)
  (if (timeline--narrow? width) (list bar " ")
      (list (dim (string-pad-right when 6)) (let ((text (string-pad-left (if (< took 1000) "" (span took)) 6))) (if slow? text (dim text))) "  " bar " ")))
(define (timeline--with-bar t width when r)
  (let ((lead (timeline--lead t width when (tr-took r) (memq r (timeline-slow t)) #f)) (bar (timeline--bar (tr-parts r) (tr-took r) (timeline--bar-width width) (= (tr-end r) (timeline-now t)))))
    (append-map (lambda (p) (if p (list p) bar)) lead)))

(define (timeline--prompt-open t width r)
  (let* ((n (tr-node r)) (took (tr-took r)) (failed (timeline--failed n)))
    (if (timeline--narrow? width)
        (cons (append (list (timeline--log-ruler 9) " " (dim (string-append (clock (tr-start r)) "  " (span took)))) failed) (flow width '() (sn-text n) 'session-you #f))
        (let ((lead (timeline--lead t width (clock (tr-start r)) took #f (timeline--log-ruler (timeline--bar-width width)))))
          (timeline--beside-lead lead (flow (min 100 (- width (pieces-width lead))) '() (sn-text n) 'session-you #f failed))))))
(define (timeline--failed n) (if (> (sn-errors n) 0) (list (cons (format #f "  ✗ ~a" (sn-errors n)) 'session-bad)) '()))

;; A prompt that is closed: its strip, and under it, on the same scale, those of its helpers and of what was left at a fork.
;; Where there is room the strips have a column of their own beside the words. STRIP-WIDTH is that of the longest.
(define (timeline--prompt-closed t width strip-width r)
  (let* ((n (tr-node r)) (from (tr-start r)) (scale (timeline--scale t strip-width)) (two? (> (- width strip-width) 40))
         (failed (timeline--failed n)) (took (span (tr-took r)))
         (left (and two? (- width strip-width 2))) (lead (list (dim (if two? (string-append (clock from) (string-pad-left took 7) "  ") (string-append (clock from) " ")))))
         (strip (timeline--strip (tr-parts r) from scale (filter sn-failed? (sn-calls n)))) (title (lambda (room) (timeline--clamp (first-line (sn-text n)) room 2 'session-you)))
         (under (append-map (lambda (x) (timeline--strip-beside x from scale width left (pieces-width lead))) (timeline--beside (timeline-by-node t) r))))
    (if two?
        (let ((lines (timeline--beside-lead lead (title (- left (pieces-width lead) (pieces-width failed))))))
          (append (list (append (timeline--fill (append (car lines) failed) (+ left 2)) strip)) (cdr lines) under))
        (let ((lines (title (- width 6)))) (append (timeline--beside-lead lead lines) (list (append strip (list "  " (dim took)) failed)) under)))))
;; The strip of X, a helper or a fork, in a prompt that began at FROM, with its name. A fork counts from its own start.
(define (timeline--strip-beside x from scale width left indent)
  (let* ((n (tr-node x)) (fork? (tr-is? x 'branch)) (offset (if fork? 0 (inexact->exact (floor (/ (- (tr-start x) from) scale)))))
         (failed (filter sn-failed? (append-map (lambda (c) (if (sn-is? c 'turn) (sn-calls c) '())) (sn-children n))))
         (strip (cons (make-string offset #\space) (timeline--strip (tr-parts x) (tr-start x) scale failed))) (took (string-append "  " (span (tr-took x)) (if (sn-running? n) " ▶" "")))
         (says (lambda (room) (list (cons (cut (if fork? "left at the fork" (agent-tree--one-line (sn-text n))) (- room (string-length took))) (if fork? 'session-fork 'session-helper)) (dim took))))
         (after (- width (pieces-width strip) 2)))
    (cond (left (list (append (timeline--fill (cons (make-string indent #\space) (says (- left indent))) (+ left 2)) strip)))
          ((>= after 24) (list (append strip (list "  ") (says after))))
          (else (list (says width) strip)))))

(define (timeline--step t width when r open?)
  (let* ((n (tr-node r)) (calls (sn-calls n)) (did (timeline--did calls)) (text (sn-text n)) (says? (not (string=? text "")))
         (shown (if (and open? (pair? calls)) (timeline--row 'step #f n #f '() (tr-before r) (tr-start r) (caddar (tr-parts r)) (list (car (tr-parts r)))) r))
         (lead (timeline--with-bar t width when shown)) (room (- width (pieces-width lead))))
    (timeline--beside-lead lead
      (cond ((and open? says?) (flow (min 100 room) '() text #f #f))
            (open? (list (list (dim (count-of (length calls) "call" "calls")))))
            ((timeline--narrow? width)
             (if says? (append (timeline--clamp (first-line text) room 2 #f) (let ((bad (filter sn-failed? calls))) (if (null? bad) '() (list (timeline--clip (timeline--did bad) room)))))
                 (list (timeline--clip did room))))
            (says? (let* ((said (cut (first-line text) (if (null? did) room (max 40 (- room 34))))) (left (- room (string-length said) 3)))
                     (list (cons said (if (or (null? did) (< left 8)) '() (cons "   " (timeline--clip did left)))))))
            ((null? did) (list (list (dim (string-append "starts " (count-of (length calls) "helper" "helpers"))))))
            (else (list (timeline--clip did room)))))))
(define (timeline--call t width n open?)
  (let* ((row (timeline--row 'call #f n #f '() (sn-start n) (sn-start n) (timeline--call-end t n) (list (list (timeline--kind n) 0 1))))
         (lead (append (timeline--with-bar t width "" row) '("  "))) (indent (pieces-width lead)) (room (- width indent))
         (label (list (timeline--clip (list (if (sn-failed? n) (cons (string-append "✗ " (timeline--label n)) 'session-bad) (timeline--label n))) room))))
    (timeline--beside-lead lead
      (if open?
          (append (cond ((string=? (sn-tool n) "Bash") (call-input-lines n room 0 12)) ((string=? (sn-does n) "edit") (append label (call-input-lines n room 0 12))) (else label))
                  (excerpt room 0 (sn-output n) (if (sn-failed? n) 'session-bad 'session-out) 12))
          label))))
(define (timeline--call-end t n) (if (sn-running? n) (timeline-now t) (+ (sn-start n) (or (agent-entry-took (sn-row n)) 0))))

;; Something said in a lane that is no step: a note, or the task of a helper, which takes as long as the lane. All of it when open.
(define (timeline--words t width when r open? face)
  (let* ((lead (if (tr-is? r 'turn) (timeline--lead t width when 0 #f (make-string (timeline--bar-width width) #\space)) (timeline--with-bar t width when r))) (room (- width (pieces-width lead))) (text (sn-text (tr-node r))))
    (timeline--beside-lead lead (if open? (flow (min 100 room) '() text face #f) (timeline--clamp (first-line text) room 1 face)))))
;; Where a lane begins or its result comes back.
(define (timeline--turning t width when r open?)
  (let* ((n (tr-node r)) (took (tr-took r)) (says (case (tr-type r) ((helper) (sn-text n)) ((branch) (if open? "left at the fork" (string-append "left at the fork: " (first-line (sn-text n))))) (else (string-append (sn-text (tr-lane r)) (if (sn-running? (tr-lane r)) ": still at work" ": came back"))))))
    (let ((lead (if (tr-is? r 'back) (timeline--lead t width when 0 #f (make-string (timeline--bar-width width) #\space)) (timeline--with-bar t width when r)))
          (tail (if (and (timeline--narrow? width) (not (tr-is? r 'back))) (string-append "  " (span took)) "")))
      (append lead (list (cons (cut (agent-tree--one-line says) (- width (pieces-width lead) (string-length tail))) (if (tr-is? r 'branch) 'session-fork 'session-helper)) (dim tail))))))

;; What the bars mean, and the ruler over the strips, which are STRIP wide.
(define (timeline--legend t width #!optional strip)
  (let* ((face timeline--face) (what (list (cons "▆ " (face 1)) "reading  " (cons "▆ " (face 2)) "editing  " (cons "▆ " (face 3)) "running  " (cons "▁ " (face 4)) "thinking  " (cons "░ " (face 5)) "helpers  " (cons "✗ " 'session-bad) "failed"))
         (strip (if (default-object? strip) (timeline--strip-width width) strip)) (beside (- width strip)) (scale (timeline--scale t strip)) (step (find (lambda (m) (> (/ (* m 60000) scale) 7)) '(1 2 5 10 15 30 60 120 240)))
         (marks (let loop ((m 0) (out '())) (if (> (+ 4 (/ (* m 60000) scale)) strip) (reverse out) (loop (+ m step) (cons (cons (/ (* m 60000) scale) (if (= m 0) "0" (span (* m 60000)))) out)))))
         (ruler (timeline--ruler strip marks)) (over (list (make-string (if (> beside 40) beside 0) #\space) ruler)))      ; where the strips stand beside the words, else under them
    (cond ((< (pieces-width what) (- beside 2)) (list (append (timeline--fill what beside) (list ruler))))
          ((>= width (pieces-width what)) (list what over))
          (else (list (take what 6) (drop what 6) over)))))

;; The task of a helper, and the call that started it, fold only their own words: what is in the helper is seen without
;; them. So a search for that does not open them.
(define (timeline--words-key n) (string-append "words:" (sn-key n)))

;;; The lanes: (NODE FIRST LAST COLUMN) for each that is seen, from which row to which.
(define (timeline--lanes rows)
  (let ((seen '()))
    (for-each (lambda (r i) (when (tr-lane r) (let ((l (assq (tr-lane r) seen))) (if l (set-car! (cddr l) i) (set! seen (cons (list (tr-lane r) i i #f) seen)))))) rows (iota (length rows)))
    (let loop ((ls (reverse seen)) (out '()))
      (if (null? ls) out
          (let* ((l (car ls)) (beside (filter-map (lambda (o) (and (>= (caddr o) (cadr l)) (cadddr o))) out)))
            (set-car! (cdddr l) (let free ((c 1)) (if (memv c beside) (free (+ c 1)) c)))
            (loop (cdr ls) (cons l out)))))))
(define (timeline--column lanes lane) (let ((l (and lane (assq lane lanes)))) (if l (cadddr l) 0)))
;; What stands left of a line of row I, which is in LANE; MARK is its sign there, #f under its first line.
(define (timeline--gutter lanes i r mark columns step)
  (let* ((own (timeline--column lanes (tr-lane r))) (turning? (and mark (tr-is? r 'helper 'branch 'back))) (from (if turning? (timeline--column lanes (timeline--lane (sn-parent (tr-lane r)))) own))
         (here (filter-map (lambda (l) (and (<= (cadr l) i (caddr l)) (cadddr l))) lanes)))
    (append-map
     (lambda (c)
       (let ((line? (or (= c 0) (memv c here))) (across? (and turning? (<= from c) (< c own))))
         (list (cond ((and mark (= c own)) (cons mark (cond ((sn-is? (tr-lane r) 'helper) 'session-helper) ((tr-lane r) 'session-fork) (else 'session-agent))))
                     ((and (tr-is? r 'back) (= c own)) " ")
                     ((and turning? (= c from)) (dim "├"))
                     (across? (dim (if line? "┼" "─")))
                     ((and (= c 0) (tr-is? r 'quiet)) (dim "┊"))
                     (line? (dim "│")) (else " "))
               (cond ((= step 1) "") (across? (dim "─")) (else " ")))))
     (iota columns))))

(define (timeline--shown-rows s t)
  (let* ((target (ss-local s 'target)) (known '()))
    (define (open? n)
      (let ((k (assq n known))) (if k (cdr k) (let ((o (ss-open? s n (not (sn-is? n 'turn))))) (set! known (cons (cons n o) known)) o))))
    (when (and target (ss-local s 'only) (not (eq? (timeline--lane target) (car (ss-local s 'only))))) (ss-local! s 'only #f))
    (let ((only (ss-local s 'only)))
      (timeline--join-quiet (filter (lambda (r) (and (every open? (tr-within r)) (or (not only) (tr-prompt? r) (tr-is? r 'quiet) (eq? (tr-lane r) (car only))))) (timeline-rows t))))))
;; What ran between two quiet times may be folded away; then they are one.
(define (timeline--join-quiet rows)
  (cond ((or (null? rows) (null? (cdr rows))) rows)
        ((and (tr-is? (car rows) 'quiet) (tr-is? (cadr rows) 'quiet))
         (timeline--join-quiet (cons (timeline--row 'quiet (tr-key (car rows)) #f #f '() (tr-before (car rows)) (tr-start (car rows)) (tr-end (cadr rows)) '()) (cddr rows))))
        (else (cons (car rows) (timeline--join-quiet (cdr rows))))))
(define (timeline--layout s width)
  (let* ((t (timeline--of s)) (strip-width (timeline--strip-width (- width 2))) (rows (timeline--shown-rows s t)) (lanes (timeline--lanes rows)) (step (if (timeline--narrow? width) 1 2)) (when-last ""))
    (define (columns-from rows i)                       ; how many lanes there are from this prompt to the next
      (let ((end (let loop ((rs (cdr rows)) (j (+ i 1))) (if (or (null? rs) (tr-prompt? (car rs))) j (loop (cdr rs) (+ j 1))))))
        (+ 1 (apply max 0 (filter-map (lambda (l) (and (< (cadr l) end) (>= (caddr l) i) (cadddr l))) lanes)))))
    (define (items-of r i columns)
      (let* ((n (tr-node r)) (space (cons width columns)) (width (- width (* step columns) (- 2 step))) (now (clock (tr-start r))) (when (if (string=? now when-last) "" now)))
        (define (left mark) (append (timeline--gutter lanes i r mark columns step) (if (= step 1) '(" ") '())))
        (define under (left #f))
        (define (beside first lines) (cons (append first (car lines)) (map (lambda (l) (append under l)) (cdr lines))))
        (define (item depth open? mark make #!optional key)
          (session-item (if (default-object? key) (tr-key r) key) depth n (case open? ((#t) 'open) ((#f) 'closed) (else #f)) (beside (left mark) (timeline--kept s (tr-key r) space open? when make))))
        (define (call c first)
          (let* ((key (if (null? (sn-children c)) (sn-key c) (timeline--words-key c))) (open? (ss-open? s key #f)))
            (session-item key 2 c (if open? 'open 'closed) (beside first (timeline--kept s key space open? "" (lambda () (timeline--call t width c open?)))))))
        (set! when-last now)
        (case (tr-type r)
          ((quiet) (list (session-item (tr-key r) 1 #f #f (beside under (list (list (dim (string-append now (string-pad-left (span (tr-took r)) 7) "  nothing"))))))))
          ((helper branch) (list (item 1 (ss-open? s n #t) "╮" (lambda () (list (timeline--turning t width when r (ss-open? s n #t)))))))
          ((back) (list (item 1 'never (if (sn-running? (tr-lane r)) "▼" "╯") (lambda () (list (timeline--turning t width when r #f))))))
          ((turn)
           (let* ((yours? (not (sn-is? (tr-lane r) 'helper))) (key (if yours? (tr-key r) (timeline--words-key n))) (open? (ss-open? s (if yours? n key) (and yours? (tr-lane r) #t))))
             (list (item (if (tr-lane r) 1 0) open? (if open? "▾" "▸")
                         (lambda () (cond ((tr-lane r) (timeline--words t width when r open? (if yours? 'session-you 'session-out)))
                                          (open? (timeline--prompt-open t width r))
                                          (else (timeline--prompt-closed t width strip-width r))))
                         key))))
          ((step)
           (let ((open? (ss-open? s n #f)) (first (left "·")))
             (cons (item 1 open? (if open? "○" "●") (lambda () (timeline--step t width when r open?)))
                   (if open? (map (lambda (c) (call c first)) (sn-children n)) '()))))
          (else (let ((open? (ss-open? s n #f))) (list (item 1 open? "◦" (lambda () (timeline--words t width when r open? 'dired-dim)))))))))
    (cons (session-item "legend" 0 #f #f (map (lambda (l) (cons "  " l)) (timeline--legend t (- width 2))))
          (let loop ((rs rows) (i 0) (columns 1) (out '()))
            (if (null? rs) (apply append (reverse out))
                (let ((columns (if (tr-prompt? (car rs)) (columns-from rs i) columns))) (loop (cdr rs) (+ i 1) columns (cons (items-of (car rs) i columns) out))))))))

(define-session-view! 5 'timeline "Time line" "What happened when, how long it took, and what ran at the same time: a lane for each agent."
  "]s [s slow ones · % other end of a lane · o this lane only" timeline--layout '((levels . ("Only the prompts" "What each agent did, by its time" "Every call"))))

;;;; Its own keys
(define (timeline--next-slow by)
  (let* ((s (session-here)) (t (timeline--of s)) (n (ss-node-at s)) (at (if n (sn-start (or (sn-up n 'step 'turn 'helper 'note 'branch) n)) 0))
         (r (if (> by 0) (find (lambda (r) (> (tr-start r) at)) (timeline-slow t)) (find (lambda (r) (< (tr-start r) at)) (reverse (timeline-slow t))))))
    (unless r (user-error (if (> by 0) "Nothing slow after this" "Nothing slow before this")))
    (ss-reveal! s (tr-node r) #t)))
(define-command (timeline-next-slow) "The next step that is among the slowest tenth (]s)." (interactive) (timeline--next-slow 1))
(define-command (timeline-previous-slow) "The previous step that is among the slowest tenth ([s)." (interactive) (timeline--next-slow -1))
;; The items of the lane that item I is in: of a helper or a fork, or the main agent's in this prompt.
(define (timeline--same-lane s i)
  (define (lane-of i) (if (string-prefix? "back:" (si-key i)) (car (sn-helpers (si-node i))) (timeline--lane (si-node i))))
  (define (prompt-of i) (find session--prompt? (sn-path (si-node i))))
  (filter (lambda (x) (and (si-node x) (eq? (lane-of x) (lane-of i)) (eq? (prompt-of x) (prompt-of i)))) (ss-items s)))
(define-command (timeline-other-end)
  "From anywhere in a lane to its end, and from there to where it begins (%); in the main lane, of this prompt."
  (interactive)
  (let* ((s (session-here)) (i (session--item)) (all (if (si-node i) (timeline--same-lane s i) (user-error "No lane here"))))
    (session--go (if (eq? i (last all)) (car all) (last all)))))
(define-command (timeline-only-lane)
  "Show only the lane at point, and with the same key all of them again (o)."
  (interactive)
  (let* ((s (session-here)) (i (session--item)) (n (session--node-here)) (lane (timeline--lane (if (string-prefix? "back:" (si-key i)) (car (sn-helpers n)) n))))
    (session--settle! s)
    (ss-local! s 'only (if (ss-local s 'only) #f (list lane)))
    (ss-render! s n)
    (message (cond ((not (ss-local s 'only)) "All lanes") ((not lane) "Only the main agent; o shows all lanes") (else (string-append "Only “" (cut (agent-tree--one-line (sn-text lane)) 60) "”; o shows all lanes")))))
  #f)
(for-each (lambda (k) (evil-define-key 'normal 'session-timeline-mode (car k) (cadr k)) (set-command-cooperative! (cadr k)) (put (cadr k) 'evil-repeat 'abort))
          '(("] s" timeline-next-slow) ("[ s" timeline-previous-slow) ("%" timeline-other-end) ("o" timeline-only-lane)))
