// compile (src/compile.ts): a shell command's output streamed into *compilation*, the line that says how it
// ended, recompile with the same command and directory, kill-compilation, the cap on lines, and the refusals
// (a web frame, no host.proc, the image's replay); the places errors name; grep (M-s g) with rg into *grep*. Headless Edwin on the Node host, with the desktop
// program's host.proc stood in by fake-proc.mts (sh, seq, printf and sleep from PATH).
// One Edwin per process, so the cases run in order.
// Run: node --test test/compile.test.mts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc, ProcHandler } from './fake-proc.mts';
import { assertCpuScaling } from './work-cost.mts';
import { freshFrame } from './frame-runtime.mts';

const proc = fakeProc();
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown };
host.proc = proc;
const Ed: Edwin = loadEdwin(host);
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
const { EdHistory: history } = globalThis as unknown as { EdHistory: Edwin };
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
const type = async (s: string) => { for (const ch of s) Ed.feedKey(ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch); await Ed.whenIdle(); };
L.evalText('(set! corfu-auto #f)');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-compile-'));
after(() => { for (const id of proc.running()) proc.kill(id, 'KILL'); fs.rmSync(root, { recursive: true, force: true }); });

const until = async (cond: () => unknown, what: string, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = cond(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for ' + what); await new Promise(r => setTimeout(r, 10)); } };
/* Deliver exact host chunks and exit independently, without relying on shell or pipe scheduling. */
async function controlledRun(start: () => Promise<Edwin>) {
  const spawn = proc.spawn;
  let event!: ProcHandler;
  proc.spawn = (argv, opts, on) => {
    if (argv[0] !== 'sh') return spawn(argv, opts, on);
    event = on;
    return -1;
  };
  try {
    const run = await start();
    return {
      run,
      chunk: (s: string) => event('out', s),
      finish: () => { event('exit', { code: 0, signal: null, timedOut: false, truncated: false, groupComplete: true }); return run.exit; },
    };
  } finally { proc.spawn = spawn; }
}
const buf = () => Ed.getBuffer('*compilation*');
const text = (): string => buf().text;
/* The output: what lies between the header (four lines) and the status line. */
const output = () => text().split('\n').slice(4).join('\n');
const shellCallsSince = (n: number) => proc.calls.slice(n).filter(call => call.argv[0] === 'sh');
const STATUS = (what: string) => new RegExp(`\\n\\n${what} at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d, duration \\d+\\.\\d\\d s\\n$`);
const isProcErr = (e: unknown) => L.S.conditionIs(e, 'process-error');
const scratch = () => { Ed.deleteOtherWindows(); Ed.setWindowBuffer(Ed.getBufferCreate('*compile-scratch*')); };
/* The test explicitly releases the second write after seeing the first. */
const gate = (name: string) => {
  const file = path.join(root, name);
  return { wait: `while [ ! -e '${file}' ]; do sleep 0.01; done`, open: () => fs.writeFileSync(file, '') };
};

test('the output streams into *compilation* as it comes; the last line says it finished', async () => {
  scratch();
  const second = gate('second');
  const command = `echo one; ${second.wait}; echo two >&2`;
  const c = await Ed.compile.start(command, root);
  const call = proc.calls[proc.calls.length - 1];
  assert.deepEqual(call.argv, ['sh', '-c', command], 'a shell line, run by sh');
  assert.equal(c.dir, root); assert.ok(call.opts.cwdHandle);
  assert.equal(call.opts.merge, true); assert.equal(call.opts.lossy, true); assert.equal(call.opts.env!.TERM, 'dumb');
  assert.equal(call.opts.maxBytes, undefined, 'a long build is not killed for its output');
  await until(() => text().includes('one\n'), 'the first line');
  assert.ok(Ed.compile.running() && proc.running().length === 1, 'the first line is shown while the command still runs');
  assert.ok(!output().includes('two'));
  second.open();
  const x = await c.exit;
  assert.equal(x.code, 0);
  const lines = text().split('\n');
  assert.equal(lines[0], `-*- mode: compilation; default-directory: "${root}/" -*-`);
  assert.match(lines[1], /^Compilation started at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.equal(lines[2], ''); assert.equal(lines[3], command);
  assert.match(output(), /^one\ntwo\n/, 'the error is in the output, in order');
  assert.match(text(), STATUS('Compilation finished'));
  assert.equal(E.echo, 'Compilation finished');
  const b = buf();
  assert.equal(b.mode, 'compilation-mode'); assert.equal(b.readOnly, true); assert.equal(b.modified, false);
  assert.equal(E.current.name, '*compile-scratch*', 'shown in another window, not selected');
  assert.ok(Ed.windowList().some((w: { buffer: unknown }) => w.buffer === b));
  assert.deepEqual(b.compile, { command, dir: root });
  assert.equal(Ed.compile.running(), false); assert.equal(c.kill(), false, 'an ended compilation takes no signal');
});

test('SPC c c reads the command, offering the last one; g r runs it again in the same directory', async t => {
  scratch();
  L.evalText('(set! compile-command "")');
  host.files = { cwd: root, exists: (p: string) => fs.existsSync(p), resolve: (p: string) => path.resolve(root, p) };
  t.after(() => { delete host.files; });
  await keys('SPC c c'); await type('echo built; exit 2\n');
  await until(() => !Ed.compile.running() && STATUS('Compilation exited abnormally with code 2').test(text()), 'the status line');
  assert.equal(E.echo, 'Compilation exited abnormally with code 2');
  assert.equal(L.get('compile-command'), 'echo built; exit 2', 'the next compile offers it');
  const first = proc.calls[proc.calls.length - 1];
  assert.equal(buf().compile.dir, root, 'a buffer with no file: the program\'s directory');
  /* g r in *compilation*, from another directory: the same argv and directory. */
  const n = proc.calls.length;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === buf()));
  await keys('g r');
  await until(() => shellCallsSince(n).length > 0 && !Ed.compile.running() && /Compilation exited abnormally/.test(text()), 'the rerun');
  assert.deepEqual(shellCallsSince(n).map(c => [c.argv, c.opts.cwdHandle]), [[first.argv, first.opts.cwdHandle]], 'one rerun in the same pinned directory');
  assert.equal(output().match(/built/g)!.length, 1, 'the buffer starts again');
  /* RET on an output line changes nothing; q leaves it, as in special-mode buffers. */
  const shown = text();
  await keys('G k RET');
  assert.equal(E.current, buf()); assert.equal(text(), shown);
  await keys('q');
  assert.notEqual(E.current, buf());
});

test(':make runs the command SPC c c offers, and with arguments make', async t => {
  scratch();
  host.files = { cwd: root, exists: (p: string) => fs.existsSync(p), resolve: (p: string) => path.resolve(root, p) };
  t.after(() => { delete host.files; });
  L.evalText('(set! compile-command "echo made")');
  for (const [line, command] of [['make', 'echo made'], ['make --version all', 'make --version all']]) {
    const n = proc.calls.length;
    await keys(':'); await type(line + '\n');
    await until(() => shellCallsSince(n).length > 0 && !Ed.compile.running() && /Compilation (finished|exited)/.test(text()), line);
    assert.equal(L.get('compile-command'), command);
    assert.match(text(), new RegExp(`^${command}$`, 'm'));
  }
  E.current.file = path.join(root, "it's a.c");
  try {
    const n = proc.calls.length;
    await keys(':'); await type('make -n %:r.o\n');
    await until(() => shellCallsSince(n).length > 0 && !Ed.compile.running(), 'make %');
    assert.equal(L.get('compile-command'), `make -n '${path.join(root, "it'\\''s a")}'.o`);
  } finally { E.current.file = null; }
});

test('the project is the nearest directory up with a .git or a .jj, else the file\'s directory', async () => {
  const proj = path.join(root, 'proj'), sub = path.join(proj, 'src', 'deep'), lone = path.join(root, 'lone');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true }); fs.mkdirSync(sub, { recursive: true }); fs.mkdirSync(lone);
  const jj = path.join(root, 'jjrepo'); fs.mkdirSync(path.join(jj, '.jj'), { recursive: true }); fs.mkdirSync(path.join(jj, 'lib'));
  host.files = { cwd: root, exists: (p: string) => fs.existsSync(p), resolve: (p: string) => path.resolve(root, p) };
  try {
    const at = async (file: string) => {
      scratch(); E.current.file = file;
      const c = await Ed.compile.start('true'); await c.exit; E.current.file = null; return c.dir;
    };
    assert.equal(await at(path.join(sub, 'main.rs')), proj);
    assert.equal(await at('proj/src/lib.rs'), proj, 'a relative name is resolved first');
    assert.equal(await at(path.join(jj, 'lib', 'x.nix')), jj);
    assert.equal(await at(path.join(lone, 'a.py')), lone);
  } finally { delete host.files; }
});

