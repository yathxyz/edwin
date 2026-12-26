import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, files } = await excerptFixture({ checkedFiles: true });
const kind = (p: string) => { const s = statSync(p, { throwIfNoEntry: false }); return s && { kind: s.isDirectory() ? 'dir' : 'file' }; };
Ed.host.files.tree = { entry: kind, mkdir: (p: string) => mkdirSync(p, { recursive: true }) };
ev('(global-auto-revert-mode 0)');
function visit(file: string) {
  const b = L.call('find-file', [file]); Ed.setWindowBuffer(b); ev('(evil-emacs-state)');
  Ed.insertText(b, 'local '); return b;
}

test('a save confirmation does not cover new buffer bytes, including hook edits after the answer', async () => {
  for (const later of ['buffer', 'before-hook']) {
    const file = files.resolve(`review-${later}`); writeFileSync(file, 'original');
    const b = visit(file); writeFileSync(file, 'conflicting bytes');
    if (later === 'before-hook') ev('(setq-local before-save-hook (list (lambda () (insert "late "))))');
    await ed.keys('C-x C-s'); assert.match(E.prompt, /changed on disk/);
    if (later === 'buffer') Ed.insertText(b, 'late ');
    await ed.keys('y');
    assert.equal(readFileSync(file, 'utf8'), 'conflicting bytes');
    assert.equal(b.modified, true);
  }
});

test('ordinary headless saves compare permissions even when both modes are writable', () => {
  const file = files.resolve('permission-change');
  writeFileSync(file, 'original', { mode: 0o600 });
  const b = visit(file), plan = ev("(buffer-lifecycle-prepare (current-buffer) 'save #f)");
  chmodSync(file, 0o644);
  assert.throws(() => L.call('buffer-lifecycle-commit!', [plan, L.S.intern('apply')]), /changed on disk/);
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.equal(b.modified, true);
});

test('retargeting a symlink after the save question writes neither referent', async () => {
  const link = files.resolve('review-link'), a = files.resolve('first'), b = files.resolve('second');
  writeFileSync(a, 'original'); writeFileSync(b, 'conflicting bytes'); symlinkSync(a, link);
  const source = visit(link); writeFileSync(a, 'conflicting bytes');
  await ed.keys('C-x C-s'); assert.match(E.prompt, /review-link.*changed on disk/);
  unlinkSync(link); symlinkSync(b, link); await ed.keys('y');
  assert.equal(readFileSync(a, 'utf8'), 'conflicting bytes'); assert.equal(readFileSync(b, 'utf8'), 'conflicting bytes');
  assert.ok(source.modified);
});

test('a plan caller cannot forge consent or run before-save-hook by submitting a rejected decision', () => {
  const file = files.resolve('forged-decision'); writeFileSync(file, 'old');
  visit(file); writeFileSync(file, 'new');
  ev('(define lifecycle-save-hooks 0) (setq-local before-save-hook (list (lambda () (set! lifecycle-save-hooks (+ lifecycle-save-hooks 1)))))');
  const plan = ev("(buffer-lifecycle-prepare (current-buffer) 'save #f)");
  assert.throws(() => L.call('buffer-lifecycle-commit!', [plan, true]));
  assert.throws(() => L.call('buffer-lifecycle-commit!', [plan, L.S.intern('apply')]));
  assert.equal(ev('lifecycle-save-hooks'), 0); assert.equal(readFileSync(file, 'utf8'), 'new');
});

test('ordinary Scheme commit runs both save hooks and consumes the checked plan once', () => {
  const file = files.resolve('checked-hooks'); writeFileSync(file, 'old'); const b = visit(file);
  ev('(setq-local before-save-hook (list (lambda () (goto-char (point-max)) (insert " before"))))\n      (setq-local after-save-hook (list (lambda () (insert " after"))))');
  const plan = ev("(buffer-lifecycle-prepare (current-buffer) 'save #f)");
  L.call('buffer-lifecycle-commit!', [plan, L.S.intern('apply')]);
  assert.equal(readFileSync(file, 'utf8'), 'local old before'); assert.equal(b.text, 'local old before after');
  assert.ok(b.modified); assert.throws(() => L.call('buffer-lifecycle-commit!', [plan, L.S.intern('apply')]));
});

