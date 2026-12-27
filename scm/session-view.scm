;;; The views of an agent's session (scm/session-model.scm) and what they share: folds, search that opens and closes them,
;;; fuzzy finding, raw records, context, forks, motion, and going on while the agent works. A view is only a layout: a
;;; procedure that gives the items to show, in order. The tree (scm/agent-tree.scm) is view 1.
(require 'session-model)

;;;; What calls did, in words
;; "Read 6 files, ran 1 command", from the call nodes.
(define (calls-did calls)
  (agent-tree--capital
   (string-join (filter-map (lambda (does)
                              (let ((cs (filter (lambda (c) (string=? (sn-does c) does)) calls)))
                                (and (pair? cs) (agent-tree--deed does (length cs) (and (every (lambda (c) (pair? (sn-files c))) cs) (length (delete-duplicates (append-map sn-files cs))))))))
                            (append (map car session--deeds) '("other")))
                ", ")))
(define (calls-sum calls)                     ; and how long from the first to the last of them
  (let ((starts (filter-map sn-start calls)) (ends (filter-map sn-end calls)))
    (string-append (calls-did calls) (if (and (pair? starts) (pair? ends)) (string-append "  " (span (- (apply max ends) (apply min starts)))) ""))))
;; Everything N says that is here, in small letters, made when first searched.
(define session--words-held (make-weak-hash-table))
(define (sn-search-text n)
  (let ((held (hash-table-ref/default session--words-held n #f)))
    (if (and held (= (car held) (sn-tick n))) (cdr held)
        (let ((words (string-downcase (sn-says n)))) (hash-table-set! session--words-held n (cons (sn-tick n) words)) words))))

;;;; Views
;; LAYOUT is called with the state S and the width in columns, and gives items; START and STOP are called as the view
;; comes and goes; STATUS gives what its mode line says; LEVELS are the words for the three levels; WORDS gives the words of a query to mark; ASK, called with S and a query, shows what matches it, or is none; DRAWN with S when its text is there; DAYS? whether it shows the days itself; MOVED with S and the node when point went to another node. KEYS is the line of keys shown for it.
(define-record-type <session-view> (session--view number name title idea keys layout levels start stop moved words status ask drawn days?) session-view?
                    (number session-view-number) (name session-view-name) (title session-view-title) (idea session-view-idea) (keys session-view-keys)
                    (layout session-view-layout) (levels session-view-levels) (start session-view-start) (stop session-view-stop) (moved session-view-moved) (words session-view-words) (status session-view-status) (ask session-view-ask) (drawn session-view-drawn) (days? session-view-days?))
(define session--views '())
(define session-common-keys "TAB fold · S-TAB levels · / search, n N · C-o back · s find · J raw · C context · F fork · P write · ? keys")
;; (define-session-view! 2 'sections "Sections" "One sentence." "1-4 level · …" layout `((start . ,fn) (stop . ,fn) (moved . ,fn)))
(define (define-session-view! number name title idea keys layout #!optional more)
  (define (given k) (let ((p (and more (not (default-object? more)) (assq k more)))) (and p (cdr p))))
  (%define-derived-mode (symbol-append 'session- name '-mode) 'session-view-mode title #f)   ; its own keys: evil-define-key 'normal 'session-NAME-mode
  (set! session--views (sort (cons (session--view number name title idea keys layout (or (given 'levels) '("Prompts only" "Prompts and steps" "Everything down to the calls")) (given 'start) (given 'stop) (given 'moved) (or (given 'words) session--words) (or (given 'status) (lambda (s) "")) (or (given 'ask) session--ask!) (or (given 'drawn) (lambda (s) #f)) (given 'days?))
                                   (remove (lambda (v) (= (session-view-number v) number)) session--views))
                             (lambda (a b) (< (session-view-number a) (session-view-number b))))))

;; The state of one view: FOLDS what the reader opened or closed; FORCED the nodes a search has open for now; LEVEL 1
;; prompts, 2 steps, 3 calls, or #f for the view's own; HITS the nodes found; LOCALS what a view keeps for itself.
(define-record-type <ss> (ss--make model view buffer items folds forced level query hits fork at locals) ss?
                    (model ss-model) (view ss-view) (buffer ss-buffer) (items ss-items ss-items!) (folds ss-folds) (forced ss-forced ss-forced!) (level ss-level ss-level!)
                    (query ss-query ss-query!) (hits ss-hits ss-hits!) (fork ss-fork ss-fork!) (at ss-at ss-at!) (locals ss-locals))
(defvar-local session--state #f "The view of the session this buffer shows.")
(define session--states '())
(define (session-here) (let ((s (or session--state (user-error "No session here")))) (set! session--now (ss-model s)) s))
(define (ss-local s name #!optional value) (hash-table-ref/default (ss-locals s) name (if (default-object? value) #f value)))
(define (ss-local! s name value) (hash-table-set! (ss-locals s) name value))
;; What MAKE gives for KEY of the table NAME, made again when ID or TICK is another one; for a node its own tick.
(define (ss-kept s name key id tick make)
  (let* ((table (or (ss-local s name) (let ((new (make-string-hash-table))) (ss-local! s name new) new))) (held (hash-table-ref/default table key #f)))
    (if (and held (equal? (car held) id) (eqv? (cadr held) tick)) (cddr held)
        (let ((made (make))) (hash-table-set! table key (cons* id tick made)) made))))
;; Forget what was worked out from the session as it was before something came to it.
(define (ss-fresh! s)
  (let ((shape (session--shape (ss-model s))))
    (unless (eqv? shape (ss-local s 'shape))
      (ss-local! s 'shape shape)
      (for-each (lambda (name) (hash-table-delete! (ss-locals s) name)) '(entries countable timeline asked near plain among))
      (when (and (not (string=? (ss-query s) "")) (eq? (session-view-ask (ss-view s)) session--ask!)) (ss-hits! s (session-matches (ss-query s)))))))

;;; Items: what a layout gives. KEY is unique in the buffer (often the node's); DEPTH orders motion; NODE what the keys act
;;; on, or #f for a line that is no node; FOLD open, closed or #f; LINES a list of lines, each a list of strings and
;;; (TEXT . FACE).
(define (session-item key depth node fold lines) (vector key depth node fold lines))
(define (si-key i) (vector-ref i 0)) (define (si-depth i) (vector-ref i 1)) (define (si-node i) (vector-ref i 2))
(define (si-fold i) (vector-ref i 3)) (define (si-lines i) (vector-ref i 4))
;; Whether KEY (a node or a string) is open: the search has it open, or as the reader left it, or by the level, or DEFAULT.
;; NODES are those a string stands for: the group is open while the search is at one of them or in it.
(define (ss-open? s key default #!optional nodes)
  (let* ((n (and (sn? key) key)) (key (if n (sn-key n) key)))
    (cond ((member key (ss-forced s)) #t)
          ((and (not (default-object? nodes)) (any (lambda (n) (or (eq? n (ss-local s 'target)) (member (sn-key n) (ss-forced s)))) nodes)) #t)
          ((hash-table-contains? (ss-folds s) key) (hash-table-ref/default (ss-folds s) key #f))
          ((and n (ss-level s)) (case (sn-kind n) ((session) #t) ((turn) (>= (ss-level s) 2)) ((step note branch) (>= (ss-level s) 3)) (else default)))
          (else default))))
(define (ss-fold! s key open?) (hash-table-set! (ss-folds s) (if (sn? key) (sn-key key) key) open?))
(define (ss-hit? s n) (and (pair? (ss-hits s)) (memq n (ss-hits s)) #t))

;; Of NODES each one once.
(define (sn-distinct nodes) (let ((seen (make-string-hash-table))) (filter (lambda (n) (and (not (hash-table-contains? seen (sn-key n))) (begin (hash-table-set! seen (sn-key n) #t) #t))) nodes)))

;;; Pieces for lines
(define (dim s) (cons s 'dired-dim))
(define (pad depth) (make-string (* 2 depth) #\space))
(define (fold-sign fold) (case fold ((open) (dim "▾ ")) ((closed) (dim "▸ ")) (else "  ")))
;; Columns, which are more than characters where the text is Chinese or has pictures in it.
(define session--maybe-wide (regexp "[\u1100-\u11ff\u2300-\u23ff\u2600-\u27bf\u2b00-\u2bff\u2e80-\uffff]"))
(define (columns text) (if (regexp-match session--maybe-wide text) (display-string-column text) (string-length text)))
(define (pieces-width pieces) (fold-left (lambda (sum p) (+ sum (columns (if (pair? p) (car p) p)))) 0 pieces))
(define (cut text most)
  (if (<= (columns text) most) text
      (let shorter ((k (min (string-length text) (max 0 (- most 1)))))
        (let ((over (- (columns (substring text 0 k)) (max 0 (- most 1)))))
          (if (> over 0) (shorter (max 0 (- k (max 1 (quotient over 2))))) (string-append (substring text 0 k) "…"))))))
(define (plain text) (string-join (map (lambda (l) (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) l))) (agent-prose text 400)) " "))
(define (first-line text) (agent-tree--one-line (plain (let* ((t (string-trim text)) (t (if (> (string-length t) 1000) (substring t 0 1000) t))) (cond ((string-search-forward "\n\n" t 0) => (lambda (i) (substring t 0 i))) (else t))))))
;; One line: LEAD, as much of TEXT as fits in WIDTH, TAIL.
(define (one-line width lead text face tail)
  (let ((said (cut (agent-tree--one-line text) (max 12 (- width (pieces-width lead) (pieces-width tail))))))
    (append lead (list (if face (cons said face) said)) tail)))
;; TEXT wrapped to WIDTH, the first line after LEAD, the rest under it. Markdown is shown as what it means unless PLAIN?.
(define (flow width lead text face plain? #!optional tail)
  (let* ((indent (pieces-width lead)) (under (list (make-string indent #\space))) (tail (if (default-object? tail) '() tail)) (lines (agent-prose text (- width indent) plain?)) (end (- (length lines) 1)))
    (map (lambda (l k)
           (let ((said (map (lambda (p) (if (and face (string? p)) (cons p face) p)) l)))
             (append (if (and (null? l) (> k 0)) '() (append (if (= k 0) lead under) said)) (if (= k end) tail '()))))
         lines (iota (+ end 1)))))
;; The first MOST lines of TEXT, its first paragraph.
(define (brief width lead text face most)
  (let ((lines (flow (- width 2) lead (first-line text) face #f)))
    (if (<= (length lines) most) lines
        (append (take lines (- most 1)) (list (append (list-ref lines (- most 1)) (list (if face (cons " …" face) " …"))))))))
;; What a failed call came back with, a command from the line that says what is wrong.
(define call--error-line (regexp "([Ee]rror|ERROR)( \\w+)?: \\S"))
(define (call-complaint n)
  (let ((lines (remove (lambda (l) (string=? (string-trim l) "")) (string-split-lines (sn-output n)))))
    (cond ((null? lines) '("It gave no reason"))
          ((not (string=? (sn-does n) "run")) lines)
          (else (let from ((ls lines)) (cond ((null? ls) (list (last lines))) ((regexp-match call--error-line (car ls)) ls) (else (from (cdr ls)))))))))
(define (clock ms) (if ms (let ((at (decode-wall-time (/ ms 1000) 'local))) (define (two n) (string-pad-left (number->string n) 2 #\0)) (string-append (two (vector-ref at 3)) ":" (two (vector-ref at 4)))) ""))
(define (day ms)                       ; "Tuesday 22 December 2026"
  (let* ((seconds (/ ms 1000)) (at (decode-wall-time seconds 'local)) (days (inexact->exact (floor (/ (+ seconds (* 60 (vector-ref at 6))) 86400)))))
    (format #f "~a ~a ~a ~a" (list-ref '("Thursday" "Friday" "Saturday" "Sunday" "Monday" "Tuesday" "Wednesday") (modulo days 7)) (vector-ref at 2)
            (list-ref '("January" "February" "March" "April" "May" "June" "July" "August" "September" "October" "November" "December") (- (vector-ref at 1) 1)) (vector-ref at 0))))
(define span agent-tree--span)
(define count-of agent-tree--count)
(define (tokens n) (if (< n 1000) (number->string n) (string-append (number->string (quotient (+ n 500) 1000)) "k")))
;; At most MOST lines of TEXT, taken as it is, then how many more there are.
(define (excerpt width depth text face most)
  (let* ((lines (if (string=? (string-trim text) "") '() (flow width (list (pad depth)) (string-trim-right text) face #t))) (n (length lines)))
    (if (<= n most) lines (append (take lines most) (list (list (pad depth) (dim (string-append (count-of (- n most) "more line" "more lines") " (RET: all)"))))))))
;; What the call N was given, as a person reads it, as lines of pieces: its command, what it changed, what it looked for. MOST is how
;; many of them, or #f for all. Until its entry is here, what its row says of it.
(define (call-given-lines n width depth most)
  (let* ((e (sn-entry n)) (get (lambda (field) (entry-get e field))) (lead (list (pad depth))))
    (define (labelled label text) (flow width (append lead (list (cons label 'session-dim) "  ")) text #f #t))
    (define (all . parts) (let ((lines (append-map (lambda (x) x) parts))) (if (and most (> (length lines) most)) (append (take lines most) (list (list (pad depth) (dim (string-append (count-of (- (length lines) most) "more line" "more lines") " (RET: all)"))))) lines)))
    (define (given field label) (let ((v (get field))) (if v (labelled label v) '())))
    (cond ((sn-fault n) => (lambda (why) (list (list (pad depth) (cons (cut why (- width (* 2 depth))) 'session-bad)))))
          ((not e) (all (flow width lead (sn-text n) #f #t)))
          (else
           (apply all
                  (append (list (if (get 'directory) (labelled "in" (get 'directory)) '())
                                (if (get 'command) (flow width (append lead (list (cons "$ " 'session-tool))) (get 'command) 'session-tool #t) '())
                                (if (get 'query) (labelled "for" (get 'query)) '())
                                (cond ((not (get 'path)) '()) ((get 'query) (labelled "in" (get 'path)))
                                      (else (flow width (append lead (list (cons (get 'path) 'session-path))) (if (get 'from) (format #f "  from line ~a~a" (get 'from) (if (get 'to) (format #f " to ~a" (get 'to)) "")) "") 'session-dim #t)))
                                (given 'url "address") (given 'recipient "to")
                                (if (get 'text) (flow (min width 100) lead (get 'text) #f #f) '())
                                (if (get 'task) (flow (min width 100) lead (get 'task) #f #f) '()))
                          (list (append-map (lambda (a) (labelled (car a) (cdr a))) (or (get 'args) '())))
                          (map (lambda (c) (change-lines c width depth (pair? (cdr (get 'changes))))) (or (get 'changes) '()))))))))
;; A change #(PATH HOW WAS DIFF): with HEAD? its file, then its lines, of which those with + or - are what is new and what is gone.
(define (change-lines c width depth head?)
  (define path (vector-ref c 0))
  (append (if (or head? (not (eq? (vector-ref c 1) 'changed)))
              (list (list (pad depth) (cons (cut path (max 12 (- width (* 2 depth) 24))) 'session-path)
                          (dim (case (vector-ref c 1) ((new) "  new") ((deleted) "  deleted") ((moved) (string-append "  moved from " (or (vector-ref c 2) "elsewhere"))) (else ""))))) '())
          (map (lambda (l)
                 (let ((face (cond ((string-prefix? "+" l) 'git-added) ((string-prefix? "-" l) 'git-removed) (else #f))))
                   (list (pad depth) (if face (cons (cut l (- width (* 2 depth))) face) (cut l (- width (* 2 depth)))))))
               (let ((d (vector-ref c 3))) (if (string=? d "") '() (string-split-lines (string-trim-right d)))))))
;; A call opened in a list: what it was given and the beginning of what came back, of a failed one from what went wrong on.
(define (call-detail-lines n width depth)
  (append (let ((given (call-given-lines n width depth 40)))      ; without what its own line says
            (if (and (pair? given) (member (string-trim (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) (car given)))) (list (sn-text n) (string-append "$ " (sn-text n))))) (cdr given) given))
          (cond ((sn-failed? n) (let ((lines (call-complaint n))) (append (excerpt width depth (string-trim (car lines)) 'session-bad 4) (excerpt width depth (string-join (cdr lines) "\n") 'session-out 12))))
                ((session--edit? n) '())
                (else (excerpt width depth (sn-output n) 'session-out 12)))))
(define (string-split-lines text) (string-split text #\newline))

;;;; Showing it
(define (ss-windows s) (filter (lambda (w) (eq? (window-buffer w) (ss-buffer s))) (window-list)))
(define (session--start key)
  (let ((span (agent-tree-span key))) (and span (let skip ((p (car span))) (if (and (< p (- (cdr span) 1)) (eqv? (char-after p) #\newline)) (skip (+ p 1)) p)))))
(define (ss-item-at s) (with-current-buffer (ss-buffer s) (let ((key (agent-tree-key))) (and key (find (lambda (i) (string=? (si-key i) key)) (ss-items s))))))
;; The node the keys act on: that of the item at point, or of what that is part of, or else of the nearest one above it, or the first.
(define (ss-node-at s)
  (let* ((i (ss-item-at s)) (above (if i (memq i (reverse (ss-items s))) '()))
         (found (cond ((not i) #f) ((si-node i) i) ((find (lambda (x) (and (si-node x) (< (si-depth x) (si-depth i)))) above) => (lambda (x) x)) (else (or (find si-node above) (find si-node (ss-items s)))))))
    (and found (si-node found))))
(define (ss-item-in items n) (find (lambda (i) (eq? (si-node i) n)) items))
(define (ss-item-of s n) (ss-item-in (ss-items s) n))
;; The item among ITEMS that shows N: its own, or the first in it of a step or call that has none, or that of the innermost node around it.
(define (ss-line-in items n) (or (ss-item-in items n) (and (sn-is? n 'step 'call) (any (lambda (c) (ss-line-in items c)) (sn-children n)))))
(define (ss-shown-in items n) (let up ((n n)) (and n (or (ss-line-in items n) (up (sn-parent n))))))
(define (ss-shown s n) (ss-shown-in (ss-items s) n))
;; Draw S again; TO is the node point goes to, else it stays where it is.
(define (ss-render! s #!optional to)
  (set! session--now (ss-model s))
  (ss-fresh! s)
  (with-current-buffer (ss-buffer s)
    (let* ((to (and (not (default-object? to)) to))
           (items (let draw ((columns (agent-tree-columns)) (again? #t))
                    (let* ((width (let ((held (ss-local s 'width)) (most (max 30 (- columns (if (< columns 60) 1 2)))))      ; one that nearly fills the window stays, or all lines would be made anew
                                    (if (and held (< held columns) (>= held (- most 3))) held most)))
                           (kept (ss-local! s 'width width)) (items (session--from-first (session--with-days s (session--marks s width ((session-view-layout (ss-view s)) s width))))))
                      (agent-tree-draw! (map (lambda (i) (cons (si-key i) (si-lines i))) items))
                      (let ((now (agent-tree-columns))) (if (and again? (<= now width)) (draw now #f) items))))))     ; more digits in the line numbers
      (ss-items! s items)
      (let ((i (and to (ss-shown s to)))) (when i (session--to-item! s i (ss-hit? s to))))
      (session--paint s)
      ((session-view-drawn (ss-view s)) s)
      (session--line! s))
    (session--follow))
  #f)
;; That of S. A view may set the local line-keys, which gives the keys worth naming now.
(define (session--line! s)
  (let ((status (if (null? (ss-hits s)) (if (string=? (ss-query s) "") ((session-view-status (ss-view s)) s) (string-append "nothing has “" (ss-query s) "”"))
                    (let* ((n (or (ss-local s 'hit) (ss-node-at s))) (k (list-index (lambda (h) (eq? h n)) (ss-hits s)))) (format #f "~a: ~a of ~a" (ss-query s) (if k (+ k 1) "–") (length (ss-hits s)))))))
    (with-current-buffer (ss-buffer s)
      (agent-surface-keys! (string-join (filter (lambda (x) (not (string=? x ""))) (list (if (ss-local s 'host) "" (agent-tree--one-line (agent-name (session-main-agent (ss-model s))))) (if (ss-local s 'list?) "" (session-view-title (ss-view s))) status)) " · ")
                           (cond ((ss-local s 'line-keys) => (lambda (keys) (keys s))) ((ss-local s 'host) => (lambda (host) (append '("q back") (let ((keys (ss-local host 'beside-keys))) (if keys (keys host) '())) '("TAB open" "? keys")))) (else '("RET open" "/ search" "q back" "? keys")))))))
(define (session--to-item! s i hit?)     ; point to the item I, seen in every window of S
  (goto-char (session--start (si-key i)))
  (when hit? (session--to-words! s i))
  (for-each (lambda (w) (set-window-point! w (point))) (ss-windows s))
  (ss-see! s (session--start (si-key i)) (point)))
;; ITEMS with the day above the first prompt of each, when they are of several. A view that has them itself leaves them out.
(define (session--with-days s items)
  (let ((before #f) (of (lambda (i) (and (= (si-depth i) 0) (sn-is? (si-node i) 'turn) (sn-start (si-node i)) (day (sn-start (si-node i)))))))
    (if (or (session-view-days? (ss-view s)) (ss-local s 'by-size) (not (sn-start (session-root))) (string=? (day (sn-start (session-root))) (day (sn-end (session-root))))) items
        (append-map (lambda (i)
                      (let ((now (of i)))
                        (if (or (not now) (equal? now before)) (list i)
                            (begin (set! before now) (list (session-item (string-append "day:" (si-key i)) 0 #f #f (list '() (list (cons now 'session-kind)))) i)))))
                    items))))
;; ITEMS without an empty line above the first.
(define (session--from-first items)
  (let ((i (and (pair? items) (car items))))
    (if (and i (pair? (si-lines i)) (null? (car (si-lines i)))) (cons (session-item (si-key i) (si-depth i) (si-node i) (si-fold i) (cdr (si-lines i))) (cdr items)) items)))
;; Point to the words searched for, in the line of the item I that has all of them, or the rarest.
(define (session--to-words! s i)
  (let ((words ((session-view-words (ss-view s)) (ss-query s))) (span (agent-tree-span (si-key i))))
    (when (and (pair? words) span)
      (let* ((lines (string-split-lines (string-downcase (buffer-substring (car span) (cdr span))))) (longest (car (sort (list-copy words) (lambda (a b) (> (string-length a) (string-length b))))))
             (has? (lambda (l ws) (every (lambda (w) (string-search-forward w l 0)) ws))) (k (or (list-index (lambda (l) (has? l words)) lines) (list-index (lambda (l) (has? l (list longest))) lines))))
        (when k
          (goto-char (+ (car span) (apply + (map (lambda (l) (+ 1 (string-length l))) (take lines k)))
                        (apply min (filter-map (lambda (w) (string-search-forward w (list-ref lines k) 0)) words)))))))))
;; Scroll so that the line of AT, with up to three more under it, is seen in the windows of S, and what is from FROM on if
;; there is room. ROWS: how many a window will have. AGAIN? places it anew, with no empty rows under the end.
(define (ss-see! s from at #!optional rows again?)
  (let ((here (selected-window)) (buffer (current-buffer)) (line line-number-at-pos))
    (for-each
     (lambda (w)
       (unless (eq? w here) (select-window w))
       (with-current-buffer (ss-buffer s)
         (let* ((rows (if (or (default-object? rows) (not rows)) (window-row-count w) rows)) (under (if (< rows 8) 1 3)) (end (line (point-max))) (at (line at)) (from (max 1 (if (< (- at (line from)) (- rows under 1)) (line from) (- at under)))) (to (min end (+ at under)))
                (top (line (window-text-start (capture-buffer-edit-target)))) (new (cond ((and (not (default-object? again?)) again?) (- at (quotient rows 2))) ((and (>= from top) (< to (+ top rows))) #f)
                                                                                         ((and (>= from top) (< to (+ top rows 8))) (- to rows -1)) (else (- at (quotient rows 2))))))
           (when new
             (window-text-start (capture-buffer-edit-target) (save-excursion (goto-char (point-min)) (forward-line (- (max 1 (min from new (- end rows -1))) 1)) (point)))))))
     (ss-windows s))
    (unless (eq? here (selected-window)) (select-window here) (set-buffer buffer))))
;; What every view gets: under the hit the search is on, the words it was found by when its own lines do not have them;
;; and the place a fork would start, with all that the new session would not have dimmed.
(define (session--marks s width items)
  (let ((hit (ss-local s 'hit)) (words ((session-view-words (ss-view s)) (ss-query s))) (fork (ss-fork s)))
    (define (fork-line)
      (let ((says (cut "╰──▸ a new session starts here, without the grey " width))) (list (session-item "fork" 0 #f #f (list (list (cons (string-append says (make-string (max 0 (- (min width 100) (string-length says))) #\─)) 'session-fork)))))))
    (define lost #f)      ; how deep the last node stands that is not kept: headings in it are not kept either
    (define (kept? i)
      (cond ((si-node i) => (lambda (n) (let ((kept? (sn-kept? n fork))) (set! lost (cond ((not kept?) (if (and lost (< lost (si-depth i))) lost (si-depth i))) ((and lost (> (si-depth i) lost)) lost) (else #f))) kept?)))
            (else (not (and lost (> (si-depth i) lost))))))
    (define (as-kept i)
      (if (or (not fork) (kept? i)) i
          (session-item (si-key i) (si-depth i) (si-node i) (si-fold i) (map (lambda (l) (map (lambda (p) (dim (if (pair? p) (car p) p))) l)) (si-lines i)))))
    (define (says? i) (let ((text (string-downcase (string-join (map (lambda (l) (apply string-append (map (lambda (p) (if (pair? p) (car p) p)) l))) (si-lines i)) "\n")))) (every (lambda (w) (string-search-forward w text 0)) words)))
    (let ((hit-item (and hit (pair? words) (ss-shown-in items hit)))
          (fork-item (and fork (not (sn-is? fork 'turn)) (let ((all (filter (lambda (i) (and (si-node i) (sn-within? (si-node i) fork))) items))) (if (pair? all) (last all) (ss-shown-in items fork))))))
      (if (not (or hit-item fork)) items
          (append-map
           (lambda (i)
             (append (if (and fork (sn-is? fork 'turn) (eq? i (ss-shown-in items fork))) (fork-line) '())      ; the prompt written anew
                     (list (as-kept i))
                     (if (and (eq? i hit-item) (not (says? i)))
                         (list (session-item (string-append (si-key i) ":found") (+ 1 (si-depth i)) #f #f
                                             (list (list (pad (+ 1 (si-depth i))) (cons "┊ " 'session-fork) (cut (session-found hit words) (- width 4 (* 2 (+ 1 (si-depth i)))))))))
                         '())
                     (if (eq? i fork-item) (fork-line) '())))
           items)))))
;; The line of N's text where the rarest of WORDS stands, a little before it.
(define (session-found n words)
  (let* ((word (car (sort (list-copy words) (lambda (a b) (> (string-length a) (string-length b))))))
         (lines (string-split-lines (sn-says n))) (all (lambda (l) (let ((l (string-downcase l))) (every (lambda (w) (string-search-forward w l 0)) words))))
         (line (or (find all lines) (find (lambda (l) (string-search-forward word (string-downcase l) 0)) lines) "")) (at (or (string-search-forward word (string-downcase line) 0) 0)))
    (around-word (string-trim line) (max 0 (- at (- (string-length line) (string-length (string-trim-left line))))) 60)))
;; TEXT from its beginning, but when what stands at AT is not among its first ROOM characters, without what is between the two.
(define (around-word text at room)
  (if (< at (- room 12)) text
      (let ((start (max 14 (quotient room 3))) (from (- at 12)))
        ;; Between words, where one ends near enough.
        (define (space i end by) (cond ((= i end) #f) ((char=? (string-ref text i) #\space) i) (else (space (+ i by) end by))))
        (let ((start (or (space start (- start 10) -1) start)) (from (cond ((space from at 1) => (lambda (i) (+ i 1))) (else from))))
          (if (<= from (+ start 3)) text (string-append (substring text 0 start) " … " (substring text from (string-length text))))))))
(define (session--words query) (search-first--values (search-first--terms query) 'word 'file))
;; Mark the words searched for where they are seen.
(define (session--paint s)
  (when (eq? (window-buffer (selected-window)) (ss-buffer s))
    (let ((words ((session-view-words (ss-view s)) (ss-query s))))
      (search-highlights!
       (if (null? words) #f
           (let ((text (string-downcase (buffer-string))) (left 800))
             (list->vector
              (append-map (lambda (w)
                            (let loop ((from 0) (out '()))
                              (let ((at (and (> left 0) (string-search-forward w text from))))
                                (if at (begin (set! left (- left 1)) (loop (+ at (string-length w)) (cons (vector (+ at 1) (+ at 1 (string-length w))) out))) out))))
                          words))))))))

;;; Going to a node: what it is folded into opens, for now or, with KEEP?, for good.
(define (ss-reveal! s n #!optional keep?)
  (let ((path (map sn-key (let ((p (sn-path n))) (take p (- (length p) 1))))))
    (ss-forced! s path) (ss-local! s 'target n)
    (ss-render! s n)
    (when (and (not (default-object? keep?)) keep?) (session--settle! s))))

;; The same for a view that goes along with another one: when N has a line there, point goes to it and nothing is drawn.
(define (ss-point! s n)
  (let ((i (ss-line-in (ss-items s) n)))
    (if i (with-current-buffer (ss-buffer s) (session--to-item! s i #f)) (ss-reveal! s n))))

;;;; Search: words in any order in everything a node says, outputs too, and the filters of Search first (search.scm)
(define (session-matches query)
  (let ((asked? (search-first--asked (search-first--terms query) sn-search-text)))
    (if asked? (filter (lambda (n) (and (not (sn-is? n 'session 'branch)) (asked? n))) (vector->list (session-order))) '())))
(define (session--ask! s query)
  (let ((n (ss-node-at s)))
    (ss-query! s query) (ss-hits! s (session-matches query)) (ss-local! s 'hit #f) (ss-forced! s '())
    (if n (ss-reveal! s n #t) (ss-render! s))))
(define (session--saved s) (vector (hash-table->alist (ss-folds s)) (ss-node-at s) (ss-query s) (ss-hits s)))
(define (session--back! s saved)
  (ss-local! s 'target #f)
  (hash-table-clear! (ss-folds s)) (for-each (lambda (e) (hash-table-set! (ss-folds s) (car e) (cdr e))) (vector-ref saved 0))
  (ss-forced! s '()) (ss-local! s 'hit #f) (ss-query! s (vector-ref saved 2)) (ss-hits! s (vector-ref saved 3))
  (ss-render! s (vector-ref saved 1)))
(define session--queries '())            ; the queries before, for M-p in the prompt, the last first
(define (session--keep-query! query)
  (let ((query (string-trim query))) (unless (string=? query "") (set! session--queries (cons query (delete query session--queries))))))
;; SEARCH as you type. Edwin stops a search after eight seconds, which would close the prompt under the next letter; no
;; handler sees that stop, so it is told by the clock.
(define (session--in-time search)
  (let ((start (real-time)) (done? #f))
    (call/ec (lambda (leave)
               (unwind-protect (begin (search) (set! done? #t))
                               (unless (or done? (< (- (real-time) start) 7900)) (leave (message "Too many hits to show; type on"))))))))
(define session--searching #f)          ; steps to the next or previous hit while the prompt is open
(define (session--hit! s n) (ss-local! s 'hit n) (if n (ss-reveal! s n) (ss-render! s)))
(define-command (session-search)
  "Search everything said, called and answered as you type (/). Each hit opens what it is folded into and closes it again
when the search goes on; C-s and C-r in the prompt, then n and N, step through the hits; C-g goes back."
  (interactive)
  (let* ((s (session-here)) (saved (session--saved s)) (from (let ((n (vector-ref saved 1))) (if n (sn-index n) 0))) (done? #f))
    (define (changed text)
      (session--in-time
       (lambda ()
         (unless (string=? text (ss-query s))
           (let ((hits (session-matches text)))
             (ss-query! s text) (ss-hits! s hits)
             (if (pair? hits) (session--hit! s (or (find (lambda (n) (>= (sn-index n) from)) hits) (car hits)))
                 (begin (ss-local! s 'hit #f) (ss-forced! s '()) (ss-render! s (vector-ref saved 1)))))))))
    (set! session--searching (lambda (step) (session--step s step)))
    (unwind-protect
     (begin (session--keep-query! (read-minibuffer-string "Search: " "" changed (list->vector session--queries))) (set! done? #t) (session--left! (vector-ref saved 1)))
     (begin (set! session--searching #f) (unless done? (session--back! s saved)))))
  #f)
(define (session--step s by)
  (let* ((hits (ss-hits s)) (n (or (ss-local s 'hit) (ss-node-at s))) (at (if n (sn-index n) 0))
         (next (if (> by 0) (find (lambda (h) (> (sn-index h) at)) hits) (find (lambda (h) (< (sn-index h) at)) (reverse hits)))))
    (when (null? hits) (user-error (if (string=? (ss-query s) "") "Nothing searched for yet; / searches" "No hits")))
    (session--hit! s (or next (if (> by 0) (car hits) (last hits)))))
  #f)
(define (session--search-on by) (if session--searching (session--searching by) (begin (session--leave!) (session--step (session-here) by))))
(define-command (session-search-next) "Go to the next hit (n; C-s in the prompt)." (interactive) (session--search-on 1))
(define-command (session-search-previous) "Go to the previous hit (N; C-r in the prompt)." (interactive) (session--search-on -1))
(define-key minibuffer-local-map "C-s" 'session-search-next)
(define-key minibuffer-local-map "C-r" 'session-search-previous)
(define (session--word-here)                  ; the word at point, or the next one on its line
  (or (thing-at-point 'symbol) (save-excursion (and (re-search-forward "[[:alnum:]]" (line-end-position) #t) (begin (backward-char) (thing-at-point 'symbol))))))
(define (session--search-word by)
  (let ((s (session-here)) (word (or (session--word-here) (user-error "No word here"))))
    (session--leave!) ((session-view-ask (ss-view s)) s (string-downcase word)) (session--step s by)))
(define-command (session-word-next) "Search for the word at point, forward (*)." (interactive) (session--search-word 1))
(define-command (session-word-previous) "Search for the word at point, backward (#)." (interactive) (session--search-word -1))
(define-command (session-clear)
  "End the search: its marks go and what it opened closes, except around point. Without one, take the mark of a fork away (ESC)."
  (interactive)
  (let* ((s (session-here)) (query (ss-query s)))
    (if (string=? query "") (begin (ss-fork! s #f) (ss-render! s))
        (begin (session--keep-query! query) ((session-view-ask (ss-view s)) s "") (message "The search is over; / and then M-p bring “~a” back" (string-trim query)))))
  #f)

;;;; Back to where the reader was before a jump, in whatever view
(define (session--left! n)
  (let ((places (session--places session--now))) (when (and n (not (and (pair? places) (eq? n (car places))))) (session--places! session--now (cons n (if (> (length places) 200) (take places 200) places))))))
(define (session--leave!) (session--left! (ss-node-at (session-here))))
(define-command (session-back) "Back to where you were before the last jump or search (C-o)." (interactive)
  (let* ((s (session-here)) (here (ss-node-at s)) (places (filter (lambda (n) (eq? (session-node (sn-key n)) n)) (session--places (ss-model s)))) (places (if (and (pair? places) (eq? here (car places))) (cdr places) places)))
    (when (null? places) (user-error "No earlier place"))
    (session--places! (ss-model s) (cdr places))
    (ss-reveal! s (car places) #t))
  #f)

;;;; Fuzzy finding over every node
(define (session-label n)
  (string-append (clock (sn-start n)) "  "
                 (case (sn-kind n) ((turn) "You: ") ((step) "") ((call) (string-append (if (sn-failed? n) "✗ " "") (sn-tool n) ": ")) ((helper) "helper: ") ((note) "note: ") (else ""))
                 (cut (agent-tree--one-line (sn-text n)) 220)))
(define-command (session-find)
  "Find any entry by a few of its letters (s). The view follows the choice; C-g puts everything back."
  (interactive)
  (let* ((s (session-here)) (saved (session--saved s)) (done? #f)
         (rows (filter-map (lambda (n) (and (not (sn-is? n 'session 'branch)) (not (string=? (sn-text n) "")) (vector (sn-key n) (session-label n) n))) (vector->list (session-order)))))
    (unwind-protect
     (let ((n (%read-live-candidates "Find: " "session-find" (vector (vector "" (list->vector rows))) (lambda (publish status) (lambda () #f))
                                     `((on-select . ,(lambda (n) (when (and n (not done?)) (ss-reveal! s n))))
                                       (annotate . ,(lambda (n) (let ((t (sn-up (sn-parent n) 'turn))) (if t (cut (agent-tree--one-line (sn-text t)) 48) ""))))))))
       (set! done? #t)
       (when n (session--left! (vector-ref saved 1)) (ss-forced! s '()) (ss-reveal! s n #t)))
     (unless done? (session--back! s saved))))
  #f)

;;;; What the node at point is
(define (session--node-here) (or (ss-node-at (session-here)) (user-error "No entry here")))
(define (session--rows-of n)                  ; all rows a node stands for, a step's calls too
  (append (sn-rows n) (if (sn-is? n 'step) (append-map sn-rows (filter (lambda (c) (sn-is? c 'call 'error)) (sn-children n))) '())))
(define (session--last-row n)                 ; a branch and the session stand for all in them, a helper for the call that started it
  (let ((rows (session--rows-of n))) (cond ((sn-is? n 'helper) (session--last-row (sn-parent n))) ((pair? rows) (last rows)) ((pair? (sn-children n)) (session--last-row (last (sn-children n)))) (else (user-error "No entry here")))))
(define (session--can! n what)               ; or why not
  (let* ((head (source-head (sn-source n))) (can (and head (assq what (vector-ref head 6))))) (when (and can (string? (cdr can))) (user-error "~a" (cdr can)))))
(define (session--revision agent) (vector-ref (agent-read agent '((limit . 1))) 0))
(define (session-raw n) ; the stored records behind N, one JSON value to a line
  (session--can! n 'raw)
  (let ((agent (sn-agent n))) (define revision (session--revision agent))
       (apply string-append (delete-duplicates (map (lambda (r) (agent-read-records agent revision (agent-entry-id r)))
                                                    (filter (lambda (r) (not (agent-entry-is? r 'result))) (let ((rows (session--rows-of n))) (if (null? rows) (list (session--last-row n)) rows))))))))
(define-command (session-record) "Show the stored JSON of the entry at point (J)." (interactive)
  (agent-tree--show "*Agent Record*" (json-lines-pretty (session-raw (session--node-here))) agent-record-mode) #f)
;; Every word of N: what was said, and of a call what it was given and what came back.
(define (sn-full n)
  (case (sn-kind n)
    ((turn note error thought) (if (agent-entry-more? (sn-row n)) (or (entry-get (sn-entry-now n) 'text) (sn-text n)) (sn-text n)))
    ((step) (string-join (append (if (null? (sn-rows n)) '() (list (if (agent-entry-more? (sn-row n)) (or (entry-get (sn-entry-now n) 'text) (sn-text n)) (sn-text n)))) (map sn-full (sn-children n))) "\n\n"))
    ((call helper)
     (let* ((e (sn-entry-now n)) (out (entry-get e 'output)))
       (string-join
        (append (filter-map (lambda (field) (let ((v (entry-get e field))) (and v (if (memq field '(command text task)) v (format #f "~a: ~a" field v))))) '(purpose directory path command query url recipient text task))
                (map (lambda (a) (string-append (car a) ": " (cdr a))) (or (entry-get e 'args) '()))
                (map (lambda (c) (string-append (vector-ref c 0) "\n" (vector-ref c 3))) (or (entry-get e 'changes) '()))
                (if out (list (vector-ref out 0)) '()))
        "\n\n")))
    (else (string-join (map sn-full (sn-children n)) "\n\n"))))
(define-command (session-whole) "Every word of the entry at point in a buffer of its own (RET on a call)." (interactive)
  (agent-tree--show "*Agent Entry*" (sn-full (session--node-here)) special-mode) #f)
(define-command (session-copy) "Copy every word of the entry at point (y)." (interactive) (agent-tree--copied (sn-full (session--node-here))))
(define-command (session-copy-record) "Copy the stored JSON of the entry at point (Y)." (interactive) (agent-tree--copied (session-raw (session--node-here))))
(define-command (session-context)
  "Show what the model had in front of it at the entry at point (C); F there writes the first prompt of a fork."
  (interactive)
  (let* ((n (session--node-here)) (row (session--last-row n)) (agent (sn-agent n))
         (context (agent-read-context agent (session--revision agent) (agent-entry-id row) #f 256)) (buffer (agent-context-buffer)))
    (with-current-buffer buffer (setq-local agent-context--state (vector agent row context (vector->list (vector-ref context 3)) (vector-ref context 4))))
    (switch-to-buffer buffer) (agent-context--draw) (goto-char (point-min)))
  #f)
(define-command (session-fork)
  "Show where a new session would start after the entry at point, and write its first prompt (F). ESC takes the mark away."
  (interactive) (session--fork! (session-here) (session--node-here)))
(define (session--fork! s n)
  (let* ((row (begin (session--can! n 'fork) (session--last-row n))) (agent (sn-agent n)))
    (ss-fork! s n) (ss-render! s)
    (let ((mark (session--start "fork")))      ; the message takes the lower half
      (when mark (ss-see! s (with-current-buffer (ss-buffer s) (point)) mark (max 4 (- (quotient (window-row-count) 2) 3)))))
    (let ((context (vector-copy (agent-read-context agent (session--revision agent) (agent-entry-id row) #f 1))))
      (vector-set! context 1 (session--fork-after n))
      (agent-tree--fork agent row context))))
;; What a new session that starts at N goes on from, in the words the views have for it.
(define (session--fork-after n)
  (let* ((title (lambda (n) (if (sn-is? n 'call) (string-append (sn-tool n) " " (sn-text n)) (sn-text n))))
         (last-of (lambda (n) (if (and (sn-is? n 'step) (string=? (sn-text n) "") (pair? (sn-children n))) (last (sn-children n)) n)))
         (n (if (sn-is? n 'turn) (find (lambda (x) (and (< (sn-index x) (sn-index n)) (sn-is? x 'turn 'step 'call 'note) (sn-kept? x n) (eq? (sn-agent x) (sn-agent n)))) (reverse (vector->list (session-order)))) n)))
    (if n (first-line (title (last-of n))) "the start")))
(define-command (session-message) "Write a message to the agent (P)." (interactive)
  (let ((n (ss-node-at (session-here)))) (unless (and n (sn-is? n 'helper)) (session--can! (session-root) 'message)) (agent-tree-send (if (and n (sn-is? n 'helper)) (agent-entry-agent (sn-row n)) (session-agent)))) #f)

;;;; Folds and motion
(define (session--item) (or (ss-item-at (session-here)) (user-error "Nothing here")))
;; What the search opened stays as it is seen.
(define (session--settle! s)
  (for-each (lambda (k) (ss-fold! s k #t)) (ss-forced s))
  (for-each (lambda (i) (when (and (eq? (si-fold i) 'open) (not (and (si-node i) (string=? (si-key i) (sn-key (si-node i)))))) (ss-fold! s (si-key i) #t))) (ss-items s))
  (ss-forced! s '()) (ss-local! s 'target #f))
(define (session--fold-item! s i open?)
  (session--settle! s)
  (ss-fold! s (si-key i) open?) (when (si-node i) (ss-fold! s (si-node i) open?))
  (ss-render! s))
(define-command (session-toggle) "Open or close what is at point (TAB, za)." (interactive)
  (let* ((s (session-here)) (i (session--item)) (i (if (si-fold i) i (or (session--parent s i) (user-error "Nothing folds here")))))
    (define (size) (line-number-at-pos (point-max)))
    (let ((before (size)))
      (session--fold-item! s i (not (eq? (si-fold i) 'open)))
      (goto-char (session--start (si-key i)))
      (when (> (size) before)      ; what opened is seen, as much as there is room for
        (ss-see! s (point) (save-excursion (forward-line (min (- (size) before) (max 0 (- (window-row-count) 6)))) (point))))
      (when (and (= before (size)) (si-node i) (sn-is? (si-node i) 'call)) (message (if (sn-running? (si-node i)) "Nothing more to see: it still runs" "Nothing more in it")))))
  #f)
(define-command (session-open) "Open what is at point (zo)." (interactive) (when (eq? (si-fold (session--item)) 'closed) (session-toggle)) #f)
(define-command (session-close) "Close what is at point, or what it is part of (zc)." (interactive)
  (let* ((s (session-here)) (i (session--item)) (i (if (eq? (si-fold i) 'open) i (session--parent s i))))
    (when i (session--fold-item! s i #f) (session--go i)))
  #f)
(define-command (session-visit) "Open what is at point: a fold, or every word of a call (RET)." (interactive)
  (let ((i (session--item))) (if (and (si-fold i) (not (and (si-node i) (sn-is? (si-node i) 'call)))) (session-toggle) (session-whole))))
(define (session--items-after s i) (let ((m (memq i (ss-items s)))) (if m (cdr m) '())))
(define (session--items-before s i) (let ((m (memq i (reverse (ss-items s))))) (if m (cdr m) '())))
(define (si-stop? i) (or (si-node i) (si-fold i)))     ; a group's heading is no node, but folds
(define (session--parent s i) (find (lambda (x) (and (< (si-depth x) (si-depth i)) (si-stop? x))) (session--items-before s i)))
(define (session--sibling i items) (let ((x (find (lambda (x) (and (si-stop? x) (<= (si-depth x) (si-depth i)))) items))) (and x (= (si-depth x) (si-depth i)) x)))
(define (session--go i) (goto-char (session--start (si-key i))) #f)
(define (session--walk pick none count)
  (let ((s (session-here)))
    (let loop ((i (session--item)) (left (if (number? count) (max 1 count) 1)) (moved? #f))
      (let ((next (and (> left 0) (pick s i)))) (cond (next (loop next (- left 1) #t)) (moved? (session--go i)) (else (user-error none)))))))
(define-command (session-next #!optional n) "The next entry (C-j, ]])." (interactive "p") (session--walk (lambda (s i) (find si-stop? (session--items-after s i))) "The last entry" n))
(define-command (session-previous #!optional n) "The previous entry (C-k, [[)." (interactive "p") (session--walk (lambda (s i) (find si-stop? (session--items-before s i))) "The first entry" n))
(define-command (session-forward #!optional n) "The next entry of the same level (gj)." (interactive "p") (session--walk (lambda (s i) (session--sibling i (session--items-after s i))) "No next entry here" n))
(define-command (session-backward #!optional n) "The previous entry of the same level (gk)." (interactive "p") (session--walk (lambda (s i) (session--sibling i (session--items-before s i))) "No previous entry here" n))
(define-command (session-up #!optional n) "Up to what this is part of (gh)." (interactive "p") (session--walk session--parent "Nothing above this" n))
(define-command (session-in) "Open what is at point, then go into it (l)." (interactive)
  (let* ((s (session-here)) (i (session--item)))
    (if (eq? (si-fold i) 'closed) (session--fold-item! s i #t)
        (let ((next (find si-stop? (session--items-after s i)))) (when (and next (> (si-depth next) (si-depth i))) (session--go next)))))
  #f)
(define-command (session-out) "Close what is at point, then go up (h)." (interactive)
  (let* ((s (session-here)) (i (session--item)))
    (if (eq? (si-fold i) 'open) (session--fold-item! s i #f) (let ((p (session--parent s i))) (when p (session--go p)))))
  #f)
(define (session-level! s level)
  (let ((n (ss-node-at s)))
    (hash-table-clear! (ss-folds s)) (ss-forced! s '()) (ss-local! s 'target #f) (ss-level! s level) (ss-render! s n)
    (message (if level (list-ref (session-view-levels (ss-view s)) (- level 1)) "Folded as at first"))))
(define-command (session-cycle) "Only the prompts, then the steps, then the calls, then as at first (S-TAB)." (interactive)
  (let ((s (session-here))) (session-level! s (case (ss-level s) ((#f) 1) ((1) 2) ((2) 3) (else #f)))) #f)
(define-command (session-close-all) "Only the prompts (zM)." (interactive) (session-level! (session-here) 1) #f)
(define-command (session-open-all) "Everything down to the calls (zR)." (interactive) (session-level! (session-here) 3) #f)
(define-command (session-more) "One level more everywhere (>)." (interactive) (let ((s (session-here))) (session-level! s (min 3 (+ 1 (or (ss-level s) 1))))) #f)
(define-command (session-less) "One level less everywhere (<)." (interactive) (let ((s (session-here))) (session-level! s (max 1 (- (or (ss-level s) 3) 1)))) #f)
;; The next node in reading order that OK? accepts, folded or not.
;; COUNT says how many of those a prompt's own numbers have: one that was not read yet and has some is read on the way.
(define (session--jump ok? by none #!optional count)
  (let* ((s (session-here)) (n (ss-node-at s)) (from (session--left! n)))
    (define (unread? x) (and (not (default-object? count)) (sn-is? x 'turn) (sn-did x) (> (count (sn-did x)) 0) (not (sn-read? x))))
    (let again ()
      (let* ((at (if n (sn-index n) 0)) (all (vector->list (session-order))) (inside (sn-path n))
             (next (if (> by 0) (find (lambda (x) (or (and (> (sn-index x) at) (ok? x)) (and (or (> (sn-index x) at) (memq x inside)) (unread? x)))) all)
                       (find (lambda (x) (and (< (sn-index x) at) (or (ok? x) (unread? x)))) (reverse all)))))
        (cond ((not next) (user-error none))
              ((ok? next) (ss-reveal! s next #t))
              (else (sn-read! next) (again)))))))
(define (session--error? n) (or (sn-failed? n) (sn-is? n 'error)))
(define (session--edit? n) (and (sn-is? n 'call) (agent-entry-edit? (sn-row n))))
(define (session--prompt? n) (and (sn-is? n 'turn) (eq? (sn-kind (sn-parent n)) 'session)))
(define-command (session-next-prompt) "Your next prompt (]q)." (interactive) (session--jump session--prompt? 1 "No later prompt"))
(define-command (session-previous-prompt) "Your previous prompt ([q)." (interactive) (session--jump session--prompt? -1 "No earlier prompt"))
(define-command (session-next-error) "The next failure (]e)." (interactive) (session--jump session--error? 1 "No later failure" did-failed))
(define-command (session-previous-error) "The previous failure ([e)." (interactive) (session--jump session--error? -1 "No earlier failure" did-failed))
(define-command (session-next-edit) "The next edit (]d)." (interactive) (session--jump session--edit? 1 "No later edit" did-edits))
(define-command (session-previous-edit) "The previous edit ([d)." (interactive) (session--jump session--edit? -1 "No earlier edit" did-edits))
(define (session--line n) (goto-char (point-min)) (forward-line (- n 1)))
(define-command (session-first #!optional n) "The first line, or line N (gg)." (interactive "P") (session--leave!) (session--line (if (number? n) n 1)) #f)
(define-command (session-last #!optional n) "The end, or line N (G)." (interactive "P") (session--leave!)
  (if (number? n) (session--line n) (session--go (last (filter si-stop? (ss-items (session-here)))))) #f)
(define-command (session-reread) "Read this session again (gr)." (interactive)
  (let* ((s (session-here)) (way (let ((n (ss-node-at s))) (if n (map sn-key (sn-path n)) '()))) (source (session--main-source)))
    (session--fresh! source)
    (source-read-prompts source (source-read-now source) (lambda () (session--took-in! source)))
    ;; Down to where they were, reading on the way.
    (ss-render! s (fold-left (lambda (at key)
                               (when (and at (not (sn-read? at))) (sn-read! at))
                               (or (session-node key) at))
                             #f way))
    (session--read-more source))
  #f)
(define-command (session-no-insert) "Say how to write to the agent (i)." (interactive) (user-error "This is a record; P writes to the agent"))

;;;; Opening a session, its views at the same place, and back again
(define session-first-view 7)                 ; the list with the entry beside it; session-show-1 … 6 show the others
(defvar session-panes 'last "How many panes a session opens with, 1 or 2; any other value: as you left it (p).")
(defvar session-beside 'last "What a session opens with beside its list, entry, time or context; any other value: as you left it (t, c).")
(define-command (session-panes-toggle) "One pane or two, now and for the next sessions (p)." (interactive) (require 'session-combined) (combined--panes!) #f)
(define-command (session-time-line) "Show beside the list what ran when, or the entry again (t)." (interactive) (require 'session-combined) (combined--beside! 5) #f)
(define-command (session-what-it-knows) "Show beside the list what your next prompt is sent with, or the entry again (c)." (interactive) (require 'session-combined) (combined--beside! 6) #f)
(define (session-shown) (if session--now (session--view-shown session--now) 0))
(define session--files '((2 . session-sections) (3 . session-panes) (4 . session-search) (5 . session-timeline) (6 . session-context) (7 . session-combined)))      ; loaded when first shown
(define (session--view-numbered k)
  (or (find (lambda (v) (= (session-view-number v) k)) session--views)
      (let ((file (assv k session--files))) (and file (begin (require (cdr file)) (find (lambda (v) (= (session-view-number v) k)) session--views))))))
(define (session--live? s) (and (memq (ss-buffer s) (buffer-list)) #t))
(define (session--states-of m) (filter (lambda (s) (and (eq? (ss-model s) m) (session--live? s))) session--states))
(define (session--state-of v)                 ; the state of the view V for the session this is about
  (or (find (lambda (s) (eq? (ss-view s) v)) (session--states-of session--now))
      (let* ((mode (symbol-append 'session- (session-view-name v) '-mode)) (b (agent-surface (string-append "*" (session-view-title v) ": " (cut (agent-tree--one-line (agent-name (session-agent))) 60) "*") mode))
             (s (ss--make session--now v b '() (make-string-hash-table) '() #f "" '() #f #f (make-equal-hash-table))))
        (with-current-buffer b (setq-local session--state s) (setq-local display-line-numbers #f))
        (set! session--states (cons s session--states)) s)))
(define (session--state-shown) (let ((v (session--view-numbered (session-shown)))) (and v (find (lambda (s) (eq? (ss-view s) v)) (session--states-of session--now)))))
;; The node the view that is shown now stands on.
(define (session--place-now)
  (if (= (session-shown) 1)
      (let* ((t (find (lambda (t) (and (pair? (agent-tree--windows t)) (session--source-for (agent-tree--agent t)))) (agent-tree--trees))) (i (and t (agent-tree--item-at t)))
             (n (and i (not (equal? (agent-item-key i) (session--tree-at session--now))) (memq (agent-item-kind i) '(turn row step run crew)) (pair? (agent-item-rows i)) (car (agent-item-rows i)))))
        (and n (session-of-id (session--source-for (agent-tree--agent t)) (agent-tree--record-of t n))))
      (let ((s (session--state-shown))) (and s (ss-node-at s)))))
(define (session--source-for agent) (find (lambda (x) (agent-same? (source-agent x) agent)) (session--sources session--now)))
;; The node of the row ID, or the prompt it is in while that is not read.
(define (session-of-id source id)
  (or (session-of-row source id) (let ((start (fold-left (lambda (at start) (if (<= start id) start at)) #f (source-starts source)))) (and start (session-of-row source start)))))
(define (session-show k)
  (let* ((m session--now) (place (or (session--place-now) (session--place m))) (old (session--state-shown)) (v (and (> k 1) (or (session--view-numbered k) (user-error "There is no view ~a" k)))))
    (when old
      (unless (eq? (session-view-ask (ss-view old)) 'none) (session--asked! m (ss-query old)))
      (when (session-view-stop (ss-view old)) ((session-view-stop (ss-view old)) old)))
    (session--place! m place)
    (session--view-shown! m k)
    (if (not v) (session--show-tree place)
        (let ((s (session--state-of v)))
          (switch-to-buffer (ss-buffer s))
          (when (session-view-start v) ((session-view-start v) s))
          (ss-render! s)
          (unless (or (eq? (session-view-ask v) 'none) (string=? (ss-query s) (session--asked m))) ((session-view-ask v) s (session--asked m)))
          (cond ((and place (not (sn-is? place 'session))) (ss-reveal! s place #t))
                ((filter si-stop? (ss-items s)) => (lambda (all) (when (pair? all) (session--go (last all))))))      ; the newest
          (ss-see! s (point) (point) #f #t)
          (session--follow))))
  #f)
(define (session--show-tree place)
  (let* ((m session--now) (agent (if place (sn-agent place) (session-agent))) (id (and place (sn-id place))))
    (agent-tree-open (session-agent) (session-from m))
    (unless (agent-same? agent (session-agent)) (agent-tree-open agent (current-buffer)))
    (when id (agent-tree--reveal (agent-tree--here) #t (if (sn-is? place 'helper) (agent-entry-parent (sn-row place)) id)) (recenter-point 'center))
    (let ((i (agent-tree--item-at (agent-tree--here)))) (session--tree-at! m (and place i (agent-item-key i))))))
(define (session-visit-agent agent #!optional from)
  "Show the session of AGENT at its newest prompt; q goes back to FROM."
  (let ((m (guard (e (#t #f)) (session-for agent session--came!))))      ; an older Workbench refuses what is asked, and the tree tells any other fault
    (cond ((and m (session-told?))
           (when (and from (not (default-object? from))) (session-from! m from))
           (session--beat-on!)
           (session-show (if (> (session-shown) 1) (session-shown) session-first-view)))
          (else (when m (session-forget! m)) (agent-tree-open agent from))))
  #f)
;; From the buffer the reader is in to the view K of the same session.
(define (session--switch k)
  (if session--state (session-here)
      (let* ((t (agent-tree--here)) (agent (agent-tree--agent t)))
        (or (find (lambda (m) (set! session--now m) (session--source-for agent)) sessions)
            (begin (guard (e (#t (user-error "The other views need a newer Workbench"))) (session-for agent session--came!))
                   (unless (session-told?) (session-forget! session--now) (user-error "The other views need a newer Workbench"))
                   (session-from! session--now (agent-tree--from t)) (session--beat-on!)))
        (session--view-shown! session--now 1)))
  (session-show k))
(define-command (session-quit) "Back to where this session was opened from (q)." (interactive)
  (let* ((s (session-here)) (from (session-from (ss-model s))) (stop (session-view-stop (ss-view s))) (host (and (eqv? (session-shown) 7) (ss-local s 'host))))
    (cond (host (panes--back! host))          ; it stands beside the list
          (else (session--place! (ss-model s) (ss-node-at s))
                (when stop (stop s))
                (if (and from (memq from (buffer-list))) (switch-to-buffer from) (agent-sessions)))))
  #f)
;; Tell the view when point went to another node, what is known of it is more, or the words to mark are others.
(define (session--follow)
  (let ((s session--state))
    (when (and s (session-view-moved (ss-view s)))
      (set! session--now (ss-model s))
      (let* ((n (ss-node-at s)) (now (list n (ss-query s) (and n (sn-tick n)))))
        (unless (and (ss-at s) (every equal? (ss-at s) now))
          (ss-at! s now)
          ((session-view-moved (ss-view s)) s n))))))
(add-hook! 'post-command-hook session--follow)
;; The width changed: lay out again.
(add-hook! 'window-configuration-change-hook
           (lambda ()
             (for-each (lambda (s) (when (and (session--live? s) (pair? (ss-windows s)) (pair? (ss-items s)))
                                     (let ((w (with-current-buffer (ss-buffer s) (agent-tree-columns)))) (unless (eqv? w (ss-local s 'columns)) (ss-local! s 'columns w) (ss-render! s)))))
                       session--states)))

;;;; Going on while the agent works
;; Something came to the session M: what is seen of it is drawn again, and who stood at the end goes on standing there.
(define (session--came! m new?)
  (for-each (lambda (s) (when (ss-seen? s) (session--redraw! s new?))) (session--states-of m)))
;; Whether S is in a window, or what is read of it.
(define (ss-seen? s) (or (pair? (ss-windows s)) (let ((reader (ss-local s 'reader))) (and reader (any (lambda (w) (eq? (window-buffer w) reader)) (window-list))))))
(define (session--redraw! s new?)
  (let* ((stops (filter si-stop? (ss-items s))) (at-end? (and new? (pair? stops) (eq? (ss-item-at s) (last stops)))))
    (ss-render! s)
    (when at-end?
      (with-current-buffer (ss-buffer s)
        (session--go (last (filter si-stop? (ss-items s))))
        (for-each (lambda (w) (set-window-point! w (point))) (ss-windows s))
        (ss-see! s (point) (point))
        (session--follow)))))
(define session--timer #f)
(define session--beats 0)
(define (session--beat-on!) (unless session--timer (set! session--timer (run-with-timer 2.5 2.5 session--beat))))
(define (session--beat)
  (set! session--beats (+ session--beats 1))
  (set! session--states (filter session--live? session--states))
  (set! sessions (filter (lambda (m) (or (pair? (session--states-of m)) (and (= (session--view-shown m) 1) (begin (set! session--now m) (find (lambda (t) (session--source-for (agent-tree--agent t))) (agent-tree--trees)))))) sessions))
  (if (null? sessions) (begin (cancel-timer session--timer) (set! session--timer #f))
      (for-each (lambda (m)
                  (when (any ss-seen? (session--states-of m))
                    (session-poll! m)
                    (when (and (= 0 (modulo session--beats 4)) (let ((kids (sn-children (session-root)))) (and (pair? kids) (sn-busy? (last kids))))) (session--came! m #f))))      ; how long it has run
                sessions)))

;;;; Keys
(define session--keys
  '((session-toggle "open or close" "TAB" "z a") (session-open "open" "z o") (session-close "close" "z c") (session-visit "open it; every word of a call" "RET") (session-in "open it, then go into it" "l" "g l") (session-out "close it, then go up" "h")
    (session-cycle "prompts, steps, calls, as at first" "S-TAB") (session-more "one level more everywhere" ">") (session-less "one level less everywhere" "<")
    (session-close-all "only the prompts" "z M" "z m") (session-open-all "all down to the calls" "z R" "z r")
    (session-search "search everything as you type; C-s C-r step" "/") (session-search-next "next hit" "n") (session-search-previous "previous hit" "N")
    (session-word-next "search the word at point" "*") (session-word-previous "the same, backward" "#")
    (session-find "find any entry by a few letters" "s") (session-back "back to before the last jump" "C-o") (session-clear "end the search, take the fork mark away" "ESC")
    (session-record "its stored JSON" "J") (session-context "what the model had in front of it here" "C") (session-fork "where a new session would start, and its first prompt" "F")
    (session-message "write to the agent, or the helper at point" "P") (session-copy "copy it" "y") (session-copy-record "copy its JSON" "Y")
    (session-next "next entry" "C-j" "] ]") (session-previous "previous entry" "C-k" "[ [") (session-forward "next of the same level" "g j") (session-backward "previous of the same level" "g k") (session-up "up" "g h")
    (session-next-prompt "your next prompt" "] q") (session-previous-prompt "your previous prompt" "[ q") (session-next-error "next failure" "] e") (session-previous-error "previous failure" "[ e")
    (session-next-edit "next edit" "] d") (session-previous-edit "previous edit" "[ d") (session-first "the start" "g g") (session-last "the end" "G")
    (session-panes-toggle "one pane or two" "p") (session-time-line "the time line beside the list, or the entry again" "t") (session-what-it-knows "the context beside the list, or the entry again" "c")
    (session-reread "read it again" "g r") (session-quit "back to where this was opened from" "q") (session-help "these keys" "?")))
(define session--query-help "In a search: words in any order, in all that was said, run and answered; -word for not. is:failed, is:edit, is:run, is:read,\nis:said, is:you, is:helper, is:running keep one kind; file:NAME what touched a file; in:helper what helpers did.")
(define-command (session-help) "Show the keys (?)." (interactive)
  (agent-tree--show "*Agent Keys*"
                    (string-append (session-view-title (ss-view (session-here))) "\n" (session-view-idea (ss-view (session-here))) "\n\n" (session-view-keys (ss-view (session-here))) "\n\n"
                                   (apply string-append (map (lambda (e) (string-append (string-pad-right (string-join (map (lambda (k) (string-replace k " " "")) (cddr e)) "  ") 14) (cadr e) "\n")) session--keys))
                                   "\n" session--query-help "\n")
                    special-mode) #f)
(define-derived-mode session-view-mode special-mode "Session")
(for-each (lambda (entry)
            (for-each (lambda (key) (evil-define-key 'normal 'session-view-mode key (car entry))) (cddr entry))
            (set-command-cooperative! (car entry)) (put (car entry) 'evil-repeat 'abort))
          session--keys)
(for-each (lambda (key) (evil-define-key 'normal 'session-view-mode key 'session-no-insert)) '("i" "I" "a" "A" "o" "O" "R"))
(evil-define-key 'visual 'session-view-mode "y" 'evil-yank "h" 'evil-backward-char "l" 'evil-forward-char)
(define-command (session-show-1) "The tree." (interactive) (session--switch 1))
(define-command (session-show-2) "Sections: what came of each prompt, by kind." (interactive) (session--switch 2))
(define-command (session-show-3) "Two panes: every entry, and beside it the whole of it." (interactive) (session--switch 3))
(define-command (session-show-4) "Search first: only what matches." (interactive) (session--switch 4))
(define-command (session-show-5) "Time line: what ran when." (interactive) (session--switch 5))
(define-command (session-show-6) "Context: what your next prompt is sent with." (interactive) (session--switch 6))
(define-command (session-show-7) "The list of prompts, what came of them, and the entry beside them." (interactive) (session--switch 7))
(for-each (lambda (k) (let ((c (symbol-append 'session-show- (string->symbol (number->string k))))) (set-command-cooperative! c) (put c 'evil-repeat 'abort))) '(1 2 3 4 5 6 7))
(provide 'session-view)
