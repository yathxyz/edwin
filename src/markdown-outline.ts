/* Outline editing in Markdown, plus editor-wide motion and commands over supplied fold ranges. */
(function () {
'use strict';
const { Ed, L, Markdown, EvilCore: EC } = globalThis;
const { E, hooks: H, bol, eol, lineNoB, lineStartB } = Ed;
const { D, CMD, intern, listOf, signal, Sym } = L;
const cur = () => E.current;
const isOutline = Markdown.isMarkdown;
const num = (x: SchemeValue) => { if (typeof x !== 'number') signal('wrong-type-argument', 'expected an integer, got', x); return Math.trunc(x as number); };
const optNum = (x: SchemeValue, d: number) => L.absent(x) ? d : num(x);
interface OutlineCycle { hs: number; status: 'children' | 'subtree' | 'folded' }
let preMotion: { b: EdBuffer; pt: number } | null = null;
L.defvar('fold-ellipsis', ' [...]', 'Text shown at a closed fold.');
H.ellipsis = () => String(L.get('fold-ellipsis') ?? '...');

/* ---------- the outline: headlines, subtrees, children ---------- */
const levelAt = Markdown.headingLevel;
/* Start of the headline whose entry holds POS: that line, or the nearest one before it; null above the first. */
function headlineBefore(b: EdBuffer, pos: number) {
  const r = b.rope;
  let ls = bol(r, pos);
  for (;;) {
    if (levelAt(b, ls)) return ls;
    if (ls <= (b.restriction?.s ?? 0)) return null;
    const k = r.lastIndexOf('\n#', ls - 2);
    if (k < (b.restriction?.s ?? 0)) { ls = b.restriction?.s ?? 0; continue; }
    ls = k + 1;
  }
}
/* Start of the first headline on a line after position P, or -1. */
function nextHeadline(b: EdBuffer, p: number) {
  const r = b.rope;
  const lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? r.length;
  if (p <= lo && levelAt(b, lo)) return lo;
  p = Math.max(p, lo);
  for (let k = r.indexOf('\n#', Math.max(0, p - 1)); k >= 0 && k + 1 <= hi; k = r.indexOf('\n#', k + 1)) if (levelAt(b, k + 1)) return k + 1;
  return -1;
}
/* Start of the last headline on a line before position P, or -1. */
function prevHeadline(b: EdBuffer, p: number) {
  const r = b.rope;
  for (let k = r.lastIndexOf('\n#', p - 2); k >= (b.restriction?.s ?? 0); k = r.lastIndexOf('\n#', k - 1)) if (levelAt(b, k + 1)) return k + 1;
  const lo = b.restriction?.s ?? 0;
  return p > lo && levelAt(b, lo) ? lo : -1;
}
/* End of the subtree of the headline at HS: the newline before the next headline of its level or above, or the end of the text. */
function subtreeEnd(b: EdBuffer, hs: number, level?: number) {
  const r = b.rope; level = level || levelAt(b, hs);
  for (let h = nextHeadline(b, eol(r, hs) + 1); h >= 0; h = nextHeadline(b, eol(r, h) + 1)) if (levelAt(b, h) <= level) return h - 1;
  return b.restriction?.e ?? r.length;
}
/* End of the entry's own text: the newline before the next headline of any level, or the end of the text. */
function entryEnd(b: EdBuffer, hs: number) { const h = nextHeadline(b, eol(b.rope, hs) + 1); return h >= 0 ? h - 1 : b.restriction?.e ?? b.rope.length; }
/* Where a fold of the region after EOH up to EOS ends: trailing blank lines are hidden too, except that one
   stays visible when there are two or more; -1 when there is nothing to hide. */
function foldEnd(b: EdBuffer, eoh: number, eos: number) {
  const r = b.rope;
  let e = eos, blanks = 0;
  while (e > eoh) { const ls = bol(r, e); if (/\S/.test(r.slice(ls, e))) break; blanks++; e = ls - 1; }
  if (e <= eoh) return -1;
  return blanks >= 2 ? bol(r, eos) - 1 : eos;
}
/* Fold the subtree or entry after EOH up to EOS, when there is something to hide. */
function foldRegion(b: EdBuffer, eoh: number, eos: number) { const e = foldEnd(b, eoh, eos); if (e > eoh) addFold(b, eoh, e); return e > eoh; }
/* Direct children of the headline at HS: the headlines in its subtree down to the level of the first one. */
function children(b: EdBuffer, hs: number, level?: number, eos?: number) {
  const r = b.rope; level = level || levelAt(b, hs); eos = eos === undefined ? subtreeEnd(b, hs, level) : eos;
  const out: number[] = []; let max = 0;
  for (let h = nextHeadline(b, eol(r, hs) + 1); h >= 0 && h <= eos; h = nextHeadline(b, eol(r, h) + 1)) {
    const lv = levelAt(b, h);
    if (!max) max = lv;
    if (lv <= max) out.push(h);
  }
  return out;
}
const headlineOrError = (b: EdBuffer) => { const hs = headlineBefore(b, b.pt); if (hs === null) signal('user-error', 'Before first headline'); return hs!; };

/* ---------- folds: b.folds, sorted, no two overlapping; renderBuffer skips the hidden lines ---------- */
function foldsOf(b: EdBuffer) { return b.folds && b.folds.length ? b.folds : null; }
function setFolds(b: EdBuffer, list: EdFold[]) {
  if (b._ownerFolds) return setSortedOwnerFolds(b, list.sort((x, y) => x.s - y.s));
  list.sort((x, y) => x.s - y.s); b.folds = list; b._foldVer = (b._foldVer || 0) + 1;
}
function addFold(b: EdBuffer, s: number, e: number) {
  if (e <= s) return;
  const list = (b.folds || []).filter(f => f.e < s || f.s > e);
  list.push({ s, e }); setFolds(b, list);
}
function removeFolds(b: EdBuffer, s: number, e: number) { if (!foldsOf(b)) return; setFolds(b, b.folds!.filter(f => f.e < s || f.s > e)); }
/* Owner commands produce a sorted list. They can run from another host task even while a key is pending. */
function setSortedOwnerFolds(b: EdBuffer, list: EdFold[]) {
  b.folds = list; b._foldVer = (b._foldVer || 0) + 1;
  Ed.scheduleRender();
}
/* The first fold whose end is at or after P. Ends, like starts, are sorted since folds are disjoint. */
function foldSlot(folds: EdFold[], p: number) {
  let lo = 0, hi = folds.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (folds[mid].e < p) lo = mid + 1; else hi = mid; }
  return lo;
}
function foldOnHeader(b: EdBuffer, eoh: number) {
  const F = foldsOf(b), f = F && F[foldSlot(F, eoh)];
  return f && f.s === eoh ? f : null;
}
/* Keep the sorted, disjoint folds outside [S,E]. Never mutate the list: it may also be the owner's
   catalogue of folds, including ones that the user has opened and can close again. */
function replaceFoldRange(b: EdBuffer, s: number, e: number, insert?: EdFold) {
  const F = foldsOf(b);
  if (!F) { if (insert) setSortedOwnerFolds(b, [insert]); return; }
  const i = foldSlot(F, s);
  let j = i; while (j < F.length && F[j].s <= e) j++;
  if (insert) setSortedOwnerFolds(b, F.toSpliced(i, j - i, insert));
  else if (j > i) setSortedOwnerFolds(b, F.toSpliced(i, j - i));
}
function foldHiding(b: EdBuffer, p: number) { const F = foldsOf(b); return F ? Ed.foldAt(F, bol(b.rope, p)) : null; }
const isHidden = (b: EdBuffer, p: number) => !!foldHiding(b, p);
/* The end of the fold that starts at the line end E, or E itself: line-wise operators take the hidden part too. */
const inComparison = (b: EdBuffer) => E.sel?.buffer === b && globalThis.EdSideDiff?.active(E.sel);
H.foldEnd = (b, e) => {
  if (inComparison(b)) return e;
  const F = foldsOf(b); if (!F) return e;
  let lo = 0, hi = F.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (F[mid].s === e) return F[mid].e; if (F[mid].s < e) lo = mid + 1; else hi = mid - 1; }
  return e;
};
/* Show the line of P: remove the fold that hides it. */
const reveal = Ed.revealFold;
/* Run FN over the subtree from S to E and keep the folds of the headlines inside it (promote, demote,
   heading edits change the text inside a fold, which would otherwise unfold). Each fold
   remembers its headline, mapped through FN's edits, and whether it hid the entry's body or the whole
   subtree, so a CONTENTS or CHILDREN view comes back the same. */
