import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { installProgram, Transport } from './fake-brain.mts';
import type { HeadlessEdwin } from './headless.mts';

// Keys on the task draft (*Task*), from the stand-in for second-brain in this process (no sockets), over an agenda of 200 synthetic open tasks: RET opening a task's draft, a opening a new one, j moving
// between its fields and a character typed in Insert state. Each sample is key to idle, including a render.
// Usage: node test/brain-task-bench.mts direct|gen
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const edwin = await startEdwin({ mode, workers: false }), { Ed, E, L } = edwin;
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
const brain = Object.assign(new Transport(), { program: undefined });
for (let i = 0; i < 200; i++) await brain.add({ title: `Synthetic task ${i}`, tags: ['issue', 'x', 'y'], text: 'Its text.\n\nMore of it.\n',
  state: 'todo', priority: 'B', due: '2026-11-12', scheduled: '2026-11-11T10:00', waiting_on: 'someone' });
installProgram(edwin, brain);
await Ed.callWithEditorIO(L.intern('second-brain-agenda'), ['t']);
await Ed.whenIdle(); Ed.render();
const agenda = Ed.getBuffer('*Agenda*'), shown = Ed.windowFor(agenda);
assert.ok(shown, 'the agenda is shown');
const first = Ed.lineStartB(agenda, agenda.agenda.lines.findIndex((l: { row?: unknown }) => l.row) + 1);
/* Drop a draft left by a sample, and select the agenda on its first task. */
function reset() {
  const d = Ed.getBuffer('*Task*');
  if (d) { Ed.markSaved(d); L.call('kill-buffer', [d]); }
  Ed.deleteOtherWindows(); Ed.setWindowBuffer(agenda, E.sel); Ed.selectWindow(E.sel); E.current = agenda; agenda.pt = first;
}
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
async function time(name: string, setup: () => void | Promise<void>, keys: string, check: () => void) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    await setup(); Ed.render(); await Ed.whenIdle();
    const t0 = performance.now();
    for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true);
    await Ed.whenIdle(); Ed.render();
    const dt = performance.now() - t0;
    check();
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\tdraft\t${name}\t${samples(out)}`);
}
const draft = () => Ed.getBuffer('*Task*');
await time('open', reset, 'RET', () => assert.ok(draft() && E.current === draft()));
await time('new', reset, 'a', () => assert.ok(draft() && E.current === draft()));
reset(); Ed.feedKey('RET', true); await Ed.whenIdle();
const d = draft();
assert.ok(d && E.current === d);
await time('j', () => { d.pt = Ed.lineStartB(d, 2); }, 'j', () => assert.equal(Ed.lineNoB(d, d.pt), 3));
let before = '';
await time('type', async () => {
  if (E.evil && (globalThis as any).EvilCore.stateOf(d) !== 'insert') { d.pt = Ed.lineStartB(d, 2) + 7; Ed.feedKey('i', true); await Ed.whenIdle(); } // any: EvilCore is outside this program's types
  before = d.text;
}, 'x', () => assert.equal(d.text.length, before.length + 1));
process.exit(0);
