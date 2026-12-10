import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, groups } = await excerptFixture();
const cursors = () => L.arr(ev('(cursors)')).map((row: unknown) => L.arr(row));
function open(label: string, text: string, list: boolean) {
  const source = Ed.getBufferCreate(label); source.text = text;
  const view = list ? Ed.makeExcerptList(label, [{ source, start: 0, end: text.length }]) : source;
  Ed.setWindowBuffer(view);
  ev('(evil-emacs-state)');
  return { source, view };
}

for (const list of [false, true]) test(`failed ${list ? 'list' : 'ordinary'} cursor kill publishes no visits`, async () => {
  const { source, view } = open(`refused-${list}`, 'ab\ncd', list);
  ev('(kill-new "before") (goto-char 1) (set-mark 2) (add-cursor 4 5)');
  const writes: string[] = [], clipboard = ed.host.setClipboard, check = Ed.hooks.checkEdit;
  ed.host.setClipboard = value => { writes.push(value); clipboard.call(ed.host, value); };
  if (list) Ed.hooks.checkEdit = (b: Edwin, p: number, n: number, s: string) => {
    if (b === source && p === 0) L.signal('user-error', 'source refuses merged cursor kill');
    check?.(b, p, n, s);
  };
  else ev("(put-text-property 4 5 'read-only #t)");
  const state = () => ({ text: view.text, source: source.text, undo: groups(source), cursors: cursors(), ring: [...E.killRing],
    unnamed: ev('(evil-get-register #\\")'), clipboard: ed.host.clipboard, writes: writes.slice() });
  const before = state();
  try {
    await ed.keys('C-w');
    assert.deepEqual(state(), before, E.echo);
    assert.match(E.echo, list ? /source refuses/ : /read.only/i);
  } finally { ed.host.setClipboard = clipboard; Ed.hooks.checkEdit = check; }
  if (!list) ev("(put-text-property 4 5 'read-only #f)");
  await ed.keys('C-w');
  assert.equal(E.killRing[0], 'a', 'a refused kill must not make the next kill append');
});

test('narrowed cursor kill uses the same restriction on every list visit', async () => {
  const { source, view } = open('narrowed', '0ab\ncd9', true);
  ev('(narrow-to-region 2 7) (goto-char 2) (set-mark 3) (add-cursor 5 6)');
  const n = groups(source);
  await ed.keys('C-w');
  assert.deepEqual([source.text, view.text, groups(source), ev('(point-min)'), ev('(point-max)')],
    ['0b\nd9', '0b\nd9', n + 1, 2, 5], E.echo);
  await ed.keys('C-y');
  assert.deepEqual([source.text, view.text], ['0ab\ncd9', '0ab\ncd9'], E.echo);
});

test('each list visit can read a held marker in its private text', () => {
  const { view } = open('held-marker', 'abcDEF', true);
  ev(`(goto-char 2) (add-cursor 5)
      (define cursor-held (copy-marker 4)) (define cursor-observed '())
      (for-each-cursor (lambda ()
        (insert "!") (set! cursor-observed (cons (marker-position cursor-held) cursor-observed))))`);
  assert.deepEqual([view.text, L.arr(ev('cursor-observed')), ev('(marker-position cursor-held)')],
    ['a!bcD!EF', [4, 5], 5]);
});

test('list yank markers and per-cursor ring indices survive merged publication', async () => {
  const { source } = open('rotate', 'ab\ncd', true);
  ev('(set! kill-ring (list "old")) (goto-char 1) (set-mark 2) (add-cursor 4 5)');
  await ed.keys('C-w C-y');
  assert.equal(source.text, 'ab\ncd', E.echo);
  await ed.keys('M-y');
  assert.equal(source.text, 'oldb\noldd', E.echo);
  await ed.keys('M-y');
  assert.equal(source.text, 'ab\ncd', E.echo);
});

test('a later refusal cannot change an already visited secondary cursor’s kill ring', async () => {
  const { source } = open('three-cursors', 'abc\ndef\nghi', false);
  ev('(goto-char 1) (set-mark 2) (add-cursor 5 6) (add-cursor 9 10)');
  await ed.keys('C-w');
  assert.equal(source.text, 'bc\nef\nhi', E.echo);
  ev("(put-text-property 4 5 'read-only #t)");
  await ed.keys('C-k');
  assert.match(E.echo, /read.only/i);
  ev("(put-text-property 4 5 'read-only #f)");
  await ed.keys('C-y');
  assert.equal(source.text, 'abc\ndef\nghi', E.echo);
});

test('copy-only visits publish once on acceptance and not at all on a caught refusal', async () => {
  const { source } = open('copy-visits', 'ab\ncd', true);
  ev(`(goto-char 1) (set-mark 2) (add-cursor 4 5) (kill-new "prior")
      (define-command (cursor-try-copy) (interactive)
        (kill-ring-save (region-beginning) (region-end))
        (guard (e (else #f)) (kill-region 0 2)))`);
  const writes: string[] = [], clipboard = ed.host.setClipboard, n = groups(source);
  ed.host.setClipboard = value => { writes.push(value); clipboard.call(ed.host, value); };
  try {
    await ed.keys('<cmd:cursor-try-copy>');
    assert.deepEqual([E.killRing[0], ev('(evil-get-register #\\")'), writes, groups(source)], ['prior', 'prior', [], n], E.echo);
    await ed.keys('<cmd:kill-ring-save>');
    assert.deepEqual([E.killRing[0], ev('(evil-get-register #\\")'), writes, groups(source)], ['a', 'a', ['a'], n], E.echo);
  } finally { ed.host.setClipboard = clipboard; }
});

test('a change hook that loses the ordinary cursor owner cancels the merged kill', async () => {
  const { source } = open('hook-loses-owner', 'ab\ncd', false);
  ev(`(goto-char 1) (set-mark 2) (add-cursor 4 5) (kill-new "prior")
      (set! before-change-functions (list (lambda (a z)
        (set! before-change-functions '()) (switch-to-buffer "new-owner"))))`);
  const n = groups(source);
  await ed.keys('C-w');
  assert.equal(E.sel.buffer.name, 'new-owner');
  assert.deepEqual([source.text, E.killRing[0], ed.host.clipboard, groups(source)], ['ab\ncd', 'prior', 'prior', n]);
});
