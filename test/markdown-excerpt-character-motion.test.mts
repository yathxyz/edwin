import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed: { keys }, Ed, E, ev, groups, openNote } = await excerptFixture();
let id = 0;
function text(s: string) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`character-motion-${++id}`);
  Ed.setWindowBuffer(b); b.text = s; b.pt = 0;
  ev('(evil-emacs-state)');
  return b;
}

test('character motion traverses joined emoji, combining marks and CRLF as whole units', async () => {
  const items = ['👩‍💻', 'e\u0301', '\r\n', 'x'], s = items.join('');
  const b = text(s); ev('(set-buffer-read-only! #t)');
  const undo = groups(b);
  await keys('C-u 3 C-f');
  assert.equal(b.pt, s.length - 1, E.echo);
  await keys('C-b');
  assert.equal(b.pt, items[0].length + items[1].length);
  await keys('C-u 2 C-b');
  assert.equal(b.pt, 0);
  assert.equal(groups(b), undo); assert.equal(b.text, s);
});

test('line motions stop at the accessible gaps and do not move a sibling window', async () => {
  const b = text('left x\r\nright tail\r\n'), first = E.sel;
  ev('(split-window-right)');
  const sibling = Ed.windowList().find((w: { buffer: unknown }) => w !== first);
  sibling.pt = 8; // Beginning of the second physical row, in the same buffer.
  ev('(narrow-to-region 3 14) (goto-char 5)');
  await keys('C-a'); assert.equal(b.pt, 2, E.echo);
  ev('(beginning-of-line)'); assert.equal(b.pt, 2, 'direct line motion also respects narrowing');
  await keys('C-e'); assert.equal(b.pt, 6, 'content end is before CRLF');
  await keys('C-u 2 C-e'); assert.equal(b.pt, 13, 'the second row is clipped by narrowing');
  assert.equal(sibling.pt, 8);
});

test('a count beyond a narrowed character range reaches only its accessible end', async () => {
  const b = text('L😀aR'); ev('(narrow-to-region 2 5) (goto-char 2)');
  await keys('C-u 3 C-f');
  assert.equal(b.pt, 4); assert.match(E.echo, /End of buffer/i);
  await keys('C-u 3 C-b');
  assert.equal(b.pt, 1); assert.match(E.echo, /Beginning of buffer/i);
});

test('f and F cannot take a match hidden by narrowing', async () => {
  const b = text('x aa xx'); ev('(evil-normal-state) (narrow-to-region 3 6) (goto-char 4)');
  for (const k of ['f x', 'F x']) {
    await keys(k);
    assert.equal(b.pt, 3, E.echo);
    assert.match(E.echo, /Search failed/i);
  }
});

test('a pending find leaves the next key for the newly selected window', async () => {
  const b = text('a x x'), first = E.sel;
  const target = Ed.getBufferCreate('find-target');
  target.text = 'yes'; target.pt = 0;
  ev('(evil-normal-state) (split-window-right)');
  const sibling = Ed.windowList().find((w: { buffer: unknown }) => w !== first);
  Ed.setWindowBuffer(target, sibling);
  await keys('f');
  Ed.selectWindow(sibling); ev('(evil-normal-state)');
  await keys('x');
  assert.equal(b.pt, 0); assert.equal(b.text, 'a x x');
  assert.equal(target.text, 'es', E.echo);
});

test('till-backward moves to the gap after a whole supplementary match', async () => {
  const b = text('😀abx'); ev('(evil-normal-state) (goto-char 5)');
  ev('(evil-find-char-to-backward 1 (integer->char #x1f600))');
  assert.equal(b.pt, 2);
});

test('counted find, repeated till and reverse on an ordinary line', async () => {
  const b = text('a-b-b-b-c'); ev('(evil-normal-state)');
  await keys('2 t b'); assert.equal(b.pt, 3, E.echo);
  await keys(';'); assert.equal(b.pt, 5, E.echo);
  await keys(','); assert.equal(b.pt, 3, E.echo);
  await keys('F a'); assert.equal(b.pt, 0, E.echo);
});

for (const inline of [false, true]) test(`character motion preserves quoted CRLF bytes (${inline ? 'inline' : 'focused'})`, async () => {
  const prefix = '> ```scheme\r\n', body = '> 😀 x\r\n> bar\r\n', suffix = '> ```\r\n';
  const { source, main, view } = await openNote(prefix + body + suffix, prefix.length + 2);
  if (inline) { Ed.selectWindow(main); source.pt = prefix.length + 2; ev('(evil-emacs-state)'); }
  else view.pt = 0;
  const b = inline ? source : view, start = b.pt, undo = groups(source);
  await keys('C-f'); assert.equal(b.pt, start + 2, E.echo);
  await keys('C-e'); assert.equal(b.pt, start + '😀 x'.length, E.echo);
  assert.equal(source.text, prefix + body + suffix);
  assert.equal(groups(source), undo);
});
