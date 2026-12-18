# Reading mail with notmuch

The [notmuch module](../modules/notmuch/1.0.0/README.md) ships as Scheme source with its
own GPL-3.0-or-later LICENSE, separate from Edwin's MIT core. The Nix packages and Windows
release include it; no module installation or `load-path` change is needed.

Configure and index your Maildir outside Edwin. In `init.scm` (edwind's init when attached):

```scheme
(require 'notmuch)
```

In standalone desktop Edwin the programs and files are local. When attached, edwind owns
the mail views and drafts: other frames of the same daemon can open them. Use a private
daemon if the mail is private. As with other shared buffers, text can enter edwind's journal.
Edwind **never spawns a process**: configure [`hubSocket`](hub-protocol.md) (NixOS:
`programs.edwin.daemon.hub`) to a trusted process hub on the mailbox host. Its user,
`PATH`, `HOME` and `NOTMUCH_CONFIG` must select the intended index and transport. Attachment
destinations are on that host, not the attached desktop. A standalone browser cannot run mail programs.

Open `M-x notmuch`. Use `RET` on a saved search or tag, `s` to search, `RET` on a
thread, and `m` to compose. `r` replies to the sender and `R` replies to all. `C-c C-c`
shows the recipients and sends only after you type `yes`. Sending is disabled until you set
`notmuch-sendmail-command`, for example `'("sendmail" "-t")`; sent filing is optional.
`C-c m` makes the draft a Markdown draft: it is then sent as its text plus an HTML part made
from it, and the review lists both parts. `notmuch-compose-markdown` makes every new draft one;
the default is plain. See [Markdown drafts](../modules/notmuch/1.0.0/README.md#markdown-drafts).
`C-g` interrupts a pending search. Edwin does not fetch mail or run an indexer.

In a draft, `C-c TAB` completes a name or partial email address in To, Cc or Bcc.
Use `C-n`/`C-p` and `RET` to pick, or `C-g` to cancel. From any buffer,
`M-x notmuch-address-lookup` looks up and copies a mailbox to the kill ring;
use `C-u` to insert it instead. Lookup uses the same local or hub route as search.
Set `notmuch-address-query` to limit the address book and `notmuch-address-sent-query`
to identify your sent mail. `M-x notmuch-address-refresh` clears the session cache
so the next lookup sees newly indexed mail.

The bindings use live command names, not copies of procedures. With the search view open,
`edwinclient -e '(procedure-source notmuch-first-thread)'` shows the Scheme for `<`.
Redefining that command on edwind changes what `<` does in the already-open view.

HTML is displayed only as text; no remote content is requested. Attached, edwind must finish a
frame's command within 2 s, so one redraw converts at most `notmuch-show-html-text-limit` (262,144)
characters of HTML; a part past that shows `[HTML part N: too large to show as text]`. Attached
views also add a line per HTML part, `[HTML part N: H opens it as a page]`. In Workbench, `H` on that line
(or anywhere in a message, for its first HTML part) opens the part as a page with no script and no network
([the HTML mail design](design/mail-html.md)). Standalone, in a terminal, or while the view is still updating,
`H` only says why it cannot. On edwind,
`(notmuch-show-html-part NAME POINT VERSION)` returns the part's HTML, unrendered, at most 2 MiB of UTF-8.
There is no decryption, signing,
or signature verification. See the [module README](../modules/notmuch/1.0.0/README.md) for
configuration, keys, limits and the isolated integration test.
