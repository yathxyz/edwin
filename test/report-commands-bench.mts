// Node 24: node --random-seed=1 --no-concurrent-recompilation test/report-commands-bench.mts direct|gen FAMILY
// Families: compile, compile-first, history, history-extra, journal, journal-extra, local-journal, jobs, jobs-extra.
// One headless editor per invocation. Timed input goes through the command loop, never a stream primitive.
// For diagnostics only, append --small to compile for 5,000 lines; it does not exercise retention limits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHost, loadEdwin, type Edwin } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import { EditClient, makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import { diagnosticProbe } from './checked-local-files.mts';

const [mode, family] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen');
const families = { compile, 'compile-first': compile, history, 'history-extra': history, journal,
  'journal-extra': journal, 'local-journal': localJournal, jobs, 'jobs-extra': jobs };
assert.ok(Object.hasOwn(families, family));
const warmup = 4, samples = 21;
const host = createHost({ workers: false }), Ed = loadEdwin(host, { mode }), E = Ed.E;
const { L, EdHistory } = globalThis as unknown as { L: Edwin; EdHistory: Edwin };
const clock = () => performance.now();
const keys = async (sequence: string) => {
  for (const key of Ed.kbd(sequence).split(' ')) Ed.feedKey(key, true);
  await Ed.whenIdle();
};
async function until(what: string, done: () => boolean) {
  const end = clock() + 20_000;
  while (!done()) {
    if (clock() >= end) throw new Error(`Timed out: ${what} (${E.current.name}: ${E.echo})`);
    await sleep(1);
  }
}

// Accumulate the UNION of real source intervals. A read may be pending across an input
// boundary (especially a pipe read): charge only its overlap with this wall interval.
let busy = 0, since = 0, elapsed = 0, reads = 0, largestBatch = 0;
const sourceClock = (at: number) => elapsed + (busy ? at - since : 0);
function metered<T>(call: () => T): T {
  if (!busy++) since = clock();
  const stop = () => { if (!--busy) elapsed += clock() - since; };
  try {
    const value = call();
    if (value && typeof (value as Edwin).then === 'function') return (value as Edwin).finally(stop);
    stop(); return value;
  } catch (e) { stop(); throw e; }
}
function watchStream(name: string) {
  const factory = Ed[name];
  Ed[name] = (...args: unknown[]) => {
    const source = metered(() => factory(...args)), read = source.read.bind(source);
    const admit = source.admit?.bind(source);
    if (admit) source.admit = (...a: unknown[]) => metered(() => admit(...a));
    source.read = (...a: unknown[]) => metered(async () => {
      const page = await read(...a); reads++; largestBatch = Math.max(largestBatch, page.rows.length); return page;
    });
    return source;
  };
}
const records = new Map<string, number[][]>();
async function time(i: number, label: string, action: () => Promise<unknown>) {
  const start = clock(), from = sourceClock(start);
  let last = start, delay = 0;
  const tick = () => { const t = clock(); delay = Math.max(delay, t - last - 1); last = t; };
  const timer = setInterval(tick, 1);
  try { await action(); } finally { tick(); clearInterval(timer); }
  if (i >= 0) {
    const rows = records.get(label) ?? [];
    rows.push([last - start, sourceClock(last) - from, delay]); records.set(label, rows);
  }
}
const preview = () => Ed.windowList().find((w: Edwin) => w.buffer.mode === 'history-preview-mode')?.buffer;
async function answer(key: string, text: string) {
  await keys(key); assert.ok(E.mini, `missing ${key} prompt`);
  await keys([...text, 'RET'].join(' '));
}

