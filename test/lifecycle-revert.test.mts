import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { freshFrame } from './frame-runtime.mts';
import { checkedLocalFiles } from './checked-local-files.mts';
import { installVcPathIdentities } from './vc-test-helpers.mts';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

for (const mode of ['direct', 'gen'] as const) test(`checked lifecycle revert and resolved visit (${mode})`, async t => {
  const { Ed, L, EdHost, EdFileCodec } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'edwin-revert-')));
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } });
  L.call('global-auto-revert-mode', [0]);
  const files = checkedLocalFiles(root, EdFileCodec);
  EdHost.files = files;
  t.after(() => { frame.destroy(); rmSync(root, { force: true, recursive: true }); });
  const visit = (path: string) => { const b = L.call('find-file', [path]); Ed.setWindowBuffer(b); return b; };
  // Revert from the command loop, which owns the keys: a question asked from outside it is refused.
  const revert = () => new Promise<Awaited<ReturnType<typeof Ed.runCommand>>>((resolve, reject) =>
    Ed.deferCommand(async () => { try { resolve(await Ed.runCommand(L.intern('revert-buffer'))); } catch (e) { reject(e); } }));
  const prompt = async (path: string) => {
    const done = revert();
    for (let i = 0; i < 100 && !Ed.E.prompt?.includes('Discard edits'); i++) await sleep(5);
    assert.match(Ed.E.prompt ?? '', /Discard edits/);
    assert.ok(Ed.E.prompt.includes(path));
    return { done };
  };
  await t.test('refusal preserves text, marks, undo version and the accepted disk receipt', async () => {
    const path = join(root, 'decision.txt'); writeFileSync(path, 'old\n');
    const b = visit(path); Ed.insertText(b, 'mine'); b.marks = { a: 2 };
    const text = b.text, ver = b.ver, disk = b.disk, marks = b.marks;
    writeFileSync(path, 'first external version\n');
    const no = await prompt(path); Ed.feedKey('n', true); await no.done;
    assert.equal(b.text, text); assert.equal(b.modified, true); assert.equal(b.ver, ver); assert.equal(b.disk, disk); assert.equal(b.marks, marks);
    const stale = await prompt(path);
    // Same pathname and bytes, but a different file from the one in the question.
    renameSync(path, path + '.old');
    writeFileSync(path + '.new', 'first external version\n'); renameSync(path + '.new', path);
    Ed.feedKey('y', true); await stale.done;
    assert.equal(b.text, text); assert.equal(b.ver, ver); assert.equal(b.modified, true); assert.equal(b.disk, disk); assert.equal(b.marks, marks);
    assert.equal(readFileSync(path, 'utf8'), 'first external version\n');
    renameSync(path + '.old', path);
    L.call('set-buffer-modified-p', [false]);
    const forged = L.call('buffer-lifecycle-prepare', [b, L.intern('revert'), false]);
    assert.throws(() => L.call('buffer-lifecycle-commit!', [forged, L.intern('apply')]));
    assert.equal(b.text, text); assert.equal(b.ver, ver);
    const yes = await prompt(path); Ed.feedKey('y', true); await yes.done;
    assert.equal(b.modified, false); assert.equal(b.text, 'first external version\n');
  });
  await t.test('a file put under the name by another program is read, and undo brings the discarded text back', async () => {
    const path = join(root, 'replaced-before-revert.txt'); writeFileSync(path, 'saved');
    const b = visit(path); Ed.insertText(b, 'mine');
    const put = (text: string) => { writeFileSync(path + '.new', text); renameSync(path + '.new', path); };
    put('replacement');
    const stale = await prompt(path); put('once more'); Ed.feedKey('y', true); await stale.done;
    assert.equal(b.text, 'minesaved', 'not the file that was asked about'); assert.equal(b.modified, true);
    const { done } = await prompt(path); Ed.feedKey('y', true); await done;
    assert.equal(b.text, 'once more'); assert.equal(b.modified, false);
    Ed.undoStep(b); assert.equal(b.text, 'minesaved'); assert.equal(b.modified, true);
    Ed.redoStep(b); assert.equal(b.text, 'once more'); assert.equal(b.modified, false);
    Ed.undoStep(b); await L.call('save-buffer', []);
    if (Ed.E.prompt) assert.fail(Ed.E.prompt);
    assert.equal(readFileSync(path, 'utf8'), 'minesaved');
  });
  await t.test('a revert into another coding or a byte view leaves nothing to undo and says so', async () => {
    const path = join(root, 'coding.txt'); writeFileSync(path, 'caf\xe9 \u4e2d\n');
    const b = visit(path); Ed.insertText(b, 'mine ');
    writeFileSync(path, Buffer.from('caf\xe9\r\n', 'latin1'));
    const latin = await prompt(path); Ed.feedKey('y', true); await latin.done;
    assert.equal(b.text, 'caf\xe9\n'); assert.equal(b.fileFormat.encoding, 'latin-1');
    assert.match(Ed.E.echo ?? '', /reloaded; the undo history is gone/);
    assert.throws(() => Ed.undoStep(b), /oldest change/);
    Ed.insertText(b, 'x'); writeFileSync(path, Buffer.from('caf\xe9 au lait\n', 'latin1'));
    const lf = await prompt(path); Ed.feedKey('y', true); await lf.done;
    assert.equal(b.fileFormat.eol, 'lf'); assert.match(Ed.E.echo ?? '', /reloaded$/);
    Ed.undoStep(b); assert.equal(b.text, 'xcaf\xe9\n', 'line ends are only written, so they do not matter');
    const mixed = join(root, 'mixed.txt'); writeFileSync(mixed, 'a\r\nb\n');
    const m = visit(mixed); Ed.insertText(m, 'x'); writeFileSync(mixed, 'a\r\nb\r\n');
    const crlf = await prompt(mixed); Ed.feedKey('y', true); await crlf.done;
    assert.equal(m.text, 'a\nb\n'); assert.match(Ed.E.echo ?? '', /undo history is gone/);
    assert.throws(() => Ed.undoStep(m), /oldest change/, 'its CR LF would be written as CR CR LF');
    Ed.setWindowBuffer(b);
    writeFileSync(path, Buffer.from([0, 1, 2, 0]));
    const bytes = await prompt(path); Ed.feedKey('y', true); await bytes.done;
    assert.equal(b.fileFormat.binary, true); assert.equal(b.readOnly, true);
    assert.throws(() => Ed.undoStep(b), /oldest change/);
  });
  await t.test('symlinked parent swapped for a directory containing the same inode', async () => {
    const left = join(root, 'left'), right = join(root, 'right'), dir = join(root, 'alias');
    mkdirSync(left); mkdirSync(right); symlinkSync(left, dir);
    writeFileSync(join(left, 'note'), 'disk'); linkSync(join(left, 'note'), join(right, 'note'));
    const path = join(dir, 'note'), b = visit(path); Ed.insertText(b, 'local');
    const { done } = await prompt(path), text = b.text;
    symlinkSync(right, dir + '.new'); renameSync(dir + '.new', dir);
    Ed.feedKey('y', true); await done;
    assert.equal(b.text, text); assert.equal(b.modified, true); assert.equal(b.file, path);
    assert.equal(readFileSync(join(right, 'note'), 'utf8'), 'disk');
  });
  await t.test('a symlink cannot transfer consent to a replacement referent parent at the same spelling', async () => {
    const dir = join(root, 'target'), next = join(root, 'staged'), path = join(root, 'link');
    mkdirSync(dir); mkdirSync(next); writeFileSync(join(dir, 'body'), 'saved');
    linkSync(join(dir, 'body'), join(next, 'body')); symlinkSync(join(dir, 'body'), path);
    const b = visit(path); Ed.insertText(b, 'mine'); const ver = b.ver;
    const { done } = await prompt(path);
    renameSync(dir, dir + '.old'); renameSync(next, dir);
    Ed.feedKey('y', true); await done;
    assert.equal(b.ver, ver); assert.equal(b.modified, true); assert.equal(b.text, 'minesaved');
    assert.equal(readFileSync(path, 'utf8'), 'saved');
  });
  await t.test('the backend’s checked row opens an unopened file despite a colliding user label', async () => {
    const dir = join(root, 'rows'), name = 'report.txt', path = join(dir, name); mkdirSync(dir); writeFileSync(path, 'selected bytes');
    const host = EdHost.files = { ...files, readWithRevision: undefined, diskState: undefined, tree: { entry(p: string) {
      return { kind: p === dir ? 'dir' : 'file', size: 14, mode: 0o644, mtime: 1 };
    } } };
    installVcPathIdentities(host, Ed, L);
    const original = Ed.getBufferCreate(name); Ed.setWindowBuffer(original); Ed.insertText(original, 'private draft');
    const route = L.call('resolve-directory-route', [original, dir]);
    const s = L.call('view-stream-open', [original, [L.intern('directory'), route, L.intern('dired'), '']]);
    try {
      const [[[,, row]]] = await Ed.viewStreams.next(s, 1, 4);
      const receipt = await Ed.callWithEditorIO(L.intern('directory-entry-action!'), [s, row, L.intern('selection')]);
      const prepare = (arg: unknown) => L.call('buffer-lifecycle-prepare', [original, L.intern('visit'), arg]);
      assert.throws(() => prepare(path)); assert.throws(() => prepare(row));
      const stale = prepare(receipt);
      renameSync(path, path + '.old'); writeFileSync(path, 'replacement');
      await assert.rejects(async () => L.call('buffer-lifecycle-commit!', [stale, L.intern('apply')]));
      assert.equal(Ed.E.current, original); assert.equal(Ed.findLocalFile(path, true), null);
      // A fresh lookup issues authority for the replacement, not the obsolete row.
      const r = L.call('resolve-directory-route', [original, dir]);
      const current = L.call('view-stream-open', [original, [L.intern('directory'), r, L.intern('dired'), '', name, true]]);
      try {
        const [[[,, next]]] = await Ed.viewStreams.next(current, 1, 4);
        const selected = await Ed.callWithEditorIO(L.intern('directory-entry-action!'), [current, next, L.intern('selection')]);
        L.evalText('(define (generate-new-buffer-name name) "report.txt")');
        const visited = await L.call('buffer-lifecycle-commit!', [prepare(selected), L.intern('apply')]);
        assert.equal(visited.file, path); assert.equal(visited.text, 'replacement'); assert.notEqual(visited, original);
        assert.equal(Ed.E.sel.buffer, visited); assert.equal(Ed.getBuffer(name), original); assert.equal(original.text, 'private draft');
      } finally { Ed.viewStreams.release(current); }
    } finally { Ed.viewStreams.release(s); }
  });
});

