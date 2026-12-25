import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, paste, groups, files } = await excerptFixture({ checkedFiles: true });
function open(name: string, text: string) {
  const file = join(files.cwd, name);
  writeFileSync(file, text);
  if (text.includes('\r\n')) return Ed.openLocalFile(file, true, () => text); // Exercise literal CRLF gaps before decoding.
  return L.call('find-file', [file]);
}
const piece = (source: Edwin, start: number, end: number) => ({ source, start, end });
function show(b: Edwin) {
  Ed.setWindowBuffer(b);
  ev('(evil-emacs-state)');
}

test('duplicate hits share source history without affecting another file', async () => {
  const a = open('alpha-history.txt', '[alpha]outside'), b = open('bee-history.txt', '{bee}');
  const v = Ed.makeExcerptList('Order', [piece(a, 1, 6), ' | ', piece(b, 1, 4), ' | ', piece(a, 1, 6)]);
  show(v);
  v.pt = 2;
  await paste('X');
  v.pt = v.text.indexOf('bee') + 1;
  await paste('Y');
  assert.equal(v.text, 'alXpha | bYee | alXpha');
  assert.equal(a.text, '[alXpha]outside');
  assert.equal(b.text, '{bYee}');
  assert.equal(readFileSync(a.file, 'utf8'), '[alpha]outside');
  assert.equal(readFileSync(b.file, 'utf8'), '{bee}');

  v.pt = v.text.lastIndexOf('alXpha') + 2;
  await command('undo');
  assert.match(E.echo, /Undo.*alpha-history\.txt/i);
  assert.equal(v.text, 'alpha | bYee | alpha');
  await command('undo-redo');
  assert.match(E.echo, /Redo.*alpha-history\.txt/i);
  assert.equal(v.text, 'alXpha | bYee | alXpha');

  v.pt = v.text.indexOf('bYee') + 1;
  await command('undo');
  assert.match(E.echo, /Undo.*bee-history\.txt/i);
  assert.equal(v.text, 'alXpha | bee | alXpha');
  await command('undo-redo');
  assert.equal(v.text, 'alXpha | bYee | alXpha');
  const history = groups(a);
  v.pt = 2;
  await command('save-source-at-point');
  assert.equal(readFileSync(a.file, 'utf8'), '[alXpha]outside');
  assert.equal(readFileSync(b.file, 'utf8'), '{bee}');
  assert.equal(groups(a), history);
  assert.equal(a.modified, false);
  await command('undo');
  assert.equal(a.text, '[alpha]outside');
  assert.equal(a.modified, true);
  await command('undo-redo');
  assert.equal(a.text, '[alXpha]outside');
  assert.equal(a.modified, false);
});

test('the next source group, even from its own window, must fit in both restrictions; hidden groups are not skipped', async () => {
  const source = open('hidden-history.txt', '[alpha]hidden');
  const view = Ed.makeExcerptList('History bounds', [piece(source, 1, 6)]);
  show(view); view.pt = 1;
  await paste('X');
  show(source); source.pt = 3;
  await paste('Q');
  show(view); view.pt = 1;
  await command('undo');
  assert.equal(source.text, '[aXlpha]hidden');
  await command('undo-redo');
  assert.equal(source.text, '[aXQlpha]hidden');

  show(source); source.pt = source.rope.length;
  await paste('!');
  const history = groups(source);
  show(view); view.pt = 1;
  await command('undo');
  assert.match(E.echo, /hidden-history\.txt/i);
  assert.equal(source.text, '[aXQlpha]hidden!');
  assert.equal(groups(source), history);
  show(source); await command('undo');

  show(view); view.pt = 1;
  ev('(narrow-to-region 1 3)');
  await command('undo');
  assert.match(E.echo, /hidden-history\.txt/i);
  assert.equal(source.text, '[aXQlpha]hidden');
  ev('(widen)');
  Ed.restrictBuffer(source, 1, 3);
  await command('undo');
  assert.match(E.echo, /hidden-history\.txt/i);
  assert.equal(source.text, '[aXQlpha]hidden');
  Ed.restrictBuffer(source);
  await command('undo');
  assert.equal(source.text, '[aXlpha]hidden');
  await command('undo');
  assert.equal(source.text, '[alpha]hidden');
});