test('compile and local grep refuse SSH file, Dired, run and explicit directories', async () => {
  scratch();
  const b = E.current, remote = '/ssh:host:/project', n = proc.calls.length, accesses: string[] = [];
  Ed.hooks.remoteFiles = {
    isPath: (p: string | null) => p?.startsWith('/ssh:'), parent: () => remote,
    pinDirectory: () => () => true,
    list: async (dir: string) => ({ dir, home: '', entries: [] }),
  };
  host.files = {
    cwd: root, resolve: (p: string) => { accesses.push(p); return p; },
    exists: (p: string) => { accesses.push(p); return false; },
  };
  const denied = (e: unknown) => isProcErr(e) && /SSH directory/.test(Ed.errorText(e));
  let listing: Edwin;
  try {
    b.file = `${remote}/source`;
    await assert.rejects(Ed.compile.start('true'), denied);
    b.file = null;
    await Ed.callWithEditorIO(L.intern('dired'), [remote]);
    listing = E.current;
    assert.equal(listing.mode, 'dired-mode');
    await assert.rejects(Ed.compile.grep('true'), denied);
    Ed.setWindowBuffer(b); b.compile = { dir: remote };
    await assert.rejects(Ed.compile.start('true'), denied);
    await assert.rejects(Ed.compile.grep('true', remote), denied);
    assert.deepEqual(accesses, [], 'SSH paths never reach the local file system');
    assert.equal(proc.calls.length, n, 'no local command started');
  } finally {
    if (listing) L.call('kill-buffer', [listing]);
    b.file = null; delete b.compile; delete Ed.hooks.remoteFiles; delete host.files;
  }
});

test('kill-compilation (C-c C-k) interrupts it; the last line says so', async () => {
  scratch();
  await Ed.compile.start('echo started; exec sleep infinity', root);
  await until(() => output().startsWith('started\n'), 'the child output');
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === buf()));
  await keys('C-c C-k');
  await until(() => !Ed.compile.running(), 'the end');
  assert.match(text(), STATUS('Compilation interrupted'));
  assert.deepEqual(proc.running(), []);
  assert.throws(() => L.call('kill-compilation', []), /No compilation is running/);
});

test('a new compilation replaces a running one: the old child is killed and its late output never shows', async () => {
  scratch();
  const old = await controlledRun(() => Ed.compile.start('old build', root));
  let killed: string | undefined;
  const kill = proc.kill;
  proc.kill = (id, signal) => {
    if (id !== -1) return kill(id, signal);
    killed = signal;
    queueMicrotask(() => { old.chunk('OLD\n'); void old.finish(); });
    return true;
  };
  try { await (await Ed.compile.start('echo NEW', root)).exit; } finally { proc.kill = kill; }
  assert.equal(killed, 'KILL');
  assert.ok(text().includes('NEW')); assert.ok(!text().includes('OLD'));
  assert.equal(text().match(/^Compilation /gm)!.length, 2, 'one started line and one status line');
  assert.match(text(), STATUS('Compilation finished'));
});

const DROPPED = '[Earlier output dropped: the last 20000 lines and 4 MiB are kept]';
/* The output below the line that says some was dropped. */
const kept = () => { const o = output(); assert.ok(o.startsWith(DROPPED + '\n'), 'a line says output was dropped'); return o.slice(DROPPED.length + 1); };
/* What the edit log of *compilation* holds, in characters. */
const logChars = () => buf().log.reduce((n: number, e: { del: string; ins: string }) => n + e.del.length + e.ins.length, 0);

test('past 20000 lines the oldest go, below the header; a line there says so', async () => {
  scratch();
  const c = await Ed.compile.start('seq 1 25000', root);
  await c.exit;
  const out = kept().split('\n');
  assert.equal(out[0], '5001'); assert.equal(out[19999], '25000'); assert.equal(out[20000], '');
  assert.match(text(), STATUS('Compilation finished'));
  assert.ok(text().startsWith('-*- mode: compilation;'), 'the header stays');
  assert.equal(text().split(DROPPED).length, 2, 'said once');
  assert.deepEqual([history.nodes(buf()).length, buf().modified], [1, false], 'no undo history kept');
});

test('output with no newlines is bounded too: at most 4 MiB of it is kept', async () => {
  scratch();
  const c = await Ed.compile.start("head -c 6000000 /dev/zero | tr '\\0' x; echo; echo tail", root);
  await c.exit;
  const b = buf(), head = text().indexOf('\n', text().indexOf('tr ')) + 1;
  assert.ok(text().startsWith('-*- mode: compilation;'), 'the header stays');
  assert.ok(b.rope.length - head <= 4 * 1024 * 1024 + 300, `kept ${b.rope.length - head}`);
  assert.match(kept(), /^(x*\n)?tail\n/); assert.match(text(), STATUS('Compilation finished'));
  assert.deepEqual([history.nodes(b).length, b.modified], [1, false]);
});

test('a line longer than 4 MiB is cut mid-line: its last 4 MiB stay', async () => {
  scratch();
  const c = await Ed.compile.start("head -c 5000000 /dev/zero | tr '\\0' x; echo", root);
  await c.exit;
  const out = kept();
  const xs = out.match(/^x*/)![0].length;
  assert.ok(xs > 4 * 1024 * 1024 - 64 * 1024 && xs <= 4 * 1024 * 1024, `kept ${xs} of the line`);
  assert.match(out.slice(xs), /^\n\nCompilation finished/);
});

/* A flood: the batch and the buffer's edit log stay bounded, so memory does too, whether *compilation* is
   selected (its last command's version is a floor of the log) or only shown. */
for (const selected of [false, true]) test(`a flood keeps the edit log bounded (*compilation* ${selected ? 'selected' : 'not selected'})`, async () => {
  scratch();
  await (await Ed.compile.start('true', root)).exit;
  if (selected) { Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === buf())); await keys('G'); }
  let most = 0;
  const watch = setInterval(() => { if (buf()) most = Math.max(most, logChars()); }, 5);
  try {
    const c = await Ed.compile.start("yes 'line of output 1234567890' | head -c 60000000", root);
    assert.equal((await c.exit).code, 0);
  } finally { clearInterval(watch); }
  most = Math.max(most, logChars());
  assert.ok(most <= 3 * 4 * 1024 * 1024, `the log held ${most} characters`);
  const out = kept().split('\n');
  assert.equal(out[0], 'line of output 1234567890'); assert.ok(out.length <= 20000 + 4, `${out.length} lines kept`);
  assert.match(text(), STATUS('Compilation finished'));
  if (selected) assert.equal(E.current, buf());
});

test('escapes are dropped, a carriage return starts its line again, bytes that are not UTF-8 shown as U+FFFD, stdin closed', async t => {
  scratch();
  const c = await Ed.compile.start("printf '\\033[1;31merror\\033[0m: \\377 bad\\r\\n'; printf '\\033]0;title\\007ok\\n'; cat; echo after-stdin", root);
  assert.equal((await c.exit).code, 0);
  assert.equal(output().split('\n\n')[0], 'error: � bad\nok\nafter-stdin');
  const shows = async (cmd: string, want: string) => {
    await (await Ed.compile.start(cmd, root)).exit;
    assert.equal(output().split('\n\n')[0], want, cmd);
  };
  await shows("printf '10%%\\r50%%\\r100%%\\n'; echo next", '100%\nnext');
  /* A \r in a later batch starts the line already shown again; a \r\n split between batches is a newline. */
  for (const [first, second, want] of [['a\n10%\r', '100%\n', 'a\n100%'], ['ok\r', '\nnext\n', 'ok\nnext']]) {
    const child = await controlledRun(() => Ed.compile.start('progress', root));
    child.chunk(first);
    await until(() => output() === first.slice(0, -1), 'the partial line before sending the second chunk');
    child.chunk(second);
    await child.finish();
    assert.equal(output().split('\n\n')[0], want);
  }
  await shows("printf 'last\\r'", 'last');
  await shows("printf 'a\\r\\r\\r\\nb\\r\\rc\\n'", 'a\nc');
});

