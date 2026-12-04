;; (scheme lazy), section 4.2.5.
(check "promise? recognizes delayed and already forced promises" '(#t #t #f)
  (list (promise? (delay 1)) (promise? (make-promise 'ready)) (promise? #f)))
(check "make-promise returns an existing promise unchanged" #t
  (let ((p (delay 'value))) (and (eqv? (make-promise p) p) (eq? (force p) 'value))))
(check "force memoizes the first value in the forcing dynamic environment" '(2 2 1)
  (let ((x (make-parameter 1)) (count 0))
    (let ((p (delay (begin (set! count (+ count 1)) (x)))))
      (let* ((a (parameterize ((x 2)) (force p)))
             (b (parameterize ((x 3)) (force p))))
        (list a b count)))))
(check "re-entrant force keeps the first completed value" '(7 7)
  (let ((first #t))
    (letrec ((p (delay (if first (begin (set! first #f) (+ 1 (force p))) 7))))
      (let ((v (force p))) (list v (force p))))))
(expected-difference "delay-force follows a chain of promises"
  "Edwin lacks the space-safe delay-force form." 'end
  (force (let loop ((n 12))
           (if (= n 0) (delay 'end) (delay-force (loop (- n 1)))))))
