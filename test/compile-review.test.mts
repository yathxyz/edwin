import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc, type ProcHandler } from './fake-proc.mts';

async function editor(t: TestContext, mode: 'direct' | 'gen') {
  const { Ed, L, EdHost } = freshFrame(mode), root = fs.mkdtempSync(path.join(os.tmpdir(), 'ed-build-review-'));
  const proc = EdHost.proc = fakeProc();
  EdHost.files = { cwd: root, exists: fs.existsSync, resolve: (p: string) => path.resolve(root, p), truename: fs.realpathSync };
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  t.after(() => { Ed.viewStreams.shutdown(); for (const id of proc.running()) proc.kill(id, 'KILL'); fs.rmSync(root, { recursive: true, force: true }); });
  const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
  return { Ed, L, proc, root, keys };
}
for (const mode of ['direct', 'gen'] as const) {
  test(`native start only returns the installed run for its own request (${mode})`, async t => {
    const { Ed, L, proc } = await editor(t, mode);
    const a = await Ed.compile.start('exec sleep 30');
    L.evalText('(set! compilation--start (lambda (request) (compilation--last)))');
    await assert.rejects(Ed.compile.start('echo B'), /request|installed/i);
    assert.ok(Ed.compile.running()); assert.equal(proc.running().length, 1);
    assert.ok(a.kill('KILL')); await a.exit;
  });
  test(`rejecting an uninstalled reply releases only the requested directory (${mode})`, async t => {
    const { Ed, L, proc } = await editor(t, mode);
    const a = await Ed.compile.start('exec sleep 30');
    let closed = 0;
    const open = proc.openCwd;
    proc.openCwd = dir => { const cwd = open(dir); return { ...cwd, close() { ++closed; cwd.close(); } }; };
    L.evalText('(set! compilation--start (lambda (request) (view-stream-open (current-buffer) request)))');
    await assert.rejects(Ed.compile.start('echo no'), /request|installed/);
    assert.equal(closed, 1); assert.ok(a.kill('KILL')); await a.exit;
  });
  test(`interrupt refuses a build whose published buffer was repurposed (${mode})`, async t => {
    const { Ed, L, proc } = await editor(t, mode);
    const signals: string[] = [], kill = proc.kill;
    proc.kill = (id, sig) => { signals.push(sig ?? 'TERM'); return kill(id, sig); };
    const run = await Ed.compile.start('exec sleep 30'), prior = run.buffer.mode;
    run.buffer.mode = 'fundamental-mode';
    try {
      assert.equal(run.kill('INT'), false);
      assert.throws(() => L.evalText('(kill-compilation)'), /owned|published|changed/);
      assert.deepEqual(signals, []);
    } finally { run.buffer.mode = prior; proc.kill = kill; run.kill('KILL'); await run.exit; }
  });
  test(`native repeat uses its published command, not a Scheme-supplied recipe (${mode})`, async t => {
    const { Ed, L, proc } = await editor(t, mode);
    const a = await Ed.compile.start('echo original'); await a.exit;
    L.evalText('(define (compilation--repeat-request) (%compilation-request "echo different"))');
    const b = await Ed.compile.recompile(); await b.exit;
    assert.equal(b.command, a.command); assert.equal(proc.calls.at(-1)?.opts.cwdHandle, proc.calls.find(c => c.argv.at(-1) === a.command)?.opts.cwdHandle);
  });
  test(`a dedicated destination refuses before any user command executes (${mode})`, async t => {
    const { Ed, L, proc } = await editor(t, mode);
    Ed.E.sel.dedicated = true; L.evalText("(set! compilation--display (lambda () 'current-window))");
    const cmd = 'echo should-not-run';
    await assert.rejects(Ed.compile.start(cmd), /dedicated/);
    assert.ok(!proc.calls.some(c => c.argv.includes(cmd))); assert.equal(Ed.getBuffer('*compilation*'), null);
  });
  for (const outcome of ['disconnect', 'stale destination']) test(`a pending preparation leaves input and the previous build live on ${outcome} (${mode})`, { timeout: 5000 }, async t => {
    const { Ed, L, proc, root, keys } = await editor(t, mode);
    L.evalText(`(define input-seen #f) (define-command (mark-input) (set! input-seen #t)) (global-set-key "<f13>" 'mark-input)`);
    const first = await Ed.compile.start('exec sleep 30'), old = proc.calls.at(-1)!.id;
    const spawn = proc.spawn, kill = proc.kill, offered = Promise.withResolvers<number>(), ack = Promise.withResolvers<() => void>();
    let retired = false;
    proc.kill = (id, sig) => { if (id === old) retired = true; return kill(id, sig); };
    proc.spawn = (args, opts, on) => {
      if (!opts.startGate) return spawn(args, opts, on);
      const id = spawn(args, opts, (kind, data) => {
        if (kind === 'prepared') ack.resolve(() => on(kind, data)); else on(kind, data);
      });
      offered.resolve(id); return id;
    };
    const pending = Ed.compile.start('echo unsafe > marker'), held = await offered.promise;
    assert.equal(retired, false, 'spawn is not a preparation acknowledgement');
    const deliver = await ack.promise;
    await keys('<f13>');
    assert.equal(L.evalText('input-seen'), true);
    assert.equal(retired, false);
    if (outcome === 'disconnect') {
      // Drop the ACK and disconnect the held helper. Exit must settle the waiter as a failure.
      assert.ok(proc.kill(held, 'KILL'));
      await assert.rejects(pending, /prepar|ready/i);
    } else {
      L.evalText('(switch-to-buffer "another source")'); deliver();
      await assert.rejects(pending, /route|destination|changed/i);
    }
    assert.equal(retired, false); assert.ok(Ed.compile.running());
    assert.equal(first.buffer.compile.command, first.command); assert.equal(fs.existsSync(path.join(root, 'marker')), false);
    assert.ok(first.kill('KILL')); await first.exit;
  });
  test(`a new build waits until the old group has released its workspace (${mode})`, { timeout: 10000 }, async t => {
    const { Ed, L, proc, root } = await editor(t, mode);
    fs.writeFileSync(path.join(root, 'busy'), '');
    const spawn = proc.spawn, kill = proc.kill, stopping = Promise.withResolvers<void>(); let old!: ProcHandler;
    proc.spawn = (args, opts, on) => { if (args.at(-1) !== 'old fixture') return spawn(args, opts, on); old = on; return -99; };
    proc.kill = (id, sig) => { if (id !== -99) return kill(id, sig); stopping.resolve(); return true; };
    const first = await Ed.compile.start('old fixture');
    L.evalText('(define staged #f) (define stage-proc %compilation-stage!) (set! %compilation-stage! (lambda (s h d) (set! staged s) (stage-proc s h d)))');
    const second = Ed.compile.start('test ! -e busy'); await stopping.promise;
    // Simulate the release acknowledgement independently of the signal being accepted.
    let premature: unknown; try { L.evalText('(%compilation-install! staged)'); } catch (e) { premature = e; }
    await delay(80); fs.unlinkSync(path.join(root, 'busy')); old('exit', { code: null, signal: 'KILL', timedOut: false, truncated: false, groupComplete: true });
    assert.ok(premature, 'the host must refuse publication even if called directly while stopping the old process');
    await first.exit; assert.equal((await (await second).exit).code, 0);
  });
  test(`a failed group barrier never authorizes reuse of the workspace (${mode})`, async t => {
    const { Ed, proc } = await editor(t, mode);
    const spawn = proc.spawn; let end!: ProcHandler;
    proc.spawn = (args, opts, on) => { if (args.at(-1) !== 'old fixture') return spawn(args, opts, on); end = on; return -99; };
    const first = await Ed.compile.start('old fixture');
    end('exit', { code: 0, signal: null, timedOut: false, truncated: false, groupComplete: false, error: 'cannot verify group exit' });
    await first.exit;
    await assert.rejects(Ed.compile.start('echo unsafe'), /group/);
    assert.ok(!proc.calls.some(c => c.argv.includes('echo unsafe')));
  });
  test(`reader setup refusal keeps the previous build and diagnostics (${mode})`, async t => {
    const { Ed, L } = await editor(t, mode); const first = await Ed.compile.start('exec sleep 30');
    const text = first.buffer.text, list = L.evalText('(next-error--state)');
    L.evalText('(set! %compilation-read-in-background (lambda args (user-error "no reader")))');
    await assert.rejects(Ed.compile.start('echo unused'), /no reader/);
    assert.equal(first.buffer.text, text); assert.equal(L.evalText('(next-error--state)'), list);
    assert.ok(Ed.compile.running()); first.kill('KILL'); await first.exit;
  });
  test(`a reader that fails before its first pull cannot retire the old report (${mode})`, async t => {
    const { Ed, L } = await editor(t, mode); const first = await Ed.compile.start('echo first'); await first.exit;
    const before = first.buffer.text;
    L.evalText('(set! compilation--read (lambda (stream) (user-error "failed to initialize reader")))');
    await assert.rejects(Ed.compile.start('echo second'), /reader/);
    assert.equal(first.buffer.text, before);
  });
  test(`a nonblocking compile cannot acquire a later buffer's project (${mode})`, async t => {
    const { Ed, L, proc, root } = await editor(t, mode);
    for (const p of ['one', 'two']) fs.mkdirSync(path.join(root, p, '.git'), { recursive: true });
    Ed.E.current.file = path.join(root, 'one', 'a.c');
    const b = Ed.getBufferCreate('other-project'); b.file = path.join(root, 'two', 'b.c');
    L.evalText('(begin (compile "pwd") (switch-to-buffer "other-project"))'); await Ed.whenIdle();
    const launched = proc.calls.filter(c => c.argv.at(-1) === 'pwd');
    assert.ok(launched.every(c => c.opts.cwd !== path.join(root, 'two')), 'must use original route or refuse');
    const out = Ed.getBuffer('*compilation*'); if (out) assert.equal(out.compile.dir, path.join(root, 'one'));
  });
  test(`compile keeps the origin that asked for its minibuffer arguments (${mode})`, async t => {
    const { Ed, L, root } = await editor(t, mode);
    for (const p of ['one', 'two']) fs.mkdirSync(path.join(root, p, '.git'), { recursive: true });
    Ed.E.current.file = path.join(root, 'one', 'a.c');
    const b = Ed.getBufferCreate('other-project'); b.file = path.join(root, 'two', 'b.c');
    L.evalText('(set! read-minibuffer-string (lambda args (switch-to-buffer "other-project") "pwd"))');
    await assert.rejects(Ed.callInteractively(L.intern('compile')), /origin|changed/i);
    assert.equal(Ed.getBuffer('*compilation*'), null);
  });
  test(`q hides the last compilation window without killing its build (${mode})`, async t => {
    const { Ed, keys, proc } = await editor(t, mode); const a = await Ed.compile.start('exec sleep 30');
    Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === a.buffer));
    await keys('q'); assert.ok(!Ed.windowList().some((w: { buffer: unknown }) => w.buffer === a.buffer));
    assert.ok(Ed.compile.running()); assert.equal(proc.running().length, 1); a.kill('KILL'); await a.exit;
  });
}
