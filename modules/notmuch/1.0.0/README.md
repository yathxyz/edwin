# notmuch for Edwin

A Scheme mail reader for standalone Edwin, based on the [notmuch Emacs
interface](https://notmuchmail.org/notmuch-emacs/). GPL-3.0-or-later; see
[LICENSE](LICENSE). The module is loaded separately from Edwin (MIT).

## Load and configure

Install `notmuch`, configure it for your Maildir, then run `notmuch new`
[outside Edwin](https://notmuchmail.org/getting-started/). The module does not
fetch, index or synchronize mail. It uses the CLI's normal config lookup, including
`NOTMUCH_CONFIG`. Load the module in standalone Edwin (no daemon):

```scheme
(set! load-path (cons "/path/to/modules/notmuch/1.0.0" load-path))
(require 'notmuch)
(set! notmuch-saved-searches
      '(("Inbox" "tag:inbox")
        ("Unread" "tag:unread")
        ("Work" "tag:work" "tag:work and tag:unread")))
(set! notmuch-default-from "me@example.net")     ; #f uses the primary address
(set! notmuch-sendmail-command '("sendmail" "-t")) ; literal argv, not shell text
(set! notmuch-sent-folder "Sent")                 ; #f (default) disables a local copy
```

Saved searches are `(NAME QUERY [COUNT-QUERY])`; an omitted count query uses
`QUERY`. `notmuch-program` defaults to `"notmuch"`. The From identities come from
notmuch's `user.name`, `user.primary_email` and `user.other_email`; set
`notmuch-default-from` to a configured address for new drafts. Replies use
notmuch's choice of identity. The From header is editable. Set the sendmail
command to the transport appropriate for your account. It gets the composed
message on stdin, not in argv; use a sendmail-compatible transport that takes
envelope recipients from message headers (`-t`) and removes the Bcc header
from delivered copies.
If sending succeeds but filing fails, the draft is locked against resending.
`M-x notmuch-compose-retry-filing` retries the local copy only.

## Keys

| View | Keys |
| --- | --- |
| All read views | `s` search, `m` compose, `q` return, `=` refresh; also `g` in Emacs state, `g r` in Evil motion state |
| Hello (`M-x notmuch`) | `RET` run the selected saved search or tag, `t` prompt for a tag, `TAB`/`S-TAB` move between entries |
| Search | `RET` open thread, `n`/`p` next/previous thread, `<`/`>` first/last, `+`/`-` add/remove tag, `a` archive, `C-c C-r` mark read, `E` edit query, `l` filter query, `t` filter by tag, `r`/`R` reply to sender/all for the newest message |
| Show | `RET` toggle message or fold at point, `TAB` toggle message, `N`/`P` next/previous message, `n`/`p` next/previous expanded message, `h` toggle headers, `r`/`R` reply to sender/all, `+`/`-` tag message, `C-c C-r` mark read, `a` archive message, `A` archive thread, `w` save an attachment |
| Compose | `C-c C-c` or `C-c C-s` send (type `yes` after checking recipients), `C-c C-k` discard with confirmation |

In Evil, use `j`/`k` for navigation and ordinary insert-mode editing in a draft.
After `(require 'notmuch)`, change a read-view binding in both the major and Evil
motion maps with, for example:

```scheme
(notmuch-bind-key 'notmuch-search-mode "C-c a" 'notmuch-search-archive)
```

Use `define-key` on the corresponding mode map (`notmuch-hello-mode-map`,
`notmuch-search-mode-map`, `notmuch-show-mode-map`, `notmuch-compose-mode-map`) or
`evil-define-key` for state-specific overrides.

## Scope

This is a local first version, not an Emacs package replacement. There is no Tree
or unthreaded view, mail retrieval, tag undo, forwarding, outgoing attachments,
or MIME editor. Show prefers a text alternative; HTML-only content is reduced
to plain text without fetching remote content. Attachments are saved as bytes to
an explicitly chosen new file. There is no decryption, signing, or signature
verification. Read views refresh the existing search index; new mail appears
once an external process has indexed it.

Outgoing messages are plain text and support UTF-8 text and display names, with
ordinary ASCII mailbox addresses (no address groups or SMTPUTF8).

The standalone integration test creates a private synthetic Maildir and notmuch
index, and only sends to a test executable that writes to a file. It needs Python
3, tmux and notmuch:

```sh
python3 modules/notmuch/1.0.0/tests/integration.py /path/to/edwin
```
