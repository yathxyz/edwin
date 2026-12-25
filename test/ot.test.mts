// OT properties (spec §16.2, R16.1–R16.4) over src/ot.ts: convergence of random replicas,
// intention cases, marker agreement and undo. The scenarios come from a seeded generator, so a failing
// case is one integer; those go to ot-seeds.json and are replayed forever (R16.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { rng, randText, randOp, Server, Client, session } from './ot-sim.mts';
import type { OTModule, EditOp, SimBatch, UndoBatch } from './ot-sim.mts';

const require = createRequire(import.meta.url);
// fast-check is a dev dependency pinned in tools/package-lock.json (R15.1); NODE_PATH names its node_modules.
const fc = require('fast-check'); // any: fast-check's types are not resolvable from edwin/ (it lives in tools/node_modules)
const OT = require('../src/ot.ts') as OTModule;
const SEEDS: number[] = JSON.parse(readFileSync(new URL('./ot-seeds.json', import.meta.url), 'utf8'));
const RUNS = Number(process.env.OT_RUNS || 10000);

const seeds = fc.integer({ min: 1, max: 2 ** 31 - 1 });
const params = { numRuns: RUNS, examples: SEEDS.map(s => [s]), seed: Number(process.env.OT_SEED || 0) || undefined, verbose: 1 };

test('R16.1 convergence: every replica ends with the server text', () => {
  fc.assert(fc.property(seeds, (seed: number) => {
    const { server, clients } = session(seed);
    for (const c of clients) {
      assert.equal(c.inflight, null, `seed ${seed}: an edit never acked`);
      assert.equal(c.text, server.text, `seed ${seed}: ${c.cid} diverged`);
      assert.equal(OT.hash(c.text), OT.hash(server.text));
    }
    // Version numbers are continuous.
    server.hist.forEach((b, i) => assert.equal(b.ver, i + 1));
  }), params);
});

/* A marker's position is not a function of the text alone when a concurrent insert lands exactly where a
   deletion collapsed the range the marker stood at or next to: which side of the insert it ends on then
   depends on the order the two replicas applied them (an after marker at the start of a deleted range, a
   before marker at its end). So the property holds for markers no deletion reached; a marker a deletion
   covered is dead in Edwin's sense and skipped as well. Recorded in docs/steps.md (E1). */
test('R16.3 markers: markers no deletion reached agree between every replica and the server', () => {
  fc.assert(fc.property(seeds, (seed: number) => {
    const { server, clients } = session(seed);
    server.markers.forEach((m, i) => {
      for (const c of clients) {
        const cm = c.markers[i];
        if (m.dead || cm.dead || m.touched || cm.touched) continue;
        assert.equal(cm.pos, m.pos, `seed ${seed}: marker ${i} (${m.type}) at ${cm.pos} in ${c.cid}, ${m.pos} on the server; text ${JSON.stringify(server.text)}`);
      }
    });
  }), params);
});

