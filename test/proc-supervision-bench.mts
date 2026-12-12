// Measure one process, not parallel command wall time divided by the number of children.
// node test/proc-supervision-bench.mts "$(command -v git)". VC_BENCH_FIXTURE can point
// at an older tree to change just its process transport; the editor and workload stay fixed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startEdwin, type Edwin } from './headless.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

const git = fs.realpathSync(process.argv[2]), args = ['rev-parse', '--verify', 'HEAD'];
const transport = process.env.VC_BENCH_FIXTURE
  ? pathToFileURL(path.resolve(process.env.VC_BENCH_FIXTURE, 'test/fake-proc.mts')) : new URL('./fake-proc.mts', import.meta.url);
const { fakeProc }: typeof import('./fake-proc.mts') = await import(transport.href);
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-proc-bench-')));
const cwd = path.join(base, 'repo'), home = path.join(base, 'home');
try {
  for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', PATH: path.dirname(git) });
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const run = (...argv: string[]) => execFileSync(git, argv, { cwd, encoding: 'utf8' });
  run('init', '-q', '--template=', '-b', 'main');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'one', '--allow-empty');
  const expected = run(...args), proc = fakeProc();
  const { Ed } = await startEdwin({ mode: 'direct', workers: false });
  const { Vc } = globalThis as unknown as { Vc: Edwin };
  Ed.host.proc = proc;
  Ed.host.files = { ...checkedLocalFiles(cwd, globalThis.EdFileCodec), tree: { entry(p: string) {
    const s = fs.lstatSync(p, { throwIfNoEntry: false });
    return s && { kind: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other', size: s.size, mtime: s.mtimeMs, mode: s.mode & 0o7777 } || null;
  } } };
  const handle = proc.openCwd(cwd), ordinary = Vc.repo(cwd, 'git');
  let release: (() => void) | undefined;
  try {
    const checked = await Ed.openWorktreeRepo(cwd, 'git', (f: () => void) => { release = f; });
    const cases = [
      { name: 'one child, cwd', call: () => Ed.proc.run([git, ...args], { cwd }) },
      { name: 'one child, cwdHandle', call: () => Ed.proc.run([git, ...args], { cwdHandle: handle.id }) },
      { name: 'Vc.run, cwd', call: () => Vc.run(ordinary, args) },
      { name: 'Vc.run, checked repo', call: () => Vc.run(checked, args) },
    ];
    const wall = cases.map((): number[] => []), calls = cases.map(() => new Set<string>());
    // Rotate order; each call must finish, including IPC, target output and group teardown, before the next.
    for (let i = -4; i < 21; i++) for (let j = 0; j < cases.length; j++) {
      const k = (i + 4 + j) % cases.length, n = proc.calls.length, at = performance.now();
      const x = await cases[k].call(), ms = performance.now() - at;
      assert.equal(x.code, 0, x.error || x.err); assert.equal(x.out, expected);
      if (i >= 0) {
        wall[k].push(ms);
        calls[k].add(proc.calls.slice(n).map(c => c.argv.includes('config') ? 'config' : c.argv.includes('rev-parse') ? 'rev-parse' : JSON.stringify(c.argv)).join(' + '));
      }
    }
    console.log(`${process.version}, ${run('--version').trim()}, ${transport.href}; 4 warmups + 21 sequential samples, ms`);
    for (const [k, c] of cases.entries()) {
      const v = wall[k].sort((a, b) => a - b);
      console.log(`${c.name}: ${v[10].toFixed(2)} p50 / ${v[19].toFixed(2)} p95; ${[...calls[k]].join('; ')}`);
    }
  } finally { release?.(); handle.close(); }
} finally { fs.rmSync(base, { recursive: true, force: true }); }
