;; 6.11 Exceptions, 6.13 Input and output
(check "error preserves the message and the original irritants"
       '(#t "save failed" #t ("filename" (2)))
       (let ((item (list 2)))
         (guard (e (else (list (error-object? e) (error-object-message e)
                               (eq? item (cadr (error-object-irritants e)))
                               (error-object-irritants e))))
           (error "save failed" "filename" item))))
(check "raise need not raise an error object" '(note #f)
       (guard (e (else (list e (error-object? e)))) (raise 'note)))
(check "a malformed datum raises a read error" #t
       (guard (e (else (read-error? e))) (read (open-input-string "(unfinished"))))
(check "call-with-port returns the procedure's values, then closes the port" '(#\a #\b #f)
       (let ((p (open-input-string "ab")))
         (call-with-values
           (lambda () (call-with-port p (lambda (p) (let ((a (read-char p))) (values a (read-char p))))))
           (lambda (a b) (list a b (input-port-open? p))))))
(check "escaping call-with-port keeps the port usable" #\b
       (let ((p (open-input-string "ab")))
         (call/cc (lambda (out) (call-with-port p (lambda (p) (out (read-char p))))))
         (read-char p)))
(check "peek and read leave the next datum on the port" '(#\a #\a (b c) #t)
       (let* ((p (open-input-string "a (b c)")) (peeked (peek-char p))
              (first (read-char p)) (datum (read p)))
         (list peeked first datum (eof-object? (read p)))))
(check "flush-output-port on a parameterized string port" "ab"
       (let ((p (open-output-string)))
         (parameterize ((current-output-port p))
           (display "a") (flush-output-port) (write-char #\b) (flush-output-port p))
         (get-output-string p)))
(expected-difference "write preserves inexactness on reading back a whole float"
                     "Edwin writes 100.0 as 100, an exact integer." #t
                     (let ((p (open-output-string)))
                       (write 100.0 p)
                       (inexact? (read (open-input-string (get-output-string p))))))
(expected-difference "read a bytevector literal"
                     "There are no bytevectors or binary ports." 255
                     (bytevector-u8-ref (read (open-input-string "#u8(0 255)")) 1))
(expected-difference "binary output ports collect bytes"
                     "Edwin ports transport text, not bytes." '(#t 254)
                     (let ((p (open-output-bytevector)))
                       (write-u8 254 p)
                       (list (binary-port? p) (bytevector-u8-ref (get-output-bytevector p) 0))))
