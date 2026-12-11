import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { afterEach, test } from 'node:test';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';
import '../src/fuzzy.ts';

const { Ed, E, L, keys, type } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const pool = Reflect.get(globalThis, 'EdPool') as { rankAsync(list: FuzzyList, opts: FuzzyQuery): Promise<FuzzyRanks> | null };
const many = ['alpha-file', ...Array.from({ length: 4999 }, (_, i) => `dummy-${i}`)];
let choices = many, accepted: string | undefined;
L.CMD('review-minibuffer', '', '', 'Open a picker with a controlled ranking reply.', async () => {
  accepted = await Ed.readMini('Review picker: ', '', () => choices, { require: true, onSelect() {} });
  return false;
});
afterEach(async () => { if (E.mini) await keys('C-g'); });

function holdRank(query: string) {
  const original = pool.rankAsync, requested = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  pool.rankAsync = async (list, opts) => {
    if (opts.query === query) {
      requested.resolve();
      await release.promise;
    }
    return EdFuzzy.rankWithMarks(list, opts);
  };
  return { requested: requested.promise, release: release.resolve, close() { pool.rankAsync = original; release.resolve(); } };
}

for (const action of ['RET', 'TAB']) test(`${action} does not block C-g while ranking is held`, { timeout: 5000 }, async () => {
  accepted = undefined;
  const gate = holdRank('alpf');
  try {
    Ed.feedKey('<cmd:review-minibuffer>');
    await type('alpf');
    await gate.requested;
    await keys(action);
    assert.equal(E.minibuf.text, 'alpf');
    assert.equal(accepted, undefined);
    await keys('C-g'); // the held worker reply is deliberately still unavailable
    assert.equal(E.mini, null);
    gate.release();
    await setImmediate();
    assert.equal(accepted, undefined);
    assert.equal(E.minibuf.text, 'alpf', 'a late TAB cannot rewrite an aborted minibuffer');
  } finally { gate.close(); }
});

test('typing a new query clears a pending acceptance', { timeout: 5000 }, async () => {
  accepted = undefined;
  const gate = holdRank('alpf');
  try {
    Ed.feedKey('<cmd:review-minibuffer>');
    await type('alpf');
    await gate.requested;
    await keys('RET');
    await keys('C-u');
    await type('dum9');
    gate.release();
    await setImmediate();
    assert.equal(E.minibuf.text, 'dum9');
    assert.equal(accepted, undefined, 'RET for the old input must not accept the new result');
    assert.match(Ed.miniView().items[0].label, /^dummy-9/);
    await keys('RET');
    assert.equal(accepted, 'dummy-9');
  } finally { gate.close(); }
});

test('a selection callback failure during rank publication rejects the reader and closes the prompt', { timeout: 5000 }, async () => {
  const gate = holdRank('alpf');
  const original = E.current, failure = new Error('preview failed');
  let throwing = true, exits = 0, rejected: unknown, chosen: string | undefined;
  L.CMD('review-minibuffer-throwing-preview', '', '', 'Open a picker with a failing preview.', async () => {
    try {
      chosen = await Ed.readMini('Preview: ', 'alpf', () => many, {
        require: true,
        onSelect(cand: string | null) { if (throwing && cand === 'alpha-file') throw failure; },
        onExit() { exits++; },
      });
    } catch (error) { rejected = error; }
    return false;
  });
  try {
    Ed.feedKey('<cmd:review-minibuffer-throwing-preview>');
    await gate.requested;
    await keys('TAB C-x'); // leave a picker action and a prefix key pending
    gate.release();
    // Let publication and the reader run without sending another key. node:test also fails on an unhandled rejection.
    await setImmediate();
    assert.equal(rejected, failure);
    assert.equal(exits, 1);
    assert.equal(E.mini, null);
    assert.equal(E.current, original);
    assert.equal(E.minibuf.text, 'alpf', 'the failed preview cannot apply the pending TAB');
    assert.equal(chosen, undefined);

    throwing = false;
    Ed.feedKey('<cmd:review-minibuffer-throwing-preview>');
    await keys('RET');
    assert.equal(chosen, 'alpha-file');
    assert.equal(exits, 2);
  } finally { gate.close(); }
});

test('ranking updates the owning model frame even while a different frame has focus', { timeout: 5000 }, async () => {
  accepted = undefined;
  const gate = holdRank('alpf');
  const backend = { size: () => ({ cols: 75, rows: 24 }), draw() {} };
  const a = Ed.makeFrame(null, { backend, buffer: Ed.getBufferCreate('rank frame A') });
  const b = Ed.makeFrame(null, { backend, buffer: Ed.getBufferCreate('rank frame B') });
  let aMinibufferOpen = false;
  try {
    Ed.selectFrame(a);
    Ed.feedKey('<cmd:review-minibuffer>');
    aMinibufferOpen = true;
    await type('alpf');
    await gate.requested;
    Ed.selectFrame(b);
    Ed.render();
    gate.release();
    await setImmediate();
    assert.equal(E.frame, b);
    assert.equal(b.mini, null);
    Ed.render();
    const painted = a.lastModel.lines.map((line: Edwin[]) => line.map(cell => cell.text).join('')).join('\n');
    assert.match(painted, /alpha-file/, 'the passive frame receives a new draw with its matches');
    Ed.selectFrame(a);
    assert.deepEqual(Ed.miniView().items[0].marks, [[0, 3], [6, 7]]);
    await keys('RET');
    aMinibufferOpen = false;
    assert.equal(accepted, 'alpha-file');
  } finally {
    gate.close();
    if (aMinibufferOpen && a.mini) { Ed.selectFrame(a); await keys('C-g'); }
    a.destroy(); b.destroy();
  }
});

test('a passive minibuffer does not take input for the newly selected frame', async () => {
  const backend = { size: () => ({ cols: 75, rows: 24 }), draw() {} };
  const a = Ed.makeFrame(null, { backend, buffer: Ed.getBufferCreate('waiting picker') });
  const b = Ed.makeFrame(null, { backend, buffer: Ed.getBufferCreate('typing destination') });
  try {
    Ed.selectFrame(a);
    await keys('<cmd:review-minibuffer>');
    Ed.selectFrame(b);
    L.evalText('(evil-emacs-state)');
    await type('x');
    assert.equal(b.buffer.text, 'x');
    assert.equal(a.mini, null);
    assert.equal(a.minibuf.text, '');
    assert.equal(E.frame, b);
  } finally { a.destroy(); b.destroy(); }
});

test('a single long candidate ranks off-thread and supplies its display marks', { timeout: 5000 }, async () => {
  const left = 'a'.repeat(80_000), middle = 'x'.repeat(80_000);
  choices = [left + middle + 'b'];
  const gate = holdRank('ab');
  try {
    Ed.feedKey('<cmd:review-minibuffer>');
    await type('ab');
    await gate.requested;
    assert.equal(Ed.miniView().items.length, 0);
    gate.release();
    await setImmediate();
    assert.deepEqual(Ed.miniView().items[0].marks, [[0, 1], [160_000, 160_001]]);
    await keys('C-g');
  } finally { choices = many; gate.close(); }
});
