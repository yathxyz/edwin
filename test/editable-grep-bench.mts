// Node 24, pinned CPU: node --random-seed=1 --no-concurrent-recompilation test/editable-grep-bench.mts direct|gen surface|project-report|edits [source-checkout]
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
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
const results = new Map<string, number[]>();
function record(rep: number, label: string, ms: number) {
  if (rep < 0) return;
  let values = results.get(label);
  if (!values) results.set(label, values = []);
  values.push(ms);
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
  const before = 'old needle\n', after = 'new needle\n';
  let writes = 0;
  let transactionMs: number | undefined;
  if (heartbeat) {
    const apply: (...args: unknown[]) => unknown = Ed.applyWorkspaceOps;
    Ed.applyWorkspaceOps = (...args: unknown[]) => {
      const start = performance.now();
      try { return apply(...args); } finally { transactionMs = performance.now() - start; }
    };
  }
  local.afterWrite = () => { writes++; };
  local.write = () => { throw Error('unchecked write in checked-edit benchmark'); };
  for (const count of [1, 100, 1000]) {
    for (const open of [false, true]) {
      const label = `${count} ${open ? 'already-open' : 'unopened'}`;
      const dir = join(root, label);
      mkdirSync(dir);
      const paths = Array.from({ length: count }, (_, n) => join(dir, `f${String(n).padStart(4, '0')}.txt`));
      for (const path of paths) writeFileSync(path, before);
      const visitors = [];
      if (open) for (const path of paths) {
        const b = await Ed.openLocalFile(path, false);
        assert.equal(b.file, path); assert.equal(b.text, before);
        visitors.push(b);
      }
      const refusal = !open && count !== 1;
      for (let rep = -warmup; rep < samples; rep++) {
        resetView();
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
        const prior = writes;
        const toQuestion = clock(refusal ? -1 : rep, `${label} finish key to consent`);
        let prepare: number;
        try { await keys('C-c', 'C-c'); } finally { prepare = toQuestion(); }
        if (refusal) {
          assert.ok(!E.prompt && !E.mini, E.echo);
          assert.match(E.echo, /visit|atomic|transaction/i, E.echo);
          assert.equal(writes, prior);
          assert.equal(report.readOnly, false);
          await keys('C-c', 'C-k');
        } else {
          const prompt = E.prompt ?? E.mini?.prompt;
          assert.match(prompt ?? '', /apply|save/i, E.echo);
          transactionMs = undefined;
          const toPublication = clock(rep, `${label} consent key to publication`);
          let publish: number;
          try { await keys('y'); } finally { publish = toPublication(); }
          assert.ok(!E.prompt && !E.mini, E.echo);
          assert.equal(report.readOnly, true, `${label}: ${E.echo}`);
          assert.equal(writes, prior + Number(!open), E.echo);
          for (const b of visitors) assert.equal(b.text, after, b.file);
          if (heartbeat && open) {
            assert.notEqual(transactionMs, undefined, 'no checked workspace transaction');
            record(rep, `${label} synchronous workspace transaction`, transactionMs!);
          }
          record(rep, `${label} total excluding think`, prepare + publish);
        }
        for (const path of paths) assert.equal(readFileSync(path, 'utf8'), !open && !refusal ? after : before, path);
        if (refusal) {
          console.log(JSON.stringify({ mode, scenario, label, applied: false, outcome: 'owning backend cannot atomically write unopened batch' }));
          break;
        }
        if (!open) writeFileSync(paths[0], before);
        else {
          Ed.setWindowBuffer(visitors.at(-1));
          await time(rep, `${label} undo from one visitor`, () => keys('<cmd:undo>'));
          for (const b of visitors) assert.equal(b.text, before, `undo from one visitor did not restore ${b.file}`);
        }
      }
      resetView();
      for (const b of visitors) L.call('kill-buffer', [b]);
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
for (const [label, raw] of results) {
  const values = raw.slice().sort((a, b) => a - b);
  const quantile = (p: number) => +values[Math.ceil(values.length * p) - 1].toFixed(3);
  console.log(JSON.stringify({ mode, scenario, label, warmup, n: values.length, medianMs: quantile(.50), p95Ms: quantile(.95), maxMs: quantile(1), raw }));
}
