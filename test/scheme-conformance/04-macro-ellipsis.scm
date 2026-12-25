;; (scheme base) 4.3.2: identifiers in generated rules and ellipsis templates.
(check "a generated literal declaration does not turn an introduced pattern variable into a literal"
  '(#t #t)
  (let ((tag #t))
    (let-syntax ((make
                   (syntax-rules ()
                     ((_ name literal)
                      (define-syntax name
                        (syntax-rules (literal)
                          ((_ tag) #t)
                          ((_ _) #f)))))))
      (make probe tag)
      (list (probe tag) (probe other)))))

(check "an escaped ellipsis binder does not capture the caller's ellipsis" 1
  (let ()
    (define-syntax with-dots
      (syntax-rules () ((_ body) (let (((... ...) 2)) body))))
    (let ((... 1)) (with-dots ...))))

(check "an explicit ellipsis matches a vector prefix and preserves a dotted tail"
  '((1 2) 3 4 5)
  (let ()
    (define-syntax split
      (syntax-rules !!! ()
        ((_ #(item !!! last) (head . tail))
         (list '(item !!!) 'last 'head 'tail))))
    (split #(1 2 3) (4 . 5))))

(check "an explicit ellipsis in a vector at the tail of an improper list" '(z . #(1 2))
  (let-syntax ((tails (syntax-rules ::: ()
                        ((_ (a . #(x :::))) '(a . #(x :::))))))
    (tails (z . #(1 2)))))

(check "an escaped explicit marker does not capture the caller's marker" 1
  (let-syntax ((with-marker (syntax-rules !!! () ((_ body) (let (((!!! !!!) 2)) body)))))
    (let ((!!! 1)) (with-marker !!!))))

(check "the default ellipsis is an ordinary variable with an explicit marker" '#(1 2 3)
  (let-syntax ((collect (syntax-rules !!! () ((_ #(... !!!)) #(... !!!)))))
    (collect #(1 2 3))))

(check "a generated explicit marker is distinct from a same-spelled pattern variable"
  '((1 2) #f)
  (let ((!!! #t))
    (let-syntax ((make
                   (syntax-rules ()
                     ((_ name marker)
                      (define-syntax name
                        (syntax-rules marker ()
                          ((_ x !!!) (list 'x '!!!))
                          ((_ . z) #f)))))))
      (make choose !!!)
      (list (choose 1 2) (choose 1 2 3)))))

(check "repeating one variable with unrelated fixed bindings" '(1 2 3)
  (let ()
    (define-syntax keep
      (syntax-rules () ((_ a b c x ...) (list x ...))))
    (keep 0 0 0 1 2 3)))

(check "nested explicit ellipses restore repeated bindings for sibling templates"
  '((a (1 2)) (b ()) (c (3)) (1 2) () (3))
  (let-syntax ((rows
                 (syntax-rules ::: ()
                   ((_ ((label x :::) :::))
                    (list (list 'label (list 'x :::)) ::: (list 'x :::) :::)))))
    (rows ((a 1 2) (b) (c 3)))))

(check "a literal ellipsis is a literal in the template also"
  '(1 ...)
  (let-syntax ((dots (syntax-rules (...) ((_ x ...) '(x ...)))))
    (dots 1 ...)))

(check "a literal that is the explicit ellipsis is a literal"
  '(1 :::)
  (let-syntax ((dots (syntax-rules ::: (:::) ((_ x :::) '(x :::)))))
    (dots 1 :::)))

(check "sequences of different lengths under one ellipsis are an error"
  'syntax-error
  (guard (e (#t (condition-type/name (condition/type e))))
    (eval '(let-syntax ((pair-up (syntax-rules () ((_ (a ...) (b ...)) '((a b) ...)))))
             (pair-up (1 2 3) (4 5)))
          (interaction-environment))))
