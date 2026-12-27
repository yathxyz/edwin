import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

// Steering keys over the in-process owners, with the mock hub answering at once on loopback. Each sample is from the
// device key to idle, including a render and the hub's reply: in a transcript c (cancel), m and RET on a mode,
// o and RET on a value, P and RET on a quick prompt; in the session list c on a row, D and the answer that removes.
// Usage: node test/agent-steering-bench.mts direct|gen
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT, at = (file: string) => (root ? pathToFileURL(`${root}/${file}`).href : `../${file}`);
const { FakeAgentHub }: typeof import('./fake-agent-hub.mts') = await import(at('test/fake-agent-hub.mts'));
const { promptFrame }: typeof import('./agent-prompt-fixture.mts') = await import(at('test/agent-prompt-fixture.mts'));
const fake = await new FakeAgentHub().start(); fake.promptDelivery = true;
const controls = { seq: 1, e: 'session', modes: { availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Automatic' }] },
  configOptions: [{ id: 'model', name: 'Model', currentValue: 'small', options: [{ value: 'small' }, { value: 'large' }] }] };
fake.add('alpha', [controls]);
const f = await promptFrame(mode, fake), { Ed, E } = f;
const transcript = await Ed.agentSessions.open('alpha'); await f.settle();
const show = (b: unknown) => { Ed.setWindowBuffer(b); E.current = b; };
const frame = () => E.frame ?? E.implicit;
const forwarded = (action: string) => fake.forwarded.filter(a => a.action === action).length;
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
const idle = async (done: () => boolean) => {
  await Ed.whenIdle();
  for (const start = performance.now(); !done();) {
    if (performance.now() - start > 10000) throw new Error(`no result; echo ${E.echo}`);
    await new Promise(r => setImmediate(r)); await Ed.whenIdle();
  }
  Ed.render();
};
/* SETUP prepares each sample; then KEY is pressed on the device and timed until DONE. */
async function time(name: string, setup: () => Promise<void> | void, key: string | (() => void), done: () => boolean) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    for (let k = 0; k < 4 && (E.mini || /y or n/.test(frame().prompt ?? '')); k++) { Ed.feedKey('C-g', true); await f.settle(); }
    await setup(); Ed.render(); await f.settle();
    const t0 = performance.now();
    if (typeof key === 'string') Ed.feedKey(key, true, undefined, true); else key();
    await idle(done);
    const dt = performance.now() - t0;
    await f.settle();
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\t${name}\t${samples(out)}`);
}
const until = async (p: () => boolean) => { for (let i = 0; i < 2000 && !p(); i++) { await f.settle(); await new Promise(r => setTimeout(r, 1)); } assert.ok(p()); };
// A minibuffer answer typed on the device: TEXT, then RET is the timed key.
const answer = (text: string) => () => { E.minibuf.text = text; E.minibuf.pt = text.length; Ed.feedKey('RET', true, undefined, true); };
let mark = 0;
await time('transcript c', () => { show(transcript); mark = forwarded('cancel'); }, 'c', () => forwarded('cancel') === mark + 1 && !E.running);
await time('transcript m', () => { show(transcript); }, 'm', () => !!E.mini);
await time('mode RET', async () => { show(transcript); mark = forwarded('mode'); Ed.feedKey('m', true, undefined, true); await until(() => !!E.mini); },
  answer('auto: Automatic'), () => forwarded('mode') === mark + 1 && !E.running);
await time('config RET', async () => {
  show(transcript); mark = forwarded('config'); Ed.feedKey('o', true, undefined, true); await until(() => !!E.mini);
  if (/Option/.test(E.mini.prompt)) { answer('model: Model')(); await until(() => /Model/.test(E.mini?.prompt ?? '')); }
}, answer('large'), () => forwarded('config') === mark + 1 && !E.running);
await time('transcript P', () => { show(transcript); }, 'P', () => !!E.mini);
await time('quick RET', async () => { show(transcript); mark = forwarded('prompt'); Ed.feedKey('P', true, undefined, true); await until(() => !!E.mini); },
  answer('bench quick prompt'), () => forwarded('prompt') === mark + 1 && !E.running);
// The session list, point on the row of a new session each time.
let n = 0;
const onRow = async () => {
  const sid = `row-${++n}`; Object.assign(fake.add(sid), { state: 'running' }).acp.title = sid;
  Ed.feedKey('<cmd:agent-sessions>', true); await f.settle();
  const list = E.current, line = list.text.split('\n').findIndex((l: string) => l.includes(` ${sid} `));
  assert.ok(line >= 0); list.pt = Ed.lineStartB(list, line + 1);
};
await time('list c', async () => { await onRow(); mark = forwarded('cancel'); }, 'c', () => forwarded('cancel') === mark + 1 && !E.running);
await time('list remove', async () => { await onRow(); }, '<cmd:agent-session-remove>', () => !!E.mini || /y or n/.test(frame().prompt ?? ''));
await time('remove answer', async () => {
  await onRow(); mark = forwarded('remove'); Ed.feedKey('<cmd:agent-session-remove>', true, undefined, true);
  await until(() => !!E.mini || /y or n/.test(frame().prompt ?? ''));
}, () => (E.mini ? answer('yes')() : Ed.feedKey('y', true, undefined, true)), () => forwarded('remove') === mark + 1 && !E.running);
await f.stop(); await fake.stop();
process.exit(0);