test('undo and redo keep the chosen duplicate editable after a whole deletion, including redo from the real source', async () => {
  const source = open('empty-history.txt', '[once]outside');
  const slice = piece(source, 1, 5);
  const view = Ed.makeExcerptList('Empty history', ['{', slice, '}|{', slice, '\n}']);
  const other = Ed.makeExcerptList('Another copy', [slice]);
  show(view);
  const from = view.text.lastIndexOf('once');
  view.pt = from + 1;
  const chosen = Ed.listOccurrence(view).id;
  ev(`(delete-region ${from + 1} ${from + 5})`);
  assert.equal(source.text, '[]outside');
  assert.equal(view.text, '{}|{\n}');
  assert.equal(other.text, '');
  assert.equal(Ed.listOccurrence(view).id, chosen);
  ev('(evil-normal-state)');
  await ed.keys('u');
  assert.equal(view.text, '{once}|{once\n}');
  assert.equal(Ed.listOccurrence(view).id, chosen);
  await ed.keys('C-r');
  assert.equal(view.text, '{}|{\n}');
  assert.equal(Ed.listOccurrence(view).id, chosen);

  show(source);
  await command('undo');
  assert.equal(other.text, 'once');
  await command('undo-redo');
  assert.equal(source.text, '[]outside');
  assert.equal(view.text, '{}|{\n}');
  assert.equal(other.text, '');
  assert.equal(view.excerptList.occurrence(chosen)?.start, 1);
});

test('a source hook that edits outside the list is reported and shares the source undo group', async t => {
  const source = open('hook-history.txt', '[inside]outside');
  const view = Ed.makeExcerptList('Hook history', [piece(source, 1, 7)]);
  const inSource = (body: string) => L.call('%with-current-buffer', [source, ev(`(lambda () ${body})`)]);
  ev(`(define history-hook-once #t)
      (define (history-edit-outside-then-inside beg end old-len)
        (when history-hook-once
          (set! history-hook-once #f)
          (save-excursion (goto-char (point-max)) (insert "!") (goto-char end) (insert "*"))))`);
  inSource("(make-local-variable 'after-change-functions) (add-hook! 'after-change-functions history-edit-outside-then-inside)");
  t.after(() => inSource("(remove-hook! 'after-change-functions history-edit-outside-then-inside)"));
  show(view); view.pt = 2;
  const before = groups(source);
  await paste('X');
  const changed = '[inX*side]outside!';
  assert.equal(source.text, changed);
  const history = groups(source);
  assert.equal(history, before + 1);
  assert.match(E.echo, /hook-history\.txt.*outside.*excerpt/i);
  await command('undo'); // "*" is in bounds; a later splice in the inverse is not.
  assert.match(E.echo, /hook-history\.txt/i);
  assert.equal(source.text, changed);
  assert.equal(groups(source), history);
  show(source); await command('undo');
  assert.equal(source.text, '[inside]outside');
  show(view); view.pt = 1;
  await command('undo-redo');
  assert.match(E.echo, /hook-history\.txt/i);
  assert.equal(source.text, '[inside]outside');
  show(source); await command('undo-redo');
  assert.equal(source.text, changed);
});

test('a source hook replacing the active hit retires it instead of authorizing its replacement', async () => {
  const source = open('replace-hook.txt', '[hit]'), other = open('other-hook.txt', 'other');
  const view = Ed.makeExcerptList('Hook replaces occurrence', [piece(source, 1, 4), piece(other, 0, 5)]);
  show(source);
  ev(`(setq-local after-change-functions
        (list (lambda (beg end n) (replace-region 2 6 "different"))))`);
  show(view); view.pt = 1;
  await paste('X');
  assert.equal(source.text, '[different]');
  assert.equal(view.text, '[unavailable]other');
  assert.match(E.echo, /replace-hook\.txt.*unavailable/i);
  await paste('Y');
  assert.equal(other.text, 'other');
  assert.equal(source.text, '[different]');
  show(source); ev("(setq-local after-change-functions '())"); await command('undo');
  assert.equal(source.text, '[hit]');
});

