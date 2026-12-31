/// <reference path="./display-decorations.d.ts" />
/// <reference path="./widgets.d.ts" />
/* Edwin's display seam (DT0): frames that are not page elements.

   A page frame (Ed.makeFrame(el, ...)) is drawn by editor-core.ts into the DOM, and the browser does the layout:
   wrapping, widths, the line height. A model frame (Ed.makeFrame(null, {backend})) has no page. Each redisplay
   this file lays it out on a grid of character cells, backend.size() = {cols, rows}, and hands the result to
   backend.draw(model). A terminal (DT1) and a native window (DT2) are such backends; so is the fake backend of
   test/display.test.mts. The core, the modes and the Scheme image are the same as in the browser.

   The model is plain data, so a backend in another language can take it as JSON:
     cols, rows, theme ('light' | 'dark'), focused, title
     faces    [{fg, bg, weight, bold, italic, underline, strike, box}], colours as '#rrggbb'; faces[0] is the default
     lines    one entry per row, each a list of segments {x, w, text, f} that cover the row from column 0: text
              takes w cells from column x (a wide character takes two), f indexes faces
     images   optional native image placements {id, x, y, w, h} in cells, over reserved text rows
     drawings optional Scheme picture placements {picture, x, y, w, h} in cells, over reserved text rows
     cursor   {x, y, shape: 'box' | 'bar' | 'hbar' | 'half' | 'hollow', color, fg} or null; the cursor is not
              painted into the cells, so a terminal can use its own cursor (and its shape) there
     ghosts   [{x, y}], the cursors of the windows that do not have the keyboard
     presence [{x, y, label, color}], other writers' cursors (their cells are tinted too)
     windows  [{id, x, y, w, h, selected, buffer, start, lastLine}]: the text and, last in h, the modeline; a header line is above y
   Faces are data here too: FACES gives each class the renderer emits (renderBuffer's runs, Markdown mode
   classes, the modeline and echo parts) a spec in palette tokens, and PALETTE gives the tokens the values of
   index.html in its light and dark themes. A token set with set-face-color! (host.page vars) wins, as it
   does on the page. test/display.test.mts checks both tables against the stylesheets they mirror.

   The pulse after a jump is the pulse face over the line's text (the gutter keeps its own, as on the page) until
   extras.ts clears E.pulse: what the page shows under prefers-reduced-motion, with no fade.

   What a model frame does not show yet: snipe boxes are a cell face (no box), the display text of markdown block
   references (a DOM pass in markdown.ts) shows the reference, and the menubar of a console frame is not drawn. */
(function () {
'use strict';
type DispTheme = 'light' | 'dark';
type DispRGBA = [number, number, number, number];
/* A face spec in palette tokens (the comment above FACES). */
type DispFaceSpec = { fg?: string | string[]; bg?: string | string[]; a?: number; w?: number; i?: number; u?: number | string; s?: number; box?: number; hide?: number; glyph?: string; p?: number; mix?: number };
type DispGlyph = EdGlyph & { end?: number; widget?: EdWidgetView; track?: number };
/* The minibuffer's glyphs: a line break between its lines has no cur. */
type DispEchoGlyph = Omit<EdGlyph, 'cur'> & { cur?: boolean };
/* A text row: each cell's buffer position (-1: none, -p-2: preview at p) and the end of its text.
   Controls have a separate hit map; they are not text and cannot be selected or copied. */
interface DispRow { y: number; pos: Int32Array; end: number; endX: number; widgets?: DispWidgetHit[] }
interface DispWidgetHit { widget: EdWidgetView; from: number; to: number; track?: { x: number; i: number; w: number } }
/* A window's text and modeline, below its header line if it has one, and the buffer/view state its cell-to-position
   map was drawn from. */
interface DispRect {
  win: EdWindow; x: number; y: number; w: number; h: number; header: string;
  b: EdBuffer; version: number; folds?: number; start: number; horizontal?: number;
  restrictionStart?: number; restrictionEnd?: number;
  map: DispRow[]; scroll?: EdDisplayScroll;
}
interface DispDivider { x: number; y: number; h: number }
interface DispImage { value: EdInlineImageView; w: number; h: number }
interface DispPicture { picture: EdDrawingPicture; w: number; h: number }
interface DispLaid {
  line: EdRenderedLine; gl: DispGlyph[]; rows: DispGlyph[][]; images?: DispImage[]; height: number;
  long?: DispLongWrap;
  drawing?: DispPicture;
  tone?: SideDiffTone; gap?: boolean; message?: string;
}
type DispPainter = (g: Grid, y: number) => void;
interface DispEcho { rows: DispPainter[]; cursor: { x: number; row: number } | null }
/* f._layout: what posAt reads. */
interface DispTabHit { from: number; to: number; tab: EdTab }
interface DispLayout { tab: EdTab; root: EdWindowNode; rects: DispRect[]; tabs: DispTabHit[]; echoY: number; cols: number; rows: number; popup?: { x: number; y: number; w: number; h: number } }
type DispMouseEvent = Extract<EdDisplayEvent, { type: 'mouse' }> & { cellX?: number; cancel?: boolean };
type DispHit = EdDisplayHit | { area: 'widget'; window: EdWindow; rect: DispRect; control: DispWidgetHit };
interface DispGesture {
  rect: DispRect; tab: EdTab; root: EdWindowNode; widget: EdWidgetView; line: number;
  x: number; y: number; cols: number; rows: number; ratio?: number;
}
const gestures = new WeakMap<EdFrame, DispGesture>();
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, host = Ed.host;
const { truthy } = L;

/* ---------- the palette and the faces ---------- */
const PALETTE: Record<DispTheme, Record<string, string>> = {
  light: {
    'page': '#efe9dd', 'bg': '#fbf7f0', 'fg': '#000000', 'dim': '#595959', 'rule': '#c4b8ab', 'gutter': '#7f7f7f',
    'menu-bg': '#efe9dd', 'menu-fg': '#3a3a3a', 'ml-bg': '#cab9b2', 'ml-fg': '#000000', 'ml-dim': '#3a3a3a',
    'ml-inactive': '#dfd9cf', 'ml-err': '#7f0000', 'cursor': '#000000', 'cursor-fg': '#fbf7f0', 'region': '#c2bcb5', 'match': '#79a8ff',
    'lazy': '#c0efff', 'paren': '#7fdfcf', 'mismatch': '#ffa0a0', 'bell': '#a60000', 'hl': '#f1d5d0',
    'pulse': '#ffdfa0', 'kw': '#531ab6', 'fn': '#721045', 'st': '#3548cf', 'dc': '#2a5045', 'cm': '#7f0000',
    'co': '#0000b0', 'pa': '#595959', 'ty': '#005f5f', 'bi': '#8f0075', 'pr': '#005e8b', 'rb0': '#0000b0', 'rb1': '#a60000', 'rb2': '#006800', 'rb3': '#884900',
    'rb4': '#721045', 'rb5': '#005e8b', 'avy-bg': '#ffc000', 'avy-fg': '#000000', 's-normal': '#3548cf',
    's-insert': '#006800', 's-visual': '#884900', 's-replace': '#a60000', 's-operator': '#595959',
    's-motion': '#005e8b', 's-emacs': '#531ab6', 's-fg': '#ffffff', 'cursor-normal': '#a60000',
    'cursor-insert': '#006800', 'cursor-emacs': '#005e8b', 'cursor-visual': '#884900', 'cursor-replace': '#a60000',
    'cursor-secondary': '#d5c0e4',
    'snipe': '#ffc000',
  },
  dark: {
    'page': '#0d0e1c', 'bg': '#0d0e1c', 'fg': '#ffffff', 'dim': '#989898', 'rule': '#3d3f5a', 'gutter': '#7e7e7e',
    'menu-bg': '#1d2235', 'menu-fg': '#b8b8b8', 'ml-bg': '#484d67', 'ml-fg': '#ffffff', 'ml-dim': '#cfcfcf',
    'ml-inactive': '#292d48', 'ml-err': '#ffa9bf', 'cursor': '#ff66ff', 'cursor-fg': '#0d0e1c', 'region': '#555a66', 'match': '#7a6100',
    'lazy': '#2266ae', 'paren': '#2266ae', 'mismatch': '#7f1f1f', 'bell': '#ff5f59', 'hl': '#303a6f',
    'pulse': '#5f4f2f', 'kw': '#b6a0ff', 'fn': '#feacd0', 'st': '#79a8ff', 'dc': '#9ac8e0', 'cm': '#ff9f80',
    'co': '#00bcff', 'pa': '#989898', 'ty': '#6ae4b9', 'bi': '#f78fe7', 'pr': '#00d3d0', 'rb0': '#00bcff', 'rb1': '#ff5f59', 'rb2': '#44bc44', 'rb3': '#fec43f',
    'rb4': '#feacd0', 'rb5': '#00d3d0', 'avy-bg': '#d0bc00', 'avy-fg': '#000000', 's-normal': '#79a8ff',
    's-insert': '#44bc44', 's-visual': '#d0bc00', 's-replace': '#ff5f59', 's-operator': '#989898',
    's-motion': '#00d3d0', 's-emacs': '#b6a0ff', 's-fg': '#0d0e1c', 'cursor-normal': '#ff5f59',
    'cursor-insert': '#44bc44', 'cursor-emacs': '#00d3d0', 'cursor-visual': '#d0bc00', 'cursor-replace': '#ff5f59',
    'cursor-secondary': '#644b74',
    'snipe': '#d0bc00',
  },
};
/* A face spec: fg and bg are a token, a list of tokens tried in order (CSS var() fallbacks), '#rrggbb',
   'transparent' (the background shows) or 'rgb(r g b / a)' (blended over what is below); a is the opacity of bg;
   w the font weight; i italic, u underline (a token: in that colour), s strike-through, box an outline in the fg colour; hide: the character
   takes no cell; glyph: shown instead of the character. p orders the layers: 0 the area (echo, modeline,
   current line), 1 the text's own class, 2 the combinations (pa.d3, cand.sel), 3 the highlights, 4 avy, 5 the
   colours of other writers; mix how much of fg is taken, the rest being the background. A key "a.b" applies when a cell has both classes. */
const TAG_BG = 'rgb(127 127 127 / 0.12)';
const FACES: Record<string, DispFaceSpec> = {
  default: { fg: 'fg', bg: 'bg', p: 0 }, cl: { bg: 'hl', p: 0 }, pulse: { bg: 'pulse', p: 0.5 },
  'diff-add': { bg: 'rgb(72 149 81 / 0.25)', p: 0.5 }, 'diff-remove': { bg: 'rgb(201 81 85 / 0.25)', p: 0.5 },
  'diff-change': { bg: 'rgb(166 123 35 / 0.25)', p: 0.5 }, 'diff-gap': { fg: ['dim', '#888888'], bg: 'rgb(136 136 136 / 0.18)', p: 0.5 },
  'diff-word': { bg: 'rgb(181 128 25 / 0.5)', p: 2 },
  kw: { fg: 'kw', w: 500 }, fn: { fg: 'fn', w: 500 }, st: { fg: 'st' }, dc: { fg: 'dc', i: 1 }, cm: { fg: 'cm', i: 1 },
  co: { fg: 'co' }, nu: { fg: 'co' }, qu: { fg: 'co' }, pa: { fg: 'pa' },
  /* the tree-sitter highlighting's own (syntax.ts): types, builtins, properties */
  ty: { fg: 'ty' }, bi: { fg: 'bi' }, pr: { fg: 'pr' },
  'scheme-result': { fg: 'dc' }, 'scheme-error': { fg: 'rb1', w: 600 },
  'pa.d0': { fg: 'rb0', p: 2 }, 'pa.d1': { fg: 'rb1', p: 2 }, 'pa.d2': { fg: 'rb2', p: 2 }, 'pa.d3': { fg: 'rb3', p: 2 }, 'pa.d4': { fg: 'rb4', p: 2 }, 'pa.d5': { fg: 'rb5', p: 2 },
  /* On a highlight the text has the main colour, as in the Modus themes: few of the others can be read there. */
  rg: { fg: 'fg', bg: 'region', p: 3 }, lz: { fg: 'fg', bg: 'lazy', p: 3 }, im: { fg: 'fg', bg: 'match', p: 3 }, pm: { fg: 'fg', bg: 'paren', p: 3 }, px: { fg: 'fg', bg: 'mismatch', p: 3 },
  snipe: { fg: 'fg', bg: 'snipe', a: 0.45, p: 3 },
  'cursor-secondary': { fg: 'fg', bg: 'cursor-secondary', box: 1, p: 4 },
  avy: { bg: 'avy-bg', fg: 'avy-fg', w: 700, p: 4 },
  ln: { fg: 'gutter' }, 'ln.cl': { fg: 'fg', w: 500, bg: 'hl', p: 2 }, rule: { fg: 'rule' },
  'inline-image-note': { fg: 'dim' },
  'inline-ghost': { fg: 'dim' }, 'writing-mark': { u: 'rb1' },
  'header-line': { fg: 'ml-dim', bg: 'ml-inactive', p: 0 },
  modeline: { fg: 'ml-fg', bg: 'ml-bg', p: 0 }, 'modeline.inactive': { fg: 'ml-dim', bg: 'ml-inactive', p: 0.5 },
  'ml-tag': { fg: 's-fg', bg: 's-normal', w: 600 },
  'ml-tag.insert': { bg: 's-insert', p: 2 }, 'ml-tag.visual': { bg: 's-visual', p: 2 }, 'ml-tag.replace': { bg: 's-replace', p: 2 },
  'ml-tag.operator': { bg: 's-operator', p: 2 }, 'ml-tag.motion': { bg: 's-motion', p: 2 }, 'ml-tag.emacs': { bg: 's-emacs', p: 2 },
  'ml-state': { fg: 'ml-dim' }, 'ml-name': { w: 600 }, 'ml-name.inactive': { w: 500, p: 2 }, 'ml-pos': { fg: 'ml-dim' }, 'ml-mode': { fg: 'ml-dim' },
  'ml-extra': { fg: 'ml-err', w: 500 }, 'ml-sync': { fg: 'ml-err', w: 600 }, 'ml-cmd': { fg: 'ml-fg', w: 500 },
  'ml-job': { fg: 'fn', w: 600 }, 'ml-job-label': { fg: 'ml-dim' }, 'job-mark': { fg: 'fn', w: 600 },
  echo: { fg: 'fg', bg: 'bg', p: 0 }, prompt: { fg: 'fn', w: 500 }, cc: { fg: 'dim' }, flash: { fg: 'co' },
  'cand.sel': { bg: 'region', p: 2 }, 'cand-m': { fg: 'co', w: 600 }, ca: { fg: 'dim' }, 'ca.sel': { fg: 'fg', p: 2 }, 'cand-m.sel': { fg: 'fg', p: 2 },
  wkp: { fg: 'dim' }, 'wk-key': { fg: 'kw', w: 600 },
  /* The completion popup has a border and a shadow on the page; in cells it is told apart by its background. */
  corfu: { fg: 'fg', bg: 'menu-bg', p: 0 },
  /* markdown-mode (markdown.ts CSS) */
  'markdown-heading-1': { fg: ['md-heading', 'kw'], w: 700 }, 'markdown-heading-2': { fg: ['md-heading', 'fn'], w: 700 },
  'markdown-heading-3': { fg: ['md-heading', 'st'], w: 600 }, 'markdown-heading-4': { fg: ['md-heading', 'dc'], w: 600 },
  'markdown-heading-5': { fg: ['md-heading', 'dc'], w: 600 }, 'markdown-heading-6': { fg: ['md-heading', 'dc'], w: 600 },
  'markdown-markup': { fg: ['md-markup', 'dim'] }, 'markdown-bold': { w: 700 }, 'markdown-italic': { i: 1 },
  'markdown-bold-italic': { w: 700, i: 1 },
  'markdown-strike': { s: 1, fg: ['md-markup', 'dim'] },
  'markdown-code': { fg: ['md-code', 'st'], bg: ['md-code-bg', TAG_BG] }, 'markdown-code-block': { fg: ['md-code', 'st'], bg: ['md-code-bg', TAG_BG] },
  'markdown-fence': { fg: ['md-markup', 'dim'], bg: ['md-code-bg', TAG_BG] },
  'markdown-link': { fg: ['md-link', 'st'], u: 1 }, 'markdown-wiki-link': { fg: ['md-link', 'st'], u: 1 }, 'markdown-url': { fg: ['md-link', 'st'] },
  'markdown-image': { fg: ['md-image', 'dc'] }, 'markdown-block-ref': { fg: ['md-ref', 'co'] },
  'markdown-block-ref-display': { fg: ['md-ref', 'co'], bg: ['md-ref-bg', 'rgb(127 127 127 / 0.1)'] },
  'markdown-anchor': { fg: ['md-anchor', 'dim'], bg: ['md-tag-bg', TAG_BG] }, 'markdown-tag': { fg: ['md-tag', 'co'], bg: ['md-tag-bg', TAG_BG] },
  'markdown-list': { fg: ['md-list', 'kw'], w: 700 }, 'markdown-checkbox': { fg: ['md-checkbox', 'co'], w: 600 }, 'markdown-checkbox-done': { fg: ['md-markup', 'dim'] },
  'markdown-task-todo': { fg: ['md-task-todo', 'rb1'], w: 700, box: 1 }, 'markdown-task-someday': { fg: ['md-task-todo', 'rb1'], w: 700, box: 1 },
  'markdown-task-later': { fg: ['md-task-todo', 'rb1'], w: 700, box: 1 }, 'markdown-task-other': { fg: ['md-task-todo', 'rb1'], w: 700, box: 1 },
  'markdown-task-next': { fg: ['md-task-next', 'rb2'], w: 700, box: 1 }, 'markdown-task-doing': { fg: ['md-task-next', 'rb2'], w: 700, box: 1 }, 'markdown-task-now': { fg: ['md-task-next', 'rb2'], w: 700, box: 1 },
  'markdown-task-waiting': { fg: ['md-task-waiting', 'rb3'], w: 700, box: 1 }, 'markdown-task-hold': { fg: ['md-task-waiting', 'rb3'], w: 700, box: 1 },
  'markdown-task-done': { fg: ['md-task-done', 'dim'], w: 600, box: 1 }, 'markdown-task-cancelled': { fg: ['md-task-done', 'dim'], w: 600, box: 1 }, 'markdown-task-other-done': { fg: ['md-task-done', 'dim'], w: 600, box: 1 },
  'markdown-task-done-text': { fg: ['md-task-done', 'dim'], s: 1 }, 'markdown-field-key': { fg: ['md-field', 'fn'] },
  'markdown-quote': { i: 1, fg: ['md-quote', 'dim'] }, 'markdown-table': { fg: ['md-table', 'co'] }, 'markdown-table-delimiter': { fg: ['md-markup', 'dim'] },
  'markdown-hr': { fg: ['md-markup', 'rule'] }, 'markdown-front-matter': { fg: ['md-meta', 'dim'] }, 'markdown-hidden': { hide: 1 },
  'fold-ellipsis': { fg: 'dim' },
  /* Dired: Scheme attaches these faces; the page stylesheet below mirrors them. */
  'dired-header': { w: 700, fg: 'fg' }, 'dired-dim': { fg: 'dim' }, 'dired-dir': { fg: 'fn', w: 600 }, 'dired-link': { fg: 'st' },
  'dired-mark': { fg: 'co', w: 700 }, 'dired-marked': { fg: 'co', w: 600 }, 'dired-flag': { fg: 'rb1', w: 700 }, 'dired-flagged': { fg: 'rb1', w: 600 },
  /* The agenda of brain's tasks (brain.ts CSS) */
  'ba-title': { w: 700, fg: 'fn' }, 'ba-head': { w: 700, fg: 'fg' }, 'ba-today': { w: 700, fg: 'kw' }, 'ba-ref': { fg: 'dim' }, 'ba-dim': { fg: 'dim' },
  'ba-label': { fg: 'co' }, 'ba-time': { fg: 'co' }, 'ba-over': { fg: 'rb1', w: 600 }, 'ba-state': { fg: ['rb1'], w: 700 }, 'ba-pri': { fg: 'kw', w: 600 },
  'ba-tags': { fg: 'dim', bg: [TAG_BG] },
  /* A commit message (vc.ts CSS); its comment lines are cm */
  'vc-message-summary': { fg: 'fn', w: 600 }, 'vc-message-warning': { fg: 'rb1', u: 1 },
  /* git's status buffer (vc-git.ts CSS) */
  'git-section': { fg: 'fn', w: 700 }, 'git-dim': { fg: 'dim' }, 'git-branch': { fg: 'st', w: 600 }, 'git-remote': { fg: 'rb2', w: 600 },
  /* An agent's session in views of its own (agent-tree.ts CSS) */
  'session-kind': { fg: 'dc', w: 600 }, 'session-tag': { bg: TAG_BG }, 'session-you': { fg: 'kw', w: 700 }, 'session-tool': { fg: 'fn' }, 'session-path': { fg: 'st' },
  'session-dim': { fg: 'dim' }, 'session-out': { fg: 'dim' }, 'session-bad': { fg: 'rb1', w: 600 }, 'session-good': { fg: 'rb2' }, 'session-warn': { fg: 'rb3', w: 600 }, 'session-helper': { fg: 'co', w: 600 },
  'session-fork': { fg: 'co', w: 700 }, 'session-agent': { fg: 'fg' }, 'session-bar-1': { fg: 'kw' }, 'session-bar-2': { fg: 'rb2' }, 'session-bar-3': { fg: 'fn' }, 'session-bar-4': { fg: 'dc' }, 'session-bar-5': { fg: 'st' },
  'git-hash': { fg: 'dim' }, 'git-hunk': { fg: 'dc', w: 600 }, 'git-added': { fg: 'rb2' }, 'git-removed': { fg: 'rb1' },
};
Ed.host.page.addStyle('session-css', `
.text .session-kind { color: var(--dc); font-weight: 600; }
.text .session-tag { background: ${TAG_BG}; }
.text .session-you { color: var(--kw); font-weight: 700; }
.text .session-tool { color: var(--fn); }
.text .session-path { color: var(--st); }
.text .session-dim, .text .session-out { color: var(--dim); }
.text .session-bad { color: var(--rb1); font-weight: 600; }
.text .session-good { color: var(--rb2); }
.text .session-warn { color: var(--rb3); font-weight: 600; }
.text .session-helper { color: var(--co); font-weight: 600; }
.text .session-agent { color: var(--fg); }
.text .session-fork { color: var(--co); font-weight: 700; }
.text .session-bar-1 { color: var(--kw); }
.text .session-bar-2 { color: var(--rb2); }
.text .session-bar-3 { color: var(--fn); }
.text .session-bar-4 { color: var(--dc); }
.text .session-bar-5 { color: var(--st); }
`);
/* The faces of moving signs (motion.ts), of rising strength: motion-HUE-1 and -2 fade into the background, -3 to -5 can be
   read as text (test/display.test.mts). */
const MOTION: string[] = [];
for (const [hue, fg] of Object.entries({ ink: 'fg', think: 'co', run: 'kw', ask: 'rb3', fail: 'rb1', done: 'rb2', sea: 'st' })) [16, 45, 88, 94, 100].forEach((share, i) => {
  const name = `motion-${hue}-${i + 1}`;
  FACES[name] = { fg: ['ed-' + fg, fg], mix: share / 100 };
  MOTION.push(`.text .ln .${name} { color: color-mix(in srgb, var(--ed-${fg}, var(--${fg})) ${share}%, var(--ed-bg, var(--bg))); }`);
});
Ed.host.page.addStyle('motion-css', MOTION.join('\n'));
Ed.host.page.addStyle('dired-css', `
.text .dired-header { font-weight: 700; color: var(--fg); }
.text .dired-dim { color: var(--dim); }
.text .dired-dir { color: var(--fn); font-weight: 600; }
.text .dired-link { color: var(--st); }
.text .dired-mark { color: var(--co); font-weight: 700; }
.text .dired-marked { color: var(--co); font-weight: 600; }
.text .dired-flag { color: var(--rb1); font-weight: 700; }
.text .dired-flagged { color: var(--rb1); font-weight: 600; }
`);
/* These faces belong only to the cell representation, not the page's stylesheets. */
const CONTROL_FACES: Record<string, DispFaceSpec> = {
  'inline-widget': { fg: 'fg', bg: 'ml-inactive', w: 600 },
  'inline-widget-active': { fg: 'fg', bg: 'match', w: 600 },
  'picture-note': { fg: 'dim', i: 1 },
};
const NAMED: Record<string, string> = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00', cyan: '#00ffff', magenta: '#ff00ff',
  gray: '#808080', grey: '#808080', orange: '#ffa500', purple: '#800080', pink: '#ffc0cb', brown: '#a52a2a' };
const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
/* A colour as [r, g, b, a], or null: '#rgb', '#rrggbb', 'rgb(r g b / a)', 'rgb(r, g, b)', 'rgba(...)', 'hsl(h s% l%)', a few names. */
function parseColor(s: string | undefined): DispRGBA | null {
  s = String(s).trim().toLowerCase();
  if (NAMED[s]) s = NAMED[s];
  let m = /^#([0-9a-f]{3})$/.exec(s);
  if (m) return [...m[1]].map(c => parseInt(c + c, 16)).concat(1) as DispRGBA;
  m = /^#([0-9a-f]{6})$/.exec(s);
  if (m) return [0, 2, 4].map(i => parseInt(m![1].slice(i, i + 2), 16)).concat(1) as DispRGBA;
  const alpha = (v: string | undefined) => v === undefined ? 1 : v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v);
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[/,]\s*([\d.]+%?)\s*)?\)$/.exec(s);
  if (m) return [+m[1], +m[2], +m[3], alpha(m[4])];
  /* hsl(h s% l%), as sync.ts gives each writer (writerColor) */
  m = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%\s*(?:[/,]\s*([\d.]+%?)\s*)?\)$/.exec(s);
  if (m) {
    const h = (+m[1] % 360) / 360, sat = +m[2] / 100, l = +m[3] / 100;
    const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat, p = 2 * l - q;
    const ch = (t: number) => { t = (t + 1) % 1; return 255 * (t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p); };
    return [ch(h + 1 / 3), ch(h), ch(h - 1 / 3), alpha(m[4])];
  }
  return null;
}
const toHex = (c: DispRGBA) => '#' + hex2(c[0]) + hex2(c[1]) + hex2(c[2]);
/* Cache the concrete CSS value, not its token: a host override can change or disappear
   between draws, including the first token of a fallback chain. Keep transient writer
   colours bounded. parseColor itself still returns a caller-owned array. */
