;; R7RS 4.1.2, 4.2.1, 4.3.2: distinguish syntax from ordinary identifiers and data.
(check "a local else is a cond test" 2
  (let ((else #f)) (cond (else 1) (#t 2))))
(check "a local => starts an ordinary cond clause body" 3
  (let ((=> #f)) (cond (#t => 3))))
(check "case respects a local =>" 3
  (let ((=> #f)) (case 'a ((a) => 3))))
(check "guard respects a local =>" 3
  (let ((=> #f)) (guard (e (e => 3)) (raise #t))))
(check "guard respects a local else" 2
  (let ((else #f)) (guard (e (else 1) (#t 2)) (raise 'bad))))
(check "a macro can introduce the auxiliary keyword under a local =>" 5
  (let-syntax ((send (syntax-rules () ((_ x f) (cond (x => f))))))
    (let ((=> #f)) (send 4 (lambda (n) (+ 1 n))))))

(define conformance-vector-x 'global)
(define conformance-vector-datum
  (let ((conformance-vector-x 'local))
    (let-syntax ((v (syntax-rules () ((_) #(conformance-vector-x |a b|)))))
      (v))))
(check "a vector template contains ordinary, writable symbols" '(#t "a b")
  (list (symbol? (vector-ref conformance-vector-datum 0))
        (let ((p (open-output-string)))
          (write (vector-ref conformance-vector-datum 1) p)
          (symbol->string (read (open-input-string (get-output-string p)))))))
(check "evaluating a vector element does not retain a lexical scope" 'global
  (eval (vector-ref conformance-vector-datum 0) (interaction-environment)))
(check "a vector used as macro input retains the literal's binding" 'definition
  (let ((tag 1))
    (let-syntax ((select (syntax-rules (tag)
                           ((_ #(tag)) 'definition) ((_ #(_)) 'other))))
      (let-syntax ((send (syntax-rules () ((_) (select #(tag))))))
        (let ((tag 2)) (send))))))