test('counted undo/redo is all or nothing and a refused write or save does not add a history step', async () => {
  const source = open('count-history.txt', '[work]hidden');
  show(source); source.pt = source.rope.length;
  await paste('!');
  const view = Ed.makeExcerptList('Counted history', [piece(source, 1, 5)]);
  show(view); view.pt = 1;
  await paste('X');
  view.pt = 2;
  await paste('Y');
  const changed = '[wXYork]hidden!', history = groups(source);
  ev('(evil-normal-state)');
  await ed.keys('2 u');
  assert.match(E.echo, /Undo.*count-history\.txt/i);
  assert.equal(source.text, '[work]hidden!');
  await ed.keys('2 C-r');
  assert.match(E.echo, /Redo.*count-history\.txt/i);
  assert.equal(source.text, changed);
  await ed.keys('3 u');
  assert.match(E.echo, /count-history\.txt/i);
  assert.equal(source.text, changed);
  assert.equal(groups(source), history);

  show(view); view.pt = 2;
  ev(`(define-command (history-then-edit) (interactive) (undo) (insert "!"))
      (define-command (edit-then-history) (interactive) (insert "!") (undo))
      (define-command (history-then-save) (interactive) (undo) (save-source-at-point))`);
  for (const name of ['history-then-edit', 'edit-then-history', 'history-then-save']) {
    await command(name);
    assert.match(E.echo, /mix|save/i, name);
    assert.equal(source.text, changed, name);
    assert.equal(groups(source), history, name);
    assert.equal(readFileSync(source.file, 'utf8'), '[work]hidden');
  }
  await command('undo');
  assert.equal(source.text, '[wXork]hidden!');
});

test('list history cannot override read-only or shared source authority', async () => {
  const source = open('locked-history.txt', '[lock]');
  const view = Ed.makeExcerptList('Locked history', [piece(source, 1, 5)]);
  show(view); view.pt = 1;
  await paste('X');
  source.readOnly = true;
  try {
    assert.throws(() => ev('(parameterize ((inhibit-read-only #t)) (undo))'), /locked-history\.txt/i);
    assert.equal(source.text, '[lXock]');
  } finally { source.readOnly = false; }
  await command('undo');
  assert.equal(source.text, '[lock]');
  source.shared = true;
  try {
    await command('undo-redo');
    assert.match(E.echo, /locked-history\.txt/i);
    assert.equal(source.text, '[lock]');
  } finally { source.shared = false; }
  await command('undo-redo');
  assert.equal(source.text, '[lXock]');
});

for (const [label, pair] of [['CRLF', '\r\n'], ['scalar', '😀']]) {
  // Of a character the source records the whole.
  test(`list undo ${label === 'CRLF' ? 'rejects' : 'takes back'} a source group splitting a ${label} boundary`, async () => {
    const source = open(`${label}-history.txt`, `[a${pair}b]`);
    const view = Ed.makeExcerptList('Unsafe replay', [piece(source, 1, 5)]);
    show(source);
    ev('(define-command (delete-second-unit) (interactive) (delete-region 4 5))');
    await command('delete-second-unit'); // The source itself is allowed to edit these code units.
    const changed = `[a${pair[0]}b]`;
    assert.equal(source.text, changed);
    show(view); view.pt = 0;
    await command('undo');
    if (label === 'CRLF') {
      assert.match(E.echo, new RegExp(`${label}-history\\.txt`, 'i'));
      assert.equal(source.text, changed);
      show(source); await command('undo');
    }
    assert.equal(source.text, `[a${pair}b]`);
  });
}
