// Node 24, Git, and (for jj-status) jj on PATH. One editor/mode/family per invocation:
// node --random-seed=1 --no-concurrent-recompilation test/worktree-commands-bench.mts direct|gen git-status|jj-status|git-log|git-blame|git-apply [small|scale] [samples]
// Default: scale, 4 warmups + 21 samples. Small skips user-level paging when the view fits.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { checkedLocalFiles } from './checked-local-files.mts';
import { fakeProc } from './fake-proc.mts';
import { createHost, loadEdwin, type Edwin } from './headless.mts';
import { installVcPathIdentities } from './vc-test-helpers.mts';

const [mode, family, size = 'scale', repetitions = '21', ...extra] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'expected direct or gen');
assert.ok(['git-status', 'jj-status', 'git-log', 'git-blame', 'git-apply'].includes(family), 'expected a worktree command family');
assert.ok(!extra.length && (size === 'small' || size === 'scale'), 'expected small or scale');
const samples = Number(repetitions), warmup = Math.min(4, samples);
assert.ok(Number.isSafeInteger(samples) && samples > 0);
const files = family === 'git-apply' ? 1 : size === 'scale' ? 160 : 8;
const commits = size === 'scale' ? 640 : 12, blameLines = size === 'scale' ? 384 : 24;
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-worktree-bench-')));
const home = path.join(root, 'home'), repo = path.join(root, 'work');
const proc = fakeProc(), host = createHost({ workers: false });
const Ed = loadEdwin(host, { mode }), E = Ed.E, { L, EdFileCodec } = globalThis as unknown as { L: Edwin; EdFileCodec: typeof globalThis.EdFileCodec };
const file = (i: number) => `f${i.toString().padStart(3, '0')}.txt`;
const write = (name: string, text: string) => fs.writeFileSync(path.join(repo, name), text);
const run = (binary: string, args: string[], input?: string) => execFileSync(binary, args, { cwd: repo, input, encoding: 'utf8', timeout: 20_000, stdio: ['pipe', 'pipe', 'pipe'] });
const git = (...args: string[]) => run('git', args);
const jj = (...args: string[]) => run('jj', ['--no-pager', '--color=never', ...args]);
const first = 'bench change 1', second = 'bench change 18';
const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`).join('');
const staged = base.replace('line 1\n', first + '\n'), changed = staged.replace('line 18\n', second + '\n');
const blameLine = (n: number, version: number) => `line ${n} revision ${Math.min((n - 1) % 3, version)}`;

function fixture() {
  // Don't inherit a developer's repository, config, hooks, attributes, identity or time zone.
  for (const k of Object.keys(process.env)) if (/^(GIT_|JJ_)/.test(k)) delete process.env[k];
  fs.mkdirSync(path.join(home, '.config'), { recursive: true }); fs.mkdirSync(repo);
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), TZ: 'UTC', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z', JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid', JJ_TIMESTAMP: '2026-01-01T00:00:00+00:00' });
  if (family === 'jj-status') jj('git', 'init', '--colocate'); else git('init', '-q', '-b', 'main');
  if (family === 'git-status' || family === 'git-apply') {
    for (let i = 0; i < files; i++) write(file(i), base);
    git('add', '.'); git('commit', '-qm', 'base');
    for (let i = 0; i < files; i++) write(file(i), i ? `modified ${i}\n` : changed);
    return file(0);
  }
  if (family === 'git-blame') {
    for (let version = 0; version < 3; version++) {
      write('history.txt', Array.from({ length: blameLines }, (_, i) => blameLine(i + 1, version) + '\n').join(''));
      git('add', 'history.txt'); git('commit', '-qm', `version ${version}`);
    }
  } else {
    // Build the linear history with one import. In jj the independent branch,
    // working-copy change and root are all visible under this isolated default revset.
    const data = (s: string) => `data ${Buffer.byteLength(s)}\n${s}\n`, parts: string[] = [];
    for (let i = 1; i <= commits; i++) parts.push(`commit refs/heads/${family === 'jj-status' ? 'long' : 'main'}\nmark :${i}\ncommitter Test <test@example.invalid> ${1767225600 + i} +0000\n`
      + data(`entry ${i}\n`) + (i > 1 ? `from :${i - 1}\n` : '') + 'M 100644 inline history.txt\n' + data(`line ${i}\n`));
    run('git', ['fast-import', '--quiet'], parts.join(''));
    if (family === 'jj-status') { write('history.txt', 'working copy\n'); jj('describe', '-m', 'working'); }
    else git('reset', '-q', '--hard', 'main');
  }
  return 'history.txt';
}

// Source time is the union, NOT the sum, of provider construction/admission/reads and
// real VCS child lifetimes and checked index transactions. Excludes publication and
// local folding unless they actually enter a source. No source result is synthesized.
const clock = () => performance.now();
// VC_BENCH_DELAYS=1 explains the p95-delay interval, not the p95 wall sample.
// Pending source time is wall overlap, not CPU attribution; a preempted editor
// can have a large timer gap while using very little of its own thread's CPU.
const explain = process.env.VC_BENCH_DELAYS === '1', synchronous = [0, 0, 0];
function traceSync<T>(phase: number, fn: () => T): T {
  const start = clock(); try { return fn(); } finally { synchronous[phase] += clock() - start; }
}
let depth = 0, since = 0, total = 0, largest = 0;
const sourceClock = (now: number) => total + (depth ? now - since : 0);
function begin() { if (!depth++) since = clock(); }
function end() { if (!--depth) total += clock() - since; }
function metered<T>(call: () => T): T {
  begin();
  try { const v = call(); if (v && typeof (v as Edwin).then === 'function') return (v as Edwin).finally(end); end(); return v; }
  catch (e) { end(); throw e; }
}
const reads = new Map<string, number>();
function instrument() {
  const index = proc.gitIndex;
  proc.gitIndex = (...args) => metered(() => index(...args));
  const spawn = proc.spawn;
  proc.spawn = (argv, options, on) => {
    begin();
    try { return spawn(argv, options, (k, v) => { if (k === 'exit') end(); on(k, v); }); }
    catch (e) { end(); throw e; }
  };
  if (explain) {
    const observed = proc.spawn;
    proc.spawn = (argv, options, on) => traceSync(0, () => observed(argv, options, (k, v) => traceSync(1, () => on(k, v))));
  }
  const expected = family === 'jj-status' ? 'jj:status' : family === 'git-log' ? 'git:log' : family === 'git-blame' ? 'git:blame' : 'git:status';
  assert.equal(typeof Ed.worktreeProviders?.[expected], 'function', `no ${expected} provider in this image`);
  for (const kind of Object.keys(Ed.worktreeProviders)) {
    const factory = Ed.worktreeProviders[kind];
    Ed.worktreeProviders[kind] = (...args: unknown[]) => {
      const s = metered(() => factory(...args)), read = s.read.bind(s), admit = s.admit?.bind(s);
      if (admit) s.admit = (...a: unknown[]) => metered(() => admit(...a));
      s.read = (...a: unknown[]) => metered(async () => {
        const page = await read(...a); reads.set(kind, (reads.get(kind) ?? 0) + 1);
        largest = Math.max(largest, page.rows.length); return page;
      });
      if (explain && s.publish) {
        const publish = s.publish.bind(s); s.publish = (...a: unknown[]) => traceSync(2, () => publish(...a));
      }
      return s;
    };
  }
}
const keys = async (sequence: string) => { for (const key of Ed.kbd(sequence).split(' ')) Ed.feedKey(key, true); await Ed.whenIdle(); };
const call = (name: string, ...args: unknown[]) => L.call(name, args);
const lines = (): string[] => E.current.text.split('\n');
const tail = () => { const r = E.current.rope; return r.slice(Math.max(0, r.length - 200), r.length); };
function position(row: string) {
  const n = lines().indexOf(row); assert.ok(n >= 0, `missing ${row} in ${E.current.name}: ${E.echo}`); E.current.pt = Ed.lineStartB(E.current, n + 1);
}
async function until(done: () => boolean, label: string) {
  const deadline = clock() + 20_000;
  while (!done()) { if (clock() > deadline) assert.fail(`${label}: ${E.current.name}, ${E.echo}, tail ${tail()}`); await sleep(1); }
}
const records = new Map<string, number[][]>();
function traceMark(now: number) {
  const cpu = process.threadCpuUsage();
  return [(cpu.user + cpu.system) / 1000, sourceClock(now), ...synchronous];
}
async function measure(i: number, label: string, sequence: string, ready?: () => boolean, kind?: string) {
  const prior = kind ? reads.get(kind) ?? 0 : 0;
  const start = clock(), source = sourceClock(start); let last = start, delay = 0;
  let mark = explain ? traceMark(start) : undefined, gapPhases: number[] = [];
  const tick = () => {
    const now = clock(), gap = now - last - 1;
    if (mark) {
      const next = traceMark(now);
      if (gap > delay) gapPhases = next.map((n, k) => n - mark![k]);
      mark = next;
    }
    delay = Math.max(delay, gap); last = now;
  };
  const timer = setInterval(tick, 1);
  try {
    await keys(sequence);
    if (ready) await until(() => (!kind || (reads.get(kind) ?? 0) > prior) && !depth && ready(), label);
  } finally { tick(); clearInterval(timer); }
  if (i >= 0) {
    const results = records.get(label) ?? [];
    results.push([last - start, sourceClock(last) - source, delay, ...gapPhases]); records.set(label, results);
  }
}
const kill = async (b: Edwin) => { await call('kill-buffer', b); await Ed.whenIdle(); };
const modeIs = (m: string) => E.current.mode === m;

async function status(origin: Edwin) {
  const folded = 'modified   ' + file(0) + '…', lastFile = 'modified   ' + file(files - 1) + '…';
  const ready = () => modeIs('git-status-mode') && tail().includes(size === 'scale' ? '(more files:' : lastFile);
  for (let i = -warmup; i < samples; i++) {
    Ed.setWindowBuffer(origin);
    await measure(i, 'status open', 'SPC g g', ready, 'git:status');
    await measure(i, 'status refresh', 'g r', ready, 'git:status');
    const b = E.current; position(folded);
    await measure(i, 'status unfold file', 'TAB'); assert.ok(lines().includes('+' + first), E.echo);
    await measure(i, 'status fold file', 'TAB'); assert.ok(lines().includes(folded) && !lines().includes('+' + first), E.echo);
    if (size === 'scale') {
      const count = () => lines().filter(l => l.startsWith('modified   ')).length, before = count();
      const lastOfPage = file(Math.min(files, 2 * before) - 1);
      await measure(i, 'status next file page', '+', () => b.rope.indexOf(lastOfPage) >= 0);
      assert.ok(count() > before && count() < files, 'expected a second, bounded file page');
    }
    await kill(b);
  }
}
async function apply() {
  await keys('SPC g g');
  const heading = 'modified   ' + file(0);
  async function hunk(part: string) {
    const text = lines(), n = text.findIndex(l => l.startsWith(part + ' changes'));
    assert.ok(n >= 0, E.echo);
    const row = text.findIndex((l, k) => k > n && (l === heading || l === heading + '…'));
    assert.ok(row > n); E.current.pt = Ed.lineStartB(E.current, row + 1);
    if (text[row].endsWith('…')) await keys('TAB');
    position('+' + first);
  }
  for (let i = -warmup; i < samples; i++) {
    const stagedSection = () => E.current.rope.indexOf('Staged changes (1)') >= 0;
    await hunk('Unstaged'); await measure(i, 'stage one of two hunks', 's', stagedSection);
    assert.equal(git('show', ':' + file(0)), staged);
    await hunk('Staged'); await measure(i, 'unstage same hunk', 'u', () => !stagedSection());
    assert.equal(git('show', ':' + file(0)), base);
  }
}
async function log(origin: Edwin) {
  const isJJ = family === 'jj-status', kind = isJJ ? 'jj:status' : 'git:log';
  const label = isJJ ? 'jj status/log' : 'git log', logMode = isJJ ? 'jj-log-mode' : 'git-log-mode';
  const hashes = isJJ ? jj('log', '--no-graph', '--ignore-working-copy', '-T', 'commit_id.short(8) ++ "\\n"') : git('log', '--format=%h');
  const all = hashes.trim().split('\n'); assert.equal(all.length, commits + (isJJ ? 2 : 0));
  const pageSize = 256;
  const checkPage = (page: number) => {
    const visible = lines().slice(1).filter(l => isJJ ? /^[@○◆×] /.test(l) : /^[0-9a-f]{7,} /.test(l));
    assert.deepEqual(visible.map(l => l.split(' ')[isJJ ? 2 : 0]), all.slice(0, page * pageSize));
  };
  const settled = () => modeIs(logMode) && !tail().includes('(reading') && (size === 'small' || tail().includes('(more:'));
  let opener = origin;
  if (!isJJ) { await keys('SPC g g'); assert.ok(modeIs('git-status-mode')); opener = E.current; }
  for (let i = -warmup; i < samples; i++) {
    Ed.setWindowBuffer(opener);
    await measure(i, label + ' open', isJJ ? 'SPC g g' : 'l l', settled, kind); checkPage(1);
    await measure(i, label + ' refresh', 'g r', settled, kind); checkPage(1);
    if (size === 'scale') {
      await measure(i, label + ' next page (+)', '+', settled, kind); checkPage(2);
      position(lines().find(l => l.startsWith('(more:'))!);
      await measure(i, label + ' final page (RET)', 'RET', () => !/\((?:reading|more:)/.test(tail()), kind); checkPage(3);
    }
    await kill(E.current);
  }
}
async function blame(origin: Edwin) {
  const last = blameLine(blameLines, 2) + '\n';
  const ready = () => modeIs('git-blame-mode') && tail().endsWith(last);
  for (let i = -warmup; i < samples; i++) {
    Ed.setWindowBuffer(origin); await call('delete-other-windows');
    await measure(i, 'blame open through last line', 'SPC g b', ready, 'git:blame');
    await measure(i, 'blame refresh through last line', 'g r', ready, 'git:blame');
    assert.equal(lines().length, blameLines + 1); assert.ok(lines()[0].endsWith(blameLine(1, 2)));
    await kill(E.current);
  }
}

try {
  const name = fixture(), local = checkedLocalFiles(repo, EdFileCodec);
  Object.assign(host, { proc, files: { ...local, tree: {
    entry(p: string) {
      const s = fs.lstatSync(p, { throwIfNoEntry: false });
      return s && { kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'link' : 'other', size: s.size, mtime: s.mtimeMs, mode: s.mode & 0o7777 } || null;
    }, names: (p: string) => fs.readdirSync(p),
  } } });
  Ed.boot({ host }); await Ed.whenIdle();
  installVcPathIdentities(Ed.host.files, Ed); instrument();
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 32 }), draw() {} } });
  Ed.selectFrame(frame); frame.focused = true;
  const origin = await Ed.visit(path.join(repo, name), true); assert.equal(E.current, origin);
  console.log(`${process.version} ${process.platform}/${process.arch}, ${git('--version').trim()}${family === 'jj-status' ? ', ' + jj('--version').trim() : ''}, ${mode} ${family} ${size}, ${warmup} warmups + ${samples} samples; ` +
    (family === 'git-status' || family === 'git-apply' ? `${files} modified files` : family === 'git-blame' ? `${blameLines} lines, 3 revisions` : `${commits} imported commits`));
  if (family === 'git-status') await status(origin);
  else if (family === 'git-apply') await apply();
  else if (family === 'git-blame') await blame(origin);
  else await log(origin);
  assert.ok(reads.size > 0 && largest > 0 && largest <= 64, 'expected bounded provider pages');
  console.log(`Provider reads ${JSON.stringify(Object.fromEntries(reads))}, largest batch ${largest}; p95 wall / source / max 1-ms timer delay (ms)`);
  for (const [label, rows] of records) {
    assert.equal(rows.length, samples);
    const p95 = (c: number) => rows.map(r => r[c]).sort((a, b) => a - b)[Math.ceil(.95 * samples) - 1].toFixed(2);
    console.log(`${mode} | ${label} | ${p95(0)} / ${p95(1)} / ${p95(2)}`);
    if (explain) {
      const r = rows.slice().sort((a, b) => a[2] - b[2])[Math.ceil(.95 * samples) - 1];
      console.log(`  ${label} p95-delay interval, thread CPU / pending source / spawn sync / child event sync / publish sync (ms, may overlap): ${r.slice(3).map(n => n.toFixed(2)).join(' / ')}`);
    }
  }
} finally {
  Ed.viewStreams?.shutdown(); for (const id of proc.running()) proc.kill(id, 'KILL');
  E.frame?.destroy();
  fs.rmSync(root, { recursive: true, force: true });
}