function mapPos(eds: EdLogEntry[], p: number) {
  for (const ed of eds) {
    const end = ed.pos + ed.del.length;
    if (p >= end && (p > ed.pos || ed.del.length)) p += ed.ins.length - ed.del.length;
    else if (p > ed.pos) p = ed.pos;
  }
  return p;
}
/* Owner offsets expire at the first edit. Only mode folds can be restored after the subtree changes. */
function subtreeEditFolds(b: EdBuffer, owners: EdFold[]) {
  return b.folds === owners ? null : b.folds?.filter(f => !f.owner);
}
function keepingFolds<T>(b: EdBuffer, s: number, e: number, fn: () => T): T {
  const owners = b._ownerFolds;
  const F = owners ? subtreeEditFolds(b, owners) : foldsOf(b), saved: { hs: number; f: EdFold; entry: boolean }[] = [];
  if (F) for (const f of F) if (f.s >= s && f.e <= e) {
    const hs = bol(b.rope, f.s), ee = foldEnd(b, f.s, entryEnd(b, hs));
    saved.push({ hs, f, entry: f.e === ee });
  }
  if (saved.length) { const drop = new Set(saved.map(x => x.f)); setFolds(b, b.folds!.filter(f => !drop.has(f))); }
  const v0 = b.ver, r = fn(), eds = saved.length ? b.log.filter(ed => ed.v > v0) : [];
  for (const x of saved) {
    const hs = mapPos(eds, x.hs);
    if (!levelAt(b, hs) || bol(b.rope, hs) !== hs) continue;
    const eoh = eol(b.rope, hs);
    foldRegion(b, eoh, x.entry ? entryEnd(b, hs) : subtreeEnd(b, hs));
  }
  return r;
}
/* Edits move or remove folds: one before a fold shifts it, one inside unfolds it. New lines put right
   after a fold stay outside it, since folds do not grow at their ends (o below a folded headline,
   a heading added under one). A fold whose headline the edit destroyed (x on its star) is removed. */
