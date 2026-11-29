// Node 24: node test/threads-bench.mts
//          node test/threads-bench.mts --commands [/path/to/baseline-checkout]
//          node test/threads-bench.mts --lex
// Each row uses a fresh process. For checkout comparisons, strip both trees or neither.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { availableParallelism, cpus, release } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Edwin, NodeHost } from './headless.mts';

const tree = path.resolve(import.meta.dirname, '..');
const sizes = [0, 1, 2, 4, 8]; // 0 is ordinary Scheme map, not parallel-map's local fallback.
const items = 32, chunk = 4, full = 32768;
const stepsToTest = [0, 8, 32, 128, 512, 2048, 8192, full];
const fullWarmup = 4, fullSamples = 7, sweepWarmup = 2, sweepSamples = 9;
const noopWarmup = 12, noopSamples = 64, copyWarmup = 3, copySamples = 12;
const idleMs = 1000, commandWarmup = 128, commandSamples = 256, commandProcesses = 3;
const now = () => performance.now();
const rss = () => process.memoryUsage.rss() / (1024 * 1024);

function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  return { min: sorted[0], median: (sorted[n >> 1] + sorted[(n - 1) >> 1]) / 2, p95: sorted[Math.ceil(n * .95) - 1], max: sorted[n - 1] };
}

type Pool = { ok: boolean; size: number; alive: number };
async function boot(root: string, workers: boolean, count?: number) {
  const harness: typeof import('./headless.mts') = await import(pathToFileURL(path.join(root, 'test/headless.mts')).href);
  const host: NodeHost = harness.createHost({ configDir: null, workers });
  if (workers) assert.ok(host.workers, host.workersUnavailable || 'Node worker pool is unavailable');
  if (count !== undefined) host.workerCount = count; // Override the production CPU cap before loading the core.
  const makeWorker = host.makeWorker.bind(host);
  let starts = 0;
  host.makeWorker = data => { starts++; return makeWorker(data); };
  const Ed = harness.loadEdwin(host);
  Ed.boot({ host });
  await Ed.whenIdle();
  const { L, EdPool: pool } = globalThis as typeof globalThis & { L: Edwin; EdPool: Pool };
  return { Ed, L, pool, starts: () => starts };
}

async function trials(run: () => unknown, verify: (value: unknown) => void, warmup: number, samples: number, future: boolean) {
  const ms: number[] = [];
  for (let i = -warmup; i < samples; i++) {
    const start = now(), result = run();
    const value = future ? await result : result;
    const elapsed = now() - start;
    verify(value);
    if (i >= 0) ms.push(elapsed);
  }
  return { ...summary(ms), samples: ms };
}

