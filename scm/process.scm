;;; process.scm --- one-shot shell calls and the shared hub process registry  -*- scheme -*-
;;
;; edwind uses a card-less hub PTY (R4.44) for one-shot calls. Standalone desktop Edwin uses native
;; pipes instead. The shared process registry and its process objects belong to edwind (R4.43).

(define (%process-opt opts key . default)
  "The value after keyword KEY in the keyword list OPTS, or DEFAULT (#f)."
  (let loop ((o opts))
    (cond ((or (null? o) (null? (cdr o))) (if (pair? default) (car default) #f))
          ((eq? (car o) key) (cadr o))
          (else (loop (cddr o))))))

(define (%process-opts-without opts . keys)
  "OPTS without the keywords in KEYS and their values."
  (let loop ((o opts) (acc '()))
    (cond ((or (null? o) (null? (cdr o))) (reverse acc))
          ((memq (car o) keys) (loop (cddr o) acc))
          (else (loop (cddr o) (cons (cadr o) (cons (car o) acc)))))))

(define (%call-process-on-host command opts)
  (let ((args (%process-opts-without opts ':buffer ':display)))
    (if (bound? '%local-call-process)
        (apply %local-call-process command args)
        (apply %call-process command args))))

(define (call-process command . opts)
  "Run COMMAND (a shell string) to completion and return its exit status. Options: :shell :cwd :env :timeout
and :buffer (a buffer, name or #t for the current buffer) to insert output at point. stdout and stderr are
merged, with ANSI sequences stripped. In edwind the child sees a hub PTY and also accepts :size; standalone
desktop Edwin uses local pipes."
  (let* ((r (%call-process-on-host command opts))
         (buf (%process-opt opts ':buffer)))
    (cond ((eq? buf #t) (insert (cdr r)))
          ((bufferp buf) (with-current-buffer buf (insert (cdr r))))
          ((string? buf) (with-current-buffer (get-buffer-create buf) (insert (cdr r)))))
    (car r)))

(define (call-process-to-string command . opts)
  "Run COMMAND as call-process does; two values: the exit status and the output."
  (let ((r (%call-process-on-host command opts)))
    (values (car r) (cdr r))))

(define (shell-command-to-string command . opts)
  "The output of COMMAND run to completion as in call-process."
  (cdr (%call-process-on-host command opts)))

(define (%shell-quote-argument s)
  "S quoted for a POSIX shell."
  (if (and (> (string-length s) 0)
           (let loop ((i 0))
             (or (= i (string-length s))
                 (and (let ((c (string-ref s i)))
                        (or (char-alphabetic? c) (char-numeric? c) (memv c '(#\- #\_ #\. #\/ #\= #\: #\, #\+ #\@ #\%))))
                      (loop (+ i 1))))))
      s
      (string-append "'" (let loop ((cs (string->list s)) (acc '()))
                           (if (null? cs) (apply string-append (reverse acc))
                               (loop (cdr cs) (cons (if (char=? (car cs) #\') "'\\''" (string (car cs))) acc))))
                     "'")))

(define (start-process name buffer program . args)
  "Start PROGRAM with ARGS, quoted for the shell, as a hub process named NAME writing to BUFFER (R4.43)."
  (make-process ':name name ':buffer buffer
                ':command (let loop ((a args) (acc (%shell-quote-argument program)))
                            (if (null? a) acc (loop (cdr a) (string-append acc " " (%shell-quote-argument (car a))))))))

(define (start-process-shell-command name buffer command)
  "Start COMMAND (a shell command line) as a hub process named NAME writing to BUFFER."
  (make-process ':name name ':buffer buffer ':command command))

(define (process-send-region process start end)
  "Send the text between START and END of the current buffer to PROCESS."
  (process-send-string process (buffer-substring start end)))

(define-command (list-processes)
  "Render every process of the image (R9.22) in *Process List*; its buffer id."
  (interactive)
  (:where 'server)
  (let ((id (%process-list-refresh)))
    (message "~a processes" (length (process-list)))
    id))

(provide 'process)
;;; process.scm ends here
