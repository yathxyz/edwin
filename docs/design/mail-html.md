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
  exceeds 4 MiB therefore fails to open today. Attached, a command from a frame also has a 2 s
  deadline on edwind, and converting a 2.3 MiB HTML part to text took about 3 s there, so an attached
  view converts at most `notmuch-show-html-text-limit` (256 Ki) characters of HTML per redraw and
  names larger parts instead (step 3).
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

Links: the injected `bridge.js` posts trusted `http(s)` clicks as `{t:'link', href}`; the host's
`requestArtifactLink` (`web/cards/artifact-link.ts`) shows a review control, then a dialog with
the full address and **Open** (`window.open(href, '_blank', 'noopener,noreferrer')`). It takes an
`ArtifactNode`, so today only board artifacts can use it.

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
There are no outgoing attachments. Step 8 added Markdown drafts beside this path; a plain draft is
still built exactly so.

## What blocks a direct reuse

1. **The artifact sandbox runs scripts.** Mail must run none, which also sidesteps STUN.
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
example `[HTML part 3: H opens it as a page]`, with no mail content in it; a part over the 2 MiB
cap says `over 2 MiB, too large to open as a page` instead. Standalone Edwin draws none, so its
view is as today. `H` is frame-local; where `wb-show-mail-html` is unbound (a
terminal attached to edwind) it says the page needs Workbench and does nothing else.

### How the HTML reaches the page

1. The frame-local command calls `server-eval-async`, as `notmuch-complete-address` already does,
   with the buffer's name, point and settled shared version. `(buffer-version)` cannot give that
   version: in a frame it is the replica's own count of changes (`src/pool.ts`), and on edwind it
   counts every Edwin change rather than every sequenced batch. So `(buffer-server-version)`
   (step 2) returns, in a frame, the version row commands send (`ctxNow` in `src/sync.ts`), or `#f`
   while a local edit is unacknowledged or the replica is opening; on edwind it returns the
   buffer's sequenced version, or `#f` while a thread holds unsequenced edits. Both are `#f` for an
   unshared buffer.