const prevEdited = H.edited;
H.edited = (b, ed) => {
  if (prevEdited) prevEdited(b, ed);
  const F = foldsOf(b); if (!ed || !F) return;
  const pos = ed.pos, end = pos + ed.del.length, d = ed.ins.length - ed.del.length;
  const r = b.rope, iend = pos + ed.ins.length;
  let changed = false, near = true;
  const out = [];
  for (const f of F) {
    if (end <= f.s) {
      if (d) { f.s += d; f.e += d; }
      /* Only the first folds after the edit can have their headline line touched by it. */
      if (near) {
        const ls = bol(r, f.s);
        if (ls > iend) near = false;
        else if ((!levelAt(b, ls) && Markdown.fenceBounds(b, ls)?.start !== ls) || eol(r, ls) !== f.s) { changed = true; continue; }
      }
      out.push(f);
    }
    else if (pos > f.e || (pos === f.e && !ed.del.length && ed.ins[0] === '\n')) out.push(f);
    else changed = true;
  }
  if (changed) setFolds(b, out);
};
/* Line motions step over folded lines (evil-core asks when the buffer has folds). */
H.lineTarget = (b, line, c) => {
  const r = b.rope, last = lineNoB(b, Ed.lastLineStart(r));
  if (inComparison(b)) return Math.max(1, Math.min(last, line + Number(c)));
  let ln = line;
  if ((c as number) > 0) for (let i = 0; i < (c as number); i++) {
    let nx = ln + 1; if (nx > last) break;
    const f = foldHiding(b, lineStartB(b, nx)); if (f) { nx = lineNoB(b, f.e) + 1; if (nx > last) break; }
    ln = nx;
  } else for (let i = 0; i < -(c as number); i++) {
    let pv = ln - 1; if (pv < 1) break;
    const f = foldHiding(b, lineStartB(b, pv)); if (f) pv = lineNoB(b, f.s);
    ln = pv;
  }
  return ln;
};
/* A search or a jump that leaves point inside a fold opens it, as isearch and outline context do.
   Any other command (w, b, }, G, %, a mark) moves point to the edge of the fold and keeps it closed,
   as Emacs adjusts point out of invisible text. */
const REVEALS = /search|^consult-|^isearch|occur|bookmark|xref|imenu|^markdown-|^wiki-follow$|^brain-follow$|^find-|^switch-to-buffer/;
const prevPre = H.preCommand;
H.preCommand = (def, b) => {
  if (prevPre) prevPre(def, b);
  if (E.depth === 0 && !E.mini) preMotion = { b, pt: b.pt };
};
const prevPost = H.postCommand;
H.postCommand = (def, b, failed) => {
  if (prevPost) prevPost(def, b, failed);
  if (E.depth > 0 || E.mini) return;
  const w = E.win, pre = preMotion; preMotion = null;
  if (w && inComparison(w)) return;
  if (w?._ownerFolds) return postOwnerFoldMotion(w, pre);
  if (!w || !foldsOf(w)) return;
  const f = foldHiding(w, w.pt); if (!f) return;
  const name = E.lastCommand instanceof Sym ? E.lastCommand.name : '';
  if (!pre || pre.b !== w || pre.pt === w.pt || REVEALS.test(name)) { reveal(w, w.pt); return; }
  const r = w.rope, back = Math.max(bol(r, f.s), f.s - 1);
  w.pt = w.pt > pre.pt && f.e < r.length ? f.e + 1 : back;
};
function postOwnerFoldMotion(w: EdBuffer, pre: typeof preMotion) {
  if (!w.folds?.length) return;
  let f = foldHiding(w, w.pt);
  if (!f && w.pt === w.rope.length && pre?.b === w && pre.pt < w.pt) {
    // EOF itself isn't hidden. Check whether the motion started inside the fold on the final newline.
    const last = w.folds[w.folds.length - 1];
    if (last.owner && last.e + 1 === w.pt && pre.pt > last.s) f = last;
  }
  if (!f) return;
  const name = E.lastCommand instanceof Sym ? E.lastCommand.name : '';
  if (!pre || pre.b !== w || pre.pt === w.pt || REVEALS.test(name)) { reveal(w, w.pt); return; }
  // Native outlines can step to EOF. For owner folds the following row must hold a real line.
  const r = w.rope, limit = f.owner ? r.length - 1 : r.length;
  w.pt = w.pt > pre.pt && f.e < limit ? f.e + 1 : Math.max(bol(r, f.s), f.s - 1);
}
D('fold-hidden-p', '&optional POS', '#t when POS (default point) is inside a fold.', ([p]: SchemeValue[]) => isHidden(cur(), L.absent(p) ? cur().pt : num(p) - 1));
D('fold-ranges', '&optional BUFFER', 'The folds of BUFFER as a list of (START . END) pairs.', ([bb]: SchemeValue[]) => listOf((Ed.toBuffer(bb === undefined ? false : bb).folds || []).map(f => new L.Pair(f.s + 1, f.e + 1))));

/* A Scheme target is an entry in the same revision-scoped catalogue used by supplied
   views and the Evil fold keys. Identity, not offsets, distinguishes replaced targets. */