test('a stream of carriage returns does not repaint the unchanged compilation report', async t => {
  scratch();
  const child = await controlledRun(() => Ed.compile.start('progress', root));
  const b = child.run.buffer, first = b.ver, redraw = Ed.scheduleRender;
  let unchanged = 0;
  t.mock.method(Ed, 'scheduleRender', () => { if (b.ver === first) unchanged++; redraw(); });
  child.chunk('\r'.repeat(64000) + 'ready\n');
  await child.finish();
  assert.match(output(), /^ready\n/);
  assert.equal(unchanged, 0, 'unprinted control characters do not invalidate the screen');
});

test('a run of 400000 carriage returns is processed in linear work', async () => {
  scratch();
  const cost = async (count: number) => {
    const r = await controlledRun(() => Ed.compile.start('carriage returns', root));
    const chunk = '\r'.repeat(count) + 'x\n', before = process.threadCpuUsage();
    r.chunk(chunk); await r.finish();
    const { user, system } = process.threadCpuUsage(before);
    return user + system;
  };
  // Measure the async pipeline, not the JIT/GC of a single pull. Warm both
  // inputs; alternate them and compare medians at the original 28× limit.
  for (const n of [250, 4000, 25000, 400000]) await cost(n);
  const median = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
  for (const n of [250, 25000]) {
    const small: number[] = [], big: number[] = [];
    for (let i = 0; i < 5; i++) { small.push(await cost(n)); big.push(await cost(16 * n)); }
    const a = median(small), b = median(big);
    assert.ok(b < 28 * a, `16× carriage return run (${n}): ${b} vs ${a} CPU µs (limit 28×)`);
  }
  const final = await controlledRun(() => Ed.compile.start('final carriage return run', root));
  final.chunk('before\n' + '\r'.repeat(400000) + 'x\n' + '\r'.repeat(400000));
  assert.equal((await final.finish()).code, 0);
  assert.equal(output().split('\n\n')[0], 'before\nx');
});

/* A progress line that only replaces the last line never cuts: its edits do not pile up in the log either,
   even with *compilation* selected after a command (whose version is a floor of the log). */
test('a progress line keeps the edit log empty', async t => {
  scratch();
  const child = await controlledRun(() => Ed.compile.start('progress log', root));
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === buf())); await keys('G');
  for (let i = 0; i < 100; i++) {
    child.chunk(`\r${i} ${'0'.repeat(200)}`);
    await until(() => output().startsWith(`${i} `), `progress ${i}`);
    assert.ok(buf().log.length <= 2, `progress update ${i}: ${buf().log.length} retained edits`);
  }
  child.chunk('\n');
  assert.equal((await child.finish()).code, 0);
  assert.match(output(), /^99 0{200}\n\n/);
});

test('the header quotes the directory', async () => {
  scratch();
  const odd = path.join(root, 'a b "c\\d');
  fs.mkdirSync(odd);
  await (await Ed.compile.start('true', odd)).exit;
  assert.equal(text().split('\n')[0], `-*- mode: compilation; default-directory: "${root}/a b \\"c\\\\d/" -*-`);
});

test('killing *compilation* kills its child', async () => {
  scratch();
  await Ed.compile.start('exec sleep infinity', root);
  assert.equal(proc.running().length, 1);
  L.call('kill-buffer', [buf()]);
  await until(() => proc.running().length === 0, 'the child gone');
  assert.equal(Ed.compile.running(), false);
  assert.equal(buf(), null);
});

test('a command that cannot start leaves the previous report untouched and signals process-error', async () => {
  scratch(); const old = buf(), before = old?.text;
  await assert.rejects(Ed.compile.start('true', path.join(root, 'not-there')), isProcErr);
  assert.equal(buf(), old); assert.equal(buf()?.text, before);
  await assert.rejects(Ed.compile.start('   ', root), /No command/);
});

test('R16.15: a replayed form starts no compilation and leaves the running one alone', async () => {
  scratch();
  const running = await Ed.compile.start('exec sleep infinity', root);
  const n = proc.calls.length, before = text();
  await assert.rejects(Ed.proc.replay(() => Ed.compile.start('echo replayed', root)), (e: unknown) => isProcErr(e) && /while the image replays/.test(Ed.errorText(e)));
  await assert.rejects(Ed.proc.replay(() => Ed.compile.recompile()), isProcErr);
  /* The commands, as a replayed form calls them. */
  for (const form of ['(compile "echo replayed")', '(recompile)']) {
    let r: unknown;
    try { r = Ed.proc.replay(() => L.evalText(form)); } catch (e) { r = e; }
    if (r instanceof Promise) await r.catch(() => {});
  }
  await until(() => !Ed.proc.replaying(), 'replay to release the process guard');
  assert.equal(proc.calls.length, n, 'nothing spawned');
  assert.equal(Ed.compile.running(), true, 'the running compilation was not killed');
  assert.equal(text(), before);
  running.kill('KILL');
  await running.exit;
  assert.match(text(), STATUS('Compilation killed'));
});

test('no compilation in a web frame or where the host gives no processes; the command is not even read', async () => {
  scratch();
  const n = proc.calls.length, before = text();
  const check = async (why: RegExp) => {
    await keys('SPC c c');
    assert.match(E.echo, why); assert.equal(E.current.name, '*compile-scratch*', 'no minibuffer');
    await assert.rejects(Ed.compile.start('echo x', root), isProcErr);
  };
  Ed.host.kind = 'browser';
  try { await check(/No process here/); } finally { Ed.host.kind = 'node'; }
  delete host.proc;
  try { await check(/No process here/); } finally { host.proc = proc; }
  assert.equal(proc.calls.length, n); assert.equal(text(), before);
});

/* ---- The places errors name (proc-compile-errors) ---- */

const FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'compile');
type Row = [string, number, number | false, string | false];
/* The frame's error list, as rows, and the unit of each row's column. */
const entries = (): unknown[][] => L.evalText(`(let ((s (next-error--state)))
  (list->vector (map list->vector (vector->list (vector-ref s 0) 0 (next-error--count s)))))`);
const errorList = (): Row[] => entries().map(e => e.slice(0, 4) as Row);
const units = () => entries().map(e => (e[4] === false ? false : (e[4] as { name: string }).name));
const compileShows = async (cmd: string, dir: string | null = root) => { const c = await Ed.compile.start(cmd, dir); await c.exit; return errorList(); };

