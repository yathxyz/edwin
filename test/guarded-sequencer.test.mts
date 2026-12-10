import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import type { ClientOptions, Msg, TestDir } from './edit-client.mts';
import type { GuardedEditMsg, Op } from '../server/proto.mts';

const buf = '~/guarded.md';
const text = 'abc 🍏\n```\nprose\n';
const edits = (m: Msg) => m.t === 'edits' && m.buf === buf;
const reply = (c: EditClient, rid: string) => c.next(m => m.rid === rid && (m.t === 'result' || m.t === 'error'));
const send = (c: EditClient, ...frames: Msg[]) => c.sock.write(frames.map(m => JSON.stringify(m) + '\n').join(''));
const guard = (rid: string, incarnation: string, base: number, ops: Op[]): GuardedEditMsg =>
  ({ t: 'guarded-edit', rid, buf, incarnation, base, ops, undo: { g: 'guard:' + rid } });
async function snapshot(c: EditClient, guarded = true): Promise<Msg> {
  const rid = c.newRid();
  c.send({ t: 'open', rid, buf });
  const snap = await c.next(m => m.rid === rid);
  assert.equal(snap.t, 'snap', JSON.stringify(snap));
  const opened = await c.next(m => m.rid === rid);
  assert.equal(opened.t, 'opened');
  assert.equal(opened.ver, snap.ver);
  assert.equal(opened.incarnation, snap.meta.incarnation);
  assert.equal(typeof opened.incarnation, guarded ? 'string' : 'undefined');
  return snap;
}
function journal(dir: TestDir): string {
  const folder = path.join(dir.dirs.state, 'buffers');
  for (const name of fs.readdirSync(folder)) if (name.endsWith('.jsonl')) {
    const data = fs.readFileSync(path.join(folder, name), 'utf8');
    if (JSON.parse(data.slice(0, data.indexOf('\n'))).id === buf) return data;
  }
  throw new Error('test source has no journal');
}
async function fixture(t: TestContext, env?: Record<string, string>) {
  const dir = makeDir(), clients: EditClient[] = [];
  const file = path.join(dir.dirs.home, 'guarded.md');
  fs.writeFileSync(file, text);
  let child: Awaited<ReturnType<typeof startEdwind>> | undefined;
  t.after(async () => {
    for (const c of clients) if (!c.closed) c.close();
    if (child) await stopEdwind(child);
    fs.rmSync(dir.root, { recursive: true, force: true });
  });
  child = await startEdwind(dir, { env });
  return {
    dir, file,
    async restart() { await stopEdwind(child!); child = await startEdwind(dir); },
    async connect({ kind = 'frame', ...opts }: ClientOptions = {}, negotiated = true) {
      const c = new EditClient(dir.cfg.socket, { kind, ...opts });
      clients.push(c);
      await c.connect();
      const welcome = await c.hello({ caps: negotiated ? { guardedEdit: true } : {} });
      assert.equal(welcome.t, 'welcome');
      assert.equal(welcome.caps.guardedEdit, kind === 'frame' && negotiated ? true : undefined);
      return c;
    },
  };
}

