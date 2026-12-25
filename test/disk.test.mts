// Disk changes (spec §16.1 edit-disk, R8.12–R8.15): external writes revert an unmodified buffer as one batch by
// disk, merge three ways into a modified one, mark a conflict or a deletion, keep CRLF across a round trip, and
// edwind's own saves never count as external changes. Files live under the test home (not notesDir), so the
// 2 s autosave does not interfere; the watcher reacts to fs.watch events, the sweep is 10 s.
// Renames through edwind (rename-file, R4.49, R6.1, R8.1, §7 moved) are here too: the buffers follow the file,
// clients get moved, the journal and the moved records survive a restart, and the watcher sees no deletion.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readText, sha256 } from '../server/files.mts';
import { readJournal } from '../server/journal.mts';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { Msg, TestDir, EdwindChild } from './edit-client.mts';
import type { EditOp } from './ot-sim.mts';


let dir: TestDir, child: EdwindChild;
before(async () => {
  dir = makeDir();
  const preload = path.join(dir.root, 'disk-stages.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    import path from 'node:path';
    import { Watcher } from ${JSON.stringify(new URL('../server/watch.mts', import.meta.url).href)};
    const check = Watcher.prototype.check;
    Watcher.prototype.check = function (sb) {
      const id = sb.id;
      let stat;
      if (id === '~/own.md' || id === '~/mv-b.md') stat = fs.statSync(sb.file);
      check.call(this, sb);
      if (stat) void sb.drainFileOps().then(() => {
        for (const c of sb.clients) c.send({ t: 'msg', level: 'info', text: 'checked ' + id + ' ' + stat.ino });
      });
    };
    const rename = fs.renameSync;
    fs.renameSync = function (from, to) {
      if (path.basename(to) === 'atomic.md') {
        const stage = { old: fs.readFileSync(to, 'utf8'), stagedBytes: fs.statSync(from).size };
        fs.writeSync(2, 'atomic stage ' + JSON.stringify(stage) + '\\n');
      }
      // Place an external replacement immediately before the actual rename, before
      // the watcher can consume the source event in a separate event-loop turn.
      if (path.basename(from) === 'ext-a.md' && path.basename(to) === 'ext-b.md') {
        const tmp = from + '.ext'; fs.writeFileSync(tmp, 'two\\n'); rename(tmp, from);
      }
      return rename(from, to);
    };
  `);
  child = await startEdwind(dir, { env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } });
});
after(async () => { await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });

const client = async () => { const c = new EditClient(dir.cfg.socket); await c.connect(); assert.equal((await c.hello()).t, 'welcome'); return c; };
/* A file under the test home: {p: its path, id: its canonical buffer id (R6.1), which every message carries}. */
const file = (name: string, text: string) => { const p = path.join(dir.dirs.home, name); fs.writeFileSync(p, text); return { p, id: '~/' + name }; };
const checked = (c: EditClient, id: string, file: string) => {
  const text = `checked ${id} ${fs.statSync(file).ino}`;
  return c.next(m => m.t === 'msg' && m.text === text);
};
async function atomicStage() {
  const result = () => child.logs.match(/^atomic stage (.+)$/m)?.[1];
  const deadline = Date.now() + 5000;
  for (;;) {
    const stage = result();
    if (stage) return JSON.parse(stage);
    assert.ok(Date.now() < deadline, 'the save never reached the atomic replacement');
    await new Promise(r => setTimeout(r, 10));
  }
}
/* Write FILE from outside edwind: a different inode and mtime, as an editor or git would. */
const externalWrite = (p: string, text: string) => { const tmp = p + '.ext'; fs.writeFileSync(tmp, text); fs.renameSync(tmp, p); };

test('R8.12 an external write to an unmodified buffer reverts it in place as one batch by disk', async () => {
  const { p, id } = file('r.md', 'one\ntwo\nthree\n');
  const a = await client(), b = await client();
  const o = await a.open(id); await b.open(id);
  assert.equal(o.text, 'one\ntwo\nthree\n');
  externalWrite(p, 'one\n2\nthree\nfour\n');
  const ed = await a.next(m => m.t === 'edits' && m.buf === id);
  assert.deepEqual(ed.by, { kind: 'disk' });
  assert.equal(ed.ver, 1);
  const ed2 = await b.next(m => m.t === 'edits' && m.buf === id);
  assert.deepEqual(ed2.ops, ed.ops);
  // A line-then-character diff: the untouched lines are not rewritten.
  const touched = ed.ops.reduce((n: number, [, del, ins]: EditOp) => n + del.length + ins.length, 0);
  assert.ok(touched <= 12, `small ops: ${JSON.stringify(ed.ops)}`);
  const now = await a.open(id);
  assert.equal(now.text, 'one\n2\nthree\nfour\n'); assert.equal(now.meta!.modified, false); assert.equal(now.meta!.diskChanged, null);
  a.close(); b.close();
});

test('R8.13 an external write to a modified buffer merges three ways when the hunks do not overlap', async () => {
  const { p, id } = file('m.md', 'a\nb\nc\nd\ne\nf\ng\nh\n');
  const a = await client();
  await a.open(id);
  await a.edit(id, 0, [[0, 'a', 'A']]);
  externalWrite(p, 'a\nb\nc\nd\ne\nf\ng\nH\n');
  const ed = await a.next(m => m.t === 'edits' && m.buf === id);
  assert.deepEqual(ed.by, { kind: 'disk' });
  const now = await a.open(id);
  assert.equal(now.text, 'A\nb\nc\nd\ne\nf\ng\nH\n');
  assert.equal(now.meta!.modified, true, 'ours is still unsaved');
  assert.equal(now.meta!.diskChanged, null);
  // Saving writes the merged text and the next merge base is that.
  assert.equal((await a.request({ t: 'save', buf: id })).value.saved, true);
  assert.equal(fs.readFileSync(p, 'utf8'), 'A\nb\nc\nd\ne\nf\ng\nH\n');
  a.close();
});

test('R8.13 overlapping hunks are not merged: diskChanged = conflict; revert takes the disk text', async () => {
  const { p, id } = file('c.md', 'x\ny\nz\n');
  const a = await client();
  await a.open(id);
  await a.edit(id, 0, [[2, 'y', 'ours']]);
  externalWrite(p, 'x\ntheirs\nz\n');
  const meta = await a.next(m => m.t === 'meta' && m.buf === id && m.diskChanged === 'conflict');
  assert.equal(meta.modified, true);
  assert.equal((await a.open(id)).text, 'x\nours\nz\n', 'the buffer keeps ours');
  const rv = await a.request({ t: 'revert', buf: id });
  assert.equal(rv.t, 'result');
  const now = await a.open(id);
  assert.equal(now.text, 'x\ntheirs\nz\n'); assert.equal(now.meta!.diskChanged, null); assert.equal(now.meta!.modified, false);
  a.close();
});

test('R8.14 a deleted file keeps its buffer; only a reviewed recreation writes it', async t => {
  const { p, id } = file('d.md', 'keep\n');
  const a = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(() => a.close()); await a.connect(); await a.hello({ caps: { reviewedSave: true } });
  await a.open(id);
  fs.unlinkSync(p);
  const meta = await a.next(m => m.t === 'meta' && m.buf === id && m.diskChanged === 'deleted');
  assert.equal(meta.diskChanged, 'deleted');
  assert.equal((await a.open(id)).text, 'keep\n');
  assert.match((await a.request({ t: 'save', buf: id })).msg, /deleted.*revert.*diff.*overwrite/i);
  assert.equal(fs.existsSync(p), false);
  const review = { t: 'review-save', frame: 1, buf: id, base: 0 };
  const { permit, deleted } = (await a.request(review)).value;
  assert.equal(deleted, true);
  const approval = { ...review, permit, action: 'overwrite' };
  assert.equal((await a.request({ ...approval, frame: 2 })).t, 'error');
  const other = file('other-deleted.md', 'other\n');
  await a.open(other.id); fs.unlinkSync(other.p);
  await a.next(m => m.t === 'meta' && m.buf === other.id && m.diskChanged === 'deleted');
  assert.equal((await a.request({ ...approval, buf: other.id })).t, 'error');
  assert.equal(fs.existsSync(other.p), false);
  a.send({ t: 'close', buf: id }); await a.open(id);
  assert.equal((await a.request(approval)).t, 'error', 'closing the subscription invalidates its approvals');
  assert.equal(fs.existsSync(p), false);
  const fresh = (await a.request(review)).value.permit;
  assert.equal((await a.request({ ...approval, permit: fresh })).value.saved, true);
  assert.equal(fs.readFileSync(p, 'utf8'), 'keep\n');
  assert.equal(fs.statSync(p).mode & 0o777, 0o600, 'a new file is 0600 on Unix');
  // The watcher can clear 'deleted' as soon as the recreated file exists, while its save checkpoint
  // still makes the buffer modified. Both notifications can be queued before the save reply.
  await a.next(m => m.t === 'meta' && m.buf === id && m.diskChanged === null && m.modified === false);
});

test('R8.9 CRLF round trip: LF inside, eol crlf in meta, CRLF written back; the trailing newline policy follows the file', async () => {
  const { p, id } = file('crlf.txt', 'one\r\ntwo\r\n');
  const a = await client();
  const o = await a.open(id);
  assert.equal(o.text, 'one\ntwo\n'); assert.equal(o.meta!.eol, 'crlf');
  await a.edit(id, 0, [[4, '', 'and a half\n']]);
  await a.request({ t: 'save', buf: id });
  assert.equal(fs.readFileSync(p, 'utf8'), 'one\r\nand a half\r\ntwo\r\n');
  const { p: q, id: qid } = file('nonl.txt', 'no newline');
  const o2 = await a.open(qid); assert.equal(o2.text, 'no newline');
  await a.edit(qid, 0, [[0, '', 'still ']]);
  await a.request({ t: 'save', buf: qid });
  assert.equal(fs.readFileSync(q, 'utf8'), 'still no newline');
  a.close();
});

test('daemon opens and saves untouched UTF-8, BOM, Latin-1, UTF-16 and mixed EOL bytes exactly', async t => {
  const fixtures = [
    ['utf8', Buffer.from('café\n☺'), 'café\n☺', 'utf-8', false, 'lf'],
    ['utf8-bom', Buffer.from('\ufeff\ufeffcafé'), '\ufeffcafé', 'utf-8', true, 'lf'],
    ['empty-bom', Buffer.from('\ufeff'), '', 'utf-8', true, 'lf'],
    ['latin-1', Buffer.from('café\r\nélan', 'latin1'), 'café\nélan', 'latin-1', false, 'crlf'],
    ['utf16le', Buffer.from('\ufeffcafé\r\n🐈\r\n', 'utf16le'), 'café\n🐈\n', 'utf-16le', true, 'crlf'],
    ['utf16be', Buffer.from('\ufeffcafé\r\n🐈', 'utf16le').swap16(), 'café\n🐈', 'utf-16be', true, 'crlf'],
    ['mixed', Buffer.from('first\r\nsecond\nthird\r\n'), 'first\r\nsecond\nthird\r\n', 'utf-8', false, 'lf'],
  ] as const;
  const a = await client(), b = await client();
  t.after(() => { a.close(); b.close(); });
  for (const [name, bytes, text, encoding, bom, eol] of fixtures) {
    const { p, id } = file(`coding-${name}.txt`, '');
    fs.writeFileSync(p, bytes);
    for (const c of [a, b]) {
      const o = await c.open(id);
      assert.equal(o.text, text, name);
      assert.deepEqual(o.meta?.fileFormat, { encoding, bom, eol, binary: false }, name);
      assert.equal(o.meta?.readOnly, false, name);
    }
    assert.equal((await a.request({ t: 'save', buf: id })).value?.saved, true, name);
    assert.deepEqual(fs.readFileSync(p), bytes, name);
  }
});

test('legacy mixed LF/CRLF journals keep clean bytes and dirty edits across migration and restart', async t => {
  const d = makeDir(), buffers = path.join(d.dirs.state, 'buffers');
  fs.mkdirSync(buffers);
  const mixed = 'café 🐈\r\nsecond line\nthird\r\n', legacy = mixed.replace(/\r\n/g, '\n');
  const dirtyOps: EditOp[] = [[0, 'café', 'recafé'], [legacy.indexOf('third') + 2, 'third', 'III']];
  const conflictOps: EditOp[] = [[0, 'same\n', '']];
  const fixtures = [
    { name: 'clean', ops: [], raw: '\ufeff' + mixed, text: mixed },
    { name: 'dirty', ops: dirtyOps, raw: mixed, text: 'recafé 🐈\r\nsecond line\nIII\r\n' },
    // A text diff cannot tell which copy was deleted. The journal proves it was the CRLF line.
    { name: 'conflict', ops: conflictOps, raw: 'same\r\nsame\n', before: 'same\nsame\n', text: 'same\n' },
  ].map(({ name, ops, raw, before = legacy, text }, i) => {
    const jid = (i + 1).toString(16).padStart(24, '0'), id = `~/${name}.txt`, file = path.join(d.dirs.home, `${name}.txt`);
    const record = (ext: string) => path.join(buffers, jid + ext);
    fs.writeFileSync(file, raw);
    const entry = { jid, id, name, file, mode: 'text', ver: Number(!!ops.length), modified: !!ops.length, lastOpen: Date.now() };
    const header = { t: 'hdr', format: 1, jid, id, name, file, mode: 'text', base: { ver: 0, sha256: sha256(before) } };
    const batch = { t: 'b', ver: 1, cid: 'legacy-writer', seq: 1, by: { kind: 'frame', cid: 'legacy-writer' }, ops, at: Date.now() };
    fs.writeFileSync(record('.jsonl'), [header, ...(ops.length ? [batch] : [])].map(line => JSON.stringify(line) + '\n').join(''));
    if (ops.length) {
      fs.writeFileSync(record('.snap'), before);
      fs.writeFileSync(record('.saved'), before);
    } // The clean fixture must recover the hashed base from disk, not a saved artifact.
    return { ...entry, record, raw, text };
  });
  fs.writeFileSync(path.join(d.dirs.state, 'index.json'), JSON.stringify({ format: 1, buffers: fixtures.map(({ record, raw, text, ...entry }) => entry) }));
  let daemon: EdwindChild | undefined, c: EditClient | undefined;
  t.after(async () => { c?.close(); if (daemon) await stopEdwind(daemon, 'SIGKILL'); fs.rmSync(d.root, { recursive: true, force: true }); });
  async function attach() {
    daemon = await startEdwind(d);
    const client = c = new EditClient(d.cfg.socket);
    await client.connect(); assert.equal((await client.hello()).t, 'welcome');
    return client;
  }
  const [clean, dirty, conflict] = fixtures;
  const check = async (c: EditClient) => {
    for (const { id, name, text } of fixtures) {
      const opened = await c.open(id);
      assert.equal(opened.text, text, name);
      assert.equal(opened.meta?.modified, name !== 'clean', name);
      if (name === 'conflict') {
        assert.equal(opened.meta?.diskChanged, 'conflict');
        assert.match(opened.meta?.readOnly, /legacy mixed line endings/);
      } else {
        assert.equal(opened.meta?.readOnly, false, name);
        assert.deepEqual(opened.meta?.fileFormat, { encoding: 'utf-8', bom: name === 'clean', eol: 'lf', binary: false }, name);
      }
    }
    const replay = await c.open(dirty.id, { since: 0 });
    assert.equal(replay.text, null, 'the old version remains replayable');
    assert.deepEqual(replay.edits.map(m => m.ver), [1, 2]);
    assert.deepEqual(replay.edits[0].ops, dirtyOps, 'original acknowledged offsets were not rewritten');
    assert.equal(replay.edits[1].by.kind, 'disk');
    assert.equal((await c.request({ t: 'save', buf: conflict.id })).code, 'read_only');
    assert.deepEqual(fs.readFileSync(conflict.file), Buffer.from(conflict.raw));
  };
  const first = await attach();
  await check(first);
  assert.equal(fs.readFileSync(clean.record('.snap'), 'utf8'), legacy);
  assert.equal((await first.request({ t: 'save', buf: clean.id })).value?.saved, true);
  assert.deepEqual(fs.readFileSync(clean.file), Buffer.from(clean.raw), 'untouched save preserves mixed bytes and BOM');
  first.close(); await stopEdwind(daemon!);
  // Model interruption after the migrated batch reached disk, before the saved baseline was published.
  fs.renameSync(dirty.record('.saved'), dirty.record('.saved.mixed'));
  fs.writeFileSync(dirty.record('.saved'), legacy);
  const second = await attach();
  await check(second);
  assert.equal(fs.existsSync(dirty.record('.saved.mixed')), false);
  assert.equal(fs.readFileSync(dirty.record('.saved'), 'utf8'), mixed);
  assert.equal(readJournal(dirty.record('.jsonl')).header.base.sha256, sha256(legacy));
  assert.equal((await second.request({ t: 'save', buf: dirty.id })).value?.saved, true);
  assert.deepEqual(fs.readFileSync(dirty.file), Buffer.from(dirty.text));
});

test('a text read enforces its byte cap even when the file grows after fstat', t => {
  const p = path.join(dir.dirs.home, 'grows-while-reading.txt'), limit = 7;
  fs.writeFileSync(p, 'exactly');
  assert.equal(readText(p, { limit }).text, 'exactly');
  fs.writeFileSync(p, 'x');
  let observed: number | undefined, bytes = 0;
  t.mock.method(fs, 'readSync', new Proxy(fs.readSync, {
    apply(read, self, args) {
      const n = Reflect.apply(read, self, args);
      if (args[0] === observed) bytes += n;
      return n;
    },
  }));
  assert.throws(() => readText(p, { limit, check: fd => {
    observed = fd;
    fs.appendFileSync(p, 'a much longer file than expected');
  } }), { code: 'refused_path', message: /layout read limit/ });
  assert.equal(bytes, limit + 1, 'only one extra byte was needed to detect overflow');
});

test('a revert survives a restart as the step of the one who asked; an undo with nothing left says so', async t => {
  const d = makeDir(), p = path.join(d.dirs.home, 'revert-undo.txt'), id = '~/revert-undo.txt';
  fs.writeFileSync(p, 'saved\n');
  let daemon = await startEdwind(d);
  t.after(async () => { await stopEdwind(daemon); fs.rmSync(d.root, { recursive: true, force: true }); });
  const a = new EditClient(d.cfg.socket), b = new EditClient(d.cfg.socket);
  for (const c of [a, b]) { await c.connect(); await c.hello(); await c.open(id); t.after(() => c.close()); }
  await a.edit(id, 0, [[0, '', 'A ']], { g: 1 }); await b.edit(id, 1, [[0, '', 'B ']], { g: 1 });
  assert.equal((await a.request({ t: 'revert', buf: id })).value?.saved, true);
  const none = await b.call('undo', [], {}, id);
  assert.equal(none.msg, 'Undo (nothing left of that change)');
  assert.equal((await b.call('undo', [], {}, id)).msg, 'No further undo information');
  const { text, meta } = await b.open(id);
  assert.equal(text, 'saved\n'); assert.equal(meta!.modified, false);
  a.close(); await stopEdwind(daemon); daemon = await startEdwind(d);
  await a.connect(); assert.equal((await a.hello()).t, 'welcome');
  const again = await a.open(id);
  assert.equal(again.text, 'saved\n'); assert.equal(again.meta!.modified, false);
  assert.equal((await a.call('undo', [], {}, id)).msg, 'Undo');
  const back = await a.open(id);
  assert.equal(back.text, 'B A saved\n'); assert.equal(back.meta!.modified, true);
  assert.equal(fs.readFileSync(p, 'utf8'), 'saved\n');
});

test('a revert from mixed line ends to CR LF cannot be undone, as CR LF would be written as CR CR LF', async t => {
  const d = makeDir(), p = path.join(d.dirs.home, 'revert-mixed.txt'), id = '~/revert-mixed.txt';
  fs.writeFileSync(p, 'a\r\nb\n');
  const daemon = await startEdwind(d), a = new EditClient(d.cfg.socket);
  t.after(async () => { a.close(); await stopEdwind(daemon); fs.rmSync(d.root, { recursive: true, force: true }); });
  await a.connect(); await a.hello(); assert.equal((await a.open(id)).text, 'a\r\nb\n');
  await a.edit(id, 0, [[0, '', 'x']], { g: 1 });
  fs.writeFileSync(p, 'a\r\nb\r\n');
  assert.equal((await a.request({ t: 'revert', buf: id })).value?.saved, true);
  await a.call('undo', [], {}, id);
  assert.doesNotMatch((await a.open(id)).text!, /\r/);
});

test('explicit revert reinterprets bytes; pending save coding and text survive daemon restart', async t => {
  const d = makeDir(), p = path.join(d.dirs.home, 'restart-coding.txt'), id = '~/restart-coding.txt';
  const original = Buffer.from('café\r\n');
  fs.writeFileSync(p, original);
  let daemon = await startEdwind(d);
  const attach = async () => {
    const c = new EditClient(d.cfg.socket);
    await c.connect(); assert.equal((await c.hello()).caps.fileCoding, true);
    t.after(() => c.close());
    return c;
  };
  t.after(async () => { await stopEdwind(daemon); fs.rmSync(d.root, { recursive: true, force: true }); });
  const a = await attach(), b = await attach();
  assert.equal((await a.open(id)).text, 'café\n');
  await b.open(id);
  assert.equal((await a.request({ t: 'revert', buf: id, coding: 'latin-1' })).value?.saved, true);
  assert.equal((await a.open(id)).text, 'cafÃ©\n');
  assert.deepEqual(fs.readFileSync(p), original, 'revert only changes its interpretation');
  assert.equal((await a.request({ t: 'set-file-coding', buf: id, coding: 'utf-16be' })).t, 'result');
  const changed = await b.next(m => m.t === 'meta' && m.buf === id && m.fileFormat?.encoding === 'utf-16be');
  assert.equal(changed.modified, true);
  assert.deepEqual(fs.readFileSync(p), original, 'choosing save encoding does not write');
  a.close(); b.close(); await stopEdwind(daemon);
  daemon = await startEdwind(d);
  const c = await attach();
  const o = await c.open(id);
  assert.equal(o.text, 'cafÃ©\n');
  assert.equal(o.meta?.modified, true);
  assert.deepEqual(o.meta?.fileFormat, { encoding: 'utf-16be', bom: true, eol: 'crlf', binary: false });
  assert.equal((await c.request({ t: 'save', buf: id })).value?.saved, true);
  assert.deepEqual(fs.readFileSync(p), Buffer.from('\ufeffcafÃ©\r\n', 'utf16le').swap16());
  c.close(); await stopEdwind(daemon);
  daemon = await startEdwind(d);
  const restored = await (await attach()).open(id);
  assert.equal(restored.text, 'cafÃ©\n');
  assert.equal(restored.meta?.fileFormat.encoding, 'utf-16be');
  assert.equal(restored.meta?.modified, false);
});

test('a disk change with unchanged text still broadcasts the newly detected format', async t => {
  const { p, id } = file('format-only.md', 'café\n');
  const a = await client(); t.after(() => a.close());
  const o = await a.open(id);
  const replacement = `${p}.ext`;
  fs.writeFileSync(replacement, Buffer.from('\ufeffcafé\r\n', 'utf16le'));
  fs.renameSync(replacement, p);
  const m = await a.next(m => m.t === 'meta' && m.buf === id && m.fileFormat?.encoding === 'utf-16le');
  assert.equal(m.ver, o.ver);
  assert.deepEqual(m.fileFormat, { encoding: 'utf-16le', bom: true, eol: 'crlf', binary: false });
  assert.equal((await a.open(id, { since: o.ver! })).meta?.fileFormat.encoding, 'utf-16le');
});

test('R8.15 edwind\'s own saves never read back as disk changes; an identical external rewrite is ignored too', async () => {
  const { p, id } = file('own.md', 'mine\n');
  const a = await client();
  await a.open(id);
  await a.edit(id, 0, [[0, '', 'all ']]);
  assert.equal((await a.request({ t: 'save', buf: id })).value.saved, true);
  await checked(a, id, p);
  // An external rewrite with the same content: a new inode and mtime, the same hash.
  externalWrite(p, 'all mine\n');
  await checked(a, id, p);
  assert.equal(a.queue.filter(m => m.t === 'edits').length, 0, 'no disk batch');
  assert.equal(a.queue.filter(m => m.t === 'meta' && m.diskChanged).length, 0);
  const now = await a.open(id); assert.equal(now.ver, 1); assert.equal(now.meta!.modified, false);
  a.close();
});

test('R8.7 a save replaces an existing file atomically and preserves Unix mode bits', async () => {
  const { p, id } = file('atomic.md', 'short\n');
  fs.chmodSync(p, 0o640);
  const a = await client();
  await a.open(id);
  const big = 'x'.repeat(3 * 1024 * 1024) + '\n';
  await a.edit(id, 0, [[0, '', big]]);
  try {
    assert.equal((await a.request({ t: 'save', buf: id })).value?.saved, true);
    // At replacement the visited path still holds the old bytes, with the full
    // new file staged alongside it. No sampling race with a concurrent reader.
    assert.deepEqual(await atomicStage(), { old: 'short\n', stagedBytes: Buffer.byteLength(big + 'short\n') });
    assert.equal(fs.readFileSync(p, 'utf8'), big + 'short\n');
    assert.equal(fs.statSync(p).mode & 0o777, 0o640);
  } finally { a.close(); }
});

test('R8.7 a reader holding the old target either sees the old file or blocks replacement without data loss', async () => {
  const { p, id } = file('held-open.md', 'before\n');
  const a = await client();
  try {
    await a.open(id);
    await a.edit(id, 0, [[0, 'before', 'after']]);
    const fd = fs.openSync(p, 'r');
    try {
      assert.equal((await a.request({ t: 'save', buf: id })).value?.saved, true);
      assert.equal(fs.readFileSync(p, 'utf8'), 'after\n');
      assert.equal(fs.readFileSync(fd, 'utf8'), 'before\n');
    } finally { fs.closeSync(fd); }
  } finally { a.close(); }
});

/* rename-file as POST /api/mv sends it: {src, dst}. */
const rename = (c: EditClient, src: string, dst: string) => c.call('rename-file', [{ src, dst }]);

test('R6.1 rename-file: the buffer takes the new id, attached clients get moved and keep editing, the watcher sees no deletion', async () => {
  const { p, id } = file('mv-a.md', 'alpha\n');
  const a = await client(), b = await client();
  const o = await a.open(id); await b.open(id);
  await a.edit(id, o.ver!, [[0, '', 'unsaved ']]);
  const dst = path.join(dir.dirs.home, 'mv-b.md');
  const r = await rename(b, p, dst);
  assert.equal(r.t, 'result', JSON.stringify(r));
  assert.deepEqual(r.value, { ok: true, src: p, dst, from: id, to: '~/mv-b.md' });
  for (const c of [a, b]) assert.deepEqual(await c.next(m => m.t === 'moved'), { t: 'moved', buf: id, to: '~/mv-b.md' });
  assert.equal(fs.existsSync(p), false); assert.equal(fs.readFileSync(dst, 'utf8'), 'alpha\n', 'the file moved, unsaved edits stay in the buffer');
  // An edit still addressed to the old id (sent before the client read moved) lands on the moved buffer.
  const ack = await a.edit(id, 1, [[0, '', '1 ']]);
  assert.equal(ack.t, 'ack'); assert.equal(ack.buf, '~/mv-b.md'); assert.equal(ack.ver, 2);
  // The watcher's check at the destination follows the rename (R8.15).
  await Promise.all([checked(a, '~/mv-b.md', dst), checked(b, '~/mv-b.md', dst)]);
  for (const c of [a, b]) {
    assert.equal(c.queue.filter(m => m.t === 'meta' && m.diskChanged).length, 0, 'no diskChanged meta');
    assert.equal(c.queue.filter(m => m.t === 'edits' && m.by && m.by.kind === 'disk').length, 0, 'no disk batch');
  }
  const now = await b.open('~/mv-b.md');
  assert.equal(now.text, '1 unsaved alpha\n'); assert.equal(now.ver, 2); assert.equal(now.meta!.file, dst);
  assert.equal(now.meta!.diskChanged, null);
  // A client opening the old id is sent on; a save writes the new path.
  const c = await client();
  assert.equal((await c.open(id)).moved, '~/mv-b.md');
  assert.equal((await c.request({ t: 'save', buf: '~/mv-b.md' })).code, 'no_buffer', 'a redirect is not a grant');
  assert.equal((await c.open('~/mv-b.md')).text, now.text);
  assert.equal((await c.request({ t: 'save', buf: '~/mv-b.md' })).value.saved, true);
  assert.equal(fs.readFileSync(dst, 'utf8'), '1 unsaved alpha\n'); assert.equal(fs.existsSync(p), false);
  // A new file at the old path is that file again, not the moved one.
  fs.writeFileSync(p, 'new alpha\n');
  assert.equal((await c.open(id)).text, 'new alpha\n');
  a.close(); b.close(); c.close();
});

test('R6.1 rename-file never replaces: an existing destination, or one a buffer visits, is refused; a directory destination takes the file inside', async () => {
  const { p } = file('nr-a.md', 'A\n');
  const { p: q } = file('nr-b.md', 'B\n');
  const a = await client();
  const r = await rename(a, p, q);
  assert.equal(r.t, 'error'); assert.equal(r.code, 'bad_request'); assert.equal(r.msg, 'destination exists');
  assert.equal(fs.readFileSync(p, 'utf8'), 'A\n'); assert.equal(fs.readFileSync(q, 'utf8'), 'B\n');
  // A buffer made for a file that is not on disk yet holds its name.
  assert.equal((await a.open('~/nr-new.md', { create: true })).error, null);
  const r2 = await rename(a, p, path.join(dir.dirs.home, 'nr-new.md'));
  assert.equal(r2.msg, 'destination exists'); assert.equal(fs.existsSync(path.join(dir.dirs.home, 'nr-new.md')), false);
  fs.mkdirSync(path.join(dir.dirs.home, 'nr-dir'));
  const r3 = await rename(a, '~/nr-a.md', '~/nr-dir');
  assert.equal(r3.value.dst, path.join(dir.dirs.home, 'nr-dir/nr-a.md')); assert.equal(r3.value.to, '~/nr-dir/nr-a.md');
  assert.equal(fs.readFileSync(path.join(dir.dirs.home, 'nr-dir/nr-a.md'), 'utf8'), 'A\n');
  const missing = await rename(a, '~/nr-missing.md', '~/nr-x.md');
  assert.equal(missing.t, 'error'); assert.match(missing.msg, /^ENOENT/);
  a.close();
});

test('R6.1 rename-file of a directory: buffers under it follow, ids of files not loaded are sent on, the notes index moves', async () => {
  const sub = path.join(dir.dirs.notes, 'proj');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'one.md'), '# One\n\n[[two]]\n');
  fs.writeFileSync(path.join(sub, 'two.md'), '# Two\n');
  const a = await client();
  const ids = async () => (await a.call('notes-nodes', [{ limit: 20000 }])).value.nodes.map((n: Msg) => n.id).filter((x: string) => /^(proj|archive)\/[^#]*$/.test(x)).sort();
  assert.equal((await a.call('notes-rebuild')).t, 'result');
  assert.deepEqual(await ids(), ['proj/one.md', 'proj/two.md']);
  await a.open('proj/one.md');
  const r = await rename(a, 'proj', 'archive');
  assert.deepEqual(r.value, { ok: true, src: sub, dst: path.join(dir.dirs.notes, 'archive'), from: 'proj', to: 'archive', dir: true });
  assert.deepEqual(await a.next(m => m.t === 'moved'), { t: 'moved', buf: 'proj/one.md', to: 'archive/one.md' });
  assert.equal((await a.open('archive/one.md')).text, '# One\n\n[[two]]\n');
  // two.md was never loaded: its old id is sent on by the directory's record.
  assert.equal((await a.open('proj/two.md')).moved, 'archive/two.md');
  const deadline = Date.now() + 10_000;
  for (;;) {
    const nodes = await ids();
    if (nodes.join() === 'archive/one.md,archive/two.md') break;
    assert.ok(Date.now() < deadline, `moved notes did not reach the index: ${nodes}`);
    await a.next(m => m.t === 'notes', Math.max(1, deadline - Date.now()));
  }
  a.close();
});

test('R6.1 a directory\'s moved record sends on only files that went with it: a new note under the old name is made there', async () => {
  const a = await client();
  fs.mkdirSync(path.join(dir.dirs.notes, 'daily'));
  fs.writeFileSync(path.join(dir.dirs.notes, 'daily', 'old.md'), 'old\n');
  assert.equal((await rename(a, 'daily', 'archive-daily')).value.dir, true);
  // A file that went with the directory is sent on.
  assert.equal((await a.open('daily/old.md')).moved, 'archive-daily/old.md');
  // A new note while the old directory is gone: made at the old path (the directory again), not in the moved one.
  const n1 = await a.open('daily/new1.md', { create: true });
  assert.equal(n1.moved, null); assert.equal(n1.error, null); assert.equal(n1.meta!.file, path.join(dir.dirs.notes, 'daily', 'new1.md'));
  assert.equal(fs.existsSync(path.join(dir.dirs.notes, 'archive-daily', 'new1.md')), false);
  // The directory is there again: nothing under it is sent on, not even a name the moved directory holds.
  const n2 = await a.open('daily/new2.md', { create: true });
  assert.equal(n2.moved, null); assert.equal(n2.meta!.file, path.join(dir.dirs.notes, 'daily', 'new2.md'));
  assert.equal((await a.open('daily/old.md', { create: true })).moved, null);
  // server-edit of a new path there neither returns at once nor goes to the moved directory.
  assert.deepEqual((await a.call('server-edit', ['daily/new3.md'], {})).value, { buf: 'daily/new3.md', exit: null });
  a.close();
});

test('R6.1 a write that lands just before a rename is not lost: the buffer still sees the file changed', async () => {
  const { id } = file('ext-a.md', 'one\n');
  const a = await client();
  await a.open(id);
  const r = await rename(a, id, '~/ext-b.md'); // the preload writes at the rename syscall boundary
  assert.equal(r.t, 'result', JSON.stringify(r));
  await a.next(m => m.t === 'moved');
  const ed = await a.next(m => m.t === 'edits' && m.buf === '~/ext-b.md', 3000);
  assert.deepEqual(ed.by, { kind: 'disk' });
  const now = await a.open('~/ext-b.md');
  assert.equal(now.text, 'two\n'); assert.equal(now.meta!.diskChanged, null);
  a.close();
});

test('R6.1 an old id after a rename: server-edit waits on the moved buffer; with a new file at the old path, visit-id and kill-buffer name that file', async () => {
  const { p, id } = file('se-a.md', 'alpha\n');
  const a = await client(), b = await client();
  const o = await a.open(id);
  await a.edit(id, o.ver!, [[0, '', 'UNSAVED ']]);
  assert.equal((await rename(a, id, '~/se-b.md')).t, 'result');
  // wb edit --wait with the old path waits for done on the buffer where the file is now.
  const rid = b.newRid();
  b.send({ t: 'call', rid, cmd: 'server-edit', args: [id], ctx: { wait: true } });
  assert.equal((await b.call('buffer-list')).t, 'result'); // dispatch after the waiting call on the same connection
  assert.equal(b.queue.some(m => m.rid === rid), false, 'server-edit --wait returned before done');
  assert.deepEqual((await a.call('server-edit-done', ['~/se-b.md'])).value, { buf: '~/se-b.md', exit: 0 });
  assert.deepEqual((await b.next(m => m.rid === rid)).value, { buf: '~/se-b.md', exit: 0 });
  assert.equal(fs.readFileSync(path.join(dir.dirs.home, 'se-b.md'), 'utf8'), 'UNSAVED alpha\n');
  a.seqs.set('~/se-b.md', a.seqs.get(id)!);   // the same buffer: its seqs go on
  const ag = await a.edit('~/se-b.md', 1, [[0, '', 'AGAIN ']]);
  assert.equal(ag.t, 'ack', JSON.stringify(ag));
  // A new file at the old path, not loaded: commands naming the old id are about it, not the moved buffer.
  fs.writeFileSync(p, 'new alpha\n');
  const c = await client();
  assert.deepEqual((await c.call('visit-id', [id])).value, { buf: id, readOnly: false });
  const k = await c.call('kill-buffer', [id]);
  assert.equal(k.t, 'error'); assert.equal(k.code, 'no_buffer');
  const still = await c.open('~/se-b.md');
  assert.equal(still.text, 'AGAIN UNSAVED alpha\n', 'the moved buffer and its unsaved edit stay');
  a.close(); b.close(); c.close();
});

test('R8.1 a rename survives a restart: the mv journal line gives the id and file, the moved record still sends old ids on', async () => {
  const d2 = makeDir();
  let e2 = await startEdwind(d2);
  try {
    const p = path.join(d2.dirs.home, 'rs-a.md');
    fs.writeFileSync(p, 'before\n');
    const c = new EditClient(d2.cfg.socket); await c.connect(); await c.hello();
    const o = await c.open('~/rs-a.md');
    await c.edit('~/rs-a.md', o.ver!, [[0, '', 'journaled ']]);
    assert.equal((await rename(c, '~/rs-a.md', '~/rs-b.md')).t, 'result');
    c.close();
    await stopEdwind(e2); e2 = await startEdwind(d2);
    const c2 = new EditClient(d2.cfg.socket); await c2.connect(); await c2.hello();
    const n = await c2.open('~/rs-b.md');
    assert.equal(n.error, null); assert.equal(n.text, 'journaled before\n', 'the unsaved edit replayed onto the moved buffer');
    assert.equal(n.meta!.file, path.join(d2.dirs.home, 'rs-b.md')); assert.equal(n.meta!.diskChanged, null);
    assert.equal((await c2.open('~/rs-a.md')).moved, '~/rs-b.md');
    assert.equal(fs.existsSync(p), false, 'the old path stays empty');
    c2.close();
  } finally { await stopEdwind(e2); fs.rmSync(d2.root, { recursive: true, force: true }); }
});

test('R8.1 a rename whose mv journal line failed (a full disk) still reloads the buffer on the moved file, not at the old path', async () => {
  const d2 = makeDir();
  let e2 = await startEdwind(d2);
  try {
    const p = path.join(d2.dirs.home, 'fd-a.md'), q = path.join(d2.dirs.home, 'fd-b.md');
    fs.writeFileSync(p, 'before\n');
    let c = new EditClient(d2.cfg.socket); await c.connect(); await c.hello();
    const o = await c.open('~/fd-a.md');
    await c.edit('~/fd-a.md', o.ver!, [[0, '', 'journaled ']]);
    c.close(); await stopEdwind(e2);
    e2 = await startEdwind(d2, { env: { EDWIND_FAULT: 'enospc-journal' } });
    c = new EditClient(d2.cfg.socket); await c.connect(); await c.hello();
    assert.equal((await rename(c, '~/fd-a.md', '~/fd-b.md')).t, 'result');
    c.close(); await stopEdwind(e2);
    e2 = await startEdwind(d2);
    c = new EditClient(d2.cfg.socket); await c.connect(); await c.hello();
    const n = await c.open('~/fd-b.md');
    assert.equal(n.error, null); assert.equal(n.text, 'journaled before\n', 'the unsaved edit is on the moved buffer');
    assert.equal(n.meta!.file, q); assert.equal(n.meta!.modified, true);
    assert.equal((await c.open('~/fd-a.md')).moved, '~/fd-b.md');
    assert.equal(fs.existsSync(p), false);
    assert.equal((await c.request({ t: 'save', buf: '~/fd-b.md' })).value.saved, true);
    assert.equal(fs.readFileSync(q, 'utf8'), 'journaled before\n'); assert.equal(fs.existsSync(p), false, 'no copy at the old path');
    c.close();
    // The mv line written at that reload holds on the next one.
    await stopEdwind(e2); e2 = await startEdwind(d2);
    c = new EditClient(d2.cfg.socket); await c.connect(); await c.hello();
    assert.equal((await c.open('~/fd-b.md')).meta!.file, q);
    c.close();
  } finally { await stopEdwind(e2); fs.rmSync(d2.root, { recursive: true, force: true }); }
});
