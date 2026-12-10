import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { syncProject } from './lsp-sync-project.mts';
import type { Edwin } from './headless.mts';

const { Ed, E, L, sent, put, server, close, command } = await syncProject();
after(close);
Ed.lsp.define('mark-jump-python', ['python-mode'], [process.execPath, server]);
const ev = (text: string) => { L.resetOps(); return L.evalText(text); };
const groups = (b: Edwin) => (globalThis as typeof globalThis & { EdHistory: Edwin }).EdHistory.nodes(b).length;
async function keys(sequence: string) {
  for (const key of Ed.kbd(sequence).split(' ')) Ed.feedKey(key);
  await Ed.whenIdle();
}
function show(name: string, text: string) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(name); b.text = text; Ed.setWindowBuffer(b);
  return b;
}

test('prefix mark and exchange refuse an inaccessible mark without replacing it', () => {
  const b = show('narrow mark', 'first\nsecond\nthird');
  ev('(set-mark 2) (goto-char 8) (narrow-to-region 7 11)');
  for (const use of ['(exchange-point-and-mark)', '(set-mark-command #t)']) {
    assert.throws(() => ev(use), /accessible|range/i);
    assert.equal(b.pt, 7); assert.equal(b.mark, 1);
  }
  ev('(widen)');
  assert.equal(ev('(exchange-point-and-mark)'), false);
  assert.equal(b.pt, 1); assert.equal(b.mark, 7); assert.ok(b.markActive);
  assert.equal(ev('(set-mark-command #t)'), false);
  assert.equal(b.pt, 7); assert.equal(b.mark, 7); assert.equal(b.markActive, false);
});

test('a refused jump neither records the current line nor consumes its history slot', async () => {
  const b = show('narrow jumps', 'aa\nbb\ncc\ndd');
  ev('(evil-normal-state) (evil-set-jump 2) (goto-char 8) (narrow-to-region 4 11)');
  await keys('C-o');
  assert.match(E.echo, /accessible|range/i);
  assert.equal(b.pt, 7);
  assert.equal(ev('(evil-get-marker #\\`)'), 2);
  ev('(widen)');
  await keys('C-o'); assert.equal(b.pt, 1, E.echo);
  await keys('C-i'); assert.equal(b.pt, 7, E.echo);
  // Stepping beyond the start with a count must not turn an otherwise
  // unrecorded position into the new previous-jump mark.
  ev('(evil-set-jump 4) (goto-char 11)');
  assert.throws(() => ev('(evil-jump-backward 100)'), /start of the jump list/);
  assert.equal(ev('(evil-get-marker #\\`)'), 4);
  assert.equal(b.pt, 10);
});

test('a tracked mark inside a newly formed grapheme cannot split the character', () => {
  const b = show('grapheme mark', 'ab');
  ev('(goto-char 2) (set-mark-command #f) (insert "\u0301") (goto-char 4)');
  assert.throws(() => ev('(exchange-point-and-mark)'), /grapheme/);
  assert.equal(b.pt, 3); assert.equal(b.mark, 1);
});

test('history retains the latest location on each line and the last hundred entries', () => {
  const b = show('ordered jumps', 'aa\n'.repeat(104));
  const line = (n: number) => 1 + 3 * n;
  const unrelated = ev('(copy-marker 2)');
  for (let n = 0; n < 100; n++) ev(`(evil-set-jump ${line(n)})`);
  const tracked = b.markers.size;
  for (let n = 100; n < 103; n++) ev(`(evil-set-jump ${line(n)})`);
  assert.equal(ev(`(evil-set-jump ${line(100) + 1})`), false);
  ev(`(goto-char ${line(103)}) (evil-jump-backward 99)`);
  assert.equal(b.pt + 1, line(4)); // adding the return target drops line 3
  assert.throws(() => ev('(evil-jump-backward)'), /start of the jump list/);
  assert.equal(ev('(evil-jump-forward 98)'), false);
  assert.equal(b.pt + 1, line(100) + 1);
  assert.equal(ev('(evil-jump-backward)'), false);
  assert.equal(b.pt + 1, line(102));
  assert.equal(b.markers.size, tracked, 'evicted/replaced jumps no longer track future edits');
  ev('(goto-char 1) (insert "!")');
  assert.equal(L.call('marker-position', [unrelated]), 3, 'trim only jump-owned markers');
});

