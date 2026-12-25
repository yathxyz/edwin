// Crash safety (spec §16.1 edit-crash): SIGKILL under load with resend (R16.5), a journal torn at every byte
// offset (R16.6), and a full disk during save and journal append (R16.7, by fault injection: EDWIND_FAULT).
// CRASH_ROUNDS sets the number of kill points (default 1000, as R16.5 says; CRASH_SEED the generator seed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { edwindEnv, makeDir, readPrimitiveRegistry, startEdwind, stopEdwind, EditClient, LAUNCH, MAIN } from './edit-client.mts';
import { writeAtomic } from '../server/files.mts';
import { AgentAuthority, PrivateStore } from '../server/agent-files.mts';
import { openPromptWriter, PromptStoreBusy } from '../server/agent-startup.mts';
import { rng, randOp, Client as SimClient } from './ot-sim.mts';
import type { Msg } from './edit-client.mts';
import type { OTModule, Server, SimMsg } from './ot-sim.mts';

const require = createRequire(import.meta.url);
const OT = require('../src/ot.ts') as OTModule;
const { check, loadConfig, makeLog, Server: Daemon } = await import(MAIN) as typeof import('../server/main.mts');
const ROUNDS = Number(process.env.CRASH_ROUNDS || 1000);
const SEED = Number(process.env.CRASH_SEED || 7);
const quiet = makeLog('error');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const checkOk = (cfg: string) => { const lines: string[] = []; const ok = check(loadConfig(cfg), s => lines.push(s)); return { ok, lines }; };

/* A client of the real edwind with the replica logic of ot-sim's Client: local edits, inflight + queue,
   transformation of remote batches. The transport is the socket; reconnect() replays with open{since}. */
class LiveClient extends SimClient {
  declare buf: string; declare sockPath: string; declare conn: EditClient | null; declare versions: number[];
  declare trace?: string[]; declare replaying?: boolean; declare pumping?: Promise<void>; declare failure?: Error;
  private resume?: string;
  constructor(cid: string, buf: string, text: string, ver: number, sock: string) {
    super(cid, { text, ver, out: new Map() } as Server, []);
    this.buf = buf; this.sockPath = sock; this.conn = null; this.versions = [];
  }
  send() { if (this.conn) this.conn.send({ t: 'edit', buf: this.buf, base: this.inflight!.base, seq: this.inflight!.seq, ops: this.inflight!.ops, undo: this.inflight!.undo }); }
  take(m: Msg) {
    (this.trace ||= []).push(`${m.t}@${m.ver}${m.t === 'ack' ? ' seq ' + m.seq : ' by ' + (m.by && (m.by.cid || m.by.kind))}${this.replaying ? ' (replay)' : ''}`); if (this.trace.length > 30) this.trace.shift();
    if (m.t === 'ack' && this.acks.has(m.seq)) return;
    if (m.t === 'ack' && (!this.inflight || m.seq !== this.inflight.seq)) return; // an ack of a batch replay already delivered
    this.versions.push(m.ver);
    this.recv(m as SimMsg);
  }
  async connect() {
    const c = new EditClient(this.sockPath, { cid: this.cid, kind: 'frame' });
    await c.connect(); const w = await c.hello(this.resume ? { writer: this.cid, resume: this.resume } : {}); assert.equal(w.t, 'welcome');
    this.conn = c; this.cid = c.cid; this.resume = c.resume;
    const rid = c.newRid();
    c.send({ t: 'open', rid, buf: this.buf, since: this.sver });
    for (;;) {
      const m = await c.next(x => x.rid === rid || (x.buf === this.buf && (x.t === 'edits' || x.t === 'ack')));
      if (m.t === 'error') throw new Error(`open: ${m.code} ${m.msg}`);
      if (m.t === 'snap') throw new Error(`snap for since=${this.sver}: the history lost acked batches`);
      if (m.t === 'opened') break;
      this.replaying = true; this.take(m); this.replaying = false;
    }
    this.pumping = (async () => { try { for (;;) { const m = await c.next(x => x.buf === this.buf && (x.t === 'edits' || x.t === 'ack' || x.t === 'error'), 3600000); if (m.t === 'error') throw new Error(`${m.code}: ${m.msg}`); this.take(m); } } catch (e) { if (c.closed) return; this.failure = e; } })();
    this.resend();
  }
  drop() { const c = this.conn; this.conn = null; if (c) c.close(); }
  get settled() { return !this.inflight && !this.queue.length; }
}

