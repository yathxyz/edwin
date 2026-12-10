import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { syncProject } from './lsp-sync-project.mts';

const { Ed, E, L, server, put, opened, command, close, sent } = await syncProject();
after(close);
const history = (globalThis as typeof globalThis & { EdHistory: { nodes(b: unknown): unknown[] } }).EdHistory;
const ev = (s: string) => { L.resetOps(); return L.evalText(s); };
async function keys(sequence: string) { for (const k of Ed.kbd(sequence).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); }
function buffer(name: string, text: string) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(name); Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  E.sel.lastLine = b.rope.newlines() + 1; E.sel.start = 0;
  ev('(evil-normal-state)'); return b;
}
const positions = (): number[] => [...(E.avy?.labels.keys() ?? [])];

test('Avy preserves case-insensitive, overlapping UTF-16 matches and the Evil symbol alphabet', async () => {
  const b = buffer('avy literals', 'İ !AaA /As a\nX 𐐀𐐀𐐀');
  await keys('<cmd:avy-goto-char-2> a a');
  assert.deepEqual(positions(), [3, 4]); await keys('s'); assert.equal(b.pt, 4);
  await keys('<cmd:avy-goto-char-2> 𐐀 𐐀');
  assert.deepEqual(positions(), [15, 17]); await keys('s'); assert.equal(b.pt, 17);
  for (const cmd of ['SPC s', '<cmd:avy-goto-word-1>']) {
    b.pt = 0; await keys(`${cmd} a`); assert.equal(b.pt, 11); // ! and / continue a symbol.
  }
  ev('(evil-emacs-state)'); // Normal point cannot remain on a nonempty line's newline.
  await keys('<cmd:avy-goto-char-2> RET x'); assert.equal(b.pt, 12);
  await keys('<cmd:avy-goto-char> A'); await keys('ESC'); assert.equal(b.pt, 12); assert.equal(E.avy, null);
});

test('Avy skips folded text between two displayed logical lines', async () => {
  const b = buffer('avy folds', 'top\nhidden X\nX below fold');
  Ed.setBufferFolds(b, [{ s: b.text.indexOf('\n'), e: b.text.lastIndexOf('\n') }]);
  await keys('SPC a x'); assert.equal(b.pt, b.text.lastIndexOf('X')); assert.equal(E.avy, null);
});

test('Avy sees only accessible lines and lands on the accessible first nonblank without recording an edit', async () => {
  const b = buffer('avy bounds', 'z\n    a   Z\n  q\nz');
  const w = E.sel, other = Ed.splitWindow(w, 'below'); other.pt = b.text.indexOf('q');
  b.readOnly = true; Ed.restrictBuffer(b, 4, b.text.indexOf('q') + 1);
  const undo = history.nodes(b).length, version = b.ver;
  await keys('3 SPC a z'); assert.equal(b.pt, b.text.indexOf('Z')); assert.equal(E.avy, null);
  await keys('SPC l'); assert.deepEqual(positions(), [4, b.text.indexOf('  q')]);
  await keys('a'); assert.equal(b.pt, b.text.indexOf('a'));
  await keys('SPC l s'); assert.equal(b.pt, b.text.indexOf('q'));
  await keys('C-o'); assert.equal(b.pt, b.text.indexOf('a'));
  assert.equal(other.pt, b.text.indexOf('q')); assert.equal(b.ver, version); assert.equal(history.nodes(b).length, undo);
});

test('deep labels keep all targets reachable; an oversized logical row refuses without jumping', async () => {
  const b = buffer('avy deep labels', 'xxxxxx');
  ev('(set! avy-keys "as")');
  try { await keys('SPC a x s s s'); assert.equal(b.pt, 5); assert.equal(E.avy, null); }
  finally { ev('(set! avy-keys "asdfghjklqwertyuiopzxcvbnm")'); }
  b.text = '.'.repeat(100_000) + 'z'; b.pt = 0;
  await keys('SPC a z'); assert.match(E.echo, /too much text/i); assert.equal(b.pt, 0);
  Ed.restrictBuffer(b, 99_990, 100_001); await keys('SPC a z'); assert.equal(b.pt, 100_000);
});

