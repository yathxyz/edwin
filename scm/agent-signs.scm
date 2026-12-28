;;; Signs of what agents do, made of characters and faces that move: the sea above the list of agents, and small ones for
;;; a line of any view. They show what the hub reports and nothing else: an agent that works moves slowly and evenly, also
;;; in a long thought; what is quick, high or bright is an event that came. Every other state stands still.
;;;
;;; A sign takes a work, (agent-work AGENT), and gives a field: a procedure of the beat, twelve a second, and whether
;;; motion is on, that answers (NEXT . PIECES), NEXT the beats until its picture changes, or #f when it stands still (the
;;; host asks again when the hub says something new). (motion-put! START END FIELD) puts one on text, and a line of
;;; agent-tree-draw! takes it as (TEXT . FIELD), TEXT as wide as the sign:
;;;   (motion-state WORK)      1 cell: what the agent is at
;;;   (motion-trace WORK)     16 cells: the last half minute, two seconds a cell
;;;   (motion-sap WORK BELOW LAST?) 2 cells: the branch before a helper; light runs up it when an event comes
;;;   (motion-glint WORK TEXT FACE) no cells of its own: TEXT, over which a light runs while the agent works

(define (work-busy? w) (and (memq (work-state w) '(think run)) #t))
(define signs--faces
  (map (lambda (hue) (cons hue (list->vector (map (lambda (n) (string->symbol (format #f "motion-~a-~a" hue n))) '(1 2 3 4 5)))))
       '(ink think run ask fail done sea)))
(define (sign-face hue strength) (vector-ref (cdr (assq hue signs--faces)) (- (max 1 (min 5 (round strength))) 1)))
(define (sign-ink text hue strength) (cons text (sign-face hue strength)))
(define (signs--glyph text k) (string (string-ref text k)))
(define signs--eighths " ▁▂▃▄▅▆▇█")
(define (signs--still . pieces) (cons #f pieces))
;; What an agent is at, without motion, in the signs of the list.
(define (sign-of-state w)
  (case (work-state w)
    ((think) (sign-ink "✻" 'think 4)) ((run) (sign-ink "◩" 'run 5)) ((ask) (sign-ink "●" 'ask 5)) ((wait) (sign-ink "◦" 'ink 3))
    ((fail) (sign-ink "✗" 'fail 5)) ((done) (sign-ink "✓" 'done 3)) (else (sign-ink "·" 'ink 3))))

(define (motion-state w)
  (lambda (beat on?)
    (case (and on? (work-state w))
      ((think) (let ((air (/ (- 1 (cos (* 3.14159265 (/ (modulo beat 36) 18)))) 2)))          ; one breath in three seconds
                 (list 4 (sign-ink (signs--glyph "✢✢✻✽✽" (min 4 (floor (* 5 air)))) 'think (+ 3 (* 2 air))))))
      ((run) (list 4 (sign-ink (signs--glyph "◩◨◪◧" (modulo (quotient beat 4) 4)) 'run 5)))
      (else (signs--still (sign-of-state w))))))

;; A bar is as high as many events came in its two seconds; the low line is an agent at work with nothing to report.
(define (motion-trace w)
  (define size 16) (define step 24)
  (define low (sign-ink "▁" 'think 2))
  (lambda (beat on?)
    (let ((now (quotient beat step)) (cells (make-vector size 0)) (failed (make-vector size #f)))
      (when on?
        (for-each (lambda (e)
                    (let ((k (- (+ size -1 (quotient (car e) step)) (- now 1))))
                      (when (and (<= 0 k) (< k size))
                        (vector-set! cells k (+ 1 (vector-ref cells k)))
                        (when (eq? (cdr e) 'tool_fail) (vector-set! failed k #t)))))
                  (work-log w)))
      (cons (let ((log (if on? (work-log w) '()))) (and (pair? log) (> (quotient (caar log) step) (- now 1 size)) (- step (modulo beat step))))
            (map (lambda (n fail?) (cond (fail? (sign-ink "✗" 'fail 5)) ((= n 0) low) (else (sign-ink (signs--glyph signs--eighths (min 7 (+ 1 n))) 'think 3))))
                 (vector->list cells) (vector->list failed))))))

;; BELOW are the helpers further down whose light comes through here too, as (CELLS . WORK), CELLS how much more way it has.
(define (motion-sap w below last?)
  (define all (cons (cons 0 w) below))
  (define (light beat distance works)         ; three beats long, the first the brightest
    (apply max 0 (map (lambda (e) (apply max 0 (map (lambda (event) (let ((age (- beat distance (car e) (car event)))) (if (<= 0 age 2) (- 5 age) 0)))
                                                    (work-log (cdr e)))))
                      works)))
  (define far (+ 5 (apply max (map car all))))
  (lambda (beat on?)
    (define (part ch bold distance works)
      (let ((n (if on? (light beat distance works) 0))) (if (> n 0) (sign-ink bold 'run n) (sign-ink ch 'ink 2))))
    (list (and on? (any (lambda (e) (let ((log (work-log (cdr e)))) (and (pair? log) (< (- beat (caar log)) far)))) all) 1)
          (part (if last? "╰" "├") (if last? "╰" "┣") 2 all) (part "─" "━" 1 (list (car all))))))

;; The light goes over TEXT slowly every six seconds, and quickly when an event came. It is on no cell for the rest.
(define (motion-glint w text face)
  (define cells (list->vector (map string (string->list text)))) (define size (vector-length cells))
  (define (shown from end) (if (>= from end) '() (let ((part (apply string-append (map (lambda (k) (vector-ref cells k)) (iota (- end from) from))))) (list (if face (cons part face) part)))))
  (lambda (beat on?)
    (if (not (and on? (work-busy? w))) (cons #f (shown 0 size))
        (let* ((log (work-log w)) (age (if (pair? log) (- beat (caar log)) 99)) (quick? (<= 0 age 17)) (at (if quick? age (modulo beat 72))) (way (if quick? 18 48)))
          (if (>= at way) (cons (min 3 (- 72 at)) (shown 0 size))      ; an event may come before the next round
              (let* ((head (- (floor (/ (* at (+ size 8)) way)) 4)) (from (max 0 (min size (- head 3)))) (end (max from (min size (+ head 4)))))
                (cons 1 (append (shown 0 from)
                                (map (lambda (k) (sign-ink (vector-ref cells k) (if quick? 'run 'think) (- (if quick? 6 5) (abs (- k head))))) (iota (- end from) from))
                                (shown end size)))))))))

;;;; The sea: three rows above the list. Every agent that no other started is a boat, and the water is rough where events come.
(define sea--widest 120)
(define sea--size 0)                                    ; the columns, 0 for no sea
(define sea--keys '()) (define sea--boats '#())         ; the agents and their works, from left to right
(define sea--wide 1)                                    ; how many columns the waves of a boat reach to each side
(define sea--swells '#())                               ; how high they are at each of these columns, from 0 to 1
(define sea--seen #f) (define sea--heights #f) (define sea--next #f)          ; what the three rows share at one beat
(define (sea--middle k) (floor (* (/ sea--size (vector-length sea--boats)) (+ k .5))))
(define (sea--force w beat)                    ; follows the events slowly, as water does
  (* 2.25 (+ (work-output w beat) (work-output w (- beat 6)) (work-output w (- beat 12)) (work-output w (- beat 18)))))
;; How high the water stands in each cell, in eighths of a row: 9 when it is flat.
(define (sea--look! beat on?)
  ;; At the same beat an agent may have begun to work, or something may have happened.
  (define now (list beat on? (map (lambda (w) (let ((log (work-log w))) (cons (work-state w) (and (pair? log) (car log))))) (vector->list sea--boats))))
  (unless (equal? sea--seen now)
    (let* ((boats (if on? (vector->list sea--boats) '())) (forces (map (lambda (w) (sea--force w beat)) boats)) (busy (map work-busy? boats))
           (rough? (any positive? forces)) (any-busy? (any (lambda (b) b) busy)) (heights (make-vector sea--size 9)))
      (when any-busy?
        (do ((x 0 (+ x 1)) (turn (* .05 beat) (+ turn .35))) ((= x sea--size)) (vector-set! heights x (+ 9 (* .7 (sin turn))))))
      (for-each
       (lambda (k force busy?)
         (when (or busy? (> force 0))
           (let* ((from (- (sea--middle k) sea--wide)) (first (max 0 from)) (end (min sea--size (+ from (vector-length sea--swells)))) (swell (if busy? 2.6 0)))
             (do ((x first (+ x 1)) (slow (- (* .3 first) (* .07 beat) k) (+ slow .3)) (quick (- (* .55 first) (* .34 beat) (* 2 k)) (+ quick .55))) ((= x end))
               (vector-set! heights x (+ (vector-ref heights x) (* (vector-ref sea--swells (- x from)) (+ (* swell (sin slow)) (if (> force 0) (* force (sin quick)) 0)))))))))
       (iota (length boats)) forces busy)
      (set! sea--seen now) (set! sea--heights heights) (set! sea--next (cond (rough? 2) (any-busy? 4) (else #f))))))
(define (sea--row row)                         ; 0 is the top one
  ;; What a cell of this row shows for each height of the water.
  (define waters
    (list->vector (map (lambda (h) (let ((over (- h (* 8 (- 2 row)))))
                                     (cond ((<= over 0) " ") ((>= over 8) (sign-ink "█" 'sea 2)) (else (sign-ink (signs--glyph signs--eighths over) 'sea (+ 2 (/ (- h 8) 4)))))))
                       (iota 23))))
  (define (level x) (max 1 (min 22 (floor (vector-ref sea--heights x)))))
  (lambda (beat on?)
    (sea--look! beat on?)
    (let ((cells (make-vector sea--size)))
      (do ((x 0 (+ x 1))) ((= x sea--size)) (vector-set! cells x (vector-ref waters (level x))))
      (do ((k 0 (+ k 1))) ((= k (vector-length sea--boats)))
        (let ((x (sea--middle k))) (when (= row (- 2 (quotient (+ (level x) 5) 8))) (vector-set! cells x (sign-of-state (vector-ref sea--boats k))))))
      (cons sea--next (vector->list cells)))))
(define sea--rows '())
;; Of the agents KEYS those there is room for, in an order that stays while the lines below change theirs. Those that rest go first.
(define (sea--gather keys size)
  (define (rests? key) (memq (work-state (agent-work key)) '(done idle)))
  (let ((room (quotient size 2)))
    (sort (if (<= (length keys) room) keys (list-head (append (remove rests? keys) (filter rests? keys)) room)) string<?)))
;; The columns there are for the sea in the window of the current buffer, or 0 for no sea.
(define (sea--room)
  (let ((columns (agent-tree-columns)))
    (if (and (agent-sea--on?) (>= columns 12) (>= (agent-tree-rows) 12)) (min sea--widest (- columns 1)) 0)))
;; The lines of the sea with a boat for each of the agents KEYS, for agent-tree-draw!. While they are the same agents, these
;; are the same lines, and nothing is written.
(define (agent-sea-lines keys)
  (let* ((size (sea--room)) (keys (if (= size 0) '() (sea--gather keys size))))
    (unless (and (= size sea--size) (equal? keys sea--keys))
      (unless (= size sea--size) (set! sea--rows (map sea--row '(0 1 2))))
      (let ((spread (max 3 (* .62 (/ size (max 1 (length keys)))))))
        (set! sea--seen #f) (set! sea--size size) (set! sea--keys keys) (set! sea--boats (list->vector (map agent-work keys)))
        (set! sea--wide (floor (* 2 spread)))
        (set! sea--swells (list->vector (map (lambda (d) (exp (- (expt (/ (- d sea--wide) spread) 2)))) (iota (+ 1 (* 2 sea--wide)))))))
      (motion-refresh!))
    (if (= size 0) '() (map (lambda (row) (list (cons (make-string size #\space) row))) sea--rows))))
(provide 'agent-signs)