test('each tool\'s log, streamed through compile, gives the exact places of its errors and warnings', async () => {
  scratch();
  const D = path.join(root, 'tool'); fs.mkdirSync(D, { recursive: true });
  const cases: Record<string, Row[]> = {
    'rustc.log': [
      [`${D}/src/main.rs`, 3, 20, 'error[E0425]: cannot find value `missing` in this scope'],
      [`${D}/src/main.rs`, 4, 18, 'error[E0308]: mismatched types'],
    ],
    'rustc-run.log': [
      [`${D}/src/main.rs`, 2, 9, 'warning: unused variable: `unused`'],
      [`${D}/src/main.rs`, 4, 21, "thread 'main' (4179928) panicked at src/main.rs:4:21:"],
    ],
    'tsc.log': [
      [`${D}/a.ts`, 1, 7, "error TS2322: Type 'string' is not assignable to type 'number'."],
      [`${D}/a.ts`, 3, 3, "error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'."],
    ],
    /* tsc --pretty: its colours are dropped, then the same places. */
    'tsc-pretty.log': [
      [`${D}/a.ts`, 1, 7, "error TS2322: Type 'string' is not assignable to type 'number'."],
      [`${D}/a.ts`, 3, 3, "error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'."],
    ],
    /* make -C sub: the names are taken from the directory make entered; the note is skipped. */
    'gcc.log': [
      ['/work/fx/c/sub/a.c', 3, 17, 'a.c:3:17: error: ‘y’ undeclared (first use in this function)'],
      ['/work/fx/c/sub/a.c', 4, 16, 'a.c:4:16: error: returning ‘char *’ from a function with return type ‘int’ makes integer from pointer without a cast [-Wint-conversion]'],
      ['/work/fx/c/sub/a.c', 3, 13, 'a.c:3:13: warning: unused variable ‘x’ [-Wunused-variable]'],
    ],
    'python.log': [
      ['/work/fx/py/t.py', 7, false, 'File "/work/fx/py/t.py", line 7, in <module>'],
      ['/work/fx/py/t.py', 5, false, 'File "/work/fx/py/t.py", line 5, in f'],
      ['/work/fx/py/t.py', 2, false, 'File "/work/fx/py/t.py", line 2, in g'],
    ],
    'nix.log': [['/work/fx/nx/default.nix', 2, 14, "error: undefined variable 'undefinedThing'"]],
    /* The trace frame (… while evaluating) is skipped: the error is the place nix names under error:. */
    'nix-trace.log': [['/work/fx/nx/flake-ish.nix', 3, 19, "error: attribute 'version' missing"]],
    /* nix counts UTF-8 bytes: 26 is the zz at character 23, after three two-byte é (nix 2.34). */
    'nix-utf8.log': [['/work/fx/nx/u.nix', 2, 26, "error: undefined variable 'zz'"]],
  };
  for (const [log, want] of Object.entries(cases)) {
    assert.deepEqual(await compileShows(`cat '${path.join(FIXTURES, log)}'`, D), want, log);
    /* gcc counts display columns, tsc UTF-16 units, nix UTF-8 bytes, the rest characters. */
    const unit = log.startsWith('gcc') ? 'screen' : log.startsWith('tsc') ? 'utf-16' : log.startsWith('nix') ? 'byte' : false;
    assert.deepEqual(units(), want.map(([, , c]) => (c === false ? false : unit)), log + ': the units');
    assert.deepEqual(Ed.compile.errors(fs.readFileSync(path.join(FIXTURES, log), 'utf8').replace(/\x1b\[[0-9;]*m/g, ''), D), want.map(([f, l, c, m]) => [f, l, c === false ? null : c, m === false ? null : m, c === false || unit === false ? null : unit]), log + ' through Ed.compile.errors');
  }
  /* Even without host.files the checked process route knows its real working directory. */
  assert.deepEqual(await compileShows(`cat '${path.join(FIXTURES, 'tsc.log')}'`, null), cases['tsc.log'].map(([, l, c, m]) => [path.join(fs.realpathSync(process.cwd()), 'a.ts'), l, c, m]));
});

test('the header and the status line are not output: a command that looks like a place gives none', async () => {
  scratch();
  assert.deepEqual(await compileShows('a.c:3:4: x 2>/dev/null; true'), []);
  assert.ok(text().split('\n')[3].startsWith('a.c:3:4: x'), 'the command is in the header');
  assert.deepEqual(await compileShows("printf 'x.c:1:2: error: y\\n'; exit 1"), [[`${root}/x.c`, 1, 2, 'x.c:1:2: error: y']]);
  assert.match(text(), /Compilation exited abnormally/);
});

test('a place split across two batches is read once it is whole; the last line needs no newline', async t => {
  scratch();
  const split = async (first: string, second: string) => {
    const child = await controlledRun(() => Ed.compile.start('split locations', root));
    child.chunk(first);
    await until(() => output() === first.trimEnd(), 'first diagnostic fragment');
    assert.deepEqual(errorList(), [], 'the first batch has no complete diagnostic');
    child.chunk(second);
    await child.finish();
    return errorList();
  };
  assert.deepEqual(await split('src/a.c:1', '2:3: error: split\nb.c:4:5: error: last'), [
    [`${root}/src/a.c`, 12, 3, 'src/a.c:12:3: error: split'], [`${root}/b.c`, 4, 5, 'b.c:4:5: error: last']]);
  assert.deepEqual(await split('q.c:1:1: error: old\r', 'q.c:9:9: error: new\n'), [[`${root}/q.c`, 9, 9, 'q.c:9:9: error: new']]);
});

test('lines that only look like places are none: line 0, times, versions, URLs, hosts, pseudo-files, huge numbers', async () => {
  scratch();
  const lines = ['a.c:0:3: error: zero', 'b.c:2:0: error: column 0', '07:52:09 started', '1.2.3:4: version', 'http://h:80/ x',
    'localhost:8080: refused', 'Makefile:3: *** missing separator.  Stop.', '<stdin>:1:2: x', '  File "<string>", line 1',
    'c.c:99999999999999999999: big', '  at «string»:1:1:', 'In file included from d.h:3:2,', 'e.c:5:1: note: a note',
    'a.c: In function ‘main’:', ' --> f.rs:x:1'];
  const cmd = `printf '%s\\n' ${lines.map(l => `'${l.replace(/'/g, `'\\''`)}'`).join(' ')}`;
  assert.deepEqual(await compileShows(cmd), [[`${root}/b.c`, 2, false, 'b.c:2:0: error: column 0'], [`${root}/Makefile`, 3, false, 'Makefile:3: *** missing separator.  Stop.']]);
});

test('M-g n during the build keeps its place as more errors come; a list another producer set is left alone', async () => {
  scratch();
  const D = path.join(root, 'tool'); fs.mkdirSync(D, { recursive: true });
  Ed.Store.set(`${D}/src/main.rs`, 'fn main() {\n    let unused = 1;\n    println!("{}", missing);\n    let s: u32 = "text";\n}\n');
  Ed.Store.set(`${D}/a.ts`, 'const n: number = "text";\nfunction f(x: string) { return x; }\nf(3);\n');
  const more = gate('more-errors');
  const c = await Ed.compile.start(`cat '${path.join(FIXTURES, 'rustc.log')}'; ${more.wait}; cat '${path.join(FIXTURES, 'tsc.log')}'`, D);
  await until(() => errorList().length === 2, 'the first errors');
  assert.equal(Ed.compile.running(), true);
  await keys('M-g n');
  assert.deepEqual([E.current.file, L.evalText('(line-number-at-pos)')], [`${D}/src/main.rs`, 3]);
  more.open();
  await c.exit;
  assert.equal(errorList().length, 4, 'the later errors are added');
  assert.equal(L.evalText('(next-error--index (next-error--state))'), 0, 'the place stepped to is kept');
  await keys('M-g n'); await keys('M-g n');
  assert.deepEqual([E.current.file, L.evalText('(line-number-at-pos)')], [`${D}/a.ts`, 1]);
  /* Another producer's list, set while a compilation runs, gets none of its errors. */
  scratch();
  const other = gate('other-producer');
  const d = await Ed.compile.start(`${other.wait}; cat '${path.join(FIXTURES, 'tsc.log')}'`, D);
  L.evalText(`(next-error-set-list! '(("x.rs" 1)))`);
  other.open();
  await d.exit;
  assert.deepEqual(errorList(), [['x.rs', 1, false, false]]);
  /* A new compilation takes the list over at once, empty until its output names places. */
  const e = await Ed.compile.start('true', D);
  assert.deepEqual(errorList(), []);
  await e.exit;
});

test('M-g n on gcc\'s errors lands where gcc points on a tab-indented line: its columns are display columns', async () => {
  scratch();
  Ed.Store.set('/work/fx/c/sub/a.c', 'int main(void)\n{\n\tint x = y;\n\treturn "s";\n}\n');
  await compileShows(`cat '${path.join(FIXTURES, 'gcc.log')}'`);
  const col = () => L.evalText('(- (point) (line-beginning-position) -1)');
  const at = () => L.evalText('(buffer-substring (point) (+ (point) 1))');
  await keys('M-g n');
  assert.deepEqual([E.current.file, L.evalText('(line-number-at-pos)'), col(), at()], ['/work/fx/c/sub/a.c', 3, 10, 'y'], 'a.c:3:17 is the y');
  await keys('M-g n');
  assert.deepEqual([L.evalText('(line-number-at-pos)'), at()], [4, '"'], 'a.c:4:16 is the string');
  await keys('M-g n');
  assert.deepEqual([L.evalText('(line-number-at-pos)'), col(), at()], [3, 6, 'x'], 'a.c:3:13 is the x');
});

test('M-g n on nix\'s error lands where nix points past non-ASCII text: its columns are UTF-8 bytes', async () => {
  scratch();
  Ed.Store.set('/work/fx/nx/u.nix', '# Dépendances — tout\nlet a = "ééé"; in a + zz\n');
  await compileShows(`cat '${path.join(FIXTURES, 'nix-utf8.log')}'`);
  await keys('M-g n');
  assert.deepEqual([E.current.file, L.evalText('(line-number-at-pos)'), L.evalText('(- (point) (line-beginning-position) -1)'), L.evalText('(buffer-substring (point) (+ (point) 2))')],
    ['/work/fx/nx/u.nix', 2, 23, 'zz'], 'u.nix:2:26 is the zz, three characters left of character 26');
});

