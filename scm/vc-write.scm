;;; Ask only the host's own question for a version-control plan and pass on
;;; its answer; a plan that asks nothing commits with apply. A refusal from
;;; prepare is returned as it is.
(define (vc-write-run view op targets options)
  (let ((plan (vc-write-prepare view op targets options)))
    (if (vc-outcome-kind plan)
        plan
        (let ((question (%vc-write-question plan)))
          (vc-write-commit! plan (if question
                                     (%vc-write-answer plan question)
                                     'apply))))))