class Fold {
  readonly buffer: EdBuffer;
  readonly range: EdFold;
  constructor(b: EdBuffer, s: number, e: number) { this.buffer = b; this.range = { s, e, owner: true }; }
  __print() { return '#<fold>'; }
}
D('make-fold', 'START END [BUFFER]', 'Close the lines between heading newline START and last hidden newline END (one-based). Return a fold handle valid until the next edit.', ([start, end, bb]: SchemeValue[]) => {
  const b = Ed.toBuffer(bb);
  if (!E.buffers.includes(b)) return signal('user-error', 'Fold requires a live buffer');
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end))
    return signal('wrong-type-argument', 'Fold positions must be integers');
  const s = start - 1, e = end - 1;
  if (s < (b.restriction?.s ?? 0) || e >= (b.restriction?.e ?? b.rope.length) || e <= s || b.rope.charCodeAt(s) !== 10 || b.rope.charCodeAt(e) !== 10)
    return signal('args-out-of-range', 'Expected the heading and final hidden newlines', start, end);
  const defs = b._ownerFolds, i = defs ? foldSlot(defs, s) : 0;
  if (defs && i < defs.length && defs[i].s <= e) return signal('user-error', 'Supplied fold ranges must be disjoint');
  const handle = new Fold(b, s, e);
  b._ownerFolds = defs ? defs.toSpliced(i, 0, handle.range) : [handle.range];
  replaceFoldRange(b, s, e, handle.range);
  return handle;
});
function changeFold(target: SchemeValue, action: 'open' | 'close' | 'toggle' | 'delete') {
  if (!(target instanceof Fold)) return signal('wrong-type-argument', 'Expected a fold', target);
  const { buffer: b, range: f } = target, defs = b._ownerFolds;
  const i = defs ? foldSlot(defs, f.s) : -1;
  if (!defs || defs[i] !== f || !E.buffers.includes(b)) return signal('user-error', 'Fold is no longer live');
  const closed = foldOnHeader(b, f.s) === f;
  if (action === 'delete') b._ownerFolds = defs.length === 1 ? undefined : defs.toSpliced(i, 1);
  if (closed && action !== 'close') replaceFoldRange(b, f.s, f.e);
  else if (!closed && (action === 'close' || action === 'toggle')) replaceFoldRange(b, f.s, f.e, f);
  return false;
}
D('fold-open', 'FOLD', 'Show FOLD’s lines, keeping it as a target for closing again.', ([f]: SchemeValue[]) => changeFold(f, 'open'));
D('fold-close', 'FOLD', 'Hide FOLD’s lines. A closed owner fold supersedes overlapping outline folds.', ([f]: SchemeValue[]) => changeFold(f, 'close'));
D('fold-toggle', 'FOLD', 'Open FOLD if closed, otherwise close it.', ([f]: SchemeValue[]) => changeFold(f, 'toggle'));
D('delete-fold', 'FOLD', 'Open FOLD and remove its toggle target.', ([f]: SchemeValue[]) => changeFold(f, 'delete'));

/* ---------- visibility cycling: TAB and S-TAB ---------- */
/* The owner's heading line and every line it hides operate on the exact supplied range, not the
   surrounding outline. Like a subtree close, closing it supersedes overlapping mode folds. */
function ownerFoldCommand(b: EdBuffer, defs: EdFold[], action: 'toggle' | 'open' | 'open-rec' | 'close') {
  const f = defs[foldSlot(defs, b.pt)];
  if (!f || (b.pt < f.s && eol(b.rope, b.pt) !== f.s)) return false;
  // Native children can have exactly the same bounds. Only a closed catalogue entry is ours.
  const closed = foldOnHeader(b, f.s) === f;
  if (action === 'open' || action === 'open-rec') {
    if (closed) replaceFoldRange(b, f.s, f.e);
    else {
      // An open target can span several headlines. Open the outline at point, not at the owner's
      // header; in plain text or above the first headline there is nothing left to open.
      const hs = isOutline(b) ? headlineBefore(b, b.pt) : null;
      if (hs !== null) {
        if (action === 'open') openFold(b, hs);
        else removeFolds(b, eol(b.rope, hs), subtreeEnd(b, hs));
      }
    }
  } else if (action === 'toggle' && closed) {
    replaceFoldRange(b, f.s, f.e);
  } else {
    if (!closed) replaceFoldRange(b, f.s, f.e, f);
    if (b.pt > f.s) b.pt = bol(b.rope, f.s);
  }
  return true;
}
L.magic('%owner-folds-present', () => !!cur()._ownerFolds, null, '#t when the buffer has owner-supplied fold targets.');
D('%toggle-owner-fold', '', 'Toggle the owner-supplied fold at point, returning #f when there is none.', () => {
  const b = cur(), owners = b._ownerFolds;
  return !!owners && ownerFoldCommand(b, owners, 'toggle');
});
function cycleLocal(b: EdBuffer, hs: number) {
  const r = b.rope, level = levelAt(b, hs), eoh = eol(r, hs), eos = subtreeEnd(b, hs, level), fe = foldEnd(b, eoh, eos);
  const last = E.lastCommand === intern('markdown-cycle') && b._cycle && (b._cycle as OutlineCycle).hs === hs ? (b._cycle as OutlineCycle).status : null;
  if (fe < 0) { b._cycle = null; Ed.message('EMPTY ENTRY'); return; }
  const kids = children(b, hs, level, eos);
  const whole = foldsOf(b) && b.folds!.find(f => f.s === eoh && f.e >= fe);
  if (whole && kids.length) {
    removeFolds(b, eoh, eos);
    for (const c of kids) foldRegion(b, eol(r, c), subtreeEnd(b, c));
    b._cycle = { hs, status: 'children' }; Ed.message('CHILDREN'); return;
  }
  if (whole || (last === 'children')) {
    removeFolds(b, eoh, eos);
    b._cycle = { hs, status: 'subtree' }; Ed.message(whole ? 'SUBTREE (NO CHILDREN)' : 'SUBTREE'); return;
  }
  removeFolds(b, eoh, eos); addFold(b, eoh, fe);
  b._cycle = { hs, status: 'folded' }; Ed.message('FOLDED');
}
/* Close all owner targets. Add the mode's usual overview or contents folds wherever they do not
   overlap an owner target. Both sources are in buffer order, so one pass suffices. */
