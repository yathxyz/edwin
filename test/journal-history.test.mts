import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { EditClient, makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import type { ClientOptions, TestDir } from './edit-client.mts';
import type { By, Op } from '../server/proto.mts';
import { createHost, loadEdwin } from './headless.mts';

interface Preview {
  version: number; latest: number; oldest: number;
  at: number | null; by: By | null; text: string; incarnation: string;
}

async function connect(dir: TestDir, opts?: ClientOptions): Promise<EditClient> {
  const c = new EditClient(dir.cfg.socket, opts);
  await c.connect(); assert.equal((await c.hello()).t, 'welcome'); return c;
}
const command = (c: EditClient, buf: string, request: unknown) => c.call('buffer-history', [request], {}, buf);
async function inspect(c: EditClient, buf: string, select: { version?: number; offset?: number; time?: number } = {}): Promise<Preview> {
  const msg = await command(c, buf, { action: 'inspect', ...select });
  assert.equal(msg.t, 'result', JSON.stringify(msg));
  return msg.value;
}
const restoreRequest = ({ version, latest, incarnation }: Preview) => ({ action: 'restore', version, latest, incarnation });
function journal(dir: TestDir): string {
  const files = path.join(dir.dirs.state, 'buffers');
  const logs = fs.readdirSync(files).filter(f => f.endsWith('.jsonl'));
  assert.equal(logs.length, 1);
  return path.join(files, logs[0]);
}

const NAME = 'history.md', BUF = `~/${NAME}`;
const firstText = 'one 🍎\nunchanged line\nthree\n';
const secondText = 'one 🍐\nunchanged line\nthree\n';
const thirdText = 'one 🍐\nunchanged line\nTHREE\n';

test('history previews durable text; restore is selective, append-only and guarded by latest and incarnation', async () => {
  const dir = makeDir();
  fs.writeFileSync(path.join(dir.dirs.home, NAME), firstText);
  let child = await startEdwind(dir);
  try {
    const a = await connect(dir, { kind: 'frame' }), b = await connect(dir, { kind: 'frame' });
    assert.equal((await a.open(BUF)).text, firstText);
    assert.equal((await b.open(BUF)).text, firstText);
    const genesis = await inspect(a, BUF);
    assert.deepEqual({ ...genesis, at: null, incarnation: '' }, { version: 0, latest: 0, oldest: 0, at: null, by: null, text: firstText, incarnation: '' });
    assert.equal(typeof genesis.at, 'number'); assert.ok(genesis.incarnation);

    const write = a.edit(BUF, 0, [[4, '🍎', '🍐']]);
    const pendingPreview = inspect(a, BUF);
    assert.equal((await write).t, 'ack');
    const one = await pendingPreview;
    assert.equal(one.version, 1, 'inspect waited for the pending write');
    assert.equal(one.text, secondText);
    assert.deepEqual(one.by, { kind: 'frame', device: a.device, cid: a.cid });
    const wrongLatest = await inspect(a, BUF, { offset: -1 });
    assert.equal(wrongLatest.text, firstText);
    const edit = a.edit(BUF, 1, [[secondText.indexOf('three'), 'three', 'THREE']]);
    const stale = command(a, BUF, restoreRequest(wrongLatest));
    assert.equal((await edit).t, 'ack');
    assert.equal((await stale).code, 'stale_base', 'a pending newer edit checks as stale');

    const two = await inspect(a, BUF);
    assert.equal(two.text, thirdText);
    assert.deepEqual(await inspect(a, BUF, { version: 0, offset: -99, time: two.at! }), two, 'time takes precedence');
    assert.deepEqual(await inspect(a, BUF, { version: 100, offset: 1 }), two, 'positions clamp at the head');
    const historical = await inspect(a, BUF, { version: 2, offset: -1 });
    assert.deepEqual(historical, { ...one, latest: 2 });
    const target = await inspect(a, BUF, { offset: -99 });
    assert.deepEqual(target, { ...genesis, latest: 2 }, 'positions clamp at the base');
    const file = journal(dir), prefix = fs.readFileSync(file, 'utf8');
    // One socket read admits the Scheme holder and our restore before either can finish.
    // The holder only reads; releasing it cannot invalidate the restore by advancing the version.
    const holder = a.newRid(), restoring = a.newRid(), listing = a.newRid();
    a.sock.write([
      { t: 'call', rid: holder, frame: 1, form: '(buffer-string)', buf: BUF },
      { t: 'call', rid: restoring, frame: 1, cmd: 'buffer-history', buf: BUF, args: [restoreRequest(target)] },
      { t: 'call', rid: listing, frame: 1, cmd: 'thread-list' },
      { t: 'interrupt', rid: restoring, frame: 1 },
    ].map(m => JSON.stringify(m) + '\n').join(''));
    const threads = await a.next(m => m.rid === listing);
    assert.deepEqual(threads.value.find((row: { rid: string }) => row.rid === holder)?.held, [BUF]);
    await a.next(m => m.rid === holder);
    const cancelled = await a.next(m => m.rid === restoring);
    assert.equal(cancelled.error?.condition, 'quit', JSON.stringify(cancelled));
    assert.deepEqual(await inspect(a, BUF), two);
    assert.equal(fs.readFileSync(file, 'utf8'), prefix, 'cancellation did not append a restore');
    const restores = await Promise.all([command(a, BUF, restoreRequest(target)), command(b, BUF, restoreRequest(target))]);
    assert.equal(restores.filter(r => r.code === 'stale_base').length, 1);
    assert.deepEqual(restores.find(r => r.t === 'result')?.value, { version: 3 });
    const restored = await a.next(m => m.t === 'edits' && m.buf === BUF && m.ver === 3);
    const peer = await b.next(m => m.t === 'edits' && m.buf === BUF && m.ver === 3);
    assert.deepEqual(peer, restored);
    assert.deepEqual(restored.ops, [[4, '🍐', '🍎'], [firstText.indexOf('three'), 'THREE', 'three']] satisfies Op[], 'the unchanged line is not rewritten');
    const appended = fs.readFileSync(file, 'utf8');
    assert.ok(appended.startsWith(prefix));
    const added = JSON.parse(appended.slice(prefix.length));
    assert.equal(added.ver, 3); assert.deepEqual(added.ops, restored.ops);
    const three = await inspect(a, BUF);
    assert.equal(three.text, firstText); assert.deepEqual(three.by, restored.by);
    assert.equal(three.at, added.at);
    a.close(); b.close();

    await stopEdwind(child); child = await startEdwind(dir);
    const c = await connect(dir);
    assert.equal((await c.open(BUF)).text, firstText);
    assert.deepEqual(await inspect(c, BUF), three, 'the restore and attribution survive restart');
    assert.deepEqual(await inspect(c, BUF, { version: 1 }), { ...one, latest: 3 });
    assert.deepEqual(await inspect(c, BUF, { version: 2 }), { ...two, latest: 3 }, 'the restore did not discard the former head');
    assert.equal((await c.call('kill-buffer', [], {}, BUF)).t, 'result');
    assert.equal((await c.open(BUF)).text, firstText);
    const recreated = await inspect(c, BUF);
    assert.notEqual(recreated.incarnation, genesis.incarnation);
    assert.equal(recreated.latest, genesis.latest);
    assert.equal((await command(c, BUF, restoreRequest(genesis))).code, 'stale_base', 'the same version on a new incarnation is stale');
    assert.equal((await command(c, BUF, { action: 'inspect', offset: 1.5 })).code, 'bad_request');
    c.close();
  } finally { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); }
});

