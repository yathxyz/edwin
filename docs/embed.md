# Edwin embeds and shared buffers

Export the current buffer in standalone desktop Edwin with `M-x export-shared-html`. The command writes the live text, including unsaved changes, without saving or renaming the source buffer. From a checkout:

```sh
nix run .#edwin-embed -- note.md note.html
# Or, with Node 24 and without Nix:
node tools/export-shared-html.mts note.md note.html
```

Send only `note.html`. Open it from disk; no server or installation is needed. Edit in the buffer and select **Download HTML** to save an independent, self-contained copy. It contains the current text, not undo history or transient Scheme results. As with an ordinary browser text field, editing with plain keys normalizes line endings to LF; opening and downloading without edits preserves the original text.

## Mount in a page

`nix build .#edwin-embed` produces `result/share/edwin/edwin-embed.js`. Without Nix, run `node tools/export-shared-html.mts --bundle edwin-embed.js`. Load the bundle as a classic script:

```html
<div id="note"></div>
<script src="edwin-embed.js"></script>
<script>
  const note = Edwin.mount(document.getElementById('note'), {
    text: '# Hello, Edwin\n',
    mode: 'markdown',
    keys: 'plain',
  });
  // note.getText() reads the current text. note.destroy() removes only this mount.
</script>
```

Modes are `text` (default), `markdown`, and `scheme`. Keys are `plain` (default, with browser selection, clipboard and undo), `evil`, or `emacs`. Modal keys use Edwin’s normal keymaps, without commands supplied by the omitted subsystems. The bundle creates no daemon connection, does not load fonts, and does not read or write local files. The shared page uses a deny-by-default CSP with inline script and styles only.

Closed, runnable Markdown `scheme` fences appear below the source editor with
line-labelled **Run Scheme** controls. [Inline widgets](widgets.md) appear after
their calls in each block. Drag a slider, tap a toggle or picker, or use Tab and
the arrow keys. The controls edit only their literals in the source buffer.
In `scheme` mode, a button runs the top-level form containing it.

Editing a widget in a `scheme live` fence reruns the block after 250 ms without
further widget edits. Ordinary typing and undo do not run code. A run uses a
fresh Edwin Scheme environment with no editor, file, process, or network
capabilities. Opening a file never evaluates its code. Only run code you're
willing to execute: Scheme computation can still consume browser CPU and memory.

Returned drawings appear below their block; `drawing-on-frame!` runs only
while the result is in view. An attached drawing already saved in the Markdown
appears as a still without executing code. New embed runs do not write results
back into the buffer or the downloaded HTML.

Try the [sample note](samples/shared-widgets.md). The exported page was exercised
offline in Chromium on [desktop](samples/shared-widgets-desktop.png) and
at [360 × 740 with touch emulation](samples/shared-widgets-mobile.png).

## Serve the packaged console under a prefix

`edwin-web` takes a `consoleMount` package argument. The default `/` keeps
`/edit`, the bare origin as layout owner, and all existing storage keys.
Use an absolute directory (e.g. `consoleMount = "/teams/red/";`) to fix the
socket and storage root regardless of the address used to open the console.

**Workbench / prefix-stripping proxy:** build once, without knowing the public prefix:

```nix
edwin.packages.${system}.edwin-web.override { consoleMount.pageDir = "edwin/"; }
```

`pageDir` names the page's directory **below** the mount. Use literal,
URL-unreserved directory names with a trailing slash (no `.` or `..`
segments). The console removes exactly that suffix and an optional final
`index.html` from the browser's pathname. Thus both `/teams/red/edwin/` and
`/teams/red/edwin/index.html` use `/teams/red/edit`; serving the same output
at `/teams/blue/edwin/` uses `/teams/blue/edit`. `/edwin/` uses the root
scope. Neither mode consults the query, fragment, referrer or forwarded
headers. The socket uses the page's host and port (`wss` on HTTPS).

**Proxy contract:** serve the page only at those two public locations for
each real mount. Reject other paths, or redirect aliases to the canonical
URL **before serving HTML**. In particular redirect a missing trailing slash;
do not use an index fallback on arbitrary subpaths. Route and authorize the
sibling `edit` upgrade for the same mount. Browsers resolve literal and encoded
dot segments before the request: the resulting public URL must identify the
actual mount served there. Do not silently fold case, rewrite separators, or
decode a path twice. Both mount forms reject repeated slashes, escaped separators
or percent signs, and noncanonical escaping; use NFC text and `encodeURI`'s
UTF-8 spelling (use `/caf%C3%A9/` or `/red/`, not `/%72ed/`). A client cannot
distinguish a real mount from a syntactically valid alias served by the proxy.

For a nonroot mount let `P = "edwin-mount:" + encodeURIComponent(mountPath) + ":"`,
where `mountPath` is the canonical absolute path including its trailing slash;
at root `P` is empty. Absolute and relative builds at the same mount use
identical keys.

**Upgrading a patched Workbench console:** the layout owner still matches
the patch (the full mount URL, bare origin at root), but the physical layout
keys now include `P`. Old named and session layouts do not appear under a
prefix. Neither do formerly origin-wide Browser files, recovery drafts,
history or device labels; they remain in their old stores, not copied into
any mount. Save or export important work first: pending edits from an externally
patched page under a prefix are **not carried over**. Edwin does not read its
`wb-edwin-console-pending:<path>` key. Root keeps its existing keys and handoff.

