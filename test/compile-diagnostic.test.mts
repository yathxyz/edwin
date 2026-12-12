import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc, type ProcHandler } from './fake-proc.mts';
import { diagnosticProbe } from './checked-local-files.mts';

for (const mode of ['direct', 'gen'] as const) test(`compilation diagnostic targets (${mode})`, async t => {
  const { Ed, L, EdHost: host } = freshFrame(mode);
  const proc = host.proc = fakeProc();
  Ed.boot({ host }); await Ed.whenIdle();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ed-diagnostic-')));
  const at = (name: string) => path.join(dir, name), origin = Ed.E.current;
  const stamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}`;
  const revision = (s: fs.BigIntStats) => `${stamp(s)}:${s.ctimeNs}`;
  const checkedRead = async (p: string, _register: unknown, _coding: unknown, _known: unknown, guard: { revision: string }) => {
    const fh = await fs.promises.open(p, 'r');
    try {
      const s = await fh.stat({ bigint: true });
      assert.equal(revision(s), guard.revision); assert.ok(s.isFile() && s.size <= 1024n);
      return { rope: new origin.rope.constructor(await fh.readFile('utf8')), revision: revision(s), diskStamp: stamp(s),
        format: { encoding: 'utf-8', eol: 'lf', bom: false, binary: false } };
    } finally { await fh.close(); }
  };
  const files = host.files = { cwd: dir, exists: fs.existsSync, resolve: (p: string) => path.resolve(dir, p), truename: fs.realpathSync,
    label: path.basename, stamp: (p: string) => stamp(fs.statSync(p, { bigint: true })),
    diagnosticIdentity: diagnosticProbe(stamp, revision),
    tree: { entry: (p: string) => ({ kind: 'file', revision: revision(fs.statSync(p, { bigint: true })) }) },
    readForVisit: checkedRead as typeof checkedRead | undefined };
  let event!: ProcHandler;
  const spawn = proc.spawn;
  proc.spawn = (args, opts, on) => { if (args[0] !== 'sh') return spawn(args, opts, on); event = on; return -1; };
  const start = () => { Ed.setWindowBuffer(origin); return Ed.compile.start('diagnostic fixture', dir); };
  const finish = () => event('exit', { code: 0, signal: null, timedOut: false, truncated: false, groupComplete: true });
  const emit = (file: string, line = 1) => event('out', `${file}:${line}:1: error: fixture\n`);
  const report = async (file: string) => { const r = await start(); emit(file); finish(); await r.exit; };
  const visit = (n = 1) => Ed.callWithEditorIO(L.intern('first-error'), [n]);
  const count = () => L.evalText('(next-error--count (next-error--state))');
  const index = () => L.evalText('(next-error--index (next-error--state))');
  t.after(() => { Ed.viewStreams.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });

  await t.test('a substituted file-buffer name cannot overwrite unsaved work on a diagnostic visit', async () => {
    const file = 'clash.txt'; fs.writeFileSync(at(file), 'diagnosed contents\n');
    const collision = Ed.getBufferCreate(file), victim = Ed.getBufferCreate('personal draft');
    victim.text = 'not saved'; victim.modified = true;
    await report(file);
    L.evalText('(define diagnostic-buffer-name generate-new-buffer-name)');
    L.set('generate-new-buffer-name', () => victim.name);
    try { await visit(); }
    finally { L.evalText('(set! generate-new-buffer-name diagnostic-buffer-name)'); }
    assert.deepEqual([victim.text, victim.modified, victim.file], ['not saved', true, null]);
    assert.equal(collision.file, null); assert.equal(index(), 0);
    assert.notEqual(Ed.E.current, victim); assert.notEqual(Ed.E.current, collision);
    assert.equal(Ed.E.current.file, at(file)); assert.equal(Ed.E.current.text, 'diagnosed contents\n');
  });

  const sibling = at('other'); fs.mkdirSync(sibling); fs.mkdirSync(at('other/subdir'));
  fs.symlinkSync(at('other/subdir'), at('link'), 'dir');
  fs.writeFileSync(at('x.c'), 'lexical parent\n'); fs.writeFileSync(at('other/x.c'), 'filesystem parent\n');
  for (const prefix of [false, true]) await t.test(`a symlink/parent component in a ${prefix ? 'make directory' : 'diagnostic filename'} cannot visit the lexical parent`, async () => {
    const r = await start();
    if (prefix) event('out', "make: Entering directory 'link/..'\n");
    emit(prefix ? 'x.c' : 'link/../x.c'); finish(); await r.exit;
    assert.equal(fs.readFileSync(dir + '/link/../x.c', 'utf8'), 'filesystem parent\n');
    await assert.rejects(visit(), /No error|changed|local/);
    assert.equal(Ed.E.current, origin); assert.equal(index(), false);
  });

  await t.test('a local spelling linked into the served directory is not a local diagnostic', async () => {
    const served = at('served'); fs.mkdirSync(served); fs.writeFileSync(at('served/n.txt'), 'served');
    fs.symlinkSync(at('served/n.txt'), at('alias.txt'));
    const sync = Ed.sync, hook = Ed.hooks.servedPath;
    Ed.sync = { ...sync, started: true }; Ed.hooks.servedPath = (p: string) => p.startsWith(served + '/');
    try {
      await report('alias.txt'); await assert.rejects(visit(), /changed|local|No error/);
      assert.equal(Ed.E.current, origin); assert.equal(index(), false);
    } finally { Ed.hooks.servedPath = hook; Ed.sync = sync; }
  });

  await t.test('a local alias of a nonlocal referent is refused even without a daemon', async () => {
    const remote = at('routed.txt'); fs.writeFileSync(remote, 'routed'); fs.symlinkSync(remote, at('local-alias.txt'));
    const hook = Ed.hooks.remoteFiles;
    Ed.hooks.remoteFiles = { ...hook, isPath: (p: string | null) => p === remote || hook?.isPath(p) };
    try {
      await report('local-alias.txt'); await assert.rejects(visit(), /changed|local|No error/);
      assert.equal(Ed.E.current, origin); assert.equal(index(), false);
    } finally { Ed.hooks.remoteFiles = hook; }
  });

  await t.test('queued output does not certify a file replaced before its diagnostic is consumed',
    { skip: 'Plain compiler output supplies no source revision; the host observes file metadata at page consumption.' }, async () => {
    const f = at('queued.c'); fs.writeFileSync(f, 'old');
    const r = await start(); emit('queued.c');
    fs.renameSync(f, f + '.old'); fs.writeFileSync(f, 'replacement'); finish(); await r.exit;
    assert.equal(count(), 1); await assert.rejects(visit(), /changed|stale|revision|verified/);
    assert.equal(Ed.E.current, origin); assert.equal(index(), false);
  });

  await t.test('replacing a sampled symlink refuses its diagnostic even when the new link names the same file', async () => {
    const alias = at('diagnosed-link.c');
    fs.symlinkSync('x.c', alias); await report(alias);
    fs.renameSync(alias, alias + '.old'); fs.symlinkSync('x.c', alias);
    await assert.rejects(visit(), /diagnosed-link\.c/);
    assert.equal(Ed.E.current, origin); assert.equal(index(), false);
  });

  await t.test('a source replaced by a file-visit hook is not a valid diagnostic jump', async () => {
    const file = at('hook.c'); fs.writeFileSync(file, 'original\n'); await report(file);
    const visited = Ed.hooks.visited;
    Ed.hooks.visited = (b: unknown, p: string, fresh: boolean, display: boolean) => {
      visited?.(b, p, fresh, display);
      if (p === file && fresh) { fs.renameSync(file, file + '.old'); fs.writeFileSync(file, 'replacement\n'); }
    };
    try {
      await assert.rejects(visit(), /hook\.c/);
      assert.equal(Ed.E.current, origin); assert.equal(index(), false);
      assert.equal(Ed.findLocalFile(file, true), null, 'the failed jump releases its unpublished visit');
    } finally { Ed.hooks.visited = visited; }
  });

  await t.test('a later diagnostic can refer to a new revision without retargeting the first row', async () => {
    const f = at('two-versions.c'); fs.writeFileSync(f, 'old');
    const r = await start(); emit('two-versions.c');
    const deadline = Date.now() + 2000;
    while (count() !== 1) { assert.ok(Date.now() < deadline, 'first diagnostic was published'); await delay(1); }
    fs.renameSync(f, f + '.old'); fs.writeFileSync(f, 'new\nsecond'); emit('two-versions.c', 2); finish(); await r.exit;
    await assert.rejects(visit(1), /changed|stale/); assert.equal(index(), false);
    await visit(2); assert.equal(Ed.E.current.text, 'new\nsecond'); assert.equal(Ed.E.current.pt, 4);
  });

  await t.test('a backend with only an unchecked disk reader cannot open a diagnostic', async () => {
    const f = at('large.txt'); fs.closeSync(fs.openSync(f, 'w')); fs.truncateSync(f, 32 * 1024 * 1024 + 1);
    files.readForVisit = undefined;
    let reads = 0;
    Object.assign(files, { readDisk: () => { reads++; return { text: 'unverified', encoding: 'utf-8', eol: 'lf', bom: false, binary: false }; } });
    try {
      await report('large.txt'); await assert.rejects(visit(), /changed|cannot|unchecked|local/i);
      assert.equal(reads, 0, 'must not start an unbounded read');
      assert.equal(Ed.E.current, origin); assert.equal(index(), false);
    } finally { files.readForVisit = checkedRead; Reflect.deleteProperty(files, 'readDisk'); }
  });

  await t.test('a matching polling stamp does not authenticate bytes read from a different open handle', async () => {
    const f = at('receipt.txt'); fs.writeFileSync(f, 'original');
    const g = at('different.txt'); fs.writeFileSync(g, 'unrelated bytes');
    files.readForVisit = async () => ({ ...await checkedRead(g, null, null, null, { revision: revision(fs.statSync(g, { bigint: true })) }), diskStamp: files.stamp(f) });
    try {
      await report('receipt.txt'); await assert.rejects(visit(), /changed|stale|revision/);
      assert.equal(Ed.E.current, origin); assert.equal(index(), false);
      assert.ok(!Ed.E.buffers.some((b: {file: string}) => b.file === f));
    } finally { files.readForVisit = checkedRead; }
  });

  await t.test('a page of distinct diagnostics leaves time for pending input while metadata is gathered', async () => {
    const names = Array.from({ length: 16 }, (_, i) => `latency-${i}.c`);
    for (const n of names) fs.writeFileSync(at(n), 'line');
    const original = files.stamp, probe = files.diagnosticIdentity, slow = new Int32Array(new SharedArrayBuffer(4));
    let input: 'idle' | 'pending' | 'delivered' = 'idle', ahead = 0, blocking = 0;
    const scheduleInput = () => {
      if (input === 'idle') { input = 'pending'; setTimeout(() => { input = 'delivered'; }, 0); }
    };
    files.diagnosticIdentity = async (p, register) => {
      scheduleInput(); await delay(4);
      return probe(p, register);
    };
    files.stamp = p => {
      if (path.basename(p).startsWith('latency-')) {
        blocking++; scheduleInput();
        if (input === 'pending') ahead++;
        Atomics.wait(slow, 0, 0, 3); // Slow filesystem metadata, without depending on the actual disk.
      }
      return original(p);
    };
    try {
      const r = await start(); event('out', names.map(n => `${n}:1:1: error: latency\n`).join('')); finish(); await r.exit;
      assert.equal(count(), names.length); assert.ok(ahead < names.length, `${ahead} slow path lookups before input could run`);
      await visit(names.length); assert.equal(Ed.E.current.file, at(names.at(-1)!));
      assert.equal(input, 'delivered');
      assert.equal(blocking, 0, 'neither consuming the page nor visiting its row can call the blocking stamp');
    } finally { files.stamp = original; files.diagnosticIdentity = probe; }
  });

  for (const action of ['close', 'rerun']) await t.test(`${action} cancels pending metadata and drops its late diagnostic`, async () => {
    const old = 'late.c', next = 'next.c';
    fs.writeFileSync(at(old), 'old'); fs.writeFileSync(at(next), 'new');
    const probe = files.diagnosticIdentity, entered = Promise.withResolvers<void>(), finishProbe = Promise.withResolvers<void>();
    let cancelled = false;
    files.diagnosticIdentity = async (p, register) => {
      if (p === at(old)) {
        register(() => { cancelled = true; }); entered.resolve(); await finishProbe.promise;
        // Model a completed OS lookup whose reply is already in transit.
        return probe(p, () => {});
      }
      return probe(p, register);
    };
    try {
      const run = await start(); emit(old); finish();
      await Promise.race([entered.promise, run.exit.then(() => assert.fail('report finished before pending metadata'))]);
      if (action === 'close') await Ed.callWithEditorIO(L.intern('kill-buffer'), [run.buffer]);
      else {
        await Ed.callWithEditorIO(L.intern('recompile'), []);
        emit(next); finish();
      }
      assert.equal(cancelled, true); finishProbe.resolve(); await run.exit;
      if (action === 'rerun') {
        const signal = AbortSignal.timeout(2000);
        while (count() !== 1) await delay(1, undefined, { signal });
        await visit(); assert.equal(Ed.E.current.file, at(next));
      } else assert.equal(Ed.bufferLive(run.buffer), false);
    } finally { finishProbe.resolve(); files.diagnosticIdentity = probe; }
  });
});
