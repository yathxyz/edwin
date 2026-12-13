import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedLocalFiles } from './checked-local-files.mts';
import { bodyProject } from './lsp-body-project.mts';
import { FAKE } from './lsp-xref-server.mts';
import type { Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, dir, put, trace, command, close } = await bodyProject(mode);
after(close);
Ed.host.files = { ...Ed.host.files, ...checkedLocalFiles(dir, globalThis.EdFileCodec) };
const answers = put('answers.json', '{}');
Ed.lsp.define('file-authority', ['js-mode'], [process.execPath, put('server.cjs', FAKE), put('log', ''), answers,
  JSON.stringify({ definitionProvider: true, renameProvider: true, documentFormattingProvider: true })]);
const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
const answer = (method: string, result: unknown) => writeFileSync(answers, JSON.stringify({ ['textDocument/' + method]: { result } }));
const request = (b: Edwin, method: string, args: unknown[] = []) => Ed.callWithEditorIO(L.intern('language-request'),
  [L.call('document-ref', [b]), L.intern(method), args]);
const apply = (page: Edwin) => L.call('document-edits-apply!', page[1][0].slice(0, 2));
async function open(file: string) {
  const b = L.call('find-file', [file]);
  await Ed.lsp.ready(Ed.lsp.sessionOf(b));
  return b;
}

test('resolving a definition row without visiting it does not admit a rename target; a displayed file visit does', async () => {
  const bFile = put('definition.js', 'b'), a = await open(put('use.js', 'a'));
  answer('definition', { uri: Ed.lsp.uri(bFile), range });
  const row = (await request(a, 'definition'))[1][0];
  const place = L.call('%xref-location', [row, false]), b = place.car;
  assert.equal(E.sel.buffer, a);
  assert.equal(b.file, bFile);
  assert.equal(Ed.openLocalFile(bFile, false), b); // Reusing a hidden visitor isn't adoption either.
  L.call('%xref-navigate', [place, L.intern('preview')]);
  assert.equal(E.sel.buffer, a);
  answer('rename', { changes: { [Ed.lsp.uri(bFile)]: [{ range, newText: 'b' }] } });
  await assert.rejects(async () => apply(await request(a, 'rename', ['b'])), /not synced|local buffer|visit/i);
  assert.equal(await open(bFile), b);
  Ed.setWindowBuffer(a);
  answer('rename', { changes: { [Ed.lsp.uri(bFile)]: [{ range, newText: 'B' }] } });
  apply(await request(a, 'rename', ['B']));
  assert.equal(b.text, 'B');
  assert.equal(Ed.host.files.read(bFile), 'b');
});

test('a grep background visit is not authority for a server edit until the person visits the file', async () => {
  const a = await open(put('initiator.js', 'a')), file = put('grep-target.js', 'b'), files = Ed.host.files;
  const revision = files.diskState(file), read = files.readForVisit;
  const { Rope } = globalThis as typeof globalThis & { Rope: new (text: string) => Edwin };
  const ctx = { origin: a, check() {}, onCancel() {} };
  let b;
  try {
    files.readForVisit = (name: string) => {
      const { text, diskRevision, ...format } = files.readWithRevision(name);
      return { rope: new Rope(text), diskRevision, format, revision: diskRevision.content };
    };
    const source = await Ed.prepareLocalGrepSource({ file, files, revision,
      guard: { root: dir, rootIdentity: dir, revision: revision.content } }, ctx);
    b = (await source.visit(() => {})).visitor;
  } finally { files.readForVisit = read; }
  assert.equal(E.sel.buffer, a);
  answer('rename', { changes: { [Ed.lsp.uri(file)]: [{ range, newText: 'B' }] } });
  await assert.rejects(async () => apply(await request(a, 'rename', ['B'])), /not synced|local buffer|visit/i);
  assert.equal(b.text, 'b');
  assert.equal(await open(file), b);
  Ed.setWindowBuffer(a);
  apply(await request(a, 'rename', ['B']));
  assert.equal(b.text, 'B');
  assert.equal(files.read(file), 'b');
});

test('a polling stamp alone does not grant writes when the host cannot verify the direct entry', async () => {
  const b = await open(put('unchecked.js', 'u')), files = Ed.host.files, direct = files.entryIdentity;
  answer('rename', { changes: { [Ed.lsp.uri(b.file)]: [{ range, newText: 'u' }] } });
  try {
    files.entryIdentity = undefined;
    await assert.rejects(async () => apply(await request(b, 'rename', ['u'])), /identity|on disk/);
  } finally { files.entryIdentity = direct; }
});

test('an in-project symlink does not grant workspace writes through its alias', async t => {
  const file = put('regular.js', 'x'), alias = join(dir, 'link.js');
  try { symlinkSync(file, alias, 'file'); }
  catch (e) {
    if (['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((e as NodeJS.ErrnoException).code ?? ''))
      return t.skip('file symlinks are unavailable on this filesystem');
    throw e;
  }
  const b = await open(alias);
  assert.equal(b.file, alias);
  answer('rename', { changes: { [Ed.lsp.uri(alias)]: [{ range, newText: 'x' }] } });
  await assert.rejects(async () => apply(await request(b, 'rename', ['x'])), /identity|alias|on disk|symlink/i);
});

test('a fence in an existing unstamped file is not a missing owner', async () => {
  const source = '~~~js\nx\n~~~\n', path = put('unstamped.md', source), files = Ed.host.files;
  const { stamp, readWithRevision } = files;
  try {
    files.stamp = files.readWithRevision = undefined;
    const note = L.call('find-file', [path]);
    note.pt = source.indexOf('x');
    await command('markdown-edit-code-body');
    await command('eglot');
    answer('formatting', [{ range, newText: 'X' }]);
    await command('eglot-format-buffer');
    assert.equal(note.text, source, E.echo);
    assert.match(E.echo, /identity/);
  } finally { Object.assign(files, { stamp, readWithRevision }); }
});

for (const when of ['before reply', 'inside the change hook', 'still absent'] as const) {
  test(`fence formatting checks its missing owner: ${when}`, async () => {
    const path = join(dir, `missing-${when}.md`), note = L.call('find-file', [path]);
    assert.equal(note.disk.revision.kind, 'missing');
    const source = '~~~js\nx\n~~~\n';
    Ed.insertText(note, source);
    note.pt = source.indexOf('x');
    await command('markdown-edit-code-body');
    await command('eglot');
    assert.equal(E.current.text, 'x');
    const before = note.ver, check = Ed.hooks.checkEdit;
    answer('formatting', [{ range, newText: 'X' }]);
    const create = () => writeFileSync(path, 'arrived', { flag: 'wx' });
    try {
      if (when === 'before reply') trace.onSend = m => { if (m.method === 'textDocument/formatting') create(); };
      if (when === 'inside the change hook') Ed.hooks.checkEdit = (b: Edwin) => { if (b === note) create(); };
      await command('eglot-format-buffer');
    } finally { trace.onSend = undefined; Ed.hooks.checkEdit = check; }
    if (when === 'still absent') {
      assert.equal(note.text, source.replace('x', 'X'), E.echo);
      assert.equal(existsSync(path), false);
    } else {
      assert.equal(Ed.host.files.read(path), 'arrived');
      assert.deepEqual([note.ver, note.text], [before, source], E.echo);
      assert.match(E.echo, /on disk|identity/);
    }
  });
}
