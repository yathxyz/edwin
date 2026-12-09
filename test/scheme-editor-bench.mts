// Node 24: node test/scheme-editor-bench.mts [--small]. Informational; no speed gates.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Session } from 'node:inspector/promises';
import { cpus } from 'node:os';
import { basename } from 'node:path';
import { GCProfiler, getHeapStatistics } from 'node:v8';
import { startEdwin } from './headless.mts';
import { editing } from './scheme-editor-edit-work.mts';
import { reading } from './scheme-editor-read-work.mts';
import type { Fixture } from './scheme-editor-bench-types.mts';

const small = process.argv.includes('--small');
const lines = small ? 100 : 10_000, layouts = small ? 1 : 3, warmups = 3, reps = small ? 3 : 7;
const modes = ['direct', 'gen'] as const, variants = ['ts', 'scheme'] as const;
type Mode = typeof modes[number];
type Variant = typeof variants[number];
const median = (ns: number[]) => ns.toSorted((a, b) => a - b)[Math.floor(ns.length / 2)]; // odd sample counts

function markdown(): Fixture {
  const rows: string[] = [];
  for (let i = 0; rows.length < lines; i++) rows.push(
    `${'#'.repeat(1 + i % 6)} Section ${i}`,
    `Review the notes for project ${i} before editing the draft.`,
    'The command should leave the next paragraph intact.',
    `See [the reference](guide-${i}.md) for details.`,
    '',
    '- [ ] Check the example and its expected result.',
    '- [x] Keep the original file for comparison.',
    '  These notes also appear in the weekly report.',
    `Last reviewed in revision ${i + 1}.`,
    'Follow up with the editor after the review.',
  );
  return { lines: rows, text: rows.join('\n') };
}

interface Cell {
  name: string; count: number; wall: number;
  diag?: { kib: number; gcUs: number; samples: number; hot: string };
}
interface Report { cells: Cell[]; probe?: number[] }

async function run(mode: Mode, variant: Variant, diagnostics: boolean): Promise<Report> {
  const h = await startEdwin({ workers: false, mode });
  assert.equal(h.L.S.mode, mode);
  const fix = markdown(), works = [...editing(h, fix, variant), ...reading(h, fix, variant)];
  const cells: Cell[] = [];
  async function dispatch(key: string, count: number) {
    for (let i = 0; i < count; i++) { h.Ed.feedKey(key); await h.Ed.whenIdle(); }
  }
  async function sample<T>(w: (typeof works)[number], measure: (go: () => Promise<void>) => Promise<T>) {
    const key = `<cmd:${w[variant]}>`;
    const b = h.Ed.getBufferCreate('trial.md');
    h.Ed.setWindowBuffer(b); b.text = fix.text;
    h.eval('(markdown-mode) (evil-emacs-state) (goto-char 1)');
    w.prepare();
    const seq = h.E.cmdSeq;
    const result = await measure(() => dispatch(key, w.count));
    assert.equal(h.E.cmdSeq - seq, w.count, w.name);
    w.check();
    h.eval('(kill-buffer "trial.md")');
    return result;
  }
  for (const w of works) {
    const wall: number[] = [];
    for (let r = -warmups; r < reps; r++) {
      const elapsed = await sample(w, async go => {
        const t = performance.now(); await go(); return performance.now() - t;
      });
      if (r >= 0) wall.push(elapsed * 1000 / w.count);
    }
    cells.push({ name: w.name, count: w.count, wall: median(wall) });
  }
  const session = new Session();
  if (diagnostics) {
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: 100 }); // microseconds
  }
  for (const [i, w] of works.entries()) {
    if (!diagnostics) break;
    // Separate CPU and heap diagnostics, after the timing samples.
    const hits = new Map<string, number>(), bytes: number[] = [], pauses: number[] = [];
    for (let r = 0; r < 3; r++) {
      const { profile } = await sample(w, async go => {
        await session.post('Profiler.start'); await go(); return session.post('Profiler.stop');
      });
      for (const { callFrame: f, hitCount } of profile.nodes) {
        if (!hitCount || f.url.startsWith('node:inspector') || (!f.url && f.functionName === 'dispatch')) continue;
        const site = f.url ? `${f.functionName || '<anon>'}@${basename(f.url)}:${f.lineNumber + 1}` : f.functionName;
        hits.set(site, (hits.get(site) ?? 0) + hitCount);
      }
      await sample(w, async go => {
        const gc = new GCProfiler(); gc.start();
        const before = getHeapStatistics().used_heap_size;
        await go();
        let allocated = getHeapStatistics().used_heap_size - before, pause = 0;
        for (const e of gc.stop().statistics) {
          allocated += e.beforeGC.heapStatistics.usedHeapSize - e.afterGC.heapStatistics.usedHeapSize;
          pause += e.cost;
        }
        bytes.push(allocated / w.count / 1024); pauses.push(pause / w.count);
      });
    }
    const samples = [...hits.values()].reduce((a, b) => a + b, 0);
    cells[i].diag = { kib: median(bytes), gcUs: median(pauses), samples,
      hot: [...hits].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([site, n]) => `${site} ${(100 * n / samples).toFixed(0)}%`).join(', ') };
  }
  if (diagnostics) session.disconnect();
  if (variant !== 'scheme') return { cells };
  // Matched evaluator control: replace one lexical read with one zero-argument host
  // primitive call. Same value, compiled loop, accumulator and interactive entry.
  const n = 50_000, probes: number[][] = [[], []];
  h.eval(`(define bench-sum #f)`);
  for (const [i, term] of ['p', '(point)'].entries()) h.eval(`
    (define-command (bench-probe-${i})
      (let ((p (point)))
        (set! bench-sum (do ((i 0 (+ i 1)) (s 0 (+ s ${term}))) ((= i ${n}) s)))))`);
  for (let r = -warmups; r < reps; r++) for (const i of (r % 2 ? [1, 0] : [0, 1])) {
    const expected = (1 + h.point()) * n;
    h.L.S.gset('bench-sum', false);
    const start = performance.now();
    await dispatch(`<cmd:bench-probe-${i}>`, 1);
    const ns = (performance.now() - start) * 1e6 / n;
    assert.equal(h.L.S.gref('bench-sum'), expected, h.E.echo);
    if (r >= 0) probes[i].push(ns);
  }
  return { cells, probe: probes.map(median) };
}

