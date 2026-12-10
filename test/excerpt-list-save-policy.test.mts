import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { fakeProc } from './fake-proc.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, paste, files } = await excerptFixture({ checkedFiles: true });

function open(name: string, text: string) {
  const file = join(files.cwd, name);
  writeFileSync(file, text);
  return L.call('find-file', [file]);
}
const disk = (b: Edwin) => readFileSync(b.file, 'utf8');
function show(b: Edwin) {
  Ed.setWindowBuffer(b);
  ev('(evil-emacs-state)');
  return b;
}
const piece = (b: Edwin) => [b, 1, 5];
function list(...pieces: unknown[]) {
  const b = L.call('compose-excerpts', ['*Save Policy*', L.list(...pieces)]);
  Ed.setWindowBuffer(b);
  ev('(excerpt-list-mode) (evil-emacs-state)');
  return b;
}
function dirty(name: string) {
  const b = open(name, 'text\n');
  b.pt = b.rope.length;
  Ed.insertText(b, 'hidden\n');
  return b;
}

for (const fromList of [true, false]) {
  for (const throws of [false, true]) {
    test(`${fromList ? 'list' : 'ordinary'} save preserves the clean undo node before a${throws ? ' failing' : 'n editing'} after-save hook`, async () => {
      const source = open(`undo-${fromList}-${throws}.txt`, 'text\n');
      const view = fromList ? list(piece(source)) : show(source);
      view.pt = 2;
      await paste('X');
      show(source);
      ev(`(setq-local before-save-hook (list (lambda () (goto-char (point-max)) (insert "+"))))
          (setq-local after-save-hook (list (lambda () (goto-char (point-max)) (insert "!")
              ${throws ? '(error "after-save test failure")' : ''})))`);
      show(view);
      view.pt = 2;
      await ed.keys(fromList ? 'C-c C-s' : 'C-x C-s');
      assert.equal(E.current, view);
      assert.equal(disk(source), 'teXxt\n+');
      assert.equal(source.text, 'teXxt\n+!');
      assert.equal(source.modified, true);

      show(source);
      await command('undo');
      assert.equal(source.text, 'teXxt\n+', E.echo);
      assert.equal(source.modified, false);
      await command('undo');
      assert.equal(source.text, 'teXxt\n');
      assert.equal(source.modified, true);
      await command('undo');
      assert.equal(source.text, 'text\n');
      assert.equal(source.modified, true);
      await command('undo-redo');
      await command('undo-redo');
      assert.equal(source.text, 'teXxt\n+');
      assert.equal(source.modified, false);
      await command('undo-redo');
      assert.equal(source.text, 'teXxt\n+!');
      assert.equal(source.modified, true);
    });
  }
}

test('ordinary format-on-save keeps the written and pre-format undo states before after-save edits', async t => {
  const proc = fakeProc(), prior = Ed.host.proc;
  mkdirSync(join(files.cwd, '.git'));
  Ed.host.storage.set(`project-trust:${files.cwd}`, 'yes');
  Ed.host.proc = proc;
  t.after(() => {
    Ed.host.proc = prior;
    for (const id of proc.running()) proc.kill(id, 'KILL');
  });
  const source = show(open('undo-format.txt', 'text\n'));
  const uppercase = 'process.stdin.on("data", data => process.stdout.write(data.toString().toUpperCase()))';
  ev(`(define-derived-mode save-policy-format-mode text-mode "Save Policy" #f)
      (save-policy-format-mode) (evil-emacs-state)
      (define-formatter 'save-policy-format-mode '(${JSON.stringify(process.execPath)} "-e" ${JSON.stringify(uppercase)}))
      (format-on-save-mode 1)
      (setq-local after-save-hook (list (lambda () (goto-char (point-max)) (insert "!"))))`);
  source.pt = 2;
  await paste('x');
  await ed.keys('C-x C-s');
  assert.equal(disk(source), 'TEXXT\n');
  assert.equal(source.text, 'TEXXT\n!');
  await command('undo');
  assert.equal(source.text, 'TEXXT\n');
  assert.equal(source.modified, false);
  await command('undo');
  assert.equal(source.text, 'texxt\n');
  assert.equal(source.modified, true);
  await command('undo');
  assert.equal(source.text, 'text\n');
  assert.equal(source.modified, true);
});

