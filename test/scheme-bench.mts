// Node 24: node --stack-size=6900 test/scheme-bench.mts [repetitions] [--commands | --evaluators]
//
// Runs each benchmark on src/scheme.ts with the shadow stack compiled in and compiled out
// (globalThis.SCHEME_SHADOW_STACK = false at load), in generator mode (globalThis.SCHEME_MODE = 'gen',
// edwind's evaluator, R4.38), and, for information, on the evaluator before the shadow stack (the
// newest commit whose scheme.js has none). Editor versions boot in independent processes.
// The evaluator limits are +10% for the shadow stack and 3x direct time for generator mode
// (geometric means across workloads). Each editor workload/path/mode has its own +10%
// CPU and elapsed limits against Edwin 0.5.5 (git archive, or EDWIN_SCHEME_BASELINE).
// Gate the shadow stack on the median full-suite estimate, not the most favourable layout.
// The generator and editor/version comparisons retain their independent layout-min budgets.
import { stripTypeScriptTypes } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import vm from 'node:vm';
import { ROOT, SCHEME_SOURCE } from './scheme-load.mts';
import type { Scheme } from './scheme-load.mts';

const args = process.argv.slice(2);
const REPS = Number(args[0]?.startsWith('--') ? 4 : args.shift() ?? 4);
if (!Number.isSafeInteger(REPS) || REPS < 1) throw new Error('repetitions must be a positive integer');
const LIMIT = 0.10;
const GEN_LIMIT = 3.0;

// Compare the entire command path, not evalForm or the Lisp call-interactively primitive (which
// can bypass editor dispatch). The release and the candidate each boot their own real editor.
const RELEASE = '097eb432e3e6fabdfead47b91b88dae8bd0429b8'; // v0.5.5
const WORKLOADS = [
  // Long enough to cross the frame's initial 64 ms CPU slice on the reference machine.
  { name: 'let loop', expr: `(let loop ((i 1000000) (s 0))
      (if (= i 0) s (let ((next (- i 1)) (total (+ s i))) (loop next total))))`, result: 1000000 * 1000001 / 2 },
  { name: 'cond loop', expr: `(let loop ((i 100000) (s 0))
      (cond ((= i 0) s) ((< i 0) #f) (else (loop (- i 1) (+ s i)))))`, result: 100000 * 100001 / 2 },
  { name: 'for-each', expr: `(let ((s 0)) (do ((n 0 (+ n 1))) ((= n 200) s)
      (for-each (lambda (x) (set! s (+ s x))) bench-items)))`, result: 200 * 999 * 1000 / 2 },
  { name: 'filter', expr: `(do ((n 0 (+ n 1)) (s 0 (+ s (length (filter (lambda (x) (< x 500)) bench-items)))))
      ((= n 200) s))`, result: 200 * 500 },
  { name: 'fib 22', expr: '(bench-fib 22)', result: 17711 },
  { name: 'do loop 3e5', expr: '(do ((i 0 (+ i 1)) (s 0 (+ s i))) ((= i 300000) s))', result: 300000 * 299999 / 2 },
  { name: 'map/fold', expr: `(let loop ((n 40) (s 0))
      (if (= n 0) s (loop (- n 1) (+ s (fold + 0 (map (lambda (x) (* x x)) bench-items))))))`,
    result: 40 * 999 * 1000 * 1999 / 6 },
  { name: 'editor primitive', expr: `(do ((i 0 (+ i 1)) (s 0 (+ (point) s))) ((= i 300000) s))`, result: 300000 },
  { name: 'call/cc + dynamic-wind', expr: `(let ((n 0))
      (define (before) (set! n (+ n 1)))
      (define (after) (set! n (+ n 2)))
      (do ((i 0 (+ i 1))) ((= i 10000) n)
        (call/cc (lambda (k) (dynamic-wind before (lambda () (k #f)) after)))))`, result: 30000 },
];

const MODES = ['direct', 'gen'] as const;
const PATHS = ['command', 'eval'] as const;
const LAYOUTS = 5, WARMUP = 3;
type Sample = [cpu: number, wall: number, result?: string];
type Trial = Sample[]; // adjacent observations, indexed by variant
type Cell = Trial[][]; // one set of paired trials per independent process group

