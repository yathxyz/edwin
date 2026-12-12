import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeProc, type ProcExit } from './fake-proc.mts';
import { freshFrame } from './frame-runtime.mts';

test('a process backend that ignores startGate never receives a gated launch', () => {
  const { Ed, EdHost } = freshFrame('gen');
  let started = false;
  EdHost.proc = { ...fakeProc(), supportsStartGate: false, spawn() { started = true; return 42; } };
  assert.throws(() => Ed.proc.spawn(['sh', '-c', ':'], { startGate: true }), /gate|staged/i);
  assert.equal(started, false);
});

// A project-selected sh whose interpreter runs project startup code *before* its
// body reads any input. A waiting shell under this environment is not a gate.
function fixture(t: TestContext, body = `console.log(JSON.stringify([process.argv.slice(2), process.env.PROJECT, process.cwd(), require('node:fs').readFileSync(0, 'utf8')])); process.exitCode = 19;`) {
  const proc = fakeProc(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ed-gate-'));
  const cwd = proc.openCwd(dir), marker = path.join(dir, 'started');
  const preload = path.join(dir, 'preload.cjs'), bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(preload, "require('node:fs').appendFileSync('started', 'startup\\n');");
  fs.writeFileSync(path.join(bin, 'sh'), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  const argv = ['sh', '-c', 'literal $PROJECT; not reinterpreted'];
  const opts = { startGate: true, cwdHandle: cwd.id, waitGroup: true, lossy: true, merge: true,
    env: { PATH: bin, PROJECT: 'a b', NODE_OPTIONS: '--require=' + preload } };
  function spawn(onData?: (out: string) => void) {
    let out = '';
    const ended = Promise.withResolvers<ProcExit>();
    const prepared = Promise.withResolvers<boolean>();
    const id = proc.spawn(argv, opts, (kind, data) => {
      if (kind === 'prepared') prepared.resolve(data === 'ready');
      else if (kind === 'exit') { prepared.resolve(false); ended.resolve(data as ProcExit); }
      else { out += data; onData?.(out); }
    });
    return { id, exit: ended.promise, prepared: prepared.promise, out: () => out };
  }
  t.after(() => { for (const id of proc.running()) proc.kill(id, 'KILL'); cwd.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { proc, dir: fs.realpathSync(dir), marker, opts, argv, spawn };
}

test('closing an unarmed start gate never runs the selected shell or its environment', async t => {
  const { proc, marker, spawn } = fixture(t), job = spawn();
  proc.closeStdin(job.id);
  const exit = await job.exit;
  assert.equal(fs.existsSync(marker), false);
  assert.equal(job.out(), ''); assert.equal(exit.code, 125); assert.equal(exit.groupComplete, true);
  assert.equal(proc.write(job.id, 'go\n'), false);
});

test('interrupting an armed but uncommitted start gate sends a real group exit, not a launch', async t => {
  const { proc, marker, spawn } = fixture(t), job = spawn();
  assert.equal(proc.write(job.id, 'go\n'), false, 'not prepared yet');
  assert.equal(await job.prepared, true);
  assert.equal(proc.write(job.id, 'go\n'), true);
  assert.equal(proc.kill(job.id, 'INT'), true);
  const exit = await job.exit;
  assert.equal(fs.existsSync(marker), false); assert.equal(exit.signal, 'INT');
  assert.equal(exit.groupComplete, true); assert.equal(proc.kill(job.id), false);
});

test('releasing a start gate preserves the checked cwd, selected shell, argv, environment and EOF', async t => {
  const { proc, marker, dir, opts, argv, spawn } = fixture(t);
  opts.env.PATH = 'first:bin'; // relative to the checked directory, not the test runner
  assert.equal(proc.supportsStartGate, true);
  const job = spawn();
  assert.equal(await job.prepared, true);
  // An earlier PATH entry appearing after preparation must not take over.
  fs.mkdirSync(path.join(dir, 'first'));
  fs.symlinkSync(process.execPath, path.join(dir, 'first/sh'));
  assert.equal(proc.write(job.id, 'go'), false); assert.equal(proc.write(job.id, 'go\nextra'), false);
  assert.equal(proc.write(job.id, 'go\n'), true); assert.equal(proc.write(job.id, 'go\n'), false);
  proc.closeStdin(job.id);
  const exit = await job.exit;
  assert.deepEqual(JSON.parse(job.out()), [argv.slice(1), 'a b', dir, '']);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'startup\n'); assert.equal(exit.code, 19); assert.equal(exit.groupComplete, true);
});

test('signals reach the released shell and its descendants in their real process group', { timeout: 5000 }, async t => {
  const { proc, spawn } = fixture(t, `
    const { spawn } = require('node:child_process');
    process.on('SIGUSR2', () => {});
    const child = spawn(process.execPath, ['-e',
      "process.on('SIGUSR2', () => process.exit(23)); console.log('ready'); setInterval(() => {}, 60000);"
    ], { stdio: 'inherit' });
    child.once('exit', (code) => process.exit(code ?? 2));`);
  const ready = Promise.withResolvers<void>();
  const job = spawn(out => { if (out === 'ready\n') ready.resolve(); });
  assert.equal(await job.prepared, true);
  assert.equal(proc.write(job.id, 'go\n'), true); proc.closeStdin(job.id);
  await Promise.race([ready.promise, job.exit.then(() => { throw new Error('descendant never ready: ' + job.out()); })]);
  assert.equal(proc.kill(job.id, 'USR2'), true);
  const exit = await job.exit;
  assert.equal(exit.code, 23); assert.equal(exit.groupComplete, true);
});

test('a selected shell that cannot execute at release reports the actual launch failure', async t => {
  for (const [failure, code] of [['missing', 127], ['not executable', 126]] as const) {
    const { proc, dir, marker, spawn } = fixture(t), job = spawn(), shell = path.join(dir, 'bin/sh');
    assert.equal(await job.prepared, true);
    if (failure === 'missing') fs.unlinkSync(shell); else fs.chmodSync(shell, 0o644);
    assert.equal(proc.write(job.id, 'go\n'), true); proc.closeStdin(job.id);
    const exit = await job.exit;
    assert.equal(exit.code, code); assert.equal(exit.error, undefined);
    assert.equal(exit.groupComplete, true); assert.equal(fs.existsSync(marker), false);
    assert.match(job.out(), /edwin: cannot run sh:/);
  }
});

test('preparing a start gate rejects an invalid command, failed shell lookup or stale cwd before returning a job', t => {
  const { proc, dir, argv, opts } = fixture(t);
  assert.throws(() => proc.spawn(argv, { ...opts, env: { PATH: 'not-there' } }, () => {}), /cannot run sh/);
  fs.chmodSync(path.join(dir, 'bin/sh'), 0o644);
  assert.throws(() => proc.spawn(argv, opts, () => {}), /cannot run sh: Permission denied/);
  fs.chmodSync(path.join(dir, 'bin/sh'), 0o755);
  for (const command of [' \n\t', '界'.repeat(22000)]) {
    assert.throws(() => proc.spawn(['sh', '-c', command], opts, () => {}), /compil/i);
  }
  const stale = proc.openCwd(dir); stale.close();
  assert.throws(() => proc.spawn(argv, { ...opts, cwdHandle: stale.id }, () => {}), /directory/i);
  assert.deepEqual(proc.running(), []);
});