test('R16.5 the first ack survives SIGKILL before the index is written', async () => {
  const dir = makeDir(), id = '~/first.md', index = path.join(dir.dirs.state, 'index.json');
  fs.writeFileSync(path.join(dir.dirs.home, 'first.md'), 'start\n');
  const a = new EditClient(dir.cfg.socket), b = new EditClient(dir.cfg.socket);
  let child;
  try {
    child = await startEdwind(dir, { env: { EDWIND_FAULT: 'skip-index-timer' } });
    await a.connect(); await a.hello();
    assert.equal((await a.open(id)).text, 'start\n');
    assert.deepEqual(await a.edit(id, 0, [[0, '', 'edited ']]), { t: 'ack', buf: id, seq: 1, ver: 1 });
    await stopEdwind(child, 'SIGKILL');
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(fs.existsSync(index), false, 'no index was written before the kill');

    child = await startEdwind(dir);
    await b.connect(); await b.hello({ writer: a.cid, resume: a.resume });
    const resumed = await b.open(id, { since: 1 });
    assert.equal(resumed.error, null);
    assert.equal(resumed.ver, 1);
    assert.equal(resumed.text, null, 'resume did not fall back to a snapshot');
    assert.equal((await b.open(id)).text, 'edited start\n');
  } finally {
    if (a.sock) a.close();
    if (b.sock) b.close();
    if (child) await stopEdwind(child);
    fs.rmSync(dir.root, { recursive: true, force: true });
  }
});

for (const [damage, text] of [['empty', ''], ['cut', '{"format":1,"buffers":[{"jid":'], ['without rows', '{"format":1}'], ['with a null row', '{"format":1,"buffers":[null]}']])
  test(`an index that is ${damage} is put aside, and every readable journal is loaded once`, async t => {
    const dir = makeDir(), file = '~/kept.md', plain = 'name:plain', empty = 'name:empty', state = dir.dirs.state, index = path.join(state, 'index.json');
    fs.writeFileSync(path.join(dir.dirs.home, 'kept.md'), 'start\n');
    let child = await startEdwind(dir);
    t.after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
    const a = new EditClient(dir.cfg.socket, { kind: 'frame' }); await a.connect(); await a.hello();
    await a.open(file); await a.edit(file, 0, [[0, '', 'edited ']]);
    for (const id of [plain, empty, 'name:broken']) await a.open(id, { create: true });
    await a.edit(plain, 0, [[0, '', 'only here']]); await a.edit('name:broken', 0, [[0, '', 'x']]);
    await stopEdwind(child, 'SIGKILL');
    const journals = path.join(state, 'buffers'), of = (id: string) => fs.readdirSync(journals).filter(f => f.endsWith('.jsonl') && fs.readFileSync(path.join(journals, f), 'utf8').includes(`"id":"${id}"`));
    const [broken] = of('name:broken'); fs.writeFileSync(path.join(journals, broken), 'no journal\n');
    // An older journal of the same buffer, as a failed removal leaves it.
    const [current] = of(plain), old = 'a'.repeat(24);
    fs.writeFileSync(path.join(journals, old + '.jsonl'), fs.readFileSync(path.join(journals, current), 'utf8').replaceAll(current.slice(0, 24), old).replace('only here', 'long gone'));
    fs.utimesSync(path.join(journals, old + '.jsonl'), 1, 1);
    fs.writeFileSync(index, text);

    child = await startEdwind(dir);
    const aside = fs.readdirSync(state).filter(f => f.startsWith('index.json.damaged-'));
    assert.equal(aside.length, 1); assert.equal(fs.readFileSync(path.join(state, aside[0]), 'utf8'), text);
    assert.match(child.logs, /error reload .*index\.json\.damaged-/);
    assert.match(child.logs, new RegExp(`warn reload .*${old}.*not loaded`));
    const b = new EditClient(dir.cfg.socket, { kind: 'frame' }); await b.connect(); await b.hello({ writer: a.cid, resume: a.resume });
    assert.ok((await b.next(m => m.t === 'msg' && m.level === 'warn')).text.includes(aside[0]));
    const o = await b.open(file, { since: 1 }); assert.equal(o.text, null, 'the same journal goes on'); assert.equal(o.ver, 1);
    b.send({ t: 'edit', buf: file, base: 0, seq: 1, ops: [[0, '', 'edited ']] }); // its ack was lost
    assert.equal((await b.next(m => m.t === 'ack' && m.seq === 1)).ver, 1);
    assert.equal((await b.open(file)).text, 'edited start\n'); assert.equal((await b.open(plain)).text, 'only here');
    assert.equal((await b.open(empty)).error, null);
    assert.equal(fs.readFileSync(path.join(dir.dirs.home, 'kept.md'), 'utf8'), 'start\n');
    assert.equal(fs.readFileSync(path.join(journals, broken), 'utf8'), 'no journal\n');
    b.close(); await stopEdwind(child);

    child = await startEdwind(dir);
    const c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
    assert.equal((await c.open(plain)).text, 'only here'); c.close();
    assert.deepEqual(fs.readdirSync(state).filter(f => f.startsWith('index.json.')), aside); assert.doesNotMatch(child.logs, /error reload .*index\.json/);
  });

