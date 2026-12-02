// Node 24: node --stack-size=6900 test/scheme-bench.mts [repetitions] [--commands]
//
// Runs each benchmark on src/scheme.ts with the shadow stack compiled in and compiled out
// (globalThis.SCHEME_SHADOW_STACK = false at load), in generator mode (globalThis.SCHEME_MODE = 'gen',
// edwind's evaluator, R4.38), and, for information, on the evaluator before the shadow stack (the
// newest commit whose scheme.js has none). Every evaluator is loaded into its own contexts.
// Prints a table and exits 1 when the shadow stack costs more than 10% or generator mode
// more than 3x direct mode (geometric means of median paired CPU-time ratios). The editor gate
// compares key dispatch and plain eval, in both modes, against Edwin 0.5.5 (git archive, or
// EDWIN_SCHEME_BASELINE pointing at that checkout). Each CPU and elapsed median has a 10% limit.
import { stripTypeScriptTypes } from 'node:module';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import v8 from 'node:v8';
import vm from 'node:vm';
import { ROOT, SCHEME_SOURCE, loadSchemeIn } from './scheme-load.mts';
import type { Scheme, SchemeValue } from './scheme-load.mts';

/* An evaluator to time: how to load it, and its loaded instances. */
interface Variant { name: string; load: () => Scheme }
interface Row { name: string; times: number[]; shadow: number; gen: number; original?: number; info: boolean }

const args = process.argv.slice(2);
const REPS = Number(args[0]?.startsWith('--') ? 9 : args.shift() ?? 9);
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
const INSTANCES = 2; // independent V8 heaps/code layouts for each evaluator
type Sample = [cpu: number, wall: number];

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
      for (let rep = -4; rep < REPS; rep++) {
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
      // Separate processes isolate the editors' globals. Time adjacent samples, alternating
      // who goes first, so a change in CPU frequency doesn't penalize an entire checkout.
      const editors = Array.from({ length: INSTANCES }, () => roots.map(root => {
        const child = spawn(process.execPath, [...process.execArgv, import.meta.filename,
          String(REPS), '--command-child', root, mode], { stdio: ['pipe', 'pipe', 'inherit'] });
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        return { child, async sample(): Promise<Sample> {
          child.stdin.write('\n');
          const line = await lines.next();
          if (line.done) throw new Error(`benchmark child exited: ${root}, ${mode}`);
          return JSON.parse(line.value);
        } };
      }));
      console.log(`${mode} Scheme editor, ${INSTANCES * REPS} samples per median (ms); limit +${100 * LIMIT}% per cell`);
      console.log('workload               path       CPU: 0.5.5  current    ratio     wall: 0.5.5  current    ratio');
      try {
        for (const work of WORKLOADS) for (const path of PATHS) {
          const samples: Sample[][] = [[], []];
          for (let rep = -4; rep < REPS; rep++) for (const [i, pair] of editors.entries()) {
            for (const v of ((rep + i) & 1) ? [1, 0] : [0, 1]) {
              const s = await pair[v].sample();
              if (rep >= 0) samples[v].push(s);
            }
          }
          const [cur, release] = samples, metrics: string[] = [];
          let pass = true;
          for (const k of [0, 1]) {
            const base = median(release.map(s => s[k])), now = median(cur.map(s => s[k])), ratio = now / base;
            metrics.push(`${base.toFixed(2).padStart(9)} ${now.toFixed(2).padStart(8)} ${ratio.toFixed(3).padStart(8)}x`);
            if (ratio > 1 + LIMIT) pass = false;
          }
          console.log(`${work.name.padEnd(22)} ${path.padEnd(8)} ${metrics.join('     ')}${pass ? '' : ' FAIL'}`);
          if (!pass) ok = false;
        }
      } finally { for (const pair of editors) for (const { child } of pair) child.stdin.end(); }
    }
    return ok;
  } finally { if (temp) rmSync(temp, { recursive: true, force: true }); }
}

const [mode, root, childMode] = args;
if (mode === '--command-child') {
  if (childMode !== 'direct' && childMode !== 'gen') throw new Error('expected editor mode');
  const samples = editorSamples(root, childMode);
  for await (const _ of createInterface({ input: process.stdin })) {
    const sample = await samples.next();
    assert.ok(!sample.done);
    console.log(JSON.stringify(sample.value));
  }
  process.exit(0);
}
if (mode && mode !== '--commands') throw new Error('expected [repetitions] [--commands]');
const commandsOk = await commandGate();
if (mode === '--commands') process.exit(commandsOk ? 0 : 1);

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
];

