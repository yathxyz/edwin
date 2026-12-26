import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { FILES, coreSource, createHost, type Edwin } from './headless.mts';
import type { FakeSocket, Msg } from './edit-client.mts';
import type { EditOp, OTModule } from './ot-sim.mts';

const OT = createRequire(import.meta.url)('../src/ot.ts') as OTModule;
type Edit = { base: number; seq: number; ops: EditOp[]; undo: { g: string | number; of?: string | number; re?: string | number } };

type Hooks = { edit?: (m: Edit) => void; turn?: () => void };
function runtime(clock: { now(): number } = performance, hooks: Hooks = {}, patch: (text: string) => string = text => text) {
  const host = createHost({ configDir: null, workers: false });
  const timer: typeof setTimeout = setTimeout;
  const ctx = vm.createContext({
    EdHost: host, console, performance: clock, queueMicrotask, clearTimeout, TextEncoder, TextDecoder,
    setTimeout(f: () => void, ms: number) {
      return timer(() => { if (ms === 0) hooks.turn?.(); f(); }, ms);
    },
  });
  for (const name of FILES) {
    const { text, filename } = coreSource(name);
    vm.runInContext(patch(text), ctx, { filename });
  }
  return { host, ...ctx as { Ed: Edwin; L: Edwin; EdHistory: Edwin } };
}
/* A real frame runtime on a scripted socket, so peer edits and acks can be sequenced exactly. */
async function replica(t: Pick<TestContext, 'after'>, clock?: { now(): number }, patch?: (text: string) => string) {
  const hooks: Hooks = {}, { host, Ed, L, EdHistory: history } = runtime(clock, hooks, patch);
  Ed.boot({ host, served: true });
  const id = 'replica.txt';
  const edits: Edit[] = [], calls: string[] = [];
  const entries: { ops: EditOp[]; len: number }[] = [];
  let acked = 0, shadow = '';
  const deliver = (m: Msg) => socket.onmessage!({ data: JSON.stringify(m) });
  const socket: FakeSocket = {
    onopen: null, onmessage: null, onclose: null, onerror: null,
    close() { socket.onclose?.(); },
    send(raw) {
      const m = JSON.parse(raw);
      if (m.t === 'hello') queueMicrotask(() => deliver({ t: 'welcome', proto: 1, writer: 'history-writer', resume: 'private', boot: 'boot', imageEpoch: 'image', caps: {} }));
      if (m.t === 'open') queueMicrotask(() => {
        const ver = entries.length;
        deliver({ t: 'snap', rid: m.rid, buf: id, ver, text: shadow, meta: { file: id, readOnly: false, locals: {} } });
        deliver({ t: 'opened', rid: m.rid, buf: id, ver });
      });
      if (m.t === 'edit') { edits.push(m); hooks.edit?.(m); }
      if (m.t === 'call') { calls.push(m.cmd); queueMicrotask(() => deliver({ t: 'result', rid: m.rid, value: false })); }
    },
  };
  const start = Ed.sync.start({ cid: 'local', transport: () => socket });
  t.after(() => Ed.sync.shutdown());
  socket.onopen!();
  await start;
  const b = await Ed.sync.open(id);
  const root = history.current(b);

  function sequence(ops: EditOp[]) {
    entries.push({ ops, len: shadow.length });
    shadow = OT.apply(shadow, ops);
    return entries.length;
  }
  function peer(ops: EditOp[], undo?: Edit['undo']) {
    deliver({ t: 'edits', buf: id, ver: sequence(ops), ops, by: { kind: 'cli', cid: 'peer' }, undo });
  }
  function ack() {
    const edit = edits[acked++];
    assert.ok(edit, 'a client edit must be in flight');
    const later = entries.slice(edit.base);
    const op = later.length ? OT.rebase(edit.ops, later[0].len, later) : OT.fromOps(edit.ops, shadow.length);
    deliver({ t: 'ack', buf: id, seq: edit.seq, ver: sequence(OT.toOps(op, shadow)) });
    if (!b.inflight && !b.queue.length) assert.equal(b.text, shadow, 'settled frame matches the sequencer');
  }
  function append(text: string, sameGroup = false) {
    if (!sameGroup) Ed.E.cmdSeq++;
    Ed.applyOps(b, [[b.text.length, '', text]], 'local');
  }
  function advance(ver: number) {
    while (entries.length < ver) peer([]);
  }
  return { get shadow() { return shadow; }, Ed, L, b, root, history, edits, calls, hooks, socket, peer, ack, append, advance };
}

test('the first acknowledged version survives OT and rejects a partially trimmed group', async t => {
  const { Ed, b, root, history, calls, edits, peer, ack, append, advance } = await replica(t);
  append('a'); append('b', true);
  assert.equal(await history.text(b, root), '', 'pending groups are already visible to undo');
  peer([[0, '', 'r']]); ack(); ack();
  assert.equal(b.text, 'rab');
  assert.equal(edits[0].undo.g, edits[1].undo.g);
  advance(10_001);
  assert.equal(b.hist[0].ver, 2, 'the true start is exactly the retained floor');
  assert.equal(await history.text(b, root), 'r');

  advance(10_002);
  assert.equal(b.hist[0].ver, 3, 'the tail of the same group is still retained');
  await assert.rejects(history.checkout(b, root), /older than the retained replica history/);
  Ed.undoStep(b);
  assert.deepEqual(calls, ['undo'], 'plain undo hands an incomplete group to the daemon');
  assert.equal(edits.length, 2);
  assert.equal(b.text, 'rab');
});

test('checkout succeeds while a rebased normal group is still fully retained', async t => {
  const { b, root, history, peer, ack, append, advance } = await replica(t);
  append('a');
  peer([[0, '', 'r']]); ack();
  advance(10_001);
  await history.checkout(b, root);
  assert.equal(b.text, 'r');
  assert.equal(history.current(b), root);
  ack();
});

test('redo uses the inverse group’s first acknowledged version, not its optimistic base', async t => {
  const { Ed, b, history, peer, ack, append, advance } = await replica(t);
  append('x'); ack();
  const tip = history.current(b);
  Ed.undoStep(b);
  assert.equal(b.text, '', 'ordinary undo applies synchronously');
  peer([[0, '', 'r']]); ack();
  advance(10_002);
  assert.equal(b.hist[0].ver, 3, 'the inverse landed at v3 with the peer sequenced first');
  assert.equal(await history.text(b, tip), 'rx');
  Ed.redoStep(b);
  assert.equal(b.text, 'rx', 'ordinary redo applies synchronously');
  ack();
});

test('one undo skips a fully consumed inverse and undoes the next effective group', async t => {
  const { Ed, b, root, history, edits, peer, ack, append } = await replica(t);
  append('x'); ack();
  append('y'); ack();
  peer([[1, 'y', '']]);
  Ed.undoStep(b);
  assert.equal(b.text, '');
  assert.equal(history.current(b), root);
  assert.equal(edits.length, 3, 'the consumed group emitted no edit');
  assert.equal(edits[2].undo.of, edits[0].undo.g, 'only the effective group was undone');
  ack();
});

