;;; appearance.scm --- editor appearance commands

(define appearance--themes
  '(("modus-operandi-tinted" light . "light, warm background")
    ("modus-vivendi-tinted" dark . "dark, blue-black background")
    ("auto" #f . "each frame follows its terminal, window or page")))

(define (appearance--theme-read prompt themes)
  (list (completing-read prompt (map car themes) #f #t #f
                         `((kind . "theme") (order . ranked)
                           (annotate . ,(lambda (name) (cddr (assoc name themes))))))))

(define (appearance--theme name)
  (let* ((name (if (symbol? name) (symbol->string name) name))
         (row (assoc (if (equal? name "") "auto" name) appearance--themes)))
    (unless row (error (format #f "Unknown theme: ~a" name)))
    (display-preference 'palette (cadr row))
    (if (equal? name "auto") (message "Each frame follows its own theme") (message "Loaded ~a" name))
    #f))

(define-command (load-theme theme)
  "Enable THEME: modus-operandi-tinted (light), modus-vivendi-tinted (dark), or auto to follow each frame."
  (interactive (appearance--theme-read "Load custom theme: " appearance--themes))
  (appearance--theme theme))

(define-command (modus-themes-select theme)
  "Switch to one of the Modus tinted themes."
  (interactive (appearance--theme-read "Select Modus theme: " (list (car appearance--themes) (cadr appearance--themes))))
  (appearance--theme theme))

(define-command (modus-themes-toggle)
  "Switch between modus-operandi-tinted and modus-vivendi-tinted."
  (appearance--theme (if (theme-dark?) 'modus-operandi-tinted 'modus-vivendi-tinted)))

(define-command (disable-theme)
  "Let each frame follow its terminal, window or page again."
  (appearance--theme 'auto))

(define (custom-enabled-themes)
  "The theme in effect, as a one-element list."
  (list (if (theme-dark?) 'modus-vivendi-tinted 'modus-operandi-tinted)))

(for-each set-command-cooperative! '(load-theme modus-themes-select))

(defvar centered-view-width 100 "Columns of text that centered-view-mode centres in the window.")

(define-minor-mode centered-view-mode
  "Toggle centring this buffer’s text in centered-view-width columns (SPC y c)."
  :pretty "Centered view"
  (let ((width (if (string? centered-view-width) (string->number centered-view-width) centered-view-width)))
    (display-preference 'center-columns (max 20 (if (and (real? width) (not (nan? width)) (not (zero? width))) width 100)))))

(define-minor-mode visual-line-mode
  "Wrap long lines; j and k move by screen lines when evil-respect-visual-line-mode is on (SPC y v)."
  :pretty "Visual-Line mode" :lighter " Wrap")

(define-command (toggle-ligatures)
  "Toggle programming ligatures in graphical views."
  (let ((old (display-preference 'ligatures)))
    (if (eq? old 'terminal)
        (begin (message "Ligatures are controlled by the terminal") #f)
        (let ((on (not old)))
          (display-preference 'ligatures on)
          (message "Ligatures ~a" (if on "on" "off"))
          on))))

(define (appearance--scale inc reset?)
  (let ((font (frame-text-size)))
    (if (not font) (message "Text size is controlled by the terminal")
        (let ((size (frame-text-size (if reset? (vector-ref font 1) (+ (vector-ref font 0) inc)))))
          (when (number? size)
            (message "Text size: ~a px" (string->number (format #f "%.2f" size)))))))
  #f)

(define (appearance--steps n)
  (if (and (real? n) (not (nan? n))) (inexact n) 1))

(define-command (text-scale-adjust #!optional inc)
  "Make the frame’s text larger (C-x C-+), smaller (C-x C--) or reset it (C-x C-0)."
  (interactive "p")
  (let ((key (if (symbol? last-command-event) (symbol->string last-command-event) ""))
        (step (appearance--steps inc)))
    (appearance--scale (if (or (string=? key "C--") (string-suffix? " C--" key)) (- (abs step)) step)
                       (or (string=? key "C-0") (string-suffix? " C-0" key)))))

(define-command (text-scale-increase #!optional inc)
  "Make the text of this frame INC steps larger."
  (interactive "p")
  (appearance--scale (appearance--steps inc) #f))

(define-command (text-scale-decrease #!optional inc)
  "Make the text of this frame INC steps smaller."
  (interactive "p")
  (appearance--scale (- (appearance--steps inc)) #f))

(provide 'appearance)
