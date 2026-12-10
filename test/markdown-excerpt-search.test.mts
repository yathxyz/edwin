import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, keys, type, eval: ev } = await startEdwin({ mode, workers: false });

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

test('query-replace plans before writing, honors narrowing/read-only and undoes in one step', async () => {
  const b = Ed.getBufferCreate('query-plan');
  Ed.setWindowBuffer(b, E.sel);
  Ed.deleteOtherWindows(E.sel);
  b.text = 'hit before\nhit hit hit\nhit after\n';
  const old = b.text, lo = old.indexOf('\nhit') + 1, high = old.indexOf('\nhit after');
  const sibling = Ed.splitWindow(E.sel, 'below');
  b.pt = lo; sibling.pt = high;
  Ed.clearUndo(b);
  ev(`(evil-emacs-state) (narrow-to-region ${lo + 1} ${high + 1})`);
  b.readOnly = true;
  await invoke('query-replace');
  assert.match(E.echo, /read.only/i);
  assert.equal(E.mini, null);
  assert.equal(b.text, old);
  b.readOnly = false;
  const start = () => keys('<cmd:query-replace> h i t RET n e w RET');
  await start();
  await keys('y C-g');
  assert.equal(b.text, old, 'cancellation discarded the accepted but unapplied match');
  assert.equal(b.pt, lo);
  assert.equal(sibling.pt, high);
  await start();
  await keys('y n .');
  assert.equal(b.text, 'hit before\nnew hit new\nhit after\n', E.echo);
  assert.equal(sibling.pt, high);
  await invoke('undo');
  assert.equal(b.text, old, 'one undo restores both accepted replacements');
  ev('(widen)');
});

for (const excerpt of [false, true]) test(`Ex confirm uses only the ${excerpt ? 'excerpt' : 'inline'} fence range`, async () => {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`ex-${excerpt}.md`);
  Ed.setWindowBuffer(b, E.sel);
  b.text = 'hit before\n\n  ~~~scheme\n  (hit hit hit)\n  ~~~\n\nhit after\n';
  const old = b.text;
  b.pt = b.text.indexOf('(hit') + 1;
  L.call('markdown-mode', []);
  if (excerpt) await invoke('markdown-edit-code-body');
  ev('(evil-normal-state)');
  await keys(': % s / h i t / n e w / g c RET');
  assert.match(E.prompt, /Replace/);
  await keys('n y a');
  assert.equal(b.text, old.replace('(hit hit hit)', '(hit new new)'), E.echo);
  await keys('u');
  assert.equal(b.text, old, 'one undo on either fence surface');
});

test('Ex count-only and backreferences preserve the flag and capture semantics', async () => {
  const b = Ed.getBufferCreate('ex-flags');
  Ed.setWindowBuffer(b, E.sel);
  b.text = 'one one\ntwo one\n';
  b.pt = 0;
  ev('(evil-normal-state)');
  b.readOnly = true;
  await type(':%s/one/new/gn\n');
  assert.match(E.echo, /3 matches on 2 lines/);
  assert.equal(b.text, 'one one\ntwo one\n');
  await type(':%s/one/new/g\n');
  assert.match(E.echo, /read.only/i);
  b.readOnly = false;
  await type(':%s/\\(o\\)ne/\\u\\1K/\n');
  assert.equal(b.text, 'OK one\ntwo OK\n', E.echo);
});

test('Vim motions wrap, retain preview history and paint only the owning read-only window', async () => {
  const b = Ed.getBufferCreate('vim-search');
  Ed.setWindowBuffer(b, E.sel);
  Ed.deleteOtherWindows(E.sel);
  b.text = 'target outside\ntarget targets target\ntarget outside\n';
  const text = b.text, lo = text.indexOf('\ntarget') + 1, high = text.lastIndexOf('\n', text.length - 2);
  const w = E.sel, sibling = Ed.splitWindow(w, 'below'), ver = b.ver;
  const last = text.lastIndexOf('target', high);
  sibling.pt = lo; b.pt = lo; b.readOnly = true;
  ev(`(evil-normal-state) (narrow-to-region ${lo + 1} ${high + 1})`);
  const flags = (window: unknown) => Ed.renderBuffer(b, Ed.windowState(window).opts).map((row: { html: string }) => row.html).join('');
  await keys('*');
  assert.equal(b.pt, last, E.echo);
  assert.match(flags(w), /class="[^"]*\bim\b/);
  assert.doesNotMatch(flags(sibling), /class="[^"]*\b(?:lz|im)\b/);
  await keys('/ t a r g e t');
  assert.match(flags(w), /class="[^"]*\bim\b/);
  await keys('C-g');
  assert.equal(b.pt, last);
  assert.match(flags(w), /class="[^"]*\bim\b/, 'cancelling the preview preserves the accepted match');
  await keys('n');
  assert.equal(b.pt, lo);
  await keys('N');
  assert.equal(b.pt, last);
  await keys('#');
  assert.equal(b.pt, lo);
  await type(':noh\n');
  assert.doesNotMatch(flags(w), /class="[^"]*\b(?:lz|im)\b/);
  assert.equal(sibling.pt, lo);
  assert.equal(b.ver, ver);
  b.readOnly = false;
  ev('(widen)');
});

test('occur deduplicates visible lines and rejects a row from an edited buffer', async () => {
  const b = Ed.getBufferCreate('occur-report');
  Ed.setWindowBuffer(b, E.sel);
  Ed.deleteOtherWindows(E.sel);
  b.text = 'hit before\nrow hit hit\nlast hit\nhit after\n';
  const text = b.text, lo = text.indexOf('row'), hi = text.lastIndexOf('hit after') - 1;
  const w = E.sel, sibling = Ed.splitWindow(w, 'below'), ver = b.ver;
  sibling.pt = lo; b.pt = lo; b.readOnly = true;
  ev(`(evil-emacs-state) (narrow-to-region ${lo + 1} ${hi + 1})`);
  const enter = () => keys('<cmd:occur> h i t RET');
  await enter();
  assert.deepEqual(Ed.miniCandidates(), ['2: row hit hit', '3: last hit'], E.echo);
  await keys('C-n RET');
  assert.equal(b.pt, text.indexOf('hit', text.indexOf('last')));
  assert.equal(b.ver, ver);
  assert.equal(sibling.pt, lo);
  await keys('<cmd:highlight-all> h i t RET');
  assert.equal(Ed.windowState(w).opts.search.spans.length, 3);
  assert.equal(Ed.windowState(sibling).opts.search, undefined);
  await keys('<cmd:highlight-all> RET');
  assert.equal(Ed.windowState(w).opts.search, undefined, 'empty input clears only this window');
  b.readOnly = false;
  await enter();
  Ed.editText(b, lo + 1, 0, '-');
  const after = b.pt;
  await keys('RET');
  assert.match(E.echo, /Occur source changed/);
  assert.equal(b.pt, after, 'a stale row did not move point');
  ev('(widen)');
});

test('incremental search reads from and moves only the primary caret', async () => {
  const b = Ed.getBufferCreate('multi-search');
  Ed.setWindowBuffer(b, E.sel);
  b.text = 'one target\nnext target\n';
  b.pt = 0;
  ev('(evil-emacs-state) (add-cursor 12)');
  await keys('C-s t a r g e t RET');
  assert.deepEqual(L.arr(ev('(cursors)')).map((cursor: unknown) => L.arr(cursor)[0]), [11, 12]);
  await keys('C-g');
});