test('checkout yields inside one history walk, before applying anything', async t => {
  let time = 0;
  const { b, root, history, hooks, ack, append, advance } = await replica(t, { now: () => time++ });
  append('x'); ack();
  advance(25);
  let turnsBeforeEdit = 0;
  hooks.turn = () => { if (b.text === 'x') turnsBeforeEdit++; };
  await history.checkout(b, root);
  assert.ok(turnsBeforeEdit > 2, 'a single edge with a long suffix was planned across multiple turns');
  assert.equal(b.text, '');
  ack();
});

test('checkout stages groups in separate turns and preserves their daemon undo links', async t => {
  const { Ed, b, root, history, hooks, edits, ack, append } = await replica(t);
  for (const ch of 'xyz') { append(ch); ack(); }
  const scratch = Ed.getBufferCreate('checkout-input');
  Ed.setWindowBuffer(scratch); Ed.E.current = scratch;
  const progress: string[] = [];
  hooks.edit = () => queueMicrotask(() => {
    progress.push(b.text);
    ack();
    if (progress.length === 1) {
      for (const key of ['i', 'q', 'ESC']) Ed.feedKey(key);
      void Ed.whenIdle().then(() => progress.push(`key:${scratch.text}`));
    }
  });
  await history.checkout(b, root);
  await Ed.whenIdle();
  assert.deepEqual(progress, ['xy', 'key:q', 'x', '']);
  assert.equal(history.current(b), root);
  assert.deepEqual(edits.slice(3).map(e => e.undo.of), edits.slice(0, 3).reverse().map(e => e.undo.g));
});

test('checkout rejects a changed text revision, sequence, or connection before applying', async t => {
  for (const change of ['local edit', 'ack only', 'connection closed']) await t.test(change, async st => {
    const { b, root, history, edits, socket, ack, append } = await replica(st);
    append('x');
    if (change !== 'ack only') ack();
    const pending = history.checkout(b, root);
    if (change === 'local edit') append('!');
    else if (change === 'ack only') ack();
    else socket.close();
    await assert.rejects(pending, /Cannot check out undo state: the replica changed/);
    assert.equal(b.text, change === 'local edit' ? 'x!' : 'x');
    assert.equal(edits.filter(e => e.undo.of !== undefined).length, 0);
  });
});

test('an interrupted checkout preserves staged edits and concurrent batches', async t => {
  const { b, root, history, hooks, edits, peer, ack, append } = await replica(t);
  for (const ch of 'xyz') { append(ch); ack(); }
  hooks.edit = () => {
    hooks.edit = undefined;
    queueMicrotask(() => {
      append('q'); // queued behind the first checkout batch
      peer([[0, '', '!']]); // rebase both outstanding batches, then ack them
      ack(); ack();
    });
  };
  await assert.rejects(history.checkout(b, root), /Checkout stopped after applying part of the route/);
  assert.equal(b.text, '!xyq');
  assert.equal(b.inflight, null);
  assert.deepEqual(edits.slice(3).map(e => e.undo.of), [edits[2].undo.g, undefined]);
});

test('canceling a staged checkout prevents further groups from being applied', async t => {
  const { b, root, history, hooks, edits, ack, append } = await replica(t);
  for (const ch of 'xyz') { append(ch); ack(); }
  const abort = { aborted: false };
  hooks.edit = () => queueMicrotask(() => { abort.aborted = true; ack(); });
  await assert.rejects(history.checkout(b, root, abort), /Checkout canceled after applying part of the route/);
  assert.equal(b.text, 'xy');
  assert.equal(edits.length, 4);
});

test('undo and redo through several groups put text back inside text that was gone', async t => {
  const { Ed, b, root, history, edits, peer, ack, append } = await replica(t);
  const step = (redo: boolean) => { Ed.E.cmdSeq++; Ed[redo ? 'redoStep' : 'undoStep'](b); ack(); return b.text; };
  append('abc'); ack();
  Ed.E.cmdSeq++; Ed.applyOps(b, [[1, '', 'X'], [3, '', 'Y']], 'local'); ack();
  append('d'); ack();
  const tip = history.current(b);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual([step(false), step(false), step(false)], ['aXbYc', 'abc', '']);
    assert.deepEqual([step(true), step(true), step(true)], ['abc', 'aXbYc', 'aXbYcd']);
  }
  assert.equal(edits.at(-1)!.undo.of, undefined, 'edwind takes a redo for a change like any other');
  step(false); step(false); step(false);
  peer([[0, '', '> ']]);
  assert.deepEqual([step(true), step(true), step(true)], ['> abc', '> aXbYc', '> aXbYcd']);
  await history.checkout(b, root);
  while (b.inflight) ack();
  assert.equal(b.text, '> ');
  await history.checkout(b, tip);
  while (b.inflight) ack();
  assert.equal(b.text, '> aXbYcd');
});

test('what a callback or a timer writes in a shared buffer is a step of its own', async t => {
  const { Ed, L, b, ack } = await replica(t), settle = () => { while (b.inflight) ack(); };
  Ed.setWindowBuffer(b);
  const type = async (ch: string) => { b.pt = b.rope.length; L.set('last-command-event', L.mkchar(ch)); await Ed.runCommand(L.intern('self-insert-command'), ch); settle(); };
  const put = (text: string) => { b.pt = b.rope.length; Ed.insertText(b, text); };
  await type('a'); await type('a');
  Ed.runCallback(() => put('x')); Ed.runCallback(() => put('y')); settle();
  await type('b'); await type('b');
  Ed.runTimer(() => put('t')); settle();
  let go = () => {};
  L.D('wait-shared-act', '[INTERACTIVE]', 'Act.', () => { put('1'); return new Promise<false>(resolve => { go = () => { put('3'); resolve(false); }; }); });
  L.evalText('(define-command (wait-shared) "Act." (interactive) (wait-shared-act))');
  for (const timer of [() => {}, () => put('2')]) {
    const done = Ed.runCommand(L.intern('wait-shared'));
    await new Promise(r => setTimeout(r, 20));
    Ed.runTimer(timer); go(); await done; settle();
  }
  assert.equal(b.text, 'aaxybbt13123');
  const texts: string[] = [];
  while (b.text) { Ed.E.cmdSeq++; Ed.undoStep(b); settle(); texts.push(b.text); }
  assert.deepEqual(texts, ['aaxybbt1312', 'aaxybbt131', 'aaxybbt13', 'aaxybbt', 'aaxybb', 'aaxy', 'aax', 'aa', '']);
});