async function scheme(root: string, workers: number) {
  const beforeCoreMiB = rss();
  const { L, pool, starts } = await boot(root, workers > 0, workers || undefined);
  L.resetOps();
  L.evalText(`
    (define (bench-spin input)
      (let loop ((n (car input)) (acc (cdr input)))
        (if (= n 0) acc (loop (- n 1) (modulo (+ (* acc 33) 1) 65521)))))
    (define (bench-serial xs) (map bench-spin xs))
    (define (bench-parallel xs chunk) (parallel-map bench-spin xs chunk))
    (define (bench-ping k) (thread-run (lambda () (thread-id)) :worker k))
    (define (bench-route xs chunk) (parallel-map (lambda (x) (thread-id)) xs chunk))
    (define (bench-echo x) (thread-run (lambda (v) (cons (thread-id) v)) x :worker 0))`);
  const call = (name: string, ...args: unknown[]): unknown => { L.resetOps(); return L.call(name, args); };
  const seeds = Array.from({ length: items }, (_, i) => i * 97 + 3);
  const inputs = (steps: number) => L.listOf(seeds.map(seed => L.cons(steps, seed)));
  const expected = (steps: number) => seeds.map(seed => {
    let acc = seed;
    for (let i = 0; i < steps; i++) acc = (acc * 33 + 1) % 65521;
    return acc;
  });

  const idleMiB = rss();
  assert.equal(starts(), 0, 'the first isolate must be cold');
  assert.equal(pool.alive, 0);
  let transport = null;
  if (workers) {
    assert.ok(pool.ok);
    assert.equal(pool.size, workers);
    let start = now();
    const first = await call('bench-ping', 0);
    const firstIsolateMs = now() - start, afterFirstMiB = rss();
    assert.equal(first, 0, 'first request ran in isolate 0');
    assert.equal(starts(), 1);
    assert.equal(pool.alive, 1);

    // Force exactly the requested capacity to be ready before sampling throughput.
    start = now();
    const otherSlots = await Promise.all(Array.from({ length: workers - 1 }, (_, i) => call('bench-ping', i + 1)));
    const remainingIsolatesMs = workers > 1 ? now() - start : null, allWorkersMiB = rss();
    otherSlots.forEach((id, i) => assert.equal(id, i + 1));
    assert.equal(starts(), workers);
    assert.equal(pool.alive, workers);
    const probe: number[] = L.arr(await call('bench-route', inputs(0), chunk));
    assert.equal(probe.length, items);
    assert.deepEqual([...new Set(probe)].sort((a, b) => a - b), Array.from({ length: workers }, (_, i) => i));

    const pingMs = await trials(() => call('bench-ping', 0), v => assert.equal(v, 0), noopWarmup, noopSamples, true);
    const nestedRows = 512;
    const nested = L.listOf(Array.from({ length: nestedRows }, (_, i) =>
      L.list(i, L.call('vector', [L.intern('entry'), L.mkchar(0x03bb), L.list(i * 5, `value ${i}`)]))));
    const text = Array.from({ length: 65536 }, (_, i) => `${i}  Parallel Scheme copy: λ café 漢字 𝄞\n`).join('');
    const copies = [];
    for (const payload of [
      { kind: 'scalar', value: 17, units: { number: 17 } },
      { kind: 'nested-list-vector', value: nested, units: { rows: nestedRows } },
      { kind: 'large-text', value: text, units: { utf16CodeUnits: text.length, utf8Bytes: Buffer.byteLength(text) } },
    ]) {
      const roundTripMs = await trials(() => call('bench-echo', payload.value), v => {
        assert.equal(L.car(v), 0, 'echo ran in isolate 0');
        const copy = L.cdr(v);
        if (payload.kind === 'nested-list-vector') {
          assert.notEqual(copy, payload.value, 'pairs are copied');
          assert.ok(L.equal(copy, payload.value), 'nested values survived the round trip');
        } else assert.ok(copy === payload.value, `${payload.kind} survived the round trip`);
      }, copyWarmup, copySamples, true);
      copies.push({ kind: payload.kind, ...payload.units, roundTripMs });
    }
    transport = { firstIsolateMs, remainingIsolatesMs, afterFirstMiB, allWorkersMiB, probe, pingMs, copies };
  } else assert.equal(pool.ok, false);

  const runMap = async (steps: number, warmup: number, samples: number) => {
    const xs = inputs(steps), want = expected(steps);
    let values: number[] = [];
    const wallMs = await trials(
      workers ? () => call('bench-parallel', xs, chunk) : () => call('bench-serial', xs),
      result => { values = L.arr(result); assert.deepEqual(values, want); }, warmup, samples, workers > 0);
    return { stepsPerItem: steps, totalSteps: steps * items, wallMs, values };
  };
  // Warm the nontrivial workload before the crossover sweep, including the zero-work map control.
  const fixedWork = await runMap(full, fullWarmup, fullSamples);
  const sweep = [];
  for (const steps of stepsToTest) sweep.push(steps === full ? fixedWork : await runMap(steps, sweepWarmup, sweepSamples));
  assert.equal(starts(), workers, 'no isolate restarted during measurement');
  assert.equal(pool.alive, workers);
  return { workers, rssMiB: { beforeCore: beforeCoreMiB, idle: idleMiB, afterWorkload: rss(), peak: process.resourceUsage().maxRSS / 1024 }, transport, sweep };
}

