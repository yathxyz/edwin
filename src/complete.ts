/* In-buffer completion, as corfu with cape does: a popup at point listing words from the open
   buffers (cape-dabbrev), in Scheme buffers the global names, and for a word that looks like a
   path the saved file names (cape-file). It opens on TAB, and by itself after a few characters
   of a word. Where a language server completes (lsp.ts, the source), its candidates come first, as
   eglot's capf comes before cape's: the words and file names only when it has none or fails. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, signal, truthy } = L;
const { D, CMD } = L;
const cur = () => E.current;
/* A candidate of the popup, and the text before point it completes. */
interface CompleteCand { text: string; score: number; ann: string }
type CompletePrefix = { start: number; text: string; file?: boolean };
/* The popup's element remembers the candidates and the key it was drawn for. */
interface CompletePopupEl extends HTMLElement { _cands?: unknown; _key?: string }

L.defvar('corfu-auto', true, 'Non-#f opens the completion popup by itself while typing.');
L.defvar('corfu-auto-prefix', 3, 'How many word characters are typed before the popup opens by itself.');
L.defvar('corfu-count', 10, 'How many candidates the popup shows at once.');
const SYM = /[\p{L}\p{N}_\-!?*<>=+\/.:]/u;
const WORD = /[\p{L}\p{N}_]/u;
function symbolChar(b: EdBuffer) { return Ed.isLisp(b) ? SYM : WORD; }
/* cape-file: a word with a / in it, or starting with ~ or ., names a file. A link type or key
   before it ([[file:roam/, path=roam/) is not part of the path. */
