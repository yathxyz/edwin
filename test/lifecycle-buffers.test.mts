import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkedLocalFiles } from './checked-local-files.mts';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { freshFrame } from './frame-runtime.mts';

for (const mode of ['direct', 'gen'] as const) test(`buffer close and rename (${mode})`, async t => {
  const { Ed, L, EdHost, EdFileCodec } = freshFrame(mode);
  const savedInit = EdHost.config('init.scm') + '\n; user configuration\n';
  Ed.Store.set('init.scm', savedInit);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const { E } = Ed, frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } });
  t.after(() => frame.destroy());
  const ev = (text: string) => { L.resetOps(); return L.evalText(text); };
  ev('(global-auto-revert-mode 0)');
  await t.test('boot installs store-backed configuration as an accepted visit, not just a clean label', async () => {
    const init = Ed.getBuffer('init.scm'); Ed.setWindowBuffer(init);
    assert.equal(init.text, savedInit); Ed.insertText(init, '; edited\n');
    await ev('(save-buffer)');
    assert.equal(Ed.Store.get('init.scm'), '; edited\n' + savedInit);
    assert.equal(ev('(kill-buffer)'), true);
    assert.equal(L.call('kill-buffer', [Ed.getBuffer('evil.scm')]), true);
  });
  const dirtyFile = (name: string) => {
    Ed.Store.set(name, 'original');
    const b = L.call('find-file', [name]); Ed.setWindowBuffer(b); Ed.insertText(b, 'edit'); return b;
  };
  const keys = async (...input: string[]) => { for (const key of input) Ed.feedKey(key, true); await Ed.whenIdle(); };
  const pick = async (name: string) => {
    await keys('<cmd:kill-buffer>');
    assert.match(E.mini?.prompt ?? '', /^Kill buffer/);
    await keys(...name, 'RET');
  };
  const closing = async (name: string) => {
    await keys('<cmd:kill-current-buffer>');
    assert.match(E.prompt ?? '', /discard its unsaved changes/i, E.echo);
    assert.ok(E.prompt.includes(name));
  };
  ev(`(define killed '()) (add-hook! 'kill-buffer-hook (lambda () (set! killed (cons (current-buffer) killed))))`);

  await t.test('renaming a label leaves the file and every competing buffer alone', () => {
    const file = 'label-not-path.txt', b = dirtyFile(file), other = Ed.getBufferCreate('already in use');
    assert.throws(() => ev('(rename-buffer "already in use")'), /in use/);
    assert.equal(b.name, file); assert.equal(Ed.getBuffer('already in use'), other);
    assert.equal(ev('(rename-buffer "private label")'), 'private label');
    assert.equal(E.current, b); assert.equal(b.file, file); assert.equal(b.modified, true);
    assert.equal(Ed.Store.get(file), 'original');
  });

  await t.test('closing a different picker target asks for that exact buffer without selecting it', async () => {
    const origin = E.current, target = Ed.getBufferCreate('other-pick.txt');
    await pick(target.name);
    assert.match(E.prompt ?? '', /Kill buffer “other-pick\.txt”/);
    await keys('y');
    assert.equal(Ed.getBuffer(target.name), null); assert.equal(E.current, origin);
  });

  await t.test('a confirmed close runs hooks in the target buffer but never writes its edits', async () => {
    const file = 'discard-me.txt', b = dirtyFile(file);
    await closing(file); await keys('n');
    assert.equal(Ed.getBuffer(file), b); assert.ok(b.modified);
    assert.equal(ev('(memq (current-buffer) killed)'), false);
    await closing(file); await keys('y');
    assert.equal(Ed.getBuffer(file), null); assert.equal(ev('(car killed)'), b); assert.equal(Ed.Store.get(file), 'original');
  });

  await t.test('deleting a store-backed file during the discard question requires a new answer', async () => {
    const file = 'vanishes-during-close.txt', b = dirtyFile(file);
    await closing(file);
    Ed.Store.del(file);
    await keys('y');
    assert.ok(Ed.bufferLive(b));
    assert.equal(b.text, 'editoriginal');
    assert.match(E.prompt ?? '', /vanishes-during-close\.txt.*(?:missing|no longer exists|disappeared|deleted)/i);
    await keys('n');
    assert.equal(Ed.getBuffer(file), b);
    assert.equal(b.modified, true);
  });

  await t.test('replacing a disk file during the discard question requires fresh consent', async t => {
    const root = mkdtempSync(join(tmpdir(), 'edwin-close-')), name = 'replaced-while-closing.txt', path = join(root, name);
    const prev = EdHost.files; EdHost.files = checkedLocalFiles(root, EdFileCodec);
    t.after(() => { EdHost.files = prev; rmSync(root, { force: true, recursive: true }); });
    writeFileSync(path, 'saved');
    const b = L.call('find-file', [path]); Ed.setWindowBuffer(b); Ed.insertText(b, 'mine');
    await closing(name);
    writeFileSync(path + '.new', 'different');
    renameSync(path + '.new', path);
    await keys('y');
    assert.ok(Ed.bufferLive(b));
    assert.equal(b.text, 'minesaved');
    assert.match(E.prompt ?? '', /replaced-while-closing\.txt.*(?:replaced|changed)/i);
    await keys('y');
    assert.ok(!Ed.bufferLive(b));
    assert.equal(readFileSync(path, 'utf8'), 'different');
  });

  await t.test('clearing the display flag cannot authorize discarding edits', async () => {
    const file = 'not-a-savepoint.txt', b = dirtyFile(file);
    ev('(set-buffer-modified-p #f)');
    assert.throws(() => ev('(kill-buffer)'), /unsaved changes/);
    await closing(file); await keys('n');
    assert.equal(Ed.getBuffer(file), b); assert.equal(b.text, 'editoriginal');
  });

  await t.test('a fresh yes cannot close a recreated buffer after the reviewed buffer died', async () => {
    const origin = E.current, file = 'removed-in-prompt.txt', target = dirtyFile(file);
    Ed.setWindowBuffer(origin); await pick(file);
    assert.match(E.prompt ?? '', /removed-in-prompt\.txt.*discard its unsaved changes/);
    // Independent backend retirement, not a second answer to the in-progress close.
    Ed.closeServerBuffer(target);
    const replacement = Ed.getBufferCreate(file); Ed.insertText(replacement, 'unrelated');
    await keys('y');
    assert.equal(Ed.getBuffer(file), replacement); assert.equal(E.sel.buffer, origin);
    assert.equal(replacement.text, 'unrelated'); assert.equal(ev('(car killed)'), target);
  });

  await t.test('a hook that edits the file it is closing prevents the discard', async () => {
    const file = 'adopted-by-kill-hook.txt', b = dirtyFile(file);
    ev(`(define (adopt-close) (remove-hook! 'kill-buffer-hook adopt-close) (insert "late edit"))
        (add-hook! 'kill-buffer-hook adopt-close)`);
    await closing(file); await keys('y');
    assert.equal(Ed.getBuffer(file), b); assert.match(b.text, /late edit/); assert.equal(Ed.Store.get(file), 'original');
  });

  await t.test('a typed unnamed draft needs a discard answer even with its modified flag cleared', async () => {
    const name = 'unnamed draft', b = Ed.getBufferCreate(name); Ed.setWindowBuffer(b);
    await keys('i', 'm', 'i', 'n', 'e', 'ESC');
    assert.equal(b.text, 'mine');
    assert.throws(() => ev('(kill-buffer)'), /unsaved changes/);
    ev('(set-buffer-modified-p #f)');
    assert.throws(() => ev('(kill-buffer)'), /unsaved changes/);
    await closing(name); await keys('n');
    assert.equal(Ed.getBuffer(name), b); assert.equal(b.text, 'mine');
    await closing(name); await keys('y');
    assert.equal(Ed.getBuffer(name), null);
  });

  await t.test('a first save needs no undo history; clearing history neither loses nor forges a savepoint', async () => {
    const empty = Ed.getBufferCreate('first save'); Ed.setWindowBuffer(empty);
    await ev('(write-file "blank.txt")');
    assert.equal(Ed.Store.get('blank.txt'), '');
    assert.equal(ev('(kill-buffer)'), true);

    const clean = L.call('find-file', ['blank.txt']); Ed.clearUndo(clean);
    assert.equal(L.call('kill-buffer', [clean]), true);
    const dirty = dirtyFile('clear-dirty.txt');
    ev('(set-buffer-modified-p #f)'); Ed.clearUndo(dirty);
    assert.throws(() => L.call('kill-buffer', [dirty]), /unsaved changes/);
    assert.equal(Ed.getBuffer(dirty.name), dirty);
  });

  await t.test('cancelling notmuch send retires only its owned review and returns to the unsent draft', async () => {
    ev(readFileSync(new URL('../modules/notmuch/1.0.0/notmuch.scm', import.meta.url), 'utf8'));
    ev(`(set-command-where! 'notmuch-compose-send 'frame)
        (set! notmuch-sendmail-command '("fixture-sendmail" "-t"))
        (define fixture-transports 0)
        (set! notmuch--process (lambda args (set! fixture-transports (+ fixture-transports 1))))`);
    const name = '*notmuch send confirmation*', prior = Ed.getBufferCreate(name);
    const draft = ev(`(notmuch--compose-open "author@example.org" '(("To" . "recipient@example.org")) #f #f)`);
    const text = draft.text;
    await keys('<cmd:notmuch-compose-send>');
    const review = E.sel.buffer;
    assert.match(E.mini?.prompt ?? '', /type yes to send/, E.echo);
    assert.ok(review !== prior); assert.match(review.text, /recipient@example\.org/);
    assert.match(review.text, /"fixture-sendmail" "-t"/);
    await keys('C-g');
    assert.equal(ev('fixture-transports'), 0); assert.equal(Ed.bufferLive(review), false);
    assert.ok(Ed.bufferLive(prior)); assert.ok(E.sel.buffer === draft); assert.equal(draft.text, text);
    assert.equal(ev("notmuch--compose-state"), L.intern('draft'));
    await keys('<cmd:notmuch-compose-send>'); await keys('y', 'e', 's', 'RET');
    assert.equal(ev('fixture-transports'), 1, E.echo); assert.equal(Ed.bufferLive(draft), false);
    assert.ok(Ed.bufferLive(prior));
  });
  await t.test('adopting a scoped review protects its edits even if Scheme declares it clean again', () => {
    const adopted = ev(`(call-with-temporary-buffer "*review*" "Generated" (lambda (b)
                         (with-current-buffer b
                           (set-buffer-read-only! #f) (insert "Personal ")
                           (set-buffer-modified-p #f) (set-buffer-read-only! #t))
                         b))`);
    assert.ok(Ed.bufferLive(adopted)); assert.equal(adopted.text, 'Personal Generated');
    assert.throws(() => L.call('kill-buffer', [adopted]), /unsaved changes/);
  });
  await t.test('a checked file rename refuses an occupied path and moves to a free path without taking its buffer label', async t => {
    const root = mkdtempSync(join(tmpdir(), 'edwin-lifecycle-rename-'));
    t.after(() => { delete EdHost.files; rmSync(root, { recursive: true, force: true }); });
    const files = checkedLocalFiles(root, EdFileCodec);
    const absent = (dst: string) => {
      const state = files.diskState(dst);
      if (state.kind !== 'missing') throw new Error('rename destination exists');
      return state.parent;
    };
    EdHost.files = { ...files, diskStateAsync: async (name: string) => files.diskState(name),
      renameDestination: absent, renameChecked(src: string, dst: string, disk: EdDiskFileRevision, destination: string) {
        assert.deepEqual(files.diskState(src), disk); assert.equal(absent(dst), destination);
        linkSync(src, dst); unlinkSync(src); return { revision: files.diskState(dst) };
      } };
    const src = join(root, 'source.txt'), occupied = join(root, 'existing.txt'), dst = join(root, 'free.txt');
    writeFileSync(src, 'source'); writeFileSync(occupied, 'leave me');
    const b = await L.call('find-file', ['source.txt']), other = Ed.getBufferCreate('free.txt');
    Ed.setWindowBuffer(b); Ed.insertText(b, 'unsaved');
    const move = (path: string) => L.call('rename-visited-file', [path]);
    await assert.rejects(async () => move(occupied), /destination exists/);
    if (process.platform !== 'win32') {
      const alias = join(root, 'alias'); symlinkSync(occupied, alias);
      await assert.rejects(async () => move(alias), /destination exists/);
    }
    assert.equal(b.file, src); assert.equal(readFileSync(occupied, 'utf8'), 'leave me');
    // From the command loop, which owns the keys: a question asked from outside it is refused.
    const moving = new Promise((resolve, reject) => Ed.deferCommand(async () => { try { resolve(await move(dst)); } catch (e) { reject(e); } }));
    for (let i = 0; i < 100 && !E.prompt?.includes('Move visited file'); i++) await sleep(5);
    assert.ok(E.prompt?.includes(src) && E.prompt.includes(dst));
    Ed.feedKey('y', true); await moving;
    assert.equal(b.file, dst); assert.equal(E.current, b);
    assert.equal(b.modified, true); assert.equal(b.text, 'unsavedsource'); assert.equal(readFileSync(dst, 'utf8'), 'source');
    assert.equal(Ed.getBuffer('free.txt'), other);
    assert.deepEqual(b.disk.revision, files.diskState(dst));
  });
});
