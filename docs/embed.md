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

`edwin-web` takes a `consoleMount` package argument: the absolute, URL-escaped
directory path that owns the socket and browser state, **not** the directory
containing `index.html`. Include both slashes (e.g. `/teams/red/`). The default
`/` keeps `/edit`, the bare origin as layout owner, and all existing storage keys.

For Workbench, build one console per independently routed mount:

```nix
edwin.packages.${system}.edwin-web.override { consoleMount = "/teams/red/"; }
```

Serve that output at `/teams/red/edwin/` and route `/teams/red/edit` to that
mount's daemon. Redirect a directory URL without its trailing slash so relative
script and Scheme URLs resolve correctly. The socket uses the page's host and
port, `wss` on HTTPS and `ws` on HTTP. The package fixes the pathname in the
page; neither the address used to open the page nor its query or fragment can
select a different socket path or storage namespace.

For a nonroot mount let `P = "edwin-mount:" + encodeURIComponent(consoleMount) + ":"`;
at root `P` is empty. The layout owner is the origin plus the configured mount
(bare origin at root). A console upgrading from a patched nonroot deployment
starts in a fresh namespace; it does not claim old layouts, pending edits or
drafts. Save outstanding work before switching. Root data is unchanged.

| Browser store | Names in the console |
| --- | --- |
| localStorage | `P` + `wb-device`, `edwin:layout:layout-<encoded-name>`, `edwin:layout:sessions/<hex-owner>/session` (legacy `edwin:layout:session-edwind` lookup), `edwin:prescient`, `edwin:scheme-repl-history` |
| sessionStorage | `P` + `wb-edwin-console-pending`, consumed only by that mount in the same tab |
| IndexedDB | `P` + `edwin-storage` (atomic history updates), `edwin-browser-files` (file tree and bytes), `edwin-opfs-incarnations` (path revisions), `edwin-recovery` (drafts) |
| OPFS | `edwin-files` at root; `edwin-files-<SHA-256 hex of P>` elsewhere |

The same scope covers legacy `lmacs:file:*` migration and settings read while
loading (`edwin:savehist`, `edwin:places`, `edwin:recentf`, `edwin:theme`).
After `bootServed`, ordinary settings, including `edwin:bookmarks`, use memory;
model credentials and project trust are not saved by the console. Browser-file
and draft locks are scoped too. Explicit device picker grants remain tab-local;
their write lock is shared because two grants can refer to the same external file.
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
