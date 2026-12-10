import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, groups, command } = await excerptFixture();
let id = 0;
function buffer(text: string, mode = 'markdown-mode') {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`comments-${++id}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  ev(`(${mode}) (evil-emacs-state)`);
  return b;
}

for (const uncomment of [false, true]) test(`M-; refuses all rows when the last ${uncomment ? 'closing delimiter' : 'insertion'} is read-only`, async () => {
  const original = uncomment ? '  <!-- first -->\n  <!-- last -->' : '  first\n  last';
  const b = buffer(original), p = uncomment ? original.lastIndexOf('-->') : original.indexOf('last');
  ev(`(set-mark (point-max)) (put-text-property ${p} ${p + 2} 'read-only #t)`);
  const before = [b.text, groups(b), b.pt, b.mark, b.markActive];
  await ed.keys('M-;');
  assert.match(E.echo, /read.only/i);
  assert.deepEqual([b.text, groups(b), b.pt, b.mark, b.markActive], before);
});

test('block comment delimiters surround only content, not CRLF or a whitespace-only row', async () => {
  const original = 'outside\r\n\tword\r\n \t\r\nlast\r\noutside';
  const b = buffer(original), first = original.indexOf('\tword'), last = original.indexOf('\r\noutside', first);
  ev(`(narrow-to-region ${first + 1} ${last + 1}) (goto-char (point-min)) (set-mark (point-max))`);
  const before = groups(b);
  await ed.keys('M-;');
  assert.equal(b.text, 'outside\r\n\t<!-- word -->\r\n \t\r\n<!-- last -->\r\noutside', E.echo);
  assert.equal(groups(b), before + 1);
  await command('undo'); assert.equal(b.text, original);
});

test('comment-line keeps point on its original text, not inside a shifted surrogate pair', async () => {
  const b = buffer('a\n😀abcde!', 'scheme-mode');
  b.pt = b.text.indexOf('!');
  ev('(set-mark (point-min))');
  await ed.keys('M-;');
  assert.equal(b.text, ';; a\n;; 😀abcde!', E.echo);
  assert.equal(b.pt, b.text.indexOf('!'));
});

test('uncomment an editable occurrence in its source syntax without replacing line contents', async () => {
  const body = '  ; first\n  ;;; last\n', hidden = '(outside)\n';
  const source = buffer(hidden + body + hidden, 'scheme-mode');
  const list = Ed.makeExcerptList('commented rows', ['hit:\n', { source, start: hidden.length, end: hidden.length + body.length }, 'end']);
  Ed.setWindowBuffer(list); list.pt = list.text.indexOf('; first');
  ev('(evil-emacs-state)');
  // The reader may edit the delimiters, not the protected words inside them.
  ed.L.call('put-text-property', [source.text.indexOf('first') + 1, source.text.indexOf('first') + 6, ed.L.intern('read-only'), true, source]);
  const before = groups(source);
  await ed.keys('C-u 2 M-;');
  assert.deepEqual([source.text, list.text, groups(source)], [hidden + '  first\n  last\n' + hidden, 'hit:\n  first\n  last\nend', before + 1], E.echo);
  await command('undo');
  assert.deepEqual([source.text, list.text], [hidden + body + hidden, 'hit:\n' + body + 'end']);
});

test('an occurrence ending mid-line cannot comment its first complete row and its clipped second row', async () => {
  const text = 'first\nsecond hidden\n', source = buffer(text, 'scheme-mode');
  const list = Ed.makeExcerptList('clipped comment', [{ source, start: 0, end: text.indexOf(' hidden') }, '\nnext']);
  Ed.setWindowBuffer(list); list.pt = 1; ev('(evil-emacs-state)');
  const before = [source.text, list.text, groups(source)];
  await ed.keys('C-u 2 M-;');
  assert.deepEqual([source.text, list.text, groups(source)], before);
  assert.match(E.echo, /occurrence|boundary/i);
});

test('direct Scheme comment-line can uncomment raw list rows with no language dispatch', () => {
  const text = '# first\n# last\n', source = buffer(text, 'text-mode');
  const list = Ed.makeExcerptList('raw comments', [{ source, start: 0, end: text.length }]);
  Ed.setWindowBuffer(list); list.pt = 0;
  ev('(comment-line 2)');
  assert.deepEqual([source.text, list.text], ['first\nlast\n', 'first\nlast\n']);
});

for (const n of [2, -2]) test(`count ${n} cannot turn a clipped list of whole rows into a smaller successful edit`, async () => {
  const text = 'hidden\nfirst\nlast\nhidden', source = buffer(text, 'scheme-mode');
  const first = text.indexOf('first'), last = text.indexOf('last');
  const list = Ed.makeExcerptList('short comments', [{ source, start: first, end: last + 4 }]);
  Ed.setWindowBuffer(list); list.pt = last - first; ev('(evil-emacs-state)');
  const before = [source.text, list.text, groups(source)];
  await ed.keys('C-u ' + (n < 0 ? '- ' : '') + '2 M-;');
  assert.deepEqual([source.text, list.text, groups(source)], before);
  assert.match(E.echo, /occurrence|boundary/i);
});

test('switching windows during a gc motion keeps that command from editing either target', async () => {
  const b = buffer('first\nsecond', 'scheme-mode');
  ev('(evil-normal-state)');
  const sibling = Ed.splitWindow(E.sel, 'right'), peer = Ed.getBufferCreate('comment-motion-peer');
  peer.text = 'yes'; peer.pt = 0; Ed.setWindowBuffer(peer, sibling);
  await ed.keys('g c f');
  Ed.selectWindow(sibling); ev('(evil-normal-state)'); await ed.keys('x');
  assert.deepEqual([b.text, peer.text], ['first\nsecond', 'es'], E.echo);
});

test('a raw region touching two hits on one displayed line cannot comment just its starting hit', () => {
  const left = buffer('first', 'text-mode'), right = buffer('last', 'text-mode');
  const list = Ed.makeExcerptList('one displayed row', [{ source: left, start: 0, end: 5 }, '|', { source: right, start: 0, end: 4 }]);
  Ed.setWindowBuffer(list); list.pt = 0; ev('(set-mark (point-max))');
  assert.throws(() => ev('(comment-line 1)'), /occurrence|boundary/i);
  assert.deepEqual([left.text, right.text, list.text], ['first', 'last', 'first|last']);
});
