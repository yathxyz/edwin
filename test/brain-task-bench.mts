import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

// Keys on the task draft (*Task*), from an in-process stand-in for edwind's Brain commands (no sockets, no
// Brain), over an agenda of 200 synthetic open tasks: RET opening a task's draft, a opening a new one, j moving
// between its fields and a character typed in Insert state. Each sample is key to idle, including a render.
// Usage: node test/brain-task-bench.mts direct|gen
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
const tasks = Array.from({ length: 200 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, kind: 'task', title: `Synthetic task ${i}`, tags: ['x', 'y'],
  trust: 'owner', revision: 1, number: i + 1, body: 'Its text.\n\nMore of it.\n',
  props: { state: 'todo', priority: 'B', due: '2026-11-12', scheduled: '2026-11-11T10:00', waiting_on: 'someone' },
}));
const sync = Ed.sync;
sync.started = true;
sync.call = async ({ cmd, args }: { cmd: string; args: unknown[] }) => {
  if (cmd === 'brain-tasks') { const { limit, offset } = args[0] as { limit: number; offset: number }; return { value: { tasks: tasks.slice(offset, offset + limit) } }; }
  if (cmd === 'brain-tasks-follow') return { value: true };
  return { error: { condition: 'brain-unavailable', report: `not in the bench: ${cmd}` } };
};
await Ed.callWithEditorIO(L.intern('brain-agenda'), ['t']);
await Ed.whenIdle(); Ed.render();
const agenda = Ed.getBuffer('*Agenda*'), shown = Ed.windowFor(agenda);
assert.ok(shown, 'the agenda is shown');
const first = Ed.lineStartB(agenda, agenda.text.split('\n').findIndex((l: string) => l.startsWith('  task:')) + 1);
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