async function* editorSamples(root: string, mode: typeof MODES[number]): AsyncGenerator<Sample> {
  const { createHost, loadEdwin }: typeof import('./headless.mts') = await import(pathToFileURL(join(root, 'test/headless.mts')).href);
  const host = createHost({ workers: false }), Ed = loadEdwin(host, { mode });
  Ed.boot({ host });
  await Ed.whenIdle();
  const { L } = globalThis as unknown as { L: typeof Ed.L };
  assert.equal(L.S.mode, mode);
  L.evalText(`(define (bench-fib n) (if (< n 2) n (+ (bench-fib (- n 1)) (bench-fib (- n 2)))))
              (define bench-items (iota 1000)) (define bench-result #f)`);
  for (const [i, work] of WORKLOADS.entries()) {
    const proc = `bench-work-${i}`, cmd = `bench-command-${i}`;
    L.evalText(`(define (${proc}) ${work.expr})
                (define-command (${cmd}) (set! bench-result (${proc}))) (global-set-key "<f13>" '${cmd})`);
    const expr = `(${proc})`;
    for (const path of PATHS) {
      for (let rep = -WARMUP; rep < REPS; rep++) {
        L.resetOps();
        L.S.gset('bench-result', false);
        const start = process.threadCpuUsage(), t = performance.now();
        let value;
        if (path === 'command') { Ed.feedKey('<f13>'); await Ed.whenIdle(); }
        else value = L.evalText(expr);
        const wall = performance.now() - t, cpu = process.threadCpuUsage(start);
        assert.equal(path === 'command' ? L.S.gref('bench-result') : value, work.result, `${cmd}/${path}: ${Ed.E.echo}`);
        yield [(cpu.user + cpu.system) / 1000, wall];
      }
    }
  }
}

// Run only one group at a time. Match V8's hash seed across variants, vary it across
// groups, and let the normal optimizing tiers compile synchronously during warmup.
// This avoids treating many observations of one lucky JIT layout as independent votes.
async function measure(jobs: string[][], cellCount: number): Promise<Cell[]> {
  const cells: Cell[] = Array.from({ length: cellCount }, () => []);
  for (let i = 0; i < LAYOUTS; i++) {
    const workers = jobs.map(args => {
      const child = spawn(process.execPath, [...process.execArgv, `--random-seed=${i + 1}`,
        '--no-concurrent-recompilation', import.meta.filename, String(REPS), ...args],
      { stdio: ['pipe', 'pipe', 'inherit'] });
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const closed = new Promise<number | null>(resolve => child.once('close', resolve));
      return {
        async next(): Promise<Sample> {
          child.stdin.write('\n');
          const line = await lines.next();
          if (line.done) throw new Error(`benchmark child exited: ${args.join(' ')}`);
          return JSON.parse(line.value);
        },
        async close() { child.stdin.end(); assert.equal(await closed, 0, args.join(' ')); },
      };
    });
    try {
      for (const cell of cells) {
        const trials: Trial[] = [];
        for (let r = 0; r < WARMUP + REPS; r++) {
          const trial: Trial = [];
          for (let j = 0; j < workers.length; j++) {
            const v = (r + i + j) % workers.length; // rotate the first variant
            trial[v] = await workers[v].next();
          }
          if (r >= WARMUP) trials.push(trial);
        }
        cell.push(trials);
      }
    } finally { await Promise.all(workers.map(w => w.close())); }
  }
  return cells;
}

function layoutMedians(cell: Cell, statistic: (t: Trial) => number): number[] {
  return cell.map(trials => median(trials.map(statistic)));
}

function typical(cell: Cell, statistic: (t: Trial) => number): number {
  return median(layoutMedians(cell, statistic));
}

