import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshFrame } from './frame-runtime.mts';

for (const mode of ['direct', 'gen'] as const) test(`${mode}: simultaneous directory pulls share a scan, not a cursor or a cancellation`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const path = '/ssh:test:/tree', b = Ed.E.current;
  const allReading = Promise.withResolvers<void>(), lastReading = Promise.withResolvers<void>();
  const factory = Ed.directoryView; let readers = 0;
  Ed.directoryView = (...args: unknown[]) => {
    const source = factory(...args), read = source.read.bind(source);
    source.read = (...a: unknown[]) => {
      const task = read(...a);
      if (++readers === 3) allReading.resolve();
      return task;
    };
    return source;
  };
  let finish = Promise.withResolvers<void>(), scans = 0, cancels = 0;
  Ed.hooks.remoteFiles = {
    isPath: (p: string) => p === path, pinDirectory: () => () => true,
    async list(_path: string, _bg: boolean, register: (fn: () => void) => void) {
      const generation = ++scans; if (generation === 2) lastReading.resolve();
      register(() => { ++cancels; }); await finish.promise;
      return { dir: path, identity: 'fixture', home: '', entries: ['z', `a${generation}`, 'b'].map(name => ({ name, kind: 'file', size: 2, mode: 420, mtime: 1 })) };
    },
  };
  const route = () => L.call('resolve-directory-route', [b, path]);
  const open = (r: unknown, order = 'dired') => L.call('view-stream-open', [b, [L.intern('directory'), r, L.intern(order), '']]);
  const read = (s: unknown) => Ed.viewStreams.next(s, 1, 4), release = (s: unknown) => Ed.viewStreams.close(s);
  const r = route(), one = open(r), two = open(r), three = open(r);
  const p = read(one), q = read(two), t = read(three);
  try {
    await allReading.promise;
    release(one); await assert.rejects(p); assert.equal(cancels, 0, 'remaining readers own this scan');
    finish.resolve(); assert.equal((await q)[0][0][0], 'a1'); assert.equal((await t)[0][0][0], 'a1');
    assert.equal((await read(two))[0][0][0], 'b'); assert.equal((await read(three))[0][0][0], 'b');
    assert.equal(scans, 1);
    const next = route(), last = open(next); finish = Promise.withResolvers<void>();
    const pending = read(last); await lastReading.promise;
    release(last); await assert.rejects(pending); assert.equal(cancels, 1);
    const abandoned = finish; finish = Promise.withResolvers<void>(); finish.resolve();
    const retry = open(next); assert.equal((await read(retry))[0][0][0], 'a3');
    abandoned.resolve(); await Promise.resolve();
    const replay = open(next); assert.equal((await read(replay))[0][0][0], 'a3'); release(retry); release(replay);
    assert.equal(scans, 3, 'a late cancelled scan did not overwrite the retried route');
  } finally { finish.resolve(); release(one); release(two); release(three); await Promise.allSettled([p,q,t]); }
});

for (const mode of ['direct', 'gen'] as const) test(`${mode}: opening a directory view reserves its ordering before either reader pulls`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode); Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const dir = '/work', b = Ed.E.current;
  Ed.host.files = { resolve: (p: string) => p, cwd: dir, tree: {} };
  const r = L.call('resolve-directory-route', [b, dir]);
  const open = (order: string) => L.call('view-stream-open', [b, [L.intern('directory'), r, L.intern(order), '']]);
  const dired = open('dired');
  try { assert.throws(() => open('picker'), /order/); } finally { Ed.viewStreams.close(dired); }
});

