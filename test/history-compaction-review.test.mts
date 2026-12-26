import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import type { EdwindChild } from './edit-client.mts';
import type { JournalHeader, JournalLine } from '../server/journal.mts';
import type { Op } from '../server/proto.mts';

async function waitForFile(file: string, child: EdwindChild): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(file)) {
    assert.ok(child.exitCode === null && !child.signalCode && Date.now() < deadline, `compaction did not reach its gate:\n${child.logs}`);
    await delay(10);
  }
}

test('compaction keeps acknowledging writes, moves and anchors while staging and recovers them after a crash', { timeout: 60000 }, async () => {
  const dir = makeDir();
  const from = '~/before.md', to = '~/after.md', source = path.join(dir.dirs.home, 'before.md');
  const initial = 'A😀β line\n', anchorPos = initial.indexOf('β');
  const journalDir = path.join(dir.dirs.state, 'buffers');
  const ready = path.join(journalDir, '.compact-ready'), release = path.join(journalDir, '.compact-release');
  const seeded = 10002, old = Date.now() - 2 * 24 * 60 * 60 * 1000;
  let child: EdwindChild | undefined, client: EditClient | undefined;
  const connect = async (): Promise<EditClient> => {
    const c = new EditClient(dir.cfg.socket, { kind: 'frame' });
    client = c;
    await c.connect(); assert.equal((await c.hello()).t, 'welcome');
    return c;
  };
  try {
    fs.writeFileSync(source, initial);
    child = await startEdwind(dir);
    const first = await connect();
    assert.equal((await first.open(from)).text, initial);
    assert.deepEqual((await first.call('anchor-add', [from, anchorPos, 'prefix', 'prefix'])).value, { id: 'prefix', pos: anchorPos });
    first.close(); await stopEdwind(child);

    const name = fs.readdirSync(journalDir).find(f => /^[a-f0-9]+\.jsonl$/.test(f));
    assert.ok(name);
    const file = path.join(journalDir, name);
    const lines = Array.from({ length: seeded }, (_, i) => JSON.stringify({
      t: 'b', ver: i + 1, cid: null, seq: null, by: { kind: 'server' }, ops: [[0, '', 'x']], at: old + i,
    }) + '\n');
    fs.appendFileSync(file, lines.join(''));
    const oldHead = 'x'.repeat(seeded) + initial;

    child = await startEdwind(dir, { env: { EDWIND_FAULT: 'hold-compact' } });
    const during = await connect();
    assert.equal((await during.open(from)).text, oldHead);
    const rid = during.newRid();
    during.send({ t: 'save', rid, buf: from });
    await waitForFile(ready, child); // The exact durable prefix is captured; the worker has yet to read it.
    const headerBefore = fs.readFileSync(file, 'utf8').split('\n', 1)[0];
    const insert = '𐐷new ';
    const ack = await during.edit(from, seeded, [[0, '', insert]], { g: 'while-compacting' });
    assert.equal(ack.t, 'ack'); assert.equal(ack.ver, seeded + 1);
    assert.equal((await during.call('rename-file', [{ src: from, dst: to }])).t, 'result');
    const tailPos = seeded + anchorPos + insert.length + 1;
    assert.deepEqual((await during.call('anchor-add', [to, tailPos, 'tail', 'tail'])).value, { id: 'tail', pos: tailPos });
    assert.ok(!during.queue.some(m => m.rid === rid), 'the save is still waiting for compaction');
    const beforeCutover = fs.readFileSync(file, 'utf8');
    assert.ok(beforeCutover.startsWith(headerBefore + '\n'), 'the original journal is still active');
    assert.ok(beforeCutover.includes(insert), 'the acknowledged edit is on disk before staging resumes');

    fs.writeFileSync(release, '');
    const saved = await during.next(m => m.rid === rid);
    assert.equal(saved.t, 'result', JSON.stringify(saved));
    assert.equal(saved.value.saved, true);
    during.seqs.set(to, ack.seq); // Sequence numbers follow the buffer incarnation, not the old path.
    const after = await during.edit(to, seeded + 1, [[0, '', '>']]);
    assert.equal(after.t, 'ack'); assert.equal(after.ver, seeded + 2);
    const records = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l)) as [JournalHeader, ...JournalLine[]];
    const [header, ...body] = records;
    assert.equal(header.base.ver, 2, 'compaction actually advanced the durable base');
    assert.equal(header.id, from, 'the worker used the metadata at the captured prefix');
    assert.deepEqual(body.filter(l => l.t === 'mv').map(l => l.id), [to], 'the durable rename crossed cutover');
    const prefix = body.find(l => l.t === 'a');
    assert.equal(prefix?.ver, seeded, 'the durable head checkpoint is current at the captured prefix');
    assert.equal(prefix?.anchors[0]?.pos, anchorPos + seeded);
    const edits = body.filter(l => l.t === 'b').filter(l => l.ver > seeded);
    assert.deepEqual(edits.map(l => l.ver), [seeded + 1, seeded + 2]);
    assert.equal(edits[0]?.undo?.g, 'while-compacting');

    await stopEdwind(child, 'SIGKILL'); during.close();
    child = await startEdwind(dir);
    const reopened = await connect(), loaded = await reopened.open(to);
    assert.equal(loaded.text, '>' + insert + oldHead);
    assert.equal(loaded.ver, seeded + 2);
    assert.equal(loaded.meta?.readOnly, false);
    assert.deepEqual(loaded.meta?.anchors, [
      { id: 'prefix', pos: tailPos, label: 'prefix' }, { id: 'tail', pos: tailPos + 1, label: 'tail' },
    ]);
    assert.equal((await reopened.open(from)).moved, to);
  } finally {
    client?.close();
    if (child) await stopEdwind(child, 'SIGKILL');
    fs.rmSync(dir.root, { recursive: true, force: true });
  }
});