test('a change hook that writes in a shared buffer is part of the step, in the order it happened', async t => {
  for (const [name, ops, text] of [['one place', [[1, '', 'X']], 'aXbc!'], ['three places', [[1, '', 'X'], [0, 'a', ''], [2, 'c', 'Z']], 'XbZ!!!']] as [string, EditOp[], string][])
    await t.test(name, async st => {
      const { Ed, L, b, ack, append } = await replica(st), settle = () => { while (b.inflight) ack(); };
      const step = (name: 'undoStep' | 'redoStep') => { Ed.E.cmdSeq++; Ed[name](b); settle(); return b.text; };
      append('abc'); settle();
      L.evalText('(define (after . _) (save-excursion (goto-char (point-max)) (insert "!"))) (add-hook! \'after-change-functions after)');
      Ed.E.cmdSeq++; Ed.applyOps(b, ops, 'local'); settle();
      assert.equal(b.text, text);
      L.evalText("(remove-hook! 'after-change-functions after)");
      assert.deepEqual([step('undoStep'), step('redoStep'), step('undoStep'), step('undoStep'), step('redoStep'), step('redoStep')], ['abc', text, 'abc', '', 'abc', text]);
      // What the hook writes during an undo belongs to that: a redo takes it out.
      L.evalText("(add-hook! 'after-change-functions after)");
      const undone = step('undoStep'); assert.match(undone, /^abc!+$/);
      L.evalText("(remove-hook! 'after-change-functions after)");
      assert.equal(step('redoStep'), text); assert.equal(step('undoStep'), undone); assert.equal(step('undoStep'), undone.slice(3));
    });
});

/* A hook that writes TEXT at the beginning or the end, once. */
const writeOnce = (L: Edwin, where: string, text: string) => L.evalText(`(define wrote #f)
  (define (once . _) (unless wrote (set! wrote #t) (save-excursion (goto-char (${where})) (insert "${text}"))))
  (add-hook! 'after-change-functions once)`);

test('what a change hook writes is not sent as a part of a redo that waits to be sent', async t => {
  const { Ed, L, b, ack, append, edits } = await replica(t);
  append('a'); ack(); append('X'); ack();
  Ed.E.cmdSeq++; Ed.undoStep(b); // not answered yet
  writeOnce(L, 'point-max', '!');
  Ed.E.cmdSeq++; Ed.redoStep(b);
  while (b.inflight) ack();
  assert.equal(b.text, 'aX!');
  assert.deepEqual(edits.slice(3).map(({ ops, undo }) => [ops, undo.re === undefined]), [[[[1, '', 'X']], false], [[[2, '', '!']], true]]);
});

test('a change hook that writes before the text an undo puts back does not stop the undo', async t => {
  const { Ed, L, b, ack, append } = await replica(t);
  const type = async (keys: string) => { for (const key of keys) Ed.feedKey(key); await Ed.whenIdle(); while (b.inflight) ack(); };
  append('abc'); ack(); Ed.setWindowBuffer(b); Ed.E.current = b; b.pt = 0;
  await type('rX'); assert.equal(b.text, 'Xbc');
  writeOnce(L, 'point-min', '!');
  await type('2u');
  while (b.inflight) ack();
  assert.equal(b.text, '!'); assert.ok(b.pt <= 1);
});

const small = (text: string) => text.replace('BATCH_OPS = 16384, BATCH_UNITS = 256 * 1024', 'BATCH_OPS = 4, BATCH_UNITS = 8');
test('a waiting edit that others cut into many goes out in parts', async t => {
  const { Ed, b, ack, append, edits, peer } = await replica(t, undefined, small);
  const settle = () => { while (b.inflight) ack(); return b.text; };
  append('abcdefgh'); settle();
  append('+'); Ed.E.cmdSeq++; Ed.applyOps(b, [[0, 'abcdefg', '']], 'local');
  peer([1, 3, 5, 7, 9, 11].map((pos): EditOp => [pos, '', '-']));
  assert.equal(settle(), '------h+');
  assert.ok(edits.every(({ ops }) => ops.length <= 4));
  const step = (name: 'undoStep' | 'redoStep') => { Ed.E.cmdSeq++; Ed[name](b); return settle(); };
  assert.equal(step('undoStep'), 'a-b-c-d-e-f-gh+');
  assert.equal(step('redoStep'), '------h+');
});

test('what others write behind a large text stays behind the text that replaces it', async t => {
  const r = await replica(t, undefined, small), { Ed, b, ack, append, edits, peer } = r;
  append('a long old text'); while (b.inflight) ack();
  const sent = edits.length;
  Ed.E.cmdSeq++; Ed.applyOps(b, [[0, 'a long old text', 'and a new one']], 'local');
  for (const letter of 'BC') { ack(); peer([[r.shadow.length, '', letter]]); }
  assert.ok(edits.length > sent + 1);
  while (b.inflight) ack();
  assert.equal(b.text, 'and a new oneBC');
});

test('text replaced by the same text does not keep an earlier change from being undone', async t => {
  const { Ed, b, ack, append } = await replica(t);
  const step = (redo: boolean) => { Ed.E.cmdSeq++; Ed[redo ? 'redoStep' : 'undoStep'](b); while (b.inflight) ack(); return b.text; };
  append('one '); ack(); append('two'); ack();
  Ed.E.cmdSeq++; Ed.applyOps(b, [[4, 'two', 'two']], 'local'); ack();
  assert.deepEqual([step(false), step(false)], ['one ', ''], 'undo passes over the edit that changed nothing');
  assert.deepEqual([step(true), step(true)], ['one ', 'one two']);
});

test('a word taken out and typed again does not keep an earlier change from being undone', async t => {
  type Replica = Awaited<ReturnType<typeof replica>>;
  const start = 'abc\nabd\n';
  const again = ({ Ed, b }: Replica, ...ops: EditOp[]) => { Ed.E.cmdSeq++; for (const op of ops) Ed.applyOps(b, [op], 'local'); };
  const cases: [string, string, (r: Replica) => void][] = [
    ['replaceText', start, r => { r.Ed.E.cmdSeq++; r.Ed.replaceText(r.b, 0, 3, 'abc'); }],
    ['letter by letter', start, r => again(r, [0, 'abc', ''], [0, '', 'a'], [1, '', 'b'], [2, '', 'c'])],
    ['others write before it meanwhile', 'X' + start, r => { again(r, [0, 'abc', '']); r.ack(); r.peer([[0, '', 'X']]); r.Ed.applyOps(r.b, [[1, '', 'abc']], 'local'); }],
    ['others write after it meanwhile', 'abc\nXabd\n', r => { again(r, [0, 'abc', '']); r.ack(); r.peer([[1, '', 'X']]); r.Ed.applyOps(r.b, [[0, '', 'abc']], 'local'); }],
  ];
  for (const [name, text, change] of cases) await t.test(name, async st => {
    const r = await replica(st), { Ed, b, ack, append } = r;
    const settle = () => { while (b.inflight) ack(); return b.text; };
    const step = (redo: boolean) => { Ed.E.cmdSeq++; Ed[redo ? 'redoStep' : 'undoStep'](b); return settle(); };
    append(start); ack();
    change(r);
    assert.equal(settle(), text);
    const others = text.replace(start, '').replace(/[^X]/g, '');
    assert.equal(step(false), others, 'nothing of the first change stays');
    assert.equal(step(true), text);
    assert.equal(step(false), others);
  });
  for (const [name, keys] of [['r with the same letter', 'r a'], ['cw with the same word', 'c w a b c ESC']]) await t.test(name, async st => {
    const { Ed, b, ack, append } = await replica(st);
    append(start); ack(); Ed.setWindowBuffer(b); Ed.E.current = b; b.pt = 0;
    const type = async (typed: string) => { for (const key of typed.split(' ')) { Ed.feedKey(key); await Ed.whenIdle(); } while (b.inflight) ack(); return b.text; };
    assert.equal(await type(keys), start);
    assert.equal(await type('u'), '');
    assert.equal(await type('C-r'), start);
  });
});

