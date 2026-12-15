// The node picker on the native Brain CLI route, with a synthetic brain program and records; no external
// profile or service. Late replies after a newer question, C-g or a closed card neither show nor open anything.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as ioTurn } from 'node:timers/promises';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { L, E, Ed, host } = await startEdwin({ workers: false, mode });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const node = (n: number, kind: string, title: string) =>
  ({ id: id(n), kind, title, body: null, props: {}, tags: ['home'], trust: 'owner', revision: 1, identifiers: [], links: [] });
const NODES = [node(1, 'task', 'Water the plants'), node(2, 'reference', 'Watering schedule'), node(3, 'memory', 'Wattle tree')];
// A held note no search lists; it is opened by its id.
const HELD = { ...node(4, 'note', 'Held on the CLI'), body: 'Held text\n' };
const row = (n: typeof NODES[number]) => ({ id: n.id, kind: n.kind, title: n.title, alias: null, tags: n.tags, path: null });
interface Hold { q: string; arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; stopped: boolean }
let hold: Hold | null = null;
// The Node host has no subprocess primitive. Stand in only for that primitive: the editor still builds the argv,
// parses the reply and owns the cancellation.
Object.assign(host, { runProgram: true });
/* Every held-note edit the synthetic brain was asked for. With loseEdit set, the next one is committed and then
   times out, so its answer never arrives. */
const edits: { ref: string; revision: number; body: string }[] = [];
let loseEdit = false;
L.D('%brain-spawn', 'PROGRAM ARGS INPUT TIMEOUT OUTPUT CANCEL', 'Synthetic Brain CLI.', async ([, args, input, , , cancel]: unknown[]) => {
  const argv = (L.arr(args) as unknown[]).map(String), q = argv[argv.length - 1];
  if (argv.includes('edit')) {
    const n = HELD, revision = Number(argv.find(a => a.startsWith('--expect-revision='))!.split('=')[1]);
    edits.push({ ref: q, revision, body: String(input) });
    if (revision !== n.revision) return [L.intern('exited'), 1, '', `stale revision: current revision is ${n.revision}`, '', false];
    Object.assign(n, { body: String(input), revision: n.revision + 1 });
    if (loseEdit) { loseEdit = false; return [L.intern('timeout'), false, '', '', '', false]; }
    return [L.intern('exited'), 0, JSON.stringify(n), '', '', false];
  }
  let reply: unknown = argv.includes('recent') ? { results: NODES.map(row) }
    : argv.includes('search') ? { results: NODES.filter(n => n.title.toLowerCase().includes(q.toLowerCase())).map(row) }
      : argv.includes('show') ? [...NODES, HELD].find(n => n.id === q) : null;
  if (hold && argv.includes('search') && q === hold.q) {
    const h = hold; hold = null;
    if (cancel !== false) L.apply(cancel, [() => { h.stopped = true; return false; }]);
    h.arrived.resolve(); await h.release.promise;
    reply = { results: [{ ...row(NODES[2]), id: id(9), title: 'Stale answer' }] };
  }
  return reply ? [L.intern('exited'), 0, JSON.stringify(reply), '', '', false] : [L.intern('exited'), 1, '', 'no such node', '', false];
});
L.set('brain-program', 'synthetic-brain');

function holdSearch(t: TestContext, q: string) {
  const h: Hold = { q, arrived: Promise.withResolvers(), release: Promise.withResolvers(), stopped: false };
  hold = h;
  t.after(() => { h.release.resolve(); hold = null; });
  return h;
}
const candidates = (): string[] => Ed.miniCandidates();
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(pred: () => unknown, what: string) {
  for (let i = 0; !pred(); i++) { if (i > 500) throw new Error(`timeout waiting for ${what}`); await sleep(10); }
}
// The headless host never reports idle while a CLI picker is open (as before this change), so wait by time.
const settle = async () => { await ioTurn(); await sleep(200); };
const press = async (ks: string[]) => { for (const k of ks) Ed.feedKey(k); await sleep(20); };
async function pick() {
  // From the command loop, which owns the keys: a read from outside it is refused.
  Ed.deferCommand(() => Ed.callInteractively(L.intern('brain-node-find')));
  await until(() => E.mini && candidates().length === 3, 'the recent nodes');
}
const scratch = () => { if (E.mini) Ed.feedKey('C-g'); const b = Ed.getBufferCreate('*scratch*'); Ed.setWindowBuffer(b); return b; };
const records = () => E.buffers.filter((b: { name: string }) => b.name.startsWith('*brain: '));

test('a CLI search overtaken by newer typing is stopped and never shown', async t => {
  scratch();
  const h = holdSearch(t, 'wat');
  await pick();
  await press([...'wat']);
  await h.arrived.promise;
  await press([...'er']);
  await until(() => candidates().includes('Watering schedule'), 'the answer for "water"');
  const shown = candidates();
  assert.equal(h.stopped, true, 'the older brain process is stopped');
  h.release.resolve(); await settle();
  assert.deepEqual(candidates(), shown, 'the older answer is not shown');
  assert.ok(!candidates().includes('Stale answer'));
  await press(['C-g']);
});

