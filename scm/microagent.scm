;;; microagent.scm --- A Markdown page for a conversation with a model  -*- scheme -*-
(require 'ai-chat)

(define-derived-mode microagent-mode markdown-mode "Microagent"
  "A Markdown page where every turn stands between comments, so that the file is the whole conversation."
  (setq-local ai-chat-mark-turns #t)
  (setq-local ai-chat-include-tool-results #t))

(define-command (microagent)
  "Go to the conversation page."
  (interactive)
  (let ((buffer (get-buffer-create "*Microagent*")))
    (switch-to-buffer buffer)
    (unless (derived-mode-p 'microagent-mode) (microagent-mode))
    (goto-char (point-max))
    (when (and evil-state (not (eq? evil-state 'insert))) (evil-insert-state))))

(when (bound? 'evil-insert-state-map)
  (evil-define-key '(normal visual) 'global "SPC g a" 'microagent)
  (define-key evil-normal-state-map "C-c c" 'microagent))

(provide 'microagent)
;;; microagent.scm ends here
