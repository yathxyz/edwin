import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed: { keys }, Ed, E, ev } = await excerptFixture();
Ed.makeFrame(null, { backend: { size: () => ({ cols: 40, rows: 8 }), draw() {} } });
afterEach(async () => { if (E.avy || E.mini || E.prompt != null) await keys('C-g'); });
let id = 0;
function buffer(text: string) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`pending-keys-${++id}`);
  Ed.setWindowBuffer(b); b.text = text; b.pt = 0;
  ev('(evil-normal-state)');
  Ed.render();
  return b;
}

for (const prefix of ['f', 'd', 'd f']) test(`${prefix}: a moved point leaves x for Normal state`, async () => {
  const b = buffer('a x\nb x');
  await keys(prefix); ev('(goto-char 5)'); await keys('x');
  assert.equal(b.text, 'a x\n x', E.echo);
  assert.equal(b.pt, 4);
});

test('editing without moving point invalidates a nested find', async () => {
  const b = buffer('a x');
  await keys('d f'); ev('(save-excursion (goto-char (point-max)) (insert "!"))'); await keys('x');
  assert.equal(b.text, ' x!', E.echo);
});

test('a nested search minibuffer cannot drop its operator’s origin', async () => {
  const b = buffer('a target\nb target');
  await keys('d / t');
  assert.ok(E.mini, E.echo);
  b.pt = b.text.indexOf('b');
  await keys('x');
  assert.equal(E.mini, null);
  assert.equal(b.text, 'a target\n target', E.echo);
});

for (const prefix of ['f', 'd f', 'SPC a', 'SPC a t']) test(`${prefix}: a mode switch gives the next key to Insert state`, async () => {
  const b = buffer('a t t');
  await keys(prefix);
  if (prefix === 'SPC a t') assert.ok(E.avy, E.echo);
  ev('(evil-insert-state)'); await keys('x');
  assert.equal(b.text, 'xa t t', E.echo);
  await keys('ESC');
});

for (const prefix of ['f', 'd', 'SPC a t']) test(`${prefix}: switching major modes and back cancels the read`, async () => {
  const b = buffer('a t t x');
  await keys(prefix);
  if (prefix === 'SPC a t') assert.ok(E.avy, E.echo);
  ev('(text-mode) (fundamental-mode)'); await keys('x');
  assert.equal(b.text, ' t t x', E.echo);
});

test('changing state and back clears displayed labels without another key', async () => {
  const b = buffer('a t t');
  await keys('SPC a t'); assert.ok(E.avy, E.echo);
  ev('(evil-insert-state) (evil-normal-state)');
  await setImmediate();
  assert.equal(E.avy, null);
  await keys('x'); assert.equal(b.text, ' t t', E.echo);
});

test('an exhausted find in @a cannot consume a queued physical x', async () => {
  const b = buffer('a x'); ev('(evil-set-register #\\a "f")');
  await keys('@ a x');
  assert.equal(b.text, ' x', E.echo);
});

test('an unfinished nested @ register cannot borrow an outer register’s motion key', async () => {
  const b = buffer('a x b');
  ev('(evil-set-register #\\a "@bx") (evil-set-register #\\b "df")');
  await keys('@ a x');
  assert.equal(b.text, ' x b', E.echo);
});

test('a counted macro cannot borrow its next iteration as a find argument', async () => {
  const b = buffer('a f z'); ev('(evil-set-register #\\a "f")');
  await keys('2 @ a x');
  assert.equal(b.text, ' f z', E.echo);
});

test('a recorded find within a delete supplies all its keys on replay', async () => {
  const b = buffer('a x b x c');
  await keys('q a d f x q @ a');
  assert.equal(b.text, ' c', E.echo);
});

test('a recorded Avy label plays back without stealing the following command', async () => {
  const b = buffer('a t t');
  await keys('q a SPC a t s q'); assert.equal(b.pt, 4, E.echo);
  ev('(goto-char 1)'); await keys('@ a x');
  assert.equal(b.text, 'a t ', E.echo);
});

test('an Avy macro recorded without a label cannot use a live key for a new label', async () => {
  const b = buffer('a t');
  await keys('q a SPC a t q'); assert.equal(b.pt, 2, E.echo);
  b.text = 'a t t'; ev('(goto-char 1)'); Ed.render(); await keys('@ a x');
  assert.equal(b.text, ' t t', E.echo);
  assert.equal(E.avy, null);
});
