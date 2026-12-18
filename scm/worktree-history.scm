;;; Git log and blame. Commands select their display immediately; Git and the
;;; bounded pulls run in the background. The final count describes the complete
;;; page, not a way to name a file, choose a commit, or manufacture a row.
;; Layout can set punctuation, column widths and faces, never row contents.
;; Blame shrinks the author column to the longest issued name, up to this width.
(define (worktree--history-layout) (vector 5 3 2 " " "  " "(" ")" 20))
(define (worktree--history-pull origin kind filter)
  (worktree--with-repo origin 'git
                       (lambda (repo)
                         (worktree--with-stream origin repo kind filter
                                                (lambda (stream)
                                                  (let loop ((count 0))
                                                    (let* ((page (view-stream-next stream 64 4))
                                                           (end (+ count (vector-length (vector-ref page 0)))))
                                                      (if (vector-ref page 1) (loop end)
                                                          (%worktree-publish! origin repo stream end)))))))))
(define (worktree--history-refresh)
  (%git-history-start! (if (eq? (major-mode) 'git-log-mode) 'log 'blame) 'refresh))
(define (worktree--history-open request kind auto?)
  (let ((origin (vector-ref request 0)))
    (worktree--with-repo origin (vector-ref request 1)
                         (lambda (repo)
                           (if (eq? (%worktree-backend repo) 'git)
                               (%git-history-display! origin repo kind)
                               (if auto?
                                   (worktree--with-stream origin repo 'log #f (lambda (stream) (worktree--jj-pull origin repo stream)))
                                   (user-error "This is a jj workspace: use jj log, or SPC g G and l l for its git repository's log")))))) #f)
(define-command (vc-log)
  "Show the Git or Jujutsu log for the current repository."
  (%call-with-editor-io-or-defer worktree--history-open (%git-history-request 'log) 'log #t))
(define-command (git-log)
  "Show HEAD's history one page at a time; + reads more and RET shows a commit."
  (%call-with-editor-io-or-defer worktree--history-open (%git-history-request 'log) 'log #f))
(define-command (git-log-more)
  "Read the next page from the log's original tip, in the background."
  (case (%git-log-state)
    ((reading) (message "Still reading the log"))
    ((end) (message "No more commits"))
    (else (%git-history-start! 'log 'next))) #f)
(define-command (git-blame)
  "Blame the file beside its buffer, including unsaved edits; RET visits a line's commit."
  (%call-with-editor-io-or-defer worktree--history-open (%git-history-request 'blame) 'blame #f))
(for-each set-command-cooperative! '(vc-log git-log git-blame))
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort)) '(vc-log git-log git-log-more git-blame))
;; The native time-machine mode installs its keymap after snapshot restore.
(define-key git-timemachine-mode-map "p" 'git-timemachine-show-previous-revision)
(define-key git-timemachine-mode-map "n" 'git-timemachine-show-next-revision)
(define-key git-timemachine-mode-map "q" 'git-timemachine-quit)

;; Compare only the alternatives issued for the original row. A status rename
;; can have different HEAD/index spellings; neither spelling is an argument.
(define (worktree--compare-pull origin repo stream)
  (let pages ((kind #f) (revision #f))
    (let* ((page (view-stream-next stream 3 4)) (rows (vector-ref page 0)))
      (do ((i 0 (+ i 1))) ((= i (vector-length rows)))
        (let ((row (vector-ref rows i)))
          (set! kind (vector-ref (vector-ref row 2) 0))
          (set! revision (vector-ref row 1))))
      (if (vector-ref page 1) (pages kind revision)
          (%worktree-publish-panes! origin repo stream
                                    (if (eq? kind 'conflict) '#(ours working theirs) '#(snapshot working))
                                    revision 'working)))))
(define (worktree--compare-stream origin repo)
  (worktree--with-stream origin repo 'diff #f
                         (lambda (stream) (worktree--compare-pull origin repo stream))))
(define (worktree--compare-open origin backend)
  (worktree--with-repo origin backend (lambda (repo) (worktree--compare-stream origin repo))))
(define (worktree--compare-row backend action row)
  (let* ((type (car row)) (key (if (eq? action 'default)
                                   (case type ((git-status) 'head) ((jj-current) 'parent)
                                         ((git-unmerged jj-conflict) 'conflict) (else 'revision))
                                   action))
         (choice (assq key (cdr row))))
    (unless choice
      (user-error (case key ((index) "No index entry here; open the side-by-side conflict for an unmerged file")
                        ((conflict) "No working-copy conflict at point")
                        ((parent) "This change has no first parent to compare")
                        (else "No comparison for this file row"))))
    (%call-with-editor-io-or-defer worktree--compare-open (cadr choice) backend)))

;; Capture in the synchronous interactive spec as well as the callable entry:
;; even asking an outer, non-suspending Scheme caller to defer must not give
;; the command a later row, window, or file buffer.
(define-command (git-compare-side-by-side #!optional row)
  "Compare the file at point with the displayed HEAD or revision; show both sides of an unresolved conflict."
  (interactive (list (%git-compare-row)))
  (worktree--compare-row 'git 'default (or row (%git-compare-row))))
(define-command (git-compare-side-by-side-index #!optional row)
  "Compare the Git status file at point with its index entry."
  (interactive (list (%git-compare-row)))
  (worktree--compare-row 'git 'index (or row (%git-compare-row))))
(define-command (git-compare-side-by-side-conflict #!optional row)
  "Open the Git status file at point as a three-pane text conflict."
  (interactive (list (%git-compare-row)))
  (worktree--compare-row 'git 'conflict (or row (%git-compare-row))))
(define-command (jj-compare-side-by-side #!optional row)
  "Compare the file with the first parent of the working copy or the displayed historical change; open conflicts in three panes."
  (interactive (list (%jj-compare-row)))
  (worktree--compare-row 'jj 'default (or row (%jj-compare-row))))
(define-command (jj-compare-side-by-side-conflict #!optional row)
  "Open conflict panes for the jj working-copy file at point."
  (interactive (list (%jj-compare-row)))
  (worktree--compare-row 'jj 'conflict (or row (%jj-compare-row))))

(define (worktree--compare-file request)
  (let ((origin (vector-ref request 0)) (backend (vector-ref request 1)) (has-file? (vector-ref request 2)))
    (if (not backend)
        (%worktree-local-conflict! origin (and (not has-file?) (read-file-name "Compare file: " #t)))
        (worktree--with-repo
         origin backend
         (lambda (repo)
           (unless has-file?
             (%worktree-comparison-answer! origin repo 'file (read-file-name "Compare file: " #t)))
           (unless (vector-ref request 3)
             (%worktree-comparison-answer!
              origin repo 'revision
              (read-minibuffer-string "Compare with revision: "
                                      (if (eq? (%worktree-backend repo) 'git) "HEAD" "first_parent(@)") #f #t)))
           (worktree--compare-stream origin repo))))))
(define-command (diff-file-revision file revision #!optional request)
  "Compare a live local file with its read-only revision."
  (interactive (list #f #f (%worktree-file-comparison 'revision #f #f)))
  (%call-with-editor-io-or-defer worktree--compare-file (or request (%worktree-file-comparison 'revision file revision))))
(define-command (diff-file-index #!optional file request)
  "Compare a live local file with its read-only Git index entry."
  (interactive (list #f (%worktree-file-comparison 'index #f #f)))
  (%call-with-editor-io-or-defer worktree--compare-file (or request (%worktree-file-comparison 'index file #f))))
(define-command (diff-file-conflict #!optional file request)
  "Open a local conflicted file with ours, the live result, and theirs."
  (interactive (list #f (%worktree-file-comparison 'conflict #f #f)))
  (%call-with-editor-io-or-defer worktree--compare-file (or request (%worktree-file-comparison 'conflict file #f))))
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort))
          '(git-compare-side-by-side
            git-compare-side-by-side-index git-compare-side-by-side-conflict
            jj-compare-side-by-side jj-compare-side-by-side-conflict
            diff-file-revision diff-file-index diff-file-conflict))

;; A rebase's todo: its line commands are plain edits of the host's todo
;; buffer. The host checks the whole text when C-c C-c hands it to Git.
(define git-rebase-todo--commit-line
  "^\\(\\s-*\\)\\(pick\\|p\\|reword\\|r\\|edit\\|e\\|squash\\|s\\|fixup\\|f\\|drop\\|d\\)\\(?:\\s-+-[cC]\\)?\\s-+\\([0-9a-f]\\{4,64\\}\\b.*\\)$")
(define (git-rebase-todo--line) (buffer-substring (line-beginning-position) (line-end-position)))
(define (git-rebase-todo--step? line) (eqv? 0 (string-match-p "^\\s-*[a-z]" line)))
(define (git-rebase-todo--check)
  (unless (%git-rebase-todo-p) (user-error "No rebase waits for this todo")))
;; The commit line at point given VERB (its fixup flag dropped); point to the next line.
(define (git-rebase-todo--set verb)
  (git-rebase-todo--check)
  (let ((start (line-beginning-position)) (line (git-rebase-todo--line)))
    (unless (eqv? 0 (string-match git-rebase-todo--commit-line line))
      (user-error "Not a commit's line: only pick, reword, edit, squash, fixup and drop lines change"))
    (replace-region start (+ start (match-end 3)) (string-append (match-string 1 line) verb " " (match-string 3 line)))
    (goto-char start)
    (forward-line 1)
    (unless (bolp) (goto-char start))
    #f))
;; The step at point moved past the step before it (UP?) or after it; point stays on it, in its column.
(define (git-rebase-todo--move up?)
  (git-rebase-todo--check)
  (unless (git-rebase-todo--step? (git-rebase-todo--line)) (user-error "Not a step of the todo"))
  (let* ((here (line-beginning-position)) (column (- (point) here))
         (there (save-excursion
                  (let next ()
                    (cond ((not (= 0 (forward-line (if up? -1 1)))) #f)
                          ((git-rebase-todo--step? (git-rebase-todo--line)) (line-beginning-position))
                          (else (next)))))))
    (unless there (user-error (if up? "The first step already" "The last step already")))
    (let* ((a (if up? there here)) (z (if up? here there))
           (a-end (save-excursion (goto-char a) (line-end-position)))
           (z-end (save-excursion (goto-char z) (line-end-position)))
           (moved (if up? a (- z-end (- a-end a)))))
      (replace-region a z-end (string-append (buffer-substring z z-end) (buffer-substring a-end z) (buffer-substring a a-end)))
      (goto-char (min (+ moved column) (if up? (+ a (- z-end z)) z-end)))
      #f)))
(define-command (git-rebase-todo-pick)
  "Pick the commit on this todo line (p): use it as it is."
  (git-rebase-todo--set "pick"))
(define-command (git-rebase-todo-reword)
  "Reword the commit on this todo line (r): use it, its message written in a buffer."
  (git-rebase-todo--set "reword"))
(define-command (git-rebase-todo-edit)
  "Edit the commit on this todo line (e): use it, and stop there for amending."
  (git-rebase-todo--set "edit"))
(define-command (git-rebase-todo-squash)
  "Squash the commit on this todo line into the one before it (s), the two messages written as one in a buffer."
  (git-rebase-todo--set "squash"))
(define-command (git-rebase-todo-fixup)
  "Fix up the one before with the commit on this todo line (f): melded into it, its message left out."
  (git-rebase-todo--set "fixup"))
(define-command (git-rebase-todo-drop)
  "Drop the commit on this todo line (d): leave it out."
  (git-rebase-todo--set "drop"))
(define-command (git-rebase-todo-move-up)
  "Move the step at point above the one before it (M-k, M-p)."
  (git-rebase-todo--move #t))
(define-command (git-rebase-todo-move-down)
  "Move the step at point below the one after it (M-j, M-n)."
  (git-rebase-todo--move #f))

;; The time machine: the host reads the revisions and shows the one asked
;; for; a revision is named by its index in the host's list.
(define-command (git-timemachine)
  "Step through the revisions of the file the current buffer visits (SPC g t): its newest committed revision in this window, read in the background; p and n (C-k and C-j) show the older and the newer one, point kept on its line; q leaves."
  (%git-timemachine-open!))
;; Each press goes on from the revision asked for last, so p p reads the one
;; two back even while the first is still being read.
(define (git-timemachine--step older?)
  (let ((state (%git-timemachine-state)))
    (unless state (user-error "Not a git time machine buffer"))
    (let ((count (vector-ref state 0)) (want (vector-ref state 1)))
      (unless count (user-error "Still reading the revisions"))
      (when (< want 0) (user-error "No revision is shown"))
      (let ((k (+ want (if older? 1 -1))))
        (cond ((>= k count) (user-error "This is the oldest revision"))
              ((< k 0) (user-error "This is the newest revision")))
        (%git-timemachine-show! k)))))
;; What the echo area says once revision ROW, #(INDEX PATH HASH DAY AUTHOR SUBJECT), is shown.
(define (git-timemachine-revision-message row total)
  (string-append (vector-ref row 1) " at " (vector-ref row 2)
                 " (" (number->string (- total (vector-ref row 0))) " of " (number->string total) "), "
                 (vector-ref row 3) ", " (vector-ref row 4) ": " (vector-ref row 5)))
(define-command (git-timemachine-show-previous-revision)
  "Show the file's revision before this one (p, C-k), point kept on its line."
  (git-timemachine--step #t))
(define-command (git-timemachine-show-next-revision)
  "Show the file's revision after this one (n, C-j), point kept on its line."
  (git-timemachine--step #f))
(define-command (git-timemachine-quit)
  "Leave the time machine (q): its buffer killed, the file's buffer shown."
  (unless (%git-timemachine-state) (user-error "Not a git time machine buffer"))
  (let ((b (current-buffer)) (source (%git-timemachine-source)))
    (when source
      (for-each (lambda (w) (when (eq? (window-buffer w) b) (set-window-buffer w source))) (window-list)))
    (kill-buffer b)
    #f))
(for-each (lambda (cmd) (put cmd 'evil-repeat 'abort))
          '(git-timemachine git-timemachine-show-previous-revision git-timemachine-show-next-revision git-timemachine-quit))

;; Side-by-side comparisons of files and buffers. The host opens them and
;; applies each change against the texts its comparison was computed from.
(define-command (diff-files left right)
  "Compare two files side by side in their own tab."
  (interactive (list (read-file-name "Compare file: ") (read-file-name "With file: ")))
  (%diff-open-files left right))
(define-command (diff-buffers left right)
  "Compare two live buffers in their own tab."
  (interactive "bCompare buffer: \nbWith buffer: ")
  (%diff-open-buffers left right))
(define-command (diff-buffer-with-file #!optional buffer)
  "Compare the buffer with a read-only snapshot of its file on disk."
  (%diff-buffer-with-file (if (default-object? buffer) #f buffer)))
(define (diff--merged n)
  (when (= n 0) (user-error "No change at point or in the region"))
  (message "Merged ~a ~a" n (if (= n 1) "change" "changes"))
  #f)
;; Between three panes, either side's pane takes its own side of the conflict.
(define (diff--take push?)
  (let* ((pane (%diff-pane)) (column (vector-ref pane 0)))
    (diff--merged
     (cond ((< (vector-ref pane 1) 3) (%diff-merge! push?))
           ((= column 1) (user-error "Choose ours, theirs or both (C-c 1, C-c 2, C-c 3)"))
           (else (%diff-choose! (if (= column 0) 'ours 'theirs)))))))
(define-command (diff-take-change)
  "Take the other pane’s hunk at point, or all hunks intersecting the region."
  (diff--take #f))
(define-command (diff-push-change)
  "Push this pane’s hunk at point, or all hunks intersecting the region."
  (diff--take #t))
(define-command (diff-take-ours)
  "Resolve the conflict at point or in the region with ours."
  (diff--merged (%diff-choose! 'ours)))
(define-command (diff-take-theirs)
  "Resolve the conflict at point or in the region with theirs."
  (diff--merged (%diff-choose! 'theirs)))
(define-command (diff-take-both)
  "Resolve the conflict at point or in the region with both."
  (diff--merged (%diff-choose! 'both)))
(define (diff--toggle what)
  (let ((on (%diff-toggle-ignore! what)))
    (message (if on "Ignoring ~a" "Comparing ~a") what)
    on))
(define-command (diff-toggle-ignore-whitespace)
  "Toggle ignoring whitespace in this comparison."
  (diff--toggle 'whitespace))
(define-command (diff-toggle-ignore-case)
  "Toggle ignoring case in this comparison."
  (diff--toggle 'case))
;; Change navigation: the host keeps the aligned rows and the change point was last moved to.
;; COUNT as the command had it: a number or a numeric string, 1 when absent, zero or below 1; a count that is
;; not whole finds no change.
(define (diff--count count)
  (let ((x (cond ((number? count) count)
                 ((string? count) (string->number (string-trim count)))
                 (else #f))))
    (if (and (real? x) (not (nan? x)) (not (zero? x))) (max 1 x) 1)))
(define (diff--step direction count)
  (let* ((near (%diff-changes-near)) (total (vector-ref near 0))
         (first (vector-ref near (if (> direction 0) 1 2)))
         (n (diff--count count))
         (index (and first (+ first (* (- n 1) direction)))))
    (unless (and index (integer? index) (>= index 0) (< index total))
      (user-error (if (> direction 0) "No next change" "No previous change")))
    (%diff-goto-change! (exact index) (vector-ref near 3))
    (message "Change ~a of ~a" (+ (exact index) 1) total)
    #f))
(define-command (diff-next-change #!optional count)
  "Go to the next change in the comparison."
  (interactive "p")
  (diff--step 1 count))
(define-command (diff-previous-change #!optional count)
  "Go to the previous change in the comparison."
  (interactive "p")
  (diff--step -1 count))
(define-command (diff-close)
  "Close the comparison tab and restore its previous layout."
  (unless (%diff-close!) (user-error "Not in a comparison tab"))
  #f)
(define-command (evil-diffsplit file)
  "Compare the current buffer with FILE (:diffsplit FILE)."
  (interactive "<a>")
  (unless file (user-error "Usage: :diffsplit FILE"))
  (%diff-open-files (current-buffer) file))
(put 'evil-diffsplit 'evil-ex-address 'none)
(for-each (lambda (c) (put c 'evil-repeat 'abort)) '(diff-next-change diff-previous-change))
(set-command-cooperative! 'evil-diffsplit)
(set-command-cooperative! 'diff-files)
(for-each (lambda (cmd) (put cmd 'multiple-cursors 'once))
          '(diff-files diff-buffers diff-buffer-with-file diff-take-change diff-push-change diff-take-ours
                       diff-take-theirs diff-take-both diff-toggle-ignore-whitespace diff-toggle-ignore-case
                       diff-next-change diff-previous-change diff-close evil-diffsplit))

(provide 'worktree-history)
