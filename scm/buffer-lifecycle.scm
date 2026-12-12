;;; Command policy can decline a plan or ask the question it was issued. A
;;; boolean, a previous answer, and a different prompt are not consent.
(define (buffer-lifecycle--decide plan)
  (let ((question (%buffer-lifecycle-question plan)))
    (if question
        (%buffer-lifecycle-then (%buffer-lifecycle-answer plan question)
                                (lambda (answer) (buffer-lifecycle-commit! plan answer)))
        (buffer-lifecycle-commit! plan 'apply))))

(define (buffer-lifecycle--run buffer op options)
  (let ((result (%buffer-lifecycle-then (buffer-lifecycle-prepare buffer op options)
                                        buffer-lifecycle--decide)))
    (if (and (eq? op 'save) (not (eq? options 'terminal)))
        (%buffer-lifecycle-save-result buffer result)
        result)))
