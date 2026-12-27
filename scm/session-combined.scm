;;; Candidate 7, Combined: the best of the others in two panes. On the left your prompts, each with what came of it; / narrows
;;; them to what matches; on the right the whole entry point is on, or, with a, what ran when.

;;;; The list: a closed prompt says what came of it, an open one has a line for each entry
(define (combined--facts n)          ; 2 failed, 5 files changed, 11 commands, 2 helpers
  (let* ((calls (sn-calls n)) (of (lambda (kind) (sections--calls kind calls))))
    (define (count k one many face) (if (= k 0) '() (list (list (cons (count-of k one many) face)))))
    (define (commas facts) (if (or (null? facts) (null? (cdr facts))) facts (cons (append (car facts) (list (dim ", "))) (commas (cdr facts)))))
    (commas (append (count (+ (sn-errors n) (length (sections--errors (sections--of 'step (sn-children n))))) "failed" "failed" 'session-bad)
            (count (length (sections--things (of 'changed))) "file changed" "files changed" 'dired-dim)
            (count (+ (length (of 'ran)) (length (of 'committed))) "command" "commands" 'dired-dim)
            (count (length (sn-helpers n)) "helper" "helpers" 'dired-dim)))))
(define (combined--closed n width depth)
  (let* ((indent (max 0 (* 2 (- depth 1)))) (lead (list (make-string indent #\space) (dim "▸ ") (dim (string-append (clock (sn-start n)) " ")))) (took (sections--took n))
         (under (list (dim (string-append (string-pad-left took (+ indent 7)) " ")))) (blank (list (make-string (+ indent 8) #\space))) (answer (sections--answer n)))
    (append (let ((title (flow width lead (panes--title n) 'session-you #f))) (if (> (length title) 2) (sections--brief width lead (sn-text n) 'session-you 2) title))
            (list (if answer (one-line width under (first-line (sn-text answer)) #f '()) (append under (if (panes--busy? n) (cdr panes--busy) (list (dim "No answer"))))))
            (map (lambda (line) (append blank line)) (search-first--wrap (- width indent 8) (combined--facts n))))))
(define (combined--lines s)
  (lambda (n width depth fold)
    (timeline--kept s (sn-key n) (cons width depth) fold ""
                    (lambda () (if (and (sn-is? n 'turn) (eq? fold 'closed)) (combined--closed n width depth) (panes--lines n width depth fold))))))
(define (combined--all s width)
  (let ((now (last (sn-children session--main))) (lines (combined--lines s)))
    (append-map (lambda (n) (panes--items s width n 0 (lambda (n) (or (eq? n now) (and (panes--open? n) (not (sn-is? n 'turn))))) lines)) (sn-children session--main))))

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
       (let* ((line (string-trim (car (sections--complaint n)))) (error (regexp-match sections--error-line line)))
         (car (string-split (if error (cadr error) line) #\space)))))

;; The levels of the whole list and of the narrowed one are apart.
(define (combined--layout s width)
  (let ((asks? (search-first--asks? s)))
    (unless (eq? asks? (ss-local s 'narrowed))
      (let ((level (ss-level s))) (ss-level! s (ss-local s 'other-level)) (ss-local! s 'other-level (if asks? level #f)))
      (ss-local! s 'narrowed asks?))
    (if asks? (combined--narrowed s width) (combined--all s width))))

;;;; What ran when, for the prompt at point: a line for each agent, on one scale
(define (combined--prompt n)
  (let ((prompts (filter search-first--prompt? (sn-path n)))) (cond ((pair? prompts) (last prompts)) ((sn-is? n 'branch) (car (sn-children n))) (else #f))))
(define (combined--lanes s n width)
  (let* ((all (timeline--of s)) (prompt (and n (combined--prompt n))) (r (and prompt (hash-table-ref/default (timeline-by-node all) (sn-key prompt) #f))))
    (if (not r) (panes--reads s n width)
        (let* ((ends (map (lambda (x) (- (tr-end x) (tr-start (if (tr-is? x 'branch) x r)))) (cons r (timeline--beside (timeline-by-node all) r))))
               (strip (if (> width 88) (- width 48) (timeline--strip-width width)))      ; the names have a column of their own where there is room
               (t (timeline--make (timeline-rows all) (timeline-by-node all) (timeline-slow all) (timeline-now all) (apply max 1000 ends))))
          (append (timeline--kept s (sn-key prompt) width "agents" "" (lambda () (append (timeline--legend t width strip) '(()) (timeline--prompt-closed t width strip r))))
                  (if (eq? n prompt) '() (list (combined--here t n (tr-start r) width strip))))))))
;; Where the entry at point stands on that scale, which began at FROM.
(define (combined--here t n from width strip)
  (let* ((at (+ (- width strip) (max 0 (min (- strip 1) (inexact->exact (floor (/ (- (sn-start n) from) (timeline--scale t strip))))))))
         (says (string-append (clock (sn-start n)) " " (cut (panes--title n) 40))) (room (- width at 2)))
    (if (<= (string-length says) room) (list (make-string at #\space) '("▲ " . session-you) says)
        (let ((says (cut says (max 1 (- at 1))))) (list (make-string (- at 1 (string-length says)) #\space) says '(" ▲" . session-you))))))

;; A new query is seen itself, with how to get everything back, where there is room for it above the hit.
(define (combined--moved s n)
  (panes--draw! s n)
  (unless (equal? (ss-query s) (ss-local s 'seen))
    (ss-local! s 'seen (ss-query s))
    (when (search-first--asks? s) (ss-see! s 1 (with-current-buffer (ss-buffer s) (point)) #f #t))))

;; The signs of what runs turn; M stops them.
(define (combined--drawn s)
  (let ((turns (motion-breath (work--make "" 'run '((0 . run)) 0 '() 1 #f #f))))
    (motion-paint! (filter (lambda (i) (and (si-node i) (panes--busy? (si-node i)))) (ss-items s)) (lambda (p) (and (eq? p panes--busy-sign) turns)))))

(define-derived-mode session-combined-reader-mode session-panes-reader-mode "Entry")
(define-session-view! 7 'combined "Combined" "Your prompts and what came of each, the whole entry beside them, and / to keep only what matches."
  "RET open or read, q back · C-M-v scroll the entry, M-PageUp back · / narrow, ESC all · fe fd fr fa fu fh only failed, edits, run, said, you, helpers · a agents side by side · t raw JSON · M motion off and on" combined--layout
  `((start . ,(lambda (s) (ss-local! s 'reader-mode 'session-combined-reader-mode) (ss-local! s 'seeks combined--seeks) (panes--split! s)))
    (stop . ,(lambda (s) (panes--whole!)))
    (moved . ,combined--moved)
    (drawn . ,combined--drawn)
    (ask . ,(lambda (s query) (search-first--ask! s query (search-first--from s))))))

;;;; Keys
(define-command (combined-visit) "Open the prompt at point when it is closed, or else go and read (RET)." (interactive)
  (if (eq? (si-fold (session--item)) 'closed) (session-toggle) (panes-read)))
(define-command (combined-agents) "Show beside the list what each agent did when, for the prompt at point, or the entry again (a)." (interactive)
  (let ((s (session-here))) (ss-local! s 'reads (if (ss-local s 'reads) #f combined--lanes)) (panes--draw! s (ss-node-at s))) #f)
(panes--keys! 'session-combined-mode (append (remove (lambda (e) (eq? (car e) 'panes-read)) panes--index-keys) '((combined-visit "RET") (combined-agents "a"))))
(panes--keys! 'session-combined-reader-mode '((combined-agents "a")))
(for-each search-first-keys! '(session-combined-mode session-combined-reader-mode))