test('a header names the place on the line below it only; a nix at line ends in a colon, so a JS stack frame is none', () => {
  assert.deepEqual(Ed.compile.errors('error: x\n    at /x/z.js:3:4\n', '/w'), []);
  assert.deepEqual(Ed.compile.errors('note: n\n --> a.rs:1:2\nfoo.py:3: warn\n --> b.rs:5:6\n', '/w'),
    [['/w/foo.py', 3, null, 'foo.py:3: warn', null], ['/w/b.rs', 5, 6, '--> b.rs:5:6', null]]);
  /* A line between them, even one with no colon, ends the header. */
  assert.deepEqual(Ed.compile.errors('error[E1]: old\nbuilding\n --> c.rs:1:1\n', '/w'), [['/w/c.rs', 1, 1, '--> c.rs:1:1', null]]);
  assert.deepEqual(Ed.compile.errors('error[E1]: now\n --> c.rs:1:1\n', '/w'), [['/w/c.rs', 1, 1, 'error[E1]: now', null]]);
});

test('make\'s directory stack keeps the innermost 64: past it the outermost goes', () => {
  let text = '';
  for (let i = 0; i <= 64; i++) text += `make[${i + 1}]: Entering directory '/d${i}'\n`;
  for (let i = 64; i >= 1; i--) text += `make[${i + 1}]: Leaving directory '/d${i}'\n`;
  assert.deepEqual(Ed.compile.errors(text + 'x.c:1:1: error: e\n', '/w'), [['/w/x.c', 1, 1, 'x.c:1:1: error: e', 'screen']]);
});

test('oversized resolved directories are not retained or used for relative diagnostics', async () => {
  scratch();
  const a = 'a'.repeat(2500), b = 'b'.repeat(2000), tooLong = '/' + a + '/' + b;
  assert.deepEqual(Ed.compile.errors(
    `make: Entering directory '${a}'\nmake: Entering directory '${b}'\nignored.c:1:1: error: x\n/absolute.c:2:1: error: y\n` +
    `make: Leaving directory '${b}'\nvalid.c:3:1: error: z\n`, '/w'), [
    ['/absolute.c', 2, 1, '/absolute.c:2:1: error: y', 'screen'],
    [`/w/${a}/valid.c`, 3, 1, 'valid.c:3:1: error: z', 'screen'],
  ]);
  assert.deepEqual(Ed.compile.errors('ignored.c:1:1: error: x\n', tooLong), []);
  const n = proc.calls.length;
  const dir = fs.mkdtempSync(path.join(root, 'long-resolution-'));
  const files = {
    cwd: dir, truename: fs.realpathSync, resolve: (p: string) => path.resolve(dir, p),
    exists: () => assert.fail('should not probe an oversized directory'),
    tree: { list: (p: string) => ({ names: fs.readdirSync(p), identity: null }) },
  };
  host.files = files;
  const denied = (e: unknown) => isProcErr(e) && /directory path is too long/.test(Ed.errorText(e));
  let listing: Edwin;
  try {
    await Ed.callWithEditorIO(L.intern('dired'), [dir]);
    listing = E.current;
    assert.equal(listing.mode, 'dired-mode');
    files.resolve = () => tooLong;
    await assert.rejects(Ed.compile.start('true'), denied);
    await assert.rejects(Ed.compile.grep('rg needle', tooLong), denied);
  } finally { if (listing) L.call('kill-buffer', [listing]); delete host.files; }
  assert.equal(proc.calls.length, n);
});

test('a refused hand-over to the error list loses no output; a refused new list still starts and shows the compilation', async () => {
  scratch();
  L.evalText('(define compile-test--add next-error--append!)');
  L.evalText('(define compile-test--set next-error-set-list!)');
  try {
    L.evalText('(set! next-error--append! (lambda args (error "refused")))');
    await compileShows("printf 'a.c:1:1: error: x\\nafter\\n'");
    assert.match(output(), /^a\.c:1:1: error: x\nafter\n/);
    assert.match(text(), STATUS('Compilation finished'));
    L.evalText('(set! next-error--append! compile-test--add)');
    L.evalText('(set! next-error-set-list! (lambda args (error "refused")))');
    /* The refusal is reported (*Messages*), not thrown: the caller gets the run and *compilation* is shown. */
    const late = gate('late-error-list');
    const c = await Ed.compile.start(`${late.wait}; printf 'late\\n'`, root);
    assert.equal(c.buffer, buf()); assert.equal(Ed.compile.running(), true);
    assert.ok(Ed.windowList().some((w: { buffer: unknown }) => w.buffer === c.buffer), '*compilation* is shown');
    assert.match(Ed.getBuffer('*Messages*').text, /refused/);
    late.open();
    await c.exit;
    await until(() => STATUS('Compilation finished').test(text()), 'the status line');
    assert.match(output(), /^late\n/);
  } finally {
    L.evalText('(set! next-error--append! compile-test--add)');
    L.evalText('(set! next-error-set-list! compile-test--set)');
  }
});
async function reportedRows(start: () => Promise<Edwin>, rows: string) {
  const child = await controlledRun(start);
  child.chunk(rows);
  assert.equal((await child.finish()).code, 0);
  return errorList();
}

test('at most 20000 errors are kept, the first ones across pages', async () => {
  scratch();
  const rows = Array.from({ length: 30000 }, (_, i) => `a.c:1:1: error: x${i + 1}\n`).join('');
  const list = await reportedRows(() => Ed.compile.start('build', root), rows);
  assert.equal(list.length, 20000);
  assert.deepEqual(list[0], [`${root}/a.c`, 1, 1, 'a.c:1:1: error: x1']);
  assert.equal(list[19999][3], 'a.c:1:1: error: x20000');
});

test('parsing and handing over 10,000 lines scales linearly; only the first 4096 characters are matched', t => {
  const logs = fs.readdirSync(FIXTURES).map(f => fs.readFileSync(path.join(FIXTURES, f), 'utf8').replace(/\x1b\[[0-9;]*m/g, '')).join('');
  const noise = '   Compiling serde v1.0.200\nbuilding \'/nix/store/abc-x.drv\'...\n[ 42%] Building C object src/foo.o\n';
  let mixed = '';
  while (mixed.split('\n').length < 10000) mixed += logs + noise;
  mixed = mixed.split('\n').slice(0, 10000).join('\n') + '\n';
  const fewer = mixed.slice(0, mixed.split('\n', 1250).join('\n').length + 1);
  const parse = (text: string) => Ed.compile.errors(text, '/w');
  assert.ok(parse(mixed).length > 1000);
  assertCpuScaling(() => parse(fewer), () => parse(mixed), 15, '8× mixed lines');
  const hand = (text: string) => {
    L.call('next-error-set-list!', [L.list(), 'budget']);
    const rows = parse(text);
    return L.call('next-error-add-to-list!', ['budget', L.listOf(rows.map(([f, l, c, m, u]: [string, number, number | null, string | null, string | null]) => L.list(f, l, c ?? false, m ?? false, u === null ? false : L.intern(u))))]);
  };
  assert.equal(hand(mixed), parse(mixed).length);
  assertCpuScaling(() => hand(fewer), () => hand(mixed), 15, '8× mixed lines, including hand-over');
  /* Near misses as long as they come: colons, digits and parentheses all along the line. */
  const longs = ['a'.repeat(100000) + ':1:1: x', ('a:1' + ' ').repeat(25000), 'x('.repeat(50000) + '1,1): error x', ' --> ' + 'b:'.repeat(50000), ':9'.repeat(50000), '  File "' + '"'.repeat(100000)];
  let long = '';
  for (let i = 0; i < 1000; i++) long += longs[i % longs.length] + '\n';
  let widest = 0;
  const exec = RegExp.prototype.exec;
  const spy = t.mock.method(RegExp.prototype, 'exec', function (this: RegExp, input: string) {
    widest = Math.max(widest, input.length);
    return exec.call(this, input);
  });
  let parsed: unknown;
  try { parsed = parse(long); } finally { spy.mock.restore(); }
  assert.deepEqual(parsed, []);
  assert.ok(widest <= 4096, `a location pattern scanned ${widest} characters of one line`);
});

/* ---- grep with ripgrep (proc-grep) ----

   rg from PATH (the check puts ripgrep in the sandbox) over a copy of test/fixtures/grep. --sort=path where rows
   from several files are compared: rg walks the tree in parallel, so its order is not fixed otherwise. */

const GREP_FIXTURES = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'grep');
const G = path.join(root, 'grep-tree');
fs.cpSync(GREP_FIXTURES, G, { recursive: true });
const gbuf = () => Ed.getBuffer('*grep*');
const gtext = (): string => gbuf().text;
const grepShows = async (cmd: string, dir: string | null = G) => { const c = await Ed.compile.grep(cmd, dir); await c.exit; return errorList(); };
const ROWS: Row[] = [
  [`${G}/alpha.txt`, 2, 1, 'needle here'],
  [`${G}/alpha.txt`, 4, 5, 'a needle again'],
  [`${G}/clock.txt`, 1, 7, '12:30 needle at noon'],
  [`${G}/fake.txt`, 1, 17, 'x.c:3:4: error: needle in prose'],
  [`${G}/notes/utf8.md`, 2, 8, 'ééé needle'],
  [`${G}/src/beta.rs`, 2, 6, 'let needle = 1;'],
];

