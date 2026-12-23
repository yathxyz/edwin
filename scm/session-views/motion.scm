;;; 8, Motion: signs that move while something works, made of characters and faces. One screen of them, each on rows of the
;;; session, for the owner to keep or drop. The work is played here; the signs only read it, so they fit real work as well.
;;;
;;; To put one on a row of any view: (motion-put! START END (motion-breath WORK)), after the text is drawn. START to END has
;;; as many characters as the sign, WORK answers work-state, work-since and work-output. (motion-refresh!) when it changed.

;;;; Work: what a sign may know of an agent or a command
;; STATE is think, run, ask (waits for the owner), wait (in a queue), fail or done; SINCE the beat it began, twelve a second.
;; LOG are the states before, (SINCE . STATE), newest first. MEMO is for the one sign that shows it.
(define-record-type <work> (work--make text state log until script seed held memo) work?
  (text work-text) (state work-state work-state!) (log work-log work-log!) (until work-until work-until!) (script work-script work-script!)
  (seed work-seed) (held work-held work-held!) (memo work-memo work-memo!))
(define (work-since w) (caar (work-log w)))
(define (work-age w beat) (max 0 (- beat (work-since w))))
(define (work-busy? w) (and (memq (work-state w) '(think run)) #t))
(define motion-states '(think run ask wait fail done))
(define (motion--chance seed n) (let ((x (* 43758.5453 (sin (+ (* seed 12.9898) (* n 78.233)))))) (- x (floor x))))
(define (motion--ease x) (/ (- 1 (cos (* 3.14159265 x))) 2))        ; 0 to 1, slow at both ends
;; Output comes in bursts with pauses between them: 0, nothing now, to 1. Zero in any state that does not work.
(define (work-output w beat)
  (let* ((then (find (lambda (e) (<= (car e) beat)) (work-log w))) (state (and then (cdr then))))
    (if (not (memq state '(think run))) 0
        (let* ((n (floor (/ beat 8))) (into (motion--ease (/ (- beat (* 8 n)) 8)))
               (v (+ (* (- 1 into) (motion--chance (work-seed w) n)) (* into (motion--chance (work-seed w) (+ n 1))))))
          (* (if (eq? state 'think) .55 1) (max 0 (/ (- v .28) .72)))))))
(define (work-enter! w state beat)
  (work-state! w state)
  (work-log! w (cons (cons beat state) (let ((log (work-log w))) (if (> (length log) 12) (take log 12) log)))))

;;;; Pieces
(define motion--faces
  (map (lambda (hue) (cons hue (list->vector (map (lambda (n) (string->symbol (format #f "motion-~a-~a" hue n))) '(1 2 3 4 5))))) '(ink think run ask fail done sea)))
;; The face of HUE at STRENGTH: 1 is nearly the background, 5 the colour itself.
(define (shade hue strength) (vector-ref (cdr (assq hue motion--faces)) (- (max 1 (min 5 (round strength))) 1)))
(define (ink text hue strength) (cons text (shade hue strength)))
(define (cells count make) (map make (iota count)))
(define (motion--hue w) (case (work-state w) ((think) 'think) ((run) 'run) ((ask) 'ask) ((fail) 'fail) ((done) 'done) (else 'ink)))
;; What a state looks like when it stands still: a sign of its own, whatever the colour.
(define (state-sign w)
  (case (work-state w) ((think) (ink "●" 'think 5)) ((run) (ink "◩" 'run 5)) ((ask) (ink "◆" 'ask 5)) ((wait) (ink "◌" 'ink 3)) ((fail) (ink "✗" 'fail 5)) (else (ink "✓" 'done 5))))
(define (state-word w) (case (work-state w) ((think) "thinks") ((run) "runs") ((ask) "asks you") ((wait) "in line") ((fail) "failed") (else "done")))
(define (at-rest . pieces) (cons #f pieces))
(define (padded pieces width) (append pieces (list (make-string (max 0 (- width (pieces-width pieces))) #\space))))
(define (glyph text k) (string (string-ref text k)))
(define (among text x) (glyph text (max 0 (min (- (string-length text) 1) (floor (* x (string-length text)))))))   ; X from 0 to 1
(define eighths " ▁▂▃▄▅▆▇█")

;;;; The signs. Each takes a work and gives a field: a procedure of the beat and whether motion is on, that answers
;;;; (NEXT . PIECES), NEXT the beats until its picture changes, or #f when it stands still.

;;; Breath: 1 cell
(define (motion-breath w)
  (lambda (beat on?)
    (let ((age (work-age w beat)))
      (case (and on? (work-state w))
        ((think) (let ((air (motion--ease (* 2 (/ (modulo beat 36) 36))))) (list 2 (ink (among "∙••●●" air) 'think (+ 3 (* 2 air))))))
        ((run) (list 3 (ink (glyph "◩◨◪◧" (modulo (quotient beat 3) 4)) 'run 5)))
        ((done) (if (< age 30) (list 3 (ink "✓" 'done (max 3 (- 5 (quotient age 12))))) (at-rest (ink "✓" 'done 3))))
        (else (at-rest (state-sign w)))))))

;;; Knock: 5 cells
(define (motion-knock w)
  (lambda (beat on?)
    (let* ((age (work-age w beat)) (t (modulo age 60)) (full (glyph "◇◈◆" (min 2 (quotient age 72)))))
      (define (shown left right) (list (ink left 'ask 3) (ink full 'ask 5) (ink right 'ask 3)))
      (cond ((not (eq? (work-state w) 'ask)) (at-rest "  " (let ((sign (state-sign w))) (if (work-busy? w) (ink "∙" 'ink 3) sign)) "  "))
            ((not on?) (apply at-rest (shown "‹ " " ›")))
            ((memv t '(0 1 5 6)) (cons 1 (shown " ‹" "› ")))
            ((memv t '(2 3 7 8 9)) (cons 1 (shown "‹ " " ›")))
            ((< t 10) (cons 1 (shown "  " "  ")))
            (else (cons (- 60 t) (shown "  " "  ")))))))

;;; Shuttle: 12 cells
;; The way grows with every piece of output, so it runs fast, slowly or not at all.
(define (motion-shuttle w)
  (define size 12)
  (lambda (beat on?)
    (let* ((memo (or (work-memo w) (cons beat 0))) (out (work-output w beat)) (way (+ (cdr memo) (if on? (* (- beat (car memo)) out) 0))) (tail (+ 1.5 (* 7 out))) (busy? (work-busy? w)) (line (if (eq? (work-state w) 'think) "╍" "━")))
      (work-memo! w (cons beat way))
      (cons (and busy? 2)
            (cells size (lambda (k)
                          (let ((behind (let ((d (- (floor way) k))) (modulo d size))))
                            (cond ((eq? (work-state w) 'ask) (if (< 4 k 7) (ink "◆" 'ask 5) (ink "─" 'ink 2)))
                                  ((eq? (work-state w) 'fail) (if (= behind 0) (ink "✗" 'fail 5) (ink "─" 'ink 2)))
                                  ((eq? (work-state w) 'done) (ink "━" 'done 3))
                                  ((eq? (work-state w) 'wait) (ink "╌" 'ink 2))
                                  ((= behind 0) (ink line (motion--hue w) 5))
                                  ((< behind tail) (ink line (motion--hue w) (- 5 (* 4 (/ behind tail)))))
                                  (else (ink "─" 'ink 2))))))))))

;;; Trace: 16 cells, two a second
(define (motion-trace w)
  (define size 16)
  (lambda (beat on?)
    (let ((now (* 6 (quotient beat 6))))
      (cons (and (or (work-busy? w) (< (work-age w beat) (* 6 size))) (- 6 (modulo beat 6)))
            (cells size (lambda (k)
                          (let* ((from (- now (* 6 (- size k 1)))) (began (find (lambda (e) (and (> (car e) (- from 6)) (<= (car e) from))) (work-log w)))
                                 (state (let ((e (find (lambda (e) (<= (car e) from)) (work-log w)))) (if e (cdr e) 'wait))) (age (/ (- size k) size)) (strength (- 5 (* 3 age))))
                            (cond ((and began (eq? state 'fail)) (ink "✗" 'fail 5))
                                  ((and began (eq? state 'ask)) (ink "◆" 'ask 5))
                                  ((and began (eq? state 'done)) (ink "✓" 'done 5))
                                  ((memq state '(think run)) (ink (glyph eighths (+ 1 (floor (* 7.99 (work-output w from))))) state strength))
                                  (else (ink "·" 'ink 2))))))))))

;;; Usual: 24 cells, the mark of the usual time on the 16th
(define motion-usual-time (* 18 12))
(define (motion-usual w)
  (define size 24) (define mark 16)
  (lambda (beat on?)
    (let* ((age (work-age w beat)) (over (- age motion-usual-time)) (state (work-state w))
           (halves (cond ((<= over 0) (floor (* 2 mark (/ age motion-usual-time)))) (else (min (* 2 size) (+ (* 2 mark) 2 (floor (* 14 (- 1 (exp (/ (- over) motion-usual-time)))))))))))
      (if (not (eq? state 'run))
          (apply at-rest (cells size (lambda (k) (cond ((= k 0) (state-sign w)) ((= k mark) (ink "╵" 'ink 2)) (else (ink (if (eq? state 'done) "━" "╌") (if (eq? state 'done) 'done 'ink) 2))))))
          (cons (if (<= over 0) 3 6)
                (cells size (lambda (k)
                              (cond ((= k mark) (if (> over 0) (ink "┿" 'ask 5) (ink "┼" 'ink 4)))
                                    ((< (+ 1 (* 2 k)) halves) (if (> k mark) (ink "╍" 'ask 5) (ink "━" 'run (if (and on? (= (- (quotient halves 2) k) (- 6 (modulo (quotient beat 3) 12)))) 3 5))))
                                    ((< (* 2 k) halves) (ink (if (> k mark) "╍" "╸") (if (> k mark) 'ask 'run) 5))
                                    (else (ink "─" 'ink 2))))))))))
(define (usual-note w)
  (lambda (beat on?)
    (let* ((age (work-age w beat)) (over (- age motion-usual-time)) (sec (lambda (beats) (number->string (quotient beats 12)))))
      (cons (- 12 (modulo age 12))
            (padded (if (eq? (work-state w) 'run)
                        (if (> over 0) (list (ink (string-append (sec over) " s over") 'ask 5)) (list (dim (string-append (sec age) " of ~" (sec motion-usual-time) " s"))))
                        (list (dim (state-word w))))
                    14)))))

;;; Glint: the text itself, no cells of its own
(define (motion-glint w text)
  (define size (string-length text))
  (lambda (beat on?)
    (if (not (work-busy? w))
        (at-rest (cons text (case (work-state w) ((ask) (shade 'ask 5)) ((fail) (shade 'fail 5)) ((wait) (shade 'ink 3)) ((done) (shade 'ink 4)) (else 'session-agent))))
        (let* ((memo (or (work-memo w) (cons beat 0))) (round-trip (+ size 26)) (way (+ (cdr memo) (if on? (* (- beat (car memo)) (+ .5 (* 2 (work-output w beat)))) 0))) (head (- (modulo (floor way) round-trip) 4)))
          (work-memo! w (cons beat way))
          (if (or (not on?) (< head -6) (> head (+ size 6))) (list 1 (cons text (shade 'ink 4)))
              (let ((from (max 0 (- head 6))) (to (min size (+ head 7))))
                (append (list 1 (cons (substring text 0 from) (shade 'ink 4)))
                        (map (lambda (k) (ink (glyph text k) (work-state w) (- 5.4 (* .35 (abs (- k head)))))) (iota (- to from) from))
                        (list (cons (substring text to size) (shade 'ink 4))))))))))

;; For the cell before it: the state's sign, which the light makes needless.
(define (glint-sign w) (lambda (beat on?) (at-rest (if (and on? (work-busy? w)) " " (state-sign w)))))

;;; Sap: light on the branches of helpers, from the one that gives output up to where they were started
;; Whether W gave a piece of output at BEAT.
(define (sap--drop? w beat) (and (= (modulo (+ beat (work-seed w)) 6) 0) (> (work-output w beat) .3)))
(define (sap--light works beat distance)      ; how strong it is DISTANCE beats from the works, each (EXTRA . WORK) with more way to go
  (apply max 0 (map (lambda (e) (let ((from (- beat distance (car e)))) (cond ((sap--drop? (cdr e) from) 5) ((sap--drop? (cdr e) (- from 1)) 4) ((sap--drop? (cdr e) (- from 2)) 3) (else 0)))) works)))
(define (motion-sap w below last?)            ; BELOW: (EXTRA . WORK) for the helpers further down
  (lambda (beat on?)
    (define (part ch bold distance works)
      (let ((light (if on? (sap--light works beat distance) 0))) (if (> light 0) (ink bold 'run light) (ink ch 'ink 2))))
    (cons (and (any work-busy? (cons w (map cdr below))) 2)
          (list (part (if last? "╰" "├") (if last? "╰" "┣") 3 (cons (cons 0 w) below)) (part "─" "━" 2 (list (cons 0 w))) (part "─" "━" 1 (list (cons 0 w))) " " (state-sign w)))))
(define (sap-root works)
  (lambda (beat on?) (let ((light (if on? (sap--light works beat 4) 0))) (cons (and (any (lambda (e) (work-busy? (cdr e))) works) 2) (list (if (> light 0) (ink "●" 'run light) (ink "●" 'ink 3)))))))

;;; Dusk: a line of light when it is over, then the row grows quiet as it grows old
(define (motion-dusk w text) (dusk--field w text (lambda (strength edge?) (if edge? (shade 'done 5) (shade 'ink strength)))))
(define dusk--ages '(4 10 20 40))        ; seconds until it is one shade quieter
(define (dusk--field w text face)
  (define size (string-length text))
  (lambda (beat on?)
    (let* ((age (work-age w beat)) (over? (eq? (work-state w) 'done)) (strength (- 5 (min 2 (count (lambda (s) (> age (* 12 s))) dusk--ages))))
           (edge (* (+ size 6) (motion--ease (/ (min age 14) 14)))))
      (cond ((not over?) (at-rest (cons text (if (eq? (work-state w) 'wait) (shade 'ink 3) 'session-agent))))
            ((and on? (< age 14)) (cons 1 (cells size (lambda (k) (cons (glyph text k) (face 5 (< -7 (- k edge) 0)))))))
            (else (cons (and (< age (* 12 40)) 12) (list (cons text (face strength #f)))))))))
(define (dusk-sign w)
  (lambda (beat on?)
    (let ((minutes (quotient (work-age w beat) 12)))
      (if (eq? (work-state w) 'done) (list (and (< minutes 41) 12) (cond ((< minutes 5) (ink "✓" 'done 5)) ((< minutes 20) (ink "✓" 'done 3)) (else (ink "·" 'ink 3)))) (at-rest (state-sign w))))))

;;; Ink: the last line it said; new words are wet
(define (motion-ink w lines size)
  (define (line n) (let ((text (cut (list-ref lines (modulo n (length lines))) size))) (string-append text (make-string (- size (string-length text)) #\space))))
  (lambda (beat on?)
    (when (and (work-busy? w) (> (- beat (if (work-memo w) (cdr (work-memo w)) -1000)) 60) (> (work-output w beat) .1))
      (work-memo! w (cons (if (work-memo w) (+ 1 (car (work-memo w))) 0) beat)))      ; which line it is, and when it came
    (let* ((memo (or (work-memo w) '(0 . -1000))) (age (- beat (cdr memo))) (new (line (car memo))) (old (line (max 0 (- (car memo) 1)))) (front (* 2.6 age)))
      (define (part from to text face) (let ((from (max 0 (min size (floor from)))) (to (max 0 (min size (floor to))))) (cons (substring text from (max from to)) face)))
      (if (or (not on?) (> (- front size) 26)) (list (and (work-busy? w) 6) (cons new (shade 'ink 4)))
          (list 2 (part 0 (- front 26) new (shade 'ink 4)) (part (- front 26) (- front 12) new (shade 'think 4)) (part (- front 12) (- front 3) new (shade 'think 5))
                (part (- front 3) front new (shade 'think 3)) (part front (+ front 8) old (shade 'ink 2)) (part (+ front 8) size old (shade 'ink 4)))))))

;;; Sand: 3 rows of 12 cells, four grains in each. A grain is 2k tokens of the context
(define sand--wide 24) (define sand--high 6)
(define (sand--at grid x y) (and (< -1 x sand--wide) (< y sand--high) (or (< y 0) (= 0 (vector-ref grid (+ x (* y sand--wide)))))))      ; free?
(define (sand--step! grid n)                   ; every grain one down, or down and to a side; whether one moved
  (let grain ((i (- (* sand--wide (- sand--high 1)) 1)) (moved? #f))
    (cond ((< i 0) moved?)
          ((= 0 (vector-ref grid i)) (grain (- i 1) moved?))
          (else
           (let* ((x (modulo i sand--wide)) (y (+ 1 (quotient i sand--wide))) (side (if (even? (+ x n)) 1 -1))
                  (to (find (lambda (to) (sand--at grid to y)) (list x (+ x side) (- x side)))))
             (when to (vector-set! grid i 0) (vector-set! grid (+ to (* y sand--wide)) 1))
             (grain (- i 1) (or moved? (and to #t))))))))
(define (sand--pour! m n)
  (let ((x (floor (+ 11.5 (* 9 (sin (* .23 (vector-ref m 2)))) (* 3 (motion--chance 3 n))))))         ; the hand that pours wanders
    (when (sand--at (vector-ref m 0) x 0) (vector-set! (vector-ref m 0) x 1) (vector-set! m 2 (+ 1 (vector-ref m 2))) (vector-set! m 3 #t))))
(define (sand--glass w)                       ; the memo: #(GRID STEP GRAINS FALLING? ROWS), ROWS the three strings or #f
  (or (work-memo w)
      (let ((m (vector (make-vector (* sand--wide sand--high) 0) 0 0 #f #f)))
        (work-memo! w m)
        (do ((k 0 (+ k 1))) ((= k (+ 30 (floor (* 40 (motion--chance (work-seed w) 7)))))) (sand--pour! m k) (do ((n 0 (+ n 1))) ((= n 6)) (sand--step! (vector-ref m 0) (+ k n))))
        m)))
(define (sand--advance! w beat)
  (let ((m (sand--glass w)) (n (quotient beat 2)))
    (when (and (work-busy? w) (> n (vector-ref m 1)))
      (vector-set! m 1 n)
      (when (> (vector-ref m 2) 95) (vector-fill! (vector-ref m 0) 0) (vector-set! m 2 0) (vector-set! m 4 #f))        ; compacted
      (when (and (even? n) (> (work-output w beat) .35)) (sand--pour! m n))
      (when (vector-ref m 3) (vector-set! m 3 (sand--step! (vector-ref m 0) n)) (vector-set! m 4 #f)))))
(define (sand--rows w)
  (let* ((m (sand--glass w)) (grid (vector-ref m 0)))
    (define (cell row k)
      (let ((i (+ (* 2 k) (* 2 row sand--wide))))
        (string-ref " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█" (+ (vector-ref grid i) (* 2 (vector-ref grid (+ i 1))) (* 4 (vector-ref grid (+ i sand--wide))) (* 8 (vector-ref grid (+ i sand--wide 1)))))))
    (unless (vector-ref m 4) (vector-set! m 4 (map (lambda (row) (list->string (cells (quotient sand--wide 2) (lambda (k) (cell row k))))) '(0 1 2))))
    (vector-ref m 4)))
(define (motion-sand w row)                   ; ROW 0 is the top one
  (lambda (beat on?)
    (when on? (sand--advance! w beat))
    (list (and (work-busy? w) (- 2 (modulo beat 2))) (ink (list-ref (sand--rows w) row) 'ask 4))))
(define (sand-note w)
  (lambda (beat on?) (list 12 (dim (string-pad-right (string-append (number->string (* 2 (vector-ref (sand--glass w) 2))) "k of 200k") 14)))))

;;; Sea: 3 rows, as wide as there is room. Every agent is a boat, and the water is rough where one works hard
(define (sea--force w beat on?)               ; follows the output slowly, as water does
  (cond (on? (* 2.25 (+ (work-output w beat) (work-output w (- beat 6)) (work-output w (- beat 12)) (work-output w (- beat 18))))) ((work-busy? w) 4) (else 0)))
(define (sea--heights forces size beat)       ; of the water, for each cell, in eighths of a line
  (let* ((many (vector-length forces)) (step (/ size many)))
    (define (wave x k)                        ; what boat K does to the water at X
      (if (or (< k 0) (>= k many) (= 0 (vector-ref forces k))) 0
          (let ((d (/ (- x (* step (+ k .5))) (* .62 step)))) (* (exp (- (* d d))) (vector-ref forces k) (sin (- (* .55 x) (* .34 beat) (* 2 k)))))))
    (list->vector (cells size (lambda (x) (let ((k (floor (/ x step)))) (max 1 (min 22 (+ 9 (* .7 (sin (+ (* .35 x) (* .05 beat)))) (wave x (- k 1)) (wave x k) (wave x (+ k 1)))))))))))
;; The three fields, the top one first; they share the heights of a beat.
(define (motion-sea works size)
  (define step (/ size (length works))) (define seen #f) (define heights #f) (define rough? #f)
  (define boats (map (lambda (w k) (cons (floor (* step (+ k .5))) w)) works (iota (length works))))
  (define (look! beat on?)
    (unless (equal? seen (cons beat on?))
      (let ((forces (map (lambda (w) (sea--force w beat on?)) works)))
        (set! seen (cons beat on?)) (set! rough? (or (any work-busy? works) (any positive? forces))) (set! heights (sea--heights (list->vector forces) size (if on? beat 0))))))
  (map (lambda (row)
         (lambda (beat on?)
           (look! beat on?)
           (cons (and rough? 2)
                 (cells size (lambda (x)
                               (let* ((h (vector-ref heights x)) (over (- h (* 8 (- 2 row)))) (boat (and (= row (- 2 (min 2 (floor (/ (+ h 5) 8))))) (assv x boats))))
                                 (cond (boat (state-sign (cdr boat)))
                                       ((<= over 0) " ")
                                       ((>= over 8) (ink "█" 'sea 2))
                                       (else (ink (glyph eighths (max 1 (floor over))) 'sea (+ 2 (/ (- h 8) 4)))))))))))
       '(0 1 2)))

;;; Crew: one cell for each agent, for the mode line
(define (motion-crew works)
  (lambda (beat on?)
    (cons (and (any work-busy? works) 3)
          (map (lambda (w) (if (work-busy? w) (ink (glyph eighths (+ 1 (floor (* 7.99 (if on? (work-output w (* 3 (quotient beat 3))) .5))))) (work-state w) 5) (state-sign w))) works))))
(define (crew-says works)
  (define (many state word) (let ((n (count (lambda (w) (if (eq? state 'busy) (work-busy? w) (eq? (work-state w) state))) works))) (if (= n 0) '() (list (format #f "~a ~a" n word)))))
  (string-join (append (many 'busy "at work") (many 'ask "for you") (many 'fail "failed")) " · "))

;;;; The work that is played: the same few scripts everywhere, so that the signs can be compared
(define motion--scripts            ; (STATE SECONDS), over and over
  '(((think 7) (run 12) (think 5) (ask 14) (run 8) (done 14) (wait 4))
    ((run 27) (done 9) (wait 6))
    ((think 9) (run 7) (fail 9) (think 6) (run 10) (done 12))
    ((ask 24) (think 8) (run 12) (done 8))
    ((wait 9) (run 12) (think 8) (done 14))
    ((done 50) (think 5) (run 6))))
(define (make-work text script seed)
  (let* ((steps (list-ref motion--scripts (- script 1))) (since (- (motion-beat) (floor (* 6 (cadar steps) (motion--chance seed 1))))))       ; in the middle of the first
    (work--make text (caar steps) (list (cons since (caar steps)) (cons -100000 'wait)) (+ since (* 12 (cadar steps))) steps seed #f #f)))
;; A work that stays in STATE, and begins it again every ten seconds.
(define (held-work text state seed) (work--make text state (list (cons (motion-beat) state) (cons -100000 'run)) 0 '() seed 'again #f))
;; Whether W went on to another state.
(define (work-step! w beat)
  (cond ((eq? (work-held w) 'again) (when (> (work-age w beat) 120) (work-log! w (list (cons beat (work-state w)) (cons -100000 'run)))) #f)
        ((or (work-held w) (< beat (work-until w))) #f)
        (else (let ((next (append (cdr (work-script w)) (list (car (work-script w))))))
                (work-script! w next) (work-until! w (+ beat (* 12 (cadar next)))) (work-enter! w (caar next) beat) #t))))
;; To the next state, in the order of motion-states, and to stay there; after the last one it goes on by itself.
(define (work-skip! w beat)
  (if (and (work-held w) (eq? (work-state w) 'done)) (begin (work-held! w #f) (work-until! w beat))
      (begin (work-held! w #t) (work-enter! w (cadr (memq (work-state w) '(think run ask wait fail done think))) beat))))

;;;; Rows of the session
;; The text of the last entry of the session that begins with START.
(define (motion--row-text start)
  (let ((n (find (lambda (n) (string-prefix? start (sn-text n))) (reverse (vector->list session--order))))) (if n (first-line (sn-text n)) start)))
(define (motion--works . rows) (map (lambda (r) (make-work (motion--row-text (car r)) (cadr r) (caddr r))) rows))
(define motion--held-texts '((think . "thinks about its next step") (run . "runs something that gives output") (ask . "asks you and can not go on") (wait . "waits until another one is done") (fail . "failed") (done . "has just finished")))

;;;; The gallery
;; ROWS gives (WORK . LINES) for the works and a width. COST is percent of one core for 30 agents at work, 30 and 10 of them
;; on the screen: the browser's TaskDuration in thread time over 4 s, median of 3, less the same with motion off.
(define-record-type <sign> (sign--make id title temper cost says from works rows held) sign?
  (id sign-id) (title sign-title) (temper sign-temper) (cost sign-cost) (says sign-says) (from sign-from) (works sign-works) (rows sign-rows) (held sign-held))
(define motion--signs '())
(define motion--live '())        ; the pieces of the last layout that are painted, each with its field
(define (live field)
  (let ((piece (cons (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) (cdr (field (motion-beat) #f)))) 'session-agent)))
    (set! motion--live (cons (cons piece field) motion--live))
    piece))
(define (motion--since w short?)        ; "asks you   12s", or without the time
  (lambda (beat on?)
    (let ((age (work-age w beat)))
      (cons (- 12 (modulo age 12))
            (list (cons (string-pad-right (state-word w) 8) (case (work-state w) ((ask) (shade 'ask 5)) ((fail) (shade 'fail 5)) (else 'session-dim)))
                  (if short? "" (dim (string-pad-left (span (* 1000 (quotient age 12))) 6))))))))
;; One line: SIGN, TITLE as wide as there is room, which gets the text that fits, and NOTE on the right.
(define (motion--line w width sign title note)
  (let* ((note (list "  " (live (or note (motion--since w (< width 56)))))) (room (- width (pieces-width sign) (pieces-width note))) (text (string-pad-right (cut (work-text w) room) room)))
    (append sign (list (if title (live (title text)) text)) note)))
(define (motion--each row) (lambda (works width) (map (lambda (w) (cons w (row w width))) works)))
(define (motion--sign-first make)       ; most of them: the sign, then the text of the row
  (motion--each (lambda (w width) (list (motion--line w width (list (live (make w)) "  ") #f #f)))))
(define (define-sign! id title temper cost says from works rows)
  (set! motion--signs
        (append motion--signs
                (list (sign--make id title temper cost says from works rows (map (lambda (state k) (held-work (cdr (assq state motion--held-texts)) state (+ k 2))) motion-states (iota 6)))))))
(define (sign-key g) (string-append "motion-" (symbol->string (sign-id g))))

(define motion--prompt "Perfect. Yes, move") (define motion--tests "npx playwright test --project")
(define (motion--hang!)          ; the pictures on the wall
  (define fleet (motion--works '("Frame drops on phones" 1 3) '("Memory of the level editor" 4 8) '("Why the e2e tests are flaky" 3 5) '("Loading on a slow line" 2 2) '("Review of the day before 0.9" 5 6)))
  (define said (let ((all (filter-map (lambda (n) (and (sn-is? n 'step) (> (string-length (string-trim (sn-text n))) 40) (first-line (sn-text n)))) (vector->list session--order)))) (list-tail all (- (length all) 30))))
  (define-sign! 'breath "Breath" "very calm" "8 % · 5 %" "One sign for each state. It breathes while the agent thinks and turns while a tool runs; everything else stands still."
    "the light of a sleeping laptop; squareCorners in cli-spinners" (motion--works (list motion--prompt 1 3) (list motion--tests 2 5) '("Review of the day before 0.9" 3 7)) (motion--sign-first motion-breath))
  (define-sign! 'knock "Knock" "calm" "5 % · 2 %" "Somebody waits for you: two knocks, then five seconds of silence. The stone fills the longer you let it wait. All others are a dot."
    "a hand on a door; the bell mark of tmux windows" (motion--works '("Merged, and it works with today" 4 4) (list motion--prompt 1 3)) (motion--sign-first motion-knock))
  (define-sign! 'shuttle "Shuttle" "lively" "17 % · 7 %" "Runs as fast as output comes, with a longer tail when much comes. When nothing comes it stops where it is."
    "the moving eye of systemd’s start jobs, which knows nothing of the job" (motion--works (list motion--tests 2 5) '("npx vitest run" 1 3)) (motion--sign-first motion-shuttle))
  (define-sign! 'trace "Trace" "calm" "7 % · 7 %" "The last eight seconds of output, and where it asked, failed or finished on the way."
    "btop’s graphs; spark" (motion--works '("Sail every level for five minutes" 3 9) '("Loading on a slow line" 1 2)) (motion--sign-first motion-trace))
  (define-sign! 'usual "Usual" "calm" "13 % · 5 %" "How far a command is, against the time it usually takes: the cross. Past it the line is broken and says by how much."
    "progress-estimator; “12s / 1min 30s” of systemd’s start jobs" (motion--works (list motion--tests 2 5) '("npx vitest run" 1 3))
    (motion--each (lambda (w width) (if (< width 56) (list (list (string-pad-right (cut (work-text w) width) width)) (list (live (motion-usual w)) "  " (live (usual-note w)))) (list (motion--line w width (list (live (motion-usual w)) "  ") #f (usual-note w)))))))
  (define-sign! 'glint "Glint" "lively" "22 % · 10 %" "No sign while it works: a light runs over the text, faster when more comes, and rests before it starts again. At rest the sign is there."
    "the thinking line of Claude Code; shimmer in agents-are-thinking" (motion--works (list motion--prompt 1 3) '("Why the e2e tests are flaky" 3 5))
    (motion--each (lambda (w width) (list (motion--line w width (list (live (glint-sign w)) "  ") (lambda (text) (motion-glint w text)) #f)))))
  (define-sign! 'sap "Sap" "bold" "12 % · 6 %" "Helpers hang on the prompt that started them. Each piece of output is a drop of light that climbs its branch to the trunk."
    "cbonsai; the pulses view of k9s" (motion--works (list motion--prompt 1 4) '("Loading on a slow line" 1 2) '("Review of the day before 0.9" 3 6) '("What happens to old runs" 2 9))
    (lambda (works width)
      (let ((helpers (cdr works)))
        (cons (cons (car works) (list (motion--line (car works) width (list (live (sap-root (map (lambda (w k) (cons (* 2 (+ k 1)) w)) helpers (iota (length helpers))))) "  ") #f #f)))
              (map (lambda (w k)
                     (let ((below (map (lambda (b j) (cons (* 2 (+ j 1)) b)) (list-tail helpers (+ k 1)) (iota (- (length helpers) k 1)))))
                       (cons w (list (motion--line w width (list (live (motion-sap w below (null? below))) " ") #f #f)))))
                   helpers (iota (length helpers)))))))
  (define-sign! 'dusk "Dusk" "very calm" "9 % · 8 %" "When it is over a light runs through the row, once. Then the row grows quieter as it grows old. Here a second stands for a minute."
    "dimmer.el; pulse.el, but once and then never again" (motion--works '("how big is a link with a run" 6 8) '("Uff, the old ghosts" 3 5) '("My thumb says yes!" 2 6))
    (motion--each (lambda (w width) (list (motion--line w width (list (live (dusk-sign w)) "  ") (lambda (text) (motion-dusk w text)) #f)))))
  (define-sign! 'ink "Wet ink" "calm" "21 % · 9 %" "The last thing it said, always on the same line. New words are written over the old ones and dry in two seconds."
    "a pen; the sweep of TerminalTextEffects" (motion--works (list motion--prompt 1 3))
    (motion--each (lambda (w width) (list (motion--line w width (list (live (motion-breath w)) "  ") #f #f) (list "   " (live (motion-ink w said (- width 3))))))))
  (define-sign! 'sand "Sand" "bold" "17 % · 7 %" "The context as a glass: what comes in falls, and what lies there is used. One grain is 2k tokens. Full, it is compacted and starts again."
    "sand in cli-spinners; falling-sand games" (motion--works (list motion--prompt 1 3) '("Sail every level for five minutes" 2 9))
    (motion--each (lambda (w width)
                    (define (wall row) (list (dim "▕") (live (motion-sand w row)) (dim "▏  ")))
                    (list (motion--line w width (wall 0) #f #f) (append (wall 1) (list (live (sand-note w)))) (wall 2) '()))))
  (define-sign! 'sea "Sea" "bold" "9 % · 12 %" "Everybody at work, at one look. Each agent is a boat with its sign, and the water is rough where one works hard. Flat water: nobody works."
    "asciiquarium; cava" fleet
    (lambda (works width)
      (let ((size (min width 96)))
        (cons (cons (car works) (append (map (lambda (field) (list (live field))) (motion-sea works size)) (list '())))
              (map (lambda (w) (cons w (list (motion--line w width (list (live (motion-breath w)) "  ") #f #f)))) works)))))
  (define-sign! 'crew "Crew" "calm" "4 % · 3 %" "For the mode line: a cell for each agent, as high as its output, or its sign when it does not work. It is in the mode line below, too."
    "sparklines; nyan-mode, which also lives there" fleet
    (lambda (works width) (list (cons (car works) (list (list (live (motion-crew works)) "  " (live (lambda (beat on?) (list #f (dim (string-pad-right (crew-says works) (- width 2 (length works))))))))))))))
(define (motion--sign-of id) (find (lambda (g) (eq? (sign-id g) id)) motion--signs))

;;; Laying it out: like the label beside a picture, or above it where there is no room
(define motion--said '())        ; (KEY SAY NOTE), the owner's answers
(define (motion-answers! all) (set! motion--said all) (motion--redraw!))
(define (sign--said g)            ; pieces: keep or drop, and the note
  (let* ((a (or (assoc (sign-key g) motion--said) '("" "" ""))) (say (cadr a)) (note (caddr a)))
    (append (cond ((string=? say "keep") (list (ink "✓ keep" 'done 5))) ((string=? say "drop") (list (ink "✗ drop" 'fail 5))) (else '()))
            (if (string=? note "") '() (list (cons (string-append "“" note "”") 'session-agent))))))
(define (motion--layout s width)
  (unless (pair? motion--signs) (motion--hang!))
  (set! motion--live '()) (set! motion--rows '())
  (append-map (lambda (g) (motion--picture g width (ss-open? s (sign-key g) #f))) motion--signs))
(define (motion--picture g width open?)
  (let* ((side? (>= width 108)) (left (if side? 24 0)) (body (min 100 (- width left))) (key (sign-key g)) (fold (if open? 'open 'closed))
         (name (list (fold-sign fold) (cons (sign-title g) 'session-you))) (cost (if (string=? (sign-cost g) "") '() (list (dim (sign-cost g))))) (said (sign--said g))
         (labels (if side? (append (filter pair? (list name (list "  " (dim (sign-temper g))) (if (pair? cost) (cons "  " cost) '()))) (map (lambda (p) (list "  " p)) said)) '()))
         (rows (append ((sign-rows g) (sign-works g) body) (if open? (cons (cons #f '(())) ((sign-rows g) (sign-held g) body)) '())))
         (blocks                          ; (KEY FOLD . LINES), without the labels
          (append (list (cons* key fold (append (if side? '() (list (append name (list (dim (string-append "  " (sign-temper g)))) (if (pair? cost) (cons "  " cost) '())))) (if side? '() (append-map (lambda (p) (flow body '("  ") (car p) (cdr p) #t)) said))
                                                (flow body '() (sign-says g) #f #t) '(()))))
                  (map (lambda (r k) (cons* (format #f "~a:~a" key k) #f (cdr r))) rows (iota (length rows)))
                  (list (cons* (string-append key ":from") #f (append '(()) (flow body '() (string-append "After " (sign-from g)) 'session-dim #t) '(() ())))))))
    (set! motion--rows (append (filter (lambda (r) (memq (cdr r) (sign-works g))) (map (lambda (r k) (cons (format #f "~a:~a" key k) (car r))) rows (iota (length rows)))) motion--rows))
    (let loop ((blocks blocks) (labels labels) (items '()))
      (if (null? blocks) (reverse items)
          (let line ((lines (cddar blocks)) (labels labels) (out '()))
            (if (null? lines) (loop (cdr blocks) labels (cons (session-item (caar blocks) (if (cadar blocks) 0 1) #f (cadar blocks) (reverse out)) items))
                (let ((label (if (pair? labels) (car labels) '())))
                  (line (cdr lines) (if (pair? labels) (cdr labels) '())
                        (cons (cond ((not side?) (car lines)) ((and (null? label) (null? (car lines))) '()) (else (append (padded (if (> (pieces-width label) 22) (list (cut (plain-of label) 22)) label) left) (car lines)))) out)))))))))
(define (plain-of pieces) (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) pieces)))
(define motion--rows '())        ; (KEY . WORK) of the rows that go through the states

;; Paint the pieces of ITEMS, which are drawn already, for which FIELD-OF gives a field. For the `drawn' of any view.
(define (motion-paint! items field-of)
  (motion-clear!)
  (for-each (lambda (i)
              (let line ((lines (si-lines i)) (at (car (agent-tree-span (si-key i)))))
                (when (pair? lines)
                  (line (cdr lines)
                        (+ 1 (fold-left (lambda (at p)
                                          (let ((field (field-of p)) (end (+ at (string-length (if (pair? p) (car p) p))))) (when field (motion-put! at end field)) end))
                                        at (car lines)))))))
            items))
(define (motion--drawn s) (motion-paint! (ss-items s) (lambda (p) (let ((e (assq p motion--live))) (and e (cdr e))))))
(define (motion--status s)
  (let ((crew (sign-works (motion--sign-of 'crew))))
    (motion-mode-line! (motion-crew crew))
    (string-append (plain-of (cdr ((motion-crew crew) (motion-beat) #f))) "  " (crew-says crew) (if (motion-moves?) "" " · motion off"))))

;;; The world goes on once a second while the gallery is shown
(define motion--timer #f)
(define (motion--view) (find (lambda (s) (eq? (session-view-name (ss-view s)) 'motion)) session--states))
(define (motion--redraw!) (let ((s (motion--view))) (when (and s (pair? (ss-items s)) (= (session-shown) 8)) (ss-render! s))))
(define (motion--step)
  (let* ((beat (motion-beat)) (works (delete-duplicates (append-map (lambda (g) (append (sign-works g) (sign-held g))) motion--signs) eq?)) (moved (filter (lambda (w) (work-step! w beat)) works)))
    (if (pair? moved) (motion--redraw!) (motion-refresh!))))
(define (motion--start s) (unless motion--timer (set! motion--timer (run-with-timer 1 1 motion--step))))
(define (motion--stop s) (when motion--timer (cancel-timer motion--timer) (set! motion--timer #f)))

;;;; Keys
(define (motion--here) (let ((key (with-current-buffer (ss-buffer (motion--view)) (agent-tree-key)))) (find (lambda (g) (string-prefix? (sign-key g) (or key ""))) motion--signs)))
(define (motion-here) (let ((g (motion--here))) (if g (list (sign-key g) (sign-title g)) (list "" ""))))        ; for the page: whose answer it is
(define-command (motion-next-state) "Put the row at point into the next state; after the last one it goes on by itself (S)." (interactive)
  (let* ((row (or (assoc (agent-tree-key) motion--rows) (find (lambda (r) (string-prefix? (car (motion-here)) (car r))) motion--rows))) (w (cdr row)))
    (work-skip! w (motion-beat)) (motion--redraw!)
    (message (if (work-held w) (format #f "It ~a, until the next S" (case (work-state w) ((wait) "waits in line") ((fail) "has failed") ((done) "is done") (else (state-word w)))) "It goes on by itself")))
  #f)
(define-command (motion-toggle) "All motion off, or on again (M)." (interactive)
  (motion-moves! (not (motion-moves?))) (motion--redraw!) (message (if (motion-moves?) "Motion on" "Motion off: still signs, which still tell the state")) #f)
;; Point begins on the first sign; afterwards it is where it was left.
(define-command (session-show-8) "Signs of work (8)." (interactive)
  (let ((first? (not (motion--view)))) (session-show 8) (when first? (goto-char (point-min)))) #f)
(define-session-view! 8 'motion "Motion" "Twelve signs of work, made of characters. Percent of one core: 30 agents in sight · 10 of 30 in sight."
  "S next state of the row · M motion off and on · RET all its states · C-j next sign · C-k previous · / search" motion--layout
  `((start . ,motion--start) (stop . ,motion--stop) (drawn . ,motion--drawn) (status . ,motion--status) (ask . none)))
(for-each (lambda (k) (evil-define-key 'normal 'session-motion-mode (car k) (cadr k)) (set-command-cooperative! (cadr k)) (put (cadr k) 'evil-repeat 'abort))
          '(("S" motion-next-state) ("M" motion-toggle)))
(for-each (lambda (k) (evil-define-key 'normal 'session-motion-mode (car k) (cadr k))) '(("/" evil-search-forward) ("n" evil-search-next) ("N" evil-search-previous) ("*" evil-search-word-forward) ("#" evil-search-word-backward) ("y" evil-yank) ("RET" session-toggle)))
(set-command-cooperative! 'session-show-8) (put 'session-show-8 'evil-repeat 'abort) (global-set-key "M-8" 'session-show-8)
(for-each (lambda (mode) (evil-define-key 'normal mode "M" 'motion-toggle)) '(session-combined-mode session-combined-reader-mode))
