;; R7RS 6.13.3. Test output without depending on whitespace, label numbers,
;; or support for datum labels in the implementation's reader.
(define (written-by writer obj)
  (let ((out (open-output-string)))
    (writer obj out)
    (get-output-string out)))

;; The fixtures use only integers, pairs, vectors and ASCII identifiers, so
;; # followed by decimal digits unambiguously starts a datum label here.
(define (written-label-counts text)
  (let ((in (open-input-string text)))
    (let scan ((defined '()) (referenced '()))
      (let ((c (read-char in)))
        (cond ((eof-object? c) (list (length defined) (length referenced)))
              ((and (char=? c #\#) (char? (peek-char in)) (char-numeric? (peek-char in)))
               (let digits ((n 0) (c (read-char in)))
                 (cond ((eof-object? c) (error "incomplete datum label"))
                       ((char-numeric? c)
                        (digits (+ (* n 10) (- (char->integer c) (char->integer #\0))) (read-char in)))
                       ((and (char=? c #\=) (not (memv n defined)))
                        (scan (cons n defined) referenced))
                       ((and (char=? c #\#) (memv n defined))
                        (scan defined (if (memv n referenced) referenced (cons n referenced))))
                       (else (error "invalid datum label" n)))))
              (else (scan defined referenced)))))))

(check "write repeats acyclic sharing without labels" '((0 0) ((a b) (a b)))
  (let* ((p (list 'a 'b)) (text (written-by write (list p p))))
    (list (written-label-counts text) (read (open-input-string text)))))

(check "write-simple repeats acyclic sharing without labels" '((0 0) #(#(8) #(8)))
  (let* ((v (vector 8)) (text (written-by write-simple (vector v v))))
    (list (written-label-counts text) (read (open-input-string text)))))

(check "write labels a circular cdr" #t
  (let ((p (list 'a)))
    (set-cdr! p p)
    (>= (cadr (written-label-counts (written-by write p))) 1)))

(check "write labels a cycle through a pair car and a vector" #t
  (let* ((v (vector #f)) (p (list v)))
    (vector-set! v 0 p)
    (>= (cadr (written-label-counts (written-by write v))) 1)))

(check "write-shared labels shared tails and vectors separately" #t
  (let* ((tail (list 'x)) (v (vector 7))
         (data (list (cons 'quote tail) tail v v)))
    (>= (cadr (written-label-counts (written-by write-shared data))) 2)))

(check "write-shared distinguishes equality from sharing" 0
  (cadr (written-label-counts (written-by write-shared (list (list 1) (list 1))))))

(check "equal? compares the unfoldings of unequal length cycles" #t
  (let ((a (list 1)) (b (list 1 1)))
    (set-cdr! a a)
    (set-cdr! (cdr b) b)
    (equal? a b)))

(check "equal? finds a difference after a circular vector element" #f
  (let ((a (vector #f 1)) (b (vector #f 2)))
    (vector-set! a 0 a)
    (vector-set! b 0 b)
    (equal? a b)))

(expected-difference "read restores the identities denoted by datum labels"
  "Edwin writes datum labels but does not read them." #t
  (let* ((x (read (open-input-string "(#8=#(1) #8# #9=(a . #9#))")))
         (p (caddr x))
         (tail (list 'a))
         (text (written-by write-shared (list (cons 'quote tail) tail)))
         (graph (read (open-input-string text))))
    (and (eq? (car x) (cadr x)) (eq? p (cdr p))
         (eq? (cdr (car graph)) (cadr graph)))))
