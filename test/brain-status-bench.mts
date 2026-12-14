import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

// Keys on the Brain dashboard (*Brain Status*, M-x brain-status) over ROWS synthetic tasks, from an in-process
// stand-in for the Brain program (no process, no Brain): open, from M-x to the last row drawn; j between two task rows; and g
// where one task's revision moved, which reads every section again and installs it (the dashboard has no
// refresh of one section). Each sample is key to idle,
// including a render; a read is not idle work, so g waits for its text. ROWS tasks are on today's agenda (overdue),
// the first 200 of them are also the open-task page, 20 done tasks and 20 notes; at 2000 rows the agenda section
// alone has 2000 rows. Usage: node test/brain-status-bench.mts direct|gen [ROWS]
const mode = process.argv[2], rows = Number(process.argv[3] || 200);
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L, host } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
const states = ['next', 'todo', 'waiting'];
const task = (i: number, state: string) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'task', title: `Synthetic task ${i}`, tags: i % 3 ? ['x'] : [],
  trust: 'owner', revision: 1, number: i + 1, props: { state, due: '2026-01-02', ...(state === 'done' ? { closed: '2026-01-03T10:00:00Z' } : {}) },
});
const tasks = Array.from({ length: rows }, (_, i) => task(i, states[i % states.length]));
const done = Array.from({ length: 20 }, (_, i) => task(rows + i, 'done'));
const notes = Array.from({ length: 20 }, (_, i) => ({ id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'note', title: `Synthetic note ${i}`, tags: [] }));
Object.assign(host, { runProgram: true });
L.D('%brain-spawn', 'PROGRAM ARGS INPUT TIMEOUT OUTPUT CANCEL', 'Synthetic Brain program.', ([, args]: unknown[]) => {
  const argv = (L.arr(args) as unknown[]).map(String), opt = (k: string) => argv.find(a => a.startsWith(`--${k}=`))?.split('=')[1];
  const reply = argv.includes('whoami') ? { actor_name: 'Bench', trust: 'owner' }
    : argv.includes('agenda') ? { overdue: tasks, dated: [{ date: opt('from'), tasks: [] }], next: [] }
      : argv.includes('tasks') ? { tasks: opt('state') === 'done' ? done : tasks.slice(0, Number(opt('limit'))) }
        : argv.includes('recent') ? { results: notes } : null;
  return reply ? [L.intern('exited'), 0, JSON.stringify(reply), '', '', false] : [L.intern('exited'), 1, '', 'not in the bench', '', false];
});
L.set('brain-program', 'bench-brain');
if ((await import('node:fs')).existsSync(new URL('../src/brain-status.ts', import.meta.url))) {
  // Before the dashboard moved to Scheme it was loaded by the desktop program only.
  const { coreSource } = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
  const { text, filename } = coreSource('brain-status');
  (await import('node:vm')).runInThisContext(text, { filename });
}
const settle = async (pred: () => boolean) => { for (let i = 0; !pred(); i++) { assert.ok(i < 100000, 'the dashboard answers'); await new Promise(r => setImmediate(r)); } };
const NAME = '*Brain Status*', shown = () => { const d = Ed.getBuffer(NAME); return !!d?.text.includes(`Synthetic task ${rows - 1}`) && !d.text.includes('Refreshing'); };
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
/* KEYS, or ACT when given, timed from the key to idle and CHECK. */
async function time(name: string, setup: () => void, keys: string, check: () => boolean, act?: () => void) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    setup(); Ed.render(); await Ed.whenIdle();
    const t0 = performance.now();
    if (act) act(); else for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true);
    await Ed.whenIdle(); await settle(check); Ed.render();
    const dt = performance.now() - t0;
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\tstatus\t${rows}\t${name}\t${samples(out)}`);
}
await time('open', () => { const d = Ed.getBuffer(NAME); if (d) L.call('kill-buffer', [d]); Ed.deleteOtherWindows(); }, '', shown,
  () => { void Ed.callInteractively(L.intern('brain-status')); });
const b = Ed.getBuffer(NAME);
Ed.selectWindow(Ed.windowFor(b)); E.current = b;
const lines: string[] = b.text.split('\n'), first = lines.findIndex(l => l.includes('Synthetic task 0 ')) + 1;
assert.ok(first > 0 && lines[first].includes('Synthetic task'));
const at = Ed.lineStartB(b, first);
await time('j', () => { b.pt = at; }, 'j', () => Ed.lineNoB(b, b.pt) === first + 1);
let text = '';
await time('g', () => { b.pt = at; tasks[0].revision++; tasks[0].title = `Synthetic task 0 r${tasks[0].revision}`; text = b.text; },
  'g', () => b.text !== text && !b.text.includes('Refreshing') && Ed.lineNoB(b, b.pt) === first);
process.exit(0);
