import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

// Keys on a synthetic transcript of SPANS structural spans: TAB on a tool in the middle, ] ] and [ [ between the
// only two prompts (first and last span, so each crosses the whole list), and open/close all. Each sample is
// key to idle, including a render. Usage: node test/agent-transcript-bench.mts direct|gen [SPANS]
const mode = process.argv[2], spans = Number(process.argv[3] || 32768);
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, L } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
Ed.installAgentSessions(true);
const b = Ed.getBufferCreate('*Agent: bench*'); Ed.setWindowBuffer(b); E.current = b;
let text = '';
const list = [];
for (let i = 0; i < spans; i++) {
  const kind = i === 0 || i === spans - 1 ? 'prompt' : i % 2 ? 'tool' : 'message', start = text.length;
  const header = `### ${kind} ${i}\n`, body = kind === 'tool' ? 'output line\nmore output\n' : 'text\n';
  text += header + body + '\n';
  const span: Record<string, unknown> = { id: `1:${kind}:${i + 1}`, seq: i + 1, kind, start, end: text.length };
  if (kind === 'tool') Object.assign(span, { foldStart: start + header.length - 1, foldEnd: start + header.length + body.length - 1, folded: true, locations: [], diffs: [] });
  if (kind === 'prompt') span.hasBlocks = true;
  list.push(span);
}
b.text = text;
await L.call('agent-transcript-mode', []);
Ed.agentTranscript.install(b, { sid: 'bench', epoch: 1, head: spans, spans: list }, b.ver);
await Ed.whenIdle();
const tool = list[(spans >> 1) | 1] as { start: number }, first = list[0] as { start: number }, last = list[spans - 1] as { start: number };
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
  console.log(`${mode}\t${spans}\t${name}\t${samples(out)}`);
}
const folds = b.folds.length;
await time('TAB', () => { b.pt = tool.start; }, 'TAB', () => assert.ok(Math.abs(b.folds.length - folds) <= 1));
await time('] ]', () => { b.pt = first.start; }, '] ]', () => assert.equal(b.pt, last.start));
await time('[ [', () => { b.pt = last.start; }, '[ [', () => assert.equal(b.pt, first.start));
await time('open all', () => { b.pt = first.start; }, '<cmd:agent-session-open-folds>', () => assert.equal(b.folds.length, 0));
await time('close all', () => { b.pt = first.start; }, '<cmd:agent-session-close-folds>', () => assert.equal(b.folds.length, folds));
process.exit(0);
