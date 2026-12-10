/* Closed ranges, revision-scoped owner targets, and fold-aware editor motion. */
(function () {
'use strict';
const { Ed, L } = globalThis;
const { E, hooks: H, bol, eol, lineNoB, lineStartB, foldsOf } = Ed;
const { D, signal, Sym, Pair, NIL } = L;
const cur = () => E.current;
let preMotion: { b: EdBuffer; pt: number } | null = null;
L.defvar('fold-ellipsis', ' [...]', 'Text shown at a closed fold.');
H.ellipsis = () => String(L.get('fold-ellipsis') ?? '...');

/* Folds in both arrays are sorted and disjoint. Never mutate the array of closed ranges:
   it can be the catalogue itself, and readers use its identity and version for invalidation. */
function publish(b: EdBuffer, closed: EdFold[]) {
  b.folds = closed;
  b._foldVer = (b._foldVer || 0) + 1;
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
  if (!F) { if (insert) publish(b, [insert]); return; }
  const i = foldSlot(F, s);
  let j = i;
  while (j < F.length && F[j].s <= e) j++;
  // An explicit range replacement publishes a new snapshot even when no fold overlapped.
  publish(b, insert ? F.toSpliced(i, j - i, insert) : F.toSpliced(i, j - i));
}
function foldHiding(b: EdBuffer, p: number) { const F = foldsOf(b); return F ? Ed.foldAt(F, bol(b.rope, p)) : null; }
/* The end of the fold that starts at the line end E, or E itself: line-wise operators take the hidden part too. */
const inComparison = (b: EdBuffer) => E.sel?.buffer === b && globalThis.EdSideDiff?.active(E.sel);
H.foldEnd = (b, e) => inComparison(b) ? e : foldOnHeader(b, e)?.e ?? e;
/* Show the line of P: remove the fold that hides it. */
const reveal = Ed.revealFold;
/* Edits move or remove folds: one before a fold shifts it, one inside unfolds it. New lines put right
   after a fold stay outside it, since folds do not grow at their ends (o below a folded headline,
   a heading added under one). A fold whose headline the edit destroyed (x on its star) is removed. */
const prevEdited = H.edited;
H.edited = (b, ed, batch) => {
  if (prevEdited) prevEdited(b, ed, batch);
  const F = foldsOf(b);
  if (!F) return;
  if (!ed) {
    if (!batch?.ops.length) return;
    const changes = Ed.textChanges(batch.ops), kept: EdFold[] = [];
    let i = 0, shift = 0;
    for (const f of F) {
      while (i < changes.length && changes[i].oldEnd <= f.s) {
        const change = changes[i++];
        shift = change.end - change.oldEnd;
      }
      const change = changes[i];
      if (change && change.oldStart <= f.e && !(change.oldStart === f.e && change.oldEnd === f.e &&
          b.rope.charCodeAt(change.start) === 10)) continue;
      const s = f.s + shift, e = f.e + shift, header = bol(b.rope, s);
      if (eol(b.rope, header) !== s || (i > 0 && changes[i - 1].end >= header && f.validHeader && !validHeader(b, f.validHeader, header))) continue;
      kept.push(s === f.s ? f : { ...f, s, e });
    }
    if (kept.length !== F.length || kept.some((f, j) => f !== F[j])) publish(b, kept);
    return;
  }
  const pos = ed.pos, end = pos + ed.del.length, d = ed.ins.length - ed.del.length;
  const r = b.rope, iend = pos + ed.ins.length;
  let near = true, out: EdFold[] | undefined;
  for (let i = foldSlot(F, pos); i < F.length; i++) {
    const f = F[i];
    if (end <= f.s) {
      if (d) { f.s += d; f.e += d; }
      /* Only the first folds after the edit can have their headline line touched by it. */
      if (near) {
        const ls = bol(r, f.s);
        if (ls > iend) near = false;
        else if (eol(r, ls) !== f.s || (f.validHeader && !validHeader(b, f.validHeader, ls))) {
          out ??= F.slice(0, i); continue;
        }
      }
      out?.push(f);
    }
    else if (pos === f.e && !ed.del.length && ed.ins[0] === '\n') out?.push(f);
    else out ??= F.slice(0, i);
  }
  if (out) publish(b, out);
};
function validHeader(b: EdBuffer, predicate: SchemeProcedure, ls: number) {
  const current = E.current, outer = b._validatingFoldHeader;
  E.current = b; b._validatingFoldHeader = ls;
  try { return L.truthy(L.callProc(predicate, [ls + 1])); }
  catch (e) { Ed.reportError(e); return false; }
  finally { b._validatingFoldHeader = outer; E.current = current; }
}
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
  if (!w || !w.folds?.length || inComparison(w)) return;
  let f = foldHiding(w, w.pt);
  if (!f && w._ownerFolds && w.pt === w.rope.length && pre?.b === w && pre.pt < w.pt) {
    // EOF itself isn't hidden. Check whether the motion started inside the fold on the final newline.
    const last = w.folds[w.folds.length - 1];
    if (last.owner && last.e + 1 === w.pt && pre.pt > last.s) f = last;
  }
  if (!f) return;
  if (!pre || pre.b !== w || pre.pt === w.pt) { reveal(w, w.pt); return; }
  const re = L.get('fold-reveal-command-regexp');
  if (re instanceof RegExp && E.lastCommand instanceof Sym) {
    re.lastIndex = 0;
    if (re.test(E.lastCommand.name)) { reveal(w, w.pt); return; }
  }
  // Native outlines can step to EOF. For owner folds the following row must hold a real line.
  const r = w.rope, limit = f.owner ? r.length - 1 : r.length;
  w.pt = w.pt > pre.pt && f.e < limit ? f.e + 1 : Math.max(bol(r, f.s), f.s - 1);
};
D('fold-hidden-p', '&optional POS', '#t when POS (default point) is inside a fold.', ([p]: SchemeValue[]) => {
  const b = cur(); return !!foldHiding(b, L.absent(p) ? b.pt : queryOffset(b, p));
});
function rangeList(b: EdBuffer, nativeOnly: boolean) {
  let list: SchemeValue = NIL;
  const F = foldsOf(b);
  if (F && !(nativeOnly && F === b._ownerFolds))
    for (let i = F.length - 1; i >= 0; i--)
      if (!nativeOnly || !F[i].owner) list = new Pair(bounds(F[i]), list);
  return list;
}
const bounds = (f: EdFold) => new Pair(f.s + 1, f.e + 1);
D('fold-ranges', '&optional BUFFER MODE-ONLY?', 'Closed (START . END) ranges of BUFFER in order. With MODE-ONLY?, exclude owner targets.', ([b, modeOnly]: SchemeValue[]) => rangeList(Ed.toBuffer(b), L.truthy(modeOnly)));
D('closed-fold-at', 'POS', 'Bounds of the closed fold on the line of POS (header or hidden line), or #f.', ([pos]: SchemeValue[]) => {
  const b = cur(), p = queryOffset(b, pos), F = foldsOf(b);
  if (!F) return false;
  const ls = bol(b.rope, p), f = F[foldSlot(F, ls)];
  return f && (f.s < ls || eol(b.rope, ls) === f.s) ? bounds(f) : false;
});
D('fold-reveal', 'POS', 'Open the closed fold hiding POS, returning #t if it was hidden.', ([p]: SchemeValue[]) => {
  const b = cur(); return reveal(b, queryOffset(b, p));
});

function offset(p: SchemeValue) {
  if (typeof p !== 'number' || !Number.isSafeInteger(p)) return signal('wrong-type-argument', 'Fold positions must be integers', p);
  return p - 1;
}
function queryOffset(b: EdBuffer, pos: SchemeValue) {
  const p = offset(pos);
  if (p < (b.restriction?.s ?? 0) || p > (b.restriction?.e ?? b.rope.length))
    signal('args-out-of-range', 'Fold position outside accessible buffer', pos);
  return p;
}
/* Mode folds can end at EOF, or at the accessible end in a narrowed buffer. */
function checkModeRange(b: EdBuffer, s: number, e: number) {
  if (s >= e || b.rope.charCodeAt(s) !== 10 ||
      (e !== (b.restriction?.e ?? b.rope.length) && b.rope.charCodeAt(e) !== 10))
    signal('args-out-of-range', 'Expected a heading newline and the end of a hidden line', s + 1, e + 1);
}
D('replace-fold-range!', 'START END CLOSED? &optional VALID-HEADER?', 'Replace closed ranges intersecting START..END (inclusive) with one mode fold if CLOSED?, or none. Optional VALID-HEADER? is a synchronous, read-only predicate on the line start after header edits; it must not change fold state.', ([a, z, closed, pred]: SchemeValue[]) => {
  const b = cur(), s = queryOffset(b, a), e = queryOffset(b, z);
  if (L.truthy(closed)) {
    checkModeRange(b, s, e);
    replaceFoldRange(b, s, e, L.absent(pred) ? { s, e } : { s, e, validHeader: L.toFn(pred) });
  } else {
    if (s > e) signal('args-out-of-range', 'Invalid fold interval', a, z);
    replaceFoldRange(b, s, e);
  }
  return false;
});
D('set-fold-ranges!', 'RANGES CLOSE-OWNERS? &optional VALID-HEADER?', 'Replace all closed ranges with the ordered disjoint mode RANGES. If CLOSE-OWNERS?, close the owner targets and omit conflicting mode ranges. VALID-HEADER? is the same read-only predicate as for replace-fold-range!.', ([ranges, closeOwners, pred]: SchemeValue[]) => {
  const b = cur(), owners = L.truthy(closeOwners) ? b._ownerFolds : undefined;
  const validHeader = L.absent(pred) ? undefined : L.toFn(pred);
  let list = ranges, i = 0, prev = -1;
  // In an owner-only view nothing crosses the Scheme boundary and the catalogue needs no copy.
  let out: EdFold[] | undefined;
  while (list instanceof Pair) {
    const r = list.car;
    if (!(r instanceof Pair)) return signal('wrong-type-argument', 'Expected a (START . END) fold range', r);
    const s = queryOffset(b, r.car), e = queryOffset(b, r.cdr);
    checkModeRange(b, s, e);
    if (s <= prev) return signal('user-error', 'Mode fold ranges must be ordered and disjoint');
    prev = e;
    if (owners) while (i < owners.length && owners[i].e < s) { if (out) out.push(owners[i]); i++; }
    if (!owners || i === owners.length || e < owners[i].s) {
      out ??= owners ? owners.slice(0, i) : [];
      out.push(validHeader ? { s, e, validHeader } : { s, e });
    }
    list = list.cdr;
  }
  if (list !== NIL) return signal('wrong-type-argument', 'Expected a proper list of fold ranges');
  if (out && owners) while (i < owners.length) out.push(owners[i++]);
  const closed = out ?? owners;
  if (closed !== b.folds && (closed || foldsOf(b))) publish(b, closed ?? []);
  return false;
});

/* A Scheme target is an entry in the same revision-scoped catalogue used by supplied
   views and the Evil fold keys. Identity, not offsets, distinguishes replaced targets. */
class Fold {
  static readonly handles = new WeakMap<EdFold, Fold>();
  readonly buffer: EdBuffer;
  readonly range: EdFold;
  constructor(b: EdBuffer, f: EdFold) { this.buffer = b; this.range = f; Fold.handles.set(f, this); }
  __print() { return '#<fold>'; }
}
D('make-fold', 'START END [BUFFER]', 'Close the lines between heading newline START and last hidden newline END (one-based). Return a fold handle valid until the next edit.', ([start, end, bb]: SchemeValue[]) => {
  const b = Ed.toBuffer(bb);
  if (!E.buffers.includes(b)) return signal('user-error', 'Fold requires a live buffer');
  const s = offset(start), e = offset(end);
  if (s < (b.restriction?.s ?? 0) || e >= (b.restriction?.e ?? b.rope.length) || e <= s || b.rope.charCodeAt(s) !== 10 || b.rope.charCodeAt(e) !== 10)
    return signal('args-out-of-range', 'Expected the heading and final hidden newlines', start, end);
  const defs = b._ownerFolds, i = defs ? foldSlot(defs, s) : 0;
  if (defs && i < defs.length && defs[i].s <= e) return signal('user-error', 'Supplied fold ranges must be disjoint');
  const handle = new Fold(b, { s, e, owner: true });
  const allClosed = !foldsOf(b) ? !defs : b.folds === defs;
  b._ownerFolds = defs ? defs.toSpliced(i, 0, handle.range) : [handle.range];
  if (allClosed) publish(b, b._ownerFolds);
  else replaceFoldRange(b, s, e, handle.range);
  return handle;
});
function changeFold(target: SchemeValue, action: 'open' | 'close' | 'toggle' | 'delete' | 'closed?') {
  if (!(target instanceof Fold)) return signal('wrong-type-argument', 'Expected a fold', target);
  const { buffer: b, range: f } = target, defs = b._ownerFolds;
  const i = defs ? foldSlot(defs, f.s) : -1;
  if (!defs || defs[i] !== f || !E.buffers.includes(b)) return signal('user-error', 'Fold is no longer live');
  const closed = foldOnHeader(b, f.s) === f;
  if (action === 'closed?') return closed;
  if (closed && action !== 'close') replaceFoldRange(b, f.s, f.e);
  else if (!closed && (action === 'close' || action === 'toggle')) replaceFoldRange(b, f.s, f.e, f);
  if (action === 'delete') b._ownerFolds = defs.length === 1 ? undefined : defs.toSpliced(i, 1);
  return false;
}
D('fold-open', 'FOLD', 'Show FOLD’s lines, keeping it as a target for closing again.', ([f]: SchemeValue[]) => changeFold(f, 'open'));
D('fold-close', 'FOLD', 'Hide FOLD’s lines. A closed owner fold supersedes overlapping outline folds.', ([f]: SchemeValue[]) => changeFold(f, 'close'));
D('fold-toggle', 'FOLD', 'Open FOLD if closed, otherwise close it.', ([f]: SchemeValue[]) => changeFold(f, 'toggle'));
D('delete-fold', 'FOLD', 'Open FOLD and remove its toggle target.', ([f]: SchemeValue[]) => changeFold(f, 'delete'));

D('fold-closed?', 'FOLD', '#t if the live owner target FOLD itself is closed, not a mode fold with the same bounds.', ([f]: SchemeValue[]) => changeFold(f, 'closed?'));
D('owner-fold-at', 'POS', 'The live owner target on the line of POS (header or covered line), or #f, whether open or closed.', ([pos]: SchemeValue[]) => {
  const b = cur(), p = queryOffset(b, pos), defs = b._ownerFolds;
  if (!defs) return false;
  const f = defs[foldSlot(defs, p)];
  return f && (p >= f.s || eol(b.rope, p) === f.s) ? Fold.handles.get(f) ?? new Fold(b, f) : false;
});
L.magic('fold-catalogue-generation', () => cur()._foldCatalogueGeneration || 0, null, 'Generation of the current buffer’s last external fold catalogue replacement.');
})();
