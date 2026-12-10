import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, ev, command, paste, openNote } = await excerptFixture();
const open = 'prose\r\n  ~~~scheme\r\n', close = '\r\n  ~~~\r\nafter';

test('mapped rows preserve tabs and CRLF, and visit and paint the represented source positions', async () => {
  const raw = '  one\r\n \t(two)\r\n  ', logical = 'one\r\n\t(two)\r\n';
  const { source, view, main } = await openNote(open + raw + close, open.length);
  assert.equal(view.text, logical);
  assert.equal(view.rope.indexOf('e\r\n\t('), 2);
  assert.equal(view.rope.lastIndexOf('\n\t('), 4);
  assert.equal(view.rope.lineStart(3), logical.length);
  assert.equal(view.rope.lineOf(5), 2);
  assert.equal(view.rope.slice(-8), logical.slice(-8));
  const positions = [
    ...Array.from({ length: 5 }, (_, i) => open.length + 2 + i),
    ...Array.from({ length: 8 }, (_, i) => open.length + 8 + i),
    open.length + raw.length,
  ];
  for (const [logicalPos, sourcePos] of positions.entries()) {
    assert.equal(Ed.excerptSourcePoint(view, logicalPos), sourcePos);
    assert.equal(Ed.excerptPoint(view, sourcePos), logicalPos);
  }
  for (const p of [open.length - 1, open.length, open.length + 1, open.length + 7,
    open.length + raw.length - 1, open.length + raw.length + 1]) assert.equal(Ed.excerptPoint(view, p), null);
  for (const p of [-1, 0.5, logical.length + 1]) assert.equal(Ed.excerptSourcePoint(view, p), null);

  const two = source.text.indexOf('two');
  Ed.setTextProperty(source, two, two + 3, 'face', 'kw', false);
  Ed.setTextProperty(source, open.length + 7, open.length + 8, 'face', 'st', false);
  assert.equal(Ed.getTextProperty(view, logical.indexOf('two'), 'face'), 'kw');
  assert.equal(Ed.getTextProperty(view, logical.indexOf('\t'), 'face'), false);
  const row = Ed.renderBuffer(view, { runs: true, count: 2, active: false })[1];
  assert.ok(row.runs.some((r: { s: number; e: number; cls: string }) => r.s === 2 && r.e === 5 && /\bkw\b/.test(r.cls)));
  assert.ok(row.runs.every((r: { cls: string }) => !/\bst\b/.test(r.cls)));
  view.pt = logical.indexOf('two');
  await command('excerpt-visit-source');
  assert.equal(E.sel, main);
  assert.equal(source.pt, two);
});

test('edit and replay round-trip real indentation on an under-indented CRLF line', async () => {
  const raw = '  one\r\n two\r\n  three';
  const { source, view } = await openNote(open + raw + close, open.length);
  ev('(narrow-to-region 6 9)'); // two
  view.pt = 5;
  await paste(' ');
  const changed = open + '  one\r\n   two\r\n  three' + close;
  assert.equal(source.text, changed);
  assert.equal(ev('(buffer-string)'), ' two');
  await command('undo');
  assert.equal(source.text, open + raw + close);
  assert.equal(ev('(buffer-string)'), 'two');
  await command('undo-redo');
  assert.equal(source.text, changed);
  assert.equal(ev('(buffer-string)'), ' two');
  ev('(narrow-to-region 7 10)'); // excludes the newly typed space
  await command('undo');
  assert.match(E.echo, /outside the accessible fence body/);
  assert.equal(source.text, changed);
});

test('inserting and joining logical quote rows preserves surviving compact prefixes', async () => {
  const opener = ' > ~~~scheme\n', closer = '\n >~~~\n', body = '  >first\n>second';
  const { source, view } = await openNote(opener + body + closer, opener.length);
  assert.equal(view.text, 'first\nsecond');
  view.pt = 6;
  await paste('new\n');
  const changed = opener + '  >first\n > new\n>second' + closer;
  assert.equal(source.text, changed);
  assert.equal(view.text, 'first\nnew\nsecond');
  await command('undo');
  assert.equal(source.text, opener + body + closer);
  await command('undo-redo');
  assert.equal(source.text, changed);
  ev('(delete-region 6 7)');
  assert.equal(view.text, 'firstnew\nsecond');
  assert.equal(source.text, opener + '  >firstnew\n>second' + closer);
});

