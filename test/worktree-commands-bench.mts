// Node 24, Git, and (for jj-status) jj on PATH. One editor/mode/family per invocation:
// node --random-seed=1 --no-concurrent-recompilation test/worktree-commands-bench.mts direct|gen git-status|jj-status|git-log|git-blame|git-apply [small|scale] [samples]
// Default: scale, 4 warmups + 21 samples. Small skips user-level paging when the view fits.
// VC_BENCH_SOURCE selects the unpacked product tree. VC_BENCH_FIXTURE selects the
// COMMON checked-fs/keeper test tree (e.g. the 26aa0ad archive, including its legacy
// regular-file referent). Set the latter identically for all comparison images.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Edwin } from './headless.mts';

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
const moduleAt = (tree: string | undefined, name: string) => tree
  ? pathToFileURL(path.resolve(tree, 'test', name)).href : new URL(name, import.meta.url).href;
const fixtureTree = process.env.VC_BENCH_FIXTURE, image = moduleAt(process.env.VC_BENCH_SOURCE, 'headless.mts');
const { checkedLocalFiles }: typeof import('./checked-local-files.mts') = await import(moduleAt(fixtureTree, 'checked-local-files.mts'));
const { fakeProc }: typeof import('./fake-proc.mts') = await import(moduleAt(fixtureTree, 'fake-proc.mts'));
const { installVcPathIdentities }: typeof import('./vc-test-helpers.mts') = await import(moduleAt(fixtureTree, 'vc-test-helpers.mts'));
const { createHost, loadEdwin }: typeof import('./headless.mts') = await import(image);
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
// For a separate `node --cpu-prof` diagnostic, VC_BENCH_PROFILE_GAPS=1
// emits the largest interval of EACH measured command in profiler-clock µs.
const explain = process.env.VC_BENCH_DELAYS === '1', traceGit = process.env.VC_BENCH_TRACE2 === '1';
const synchronous = [0, 0, 0, 0], gc: PerformanceEntry[] = [];
const observer = explain && new PerformanceObserver(list => { gc.push(...list.getEntries()); });
if (observer) observer.observe({ entryTypes: ['gc'] });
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
const publications = new Map<string, number>();
const streamed = !!Ed.worktreeProviders;
type Cost = { name: string; at: number; ms: number; trace?: string; gitMs?: number };
let costs: Cost[] | undefined, traceSerial = 0;
const breakdown = new Map<string, Cost[][]>();
function subcommand(argv: string[]) {
  const tool = path.basename(argv[0]);
  for (let i = 1; i < argv.length; i++) {
    if (['-c', '--config', '-C', '--git-dir', '--work-tree'].includes(argv[i])) { i++; continue; }
    if (!argv[i].startsWith('-')) return `${tool} ${argv[i]}`;
  }
  throw new Error(`Unknown command: ${argv.join(' ')}`);
}
function cost(name: string) {
  const c: Cost = { name, at: clock(), ms: 0 };
  costs?.push(c); return c;
}
function instrument() {
  const index = proc.gitIndex;
  proc.gitIndex = (...args) => metered(async () => {
    const c = cost('index ' + args[0]);
    try { return await index(...args); } finally { c.ms = clock() - c.at; }
  });
  const spawn = proc.spawn;
  proc.spawn = (argv, options, on) => {
    const c = cost(subcommand(argv));
    if (traceGit && costs && c.name.startsWith('git ')) {
      c.trace = path.join(root, 'trace-' + ++traceSerial);
      options = { ...options, env: { ...options.env, GIT_TRACE2_EVENT: c.trace } };
    }
    begin();
    try { return spawn(argv, options, (k, v) => { if (k === 'exit') { c.ms = clock() - c.at; end(); } on(k, v); }); }
    catch (e) { end(); throw e; }
  };
  if (explain) {
    const observed = proc.spawn;
    proc.spawn = (argv, options, on) => traceSync(0, () => observed(argv, options, (k, v) => traceSync(1, () => on(k, v))));
    // Measure synchronous filesystem entry/receipt work, not time awaiting a Promise.
    // Only the outer call of nested host helpers counts.
    let active = false;
    for (const api of [Ed.host.files, Ed.host.files.tree]) for (const name of Object.keys(api)) {
      const f = api[name];
      if (typeof f === 'function') api[name] = function (this: unknown, ...args: unknown[]) {
        if (active) return f.apply(this, args);
        active = true;
        try { return traceSync(3, () => f.apply(this, args)); } finally { active = false; }
      };
    }
  }
  const expected = family === 'jj-status' ? 'jj:status' : family === 'git-log' ? 'git:log' : family === 'git-blame' ? 'git:blame' : 'git:status';
  if (!streamed) return;
  assert.equal(typeof Ed.worktreeProviders?.[expected], 'function', `no ${expected} provider in this image`);
  for (const kind of Object.keys(Ed.worktreeProviders)) {
    const factory = Ed.worktreeProviders[kind];
    Ed.worktreeProviders[kind] = (...args: unknown[]) => {
      const s = metered(() => factory(...args)), read = s.read.bind(s), admit = s.admit?.bind(s);
      if (admit) s.admit = (...a: unknown[]) => metered(() => admit(...a));
      const observed = (page: Edwin) => {
        if (page) { reads.set(kind, (reads.get(kind) ?? 0) + 1); largest = Math.max(largest, page.rows.length); }
        return page;
      };
      s.read = (...a: unknown[]) => metered(async () => observed(await read(...a)));
      if (s.readBuffered) {
        const buffered = s.readBuffered.bind(s);
        s.readBuffered = (...a: unknown[]) => metered(() => observed(buffered(...a)));
      }
      if (s.publish) {
        const publish = s.publish.bind(s); s.publish = (...a: unknown[]) => {
          const result = explain ? traceSync(2, () => publish(...a)) : publish(...a);
          publications.set(kind, (publications.get(kind) ?? 0) + 1);
          return result;
        };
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
const gapWindows = new Map<number[], [number, number]>();
function traceMark(now: number) {
  const cpu = process.threadCpuUsage();
  return [(cpu.user + cpu.system) / 1000, sourceClock(now), ...synchronous, process.memoryUsage().heapUsed / 1048576];
}
async function measure(i: number, label: string, sequence: string, ready?: () => boolean, kind?: string) {
  const prior = kind ? publications.get(kind) ?? 0 : 0;
  const old = E.current, ver = old.ver, rowsBefore = old.gitView?.rows;
  const commandCosts: Cost[] = [];
  costs = i >= 0 ? commandCosts : undefined;
  const start = clock(), source = sourceClock(start); let last = start, delay = 0;
  let mark = explain ? traceMark(start) : undefined, gapPhases: number[] = [], window: [number, number] = [start, start];
  const tick = () => {
    const now = clock(), gap = now - last - 1;
    if (mark) {
      const next = traceMark(now);
      if (!gapPhases.length || gap > delay) { gapPhases = next.map((n, k) => n - mark![k]); window = [last, now]; }
      mark = next;
    }
    delay = Math.max(delay, gap); last = now;
  };
  const timer = setInterval(tick, 1);
  try {
    await keys(sequence);
    // A refresh may reproduce byte-identical text without changing b.ver. A
    // completed publish (or main's replacement row array) is its fresh receipt.
    if (ready) await until(() => !depth && (streamed && kind ? (publications.get(kind) ?? 0) > prior :
      old !== E.current || ver !== old.ver || rowsBefore !== old.gitView?.rows) && ready(), label);
  } finally { tick(); clearInterval(timer); costs = undefined; }
  if (i >= 0) {
    const results = records.get(label) ?? [];
    const row = [last - start, sourceClock(last) - source, delay, ...gapPhases];
    results.push(row); records.set(label, results); gapWindows.set(row, window);
    // Decode after the measured endpoint. t_abs is Git's own time, not the Node
    // keeper, spawn IPC, stdout decode, result delivery, or group teardown.
    for (const c of commandCosts) if (c.trace) {
      const events = fs.readFileSync(c.trace, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l));
      const quit = events.find(e => e.event === 'atexit' && e.sid === events[0].sid);
      assert.equal(typeof quit?.t_abs, 'number', `no Git exit for ${c.name}`);
      c.gitMs = quit.t_abs * 1000; fs.unlinkSync(c.trace);
    }
    if (!breakdown.has(label)) breakdown.set(label, []);
    breakdown.get(label)!.push(commandCosts);
  }
}
const kill = async (b: Edwin) => { await call('kill-buffer', b); await Ed.whenIdle(); };
const modeIs = (m: string) => E.current.mode === m;

async function status(origin: Edwin) {
  const headings = Array.from({ length: files }, (_, n) => 'modified   ' + file(n) + '…');
  const folded = headings[0], lastFile = headings.at(-1)!;
  const more = () => E.current.rope.indexOf('(more files:') >= 0;
  const full = () => modeIs('git-status-mode') && !more() && E.current.rope.indexOf(lastFile) >= 0;
  const ready = () => modeIs('git-status-mode') && (streamed && size === 'scale' ? more() : full());
  const checkFiles = (n: number) => assert.deepEqual(lines().filter(l => l.startsWith('modified   ')), headings.slice(0, n));
  for (let i = -warmup; i < samples; i++) {
    Ed.setWindowBuffer(origin);
    await measure(i, 'status open', 'SPC g g', ready, 'git:status');
    const count = lines().filter(l => l.startsWith('modified   ')).length;
    if (streamed && size === 'scale') assert.ok(count > 0 && count < files);
    else assert.equal(count, files);
    checkFiles(count);
    await measure(i, 'status refresh', 'g r', ready, 'git:status');
    checkFiles(count);
    const b = E.current; position(folded);
    await measure(i, 'status unfold file', 'TAB'); assert.ok(lines().includes('+' + first), E.echo);
    await measure(i, 'status fold file', 'TAB'); assert.ok(lines().includes(folded) && !lines().includes('+' + first), E.echo);
    if (more()) {
      const n = Math.min(files, 2 * count);
      await measure(i, 'status next file page', '+', () => b.rope.indexOf(headings[n - 1]) >= 0);
      checkFiles(n);
      // Prepare a complete view outside the next timed interval. Its refresh
      // now owes the user every row, just as the unpaged image's refresh does.
      while (more()) { const old = b.ver; await keys('+'); await until(() => !depth && b.ver !== old, 'status page'); }
      checkFiles(files);
      await measure(i, 'status refresh all files', 'g r', full, 'git:status');
      checkFiles(files);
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
  const expected = isJJ ? jj('log', '--no-graph', '--ignore-working-copy', '-T',
    'commit_id.short(8) ++ "\\t" ++ if(root, "root()", description.first_line() ++ "  " ++ author.name() ++ " " ++ author.timestamp().format("%Y-%m-%d")) ++ "\\n"')
    : git('log', '--format=%h%x09%s  %an %as');
  const all = expected.trimEnd().split('\n').map(l => l.split('\t')); assert.equal(all.length, commits + (isJJ ? 2 : 0));
  const pageSize = 256;
  const checkPage = (page: number) => {
    const visible = lines().slice(1).filter(l => isJJ ? /^[@○◆×] /.test(l) : /^[0-9a-f]{7,} /.test(l));
    assert.equal(visible.length, Math.min(page * pageSize, all.length));
    for (let i = 0; i < visible.length; i++) {
      const [id, description] = all[i];
      assert.equal(visible[i].split(' ')[isJJ ? 2 : 0], id);
      assert.ok(visible[i].endsWith(' ' + description), `wrong contents on ${label} row ${i + 1}: ${visible[i]}`);
    }
  };
  const settled = () => modeIs(logMode) && !tail().includes('(reading') && (size === 'small' || tail().includes('(more:'));
  let opener = origin;
  if (!isJJ) { await keys('SPC g g'); await until(() => modeIs('git-status-mode') && !depth, 'status opener'); opener = E.current; }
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
  const revs = git('log', '--reverse', '--format=%H', '--', 'history.txt').trimEnd().split('\n');
  assert.equal(revs.length, 3);
  const expected = Array.from({ length: blameLines }, (_, i) =>
    `${revs[i % 3].slice(0, 8)} Test 2026-01-01 ${blameLine(i + 1, 2)}`).concat('');
  const last = blameLine(blameLines, 2) + '\n';
  const ready = () => modeIs('git-blame-mode') && tail().endsWith(last);
  for (let i = -warmup; i < samples; i++) {
    Ed.setWindowBuffer(origin); await call('delete-other-windows');
    await measure(i, 'blame open through last line', 'SPC g b', ready, 'git:blame');
    assert.deepEqual(lines(), expected);
    await measure(i, 'blame refresh through last line', 'g r', ready, 'git:blame');
    assert.deepEqual(lines(), expected);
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
  console.log(`${image} (${streamed ? 'streamed' : 'unpaged'}), host ${moduleAt(fixtureTree, 'fake-proc.mts')}, ${process.version} ${process.platform}/${process.arch}, ${git('--version').trim()}${family === 'jj-status' ? ', ' + jj('--version').trim() : ''}, ${mode} ${family} ${size}, ${warmup} warmups + ${samples} samples; ` +
    (family === 'git-status' || family === 'git-apply' ? `${files} modified files` : family === 'git-blame' ? `${blameLines} lines, 3 revisions` : `${commits} imported commits`));
  if (family === 'git-status') await status(origin);
  else if (family === 'git-apply') await apply();
  else if (family === 'git-blame') await blame(origin);
  else await log(origin);
  if (streamed) assert.ok(reads.size > 0 && largest > 0 && largest <= 64, 'expected bounded provider pages');
  if (observer) gc.push(...observer.takeRecords());
  console.log(`Provider reads ${JSON.stringify(Object.fromEntries(reads))}, largest batch ${largest}; p95 wall / source / max 1-ms timer delay (ms)`);
  for (const [label, rows] of records) {
    assert.equal(rows.length, samples);
    const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(.95 * samples) - 1].toFixed(2);
    console.log(`${mode} | ${label} | ${[0, 1, 2].map(c => p95(rows.map(r => r[c]))).join(' / ')}`);
    const commands = breakdown.get(label)!;
    const childMs = commands.map(calls => {
      let end = 0, union = 0;
      for (const { name, at, ms } of calls) if (!name.startsWith('index ')) {
        union += Math.max(0, at + ms - Math.max(end, at)); end = Math.max(end, at + ms);
      }
      return union;
    });
    const outside = rows.map((r, i) => r[0] - childMs[i]);
    console.log(`  p95 supervised children union / wall outside children (ms): ${p95(childMs)} / ${p95(outside)}`);
    const byName = new Map<string, { count: number; hostMs: number; gitMs: number }>();
    for (const calls of commands) for (const { name, ms, gitMs } of calls) {
      let sum = byName.get(name);
      if (!sum) byName.set(name, sum = { count: 0, hostMs: 0, gitMs: 0 });
      sum.count++; sum.hostMs += ms; sum.gitMs += gitMs ?? 0;
    }
    console.log('  mean count × mean supervised ms' + (traceGit ? ' (Git internal ms)' : '') + ': ' +
      [...byName].map(([n, s]) => `${n} ${(s.count / samples).toFixed(1)}×${(s.hostMs / s.count).toFixed(2)}` +
        (traceGit && n.startsWith('git ') ? ` (${(s.gitMs / s.count).toFixed(2)})` : '')).join('; '));
    if (explain) {
      const r = rows.slice().sort((a, b) => a[2] - b[2])[Math.ceil(.95 * samples) - 1];
      const [a, b] = gapWindows.get(r)!;
      const gcMs = gc.reduce((sum, e) => sum + Math.max(0, Math.min(b, e.startTime + e.duration) - Math.max(a, e.startTime)), 0);
      console.log(`  ${label} p95-delay interval, thread CPU / pending source / spawn sync / child event sync / publish sync / file host sync (ms, may overlap) / net heap MiB / GC ms: ${[...r.slice(3), gcMs].map(n => n.toFixed(2)).join(' / ')}`);
      if (process.env.VC_BENCH_PROFILE_GAPS === '1') {
        const offset = Number(process.hrtime.bigint() / 1000n) - clock() * 1000;
        for (const sample of rows) {
          const [start, end] = gapWindows.get(sample)!;
          console.log(`  profile-gap ${JSON.stringify([label, Math.round(offset + start * 1000), Math.round(offset + end * 1000)])}`);
        }
      }
    }
  }
} finally {
  if (observer) observer.disconnect();
  Ed.viewStreams?.shutdown(); for (const id of proc.running()) proc.kill(id, 'KILL');
  E.frame?.destroy();
  fs.rmSync(root, { recursive: true, force: true });
}
