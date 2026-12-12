import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { fakeProc } from './fake-proc.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, files } = await excerptFixture({ checkedFiles: true });
const codec = globalThis.EdFileCodec, path = files.resolve, stamp = files.stamp;
function replace(name: string, bytes: string | Uint8Array) {
  writeFileSync(name + '.replacement', bytes);
  renameSync(name + '.replacement', name);
}
const fixedTime = 1000000000;
function writeWithFixedTime(path: string, text: string) {
  writeFileSync(path, text);
  utimesSync(path, fixedTime, fixedTime);
}
ev('(global-auto-revert-mode 0)');

function open(name: string, text?: string | Uint8Array) {
  const file = path(name);
  if (text !== undefined) writeFileSync(file, text);
  return L.call('find-file', [file]) as Edwin;
}
function modify(b: Edwin, text = ' local\n') { b.pt = b.rope.length; Ed.insertText(b, text); }
function view(b: Edwin, listed: boolean) {
  const selected = listed ? L.call('compose-excerpts', [`*Save ${b.name}*`, L.list([b, 1, 2])]) : b;
  Ed.setWindowBuffer(selected);
  if (listed) ev('(excerpt-list-mode)');
  ev('(evil-emacs-state)');
  selected.pt = 0;
}
const save = (listed: boolean) => listed ? command('save-source-at-point') : ed.keys('C-x C-s');
async function declineConflict(listed: boolean) {
  if (listed) {
    assert.match(E.echo, /changed on disk|disk changes conflict/i);
  } else {
    assert.match(E.prompt, /changed on disk.*save anyway/i);
    await ed.keys('n');
  }
}

test('ordinary save refuses a new hard link before offering an overwrite', async () => {
  const b = open('link-count', 'original\n'), alias = path('new-link');
  view(b, false); modify(b); linkSync(b.file, alias);
  await save(false);
  try {
    assert.equal(readFileSync(b.file, 'utf8'), 'original\n'); assert.equal(readFileSync(alias, 'utf8'), 'original\n');
    assert.equal(E.prompt, null); assert.match(E.echo, /link.*changed/i); assert.ok(b.modified);
  } finally { if (E.prompt) await ed.keys('C-g'); }
});

