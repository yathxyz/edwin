;; Load this first. All comparisons, including expected differences, run in Scheme.
(define conformance-passed 0)
(define conformance-differed 0)
(define conformance-failures '())

(define (check-result name reason want thunk)
  (define (record conforms got)
    (cond ((and conforms reason)
           (set! conformance-failures
                 (cons (list name "unexpectedly conforms" reason) conformance-failures)))
          (conforms (set! conformance-passed (+ conformance-passed 1)))
          (reason (set! conformance-differed (+ conformance-differed 1)))
          (else (set! conformance-failures
                      (cons (list name 'expected want 'got got) conformance-failures)))))
  (guard (e (else (record #f (if (error-object? e) (error-object-message e) e))))
    (let ((got (thunk))) (record (equal? want got) got))))

(define-syntax check
  (syntax-rules () ((_ name want expr)
                    (check-result name #f want (lambda () expr)))))
(define-syntax expected-difference
  (syntax-rules () ((_ name reason want expr)
                    (check-result name reason want (lambda () expr)))))