test('a failed pending write revokes history access before a preview can return', async () => {
  const dir = makeDir();
  fs.writeFileSync(path.join(dir.dirs.home, NAME), firstText);
  const child = await startEdwind(dir, { env: { EDWIND_FAULT: 'enospc-journal-partial' } });
  try {
    const c = await connect(dir);
    assert.equal((await c.open(BUF)).text, firstText);
    const saved = await inspect(c, BUF);
    const writing = c.edit(BUF, 0, [[0, '', 'in flight']]);
    const reading = command(c, BUF, { action: 'inspect' });
    assert.equal((await writing).code, 'read_only');
    const refused = await reading;
    assert.equal(refused.code, 'read_only');
    assert.equal(refused.value, undefined);
    assert.equal((await command(c, BUF, restoreRequest(saved))).code, 'read_only');
    c.close();
  } finally { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); }
});

test('disk history outside writable roots cannot be read or restored before or after restart', async () => {
  const dir = makeDir({ writablePaths: [] });
  const file = path.join(dir.dirs.home, NAME);
  fs.writeFileSync(file, firstText);
  let child = await startEdwind(dir);
  try {
    let c = await connect(dir);
    assert.equal((await c.open(BUF)).meta?.readOnly, 'outside the writable paths');
    const next = file + '.external';
    fs.writeFileSync(next, secondText);
    fs.renameSync(next, file);
    const disk = await c.next(m => m.t === 'edits' && m.buf === BUF && m.by?.kind === 'disk');
    const fileLog = journal(dir), prefix = fs.readFileSync(fileLog, 'utf8');
    assert.ok(prefix.includes('🍎'), 'the durable journal actually contains the removed text');
    const incarnation = JSON.parse(prefix.split('\n')[0]).jid;
    const restore = { action: 'restore', version: 0, latest: disk.ver, incarnation };
    for (let run = 0; run < 2; run++) {
      const denied = await command(c, BUF, { action: 'inspect', version: 0 });
      assert.equal(denied.code, 'read_only');
      assert.equal(denied.value, undefined);
      assert.equal((await command(c, BUF, restore)).code, 'read_only');
      const head = await c.open(BUF);
      assert.equal(head.text, secondText);
      assert.equal(head.ver, disk.ver);
      assert.equal(head.meta?.readOnly, 'outside the writable paths');
      const resumed = await c.open(BUF, { since: 0 });
      assert.equal(resumed.text, secondText, 'a denied replay may return only the current snapshot');
      assert.deepEqual(resumed.edits, []);
      assert.equal((await c.call('undo-global', [], {}, BUF)).code, 'read_only');
      assert.equal(fs.readFileSync(fileLog, 'utf8'), prefix);
      c.close();
      if (run === 0) { await stopEdwind(child); child = await startEdwind(dir); c = await connect(dir); await c.open(BUF); }
    }
  } finally { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); }
});

