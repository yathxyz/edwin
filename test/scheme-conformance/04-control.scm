;; (scheme base), sections 4.2, 4.3 and 6.10: bindings, macros, and control.
(check "let-values uses the outer bindings for every producer" '(1 9)
  (let ((x 9))
    (let-values (((x) 1) ((y) x)) (list x y))))
(check "let*-values permits sequential shadowing and dotted formals" '(2 (3 4) 1)
  (let*-values (((x saved) (values 1 1))
                ((x . rest) (values (+ x 1) 3 4)))
    (list x rest saved)))
(check "let*-values with zero bindings" 7 (let*-values () 7))
(check "case arrow receives the matched key" 10
  (case 5 ((3 5) => (lambda (n) (* n 2))) (else 0)))
(check "call-with-values can deliver no values" '()
  (call-with-values (lambda () (values)) list))
(check "call/cc escapes its active call" 5
  (+ 2 (call/cc (lambda (return) (+ 100 (return 3))))))
(expected-difference "a continuation can resume a returned call/cc"
  "Edwin continuations can escape an active call, but cannot re-enter a returned one." #t
  (call/cc
    (lambda (stop)
      (let ((again #f) (resumed #f))
        (dynamic-wind
          (lambda () #f)
          (lambda ()
            (if (call/cc (lambda (k) (set! again k) #f))
                (begin (set! resumed #t) #t)
                (again #t)))
          (lambda () (if (not resumed) (stop #f))))))))

(define conformance-free-value 'global)
(define-syntax conformance-get-global
  (syntax-rules () ((_) conformance-free-value)))
(check "a global free macro identifier survives use-site shadowing" 'global
  (let ((conformance-free-value 'local)) (conformance-get-global)))
(check "an introduced macro temporary does not capture user code" 12
  (let-syntax ((or-once (syntax-rules ()
                          ((_ x y) (let ((tmp x)) (if tmp tmp y))))))
    (let ((tmp 12)) (or-once #f tmp))))
(expected-difference "a local free macro identifier uses its definition frame"
  "Edwin resolves the defining slot but may read it from the use-site frame." 'definition
  (let ((value 'definition))
    (let-syntax ((get-value (syntax-rules () ((_) value))))
      (let ((value 'use)) (get-value)))))
(expected-difference "syntax-rules literals compare lexical bindings"
  "Edwin matches literal identifiers by name even when the binding is different." 'different
  (let ((marker #t))
    (let-syntax ((match-marker (syntax-rules (marker)
                                 ((_ marker) 'same)
                                 ((_ x) 'different))))
      (let ((marker #f)) (match-marker marker)))))
(expected-difference "cond-expand selects a feature clause"
  "Edwin has no R7RS feature-conditional syntax." 'ok
  (cond-expand (else 'ok)))
(expected-difference "features reports the R7RS language feature"
  "Edwin features lists provided modules, not language capabilities." #t
  (if (memq 'r7rs (features)) #t #f))
(expected-difference "guard predicates see the dynamic environment of guard"
  "Edwin runs guard predicates in the handler before unwinding." 'outside
  (let ((p (make-parameter 'outside)))
    (guard (e ((eq? (p) 'outside) 'outside) (else 'inside))
      (parameterize ((p 'inside)) (raise 'test)))))
