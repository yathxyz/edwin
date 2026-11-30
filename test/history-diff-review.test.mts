import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { memoryStorage, startEdwin, type Edwin } from './headless.mts';

const { Ed, E, L, keys } = await startEdwin({ storage: memoryStorage(), workers: false });
const history = (globalThis as typeof globalThis & { EdHistory: Edwin }).EdHistory;
const computing = 'Computing history diff…\n';
const truncated = /Diff preview truncated/;

function seed(name: string, text: string) {
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b); b.text = text; Ed.clearUndo(b);
  return b;
}

async function record(name: string, edit: () => void) {
  L.CMD(name, '', '', '', () => { edit(); return false; });
  await Ed.runCommand(L.intern(name));
}

async function openTree(t: TestContext) {
  await keys('g z');
  const side = E.current;
  const preview = Ed.windowList().find((w: Edwin) => w.buffer.mode === 'history-preview-mode')?.buffer;
  assert.match(side.text, /^Undo Tree:/);
  assert.ok(preview?.readOnly);
  t.after(async () => { if (E.buffers.includes(side)) await keys('q'); });
  return { side, preview };
}

// Run one generation of zero-delay callbacks at a time. Work scheduled by a
// diff slice stays queued for the next turn, just as it does for the real UI.
function previewClock(t: TestContext) {
  const pending = new Map<number, () => void>();
  const timeout = globalThis.setTimeout, clear = globalThis.clearTimeout;
  let next = 0;
  t.mock.method(globalThis, 'setTimeout', (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== 0) return timeout(run, ms, ...args);
    const id = --next;
    pending.set(id, () => run(...args));
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', (id: Parameters<typeof clearTimeout>[0]) => {
    if (typeof id === 'number' && id < 0) pending.delete(id);
    else clear(id);
  });
  function turn() {
    for (const id of [...pending.keys()]) {
      const run = pending.get(id); pending.delete(id); run?.();
    }
  }
  async function until(pred: () => boolean, why: string) {
    const end = Date.now() + 10_000;
    while (!pred()) {
      assert.ok(Date.now() < end, `Timed out waiting for ${why}`);
      turn(); await nextTurn();
    }
  }
  return { turn, until, drain: () => until(() => pending.size === 0, 'queued preview callbacks to drain') };
}

function line(v: string, tag: string) { return v.split('\n').find(s => s.startsWith(tag)); }

test('review 9: keys navigate while a million-line diff is in progress; dense output is bounded', { timeout: 25_000 }, async t => {
  const clock = previewClock(t);
  const lines = 1_000_000, base = 'a\n'.repeat(lines), middle = 'b\n'.repeat(lines - 2);
  const source = seed('history-diff-million.txt', base);
  await record('history-diff-million-replace', () => { source.text = 'L\n' + middle + 'R\n'; });
  const sparse = history.current(source);
  await record('history-diff-million-edges', () => {
    Ed.editText(source, 0, 1, 'C');
    Ed.editText(source, source.rope.length - 2, 1, 'Z');
  });
  const opening = source.text, node = history.current(source), ver = source.ver;
  assert.equal(source.rope.newlines(), lines);
  assert.equal(history.nodes(source).length, 3);

  const { side, preview } = await openTree(t);
  await keys('2 [');
  await clock.until(() => preview.text === base, 'the million-line root in text mode');
  await keys('d');
  assert.equal(preview.text, computing, 'd returns before the million-line comparison completes');
  clock.turn();
  assert.equal(preview.text, computing, 'diff yields to another event-loop turn');
  await keys(']');
  assert.match(side.text, new RegExp(`(?:Loading node|Node) #${sparse}(?:…| ·)`), 'navigation accepts a key during the diff');
  await clock.until(() => {
    assert.doesNotMatch(preview.text, truncated, 'superseded dense output must not publish');
    return preview.text.includes('+R\n');
  }, 'sparse diff at the selected node');
  assert.match(preview.text, /@@ -1,3 \+1,3 @@\n-C\n\+L\n/);
  assert.match(preview.text, /@@ -999998,3 \+999998,3 @@\n b\n b\n-Z\n\+R\n/);
  assert.doesNotMatch(preview.text, truncated);

  await keys('[');
  await clock.until(() => truncated.test(preview.text), 'bounded dense diff at the root');
  const dense = String(preview.text);
  assert.match(dense, /@@ -1,1000000 \+1,1000000 @@\n-C\n-b\n/);
  assert.match(dense, /\n\+a\n/, 'the massive replacement keeps a sample from each side');
  assert.ok(dense.split('\n').length - 1 <= 1000);
  assert.ok(dense.length <= 64 * 1024);

  await keys('d');
  assert.ok(preview.text === base, 'leaving diff shows the unabridged selected text');
  await keys('d');
  assert.equal(preview.text, computing);
  await keys('q');
  await clock.drain();
  assert.equal(E.current, source);
  assert.ok(!E.buffers.includes(side) && !E.buffers.includes(preview));
  assert.equal(preview.text, '');
  assert.ok(source.text === opening);
  assert.equal(source.ver, ver);
  assert.equal(history.current(source), node);
});

test('review 9: giant changed and context lines are clipped without cutting UTF-16 pairs', { timeout: 15_000 }, async t => {
  const clock = previewClock(t);
  const context = 's'.repeat(1024 * 1024) + '\n';
  const tail = 'x'.repeat(1022) + '🌱' + 'y'.repeat(1024 * 1024) + 'hidden tail';
  const older = context + 'A' + tail;
  const source = seed('history-diff-giant-line.txt', older);
  await record('history-diff-giant-line-change', () => { Ed.editText(source, context.length, 1, 'B'); });
  const { preview } = await openTree(t);
  await keys('[');
  await clock.until(() => preview.text === older, 'unabridged parent preview');

  await keys('d');
  assert.equal(preview.text, computing);
  await keys('d');
  await clock.drain();
  assert.ok(preview.text === older, 'a pending diff must not replace text mode');
  await keys('d');
  await clock.until(() => truncated.test(preview.text), 'giant-line diff');
  const shown = String(preview.text);
  assert.equal(line(shown, ' '), ' ' + 's'.repeat(1024) + '…');
  assert.equal(line(shown, '-B'), '-B' + 'x'.repeat(1022) + '…');
  assert.equal(line(shown, '+A'), '+A' + 'x'.repeat(1022) + '…');
  assert.ok(shown.length < 4 * 1024);
  assert.doesNotMatch(shown, /hidden tail/);
});

test('review 9: diff length is bounded even when no line exceeds the per-line limit', { timeout: 10_000 }, async t => {
  const clock = previewClock(t);
  const old = ('a'.repeat(1024) + '\n').repeat(100);
  const next = ('b'.repeat(1024) + '\n').repeat(100);
  const source = seed('history-diff-unit-limit.txt', old);
  await record('history-diff-unit-limit-replace', () => { source.text = next; });
  const { preview } = await openTree(t);
  await keys('d [');
  await clock.until(() => truncated.test(preview.text), 'UTF-16 preview cap');
  const shown = String(preview.text);
  assert.equal(line(shown, '-b'), '-' + 'b'.repeat(1024));
  assert.equal(line(shown, '+a'), '+' + 'a'.repeat(1024));
  assert.ok(shown.length <= 64 * 1024);
  assert.ok(shown.split('\n').length - 1 < 100, 'character cap applies before the row cap');
  assert.doesNotMatch(shown, /…/, 'lines that fit the per-line limit are left intact');
});
