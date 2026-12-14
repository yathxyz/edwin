;;; thread-layout.scm --- pure presentation of one daemon thread page -*- scheme -*-

;; Layout can reorder and pad copied facts. The host checks their contents
;; and anchors each row with its own id, name and wait reason.
(define (%threads-pad text width)
  (string-append text (make-string (max 0 (- width (string-length text))))))

(define (%threads-row index row)
  (vector index
          (%threads-pad (vector-ref row 1) 10)
          (%threads-pad (vector-ref row 2) 10)
          (%threads-pad (vector-ref row 3) 11)
          (%threads-pad (format "~a ms" (vector-ref row 4)) 11)
          (number->string (vector-ref row 5))))

(define (%threads-layout total start rows)
  (let collect ((i (- (vector-length rows) 1)) (order '()))
    (if (< i 0)
        (vector (vector (format "~a thread~a — page ~a" total (if (= total 1) "" "s") (+ 1 (quotient start 32)))
                        "RET visit, d debugger, i interrupt; [/] pages; list-threads refreshes"
                        (string-append (%threads-pad "id: name / waiting for" 34) " │ state      kind       client      runnable    held"))
                (list->vector order))
        (collect (- i 1) (cons (%threads-row i (vector-ref rows i)) order)))))
