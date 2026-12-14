import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, groups, openNote } = await excerptFixture();
const prefix = 'outside\n> ```text\n> ', suffix = '\n> ```\nafter\n';
async function fixture() {
  const note = await openNote(prefix + 'left target right' + suffix, prefix.length + 5);
  ev('(narrow-to-region 6 12) (goto-char 8)');
  return note;
}
async function prompt(name = 'notes-insert-date') {
  await command(name); assert.ok(E.mini, E.echo);
}

test('date RET changes only the accessible fence text, one source undo, sibling remains usable', async t => {
  t.mock.method(Date, 'now', () => +new Date(2024, 1, 29, 12));
  const { source, view, pane } = await fixture(), before = groups(source);
  const sibling = Ed.splitWindow(pane, 'right'); sibling.pt = 10;
  await prompt(); await ed.keys('RET');
  assert.equal(source.text, prefix + 'left ta2024-02-29rget right' + suffix, E.echo);
  assert.equal(E.sel, pane);
  assert.equal(ev('(buffer-string)'), 'ta2024-02-29rget');
  assert.equal(ev('(point)'), 18, 'point follows the inserted date');
  assert.equal(groups(source), before + 1);
  assert.equal(sibling.buffer, view); assert.equal(view.text.slice(sibling.pt, sibling.pt + 1), 't');
  await command('undo'); assert.equal(source.text, prefix + 'left target right' + suffix);
});

test('date C-g, stale bounds and read-only source cannot publish an insertion', async () => {
  const { source } = await fixture(), before = groups(source), original = source.text;
  await prompt(); await ed.type('tom'); await ed.keys('C-g');
  assert.equal(source.text, original); assert.equal(groups(source), before);
  await prompt(); ev('(with-current-buffer (window-buffer (selected-window)) (widen))'); await ed.type('fri\n');
  assert.equal(source.text, original); assert.equal(groups(source), before);
  source.readOnly = true;
  await command('notes-insert-date'); if (E.mini) await ed.type('tom\n');
  assert.match(E.echo, /read.only/i); assert.equal(source.text, original); assert.equal(groups(source), before);
});

test('notes-read-date defaults, recalls ordinary dates, and neither recalls nor echoes private input', async () => {
  const b = Ed.getBufferCreate('synthetic date prompt'); Ed.setWindowBuffer(b);
  ev(`(define test-date #f)
      (define-command (test-read-date) (interactive) (set! test-date (notes-read-date "Date: " "2024-02-29")))
      (set-command-cooperative! 'test-read-date)`);
  const read = () => prompt('test-read-date');
  await read(); await ed.keys('RET'); assert.equal(ev('test-date'), '2024-02-29');
  await read(); await ed.type('2032-01-03\n'); assert.equal(ev('test-date'), '2032-01-03');
  b.brainJournalComparison = { date: '2024-02-29' };
  try {
    await read(); await ed.keys('M-p'); assert.equal(E.minibuf.text, '');
    await ed.type('journal-private\n'); assert.match(E.echo, /2024-02-29.*invalid date/); assert.doesNotMatch(E.echo, /journal-private/);
  } finally { delete b.brainJournalComparison; }
  await read(); await ed.keys('M-p'); assert.equal(E.minibuf.text, '2032-01-03'); await ed.keys('RET');
});
