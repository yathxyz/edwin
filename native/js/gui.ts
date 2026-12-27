/* The window (DT2): what main.ts uses instead of the terminal when edwin runs with --gui.

   The frame is the same model frame (display.ts); its backend hands each model to the window (__n.guiDraw,
   drawn by native/src/gui). The window's events come back as JSON (__native.gui): keys arrive as the
   browser's keydown does, key and code and modifiers, and are named by the core's own Ed.keyName, so a key means
   in the window what it means on the page; text from an input method arrives whole; mouse, focus and resize
   are display.ts's input events already. Clipboard and image replies resolve pending reads without touching input. */
(function () {
'use strict';
const N = globalThis.__n;
/* What the window sends (native/src/gui), as JSON: a keydown, an input method's text, the close button, a
   dropped file, or a display event. */
type GuiWindowEvent = ({ type: 'key' } & Parameters<EdGuiApi['keydown']>[0]) | { type: 'text'; text?: unknown } | { type: 'close' } | { type: 'drop'; path?: unknown }
  | { type: 'clipboard'; id: number; text: string | null; replaced?: boolean }
  | { type: 'image'; request: number; result: EdInlineImageLoadResult }
  | { type: 'zoom'; steps: number }
  | { type: 'reduced-motion'; reduced: boolean }
  | { type: 'hidden'; hidden: boolean }
  | (Extract<EdDisplayEvent, { type: 'mouse' | 'resize' }> & { grid: number })
  | Exclude<EdDisplayEvent, { type: 'key' | 'mouse' | 'resize' }>;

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

/* The native worker resolves each request after it has finished or reaped its reader. */
let clipboardId = 0;
const clipboardReads = new Map<number, (text: string | null) => void>();
const clipboard: EdDisplayClipboard = {
  read: selection => {
    const { promise, resolve } = Promise.withResolvers<string | null>();
    const id = ++clipboardId;
    const finish = (text: string | null) => { clipboardReads.delete(id); resolve(text); };
    clipboardReads.set(id, finish);
    try { N.guiAction(`${selection}-read`, String(id)); } catch (e) { finish(null); }
    return promise;
  },
  write: (selection, text) => N.guiAction(selection, text),
};

let imageRequest = 0;
const imageReads = new Map<number, (result: EdInlineImageLoadResult) => void>();

function loadImage(path: string): Promise<EdInlineImageLoadResult> {
  const { promise, resolve } = Promise.withResolvers<EdInlineImageLoadResult>();
  const request = ++imageRequest;
  const finish = (result: EdInlineImageLoadResult) => { imageReads.delete(request); resolve(result); };
  imageReads.set(request, finish);
  try { N.guiLoadImage(request, path); }
  catch (e) { finish({ error: String(e) }); }
  return promise;
}

const FONT_SIZE_KEY = 'edwin:gui-font-size';
function fontPixels(px: number) { return Math.max(6, Math.min(72, px)); }

function bindScaleKeys() {
  const { Ed, L } = globalThis, map = L.get('global-map') as EdKeymap;
  for (const key of ['C-=', 'C-+', 'C--', 'C-0']) {
    if (Ed.lookupIn(map, [key]) === undefined) Ed.defineKey(map, key, L.intern('text-scale-adjust'));
  }
}

function screen(): EdGuiScreen {
  const launch = N.guiSize();
  let requested = launch?.fontPx ?? 14, baseline = requested, storage: EdHostStorage | undefined;
  let echoTimer: number | undefined;
  const fitting = (px: number) => Math.min(px, N.guiSize()?.maxFontPx ?? 72);
  const set = (px: number) => {
    if (px !== requested) {
      N.guiAction('font-size', String(px));
      requested = px;
    }
  };
  return {
    backend: {
      tty: false, gui: true,
      clipboard: { ...clipboard, primary: launch?.primarySelection === true },
      loadImage,
      releaseImage: id => N.guiAction('image-release', String(id)),
      fontScale: {
        get current() { return fitting(requested); },
        get baseline() { return baseline; },
        set(px, frame) {
          if (!Number.isNaN(px)) {
            set(fitting(fontPixels(px)));
            storage?.set(FONT_SIZE_KEY, String(requested));
          }
          const Ed = globalThis.Ed, notice = `Text size: ${+fitting(requested).toFixed(2)} px`;
          Ed.withFrame(frame, () => Ed.message(notice));
          Ed.scheduleRender();
          clearTimeout(echoTimer);
          echoTimer = setTimeout(() => {
            if (frame.echo === notice) { frame.echo = ''; Ed.scheduleRender(); }
          }, 1500);
        },
      },
      size: () => { const s = N.guiSize(); return s ? { cols: s.cols, rows: s.rows } : { cols: 80, rows: 24 }; },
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
    bindScaleKeys,
    restoreFont(host) {
      storage = host.storage;
      if (launch?.fontOverride) return;
      const configured = parseFloat(host.page.getVar('text-size'));
      if (Number.isFinite(configured)) { baseline = fontPixels(configured); set(baseline); return; }
      const saved = parseFloat(storage.get(FONT_SIZE_KEY) ?? '');
      if (Number.isFinite(saved)) set(fontPixels(saved));
    },
    theme: () => { const s = N.guiSize(); return s && s.theme ? s.theme : null; },
    iconify: () => N.guiAction('iconify'),
  };
}

/* A keydown as the page's frame gets it, for Ed.keyName. altGraph: the window found that Control and Alt made the
   character (AltGr), so the key is the character, as on the page. */
const keydown = (ev: Parameters<EdGuiApi['keydown']>[0]): EdKeyEvent => ({
  key: String(ev.key), code: String(ev.code || ''), isComposing: false,
  ctrlKey: !!ev.ctrlKey, altKey: !!ev.altKey, shiftKey: !!ev.shiftKey, metaKey: !!ev.metaKey,
  getModifierState: (m: string) => m === 'AltGraph' && !!ev.altGraph,
});
const charKey = (ch: string) => (ch === ' ' ? 'SPC' : ch === '\n' || ch === '\r' ? 'RET' : ch === '\t' ? 'TAB' : ch);

/* One event from the window (JSON) for FRAME. ON holds what the program decides: close (the window's close
   button), drop (a file dropped on the window) and, when it takes them itself, input (keys and the mouse). */
let clipboardWarned = false;
function handle(json: string, frame: EdFrame, on: Parameters<EdGuiApi['handle']>[2]) {
  let ev: GuiWindowEvent;
  try { ev = JSON.parse(json); } catch (e) { return; }
  const Ed = globalThis.Ed, D = Ed.display, input = on.input ?? ((ev: EdDisplayEvent) => D.input(frame, ev));
  switch (ev.type) {
    case 'key': {
      const e = keydown(ev);
      const paste = e.shiftKey && !e.altKey && !e.metaKey
        && (e.ctrlKey ? e.code === 'KeyV' : e.key === 'Insert');
      const zoom = e.ctrlKey && !e.altKey && !e.metaKey && /^[=+\-0]$/.test(e.key);
      const k = paste ? '<cmd:system-clipboard-yank>' : zoom ? `C-${e.key}` : Ed.keyName(e);
      if (k) input({ type: 'key', key: k });
      return;
    }
    case 'text': for (const ch of String(ev.text || '')) input({ type: 'key', key: charKey(ch) }); return;
    case 'zoom': {
      const font = frame.backend?.fontScale;
      if (font) font.set(font.current + ev.steps, frame);
      return;
    }
    case 'reduced-motion': Ed.jobActivity?.setNativeReduced(ev.reduced); return;
    case 'hidden': frame.backend!.hidden = ev.hidden; Ed.jobActivity?.settings(); return;
    case 'resize':
      if (ev.grid !== N.guiSize()?.grid) return;
      // Native mouse coordinates use the new metrics before the next scheduled frame.
      D.input(frame, { type: 'resize' });
      Ed.renderFrame(frame);
      return;
    case 'mouse':
      if (ev.grid === N.guiSize()?.grid) input(ev);
      return;
    case 'image': imageReads.get(ev.request)?.(ev.result); return;
    case 'clipboard': {
      const finish = clipboardReads.get(ev.id);
      if (!finish) return;
      if (ev.replaced && !clipboardWarned) {
        clipboardWarned = true;
        Ed.withFrame(frame, () => Ed.message('Clipboard text contained invalid Unicode; replaced malformed input'));
        Ed.scheduleRender();
      }
      finish(typeof ev.text === 'string' ? ev.text : null);
      return;
    }
    case 'close': D.cancelClipboard(frame); on.close(); return;
    case 'drop': on.drop(Array.isArray(ev.path) ? ev.path.map(unit => String.fromCharCode(unit)).join('') : String(ev.path)); return;
    default: D.input(frame, ev);
  }
}

globalThis.EdGui = { screen, handle, keydown, withWidths, installSettings };
if (typeof module !== 'undefined') module.exports = globalThis.EdGui;
})();
