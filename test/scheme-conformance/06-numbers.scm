;; (scheme base), sections 6.1–6.3 and 6.5.
(check "boolean=? examines all its arguments" '(#t #f)
  (list (boolean=? #f #f #f) (boolean=? #t #t #f)))
(check "symbol=? examines all its arguments" '(#t #f)
  (list (symbol=? 'alpha (string->symbol "alpha") 'alpha) (symbol=? 'a 'a 'b)))
(check "eqv? on an exact integer and equal? on nested data" '(#t #t #f)
  (list (eqv? (+ 4 5) 9) (equal? (list "a" (vector 1 2)) '("a" #(1 2)))
        (eq? (cons 1 2) (cons 1 2))))
(check "floor/ returns quotient and signed remainder" '((-3 2) (-3 -2) (2 -1) (2 0))
  (map (lambda (a b) (call-with-values (lambda () (floor/ a b)) list))
       '(-7 7 -7 6) '(3 -3 -3 3)))
(check "truncate/ returns quotient and signed remainder" '((-2 -1) (-2 1) (2 -1) (2 0))
  (map (lambda (a b) (call-with-values (lambda () (truncate/ a b)) list))
       '(-7 7 -7 6) '(3 -3 -3 3)))
(check "integer division preserves large integer identities" #t
  (let ((x (- (expt 2 82) 1)) (y -17))
    (let-values (((q r) (floor/ x y)) ((u v) (truncate/ x y)))
      (and (= x (+ (* q y) r)) (< y r 0) (= x (+ (* u y) v)) (< 0 v (- y))))))
(check "numerator and denominator reduce signs and factors" #t
  (let ((q (/ -6 16)))
    (and (= (numerator q) -3) (= (denominator q) 8)
         (= (numerator 0) 0) (= (denominator 0) 1)
         (= (numerator (expt 2 65)) (expt 2 65)) (= (denominator -3) 1))))
(expected-difference "integral decimal literals retain their inexactness"
  "Edwin represents safe whole numbers as exact regardless of the literal notation." #f
  (exact? 2.0))
(expected-difference "exact rational division"
  "Edwin's exact tower contains integers, not ratios." #t
  (exact? (/ 1 3)))
(expected-difference "rationalize finds the simplest fraction"
  "Edwin lacks rationalize." #t
  (= (rationalize (/ 3 10) (/ 1 10)) (/ 1 3)))
(check "string->number takes the prefixes of a numeric literal" '(255 255 5 15 8.5)
  (map string->number '("#xff" "#e#xFF" "#b101" "#xF" "#x11/2")))
(check "string->number reads a ratio in the given radix" '(8 1.5 #f)
  (list (string->number "10/2" 16) (string->number "11/10" 2) (string->number "19/2" 8)))
(check "string->number returns #f for text that names no number" '(#f #f #f #f #f #f)
  (map string->number '("1/0" "#x" "#xfg" "#e#e1" "1e3/2" "1/-2")))
