;;; ai-chat-screen.scm --- What the menu of ai-chat and the line above a microagent page say  -*- scheme -*-

(defvar ai-chat-screen
  '(;; The lines of the menu: (menu GROUP KEY WORDS SHOW DO (VALUE . WORDS) ...)
    (menu "Send" "s" "Send" ai-chat-menu-prompt ai-chat
          (selection . "the selected text") (topic . "the text of this topic up to point") (text . "the text up to point")
          (nothing . "nothing yet: type or select some text"))
    (menu "Send" "y" "Answer yes or no" ai-chat-waiting ai-review
          (tool . "the model waits to use a tool") (rewrite . "the new text is ready") (nothing . "nothing waits for you"))
    (menu "Send" "k" "Stop the answer" ai-chat-state ai-chat-abort
          (ready . "no answer is being written") (waiting . "the model has not answered yet") (writing . "the model is writing")
          (tool . "the model is using a tool") (asking . "the model waits for your yes") (error . "no answer is being written"))
    (menu "Model" "m" "Model" model model
          (unknown . "not known now") (none . "no account yet: i signs in") (not-chosen . "none chosen: m chooses one")
          (no-account . "no account for ~a: i signs in"))
    (menu "Model" "i" "Sign in to a provider" #f ai-login)
    (menu "Model" "t" "Temperature" temperature temperature (#f . "the model's own"))
    (menu "Model" "l" "Most tokens in an answer" max-tokens max-tokens (#f . "no limit"))
    (menu "Model" "e" "Reasoning effort" effort effort (#f . "the model's own") ("low" . "low") ("medium" . "medium") ("high" . "high"))
    (menu "Model" "p" "Preset" preset preset (#f . "none"))
    (menu "Context" "d" "Instructions" system system (#f . "none"))
    (menu "Context" "a" "Add selection or buffer" context ai-chat-menu-add-text (() . "nothing is sent along"))
    (menu "Context" "f" "Add a file" #f ai-chat-menu-add-file)
    (menu "Context" "x" "Remove one" #f ai-chat-menu-remove)
    (menu "Context" "w" "Where the context goes" use-context use-context (system . "with the instructions") (user . "with your turn")
          (#f . "nowhere"))
    (menu "Context" "n" "How many turns are sent" num-messages num-messages (#f . "all"))
    (menu "Tools" "u" "Use tools" use-tools use-tools (#t . "yes") (#f . "no"))
    (menu "Tools" "o" "Which tools" tools tools (() . "none"))
    (menu "Tools" "c" "Ask before a tool runs" confirm-tools confirm-tools
          (auto . "if it writes or runs something") (#t . "always") (#f . "never"))
    (menu "Scope" "=" "Where a change counts" ai-chat-menu-scope-text ai-chat-menu-next-scope)

    ;; The other texts of the menu: (text NAME WORDS)
    (text keys "s sends, q closes")
    (text no-key "No line has the key ~a")
    ;; where a value comes from, and what a change counts for
    (text request "this request") (text buffer "this buffer") (text global "everywhere")
    (text comment "a comment in the text") (text topic "this topic")
    (text from " (~a)")
    (text kept "It is still ~a here (set: ~a)")
    (text partly "~a, but not its ~a")
    (text wrong "~a cannot be ~a")
    (text ask "~a: ") (text number "~a, from ~a to ~a: ") (text integer "~a, ~a or more: ") (text system "~a, a name or your own words: ")
    (text now "in use")
    (text sign-in "Sign in to a provider")
    (text tool "Add or remove which tool: ") (text no-tools "There are no tools here")
    (text file "Add which file: ") (text added "Added: ~a") (text there "It is there already: ~a")
    (text remove "Remove which: ") (text everything "all of them") (text removed "Removed: ~a") (text empty "There is nothing to remove")

    ;; The line above a microagent page, from left to right: (header SHOW WORDS) or (header SHOW (VALUE . WORDS) ...)
    (header microagent-model "~a")
    (header microagent-state (no-account . "No account for a model: M-x ai-login") (no-model . "No model chosen: C-c a, then m")
            (ready . "Ready") (waiting . "Waiting for the model") (writing . "Writing") (tool . "Using a tool")
            (asking . "Waiting for your yes: C-c a, then y") (error . "Error"))
    (header microagent-preset "Preset: ~a")
    (header microagent-context "Context: ~a")
    (header microagent-tools "Tools: ~a")
    (header microagent-sent-tokens "Sent: ~a tokens")
    (header microagent-received-tokens "Received: ~a tokens"))
  "What the menu of ai-chat and the line above a microagent page say, in the order they say it. The list is read each time they
are drawn, so a change shows at once. ~a stands for a value.
 SHOW   in the menu, what stands beside the words: a setting of ai-chat-settings, a procedure (its name, or a lambda) that gives
        a value, or #f for nothing. In the line above a page, a procedure that gets the settings of the next turn, an alist, and
        gives a value. A value is shown in its WORDS when it has some; #f, or none of them, leaves the part of the line out.
 DO     what the key does. A setting is changed: to the next of its values when they are few or cannot be typed, else to the
        one you choose or type. A procedure is called and the menu stays; a text it gives is shown. A command closes the menu
        and runs.
Add to it with (set! ai-chat-screen (append ai-chat-screen '((menu \"Send\" \"r\" \"Rewrite the selection\" #f ai-chat-rewrite)))).")

(define (ai-chat-screen-rows kind)
  "The rows of ai-chat-screen of KIND, menu, text or header, each without that word."
  (filter-map (lambda (row) (and (eq? (car row) kind) (cdr row))) ai-chat-screen))

(provide 'ai-chat-screen)
;;; ai-chat-screen.scm ends here
