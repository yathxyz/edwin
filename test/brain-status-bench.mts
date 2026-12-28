import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { installProgram, Transport } from './fake-brain.mts';
import type { HeadlessEdwin } from './headless.mts';

// Keys on the second-brain dashboard (*second-brain status*, M-x second-brain-status) over ROWS synthetic tasks, from an in-process
// stand-in for second-brain: open, from M-x to the last row drawn; j between two task rows; and g
// where one task changed, which reads every section again and installs it (the dashboard has no
// refresh of one section). Each sample is key to idle,
// including a render; a read is not idle work, so g waits for its text. ROWS tasks are on today's agenda (overdue),
// with 20 done tasks and 20 notes; at 2000 rows the agenda section alone has 2000 rows. Usage: node test/brain-status-bench.mts direct|gen [ROWS]
const mode = process.argv[2], rows = Number(process.argv[3] || 200);
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const edwin = await startEdwin({ mode, workers: false }), { Ed, E, L } = edwin;
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
const states = ['next', 'todo', 'waiting'];
const brain = Object.assign(new Transport(), { program: undefined }), ids: string[] = [];
const task = (i: number, state: string) => brain.add({ title: `Synthetic task ${i}`, tags: i % 3 ? ['issue', 'x'] : ['issue'], state, due: '2026-01-02',
  ...(state === 'done' ? { resolved: '2026-01-03T10:00:00Z' } : {}) });
for (let i = 0; i < rows; i++) ids.push(await task(i, states[i % states.length]));
for (let i = 0; i < 20; i++) { await task(rows + i, 'done'); await brain.add({ title: `Synthetic note ${i}`, tags: ['note'] }); }
installProgram(edwin, brain);
{ // The dashboard's host is loaded by the desktop program only.
  const { coreSource } = await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
  const { text, filename } = coreSource('brain-status');
  (await import('node:vm')).runInThisContext(text, { filename });
}
const settle = async (pred: () => boolean) => { for (let i = 0; !pred(); i++) { assert.ok(i < 100000, `the dashboard answers: ${Ed.getBuffer("*Messages*").text.slice(-300)} sel=${E.sel?.buffer.name}`); await new Promise(r => setImmediate(r)); } };
const NAME = '*second-brain status*', shown = () => { const d = Ed.getBuffer(NAME); return !!d?.text.includes(`Synthetic task ${rows - 1}`) && !d.text.includes('Refreshing'); };
const sleepless = async () => { await Ed.whenIdle(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); await Ed.whenIdle(); };
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
/* KEYS, or ACT when given, timed from the key to idle and CHECK. */
async function time(name: string, setup: () => void | Promise<void>, keys: string, check: () => boolean, act?: () => unknown) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    await setup(); Ed.render(); await Ed.whenIdle();
    const t0 = performance.now();
    if (act) await act(); else for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true);
    await Ed.whenIdle(); await settle(check); Ed.render();
    const dt = performance.now() - t0;
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\tstatus\t${rows}\t${name}\t${samples(out)}`);
}
await time('open', () => { const d = Ed.getBuffer(NAME); if (d) L.call('kill-buffer', [d]); Ed.deleteOtherWindows(); }, '', shown,
  () => { void Ed.callInteractively(L.intern('second-brain-status')); });
const b = Ed.getBuffer(NAME);
Ed.selectWindow(Ed.windowFor(b)); E.current = b;
const lines: string[] = b.text.split('\n'), first = lines.findIndex(l => l.includes('Synthetic task')) + 1, name = Number(/Synthetic task (\d+)/.exec(lines[first - 1])![1]);
assert.ok(first > 0 && lines[first].includes('Synthetic task'));
const at = Ed.lineStartB(b, first);
await time('j', () => { b.pt = at; }, 'j', () => Ed.lineNoB(b, b.pt) === first + 1);
let text = '', moved = 0;
await time('g', async () => { b.pt = at; await brain.set(ids[name], { title: `Synthetic task ${name} r${++moved}` }); text = b.text; },
  'g', () => b.text !== text && !b.text.includes('Refreshing') && Ed.lineNoB(b, b.pt) === first);
// b, from the key to the document in its window; one key typed in it; and C-x C-s, from the key to saved.
let was = 0;
const press = async (keys: string) => { for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true); await sleepless(); };
const toDashboard = () => { Ed.deleteOtherWindows(); Ed.setWindowBuffer(b); Ed.selectWindow(Ed.windowFor(b)); E.current = b; b.pt = at; };
const body = () => E.buffers.find((x: { brainNote?: { id: string } }) => x.brainNote?.id === ids[name]);
await time('b open', () => { const d = body(); if (d) { Ed.markSaved(d); L.call('kill-buffer', [d]); } toDashboard(); }, 'b', () => E.sel?.buffer === body());
const d = body();
await press('i');
await time('type', () => { Ed.selectWindow(Ed.windowFor(d)); was = d.text.length; }, 'x', () => d.text.length === was + 1);
await press('<escape>');
await time('save', () => { Ed.selectWindow(Ed.windowFor(d)); E.current = d; d.pt = d.text.length; Ed.insertText(d, 'y'); }, 'C-x C-s', () => !d.saving && !Ed.lifecycleDirty(d));
// a and n, from the key to the task or note added: the title typed and RET, then the save its draft asks for, if one is shown.
const added = () => brain.writes.length > was && !E.mini && !E.buffers.some((x: { saving?: boolean }) => x.saving);
const add = async (key: string, what: string, save: string) => {
  await press(key); for (const c of what) Ed.feedKey(c === ' ' ? 'SPC' : c, true); await press('RET');
  if (E.sel?.buffer !== b && !E.mini) await press(save);
};
let k = 0;
await time('a', () => { was = brain.writes.length; toDashboard(); }, '', added, () => add('a', `Bench task ${k++}`, 'C-c C-c'));
await time('n', () => { was = brain.writes.length; for (const x of E.buffers.filter((x: { brainNote?: { id: string | null } }) => x.brainNote?.id)) L.call('kill-buffer', [x]); toDashboard(); },
  '', added, () => add('n', `Bench note ${k++}`, 'C-x C-s'));
process.exit(0);
