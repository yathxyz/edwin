// What a user is told and keeps when the disk is full or slow at a bad moment: a refused journal line, a connection that
// breaks during it, a buffer killed during a save or a revert. A preload makes one call of edwind fail or wait once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeDir, startEdwind, stopEdwind, EditClient, transport } from './edit-client.mts';
import type { EdwindChild, Msg, TestDir } from './edit-client.mts';
import { createHost, loadEdwin, memoryStorage } from './headless.mts';

let dir: TestDir, child: EdwindChild;
/* The next matching call acts: a journal line refused, at once or after a wait; the line that records what a save
   wrote refused; a save's checkpoint or a compacted journal held until release(). */
type Act = 'refuse-line' | 'refuse-line-late' | 'refuse-receipt' | 'hold-checkpoint' | 'hold-compaction';
const flag = (name: string) => path.join(dir.root, 'flags', name);
const next = (act: Act) => fs.writeFileSync(flag(act), '');
const release = () => { fs.rmSync(flag('waiting')); fs.writeFileSync(flag('go'), ''); };
async function until(what: string, ok: () => unknown) {
  for (const end = Date.now() + 10000; !ok(); await new Promise(r => setTimeout(r, 5))) assert.ok(Date.now() < end, what);
}
const waiting = () => until('edwind never came to the held call', () => fs.existsSync(flag('waiting')));
before(async () => {
  dir = makeDir(); fs.mkdirSync(path.join(dir.root, 'flags'));
  const preload = path.join(dir.root, 'disk.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    const at = name => ${JSON.stringify(path.join(dir.root, 'flags'))} + '/' + name;
    const take = name => { try { fs.unlinkSync(at(name)); return true; } catch { return false; } };
    const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device, fdatasync'), { code: 'ENOSPC' }); };
    const held = async () => { fs.writeFileSync(at('waiting'), ''); while (!take('go')) await new Promise(r => setTimeout(r, 5)); };
    const { fdatasyncSync, writeSync } = fs, { open, writeFile } = fs.promises;
    let receipt = false;
    fs.writeSync = (fd, data, ...rest) => {
      if (Buffer.isBuffer(data) && data.includes('{"t":"file-format"') && take('refuse-receipt')) receipt = true;
      return writeSync(fd, data, ...rest);
    };
    fs.fdatasyncSync = fd => {
      if (receipt) { receipt = false; full(); }
      if (take('refuse-line')) full();
      if (take('refuse-line-late')) { fs.writeFileSync(at('waiting'), ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); full(); }
      return fdatasyncSync(fd);
    };
    fs.promises.open = async (name, ...rest) => {
      const h = await open(name, ...rest);
      if (String(name).endsWith('.saved.next') && take('hold-checkpoint')) { const sync = h.sync.bind(h); h.sync = async () => { await held(); await sync(); }; }
      return h;
    };
    fs.promises.writeFile = async (name, ...rest) => {
      if (String(name).endsWith('.snap.compact') && take('hold-compaction')) await held();
      return writeFile(name, ...rest);
    };
  `);
  child = await startEdwind(dir, { env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } });
});
after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });

const client = async () => { const c = new EditClient(dir.cfg.socket); await c.connect(); assert.equal((await c.hello()).t, 'welcome'); return c; };
const file = (name: string, text: string) => { const p = path.join(dir.dirs.home, name); fs.writeFileSync(p, text); return { p, id: '~/' + name }; };
const save = (c: EditClient, id: string) => c.request({ t: 'save', buf: id });
/* What a client that opens the buffer now is shown. */
async function shown(id: string) { const c = await client(), o = await c.open(id); c.close(); return { text: o.text, ver: o.ver!, readOnly: o.meta!.readOnly }; }

test('a letter refused while the connection breaks is set aside, and what is typed later arrives', async t => {
  const { id } = file('cut.txt', 'one\n');
  let socket: { close(): void };
  const Ed = loadEdwin(createHost({ storage: memoryStorage(), workers: false })), connect = transport(dir.cfg.socket);
  await Ed.bootServed({ transport: () => socket = connect(), device: 'frame' });
  t.after(() => Ed.sync.shutdown());
  const b = await Ed.sync.open(id); Ed.setWindowBuffer(b); Ed.E.current = b;
  const type = async (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true); await Ed.whenIdle(); };
  const answered = () => until('an edit was never answered', () => Ed.sync.state === 'online' && !b.sync.opening && !b.inflight && !b.queue.length);
  next('refuse-line-late'); await type('i', 'A'); await waiting(); fs.rmSync(flag('waiting'));
  socket!.close(); await until('the frame saw no break', () => Ed.sync.state !== 'online'); await answered();
  assert.equal(b.text, 'one\n');
  assert.deepEqual(Ed.E.buffers.filter((x: { name: string }) => x.name.includes('~offline-')).map((x: { text: string }) => x.text), ['Aone\n']);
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
  assert.equal(now.text, 'o\0ne\n'); assert.doesNotMatch(String(now.readOnly), /Binary/);
  assert.equal((await save(c, nul.id)).value?.saved, true); // there is room again
  assert.equal((await c.edit(nul.id, now.ver, [[0, '', 'A']])).t, 'ack');
  // A binary file takes the place of a text.
  const bin = file('bin.txt', 'one\n'); await c.open(bin.id);
  next('refuse-line'); fs.writeFileSync(bin.p + '.new', Buffer.from([1, 0, 2, 0, 255])); fs.renameSync(bin.p + '.new', bin.p);
  await c.next(m => m.t === 'meta' && m.buf === bin.id && m.readOnly !== undefined);
  assert.match(String((await shown(bin.id)).readOnly), /ENOSPC/);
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
const group = process.getgroups?.().find(g => g !== process.getegid!());
test('a save keeps the group of a file in a shared folder', { skip: group === undefined && 'the user has one group' }, async () => {
  const { p, id } = file('shared.txt', 'one\n');
  fs.chownSync(p, -1, group!);
  const c = await client(), o = await c.open(id); await c.edit(id, o.ver!, [[0, '', 'A']]);
  assert.equal((await save(c, id)).value?.saved, true);
  assert.deepEqual([fs.readFileSync(p, 'utf8'), fs.statSync(p).gid], ['Aone\n', group]);
  c.close();
});
