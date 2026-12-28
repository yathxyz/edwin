import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { installProgram, Transport } from './fake-brain.mts';
import type { HeadlessEdwin } from './headless.mts';

// Keys on an agenda of ROWS synthetic open tasks, from the stand-in for second-brain in this process (no
// sockets): j between two task rows, and r asking again for a list where one task changed,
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
const edwin = await startEdwin({ mode, workers: false }), { Ed, E, L } = edwin, { fake } = Object.assign(new Transport(), { program: undefined });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
const states = ['next', 'todo', 'waiting', 'hold', 'someday'];
const today = L.call('journal-day-string') as string, day = (k: number) => new Date(Date.parse(today) + k * 86400000).toISOString().slice(0, 10);
const tenth = Math.floor(rows / 10), id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const put = (method: 'body' | 'set', i: number, fields: object) => fake.request('POST', '/v1/save', method === 'body' ? { id: id(i), body: fields } : { ref: id(i), set: fields });
for (let i = 0; i < rows; i++) put('body', i, { title: `Synthetic task ${i}`, tags: i % 3 ? ['issue', 'x'] : ['issue'], state: view === 'week' && i >= rows - tenth ? 'next' : states[i % states.length],
  ...(view === 'week' ? i < tenth ? { due: day(-3) } : i < rows - tenth ? { scheduled: day(i % 7) } : {} : i % 4 ? {} : { due: '2026-11-12' }) });
installProgram(edwin, Object.assign(new Transport(), { program: undefined, fake }));
const t0 = performance.now();
await Ed.callWithEditorIO(L.intern('second-brain-agenda'), [view === 'week' ? 'a' : 't']);
await Ed.whenIdle(); Ed.render();
console.log(`${mode}\t${view}\t${rows}\topen\t${(performance.now() - t0).toFixed(2)}`);
const b = Ed.getBuffer('*Agenda*');
assert.ok(b && Ed.windowFor(b), 'the agenda is shown');
Ed.selectWindow(Ed.windowFor(b)); E.current = b;
const lines: string[] = b.text.split('\n'), task = (n: number) => !!b.agenda.lines[n]?.row;
assert.equal(lines.filter((_, n) => task(n)).length, rows);
// The first task line with another after it, the task r changes.
const line = lines.findIndex((_, n) => task(n) && task(n + 1)) + 1, first = Ed.lineStartB(b, line), changed = Number(/Synthetic task (\d+)/.exec(lines[line - 1])![1]);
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
let text = '', moved = 0;
await time('r', () => { b.pt = first; put('set', changed, { title: `Synthetic task ${changed} r${++moved}` }); text = b.text; },
  'r', () => { assert.notEqual(b.text, text); assert.equal(Ed.lineNoB(b, b.pt), line); });
await time('r all', () => { b.pt = first; moved++; for (let i = 0; i < rows; i++) put('set', i, { title: `Synthetic task ${i} r${moved}` }); text = b.text; },
  'r', () => { assert.notEqual(b.text, text); assert.equal(Ed.lineNoB(b, b.pt), line); });
process.exit(0);