function foldOwnerOutline(b: EdBuffer, owners: EdFold[], view: 'overview' | 'contents') {
  const r = b.rope, list: EdFold[] = [];
  let i = 0;
  for (let h = nextHeadline(b, 0); h >= 0; ) {
    const s = eol(r, h), end = view === 'overview' ? subtreeEnd(b, h) : entryEnd(b, h);
    const e = foldEnd(b, s, end);
    if (e > s) {
      while (i < owners.length && owners[i].e < s) list.push(owners[i++]);
      if (i === owners.length || e < owners[i].s) list.push({ s, e });
    }
    h = end >= r.length ? -1 : nextHeadline(b, end + 1);
  }
  while (i < owners.length) list.push(owners[i++]);
  setSortedOwnerFolds(b, list);
}
/* Fold every top-level subtree (overview), every entry's body (contents), or nothing (all). */
function overview(b: EdBuffer) {
  if (b._ownerFolds) return foldOwnerOutline(b, b._ownerFolds, 'overview');
  const r = b.rope, list: EdFold[] = [];
  let top = 0;
  for (let h = nextHeadline(b, 0); h >= 0; ) {
    const lv = levelAt(b, h);
    if (!top || lv < top) top = lv;
    const e = subtreeEnd(b, h, lv);
    const fe = foldEnd(b, eol(r, h), e); if (fe > 0) list.push({ s: eol(r, h), e: fe });
    h = e >= r.length ? -1 : nextHeadline(b, e + 1);
  }
  setFolds(b, list);
}
function contents(b: EdBuffer) {
  if (b._ownerFolds) return foldOwnerOutline(b, b._ownerFolds, 'contents');
  const r = b.rope, list: EdFold[] = [];
  for (let h = nextHeadline(b, 0); h >= 0; h = nextHeadline(b, eol(r, h) + 1)) { const s = eol(r, h), e = foldEnd(b, s, entryEnd(b, h)); if (e > s) list.push({ s, e }); }
  setFolds(b, list);
}
function showAll(b: EdBuffer) { setFolds(b, []); }
CMD('markdown-cycle', '', '', 'Toggle the owner fold at point, or cycle a headline: folded, children, subtree (TAB).', () => {
  const b = cur(), hs = bol(b.rope, b.pt);
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'toggle')) return false;
  if (!isOutline(b)) return L.call('indent-for-tab-command', []);
  if (blockFold(b, 'toggle')) return false;
  if (!levelAt(b, hs)) { if (foldHiding(b, b.pt)) reveal(b, b.pt); return false; }
  cycleLocal(b, hs); return false;
});
CMD('markdown-global-cycle', '', '', 'Cycle the visibility of the whole buffer: overview, contents, show all (S-TAB).', () => {
  const b = cur();
  const last = E.lastCommand === intern('markdown-global-cycle') ? b._gcycle : null;
  if (last === 'overview') { contents(b); b._gcycle = 'contents'; Ed.message('CONTENTS'); }
  else if (last === 'contents') { showAll(b); b._gcycle = 'all'; Ed.message('SHOW ALL'); }
  else { overview(b); b._gcycle = 'overview'; Ed.message('OVERVIEW'); }
  if (isHidden(b, b.pt)) { const f = foldHiding(b, b.pt); b.pt = bol(b.rope, f!.s); }
  return false;
});
CMD('markdown-show-all', '', '', 'Show every line of the buffer.', () => { showAll(cur()); return false; });
CMD('markdown-overview', '', '', 'Close all owner folds and disjoint top-level subtrees.', () => { overview(cur()); const b = cur(); if (isHidden(b, b.pt)) b.pt = bol(b.rope, foldHiding(b, b.pt)!.s); return false; });
CMD('markdown-content', '', '', 'Close all owner folds and disjoint entry bodies.', () => { contents(cur()); const b = cur(); if (isHidden(b, b.pt)) b.pt = bol(b.rope, foldHiding(b, b.pt)!.s); return false; });
for (const n of ['markdown-cycle', 'markdown-global-cycle', 'markdown-show-all', 'markdown-overview', 'markdown-content']) L.put(intern(n), 'evil-repeat', intern('abort'));
/* Vim's fold keys over outline folding, over the document outline: zc hides
   the subtree of the headline at or before point (hide-subtree), zo shows its children (show-entry and
   show-children), zO all of it (show-subtree), za toggles between the two (outline-toggle-children),
   zM/zm close owner folds and disjoint top-level subtrees, and zR/zr open everything. */
