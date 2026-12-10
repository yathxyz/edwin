import assert from 'node:assert/strict';
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { alpha, body, bravo, bravos, pair, prefix, sharedFrames, suffix, until } from './excerpt-list-shared-fixture.mts';
import { EditClient, makeDir, startEdwind, stopEdwind, type Msg } from './edit-client.mts';

const original = prefix + body + suffix;
const encode = (text: string) => Buffer.from('\ufeff' + text.replaceAll('\n', '\r\n'), 'utf16le');
const supported = process.platform === 'linux';

for (const ssh of [false, true]) {
  test(`projection save waits for each owner (${ssh ? 'configured SSH route' : 'local socket'})`, { skip: !supported, timeout: 15000 }, async t => {
    const { author, oracle, dir, note, stop } = await sharedFrames({ ssh });
    t.after(stop);
    const initialB = bravos('bravo');
    note(bravo, initialB);
    const fileA = join(dir.dirs.notes, alpha), fileB = join(dir.dirs.notes, bravo);
    mkdirSync(dirname(fileA), { recursive: true });
    writeFileSync(fileA, encode(original));
    chmodSync(fileA, 0o640);
    const [a, b] = await Promise.all([author.sync.open(alpha), author.sync.open(bravo)]);
    const list = pair(author, a, b);
    author.show(list, list.text.indexOf(body) + 1);
    await author.key('X');
    list.pt = list.text.indexOf('bravo') + 1;
    await author.key('Y');
    assert.equal(a.sver, 1);
    assert.equal(b.sver, 1);
    await oracle.open(alpha); await oracle.open(bravo);
    assert.equal((await oracle.edit(alpha, 1, [[a.text.indexOf('Epilogue'), 'Epilogue', 'Hidden local A']])).t, 'ack');
    assert.equal((await oracle.edit(bravo, 1, [[b.text.lastIndexOf('after'), 'after', 'local']])).t, 'ack');
    await until(() => a.sver === 2 && b.sver === 2 && a.modified && b.modified, 'hidden changes in both source replicas');
    assert.doesNotMatch(list.text, /Hidden local A|Unrelated local/);
    assert.deepEqual(readFileSync(fileA), encode(original));
    assert.equal(readFileSync(fileB, 'utf8'), initialB);

    const badLocalIO = () => assert.fail('a shared save must use the source daemon, not client file operations');
    author.Ed.host.files = {
      cwd: dir.root, label: (name: string) => name,
      resolve: badLocalIO, truename: badLocalIO, sameFile: badLocalIO, diskState: badLocalIO, writeChecked: badLocalIO,
      read: badLocalIO, write: badLocalIO, exists: badLocalIO,
    };
    author.L.evalText(`(define save-hooks '())
      (define (track-projection-save) (set! save-hooks (cons (buffer-file-name) save-hooks)))
      (add-hook! 'after-save-hook track-projection-save)`);

    const transactions: Msg[] = [];
    const firstReceipt = Promise.withResolvers<() => void>();
    author.wire.outgoing = (msg, send) => {
      if (msg.t === 'projected-save' && msg.permit) transactions.push(msg);
      send();
    };
    author.wire.incoming = (msg, deliver) => {
      if (msg.t === 'result' && msg.rid === transactions[0]?.rid) firstReceipt.resolve(deliver);
      else deliver();
    };
    const saving = author.command('save-buffer');
    await until(() => /Save whole source file.*alpha\.md/.test(author.Ed.E.prompt ?? ''), 'first owner confirmation');
    assert.match(author.Ed.E.prompt, /including changes outside the excerpts/);
    assert.doesNotMatch(author.Ed.E.prompt, /bravo\.md/);
    assert.deepEqual(readFileSync(fileA), encode(original));
    void author.key('y');
    const release = await firstReceipt.promise;
    assert.deepEqual(readFileSync(fileA), encode(a.text), 'the owner saved the whole source before replying with coding and EOL intact');
    assert.equal(statSync(fileA).mode & 0o777, 0o640);
    assert.match(a.text, /Hidden local A/);
    assert.equal(readFileSync(fileB, 'utf8'), initialB);
    assert.doesNotMatch(author.Ed.E.prompt ?? '', /bravo\.md/, 'the next source must wait for the receipt');
    assert.deepEqual(Array.from(author.L.arr(author.L.evalText('save-hooks'))), [], 'after-save must wait for the receipt');
    release();
    await until(() => /Save whole source file.*bravo\.md/.test(author.Ed.E.prompt ?? ''), 'second owner confirmation');
    const external = initialB.replace('after', 'other'); // equal size, same bytes outside the conflicting hidden range
    const stamp = statSync(fileB);
    writeFileSync(fileB, external);
    utimesSync(fileB, stamp.atime, stamp.mtime);
    await author.key('y');
    await saving;
    assert.equal(author.Ed.E.current, list);
    assert.deepEqual(transactions.map(msg => msg.buf), [alpha, bravo], 'the duplicate occurrence adds no save');
    assert.deepEqual(Array.from(author.L.arr(author.L.evalText('save-hooks'))), [fileA]);
    assert.match(author.Ed.E.echo, /Saved: .*alpha\.md; Failed: .*bravo\.md.*(changed on disk|conflict)/);
    assert.equal(readFileSync(fileB, 'utf8'), external);
    assert.match(b.text, /Unrelated local/);
    assert.equal(a.modified, false);
    assert.equal(b.modified, true);

    // Saving a focused fence uses the same owner check, without saving the other dirty list source.
    author.wire.incoming = undefined;
    author.show(a, a.text.indexOf('aXbcdef') + 1);
    await author.command('markdown-edit-code-body');
    const fence = author.Ed.E.current;
    assert.equal(fence.text, 'aXbcdef');
    author.L.evalText('(evil-emacs-state)');
    fence.pt = 2;
    await author.key('Z');
    assert.notDeepEqual(readFileSync(fileA), encode(a.text));
    await author.command('save-buffer');
    assert.match(author.Ed.E.echo, /Wrote .*alpha\.md/);
    assert.equal(author.Ed.E.current, fence);
    assert.deepEqual(readFileSync(fileA), encode(a.text));
    assert.equal(readFileSync(fileB, 'utf8'), external);
  });
}

