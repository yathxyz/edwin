;;; vc-conflict.scm --- vc-conflict-mode's commands over Git's and jj's conflict markers

;; A file git or jj left in conflict holds each conflict between markers. git's (merge, diff3 and zdiff3 styles):
;;
;;   <<<<<<< ours          jj's (its default style, `diff`):  <<<<<<< conflict 1 of 1
;;   ours' lines                                              %%%%%%% diff from: base
;;   ||||||| base   (diff3, zdiff3)                           \\\\\\\        to: side #1
;;   the base's lines                                         -a line of the base
;;   =======                                                  +side #1's line in its place
;;   theirs' lines                                             a line both have
;;   >>>>>>> theirs                                           +++++++ side #2
;;                                                            side #2's lines
;;                                                            >>>>>>> conflict 1 of 1 ends
;;
;; A marker is a line that starts with a run of 7 or more of one marker character, then a space or the line's end;
;; a conflict's markers all have its opening marker's length (git's conflict-marker-size, jj's markers made longer
;; than any such run in the text), so a run of another length is text. A conflict runs from an opening marker to
;; the first closing marker of its length after it; an opening marker that none follows is text (jj's longer
;; markers exist for the files that hold such a line). git never lengthens its markers, so a side that holds a line
;; of them is ambiguous: a `<` marker inside is refused below, and so is a git conflict that another `>` marker of
;; its length follows before the next `<` marker of its length, since that later `>` marker may be the real closing
;; marker and the one found a line of theirs. A `|` line in ours of a two-way conflict cannot be told from
;; diff3's base marker; only the explicit known-diff3 commands permit that reading.
;; A conflict is jj's when its first line after the opening marker is `%%%%%%%` or `+++++++` and its labels
;; are jj's, `conflict N of M` and `conflict N of M ends`; else it is git's, and those characters are text in it.
;; For jj, side #1 is ours and side #2 theirs: its first and second section, a snapshot (`+++++++`) as it is, a
;; diff (`%%%%%%%`, then its `\\\\\\\` line) as its ` ` and `+` lines without that first character; a section's
;; label ending `(no terminating newline)` gives its side without its last newline. Anything else between the
;; markers (an opening marker of the same length, markers out of order or missing, a diff line with no ` `, `-` or
;; `+`, jj's snapshot style's `-------`, more than two sides) makes the conflict malformed: it is found, and
;; refused, never resolved by a guess. The commands read the buffer's whole text, narrowed or not; no child runs.

;; A marker: its character, its length, its label, its line's start and the next line's start.
(define (vc-conflict--ch m) (vector-ref m 0))
(define (vc-conflict--n m) (vector-ref m 1))
(define (vc-conflict--label m) (vector-ref m 2))
(define (vc-conflict--ls m) (vector-ref m 3))
(define (vc-conflict--next m) (vector-ref m 4))
;; A conflict: its start, its end (the start of the line after its closing marker), ours, theirs and why it is
;; malformed (#f when it is not), positions from 0 in the text read.
(define (vc-conflict--start c) (vector-ref c 0))
(define (vc-conflict--end c) (vector-ref c 1))
(define (vc-conflict--why c) (vector-ref c 4))
(define vc-conflict--ambiguous "has a possible Git base marker of unknown provenance")

;; The marker on the line that starts at LS in TEXT with 7 of the marker character CH, or #f.
(define (vc-conflict--mark text ls ch)
  (let* ((len (string-length text)) (nl (string-search-forward "\n" text ls)) (le (or nl len)))
    (let run ((k (+ ls 7)))
      (if (and (< k le) (char=? (string-ref text k) ch)) (run (+ k 1))
          (and (or (= k le) (string=? (substring text k le) "\r")
                   ;; Git's separator never has a label
                   (and (char=? (string-ref text k) #\space) (not (char=? ch #\=))))
               (vector ch (- k ls)
                       (if (= k le) "" (let ((rest (substring text k le)))
                                         (string-trim (if (string-suffix? "\r" rest) (substring rest 0 (- (string-length rest) 1)) rest))))
                       ls (if nl (+ nl 1) len)))))))

;; The markers of TEXT on lines that start with RUN (7 of one marker character) inside SPANS (from a line's start
;; to a line's start, in order, apart), in order: a host search finds each, and no other line is looked at.
(define (vc-conflict--marks-in text run spans)
  (let ((line (string-append "\n" run)))
    (let scan ((spans spans) (k 0)
               (out (let ((m (and (pair? spans) (= (caar spans) 0) (string-prefix? run text) (vc-conflict--mark text 0 (string-ref run 0)))))
                      (if m (list m) '()))))
      (let ((hit (and (pair? spans) (string-search-forward line text (max k (- (caar spans) 1))))))
        (cond ((not hit) (reverse out))
              ((>= (+ hit 1) (cdar spans)) (scan (cdr spans) hit out))
              (else (scan spans (+ hit 1) (let ((m (vc-conflict--mark text (+ hit 1) (string-ref run 0)))) (if m (cons m out) out)))))))))
;; Two lists of markers in order, merged.
(define (vc-conflict--merge a b)
  (let merge ((a a) (b b) (out '()))
    (cond ((null? a) (append (reverse out) b))
          ((null? b) (append (reverse out) a))
          ((< (vc-conflict--ls (car a)) (vc-conflict--ls (car b))) (merge (cdr a) b (cons (car a) out)))
          (else (merge a (cdr b) (cons (car b) out))))))

;; The markers of TEXT that the reader needs, in order: every `<` and `>` marker, and the others only between an
;; opening marker and the first closing marker of its length after it, the only place the reader looks at them.
(define (vc-conflict--marks text)
  (let* ((all (list (cons 0 (string-length text))))
         (angles (vc-conflict--merge (vc-conflict--marks-in text "<<<<<<<" all) (vc-conflict--marks-in text ">>>>>>>" all)))
         ;; from the end: each opening marker's span, up to the nearest closing marker of its length after it
         (spans (let back ((ms (reverse angles)) (closers '()) (spans '()))
                  (if (null? ms) spans
                      (let* ((m (car ms)) (n (vc-conflict--n m)))
                        (if (char=? (vc-conflict--ch m) #\>)
                            (back (cdr ms) (cons (cons n (vc-conflict--ls m)) closers) spans)
                            (let ((c (assv n closers)))
                              (back (cdr ms) closers (if c (cons (cons (vc-conflict--next m) (cdr c)) spans) spans))))))))
         ;; the spans made apart, a span inside the one before it dropped and one overlapping it cut
         (apart (let each ((spans spans) (from 0) (out '()))
                  (cond ((null? spans) (reverse out))
                        ((>= (max from (caar spans)) (cdar spans)) (each (cdr spans) from out))
                        (else (each (cdr spans) (cdar spans) (cons (cons (max from (caar spans)) (cdar spans)) out))))))
         (others (if (null? apart) '()
                     (let each ((i 0) (out '()))
                       (if (= i 6) out
                           (each (+ i 1) (vc-conflict--merge (vc-conflict--marks-in text (make-string 7 (string-ref "|=%+\\-" i)) apart) out)))))))
    (vc-conflict--merge angles others)))

;; S without its last newline.
(define (vc-conflict--chop s) (if (string-suffix? "\n" s) (substring s 0 (- (string-length s) 1)) s))
(define (vc-conflict--no-newline? label) (string-suffix? "(no terminating newline)" label))
(define (vc-conflict--digits s i)
  (let more ((k i))
    (if (and (< k (string-length s)) (char<=? #\0 (string-ref s k)) (char<=? (string-ref s k) #\9)) (more (+ k 1))
        (and (> k i) k))))
;; jj's label: conflict N of M.
(define (vc-conflict--jj-label? s)
  (and (string-prefix? "conflict " s)
       (let ((a (vc-conflict--digits s 9)))
         (and a (string-prefix? " of " (substring s a (string-length s)))
              (eqv? (vc-conflict--digits s (+ a 4)) (string-length s))))))

;; A jj diff section's side, from FROM to END, as a list of it, or why it is malformed.
(define (vc-conflict--diff-side text from end)
  (let line ((ls from) (parts '()))
    (if (>= ls end) (list (apply string-append (reverse parts)))
        (let* ((nl (string-search-forward "\n" text ls)) (le (if (or (not nl) (> nl end)) end nl))
               (c (string-ref text ls)))
          (if (string-index " -+" c)
              (line (+ le 1) (if (char=? c #\-) parts (cons (substring text (+ ls 1) (if (< le end) (+ le 1) le)) parts)))
              "has a diff line that starts with neither a space, - nor +")))))

;; A jj conflict's sides, from its MARKS between the opening and the CLOSER, or why it is malformed.
(define (vc-conflict--jj-sides text marks closer)
  (define (upto rest) (vc-conflict--ls (if (pair? rest) (car rest) closer)))
  (let side ((ms marks) (sides '()))
    (if (null? ms)
        (if (= (length sides) 2) (reverse sides)
            (string-append "has " (number->string (length sides)) " sides, not two"))
        (let* ((m (car ms)) (ch (vc-conflict--ch m)))
          (cond ((char=? ch #\+)
                 (let ((body (substring text (vc-conflict--next m) (upto (cdr ms)))))
                   (side (cdr ms) (cons (if (vc-conflict--no-newline? (vc-conflict--label m)) (vc-conflict--chop body) body) sides))))
                ((char=? ch #\-) "is in jj's snapshot style, which is not read here")
                ((not (char=? ch #\%)) "has a marker out of place")
                (else
                 (let* ((sep (and (pair? (cdr ms)) (cadr ms)))
                        (to? (and sep (char=? (vc-conflict--ch sep) #\\) (= (vc-conflict--ls sep) (vc-conflict--next m))))
                        (rest (if to? (cddr ms) (cdr ms)))
                        (got (vc-conflict--diff-side text (vc-conflict--next (if to? sep m)) (upto rest))))
                   (if (string? got) got
                       (side rest (cons (if (vc-conflict--no-newline? (vc-conflict--label (if to? sep m))) (vc-conflict--chop (car got)) (car got))
                                        sides))))))))))

;; The conflict from the opening marker OPEN to CLOSER with the MARKS of its length between them, its sides
;; when they are well formed, else why not; #f, the opening marker being text, with no CLOSER. FOLLOWED: a
;; closing marker of its length follows CLOSER before an opening one.
(define (vc-conflict--read text open marks nested closer followed diff3)
  (and closer
       (let* ((start (vc-conflict--ls open)) (end (vc-conflict--next closer))
              (bad (lambda (why) (vector start end "" "" why)))
              (first (and (pair? marks) (car marks))))
         (cond (nested (bad "holds another conflict"))
               ((and first (string-index "%+" (vc-conflict--ch first)) (= (vc-conflict--ls first) (vc-conflict--next open))
                     (vc-conflict--jj-label? (vc-conflict--label open))
                     (string=? (vc-conflict--label closer) (string-append (vc-conflict--label open) " ends")))
                (let ((sides (vc-conflict--jj-sides text marks closer)))
                  (if (string? sides) (bad sides) (vector start end (car sides) (cadr sides) #f))))
               ;; git's: markers out of order show as another sequence (jj's characters are text in git's conflicts)
               (followed (bad "ends ambiguously, another closing marker of its length following it"))
               (else
                (let* ((seq (filter (lambda (m) (string-index "|=" (vc-conflict--ch m))) marks))
                       (k (length seq)) (sep (and (pair? seq) (list-ref seq (- k 1)))))
                  (cond ((not (or (and (= k 1) (char=? (vc-conflict--ch sep) #\=))
                                  (and (= k 2) (char=? (vc-conflict--ch (car seq)) #\|) (char=? (vc-conflict--ch sep) #\=))))
                         (bad "has its markers out of order, or one missing"))
                        ((and (= k 2) (not diff3)) (bad vc-conflict--ambiguous))
                        (else (vector start end (substring text (vc-conflict--next open) (vc-conflict--ls (car seq)))
                                      (substring text (vc-conflict--next sep) (vc-conflict--ls closer)) #f)))))))))

;; The conflict whose opening marker OPEN is, AFTER being the markers after it: up to the first closing marker of
;; its length, then on to the next `<` or `>` marker of its length, a `>` one making the end ambiguous; #f when no
;; closing marker of its length follows it (LAST: the start of the last closing marker of each length).
(define (vc-conflict--at text open after last diff3)
  (let ((n (vc-conflict--n open)) (l (assv (vc-conflict--n open) last)))
    (and l (> (cdr l) (vc-conflict--ls open))
         (let scan ((ms after) (marks '()) (nested #f) (closer #f))
           (let* ((m (and (pair? ms) (car ms))) (ch (and m (= (vc-conflict--n m) n) (vc-conflict--ch m))))
             (cond ((not m) (vc-conflict--read text open (reverse marks) nested closer #f diff3))
                   ((not ch) (scan (cdr ms) marks nested closer))
                   ((and closer (string-index "<>" ch))
                    (vc-conflict--read text open (reverse marks) nested closer (char=? ch #\>) diff3))
                   (closer (scan (cdr ms) marks nested closer))
                   ((char=? ch #\<) (scan (cdr ms) marks #t closer))
                   ((char=? ch #\>) (scan (cdr ms) marks nested m))
                   (else (scan (cdr ms) (cons m marks) nested closer))))))))

;; The conflicts in TEXT, in order, each from its opening marker's line to the end of its closing marker's. A
;; closing or separating marker outside a conflict is text, and so is an opening marker that no closing marker of
;; its length follows. DIFF3: a base marker is taken for one.
(define (vc-conflicts text diff3)
  (let* ((marks (vc-conflict--marks text))
         (last (let each ((ms marks) (last '()))
                 (cond ((null? ms) last)
                       ((char=? (vc-conflict--ch (car ms)) #\>)
                        (each (cdr ms) (cons (cons (vc-conflict--n (car ms)) (vc-conflict--ls (car ms))) last)))
                       (else (each (cdr ms) last))))))
    (let each ((ms marks) (from 0) (out '()))
      (cond ((null? ms) (reverse out))
            ((or (< (vc-conflict--ls (car ms)) from) (not (char=? (vc-conflict--ch (car ms)) #\<))) (each (cdr ms) from out))
            ((vc-conflict--at text (car ms) (cdr ms) last diff3)
             => (lambda (c) (each (cdr ms) (vc-conflict--end c) (cons c out))))
            (else (each (cdr ms) from out))))))

;; The current buffer's whole text, its restriction aside.
(define (vc-conflict--text)
  (if (= (buffer-size) (buffer-size #f #t)) (buffer-string) (string-join (vector->list (%buffer-lines)) "\n")))

;; Whether TEXT holds a conflict, well formed or not: an opening marker that a closing marker of its length
;; follows. Only `<` and `>` lines are looked at, each found by a host search, and one search for an opening
;; marker's line comes first; a length no closing marker follows is not looked for again.
(define (vc-conflict--any? text)
  (and (or (string-prefix? "<<<<<<<" text) (string-search-forward "\n<<<<<<<" text 0))
       (let each ((opens (vc-conflict--marks-in text "<<<<<<<" (list (cons 0 (string-length text))))) (none '()))
         (and (pair? opens)
              (let ((n (vc-conflict--n (car opens))))
                (if (memv n none) (each (cdr opens) none)
                    (let close ((k (vc-conflict--ls (car opens))))
                      (let ((hit (string-search-forward "\n>>>>>>>" text k)))
                        (cond ((not hit) (each (cdr opens) (cons n none)))
                              ((let ((m (vc-conflict--mark text (+ hit 1) #\>))) (and m (= (vc-conflict--n m) n))) #t)
                              (else (close (+ hit 1))))))))))))

(define (vc--conflict-check)
  "find-file-hook: turn vc-conflict-mode on in a visited file that holds a conflict."
  (unless (or (not (buffer-file-name)) vc-conflict-enabled)
    (when (vc-conflict--any? (vc-conflict--text))
      (vc-conflict-mode 1)))
  #f)
(add-hook! 'find-file-hook vc--conflict-check)

(define (vc-conflict--move forward?)
  (let* ((pt (- (point) 1))
         (cs (vc-conflicts (vc-conflict--text) #f))
         (c (if forward? (find (lambda (c) (> (vc-conflict--start c) pt)) cs)
                (let back ((cs cs) (found #f))
                  (if (and (pair? cs) (< (vc-conflict--start (car cs)) pt)) (back (cdr cs) (car cs)) found)))))
    (unless c (user-error (if forward? "No later conflict" "No earlier conflict")))
    (goto-char (+ 1 (vc-conflict--start c)))
    (when (vc-conflict--why c) (message "This conflict ~a: resolve it by hand" (vc-conflict--why c)))
    #f))

;; Resolve the conflict around point with what KEEP takes from its ours and theirs, as one change, point at its
;; start. A malformed conflict is left as it is, said why.
(define (vc-conflict--keep keep diff3)
  (let* ((pt (- (point) 1)) (text (vc-conflict--text)) (len (string-length text))
         (c (find (lambda (c) (and (<= (vc-conflict--start c) pt)
                                   (or (< pt (vc-conflict--end c)) (= len pt (vc-conflict--end c)))))
                  (vc-conflicts text diff3)))
         (why (and c (vc-conflict--why c))))
    (unless c (user-error "No conflict at point"))
    (when (equal? why vc-conflict--ambiguous)
      (user-error "This conflict ~a: resolve it by hand, or use C-c ^ d u/l/a if you know Git used diff3 or zdiff3" why))
    (when why (user-error "This conflict ~a: resolve it by hand" why))
    ;; a read-only buffer says so first, as the edit would
    (when (and (not (buffer-read-only?))
               (or (< (+ 1 (vc-conflict--start c)) (point-min)) (> (+ 1 (vc-conflict--end c)) (point-max))))
      (signal 'args-out-of-range "Outside the narrowed buffer"))
    (replace-region (+ 1 (vc-conflict--start c)) (+ 1 (vc-conflict--end c)) (keep (vector-ref c 2) (vector-ref c 3)))
    (goto-char (+ 1 (vc-conflict--start c)))
    (when (null? (vc-conflicts (vc-conflict--text) #f)) (message "No conflict left"))
    #f))
(define (vc-conflict--ours ours theirs) ours)
(define (vc-conflict--theirs ours theirs) theirs)
(define (vc-conflict--both ours theirs)
  (string-append (if (and (not (string-null? ours)) (not (string-suffix? "\n" ours)) (not (string-null? theirs)))
                     (string-append ours "\n") ours)
                 theirs))

(define-command (vc-conflict-next)
  "Go to the next conflict's opening marker (] n, C-c ^ n)."
  (vc-conflict--move #t))
(define-command (vc-conflict-previous)
  "Go to the previous conflict's opening marker ([ n, C-c ^ p)."
  (vc-conflict--move #f))
(define-command (vc-conflict-keep-ours)
  "Resolve the conflict at point by keeping ours (C-c ^ u)."
  (vc-conflict--keep vc-conflict--ours #f))
(define-command (vc-conflict-keep-theirs)
  "Resolve the conflict at point by keeping theirs (C-c ^ l)."
  (vc-conflict--keep vc-conflict--theirs #f))
(define-command (vc-conflict-keep-both)
  "Resolve the conflict at point by keeping both (C-c ^ a)."
  (vc-conflict--keep vc-conflict--both #f))
(define-command (vc-conflict-diff3-keep-ours)
  "Keep ours (C-c ^ d u), treating the base marker as such. Use only when you know Git created this conflict in diff3 or zdiff3 style."
  (vc-conflict--keep vc-conflict--ours #t))
(define-command (vc-conflict-diff3-keep-theirs)
  "Keep theirs (C-c ^ d l), treating the base marker as such. Use only when you know Git created this conflict in diff3 or zdiff3 style."
  (vc-conflict--keep vc-conflict--theirs #t))
(define-command (vc-conflict-diff3-keep-both)
  "Keep both (C-c ^ d a), treating the base marker as such. Use only when you know Git created this conflict in diff3 or zdiff3 style."
  (vc-conflict--keep vc-conflict--both #t))
