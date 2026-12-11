import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathPicker } from './path-picker-fixture.mts';
import { posix } from 'node:path';

for (const mode of ['direct', 'gen'] as const) test(`directory route hints are scoped to their origin (${mode})`, async () => {
  const { Ed, L } = await pathPicker(mode, ['from-local']);
  const b = Ed.E.current;
  const local = L.call('file-backend', ['/work']);
  Ed.host.files.resolve = posix.normalize;
  Ed.hooks.servedPath = (p: string) => p.startsWith('/notes');
  Ed.sync = { ...Ed.sync, started: true, state: 'online', call: async () => ({
    value: { dir: '/notes', home: '/', entries: [{ name: 'from-daemon', kind: 'file', size: 1, mode: 420, mtime: 1 }] },
  }) };
  const served = L.call('file-backend', ['/notes']);
  const list = async (path: string, from: unknown) => {
    const route = L.call('resolve-directory-route', [b, path, from]);
    const s = L.call('view-stream-open', [b, [L.intern('directory'), route, L.intern('dired'), '']]);
    try { return (await Ed.callWithEditorIO(L.intern('view-stream-next'), [s, 2, 4]))[0][0][0]; }
    finally { L.call('view-stream-close!', [s]); }
  };
  b.file = '/work/example';
  assert.equal(await list('/notes', local), 'from-daemon');
  b.shared = true; b.file = '/notes/example';
  assert.equal(await list('/work', served), 'from-local');
  assert.equal(await list('/notes/../work', served), 'from-local');
  assert.equal(L.call('file-path-beneath?', ['/notes/../work', '/notes']), false);
});

for (const mode of ['direct', 'gen'] as const) test(`paged path choices (${mode})`, async () => {
  const names = Array.from({ length: 130 }, (_, i) => `match-common-${i.toString().padStart(3, '0')}`);
  names.push('match-other', 'z\nraw');
  const { Ed, L, stamps, key, ready, open } = await pathPicker(mode, names);
  await open(); await ready();
  await key('m'); await key('TAB');
  assert.equal(Ed.E.minibuf.text, '/work/match-', 'TAB accounts for matches beyond the first page');
  await key('o'); await key('RET');
  assert.equal(L.get('path-result'), '/work/match-other', 'a result outside the first page is selectable');

  await open(); await key('z'); await ready();
  assert.deepEqual(Array.from(Ed.miniCandidates()), ['z\nraw']);
  assert.equal(Ed.E.mini.opts.label('z\nraw'), 'z\\nraw');
  stamps.set('/work/z\nraw', 12);
  const history = Array.from(Ed.historyFor('path'));
  await key('RET');
  assert.equal(L.get('path-result'), 'stale-view', 'RET cannot select a reused path');
  assert.deepEqual(Array.from(Ed.historyFor('path')), history, 'a refused choice does not enter path history');
  await open(); await key('z'); await key('RET');
  assert.equal(L.get('path-result'), '/work/z\nraw', 'a fresh selection returns the new incarnation with its raw name');

  // The queued RET must not run after C-g, even when its filtered page was already in flight.
  await open();
  L.set('path-result', 'not accepted');
  const v = Ed.viewStreams, next = v.next, entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  v.next = async (s: unknown, n: number, ms: number) => {
    const result = await next(s, n, ms); entered.resolve(); await release.promise; delivered.resolve(); return result;
  };
  try {
    await key('z'); await entered.promise;
    Ed.feedKey('RET', true); await new Promise<void>(r => setImmediate(r));
    assert.equal(Ed.E.mini.action.kind, 'accept');
    await key('C-g'); assert.equal(Ed.E.mini, null);
    release.resolve(); await delivered.promise; await new Promise<void>(r => setImmediate(r));
    assert.equal(Ed.E.mini, null); assert.ok(['not accepted', 'quit'].includes(L.get('path-result')));
  } finally { release.resolve(); v.next = next; }

  const local = L.call('file-backend', [false]), oldRemote = Ed.hooks.remoteFiles;
  Ed.hooks.remoteFiles = { isPath: (p: string | null) => p?.startsWith('/ssh:') ?? false };
  try {
    await assert.rejects(Ed.callWithEditorIO(L.intern('read-directory-path'), ['Pick: ', '/ssh:other:/', local, false]), /does not own/);
    assert.equal(Ed.E.mini, null, 'a mismatched route was refused before opening a prompt');
  } finally { Ed.hooks.remoteFiles = oldRemote; }

  // Host extensions can ask for a file before the picker library is installed.
  L.D('path-hook-read', '', '', () => Ed.hooks.readFileName('Host path: '));
  L.evalText(`(for-each global-unbind! '(picker--path-names picker--path-tab picker--path-annotation))
    (define-command (path-hook-command) (set! path-result (call-with-editor-io path-hook-read)))
    (set-command-cooperative! 'path-hook-command)`);
  await key('<cmd:path-hook-command>'); await key('z'); await key('TAB'); await key('RET');
  assert.equal(L.get('path-result'), '/work/z\nraw');

  const starting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), late = Promise.withResolvers<void>();
  v.next = async (s: unknown, n: number, ms: number) => {
    const result = await next(s, n, ms); starting.resolve(); await finish.promise; late.resolve(); return result;
  };
  try {
    Ed.feedKey('<cmd:path-hook-command>', true); await starting.promise;
    await key('C-g'); finish.resolve(); await late.promise; await new Promise<void>(r => setImmediate(r));
    assert.equal(Ed.E.mini, null, 'a direct host hook must not install a prompt after its Scheme waiter quits');
  } finally { finish.resolve(); v.next = next; }
});

