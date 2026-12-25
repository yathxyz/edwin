import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import type { Edwin } from './headless.mts';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkedLocalFiles } from './checked-local-files.mts';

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

test('literal project grep keeps exact preview prefixes on both sides of a search slice boundary', async () => {
  const { Ed, EdHost, L } = freshFrame();
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const name = 'project/edges.txt', early = 'needle-' + 'Q'.repeat(250), carry = 'P'.repeat(16384);
  Ed.Store.set(name, 'x'.repeat(16384 - 7) + '\n' + early + '\n' + carry + 'needle');
  L.set('project-root', 'project');
  const stream = L.call('view-stream-open', [Ed.E.current, [L.intern('project-grep'), 'needle']]);
  try {
    const [page, next] = await Ed.callWithEditorIO(L.intern('view-stream-next'), [stream, 8, 4]);
    assert.equal(next, false);
    assert.deepEqual(Array.from(page, (r: Edwin) => Array.from(r[2])), [
      [name, 2, 0, `"${name}":2: ${early.slice(0, 200)}`],
      [name, 3, 16384, `"${name}":3: ${carry.slice(0, 200)}`],
    ]);
  } finally { L.call('view-stream-close!', [stream]); }
});

for (const mode of ['direct', 'gen'] as const) test(`checked project grep results can be edited (${mode})`, async t => {
  const { Ed, L, EdHost, EdFileCodec, Rope } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  L.call('global-auto-revert-mode', [0]);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'edwin-project-grep-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const name = join(root, 'report.txt'), outside = join(root, 'other.txt');
  const suffix = 'x'.repeat(220) + ' last\t\\ field ';
  const original = `first\r\nneedle ${suffix}\r\nlast\r\n`;
  writeFileSync(name, original); writeFileSync(outside, 'not a project match\n');
  const base = checkedLocalFiles(root, EdFileCodec);
  let pause: (() => Promise<void>) | undefined;
  Ed.host.files = {
    ...base,
    async projectFiles(_p: unknown, publish: Function) {
      publish([name], 1, [base.stamp(name)]);
      return { root, rootIdentity: 'project' };
    },
    async readForVisit(p: string, register: (stop: () => void) => void, _coding: unknown, _known: unknown, guard: import('./checked-local-files.mts').CheckedProjectFile) {
      assert.equal(p, name);
      if (guard?.root !== root || guard.rootIdentity !== 'project' || guard.revision !== base.stamp(p)) return null;
      if (pause) {
        const closed = Promise.withResolvers<void>();
        register(closed.resolve);
        await Promise.race([pause(), closed.promise]);
      }
      const file = base.readWithRevision(p);
      if (!('text' in file) || file.text === undefined) return null;
      const { text, diskRevision, revision: _contentRevision, ...format } = file;
      return { rope: new Rope(text), format, revision: guard.revision, diskRevision };
    },
  };
  L.set('project-root', root);
  const origin = Ed.getBufferCreate('project origin');
  Ed.setWindowBuffer(origin);
  const run = (fn: string, ...args: Edwin[]) => Ed.callWithEditorIO(L.intern(fn), args);
  const open = (editable = true) => L.call('view-stream-open', [
    Ed.E.current, [L.intern('project-grep'), 'needle', ...(editable ? [L.intern('editable')] : [])],
  ]);
  const next = (s: Edwin) => run('view-stream-next', s, 1, 4);
  const edit = (s: Edwin) => run('%project-grep-edit-results!', s);
  const report = () => Ed.getBuffer('*Project Grep*');
  const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };
  const finish = async () => {
    const win = Ed.E.sel, out = report(), before = Ed.E.buffers.filter((b: Edwin) => b.file === name);
    await keys('C-c', 'C-c');
    assert.ok(Ed.E.prompt, Ed.E.echo);
    assert.deepEqual(Ed.E.buffers.filter((b: Edwin) => b.file === name), before, 'no visits before consent');
    await keys('y');
    assert.ok(!Ed.E.prompt, 'one fresh confirmation answers the entire review');
    assert.equal(Ed.E.sel, win);
    assert.equal(Ed.E.win, out);
    assert.equal(Ed.E.current, out);
    assert.match(Ed.E.echo, /Edited 1 line in 1 buffer\b/i);
    assert.match(Ed.E.echo, /\bsave commands\b.*\bdisk\b/i);
  };
  const visit = async () => {
    const stream = open(false);
    const [[r]] = await next(stream);
    await run('%project-grep-visit!', stream, r[0], r[1]);
    L.call('view-stream-close!', [stream]);
    return Ed.E.win;
  };

  await t.test('refuses another stream, and a grep-mode lookalike is not edit authority', async () => {
    const forged = L.call('view-stream-open', [origin, [L.intern('jobs')]]);
    try { await assert.rejects(edit(forged), /expected a project grep stream/i); }
    finally { L.call('view-stream-close!', [forged]); }
    const fake = Ed.getBufferCreate('pretend project grep');
    Ed.setWindowBuffer(fake);
    fake.text = `${outside}:1:1:pretend match\n`;
    fake.mode = 'grep-mode';
    try { await assert.rejects(run('grep-change-to-grep-edit-mode'), /results|output|grep/i); }
    finally { Ed.setWindowBuffer(origin); }
    assert.equal(readFileSync(outside, 'utf8'), 'not a project match\n');
  });

  await t.test('refuses a result after the disk changed or an unopened source was visited', async () => {
    const s = open(); await next(s);
    writeFileSync(name, 'disk changed after search\n');
    try { await assert.rejects(edit(s), /stale|changed/i); }
    finally { writeFileSync(name, original); }
    assert.equal(Ed.E.win, origin);
    const unopened = open(); await next(unopened);
    const b = await visit();
    Ed.setWindowBuffer(origin);
    try { await assert.rejects(edit(unopened), /stale|opened|changed/i); }
    finally { L.call('kill-buffer', [b]); }
    assert.equal(report(), null);
  });

  await t.test('refuses a changed or killed and reopened live source', async () => {
    let b = await visit(); Ed.setWindowBuffer(origin);
    let s = open(); await next(s);
    const previous = b.text;
    b.text += 'unsaved edit';
    try { await assert.rejects(edit(s), /stale|changed/i); }
    finally { b.text = previous; Ed.markSaved(b); }
    s = open(); await next(s);
    L.call('kill-buffer', [b]);
    b = await visit(); Ed.setWindowBuffer(origin);
    try { await assert.rejects(edit(s), /stale|closed|changed/i); }
    finally { L.call('kill-buffer', [b]); }
    assert.equal(report(), null);
  });

  await t.test('C-g cancels collection and does not display a late result', async () => {
    const held = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>();
    pause = () => { reading.resolve(); return held.promise; };
    const stream = open();
    const pending = edit(stream);
    const checked = assert.rejects(pending, /quit/i);
    try {
      await Promise.race([reading.promise, pending]);
      Ed.feedKey('C-g', true);
      await checked;
    } finally { held.resolve(); pause = undefined; await checked; }
    await Ed.whenIdle();
    assert.equal(Ed.E.win, origin);
    assert.equal(report(), null);
    await assert.rejects(next(stream), /stale|closed/i);
  });

  await t.test('forged paged fields cannot redirect or replace the published row', async () => {
    const s = open();
    const [[row]] = await next(s);
    assert.ok(!row[2][3].includes('last'), 'the picker does not carry the full text');
    row[0] = 123456; row[1] = 'forged revision';
    row[2][0] = outside; row[2][1] = 99; row[2][2] = 99; row[2][3] = 'forged text';
    await edit(s);
    const out = report();
    try {
      assert.ok(out.text.includes('needle ' + 'x'.repeat(220) + ' last\\t\\\\ field '));
      assert.ok(!out.text.includes('forged text'));
      assert.ok(!out.text.includes('other.txt'));
      await keys('C-c', 'C-p');
      Ed.editText(out, out.text.indexOf('needle ' + suffix.slice(0, 40)), 'needle'.length, 'pinned');
      await finish();
      const b = Ed.E.buffers.find((b: Edwin) => b.file === name);
      assert.ok(b, 'the checked result now has a visiting buffer');
      assert.equal(b.text, original.replace('needle', 'pinned').replaceAll('\r\n', '\n'));
      assert.ok(b.modified && !Ed.windowList().some((w: Edwin) => w.buffer === b));
      assert.equal(readFileSync(name, 'utf8'), original);
      Ed.setWindowBuffer(b);
      await keys('C-x', 'C-s');
      assert.equal(readFileSync(name, 'utf8'), original.replace('needle', 'pinned'));
      assert.equal(readFileSync(outside, 'utf8'), 'not a project match\n');
    } finally {
      Ed.setWindowBuffer(origin); L.call('kill-buffer', [out]);
      const b = Ed.E.buffers.find((b: Edwin) => b.file === name);
      if (b) Ed.closeServerBuffer(b);
      writeFileSync(name, original);
    }
  });

  await t.test('command exposes a genuine report for the current file, with the full escaped row', async () => {
    const b = await visit();
    await keys('<cmd:project-find-regexp-editable>');
    assert.match(Ed.E.mini?.prompt ?? '', /regexp/i);
    await keys(...'needle', 'RET');
    const out = report();
    assert.ok(out); assert.equal(Ed.E.win, out);
    assert.ok(out.text.includes('needle ' + 'x'.repeat(220) + ' last\\t\\\\ field '));
    await keys('<cmd:grep-change-to-grep-edit-mode>');
    assert.equal(out.readOnly, false);
    Ed.editText(out, out.text.indexOf('needle ' + suffix.slice(0, 40)), 'needle'.length, 'changed');
    await finish();
    assert.match(b.text, /changed x{220} last\t\\ field /, Ed.E.echo);
    assert.equal(readFileSync(name, 'utf8'), original, 'editing a live buffer does not save it');
    assert.equal(out.readOnly, true);
  });
});

