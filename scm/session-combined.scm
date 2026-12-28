;;; Combined: the best of the other views in two panes. On the left your prompts, each with what came of it; / narrows them
;;; to what matches; on the right the whole entry point is on, or the time line (t) or the context (c), which go with the list.
;;; It is the view a session opens with. How it was left is kept for the next session and the next start.
(require 'session-panes)
(require 'session-search)

;;;; The list: a closed prompt says what came of it, an open one has a line for each entry
(define (combined--facts n)          ; 2 failed, 5 files changed, 11 commands, 2 helpers
  (let ((did (sn-did n)))
    (define (count k one many face) (if (= k 0) '() (list (list (cons (count-of k one many) face)))))
    (define (commas facts) (if (or (null? facts) (null? (cdr facts))) facts (cons (append (car facts) (list (dim ", "))) (commas (cdr facts)))))
    (if (not did) '()
        (commas (append (count (did-failed did) "failed" "failed" 'session-bad)
                        (count (did-files did) "file changed" "files changed" 'dired-dim)
                        (count (did-runs did) "command" "commands" 'dired-dim)
                        (count (did-helpers did) "helper" "helpers" 'dired-dim))))))
(define (combined--closed n width depth)
  (let* ((indent (max 0 (* 2 (- depth 1)))) (lead (list (make-string indent #\space) (dim "▸ ") (dim (string-append (clock (sn-start n)) " ")))) (lasted (sn-lasted n))
         (under (list (dim (string-append (string-pad-left (if lasted (span lasted) "") (+ indent 7)) " ")))) (blank (list (make-string (+ indent 8) #\space))) (answer (sn-answer n)))
    (append (let ((title (flow width lead (panes--title n) 'session-you #f))) (if (> (length title) 2) (brief width lead (sn-text n) 'session-you 2) title))
            (list (if answer (one-line width under (first-line answer) #f '()) (append under (if (sn-busy? n) (cdr panes--busy) (list (dim (sn-unanswered n)))))))
            (map (lambda (line) (append blank line)) (search-first--wrap (- width indent 8) (combined--facts n))))))
(define (combined--lines s)
  (lambda (n width depth fold)
    (ss-kept s 'lines (sn-key n) (list width depth fold (sn-busy? n)) (if (sn-busy? n) (floor (/ (current-time) 10)) (sn-tick n))
             (lambda () (if (and (sn-is? n 'turn) (eq? fold 'closed)) (combined--closed n width depth) (panes--lines n width depth fold))))))
(define (combined--all s width)
  (let* ((all (panes--listed s (sn-children (session-root)))) (now (and (pair? all) (last all))) (lines (combined--lines s)))
    (if (null? all) (list (session-item "empty" 0 #f #f (list (list (dim "Nothing was said here yet")))))
        (append-map (lambda (n) (panes--items s width n 0 (lambda (n) (or (eq? n now) (and (panes--open? n) (not (sn-is? n 'turn))))) lines)) all))))

;;;; The list narrowed: what matches, under its prompt, fork and helper
(define (combined--holds? n) (or (search-first--prompt? n) (sn-is? n 'branch 'helper)))
;; What stands there, by key: a hit, what holds one, or the entry that was gone to though it is none.
(define (combined--shown s near)
  (let ((hits (search-first--near-hits near)) (shown (make-string-hash-table)) (to (search-first--target s)))
    (define (add! n as) (unless (hash-table-contains? shown (sn-key n)) (hash-table-set! shown (sn-key n) as)))
    (define (hold! n)
      (let up ((n (sn-parent n))) (when (and n (not (hash-table-contains? shown (sn-key n)))) (when (combined--holds? n) (add! n 'holds)) (up (sn-parent n)))))
    (when to (ss-local! s 'gone-to (cons (ss-query s) to)))
    (for-each (lambda (n) (add! n 'hit)) hits)
    (for-each hold! hits)
    (let ((gone-to (ss-local s 'gone-to))) (when (and gone-to (string=? (car gone-to) (ss-query s))) (add! (cdr gone-to) 'gone-to) (hold! (cdr gone-to))))
    shown))
;; What to say of N: its title, or the line that has the words when the title has not, from where they are seen.
(define (combined--says s n width words)
  (let* ((title (panes--title n)) (has? (lambda (ok? l) (ok? words (cadr l)))) (first (search-first--line title #f))
         (lines (cons first (append (search-first--lines (if (sn-is? n 'call) (sn-text n) (regexp-replace (regexp "[*`]+") (sn-text n) "")) #f) (search-first--told s n))))
         (line (or (find (lambda (l) (has? search-first--has-all? l)) lines) (find (lambda (l) (has? search-first--has-any? l)) lines) first)))
    (search-first--window (string-trim (car line)) (string-downcase (string-trim (car line))) words width)))
(define (combined--narrowed s width)
  (search-first--sync! s)
  (let* ((near (if (memv (ss-level s) '(2 3)) (search-first--near s) (search-first--all s))) (shown (combined--shown s near)) (words (search-first--words s)) (open? (not (search-first--many? s))))
    (define (as n) (hash-table-ref/default shown (sn-key n) #f))
    (define (row n depth fold below)
      (let* ((room (- width (max 0 (* 2 (- depth 1))) (case (sn-kind n) ((step) 2) ((turn) 9) (else 8)))) (title (cond ((not (eq? (as n) 'hit)) (cut (panes--title n) room)) ((pair? words) (combined--says s n room words)) (else (panes--title n)))) (lines (panes--lines n width depth fold title)))
        (session-item (sn-key n) depth n fold
                      (if (and below (> below 0)) (append lines (list (list (make-string (+ 2 (* 2 depth)) #\space) (dim (count-of below "hit" "hits"))))) lines))))
    (let loop ((ns (filter as (search-first--entries s))) (out (append (search-first--before near) (list (combined--head s width)))))
      (if (null? ns) (reverse (append (search-first--after near) out))
          (let* ((n (car ns)) (depth (search-first--depth n)))
            (cond ((not (combined--holds? n)) (loop (cdr ns) (cons (row n depth #f #f) out)))
                  ((ss-open? s n open?) (loop (cdr ns) (cons (row n depth 'open #f) out)))
                  (else (let ((in (take-while (lambda (x) (sn-within? x n)) (cdr ns))))
                          (loop (list-tail (cdr ns) (length in)) (cons (row n depth 'closed (count (lambda (x) (sn-within? x n)) (ss-hits s))) out))))))))))
(define (combined--head s width)
  (let ((head (car (search-first--head s width))))
    (session-item (si-key head) 0 #f #f (append (si-lines head) (list (list (cons "ESC" 'session-kind) (dim " shows everything again")))))))

;; While the list is narrowed to failures the reader begins at what went wrong, which may stand below hundreds of lines.
(define (combined--seeks s n)
  (and (ss-local s 'narrowed) (sn-failed? n)
       (let* ((line (string-trim (car (call-complaint n)))) (error (regexp-match call--error-line line)))
         (car (string-split (if error (cadr error) line) #\space)))))

;;;; What moves: a light over the row the agent is at, and one up the branch of a helper that works (scm/agent-signs.scm)
(define (combined--busy? i) (and (si-node i) (sn-busy? (si-node i))))
;; A long thought is no entry yet: then the end of the open prompt says that the agent is at work.
(define (combined--with-work items)
  (let ((now (let ((all (sn-children (session-root)))) (and (pair? all) (ss-item-in items (last all))))))
    (if (and now (combined--busy? now) (eq? (si-fold now) 'open) (not (any (lambda (i) (and (not (eq? i now)) (combined--busy? i) (sn-within? (si-node i) (si-node now)))) items)))
        (append items (list (session-item "at-work" 1 #f #f (list (list "  " (dim "At work"))))))
        items)))
(define (combined--signed s items)
  (let* ((helpers (filter (lambda (i) (and (combined--busy? i) (sn-is? (si-node i) 'helper))) items))
         (rows (filter (lambda (i) (or (string=? (si-key i) "at-work") (and (combined--busy? i) (not (memq i helpers))))) items)) (row (and (pair? rows) (last rows)))
         (row (and row (not (and (si-node row) (any (lambda (h) (sn-within? (si-node h) (si-node row))) helpers))) row)))      ; a helper at work moves for it
    ;; I with a sign in place of pieces of its first line with words: SIGNS says which, given that line, as (PIECE . FIELD), FIELD
    ;; a procedure of the work of AGENT that gives a motion field.
    (define (moves i agent signs)
      (let ((line (find pair? (si-lines i))) (work (agent-work agent)))
        (if (not work) i
            (let ((signs (map (lambda (e)
                                (let ((p (car e)))
                                  (cons p (cons (if (pair? p) (car p) p) (ss-kept s 'signs (string-append (si-key i) " " (if (pair? p) (car p) p)) p 0 (lambda () ((cdr e) work)))))))
                              (begin (require 'agent-signs) (signs line)))))
              (session-item (si-key i) (si-depth i) (si-node i) (si-fold i) (map (lambda (l) (if (eq? l line) (map (lambda (p) (cond ((assq p signs) => cdr) (else p))) l) l)) (si-lines i)))))))
    (define (at-work line)
      (let ((said (find (lambda (p) (not (memq p panes--busy))) (reverse line)))) (list (cons said (lambda (w) (if (pair? said) (motion-glint w (car said) (cdr said)) (motion-glint w said #f)))))))
    (define (helping line) (list (cons panes--branch (lambda (w) (motion-sap w '() #f))) (cons panes--busy-sign motion-state)))
    (if (and (null? helpers) (not row)) items
        (map (lambda (i)
               (cond ((eq? i row) (moves i (if (si-node i) (sn-agent (si-node i)) (session-agent)) at-work))
                     ((memq i helpers) (moves i (agent-entry-agent (sn-row (si-node i))) helping))
                     (else i)))
             items))))

;; The levels of the whole list and of the narrowed one are apart.
(define (combined--layout s width)
  (let ((asks? (search-first--asks? s)))
    (unless (eq? asks? (ss-local s 'narrowed))
      (let ((level (ss-level s))) (ss-level! s (ss-local s 'other-level)) (ss-local! s 'other-level (if asks? level #f)))
      (ss-local! s 'narrowed asks?))
    (combined--signed s (if asks? (combined--narrowed s width) (combined--with-work (combined--all s width))))))

;; A new query is seen itself, with how to get everything back, where there is room for it above the hit.
(define (combined--moved s n)
  (panes--moved! s n)
  (unless (equal? (ss-query s) (ss-local s 'seen))
    (ss-local! s 'seen (ss-query s))
    (when (search-first--asks? s) (ss-see! s 1 (with-current-buffer (ss-buffer s) (point)) #f #t))))

;;;; One pane or two, and what is beside the list
(define combined--views '((entry . #f) (time . 5) (context . 6)))
;; The keys the mode lines name: the list says how to read and narrow, what is beside it what else can stand there; with one
;; pane the list says both.
(define (combined--beside-keys s)
  (let ((shown (let ((r (panes--right s))) (and r (session-view-number (ss-view r))))))
    (append (list (if (eqv? shown 5) "t entry" "t time line") (if (eqv? shown 6) "c entry" "c context")) (cond ((ss-local s 'one?) '("p two panes")) ((ss-local s 'narrow) '()) (else '("p one pane"))))))
(define (combined--keys s)
  (append (if (ss-local s 'narrowed) '("ESC all" "n next") '()) '("RET read" "/ narrow") (if (panes--beside s) '() (combined--beside-keys s)) '("? keys")))
(define (combined--start! s)
  (let ((panes (if (memv session-panes '(1 2)) session-panes (kept-value "session-panes" 2))) (beside (if (assq session-beside combined--views) session-beside (kept-value "session-beside" 'entry))))
    (ss-local! s 'reader-mode 'session-combined-reader-mode) (ss-local! s 'seeks combined--seeks)
    (ss-local! s 'list? #t) (ss-local! s 'line-keys combined--keys) (ss-local! s 'beside-keys combined--beside-keys)
    (ss-local! s 'one? (eqv? panes 1))
    (ss-local! s 'beside (let ((v (assq beside combined--views))) (and v (cdr v))))
    (panes--split! s)))
;; The state of this view for the session shown: that of the list also when point is beside it.
(define (combined--here)
  (let ((s (session-here)))
    (cond ((eqv? (session-view-number (ss-view s)) 7) s)
          ((and (eqv? (session-shown) 7) (ss-local s 'host)) => (lambda (host) host))
          (else (session-show 7) (session-here)))))
(define (combined--panes!)
  (let ((s (combined--here)))
    (cond ((and (not (ss-local s 'one?)) (ss-local s 'narrow)) (user-error "The window is too narrow for two panes"))
          ((ss-local s 'one?)
           (let ((r (and (ss-local s 'in-place) (panes--right s))))
             (when r (combined--keep-beside! s (session-view-number (ss-view r))))
             (unless (panes--window (ss-buffer s)) (panes--back! s))
             (ss-local! s 'one? #f) (kept-value! "session-panes" 2) (panes--split! s)
             (when (ss-local s 'narrow) (message "Two panes, where there is room for them"))))
          (else (panes--back! s) (ss-local! s 'one? #t) (kept-value! "session-panes" 1) (panes--close! s) (ss-local! s 'right #f) (session--line! s)))))
(define (combined--keep-beside! s k)
  (ss-local! s 'beside k) (kept-value! "session-beside" (car (find (lambda (v) (eqv? (cdr v) k)) combined--views))))
;; Show the view K beside the list, or with one pane in its place; the entry again when it is there already, at the place point
;; went to in it.
(define (combined--beside! k)
  (let* ((s (combined--here)) (r (panes--right s)) (there? (and r (eqv? (session-view-number (ss-view r)) k))) (in-it? (and there? (eq? (current-buffer) (ss-buffer r)))) (n (and in-it? (ss-node-at r))) (two? (panes--window (ss-buffer s))))
    (cond ((and two? (not (panes--beside s)) (not (ss-local s 'one?)) (not (ss-local s 'narrow))) (combined--keep-beside! s k) (panes--split! s))      ; it was closed by hand
          (two? (if (panes--beside s) (begin (combined--keep-beside! s (if there? #f k)) (panes--right! s (if there? #f (panes--view s k))))
                    (begin (ss-local! s 'right (panes--view s k)) (panes--in-place! s))))
          (there? (panes--back! s))
          (else (panes--right! s (panes--view s k))))
    (when n (set! session--now (ss-model s)) (ss-reveal! s n #t))))

(define-derived-mode session-combined-reader-mode session-panes-reader-mode "Entry")
(define-session-view! 7 'combined "Session" "Your prompts and what came of each, the whole entry beside them, and / to keep only what matches."
  "RET open or read, q back · C-M-v scroll the entry, M-PageUp back · / narrow, ESC all · fe fd fr fa fu fh only failed, edits, run, said, you, helpers · p one or two panes · t time line · c context · r raw JSON" combined--layout
  `((start . ,combined--start!)
    (stop . ,panes--gone!)
    (moved . ,combined--moved)
    (ask . ,(lambda (s query) (search-first--ask! s query (search-first--from s))))))

;;;; Keys
(define-command (combined-visit) "Open the prompt at point when it is closed, or else go and read (RET)." (interactive)
  (if (eq? (si-fold (session--item)) 'closed) (session-toggle) (panes-read)))
(panes--keys! 'session-combined-mode (append (remove (lambda (e) (eq? (car e) 'panes-read)) panes--index-keys) '((combined-visit "RET"))))
(for-each search-first-keys! '(session-combined-mode session-combined-reader-mode))
(provide 'session-combined)
