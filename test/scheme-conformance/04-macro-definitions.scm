;; Sections 4.3 and 5.3: definitions in macro expansions share the body scope.
(define-syntax conformance-def
  (syntax-rules () ((_ name rhs) (define name rhs))))
(check "a generated definition binds an earlier internal procedure body" 42
  (let ()
    (define (read-x) x)
    (conformance-def x 41)
    (set! x 42)
    (read-x)))

(define-syntax conformance-install-getter
  (syntax-rules ()
    ((_ getter)
     (begin (define (getter) hidden) (conformance-def hidden 42)))))
(conformance-install-getter conformance-read-hidden)
(check "a generated top-level definition binds an earlier private reference" 42
  (conformance-read-hidden))

(check "generated syntax and nested begins contribute to one definition prefix" '(first second)
  (let ((order '()))
    (let-syntax ((install (syntax-rules ()
                            ((_ name) (define-syntax name
                                        (syntax-rules () ((_ id init) (define id init))))))))
      (define (read-both) (list a b))
      (begin
        (install def)
        (begin (def a (begin (set! order '(first)) (car order))))
        (def b (if (equal? order '(first)) 'second 'out-of-order)))
      (read-both))))

(check "an earlier procedure body uses a generated internal keyword" 42
  (let-syntax ((install (syntax-rules ()
                          ((_ key) (define-syntax key (syntax-rules () ((_) 42)))))))
    (define (read-answer) (answer))
    (install answer)
    (read-answer)))

(check "one macro argument can expand under two distinct local keywords" '(1 2)
  (let-syntax ((twice
                (syntax-rules ()
                  ((_ key expr)
                   (list (let-syntax ((key (syntax-rules () ((_) 1)))) expr)
                         (let-syntax ((key (syntax-rules () ((_) 2)))) expr))))))
    (define (f) (twice pick (pick)))
    (f)))