test('M-s g reads the command, offering grep-command; rg searches the buffer\'s directory and its rows are the error list', async () => {
  scratch();
  assert.equal(L.get('grep-command'), 'rg -nSH --no-heading --column ');
  host.files = { cwd: root, exists: (p: string) => fs.existsSync(p), resolve: (p: string) => path.resolve(root, p) };
  E.current.file = path.join(G, 'alpha.txt');
  try {
    await keys('M-s g'); await type('--sort=path needle\n');
    await until(() => !Ed.compile.grepping() && /\n\nGrep /.test(gtext()), 'the status line');
  } finally { E.current.file = null; delete host.files; }
  const call = proc.calls[proc.calls.length - 1];
  assert.deepEqual(call.argv, ['sh', '-c', 'exec </dev/null\nexec "$@"', 'sh', 'rg', '--json', '--no-config', '--encoding=none', '-S', '--sort=path', 'needle']);
  assert.equal(call.opts.merge, false, 'only stdout carries JSON matches; stderr is displayed separately');
  assert.ok(call.opts.cwdHandle); assert.equal(gbuf().compile.dir, G, 'the buffer\'s directory');
  const b = gbuf();
  assert.equal(b.mode, 'grep-mode'); assert.equal(b.readOnly, true);
  assert.equal(E.current.name, '*compile-scratch*', 'shown in another window, not selected');
  const lines = gtext().split('\n');
  assert.equal(lines[0], `-*- mode: grep; default-directory: "${G}/" -*-`);
  assert.match(lines[1], /^Grep started at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.equal(lines[3], 'rg -nSH --no-heading --column --sort=path needle');
  assert.equal(lines[4], 'alpha.txt:2:1:needle here');
  assert.match(gtext(), STATUS('Grep finished with matches found'));
  assert.equal(E.echo, 'Grep finished with matches found');
  assert.deepEqual(errorList(), ROWS, 'a line in a file shaped like a gcc error is a row of that file, not a place in x.c');
  assert.deepEqual(units(), ROWS.map(() => 'byte'), 'rg counts columns in UTF-8 bytes');
  assert.equal(L.get('grep-command'), 'rg -nSH --no-heading --column ', 'grep-command stays as it is');
  assert.equal(Ed.getBuffer('*compilation*') && Ed.getBuffer('*compilation*').mode, 'compilation-mode', '*compilation* is left alone');
});

test('M-g n steps through the rows, each landing on the match: past a tab and past non-ASCII text too', async () => {
  scratch();
  for (const f of ['alpha.txt', 'clock.txt', 'fake.txt', 'notes/utf8.md', 'src/beta.rs']) Ed.Store.set(path.join(G, f), fs.readFileSync(path.join(G, f), 'utf8'));
  await grepShows('rg -nSH --no-heading --column --sort=path needle');
  for (const [file, line] of ROWS) {
    await keys('M-g n');
    assert.deepEqual([E.current.file, L.evalText('(line-number-at-pos)'), L.evalText('(buffer-substring (point) (+ (point) 6))')], [file, line, 'needle'], `${file}:${line}`);
  }
});

test('no match is no failure; a bad pattern exits abnormally; without --column a row has no column', async () => {
  scratch();
  assert.deepEqual(await grepShows('rg -nSH --no-heading --column zzzqqq'), []);
  assert.match(gtext(), STATUS('Grep finished with no matches found'));
  assert.equal(E.echo, 'Grep finished with no matches found');
  await grepShows("rg -nSH --no-heading '('");
  assert.match(gtext(), STATUS('Grep exited abnormally with code 2'));
  assert.match(gtext(), /regex parse error/, 'rg\'s error is in the buffer');
  /* 12:30 is text, not a line and a column, when rg was not asked for columns. */
  assert.deepEqual(await grepShows('rg -nSH --no-heading needle clock.txt'), [[`${G}/clock.txt`, 1, false, '12:30 needle at noon']]);
  /* The structured result names the file even without -H. */
  assert.deepEqual(await grepShows('rg -n --no-heading needle clock.txt'), [[`${G}/clock.txt`, 1, false, '12:30 needle at noon']]);
  assert.match(gtext(), /\nclock\.txt:1:12:30 needle at noon\n/);
  /* A relative path given to rg is taken from the directory, ./ dropped. */
  assert.deepEqual((await grepShows('rg -nSH --no-heading --column needle ./src')).map(r => r[0]), [`${G}/src/beta.rs`]);
});

test('a bare \\r in a matched line is a character of it, not a terminal\'s restart; \\r\\n is a newline', async t => {
  scratch();
  const d = path.join(root, 'grep-cr'); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'cr file.txt'), 'abc\rneedle cr\n');
  fs.writeFileSync(path.join(d, 'crlf.txt'), 'x needle crlf\r\n');
  const rows = await grepShows('rg -nSH --no-heading --column --sort=path needle', d);
  assert.deepEqual(rows, [[`${d}/cr file.txt`, 1, 5, 'abc\\rneedle cr'], [`${d}/crlf.txt`, 1, 3, 'x needle crlf']]);
  assert.match(gtext(), /\ncr file\.txt:1:5:abc\\rneedle cr\ncrlf\.txt:1:3:x needle crlf\n/, 'the bare \\r is escaped and the \\r\\n is a newline');
  Ed.Store.set(path.join(d, 'cr file.txt'), 'abc\rneedle cr\n');
  await keys('M-g n');
  assert.deepEqual([E.current.file, L.evalText('(buffer-substring (point) (+ (point) 6))')], [path.join(d, 'cr file.txt'), 'needle']);
  /* A \r\n cut between two batches is one newline still. */
  const child = await controlledRun(() => Ed.compile.grep('grep', d));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  child.chunk('a.txt:1:x\r');
  t.mock.timers.tick(30);
  assert.match(gtext(), /\na\.txt:1:x$/);
  child.chunk('\na.txt:2:y\r\n');
  const c = child.run;
  await child.finish();
  assert.deepEqual(errorList(), [[`${d}/a.txt`, 1, false, 'x'], [`${d}/a.txt`, 2, false, 'y']]);
  assert.match(gtext(), /\na\.txt:1:x\na\.txt:2:y\n/);
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === c.buffer));
  assert.throws(() => L.call('grep-change-to-grep-edit-mode', []), /read-only/);
});

test('M-s g from *grep* searches the directory that grep ran in, not the program\'s', async () => {
  scratch();
  await grepShows('rg -nSH --no-heading --column --sort=path needle');
  host.files = { cwd: root, exists: (p: string) => fs.existsSync(p), resolve: (p: string) => path.resolve(root, p) };
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === gbuf()));
  try {
    const c = await Ed.compile.grep('rg -nSH --no-heading --column --sort=path needle src'); await c.exit;
  } finally { delete host.files; }
  assert.equal(gbuf().compile.dir, G);
  assert.deepEqual(errorList().map(r => r[0]), [`${G}/src/beta.rs`]);
});

test('30000 grep rows keep the first 20000', async () => {
  scratch();
  const rows = Array.from({ length: 30000 }, (_, i) => `a.txt:${i + 1}:x\n`).join('');
  const list = await reportedRows(() => Ed.compile.grep('grep', G), rows);
  assert.equal(list.length, 20000);
  assert.deepEqual(list[0], [`${G}/a.txt`, 1, false, 'x']);
  assert.deepEqual(list[19999], [`${G}/a.txt`, 20000, false, 'x']);
});

