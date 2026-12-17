;;; markdown-html.scm --- Markdown to HTML for mail written in Markdown
;;
;;   (markdown->html text) -> the HTML body for TEXT, a fragment without <html> or <body>
;;
;; Pure Scheme over src/scheme.ts primitives only, so it loads in a frame, on edwind and in a bare
;; evaluator. Its output goes to other people's mail clients, so the rules below hold for every input:
;;
;; - Every character of the text, and every attribute value, is escaped (& < > "). Raw HTML in the
;;   Markdown is shown as text, never passed through.
;; - The only elements are p, h1-h6, em, strong, code, pre, blockquote, ul, ol, li, hr, br and a,
;;   with no attribute but ol's start and a's href (always in double quotes).
;; - A link becomes <a href> only for an http:, https: or mailto: target with no space or control
;;   character in it. Any other link or image is left as the Markdown that was written, as text.
;;   ![alt](url) becomes a link with the alt text, never <img>, so the mail fetches nothing.
;; - Every loop consumes at least one line or character, and no opener rescans the rest of the
;;   text after it once failed, so the work is about linear in the input.
;;
;; The subset (docs/design/mail-html.md, "Markdown compose"): paragraphs, where a single newline is
;; <br> because mail writers mean their line breaks; ATX headings; emphasis and strong with * and _;
;; code spans; fenced and indented code; block quotes; bullet and ordered lists, nested;
;; horizontal rules; inline links, images as links, and <url> and <address> autolinks; backslash
;; escapes. A "-- " line (or "--", as notmuch's reader takes it) at top level starts the signature:
;; the rest is <pre>. Not covered: setext headings, reference links, HTML blocks, entity references
;; (they show as written), tables and footnotes. Quotes and lists nest at most
;; markdown-html--max-depth deep; deeper markers are text.

(define markdown-html--max-depth 8)

(define (markdown-html--escape s)
  (string-replace (string-replace (string-replace (string-replace s "&" "&amp;") "<" "&lt;") ">" "&gt;")
                  "\"" "&quot;"))

;; Controls but tab and newline, and lone surrogates, become U+FFFD; CR LF and CR become LF.
(define markdown-html--bad-rx (regexp "[\\x00-\\x08\\x0B-\\x1F\\x7F\\p{Cs}]" "u"))
(define markdown-html--leading-tabs-rx (regexp "^[ \\t]+" "mu"))
(define (markdown-html--clean text)
  (regexp-replace markdown-html--leading-tabs-rx
                  (regexp-replace markdown-html--bad-rx (string-replace (string-replace text "\r\n" "\n") "\r" "\n")
                                  (string (integer->char #xFFFD)))
                  (lambda (m . groups) (string-replace m "\t" "    "))))

;;;; Blocks

(define markdown-html--blank-rx (regexp "^[ \\t]*$" "u"))
(define markdown-html--non-space-rx (regexp "[^ ]" "u"))
;; The line regexps take "s", so . also matches U+2028 and U+2029 and a line never makes them back up.
(define markdown-html--fence-rx (regexp "^( {0,3})(`{3,}|~{3,})(.*)$" "su"))
(define markdown-html--fence-close-rx (regexp "^ {0,3}(`{3,}|~{3,})[ \\t]*$" "u"))
(define markdown-html--heading-rx (regexp "^ {0,3}(#{1,6})(?:[ \\t]+(.*))?$" "su"))
(define markdown-html--hr-rx (regexp "^ {0,3}(?:(?:\\*[ \\t]*){3,}|(?:-[ \\t]*){3,}|(?:_[ \\t]*){3,})$" "u"))
(define markdown-html--quote-rx (regexp "^ {0,3}> ?" "u"))
(define markdown-html--item-rx (regexp "^( {0,3})([-+*]|(\\d{1,9})([.)]))(?:( +)(.*))?$" "su"))

;; Trimming scans from each end of S, never rescanning a run of blanks inside it.
(define (markdown-html--blank-char? c) (or (char=? c #\space) (char=? c #\tab)))
(define (markdown-html--trim-end s start)
  (let loop ((j (string-length s)))
    (if (and (> j start) (markdown-html--blank-char? (string-ref s (- j 1)))) (loop (- j 1)) j)))
(define (markdown-html--trim-blanks s)
  (let* ((n (string-length s))
         (start (let loop ((i 0)) (if (and (< i n) (markdown-html--blank-char? (string-ref s i))) (loop (+ i 1)) i))))
    (substring s start (markdown-html--trim-end s start))))
;; A heading without its closing #s: a run of # at the end, alone or after a blank.
(define (markdown-html--heading-text s)
  (let ((i (let loop ((i (string-length s))) (if (and (> i 0) (char=? (string-ref s (- i 1)) #\#)) (loop (- i 1)) i))))
    (cond ((= i (string-length s)) s)
          ((= i 0) "")
          ((markdown-html--blank-char? (string-ref s (- i 1))) (substring s 0 (markdown-html--trim-end (substring s 0 i) 0)))
          (else s))))

(define (markdown-html--blank? line) (and (regexp-match markdown-html--blank-rx line) #t))
(define (markdown-html--indent line)
  (or (regexp-match-index markdown-html--non-space-rx line) (string-length line)))
(define (markdown-html--signature? line) (or (string=? line "-- ") (string=? line "--")))
(define (markdown-html--fence line)
  (let ((m (regexp-match markdown-html--fence-rx line)))
    (and m (not (and (char=? (string-ref (caddr m) 0) #\`) (string-index (cadddr m) #\`))) m)))
(define (markdown-html--item line depth)
  (and (< depth markdown-html--max-depth) (regexp-match markdown-html--item-rx line)))
(define (markdown-html--quote? line depth)
  (and (< depth markdown-html--max-depth) (regexp-match markdown-html--quote-rx line) #t))

;; Whether LINE ends a paragraph that the lines before it began.
(define (markdown-html--interrupts? line depth)
  (or (markdown-html--blank? line)
      (and (= depth 0) (markdown-html--signature? line))
      (markdown-html--fence line)
      (regexp-match markdown-html--heading-rx line)
      (regexp-match markdown-html--hr-rx line)
      (markdown-html--quote? line depth)
      (let ((m (markdown-html--item line depth)))
        ;; A list interrupts a paragraph only with text after its marker, and an ordered one only from 1.
        (and m (list-ref m 6) (not (string=? (list-ref m 6) ""))
             (or (not (list-ref m 3)) (= (string->number (list-ref m 3)) 1))))))

(define (markdown-html--lines lines lo hi)
  (let loop ((i (- hi 1)) (acc '()))
    (if (< i lo) acc (loop (- i 1) (cons (vector-ref lines i) acc)))))

;; Each block reader takes the lines, its first line I and the end HI of its container, and returns
;; (NEXT . HTML) with NEXT > I.
(define (markdown-html--paragraph lines i hi depth tight)
  (let loop ((j (+ i 1)))
    (if (and (< j hi) (not (markdown-html--interrupts? (vector-ref lines j) depth)))
        (loop (+ j 1))
        (let ((text (string-join (map markdown-html--trim-blanks
                                      (markdown-html--lines lines i j))
                                 "\n")))
          (cons j (if tight
                      (markdown-html--inline text)
                      (string-append "<p>" (markdown-html--inline text) "</p>")))))))

(define (markdown-html--code-block body)
  (string-append "<pre><code>" (markdown-html--escape body) (if (string-null? body) "" "\n") "</code></pre>"))

(define (markdown-html--fenced lines i hi m)
  (let* ((indent (string-length (cadr m)))
         (fence (caddr m))
         (close? (lambda (line)
                   (let ((c (regexp-match markdown-html--fence-close-rx line)))
                     (and c (char=? (string-ref (cadr c) 0) (string-ref fence 0))
                          (>= (string-length (cadr c)) (string-length fence))))))
         (strip (lambda (line) (substring line (min indent (markdown-html--indent line))))))
    ;; An unclosed fence runs to the end of its container.
    (let loop ((j (+ i 1)))
      (if (and (< j hi) (not (close? (vector-ref lines j))))
          (loop (+ j 1))
          (cons (min hi (+ j 1))
                (markdown-html--code-block (string-join (map strip (markdown-html--lines lines (+ i 1) j)) "\n")))))))

(define (markdown-html--indented lines i hi)
  (let loop ((j (+ i 1)) (end (+ i 1)))
    (if (and (< j hi) (or (markdown-html--blank? (vector-ref lines j)) (>= (markdown-html--indent (vector-ref lines j)) 4)))
        (loop (+ j 1) (if (markdown-html--blank? (vector-ref lines j)) end (+ j 1)))
        (cons end (markdown-html--code-block
                   (string-join (map (lambda (l) (substring l (min 4 (markdown-html--indent l))))
                                     (markdown-html--lines lines i end))
                                "\n"))))))

(define (markdown-html--heading lines i m)
  (let* ((level (number->string (string-length (cadr m))))
         (text (markdown-html--heading-text (string-trim (or (caddr m) "")))))
    (cons (+ i 1) (string-append "<h" level ">" (markdown-html--inline text) "</h" level ">"))))

(define (markdown-html--quote lines i hi depth)
  (let loop ((j (+ i 1)))
    (if (and (< j hi) (markdown-html--quote? (vector-ref lines j) depth))
        (loop (+ j 1))
        (let ((inner (list->vector (map (lambda (l) (regexp-replace markdown-html--quote-rx l ""))
                                        (markdown-html--lines lines i j)))))
          (cons j (markdown-html--container "<blockquote>" "</blockquote>"
                                            (markdown-html--blocks inner 0 (vector-length inner) (+ depth 1) #f)))))))

(define (markdown-html--container open close blocks)
  (if (null? blocks)
      (string-append open close)
      (string-append open "\n" (string-join blocks "\n") "\n" close)))

(define (markdown-html--item-kind m) (or (list-ref m 4) (list-ref m 2)))

;; One list item from line I, whose marker match is M: (NEXT LINES INNER-BLANK? TRAILING-BLANK?).
(define (markdown-html--list-item lines i hi depth m)
  (let* ((line (vector-ref lines i))
         (start (+ (string-length (list-ref m 1)) (string-length (list-ref m 2))))
         (spaces (list-ref m 5))
         (content (or (list-ref m 6) ""))
         ;; The column the item's own lines start at; past four spaces the text is indented code.
         (width (if (or (not spaces) (string=? content "") (> (string-length spaces) 4))
                    (+ start 1)
                    (+ start (string-length spaces))))
         (first (if (< width (string-length line)) (substring line width) "")))
    (let loop ((j (+ i 1)) (acc (list first)) (blank (string=? content "")))
      (let ((next (and (< j hi) (vector-ref lines j))))
        (cond ((not next) (markdown-html--item-end j acc))
              ((markdown-html--blank? next) (loop (+ j 1) (cons "" acc) #t))
              ((>= (markdown-html--indent next) width) (loop (+ j 1) (cons (substring next width) acc) #f))
              ((or blank (markdown-html--item next depth) (markdown-html--interrupts? next depth))
               (markdown-html--item-end j acc))
              ;; A lazy line goes on with the item's paragraph.
              (else (loop (+ j 1) (cons (markdown-html--trim-blanks next) acc) #f)))))))

(define (markdown-html--item-end j acc)
  (let trim ((acc acc) (trailing #f))
    (if (and (pair? acc) (pair? (cdr acc)) (string=? (car acc) ""))
        (trim (cdr acc) #t)
        (let ((item (reverse acc)))
          (list j item (and (member "" (cdr item)) #t) trailing)))))

(define (markdown-html--list lines i hi depth m)
  (let ((kind (markdown-html--item-kind m))
        (ordered (list-ref m 3)))
    (let loop ((j i) (m m) (items '()) (loose #f))
      (let* ((item (markdown-html--list-item lines j hi depth m))
             (next (car item))
             (items (cons item items))
             (loose (or loose (caddr item)))
             (m2 (and (< next hi) (markdown-html--item (vector-ref lines next) depth))))
        (if (and m2 (equal? (markdown-html--item-kind m2) kind))
            (loop next m2 items (or loose (cadddr item)))
            (let* ((tag (if ordered "ol" "ul"))
                   (n (and ordered (string->number ordered)))
                   (open (if (and n (not (= n 1)))
                             (string-append "<ol start=\"" (number->string n) "\">")
                             (string-append "<" tag ">"))))
              (cons next
                    (markdown-html--container
                     open (string-append "</" tag ">")
                     (map (lambda (item)
                            (let ((inner (list->vector (cadr item))))
                              (string-append
                               "<li>" (string-join (markdown-html--blocks inner 0 (vector-length inner) (+ depth 1) (not loose)) "\n")
                               "</li>")))
                          (reverse items))))))))))

(define (markdown-html--block lines i hi depth tight)
  (let ((line (vector-ref lines i)))
    (cond ((and (= depth 0) (markdown-html--signature? line))
           (cons hi (string-append "<pre>" (markdown-html--escape (string-join (markdown-html--lines lines i hi) "\n"))
                                   "</pre>")))
          ((markdown-html--fence line) => (lambda (m) (markdown-html--fenced lines i hi m)))
          ((>= (markdown-html--indent line) 4) (markdown-html--indented lines i hi))
          ((regexp-match markdown-html--heading-rx line) => (lambda (m) (markdown-html--heading lines i m)))
          ((regexp-match markdown-html--hr-rx line) (cons (+ i 1) "<hr>"))
          ((markdown-html--quote? line depth) (markdown-html--quote lines i hi depth))
          ((markdown-html--item line depth) => (lambda (m) (markdown-html--list lines i hi depth m)))
          (else (markdown-html--paragraph lines i hi depth tight)))))

;; The HTML of each block of LINES from LO to HI, in order. TIGHT leaves paragraphs out of <p>.
(define (markdown-html--blocks lines lo hi depth tight)
  (let loop ((i lo) (acc '()))
    (cond ((>= i hi) (reverse acc))
          ((markdown-html--blank? (vector-ref lines i)) (loop (+ i 1) acc))
          (else (let ((r (markdown-html--block lines i hi depth tight)))
                  (loop (car r) (cons (cdr r) acc)))))))

;;;; Inlines

(define markdown-html--special-rx (regexp "[\\\\`*_\\[\\]!<\\n]" "u"))
(define markdown-html--ticks-rx (regexp "`+" "uy"))
(define markdown-html--stars-rx (regexp "\\*+" "uy"))
(define markdown-html--unders-rx (regexp "_+" "uy"))
(define markdown-html--punct-rx (regexp "^[\\p{P}\\p{S}]$" "u"))
(define markdown-html--ascii-punct "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")
;; ( target ) after a link's ]: <target> or a target with balanced parentheses one deep, then an
;; optional title. Read a part at a time, each blank run once, so nothing backs up through blanks.
(define markdown-html--blanks-rx (regexp "[ \\t\\n]*" "uy"))
(define markdown-html--angle-target-rx (regexp "<([^<>\\n\\\\]*)>" "uy"))
(define markdown-html--raw-target-rx (regexp "(?:[^\\s()<>\\\\]|\\\\[^]|\\((?:[^\\s()<>\\\\]|\\\\[^])*\\))*" "uy"))
(define markdown-html--title-rx (regexp "\"[^\"]*\"|'[^']*'|\\([^()]*\\)" "uy"))
(define (markdown-html--skip-blanks s i) (+ i (string-length (car (regexp-match markdown-html--blanks-rx s i)))))
;; (TARGET . END) for the ( target ) at I in S, END just past its ), or #f.
(define (markdown-html--link-target s i)
  (and (< i (string-length s)) (char=? (string-ref s i) #\()
       (let* ((i (markdown-html--skip-blanks s (+ i 1)))
              (angle (regexp-match markdown-html--angle-target-rx s i))
              (dest (or angle (regexp-match markdown-html--raw-target-rx s i)))
              (j (+ i (string-length (car dest))))
              (k (markdown-html--skip-blanks s j))
              (title (and (> k j) (regexp-match markdown-html--title-rx s k)))
              (k (if title (markdown-html--skip-blanks s (+ k (string-length (car title)))) k)))
         (and (< k (string-length s)) (char=? (string-ref s k) #\))
              (cons (if angle (cadr angle) (car dest)) (+ k 1))))))
(define markdown-html--target-escape-rx (regexp "\\\\([!-/:-@\\[-`{-~])" "u"))
(define markdown-html--autolink-rx (regexp "<([A-Za-z][A-Za-z0-9+.\\-]{1,31}:[^\\s<>\\x00-\\x1F\\x7F]*)>" "uy"))
(define markdown-html--email-rx
  (regexp "<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~\\-]+@[A-Za-z0-9](?:[A-Za-z0-9\\-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9\\-]{0,61}[A-Za-z0-9])?)*)>" "uy"))
;; ASCII letters spelled out: with "i", Unicode case folding would take U+017F (long s) for s.
(define markdown-html--safe-target-rx (regexp "^(?:[Hh][Tt][Tt][Pp][Ss]?|[Mm][Aa][Ii][Ll][Tt][Oo]):[^\\s\\x00-\\x1F\\x7F]*$" "u"))

(define (markdown-html--safe-target? target) (and (regexp-match markdown-html--safe-target-rx target) #t))
(define (markdown-html--link-open target) (string-append "<a href=\"" (markdown-html--escape target) "\">"))

(define (markdown-html--space? c) (or (not c) (char-whitespace? c)))
(define (markdown-html--punct? c)
  (and c (if (char<? c #\x80)
             (and (string-index markdown-html--ascii-punct c) #t)
             (and (regexp-match markdown-html--punct-rx (string c)) #t))))

(define (markdown-html--code-span text)
  (let ((text (string-replace text "\n" " ")))
    (string-append "<code>"
                   (markdown-html--escape
                    (if (and (>= (string-length text) 2) (string-prefix? " " text) (string-suffix? " " text)
                             (not (markdown-html--blank? text)))
                        (substring text 1 (- (string-length text) 1))
                        text))
                   "</code>")))

;; The HTML of the inline text S (one paragraph or heading). Tokens are strings of finished HTML,
;; delimiter runs #(delim CHAR COUNT OPENS CLOSES), brackets #(bracket TEXT POS) and autolinks.
;; Emphasis pairs are matched as they close, from one stack per character: a closer takes the
;; nearest opener of its character above the innermost open bracket, and openers of the other
;; character between the two become text. So the tags always nest; unmatched runs are text.
(define (markdown-html--inline s)
  (let ((len (string-length s))
        (toks '())
        (n 0)
        (stars '())
        (unders '())
        (brackets '())
        (link-floor -1)
        (closers #f)
        (last-close (or (string-rindex s #\]) -1)))
    (define (push! tok) (set! toks (cons tok toks)) (set! n (+ n 1)))
    (define (text! str) (push! (markdown-html--escape str)))
    (define (stack c) (if (char=? c #\*) stars unders))
    (define (set-stack! c v) (if (char=? c #\*) (set! stars v) (set! unders v)))
    (define (drop-above! pos)
      (let drop ((st stars)) (if (and (pair? st) (> (caar st) pos)) (drop (cdr st)) (set! stars st)))
      (let drop ((st unders)) (if (and (pair? st) (> (caar st) pos)) (drop (cdr st)) (set! unders st))))
    (define (bottom) (if (null? brackets) -1 (vector-ref (car brackets) 2)))
    (define (close-emphasis! d c)
      (let ((st (stack c)))
        (when (and (> (vector-ref d 2) 0) (pair? st) (> (caar st) (bottom)))
          (let* ((o (cdar st))
                 (use (if (and (>= (vector-ref o 2) 2) (>= (vector-ref d 2) 2)) 2 1)))
            (vector-set! o 2 (- (vector-ref o 2) use))
            (vector-set! d 2 (- (vector-ref d 2) use))
            (vector-set! o 3 (cons (if (= use 2) "<strong>" "<em>") (vector-ref o 3)))
            (vector-set! d 4 (cons (if (= use 2) "</strong>" "</em>") (vector-ref d 4)))
            (drop-above! (caar st))
            (when (= (vector-ref o 2) 0) (set-stack! c (cdr (stack c))))
            (close-emphasis! d c)))))
    (define (delimiter! k)
      (let* ((c (string-ref s k))
             (run (car (regexp-match (if (char=? c #\*) markdown-html--stars-rx markdown-html--unders-rx) s k)))
             (e (+ k (string-length run)))
             (before (and (> k 0) (string-ref s (- k 1))))
             (after (and (< e len) (string-ref s e)))
             (left (and (not (markdown-html--space? after))
                        (or (not (markdown-html--punct? after)) (markdown-html--space? before) (markdown-html--punct? before))))
             (right (and (not (markdown-html--space? before))
                         (or (not (markdown-html--punct? before)) (markdown-html--space? after) (markdown-html--punct? after))))
             (opens (if (char=? c #\*) left (and left (or (not right) (markdown-html--punct? before)))))
             (closes (if (char=? c #\*) right (and right (or (not left) (markdown-html--punct? after)))))
             (d (vector 'delim c (string-length run) '() '()))
             (pos n))
        (push! d)
        (when closes (close-emphasis! d c))
        (when (and opens (> (vector-ref d 2) 0)) (set-stack! c (cons (cons pos d) (stack c))))
        e))
    ;; A code span closes at the next whole run of backticks as long as its opener. CLOSERS holds,
    ;; for each length, the starts of the whole runs of that length still ahead, read once from S.
    (define (index-closers!)
      (let loop ((i 0) (runs '()) (longest 0))
        (let ((k (string-search-forward "`" s i)))
          (if k
              (let ((r (string-length (car (regexp-match markdown-html--ticks-rx s k)))))
                (loop (+ k r) (cons (cons k r) runs) (max longest r)))
              (let ((v (make-vector (+ longest 1) '())))
                ;; RUNS is last first, so each length's list comes out in order.
                (for-each (lambda (run) (vector-set! v (cdr run) (cons (car run) (vector-ref v (cdr run))))) runs)
                (set! closers v))))))
    (define (closer! r from)
      (and (< r (vector-length closers))
           (let drop ((starts (vector-ref closers r)))
             (cond ((null? starts) (vector-set! closers r '()) #f)
                   ((< (car starts) from) (drop (cdr starts)))
                   (else (vector-set! closers r (cdr starts)) (car starts))))))
    (define (code! k)
      (unless closers (index-closers!))
      (let* ((ticks (car (regexp-match markdown-html--ticks-rx s k)))
             (r (string-length ticks))
             (end (closer! r (+ k r))))
        (cond (end (push! (markdown-html--code-span (substring s (+ k r) end))) (+ end r))
              (else (text! ticks) (+ k r)))))
    (define (bracket! k image)
      (let ((open (if image "![" "[")))
        (if (< k last-close)
            (begin (set! brackets (cons (vector 'bracket open n) brackets)) (push! (car brackets)))
            (text! open))
        (+ k (string-length open))))
    (define (close-bracket! k)
      (let ((b (and (pair? brackets) (car brackets)))
            (m (and (pair? brackets) (markdown-html--link-target s (+ k 1)))))
        (when b (set! brackets (cdr brackets)))
        (if (not (and b m (> (vector-ref b 2) link-floor)))
            (begin (text! "]") (+ k 1))
            (let ((target (regexp-replace markdown-html--target-escape-rx (car m) "$1"))
                  (end (cdr m)))
              (cond ((markdown-html--safe-target? target)
                     (vector-set! b 1 (markdown-html--link-open target))
                     (unlink-autolinks! (- n (vector-ref b 2) 1))
                     ;; Empty link text or alt text shows the target.
                     (when (= n (+ (vector-ref b 2) 1)) (text! target))
                     (push! "</a>")
                     ;; No link inside a link: earlier brackets are text now.
                     (set! link-floor (vector-ref b 2))
                     (drop-above! (vector-ref b 2)))
                    (else (text! (substring s k end))))
              end))))
    ;; An autolink is #(autolink HTML TEXT), so a link formed around it can make it text.
    (define (autolink! k)
      (let ((m (regexp-match markdown-html--autolink-rx s k))
            (e (regexp-match markdown-html--email-rx s k)))
        (define (link! target shown)
          (push! (vector 'autolink (string-append (markdown-html--link-open target) (markdown-html--escape shown) "</a>")
                         (markdown-html--escape shown))))
        (cond ((and m (markdown-html--safe-target? (cadr m))) (link! (cadr m) (cadr m)) (+ k (string-length (car m))))
              (m (text! (car m)) (+ k (string-length (car m))))
              (e (link! (string-append "mailto:" (cadr e)) (cadr e)) (+ k (string-length (car e))))
              (else (text! "<") (+ k 1)))))
    (define (unlink-autolinks! count)
      (let walk ((ts toks) (count count))
        (when (> count 0)
          (let ((t (car ts)))
            (when (and (vector? t) (eq? (vector-ref t 0) 'autolink)) (vector-set! t 1 (vector-ref t 2))))
          (walk (cdr ts) (- count 1)))))
    (define (backslash! k)
      (let ((c (and (< (+ k 1) len) (string-ref s (+ k 1)))))
        (cond ((and c (char=? c #\newline)) (+ k 1))
              ((and c (string-index markdown-html--ascii-punct c)) (text! (string c)) (+ k 2))
              (else (text! "\\") (+ k 1)))))
    (define (special k)
      (let ((c (string-ref s k)))
        (case c
          ((#\\) (backslash! k))
          ((#\newline) (push! "<br>\n") (+ k 1))
          ((#\`) (code! k))
          ((#\* #\_) (delimiter! k))
          ((#\[) (bracket! k #f))
          ((#\!) (if (and (< (+ k 1) len) (char=? (string-ref s (+ k 1)) #\[)) (bracket! k #t) (begin (text! "!") (+ k 1))))
          ((#\]) (close-bracket! k))
          (else (autolink! k)))))
    (let loop ((i 0))
      (when (< i len)
        (let ((k (or (regexp-match-index markdown-html--special-rx s i) len)))
          (when (> k i) (text! (substring s i k)))
          (when (< k len) (loop (special k))))))
    (let ((out (open-output-string))
          (put (lambda (str out) (write-string str out))))
      (for-each (lambda (t)
                  (cond ((string? t) (put t out))
                        ((eq? (vector-ref t 0) 'delim)
                         (for-each (lambda (x) (put x out)) (reverse (vector-ref t 4)))
                         (put (make-string (vector-ref t 2) (vector-ref t 1)) out)
                         (for-each (lambda (x) (put x out)) (vector-ref t 3)))
                        (else (put (vector-ref t 1) out))))
                (reverse toks))
      (get-output-string out))))

(define (markdown->html text)
  "The HTML body for the Markdown TEXT: a fragment, every text character escaped, links only to http:, https: and mailto:."
  (let* ((lines (list->vector (string-split (markdown-html--clean text) #\newline)))
         (blocks (markdown-html--blocks lines 0 (vector-length lines) 0 #f)))
    (if (null? blocks) "" (string-append (string-join blocks "\n") "\n"))))

(provide 'markdown-html)