test('a step that types a letter again and changes more is taken back whole, and so is the step before it', async t => {
  const { Ed, b, ack, append } = await replica(t);
  const undo = () => { Ed.E.cmdSeq++; Ed.undoStep(b); while (b.inflight) ack(); return b.text; };
  append('ab'); ack();
  Ed.E.cmdSeq++; for (const op of [[1, 'b', ''], [1, '', 'b'], [0, '', 'c']] as EditOp[]) Ed.applyOps(b, [op], 'local');
  while (b.inflight) ack();
  assert.equal(b.text, 'cab');
  assert.deepEqual([undo(), undo()], ['ab', '']);
});

test('undo and redo after a save leave the buffer modified', async t => {
  const { Ed, b, socket, ack, append } = await replica(t);
  const saved = () => { socket.onmessage!({ data: JSON.stringify({ t: 'meta', buf: b.id, ver: b.sver, modified: false }) }); assert.equal(b.modified, false); };
  append('one'); ack(); saved();
  for (const go of ['undoStep', 'redoStep']) {
    Ed.E.cmdSeq++; Ed[go](b);
    assert.equal(b.modified, true, go);
    ack(); saved();
  }
});

test('a change is redone however often the one before it was undone and redone', async t => {
  const { Ed, b, ack, append } = await replica(t);
  const step = (redo: boolean) => { Ed.E.cmdSeq++; Ed[redo ? 'redoStep' : 'undoStep'](b); while (b.inflight) ack(); return b.text; };
  append('m'); ack();
  Ed.E.cmdSeq++; Ed.applyOps(b, [[0, 'm', '']], 'local'); ack();
  assert.deepEqual([step(false), step(false)], ['m', '']);
  for (let i = 0; i < 3; i++) assert.deepEqual([step(true), step(false)], ['m', '']);
  assert.deepEqual([step(true), step(true)], ['m', '']);
});

/* A change hook that quits at its Nth call from now. */
const stopAt = (L: Edwin, hook: string, n: number) => L.evalText(`(define left ${n})
  (define (stop . _) (set! left (- left 1)) (when (= left 0) (remove-hook! '${hook} stop) (keyboard-quit)))
  (add-hook! '${hook} stop)`);

test('undo and redo that a change hook stops between two places still reach the second one', async t => {
  for (const [name, start, first, second, text] of [
    ['text put in', 'ab', [1, '', 'X'], [3, '', 'Y'], 'aXbY'],
    ['text taken out', 'aXbY', [3, 'Y', ''], [1, 'X', ''], 'ab'],
  ] as [string, string, EditOp, EditOp, string][]) for (const hook of ['before-change-functions', 'after-change-functions']) await t.test(`${name}, ${hook}`, async st => {
    const { Ed, L, b, root, history, edits, ack, append } = await replica(st);
    append(start); ack();
    const base = history.current(b);
    Ed.E.cmdSeq++; Ed.applyOps(b, [first, second], 'local'); ack();
    const tip = history.current(b);
    assert.equal(b.text, text);
    const made = edits.length;

    stopAt(L, hook, hook[0] === 'b' ? 2 : 1);
    assert.throws(() => Ed.undoStep(b));
    ack();
    assert.ok(b.text !== start && b.text !== text, 'one of the two places is undone');
    assert.equal(edits[made].undo.of, undefined, 'edwind does not count the group as undone');
    Ed.undoStep(b); ack();
    assert.equal(b.text, text);
    assert.equal(history.current(b), tip);
    Ed.undoStep(b); ack();
    assert.equal(b.text, start, 'both places are undone, neither twice');
    assert.equal(history.current(b), base);

    stopAt(L, hook, hook[0] === 'b' ? 2 : 1);
    assert.throws(() => Ed.redoStep(b));
    ack();
    Ed.undoStep(b); ack();
    assert.equal(b.text, start);
    assert.equal(history.current(b), base);
    Ed.redoStep(b, 1); ack();
    assert.equal(b.text, text, 'the whole redo is still there');
    Ed.undoStep(b); ack(); Ed.undoStep(b); ack();
    assert.equal(b.text, '');
    assert.equal(history.current(b), root);
  });
});

test('what a before-change hook edits during an undo is part of the step, not the undo of the group', async t => {
  for (const [quits, second] of [[false, false], [false, true], [true, false], [true, true]]) await t.test(`${quits ? 'then it quits' : 'and lets it go on'}, ${second ? 'two places' : 'one place'}`, async st => {
    const { Ed, L, b, root, history, edits, ack, append } = await replica(st);
    const acks = () => { while (b.inflight) ack(); }, step = (redo = false) => { Ed.E.cmdSeq++; Ed[redo ? 'redoStep' : 'undoStep'](b); acks(); return b.text; };
    append('abc'); acks();
    const text = second ? 'aXbYc' : 'aXbc';
    Ed.E.cmdSeq++; Ed.applyOps(b, second ? [[1, '', 'X'], [3, '', 'Y']] : [[1, '', 'X']], 'local');
    const { g } = b.inflight.undo; // Not acknowledged yet: what the undo changes waits behind it.
    L.evalText(`(define (mark . _) (remove-hook! 'before-change-functions mark) (save-excursion (goto-char (point-max)) (insert "!")) ${quits ? '(keyboard-quit)' : ''})
      (add-hook! 'before-change-functions mark)`);
    Ed.E.cmdSeq++;
    if (quits) assert.throws(() => Ed.undoStep(b)); else Ed.undoStep(b);
    acks();
    assert.deepEqual(edits.slice(2).map(e => [e.ops, e.undo.of]), quits ? [[[[b.text.length - 1, '', '!']], undefined]] :
      [[[[text.length, '', '!']], undefined], [second ? [[1, 'X', ''], [2, 'Y', '']] : [[1, 'X', '']], g]]);
    if (quits) {
      assert.equal(b.text, text + '!');
      assert.deepEqual([step(), step(), step()], [text, 'abc', '']);
      assert.equal(history.current(b), root);
    } else {
      assert.equal(b.text, 'abc!');
      assert.equal(step(true), text);
      assert.deepEqual([step(), step()], ['abc!', '!']);
    }
  });
});

