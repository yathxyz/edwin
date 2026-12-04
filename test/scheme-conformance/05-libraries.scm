;; 5.2, 5.6. Imports and library declarations belong at top level, not in a thunk.
(expected-difference "import a renamed binding"
                     "Edwin uses a single initial environment, without import sets." 42
                     (begin (load "fixtures/import.scm")
                            (eval '(suite-add 19 23) (interaction-environment))))
(expected-difference "define a library and use its export"
                     "Edwin loads files by feature name, not R7RS libraries." 'from-library
                     (eval '(suite-probe) (environment '(fixtures probe))))
