import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { merge3 } from '../src/disk-merge.mts';
import { excerptFixture } from './excerpt-fixture.mts';
import { fakeProc } from './fake-proc.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command } = await excerptFixture();
const files = Ed.host.files;
const file = (name: string) => join(files.cwd, name);
const codec = globalThis.EdFileCodec;
function stamp(name: string) {
  try {
    const s = statSync(name, { bigint: true });
    return s.isFile() ? `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}` : null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
function replace(name: string, text: string | Uint8Array) {
  writeFileSync(name + '.replacement', text);
  renameSync(name + '.replacement', name);
}
Object.assign(files, {
  stamp,
  truename: (name: string) => existsSync(name) ? realpathSync(name) : name,
  sameFile(a: string, b: string) {
    if (!existsSync(a) || !existsSync(b)) return false;
    const x = statSync(a, { bigint: true }), y = statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  },
  readDisk: (name: string) => existsSync(name) ? codec.decode(readFileSync(name)) : null,
  write: (name: string, text: string, format?: EdFileFormat) => replace(name, format ? codec.encode(text, format) : text),
});
Ed.hooks.mergeDisk = merge3;
ev('(set! auto-revert-interval 3600)');
after(() => L.call('global-auto-revert-mode', [0]));

function open(name: string, text: string | Uint8Array) {
  replace(file(name), text);
  return L.call('find-file', [file(name)]);
}
function view(...pieces: unknown[]) {
  const b = L.call('compose-excerpts', ['*Save Test Excerpts*', L.list(...pieces)]);
  Ed.setWindowBuffer(b);
  ev('(excerpt-list-mode) (evil-emacs-state)');
  return b;
}
const piece = (b: Edwin, length = 4) => [b, 1, length + 1];
const disk = (b: Edwin) => readFileSync(b.file, 'utf8');
const append = (b: Edwin, text: string) => { b.pt = b.rope.length; Ed.insertText(b, text); };
const saveAtPoint = () => command('save-source-at-point');

test('one confirmed save per dirty owner in displayed order, including hidden text, coding and final newline', async () => {
  const format: EdFileFormat = { encoding: 'utf-16be', bom: true, eol: 'crlf', binary: false };
  const a = open('z-first.txt', codec.encode('café\nold hidden', format));
  const b = open('a-second.txt', 'beta\nold hidden\n');
  const c = open('c-clean.txt', 'clean\n');
  Ed.setWindowBuffer(a); ev('(setq-local require-final-newline #t)');
  append(a, ' + new'); append(b, 'also hidden\n');
  const list = view(piece(a), ' / ', piece(b), ' / ', piece(a), ' / ', piece(c));
  ev(`(define list-save-before '()) (define list-save-after '())
      (define (track-list-save-before) (set! list-save-before (cons (buffer-file-name) list-save-before)))
      (define (track-list-save-after) (set! list-save-after (cons (buffer-file-name) list-save-after)))
      (add-hook! 'before-save-hook track-list-save-before)
      (add-hook! 'after-save-hook track-list-save-after)`);
  try {
    await ed.keys('C-x C-s');
    const prompt = String(E.prompt);
    assert.match(prompt, /whole source file.*z-first\.txt.*outside the excerpts/);
    assert.equal(prompt.match(/z-first\.txt/g)?.length, 1);
    assert.doesNotMatch(prompt, /a-second\.txt|c-clean\.txt/);
    assert.deepEqual(readFileSync(a.file), Buffer.from(codec.encode('café\nold hidden', format)));
    assert.equal(disk(b), 'beta\nold hidden\n');
    await ed.keys('y');
    assert.match(E.prompt, /a-second\.txt/);
    assert.doesNotMatch(E.prompt, /z-first\.txt|c-clean\.txt/);
    assert.deepEqual(readFileSync(a.file), Buffer.from(codec.encode('café\nold hidden + new\n', format)));
    assert.equal(disk(b), 'beta\nold hidden\n');
    await ed.keys('y');
    assert.ok(!E.prompt);
    assert.equal(E.current, list);
    assert.deepEqual(L.arr(ev('list-save-before')), [b.file, a.file]);
    assert.deepEqual(L.arr(ev('list-save-after')), [b.file, a.file]);
    assert.equal(disk(b), 'beta\nold hidden\nalso hidden\n');
    assert.equal(disk(c), 'clean\n');
    assert.equal(list.modified, false);
    assert.match(E.echo, /Saved: .*z-first\.txt.*a-second\.txt; Failed: none; Skipped: none; Not attempted: none/);
  } finally {
    ev(`(remove-hook! 'before-save-hook track-list-save-before)
        (remove-hook! 'after-save-hook track-list-save-after)`);
  }
});

test('a stale second write stops the plan and an observer cannot clear the first owner’s newer change', async () => {
  const a = open('order-one.txt', 'one!\n'), b = open('order-two.txt', 'two!\n'), c = open('order-three.txt', 'three!\n');
  append(a, 'local one\n'); append(b, 'local two\n'); append(c, 'local three\n');
  const list = view(piece(a), ' | ', piece(b), ' | ', piece(c));
  const wrote = Ed.hooks.wrote;
  Ed.hooks.wrote = (owner: Edwin, name: string) => {
    wrote?.(owner, name);
    if (owner === a) {
      replace(b.file, 'two!\nchanged by another program\n');
      append(a, 'newer than the saved bytes\n');
    }
  };
  try {
    ev('(evil-normal-state)');
    await ed.keys(': w RET');
    assert.match(E.prompt, /order-one\.txt/);
    await ed.keys('!');
    assert.ok(!E.prompt, 'no question authorizes overwriting the second file');
    assert.equal(E.current, list);
    assert.match(E.echo, /Saved: .*order-one\.txt \(newer changes unsaved\); Failed: .*order-two\.txt.*changed on disk.*Skipped: none; Not attempted: .*order-three\.txt/);
    assert.equal(disk(a), 'one!\nlocal one\n');
    assert.equal(disk(b), 'two!\nchanged by another program\n');
    assert.equal(disk(c), 'three!\n');
    assert.equal(a.text, 'one!\nlocal one\nnewer than the saved bytes\n');
    assert.ok(a.modified && b.modified && c.modified);
  } finally { Ed.hooks.wrote = wrote; }
});

test('save source at point does not follow a separator, save other dirty files, or let close write', async () => {
  const a = open('point-one.txt', 'left\n'), b = open('point-two.txt', 'right\n');
  append(a, 'left hidden\n'); append(b, 'right hidden\n');
  const list = view(piece(a), ' | synthetic | ', piece(b));
  list.pt = list.text.indexOf('synthetic') + 2;
  await saveAtPoint();
  assert.match(E.echo, /No live source at point/);
  assert.equal(disk(a), 'left\n'); assert.equal(disk(b), 'right\n');

  list.pt = list.text.indexOf('righ') + 1;
  await ed.keys('C-c C-s');
  assert.ok(!E.prompt);
  assert.match(E.echo, /Saved: .*point-two\.txt; Failed: none; Skipped: none; Not attempted: none/);
  assert.equal(disk(a), 'left\n'); assert.equal(disk(b), 'right\nright hidden\n');
  assert.ok(a.modified); assert.ok(!b.modified);

  ev('(evil-normal-state)');
  await ed.keys(': w q RET');
  assert.match(E.echo, /Use :w to confirm.*then :q/); assert.equal(E.current, list);
  await ed.keys('Z Z');
  assert.match(E.echo, /Use :w to confirm.*then :q/); assert.equal(E.current, list);
  assert.ok(!E.prompt); assert.equal(disk(a), 'left\n');
  await ed.keys(': q RET');
  assert.ok(!E.buffers.includes(list));
  assert.ok(E.buffers.includes(a)); assert.ok(a.modified); assert.equal(disk(a), 'left\n');
});

test('a changed source after confirmation was requested is not approved by an old answer', async () => {
  const a = open('prompt-first.txt', 'left\n'), b = open('prompt-stale.txt', 'right\n');
  append(a, 'first dirty\n'); append(b, 'second dirty\n');
  const list = view(piece(a), ' | ', piece(b));
  ev('(evil-normal-state)');
  await ed.keys(': w RET');
  assert.match(E.prompt, /prompt-first\.txt/);
  await ed.keys('y');
  assert.match(E.prompt, /prompt-stale\.txt/);
  // An input observer can change the owner after the prompt's key was accepted.
  const record = Ed.hooks.recordKey;
  Ed.hooks.recordKey = (key: { k: string }) => {
    record?.(key);
    if (key.k === 'y') append(b, 'newer after reading the answer\n');
  };
  try { await ed.keys('y'); } finally { Ed.hooks.recordKey = record; }
  assert.ok(!E.prompt);
  assert.match(E.echo, /Saved: .*prompt-first\.txt; Failed: .*prompt-stale\.txt.*changed while awaiting confirmation.*Not attempted: none/);
  assert.equal(disk(a), 'left\nfirst dirty\n'); assert.equal(disk(b), 'right\n');

  await ed.keys('C-x C-s');
  assert.match(E.prompt, /prompt-stale\.txt/);
  Ed.setWindowBuffer(a);
  Ed.setWindowBuffer(list);
  await ed.keys('y');
  assert.match(E.echo, /The excerpt list window changed/);
  assert.equal(disk(a), 'left\nfirst dirty\n'); assert.equal(disk(b), 'right\n');
  assert.ok(!a.modified && b.modified);
});

test('hard-link aliases, unwritable owners and file exports cannot turn a list into a writer', async () => {
  const a = open('protected-origin.txt', 'original\n'), alias = file('protected-alias.txt'), output = file('protected-output.txt');
  linkSync(a.file, alias);
  const b = L.call('find-file', [alias]);
  append(a, 'local origin\n'); append(b, 'local alias\n');
  view(piece(a), ' | ', piece(b));
  for (const expression of [`(save-buffer ${JSON.stringify(output)})`, `(write-file ${JSON.stringify(output)})`,
    `(write-region #f #f ${JSON.stringify(output)})`, `(evil-write ${JSON.stringify(output)} #t)`]) {
    assert.throws(() => ev(`(parameterize ((inhibit-read-only #t)) ${expression})`), /An excerpt cannot visit or write/);
  }
  await command('write-file');
  assert.match(E.echo, /An excerpt cannot visit or write/); assert.ok(!E.prompt);
  await command('save-buffer');
  assert.match(E.echo, /Ambiguous writers.*protected-origin\.txt.*protected-alias\.txt/); assert.ok(!E.prompt);
  assert.equal(disk(a), 'original\n'); assert.equal(disk(b), 'original\n'); assert.ok(!existsSync(output));

  a.readOnly = true;
  try {
    await assert.rejects(async () => await ev('(parameterize ((inhibit-read-only #t)) (save-source-at-point))'), /read-only/);
  } finally { a.readOnly = false; }
  a.shared = true;
  try {
    await saveAtPoint();
    assert.match(E.echo, /cannot verify its save authority/); assert.ok(!E.prompt);
  } finally { a.shared = false; }
  assert.equal(disk(a), 'original\n'); assert.equal(disk(b), 'original\n');
  assert.ok(a.modified && b.modified);
});

test('auto-revert names merged, conflicted and missing sources without losing local edits or overwriting disk', async () => {
  const a = open('auto-merged.txt', 'alpha\ncenter\nomega\n');
  const b = open('auto-conflict.txt', 'bravo\ncenter\nomega\n');
  const c = open('auto-gone.txt', 'charlie\n');
  const list = view(piece(a, 5), ' | ', piece(b, 5), ' | ', piece(b, 5), ' | ', piece(c));
  a.pt = 2; Ed.insertText(a, '-local-');
  b.pt = 2; Ed.insertText(b, '-ours-');
  append(c, 'still here\n');
  replace(a.file, 'alpha\ncenter\ndisk tail\n');
  replace(b.file, 'br-theirs-avo\ncenter\nomega\n');
  rmSync(c.file);
  assert.equal(L.call('auto-revert-buffers', []), 1);
  assert.equal(a.text, 'al-local-pha\ncenter\ndisk tail\n');
  assert.equal(b.text, 'br-ours-avo\ncenter\nomega\n');
  assert.ok(a.disk.merged && b.disk.conflict && c.disk.gone);
  assert.ok(a.modified && b.modified && c.modified);
  assert.match(list.text, /auto-merged\.txt.*merged on disk/);
  assert.equal(list.text.match(/br-ours-avo/g)?.length, 2);
  const messages = Ed.getBuffer('*Messages*').text;
  assert.match(messages, /Merged disk changes in auto-merged\.txt/);
  assert.match(messages, /conflicts with edits in auto-conflict\.txt/);
  assert.match(messages, /auto-gone\.txt disappeared on disk/);
  assert.equal(disk(a), 'alpha\ncenter\ndisk tail\n');
  assert.equal(disk(b), 'br-theirs-avo\ncenter\nomega\n');
  assert.ok(!existsSync(c.file));

  await command('save-buffer');
  assert.match(E.prompt, /auto-conflict\.txt/);
  assert.doesNotMatch(E.prompt, /auto-merged\.txt|auto-gone\.txt/);
  await ed.keys('y');
  assert.match(E.echo, /Saved: none; Failed: .*auto-conflict\.txt.*disk changes conflict.*Not attempted: .*auto-gone\.txt/);
  list.pt = list.text.indexOf('char') + 1;
  await saveAtPoint();
  assert.match(E.echo, /auto-gone\.txt.*deleted on disk/);
  assert.ok(!E.prompt); assert.ok(!existsSync(c.file));

  view(piece(a, 5)); // explicitly reselect the merged source, not a retired occurrence
  await saveAtPoint();
  assert.match(E.echo, /Saved: .*auto-merged\.txt/);
  assert.equal(disk(a), 'al-local-pha\ncenter\ndisk tail\n');
  assert.equal(disk(b), 'br-theirs-avo\ncenter\nomega\n');
  assert.ok(!existsSync(c.file));
  assert.ok(!a.modified && b.modified && c.modified);
});

test('without a merge provider only listed dirty sources acquire a disk conflict', async () => {
  const a = open('listed-no-merge.txt', 'listed\n'), b = open('ordinary-no-merge.txt', 'ordinary\n');
  const list = view(piece(a));
  append(a, 'ours\n'); append(b, 'also ours\n');
  replace(a.file, 'theirs\n'); replace(b.file, 'unrelated\n');
  const merge = Ed.hooks.mergeDisk;
  try {
    Ed.hooks.mergeDisk = undefined;
    L.call('auto-revert-buffers', []);
    assert.ok(a.disk.conflict); assert.ok(!b.disk.conflict);
    list.pt = 1;
    await saveAtPoint();
    assert.match(E.echo, /listed-no-merge\.txt.*conflict/i);
    assert.equal(a.text, 'listed\nours\n'); assert.equal(b.text, 'ordinary\nalso ours\n');
    assert.equal(disk(a), 'theirs\n'); assert.equal(disk(b), 'unrelated\n');
  } finally { Ed.hooks.mergeDisk = merge; }
});

test('a language edit command cannot export private projection text with write-region', async () => {
  const source = open('private-language.scm', '(list 1 2)\n');
  const output = file('private-language-output.txt');
  const list = view(piece(source, 10));
  ev(`(define-command (list-source-export-private)
        (interactive)
        (unless (eq? (major-mode) 'scheme-mode) (user-error "Not in the Scheme context"))
        (parameterize ((inhibit-read-only #t))
          (insert "x")
          (write-region #f #f ${JSON.stringify(output)})))
      (define-key scheme-mode-map "C-c C-q" 'list-source-export-private)`);
  try {
    await ed.keys('C-c C-q');
    assert.match(E.echo, /An excerpt cannot visit or write/);
    assert.ok(!existsSync(output));
    assert.equal(E.current, list);
    assert.equal(source.text, '(list 1 2)\n');
    assert.equal(disk(source), '(list 1 2)\n');
  } finally { ev(`(define-key scheme-mode-map "C-c C-q" #f)`); }
});

test('global Ex saves from a list neither format nor write unrelated dirty files', async () => {
  const proc = fakeProc();
  mkdirSync(file('.git'));
  Ed.host.storage.set(`project-trust:${files.cwd}`, 'yes');
  Ed.host.proc = proc;
  const source = open('global-list-source.txt', 'mine\n');
  const unrelated = open('global-unrelated.txt', 'original\n');
  const uppercase = 'process.stdin.on("data", data => process.stdout.write(data.toString().toUpperCase()))';
  try {
    ev(`(define-derived-mode excerpt-save-test-mode text-mode "Save Test" #f)
        (excerpt-save-test-mode)
        (define-formatter 'excerpt-save-test-mode '(${JSON.stringify(process.execPath)} "-e" ${JSON.stringify(uppercase)}))
        (format-on-save-mode 1)`);
    append(unrelated, 'control\n');
    await Ed.callInteractively(L.S.intern('save-buffer'));
    assert.equal(disk(unrelated), 'ORIGINAL\nCONTROL\n', 'this file really does format on an ordinary save');
    const calls = proc.calls.length;
    append(unrelated, 'must stay lower case\n'); append(source, 'still unsaved\n');
    const list = view(piece(source));
    ev('(evil-normal-state)');
    for (const keys of [': w a RET', ': w q a RET', ': x a RET']) {
      await ed.keys(keys);
      assert.match(E.echo, /Use :w to confirm.*then :q/);
      assert.equal(E.current, list);
      assert.ok(!E.prompt);
    }
    assert.equal(proc.calls.length, calls);
    assert.equal(unrelated.text, 'ORIGINAL\nCONTROL\nmust stay lower case\n');
    assert.equal(disk(unrelated), 'ORIGINAL\nCONTROL\n');
    assert.equal(disk(source), 'mine\n');
    assert.ok(unrelated.modified && source.modified);
  } finally {
    delete Ed.host.proc;
    for (const id of proc.running()) proc.kill(id, 'KILL');
  }
});