async function commandGate(): Promise<boolean> {
  const provided = process.env.EDWIN_SCHEME_BASELINE;
  const temp = provided ? null : mkdtempSync(join(tmpdir(), 'edwin-bench-'));
  try {
    if (temp) {
      const archive = join(temp, 'release.tar');
      execFileSync('git', ['archive', '-o', archive, RELEASE, 'src', 'scm', 'server', 'test/headless.mts'], { cwd: ROOT });
      execFileSync('tar', ['xf', archive, '-C', temp]);
    }
    const roots = [ROOT, temp ?? resolve(provided!)];
    let ok = true;
    for (const mode of MODES) {
      const cells = await measure(roots.map(root => ['--command-child', root, mode]), WORKLOADS.length * PATHS.length);
      console.log(`${mode} Scheme editor, ${LAYOUTS} process pairs × ${REPS} paired samples (ms); limit +${100 * LIMIT}% per cell, gate on layout min`);
      console.log('workload               path       CPU: 0.5.5  current   median      min     wall: 0.5.5  current   median      min');
      let n = 0;
      for (const work of WORKLOADS) for (const path of PATHS) {
        const cell = cells[n++], metrics: string[] = [];
        let pass = true;
        for (const k of [0, 1] as const) {
          const base = typical(cell, t => t[1][k]), now = typical(cell, t => t[0][k]);
          const layouts = layoutMedians(cell, t => t[0][k] / t[1][k]), lower = Math.min(...layouts);
          metrics.push(`${base.toFixed(2).padStart(9)} ${now.toFixed(2).padStart(8)} ${median(layouts).toFixed(3).padStart(7)}x ${lower.toFixed(3).padStart(7)}x`);
          if (lower > 1 + LIMIT) pass = false;
        }
        console.log(`${work.name.padEnd(22)} ${path.padEnd(8)} ${metrics.join('     ')}${pass ? '' : ' FAIL'}`);
        if (!pass) ok = false;
      }
    }
    return ok;
  } finally { if (temp) rmSync(temp, { recursive: true, force: true }); }
}

const BENCHES: [name: string, setup: string, expr: string][] = [
  ['fib 25', '(define (fib n) (if (< n 2) n (+ (fib (- n 1)) (fib (- n 2)))))', '(fib 25)'],
  ['tak 18 12 6', '(define (tak x y z) (if (not (< y x)) z (tak (tak (- x 1) y z) (tak (- y 1) z x) (tak (- z 1) x y))))', '(tak 18 12 6)'],
  ['do loop 3e5', '', '(do ((i 0 (+ i 1)) (s 0 (+ s i))) ((= i 300000) s))'],
  ['list map/fold', '(define (sum-sq k) (fold + 0 (map (lambda (x) (* x x)) (iota k))))',
    '(let loop ((k 0) (acc 0)) (if (= k 120) acc (loop (+ k 1) (+ acc (sum-sq 1000)))))'],
  ['recursive list sum', '(define (sum-list l) (if (null? l) 0 (+ (car l) (sum-list (cdr l))))) (define big-list (iota 1000))',
    '(let loop ((k 0) (acc 0)) (if (= k 120) acc (loop (+ k 1) (+ acc (sum-list big-list)))))'],
  ['string ops', `(define (str-work n)
      (let loop ((i 0) (acc ""))
        (if (= i n) (string-length acc)
            (loop (+ i 1) (let ((s (string-append "item-" (number->string i))))
                            (if (string-prefix? "item-1" s) (string-append (substring acc 0 (min 20 (string-length acc))) (string-upcase s)) acc))))))`,
    '(let loop ((k 0)) (if (< k 10) (begin (str-work 2000) (loop (+ k 1))) (str-work 2000)))'],
  ['closures', `(define (make-counter) (let ((n 0)) (lambda () (set! n (+ n 1)) n)))
    (define (compose2 f g) (lambda (x) (f (g x))))
    (define (closure-work n)
      (let ((c (make-counter)) (h (compose2 (lambda (x) (+ x 1)) (lambda (x) (* x 2)))))
        (let loop ((i 0) (acc 0)) (if (= i n) (+ acc (c)) (begin (c) (loop (+ i 1) (+ acc (h i))))))))`,
    '(closure-work 80000)'],
  ['assoc & hash tables', `(define alist (map (lambda (i) (cons i (* i i))) (iota 50)))
    (define (table-work n)
      (let ((h (make-hash-table)))
        (do ((i 0 (+ i 1))) ((= i n))
          (hash-table-set! h i (cdr (assv (modulo i 50) alist))))
        (let loop ((i 0) (acc 0)) (if (= i n) acc (loop (+ i 1) (+ acc (hash-table-ref/default h i 0)))))))`,
    '(table-work 40000)'],
  ['fib 25 inside guard', '', '(guard (e (#t #f)) (fib 25))'], // informational
];

