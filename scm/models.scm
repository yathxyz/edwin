;;; models.scm --- gptel in the server image: backends, requests and streaming (spec §12.3)  -*- scheme -*-
;;
;; Loaded by server/models.mts into the server image only. The primitives it wraps are server-only
;; (R4.49): credential, http-request, %model-request, %model-stream, %model-usage.
;;
;; Backends are objects (R12.1). The module defines `anthropic` from edit.json `models` (R12.3); edwind loads
;; init.scm after this file (it provides the feature `models`), so init.scm may add more and change gptel-backend.
;; Frames and the desktop program read the same init.scm without this file, so keep these forms under the guard:
;;
;;   (when (featurep 'models)
;;     (gptel-make-openai "local" :host "localhost:11434" :protocol "http"
;;       :models '("qwen3:8b") :tiers '((default . "qwen3:8b")))
;;     (gptel-make-anthropic "mine" :key (credential "anthropic-api-key") :models '("claude-opus-5-5"))
;;     (set! gptel-backend "local"))
;;
;; Keys are never typed here (R12.2): :key takes only a (credential NAME) handle, which prints as
;; #<credential NAME> and which only http-request can turn into a header, on the backend's own origin. NAME is a
;; LoadCredential name that edit.json binds to an origin (models.credentials.NAME.origin, or a backend's
;; credential); no form binds one, so Scheme sends a key nowhere the configuration did not name.
;;
;; gptel-request sends a prompt and streams the answer into a buffer or to a callback on a background thread
;; attributed to the agent gptel:<backend> (R12.9), so every frame sees it stream and undo-writer undoes it.
;; The commands on top of it (gptel-send, gptel-abort, model-usage) are in gptel.scm, which frames load too.

(define (gptel-backend-info . backend)
  "An alist describing BACKEND (default the current one): name kind url origin credential models tiers usable."
  (%backend-info (if (pair? backend) (car backend) (%current-backend))))

(define (gptel--plist-get keys key . default)
  (let loop ((k keys))
    (cond ((or (null? k) (null? (cdr k))) (if (pair? default) (car default) #f))
          ((eq? (car k) key) (cadr k))
          (else (loop (cddr k))))))

(define (gptel--request-alist prompt keys)
  (let ((alist '()))
    (define (put! name value) (if value (set! alist (cons (cons name value) alist))))
    (if (string? prompt) (put! 'prompt prompt) (put! 'messages prompt))
    (put! 'source (gptel--plist-get keys ':source))
    (put! 'project (gptel--plist-get keys ':project))
    (put! 'system (gptel--plist-get keys ':system))
    (put! 'model (gptel--plist-get keys ':model))
    (put! 'tier (gptel--plist-get keys ':tier))
    (put! 'max-tokens (gptel--plist-get keys ':max-tokens))
    (put! 'effort (gptel--plist-get keys ':effort))
    (put! 'temperature (gptel--plist-get keys ':temperature))
    (put! 'caller (gptel--plist-get keys ':caller "gptel"))
    alist))

;; The conditions of this layer: credential-origin (R14.4) and cancelled (a request stopped by cancel or
;; gptel-abort), both errors, with the predicates credential-origin? and cancelled?.
(define-condition-type credential-origin error)
(define-condition-type cancelled error)

(define (gptel-request prompt . keys)
  "Send PROMPT (a string, or a list of ((role . \"user\") (content . \"...\")) alists) to the current backend.
Keys: :backend NAME, :model, :tier, :system, :max-tokens, :effort, :temperature, :caller,
:source (the ai-region snapshot for a string prompt), :project (canonical source root),
:buffer B and :position P (a marker or position: the answer streams in there), :separator (inserted
with the first nonempty answer text), :stream (lambda (text) ...)
(the cumulative text as it arrives), :callback (lambda (result) ...) (the result alist when done, or #f on
error, with the condition as the second argument). Without :buffer, :stream or :callback it waits for the
answer and returns the result alist. Otherwise it returns the background thread."
  (gptel--request prompt keys #f))

(define (gptel--request prompt keys finish-in-buffer)
  (let* ((backend (or (gptel--plist-get keys ':backend) (%current-backend)))
         (request (gptel--request-alist prompt keys))
         (buffer (gptel--plist-get keys ':buffer))
         (position (gptel--plist-get keys ':position))
         (separator (gptel--plist-get keys ':separator ""))
         (on-stream (gptel--plist-get keys ':stream))
         (callback (gptel--plist-get keys ':callback)))
    (if (and (not buffer) (not on-stream) (not callback))
        (%model-request backend request #f)
        (let* ((buf (and buffer (if (bufferp buffer) buffer (get-buffer-create buffer))))
               (marker (and buf (with-current-buffer buf
                                  (copy-marker (if position (if (number? position) position (marker-position position)) (point)) #t))))
               (inserted 0)
               (inserted-text ""))
          (define (on-text text)
            (when on-stream (on-stream text))
            (when (and marker (> (string-length text) inserted))
              (let ((delta (substring text inserted (string-length text))))
                (%ai-destination-write marker (if (= inserted 0) (string-append separator delta) delta)))
              (set! inserted (string-length text))
              (when finish-in-buffer (set! inserted-text text))))
          (define (finish result condition)
            (when (and marker finish-in-buffer (> inserted 0))
              (finish-in-buffer marker inserted-text condition))
            (when callback (callback result condition)))
          (%model-stream backend request on-text
                         (lambda (result) (finish result #f))
                         (lambda (condition) (finish #f condition))
                         marker)))))

(define (model-usage-summary . days)
  "The usage of the last DAYS days (default 30) as an alist (R12.14)."
  (%model-usage (if (pair? days) (car days) 30)))

(provide 'models)
;;; models.scm ends here
