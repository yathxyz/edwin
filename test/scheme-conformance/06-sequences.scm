;; 6.4 Pairs and lists
(check "list-copy returns non-pairs unchanged" '(#t ())
       (let ((v (vector 42))) (list (eq? v (list-copy v)) (list-copy '()))))
(check "list-copy copies only the spine" '(#t #t #t #t)
       (let* ((item (list 'original)) (tail (vector 'tail))
              (p (cons item (cons 2 tail))) (q (list-copy p)))
         (list (not (eq? p q)) (not (eq? (cdr p) (cdr q)))
               (eq? (car p) (car q)) (eq? tail (cddr q)))))
(check "list-set! changes a copied list without changing the source" '((1 2) (1 3))
       (let* ((source (list 1 2)) (copy (list-copy source)))
         (list-set! copy 1 3)
         (list source copy)))
(check "list-tail may return the dotted tail" 'end (list-tail '(one two . end) 2))
(check "list? distinguishes finite, improper and circular spines" '(#t #f #f)
       (let ((p (list 1 2 3)))
         (set-cdr! (cddr p) (cdr p))
         (list (list? '(1 2)) (list? '(1 . 2)) (list? p))))
(check "list-ref indexes a circular list" 'a
       (let ((p (list 'a 'b))) (set-cdr! (cdr p) p) (list-ref p 4)))

;; 6.7 Strings, 6.8 Vectors
(check "substring uses half-open bounds" '("bc" "")
       (list (substring "abcd" 1 3) (substring "abcd" 4 4)))
(check "string-copy bounds and defaults" '("abc" "bc" "b" "")
       (list (string-copy "abc") (string-copy "abc" 1)
             (string-copy "abc" 1 2) (string-copy "abc" 3)))
(check "string->list bounds and defaults" '("abc" "bc" "b" "")
       (map list->string (list (string->list "abc") (string->list "abc" 1)
                               (string->list "abc" 1 2) (string->list "abc" 3))))
(check "string->vector bounds and defaults" '(#(#\a #\b #\c) #(#\b #\c) #(#\b) #())
       (list (string->vector "abc") (string->vector "abc" 1)
             (string->vector "abc" 1 2) (string->vector "abc" 3)))
(check "vector->string needs characters only inside the range" '("bc" "bc" "b" "")
       (list (vector->string #(#\b #\c)) (vector->string #(0 #\b #\c) 1)
             (vector->string #(0 #\b 2) 1 2) (vector->string #(0) 1)))
(check "vector->list bounds and defaults" '((a b c) (b c) (b) ())
       (let ((v #(a b c)))
         (list (vector->list v) (vector->list v 1) (vector->list v 1 2) (vector->list v 3))))
(check "vector-copy bounds and defaults" '(#(a b c) #(b c) #(b) #())
       (let ((v #(a b c)))
         (list (vector-copy v) (vector-copy v 1) (vector-copy v 1 2) (vector-copy v 3))))
(check "vector-copy makes independent slots but shares their objects" '#(old)
       (let* ((v (vector (vector 'old))) (w (vector-copy v)))
         (vector-set! w 0 #f)
         (vector-ref v 0)))
(check "vector-fill! alters only its range" '#(a b b c)
       (let ((v (make-vector 4)))
         (vector-fill! v 'a) (vector-fill! v 'c 1) (vector-fill! v 'b 1 3)
         (vector-fill! v 'unused 4 4) v))
(check "vector-copy! ranges and defaults" '#(x a b c e f)
       (let ((v (make-vector 6 'x)))
         (vector-copy! v 1 #(a b)) (vector-copy! v 3 #(0 c) 1)
         (vector-copy! v 4 #(0 e f 3) 1 3) (vector-copy! v 6 #(0) 1) v))
(check "vector-copy! overlapping move right" '#(a a b c)
       (let ((v (vector 'a 'b 'c 'd))) (vector-copy! v 1 v 0 3) v))
(check "vector-copy! overlapping move left" '#(b c d d)
       (let ((v (vector 'a 'b 'c 'd))) (vector-copy! v 0 v 1) v))
(check "write-string bounds and defaults" "abcbcb"
       (let ((p (open-output-string)))
         (write-string "abc" p) (write-string "abc" p 1)
         (write-string "abc" p 1 2) (write-string "abc" p 3 3) (get-output-string p)))

;; 6.10 Control: map and for-each accept several sequences and stop at the shortest.
(check "map stops at a finite list next to a circular list" '(11 22 13)
       (let ((p (list 10 20))) (set-cdr! (cdr p) p) (map + p '(1 2 3))))
(check "for-each visits finite and circular lists in order" '((1 a) (2 b) (3 a))
       (let ((p (list 'a 'b)) (seen '()))
         (set-cdr! (cdr p) p)
         (for-each (lambda (n x) (set! seen (cons (list n x) seen))) '(1 2 3) p)
         (reverse seen)))
(check "vector-map stops at the shortest of three vectors" '#((1 a x) (2 b y))
       (vector-map list #(1 2 3 4) #(a b) #(x y z)))
(check "vector-map with an empty vector makes no calls" '#()
       (vector-map (lambda args (error "unexpected call")) #(1) #()))
(check "vector-for-each visits corresponding elements in order" '((a 1) (b 2))
       (let ((seen '()))
         (vector-for-each (lambda (x y) (set! seen (cons (list x y) seen))) #(a b) #(1 2 3))
         (reverse seen)))
(check "string-map stops at the shortest of three strings" "ab"
       (string-map (lambda (a b c) (if (char=? a b) a c)) "axz" "ayq" "!b"))
(check "string-map with an empty string makes no calls" ""
       (string-map (lambda args (error "unexpected call")) "abc" ""))
(check "string-for-each visits corresponding characters in order" '("a1" "b2")
       (let ((seen '()))
         (string-for-each (lambda (a b) (set! seen (cons (string a b) seen))) "abc" "12")
         (reverse seen)))

;; String iteration consumes whole characters. Numeric string indices in Edwin, however,
;; refer to UTF-16 code units, not Unicode scalar values. Make the test string at run time.
(expected-difference "string-length counts characters outside the BMP once"
                     "Edwin counts UTF-16 code units for string-length." 1
                     (string-length (string (integer->char #x1f600))))
(expected-difference "string-ref indexes characters after an astral character"
                     "Edwin uses UTF-16 offsets for indexed string access." #\z
                     (string-ref (string (integer->char #x1f600) #\z) 1))
(expected-difference "string ranges count characters outside the BMP once"
                     "Edwin uses UTF-16 offsets for string slice boundaries." "z"
                     (string-copy (string (integer->char #x1f600) #\z) 1 2))
(expected-difference "string-set! mutates a freshly constructed string"
                     "Edwin strings are immutable; string-set! is absent." "bx"
                     (let ((s (make-string 2 #\x))) (string-set! s 0 #\b) s))
(expected-difference "string-fill! mutates a slice of a fresh string"
                     "Edwin strings are immutable; string-fill! is absent." "abb"
                     (let ((s (make-string 3 #\a))) (string-fill! s #\b 1) s))
(expected-difference "string-copy! supports an overlapping copy"
                     "Edwin strings are immutable; string-copy! is absent." "aabc"
                     (let ((s (string-copy "abcd"))) (string-copy! s 1 s 0 3) s))
(expected-difference "a nonempty copied string has fresh identity"
                     "Edwin strings have value identity, not mutable locations." #f
                     (let ((s (make-string 3 #\a))) (eqv? s (string-copy s))))
