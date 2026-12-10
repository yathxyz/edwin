import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, keys, eval: ev } = await startEdwin({ mode, workers: false });

const invoke = async (command: string) => {
  Ed.feedKey(`<cmd:${command}>`);
  await Ed.whenIdle();
};

test('incremental search keeps its key stack, stays narrowed and does not edit a read-only buffer', async () => {
  const b = E.current;
  b.text = 'hit before\ninside hit here hit\nhit after\n';
  const start = b.text.indexOf('inside'), end = b.text.indexOf('\nhit after');
  const snapshot = b.text, ver = b.ver;
  Ed.deleteOtherWindows(E.sel);
  const sibling = Ed.splitWindow(E.sel, 'below');
  sibling.pt = end - 1;
  b.pt = start;
  ev(`(narrow-to-region ${start + 1} ${end + 1})`);
  b.readOnly = true;
  ev('(evil-emacs-state)');
  try {
    await keys('C-s h i t');
    const first = snapshot.indexOf('hit', start);
    assert.equal(b.pt, first + 3);
    await keys('C-s');
    assert.equal(b.pt, end);
    await keys('C-s');
    assert.equal(E.isearch.failing, true, 'the suffix beyond the restriction cannot match');
    await keys('C-g');
    assert.equal(E.isearch.failing, false, 'first quit rewinds the failing repeat');
    await keys('DEL');
    assert.equal(b.pt, first + 3);
    await keys('C-g');
    assert.equal(b.pt, start);
    assert.equal(E.isearch, null);
    assert.equal(sibling.pt, end - 1);
    assert.equal(b.text, snapshot);
    assert.equal(b.ver, ver, 'no change or undo group is published');
  } finally {
    b.readOnly = false;
    ev('(widen)');
    Ed.deleteOtherWindows(E.sel);
  }
});

for (const excerpt of [false, true]) test(`incremental search cannot exit its ${excerpt ? 'excerpt' : 'inline'} fence`, async () => {
  const b = Ed.getBufferCreate(`search-${excerpt}.md`);
  Ed.setWindowBuffer(b, E.sel);
  b.text = 'hit before\n\n  ~~~scheme\n  (inside hit)\n  ~~~\n\nhit after\n';
  const source = b.text;
  b.pt = source.indexOf('inside');
  L.call('markdown-mode', []);
  if (excerpt) await invoke('markdown-edit-code-body');
  const view = E.current;
  assert.equal(!!view.excerpt, excerpt);
  const first = view.text.indexOf('inside'), hit = view.text.indexOf('hit', first);
  view.pt = first;
  ev('(evil-emacs-state)');
  await invoke('isearch-forward');
  await keys('h i t');
  assert.equal(E.isearch.match[0], excerpt ? hit : '(inside '.length);
  await keys('C-s');
  assert.ok(E.isearch.failing, 'prose occurrence is not found');
  await keys('C-s');
  assert.ok(E.isearch.wrapped, 'repeat wraps within the code body');
  assert.equal(E.isearch.failing, false);
  await keys('RET');
  assert.equal(view.pt, hit + 3);
  assert.equal(b.text, source);
  assert.equal(E.isearch, null);
});

test('a replaced inline window cancels and clears the suspended search display', async () => {
  const source = Ed.getBufferCreate('miss-reused.md');
  Ed.setWindowBuffer(source, E.sel);
  source.text = '~~~scheme\n(target)\n~~~\n';
  source.pt = source.text.indexOf('target');
  L.call('markdown-mode', []);
  await invoke('isearch-forward');
  await keys('t');
  assert.ok(E.isearch);
  const replacement = Ed.getBufferCreate('replacement');
  replacement.text = 'untouched';
  replacement.pt = 4;
  Ed.setWindowBuffer(replacement, E.sel);
  await keys('RET');
  assert.equal(E.current, replacement);
  assert.equal(replacement.pt, 4);
  assert.equal(E.isearch, null);
});
