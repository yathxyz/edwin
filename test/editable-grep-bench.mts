// Node 24, pinned CPU: taskset -c CPU node --expose-gc --random-seed=1 --no-concurrent-recompilation test/editable-grep-bench.mts direct|gen surface|project-report|edits [source-checkout]
// Set GREP_BENCH_FILES=1 for the one-file edit smoke, or =100 / =1000 for one batch size.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Edwin } from './headless.mts';

const [mode, scenario, checkout = join(import.meta.dirname, '..')] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen');
assert.ok(scenario === 'surface' || scenario === 'project-report' || scenario === 'edits');
const warmup = Number(process.env.GREP_BENCH_WARMUP ?? 8);
const samples = Number(process.env.GREP_BENCH_SAMPLES ?? 31);
const stepping = process.env.GREP_BENCH_STEP === '1' ? createInterface({ input: process.stdin }) : null;
const steps = stepping?.[Symbol.asyncIterator]();
const heartbeat = process.env.GREP_BENCH_HEARTBEAT === '1';
assert.ok(Number.isInteger(warmup) && warmup >= 0 && Number.isInteger(samples) && samples > 0);
const from = (file: string) => pathToFileURL(resolve(checkout, 'test', file)).href;
const { createHost, loadEdwin }: typeof import('./headless.mts') = await import(from('headless.mts'));
const { fakeProc }: typeof import('./fake-proc.mts') = await import(from('fake-proc.mts'));
const { checkedLocalFiles }: typeof import('./checked-local-files.mts') = await import(from('checked-local-files.mts'));
const proc = fakeProc(); // Node bridge; the child is real rg, not prerecorded output.
const host = Object.assign(createHost({ workers: false }), { proc });
const Ed = loadEdwin(host, { mode }), { E } = Ed;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'edwin-grep-bench-')));
const { L, Rope, EdFileCodec } = globalThis as unknown as {
  L: Edwin; Rope: new (text: string) => Edwin; EdFileCodec: Parameters<typeof checkedLocalFiles>[1];
};
const local = checkedLocalFiles(root, EdFileCodec);
const fingerprint = async (path: string) => {
  const s = await stat(path, { bigint: true });
  return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}`;
};
// Supply the native-shaped inventory boundary over a real local project. No search hit or row is supplied by the bench.
Ed.host.files = Object.assign(local, {
  async projectFiles(dir: string, publish: (names: string[], n: number, revisions: string[]) => void, register: (cancel: () => void) => void) {
    let cancelled = false;
    register(() => { cancelled = true; });
    const rootIdentity = await fingerprint(dir), names = (await readdir(dir)).sort().map(name => join(dir, name));
    const revisions = await Promise.all(names.map(fingerprint));
    if (!cancelled) publish(names, names.length, revisions);
    return { root: dir, rootIdentity };
  },
  async readForVisit(name: string, register: (cancel: () => void) => void, coding?: Parameters<typeof local.readWithRevision>[1], _known?: unknown,
                     guard?: { root: string; rootIdentity: string; revision: string }) {
    let cancelled = false;
    register(() => { cancelled = true; });
    const before = await fingerprint(name);
    if (guard && (dirname(name) !== guard.root || before !== guard.revision || await fingerprint(guard.root) !== guard.rootIdentity)) return null;
    const file = local.readWithRevision(name, coding);
    if (cancelled || before !== await fingerprint(name) || !('text' in file) || file.text === undefined || file.diskRevision.kind !== 'file') return null;
    const { text, diskRevision, revision: _contentRevision, ...format } = file;
    return { rope: new Rope(text), format, revision: before, diskRevision, diskStamp: diskRevision.stamp };
  },
});
Ed.boot({ host }); await Ed.whenIdle();
const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 36 }), draw() {} } });
frame.focus();
L.evalText('(global-auto-revert-mode 0) (set! corfu-auto #f)');
assert.equal(L.S.mode, mode);
const origin = Ed.getBufferCreate('grep benchmark origin');
const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true, frame, true); await Ed.whenIdle(); };
function resetView() { Ed.deleteOtherWindows(); Ed.setWindowBuffer(origin); }
const results = new Map<string, { unit: 'Ms' | 'MiB'; raw: number[] }>();
function record(rep: number, label: string, value: number, unit: 'Ms' | 'MiB' = 'Ms') {
  if (rep < 0) return;
  let result = results.get(label);
  if (!result) results.set(label, result = { unit, raw: [] });
  result.raw.push(value);
}
function clock(rep: number, label: string) {
  const start = performance.now();
  let last = start, lag = 0;
  const tick = (now: number) => { lag = Math.max(lag, now - last - 1); last = now; };
  const timer = heartbeat ? setInterval(() => tick(performance.now()), 1) : null;
  return () => {
    const end = performance.now(), ms = end - start;
    if (timer) { clearInterval(timer); tick(end); record(rep, `${label} 1ms heartbeat lag`, lag); }
    record(rep, label, ms);
    return ms;
  };
}
async function time<T>(rep: number, label: string, fn: () => Promise<T>) {
  const finish = clock(rep, label);
  try { return await fn(); } finally { finish(); }
}
const command = 'rg -nSH --no-heading --column --sort=path needle';
async function grep(dir: string) {
  const run = await Ed.compile.grep(command, dir);
  const result = await run.exit;
  if (result.code !== 0) assert.fail(run.buffer.text);
  Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer === run.buffer));
  await Ed.whenIdle();
  return run.buffer;
}
function visible(label: RegExp) {
  const win = frame.lastModel.windows.find((w: Edwin) => w.selected);
  assert.equal(win.buffer, E.current.name);
  const lines = frame.lastModel.lines.slice(win.y, win.y + win.h - 1).map((line: { text: string }[]) => line.map(seg => seg.text).join(''));
  assert.ok(lines.some((line: string) => label.test(line)), `${label}: ${lines.slice(0, 5).join('\n')}`);
}

async function surface() {
  const project = join(root, 'project');
  mkdirSync(project);
  for (let i = 0; i < 32; i++) {
    const name = `source-${String(i).padStart(3, '0')}.txt`;
    writeFileSync(join(project, name), Array.from({ length: 64 }, (_, n) => `unit ${i} row ${n}: needle not found\n`).join(''));
  }
  L.set('project-root', project);
  for (let rep = -warmup; rep < samples; rep++) {
    if (steps) {
      console.log('ready');
      assert.equal((await steps.next()).value, 'sample');
    }
    resetView();
    if (scenario === 'project-report') {
      await keys('<cmd:project-find-regexp-editable>', ...'needle');
      await time(rep, 'editable project report first open', async () => {
        await keys('RET');
        const w = Ed.windowList().find((w: Edwin) => w.buffer.name === '*Project Grep*');
        assert.ok(w, E.echo);
        Ed.selectWindow(w);
        Ed.render();
      });
      assert.equal(E.current.mode, 'grep-mode', E.echo);
      assert.match(E.current.text, /source-000\.txt.*unit 0 row 0/);
      visible(/source-000\.txt/);
      L.call('kill-buffer', [E.current]);
      continue;
    }
    const report = await time(rep, 'rg report open through complete render', () => grep(project));
    assert.match(report.text, /source-031\.txt:64:\d+:unit 31 row 63/);
    visible(/source-000\.txt/);
    await time(rep, 'rg live excerpts first page', () => keys('C-c', 'C-l'));
    assert.match(E.current.text, /^Hits 1-80 of 2048\./, E.echo);
    visible(/needle.*source-000\.txt/);
    await time(rep, 'rg live excerpts next page', () => keys('C-c', 'C-l'));
    assert.match(E.current.text, /^Hits 81-160 of 2048\./, E.echo);
    visible(/needle.*source-001\.txt/);
    L.call('kill-buffer', [E.current]);

    resetView();
    await keys('<cmd:project-find-regexp>', ...'needle');
    await time(rep, 'project picker first page', () => keys('RET'));
    const first = Ed.miniCandidates()[0];
    assert.match(first, /source-000\.txt/);
    await keys(...'More');
    await time(rep, 'project picker next page', () => keys('RET'));
    assert.notEqual(Ed.miniCandidates()[0], first);
    assert.match(Ed.miniCandidates()[0], /source-00[01]\.txt/);
    await keys('C-g');
  }
}

async function edits() {
  const gc = 'gc' in globalThis ? globalThis.gc : undefined;
  assert.ok(typeof gc === 'function', 'edits measures retained memory; run Node with --expose-gc');
  const counts = process.env.GREP_BENCH_FILES === undefined ? [1, 100, 1000] : [Number(process.env.GREP_BENCH_FILES)];
  assert.ok(counts.every(n => Number.isInteger(n) && n > 0 && n <= 1000));
  const memory = () => {
    gc();
    return process.memoryUsage();
  };
  const before = 'old needle\n', after = 'new needle\n';
  // 2,939 bytes per file: one match and 48 nonmatching, file-specific lines.
  const contents = (path: string, head = before) => head + Array.from({ length: 48 }, (_, line) =>
    `fixture ${basename(path)} ${String(line).padStart(3, '0')}: abcdefghijklmnopqrstuvwxyz0123456789-\n`).join('');
  let writes = 0, visits = 0, displayedVisits = 0;
  let targetPaths: Set<string> | undefined;
  L.call('add-hook!', [L.intern('find-file-hook'), () => {
    const b = E.current;
    if (!targetPaths?.has(b.file)) return;
    visits++;
    if (Ed.allWindows().some((w: Edwin) => w.buffer === b)) displayedVisits++;
  }]);
  const forbidWrite = () => { writes++; throw Error('editable grep attempted a disk write'); };
  local.write = local.writeChecked = forbidWrite;
  let transactionMs: number | undefined;
  if (heartbeat) {
    const apply: (...args: unknown[]) => unknown = Ed.applyWorkspaceOps;
    Ed.applyWorkspaceOps = (...args: unknown[]) => {
      const start = performance.now();
      try { return apply(...args); } finally { transactionMs = performance.now() - start; }
    };
  }
  for (const count of counts) {
    for (const open of [false, true]) {
      const label = `${count} ${open ? 'already-open' : 'unopened'}`;
      const visitors = () => E.buffers.filter((b: Edwin) => targetPaths?.has(b.file));
      for (let rep = -warmup; rep < samples; rep++) {
        resetView();
        const dir = join(root, `${label} ${rep}`);
        mkdirSync(dir);
        const paths = Array.from({ length: count }, (_, n) => join(dir, `f${String(n).padStart(4, '0')}.txt`));
        targetPaths = new Set(paths);
        for (const path of paths) writeFileSync(path, contents(path));
        assert.equal(visitors().length, 0, 'sample paths must start unvisited');
        const opened = new Map<string, Edwin>();
        if (open) for (const path of paths) {
          const b = await Ed.openLocalFile(path, false);
          assert.equal(b.file, path); assert.equal(b.text, contents(path));
          opened.set(path, b);
        }
        visits = displayedVisits = 0;
        const report = await grep(dir);
        await keys('C-c', 'C-p');
        assert.equal(report.readOnly, false, E.echo);
        const changed = [...report.text.matchAll(/^.+:\d+:\d+:old needle$/gm)];
        assert.equal(changed.length, count, report.text.slice(0, 240));
        for (const row of changed) {
          const at = row.index! + row[0].length - before.length + 1;
          Ed.editText(report, at, 3, 'new');
        }
        Ed.render(); // Settle the draft's presentation before timing the finish command.
        const baseline = memory();
        let peakRss = baseline.rss;
        const sampleRss = () => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); };
        const sampler = setInterval(sampleRss, 10);
        let prepareMs: number, applyMs: number;
        try {
          const prepare = clock(rep, `${label} finish key to consent`);
          await keys('C-c', 'C-c');
          prepareMs = prepare();
          sampleRss();
          assert.match(E.prompt ?? E.mini?.prompt ?? '', /apply|edit/i, `${label}: ${E.echo}`);
          assert.equal(visits, 0, 'visited a source before consent');
          assert.equal(visitors().length, opened.size, 'created a buffer before consent');
          for (const b of opened.values()) assert.equal(Ed.lifecycleDirty(b), false, b.file);
          transactionMs = undefined;
          const apply = clock(rep, `${label} consent key to publication`);
          await keys('y');
          applyMs = apply();
          sampleRss();
        } finally {
          clearInterval(sampler);
        }
        assert.ok(!E.prompt && !E.mini, E.echo);
        assert.equal(writes, 0, 'editable grep attempted a disk write');
        assert.equal(report.readOnly, true, `${label}: ${E.echo}`);
        assert.match(E.echo, /ordinary save commands.*disk/i);
        const retained = memory();
        const edited = visitors();
        assert.equal(edited.length, count, E.echo);
        const byPath = new Map<string, Edwin>(edited.map((b: Edwin) => [b.file, b]));
        assert.equal(visits, open ? 0 : count, 'unexpected number of ordinary file-visit hooks');
        assert.equal(displayedVisits, 0, 'a newly visited file was displayed');
        assert.equal(E.current, report);
        assert.equal(E.sel?.buffer, report);
        for (const w of Ed.allWindows()) {
          assert.ok(!targetPaths.has(w.buffer.file), 'an edited source replaced a window buffer');
          assert.ok(!w.prev.some((b: Edwin) => targetPaths?.has(b.file)), 'an edited source entered window history');
        }
        for (const path of paths) {
          const b = byPath.get(path);
          assert.ok(b, path);
          if (open) assert.equal(b, opened.get(path), 'replaced a pinned file visitor');
          assert.equal(b.disk?.revision?.kind, 'file', `not a checked visitor: ${path}`);
          assert.equal(b.text, contents(path, after), path);
          assert.ok(b.modified && Ed.lifecycleDirty(b), `not dirty: ${path}`);
          assert.equal(readFileSync(path, 'utf8'), contents(path), path);
        }
        if (heartbeat) {
          assert.notEqual(transactionMs, undefined, 'no checked workspace transaction');
          record(rep, `${label} synchronous workspace transaction`, transactionMs!);
        }
        record(rep, `${label} total excluding think`, prepareMs + applyMs);
        // Full GC before the finish key and after publication, outside the
        // clocks. Heap is JS heapUsed; RSS is process-resident bytes. Baseline
        // includes the draft and (in the open case) all clean visitors.
        // Peak RSS is sampled every 10 ms and at phase ends before post-edit
        // GC; it can miss transient spikes during synchronous work.
        const mib = 1024 ** 2;
        for (const [name, field] of [['heap', 'heapUsed'], ['RSS', 'rss']] as const) {
          record(rep, `${label} post-GC baseline ${name}`, baseline[field] / mib, 'MiB');
          record(rep, `${label} post-GC publication minus baseline ${name}`, (retained[field] - baseline[field]) / mib, 'MiB');
        }
        record(rep, `${label} sampled peak RSS minus baseline`, (peakRss - baseline.rss) / mib, 'MiB');
        Ed.setWindowBuffer(byPath.get(paths.at(-1)!));
        await time(rep, `${label} undo from one visitor`, () => keys('<cmd:undo>'));
        for (const b of edited) assert.equal(b.text, contents(b.file), `undo from one visitor did not restore ${b.file}`);
        resetView();
        for (const b of edited) L.call('kill-buffer', [b]);
        L.call('kill-buffer', [report]);
        assert.equal(visitors().length, 0, 'sample left live file buffers');
        rmSync(dir, { force: true, recursive: true });
      }
    }
  }
}

try {
  await (scenario === 'edits' ? edits() : surface());
} finally {
  stepping?.close();
  frame.destroy();
  for (const id of proc.running()) proc.kill(id, 'KILL');
  rmSync(root, { force: true, recursive: true });
}
for (const [label, { raw, unit }] of results) {
  const values = raw.slice().sort((a, b) => a - b);
  const quantile = (p: number) => +values[Math.ceil(values.length * p) - 1].toFixed(3);
  console.log(JSON.stringify({ mode, scenario, label, warmup, n: values.length,
    [`median${unit}`]: quantile(.50), [`p95${unit}`]: quantile(.95), [`max${unit}`]: quantile(1), raw }));
}
