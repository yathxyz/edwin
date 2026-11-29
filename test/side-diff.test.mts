import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { type Edwin, startEdwin } from './headless.mts';

const { Ed, E, L, keys } = await startEdwin();
// The headless harness loads the classic-script globals outside this TypeScript project.
const globals = globalThis as unknown as { EdSideDiff: Edwin };
const sideDiff = globals.EdSideDiff;
let model: Edwin;
const original = E.current;
const frame = Ed.makeFrame(null, { buffer: original, backend: {
  size: () => ({ cols: 90, rows: 10 }), draw(m: Edwin) { model = m; },
} });
Ed.selectFrame(frame);

function buffer(name: string, text: string) {
  const b = Ed.getBufferCreate(name);
  b.text = text; b.pt = 0; b.modified = false; Ed.clearUndo(b);
  return b;
}
function changes() { return L.arr(L.call('diff-changes', [])); }
async function settled() {
  for (let i = 0; i < 100; i++) {
    try { return changes(); }
    catch (e) { if (!Ed.errorText(e).includes('Comparison is updating')) throw e; }
    await setTimeout(10);
  }
  assert.fail('Comparison never installed its fresh revision');
}
const rowText = (r: Edwin[]) => r.map(s => s.text).join('');

test('region take and push each form one undo, fillers do not mutate the buffers', async () => {
  const leftText = 'same\nleft word\nkeep\nleft end\nend\n';
  const rightText = 'same\nright word\nextra\nkeep\nright end\nend\n';
  const left = buffer('diff-left', leftText), right = buffer('diff-right', rightText);
  const oldTab = frame.tab, oldWindow = frame.sel;
  await L.call('diff-start', [left, right]);
  Ed.render();
  assert.equal(frame.tab.name, 'Diff');
  assert.match(rowText(model.lines[3]), /·.*│.*extra/);
  assert.match(rowText(model.lines[4]), /keep.*│.*keep/);
  assert.equal(left.text, leftText);
  assert.equal(changes().length, 2);

  left.mark = left.text.indexOf('left'); left.pt = left.text.indexOf('end\nend') + 3; left.markActive = true;
  await keys('C-c C-o');
  assert.equal(left.text, rightText);
  assert.equal(right.text, rightText);
  assert.deepEqual(await settled(), []);
  await keys('u');
  assert.equal(left.text, leftText);
  await settled();

  left.mark = left.text.indexOf('left'); left.pt = left.text.indexOf('end\nend') + 3; left.markActive = true;
  await keys('C-c C-d');
  assert.equal(right.text, leftText);
  Ed.selectWindow(Ed.leaves(frame.wroot)[1]);
  await keys('u');
  assert.equal(right.text, rightText);
  await keys('C-c C-q');
  assert.equal(frame.tab, oldTab);
  assert.equal(frame.sel, oldWindow);
  assert.equal(E.current, original);
});

test('an empty destination takes a non-newline line and a snapshot cannot be pushed to', async () => {
  const live = buffer('empty-diff', '');
  await sideDiff.open([{ buffer: live }, { name: 'read-only non-newline', text: 'élan' }]);
  await keys('C-c C-d');
  assert.match(E.echo, /read.only/i);
  assert.equal(live.text, '');
  await keys('C-c C-o');
  assert.equal(live.text, 'élan');
  await keys('u');
  assert.equal(live.text, '');
  await keys('C-c C-q');
});

test('comparison commands refuse extra cursors without changing either pane', async () => {
  const a = buffer('cursors-left', 'start\nleft value\nend\n');
  const b = buffer('cursors-right', 'start\nright value\nend\n');
  await sideDiff.open([{ buffer: a }, { buffer: b }]);
  await keys('] c');
  const pos = a.pt, otherPoint = a.text.indexOf('end') + 1;
  L.call('add-cursor', [otherPoint]);
  await keys('C-c C-o');
  assert.match(E.echo, /require one cursor/);
  assert.equal(a.pt, pos);
  assert.equal(a.text, 'start\nleft value\nend\n');
  await keys('d o');
  assert.match(E.echo, /require one cursor/);
  assert.equal(a.text, 'start\nleft value\nend\n');
  L.call('remove-cursor', [otherPoint]);
  const [left, right] = Ed.leaves(frame.wroot);
  Ed.selectWindow(right);
  L.call('add-cursor', [b.text.indexOf('end') + 1]);
  Ed.selectWindow(left);
  await keys('C-c C-d');
  assert.match(E.echo, /require one cursor/);
  assert.equal(b.text, 'start\nright value\nend\n');
  await keys('C-c C-q');
});

test('taking a hunk in a mixed-ending file preserves the destination terminators', async () => {
  const a = buffer('mixed-left', 'start\nleft value\r\nend\n');
  a.fileFormat = { encoding: 'utf-8', eol: 'lf', bom: false, binary: false };
  const b = buffer('mixed-right', 'start\nright value\nend\n');
  await sideDiff.open([{ buffer: a }, { buffer: b }]);
  await keys('] c d o');
  assert.equal(a.text, 'start\nright value\r\nend\n');
  await keys('C-c C-q');
});

test('three panes follow a shared result, and conflict resolution is ordinary undo', async () => {
  const text = 'before\n<<<<<<< ours\nkeep ours\n=======\nuse theirs\n>>>>>>> theirs\nafter\n';
  const b = buffer('conflicted', text);
  await sideDiff.open([{ name: 'ours', text: 'before\nkeep ours\nafter\n' }, { buffer: b },
    { name: 'theirs', text: 'before\nuse theirs\nafter\n' }], { focus: 1, conflicts: [
    { start: text.indexOf('<<<<<<<'), end: text.indexOf('after'), ours: 'keep ours\n', theirs: 'use theirs\n' },
  ] });
  Ed.render();
  assert.ok(model.lines.some((r: Edwin[]) => /after.*│.*after.*│.*after/.test(rowText(r))));
  await keys('] c C-c 3');
  assert.equal(b.text, 'before\nkeep ours\nuse theirs\nafter\n');
  await keys('u');
  assert.equal(b.text, text);
  await settled();
  b.pt = text.indexOf('use theirs');
  await keys('C-c 2');
  assert.equal(b.text, 'before\nuse theirs\nafter\n');
  await keys('C-c C-q');
});
