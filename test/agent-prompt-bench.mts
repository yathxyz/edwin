import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

// A draft for one synthetic session, with the in-process owners and the mock hub answering at once on loopback:
// open it (agent-prompt-open with one draft), type a key in it, preview (C-c C-p) and send (C-c C-c from the device,
// through the hub's reply; then, reached otherwise, the fresh y it asks). Each sample is key to idle, including a render. Usage: node test/agent-prompt-bench.mts direct|gen
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT, at = (file: string) => (root ? pathToFileURL(`${root}/${file}`).href : `../${file}`);
const { FakeAgentHub }: typeof import('./fake-agent-hub.mts') = await import(at('test/fake-agent-hub.mts'));
const { promptFrame }: typeof import('./agent-prompt-fixture.mts') = await import(at('test/agent-prompt-fixture.mts'));
const fake = await new FakeAgentHub().start(); fake.promptDelivery = true;
const alpha = { sid: 'alpha', epoch: fake.add('alpha').createdAt as number };
const f = await promptFrame(mode, fake), { Ed, E } = f;
await Ed.agentSessions.open('alpha'); await f.settle();
const id = await f.call('agent-prompt-create', [{ ...alpha, text: 'bench prompt\n' }]) as string;
const elsewhere = Ed.getBufferCreate('*elsewhere*');
const draft = () => E.buffers.find((b: { id: unknown }) => b.id === id);
const show = (b: unknown) => { Ed.setWindowBuffer(b); E.current = b; };
const prompt = () => (E.frame ?? E.implicit).prompt ?? '';
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
async function time(name: string, setup: () => Promise<void> | void, keys: string, check: () => void, keyboard = true, done = () => true) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    await setup(); Ed.render(); await f.settle();
    const t0 = performance.now();
    for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true, undefined, keyboard);
    await Ed.whenIdle();
    while (!done()) { await new Promise(r => setImmediate(r)); await Ed.whenIdle(); }
    Ed.render();
    const dt = performance.now() - t0;
    await f.settle(); check();
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\t${name}\t${samples(out)}`);
}
await time('open', () => show(elsewhere), '<cmd:agent-prompt-open>', () => assert.equal(E.current, draft()));
let length = 0;
await time('type', () => { show(draft()); length = draft().text.length; }, 'x', () => assert.equal(draft().text.length, length + 1));
await time('preview', () => show(draft()), 'C-c C-p', () => assert.ok(Ed.getBuffer('*Agent Prompt Preview*')));
// An acknowledged destination is never sent again, so each sample sends to a new session.
let posts = 0, n = 0;
const sent = () => fake.calls.filter(c => c.method === 'POST' && c.path.endsWith('/prompt')).length;
const ready = async () => {
  const sid = `send-${++n}`;
  await f.call('agent-prompt-targets', [id, [{ sid, epoch: fake.add(sid).createdAt }]]);
  show(elsewhere); Ed.feedKey('<cmd:agent-prompt-open>', true); await f.settle();
  posts = sent();
};
await time('send key', ready, 'C-c C-c', () => { assert.equal(sent(), posts + 1); assert.doesNotMatch(prompt(), /y or n/); },
  true, () => sent() === posts + 1 && !E.running);
await time('confirm y', async () => {
  await ready(); Ed.feedKey('C-c C-c', true); await Ed.whenIdle();
  assert.match(prompt(), /y or n/);
}, 'y', () => assert.equal(sent(), posts + 1), true, () => sent() === posts + 1 && !E.running);
await f.stop(); await fake.stop();
process.exit(0);