test('guarded duplicates, lost reply and replay deliver one exact sequenced batch and undo group', async t => {
  const f = await fixture(t), a = await f.connect(), peer = await f.connect();
  const start = await snapshot(a);
  assert.equal((await snapshot(peer)).meta.incarnation, start.meta.incarnation);
  const prefix = journal(f.dir);
  const msg = guard('write', start.meta.incarnation, 0, [[0, 'a', 'XY'], [3, 'c', 'C']]);
  send(a, msg, msg); // both requests outstanding before either result is delivered
  const first = await a.next(m => edits(m) || m.rid === msg.rid);
  assert.deepEqual(first, { t: 'edits', buf, ver: 1, ops: msg.ops, undo: msg.undo, guarded: true,
    by: { kind: 'frame', cid: a.cid, device: a.device } });
  const receipt = { t: 'result', rid: msg.rid, value: { ver: 1 } };
  assert.deepEqual(await reply(a, msg.rid), receipt);
  assert.deepEqual(await reply(a, msg.rid), receipt);
  assert.deepEqual(await peer.next(edits), first);
  const committed = journal(f.dir);
  assert.ok(committed.startsWith(prefix));
  assert.deepEqual(JSON.parse(committed.slice(prefix.length)).undo, msg.undo);
  assert.equal((await peer.request(guard('peer', start.meta.incarnation, 0, [[0, '', '?']]))).code, 'stale_base');
  send(a, { ...msg, ops: [[0, 'a', 'reuse']] });
  assert.equal((await reply(a, msg.rid)).code, 'bad_request');
  // Lose the response to a second write: only the observing peer reads the frames it produced.
  const lost = guard('lost', start.meta.incarnation, 1, [[2, 'b', 'B']]);
  a.send(lost);
  const second = await peer.next(edits);
  assert.equal(second.ver, 2);
  a.close();
  const reconnected = await f.connect({ cid: a.cid, device: a.device });
  const resume = reconnected.newRid();
  reconnected.send({ t: 'open', rid: resume, buf, since: 1, incarnation: start.meta.incarnation });
  assert.deepEqual(await reconnected.next(m => edits(m) || m.rid === resume), second);
  assert.equal((await reconnected.next(m => m.rid === resume)).ver, 2);
  reconnected.send(lost);
  assert.deepEqual(await reply(reconnected, lost.rid), { t: 'result', rid: lost.rid, value: { ver: 2 } });
  assert.equal((await snapshot(reconnected)).text, 'XYBC' + text.slice(3));
  const undid = await reconnected.call('undo', [], {}, buf);
  assert.deepEqual(undid.value, { buf, ver: 3, partial: false });
  const inverse = await peer.next(edits);
  assert.equal(inverse.undo.of, lost.undo.g);
  assert.equal((await snapshot(reconnected)).text, 'XYbC' + text.slice(3));
  assert.deepEqual(journal(f.dir).slice(prefix.length).trimEnd().split('\n').map(l => JSON.parse(l).ver), [1, 2, 3]);
});

test('the exact revision is rechecked after a thread flush, and a new subscription cannot inherit a queued write', async t => {
  const f = await fixture(t), a = await f.connect();
  const { meta: { incarnation } } = await snapshot(a);
  const at = text.indexOf('```');
  const held = 'held-delete', listed = 'list-holds', changed = guard('guarded-race', incarnation, 0, [[at, '', 'not in prose']]);
  send(a, { t: 'call', rid: held, form: `(goto-char ${at + 1}) (delete-char 3) 'deleted`, buf },
    { t: 'call', rid: listed, cmd: 'thread-list' }, changed);
  assert.deepEqual((await reply(a, listed)).value.find((th: Msg) => th.rid === held)?.held, [buf]);
  assert.equal((await reply(a, held)).value, 'deleted');
  assert.equal((await reply(a, changed.rid)).code, 'stale_base');
  assert.deepEqual((await a.next(edits)).ops, [[at, '```', '']]);
  const holdAgain = 'held-without-edit', reopened = 'different-subscription';
  const queued = guard('queued', incarnation, 1, [[0, '', 'not authorized']]);
  send(a, { t: 'call', rid: holdAgain, form: '(buffer-size)', buf }, queued,
    { t: 'close', buf }, { t: 'open', rid: reopened, buf, since: 1, incarnation });
  assert.equal((await a.next(m => m.rid === reopened)).incarnation, incarnation);
  assert.equal((await reply(a, holdAgain)).t, 'result');
  assert.equal((await reply(a, queued.rid)).code, 'no_buffer');
  const head = await snapshot(a);
  assert.equal(head.ver, 1);
  assert.equal(head.text, text.replace('```', ''));
});

