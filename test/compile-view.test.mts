import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshFrame } from './frame-runtime.mts';
import { fakeProc, type ProcHandler } from './fake-proc.mts';
import type { Edwin } from './headless.mts';

/* An orphan may be a zombie until init reaps it: it cannot execute, even though kill(pid, 0) succeeds. */
function running(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  if (process.platform === 'linux') {
    try { return !fs.readFileSync(`/proc/${pid}/stat`, 'ascii').includes(') Z '); }
    catch (e) { if (['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code!)) return false; throw e; }
  }
  const ps = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (ps.error) throw ps.error;
  assert.ok(ps.status === 0 || ps.status === 1);
  return ps.status === 0 && !ps.stdout.trimStart().startsWith('Z');
}
async function stopped(pid: number) {
  const end = Date.now() + 1500;
  while (running(pid)) { assert.ok(Date.now() < end, `process ${pid} still running`); await delay(5); }
}

for (const mode of ['direct', 'gen'] as const) test(`native compilation view (${mode})`, async t => {
  const { Ed, EdHost: host, L } = freshFrame(mode), proc = host.proc = fakeProc();
  Ed.boot({ host }); await Ed.whenIdle();
  const owner = Ed.E.current, open = (...args: unknown[]) => Ed.callWithEditorIO(L.intern('view-stream-open'), [owner, [L.intern('compile'), ...args]]);
  const next = (s: Edwin, n = 64) => Ed.callWithEditorIO(L.intern('view-stream-next'), [s, n, 4]);
  const firstLine = async (s: Edwin): Promise<string> => {
    for (;;) {
      const [rows, more] = await next(s, 1);
      if (rows.length) { assert.equal(rows[0][2][0], 'output'); return rows[0][2][1]; }
      assert.ok(more, 'expected a line identifying the fixture');
    }
  };
  const close = (s: Edwin) => L.call('view-stream-close!', [s]);
  const state = () => [owner.text, owner.ver, Ed.E.current, Ed.E.sel, L.get('compile-command'), L.call('next-error--state', []), Ed.getBuffer('*compilation*')];
  const before = state();
  t.after(() => { for (const id of proc.running()) proc.kill(id, 'KILL'); });

  await t.test('bad specs, non-local routes and replay cannot acquire work; failed spawn changes no editor state', async () => {
    for (const args of [[], [''], ['echo x', '/tmp'], ['\0'], ['x'.repeat(65_537)]]) await assert.rejects(open(...args));
    owner.directory = { dir: '/project', served: true };
    try { await assert.rejects(open('echo served'), /local route/); } finally { delete owner.directory; }
    host.kind = 'browser'; try { await assert.rejects(open('echo web')); } finally { host.kind = 'node'; }
    const replay = Ed.proc.replay(() => open('echo replay')); await assert.rejects(replay);
    await delay(1);
    assert.equal(proc.calls.length, 0);
    const spawn = proc.spawn;
    proc.spawn = () => { throw new Error('test spawn refused'); };
    try { const s = await open('echo build'); await assert.rejects(next(s), /test spawn refused/); }
    finally { proc.spawn = spawn; }
    assert.deepEqual(state(), before);
  });

  await t.test('open refuses a daemon-served non-shared file, and never probes an SSH file locally', async () => {
    const sync = Ed.sync, hooks = Ed.hooks, n = proc.calls.length;
    Ed.sync = { ...sync, started: true };
    hooks.servedPath = (p: string) => p === '/notes/build';
    host.files = { cwd: '/', resolve: path.resolve, exists: () => false };
    try {
      owner.file = '/notes/build'; assert.ok(!owner.shared);
      assert.throws(() => L.call('view-stream-open', [owner, [L.intern('compile'), 'true']]), /suspending/);
      await assert.rejects(open('echo wrong machine'), /local route/);
      let probes = 0;
      hooks.servedPath = () => { probes++; return false; };
      owner.file = '/ssh:example:/repo/main';
      await assert.rejects(open('echo wrong machine'), /SSH|local route/);
      owner.file = '/local/../ssh:example:/repo/main';
      await assert.rejects(open('echo wrong machine'), /SSH|local route/);
      assert.equal(probes, 0); assert.equal(proc.calls.length, n);
      owner.file = null;
      close(await open('true')); // A known local directory on an attached desktop still works.
      delete hooks.servedPath;
      await assert.rejects(open('true'), /local route/);
    } finally { owner.file = null; delete host.files; delete hooks.servedPath; Ed.sync = sync; }
  });

  await t.test('a temporary symlink cannot relabel a pinned daemon cwd as local', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ed-compile-daemon-')));
    const notes = path.join(root, 'notes'), away = path.join(root, 'away'), local = path.join(root, 'local');
    fs.mkdirSync(notes); fs.mkdirSync(local);
    const sync = Ed.sync;
    Ed.sync = { ...sync, started: true };
    host.files = { cwd: notes };
    Ed.hooks.servedPath = (p: string, canonical = false) => {
      if (canonical) return p === notes;
      // Rebind precisely while an unchecked pathname is resolved. Restore before
      // any identity check: the held directory never belonged to the local route.
      fs.renameSync(notes, away); fs.symlinkSync(local, notes);
      try { return fs.realpathSync(p) === notes; }
      finally { fs.unlinkSync(notes); fs.renameSync(away, notes); }
    };
    try { await assert.rejects(open('true'), /local route/); }
    finally { delete Ed.hooks.servedPath; Ed.sync = sync; delete host.files; fs.rmSync(root, { recursive: true }); }
  });

  await t.test('open selects the project once; replaced cwd cannot run direnv or the shell', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ed-compile-route-')), dir = path.join(tmp, 'project'), sub = path.join(dir, 'src');
    fs.mkdirSync(sub, { recursive: true }); fs.mkdirSync(path.join(dir, '.jj'));
    host.files = { cwd: tmp, resolve: path.resolve, exists: fs.existsSync };
    owner.file = path.join(sub, 'main');
    try {
      const n = proc.calls.length, first = await open('pwd -P');
      try {
        assert.equal(proc.calls.length, n, 'open does not run direnv or the shell');
        fs.mkdirSync(path.join(sub, '.git'));
        const [rows] = await next(first);
        assert.equal(rows[0][2][1], fs.realpathSync(dir));
      } finally { close(first); }
      const command = 'echo substituted > marker';
      for (const swapAt of ['before', 'direnv', 'sh']) {
        const original = `${sub}-${swapAt}`, calls: string[] = [];
        const s = await open(command), spawn = proc.spawn;
        const replaceDirectory = () => { fs.renameSync(sub, original); fs.mkdirSync(sub); };
        if (swapAt === 'before') replaceDirectory();
        proc.spawn = (argv, opts, on) => {
          calls.push(argv[0]);
          if (argv[0] === swapAt) replaceDirectory();
          // A real harmless program in the same cwd as direnv, even without direnv installed.
          return spawn(argv[0] === 'direnv' ? ['true'] : argv, opts, on);
        };
        try {
          await assert.rejects(next(s), /directory|cwd|changed/i);
          assert.deepEqual(calls, swapAt === 'before' ? [] : swapAt === 'direnv' ? ['direnv'] : ['direnv', 'sh']);
          assert.equal(fs.existsSync(path.join(sub, 'marker')), false);
        } finally { proc.spawn = spawn; close(s); fs.rmSync(sub, { recursive: true, force: true }); fs.renameSync(original, sub); }
      }
    } finally { owner.file = null; delete host.files; fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  await t.test('pages contain ordered line fragments and the actual exit status', async () => {
    const s = await open("printf 'one\\ntwo\\ntail'; exit 3"), rows: Edwin[] = [];
    try {
      let more;
      do { const page = await next(s, 1); assert.ok(page[0].length <= 1); rows.push(...page[0]); more = page[1]; } while (more);
      assert.deepEqual(rows.map(r => [r[2][0], r[2][1], r[2][2]]), [
        ['output', 'one', true], ['output', 'two', true], ['output', 'tail', false], ['exit', 3, false],
      ]);
      assert.equal(new Set(rows.map(r => r[0])).size, rows.length);
    } finally { close(s); }
    assert.deepEqual(state(), before);
  });

  await t.test('wide log lines split into reversible, valid UTF-16 fragments', async () => {
    const text = 'x'.repeat(2047) + '𝄞'.repeat(2800), s = await open(`printf '%s\\n' '${text}'`);
    const parts: string[] = []; let ends = 0;
    try {
      let more;
      do {
        const page = await next(s);
        for (const [, , [tag, part, newline]] of page[0]) if (tag === 'output') {
          assert.ok(part.length <= 2048 && part.isWellFormed()); parts.push(part); if (newline) ends++;
        }
        more = page[1];
      } while (more);
      assert.equal(parts.join(''), text); assert.equal(ends, 1);
    } finally { close(s); }
  });

  await t.test('closing a build kills descendants holding its pipe, not an independent compilation', async () => {
    const options = { buffer: owner, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } };
    const peer = Ed.makeFrame(null, options), other = await Ed.compile.start('exec sleep 20');
    const ours = Ed.makeFrame(null, options); Ed.selectFrame(ours);
    const s = await open('sleep 20 & echo $!; wait');
    try {
      const descendant = Number(await firstLine(s));
      Ed.selectFrame(peer); assert.throws(() => close(s));
      Ed.selectFrame(ours);
      const pending = assert.rejects(next(s)); close(s); await pending;
      await stopped(descendant);
      Ed.selectFrame(peer); assert.equal(Ed.compile.running(), true);
      Ed.selectFrame(ours);
    } finally { close(s); other.kill('KILL'); await other.exit; ours.destroy(); peer.destroy(); }
  });

  for (const action of ['close', 'C-g', 'transport loss']) for (const leaderExited of [false, true]) {
    await t.test(`${action} ends the redirected descendant with its leader ${leaderExited ? 'already gone' : 'running'}`, async () => {
      const options = { buffer: owner, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } };
      const peer = Ed.makeFrame(null, options), ours = Ed.makeFrame(null, options);
      Ed.selectFrame(peer);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-group-'));
      const quoted = "'" + dir.replaceAll("'", "'\\''") + "'";
      const pid = Promise.withResolvers<string>();
      const other = Ed.proc.spawn(['sh', '-c', 'echo $$; exec sleep 15'], { onOut: pid.resolve });
      const spawn = proc.spawn, exited = Promise.withResolvers<void>();
      proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
        on(kind, data);
        if (kind === 'exit' && argv[0] === 'sh') exited.resolve();
      });
      let s;
      try {
        const independent = Number(await pid.promise);
        Ed.selectFrame(ours);
        // The grandchild reports its own PID and inherits no compile pipes. Removing the
        // directory also lets a failed test release it without signalling a recorded PID.
        const command = `d=${quoted}; sh -c 'echo $$ > "$1/pid"; while test -d "$1"; do sleep 0.05; done' sh "$d" </dev/null >/dev/null 2>&1 & ` +
          `while ! test -s "$d/pid"; do sleep 0.01; done; echo "$$ $(cat "$d/pid")"; ${leaderExited ? 'exit 7' : 'wait'}`;
        s = await open(command);
        const [leader, descendant] = (await firstLine(s)).split(' ').map(Number);
        if (leaderExited) { await exited.promise; await stopped(leader); }
        else assert.ok(running(leader) && running(descendant));
        const pending = assert.rejects(next(s, 1));
        if (action === 'close') close(s);
        else if (action === 'C-g') Ed.feedKey('C-g', true);
        else { Ed.sync.emit('state', 'online'); Ed.sync.emit('state', 'offline'); }
        await pending;
        if (!leaderExited) await stopped(leader);
        await stopped(descendant);
        assert.ok(running(independent), 'peer process still executes');
      } finally {
        proc.spawn = spawn;
        if (s) close(s);
        fs.rmSync(dir, { recursive: true, force: true });
        other.kill('KILL'); await other.exit;
        ours.destroy(); peer.destroy();
      }
    });
  }

  for (const action of ['C-c C-k', 'kill-buffer', 'disconnect']) {
    await t.test(`the ${action} command path kills its redirected descendant but not another group`, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ed-build-group-')), pid = path.join(tmp, 'pid');
      const independent = Promise.withResolvers<string>();
      const other = Ed.proc.spawn(['sh', '-c', 'echo $$; exec sleep 15'], { onOut: independent.resolve });
      try {
        const peerPid = Number(await independent.promise);
        const command = `sh -c 'echo $$ > \"$1\"; exec sleep 20' sh '${pid}' </dev/null >/dev/null 2>&1 & wait`;
        await Ed.callWithEditorIO(L.intern('compile'), [command]);
        const buf = Ed.windowList().find((w: { buffer: { compile?: { command: string } } }) => w.buffer.compile?.command === command).buffer;
        const end = Date.now() + 2000;
        while (!fs.existsSync(pid) || !fs.readFileSync(pid, 'ascii').trim()) { assert.ok(Date.now() < end); await delay(5); }
        const child = Number(fs.readFileSync(pid, 'ascii'));
        assert.ok(running(child));
        if (action === 'kill-buffer') L.call('kill-buffer', [buf]);
        else if (action === 'disconnect') { Ed.sync.emit('state', 'online'); Ed.sync.emit('state', 'offline'); }
        else {
          Ed.selectWindow(Ed.windowList().find((w: {buffer: unknown}) => w.buffer === buf));
          for (const k of Ed.kbd(action).split(' ')) Ed.feedKey(k);
          await Ed.whenIdle();
        }
        await stopped(child); assert.ok(running(peerPid));
        Ed.setWindowBuffer(owner);
      } finally { other.kill('KILL'); await other.exit; fs.rmSync(tmp, { recursive: true, force: true }); }
    });
  }

  await t.test('close during direnv kills only the owned lookup; late replies launch no shell', async () => {
    const spawn = proc.spawn, kill = proc.kill, kills: number[] = [], argvs: string[][] = [];
    const ready = Promise.withResolvers<void>(); let event!: ProcHandler;
    proc.spawn = (argv, _opts, on) => { argvs.push(Array.from(argv)); event = on; ready.resolve(); return 7901; };
    proc.kill = id => { kills.push(id); return true; };
    try {
      const s = await open('echo LATE'), pending = assert.rejects(next(s)); await ready.promise;
      close(s); event('out', '{"FOO":"late"}'); event('exit', { code: 0, signal: null, truncated: false, timedOut: false });
      await pending; await delay(1);
      assert.deepEqual(argvs, [['direnv', 'export', 'json']]); assert.deepEqual(kills, [7901]);
    } finally { proc.spawn = spawn; proc.kill = kill; }
  });
});

