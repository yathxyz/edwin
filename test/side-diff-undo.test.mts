import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const { Ed, E, L, keys, type } = await startEdwin({ workers: false });
const frame = Ed.makeFrame(null, { buffer: E.current, backend: {
  size: () => ({ cols: 90, rows: 10 }), draw() {},
} });
Ed.selectFrame(frame);

function buffer(name: string, text: string) {
  const b = Ed.getBufferCreate(name);
  b.text = text; b.pt = 0; b.modified = false; Ed.clearUndo(b);
  return b;
}

test('pushing 700 separated hunks is one undo and retains earlier destination history', async () => {
  const hunks = 700;
  const text = (line: string) => Array.from({ length: hunks }, (_, i) => `${line}\nkeep ${i}\n`).join('');
  const leftText = text('a'), rightText = text('b');
  const left = buffer('large-push-source', leftText), right = buffer('large-push-destination', rightText);
  // Record an earlier edit without running a command in the destination: Evil's
  // repeat bookkeeping would otherwise keep its edit log pinned independently.
  Ed.applyBackgroundEdit(right, 0, 0, 'x');

  await L.call('diff-start', [left, right]);
  assert.equal(E.current, left);
  assert.equal(L.arr(L.call('diff-changes', [])).length, hunks);
  left.mark = 0; left.pt = leftText.length; left.markActive = true;
  await keys('C-c C-d');
  assert.equal(right.text, leftText);
  assert.equal(right.pin, Infinity);

  Ed.selectWindow(Ed.leaves(frame.wroot)[1]);
  await keys('u');
  assert.equal(right.text, 'x' + rightText);
  await keys('u');
  assert.equal(right.text, rightText);
  await keys('C-c C-q');
});

test('pushing into a pending insert session keeps the insert as a separate undo', async () => {
  const left = buffer('pending-push-source', 'left\n'), right = buffer('pending-push-destination', 'right\n');
  Ed.setWindowBuffer(right);
  await type('ix');
  assert.ok(right.pendingUndo);

  await L.call('diff-start', [left, right]);
  await keys('C-c C-d');
  assert.equal(right.text, 'left\n');
  assert.equal(right.pendingUndo, null);

  Ed.selectWindow(Ed.leaves(frame.wroot)[1]);
  await keys('ESC');
  await keys('u');
  assert.equal(right.text, 'xright\n');
  await keys('u');
  assert.equal(right.text, 'right\n');
  await keys('C-c C-q');
});
