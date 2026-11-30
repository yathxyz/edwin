// edwin --daemon (the edwin-daemon script in nix/edwin.nix), run from the package as a user runs it, each test as a
// throwaway user (HOME and XDG_RUNTIME_DIR under TMPDIR): a start returns once the socket answers; of two starts at
// once one runs edwind and the other exits with status 3; --wait returns once the socket answers and fails after
// its timeout when edwind dies, or at once when it is the service's ExecStartPost and MAINPID has exited; the lock
// is never edwind's; a bad command line (an unknown option, a FILE) is refused with status 2 before anything is
// made, --help prints the usage, and bare edwind says to run edwin --daemon.
// EDWIN_BIN is the package's bin (the edwin-daemon check).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const BIN: string = process.env.EDWIN_BIN || '';
if (!BIN) throw new Error("EDWIN_BIN must name the edwin package's bin directory (the edwin-daemon check sets it)");
/* edwin-daemon's wait for an answer (wait_s). */
const WAIT_S = 30;

interface User { home: string; run: string; sock: string; cfg: string; lock: string; env: NodeJS.ProcessEnv }
const users: User[] = [];
function user(): User {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'u'));
  const run = path.join(home, 'run');
  fs.mkdirSync(run, { mode: 0o700 });
  const u = {
    home, run, sock: path.join(run, 'edwin/edit.sock'), cfg: path.join(run, 'edwin/edwind.json'),
    lock: path.join(home, '.local/state/edwin/edwind.lock'),
    env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: home },
  };
  users.push(u);
  return u;
}