test('history reauthorizes a loaded file whose path now resolves outside writable roots', { skip: process.platform === 'win32' }, async () => {
  const dir = makeDir({ writablePaths: [] }), id = 'redirected.txt';
  const file = path.join(dir.dirs.notes, id), outside = path.join(dir.dirs.home, id);
  fs.writeFileSync(file, firstText);
  const child = await startEdwind(dir);
  try {
    const c = await connect(dir);
    assert.equal((await c.open(id)).meta?.readOnly, false);
    const edit = await c.edit(id, 0, [[0, '', 'secret ']]);
    assert.equal(edit.t, 'ack');
    const preview = await inspect(c, id, { version: 0 });
    fs.renameSync(file, outside);
    fs.symlinkSync(outside, file);
    const denied = await command(c, id, { action: 'inspect', version: 0 });
    assert.equal(denied.code, 'refused_path');
    assert.equal(denied.value, undefined);
    assert.equal((await command(c, id, restoreRequest(preview))).code, 'refused_path');
    assert.equal((await c.open(id)).ver, edit.ver);
    c.close();
  } finally { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); }
});

test('100k retained journal batches support random and time seeks across compacted-base restart', { timeout: 60000 }, async t => {
  const dir = makeDir();
  const body = (v: number) => `digit ${v % 10}\n`;
  fs.writeFileSync(path.join(dir.dirs.home, NAME), body(0));
  let child = await startEdwind(dir);
  try {
    let c = await connect(dir);
    assert.equal((await c.open(BUF)).text, body(0));
    const epoch = (await inspect(c, BUF)).at!;
    const file = journal(dir), latest = 100003, oldest = latest - 100000;
    c.close(); await stopEdwind(child);
    const by = { kind: 'server', thread: 'journal test' } as const;
    const seed: string[] = [];
    for (let v = 1; v <= latest; v++) {
      seed.push(JSON.stringify({ t: 'b', ver: v, cid: null, seq: null, by, ops: [[6, String((v - 1) % 10), String(v % 10)]], at: epoch + (v < latest ? v : 10) }) + '\n');
    }
    fs.appendFileSync(file, seed.join(''));
    child = await startEdwind(dir); c = await connect(dir);
    assert.equal((await c.open(BUF)).ver, latest);
    const host = createHost({ workers: false }), Ed = loadEdwin(host);
    const sync = await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'history-input-test' });
    try {
      const source = await sync.open(BUF);
      Ed.setWindowBuffer(source);
      const input = Ed.getBufferCreate('typing-proof.txt'), inputWindow = Ed.splitWindow(Ed.E.sel, 'below');
      Ed.setWindowBuffer(input, inputWindow);
      const L = (globalThis as typeof globalThis & { L: { CMD(...args: unknown[]): void } }).L;
      let loading = false;
      L.CMD('history-test-focus-input', '', '', '', () => {
        loading = Ed.E.current.text.includes('Loading journal');
        Ed.selectWindow(inputWindow);
        return false;
      });
      Ed.feedKey('<cmd:buffer-history>'); await Ed.whenIdle();
      const focusStart = performance.now();
      for (const key of ['<cmd:history-view-latest>', '<cmd:history-test-focus-input>', 'i', '!', 'ESC']) Ed.feedKey(key);
      await Ed.whenIdle();
      assert.ok(loading, 'the next command ran before the real journal reply');
      assert.equal(input.text, '!');
      assert.equal(source.text, body(latest));
      t.diagnostic(`At 100k batches, refresh journal and type in another window: ${(performance.now() - focusStart).toFixed(1)} ms to command idle`);
    } finally { sync.shutdown(); }
    const checkVersion = async (version: number) => {
      const p = await inspect(c, BUF, { version });
      assert.deepEqual({ ...p, incarnation: '' }, { version, latest, oldest, at: epoch + (version < latest ? version : 10), by, text: body(version), incarnation: '' });
      return p;
    };
    const mark = performance.now();
    const oldestPreview = await checkVersion(oldest);
    for (let k = 0; k < 64; k++) await checkVersion(oldest + ((k + 1) * 7879 % (latest - oldest)));
    t.diagnostic(`65 journal seeks at 100k retained batches: ${(performance.now() - mark).toFixed(1)} ms total`);
    assert.deepEqual(await inspect(c, BUF, { time: epoch + 10 }), await checkVersion(latest), 'time finds the latest version even after clock rollback');

    assert.deepEqual(await inspect(c, BUF, { time: epoch + 9 }), await checkVersion(9));
    assert.deepEqual(await inspect(c, BUF, { time: epoch }), oldestPreview, 'times before the retained window clamp to its base');
    assert.equal((await command(c, BUF, { ...restoreRequest(oldestPreview), version: oldest - 1 })).code, 'stale_base');
    assert.equal((await c.request({ t: 'save', buf: BUF })).t, 'result');
    c.close(); await stopEdwind(child);

    child = await startEdwind(dir); c = await connect(dir);
    assert.equal((await c.open(BUF)).text, body(latest));
    assert.deepEqual(await inspect(c, BUF, { offset: -latest }), oldestPreview, 'compaction preserves base text, writer and time');
    await checkVersion(58219);
    c.close();
  } finally { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); }
});
