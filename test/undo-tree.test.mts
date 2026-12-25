import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { coreSource, startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

type Node = { id: number; parent: number | null; preferred: number | null };
const ed = await startEdwin({ configDir: null });
const tree = (globalThis as typeof globalThis & { EdHistory: {
  nodes(b: Edwin): Node[]; current(b: Edwin): number; text(b: Edwin, id: number): Promise<string>; checkout(b: Edwin, id: number): void;
} }).EdHistory;

async function insert(keys: string) { await ed.type(keys); await ed.keys('ESC'); }

test('Evil redo follows the preferred branch; undo-redo can choose either child', async () => {
  await ed.type(':e tree.txt\n');
  const b = ed.E.current;
  await insert('ibase');
  await insert('AX');
  const left = tree.current(b);
  await ed.keys('u'); assert.equal(b.text, 'base');
  await insert('AY');
  const right = tree.current(b);
  await ed.keys('u'); assert.equal(b.text, 'base');
  const middle = tree.current(b);
  assert.deepEqual(tree.nodes(b).filter(n => n.parent === middle).map(n => n.id), [left, right]);
  await ed.keys('C-r'); assert.equal(b.text, 'baseY');
  await ed.keys('u'); ed.eval('(undo-redo 1)'); assert.equal(b.text, 'baseX');
  await ed.keys('u'); ed.eval('(undo-redo 2)'); assert.equal(b.text, 'baseY');
  const version = b.ver;
  assert.equal(await tree.text(b, left), 'baseX');
  assert.equal(b.ver, version); assert.equal(b.text, 'baseY');
  tree.checkout(b, left); assert.equal(b.text, 'baseX');
  await ed.keys('u'); await ed.keys('C-r'); assert.equal(b.text, 'baseX');
});

test('checkout restores marker positions and recognizes the saved branch', async () => {
  await ed.type(':e tree-markers.txt\n');
  const b = ed.E.current;
  await insert('ihello');
  const anchor = b.marker(3);
  await ed.type('0dw');
  assert.equal(anchor.pos, 0);
  await ed.keys('u'); assert.equal(b.text, 'hello'); assert.equal(anchor.pos, 3);
  await insert('A world');
  const saved = tree.current(b);
  await ed.type(':w\n'); assert.equal(b.modified, false);
  await ed.keys('u'); ed.eval('(undo-redo 1)'); assert.equal(b.text, ''); assert.equal(b.modified, true);
  tree.checkout(b, saved); assert.equal(b.text, 'hello world'); assert.equal(b.modified, false); assert.equal(anchor.pos, 3);
});

test('retains only the last 500 groups and reconstructs the new root', async () => {
  await ed.type(':e tree-limit.txt\n');
  const b = ed.E.current;
  ed.eval('(define-command (history-test-insert) (insert "x"))');
  const cmd = ed.L.intern('history-test-insert');
  for (let i = 0; i < 550; i++) await ed.Ed.runCommand(cmd);
  const nodes = tree.nodes(b), root = nodes.find(n => n.parent === null)!;
  assert.equal(nodes.length, 501);
  assert.equal(await tree.text(b, root.id), 'x'.repeat(50));
  tree.checkout(b, root.id);
  assert.equal(b.text, 'x'.repeat(50));
  assert.throws(() => ed.Ed.undoStep(b), /Already at oldest change/);
});

test('a same-text replacement preserves the undo parent and both redo branches', async () => {
  await ed.type(':e tree-neutral.txt\n');
  const b = ed.E.current;
  await insert('ix'); await insert('Ay');
  const left = tree.current(b);
  await ed.keys('u'); await insert('Az');
  const right = tree.current(b);
  await ed.keys('u');
  const fork = tree.current(b), ver = b.ver;
  await ed.type('0');
  // Accept a same-text replacement through the interactive command loop.
  await ed.keys('M-%'); await ed.type('x\nx\n'); await ed.keys('!');
  assert.equal(b.text, 'x'); assert.ok(b.ver > ver);
  assert.equal(tree.current(b), fork);
  await ed.keys('u'); assert.equal(b.text, '');
  await ed.keys('C-r'); assert.equal(b.text, 'x');
  ed.eval('(undo-redo 1)'); assert.equal(b.text, 'xy'); assert.equal(tree.current(b), left);
  await ed.keys('u'); ed.eval('(undo-redo 2)'); assert.equal(b.text, 'xz'); assert.equal(tree.current(b), right);
});

test('large replacements cannot retain over-budget log deltas even with the revision pinned', async t => {
  await ed.type(':e tree-large-log.txt\n');
  const b = ed.E.current, cap = 4 * 1024 * 1024;
  b.text = 'a'.repeat(cap / 2 - 1);
  b.pin = b.ver;
  try {
    for (const ch of ['b', 'c', 'd']) {
      b.text = ch.repeat(cap / 2 - 1);
      assert.ok(b.log.reduce((n: number, e: { del: string; ins: string }) => n + e.del.length + e.ins.length, 0) <= cap);
    }
    const origin = b.ver, large = 'e'.repeat(8 * 1024 * 1024);
    ed.L.CMD('history-test-large-replace', '', '', '', () => { b.text = large; return false; });
    t.after(() => { ed.Ed.clearEditLog(b); b.text = ''; ed.Ed.clearEditLog(b); });
    await ed.Ed.runCommand(ed.L.intern('history-test-large-replace'));
    assert.equal(b.text, large);
    assert.equal(ed.Ed.spanOf(b, origin), null, 'a stale incremental consumer must rebuild');
    assert.throws(() => ed.Ed.undoStep(b), /Already at oldest change/);
    await insert('A!');
    await ed.keys('u');
    assert.equal(b.text, large, 'undo capture resumes after an oversized group');
  } finally { b.pin = Infinity; }
});

test('a step put between two states keeps the branches, their order and the default redo', () => {
  const Tree = (globalThis as Edwin).EdUndoTree;
  const t = new Tree('root', () => {}), add = (name: string) => t.append(name);
  const a = add('a'), b = add('b'); add('c');
  t.move(b); const d = add('d');
  t.move(t.root); const e = add('e');
  t.move(d); t.move(b);
  t.insert(a, 'new');
  const rows = () => { const c = t.entries(() => true); return Array.from({ length: c.size }, (_, i) => { const n = c.at(i), node = t.get(n.id); assert.equal(c.rank(n.id), i); return [node.data, node.depth, n.lane]; }); };
  assert.deepEqual(rows(), [['root', 0, 0], ['new', 1, 1], ['a', 2, 1], ['b', 3, 1], ['c', 4, 2], ['d', 4, 2], ['e', 1, 1]]);
  assert.equal(t.current, b);
  assert.deepEqual([t.root.preferred.data, t.root.preferred.preferred, a.preferred, b.preferred], ['new', a, b, d]);
  assert.deepEqual(t.path(e).up.map((n: Edwin) => n.data), ['b', 'a', 'new']);
});

/* The names of the states of T as the undo tree view lists them, checked against a plain walk from the oldest state:
   each state before its children, indented by the forks above it, with its number in the list and its parent. */
function listed(t: Edwin): string[] {
  const walk = (n: Edwin, lane: number, parent: number): Edwin[] => {
    const row = { name: n.data, lane, parent, rank: 0 }, below = lane + Number(n.children.length > 1);
    rows.push(row); row.rank = rows.length - 1;
    for (const child of n.children) walk(child, below, row.rank);
    return rows;
  };
  const rows: Edwin[] = [], c = t.entries(() => true);
  assert.deepEqual(Array.from({ length: c.size }, (_, i) => { const n = c.at(i); return { name: t.get(n.id).data, lane: n.lane, parent: c.follow(i, true, 1), rank: c.rank(n.id) }; }), walk(t.root, 0, 0));
  assert.equal(t.nodes().length, rows.length);
  return rows.map(r => r.name);
}
/* A tree with one state, a way to add a step of so many edits and letters, and the steps the tree has let go. */
function newTree() {
  const gone: string[] = [], t = new (globalThis as Edwin).EdUndoTree('start', (name: string) => gone.push(name));
  return { t, gone, step(name: string, edits = 1, letters = 1) { const n = t.append(name); t.addWeight(edits, letters); return n; } };
}

for (const [what, whole] of [['edits', 4096], ['letters', 4 * 1024 * 1024]] as const) test(`steps are kept up to ${whole} ${what}, and one more lets only the oldest go`, () => {
  const { t, gone, step } = newTree(), quarter = whole / 4;
  const add = (name: string, n: number) => what === 'edits' ? step(name, n, 0) : step(name, 0, n);
  for (const name of ['a', 'b', 'c', 'd']) add(name, quarter);
  assert.deepEqual(listed(t), ['start', 'a', 'b', 'c', 'd']);
  add('e', 1);
  assert.deepEqual(listed(t), ['a', 'b', 'c', 'd', 'e']);
  add('f', quarter - 1);
  assert.deepEqual(listed(t), ['a', 'b', 'c', 'd', 'e', 'f'], 'what the oldest step took is free again');
  add('g', 1);
  assert.deepEqual(listed(t), ['b', 'c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(gone, ['a', 'b']);
});

test('past 501 states the side branches of the oldest go first, each as a whole, then the oldest itself', () => {
  const { t, gone, step } = newTree(), start = t.root;
  step('left'); const fork = step('left 1'); step('left 2'); t.move(fork); step('left 3');
  t.move(start); step('middle');
  t.move(start); const main = ['m0'], m0 = step('m0');
  step('twig'); t.move(m0);
  const on = (n: number) => { for (; n > 0; n--) { main.push(`m${main.length}`); step(main.at(-1)!); } };
  on(493);
  assert.equal(listed(t).length, 501); assert.deepEqual(gone, []);
  on(1);
  assert.deepEqual(gone.splice(0).sort(), ['left', 'left 1', 'left 2', 'left 3']);
  assert.deepEqual(listed(t), ['start', 'middle', 'm0', 'twig', ...main.slice(1)]);
  on(4);
  assert.deepEqual(gone.splice(0), ['middle']);
  assert.deepEqual(listed(t), ['start', 'm0', 'twig', ...main.slice(1)]);
  on(1);
  assert.deepEqual(gone.splice(0), ['m0']);
  assert.deepEqual(listed(t), ['m0', 'twig', ...main.slice(1)]);
  on(1);
  assert.deepEqual(gone.splice(0), ['twig']);
  on(3);
  assert.deepEqual(gone.splice(0), ['m1', 'm2', 'm3']);
  const names = main.slice(3);
  assert.deepEqual(listed(t), names);
  // A step made after going back, and a late one put before another, stand where they belong in the shorter list, too.
  const from = t.current.parent.parent;
  t.move(from); step('new');
  assert.deepEqual(listed(t).slice(-3), [...names.slice(-2), 'new']);
  t.insert(t.current, 'late');
  assert.deepEqual(listed(t).slice(-4), [...names.slice(-2), 'late', 'new']);
});

test('a new step at the oldest state of a full tree keeps that state', () => {
  const { t, step } = newTree(), start = t.root;
  for (let i = 0; i < 500; i++) step(`${i}`);
  t.move(start); step('new');
  assert.deepEqual(listed(t), ['start', 'new']);
});

test('a step on an older branch is listed under its parent, before the branches after it', () => {
  const { t, step } = newTree(), start = t.root;
  const a = step('a'); step('a1'); t.move(start); step('b'); step('b1'); t.move(start); step('c');
  t.move(a); step('a2');
  assert.deepEqual(listed(t), ['start', 'a', 'a1', 'a2', 'b', 'b1', 'c']);
});

test('a late step takes the place, the time and the branch number of the step it is put before', () => {
  const { t, step } = newTree(), start = t.root;
  step('a'); t.move(start); const b = step('b'); t.move(start); step('c');
  b.at = 1000;
  t.insert(b, 'late');
  assert.deepEqual(start.children.map((n: Edwin) => n.data), ['a', 'late', 'c']);
  assert.equal(b.parent.at, 1000);
  assert.deepEqual(listed(t), ['start', 'a', 'late', 'b', 'c']);
});

test('a view of the tree is outdated by a move, a late step and every step that lets old states go', () => {
  const { t, step } = newTree(), start = t.root;
  const outdates = (what: string, change: () => void) => { const c = t.entries(() => true); assert.ok(c.valid()); change(); assert.ok(!c.valid(), what); };
  step('side'); t.move(start); const first = step('0');
  outdates('a move', () => t.move(start));
  outdates('a move and a late step', () => { t.move(first); t.insert(first, 'late'); });
  for (let i = 1; i < 498; i++) step(`${i}`);
  assert.equal(t.nodes().length, 501);
  outdates('a side branch let go', () => step('498'));
  step('499');
  assert.equal(t.nodes().length, 501);
  outdates('the oldest state let go', () => step('500'));
});

test('the default redo after a jump is the state that was left by undo, and a jump alone sets none', () => {
  const { t, step } = newTree(), start = t.root;
  const a = step('a'); t.move(start); const b = step('b');
  t.move(a);
  assert.equal(a.preferred, null);
  t.move(start);
  assert.equal(start.preferred, a);
  t.move(b); t.move(start);
  assert.equal(start.preferred, b);
});

test('a state that is gone is refused in plain words', () => {
  assert.throws(() => newTree().t.get(-1), { message: 'Undo state is no longer available' });
});

test('a text many edits back is worked out by the source of its function alone, as a browser thread has it', async () => {
  const jobs = new Map<string, (m: unknown) => string>();
  const ctx = vm.createContext({ performance, setTimeout, EdPool: {
    ok: true, define(name: string, f: unknown) { jobs.set(name, vm.runInContext(`(${f})`, ctx)); }, async run(name: string, m: unknown) { return jobs.get(name)!(m); },
  } });
  for (const name of ['text', 'undo-tree']) { const { text, filename } = coreSource(name); vm.runInContext(text, ctx, { filename }); }
  const ops: [number, number, string][] = Array.from({ length: 200 }, (_, i) => [i % 7, i % 3, `<${i}>`]);
  let text = 'hello world';
  for (const [pos, del, ins] of ops) text = text.slice(0, pos) + ins + text.slice(pos + del);
  for (const again of [false, true]) assert.equal(await ctx.replayHistory('hello world', ops), text, again ? 'asked again' : 'asked first');
});