for (const mode of ['direct', 'gen'] as const) test(`path picker policy cannot redirect selection (${mode})`, async t => {
  const { Ed, L, key, ready, open } = await pathPicker(mode, ['alias\nreport', 'alias\\nreport', 'other']);
  const history = () => Array.from(Ed.historyFor('path'));
  L.evalText('(define honest-names picker--path-names)');

  await t.test('another same-frame cursor is neither consumed nor retired', async () => {
    const route = L.call('resolve-directory-route', [false, '/work']);
    const other = L.call('view-stream-open', [false, [L.intern('directory'), route, L.intern('dired'), 'other']]);
    L.set('other-cursor', other);
    L.evalText('(define (picker--path-open owner route query) other-cursor)');
    try {
      await open(); await ready();
      const offered = Array.from(Ed.miniCandidates());
      await key('C-g');
      const [rows] = await Ed.callWithEditorIO(L.intern('view-stream-next'), [other, 2, 4]);
      assert.equal(rows[0][0], 'other');
      assert.deepEqual(offered, ['alias\nreport', 'alias\\nreport', 'other']);
    } finally { L.call('view-stream-close!', [other]); L.evalText("(global-unbind! 'picker--path-open)"); }
  });

  for (const [label, body] of [
    ['non-vector', '"abc"'], ['missing row', '(vector "other")'], ['extra row', '(vector "a" "b" "c" "d")'],
    ['non-string', '(vector #f #f #f)'], ['display label as raw name', '(vector-map file-path-display (honest-names rows))'],
    ['swapped names', '(let ((keys (honest-names rows))) (vector (vector-ref keys 1) (vector-ref keys 0) "other"))'],
  ]) await t.test(`refuse ${label} before publishing the page`, async () => {
    L.evalText(`(define (picker--path-names rows) ${body})`);
    const before = history();
    try {
      await open();
      assert.equal(Ed.E.mini, null);
      assert.equal(L.get('path-result'), 'user-error');
      assert.deepEqual(history(), before);
    } finally { if (Ed.E.mini) await key('C-g'); }
  });

  await t.test('mutating a published presentation cannot redirect its receipt', async () => {
    L.evalText(`(define retained #f)
      (define (picker--path-names rows) (set! retained rows) (honest-names rows))`);
    await open(); await ready();
    // The label of the first file spells the second file's raw name.
    L.evalText(`(let ((a (vector-ref retained 0)) (b (vector-ref retained 1)))
      (vector-set! a 0 (vector-ref b 0)) (vector-set! a 1 (vector-ref b 1))
      (vector-set! a 2 (vector-ref b 2)))`);
    await key('C-n'); await key('RET');
    assert.equal(L.get('path-result'), '/work/alias\nreport');
    assert.equal(history()[0], '/work/alias\nreport');
  });

  for (const [label, body] of [
    ['unlisted path', '"dummy-other/"'], ['display label of the highlighted raw name', '(file-path-display selected)'],
    ['unoffered row from the same directory', '"other"'],
  ]) await t.test(`TAB refuses ${label} without changing input or history`, async () => {
    L.evalText(`(define picker--path-names honest-names)
      (define (picker--path-tab field common sole? selected) ${body})`);
    await open(); await key('a'); await ready();
    assert.equal(Ed.miniCandidates()[Ed.E.mini.index], 'alias\nreport');
    const text = Ed.E.minibuf.text, before = history();
    try {
      await key('TAB');
      assert.equal(Ed.E.minibuf.text, text);
      assert.deepEqual(history(), before);
    } finally { if (Ed.E.mini) await key('C-g'); }
  });
});

for (const mode of ['direct', 'gen'] as const) test(`a picker completion cannot reinterpret its parent (${mode})`, async () => {
  const { Ed, L, key, ready, open } = await pathPicker(mode, ['~', 'switched']);
  const tree = Ed.host.files.tree, entry = tree.entry, list = tree.list;
  const visited: string[] = [];
  tree.entry = (p: string) => ['/work/~', '/work/switched'].includes(p)
    ? { kind: 'dir', revision: 'child', size: 0, mode: 493, mtime: 1 } : entry(p);
  tree.list = (p: string) => { visited.push(p); return list(p); };
  Ed.hooks.servedPath = (p: string) => p.startsWith('/work/switched');
  Ed.sync = { ...Ed.sync, started: true, state: 'online', call: async () => {
    visited.push('daemon'); return { value: { dir: '/work/switched', home: '/', entries: [] } };
  } };
  L.evalText('(define (picker--path-tab field common sole? selected) selected)');
  for (const candidate of ['~/', 'switched/']) {
    await open(); await ready();
    const index = Ed.miniCandidates().indexOf(candidate);
    assert.ok(index >= 0);
    for (let i = 0; i <= index; i++) await key('C-n');
    const text = Ed.E.minibuf.text;
    await key('TAB'); await ready();
    assert.equal(Ed.E.minibuf.text, text, 'TAB cannot turn a raw child into a home shortcut or a backend switch');
    assert.ok(visited.every(p => p === '/work'), JSON.stringify(visited));
    await key('C-g');
  }
});