test('rg not on PATH: the last line and the echo area say so', async () => {
  scratch();
  const bin = path.join(root, 'only-sh'); fs.mkdirSync(bin);
  const sh = (process.env.PATH || '').split(':').map(d => path.join(d, 'sh')).find(p => fs.existsSync(p))!;
  fs.symlinkSync(sh, path.join(bin, 'sh'));
  const saved = process.env.PATH;
  process.env.PATH = bin;
  try { await grepShows('rg -nSH --no-heading needle'); } finally { process.env.PATH = saved; }
  assert.match(gtext(), /not found\n/, 'the shell\'s line is in the buffer');
  assert.match(gtext(), STATUS('Grep failed: rg is not on PATH \\(exit 127\\)'));
  assert.equal(E.echo, 'Grep failed: rg is not on PATH (exit 127)');
});

test('a grep and a compilation run side by side; g r, C-c C-k and killing the buffer act on the one it shows', async () => {
  scratch();
  const build = await Ed.compile.start('exec sleep infinity', root);
  const buildId = proc.calls[proc.calls.length - 1].id;
  await grepShows('rg -nSH --no-heading --column --sort=path needle');
  assert.equal(Ed.compile.running(), true, 'the grep did not kill the compilation');
  assert.deepEqual(errorList(), ROWS, 'the error list is the grep\'s, the last one started');
  /* g r in *grep* runs the grep again, in its directory, and asks nothing: no grep runs. */
  const n = proc.calls.length;
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === gbuf()));
  await keys('g r');
  await until(() => shellCallsSince(n).length > 0 && !Ed.compile.grepping() && /Grep finished/.test(gtext()), 'the grep again');
  assert.deepEqual(shellCallsSince(n).map(c => [c.argv, c.opts.cwdHandle]), [[proc.calls[n - 1].argv, proc.calls[n - 1].opts.cwdHandle]], 'one grep in the same pinned directory');
  assert.equal(Ed.compile.running(), true);
  /* C-c C-k in *grep* interrupts the grep only. */
  scratch();
  await Ed.compile.grep('echo started; exec sleep infinity', G);
  await until(() => gtext().split('\n')[4] === 'started', 'the child output');
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === gbuf()));
  await keys('C-c C-k');
  await until(() => !Ed.compile.grepping(), 'the end');
  assert.match(gtext(), STATUS('Grep interrupted'));
  assert.equal(Ed.compile.running(), true);
  /* Killing *grep* kills its child only. */
  scratch();
  await Ed.compile.grep('exec sleep infinity', G);
  const grepId = proc.calls[proc.calls.length - 1].id;
  L.call('kill-buffer', [gbuf()]);
  await until(() => !proc.running().includes(grepId), 'the grep gone');
  assert.equal(Ed.compile.grepping(), false); assert.equal(gbuf(), null);
  assert.ok(proc.running().includes(buildId) && Ed.compile.running(), 'the compilation still runs');
  /* recompile from *compilation* runs the compilation again, not the grep. */
  const m = proc.calls.length;
  const c = await Ed.compile.recompile();
  assert.deepEqual(shellCallsSince(m).map(c => c.argv), [['sh', '-c', 'exec sleep infinity']]);
  assert.equal(build.kill(), false, 'the old compilation was replaced');
  c.kill('KILL'); await c.exit;
  await until(() => proc.running().length === 0, 'no child left');
});

test('R16.15 and the web frame: no grep starts while the image replays, nor where there are no processes', async () => {
  scratch();
  const n = proc.calls.length;
  await assert.rejects(Ed.proc.replay(() => Ed.compile.grep('rg needle', G)), (e: unknown) => isProcErr(e) && /while the image replays/.test(Ed.errorText(e)));
  await assert.rejects(Ed.proc.replay(() => Ed.compile.regrep()), isProcErr);
  let r: unknown;
  try { r = Ed.proc.replay(() => L.evalText('(grep "rg needle")')); } catch (e) { r = e; }
  if (r instanceof Promise) await r.catch(() => {});
  await until(() => !Ed.proc.replaying(), 'replay to release the process guard');
  assert.equal(proc.calls.length, n, 'nothing spawned');
  Ed.host.kind = 'browser';
  try {
    await keys('M-s g');
    assert.match(E.echo, /No process here: grep runs commands in the desktop program/); assert.equal(E.current.name, '*compile-scratch*', 'no minibuffer');
  } finally { Ed.host.kind = 'node'; }
  assert.equal(proc.calls.length, n);
});

test('compile and grep preserve colliding buffers and only reuse their own unmodified output', async () => {
  scratch();
  for (const [name, start, run] of [
    ['*compilation*', Ed.compile.start, 'echo build result'],
    ['*grep*', Ed.compile.grep, 'rg -nH needle alpha.txt'],
  ] as const) {
    const old = Ed.getBuffer(name);
    if (old) L.call('kill-buffer', [old]);
    const unrelated = Ed.getBufferCreate(name);
    unrelated.text = 'unrelated text\n'; unrelated.modified = false;
    const first = await start(run, G); await first.exit;
    assert.equal(first.buffer.name, `${name}<2>`);
    assert.equal(unrelated.text, 'unrelated text\n');
    first.buffer.readOnly = false;
    first.buffer.pt = 0; Ed.insertText(first.buffer, 'unsaved note\n');
    assert.equal(first.buffer.modified, true);
    const second = await start(run, G); await second.exit;
    assert.equal(second.buffer.name, `${name}<3>`);
    assert.match(first.buffer.text, /^unsaved note\n/);
    const third = await start(run, G); await third.exit;
    assert.equal(third.buffer, second.buffer, 'an unmodified buffer owned by the feature is reused');
    assert.equal(unrelated.text, 'unrelated text\n');
  }
});

test('recompile starts once with several cursors; an explicitly replayed tool starts nothing', async () => {
  const b = Ed.getBufferCreate('*compile-cursors*');
  Ed.deleteOtherWindows();
  Ed.setWindowBuffer(b);
  b.text = 'first\nsecond\n'; b.pt = 0;
  const setup = await Ed.compile.start('printf cursor-build', root);
  await setup.exit;
  L.evalText('(add-cursor 7)');
  const n = proc.calls.length;
  try {
    await keys('M-x'); await type('recompile\n');
    await until(() => shellCallsSince(n).length > 0 && !Ed.compile.running(), 'recompile to finish');
    assert.deepEqual(shellCallsSince(n).map(c => c.argv), [['sh', '-c', 'printf cursor-build']], 'one recompile');
    assert.match(setup.buffer.text, /cursor-build/);
    await assert.rejects(async () => L.evalText('(for-each-cursor (lambda () (compile "printf unexpected")))'),
      (e: unknown) => /No process starts during multiple-cursor replay/.test(Ed.errorText(e)));
    assert.equal(shellCallsSince(n).length, 1);
    assert.equal(L.arr(L.call('cursors', [])).length, 2);
  } finally {
    await keys('C-g');
    L.call('kill-buffer', [b]);
  }
});

