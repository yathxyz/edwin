;;; ai-chat-conversation.scm --- What a buffer says to a model  -*- scheme -*-
;;
;; Reads the turns of a conversation out of any buffer. Earlier answers have the text property ai-role; in Markdown, turns can
;; stand between comments instead, and a heading can hold a conversation of its own.
(require 'ai-chat-settings)

;;;; Comments in Markdown

(defvar ai-chat-markers '()
  "What the comments <!-- ai:NAME key=\"value\" --> of a Markdown buffer mean, as (NAME BODY READ WRITE). See ai-chat-define-marker.")

(define (ai-chat-define-marker name . options)
  "Give the comment <!-- ai:NAME key=\"value\" --> a meaning. OPTIONS are
 :body   what belongs to it: end, the lines up to <!-- ai:end -->; fence, the fenced block below it; #f, the default, nothing
 :read   a procedure (attributes text) that gives what the comment means for a request, or #f when it cannot be used:
         an alist of messages (as for ai-send), settings (for this turn and those after it) and turn (settings for this turn)
 :write  a procedure (attributes text) that gives the comment with its text, for the turns that Edwin writes.
ATTRIBUTES is an alist of symbols and strings, TEXT a string. Without :read the comment and its text are left out."
  (define (option key default) (let ((tail (memq key options))) (if tail (cadr tail) default)))
  (let ((body (option ':body #f)))
    (set! ai-chat-markers
          (append (remove (lambda (marker) (eq? (car marker) name)) ai-chat-markers)
                  (list (list name body (option ':read (lambda (attributes text) '()))
                              (option ':write (lambda (attributes text) (ai-chat-comment name attributes body text))))))))
  name)

(define ai-chat--entities '(("&" . "&amp;") ("\"" . "&quot;") ("<" . "&lt;") (">" . "&gt;") ("\n" . "&#10;")))
(define (ai-chat--escape text)
  (fold (lambda (row text) (regexp-replace (regexp (car row)) text (cdr row))) text ai-chat--entities))
(define (ai-chat--unescape text)
  (fold (lambda (row text) (regexp-replace (regexp (cdr row)) text (lambda (match) (car row)))) text (reverse ai-chat--entities)))

(define (ai-chat-comment name attributes body text)
  "The comment NAME with ATTRIBUTES, and TEXT as its BODY: end, fence, json (a fence marked so) or #f."
  (let ((head (string-append "<!-- ai:" (symbol->string name)
                             (apply string-append
                                    (map (lambda (entry) (string-append " " (symbol->string (car entry)) "=\"" (ai-chat--escape (cdr entry)) "\""))
                                         attributes))
                             " -->")))
    (case body
      ((end) (string-append head "\n" text "\n<!-- ai:end -->"))
      ((fence json) (let ((fence (ai-chat-fence text))) (string-append head "\n" fence (if (eq? body 'json) "json\n" "\n") text "\n" fence)))
      (else head))))
(define (ai-chat--write-marker name attributes text)
  ((cadddr (assq name ai-chat-markers)) attributes text))

;; The backticks or tildes of the fence that LINE opens, or #f; and does LINE close the one opened with FENCE?
(define (ai-chat--fence-of line)
  (let ((match (regexp-match (regexp "^ {0,3}(`{3,}(?=[^`]*$)|~{3,})") line))) (and match (cadr match))))
(define (ai-chat--closes? line fence)
  (regexp-match (regexp (string-append "^ {0,3}" fence (substring fence 0 1) "*\\s*$")) line))
;; TEXT with CHANGE made to each line outside a fence, which is told the lines after it too, and a fence it leaves open closed.
(define (ai-chat--outside-fences change text)
  (let loop ((lines (string-split text "\n")) (fence #f) (done '()))
    (cond ((pair? lines)
           (let* ((line (car lines)) (open (and (not fence) (ai-chat--fence-of line))))
             (loop (cdr lines)
                   (cond (open open) ((and fence (ai-chat--closes? line fence)) #f) (else fence))
                   (cons (if (or fence open) line (change line (cdr lines))) done))))
          (fence (string-join (reverse (cons fence done)) "\n"))
          (else (string-join (reverse done) "\n")))))
;; TEXT with nothing in it that would end or begin a turn: a comment that Edwin knows, or one that is not closed.
(define (ai-chat--quote text)
  (define known (regexp (string-append "^<!-- ai:(?:end|" (ai-chat-marker-names) ")\\b")))
  (define (change line after)
    (if (and (string-prefix? "<!--" line)
             (or (regexp-match known line) (not (any (lambda (line) (string-search-forward "-->" line 0)) (cons line after)))))
        (string-append "\\" line)
        line))
  (ai-chat--outside-fences change text))
(define (ai-chat--unquote text)
  (if (string-search-forward "\\<!--" text 0)
      (ai-chat--outside-fences (lambda (line after) (if (string-prefix? "\\<!--" line) (substring line 1) line)) text)
      text))
(define (ai-chat-marker-names)
  "The names of ai-chat-markers as a part of a regexp."
  (string-join (map (lambda (marker) (symbol->string (car marker))) ai-chat-markers) "|"))

(define (ai-chat-message role text)
  "A message for ai-send: TEXT of ROLE, user or assistant."
  (list (cons 'role role) (cons 'text text)))
(define (ai-chat--turn-marker name role)
  (ai-chat-define-marker name ':body 'end
                         ':read (lambda (attributes text)
                                  (list (cons 'turn attributes) (cons 'messages (list (ai-chat-message role (ai-chat--unquote text))))))
                         ':write (lambda (attributes text) (ai-chat-comment name attributes 'end (ai-chat--quote text)))))
(ai-chat--turn-marker 'user 'user)
(ai-chat--turn-marker 'context 'user)
(ai-chat--turn-marker 'assistant 'assistant)

(define (ai-chat--name? text) (and text (regexp-match (regexp "^[A-Za-z0-9_-]{1,64}$") text)))
(define (ai-chat--object? text)
  (and (string-prefix? "{" (string-trim text)) (guard (e (#t #f)) (parse-json text) #t)))
(ai-chat-define-marker 'used ':body 'fence
                       ':read (lambda (attributes text)
                                (let ((tool (assq-ref attributes 'tool)) (id (assq 'id attributes)))
                                  (and id (ai-chat--name? (cdr id)) (ai-chat--name? tool) (ai-chat--object? text)
                                       (list (list 'messages (list '(role . call) id (cons 'name tool) (cons 'arguments text)))))))
                       ':write (lambda (attributes text) (ai-chat-comment 'used attributes 'json text)))
(ai-chat-define-marker 'result ':body 'fence
                       ':read (lambda (attributes text)
                                (and (ai-chat--name? (assq-ref attributes 'id))
                                     (list (list 'messages (append '((role . result)) attributes (list (cons 'result text))))))))
(ai-chat-define-marker 'preset
                       ':read (lambda (attributes text)
                                (let ((name (assq-ref attributes 'name))) (and name (list (list 'settings (cons 'preset name)))))))
;; Read where the conversation of a heading and a file are looked up.
(ai-chat-define-marker 'topic)
(ai-chat-define-marker 'state)

;;;; Where the comments are

;; A comment that was found: its entry in ai-chat-markers, attributes, and where it, its text and all of it begin and end.
(define-record-type ai-chat-mark
  (ai-chat--mark marker attributes start from to end) ai-chat--mark?
  (marker ai-chat--mark-marker) (attributes ai-chat--mark-attributes)
  (start ai-chat--mark-start) (from ai-chat--mark-from) (to ai-chat--mark-to) (end ai-chat--mark-end))
(define (ai-chat--mark-name mark) (car (ai-chat--mark-marker mark)))
(define (ai-chat--mark-body mark) (cadr (ai-chat--mark-marker mark)))

;; What you type behind the end of a turn is your next one.
(define ai-chat--comment-line (regexp "^<!-- ai:([a-z-]+)((?: [a-z-]+=\"[^\"<>]*\")*) -->(?:\\s*$|(?<=^<!-- ai:end -->))"))
(define (ai-chat--attributes text)
  (let loop ((at 0) (found '()))
    (let ((one (regexp-match (regexp " ([a-z-]+)=\"([^\"]*)\"") text at)))
      (if (not one) (reverse found)
          (loop (+ (string-search-forward (car one) text at) (string-length (car one)))
                (cons (cons (string->symbol (cadr one)) (ai-chat--unescape (caddr one))) found))))))

(define (ai-chat--markdown?) (derived-mode-p 'markdown-mode))
;; Is the line at AT, which begins like a comment of ours, one: not an example in a fence, in an answer or in another comment?
(define (ai-chat--comment? at)
  (case (get-text-property at 'ai-role)
    ((tool) #t)
    ((assistant) #f)
    (else
     (and (ai-chat--markdown?) (eq? (markdown-line-context at) 'text)
          (let ((open (buffer-find-string "<!--" at (point-min))))
            (or (not open) (buffer-find-string "-->" open at) (eq? (markdown-line-context open) 'code)
                (not (string-null? (string-trim (buffer-substring (md-bol open) open))))))
          #t))))
;; The next comment at the line start AT or after it.
(define (ai-chat--next-comment at)
  (let ((hit (if (and (<= (+ at 8) (point-max)) (equal? (buffer-substring at (+ at 8)) "<!-- ai:")) at
                 (let ((newline (buffer-find-string "\n<!-- ai:" at (point-max)))) (and newline (+ newline 1))))))
    (cond ((not hit) #f) ((ai-chat--comment? hit) hit) (else (ai-chat--next-comment (min (point-max) (+ (md-eol hit) 1)))))))
(define (ai-chat--after-line at) (min (point-max) (+ (md-eol at) 1)))
;; Where the text after what ends at AT begins: the next line, or AT when more stands on this one.
(define (ai-chat--after at)
  (if (string-null? (string-trim (buffer-substring at (md-eol at)))) (ai-chat--after-line at) at))

;; The comments from the line start FROM that begin before LIMIT. WARN is told of those that are not understood.
(define (ai-chat--marks from limit warn)
  (define (read-line at) (regexp-match ai-chat--comment-line (buffer-substring at (md-eol at))))
  (define (end-after at)              ; where <!-- ai:end --> is, unless a turn begins before it
    (let ((next (ai-chat--next-comment at)))
      (and next
           (let* ((line (read-line next)) (marker (and line (assq (string->symbol (cadr line)) ai-chat-markers))))
             (cond ((and line (equal? (cadr line) "end")) next)
                   ((and marker (eq? (cadr marker) 'end)) #f)
                   (else (end-after (ai-chat--after-line next))))))))
  (define (fence-after at)              ; the text and the end of the fence at AT, as (FROM TO END)
    (let ((fence (ai-chat--fence-of (buffer-substring at (md-eol at)))) (from (ai-chat--after-line at)))
      (and fence
           (let loop ((line from))
             (cond ((ai-chat--closes? (buffer-substring line (md-eol line)) fence) (list from (max from (- line 1)) (md-eol line)))
                   ((= (md-eol line) (point-max)) #f)
                   (else (loop (ai-chat--after-line line))))))))
  (let loop ((at (ai-chat--next-comment from)) (marks '()))
    (define (skip why)
      (when why (warn at why))
      (loop (ai-chat--next-comment (ai-chat--after-line at)) marks))
    (if (or (not at) (>= at limit)) (reverse marks)
        (let* ((line (read-line at)) (marker (and line (assq (string->symbol (cadr line)) ai-chat-markers))) (next (ai-chat--after-line at)))
          (define (found from to end)
            (loop (and (< end (point-max)) (ai-chat--next-comment (ai-chat--after-line end)))
                  (cons (ai-chat--mark marker (ai-chat--attributes (caddr line)) at from to end) marks)))
          (cond ((not marker)
                 (let ((name (cadr (regexp-match (regexp "^<!-- ai:([a-z-]*)") (buffer-substring at (md-eol at))))))
                   (skip (cond ((equal? name "end") "ends nothing")
                               ((assq (string->symbol name) ai-chat-markers) "is not written as Edwin reads it")
                               (else #f))))) ; one of yours that means nothing to Edwin
                ((eq? (cadr marker) 'end)
                 (let ((end (end-after next)))
                   (if end (found next (max next (- end 1)) (+ end (string-length "<!-- ai:end -->"))) (skip "has no <!-- ai:end -->"))))
                ((eq? (cadr marker) 'fence)
                 (let ((body (fence-after next))) (if body (apply found body) (skip "has no fenced text below it"))))
                (else (found at at (md-eol at))))))))

;;;; Topics

;; The settings of the topic comment right below the heading at HEADING, as (AFTER . ATTRIBUTES), or #f.
(define (ai-chat--topic-below heading)
  (let* ((at (ai-chat--after-line heading))
         (line (and (> at heading) (regexp-match ai-chat--comment-line (buffer-substring at (md-eol at))))))
    (and line (equal? (cadr line) "topic") (ai-chat--comment? at)
         (cons (ai-chat--after-line at) (ai-chat--attributes (caddr line))))))
;; What the conversation at END is when a heading before it is a topic: (ATTRIBUTES (START . END) ...), the text of the topic
;; and of each heading on the way to END, without those beside the way. Under no topic it is the last heading alone.
(define (ai-chat--topic end)
  (define (any-topic? before)
    (let ((hit (buffer-find-string "<!-- ai:topic" before (point-min))))
      (and hit (or (let ((heading (and (> hit (point-min)) (md-bol (- hit 1)))))
                     (and heading (> (md-level heading) 0) (ai-chat--topic-below heading)))
                   (any-topic? hit)))))
  (and (any-topic? end)
       (let ((last (md-prev end)))
         (let loop ((heading last) (stop end) (ranges '()))
           (let ((topic (and heading (ai-chat--topic-below heading))))
             (cond (topic (cons (cdr topic) (cons (cons (min stop (car topic)) stop) ranges)))
                   (heading
                    (let ((parent (and (> (md-level heading) 1) (md--backward heading (- (md-level heading) 1)))))
                      (loop parent (and parent (md-next (+ parent 1))) (cons (cons heading stop) ranges))))
                   (else (list '() (cons last end)))))))))

(define-command (ai-chat-set-topic)
  "Make this Markdown heading a conversation of its own: what stands above it and beside it is not sent. Again to undo it."
  (interactive)
  (unless (ai-chat--markdown?) (user-error "A topic is a heading in a Markdown buffer"))
  (let* ((heading (md-require-heading)) (topic (ai-chat--topic-below heading)) (eol (md-eol heading)))
    (if topic (delete-region (+ eol 1) (car topic))
        (save-excursion (goto-char eol) (insert "\n" (ai-chat--write-marker 'topic '() ""))))
    (message (if topic "This heading is no longer a topic" "Only the text under this heading is sent from here"))))

;;;; The conversation

;; The selection as (START . END), or #f.
(define (ai-chat--selected)
  (cond ((evil-visual-kind) (let ((range (evil-visual-range #t))) (cons (car range) (cadr range))))
        ((and (region-active-p) (< (region-beginning) (region-end))) (cons (region-beginning) (region-end)))
        (else #f)))
(define (ai-chat--deselect)
  (when (evil-visual-kind) (evil-exit-visual-state))
  (deactivate-mark!))
;; Point, or the end of the word it is in. In Normal state the character under the cursor counts.
(define (ai-chat--here)
  (let* ((point (point)) (rest (buffer-substring point (md-eol point))) (normal? (eq? evil-state 'normal))
         (word (regexp-match (regexp "^[\\p{L}\\p{M}\\p{N}\\p{Pc}\\p{Pd}\\p{Po}\\p{S}]+") rest)))
    (cond (word (+ point (string-length (car word))))
          ((and normal? (not (string-null? rest))) (+ point (string-length (car (regexp-match (regexp "^\\P{M}\\p{M}*|^.") rest)))))
          (else point))))

(define (ai-chat--by-mode value)
  (if (string? value) value
      (or (any (lambda (entry) (and (derived-mode-p (car entry)) (cdr entry))) (or value '())) "")))
;; TEXT of yours without the empty lines around it and the text BEFORE and AFTER that Edwin wrote there.
(define (ai-chat--strip text before after)
  (let* ((text (string-trim text))
         (text (if (string-prefix? before text) (substring text (string-length before)) text))
         (text (if (string-suffix? after text) (substring text 0 (- (string-length text) (string-length after))) text)))
    (string-trim text)))
;; The turns in the unmarked text of [START, END), each as (ROLE START END). Unless ANSWERS? all of it is yours.
(define (ai-chat--turns start end answers?)
  (define (turn role from to)
    (if (or (>= from to) (string-null? (string-trim (buffer-substring from to)))) '() (list (list role from to))))
  (let loop ((answers (if answers? (text-property-ranges 'ai-role start end) '())) (at start) (turns '()))
    (if (null? answers) (append turns (turn 'user at end))
        (loop (cdr answers) (cadar answers)
              (append turns (turn 'user at (caar answers)) (turn 'assistant (caar answers) (cadar answers)))))))
;; [START, END) without the empty lines around its text.
(define (ai-chat--trimmed start end)
  (let* ((text (buffer-substring start end)) (from (or (regexp-match-index (regexp "\\S") text) 0)))
    (cons (max start (md-bol (+ start from))) (+ start from (string-length (string-trim text))))))

;; MESSAGES with the calls and results after an answer made part of it. WARN is told of one without the other.
(define (ai-chat--join-tools messages warn)
  (define (role message) (assq-ref message 'role))
  (define (tool? message) (memq (role message) '(call result)))
  (define (calls messages)
    (let ((results (filter (lambda (message) (eq? (role message) 'result)) messages))
          (calls (filter (lambda (message) (eq? (role message) 'call)) messages)))
      (define (partner message others) (find (lambda (other) (equal? (assq-ref other 'id) (assq-ref message 'id))) others))
      (unless (every (lambda (call) (partner call results)) calls) (warn #f "A tool call without a result is left out"))
      (unless (every (lambda (result) (partner result calls)) results) (warn #f "A tool result without a call is left out"))
      (filter-map (lambda (call)
                    (let ((result (partner call results)))
                      (and result
                           (list (assq 'id call) (assq 'name call) (assq 'arguments call)
                                 (cons 'outcome (assq-ref result 'outcome "ok")) (assq 'result result)))))
                  calls)))
  (let loop ((rest messages) (joined '()))
    (if (null? rest) (reverse joined)
        (let* ((first (car rest)) (alone? (tool? first))
               (tools (if (eq? (role first) 'user) '() (take-while tool? (if alone? rest (cdr rest))))) (made (calls tools)))
          (loop (list-tail rest (+ (length tools) (if alone? 0 1)))
                (cond ((and alone? (null? made)) joined)
                      ((null? made) (cons first joined))
                      (else (cons (append (if alone? (ai-chat-message 'assistant "") first) (list (cons 'calls made))) joined))))))))

;; What comments set, as an alist of values. WARN is told of what they cannot set.
(define (ai-chat--comment-settings attributes warn)
  (filter-map (lambda (entry)
                (let* ((name (car entry)) (row (assq name ai-chat-settings)) (text (cdr entry))
                       (value (cond ((not row) #f) ((not (string? text)) (list text))
                                    ((memq 'comment row) (ai-chat-read-value name text)) (else #f))))
                  (cond (value (cons name (car value)))
                        (else (warn #f (string-append "A comment cannot set " (symbol->string name) " to \"" (ai-chat-write-value text) "\"")) #f))))
              attributes))

(define (ai-chat-conversation #!optional given sent?)
  "What ai-chat would send from here, as an alist. GIVEN, an alist, has settings that count more than those of the buffer.
SENT? is as for ai-chat-effective-settings.
 settings  every setting of the request
 messages  the turns, as for ai-send
 comment   the settings that comments give this turn, and topic, those of the topic
 start     where your last turn begins, #f when there is none, and end, where it ends
 answer    where the answer goes
 marked?   the turns of this buffer stand between comments, and mark?, your last one does not yet
 warnings  what is wrong with comments, as texts"
  (%ai-take-roles)
  ;; What the comments say has to be known before the text can be read as they say.
  (let* ((yours (ai-chat-effective-settings given '((comment) (topic)))) (page (ai-chat--read yours))
         (settings (ai-chat-effective-settings given page sent?)))
    (append (list (cons 'settings settings) (assq 'comment page) (assq 'topic page))
            (if (every (lambda (name) (equal? (assq-ref yours name) (assq-ref settings name)))
                       '(prompt-prefix response-prefix track-response mark-turns))
                page
                (ai-chat--read settings)))))
;; What ai-chat-conversation gives but for the settings, with the text read as EFFECTIVE says.
(define (ai-chat--read effective)
  (define (setting name) (assq-ref effective name))
  (define before (string-trim (ai-chat--by-mode (setting 'prompt-prefix))))
  (define after (string-trim (ai-chat--by-mode (setting 'response-prefix))))
  (define warnings '())
  (define (warn at why)
    (set! warnings
          (append warnings (list (if at (string-append "Line " (number->string (line-number-at-pos at #t)) ": this comment " why ", so it counts as text") why)))))
  (define messages '())
  (define settings '())
  (define turn '())
  (define last #f)                      ; where your last turn is, (START . END), and what it is: text or comment
  (define kind #f)
  (define answer #f)
  (define (add-text! start end)
    (for-each
     (lambda (part)
       (let ((from (cadr part)) (to (caddr part)))
         (cond ((eq? (car part) 'assistant)
                (set! messages (cons (ai-chat-message 'assistant (string-trim (buffer-substring from to))) messages))
                (set! last #f))
               ((and last (eq? kind 'text)) ; the same turn: a comment or a heading beside the way was between
                (set! messages (cons (ai-chat-message 'user (string-append (assq-ref (car messages) 'text) "\n"
                                                                           (ai-chat--strip (buffer-substring from to) before after)))
                                     (cdr messages)))
                (set! last (cons (car last) to)))
               (else
                (set! messages (cons (ai-chat-message 'user (ai-chat--strip (buffer-substring from to) before after)) messages))
                (set! last (cons from to)) (set! kind 'text) (set! turn '())))))
     (ai-chat--turns start end (setting 'track-response))))
  (define (add-mark! mark)
    (let ((meaning ((caddr (ai-chat--mark-marker mark))
                    (ai-chat--mark-attributes mark) (buffer-substring (ai-chat--mark-from mark) (ai-chat--mark-to mark)))))
      (if (not meaning) (warn (ai-chat--mark-start mark) "cannot be used")
          (let ((read (assq-ref meaning 'messages '())))
            (set! settings (append (ai-chat--comment-settings (assq-ref meaning 'settings '()) warn) settings))
            (unless (null? read)
              (set! messages (append (reverse read) messages))
              (set! turn (assq-ref meaning 'turn '()))
              (set! last (and (eq? (assq-ref (car messages) 'role) 'user) (cons (ai-chat--mark-from mark) (ai-chat--mark-to mark))))
              (set! kind 'comment)
              (set! answer (ai-chat--mark-end mark)))))))
  ;; The comments in [START, END) and the texts between them, as pairs, in order.
  (define (pieces start end)
    (let loop ((marks (ai-chat--marks (md-bol start) end warn)) (at start) (out '()))
      (if (null? marks) (reverse (if (< at end) (cons (cons at end) out) out))
          (loop (cdr marks) (ai-chat--after (ai-chat--mark-end (car marks)))
                (cons (car marks) (if (< at (ai-chat--mark-start (car marks))) (cons (cons at (ai-chat--mark-start (car marks))) out) out))))))
  (define (turn? piece) (and (ai-chat--mark? piece) (memq (ai-chat--mark-name piece) '(user assistant))))
  (define selection (ai-chat--selected))
  (define here (if selection (cdr selection) (ai-chat--here)))
  (define topic (and (not selection) (ai-chat--markdown?) (ai-chat--topic here)))
  (define all (append-map (lambda (range) (pieces (car range) (cdr range)))
                          (if topic (cdr topic) (list (cons (point-min) here)))))
  (define marked? (and (ai-chat--markdown?) (or (setting 'mark-turns) (any turn? all)) #t))
  (cond (selection
         (set! warnings '())
         (add-text! (car selection) here)
         (unless last                   ; it ends in an answer: all of it is what you ask about
           (set! messages (list (ai-chat-message 'user (string-trim (buffer-substring (car selection) here)))))
           (set! last selection))
         (set! kind 'selection)
         (let ((around (find (lambda (piece) (and (ai-chat--mark? piece) (< here (ai-chat--mark-end piece)))) all)))
           (set! answer (if around (ai-chat--mark-end around) here))))
        (else
         ;; In a marked conversation the text between the comments is not part of it, but for what follows the last.
         (let loop ((rest all))
           (unless (null? rest)
             (cond ((ai-chat--mark? (car rest)) (add-mark! (car rest)))
                   ((not (and marked? (any (lambda (piece) (and (ai-chat--mark? piece) (ai-chat--mark-body piece))) (cdr rest))))
                    (add-text! (caar rest) (cdar rest))))
             (loop (cdr rest))))
         (when (eq? kind 'text) (set! answer here))))
  (let ((messages (ai-chat--join-tools (reverse messages) warn))
        (comment (append (ai-chat--comment-settings turn warn) settings))
        (place (and last (ai-chat--trimmed (car last) (cdr last)))))
    (list (cons 'messages messages) (cons 'comment comment)
          (cons 'topic (if topic (ai-chat--comment-settings (car topic) warn) '()))
          (cons 'start (and place (car place))) (cons 'end (and place (cdr place))) (cons 'answer (or answer here))
          (cons 'marked? marked?) (cons 'mark? (and marked? (eq? kind 'text)))
          (cons 'warnings warnings))))

;; What a request from here takes its settings from, the strongest first, each as (SOURCE . ALIST). SENT? is as for
;; ai-chat--with-preset.
(define (ai-chat--layers given conversation sent?)
  (let* ((yours (list (ai-chat--with-preset (or given '()) sent?) ai-chat--next (ai-chat--layer 'buffer)))
         (global (ai-chat--layer 'global))
         (read (lambda (settings . weaker) (ai-chat--no-looser (ai-chat--with-preset settings sent?) (append yours weaker (list global)))))
         (topic (read (assq-ref conversation 'topic)))
         (saved (read (if ai-chat--saved-preset (list (cons 'preset ai-chat--saved-preset)) '()) topic))
         (comment (read (assq-ref conversation 'comment) saved topic)))
    (list (cons 'request (car yours)) (cons 'request (cadr yours)) (cons 'comment comment) (cons 'buffer (caddr yours))
          (cons 'buffer saved) (cons 'topic topic) (cons 'global global))))
(define (ai-chat-setting-source name #!optional conversation)
  "Where a request from here has the value of the setting NAME from: request, comment, buffer, topic or global. A model comes
from where its backend does, if that counts more. CONVERSATION is as for ai-chat-effective-settings."
  (car (find (lambda (layer) (or (assq name (cdr layer)) (and (eq? name 'model) (assq 'backend (cdr layer)))))
             (ai-chat--layers '() (or conversation (ai-chat-conversation)) #f))))
(define (ai-chat-effective-settings #!optional given conversation sent?)
  "Every setting of a request from here as an alist: those of GIVEN count most, then those set for this request, by comments, for
this buffer, by the topic, and for all buffers. CONVERSATION is what ai-chat-conversation gave, when it is known already. The
procedures of a preset that a comment names run only when the request is SENT?."
  (if conversation (ai-chat--merge (map cdr (ai-chat--layers given conversation sent?)))
      (assq-ref (ai-chat-conversation given sent?) 'settings)))

(define (ai-chat-asked-model settings models)
  "The provider and the model that SETTINGS ask, as a pair. MODELS, a list as ai-models gives it, says what they are where
SETTINGS name none. The provider is #f when none is chosen."
  (let* ((backend (assq-ref settings 'backend))
         (row (find (lambda (row) (if backend (equal? (assq-ref row 'name) backend) (assq-ref row 'default))) models)))
    (cons (or backend (and row (assq-ref row 'name)))
          (or (assq-ref settings 'model) (and row (assq-ref row (if backend 'model 'default)))))))
(define (ai-chat-model-label asked)
  "The words for ASKED, a provider and a model as a pair."
  (if (cdr asked) (string-append (car asked) " / " (cdr asked)) (car asked)))

(provide 'ai-chat-conversation)
;;; ai-chat-conversation.scm ends here
