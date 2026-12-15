import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

// The keys of the plain chat and browser gptel commands, with the fake model and the fake chat owner answering at
// once: C-c c (gptel), C-c i (gptel-send, to its review), yes RET at the review (to the answer and the next prompt),
// SPC g L (gptel-menu), and ai-chat-open to its picker and from RET there to the view. Each sample is key to idle,
// including a render. Usage: node test/ai-commands-bench.mts direct|gen
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT, at = (file: string) => (root ? pathToFileURL(`${root}/${file}`).href : `../${file}`);
const { pageFrame, fakeChats }: typeof import('./ai-commands-fixture.mts') = await import(at('test/ai-commands-fixture.mts'));
const f = pageFrame(mode), { Ed, E, L } = f;
f.backend('bench');
const chats = fakeChats(Ed);
for (let i = 0; i < 8; i++) chats.view(`chat ${i}`);
const elsewhere = Ed.getBufferCreate('*elsewhere*');
const show = (b: unknown) => { Ed.setWindowBuffer(b); E.current = b; };
const samples = (xs: number[]) => { xs.sort((x, y) => x - y); return `${xs[xs.length >> 1].toFixed(2)} / ${xs[Math.floor(xs.length * 0.95)].toFixed(2)}`; };
async function time(name: string, setup: () => Promise<void> | void, keys: string, done: () => boolean) {
  const out: number[] = [];
  for (let i = -5; i < 40; i++) {
    await setup(); Ed.render(); await f.settle();
    const t0 = performance.now();
    for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k, true, undefined, true);
    await Ed.whenIdle();
    while (!done()) { await new Promise(r => setImmediate(r)); await Ed.whenIdle(); }
    Ed.render();
    const dt = performance.now() - t0;
    if (i >= 0) out.push(dt);
  }
  console.log(`${mode}\t${name}\t${samples(out)}`);
}
const quit = async () => { while (E.mini) { Ed.feedKey('C-g', true); await f.settle(); } };
const chat = () => Ed.getBuffer('*gptel*');
await time('gptel', async () => { await quit(); show(elsewhere); }, 'C-c c', () => E.current === chat());
const ready = async () => {
  await quit(); show(chat()); chat().text = '## You\n\nbench prompt'; chat().pt = chat().text.length;
  if (L.evalText('evil-state')?.name !== 'insert') L.evalText('(evil-insert-state)');
};
const reviewing = () => /Send the reviewed request\?/.test(String(E.mini?.prompt ?? ''));
await time('send', ready, 'C-c i', reviewing);
const sent = () => f.posts.length;
let posts = 0;
await time('review yes', async () => {
  await ready(); Ed.feedKey('C-c i', true, undefined, true); await f.until(reviewing, 'the review');
  Ed.feedKey('y', true); Ed.feedKey('e', true); Ed.feedKey('s', true); await f.settle(); posts = sent();
}, 'RET', () => sent() === posts + 1 && chat().text.endsWith('## You\n\n'));
await time('menu', async () => { await quit(); show(elsewhere); L.evalText('(evil-normal-state)'); }, 'SPC g L', () => /gptel \[/.test(String(E.mini?.prompt ?? '')));
await time('ai-chat-open', async () => { await quit(); show(elsewhere); }, '<cmd:ai-chat-open>', () => /AI chat: /.test(String(E.mini?.prompt ?? '')));
await time('ai-chat-open RET', async () => {
  await quit(); show(elsewhere); Ed.feedKey('<cmd:ai-chat-open>', true); await f.until(() => E.mini, 'the picker');
  for (const ch of '*AI Chat 3: chat 2*') Ed.feedKey(ch === ' ' ? 'SPC' : ch, true);
  await f.settle();
}, 'RET', () => E.current.name === '*AI Chat 3: chat 2*');
process.exit(0);