for (const mode of ['direct', 'gen'] as const) test(`${mode}: an ordered provider reads just the requested rows; a fuzzy search reads names, not unseen metadata`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode); Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const path = '/ssh:index:/tree', b = Ed.E.current, names = Array.from({ length: 240 }, (_, i) => `report-${i.toString().padStart(3, '0')}`);
  names[239] = 'z-last';
  const reads: string[] = [], keys: string[] = [];
  Ed.hooks.remoteFiles = {
    isPath: (p: string) => p === path, pinDirectory: () => () => true,
    async list() {
      return { dir: path, home: '', identity: 'fixture', entries: [], page: {
        count: names.length, prefix: '',
        async offset(name: string) { return names.indexOf(name); },
        async read(offset: number, limit: number) {
          const batch = names.slice(offset, offset + limit); reads.push(...batch);
          return batch.map(name => ({ name, kind: 'file', size: 1, mtime: 2, mode: 420 }));
        },
        async names(offset: number, limit: number) {
          const batch = names.slice(offset, offset + limit); keys.push(...batch);
          return batch.map(name => ({ name, dir: false }));
        },
      } };
    },
  };
  const route = () => L.call('resolve-directory-route', [b, path]);
  const open = (r: unknown, order: string, query: string, at: string | false = false) => L.call('view-stream-open', [b, [L.intern('directory'), r, L.intern(order), query, at, true]]);
  const r = route(), a = open(r, 'dired', ''), z = open(r, 'dired', '', 'z-last'), t = open(route(), 'picker', 'z-last');
  try {
    const [page] = await Ed.viewStreams.next(a, 2, 4);
    assert.deepEqual(Array.from(page, (row: unknown[]) => row[0]), names.slice(0, 2)); assert.deepEqual(reads, names.slice(0, 2)); assert.deepEqual(keys, []);
    assert.equal((await Ed.viewStreams.next(z, 1, 4))[0][0][0], 'z-last'); assert.deepEqual(keys, []);
    assert.equal((await Ed.viewStreams.next(t, 1, 4))[0][0][0], 'z-last');
    assert.deepEqual(keys, names); assert.deepEqual(reads, [...names.slice(0, 2), 'z-last', 'z-last']);
  } finally { for (const s of [a,z,t]) Ed.viewStreams.close(s); }
});

for (const mode of ['direct', 'gen'] as const) test(`${mode}: a stalled follow scan neither holds command dispatch nor outlives its buffer`, async () => {
  const ctx = freshFrame(mode); Object.assign(ctx, { setInterval, clearInterval });
  const { Ed, L, EdHost } = ctx; Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const dir = '/work', b = L.call('get-buffer-create', ['follow fixture']), hold = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<void>(); let cancelled = 0;
  Ed.host.files = { resolve: (p: string) => p, truename: (p: string) => p, stamp: () => null, cwd: dir, tree: {
    names: () => [], list: () => ({ names: [], identity: 'parent' }), entry: () => null,
    mtime: async () => 1,
    version: (_dir: string, register?: (f: () => void) => void) => {
      register?.(() => { cancelled++; hold.resolve(''); }); entered.resolve(); return hold.promise;
    },
  } };
  const backend = L.call('file-backend', [false]);
  const listing = await Ed.callWithEditorIO(L.intern('file-list-directory'), [backend, dir]);
  const refresh = L.evalText('(lambda (buf) (error "obsolete follow refresh"))');
  L.call('set-buffer-directory!', [b, backend, listing, refresh]);
  L.call('global-auto-revert-mode', [1]); L.call('auto-revert-buffers', []);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await entered.promise;
    const command = Promise.withResolvers<void>();
    Ed.deferCommand(command.resolve);
    await Promise.race([command.promise, new Promise<void>((_, no) => {
      timeout = setTimeout(() => no(new Error('unrelated command blocked by directory version I/O')), 300);
    })]);
    L.call('kill-buffer', [b]);
    assert.equal(cancelled, 1, 'release the blocked provider as soon as the listing dies');
  } finally { clearTimeout(timeout); hold.resolve(''); L.call('global-auto-revert-mode', [0]); if (Ed.E.buffers.includes(b)) L.call('kill-buffer', [b]); }
});