function blockFold(b: EdBuffer, action: 'toggle' | 'open' | 'close') {
  if (!isOutline(b)) return false;
  const block = Markdown.fenceBounds(b, bol(b.rope, b.pt));
  if (!block) return false;
  const s = eol(b.rope, block.start), e = block.end;
  if (e <= s) return false;
  if (action === 'open' || (action === 'toggle' && foldOnHeader(b, s))) removeFolds(b, s, e);
  else { addFold(b, s, e); if (b.pt > s) b.pt = block.start; }
  return true;
}
function foldHeadline(b: EdBuffer) {
  const hs = isOutline(b) ? headlineBefore(b, b.pt) : null;
  if (hs === null) signal('user-error', 'E490: No fold found');
  return hs!;
}
function closeFold(b: EdBuffer, hs: number) {
  const r = b.rope, eoh = eol(r, hs), eos = subtreeEnd(b, hs), fe = foldEnd(b, eoh, eos);
  if (fe < 0) signal('user-error', 'E490: No fold found');
  removeFolds(b, eoh, eos); addFold(b, eoh, fe);
  if (b.pt > eoh) b.pt = hs;
}
function openFold(b: EdBuffer, hs: number) {
  const r = b.rope, eoh = eol(r, hs), eos = subtreeEnd(b, hs);
  if (!(foldsOf(b) && b.folds!.some(f => f.s === eoh))) return;
  removeFolds(b, eoh, eos);
  for (const c of children(b, hs, 0, eos)) foldRegion(b, eol(r, c), subtreeEnd(b, c));
}
const foldClosed = (b: EdBuffer, hs: number) => !!(foldsOf(b) && b.folds!.some(f => f.s === eol(b.rope, hs)));
CMD('evil-close-fold', '', '', 'Close the owner fold at point or hide the current subtree (zc).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'close')) return false;
  if (blockFold(b, 'close')) return false;
  closeFold(b, foldHeadline(b)); return false;
});
CMD('evil-open-fold', '', '', 'Open the owner fold at point or show the entry and its child headlines (zo).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'open')) return false;
  if (blockFold(b, 'open')) return false;
  openFold(b, foldHeadline(b)); return false;
});
CMD('evil-open-fold-rec', '', '', 'Open the owner fold at point or show the whole subtree (zO).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'open-rec')) return false;
  if (blockFold(b, 'open')) return false;
  const hs = foldHeadline(b); removeFolds(b, eol(b.rope, hs), subtreeEnd(b, hs)); return false;
});
CMD('evil-toggle-fold', '', '', 'Toggle the owner fold at point or show the children or hide the subtree of its headline (za).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'toggle')) return false;
  if (blockFold(b, 'toggle')) return false;
  const hs = foldHeadline(b);
  if (foldClosed(b, hs)) openFold(b, hs); else closeFold(b, hs);
  return false;
});
CMD('evil-close-folds', '', '', 'Close owner folds and disjoint top-level subtrees (zM, zm).', () => L.call('markdown-overview', []));
CMD('evil-open-folds', '', '', 'Show every line (zR, zr).', () => L.call('markdown-show-all', []));
for (const n of ['evil-close-fold', 'evil-open-fold', 'evil-open-fold-rec', 'evil-toggle-fold', 'evil-close-folds', 'evil-open-folds']) L.put(intern(n), 'evil-repeat', intern('abort'));
/* Motions over headlines. Folded headlines are skipped. */
function visibleHeadlineAfter(b: EdBuffer, p: number) { let h = nextHeadline(b, p); while (h >= 0 && isHidden(b, h)) h = nextHeadline(b, eol(b.rope, h) + 1); return h; }
function visibleHeadlineBefore(b: EdBuffer, p: number) { let h = prevHeadline(b, p); while (h >= 0 && isHidden(b, h)) h = prevHeadline(b, h); return h; }
CMD('markdown-next-visible-heading', '<c>', '&optional COUNT', 'Move to the next headline (gj).', ([n]: SchemeValue[]) => {
  const b = cur(), r = b.rope; let p = b.pt, moved = false;
  for (let i = 0; i < optNum(n, 1); i++) { const h = visibleHeadlineAfter(b, eol(r, p) + 1); if (h < 0) break; p = h; moved = true; }
  if (!moved) signal('user-error', 'No following headline');
  b.pt = p; return false;
});
CMD('markdown-previous-visible-heading', '<c>', '&optional COUNT', 'Move to the previous headline, or to this entry’s headline from its body (gk).', ([n]: SchemeValue[]) => {
  const b = cur(), r = b.rope; let p = b.pt, moved = false;
  for (let i = 0; i < optNum(n, 1); i++) { const ls = bol(r, p); const h = visibleHeadlineBefore(b, ls + (levelAt(b, ls) ? 0 : 1)); if (h < 0) break; p = h; moved = true; }
  if (!moved) signal('user-error', 'No previous headline');
  b.pt = p; return false;
});
CMD('outline-up-heading', '<c>', '&optional COUNT', 'Move to the parent headline (gh).', ([n]: SchemeValue[]) => {
  const b = cur();
  let hs = headlineOrError(b);
  for (let i = 0; i < optNum(n, 1); i++) {
    const level = levelAt(b, hs);
    let h = prevHeadline(b, hs);
    while (h >= 0 && levelAt(b, h) >= level) h = prevHeadline(b, h);
    if (h < 0) { if (hs === b.pt || i > 0) break; signal('user-error', 'Already at top level of the outline'); }
    hs = h;
  }
  b.pt = hs; return false;
});
function sameLevel(b: EdBuffer, hs: number, dir: number) {
  const level = levelAt(b, hs), r = b.rope;
  for (let h = dir > 0 ? nextHeadline(b, eol(r, hs) + 1) : prevHeadline(b, hs); h >= 0; h = dir > 0 ? nextHeadline(b, eol(r, h) + 1) : prevHeadline(b, h)) {
    const lv = levelAt(b, h);
    if (lv < level) return -1;
    if (lv === level) return h;
  }
  return -1;
}
CMD('markdown-forward-heading-same-level', '<c>', '&optional COUNT', 'Move to the next headline of the same level (gl).', ([n]: SchemeValue[]) => {
  const b = cur(); let hs = headlineOrError(b);
  for (let i = 0; i < optNum(n, 1); i++) { const h = sameLevel(b, hs, 1); if (h < 0) break; hs = h; }
  b.pt = hs; return false;
});
CMD('markdown-backward-heading-same-level', '<c>', '&optional COUNT', 'Move to the previous headline of the same level.', ([n]: SchemeValue[]) => {
  const b = cur(); let hs = headlineOrError(b);
  for (let i = 0; i < optNum(n, 1); i++) { const h = sameLevel(b, hs, -1); if (h < 0) break; hs = h; }
  b.pt = hs; return false;
});
for (const n of ['markdown-next-visible-heading', 'markdown-previous-visible-heading', 'outline-up-heading', 'markdown-forward-heading-same-level', 'markdown-backward-heading-same-level'])
  L.put(intern(n), 'evil-repeat', intern('abort'));

