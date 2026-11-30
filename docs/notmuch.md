# Reading mail with notmuch

The [notmuch module](../modules/notmuch/1.0.0/README.md) is a Scheme front end to the local
`notmuch` CLI for standalone desktop Edwin (terminal or window). It is separately licensed
under GPL-3.0-or-later; it is not part of Edwin core or the bundled module index.

With `notmuch` configured on your machine and its database already indexed, add the module
directory to `load-path` and load it from `init.scm`:

```scheme
(set! load-path (cons "/path/to/modules/notmuch/1.0.0" load-path))
(require 'notmuch)
```

Open `M-x notmuch`. Use `RET` on a saved search or tag, `s` to search, `RET` on a
thread, and `m` to compose. `r` replies to the sender and `R` replies to all. `C-c C-c`
shows the recipients and sends only after you type `yes`. Configure a sendmail-style program
and optional sent folder before using it to send mail. Edwin does not fetch mail or run an indexer.

HTML is displayed only as text; no remote content is requested. There is no decryption, signing,
or signature verification. See the [module README](../modules/notmuch/1.0.0/README.md) for
configuration, keys, limits and the isolated integration test.
