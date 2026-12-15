import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { type Edwin, startEdwin } from './headless.mts';

const { Ed, E, L, keys } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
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
  await sideDiff.openConflict(b, 'conflicted');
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

test('resolution reparses edited payloads without consuming an adjacent pasted block', async () => {
  const first = '<<<<<<< ours\nold ours\n=======\nfirst theirs\n>>>>>>> theirs\n';
  const second = '<<<<<<< ours\nsecond ours\n=======\nsecond theirs\n>>>>>>> theirs\n';
  const b = buffer('adjacent-conflicts', first);
  const [ours, , theirs] = await sideDiff.openConflict(b, 'adjacent-conflicts');
  Ed.editText(b, first.length, 0, second);
  Ed.editText(b, first.indexOf('old ours'), 'old ours'.length, 'edited ours');
  await settled();
  assert.equal(ours.text, 'edited ours\nsecond ours\n');
  assert.equal(theirs.text, 'first theirs\nsecond theirs\n');
  b.pt = 0;
  await keys('C-c 1');
  assert.equal(b.text, `edited ours\n${second}`);
  await settled();
  const result = frame.sel;
  await keys('C-c C-q');
  assert.ok(!Ed.windowList().includes(result) && !E.buffers.includes(ours) && !E.buffers.includes(theirs));
});

test('replacing, removing, or killing a compared pane cannot push into an old buffer', async () => {
  const a = buffer('original-left', 'common\nleft\n'), b = buffer('original-right', 'common\nright\n');
  const c = buffer('replacement-right', 'common\nreplacement\n');
  for (const cancel of [
    (w: Edwin) => { Ed.setWindowBuffer(c, w); Ed.setWindowBuffer(b, w); },
    (w: Edwin) => Ed.deleteWindow(w),
    () => L.call('kill-buffer', [b]),
  ]) {
    await sideDiff.open([{ buffer: a }, { buffer: b }]);
    a.pt = a.text.indexOf('left');
    cancel(Ed.leaves(frame.wroot)[1]);
    assert.throws(() => L.call('diff-push-change', []), /Comparison panes changed/);
    assert.equal(b.text, 'common\nright\n');
    assert.equal(c.text, 'common\nreplacement\n');
    await keys('C-c C-q');
    assert.notEqual(frame.tab.name, 'Diff');
  }
});

test('Markdown motion and change jumps use displayed physical lines without opening folds', async () => {
  const text = '# Heading\nfirst line\nold inside\nlast line\n# Next heading\n';
  const a = buffer('folded.md', text), b = buffer('other.md', text.replace('old inside', 'new inside'));
  Ed.setWindowBuffer(a);
  await L.call('markdown-mode', []);
  await keys('TAB');
  assert.ok(a.folds?.length);
  const folds = a.folds;
  await sideDiff.open([{ buffer: a }, { buffer: b }]);
  await keys('] c');
  assert.equal(a.pt, text.indexOf('old inside'));
  await keys('j');
  assert.equal(a.pt, text.indexOf('last line'));
  await keys('k');
  assert.equal(a.pt, text.indexOf('old inside'));
  await keys('C-p');
  assert.equal(a.pt, text.indexOf('first line'));
  await keys('C-c C-q');
  assert.equal(a.folds, folds);
});

test('pending alignment never applies old row numbers and restores the scroll anchor', async () => {
  const text = Array.from({ length: 24 }, (_, n) => `line-${n.toString().padStart(2, '0')}\n`).join('');
  const a = buffer('pending-left', text), b = buffer('pending-right', text);
  await sideDiff.open([{ buffer: a }, { buffer: b }]);
  Ed.render();
  sideDiff.scroll(frame.sel, 6);
  Ed.render();
  assert.match(rowText(model.lines[1]), /line-06.*│.*line-06/);
  Ed.editText(a, text.indexOf('line-02'), 0, 'inserted\n');
  Ed.render();
  assert.match(rowText(model.lines[1]), /Updating comparison/);
  assert.ok(!model.lines.some((row: Edwin[]) => /inserted|line-0[1-9]/.test(rowText(row))));
  await settled();
  Ed.render();
  assert.match(rowText(model.lines[1]), /line-06.*│.*line-06/);
  await keys('C-c C-q');
});

test('an overlong line is reported before projecting it into the display', async () => {
  const a = buffer('bounded-left', 'normal\n'), b = buffer('bounded-right', 'normal\n');
  const tab = frame.tab, giant = 'x'.repeat(65_536);
  a.text = giant;
  await assert.rejects(sideDiff.open([{ buffer: a }, { buffer: b }]), /Comparison line limit exceeded/);
  assert.equal(frame.tab, tab);
  a.text = 'normal\n';
  await sideDiff.open([{ buffer: a }, { buffer: b }]);
  Ed.editText(a, 0, 0, giant);
  await assert.rejects(settled(), /Comparison line limit exceeded/);
  Ed.render();
  assert.match(rowText(model.lines[1]), /Comparison line limit exceeded/);
  await keys('C-c C-q');
});