async function commands(root: string) {
  const beforeCore = rss();
  const { Ed, L, pool, starts } = await boot(root, true);
  const afterBoot = rss();
  await sleep(idleMs); // Let eager workers on a baseline checkout come up; do not read pool.ready.
  const idle = { rssMiB: rss(), workers: pool.alive, started: starts(), capacity: pool.size };
  L.resetOps();
  L.evalText('(switch-to-buffer "thread-bench.txt") (fundamental-mode) (evil-emacs-state) (set! display-line-numbers #f)');
  const b = Ed.E.current, firstLine = 'Benchmark line edited by ordinary input.';
  const original = `${firstLine}\n${'Stable surrounding text for the display model.\n'.repeat(199)}`;
  b.text = original;
  b.pt = 0;
  type Model = { lines: { text: string }[][] };
  let model: Model | undefined, draws = 0;
  const frame = Ed.makeFrame(null, { buffer: b, backend: {
    size: () => ({ cols: 80, rows: 24 }), draw: (m: Model) => { model = m; draws++; },
  } });
  frame.focused = true;
  try {
    const all: number[] = [], insert: number[] = [], backspace: number[] = [];
    for (let i = -commandWarmup; i < commandSamples; i++) {
      const inserting = i % 2 === 0, previousDraws = draws, start = now();
      Ed.feedKey(inserting ? 'x' : 'DEL');
      await Ed.whenIdle();
      const elapsed = now() - start;
      assert.equal(b.pt, inserting ? 1 : 0);
      assert.equal(b.rope.length, original.length + (inserting ? 1 : 0));
      assert.ok(draws > previousDraws && model, 'key dispatched and model redrawn');
      assert.equal(model.lines[0].map(s => s.text).join('').trimEnd(), (inserting ? 'x' : '') + firstLine);
      if (i >= 0) { all.push(elapsed); (inserting ? insert : backspace).push(elapsed); }
    }
    assert.equal(b.text, original);
    return { idle, afterCommands: { rssMiB: rss(), workers: pool.alive, started: starts() },
      rssMiB: { beforeCore, afterBoot }, keyToIdleMs: summary(all), insertMs: summary(insert), backspaceMs: summary(backspace) };
  } finally { frame.destroy(); }
}

/* Exercise the same soft lexer entry redisplay uses, once per independently editable buffer. */
async function lexWork(workers: number) {
  const { Ed, L, pool } = await boot(tree, workers > 0, workers || undefined);
  if (workers) {
    L.evalText('(define (lex-ping k) (thread-run (lambda () (thread-id)) :worker k))');
    await Promise.all(Array.from({ length: workers }, (_, k) => L.call('lex-ping', [k])));
  }
  L.evalText('(fundamental-mode) (evil-emacs-state)');
  const input = Ed.E.current;
  const text = '(define (walk x) (if (pair? x) (begin (display "needle") (walk (cdr x))) #f)) ; trailing comment\n'.repeat(50000);
  const wall: number[] = [], key: number[] = [];
  for (let i = -1; i < 5; i++) {
    const buffers = Array.from({ length: 4 }, (_, k) => {
      const b = Ed.getBufferCreate(`lex-bench-${i}-${k}.scm`);
      b.text = '; ' + i + '\n' + text;
      return b;
    });
    const start = now(), len = input.rope.length;
    Ed.feedKey('x');
    for (const b of buffers) Ed.lexOf(b, true);
    await Ed.whenIdle();
    const inputMs = now() - start;
    const completed = () => buffers.every(b => b._lv === b.ver && b._lc?.length === b.rope.length);
    while (!completed() && now() - start < 20000) await sleep(1);
    assert.ok(completed(), 'all four class arrays must match the live revision');
    assert.equal(input.rope.length, len + 1);
    assert.ok(buffers.every(b => b._lc[0] === Ed.C.CMT && b._lc[b.text.indexOf('(')] === Ed.C.PAR));
    if (i >= 0) { wall.push(now() - start); key.push(inputMs); }
    for (const b of buffers) L.call('kill-buffer', [b]);
  }
  return { workers, ready: pool.alive, buffers: 4, utf16CodeUnitsPerBuffer: text.length, wallMs: summary(wall), keyToEditMs: summary(key) };
}