test('guarded write needs negotiation, the source subscription and write authority after a hold', async t => {
  const f = await fixture(t), a = await f.connect(), stranger = await f.connect();
  const old = await f.connect({}, false), cli = await f.connect({ kind: 'cli' });
  const { meta: { incarnation } } = await snapshot(a);
  await snapshot(old, false); await snapshot(cli, false);
  const request = guard('authority', incarnation, 0, [[0, '', '?']]);
  for (const c of [old, cli]) assert.equal((await c.request(request)).code, 'bad_request');
  if (process.platform !== 'win32') {
    // The source is still subscribed, but its path now resolves to a refused target.
    const refused = path.join(f.dir.dirs.home, '.ssh', 'refused.md'), backup = f.file + '.backup';
    fs.mkdirSync(path.dirname(refused), { recursive: true });
    fs.writeFileSync(refused, text);
    fs.renameSync(f.file, backup);
    fs.symlinkSync(refused, f.file);
    assert.equal((await a.request(request)).code, 'refused_path');
    fs.unlinkSync(f.file);
    fs.renameSync(backup, f.file);
  }
  assert.equal((await stranger.request(request)).code, 'no_buffer');
  send(a, { t: 'call', rid: 'make-read-only', buf, form: '(set-buffer-read-only! #t)' }, request);
  assert.equal((await reply(a, 'make-read-only')).t, 'result');
  assert.equal((await reply(a, request.rid)).code, 'read_only');
  const immut = await snapshot(a);
  assert.equal(immut.text, text);
  assert.equal(immut.ver, 0);

  a.send({ t: 'call', rid: 'debug', form: '(car 5)' });
  const view = await a.next(m => m.t === 'display' && /^name:\*Backtrace \d+\*$/.test(m.buf));
  const opened = await a.open(view.buf);
  assert.equal(opened.error, null);
  const privateWrite = { ...request, buf: view.buf, base: opened.ver, incarnation: opened.meta!.incarnation };
  assert.equal((await stranger.open(view.buf)).error?.code, 'no_buffer');
  assert.equal((await stranger.request(privateWrite)).code, 'no_buffer');
  assert.equal((await a.request(privateWrite)).code, 'read_only');
});

test('validation is all-or-none: exact deleted strings, UTF-16 gaps, and no modifying hooks', async t => {
  const f = await fixture(t), a = await f.connect();
  const { meta: { incarnation } } = await snapshot(a);
  const before = journal(f.dir);
  const bad = guard('bad', incarnation, 0, [[0, 'a', 'XY'], [3, 'not c', 'changed']]);
  assert.equal((await a.request(bad)).code, 'bad_edit');
  const split = guard('surrogate', incarnation, 0, [[text.indexOf('🍏') + 1, '', 'split']]);
  assert.equal((await a.request(split)).code, 'bad_edit');
  assert.equal(journal(f.dir), before);
  assert.equal((await snapshot(a)).text, text);

  const hooks = await a.request({ t: 'call', buf, form: "(add-hook! 'before-change-functions (lambda (beg end) (goto-char beg) (insert \"!\")))" });
  assert.equal(hooks.error, undefined);
  assert.deepEqual((await a.request(guard('checked', incarnation, 0, [[0, 'a', 'A']]))).value, { ver: 1 });
  assert.equal((await snapshot(a)).text, 'A' + text.slice(1));

  const peer = await f.connect();
  await snapshot(peer);
  const contenders = [guard('left', incarnation, 1, [[1, '', 'L']]), guard('right', incarnation, 1, [[1, '', 'R']])];
  const results = await Promise.all([a.request(contenders[0]), peer.request(contenders[1])]);
  const winner = results.findIndex(r => r.t === 'result');
  assert.notEqual(winner, -1);
  assert.deepEqual(results[winner].value, { ver: 2 });
  assert.equal(results[1 - winner].code, 'stale_base');
  assert.equal((await snapshot(peer)).text, 'A' + contenders[winner].ops[0][2] + text.slice(1));
});

