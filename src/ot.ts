/* Operational transform for edwind and its frames (spec §7.5–§7.7, R7.14): one pure module, loaded as a
   classic script in the page (globalThis.EdOT) and with require in Node.

   Two shapes of an edit exist here:
   - ops: the wire and journal form, an array of [pos, del, ins] applied in order, each pos a UTF-16
     code-unit offset into the text after the previous op, del the removed text itself (R7.5);
   - a TextOperation (as in ot.js): retain / insert / delete components over the whole document, the form
     transform and compose work on.
   fromOps and toOps convert; toOps recomputes del from the text the operation applies to (R7.10).

   Transform is the standard pair function: transform(seq, inc) gives [seq', inc'] with
   apply(apply(S, seq), inc') = apply(apply(S, inc), seq'), and an insert of the already sequenced
   operation stays left of a concurrent insert at the same position (R7.9). */
(function (root: typeof globalThis) {
'use strict';

/* A group of batches: its frame's cid and its undo group. */
type OTGroup = { cid: unknown; g: unknown };
interface OTUndo { op: EdTextOperation; partial: boolean }
interface OTWalk { out: EdOTBatch[]; texts: string[]; real: string; text: string; pending: EdTextOperation; partial: boolean }

class OTError extends Error {
  declare code: string;
  constructor(code: string, msg: string) { super(msg); this.code = code; }
}
const UNDO_OP_CHUNK = 64;
const isHigh = (c: number) => c >= 0xD800 && c <= 0xDBFF;
const isLow = (c: number) => c >= 0xDC00 && c <= 0xDFFF;
/* True when POS lies between the halves of a surrogate pair (R7.8). TEXT is a string or a rope. */
function splitsPair(text: Pick<EdPhysicalText, 'length' | 'charCodeAt'>, pos: number) { return pos > 0 && pos < text.length && isLow(text.charCodeAt(pos)) && isHigh(text.charCodeAt(pos - 1)); }

/* The end of a piece of TEXT from FROM with at most MOST letters, no character cut. */
function pieceEnd(text: string, from: number, most: number) { const end = Math.min(text.length, from + most); return end - +splitsPair(text, end); }
/* Whether an edit of TEXT, the DEL letters at POS replaced with INS, leaves characters whole that were. */
function keepsPairs(text: EdText, pos: number, del: number, ins: string) {
  if (splitsPair(text, pos) || splitsPair(text, pos + del) || !ins.isWellFormed()) return false;
  return !!ins || !del || !pos || pos + del >= text.length || !isHigh(text.charCodeAt(pos - 1)) || !isLow(text.charCodeAt(pos + del));
}

/* ---------- sequential ops ---------- */

/* Check one op against TEXT and give back the text after it. Throws OTError bad_edit. */
function applyOp(text: EdText, op: EdOTOp): string {
  checkOp(text, op);
  const [pos, del, ins] = op;
  if (!del && !ins) return String(text);
  return text.slice(0, pos) + ins + text.slice(pos + del.length);
}
/* Check one op against TEXT (a string or a rope) without building the result (R7.7, R7.8). */
function checkOp(text: EdText, op: EdOTOp) {
  if (!Array.isArray(op) || op.length !== 3 || typeof op[0] !== 'number' || typeof op[1] !== 'string' || typeof op[2] !== 'string') throw new OTError('bad_edit', 'an op is [pos, del, ins]');
  const [pos, del, ins] = op;
  if (!Number.isInteger(pos) || pos < 0 || pos > text.length) throw new OTError('bad_edit', `position ${pos} is outside the text (length ${text.length})`);
  if (pos + del.length > text.length) throw new OTError('bad_edit', `deletion at ${pos} runs past the end of the text`);
  if (del && text.slice(pos, pos + del.length) !== del) throw new OTError('bad_edit', `the text at ${pos} is not the one the op deletes`);
  if (splitsPair(text, pos) || splitsPair(text, pos + del.length)) throw new OTError('bad_edit', `position ${pos} splits a surrogate pair`);
  if (ins && (isLow(ins.charCodeAt(0)) && pos > 0 && isHigh(text.charCodeAt(pos - 1)) || isHigh(ins.charCodeAt(ins.length - 1)) && pos + del.length < text.length && isLow(text.charCodeAt(pos + del.length)))) throw new OTError('bad_edit', `the insertion at ${pos} splits a surrogate pair`);
}
/* Apply OPS in order to TEXT (a string), checking each (R7.7). */
function apply(text: EdText, ops: EdOTOp[]) {
  if (!Array.isArray(ops)) throw new OTError('bad_edit', 'ops is not an array');
  return ops.length ? applySteps(String(text), ops, false, false).next().value as string : String(text);
}
/* The same, with OPS inverted, last first, when REVERSE. When SLICED it yields between subsets of OPS. */
function* applySteps(text: string, ops: EdOTOp[], reverse: boolean, sliced: boolean): Generator<void, string> {
  // Each op on a string copies all of it; where this module is loaded alone there is no rope.
  const rope = ops.length > UNDO_OP_CHUNK && root.Rope ? new root.Rope(text) : null;
  for (let i = 0; i < ops.length; i++) {
    if (sliced && i && i % UNDO_OP_CHUNK === 0) yield;
    let op = ops[i];
    if (reverse) { const [p, del, ins] = ops[ops.length - 1 - i]; op = [p, ins, del]; }
    if (!rope) { text = applyOp(text, op); continue; }
    checkOp(rope, op);
    rope.splice(op[0], op[1].length, op[2]);
  }
  return rope ? rope.toString() : text;
}
/* Check OPS against TEXT without building the result for a string: the length and the pieces are what
   a rope-backed buffer needs. Returns the length after the ops. */
function check(text: EdText, ops: EdOTOp[]) {
  if (!Array.isArray(ops)) throw new OTError('bad_edit', 'ops is not an array');
  /* One op, as a keystroke sends, is checked on TEXT itself: apply would join a rope into one string first,
     which cost a 10 MB buffer 5 ms an edit. */
  if (ops.length === 1) { checkOp(text, ops[0]); return text.length - ops[0][1].length + ops[0][2].length; }
  return apply(text, ops).length;
}
/* The inverse of OPS: each op inverted and the order reversed (R6.16). */
function invert(ops: EdOTOp[]) { const out: EdOTOp[] = []; for (let i = ops.length - 1; i >= 0; i--) { const [p, d, n] = ops[i]; out.push([p, n, d]); } return out; }
/* Length change of OPS. */
function delta(ops: EdOTOp[]) { let d = 0; for (const [, del, ins] of ops) d += ins.length - del.length; return d; }

/* ---------- TextOperation ---------- */

/* Components: a positive number retains, a negative number deletes, a string inserts. */
function Op(): EdTextOperation { return { c: [], baseLen: 0, targetLen: 0 }; }
function retain(o: EdTextOperation, n: number) {
  if (!n) return o;
  o.baseLen += n; o.targetLen += n;
  const c = o.c, last = c[c.length - 1];
  if (typeof last === 'number' && last > 0) c[c.length - 1] = last + n; else c.push(n);
  return o;
}
function insert(o: EdTextOperation, s: string) {
  if (!s) return o;
  o.targetLen += s.length;
  const c = o.c, last = c[c.length - 1];
  if (typeof last === 'string') c[c.length - 1] = last + s;
  else if (typeof last === 'number' && last < 0) {
    /* An insert next to a delete goes before it, so every operation has one normal form. */
    const prev = c[c.length - 2];
    if (typeof prev === 'string') c[c.length - 2] = prev + s;
    else { c[c.length] = last; c[c.length - 2] = s; }
  } else c.push(s);
  return o;
}
function del(o: EdTextOperation, n: number) {
  if (!n) return o;
  o.baseLen += n;
  const c = o.c, last = c[c.length - 1];
  if (typeof last === 'number' && last < 0) c[c.length - 1] = last - n; else c.push(-n);
  return o;
}
const isRetain = (x: unknown) => typeof x === 'number' && x > 0;
const isDelete = (x: unknown) => typeof x === 'number' && x < 0;
const isInsert = (x: unknown): x is string => typeof x === 'string';

/* One op [pos, del, ins] against a text of length LEN as an operation. */
function single(pos: number, delLen: number, ins: string, len: number) { const o = Op(); retain(o, pos); del(o, delLen); insert(o, ins); retain(o, len - pos - delLen); return o; }
/* Sequential OPS against a text of length LEN as one operation. */
function fromOps(ops: EdOTOp[], len: number) {
  // Cursor batches are emitted right-to-left in the original coordinates.
  // Compose them directly; applying compose to a growing prefix would rescan
  // all preceding components once per caret.
  if (ops.length > 1) {
    let next = len + 1, valid = true;
    for (const [pos, removed] of ops) {
      if (pos < 0 || pos >= next || pos + removed.length > Math.min(len, next)) { valid = false; break; }
      next = pos;
    }
    if (valid) {
      const out = Op();
      let pos = 0;
      for (let i = ops.length - 1; i >= 0; i--) {
        const [at, removed, ins] = ops[i];
        retain(out, at - pos); insert(out, ins); del(out, removed.length);
        pos = at + removed.length;
      }
      return retain(out, len - pos);
    }
  }
  const lengths: number[] = [];
  let cur = len;
  for (const [pos, d, ins] of ops) {
    if (pos < 0 || pos + d.length > cur) throw new OTError('bad_edit', `position ${pos} is outside the text (length ${cur})`);
    lengths.push(cur);
    cur += ins.length - d.length;
  }
  // By halves, for the same reason.
  const all = (from: number, to: number): EdTextOperation => {
    if (to - from === 1) { const [pos, d, ins] = ops[from]; return single(pos, d.length, ins, lengths[from]); }
    const mid = (from + to) >> 1;
    return compose(all(from, mid), all(mid, to));
  };
  return ops.length ? all(0, ops.length) : retain(Op(), len);
}
/* Operation O as sequential ops against TEXT, the text it applies to (a string or a rope); del is read
   from TEXT. A delete and an insert at one place merge into one replacement op (R6.12). */
function toOps(o: EdTextOperation, text: EdText) {
  if (o.baseLen !== text.length) throw new OTError('bad_edit', `the operation expects a text of ${o.baseLen} units, not ${text.length}`);
  const out: EdOTOp[] = [];
  let cur = 0, shift = 0;
  const c = o.c;
  for (let i = 0; i < c.length; i++) {
    const x = c[i];
    if (isRetain(x)) { cur += x as number; continue; }
    let d = '', ins = '';
    if (isInsert(x)) { ins = x; if (isDelete(c[i + 1])) { d = text.slice(cur, cur - (c[i + 1] as number)); cur -= c[i + 1] as number; i++; } }
    else { d = text.slice(cur, cur - x); cur -= x; if (isInsert(c[i + 1])) { ins = c[i + 1] as string; i++; } }
    out.push([cur - d.length + shift, d, ins]);
    shift += ins.length - d.length;
  }
  return out;
}
/* Every operation has one normal form, so equal ones have equal components. */
const sameOperation = (a: EdTextOperation, b: EdTextOperation) => a.c.length === b.c.length && a.c.every((x, i) => x === b.c[i]);
/* Apply operation O to string S. */
function applyOperation(s: string, o: EdTextOperation) {
  if (s.length !== o.baseLen) throw new OTError('bad_edit', 'the operation expects a different text length');
  const parts: string[] = [];
  let i = 0;
  for (const x of o.c) {
    if (isRetain(x)) { parts.push(s.slice(i, i + (x as number))); i += x as number; }
    else if (isInsert(x)) parts.push(x);
    else i -= x;
  }
  if (i !== s.length) throw new OTError('bad_edit', 'the operation does not cover the text');
  return parts.join('');
}

/* compose(a, b): the operation that does A then B. */
function compose(a: EdTextOperation, b: EdTextOperation) {
  if (a.targetLen !== b.baseLen) throw new OTError('bad_edit', 'compose: the base of the second operation is not the target of the first');
  const o = Op(), A = a.c, B = b.c;
  let i = 0, j = 0, x: number | string | undefined = A[i++], y: number | string | undefined = B[j++];
  for (;;) {
    if (x === undefined && y === undefined) break;
    if (isDelete(x)) { del(o, -x); x = A[i++]; continue; }
    if (isInsert(y)) { insert(o, y); y = B[j++]; continue; }
    if (x === undefined || y === undefined) throw new OTError('bad_edit', 'compose: the operations do not line up');
    if (isRetain(x) && isRetain(y)) {
      if ((x as number) > y) { retain(o, y); (x as number) -= y; y = B[j++]; } else if (x === y) { retain(o, x); x = A[i++]; y = B[j++]; } else { retain(o, x as number); y -= x as number; x = A[i++]; }
    } else if (isInsert(x) && isDelete(y)) {
      if (x.length > -y) { x = x.slice(-y); y = B[j++]; } else if (x.length === -y) { x = A[i++]; y = B[j++]; } else { y += x.length; x = A[i++]; }
    } else if (isInsert(x) && isRetain(y)) {
      if (x.length > y) { insert(o, x.slice(0, y)); x = x.slice(y); y = B[j++]; } else if (x.length === y) { insert(o, x); x = A[i++]; y = B[j++]; } else { insert(o, x); y -= x.length; x = A[i++]; }
    } else if (isRetain(x) && isDelete(y)) {
      if ((x as number) > -y) { del(o, -y); (x as number) += y; y = B[j++]; } else if (x === -y) { del(o, x); x = A[i++]; y = B[j++]; } else { del(o, x as number); y += x as number; x = A[i++]; }
    } else throw new OTError('bad_edit', 'compose: unreachable');
  }
  return o;
}

/* transform(a, b) for two operations on one text: [a', b'] with a' applied after b and b' after a.
   A's insert at a position where B also inserts stays left: call it with the sequenced operation as A. */
function transform(a: EdTextOperation, b: EdTextOperation): [EdTextOperation, EdTextOperation] {
  if (a.baseLen !== b.baseLen) throw new OTError('bad_edit', 'transform: the operations have different bases');
  const ap = Op(), bp = Op(), A = a.c, B = b.c;
  let i = 0, j = 0, x: number | string | undefined = A[i++], y: number | string | undefined = B[j++];
  for (;;) {
    if (x === undefined && y === undefined) break;
    if (isInsert(x)) { insert(ap, x); retain(bp, x.length); x = A[i++]; continue; }
    if (isInsert(y)) { retain(ap, y.length); insert(bp, y); y = B[j++]; continue; }
    if (x === undefined || y === undefined) throw new OTError('bad_edit', 'transform: the operations do not line up');
    let n;
    if (isRetain(x) && isRetain(y)) {
      if (x > y) { n = y; x -= y; y = B[j++]; } else if (x === y) { n = x; x = A[i++]; y = B[j++]; } else { n = x; y -= x; x = A[i++]; }
      retain(ap, n); retain(bp, n);
    } else if (isDelete(x) && isDelete(y)) {
      /* Both delete the same text: it goes once (R7.10). */
      if (-x > -y) { x -= y; y = B[j++]; } else if (x === y) { x = A[i++]; y = B[j++]; } else { y -= x; x = A[i++]; }
    } else if (isDelete(x) && isRetain(y)) {
      if (-x > y) { n = y; x += y; y = B[j++]; } else if (-x === y) { n = y; x = A[i++]; y = B[j++]; } else { n = -x; y += x; x = A[i++]; }
      del(ap, n);
    } else if (isRetain(x) && isDelete(y)) {
      if (x > -y) { n = -y; x += y; y = B[j++]; } else if (x === -y) { n = x; x = A[i++]; y = B[j++]; } else { n = x; y += x; x = A[i++]; }
      del(bp, n);
    } else throw new OTError('bad_edit', 'transform: unreachable');
  }
  return [ap, bp];
}

/* Rebase INC, made against the text of length BASELEN at some version, through the sequenced batches
   LATER ([{ops, len}] in order, len = the length each batch applied to) and give back the operation that
   applies to the text after them. */
function rebase(inc: EdOTOp[], baseLen: number, later: { ops: EdOTOp[]; len: number }[]) {
  let o = fromOps(inc, baseLen);
  for (const b of later) {
    if (b.len !== o.baseLen) throw new OTError('bad_edit', 'rebase: the history does not line up');
    o = transform(fromOps(b.ops, b.len), o)[1];
  }
  return o;
}

/* ---------- markers (R7.13, R6.12) ---------- */

/* Where a marker at P of TYPE ('before' or 'after') goes after the op [pos, del, ins]: Edwin's shiftMarkers rule. */
function shiftMarker(p: number, type: 'before' | 'after', pos: number, delLen: number, insLen: number) {
  const e = pos + delLen;
  if (p < pos) return p;
  if (p > e || (delLen && p === e)) return p + insLen - delLen;
  return type === 'after' ? pos + insLen : pos;
}

/* ---------- divergence check (R7.14) ---------- */

/* 32-bit FNV-1a over the UTF-16 code units of TEXT (a string, or a rope with chunks). */
function hash(text: EdText) {
  let h = 0x811c9dc5;
  const chunks = (text as Rope).ch && Array.isArray((text as Rope).ch) ? (text as Rope).ch : [String(text)];
  for (const s of chunks) for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/* ---------- undo (R6.16–R6.19) ---------- */

/* Delete units of operation O. */
function deletes(o: EdTextOperation) { let n = 0; for (const x of o.c) if (isDelete(x)) n -= x as number; return n; }
/* The text before a sequence of batches, from the text after them: inverted back, newest first. */
function textBefore(text: EdText, batches: EdOTBatch[]) {
  let t = String(text);
  for (let i = batches.length - 1; i >= 0; i--) t = apply(t, invert(batches[i].ops));
  return t;
}
/* Is batch B a (non-undo) batch of group G = {cid, g}? */
const inGroup = (b: EdOTBatch, g: OTGroup | null) => !!g && b.cid === g.cid && !!b.undo && b.undo.g === g.g;

/* Remove group SKIP from the sequential batches ITEMS ([{ops, cid, undo}], the first applying to text T):
   {out, text, pending, partial}. out is the same history in the coordinates of a text that never had the
   group's edits, text is that text after out, and pending is the operation from the real text after ITEMS
   to it: the undo of the group, transformed through everything after it (R6.17). A later undo batch of a
   group whose batches all lie inside the walk cancels with them, so undoing one's own batches in reverse
   order is exact, as linear undo is; an undo of a group that started before the walk is an ordinary batch.
   partial is true when another batch deleted text the undo would delete, so the undo shrank. */
function* reduceSeq(items: EdOTBatch[], T: string, skip: OTGroup, first: number, sliced: boolean): Generator<void, OTWalk> {
  /* Cancel the complete undo pairs first, so the group's inverse never meets a batch that a later batch
     undoes again (the delete would shrink and never grow back). */
  const normalized = yield* walk(items, T, null, first, sliced);
  return yield* walk(normalized.out, T, skip, 0, sliced);
}
/* The foreground planner normally yields between history batches. Large batches also yield
   between subsets of their primitive operations. Each compose/transform is still atomic. */
function* undoOperation(ops: EdOTOp[], len: number, reverse: boolean): Generator<void, EdTextOperation> {
  // Parts in order, each of more chunks than the next: only parts of as many chunks are composed, so no part is
  // gone through once per chunk after it.
  const parts: { op: EdTextOperation; chunks: number }[] = [];
  for (let i = 0; i < ops.length; i += UNDO_OP_CHUNK) {
    if (i) yield;
    const next = reverse
      ? invert(ops.slice(Math.max(0, ops.length - i - UNDO_OP_CHUNK), ops.length - i))
      : ops.slice(i, i + UNDO_OP_CHUNK);
    let part = { op: fromOps(next, parts.at(-1)?.op.targetLen ?? len), chunks: 1 };
    while (parts.at(-1)?.chunks === part.chunks) {
      const before = parts.pop()!;
      yield;
      part = { op: compose(before.op, part.op), chunks: 2 * part.chunks };
    }
    parts.push(part);
  }
  let op = parts.pop()?.op;
  while (parts.length) { yield; op = compose(parts.pop()!.op, op!); }
  return op ?? retain(Op(), len);
}
function* walk(items: EdOTBatch[], T: string, skip: OTGroup | null, first: number, sliced: boolean): Generator<void, OTWalk> {
  const out: EdOTBatch[] = [], texts: string[] = [];
  let real = T, red = real, pending: EdTextOperation | null = null, partial = false;
  for (let i = first; i < items.length; i++) {
    if (sliced) yield;
    const b = items[i];
    const large = sliced && b.ops.length > UNDO_OP_CHUNK;
    const after = large ? yield* applySteps(real, b.ops, false, true) : apply(real, b.ops);
    if (inGroup(b, skip)) {
      const inv = large ? yield* undoOperation(b.ops, after.length, true) : fromOps(invert(b.ops), after.length);
      pending = pending ? compose(inv, pending) : inv;
      real = after; continue;
    }
    let cancelled = false, undo = b.undo;
    /* An undo of a group whose batches all lie in out cancels with them, and so does a redo (re) with the undo it
       takes back: the real text after it is the reduced text without that group. Only the first pass (no skip, so pending is null) meets these.
       The tag alone proves nothing: another writer chose it, the group may have begun before the walk, and an
       insertion can come back on the other side of its neighbour. So the batch must be that very undo. One that
       changed nothing takes nothing back: others had removed the group's text, and their undo may still bring it. */
    const undoes = b.undo?.of ?? b.undo?.re;
    if (!pending && undoes !== undefined && b.ops.length) {
      const g = { cid: b.undo!.ofCid === undefined ? b.cid : b.undo!.ofCid, g: undoes };
      const j = out.findIndex(x => inGroup(x, g));
      if (j >= 0) {
        const r = yield* reduceSeq(out, texts[j], g, j, sliced);
        const op = large ? yield* undoOperation(b.ops, real.length, false) : fromOps(b.ops, real.length);
        if (sameOperation(r.pending, op) || sameOperation(withoutSame(r.pending, real), op)) {
          out.length = texts.length = j;
          for (let k = 0; k < r.out.length; k++) {
            if (sliced && k && k % UNDO_OP_CHUNK === 0) yield;
            out.push(r.out[k]); texts.push(r.texts[k]);
          }
          red = r.text;
          cancelled = true;
        } else undo = { g: b.undo!.g };   // an ordinary batch from here on: each nested walk would try it again
      }
    }
    if (!cancelled) {
      if (pending) {
        const op = large ? yield* undoOperation(b.ops, real.length, false) : fromOps(b.ops, real.length);
        const was = deletes(pending);
        const [bp, pp] = transform(op, pending);
        if (deletes(pp) < was) partial = true;
        const ops = toOps(bp, red);
        texts.push(red); out.push({ ops, cid: b.cid, undo });
        red = sliced && ops.length > UNDO_OP_CHUNK ? yield* applySteps(red, ops, false, true) : apply(red, ops);
        pending = pp;
      } else { texts.push(red); out.push({ ops: b.ops, cid: b.cid, undo }); red = after; }
    }
    real = after;
  }
  return { out, texts, real, text: red, pending: pending || retain(Op(), real.length), partial };
}

const isSame = ([, del, ins]: EdOTOp) => del === ins;
/* Operation O on TEXT without the places where it replaces text by the same text, as withoutNoops leaves the batches. */
function withoutSame(o: EdTextOperation, text: string) {
  const ops = toOps(o, text), edits = ops.filter(op => !isSame(op));
  return edits.length === ops.length ? o : fromOps(edits, text.length);
}
const groupKey = (cid: unknown, g: unknown) => JSON.stringify([cid, g]);
const isUndo = (b: EdOTBatch) => (b.undo?.of ?? b.undo?.re) !== undefined;
/* The first and last batch of each group of HISTORY from FIRST on, those of them that take another group back, and by how
   much it changes the text's length. */
function* groupSpans(history: EdOTBatch[], first: number, sliced: boolean) {
  const spans = new Map<string, { start: number; last: number; delta: number; back?: number; backLast?: number }>();
  for (let i = first; i < history.length; i++) {
    if (sliced && i % UNDO_OP_CHUNK === 0) yield;
    const { ops, cid, undo } = history[i];
    if (!undo) continue;
    const key = groupKey(cid, undo.g), span = spans.get(key) ?? { start: i, last: i, delta: 0 };
    span.last = i; span.delta += delta(ops);
    if (isUndo(history[i])) { span.back ??= i; span.backLast = i; }
    spans.set(key, span);
  }
  return spans;
}
/* BATCHES, which lead from BEFORE to TEXT, with all that the undo GROUP took back in the first of them, and the others, also
   what a change hook wrote meanwhile, as they are after that; null when the undo deleted some of what they wrote. */
function* gathered(batches: EdOTBatch[], before: string, text: string, group: OTGroup, sliced: boolean): Generator<void, EdOTBatch[] | null> {
  const between: { at: number; back: EdTextOperation }[] = [], out = batches.map(b => ({ ...b, ops: [] as EdOTOp[] }));
  const operation = function* (ops: EdOTOp[], len: number, back: boolean) {
    return sliced && ops.length > UNDO_OP_CHUNK ? yield* undoOperation(ops, len, back) : fromOps(back ? invert(ops) : ops, len);
  };
  let all = retain(Op(), before.length), len = before.length;
  for (const [at, b] of batches.entries()) {
    if (sliced) yield;
    const from = len;
    len += delta(b.ops);
    if (!inGroup(b, group) || !isUndo(b)) { between.push({ at, back: yield* operation(b.ops, len, true) }); continue; }
    let op = yield* operation(b.ops, from, false);
    for (const other of between.toReversed()) {
      const was = deletes(other.back);
      [op, other.back] = transform(op, other.back);
      if (deletes(other.back) < was) return null;
    }
    all = compose(all, op);
  }
  for (const { at, back } of between.toReversed()) {
    if (sliced) yield;
    const ops = toOps(back, text);
    out[at].ops = invert(ops); text = apply(text, ops);
  }
  out[0].ops = toOps(all, before);
  return out;
}
/* HISTORY from FIRST on, which ends with TEXT, with the groups emptied that change nothing: they take text out and put
   the same back, as r and a word typed again do. The undo of such a group changes nothing and is not recorded, so
   nothing would cancel the deletion in it, and the undo of the group which put the text there would find it gone.
   An undo or redo that was large, or met a change hook that writes, came in several batches: it becomes one, before what
   others wrote between them, for walk cancels it only as a whole. */
function* withoutNoops(history: EdOTBatch[], text: string, first: number, sliced: boolean): Generator<void, { history: EdOTBatch[]; before: string }> {
  history = history.map(b => b.ops.some(isSame) ? { ...b, ops: b.ops.filter(op => !isSame(op)) } : b);
  const spans = yield* groupSpans(history, first, sliced);
  let before = text, after = text, end = history.length - 1; // the batches from i to END are of one group
  for (let i = history.length - 1; i >= first; i--) {
    if (sliced) yield;
    const { ops, cid, undo } = history[i];
    before = sliced && ops.length > UNDO_OP_CHUNK ? yield* applySteps(before, ops, true, true) : apply(before, invert(ops));
    const group = undo ? { cid, g: undo.g } : null;
    if (isUndo(history[i])) {
      const { back, backLast } = spans.get(groupKey(cid, undo!.g))!;
      if (i === back && backLast! > i) {
        const batches = history.slice(i, backLast! + 1), last = end;
        let text = before;
        for (const b of batches) text = sliced && b.ops.length > UNDO_OP_CHUNK ? yield* applySteps(text, b.ops, false, true) : apply(text, b.ops);
        const one = yield* gathered(batches, before, text, group!, sliced);
        if (one) {
          history.splice(i, batches.length, ...one);
          // Others wrote between its batches: the text after those that stand here is another now, and more of the group
          // may come before them.
          if (last < backLast!) after = one.slice(0, last - i + 1).reduce((t, b) => apply(t, b.ops), before);
        }
      }
    }
    if (i > first && inGroup(history[i - 1], group)) continue;
    if (!isUndo(history[i])) {
      if (before === after) for (let k = i; k <= end; k++) history[k] = { ...history[k], ops: [] };
      else if (group) {
        /* Others may have written between two batches of it. */
        const { start, last, delta } = spans.get(groupKey(cid, group.g))!;
        if (i === start && last > end && !delta) {
          let r: OTWalk | null = null;
          // Without the group, a text that never was, the edits of others can part a surrogate pair.
          try { r = yield* walk(history.slice(i, last + 1), before, group, 0, sliced); } catch (e) { if (!(e instanceof OTError)) throw e; }
          if (r && !r.partial && r.text === r.real)
            for (let k = i, n = 0; k <= last; k++) history[k] = inGroup(history[k], group) ? { ...history[k], ops: [] } : r.out[n++];
        }
      }
    }
    end = i - 1; after = before;
  }
  return { history, before };
}
/* The undo of GROUP ({cid, g}) given HISTORY, the sequential batches [{ver, ops, cid, undo}] from the
   group's first batch to the newest one, and TEXT, the text after them: {op, partial} with op the operation
   on TEXT that undoes the group through everything sequenced after it (R6.17, R6.19). */
function* undoSteps(group: OTGroup, history: EdOTBatch[], text: EdText, first: number, sliced = true,
                    rebased?: (batches: EdOTBatch[]) => void): Generator<void, OTUndo> {
  const real = yield* withoutNoops(history, String(text), first, sliced);
  const r = yield* reduceSeq(real.history, real.before, group, first, sliced);
  rebased?.(r.out);
  return { op: r.pending, partial: r.partial };
}
function undoOps(group: OTGroup, history: EdOTBatch[], text: EdText) {
  // With slicing disabled the very first advance finishes the walk.
  const r = undoSteps(group, history, text, 0, false).next();
  if (r.done) return r.value;
  throw new Error('Synchronous undo suspended');
}

/* One UTF-8 NDJSON frame, including its newline: the budget for a checked plan,
   sequenced publication and an otherwise empty client's edit queue. */
const editWireBytes = 4 * 1024 * 1024;
const OT = { editWireBytes, OTError, apply, applySteps, applyOp, checkOp, check, invert, delta, fromOps, toOps, applyOperation, compose, transform, rebase, shiftMarker, hash, splitsPair, pieceEnd, keepsPairs, undoOps, undoSteps, textBefore, Op, retain, insert, del };
if (typeof module !== 'undefined' && module.exports) module.exports = OT;
root.EdOT = OT;
})(typeof globalThis !== 'undefined' ? globalThis : self);
