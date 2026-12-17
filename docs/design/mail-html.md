# HTML mail as a Workbench page, and Markdown compose

Design for the two mail features still open in the plan:

1. Show an HTML mail part as a sandboxed page in Workbench, with remote content blocked.
   Edwin on its own (terminal, its own page, native window) keeps today's text rendering.
2. Compose in Markdown. On send, add an HTML part beside the plain text part.

## How mail parts are read today

All reading is in [`notmuch.scm`](../../modules/notmuch/1.0.0/notmuch.scm). Edwin runs the
`notmuch` program (directly when standalone, through the process hub when attached).

- **Show** (`notmuch--show-fetch`) runs
  `notmuch show --format=json --decrypt=false --include-html --entire-thread=true -- QUERY`.
  So the HTML text of every `text/html` part is already in the JSON Edwin receives.
- **Choosing the body** (`notmuch--mime-body`). Parts with a filename or
  `Content-Disposition: attachment` are skipped. A `text/plain` or `text/html` leaf becomes a
  `(plain . text)` or `(html . text)` segment. In `multipart/alternative` the first child that
  yields a plain segment wins, so **the HTML alternative is discarded whenever a plain one
  exists**. HTML is used only when there is no plain alternative. `multipart/related` and
  `multipart/signed` use their first child only; the related siblings (the `cid:` images) are
  never rendered. Other multiparts contribute every child in order. `multipart/encrypted`
  contributes nothing.
- **HTML to text** (`notmuch--html-text`) is a tag stripper, "deliberately not an HTML
  renderer". It hides `head`, `title`, `style`, `script` and `template` content, breaks lines at
  block tags, decodes a short list of entities and drops every attribute, so link targets are
  lost. `notmuch--safe-text` then removes control and bidi characters.
- **Attachments** (`notmuch--mime-attachments`) list every non-text leaf, including inline images
  of a `multipart/related`. Saving one runs
  `notmuch show --format=raw --decrypt=false --exclude=false --part=N -- id:…` with
  `:output-file`; binary bytes never pass through Scheme strings.
- **Reply** runs `notmuch reply --format=json --decrypt=false --reply-to=sender|all`. Its JSON
  leaves HTML content out, so the quoted body falls back to
  `notmuch show --format=json --decrypt=false --include-html --part=0`.