test('R16.2 intention: same-position inserts order by sequence', () => {
  const t = 'ab';
  const [seqp, incp] = OT.transformOps([[1, '', 'X']], [[1, '', 'Y']], t);
  assert.equal(OT.apply(OT.apply(t, [[1, '', 'X']]), incp), 'aXYb');
  assert.equal(OT.apply(OT.apply(t, [[1, '', 'Y']]), seqp), 'aXYb');
});
test('R16.2 intention: overlapping deletes remove the union once, del recomputed', () => {
  const t = 'abcdef';
  const [seqp, incp] = OT.transformOps([[1, 'bcd', '']], [[2, 'cde', '']], t);
  assert.deepEqual(incp, [[1, 'e', '']]);
  assert.deepEqual(seqp, [[1, 'b', '']]);
  assert.equal(OT.apply(OT.apply(t, [[1, 'bcd', '']]), incp), 'af');
});
test('R16.2 intention: an insert inside a concurrently deleted range survives at its start', () => {
  const t = 'abcdef';
  const [seqp, incp] = OT.transformOps([[1, 'bcde', '']], [[3, '', 'XY']], t);
  assert.deepEqual(incp, [[1, '', 'XY']]);
  assert.equal(OT.apply(OT.apply(t, [[1, 'bcde', '']]), incp), 'aXYf');
  assert.equal(OT.apply(OT.apply(t, [[3, '', 'XY']]), seqp), 'aXYf');
});
test('R7.7, R7.8: bad edits are refused', () => {
  assert.throws(() => OT.apply('abc', [[1, 'x', '']]), (e: Error & { code?: string }) => e.code === 'bad_edit');
  assert.throws(() => OT.apply('abc', [[4, '', 'x']]), (e: Error & { code?: string }) => e.code === 'bad_edit');
  assert.throws(() => OT.apply('a😀b', [[2, '', 'x']]), (e: Error & { code?: string }) => e.code === 'bad_edit');
  assert.throws(() => OT.apply('a😀b', [[1, '\uD83D', '']]), (e: Error & { code?: string }) => e.code === 'bad_edit');
  assert.equal(OT.apply('a😀b', [[1, '😀', '🧪']]), 'a🧪b');
});
test('R7.8: the first and the last character of two units are whole; units beside their range are single', () => {
  for (const [text, whole] of [
    ['\u{10000}', true], ['\u{103FF}', true], ['\u{10FC00}', true], ['\u{10FFFF}', true],
    ['\uD7FF\uDC00', false], ['\uE000\uDC00', false], ['\uD800\uDBFF', false], ['\uD800\uE000', false], ['\uDC00\uDC00', false],
  ] as [string, boolean][]) {
    const name = Array.from({ length: 2 }, (_, i) => text.charCodeAt(i).toString(16)).join(' ');
    assert.equal(OT.splitsPair(text, 1), whole, name);
    for (const op of [[1, '', 'x'], [1, text[1], ''], [0, text[0], '']] as EditOp[]) {
      if (whole) assert.throws(() => OT.check(text, [op]), /splits a surrogate pair/, name); else assert.equal(OT.check(text, [op]), 2 + op[2].length - op[1].length, name);
    }
  }
});
test('R7.8: an insertion may stand beside half of a pair, but not complete it', () => {
  const H = '\uD83D', L = '\uDE00';
  for (const [text, op] of [
    [H, [1, '', L]], ['a' + H, [2, '', L + 'b']], [H + 'a', [1, 'a', L]], [L, [0, '', H]], [L + 'a', [0, '', 'b' + H]], ['a' + L, [0, 'a', H]],
  ] as [string, EditOp][]) assert.throws(() => OT.check(text, [op]), { code: 'bad_edit', message: `the insertion at ${op[0]} splits a surrogate pair` }, JSON.stringify([text, op]));
  for (const [text, op] of [
    [H, [1, '', 'x']], [H, [0, '', 'x']], [L, [0, '', 'x']], [L, [1, '', 'x']], [H, [0, '', H]], [H, [1, '', H]], [L, [0, '', L]], [L, [1, '', L]],
    [H, [0, '', L]], [L, [1, '', H]], ['a', [0, '', L]], ['a', [1, '', L]], ['a', [0, '', H]], ['a', [1, '', H]], [H + 'a', [1, 'a', '']], ['a' + L, [0, 'a', '']],
  ] as [string, EditOp][]) assert.equal(OT.check(text, [op]), text.length + op[2].length - op[1].length, JSON.stringify([text, op]));
});
test('R7.14 hash: FNV-1a over UTF-16 units, the same for a rope', () => {
  assert.equal(OT.hash(''), 0x811c9dc5);
  assert.equal(OT.hash('a'), ((0x811c9dc5 ^ 0x61) * 0x01000193) >>> 0);
  assert.equal(OT.hash({ ch: ['hel', 'lo 😀'] }), OT.hash('hello 😀'));
});
test('R6.16 invert', () => {
  const ops: EditOp[] = [[0, '', 'ab'], [1, 'b', 'c']];
  const t = OT.apply('xy', ops);
  assert.equal(OT.apply(t, OT.invert(ops)), 'xy');
});

/* R16.4: writers A and B edit their own zones of one document; undoing all of A's groups through the
   server's history gives B's result on the original A text, and never a bad_edit. */
