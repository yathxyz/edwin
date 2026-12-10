import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin, type Edwin } from './headless.mts';

const ed = await startEdwin();
const { Ed, E, L } = ed;
const pool = (globalThis as typeof globalThis & { EdPool: Edwin }).EdPool;
const call = (name: string, ...args: unknown[]) => L.call(name, args);
const setText = (text: string) => { E.current.text = text; E.current.pt = 0; };
const open = (source: string, syntax: string, casing = 'sensitive', start = 1, dir = 1) =>
  call('search-open', call('search-compile', source, L.intern(syntax), L.intern(casing)), 1, E.current.rope.length + 1, start, dir);
const regexpNext = (iter: unknown, ms: number) => Ed.callWithEditorIO(L.intern('search-next'), [iter, 8, ms]);

for (const mode of ['direct', 'gen']) test(`typed matches, UTF-16 gaps and captures (${mode})`, () => {
  L.S.setMode(mode);
  setText('😀b ab');
  const [, rows] = ed.eval(`(search-next (search-open (search-compile "\\\\(a\\\\)?b" 'emacs 'sensitive)
    (point-min) (point-max) (point-min) 1) 8 1000)`);
  assert.deepEqual(rows, [[3, 4, ['b', false]], [5, 7, ['ab', 'a']]]);
  const [, empty] = call('search-next', open('', 'literal'), 8, 1000);
  assert.deepEqual(empty.map((row: number[]) => row[0]), [1, 3, 4, 5, 6, 7]);
  const [, reversed] = call('search-next', open('', 'literal', 'sensitive', 7, -1), 8, 1000);
  assert.deepEqual(reversed.map((row: number[]) => row[0]), [7, 6, 5, 4, 3, 1]);
  assert.throws(() => open('[[:invalid', 'emacs'), { kind: 'invalid-regexp' });
});

for (const mode of ['direct', 'gen']) test(`source batches return composable UTF-16 ranges and reject stale continuations (${mode})`, () => {
  L.S.setMode(mode);
  const original = E.current;
  const source = Ed.getBufferCreate(`source scan ${mode}`);
  source.text = '😀hit hit hit';
  const pattern = call('search-compile', 'hit', L.intern('literal'), L.intern('sensitive'));
  const iter = call('search-open', pattern, 1, source.rope.length + 1, 1, 1, source);
  const [more, rows, live, token, cursor] = call('search-next', iter, 1, 1000);
  assert.equal(more.name, 'more');
  assert.deepEqual(rows, [[3, 6, ['hit']]]);
  assert.equal(live, source);
  assert.equal(cursor, iter);
  const view = call('compose-excerpts', `search hits ${mode}`, L.list([live, rows[0][0], rows[0][1], token]));
  Ed.setWindowBuffer(view);
  assert.equal(view.text, 'hit');
  const [, next, same, revision, resume] = call('search-next', cursor, 1, 1000);
  assert.deepEqual(next, [[7, 10, ['hit']]]);
  assert.equal(same, source);
  assert.equal(revision, token);
  assert.equal(resume, cursor);
  const [, last, , , end] = call('search-next', resume, 2, 1000);
  assert.deepEqual(last, [[11, 14, ['hit']]]);
  assert.equal(end, false);
  assert.throws(() => call('search-open', pattern, 1, 4, 1, 1, view), { kind: 'wrong-type-argument' });
  assert.throws(() => call('search-open', pattern, 1.5, 4, 1, 1, source), { kind: 'args-out-of-range' });
  const stale = call('search-open', pattern, 1, 14, 1, 1, source);
  Ed.editText(source, 0, 0, '!');
  assert.throws(() => call('search-next', stale, 1, 1000), { kind: 'search-stale' });
  assert.throws(() => call('compose-excerpts', 'old search hits', L.list([same, 7, 10, revision])), /revision|changed/i);
  Ed.setWindowBuffer(original);
});

test('literal batches resume across rope windows and retain Vim case flags', () => {
  const gap = 262145;
  setText('x'.repeat(gap) + 'ſ.a');
  Ed.editText(E.current, 0, 1, 'y');
  const iter = open('s\\.a\\c', 'vim', 'sensitive');
  const [status, rows] = call('search-next', iter, 2, 1000);
  assert.equal(status.name, 'more');
  assert.deepEqual(rows, []);
  assert.deepEqual(call('search-next', iter, 2, 1000)[1], [[gap + 1, gap + 4, ['ſ.a']]]);
  assert.deepEqual(call('search-next', open('s\\.a\\C', 'vim', 'insensitive', gap - 1), 2, 1000)[1], []);
  assert.equal(E.current.rope.flat, null);
});

