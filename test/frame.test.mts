// The frame runtime against a real edwind (E3 H1, spec 6.3, 7, 9.5): Edwin's core on the Node host with
// src/sync.ts as the protocol client, over a net.Socket wrapped to look like a WebSocket (one JSON text
// per send, newline framed on the wire). A second writer is an EditClient with an ot-sim style replica.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as ioTurn } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { makeDir, startEdwind, stopEdwind, EditClient, EDWIN, transport } from './edit-client.mts';
import type { Msg, TestDir, EdwindChild, ClientOptions, FakeSocket } from './edit-client.mts';
import { rng, randOp, transformOps } from './ot-sim.mts';
import type { EditOp, OTModule } from './ot-sim.mts';
import { makeDocument, assertOrdinaryFrameInput, type FakeEvent } from './frame-input.mts';
import { freshFrame } from './frame-runtime.mts';

type EdwinCore = any; // any: Edwin's core (src) is outside this program's types
type Batch = { seq: number; base: number; ops: EditOp[] };

const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');
const OT = require('../src/ot.ts') as OTModule;

let dir: TestDir, child: EdwindChild, Ed: EdwinCore, E: EdwinCore, L: EdwinCore, sync: EdwinCore;
let primitiveDocRequests = 0;
const note = (name: string, text: string) => { fs.writeFileSync(path.join(dir.dirs.notes, name), text); return name; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(pred: () => unknown, what = 'condition', ms = 8000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(10); } }
const settled = (b: EdwinCore) => until(() => !b.inflight && !b.queue.length && !b.sync.opening, `${b.name} settled`);
async function client(opts?: ClientOptions) { const c = new EditClient(dir.cfg.socket, opts); await c.connect(); const w = await c.hello(); assert.equal(w.t, 'welcome'); return c; }
const feed = async (keys: string[]) => { for (const k of keys) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const show = (b: EdwinCore) => { Ed.setWindowBuffer(b); E.current = b; };
const messages = () => Ed.getBuffer('*Messages*').text;
async function serverText(id: string) { const c = await client(); const o = await c.open(id); c.close(); return o.text; }

test('a legacy welcome rejects boot instead of leaving an online, unready frame', { timeout: 3000 }, async () => {
  const { Ed } = freshFrame();
  const states: string[] = [];
  let closed = false;
  const ws: FakeSocket = {
    onopen: null, onclose: null, onmessage: null, onerror: null,
    send(data) {
      assert.equal(JSON.parse(data).t, 'hello');
      queueMicrotask(() => ws.onmessage!({ data: JSON.stringify({ t: 'welcome', proto: 1, imageEpoch: 'old', boot: 'old', caps: {} }) }));
    },
    close() { closed = true; },
  };
  Ed.sync.on('state', (s: string) => states.push(s));
  const boot = Ed.bootServed({ transport: () => ws });
  ws.onopen!();
  await assert.rejects(boot, /edwind does not support frame bootstrap/i);
  assert.equal(closed, true);
  assert.equal(Ed.sync.state, 'offline');
  assert.ok(!states.includes('online'));
});

test('only a frame that booted as one may connect without booting', { timeout: 20000 }, async t => {
  const transport = () => { throw new Error('offline'); };
  const { Ed: standalone, L } = freshFrame(), frame = freshFrame().Ed;
  t.after(() => { standalone.sync.shutdown(); frame.sync.shutdown(); });
  standalone.boot();
  const { host } = standalone, { config } = host;
  Object.assign(host, { kind: 'browser' });
  const { storage } = host;
  await assert.rejects(standalone.bootServed({ sources: {}, transport }), /already booted/);
  assert.equal(host.storage, storage, 'the refused call changed nothing');
  assert.equal(host.config, config);
  assert.equal(L.evalText("(bound? '%image-server?)"), false);
  frame.bootFrame();
  await assert.rejects(frame.bootServed({ sources: {}, transport }), /already booted from other sources/);
});

test('an epoch change halfway through boot rejects the obsolete frame without applying the new image', { timeout: 5000 }, async () => {
  const { Ed, L } = freshFrame();
  const epochs: unknown[] = [];
  const resumes: unknown[] = [];
  Ed.sync.on('epoch', (event: unknown) => epochs.push(event));
  let dials = 0;
  const boot = Ed.bootServed({ transport: () => {
    const first = ++dials === 1;
    const epoch = first ? 'A' : 'B';
    const ws: FakeSocket = {
      onopen: null, onclose: null, onmessage: null, onerror: null,
      send(data) {
        resumes.push(JSON.parse(data).caps.bootstrap);
        const recv = (msg: Msg) => ws.onmessage!({ data: JSON.stringify(msg) });
        recv({ t: 'welcome', proto: 1, writer: 'epoch-writer', resume: 'private', imageEpoch: epoch, boot: epoch, caps: { bootstrap: true } });
        recv({ t: 'bootstrap-init', userInit: null });
        recv({ t: 'image', gen: 3, forms: [`(define image-probe "${epoch}")`] });
        if (first) ws.onclose!();
        else recv({ t: 'bootstrap-ready', stubs: [], candidates: [], notesRoot: null });
      },
      close() {},
    };
    queueMicrotask(() => ws.onopen!());
    return ws;
  } });
  try {
    await assert.rejects(boot, /image or command surface changed during frame attach/);
    assert.deepEqual(resumes, [{ epoch: null, gen: 0 }, { epoch: 'A', gen: 3 }]);
    assert.deepEqual(epochs.map(e => JSON.stringify(e)), ['{"epoch":"B","was":"A"}']);
    assert.equal(L.get('image-probe'), 'A');
    assert.equal(Ed.sync.ready, false);
  } finally { Ed.sync.shutdown(); }
});

test('a served init.scm that cannot be read tells which line', { timeout: 5000 }, async () => {
  const { Ed } = freshFrame();
  const socket: FakeSocket = { onopen: null, onmessage: null, onclose: null, onerror: null, close() {}, send() {} };
  const receive = (msg: Msg) => socket.onmessage!({ data: JSON.stringify(msg) });
  const boot = Ed.bootServed({ transport: () => socket });
  socket.onopen!();
  receive({ t: 'welcome', proto: 1, imageEpoch: 'init', boot: 'init', writer: 'init', resume: 'private', caps: { bootstrap: true } });
  receive({ t: 'bootstrap-init', userInit: '(define a 1)\n(define (f x)\n  (car x)\n' });
  try { assert.equal(Ed.E.echo, 'Error in ~/.config/edwin/init.scm: Unexpected end of input in the form at ~/.config/edwin/init.scm:2'); }
  finally { receive({ t: 'bootstrap-ready', stubs: [], candidates: [], notesRoot: null }); await boot; Ed.sync.shutdown(); }
});

test('edwind honors a bootstrap resume generation only in its own image epoch', async () => {
  const writer = await client();
  const first = '(define bootstrap-replay-first 1)', second = '(define bootstrap-replay-second 2)';
  try {
    for (const form of [first, second]) assert.ok(!(await writer.form(form)).error);
    const { imageEpoch, imageGen } = (await writer.call('status')).value;
    for (const [epoch, expected] of [[imageEpoch, [second]], ['another-image', [first, second]]] as const) {
      const frame = new EditClient(dir.cfg.socket, { kind: 'frame' });
      try {
        await frame.connect();
        const w = await frame.hello({ caps: { bootstrap: { epoch, gen: imageGen - 1 } } });
        assert.equal(w.caps.bootstrap, true);
        await frame.next(m => m.t === 'bootstrap-ready');
        const forms = frame.queue.filter(m => m.t === 'image').flatMap(m => m.forms);
        assert.deepEqual(forms.filter(form => form === first || form === second), expected);
      } finally { frame.close(); }
    }
  } finally { writer.close(); }
});

test('attach reports a refused init in the frame and still completes boot', async () => {
  const { Ed } = freshFrame();
  const init = path.join(dir.dirs.config, 'init.scm');
  fs.mkdirSync(path.join(dir.dirs.home, '.ssh'), { recursive: true });
  const protectedFile = path.join(dir.dirs.home, '.ssh', 'not-for-the-frame');
  fs.writeFileSync(protectedFile, '(define private-init 42)\n');
  fs.symlinkSync(protectedFile, init);
  try {
    const sync = await Ed.bootServed({ transport: transport(dir.cfg.socket) });
    assert.equal(sync.ready, true);
    assert.match(Ed.getBuffer('*Messages*').text, /Cannot read .*init\.scm: .*refused/i);
  } finally {
    Ed.sync.shutdown();
    fs.unlinkSync(init);
    fs.unlinkSync(protectedFile);
  }
});

/* A second writer whose replica follows R7.12 (the ot-sim Client over a real socket). */
class Writer {
  declare c: EditClient; declare id: string; declare inflight: Batch | null; declare queue: { ops: EditOp[] }[]; declare seq: number; declare acks: Set<number>; declare gen: number;
  declare text: string; declare sverText: string; declare sver: number; declare loop: Promise<void>;
  constructor(c: EditClient, id: string) { this.c = c; this.id = id; this.inflight = null; this.queue = []; this.seq = 0; this.acks = new Set(); this.gen = 0; }
  async open() { const o = await this.c.open(this.id); this.text = this.sverText = o.text!; this.sver = o.ver!; this.pump(); return this; }
  pump() { this.loop = (async () => { for (;;) { let m: Msg; try { m = await this.c.next(x => x.buf === this.id && (x.t === 'edits' || x.t === 'ack'), 1e9); } catch (e) { return; } this.recv(m); } })(); }
  local(ops: EditOp[]) {
    this.text = OT.apply(this.text, ops);
    if (!this.inflight) { this.inflight = { seq: ++this.seq, base: this.sver, ops }; this.send(); } else this.queue.push({ ops });
  }
  send() { this.c.send({ t: 'edit', buf: this.id, base: this.inflight!.base, seq: this.inflight!.seq, ops: this.inflight!.ops, undo: { g: 'w' + (++this.gen) } }); }
  recv(msg: Msg) {
    if (msg.t === 'ack') {
      if (this.acks.has(msg.seq)) return;
      assert.equal(msg.seq, this.inflight!.seq, 'ack for the wrong batch');
      this.acks.add(msg.seq);
      this.sverText = OT.apply(this.sverText, this.inflight!.ops); this.sver = msg.ver; this.inflight = null;
      if (this.queue.length) { const q = this.queue.shift()!; this.inflight = { seq: ++this.seq, base: this.sver, ops: q.ops }; this.send(); }
      return;
    }
    assert.equal(msg.ver, this.sver + 1, 'edits out of order');
    let R = OT.fromOps(msg.ops, this.sverText.length);
    let base = OT.apply(this.sverText, msg.ops);
    this.sverText = base; this.sver = msg.ver;
    if (this.inflight) {
      const [Rp, Ip] = OT.transform(R, OT.fromOps(this.inflight.ops, this.sverText.length - OT.delta(msg.ops)));
      this.inflight.ops = OT.toOps(Ip, base); this.inflight.base = this.sver; R = Rp; base = OT.applyOperation(base, Ip);
    }
    for (let i = 0; i < this.queue.length; i++) {
      const [Rp, Qp] = OT.transform(R, OT.fromOps(this.queue[i].ops, R.baseLen));
      this.queue[i].ops = OT.toOps(Qp, base); R = Rp; base = OT.applyOperation(base, Qp);
    }
    this.text = OT.apply(this.text, OT.toOps(R, this.text));
    assert.equal(this.text, base);
  }
  settled() { return until(() => !this.inflight && !this.queue.length, 'writer settled'); }
}

before(async () => {
  dir = makeDir();
  child = await startEdwind(dir);
  const host = createHost({ storage: memoryStorage(), workers: false });
  Ed = loadEdwin(host); E = Ed.E; L = (globalThis as unknown as { L: EdwinCore }).L;
  const dial = transport(dir.cfg.socket);
  sync = await Ed.bootServed({ device: 'frame-test', transport: () => {
    const ws = dial(), send = ws.send;
    ws.send = (text: string) => { if (JSON.parse(text).cmd === 'primitive-docs') primitiveDocRequests++; send(text); };
    return ws;
  } });
  await Ed.whenIdle();
});
after(async () => { if (sync) sync.shutdown(); if (child) await stopEdwind(child); });

test('a cold frame attached to edwind starts in editable Markdown scratch', async t => {
  const { Ed: core } = freshFrame();
  t.after(() => core.sync.shutdown());
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  const b = core.E.current;
  assert.equal(b.name, '*scratch*');
  assert.equal(b.mode, 'markdown-mode');
  assert.equal(b.text, '');
  assert.equal(b.modified, false);
  const text = '# Frame heading\nFrame body';
  for (const key of ['i', ...text, 'ESC', 'g', 'g'])
    core.feedKey(key === ' ' ? 'SPC' : key === '\n' ? 'RET' : key);
  await core.whenIdle();
  assert.equal(b.text, text);
  const rows = () => core.renderBuffer(b, { from: 0, runs: true });
  assert.ok(rows().find((row: EdwinCore) => row.text === '# Frame heading')?.runs.some((run: EdwinCore) => run.cls === 'markdown-heading-1'));
  core.feedKey('TAB');
  await core.whenIdle();
  assert.equal(rows().some((row: EdwinCore) => row.text === 'Frame body'), false);
  core.feedKey('TAB');
  await core.whenIdle();
  assert.ok(rows().some((row: EdwinCore) => row.text === 'Frame body'));
});

test('feature activation: no agentHub leaves the agent UI and key bindings absent', () => {
  const agentName = /^agent-(?:session|prompt)/;
  assert.equal(Ed.agentSessions, undefined);
  assert.deepEqual(L.commandNames().filter((name: string) => agentName.test(name)), []);
  assert.deepEqual(L.variableNames().filter((name: string) => agentName.test(name) && name.endsWith('-map')), []);
  assert.deepEqual([...E.aux.keys()].filter((name: string) => agentName.test(name)), []);
  assert.equal(L.evalText('(lookup-key global-map "C-c A !")'), false);
  assert.equal(L.evalText('(lookup-key global-map "C-c A p")'), false);
});

test('served replica receives encoding metadata and dispatches the file coding commands', async t => {
  const { Ed: core, L: l } = freshFrame();
  const replica = await core.bootServed({ transport: transport(dir.cfg.socket) });
  t.after(() => replica.shutdown());
  const id = ' frame-coding.txt', p = path.join(dir.dirs.notes, id);
  fs.writeFileSync(p, Buffer.from('café\n', 'latin1'));
  const b = await core.visit(id); core.setWindowBuffer(b);
  assert.equal(b.text, 'café\n');
  assert.deepEqual({ ...b.fileFormat }, { encoding: 'latin-1', bom: false, eol: 'lf', binary: false });
  l.call('set-buffer-file-coding-system', ['utf-8-bom']);
  await until(() => b.fileFormat.encoding === 'utf-8' && b.fileFormat.bom, 'live coding metadata');
  assert.equal(b.modified, true);
  assert.equal((await replica.save(b)).error, undefined);
  assert.deepEqual(fs.readFileSync(p), Buffer.from('\ufeffcafé\n'));
  l.call('revert-buffer-with-coding-system', ['latin-1']);
  await until(() => b.fileFormat.encoding === 'latin-1', 'reverted coding metadata');
  assert.equal(b.text, 'ï»¿cafÃ©\n');
  assert.deepEqual(fs.readFileSync(p), Buffer.from('\ufeffcafé\n'));
  const binId = 'frame-binary.ts';
  fs.writeFileSync(path.join(dir.dirs.notes, binId), Buffer.from([0, 0xff, 0x41]));
  const binary = await core.visit(binId);
  assert.equal(binary.readOnly, true);
  assert.equal(binary.fileFormat.binary, true);
  assert.equal(binary.text, '\x00ÿA');
  assert.match(core.getBuffer('*Messages*').text, /binary file opened read-only/i);
  const foldId = 'frame-to-binary.txt', foldPath = path.join(dir.dirs.notes, foldId);
  fs.writeFileSync(foldPath, 'a\nb\n');
  const folded = await core.visit(foldId);
  core.setBufferFolds(folded, [{ s: 1, e: 3 }]);
  fs.writeFileSync(foldPath + '~', Buffer.from([0, 0xff, 0x41]));
  fs.renameSync(foldPath + '~', foldPath);
  await until(() => folded.fileFormat.binary && folded.text === '\x00ÿA', 'live binary replacement');
  assert.equal(core.getBufferFolds(folded).length, 0);
});

test('named Evil write to a served alias uses the daemon save', async t => {
  const { Ed: core, L: l } = freshFrame();
  const replica = await core.bootServed({ transport: transport(dir.cfg.socket) });
  t.after(() => replica.shutdown());
  const id = 'frame-named-write.txt', file = path.join(dir.dirs.notes, id);
  const alias = 'frame-named-write-alias.txt', link = path.join(dir.dirs.notes, alias);
  fs.writeFileSync(file, Buffer.from('caf\xe9\r\n', 'latin1'));
  fs.linkSync(file, link);
  const b = await core.visit(id); core.setWindowBuffer(b);
  core.insertText(b, 'x');
  await settled(b);
  await l.call('evil-ex-execute', [`w ${alias}`]);
  await until(() => !b.saving && !b.modified, 'named save acknowledged');
  assert.deepEqual(fs.readFileSync(file), Buffer.from('xcaf\xe9\r\n', 'latin1'));
  assert.equal(b.file, file);
});

test('write-and-quit saves every queued edit before closing the attached frame', { timeout: 8000 }, async t => {
  const id = note('queued-write-quit.txt', 'base\n');
  const b = await sync.open(id); show(b);
  const sock: FakeSocket = sync.sock, receive = sock.onmessage!, send = sock.send;
  const firstAck = Promise.withResolvers<Parameters<typeof receive>[0]>();
  let holding = true, saved = false;
  sock.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (holding && msg.buf === id && msg.t === 'ack') firstAck.resolve(event);
    else receive(event);
  };
  sock.send = text => {
    const msg = JSON.parse(text);
    if (msg.buf === id && msg.t === 'save') saved = true;
    send(text);
  };
  const hooks = Ed.hooks, saveShared = hooks.saveShared, killEmacs = hooks.killEmacs;
  const saveStarted = Promise.withResolvers<boolean>(), exits: number[] = [];
  hooks.saveShared = (buf: EdwinCore) => {
    const result = saveShared(buf);
    saveStarted.resolve(saved);
    return result;
  };
  hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => {
    sock.onmessage = receive; sock.send = send;
    hooks.saveShared = saveShared; hooks.killEmacs = killEmacs;
    sync.close(id);
  });

  await type('iXY'); await keys('ESC');
  assert.ok(b.inflight && b.queue.length);
  const ack = await firstAck.promise;
  const command = type(':wq\n');
  const savedEarly = await saveStarted.promise;
  holding = false; receive(ack);
  await command;
  assert.equal(savedEarly, false, 'save must not overtake queued edits');
  assert.deepEqual(exits, [0]);
  await until(() => !b.saving, 'save response');
  assert.equal(fs.readFileSync(path.join(dir.dirs.notes, id), 'utf8'), 'XYbase\n');
});

