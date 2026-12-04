(define-library (fixtures probe)
  (import (scheme base))
  (export suite-probe)
  (begin (define (suite-probe) 'from-library)))