test('refuse pending edits, aliased files, new dangling symlinks, and read-only files at the daemon', { skip: !supported, timeout: 12000 }, async t => {
  const { author, oracle, dir, note, stop } = await sharedFrames();
  t.after(stop);

  const guarded = async (id: string, initial: string) => {
    note(id, initial);
    const b = await author.sync.open(id);
    const view = author.list(`View ${id}`, [b, 0, 4]);
    view.pt = 1;
    await author.key('X');
    assert.equal(b.sver, 1);
    return { b, view, file: join(dir.dirs.notes, id) };
  };
  const alias = await guarded('alias-source.txt', 'line\n');
  const other = join(dir.dirs.notes, 'second-entry.txt');
  linkSync(alias.file, other);
  await author.command('save-source-at-point');
  assert.match(author.Ed.E.echo, /Ambiguous writers.*hard.linked/i);
  assert.equal(readFileSync(other, 'utf8'), 'line\n');
  assert.equal(readFileSync(alias.file, 'utf8'), 'line\n');
  assert.ok(alias.b.modified);

  const readonly = await guarded('readonly-source.txt', 'line\n');
  chmodSync(readonly.file, 0o444);
  await author.command('save-source-at-point');
  assert.match(author.Ed.E.echo, /read-only on disk/);
  assert.equal(readFileSync(readonly.file, 'utf8'), 'line\n');
  assert.equal(statSync(readonly.file).mode & 0o777, 0o444);
  assert.ok(readonly.b.modified);

  const id = 'missing-source.txt';
  const file = join(dir.dirs.notes, id);
  const missing = await author.sync.open(id, { create: true });
  const empty = author.list('The new source', [missing, 0, 0]);
  empty.pt = 0;
  await author.key('X');
  assert.equal(missing.text, 'X');
  const saving = author.command('save-buffer');
  await until(() => /Save whole source file.*missing-source/.test(author.Ed.E.prompt ?? ''), 'confirmation for new file');
  const target = join(dir.dirs.notes, 'still-missing.txt');
  symlinkSync(target, file);
  await author.key('y');
  await saving;
  assert.match(author.Ed.E.echo, /link|path changed|refused/i);
  assert.equal(readlinkSync(file), target);
  assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
  assert.ok(missing.modified);

  const pending = await guarded('pending-source.txt', 'line\n');
  const line = Promise.withResolvers<() => void>();
  const ack = Promise.withResolvers<() => void>();
  author.wire.outgoing = (msg, send) => { if (msg.t === 'edit' && msg.buf === pending.b.id) line.resolve(send); else send(); };
  author.wire.incoming = (msg, deliver) => { if (msg.t === 'ack' && msg.buf === pending.b.id) ack.resolve(deliver); else deliver(); };
  author.show(pending.b, pending.b.text.length - 1);
  void author.key('!');
  const send = await line.promise;
  author.show(pending.view, 1);
  await author.command('save-source-at-point');
  assert.match(author.Ed.E.echo, /pending work/);
  assert.equal(readFileSync(pending.file, 'utf8'), 'line\n');
  send();
  (await ack.promise)();
  await until(() => !pending.b.inflight, 'direct source edit acknowledgement');
  assert.equal((await oracle.open(pending.b.id)).text, pending.b.text);
  await author.command('save-source-at-point');
  assert.match(author.Ed.E.echo, /Saved: .*pending-source\.txt; Failed: none/);
  assert.equal(readFileSync(pending.file, 'utf8'), pending.b.text);

  const stale = await guarded('stale-source.txt', 'line\n');
  const commit = Promise.withResolvers<() => void>();
  author.wire.outgoing = (msg, send) => {
    if (msg.t === 'projected-save' && msg.permit) commit.resolve(send);
    else send();
  };
  const approved = author.command('save-source-at-point');
  const write = await commit.promise;
  await oracle.open(stale.b.id);
  assert.equal((await oracle.edit(stale.b.id, 1, [[5, '', 'newer']])).t, 'ack');
  write();
  await approved;
  assert.match(author.Ed.E.echo, /source changed before saving/);
  assert.equal(readFileSync(stale.file, 'utf8'), 'line\n');
  assert.match(stale.b.text, /newer/);
  assert.ok(stale.b.modified);
});

