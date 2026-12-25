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
interface OTWalk { out: EdOTBatch[]; texts: string[]; real: string; text: string; pending: EdTextOperation; partial: boolean; lostAt: number }

class OTError extends Error {
  declare code: string;
  constructor(code: string, msg: string) { super(msg); this.code = code; }
}
const isHigh = (c: number) => c >= 0xD800 && c <= 0xDBFF;
const isLow = (c: number) => c >= 0xDC00 && c <= 0xDFFF;
/* True when POS lies between the halves of a surrogate pair (R7.8). TEXT is a string or a rope. */
function splitsPair(text: Pick<EdPhysicalText, 'length' | 'charCodeAt'>, pos: number) { return pos > 0 && pos < text.length && isLow(text.charCodeAt(pos)) && isHigh(text.charCodeAt(pos - 1)); }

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
  let t = String(text);
  for (const op of ops) t = applyOp(t, op);
  return t;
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
  let o: EdTextOperation | null = null, cur = len;
  for (const [pos, d, ins] of ops) {
    if (pos < 0 || pos + d.length > cur) throw new OTError('bad_edit', `position ${pos} is outside the text (length ${cur})`);
    const s = single(pos, d.length, ins, cur);
    o = o ? compose(o, s) : s;
    cur += ins.length - d.length;
  }
  return o || retain(Op(), len);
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

/* Sequential ops SEQ (already sequenced) and INC (incoming), both made against TEXT: [seq', inc'] as
   sequential ops with del recomputed, seq' against apply(text, inc) and inc' against apply(text, seq). */
