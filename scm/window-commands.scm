;;; Window and tab navigation policy.

;; HERE and THERE are rows of window-geometry: the room between them in DIRECTION, and the length of the edge they share.
(define (windmove--gap direction here there)
  (case direction
    ((left) (- (vector-ref here 1) (vector-ref there 3)))
    ((right) (- (vector-ref there 1) (vector-ref here 3)))
    ((up) (- (vector-ref here 2) (vector-ref there 4)))
    ((down) (- (vector-ref there 2) (vector-ref here 4)))))
(define (windmove--shared direction here there)
  (let* ((from (if (memq direction '(left right)) 2 1)) (to (+ from 2)))
    (- (min (vector-ref here to) (vector-ref there to)) (max (vector-ref here from) (vector-ref there from)))))

;; The nearest window in that direction; of those equally near the one with the longest shared edge, then the left or
;; upper one, which window-geometry lists first. A difference of one is a divider, an odd cell or a rounded pixel.
(define (windmove--select direction)
  (let* ((w (selected-window)) (rows (window-geometry)) (here (find (lambda (r) (eq? w (vector-ref r 0))) rows))
         (best (and here
                    (let scan ((rest rows) (best #f) (gap +inf.0) (shared 0))
                      (if (null? rest) best
                          (let* ((r (car rest)) (g (windmove--gap direction here r)) (s (windmove--shared direction here r)))
                            (if (and (not (eq? r here)) (>= g -1) (> s 0)
                                     (or (< (+ g 1) gap) (and (<= g (+ gap 1)) (> s (+ shared 1)))))
                                (scan (cdr rest) r g s)
                                (scan (cdr rest) best gap shared))))))))
    (unless best (user-error "No window ~a" direction))
    (select-window (vector-ref best 0)))
  #f)

(define-command (windmove-left) "Select the window to the left (C-w h)." (windmove--select 'left))
(define-command (windmove-right) "Select the window to the right (C-w l)." (windmove--select 'right))
(define-command (windmove-up) "Select the window above (C-w k)." (windmove--select 'up))
(define-command (windmove-down) "Select the window below (C-w j)." (windmove--select 'down))
(alias! 'evil-window-left 'windmove-left)
(alias! 'evil-window-right 'windmove-right)
(alias! 'evil-window-up 'windmove-up)
(alias! 'evil-window-down 'windmove-down)

(define-command (evil-window-exchange)
  "Exchange the window with the next one, or the last with the one before it (C-w x)."
  (let* ((w (selected-window)) (rest (cdr (memq w (window-list))))
         (other (if (pair? rest) (car rest) (window--before w))))
    (unless other (user-error "No other window"))
    (exchange-windows w other)
    ;; As in Vim, the cursor stays where it is on the screen.
    (select-window other))
  #f)
(define (window--before w)
  (let loop ((windows (window-list)) (before #f))
    (if (eq? (car windows) w) before (loop (cdr windows) (car windows)))))

(define-command (evil-window-move-far-left) "Move the window to the left edge, at full height (C-w H)."
  (move-window-to-edge (selected-window) 'left))
(define-command (evil-window-move-far-right) "Move the window to the right edge, at full height (C-w L)."
  (move-window-to-edge (selected-window) 'right))
(define-command (evil-window-move-very-top) "Move the window to the top, at full width (C-w K)."
  (move-window-to-edge (selected-window) 'top))
(define-command (evil-window-move-very-bottom) "Move the window to the bottom, at full width (C-w J)."
  (move-window-to-edge (selected-window) 'bottom))

(define-command (evil-window-increase-height count) "Make the window COUNT rows taller (C-w +)."
  (interactive "p")
  (resize-window (selected-window) 0 count #t))
(define-command (evil-window-decrease-height count) "Make the window COUNT rows shorter (C-w -)."
  (interactive "p")
  (resize-window (selected-window) 0 (- count) #t))
(define-command (evil-window-increase-width count) "Make the window COUNT columns wider (C-w >)."
  (interactive "p")
  (resize-window (selected-window) count 0 #t))
(define-command (evil-window-decrease-width count) "Make the window COUNT columns narrower (C-w <)."
  (interactive "p")
  (resize-window (selected-window) (- count) 0 #t))

(define-command (evil-window-rotate-downwards)
  "Rotate the buffers through the windows (C-w r)."
  (let ((windows (window-list)))
    (when (pair? (cdr windows))
      (let* ((reversed (reverse windows))
             (state (map (lambda (w) (cons (window-buffer w) (window-point w))) reversed)))
        (for-each (lambda (w entry)
                    (set-window-buffer w (car entry))
                    (set-window-point! w (cdr entry)))
                  windows (cons (car state) (reverse (cdr state)))))))
  #f)

;; Split detached proposals on the same integer edges as redisplay. If space is
;; short, keep the selected branch in preference to the last surviving sibling.
(define (layout--leaves! node visit!)
  (if (= (vector-length node) 2)
      (vector-for-each (lambda (k) (layout--leaves! k visit!)) (vector-ref node 1))
      (visit! node)))
(define (layout--fit node cols rows selected keep! skip!)
  (define (contains? k)
    (or (eq? k selected) (and (= (vector-length k) 2) (vector-index contains? (vector-ref k 1)))))
  (cond ((or (not cols) (%layout-fits? node cols rows)) (layout--leaves! node keep!) node)
        ((or (< cols 1) (< rows 2)) (skip! node "no room") #f)
        (else
         (let* ((h? (string=? (vector-ref node 0) "h")) (kids (vector-ref node 1)) (len (vector-length kids))
                (n (min len (if h? (quotient (+ cols 1) 2) (quotient rows 2))))
                (space (if h? (- (+ cols 1) n) rows)))
           (when (< n len)
             (let* ((sel (vector-index contains? kids)) (last (max (or sel 0) (- n 1))))
               (do ((i (- n 1) (+ i 1))) ((= i len))
                 (unless (= i last) (skip! (vector-ref kids i) "no room")))
               (vector-set! kids (- n 1) (vector-ref kids last))))
           (let fit ((i 0) (edge 0))
             (when (< i n)
               (let* ((next (quotient (* space (+ i 1)) n)) (span (- next edge)))
                 (vector-set! kids i (layout--fit (vector-ref kids i) (if h? span cols) (if h? rows span)
                                                  selected keep! skip!))
                 (fit (+ i 1) next))))
           (if (= n 1) (vector-ref kids 0)
               (begin (when (< n len) (vector-set! node 1 (vector-copy kids 0 n))) node))))))

(define (layout--fit-tab! token count spec)
  (let ((room (%layout-room token count)) (root (vector-ref spec 2)) (target (vector-ref spec 1))
        (selected #f) (i 0) (skipped '()))
    (define (skip! node reason)
      (layout--leaves! node (lambda (leaf) (set! skipped (cons (buffer-name (vector-ref leaf 1)) skipped)))))
    (when room
      (layout--leaves! root (lambda (leaf) (when (= i target) (set! selected leaf)) (set! i (+ i 1))))
      (set! i 0)
      (let ((fitted (layout--fit root (vector-ref room 0) (vector-ref room 1) selected
                                 (lambda (leaf) (when (eq? selected leaf) (vector-set! spec 1 i)) (set! i (+ i 1))) skip!)))
        (unless fitted (user-error "No windows fit; skipped: ~a" (string-join (reverse skipped) "; ")))
        (vector-set! spec 2 fitted)))
    (reverse skipped)))

(define (winner--restore direction)
  (let* ((snapshot (frame-layout (selected-frame) 1024))
         (token (vector-ref snapshot 0))
         (plan (vector-ref snapshot 1))
         (entry (%layout-history-entry token direction)))
    (unless entry
      (user-error (if (eq? direction 'undo) "No earlier window configuration" "No later window configuration")))
    (let ((tab (vector-ref (vector-ref plan 2) (vector-ref plan 1))))
      (vector-set! tab 1 (vector-ref entry 0))
      (vector-set! tab 2 (vector-ref entry 1))
      (vector-set! plan 3 (vector-ref entry 2))
      (frame-layout-apply! token plan))))

(define-command (winner-undo)
  "Go back to the previous window arrangement (C-c <left>)."
  (winner--restore 'undo))
(define-command (winner-redo)
  "Go forward again after winner-undo (C-c <right>)."
  (winner--restore 'redo))

;; Retain only stable tab identity, split shape and detachable views; never the
;; capture token (which would keep the captured frame and all its windows alive).
(define window--configurations (make-weak-hash-table))
(define (window--config-map leaf node)
  (if (and (vector? node) (= (vector-length node) 2))
      (vector (vector-ref node 0) (vector-map (lambda (child) (window--config-map leaf child)) (vector-ref node 1)))
      (leaf node)))
(define (%window-configuration-save)
  (let* ((snap (frame-layout (selected-frame) 1024)) (token (vector-ref snap 0))
         (plan (vector-ref snap 1)) (i (vector-ref plan 1)) (tab (vector-ref (vector-ref plan 2) i))
         (root (window--config-map (lambda (leaf) (%layout-save-view token (vector-ref leaf 0))) (vector-ref tab 2)))
         (key (vector)))
    (hash-table-set! window--configurations key (vector (%layout-tab-id token i) (vector-ref tab 1) root (%window-sizes)))
    key))

(define (%window-configuration-restore! key)
  (let* ((saved (hash-table-ref/default window--configurations key #f))
         (snap (frame-layout (selected-frame) 1024)) (token (vector-ref snap 0))
         (plan (vector-ref snap 1)) (i (vector-ref plan 1)) (tabs (vector-ref plan 2)))
    (unless (and saved (eq? (%layout-tab-id token i) (vector-ref saved 0)))
      (user-error "Window configuration belongs to another frame or tab"))
    (let* ((root (window--config-map (lambda (view) (%layout-resolve-view token view)) (vector-ref saved 2)))
           (tab (vector i (vector-ref saved 1) root))
           (skipped (layout--fit-tab! token (vector-length tabs) tab)))
      (vector-set! tabs i tab)
      (unless (pair? skipped) (vector-set! plan 3 (vector-ref saved 3)))
      (frame-layout-apply! token plan)
      (when (pair? skipped) (message "Skipped (no room): ~a" (string-join skipped "; ")))
      #f)))

(define tab--decimal (regexp "^[+-]?[0-9]+$"))
(define (tab--absent? arg) (or (not arg) (equal? arg "")))
(define (tab--number arg)
  (if (string? arg)
      (let ((text (string-trim arg)))
        (and (regexp-match tab--decimal text) (string->number text)))
      arg))
(define (tab--default-count args)
  (let* ((arg (and (pair? args) (car args)))
         (value (if (tab--absent? arg) 1 (tab--number arg))))
    (if (and (integer? value) (<= (abs value) 9007199254740991)) value (user-error "Count must be an integer"))))
(define (tab--step count)
  (tab-position (+ 1 (modulo (+ (- (tab-position) 1) count) (tab-count))))
  #f)
(define-command (tab-next . count)
  "Switch to the next tab, wrapping at the end."
  (interactive "p")
  (tab--step (tab--default-count count)))
(define-command (tab-previous . count)
  "Switch to the previous tab, wrapping at the start."
  (interactive "<c>")
  (tab--step (- (tab--default-count count))))
(define-command (evil-tab-next . number)
  "Switch to the next tab, or to tab NUMBER (gt)."
  (interactive "<c>")
  (let ((n (and (pair? number) (car number))))
    (if (tab--absent? n) (tab--step 1) (tab-position n)))
  #f)
(define-command (tab-first) "Switch to the first tab." (tab-position 1) #f)
(define-command (tab-last) "Switch to the last tab." (tab-position (tab-count)) #f)
(define-command (tab-select number)
  "Switch to tab NUMBER, starting at 1."
  (interactive "nSelect tab number: ")
  (tab-position number)
  #f)

(define (tab--checked-position arg first last)
  (let ((n (tab--number arg)))
    (if (and (integer? n) (<= first n last))
        n
        (user-error "Tab number must be an integer from ~a to ~a" first last))))

;; Insert SPEC at AT, or omit the old tab at AT if SPEC is #f. Reuse all other
;; captured specs, including their leaf identities and independent points.
(define (tab--publish snapshot at spec active receipt)
  (let* ((tabs (vector-ref (vector-ref snapshot 1) 2))
         (result (make-vector (+ (vector-length tabs) (if spec 1 -1)))))
    (vector-copy! result 0 tabs 0 at)
    (when spec (vector-set! result at spec))
    (vector-copy! result (if spec (+ at 1) at) tabs (if spec at (+ at 1)))
    (frame-layout-apply! (vector-ref snapshot 0) (vector 1 active result receipt))))

(define (tab--new file project)
  ;; Capture before an explicit visit: its file read can suspend, and its hooks can edit the frame.
  (let* ((snapshot (frame-layout (selected-frame) 1024))
         (at (+ 1 (vector-ref (vector-ref snapshot 1) 1))))
    (%call-with-tab-buffer
     (vector-ref snapshot 0) file
     (lambda (buffer)
       (let* ((leaf (with-current-buffer buffer (vector #f buffer (point) (point-min) #f)))
              (spec (if project (vector #f 0 leaf (vector #f project (vector buffer))) (vector #f 0 leaf))))
         (tab--publish snapshot at spec at #f)
         (and file buffer))))))

(define-command (tab-new #!optional file)
  "Open an empty tab, or visit FILE in a new tab."
  (tab--new (and (not (tab--absent? file)) file) #f))

(define-command (tab-close #!optional number)
  "Close tab NUMBER (default: current), keeping its buffers open."
  (let* ((snapshot (frame-layout (selected-frame) 1024))
         (token (vector-ref snapshot 0)) (plan (vector-ref snapshot 1))
         (active (vector-ref plan 1)) (count (vector-length (vector-ref plan 2)))
         (at (if (tab--absent? number) active (- (tab--checked-position number 1 count) 1)))
         (previous (%layout-tab-predecessor token at)))
    (when (= count 1) (user-error "Cannot close the sole tab"))
    (unless (or previous
                (let scan ((i 0))
                  (and (< i count)
                       (or (and (not (= i at)) (not (%layout-tab-predecessor token i))) (scan (+ i 1))))))
      (user-error "Cannot close the last normal tab"))
    (let* ((keep (if (= at active) previous active))
           (next (if (and keep (>= keep 0)) (if (> keep at) (- keep 1) keep)
                     (min at (- count 2)))))
      (tab--publish snapshot at #f next 'close))))

(define-command (tab-undo)
  "Reopen the most recently closed tab."
  (let* ((snapshot (frame-layout (selected-frame) 1024))
         (entry (%layout-closed-tab (vector-ref snapshot 0))))
    (unless entry (user-error "No closed tab"))
    (let ((at (min (vector-ref entry 0) (vector-length (vector-ref (vector-ref snapshot 1) 2)))))
      (tab--publish snapshot at (vector-ref entry 1) at #f))))

(define-command (tab-move number)
  "Move the current tab to position NUMBER, starting at 1."
  (interactive "nMove tab to position: ")
  (%move-selected-tab! (tab--checked-position number 1 (tab-count))))

(define-command (evil-tab-move #!optional number)
  "Move this tab after tab NUMBER (0: first; default: last)."
  (let* ((count (tab-count))
         (after (if (tab--absent? number) count (tab--checked-position number 0 count))))
    (%move-selected-tab! (if (>= after (tab-position)) after (+ after 1)))))

(define-command (tab-rename name)
  "Name the current tab NAME; empty restores its default name."
  (interactive "sRename tab (empty for default): ")
  (let ((label (string-trim (display->string name))))
    (%set-selected-tab-name! (and (not (string-null? label)) label))))

(define (window--page-size)
  (max 1 (- (window-row-count) 2)))

(define (window--scroll-plan target count)
  (let* ((old (window-text-start target))
         (top (motion--row target old count 'screen 'edge))
         (first (vector-ref top 0))
         (last (motion--row target first (- (max 1 (window-row-count)) 1) 'screen 'edge)))
    (vector first top last (- count (vector-ref top 5)))))

(define (window--outside-row p top bottom)
  (cond ((< p (vector-ref top 0)) top)
        ((if (vector-ref bottom 2) (>= p (vector-ref bottom 2)) (> p (vector-ref bottom 1))) bottom)
        (else #f)))

(define (window--emacs-page count)
  (unless (or (zero? count) (scroll-linked-windows! count #t))
    (let* ((target (capture-buffer-edit-target)) (p (point))
           (plan (window--scroll-plan target count))
           (top (vector-ref plan 1)) (bottom (vector-ref plan 2))
           (outside (window--outside-row p top bottom)))
      (cond ((zero? (vector-ref plan 3))
             (let ((edge (if (positive? count) (point-max) (point-min))))
               (if (= p edge) (motion--boundary count) (goto-char edge))))
            (else
             (window-text-start target (vector-ref plan 0))
             (when outside (goto-char (vector-ref outside 0)))))))
  #f)

(define (window--page-argument arg)
  (cond ((eq? arg '-) (- (window--page-size)))
        (arg (prefix-numeric-value arg))
        (else (window--page-size))))

(define-command (scroll-up-command #!optional arg)
  "Scroll the text up nearly a full screen, or ARG rows."
  (interactive "^P")
  (window--emacs-page (window--page-argument arg)))

(define-command (scroll-down-command #!optional arg)
  "Scroll the text down nearly a full screen, or ARG rows."
  (interactive "^P")
  (window--emacs-page (- (window--page-argument arg))))

(for-each (lambda (command) (put command 'multiple-cursors 'once))
          '(scroll-up-command scroll-down-command))

(define window--ink (regexp "[^ \\t]"))

(define (window--row-first-ink row)
  (let ((beg (vector-ref row 0)) (end (vector-ref row 1)))
    (let scan ((from beg))
      (let* ((stop (min end (+ from 4096)))
             (at (regexp-match-index window--ink (buffer-substring from stop))))
        (cond (at (grapheme-start-position (+ from at) 8192))
              ((< stop end) (scan stop))
              (else (if (= beg end) beg (grapheme-offset-position end -1 beg))))))))

(define (window--evil-scroll count style)
  (unless (or (zero? count) (scroll-linked-windows! count (not (eq? style 'line))))
    (let* ((target (capture-buffer-edit-target)) (p (point))
           (plan (window--scroll-plan target count))
           (top (vector-ref plan 1)) (bottom (vector-ref plan 2)) (delta (vector-ref plan 3))
           ;; Half a screen moves point also where the text cannot scroll as far.
           (place (cond ((eq? style 'half) (motion--row target p count 'screen 'edge))
                        ((zero? delta) #f)
                        ((eq? style 'page) (if (positive? delta) top bottom))
                        (else (window--outside-row p top bottom))))
           (landing (if place (window--row-first-ink place) p)))
      (window-text-start target (vector-ref plan 0))
      (goto-char landing)))
  #f)

(define window--half-scrolls (make-weak-hash-table))

(define (window--scroll-half direction count)
  (let* ((window (selected-window))
         (rows (or count (hash-table-ref/default window--half-scrolls window #f)
                   (max 1 (quotient (window-row-count) 2)))))
    (window--evil-scroll (* direction rows) 'half)
    (when count (hash-table-set! window--half-scrolls window count))))

(define (window--scroll-page count)
  (* (window--page-size) (motion--count count)))

(define-command (evil-scroll-down #!optional count)
  "Scroll the window and point down half a screen (C-d)."
  (interactive "<c>")
  (window--scroll-half 1 count))
(define-command (evil-scroll-up #!optional count)
  "Scroll the window and point up half a screen (C-u)."
  (interactive "<c>")
  (window--scroll-half -1 count))
(define-command (evil-scroll-page-down #!optional count)
  "Scroll down a screen (C-f)."
  (interactive "<c>")
  (window--evil-scroll (window--scroll-page count) 'page))
(define-command (evil-scroll-page-up #!optional count)
  "Scroll up a screen (C-b)."
  (interactive "<c>")
  (window--evil-scroll (- (window--scroll-page count)) 'page))
(define-command (evil-scroll-line-down #!optional count)
  "Scroll the text up COUNT lines, keeping point on screen (C-e)."
  (interactive "<c>")
  (window--evil-scroll (motion--count count) 'line))

(define-command (evil-scroll-line-up #!optional count)
  "Scroll the text down COUNT lines (C-y). Unprefixed native C-y yanks newer clipboard text instead."
  (interactive "<c>")
  (let* ((p (point)) (target (capture-buffer-edit-target))
         (text (and (not count) (eq? last-command-event 'C-y) (not (buffer-read-only?))
                    (read-clipboard 'clipboard #t))))
    (unless (and (= p (point)) (buffer-edit-target-live? target))
      (user-error "The scroll target changed"))
    ;; Dispatched anew, the yank goes into a code block as any edit there does; the scroll stays with the whole buffer.
    (if text (%dispatch-selected-command 'system-clipboard-yank (lambda () #f))
        (window--evil-scroll (- (motion--count count)) 'line))))
(set-command-cooperative! 'evil-scroll-line-up)

(define-command (evil-scroll-line-to-top)
  "Scroll so the line with point is at the top (zt)."
  (recenter-point 'top))
(define-command (evil-scroll-line-to-center)
  "Scroll so the line with point is in the middle (zz)."
  (recenter-point 'center))
(define-command (evil-scroll-line-to-bottom)
  "Scroll so the line with point is at the bottom (zb)."
  (recenter-point 'bottom))
(define-command (recenter #!optional arg repaint)
  "Scroll so that the line with point is in the middle of the window, and draw the screen anew.
With a number: on that line of the window, from 0; a negative one counts from the bottom. C-u alone only scrolls."
  (interactive "P\np")
  (when (and repaint (not arg)) (repaint-screen!))
  ;; A linked comparison owns its rows: there point can only go to the middle.
  (if (or (not (or (number? arg) (eq? arg '-))) (scroll-linked-windows! 0 #f))
      (recenter-point 'center)
      (let* ((target (capture-buffer-edit-target)) (rows (window-row-count)) (n (prefix-numeric-value arg))
             (line (max 0 (min (- rows 1) (if (negative? n) (+ rows n) n)))))
        (window-text-start target (vector-ref (motion--row target (point) (- line) 'screen 'edge) 0)))))
(alias! 'recenter-top-bottom 'recenter)

(define (call-with-key-menu name draw use)
  "Show a menu of keys below all windows while USE runs, and give what USE gives. USE gets a procedure (PROMPT) that draws the
menu anew, asks with PROMPT in the echo area and gives the next key, such as \"a\" or \"C-g\". DRAW gets the width in columns and
gives the menu as a list of texts, one with a face as (TEXT . FACE). NAME is the name of its buffer. The selected window, its
point and its selection stay as they are. Only a command can wait for a key."
  (let ((menu (get-buffer-create (generate-new-buffer-name name))) (window #f))
    (define (draw!)
      (let ((pieces (draw (window-column-count window))))
        (with-current-buffer menu
          (erase-buffer)
          (for-each (lambda (piece)
                      (let ((from (point)))
                        (insert (if (pair? piece) (car piece) piece))
                        (when (pair? piece) (put-text-property from (point) 'face (cdr piece)))))
                    pieces))
        (set-window-point! window 1)
        (fit-window-to-buffer window)))
    (with-current-buffer menu
      (setq-local truncate-lines #t)
      (setq-local display-line-numbers #f))
    (dynamic-wind
        (lambda () (set! window (open-bottom-window menu)))
        (lambda () (use (lambda (prompt) (draw!) (vector-ref (read-editor-key prompt) 0))))
        (lambda () (close-bottom-window window)))))

(define-command (read-only-mode)
  "Toggle whether the current buffer is read-only."
  (let ((enable? (not (buffer-read-only?))))
    (set-buffer-read-only! enable?)
    (message "Read-Only mode ~a in current buffer" (if enable? "enabled" "disabled")))
  #f)

(provide 'window-commands)