| Browser store | Names in the console |
| --- | --- |
| localStorage | `P` + `wb-device`, `edwin:layout:layout-<encoded-name>`, `edwin:layout:sessions/<hex-owner>/session` (legacy `edwin:layout:session-edwind` lookup), `edwin:prescient`, `edwin:scheme-repl-history` |
| sessionStorage | `P` + `wb-edwin-console-pending`, consumed on reload; duplicating a tab before consumption can copy the handoff |
| IndexedDB | `P` + `edwin-storage` (atomic history updates), `edwin-browser-files` (file tree and bytes), `edwin-opfs-incarnations` (path revisions), `edwin-recovery` (drafts) |
| OPFS | `edwin-files` at root; `edwin-files-<SHA-256 hex of P>` elsewhere |

The same scope covers legacy `lmacs:file:*` migration and settings read while
loading (`edwin:savehist`, `edwin:places`, `edwin:recentf`, `edwin:theme`).
After `bootServed`, ordinary settings, including `edwin:bookmarks`, use memory;
model credentials and project trust are not saved by the console. Browser-file
locks use `P + "edwin-browser-files"`; draft locks are scoped too. Explicit
device picker grants remain tab-local, but share the `edwin-device-files` lock
across mounts because two grants can refer to the same external file.
If the board uses the console's device label, read `P + "wb-device"`.

This prevents Edwin from opening another mount's data. It does **not** isolate
mutually untrusted pages: any same-origin script can access the origin's browser
storage. Use separate origins for that boundary and authorize socket upgrades
on the server.

## Embedding the full browser runtime

The following APIs are for a page that loads Edwin's full browser runtime
(`Ed`, `L`, `EdHost`), not options to the isolated `Edwin.mount` bundle above.

### Observe the selected buffer

`Ed.onSelectedBufferChange(frame, changed)` subscribes to one live frame
and returns an unsubscribe function. Read `frame.buffer` for the initial
value; registration itself does not call `changed`. The callback takes no
arguments and runs synchronously when the selected buffer's identity
changes, including window selection, `set-window-buffer`, tab switches,
and Scheme layout changes. A command that switches away and back can notify
twice before one paint. Changing focus or editing text is not a buffer switch.

```js
const refresh = () => showBacklinks(frame.buffer);
const unsubscribe = Ed.onSelectedBufferChange(frame, refresh);
refresh();
// On unmount:
unsubscribe();
```

Calling `unsubscribe()` twice is safe. Destroying the frame releases its
subscriptions. One callback throwing does not interrupt editing or other
callbacks.

An attached page that takes over `Ed.sync.on('display', event => …)` should
call `event.presented?.(buffer)` after it displays that event's replica.
This binds debugger `q` to the pause actually shown, even if opening the
replica was asynchronous. The built-in display handler does this itself.

### Register commands before user init

Set `Ed.hooks.beforeUserInit` before calling `Ed.boot()` or `Ed.bootServed()`.
Edwin calls it once during boot, after loading the shipped configuration and
before evaluating the user's init in that runtime. Chain any existing hook:

```js
const previous = Ed.hooks.beforeUserInit;
Ed.hooks.beforeUserInit = () => {
  previous?.();
  L.CMD('page-title', '', '', 'Return the embedding page title.', () => document.title);
};
```

`L.CMD(name, interactiveSpec, arguments, doc, fn)` registers an `M-x` command
also callable from Scheme. `L.D(name, arguments, doc, fn)` registers a
Scheme procedure only. The callback receives the Scheme arguments as an
array. Registration is local to this runtime, not to the daemon or other pages.
In an init shared with those runtimes, guard page-specific calls, e.g.
`(when (bound? 'page-title) (message (page-title)))`. No placeholder is needed.

### Read the daemon process list without opening a buffer

On an attached runtime, call the daemon command `process-report` with no
arguments. For example:

```js
const reply = await Ed.sync.call({ cmd: 'process-report', buf: null, ctx: {} });
if (reply.error) throw new Error(reply.error.report);
const text = reply.value.text;
```

The reply is the text of `M-x list-processes` for the same client: process
name, PID, status, buffer name, shell, session and command, including the
earlier Edwin PTYs that appear in that list. Command lines can contain
sensitive arguments. The report neither reads process output nor creates,
updates, displays or shares a `*Process List*` buffer. Use the existing
authenticated daemon connection; this is not a public HTTP endpoint.

### Save a browser file with private recovery disabled

Set these properties on the **full browser host**, before boot:

```js
EdHost.private = true;                  // No origin-wide draft recovery journal.
EdHost.allowPrivateBrowserWrites = true; // Allow an explicit, checked save.
```

By default a private runtime refuses browser-file saves. With the opt-in,
`write-file` and `save-buffer` can save a local buffer to the `/browser/`
store. The save must pass the normal identity and revision checks, and
the person must confirm the destination even for a new file. Unchecked
`write-region` exports are not an alternative in a private browser. The opt-in
does not grant access to device or daemon files, enable autosave, or turn the
recovery journal back on.

**Privacy boundary:** a confirmed save puts the filename and the **whole
buffer's current contents**, including previously unsaved text, in persistent
origin storage (OPFS or IndexedDB). Other same-origin pages can read that
file after the frame is closed. Leaving the journal off prevents automatic
recovery copies; it does not make the file private to the frame. Leave the
opt-in unset to keep private `write-file` and `save-buffer` from exporting
drafts there. This is an editor policy, not a sandbox for the embedding page.