test('Avy lands on grapheme and CRLF boundaries and refuses an unbounded Unicode row even through narrowing', async () => {
  const b = buffer('avy text units', 'Ae\u0301\r\nZ'); ev('(evil-emacs-state)');
  await keys('<cmd:avy-goto-char> \u0301'); assert.equal(b.pt, 1);
  await keys('<cmd:avy-goto-char> RET'); assert.equal(b.pt, 3);
  b.text = '.'.repeat(100_000) + 'e\u0301';
  Ed.restrictBuffer(b, 99_990, b.rope.length); const before = b.pt;
  await keys('<cmd:avy-goto-char> \u0301'); assert.equal(b.pt, before); assert.match(E.echo, /line too large/i);
});

for (const stage of ['SPC a', '<cmd:avy-goto-char-2> t', 'SPC a t']) {
  test(`switching at ${stage} returns the very next key to its destination`, async () => {
    const a = buffer('avy switched ' + stage, 'dot dot'), w = E.sel;
    const b = Ed.getBufferCreate('avy destination ' + stage), other = Ed.splitWindow(w, 'below');
    b.text = 'destination'; b.pt = 0; b.evilState = 'emacs'; Ed.setWindowBuffer(b, other);
    await keys(stage); Ed.selectWindow(other); await keys('s');
    assert.equal(b.text, 'sdestination'); assert.equal(a.pt, 0); assert.equal(E.avy, null);
  });
}

test('narrowing while labels are up dispatches the next key at the new accessible point', async () => {
  const b = buffer('avy stale bounds', 'dot dot'); ev('(evil-emacs-state)');
  await keys('<cmd:avy-goto-char> t'); assert.deepEqual(positions(), [2, 6]);
  Ed.restrictBuffer(b, 4, 7); await keys('s');
  assert.equal(b.text, 'dot sdot'); assert.equal(E.avy, null);
});

for (const inline of [false, true]) test(`Avy in ${inline ? 'inline' : 'focused'} Python is local to the displayed window with LSP attached`, async () => {
  await Ed.lsp.shutdownAll(); Ed.deleteOtherWindows(E.sel);
  Ed.lsp.define('avy-python', ['python-mode'], [process.execPath, server]);
  const code = 'x = 0; x = 1', text = `outside\r\n> ~~~python\r\n> ${code}\r\n> ~~~\r\n`;
  const source = L.call('find-file', [put(`avy-${inline}.md`, text)]), main = E.sel;
  source.pt = text.indexOf(code); if (!inline) await command('markdown-edit-code-body');
  const b = E.current;
  assert.equal(b === source, inline); await command('eglot');
  const doc = await opened('python'); assert.equal(doc.text, code);
  const before = sent('textDocument/didChange', doc.uri).length;
  const undo = history.nodes(source).length;
  E.sel.lastLine = b.rope.newlines() + 1; ev('(evil-normal-state)'); source.readOnly = true;
  await keys('SPC a x s'); assert.equal(b.pt, b.text.lastIndexOf('x'), E.echo);
  assert.equal(E.pulse?.b, b); assert.equal(source.text, text);
  assert.equal(history.nodes(source).length, undo);
  assert.equal(sent('textDocument/didChange', doc.uri).length, before);
  // Leave the fence while the label reader is paused. The next letter belongs
  // to the prose, even inline where the selected window and buffer stay the same.
  source.readOnly = false; ev('(evil-emacs-state)');
  await keys('<cmd:avy-goto-char> x'); assert.equal(positions().length, 2);
  if (!inline) Ed.selectWindow(main);
  source.pt = 0; ev('(evil-emacs-state)'); await keys('s');
  assert.equal(source.text, 's' + text); assert.equal(E.avy, null);
});