test('an undo that a change hook refuses, or quits only at its end, is not lost and not half counted', async t => {
  const { Ed, L, b, root, history, edits, ack, append } = await replica(t);
  append('x'); ack();
  const tip = history.current(b);
  stopAt(L, 'before-change-functions', 1);
  assert.throws(() => Ed.undoStep(b));
  assert.equal(b.text, 'x'); assert.equal(history.current(b), tip); assert.equal(edits.length, 1);
  stopAt(L, 'after-change-functions', 1);
  assert.throws(() => Ed.undoStep(b));
  assert.equal(b.text, ''); assert.equal(history.current(b), root); assert.equal(edits[1].undo.of, edits[0].undo.g);
  ack();
  Ed.redoStep(b); ack();
  assert.equal(b.text, 'x'); assert.equal(history.current(b), tip);
});

test('text comes back in its place inside what another writer undid and redid since', async t => {
  const { Ed, b, edits, ack, peer } = await replica(t);
  const step = (ops?: EditOp[]) => { Ed.E.cmdSeq++; if (ops) Ed.applyOps(b, ops, 'local'); else Ed.undoStep(b); while (b.inflight) ack(); };
  peer([[0, '', 'ab']], { g: 1 });
  step([[1, '', 'X']]); step([[1, 'X', '']]);
  peer([[0, 'ab', '']], { g: 2, of: 1 }); peer([[0, '', 'ab']], { g: 3, re: 2 });
  step(); assert.equal(b.text, 'aXb');
  Ed.E.cmdSeq++; Ed.redoStep(b); ack(); assert.equal(b.text, 'ab');
  assert.deepEqual(edits.slice(2).map(e => e.undo), [{ g: edits[2].undo.g, of: edits[1].undo.g }, { g: edits[3].undo.g, re: edits[2].undo.g }]);
});

test('undo puts the cursor back where it was before the command, also when others write meanwhile', async t => {
  const { Ed, b, peer, ack, append } = await replica(t);
  const keys = async (typed: string) => {
    for (const key of typed.split(' ')) { Ed.feedKey(key); await Ed.whenIdle(); }
    while (b.inflight) ack();
  };
  const shown = () => b.text.slice(0, b.pt) + '|' + b.text.slice(b.pt);
  append('ab cd ef\none\ntwo\nthree\nfour\n'); ack();
  Ed.setWindowBuffer(b); Ed.E.current = b;
  const text = b.text;
  b.pt = 4;
  await keys('d d'); await keys('u');
  assert.equal(shown(), 'ab c|d ef\none\ntwo\nthree\nfour\n');
  await keys('C-r');
  assert.equal(shown(), '|one\ntwo\nthree\nfour\n', 'redo goes to the change');
  await keys('u');
  assert.equal(shown(), 'ab c|d ef\none\ntwo\nthree\nfour\n');
  await keys('d d');
  peer([[0, '', 'new\n']]);
  await keys('u');
  assert.equal(shown(), 'new\nab c|d ef\none\ntwo\nthree\nfour\n', 'the place moves with what another writer adds above');
  peer([[0, 'new\n', '']]);
  assert.equal(b.text, text);
  await keys('x'); await keys('j'); await keys('x'); await keys('2 u');
  assert.equal(shown(), 'ab c|d ef\none\ntwo\nthree\nfour\n', 'a count goes to where the oldest command began');
  await keys('d d'); await keys('G');
  await keys('u');
  assert.equal(shown(), 'ab c|d ef\none\ntwo\nthree\nfour\n');
  for (const key of [':', '5', 'd', 'RET']) Ed.feedKey(key);
  await Ed.whenIdle(); while (b.inflight) ack();
  await keys('u');
  assert.equal(shown(), 'ab cd ef\none\ntwo\nthree\n|four\n', 'a change far away is shown');
  b.pt = 0;
  for (const key of [':', '4', 'd', 'RET']) Ed.feedKey(key);
  await Ed.whenIdle(); while (b.inflight) ack();
  await keys('u');
  assert.equal(shown(), 'ab cd ef\none\ntwo\n|three\nfour\n', 'at its first character');
});

test('a change hook that undoes during an undo loses no text: redo brings all of it back', async t => {
  const { Ed, L, b, ack, append, calls } = await replica(t);
  Ed.setWindowBuffer(b); Ed.E.current = b;
  const step = (name: 'undoStep' | 'redoStep') => { Ed.E.cmdSeq++; try { Ed[name](b); } catch { /* refused, or at an end */ } while (b.inflight) ack(); };
  for (const letter of ['a', 'b', 'c']) { append(letter); ack(); }
  L.evalText("(define (undo-more . _) (remove-hook! 'before-change-functions undo-more) (undo)) (add-hook! 'before-change-functions undo-more)");
  step('undoStep');
  for (let i = 0; i < 4; i++) step('redoStep');
  assert.equal(b.text, 'abc');
  // At the oldest change the hook's undo would go to edwind, as another one.
  step('undoStep'); step('undoStep');
  L.evalText("(add-hook! 'before-change-functions undo-more)");
  step('undoStep');
  assert.equal(b.text, '');
  assert.deepEqual(calls, []);
});

test('a whole :normal is one step of a shared buffer, however many commands it types', async t => {
  const { Ed, L, b, root, history, peer, ack, append } = await replica(t);
  append('abc\nabc\nabc\n'); ack();
  Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)');
  const keys = async (typed: string) => {
    for (const key of typed.split(' ')) Ed.feedKey(key);
    await Ed.whenIdle(); while (b.inflight) ack();
  };
  const start = history.current(b), text = b.text;
  assert.notEqual(start, root);
  for (const [typed, after] of [
    ['n o r m SPC x A z', 'bcz\nabc\nabc\n'], ['% n o r m SPC x', 'bc\nbc\nbc\n'], ['% n o r m SPC x A z', 'bcz\nbcz\nbcz\n'],
    ['g / a / n o r m SPC x A z', 'bcz\nbcz\nbcz\n'], ['n o r m SPC x f q x', 'bc\nabc\nabc\n'],
  ]) {
    b.pt = 0;
    await keys(`: ${typed} RET`);
    assert.equal(b.text, after, typed);
    await keys('u');
    assert.equal(b.text, text, `one undo of :${typed}`);
    assert.equal(history.current(b), start);
    await keys('C-r');
    assert.equal(b.text, after, `one redo of :${typed}`);
    await keys('u');
  }
  b.pt = 0;
  await keys(': n o r m SPC x A y RET'); await keys(': n o r m SPC x A z RET');
  assert.equal(b.text, 'bcz\nabc\nabc\n');
  await keys('u');
  assert.equal(b.text, 'bcy\nabc\nabc\n', 'a second :normal is a step of its own');
  await keys('A x y ESC');
  await keys('u');
  assert.equal(b.text, 'bcy\nabc\nabc\n', 'and so is what is typed after it');
  peer([[0, '', 'new\n']]);
  await keys('u');
  assert.equal(b.text, `new\n${text}`, 'what another writer adds in between stays');
  await keys('C-r');
  assert.equal(b.text, 'new\nbcy\nabc\nabc\n');
});