test('ordinary save refuses a destination changed by its before-save hook', async t => {
  const source = show(dirty('hook-original.txt'));
  const original = source.file, redirected = join(files.cwd, 'hook-redirected.txt');
  L.D('save-policy-retarget', '', '', () => {
    source.file = redirected;
    source.disk = undefined;
    return false;
  });
  ev("(setq-local before-save-hook (list save-policy-retarget))");
  t.after(async () => { if (E.prompt) await ed.keys('C-g'); });
  await ed.keys('C-x C-s');
  assert.equal(readFileSync(original, 'utf8'), 'text\n');
  assert.equal(existsSync(redirected), false);
  assert.equal(source.modified, true);
  assert.match(E.echo, /Source changed during save hook/);
});

test('write-file updates the name and mode after confirming a relative destination', async t => {
  const source = show(dirty('write-relative-original.txt'));
  const original = source.file, relative = 'write-relative-destination.md';
  const destination = join(files.cwd, relative);
  writeFileSync(destination, 'old destination\n');
  const readFileName = Ed.hooks.readFileName;
  Ed.hooks.readFileName = async () => relative;
  t.after(async () => {
    Ed.hooks.readFileName = readFileName;
    if (E.prompt) await ed.keys('C-g');
  });
  await ed.keys('C-x C-w');
  assert.match(E.prompt, /write-relative-destination\.md.*already exists/);
  await ed.keys('y');
  assert.equal(readFileSync(original, 'utf8'), 'text\n');
  assert.equal(readFileSync(destination, 'utf8'), 'text\nhidden\n');
  assert.equal(source.file, destination);
  assert.equal(source.name, relative);
  assert.equal(source.mode, 'markdown-mode');
});

test('list save skips a declined source, prompts once for a repeated source, and stops on q', async t => {
  const a = dirty('z-skip.txt'), b = dirty('b-save.txt'), c = dirty('a-stop.txt'), d = dirty('c-remaining.txt');
  list(piece(a), '|', piece(b), '|', piece(a), '|', piece(c), '|', piece(d));
  t.after(async () => { if (E.prompt) await ed.keys('C-g'); });
  await ed.keys('C-x C-s');
  assert.match(E.prompt, /z-skip\.txt/);
  await ed.keys('n');
  assert.match(E.prompt, /b-save\.txt/);
  assert.equal(disk(a), 'text\n');
  assert.equal(disk(b), 'text\n');
  await ed.keys('y');
  assert.match(E.prompt, /a-stop\.txt/);
  assert.equal(disk(b), 'text\nhidden\n');
  await ed.keys('q');
  assert.equal(E.prompt, null);
  assert.match(E.echo, /Saved: .*b-save\.txt; Failed: none; Skipped: .*z-skip\.txt; Not attempted: .*a-stop\.txt.*c-remaining\.txt/);
  for (const source of [a, c, d]) {
    assert.equal(disk(source), 'text\n');
    assert.equal(source.modified, true);
  }
});

test('list save ! writes only the current and remaining sources, never a skipped one', async t => {
  const a = dirty('all-skip.txt'), b = dirty('all-current.txt'), c = dirty('all-remaining.txt');
  list(piece(a), '|', piece(b), '|', piece(c), '|', piece(b));
  t.after(async () => { if (E.prompt) await ed.keys('C-g'); });
  await ed.keys('C-x C-s');
  assert.match(E.prompt, /all-skip\.txt/);
  await ed.keys('n');
  assert.match(E.prompt, /all-current\.txt/);
  await ed.keys('!');
  assert.equal(E.prompt, null);
  assert.equal(disk(a), 'text\n');
  assert.equal(a.modified, true);
  for (const source of [b, c]) {
    assert.equal(disk(source), 'text\nhidden\n');
    assert.equal(source.modified, false);
  }
  assert.match(E.echo, /Saved: .*all-current\.txt.*all-remaining\.txt; Failed: none; Skipped: .*all-skip\.txt; Not attempted: none/);
});