for (const mode of ['direct', 'gen'] as const) test(`auxiliary command ownership (${mode})`, async t => {
  const { Ed: ed, L: l, EdHost: h } = freshFrame(mode), p = h.proc = fakeProc();
  ed.boot({ host: h }); await ed.whenIdle();
  const d = fs.mkdtempSync(path.join(root, 'aux-')), e = fs.mkdtempSync(path.join(root, 'other-'));
  h.files = { cwd: root, resolve: (f: string) => path.resolve(root, f), exists: fs.existsSync };
  const frame = (dir: string) => {
    const b = ed.getBufferCreate(dir); b.file = path.join(dir, 'source.txt');
    return ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  };
  const a = frame(d), b = frame(e), source = a.sel.buffer;
  const cmd = (name: string, ...args: unknown[]) => ed.callWithEditorIO(l.intern(name), args);
  const select = (f: Edwin, buffer: Edwin) => { ed.selectFrame(f); ed.setWindowBuffer(buffer); };
  const listFiles = (f: Edwin) => ed.withCommandFrame(f, () => Array.from(
    l.evalText('(let ((s (next-error--state))) (vector-map car (vector-copy (vector-ref s 0) 0 (next-error--count s))))')));
  const reports = () => p.calls.filter(c => c.argv[0] === 'sh');
  t.after(() => { for (const id of p.running()) p.kill(id, 'KILL'); a.destroy(); b.destroy(); });

  for (const kind of ['grep', 'async-shell-command']) {
    const name = kind === 'grep' ? '*grep*' : '*Async Shell Command*';
    await t.test(`${kind} refuses a replaced rerun directory`, async () => {
      select(a, source);
      await cmd(kind, 'pwd'); const out = ed.getBuffer(name);
      await until(() => out.text.includes(' at ') && out.text.includes('duration '), 'original run finished');
      select(a, out);
      fs.renameSync(d, d + '-old'); fs.mkdirSync(d);
      try {
        const n = reports().length;
        await assert.rejects(cmd('recompile'), /stale|changed|directory/i);
        assert.equal(reports().length, n, 'no shell in the replacement directory');
      } finally { fs.rmdirSync(d); fs.renameSync(d + '-old', d); }
      await cmd('recompile');
      await until(() => out.text.includes('duration '), 'valid rerun finished');
      assert.equal(out.text.includes(d + '\n'), true); assert.equal(reports().at(-1)?.opts.cwdHandle, reports().at(-2)?.opts.cwdHandle);
    });
    for (const action of ['kill-compilation', 'recompile']) await t.test(`${kind} ${action} requires the unchanged output`, async () => {
      select(a, source); await cmd(kind, 'exec sleep 20');
      const out = ed.getBuffer(name), original = out.mode, id = reports().at(-1)!.id;
      select(a, out); out.mode = 'fundamental-mode';
      try {
        const n = reports().length;
        await assert.rejects(cmd(action), /owned|output|changed/i);
        assert.ok(p.running().includes(id)); assert.equal(reports().length, n);
      } finally { out.mode = original; p.kill(id, 'KILL'); }
    });
    for (const [field, changed] of [['command', 'echo unrelated'], ['dir', e]]) await t.test(`${kind} rechecks its ${field} after awaiting the environment`, async () => {
      select(a, source); await cmd(kind, 'pwd'); const out = ed.getBuffer(name);
      await until(() => out.text.includes('duration '), 'original run finished');
      select(a, out);
      const saved = out.compile[field], original = ed.proc.envFor, ready = Promise.withResolvers<void>(), env = Promise.withResolvers<{}>();
      ed.proc.envFor = () => { ready.resolve(); return env.promise; };
      try {
        const n = reports().length, start = cmd('recompile'); await Promise.race([ready.promise, start]);
        out.compile[field] = changed; env.resolve({});
        await assert.rejects(start, /owned|output|changed/i); assert.equal(reports().length, n);
      } finally { env.resolve({}); ed.proc.envFor = original; out.compile[field] = saved; }
    });
  }
  await t.test('native regrep cannot borrow a repurposed or another frame’s output', async () => {
    select(a, source); const r = await ed.compile.grep('pwd', d); await r.exit;
    for (const frame of [b, a]) {
      select(frame, r.buffer);
      const n = reports().length;
      if (frame === a) r.buffer.readOnly = false;
      try { await assert.rejects(ed.compile.regrep(), /owned|output|changed/i); assert.equal(reports().length, n); }
      finally { r.buffer.readOnly = true; }
    }
  });
  await t.test('a pending rerun cannot reuse a window rebound away and back to the same output', async () => {
    select(a, source); const r = await ed.compile.grep('pwd', d); await r.exit; select(a, r.buffer);
    const original = ed.proc.envFor, ready = Promise.withResolvers<void>(), env = Promise.withResolvers<{}>();
    ed.proc.envFor = () => { ready.resolve(); return env.promise; };
    try {
      const n = reports().length, start = ed.compile.regrep(); await Promise.race([ready.promise, start]);
      ed.setWindowBuffer(source); ed.setWindowBuffer(r.buffer); env.resolve({});
      await assert.rejects(start, /owned|output|changed/i); assert.equal(reports().length, n);
    } finally { env.resolve({}); ed.proc.envFor = original; }
  });
  await t.test('deferred recompile cannot borrow the output selected later in the same Scheme form', async () => {
    select(a, source); await cmd('async-shell-command', 'printf original-shell');
    const shell = ed.getBuffer('*Async Shell Command*');
    await until(() => shell.text.includes('duration '), 'shell finished');
    const grep = await ed.compile.grep('pwd', d); await grep.exit; select(a, grep.buffer);
    const n = reports().length;
    l.evalText('(begin (recompile) (switch-to-buffer "*Async Shell Command*"))');
    await new Promise<void>(resolve => ed.deferCommand(resolve));
    assert.equal(ed.E.current, shell); assert.equal(reports().length, n);
  });
  await t.test('an issued excerpt refresh cannot enter a replacement directory after the output was killed', async () => {
    select(a, source); fs.writeFileSync(path.join(d, 'match.txt'), 'needle\n');
    const r = await ed.compile.grep('rg -F needle match.txt', d); await r.exit;
    const token = l.call('%grep-excerpt-search', [r.buffer]); l.call('kill-buffer', [r.buffer]);
    fs.renameSync(d, d + '-old'); fs.mkdirSync(d);
    try {
      const n = reports().length;
      await assert.rejects(cmd('%grep-excerpt-refresh', token), /stale|changed|directory/i);
      assert.equal(reports().length, n, 'no shell in the replacement directory');
    } finally { fs.rmdirSync(d); fs.renameSync(d + '-old', d); }
  });
  await t.test('a confirmed repeat cannot act on a different run installed in the same window and buffer', async () => {
    select(a, source);
    const first = await ed.compile.grep('exec sleep 20', d); select(a, first.buffer);
    const ready = Promise.withResolvers<void>(), answer = Promise.withResolvers<boolean>(), ask = ed.yesOrNo;
    ed.yesOrNo = () => { ready.resolve(); return answer.promise; };
    try {
      const repeat = ed.callInteractively(l.intern('recompile')); await Promise.race([ready.promise, repeat]);
      const next = await ed.compile.grep('echo other; exec sleep 20', d);
      const n = reports().length, id = reports().at(-1)!.id;
      answer.resolve(true);
      await assert.rejects(repeat, /owned|output|changed|stale/i);
      assert.ok(p.running().includes(id)); assert.equal(reports().length, n);
      next.kill('KILL'); await next.exit;
    } finally {
      answer.resolve(false); ed.yesOrNo = ask;
      for (const id of p.running()) p.kill(id, 'KILL');
      await until(() => !ed.compile.grepping(), 'pending search stopped');
    }
  });
  for (const phase of ['command prompt', 'environment', 'output timer']) await t.test(`grep stays in the initiating frame across its ${phase}`, async () => {
    ed.selectFrame(b); ed.deleteOtherWindows(); ed.setWindowBuffer(ed.getBuffer(e));
    l.evalText(`(next-error-set-list! '(("keep-B" 1)))`); b.echo = 'untouched';
    select(a, source); ed.deleteOtherWindows(); l.evalText(`(next-error-set-list! '(("replace-A" 1)))`);
    const ready = Promise.withResolvers<void>(), input = Promise.withResolvers<string>(), env = Promise.withResolvers<{}>();
    const read = ed.readMini, envFor = ed.proc.envFor, spawn = p.spawn;
    const command = 'grep delayed', events: ProcHandler[] = [];
    ed.readMini = () => { ready.resolve(); return input.promise; };
    if (phase === 'environment') ed.proc.envFor = () => { ready.resolve(); return env.promise; };
    p.spawn = (args, opts, on) => {
      if (args[0] !== 'sh') return spawn(args, opts, on);
      events.push(on); return -88;
    };
    try {
      const start = phase === 'command prompt' ? ed.callInteractively(l.intern('grep')) : cmd('grep', command);
      if (phase === 'output timer') await start; else await ready.promise;
      ed.selectFrame(b); input.resolve(command); env.resolve({}); await start;
      assert.equal(events.length, 1);
      events[0]('out', 'source.txt:1:timer\n');
      const out = ed.getBuffer('*grep*'); await until(() => out.text.includes('source.txt:1:timer\n'), 'timer flush');
      events[0]('out', 'last.txt:2:exit'); events[0]('exit', { code: 0, signal: null, timedOut: false, truncated: false });
      await until(() => out.text.includes('duration '), 'final flush');
      assert.deepEqual(listFiles(a), [path.join(d, 'source.txt'), path.join(d, 'last.txt')]);
      assert.deepEqual(listFiles(b), ['keep-B']);
      assert.equal(ed.E.frame, b); assert.equal(b.echo, 'untouched');
      assert.ok(ed.withCommandFrame(a, () => ed.windowList().some((w: Edwin) => w.buffer === out)));
      assert.ok(ed.windowList().every((w: Edwin) => w.buffer !== out));
    } finally { ed.readMini = read; ed.proc.envFor = envFor; p.spawn = spawn; env.resolve({}); input.resolve(command); }
  });
});