test('a change of case with marks in it is one step of a shared buffer, and spares what another writer adds', async t => {
  const { Ed, L, b, history, peer, ack, append } = await replica(t);
  append('one two three four\n'); ack();
  Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)');
  const keys = async (typed: string) => {
    for (const key of typed.split(' ')) Ed.feedKey(key);
    await Ed.whenIdle(); while (b.inflight) ack();
  };
  const start = history.current(b), text = b.text;
  for (const typed of ['g U U', 'v $ U', 'v e e r x', '1 0 ~', 'M-u']) {
    b.pt = 0; b.marks.a = 2; b.marks.b = 5; b.marks.c = 9;
    await keys(typed);
    assert.notEqual(b.text, text, typed);
    assert.deepEqual([b.marks.a, b.marks.b, b.marks.c], [2, 5, 9], `marks after ${typed}`);
    const after = b.text;
    await keys('u');
    assert.equal(b.text, text, `one undo of ${typed}`);
    assert.equal(history.current(b), start);
    await keys('C-r');
    assert.equal(b.text, after, `one redo of ${typed}`);
    await keys('u');
  }
  b.pt = 0;
  await keys('g U U');
  peer([[6, '', 'x']]);
  assert.equal(b.text, 'ONE TWxO THREE FOUR\n');
  await keys('u');
  assert.equal(b.text, 'one two three fourx\n', 'the letter another writer put into the changed text goes behind it, as after any replacement');
});

test('u inside a command that has changed the text is refused in a shared buffer too', async t => {
  const { Ed, b, append } = await replica(t);
  append('one'); append(' two');
  Ed.E.cmdSeq++;
  const { pin } = b; b.pin = b.ver;
  try {
    append(' three', true);
    assert.throws(() => Ed.undoStep(b), /Cannot undo inside a command/);
  } finally { b.pin = pin; }
  assert.equal(b.text, 'one two three');
  Ed.undoStep(b); assert.equal(b.text, 'one two');
  Ed.undoStep(b); assert.equal(b.text, 'one');
});

test('colours edwind sent move with a local edit once, not again at its answer', async t => {
  const { Ed, b, socket, ack, append } = await replica(t);
  append('one two'); ack();
  socket.onmessage!({ data: JSON.stringify({ t: 'meta', buf: b.id, ver: b.sver, textFaces: [[4, 7, 'git-section']] }) });
  Ed.applyOps(b, [[0, '', 'a ']], 'local');
  const spans = () => JSON.stringify(b.serverFaces.map((r: { s: number; e: number }) => [r.s, r.e]));
  assert.equal(spans(), '[[6,9]]');
  ack(); assert.equal(spans(), '[[6,9]]');
});

test('a page loaded again between the parts of a command keeps no step of the rest alone', async t => {
  /* What the page that takes over from FIRST undoes while edwind is away. */
  async function reloaded(first: Awaited<ReturnType<typeof replica>>, times = 1) {
    let pending = first.Ed.sync.exportPending();
    for (; times > 1; times--) {
      const { Ed } = runtime();
      void Ed.bootServed({ pending: JSON.parse(JSON.stringify(pending)), transport: () => ({ close() {}, send() {} }) });
      t.after(() => Ed.sync.shutdown());
      pending = Ed.sync.exportPending();
    }
    const { Ed } = runtime();
    void Ed.bootServed({ pending: JSON.parse(JSON.stringify(pending)), transport: () => ({ close() {}, send() {} }) });
    t.after(() => Ed.sync.shutdown());
    const b = Ed.sync.buffers.get(first.b.id), text = b.text;
    let refused = '';
    try { Ed.undoStep(b); } catch (e) { refused = Ed.errorText(e); }
    return [text, b.text, refused];
  }
  const first = await replica(t);
  first.append('kept '); first.ack();
  first.append('one'); first.append('two', true); first.ack();
  assert.ok(first.b.inflight, 'the second part waits');
  assert.deepEqual(await reloaded(first), ['kept onetwo', 'kept onetwo', 'No further undo information']);
  assert.deepEqual(await reloaded(first, 2), ['kept onetwo', 'kept onetwo', 'No further undo information'], 'loaded twice');
  first.ack(); first.append('three'); first.append('four', true);
  assert.deepEqual(await reloaded(first), ['kept onetwothreefour', 'kept onetwo', ''], 'a command that waits whole is a step');
});

test('redo puts the cursor on the first character that changes, as in a buffer of one\'s own, also when others write meanwhile', async t => {
  const { Ed, L, b, peer, ack } = await replica(t), text = 'ab cd ef\ngh ij kl\nmn op\n\nqr aab st\n';
  peer([[0, '', text]]);
  const own = Ed.getBufferCreate('own'); own.mode = 'fundamental-mode'; own.text = text;
  const settle = () => { while (b.inflight) ack(); };
  for (const [command, pt] of [['g U w', 0], ['w g U w', 3], ['J', 0], ['> >', 9], ['d w', 3], ['A z ESC', 0], ['O a RET b ESC', 9], ['C-v j j r q', 1], ['c w c x ESC', 3], ['x', 28],
    [': % s / b / x / RET', 0], ['g ~ ~', 0], ['y y p', 0]] as const) {
    const seen: string[] = [];
    for (const x of [own, b]) {
      Ed.setWindowBuffer(x); L.evalText('(evil-normal-state)');
      const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); settle(); };
      x.pt = pt; await keys(command); await keys('u G C-r');
      seen.push(x.text.slice(0, x.pt) + '|' + x.text.slice(x.pt));
      if (x === b) { // the same with a line of another writer's above, which goes again
        await keys('u'); peer([[0, '', '漢字\n']]); await keys('G C-r');
        seen.push(x.text.slice(3, x.pt) + '|' + x.text.slice(x.pt)); peer([[0, '漢字\n', '']]);
      }
      await keys('u'); assert.equal(x.text, text, command);
    }
    assert.equal(seen[1], seen[0], command); assert.equal(seen[2], seen[0], `${command}, with another writer`);
  }
});

