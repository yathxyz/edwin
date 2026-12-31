;;; microagent.scm --- A Markdown page for a conversation  -*- scheme -*-
;;
;; The page begins empty and is Markdown. Between the turns stand the comments of ai-chat, so the file is the whole
;; conversation. Here they are shown short, and the line above the text says what the next turn is sent with.
(require 'ai-chat)

;;;; The line above the text

(define (microagent--asked settings)
  (ai-chat-asked-model (append (if (memq (ai-chat-state) '(waiting writing tool)) (filter cdr (ai-chat-info)) '()) settings)
                       (or (ai-known-models) '())))
(define (microagent-model settings)
  "The provider and the model of the next turn, or of the answer that comes now."
  (let ((asked (microagent--asked settings))) (and (car asked) (ai-chat-model-label asked))))
(define (microagent-state settings)
  "What ai-chat-state gives, no-account when there is no model to ask, or no-model when none is chosen."
  (let ((models (ai-known-models)))
    (cond ((null? models) 'no-account)
          ((and models (not (car (microagent--asked settings)))) 'no-model)
          (else (ai-chat-state)))))
(define (microagent-preset settings) (assq-ref settings 'preset))
(define (microagent--count entries) (and (pair? entries) (length entries)))
(define (microagent-context settings)
  "How many buffers, regions and files are sent along."
  (and (assq-ref settings 'use-context) (microagent--count (ai-chat--context (assq-ref settings 'context)))))
(define (microagent-tools settings)
  "How many tools the model may use."
  (and (assq-ref settings 'use-tools) (microagent--count (assq-ref settings 'tools))))
(define (microagent--sum sent received)
  (let ((sum (+ (or sent 0) (or received 0)))) (and (> sum 0) sum)))
(define (microagent-answer-tokens settings)
  "The tokens sent and received for the last answer."
  (let ((info (ai-chat-info))) (microagent--sum (assq-ref info 'input-tokens) (assq-ref info 'output-tokens))))
(define (microagent-session-tokens settings)
  "The tokens sent and received for this page since it was opened."
  (microagent--sum (car (ai-chat-tokens)) (cdr (ai-chat-tokens))))

(define (microagent-header-line)
  "The line above a microagent page, made of the header rows of ai-chat-screen."
  (let ((settings (ai-chat-effective-settings '() microagent--comments)))
    (string-join
     (filter-map (lambda (part)
                   (let* ((value ((eval (car part)) settings))
                          (text (and value (if (string? (cadr part)) (cadr part) (assoc-ref (cdr part) value)))))
                     (and text (format #f text value))))
                 (ai-chat-screen-rows 'header))
     "   ")))

;; The settings that comments give the next turn, as in ai-chat-conversation. A long page takes a while to read, so that is
;; done a moment after the last change or motion, not each time the line is drawn.
(defvar-local microagent--comments '((comment) (topic)))
(defvar-local microagent--timer #f)
(defvar-local microagent--point #f)
(define (microagent--read-comments buffer)
  (when (memq buffer (buffer-list))
    (with-current-buffer buffer
      (let ((page (ai-chat-conversation)))
        (set! microagent--comments (list (assq 'comment page) (assq 'topic page)))))))
(define (microagent--changed . change)
  (when microagent--timer (cancel-timer microagent--timer))
  (set! microagent--timer (run-with-timer 0.2 #f microagent--read-comments (current-buffer))))
(define (microagent--moved)
  (unless (equal? (point) microagent--point)
    (set! microagent--point (point))
    (microagent--changed)))

;;;; The page

(define (microagent-comments)
  "The regexp of the comments that a microagent page shows short: those ai-chat-define-marker knows. ai:end is not shown at
all, nor is the id of a tool call."
  (string-append "^<!-- ai:(?:end|(" (string-join (map (lambda (marker) (symbol->string (car marker))) ai-chat-markers) "|")
                 ")(?: id=\"[^\"<>]*\")?((?: [a-z-]+=\"[^\"<>]*\")*)) -->\\s*$"))

(define (microagent-next-turn start end)
  "Leave an empty line below the answer that ends at END, and put point there unless you have moved it since you asked."
  (let* ((asked (marker-position (assq-ref (ai-chat-info) 'point))) (below (+ end 1))
         (here (= (point) asked))
         (windows (filter (lambda (window) (and (eq? (window-buffer window) (current-buffer)) (= (window-point window) asked))) (window-list))))
    (unless (and (< end (point-max)) (or (= below (point-max)) (eqv? (char-after below) #\newline)))
      (replace-region end end "\n" #t))
    (when here (goto-char below))
    (for-each (lambda (window) (set-window-point! window below)) windows)))

(define-derived-mode microagent-mode markdown-mode "Microagent"
  "A Markdown page where every turn stands between comments, so that the file is the whole conversation."
  (setq-local ai-chat-mark-turns #t)
  (setq-local ai-chat-include-tool-results #t)
  (setq-local ai-chat-post-response-functions '(#t microagent-next-turn))
  (setq-local markdown-comment-regexp 'microagent-comments)
  (setq-local header-line-format 'microagent-header-line)
  (setq-local after-change-functions '(microagent--changed #t))
  (setq-local post-command-hook '(microagent--moved #t))
  (microagent--read-comments (current-buffer)))

(define-command (microagent #!optional new)
  "Go to the end of the microagent page you used last, or to a new, empty one when there is none. With C-u always to a new one."
  (interactive "P")
  (let ((page (and (not new) (find (lambda (buffer) (with-current-buffer buffer (derived-mode-p 'microagent-mode))) (buffer-list)))))
    (switch-to-buffer (or page (generate-new-buffer-name "*Microagent*")))
    (unless page (microagent-mode))
    (goto-char (point-max))
    (when evil-state (evil-insert-state))))

(when (bound? 'evil-insert-state-map)
  (evil-define-key '(normal visual) 'global "SPC g a" 'microagent))

(provide 'microagent)
;;; microagent.scm ends here