2. On the daemon, `(notmuch-show-html-part NAME POINT VERSION)` checks the buffer is a notmuch
   show view at that version, finds the message and HTML part at point (the control line, or the
   message's first HTML part), and reads the part's charset with
   `notmuch show --format=json --decrypt=false --exclude=false --part=N -- id:…`. A part declared
   UTF-8 (or US-ASCII, or none) is then read raw (`--format=raw --part=N`), so Edwin's decoding
   turns bad bytes into U+FFFD; any other charset is read from the same JSON with `--include-html`,
   which converts it. It returns `(HTML INFO)`, INFO an alist of one-line subject, from, date and
   message id, or refuses a part over 2 MiB in UTF-8 bytes (never fewer than its UTF-16 code units).
   Each read is bounded before that check: the hub adapter kills a child whose output passes 4 MiB.
   Cost: the type and charset come from one notmuch call and the HTML from another, so a mailbox
   change between them could return a different part than the one checked.
3. The frame calls a new Workbench procedure `(wb-show-mail-html HTML INFO)`: one well-formed
   string of at most 2,097,152 code units and an alist of short strings. It opens a transient
   Editor layout tab, "Mail: subject". The HTML lives in memory only, never in the board, the
   artifact store, device state or a cache. A reload closes the tab.

### The mail frame

The mail pane reuses the outer embedding document (`frame-src 'none'`) but has its own inner
frame: an empty `sandbox=""` (no scripts, popups, top navigation, same origin, forms or
modals), `referrerPolicy = 'no-referrer'`, the document as `srcdoc`. The host parses the mail in
an inert template document, as `readArtifactHtml` does, strips it as below, then inserts first in
the head `<meta charset="utf-8">`, `<meta http-equiv="x-dns-prefetch-control" content="off">` and:

```
default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;
media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none';
form-action 'none'; base-uri 'none'; webrtc 'block'
```

No script runs in the frame, not even one fixed by hash: any allowed script is attack surface
beside hostile markup, and the design does not need one. Without script, though, a click on a
live anchor would navigate the frame itself to the remote address: a network request, and an
arbitrary page in the pane. So the host removes every link target from the copy (below) and
handles links outside the frame. Cost: artifact keyboard handoff is bridge script
(`web/bridge.ts` lines 279–289), so a focused mail frame keeps keys until the owner clicks out.

### Threat model

| Threat | What stops it |
| --- | --- |
| Scripts, event handlers, `javascript:` | No `allow-scripts`; `script-src 'none'`; `href` removed anyway. |
| Remote images, tracking pixels | `img-src data:`. No remote load exists in this version. |
| CSS `url()`, `@import`, remote fonts | `style-src` lists no host; `img-src` and `font-src` allow only `data:`. |
| `<link>` prefetch, preconnect, DNS prefetch | Removed from the inert DOM (below); the prefetch-control meta. |
| Forms | No `allow-forms`; `form-action 'none'`; `action` and `formaction` removed. |
| Meta refresh, frame navigation | `<meta http-equiv>` removed; the outer `frame-src 'none'`; no top-navigation token. |
| `<base>` | Removed; `base-uri 'none'`. |
| `srcdoc` and nested frames, `object`, `embed` | `frame-src`, `child-src` and `default-src` are `'none'`; nested frames inherit the sandbox. |
| Popups, `target=_blank`, downloads | No `allow-popups`, `allow-downloads` or `allow-modals`. |
| Link clicks navigating the frame | `href` removed from every `a` and `area` (SVG `href` and `xlink:href` too); outer `frame-src 'none'`. |
| Link-text spoofing | The host's link list shows the text beside the real address and marks mismatches (below). |
| Fake host prompts drawn by CSS | Cannot be stopped inside the frame. The host labels the pane "HTML from this message" above it, with From and Subject shown as escaped text. |
| `cid:` references | Not resolved; `img-src data:` refuses the scheme (deferred, below). |
| Huge or deeply nested messages | 2 MiB cap on the daemon (UTF-8 bytes) and in Workbench (code units); the 4 MiB capture limit, which stops the child, behind it. |
| Character sets | notmuch's JSON converts known charsets, drops bytes invalid in a declared UTF-8 and passes an unknown charset's bytes through; Edwin replaces malformed UTF-8 with U+FFFD. A part declared UTF-8 is read raw, so its bad bytes become U+FFFD rather than vanish. `srcdoc` is a string, so the mail's own charset declaration has no effect. Workbench refuses an ill-formed string (`isWellFormed`). |
| Control and bidi characters in headers or links | Shown escaped by `visibleControls`, as for artifacts. |

**Sanitising still needed**, as DOM removal on the inert parse, never string rewriting: every
`<link>`, `<meta http-equiv>` and `<base>` element; the `href` (and `xlink:href`) of every `a`
and `area`, HTML or SVG; every `action` and `formaction`. Nothing else is touched. The removed
targets go into the host's own list. The policy and sandbox back this up if a tag is missed.

### Clicking a link

Clicks inside the frame do nothing: the anchors have no targets. The host draws a **Links**
list beside the frame, in document order, from the targets it removed. Each row shows the
anchor's visible text (up to 200 characters, or an image's `alt`), the full address and its host
in ASCII (punycode) form. A row is marked when its text looks like an address on another host.
Choosing a row is the first, "show" action. The second, deliberate action is **Open** in a
native dialog, reusing `requestArtifactLink` generalised from `ArtifactNode` to a source label;
it opens with `noopener,noreferrer`. Only `http:` and `https:` can be opened; a `mailto:` row
only copies the address; other schemes are listed as text and never opened.

### Remote images

No "load remote images for this message" in the first version: a remote image is a read
receipt by design, and offering it needs a second policy, a fetch path and per-message consent.

### `cid:` images

Deferred: they need part bytes, which Scheme cannot carry (blocker 5). They stay listed as
attachments (`w` saves them) and show as broken images with their `alt` text. Later, the daemon
could return them base64-encoded under the same cap, for the host to insert as `data:` URIs.

### Markdown compose

