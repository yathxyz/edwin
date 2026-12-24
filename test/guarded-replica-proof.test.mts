import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';
import type { FakeSocket, Msg } from './edit-client.mts';

const { Ed, E, L, eval: evaluate } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const sent: Msg[] = [];
let socket!: FakeSocket;
const starting = Ed.sync.start({ cid: 'label', transport() {
  return socket = { onopen: null, onmessage: null, onclose: null, onerror: null,
    close() { socket.onclose?.(); }, send(raw: string) { sent.push(JSON.parse(raw)); } };
} });
const receive = (msg: Msg) => socket.onmessage!({ data: JSON.stringify(msg) });
function welcome() {
  socket.onopen!();
  receive({ t: 'welcome', proto: 1, boot: 'same', imageEpoch: 'image', writer: 'b'.repeat(32), resume: 'c'.repeat(64), caps: { guardedEdit: true, writerIdentity: true } });
}
welcome(); await starting;
function last(t: string, buf: string) {
  const msg = sent.findLast(m => m.t === t && m.buf === buf);
  assert.ok(msg, `${t} for ${buf}`); return msg;
}
function snapshot(buf: string, text: string, ver: number) {
  const rid = last('open', buf).rid, incarnation = 'inc-1';
  receive({ t: 'snap', buf, rid, ver, text, meta: { file: buf, mode: 'text-mode', anchors: [], locals: {}, ver, incarnation } });
  receive({ t: 'opened', buf, rid, ver, incarnation });
}
async function open(buf: string, text: string, ver: number) {
  const result = Ed.sync.open(buf); snapshot(buf, text, ver); return await result;
}
function reconnect(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try { socket.close(); t.mock.timers.tick(250); } finally { t.mock.timers.reset(); }
  welcome();
}
function changingHook(b: Edwin) {
  Ed.setWindowBuffer(b); E.current = b;
  L.call('%with-current-buffer', [b, evaluate(`(lambda () (setq-local after-change-functions
    (list (lambda (beg end n) (save-excursion (goto-char 1) (delete-char 1) (insert "!"))))))`)]);
}

test('closing and reopening the same source cannot reuse an acknowledged ordinary sequence', async t => {
  const id = 'reopen.txt', first = await open(id, 'abc', 0);
  t.after(() => Ed.sync.close(id));
  Ed.applyOps(first, [[0, '', 'A']], 'local');
  const original = last('edit', id);
  receive({ t: 'ack', buf: id, seq: original.seq, ver: 1 });
  Ed.sync.close(id);
  const second = await open(id, 'Aabc', 1);
  Ed.applyOps(second, [[2, '', 'B']], 'local');
  const next = last('edit', id);
  receive({ t: 'ack', buf: id, seq: original.seq, ver: 1 });
  assert.equal(String(second.sync.sverText), 'Aabc', 'a delayed acknowledgment cannot commit new local text');
  assert.notEqual(next.seq, original.seq);
  receive({ t: 'ack', buf: id, seq: next.seq, ver: 2 });
  assert.equal(second.text, 'AaBbc'); assert.equal(second.sver, 2);
});

test('an ACK at any version but the next cannot certify its optimistic batch', async t => {
  const id = 'old-ack.txt', b = await open(id, 'abc', 1);
  t.after(() => Ed.sync.close(id));
  const old = last('open', id), view = Ed.makeExcerptList('ack range', [{ source: b, start: 0, end: 2 }]);
  Ed.applyOps(b, [[3, '', 'X']], 'local');
  receive({ t: 'ack', buf: id, seq: last('edit', id).seq, ver: 1 });
  assert.notEqual(last('open', id), old, 'ask for authoritative text rather than recording a duplicate version');
  assert.equal(last('open', id).since, undefined);
  snapshot(id, 'abc', 1);
  assert.equal(b.text, 'abc'); assert.equal(view.text, '[unavailable]');
});

test('replacement snapshots install authoritative characters without modifying hooks', async t => {
  const id = 'snap-hooks.txt', b = await open(id, 'abc', 0);
  t.after(() => Ed.sync.close(id));
  changingHook(b); reconnect(t); snapshot(id, 'abd', 1);
  // An ordinary splice invalidates the flat cache; all prior characters must still be authoritative.
  Ed.setLocal(b, 'after-change-functions', L.NIL);
  Ed.applyOps(b, [[3, '', 'X']], 'local');
  assert.equal(b.text, 'abdX');
});