interface DispColor { rgba: DispRGBA; hex: string }
const colors = new Map<string, DispColor | null>();
function colorValue(value: string) {
  const hit = colors.get(value);
  if (hit !== undefined) return hit;
  const rgba = parseColor(value), result = rgba && { rgba, hex: toHex(rgba) };
  if (colors.size >= 256) colors.clear();
  colors.set(value, result);
  return result;
}
/* The value of one token in THEME: a set-face-color! override (a page variable), else the palette's. */
function tokenColor(tok: string, theme: DispTheme): DispColor | 'transparent' | null {
  if (tok === 'transparent') return 'transparent';
  if (tok[0] === '#' || tok.startsWith('rgb')) return colorValue(tok);
  const o = host.page.getVar(tok);
  if (o) { const c = colorValue(o); if (c) return c; }
  const v = PALETTE[theme][tok];
  return v ? colorValue(v) : null;
}
function chainColor(chain: string | string[], theme: DispTheme) {
  if (typeof chain === 'string') return tokenColor(chain, theme);
  for (const t of chain) { const c = tokenColor(t, theme); if (c) return c; }
  return null;
}
const over = (top: DispRGBA, a: number, under: DispRGBA) => '#' + [0, 1, 2].map(i => hex2(top[i] * a + under[i] * (1 - a))).join('');
/* Resolve each CSS rule's tokens once per draw. Several combinations (current line,
   selection, modeline, etc.) use the same rule with different lower layers. */
interface DispLayer { spec: DispFaceSpec; fg?: DispColor | 'transparent' | null; bg?: DispColor | 'transparent' | null }
function faceLayers(key: string, theme: DispTheme, rules?: Map<DispFaceSpec, DispLayer>) {
  const cls = key.split(' ').filter(Boolean), layers: DispLayer[] = [];
  const add = (spec: DispFaceSpec) => {
    let rule = rules?.get(spec);
    if (!rule) {
      rule = { spec, fg: spec.fg ? chainColor(spec.fg, theme) : null, bg: spec.bg ? chainColor(spec.bg, theme) : null };
      rules?.set(spec, rule);
    }
    layers.push(rule);
  };
  for (const c of cls) {
    const e = FACES[c] ?? CONTROL_FACES[c];
    if (e) add(e);
    else if (c.startsWith('bg=')) add({ bg: c.slice(3), p: 5 });
    else if (c.startsWith('tint=')) add({ bg: c.slice(5), a: 0.3, p: 5 });
  }
  for (const c of cls) for (const d of cls) if (c !== d) { const e = FACES[c + '.' + d]; if (e) add(e); }
  return layers.sort((x, y) => (x.spec.p ?? 1) - (y.spec.p ?? 1));
}
/* The face of a cell whose classes are KEY (space-separated), in THEME, as concrete colours. */
function resolveFace(key: string, theme: DispTheme, rules?: Map<DispFaceSpec, DispLayer>): EdFace {
  const pal = PALETTE[theme];
  let fg = colorValue(pal.fg)!.hex, bg = colorValue(pal.bg)!.hex, fgT = false;
  const out: Omit<EdFace, 'fg' | 'bg' | 'bold' | 'weight'> & { weight: number } = { weight: 400, italic: false, underline: false, strike: false, box: false };
  for (const { spec: e, bg: back, fg: front } of faceLayers(key, theme, rules)) {
    if (back && back !== 'transparent') {
      const alpha = (e.a ?? 1) * back.rgba[3];
      bg = alpha === 1 ? back.hex : over(back.rgba, alpha, colorValue(bg)!.rgba);
    }
    if (front === 'transparent') fgT = true; else if (front) { fg = front.hex; fgT = false; out.plain = undefined; }
    if (e.mix && front && front !== 'transparent') { fg = over(front.rgba, e.mix, colorValue(bg)!.rgba); out.plain = e.mix < 0.5 ? '#7f7f7f' : front.hex; }
    if (e.w) out.weight = e.w;
    if (e.i) out.italic = true;
    if (e.u) { out.underline = true; out.underlineColor = typeof e.u === 'string' ? colorValue(pal[e.u])!.hex : undefined; }
    if (e.s) out.strike = true;
    if (e.box) out.box = true;
  }
  return { fg: fgT ? bg : fg, bg, ...out, bold: out.weight >= 600 };
}
/* The spec of the hiding and glyph classes of a cell or null. */
const specials = new Map<string, DispFaceSpec | null>();
function special(cls: string) {
  let r = specials.get(cls);
  if (r !== undefined) return r;
  r = null;
  for (const c of cls.split(' ')) { const e = FACES[c]; if (e && (e.hide || e.glyph)) r = e; }
  specials.set(cls, r);
  return r;
}

