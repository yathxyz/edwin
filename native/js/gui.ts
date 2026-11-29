/* The window (DT2): what main.ts uses instead of the terminal when edwin runs with --gui.

   The frame is the same model frame (display.ts); its backend hands each model to the window (__n.guiDraw,
   drawn by native/src/gui). The window's events come back as JSON (__native.gui): keys arrive as the
   browser's keydown does, key and code and modifiers, and are named by the core's own Ed.keyName, so a key means
   in the window what it means on the page; text from an input method arrives whole; mouse, focus, paste and
   resize are display.ts's input events already. */
(function () {
'use strict';
const N = globalThis.__n;
/* What the window sends (native/src/gui), as JSON: a keydown, an input method's text, the close button, a
   dropped file, or a display event. */
type GuiWindowEvent = ({ type: 'key' } & Parameters<EdGuiApi['keydown']>[0]) | { type: 'text'; text?: unknown } | { type: 'close' } | { type: 'drop'; path?: unknown }
  | { type: 'clipboard-invalid' }
  | Exclude<EdDisplayEvent, { type: 'key' }>;

/* Each segment's character widths as display.ts counts them (charWidth), so the window lays characters out as the
   model did; a segment of characters below U+0300 needs none (each takes one cell). */
const NARROW = /^[\u0000-\u02ff]*$/;
function withWidths(m: EdDisplayModel) {
  const cw = globalThis.Ed.display.charWidth;
  for (const row of m.lines || []) for (const s of row) if (!NARROW.test(s.text)) s.cw = Array.from(s.text, ch => cw(ch.codePointAt(0)!));
  return m;
}

const cursorDuration = 'gui-cursor-duration';
const scrollDuration = 'gui-scroll-duration';
const selectionDuration = 'gui-selection-duration';
const focusDuration = 'gui-focus-duration';
const motionEnabled = 'gui-motion';
function installSettings() {
  globalThis.L.defvar(motionEnabled, true, 'Animate the native window unless the desktop requests reduced motion.');
  globalThis.L.defvar(cursorDuration, 80, 'Native window cursor animation in milliseconds; 0 snaps.');
  globalThis.L.defvar(scrollDuration, 100, 'Native window scrolling animation in milliseconds; 0 snaps.');
  globalThis.L.defvar(selectionDuration, 60, 'Native window selection fade in milliseconds; 0 snaps.');
  globalThis.L.defvar(focusDuration, 100, 'Native window modeline focus fade in milliseconds; 0 snaps.');
}

function duration(name: string, fallback: number) {
  const n = globalThis.L.get(name);
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.min(1000, n) : fallback;
}

function screen(): EdGuiScreen {
  return {
    backend: {
      tty: false, gui: true,
      size: () => { const s = N.guiSize(); return s ? { cols: Math.max(8, s.cols), rows: Math.max(3, s.rows) } : { cols: 80, rows: 24 }; },
      // The renderer consumes UTF-8 JSON; keep surrogateescape in editor state, not in drawn text.
      draw: m => N.guiDraw(JSON.stringify({
        ...withWidths(m),
        motion: {
          enabled: globalThis.L.get(motionEnabled) !== false,
          cursor: duration(cursorDuration, 80),
          scroll: duration(scrollDuration, 100),
          selection: duration(selectionDuration, 60),
          focus: duration(focusDuration, 100),
        },
      }, (_key, value) => typeof value === 'string' ? value.toWellFormed() : value)),
      bell: () => N.guiAction('bell'),
    },
    theme: () => { const s = N.guiSize(); return s && s.theme ? s.theme : null; },
    clipboard: s => N.guiAction('clipboard', s),
    iconify: () => N.guiAction('iconify'),
  };
}

/* A keydown as the page's frame gets it, for Ed.keyName. altGraph: the window found that Control and Alt made the
   character (AltGr on Windows-style layouts), so the key is the character, as on the page. */
const keydown = (ev: Parameters<EdGuiApi['keydown']>[0]): EdKeyEvent => ({
  key: String(ev.key), code: String(ev.code || ''), isComposing: false,
  ctrlKey: !!ev.ctrlKey, altKey: !!ev.altKey, shiftKey: !!ev.shiftKey, metaKey: !!ev.metaKey,
  getModifierState: (m: string) => m === 'AltGraph' && !!ev.altGraph,
});
const charKey = (ch: string) => (ch === ' ' ? 'SPC' : ch === '\n' || ch === '\r' ? 'RET' : ch === '\t' ? 'TAB' : ch);

/* One event from the window (JSON) for FRAME. ON holds what the program decides: close (the window's close
   button) and drop (a file dropped on the window). */
let clipboardWarned = false;
function handle(json: string, frame: EdFrame, on: { close(): void; drop(path: string): void }) {
  let ev: GuiWindowEvent;
  try { ev = JSON.parse(json); } catch (e) { return; }
  const Ed = globalThis.Ed, D = Ed.display;
  switch (ev.type) {
    case 'key': { const k = Ed.keyName(keydown(ev)); if (k) D.input(frame, { type: 'key', key: k }); return; }
    case 'text': for (const ch of String(ev.text || '')) D.input(frame, { type: 'key', key: charKey(ch) }); return;
    case 'close': on.close(); return;
    case 'drop': on.drop(Array.isArray(ev.path) ? ev.path.map(unit => String.fromCharCode(unit)).join('') : String(ev.path)); return;
    case 'clipboard-invalid':
      if (!clipboardWarned) {
        clipboardWarned = true;
        Ed.message('Clipboard text could not be decoded; nothing pasted');
      }
      return;
    default: D.input(frame, ev);
  }
}

globalThis.EdGui = { screen, handle, keydown, withWidths, installSettings };
if (typeof module !== 'undefined') module.exports = globalThis.EdGui;
})();
