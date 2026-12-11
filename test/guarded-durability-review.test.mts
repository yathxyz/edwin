import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Socket } from 'node:net';
import path from 'node:path';
import { before, test, type TestContext } from 'node:test';
import { Buffers, type SBuf } from '../server/buffers.mts';
import { Authority } from '../server/paths.mts';
import { Client } from '../server/session.mts';
import type { GuardedEditMsg, Op } from '../server/proto.mts';
import type { Server } from '../server/main.mts';
import { makeDir, type Msg } from './edit-client.mts';
import { startEdwin, type Edwin } from './headless.mts';

let Ed: Edwin;
before(async () => { ({ Ed } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' })); });

// Real buffers, ropes, journals, subscribers and file policy; no listening daemon.
async function fixture(t: TestContext) {
  const dir = makeDir(), file = path.join(dir.dirs.notes, 'durable.md');
  fs.writeFileSync(file, 'abc\n');
  const registry = () => new Buffers({ Ed, auth: new Authority(dir.cfg), stateDir: dir.dirs.state, log: { error() {}, info() {}, warn() {}, debug() {} } });
  let buffers = registry();
  t.after(async () => { await buffers.shutdown(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const sb = buffers.resolve(file) as SBuf;
  async function subscriber(cid: string) {
    const messages: Msg[] = [], send = (m: Msg) => { messages.push(m); };
    const client = new Client({ buffers, log: buffers.log } as Server, new Socket());
    clearTimeout(client.helloTimer); clearInterval(client.pinger);
    client.cid = cid; client.kind = 'frame'; client.device = cid;
    client.caps = { guardedEdit: true, writerIdentity: true };
    client.send = client.sendBulk = client.sendBulkish = send;
    await buffers.open(client, { buf: sb.id }, { rid: 'open' });
    return { client, messages };
  }
  const a = await subscriber('aaaabbbb'), peer = await subscriber('bbbbcccc');
  const ops: Op[] = [[1, 'b', 'XX'], [2, 'X', 'YZ']]; // the second splice revisits the first
  const guarded = (): Promise<number> => buffers.seq.guardedEdit(a.client, {
    t: 'guarded-edit', buf: sb.id, rid: '1', incarnation: sb.incarnation, base: sb.ver, ops, undo: { g: 'guarded-1' },
  } satisfies GuardedEditMsg);
  return { buffers, sb, a, peer, ops, guarded, file,
    async restart() { await buffers.shutdown(); buffers = registry(); await buffers.reload(); return buffers.get(sb.id); },
  };
}

test('guarded preflight rejects a later splice without a journal line or a partial rope', async t => {
  const { sb, a, peer, guarded } = await fixture(t), journal = sb.journal!.file;
  const prefix = fs.readFileSync(journal);
  const check = Ed.hooks.checkEdit;
  t.after(() => { Ed.hooks.checkEdit = check; });
  Ed.hooks.checkEdit = (b: Edwin, pos: number, del: number, ins: string) => {
    if (b === sb.ed && ins === 'YZ') throw new Error('test change policy');
    check?.(b, pos, del, ins);
  };
  await assert.rejects(guarded(), /test change policy/);
  assert.deepEqual({ text: sb.text, ver: sb.ver }, { text: 'abc\n', ver: 0 });
  assert.deepEqual(fs.readFileSync(journal), prefix);
  for (const { messages } of [a, peer]) assert.ok(!messages.some(m => m.t === 'edits'));
});

test('throwing observer sees the whole durable guarded batch, never an intermediate edit', async t => {
  const { sb, a, peer, guarded, ops, restart } = await fixture(t);
  const observations: unknown[] = [];
  sb.owner.hooks.afterBatch = () => { throw new Error('test publication observer failure'); };
  const edited = Ed.hooks.edited;
  t.after(() => { Ed.hooks.edited = edited; });
  Ed.hooks.edited = (b: Edwin, ...args: unknown[]) => {
    if (b !== sb.ed) return edited?.(b, ...args);
    observations.push([sb.text, sb.ver, sb.history.entries.get(sb.ver)?.ops]);
    throw new Error('test observer failure');
  };
  const marker = new Ed.Marker(null, null, 'after').set(sb.ed, 3);
  assert.equal(await guarded(), 1);
  assert.deepEqual(observations, [['aXYZc\n', 1, ops]]);
  assert.equal(marker.pos, 5);
  for (const { messages } of [a, peer]) assert.deepEqual(messages.filter(m => m.t === 'edits').map(m => [m.ver, m.ops]), [[1, ops]]);
  const recovered = await restart();
  assert.deepEqual([recovered.text, recovered.ver], ['aXYZc\n', 1]);
});

for (const kind of ['ordinary', 'guarded']) for (const rollback of ['truncate', 'sync'])
  test(`${kind}: failed rollback ${rollback} quarantines the journal across save, revert and restart`, async t => {
    const { buffers, sb, a, peer, guarded, restart, file } = await fixture(t);
    await buffers.seq.edit(a.client, sb, { seq: 1, base: 0, ops: [[3, '', '!']], undo: undefined });
    const journal = sb.journal!, fd = journal.fd, sync = fs.fdatasyncSync, truncate = fs.ftruncateSync;
    const failed = () => { throw Object.assign(new Error('device I/O error'), { code: 'EIO' }); };
    fs.fdatasyncSync = f => f === fd ? failed() : sync(f);
    fs.ftruncateSync = (f, n) => f === fd && rollback === 'truncate' ? failed() : truncate(f, n);
    let error: unknown;
    try {
      await (kind === 'guarded' ? guarded() : buffers.seq.edit(a.client, sb, { seq: 2, base: 1, ops: [[0, '', '?']], undo: undefined }));
    } catch (e) { error = e; }
    finally { fs.fdatasyncSync = sync; fs.ftruncateSync = truncate; }
    assert.match(String(error), /outcome unknown/i);
    assert.equal((error as NodeJS.ErrnoException).code, 'recovery_required');
    for (const { messages } of [a, peer]) {
      assert.match(messages.findLast(m => m.t === 'meta')?.readOnly ?? '', /recovery required/i);
      assert.match(messages.findLast(m => m.t === 'msg')?.text ?? '', /outcome unknown/i);
    }
    const evidence = fs.readFileSync(journal.file);
    await assert.rejects(guarded(), /recovery required/i);
    assert.throws(() => Ed.editText(sb.ed, 0, 0, '!'), /recovery required/i);
    assert.throws(() => buffers.kill(sb), /recovery required/i);
    for (const op of [() => buffers.save(sb), () => buffers.save(sb, undefined, { automatic: true }), () => buffers.revert(sb)])
      await assert.rejects(op(), /recovery required/i);
    assert.equal(fs.readFileSync(file, 'utf8'), 'abc\n');
    assert.deepEqual(fs.readFileSync(journal.file), evidence);
    const recovered = await restart();
    assert.deepEqual([recovered.text, recovered.ver], ['abc!\n', 1], 'replay stops at the last proven durable prefix');
    assert.match(String(recovered.readOnly), /recovery required/i);
    await assert.rejects(recovered.owner.save(recovered), /recovery required/i);
    assert.deepEqual(fs.readFileSync(journal.file), evidence);
  });

for (const suffix of ['', '{"t":"b"', JSON.stringify({ t: 'b', ver: 2, by: { kind: 'server' }, ops: [[0, '', '?']] }) + '\n'])
  test(`restart rolls back an interrupted append (${suffix === '' ? 'empty' : suffix.endsWith('\n') ? 'whole line' : 'partial line'}) before granting writes`, async t => {
    const { sb, buffers, a, restart } = await fixture(t);
    await buffers.seq.edit(a.client, sb, { seq: 1, base: 0, ops: [[3, '', '!']], undo: undefined });
    const file = sb.journal!.file, committed = fs.readFileSync(file);
    // SIGKILL after the intent landed, before the ack or an I/O error report.
    fs.writeFileSync(file + '.pending', `append:${committed.length}`);
    fs.appendFileSync(file, suffix);
    const recovered = await restart();
    assert.deepEqual([recovered.text, recovered.ver], ['abc!\n', 1]);
    assert.ok(!recovered.readOnly);
    assert.deepEqual(fs.readFileSync(file), committed);
    assert.equal(fs.existsSync(file + '.pending'), false);
  });

for (const commit of ['before marker open', 'after marker open', 'after inspection'] as const)
  test(`live recovery never rolls back the writer's draft: commit ${commit}`, async t => {
    const { sb, buffers, restart } = await fixture(t);
    const writer = sb.journal!, marker = writer.file + '.pending';
    const reader = new Buffers({ Ed, auth: buffers.auth, stateDir: buffers.stateDir, log: buffers.log, inspect: true });
    const read = fs.readFileSync, unlink = fs.unlinkSync;
    assert.throws(() => new Buffers({ Ed, auth: buffers.auth, stateDir: buffers.stateDir, log: buffers.log }), /already have a writer/);
    let inspection: Promise<void> | undefined, inspecting = false, cleared = false;
    // Pause the real append after fdatasync. reload enters its first journal synchronously.
    // Move the writer's unlink to either side of the reader's open, or leave it until after replay.
    const remove = t.mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
      if (file !== marker || inspecting) return unlink(file);
      inspecting = true;
      if (commit === 'before marker open') { unlink(file); cleared = true; }
      const capture = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        const bytes = read(...args);
        if (args[0] === marker && commit === 'after marker open' && !cleared) { unlink(file); cleared = true; }
        return bytes;
      });
      try { inspection = reader.reload(); } finally { capture.mock.restore(); }
      if (!cleared) unlink(file);
    });
    let observed: string;
    try {
      writer.appendSynced({ t: 'b', ver: 1, cid: null, seq: null, by: { kind: 'server' }, ops: [[0, '', 'draft: ']], at: 1 });
      assert.ok(inspection); await inspection;
      observed = reader.get(sb.id).text;
    } finally { remove.mock.restore(); await reader.shutdown(); }
    const recovered = await restart();
    assert.deepEqual([recovered.text, recovered.ver, recovered.readOnly], ['draft: abc\n', 1, false]);
    assert.equal(observed, commit === 'after inspection' ? 'abc\n' : 'draft: abc\n');
  });
