;;; strudel.scm --- optional browser music for Markdown fences

(require 'babel)

(define strudel-library #f
  "File beside the page or URL of a browser Strudel library (or Strudel runner).")

(define (strudel--browser-only)
  "Explain why playback is unavailable outside a browser."
  "Strudel sound needs the browser. Open the note in Edwin's web editor or a Strudel-enabled shared page.")

(define-command (strudel-stop)
  "Silence Strudel in this browser page."
  (interactive) (:where 'frame)
  (if (bound? '%strudel-stop) (%strudel-stop) (message "~a" (strudel--browser-only))))

(babel-define-executor "strudel"
                       (lambda (code block bindings env) (cons 'error (strudel--browser-only))))

(when (bound? '%strudel-run)
  (babel-define-frame-executor "strudel" %strudel-run strudel-stop))

(provide 'strudel)
