import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`project grep pages (${mode})`, async () => {
  const { Ed, L, EdHost } = freshFrame(mode), E = Ed.E;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const origin = Ed.getBufferCreate('grep origin'), target = Ed.getBufferCreate('build.log');
  Ed.setWindowBuffer(origin); target.file = 'project/build.log';
  Ed.Store.set(target.file, 'before live edits');
  target.text = Array.from({ length: 150 }, (_, i) => `error in unit ${i}`).join('\n');
  L.set('project-root', 'project');
  const reader = (fn: string, ...args: Edwin[]) => Ed.callWithEditorIO(L.intern(fn), args);
  const open = (...args: Edwin[]) => L.call('view-stream-open', [origin, [L.intern('project-grep'), ...args]]);
  for (const bad of [[], [''], ['x'.repeat(4097)], ['ok', '/another/project']]) assert.throws(() => open(...bad));
  assert.equal(E.current, origin);
  let stream = open('error');
  try {
    const [page, next] = await reader('view-stream-next', stream, 1, 4);
    assert.equal(page.length, 1); assert.equal(next, stream);
    const row = page[0];
    row[2][0] = 'outside-project'; row[2][1] = 100;
    await reader('%project-grep-visit!', stream, row[0], row[1]);
    assert.equal(E.win, target); assert.equal(target.pt, 0, 'edited row data is not authority');
  } finally { L.call('view-stream-close!', [stream]); }
  Ed.setWindowBuffer(origin); stream = open('error');
  try {
    const [[row]] = await reader('view-stream-next', stream, 1, 4);
    target.text = 'replaced\n' + target.text;
    await assert.rejects(reader('%project-grep-visit!', stream, row[0], row[1]), /stale/i);
    assert.equal(E.win, origin);
  } finally { L.call('view-stream-close!', [stream]); }
  Ed.Store.set('project/saved.log', 'disk-only match\n');
  stream = open('disk-only');
  try {
    const [[r], next] = await reader('view-stream-next', stream, 1, 4);
    assert.equal(next, false, 'a page ending at the final hit must not offer More matches');
    Ed.Store.del('project/saved.log'); Ed.Store.set('project/saved.log', 'disk-only match\n');
    await assert.rejects(reader('%project-grep-visit!', stream, r[0], r[1]), /stale/i);
    assert.equal(E.current, origin);
    assert.equal(Ed.getBuffer('project/saved.log'), null);
  } finally { L.call('view-stream-close!', [stream]); }
  stream = open('disk-only');
  try {
    const [[r]] = await reader('view-stream-next', stream, 1, 4);
    Ed.Store.set('project/unrelated.log', 'another save');
    await reader('%project-grep-visit!', stream, r[0], r[1]);
    assert.equal(E.current.file, 'project/saved.log');
    Ed.setWindowBuffer(origin);
  } finally { L.call('view-stream-close!', [stream]); }
  const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };
  await keys('<cmd:project-find-regexp>'); await keys(...'error', 'RET');
  const first: string[] = Ed.miniCandidates();
  assert.ok(first.length > 1 && first.length <= 65);
  await keys(...'More', 'RET');
  const second: string[] = Ed.miniCandidates();
  assert.notEqual(first[0], second[0]);
  await keys('RET');
  assert.equal(E.win, target);
  assert.ok(target.pt >= target.text.indexOf('error in unit 1\n'));
});

test('checked grep records only a committed choice and respects an editing visit hook', async () => {
  const { Ed, EdHost, L } = freshFrame(), E = Ed.E;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const origin = Ed.getBufferCreate('origin'), name = 'project/hook.txt';
  Ed.setWindowBuffer(origin); L.set('project-root', 'project'); Ed.Store.set(name, 'first\nneedle');
  const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };
  const choose = async () => { await keys('<cmd:project-find-regexp>'); await keys(...'needle', 'RET'); };
  await choose();
  const [label] = Ed.miniCandidates();
  Ed.Store.set(name, 'another\nneedle'); await keys('RET');
  assert.equal(E.win, origin);
  assert.equal(Ed.getBuffer(name), null);
  assert.ok(!Ed.historyFor('grep-match').includes(label), 'refused match is not history');
  assert.ok(!Ed.prescient.kinds['grep-match']?.[label], 'refused match is not ranked as used');
  L.call('add-hook!', [L.intern('find-file-hook'), () => {
    if (E.current.file === name) { E.current.text = 'hook edited the file'; E.current.pt = 3; }
  }]);
  await choose(); await keys('RET');
  assert.equal(E.win.file, name);
  assert.equal(E.win.pt, 3, 'obsolete line coordinates do not override the hook');
  assert.equal(Ed.historyFor('grep-match')[0], label);
  assert.equal(Ed.prescient.kinds['grep-match'][label][0], 1);
});

test('a discovered native inventory binds content reads and excludes unrelated live buffers', async () => {
  const { Ed, L, EdHost, Rope } = freshFrame();
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const origin = Ed.getBufferCreate('origin'), other = Ed.getBufferCreate('other');
  Ed.setWindowBuffer(origin);
  other.file = '/fixture/other/report'; other.text = 'needle';
  const root = '/fixture/project', name = root + '/report', reads: unknown[] = [];
  Ed.host.files = {
    cwd: root, resolve: (p: string) => p, truename: (p: string) => p,
    async projectFiles(_p: unknown, publish: Function) {
      publish([name], 1, ['listed']);
      return { root, rootIdentity: 'project' };
    },
    async readForVisit(_p: string, _register: unknown, _coding: unknown, _known: unknown, guard?: { revision: string; root: string; rootIdentity: string }) {
      reads.push(guard?.revision);
      if (guard?.revision !== 'listed' || guard.root !== root || guard.rootIdentity !== 'project') return null;
      return { rope: new Rope('needle'), format: { binary: false }, revision: 'listed' };
    },
  };
  const stream = L.call('view-stream-open', [origin, [L.intern('project-grep'), 'needle']]);
  try {
    const [page] = await Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, 8, 4]);
    assert.deepEqual(Array.from(page, (r: Edwin) => r[2][0]), [name]);
    await Ed.callWithEditorIO(L.intern('%project-grep-visit!'), [stream, page[0][0], page[0][1]]);
    assert.equal(Ed.E.win.file, name);
    assert.deepEqual(reads, ['listed', 'listed'], 'both initial and subsequent reads present the inventoried identity');
  } finally { L.call('view-stream-close!', [stream]); }
});