test('edwind rechecks the approved disk receipt when a frame dispatches a revert', async t => {
  const { author, dir, note, stop } = await sharedFrames();
  t.after(stop);
  const id = 'shared-revert.txt', path = join(dir.dirs.notes, id); note(id, 'saved\n');
  const b = await author.sync.open(id); author.show(b);
  await author.key('X'); await until(() => !b.inflight, 'edit acknowledgement');
  const reviewed = Promise.withResolvers<() => void>();
  author.wire.outgoing = (m, send) => {
    if (m.t === 'review-revert' && m.permit) reviewed.resolve(send); else send();
  };
  const reverting = author.command('revert-buffer');
  await until(() => /Discard edits.*shared-revert/.test(author.Ed.E.prompt ?? ''), 'shared revert prompt');
  const answer = author.key('y'), publish = await reviewed.promise;
  writeFileSync(path + '.next', 'replacement\n'); renameSync(path + '.next', path);
  publish();
  await Promise.all([answer, reverting]);
  await until(() => /changed.*revert|revert target changed/.test(author.Ed.E.echo || ''), 'refused revert acknowledgement');
  assert.equal(b.text, 'Xsaved\n'); assert.equal(b.modified, true);
  assert.equal(readFileSync(path, 'utf8'), 'replacement\n');
});

