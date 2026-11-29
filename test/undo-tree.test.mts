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
