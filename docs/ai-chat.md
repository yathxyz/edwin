# Ask a model in Edwin

In any buffer, type and send: the answer is written behind your text. `M-x microagent`
opens a Markdown page that is only for such a conversation. How the model is asked you
choose in a menu or say in `init.scm`.

## Sign in

`M-x ai-login`, then choose a provider: ChatGPT is the first, and all others that Pi knows are
there. Finish in the browser, or type the key that is asked for. An account made with the
`pi` command works at once, and so does a key in a variable such as `DEEPSEEK_API_KEY`. In a
window of edwind it is the account of edwind that counts. An Anthropic key in a variable is used only
when you choose it: with no other account the menu says that no model is chosen, and `m` chooses one. A
server in the `edit.json` of edwind is used when there is no other account, Anthropic too.
See [providers](ai-backends.md) for more.

## Send in any buffer

| To | Keys | Command |
| --- | --- | --- |
| Send | `C-c i`, in Markdown also `C-c RET`, in Normal state `SPC g j` | `ai-chat` |
| Choose how to ask, then send | `C-c a`, in Normal state `SPC g l` | `ai-chat-menu` |
| Stop the answer | `SPC g k`, in Markdown also `C-c C-k` | `ai-chat-abort` |
| Rewrite the selection | `SPC g r` | `ai-chat-rewrite` |
| Send this buffer or the selection along with every request, or take it out again | | `ai-chat-add-context` |
| Ask under this Markdown heading alone | | `ai-chat-set-topic` |