function transformOps(seq: EdOTOp[], inc: EdOTOp[], text: EdText): [EdOTOp[], EdOTOp[]] {
  const t = String(text), len = t.length;
  const [sp, ip] = transform(fromOps(seq, len), fromOps(inc, len));
  return [toOps(sp, apply(t, inc)), toOps(ip, apply(t, seq))];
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
/* True when the op deletes the character a marker at P stood before (the marker is then dead). */
function killsMarker(p: number, pos: number, delLen: number) { return delLen > 0 && p > pos && p < pos + delLen; }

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

/* An op as the least that does the same: without the text that both its sides begin or end with, never parting a
   surrogate pair, and in two when one side then still holds the other. The least of these is themselves. */
function least([pos, del, ins]: EdOTOp): EdOTOp[] {
  const short = Math.min(del.length, ins.length);
  let s = 0, e = 0;
  while (s < short && del[s] === ins[s]) s++;
  if (s && isHigh(del.charCodeAt(s - 1))) s--;
  while (e < short - s && del[del.length - 1 - e] === ins[ins.length - 1 - e]) e++;
  if (e && isLow(del.charCodeAt(del.length - e))) e--;
  pos += s; del = del.slice(s, del.length - e); ins = ins.slice(s, ins.length - e);
  if (!del && !ins) return [];
  const into = del ? ins.indexOf(del) : -1, from = ins ? del.indexOf(ins) : -1;
  if (into >= 0) return [[pos, '', ins.slice(0, into)], [pos + into + del.length, '', ins.slice(into + del.length)]];
  if (from >= 0) return [[pos, del.slice(0, from), ''], [pos + ins.length, del.slice(from + ins.length), '']];
  return [[pos, del, ins]];
}
const leastOperation = (o: EdTextOperation, text: string) => fromOps(toOps(o, text).flatMap(least), text.length);

/* Remove group SKIP from the sequential batches ITEMS ([{ops, cid, undo}], the first applying to text T):
   {out, text, pending, partial}. out is the same history in the coordinates of a text that never had the
   group's edits, text is that text after out, and pending is the operation from the real text after ITEMS
   to it: the undo of the group, transformed through everything after it (R6.17). A later undo batch of a
   group whose batches all lie inside the walk cancels with them, so undoing one's own batches in reverse
   order is exact, as linear undo is; an undo of a group that started before the walk is an ordinary batch.
   partial is true when another batch, the first of them at lostAt, deleted text the undo would delete, so the undo
   shrank. */
function* reduceSeq(items: EdOTBatch[], T: string, skip: OTGroup, first: number, sliced: boolean): Generator<void, OTWalk> {
  /* Cancel the complete undo pairs first, so the group's inverse never meets a batch that a later batch
     undoes again (the delete would shrink and never grow back). */
  const normalized = yield* walk(items, T, null, first, sliced);
  return yield* walk(normalized.out, T, skip, 0, sliced);
}
const UNDO_OP_CHUNK = 64;
/* The foreground planner normally yields between history batches. Large batches also yield
   between subsets of their primitive operations. Each compose/transform is still atomic. */
function* undoApply(text: string, ops: EdOTOp[], reverse: boolean): Generator<void, string> {
  for (let i = 0; i < ops.length; i++) {
    if (i && i % UNDO_OP_CHUNK === 0) yield;
    if (reverse) {
      const [p, del, ins] = ops[ops.length - 1 - i];
      text = applyOp(text, [p, ins, del]);
    } else text = applyOp(text, ops[i]);
  }
  return text;
}
function* undoOperation(ops: EdOTOp[], len: number, reverse: boolean): Generator<void, EdTextOperation> {
  let op: EdTextOperation | undefined;
  for (let i = 0; i < ops.length; i += UNDO_OP_CHUNK) {
    if (i) yield;
    const next = reverse
      ? invert(ops.slice(Math.max(0, ops.length - i - UNDO_OP_CHUNK), ops.length - i))
      : ops.slice(i, i + UNDO_OP_CHUNK);
    const chunk = fromOps(next, op ? op.targetLen : len);
    op = op ? compose(op, chunk) : chunk;
  }
  return op || retain(Op(), len);
}
function* walk(items: EdOTBatch[], T: string, skip: OTGroup | null, first: number, sliced: boolean): Generator<void, OTWalk> {
  const out: EdOTBatch[] = [], texts: string[] = [];
  let real = T, red = real, pending: EdTextOperation | null = null, composed = false, lostAt = -1;
  for (let i = first; i < items.length; i++) {
    if (sliced) yield;
    const b = items[i];
    const large = sliced && b.ops.length > UNDO_OP_CHUNK;
    const after = large ? yield* undoApply(real, b.ops, false) : apply(real, b.ops);
    if (inGroup(b, skip)) {
      const inv = large ? yield* undoOperation(b.ops, after.length, true) : fromOps(invert(b.ops), after.length);
      if (pending) { pending = compose(inv, pending); composed = true; } else pending = inv;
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
        if (sameOperation(leastOperation(r.pending, real), leastOperation(op, real))) {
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
        /* Text put back is no longer taken out, whatever others now write in it. */
        if (composed) { pending = leastOperation(pending, real); composed = false; }
        const op = large ? yield* undoOperation(b.ops, real.length, false) : fromOps(b.ops, real.length);
        const was = deletes(pending);
        const [bp, pp] = transform(op, pending);
        if (lostAt < 0 && deletes(pp) < was) lostAt = i;
        const ops = toOps(bp, red);
        texts.push(red); out.push({ ops, cid: b.cid, undo });
        red = sliced && ops.length > UNDO_OP_CHUNK ? yield* undoApply(red, ops, false) : apply(red, ops);
        pending = pp;
      } else { texts.push(red); out.push({ ops: b.ops, cid: b.cid, undo }); red = after; }
    }
    real = after;
  }
  return { out, texts, real, text: red, pending: pending || retain(Op(), real.length), partial: lostAt >= 0, lostAt };
}

const isSame = ([, del, ins]: EdOTOp) => del === ins;
const groupKey = (cid: unknown, g: unknown) => JSON.stringify([cid, g]);
/* The groups of HISTORY from FIRST on that may put back what they took out, for they do both and in more than one op,
   with the first and the last batch, J and L, of each. */
function* mixedGroups(history: EdOTBatch[], first: number, sliced: boolean) {
  const groups = new Map<string, { j: number; l: number; ops: number; del: boolean; ins: boolean }>();
  for (let i = first; i < history.length; i++) {
    if (sliced && i % UNDO_OP_CHUNK === 0) yield;
    const { ops, cid, undo } = history[i];
    if (!undo || !ops.length) continue;
    const key = groupKey(cid, undo.g), group = groups.get(key) ?? { j: i, l: i, ops: 0, del: false, ins: false };
    group.l = i; group.ops += ops.length;
    for (const [, del, ins] of ops) { if (del) group.del = true; if (ins) group.ins = true; }
    groups.set(key, group);
  }
  for (const [key, g] of groups) if (g.ops < 2 || !g.del || !g.ins) groups.delete(key);
  return groups;
}
/* Give the group of batch J of HISTORY, which begins there on TEXT and ends with batch L, as one batch in the place of
   L: the sum of its batches, in which text taken out and put back is no edit. When others took out a part of it, whose
   undo may still bring that back, this ends before that. */
function* sumGroup(history: EdOTBatch[], text: string, j: number, l: number, sliced: boolean): Generator<void, void> {
  const { cid, undo } = history[j], g = { cid, g: undo!.g };
  let r = yield* walk(history.slice(j, l + 1), text, g, 0, sliced);
  if (r.partial) {
    for (l = j + r.lostAt - 1; !inGroup(history[l], g); l--);
    r = yield* walk(history.slice(j, l + 1), text, g, 0, sliced);
  }
  const ops = invert(toOps(r.pending, r.real).flatMap(least));
  for (let k = j, n = 0; k <= l; k++) history[k] = inGroup(history[k], g) ? { ...history[k], ops: k === l ? ops : [] } : r.out[n++];
}
/* The undo of GROUP ({cid, g}) given HISTORY, the sequential batches [{ver, ops, cid, undo}] from the
   group's first batch to the newest one, and TEXT, the text after them: {op, partial} with op the operation
   on TEXT that undoes the group through everything sequenced after it (R6.17, R6.19). */
function* undoSteps(group: OTGroup, history: EdOTBatch[], text: EdText, first: number, sliced = true,
                    rebased?: (batches: EdOTBatch[]) => void): Generator<void, OTUndo> {
  /* Text replaced by the same text is no edit: its undo changes nothing and is not recorded, so nothing would cancel
     the deletion in it, and the undo of the group which put the text there would find it gone. */
  if (history.some(b => b.ops.some(isSame))) history = history.map(b => b.ops.some(isSame) ? { ...b, ops: b.ops.filter(op => !isSame(op)) } : b);
  /* The same for text taken out in one batch of a group and put back in another, as by r and by a word typed again. */
  const mixed = yield* mixedGroups(history, first, sliced);
  if (mixed.size) history = [...history];
  let end = history.length - 1; // of the run of batches of one group that batch i is in
  let before = String(text);
  for (let i = history.length - 1; i >= first; i--) {
    if (sliced) yield;
    const ops = history[i].ops;
    before = sliced && ops.length > UNDO_OP_CHUNK ? yield* undoApply(before, ops, true) : apply(before, invert(ops));
    const { cid, undo } = history[i];
    if (i > first && undo && inGroup(history[i - 1], { cid, g: undo.g })) continue;
    /* First each run by itself, before what others did between two of them can take out what was put back. */
    const whole = undo && mixed.get(groupKey(cid, undo.g));
    if (whole) {
      yield* sumGroup(history, before, i, end, sliced);
      if (i === whole.j && whole.l > end) yield* sumGroup(history, before, i, whole.l, sliced);
    }
    end = i - 1;
  }
  const r = yield* reduceSeq(history, before, group, first, sliced);
  rebased?.(r.out);
  /* An edit that changes nothing would still move the cursors in it. */
  const ops = toOps(r.pending, text), edits = ops.filter(op => !isSame(op));
  return { op: edits.length === ops.length ? r.pending : fromOps(edits, text.length), partial: r.partial };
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
const OT = { editWireBytes, OTError, apply, applyOp, checkOp, check, invert, delta, fromOps, toOps, applyOperation, compose, transform, transformOps, rebase, shiftMarker, killsMarker, hash, splitsPair, undoOps, undoSteps, textBefore, Op, retain, insert, del };
if (typeof module !== 'undefined' && module.exports) module.exports = OT;
root.EdOT = OT;
})(typeof globalThis !== 'undefined' ? globalThis : self);