function isolated<T>(mode: string, root: string, ...args: string[]): T {
  const stdout = execFileSync(process.execPath, [...process.execArgv, import.meta.filename, mode, root, ...args],
    { cwd: root, encoding: 'utf8', timeout: 180000 });
  return JSON.parse(stdout.trim().split('\n').at(-1)!);
}

const runtime = () => ({ node: process.version, v8: process.versions.v8, platform: process.platform, release: release(),
  arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length, availableParallelism: availableParallelism(),
  flags: process.execArgv, nodeOptions: process.env.NODE_OPTIONS || null });
const report = (x: unknown) => console.log(JSON.stringify(x, null, 2));
const args = process.argv.slice(2);
if (args[0] === '--scheme-child' && args.length === 3) {
  const n = Number(args[2]);
  assert.ok(sizes.includes(n));
  console.log(JSON.stringify(await scheme(args[1], n)));
} else if (args[0] === '--commands-child' && args.length === 2) {
  console.log(JSON.stringify(await commands(args[1])));
} else if (args[0] === '--lex-child' && args.length === 3) {
  console.log(JSON.stringify(await lexWork(Number(args[2]))));
} else if (args[0] === '--lex' && args.length === 1) {
  report({ runtime: runtime(), rows: [0, 1, 2, 4].map(n => isolated('--lex-child', tree, String(n))) });
} else if (args[0] === '--commands' && args.length <= 2) {
  const variants = [tree, ...(args[1] ? [path.resolve(args[1])] : [])].map(root => ({ root, runs: [] as Awaited<ReturnType<typeof commands>>[] }));
  for (let i = 0; i < commandProcesses; i++) {
    for (const { root, runs } of i % 2 ? [...variants].reverse() : variants) runs.push(isolated('--commands-child', root));
  }
  const stats = variants.map(({ root, runs }) => ({ root, keyToIdleMs: summary(runs.map(r => r.keyToIdleMs.median)), runs }));
  report({ runtime: runtime(), methodology: 'Fresh Node editor processes; ordinary insert/backspace keys to command idle after model redraw (80×24; no paint or VSync). Checkout order alternates.',
    idleMs, commandWarmup, commandSamples, variants: stats,
    currentOverBaseline: stats.length === 2 ? stats[0].keyToIdleMs.median / stats[1].keyToIdleMs.median : null });
} else if (!args.length) {
  const rows = sizes.map(n => isolated<Awaited<ReturnType<typeof scheme>>>('--scheme-child', tree, String(n)));
  const [serial, oneWorker] = rows;
  const compare = rows.slice(1).map(({ workers, sweep }) => {
    const points = sweep.map(({ stepsPerItem, wallMs }, i) => ({ stepsPerItem, serialMs: serial.sweep[i].wallMs.median, parallelMs: wallMs.median }));
    const overheadMs = points[0].parallelMs - points[0].serialMs;
    // Report a tested point only if every measured larger workload also beats the serial median.
    const crossover = points.findIndex((p, i) => p.stepsPerItem > 0 && points.slice(i).every(q => q.parallelMs < q.serialMs));
    const fixedMs = sweep.at(-1)!.wallMs.median;
    return { workers, fixedWorkSpeedupVsSerial: serial.sweep.at(-1)!.wallMs.median / fixedMs,
      fixedWorkSpeedupVsOneWorker: oneWorker.sweep.at(-1)!.wallMs.median / fixedMs,
      overheadMs, idealBreakEvenSerialWorkMs: workers > 1 ? Math.max(0, overheadMs) / (1 - 1 / workers) : null,
      observedCrossover: crossover < 0 ? null : { firstFaster: points[crossover], previousTested: points[crossover - 1] } };
  });
  report({ runtime: runtime(), tree,
    methodology: 'Fresh process per pool size; cold ping after boot, warmed Scheme calls through Node EdPool, tagged values echoed to isolate 0. RSS is process-wide without forced GC. Map times include submission through result delivery, not input construction or validation.',
    items, chunk, fullWarmup, fullSamples, sweepWarmup, sweepSamples, noopWarmup, noopSamples, copyWarmup, copySamples, compare, rows });
} else throw Error('usage: node test/threads-bench.mts [--lex | --commands [baseline-checkout]]');
