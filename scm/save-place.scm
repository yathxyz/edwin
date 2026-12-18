;;;; save-place and recentf: point remembered per file and put back on a fresh visit, and the recently visited
;;;; files. The policy is here: what is recorded and when, the limits, the ignored files, when point is put back.
;;;; The stores are the host's (src/stack.ts): where they live, their format and bounds, reading and writing them.
;;;; Scheme names no path: %save-place-get, %save-place-record! and %recentf-record! take a buffer and act on the
;;;; file it visits or, while find-file-functions or after-write-functions run, the file the host visited or wrote.
;;;; The host calls these procedures through find-file-functions, after-write-functions and, after a command that
;;;; leaves point elsewhere than remembered, save-place-to-alist; an error in any of them is reported and the visit,
;;;; save or command goes on.

(defvar save-place-mode #t
  "Non-#f puts point back where it was the last time a file was visited.")

(defvar save-place-ignore-files-regexp
  "(^|/)(COMMIT_EDITMSG|MERGE_MSG|TAG_EDITMSG|EDIT_DESCRIPTION|git-rebase-todo|addp-hunk-edit\\.diff|svn-commit\\.tmp)$"
  "Files whose place is not restored or kept (a regexp on the file name): the messages git and others hand to $EDITOR start at the top, as in Emacs and Vim.")

(defvar save-place-limit 600
  "How many files save-place remembers; the least recently visited go first.")

(defvar recentf-mode #t
  "Non-#f orders find-file and consult-recent-file by last visit.")

(defvar recentf-max-saved-items 300
  "How many recently visited files are remembered.")

(define (save-place--ignored? file)
  "Whether save-place-ignore-files-regexp, a JavaScript regexp, matches FILE. An empty or invalid one matches nothing."
  (let ((re save-place-ignore-files-regexp))
    (and (string? re) (not (string=? re ""))
         (guard (e (else #f))
           (and (regexp-match-index (regexp re "") file) #t)))))

(define (save-place--limit)
  (if (real? save-place-limit) save-place-limit 0))

(define (save-place-find-file-hook buffer fresh file)
  "On find-file-functions: on a fresh visit of FILE put point in BUFFER back where it was the last time FILE was
visited, unless save-place-mode is off or FILE is ignored (save-place-ignore-files-regexp)."
  (when (and fresh save-place-mode (not (save-place--ignored? file)))
    (let ((place (%save-place-get buffer)))
      (when place
        (goto-char place)
        (%save-place-record! buffer (save-place--limit))))))

(define (save-place-to-alist)
  "Remember point in the current buffer's file, unless the file is ignored (save-place-ignore-files-regexp). Called
after each command that leaves point in a file buffer elsewhere than remembered, outside the minibuffer."
  (let ((file (buffer-file-name)))
    (when (and file (not (save-place--ignored? file)))
      (%save-place-record! (current-buffer) (save-place--limit)))))

(define (recentf-track-opened-file buffer . _)
  "On find-file-functions and after-write-functions: put the file visited or written first in the recent files, keeping
recentf-max-saved-items of them (300 when it is not a positive number), when recentf-mode is on."
  (when recentf-mode
    (let ((n recentf-max-saved-items))
      (%recentf-record! buffer (if (and (real? n) (> n 0)) n 300)))))

(define-command (recentf-cleanup)
  "Forget recent files that no longer exist."
  (%recentf-cleanup!)
  #f)

(add-hook! 'find-file-functions save-place-find-file-hook)
(add-hook! 'find-file-functions recentf-track-opened-file)
(add-hook! 'after-write-functions recentf-track-opened-file)