/* ---------- character cells ---------- */
const WIDE = [[0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd]];
const ZERO = /^[\p{Mn}\p{Me}​-‏⁠︀-️]$/u, EMOJI = /^\p{Emoji_Presentation}$/u;
const widths = new Map<number, number>();
/* The cells code point CP takes: 0 (combining marks, joiners, variation selectors), 2 (East Asian wide and
   full-width, emoji presentation) or 1. Tabs and control characters are the caller's (tab stops, ^X). */
function charWidth(cp: number) {
  if (cp < 0x300) return 1;
  let w = widths.get(cp);
  if (w !== undefined) return w;
  const ch = String.fromCodePoint(cp);
  w = ZERO.test(ch) ? 0 : EMOJI.test(ch) || WIDE.some(([a, z]) => cp >= a && cp <= z) ? 2 : 1;
  widths.set(cp, w);
  return w;
}
function strWidth(s: string) { let n = 0; for (const ch of s) n += charWidth(ch.codePointAt(0)!); return n; }
/* The first MOST units of S, no half of a surrogate pair at the cut. */
const cut = (s: string, most: number) => s.slice(0, most).replace(/[\uD800-\uDBFF]$/, '');
/* S at most COLS cells wide, cut with an ellipsis. */
function clip(s: string, cols: number) {
  let width = 0, at = 0, keep = 0;
  for (const ch of s) {
    width += charWidth(ch.codePointAt(0)!);
    if (width > cols) return s.slice(0, keep) + '…';
    at += ch.length;
    if (width < cols) keep = at;
  }
  return s;
}

/* Text which a terminal may draw in fewer cells than are counted here: flags, emoji joined to one or with a skin
   tone, emoji shown as text, and Hangul in separate letters. */
const NARROWER = /[\u1160-\u11ff\u200d\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]|(?!\p{Emoji_Presentation})[\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}]/u;

/* A grid of cells: CH holds each cell's text ('' in the right half of a wide character), FC its classes. */
class Grid {
  declare cols: number;
  declare rows: number;
  declare ch: string[][];
  declare fc: string[][];
  constructor(cols: number, rows: number) {
    this.cols = cols; this.rows = rows; this.ch = []; this.fc = [];
    for (let y = 0; y < rows; y++) { this.ch.push(new Array(cols).fill(' ')); this.fc.push(new Array(cols).fill('default')); }
  }
  /* Write T (W cells) at X, Y with classes K; returns the next column. A cell out of bounds is skipped, and a wide
     character cut by the edge LIM becomes a space. */
  put(x: number, y: number, t: string, w: number, k: string, lim = this.cols) {
    if (y < 0 || y >= this.rows) return x + w;
    if (w === 0) {
      if (x > 0 && x <= lim) {
        const row = this.ch[y], last = row[x - 1] === '' ? x - 2 : x - 1;
        if (last >= 0) row[last] += t;
      }
      return x;
    }
    if (x < 0 || x + w > lim) { this.fill(x, y, Math.min(w, lim - x), k); return x + w; }
    this.fill(x, y, w, k);
    this.ch[y][x] = t; this.ch[y].fill('', x + 1, x + w);
    return x + w;
  }
  /* A tab or a wide character which starts before X and goes on past it becomes spaces. */
  split(x: number, y: number) {
    const row = this.ch[y];
    if (row[x] !== '') return;
    let a = x, z = x;
    while (a > 0 && row[a] === '') a--;
    while (z < this.cols && row[z] === '') z++;
    row.fill(' ', a, z);
  }
  /* Write S from X, Y on. A tab is one blank here: only buffer text has tab stops. */
  text(x: number, y: number, s: string, k: string, lim = this.cols) { for (const ch of s) { if (x >= lim) break; x = this.put(x, y, ch === '\t' ? ' ' : ch, charWidth(ch.codePointAt(0)!), k, lim); } return x; }
  fill(x: number, y: number, n: number, k: string) {
    const a = Math.max(0, x), z = Math.min(this.cols, x + n);
    if (y < 0 || y >= this.rows || a >= z) return;
    this.split(a, y); this.split(z, y);
    this.ch[y].fill(' ', a, z); this.fc[y].fill(k, a, z);
  }
  addClass(x: number, y: number, c: string) { if (y >= 0 && y < this.rows && x >= 0 && x < this.cols) this.fc[y][x] += ' ' + c; }
  /* Row Y as segments {x, w, text, f}: runs of equal classes, F from FACE (classes -> face index). Without CUTS
     (a terminal) a NARROWER character ends its segment, so that the encoder places what follows. */
  segments(y: number, face: (k: string) => number, cuts?: ReadonlySet<number>) {
    const row = this.ch[y], fr = this.fc[y], out: EdSegment[] = [];
    let x = 0;
    while (x < this.cols) {
      const k = fr[x];
      let e = x + 1;
      if (cuts) {
        while (e < this.cols && (row[e] === '' || (fr[e] === k && !cuts.has(e)))) e++;
      } else {
        for (let lead = row[x]; e < this.cols; e++) if (row[e] !== '') {
          if (fr[e] !== k || lead > '~' && NARROWER.test(lead)) break;
          lead = row[e];
        }
      }
      out.push({ x, w: e - x, text: Ed.drawn(row.slice(x, e).join('')), f: face(k) });
      x = e;
    }
    return out;
  }
}

/* The glyphs of one rendered line (renderBuffer with runs): {t, w, p, k, cur} each, where T is what is shown, W
   its cells, P its offset in the line, K its classes. A tab reaches the next stop of 8, a control character shows
   as ^X and hidden markup takes no cell. The backend draws the primary point itself; secondary points
   keep their grid face without taking over viewport tracking or popup placement. */
const glyphCache = new WeakMap<EdRun[], DispGlyph[]>();   // a line's runs (renderBuffer reuses them for an unchanged line) -> its glyphs
function glyphsOf(line: EdRenderedLine) {
  const hit = glyphCache.get(line.runs!);
  if (hit) return hit;
  const out = glyphsOf1(line);
  glyphCache.set(line.runs!, out);
  return out;
}
function glyphsOf1(line: EdRenderedLine, preview?: { text: string; lines: DispGlyph[][] },
                   controls?: readonly EdWidgetView[], f?: EdFrame, drag?: DispGesture) {
  const text = line.text!;
  let out: DispGlyph[] = [];
  let col = 0, pos = 0;
  const push = (t: string, w: number, p: number, k: string, cur: boolean, end?: number) => { out.push({ t, w, p, k, cur, end }); col += w; };
  let wi = 0, widget = controls?.[0];
  const widgetsThrough = controls?.length ? (p: number) => {
    while (widget && widget.end <= p) {
      // Tabs in the real suffix use its new visual column, including the inlay.
      col += appendWidget(out, widget, widget.end - line.o, f, drag);
      widget = controls?.[++wi];
    }
  } : undefined;
  for (const r of line.runs!) {
    if (widget && widget.end <= line.o + r.s) widgetsThrough!(line.o + r.s);
    const isCur = r.k === 'cur';
    const isPoint = isCur || r.k === 'secondary';
    const k = isCur ? r.cls.split(' ').filter(c => c && !CURSOR_CLS.has(c)).join(' ') : r.cls;
    if (r.k === 'eol' || r.k === 'ell' || r.k === 'virtual') { for (const ch of r.t!) push(ch, charWidth(ch.codePointAt(0)!), r.s, k, false); continue; }
    if (isCur && preview) {
      let cur = true;
      for (const ch of preview.text) {
        const cp = ch.codePointAt(0)!;
        if (cp === 10) {
          if (cur) push(' ', 1, r.s, 'inline-ghost', true);
          preview.lines.push(out); out = []; col = 0; cur = false;
          continue;
        }
        let t = ch, w = charWidth(cp);
        if (cp === 9) { w = 8 - (col % 8); t = ' '.repeat(w); }
        else if (cp < 0x20 || cp === 0x7f) { t = '^' + String.fromCharCode(cp ^ 0x40); w = 2; }
        if (!w) {
          const previous = out[out.length - 1];
          if (previous?.k === 'inline-ghost') { previous.t += t; continue; }
          t = '◌' + t; w = 1;
        }
        push(t, w, r.s, 'inline-ghost', cur); cur = false;
      }
      if (r.e === r.s) continue; // the preview already supplies the cursor's end-of-line glyph
    }
    if (isPoint && r.e === r.s) { push(' ', 1, r.s, k, isCur); continue; }
    if (r.k === 'avy') {
      const source = text.slice(r.s, r.e), cp = source.codePointAt(0);
      const width = cp === 9 ? 8 - col % 8 : cp !== undefined && (cp < 32 || cp === 127) ? 2 : Math.max(1, strWidth(source));
      push(r.t! + ' '.repeat(Math.max(0, width - strWidth(r.t!))), width, r.s, k, false, r.e);
      pos = Math.max(pos, r.e); continue;
    }
    const sp = special(k);
    for (let i = Math.max(r.s, pos); i < r.e;) {
      if (widget && widget.end <= line.o + i) widgetsThrough!(line.o + i);
      const cp = text.codePointAt(i)!, n = cp > 0xffff ? 2 : 1;
      let t: string, w: number;
      if (cp === 9) { w = 8 - (col % 8); t = ' '.repeat(w); }
      else if (cp < 0x20 || cp === 0x7f) { t = '^' + String.fromCharCode(cp ^ 0x40); w = 2; }
      else { t = String.fromCodePoint(cp); w = charWidth(cp); }
      if (sp && !isCur) { if (sp.hide && !isPoint) { t = ''; w = 0; } else if (sp.glyph) { t = sp.glyph; w = charWidth(sp.glyph.codePointAt(0)!); } }
      const previous = w === 0 && t ? out[out.length - 1] : undefined;
      if (previous?.widget) push('◌' + t, 1, i, k, isCur && !preview, i + n);
      else if (previous && !isCur) { previous.t += t; previous.end = i + n; }
      else push(t || '', w, i, k, isCur && !preview, i + n);
      i += n; pos = i;
    }
  }
  if (widget) widgetsThrough!(line.o + text.length);
  if (!preview && /[^\x00-\x7f]/.test(text)) joinGraphemeCells(out, text);
  return out;
}

let cellSegmenter: Intl.Segmenter | undefined;
function joinGraphemeCells(cells: DispGlyph[], text: string) {
  const segments = (cellSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })).segment(text)[Symbol.iterator]();
  let segment = segments.next().value, write = 0;
  for (const cell of cells) {
    if (cell.end !== undefined && !cell.widget) {
      while (segment && cell.p >= segment.index + segment.segment.length) segment = segments.next().value;
      const previous = cells[write - 1];
      if (segment && previous?.p === segment.index && cell.p > segment.index && previous.end === cell.p) {
        previous.t += cell.t;
        previous.w += cell.w;
        previous.end = cell.end;
        continue;
      }
    }
    cells[write++] = cell;
  }
  cells.length = write;
}
const SLIDER_CELLS = 10;
function appendWidget(out: DispGlyph[], widget: EdWidgetView, p: number, f?: EdFrame, drag?: DispGesture) {
  const selected = drag?.widget === widget || (f && globalThis.EdWidgets.selected(f, widget));
  const k = selected ? 'inline-widget-active' : 'inline-widget';
  let width = 0;
  const add = (t: string, w: number, track?: number) => { out.push({ t, w, p, k, cur: false, widget, track }); width += w; };
  add('[', 1);
  if (widget.kind === 'slider') {
    const ratio = (drag?.widget === widget ? drag.ratio : undefined) ?? widget.ratio ?? 0;
    const thumb = Math.round(ratio * (SLIDER_CELLS - 1));
    for (let i = 0; i < SLIDER_CELLS; i++) add(i === thumb ? '●' : i < thumb ? '━' : '─', 1, i);
    add(' ', 1);
  }
  for (const ch of widget.text) {
    const cp = ch.codePointAt(0)!, w = charWidth(cp);
    if (!w) out[out.length - 1].t += ch;
    else add(cp < 32 || cp >= 127 && cp <= 159 ? ' ' : ch, w);
  }
  add(']', 1);
  return width;
}
const CURSOR_CLS = new Set(['cur', 'bar', 'hbar', 'half', 'ghost']);
/* The next row starts after the last fitting single space, except when
   that would only preserve the leading space. Used by the motion index too. */
function wrapBreak(first: number, overflow: number, lastSpace: number) {
  return lastSpace > first ? lastSpace + 1 : Math.max(first + 1, overflow);
}
function wrap<G extends EdGlyph>(g: G[], cols: number, nowrap?: boolean) {
  if (nowrap || !g.length) return [g];
  const rows: G[][] = [];
  for (let first = 0; first < g.length;) {
    let end = first, w = 0, space = -1;
    for (; end < g.length; end++) {
      const x = g[end];
      if (end > first && w + x.w > cols) break;
      if (x.t === ' ') space = end;
      w += x.w;
    }
    if (first === 0 && end === g.length) return [g];
    if (end < g.length) end = wrapBreak(first, end, space);
    rows.push(g.slice(first, end));
    first = end;
  }
  return rows;
}

/* How many rows of the wrapped line which starts window W are above the window's first row. */
function hiddenRows(w: EdWindow, first: Pick<DispLaid, 'line' | 'long' | 'rows'> | undefined) {
  const anchor = w._wrapStart;
  if (!first || anchor?.line !== w.start || anchor.version !== w.buffer.ver) return 0;
  const gap = anchor.gap - first.line.o;
  return first.long?.at(gap) ?? lastAtMost(first.rows.length, i => first.rows[i][0]?.p ?? 0, gap);
}

/* A long line of printable ASCII doesn't need one glyph object per character: every cell is one
   character, so the breaks follow from the text alone. Glyphs are made for the rows we paint. */
