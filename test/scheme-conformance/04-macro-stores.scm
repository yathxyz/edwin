(check "calls of a macro-generated procedure read its internal definition" '(1 1)
  (let ()
    (define-syntax make
      (syntax-rules ()
        ((_) (lambda () (define cell 1) cell))))
    (define f (make))
    (list (f) (f))))
