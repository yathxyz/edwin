// Run with EDWIN_TEST_MODE=direct and EDWIN_TEST_MODE=gen against the same commands and bytes.
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, groups } = await excerptFixture();
assert.equal(L.S.mode, process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct');
// Exercise the real source save gate with a disk baseline, without background polling.
ev('(global-auto-revert-mode 0)');
Ed.host.files.stamp = (file: string) => {
  const s = statSync(file, { bigint: true, throwIfNoEntry: false });
  return s?.isFile() ? `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}` : null;
};

let serial = 0;
function visit(text: string) {
  const file = join(Ed.host.files.cwd, `owner-${++serial}.txt`);
  writeFileSync(file, text);
  const owner = L.call('find-file', [file]);
  assert.equal(owner.file, file);
  return owner;
}
const piece = (owner: Edwin, from: number, to: number) => [owner, from + 1, to + 1];
function show(...pieces: (string | ReturnType<typeof piece>)[]) {
  const view = L.call('compose-excerpts', ['Editing hits', L.list(...pieces)]);
  Ed.setWindowBuffer(view);
  ev('(evil-emacs-state)');
  return view;
}
const go = (offset: number) => ev(`(goto-char ${offset + 1})`);
const disk = (b: Edwin) => readFileSync(b.file, 'utf8');
const ownerState = (b: Edwin) => [b.text, b.ver, b.modified, groups(b), disk(b)];
const viewState = (b: Edwin) => [b.text, b.ver, b.pt];
const badRange = /occurrence|excerpt|seam|range|editable|boundar/i;
// Test sequential primitive writes as well as a bulk request through the list.
// The staged read and caught condition distinguish rollback from refusing all edits.
ev(`(define list-edit-staged #f)
    (define list-edit-caught #f)
    (define (list-edit-first-splice)
      (insert "Q")
      (set! list-edit-staged (buffer-substring 1 6)))
    (define-command (list-edit-cross-after-insert)
      (interactive)
      (list-edit-first-splice)
      (delete-region 4 7))
    (define-command (list-edit-catch-cross-after-insert)
      (interactive)
      (list-edit-first-splice)
      (set! list-edit-caught (guard (e (else (error-message e))) (delete-region 4 7) #f)))
    (define-command (list-edit-cross-batch)
      (interactive)
      (apply-buffer-edits! #(#(2 3 "Q") #(8 9 "Z"))))
    (define-command (list-edit-one-owner-batch)
      (interactive)
      (apply-buffer-edits! #(#(2 3 "BC") #(4 5 "D"))))
    (define-command (list-edit-read-insertion text)
      (interactive "sInsert in hit: ")
      (insert text))
    (define-command (list-edit-delete-unit-half)
      (interactive)
      (delete-region (point) (+ (point) 1)))`);

test('typing into a repeated file hit edits one owner once; saving at point writes the whole chosen file', async () => {
  const aText = 'first prologue\nalpha\nfirst trailer\n', bText = 'second prologue\nbravo\nsecond trailer\n';
  const a = visit(aText), b = visit(bText), aStart = aText.indexOf('alpha');
  ev('(evil-emacs-state)');
  go(0);
  await ed.type('!');
  const hidden = '!' + bText, bStart = hidden.indexOf('bravo');
  assert.equal(b.text, hidden);
  const aHit = piece(a, aStart, aStart + 5), bHit = piece(b, bStart, bStart + 5);
  const trailer = aText.indexOf('first trailer');
  const view = show('Hits: ', aHit, ' | ', bHit, ' | again: ', aHit, ' | ', piece(a, trailer, trailer + 'first trailer'.length));
  const av = a.ver, ah = groups(a), untouched = ownerState(b), bh = groups(b);

  go(view.text.lastIndexOf('alpha') + 2);
  await ed.type('X');
  assert.equal(a.text, aText.replace('alpha', 'alXpha'), E.echo);
  assert.equal(a.ver, av + 1, 'one owner edit, not one edit per rendering');
  assert.deepEqual(ownerState(b), untouched);
  assert.equal(view.text, 'Hits: alXpha | bravo | again: alXpha | first trailer');
  assert.equal(view.pt, view.text.lastIndexOf('alXpha') + 3, 'point stayed on the second occurrence');

  go(view.text.indexOf('bravo') + 1);
  await ed.type('Y');
  assert.equal(b.text, hidden.replace('bravo', 'bYravo'), E.echo);
  assert.equal(view.text, 'Hits: alXpha | bYravo | again: alXpha | first trailer');
  assert.equal(groups(a), ah + 1);
  assert.equal(groups(b), bh + 1);
  assert.equal(disk(a), aText);
  assert.equal(disk(b), bText);

  await ed.keys('C-c C-s');
  assert.equal(disk(b), b.text, E.echo);
  assert.equal(disk(a), aText, 'save at point does not save another dirty member');
  assert.equal(view.modified, true);
  go(view.text.lastIndexOf('alXpha') + 2);
  await ed.keys('C-c C-s');
  assert.equal(disk(a), a.text, E.echo);
  assert.equal(a.modified, false);
  assert.equal(b.modified, false);
  assert.equal(view.modified, false);
  assert.equal(E.current, view);
  assert.equal(ev('(buffer-file-name)'), false);
});

test('one delete cannot cross literals or even adjoining occurrences of the same owner', async () => {
  const a = visit('[abcd]'), b = visit('[WXYZ]');
  const literal = show(piece(a, 1, 5), ' | ', piece(b, 1, 5));
  const owners = [ownerState(a), ownerState(b)];
  go(3);
  ev('(set-mark 9)'); // from d to the start of X, through the literal and the next owner
  const before = viewState(literal);
  await ed.keys('C-d');
  assert.match(E.echo, badRange);
  assert.deepEqual(viewState(literal), before);
  assert.deepEqual([ownerState(a), ownerState(b)], owners);

  const adjoining = show(piece(a, 1, 3), piece(a, 3, 5), ' | ', piece(b, 1, 5));
  go(1);
  ev('(set-mark 4)'); // b and c are contiguous in the source, but are different occurrences
  const seam = viewState(adjoining);
  await ed.keys('C-d');
  assert.match(E.echo, badRange);
  assert.deepEqual(viewState(adjoining), seam);
  assert.deepEqual([ownerState(a), ownerState(b)], owners);
});

test('bulk and sequential edits preflight every splice, even if Scheme catches the later rejection', async () => {
  const a = visit('[abcd]'), b = visit('[WXYZ]');
  const view = show(piece(a, 1, 5), ' | ', piece(b, 1, 5));
  go(1);
  const owners = [ownerState(a), ownerState(b)], before = viewState(view), ah = groups(a);
  await command('list-edit-cross-batch');
  assert.match(E.echo, badRange);
  assert.deepEqual([ownerState(a), ownerState(b)], owners);
  assert.deepEqual(viewState(view), before);

  for (const caught of [false, true]) {
    ev('(set! list-edit-staged #f) (set! list-edit-caught #f)');
    await command(caught ? 'list-edit-catch-cross-after-insert' : 'list-edit-cross-after-insert');
    assert.equal(ev('list-edit-staged'), 'aQbcd', 'the failed command reads its own first splice');
    assert.match(caught ? ev('list-edit-caught') : E.echo, badRange);
    assert.deepEqual([ownerState(a), ownerState(b)], owners);
    assert.deepEqual(viewState(view), before);
  }

  await command('list-edit-one-owner-batch');
  assert.equal(a.text, '[aBCcD]', E.echo);
  assert.equal(view.text, 'aBCcD | WXYZ');
  assert.equal(groups(a), ah + 1, 'both valid splices form a single source undo group');
  assert.deepEqual(ownerState(b), owners[1]);
});

for (const interruption of ['none', 'source revision', 'window round trip']) {
  test(`minibuffer wait retains only its original edit target: ${interruption}`, async () => {
    const a = visit('[abcd]'), b = visit('[WXYZ]');
    const view = show(piece(a, 1, 5), ' | ', piece(b, 1, 5), ' | repeat: ', piece(a, 1, 5));
    const origin = E.sel, other = Ed.splitWindow(origin, 'right');
    other.pt = 1;
    go(view.text.lastIndexOf('abcd') + 1);
    const unrelated = ownerState(b);
    try {
      await command('list-edit-read-insertion');
      assert.equal(E.mini?.prompt, 'Insert in hit: ');
      if (interruption === 'source revision') {
        // Same-length source change outside every hit: neither point nor the displayed bytes change.
        Ed.editText(a, 0, 1, '{');
      } else if (interruption === 'window round trip') {
        Ed.selectWindow(other);
        Ed.selectWindow(origin);
      }
      const before = ownerState(a), displayed = view.text;
      await ed.type('X');
      await ed.keys('RET');
      assert.equal(E.mini, null);
      assert.equal(E.sel, origin);
      assert.equal(E.current, view);
      if (interruption === 'none') {
        assert.equal(a.text, '[aXbcd]', E.echo);
        assert.equal(view.text, 'aXbcd | WXYZ | repeat: aXbcd');
        assert.equal(view.pt, view.text.lastIndexOf('aXbcd') + 2);
      } else {
        assert.match(E.echo, /changed|stale|cancel|no longer/i);
        assert.deepEqual(ownerState(a), before);
        assert.equal(view.text, displayed);
      }
      assert.deepEqual(ownerState(b), unrelated);
    } finally { Ed.deleteOtherWindows(origin); }
  });
}

test('deleting exactly one occurrence leaves an editable empty slot rather than exposing the separator', async () => {
  const a = visit('[slot]'), b = visit('[WXYZ]');
  const view = show('<', piece(a, 1, 5), ' | ', piece(b, 1, 5), '>');
  const unrelated = ownerState(b);
  go(1);
  await ed.keys('C-u 4 C-d');
  assert.equal(a.text, '[]', E.echo);
  assert.equal(view.text, '< | WXYZ>');
  assert.equal(view.pt, 1);
  await ed.type('R');
  assert.equal(a.text, '[R]', E.echo);
  assert.equal(view.text, '<R | WXYZ>');
  assert.equal(view.pt, 2);
  assert.deepEqual(ownerState(b), unrelated);
});

test('point affinity selects the owner at adjoining gaps and the last hit at list EOF', async () => {
  const a = visit('[ab]'), b = visit('[CD]');
  const view = show(piece(a, 1, 3), piece(b, 1, 3));
  go(1);
  await ed.keys('C-f');  // approach the seam from within the left hit
  await ed.type('xy');  // the first insertion ends at the seam again
  assert.equal(a.text, '[abxy]', E.echo);
  assert.equal(b.text, '[CD]');

  go(5);
  await ed.keys('C-b');  // the same kind of seam, approached from within the right hit
  await ed.type('z');
  assert.equal(a.text, '[abxy]');
  assert.equal(b.text, '[zCD]', E.echo);

  go(4);
  await command('excerpt-list-focus-left');
  await ed.type('q');
  assert.equal(a.text, '[abxyq]', E.echo);
  await command('excerpt-list-focus-right');
  await ed.type('w');
  assert.equal(b.text, '[wzCD]', E.echo);

  await ed.keys('M->');
  await ed.type('v');
  assert.equal(a.text, '[abxyq]');
  assert.equal(b.text, '[wzCDv]', E.echo);
  assert.equal(view.text, 'abxyqwzCDv');
  assert.equal(view.pt, view.rope.length);
});

test('checked ranges protect CRLF and emoji, both narrowings, and a read-only owner', async () => {
  const prefix = 'outside[', body = 'A😀\r\nBCD', suffix = ']other bytes\r\n';
  const a = visit(prefix + body + suffix), b = visit('[WXYZ]');
  const view = show('#', piece(a, prefix.length, prefix.length + body.length), ' | ', piece(b, 1, 5));
  const initial = ownerState(a), unrelated = ownerState(b);
  for (const offset of [2, 4]) { // high surrogate and CR: deleting just one UTF-16 unit is illegal
    go(offset);
    await command('list-edit-delete-unit-half');
    assert.match(E.echo, /CRLF|Unicode|surrogate|gap|boundar|range/i);
    assert.deepEqual(ownerState(a), initial);
  }

  // The list exposes 😀 through C, and the owner exposes only 😀 and CRLF.
  ev('(narrow-to-region 3 9)');
  go(2);
  await ed.keys('DEL');
  assert.match(E.echo, /beginning|range|boundar/i);
  assert.deepEqual(ownerState(a), initial, 'the list may not delete the hidden A');
  Ed.restrictBuffer(a, prefix.length + 1, prefix.length + 5);
  go(7);
  await ed.type('Z');
  assert.match(E.echo, /masked|range|excerpt|accessible|editable/i);
  assert.deepEqual(ownerState(a), initial, 'the list may not write to the owner’s masked C');

  await command('widen');
  Ed.restrictBuffer(a);
  go(2);
  L.call('set-buffer-read-only!', [true, a]);
  await ed.type('Z');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual(ownerState(a), initial);
  L.call('set-buffer-read-only!', [false, a]);
  await ed.keys('C-d');
  assert.equal(a.text, prefix + 'A\r\nBCD' + suffix, E.echo);
  await ed.keys('C-d');
  assert.equal(a.text, prefix + 'ABCD' + suffix, E.echo);
  assert.equal(view.text, '#ABCD | WXYZ');
  assert.equal(disk(a), prefix + body + suffix);
  assert.deepEqual(ownerState(b), unrelated);
});

const caretPoints = () => (L.arr(ev('(cursors)')) as unknown[]).map(row => L.arr(row)[0] - 1);

test('multiple cursors in the second duplicate publish one source group and stay on that occurrence', async () => {
  const a = visit('[abcdef]'), b = visit('[WXYZ]');
  const hit = piece(a, 1, 7), view = show(hit, ' | ', piece(b, 1, 5), ' | ', hit);
  const right = view.text.lastIndexOf('abcdef'), history = groups(a), untouched = ownerState(b);
  const marker = view.marker(right + 3);
  go(right + 2);
  ev(`(add-cursor ${right + 5})`);
  assert.deepEqual(caretPoints(), [right + 2, right + 4]);
  await ed.type('X');
  assert.equal(a.text, '[abXcdXef]', E.echo);
  assert.equal(view.text, 'abXcdXef | WXYZ | abXcdXef');
  const next = view.text.lastIndexOf('abXcdXef');
  assert.deepEqual(caretPoints(), [next + 3, next + 6]);
  assert.equal(marker.pos, next + 4);
  assert.equal(groups(a), history + 1);
  assert.deepEqual(ownerState(b), untouched);
});

for (const cross of ['different duplicates', 'adjoining source ranges']) {
  test(`multiple cursors refuse a cross-hit edit atomically: ${cross}`, async () => {
    const a = visit('[abcdef]'), b = visit('[WXYZ]');
    const hit = piece(a, 1, 7), tail = piece(b, 1, 5), duplicate = cross === 'different duplicates';
    const view = duplicate ? show(hit, ' | ', tail, ' | ', hit) : show(piece(a, 1, 4), piece(a, 4, 7), ' | ', tail);
    go(duplicate ? view.text.lastIndexOf('abcdef') + 1 : 0);
    ev(`(add-cursor ${duplicate ? 2 : 3})`);
    const before = [viewState(view), caretPoints(), ownerState(a), ownerState(b)];
    if (duplicate) await ed.type('X');
    else await ed.keys('C-u 2 C-d'); // the second visit would delete c and d across the seam
    assert.match(E.echo, badRange);
    assert.deepEqual([viewState(view), caretPoints(), ownerState(a), ownerState(b)], before);
  });
}
