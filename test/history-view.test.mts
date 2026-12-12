import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHost, loadEdwin, memoryStorage, type Edwin } from './headless.mts';
import { EditClient, makeDir, startEdwind, stopEdwind, transport, type EdwindChild, type TestDir } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';

let dir: TestDir, daemon: EdwindChild, Ed: Edwin, E: Edwin, L: Edwin;
const globals = globalThis as unknown as { EdHistory: Edwin; L: Edwin };
const core = () => globals.EdHistory;
async function until(pred: () => unknown, why: string) {
  const end = Date.now() + 5000;
  while (!pred()) {
    if (Date.now() >= end) assert.fail(`Timed out waiting for ${why}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
async function feed(list: string[]) { for (const k of list) Ed.feedKey(k); await Ed.whenIdle(); }
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch));
const use = (b: Edwin) => { Ed.setWindowBuffer(b); return b; };
const preview = () => Ed.windowList().find((w: Edwin) => w.buffer.mode === 'history-preview-mode')?.buffer;

before(async () => {
  dir = makeDir(); daemon = await startEdwind(dir);
  Ed = loadEdwin(createHost({ storage: memoryStorage(), workers: false })); E = Ed.E;
  L = globals.L;
  await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'history-view-frame' });
  await Ed.whenIdle();
});
after(async () => {
  Ed?.sync.shutdown();
  if (daemon) await stopEdwind(daemon);
  if (dir) fs.rmSync(dir.root, { recursive: true, force: true });
});

for (const mode of ['direct', 'gen'] as const) test(`C-g cancels the attached initial journal inspection (${mode})`, { timeout: 5000 }, async t => {
  const { Ed: editor } = freshFrame(mode), file = `journal-cancel-${mode}.txt`;
  fs.writeFileSync(path.join(dir.dirs.notes, file), 'source');
  const connected = transport(dir.cfg.socket), inspecting = Promise.withResolvers<{ rid: string; frame: number }>();
  const interrupts: { rid: string; frame: number }[] = [];
  t.after(() => editor.sync.shutdown());
  await editor.bootServed({ device: `journal-cancel-${mode}`, transport: () => {
    const socket = connected(), send = socket.send.bind(socket);
    socket.send = (text: string) => {
      send(text);
      const m = JSON.parse(text);
      if (m.t === 'call' && m.cmd === 'buffer-history' && m.args[0].action === 'inspect') inspecting.resolve(m);
      if (m.t === 'interrupt') interrupts.push(m);
    };
    return socket;
  } });
  const b = await editor.sync.open(file); editor.setWindowBuffer(b);
  const windows = editor.windowList(), helpers = () => editor.E.buffers.filter((buf: Edwin) => buf.mode.startsWith('history-'));
  editor.feedKey('<cmd:buffer-history>', true);
  const sent = await inspecting.promise;
  assert.equal(editor.E.current.name, b.name); assert.equal(helpers().length, 0);
  editor.feedKey('C-g', true); await editor.whenIdle();
  assert.ok(interrupts.some(m => m.rid === sent.rid && m.frame === sent.frame));
  await until(() => !editor.sync.calls.has(sent.rid), 'reply after journal cancellation');
  assert.equal(editor.E.current, b); assert.deepEqual(editor.windowList(), windows);
  assert.equal(helpers().length, 0); assert.equal(b.text, 'source');
});

test('undo tree previews another branch without touching the source, then explicitly checks it out', async () => {
  const source = use(Ed.getBufferCreate('history-local.txt'));
  await type('iBase'); await keys('ESC');
  const fork = core().current(source);
  await type('A-Left'); await keys('ESC');
  const left = core().current(source);
  await keys('u'); assert.equal(source.text, 'Base');
  await type('A-Right'); await keys('ESC');
  const right = core().current(source), ver = source.ver;
  const m = source.marker(2, 'after'); source.pt = 1;
  assert.notEqual(right, left);

  await keys('g z');
  const side = E.current, p = preview();
  assert.match(side.text, /^Undo Tree: history-local.txt/m);
  assert.match(side.text, new RegExp(`#${fork}.*→ #${right}`));
  assert.match(side.text, new RegExp(`^\\*\\s+#${right}`, 'm'));
  const rows = [...String(side.text).matchAll(/^[* ]( +)#(\d+) /gm)];
  const i = rows.findIndex(row => Number(row[2]) === fork);
  assert.deepEqual(rows.slice(i + 1, i + 3).map(row => Number(row[2])), [left, right]);
  assert.equal(rows[i + 1][1].length, rows[i + 2][1].length);
  assert.ok(rows[i + 1][1].length > rows[i][1].length, 'both children of a fork occupy the deeper lane');
  assert.ok(side.readOnly && p.readOnly);
  assert.notEqual(p, source);
  assert.equal(p.text, 'Base-Right');

  await keys('['); await until(() => p.text === 'Base', 'parent preview');
  await keys(']'); await until(() => p.text === 'Base-Right', 'preferred redo preview');
  await keys('v'); await type(String(left)); await keys('RET');
  await until(() => p.text === 'Base-Left', 'alternative branch preview');
  const originalWindows = Ed.windowList();
  await keys('D');
  const comparison = Ed.windowList().map((w: Edwin) => w.buffer);
  assert.equal(comparison.length, 2);
  assert.equal(comparison[0].text, 'Base-Left');
  assert.ok(comparison[0].readOnly);
  assert.equal(comparison[1], source);
  await keys('C-c C-q');
  assert.deepEqual(Ed.windowList(), originalWindows);
  assert.equal(E.current, side);
  assert.equal(preview(), p);
  await keys('d');
  assert.match(p.text, /-Base-Right\n[\s\S]*\+Base-Left/);
  assert.equal(source.text, 'Base-Right'); assert.equal(source.ver, ver);
  assert.equal(source.pt, 1); assert.equal(m.pos, 2); assert.equal(core().current(source), right);
  await keys('R');
  assert.equal(E.current, source); assert.equal(source.text, 'Base-Left');
  assert.equal(core().current(source), left); assert.equal(Ed.windowList().length, 1);
  assert.ok(!E.buffers.includes(side) && !E.buffers.includes(p));
});

test('buffer history on a local buffer opens its session undo tree', async () => {
  const source = use(Ed.getBufferCreate('buffer-history-local.txt'));
  await type('iLocal'); await keys('ESC');
  await keys('g H');
  const side = E.current, p = preview();
  assert.match(side.text, /^Undo Tree: buffer-history-local.txt/);
  assert.equal(p.text, 'Local');
  await keys('[');
  await until(() => p.text === '', 'local history parent preview');
  await keys('H');
  assert.equal(E.current, side); assert.equal(preview(), p);
  assert.equal(p.text, ''); assert.equal(source.text, 'Local');
  await keys('q');
  assert.equal(E.current, source);
});

test('counted Emacs navigation crosses a page boundary in the retained tree', async t => {
  const source = use(Ed.getBufferCreate('history-long.txt'));
  const add = L.intern('history-view-test-insert');
  L.CMD(add.name, '', '', '', () => { Ed.insertText(source, 'x'); return false; });
  for (let i = 0; i < 500; i++) await Ed.runCommand(add);

  // Plain Emacs binding and command-prefix input use the same side view.
  L.call('evil-mode', []);
  t.after(() => { if (!E.evil) L.call('evil-mode', []); });
  await keys('C-x U');
  const side = E.current, p = preview();
  assert.match(side.text, /of 501/);
  await keys('C-u 3 2 0 p');
  await until(() => p.text === 'x'.repeat(180), 'counted navigation across a page boundary');
  assert.ok(side.text.split('\n').length <= 165);
  assert.ok(side.text.split('\n').slice(4).every((s: string) => s.length < 64));
  // Closing the side by an ordinary window command also releases the preview.
  await keys('C-x 0');
  assert.equal(E.current, source); assert.equal(source.text, 'x'.repeat(500));
  assert.ok(!E.buffers.includes(side) && !E.buffers.includes(p));
});

test('quitting while a preview is loading discards its late reply', async t => {
  const source = use(Ed.getBufferCreate('history-closed.txt'));
  await type('iLive'); await keys('ESC');
  const pending = Promise.withResolvers<string>();
  const read = t.mock.method(core(), 'text', () => pending.promise);
  await keys('g z');
  const side = E.current, p = preview();
  await keys('[');
  assert.equal(read.mock.callCount(), 1);
  assert.match(side.text, /Loading node/);
  await keys('q');
  assert.equal(E.current, source);
  pending.resolve('late preview'); await pending.promise;
  assert.equal(preview(), undefined);
  assert.ok(!E.buffers.includes(side) && !E.buffers.includes(p));
  assert.equal(p.text, ''); assert.equal(source.text, 'Live');
});

test('a shared undo-tree checkout is a normal OT edit, not a daemon-journal restore', { timeout: 15000 }, async () => {
  const file = 'history-shared.txt'; fs.writeFileSync(path.join(dir.dirs.notes, file), 'remote');
  const source = use(await Ed.sync.open(file));
  await type('A-local'); await keys('ESC');
  await until(() => !source.inflight && !source.queue.length, 'shared edit acknowledgement');
  const ver = source.sver;
  await type(':undotree\n');
  assert.match(E.current.text, /^Undo Tree:/);
  const p = preview();
  await keys('['); await until(() => p.text === 'remote', 'shared undo preview');
  assert.equal(source.text, 'remote-local'); assert.equal(source.sver, ver);
  await keys('R');
  await until(() => source.sver > ver && !source.inflight, 'shared checkout acknowledgement');
  assert.equal(source.text, 'remote'); assert.equal(E.current, source);
});

test('a served comparison saves a mixed-ending destination without changing untouched endings', async () => {
  const file = 'comparison-mixed.txt', disk = path.join(dir.dirs.notes, file);
  fs.writeFileSync(disk, 'old\r\nkeep\nend\r\n');
  const destination = use(await Ed.sync.open(file));
  await L.call('diff-buffer-with-file', [destination]);
  assert.equal(Ed.windowList()[0].buffer.text, 'old\r\nkeep\nend\r\n');
  await keys('C-c C-q');
  const source = Ed.getBufferCreate('comparison-mixed-source');
  source.text = 'new\nkeep\nend\n';
  await L.call('diff-start', [destination, source]);
  await keys('C-c C-o');
  assert.equal(destination.text, 'new\r\nkeep\nend\r\n');
  await until(() => !destination.inflight && !destination.queue.length, 'comparison edit acknowledgement');
  await keys('C-x C-s');
  await until(() => !destination.saving, 'comparison save acknowledgement');
  assert.equal(destination.saveError, null);
  assert.deepEqual(fs.readFileSync(disk), Buffer.from('new\r\nkeep\nend\r\n'));
  await keys('C-c C-q');
});

test('the palette opens both history views and cancelling its preview leaves the history layout intact', async () => {
  const file = 'history-palette.txt';
  fs.writeFileSync(path.join(dir.dirs.notes, file), 'base');
  const source = use(await Ed.sync.open(file));
  await type('A-change'); await keys('ESC');
  await until(() => source.sver > 0 && !source.inflight && !source.queue.length, 'shared edit acknowledgement');
  await keys('SPC SPC');
  await type('c:undo-tree-visualize\n');
  const tree = E.current, prior = preview(), layout = Ed.windowList();
  assert.match(tree.text, /^Undo Tree: history-palette.txt/);
  assert.equal(prior.text, 'base-change');
  await keys('[');
  await until(() => prior.text === 'base', 'undo parent preview');

  await feed(['<cmd:command-palette>']);
  await type('c:buffer-history');
  const frame = E.frame || E.implicit;
  await until(() => frame.preview?.buffer.text.includes('retained journal'), 'palette command documentation preview');
  await keys('C-g');
  assert.equal(frame.preview, null);
  assert.deepEqual(Ed.windowList(), layout);
  assert.equal(E.current, tree);
  assert.equal(preview(), prior);
  assert.equal(prior.text, 'base');
  await keys('q');

  await keys('SPC SPC');
  await type('c:buffer-history\n');
  const journal = E.current;
  assert.match(journal.text, /^Daemon Journal: history-palette.txt/);
  await until(() => preview()?.text === 'base-change', 'journal head');
  await keys('q');
  assert.equal(E.current, source);
  assert.equal(source.text, 'base-change');
  assert.equal(Ed.windowList().length, 1);
});

test('journal steps, shows the author and opening diff, accepts relative time, and refuses a racing restore', { timeout: 15000 }, async t => {
  const file = 'history-journal.txt'; fs.writeFileSync(path.join(dir.dirs.notes, file), 'zero\n');
  const writer = new EditClient(dir.cfg.socket, { device: 'history-other-writer' });
  await writer.connect(); t.after(() => writer.close());
  await writer.hello();
  const opened = await writer.open(file);
  const first = await writer.edit(file, opened.ver!, [[0, 'zero', 'one']]); assert.equal(first.t, 'ack');
  const stamp = await writer.call('buffer-history', [{ action: 'inspect', version: first.ver }], {}, file);
  assert.equal(stamp.error, undefined);
  await until(() => Date.now() > stamp.value.at, 'next timestamp');
  const second = await writer.edit(file, first.ver, [[0, 'one', 'two']]); assert.equal(second.t, 'ack');
  const source = use(await Ed.sync.open(file));
  assert.equal(source.text, 'two\n'); assert.equal(source.sver, second.ver);

  const releaseInspect = Promise.withResolvers<void>(), releaseRestore = Promise.withResolvers<void>();
  const real = Ed.sync.call.bind(Ed.sync);
  let queries = 0, restores = 0;
  t.mock.method(Ed.sync, 'call', (opts: Edwin) => {
    if (opts.cmd !== 'buffer-history') return real(opts);
    if (opts.args[0].action === 'inspect' && ++queries === 2) return real(opts).then(async (reply: unknown) => { await releaseInspect.promise; return reply; });
    if (opts.args[0].action === 'restore' && ++restores === 1) return releaseRestore.promise.then(() => real(opts));
    return real(opts);
  });
  await keys('g H');
  const side = E.current, p = preview();
  assert.match(side.text, /^Daemon Journal:/);
  assert.equal(p.text, 'two\n');
  await keys('G'); await until(() => queries === 2, 'latest inspect in flight');
  await keys('2 n');
  assert.equal(queries, 2, 'a seek does not block the command loop or flood requests');
  releaseInspect.resolve();
  await until(() => p.text === 'zero\n', 'counted journal step overtaking latest response');
  assert.equal(queries, 3);
  await keys('d'); assert.match(p.text, /-two\n\+zero\n/);
  await keys('d');
  await keys('v'); await type(String(second.ver)); await keys('RET');
  await until(() => p.text === 'two\n', 'absolute version');
  assert.match(side.text, /history-other-writer/);

  const now = t.mock.method(Date, 'now', () => stamp.value.at + 5 * 60_000);
  try { await keys('t'); await type('5 minutes ago'); await keys('RET'); }
  finally { now.mock.restore(); }
  await until(() => p.text === 'one\n', 'relative-time preview');
  assert.match(side.text, new RegExp(`Version ${first.ver} ·`));
  assert.match(side.text, /history-other-writer/);
  assert.equal(source.text, 'two\n'); assert.equal(source.sver, second.ver);

  await keys('R'); assert.match(side.text, /Restoring/);
  const third = await writer.edit(file, second.ver, [[0, 'two', 'three']]); assert.equal(third.t, 'ack');
  await until(() => source.sver === third.ver, 'concurrent journal edit');
  releaseRestore.resolve();
  await until(() => /changed since.*preview/i.test(side.text), 'optimistic restore refusal');
  assert.equal(source.text, 'three\n'); assert.equal(p.text, 'one\n');
  await keys('RET');
  await until(() => side.text.includes(`–${third.ver} retained`), 're-inspection at the new journal head');
  await keys('R');
  await until(() => E.current === source && source.sver > third.ver, 'explicit journal restore as a new version');
  assert.equal(source.text, 'one\n');
  assert.ok(!E.buffers.includes(side) && !E.buffers.includes(p));
});