test('a shared revert reads the file that another program put under the name', async t => {
  const { author, dir, note, stop } = await sharedFrames();
  t.after(stop);
  const id = 'shared-replaced.txt', path = join(dir.dirs.notes, id); note(id, 'saved\n');
  const b = await author.sync.open(id); author.show(b);
  await author.key('X'); await until(() => !b.inflight, 'edit acknowledgement');
  writeFileSync(path + '.next', 'replacement\n'); renameSync(path + '.next', path);
  const reverting = author.command('revert-buffer');
  await until(() => /Discard edits.*shared-replaced/.test(author.Ed.E.prompt ?? ''), 'shared revert prompt');
  await Promise.all([author.key('y'), reverting]);
  await until(() => b.text === 'replacement\n' && !b.modified, 'the text of the new file');
});

test('a shared revert is an undo step of the one who asked, and an edit by the disk for everyone else', async t => {
  const { author, peer, oracle, dir, note, stop } = await sharedFrames();
  t.after(stop);
  const id = 'shared-undo.txt', path = join(dir.dirs.notes, id); note(id, 'saved\n');
  const b = await author.sync.open(id), p = await peer.sync.open(id); author.show(b); peer.show(p, 5);
  await author.key('X'); await until(() => p.text === 'Xsaved\n', 'the author’s edit');
  p.pt = p.text.length - 1; await peer.key('Y'); await until(() => b.text === 'XsavedY\n', 'the peer’s edit');
  const revert = async (f: typeof author) => {
    const reverting = f.command('revert-buffer');
    await until(() => /Discard edits/.test(f.Ed.E.prompt ?? ''), 'the question');
    await Promise.all([f.key('y'), reverting]);
  };
  await revert(author);
  await until(() => b.text === 'saved\n' && p.text === 'saved\n' && !b.modified, 'the text of the file');
  await peer.command('undo');
  await until(() => /nothing left of that change/.test(peer.Ed.E.echo ?? ''), 'nothing of the peer’s is left');
  assert.equal(p.text, 'saved\n');
  await author.command('undo');
  await until(() => p.text === 'XsavedY\n', 'what the author discarded');
  assert.equal(b.text, 'XsavedY\n');
  await author.command('undo-redo'); await until(() => p.text === 'saved\n', 'the revert again');
  await author.command('undo'); await until(() => p.text === 'XsavedY\n', 'and back');
  await author.command('undo'); await until(() => p.text === 'savedY\n', 'the author’s own edit before it');
  const writers = (await oracle.request({ t: 'call', buf: id, cmd: 'list-writers', args: [] })).value;
  assert.ok(writers.every((w: { kind: string }) => w.kind !== 'disk'), JSON.stringify(writers));
  // Text read in another coding would be written in the wrong one.
  writeFileSync(path, Buffer.from('caf\xe9\n', 'latin1'));
  await until(() => b.meta?.diskChanged || b.text === 'caf\xe9\n', 'the file changed');
  await revert(author); await until(() => b.text === 'caf\xe9\n', 'the Latin-1 text');
  await author.command('undo'); await until(() => /No further undo information/.test(author.Ed.E.echo ?? ''), 'nothing to undo');
  assert.equal(b.text, 'caf\xe9\n');
});