test('a macro is one step of a shared buffer, and its commands stay single undos for edwind', async t => {
  const { Ed, L, b, history, edits, peer, ack, append } = await replica(t);
  append('abcdefghijkl\n'); ack();
  Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)'); b.pt = 0;
  const settle = () => { while (b.inflight) ack(); };
  const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); };
  await keys('q a x q'); const first = history.current(b);
  await keys('5 @ a'); assert.equal(b.text, 'ghijkl\n');
  await keys('u'); assert.equal(b.text, 'bcdefghijkl\n', 'before edwind has answered'); assert.equal(history.current(b), first);
  settle();
  assert.equal(edits.filter(e => e.undo?.of !== undefined).length, 5);
  await keys('C-r'); assert.equal(b.text, 'ghijkl\n'); settle();
  peer([[3, '', 'NEW']]);
  await keys('u'); assert.equal(b.text, 'bcdefghiNEWjkl\n', 'what another writer adds in between stays');
  await keys('C-r'); assert.equal(b.text, 'ghiNEWjkl\n');
  await keys('~ u'); assert.equal(b.text, 'ghiNEWjkl\n', 'a command after it is a step of its own');
  await keys('u u'); assert.equal(b.text, 'abcdefghiNEWjkl\n'); settle();
  b.pt = 0; await keys('O x A z ESC'); await keys('0 " b y $ d d'); settle();
  const text = b.text; b.pt = 0;
  await keys('@ b y ESC'); assert.equal(b.text, `${text.slice(1, -1)}zy\n`, 'a macro that ends in Insert state, and more typed');
  await keys('u'); assert.equal(b.text, `${text.slice(1, -1)}z\n`); await keys('u'); assert.equal(b.text, text); settle();
  b.pt = 0; await keys('q c r n q'); await keys('@ c u'); assert.equal(b.text, text, 'the macro that changed nothing is passed'); settle();
});

test('u and C-r pass over a step that changes nothing, and take a macro beside it as a whole', async t => {
  const { Ed, L, b, peer, ack, append } = await replica(t);
  const own = Ed.getBufferCreate('own'); own.mode = 'fundamental-mode';
  append('-\n'); ack();
  const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); };
  const cases: [name: string, text: string, commands: string[], undone: string[], redone: string[]][] = [
    ['no macro', 'abcdef', ['x', 'r b', 'x'], ['bcdef', 'abcdef'], ['bcdef', 'cdef']],
    ['two after each other', 'abcdef', ['x', 'r b', 'r b', 'x'], ['bcdef', 'abcdef'], ['bcdef', 'cdef']],
    ['after a macro', 'abcdef', ['q a x x q', '@ a', 'r e'], ['cdef', 'bcdef', 'abcdef'], ['bcdef', 'cdef', 'ef']],
    ['before a macro', 'abcdef', ['q a x x q', 'r c', '@ a'], ['cdef', 'bcdef', 'abcdef'], ['bcdef', 'cdef', 'ef']],
    ['a macro that changes nothing', 'abcdef', ['x', 'q a r b q', '@ a', 'x'], ['bcdef', 'abcdef'], ['bcdef', 'cdef']],
    ['a macro between two', 'abcdef', ['q a x x q', 'r c', '@ a', 'r e', 'x'], ['ef', 'cdef', 'bcdef', 'abcdef'], ['bcdef', 'cdef', 'ef', 'f']],
    ['the last command of a macro', 'ab cd ef', ['q a c w n ESC c w n ESC w q', '@ a'], ['n cd ef', 'ab cd ef'], ['n cd ef', 'n n ef']],
  ];
  for (const [name, text, commands, undone, redone] of cases) for (const writer of [undefined, 'nobody', 'another']) {
    const x = writer ? b : own, above = writer === 'another' ? '漢字\n' : '', at = `${name}, ${writer ?? 'own text'}`;
    const step = async (typed: string, wanted: string) => {
      await keys(typed); if (writer) while (b.inflight) ack();
      assert.equal(x.text, `${above}${wanted}\n`, `${at}: ${typed}`);
    };
    Ed.setWindowBuffer(x); L.evalText('(evil-normal-state)');
    Ed.E.cmdSeq++; x.text = text + '\n'; Ed.clearUndo(x); if (writer) while (b.inflight) ack();
    x.pt = 0; for (const command of commands) await keys(command);
    if (writer) while (b.inflight) ack();
    if (above) peer([[0, '', above]]);
    for (const wanted of undone) await step('u', wanted);
    for (const wanted of redone) await step('C-r', wanted);
    if (writer) assert.equal(Ed.E.echo, 'Redo', at);
    await step('C-r', redone.at(-1)!); assert.match(Ed.E.echo as string, /Already at newest change/, at);
    for (const wanted of undone) await step('u', wanted);
  }
  b.text = 'abcdef\n'; Ed.clearUndo(b); b.pt = 0; await keys('x r b x u u');
  const branch = () => { Ed.E.cmdSeq++; Ed.redoStep(b, 1); return b.text; };
  assert.deepEqual([branch(), branch(), branch()], ['bcdef\n', 'bcdef\n', 'cdef\n'], 'a branch asked for is where it stops');
  while (b.inflight) ack();
});

test('what another writes while u or C-r passes over a macro that changed nothing is not taken for the step', async t => {
  let now = 0, slow = 0;
  const { Ed, L, b, hooks, peer, ack, append } = await replica(t, { now: () => (now += slow) });
  append('abcdef\n'); ack();
  Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)'); b.pt = 0;
  const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); };
  await keys('x q a r b q 5 0 @ a x'); while (b.inflight) ack();
  await keys('u'); assert.equal(b.text, 'bcdef\n'); while (b.inflight) ack();
  let wrote = 0;
  const meanwhile = async (typed: string) => {
    slow = 1; hooks.turn = () => { hooks.turn = undefined; wrote++; peer([[b.text.length, '', '漢']]); };
    await keys(typed); slow = 0; hooks.turn = undefined; while (b.inflight) ack();
    return b.text;
  };
  assert.equal(await meanwhile('u'), 'abcdef\n漢'); assert.equal(wrote, 1);
  await keys('C-r'); assert.equal(b.text, 'bcdef\n漢');
  assert.equal(await meanwhile('C-r'), 'cdef\n漢漢'); assert.equal(wrote, 2);
});

test('u in a macro passes over its commands that changed nothing', async t => {
  const { Ed, L, b, ack, append } = await replica(t);
  append('bbcdef\n'); ack();
  Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)'); b.pt = 0;
  const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); };
  await keys('q a r b q q c x 1 0 0 @ a u q'); assert.equal(b.text, 'bbcdef\n');
  await keys('@ c'); assert.equal(b.text, 'bbcdef\n');
  while (b.inflight) ack();
});

test('C-r ends where a change hook writes, though the step itself changed nothing', async t => {
  const { Ed, L, b, ack, append } = await replica(t);
  append('abcdef\n'); ack();
  Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)'); b.pt = 0;
  const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); };
  await keys('x r b x u u C-r'); assert.equal(b.text, 'bcdef\n');
  L.evalText(`(define (note . _) (remove-hook! 'after-change-functions note) (with-current-buffer "${b.name}" (goto-char (point-max)) (insert "!")))
    (add-hook! 'after-change-functions note)`); // the first text to change is *Messages*
  await keys('C-r'); assert.equal(b.text, 'bcdef\n!');
  await keys('u'); assert.equal(b.text, 'bcdef\n');
  while (b.inflight) ack();
});