type DispLongWrap = { count: number; cursor: number; at(p: number): number; row(i: number): DispGlyph[] };
function lastAtMost(count: number, value: (i: number) => number, p: number) {
  let a = 0, z = count - 1;
  while (a < z) { const m = (a + z + 1) >>> 1; if (value(m) <= p) a = m; else z = m - 1; }
  return a;
}
function longWrap(line: EdRenderedLine, cols: number): DispLongWrap | undefined {
  const text = line.text!, runs = line.runs!;
  if (text.length < 4096 || /[^ -~]/.test(text)) return;
  for (const r of runs) if (r.k && r.k !== 'cur' && r.k !== 'secondary' || special(r.cls)) return;
  // A cursor after the last character takes a cell of its own.
  const length = text.length + Number(runs.at(-1)?.s === text.length), width = Math.max(1, cols), starts = [0];
  for (let first = 0; first + width < length;) {
    const space = text.slice(first, first + width).lastIndexOf(' ');
    starts.push(first = wrapBreak(first, first + width, first + space));
  }
  const at = (p: number) => lastAtMost(starts.length, i => starts[i], p);
  const point = runs.find(r => r.k === 'cur');
  return {
    count: starts.length, cursor: point ? at(point.s) : -1, at,
    row(i) {
      const start = starts[i], end = starts[i + 1] ?? length, out: DispGlyph[] = [];
      for (let n = lastAtMost(runs.length, j => runs[j].s, start); n < runs.length && runs[n].s < end; n++) {
        const r = runs[n], cur = r.k === 'cur';
        const k = cur ? r.cls.split(' ').filter(c => c && !CURSOR_CLS.has(c)).join(' ') : r.cls;
        if (r.s === r.e) out.push({ t: ' ', w: 1, p: r.s, k, cur });
        for (let p = Math.max(start, r.s); p < Math.min(end, r.e); p++)
          out.push({ t: text[p], w: 1, p, k, cur, end: p + 1 });
      }
      return out;
    },
  };
}

/* Rebuild only the point line, bypassing the glyph cache. Hard preview breaks make additional
   visual rows of that line; the real suffix and its tab stops continue on the last one. */
function previewRows(line: EdRenderedLine, text: string, cols: number, nowrap: boolean,
                     controls?: readonly EdWidgetView[], f?: EdFrame, drag?: DispGesture): DispGlyph[][] {
  const lines: DispGlyph[][] = [];
  const tail = glyphsOf1(line, { text, lines }, controls, f, drag);
  lines.push(tail);
  return nowrap ? lines : lines.flatMap(gl => wrap(gl, cols));
}

/* ---------- laying out a frame ---------- */
let tabSegmenter: Intl.Segmenter | undefined;
/* Measure only the part of a label that could fit on the strip. The width includes the number, padding,
   the modified marker when present, and a cell between tabs. */
function tabWidth(label: string, number: string, modified: boolean, limit: number, graphemes: Intl.Segmenter) {
  let w = number.length + 5 + Number(modified);
  if (w <= limit) for (const { segment } of graphemes.segment(label)) {
    w += strWidth(segment);
    if (w > limit) break;
  }
  return w;
}
function drawTabStrip(g: Grid, items: EdTabItem[]) {
  // The native startup snapshot must not capture the segmenter's ICU iterator.
  const graphemes = tabSegmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const hits: DispTabHit[] = [], widths: number[] = [];
  g.fill(0, 0, g.cols, 'corfu');
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i], w = tabWidth(item.label, String(i + 1), item.modified, g.cols - total, graphemes);
    if (total + w > g.cols) break;
    widths.push(w); total += w;
  }
  // On overflow, show a slice around the selected tab and give long names only their share of the row.
  const crowded = widths.length < items.length;
  const count = crowded ? Math.min(items.length, Math.max(1, Math.floor(g.cols / 10))) : items.length;
  const selected = crowded ? items.findIndex(item => item.selected) : 0;
  const first = Math.max(0, Math.min(selected - Math.floor(count / 2), items.length - count)), last = first + count;
  for (let i = first, x = 0; i < last; i++) {
    const item = items[i], number = String(i + 1);
    const room = Math.floor((g.cols - x) / (last - i));
    const w = crowded ? Math.min(widths[i] ?? tabWidth(item.label, number, item.modified, room, graphemes), room) : widths[i];
    const inset = w >= 7 ? 1 : 0, end = x + w - inset, limit = end - inset - Number(item.modified);
    const k = item.selected ? 'modeline ml-name' : 'modeline inactive';
    g.fill(x, 0, end - x, k);
    let labelX = g.text(x + inset, 0, number + ': ', k, limit);
    // Keep the grid's usual code-point widths, but admit or reject a whole grapheme at once.
    let lastLabelX = -1;
    for (const { segment } of graphemes.segment(item.label)) {
      const cells = strWidth(segment);
      if (labelX + cells > limit) break;
      if (cells) { lastLabelX = labelX; labelX = g.put(labelX, 0, segment, cells, k, limit); }
      else if (lastLabelX >= 0) g.ch[0][lastLabelX] += segment;
    }
    if (item.modified) g.put(limit, 0, '*', 1, k);
    hits.push({ from: x, to: end, tab: item.tab });
    x += w;
  }
  return hits;
}
function windowRect(win: EdWindow, x: number, y: number, w: number, h: number): DispRect {
  win.previewLayout?.(w);
  const b = win.buffer, header = h > 2 ? Ed.headerLine(win) : '', top = Number(!!header);
  return { win, x, y: y + top, w, h: h - top, header, b, version: b.ver, folds: b._foldVer, start: win.start, horizontal: win._hs,
    restrictionStart: b.restriction?.s, restrictionEnd: b.restriction?.e, map: [] };
}
/* The cells NODE needs in direction DIR: a column, or a text row and a modeline, for each window, and the dividers. */
function least(node: EdPaneTree, dir: 'h' | 'v'): number {
  const split = node instanceof Ed.Split ? node : Array.isArray(node) && node.length === 2 ? { dir: node[0], children: node[1] as EdPaneTree[] } : null;
  if (!split) return dir === 'h' ? 1 : 2;
  const each = split.children.map(child => least(child, dir));
  return split.dir === dir ? each.reduce((a, b) => a + b, dir === 'h' ? each.length - 1 : 0) : Math.max(...each);
}
/* Whether layout can draw every window of TREE: shares gives each what it needs if there is enough for all. */
const fits = (tree: EdPaneTree, cols: number, rows: number) => least(tree, 'h') <= cols && least(tree, 'v') <= rows;
/* The cells each child of SPLIT gets of ROOM: equal shares, or in proportion to the sizes a resize left. Then a
   child that would get less than it needs takes the rest from the roomiest. */
function shares(split: EdSplit, room: number): number[] {
  const n = split.children.length, { sizes } = split, total = sizes?.reduce((a, b) => a + b, 0) ?? 0;
  let sum = 0, edge = 0;
  const out = !sizes ? split.children.map((_, i) => Math.floor(room * (i + 1) / n) - Math.floor(room * i / n)) : sizes.map(size => {
    sum += size;
    const next = Math.round(room * sum / total), cells = next - edge;
    edge = next;
    return cells;
  });
  const need = split.children.map(child => least(child, split.dir));
  for (let i = 0; i < n; i++) while (out[i] < need[i]) {
    const spare = out.map((cells, k) => cells - need[k]), most = Math.max(...spare);
    if (most <= 0) return out;
    const take = Math.min(most, need[i] - out[i]);
    out[spare.indexOf(most)] -= take; out[i] += take;
  }
  return out;
}
/* Siblings share the room (shares); side-by-side windows have a one-cell divider. If a split would leave a
   pane without either text or a modeline, the caller discards this layout and draws just the selected pane. */
function layout(node: EdWindowNode, x: number, y: number, w: number, h: number,
                placeWindow: (win: EdWindow, x: number, y: number, w: number, h: number) => void, divs?: DispDivider[]): boolean {
  if (w < 1 || h < 2) return false;
  if (node instanceof Ed.Window) { placeWindow(node, x, y, w, h); return true; }
  const n = node.children.length;
  if (node.dir === 'h') {
    const avail = w - n + 1;
    if (avail < n) return false;
    const widths = shares(node, avail);
    let cx = x;
    for (let i = 0; i < n; i++) {
      const cw = widths[i];
      if (i) { divs?.push({ x: cx, y, h }); cx++; }
      if (!layout(node.children[i], cx, y, cw, h, placeWindow, divs)) return false;
      cx += cw;
    }
  } else {
    if (h < 2 * n) return false;
    const heights = shares(node, h);
    let cy = y;
    for (let i = 0; i < n; i++) {
      const ch = heights[i];
      if (!layout(node.children[i], x, cy, w, ch, placeWindow, divs)) return false;
      cy += ch;
    }
  }
  return true;
}
/* Where each window of the selected frame is, preview aside: in pixels on a page, else in cells. Windows that do not
   fit the frame, or have no surface at all, are placed on an ample one, so that they can still be told apart. */
function windowRects(): EdWindowRect[] {
  const f = E.frame, out: EdWindowRect[] = [];
  if (f?.root) {
    Ed.ensureWindowDom(); // a split or a resize may not be drawn yet
    if (f.preview) Ed.scheduleRender();
    for (const win of Ed.windowList()) {
      const { left, top, right, bottom } = win.el!.getBoundingClientRect();
      out.push({ win, left, top, right, bottom });
    }
    return out;
  }
  const place = (win: EdWindow, x: number, y: number, w: number, h: number) => { out.push({ win, left: x, top: y, right: x + w, bottom: y + h }); };
  const drawn = f?._layout as DispLayout | undefined, size = f?.backend?.size() ?? { cols: 80, rows: 25 };
  const top = drawn?.tabs.length ? 1 : 0;
  const echo = drawn ? echoRows(Ed.windowState(E.sel!).look, size.cols, mostEchoRows(size.rows, top)).rows.length : 1; // a question may have ended since
  if (!layout(E.root!, 0, top, size.cols, size.rows - top - echo, place)) {
    out.length = 0;
    layout(E.root!, 0, 0, 1 << 20, 1 << 20, place);
  }
  return out;
}
/* The sizes that give W DELTA more columns (DIR h) or rows (v), or fewer, or null if there is nothing to give (on a
   hidden page nothing has a size): its nearest neighbours in that direction pay first, the later ones before the
   earlier, down to what they need; what W gives up goes to one neighbour. */
function resized(w: EdWindow, dir: 'h' | 'v', delta: number) {
  let node: EdWindowNode = w;
  while (node.parent && node.parent.dir !== dir) node = node.parent;
  const split = node.parent;
  if (!split) return L.signal('user-error', dir === 'h' ? 'No window beside this one' : 'No window above or below this one');
  const rects = new Map(windowRects().map(r => [r.win, r])), kids = split.children, at = kids.indexOf(node);
  const page = E.frame?.root && split.el?.getBoundingClientRect(), weights = split.sizes ?? kids.map(() => 1), all = weights.reduce((a, b) => a + b, 0);
  const m = w.view && Ed.metrics(w), unit = m ? (dir === 'h' ? m.ch : m.lh) * Ed.frameScale(E.frame!) : 1;
  const sizes = kids.map((kid, i) => {
    if (page) return (dir === 'h' ? page.width : page.height) * weights[i] / all; // measured parts would count the dividers
    const panes = Ed.leaves(kid).map(win => rects.get(win)!);
    return dir === 'h' ? Math.max(...panes.map(r => r.right)) - Math.min(...panes.map(r => r.left))
      : Math.max(...panes.map(r => r.bottom)) - Math.min(...panes.map(r => r.top));
  });
  const spare = kids.map((kid, i) => Math.max(0, sizes[i] - least(kid, dir) * unit));
  const others = [...kids.keys()].filter(i => i > at).concat([...kids.keys()].filter(i => i < at).reverse());
  const before = sizes[at];
  let want = delta * unit;
  if (want < 0) {
    want = Math.min(-want, spare[at]);
    sizes[at] -= want; sizes[others[0]] += want;
  } else for (const i of others) {
    const take = Math.min(want, spare[i]);
    sizes[i] -= take; sizes[at] += take; want -= take;
  }
  return Math.abs(sizes[at] - before) >= 0.5 ? { split, sizes } : null; // half a pixel is rounding
}
let lastResize: { command: typeof E.thisCommand; step: EdWinConfig | undefined } | undefined;
/* Make W as tall as its text, as far as the other windows can spare the room. This is no step of winner-undo. */
function fitWindow(w: EdWindow) {
  if (w.view) Ed.render(); // a page measures what stands on it: the mode line, the echo area
  const lines = Ed.lineCountB(w.buffer), m = w.view && Ed.metrics(w), { top, bottom } = windowRects().find(r => r.win === w)!;
  const change = resized(w, 'v', m ? lines - (m.ch0 - m.padT) / m.lh : lines - (bottom - top - 1)); // a page has parts of lines
  if (change) { change.split.sizes = change.sizes; Ed.scheduleRender(); }
}
function resizeWindow(w: EdWindow, cols: number, rows: number, repeat = false) {
  Ed.requireWindow(w);
  const changes = [cols ? resized(w, 'h', cols) : null, rows ? resized(w, 'v', rows) : null].filter(change => change !== null);
  if (!changes.length) return;
  const command = E.thisCommand;
  if (!repeat || !lastResize || lastResize.command !== command || E.lastCommand !== command || E.winHistory.at(-1) !== lastResize.step) {
    Ed.saveWinConfig();
    lastResize = { command, step: E.winHistory.at(-1) };
  }
  for (const { split, sizes } of changes) split.sizes = sizes;
  Ed.scheduleRender();
}
/* Equal shares again in every split of the frame. */
function balanceWindows() {
  const sized: EdSplit[] = [];
  const walk = (node: EdWindowNode) => { if (node instanceof Ed.Split) { if (node.sizes) sized.push(node); node.children.forEach(walk); } };
  walk(E.root!);
  if (!sized.length) return;
  Ed.saveWinConfig();
  for (const split of sized) split.sizes = undefined;
  Ed.scheduleRender();
}
const SHAPES: Record<string, EdCursorShape> = { '': 'box', bar: 'bar', hbar: 'hbar', half: 'half' };
function cursorColor(state: string | null, theme: DispTheme, job?: EdJobCursorLook | null) {
  const tok = state === 'normal' || state === 'motion' || state === 'operator' ? 'cursor-normal' : state ? 'cursor-' + state : 'cursor';
  const c = chainColor([tok, 'cursor'], theme);
  const tone = job && chainColor(job.kind === 'writing' ? 'st' : 'fn', theme);
  const cursor = c as DispColor;
  return { color: tone && tone !== 'transparent' ? over(tone.rgba, job!.mix, cursor.rgba) : cursor.hex, fg: (chainColor('cursor-fg', theme) as DispColor).hex };
}

function textWidth(width: number, st: EdWindowState) {
  const gutter = st.numbers ? Math.max(2, String(Ed.lineCountB(st.b)).length) + 1 : 0;
  const available = width - (gutter < width ? gutter : 0);
  return st.centered ? Math.min(available, Math.max(1, Math.floor(Number(host.page.getVar('center-cols')) || 100))) : available;
}

