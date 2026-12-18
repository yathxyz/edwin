# notmuch for Edwin

A Scheme mail reader for Edwin, based on the [notmuch Emacs
interface](https://notmuchmail.org/notmuch-emacs/). The packaged module is
GPL-3.0-or-later; its [LICENSE](LICENSE) is separate from Edwin's MIT license.

## Load and configure

Install `notmuch`, configure it for your Maildir, then run `notmuch new`
[outside Edwin](https://notmuchmail.org/getting-started/). The module does not
fetch, index or synchronize mail. It uses the CLI's normal config lookup, including
`NOTMUCH_CONFIG`. In standalone or daemon `init.scm`:

```scheme
(require 'notmuch)
(set! notmuch-saved-searches
      '(("Inbox" "tag:inbox")
        ("Unread" "tag:unread")
        ("Work" "tag:work" "tag:work and tag:unread")))
(set! notmuch-default-from "me@example.net")     ; #f uses the primary address
(set! notmuch-sendmail-command '("sendmail" "-t")) ; literal argv, not shell text
(set! notmuch-sent-folder "Sent")                 ; #f (default) disables a local copy
(set! notmuch-compose-markdown #t)                ; new drafts are Markdown drafts (default #f)
(set! notmuch-address-query "date:1y..")          ; default "*" uses all indexed mail
(set! notmuch-address-sent-query "tag:sent")       ; match sent messages within that query
```

When attached, run edwind's [process hub](../../../docs/hub-protocol.md) as the mail user
on the edwind host. Configure `hubSocket` and set up `notmuch`, its index and any transport
there. The daemon never spawns programs itself. Searches, tags, sending, filing and saving
attachment bytes do not use the frame's filesystem or programs. Views and drafts are
ordinary shared, journalled edwind buffers, visible to other clients of that daemon.
An attached row command uses the calling frame's point. If the listing has changed
since the selection, Edwin refuses the command; check the current row and try again.
Standalone native Edwin needs no hub. A browser without edwind has no process authority.

Saved searches are `(NAME QUERY [COUNT-QUERY])`; an omitted count query uses
`QUERY`. `notmuch-program` defaults to `"notmuch"`. The From identities come from
notmuch's `user.name`, `user.primary_email` and `user.other_email`; set
`notmuch-default-from` to a configured address for new drafts. Replies use
notmuch's choice of identity. The From header is editable. Sending defaults to disabled
(`#f`). Set the literal sendmail argv to enable it. Review shows the transport argv;
the confirmation prompt lists all envelope recipients, including Bcc. Changing or
disabling the transport before confirming cancels the send and keeps the draft.
The program gets the composed
message on stdin, not in argv; use a sendmail-compatible transport that takes
envelope recipients from message headers (`-t`) and removes the Bcc header
from delivered copies.
If sending succeeds but filing fails, the draft is locked against resending.
`M-x notmuch-compose-retry-filing` retries the local copy only.
If the transport is killed by a signal, interrupted, or loses its acknowledgement,
delivery is unknown. The draft stays locked: check the transport before composing
another copy. The transport is not exposed through the daemon's process or job lists.

## Keys

| View | Keys |
| --- | --- |
| All read views | `s` search, `m` compose, `q` return, `=` refresh; also `g` in Emacs state, `g r` in Evil motion state |
| Hello (`M-x notmuch`) | `RET` run the selected saved search or tag, `t` prompt for a tag, `TAB`/`S-TAB` move between entries |
| Search | `RET` open thread, `n`/`p` next/previous thread, `<`/`>` first/last, `+`/`-` add/remove tag, `a` archive, `C-c C-r` mark read, `E` edit query, `l` filter query, `t` filter by tag, `r`/`R` reply to sender/all for the newest message |
| Show | `RET` toggle message or fold at point, `TAB` toggle message, `N`/`P` next/previous message, `n`/`p` next/previous expanded message, `h` toggle headers, `r`/`R` reply to sender/all, `+`/`-` tag message, `C-c C-r` mark read, `a` archive message, `A` archive thread, `w` save an attachment, `H` open the HTML part at point as a Workbench page (attached frames in Workbench only) |
| Compose | `C-c TAB` complete the current To/Cc/Bcc mailbox, `C-c m` toggle Markdown for this draft, `C-c C-c` or `C-c C-s` send (type `yes` after checking recipients), `C-c C-k` discard with confirmation |

In Evil, use `j`/`k` for navigation and ordinary insert-mode editing in a draft.
After `(require 'notmuch)`, change a read-view binding in both the major and Evil
motion maps with, for example:

```scheme
(notmuch-bind-key 'notmuch-search-mode "C-c a" 'notmuch-search-archive)
```

Use `define-key` on the corresponding mode map (`notmuch-hello-mode-map`,
`notmuch-search-mode-map`, `notmuch-show-mode-map`, `notmuch-compose-mode-map`) or
`evil-define-key` for state-specific overrides.

### Address lookup

Type part of a name or email address in a To, Cc or Bcc value, then press `C-c TAB`.
The regular completion popup shows matches: `C-n`/`C-p` move, and `RET` or `TAB` accepts.
It replaces the current mailbox, not the other recipients. In any buffer,
`M-x notmuch-address-lookup` prompts for a name or partial address and puts the
chosen mailbox in the kill ring. With the universal argument (`C-u` in Emacs state),
it inserts at point instead. `C-g` cancels a pending lookup or a selection.

Addresses you wrote to come first, by how often you wrote to them; other addresses
are ranked by how often they sent you mail. Lookup uses `notmuch-address-query` for
senders and restricts recipients to messages also matching `notmuch-address-sent-query`.
If your archive does not use `tag:sent`, set the latter to a query that identifies
your outgoing mail (for example `folder:Sent`). The owner caches addresses for
the session. `M-x notmuch-address-refresh` clears that cache without reindexing mail.

## Scope

This is a local first version, not an Emacs package replacement. There is no Tree
or unthreaded view, mail retrieval, tag undo, forwarding, outgoing attachments,
or MIME editor. Show prefers a text alternative; HTML-only content is reduced
to plain text without fetching remote content. Attached, one redraw converts at most
`notmuch-show-html-text-limit` characters of HTML, so edwind ends a frame's command
within its 2 s; a larger part is named, not converted. Attached views add one
`[HTML part N: …]` line per HTML part; `notmuch-show-html-part` on edwind returns the
part at such a line, as untrusted text of at most 2 MiB of UTF-8, and `H` in a frame inside Workbench
hands it to `wb-show-mail-html`, nowhere else. Attachments are saved as bytes to
an explicitly chosen new file (up to 4 MiB, under a writable root on edwind).
On Unix the destination filesystem must support hard links. Attached saves require Linux
with `/proc/self/fd`: staging, publication and cleanup use the same open directory, so an
ancestor replaced by a symlink cannot redirect the save. There is no decryption, signing, or signature
verification. Read views refresh the existing search index; new mail appears
once an external process has indexed it.

Outgoing messages are plain text and support UTF-8 text and display names, with
ordinary ASCII mailbox addresses (no address groups or SMTPUTF8).

### Markdown drafts

A draft is plain unless its Markdown flag is on. `C-c m` toggles the flag of one draft;
`notmuch-compose-markdown` (default `#f`) turns it on for every new draft and reply. The
mode line shows ` Markdown` in standalone Edwin; an attached frame's mode line does not
show it, but `C-c m` says which way it turned and the send review lists the parts. A
Markdown draft is sent as `multipart/alternative`: first the draft's body as `text/plain`,
byte for byte the part a plain send would deliver (7bit or quoted-printable, chosen the same
way), then `text/html` in quoted-printable, the body converted by `markdown->html`
(`scm/markdown-html.scm`: every character escaped, raw HTML shown as text, links only to
http, https and mailto, no images) inside a minimal UTF-8 document. The boundary,
`=_edwin_` and 64 random bits, is chosen again if it occurs in either part. Headers, Bcc
(only in the transport's copy) and the sent copy are as for a plain draft. Sending is refused
before the review, and nothing is sent, if the conversion fails, the body is over
`notmuch-compose-markdown-limit` (262,144) characters, the conversion takes over
`notmuch-compose-markdown-seconds` (5), or the message is over 4 MiB. Turning the flag
on or off while the review is open cancels the send.

The integration test drives standalone and attached terminal frames against separate
synthetic Maildirs. It uses a private sendmail sink, never a real mailbox or transport.
The fixtures in `tests/fixtures/html` (hostile markup, ISO-8859-1, wrong and unknown charsets) and
generated large and oversize messages pin the text rendering of HTML and, attached, the exact HTML
`notmuch-show-html-part` returns to a frame and what it refuses, and that `H`, with a stub of Workbench's
`wb-show-mail-html` in the frame, passes exactly that and leaves the HTML in no buffer or kill ring; their remote URLs name a loopback
receiver that must see no connection. `tests/fixtures/plain-golden.json` holds two plain drafts and
the bytes they were delivered as before Markdown drafts existed (Date and Message-ID left out);
the test sends them again and compares, then sends Markdown drafts and parses them with Python's
`email`.
Run the packaged binaries with their fixture hub using:

```sh
nix build .#checks.x86_64-linux.edwin-notmuch
```