function baselineSource(): { src: string; commit: string } | null {
  try {
    const commits = execFileSync('git', ['log', '--format=%H', '--', 'src/scheme.ts', 'src/scheme.js'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
    for (const c of commits) {
      let src: string; try { src = execFileSync('git', ['show', `${c}:src/scheme.js`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { src = stripTypeScriptTypes(execFileSync('git', ['show', `${c}:src/scheme.ts`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }), { mode: 'strip' }); }
      if (!src.includes('SCHEME_SHADOW_STACK')) return { src, commit: c.slice(0, 8) };
    }
  } catch (e) { /* no git: skip the baseline */ }
  return null;
}

// Identical code in two contexts can differ by a few percent once compiled.
// Collect before each timed evaluation, and measure just the evaluator thread: build-host
// descheduling and CPU used by other Node threads are not overhead of the evaluator.
v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const current = SCHEME_SOURCE;
const base = baselineSource();
const variants: Variant[] = [
  { name: 'shadow on', load: () => loadSchemeIn(current) },
  { name: 'shadow off', load: () => loadSchemeIn(current, { SCHEME_SHADOW_STACK: false }) },
  { name: 'generator mode', load: () => loadSchemeIn(current, { SCHEME_MODE: 'gen' }) },
];
if (base) variants.push({ name: `original ${base.commit}`, load: () => loadSchemeIn(base.src) });
const instances = variants.map(v => Array.from({ length: INSTANCES }, v.load));
if (instances[0][0].shadowStack !== true || instances[1][0].shadowStack !== false) throw new Error('could not load the evaluator with the shadow stack in and out');
if (instances[2][0].mode !== 'gen') throw new Error('could not load the evaluator in generator mode');

function median(xs: number[]): number {
  xs.sort((a, b) => a - b);
  return (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2;
}

const rows: Row[] = [];
for (const [name, setup, expr] of [...BENCHES, ['fib 25 inside guard', '', '(guard (e (#t #f)) (fib 25))'] as const]) {
  const groups = Array.from({ length: INSTANCES }, (_, i) => instances.map(ss => {
    const S = ss[i];
    if (setup) S.evalString(setup);
    const form = S.readAll(expr)[0];
    return () => { S.watchdog.reset(); return S.evalForm(form); };
  }));
  const runs = groups.flat();
  const results = runs.map(run => v2s(run()));
  if (new Set(results).size !== 1) throw new Error(`${name}: the evaluators disagree: ${results.join(' / ')}`);
  for (const run of runs) { run(); run(); }
  const samples = variants.map(() => [] as number[]);
  const shadow: number[] = [], gen: number[] = [], original: number[] = [];
  for (let rep = 0; rep < REPS; rep++) {
    for (const [i, group] of groups.entries()) {
      const times: number[] = [];
      // Take one paired sample before moving on to another context. Rotate the leading
      // variant so a change in CPU speed or cache state does not always favor the same one.
      for (let j = 0; j < group.length; j++) {
        const vi = (rep * INSTANCES + i + j) % group.length;
        gc();
        const start = process.threadCpuUsage();
        group[vi]();
        const cpu = process.threadCpuUsage(start);
        times[vi] = cpu.user + cpu.system;
        samples[vi].push(times[vi]);
      }
      shadow.push(times[0] / times[1]);
      gen.push(times[2] / times[0]);
      if (base) original.push(times[0] / times[3]);
    }
  }
  rows.push({
    name, times: samples.map(xs => median(xs) / 1_000), shadow: median(shadow), gen: median(gen),
    original: base ? median(original) : undefined, info: name.includes('guard'),
  });
}
function v2s(x: SchemeValue): string { return typeof x === 'bigint' ? x.toString() : String(x); }

const pct = (ratio: number): string => ((ratio - 1) * 100).toFixed(1).padStart(6) + '%';
const head = ['benchmark'.padEnd(22), ...variants.map(v => v.name.padStart(18)), 'shadow cost'.padStart(12), 'gen / direct'.padStart(12), base ? 'vs original'.padStart(12) : ''];
/* The stack the run had (nix/checks.nix runs the bench with --stack-size, as the deep recursions need it). */
const stack = [...process.execArgv, ...(process.env.NODE_OPTIONS || '').split(/\s+/)].filter(f => /^--stack[-_]size\b/.test(f)).pop();
console.log(`node ${process.version}, ${stack || 'the default --stack-size'}, median of ${REPS * INSTANCES} paired evaluator CPU-time samples`);
console.log(head.join(' '));
const ratios: number[] = [], genRatios: number[] = [];
for (const r of rows) {
  if (!r.info) { ratios.push(r.shadow); genRatios.push(r.gen); }
  console.log([r.name.padEnd(22), ...r.times.map(t => (t.toFixed(2) + ' ms').padStart(18)), pct(r.shadow).padStart(12), (r.gen.toFixed(2) + 'x').padStart(12), r.original === undefined ? '' : pct(r.original).padStart(12)].join(' ') + (r.info ? '   (handler installed: informational)' : ''));
}
function geomean(xs: number[]): number { return Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length); }
const geo = geomean(ratios), geoGen = geomean(genRatios);
console.log(`\nshadow stack overhead (geometric mean of ${ratios.length} benchmarks): ${((geo - 1) * 100).toFixed(1)}%  (limit ${LIMIT * 100}%)`);
console.log(`generator mode / direct mode (geometric mean): ${geoGen.toFixed(2)}x  (limit ${GEN_LIMIT}x)`);
let failed = !commandsOk;
if (geo - 1 > LIMIT) { console.log('FAIL: the shadow stack costs more than the limit'); failed = true; }
if (geoGen > GEN_LIMIT) { console.log('FAIL: generator mode is slower than the limit'); failed = true; }
if (failed) process.exit(1);
console.log('ok');
