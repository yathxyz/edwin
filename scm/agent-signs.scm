;;; Signs of what agents do, made of characters and faces that move: the sea above the agent list, and small ones for a
;;; row of any view. They show what the hub reports and nothing else: an agent that works moves slowly and evenly, also in
;;; a long thought; what is quick, high or bright is an event that came. Every other state stands still.
;;;
;;; A sign takes a work, (agent-work AGENT), and gives a field: a procedure of the beat, twelve a second, and whether
;;; motion is on, that answers (NEXT . PIECES), NEXT the beats until its picture changes, or #f when it stands still (the
;;; host asks again when the hub says something new). (motion-put! START END FIELD) puts one on text, and a row of the
;;; agent list takes it as (TEXT . FIELD), TEXT as wide as the sign:
;;;   (motion-state WORK)          1 cell: what the agent is at
;;;   (motion-trace WORK)         16 cells: the last eight seconds, two cells a second
;;;   (motion-sap WORK BELOW LAST?) 3 cells: the branch before a helper; light runs up it when an event comes
;;;   (motion-glint WORK TEXT)     TEXT itself, with a light that goes over it while the agent works

(define (work-busy? w) (and (memq (work-state w) '(think run)) #t))
(define signs--faces
  (map (lambda (hue) (cons hue (list->vector (map (lambda (n) (string->symbol (format #f "motion-~a-~a" hue n))) '(1 2 3 4 5)))))
       '(ink think run ask fail done sea)))
(define (sign-face hue strength) (vector-ref (cdr (assq hue signs--faces)) (- (max 1 (min 5 (round strength))) 1)))
(define (sign-ink text hue strength) (cons text (sign-face hue strength)))
(define (signs--glyph text k) (string (string-ref text k)))
(define signs--eighths " ▁▂▃▄▅▆▇█")
(define (signs--still . pieces) (cons #f pieces))
;; What an agent is at, without motion.
(define (sign-of-state w)
  (case (work-state w)
    ((think) (sign-ink "●" 'think 4)) ((run) (sign-ink "◩" 'run 5)) ((ask) (sign-ink "◆" 'ask 5)) ((wait) (sign-ink "◌" 'ink 3))
    ((fail) (sign-ink "✗" 'fail 5)) ((done) (sign-ink "✓" 'done 3)) (else (sign-ink "·" 'ink 3))))

(define (motion-state w)
  (lambda (beat on?)
    (case (and on? (work-state w))
      ((think) (let ((air (/ (- 1 (cos (* 3.14159265 (/ (modulo beat 36) 18)))) 2)))          ; one breath in three seconds
                 (list 4 (sign-ink (signs--glyph "∙••●●" (min 4 (floor (* 5 air)))) 'think (+ 3 (* 2 air))))))
      ((run) (list 4 (sign-ink (signs--glyph "◩◨◪◧" (modulo (quotient beat 4) 4)) 'run 5)))
      (else (signs--still (sign-of-state w))))))

;; A bar is as high as what came; the low line is an agent at work with nothing to report, a dot one that rests.
(define (motion-trace w)
  (define size 16)
  (lambda (beat on?)
    (let* ((now (* 6 (quotient beat 6))) (log (work-log w)) (first (- now (* 6 size))) (busy? (work-busy? w)) (since (work-since w)))
      (define (at-work? from last)            ; LAST is the event before FROM
        (cond ((not last) busy?) ((memq (cdr last) '(turn_end permission question)) #f) (else (or busy? (< from since)))))
      (define (cell k)
        (let* ((from (- now (* 6 (- size k 1)))) (strength (+ 2.4 (/ (* 2.6 k) size)))
               (last (find (lambda (e) (<= (car e) from)) log)))
          (define (came? . kinds) (any (lambda (e) (and (< (- from 6) (car e)) (<= (car e) from) (memq (cdr e) kinds))) log))
          (cond ((came? 'tool_fail) (sign-ink "✗" 'fail 5))
                ((came? 'permission 'question) (sign-ink "◆" 'ask 5))
                ((came? 'turn_end) (sign-ink "✓" 'done 5))
                ((at-work? from last)
                 (let ((high (floor (* 8 (work-output w from)))) (hue (if (and last (eq? (cdr last) 'tool_start)) 'run 'think)))
                   (if (< high 2) (sign-ink "▁" hue 2) (sign-ink (signs--glyph signs--eighths (min 8 high)) hue strength))))
                (else (sign-ink "·" 'ink 2)))))
      (cond ((not on?) (signs--still (if busy? (sign-ink (make-string size #\▁) 'think 2) (sign-ink (make-string size #\·) 'ink 2))))
            (else (cons (and (pair? log) (> (caar log) first) (- 6 (modulo beat 6))) (map cell (iota size))))))))

;; BELOW are the helpers further down whose light comes through here too, as (CELLS . WORK), CELLS how much more way it has.
(define (motion-sap w below last?)
  (define all (cons (cons 0 w) below))
  (define (light beat distance works)         ; three beats long, the first the brightest
    (apply max 0 (map (lambda (e) (apply max 0 (map (lambda (event) (let ((age (- beat distance (car e) (car event)))) (if (<= 0 age 2) (- 5 age) 0)))
                                                    (work-log (cdr e)))))
                      works)))
  (define far (+ 6 (apply max (map car all))))
  (lambda (beat on?)
    (define (part ch bold distance works)
      (let ((n (if on? (light beat distance works) 0))) (if (> n 0) (sign-ink bold 'run n) (sign-ink ch 'ink 2))))
    (list (and on? (any (lambda (e) (let ((log (work-log (cdr e)))) (and (pair? log) (< (- beat (caar log)) far)))) all) 1)
          (part (if last? "╰" "├") (if last? "╰" "┣") 3 all) (part "─" "━" 2 (list (car all))) (part "─" "━" 1 (list (car all))))))

(define (motion-glint w text)
  (define size (string-length text)) (define round-trip (+ size 26))
  (define quiet (sign-face 'ink 4))
  (lambda (beat on?)
    (let* ((state (work-state w)) (way (modulo (floor (* .75 beat)) round-trip)) (reach (+ 5 (* 5 (work-output w beat)))) (head (- way 6))
           (from (max 0 (- head (floor reach)))) (to (min size (+ head (floor reach) 1))))
      (cond ((not (and on? (work-busy? w)))
             (signs--still (cons text (case state ((ask) (sign-face 'ask 5)) ((fail) (sign-face 'fail 5)) ((wait idle) (sign-face 'ink 3)) (else quiet)))))
            ((>= from to) (list (max 2 (floor (/ (- round-trip way) .75))) (cons text quiet)))
            (else (append (list 2 (cons (substring text 0 from) quiet))
                          (map (lambda (k) (sign-ink (signs--glyph text k) state (- 5.4 (* 1.8 (/ (abs (- k head)) reach))))) (iota (- to from) from))
                          (list (cons (substring text to size) quiet))))))))

;;;; The sea: three rows above the list. Every agent that no other started is a boat, and the water is rough where events come.
(defvar agent-sea? 'kept "Whether the sea is shown above the agent list: #t, #f, or kept for as S left it.")
(define (agent-sea--on?) (if (eq? agent-sea? 'kept) (kept-value "agent-sea" #t) agent-sea?))
(define sea--widest 120)
(define sea--boats '#()) (define sea--size 0)          ; the works, from left to right, and the columns
(define sea--wide 1)                                    ; how many columns the waves of a boat reach to each side
(define sea--swells '#())                               ; how high they are at each of these columns, from 0 to 1
(define sea--seen #f) (define sea--heights #f) (define sea--next #f)          ; what the three rows share at one beat
(define (sea--middle k) (floor (* (/ sea--size (vector-length sea--boats)) (+ k .5))))
(define (sea--set-out! size boats)
  (set! sea--size size) (set! sea--boats boats) (set! sea--seen #f)
  (let ((spread (max 3 (* .62 (/ size (max 1 (vector-length boats)))))))
    (set! sea--wide (floor (* 2 spread)))
    (set! sea--swells (list->vector (map (lambda (d) (exp (- (expt (/ (- d sea--wide) spread) 2)))) (iota (+ 1 (* 2 sea--wide))))))))
(define (sea--force w beat)                    ; follows the events slowly, as water does
  (* 2.25 (+ (work-output w beat) (work-output w (- beat 6)) (work-output w (- beat 12)) (work-output w (- beat 18)))))
;; How high the water stands in each cell, in eighths of a row: 9 when it is flat.
(define (sea--look! beat on?)
  (unless (and sea--seen (= (car sea--seen) beat) (eq? (cdr sea--seen) on?))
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
      (set! sea--seen (cons beat on?)) (set! sea--heights heights) (set! sea--next (cond (rough? 2) (any-busy? 4) (else #f))))))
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
(define sea--rows (map sea--row '(0 1 2)))
;; The boats keep their places while the rows below them change theirs. Where there is no room for all, those that rest go first.
(define (sea--gather view size)
  (let* ((roots (filter (lambda (a) (and (= 0 (vector-ref a 1)) (not (vector-ref (vector-ref a 2) 9)))) (vector->list (agent-list-all (vector-ref view 0)))))
         (all (map (lambda (a) (cons (vector-ref (vector-ref a 2) 0) (agent-work (vector-ref a 0)))) roots)) (room (quotient size 2))
         (kept (if (<= (length all) room) all
                   (list-head (append (filter (lambda (e) (not (memq (work-state (cdr e)) '(done idle)))) all) (filter (lambda (e) (memq (work-state (cdr e)) '(done idle))) all)) room))))
    (list->vector (map cdr (sort kept (lambda (a b) (string<? (car a) (car b))))))))
;; The columns there are for the sea in ROOM, (agent-list-room), or 0 for no sea.
(define (sea--room room)
  (if (and room (agent-sea--on?) (>= (vector-ref room 1) 12) (>= (vector-ref room 2) 12)) (min sea--widest (- (vector-ref room 1) 1)) 0))
;; The host puts these lines between the heading of the list and its rows, each time it lays the list out.
(define (agent-sessions-above)
  (let* ((room (agent-list-room)) (size (sea--room room)))
    (sea--set-out! size (if (= size 0) '#() (sea--gather (agent-list (vector-ref room 0)) size)))
    (cond ((= size 0) '())
          (else (map (lambda (row) (cons (make-string size #\space) row)) sea--rows)))))
(define (sea--fit view) (agent-list-expand! (vector-ref view 0) (vector-ref view 3)))
(define-command (agent-sea-toggle)
  "Show or hide the sea above the agent list (S)."
  (interactive)
  (let ((view (or (agent-list) (user-error "No agent session list here"))) (on (not (agent-sea--on?))))
    (kept-value! "agent-sea" on)
    (unless (eq? agent-sea? 'kept) (set! agent-sea? on))
    (sea--fit view)
    (when (and on (= sea--size 0)) (message "The window is too small for the sea")))
  #f)
(put 'agent-sea-toggle 'evil-repeat 'abort)
;; A window of another size, or the list shown for the first time.
(define (sea--windows-changed)
  (let ((room (agent-list-room)))
    (when (and room (not (= sea--size (sea--room room)))) (sea--fit (agent-list (vector-ref room 0))))))
(add-hook! 'window-configuration-change-hook 'sea--windows-changed)
(provide 'agent-signs)