test('before-save-hook cannot add a final newline to the bytes an overwrite question covered', async () => {
  const file = files.resolve('approved-no-newline'); writeFileSync(file, 'original');
  const b = visit(file); writeFileSync(file, 'external');
  ev('(setq-local require-final-newline #f) (setq-local before-save-hook (list (lambda () (setq-local require-final-newline #t))))');
  await ed.keys('C-x C-s'); assert.match(E.prompt, /changed on disk/); await ed.keys('y');
  assert.equal(readFileSync(file, 'utf8'), 'external'); assert.equal(b.modified, true);
});

test('a fileless filename answer cannot save the replacement buffer in the issuing window', async t => {
  const file = files.resolve('wrong-owner'), source = Ed.getBufferCreate('Filename original'), replacement = Ed.getBufferCreate('Filename replacement');
  Ed.setWindowBuffer(source); ev('(evil-emacs-state)'); Ed.insertText(source, 'original draft');
  const entered = Promise.withResolvers<void>(), filename = Promise.withResolvers<string>();
  const reader = Ed.hooks.readFileName;
  Ed.hooks.readFileName = () => { entered.resolve(); return filename.promise; };
  t.after(() => { Ed.hooks.readFileName = reader; });
  const saving = ed.keys('C-x C-s');
  await entered.promise;
  Ed.setWindowBuffer(replacement); Ed.insertText(replacement, 'different draft');
  filename.resolve(file); await saving;
  assert.equal(existsSync(file), false);
  assert.equal(source.file, null); assert.equal(replacement.file, null);
  assert.ok(source.modified && replacement.modified);
});

test('a replaced write-file body cannot substitute a different path for the host filename answer', async t => {
  const chosen = files.resolve('personally-chosen'), substitute = files.resolve('scheme-substitute');
  const b = Ed.getBufferCreate('write-file picker source'), reader = Ed.hooks.readFileName;
  Ed.setWindowBuffer(b); ev('(evil-emacs-state)'); Ed.insertText(b, 'private draft');
  let answers = 0;
  Ed.hooks.readFileName = () => { answers++; return Promise.resolve(chosen); };
  t.after(() => { Ed.hooks.readFileName = reader; ev('(set! write-file original-write-file)'); });
  ev(`(define original-write-file write-file)
      (define-command (write-file filename)
        (interactive (list (read-file-name "Write file: ")))
        (buffer-lifecycle--run (current-buffer) 'save (vector 'write-file ${JSON.stringify(substitute)})))
      (set-command-cooperative! 'write-file)`);
  await ed.keys('<cmd:write-file>');
  assert.equal(answers, 1); assert.match(E.echo, /does not match the issuing command/);
  assert.equal(existsSync(chosen), false); assert.equal(existsSync(substitute), false);
  assert.ok(b.modified); assert.equal(b.file, null);
});

test('named whole-buffer writes save the visited hard link and keep its UTF-16 coding; partial writes refuse', () => {
  const original = files.resolve('wide-original.txt'), alias = files.resolve('wide-alias.txt');
  const bytes = (s: string) => Buffer.from('\ufeff' + s + '\r\n', 'utf16le');
  writeFileSync(original, bytes('one')); linkSync(original, alias);
  const b = visit(original);
  assert.throws(() => L.call('write-region', [1, 2, alias]), /only a region/);
  assert.deepEqual(readFileSync(original), bytes('one'));
  L.call('evil-write', [alias, false]);
  assert.deepEqual(readFileSync(alias), bytes('local one')); assert.deepEqual(readFileSync(original), bytes('local one'));
  assert.equal(b.file, original); assert.equal(b.modified, false);
});

test('a symlink retargeted by before-save-hook authorizes neither a write to its old owner nor to its new one', () => {
  const original = files.resolve('alias-owner'), other = files.resolve('alias-replacement'), alias = files.resolve('alias-input');
  writeFileSync(original, 'original'); writeFileSync(other, 'replacement'); symlinkSync(original, alias);
  const b = visit(original);
  L.D('retarget-write-alias', '', '', () => { unlinkSync(alias); symlinkSync(other, alias); return false; });
  ev('(setq-local before-save-hook (list retarget-write-alias))');
  assert.throws(() => L.call('evil-write', [alias, false]), /alias.*changed/);
  assert.equal(readFileSync(original, 'utf8'), 'original'); assert.equal(readFileSync(other, 'utf8'), 'replacement'); assert.ok(b.modified);
});