test('a daemon Scheme close distinguishes an unchanged visit from its vanished backing file', async t => {
  const { oracle, dir, note, stop } = await sharedFrames();
  t.after(stop);
  const id = 'daemon-scheme-close.txt', path = join(dir.dirs.notes, id); note(id, 'saved\n');
  const opened = await oracle.open(id);
  assert.equal(opened.text, 'saved\n');
  const close = `(kill-buffer (car (filter (lambda (b) (equal? (buffer-file-name b) ${JSON.stringify(path)})) (buffer-list))))`;
  const unchanged = await oracle.form(close);
  assert.equal(unchanged.value, '#t', unchanged.error?.report);
  assert.equal((await oracle.open(id)).text, 'saved\n');
  unlinkSync(path);
  const vanished = await oracle.form(close);
  assert.match(vanished.error?.report ?? '', /changed backing file.*interactively/);
  assert.equal((await oracle.open(id)).text, 'saved\n');
});

test('a daemon close needs physical input and a fresh receipt from its own frame for each question', { timeout: 9000 }, async t => {
  const { author, oracle, dir, note, stop } = await sharedFrames();
  t.after(stop);
  const { Ed, sync, wire } = author;
  const id = 'daemon-reviewed-close.txt', path = join(dir.dirs.notes, id); note(id, 'saved\n');
  const b = await sync.open(id); author.show(b);
  await author.key('X'); await until(() => !b.inflight, 'edit acknowledgement');
  const replies: { m: Msg; send: () => void }[] = [];
  wire.outgoing = (m, send) => { if (m.t === 'answer' && !m.quit) replies.push({ m, send }); else send(); };
  const raw = (m: Msg) => {
    const intercept = wire.outgoing;
    try { wire.outgoing = undefined; sync.sock.send(JSON.stringify(m)); }
    finally { wire.outgoing = intercept; }
  };
  const close = () => sync.call({ form: '(kill-buffer (current-buffer) #t)', buf: b });
  let closing = close();
  await until(() => /discard.*unsaved changes/.test(Ed.E.prompt ?? ''), 'attached discard question');
  Ed.feedKey('y', false); // The same queue used by Scheme and replayed keys.
  await Ed.whenIdle();
  assert.ok((await closing).error);
  assert.equal(replies.length, 0);
  assert.equal((await oracle.open(id)).text, 'Xsaved\n');
  closing = close();
  await until(() => /discard.*unsaved changes/.test(Ed.E.prompt ?? ''), 'fresh attached discard question');

  unlinkSync(path);
  await author.key('y');
  await until(() => replies.length === 1, 'first physical answer');
  const first = replies[0];
  raw({ ...first.m, value: true });
  raw({ ...first.m, frame: first.m.frame + 1 });
  assert.ok(!(await sync.call({ form: '#t' })).error);
  assert.equal((await oracle.open(id)).text, 'Xsaved\n');
  first.send();
  await until(() => /backing file|is now missing/i.test(Ed.E.prompt ?? ''), 'fresh question about the missing file');
  await author.key('y');
  await until(() => replies.length === 2, 'second physical answer');
  raw(first.m);
  assert.ok(!(await sync.call({ form: '#t' })).error);
  assert.equal((await oracle.open(id)).text, 'Xsaved\n', 'replaying the first answer did not authorize the changed file');
  replies[1].send();
  assert.equal((await closing).value, '#t');
  await until(() => !Ed.bufferLive(b), 'approved close');
});

test('a daemon lifecycle question cannot be answered after the issuing window changes', { timeout: 9000 }, async t => {
  const { author, oracle, note, stop } = await sharedFrames();
  t.after(stop);
  const { Ed, sync } = author, id = 'daemon-close-changed-window.txt'; note(id, 'saved\n');
  const b = await sync.open(id); author.show(b);
  await author.key('X'); await until(() => !b.inflight, 'edit acknowledgement');
  const closing = sync.call({ form: '(kill-buffer (current-buffer) #t)', buf: b });
  await until(() => /discard.*unsaved changes/.test(Ed.E.prompt ?? ''), 'attached discard question');
  const other = Ed.getBufferCreate('replacement window buffer'); Ed.setWindowBuffer(other);
  await author.key('y');
  assert.ok((await closing).error);
  assert.equal(Ed.E.sel.buffer, other);
  assert.ok(Ed.bufferLive(b)); assert.equal((await oracle.open(id)).text, 'Xsaved\n');
});