for (const mode of ['direct', 'gen'] as const) test(`SPC p g and SPC p f name the project that is searched, not the folder of the file (${mode})`, async t => {
  const { Ed, EdHost, EdFileCodec } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'edwin-project-name-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'elsewhere'), root = join(base, 'project'), dir = join(root, 'src/deep');
  for (const d of [cwd, join(root, '.git'), dir]) mkdirSync(d, { recursive: true });
  const files = checkedLocalFiles(cwd, EdFileCodec);
  Ed.host.files = {
    ...files, resolve: (n: string) => n === '~' ? join(base, 'home') : files.resolve(n),
    tree: { probe: async (d: string, name: string) => ({ entry: existsSync(join(d, name)) ? { kind: statSync(join(d, name)).isDirectory() ? 'dir' : 'file' } : null }) },
    projectFiles: async () => ({}),
  };
  const b = Ed.getBufferCreate('main.c');
  Ed.setWindowBuffer(b);
  const prompt = async (command: string) => {
    Ed.feedKey(`<cmd:${command}>`, true); await Ed.whenIdle();
    const shown = Ed.E.mini?.prompt;
    Ed.feedKey('C-g', true); await Ed.whenIdle();
    return shown;
  };
  b.file = join(dir, 'main.c');
  assert.equal(await prompt('project-find-regexp'), `Find regexp in "${root}": `);
  assert.equal(await prompt('project-find-file'), `Find file in ${root}: `);
  b.file = join(cwd, 'main.c');
  assert.equal(await prompt('project-find-regexp'), `Find regexp in "${cwd}": `);
  mkdirSync(join(base, 'home/work'), { recursive: true });
  b.file = join(base, 'home/work/main.c');
  assert.equal(await prompt('project-find-file'), 'Find file in ~/work: ', 'short, so that what is typed has room');
  b.file = null;
});