test('edwind killed while it replaces a damaged index reads every journal again', async t => {
  const dir = makeDir(), index = path.join(dir.dirs.state, 'index.json'), empty = 'name:empty';
  let child = await startEdwind(dir);
  t.after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello(); await a.open(empty, { create: true });
  await stopEdwind(child, 'SIGKILL');
  fs.writeFileSync(index, '{');
  child = await startEdwind(dir, { env: { EDWIND_FAULT: 'skip-index-timer' } });
  await stopEdwind(child, 'SIGKILL');
  assert.equal(fs.readFileSync(index, 'utf8'), '{');
  child = await startEdwind(dir);
  const b = new EditClient(dir.cfg.socket); await b.connect(); await b.hello();
  assert.equal((await b.open(empty)).error, null);
  b.close(); await stopEdwind(child);
  assert.equal(JSON.parse(fs.readFileSync(index, 'utf8')).buffers.length, 1);
});

test('an index of a newer edwind still refuses the start, and stays as it is', async t => {
  const dir = makeDir(), index = path.join(dir.dirs.state, 'index.json'), newer = '{"format":99,"rows":{}}';
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  fs.writeFileSync(index, newer);
  await assert.rejects(startEdwind(dir), /index format 99 is newer/);
  assert.equal(fs.readFileSync(index, 'utf8'), newer);
});

test('R16.5 SIGKILL at random points under a three-client load: acked batches survive, resends apply once, versions are continuous', { timeout: 3600000 }, async () => {
  const dir = makeDir();
  const r = rng(SEED);
  fs.writeFileSync(path.join(dir.dirs.notes, 'crash.md'), 'start\n');
  let child = await startEdwind(dir);
  const clients = [0, 1, 2].map(i => new LiveClient(`c${i}`.padEnd(8, '0') + i.toString(16).padStart(8, '0'), 'crash.md', 'start\n', 0, dir.cfg.socket));
  for (const c of clients) await c.connect();
  let kills = 0, batches = 0;
  try {
    for (let round = 0; round < ROUNDS; round++) {
      // Edit for a random while: each client makes small random ops as fast as the acks come back.
      const until = Date.now() + r.int(5, 65);
      while (Date.now() < until) {
        for (const c of clients) if (!c.inflight) { c.local([randOp(r, c.text)]); batches++; }
        await sleep(1);
      }
      // SIGKILL edwind now, mid-flight.
      child.kill('SIGKILL'); await stopEdwind(child); kills++;
      for (const c of clients) c.drop();
      { const after = checkOk(dir.file); assert.equal(after.ok, true, `edwind --check after the kill (round ${round}, state ${dir.root}):\n${after.lines.join('\n')}`); }
      child = await startEdwind(dir);
      for (const c of clients) await c.connect();
      // Let everything in flight settle, then compare.
      for (let i = 0; i < 5000 && !clients.every(c => c.settled); i++) await sleep(1);
      assert.ok(clients.every(c => c.settled), `every batch acked after the restart (round ${round}): ${JSON.stringify(clients.map(c => ({ cid: c.cid, sver: c.sver, inflight: c.inflight && c.inflight.seq, queue: c.queue.length, failure: c.failure && c.failure.message, trace: c.trace })), null, 1)}\n${child.logs.slice(-1500)}`);
      const probe = new EditClient(dir.cfg.socket); await probe.connect(); await probe.hello();
      const server = await probe.open('crash.md'); probe.close();
      for (const c of clients) {
        assert.equal(c.failure, undefined, `client ${c.cid}: ${c.failure && c.failure.message}`);
        assert.equal(c.text, server.text, `client ${c.cid} converged (round ${round})`);
        assert.equal(c.sver, server.ver);
        for (let i = 1; i < c.versions.length; i++) assert.equal(c.versions[i], c.versions[i - 1] + 1, `versions continuous at ${c.cid} (round ${round})`);
      }
    }
  } finally {
    for (const c of clients) c.drop();
    await stopEdwind(child);
  }
  assert.ok(batches > kills, `${batches} batches over ${kills} kills`);
  const { ok, lines } = checkOk(dir.file);
  assert.equal(ok, true, lines.join('\n'));
  fs.rmSync(dir.root, { recursive: true, force: true });
});

