import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed: { keys }, Ed, E, ev, groups, openNote } = await excerptFixture();
const rows = '界abc\npqrs\n';

test('O rotates a read-only block by display columns without moving the other window', async () => {
  const b = Ed.getBufferCreate('block corners'); Ed.setWindowBuffer(b);
  b.text = `hidden\n${rows}hidden\n`;
  const start = b.text.indexOf(rows), first = E.sel;
  ev(`(evil-normal-state) (narrow-to-region ${start + 1} ${start + rows.length + 1})
      (set-buffer-read-only! #t) (split-window-right)`);
  const sibling = Ed.windowList().find((w: { buffer: unknown }) => w !== first);
  sibling.pt = start + 1;
  b.pt = start + 1; await keys('C-v'); b.pt = start + rows.indexOf('s');
  const undo = groups(b);
  await keys('O');
  assert.deepEqual([b.mark, b.pt], [start + rows.indexOf('b'), start + rows.indexOf('r')], E.echo);
  await keys('o');
  assert.deepEqual([b.pt, b.mark], [start + rows.indexOf('b'), start + rows.indexOf('r')]);
  assert.equal(sibling.pt, start + 1);
  assert.equal(groups(b), undo); assert.equal(b.text, `hidden\n${rows}hidden\n`);
});

for (const inline of [false, true]) test(`O rotates quoted fence corners without editing (${inline ? 'inline' : 'focused'})`, async () => {
  const prefix = '> ```scheme\r\n', body = '> 界abc\r\n> pqrs\r\n', suffix = '> ```\r\n';
  const { source, main, view } = await openNote(prefix + body + suffix, prefix.length + 3);
  if (inline) Ed.selectWindow(main);
  const b = inline ? source : view;
  ev('(evil-normal-state)'); b.pt = b.text.indexOf('abc');
  await keys('C-v'); b.pt = b.text.indexOf('pqrs') + 3;
  const undo = groups(source);
  await keys('O');
  assert.deepEqual([b.mark, b.pt], [b.text.indexOf('abc') + 1, b.text.indexOf('pqrs') + 2], E.echo);
  assert.equal(groups(source), undo); assert.equal(source.text, prefix + body + suffix);
});
