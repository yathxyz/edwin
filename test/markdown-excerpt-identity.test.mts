import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, paste, openNote } = await excerptFixture();
const plain = '~~~js\nx\n~~~\n';
const strict = '^~~~';
const indented = ' ' + plain;
const setFence = (pattern: string) => ev(`(setq-local notes-fence-regexp ${JSON.stringify(pattern)})`);

for (const [label, text, removedStart, removedEnd] of [
  ['opener', ' ~~~js\n~~~js\nx\n~~~\n', 1, 7],
  ['closer', '~~~js\nx\n ~~~\n~~~\n', 9, 13],
] as const) test(`a fence view cannot follow an identical ${label} after deletion of the original token`, async () => {
  const { source, main, view, pane } = await openNote(text, text.indexOf('x'));
  Ed.selectWindow(main);
  ev(`(delete-region ${removedStart + 1} ${removedEnd + 1})`);
  const remaining = text.slice(0, removedStart) + text.slice(removedEnd);
  assert.equal(source.text, remaining);
  Ed.selectWindow(pane);
  await paste('stale');
  assert.equal(source.text, remaining, 'the old view must not write through the replacement delimiter');
  assert.equal(view.text, '');
});

for (const token of ['opener', 'closer']) test(`deleting and retyping part of the ${token} in one batch retires the view`, async () => {
  const { source, view } = await openNote(plain, plain.indexOf('x'));
  const at = (token === 'opener' ? 0 : plain.lastIndexOf('~~~')) + 1;
  // The parsed bounds and every byte are identical at the end of the batch.
  Ed.applyOps(source, [[at, '~', ''], [at, '', '~']]);
  assert.equal(source.text, plain);
  await paste('stale');
  assert.equal(source.text, plain);
  assert.equal(view.text, '');
});

test('moving intact delimiter tokens by editing their harmless prefixes keeps the view writable', async () => {
  const text = 'prose\n ~~~~js\nx\n  ~~~~\n';
  const { source, main, view, pane } = await openNote(text, text.indexOf('x'));
  Ed.selectWindow(main);
  const open = text.indexOf(' ~~~~'), close = text.lastIndexOf('  ~~~~');
  Ed.applyOps(source, [[0, 0, 'lead\n'], [open + 5, ' ', '\n  '], [close + 7, '  ', ' ']]);
  assert.equal(source.text, 'lead\nprose\n\n  ~~~~js\nx\n ~~~~\n');
  Ed.selectWindow(pane);
  view.pt = 0;
  await paste('live');
  assert.equal(view.text, 'livex');
  assert.equal(source.text, 'lead\nprose\n\n  ~~~~js\nlivex\n ~~~~\n');
});

test('live fence queries and staged edits use source-local fence grammar, not the view grammar', async () => {
  const { source, main, view } = await openNote(indented, indented.indexOf('x'));
  Ed.selectWindow(main);
  setFence('^ +~~~|^~~~');
  source.pt = indented.indexOf('x');
  await command('markdown-edit-code-body');
  const owned = E.current;
  assert.notEqual(owned, view);
  assert.equal(owned.text, 'x');
  setFence(strict);
  assert.equal(Ed.hooks.fenceBody(source, indented.indexOf('x'))?.lang, 'js', 'live query must keep the owner parse while the view is current');
  Ed.applyOps(source, [[0, 0, 'lead\n']]);
  assert.equal(owned.text, 'x', 'an owner edit while the view is current must use the owner cache');
  owned.pt = 0;
  await paste('live');
  assert.equal(owned.text, 'livex', 'the staged body must be parsed using the same owner grammar');
  assert.equal(source.text, 'lead\n' + indented.replace('x', 'livex'));
});

for (const [label, text] of [['backtick', '```js\nx\n```\n'], ['indented tilde', indented]] as const) test(`a source-local ^~~~ policy retires the original ${label} fence view`, async () => {
  const { source, main, view, pane } = await openNote(text, text.indexOf('x'));
  Ed.selectWindow(main);
  setFence(strict);
  Ed.selectWindow(pane);
  await ed.type('s');
  assert.equal(Ed.hooks.fenceBody(source, text.indexOf('x')), null, 'the source grammar must not be masked by view defaults');
  assert.equal(source.text, text);
  assert.equal(view.text, '');
});

test('a source-local fence grammar can match the CR on a CRLF delimiter line', async () => {
  const text = plain.replaceAll('\n', '\r\n');
  const { source, main, view } = await openNote(text, text.indexOf('x'));
  Ed.selectWindow(main);
  setFence('^~~~[^\\r]*\\r$');
  source.pt = text.indexOf('x');
  await command('markdown-edit-code-body');
  assert.ok(E.current !== source && E.current !== view, E.echo);
  await paste('live');
  assert.equal(source.text, text.replace('x', 'livex'));
});

test('changing source fence grammar and changing it back before any query cannot revive a view', async () => {
  const { source, main, view, pane } = await openNote(indented, indented.indexOf('x'));
  Ed.selectWindow(main);
  ev(`(let ((original notes-fence-regexp)) (setq-local notes-fence-regexp ${JSON.stringify(strict)}) (setq-local notes-fence-regexp original))`);
  Ed.selectWindow(pane);
  await paste('stale');
  assert.equal(source.text, indented);
  assert.equal(view.text, '');
});

for (const [label, change] of [
  ['ordinary assignment to a local value', `(setq-local notes-fence-regexp original) (set! notes-fence-regexp ${JSON.stringify(strict)}) (set! notes-fence-regexp original)`],
  ['assignment to the inherited default', `(set-default 'notes-fence-regexp ${JSON.stringify(strict)}) (set-default 'notes-fence-regexp original)`],
] as const) test(`${label} retires the view even when the original pattern is restored before access`, async () => {
  const { source, main, view, pane } = await openNote(indented, indented.indexOf('x'));
  Ed.selectWindow(main);
  ev(`(let ((original notes-fence-regexp)) ${change})`);
  Ed.selectWindow(pane);
  await paste('stale');
  assert.equal(source.text, indented);
  assert.equal(view.text, '');
});

test('a local grammar masks default changes, but temporarily dropping it retires the view', async () => {
  const { source, main, view, pane } = await openNote(indented, indented.indexOf('x'));
  Ed.selectWindow(main);
  ev('(setq-local notes-fence-regexp notes-fence-regexp)');
  ev(`(define excerpt-original-fence (default-value 'notes-fence-regexp))
      (set-default 'notes-fence-regexp ${JSON.stringify(strict)})`);
  try {
    Ed.selectWindow(pane);
    await paste('live');
    const expected = indented.replace('x', 'livex');
    assert.equal(source.text, expected);
    Ed.selectWindow(main);
    ev(`(let ((original notes-fence-regexp))
          (kill-local-variable 'notes-fence-regexp)
          (setq-local notes-fence-regexp original))`);
    Ed.selectWindow(pane);
    await paste('stale');
    assert.equal(source.text, expected);
    assert.equal(view.text, '');
  } finally {
    ev(`(set-default 'notes-fence-regexp excerpt-original-fence)`);
  }
});