for (const listed of [false, true]) {
  const kind = listed ? 'list' : 'ordinary';
  test(`${kind} save refuses a dangling link created after visiting a missing file`, { skip: process.platform === 'win32' }, async () => {
    const b = open(`${kind}-missing.txt`), outside = path(`${kind}-elsewhere.txt`);
    if (listed) {
      modify(b, 'new\n'); view(b, true);
    } else {
      view(b, false);
      await ed.type('old\n');
      await ed.keys('M-< <cmd:replace-string> o l d RET n e w RET');
      assert.equal(b.text, 'new\n', E.echo);
      assert.equal(existsSync(b.file), false, 'replacement must not create the visited file');
    }
    symlinkSync(outside, b.file);
    await save(listed);
    assert.ok(!existsSync(outside), 'a missing-file save must not create the link target');
    assert.equal(readlinkSync(b.file), outside);
    assert.ok(b.modified);
    assert.match(E.echo, /regular file|directory entry|identity changed/i);
  });

  test(`${kind} save checks bytes even when size, inode and mtime are unchanged`, async () => {
    const name = `${kind}-same-stamp.txt`, p = path(name);
    writeWithFixedTime(p, 'before\n');
    const b = open(name), oldStamp = stamp(p);
    if (listed) {
      modify(b); view(b, true);
    } else {
      view(b, false);
      await ed.keys('M-% b e f o r e RET l o c a l RET !');
      assert.equal(b.text, 'local\n', E.echo);
      assert.equal(readFileSync(p, 'utf8'), 'before\n', 'query-replace must not write the visited file');
    }
    writeWithFixedTime(p, 'theirs\n');
    assert.equal(stamp(p), oldStamp, 'fixture reproduces the ambiguous polling stamp');
    await save(listed);
    await declineConflict(listed);
    assert.equal(readFileSync(p, 'utf8'), 'theirs\n');
    assert.ok(b.modified);
  });

  test(`${kind} save does not adopt a later writer's pathname revision`, async () => {
    const format: EdFileFormat = { encoding: 'utf-16be', eol: 'crlf', bom: true, binary: false };
    const b = open(`${kind}-receipt.txt`, codec.encode('café old\n', format));
    const written = Buffer.from(codec.encode(listed ? 'café old\n local\n' : 'café local\n', format));
    if (listed) {
      modify(b); view(b, true);
    } else {
      view(b, false);
      await ed.keys('<cmd:replace-string> o l d RET l o c a l RET');
      assert.equal(b.text, 'café local\n', E.echo);
      assert.deepEqual(readFileSync(b.file), Buffer.from(codec.encode('café old\n', format)));
    }
    const outsider = Buffer.from(codec.encode('café other\n', format));
    files.afterWrite = name => {
      assert.equal(name, b.file);
      assert.deepEqual(readFileSync(name), written);
      replace(name, outsider);
    };
    try { await save(listed); } finally { files.afterWrite = undefined; }
    assert.deepEqual(readFileSync(b.file), outsider);
    assert.ok(!b.modified, 'the first write was successful');
    if (listed) {
      modify(b, 'newer\n');
    } else {
      await ed.keys('<cmd:replace-string> l o c a l RET n e w e r RET');
      assert.equal(b.text, 'café newer\n', E.echo);
    }
    await save(listed);
    await declineConflict(listed);
    assert.deepEqual(readFileSync(b.file), outsider, 'the replacement was never accepted');
    assert.ok(b.modified);
  });

  test(`${kind} save requires affirmative approval to replace a newly read-only file and preserves its mode`,
    { skip: process.platform === 'win32' }, async () => {
    const before = 'before before\n', after = listed ? 'before before\n local\n' : 'local local\n';
    const b = open(`${kind}-permission.txt`, before);
    const write = () => listed ? save(true) : ed.type(':w\n');
    if (listed) {
      modify(b); view(b, true);
    } else {
      view(b, false);
      ev('(evil-normal-state)');
      await ed.type(':%s/before/local/g\n');
      assert.equal(b.text, after, E.echo);
    }
    chmodSync(b.file, 0o444);
    try {
      await write();
      assert.equal(readFileSync(b.file, 'utf8'), before, 'no write before affirmative consent');
      assert.ok(b.modified);
      assert.match(E.prompt, /read.only on disk.*save anyway/i);
      await ed.keys('n');
      assert.equal(readFileSync(b.file, 'utf8'), before);
      assert.ok(b.modified);
      await write();
      assert.match(E.prompt, /read.only on disk.*save anyway/i);
      await ed.keys('y');
      assert.equal(readFileSync(b.file, 'utf8'), after);
      assert.equal(statSync(b.file).mode & 0o777, 0o444);
      assert.equal(b.modified, false);
      if (!listed) {
        await ed.keys('u');
        assert.equal(b.text, before, 'one undo restores both substitutions');
        assert.equal(b.modified, true, 'undo crosses the save point');
        assert.equal(readFileSync(b.file, 'utf8'), after, 'undo changes the buffer, not the file');
        await ed.keys('C-r');
        assert.equal(b.text, after);
        assert.equal(b.modified, false, 'redo returns to the saved revision');
      }
    } finally { chmodSync(b.file, 0o644); }
  });

  test(`${kind} permission approval cannot authorize a target changed while the prompt was open`,
    { skip: process.platform === 'win32' }, async () => {
    const b = open(`${kind}-stale-permission.txt`, 'before\n');
    modify(b); view(b, listed);
    chmodSync(b.file, 0o444);
    try {
      await save(listed);
      assert.match(E.prompt, /read.only on disk/i);
      replace(b.file, 'other writer\n');
      chmodSync(b.file, 0o444);
      await ed.keys('y');
      assert.equal(readFileSync(b.file, 'utf8'), 'other writer\n');
      assert.equal(b.modified, true);
      assert.match(E.echo, /changed on disk/i);
    } finally { chmodSync(b.file, 0o644); }
  });

  test(`${kind} save accepts the exact bytes from an explicit revert`, async () => {
    const le: EdFileFormat = { encoding: 'utf-16le', eol: 'crlf', bom: true, binary: false };
    const be: EdFileFormat = { ...le, encoding: 'utf-16be' };
    const b = open(`${kind}-explicit-revert.txt`, codec.encode('café\n', le));
    writeFileSync(b.file, codec.encode('café\n', be));
    L.call('revert-buffer', []);
    modify(b); view(b, listed);
    await save(listed);
    assert.ok(!E.prompt);
    assert.deepEqual(readFileSync(b.file), Buffer.from(codec.encode('café\n local\n', be)));
    assert.equal(b.modified, false);
  });

  test(`${kind} save revalidates disk changes made by a before-save hook`, async () => {
    const b = open(`${kind}-before-save-hook.txt`, 'before\n');
    const hook = `fixture-${kind}-external-write`;
    L.D(hook, '', '', () => { replace(b.file, 'hook disk update\n'); return false; });
    ev(`(add-hook! 'before-save-hook ${hook})`);
    try {
      modify(b); view(b, listed);
      await save(listed);
      assert.equal(E.prompt, null, 'a stale prepared write must not become a new overwrite question');
      assert.match(E.echo, /changed on disk/i);
      assert.equal(readFileSync(b.file, 'utf8'), 'hook disk update\n');
      assert.ok(b.modified);
    } finally { ev(`(remove-hook! 'before-save-hook ${hook})`); }
  });
}