/* The undo of a macro takes its edits back directly while nothing else happened to the text, else through the history. */
/* RUN with editors that are let go right after it. */
async function briefly(run: (t: Pick<TestContext, 'after'>) => Promise<void>) {
  const ends: (() => void)[] = [];
  try { await run({ after: (f?: unknown) => { ends.push(f as () => void); } }); } finally { for (const end of ends) end(); }
}
test('a macro undone directly and through the history is the same, whenever another writer types', async () => {
  for (const seed of [2, 6, 15, 28]) {
    let a = seed * 7919;
    const int = (n: number) => { a = Math.imul(a ^ (a >>> 15), 0x2c1b3c6d) + 0x9e3779b9 >>> 0; return ((a ^ (a >>> 12)) >>> 0) % n; };
    const pick = <T,>(xs: T[]) => xs[int(xs.length)];
    const commands = Array.from({ length: 1 + int(3) }, () => pick(['x', 'A z ESC', 'd d', 'J', '~', 'y y p', 'r e', 'x p', 'O a b RET c ESC', 'A , SPC d ESC', 'g U w', 'x .', 'i x BS ESC', 'd w u']));
    const macro = `q a ${commands.join(' ')} ${pick(['j', '0', '$', '^', 'g g'])} q`, count = 2 + int(7);
    const moves = Array.from({ length: 6 }, () => pick(['u', 'u', 'C-r', 'x', 'u u', `${count} @ a`, 'u C-r u', 'STOP u', 'RELOAD']));
    // At which turns of a walk, and between which commands, the other writer types or edwind answers.
    const writes = pick([0, 0, 3, 25]), answers = pick([0, 30, 100]); // in a hundred
    const turns = Array.from({ length: 200 }, () => int(100)), places = Array.from({ length: 200 }, () => [int(1000), int(3)]);
    const seen: string[][] = [];
    for (const slow of [false, true]) await briefly(async t => {
      let now = 0, turn = 0, place = 0, walking = false;
      const clock = { now: () => (now += walking ? 9 : 0.001) }; // every step of a walk is a turn
      const r = await replica(t, clock, slow ? text => text.replace('PLAIN_OPS = 128', 'PLAIN_OPS = -1') : undefined), { Ed, L, b, hooks, edits } = r;
      const log: string[] = [], note = (what: string) => log.push(`${what}: ${JSON.stringify(b.text)} ${Ed.E.echo}`);
      const other = () => { const [at, kind] = places[place++ % 200], len = r.shadow.length, p = at % (len + 1); r.peer(kind || p === len ? [[p, '', '漢']] : [[p, r.shadow[p], '']]); };
      const settle = () => { while (b.inflight) r.ack(); };
      r.append('ab cd ef\ngh ij\nkl mn op\nqr\nst uv\nwx yz\n'); settle();
      Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)'); b.pt = 0;
      const step = () => { const k = turns[turn++ % 200]; if (k < writes) other(); else if (k < writes + answers && b.inflight) r.ack(); };
      hooks.turn = () => { if (walking) step(); };
      hooks.edit = () => { if (!walking) queueMicrotask(step); }; // also between the edits of one command
      const keys = async (typed: string) => { for (const key of typed.split(' ')) { Ed.feedKey(key); walking = key === 'u' || key === 'C-r'; await Ed.whenIdle(); walking = false; } };
      await keys(macro); step(); await keys(`${count} @ a`); note(macro);
      for (const move of moves) {
        step();
        if (move === 'RELOAD') { // of what waits, in a page that goes on alone
          const { Ed: next } = runtime(clock);
          void next.bootServed({ pending: JSON.parse(JSON.stringify(Ed.sync.exportPending())), transport: () => ({ close() {}, send() {} }) });
          t.after(() => next.sync.shutdown());
          const c = next.sync.buffers.get(b.id);
          if (c) for (let i = 0; i < 4; i++) { log.push(`page ${JSON.stringify(c.text)}`); try { next.undoStep(c); } catch (e) { log.push(next.errorText(e)); } }
          continue;
        }
        for (const key of move.split(' ')) {
          if (key === 'STOP') { const before = hooks.turn; hooks.turn = () => { hooks.turn = before; Ed.feedKey('C-g'); }; continue; }
          await keys(key);
        }
        note(move);
      }
      settle(); note('settled'); assert.equal(b.text, r.shadow, `${seed}`);
      log.push(...edits.map(e => JSON.stringify([e.ops, e.undo]))); // all that edwind gets
      for (let i = 0; i < 60 && r.history.current(b) !== r.root && !/No further/.test(Ed.E.echo); i++) await keys('u');
      settle(); note('all undone'); seen.push(log);
    });
    assert.deepEqual(seen[0], seen[1], `seed ${seed}: ${macro} ${count} ${moves}`);
  }
});

test('what another writer deleted too does not come back when a macro is undone in the meantime', async () => {
  for (const patch of [undefined, (text: string) => text.replace('PLAIN_OPS = 128', 'PLAIN_OPS = -1')]) await briefly(async t => {
    let now = 0;
    const { Ed, L, b, hooks, peer, ack, append } = await replica(t, { now: () => (now += 9) }, patch);
    append('abcdef\n'); ack();
    Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)'); b.pt = 0;
    const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); };
    await keys('q a x q'); await keys('3 @ a'); assert.equal(b.text, 'ef\n');
    // No letter changes here when the deletion of b arrives, since b is gone already.
    hooks.turn = () => { hooks.turn = undefined; const { ver } = b; peer([[1, 'b', '']]); assert.equal(b.ver, ver); };
    await keys('u'); assert.equal(b.text, 'cdef\n');
    while (b.inflight) ack();
  });
});

test('C-g stops the undo of a long macro between two steps, and the next u takes back the rest', async () => {
  for (const between of ['nothing', 'an edit', 'another writer']) await briefly(async t => {
    let now = 0;
    const { Ed, L, b, hooks, peer, ack, append } = await replica(t, { now: () => (now += 0.1) });
    append('x'.repeat(600) + '\n'); ack();
    Ed.setWindowBuffer(b); L.evalText('(evil-normal-state)'); b.pt = 0;
    const keys = async (typed: string) => { for (const key of typed.split(' ')) Ed.feedKey(key); await Ed.whenIdle(); };
    await keys('q a x q 5 0 0 @ a'); assert.equal(b.text.length, 100);
    hooks.turn = () => { hooks.turn = undefined; Ed.feedKey('C-g'); };
    await keys('u');
    const { length } = b.text; assert.ok(length > 100 && length < 600, `${length}`);
    if (between === 'an edit') { await keys('~'); await keys('u'); assert.equal(b.text.length, length); }
    if (between === 'another writer') peer([[50, '', '漢']]);
    await keys('u'); assert.equal(b.text.replace('漢', ''), 'x'.repeat(599) + '\n', between);
    while (b.inflight) ack();
  });
});