test('a renamed live replica is not a match for the old saved shared ID', async t => {
  const id = note('layout-shared.md', '# heading\ntext from edwind\n'), moved = 'layout-moved.md';
  const { Ed: core, L: l } = freshFrame();
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  await core.layouts.start(dir.cfg.socket, false);
  t.after(() => core.sync.shutdown());
  const b = await core.visit(id);
  b.pt = 10;
  await l.call('layout-save', ['notes']);
  const writer = await client(); t.after(() => writer.close());
  assert.equal((await writer.call('rename-file', [{ src: id, dst: moved }])).value.to, moved);
  await until(() => b.id === moved && !b.sync.opening, 'the rename');
  const win = core.E.sel, point = b.pt;
  await assert.rejects(async () => l.call('layout-restore', ['notes']), /layout-shared\.md/);
  assert.equal(core.E.sel, win); assert.equal(core.E.current, b); assert.equal(b.pt, point);
  assert.equal(core.sync.buffers.has(id), false);
});

for (const mode of ['direct', 'gen'] as const) test(`saved layouts and chooser-time kills stay local to their attached frame (${mode})`, async t => {
  const contents = 'left line\nright line\n', id = note(`layout-frames-${mode}.txt`, contents);
  const attach = async (device: string) => {
    const { Ed: core, L: scheme } = freshFrame(mode);
    await core.bootServed({ device, transport: transport(dir.cfg.socket) });
    t.after(() => core.sync.shutdown());
    await core.layouts.start(dir.cfg.socket, false);
    await core.whenIdle();
    const b = await core.sync.open(id);
    const make = () => {
      const f = core.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
      t.after(() => f.destroy()); return f;
    };
    const capture = (f: EdwinCore) => { scheme.resetOps(); return scheme.call('frame-layout', [f, 4]); };
    return { core, scheme, b, make, capture };
  };
  const a = await attach('layout-client-a'), remote = await attach('layout-client-b');
  const first = a.make(), parked = a.make(), peer = remote.make();
  a.b.pt = 3; first.sel.start = 2; remote.b.pt = 15; peer.sel.start = 10;
  a.core.selectFrame(parked); a.b.pt = 11; parked.sel.start = 10; a.core.selectFrame(first);
  const root = (snap: EdwinCore) => snap[1][2][0][2];
  assert.equal(root(a.capture(parked))[2], 12, 'capture the parked window point, not the shared buffer point');
  const snap = a.capture(first), old = root(snap);
  assert.equal(old[0], first.sel); assert.equal(old[1], a.b); assert.equal(old[2], 4); assert.equal(old[3], 3);
  snap[1][2][0] = [0, 1, ['h', [old, [false, a.b, 8, 1, false]]]];
  a.scheme.call('frame-layout-apply!', snap);
  assert.equal(a.core.E.sel, a.core.windowList()[1]); assert.equal(a.b.pt, 7);
  assert.equal(root(a.capture(parked))[2], 12);
  a.core.selectFrame(parked); assert.equal(a.core.windowList().length, 1); assert.equal(a.b.pt, 11);
  const theirs = root(remote.capture(peer));
  assert.equal(theirs[0], peer.sel); assert.equal(theirs[1], remote.b); assert.equal(theirs[2], 16); assert.equal(theirs[3], 11);
  assert.equal(remote.core.E.frame, peer); assert.equal(remote.b.pt, 15);

  // Save a selected tab, then retire its replica from another connection while the chooser is open.
  a.core.selectFrame(first);
  // The earlier synthetic starts were deliberately mid-line. Paint before the suspending
  // visit so its token sees the actual (normalized) viewport rather than a pending redraw.
  a.core.render(); await a.core.whenIdle();
  const victim = note(`layout-killed-${mode}.txt`, 'do not reopen\n');
  await a.scheme.call('tab-new', [victim]); await a.scheme.call('layout-save', ['before kill']);
  await a.scheme.call('tab-close', []);
  a.core.deleteOtherWindows();
  const scratch = a.core.getBuffer('*scratch*'); a.core.setWindowBuffer(scratch);
  const original = first.sel;
  await remote.scheme.call('tab-rename', ['Peer view']);
  const keysA = async (...keys: string[]) => { for (const k of keys) a.core.feedKey(k); await a.core.whenIdle(); };
  await keysA('<cmd:layout-restore>');
  assert.match(a.core.E.mini.prompt, /Restore layout/i);
  const writer = await client(); t.after(() => writer.close());
  await writer.form(`(kill-buffer (get-buffer ${JSON.stringify(victim)}))`);
  await until(() => !a.core.sync.buffers.has(victim), 'selected replica killed during layout chooser');
  await keysA(...'before', 'SPC', ...'kill', 'RET');
  assert.equal(a.core.E.mini, null);
  if (a.core.E.current === a.b) {
    assert.ok(a.core.E.echo.includes(victim), a.core.E.echo);
    assert.equal(first.tabs.length, 1); assert.equal(a.core.windowList().length, 2); assert.equal(a.b.pt, 7);
  } else {
    assert.match(a.core.E.echo, /changed|stale/i);
    assert.equal(first.sel, original); assert.equal(a.core.E.current, scratch); assert.equal(a.core.windowList().length, 1);
  }
  assert.equal(a.core.sync.buffers.has(victim), false);
  assert.equal(root(a.capture(parked))[2], 12);
  assert.equal(peer.tab.name, 'Peer view'); assert.equal(peer.sel, theirs[0]);
  assert.equal(remote.core.windowList().length, 1); assert.equal(remote.b.pt, 15);
  assert.equal(await serverText(id), contents);
});

for (const mode of ['direct', 'gen'] as const) test(`next-error keeps the producer and cursor of each attached frame (${mode})`, async t => {
  const { Ed: core, L: scheme } = freshFrame(mode);
  const left = note(`left-error-${mode}.txt`, 'left\n'), right = note(`right-error-${mode}.txt`, 'right\n');
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  t.after(() => core.sync.shutdown());
  const frame = () => {
    const f = core.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    t.after(() => f.destroy()); return f;
  };
  const a = frame(), b = frame();
  const seed = (file: string) => scheme.evalText(`(next-error-set-list! '((${JSON.stringify(file)} 1)) 'compile)`);
  const step = async () => { core.feedKey('M-g'); core.feedKey('n'); await core.whenIdle(); };
  core.selectFrame(a); seed(left);
  core.selectFrame(b); seed(right);
  core.selectFrame(a); await step();
  assert.equal(core.E.current.id, left, 'selecting a sibling must not substitute its diagnostics');
  core.selectFrame(b); await step();
  assert.equal(core.E.current.id, right, 'visiting in the first frame must not advance the second');
});

