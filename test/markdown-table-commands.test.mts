import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, groups, openNote } = await excerptFixture();
const table = 'name|n\n---|---:\nxyz|4';
const aligned = '| name |    n |\n| ---- | ---: |\n| xyz  |    4 |';
let id = 0;
function markdown(text: string) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`table-${++id}.md`);
  Ed.setWindowBuffer(b);
  b.text = text;
  ev('(markdown-mode) (evil-normal-state) (goto-char 1)');
  return b;
}

test('TAB aligns wide cells, escaped pipes, and ragged rows, and preserves header indentation', async () => {
  const b = markdown(' \tLabel|Value|Qty\n:----|:----:|---:\n界|😺|2|extra\nA\\|B|long hello\nA\\|B|long hello\nempty||8');
  b.pt = b.text.indexOf('empty') + 7;
  await ed.keys('TAB');
  const expected = [
    ' \t| Label |   Value    |  Qty |',
    ' \t| :---- | :--------: | ---: |',
    ' \t| 界    |     😺     |    2 | extra |',
    ' \t| A\\|B  | long hello |      |',
    ' \t| A\\|B  | long hello |      |',
    ' \t| empty |            |    8 |',
  ].join('\n');
  assert.equal(b.text, expected);
  assert.equal(b.pt, expected.lastIndexOf('\n') + 1 + 7);
  const history = groups(b);
  await ed.keys('TAB');
  assert.equal(b.text, expected);
  assert.equal(groups(b), history, 'already-aligned rows do not create an undo step');
});

test('only complete accessible table rows contribute to alignment', async () => {
  const prefix = 'hidden|prefix\n', suffix = '\nwide-inaccessible-cell|5000000';
  const b = markdown(prefix + table + suffix);
  const tail = prefix.length + table.length;
  ev(`(narrow-to-region 4 ${tail + 7}) (goto-char ${prefix.length + 2})`);
  await ed.keys('TAB');
  assert.equal(b.text, prefix + aligned + suffix);
  assert.equal(ev('(point-min)'), 4);
  assert.equal(ev('(point-max)'), prefix.length + aligned.length + 7);

  const clipped = markdown(table);
  ev('(narrow-to-region 2 (point-max)) (goto-char (point-max))');
  await ed.keys('TAB');
  assert.equal(clipped.text, table, 'a clipped-away header cannot start a table');
});

test('normal TAB falls back at an invalid table; insert TAB still indents a list', async () => {
  const invalid = 'one|two\n---|---|---\n1|2';
  const b = markdown(invalid);
  await ed.keys('TAB');
  assert.equal(b.text, invalid);
  const list = markdown('- one | two\n');
  ev('(evil-insert-state)');
  await ed.keys('TAB');
  assert.equal(list.text, '  - one | two\n');
});

test('explicit Markdown alignment still works on a table in an ordinary text buffer', async () => {
  const b = markdown(table);
  ev('(text-mode)');
  await command('markdown-tab');
  assert.equal(b.text, aligned);
});

test('read-only refusal is atomic; alignment and undo track both windows', async () => {
  const suffix = '\n\nkeep this point\n';
  const b = markdown(table + suffix), origin = E.sel;
  const other = Ed.splitWindow(origin, 'right');
  other.pt = b.text.indexOf('keep') + 5;
  b.pt = b.text.indexOf('xyz') + 1;
  const history = groups(b);
  b.readOnly = true;
  await ed.keys('TAB');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, table + suffix);
  assert.equal(groups(b), history);
  b.readOnly = false;

  await ed.keys('TAB');
  assert.equal(b.text, aligned + suffix);
  assert.equal(b.pt, aligned.indexOf('| xyz') + 1);
  assert.equal(E.sel, origin);
  assert.equal(other.pt, b.text.indexOf('keep') + 5);
  assert.equal(groups(b), history + 1);
  await command('undo');
  assert.equal(b.text, table + suffix);
  assert.equal(other.pt, b.text.indexOf('keep') + 5);
});

test('a fence opener with pipes in its info string terminates the preceding table', async () => {
  const fence = '\n```python title=a|b\nx = 1\n```\n';
  const b = markdown(table + fence);
  await ed.keys('TAB');
  assert.equal(b.text, aligned + fence);
});

test('table syntax inside a code fence is literal unless the body is explicitly put in Markdown mode', async () => {
  const prefix = 'before\n\n```python\n', suffix = '\n```\n\nafter\n';
  const note = prefix + table + suffix;
  const { source, main, view, pane } = await openNote(note, prefix.length);
  Ed.selectWindow(main);
  source.pt = prefix.length;
  await command('markdown-tab');
  assert.equal(source.text, note, 'the Markdown container cannot align a fenced table');

  Ed.selectWindow(pane);
  assert.equal(view.mode, 'python-mode');
  view.pt = 0;
  await command('markdown-tab');
  assert.equal(source.text, note, 'a named Markdown command cannot align a Python body');

  ev('(markdown-mode)');
  view.pt = 0;
  await ed.keys('TAB');
  assert.equal(source.text, prefix + aligned + suffix);
  assert.equal(view.text, aligned);
});