async function compile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-report-bench-')), proc = fakeProc();
  const sourceFile = path.join(root, 'unit.c'), count = family === 'compile-first' || process.argv.includes('--small') ? 5000 : 100_000;
  // The host uses node:child_process, a real POSIX process group and actual file descriptors.
  const stamp = (st: fs.BigIntStats) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
  const probe = diagnosticProbe(stamp);
  Object.assign(host, { proc, files: {
    cwd: root, exists: (p: string) => metered(() => fs.existsSync(p)), resolve: (p: string) => path.resolve(root, p),
    truename: (p: string) => metered(() => fs.realpathSync.native(p)),
    stamp: (p: string) => metered(() => {
      const st = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
      return st ? stamp(st) : null;
    }),
    diagnosticIdentity: (...args: Parameters<typeof probe>) => metered(() => probe(...args)),
  } });
  const log = path.join(root, 'diagnostics');
  fs.writeFileSync(log, Array.from({ length: count }, (_, n) => `unit.c:${2 + n % 2}:1: error: ${String(n).padStart(6, '0')}\n`).join(''));
  fs.writeFileSync(sourceFile, 'first\nsecond\nthird\n');
  try {
    Ed.boot({ host }); await Ed.whenIdle();
    const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 24 }), draw() {} } });
    Ed.selectFrame(frame); watchStream('compileView');
    const origin = Ed.getBufferCreate('unit.c'); origin.file = sourceFile; origin.text = fs.readFileSync(sourceFile, 'utf8');
    Ed.markSaved(origin);
    Ed.setWindowBuffer(origin);
    const select = (buffer: Edwin) => {
      const w = Ed.windowList().find((w: Edwin) => w.buffer === buffer);
      assert.ok(w, `no window shows ${buffer.name}`); Ed.selectWindow(w); return w;
    };
    const prompt = async (command: string) => {
      L.set('compile-command', command); await keys('SPC c c'); assert.ok(E.mini, 'compile command prompt');
    };
    const report = () => Ed.getBuffer('*compilation*');
    const suffix = () => { const r = report()?.rope; return r ? r.slice(Math.max(0, r.length - 300), r.length) : ''; };
    // One complete 100k-line run per mode. Do not time viewport paging against a sleepy
    // producer or the initial empty report. Both use the normal, capped published output.
    await prompt('cat diagnostics'); await keys('RET');
    await until(`settled ${count}-line diagnostic report`, () => suffix().includes('Compilation finished'));
    const b = report(); assert.ok(suffix().includes(`error: ${String(count - 1).padStart(6, '0')}`));
    const diagnostics = L.evalText('(next-error--count (next-error--state))');
    console.log(`compile fixture: ${count} lines, ${fs.statSync(log).size} bytes, settled report ${b.rope.length} UTF-16 units / ${Ed.lineCountB(b)} lines, ${diagnostics} diagnostics`);
    select(origin); await keys('<cmd:first-error>'); assert.equal(Ed.lineNoB(origin, origin.pt), 2, E.echo);
    if (family === 'compile-first') {
      for (let i = -warmup; i < samples; i++) {
        await keys('M-g n'); assert.equal(Ed.lineNoB(origin, origin.pt), 3);
        await time(i, 'compile first-error', async () => {
          await keys('<cmd:first-error>'); assert.equal(Ed.lineNoB(origin, origin.pt), 2);
        });
      }
      return;
    }
    for (let i = -warmup; i < samples; i++) {
      const w = select(b); w.pt = b.pt = 0; w.start = 0; Ed.render();
      await time(i, 'compile SPC settled page', () => keys('SPC'));
      assert.ok(w.start > 0, `SPC did not advance the viewport: ${E.echo}`);
      const forward = w.start;
      await time(i, 'compile PageUp settled page', () => keys('<prior>'));
      assert.ok(w.start < forward, `PageUp did not retreat: ${E.echo}`);
      select(origin);
      await time(i, 'compile M-g n', () => keys('M-g n'));
      assert.equal(E.current, origin, E.echo); assert.equal(Ed.lineNoB(origin, origin.pt), 3);
      await time(i, 'compile M-g p', () => keys('M-g p'));
      assert.equal(E.current, origin, E.echo); assert.equal(Ed.lineNoB(origin, origin.pt), 2);
    }
    // Each measured control launches a fresh command that cats the same full log. Replacing
    // and interrupting an active build need not drain its remaining queue. A unique PID line
    // distinguishes genuinely new first output from a previous run in the same report.
    const command = 'echo run-$$; cat diagnostics; exec sleep 300';
    let lastID = '';
    const firstPage = async () => {
      let id = '';
      await until('new build and its first 64 diagnostic lines', () => {
        const r = report()?.rope; if (!r) return false;
        const head = r.slice(0, Math.min(3000, r.length));
        id = head.match(/^run-(\d+)$/m)?.[1] ?? '';
        return !!id && id !== lastID && head.includes('error: 000063\n');
      });
      lastID = id;
    };
    for (let i = -warmup; i < samples; i++) {
      select(origin); await prompt(command);
      await time(i, 'compile RET through first page', async () => { await keys('RET'); await firstPage(); });
      select(report());
      await time(i, 'compile g r, y through new first page', async () => { await keys('g r'); await keys('y'); await firstPage(); });
      await time(i, 'compile C-c C-k through exit', async () => {
        await keys('C-c C-k'); await until('interrupt status and reaped child', () => !proc.running().length && suffix().includes('Compilation interrupted'));
      });
    }
  } finally {
    Ed.viewStreams.shutdown(); for (const id of proc.running()) proc.kill(id, 'KILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function history() {
  Ed.boot({ host }); await Ed.whenIdle(); watchStream('historyView');
  for (const name of ['text', 'checkout']) {
    const fn = EdHistory[name]; EdHistory[name] = (...args: unknown[]) => metered(() => fn(...args));
  }
  const source = Ed.getBufferCreate('report-history'), n = 383; Ed.setWindowBuffer(source);
  L.CMD('report-bench-edit', '', '', '', () => { Ed.insertText(source, 'x'); return false; });
  let node16: number;
  for (let k = 0; k < n; k++) {
    await Ed.runCommand(L.intern('report-bench-edit'));
    if (k === 15) node16 = EdHistory.current(source);
  }
  const head = EdHistory.current(source);
  if (family === 'history-extra') {
    for (let i = -warmup; i < samples; i++) {
      await keys('g z'); const side = E.current, p = preview(), windows = Ed.windowList();
      await keys('['); await until('parent', () => p.rope.length === n - 1);
      await time(i, 'tree ] preferred', async () => {
        await keys(']'); await until('preferred preview', () => p.rope.length === n);
      });
      await time(i, 'tree v by node id', async () => {
        await answer('v', String(node16)); await until('preview node 16', () => p.rope.length === 16);
      });
      await time(i, 'tree d diff', async () => {
        await keys('d'); await until('unified diff', () => p.text.includes(`-${'x'.repeat(n)}\n`) && p.text.includes(`+${'x'.repeat(16)}\n`));
      });
      await time(i, 'tree d plain', async () => { await keys('d'); await until('plain preview', () => p.rope.length === 16); });
      await time(i, 'tree D side-by-side', async () => {
        await keys('D'); const panes = Ed.windowList();
        assert.ok(panes.length === 2 && panes[0].buffer.readOnly && panes[0].buffer.text === 'x'.repeat(16) && panes[1].buffer === source);
      });
      await time(i, 'tree C-c C-q return from comparison', async () => {
        await keys('C-c C-q'); assert.ok(E.current === side && Ed.windowList().every((w: Edwin, k: number) => w === windows[k]) && preview() === p);
      });
      await time(i, 'tree q dismiss', async () => {
        await keys('q'); assert.ok(E.current === source && Ed.windowList().length === 1 && !E.buffers.includes(side) && !E.buffers.includes(p));
      });
    }
    return;
  }
  for (let i = -warmup; i < samples; i++) {
    await time(i, 'tree g z head preview', async () => {
      await keys('g z'); await until('head preview', () => preview()?.rope.length === n);
    });
    const side = E.current;
    assert.match(side.text, /of 384/); assert.ok(side.text.split('\n').length <= 70);
    await time(i, 'tree 80 p cross-page preview', async () => {
      await keys('8 0 p'); await until('cross-page preview', () => preview().rope.length === n - 80);
    });
    assert.match(side.text, /of 384/);
    await time(i, 'tree [ parent preview', async () => {
      await keys('['); await until('parent preview', () => preview().rope.length === n - 81);
    });
    await time(i, 'tree R checkout', async () => {
      await keys('R'); await until('checked out and report closed', () => E.current === source && source.rope.length === n - 81);
    });
    await EdHistory.checkout(source, head); assert.equal(source.rope.length, n);
  }
}

async function journal() {
  const dir = makeDir(), name = 'report-journal.txt'; fs.writeFileSync(path.join(dir.dirs.notes, name), '');
  const daemon = await startEdwind(dir), writer = new EditClient(dir.cfg.socket, { device: 'report-writer' });
  let sync: Edwin;
  try {
    await writer.connect(); await writer.hello();
    const base = (await writer.open(name)).ver!; let ver = base;
    const latest = 'x'.repeat(96), older = latest.slice(0, 16);
    for (let i = 0; i < latest.length; i++) {
      const reply = await writer.edit(name, ver, [[i, '', 'x']]); assert.equal(reply.t, 'ack'); ver = reply.ver;
    }
    sync = await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'report-bench' }); await Ed.whenIdle();
    watchStream('historyView'); watchStream('jobsView');
    const source = await Ed.sync.open(name); Ed.setWindowBuffer(source);
    const call = Ed.sync.call.bind(Ed.sync); let replies = 0;
    Ed.sync.call = (opts: Edwin) => opts.cmd !== 'buffer-history' ? call(opts) : metered(async () => {
      const reply = await call(opts); replies++; return reply;
    });
    if (family === 'journal-extra') {
      for (let i = -warmup; i < samples; i++) {
        await keys('g H'); const p = preview(); assert.equal(p?.text, latest);
        await time(i, 'journal v by version', async () => {
          await answer('v', String(base + older.length)); await until('version 16', () => p.text === older);
        });
        await time(i, 'journal t by timestamp', async () => {
          await answer('t', '0'); await until('oldest at epoch', () => p.text === '' && E.current.text.includes(`Version ${base} ·`));
        });
        await time(i, 'journal G latest', async () => {
          await keys('G'); await until('latest journal', () => p.text === latest && E.current.text.includes(`Version ${ver} ·`));
        });
        await keys('q');
      }
      return;
    }
    // Fence on the actual write to the Unix socket, not on a synthetic slow response.
    // Send C-g while the first inspect is in flight and wait for its real reply.
    const socket = Ed.sync.sock, send = socket.send.bind(socket), originalWindow = E.sel;
    let sent: ReturnType<typeof Promise.withResolvers<string>>, interrupted: string | undefined;
    socket.send = (line: string) => {
      send(line);
      const m = JSON.parse(line);
      if (m.t === 'call' && m.cmd === 'buffer-history' && m.args[0].action === 'inspect') sent.resolve(m.rid);
      else if (m.t === 'interrupt') interrupted = m.rid;
    };
    try {
      for (let i = -warmup; i < samples; i++) {
        sent = Promise.withResolvers<string>(); interrupted = undefined;
        const before = replies;
        await time(i, 'journal g H, C-g through cancelled inspect', async () => {
          const opening = keys('g H');
          const rid = await Promise.race([sent.promise, opening.then(() => { throw Error('Journal open did not await initial inspect'); })]);
          assert.ok(!preview() && E.sel === originalWindow && E.current === source);
          await Promise.all([opening, keys('C-g')]);
          assert.equal(interrupted, rid);
          await until('cancelled inspect reply', () => replies > before);
        });
        assert.ok(!preview() && E.sel === originalWindow && E.current === source);
      }
    } finally { socket.send = send; }
    for (let i = -warmup; i < samples; i++) {
      await time(i, 'journal g H through latest preview', async () => {
        await keys('g H'); await until('journal head preview', () => preview()?.text === latest);
      });
      await time(i, 'journal 80 n through older preview', async () => {
        await keys('8 0 n'); await until('selected journal version', () => preview().text === older);
      });
      const before = replies;
      await time(i, 'journal RET through re-inspection', async () => {
        await keys('RET'); await until('checked refresh', () => replies > before && /Version \d+ ·/.test(E.current.text));
      });
      assert.equal(preview().text, older); await keys('q'); assert.equal(E.current, source);
    }
    // Measure real conditional restores separately so they don't change what an 80-step
    // inspection in the fixed 97-version navigation fixture means. Each restore appends a
    // journal version. An independent writer restores the initial text between samples.
    for (let i = -warmup; i < samples; i++) {
      await keys('g H'); await until('head before restore', () => preview()?.text === latest);
      await keys('v'); await keys([...String(base + older.length), 'RET'].join(' '));
      await until('historical preview before restore', () => preview().text === older);
      const previous = source.sver;
      await time(i, 'journal R through replicated restore', async () => {
        await keys('R'); await until('restored version replicated and report closed',
          () => E.current === source && source.sver > previous && source.text === older);
      });
      const reset = await writer.edit(name, source.sver, [[older.length, '', latest.slice(older.length)]]);
      assert.equal(reset.t, 'ack'); await until('reset replicated', () => source.sver === reset.ver && source.text === latest);
    }
    // A real remote job whose result is fetched on RET, not embedded in the catalogue.
    // Wait for replication before opening the list; keep the actual output RPC on the clock.
    const jobName = 'daemon bench result', result = 'z'.repeat(16_384);
    const launched = await writer.form(`(begin (job-wait (start-job "${jobName}" (lambda () (make-string 16384 #\\z)) #f)) #t)`);
    assert.equal(launched.value, '#t', JSON.stringify(launched.error));
    let remote: Edwin;
    await until('completed daemon job replicated', () => {
      remote = Ed.jobs.list(128).find((j: Edwin) => j.name === jobName); return remote?.state === 'done';
    });
    const read = remote.readOutput.bind(remote); let requests = 0;
    remote.readOutput = () => metered(() => { requests++; return read(); });
    for (let i = -warmup; i < samples; i++) {
      const before = requests; await keys('<cmd:list-jobs>'); const list = E.current;
      const line = list.text.split('\n').findIndex((s: string) => s.includes(jobName));
      assert.ok(line >= 2); list.pt = Ed.lineStartB(list, line + 1);
      assert.equal(requests, before);
      await time(i, 'jobs RET daemon result', async () => {
        await keys('RET'); await until('16 KiB result displayed', () => E.current !== list && E.current.rope.length >= result.length);
      });
      assert.equal(requests, before + 1); assert.ok(E.current.text.endsWith(result));
      Ed.setWindowBuffer(list); await keys('q'); Ed.setWindowBuffer(source);
    }
  } finally { sync?.shutdown(); writer.close(); await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); }
}