/* Levels: add or remove a star on the headline at HS, and on its subtree when SUBTREE. */
function changeLevel(b: EdBuffer, hs: number, delta: number, subtree: boolean) {
  const r = b.rope, level = levelAt(b, hs);
  if (!level) signal('user-error', 'Not at a headline');
  
  const eos = subtree ? subtreeEnd(b, hs, level) : eol(r, hs);
  const heads = [hs];
  if (subtree) for (let h = nextHeadline(b, eol(r, hs) + 1); h >= 0 && h <= eos; h = nextHeadline(b, eol(r, h) + 1)) heads.push(h);
  if (heads.some(h => levelAt(b, h) + delta < 1 || levelAt(b, h) + delta > 6))
    signal('user-error', 'Markdown headings must be between levels 1 and 6');
  const pt = b.pt, ln = lineNoB(b, pt), col = pt - bol(r, pt), onHead = heads.includes(bol(r, pt));
  keepingFolds(b, hs, eos, () => {
    for (let i = heads.length - 1; i >= 0; i--) {
      const h = heads[i];
      if (delta > 0) { b.pt = h; Ed.insertText(b, '#'); } else Ed.deleteText(b, h, h + 1);
    }
  });
  const ls = lineStartB(b, ln);
  b.pt = Math.max(ls, Math.min(eol(b.rope, ls), ls + col + (onHead ? delta : 0)));
}
CMD('markdown-promote-subtree', '', '', 'Promote the headline at point and its subtree by one level (M-h, M-<left>); << promotes the headline alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), -1, true); return false; });
CMD('markdown-demote-subtree', '', '', 'Demote the headline at point and its subtree by one level (M-l, M-<right>); >> demotes the headline alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), 1, true); return false; });
CMD('markdown-promote', '', '', 'Promote the headline at point by one level, leaving its subtree alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), -1, false); return false; });
CMD('markdown-demote', '', '', 'Demote the headline at point by one level, leaving its subtree alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), 1, false); return false; });
/* Evil’s > and <: on headlines they change levels, COUNT times, elsewhere they shift the lines as
   evil-shift-right and evil-shift-left do (which take the count too). */
function markdownShift(beg: number, end: number, type: SchemeValue, count: SchemeValue, delta: number) {
  const b = cur(), r = b.rope, s = beg - 1, e = end - 1;
  const heads: number[] = [];
  if (isOutline(b)) for (let ls = bol(r, s); ls < Math.max(e, s + 1); ls = eol(r, ls) + 1) { if (levelAt(b, ls)) heads.push(ls); if (eol(r, ls) >= r.length) break; }
  if (!heads.length) return L.call(delta > 0 ? 'evil-shift-right' : 'evil-shift-left', [beg, end, type, count === undefined ? false : count]);
  const pt = b.pt, times = Math.max(1, Number(count) || 1);
  for (let i = heads.length - 1; i >= 0; i--) for (let k = 0; k < times; k++) changeLevel(b, heads[i], delta, false);
  b.pt = Math.min(pt, b.rope.length);
  return false;
}
CMD('evil-markdown-demote', '<R><c>', 'BEG END TYPE &optional COUNT', 'Demote the headlines in the range, or indent its lines (>).', ([s, e, t, c]: SchemeValue[]) => markdownShift(s as number, e as number, t, c, 1));
CMD('evil-markdown-promote', '<R><c>', 'BEG END TYPE &optional COUNT', 'Promote the headlines in the range, or dedent its lines (<).', ([s, e, t, c]: SchemeValue[]) => markdownShift(s as number, e as number, t, c, -1));
for (const n of ['evil-markdown-demote', 'evil-markdown-promote']) L.put(intern(n), 'evil-operator', true);
/* Move a subtree past its next or previous sibling. The pieces are swapped with their newlines: the
   last subtree of the text carries the final newline, which stays at the end. The folds inside both
   pieces move with them. */
function moveSubtree(b: EdBuffer, dir: number) {
  const hs = headlineOrError(b), r = b.rope, level = levelAt(b, hs), eos = subtreeEnd(b, hs, level), pt = b.pt;
  let s1: number, e1: number, s2: number, e2: number;
  if (dir > 0) {
    const ns = eos + 1;
    if (ns >= r.length || levelAt(b, ns) !== level) signal('user-error', 'Cannot move past superior level or buffer limit');
    s1 = hs; e1 = eos; s2 = ns; e2 = subtreeEnd(b, ns, level);
  } else {
    let h = prevHeadline(b, hs);
    while (h >= 0 && levelAt(b, h) > level) h = prevHeadline(b, h);
    if (h < 0 || levelAt(b, h) < level) signal('user-error', 'Cannot move past superior level or buffer limit');
    s1 = h; e1 = hs - 1; s2 = hs; e2 = eos;
  }
  /* First piece S1..E1 (up to its newline at E1), second S2..E2; the result is second, newline, first. */
  const A = r.slice(s1, e1), tail = e2 === r.length && r.charAt(e2 - 1) === '\n' ? '\n' : '', B = r.slice(s2, e2 - tail.length);
  const owners = b._ownerFolds;
  const F = owners ? subtreeEditFolds(b, owners) : foldsOf(b), moved: EdFold[] = [];
  if (F) for (const f of F) {
    if (f.s >= s2 && f.e <= e2) moved.push({ s: f.s - s2 + s1, e: Math.min(f.e - s2, B.length) + s1 });
    else if (f.s >= s1 && f.e <= e1) moved.push({ s: f.s - s1 + s1 + B.length + 1, e: f.e - s1 + s1 + B.length + 1 });
  }
  Ed.replaceText(b, s1, e2, B + '\n' + A + tail);
  for (const f of moved) addFold(b, f.s, f.e);
  b.pt = dir > 0 ? s1 + B.length + 1 + (pt - hs) : s1 + (pt - hs);
}
CMD('markdown-move-subtree-down', '', '', 'Move the subtree at point past the next one of its level (M-j).', () => { moveSubtree(cur(), 1); return false; });
CMD('markdown-move-subtree-up', '', '', 'Move the subtree at point before the previous one of its level (M-k).', () => { moveSubtree(cur(), -1); return false; });

/* M-RET: a new headline or list item. From Normal state, Evil first goes to the end of the line and ends in Insert state. */
CMD('markdown-meta-return', '', '', 'Insert a new headline or list item after this one, or split the line at point (M-RET).', () => {
  const b = cur(), r = b.rope, st = EC.stateOf(b);
  const fromNormal = st === 'normal' || st === 'motion' || st === 'visual';
  if (fromNormal) { if (st === 'visual') EC.setState(b, 'normal'); b.pt = eol(r, b.pt); }
  const ls = bol(r, b.pt), le = eol(r, ls), line = r.slice(ls, le), level = levelAt(b, ls);
  let m;
  if (level) {
    const prefix = '#'.repeat(level) + ' ';
    if (b.pt === ls) { Ed.replaceText(b, ls, ls, prefix + '\n'); b.pt = ls + prefix.length; }
    else if (b.pt < le) { const p = b.pt, rest = r.slice(p, le); Ed.replaceText(b, p, le, '\n' + prefix + rest); b.pt = p + 1 + prefix.length; }
    else {
      /* After the entry's last line: before the newline that ends it, so the last entry of a buffer that ends in a
         newline gets no blank line before its new headline. */
      let e = entryEnd(b, ls); if (e === r.length && r.charAt(e - 1) === '\n') e--;
      Ed.replaceText(b, e, e, '\n' + prefix); b.pt = e + 1 + prefix.length;
    }
  } else if ((m = /^(\s*)([-+*]|\d+[.)])(\s+)(\[[ xX-]\]\s+)?/.exec(line))) {
    const bullet = /^\d/.test(m[2]) ? String(parseInt(m[2], 10) + 1) + m[2].slice(-1) : m[2];
    const head = m[1] + bullet + ' ' + (m[4] ? '[ ] ' : '');
    /* Ed.replaceText moves point past text inserted at point: place it from P, where it was before. */
    const p = b.pt;
    Ed.replaceText(b, p, le, '\n' + head + r.slice(p, le)); b.pt = p + 1 + head.length;
  } else {
    const hs = headlineBefore(b, ls), prefix = '#'.repeat(hs === null ? 1 : levelAt(b, hs)) + ' ';
    const p = b.pt;
    Ed.replaceText(b, p, le, '\n' + prefix + r.slice(p, le)); b.pt = p + 1 + prefix.length;
  }
  if (fromNormal) EC.enterInsert(b, 1, false);
  return false;
});
D('markdown-at-heading-p', '', '#t on an outline heading.', () => { const b = cur(); return !!levelAt(b, bol(b.rope, b.pt)); });
CMD('markdown-narrow-to-subtree', '', '', 'Restrict editing and display to the current Markdown subtree.', () => {
  const b = cur(), s = headlineOrError(b);
  const end = subtreeEnd(b, s);
  Ed.revealFold(b, s); Ed.restrictBuffer(b, s, end); return false;
});
})();
