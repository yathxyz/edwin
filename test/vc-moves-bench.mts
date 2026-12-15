// Key to idle, including a render, for the rebase todo, time machine and side-by-side diff keys, in a throwaway
// repository under a throwaway HOME. Method as test/agent-prompt-bench.mts. Usage: node test/vc-moves-bench.mts direct|gen
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';

const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const ed = await startEdwin({ mode, workers: false });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-bench-')));
Object.assign(process.env, {
  HOME: root, XDG_CONFIG_HOME: path.join(root, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid',
});
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS']) delete process.env[k];
const proc = fakeProc();
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
host.files = {
  read(n: string) { try { return fs.readFileSync(n, 'utf8'); } catch { return null; } },
  exists: (n: string) => fs.existsSync(n), resolve: (n: string) => path.resolve(root, n), truename: (n: string) => n, label: (n: string) => n,
  write(n: string, text: string) { fs.writeFileSync(n, text); return true; }, remove() { throw new Error('not here'); }, list: () => [] as string[], cwd: root,
  tree: {
    names: (d: string) => fs.readdirSync(d),
    entry(p: string) {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch { return null; }
      return { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777 };
    },
  },
};

const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
async function time(name: string, setup: () => Promise<void> | void, keys: string, check: () => void, done = () => true) {
  const out: number[] = [], whole: number[] = [];
  for (let i = -5; i < 40; i++) {
    await setup(); Ed.render(); await Ed.whenIdle();
    const t0 = performance.now();
    for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true, undefined, true);
    await Ed.whenIdle(); Ed.render();
    const dt = performance.now() - t0;
    for (const t = Date.now(); !done(); await Ed.whenIdle()) { await new Promise(r => setTimeout(r, 1)); if (Date.now() - t > 5000) throw new Error(`${name}: ${JSON.stringify(E.current.name)} ${JSON.stringify(E.current.text.slice(0, 40))} ${E.echo}`); }
    const all = performance.now() - t0;
    check();
    if (i >= 0) { out.push(dt); whole.push(all); }
  }
  console.log(`${mode}\t${name}\tidle ${samples(out)}\tdone ${samples(whole)}`);
}

/* the todo: a buffer in git-rebase-todo-mode with a pending todo, as editTodo leaves it */
const todo = Ed.getBufferCreate('*git-rebase-todo: bench*');
const steps = Array.from({ length: 20 }, (_, i) => `pick ${(0xabc0000 + i).toString(16)} c${i}`).join('\n') + '\n# comment\n';
Ed.setWindowBuffer(todo); E.current = todo; todo.text = steps; Ed.switchMajorMode(todo, 'git-rebase-todo-mode');
todo.gitTodo = { repo: null, owns: () => true, done() {} };
const atLine = (n: number) => { todo.pt = Ed.lineStartB(todo, n); };
await time('todo s', () => { todo.text = steps; Ed.clearUndo(todo); atLine(5); }, 's', () => assert.match(todo.text.split('\n')[4], /^squash /));
await time('todo M-k', () => { todo.text = steps; Ed.clearUndo(todo); atLine(5); }, 'M-k', () => assert.match(todo.text.split('\n')[3], / c4$/));
delete todo.gitTodo;

/* the time machine: a file of 60 revisions */
const repo = path.join(root, 'r'); fs.mkdirSync(repo);
const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
git('init', '-q', '-b', 'main');
for (let i = 0; i < 60; i++) { fs.writeFileSync(path.join(repo, 'f.txt'), `line\nrev ${i}\n`); git('add', '.'); git('commit', '-q', '-m', `r${i}`); }
ed.L.call('find-file', [path.join(repo, 'f.txt')]);
Ed.feedKey('<cmd:git-timemachine>', true); await Ed.whenIdle();
for (let t = Date.now(); !Ed.getBuffer('*git-timemachine: f.txt*'); await new Promise(r => setTimeout(r, 5))) assert.ok(Date.now() - t < 20000, String(E.echo));
const tm = Ed.getBuffer('*git-timemachine: f.txt*');
Ed.setWindowBuffer(tm); E.current = tm;
const shown = (n: number) => () => tm.text === `line\nrev ${n}\n` && !proc.running().length;
for (let t = Date.now(); !shown(59)(); await new Promise(r => setTimeout(r, 5))) assert.ok(Date.now() - t < 20000);
let rev = 59;
await time('timemachine p', () => {}, 'p', () => assert.equal(tm.text, `line\nrev ${rev}\n`), () => shown(rev - 1)() && (rev--, true));
await time('timemachine n', () => {}, 'n', () => assert.equal(tm.text, `line\nrev ${rev}\n`), () => shown(rev + 1)() && (rev++, true));
ed.L.call('kill-buffer', [tm]);

/* side by side: take and push a change, toggle whitespace */
const left = Ed.getBufferCreate('bench-left'), right = Ed.getBufferCreate('bench-right');
const lines = (tag: string) => Array.from({ length: 200 }, (_, i) => i % 20 === 7 ? `${tag} ${i}` : `same ${i}`).join('\n') + '\n';
left.text = lines('left'); right.text = lines('right');
await ed.L.call('diff-start', [left, right]);
const ready = async () => { for (;;) { try { ed.L.call('diff-changes', []); return; } catch { await new Promise(r => setTimeout(r, 5)); } } };
const reset = async () => {
  left.text = lines('left'); right.text = lines('right');
  Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer === left)); E.current = left;
  await ready(); left.pt = Ed.lineStartB(left, 8);
};
await time('diff C-c C-o', reset, 'C-c C-o', () => assert.equal(left.text.split('\n')[7], 'right 7'));
await time('diff C-c C-d', reset, 'C-c C-d', () => assert.equal(right.text.split('\n')[7], 'left 7'));
await time('diff toggle whitespace', ready, '<cmd:diff-toggle-ignore-whitespace>', () => assert.match(String(E.echo), /(Ignoring|Comparing) whitespace/));
fs.rmSync(root, { recursive: true, force: true });
process.exit(0);
