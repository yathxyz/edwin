# Strudel music fences

Strudel is optional and off by default. Edwin does not include or install
Strudel. Get the browser-ready **classic script** for `@strudel/web` from the
[Strudel project](https://strudel.cc/), its
[npm package](https://www.npmjs.com/package/@strudel/web), or a build you trust.
The Strudel library is AGPL; Edwin's licence is unchanged. Choose a version
explicitly and trust both the library and any pattern you run: Strudel patterns
are JavaScript, and a library loaded as a script runs with the page's rights.

## Browser editor

Evaluate this in the browser's Scheme evaluator (`M-:` in the standalone web
editor; `M-x eval-in-frame` in a connected console), or put it in that frame's
`init.scm`:

```scheme
(require 'strudel)
(set! strudel-library "./strudel.js")
```

Use a file served beside the editor page or an absolute HTTP(S) URL. Edwin does
not contact the location until you run a pattern. Only browser frames play
sound. Requiring the module in terminal or native Edwin makes the language
available for export, not local playback.

````markdown
```strudel live
note("c3 e3 g3 b3").sound("sine").gain(slider(0.5, 0, 1))
```
````

Place point in the fence and press `C-c C-c`, or activate **Run**. Run again
to replace the pattern. Click **Stop** or run `M-x strudel-stop` to silence it.
Drag the slider or focus it with `F6` and use the arrow keys. The editor changes
only `0.5` in the Markdown. With `live`, a widget edit re-evaluates an active
pattern after a short pause. Opening, typing, editing a stopped slider, and
exporting do not start playback.

## Share a page with audio

A normal shared HTML export stays offline and does not run Strudel. To opt in
from native Edwin, set `strudel-library` after `(require 'strudel)` and use
`M-x export-shared-html`. With the command-line exporter:

```sh
export-shared-html --strudel-library ./runner.html song.md song.html
```

Strudel's stock evaluator compiles pattern JavaScript at runtime. The shared
editor's policy deliberately does not enable `unsafe-eval`. Copy Edwin's
[runner.html](../modules/strudel/runner.html) beside your user-supplied
`strudel.js` and set `strudel-library` to the runner's file or URL. The runner
loads the script from its own directory in a separate sandboxed audio frame;
only that frame's origin is added to the shared page's policy. Serve both files
from the same origin, with a policy on the runner that permits its evaluator.
For a local setup, serve the shared HTML, runner and library from a local HTTP
server, such as `python3 -m http.server --bind 127.0.0.1`. Browser support for
loading scripts and frames from `file:` pages varies; the default no-audio
export needs no server.

A CSP-compatible classic library exposing `evaluate(code, true)` and `hush()`
(or `stop()`) can be configured directly, e.g. `--strudel-library ./strudel.js`.
Either way, use a library and patterns that do not need additional network
origins if you want playback without internet access. This example uses a
synthesizer rather than downloaded samples.
