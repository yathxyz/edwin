;;; Candidate 2, Sections: each prompt is a section, and in it what the agent did is sorted by kind, not by time.

(define (sections--turn s width n)
  (let* ((open? (ss-open? s n #f)) (calls (sn-calls n)) (failed (sn-errors n))
         (tail (append (list (dim (string-append "  " (calls-sum calls) "  " (span (sn-took n))))) (if (> failed 0) (list (cons (string-append "  " (number->string failed) " failed") 'session-bad)) '())))
         (lead (list (fold-sign (if open? 'open 'closed)) (dim (string-append (clock (sn-start n)) "  ")))))
    (cons (session-item (sn-key n) 0 n (if open? 'open 'closed)
                        (cons '() (if open? (flow (min width 100) lead (sn-text n) 'session-you #f) (list (one-line width lead (sn-text n) 'session-you tail)))))
          (if open? (append-map (lambda (c) (sections--part s width c)) (sn-children n)) '()))))
(define (sections--part s width n)
  (list (session-item (sn-key n) 1 n #f (list (one-line width (list (pad 1) "  ") (if (string=? (sn-text n) "") (calls-sum (sn-calls n)) (first-line (sn-text n))) #f '())))))
(define (sections--layout s width)
  (append-map (lambda (n) (if (sn-is? n 'turn) (sections--turn s width n) (sections--part s width n))) (sn-children session--main)))
(define-session-view! 2 'sections "Sections" "What each prompt led to, sorted by kind: the answer first, then edits, commands, reading and helpers."
  "TAB open" sections--layout)
