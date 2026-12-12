import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc } from './fake-proc.mts';
import { diagnosticProbe } from './checked-local-files.mts';

async function until(check: () => boolean, why: string) {
  const end = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < end, why); await delay(5); }
}
for (const mode of ['direct', 'gen'] as const) test(`checked compilation commands (${mode})`, async t => {
  const { Ed, L, EdHost: host } = freshFrame(mode), proc = host.proc = fakeProc();
  Ed.boot({ host }); await Ed.whenIdle();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ed-build-')), proj = path.join(tmp, 'project');
  fs.mkdirSync(proj); fs.mkdirSync(path.join(proj, '.git'));
  const file = path.join(proj, 'one.c'); fs.writeFileSync(file, 'a\nb\nc\n');
  const stamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.mtimeNs}`;
  host.files = { cwd: tmp, exists: fs.existsSync, resolve: (p: string) => path.resolve(tmp, p), truename: fs.realpathSync,
    stamp: (p: string) => { try { return stamp(fs.statSync(p, { bigint: true })); } catch { return null; } },
    diagnosticIdentity: diagnosticProbe(stamp, s => 'file:' + stamp(s)),
    read: (p: string) => fs.readFileSync(p, 'utf8') };
  const source = Ed.E.current; source.file = file; source.text = 'a\nb\nc\n'; source.modified = false;
  const cmd = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(L.intern(name), args);
  const key = async (keys: string) => { for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
  const report = () => Ed.getBuffer('*compilation*');
  t.after(() => { Ed.viewStreams.shutdown(); for (const id of proc.running()) proc.kill(id, 'KILL'); fs.rmSync(tmp, { recursive: true, force: true }); });

  await t.test('refusing a new popup leaves windows, buffers and the previous error list alone', async () => {
    const w = Ed.E.sel, wins = Ed.windowList(), buffers = Array.from(Ed.E.buffers);
    L.evalText(`(next-error-set-list! '(("previous" 1 1 "keep")))`);
    const state = L.evalText('(next-error--state)');
    L.evalText('(define old-compile-popup compilation--display)');
    L.evalText('(set! compilation--display (lambda args (user-error "popup refused")))');
    try {
      await assert.rejects(cmd('compile', 'exec sleep 15'), /dedicated|popup/);
      assert.deepEqual(Array.from(Ed.E.buffers), buffers); assert.deepEqual(Ed.windowList(), wins);
      assert.equal(w.buffer, source); assert.equal(L.evalText('(next-error--state)'), state);
      await until(() => proc.running().length === 0, 'unpublished process group reaped');
    } finally { L.evalText('(set! compilation--display old-compile-popup)'); }
  });
  await t.test('a supplied name cannot redirect a new compilation into an existing source buffer', async () => {
    const text = source.text, name = source.name;
    L.evalText('(define old-compile-name generate-new-buffer-name)');
    L.set('generate-new-buffer-name', () => name);
    try { await assert.rejects(cmd('compile', 'echo unrelated'), /fresh buffer/); }
    finally { L.evalText('(set! generate-new-buffer-name old-compile-name)'); }
    assert.equal(source.text, text); assert.equal(source.compile, undefined); assert.equal(report(), null);
  });
  await t.test('refused launch does not overwrite the live report or its list', async () => {
    L.set('compile-command', "printf 'one.c:2:1: error: keep\\n'; exec sleep 15");
    await key('SPC c c'); await key('RET');
    await until(() => report()?.text.includes('error: keep\n'), 'build diagnostic');
    const text = report().text, before = L.get('compile-command'), spawn = proc.spawn;
    proc.spawn = (args, opts, on) => { if (args[0] === 'sh') throw new Error('test launch refused'); return spawn(args, opts, on); };
    try { await assert.rejects(cmd('compile', 'echo bad'), /test launch refused/); }
    finally { proc.spawn = spawn; }
    assert.equal(report().text, text); assert.equal(Ed.compile.running(), true); assert.equal(L.get('compile-command'), before);
    await key('M-g n'); assert.match(Ed.E.echo, /keep/);
    Ed.selectWindow(Ed.windowList().find((w: {buffer: unknown}) => w.buffer === report()));
    await key('C-c C-k'); await until(() => report().text.includes('Compilation interrupted at'), 'interrupt footer');
  });
  await t.test('rerun refuses a substituted project and a forged compilation buffer', async () => {
    const text = report().text;
    fs.renameSync(proj, proj + '-old'); fs.mkdirSync(proj);
    await key('g r'); assert.match(Ed.E.echo, /changed|stale|directory/i); assert.equal(report().text, text);
    fs.rmdirSync(proj); fs.renameSync(proj + '-old', proj);
    const fake = Ed.getBufferCreate('unowned'); fake.mode = 'compilation-mode'; fake.compile = { command: 'echo forged', dir: tmp };
    Ed.setWindowBuffer(fake); const n = proc.calls.length;
    await assert.rejects(cmd('recompile'), /stale|owned|compilation output/i); assert.equal(proc.calls.length, n);
    Ed.setWindowBuffer(report());
  });
  await t.test('pages the live rope in both directions and reruns the same command and pinned project from g r', async () => {
    Ed.setWindowBuffer(source);
    const command = "i=0; while [ $i -lt 200 ]; do echo build-line-$i; i=$((i+1)); done; exec sleep 15";
    await cmd('compile', command);
    await until(() => report().text.includes('build-line-199\n'), 'live report pages');
    const first = proc.calls.at(-1), w = Ed.windowList().find((w: {buffer: unknown}) => w.buffer === report());
    Ed.selectWindow(w); await key('g g'); await key('SPC'); const down = w.start;
    assert.ok(down > 0, 'page forward before exit');
    await key('M-v'); assert.ok(w.start < down, 'back without draining or restarting the job');
    await key('C-c C-k'); await until(() => report().text.includes('Compilation interrupted at'), 'first interrupt');
    await key('g r'); await until(() => report().text.includes('build-line-199\n'), 'rerun output');
    assert.notEqual(proc.calls.at(-1)!.id, first!.id);
    assert.equal(proc.calls.at(-1)!.opts.cwdHandle, first!.opts.cwdHandle);
    assert.equal(proc.calls.at(-1)!.argv.at(-1), command);
    await key('C-c C-k'); await until(() => !Ed.compile.running(), 'rerun exit');
  });
  await t.test('a source replaced while waiting for direnv cannot launch, publish or replace the previous error list', async () => {
    Ed.setWindowBuffer(source);
    const before = report().text, state = L.evalText('(next-error--state)'), n = proc.calls.length;
    const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<{}>(), envFor = Ed.proc.envFor;
    Ed.proc.envFor = () => { ready.resolve(); return finish.promise; };
    try {
      const start = cmd('compile', 'echo refused'); await ready.promise;
      source.file = path.join(tmp, 'substitution.c'); finish.resolve({});
      await assert.rejects(start, /stale|changed|local route/);
      assert.equal(proc.calls.length, n); assert.equal(report().text, before); assert.equal(L.evalText('(next-error--state)'), state);
    } finally { Ed.proc.envFor = envFor; finish.resolve({}); source.file = file; }
  });
  await t.test('a refused recompile in live grep output leaves the search and its list alive', async () => {
    Ed.setWindowBuffer(source);
    const run = await Ed.compile.grep("printf 'one.c:2:keep\\n'; exec sleep 15", proj);
    const w = Ed.windowList().find((w: {buffer: unknown}) => w.buffer === run.buffer);
    Ed.selectWindow(w);
    await until(() => run.buffer.text.includes('one.c:2:keep\n'), 'grep output');
    const text = run.buffer.text, state = L.evalText('(next-error--state)'), spawn = proc.spawn;
    proc.spawn = () => { throw new Error('test grep launch refused'); };
    try { await assert.rejects(cmd('recompile'), /test grep launch refused/); }
    finally { proc.spawn = spawn; }
    assert.equal(run.buffer.text, text); assert.equal(Ed.compile.grepping(), true); assert.equal(L.evalText('(next-error--state)'), state);
    await key('C-c C-k'); await run.exit;
  });
  await t.test('a diagnostic whose file was replaced cannot advance next-error or visit the replacement', async () => {
    Ed.setWindowBuffer(source);
    await cmd('compile', "printf 'one.c:1:1: error: first\\none.c:3:1: error: second\\n'");
    await until(() => report().text.includes('Compilation finished at'), 'finished diagnostic list');
    await key('M-g n'); assert.equal(source.pt, 0);
    await key('M-g n'); assert.equal(source.pt, 4);
    fs.renameSync(file, file + '.old'); fs.writeFileSync(file, 'not the original');
    await key('M-g p'); assert.match(Ed.E.echo, /changed|stale/); assert.equal(source.pt, 4);
    fs.unlinkSync(file); fs.renameSync(file + '.old', file);
    await key('M-g p'); assert.equal(source.pt, 0, 'previous-error still steps from the second diagnostic');
  });
  await t.test('a queue gap forgets split diagnostics, but keeps a whole diagnostic at the retained boundary', async () => {
    const spawn = proc.spawn;
    for (const boundary of [false, true]) {
      let out!: (s: string) => void, end!: () => void;
      proc.spawn = (args, opts, on) => {
        if (args[0] !== 'sh') return spawn(args, opts, on);
        out = s => on('out', s);
        end = () => on('exit', { code: 0, signal: null, truncated: false, timedOut: false, groupComplete: true });
        return -31;
      };
      try {
        const run = await Ed.compile.start('gap');
        out(boundary ? 'lost prefix\n' : 'lost prefix');
        out('one.c:2:1: error: boundary\none.c:3:1: error: complete\n');
        for (let i = 0; i < 1023; i++) out('a');
        end(); await run.exit;
        const rows = L.evalText('(next-error--count (next-error--state))');
        assert.equal(rows, boundary ? 2 : 1);
        await key('M-g n'); assert.equal(source.pt, boundary ? 2 : 4);
      } finally { proc.spawn = spawn; }
    }
  });
  await t.test('an unopened regular file uses its issued read revision; a stale reply cannot create a visitor', async () => {
    const f = path.join(proj, 'two.txt'), files = host.files;
    fs.writeFileSync(f, 'first\nsecond\n'); files.label = path.basename;
    files.tree = { entry: (p: string) => ({ kind: 'file', revision: 'file:' + files.stamp(p) }) };
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let reads = 0;
    files.readForVisit = async (p: string, _register: unknown, _coding: unknown, _known: unknown, guard: { revision: string }) => {
      const handle = await fs.promises.open(p, 'r'); reads++;
      try {
        const s = await handle.stat({ bigint: true }), stamp = `${s.dev}:${s.ino}:${s.mtimeNs}`, revision = 'file:' + stamp;
        assert.equal(guard.revision, revision);
        started.resolve(); await finish.promise;
        return { rope: new source.rope.constructor(await handle.readFile('utf8')), format: { encoding: 'utf-8', eol: 'lf', bom: false, binary: false }, revision, diskStamp: stamp };
      } finally { await handle.close(); }
    };
    try {
      await cmd('compile', "printf 'two.txt:2:1: error: second\\n'");
      await until(() => report().text.includes('Compilation finished at'), 'finished diagnostic');
      assert.equal(reads, 0);
      const visit = cmd('first-error', 1).then(() => null, (e: Error) => e);
      await Promise.race([started.promise, visit]); assert.equal(reads, 1, 'checked read started');
      fs.renameSync(f, f + '.old'); fs.writeFileSync(f, 'replacement'); finish.resolve();
      assert.match(String(await visit), /changed|stale/);
      assert.equal(Ed.E.current, source);
      assert.ok(!Ed.E.buffers.some((b: {file: string}) => b.file === f));
      fs.unlinkSync(f); fs.renameSync(f + '.old', f);
      await key('M-g n'); assert.deepEqual([Ed.E.current.file, Ed.E.current.pt], [f, 6]);
    } finally { finish.resolve(); delete files.readForVisit; delete files.tree; }
  });
});
