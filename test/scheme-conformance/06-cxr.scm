;; (scheme cxr), section 6.4. Number the leaves from left to right.
(define (conformance-cxr-tree depth start)
  (if (= depth 0) start
      (cons (conformance-cxr-tree (- depth 1) start)
            (conformance-cxr-tree (- depth 1) (+ start (expt 2 (- depth 1)))))))
(check "all eight three-level pair accessors" '(0 4 2 6 1 5 3 7)
  (let ((tree (conformance-cxr-tree 3 0)))
    (map (lambda (f) (f tree)) (list caaar caadr cadar caddr cdaar cdadr cddar cdddr))))
(check "all sixteen four-level pair accessors" '(0 8 4 12 2 10 6 14 1 9 5 13 3 11 7 15)
  (let ((tree (conformance-cxr-tree 4 0)))
    (map (lambda (f) (f tree))
         (list caaaar caaadr caadar caaddr cadaar cadadr caddar cadddr
               cdaaar cdaadr cdadar cdaddr cddaar cddadr cdddar cddddr))))