test('RET after newer typing on the CLI opens what was typed, never the first row of an older answer', async t => {
  scratch();
  const h = holdSearch(t, 'wat');
  await pick();
  await press([...'wat']);
  await h.arrived.promise;
  for (const k of [...'er', 'RET']) Ed.feedKey(k);
  await until(() => E.current.name === '*brain: Water the plants*', 'the record for "water"');
  const opened = E.current, before = records().length;
  h.release.resolve(); await settle();
  assert.equal(E.current, opened); assert.equal(records().length, before);
  assert.ok(!E.buffers.some((b: { name: string }) => b.name === '*brain: Stale answer*'), 'the older answer opens nothing');
});

test('a CLI lookup after RET that answers after C-g opens nothing', async t => {
  const origin = scratch(), before = records().length;
  const h = holdSearch(t, 'plants');
  await pick();
  for (const k of [...'plants', 'RET']) Ed.feedKey(k);
  await h.arrived.promise;
  Ed.feedKey('C-g');
  await ioTurn();
  assert.equal(h.stopped, true, 'C-g stops the brain process');
  h.release.resolve(); await settle();
  assert.equal(E.current, origin); assert.equal(E.mini, null);
  assert.equal(records().length, before, 'no record is opened');
});

test('closing a frame ends its Brain session: the host fails its pending read and stops the process', async t => {
  scratch();
  const card = Ed.makeFrame(null, { buffer: Ed.getBufferCreate('*scratch*'), kind: 'card', backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => { if (E.frames.includes(card)) card.destroy(); });
  const h = holdSearch(t, 'plants');
  L.set('brain-test-card', card);
  L.evalText(`(define brain-test-future (brain-query (brain-attach brain-test-card) (vector 'titles "plants" #f 5)))`);
  await h.arrived.promise;
  card.destroy();
  await ioTurn();
  assert.equal(h.stopped, true, 'the brain process is stopped when the frame goes');
  assert.equal(L.evalText('(future-failed? brain-test-future)'), true, 'the pending read is failed, not left waiting');
});

test('a card closed during a CLI lookup leaves the other card alone, and the next lookup opens its node', async t => {
  const origin = scratch(), before = records().length;
  const card = (b: unknown) => Ed.makeFrame(null, { buffer: b, kind: 'card', backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const other = Ed.getBufferCreate('*other card*'), closing = card(origin), open = card(other);
  t.after(() => { for (const f of [closing, open]) if (E.frames.includes(f)) f.destroy(); });
  Ed.selectFrame(closing);
  const h = holdSearch(t, 'plants');
  await pick();
  for (const k of [...'plants', 'RET']) Ed.feedKey(k);
  await h.arrived.promise;
  closing.destroy();
  h.release.resolve(); await settle();
  assert.deepEqual(E.frames, [open]); assert.equal(open.sel.buffer, other, 'the open card keeps its buffer');
  assert.equal(records().length, before, 'no record is opened');
  Ed.selectFrame(open);
  await pick();
  await press([...'plants']);
  await until(() => candidates().length === 1, 'the answer for "plants"');
  await press(['RET']);
  await until(() => E.current.name === '*brain: Water the plants*', 'the record in the open card');
  assert.equal(open.sel.buffer, E.current);
});

test('a held-note edit lost after the CLI committed it is confirmed by the next save, not sent again', async () => {
  scratch();
  await L.call('brain-node-find', [id(4)]);
  const b = E.current, held = HELD;
  assert.equal(b.brainNote.id, id(4)); assert.equal(b.text, 'Held text\n');
  Ed.insertText(b, 'Sent. ');
  loseEdit = true;
  await Ed.runCommand(L.intern('save-buffer')).catch(() => {}); await settle();
  assert.match(Ed.getBuffer('*Messages*').text, /Brain command timed out\. — the note may have been saved/);
  assert.equal(edits.length, 1); assert.equal(held.revision, 2); assert.equal(b.brainNote.revision, 1); assert.equal(b.modified, true);
  await Ed.runCommand(L.intern('save-buffer')).catch(() => {}); await settle();
  assert.match(Ed.getBuffer('*Messages*').text, /Brain had saved this note: Held on the CLI/);
  assert.equal(edits.length, 1, 'the lost edit is not sent again');
  assert.equal(b.brainNote.revision, 2); assert.equal(b.modified, false);
  Ed.insertText(b, 'More. ');
  await Ed.runCommand(L.intern('save-buffer')).catch(() => {}); await settle();
  assert.deepEqual(edits[1], { ref: id(4), revision: 2, body: 'Sent. More. Held text\n' });
  assert.equal(b.modified, false); assert.equal(held.revision, 3);
});
