import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, files } = await excerptFixture({ checkedFiles: true });
const original = 'visible\n';
const disk = (b: Edwin) => readFileSync(b.file, 'utf8');
function dirty(name: string) {
  const file = files.resolve(name);
  writeFileSync(file, original);
  const b = L.call('find-file', [file]);
  b.pt = b.rope.length; Ed.insertText(b, `${name} hidden\n`);
  return b;
}
function showList(...sources: Edwin[]) {
  const view = L.call('compose-excerpts', [`*${sources[0].name} excerpts*`, L.list(...sources.flatMap(b => [[b, 1, 8], '\n']))]);
  Ed.setWindowBuffer(view); ev('(excerpt-list-mode) (evil-normal-state)'); view.pt = 0;
  return view;
}
function otherPane(buffer: Edwin) {
  const origin = E.sel;
  ev('(split-window-right)');
  const other = Ed.windowList().find((w: Edwin) => w !== origin);
  Ed.setWindowBuffer(buffer, other);
  return other;
}
afterEach(async () => {
  if (E.prompt != null || E.mini) await ed.keys('C-g');
  Ed.deleteOtherWindows(E.sel);
});

test('a key read at the primary cursor cannot answer a save confirmation at the other cursor', async () => {
  const b = dirty('cursor-answer'); showList(b);
  ev(`(add-cursor 3)
      (define-command (pick-or-save-at-caret) (interactive)
        (if (= (point) 1) (read-editor-key "Pick a character: ") (call-with-editor-io save-buffer)))
      (set-command-cooperative! 'pick-or-save-at-caret)`);
  await command('pick-or-save-at-caret');
  assert.match(E.prompt, /Pick a character/);
  await ed.keys('!');
  assert.equal(disk(b), original);
  assert.match(E.echo, /confirmation requires fresh input/i);
  await ed.keys('C-x C-s'); assert.match(E.prompt, /Save whole source/);
  await ed.keys('!'); assert.equal(disk(b), b.text);
});

test('a recorded whole-file approval is not consent when the macro is replayed', async () => {
  const first = dirty('recorded-consent'); showList(first);
  await ed.keys('q a C-x C-s'); assert.match(E.prompt, /recorded-consent/);
  await ed.keys('! q'); assert.equal(disk(first), first.text);

  const next = dirty('not-recorded'); showList(next);
  await ed.keys('@ a');
  assert.equal(disk(next), original);
  assert.match(E.echo, /confirmation requires fresh input/i);
});

test('a macro ending at the save prompt leaves the following physical ! for editing', async () => {
  const b = dirty('macro-end'); showList(b); ev('(evil-emacs-state)');
  const before = b.text;
  Ed.replayMacro(['C-x', 'C-s'], 1);
  await ed.keys('!');
  assert.equal(disk(b), original);
  assert.equal(b.text, '!' + before, E.echo);
});

for (const changed of ['window', 'state', 'start']) {
  test(`a pending find whose ${changed} changes releases the destination's save command`, async () => {
    const a = dirty(`find-${changed}-a`), b = dirty(`find-${changed}-b`);
    const destination = changed === 'window' ? showList(b) : null;
    const view = showList(a, b), other = destination && otherPane(destination);
    await ed.keys('f'); assert.notEqual(E.prompt, null, E.echo);
    if (other) Ed.selectWindow(other);
    else if (changed === 'state') ev('(evil-emacs-state)');
    else view.pt = view.text.lastIndexOf('visible') + 1;
    await command('save-source-at-point');
    assert.deepEqual([disk(a), disk(b)], changed === 'state' ? [a.text, original] : [original, b.text], E.echo);
  });
}

test('a queued macro save stays bound to the window where playback began', async () => {
  const a = dirty('macro-from'), b = dirty('macro-to');
  Ed.setWindowBuffer(a); const other = otherPane(b);
  Ed.replayMacro(['<cmd:save-buffer>'], 1);
  Ed.selectWindow(other); await Ed.whenIdle();
  assert.deepEqual([disk(a), disk(b)], [original, original]);
  Ed.replayMacro(['<cmd:save-buffer>'], 1); await Ed.whenIdle();
  assert.deepEqual([disk(a), disk(b)], [original, b.text]);
});

test('dropping a repeated macro from the confirmation frame leaves the new frame’s save chord intact', async () => {
  const a = dirty('frame-from'), b = dirty('frame-to'), view = showList(a);
  const backend = { size: () => ({ cols: 80, rows: 24 }), draw() {} };
  const owner = Ed.makeFrame(null, { backend, buffer: view }), other = Ed.makeFrame(null, { backend, buffer: b });
  try {
    Ed.selectFrame(owner); await ed.keys('C-x C-s'); assert.match(owner.prompt, /frame-from/);
    Ed.replayMacro(['!'], 3);
    Ed.selectFrame(other); await ed.keys('C-x C-s');
    assert.deepEqual([disk(a), disk(b)], [original, original + 'frame-to hidden\n']);
    assert.equal(owner.prompt, null);
  } finally { other.destroy(); owner.destroy(); }
});