test('R16.5 SIGKILL between the steps of a compaction: the state checks and loads with every acked batch', { timeout: 120000 }, async () => {
  /* The compaction that moves the journal's base: a history past retention (more than 10,000 batches, two days
     old), so the retained history starts after the base and the save's compaction writes a new snapshot. The
     fault hook kills edwind after the snapshot is written, then after the journal is replaced. */
  const N = 10005, old = Date.now() - 2 * 24 * 3600 * 1000;
  for (const fault of ['kill-compact-snap', 'kill-compact-journal']) {
    const dir = makeDir();
    const file = path.join(dir.dirs.home, 'c.md'), id = '~/c.md';
    fs.writeFileSync(file, 'base\n');
    let child = await startEdwind(dir);
    try { const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello(); assert.equal((await a.open(id)).text, 'base\n'); a.close(); }
    finally { await stopEdwind(child); }
    const jdir = path.join(dir.dirs.state, 'buffers');
    const jfile = path.join(jdir, fs.readdirSync(jdir).find(f => f.endsWith('.jsonl'))!);
    let lines = '';
    for (let v = 1; v <= N; v++) lines += JSON.stringify({ t: 'b', ver: v, cid: null, seq: null, by: { kind: 'server' }, ops: [[0, '', 'x']], at: old + v }) + '\n';
    fs.appendFileSync(jfile, lines);
    const text = 'x'.repeat(N) + 'base\n';
    child = await startEdwind(dir, { env: { EDWIND_FAULT: fault } });
    try {
      const b = new EditClient(dir.cfg.socket); await b.connect(); await b.hello();
      const o = await b.open(id); assert.equal(o.text, text); assert.equal(o.ver, N);
      assert.equal((await b.edit(id, N, [[0, '', 'y']])).t, 'ack');
      const exited = new Promise(r => child.once('exit', r));
      b.send({ t: 'save', rid: 'save', buf: id });
      await Promise.race([exited, sleep(30000)]);
      b.close();
    } finally { await stopEdwind(child, 'SIGKILL'); }
    assert.equal(child.signalCode, 'SIGKILL', `${fault}: edwind was killed in the compaction:\n${child.logs.slice(-1500)}`);
    { const { ok, lines: out } = checkOk(dir.file); assert.equal(ok, true, `${fault}: edwind --check after the kill:\n${out.join('\n')}`); }
    child = await startEdwind(dir);
    try {
      const c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
      const o = await c.open(id);
      assert.equal(o.meta!.readOnly, false, `${fault}: ${o.meta!.readOnly}`);
      assert.equal(o.text, 'y' + text, `${fault}: every acked batch is there`); assert.equal(o.ver, N + 1);
      assert.equal((await c.edit(id, N + 1, [[0, '', 'z']])).t, 'ack');
      assert.equal((await c.request({ t: 'save', buf: id })).value.saved, true, 'a later compaction goes through');
      c.close();
    } finally { await stopEdwind(child); }
    const { ok, lines: out } = checkOk(dir.file); assert.equal(ok, true, out.join('\n'));
    child = await startEdwind(dir);
    try {
      const d = new EditClient(dir.cfg.socket); await d.connect(); await d.hello();
      const o = await d.open(id); assert.equal(o.text, 'zy' + text); assert.equal(o.ver, N + 2); assert.equal(o.meta!.readOnly, false);
      d.close();
    } finally { await stopEdwind(child); }
    assert.deepEqual(fs.readdirSync(jdir).filter(f => !/\.(jsonl|snap|saved)$/.test(f)), [], `${fault}: no file but the journal, the snapshot and the saved copy is left`);
    fs.rmSync(dir.root, { recursive: true, force: true });
  }
});

test('R16.6 a journal truncated at every byte offset of its last line recovers to the last whole batch and logs it', { timeout: 3600000 }, async () => {
  const dir = makeDir();
  fs.writeFileSync(path.join(dir.dirs.notes, 'torn.md'), 'line\n');
  let child = await startEdwind(dir);
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello();
  await a.open('torn.md');
  const texts = ['line\n'];
  for (let i = 1; i <= 6; i++) { const ack = await a.edit('torn.md', i - 1, [[0, '', `b${i} 😀 `]]); assert.equal(ack.t, 'ack'); texts.push(`b${i} 😀 ` + texts[i - 1]); }
  a.close(); await stopEdwind(child);
  const jdir = path.join(dir.dirs.state, 'buffers');
  const jfile = path.join(jdir, fs.readdirSync(jdir).find(f => f.endsWith('.jsonl'))!);
  const pristine = fs.readFileSync(jfile);
  const lines = pristine.toString('utf8').split('\n'); assert.equal(lines.pop(), '');
  const lastStart = pristine.length - Buffer.byteLength(lines[lines.length - 1] + '\n');
  assert.equal(JSON.parse(lines[lines.length - 1]).ver, 6);
  let started = 0;
  for (let off = lastStart; off < pristine.length; off++) {
    fs.writeFileSync(jfile, pristine.subarray(0, off));
    const { ok, lines: out } = checkOk(dir.file);
    assert.equal(ok, true, `offset ${off}: ${out.join('\n')}`);
    if (off === pristine.length - 1) {
      assert.match(out[0], /ok, 6 batches, version 6$/, 'a whole last line without its newline counts');
      // The next batch starts a line of its own after it.
      child = await startEdwind(dir); started++;
      const b = new EditClient(dir.cfg.socket); await b.connect(); await b.hello();
      assert.equal((await b.open('torn.md')).ver, 6);
      assert.equal((await b.edit('torn.md', 6, [[0, '', 'b7 ']])).ver, 7);
      b.close(); await stopEdwind(child);
      const after = checkOk(dir.file);
      assert.equal(after.ok, true, after.lines.join('\n')); assert.match(after.lines[0], /ok, 7 batches, version 7$/, 'the batch after an unterminated line is whole on disk');
      fs.writeFileSync(jfile, pristine);
      continue;
    }
    assert.match(out[0], off === lastStart ? /ok, 5 batches, version 5$/ : /ok, 5 batches, version 5, torn last line dropped/, `offset ${off}`);
    // Every ninth offset, and the edges, also through a real start.
    if (off === lastStart || off === pristine.length - 2 || (off - lastStart) % 9 === 0) {
      child = await startEdwind(dir); started++;
      const b = new EditClient(dir.cfg.socket); await b.connect(); await b.hello();
      const o = await b.open('torn.md');
      assert.equal(o.text, texts[5]); assert.equal(o.ver, 5);
      assert.equal(o.meta!.readOnly, false);
      // A client that had the sixth batch acked... cannot exist: the ack came after the sync. One that sent it
      // and lost the ack resends, and the batch is applied afresh at version 6.
      const ack = await b.edit('torn.md', 5, [[0, '', 'b6 😀 ']]);
      assert.equal(ack.ver, 6); assert.equal((await b.open('torn.md')).text, texts[6]);
      b.close(); await stopEdwind(child);
      // The torn tail is cut off the file, so the batch acked after the restart is a whole line of it.
      const after = checkOk(dir.file);
      assert.equal(after.ok, true, `offset ${off}: ${after.lines.join('\n')}`);
      assert.match(after.lines[0], /ok, 6 batches, version 6$/, `offset ${off}: the batch acked after the restart is on disk`);
      if (off !== lastStart) assert.match(child.logs, /torn last journal line was dropped/, 'the truncation is logged');
      assert.match(child.logs, /reload \{"buf":"torn.md","ver":5,"batches":5\}/);
      fs.writeFileSync(jfile, pristine); // the run above re-journaled; restore for the next offset
    }
  }
  assert.ok(started >= 3);
  // Whole lines are never dropped: the pristine journal checks with 6 batches.
  fs.writeFileSync(jfile, pristine);
  assert.match(checkOk(dir.file).lines[0], /ok, 6 batches, version 6$/);
  fs.rmSync(dir.root, { recursive: true, force: true });
});