**Renderer.** Edwin has no Markdown to HTML emitter: `src/markdown.ts` is the font-lock lexer,
`scm/notes-syntax.scm` the grammar for font-lock and the notes index, and `src/shared-html.ts`
(`docs/embed.md`) exports a live editor bundle, not rendered markup. So write a small renderer in
a new core file `scm/markdown-html.scm` (MIT, reusable), not an external `pandoc` or `cmark`,
which would add a dependency, a hub program and passthrough defaults to audit. Step 7 wrote it:
`(markdown->html TEXT)` returns the body fragment, and step 8 wraps it in the document below. It
covers paragraphs, ATX headings, emphasis and strong (`*` and `_`), code spans, fenced and indented
code, block quotes, bullet and ordered lists (nested, tight and loose, an ordered list's start),
inline links, `<url>` and `<address>` autolinks and backslash escapes, and also horizontal rules,
since `---` and `***` would otherwise come out as text or emphasis. Setext headings, reference
links, entity references (shown as written), HTML blocks, tables and footnotes are not covered.
Quotes and lists nest at most 8 deep; deeper markers are text. Every text character and attribute
value is escaped (`& < > "`). Raw HTML is shown as text, never passed through. The only elements
are `p`, `h1`-`h6`, `em`, `strong`, `code`, `pre`, `blockquote`, `ul`, `ol`, `li`, `hr`, `br` and
`a`, with no attribute but `ol`'s `start` and `a`'s `href`. A link becomes `<a href>` only for an
`http:`, `https:` or `mailto:` target with no space or control character; any other link, image
or autolink stays as the Markdown that was written, as text. There is no link inside a link.
`![alt](url)` becomes a link with the alt text (the address when it has none), never `<img>`, so
our own mail makes no reader fetch anything. A single newline inside a paragraph becomes `<br>`,
because mail writers mean their line breaks. A `-- ` line at top level (or `--`, which notmuch's
reader also takes) starts the signature: the rest is `<pre>`. With no setext headings it cannot be
read as an underline. Control characters but tab and newline, and lone surrogates, become U+FFFD.
Every loop consumes input, so it ends on any text: 200 KB, pathological runs of `[`, `*` or
backticks included, takes under 2 s on ex44 (`test/scheme-markdown-html.test.mts`).

**Opt-in per draft.** A header cannot carry the choice, because delivery rejects unknown headers.
`notmuch-compose-markdown` (default `#f`) sets it for new drafts; `C-c m` toggles the draft's
permanent local flag, shown in the mode line. The send confirmation lists the parts. Step 8 found
that a frame's mode line cannot show it: edwind sends frames a shared buffer's major mode, not its
locals (`meta()` in `server/buffers.mts`). So the lighter shows only standalone; attached, `C-c m`
reports the new state and the review lists the parts. Step 8 also added `markdown-html.scm` to native Edwin's
shipped sources (`native/src/sources.rs`), which step 7 had left out, so standalone native Edwin
could not `(require 'markdown-html)`.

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
payload equals the draft body after today's CRLF normalisation, plus the final newline a plain send
adds. The HTML document is `<!doctype html><html><head><meta charset="utf-8"></head><body>`, a
newline, the converter's output and `</body></html>` with a newline. The boundary must be absent from
both encoded parts. Bcc stays only in the transport copy. The message is checked against the
4 MiB `:input` limit before the prompt. The sent copy files the same text. No attachments are
sent today or added here. Conversion is refused, before the prompt, past `notmuch-compose-markdown-limit`
(262,144) characters of body or `notmuch-compose-markdown-seconds` (5) of conversion. The time is
checked after the conversion ends: a deadline that interrupts needs `with-timeout`, which only
edwind has, and the size bound already keeps the converter under about 2 s.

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
  (including the absent "Unchosen HTML alternative marker"). With a stub `wb-show-mail-html` defined in
  the attached frame, `H` passes exactly what the daemon procedure returns, from a message's summary and
  from a part's line (a message with two HTML parts checks the choice); it says so where the procedure is
  unbound, standalone and while the view is unsettled, shows the oversize refusal, and leaves the HTML in
  no frame or edwind buffer, kill ring entry or echo text.
- Workbench UI test (Playwright, beside `tests/ui/sections`): open each fixture through
  `wb-show-mail-html`. Assert the loopback receiver saw **zero** requests, including after
  a pause past the refresh delay. Click every anchor and area in the fixture: zero requests and
  no navigation of the frame. Assert the script sentinel did not run and the form cannot submit.
  Assert the Links list shows each real address with the mismatch mark, nothing opens before
  **Open**, and nothing reaches the board or device state.
- Renderer unit tests (`test/scheme-markdown-html.test.mts`, both evaluators): escaping, raw
  HTML as text, unsafe link schemes, images as links, the signature rule, `<br>`, nesting,
  unclosed emphasis, code and fences, unbalanced brackets, empty input, 200 KB inputs under a
  time bound, and random text checked for well-formed, escaped output with only safe links.
- Compose integration: parse the sink's message with Python's `email`: shape, plain part first
  and equal to the draft, HTML escaping, Bcc only in the transport copy, the filed copy.

## Steps

Each step is one pull request with its tests and doc updates.
1. Edwin: add the fixtures to the notmuch test and assert today's text rendering of them.
2. Edwin core: frame Scheme can read a shared buffer's settled server version, with a sync test.
3. Edwin: the daemon procedure that returns one HTML part by buffer, point and version, and the
   control lines when attached.
4. Workbench: the mail pane (empty sandbox, policy, inert parse, target removal), mounted
   directly by its tests, with the loopback no-request tests.
5. Workbench: `wb-show-mail-html` and the Links list with link review generalised, with spoofing
   warning and scheme rules.
6. Edwin: the frame-local `H` command that joins steps 3 and 5, guarded by `bound?`. Done as
   `notmuch-show-html-page`: it refuses standalone (`(image-local?)`, even in Workbench), where
   `wb-show-mail-html` is unbound and while `(buffer-server-version)` is `#f`, and returns `#f` rather
   than the future, whose value an evaluation would print.
7. Edwin: `scm/markdown-html.scm` with its unit tests.
8. Edwin: Markdown drafts: the per-draft flag, `multipart/alternative` delivery and the
   confirmation listing, with the sink test.

## Left out on purpose

Remote images; `cid:` images; any script in the mail frame; HTML replies or quoting; HTML in
standalone Edwin; draft HTML preview; outgoing attachments; Markdown tables, footnotes and inline
HTML; `format=flowed`; signing; keeping mail pages after a reload.

## Found by the fixtures

Step 1 pinned two faults that no step above was written to fix. Step 3 fixed both.

- **Invalid bytes in mail declared UTF-8 vanish.** notmuch drops them from its JSON, so the text
  view shows "caf nave" for "café naïve" with no sign that anything is missing. The page reads a
  part declared UTF-8 raw, so it shows "caf� na�ve". The text view still reads the JSON
  and still drops them.
- **A large HTML-only message breaks the attached show view.** A 2.3 MiB HTML-only message took
  about 3 s to convert to text on edwind, passed the 2 s limit on a frame's command and left the
  show buffer half drawn. An attached redraw now converts at most `notmuch-show-html-text-limit`
  characters of HTML in all; a part past that budget shows `[HTML part N: too large to show as
  text]`, and the page can still open it up to its 2 MiB cap. Standalone skips that budget and the
  frame deadline and converts it whole, but it is still subject to its own 8 s evaluation guard: 1.6 s
  for 2.3 MiB on an idle machine, near 8 s on an oversubscribed one.

`show --format=json --include-html --part=N` does return the part with its `content`, but then
leaves out `content-charset`; without `--include-html` it gives the charset and no content. Hence
the two reads in step 3.

## Unverified

- That meta refresh and nested `srcdoc` frames are fully contained by the inherited policy, the
  sandbox and the outer `frame-src 'none'`. The step 4 tests check each one.
- That removing `<link>` and setting the prefetch-control meta stops every DNS prefetch. Chromium
  may resolve names outside CSP.
- Whether Chromium puts an opaque sandboxed frame in its own process. If not, a heavy message can
  stall the Workbench tab until the cap is lowered.
