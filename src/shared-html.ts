/* The same classic script builds exports in the CLI, native Edwin and the shared page. */
(function () {
'use strict';

// JSON is in a raw-text element: even an HTML end tag or comment opener is just data.
const json = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

function makeBundle(js: (name: string) => string, scm: (name: string) => string) {
  const files = (names: string[]) => names.map(js).join('\n;\n');
  const sources = Object.fromEntries(['emacs', 'kill-ring', 'search', 'evil', 'evil-edit', 'evil-registers', 'evil-ex-local', 'ex-editing', 'window-commands', 'notes-syntax', 'notes-civil', 'address', 'outline-headings', 'outline-folds', 'outline-edit', 'markdown', 'markdown-edit', 'syntax-motion'].map(name => {
    const file = name + '.scm';
    return [file, scm(file)];
  }));
  // The shipped classic scripts communicate through globalThis. A private object per editor or
  // evaluation gives them their own globals without iframes, dynamic JS evaluation or page state.
  return `;(function () {
'use strict';
const shared = {};
${js('strudel')}
(function (globalThis) {
${js('shared-html')}
})(shared);
const { EdSharedHtml } = shared;
const embedSources = ${json(sources)};
const embedBabel = (function (globalThis) {
${js('babel-core')}
  return globalThis.EdBabelCore;
})({});
const { controls: embedWidgets, live: embedLive, runnable: embedRunnable, delay: embedLiveDelay } = (function (globalThis) {
${js('widgets')}
  return { controls: EdWidgetControls, live: edWidgetLive, runnable: edWidgetRunnable, delay: EdWidgetLiveDelay };
})({});
const embedDrawing = (function (globalThis) {
${js('drawing')}
  return EdDrawingValues;
})({});
function createEmbedScheme(mode) {
  const globalThis = { SCHEME_MODE: mode }, module = undefined;
${js('scheme')}
  const { Scheme } = globalThis;
${js('widgets-parser')}
  return Object.assign(globalThis, { widgets: EdWidgetParser });
}
function loadEmbedCore(globalThis, modal) {
  const document = undefined; // Do not install Markdown's page-wide pointer handler.
  const module = undefined; // Do not export OT into a page's CommonJS module.
  // second-brain links name this; never reach the surrounding page's.
  const Brain = { noteTitled: () => null, open() { globalThis.L.signal('user-error', 'second-brain links do not open in Edwin embeds'); } };
${files(['runtime', 'text', 'file-codec', 'fuzzy', 'undo-tree', 'ot', 'editor-core', 'multiple-cursors'])}
  // A few older core call sites use bare names rather than globalThis properties.
  const { Ed, EdFileCodec, EdFuzzy, EdHistory, EdUndoTree } = globalThis;
  if (modal) {
    globalThis.EdBabelCore = embedBabel;
${files(['buffer-lifecycle', 'editor-prims', 'evil-core', 'extras', 'evil-ex', 'search-matches', 'markdown', 'markdown-outline', 'window-tabs', 'frame-layout'])}
  }
  var EvilCore = globalThis.EvilCore;
}
${js('embed-browser')}
})();\n`;
}

function serialize(bundle: string, options: EdwinEmbedOptions) {
  // A newly added trusted source must not alter the HTML tokenizer's script state either.
  if (/<(?:!--|\/script\b)/i.test(bundle)) throw new Error('Unsafe delimiter in the Edwin embed bundle');
  const setting = options.strudel && EdStrudel.librarySetting(options.strudel.library);
  let policy = `default-src 'none'; script-src 'unsafe-inline'${setting && !setting.runner ? ' ' + setting.source : ''}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
  if (setting) policy += setting.runner ? `; frame-src ${setting.source}`
    : `; connect-src ${setting.source}; media-src ${setting.source}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Edwin shared buffer</title>
<style>
  body { margin: 2rem auto; padding-inline: 1rem; max-width: 64rem; background: #f8f7f3; color: #202426; font: 16px system-ui, sans-serif; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .75rem; margin-bottom: 1rem; }
  h1 { font-size: 1.25rem; margin: 0; }
  #edwin-download { min-width: 44px; min-height: 44px; font: inherit; cursor: pointer; }
  @media (max-width: 480px) { body { margin-block: 1rem; } }
</style>
</head>
<body>
<header><h1>Edwin shared buffer</h1><button type="button" id="edwin-download">Download HTML</button></header>
<main id="edwin-document"></main>
<script type="application/json" id="edwin-data">${json(options)}\x3c/script>
<script data-edwin-shared>${bundle}\x3c/script>
</body>
</html>\n`;
}

globalThis.EdSharedHtml = { makeBundle, serialize };
})();