test('ordinary conflict approval cannot authorize a later version, but a fresh approval saves it', async () => {
  const name = 'superseded-confirmation.txt', p = path(name);
  writeWithFixedTime(p, 'before\n');
  const b = open(name);
  view(b, false);
  await ed.keys('M-% b e f o r e RET l o c a l RET !');
  assert.equal(b.text, 'local\n', E.echo);
  writeWithFixedTime(p, 'theirs\n');
  const approvedStamp = stamp(p);
  await save(false);
  assert.match(E.prompt, /changed on disk.*save anyway/i);
  writeWithFixedTime(p, 'latest\n');
  assert.equal(stamp(p), approvedStamp, 'the later bytes preserve the stamp of the version in the prompt');
  await ed.keys('y');
  assert.equal(readFileSync(p, 'utf8'), 'latest\n');
  assert.match(E.echo, /changed on disk before writing/i);
  assert.ok(b.modified);
  await save(false);
  assert.match(E.prompt, /changed on disk.*save anyway/i);
  await ed.keys('y');
  assert.equal(readFileSync(p, 'utf8'), 'local\n');
  assert.equal(b.modified, false);
});

test('list cannot write when only an unchecked writer and a polling stamp are available', async () => {
  const b = open('unchecked-authority.txt', 'before\n');
  modify(b); view(b, true);
  Ed.host.files = { ...files, writeChecked: undefined, diskState: undefined, readWithRevision: undefined };
  try {
    await save(true);
    assert.equal(readFileSync(b.file, 'utf8'), 'before\n');
    assert.ok(b.modified);
    assert.match(E.echo, /cannot verify its save authority/i);
  } finally { Ed.host.files = files; }
});

test('a visit worker cannot pair returned bytes with a later on-disk revision', async () => {
  const p = path('read-worker.txt');
  writeWithFixedTime(p, 'before\n');
  Ed.host.files.readForVisit = async (name: string) => {
    const snapshot = files.readWithRevision(name);
    if (!('text' in snapshot)) return snapshot;
    const { text, diskRevision, revision, ...format } = snapshot;
    writeWithFixedTime(name, 'theirs\n');
    const Rope = (globalThis as typeof globalThis & { Rope: new (text: string) => unknown }).Rope;
    return { rope: new Rope(text), diskRevision, diskStamp: diskRevision.stamp, revision, format };
  };
  let b: Edwin;
  try { b = await Ed.openLocalFile(p, true); } finally { delete Ed.host.files.readForVisit; }
  assert.equal(b.text, 'before\n');
  modify(b); view(b, true);
  await save(true);
  assert.equal(readFileSync(p, 'utf8'), 'theirs\n');
  assert.ok(b.modified);
  assert.match(E.echo, /changed on disk/i);
});

test('a formatter that changes the disk cannot authorize a stale projected save', async () => {
  const proc = fakeProc();
  mkdirSync(path('.git'));
  Ed.host.storage.set(`project-trust:${files.cwd}`, 'yes');
  Ed.host.proc = proc;
  const name = 'formatter-race.txt';
  writeWithFixedTime(path(name), 'before\n');
  const b = open(name);
  const code = `const fs = require('node:fs'), path = ${JSON.stringify(b.file)};
    fs.writeFileSync(path, 'theirs\\n'); fs.utimesSync(path, ${fixedTime}, ${fixedTime});
    process.stdin.on('data', data => process.stdout.write(data.toString().toUpperCase()));`;
  try {
    ev(`(define-derived-mode checked-file-test-mode text-mode "Checked File Test" #f)
        (checked-file-test-mode)
        (define-formatter 'checked-file-test-mode '(${JSON.stringify(process.execPath)} "-e" ${JSON.stringify(code)}))
        (format-on-save-mode 1)`);
    modify(b); view(b, true);
    await save(true);
    assert.equal(b.text, 'BEFORE\n LOCAL\n');
    assert.equal(readFileSync(b.file, 'utf8'), 'theirs\n');
    assert.ok(b.modified);
    assert.match(E.echo, /changed on disk/i);
  } finally {
    delete Ed.host.proc;
    for (const id of proc.running()) proc.kill(id, 'KILL');
  }
});

test('permission consent does not bypass an unwritable directory', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
  const dir = path('read-only-dir');
  mkdirSync(dir);
  const b = open('read-only-dir/target.txt', 'before\n');
  modify(b); view(b, true);
  chmodSync(b.file, 0o444);
  try {
    await save(true);
    assert.match(E.prompt, /read.only on disk/i);
    chmodSync(dir, 0o555);
    await ed.keys('y');
    assert.equal(readFileSync(b.file, 'utf8'), 'before\n');
    assert.ok(b.modified);
    assert.match(E.echo, /permission|EACCES/i);
  } finally { chmodSync(dir, 0o755); chmodSync(b.file, 0o644); }
});