test('a fixed word match crosses rope chunks but not adjacent words', () => {
  const gap = (2 << 20) + 2;
  setText('One ones ' + ' '.repeat(gap) + 'ſ kelvinK one ones');
  const at = E.current.text.lastIndexOf(' one ones') + 1;
  const iter = open('\\<one\\>', 'vim', 'smart', at - 1);
  assert.deepEqual(call('search-next', iter, 8, 1000)[1], [[at + 1, at + 4, ['one']]]);
  const last = open('\\<s\\>', 'vim', 'smart', at, -1);
  assert.deepEqual(call('search-next', last, 1, 1000)[1], [[10 + gap, 11 + gap, ['ſ']]]);
});

test('narrowing invalidates an iterator even if its window and revision survive', () => {
  setText('x aba y');
  const iter = open('aba', 'literal');
  Ed.restrictBuffer(E.current, 2, 5);
  assert.equal(call('search-valid?', iter), false);
  assert.throws(() => call('search-next', iter, 8, 1000), { kind: 'search-stale' });
  assert.throws(() => open('y', 'literal'), { kind: 'args-out-of-range' });
  const owned = ed.eval("(search-open (search-compile \"aba\" 'literal 'sensitive) (point-min) (point-max) (point-max) -1)");
  assert.deepEqual(call('search-next', owned, 8, 1000)[1], [[3, 6, ['aba']]]);
  Ed.restrictBuffer(E.current);
});

test('a projected iterator addresses the logical rope and cannot follow a window selection round trip', () => {
  const source = E.current, original = E.sel;
  const note = 'hit before\n\n>   ```scheme\n>   x hit\n>   ```\n\nhit after\n';
  setText(note);
  ed.eval('(markdown-mode)');
  const view = Ed.makeFenceExcerpt(source, note.indexOf('x hit'), '*search test excerpt*');
  const other = Ed.splitWindow(original, 'below');
  Ed.setWindowBuffer(view, other);
  Ed.selectWindow(other);
  try {
    const iter = open('hit', 'literal');
    assert.deepEqual(call('search-next', iter, 8, 1000)[1], [[3, 6, ['hit']]]);
    Ed.selectWindow(original);
    Ed.selectWindow(other);
    assert.equal(call('search-valid?', iter), false);
    const projected = open('hit', 'literal');
    Ed.editText(source, 0, 0, 'moved ');
    assert.throws(() => call('search-next', projected, 8, 1000), { kind: 'search-stale' });
  } finally {
    Ed.selectWindow(original);
    Ed.deleteWindow(other);
  }
});

test('worker matches revalidate ownership and cancellation, and enforce a hard deadline', async t => {
  t.after(() => pool.shutdown());
  assert.equal(await pool.ready, true);
  for (const mode of ['direct', 'gen']) {
    L.S.setMode(mode);
    setText('foobar');
    const pat = '\\v(foo)\\zebar';
    const [, matches] = await regexpNext(open(pat, 'vim'), 1000);
    assert.deepEqual(matches, [[1, 4, ['foo', 'foo']]]);
    const stale = open(pat, 'vim');
    const beforeEdit = regexpNext(stale, 1000);
    Ed.editText(E.current, 0, 1, 'g');
    await assert.rejects(beforeEdit, { kind: 'search-stale' });
    const cancelled = open(pat, 'vim');
    const waiting = regexpNext(cancelled, 1000);
    call('search-close!', cancelled);
    call('search-close!', cancelled);
    await assert.rejects(waiting, { kind: 'search-stale' });
  }
  setText('a'.repeat(60) + '!');
  const hard = open('\\v(a+)+b$', 'vim');
  await assert.rejects(regexpNext(hard, 75), { kind: 'search-timeout' });
  assert.equal(call('search-valid?', hard), false);

  pool.shutdown();
  setText('aaaaa!');
  await assert.rejects(regexpNext(open('\\v(a+)+b$', 'vim'), 1000), { kind: 'no-worker' });
  assert.deepEqual((await regexpNext(open('\\v(a+)', 'vim'), 1000))[1], [[1, 6, ['aaaaa', 'aaaaa']]]);
});