test('incarnation changes over restart and kill; an old resume receives a fresh physical snapshot', async t => {
  const f = await fixture(t), a = await f.connect();
  const { meta: { incarnation } } = await snapshot(a);
  const first = guard('persisted', incarnation, 0, [[0, 'a', 'A']]);
  a.send(first);
  assert.deepEqual((await reply(a, first.rid)).value, { ver: 1 });
  a.close(); await f.restart();
  const b = await f.connect({ cid: a.cid });
  const resume = b.newRid();
  b.send({ t: 'open', rid: resume, buf, since: 0, incarnation });
  const snap = await b.next(m => edits(m) || m.rid === resume);
  assert.equal(snap.t, 'snap'); // Never apply history of another incarnation to old projections.
  assert.equal(snap.text, 'A' + text.slice(1));
  assert.equal(snap.ver, 1);
  const reopened = await b.next(m => m.rid === resume);
  assert.equal(reopened.incarnation, snap.meta.incarnation);
  assert.notEqual(reopened.incarnation, incarnation);
  assert.equal((await b.request(guard('same-version', incarnation, 1, [[0, 'A', 'bad']]))).code, 'stale_base');
  assert.equal((await b.call('kill-buffer', [], {}, buf)).value, true);
  const fresh = await snapshot(b);
  assert.equal(fresh.ver, 0);
  assert.notEqual(fresh.meta.incarnation, reopened.incarnation);
  assert.equal(fs.readFileSync(f.file, 'utf8'), text);
  b.send(first);
  assert.equal((await reply(b, first.rid)).code, 'stale_base');
});

test('partial journal failure refuses every copy without edits, text, marker or version changes', async t => {
  const f = await fixture(t, { EDWIND_FAULT: 'enospc-journal-partial' }), a = await f.connect(), peer = await f.connect();
  const { meta: { incarnation } } = await snapshot(a);
  await snapshot(peer);
  const marker = await a.request({ t: 'call', buf, form: '(define guard-marker (copy-marker 2)) (marker-position guard-marker)' });
  assert.equal(marker.value, '2');
  const before = journal(f.dir);
  const msg = guard('failed', incarnation, 0, [[0, 'abc', 'A'], [1, ' ', ':']]);
  send(a, msg, msg);
  for (let i = 0; i < 2; i++) {
    const error = await a.next(m => edits(m) || m.rid === msg.rid);
    assert.equal(error.code, 'read_only');
    assert.match(error.msg, /ENOSPC/);
  }
  const observed = await snapshot(peer);
  assert.equal(observed.ver, 0);
  assert.equal(observed.text, text);
  assert.match(observed.meta.readOnly, /ENOSPC/);
  assert.equal(peer.queue.some(edits), false);
  assert.equal((await a.request({ t: 'call', buf, form: '(marker-position guard-marker)' })).value, '2');
  assert.equal(journal(f.dir), before);
  a.close(); peer.close(); await f.restart();
  const b = await f.connect();
  assert.equal((await snapshot(b)).text, text);
  assert.equal((await b.call('undo', [], {}, buf)).value, false);
});

test('dedup result eviction does not let an old request mutate its original base', async t => {
  const f = await fixture(t), a = await f.connect();
  const { meta: { incarnation } } = await snapshot(a);
  for (let v = 0; v <= 1024; v++) {
    const change = guard('evict-' + v, incarnation, v, [[0, v % 2 ? 'A' : 'a', v % 2 ? 'a' : 'A']]);
    a.send(change);
    assert.equal((await a.next(edits)).ver, v + 1);
    assert.deepEqual((await reply(a, change.rid)).value, { ver: v + 1 });
  }
  const old = guard('evict-0', incarnation, 0, [[0, 'a', 'A']]);
  const kept = guard('evict-1', incarnation, 1, [[0, 'A', 'a']]);
  send(a, old, kept);
  assert.equal((await reply(a, old.rid)).code, 'stale_base');
  assert.deepEqual((await reply(a, kept.rid)).value, { ver: 2 });
  assert.equal((await snapshot(a)).ver, 1025);
  assert.equal(a.queue.some(edits), false);
});