test('an ordinary replica change hook that rewrites source text requires a fresh snapshot', async t => {
  const id = 'ordinary-hooks.txt', b = await open(id, 'abc', 0);
  t.after(() => Ed.sync.close(id));
  const view = Ed.makeExcerptList('hook range', [{ source: b, start: 1, end: 2 }]);
  const old = last('open', id);
  assert.equal(typeof Ed.hooks.guardShared(b), 'function');
  changingHook(b);
  receive({ t: 'edits', buf: id, ver: 1, ops: [[2, 'c', 'd']], by: { kind: 'frame', cid: 'peer' } });
  assert.notEqual(last('open', id), old, 'the changed replica must not resume at the new version');
  assert.equal(last('open', id).since, undefined);
  assert.equal(Ed.hooks.guardShared(b), null);
  await assert.rejects(Ed.sync.prepareProjectionSave(b));
  snapshot(id, 'abd', 1);
  assert.equal(view.text, '[unavailable]'); assert.equal(b.text, 'abd');
});

test('a full snapshot retires unreplayable raw occurrences even when optimistic text can be retained', async t => {
  const id = 'identical.txt', b = await open(id, 'raw', 0);
  t.after(() => Ed.sync.close(id));
  const view = Ed.makeExcerptList('raw range', [{ source: b, start: 0, end: 2 }]);
  Ed.applyOps(b, [[3, '', 'X']], 'local');
  reconnect(t); snapshot(id, 'raw', 0);
  receive({ t: 'ack', buf: id, seq: last('edit', id).seq, ver: 1 });
  assert.equal(b.text, 'rawX'); assert.equal(view.text, '[unavailable]');
  assert.equal(view.excerptList.location(0), null);
});

test('equal text at a later version sets the unacknowledged edit aside and retires raw occurrences', async t => {
  const id = 'identical-later.txt', b = await open(id, 'raw', 0), kept: { buf: string; copy: Edwin; why: string; base: string }[] = [];
  const off = Ed.sync.on('kept-aside', (e: typeof kept[number]) => { kept.push(e); });
  t.after(() => { if (typeof off === 'function') off(); Ed.sync.close(id); });
  const view = Ed.makeExcerptList('later raw range', [{ source: b, start: 0, end: 2 }]);
  Ed.applyOps(b, [[3, '', 'X']], 'local');
  const edits = sent.filter(m => m.t === 'edit' && m.buf === id).length;
  reconnect(t); snapshot(id, 'raw', 2); // the missing history can hold our edit and its deletion
  assert.equal(b.text, 'raw'); assert.equal(sent.filter(m => m.t === 'edit' && m.buf === id).length, edits, 'the edit is not sent again');
  assert.deepEqual(kept.map(k => [k.buf, k.why, k.base]), [[id, 'snapshot', 'raw']]);
  assert.equal(kept[0].copy.text, 'rawX');
  assert.equal(view.text, '[unavailable]'); assert.equal(view.excerptList.location(0), null);
});

test('a fresh open cannot certify the old bytes with opened alone', async t => {
  const id = 'unproven-open.txt', b = await open(id, 'abc', 0);
  t.after(() => Ed.sync.close(id));
  const view = Ed.makeExcerptList('open range', [{ source: b, start: 0, end: 2 }]);
  reconnect(t);
  const resumed = last('open', id);
  receive({ t: 'opened', buf: id, rid: resumed.rid, ver: 1, incarnation: 'inc-1' }); // missing replay
  const fresh = last('open', id);
  assert.notEqual(fresh.rid, resumed.rid); assert.equal(fresh.since, undefined);
  receive({ t: 'opened', buf: id, rid: fresh.rid, ver: 0, incarnation: 'inc-1' }); // no snapshot
  assert.equal(Ed.hooks.guardShared(b), null);
  assert.equal(view.text, '[unavailable]');
  snapshot(id, 'abc', 0);
  assert.equal(typeof Ed.hooks.guardShared(b), 'function');
});