test('a command of which edwind no longer keeps the beginning is not undone in part, also after compaction and a restart', { timeout: 60000 }, async () => {
  const dir = makeDir(), id = '~/cut.md', source = path.join(dir.dirs.home, 'cut.md');
  const journalDir = path.join(dir.dirs.state, 'buffers'), old = Date.now() - 2 * 24 * 60 * 60 * 1000;
  let child: EdwindChild | undefined, client: EditClient | undefined;
  const connect = async () => {
    child = await startEdwind(dir); client = new EditClient(dir.cfg.socket, { kind: 'frame' });
    await client.connect(); await client.hello();
    return client;
  };
  const stop = async () => { client!.close(); await stopEdwind(child!); };
  try {
    fs.writeFileSync(source, '\n');
    await (await connect()).open(id); await stop();
    const file = path.join(journalDir, fs.readdirSync(journalDir).find(f => /^[a-f0-9]+\.jsonl$/.test(f))!);
    // The writer typed "one" in two parts. edwind keeps 10,000 old versions, and with them only the second part.
    const by = { kind: 'cli', cid: 'writer' }, typed: Op[] = [[0, '', 'o'], [1, '', 'ne']];
    fs.appendFileSync(file, Array.from({ length: 10_001 }, (_, i) => JSON.stringify({ t: 'b', ver: i + 1, at: old + i,
      ...i < 2 ? { cid: 'writer', seq: i + 1, by, undo: { g: 1 }, ops: [typed[i]] } : { cid: null, seq: null, by: { kind: 'server' }, ops: [[0, '', 'x']] } }) + '\n').join(''));
    const text = 'x'.repeat(9999) + 'one\n';
    const undo = async (c: EditClient) => {
      assert.equal((await c.open(id)).text, text);
      const r = await c.call('undo-writer', [{ cid: 'writer' }], {}, id);
      assert.equal(r.error, undefined); assert.equal(r.value, false); assert.equal(r.msg, 'No further undo information');
    };
    let c = await connect();
    await undo(c);
    assert.equal((await c.request({ t: 'save', buf: id })).value.saved, true);
    await stop();
    const header = JSON.parse(fs.readFileSync(file, 'utf8').split('\n', 1)[0]) as JournalHeader;
    assert.equal(header.base.ver, 1, 'compacted'); assert.deepEqual(header.cut, [['writer', 1]]);
    c = await connect(); await undo(c);
    // Nor when the rest of a command comes after its beginning went: edwind keeps 32 MiB of old versions.
    assert.equal((await c.call('undo', [], {}, id)).msg, 'No further undo information');
    const other = new EditClient(dir.cfg.socket); await other.connect(); await other.hello(); await other.open(id);
    let { ver } = await c.edit(id, 10_001, [[0, '', 'begun ']], { g: 7 });
    for (let i = 0; i < 6; i++) {
      const big = 'y'.repeat(3_000_000);
      for (const [g, op] of [['big', [0, '', big]], ['gone', [0, big, '']]] as [string, Op][]) {
        ({ ver } = await other.edit(id, ver, [op], { g: g + i }));
        await c.next(m => m.t === 'edits' && m.ver === ver); // edwind drops a client that is far behind
      }
    }
    other.close();
    assert.equal((await c.next(m => m.t === 'msg')).text, 'cut.md: your oldest changes can no longer be undone; only the latest ones are kept');
    ({ ver } = await c.edit(id, ver, [[0, '', 'late ']], { g: 7 })); assert.equal(ver, 10_015);
    const r = await c.call('undo', [], {}, id);
    assert.equal(r.value, false); assert.equal(r.msg, 'No further undo information; older changes are no longer kept');
    assert.equal((await c.open(id)).text, 'late begun ' + text);
    await stop();
  } finally {
    client?.close();
    if (child) await stopEdwind(child, 'SIGKILL');
    fs.rmSync(dir.root, { recursive: true, force: true });
  }
});
