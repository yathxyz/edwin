;;; models.scm --- the errors of the model layer  -*- scheme -*-
;;
;; Loaded by standalone Edwin and edwind once their model primitives are there. An init.scm that attached
;; frames read too guards its backends with (featurep 'models).

;; credential-origin: a key was about to go to another origin than its own. cancelled: a request was stopped.
(define-condition-type credential-origin error)
(define-condition-type cancelled error)

(provide 'models)
;;; models.scm ends here