function textColumns(w: EdWindow) { return Ed.windowState(w).nowrap ? 0 : textRoom(w).cols; }
/* The columns and rows window W has for text, zero before it is laid out. */
function textRoom(w: EdWindow): { cols: number; rows: number } {
  const st = Ed.windowState(w);
  if (w.view) {
    const m = Ed.metrics(w), gutter = st.numbers ? Math.max(2, String(Ed.lineCountB(st.b)).length) + 2 : 0;
    const n = Math.floor(m.cw / m.ch) - gutter;
    return { cols: Math.max(1, st.centered ? Math.min(n, Number(host.page.getVar('center-cols')) || 100) : n) | 0, rows: Ed.windowRows(w) };
  }
  const f = E.frame, size = f?.backend?.size();
  if (!f || !size) return { cols: 0, rows: 0 }; // A detached editor has no wrapping surface.
  const drawn = f._layout as DispLayout | undefined;
  const root = Ed.displayRoot(f);
  let width = size.cols, height = size.rows - 1;
  const rect = drawn?.cols === width && drawn.root === root ? drawn.rects.find(r => r.win === w) : undefined;
  if (rect) ({ w: width, h: height } = rect);
  else if (root) layout(root, 0, 0, width, height, (win, x, y, cols, rows) => { if (win === w) ({ w: width, h: height } = windowRect(w, x, y, cols, rows)); });
  return { cols: Math.max(1, textWidth(width, st)), rows: Math.max(0, height - 1) };
}

/* CSS actually lays out a page, including its font fallback. Measure a
   bounded, unpainted copy of one logical row using the same faces and CSS.
   The same query works when the row isn't mounted in the viewport. */
