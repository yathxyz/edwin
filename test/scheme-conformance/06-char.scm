;; (scheme char), sections 6.6 and 6.7.
(check "character classes and ASCII digit-value" '(#t #t #t #t #t 4 #f)
  (list (char-alphabetic? #\Q) (char-whitespace? #\space) (char-numeric? #\4)
        (char-upper-case? #\Q) (char-lower-case? #\q) (digit-value #\4) (digit-value #\a)))
(check "character comparison chains compare every folded character" '(#f #t #t #t #t)
  (list (char-ci=? #\A #\a #\b) (char-ci<? #\a #\B #\c)
        (char-ci>? #\c #\B #\a) (char-ci<=? #\A #\a #\b)
        (char-ci>=? #\c #\B #\b)))
(check "string comparison chains compare every folded string" '(#f #t #t #t #t)
  (list (string-ci=? "a" "A" "b") (string-ci<? "a" "B" "c")
        (string-ci>? "c" "B" "a") (string-ci<=? "a" "A" "b")
        (string-ci>=? "c" "B" "b")))
(check "simple folding stays one character" '(#\s #\x3c3 #\xdf #\x131)
  (map char-foldcase '(#\S #\x3c2 #\xdf #\x131)))
(check "full folding expands characters and is independent of word boundaries" #t
  (and (string=? (string-foldcase "Stra\xdf;e") "strasse")
       (string-ci=? "A\x3a3;" "a\x3c3;" "a\x3c2;")
       (string-ci=? "\x1e9e;" "ss")
       (not (string-ci=? "I" "\x131;"))))
(expected-difference "classify Unicode characters by their derived properties"
  "Edwin uses general categories and a whitespace approximation for character predicates."
  '(#t #f #t #t #t)
  (list (char-alphabetic? #\x345) (char-numeric? #\xb2) (char-whitespace? #\x85)
        (char-upper-case? #\x2160) (char-lower-case? #\x2170)))
(expected-difference "digit-value accepts non-ASCII decimal digits"
  "Edwin's digit-value recognizes only ASCII digits." 4 (digit-value #\x664))
(expected-difference "char-upcase does not truncate a multicharacter mapping"
  "Edwin's char-upcase takes the first character of a full uppercase mapping."
  #\xfb03 (char-upcase #\xfb03))
