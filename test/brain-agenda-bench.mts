import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

// Keys on an agenda of ROWS synthetic open tasks, from an in-process stand-in for edwind's Brain commands (no
// sockets, no Brain): j between two task rows, and r asking again for a list where one task's revision moved,
// which lays the view out and installs it again. Each sample is key to idle, including a render.
// Usage: node test/brain-agenda-bench.mts direct|gen [ROWS]
const mode = process.argv[2], rows = Number(process.argv[3] || 200);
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
  return { error: { condition: 'brain-unavailable', report: `not in the bench: ${cmd}` } };
};
await Ed.callWithEditorIO(L.intern('brain-agenda'), ['t']);
await Ed.whenIdle();
const b = Ed.getBuffer('*Agenda*');
assert.ok(b && Ed.windowFor(b), 'the agenda is shown');
Ed.selectWindow(Ed.windowFor(b)); E.current = b;
assert.equal(b.text.split('\n').length, rows + states.length + 2);
const first = Ed.lineStartB(b, 3);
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
  console.log(`${mode}\t${rows}\t${name}\t${samples(out)}`);
}
await time('j', () => { b.pt = first; }, 'j', () => assert.equal(Ed.lineNoB(b, b.pt), 4));
let text = '';
await time('r', () => { b.pt = first; tasks[0].revision++; tasks[0].title = `Synthetic task 0 r${tasks[0].revision}`; text = b.text; },
  'r', () => { assert.notEqual(b.text, text); assert.equal(Ed.lineNoB(b, b.pt), 3); });
process.exit(0);