test('R16.6 an image log cut inside its last line takes the next form on a line of its own', async () => {
  const { ImageLog } = await import('../server/image.mts');
  const dir = makeDir(), file = path.join(dir.root, 'image.jsonl'), by = { kind: 'cli' as const };
  const line = (gen: number, form: string) => JSON.stringify({ t: 'form', gen, at: 1, by, form });
  const head = JSON.stringify({ t: 'epoch', epoch: 'e0', at: 1 }) + '\n' + line(1, '(define a 1)') + '\n';
  // A torn tail, and a whole line that lost only its newline.
  for (const [tail, kept] of [[line(2, '(define b 2)').slice(0, 30), []], [line(2, '(define b 2)'), ['(define b 2)']]] as const) {
    fs.writeFileSync(file, head + tail);
    new ImageLog(file).append('(define c 3)', by);
    assert.deepEqual(new ImageLog(file).entries.map(e => e.form), ['(define a 1)', ...kept, '(define c 3)'], tail);
  }
  fs.rmSync(dir.root, { recursive: true, force: true });
});

test('R16.7 a full disk during save: the client gets an error, the file keeps its old text, no temp file remains', async () => {
  const dir = makeDir();
  const file = path.join(dir.dirs.home, 'full.md'), id = '~/full.md';
  fs.writeFileSync(file, 'old\n');
  let child = await startEdwind(dir, { env: { EDWIND_FAULT: 'enospc-save' } });
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello();
  const o = await a.open(id); assert.equal(o.error, null);
  await a.edit(id, 0, [[0, '', 'new ']]);
  const r = await a.request({ t: 'save', buf: id });
  assert.equal(r.t, 'error'); assert.match(r.msg, /ENOSPC/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old\n');
  assert.deepEqual(fs.readdirSync(dir.dirs.home).filter(f => f.includes('edwind-')), [], 'the temp file is removed');
  const list = (await a.call('buffer-list')).value.find((b: Msg) => b.file === file);
  assert.equal(list.modified, true, 'the buffer stays modified');
  assert.equal((await a.open(id)).text, 'new old\n', 'nothing acked is lost');
  a.close(); await stopEdwind(child);
  // Space back: the save goes through, and the journal kept the edit across the restart.
  child = await startEdwind(dir);
  const b = new EditClient(dir.cfg.socket); await b.connect(); await b.hello();
  assert.equal((await b.open(id)).text, 'new old\n');
  assert.equal((await b.request({ t: 'save', buf: id })).value.saved, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new old\n');
  b.close(); await stopEdwind(child);
  fs.rmSync(dir.root, { recursive: true, force: true });
});

test('R16.7 a full journal rolls back edits and refuses a clean save receipt until recovery', async t => {
  const dir = makeDir();
  fs.writeFileSync(path.join(dir.dirs.notes, 'j.md'), 'text\n');
  let child = await startEdwind(dir);
  t.after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello();
  await a.open('j.md');
  assert.equal((await a.edit('j.md', 0, [[0, '', 'ok ']])).t, 'ack');
  a.close(); await stopEdwind(child);
  child = await startEdwind(dir, { env: { EDWIND_FAULT: 'enospc-journal' } });
  const b = new EditClient(dir.cfg.socket), c = new EditClient(dir.cfg.socket);
  await b.connect(); await b.hello(); await c.connect(); await c.hello();
  const o = await b.open('j.md'); assert.equal(o.text, 'ok text\n'); assert.equal(o.ver, 1); await c.open('j.md');
  // Two edits in one group commit: both are refused and both are rolled back, newest first.
  const [e, e2] = await Promise.all([b.edit('j.md', 1, [[0, '', 'lost ']]), c.edit('j.md', 1, [[3, '', 'gone ']])]);
  for (const x of [e, e2]) { assert.equal(x.t, 'error'); assert.equal(x.code, 'read_only'); assert.match(x.msg, /ENOSPC/); assert.equal(x.seq, 1); }
  const meta = await c.next(m => m.t === 'meta' && m.buf === 'j.md');
  assert.match(meta.readOnly, /journal write failed: ENOSPC/);
  assert.equal((await c.open('j.md')).text, 'ok text\n', 'the refused batches are not applied');
  assert.equal((await c.open('j.md')).ver, 1, 'the version did not move');
  assert.equal(c.queue.filter(m => m.t === 'edits').length, 0, 'no edits went out for them');
  assert.equal(b.queue.filter(m => m.t === 'edits').length, 0);
  // The resend of the refused batch is refused the same way (nothing was recorded for its seq).
  b.send({ t: 'edit', buf: 'j.md', base: 1, seq: 1, ops: [[0, '', 'lost ']] });
  assert.equal((await b.next(m => m.t === 'error' || m.t === 'ack')).code, 'read_only');
  // The owner volume has room, but recording its new receipt requires a journal append.
  const s = await b.request({ t: 'save', buf: 'j.md' });
  assert.equal(s.t, 'error');
  assert.equal(s.written, true);
  assert.match(s.msg, /written.*reconcil/i);
  assert.equal(fs.readFileSync(path.join(dir.dirs.notes, 'j.md'), 'utf8'), 'ok text\n');
  b.close(); c.close(); await stopEdwind(child);
  // With space again, the unproved receipt still requires reconciliation, not another write.
  child = await startEdwind(dir);
  assert.equal(checkOk(dir.file).ok, true);
  const d = new EditClient(dir.cfg.socket); await d.connect(); await d.hello();
  const o2 = await d.open('j.md'); assert.equal(o2.text, 'ok text\n'); assert.equal(o2.meta!.readOnly, false);
  assert.equal(o2.meta!.modified, true);
  assert.equal((await d.request({ t: 'save', buf: 'j.md' })).t, 'error');
  assert.equal((await d.request({ t: 'revert', buf: 'j.md' })).value.saved, true);
  assert.equal((await d.edit('j.md', o2.ver!, [[0, '', 'again ']])).t, 'ack');
  d.close(); await stopEdwind(child);
});

test('the settings file is replaced whole, and has what changed just before edwind stopped', async t => {
  const dir = makeDir(), file = path.join(dir.dirs.state, 'storage.json'), before = file + '.before';
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  const old = JSON.stringify({ 'project-trust:/made-up': 'yes' });
  fs.writeFileSync(file, old);
  fs.linkSync(file, before); // what a kill in the middle of the write would leave
  const child = await startEdwind(dir);
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello();
  assert.equal((await a.request({ t: 'call', form: '(kill-new "last kill")' })).t, 'result');
  a.close(); await stopEdwind(child);
  assert.match(fs.readFileSync(file, 'utf8'), /made-up.*last kill/);
  assert.equal(fs.readFileSync(before, 'utf8'), old);
});

test('a settings file that is a link stays a link, and the file it leads to is replaced', async t => {
  const dir = makeDir(), link = path.join(dir.dirs.state, 'storage.json'), kept = path.join(dir.root, 'dotfiles'), file = path.join(kept, 'settings.json');
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  fs.mkdirSync(kept); fs.writeFileSync(file, '{"project-trust:/made-up":"yes"}'); fs.symlinkSync('../dotfiles/settings.json', link);
  assert.equal(fs.realpathSync(link), fs.realpathSync(file));
  const child = await startEdwind(dir);
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello();
  assert.equal((await a.request({ t: 'call', form: '(kill-new "last kill")' })).t, 'result');
  a.close(); await stopEdwind(child);
  assert.equal(fs.readlinkSync(link), '../dotfiles/settings.json');
  assert.match(fs.readFileSync(file, 'utf8'), /made-up.*last kill/);
  assert.deepEqual(fs.readdirSync(kept), ['settings.json']);
});

test('--primitives leaves the settings and the socket of a running edwind alone', async t => {
  const dir = makeDir(), file = path.join(dir.dirs.state, 'storage.json');
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  const child = await startEdwind(dir), kept = '{"kept":"yes"}';
  fs.writeFileSync(file, kept);
  readPrimitiveRegistry(dir);
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello();
  a.close(); await stopEdwind(child);
});

test('R16.7 a journal write that fails after its bytes landed is truncated, so a restart never replays a refused edit', async () => {
  const dir = makeDir();
  fs.writeFileSync(path.join(dir.dirs.notes, 'p.md'), 'text\n');
  let child = await startEdwind(dir);
  const a = new EditClient(dir.cfg.socket); await a.connect(); await a.hello();
  await a.open('p.md');
  assert.equal((await a.edit('p.md', 0, [[0, '', 'kept ']])).t, 'ack');
  a.close(); await stopEdwind(child);
  const jdir = path.join(dir.dirs.state, 'buffers');
  const jfile = path.join(jdir, fs.readdirSync(jdir).find(f => f.endsWith('.jsonl'))!);
  const before = fs.statSync(jfile).size;
  child = await startEdwind(dir, { env: { EDWIND_FAULT: 'enospc-journal-partial' } });
  const b = new EditClient(dir.cfg.socket); await b.connect(); await b.hello();
  assert.equal((await b.open('p.md')).text, 'kept text\n');
  const e = await b.edit('p.md', 1, [[0, '', 'refused ']]);
  assert.equal(e.code, 'read_only');
  b.close(); await stopEdwind(child);
  assert.equal(fs.statSync(jfile).size, before, 'the journal is back to its length before the failed group');
  const { ok, lines } = checkOk(dir.file);
  assert.equal(ok, true, lines.join('\n')); assert.match(lines[0], /ok, 1 batches, version 1$/);
  child = await startEdwind(dir);
  const c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello();
  const o = await c.open('p.md');
  assert.equal(o.text, 'kept text\n'); assert.equal(o.ver, 1); assert.equal(o.meta!.readOnly, false);
  c.close(); await stopEdwind(child);
  fs.rmSync(dir.root, { recursive: true, force: true });
});

test('unconfigured start and stop settle in the same microtask order as main', async t => {
  const d = makeDir(); t.after(() => fs.rmSync(d.root, { recursive: true, force: true }));
  // Edwin can boot only once per process. Keep this lifecycle separate from the writer-lock test.
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { Server, loadConfig, makeLog } from ${JSON.stringify(MAIN)};
    const order = [];
    // Queue two microtasks at each final synchronous hook. On main, the await resumes between them.
    const mark = hook => queueMicrotask(() => {
      order.push(hook + ':1');
      queueMicrotask(() => order.push(hook + ':2'));
    });
    const server = new Server(loadConfig(process.argv[1]), { ...makeLog('error'), info(event, fields) {
      if (event === 'image' && fields?.event === 'replay') mark('replay');
    } });
    await server.start();
    order.push('started');
    server.Ed.host.onSuspend(() => mark('suspend'));
    await server.stop();
    order.push('stopped');
    await Promise.resolve();
    console.log(JSON.stringify(order));
  `, d.file], { env: edwindEnv(d), timeout: 10000 });
  assert.deepEqual(JSON.parse(stdout), ['replay:1', 'started', 'replay:2', 'suspend:1', 'stopped', 'suspend:2']);
});

test('prompt store lock excludes only configured writers; live metadata commands and stale-owner recovery', async t => {
  const firstDir = makeDir(), secondDir = makeDir();
  t.after(() => { for (const d of [firstDir, secondDir]) fs.rmSync(d.root, { recursive: true, force: true }); });
  const alias = path.join(secondDir.root, 'shared-state');
  fs.symlinkSync(firstDir.dirs.state, alias);
  secondDir.cfg.stateDir = alias;
  fs.rmdirSync(secondDir.dirs.config);
  for (const d of [firstDir, secondDir]) {
    const tokenFile = path.join(d.root, 'token'); fs.writeFileSync(tokenFile, '');
    d.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile };
    fs.writeFileSync(d.file, JSON.stringify(d.cfg));
  }

  const first = await startEdwind(firstDir);
  try {
    await assert.rejects(async () => {
      const unexpected = await startEdwind(secondDir);
      await stopEdwind(unexpected, 'SIGKILL');
    }, /edwind exited with 73:.*prompt store is already in use/is);
    assert.equal(fs.existsSync(secondDir.dirs.config), false, 'the contender did not initialize its config directory');
    assert.equal(fs.existsSync(secondDir.cfg.socket), false);
    const client = new EditClient(firstDir.cfg.socket); await client.connect(); await client.hello();
    try {
      await client.open('name:ordinary', { create: true }); await client.edit('name:ordinary', 0, [[0, '', 'export me']]);
      const draft = await client.call('agent-prompt-create', [{ text: 'private draft' }]); assert.ok(draft.value, JSON.stringify(draft));
      const dirOut = path.join(firstDir.root, 'export');
      const cli = (args: string[]) => promisify(execFile)(process.execPath, [LAUNCH, '--config', firstDir.file, ...args], { env: edwindEnv(firstDir), maxBuffer: 16 << 20 });
      await cli(['--export', dirOut]);
      const exported = fs.readdirSync(dirOut).map(f => fs.readFileSync(path.join(dirOut, f), 'utf8'));
      assert.ok(exported.includes('export me')); assert.ok(!exported.includes('private draft'));
      assert.ok(readPrimitiveRegistry(firstDir).some(p => p.name === 'agent-session-open'));
      const fresh = new EditClient(firstDir.cfg.socket);
      try { await fresh.connect(); await fresh.hello(); } finally { fresh.close(); }
      assert.deepEqual((await client.call('agent-prompt-preview', [draft.value])).value.blocks, [{ type: 'text', text: 'private draft' }]);
    } finally { client.close(); }
  } finally { await stopEdwind(first, 'SIGKILL'); }
  assert.equal(first.signalCode, 'SIGKILL');
  const restarted = await startEdwind(secondDir);
  await stopEdwind(restarted);
});

test('prompt store lock: Server.stop releases the lease and revokes late writes without process exit', async t => {
  const d = makeDir(); t.after(() => fs.rmSync(d.root, { recursive: true, force: true }));
  const token = path.join(d.root, 'token'); fs.writeFileSync(token, '');
  d.cfg.agentHub = { url: 'http://127.0.0.1:1', tokenFile: token }; fs.writeFileSync(d.file, JSON.stringify(d.cfg));
  const server = new Daemon(loadConfig(d.file), quiet);
  await server.start();
  const captured = server.auth.agent!.promptStore!;
  const acquire = () => openPromptWriter(new AgentAuthority(d.cfg, token, d.file), quiet);
  try { await assert.rejects(acquire, PromptStoreBusy); } finally { await server.stop(); }
  assert.throws(() => captured.writeReceipt('late.json', 'late'), { code: 'refused_path' });
  const contenders = await Promise.allSettled(Array.from({ length: 8 }, acquire));
  const winners = contenders.filter(x => x.status === 'fulfilled');
  try {
    assert.equal(winners.length, 1);
    assert.ok(winners[0].value);
    for (const r of contenders) if (r.status === 'rejected') assert.ok(r.reason instanceof PromptStoreBusy);
  } finally { for (const winner of winners) await winner.value?.(); }
});

for (const target of ['state', 'markdown', 'receipt'] as const) {
  test(`stateDir atomic write: only a prompt receipt requires directory fsync (${target})`, t => {
    const d = makeDir();
    t.after(() => fs.rmSync(d.root, { recursive: true, force: true }));
    const token = path.join(d.root, 'token'); fs.writeFileSync(token, '');
    const store = target === 'state' ? null : new PrivateStore(new AgentAuthority(d.cfg, token, d.file));
    const leaf = target === 'receipt' ? 'entry.json' : 'entry.md', dir = store?.dir ?? d.dirs.state, file = path.join(dir, leaf);
    const write = (text: string) => store ? target === 'receipt' ? store.writeReceipt(leaf, text) : store.write(leaf, text) : writeAtomic(file, text);
    fs.writeFileSync(file, 'prior', { mode: 0o600 });
    const fsync = fs.fsyncSync;
    let fail: 'file' | 'directory' | undefined;
    let previous = 'prior', replacement = 'first';
    const calls: string[] = [];
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      const st = fs.fstatSync(fd);
      const at = fs.readlinkSync(`/proc/self/fd/${fd}`);
      const stage = st.isDirectory() ? 'directory' : 'file';
      calls.push(stage);
      if (stage === 'file') {
        assert.equal(st.mode & 0o777, 0o600);
        assert.equal(path.dirname(at), dir);
        assert.notEqual(at, file);
        assert.equal(fs.readFileSync(at, 'utf8'), replacement);
        assert.equal(fs.readFileSync(file, 'utf8'), previous, 'rename follows file fsync');
      } else {
        assert.equal(at, dir);
        assert.equal(fs.readFileSync(file, 'utf8'), replacement, 'directory fsync follows rename');
      }
      if (stage === fail) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      fsync(fd);
    });
    write(replacement);
    assert.deepEqual(calls, ['file', 'directory']);
    previous = replacement;
    for (fail of ['file', 'directory'] as const) {
      calls.length = 0; replacement = `fail ${fail}`;
      if (fail === 'directory' && target !== 'receipt') write(replacement);
      else assert.throws(() => write(replacement), { code: 'ENOSPC' });
      assert.deepEqual(calls, fail === 'file' ? ['file'] : ['file', 'directory']);
      assert.equal(fs.readFileSync(file, 'utf8'), fail === 'file' ? previous : replacement);
      assert.deepEqual(fs.readdirSync(dir), [leaf], 'no abandoned temporary file');
    }
  });
}

test('stored settings that edwind cannot read are kept beside the new ones', async t => {
  const dir = makeDir(), file = path.join(dir.dirs.state, 'storage.json');
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  const kept = () => fs.readdirSync(dir.dirs.state).filter(name => name.startsWith('storage.json.unread')).map(name => path.join(dir.dirs.state, name)), all: string[] = [];
  for (const [text, mode] of [['{"project-trust:/a":"yes",}', 0o600], ['{"project-trust:/a":"yes"}', 0o000]] as const) {
    fs.rmSync(file, { force: true }); all.push(text);
    fs.writeFileSync(file, text); fs.chmodSync(file, mode);
    await stopEdwind(await startEdwind(dir));
    for (const name of kept()) fs.chmodSync(name, 0o600);
    assert.deepEqual(kept().map(name => fs.readFileSync(name, 'utf8')).sort(), [...all].sort());
    assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
});