function pageTextLayout(w: EdWindow, b: EdBuffer, start: number, end: number): EdTextRowLayout | undefined {
  const view = w.view;
  if (!view?.isConnected || start >= end ||
      Math.min(b.restriction?.e ?? b.rope.length, Ed.eol(b.rope, start)) - start > 8192) return;
  const line = Ed.renderBuffer(b, { from: start, count: 1, pt: -1, runs: true })[0];
  if (!line || line.o !== start) return;
  const doc = view.ownerDocument, probe = doc.createElement('div'), m = Ed.metrics(w);
  const css = doc.defaultView!.getComputedStyle(view);
  probe.className = 'ln';
  probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;top:0;left:${css.paddingLeft};right:${css.paddingRight}`;
  probe.innerHTML = line.html!;
  view.appendChild(probe);
  let retained = false;
  try {
    const scale = view.getBoundingClientRect().width / Math.max(view.offsetWidth, 1) || 1;
    const lineHeight = m.lh * scale, cellWidth = m.ch * scale;
    if (!(cellWidth > 0) || !(lineHeight > 0)) return;
    const spans: { node: Text; start: number; end: number }[] = [];
    for (const el of probe.children as HTMLCollectionOf<HTMLElement>) {
      const node = el.firstChild;
      if (el.dataset.o === undefined || node?.nodeType !== 3 || !el.getClientRects().length) continue;
      const at = start + Number(el.dataset.o), len = (node as Text).length;
      if (len && at < end && !el.classList.contains('eolsel')) spans.push({ node: node as Text, start: at, end: at + len });
    }
    if (!spans.length) return;
    const range = doc.createRange();
    const boxAt = (p: number) => {
      let a = 0, z = spans.length - 1;
      while (a < z) { const mid = (a + z) >>> 1; if (spans[mid].end <= p) a = mid + 1; else z = mid; }
      const { node, start, end } = spans[a], i = Math.max(0, Math.min(end - start, p - start));
      range.setStart(node, i);
      range.setEnd(node, Math.min(i + 1, end - start));
      return range.getClientRects()[0] ?? range.getBoundingClientRect();
    };
    const y = boxAt(start).top;
    const rowAt = (p: number) => Math.max(0, Math.round((boxAt(Math.min(p, end - 1)).top - y) / lineHeight));
    const count = rowAt(end - 1) + 1;
    const find = (a: number, z: number, before: (p: number) => boolean) => {
      while (a < z) { const mid = (a + z) >>> 1; if (before(mid)) a = mid + 1; else z = mid; }
      return a;
    };
    const startOf = (row: number) => row === 0 ? start : find(start, end, p => rowAt(p) < row);
    const left = probe.getBoundingClientRect().left;
    const bidi = /[\u0590-\u08ff\u200e\u200f\u202a-\u202e\u2066-\u2069\ufb1d-\ufeff]/u.test(line.text!);
    const endOf = (row: number) => row + 1 === count ? end : startOf(row + 1);
    retained = true;
    return {
      count, rowAt, startOf, endOf,
      column(_row, p) { return Math.max(0, (boxAt(p).left - left) / cellWidth); },
      atColumn(row, column) {
        const s = startOf(row), e = endOf(row), x = left + column * cellWidth + 0.02;
        if (bidi) {
          // Logical offsets aren't monotone in X in mixed-direction text.
          // Scan only this bounded row, preferring the cell that owns X.
          let best = s, distance = Infinity;
          for (let p = s; p < e || p === e && row + 1 === count;) {
            const r = boxAt(p);
            if (r.left <= x && x < r.right) return p;
            const d = Math.abs(r.left - x);
            if (d < distance) { best = p; distance = d; }
            if (p === e) break;
            p = EvilCore.graphemeEdge(b, p, true, 8192);
          }
          return best;
        }
        if (row + 1 === count && boxAt(e).left <= x) return e;
        return Math.max(s, find(s, e, p => boxAt(p).left <= x) - 1);
      },
      close() { probe.remove(); },
    };
  } finally { if (!retained) probe.remove(); }
}

interface DispRowPaint {
  x0: number; cols: number; hs: number;
  visible?: EdVisibleSpan[][]; labels: Map<number, string> | null; coveredUntil: number;
  jobs?: EdJobWindowActivity;
}
/* A text row is painted once into a fresh grid, from left to right. Unlike a popup
   or a later decoration, these glyphs cannot overwrite half of an earlier glyph. */
function paintTextRow(g: Grid, r: DispRect, x: DispLaid, rw: DispGlyph[], y: number, rowBase: string,
                      last: boolean, previewPt: number | undefined, paint: DispRowPaint) {
  const { x0, cols, hs, visible, labels, jobs } = paint, l = x.line;
  const row = g.ch[y], classes = g.fc[y], pos = new Int32Array(r.w).fill(-1);
  const spans: EdVisibleSpan[] | undefined = visible && [];
  let hits: DispWidgetHit[] | undefined, endCell: number | undefined;
  let cx = -hs, lastP = previewPt ?? l.o, cursorX = -1;
  let prev = '', k = rowBase;
  for (const gl of rw) {
    const sx = x0 + cx, p = l.o + gl.p;
    if ((spans || labels) && endCell === undefined && gl.p === l.text!.length && !gl.widget) endCell = cx;
    if (gl.w && cx >= 0 && cx + gl.w <= cols) {
      if (gl.k !== prev) { prev = gl.k; k = prev ? rowBase + ' ' + prev : rowBase; }
      if (gl.end !== undefined && spans) Ed.appendVisibleSpan(spans, p, l.o + gl.end);
      const label = labels && gl.end !== undefined && labels.get(p);
      let text = gl.t, face = k;
      if (label || p < paint.coveredUntil && gl.end !== undefined) {
        const key = label ? String.fromCodePoint(label.codePointAt(0)!) : '';
        if (label) paint.coveredUntil = p === r.b.rope.length ? p : EvilCore.graphemeEdge(r.b, p, true);
        text = key + ' '.repeat(Math.max(0, gl.w - strWidth(key))); face = 'avy';
      }
      row[sx] = text; classes[sx] = face;
      if (gl.w > 1) { row.fill('', sx + 1, sx + gl.w); classes.fill(face, sx + 1, sx + gl.w); }
      if (gl.widget) {
        hits ??= [];
        let hit = hits[hits.length - 1];
        if (hit?.widget === gl.widget && hit.to === sx) hit.to += gl.w;
        else { hit = { widget: gl.widget, from: sx, to: sx + gl.w }; hits.push(hit); }
        if (gl.track !== undefined) {
          if (hit.track) hit.track.w += gl.w;
          else hit.track = { x: sx, i: gl.track, w: gl.w };
        }
      } else {
        const hit = previewPt !== undefined && gl.k === 'inline-ghost' ? -p - 2 : p, at = sx - r.x;
        if (gl.w === 1) pos[at] = hit; else pos.fill(hit, at, at + gl.w);
      }
    }
    if (gl.cur && cx >= 0 && cx < cols) cursorX = sx;
    lastP = p;
    cx += gl.w;
  }
  if ((spans || labels) && last && !x.gap) {
    const end = l.o + l.text!.length;
    const atEol = end === (r.b.restriction?.e ?? r.b.rope.length) || r.b.rope.charCodeAt(end) === 10;
    // The gap is before any synthetic cursor, virtual text or fold indicator at EOL.
    const gapX = endCell ?? cx;
    if (atEol && gapX >= 0 && gapX < cols) {
      if (spans) Ed.appendVisibleSpan(spans, end, end, true);
      const label = labels?.get(end);
      if (label) g.put(x0 + gapX, y, String.fromCodePoint(label.codePointAt(0)!), 1, 'avy', x0 + cols);
    }
  }
  if (spans?.length) visible!.push(spans);
  if (jobs?.placeholders.length) for (const mark of jobs.placeholders) {
    let i = pos.indexOf(mark.pos);
    if (i < 0 && last && mark.pos === l.o + l.text!.length && cx >= 0 && cx < cols) i = x0 - r.x + cx;
    if (i >= 0) g.put(r.x + i, y, mark.glyph, 1, rowBase + ' job-mark', x0 + cols);
  }
  const endX = !last && previewPt !== undefined && (!rw.length || rw[rw.length - 1].k === 'inline-ghost')
    ? -1 : Math.max(0, Math.min(r.w - 1, x0 - r.x + cx));
  r.map.push({ y, pos, end: last ? l.o + l.text!.length : lastP, endX, widgets: hits });
  return cursorX;
}

/* The moving signs of window R (motion.ts), in the cells of their text. */
function drawMotion(g: Grid, r: DispRect, f: EdFrame) {
  const spans = r.b.textProperties?.get('motion');
  if (!spans || !Ed.motion) return;
  let i = 0;
  for (const { y, pos } of r.map) for (let k = 0; k < pos.length; k++) {
    const p = pos[k];
    if (p < 0) continue;
    while (i < spans.length && spans[i].e <= p) i++;
    if (i === spans.length) return;
    if (spans[i].s > p) continue;
    const sign = Ed.motion.picture(f, spans[i].value), ch = sign?.text[p - spans[i].s], face = sign?.face[p - spans[i].s];
    let w = 1; while (pos[k + w] === p) w++;
    if (ch && charWidth(ch.codePointAt(0)!) === w) {
      g.ch[y][r.x + k] = ch;
      if (face) g.fc[y].fill(`${g.fc[y][r.x + k]} ${face}`, r.x + k, r.x + k + w);
    }
    k += w - 1;
  }
}

/* Draw window R (from windowRect) into G; ST is its windowState. Fills R.map (each text row's buffer
   positions, for posAt) and returns where its cursor went. */
function drawWindow(g: Grid, r: DispRect, st: EdWindowState, gui: boolean, f: EdFrame, images: EdInlineImagePlacement[],
                    drawings: EdDrawingPlacement[], jobs?: EdJobWindowActivity): { x: number; y: number } | null {
  const w = r.win, { b, selected, numbers, nowrap, centered, pt } = st;
  if (r.header) {
    g.fill(r.x, r.y - 1, r.w, 'header-line');
    g.text(r.x + 1, r.y - 1, r.header, 'header-line', r.x + r.w - 1);
  }
  // Lay out the underlying glyphs (including the cursor and its wrap/scroll anchor).
  // Paint labels into their cells afterwards, without affecting word breaks or hit testing.
  const labels = E.avy?.win === w ? E.avy.labels : null;
  const opts = labels ? { ...st.opts, avy: null } : st.opts;
  const visible: EdVisibleSpan[][] | undefined = w.onVisibleRows && [];
  const textRows = Math.max(0, r.h - 1);
  const gutter = numbers ? Math.max(2, String(Ed.lineCountB(b)).length) + 1 : 0;
  const gw = gutter < r.w ? gutter : 0;
  const cols = textWidth(r.w, st);
  const x0 = r.x + gw + (centered ? Math.floor((r.w - gw - cols) / 2) : 0);
  const ptLine = Ed.vLineNo(b, pt), diff = globalThis.EdSideDiff?.viewport(w, textRows);
  const ghost = st.active && !diff && !b.fileFormat?.binary && globalThis.EdInline?.ghost(w);
  // Images consume variable-height rows; comparisons show the source instead.
  const hasImages = !diff && gui && Ed.inlineImages.active(f, b);
  const pictures = globalThis.EdDrawing;
  const drawing = !diff && !b.fileFormat?.binary && pictures?.active(b) ? pictures : undefined;
  const controls = globalThis.EdWidgets;
  const widgets = !diff && !w.previewOnly && !opts.avy && controls?.active(b) ? controls : undefined;
  const gesture = widgets && gestures.get(f);
  const drag = gesture?.rect.win === w && gesture.tab === f.tab && gesture.root === f.wroot &&
    gesture.rect.b === b && gesture.rect.version === b.ver && gesture.rect.folds === b._foldVer ? gesture : undefined;
  const controlFrame = selected ? f : undefined;
  const ptStart = hasImages ? Ed.bol(b.rope, pt) : -1;
  if (selected && E.recenter) w._wrapStart = undefined;
  const center = !diff && selected && E.recenter && E.recenter !== 'top' && E.recenter !== 'bottom';
  // Reserve against the default grid ratio; the GPU fits the bitmap to the actual pixel bounds.
  const cellAspect = 2.5;
  const linePx = hasImages || (drawing && gui) ? (f.backend!.fontScale?.current ?? 14) * 1.5 : 1;
  let startLine = diff ? Ed.lineNoB(b, diff.from) : Ed.scrollStart(w, b, ptLine, Math.max(1, textRows), selected);
  let lines!: EdRenderedLines, laid!: DispLaid[], curRow = -1, hidden = 0;
  const showJobEnd = jobs?.placeholders.some(mark => mark.pos === b.rope.length);
  if (diff) {
    w.start = diff.from;
    lines = diff.count ? Ed.renderBuffer(b, { ...opts, runs: true, html: false, unfolded: true, phantom: true,
      diffWords: diff.words, from: diff.from, count: diff.count, cache: w._mcache }) : [];
    w._mcache = lines.cache;
    let i = 0;
    laid = diff.entries.map(({ gap, pos, tone, message }) => {
      const line = gap ? null : lines[i++];
      if (!line) return { line: { o: pos, n: null, cl: false, html: undefined, pulse: false, text: '' }, gl: [], rows: [[]], height: 1, tone, gap: true, message };
      const gl = glyphsOf(line);
      // An inline result is part of this line, not another row of the comparison.
      return { line, gl, rows: [gl], height: 1, tone };
    });
  } else for (let tries = 0; tries < 4; tries++) {
    w.start = Ed.vLineStart(b, startLine);
    lines = Ed.renderBuffer(b, { ...opts, showJobEnd, runs: true, html: false, from: w.start, count: Math.max(1, textRows) + 1, excerptCols: cols, cache: w._mcache });
    w._mcache = lines.cache;
    laid = lines.map(l => {
      // Leave the payload editable when a cursor is on the actual result body row.
      const picture = drawing && !l.cl && !l.runs?.some(run => run.k === 'secondary') ? drawing.at(b, l.o, f) : undefined;
      if (picture) {
        const aspect = picture.width / picture.height * cellAspect;
        const h = gui ? Math.max(1, Math.min(12, textRows, Math.ceil(picture.height / linePx), Math.floor(cols / aspect))) : 1;
        const w = Math.min(cols, Math.max(1, Math.ceil(aspect * h)));
        return { line: l, gl: [], rows: [], drawing: { picture, w, h }, height: h };
      }
      const controls = widgets?.at(b, l.o);
      const long = !nowrap && !controls?.length && !(ghost && l.cl) ? longWrap(l, cols) : undefined;
      const gl = long ? [] : controls?.length ? glyphsOf1(l, undefined, controls, controlFrame, drag) : glyphsOf(l);
      const previews = hasImages ? Ed.inlineImages.at(f, b, l.o) : undefined;
      const replace = previews && l.o !== ptStart && previews.some(im => im.replace) && !l.runs?.some(run => run.k === 'secondary');
      const rows = replace || long ? [] : ghost && l.cl && gl.some(glyph => glyph.cur)
        ? previewRows(l, ghost, cols, nowrap, controls, controlFrame, drag) : wrap(gl, cols, nowrap);
      let height = replace ? 0 : long?.count ?? rows.length;
      let pics: DispImage[] | undefined;
      if (previews?.length) {
        const cap = Math.max(1, Math.min(12, Math.floor((textRows - 1) / previews.length)));
        pics = previews.map(value => {
          const aspect = value.id === undefined ? cols : value.width / value.height * cellAspect;
          const h = value.id === undefined ? 1 : Math.max(1, Math.min(cap, Math.ceil(value.height / linePx), Math.floor(cols / aspect)));
          const w = Math.min(cols, Math.max(1, Math.ceil(aspect * h)));
          height += h;
          return { value, w, h };
        });
      }
      return { line: l, gl, rows, long: replace ? undefined : long, images: pics, height };
    });
    let row = 0; curRow = -1;
    for (const x of laid) {
      if (x.line.cl) {
        const i = x.long?.cursor ?? x.rows.findIndex(rw => rw.some(y => y.cur));
        if (i >= 0) { curRow = row + i; break; }
      }
      row += x.height;
    }
    hidden = !diff && !nowrap && !ghost ? hiddenRows(w, laid[0]) : 0;
    const over = curRow - hidden - (center ? Math.floor(textRows / 2) : textRows - 1);
    if (over <= 0 || ptLine <= startLine) break;
    let k = 0, acc = -hidden;
    while (startLine + k < ptLine && acc < over) { acc += laid[k].height; k++; }
    startLine += k;
  }
  /* Truncated lines scroll sideways to keep the cursor in view. */
  let hs = 0;
  if (nowrap) {
    hs = w._hs || 0;
    for (const x of laid) if (x.line.cl) {
      let c = 0;
      for (const gl of x.gl) {
        if (gl.cur) { if (c < hs || c >= hs + cols) hs = Math.max(0, c - Math.floor(cols / 2)); break; }
        c += gl.w;
      }
    }
    w._hs = hs;
  }
  /* A wrapped line taller than the window (or one the scroll loop could not bring up) keeps the cursor's row in
     view: the rows above it are skipped. */
  let skip = textRows > 0 && curRow >= textRows ? curRow - textRows + 1 : 0;
  const first = laid[0];
  if (hidden) skip = Math.max(skip, curRow < 0 ? hidden : Math.min(hidden, curRow));
  w._wrapStart = undefined;
  r.start = w.start; r.horizontal = w._hs;
  // Preview rows do not have stable scroll keys across updates.
  const keys: EdDisplayScroll['keys'] | null = gui && !ghost ? [] : null;
  if (keys && !diff) r.scroll = { bufferId: String(b.id), version: r.version, folds: r.folds ?? 0, textX: x0, textW: cols, horizontal: hs, keys };
  let imageHit = hasImages ? new Int32Array(r.w).fill(-1) : null;
  let y = r.y, shownLines = 0, cursor: { x: number; y: number } | null = null;
  const paint: DispRowPaint = { x0, cols, hs, visible, labels, coveredUntil: -1, jobs };
  for (const x of laid) {
    if (y >= r.y + textRows) break;
    const l = x.line, cl = l.cl && selected, pl = l.pulse ? ' pulse' : '';
    const preview = ghost && l.cl;
    const rowBase = (x.tone ? 'default ' + x.tone : cl ? 'default cl' : 'default') + pl;
    if (!x.gap) shownLines++;
    paint.coveredUntil = -1;
    const rowCount = x.long?.count ?? x.rows.length;
    for (let i = 0; i < rowCount && y < r.y + textRows; i++) {
      if (skip > 0) { const n = Math.min(rowCount - i, skip); skip -= n; i += n - 1; continue; }
      const rw = x.long?.row(i) ?? x.rows[i];
      if (!diff && !nowrap && !ghost && y === r.y && x === first && i && rw[0])
        w._wrapStart = { line: w.start, gap: l.o + rw[0].p, version: b.ver };
      keys?.push([l.o, i]);
      if (gw && i === 0 && l.n !== null && l.n !== undefined) g.text(r.x + gw - 1 - String(l.n).length, y, String(l.n), cl ? 'default ln cl' : 'default ln', r.x + gw);
      if (rowBase !== 'default') g.fc[y].fill(rowBase, x0, x0 + cols);
      if (x.message || x.gap && x.tone === 'diff-gap') g.text(x0, y, x.message ?? '·', rowBase, x0 + cols);
      const cursorX = paintTextRow(g, r, x, rw, y, rowBase, i === rowCount - 1, preview ? pt : undefined, paint);
      if (cursorX >= 0) cursor = { x: cursorX, y };
      y++;
    }
    if (x.drawing) {
      const { picture, w, h } = x.drawing;
      if (skip > 0) { skip = Math.max(0, skip - h); continue; }
      const visibleRows = Math.min(h, r.y + textRows - y);
      if (visibleRows <= 0) break;
      if (gui) drawings.push({ picture, x: x0, y, w, h: visibleRows });
      else g.text(x0, y, `[Picture ${picture.width}×${picture.height}]`, 'default picture-note', x0 + cols);
      if (gw && l.n != null) g.text(r.x + gw - 1 - String(l.n).length, y, String(l.n), 'default ln', r.x + gw);
      imageHit ??= new Int32Array(r.w).fill(-1);
      for (let j = 0; j < visibleRows; j++, y++) {
        keys?.push([l.o, 2 ** 33 + j]);
        r.map.push({ y, pos: imageHit, end: l.o, endX: x0 - r.x });
      }
      drawing!.visible(f, b, l.o);
    }
    if (x.images) {
      // Distinct from the wrapped text indices; stable when a replacement reveals its source line.
      let i = 0;
      for (const { value, w: iw, h } of x.images) {
        if (y >= r.y + textRows) break;
        if (skip > 0) { skip = Math.max(0, skip - h); i += h; continue; }
        if (value.id !== undefined) images.push({ id: value.id, x: x0, y, w: iw, h });
        else g.text(x0, y, value.note, 'default inline-image-note', x0 + cols);
        if (gw && !rowCount && i === 0 && l.n != null) g.text(r.x + gw - 1 - String(l.n).length, y, String(l.n), 'default ln', r.x + gw);
        for (let j = 0; j < h && y < r.y + textRows; j++, y++) {
          keys?.push([l.o, 2 ** 32 + i++]);
          r.map.push({ y, pos: imageHit!, end: l.o, endX: x0 - r.x });
        }
      }
    }
  }
  const shown = Math.min(shownLines, lines.length);
  w.lastLine = shown > 0 ? Ed.lineNoB(b, lines[shown - 1].o) : startLine - 1; w.rows = Math.max(1, textRows);
  if (visible) w.onVisibleRows!(visible);
  /* The modeline */
  if (r.h >= 1) drawModeline(g, r, Ed.modelineFields(w, st, ptLine), selected, jobs);
  return cursor;
}
function drawModeline(g: Grid, r: DispRect, ml: EdModelineFields, selected: boolean, jobs?: EdJobWindowActivity) {
  const y = r.y + r.h - 1, base = selected ? 'modeline' : 'modeline inactive', lim = r.x + r.w;
  g.fill(r.x, y, r.w, base);
  let x = r.x;
  if (ml.tag) x = g.text(x, y, ' ' + ml.tag + ' ', `${base} ml-tag ${ml.state}`, lim) + 1;
  const fields = [[ml.mark, 'ml-state'], [ml.name, 'ml-name'], [ml.pos, 'ml-pos'], [ml.mode, 'ml-mode'], [ml.extra, 'ml-extra'], [ml.sync, 'ml-sync']];
  const cmdW = ml.cmd ? Math.max(6, strWidth(ml.cmd)) : 0;
  let end = lim - 1 - (cmdW ? cmdW + 2 : 0);
  const status = jobs?.global;
  if (status) {
    const label = `Jobs ${status.count} `, width = strWidth(status.text), left = Math.max(r.x, end - width - label.length);
    if (end - left >= label.length + width) g.text(g.text(left, y, label, `${base} ml-job-label`, end), y, status.text, `${base} ml-job`, end);
    else g.text(left, y, `${status.count} ${status.text}`, `${base} ml-job`, end);
    end = left - 2;
  }
  const owned = jobs?.owner?.text;
  if (owned) {
    const left = end - strWidth(owned);
    if (left >= r.x) { g.text(left, y, owned, `${base} ml-job`, end); end = left - 2; }
  }
  let first = true;
  for (const [s, c] of fields) { if (!s) continue; if (!first) x += 2; first = false; x = g.text(x, y, s, `${base} ${c}${selected ? '' : ' inactive'}`, Math.max(r.x, end)); }
  if (cmdW) g.text(Math.max(r.x, lim - 1 - strWidth(ml.cmd)), y, ml.cmd, `${base} ml-cmd`, lim);
}

/* The echo area's rows: the minibuffer line and its candidates, the bindings of a pending prefix, or the message,
   at most MAX rows. Returns {rows: [painter(g, y)], cursor}; painting the rows sets cursor ({x, row}) when the
   minibuffer shows one. */
function echoRows(look: EdLook, cols: number, max: number) {
  const rows: DispPainter[] = [], out: DispEcho = { rows, cursor: null };
  if (E.mini) {
    const v = Ed.miniView();
    const lines = Ed.renderBuffer(E.minibuf, { active: E.focused, lines: false, cursorClass: 'bar', runs: true, html: false });
    const gl: DispEchoGlyph[] = [];
    lines.forEach((l, i) => { if (i) gl.push({ t: '^J', w: 2, p: -1, k: '' }); gl.push(...glyphsOf(l)); });
    const promptX = v.count !== null ? Math.max(7, strWidth(v.count) + 1) : 0;
    const head = promptX + strWidth(v.prompt), x = Math.min(cols - 1, head);
    const flashW = v.flash ? 1 + strWidth(v.flash) : 0, room = Math.max(1, cols - head - flashW);
    let cc = 0, hs = 0; for (const x of gl) { if (x.cur) break; cc += x.w; }
    if (cc >= room) hs = cc - room + 1;
    rows.push((g, y) => {
      g.fill(0, y, cols, 'echo');
      if (v.count !== null) g.text(0, y, v.count, 'echo cc', x);
      g.text(promptX, y, v.prompt, 'echo prompt', x);
      let cx = -hs;
      for (const gl1 of gl) {
        if (gl1.cur && cx >= 0 && cx < room) out.cursor = { x: x + cx, row: 0 };
        if (gl1.w && cx >= 0 && cx + gl1.w <= room) g.put(x + cx, y, gl1.t, gl1.w, 'echo' + (gl1.k ? ' ' + gl1.k : ''), x + room);
        cx += gl1.w;
      }
      if (v.flash) g.text(Math.max(x + 1, Math.min(cols - flashW, x + Math.max(0, cx)) + 1), y, v.flash, 'echo flash');
    });
    let items = v.items;
    const pad = v.pad, room2 = max - 1;
    if (items.length > room2) { const si = Math.max(0, items.findIndex(it => it.sel)); const from = Math.max(0, Math.min(si - room2 + 1, items.length - room2)); items = items.slice(from, from + room2); }
    const labW = Math.max(24, ...items.map(it => strWidth(it.label)));
    for (const it of items) rows.push((g, y) => {
      const sel = it.sel ? ' sel' : '';
      g.fill(0, y, cols, 'echo cand' + sel);
      let x = 1, k = 0;
      for (const [a, z] of it.marks) { x = g.text(x, y, it.label.slice(k, a), 'echo cand' + sel); x = g.text(x, y, it.label.slice(a, z), 'echo cand cand-m' + sel); k = z; }
      g.text(x, y, it.label.slice(k), 'echo cand' + sel);
      if (it.ann) g.text(1 + labW + 2, y, it.ann, 'echo cand ca' + sel);
    });
    for (let i = 0; i < pad && rows.length < max; i++) rows.push((g, y) => g.fill(0, y, cols, 'echo'));
    rows.length = Math.min(rows.length, max);
    return out;
  }
  const v = Ed.echoView(look);
  if (v.which) {
    const items = look.prefixWait ? [] : look.prefixItems as [string, string][] | undefined || [];
    const flow: [number, string, string][][] = [];   // rows of [x, text, classes]
    let row: [number, string, string][] = [[0, (look.showcmd || '') + '-', 'echo wkp']], x = strWidth((look.showcmd || '') + '-') + 2;
    for (const [k, d] of items) {
      const w = strWidth(k) + 1 + strWidth(d);
      if (x + w > cols && row.length) { flow.push(row); row = []; x = 0; }
      row.push([x, k, 'echo wk-key'], [x + strWidth(k) + 1, d, 'echo']);
      x += w + 3;
    }
    flow.push(row);
    for (const fr of flow.slice(0, max)) rows.push((g, y) => { g.fill(0, y, cols, 'echo'); for (const [x1, s, c] of fr) g.text(x1, y, s, c); });
    return out;
  }
  const parts: string[] = [];
  for (const ln of v.text.split('\n')) {
    let cur = '', w = 0;
    for (const ch of ln) { const cw = charWidth(ch.codePointAt(0)!); if (w + cw > cols) { parts.push(cur); cur = ''; w = 0; } cur += ch; w += cw; }
    parts.push(cur);
  }
  for (const s of parts.slice(0, Math.max(1, max))) rows.push((g, y) => { g.fill(0, y, cols, 'echo'); g.text(0, y, s, 'echo'); });
  return out;
}

/* The completion popup (corfu) under the cursor of the selected window, or above it when it does not fit. */
function drawCorfu(g: Grid, cur: { x: number; y: number } | null, topY: number, limitY: number) {
  const c = E.corfu;
  if (!c || E.mini || !cur) return;
  const below = limitY - cur.y - 1, N = Math.min(Math.max(below, cur.y - topY), Math.max(3, Number(L.get('corfu-count')) || 10));
  if (c.index < c.scroll) c.scroll = c.index; if (c.index >= c.scroll + N) c.scroll = c.index - N + 1;
  const items = c.cands.slice(c.scroll, c.scroll + N);
  if (!items.length) return;
  const labW = Math.max(...items.map(x => strWidth(x.text))), annW = Math.max(0, ...items.map(x => x.ann ? strWidth(x.ann) : 0));
  const w = Math.min(g.cols, Math.max(20, labW + (annW ? 2 + annW : 0) + 2), 60), h = items.length;
  const x = Math.max(0, Math.min(cur.x - strWidth(c.prefix), g.cols - w));
  const y = h <= below ? cur.y + 1 : cur.y - h;
  items.forEach((it, i) => {
    const sel = i + c.scroll === c.index ? ' cand sel' : '', k = 'corfu' + sel, lim = x + w;
    g.fill(x, y + i, w, k);
    const typed = Complete.typed(c, it.text);
    let cx = g.text(x + 1, y + i, it.text.slice(0, typed), k + ' cand-m', lim - 1);
    cx = g.text(cx, y + i, it.text.slice(typed), k, lim - 1);
    if (it.ann) { const aw = Math.min(strWidth(it.ann), Math.max(0, lim - 1 - cx - 2)); g.text(lim - 1 - aw, y + i, it.ann, k + ' ca', lim - 1); }
  });
  return { x, y, w, h };
}

/* Cells of window R that show buffer positions in the set (or predicate) HIT get class CLS. */
function markCells(g: Grid, r: DispRect, hit: (p: number) => boolean, cls: string) {
  for (const row of r.map) for (let i = 0; i < row.pos.length; i++) { const p = row.pos[i]; if (p >= 0 && hit(p)) g.addClass(r.x + i, row.y, cls); }
}
const AGENT_FADE_MS = 5000;   // as sync.ts: an agent's cursor fades after five seconds (R9.13)
function presenceOf(g: Grid, rects: DispRect[], out: EdDisplayModel['presence']) {
  const now = Date.now();
  let fadeDue = 0;
  for (const r of rects) {
    const b = r.win.buffer;
    if (!b.presence || !b.presence.length) continue;
    for (const p of b.presence) {
      if (p.agent) { const left = AGENT_FADE_MS - (now - (p.at as number)); if (left <= 0) continue; fadeDue = fadeDue ? Math.min(fadeDue, left) : left; }
      const pc = parseColor(p.color), col = pc ? toHex(pc) : '#888888';   // a class token cannot hold spaces: hex
      for (const [from, to] of p.ranges as [number, number][]) {
        if (from === to) {
          for (const row of r.map) {
            let i = row.pos.indexOf(from);
            if (i < 0 && from === row.end) i = row.endX;
            if (i >= 0 && i < r.w) { g.addClass(r.x + i, row.y, 'bg=' + col); out.push({ x: r.x + i, y: row.y, label: String(p.label || ''), color: col }); break; }
          }
        } else markCells(g, r, q => q >= from && q < to, 'tint=' + col);
      }
    }
  }
  return fadeDue;
}

/* The model of frame F (the frame being drawn: withFrame). */
const mostEchoRows = (rows: number, top: number) => Math.max(1, Math.min(Math.floor(rows / 2), rows - top - 2));
function frameModel(f: EdFrame): EdDisplayModel {
  const size: { cols?: number; rows?: number } = f.backend!.size() || {}, cols = Math.max(1, size.cols! | 0), rows = Math.max(1, size.rows! | 0);
  const theme = themeOf(f);
  const g = new Grid(cols, rows);
  const gui = !!f.backend!.gui;
  const items = rows >= 4 ? Ed.tabs.items(f) : [];
  const winY = items.length ? 1 : 0;
  const tabs = winY ? drawTabStrip(g, items) : [];
  const sel = E.sel!, selectedState = Ed.windowState(sel);
  const echo = echoRows(selectedState.look, cols, mostEchoRows(rows, winY));
  const echoY = rows - echo.rows.length, winH = echoY - winY;
  const rects: DispRect[] = [], divs: DispDivider[] = [];
  const root = E.root!, view = Ed.displayRoot(f)!;
  if (winH > 0 && !layout(view, 0, winY, cols, winH, (w, x, y, width, height) => rects.push(windowRect(w, x, y, width, height)), divs)) {
    rects.length = 0; divs.length = 0;
    rects.push(windowRect(sel, 0, winY, cols, winH));
  }
  let cursor: EdDisplayModel['cursor'] = null;
  const ghosts: EdDisplayModel['ghosts'] = [];
  const images: EdInlineImagePlacement[] = [];
  const drawings: EdDrawingPlacement[] = [];
  const selectedRect = rects.find(r => r.win === sel);
  if (selectedRect) globalThis.EdSideDiff?.prepare(sel, selectedState.pt, Math.max(1, selectedRect.h - 1));
  // Recreated panes can reuse the previous draw's content-keyed row runs;
  // do not retain discarded windows or keep a second persistent render cache.
  const prior = f._layout as DispLayout | undefined;
  let runs: Map<EdBuffer, EdWindow['_mcache']> | undefined;
  for (const r of rects) {
    if (!r.win._mcache && prior && prior.root !== root) {
      if (!runs) {
        runs = new Map();
        for (const old of prior.rects) if (old.win._mcache) runs.set(old.b, old.win._mcache);
      }
      r.win._mcache = runs.get(r.b);
    }
    const st = r.win === sel ? selectedState : Ed.windowState(r.win), jobs = Ed.jobActivity?.forWindow(f, r.win);
    const c = drawWindow(g, r, st, gui, f, images, drawings, jobs);
    drawMotion(g, r, f);
    if (!c) continue;
    if (st.selected && !E.mini) {   // the frame's own cursor, hollow while the frame does not have the keyboard
      const state = st.look.state || null;
      const shape = !f.focused || state === 'visual' ? 'hollow' : SHAPES[st.look.cursor || ''] || 'box';
      cursor = { x: c.x, y: c.y, shape, ...cursorColor(state, theme, gui ? jobs?.cursor : null) };
    } else ghosts.push({ x: c.x, y: c.y });
  }
  for (const d of divs) for (let y = d.y; y < d.y + d.h; y++) g.put(d.x, y, '│', 1, 'default rule');
  echo.rows.forEach((paint, i) => paint(g, echoY + i));
  if (echo.cursor && E.mini) cursor = { x: echo.cursor.x, y: echoY + echo.cursor.row, shape: f.focused ? 'bar' : 'hollow', ...cursorColor(null, theme) };
  /* Snipe matches in the selected window (stack.ts boxes them on the page). */
  const h = E.snipeHl, sr = rects.find(r => r.win === E.sel);
  if (h && sr && sr.win.buffer === h.b && !E.mini && h.str) {
    const t = h.b.rope, fold = h.str === h.str.toLowerCase(), hits = new Set<number>();
    const first = sr.map.length ? Math.max(0, Math.min(...sr.map.map(m => m.pos.find(p => p >= 0) ?? m.end))) : 0, last = sr.map.length ? sr.map[sr.map.length - 1].end : 0;
    const hay = t.slice(first, Math.min(t.length, last + h.str.length)), nd = fold ? h.str.toLowerCase() : h.str, src = fold ? hay.toLowerCase() : hay;
    for (let k = src.indexOf(nd), n = 0; k >= 0 && n < 200; k = src.indexOf(nd, k + 1), n++) {
      if (!h.whole && (h.fwd ? first + k < h.pt : first + k > h.pt)) continue;
      for (let j = 0; j < h.str.length; j++) hits.add(first + k + j);
    }
    if (hits.size) markCells(g, sr, p => hits.has(p), 'snipe');
  }
  const presence: EdDisplayModel['presence'] = [];
  const fadeDue = presenceOf(g, rects, presence);
  if (fadeDue) { clearTimeout(f._fadeTimer); f._fadeTimer = setTimeout(() => { for (const r of rects) r.win.buffer._presTick = (r.win.buffer._presTick || 0) + 1; Ed.scheduleRender(); }, fadeDue + 20); }
  const popup = drawCorfu(g, E.mini ? null : cursor, winY, echoY);
  /* Faces: each distinct set of classes resolves once; equal faces share an index. */
  const faces: EdFace[] = [], byJson = new Map<string, number>(), byKey = new Map<string, number>();
  const rules = new Map<DispFaceSpec, DispLayer>();
  const face = (k: string) => {
    let i = byKey.get(k);
    if (i !== undefined) return i;
    const fc = resolveFace(k, theme, rules);
    if (gui && k.includes(' rg')) {
      const rest = k.split(' ').filter(c => c !== 'rg').join(' ');
      const base = resolveFace(rest, theme, rules).bg;
      if (base !== fc.bg) fc.selectionBase = base;
    } else if (gui && (k === 'modeline' || k.startsWith('modeline '))) {
      const cls = k.split(' ');
      const other = cls.includes('inactive') ? cls.filter(c => c !== 'inactive') : [...cls, 'inactive'];
      const bg = resolveFace(other.join(' '), theme, rules).bg;
      if (bg !== fc.bg) fc.focusOther = bg;
    }
    const j = JSON.stringify(fc);
    i = byJson.get(j);
    if (i === undefined) { i = faces.length; faces.push(fc); byJson.set(j, i); }
    byKey.set(k, i);
    return i;
  };
  face('default');
  const lines: EdSegment[][] = [];
  // GUI segments stop at pane edges so Rust can move a pane without touching its neighbours.
  const cuts = gui ? new Set(rects.flatMap(r => [r.x, r.x + r.w])) : undefined;
  for (let y = 0; y < rows; y++) lines.push(g.segments(y, face, cuts));
  f._layout = { tab: f.tab, root, rects, tabs, echoY, cols, rows, popup };
  const sb = E.sel && E.sel.buffer;
  const model: EdDisplayModel = {
    cols, rows, theme, focused: !!f.focused, title: sb ? Ed.drawn(sb.name) : '',
    faces, lines, cursor, ghosts, presence,
    windows: rects.map(r => {
      const w: EdDisplayModel['windows'][number] = { id: r.win.id, x: r.x, y: r.y, w: r.w, h: r.h, selected: r.win === E.sel, buffer: r.win.buffer.name, start: r.win.start, lastLine: r.win.lastLine };
      if (r.scroll) w.scroll = r.scroll;
      return w;
    }),
  };
  if (gui) model.ligatures = host.page.getVar('ligatures') !== 'none';
  if (images.length) model.images = images;
  if (drawings.length) model.drawings = drawings;
  // Keep interactive cells and picture surfaces aligned with their logical grid coordinates.
  if (gui && (popup || drawings.length || rects.some(r => r.map.some(row => row.widgets)))) model.scrollBlocked = true;
  return model;
}
H.renderModel = f => {
  const model = frameModel(f);
  f.lastModel = model;
  f.backend!.draw(model);
};

/* Splits can change in place, even if the hit window is still under the same root. */
function sameWindowGeometry(f: EdFrame, lay: DispLayout, r: DispRect): boolean {
  const winY = lay.tabs.length ? 1 : 0, winH = lay.echoY - winY, view = Ed.displayRoot(f)!;
  const top = r.y - Number(!!r.header), h = r.h + r.y - top;
  const full = r.x === 0 && top === winY && r.w === lay.cols && h === winH;
  if (view === r.win) return full;
  let same = false;
  const fits = layout(view, 0, winY, lay.cols, winH, (w, x, y, width, height) => {
    if (w === r.win) same = x === r.x && y === top && width === r.w && height === h;
  });
  return fits ? same : full && r.win === f.sel;
}

/* What is at cell X, Y of model frame F as last drawn: {area: 'text', window, pos} (pos the buffer position
   under the cell, or the end of the row past its text), {area: 'modeline' or 'header-line', window}, {area: 'tab', tab},
   {area: 'tab-bar'}, {area: 'divider'}, {area: 'echo'}, or null outside the frame or on a synthetic control. */
function posAt(f: EdFrame, x: number, y: number): EdDisplayHit {
  const hit = hitAt(f, x, y);
  return hit?.area === 'widget' ? null : hit;
}
function hitAt(f: EdFrame, x: number, y: number): DispHit {
  const lay = f && f._layout as DispLayout | undefined;
  // A command can switch tabs or replace the tree before the next model draw.
  if (!lay || lay.tab !== f.tab || lay.root !== f.wroot || x < 0 || y < 0 || x >= lay.cols || y >= lay.rows) return null;
  if (y >= lay.echoY) return { area: 'echo' };
  if (y === 0 && lay.tabs.length) {
    const hit = lay.tabs.find(t => x >= t.from && x < t.to);
    return hit ? { area: 'tab', tab: hit.tab } : { area: 'tab-bar' };
  }
  for (const r of lay.rects) {
    if (x < r.x || x >= r.x + r.w || y < r.y - Number(!!r.header) || y >= r.y + r.h) continue;
    const w = r.win, area = y < r.y ? 'header-line' : y === r.y + r.h - 1 ? 'modeline' : 'text';
    if (w.previewOnly) return null;
    // A cell in the old model must not address a different buffer, revision or viewport.
    if (area === 'text' && (w.buffer !== r.b || r.b.ver !== r.version || r.b._foldVer !== r.folds || w.start !== r.start ||
      w._hs !== r.horizontal || r.b.restriction?.s !== r.restrictionStart || r.b.restriction?.e !== r.restrictionEnd)) return null;
    if (!sameWindowGeometry(f, lay, r)) return null;
    if (area !== 'text') return { area, window: w };
    const row = r.map.find(m => m.y === y);
    if (!row) return { area: 'text', window: w, pos: r.b.rope.length };
    const control = row.widgets?.find(hit => x >= hit.from && x < hit.to);
    if (control) {
      const p = lay.popup;
      if (p && x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h) return null;
      return { area: 'widget', window: w, rect: r, control };
    }
    const i = x - r.x, p = row.pos[i];
    if (p !== -1) return { area: 'text', window: w, pos: p < -1 ? -p - 2 : p };
    const before = i > 0 && row.pos.slice(0, i).some(q => q !== -1);
    const first = before ? row.end : row.pos.find(q => q !== -1) ?? row.end;
    return { area: 'text', window: w, pos: first < -1 ? -first - 2 : first };
  }
  return { area: 'divider' };
}
/* The theme frame F shows, one setting for every kind of frame: the page's data-theme when it is light or dark
   (load-theme and modus-themes-toggle set it, and the page's stylesheet reads it; else it is the host page's
   own), else what a model frame found out (setTheme: EDWIN_THEME, the terminal's report, COLORFGBG) or its
   backend says, else the host's preference. */
function themeOf(f: EdFrame | null): DispTheme {
  const t = host.page.getAttr('theme');
  if (t === 'dark' || t === 'light') return t;
  const own = f && f.backend ? f.theme || f.backend.theme : null;
  return own || (host.page.prefersDark && host.page.prefersDark() ? 'dark' : 'light');
}
/* The backend's size or theme changed: draw again. */
function redraw(f: EdFrame) { if (f && f.backend) { f._rkey = null; Ed.scheduleRender(); } }
function setTheme(f: EdFrame, theme: string | null) { f.theme = theme === 'dark' ? 'dark' : theme === 'light' ? 'light' : null; redraw(f); }

/* The set is also the request cohort's identity; a close invalidates it before the close command
   can run, so new clipboard requests still work if the user aborts closing. */
const clipboardRequests = new WeakMap<EdFrame, Set<(text: null) => void>>();
function clipboardCohort(f: EdFrame) {
  let pending = clipboardRequests.get(f);
  if (!pending) clipboardRequests.set(f, pending = new Set());
  return pending;
}
function cancelClipboard(f: EdFrame) {
  const pending = clipboardRequests.get(f);
  clipboardRequests.delete(f);
  if (pending) for (const cancel of pending) cancel(null);
}

/* Mouse, frame and server events can change the destination while a command awaits the desktop. */
function clipboardDestination(f: EdFrame, clipboard: EdDisplayClipboard) {
  const w = f.sel, b = E.current, mini = f.mini, pt = b.pt, mark = b.mark, ver = b.ver;
  const displayed = w?.buffer, ownerVer = displayed?.ver, ownerPoint = displayed?.pt;
  const pending = clipboardCohort(f), fence = Ed.captureFenceTarget();
  const valid = () => (!fence || fence()) && clipboardRequests.get(f) === pending && E.frame === f && E.frames.includes(f)
    && f.backend?.clipboard === clipboard && f.sel === w && f.mini === mini && w?.buffer === displayed
    && (mini ? f.minibuf === b && E.current === b : !!displayed && E.buffers.includes(displayed) &&
      displayed.ver === ownerVer && displayed.pt === ownerPoint &&
      (E.current === b ? b === displayed || b.excerpt?.source === displayed :
        b === displayed && E.current.excerpt?.source === b && Ed.excerptSourcePoint(E.current, E.current.pt) === pt))
    && b.ver === ver && b.pt === pt && b.mark === mark;
  return {
    valid,
    async read<T>(selection: EdClipboardSelection, apply: (text: string | null) => T): Promise<T> {
      if (!valid()) Ed.quietQuit();
      const { promise, resolve } = Promise.withResolvers<null>();
      pending.add(resolve);
      try {
        const text = await Promise.race([clipboard.read(selection), promise]);
        if (!valid()) Ed.quietQuit();
        return apply(text);
      } finally { pending.delete(resolve); }
    },
  };
}
function readClipboard(selection: EdClipboardSelection): Promise<string | null>;
function readClipboard<T>(selection: EdClipboardSelection, apply: (text: string | null) => T): Promise<T>;
async function readClipboard(selection: EdClipboardSelection, apply: (text: string | null) => unknown = text => text) {
  const f = E.frame, clipboard = f?.backend?.clipboard;
  if (!f || !clipboard || (selection === 'primary' && !clipboard.primary)) return apply(null);
  return clipboardDestination(f, clipboard).read(selection, apply);
}
function yankClipboardText(text: string | null) {
  if (text) { Ed.checkRO(E.current); Ed.yankText(text); }
}

/* ---------- input: what a backend reports, as the page's frame wiring does it (wire in editor-prims) ----------
   input(f, ev) takes one event in cell terms:
     {type: 'key', key}                     an Emacs key description ("C-x", "M-f", "<up>", "a")
     {type: 'paste', text}                  pasted text (bracketed paste), yanked as one insertion
     {type: 'focus', focused}               the window system's focus came or went
     {type: 'mouse', action, x, y, button}  action down, drag, up or wheel (dy: +1 down, -1 up), button 0 = left
                                            native devices also send cellX (fractional column) and cancel on capture loss
     {type: 'resize'}                       backend.size() changed */
const WHEEL_LINES = 3;
function input(f: EdFrame, ev: EdDisplayEvent) {
  if (!f || !f.backend || !ev) return;
  const take = () => { if (E.frames.includes(f) && E.frame !== f) Ed.selectFrame(f); };
  const hook = (name: string) => { try { L.resetOps(); L.runHook(name); } catch (e) { Ed.reportError(e); } };
  switch (ev.type) {
    case 'key': {
      take();
      if (ev.key === '<cmd:system-clipboard-yank>' && f.backend.clipboard) {
        const pending = clipboardCohort(f);
        let text: string | null | undefined;
        Ed.feedClipboardCommand({
          name: 'system-clipboard-yank',
          valid: () => E.frame === f && clipboardRequests.get(f) === pending,
          async run() {
            Ed.checkRO(E.current);
            if (text !== undefined) return yankClipboardText(text);
            return readClipboard('clipboard', value => yankClipboardText(text = value));
          },
        });
      } else Ed.feedKey(ev.key, true, f, true);
      return;
    }
    case 'paste': if (!ev.text) return; take(); E.pasteText = ev.text; Ed.feedKey('<cmd:clipboard-yank>'); return;
    case 'focus': {
      f.focused = !!ev.focused;
      if (f.focused) take();
      else { gestures.delete(f); f._mouse = undefined; }
      hook(f.focused ? 'focus-in-hook' : 'focus-out-hook'); Ed.frameEvent(f.focused ? 'focus' : 'blur', f); redraw(f); return;
    }
    case 'resize':
      gestures.delete(f); f._mouse = undefined; f._layout = undefined;
      if (E.frame === f) hook('window-configuration-change-hook');
      redraw(f); return;
    case 'mouse': mouse(f, ev, take); return;
  }
}

/* A slider may wrap. Project onto the closest visible fragment, with its offset in the full track. */
function sliderRatio(r: DispRect, widget: EdWidgetView, ev: DispMouseEvent) {
  let track: DispWidgetHit['track'], distance = Infinity;
  for (const row of r.map) {
    const dy = Math.abs(row.y - ev.y);
    if (dy >= distance) continue;
    const hit = row.widgets?.find(h => h.widget === widget && h.track);
    if (!hit) continue;
    track = hit.track; distance = dy;
    if (!dy) break;
  }
  if (!track) return undefined;
  const x = ev.cellX !== undefined && Number.isFinite(ev.cellX) ? ev.cellX : ev.x + 0.5;
  return Math.max(0, Math.min(1, (track.i + x - track.x - 0.5) / (SLIDER_CELLS - 1)));
}
function moveGesture(f: EdFrame, drag: DispGesture, ev: DispMouseEvent) {
  const at = ev.cancel ? null : hitAt(f, drag.x, drag.y), lay = f._layout as DispLayout | undefined;
  const old = drag.rect;
  if (at?.area !== 'widget' || !lay || E.frame !== f || E.mini || f.mini || f.tab !== drag.tab || f.wroot !== drag.root ||
      lay.cols !== drag.cols || lay.rows !== drag.rows || at.control.widget !== drag.widget) {
    gestures.delete(f); redraw(f); return;
  }
  const r = at.rect;
  if (r.win !== old.win || r.b !== old.b || r.version !== old.version || r.folds !== old.folds || r.start !== old.start ||
      r.horizontal !== old.horizontal || r.x !== old.x || r.y !== old.y || r.w !== old.w || r.h !== old.h ||
      !globalThis.EdWidgets.at(r.b, drag.line)?.includes(drag.widget)) {
    gestures.delete(f); redraw(f); return;
  }
  const moving = drag.ratio !== undefined || ev.x !== drag.x || ev.y !== drag.y;
  const ratio = drag.widget.kind === 'slider' && moving ? sliderRatio(r, drag.widget, ev) : undefined;
  if (ev.action === 'drag') {
    if (ratio === undefined) return;
    const oldRatio = drag.ratio ?? drag.widget.ratio ?? 0;
    drag.ratio = ratio;
    if (Math.round(ratio * (SLIDER_CELLS - 1)) !== Math.round(oldRatio * (SLIDER_CELLS - 1))) redraw(f);
    return;
  }
  gestures.delete(f); redraw(f);
  if (ratio !== undefined) { globalThis.EdWidgets.use(f, r.win, drag.widget, ratio); return; }
  const up = hitAt(f, ev.x, ev.y);
  if (up?.area === 'widget' && up.rect === r && up.control.widget === drag.widget) {
    globalThis.EdWidgets.use(f, r.win, drag.widget, 'activate');
  }
}
/* COUNT visible lines of window W from FROM, wrapped to COLS cells as the window shows its text. */
function wrappedLines(w: EdWindow, st: EdWindowState, cols: number, from: number, count: number) {
  return Ed.renderBuffer(w.buffer, { ...st.opts, runs: true, html: false, from, count, excerptCols: cols, cache: w._mcache }).map(line => {
    const long = st.nowrap ? undefined : longWrap(line, cols), rows = long ? [] : wrap(glyphsOf(line), cols, st.nowrap);
    return { line, long, rows, count: long?.count ?? rows.length, at: (i: number) => line.o + ((long?.row(i) ?? rows[i])[0]?.p ?? 0) };
  });
}
/* The wheel moves window W by N rows of the screen: a wrapped line may start above the window. W's point goes to the
   nearest row when it is left outside, so that the next draw need not scroll back. */
function wheel(f: EdFrame, w: EdWindow, n: number) {
  const b = w.buffer, st = Ed.windowState(w), r = (f._layout as DispLayout).rects.find(r => r.win === w)!;
  const cols = textWidth(r.w, st), room = r.h - 1;
  if (st.nowrap) Ed.scrollWindow(w, n);
  else {
    const top = Ed.vLineNo(b, w.start), from = Math.max(1, top + Math.min(0, n));
    const lines = wrappedLines(w, st, cols, Ed.vLineStart(b, from), Math.abs(n) + 1);
    let k = top - from, row = hiddenRows(w, lines[k]) + n;
    while (row < 0 && k > 0) row += lines[--k].count;
    while (row >= lines[k].count && k + 1 < lines.length) row -= lines[k++].count;
    row = Math.max(0, Math.min(row, lines[k].count - 1));
    w.start = Ed.vLineStart(b, from + k);
    w._wrapStart = row ? { line: w.start, gap: lines[k].at(row), version: b.ver } : undefined;
  }
  const selected = f.sel === w, pt = selected ? b.pt : w.pt;
  if (selected && E.mini) return;
  let to = -1, row = 0;
  for (const l of wrappedLines(w, st, cols, w.start, room)) {
    if (!row && to < 0) row = -hiddenRows(w, l);
    const cursor = !l.line.cl ? -1 : l.long?.cursor ?? l.rows.findIndex(gl => gl.some(x => x.cur));
    if (cursor >= 0 && row + cursor >= 0 && row + cursor < room) return;
    if (to < 0) to = l.at(-row);
    if (pt < to) break;
    row += l.count;
    if (row >= room) { to = l.at(l.count - 1 - (row - room)); break; }
    to = l.line.o;
  }
  to = Math.max(to, 0);
  if (selected) { b.pt = to; H.clampPoint?.(b); } else w.pt = to;
}
function mouse(f: EdFrame, ev: DispMouseEvent, take: () => void) {
  const st = f._mouse || (f._mouse = { from: null, win: null, dragged: false });
  const clipboard = f.backend!.clipboard, button = ev.button ?? 0;
  const drag = gestures.get(f);
  if (drag && button === 0 && (ev.action === 'drag' || ev.action === 'up')) { moveGesture(f, drag, ev); return; }
  if (ev.action === 'up') {
    if (clipboard && button !== 0) return;
    if (!ev.cancel && clipboard?.primary && st.dragged && st.win === f.sel && E.frame === f && !E.mini) {
      const b = st.win!.buffer;
      if (b.markActive && b.mark !== null && Ed.yankState(b) === E) {
        const lo = Math.min(b.mark, b.pt), hi = Math.max(b.mark, b.pt);
        const text = b.rope.slice(lo, b.visual === 'char' ? hi + 1 : hi);
        if (text) clipboard.write('primary', text);
      }
    }
    st.from = null; st.win = null; st.dragged = false; return;
  }
  const at = hitAt(f, ev.x, ev.y);
  if (ev.action === 'wheel') {
    const w = at && at.window; if (!w || !ev.dy) return;
    if (globalThis.EdSideDiff?.scroll(w, ev.dy * WHEEL_LINES)) { Ed.frameRender(); return; }
    wheel(f, w, ev.dy * WHEEL_LINES);
    Ed.frameRender(); return;
  }
  if (ev.action === 'drag') {
    if (st.from === null || !at || at.window !== st.win || at.area !== 'text' || E.frame !== f) return;
    const b = st.win!.buffer;
    if (H.mouseDrag) H.mouseDrag(b, st.from, at.pos);
    else { b.mark = st.from; b.pt = at.pos; b.markActive = at.pos !== st.from; }
    st.dragged = true;
    Ed.render(); return;
  }
  if (ev.action !== 'down') return;
  if (at?.area === 'tab' && (button === 0 || button === 1)) {
    st.from = null; st.win = null; st.dragged = false;
    if (E.mini || f.mini) return;
    take();
    if (E.frame === f) Ed.tabs.click(at.tab, button);
    return;
  }
  if (button !== 0 && !(button === 1 && clipboard?.primary)) return;
  take();
  if (E.mini || !at || !at.window) return;
  if (at.area === 'widget') {
    st.from = null; st.win = null; st.dragged = false;
    if (button !== 0 || !f.backend!.gui || f.mini || E.frame !== f) return;
    const lay = f._layout as DispLayout, { control, rect } = at;
    const { widget, track } = control, line = Ed.bol(rect.b.rope, widget.end - 1);
    if (!globalThis.EdWidgets.at(rect.b, line)?.includes(widget)) return;
    const captured: DispGesture = { rect, tab: lay.tab, root: lay.root, widget, line, x: ev.x, y: ev.y, cols: lay.cols, rows: lay.rows };
    if (track && ev.x >= track.x && ev.x < track.x + track.w) captured.ratio = sliderRatio(rect, widget, ev);
    gestures.set(f, captured); redraw(f); return;
  }
  if (button === 1 && (at.area !== 'text' || E.frame !== f || !Ed.windowList().includes(at.window))) return;
  if (at.window !== f.sel) Ed.selectWindow(at.window);
  if (at.area !== 'text') { Ed.render(); return; }
  const b = at.window.buffer;
  if (b.excerptList) Ed.invalidateInputTarget();
  if (button === 1) {
    b.pt = at.pos;
    const destination = clipboardDestination(f, clipboard!);
    Ed.feedClipboardCommand({
      name: 'primary-yank', valid: destination.valid,
      run() {
        Ed.checkRO(b);
        return destination.read('primary', yankClipboardText);
      },
    });
    Ed.render();
    return;
  }
  if (E.isearch) E.isearch = null;
  const cursors = ev.meta && globalThis.EdCursors;
  if (cursors) {
    st.from = null; st.win = null;
    cursors.toggle(at.window, at.pos); Ed.render(); return;
  }
  if (H.mouseDown) H.mouseDown(b, at.pos, { button: 0, shiftKey: !!ev.shift, ctrlKey: !!ev.ctrl, altKey: !!ev.meta });
  else { b.pt = at.pos; b.markActive = false; }
  st.from = at.pos; st.win = at.window; st.dragged = false; Ed.frameEvent('point', f, b); Ed.render();
}

Ed.display = { PALETTE, FACES, resolveFace, parseColor, charWidth, strWidth, cut, clip, glyphsOf, wrap, textColumns, textRoom, wrapBreak, pageTextLayout, windowRects, fits, resizeWindow, fitWindow, balanceWindows, frameModel, posAt, redraw, setTheme, themeOf, input, readClipboard, cancelClipboard };
})();