test('a project resolved into attached notes searches only the matching replica subtree', async () => {
  const { Ed, EdHost, L } = freshFrame();
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  Ed.hooks.localDaemonFiles = true; Ed.hooks.servedRoot = '/fixture/notes';
  const origin = Ed.getBufferCreate('origin'), replica = Ed.getBufferCreate('note');
  Ed.setWindowBuffer(origin); replica.shared = true; replica.file = 'sub/note'; replica.text = 'replica needle';
  L.set('project-root', '/fixture/alias');
  Ed.host.files = {
    resolve: (p: string) => p,
    projectFiles: async () => ({ root: '/fixture/notes/sub', rootIdentity: 'notes' }),
    readForVisit() { assert.fail('served project does not read local files'); },
  };
  const stream = L.call('view-stream-open', [origin, [L.intern('project-grep'), 'replica needle']]);
  try {
    const [[r]] = await Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, 1, 4]);
    await Ed.callWithEditorIO(L.intern('%project-grep-visit!'), [stream, r[0], r[1]]);
    assert.equal(Ed.E.win, replica);
  } finally { L.call('view-stream-close!', [stream]); }
});

test('served browser grep never interprets saved-store keys as device grants', async () => {
  const { Ed, EdHost, L } = freshFrame();
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  Ed.sync = { ...Ed.sync, ready: true, started: true };
  let deviceReads = 0;
  Ed.host.asyncFiles = { resolve: (p: string) => p, read() { deviceReads++; throw new Error('unexpected device read'); } };
  const key = '/device/fixture/report', origin = Ed.getBufferCreate('origin');
  const replica = Ed.getBufferCreate('shared-report');
  Ed.setWindowBuffer(origin); Ed.Store.set(key, 'store probe'); replica.file = 'report'; replica.shared = true; replica.text = 'store probe';
  const stream = L.call('view-stream-open', [origin, [L.intern('project-grep'), 'store probe']]);
  try {
    const [page] = await Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, 8, 4]);
    assert.deepEqual(Array.from(page, (r: Edwin) => r[2][0]), ['report'], 'one served search uses only the replica store');
    await Ed.callWithEditorIO(L.intern('%project-grep-visit!'), [stream, page[0][0], page[0][1]]);
    assert.equal(deviceReads, 0);
    assert.equal(Ed.E.win, replica);
  } finally { L.call('view-stream-close!', [stream]); }
});

test('listed browser reads check the file handle before accessing file bytes', async () => {
  const ctx = freshFrame(), bytes = new TextEncoder().encode('same bytes');
  let byteReads = 0, sameLocator = false;
  const file = (data = bytes) => ({
    kind: 'file', name: 'report', async isSameEntry(other: unknown) { return sameLocator || this === other; },
    async getFile() { return { size: data.length, lastModified: 1, arrayBuffer() { byteReads++; return data.buffer; } }; },
  });
  let current = file();
  const directory = {
    name: 'folder', kind: 'directory', isSameEntry(other: unknown) { return this === other; },
    getFileHandle(name: string) { assert.equal(name, 'report'); return current; },
    resolve(h: unknown) { return h === current ? ['report'] : null; },
    async *entries() { yield ['report', current]; },
  };
  Object.assign(ctx, { navigator: {}, crypto, showDirectoryPicker: async () => directory });
  const { coreSource } = createRequire(import.meta.url)('../src/host-node.cts');
  vm.runInContext(coreSource('browser-files').text, ctx);
  const files = ctx.EdHost.asyncFiles, root = await files.pick('directory'), { entries, parentHandle } = await files.list(root, undefined, true);
  const guard = { ...entries[0], parentHandle }, path = root + '/report';
  assert.equal((await files.read(path, 100, guard)).bytes.length, bytes.length);
  current = file(); // Same metadata and contents, but not the listed handle.
  await assert.rejects(files.read(path, 100, guard), /changed|stale/i);
  assert.equal(byteReads, 1);

  const { Ed, L } = ctx;
  Ed.boot({ host: ctx.EdHost }); await Ed.whenIdle();
  const origin = Ed.getBufferCreate('origin'); Ed.setWindowBuffer(origin); L.set('project-root', root);
  const unrelated = Ed.getBufferCreate('legacy-report'); unrelated.file = path; unrelated.text = 'same bytes from a different store';
  const stream = L.call('view-stream-open', [origin, [L.intern('project-grep'), 'same bytes']]);
  try {
    const [[r]] = await Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, 1, 4]);
    assert.match(r[2][3], /read-only snapshot/i, 'the offered action is not a live file visit');
    sameLocator = true; current = file(new TextEncoder().encode('other file')); // Same locator, timestamp and length.
    await Ed.callWithEditorIO(L.intern('%project-grep-visit!'), [stream, r[0], r[1]]);
    assert.equal(Ed.E.win.text, 'same bytes'); assert.equal(Ed.E.win.readOnly, true);
    assert.ok(!Ed.E.win.file);
  } finally { L.call('view-stream-close!', [stream]); }
});