test('R16.4 undo: undoing one writer restores the other writers’ text', () => {
  fc.assert(fc.property(seeds, (seed: number) => {
    const r = rng(seed);
    const SEP = '\n====\n';
    const aText = randText(r, r.int(1, 15)), bText = randText(r, r.int(1, 15));
    const text = aText + SEP + bText;
    const server = new Server(text, []);
    const A = new Client('A', server, []), B = new Client('B', server, []);
    const clients = [A, B];
    // Each writer's zone end is a marker: before type for A (its zone ends at the separator), after for B's start.
    const zones: Record<string, { lo: (c: Client) => number; hi: (c: Client) => number }> = { A: { lo: () => 0, hi: c => zoneEnd(c) }, B: { lo: c => zoneStart(c), hi: c => c.text.length } };
    const zoneEnd = (c: Client) => c.text.indexOf(SEP), zoneStart = (c: Client) => c.text.indexOf(SEP) + SEP.length;
    let groups = 0, n = r.int(1, 12);
    const drain = () => { while (clients.some(c => c.inbox.length)) { const c = r.pick(clients); if (c.inbox.length) c.recv(c.inbox.shift()!); } };
    while (groups < n) {
      const c = r.pick(clients), z = zones[c.cid];
      const lo = z.lo(c), hi = z.hi(c);
      if (hi <= lo && r.next() < 0.5) { if (c.inbox.length) c.recv(c.inbox.shift()!); continue; }
      const op = randOp(r, c.text, [lo, Math.max(lo, hi)]);
      c.local([op], false, { g: 'g' + groups }); groups++;
      if (r.next() < 0.5) { const d = r.pick(clients); if (d.inbox.length) d.recv(d.inbox.shift()!); }
    }
    drain();
    assert.equal(A.text, server.text); assert.equal(B.text, server.text);
    const before = server.text;
    // Undo every A batch, newest first, as the server command does (R6.19), each as a new batch by A.
    const aBatches = server.hist.filter(b => b.cid === 'A' && b.undo!.of === undefined);
    const undone: SimBatch[] = [];
    for (let i = aBatches.length - 1; i >= 0; i--) {
      const g = aBatches[i];
      const history = server.hist.filter(b => b.ver >= g.ver);
      const u = OT.undoOps({ cid: 'A', g: g.undo!.g }, history, server.text);
      const ops = OT.toOps(u.op, server.text);
      assert.doesNotThrow(() => OT.apply(server.text, ops), 'undo produced a bad edit');
      server.edit('A', { base: server.ver, seq: ++A.seq, ops, undo: { g: 'u' + i, of: g.undo!.g } });
      undone.push(server.hist[server.hist.length - 1]);
    }
    const expect = aText + SEP + server.text.slice(server.text.indexOf(SEP) + SEP.length);
    assert.equal(server.text, expect, `seed ${seed}`);
    // Redo: undo the undo batches, newest first.
    for (let i = undone.length - 1; i >= 0; i--) {
      const g = undone[i];
      const history = server.hist.filter(b => b.ver >= g.ver);
      const ops = OT.toOps(OT.undoOps({ cid: 'A', g: g.undo!.g }, history, server.text).op, server.text);
      server.edit('A', { base: server.ver, seq: ++A.seq, ops, undo: { g: 'r' + i, of: g.undo!.g } });
    }
    assert.equal(server.text, before, `seed ${seed}: redo`);
  }), params);
});

test('R6.17 partial undo: text another writer removed is skipped and reported', () => {
  // A inserts "XYZ"; B deletes the "Y"; undoing A's insert removes "XZ" and is partial.
  const g: UndoBatch = { ver: 1, ops: [[1, '', 'XYZ']], cid: 'A', undo: { g: 1 } };
  const u = OT.undoOps({ cid: 'A', g: 1 }, [g, { ver: 2, ops: [[2, 'Y', '']], cid: 'B', undo: { g: 1 } }], 'aXZb');
  assert.equal(u.partial, true);
  assert.equal(OT.applyOperation('aXZb', u.op), 'ab');
  const v = OT.undoOps({ cid: 'A', g: 1 }, [g], 'aXYZb');
  assert.equal(v.partial, false);
  assert.equal(OT.applyOperation('aXYZb', v.op), 'ab');
});