interface Run { code: number | null; out: string; err: string }
/* PROGRAM (in the package's bin) with ARGS as U, to its end. */
function launch(u: User, program: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawn(path.join(BIN, program), args, { env: { ...u.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}
const run = (u: User, program: string, args: string[], env?: NodeJS.ProcessEnv) => finish(launch(u, program, args, env));
function finish(p: ChildProcess): Promise<Run> {
  let out = '', err = '';
  p.stdout!.on('data', d => { out += d; });
  p.stderr!.on('data', d => { err += d; });
  return new Promise(resolve => p.on('close', code => resolve({ code, out, err })));
}

/* Whether something accepts on SOCK now. */
function answers(sock: string): Promise<boolean> {
  return new Promise(resolve => {
    const c = net.connect(sock);
    c.on('connect', () => { c.destroy(); resolve(true); }).on('error', () => resolve(false));
  });
}

/* The live edwinds run with --config CFG (zombies are not). */
function edwinds(cfg: string): number[] {
  const out: number[] = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const argv = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0');
      const i = argv.indexOf('--config');
      if (i < 0 || argv[i + 1] !== cfg || !argv.some(a => a.endsWith('/server/launch.mts'))) continue;
      if (/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${d}/stat`, 'utf8'))) continue;
      out.push(Number(d));
    } catch { /* gone meanwhile */ }
  }
  return out;
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(ok: () => boolean, what: string) {
  const deadline = Date.now() + 20_000;
  while (!ok()) { assert.ok(Date.now() < deadline, what); await sleep(10); }
}

// Observe the package's Node socket probe, not the daemon. Keep real socket
// outcomes; optionally advance the probe clock by each requested retry delay.
function probe(u: User, { virtual = false, paused = false, held = false, holdRetry = false } = {}) {
  const preload = path.join(u.home, 'probe.cjs'), trace = path.join(u.home, 'probes'), release = path.join(u.home, 'release');
  fs.writeFileSync(preload, `
    const [socket, seconds] = process.argv.slice(1);
    if (socket === process.env.EDWIN_TEST_SOCKET && /^\\d+$/.test(seconds)) {
      const fs = require('node:fs'), net = require('node:net'), { EventEmitter } = require('node:events');
      const append = line => fs.appendFileSync(${JSON.stringify(trace)}, line + '\\n');
      const connect = net.connect, timer = setTimeout;
      let elapsed = 0;
      if (${virtual}) {
        Date.now = () => elapsed;
        globalThis.setTimeout = (run, ms) => {
          const retry = () => {
            if (${holdRetry} && !fs.existsSync(${JSON.stringify(release)})) return timer(retry, 10);
            elapsed += ms; run();
          };
          return setImmediate(retry);
        };
      }
      if (${paused}) Date.now = () => 0;
      net.connect = function (...args) {
        if (args[0] !== socket) return connect.apply(this, args);
        append('probe ' + elapsed);
        const result = new EventEmitter();
        const tryConnect = () => {
          if (${held} && !fs.existsSync(${JSON.stringify(release)})) return timer(tryConnect, 10);
          const s = connect.apply(this, args);
          s.once('connect', () => { append('answer'); s.destroy(); result.emit('connect'); });
          s.once('error', err => { append('error'); result.emit('error', err); });
        };
        tryConnect();
        return result;
      };
    }`);
  fs.writeFileSync(trace, '');
  fs.rmSync(release, { force: true });
  return {
    env: { EDWIN_TEST_SOCKET: u.sock, NODE_OPTIONS: `--require=${preload}` },
    lines: () => fs.readFileSync(trace, 'utf8').trim().split('\n'),
    release: () => fs.writeFileSync(release, ''),
  };
}

const flockWaiting = (pid: number): boolean => {
  try {
    const children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean);
    return children.some(child => {
      try {
        const [cmd, mode] = fs.readFileSync(`/proc/${child}/cmdline`, 'utf8').split('\0');
        return path.basename(cmd) === 'flock' && mode === '-w';
      } catch { return false; }
    });
  } catch { return false; }
};

function assertProbedToDeadline(observed: string[]) {
  const probes = observed.filter(line => line.startsWith('probe ')).map(line => Number(line.slice(6)));
  assert.equal(probes[0], 0);
  assert.equal(probes.at(-1), WAIT_S * 1000, 'probe until the configured deadline');
  assert.equal(probes.length, WAIT_S * 1000 / 20 + 1, 'one attempt per retry interval');
  assert.ok(probes.every((time, i) => time === i * 20));
}
/* Stops every edwind with --config CFG and waits until each has exited: a stopping edwind unlinks the socket last,
   which would take a new edwind's socket away. */
async function stop(cfg: string) {
  for (const pid of edwinds(cfg)) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  const end = Date.now() + 20000;
  while (edwinds(cfg).length) {
    assert.ok(Date.now() < end, `an edwind with ${cfg} did not stop`);
    await sleep(20);
  }
}
/* Whether the lock file is free: flock -n takes it at once. */
const lockFree = (u: User) => spawnSync('flock', ['-n', u.lock, 'true']).status === 0;
/* Whether process PID holds a descriptor of FILE. */
function holds(pid: number, file: string): boolean {
  const dir = `/proc/${pid}/fd`;
  return fs.readdirSync(dir).some(fd => { try { return fs.readlinkSync(path.join(dir, fd)) === file; } catch { return false; } });
}

after(async () => { for (const u of users) await stop(u.cfg); });

test('edwin --daemon returns once the socket answers; edwind never holds the lock', async () => {
  const u = user();
  const r = await run(u, 'edwin', ['--daemon']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^edwin: edwind started \(log: /m);
  assert.ok(await answers(u.sock), 'the socket answers when edwin --daemon returns');
  const pids = edwinds(u.cfg);
  assert.equal(pids.length, 1);
  assert.ok(!holds(pids[0], u.lock), 'edwind holds no descriptor of the lock');
  assert.ok(lockFree(u), 'the lock is free once the start has returned');
  // An edwind that answers at once: refused with status 1, as before.
  const again = await run(u, 'edwin', ['--daemon']);
  assert.equal(again.code, 1);
  assert.match(again.err, /an edwind already runs on /);
  const p = probe(u, { virtual: true });
  const w = await run(u, 'edwin-daemon', ['--wait'], p.env);
  assert.equal(w.code, 0, w.err);
  assert.deepEqual(p.lines(), ['probe 0', 'answer'], '--wait accepts a listening daemon on the first probe');
  assert.equal(edwinds(u.cfg).length, 1);
  await stop(u.cfg);
});

test('`edwin --daemon && edwinclient -e 1` succeeds 100 times in a row', async () => {
  const u = user();
  for (let i = 0; i < 100; i++) {
    const r = await finish(spawn('bash', ['-c', `"$B/edwin" --daemon && "$B/edwinclient" -e 1`],
      { env: { ...u.env, B: BIN }, stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.equal(r.code, 0, `run ${i + 1}: ${r.err}`);
    assert.equal(r.out, '1\n', `run ${i + 1}`);
    await stop(u.cfg);
  }
});

test('two starts at once give one edwind and one exit with status 3', async () => {
  const u = user();
  for (let i = 0; i < 5; i++) {
    const gate = probe(u, { held: true });
    const first = run(u, 'edwin', ['--daemon'], gate.env);
    await until(() => gate.lines().includes('probe 0'), 'the first start did not reach its readiness probe');
    const second = launch(u, 'edwin', ['--daemon']), loser = finish(second);
    try {
      await until(() => flockWaiting(second.pid!) || second.exitCode !== null, 'the second start did not reach the lock');
      assert.ok(flockWaiting(second.pid!), 'the second start never waited for the held lock');
    }
    finally { gate.release(); }
    const rs = await Promise.all([first, loser]);
    assert.deepEqual(rs.map(r => r.code), [0, 3], rs.map(r => r.err).join(''));
    assert.match(rs[1].err, /another start started the edwind on /);
    assert.ok(await answers(u.sock));
    assert.equal(edwinds(u.cfg).length, 1, `round ${i + 1}`);
    assert.ok(lockFree(u));
    await stop(u.cfg);
  }
});

test("the user service's start (--fg-daemon) and edwin --daemon give one edwind", async () => {
  const u = user();
  const gate = probe(u, { held: true });
  const fg = launch(u, 'edwin', ['--fg-daemon'], gate.env);
  const ended = finish(fg);
  await until(() => gate.lines().includes('probe 0'), 'the service never reached its readiness probe');
  const bg = launch(u, 'edwin', ['--daemon']), result = finish(bg);
  try {
    await until(() => flockWaiting(bg.pid!) || bg.exitCode !== null, 'the background start did not reach the lock');
    assert.ok(flockWaiting(bg.pid!), 'the background start never waited for the held lock');
  }
  finally { gate.release(); }
  const r = await result;
  assert.equal(r.code, 3, r.err);
  assert.ok(await answers(u.sock));
  assert.deepEqual(edwinds(u.cfg), [fg.pid], 'the one edwind is the service start (exec keeps its pid)');
  assert.ok(!holds(fg.pid!, u.lock), 'the foreground edwind holds no descriptor of the lock');
  // The helper that kept the lock lets it go once edwind answers.
  const end = Date.now() + 5000;
  while (!lockFree(u)) { assert.ok(Date.now() < end, 'the lock stayed held after edwind answered'); await sleep(20); }
  fg.kill('SIGTERM');
  assert.equal((await ended).code, 0);
});

test('--wait returns only once the socket answers', { timeout: 30000 }, async t => {
  const u = user();
  const p = probe(u, { paused: true });
  const waiter = launch(u, 'edwin-daemon', ['--wait'], p.env), pending = finish(waiter);
  t.after(() => { waiter.kill(); });
  await until(() => p.lines().includes('error'), '--wait never checked the absent socket');
  const fg = spawn(path.join(BIN, 'edwin'), ['--fg-daemon'], { env: u.env, stdio: 'ignore' });
  t.after(() => { fg.kill('SIGTERM'); });
  const exited = new Promise(r => fg.on('exit', r));
  const w = await pending;
  assert.equal(w.code, 0, w.err);
  assert.equal(p.lines().at(-1), 'answer', 'a later socket probe succeeded before --wait returned');
  assert.ok(await answers(u.sock), 'the socket answers when --wait returns');
  fg.kill('SIGTERM');
  await exited;
});

test('a start and --wait fail after the timeout when edwind dies', async () => {
  // edwind refuses a socket directory that is not mode 700, after it has started: it exits with status 1.
  const bg = user(), fgu = user();
  for (const u of [bg, fgu]) { fs.mkdirSync(path.join(u.run, 'edwin')); fs.chmodSync(path.join(u.run, 'edwin'), 0o755); }
  const fg = spawn(path.join(BIN, 'edwin'), ['--fg-daemon'], { env: fgu.env, stdio: 'ignore' });
  const fgCode = new Promise<number | null>(r => fg.on('exit', r));
  const spawning = probe(bg, { virtual: true }), waiting = probe(fgu, { virtual: true });
  const [start, wait] = await Promise.all([run(bg, 'edwin', ['--daemon'], spawning.env), run(fgu, 'edwin-daemon', ['--wait'], waiting.env)]);
  assert.equal(start.code, 1);
  assert.match(start.err, new RegExp(`the edwind started did not answer on .* within ${WAIT_S} s \\(log: `));
  assertProbedToDeadline(spawning.lines());
  assert.equal(wait.code, 1);
  assert.match(wait.err, new RegExp(`no edwind answered on .* within ${WAIT_S} s`));
  assertProbedToDeadline(waiting.lines());
  assert.equal(await fgCode, 1);
  const log = path.join(bg.home, '.local/state/edwin/edwind.log');
  await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('has mode 755, not 700') && !edwinds(bg.cfg).length,
    'the actual edwind did not exit for the bad socket directory');
  assert.ok(lockFree(bg), 'a start whose edwind died leaves the lock free');
  assert.match(fs.readFileSync(log, 'utf8'), /has mode 755, not 700/);
});

test("--wait as the service's ExecStartPost fails at once when the service's edwind (MAINPID) dies", { timeout: 30000 }, async t => {
  // systemd sets MAINPID for ExecStartPost; without this a crashing edwind held each start for WAIT_S and the
  // unit never reached its start limit.
  const u = user();
  fs.mkdirSync(path.join(u.run, 'edwin'));
  fs.chmodSync(path.join(u.run, 'edwin'), 0o755);
  // Keep the service PID alive until the first refusal; exec then keeps that
  // same PID while starting a real edwind that must exit for the bad mode.
  const fg = spawn('bash', ['-c', 'read -r _; exec "$1" --fg-daemon', 'edwin-mainpid', path.join(BIN, 'edwin')],
    { env: u.env, stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => { fg.kill('SIGTERM'); });
  const fgCode = new Promise<number | null>(r => fg.on('exit', r));
  const p = probe(u, { virtual: true, holdRetry: true });
  const waiter = launch(u, 'edwin-daemon', ['--wait'], { ...p.env, MAINPID: String(fg.pid) }), pending = finish(waiter);
  t.after(() => { waiter.kill(); });
  await until(() => p.lines().includes('error'), '--wait did not find the socket absent while MAINPID was alive');
  assert.equal(fg.exitCode, null);
  fg.stdin.end('\n');
  assert.equal(await fgCode, 1);
  p.release();
  const w = await pending;
  assert.equal(w.code, 1);
  assert.match(w.err, new RegExp(`^edwin: the service's edwind \\(pid ${fg.pid}\\) exited before it answered on `));
  assert.deepEqual(p.lines(), ['probe 0', 'error', 'probe 20', 'error'], 'stop on the first refusal after MAINPID exits');
  // A MAINPID that is alive is waited on as before: the socket answers and --wait returns 0.
  const v = user();
  const ok = spawn(path.join(BIN, 'edwin'), ['--fg-daemon'], { env: v.env, stdio: 'ignore' });
  const okExit = new Promise(r => ok.on('exit', r));
  const a = await run(v, 'edwin-daemon', ['--wait'], { MAINPID: String(ok.pid) });
  assert.equal(a.code, 0, a.err);
  assert.ok(await answers(v.sock));
  ok.kill('SIGTERM');
  await okExit;
  // Only a process id is taken.
  for (const bad of ['0', 'x1', '-1']) {
    const b = await run(v, 'edwin-daemon', ['--wait'], { MAINPID: bad });
    assert.equal(b.code, 2, `MAINPID=${bad}`);
    assert.match(b.err, /^edwin: MAINPID is not a process id: /, `MAINPID=${bad}`);
  }
});

test('with EDWIND_CONFIG a start waits on the socket the config names', async () => {
  const u = user();
  const sock = path.join(u.home, 'own/edit.sock');
  fs.mkdirSync(path.dirname(sock), { mode: 0o700 });
  fs.mkdirSync(path.join(u.home, 'notes'));
  const cfg = path.join(u.home, 'edit.json');
  fs.writeFileSync(cfg, JSON.stringify({ socket: sock, notesDir: path.join(u.home, 'notes') }));
  u.cfg = cfg;
  const r = await run(u, 'edwin', ['--daemon'], { EDWIND_CONFIG: cfg });
  assert.equal(r.code, 0, r.err);
  assert.ok(await answers(sock));
  const w = await run(u, 'edwin-daemon', ['--wait'], { EDWIND_CONFIG: cfg });
  assert.equal(w.code, 0, w.err);
  await stop(cfg);
  // A config edwind would refuse is refused before anything starts, in edwind's words.
  const bad = path.join(u.home, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({ socket: sock, notesDir: path.join(u.home, 'notes'), bogus: 1 }));
  const b = await run(u, 'edwin', ['--daemon'], { EDWIND_CONFIG: bad });
  assert.equal(b.code, 1);
  assert.match(b.err, /^edwin: .*bad\.json: unknown field "bogus"$/m);
  assert.ok(!(await answers(sock)));
});

/* Nothing of the daemon's was made or started for U: no edwind, no socket, no run directory, no state, no lock. */
async function untouched(u: User, what: string) {
  assert.equal(edwinds(u.cfg).length, 0, `${what}: an edwind runs`);
  assert.ok(!(await answers(u.sock)), `${what}: the socket answers`);
  assert.ok(!fs.existsSync(path.join(u.run, 'edwin')), `${what}: the run directory was made`);
  assert.ok(!fs.existsSync(path.join(u.home, '.local')), `${what}: the state directory (and its lock) was made`);
}

test('edwin-daemon and edwin --daemon refuse an unknown option, or both modes, with the usage and status 2', async () => {
  for (const [program, args] of [
    ['edwin-daemon', ['--bogus']], ['edwin', ['--daemon', '--bogus']], ['edwin', ['--fg-daemon', '-x']],
    ['edwin-daemon', ['--fg', '--wait']], ['edwin', ['--fg-daemon', '--wait']], ['edwin-daemon', ['--wait', '--']],
  ] as [string, string[]][]) {
    const u = user(), what = [program, ...args].join(' ');
    const r = await run(u, program, args);
    assert.equal(r.code, 2, `${what}: ${r.err}`);
    assert.match(r.err, /^edwin: (unknown option |give one of --fg and --wait)/, what);
    assert.match(r.err, /^Usage: edwin-daemon \[--fg \| --wait\]/m, what);
    assert.equal(r.out, '', what);
    await untouched(u, what);
  }
});

test('edwin-daemon --help and edwin --daemon --help print the usage and start nothing', async () => {
  for (const [program, args] of [
    ['edwin-daemon', ['--help']], ['edwin-daemon', ['-h']], ['edwin', ['--daemon', '--help']], ['edwin', ['--fg-daemon', '-h']],
  ] as [string, string[]][]) {
    const u = user(), what = [program, ...args].join(' ');
    // Even with no XDG_RUNTIME_DIR and an EDWIND_CONFIG that does not exist: the line is read before either.
    const r = await run(u, program, args, { XDG_RUNTIME_DIR: undefined, EDWIND_CONFIG: path.join(u.home, 'none.json') });
    assert.equal(r.code, 0, `${what}: ${r.err}`);
    assert.match(r.out, /^Usage: edwin-daemon \[--fg \| --wait\]/, what);
    assert.match(r.out, /edit them with edwinclient FILE/, what);
    assert.equal(r.err, '', what);
    await untouched(u, what);
  }
});

test('edwin --daemon FILE refuses the file rather than dropping it', async () => {
  for (const args of [['--daemon', 'a.txt'], ['--fg-daemon', 'a.txt'], ['--daemon', '+3', 'a.txt'], ['--daemon', '-']]) {
    const u = user(), what = ['edwin', ...args].join(' ');
    const r = await run(u, 'edwin', args);
    assert.equal(r.code, 2, `${what}: ${r.err}`);
    assert.match(r.err, /^edwin: the daemon opens no files \((a\.txt|\+3|-)\); once it runs, edit them with edwinclient FILE$/m, what);
    assert.ok(!fs.existsSync(path.join(u.home, 'a.txt')), `${what}: the file was made`);
    await untouched(u, what);
  }
  // edwin-daemon itself, which edwin hands the rest of the line to, refuses it alike.
  const u = user();
  const r = await run(u, 'edwin-daemon', ['--wait', 'a.txt']);
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /^edwin: the daemon opens no files \(a\.txt\)/m);
  await untouched(u, 'edwin-daemon --wait a.txt');
});

test('bare edwind says how to start one; --help prints the usage; a bad line is refused with status 2', async () => {
  const u = user();
  const bare = await run(u, 'edwind', []);
  assert.equal(bare.code, 2, bare.err);
  assert.match(bare.err, /^edwind: no --config PATH\. To start your own edwind, run `edwin --daemon`/);
  assert.match(bare.err, /^Usage: edwind --config PATH /m);
  assert.equal(bare.out, '');
  for (const h of ['--help', '-h']) {
    const r = await run(u, 'edwind', [h]);
    assert.equal(r.code, 0, `${h}: ${r.err}`);
    assert.match(r.out, /^Usage: edwind --config PATH \[--check \| --export DIR \| --write-roots \| --primitives\]/, h);
    assert.match(r.out, /`edwin --daemon`/, h);
    assert.equal(r.err, '', h);
  }
  // --help wins over a config that is not there: nothing is read or started.
  const hc = await run(u, 'edwind', ['--config', path.join(u.home, 'none.json'), '--help']);
  assert.equal(hc.code, 0, hc.err);
  assert.match(hc.out, /^Usage: edwind /);
  for (const [args, why] of [
    [['--bogus'], /^edwind: unknown option --bogus$/m],
    [['--config', path.join(u.home, 'x.json'), '--bogus'], /^edwind: unknown option --bogus$/m],
    [['--config'], /^edwind: --config needs a path$/m],
    [['--config', path.join(u.home, 'x.json'), '--export'], /^edwind: --export needs a directory$/m],
    [['a.txt'], /^edwind: no file arguments \(a\.txt\); edit files with edwinclient FILE$/m],
  ] as [string[], RegExp][]) {
    const r = await run(u, 'edwind', args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, why, args.join(' '));
    assert.match(r.err, /^Usage: edwind --config PATH /m, args.join(' '));
    assert.equal(r.out, '', args.join(' '));
  }
  await untouched(u, 'edwind');
});