- **Limits.** `process-run-async` captures at most 4 MiB per stream; more is a `process-error`
  ([threads.md](../threads.md#asynchronous-processes)). A thread whose JSON (HTML included)
  exceeds 4 MiB therefore fails to open today.
- When attached, notmuch commands are `:where 'server`. Row commands carry `server-row-target`,
  which `server/threads.mts` refuses unless the frame's buffer version matches the daemon's.

## What the artifact frame allows today

Workbench (`web/cards/artifact.ts`, `web/cards/artifact-policy.ts`) runs an artifact in two
nested frames. The outer embedding document is
`<meta http-equiv="Content-Security-Policy" content="frame-src 'none'">`, which constrains the
inner frame's navigations. The inner frame gets
`sandbox="allow-scripts allow-forms allow-pointer-lock allow-modals"`,
`referrerPolicy = 'no-referrer'`, the page as `srcdoc`, and this policy (one string, wrapped
here) first in its head:

```
default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none';
webrtc 'block'; base-uri 'none'; form-action 'none'; img-src data: blob:; media-src data: blob:;
font-src data: blob:
```

So it forbids network fetches, remote resources, form submission, `<base>`, popups and top
navigation. It allows **inline script and event handlers**, forms (posting nowhere) and modals.
Admission (`inspectArtifactHtml`) **throws** on external `<script src>` or
`<link rel=stylesheet>` not pinned on `cdn.jsdelivr.net`, and on CSS `@import`.
[ARTIFACT-SECURITY.md](https://github.com/yathxyz/workbench/blob/main/docs/ARTIFACT-SECURITY.md)
notes that Chromium 153 ignores `webrtc` and STUN traffic left the sandbox.

Links: the injected `bridge.js` catches trusted clicks on `http(s)` anchors and sends
`{t:'link', href}`. The host (`requestArtifactLink` in `web/cards/artifact-link.ts`) shows a
fixed **review** control; the owner opens a dialog showing the full address and must press
**Open**, which calls `window.open(href, '_blank', 'noopener,noreferrer')`. The function takes
an `ArtifactNode`, so today only board artifacts can use it.

## How Scheme in a Workbench frame opens a view today

`wb-open-view` (`web/shell/view-commands.ts`) is a frame-local procedure in Workbench's browser
Edwin runtime; it is unbound in standalone Edwin and in edwind. It takes a view name and an
optional target alist. Only strings, finite numbers, booleans, lists and alists cross, at most
16 levels deep, 512 list cells and **16,384 UTF-16 code units** of text in all. The `"artifact"`
view takes `((kind . "artifact") (id . "…"))`: the id of an artifact **stored on the board**.
There is no way to open a view on an HTML string.

## How sending works today

`notmuch--compose-delivery` parses the draft (only From, To, Cc, Bcc, Subject, Reply-To,
In-Reply-To and References are accepted; any other header is an error) and builds one
`text/plain; charset=UTF-8` message by string assembly: 7bit, or quoted-printable when a line has
non-ASCII, trailing space, a lone `.` or over 998 characters. Non-ASCII headers use RFC 2047 Q
words. Edwin adds Date and Message-ID. Bcc appears only in the copy given to the transport.
`notmuch--send-draft` shows the envelope recipients and the transport argv, sends only after
`yes`, and passes the message on stdin (at most 4 MiB) to `notmuch-sendmail-command`, a literal
argv such as `("sendmail" "-t")`. A sent copy is filed with
`notmuch insert --no-hooks --decrypt=false --create-folder --folder=F +sent -unread -inbox`.
There are no outgoing attachments.

## What blocks a direct reuse

1. **The artifact sandbox runs scripts.** Hostile mail must run none, which also sidesteps the
   STUN finding.
2. **Admission would refuse ordinary mail** with a remote stylesheet. Mail needs its own path.
3. **`wb-open-view` cannot carry the HTML.** Its target holds 16,384 code units and names a
   stored artifact; storing mail as artifacts would put private, hostile HTML in the board file.
4. **The frame cannot see which message is at point.** Only `face` spans of a shared buffer
   replicate to frames (`server/buffers.mts`), not `notmuch-action`. The frame must ask the
   daemon, which checks point against the version the frame saw. Buffer text, which mail can
   forge, is never read as a target.
5. **Bytes cannot reach Scheme.** Part bytes leave a process only through `:output-file`.

## Decisions

### Where HTML is shown

The text rendering stays everywhere, Workbench included; the HTML page is an extra action. When
attached (`(image-local?)` is false) the show view adds one control line per HTML part, for
example `[HTML part 3: H opens it as a page]`, with no mail content in it. Standalone Edwin draws
none, so its view is as today. `H` is frame-local; where `wb-show-mail-html` is unbound (a
terminal attached to edwind) it says the page needs Workbench and does nothing else.

### How the HTML reaches the page

1. The frame-local command calls `server-eval-async`, as `notmuch-complete-address` already does,
   with the buffer's name, point and settled shared version. Frame Scheme cannot read that today:
   `(buffer-version)` in a frame returns the local `ver` (`src/pool.ts`), while row commands send
   `sver` (`ctxNow` in `src/sync.ts`). A small core primitive exposes `sver` when settled.
2. On the daemon, a module procedure checks the buffer is a notmuch show view at that version,
   finds the message and HTML part at point (the control line, or the message's first HTML
   part), and runs `notmuch show --format=json --decrypt=false --include-html --part=N -- id:…`.
   It returns the text with subject, from, date and message id, or refuses a part over 2 MiB.
3. The frame calls a new Workbench procedure `(wb-show-mail-html HTML INFO)`: one well-formed
   string of at most 2,097,152 code units and an alist of short strings. It opens a transient
   Editor layout tab, "Mail: subject". The HTML lives in memory only, never in the board, the
   artifact store, device state or a cache. A reload closes the tab.

### The mail frame

The mail pane reuses the outer embedding document (`frame-src 'none'`) but has its own inner
frame: `sandbox="allow-scripts"` and no other token, `referrerPolicy = 'no-referrer'`, the
document as `srcdoc`. The host parses the mail in an inert template document, as
`readArtifactHtml` does, removes the elements named below, then inserts first in the head
`<meta charset="utf-8">`, `<meta http-equiv="x-dns-prefetch-control" content="off">` and:

```
default-src 'none'; script-src 'sha256-<digest of the link script>'; style-src 'unsafe-inline';
img-src data:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none';
child-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'
```

`allow-scripts` exists only for one fixed link script, allowed by its hash. Without
`'unsafe-inline'` the mail's scripts, `on…` attributes and `javascript:` URLs are blocked; a copy
of the link script is harmless. An empty sandbox would leave link clicks no way to the host.

### Threat model

| Threat | What stops it |
| --- | --- |
| Scripts, event handlers, `javascript:` | `script-src` allows only the link script's hash. |
| Remote images, tracking pixels | `img-src data:`. No remote load exists in this version. |
| CSS `url()`, `@import`, remote fonts | `style-src` lists no host; `img-src` and `font-src` allow only `data:`. |
| `<link>` prefetch, preconnect, DNS prefetch | Removed from the inert DOM (below); the prefetch-control meta. |
| Forms | No `allow-forms`; `form-action 'none'`. |
| Meta refresh, frame navigation | `<meta http-equiv>` removed; the outer `frame-src 'none'`; no top-navigation token. |
| `<base>` | Removed; `base-uri 'none'`. |
| `srcdoc` and nested frames, `object`, `embed` | `frame-src`, `child-src` and `default-src` are `'none'`; nested frames inherit the sandbox. |
| Popups, `target=_blank`, downloads | No `allow-popups`, `allow-downloads` or `allow-modals`. |
| Links and link-text spoofing | The link script sends the address and visible text; the host review shows both (below). |
| Fake host prompts drawn by CSS | Cannot be stopped inside the frame. The host labels the pane "HTML from this message" above it, with From and Subject shown as escaped text. |
| `cid:` references | Not resolved; `img-src data:` refuses the scheme (deferred, below). |
| Huge or deeply nested messages | 2 MiB cap on the daemon and in Workbench; the 4 MiB capture limit behind it. |
| Character sets | notmuch's JSON gives the part as Unicode text; `srcdoc` is a string, so the mail's own charset declaration has no effect. Workbench refuses an ill-formed string (`isWellFormed`). |
| Control and bidi characters in headers or links | Shown escaped by `visibleControls`, as for artifacts. |

**Sanitising still needed**, as DOM removal on the inert parse, never string rewriting: every
`<link>`, every `<meta http-equiv>` and every `<base>`. Nothing else is touched; the policy does
the rest, so a missed tag fails closed.

### Clicking a link

A click shows, it does not open. The link script takes a trusted click on an `a` or `area`,
prevents the default, and posts `{t:'link', href, text}`, where `text` is up to 200 characters
of the anchor's visible text. `requestArtifactLink` is generalised from `ArtifactNode` to a
source label so the mail pane can use it. The dialog shows the visible text, the full address
and the host in ASCII (punycode) form. It warns when the text looks like an address whose host
differs. Opening still needs the review control and then **Open** in the native dialog.
`http:` and `https:` can be opened. For `mailto:` the dialog only shows and copies the address.
Other schemes are shown as text and never opened.

### Remote images

There is no "load remote images for this message" in the first version. A remote image is a
read receipt by design, and offering it needs a second policy, a fetch path and per-message
consent.

### `cid:` images

Deferred: they need part bytes, which Scheme cannot carry (blocker 5). They stay listed as
attachments (`w` saves them) and show as broken images with their `alt` text. Later, the daemon
could return them base64-encoded under the same cap, for the host to insert as `data:` URIs.

### Markdown compose

**Renderer.** Edwin has no Markdown to HTML emitter: `src/markdown.ts` is the font-lock lexer,
`scm/notes-syntax.scm` the grammar for font-lock and the notes index, and `src/shared-html.ts`
(`docs/embed.md`) exports a live editor bundle, not rendered markup. So write a small renderer in
a new core file `scm/markdown-html.scm` (MIT, reusable), not an external `pandoc` or `cmark`,
which would add a dependency, a hub program and passthrough defaults to audit. It covers
paragraphs, ATX headings, emphasis, strong, code spans, fenced and indented code, block quotes,
lists, links and autolinks. Every text character is escaped (`& < > "`). Raw
HTML is shown as text, never passed through. A link becomes `<a href>` only for `http:`,
`https:` and `mailto:` targets. `![alt](url)` becomes a link with the alt text, never `<img>`,
so our own mail makes no reader fetch anything. A single newline inside a paragraph becomes
`<br>`, because mail writers mean their line breaks. A `-- ` line starts the signature: the rest
is `<pre>`, and it is never read as a setext heading underline.

**Opt-in per draft.** A header cannot carry the choice, because delivery rejects unknown headers.
`notmuch-compose-markdown` (default `#f`) sets it for new drafts; `C-c m` toggles the draft's
permanent local flag, shown in the mode line. The send confirmation lists the parts.

**Message shape.** Top-level headers as today, then:

```
Content-Type: multipart/alternative; boundary="=_edwin_<random>"

--=_edwin_<random>
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit or quoted-printable, chosen as today

<the Markdown source, unchanged>
--=_edwin_<random>
Content-Type: text/html; charset=UTF-8
Content-Transfer-Encoding: quoted-printable

<!doctype html><html><head><meta charset="utf-8"></head><body>…</body></html>
--=_edwin_<random>--
```

Plain first and HTML last, as RFC 2046 orders by preference. "Unchanged" means the decoded plain
payload equals the draft body after today's CRLF normalisation. The boundary must be absent from
both encoded parts. Bcc stays only in the transport copy. The message is checked against the
4 MiB `:input` limit before the prompt. The sent copy files the same text.

**Attachments.** None are sent today or added here; later this part nests in `multipart/mixed`.

## Testing, with the synthetic mailbox only

Edwin tests use the private Maildirs, `NOTMUCH_CONFIG` and `sendmail.py` sink of
`modules/notmuch/1.0.0/tests/integration.py`, never `~/mail` or a real notmuch database. New
fixtures: a hostile message with a script sentinel, remote and CSS `url()` images, `@import`,
`<link rel=stylesheet>` and `rel=dns-prefetch`, a form, meta refresh, `<base>`, `<iframe srcdoc>`,
`<object>`, a `target=_blank` link whose text names another host, and a `cid:` image in
`multipart/related`, all remote URLs on a loopback receiver; an ISO-8859-1 part; a part over 2 MiB.

- Edwin integration: the daemon procedure returns the exact decoded HTML text for the right
  part; it refuses a stale version, a non-show buffer and the oversize part; the control line
  appears only when attached; and the standalone show view of the existing fixtures is unchanged
  (including the absent "Unchosen HTML alternative marker").
- Workbench UI test (Playwright, beside `tests/ui/sections`): open each fixture through
  `wb-show-mail-html`. Assert the loopback receiver saw **zero** requests, including after
  clicks and a pause past the refresh delay. Assert the script sentinel did not run, the form
  cannot submit, and a link click opens nothing until the review is confirmed. Assert the dialog
  shows the real address and the spoofing warning, and nothing reaches the board or device state.
- Renderer unit tests: escaping, raw HTML as text, unsafe link schemes, images as links, the
  signature rule, `<br>`, nesting.
- Compose integration: send a Markdown draft into the sink and parse it with Python's `email`.
  Check the shape, plain first and equal to the draft body, the HTML escaping, Bcc only in the
  transport copy, and the filed copy.

## Steps

Each step is one pull request with its tests and doc updates.
1. Edwin: add the fixtures to the notmuch test and assert today's text rendering of them.
2. Edwin core: frame Scheme can read a shared buffer's settled server version, with a sync test.
3. Edwin: the daemon procedure that returns one HTML part by buffer, point and version, and the
   control lines when attached.
4. Workbench: the mail pane (inner frame, sandbox, policy, inert parse and DOM removal), mounted
   directly by its tests, with the loopback no-request tests.
5. Workbench: `wb-show-mail-html` and link review generalised to the mail pane, with spoofing
   warning and scheme rules.
6. Edwin: the frame-local `H` command that joins steps 3 and 5, guarded by `bound?`.
7. Edwin: `scm/markdown-html.scm` with its unit tests.
8. Edwin: Markdown drafts: the per-draft flag, `multipart/alternative` delivery and the
   confirmation listing, with the sink test.

## Left out on purpose

Remote images; `cid:` images; running or sanitising mail scripts; HTML replies or quoting;
HTML in standalone Edwin; previewing a Markdown draft's HTML; outgoing attachments; Markdown
tables, footnotes and inline HTML; `format=flowed`; signing; keeping mail pages after a reload.

## Unverified

- That notmuch's JSON gives `text/html` content already converted to UTF-8 for every declared
  charset, and what it does with an unknown one.
- That `show --format=json --include-html --part=N` returns the part with its `content`.
- That daemon Scheme can compare a version with `sb.ver` as `server/threads.mts` does; if not,
  the core step adds that check too.
- That a script hash in a meta policy works in a sandboxed `srcdoc` frame in Chromium.
- That meta refresh and nested `srcdoc` frames are fully contained by the inherited policy, the
  sandbox and the outer `frame-src 'none'`. The step 4 tests check each one.
- That removing `<link>` and setting the prefetch-control meta stops every DNS prefetch. Chromium
  may resolve names outside CSP.
- Whether Chromium puts an opaque sandboxed frame in its own process. If not, a heavy message can
  stall the Workbench tab until the cap is lowered.