/* The undo of A's group 1 in HISTORY, which ends in TEXT: the text after it. */
const undoneBy = (history: UndoBatch[], text: string) => {
  let t = text;
  for (const { ops } of history.toReversed()) t = OT.apply(t, OT.invert(ops));
  for (const { ops } of history) t = OT.apply(t, ops);
  assert.equal(t, text, 'the history leads to the text');
  return OT.applyOperation(text, OT.undoOps({ cid: 'A', g: 1 }, history, text).op);
};
test('text of A that another writer deleted and brought back goes with A’s undo', () => {
  assert.equal(undoneBy([
    { ver: 1, ops: [[1, '', 'X']], cid: 'A', undo: { g: 1 } },
    { ver: 2, ops: [[1, 'X', '']], cid: 'B', undo: { g: 1 } },
    { ver: 3, ops: [[1, '', 'X']], cid: 'B', undo: { g: 2, of: 1 } }], 'ZX'), 'Z');
});
test('an undo tag cancels a pair only when the batch is that undo, so A’s undo leaves other writers’ text', () => {
  const A: UndoBatch = { ver: 1, ops: [[1, '', 'X']], cid: 'A', undo: { g: 1 } };
  assert.equal(undoneBy([A,   // two writers bring back neighbours in the other order
    { ver: 2, ops: [[1, 'X', '']], cid: 'B', undo: { g: 1 } }, { ver: 3, ops: [[0, 'Z', '']], cid: 'C', undo: { g: 1 } },
    { ver: 4, ops: [[0, '', 'X']], cid: 'B', undo: { g: 2, of: 1 } }, { ver: 5, ops: [[1, '', 'Z']], cid: 'C', undo: { g: 2, of: 1 } }], 'XZ').includes('Z'), true);
  assert.equal(undoneBy([A,   // a deletion that claims to undo an insertion
    { ver: 2, ops: [[2, '', 'Y']], cid: 'B', undo: { g: 1 } },
    { ver: 3, ops: [[1, 'X', '']], cid: 'B', undo: { g: 2, of: 1 } }], 'ZY'), 'ZY');
  assert.equal(undoneBy([{ ver: 2, ops: [[1, '', 'X']], cid: 'A', undo: { g: 1 } },   // B's group 1 began with P, before this
    { ver: 3, ops: [[1, 'X', '']], cid: 'B', undo: { g: 1 } },
    { ver: 4, ops: [[0, 'P', 'X']], cid: 'B', undo: { g: 2, of: 1 } }], 'X').includes('P'), false);
});
test('an undo that found nothing left takes nothing back, so what others undo after it still cancels', () => {
  assert.equal(undoneBy([
    { ver: 1, ops: [[0, '', 'X']], cid: 'A', undo: { g: 1 } }, { ver: 2, ops: [[1, '', 'Y']], cid: 'B', undo: { g: 1 } },
    { ver: 3, ops: [[0, 'XY', '']], cid: 'A', undo: { g: 2 } }, { ver: 4, ops: [], cid: 'B', undo: { g: 2, of: 1 } },
    { ver: 5, ops: [[0, '', 'XY']], cid: 'A', undo: { g: 3, of: 2 } }], 'XY'), 'Y');
});
test('A’s undo removes only text that A wrote, whatever other writers undo or claim to undo', () => {
  fc.assert(fc.property(seeds, (seed: number) => {
    const r = rng(seed), hist: UndoBatch[] = [], groups: Record<string, number> = { A: 0, B: 0, C: 0 };
    const start = 'z'.repeat(r.int(0, 4));
    let text = start;
    const add = (cid: string, ops: EditOp[], undo: UndoBatch['undo']) => {
      text = OT.apply(text, ops); hist.push({ ver: hist.length + 1, ops, cid, undo });
    };
    for (let n = r.int(3, 14); n > 0; n--) {
      const cid = r.pick(['A', 'B', 'C']), again = groups[cid] && r.next() < 0.3, g = again ? groups[cid] : ++groups[cid];
      const at = r.int(0, text.length);
      if (cid === 'A') { add(cid, [[at, '', 'A'.repeat(r.int(1, 2))]], { g }); continue; }
      const own = hist.filter(b => b.cid === cid), x = r.next();
      if (own.length && x < 0.45) {
        const of = r.pick(own).undo!.g!, first = hist.findIndex(b => b.cid === cid && b.undo!.g === of);
        const ops = OT.toOps(OT.undoOps({ cid, g: of }, hist.slice(first), text).op, text);
        if (ops.length) add(cid, ops, { g: ++groups[cid], of });
      } else {
        const del = text.slice(at, at + r.int(0, 3)), ins = r.next() < 0.5 ? cid.toLowerCase() : '';
        if (del || ins) add(cid, [[at, del, ins]], own.length && x > 0.85 ? { g, of: r.pick(own).undo!.g! } : { g });
      }
    }
    for (let g = 1; g <= groups.A; g++) {
      const first = hist.findIndex(b => b.cid === 'A' && b.undo!.g === g);
      const ops = OT.toOps(OT.undoOps({ cid: 'A', g }, hist.slice(first), text).op, text);
      for (const [, del, ins] of ops) assert.match(del + '|' + ins, /^A*\|$/, `seed ${seed}`);
    }
  }), { ...params, examples: [] });
});
test('batches that falsely claim to undo another are read once, not once for each of the others', () => {
  const hist: UndoBatch[] = [{ ver: 1, ops: [[0, '', 'X']], cid: 'A', undo: { g: 1 } }, { ver: 2, ops: [[1, '', 'Y']], cid: 'B', undo: { g: 1 } }];
  let text = 'XY';
  for (let i = 0; i < 200; i++) { hist.push({ ver: 3 + i, ops: [[text.length, '', 'b']], cid: 'B', undo: { g: 2 + i, of: 1 } }); text += 'b'; }
  assert.equal(undoneBy(hist, text), text.slice(1));
});