const PATH = /[^\s"'()\[\]{}<>`]/u;
/* No word or path is longer than this. Text that runs on without a break is not read to its start after every key, and
   nothing completes there. */
const PREFIX_MAX = 1024;
function pathPrefixAt(b: EdBuffer): CompletePrefix | null {
  const t = b.rope;
  let s = b.pt;
  const floor = b.restriction?.s ?? 0;
  while (s > floor && PATH.test(t.at(s - 1)!)) if (b.pt - --s > PREFIX_MAX) return null;
  let text = t.slice(s, b.pt);
  const k = Math.max(text.lastIndexOf(':'), text.lastIndexOf('='));
  if (k >= 0) { s += k + 1; text = text.slice(k + 1); }
  return text && /\/|^[~.]/.test(text) && !/^\.{1,2}$/.test(text) ? { start: s, text, file: true } : null;
}
function wordPrefixAt(b: EdBuffer): CompletePrefix | null {
  const t = b.rope, re = symbolChar(b), floor = b.restriction?.s ?? 0;
  let s = b.pt;
  if (EdOT.splitsPair(t, s)) return null;
  while (s > floor) {
    const p = s - (s > floor + 1 && EdOT.splitsPair(t, s - 1) ? 2 : 1);
    if (!re.test(t.slice(p, s))) break;
    s = p;
    if (b.pt - s > PREFIX_MAX) return null;
  }
  return s < b.pt ? { start: s, text: t.slice(s, b.pt) } : null;
}
/* What follows point in the word it stands in. */
function wordRest(b: EdBuffer, re: RegExp) {
  const text = b.rope.slice(b.pt, Math.min(b.restriction?.e ?? b.rope.length, b.pt + 256));
  let n = 0;
  for (const c of text) { if (!re.test(c)) break; n += c.length; }
  return text.slice(0, n);
}
function prefixAt(b: EdBuffer) { return pathPrefixAt(b) || wordPrefixAt(b); }
/* The prefix and its candidates, as the capfs run on the desktop: cape-file first, and when it has
   nothing (no saved file under that folder, as with call/c or foo/ba) cape-dabbrev and the global
   names on the word before point. MIN is the shortest prefix to complete. */
function completionAt(b: EdBuffer, min: number) {
  const p = pathPrefixAt(b);
  if (p && p.text.length >= min) { const cs = fileCandidates(p.text); if (cs.length) return { p, cs }; }
  const w = wordPrefixAt(b);
  if (w && w.text.length >= min) { const cs = candidates(b, w.text); if (cs.length) return { p: w, cs }; }
  return null;
}
/* Saved files that start with the path typed (a leading ./ or ~/ is dropped: the store has no directories). */
function fileCandidates(text: string) {
  const bare = text.replace(/^(\.\/|~\/)/, ''), lower = bare.toLowerCase(), out: CompleteCand[] = [];
  for (const f of Ed.Store.list()) if (f !== bare && f.toLowerCase().startsWith(lower)) out.push({ text: f, score: 0, ann: 'file' });
  return out.slice(0, 200);
}
/* Words near point (a small window around it) score best; then words of this buffer, then of the
   others, from per-buffer indexes refreshed in the background after edits. */
const SCAN = 4000;
function scanWords(t: string, re: RegExp, into: Set<string>, from?: number, to?: number) {
  const rx = new RegExp(re.source + '{3,}', 'gu'); rx.lastIndex = from || 0;
  let m: RegExpExecArray | null; const end = to === undefined ? t.length : to;
  while ((m = rx.exec(t)) && m.index < end && into.size < 50000) into.add(m[0]);
  return into;
}
/* The words near point, in three parts: the text before the line of point, the line itself and the
   text after it. Typing changes only the line, so the two other parts are scanned again only when
   their text changed (a word never spans a line break, so the union is the same). */
const near: { b: EdBuffer | null; re: RegExp | null; before: string; after: string; bw: Set<string> | null; aw: Set<string> | null } = { b: null, re: null, before: '', after: '', bw: null, aw: null };
function nearWords(b: EdBuffer, re: RegExp) {
  const r = b.rope, ls = Ed.bol(r, b.pt), le = Ed.eol(r, b.pt);
  const a = Ed.bol(r, Math.max(0, b.pt - SCAN)), z = Ed.eol(r, Math.min(r.length, b.pt + SCAN));
  const before = r.slice(a, ls), after = r.slice(le, z);
  if (near.b !== b || near.re !== re) { near.b = b; near.re = re; near.bw = near.aw = null; }
  if (near.bw === null || near.before !== before) { near.before = before; near.bw = scanWords(before, re, new Set()); }
  if (near.aw === null || near.after !== after) { near.after = after; near.aw = scanWords(after, re, new Set()); }
  const out = new Set(near.bw);
  scanWords(r.slice(ls, le), re, out);
  for (const w of near.aw) out.add(w);
  return out;
}
/* The global names with their lowercase forms, extended as names are defined (they are never removed). */
const gnames: [name: string, lower: string, box: SchemeBox][] = [];
function globalNames() {
  const g = L.S.globals;
  if (gnames.length !== g.size) { let i = 0; for (const [n, box] of g) { if (i++ < gnames.length) continue; gnames.push([n, n.toLowerCase(), box]); } }
  return gnames;
}
/* The index of each buffer comes from the worker pool (pool.ts): sorted, so a prefix is a binary
   search instead of a pass over every word of every buffer. */
const P = globalThis.EdPool;
function candidates(b: EdBuffer, prefix: string) {
  const lower = prefix.toLowerCase(), out: CompleteCand[] = [], re = symbolChar(b);
  /* The word point is in is no completion of itself: taken, it would stand before its own end. */
  const own = [prefix, prefix + wordRest(b, re)], seen = new Map<string, number>();
  for (const w of nearWords(b, re)) seen.set(w, 0);
  for (const buf of E.buffers) {
    if (buf.name.startsWith(' ') || buf.excerptList) continue;
    const d = buf === b ? 1 : 1e9;
    P.wordsWithPrefix(P.wordsIn(buf, symbolChar(buf).source), lower, (w: string) => { if (!seen.has(w)) seen.set(w, d); });
  }
  for (const [w, d] of seen) if (!own.includes(w) && w.toLowerCase().startsWith(lower)) out.push({ text: w, score: d, ann: '' });
  /* Edwin's own Scheme (not another Lisp, Racket's Scheme included) completes Edwin's global names too. */
  if (Ed.modeChain(b.mode).some(m => m === 'scheme-mode' || m === 'scheme-interaction-mode' || m === 'minibuffer-mode')) {
    for (const [n, nl, box] of globalNames()) {
      if (own.includes(n) || !nl.startsWith(lower)) continue;
      let v: SchemeValue; try { v = box.value; } catch (e) { continue; }
      if (v === undefined) continue;
      const ann = typeof v === 'function' ? ((v as SchemeProcedure).interactive !== undefined ? 'command ' : 'proc ') + ((v as SchemeProcedure).doc ? (v as SchemeProcedure).doc!.split('\n')[0] : '') : 'var ' + (L.S.gdoc.get(n) ? L.S.gdoc.get(n)!.split('\n')[0] : '');
      const k = out.findIndex(c => c.text === n);
      if (k >= 0) out[k].ann = ann; else out.push({ text: n, score: 5e8, ann });
    }
    for (const n of L.S.macros.keys()) if (n.toLowerCase().startsWith(lower) && !own.includes(n) && !out.some(c => c.text === n)) out.push({ text: n, score: 5e8, ann: 'macro' });
  }
  out.sort((a, b) => a.score - b.score || (a.text < b.text ? -1 : 1));
  return out.slice(0, 200);
}
function open(b: EdBuffer, auto: boolean, min?: number) {
  const display = Ed.listLanguageDisplay(b) ?? (b.excerptList ? b : null);
  if (display) return openList(display, auto, min ?? 1);
  const r = completionAt(b, min || 1);
  if (!r) { close(); return false; }
  const popup = show(r.p.start, r.p.text, r.cs, auto, b, auto && Ed.modeChain(b.mode).includes('markdown-mode'));
  if (H.loadPrimitiveDocs && !r.p.file && Ed.isLisp(b)) {
    for (const c of r.cs) {
      if (!c.ann.startsWith('proc ')) continue;
      const f = L.fnOrNull(L.intern(c.text));
      const pending = f && H.loadPrimitiveDocs(f);
      if (!pending) continue;
      pending.then(() => {
        if (E.corfu !== popup) return;
        let changed = false;
        for (const item of popup.cands) {
          if (!item.ann.startsWith('proc ')) continue;
          const proc = L.fnOrNull(L.intern(item.text));
          if (proc?.where !== 'server' || !proc.doc) continue;
          const ann = 'proc ' + proc.doc.split('\n')[0];
          if (ann !== item.ann) { item.ann = ann; changed = true; }
        }
        if (changed) { popup.cands = popup.cands.slice(); Ed.scheduleRender(); }
      });
      break;
    }
  }
  return true;
}
function openList(display: EdBuffer, auto: boolean, min: number) {
  const valid = Ed.captureListTarget(display), occurrence = Ed.listOccurrence(display), point = display.pt;
  const found = valid && occurrence && Ed.readListLanguage(display, (reader, map) => {
    const r = completionAt(reader, min);
    return r && { ...r, reader, start: map(r.p.start), end: reader.pt };
  });
  if (!found || !valid || !occurrence) { close(); return false; }
  const { p, cs, reader, start, end } = found, mode = occurrence.source.mode;
  show(start, p.text, cs.map(c => ({ ...c, apply: view => {
    const check = () => {
      if (view !== display || !valid() || occurrence.source.mode !== mode)
        return signal('user-error', 'Completion cancelled: the excerpt or point changed');
    };
    check();
    const plan = reader.excerpt ? Ed.planListFenceOps(display, reader, [[p.start, end - p.start, c.text]]) : null;
    const withinHit = (plan ? plan.point(p.start + c.text.length) : start + c.text.length) - occurrence.base;
    Ed.applyCheckedListOps(display, plan?.ops ?? [[start, point - start, c.text]], () => {
      if (occurrence.source.mode !== mode) return signal('user-error', 'Completion cancelled: the language changed');
    });
    Ed.afterTextPublication(display, () => {
      const current = display.excerptList?.occurrence(occurrence.id);
      if (!current) return;
      display.pt = current.base + withinHit;
      if (E.sel?.buffer === display) E.sel.pt = display.pt;
    });
  } })), auto, display);
  return true;
}
/* The popup over CANDS, completing the text from START (PREFIX) to point. */
const bodyCompletions = new WeakMap<object, { b: EdBuffer; ver: number; sourceVer: number; pt: number; window: EdWindow | null }>();
function show(start: number, prefix: string, cands: EdCompletion[], auto: boolean, b = cur(), prose = false) {
  const popup = E.corfu = { start, prefix, cands, index: 0, scroll: 0, auto, prose };
  if (b.excerpt?.source) bodyCompletions.set(popup, { b, ver: b.ver, sourceVer: b.excerpt.source.ver, pt: b.pt, window: E.sel });
  return popup;
}
function close() { E.corfu = null; }
/* How many characters at the start of the candidate TEXT are the ones typed: a correction has none. */
const typed = (c: { prefix: string }, text: string) => (text.toLowerCase().startsWith(c.prefix.toLowerCase()) ? c.prefix.length : 0);
/* Scheme supplies already ranked candidates and owns the edit. The same Corfu keys,
   rendering and pointer handling apply as for the built-in completion sources. */
D('show-completion-candidates', 'START CANDIDATES ACCEPT', 'Show CANDIDATES in order at point. Call ACCEPT with the selected string; it performs the edit.', ([s, items, acceptItem]: SchemeValue[]) => {
  const b = cur(), start = L.S.int(s, 'show-completion-candidates') - 1;
  if (start < (b.restriction?.s ?? 0) || start > b.pt)
    return signal('args-out-of-range', 'Completion starts outside the accessible prefix');
  const fn = L.toFn(acceptItem);
  const cs = L.arr(items).map(item => {
    const text = L.S.str(item, 'show-completion-candidates');
    return { text, score: 0, ann: '', apply: () => { L.apply(fn, [text]); } };
  });
  if (!cs.length) return false;
  show(start, b.rope.slice(start, b.pt), cs, false);
  Ed.scheduleRender();
  return true;
});
function accept() {
  const c = E.corfu, b = cur();
  if (!c) return;
  const pick = c.cands[c.index];
  close();
  const held = bodyCompletions.get(c);
  if ((held || b.excerpt) && (!held || held.b !== b || held.ver !== b.ver || held.sourceVer !== b.excerpt?.source?.ver || held.pt !== b.pt ||
      held.window !== E.sel || !Ed.excerptBounds(b) || b.rope.slice(c.start, b.pt) !== c.prefix))
    return signal('user-error', 'Completion cancelled: the fence or point changed');
  if (pick.apply) return pick.apply(b);
  Ed.replaceText(b, c.start, b.pt, pick.text); b.pt = c.start + pick.text.length;
}
/* A language server's candidates, set by lsp.ts. typed, after a key typed while corfu-auto is on: whether it
   takes the popup over for B (showing its candidates now or once its server answers), never waiting. ask, for
   TAB and C-SPC: null when it does not complete in B, else a promise of whether it opened the popup. */
let source: CompleteSource | null = null;
/* Complete at point (TAB, C-SPC): the popup opened, a single candidate inserted at once; false when there is
   nothing to complete. A promise while a language server is asked, the words and file names tried when it has
   nothing or fails (its error said, or signalled when they have nothing either; C-g's quit is not a failure). */
function atPoint(b: EdBuffer): boolean | Promise<boolean> {
  const local = () => {
    if (!open(b, false)) return false;
    if (E.corfu!.cands.length === 1 && !Ed.listLanguageDisplay(b)) accept();
    return true;
  };
  const r = source ? source.ask(b) : null;
  return r ? r.then(shown => shown || (cur() === b && local()), e => {
    if (L.isQuit(e) || cur() !== b || !local()) throw e;
    Ed.message(Ed.errorText(e));
    return true;
  }) : local();
}
CMD('completion-at-point', '', '', "Complete the word before point from this buffer's language server, else from the open buffers and the global names, or a path from the saved file names (TAB, C-SPC).", async () => {
  if (E.corfu) { await accept(); return false; }
  if (!await atPoint(cur())) signal('user-error', 'No completions');
  return false;
});
const move = (by: number) => { const c = E.corfu; if (c) { c.index = (c.index + by + c.cands.length) % c.cands.length; c.chosen = true; } return false; };
CMD('corfu-next', '', '', 'Highlight the next completion.', () => move(1));
CMD('corfu-previous', '', '', 'Highlight the previous completion.', () => move(-1));
CMD('corfu-insert', '', '', 'Insert the highlighted completion.', async () => { await accept(); return false; });
CMD('corfu-quit', '', '', 'Close the completion popup.', () => { close(); return false; });

/* Keys while the popup is open. Other keys close it and are handled as usual. */
const POPUP_KEYS = new Set(['C-n', '<down>', 'C-p', '<up>', 'TAB', 'RET']);
const prevBeforeKey = H.beforeKey;
H.beforeKey = async k => {
  if (E.corfu && !E.mini) {
    if (k === 'C-n' || k === '<down>') { await Ed.runCommand(intern('corfu-next'), k); return true; }
    if (k === 'C-p' || k === '<up>') { await Ed.runCommand(intern('corfu-previous'), k); return true; }
    if (k === 'TAB' || k === 'RET' && (E.corfu.chosen || !E.corfu.prose)) { await Ed.runCommand(intern('corfu-insert'), k); return true; }
    close();
  }
  return prevBeforeKey ? prevBeforeKey(k) : false;
};
const prevPost = H.postCommand;
H.postCommand = (def, b, failed) => {
  if (prevPost) prevPost(def, b, failed);
  if (E.depth > 0 || E.mini) return;
  const next = Ed.nextReplayedKey();
  if (next !== undefined && !POPUP_KEYS.has(next)) return; // it would close the popup before anyone sees it
  const self = L.cmdSym(def) === intern('self-insert-command');
  const st = EC.stateOf(E.current);
  if (self && truthy(L.get('corfu-auto')) && (st === 'insert' || st === null || st === 'emacs')) {
    const min = Number(L.get('corfu-auto-prefix')) || 3;
    if (source && source.typed(E.current, min)) return;
    open(E.current, true, min);
  }
};
/* The popup itself, placed under the cursor of the selected window. Its rows are rebuilt only when
   the candidates, the highlighted row or the prefix change. It is placed in the next animation
   frame, where the browser lays the page out anyway: measuring the cursor at render time forced
   a layout of the lines that render had just changed. */
function esc(s: string) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]); }
let placing = false;
function place() {
  placing = false;
  const f = E.frame, el = f && f.el('corfu'), c = E.corfu;
  if (!el || el.hidden || !c || E.mini) return;
  const curEl = E.sel!.view!.querySelector('.cur'), frame = f.root!.getBoundingClientRect();
  if (!curEl) { el.hidden = true; return; }
  /* Measured rectangles are divided by the frame's CSS scale to get layout pixels (R9.9). */
  const sc = Ed.frameScale(f), r = curEl.getBoundingClientRect();
  const fw = frame.width / sc, fh = frame.height / sc;
  const left = (r.left - frame.left) / sc - c.prefix.length * (r.width / sc || 8);
  el.style.left = Math.max(8, Math.min(left, fw - el.offsetWidth - 8)) + 'px';
  const below = (r.bottom - frame.top) / sc + 2;
  if (below + el.offsetHeight > fh - 40) el.style.top = ((r.top - frame.top) / sc - el.offsetHeight - 2) + 'px'; else el.style.top = below + 'px';
}
H.renderOverlay = () => {
  const f = E.frame; if (!f) return;
  let el: CompletePopupEl | null = f.el('corfu');
  const c = E.corfu;
  if (!c || E.mini) { if (el && !el.hidden) el.hidden = true; return; }
  if (!el) { el = f.root!.ownerDocument.createElement('div'); el.className = 'corfu'; if (f.legacy) el.id = 'corfu'; f.root!.appendChild(el); f.parts.corfu = el; }
  const touch = f.root!.hasAttribute('data-touch');
  const N = Math.max(3, Number(L.get('corfu-count')) || 10);
  if (c.index < c.scroll) c.scroll = c.index; if (c.index >= c.scroll + N) c.scroll = c.index - N + 1;
  const key = c.scroll + ' ' + c.index + ' ' + N + ' ' + c.prefix;
  if (el._cands !== c.cands || el._key !== key) {
    const tag = touch ? 'button' : 'div';
    el.innerHTML = c.cands.slice(c.scroll, c.scroll + N).map((x, i) => { const n = typed(c, x.text); return `<${tag} class="cand${i + c.scroll === c.index ? ' sel' : ''}"${touch ? ` type="button" data-pick="${i + c.scroll}"` : ''}><span class="cl"><b>${esc(x.text.slice(0, n))}</b>${esc(x.text.slice(n))}</span>${x.ann ? `<span class="ca">${esc(x.ann)}</span>` : ''}</${tag}>`; }).join('');
    el._cands = c.cands; el._key = key;
    if (touch) {
      el.hidden = false;
      const selected = el.querySelector<HTMLElement>('.cand.sel');
      if (selected) el.scrollTop = selected.offsetTop + selected.offsetHeight - el.clientHeight;
    }
  }
  if (touch) { el.hidden = false; return; }
  if (!E.sel!.view!.querySelector('.cur')) { el.hidden = true; return; }
  el.hidden = false;
  /* Inside a frame callback (a wheel scroll, a resize) a new animation frame is the next one, and
     this frame would paint the popup where the text was: place it now, the layout is due anyway. */
  if (E.inFrame) place();
  else if (!placing) { placing = true; Ed.host.nextFrame(place); }
};
globalThis.Complete = { open, show, close, accept, typed, atPoint, prefixAt, fileCandidates, setSource: (s: CompleteSource | null) => { source = s; } };
})();
