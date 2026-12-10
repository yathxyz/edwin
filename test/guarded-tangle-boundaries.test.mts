import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Socket } from 'node:net';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { installMaterialization } from '../server/babel-materialize.mts';
import { Buffers, type SBuf } from '../server/buffers.mts';
import { Authority } from '../server/paths.mts';
import { Client, EditorFrame } from '../server/session.mts';
import { Scheduler, type Thread } from '../server/threads.mts';
import type { Server } from '../server/main.mts';
import { makeDir, type Msg } from './edit-client.mts';
import { startEdwin } from './headless.mts';

const checked = { skip: process.platform !== 'linux' || !fs.existsSync('/proc/self/fd') };
const { Ed, L } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const block = (name: string, word = 'written') => `~~~~sh {tangle=${name}}\n${word}\n~~~~\n`;
// Real server buffers, subscriptions, receipts, descriptors and journals. Control only the
// approval answer and the file queue so the claimed interleavings do not depend on wall time.
async function fixture(t: TestContext, source = block('out'), exists = true) {
  const dir = makeDir(), file = (id: string) => path.join(dir.dirs.notes, id);
  fs.writeFileSync(file('note.md'), source); if (exists) fs.writeFileSync(file('out'), 'seed\n');
  const auth = new Authority(dir.cfg), log = { info() {}, warn() {}, error() {}, debug() {} };
  const B = new Buffers({ Ed, auth, stateDir: dir.dirs.state, log });
  const old = Ed.hooks.edited;
  t.after(async () => { Ed.hooks.edited = old; await B.shutdown(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const server = { Ed, L, buffers: B, auth, log } as unknown as Server, c = new Client(server, new Socket());
  clearInterval(c.pinger); clearTimeout(c.helloTimer);
  c.kind = 'frame'; c.cid = 'subscriber'; c.caps = { guardedEdit: true, writerIdentity: true };
  const messages: Msg[] = []; c.send = c.sendBulk = c.sendBulkish = m => { messages.push(m); };
  const frame = new EditorFrame(c, 1);
  const note = B.resolve('note.md') as SBuf, out = B.resolve('out', true) as SBuf;
  await B.open(c, { buf: note.id }, {}); await B.open(c, { buf: out.id }, {});
  server.threads = { current: { client: c, frame, requestBuffer: note.id }, *askG() { return { review: true, approved: true }; } } as unknown as Scheduler;
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let release: Promise<void> = Promise.resolve(), writes = 0;
  installMaterialization(server, async (_file, work) => {
    started.resolve(); await release; try { await work(); } finally { writes++; finish.resolve(); }
  });
  const opts = { grant: B.sourceGrant(c, note), publication: frame };
  const arm = (name = 'out') => {
    Ed.E.current = note.ed;
    return L.get('%babel-arm-target').gen(['note', name]).next().value;
  };
  const read = () => fs.existsSync(file('out')) ? fs.readFileSync(file('out'), 'utf8') : null;
  return { B, c, file, note, out, frame, server, messages, arm, read, opts, started, finish,
    holdWrites() { const gate = Promise.withResolvers<void>(); release = gate.promise; return gate.resolve; },
    get writes() { return writes; },
    save() { return B.save(note, undefined, opts); },
    async edit(buf: SBuf, text: string) { await B.replaceText(buf, text, { kind: 'server' }); },
  };
}

test('save refuses unsequenced held text instead of writing tentative bytes under the preceding version', checked, async t => {
  const f = await fixture(t), scheduler = Object.assign(Object.create(Scheduler.prototype), { server: f.server, log: f.server.log }) as Scheduler;
  const thread = { held: new Set(), by: { kind: 'server' } } as unknown as Thread;
  const hold = scheduler.hold(thread, f.note);
  Ed.editText(f.note.ed, 0, 0, 'tentative'); hold.ops.push([0, '', 'tentative']);
  try { await assert.rejects(f.B.save(f.note, undefined, { grant: f.opts.grant }), /pending|unsequenced|held/); }
  finally { scheduler.release(thread); await Promise.all(thread.flushes ?? []); }
  assert.equal(fs.readFileSync(f.file('note.md'), 'utf8'), block('out'));
});

test('save waits for the captured source batch to become durable before emitting its saved version and text', checked, async t => {
  const f = await fixture(t); f.arm();
  const journal = f.note.journal!, append = journal.append.bind(journal), gate = Promise.withResolvers<void>();
  journal.append = async line => { if (line.t === 'b') await gate.promise; return append(line); };
  const edit = f.edit(f.note, block('out', 'durable')), save = f.save();
  await turn(); assert.equal(fs.readFileSync(f.file('note.md'), 'utf8'), block('out')); assert.equal(f.writes, 0);
  gate.resolve(); await edit; await save; await f.finish.promise;
  assert.equal(f.read(), 'durable\n');
});

test('queued eligible save survives a newer source autosave without exporting autosaved bytes', checked, async t => {
  const f = await fixture(t), release = f.holdWrites(); f.arm();
  await f.save(); await f.started.promise;
  await f.edit(f.note, block('out', 'auto'));
  await f.B.save(f.note, undefined, { automatic: true });
  assert.match(fs.readFileSync(f.file('note.md'), 'utf8'), /auto/);
  release(); await f.finish.promise;
  assert.equal(f.read(), 'written\n');
});

test('known dirty target and a changed target version are checked at the write, not just at review', checked, async t => {
  const f = await fixture(t), release = f.holdWrites(); f.arm(); await f.save(); await f.started.promise;
  await f.edit(f.out, 'transient'); await f.edit(f.out, 'seed\n');
  assert.equal(f.out.modified, false); release(); await f.finish.promise; await turn();
  assert.equal(f.read(), 'seed\n'); assert.ok(f.messages.some(m => /disarm/i.test(m.text)));
});

test('an edit not yet received by the daemon is unknowable at publication; the late batch is retained', checked, async t => {
  const f = await fixture(t); f.arm();
  const late = { base: 0, seq: 1, ops: [[0, '', 'pending ']] as [number, string, string][], undo: { g: 1 } };
  await f.save(); await f.finish.promise;
  assert.equal(f.read(), 'written\n');
  await f.B.seq.edit(f.c, f.out, late);
  assert.ok(f.out.text.includes('pending ')); assert.ok(f.out.modified);
});

test('adoption journal failure after replacement reports successful publication and requires visitor reconciliation', checked, async t => {
  const f = await fixture(t); f.arm();
  const journal = f.out.journal!, append = journal.append.bind(journal);
  journal.append = line => line.t === 'file-format' ? Promise.reject(new Error('test checkpoint failure')) : append(line);
  await f.save(); await f.finish.promise; await turn();
  assert.equal(f.read(), 'written\n');
  assert.ok(f.messages.some(m => /published/i.test(m.text) && /reconcil|adopt/i.test(m.text)), 'distinguish written target from refused write');
  assert.equal(f.out.diskChanged, 'conflict');
  await assert.rejects(f.B.save(f.out), /reconcil|revert/i);
  journal.append = append; await f.B.revert(f.out);
  assert.deepEqual([f.out.text, f.out.modified, f.out.diskChanged], ['written\n', false, null]);
});

test('save already queued when review is granted cannot spend a later approval', checked, async t => {
  const f = await fixture(t), gate = Promise.withResolvers<void>();
  const barrier = f.note.runFileOp(() => gate.promise);
  const early = f.save(); f.arm(); gate.resolve(); await barrier; await early; await turn(); await f.out.drainFileOps();
  assert.equal(f.read(), 'seed\n');
  await f.save(); await f.finish.promise; assert.equal(f.read(), 'written\n');
});

test('case aliases of absent entries cannot split the plan or hide a visited writer', checked, async t => {
  const f = await fixture(t, block('out') + block('OUT', 'other'), false);
  assert.throws(f.arm, /ambiguous|multiple|alias/i);
  await f.edit(f.note, block('out'));
  const other = f.B.resolve('OUT', true) as SBuf;
  await f.edit(other, 'unpublished'); assert.throws(f.arm, /ambiguous|alias/i);
  assert.equal(f.read(), null);
});

test('unsafe unselected paths are not expanded or probed to detect aliases', checked, async t => {
  const f = await fixture(t, block('out') + block('//foreign/never-probe'));
  const stat = fs.lstatSync, realpath = fs.realpathSync.native;
  let looked = false;
  const observe = (p: fs.PathLike) => { if (/^\/foreign(?:\/|$)/.test(String(p))) { looked = true; throw Error('forbidden lookup'); } };
  t.mock.method(fs, 'lstatSync', new Proxy(stat, { apply(fn, self, args) { observe(args[0]); return Reflect.apply(fn, self, args); } }));
  t.mock.method(fs.realpathSync, 'native', new Proxy(realpath, { apply(fn, self, args) { observe(args[0]); return Reflect.apply(fn, self, args); } }));
  assert.throws(f.arm, /literal|unsafe|path/i);
  assert.equal(looked, false);
});

test('reverting unchanged source bytes still retires approval and pre-revert queued work', checked, async t => {
  const f = await fixture(t), release = f.holdWrites(); f.arm(); await f.save(); await f.started.promise;
  await f.B.revert(f.note); release(); await f.finish.promise;
  assert.equal(f.read(), 'seed\n'); assert.ok(f.messages.some(m => /disarm/i.test(m.text)));
});

test('unsubscribed target is refused before any descriptor is opened for its contents', checked, async t => {
  const f = await fixture(t); f.B.close(f.c, f.out);
  const open = fs.openSync; let opened = false;
  fs.openSync = (p, flags, ...args) => {
    if (path.basename(String(p)) === 'out') { opened = true; throw Error('target read before grant'); }
    return open(p, flags, ...args);
  };
  try { assert.throws(f.arm); assert.equal(opened, false); } finally { fs.openSync = open; }
});

test('stable final symlink is never accepted as a reviewed name, including a dangling symlink', checked, async t => {
  const f = await fixture(t, block('alias')); fs.symlinkSync('out', f.file('alias'));
  assert.throws(() => f.arm('alias'), /link|visit/i);
  fs.unlinkSync(f.file('out'));
  assert.throws(() => f.arm('alias'), /link|visit/i);
});

for (const mode of [0o4750, 0o2750, 0o666]) test(`unsafe mode ${mode.toString(8)} is not reviewable`, checked, async t => {
  const f = await fixture(t);
  // Some build sandboxes prohibit making even a temporary set-ID file. Model those stat
  // bits on this one fixture inode (including the receipt read at visit), never set them.
  const inode = fs.statSync(f.file('out'), { bigint: true });
  for (const method of ['lstatSync', 'fstatSync', 'statSync'] as const) {
    const original = fs[method];
    t.mock.method(fs, method, (...args: unknown[]) => {
      const st = Reflect.apply(original, fs, args);
      if (st && BigInt(st.dev) === inode.dev && BigInt(st.ino) === inode.ino)
        st.mode = typeof st.mode === 'bigint' ? (st.mode & ~0o7777n) | BigInt(mode) : (st.mode & ~0o7777) | mode;
      return st;
    });
  }
  await f.B.revert(f.out);
  assert.throws(f.arm, /mode|setuid|setgid|world.writable/i);
  assert.equal(f.read(), 'seed\n');
});

test('a different logical frame with the same connection grant cannot spend a queued publication', checked, async t => {
  const f = await fixture(t), release = f.holdWrites(); f.arm(); await f.save(); await f.started.promise;
  await f.edit(f.note, block('out', 'other-frame'));
  await f.B.save(f.note, undefined, { grant: f.opts.grant, publication: new EditorFrame(f.c, 2) });
  release(); await f.finish.promise; assert.equal(f.read(), 'written\n');
});

test('a newer eligible save supersedes a queued one, never an intervening unsaved edit', checked, async t => {
  const f = await fixture(t), release = f.holdWrites(); f.arm(); await f.save(); await f.started.promise;
  await f.edit(f.note, block('out', 'latest')); await f.save();
  await f.edit(f.note, block('out', 'unsaved'));
  release(); await f.finish.promise; await turn(); await f.out.drainFileOps();
  assert.equal(f.read(), 'latest\n'); assert.match(f.note.text, /unsaved/);
});

test('a save awaiting a rejected source journal group cannot checkpoint or receipt the rolled-back version', checked, async t => {
  const f = await fixture(t); f.arm();
  const journal = f.note.journal!, append = journal.append.bind(journal), gate = Promise.withResolvers<void>();
  const fault = new Error('test journal commit failure');
  journal.append = async line => {
    if (line.t === 'b') { await gate.promise; journal.failed = fault; throw fault; }
    return append(line);
  };
  const edit = assert.rejects(f.edit(f.note, block('out', 'tentative')), /journal/);
  const save = assert.rejects(f.save(), /journal|uncommitted|rolled back/);
  await turn(); gate.resolve(); await Promise.all([edit, save]);
  assert.equal(f.read(), 'seed\n');
});

test('a chain of sibling symlinks to the absent leaf cannot acquire competing header identities', checked, async t => {
  const f = await fixture(t, block('out') + block('via', 'other'), false);
  fs.symlinkSync('hop', f.file('via')); fs.symlinkSync('out', f.file('hop'));
  assert.throws(f.arm, /ambiguous|multiple|alias/i);
  assert.equal(f.read(), null);
});

test('an unchanged visited symlink parent is bound; recreating that link cannot renew approval', checked, async t => {
  const f = await fixture(t, block('alias/output'));
  fs.mkdirSync(f.file('destination')); fs.writeFileSync(f.file('destination/output'), 'keep\n');
  fs.symlinkSync('destination', f.file('alias'));
  await f.B.open(f.c, { buf: 'alias/output' }, {}); f.arm('alias/output');
  fs.renameSync(f.file('alias'), f.file('old-alias')); fs.symlinkSync('destination', f.file('alias'));
  await f.save(); await f.finish.promise; await turn();
  assert.equal(fs.readFileSync(f.file('destination/output'), 'utf8'), 'keep\n');
  assert.ok(f.messages.some(m => /disarm/i.test(m.text)));
});

test('a failed visitor batch rolls back, blocks ordinary and automatic saves and recovers by explicit revert', checked, async t => {
  const f = await fixture(t); f.arm();
  const sync = fs.fdatasyncSync; let inject = true;
  t.mock.method(fs, 'fdatasyncSync', (fd: number) => {
    if (fd === f.out.journal!.fd && inject) { inject = false; throw Error('test journal flush failure'); }
    return sync(fd);
  });
  await f.save(); await f.finish.promise; await turn();
  assert.equal(inject, false); assert.deepEqual([f.out.text, f.read()], ['seed\n', 'written\n']);
  await assert.rejects(f.B.save(f.out), /revert|reconcil/);
  await assert.rejects(f.B.save(f.out, undefined, { automatic: true }));
  await f.B.revert(f.out); assert.equal(f.out.text, 'written\n');
  assert.equal(f.out.readOnly, false); assert.equal(f.out.diskChanged, null);
});

test('a projection prepared before arming still saves its approved source revision but cannot publish', checked, async t => {
  const f = await fixture(t); await f.edit(f.note, block('out', 'projected'));
  const request = { client: f.c, buf: f.note.id, file: f.note.file!, incarnation: f.note.incarnation, base: f.note.ver };
  const prepared = await f.B.prepareProjectionSave(f.note, request); f.arm();
  await f.B.save(f.note, undefined, { projection: { ...request, ...prepared }, publication: f.frame });
  await turn(); await f.out.drainFileOps();
  assert.equal(fs.readFileSync(f.file('note.md'), 'utf8'), block('out', 'projected')); assert.equal(f.read(), 'seed\n');
});

test('a known dirty visitor in another directory cannot become a second name for the target', checked, async t => {
  const f = await fixture(t);
  fs.mkdirSync(f.file('elsewhere')); const alternate = f.file('elsewhere/draft');
  fs.writeFileSync(alternate, 'draft\n'); const draft = f.B.resolve(alternate) as SBuf;
  await f.edit(draft, 'dirty\n'); f.arm();
  fs.unlinkSync(alternate); fs.symlinkSync('../out', alternate);
  await f.save(); await f.finish.promise; await turn();
  assert.equal(f.read(), 'seed\n'); assert.equal(draft.text, 'dirty\n');
});

test('daemon rename of a visited alias parent retires the approval before another save', checked, async t => {
  const f = await fixture(t, block('alias/output'));
  fs.mkdirSync(f.file('dest')); fs.writeFileSync(f.file('dest/output'), 'keep\n'); fs.symlinkSync('dest', f.file('alias'));
  await f.B.open(f.c, { buf: 'alias/output' }, {}); f.arm('alias/output');
  await f.B.rename(f.file('alias'), f.file('away')); await f.B.rename(f.file('away'), f.file('alias'));
  assert.ok(f.messages.some(m => /disarm/i.test(m.text)));
});