test('an undo leaves what its group did not write: histories from a review', () => {
  type Row = [name: string, text: string, group: { cid: string; g: number }, left: string, ...batches: [cid: string, g: number, ops: EditOp[], of?: number][]];
  const rows: Row[] = [
    ['another undid only a part of what it wrote', '', { cid: 'A', g: 1 }, 'a', ['A', 1, [[0, '', 'a']]], ['B', 1, [[0, 'a', 'aa']]], ['B', 2, [[1, 'a', '']], 1]],
    ['the same letter twice, and one is deleted', '', { cid: 'B', g: 1 }, 'a', ['A', 1, [[0, '', 'a']]], ['B', 1, [[0, 'a', '']]], ['B', 1, [[0, '', 'a']]], ['B', 1, [[0, '', 'ab']]], ['C', 1, [[0, 'a', '']]]],
    ['a replacement as two edits', 'a', { cid: 'A', g: 2 }, 'a', ['A', 2, [[0, 'a', ''], [0, '', 'ab']]], ['B', 1, [[0, 'a', '']]]],
    ['the same replacement as one edit', 'a', { cid: 'A', g: 2 }, 'a', ['A', 2, [[0, 'a', 'ab']]], ['B', 1, [[0, 'a', '']]]],
    ['half of a surrogate pair in what is typed next', '', { cid: 'B', g: 1 }, '\ud800', ['A', 1, [[0, '', '\ud800']]], ['B', 1, [[0, '\ud800', '']]], ['B', 1, [[0, '', 'x\ud800\udc00y']]]],
    ['both halves of a pair, which meet when the others are left out', 'x', { cid: 'A', g: 1 }, 's\udc00', ['A', 1, [[0, '', '\ud800']]], ['B', 1, [[1, '', 's']]], ['C', 1, [[2, '', '\udc00']]], ['B', 1, [[3, 'x', '']]]],
    ['an undo that takes text out and puts it back as its group did', '', { cid: 'A', g: 1 }, '', ['A', 1, [[0, '', 'ab']]], ['B', 1, [[0, 'a', ''], [0, '', 'a'], [2, '', 'c']]], ['B', 2, [[2, 'c', ''], [0, 'a', ''], [0, '', 'a']], 1]],
  ];
  for (const [name, start, group, left, ...batches] of rows) {
    const history: UndoBatch[] = batches.map(([cid, g, ops, of], i) => ({ ver: i + 1, cid, ops, undo: of === undefined ? { g } : { g, of } }));
    const text = history.reduce((t, b) => OT.apply(t, b.ops), start);
    assert.equal(OT.applyOperation(text, OT.undoOps(group, history, text).op), left, name);
  }
  // With a tag of its own (as edwind gives) or without one (as in a frame), an edit counts the same.
  for (const undo of [undefined, { g: 'v2' }]) {
    const history = [{ ver: 1, cid: 'A', undo: { g: 1 }, ops: [[0, '', 'abXcd']] }, { ver: 2, cid: 'B', undo, ops: [[0, 'ab', 'ac'], [3, 'cd', 'ce']] }] as UndoBatch[];
    assert.equal(OT.applyOperation('acXce', OT.undoOps({ cid: 'A', g: 1 }, history, 'acXce').op), 'acce');
  }
});

test('the undo of a replacement at many places takes no longer than the places need', () => {
  const n = 20000, ops = Array.from({ length: n }, (_, i): EditOp => [2 * i, 'a', 'b']), text = 'bX'.repeat(n), start = performance.now();
  const u = OT.undoOps({ cid: 'A', g: 1 }, [{ ver: 1, cid: 'A', undo: { g: 1 }, ops }], text);
  assert.ok(performance.now() - start < 4000, 'about 0.2 s here; 10 s when each place is composed with all before it');
  assert.equal(OT.applyOperation(text, u.op), 'aX'.repeat(n));
});