for (const mode of ['direct', 'gen'] as const) test(`a jobs page completes beside a second attached frame's history report (${mode})`, async t => {
  const { Ed: core, L: scheme } = freshFrame(mode);
  const id = note(`report-frames-${mode}.txt`, 'source\n');
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  t.after(() => core.sync.shutdown());
  const source = await core.sync.open(id);
  const frame = () => {
    const f = core.makeFrame(null, { buffer: source, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    t.after(() => f.destroy()); return f;
  };
  const jobs = frame(), history = frame();
  const call = (name: string) => core.callWithEditorIO(scheme.intern(name), []);
  core.selectFrame(history); await call('undo-tree-visualize');
  const tree = core.E.current;
  assert.match(tree.text, /Undo Tree:/);
  const unchanged = [tree.ver, tree.text, tree.pt], hold = Promise.withResolvers<void>();
  const job = core.jobs.start({ name: 'Pending frame report' }, () => hold.promise);
  t.after(() => { hold.resolve(); return job.promise; });

  core.selectFrame(jobs);
  const gate = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>(), factory = core.jobsView;
  core.jobsView = (...args: unknown[]) => {
    const s = factory(...args), read = s.read.bind(s);
    s.read = async (...args: unknown[]) => { const p = await read(...args); reading.resolve(); await gate.promise; return p; };
    return s;
  };
  const opening = call('list-jobs');
  await Promise.race([reading.promise, opening.then(() => assert.fail('list-jobs bypassed its stream'))]);
  core.selectFrame(history); gate.resolve(); await opening;
  assert.equal(core.E.frame, history); assert.equal(core.E.current, tree);
  assert.deepEqual([tree.ver, tree.text, tree.pt], unchanged);
  assert.match(jobs.sel.buffer.text, /Pending frame report/);
  assert.equal(source.text, 'source\n');
});

test('a frame does not start a journal read on an edwind that cannot cancel it', async t => {
  const { Ed: core } = freshFrame();
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  t.after(() => core.sync.shutdown());
  const source = await core.sync.open(note('older-history.txt', 'unchanged'));
  delete core.sync.welcome.caps.historyReadCancel;
  const send = t.mock.method(core.sync.sock as { send: (msg: string) => void }, 'send');
  const reply = await core.sync.call({ cmd: 'buffer-history', args: [{ action: 'inspect' }],
    buf: source.id, cancel: { cancelled: false, onCancel: null } });
  assert.match(reply.error?.report ?? '', /update.*edwind/i);
  assert.ok(!send.mock.calls.some(c => JSON.parse(c.arguments[0]).cmd === 'buffer-history'));
});

for (const mode of ['direct', 'gen'] as const) test(`view page cannot publish across a daemon disconnect (${mode})`, { timeout: 20000 }, async t => {
  const contents = 'previous complete report\n', id = note(`stream-${mode}.txt`, contents);
  const attach = async (device: string) => {
    const { Ed: core, L: scheme } = freshFrame(mode);
    await core.bootServed({ device, transport: transport(dir.cfg.socket) });
    t.after(() => core.sync.shutdown());
    const subject = await core.sync.open(id);
    const f = core.makeFrame(null, { buffer: subject, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
    t.after(() => f.destroy());
    const stream = scheme.call('view-stream-open', [subject, [scheme.intern('history')]]);
    return { core, scheme, subject, stream };
  };
  const a = await attach('stream-a'), b = await attach('stream-b');
  assert.throws(() => b.scheme.call('view-stream-close!', [a.stream]));
  const folder = path.join(dir.dirs.notes, `listing-${mode}`);
  fs.mkdirSync(folder); fs.writeFileSync(path.join(folder, 'before'), '');
  const call = (name: string, ...args: unknown[]) => a.core.callWithEditorIO(a.scheme.intern(name), args);
  await call('dired', folder.replace(/\\/g, '/'));
  const listing = a.core.E.current, owner = a.core.E.frame;
  assert.match(listing.text, /before/);
  fs.writeFileSync(path.join(folder, 'after'), '');
  // Hold a real directory page between the RPC reply and its Scheme renderer.
  const factory = a.core.directoryView;
  let gate = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  a.core.directoryView = (...args: unknown[]) => {
    const source = factory(...args), read = source.read.bind(source);
    source.read = async (...args: unknown[]) => { const page = await read(...args); ready.resolve(); await gate.promise; return page; };
    return source;
  };
  // Another local frame shares this daemon connection and command runtime.
  const refresh = call('dired-revert');
  await ready.promise;
  const sibling = a.core.makeFrame(null, { buffer: a.subject, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => sibling.destroy());
  a.core.selectFrame(sibling);
  gate.resolve(); await refresh;
  assert.match(listing.text, /after/);
  assert.equal(a.core.E.frame, sibling); assert.equal(sibling.sel.buffer, a.subject);
  a.core.selectFrame(owner);
  const prior = [listing.text, listing.ver, listing.pt];
  fs.writeFileSync(path.join(folder, 'not-published'), '');
  gate = Promise.withResolvers<void>(); ready = Promise.withResolvers<void>();
  const pending = call('dired-revert');
  const refused = assert.rejects(pending);
  await ready.promise; a.core.sync.shutdown();
  try { await refused; } finally { gate.resolve(); }
  await a.core.whenIdle();
  assert.equal(a.core.E.current, listing); assert.deepEqual([listing.text, listing.ver, listing.pt], prior);
  assert.equal(a.subject.text, contents); assert.equal(b.subject.text, contents);
  const peer = await b.core.callWithEditorIO(b.scheme.get('view-stream-next'), [b.stream, 8, 2]);
  assert.ok(peer[0].length > 0, 'the other client can still page the shared history');
  b.scheme.call('view-stream-close!', [b.stream]);
  assert.equal(await serverText(id), contents);
});

test('a disconnected restore keeps the unsaved replica of the same daemon and ID', async () => {
  const id = note('layout-offline.md', 'disk\n');
  const { Ed: core, L: l } = freshFrame();
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  await core.layouts.start(dir.cfg.socket, false);
  const b = await core.visit(id);
  await l.call('layout-save', ['offline']);
  core.sync.shutdown();
  await until(() => core.sync.state === 'offline', 'frame to disconnect');
  b.pt = 0; core.insertText(b, 'unsaved ');
  core.setWindowBuffer(core.getBuffer('*scratch*'));
  await l.call('layout-restore', ['offline']);
  assert.equal(core.E.current, b);
  assert.equal(b.text, 'unsaved disk\n');
  assert.equal(b.modified, true);
});

for (const mode of ['direct', 'gen'] as const) test(`${mode}: a changed session label cannot give daemon B a layout from replica A`, async t => {
  const id = note('layout-same-name.md', 'original\n'), fixture = makeDir(), daemon = await startEdwind(fixture);
  const a = freshFrame(mode), b = freshFrame(mode);
  t.after(async () => { a.Ed.sync.shutdown(); b.Ed.sync.shutdown(); await stopEdwind(daemon); fs.rmSync(fixture.root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(fixture.dirs.notes, id), 'unrelated\n');
  await a.Ed.bootServed({ transport: transport(dir.cfg.socket) });
  await a.Ed.layouts.start(dir.cfg.socket, false); const original = await a.Ed.visit(id);
  await a.Ed.layouts.start(fixture.cfg.socket, false); await a.L.call('layout-save', ['retained']);
  await b.Ed.bootServed({ transport: transport(fixture.cfg.socket) });
  await b.Ed.layouts.start(fixture.cfg.socket, false); const impostor = await b.Ed.visit(id);
  const key = 'edwin:layout:layout-retained', scratch = b.Ed.getBuffer('*scratch*');
  b.Ed.host.storage.set(key, a.Ed.host.storage.get(key)); b.Ed.setWindowBuffer(scratch);
  assert.equal(impostor.text, 'unrelated\n');
  await assert.rejects(async () => b.L.call('layout-restore', ['retained']), /layout-same-name\.md/);
  assert.equal(b.Ed.E.current, scratch);
  a.Ed.setWindowBuffer(a.Ed.getBuffer('*scratch*')); await a.L.call('layout-restore', ['retained']);
  assert.equal(a.Ed.E.current, original);
});

test('a saved shared FIFO is never opened, and edwind stays responsive', { timeout: 8000 }, async t => {
  // Isolate the FIFO: a regression must not wedge the suite's shared daemon.
  const fixture = makeDir(), daemon = await startEdwind(fixture);
  const { Ed: core, L: l } = freshFrame();
  t.after(async () => { core.sync.shutdown(); await stopEdwind(daemon, 'SIGKILL'); fs.rmSync(fixture.root, { recursive: true, force: true }); });
  await core.bootServed({ transport: transport(fixture.cfg.socket) });
  await core.layouts.start(fixture.cfg.socket, false);
  const id = 'layout-fifo.md';
  const file = path.join(fixture.dirs.notes, id);
  const buffer = { kind: 'shared', name: id, source: fixture.cfg.socket };
  execFileSync('mkfifo', [file]);
  core.host.storage.set('edwin:layout:layout-fifo', JSON.stringify({ version: 2, selected: 0, tabs: [{
    selected: 0, history: [], root: { buffer, point: 0, start: 0, hscroll: 0, previous: [] },
  }] }));
  const original = core.E.current;
  await assert.rejects(async () => l.call('layout-restore', ['fifo']), /layout-fifo\.md/);
  assert.equal(core.E.current, original);
  assert.equal(core.sync.buffers.has(id), false);
  assert.ok(!(await core.sync.call({ cmd: 'status' })).error);
});

test('served boot binds the palette without enabling Agent Hub commands or keys', () => {
  const palette = L.intern('command-palette');
  assert.ok(L.isCommand(palette));
  assert.ok(Ed.whereIs(palette).includes('SPC SPC'));
  for (const name of ['agent-sessions', 'agent-prompt-compose', 'agent-session-answer']) {
    assert.equal(L.isCommand(L.intern(name)), false, name);
  }
  assert.equal(Ed.lookupKey('C-c A p', E.win), undefined);
  assert.equal(Ed.lookupKey('C-c A !', E.win), undefined);
});

test('served M-x and buffer completion reuse a narrowed read-only replica', async () => {
  const { Ed: core, L: l } = freshFrame();
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  try {
    const id = note('picker-replica.txt', 'outside inside outside');
    const b = await core.sync.visit(id, true);
    l.evalText('(evil-emacs-state) (narrow-to-region 9 15) (set-buffer-read-only! #t)');
    core.setWindowBuffer(core.getBufferCreate('picker local origin'));
    for (const k of ['<cmd:execute-extended-command>', ...'consult-buffer', 'RET']) core.feedKey(k);
    await until(() => core.E.mini?.prompt === 'Switch to: ', 'buffer picker');
    for (const k of [...id, 'RET']) core.feedKey(k);
    await core.whenIdle();
    assert.equal(core.E.current, b);
    assert.equal(l.evalText('(buffer-string)'), 'inside');
    assert.equal(l.evalText('(buffer-read-only?)'), true);
    assert.equal(await serverText(id), 'outside inside outside');
  } finally { core.sync.shutdown(); }
});

test('served text commands edit and undo only the accessible replica', async () => {
  const { Ed: core, L: l } = freshFrame();
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  try {
    const prefix = 'outside\n\n', suffix = '\n\noutside';
    const source = 'one two three four', id = note('scheme-text-commands.txt', prefix + source + suffix);
    const b = await core.sync.visit(id, true);
    l.evalText(`(evil-emacs-state) (set! fill-column 8)
                (narrow-to-region ${prefix.length + 1} ${prefix.length + source.length + 1})
                (set-buffer-read-only! #t)`);
    const press = async (key: string) => {
      core.feedKey(key);
      await core.whenIdle();
      await settled(b);
    };
    await press('M-u');
    assert.match(core.E.echo, /read.only/i);
    assert.equal(await serverText(id), prefix + source + suffix);

    l.evalText('(set-buffer-read-only! #f)');
    await press('M-u');
    await press('<cmd:fill-paragraph>');
    const filled = prefix + 'ONE two\nthree\nfour' + suffix;
    assert.equal(await serverText(id), filled);
    l.evalText('(evil-normal-state)');
    await press('J');
    assert.equal(await serverText(id), prefix + 'ONE two three\nfour' + suffix);
    await press('<cmd:undo>');
    assert.equal(await serverText(id), filled);
    assert.equal(l.evalText('(buffer-string)'), 'ONE two\nthree\nfour');
  } finally { core.sync.shutdown(); }
});

test('served palette visits leave typing live and do not replace a subsequent buffer choice', { timeout: 8000 }, async t => {
  const id = note('detached-palette-visit.txt', 'late replica\n');
  const { Ed: core, L: l } = freshFrame();
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  t.after(() => core.sync.shutdown());
  const ws: FakeSocket = core.sync.sock, send = ws.send;
  const held = Promise.withResolvers<string>();
  ws.send = (text: string) => {
    const msg = JSON.parse(text);
    if (msg.t === 'open' && msg.buf === id) held.resolve(text);
    else send(text);
  };
  const origin = core.getBufferCreate('palette visit origin');
  core.setWindowBuffer(origin);
  l.evalText('(evil-normal-state)');
  core.feedKey('<cmd:command-palette>');
  await until(() => core.E.mini, 'palette prompt');
  for (const k of [...`f:${id}`]) core.feedKey(k);
  await until(() => core.miniView().items.some((item: { label: string }) => item.label.includes(id)), 'palette candidate');
  core.feedKey('RET');
  const request = await held.promise;
  for (const k of ['i', 'x', 'ESC']) core.feedKey(k);
  await until(() => origin.text === 'x', 'edit while the open request is held');
  const newer = core.getBufferCreate('newer visit selection');
  core.setWindowBuffer(newer);
  ws.send = send;
  send(request);
  const job = core.jobs.list().find((j: { name: string }) => j.name === `Open ${id}`);
  assert.ok(job, 'the delayed open is tracked');
  const opened = await job.promise;
  assert.equal(opened.text, 'late replica\n');
  assert.equal(core.E.sel.buffer, newer);
});

test('served inventory fails on a rejected root and reports skipped descendants', { timeout: 8000 }, async t => {
  const { Ed: core, L: l } = freshFrame();
  await core.bootServed({ transport: transport(dir.cfg.socket) });
  t.after(() => core.sync.shutdown());
  const call = core.sync.call;
  t.mock.method(core.sync, 'call', (opts: { cmd: string; args: { dir: string }[] }) => {
    if (opts.cmd === 'fs-project-files') {
      if (opts.args[0].dir === 'inaccessible')
        return Promise.resolve({ error: { condition: 'refused_path', report: 'Permission denied' } });
      if (opts.args[0].dir === 'readable')
        return Promise.resolve({ value: { names: ['readable/a.txt'], skippedDirs: 1 } });
    }
    return call(opts);
  });
  l.set('project-root', 'inaccessible');
  core.feedKey('<cmd:command-palette>');
  const inventory = (root: string) => core.jobs.list().find((j: EdwinCore) => j.name === 'Palette project files' && j.owner === root);
  await until(() => inventory('inaccessible')?.state === 'failed', 'failed inventory');
  assert.match(core.E.miniFlash || core.E.echo, /Cannot list project: Permission denied/);
  core.feedKey('C-g');
  await core.whenIdle();
  l.set('project-root', 'readable');
  core.feedKey('<cmd:command-palette>');
  await until(() => inventory('readable')?.state === 'done', 'partial inventory');
  assert.match(inventory('readable').progress.message, /skipped 1 unreadable directory/);
  assert.match(core.E.mini.status, /skipped 1 unreadable directory/);
  for (const k of 'f:readable/a.txt') core.feedKey(k);
  await until(() => core.miniView().items.some((item: { label: string }) => item.label === 'readable/a.txt'), 'a readable file is still offered');
  core.feedKey('C-g');
  await core.whenIdle();
});

test('R4.11 served boot: no frame, the shipped Scheme loaded, nothing read from browser stores, candidates set', async () => {
  assert.equal(E.frames.length, 0); assert.equal(E.frame, null);
  assert.equal(sync.state, 'online'); assert.equal(sync.cid, sync.welcome.writer); assert.equal(sync.ready, true);
  assert.ok(L.get('evil-mode') !== undefined || L.fnOrNull(L.intern('evil-normal-state')), 'evil.scm loaded');
  assert.equal(L.get('wiki-candidates') !== undefined, true);
  assert.equal(L.truthy(L.evalText('(image-server?)')), false, 'a frame is not the image server');
  assert.ok(Ed.getBuffer('*scratch*') && Ed.getBuffer('*Messages*'), 'the local buffers');
  assert.equal(Ed.getBuffer('*scratch*').shared, undefined);
  assert.ok(L.isCommand(L.intern('describe-browser-keys')) && L.isCommand(L.intern('eval-in-frame')));
});

test('E3 H3 gap 4: served boot evaluates the shipped Scheme without buffers; the buffer list is *scratch* and *Messages*', () => {
  assert.deepEqual(E.buffers.map((b: EdwinCore) => b.name).sort(), ['*Messages*', '*scratch*']);
  assert.equal(Number(L.evalText('(length (buffer-list))')), 2);
  /* The shipped Scheme and init.scm were evaluated without visiting them. */
  for (const f of ['emacs', 'evil', 'markdown', 'notes-syntax', 'address', 'init']) assert.equal(L.truthy(L.evalText(`(featurep '${f})`)), true, `(provide '${f})`);
  assert.ok(L.isCommand(L.intern('markdown-todo-cycle')) && L.isCommand(L.intern('evil-normal-state')));
  assert.equal(Ed.getBuffer('emacs.scm'), null); assert.equal(Ed.getBuffer('init.scm'), null);
});

test('owner init runs in edwind and its frames, with model settings guarded and scratch settings honored', async () => {
  const guarded = makeDir();
  /* The owner's init.scm runs in edwind and in each frame, but only edwind passes the models guard. */
  fs.writeFileSync(path.join(guarded.dirs.config, 'init.scm'),
    `(when (featurep 'models) (define init-models-side #t))
(define initial-page-title (and (bound? 'page-title) (page-title)))
(define init-tail #t)
(set! initial-major-mode 'scheme-interaction-mode)
(set! initial-scratch-message "(+ 20 22)")\n`);
  const { Ed, L } = freshFrame();
  Ed.hooks.beforeUserInit = () => L.CMD('page-title', '', '', 'Read the embedding page title.', () => 'My page');
  const daemon = await startEdwind(guarded);
  const s = new EditClient(guarded.cfg.socket);
  try {
    await s.connect();
    assert.equal((await s.hello()).t, 'welcome');
    await Ed.bootServed({ transport: transport(guarded.cfg.socket) });
    await Ed.whenIdle();
    assert.equal(L.truthy(L.evalText("(featurep 'models)")), false);
    assert.equal(L.truthy(L.evalText('init-tail')), true);
    assert.equal(L.truthy(L.evalText("(bound? 'init-models-side)")), false);
    assert.ok(L.isCommand(L.intern('page-title')));
    assert.equal(L.evalText('initial-page-title'), 'My page');
    assert.equal((await s.form("(list (bound? 'page-title) initial-page-title)")).value, '(#f #f)');
    assert.doesNotMatch(L.evalText('(with-current-buffer "*Messages*" (buffer-string))'), /init\.scm/);
    assert.equal((await s.form("(list (featurep 'models) init-models-side init-tail)")).value, '(#t #t #t)');
    assert.equal(Ed.E.current.name, '*scratch*');
    assert.equal(Ed.E.current.mode, 'scheme-interaction-mode');
    assert.equal(Ed.E.current.text, '(+ 20 22)');
    assert.equal(Ed.E.current.modified, false);
    assert.equal((await s.form('(with-current-buffer "*scratch*" (list (major-mode) (buffer-string)))')).value,
      '(scheme-interaction-mode "(+ 20 22)")');
  } finally {
    s.close();
    Ed.sync.shutdown();
    await stopEdwind(daemon);
  }
});

test('open, snap, typing becomes one edit batch per command, the ack lands and the server has the text', async () => {
  const id = note('a.md', 'hello\n');
  const w = await client(); const wo = await w.open(id); assert.equal(wo.text, 'hello\n');
  const b = await sync.open(id);
  assert.equal(b.shared, true); assert.equal(b.text, 'hello\n'); assert.equal(b.sver, 0); assert.equal(b.readOnly, false);
  assert.ok(E.buffers.includes(b)); assert.equal(b.meta.file, path.join(dir.dirs.notes, 'a.md'));
  show(b);
  await type('iXY'); await keys('ESC');
  await settled(b);
  assert.equal(b.text, 'XYhello\n');
  /* The first self-insert goes out at once; the second waits in the queue (R7.12): two batches of one undo group. */
  const e = await w.next(m => m.t === 'edits' && m.buf === id);
  assert.deepEqual(e.ops, [[0, '', 'X']]);
  assert.equal(e.by.kind, 'frame'); assert.equal(e.by.cid, sync.cid); assert.equal(e.by.device, 'frame-test');
  const e2 = await w.next(m => m.t === 'edits' && m.buf === id);
  assert.deepEqual(e2.ops, [[1, '', 'Y']]);
  assert.equal(b.hist.length, 2); assert.equal(b.hist[0].cid, sync.cid); assert.ok(b.hist[0].undo.g);
  assert.equal(b.hist[0].undo.g, b.hist[1].undo.g, 'a run of self-inserts is one undo group');
  assert.equal(await serverText(id), 'XYhello\n');
  /* A second command is a second group. */
  await type('A!'); await keys('ESC'); await settled(b);
  assert.equal(b.text, 'XYhello!\n'); assert.equal(b.hist.length, 3); assert.notEqual(b.hist[2].undo.g, b.hist[0].undo.g);
  assert.equal(await serverText(id), 'XYhello!\n');
  w.close();
});

test('remote edits arrive with their origin and transform against the pending local batch', async () => {
  const id = note('r.md', 'abc\n');
  const b = await sync.open(id); show(b);
  const w = await client(); await w.open(id);
  let edited = 0; const off = Ed.onFrameEvent(() => { edited++; });
  const ack = await w.edit(id, b.sver, [[3, '', 'Z']]);
  assert.equal(ack.t, 'ack');
  await until(() => b.text === 'abcZ\n', 'the remote insert');
  assert.equal(b.sver, ack.ver);
  assert.equal(b.hist[b.hist.length - 1].cid !== sync.cid, true);
  /* Hold our own batch in flight by sending through a stalled path: a local insert and a remote one before the ack. */
  Ed.applyOps(b, [[0, '', 'L']], 'local');
  assert.ok(b.inflight, 'the local batch is in flight');
  await settled(b);
  assert.equal(b.text, 'LabcZ\n'); assert.equal(await serverText(id), 'LabcZ\n');
  off(); w.close();
});

test('buffer-server-version: the frame reads the settled sequenced version, and edwind compares the same number', { timeout: 8000 }, async () => {
  const id = note('server-version.md', 'abc\n');
  const b = await sync.open(id); show(b); await settled(b);
  const frameVersion = () => L.evalText('(buffer-server-version)');
  const onEdwind = async (form: string) => {
    L.evalText(`(define server-version-probe 'waiting)
      (future-then (server-eval-async '${form}) (lambda (v) (set! server-version-probe v)))`);
    await until(() => L.evalText('server-version-probe') !== L.evalText("'waiting"), 'the edwind reply');
    return L.evalText('server-version-probe');
  };
  assert.equal(frameVersion(), b.sver);
  /* Not (buffer-version): that is the mirror's own count of local changes. */
  assert.notEqual(Number(L.evalText('(buffer-version)')), b.sver);
  /* A local batch not yet acknowledged has no server version yet. */
  Ed.applyOps(b, [[0, '', 'L']], 'local');
  assert.ok(b.inflight);
  assert.equal(frameVersion(), false);
  await settled(b);
  assert.equal(frameVersion(), b.sver);
  /* One remote batch of two ops is one server version; edwind's buffer-version counts the ops. */
  const w = await client(); await w.open(id);
  const ack = await w.edit(id, b.sver, [[0, '', 'X'], [5, '', 'Y']]);
  assert.equal(ack.t, 'ack');
  await until(() => b.sver === ack.ver, 'the remote batch');
  assert.equal(frameVersion(), ack.ver);
  const name = JSON.stringify(b.name);
  assert.equal(await onEdwind(`(buffer-server-version (get-buffer ${name}))`), ack.ver);
  assert.notEqual(await onEdwind(`(buffer-version (get-buffer ${name}))`), ack.ver);
  /* An unshared buffer has none, in the frame and on edwind. */
  assert.equal(L.evalText('(buffer-server-version (get-buffer-create " *unshared*"))'), false);
  assert.equal(await onEdwind('(buffer-server-version (get-buffer-create " *unshared*"))'), false);
  w.close();
});

test('randomised convergence: 200 interleaved steps of frame and writer edits end with equal texts', async () => {
  const id = note('c.md', 'the quick brown fox\njumps over\n');
  const b = await sync.open(id); show(b);
  const wc = await client(); const w = await new Writer(wc, id).open();
  const r = rng(7);
  for (let i = 0; i < 200; i++) {
    const k = r.int(0, 9);
    if (k < 4) { const op = randOp(r, b.text); if (op) Ed.applyOps(b, [op], 'local'); }
    else if (k < 8) { const op = randOp(r, w.text); if (op) w.local([op]); }
    else await ioTurn(); // let either replica receive replies without imposing a delay
  }
  await settled(b); await w.settled();
  await until(() => b.sver === w.sver, 'both replicas at the same version');
  assert.equal(b.text, w.text);
  assert.equal(b.text, await serverText(id));
  assert.equal(String(b.sync.sverText), b.text);
  wc.close();
});

// Exercise slices spanning a real chunk seam, not merely offset 2048 of a flat string.
function assertShadowSeam(b: EdwinCore, left: string, right: string) {
  const shadow = b.sync.sverText;
  assert.equal(shadow.ch[0].at(-1), left);
  assert.equal(shadow.ch[1][0], right);
  assert.equal(shadow.flat, null);
}

test('remote CRLF replacement and hashed acks agree with a flat shadow through both pending batches', async t => {
  const p = 2047, prefix = 'x'.repeat(p), suffix = 'AB' + 'y'.repeat(2400);
  const id = note('shadow-crlf.txt', prefix + '\n' + suffix);
  const w = await client(); t.after(() => w.close()); await w.open(id);
  // A disk open normalizes CRLF. Put a literal CR into the server text *before* the frame snapshots it.
  assert.equal((await w.edit(id, 0, [[p, '', '\r']])).t, 'ack');
  const b = await sync.open(id);
  const initial = prefix + '\r\n' + suffix + '!';
  assert.equal((await w.edit(id, 1, [[initial.length - 1, '', '!']])).t, 'ack');
  await until(() => b.sver === 2);
  assertShadowSeam(b, '\r', '\n');

  const remote: EditOp[] = [[p, '\r\n', '<remote>']], local: EditOp[] = [[p + 2, 'A', 'ii']], queued: EditOp[] = [[p + 3, 'iB', 'q']];
  const [remoteAfterLocal, ip] = transformOps(remote, local, initial);
  const [, qp] = transformOps(remoteAfterLocal, queued, OT.apply(initial, local));
  const afterRemote = OT.apply(initial, remote), afterLocal = OT.apply(afterRemote, ip), final = OT.apply(afterLocal, qp);

  // Hold the sequenced edits in the receive path. Both local edits then really go through local(); the
  // daemon must rebase the first on its stale base, and only its durable ack can send the queued one.
  const inbox: Msg[] = [], receive = sync.sock.onmessage;
  t.mock.method(sync.sock, 'onmessage', (e: { data: string }) => {
    const m = JSON.parse(e.data);
    if (m.buf === id && (m.t === 'edits' || m.t === 'ack')) inbox.push(m); else receive(e);
  });
  async function deliver(kind: 'edits' | 'ack', ver: number, text: string) {
    await until(() => inbox.length, `${kind} v${ver}`);
    const m = inbox.shift()!; assert.equal(m.t, kind); assert.equal(m.ver, ver);
    const h = OT.hash(text); // the flat reference, not the frame's current shadow or display
    receive({ data: JSON.stringify({ ...m, h }) });
    assert.equal(b.sver, ver); assert.equal(b.sync.opening, null, 'the reference hash was accepted without a resnapshot');
    assert.equal(OT.hash(b.sync.sverText), h);
    assert.equal(String(b.sync.sverText), text); assert.equal(b.text, final);
  }
  assert.equal((await w.edit(id, 2, remote)).t, 'ack');
  Ed.applyOps(b, local, 'local'); Ed.applyOps(b, queued, 'local');
  assert.deepEqual(b.inflight.ops, local); assert.deepEqual(b.queue.map((q: Batch) => q.ops), [queued]);
  await deliver('edits', 3, afterRemote);
  assert.equal(b.inflight.base, 3); assert.deepEqual(b.inflight.ops, ip); assert.deepEqual(b.queue.map((q: Batch) => q.ops), [qp]);
  await deliver('ack', 4, afterLocal);
  assert.equal(b.inflight.base, 4); assert.deepEqual(b.inflight.ops, qp); assert.deepEqual(b.queue, []);
  await deliver('ack', 5, final);
  assert.equal(b.inflight, null); assert.equal(await serverText(id), final);
});

test('a refused later op leaves previously acknowledged text intact', async t => {
  const id = note('shadow.txt', 'abc😀\n');
  const b = await sync.open(id);
  const w = await client(); await w.open(id);
  assert.equal((await w.edit(id, 0, [[0, '', 'Z']])).t, 'ack');
  await until(() => b.sver === 1);
  const shadow = b.sync.sverText; assert.notEqual(typeof shadow, 'string', 'rollback on an already published mutable rope');
  const error = t.mock.method(console, 'error', (..._args: unknown[]) => {});
  // The second replacement consumes part of the first. The third deletes the wrong text;
  // restoring the original requires undoing both successful ops in reverse order.
  sync.sock.onmessage({ data: JSON.stringify({ t: 'edits', buf: id, ver: 2, by: { kind: 'server' }, ops: [[1, 'a', 'xy'], [2, 'yb', 'Q'], [3, '?', '']] }) });
  assert.equal(error.mock.callCount(), 1);
  assert.match(String(error.mock.calls[0].arguments[2]), /text at 3 is not the one the op deletes/); error.mock.restore();
  assert.equal(String(b.sync.sverText), 'Zabc😀\n'); assert.equal(b.text, 'Zabc😀\n'); assert.equal(b.sver, 1);
  assert.equal((await w.edit(id, 1, [[1, 'a', 'xy'], [3, 'b', '']])).t, 'ack');
  await until(() => b.sver === 2);
  assert.equal(b.text, 'Zxyc😀\n'); assert.equal(String(b.sync.sverText), b.text);
  w.close();
});

test('a remote deletion spans a surrogate pair split across acknowledged chunks', async t => {
  const p = 2046, prefix = 'x'.repeat(p), suffix = 'y'.repeat(2400), hi = '\ud83d', lo = '\ude00';
  const id = note('shadow-surrogate.txt', '');
  const w = await client(); t.after(() => w.close()); await w.open(id);
  // chunkify normally keeps a pair together. Delete its separator *after* chunking to make a legal
  // pair across the seam: [... high _] [low ...] → [... high] [low ...].
  assert.equal((await w.edit(id, 0, [[0, '', prefix + hi + '_' + lo + suffix]])).t, 'ack');
  const b = await sync.open(id);
  assert.equal((await w.edit(id, 1, [[p + 1, '_', '']])).t, 'ack');
  await until(() => b.sver === 2); assertShadowSeam(b, hi, lo);
  const error = t.mock.method(console, 'error', (..._args: unknown[]) => {});
  sync.sock.onmessage({ data: JSON.stringify({ t: 'edits', buf: id, ver: 3, by: { kind: 'server' }, ops: [[p, hi, '']] }) });
  assert.equal(error.mock.callCount(), 1); assert.match(String(error.mock.calls[0].arguments[2]), /splits a surrogate pair/);
  error.mock.restore(); assert.equal(b.sver, 2);
  assert.equal((await w.edit(id, 2, [[p, '😀', '']])).t, 'ack'); await until(() => b.sver === 3);
  assert.equal(String(b.sync.sverText), prefix + suffix); assert.equal(b.text, prefix + suffix);
});

test('R6.15-R6.18 undo by group: u takes a whole group back, C-r redoes, a partial undo names the other writer', async () => {
  const id = note('u.md', 'abc\n');
  const b = await sync.open(id); show(b);
  await type('iXY'); await keys('ESC'); await settled(b);
  assert.equal(b.text, 'XYabc\n');
  await keys('u'); await settled(b);
  assert.equal(b.text, 'abc\n');
  const u = b.hist[b.hist.length - 1];
  assert.equal(u.undo.of, b.hist[b.hist.length - 2].undo.g, 'the undo batch names the group it undoes');
  assert.equal(await serverText(id), 'abc\n');
  await keys('C-r'); await settled(b);
  assert.equal(b.text, 'XYabc\n'); assert.equal(await serverText(id), 'XYabc\n');
  assert.equal(b.hist[b.hist.length - 1].undo.of, undefined, 'redo is a new group');
  await keys('u'); await settled(b); assert.equal(b.text, 'abc\n');
  /* Partial: our PQ, then another writer deletes the Q; undo removes what is left and says so. */
  await type('iPQ'); await keys('ESC'); await settled(b);
  assert.equal(b.text, 'PQabc\n');
  const w = await client(); await w.open(id);
  const ack = await w.edit(id, b.sver, [[1, 'Q', '']]); assert.equal(ack.t, 'ack');
  await until(() => b.text === 'Pabc\n', 'the remote delete');
  await keys('u'); await settled(b);
  assert.equal(b.text, 'abc\n');
  assert.match(messages(), /Undo \(partial/);
  assert.equal(await serverText(id), 'abc\n');
  /* Nothing of ours left to undo locally: the server fallback answers. */
  const before = messages().length;
  await keys('u');
  await until(() => /^(Undo(?: \(partial.*\))?|No further undo information)$/m.test(messages().slice(before)), 'the server undo reply');
  assert.ok(b.text === 'abc\n' || b.text === 'PQabc\n');
  w.close();
});

test('a change that goes on into Insert is one undo step in a shared buffer too', async () => {
  const text = 'one two\nthree\n';
  for (const [command, changed] of [['oX', 'one two\nX\nthree\n'], ['OX', 'X\none two\nthree\n'], ['cwX', 'X two\nthree\n'],
    ['CX', 'X\nthree\n'], ['ccX', 'X\nthree\n']]) {
    const id = note(`undo-into-insert-${command}.txt`, text), b = await sync.open(id); show(b);
    await type(command + 'Y'); await keys('ESC'); await settled(b);
    assert.equal(b.text, changed.replace('X', 'XY'), command);
    await keys('u'); await settled(b); assert.equal(b.text, text, `${command}, undone`);
    await keys('C-r'); await settled(b); assert.equal(b.text, changed.replace('X', 'XY'), `${command}, redone`);
  }
  const b = await sync.open(note('undo-before-insert.txt', text)); show(b);
  await type('xiX'); await keys('ESC'); await settled(b); assert.equal(b.text, 'X' + text.slice(1));
  await keys('u'); await settled(b); assert.equal(b.text, text.slice(1), 'a change before Insert stays a step of its own');
});

test('text of ours that another writer deleted and brought back is ours to undo', async t => {
  const id = note('undo-returned.md', 'abc\n');
  const b = await sync.open(id); show(b);
  await type('iXY'); await keys('ESC'); await settled(b);
  await type('$aZ'); await keys('ESC'); await settled(b);
  assert.equal(b.text, 'XYabcZ\n');
  const w = await client(); t.after(() => w.close()); await w.open(id);
  assert.equal((await w.edit(id, b.sver, [[5, 'Z', '']], { g: 'cut' })).t, 'ack');
  assert.equal((await w.edit(id, b.sver + 1, [[5, '', 'Z']], { g: 'back', of: 'cut' })).t, 'ack');
  await until(() => b.hist.at(-1)!.cid !== sync.cid && b.text === 'XYabcZ\n', 'both remote edits');
  await keys('u'); await settled(b);
  assert.equal(b.text, 'XYabc\n', 'the newest text of ours goes first');
  await keys('u'); await settled(b);
  assert.equal(b.text, 'abc\n');
});

test('shared multicursor undo and redo restore points through another writer’s edit', async t => {
  const id = note('undo-cursors.txt', 'aa\nbb\n');
  const b = await sync.open(id); show(b);
  const points = () => L.arr(L.call('cursors', [])).map((c: unknown) => L.arr(c)[0]);
  await keys('C-c m n'); assert.deepEqual(points(), [1, 4]);
  await type('iX'); await keys('ESC'); await settled(b);
  assert.equal(b.text, 'Xaa\nXbb\n');
  const w = await client(); t.after(() => w.close()); await w.open(id);
  assert.equal((await w.edit(id, b.sver, [[0, '', '!']])).t, 'ack');
  await until(() => b.text === '!Xaa\nXbb\n');
  assert.deepEqual(points(), [2, 6]);
  await keys('u'); await settled(b);
  assert.equal(b.text, '!aa\nbb\n'); assert.deepEqual(points(), [2, 5]);
  await keys('C-r'); await settled(b);
  assert.equal(await serverText(id), '!Xaa\nXbb\n'); assert.deepEqual(points(), [2, 6]);
});

test('shared multicursor snapshots rebase at pending group boundaries before and after the first ack', async t => {
  const id = note('pending-undo-cursors.txt', 'aa\nbb\n');
  const b = await sync.open(id); show(b);
  const w = await client(); t.after(() => w.close()); await w.open(id);
  const points = () => L.arr(L.call('cursors', [])).map((c: unknown) => L.arr(c)[0]);
  await keys('C-c m n'); assert.deepEqual(points(), [1, 4]);
  L.call('evil-set-register', [L.mkchar('"'), 'Z']);

  const inbox: Msg[] = [], sock: FakeSocket = sync.sock, receive = sock.onmessage!;
  sock.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.buf === id && (m.t === 'edits' || m.t === 'ack')) inbox.push(m); else receive(e);
  };
  t.after(() => { sock.onmessage = receive; });
  async function deliver(kind: 'edits' | 'ack', ver: number) {
    await until(() => inbox.length, `${kind} v${ver}`);
    const m = inbox.shift()!; assert.equal(m.t, kind); assert.equal(m.ver, ver);
    receive({ data: JSON.stringify(m) });
    assert.equal(b.sver, ver);
  }

  // The # insert is at the original secondary cursor, but later in the pending
  // text. The ? insert is past both cursors despite its earlier server offset.
  const first = await w.edit(id, b.sver, [[0, '', '!'], [4, '', '#'], [6, '', '?']]);
  assert.equal(first.t, 'ack');
  await type('iXY'); await keys('ESC p');
  assert.equal(b.text, 'XYZaa\nXYZbb\n'); assert.deepEqual(points(), [3, 9]);
  assert.equal(b.queue.length, 2);
  assert.equal(b.queue[0].undo.g, b.inflight.undo.g, 'Y continues the group begun by X');
  assert.notEqual(b.queue[1].undo.g, b.inflight.undo.g, 'paste starts another group');
  await deliver('edits', first.ver);

  // Sequence a second remote edit after X, but before we release X's ack and send
  // Y. This edit belongs in the first group's end snapshot, not in its start.
  await until(() => inbox.length, 'first local ack');
  assert.equal(inbox[0].t, 'ack');
  const xVer = inbox[0].ver;
  const second = await w.edit(id, xVer, [[1, '', '>']]); assert.equal(second.t, 'ack');
  await deliver('ack', xVer);
  await deliver('edits', second.ver);
  await deliver('ack', second.ver + 1);
  await deliver('ack', second.ver + 2);
  sock.onmessage = receive;
  assert.equal(b.text, '!>XYZaa\n#XYZb?b\n'); assert.deepEqual(points(), [5, 12]);

  for (const [key, text, want] of [
    ['u', '!>XYaa\n#XYb?b\n', [4, 10]],
    ['C-r', '!>XYZaa\n#XYZb?b\n', [5, 12]],
    ['u', '!>XYaa\n#XYb?b\n', [4, 10]],
    ['u', '!>aa\n#b?b\n', [3, 7]],
    ['C-r', '!>XYaa\n#XYb?b\n', [4, 10]],
  ] as const) {
    await keys(key); await settled(b);
    assert.equal(b.text, text); assert.deepEqual(points(), want);
  }
});

test('replica undo keeps both redo branches and transforms either through other writers', async t => {
  const id = note('undo-branches.txt', 'base\n');
  const b = await sync.open(id); show(b);
  await type('iXY'); await keys('ESC'); await settled(b);
  await keys('u'); await settled(b);
  await type('iPQ'); await keys('ESC'); await settled(b);
  await keys('u'); await settled(b);
  const w = await client(); t.after(() => w.close()); await w.open(id);
  assert.equal((await w.edit(id, b.sver, [[4, '', '!']])).t, 'ack');
  await until(() => b.text === 'base!\n');
  const history = (globalThis as typeof globalThis & { EdHistory: EdwinCore }).EdHistory;
  const root = history.current(b), children = history.nodes(b).filter((n: EdwinCore) => n.parent === root);
  assert.deepEqual(await Promise.all(children.map((n: EdwinCore) => history.text(b, n.id))), ['XYbase!\n', 'PQbase!\n']);
  await keys('C-r'); await settled(b); assert.equal(b.text, 'PQbase!\n');
  await keys('u'); await settled(b);
  L.call('undo-redo', [1]); await settled(b); assert.equal(b.text, 'XYbase!\n');
  await history.checkout(b, children[1].id); await settled(b);
  assert.equal(await serverText(id), 'PQbase!\n');
});

test('undoing the journal restore cancels the durable restore group for daemon undo', async () => {
  const id = note('restore-identity.txt', '');
  const b = await sync.open(id); show(b);
  await type('ix'); await keys('ESC'); await settled(b);
  const preview = await sync.call({ cmd: 'buffer-history', buf: id, args: [{ action: 'inspect', version: 0 }] });
  assert.equal(preview.error, undefined);
  const { version, latest, incarnation } = preview.value;
  const restored = await sync.call({ cmd: 'buffer-history', buf: id, args: [{ action: 'restore', version, latest, incarnation }] });
  assert.equal(restored.error, undefined);
  assert.equal(b.text, '');
  await keys('u'); await settled(b);
  assert.equal(b.text, 'x');
  const undo = await sync.call({ cmd: 'undo-global', buf: id });
  assert.equal(undo.error, undefined);
  assert.equal(await serverText(id), '', 'global undo takes the original insertion, not the canceled restore');
});

test('reconnect replays an own restore as edits without discarding branches or pending typing', { timeout: 20000 }, async t => {
  const id = note('restore-reconnect.txt', '');
  const b = await sync.open(id); show(b);
  await type('ix'); await keys('ESC'); await settled(b);
  const history = (globalThis as typeof globalThis & { EdHistory: EdwinCore }).EdHistory;
  const first = history.current(b);
  const preview = await sync.call({ cmd: 'buffer-history', buf: id, args: [{ action: 'inspect', version: 0 }] });
  assert.equal(preview.error, undefined);
  const { version, latest, incarnation } = preview.value;
  const sock: FakeSocket = sync.sock, receive = sock.onmessage!;
  const cut = Promise.withResolvers<void>();
  sock.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (msg.t !== 'edits' || msg.buf !== id || msg.ver !== latest + 1) { receive(event); return; }
    sock.close();
    cut.resolve();
  };
  t.after(() => { sock.onmessage = receive; });
  const restore = sync.call({ cmd: 'buffer-history', buf: id, args: [{ action: 'restore', version, latest, incarnation }] });
  await cut.promise;
  await until(() => sync.state !== 'online', 'connection cut during restore');
  await type('Ay'); await keys('ESC');
  await restore;
  await until(() => sync.state === 'online' && b.sver > latest + 1, 'restore and pending typing replayed');
  await settled(b);
  assert.equal(b.text, 'y');
  assert.equal(await serverText(id), 'y');
  assert.ok(history.nodes(b).some((n: { id: number }) => n.id === first));
  assert.ok(!E.buffers.some((buf: EdwinCore) => buf.name.startsWith(`${b.name}~offline-`)));
});

test('R7.16 reconnect after edwind restarts: the unacknowledged batch is resent and nothing is lost', async () => {
  const id = note('k.md', 'keep\n');
  const b = await sync.open(id); show(b);
  await type('i1'); await keys('ESC'); await settled(b);
  assert.equal(await serverText(id), '1keep\n');
  const states: string[] = []; const off = sync.on('state', (s: string) => states.push(s));
  await stopEdwind(child);
  await until(() => sync.state !== 'online', 'offline');
  /* Offline edits queue up: the mode line shows the dot. */
  await type('A2'); await keys('ESC');
  assert.ok(b.inflight, 'held while offline'); assert.equal(b.text, '1keep2\n');
  assert.ok(b.sync.sverText instanceof b.rope.constructor, 'the acknowledged text is a rope before export');
  assert.equal(sync.exportPending().buffers.find((p: Msg) => p.buf === id).sverText, '1keep\n', 'pending state exports text, not the rope');
  assert.ok(Ed.hooks.modeStatus(b).includes('•') && Ed.hooks.modeStatus(b).includes('offline'));
  child = await startEdwind(dir);
  await until(() => sync.state === 'online', 'online again', 15000);
  await settled(b);
  assert.equal(b.text, '1keep2\n');
  assert.equal(await serverText(id), '1keep2\n');
  assert.ok(states.includes('offline') && states.includes('online'));
  assert.equal(Ed.hooks.modeStatus(b), '');
  off();
  /* The replica keeps working after the reconnect. */
  await type('A3'); await keys('ESC'); await settled(b);
  assert.equal(await serverText(id), '1keep23\n');
});

/* edwind journals a batch, but its answer is lost with the connection; the keys typed after it wait in the queue. */
async function loseAnswer(t: TestContext, id: string, b: EdwinCore) {
  const sock: FakeSocket = sync.sock, receive = sock.onmessage!;
  sock.onmessage = event => { const m = JSON.parse(event.data); if (m.buf !== id || m.t === 'moved') receive(event); };
  t.after(() => { sock.onmessage = receive; });
  const ver = b.sver;
  await type('A one'); await keys('ESC');
  assert.ok(b.inflight && b.queue.length, 'one batch in flight, the later keys behind it');
  const c = await client();
  t.after(() => c.close());
  for (let o; (o = await c.open(id)).ver === ver;) await new Promise(r => setTimeout(r, 10));
  return c;
}
const restart = async () => {
  await stopEdwind(child);
  await until(() => sync.state !== 'online', 'offline');
  child = await startEdwind(dir);
  await until(() => sync.state === 'online', 'online again', 15000);
};
const setAside = (b: EdwinCore) => E.buffers.filter((x: EdwinCore) => x.name.startsWith(`${b.name}~offline-`)).length;

test('keys typed while edwind restarts stay when the answer to the batch before them was lost', { timeout: 60000 }, async t => {
  const id = note('restart-lost-ack.md', 'keep\n'), b = await sync.open(id); show(b);
  await loseAnswer(t, id, b);
  await stopEdwind(child);
  await until(() => sync.state !== 'online', 'offline');
  await type('A two'); await keys('ESC');
  assert.equal(b.text, 'keep one two\n');
  child = await startEdwind(dir);
  await until(() => sync.state === 'online', 'online again', 15000);
  await settled(b);
  assert.equal(b.text, 'keep one two\n');
  assert.equal(await serverText(id), 'keep one two\n');
  assert.equal(setAside(b), 0);
  /* The undo steps from before the restart are still there. */
  await keys('u'); await settled(b);
  assert.equal(await serverText(id), 'keep one\n');
  await keys('u'); await settled(b);
  assert.equal(await serverText(id), 'keep\n');
});

test('another writer between the lost answer and the restart: both texts stay, each once', { timeout: 60000 }, async t => {
  const id = note('restart-two-writers.md', 'keep\n'), b = await sync.open(id); show(b);
  const c = await loseAnswer(t, id, b), before = await c.open(id);
  await c.edit(id, before.ver!, [[0, '', 'Theirs ']]);
  await restart();
  await settled(b);
  assert.equal(b.text, 'Theirs keep one\n');
  assert.equal(await serverText(id), b.text);
  assert.equal(setAside(b), 0);
});

test('a restarted edwind with another history under the same version numbers does not replay it', { timeout: 60000 }, async t => {
  const id = note('restart-other-history.md', 'keep\n'), b = await sync.open(id); show(b);
  await type('A one'); await keys('ESC'); await settled(b);
  await stopEdwind(child);
  await until(() => sync.state !== 'online', 'offline');
  await type('A two'); await keys('ESC');
  const buffers = path.join(dir.dirs.state, 'buffers'), journal = fs.readdirSync(buffers).map(f => path.join(buffers, f))
    .find(f => f.endsWith('.jsonl') && fs.readFileSync(f, 'utf8').includes(id))!;
  const was = fs.readFileSync(journal, 'utf8');
  fs.writeFileSync(journal, was.replaceAll('" "', '"_"').replaceAll('"o"', '"0"')); assert.notEqual(fs.readFileSync(journal, 'utf8'), was);
  const kept: Msg[] = [], off = sync.on('kept-aside', (m: Msg) => kept.push(m));
  child = await startEdwind(dir);
  await until(() => sync.state === 'online', 'online again', 15000);
  await settled(b);
  off();
  assert.equal(b.text, await serverText(id));
  assert.equal(setAside(b), 1, 'what was typed is kept beside it');
  assert.deepEqual(kept.map(m => [m.buf, m.copy.text, m.why, m.base]), [[id, 'keep one two\n', 'snapshot', 'keep one\n']]);
});

test('two texts of one page set aside in the same second are two buffers', { timeout: 20000 }, async t => {
  const id = note('aside-twice.md', 'keep\n'), b = await sync.open(id); show(b);
  const kept: Msg[] = [], off = sync.on('kept-aside', (m: Msg) => kept.push(m)); t.after(off);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const [text, code] of [['one', 'stale_base'], ['two', 'read_only']]) {
    const sock: FakeSocket = sync.sock, send = t.mock.method(sock, 'send', () => {}); // edwind never gets these edits
    await type('A' + text); await keys('ESC');
    send.mock.restore();
    sock.onmessage!({ data: JSON.stringify({ t: 'error', buf: id, code, msg: 'refused' }) });
    await settled(b);
    assert.equal(b.text, 'keep\n');
  }
  assert.deepEqual(kept.map(m => [m.copy.text, m.why, m.base]), [['keepone\n', 'diverged', 'keep\n'], ['keeptwo\n', 'read-only', 'keep\n']]);
  assert.notEqual(kept[0].copy, kept[1].copy);
});

for (const [how, why] of [['killed', 'gone'], ['refused', 'gone'], ['unseen', 'snapshot'], ['recreated', 'snapshot']])
  test(`typed text edwind never confirmed is kept aside: ${how}`, { timeout: 20000 }, async t => {
    const id = note(`aside-${how}.md`, 'keep\n'), b = await sync.open(id); show(b);
    const kept: Msg[] = [], off = sync.on('kept-aside', (m: Msg) => kept.push(m)); t.after(off);
    const sock: FakeSocket = sync.sock, send = t.mock.method(sock, 'send', () => {}); // edwind never gets the edit
    const receive = (m: Msg) => sock.onmessage!({ data: JSON.stringify({ buf: id, ...m }) });
    await type('A one'); await keys('ESC');
    if (how === 'killed') {
      receive({ t: 'edits', ver: b.sver + 2, ops: [[0, '', 'x']], by: { kind: 'frame' } });
      const opening = assert.rejects(sync.open(id), { code: 'no_buffer' }); // An open on its way when the buffer goes.
      receive({ t: 'killed' }); await opening;
    } else {
      receive({ t: 'edits', ver: b.sver + 2, ops: [[0, '', 'x']], by: { kind: 'frame' } }); // One is missing: the frame opens the buffer again.
      const rid = b.sync.opening; assert.ok(rid);
      if (how === 'refused') receive({ t: 'error', rid, code: 'no_buffer', msg: 'no buffer' });
      else {
        /* The text of the last acknowledged version: two versions on, where the edit may have been made and undone,
           or in the journal of another buffer. */
        const ver = how === 'unseen' ? b.sver + 2 : b.sver, incarnation = how === 'unseen' ? b.sync.incarnation : 'other.1';
        receive({ t: 'snap', rid, ver, text: 'keep\n', meta: { incarnation } }); receive({ t: 'opened', rid, ver, incarnation });
        assert.equal(b.text, 'keep\n'); assert.equal(b.inflight, null);
      }
    }
    send.mock.restore();
    assert.deepEqual(kept.map(m => [m.buf, m.copy.text, m.why, m.base]), [[id, 'keep one\n', why, 'keep\n']]);
    assert.ok(Ed.bufferLive(kept[0].copy));
    sync.close(id);
  });

test('a file that moves while its last keys are unconfirmed keeps them and their undo steps', { timeout: 20000 }, async t => {
  const id = note('moving.md', 'keep\n'), b = await sync.open(id); show(b);
  const c = await loseAnswer(t, id, b); await c.open(id);
  const to = id.replace('moving', 'moved'), aside = E.buffers.length;
  const r = await c.call('rename-file', [{ src: id, dst: to }]); assert.ok(!r.error, JSON.stringify(r));
  await until(() => b.id === to, 'moved'); await settled(b);
  assert.equal(b.text, 'keep one\n'); assert.equal(await serverText(to), 'keep one\n');
  assert.equal(E.buffers.length, aside, 'nothing set aside');
  await keys('u'); await settled(b); assert.equal(await serverText(to), 'keep\n');
});

test('a late refusal of a batch no longer in flight and a late answer to another open change nothing', { timeout: 20000 }, async () => {
  const id = note('late-refusal.md', 'keep\n'), b = await sync.open(id); show(b);
  await type('A one'); await keys('ESC'); await settled(b);
  sync.sock.onmessage({ data: JSON.stringify({ t: 'error', buf: id, seq: 0, code: 'read_only', msg: 'journal write failed' }) });
  assert.equal(b.readOnly, false);
  sync.sock.onmessage({ data: JSON.stringify({ t: 'moved', rid: 'of-another-open', buf: id, to: 'elsewhere.md' }) });
  assert.equal(b.id, id);
  await type('A two'); await keys('ESC'); await settled(b);
  assert.equal(await serverText(id), 'keep one two\n');
});

test('text that edwind had not yet saved when it ended reaches the file after the restart, without another key', { timeout: 60000 }, async () => {
  const id = note('restart-save.md', 'keep\n'), b = await sync.open(id), file = path.join(dir.dirs.notes, id); show(b);
  await type('A last'); await keys('ESC'); await settled(b);
  await stopEdwind(child);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep\n', 'edwind ended before the save was due');
  await until(() => sync.state !== 'online', 'offline');
  child = await startEdwind(dir);
  await until(() => fs.readFileSync(file, 'utf8') === 'keep last\n', 'the save', 15000);
  await until(() => sync.state === 'online', 'online again', 15000);
});

test('requests fail before the close event when the transport is closing or closed', { timeout: 5000 }, async t => {
  const b = await sync.open(note('closing.md', 'keep\n'));
  t.after(() => sync.close(b));
  const sock: FakeSocket & { readyState?: number } = sync.sock;
  const send = t.mock.method(sock, 'send');
  try {
    for (const state of [2, 3]) {
      sock.readyState = state;
      const replies = [sync.call({ cmd: 'notes-info' }), sync.save(b), sync.revert(b)];
      assert.equal(send.mock.callCount(), 0, `write attempted in readyState ${state}`);
      for (const reply of await Promise.all(replies)) assert.equal(reply.error?.condition, 'disconnected');
      assert.equal(sync.state, 'online', 'close event has not fired');
    }
  } finally {
    delete sock.readyState;
  }
  const reply = await sync.call({ cmd: 'notes-info' });
  assert.equal(reply.value?.root, dir.dirs.notes);
});

test('R4.15-R4.18 the image replicates: definitions arrive, on-server forms are skipped, shared variables follow', async () => {
  const c = await client();
  let r = await c.form('(define (frame-fn x) (* x 7))'); assert.ok(!r.error, JSON.stringify(r));
  r = await c.form('(on-server (define (srv-only) 1))'); assert.ok(!r.error);
  r = await c.form('(defvar-shared frame-shared 1 "A count.")'); assert.ok(!r.error);
  r = await c.form('(set! frame-shared 41)'); assert.ok(!r.error);
  await until(() => L.fnOrNull(L.intern('frame-fn')), 'the definition');
  assert.equal(String(L.evalText('(frame-fn 6)')), '42');
  await until(() => String(L.get('frame-shared')) === '41', 'the shared value');
  assert.equal(L.fnOrNull(L.intern('srv-only')), null, 'on-server forms are not evaluated in a frame');
  /* A bad form reports to *Messages* with its generation and does not stop the rest. */
  r = await c.form('(define (after-bad) 2)');
  await until(() => L.fnOrNull(L.intern('after-bad')), 'the later definition');
  c.close();
});

test('a CLI image redefinition changes the same key in already attached frames', async t => {
  const peer = await attachScheme(t);
  const cli = await client({ kind: 'cli' });
  t.after(() => cli.close());
  const form = async (text: string) => {
    const r = await cli.form(text);
    assert.equal(r.error, undefined, JSON.stringify(r));
    return r.value;
  };
  const dispatchBoth = async (expected: string) => {
    const gen = (await cli.call('status')).value.imageGen;
    await until(() => sync.gen >= gen && peer.replica.gen >= gen, `both frames at image generation ${gen}`);
    await keys('C-c 7');
    await peer.feed('C-c', '7');
    assert.equal(L.get('image-key-result'), expected);
    assert.equal(peer.l.get('image-key-result'), expected);
    assert.equal(await form('image-key-result'), '#f', 'both commands ran locally, not in the daemon');
  };
  await form('(defvar image-key-result #f)');
  await form('(define-command (image-key-probe) (set! image-key-result "first"))');
  await form('(define-key global-map "C-c 7" image-key-probe)');
  assert.equal(await form(`(map (lambda (row) (list (car row) (cadr row) (where-is-internal (car row))))
                               (apropos-internal "^image-key-probe$"))`), '((image-key-probe command ("C-c 7")))');
  assert.equal(await form('(procedure-source image-key-probe)'), '(lambda () (set! image-key-result "first"))');
  await dispatchBoth('first');
  await form('(define-command (image-key-probe) (set! image-key-result "second"))');
  await dispatchBoth('second');
});

test('R4.27, R4.28 a :where server command runs on edwind; its edits come back as this frame\'s own and undo', async () => {
  const id = note('s.md', 'abc\n');
  const b = await sync.open(id); show(b);
  const c = await client();
  const r = await c.form('(define-command (stamp) "Append S." (interactive) (:where (quote server)) (goto-char (point-max)) (insert "S") (message "stamped"))');
  assert.ok(!r.error, JSON.stringify(r));
  await until(() => { const f = L.fnOrNull(L.intern('stamp')); return f && f.where === 'server'; }, 'the command in the frame');
  await keys('M-x'); await type('stamp'); await keys('RET');
  await until(() => b.text === 'abc\nS', 'the server edit');
  const h = b.hist[b.hist.length - 1];
  assert.equal(h.cid, sync.cid, 'the thread edit is ours'); assert.equal(h.by.via, 'server');
  await until(() => /stamped/.test(messages()), 'the result message');
  await keys('u'); await settled(b);
  assert.equal(b.text, 'abc\n', 'u undoes the server command\'s edit');
  assert.equal(await serverText(id), 'abc\n');
  c.close();
});

/* Use only synthetic identities. The same row labels can denote different queries after a repaint. */
async function notmuchListing(t: TestContext, name: string) {
  const c = await client({ kind: 'frame' }), buf = `name:${name}`;
  t.after(() => c.close());
  const paint = (first: string, second: string) =>
    `(notmuch--paint-list "Threads" '(("First" . "thread:${first}") ("Second" . "thread:${second}")) #f)`;
  const init = await c.form(`(begin (require 'notmuch) (set-buffer (get-shared-buffer-create "${name}"))
    (notmuch-search-mode) (setq-local notmuch--query "*") ${paint('a', 'b')})`);
  assert.equal(init.error, undefined, JSON.stringify(init));
  const { text, ver } = await c.open(buf);
  assert.equal(text, 'Threads\n\nFirst\nSecond\n');
  const packet = (...calls: Msg[]) => c.sock.write(calls.map(call => JSON.stringify({ t: 'call', buf, ...call }) + '\n').join(''));
  const result = (rid: string) => c.next(m => m.rid === rid && m.t === 'result');
  return { c, buf, ver, first: text.indexOf('First') + 1, second: text.indexOf('Second') + 1, paint, packet, result };
}

test('queued calls on a shared notmuch listing resolve each attached frame’s own point and mark', async t => {
  const { c, ver, first, second, packet, result } = await notmuchListing(t, '*fixture-frame-selection*');
  const form = '(list (notmuch--row-at-point) (mark))';
  // Two logical editor frames share one connection. A single write queues their calls before dispatch.
  packet({ frame: 1, rid: 'selected', form, ctx: { point: first, mark: 2, ver } },
         { frame: 2, rid: 'previous', cmd: 'notmuch-previous-thread', ctx: { point: second, mark: second, ver } },
         { frame: 1, rid: 'selected-tag', cmd: 'notmuch-search-add-tag', ctx: { point: first, ver } },
         { frame: 2, rid: 'heading', form, ctx: { point: 1, ver } });
  assert.equal((await result('selected')).value, '("thread:a" 2)');
  assert.equal((await result('previous')).error, undefined);
  assert.equal((await c.next(m => m.t === 'display' && m.rid === 'previous')).point, first - 1);
  const prompt = await c.next(m => m.rid === 'selected-tag' && (m.t === 'ask' || m.t === 'result'));
  assert.equal(prompt.t, 'ask', 'frame 1 has a taggable row even though frame 2 is on the heading');
  c.send({ t: 'answer', frame: 1, rid: 'selected-tag', quit: true });
  assert.equal((await result('heading')).value, '(#f #f)');
});

test('a queued tag is refused when another frame repaints identical notmuch labels with new row targets', async t => {
  const { c, buf, ver, first, paint, packet, result } = await notmuchListing(t, '*fixture-stale-selection*');
  const replica = await sync.open(buf); show(replica); replica.pt = first - 1;
  t.after(() => sync.close(replica));
  assert.equal((await sync.call({ cmd: 'notmuch-next-thread', buf: replica })).error, undefined,
    'the settled replica supplies the version of its point');
  packet({ frame: 2, rid: 'repaint', form: paint('b', 'a') },
         { frame: 1, rid: 'tag', cmd: 'notmuch-search-add-tag', ctx: { point: first, ver } });
  assert.equal((await result('repaint')).error, undefined);
  const reply = await c.next(m => m.rid === 'tag' && (m.t === 'ask' || m.t === 'result'));
  assert.equal(reply.t, 'result', 'refuse before prompting for a tag on the wrong thread');
  assert.equal(reply.error?.condition, 'user-error');
  assert.match(reply.error.report, /listing changed.*select the row again/i);
});

test('hypernotes H1: C-c C-c runs a Markdown block in edwind; the result arrives as this frame\'s edit', async () => {
  const id = note('h1-unnamed.md', '```scheme\n(* 6 7)\n```\n');
  const b = await sync.open(id); show(b);
  b.pt = b.text.indexOf('(* 6');
  await keys('C-c C-c');
  const expected = '```scheme\n(* 6 7)\n```\n\n```result\n42\n```\n';
  await until(() => b.text === expected, 'the unnamed block result');
  assert.equal(b.hist[b.hist.length - 1].cid, sync.cid, 'the result is this frame\'s edit');
  assert.equal(await serverText(id), b.text);
  const md = await sync.open(note('h1.md', '```scheme {#a}\n(define h1-x (string-append "x" "y"))\nh1-x\n```\n')); show(md);
  md.pt = 18;
  await keys('C-c C-c');
  await until(() => /```result \{of=a\}\n"xy"\n```\n$/.test(md.text), 'the markdown result');
  await until(() => /a: "xy"/.test(messages()), 'the message');
  /* The note's definition stayed in edwind's note environment: no image message brought it to this frame. */
  assert.equal((await sync.call({ form: '(define h1-image-barrier #t)' })).error, undefined);
  await until(() => L.get('h1-image-barrier') === true, 'a subsequent image entry');
  assert.equal(L.get('h1-x'), undefined);
});

test('R4.29 ask reaches the minibuffer of the frame and the answer goes back; C-g answers quit', async () => {
  const c = await client();
  const r = await c.form('(define-command (greet2 n) (interactive "sName: ") (:where (quote server)) (message "hi ~a" n) n)');
  assert.ok(!r.error, JSON.stringify(r));
  await until(() => { const f = L.fnOrNull(L.intern('greet2')); return f && f.where === 'server'; }, 'the command');
  show(Ed.getBuffer('*scratch*'));
  await keys('M-x'); await type('greet2'); await keys('RET');
  await until(() => E.mini && /Name/.test(E.mini.prompt || ''), 'the ask prompt');
  await type('Bob'); await keys('RET');
  await until(() => /hi Bob/.test(messages()), 'the answer used');
  await keys('M-x'); await type('greet2'); await keys('RET');
  await until(() => E.mini && /Name/.test(E.mini.prompt || ''), 'the second ask');
  await keys('C-g');
  await until(() => !E.mini, 'the minibuffer closed');
  await until(() => /Quit/.test(E.echo) || /Quit/.test(messages()), 'quit reported');
  c.close();
});

async function attachScheme(t: TestContext, mode: 'direct' | 'gen' = 'direct') {
  const { Ed: ed, L: l, EdSchemeDev: dev } = freshFrame(mode);
  const sent: Msg[] = [], received: Msg[] = [];
  const dial = transport(dir.cfg.socket);
  const replica = await ed.bootServed({ transport: () => {
    const ws = dial(), send = ws.send;
    ws.send = (text: string) => { sent.push(JSON.parse(text)); send(text); };
    return ws;
  } });
  t.after(() => replica.shutdown());
  const prev = ed.hooks.syncBufferState;
  ed.hooks.syncBufferState = (msg: Msg) => { prev?.(msg); received.push(msg); };
  await ed.whenIdle();
  return {
    ed, l, dev, replica, sent, state: ed.E,
    async feed(...input: string[]) { for (const k of input) ed.feedKey(k); await ed.whenIdle(); },
    async recv(pred: (m: Msg) => boolean, what: string, after?: Msg) {
      let match: Msg | undefined;
      const start = after ? received.indexOf(after) + 1 : 0;
      await until(() => (match = received.find((m, i) => i >= start && pred(m))), what);
      return match!;
    },
    evaluate(text: string, opts?: { buf?: EdwinCore; step?: boolean }) {
      const { promise: result, resolve } = Promise.withResolvers<EdwinCore>();
      assert.equal(dev.evaluate({ ...opts, text, onResult: resolve }), true);
      const m = sent.at(-1)!;
      assert.equal(m.t, 'call');
      assert.equal(m.form, text);
      return { rid: m.rid as string, result };
    },
    interrupt(rid: string) { replica.sock.send(JSON.stringify({ t: 'interrupt', rid })); },
  };
}

test('an attached live eval rejects overlap and accepts a new request after settlement', { timeout: 5000 }, async t => {
  const a = await attachScheme(t);
  const first = a.evaluate('(read-string "Hold the first eval: ")');
  await until(() => a.state.mini?.prompt === 'Hold the first eval: ', 'first live prompt');
  const count = a.sent.filter(m => m.evaluation).length;
  assert.equal(a.dev.evaluate({ text: '(+ 40 2)', onResult: () => assert.fail('overlapping evaluation ran') }), false);
  assert.equal(a.sent.filter(m => m.evaluation).length, count, 'the declined evaluation was not sent');
  await a.feed('A', 'RET');
  assert.equal((await first.result).printed, '"A"');
  assert.equal((await a.evaluate('42').result).printed, '42');
});

test('attached expression and frame commands use different evaluators', { timeout: 5000 }, async t => {
  const a = await attachScheme(t);
  const form = '(read-string "From the daemon: ")';
  assert.equal(a.l.call('eval-expression', [a.l.read(form)]), false);
  await until(() => a.state.mini?.prompt === 'From the daemon: ', 'remote expression prompt');
  await a.feed('Z', 'RET');
  await until(() => a.state.echo === '"Z"', 'remote expression result');
  const calls = a.sent.filter(m => m.evaluation).length;
  assert.equal(a.l.call('eval-in-frame', [a.l.read('(+ 411 8)')]), false);
  assert.equal(a.state.echo, '419');
  assert.equal(a.sent.filter(m => m.evaluation).length, calls);
});

test('an attached Scheme evaluation is visible in jobs and can be cancelled there', { timeout: 5000 }, async t => {
  const a = await attachScheme(t);
  const live = a.evaluate('(begin (display "partial result") (read-string "Hold the evaluation: "))');
  await until(() => a.state.mini?.prompt === 'Hold the evaluation: ', 'live prompt');
  const job = a.ed.jobs.list().find((row: EdJob<unknown>) => row.name === 'Evaluate Scheme' && row.state === 'running');
  assert.ok(job, 'the frame tracks its active evaluation in the job registry');
  assert.match(job.output, /partial result/);
  job.cancel();
  assert.equal((await live.result).quit, true);
  assert.ok(a.sent.some(m => m.t === 'interrupt' && m.rid === live.rid));
  await until(() => a.state.mini === null, 'cancelled evaluation prompt closes');
});

test('C-g reaches the attached live minibuffer and cancels its evaluation', { timeout: 5000 }, async t => {
  const a = await attachScheme(t);
  const live = a.evaluate('(read-string "Cancel this eval: ")');
  await until(() => a.state.mini?.prompt === 'Cancel this eval: ', 'live prompt');
  await a.feed('C-g');
  assert.equal((await live.result).quit, true);
  assert.equal(a.state.mini, null);
  assert.ok(a.sent.some(m => m.t === 'interrupt' && m.rid === live.rid));
});

test('settling an attached evaluation dismisses its active ask without sending an answer', { timeout: 5000 }, async t => {
  const a = await attachScheme(t);
  const live = a.evaluate('(read-string "Server retires this prompt: ")');
  await until(() => a.state.mini?.prompt === 'Server retires this prompt: ', 'active remote ask');
  a.interrupt(live.rid);
  assert.equal((await live.result).quit, true);
  await until(() => !a.state.mini, 'remote ask closed without input');
  assert.equal(a.sent.some(m => m.t === 'answer' && m.rid === live.rid), false);
});

test('settling an attached evaluation discards its queued ask and leaves an unrelated minibuffer open', { timeout: 5000 }, async t => {
  const a = await attachScheme(t);
  await a.feed('M-x');
  const mini = a.state.mini;
  assert.ok(mini, 'the unrelated command picker is open');
  const stale = a.evaluate('(read-string "Retired ask: ")');
  await a.recv(m => m.t === 'ask' && m.rid === stale.rid, 'queued daemon ask');
  a.interrupt(stale.rid);
  assert.equal((await stale.result).quit, true);
  assert.equal(a.state.mini, mini, 'settlement preserved the unrelated picker');
  await a.feed('C-g');
  const live = a.evaluate('(read-string "Current ask: ")');
  await until(() => a.state.mini, 'next remote ask');
  assert.equal(a.state.mini.prompt, 'Current ask: ', 'the settled ask did not open after the picker');
  await a.feed('B', 'RET');
  assert.equal((await live.result).printed, '"B"');
});

test('disconnecting an attached frame dismisses an owned character prompt', { timeout: 5000 }, async t => {
  const a = await attachScheme(t);
  const live = a.evaluate('(read-char "Waiting for a character: ")');
  await until(() => a.state.prompt === 'Waiting for a character: ', 'attached char prompt');
  a.replica.shutdown();
  assert.match((await live.result).error, /connection to edwind closed/);
  await until(() => a.state.prompt === null, 'character prompt closed without a key');
});

async function stopAttachedScheme(t: TestContext, mode: 'direct' | 'gen' = 'direct') {
  const a = await attachScheme(t, mode);
  const doc = makeDocument(), el = doc.createElement('div');
  doc.body.appendChild(el);
  const src = a.ed.getBufferCreate('attached-step.scm');
  src.text = '(+ 1 2)';
  const frame = a.ed.makeFrame(el, { buffer: src, kind: 'card' });
  t.after(() => frame.destroy());
  const live = a.evaluate(src.text, { buf: src, step: true });
  const stop = await a.recv(m => m.t === 'scheme-stop' && m.rid === live.rid && m.stopped, 'attached stop');
  const display = await a.recv(m => m.t === 'display' && m.buf === stop.buf, 'attached debugger publication', stop);
  await until(() => frame.sel.buffer.id === stop.buf, 'attached debugger view displayed');
  return { a, live, view: frame.sel.buffer, stop, receipt: display.debugger };
}

async function stopPeerScheme(t: TestContext) {
  const other = await client({ kind: 'frame' }), otherRid = other.newRid();
  t.after(() => other.close());
  other.send({ t: 'call', rid: otherRid, form: '(+ 3 4)', evaluation: { step: true } });
  const stop = await other.next(m => m.t === 'scheme-stop' && m.rid === otherRid && m.stopped);
  const display = await other.next(m => m.t === 'display' && m.buf === stop.buf);
  return { other, otherRid, stop, ctx: { debugStop: display.debugger } };
}

test('attached backtrace controls target their own stop after another frame stops', { timeout: 5000 }, async t => {
  const { a, live, stop } = await stopAttachedScheme(t);
  const peer = await stopPeerScheme(t);
  assert.notEqual(peer.stop.buf, stop.buf);
  await a.feed('c');
  const command = a.sent.find(m => m.cmd === 'debugger-continue-command');
  assert.equal(command?.buf, stop.buf);
  assert.equal((await live.result).printed, '3');
  const resumed = await peer.other.request({ t: 'call', cmd: 'debugger-continue-command', buf: peer.stop.buf, ctx: peer.ctx });
  assert.equal(resumed.t, 'result');
  assert.equal(resumed.error, undefined);
  assert.equal((await peer.other.next(m => m.t === 'result' && m.rid === peer.otherRid)).value, '7');
});

for (const mode of ['direct', 'gen'] as const) test(`an interactive kill-buffer aborts only its displayed attached stop (${mode})`, { timeout: 5000 }, async t => {
  const { a, live, view, stop, receipt } = await stopAttachedScheme(t, mode);
  const { other, otherRid, stop: otherStop, ctx } = await stopPeerScheme(t);
  assert.notEqual(otherStop.buf, stop.buf);

  await a.feed('C-x', 'k');
  assert.match(a.state.mini?.prompt ?? '', /^Kill buffer/);
  assert.ok(a.ed.bufferLive(view));
  assert.equal(a.sent.some(m => m.cmd === 'scheme-abort-stop'), false, 'opening the picker is not a close');
  await a.feed('RET');
  assert.equal((await live.result).quit, true);
  const abort = a.sent.find(m => m.cmd === 'scheme-abort-stop');
  assert.notEqual(receipt.stop, stop.stop, 'a stop notification alone is not abort authority');
  assert.deepEqual(abort?.args, [receipt.rid, stop.buf, receipt.stop]);
  assert.equal(a.state.buffers.includes(view), false);

  const resumed = await other.request({ t: 'call', cmd: 'debugger-continue-command', buf: otherStop.buf, ctx });
  assert.equal(resumed.t, 'result');
  assert.equal(resumed.error, undefined);
  assert.equal((await other.next(m => m.t === 'result' && m.rid === otherRid)).value, '7', 'the other stop remained live');
});

for (const mode of ['direct', 'gen'] as const) {
  test(`a redefined frame motion can close a backtrace replica without aborting (${mode})`, { timeout: 5000 }, async t => {
    const { a, live, view, stop, receipt } = await stopAttachedScheme(t, mode);
    a.l.evalText(`(define-key backtrace-mode-map (kbd "C-c 9") 'next-line)
      (define-command (next-line) (interactive) (kill-buffer (current-buffer)))`);
    await a.feed('C-c', '9');
    assert.equal(a.ed.bufferLive(view), false, 'the motion actually closed the replica');
    assert.ok(a.sent.some(m => m.t === 'close' && m.buf === stop.buf));
    assert.equal(a.sent.some(m => m.cmd === 'scheme-abort-stop' || m.cmd === 'debugger-abort-command'), false);

    const resumed = await a.replica.call({ cmd: 'debugger-continue-command', buf: stop.buf, ctx: { debugStop: receipt } });
    assert.equal(resumed.error, undefined);
    assert.equal((await live.result).printed, '3', 'closing the replica left the daemon stop resumable');
  });

  test(`Scheme can kill the daemon backtrace without interrupting the suspended evaluation (${mode})`, { timeout: 5000 }, async t => {
    const { a, live, view, stop } = await stopAttachedScheme(t, mode);
    const closed = await a.replica.call({ form: '(kill-buffer (current-buffer))', buf: stop.buf, ctx: {} });
    assert.equal(closed.error, undefined);
    await until(() => !a.ed.bufferLive(view), 'daemon backtrace closed');
    const state = await a.replica.call({ cmd: 'debugger-state', ctx: {} });
    assert.equal(state.value.sessions.length, 1, 'only the presentation was closed');
    await a.feed('C-g');
    assert.equal((await live.result).quit, true, 'C-g can still interrupt the pending evaluation');
  });
}

// Two trips through the same call site publish identical backtraces in the same
// replica. Neither a text version nor a selected-buffer check distinguishes them.
async function repeatedAttachedStop(t: TestContext, mode: 'direct' | 'gen') {
  const a = await attachScheme(t, mode), src = a.ed.getBufferCreate('repeated-break.scm');
  const frame = a.ed.makeFrame(makeDocument().createElement('div'), { buffer: src, kind: 'card' });
  t.after(() => frame.destroy());
  const live = a.evaluate(`(define frame-breaks 0)
    (let loop () (break) (set! frame-breaks (+ frame-breaks 1))
      (if (< frame-breaks 3) (loop) frame-breaks))`, { buf: src });
  const seen = new Set<string>();
  const receipts = new Map<string, { rid: string; stop: string }>();
  const pause = async () => {
    const m = await a.recv(m => m.t === 'scheme-stop' && m.rid === live.rid && m.stopped && !seen.has(m.stop), 'new break');
    seen.add(m.stop);
    const display = await a.recv(row => row.t === 'display' && row.buf === m.buf, 'published break', m);
    receipts.set(m.buf, display.debugger);
    await until(() => frame.sel.buffer.id === m.buf, 'attached backtrace selected');
    return m;
  };
  const resume = (buf: string) => a.replica.call({ cmd: 'debugger-continue', args: [], buf, ctx: { debugStop: receipts.get(buf) } });
  const first = await pause();
  assert.equal((await resume(first.buf)).value, true);
  const at = await pause();
  return { a, live, view: frame.sel.buffer, at, pause, resume };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`a close prepared on the displayed pause cannot close its successor (${mode})`, { timeout: 8000 }, async t => {
    const { a, live, view, at, pause, resume } = await repeatedAttachedStop(t, mode);
    const rev = view.ver;
    const plan = a.l.call('buffer-lifecycle-prepare', [view, a.l.intern('close'), false]);
    assert.equal((await resume(at.buf)).value, true);
    const next = await pause();
    assert.equal(next.buf, at.buf); assert.equal(view.ver, rev);
    assert.notEqual(next.stop, at.stop);
    assert.throws(() => a.l.call('buffer-lifecycle-commit!', [plan, a.l.intern('apply')]), /pause|backtrace/i);
    assert.ok(a.ed.bufferLive(view), 'the new pause keeps its displayed replica');
    assert.equal((await resume(next.buf)).value, true);
    assert.equal((await live.result).printed, '3');
  });

  test(`a delayed unsubscribe by buffer id cannot abort a later pause (${mode})`, { timeout: 8000 }, async t => {
    const { a, live, at, pause, resume } = await repeatedAttachedStop(t, mode);
    const unsubscribe = () => a.replica.close(at.buf);
    assert.equal((await resume(at.buf)).value, true);
    const next = await pause();
    assert.equal(next.buf, at.buf);
    unsubscribe();
    assert.equal((await resume(next.buf)).value, true, 'dropping the subscription did not abort the step');
    assert.equal((await live.result).printed, '3');
  });

  test(`a stop notification cannot supply q before the embedder presents the new pause (${mode})`, { timeout: 8000 }, async t => {
    const { a, live, view, at, pause, resume } = await repeatedAttachedStop(t, mode);
    let present: ((b: EdwinCore) => void) | undefined;
    const off = a.replica.on('display', (event: EdwinCore) => {
      if (event.buf !== at.buf) return false;
      present = event.presented;
      return true;
    });
    t.after(off);
    assert.equal((await resume(at.buf)).value, true);
    await pause();
    await a.feed('q');
    assert.equal(a.sent.some(m => m.cmd === 'scheme-abort-stop' || m.cmd === 'debugger-abort-command'), false);
    assert.equal((await a.replica.call({ cmd: 'debugger-state' })).value.sessions.length, 1);
    assert.ok(present); present(view);
    await a.feed('q');
    assert.equal((await live.result).quit, true);
  });

  test(`q sent for the displayed pause cannot abort after Continue reaches its successor (${mode})`, { timeout: 8000 }, async t => {
    const { a, live, at, pause } = await repeatedAttachedStop(t, mode);
    const socket = a.replica.sock, send = socket.send;
    // Both keys see A. Run Continue first; deliver q only after B is displayed.
    let held = '', continued = '';
    socket.send = (text: string) => {
      const m = JSON.parse(text);
      if (m.cmd === 'debugger-continue-command') continued = text;
      else if (m.cmd === 'debugger-abort-command' || m.cmd === 'scheme-abort-stop') held = text;
      else send(text);
    };
    await a.feed('c', 'q');
    assert.ok(held, 'q issued a request for the displayed stop');
    assert.ok(continued); socket.send = send; send(continued);
    const next = await pause(); assert.equal(next.buf, at.buf); assert.notEqual(next.stop, at.stop);
    send(held);
    await a.recv(m => m.rid === JSON.parse(held).rid && (m.t === 'result' || m.t === 'error'), 'delayed q settled');
    const state = await a.replica.call({ cmd: 'debugger-state' });
    assert.equal(state.value.sessions.length, 1, 'the later pause remained suspended');
    await a.feed('q');
    assert.equal((await live.result).quit, true, 'fresh q still aborts the displayed pause');
  });
}

test('an attached REPL keeps its last value across source evaluations and releases it on close', { timeout: 10000 }, async t => {
  const a = await attachScheme(t);
  const src = a.ed.getBufferCreate('attached-result.scm');
  const form = '(vector 42)';
  src.text = `; header\n\n${form}\n`;
  src.pt = src.text.indexOf(form);
  a.ed.setWindowBuffer(src);
  a.l.call('scheme-send-form');
  const retained = a.sent.find(m => m.form === form);
  assert.equal(retained?.evaluation.repl, true);
  assert.partialDeepStrictEqual(retained?.evaluation.source, { file: 'buffer:attached-result.scm', line: 3, col: 0 });
  const repl = a.state.buffers.find((b: EdwinCore) => b.mode === 'scheme-repl-mode');
  assert.ok(repl, 'source send opened the REPL');
  await until(() => repl.text.includes('#(42)'), 'REPL got its retained result');
  for (let i = 0; i < 17; i++) {
    const ordinary = a.evaluate(String(i), { buf: src });
    assert.equal((await ordinary.result).printed, String(i));
    assert.equal(a.sent.find(m => m.rid === ordinary.rid)?.evaluation.repl, undefined);
  }
  a.ed.setWindowBuffer(repl);
  a.l.call('scheme-repl-inspect-last-result');
  const inspect = a.sent.find(m => m.cmd === 'scheme-inspect-value');
  assert.deepEqual(inspect?.args, [retained!.rid]);
  const inspected = await a.recv(m => m.rid === inspect!.rid && (m.t === 'result' || m.t === 'error'), 'retained result inspected');
  assert.equal(inspected.t, 'result');
  assert.equal(typeof inspected.value?.buf, 'string');
  const inspector = await a.replica.open(inspected.value.buf);
  assert.match(inspector.text, /Inspecting a vector of 1[\s\S]*0: +0 +42\n/);

  a.l.call('kill-buffer', [repl]);
  assert.deepEqual(a.sent.find(m => m.cmd === 'scheme-release-value')?.args, [retained!.rid]);
  const afterClose = await a.replica.call({ cmd: 'scheme-inspect-value', args: [retained!.rid] });
  assert.match(afterClose.error?.report, /no longer retained/);
});

test('R7.14, R7.17 bad_edit and stale_base recover: the buffer reopens and matches the server', async t => {
  const id = note('e.md', 'safe\n');
  const b = await sync.open(id); show(b);
  /* The edit reaches edwind damaged. */
  const sock: FakeSocket = sync.sock, send = sock.send.bind(sock);
  const damaged = t.mock.method(sock, 'send', (raw: string) => { const m = JSON.parse(raw); send(m.t === 'edit' ? JSON.stringify({ ...m, ops: [[999, '', 'x']] }) : raw); });
  Ed.applyOps(b, [[0, '', 'x']], 'local');
  damaged.mock.restore();
  await until(() => /refused an edit/.test(messages()), 'bad_edit reported');
  await settled(b);
  assert.equal(b.text, 'safe\n'); assert.equal(b.shared, true);
  /* stale_base needs a base older than the retained history; the server's answer is injected on the wire. */
  Ed.applyOps(b, [[0, '', 'pending'], ], 'local');
  sync.sock.onmessage({ data: JSON.stringify({ t: 'error', code: 'stale_base', buf: id, seq: b.inflight.seq, msg: 'base 0 is older than the retained history' }) });
  await until(() => /version edwind no longer has/.test(messages()), 'stale_base reported');
  assert.ok(E.buffers.some((x: EdwinCore) => /~offline-/.test(x.name) && x.text === 'pendingsafe\n'), 'the unsent edit is kept in an offline copy');
  await settled(b);
  assert.equal(b.text, await serverText(id));
  await type('iok'); await keys('ESC'); await settled(b);
  assert.match(b.text, /ok/); assert.equal(await serverText(id), b.text);
});

test('a change of one half of a character goes to edwind as one of the whole character, and a lone half is refused', async () => {
  const id = note('half-emoji.txt', 'a😀b'), b = await sync.open(id); show(b);
  b.text = 'a😁b';   // only the second half differs
  await settled(b); assert.equal(await serverText(id), 'a😁b'); assert.equal(b.text, 'a😁b');
  for (const op of [[2, 1, ''], [2, 0, 'x'], [0, 0, '\ud83d']] as [number, number, string][])
    assert.throws(() => Ed.applyOps(b, [op], 'local'), /takes only whole characters/);
  assert.equal(b.text, 'a😁b'); Ed.applyOps(b, [[4, '', '!']], 'local'); await settled(b);
  assert.equal(await serverText(id), 'a😁b!'); assert.equal(setAside(b), 0);
});

/* An edit at the start that reaches edwind damaged, and so is refused. */
function typeRefused(b: EdwinCore, ins = 'refused ') {
  const sock: FakeSocket = sync.sock, { send } = sock;
  sock.send = (raw: string) => { const m = JSON.parse(raw); send.call(sock, m.t === 'edit' ? JSON.stringify({ ...m, ops: [[0, 'nope', '']] }) : raw); };
  try { Ed.applyOps(b, [[0, '', ins]], 'local'); } finally { sock.send = send; }
}

test('an edit edwind refuses is kept aside, and the buffer goes on', { timeout: 60000 }, async t => {
  /* Its path is a symlink now: edwind takes no more edits for it. */
  let id = note('refused-edit.md', 'safe\n');
  let b = await sync.open(id); show(b);
  const file = path.join(dir.dirs.notes, id);
  fs.renameSync(file, file + '.real'); fs.symlinkSync(file + '.real', file);
  Ed.applyOps(b, [[0, '', 'typed ']], 'local');
  await until(() => setAside(b) === 1, 'the refused text kept aside');
  await settled(b); assert.equal(b.text, 'safe\n');
  fs.unlinkSync(file); fs.renameSync(file + '.real', file);
  await until(() => !b.readOnly, 'writable again');
  Ed.applyOps(b, [[0, '', 'more ']], 'local'); await settled(b);
  assert.equal(await serverText(id), 'more safe\n');
  typeRefused(b); Ed.applyOps(b, [[0, '', 'then ']], 'local');
  await until(() => setAside(b) === 2, 'the damaged edit kept aside');
  await settled(b); assert.equal(b.text, 'more safe\n');
  /* Longer than a batch may be, and longer than edwind reads a line. */
  const long = 'x'.repeat(17 << 20);
  Ed.applyOps(b, [[0, '', long]], 'local'); Ed.applyOps(b, [[0, '', 'then ']], 'local');
  await until(() => !b.inflight && !b.queue.length, 'the large edit sent', 30000);
  assert.ok(await serverText(id) === 'then ' + long + 'more safe\n'); assert.equal(setAside(b), 2);
});

test('a save does not say it wrote text that was set aside before it', { timeout: 60000 }, async () => {
  const id = note('large-save.md', 'safe\n'), b = await sync.open(id); show(b);
  typeRefused(b);
  await assert.rejects(Ed.hooks.saveShared(b), /without your last edits, which are in large-save\.md~offline-/);
  assert.equal(setAside(b), 1); assert.equal(fs.readFileSync(path.join(dir.dirs.notes, id), 'utf8'), 'safe\n');
  await settled(b); await Ed.hooks.saveShared(b);
  // A refusal of the save itself is what is told.
  typeRefused(b);
  const file = path.join(dir.dirs.notes, id); fs.rmSync(file); fs.mkdirSync(file);
  await assert.rejects(Ed.hooks.saveShared(b), (e: Error) => !/without your last edits/.test(e.message));
  fs.rmdirSync(file);
});

test('a refused edit whose connection ended at once is set aside once, with what was typed meanwhile', { timeout: 60000 }, async () => {
  const id = note('large-offline.md', 'safe\n'), b = await sync.open(id), sock = sync.sock; show(b);
  sock.onclose!(); sock.close();
  Ed.applyOps(b, [[0, '', 'x']], 'local'); b.inflight.ops = [[0, 'nope', '']];
  await sleep(20); assert.equal(sync.state, 'offline');
  for (const key of 'abc') Ed.applyOps(b, [[0, '', key]], 'local');
  await until(() => sync.state === 'online' && b.text === 'safe\n', 'edwind\'s text again', 15000);
  await settled(b); assert.equal(setAside(b), 1);
  assert.match(E.buffers.find((x: EdwinCore) => x.name.startsWith(`${b.name}~offline-`)).text, /^cbax+safe\n$/);
});

test('text typed while the directory of the file is away reaches edwind, and is saved when it is back', { timeout: 60000 }, async () => {
  const at = path.join(dir.dirs.notes, 'away'); fs.mkdirSync(at);
  const id = note('away/typed.md', 'safe\n'), b = await sync.open(id); show(b);
  fs.renameSync(at, at + '.old');
  await type('Aone'); await keys('ESC'); await settled(b);
  assert.equal(await serverText(id), 'safeone\n'); assert.equal(setAside(b), 0);
  fs.renameSync(at + '.old', at);
  await type(':w\n');
  await until(() => fs.readFileSync(path.join(at, 'typed.md'), 'utf8') === 'safeone\n', 'saved');
});

test('a daemon text face reaches late and live frames, but arbitrary Scheme data stays with the owner', async () => {
  const id = note('styled-view.txt', 'abcdef'), c = await client();
  try {
    await c.open(id);
    const run = async (form: string) => {
      const r = await c.request({ t: 'call', buf: id, form, ctx: {} });
      assert.equal(r.error, undefined, JSON.stringify(r.error));
      return r.value;
    };
    await run(`(put-text-property 2 5 'target (lambda () 42)) (put-text-property 2 5 'face 'git-section)`);
    const b = await sync.open(id); show(b);
    const html = () => Ed.renderBuffer(b, { count: 1 })[0].html;
    assert.match(html(), /class="git-section" data-o="1">bcd</, 'initial snapshot');
    assert.equal(L.evalText(`(get-text-property 2 'target)`), false);
    Ed.applyOps(b, [[0, '', '!']], 'local');
    assert.match(html(), /class="git-section" data-o="2">bcd</, 'unacknowledged frame edit');
    await settled(b);
    assert.equal(await run(`((get-text-property 3 'target))`), '42');
    await run(`(goto-char 1) (insert "?") (put-text-property 4 7 'face 'git-added)`);
    await until(() => /class="git-added" data-o="3">bcd</.test(html()), 'versioned face after a daemon edit');
    const meta = (ver: number, textFaces: unknown[]) => sync.sock.onmessage({ data: JSON.stringify({ t: 'meta', buf: id, ver, textFaces }) });
    meta(b.sver, [[0, b.rope.length + 1, 'git-removed']]);
    assert.match(html(), /class="git-added"/, 'out-of-bounds remote metadata cannot replace a valid projection');
    await run(`(remove-text-property 4 7 'face)`);
    await until(() => !html().includes('git-added'), 'face removed in attached frame');
    meta(0, [[1, 4, 'git-removed']]);
    assert.doesNotMatch(html(), /git-removed/, 'superseded metadata cannot resurrect a removed face');
  } finally { c.close(); }
});

test('R9.12 anchors arrive in meta, move with local and remote edits, and anchor-add returns the id', async () => {
  const id = note('n.md', 'one two three\n');
  const b = await sync.open(id); show(b);
  const c = await client(); await c.open(id);
  const r = await c.call('anchor-add', [id, 4, 'two']);
  assert.ok(!r.error, JSON.stringify(r)); assert.equal(r.value.pos, 4);
  await until(() => b.meta.anchors.length === 1, 'the anchor in meta');
  assert.equal(b.meta.anchors[0].pos, 4); assert.equal(b.meta.anchors[0].label, 'two');
  Ed.applyOps(b, [[0, '', 'ZZ']], 'local');
  assert.equal(b.meta.anchors[0].pos, 6, 'moved by the local insert before the ack');
  await settled(b);
  assert.equal(b.meta.anchors[0].pos, 6);
  const ack = await c.edit(id, b.sver, [[0, '', 'Y']]); assert.equal(ack.t, 'ack');
  await until(() => b.meta.anchors[0].pos === 7, 'moved by the remote insert');
  const myId = await sync.anchorAdd(sync.buffers.get(id), 1, 'mine', 'mine-1');
  assert.equal(myId, 'mine-1');
  await until(() => b.meta.anchors.length === 2, 'the second anchor');
  assert.equal(await sync.anchorRemove(id, 'mine-1'), true);
  await until(() => b.meta.anchors.length === 1, 'the second anchor is gone');
  assert.equal(await sync.anchorAdd(id, 2, 'by its id', 'mine-2'), 'mine-2');
  await until(() => b.meta.anchors.some((a: any) => a.id === 'mine-2' && a.pos === 2), 'the anchor asked for with the buffer\'s id');
  assert.equal(await sync.anchorRemove(id, 'mine-2'), true);
  await until(() => b.meta.anchors.length === 1, 'removed');
  c.close();
});

test('R4.30 server-only primitives are stubs that signal server-only with a hint', async () => {
  const f = L.fnOrNull(L.intern('anchor-add!'));
  assert.ok(f, 'the stub exists'); assert.equal(f.where, 'server');
  let err = null;
  try { L.evalText('(anchor-add! "x" 1)'); } catch (e) { err = e; }
  assert.ok(err && err.kind === 'server-only', String(err));
  assert.match(String(err.message), /runs in edwind/);
  assert.equal(primitiveDocRequests, 0, 'boot and the stub invocation did not fetch help');
  await L.call('describe-function', [L.intern('anchor-add!')]);
  const help = Ed.getBuffer('*Help*').text;
  assert.match(help, /Add a shared anchor to BUFFER.*\(runs in edwind only\)/);
  assert.match(help, /\(anchor-add! BUFFER POS &optional LABEL ID\)/);
  assert.equal(primitiveDocRequests, 1);
  await L.call('describe-function', [L.intern('anchor-remove!')]);
  assert.match(Ed.getBuffer('*Help*').text, /Remove the shared anchor ID from BUFFER/);
  assert.equal(primitiveDocRequests, 1);
});

test('presence: another writer\'s sel is recorded per buffer with a colour and label', async () => {
  const id = note('p.md', 'abc\n');
  const b = await sync.open(id);
  const c = await client({ device: 'laptop' }); await c.open(id);
  c.send({ t: 'sel', buf: id, ranges: [[1, 3]] });
  await until(() => b.presence.length === 1, 'the presence entry');
  assert.deepEqual(b.presence[0].ranges, [[1, 3]]); assert.equal(b.presence[0].label, 'laptop');
  assert.match(b.presence[0].color, /^hsl\(/);
  c.close();
});

test('writer labels: an agent is named by the agent field edwind attributes it with', () => {
  assert.equal(sync.writerLabel({ kind: 'agent', agent: 'reviewer:notes.md' }), 'reviewer:notes.md');
  assert.equal(sync.writerLabel({ kind: 'agent' }), 'agent');
});

test('project-find-regexp jumps to a match in a note no buffer holds yet: the replica opens, then point moves', async () => {
  const id = note('grep-far.md', 'one\ntwo needle\n');
  show(Ed.getBuffer('*scratch*'));
  await L.call('project-find-regexp', [id, 2, 4, false, false]);
  await until(() => E.sel.buffer.id === id && !E.sel.buffer.sync.opening, 'the replica in the window');
  const b = E.sel.buffer;
  assert.equal(b.text, 'one\ntwo needle\n'); assert.equal(b.pt, 8);
});

test('killed and moved: a buffer killed on the server leaves the frame; a message from edwind reaches the echo area', async () => {
  const id = note('x.md', 'bye\n');
  const b = await sync.open(id); show(Ed.getBuffer('*scratch*'));
  const c = await client();
  const r = await c.form(`(kill-buffer (get-buffer ${JSON.stringify(id)}))`);
  await until(() => !E.buffers.includes(b) || !b.shared, 'the kill');
  assert.ok(!sync.buffers.has(id));
  c.close();
});

test('moved: a file renamed on the server moves the replica to the new id; the frame keeps editing it and the page hears of it', async () => {
  const id = note('mv-frame.md', 'move me\n');
  const b = await sync.open(id); show(b);
  const heard: Msg[] = []; const off = sync.on('moved', (m: Msg) => heard.push(m));
  const c = await client();
  const r = await c.call('rename-file', [{ src: id, dst: 'mv-framed.md' }]);
  assert.equal(r.value.to, 'mv-framed.md');
  await until(() => b.id === 'mv-framed.md' && !b.sync.opening, 'the replica to follow');
  assert.deepEqual(heard, [{ buf: id, to: 'mv-framed.md' }]); off();
  assert.equal(sync.buffers.get('mv-framed.md'), b); assert.equal(sync.buffers.has(id), false);
  assert.equal(b.text, 'move me\n');
  await type('A, still mine'); await keys('ESC');
  await settled(b);
  assert.equal(await serverText('mv-framed.md'), 'move me, still mine\n');
  assert.equal(fs.existsSync(path.join(dir.dirs.notes, id)), false);
  c.close();
});

test('moved onto a replica this tab holds: an open of the old id settles with that replica, which stays attached and editable', async () => {
  const id = note('mv-old.md', 'kept\n');
  const c = await client();
  assert.equal((await c.call('rename-file', [{ src: id, dst: 'mv-new.md' }])).t, 'result');
  const have = await sync.open('mv-new.md'); show(have);
  const heard: Msg[] = []; const off = sync.on('moved', (m: Msg) => heard.push(m));
  const n = E.buffers.length;
  const got = await sync.open(id, { create: true });   // edwind sends the old id on to mv-new.md
  assert.equal(got, have, 'the open settles with the replica already held');
  assert.equal(sync.buffers.get('mv-new.md'), have); assert.equal(sync.buffers.has(id), false);
  assert.equal(E.buffers.length, n, 'the replica made for the old id is gone');
  assert.deepEqual(heard, [{ buf: id, to: 'mv-new.md' }]); off();
  // Still attached: another writer's edit reaches it, and its own edits are acked.
  const o = await c.open('mv-new.md');
  await c.edit('mv-new.md', o.ver!, [[0, '', 'theirs ']]);
  await until(() => have.text === 'theirs kept\n', 'the remote edit');
  await type('A, mine'); await keys('ESC');
  await settled(have);
  assert.equal(await serverText('mv-new.md'), 'theirs kept, mine\n');
  c.close();
});

test('E3 H3 gap 2: Ed.sync.close kills the local replica and moves the window showing it; a reopen is a fresh replica', async () => {
  const id = note('cl.md', 'close me\n');
  const b = await sync.open(id); show(b);
  assert.ok(E.buffers.includes(b)); assert.equal(E.sel.buffer, b); assert.equal(E.current, b);
  const n = E.buffers.length;
  sync.close(id);
  assert.equal(E.buffers.includes(b), false, 'the replica is killed');
  assert.equal(E.buffers.length, n - 1);
  assert.equal(sync.buffers.has(id), false); assert.equal(b.shared, false);
  assert.notEqual(E.sel.buffer, b, 'the window shows another buffer'); assert.notEqual(E.current, b);
  assert.ok(E.buffers.includes(E.sel.buffer));
  /* Closing twice, or an id never opened, is a no-op. */
  sync.close(id); sync.close('never-opened.md');
  /* The server took the close: a sel from another client no longer reaches this one through the old replica. */
  const b2 = await sync.open(id);
  assert.notEqual(b2, b); assert.equal(b2.text, 'close me\n'); assert.ok(E.buffers.includes(b2));
  /* A buffer object works as the argument too. */
  sync.close(b2);
  assert.equal(E.buffers.includes(b2), false); assert.equal(sync.buffers.has(id), false);
  /* An open still on its way settles with an error when closed. */
  const p = sync.open(note('cl2.md', 'x\n'));
  sync.close('cl2.md');
  await assert.rejects(p, (e: Error & { code?: string }) => e.code === 'closed');
  assert.equal(E.buffers.some((x: EdwinCore) => x.id === 'cl2.md'), false);
});

test('E3 H3 gap 3: hooks.renderOverlay runs for every frame drawn, with that frame current, the selected frame last', async () => {
  const doc = makeDocument();
  const el1 = doc.createElement('div'), el2 = doc.createElement('div'); doc.body.appendChild(el1); doc.body.appendChild(el2);
  const ba = await sync.open(note('o1.md', 'alpha one\n')), bb = await sync.open(note('o2.md', 'beta two\n'));
  const f1 = Ed.makeFrame(el1, { buffer: ba, kind: 'card', fontSize: 13 }), f2 = Ed.makeFrame(el2, { buffer: bb, kind: 'card' });
  assert.equal(E.frame, f1); assert.equal(E.frames.length, 2);
  assert.ok(el1.classList.contains('edwin-frame') && el1.dataset.kind === 'card' && f1.el('input') && f1.el('windows') && f1.el('echo'));
  /* Frames and windows are compared by identity only: a deep comparison would walk the whole window tree. */
  const calls: { arg: EdwinCore; sel: EdwinCore; root: EdwinCore; frame: EdwinCore }[] = [], prev = Ed.hooks.renderOverlay, order = () => calls.map(c => c.arg && c.arg.id);
  Ed.hooks.renderOverlay = (f: EdwinCore) => { calls.push({ arg: f, sel: E.sel, root: E.root, frame: E.frame }); if (prev) prev(f); };
  try {
    Ed.render();
    assert.deepEqual(order(), [f2.id, f1.id], 'both frames, the selected one last');
    assert.equal(calls[0].sel, f2.sel); assert.equal(calls[0].root, f2.wroot); assert.equal(calls[0].frame, f1, 'E.frame stays the selected frame');
    assert.equal(calls[1].sel, f1.sel); assert.equal(calls[1].root, f1.wroot);
    assert.match(f1.sel.view.textContent, /alpha one/); assert.match(f2.sel.view.textContent, /beta two/);
    assert.ok(f1.sel.el.classList.contains('selected') && !f2.sel.el.classList.contains('selected'));
    /* The popups stay with the selected frame: no corfu or snipe element was made in the other one. */
    assert.equal(el2.querySelector('.corfu'), null); assert.equal(el2.querySelector('.snipe'), null);
    /* Unchanged, the other frame is not drawn again; the selected one always is. (The first drawings move the
       layout generation, for the window DOM and the echo's height, after the other frame's key was taken, so it
       is drawn a few more times; then it rests.) */
    for (let i = 0; i < 3; i++) Ed.render();
    calls.length = 0; Ed.render();
    assert.deepEqual(order(), [f1.id]);
    /* An edit in the other frame's buffer draws it again, with itself current. */
    Ed.applyOps(bb, [[0, '', 'B']], 'local'); calls.length = 0; Ed.render();
    assert.deepEqual(order(), [f2.id, f1.id]);
    assert.equal(calls[0].sel.buffer, bb);
    assert.match(f2.sel.view.textContent, /Bbeta two/);
    /* Selecting the other frame flips the order. */
    Ed.selectFrame(f2); calls.length = 0; Ed.render();
    assert.deepEqual(order(), [f1.id, f2.id]);
    await settled(bb);
  } finally { Ed.hooks.renderOverlay = prev; f1.destroy(); f2.destroy(); sync.close(ba); sync.close(bb); }
  assert.equal(E.frames.length, 0); assert.equal(E.frame, null);
});

test('ordinary modeline tap selects its window and a physical mouse press after touch reaches the DOM handler', async () => {
  const b = await sync.open(note('touch.md', 'first line\nsecond line\nthird line\n'));
  try { assertOrdinaryFrameInput(Ed, b); } finally { sync.close(b); }
});

test('E3 H3 gap 5: hooks.mouseDown gets the event as third argument; readFile falls back to the shipped files by basename', async () => {
  const doc = makeDocument(); const el = doc.createElement('div'); doc.body.appendChild(el);
  const text = 'line one\nline two\nline three\n';
  const b = await sync.open(note('mouse.md', text));
  const f = Ed.makeFrame(el, { buffer: b, kind: 'card' });
  Ed.render();
  doc.hit = f.sel.view;
  const seen: { bb: EdwinCore; p: number; ev: FakeEvent }[] = [], prev = Ed.hooks.mouseDown;
  Ed.hooks.mouseDown = (bb: EdwinCore, p: number, ev: FakeEvent) => { seen.push({ bb, p, ev }); if (prev) prev(bb, p, ev); };
  try {
    const ev = f.el('windows').dispatch('mousedown', { button: 0, shiftKey: false, clientX: 20, clientY: 30 });
    assert.equal(ev.defaultPrevented, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].bb, b);
    assert.equal(seen[0].p, text.indexOf('\n', 9), 'y = 30 px is the second line: point goes to its end');
    assert.equal(seen[0].ev, ev, 'the event is the third argument');
    assert.ok(b.pt === text.indexOf('\n', 9) || b.pt === text.indexOf('\n', 9) - 1, 'the default handler (through the chained hooks) moved point; Normal state keeps it off the newline');
    /* A two-argument hook keeps working. */
    Ed.hooks.mouseDown = (bb: EdwinCore, p: number) => { bb.pt = p; };
    f.el('windows').dispatch('mousedown', { button: 0, shiftKey: false, clientX: 0, clientY: 5 });
    assert.ok(b.pt === text.indexOf('\n') || b.pt === text.indexOf('\n') - 1, 'the first line');
  } finally { Ed.hooks.mouseDown = prev; f.destroy(); sync.close(b); }
  /* readFile: a .scm name under a directory that does not exist answers with the shipped file; others stay null. */
  const shipped = fs.readFileSync(path.join(EDWIN, 'scm/notes-syntax.scm'), 'utf8');
  assert.equal(L.S.hooks.readFile('/no/such/dir/notes-syntax.scm'), shipped);
  assert.equal(L.S.hooks.readFile('/no/such/dir/absent.scm'), null);
  assert.equal(L.S.hooks.readFile('/no/such/dir/notes-syntax.txt'), null);
  /* markdown.ts's edwin:scm entry still answers. */
  assert.equal(L.S.hooks.readFile('edwin:scm/notes-syntax.scm'), shipped);
  /* So (load "<any dir>/address.scm") resolves to the shipped file. */
  assert.equal(L.truthy(L.evalText('(begin (load "/no/such/dir/address.scm") (procedure? address-name))')), true);
});

test('frames mirror daemon job progress, fetch output and cancel the authoritative job', async () => {
  const result = await sync.call({ form: `(begin
    (start-job "Daemon job fixture" (lambda ()
      (display "job produced output")
      (thread-report #(3 8 "Waiting"))
      (let loop () (loop))) #f)
    #f)` });
  assert.equal(result.error, undefined);
  const find = () => Ed.jobs.list().find((j: EdwinCore) => j.name === 'Daemon job fixture');
  await until(() => find()?.progress?.message === 'Waiting', 'daemon job progress');
  const job = find();
  assert.equal(job.state, 'running');
  assert.equal(job.progress.count, 3);
  assert.equal(await L.call('job-output', [job]), 'job produced output');
  job.cancel();
  await until(() => job.state === 'cancelled', 'daemon job cancellation');
  assert.equal(find(), job);
});