test('the first edit materializes a quoted CRLF body and its final empty row', async () => {
  const opener = '> ~~~scheme\r\n', closer = '>~~~\r\n', raw = '> \talpha\r\n>  beta\r\n> \r\n';
  const { source, view } = await openNote(opener + closer, 2);
  assert.equal(Ed.excerptSourcePoint(view, 0), opener.length);
  assert.equal(Ed.excerptPoint(view, opener.length + 1), null);
  await paste('\talpha\r\n beta\r\n');
  assert.equal(view.text, '\talpha\r\n beta\r\n');
  assert.equal(source.text, opener + raw + closer);
  assert.equal(Ed.excerptSourcePoint(view, view.text.length), opener.length + raw.length - 2);
  await command('undo');
  assert.equal(source.text, opener + closer);
  await command('undo-redo');
  assert.equal(source.text, opener + raw + closer);
});

test('a formerly blank list row gets its required continuation without touching a literal tab', async () => {
  const opener = '- ~~~scheme\n', closer = '\n  ~~~\n';
  const { source, view } = await openNote(opener + ' \t' + closer, 2);
  assert.equal(view.text, '\t');
  const tab = source.marker(opener.length + 1, 'after');
  Ed.restrictBuffer(view, 1, 1);
  await paste('x');
  assert.equal(source.text, opener + '  \tx' + closer);
  assert.equal(ev('(buffer-string)'), 'x');
  assert.equal(tab.pos, opener.length + 2);
  await command('undo');
  assert.equal(source.text, opener + ' \t' + closer);
  assert.equal(tab.pos, opener.length + 1);
  await command('undo-redo');
  assert.equal(source.text, opener + '  \tx' + closer);
  assert.equal(ev('(buffer-string)'), 'x');
});

test('a hidden narrowed view rebases on source offsets across unequal prefixes', async () => {
  const raw = ' first\r\n  second';
  const { source, view, main, pane } = await openNote(open + raw + close, open.length);
  Ed.restrictBuffer(view, 7, 13);
  assert.equal(ev('(buffer-string)'), 'second');
  Ed.selectWindow(main);
  Ed.restrictBuffer(source, open.length, open.length + raw.length);
  assert.equal(Ed.excerptSourcePoint(view, 7), null);
  source.pt = source.text.indexOf('first');
  await paste('X');
  Ed.restrictBuffer(source);
  Ed.selectWindow(pane);
  assert.equal(Ed.excerptPoint(view, source.text.indexOf('second')), 8);
  assert.equal(ev('(buffer-string)'), 'second');
});

test('deleting a whole projected quote row keeps the surviving row prefix', async () => {
  const opener = '> ~~~python\n', closer = '\n> ~~~\n';
  const note = opener + '> old\n>keep' + closer, changed = opener + '>keep' + closer;
  const { source, view } = await openNote(note, opener.length);
  assert.equal(view.text, 'old\nkeep');
  ev('(delete-region 1 5)');
  assert.equal(source.text, changed);
  assert.equal(view.text, 'keep');
  await command('undo');
  assert.equal(source.text, note);
  assert.equal(view.text, 'old\nkeep');
  await command('undo-redo');
  assert.equal(source.text, changed);
  assert.equal(view.text, 'keep');
});

test('pasting a logical row at an empty physical row indents only the new row', async () => {
  const opener = '  ~~~python\n', closer = '\n  ~~~\n';
  const note = opener + closer, changed = opener + '  X\n' + closer;
  const { source, view } = await openNote(note, opener.length);
  assert.equal(view.text, '');
  view.pt = 0;
  await paste('X\n');
  assert.equal(source.text, changed);
  assert.equal(view.text, 'X\n');
  await command('undo');
  assert.equal(source.text, note);
  assert.equal(view.text, '');
  await command('undo-redo');
  assert.equal(source.text, changed);
  assert.equal(view.text, 'X\n');
});
