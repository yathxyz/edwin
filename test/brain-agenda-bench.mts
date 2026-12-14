import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

// Keys on an agenda of ROWS synthetic open tasks, from an in-process stand-in for edwind's Brain commands (no
// sockets, no Brain): j between two task rows, and r asking again for a list where one task's revision moved,
// which lays the view out and installs it again; r all, the same where every task changed, which lays out
// every line as the first draw does; and open, the first draw itself, once. Each sample is key to idle,
// including a render.
// VIEW is list (all open tasks, by state) or week (the agenda: a tenth overdue, most dated over the week, the
// rest next). Usage: node test/brain-agenda-bench.mts direct|gen [ROWS] [list|week]
const mode = process.argv[2], rows = Number(process.argv[3] || 200), view = process.argv[4] || 'list';
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
const states = ['next', 'todo', 'waiting', 'hold', 'someday'];
const tasks = Array.from({ length: rows }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'task', title: `Synthetic task ${i}`, tags: i % 3 ? ['x'] : [],
  trust: 'owner', revision: 1, number: i + 1, props: { state: states[i % states.length], ...(i % 4 ? {} : { due: '2026-11-12' }) },
}));
const sync = Ed.sync;
sync.started = true;
sync.call = async ({ cmd, args }: { cmd: string; args: unknown[] }) => {
  if (cmd === 'brain-tasks') { const { limit, offset } = args[0] as { limit: number; offset: number }; return { value: { tasks: tasks.slice(offset, offset + limit) } }; }
  if (cmd === 'brain-tasks-follow') return { value: true };
  if (cmd === 'brain-agenda') {
    const { from } = args[0] as { from: string }, day = (k: number) => new Date(Date.parse(from) + k * 86400000).toISOString().slice(0, 10);
    const tenth = Math.floor(rows / 10), dated = tasks.slice(tenth, rows - tenth);
    return { value: {
      overdue: tasks.slice(0, tenth).map(t => ({ ...t, why: 'due', day: day(-3) })),
      dated: Array.from({ length: 7 }, (_, k) => ({ date: day(k), tasks: dated.filter((_, i) => i % 7 === k).map(t => ({ ...t, why: 'scheduled' })) })),
      next: tasks.slice(rows - tenth) } };
  }
  return { error: { condition: 'brain-unavailable', report: `not in the bench: ${cmd}` } };
};
const t0 = performance.now();
await Ed.callWithEditorIO(L.intern('brain-agenda'), [view === 'week' ? 'a' : 't']);
await Ed.whenIdle(); Ed.render();
console.log(`${mode}\t${view}\t${rows}\topen\t${(performance.now() - t0).toFixed(2)}`);
const b = Ed.getBuffer('*Agenda*');
assert.ok(b && Ed.windowFor(b), 'the agenda is shown');
Ed.selectWindow(Ed.windowFor(b)); E.current = b;
const lines: string[] = b.text.split('\n'), task = (n: number) => lines[n]?.startsWith('  task:');
assert.equal(lines.filter((_, n) => task(n)).length, rows);
// The first task line with another after it; tasks[0] is on it, the task r changes.
const line = lines.findIndex((_, n) => task(n) && task(n + 1)) + 1, first = Ed.lineStartB(b, line);
assert.ok(lines[line - 1].includes('Synthetic task 0'));
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
async function time(name: string, setup: () => void, keys: string, check: () => void) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    setup(); Ed.render(); await Ed.whenIdle();
    const t0 = performance.now();
    for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true);
    await Ed.whenIdle(); Ed.render();
    const dt = performance.now() - t0;
    check();
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\t${view}\t${rows}\t${name}\t${samples(out)}`);
}
await time('j', () => { b.pt = first; }, 'j', () => assert.equal(Ed.lineNoB(b, b.pt), line + 1));
let text = '';
await time('r', () => { b.pt = first; tasks[0].revision++; tasks[0].title = `Synthetic task 0 r${tasks[0].revision}`; text = b.text; },
  'r', () => { assert.notEqual(b.text, text); assert.equal(Ed.lineNoB(b, b.pt), line); });
await time('r all', () => { b.pt = first; for (const t of tasks) { t.revision++; t.title = `Synthetic task ${t.number} r${t.revision}`; } text = b.text; },
  'r', () => { assert.notEqual(b.text, text); assert.equal(Ed.lineNoB(b, b.pt), line); });
process.exit(0);
