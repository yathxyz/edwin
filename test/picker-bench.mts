// Node 24, from the repo root: [EDWIN_ROOT=...] node test/picker-bench.mts direct|gen [--wide] [command ...]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode, ...args] = process.argv.slice(2);
const wide = args.includes('--wide'), only = args.filter(arg => arg !== '--wide');
const fixtureFile = (i: number) => wide ? `project-${i}/f${i}.txt` : `f${i}.txt`;
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT || resolve(import.meta.dirname, '..');
const { startEdwin, memoryStorage }: typeof import('./headless.mts') = await import(pathToFileURL(resolve(root, 'test/headless.mts')).href);
const storage = memoryStorage();
storage.set('edwin:recentf', JSON.stringify(['z', ...Array.from({ length: 4999 }, (_, i) => fixtureFile(i))]));
const { Ed, E, L, eval: ev, keys, type } = await startEdwin({ mode, storage, workers: false });
assert.equal(L.S.mode, mode);
Ed.Store.set('z', 'picked');
Ed.Store.set('bench/one.txt', 'fixture');
for (let i = 0; i < 9998; i++) Ed.Store.set(fixtureFile(i), 'fixture');
assert.ok(Ed.Store.list().length >= 10000);
const origin = Ed.getBufferCreate('picker fixture');
const target = Ed.getBufferCreate('z');
const lines = ['zero', ...Array.from({ length: 9999 }, (_, i) => `line ${i}`)].join('\n');
const definitions = ['(define z 1)', ...Array.from({ length: 9999 }, (_, i) => `(define f${i} 1)`)].join('\n');
ev('(define-command (z) (interactive "") (insert "picked"))');
Ed.setWindowBuffer(origin);
ev('(goto-char 1) (bookmark-set "z")');

async function view() {
  const end = performance.now() + 3000;
  for (;;) {
    const v = Ed.miniView();
    if (!E.mini?.pending) return v;
    assert.ok(performance.now() < end, 'ranking did not finish');
    await new Promise<void>(r => setTimeout(r, 0));
  }
}
const cases = [
  ['consult-buffer', '', 'z'],
  ['find-file', '', 'z'],
  ['execute-extended-command', 'z', 'z'],
  ['consult-recent-file', '', 'z'],
  ['switch-to-buffer', '', 'z'],
  ['project-switch-project', '', 'bench'],
  ['bookmark-set', lines, 'z'],
  ['bookmark-delete', lines, 'z'],
  ['project-find-file', '', 'z'],
  ['command-palette', '', 'f:z'],
  ['consult-line', lines, 'z'],
  ['consult-imenu', definitions, 'z'],
  ['bookmark-jump', lines, 'z'],
] as const;
for (const [command, text, query] of cases) {
  if (only.length && !only.includes(command)) continue;
  const samples: number[][] = [];
  for (let rep = -5; rep < 21; rep++) {
    Ed.setWindowBuffer(origin); origin.text = text; origin.pt = text.length;
    if (command === 'bookmark-delete') ev('(bookmark-set "z")');
    if (command === 'bookmark-jump') { origin.pt = 0; ev('(bookmark-set "z")'); origin.pt = text.length; }
    if (command === 'project-switch-project') L.set('project-switch-use-tabs', false);
    ev(command === 'consult-imenu' ? '(scheme-mode) (evil-emacs-state)' : '(fundamental-mode) (evil-emacs-state)');
    const t0 = performance.now();
    await keys(`<cmd:${command}>`);
    assert.ok(E.mini, command);
    await view();
    const t1 = performance.now();
    if (command === 'project-find-file' || command === 'command-palette' || command === 'project-switch-project') {
      const name = command === 'project-find-file' ? 'Project files'
        : command === 'project-switch-project' ? 'Project folders' : 'Palette project files';
      const job = Ed.jobs.list().find((j: { name: string }) => j.name === name);
      assert.ok(job);
      await job.promise;
    }
    const t2 = performance.now();
    await type(query);
    const ranked = await view();
    const t3 = performance.now();
    assert.ok(ranked.items.length, `${command}: no match`);
    await keys('RET');
    const t4 = performance.now();
    if (command === 'project-switch-project') {
      assert.match(E.mini?.prompt ?? '', /^Find file in bench\//);
      assert.equal(L.get('project-root'), 'bench/');
      await keys('C-g');
      L.set('project-root', false);
    } else assert.equal(E.mini, null, command);
    if (command === 'consult-buffer' || command === 'switch-to-buffer') assert.equal(E.current, target);
    else if (command === 'execute-extended-command') assert.equal(origin.text, 'zpicked');
    else if (command === 'consult-line' || command === 'consult-imenu' || command === 'bookmark-jump') assert.equal(E.current.pt, 0);
    else if (command === 'bookmark-set' || command === 'bookmark-delete') {
      const saved = JSON.parse(storage.get('edwin:bookmarks') ?? '{}').z;
      if (command === 'bookmark-set') assert.equal(saved?.pt, lines.length);
      else assert.equal(saved, undefined);
    } else if (command === 'project-switch-project') assert.equal(E.current, origin);
    else assert.equal(E.current.file, 'z');
    if (rep >= 0) samples.push([t1 - t0, t3 - t2, t4 - t3]);
  }
  const median = (i: number) => samples.map(s => s[i]).sort((a, b) => a - b)[10].toFixed(3);
  console.log(`${mode} ${command}: ${[0, 1, 2].map(median).join(' / ')} ms (open / filter / accept)`);
}