for (const mode of ['direct', 'gen'] as const) test(`interrupt a redirected build group only once (${mode})`, async () => {
  const { Ed, EdHost: host } = freshFrame(mode), proc = host.proc = fakeProc();
  Ed.boot({ host }); await Ed.whenIdle();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ed-build-int-')), peerOut = Promise.withResolvers<string>();
  const other = Ed.proc.spawn(['sh', '-c', 'echo $$; exec sleep 15'], { onOut: peerOut.resolve });
  const kill = proc.kill, signals: string[] = [];
  try {
    const peer = Number(await peerOut.promise);
    for (const shell of ['exit 23', ':']) {
      const pidFile = path.join(dir, 'pid');
      const run = await Ed.compile.start(`trap '' INT; sleep 15 </dev/null >/dev/null 2>&1 & ` +
        `trap '${shell}' INT; echo $! > pid; while :; do wait; done`, dir);
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'ascii').trim()) {
        assert.ok(Date.now() < deadline, 'waiting for redirected descendant'); await delay(5);
      }
      const descendant = Number(fs.readFileSync(pidFile, 'ascii')); fs.unlinkSync(pidFile);
      signals.length = 0;
      proc.kill = (id, sig) => { if (sig) signals.push(sig); return kill(id, sig); };
      assert.equal(run.kill('INT'), true); run.kill('INT');
      const exit = await run.exit;
      assert.deepEqual(signals, shell === ':' ? ['INT', 'KILL'] : ['INT']);
      if (shell !== ':') assert.equal(exit.code, 23);
      assert.equal(exit.groupComplete, true);
      assert.equal(running(descendant), false, 'exit is the group barrier, not just shell exit or EOF');
      assert.ok(running(peer), 'the independent group is untouched');
      assert.equal(run.kill('KILL'), false);
    }
  } finally {
    proc.kill = kill;
    for (const id of proc.running()) proc.kill(id, 'KILL');
    await other.exit; Ed.viewStreams.shutdown(); fs.rmSync(dir, { recursive: true, force: true });
  }
});
