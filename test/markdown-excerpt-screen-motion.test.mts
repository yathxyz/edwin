import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { syncProject } from './lsp-sync-project.mts';

const { Ed, E, L, server, put, opened, command, close, sent } = await syncProject();
after(close);
const size = { cols: 32, rows: 8 };
Ed.makeFrame(null, { backend: { size: () => size, draw() {} } });
const history = (globalThis as typeof globalThis & { EdHistory: { nodes(b: unknown): unknown[] } }).EdHistory;
const ev = (expr: string) => { L.resetOps(); return L.evalText(expr); };
async function keys(sequence: string) { for (const k of Ed.kbd(sequence).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); }
let serial = 0;
function buffer(text: string, p = 0) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`screen-motion-${++serial}`); Ed.setWindowBuffer(b); b.text = text; b.pt = p;
  ev('(evil-normal-state) (evil-snipe-override-mode -1) (set! display-line-numbers #f) (set! truncate-lines #t)');
  Ed.render(); return b;
}

test('screen snipe counts overlapping pairs in both directions and keeps repeat direction', async () => {
  const b = buffer('start aaaa mid aaaa end');
  await keys('2 s a a'); assert.equal(b.pt, 7, E.echo);
  await keys(';'); assert.equal(b.pt, 8, E.echo);
  b.pt = b.text.indexOf('end');
  await keys('2 S a a'); assert.equal(b.pt, 16, E.echo);
  await keys(','); assert.equal(b.pt, 17, E.echo);
});

test('snipe ignores horizontally clipped text and text behind a fold', async () => {
  const b = buffer('home\nsecret zx\n' + '.'.repeat(60) + 'zx');
  await keys('s z x'); assert.equal(b.pt, 12);
  b.pt = 0; Ed.setBufferFolds(b, [{ s: 4, e: 14 }]); Ed.render();
  await keys('s z x'); assert.match(E.echo, /Search failed/i); assert.equal(b.pt, 0);
});

test('screen f keeps smart case and returns a real gap after a case-expanding character', async () => {
  const b = buffer('a İ x X'); ev('(evil-snipe-override-mode 1)');
  await keys('f x'); assert.equal(b.pt, 4, E.echo);
  b.pt = 0; await keys('f X'); assert.equal(b.pt, 6, E.echo);
});

test('till and its repeat land before the whole grapheme; backwards till lands after it', async () => {
  const b = buffer('x😀a😀a 😀z'); ev('(evil-snipe-override-mode 1)');
  await keys('t a'); assert.equal(b.pt, 1, E.echo);
  await keys(';'); assert.equal(b.pt, 4, E.echo);
  b.pt = b.text.lastIndexOf('z'); await keys('T 😀'); assert.equal(b.pt, b.text.indexOf('z'), E.echo);
});

test('H, M and L count displayed logical lines, not folded rows; respect narrowing and sibling point', async () => {
  const text = 'outside\n  top\n  hidden one\n  hidden two\n  middle\n  bottom\noutside';
  const b = buffer(text), first = E.sel;
  const sibling = Ed.splitWindow(first, 'right'); sibling.pt = text.indexOf('bottom');
  Ed.setBufferFolds(b, [{ s: text.indexOf('\n', text.indexOf('top')), e: text.lastIndexOf('\n', text.indexOf('middle')) }]);
  Ed.restrictBuffer(b, text.indexOf('top') - 1, text.indexOf('\noutside'));
  b.readOnly = true; b.pt = text.indexOf('top'); Ed.render();
  const state = [b.ver, history.nodes(b).length];
  await keys('M'); assert.equal(b.pt, text.indexOf('middle'), E.echo);
  await keys('L'); assert.equal(b.pt, text.indexOf('bottom'), E.echo);
  await keys('2 H'); assert.equal(b.pt, text.indexOf('middle'), E.echo);
  await keys('H'); assert.equal(b.pt, text.indexOf('top'), E.echo);
  assert.equal(sibling.pt, text.indexOf('bottom')); assert.deepEqual([b.ver, history.nodes(b).length], state);
});

test('a pending snipe leaves the next key for the new position', async () => {
  const b = buffer('one xa\nsecond xa');
  await keys('s x');
  b.pt = b.text.indexOf('second');
  await keys('x');
  assert.equal(b.text, 'one xa\necond xa', E.echo);
});

test('a snipe operator in a tangle preview cannot take a generated or neighboring match', async () => {
  const text = '~~~scheme {#ref}\nxa\n~~~\n~~~scheme {noweb tangle=out}\nab<<ref>>\n~~~\n~~~scheme {tangle=out}\nbxa\n~~~\n';
  const note = buffer(text), view = Ed.makeTanglePreview(note, 'note', 'out');
  Ed.setWindowBuffer(view); view.pt = 0;
  assert.equal(view.text, 'abxa\n\nbxa\n');
  ev('(evil-normal-state) (evil-snipe-override-mode 1)');
  const before = [note.ver, history.nodes(note).length];
  await keys('d f x');
  assert.match(E.echo, /Search failed/i);
  assert.equal(note.text, text); assert.deepEqual([note.ver, history.nodes(note).length], before);
  view.pt = view.text.indexOf('bxa', 4);
  await keys('d f x');
  assert.equal(note.text, text.replace('\nbxa\n', '\na\n'), E.echo);
  assert.equal(history.nodes(note).length, before[1] + 1);
});

for (const focused of [false, true]) test(`screen finds and operator ranges respect the ${focused ? 'focused' : 'inline'} fence with LSP`, async () => {
  await Ed.lsp.shutdownAll(); Ed.deleteOtherWindows(E.sel);
  Ed.lsp.define('snipe-python', ['python-mode'], [process.execPath, server]);
  const code = 'a = "😀xa xa"', text = `xa outside\r\n> ~~~python\r\n> ${code}\r\n> ~~~\r\nxa below\r\n`;
  const source = L.call('find-file', [put(`snipe-${focused}.md`, text)]);
  source.pt = text.indexOf(code); if (focused) await command('markdown-edit-code-body');
  const b = E.current;
  await command('eglot'); const doc = await opened('python'); assert.equal(doc.text, code);
  ev('(evil-normal-state) (evil-snipe-override-mode 1)');
  const old = b.pt; const state = [source.ver, history.nodes(source).length, sent('textDocument/didChange', doc.uri).length];
  source.readOnly = true;
  await keys('s x a'); assert.equal(b.pt, b.text.indexOf('xa', old), E.echo);
  b.pt = old; await keys('d f x'); assert.match(E.echo, /read.only|not applied/i);
  assert.equal(b.pt, old); assert.equal(source.text, text); assert.deepEqual([source.ver, history.nodes(source).length, sent('textDocument/didChange', doc.uri).length], state);
  source.readOnly = false; b.pt = old;
  await keys('d f x'); assert.equal(source.text, text.replace(code, 'a xa"'), E.echo);
  assert.equal(history.nodes(source).length, state[1] + 1);
  await command('undo'); assert.equal(source.text, text, E.echo);
});
