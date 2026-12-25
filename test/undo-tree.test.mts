import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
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
