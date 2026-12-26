// What a user is told and keeps when something happens at a bad moment: the disk is full or slow, the connection breaks,
// a buffer is killed or its folder moved during a save, two writers meet, edwind is stopped hard. A preload makes one call
// of edwind fail or wait once.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeDir, startEdwind, stopEdwind, EditClient, transport } from './edit-client.mts';
import type { EdwindChild, Msg, TestDir } from './edit-client.mts';
import { createHost, loadEdwin, memoryStorage, type Edwin } from './headless.mts';

let dir: TestDir, child: EdwindChild;
/* The next matching call acts: a journal line refused, at once or after a wait; the line that records what a save
   wrote refused; one write of a file refused, or only half of it taken; the new directory of a save shown with another
   owner; and held until release(): a save's checkpoint, the end of that, a compacted journal, the sync of a file, the
   second read of a file. 'slow-end' makes the sync of the folder in which as.txt was just put take 300 ms. */
type Act = 'refuse-line' | 'refuse-line-late' | 'refuse-receipt' | 'refuse-write' | 'half-write' | 'foreign-stage' |
  'hold-checkpoint' | 'hold-checkpoint-end' | 'hold-compaction' | 'hold-sync' | 'hold-second-read' | 'slow-end';
const group = process.getgroups?.().find(g => g !== process.getegid!());
const flag = (name: string) => path.join(dir.root, 'flags', name);
const next = (act: Act) => fs.writeFileSync(flag(act), '');
const release = () => { fs.rmSync(flag('waiting')); fs.writeFileSync(flag('go'), ''); };
async function until(what: string, ok: () => unknown) {
  for (const end = Date.now() + 10000; !ok(); await new Promise(r => setTimeout(r, 5))) assert.ok(Date.now() < end, what);
}
const waiting = () => until('edwind never came to the held call', () => fs.existsSync(flag('waiting')));
let start: () => Promise<EdwindChild>;
before(async () => {
  dir = makeDir(); fs.mkdirSync(path.join(dir.root, 'flags'));
  const preload = path.join(dir.root, 'disk.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    const at = name => ${JSON.stringify(path.join(dir.root, 'flags'))} + '/' + name;
    const take = name => { try { fs.unlinkSync(at(name)); return true; } catch { return false; } };
    const noSpace = call => Object.assign(new Error('ENOSPC: no space left on device, ' + call), { code: 'ENOSPC' }), full = () => { throw noSpace('fdatasync'); };
    const stop = ms => { fs.writeFileSync(at('waiting'), ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
    const held = async () => { fs.writeFileSync(at('waiting'), ''); while (!take('go')) await new Promise(r => setTimeout(r, 5)); };
    const { chmodSync, fchownSync, fdatasyncSync, fsync, fsyncSync, lstatSync, read, renameSync, write, writeSync } = fs, { open, writeFile } = fs.promises;
    let receipt = false, checkpointEnd = false, slowEnd = 0;
    fs.writeSync = (fd, data, ...rest) => {
      if (Buffer.isBuffer(data) && data.includes('{"t":"file-format"') && take('refuse-receipt')) receipt = true;
      return writeSync(fd, data, ...rest);
    };
    fs.fdatasyncSync = fd => {
      if (receipt) { receipt = false; full(); }
      if (take('refuse-line')) full();
      if (take('refuse-line-late')) { stop(300); full(); }
      return fdatasyncSync(fd);
    };
    fs.promises.open = async (name, ...rest) => {
      const h = await open(name, ...rest);
      if (checkpointEnd || String(name).endsWith('.saved.next') && take('hold-checkpoint')) { checkpointEnd = false; const sync = h.sync.bind(h); h.sync = async () => { await held(); await sync(); }; }
      return h;
    };
    fs.promises.writeFile = async (name, ...rest) => {
      if (String(name).endsWith('.snap.compact') && take('hold-compaction')) await held();
      return writeFile(name, ...rest);
    };
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (String(to).endsWith('.saved') && take('hold-checkpoint-end')) checkpointEnd = true;
      if (String(to).endsWith('/as.txt') && take('slow-end')) slowEnd = fs.statSync(String(to).slice(0, -7)).ino;
    };
    const ends = fd => slowEnd === fs.fstatSync(fd).ino && !(slowEnd = 0);
    fs.fsyncSync = fd => { if (ends(fd)) stop(300); fsyncSync(fd); };
    fs.fsync = (fd, done) => {
      if (ends(fd)) { fs.writeFileSync(at('waiting'), ''); setTimeout(() => fsync(fd, done), 300); }
      else if (fs.fstatSync(fd).isFile() && take('hold-sync')) held().then(() => fsync(fd, done));
      else fsync(fd, done);
    };
    let reads = 0;
    fs.read = (fd, ...rest) => { if (fs.existsSync(at('hold-second-read')) && ++reads === 2 && !(reads = 0) && take('hold-second-read')) held().then(() => read(fd, ...rest)); else read(fd, ...rest); };
    fs.write = (fd, buf, off, len, pos, done) => {
      if (take('refuse-write')) setImmediate(done, noSpace('write')); else write(fd, buf, off, take('half-write') ? len >> 1 : len, pos, done);
    };
    fs.lstatSync = (p, o) => {
      const st = lstatSync(p, o);
      if (st && /\\.edwind-save-[0-9a-f]+$/.test(String(p)) && fs.existsSync(at('foreign-stage'))) st.uid += 1n;
      return st;
    };
    // As Linux does for a user who is not in the group of a shared folder.
    fs.chmodSync = (p, mode) => chmodSync(p, fs.statSync(p).gid === ${group} ? mode & ~0o2000 : mode);
    fs.fchownSync = (fd, uid, gid) => {
      if (fs.existsSync(at('strange-group')) && gid === ${group}) throw Object.assign(new Error('EPERM: operation not permitted, fchown'), { code: 'EPERM' });
      fchownSync(fd, uid, gid);
    };
  `);
  start = () => startEdwind(dir, { env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } });
  child = await start();
});
after(async () => { Ed?.sync.shutdown(); await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });

const client = async (kind = 'cli', extra: Msg = {}) => { const c = new EditClient(dir.cfg.socket, { kind }); await c.connect(); assert.equal((await c.hello(extra)).t, 'welcome'); return c; };
const file = (name: string, text: string) => { const p = path.join(dir.dirs.home, name); fs.writeFileSync(p, text); return { p, id: '~/' + name }; };
const save = (c: EditClient, id: string) => c.request({ t: 'save', buf: id });
/* What a client that opens the buffer now is shown. */
async function shown(id: string) { const c = await client(), o = await c.open(id); c.close(); return { text: o.text, ver: o.ver!, saved: o.meta!.saved, modified: o.meta!.modified, readOnly: o.meta!.readOnly }; }

/* The one frame of this process on this edwind, with the buffer ID in its window. */
let Ed: Edwin, socket: { close(): void }, away = false;
async function frame(id: string) {
  if (!Ed) {
    const connect = transport(dir.cfg.socket), nowhere = transport(dir.cfg.socket + '.none');
    Ed = loadEdwin(createHost({ storage: memoryStorage(), workers: false }));
    await Ed.bootServed({ transport: () => socket = away ? nowhere() : connect(), device: 'frame' });
  }
  const b = await Ed.sync.open(id); Ed.setWindowBuffer(b); Ed.E.current = b;
  return {
    b, type: async (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true); await Ed.whenIdle(); },
    answered: () => until('an edit was never answered', () => Ed.sync.state === 'online' && !b.sync.opening && !b.inflight && !b.queue.length),
    async cut(stay = false) { away = stay; socket.close(); await until('the frame saw no break', () => Ed.sync.state !== 'online'); },
    back() { away = false; },
    aside: () => Ed.E.buffers.filter((x: { name: string }) => x.name.startsWith(b.name + '~offline-')).map((x: { text: string }) => x.text),
  };
}
test('a letter refused while the connection breaks is set aside, and what is typed later arrives', async () => {
  const { id } = file('cut.txt', 'one\n'), { b, type, answered, cut, aside } = await frame(id);
  next('refuse-line-late'); await type('i', 'A'); await waiting(); fs.rmSync(flag('waiting'));
  await cut(); await answered();
  assert.equal(b.text, 'one\n'); assert.deepEqual(aside(), ['Aone\n']);
  const c = await client(); await c.open(id); assert.equal((await save(c, id)).value?.saved, true); c.close(); // there is room again
  await until('the buffer stayed read-only', () => !b.readOnly); await type('B', 'C'); await answered();
  assert.equal((await shown(id)).text, 'BCone\n');
});
test('a refused line in a revert does not take the kept text for a binary file', async () => {
  const c = await client();
  // The saved text with a NUL in it counts as binary when it is read again.
  const nul = file('nul.txt', 'one\n'), o = await c.open(nul.id);
  await c.edit(nul.id, o.ver!, [[1, '', '\0']]); assert.equal((await save(c, nul.id)).value.saved, true);
  next('refuse-line'); assert.equal((await c.request({ t: 'revert', buf: nul.id })).code, 'read_only');
  const now = await shown(nul.id);
  assert.equal(now.text, 'o\0ne\n'); assert.match(String(now.readOnly), /ENOSPC/);
  assert.equal((await save(c, nul.id)).value?.saved, true); // there is room again
  assert.equal((await c.edit(nul.id, now.ver, [[0, '', 'A']])).t, 'ack');
  // A binary file takes the place of a text.
  const bin = file('bin.txt', 'one\n'); await c.open(bin.id);
  next('refuse-line'); fs.writeFileSync(bin.p + '.new', Buffer.from([1, 0, 2, 0, 255])); fs.renameSync(bin.p + '.new', bin.p);
  await c.next(m => m.t === 'meta' && m.buf === bin.id && m.readOnly !== undefined);
  assert.match(String((await shown(bin.id)).readOnly), /ENOSPC/);
  c.close();
});
test('a refused anchor makes the buffer read-only at once, until there is room again', async () => {
  const { id } = file('anchor.txt', 'one\n'), c = await client(), o = await c.open(id), told = c.next(m => m.t === 'meta' && m.buf === id && !!m.readOnly);
  next('refuse-line'); const refused = await c.request({ t: 'call', cmd: 'anchor-add', args: [id, 1] });
  assert.equal(refused.code, 'read_only'); assert.match(refused.msg, /ENOSPC/);
  const meta = await told; assert.match(String(meta.readOnly), /ENOSPC/); assert.deepEqual(meta.anchors, []);
  assert.equal((await save(c, id)).value?.saved, true);
  assert.equal((await c.edit(id, o.ver!, [[0, '', 'A']])).t, 'ack');
  assert.deepEqual((await c.request({ t: 'call', cmd: 'anchors', args: [id] })).value, []);
  c.close();
});
test('a refused edit gives folded lines back their place', async () => {
  const { id } = file('fold.md', 'top\n# One\nhidden\n# Two\n'), c = await client(), o = await c.open(id);
  const folds = async (form: string) => (await c.form(`(with-current-buffer "fold.md" ${form} (fold-ranges))`)).value;
  const before = await folds("(set-fold-ranges! '((10 . 17)) #f)");
  next('refuse-line'); assert.equal((await c.edit(id, o.ver!, [[0, '', 'five!']])).code, 'read_only');
  assert.deepEqual(await folds(''), before);
  c.close();
});
test('a buffer killed during a save or a revert: the other client is told what happened', async () => {
  const [a, b] = [await client(), await client()], told: Msg[] = [];
  for (const [name, hold, t] of [['save.txt', 'hold-checkpoint', 'save'], ['revert.txt', 'hold-compaction', 'revert']] as const) {
    const { p, id } = file(name, 'one\n'), o = await a.open(id); await b.open(id);
    await a.edit(id, o.ver!, [[0, '', 'A']]);
    if (t === 'revert') { next('refuse-receipt'); assert.equal((await save(a, id)).written, true); }
    next(hold); const answer = a.request({ t, buf: id }); await waiting();
    assert.equal((await b.call('kill-buffer', [id])).value, true);
    release(); told.push(await answer);
    assert.equal(fs.readFileSync(p, 'utf8'), 'Aone\n');
  }
  assert.equal(told[0].written, true); assert.match(told[0].msg, /file written.*source was closed/);
  assert.equal(told[1].code, 'no_buffer'); assert.match(told[1].msg, /source was closed/);
  a.close(); b.close();
});
test('a save keeps the group of a file in a shared folder', { skip: group === undefined && 'the user has one group' }, async () => {
  const { p, id } = file('shared.txt', 'one\n');
  fs.chownSync(p, -1, group!);
  const c = await client(), o = await c.open(id); await c.edit(id, o.ver!, [[0, '', 'A']]);
  assert.equal((await save(c, id)).value?.saved, true);
  assert.deepEqual([fs.readFileSync(p, 'utf8'), fs.statSync(p).gid], ['Aone\n', group]);
  c.close();
});
test('a frame that comes back after more than fifty edits of another keeps what was typed while it was away', async () => {
  const { id } = file('away.txt', 'one\n'), { b, type, answered, cut, back, aside } = await frame(id), c = await client(); await c.open(id);
  await cut(true); await type('i', 'A');
  for (let i = 0; i < 55; i++) await c.edit(id, i, [[4 + i, '', 'x']]);
  back(); await answered();
  assert.deepEqual([b.text, aside()], ['Aone\n' + 'x'.repeat(55), []]);
  assert.equal((await shown(id)).text, b.text);
  c.close();
});
test('a note whose journal refuses a line does not save itself', async () => {
  const p = path.join(dir.dirs.notes, 'own.md'), c = await client(); fs.writeFileSync(p, 'one\n');
  const o = await c.open('own.md'); next('hold-sync');
  await c.edit(o.buf!, o.ver!, [[0, '', 'A']]); await waiting(); // two seconds later
  next('refuse-line'); assert.equal((await c.edit(o.buf!, o.ver! + 1, [[0, '', 'B']])).code, 'read_only');
  release(); await until('the save never ended', () => !fs.readdirSync(dir.dirs.notes).some(f => f.startsWith('.edwind-save-')));
  assert.equal(fs.readFileSync(p, 'utf8'), 'one\n'); assert.match(String((await shown('own.md')).readOnly), /ENOSPC/);
  c.close();
});
test('a save goes on after half a write, and says once that the disk is full', async () => {
  const { p, id } = file('write.txt', 'one\n'), c = await client(), o = await c.open(id);
  await c.edit(id, o.ver!, [[0, '', 'A']]);
  next('refuse-write'); assert.equal((await save(c, id)).msg.match(/ENOSPC/g)?.length, 1); assert.equal(fs.readFileSync(p, 'utf8'), 'one\n');
  next('half-write'); assert.equal((await save(c, id)).value?.saved, true); assert.equal(fs.readFileSync(p, 'utf8'), 'Aone\n');
  c.close();
});
test('a save that is finished after its buffer was closed does not say that all is recorded', async () => {
  const { id } = file('closed.txt', 'one\n'), c = await client(), o = await c.open(id);
  await c.edit(id, o.ver!, [[0, '', 'A']]); next('refuse-receipt'); assert.equal((await save(c, id)).written, true);
  next('hold-checkpoint-end'); const again = save(c, id); await waiting();
  c.send({ t: 'close', buf: id }); await c.call('buffer-list'); release();
  assert.equal((await again).written, true); assert.equal((await shown(id)).modified, true);
  c.close();
});
test('an empty write-only file is saved over, but not another one in its place', async () => {
  const c = await client();
  const scene = async (name: string, change: (p: string, id: string) => unknown) => {
    fs.mkdirSync(path.join(dir.dirs.home, name), { mode: 0o755 });
    const { p, id } = file(name + '/log', ''); fs.utimesSync(p, 1e9, 1e9);
    const o = await c.open(id); await change(p, id); await c.edit(id, o.ver!, [[0, '', 'A']]);
    const m = await save(c, id); fs.chmodSync(p, 0o600);
    return [m.value?.saved ?? m.code, fs.readFileSync(p, 'utf8')];
  };
  assert.deepEqual(await scene('narrowed', p => fs.chmodSync(p, 0o200)), [true, 'A\n']);
  assert.deepEqual(await scene('folder', async (p, id) => { fs.chmodSync(p, 0o200); await save(c, id); fs.chmodSync(path.dirname(p), 0o700); }), [true, 'A\n']);
  assert.deepEqual(await scene('replaced', p => {
    fs.writeFileSync(p + '.new', '', { mode: 0o200 }); fs.utimesSync(p + '.new', 1e9, 1e9); fs.renameSync(p + '.new', p);
  }), ['refused_path', '']);
  c.close();
});
test('a save whose folder or hidden copy is changed meanwhile leaves the file, and no copy of the text elsewhere', async () => {
  const c = await client(), saving = async (name: string, act: Act, change: (folder: string, stage: string) => void) => {
    const folder = path.join(dir.dirs.home, name); fs.mkdirSync(folder);
    const { id } = file(name + '/a.txt', 'one\n'), o = await c.open(id); await c.edit(id, o.ver!, [[0, '', 'new ']]);
    next(act); const answer = save(c, id); await waiting();
    change(folder, path.join(folder, fs.readdirSync(folder).find(f => f.startsWith('.edwind-save-'))!)); release();
    const m = await answer; assert.equal(m.code, 'refused_path'); assert.ok(!m.written); return m.msg as string;
  };
  const home = dir.dirs.home, text = (p: string) => fs.readFileSync(path.join(home, p), 'utf8');
  await saving('changed', 'hold-second-read', (_, stage) => fs.writeFileSync(path.join(stage, 'data'), 'old one\n'));
  assert.equal(text('changed/a.txt'), 'one\n');
  assert.match(await saving('rewritten', 'hold-second-read', (_, stage) => {
    const data = path.join(stage, 'data'); fs.writeFileSync(data + '.new', 'new one\n'); fs.renameSync(data + '.new', data);
  }), /staging file changed/);
  assert.equal(text('rewritten/a.txt'), 'one\n');
  assert.match(await saving('moved', 'hold-sync', folder => fs.renameSync(folder, folder + '-old')), /home\/moved: ENOENT/);
  assert.equal(text('moved-old/a.txt'), 'one\n');
  await saving('stage', 'hold-sync', (_, stage) => fs.renameSync(stage, path.join(home, 'elsewhere')));
  assert.equal(text('stage/a.txt'), 'one\n'); assert.deepEqual(fs.readdirSync(path.join(home, 'elsewhere')), []);
  c.close();
});
test('a save is refused where its new directory belongs to another user', async () => {
  const { p, id } = file('foreign.txt', 'one\n'), c = await client(), o = await c.open(id); await c.edit(id, o.ver!, [[0, '', 'A']]);
  next('foreign-stage'); const m = await save(c, id); fs.rmSync(flag('foreign-stage'));
  assert.match(m.msg, /cannot verify staging directory/); assert.equal(fs.readFileSync(p, 'utf8'), 'one\n');
  c.close();
});
test('a new file in a shared folder of a group that the user is not in', { skip: group === undefined && 'the user has one group' }, async t => {
  const folder = path.join(dir.dirs.home, 'shared'); fs.mkdirSync(folder); fs.chownSync(folder, -1, group!); fs.chmodSync(folder, 0o2777);
  fs.writeFileSync(flag('strange-group'), ''); t.after(() => fs.rmSync(flag('strange-group')));
  const c = await client(), o = await c.open('~/shared/new.txt', { create: true }); await c.edit(o.buf!, o.ver!, [[0, '', 'A']]);
  assert.equal((await save(c, o.buf!)).value?.saved, true); assert.equal(fs.statSync(path.join(folder, 'new.txt')).gid, group);
  c.close();
});
/* Scheme in edwind inserts TEXT at the start of the buffer and works on in it until edwind has what SEND sends. */
async function during(name: string, text: string, send: () => void) {
  const [c, other] = [await client(), await client()]; await c.form('(define enough #f)');
  const work = c.form(`(with-current-buffer "${name}" (goto-char 1) (insert "${text}") (let loop () (if enough #t (loop))))`);
  await other.call('buffer-list'); send(); await new Promise(r => setTimeout(r, 50));
  await other.form('(set! enough #t)'); assert.equal((await work).value, '#t');
  c.close(); other.close();
}
test('the longest message that edwind takes may wait for Scheme at work in its buffer', async () => {
  const { id } = file('paste.txt', 'one\n'), a = await client(), o = await a.open(id);
  const line = (n: number) => JSON.stringify({ t: 'edit', buf: id, base: o.ver, seq: 1, ops: [[4, '', 'z'.repeat(n)]] }) + '\n';
  const paste = line(4 * 1024 * 1024 - line(0).length); await new Promise(r => a.sock.write(paste.slice(0, -1), r));
  await during('paste.txt', '!', () => a.sock.write(paste.slice(-1)));
  assert.equal((await a.next(m => m.seq === 1 && ['ack', 'error'].includes(m.t))).t, 'ack');
  assert.match((await shown(id)).text!, /^!one\nz+$/);
  a.close();
});
test('after a hard stop every buffer is as it was', async () => {
  const c = await client(), ids: string[] = [];
  // An agent appends to a note while Scheme is at work in it.
  fs.writeFileSync(path.join(dir.dirs.notes, 'held.md'), 'one\n'); await c.open('held.md'); await c.call('notes-info');
  let appended: Promise<Msg>; await during('held.md', 'Scheme\\n', () => { appended = c.call('notes-append', [{ path: 'held.md', text: 'agent' }]); });
  assert.equal((await appended!).t, 'result');
  assert.equal((await shown('held.md')).text, 'Scheme\none\nagent\n'); ids.push('held.md');
  // Somebody types at the slow end of a save-as over the file.
  const as = file('as.txt', 'one\n'), w = await client('frame', { caps: { guardedEdit: true, saveAs: true } }), o = await c.open(as.id); ids.push(as.id);
  w.send({ t: 'open', rid: 'o', buf: as.id }); const opened = await w.next(m => m.rid === 'o' && m.t === 'opened');
  const plan = await w.request({ t: 'save-as', frame: 1, buf: as.id, file: as.p, name: as.p, incarnation: opened.incarnation, base: opened.ver, replace: true });
  next('slow-end'); const saved = w.request({ t: 'save-as', frame: 1, buf: as.id, permit: plan.value.permit, text: 'other\n' }); await waiting(); fs.rmSync(flag('waiting'));
  assert.equal((await c.edit(as.id, o.ver!, [[4, '', 'typed\n']])).t, 'ack'); assert.equal((await saved).value?.saved, true);
  assert.equal((await shown(as.id)).text, 'other\ntyped\n');
  // A file with a byte order mark is saved.
  const bom = file('bom.txt', '\uFEFFone\n'), v = await c.open(bom.id); ids.push(bom.id);
  await c.edit(bom.id, v.ver!, [[0, '', 'A']]); assert.equal((await save(c, bom.id)).value?.saved, true);
  const before = []; for (const id of ids) before.push(await shown(id));
  c.close(); w.close();
  await stopEdwind(child, 'SIGKILL'); child = await start();
  const now = []; for (const id of ids) now.push(await shown(id));
  assert.deepEqual(now, before);
});