What you selected is sent, or else the text up to the cursor. In the middle of a word the
whole word goes. Nothing else of the buffer goes, and the bottom line says to whom. It needs no file and
no project. The text of a buffer you send from or add yourself is sent also when a rule keeps
its [file here](ai-backends.md#files-that-stay-here).

The cursor stays where it is. To go on, type below the answer and send again: the model
gets its own answers as its own. One undo takes a whole answer back, unless you typed while
it came. To undo it while it still comes stops it. When something fails, the bottom line says why.

A rewrite changes nothing by itself: when the new text is there, `C-c a` and then `y` shows it
below the old one, and `y` puts it in place.

## The menu

`C-c a` or `SPC g l` shows what the next request is sent with, a line for each key: the
model, the instructions, a preset, the buffers and files sent along, the tools. A key changes
its line and the menu stays. `s` sends, `q` closes.

`=` says where a change counts: for this request, in this buffer or everywhere. Behind a value
stands where it comes from when that is not everywhere. What counts most is this request,
then a comment in the text, the buffer, the topic, and last what counts everywhere.

## The microagent page

`M-x microagent` (`SPC g a`) opens an empty Markdown page. Type and send. The answer is
written below, and the cursor goes to an empty line under it for your next turn, unless you
moved it meanwhile. The same command brings you back to the page. `1 SPC g a` opens a new one.

Each turn stands between two comments:

```markdown
<!-- ai:user -->
Who left?
<!-- ai:end -->
<!-- ai:assistant -->
Mara.
<!-- ai:end -->
```

The whole of such a turn is sent, wherever the cursor is in it.

A tool the model used stands there too, with what it gave. The page shows of a comment only
a dimmed word or two, such as `user` or `used count_words`. With the cursor on it you see all
of it and can change it. A comment that Edwin does not know, such as `<!-- ai:scene -->`, is
yours: it stays as you typed it.

So the file is the whole conversation: save it, open it on another machine, and go on. There
`M-x microagent` in that file makes it a page again.

The line at the top shows the provider and model, what the model does now, the preset, how
many texts are sent along, how many tools it may use, and how many tokens the last request
sent and received.

A comment can also change how a turn is asked: `<!-- ai:user temperature="0.4" -->`, or
`<!-- ai:preset name="story" -->` for all that follows. The [comments](ai-requests.md#comments)
work in every Markdown buffer.

## In init.scm

Each piece below can be pasted as it is. The file is the same for an Edwin of its own and
for windows of edwind; edwind reads the one on its machine.

Every [setting](ai-requests.md#settings) is a variable. `set!` it for all buffers,
`setq-local` it for one. To try something without a restart, type it at `M-:`.

### A model for one mode

```scheme
(add-hook! 'markdown-mode-hook
  (lambda ()
    (setq-local ai-chat-backend "ChatGPT")
    (setq-local ai-chat-model "gpt-6.1-sol")
    (setq-local ai-chat-system 'writing)))
```

The menu shows both names under `m`. A model belongs to its provider, so set the two together.
`*scratch*` is in Markdown mode too.

### A provider of your own

```scheme
(ai-make-backend "Home" 'openai-chat
  :url "http://127.0.0.1:8080/v1"
  :models '("small" "large"))
(set! ai-chat-backend "Home")
```

`'anthropic` is the other kind of server for a chat. For one with a key see
[providers](ai-backends.md#a-server-of-your-own).

### A preset

Several settings under a name:

```scheme
(ai-chat-make-preset 'story
  :description "For stories"
  :system 'writing
  :temperature 1)
```

Choose it with `p` in the menu or with `(ai-chat-apply-preset 'story)`. For one mode, put
`(ai-chat-apply-preset 'story 'buffer)` in its hook. When something else counts more for a
part of it, the menu says so: `story, but not its instructions`.

### Instructions

What the model is told before the conversation, by name:

```scheme
(set! ai-chat-directives
  (cons '(co-writer . "You write with me. Keep the voice and the names of the story. Give the text alone.")
        ai-chat-directives))
(set! ai-chat-system 'co-writer)
```

The names there are already: `default`, `programming`, `writing` and `rewrite`. A text works
in place of a name.

### A tool

Something the model may ask Edwin to do:

```scheme
(ai-make-tool 'count_words
  :description "Count the words in a text."
  :args '((text . string))
  :tier 'read
  :run (lambda (text) (length (string-split (string-trim text) " "))))
(set! ai-chat-tools '(count_words))
```

Before a tool that writes or runs something Edwin asks: `C-c a` and then `y` shows what it
wants, and you answer `yes`, `no` or `all`. The tools that come with Edwin are in
[tools](ai-tools.md).

### A hook

This one makes the quotation marks of every answer straight:

```scheme
(add-hook! 'ai-chat-response-filter-functions
  (lambda (text) (regexp-replace (regexp "[“”]") text "\"")))
```

There are [others](ai-requests.md#hooks): before the request, before, during and after the
answer, and around a tool.

### A command of your own

`ai-chat-request` asks and gives the answer to your procedure. It takes every setting as an
option. Without `:callback` it writes the answer into the buffer.

```scheme
(define-command (word-meaning word)
  "Say in the bottom line what WORD means."
  (interactive "sWord: ")
  (ai-chat-request word
    :system "Explain the word in one short sentence."
    :callback (lambda (answer info)
                (when (string? answer) (message "~a" answer))))
  #f)
(global-set-key "C-c w" 'word-meaning)
```

### A comment of your own

With this, `<!-- ai:words most="50" -->` asks for short answers from there on:

```scheme
(ai-chat-define-marker 'words
  :read (lambda (attributes text)
          (list (list 'settings
                      (cons 'system (string-append "Answer in at most " (assq-ref attributes 'most) " words."))))))
```

### The line at the top of the page

All that the menu and this line say is one list, `ai-chat-screen`. A change shows the next
time they are drawn. A part of the line is a procedure and its text:

```scheme
(define (page-size settings) (buffer-size))
(set! ai-chat-screen
  (append ai-chat-screen '((header page-size "~a characters"))))
```

### A line in the menu

Its group, key and words, what stands beside them (here nothing) and what the key does:

```scheme
(set! ai-chat-screen
  (append ai-chat-screen
          '((menu "Send" "r" "Rewrite the selection" #f ai-chat-rewrite))))
```

`M-x describe-variable` on `ai-chat-screen` says all that such a line can hold.

## More

- [Settings, hooks, comments and requests](ai-requests.md)
- [Providers](ai-backends.md): accounts, servers, keys, files that stay here
- [Tools](ai-tools.md)
- [Completion while you type](ai-completion.md)