test('a journaled projection edit still requires explicit save after reloading the daemon', { skip: !supported, timeout: 15000 }, async t => {
  const dir = makeDir(), id = 'protected-notes.txt', file = join(dir.dirs.notes, id);
  let child: Awaited<ReturnType<typeof startEdwind>> | undefined, client: EditClient | undefined;
  t.after(async () => {
    client?.close();
    if (child) await stopEdwind(child);
    rmSync(dir.root, { recursive: true, force: true });
  });
  writeFileSync(file, 'notes\n');
  const attach = async () => {
    child = await startEdwind(dir);
    const c = client = new EditClient(dir.cfg.socket, { kind: 'frame' });
    await c.connect();
    assert.equal((await c.hello({ caps: { guardedEdit: true } })).caps.guardedEdit, true);
    return c;
  };
  const first = await attach();
  const a = await first.open(id);
  const guarded = await first.request({ t: 'guarded-edit', buf: id, incarnation: a.meta?.incarnation,
    base: a.ver, ops: [[0, '', 'bounded ']], undo: { g: 'explicit-save-test' } });
  assert.equal(guarded.value?.ver, 1, JSON.stringify(guarded));
  first.close();
  await stopEdwind(child!);
  const second = await attach();
  const b = await second.open(id);
  assert.equal(b.text, 'bounded notes\n');
  assert.equal((await second.edit(id, b.ver!, [[b.text!.length - 1, '', ' and direct']])).t, 'ack');
  await sleep(2200);
  assert.equal(readFileSync(file, 'utf8'), 'notes\n', 'ordinary edits do not implicitly save older guarded changes');
  assert.equal((await second.request({ t: 'save', buf: id })).value?.saved, true);
  assert.equal(readFileSync(file, 'utf8'), 'bounded notes and direct\n');
  assert.equal((await second.edit(id, 2, [[0, '', 'more ']])).t, 'ack');
  await until(() => readFileSync(file, 'utf8') === 'more bounded notes and direct\n', 'ordinary autosave after the explicit save');
});