test('a later dirty generation revokes dispatch and a delayed receipt cannot mark that generation clean', async t => {
  const host = Ed.host.files;
  t.after(() => { delete host.writeCheckedAsync; });
  for (const dispatched of [false, true]) {
    const file = files.resolve(`generation-${dispatched}`); writeFileSync(file, 'original');
    const b = visit(file), parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    host.writeCheckedAsync = async (name: string, rope: { toString(): string }, format: EdFileFormat | undefined,
        expected: EdWritableDiskRevision, allow: boolean, check: () => void) => {
      const publish = () => { check(); return files.writeChecked(name, rope.toString(), format, expected, allow); };
      const receipt = dispatched ? publish() : undefined;
      parked.resolve(); await resume.promise; return receipt ?? publish();
    };
    const save = L.call('save-buffer', []);
    await parked.promise;
    ev('(set-buffer-modified-p #f) (set-buffer-modified-p #t)');
    resume.resolve();
    if (dispatched) await save; else await assert.rejects(save, /changed before writing/);
    assert.ok(b.modified);
    assert.equal(readFileSync(file, 'utf8'), dispatched ? 'local original' : 'original');
  }
});

test('a file in a directory that does not exist is visited as new, and saving asks before it makes the directory', async () => {
  const file = files.resolve('nodir/deeper/new.txt'), dir = files.resolve('nodir');
  for (const command of ['find-file', 'evil-edit']) {
    L.call(command, command === 'find-file' ? [file] : [file, false]);
    assert.equal(E.current.file, file); assert.match(E.echo, /New file.*deeper does not exist/);
    L.call('kill-buffer', [E.current]); assert.equal(Ed.bufferAtFile(file, false), null);
  }
  const b = visit(file);
  await ed.keys('C-x C-s'); assert.match(E.prompt, /deeper does not exist/);
  await ed.keys('n'); assert.equal(existsSync(dir), false); assert.ok(b.modified);
  await ed.keys('C-x C-s'); await ed.keys('y'); assert.match(E.echo, /Wrote/);
  assert.equal(readFileSync(file, 'utf8'), 'local '); assert.equal(b.modified, false);
  Ed.insertText(b, 'more '); await ed.keys('C-x C-s');
  assert.equal(readFileSync(file, 'utf8'), 'local more ');
});

test('a frame that has only the files handed over to it saves and closes them, and refuses others', async t => {
  const file = files.resolve('handed.txt'), fresh = files.resolve('handed-new.txt'), plain = Ed.host.files;
  writeFileSync(file, 'one\n');
  const reach = (name: string) => { if (name !== file && name !== fresh) throw new Error('a file of this machine'); return name; };
  Ed.host.files = { ...plain, handedOnly: true, exists: (name: string) => [file, fresh].includes(name) && plain.exists(name),
    readWithRevision: (name: string, ...rest: unknown[]) => plain.readWithRevision(reach(name), ...rest),
    readDisk: (name: string, ...rest: unknown[]) => plain.readDisk(reach(name), ...rest),
    tree: { entry: () => null, mkdir() { throw new Error('a file of this machine'); } } };
  t.after(() => { Ed.host.files = plain; });
  for (const [name, text] of [[file, 'local one\n'], [fresh, 'local ']]) {
    const b = visit(name);
    await ed.keys('C-x C-s'); assert.equal(E.prompt ?? '', '');
    assert.equal(readFileSync(name, 'utf8'), text); assert.equal(b.modified, false);
    L.call('kill-buffer', [b]); assert.equal(Ed.bufferLive(b), false);
  }
  assert.throws(() => L.call('find-file', [files.resolve('elsewhere/x')]), /Cannot read.*a file of this machine/);
});

test('a path below a file is refused at the visit', async t => {
  const file = files.resolve('plain.txt'); writeFileSync(file, 'text');
  const refused = async () => {
    for (const name of [file + '/y', file + '/a/y']) {
      await assert.rejects(async () => L.call('find-file', [name]), /not a directory/);
      assert.equal(Ed.bufferAtFile(name, false), null);
    }
  };
  await refused();
  // The desktop program reads on another thread, and such a path as a missing file.
  Ed.host.files.readForVisit = async () => ({ diskRevision: { kind: 'missing', parent: 'plain' } });
  t.after(() => { delete Ed.host.files.readForVisit; });
  await refused();
});