test('editing across two jumps and undoing restores their distinct original positions', async () => {
  const original = 'A\nB\nC\nD\nE', b = show('moving jumps', original);
  ev('(evil-normal-state) (evil-set-jump 3) (evil-set-jump 5) (goto-char 3)');
  await keys('2 d d');
  assert.equal(b.text, 'A\nD\nE', E.echo);
  ev('(evil-set-jump 5)'); // retain both collapsed markers, not copies of their current positions
  await keys('u'); assert.equal(b.text, original, E.echo);
  ev('(goto-char 1) (evil-jump-backward 2)');
  assert.equal(b.pt, 4);
  ev('(evil-jump-backward)');
  assert.equal(b.pt, 2);
});

test('fold display policy still moves point out of hidden jump targets without deleting them', async () => {
  const b = show('folded jumps', 'H1\none\nH2\ntwo\nend');
  ev('(evil-normal-state) (define mark-fold (make-fold 3 7)) (evil-set-jump 5) (goto-char 12)');
  await keys('C-o');
  assert.equal(ev('(fold-closed? mark-fold)'), true);
  assert.equal(ev('(fold-hidden-p)'), false);
  assert.equal(b.pt, 1);
  ev('(fold-open mark-fold)');
  await keys('C-i C-o');
  assert.equal(b.pt, 4);
});

test('display marks and jumps follow a repeated source occurrence, not the first matching place', async () => {
  const owner = show('jump source', 'top\nmiddle\nbottom');
  const piece = { source: owner, start: 0, end: owner.rope.length };
  const b = Ed.makeExcerptList('jump occurrences', [piece, '\n---\n', piece]);
  Ed.setWindowBuffer(b); ev('(evil-emacs-state)');
  b.pt = b.text.lastIndexOf('middle') + 1;
  await keys('C-@'); ev('(evil-set-jump)');
  Ed.applyOps(owner, [[1, 0, '!']], 'remote'); // both displayed copies grow
  b.pt = b.text.lastIndexOf('bottom');
  await keys('C-x C-x');
  assert.equal(b.pt, b.text.lastIndexOf('middle') + 1);
  ev('(evil-normal-state)'); b.pt = 0;
  await keys('C-o'); assert.equal(b.pt, b.text.lastIndexOf('middle') + 1);
  await keys('C-i'); assert.equal(b.pt, 0);
  assert.equal(owner.text, 't!op\nmiddle\nbottom');
});

for (const focused of [false, true]) test(`${focused ? 'focused' : 'inline'}: marks in a narrowed read-only fence with LSP and a sibling window`, async t => {
  t.after(() => Ed.lsp.shutdownAll());
  Ed.deleteOtherWindows(E.sel);
  const fence = '> ~~~python\r\n> alpha\r\n> beta\r\n> gamma\r\n> ~~~\r\n';
  const note = fence + '\r\n' + fence;
  const source = L.call('find-file', [put(`mark-jump-${focused}.md`, note)]);
  source.pt = note.lastIndexOf('alpha');
  if (focused) await command('markdown-edit-code-body');
  const b = E.current;
  assert.equal(b === source, !focused);
  const n = sent('textDocument/didOpen').length;
  await command('eglot');
  const session = Ed.lsp.sessionOf(b);
  assert.ok(session, E.echo);
  await Ed.lsp.ready(session);
  const doc = sent('textDocument/didOpen').slice(n).find(m => m.textDocument?.text === 'alpha\r\nbeta\r\ngamma')?.textDocument;
  assert.ok(doc?.uri);
  const alpha = b.text.lastIndexOf('alpha'), beta = b.text.lastIndexOf('beta'), gamma = b.text.lastIndexOf('gamma');
  ev('(evil-emacs-state)');
  ev(`(narrow-to-region ${alpha + 1} ${gamma + 6})`);
  const sibling = Ed.splitWindow(E.sel, 'below'); sibling.pt = gamma;
  source.readOnly = true;
  const history = groups(source), version = source.ver;
  b.pt = alpha + 1;
  await keys('C-@');
  b.pt = beta + 1;
  await keys('C-x C-x'); assert.equal(b.pt, alpha + 1, E.echo);
  assert.equal(ev('(region-active?)'), true);
  await keys('C-u C-@'); assert.equal(b.pt, beta + 1, E.echo);
  assert.equal(ev('(region-active?)'), false);
  ev('(evil-normal-state) (evil-set-jump)');
  b.pt = gamma;
  await keys('C-o'); assert.equal(b.pt, beta + 1, E.echo);
  // The Markdown container owns TAB (including C-i) for outline visibility.
  if (focused) await keys('C-i'); else await command('evil-jump-forward');
  assert.equal(b.pt, gamma, E.echo);
  assert.equal(sibling.pt, gamma);
  assert.equal(E.current, b);
  assert.equal(source.text, note); assert.equal(source.ver, version); assert.equal(groups(source), history);
  Ed.lsp.flush(source);
  assert.deepEqual(sent('textDocument/didChange', doc.uri), []);
});