function sourceAt(commit: string): string {
  const show = (file: string) => execFileSync('git', ['show', `${commit}:src/${file}`],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });
  try { return show('scheme.js'); }
  catch { return stripTypeScriptTypes(show('scheme.ts'), { mode: 'strip' }); }
}

function baselineCommit(): string | undefined {
  try {
    const commits = execFileSync('git', ['log', '--format=%H', '--', 'src/scheme.ts', 'src/scheme.js'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
    return commits.find(c => !sourceAt(c).includes('SCHEME_SHADOW_STACK'));
  } catch (e) { /* no git: skip the baseline */ }
}

function evaluator(variant: string, commit?: string): Scheme {
  // Separate scripts in the ordinary JS realm: independent compiled functions and
  // Scheme state, without measuring sandbox global proxies or different workers.
  const g = globalThis as typeof globalThis & { SCHEME_MODE: string; SCHEME_SHADOW_STACK: boolean; Scheme: Scheme };
  g.SCHEME_MODE = variant === 'gen' ? 'gen' : 'direct';
  g.SCHEME_SHADOW_STACK = variant !== 'off';
  vm.runInThisContext(commit ? sourceAt(commit) : SCHEME_SOURCE, { filename: `scheme-${variant}.js` });
  const S = g.Scheme;
  if (!commit) {
    assert.equal(S.shadowStack, g.SCHEME_SHADOW_STACK);
    assert.equal(S.mode, g.SCHEME_MODE);
  }
  return S;
}

// AB…BA, with equal weight for each direction in log-ratio space. Time the evaluator
// thread, including natural GC on that thread; do not time the collector's helper pool
// or force collections that discard the JIT's weak feedback between observations.
function evaluatorLayout(layout: number, base?: string): Trial[][] {
  const variants = ['on', 'off', 'gen', ...(base ? ['original'] : [])];
  const forward = variants.map((_, i) => i), reverse = [...forward].reverse();
  const engines: Scheme[] = [];
  for (const i of layout % 2 ? reverse : forward) engines[i] = evaluator(variants[i], i === 3 ? base : undefined);
  const workloads = BENCHES.map(([, setup, expr], j) => engines.map(S => {
    if (setup) S.evalString(setup);
    // Keep the compiled workload reachable and use the same evaluator entry in all modes.
    S.evalString(`(define (bench-sample-${j}) ${expr})`);
    return S.readAll(`(bench-sample-${j})`)[0];
  }));
  // Warm the entire mix, not just the first program to specialize a shared call site.
  for (let r = 0; r < 2 * WARMUP; r++) for (const forms of workloads) {
    for (const i of (r + layout) % 2 ? reverse : forward) {
      engines[i].watchdog.reset();
      engines[i].evalForm(forms[i]);
    }
  }
  return workloads.map((forms, j) => {
    const trials: Trial[] = [];
    for (let rep = 0; rep < REPS; rep++) {
      const trial: Trial = [];
      for (let pass = 0; pass < 2; pass++) for (const i of (layout + rep + pass) % 2 ? reverse : forward) {
        const S = engines[i];
        S.watchdog.reset();
        const start = process.threadCpuUsage(), t = performance.now();
        const value = S.evalForm(forms[i]);
        const wall = performance.now() - t, cpu = process.threadCpuUsage(start);
        const ms = (cpu.user + cpu.system) / 1000, result = String(value), prev = trial[i];
        if (prev) assert.equal(result, prev[2]);
        trial[i] = prev ? [Math.sqrt(prev[0] * ms), Math.sqrt(prev[1] * wall), result] : [ms, wall, result];
      }
      assert.ok(trial.every(s => s[2] === trial[0][2]), `evaluators disagree on ${BENCHES[j][0]}`);
      trials.push(trial);
    }
    return trials;
  });
}

const [mode, arg, childMode] = args;
if (mode === '--evaluator-layout') {
  console.log(JSON.stringify(evaluatorLayout(Number(arg), childMode)));
  process.exit(0);
}
if (mode === '--command-child') {
  if (childMode !== 'direct' && childMode !== 'gen') throw new Error('expected editor mode');
  const samples = editorSamples(arg, childMode);
  for await (const _ of createInterface({ input: process.stdin })) {
    const sample = await samples.next();
    assert.ok(!sample.done);
    console.log(JSON.stringify(sample.value));
  }
  process.exit(0);
}
if (mode && mode !== '--commands' && mode !== '--evaluators') throw new Error('expected [repetitions] [--commands | --evaluators]');
const commandsOk = mode === '--evaluators' || await commandGate();
if (mode === '--commands') process.exit(commandsOk ? 0 : 1);

function median(xs: number[]): number {
  xs.sort((a, b) => a - b);
  return (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2;
}

const base = baselineCommit();
const variants = ['shadow on', 'shadow off', 'generator mode'];
if (base) variants.push(`original ${base.slice(0, 8)}`);
const cells: Cell[] = BENCHES.map(() => []);
for (let i = 0; i < LAYOUTS; i++) {
  const argv = [...process.execArgv, `--random-seed=${i + 1}`, '--no-concurrent-recompilation', '--single-threaded-gc',
    import.meta.filename, String(REPS), '--evaluator-layout', String(i), ...(base ? [base] : [])];
  const layout: Trial[][] = JSON.parse(execFileSync(process.execPath, argv, { encoding: 'utf8' }));
  layout.forEach((trials, j) => cells[j].push(trials));
}

const pct = (ratio: number): string => ((ratio - 1) * 100).toFixed(1).padStart(6) + '%';
const head = ['benchmark'.padEnd(22), ...variants.map(v => v.padStart(18)), 'shadow cost'.padStart(12), 'gen / direct'.padStart(12), base ? 'vs original'.padStart(12) : ''];
/* The stack the run had (nix/checks.nix runs the bench with --stack-size, as the deep recursions need it). */
const stack = [...process.execArgv, ...(process.env.NODE_OPTIONS || '').split(/\s+/)].filter(f => /^--stack[-_]size\b/.test(f)).pop();
console.log(`node ${process.version}, ${stack || 'the default --stack-size'}, ${LAYOUTS} processes × ${REPS} counterbalanced evaluator CPU-time pairs`);
console.log(head.join(' '));
const ratios: number[][] = [], genRatios: number[][] = []; // [workload][layout]
for (const [i, cell] of cells.entries()) {
  const name = BENCHES[i][0], info = name === 'fib 25 inside guard';
  const times = variants.map((_, v) => typical(cell, t => t[v][0]));
  const shadow = layoutMedians(cell, t => t[0][0] / t[1][0]), gen = layoutMedians(cell, t => t[2][0] / t[0][0]);
  if (!info) { ratios.push(shadow); genRatios.push(gen); }
  console.log([name.padEnd(22), ...times.map(t => (t.toFixed(2) + ' ms').padStart(18)), pct(median([...shadow])).padStart(12),
    (median([...gen]).toFixed(2) + 'x').padStart(12), base ? pct(typical(cell, t => t[0][0] / t[3][0])).padStart(12) : ''].join(' ')
    + (info ? '   (handler installed: informational)' : ''));
}
function geomean(xs: number[]): number { return Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length); }
// Keep the whole workload mix together: each geomean is from a single layout.
// In particular, never cherry-pick the fastest layout independently for each workload.
function layoutMeans(workloads: number[][]): number[] {
  return Array.from({ length: LAYOUTS }, (_, i) => geomean(workloads.map(w => w[i])));
}
const shadowMeans = layoutMeans(ratios), genMeans = layoutMeans(genRatios);
const shadow = median(shadowMeans), genMin = Math.min(...genMeans);
console.log(`\nshadow stack overhead (geometric mean of ${ratios.length} benchmarks): ${pct(shadow).trim()}  (median of ${LAYOUTS} layouts, limit ${LIMIT * 100}%)`);
console.log(`generator mode / direct mode (geometric mean): ${median(genMeans).toFixed(2)}x  (layout min ${genMin.toFixed(2)}x, limit ${GEN_LIMIT}x)`);
let failed = !commandsOk;
if (shadow > 1 + LIMIT) { console.log('FAIL: median shadow-stack overhead exceeds the limit'); failed = true; }
if (genMin > GEN_LIMIT) { console.log('FAIL: generator mode is slower than the limit in every layout'); failed = true; }
if (failed) process.exit(1);
console.log('ok');
