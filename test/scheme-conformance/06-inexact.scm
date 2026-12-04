;; (scheme inexact), section 6.2.6. Compare values, not printed floats.
(check "finite, infinite, and NaN are distinct" '(#t #f #t #f #t #f)
  (list (finite? 1) (finite? +inf.0) (infinite? -inf.0)
        (infinite? +nan.0) (nan? +nan.0) (nan? 1)))
(check "real elementary functions at exactly representable results" #t
  (and (= (sin 0) (tan 0) (asin 0) (acos 1) (atan 0 1) 0)
       (= (cos 0) (exp 0) 1) (= (sqrt 9) 3)
       (< (abs (- (log 8 2) 3)) 0.000001)))
