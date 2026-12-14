/* Transcript interaction is entirely structural. Markdown only supplies faces: headings, fences and paths
   inside an agent's text cannot manufacture command targets. Fold choices live in this runtime, not edwind. */
globalThis.Ed.installAgentTranscript = function (steer: boolean) {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E, H = Ed.hooks;
const { CMD, signal, intern } = L;
const MODE = 'agent-transcript-mode';
type Wire = Record<string, unknown>;
interface Span extends Wire {
  id: string; seq: number; kind: string; start: number; end: number;
  foldStart?: number; foldEnd?: number; folded?: boolean;
  hasBlocks?: boolean; locations?: Wire[]; diffs?: Wire[];
}
interface Meta extends Wire { sid: string; epoch: number; head: number; spans: Span[] }
interface Presentation { meta: Meta; ver: number; serial: number; choices: Map<string, boolean> }
const presentations = new WeakMap<EdBuffer, Presentation>();
const object = (x: unknown): x is Wire => !!x && typeof x === 'object' && !Array.isArray(x);
const isMeta = (x: unknown): x is Meta => object(x) && typeof x.sid === 'string' && typeof x.epoch === 'number' && Array.isArray(x.spans);
const oneLine = (x: unknown) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
function metadata(b: EdBuffer = E.current): Meta | null {
  const p = presentations.get(b);
  if (p && (typeof b.sver !== 'number' || p.ver === b.sver)) return p.meta;
  const v = b.meta?.locals?.agentSession;
  return typeof b.sver !== 'number' && isMeta(v) ? v : null;
}
function needMeta(b: EdBuffer = E.current): Meta { return metadata(b) || signal('user-error', 'Not an agent transcript') as never; }
function spanAt(b: EdBuffer = E.current, position = b.pt): Span | null {
  const spans = metadata(b)?.spans;
  if (!spans) return null;
  let lo = 0, hi = spans.length;
  while (lo < hi) { const m = (lo + hi) >>> 1; if (spans[m].start <= position) lo = m + 1; else hi = m; }
  const s = spans[lo - 1]; return s && position < s.end ? s : null;
}
function folds(b: EdBuffer, p: Presentation) {
  const list: EdFold[] = [];
  for (const s of p.meta.spans) {
    const from = s.foldStart, to = s.foldEnd;
    if (typeof from !== 'number' || typeof to !== 'number' || from < 0 || to <= from || to >= b.rope.length) continue;
    if (p.choices.get(s.id) ?? s.folded === true) list.push({ s: from, e: to });
  }
  Ed.setBufferFolds(b, list);
}
function install(b: EdBuffer, m: Meta, ver: number) {
  if (typeof b.sver === 'number' && ver !== b.sver) return;
  const old = presentations.get(b), p: Presentation = { meta: m, ver, serial: (old?.serial ?? 0) + 1, choices: old?.meta.epoch === m.epoch ? old.choices : new Map() };
  presentations.set(b, p);
  b.readOnly = true; if (b.evilState === undefined) b.evilState = 'motion';
  folds(b, p);
}
function presentation(b: EdBuffer): Presentation {
  const m = needMeta(b); let p = presentations.get(b);
  if (!p || p.meta !== m) { install(b, m, b.sver ?? b.ver); p = presentations.get(b); }
  return p!;
}
const previousMeta = H.bufferMeta;
H.bufferMeta = (b, locals, ver) => {
  if (previousMeta) previousMeta(b, locals, ver);
  if (isMeta(locals.agentSession)) install(b, locals.agentSession, ver);
};

/* ---------- views and span pages for scm/agent-transcript.scm ----------
   A view names what a frame displays: the buffer, sid and epoch. It holds nothing the host must end. Scheme gets
   pages of at most 64 span records tagged with the publication serial, labels of at most 256 units with controls
   blanked, and one-based positions. Fold choices stay here, keyed by span id, so a live publication reapplies them. */
interface View { frame: object; buffer: EdBuffer; sid: string; epoch: number; tool?: { seq: number; locations: Wire[] }; __print(): string }
const views = new WeakSet<object>(), PAGE = 64;
const label = (x: unknown) => oneLine(x).slice(0, 256);
const one = (n: unknown) => (typeof n === 'number' ? n + 1 : false);
const foldable = (s: Span) => typeof s.foldStart === 'number' && typeof s.foldEnd === 'number';
const frameLive = (f: object) => f === E.implicit || E.frames.includes(f as EdFrame);
const count = (x: unknown) => (Number.isInteger(x) && (x as number) >= 0 ? x as number : signal('wrong-type-argument', 'Expected a non-negative integer', x as SchemeValue) as never);
function viewOf(x: SchemeValue): { v: View; p: Presentation } {
  if (!views.has(x as object)) return signal('wrong-type-argument', 'Expected an agent transcript view', x) as never;
  const v = x as unknown as View;
  if (!frameLive(v.frame)) return signal('user-error', 'The frame of this transcript view has closed') as never;
  if (!E.buffers.includes(v.buffer)) return signal('user-error', 'The buffer of this transcript view was killed') as never;
  const m = needMeta(v.buffer);
  if (m.sid !== v.sid || m.epoch !== v.epoch) return signal('user-error', 'The session in this transcript view was replaced; open it again') as never;
  return { v, p: presentation(v.buffer) };
}
const toolAt = (b: EdBuffer) => { const s = spanAt(b); return s?.kind === 'tool' ? s : null; };
const locationsOf = (s: Span | null) => (Array.isArray(s?.locations) ? s.locations.filter(l => object(l) && typeof l.path === 'string') : []).slice(0, PAGE);
L.D('agent-view', '[BUFFER]', 'The transcript BUFFER shows as #(VIEW SID EPOCH HEAD SERIAL), or #f. VIEW is bound to this frame, BUFFER and the displayed incarnation; SID is a label only.', ([x]: SchemeValue[]) => {
  const buffer = Ed.toBuffer(L.absent(x) ? false : x), m = metadata(buffer);
  if (!m) return false;
  const v: View = { frame: E.frame ?? E.implicit, buffer, sid: m.sid, epoch: m.epoch, __print: () => '#<agent-view>' };
  views.add(v);
  return [v as unknown as SchemeValue, label(m.sid), m.epoch, m.head, presentation(buffer).serial];
});
L.D('agent-spans', 'VIEW FROM COUNT [KIND]', 'Up to 64 span records from index FROM, or with a negative COUNT before FROM, nearest first, as #(SERIAL TOTAL RECORDS NEXT). With KIND, only spans of that kind. NEXT continues the page, or is #f. A record is #(INDEX SEQ KIND START END FOLD-START FOLD-END FOLDED? LOCATIONS DIFFS); INDEX names the span at SERIAL, and FOLD-START and FOLD-END are #f when the span does not fold.', ([x, from, n, kind]: SchemeValue[]) => {
  const { p } = viewOf(x), spans = p.meta.spans, back = typeof n === 'number' && n < 0, want = Math.min(count(back ? -n : n), PAGE);
  const only = L.absent(kind) ? null : L.S.sym(kind).name, records: SchemeValue[] = [];
  let k = Math.min(count(from), spans.length) - (back ? 1 : 0);
  for (; records.length < want && k >= 0 && k < spans.length; k += back ? -1 : 1) {
    const s = spans[k], f = foldable(s);
    if (only !== null && s.kind !== only) continue;
    records.push([k, s.seq, intern(label(s.kind)), s.start + 1, s.end + 1, f ? s.foldStart! + 1 : false, f ? s.foldEnd! + 1 : false,
      f && (p.choices.get(s.id) ?? s.folded === true), Array.isArray(s.locations) ? s.locations.length : 0, Array.isArray(s.diffs) ? s.diffs.length : 0]);
  }
  return [p.serial, spans.length, records, back ? (k >= 0 ? k + 1 : false) : (k < spans.length ? k : false)];
});
L.D('agent-fold', 'VIEW SERIAL CHOICES', 'Close or open the spans of CHOICES, a list of (INDEX . CLOSED?), read at SERIAL. Returns #t, or stale when the transcript was published since.', ([x, serial, choices]: SchemeValue[]) => {
  const { v, p } = viewOf(x);
  if (serial !== p.serial) return intern('stale');
  const wanted = L.arr(choices).map(c => {
    const s = c instanceof L.Pair && Number.isInteger(c.car) ? p.meta.spans[c.car as number] : undefined;
    return s && foldable(s) ? [s.id, L.truthy((c as SchemePair).cdr)] as const : signal('user-error', 'No foldable transcript block at that index', c) as never;
  });
  for (const [id, closed] of wanted) p.choices.set(id, closed);
  folds(v.buffer, p); Ed.scheduleRender(); return true;
});
L.D('agent-fold-all', 'VIEW CLOSED?', 'Close, or open, every span of VIEW that folds.', ([x, closed]: SchemeValue[]) => {
  const { v, p } = viewOf(x);
  for (const s of p.meta.spans) if (foldable(s)) p.choices.set(s.id, L.truthy(closed));
  folds(v.buffer, p); Ed.scheduleRender(); return true;
});
L.D('agent-tool', 'VIEW', 'The tool at point in VIEW as #(SEQ LOCATIONS DIFFS), or #f. At most 64 locations #(PATH LINE) and 64 diffs #(PATH OLD-START OLD-END NEW-START NEW-END); a missing line or position is #f.', ([x]: SchemeValue[]) => {
  const { v } = viewOf(x), s = toolAt(v.buffer);
  if (!s) return false;
  // agent-visit-location resolves an index against this list, the one Scheme was shown.
  v.tool = { seq: s.seq, locations: locationsOf(s).map(l => ({ ...l })) };
  return [s.seq, v.tool.locations.map(l => [label(l.path), typeof l.line === 'number' ? l.line : false]),
    (Array.isArray(s.diffs) ? s.diffs : []).slice(0, PAGE).map(d => [label(d.path), one(d.oldStart), one(d.oldEnd), one(d.newStart), one(d.newEnd)])];
});
/* The view, the tool at point and the location come from the host, never from Scheme: before the hub is asked and
   again once it answers. INDEX picks from the list agent-tool showed on this view. */
function visiting(x: SchemeValue, seq: SchemeValue): View {
  const { v } = viewOf(x);
  if (v.frame !== (E.frame ?? E.implicit) || v.buffer !== E.current) return signal('user-error', 'This view is not the selected transcript') as never;
  if (toolAt(v.buffer)?.seq !== seq || v.tool?.seq !== seq) return signal('user-error', 'Point is no longer on that tool') as never;
  return v;
}
Ed.blockingEditorPrimitive('agent-visit-location', 'VIEW SEQ INDEX', 'Visit location INDEX, as agent-tool gave it on VIEW, of tool SEQ, the tool at point in VIEW, the selected transcript. Returns #f.', async ([x, seq, index]) => {
  const v = visiting(x, seq), location = v.tool!.locations[Number.isInteger(index) ? index as number : -1];
  if (!location) return signal('user-error', 'The tool at point has no such location');
  const value = await Ed.agentSessions.rpc('agent-session-location', [{ sid: v.sid, epoch: v.epoch, seq, location }]);
  const id = typeof value === 'string' ? value : object(value) && typeof value.id === 'string' ? value.id : null;
  if (!id) return signal('user-error', 'No file returned for this tool location');
  visiting(x, seq);
  const target = await Ed.agentSessions.show(id);
  const n = typeof location.line === 'number' ? Math.max(1, Math.trunc(location.line)) : 1;
  target.pt = Ed.lineStartB(target, n);
  if (typeof location.column === 'number') target.pt = Ed.posAtColumn(target.rope, target.pt, Math.max(0, Math.trunc(location.column) - 1));
  Ed.scheduleRender(); return false;
});
L.D('%agent-show-diff', 'VIEW SEQ TEXT', 'Show TEXT, the diffs of tool SEQ in VIEW, in its read-only Markdown buffer (internal).', ([x, seq, text]: SchemeValue[]) => {
  const { v } = viewOf(x), b = Ed.getBufferCreate(`*Agent Diff: ${v.sid}: ${count(seq)}*`);
  b.mode = 'markdown-mode'; b.text = L.S.str(text); b.readOnly = true; b.modified = false; Ed.clearUndo(b); b.pt = 0; b.evilState = 'motion';
  Ed.popToBuffer(b, true); Ed.scheduleRender(); return false;
});
/* A draft's target from a view of this frame: the incarnation it displays, never a reported session. */
function target(x: SchemeValue): { sid: string; epoch: number } {
  const { v } = viewOf(x);
  if (v.frame !== (E.frame ?? E.implicit)) return signal('user-error', 'This transcript view belongs to another frame') as never;
  if (needMeta(v.buffer).observed === true) return signal('user-error', 'Reported session is read-only and cannot be steered') as never;
  return { sid: v.sid, epoch: v.epoch };
}
/* The prompt at or before point in VIEW, which the selected window shows: a redefined key cannot recall elsewhere. */
function recalled(x: SchemeValue): { sid: string; epoch: number; seq: number } {
  const t = target(x), b = (x as unknown as View).buffer;
  if (E.sel?.buffer !== b) return signal('user-error', 'This view is not the selected transcript') as never;
  const s = needMeta(b).spans.findLast(s => s.kind === 'prompt' && s.start <= b.pt);
  if (!s || !s.hasBlocks) return signal('user-error', 'No earlier prompt to recall') as never;
  return { ...t, seq: s.seq };
}

Ed.modeParents.set(MODE, 'markdown-mode'); Ed.MODE_NAMES[MODE] = 'Agent Transcript';
CMD(MODE, '', '', 'Use structural read-only agent transcript commands and Markdown fontification.', () => {
  const b = E.current; Ed.switchMajorMode(b, MODE); b.readOnly = true; b.evilState = 'motion'; return false;
});
{
  const map = new Ed.Keymap(MODE + '-map'); L.set(MODE + '-map', map);
  E.aux.set(MODE + ':motion', map); E.aux.set(MODE + ':normal', map);
  for (const [key, cmd] of [
    ['g r', 'agent-sessions-refresh'], ['q', 'quit-window'],
    ...(steer ? [['P', 'agent-session-quick-prompt'], ['c', 'agent-session-cancel'], ['!', 'agent-session-answer'],
      ['m', 'agent-session-mode'], ['o', 'agent-session-config']] : []),
  ]) {
    Ed.defineKey(map, key, intern(cmd));
  }
}
/* Touch only takes over the text surface of an agent view. Modelines, other buffers and physical
   mouse input stay with the editor's ordinary DOM handlers, including on hybrid devices. */
const anchors = new WeakMap<EdWindow, { buffer: EdBuffer; point: number; ver: number; start: number }>();
const windowPoint = (w: EdWindow) => w === (E.frame || E.implicit).sel ? w.buffer.pt : w.pt;
H.keepWindowStart = (w, selected) => {
  const a = anchors.get(w);
  if (!a) return false;
  if (!(selected && E.recenter) && w.buffer === a.buffer && w.buffer.ver === a.ver && windowPoint(w) === a.point && w.start === a.start) return true;
  anchors.delete(w); return false;
};
function wireTouch(f: EdFrame) {
  const root = f.el('windows'), win = root?.ownerDocument.defaultView;
  if (!root || !win) return;
  const on = <K extends keyof HTMLElementEventMap>(el: EventTarget, type: K, fn: (e: HTMLElementEventMap[K]) => void, opts: AddEventListenerOptions) => {
    el.addEventListener(type, fn as EventListener, opts); f.listeners.push([el, type, fn, opts]);
  };
  const hit = (x: number, y: number) => Ed.withFrame(f, () => {
    const w = Ed.windowAt(x, y), el = root.ownerDocument.elementFromPoint(x, y);
    if (!w?.view || !el || !w.view.contains(el)) return null;
    const locals = w.buffer.meta?.locals;
    if (!locals?.agentSession && !Ed.agentSessions.isList(w.buffer) && !locals?.agentPrompt && !presentations.has(w.buffer)) return null;
    const line = el.closest('.fold-ellipsis')?.closest<HTMLElement>('.ln');
    const pos = line ? Ed.eol(w.buffer.rope, +line.dataset.o!) : Ed.posFromPoint(x, y, w);
    return pos === null ? null : { w, pos, marker: !!line };
  });
  type Contact = { id: number; x: number; y: number; lastY: number; acc: number; w: EdWindow; moved: boolean; page: boolean };
  let contact: Contact | null = null;
  let lastTap: { time: number; x: number; y: number; w: EdWindow; line: number } | null = null;
  on(root, 'touchstart', e => {
    contact = null;
    if (e.touches.length !== 1) { lastTap = null; return; }
    const t = e.touches[0], at = hit(t.clientX, t.clientY);
    if (!at) { lastTap = null; return; }
    contact = { id: t.identifier, x: t.clientX, y: t.clientY, lastY: t.clientY, acc: 0, w: at.w, moved: false, page: false };
  }, { passive: true });
  on(root, 'touchmove', e => {
    const c = contact;
    if (!c) return;
    if (e.touches.length !== 1 || e.touches[0].identifier !== c.id) { contact = lastTap = null; return; }
    const t = e.touches[0], dx = t.clientX - c.x, dy = t.clientY - c.y, delta = c.lastY - t.clientY;
    c.lastY = t.clientY;
    if (!c.moved && Math.hypot(dx, dy) <= 8) return;
    if (!c.moved) { c.moved = true; lastTap = null; c.acc = -dy; c.page = Math.abs(dx) > Math.abs(dy); }
    else c.acc += delta;
    const w = c.w;
    if (c.page || !delta) return;
    if (!e.cancelable || (delta < 0 && w.start === 0) || (delta > 0 && (w.lastLine || 0) >= Ed.lineCountB(w.buffer))) { c.page = true; return; }
    e.preventDefault();
    const height = Ed.metrics(w).lh * Ed.frameScale(f), lines = Math.trunc(c.acc / height);
    if (lines) {
      c.acc -= lines * height; Ed.scrollWindow(w, lines);
      anchors.set(w, { buffer: w.buffer, point: windowPoint(w), ver: w.buffer.ver, start: w.start });
      Ed.frameRender();
    }
  }, { passive: false });
  on(root, 'touchend', e => {
    const c = contact; contact = null;
    if (!c || c.moved || e.touches.length) { lastTap = null; return; }
    const t = Array.from(e.changedTouches).find(t => t.identifier === c.id);
    if (!t || Math.hypot(t.clientX - c.x, t.clientY - c.y) > 8) { lastTap = null; return; }
    const at = hit(t.clientX, t.clientY);
    if (!at || at.w !== c.w) { lastTap = null; return; }
    e.preventDefault(); f.focus(); if (E.frame !== f) Ed.selectFrame(f);
    if (E.mini) { lastTap = null; return; }
    const { w, pos, marker } = at, b = w.buffer;
    if (w !== E.sel) Ed.selectWindow(w);
    if (E.isearch) E.isearch = null;
    if (H.mouseDown) H.mouseDown(b, pos, { button: 0, shiftKey: false, ctrlKey: false, altKey: false });
    else { b.pt = pos; b.markActive = false; }
    const line = Ed.bol(b.rope, pos), time = e.timeStamp;
    const twice = lastTap && time >= lastTap.time && time - lastTap.time <= 350 && w === lastTap.w && line === lastTap.line && Math.hypot(t.clientX - lastTap.x, t.clientY - lastTap.y) <= 24;
    lastTap = twice || marker ? null : { time, x: t.clientX, y: t.clientY, w, line };
    if (twice || marker) {
      const s = spanAt(b, pos);
      if (typeof s?.foldStart === 'number' && typeof s.foldEnd === 'number' && s.foldEnd > s.foldStart) {
        try { L.call('agent-session-toggle-fold', [b, pos + 1]); } catch (e) { Ed.reportError(e); }
      }
    }
    Ed.frameEvent('point', f, b); Ed.render();
  }, { passive: false });
  on(root, 'touchcancel', () => { contact = lastTap = null; }, { passive: true });
  on(win, 'scroll', () => { if (contact) { contact.moved = true; contact.page = true; } lastTap = null; }, { passive: true, capture: true });
  /* Cancelling touchend prevents the corresponding compatibility click. If the browser still sends
     one, ignore only events it identifies as touch-derived on our own text surface, never by time. */
  on(root, 'mousedown', e => {
    if ((e as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities?.firesTouchEvents && hit(e.clientX, e.clientY)) {
      e.preventDefault(); e.stopImmediatePropagation();
    }
  }, { capture: true });
}
const wire = H.wireFrame;
H.wireFrame = f => { wire?.(f); wireTouch(f); };
for (const f of E.frames) wireTouch(f);
Ed.agentTranscript = { install, target, recalled };
try { L.evalText("(require 'agent-transcript)"); } catch (e) { Ed.message(`Error in agent-transcript.scm: ${Ed.errorText(e)}`); }
};