const [flag, mode, variant, diagnostic] = process.argv.slice(2);
if (flag === '--child') {
  assert.ok(mode === 'direct' || mode === 'gen'); assert.ok(variant === 'ts' || variant === 'scheme');
  console.log(JSON.stringify(await run(mode, variant, diagnostic === 'profile')));
} else {
  if (process.argv.length !== (small ? 3 : 2)) throw new Error('expected [--small]');
  console.log(`Node ${process.version} ${process.platform}/${process.arch}, ${cpus()[0].model}; ${lines} lines`);
  console.log(`${layouts} independent layouts × ${reps} samples after ${warmups} warmups; us/command`);
  for (const m of modes) {
    const runs: Record<Variant, Report[]> = { ts: [], scheme: [] };
    for (let j = 0; j < layouts; j++) for (const v of (j % 2 ? variants.toReversed() : variants)) {
      const args = [...process.execArgv, `--random-seed=${j + 1}`, '--no-concurrent-recompilation',
        import.meta.filename, '--child', m, v, j === layouts - 1 ? 'profile' : 'timing'];
      if (small) args.push('--small');
      runs[v].push(JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' })));
    }
    console.log(`\n${m}: workload (commands/sample) | TS us | Scheme us | Scheme/TS [layout range]`);
    for (const [i, { name, count }] of runs.ts[0].cells.entries()) {
      const ts = runs.ts.map(r => r.cells[i].wall), scm = runs.scheme.map(r => r.cells[i].wall);
      const ratios = ts.map((t, j) => scm[j] / t);
      console.log(`${name} (${count}) | ${median(ts).toFixed(2)} | ${median(scm).toFixed(2)} | ` +
        `${median(ratios).toFixed(2)}x [${Math.min(...ratios).toFixed(2)}–${Math.max(...ratios).toFixed(2)}]`);
    }
    console.log('Diagnostics: KiB allocated/cmd; GC us/cmd; CPU self samples and top sites');
    for (const v of variants) for (const c of runs[v].at(-1)!.cells) {
      const p = c.diag!;
      console.log(`${v} ${c.name}: ${p.kib.toFixed(1)} KiB; ${p.gcUs.toFixed(1)} us; n=${p.samples}; ${p.hot}`);
    }
    const [lex, prim] = [0, 1].map(i => median(runs.scheme.map(r => r.probe![i])));
    console.log(`Loop control (ns/iteration): lexical ${lex.toFixed(1)}, (point) ${prim.toFixed(1)}, delta ${(prim - lex).toFixed(1)}`);
  }
}