async function localJournal() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-report-history-'));
  const sidecars = path.join(dir, 'file-history'), lock = path.join(sidecars, 'write.lock');
  fs.mkdirSync(sidecars);
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  let written = '';
  // Only the native filesystem/crypto bindings are supplied by Node. The actual standalone
  // runtime loads and indexes each durable sidecar, reconstructs the version, transforms
  // the selective undo, journals it, and schedules its normal delayed checkpoint.
  const io = {
    aiSha256: hash,
    fileStamp: (p: string) => {
      const st = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeNs}` : null;
    },
    pathAbsent: (p: string) => !fs.existsSync(p),
    lstat: (p: string) => {
      const st = fs.lstatSync(p, { throwIfNoEntry: false }); if (!st) return null;
      return { kind: st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other', size: st.size, mtime: st.mtimeMs };
    },
    readRegularFileBytes: (p: string, limit: number) => {
      const st = fs.lstatSync(p); return st.isFile() && st.size <= limit ? fs.readFileSync(p) : null;
    },
    decodeUtf8: (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    mkdirs: (p: string, mode: number) => fs.mkdirSync(p, { recursive: true, mode }),
    readDir: (p: string) => fs.readdirSync(p, { withFileTypes: true }).map(e => [e.name, e.isDirectory()]),
    tryStateLock: (p: string) => { assert.equal(p, lock); return fs.openSync(p, 'wx', 0o600); },
    releaseStateLock: (fd: number) => { fs.closeSync(fd); fs.unlinkSync(lock); },
    writeFile: (p: string, text: string) => {
      const temp = p + '.tmp', fd = fs.openSync(temp, 'wx', 0o600);
      try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temp, p);
      const parent = fs.openSync(path.dirname(p), 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      written = p;
    },
  };
  Object.assign(globalThis, { EdNativeHost: { STATE_DIR: dir, join: path.join, truename: fs.realpathSync.native },
    __n: Object.fromEntries(Object.entries(io).map(([k, fn]) => [k, (...args: unknown[]) => metered(() => Reflect.apply(fn, io, args))])) });
  try {
    Ed.boot({ host }); await Ed.whenIdle();
    const url = new URL('../native/js/history-runtime.mts', import.meta.url);
    const { installStandaloneHistory } = await import(url.href); installStandaloneHistory((p: string) => p.startsWith(sidecars + path.sep));
    watchStream('historyView');
    const owner = Ed.hooks.retainedHistory;
    Ed.hooks.retainedHistory = (b: Edwin) => {
      const journal = owner(b); if (!journal) return null;
      for (const k of ['writers', 'undoWriter']) {
        const fn = journal[k].bind(journal); journal[k] = (...a: unknown[]) => metered(() => fn(...a));
      }
      return journal;
    };
    const latest = 'ab'.repeat(48), selected = latest.slice(0, -1), undone = latest.slice(0, -2) + 'b';
    const batches = [...latest].map((c, i) => ({ by: i % 2 ? 'bob' : 'alice', at: 1000 + i, ops: [[i, '', c]] }));
    for (let i = -warmup; i < samples; i++) {
      const file = path.join(dir, `subject-${i}.txt`), sidecar = path.join(sidecars, hash(JSON.stringify(file)) + '.json');
      fs.writeFileSync(file, latest);
      fs.writeFileSync(sidecar, JSON.stringify({ format: 1, file, incarnation: crypto.randomUUID(),
        base: { ver: 0, at: 0, by: null, text: '' }, batches }));
      const b = Ed.getBufferCreate(path.basename(file)); b.file = file; b.text = fs.readFileSync(file, 'utf8');
      Ed.setWindowBuffer(b); Ed.hooks.visited(b, file, true);
      await keys('g H'); const p = preview(); assert.equal(p?.text, latest); assert.equal(E.current.mode, 'history-local-view-mode');
      await time(i, 'local journal w filter writer', async () => {
        await answer('w', 'alice'); await until('alice version 95', () => p.text === selected && E.current.text.includes('Version 95 ·'));
      });
      await time(i, 'local journal U through durable checkpoint', async () => {
        await time(i, 'local journal U selective undo', async () => {
          await keys('U'); await until('selective undo installed', () => E.current === b && b.text === undone && !E.buffers.includes(p));
        });
        await until('selective undo checkpointed', () => written === sidecar);
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(sidecar, 'utf8')).batches.at(-1).of, ['alice', 95]);
    }
  } finally { host.suspend(); fs.rmSync(dir, { recursive: true, force: true }); }
}

async function jobs() {
  Ed.boot({ host }); await Ed.whenIdle(); watchStream('jobsView');
  const gate = Promise.withResolvers<void>();
  const jobs = Array.from({ length: 96 }, (_, i) => Ed.jobs.start({ name: `unit-${String(i).padStart(3, '0')}` }, (ctx: Edwin) => {
    ctx.progress({ fraction: .5, message: 'working' }); ctx.write(`output for unit ${i}\n`); return gate.promise;
  }));
  await until('jobs launched', () => jobs.every(j => j.output));
  const names = () => [...E.current.text.matchAll(/\bunit-\d{3}\b/g)].map(m => m[0]);
  const check = (first: number) => assert.deepEqual(names(), jobs.slice(first, first + 16).map(j => j.name));
  try {
    for (let i = -warmup; i < samples; i++) {
      const first = i + warmup;
      if (family === 'jobs-extra') {
        await keys('<cmd:list-jobs>'); check(0); const list = E.current;
        await time(i, 'jobs q dismiss', async () => {
          await keys('q'); assert.ok(E.current !== list && !E.buffers.includes(list) && !Ed.windowList().some((w: Edwin) => w.buffer === list));
        });
        continue;
      }
      await time(i, 'jobs open', () => keys('<cmd:list-jobs>')); check(first);
      const list = E.current;
      await time(i, 'jobs ] next page', () => keys(']')); check(first + 16);
      await time(i, 'jobs [ previous page', () => keys('[')); check(first);
      await time(i, 'jobs g refresh', () => keys('g')); check(first);
      await time(i, 'jobs RET output', () => keys('RET'));
      assert.notEqual(E.current, list); assert.ok(E.current.text.includes(`output for unit ${first}\n`));
      Ed.setWindowBuffer(list);
      const cancelled = new RegExp(`^${jobs[first].id}  ${jobs[first].name}  \\[editor\\]  cancelled\\b`);
      await time(i, 'jobs c through refreshed page', async () => {
        await keys('c'); await until('cancellation and refreshed selection',
          () => jobs[first].state === 'cancelled' && cancelled.test(list.text.slice(list.pt)));
      });
      await keys('q'); assert.notEqual(E.current, list);
    }
  } finally { gate.resolve(); await Promise.allSettled(jobs.map(j => j.promise)); }
}

await families[family as keyof typeof families]();
assert.ok(reads && largestBatch <= 64, 'did not use the bounded view source');
console.log(`${process.version} ${process.platform} ${process.arch}, ${mode} ${family}, ${warmup} warmups + ${samples} samples; ${reads} provider reads, largest batch ${largestBatch}`);
for (const [label, rows] of records) {
  assert.equal(rows.length, samples);
  const p95 = (col: number) => rows.map(row => row[col]).sort((a, b) => a - b)[Math.ceil(.95 * samples) - 1].toFixed(2);
  console.log(`${mode} | ${label} | ${p95(0)} / ${p95(1)} / ${p95(2)}`);
}
