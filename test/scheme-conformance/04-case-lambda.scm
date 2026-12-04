;; (scheme case-lambda), section 4.2.9.
(check "case-lambda selects the first matching argument list" '(empty one (1 2 (3 4)))
  (let ((f (case-lambda
             (() 'empty)
             ((a) 'one)
             ((a b . more) (list a b more))
             (all 'fallback))))
    (list (f) (f 'x) (f 1 2 3 4))))
