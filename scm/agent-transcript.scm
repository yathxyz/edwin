;;; Agent transcripts: folds, moving between prompts, tool locations and diffs. The host keeps the journal,
;;; the spans, the fold choices and the hub. Scheme reads pages of at most 64 span records, each tagged with the
;;; serial of the publication it came from, and starts again when a page or a fold meets a newer one.

;; A record: #(ID SEQ KIND START END FOLD-START FOLD-END FOLDED? LOCATIONS DIFFS), with one-based positions.
(define (agent--start r) (vector-ref r 3))
(define (agent--end r) (vector-ref r 4))
(define (agent--fold-start r) (vector-ref r 5))
(define (agent--fold-end r) (vector-ref r 6))
(define agent--retries 8)

;; Call (F VIEW PAGE SERIAL) with BUFFER current. (PAGE FROM COUNT) gives the records from index FROM. F runs
;; again on a fresh view if a page, or a fold F asks for, belongs to a later publication than the first page.
(define (agent--consistently buffer f)
  (with-current-buffer buffer
    (let retry ((tries 0))
      (when (= tries agent--retries) (user-error "The transcript kept changing; try again"))
      (let ((view (agent-view buffer)) (serial #f))
        (unless view (user-error "Not an agent transcript"))
        (guard (e ((eq? e 'agent--stale) (retry (+ tries 1))))
          (f (vector-ref view 0)
             (lambda (from count . kind)
               (let ((page (apply agent-spans (vector-ref view 0) from count kind)))
                 (unless serial (set! serial (vector-ref page 0)))
                 (unless (= serial (vector-ref page 0)) (raise 'agent--stale))
                 page))
             (lambda () (or serial (vector-ref view 4)))))))))
(define (agent--fold view serial choices)
  (when (eq? (agent-fold view serial choices) 'stale) (raise 'agent--stale)))

;; (PAGE FROM COUNT [KIND]) gives up to |COUNT| records from index FROM, or before it when COUNT is negative.
(define (agent--record page i) (vector-ref (vector-ref (page i 1) 2) 0))
;; The index of the first span starting after POS, or at POS when AT? is true.
(define (agent--after page pos at?)
  (let loop ((lo 0) (hi (vector-ref (page 0 0) 1)))
    (if (>= lo hi) lo
        (let* ((mid (quotient (+ lo hi) 2)) (s (agent--start (agent--record page mid))))
          (if (if at? (< s pos) (<= s pos)) (loop (+ mid 1) hi) (loop lo mid))))))
(define (agent--span-at page pos)
  (let ((i (agent--after page pos #f)))
    (and (> i 0) (let ((r (agent--record page (- i 1)))) (and (< pos (agent--end r)) r)))))

(define (agent--buffer buffer)
  (cond ((not buffer) (current-buffer))
        ((and (buffer? buffer) (memq buffer (buffer-list))) buffer)
        (else (user-error "Open the transcript buffer before calling its presentation commands"))))
(define (agent--position position)
  (cond ((not position) (point))
        ((and (exact-integer? position) (<= (point-min) position (point-max))) position)
        (else (user-error "Transcript position must be a one-based buffer position"))))
;; Closing a fold that holds point puts point on its summary, not in hidden text.
(define (agent--leave-fold r)
  (when (and r (agent--fold-start r) (> (point) (agent--fold-start r)) (<= (point) (agent--fold-end r)))
    (goto-char (agent--start r))))

(define-command (agent-session-toggle-fold #!optional buffer position)
  "Toggle the structural transcript block at point or POSITION in BUFFER (TAB)."
  (interactive)
  (agent--consistently
   (agent--buffer buffer)
   (lambda (view page serial)
     (let ((r (agent--span-at page (agent--position position))))
       (unless (and r (agent--fold-start r)) (user-error "No foldable transcript block here"))
       (let ((close? (not (vector-ref r 7))))
         (agent--fold view (serial) (list (cons (vector-ref r 0) close?)))
         (when close? (agent--leave-fold r))))))
  #f)

(define (agent--set-folds buffer close?)
  (agent--consistently
   buffer
   (lambda (view page serial)
     (agent-fold-all view close?)
     (when close? (agent--leave-fold (agent--span-at page (point))))))
  #f)
(define-command (agent-session-open-folds #!optional buffer)
  "Open all structural transcript folds in BUFFER or the current transcript."
  (interactive)
  (agent--set-folds (agent--buffer buffer) #f))
(define-command (agent-session-close-folds #!optional buffer)
  "Close all structural transcript folds in BUFFER or the current transcript."
  (interactive)
  (agent--set-folds (agent--buffer buffer) #t))

(define (agent--go-prompt buffer position back?)
  (agent--consistently
   buffer
   (lambda (view page serial)
     (let* ((pos (agent--position position))
            (rs (vector-ref (page (agent--after page pos back?) (if back? -1 1) 'prompt) 2))
            (r (and (> (vector-length rs) 0) (vector-ref rs 0))))
       (unless r (user-error (if back? "No previous prompt" "No next prompt")))
       (goto-char (agent--start r)))))
  #f)
(define-command (agent-session-next-prompt #!optional buffer position)
  "Go to the next structural prompt from POSITION in BUFFER (] ])."
  (interactive)
  (agent--go-prompt (agent--buffer buffer) position #f))
(define-command (agent-session-previous-prompt #!optional buffer position)
  "Go to the previous structural prompt from POSITION in BUFFER ([ [)."
  (interactive)
  (agent--go-prompt (agent--buffer buffer) position #t))

;; Tool paths are labels: the host checks the tool and location again when one is visited.
(define-command (agent-session-visit-location)
  "Visit a tool’s structural file location (RET). Remote-agent paths are not local files."
  (interactive)
  (let retry ((tries 0))
    (when (= tries agent--retries) (user-error "The transcript kept changing; try again"))
    (let* ((view (or (agent-view) (user-error "Not an agent transcript")))
           (tool (agent-tool (vector-ref view 0)))
           (locations (if tool (vector->list (vector-ref tool 2)) '())))
      (when (null? locations) (user-error "No tool file location here"))
      (let* ((labels (let number ((ls locations) (i 1))
                       (if (null? ls) '()
                           (cons (format #f "~a: ~a~a" i (vector-ref (car ls) 0)
                                         (if (vector-ref (car ls) 1) (format #f ":~a" (vector-ref (car ls) 1)) ""))
                                 (number (cdr ls) (+ i 1))))))
             (choice (if (null? (cdr labels)) (car labels) (completing-read "Tool location: " labels #f #t (car labels))))
             (index (list-index (lambda (l) (equal? l choice)) labels)))
        (when (eq? (agent-visit-location (vector-ref view 0) (vector-ref tool 0) index) 'stale)
          (retry (+ tries 1))))))
  #f)

(define (agent--text s e missing) (if (and s e) (buffer-substring s e) missing))
(define-command (agent-session-diff)
  "Show every supplied structural diff for the tool at point, including earlier versions (d)."
  (interactive)
  (let* ((view (or (agent-view) (user-error "Not an agent transcript")))
         (tool (agent-tool (vector-ref view 0)))
         (diffs (if tool (vector->list (vector-ref tool 3)) '())))
    (when (null? diffs) (user-error "No tool diff here"))
    (%agent-show-diff
     (vector-ref view 0) (vector-ref tool 1)
     (apply string-append
            "# Tool diffs: " (vector-ref view 1) " #" (number->string (vector-ref tool 1)) "\n\n"
            (map (lambda (d)
                   (string-append "## " (vector-ref d 0) "\n\n### Old text\n" (agent--text (vector-ref d 1) (vector-ref d 2) "(no old text)")
                                  "\n\n### New text\n" (agent--text (vector-ref d 3) (vector-ref d 4) "(no new text)") "\n\n"))
                 diffs))))
  #f)

(set-command-cooperative! 'agent-session-visit-location)
(for-each (lambda (c) (put c 'evil-repeat 'abort))
          '(agent-session-toggle-fold agent-session-open-folds agent-session-close-folds agent-session-next-prompt
                                      agent-session-previous-prompt agent-session-visit-location agent-session-diff))
(for-each (lambda (binding) (define-key agent-transcript-mode-map (car binding) (cdr binding)))
          '(("TAB" . agent-session-toggle-fold) ("] ]" . agent-session-next-prompt) ("[ [" . agent-session-previous-prompt)
            ("RET" . agent-session-visit-location) ("d" . agent-session-diff)))
(provide 'agent-transcript)