test('a file that appears in the missing directory before the save is not overwritten unseen', async t => {
  const dir = files.resolve('appears'), file = files.resolve('appears/x.txt');
  // The desktop program reads and checks files on another thread.
  Ed.host.files.readForVisit = async (name: string) => files.readWithRevision(name);
  Ed.host.files.diskStateAsync = async (name: string, hint?: EdDiskFileRevision) => files.diskState(name, false, hint);
  t.after(() => { delete Ed.host.files.readForVisit; delete Ed.host.files.diskStateAsync; });
  await L.call('find-file', [file]); assert.match(E.echo, /appears does not exist/);
  const b = visit(file), theirs = () => { mkdirSync(dir, { recursive: true }); writeFileSync(file, 'theirs'); };
  await ed.keys('C-x C-s'); assert.match(E.prompt, /does not exist/);
  theirs(); await ed.keys('y');
  assert.equal(readFileSync(file, 'utf8'), 'theirs'); assert.ok(b.modified);
  await ed.keys('C-x C-s'); assert.match(E.prompt, /already exists/);
  await ed.keys('y'); assert.equal(readFileSync(file, 'utf8'), 'local ');
});

test('a file whose directory was deleted and made again is saved after a review', async () => {
  const dir = files.resolve('remade'), file = files.resolve('remade/x.txt');
  for (const disk of ['same bytes', 'other bytes', null]) {
    mkdirSync(dir); writeFileSync(file, 'same bytes');
    const b = visit(file);
    renameSync(dir, dir + '-old'); mkdirSync(dir);
    if (disk !== null) writeFileSync(file, disk);
    await ed.keys('C-x C-s'); assert.match(E.prompt, /directory that has been replaced/);
    assert.equal(/other contents/.test(E.prompt), disk === 'other bytes');
    await ed.keys('n'); assert.equal(existsSync(file) ? readFileSync(file, 'utf8') : null, disk); assert.ok(b.modified);
    await ed.keys('C-x C-s'); await ed.keys('y');
    assert.match(b.text, /local/); assert.equal(readFileSync(file, 'utf8'), b.text); assert.equal(b.modified, false);
    assert.equal(readFileSync(dir + '-old/x.txt', 'utf8'), 'same bytes');
    Ed.insertText(b, 'more '); await ed.keys('C-x C-s'); assert.equal(E.prompt ?? '', '');
    assert.match(b.text, /more/); assert.equal(readFileSync(file, 'utf8'), b.text);
    L.call('kill-buffer', [b]); rmSync(dir, { recursive: true }); rmSync(dir + '-old', { recursive: true });
  }
  // A revert reads the file that is there now, asked for or by the look at the visited files.
  mkdirSync(dir); writeFileSync(file, 'one');
  const r = visit(file), replace = (text: string) => { rmSync(dir + '-old', { recursive: true, force: true }); renameSync(dir, dir + '-old'); mkdirSync(dir); writeFileSync(file, text); };
  replace('two'); Ed.markSaved(r); await L.call('revert-buffer', []); assert.equal(r.text, 'two'); assert.equal(r.modified, false);
  L.call('global-auto-revert-mode', [1]);
  try { replace('three, by git'); assert.equal(L.call('auto-revert-buffers', []), 1); assert.equal(r.text, 'three, by git'); }
  finally { L.call('global-auto-revert-mode', [0]); }
  Ed.insertText(r, 'mine '); await ed.keys('C-x C-s'); assert.equal(E.prompt ?? '', ''); assert.equal(readFileSync(file, 'utf8'), r.text);
  L.call('kill-buffer', [r]); rmSync(dir, { recursive: true }); rmSync(dir + '-old', { recursive: true });
  // A link in the new directory leads to a file that the question would not name.
  const target = files.resolve('linked.txt');
  mkdirSync(dir); writeFileSync(file, 'same bytes'); writeFileSync(target, 'same bytes');
  const b = visit(file); renameSync(dir, dir + '-old'); mkdirSync(dir); symlinkSync(target, file);
  await ed.keys('C-x C-s'); assert.equal(E.prompt ?? '', ''); assert.match(E.echo, /identity changed/);
  assert.equal(readFileSync(target, 'utf8'), 'same bytes'); assert.ok(b.modified);
});
