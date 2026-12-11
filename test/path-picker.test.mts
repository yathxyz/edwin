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
  L.evalText(`(for-each global-unbind! '(picker--path-open picker--path-names picker--path-tab picker--path-annotation))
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