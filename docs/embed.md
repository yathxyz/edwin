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
