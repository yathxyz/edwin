import assert from 'node:assert/strict';
import { existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, files } = await excerptFixture({ checkedFiles: true });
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

test('retargeting a symlink after the save question writes neither referent', { skip: process.platform === 'win32' }, async () => {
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
