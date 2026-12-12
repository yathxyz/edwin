import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bodyProject } from './lsp-body-project.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, dir, put, sent, until, command, close } = await bodyProject(mode);
after(close);

const server = put('actions-server.cjs', String.raw`
let input = Buffer.alloc(0), serial = 0;
const pending = new Map(), applied = new Map();
const send = m => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...m }));
  process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n');
  process.stdout.write(body);
};
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const end = input.indexOf('\r\n\r\n');
    if (end < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(input.subarray(0, end).toString('ascii'))[1]);
    if (input.length < end + 4 + size) return;
    const { method, id, params, result } = JSON.parse(input.subarray(end + 4, end + 4 + size));
    input = input.subarray(end + 4 + size);
    if (method === 'exit') process.exit(0);
    if (method === 'textDocument/rename' || method === 'textDocument/codeAction') {
      pending.set(method, { id, params });
      continue;
    }
    if (method === 'test/reply') {
      const target = pending.get(params.method);
      if (target === undefined) throw Error('no pending ' + params.method);
      pending.delete(params.method);
      const only = params.filterKinds && target.params.context.only;
      send({ id: target.id, result: only ? params.result.filter(a =>
        only.some(k => a.kind === k || a.kind.startsWith(k + '.'))) : params.result });
    }
    if (method === 'test/publish') send({ method: 'textDocument/publishDiagnostics', params });
    if (method === 'test/applyEdit') {
      const key = 'server-' + serial++;
      applied.set(key, id);
      send({ id: key, method: 'workspace/applyEdit', params });
      continue;
    }
    if (!method && applied.has(id)) {
      send({ id: applied.get(id), result });
      applied.delete(id);
    } else if (method && id !== undefined) send({ id, result: method === 'initialize' ? {
      capabilities: { textDocumentSync: 1, renameProvider: true, codeActionProvider: true,
        executeCommandProvider: { commands: ['test.command'] } },
    } : null });
  }
});
`);
Ed.lsp.define('fake-body-actions', ['scheme-mode', 'markdown-mode', 'js-mode'], [process.execPath, server]);

const RENAME = 'textDocument/rename', ACTION = 'textDocument/codeAction';
const exact = 'Before.\r\n\r\n> - ~~~scheme\r\n>   😀bad\r\n>   (bad)\r\n>   tail\r\n>   ~~~\r\n\r\nAfter.\r\n';
const logical = '😀bad\r\n(bad)\r\ntail';
const range = (l0: number, c0: number, l1: number, c1: number) => ({
  start: { line: l0, character: c0 }, end: { line: l1, character: c1 },
});
const edit = (l0: number, c0: number, l1: number, c1: number, newText: string) => ({ range: range(l0, c0, l1, c1), newText });
const start = (name: string) => Ed.feedKey(`<cmd:${name}>`);
const done = async () => { await until(() => E.running === 0, 'command to finish'); await Ed.whenIdle(); };
afterEach(async () => {
  if (E.mini) { Ed.feedKey('C-g'); await done(); }
  await Ed.lsp.shutdownAll();
});
const nextRequest = (method: string, uri: string, n: number) =>
  until(() => sent(method, uri).length === n + 1, `${method} for ${uri}`);
const renamePrompt = async (viaMx = false) => {
  if (viaMx) {
    Ed.feedKey('M-x');
    for (const k of 'eglot-rename') Ed.feedKey(k);
    Ed.feedKey('RET');
  } else start('eglot-rename');
  await until(() => E.mini?.prompt === 'Rename bad to: ', 'rename prompt');
  assert.equal(E.minibuf.text, 'bad');
};
const newName = () => { for (const k of ['DEL', 'DEL', 'DEL', 'f', 'r', 'e', 's', 'h', 'RET']) Ed.feedKey(k); };
const menu = () => until(() => E.mini?.prompt === 'Code action: ', 'code action menu');
const single = (uri: string) => ({ changes: { [uri]: [edit(0, 2, 0, 5, 'fresh')] } });
const quickfix = (edit: unknown) => ({ title: 'Fix body', kind: 'quickfix', edit });

async function openNote(name: string, focused: boolean, write = put,
                        { source = exact, body = logical, at = 'bad' } = {}) {
  Ed.deleteOtherWindows(E.sel);
  const before = sent('textDocument/didOpen').length;
  const file = write(name + '.md', source), note = L.call('find-file', [file]);
  note.pt = source.indexOf(at);
  Ed.feedKey('ESC');
  await Ed.whenIdle();
  if (focused) await command('markdown-edit-code-body');
  const b = E.current;
  if (focused) { assert.notEqual(b, note, E.echo); assert.equal(b.text, body); }
  b.pt = b.text.indexOf(at);
  await command('eglot');
  const opened = () => sent('textDocument/didOpen').slice(before).find(m => m.textDocument?.languageId === 'scheme')?.textDocument;
  await until(opened, 'this occurrence opened');
  const doc = opened()!;
  assert.equal(doc.text, body);
  const conn = Ed.lsp.sessionOf(b).conn;
  const call = (method: string, params: unknown) => conn.request(method, params, { timeout: 5000 });
  const reply = (method: string, result: unknown) => call('test/reply', { method, result });
  return { file, note, b, doc, call, reply };
}

test('a quickfix cannot close previously unclosed Babel front matter around its own fence', async () => {
  Ed.deleteOtherWindows(E.sel);
  const raw = '---\rx: 1\n~~~js\ncode\n~~~\n';
  const file = put('quickfix-babel-front-matter.md', raw), note = L.call('find-file', [file]);
  assert.equal(note.text, raw);
  const babel = (globalThis as typeof globalThis & { EdBabelCore: typeof Ed }).EdBabelCore;
  const before = babel.parse(note.text);
  assert.equal(before.blocks[0]?.body, 'code');
  assert.deepEqual(babel.parse(raw.replace('code', '---\ncode')).blocks, []);
  note.pt = raw.indexOf('code');
  await command('eglot');
  const opened = () => sent('textDocument/didOpen').find(m => m.textDocument?.languageId === 'javascript')?.textDocument;
  await until(opened, 'mixed-ending JavaScript occurrence opened');
  const doc = opened()!;
  assert.equal(doc.text, 'code');
  const conn = Ed.lsp.sessionOf(note).conn;

  const insert = async (text: string, n: number) => {
    start('eglot-code-action-quickfix');
    await nextRequest(ACTION, doc.uri, n);
    await conn.request('test/reply', { method: ACTION, result: [
      quickfix({ changes: { [doc.uri]: [edit(0, 0, 0, 0, text)] } }),
    ] }, { timeout: 5000 });
    await done();
  };
  await insert('---\n', 0);
  assert.deepEqual(babel.parse(note.text), before, E.echo);
  assert.equal(note.text, raw);
  assert.equal(note.modified, false);

  await insert('// comment\n', 1);
  const updated = raw.replace('code', '// comment\ncode');
  assert.equal(note.text, updated, E.echo);
  assert.equal(babel.parse(note.text).blocks[0]?.body, '// comment\ncode');
  assert.equal(readFileSync(file, 'utf8'), raw);
});

for (const focused of [false, true]) {
  const surface = focused ? 'focused' : 'inline';
  test(`${surface}: rename a quoted list fence, with exact UTF-16 ranges, one undo and no disk write`, async () => {
    const { file, note, doc, reply } = await openNote(`rename-${surface}`, focused);
    await renamePrompt(!focused);
    newName();
    await nextRequest(RENAME, doc.uri, 0);
    assert.deepEqual(sent(RENAME).at(-1), { textDocument: { uri: doc.uri }, position: { line: 0, character: 2 }, newName: 'fresh' });
    await reply(RENAME, { documentChanges: [{ textDocument: { uri: doc.uri, version: doc.version },
      edits: [edit(1, 1, 1, 4, 'fresh'), edit(0, 2, 0, 5, 'fresh')],
    }] });
    await done();
    assert.equal(note.text, exact.replace('😀bad', '😀fresh').replace('(bad)', '(fresh)'), E.echo);
    assert.equal(note.modified, true);
    assert.equal(readFileSync(file, 'utf8'), exact);
    await command('undo');
    assert.equal(note.text, exact);
    assert.equal(note.modified, false);
  });

  test(`${surface}: code actions receive the logical selected region and the diagnostics in this body`, async () => {
    const { file, note, b, doc, call, reply } = await openNote(`actions-${surface}`, focused);
    const diag = { range: range(0, 2, 0, 5), message: 'not defined', code: 'unknown', severity: 2,
      data: { name: 'bad', offer: 5 }, source: 'test', tags: [1] };
    await call('test/publish', { uri: doc.uri, version: doc.version, diagnostics: [diag,
      { range: range(2, 0, 2, 4), message: 'outside the region' },
    ] });
    await call('test/publish', { uri: Ed.lsp.uri(file), diagnostics: [{ range: range(3, 6, 3, 9), message: 'Markdown diagnostic' }] });
    b.mark = b.text.indexOf('bad');
    b.pt = b.text.indexOf('(bad)') + 4;
    b.markActive = true;
    start('eglot-code-actions');
    await nextRequest(ACTION, doc.uri, 0);
    assert.deepEqual(sent(ACTION).at(-1), { textDocument: { uri: doc.uri }, range: range(0, 2, 1, 4),
      context: { diagnostics: [diag], triggerKind: 1 },
    });
    await reply(ACTION, [{ title: 'Fix selected body', kind: 'refactor.rewrite', edit: { changes: { [doc.uri]: [
      edit(1, 0, 1, 5, '(ok)\r\n(next)'), edit(0, 2, 0, 5, 'ok'),
    ] } } }]);
    await menu();
    Ed.feedKey('RET');
    await done();
    assert.equal(note.text, exact.replace('😀bad', '😀ok').replace('(bad)', '(ok)\r\n>   (next)'), E.echo);
    assert.equal(readFileSync(file, 'utf8'), exact);
    await command('undo');
    assert.equal(note.text, exact);
    assert.equal(note.modified, false);
  });
}

test('a byte-neutral code action preserves both views’ markers without an undo group', async () => {
  const { note, b, doc, reply } = await openNote('neutral-action', true);
  Ed.replaceText(b, 0, b.text.length, 'a');
  b.pt = 0;
  const sibling = Ed.makeFenceExcerpt(note, Ed.excerptSourcePoint(b, 0), 'Neutral sibling');
  const marks = [b.marker(0, 'before'), sibling.marker(0, 'before')];
  const bytes = note.text, ver = note.ver;
  start('eglot-code-action-quickfix');
  await nextRequest(ACTION, doc.uri, 0);
  await reply(ACTION, [quickfix({ changes: { [doc.uri]: [edit(0, 0, 0, 0, 'a'), edit(0, 0, 0, 1, '')] } })]);
  await done();
  assert.equal(note.text, bytes);
  assert.equal(note.ver, ver);
  assert.deepEqual(marks.map(m => [m.pos, !!m.dead]), [[0, false], [0, false]]);
});

for (const focused of [false, true]) {
  test(`code action menu is bound to the displayed ${focused ? 'excerpt' : 'inline'} selection`, async () => {
    const { note, b, doc, reply } = await openNote(`moved-mark-${focused}`, focused);
    b.markActive = true; b.mark = b.pt + 2;
    start('eglot-code-actions');
    await nextRequest(ACTION, doc.uri, 0);
    await reply(ACTION, [quickfix(single(doc.uri))]);
    await menu();
    b.mark = b.pt + 3;
    Ed.feedKey('RET');
    await done();
    assert.equal(note.text, exact, E.echo);
    assert.match(E.echo, /selection.*changed/i);
  });
}

const quotedCRLFSource = (body: string) =>
  'Before.\r\n\r\n> - ~~~scheme\r\n>   ' + body.replaceAll('\r\n', '\r\n>   ') + '\r\n>   ~~~\r\n\r\nAfter.\r\n';
const listBody = '- group (0/1)\r\n  8) [ ] child\r\n- TODO entry\r\n- NEXT\r\n- \r\n- tail';
const listSource = quotedCRLFSource(listBody);
const listCases = [
  ['markdown-outline-enter', 'child', '  8) [ ] child', '  8) [ ] child\r\n  9) [ ] ', 'child'.length],
  ['markdown-outline-enter', '- tail', '- tail', '- tail\r\n- ', '- tail'.length],
  ['markdown-outline-enter', '- \r\n', '- \r\n', '\r\n', '- '.length],
  ['markdown-insert-tab', 'child', '  8) [ ] child', '    8) [ ] child'],
  ['markdown-outdent-list', 'child', '  8) [ ] child', '8) [ ] child'],
  ['markdown-toggle-checkbox', '[ ] child', '- group (0/1)\r\n  8) [ ] child', '- group (1/1)\r\n  8) [x] child'],
  ['markdown-todo-cycle', 'TODO entry', '- TODO entry', '- NEXT entry'],
  ['markdown-todo-cycle-backward', 'NEXT', '- NEXT', '- TODO '],
] as const;
for (const [i, [name, at, before, after, offset = 0]] of listCases.entries()) {
  for (const focused of [false, true]) {
    const surface = focused ? 'excerpt' : 'inline';
    test(`${surface}: attached Markdown list ${name} at ${JSON.stringify(at)}`, async () => {
      const expected = listBody.replace(before, after);
      const { b, note, doc } = await openNote(`${surface}-list-${i}`, focused, put, { source: listSource, body: listBody, at });
      b.pt += offset;
      await command(name);
      assert.equal(note.text, quotedCRLFSource(expected), E.echo);
      if (focused) assert.equal(b.text, expected);
      assert.equal(E.current, b);
      const changes = () => sent('textDocument/didChange', doc.uri).map(p => 'contentChanges' in p && p.contentChanges);
      Ed.lsp.flush(note);
      assert.deepEqual(changes(), [[{ text: expected }]]);

      await command('undo');
      assert.equal(note.text, listSource, E.echo);
      if (focused) assert.equal(b.text, listBody);
      Ed.lsp.flush(note);
      assert.deepEqual(changes(), [[{ text: expected }], [{ text: listBody }]]);
    });
  }
}

test('inline rename cannot resume after a round trip between windows showing the same source and point', async () => {
  const { note, doc } = await openNote('rename-window', false);
  const here = E.sel, there = Ed.splitWindow(here, 'below');
  await renamePrompt();
  Ed.selectWindow(there);
  Ed.selectWindow(here);
  newName();
  await done();
  assert.match(E.echo, /window.*changed/i);
  assert.equal(sent(RENAME, doc.uri).length, 0);
  assert.equal(note.text, exact);
});

for (const [name, key, initial, result] of [
  ['slurp', '>', '(let ((x 1))‸)\r\n(f x)', '(let ((x 1))\r\n  (f x)‸)'],
  ['barf', '<', '(f a\r\n   ;; c\r\n   b‸)', '(f a‸)\r\n;; c\r\nb'],
  ['raise-sexp', 'M-r', '(f (a b‸c d))', '(f b‸c)'],
  ['raise-list', 'M-R', '(let ((x 1))\r\n  (when x\r\n    (f ‸x)))', '(let ((x 1))\r\n  (f ‸x))'],
  ['splice', 'M-s', "(f '‸( a b ))", '(f ‸a b)'],
  ['split-list', 'M-S', '(f (a ; c\r\n   ‸b))', '(f (a ; c\r\n    )\r\n   ‸(b))'],
  ['split-string', 'M-S', '(f "😀b‸cd")', '(f "😀b"\r\n   ‸"cd")'],
  ['join', 'M-J', '(f (a)\r\n   ‸(b c))', '(f ‸(a\r\n    b c))'],
  ['convolute', 'M-v', '(let ((x 1))\r\n  (when x\r\n    ‸(bar)))', '(when x\r\n  ‸(let ((x 1))\r\n    (bar)))'],
  ['clone', '<cmd:lispy-clone>', '(f ‸(g x\r\n\r\n      y))', '(f ‸(g x\r\n\r\n      y)\r\n   (g x\r\n\r\n      y))'],
  ['clone-top-level', '<cmd:lispy-clone>', '‸(f x)', '‸(f x)\r\n\r\n(f x)'],
  ['wrap', 'M-(', "(f '‸(a))", "(f (‸ '(a)))"],
] as const) {
  for (const focused of [false, true]) {
    const surface = focused ? 'focused' : 'inline';
    test(`${surface}: attached Lispy ${name} edits the quoted CRLF body and undoes once`, async () => {
      const body = initial.replace('‸', ''), source = quotedCRLFSource(body);
      const edited = result.replace('‸', '');
      const { b, note, doc } = await openNote(`lispy-${name}-${surface}`, focused, put, {
        source, body, at: body.split('\r\n', 1)[0]!,
      });
      b.pt = (focused ? initial : quotedCRLFSource(initial)).indexOf('‸');
      const changes = () => sent('textDocument/didChange', doc.uri);
      const synced = async (text: string, before: number) => {
        Ed.lsp.flush(note);
        await until(() => changes().length > before, 'the attached body changed');
        const change = changes().at(-1)!;
        assert.ok('contentChanges' in change);
        assert.deepEqual(change.contentChanges, [{ text }]);
      };

      const before = changes().length;
      Ed.feedKey(key);
      await done();
      assert.equal(note.text, quotedCRLFSource(edited), E.echo);
      if (focused) assert.equal(b.text, edited);
      assert.equal(b.pt, (focused ? result : quotedCRLFSource(result)).indexOf('‸'));
      await synced(edited, before);
      if (name === 'wrap') {
        assert.equal(b.evilState, 'insert');
        Ed.feedKey('ESC');
        await done();
      }

      const beforeUndo = changes().length;
      await command('undo');
      assert.equal(note.text, source);
      assert.equal(note.modified, false);
      if (focused) assert.equal(b.text, body);
      await synced(body, beforeUndo);
    });
  }
}

test('focused rename cannot reuse a prompt after only prose changed', async () => {
  const { note, b, doc } = await openNote('rename-prose', true);
  await renamePrompt();
  Ed.applyOps(note, [[note.text.length, 0, 'Appended.\r\n']]);
  assert.equal(b.text, logical);
  newName();
  await done();
  assert.match(E.echo, /source.*changed/i);
  assert.equal(sent(RENAME, doc.uri).length, 0);
  assert.equal(note.text, exact + 'Appended.\r\n');
});

test('an inline code action choice is stale after a source-only edit', async () => {
  const { note, doc, reply } = await openNote('actions-prose', false);
  start('eglot-code-actions');
  await nextRequest(ACTION, doc.uri, 0);
  await reply(ACTION, [quickfix(single(doc.uri))]);
  await menu();
  Ed.applyOps(note, [[note.text.length, 0, 'Appended.\r\n']]);
  Ed.feedKey('RET');
  await done();
  assert.match(E.echo, /source.*changed/i);
  assert.equal(note.text, exact + 'Appended.\r\n');
});

test('a focused code action choice cannot edit a second view of the very same occurrence', async () => {
  const { note, b, doc, reply } = await openNote('actions-wrong-view', true);
  const other = Ed.makeFenceExcerpt(note, exact.indexOf('bad'), '*Another view of this occurrence*');
  other.pt = b.pt;
  assert.equal(other.text, b.text);
  start('eglot-code-actions');
  await nextRequest(ACTION, doc.uri, 0);
  await reply(ACTION, [quickfix(single(doc.uri))]);
  await menu();
  Ed.setWindowBuffer(other);
  Ed.feedKey('RET');
  await done();
  assert.match(E.echo, /window changed/i);
  assert.equal(E.sel.buffer, other);
  assert.equal(other.text, logical);
  assert.equal(note.text, exact);
});

test('fenced rename refuses a second document and resource operations atomically', async () => {
  const { file, note, doc, reply } = await openNote('rename-restricted', true);
  const realUri = Ed.lsp.uri(file), body = { uri: doc.uri, version: doc.version }, edits = single(doc.uri).changes[doc.uri];
  await renamePrompt(); newName();
  await nextRequest(RENAME, doc.uri, 0);
  await reply(RENAME, { changes: { ...single(doc.uri).changes, [realUri]: [edit(0, 0, 0, 6, 'changed')] } });
  await done();
  assert.match(E.echo, /actual code file/i);
  assert.equal(note.text, exact);

  await renamePrompt(); newName();
  await nextRequest(RENAME, doc.uri, 1);
  await reply(RENAME, { documentChanges: [{ textDocument: body, edits }, { kind: 'delete', uri: realUri }] });
  await done();
  assert.match(E.echo, /delete a file|resource operation/i);
  assert.equal(note.text, exact);
  assert.equal(note.modified, false);
  assert.equal(readFileSync(file, 'utf8'), exact);
});

test('the general action menu works with servers that filter requested kinds', async () => {
  const { doc, call } = await openNote('strict-kinds', true);
  start('eglot-code-actions');
  await nextRequest(ACTION, doc.uri, 0);
  const result = ['quickfix', 'refactor.rewrite', 'source.organizeImports'].map(kind => ({
    title: kind, kind, edit: single(doc.uri),
  }));
  await call('test/reply', { method: ACTION, result, filterKinds: true });
  await until(() => E.mini || E.running === 0, 'general code action answer');
  assert.ok(E.mini, E.echo);
  assert.deepEqual(Ed.miniCandidates(true).sort(), result.map(a => a.title).sort());
  Ed.feedKey('C-g');
  await done();
});

test('a quickfix computed for another virtual version is refused, even on an unchanged owner', async () => {
  const { note, b, doc, reply } = await openNote('wrong-document-version', true);
  const before = note.ver;
  start('eglot-code-action-quickfix');
  await nextRequest(ACTION, doc.uri, 0);
  await reply(ACTION, [quickfix({ documentChanges: [{ textDocument: { uri: doc.uri, version: doc.version! - 1 },
    edits: [edit(1, 1, 1, 4, 'fresh'), edit(0, 2, 0, 5, 'fresh')] }] })]);
  await done();
  assert.match(E.echo, /stale fence document version/);
  assert.equal(note.ver, before);
  assert.equal(b.text, logical);
});

for (const version of ['missing', 'null'] as const) {
  test(`fence TextDocumentEdit distinguishes a ${version} version`, async () => {
    const { note, doc, reply } = await openNote(`document-version-${version}`, true);
    const before = note.ver;
    start('eglot-code-action-quickfix');
    await nextRequest(ACTION, doc.uri, 0);
    const textDocument = { uri: doc.uri, ...(version === 'null' ? { version: null } : {}) };
    await reply(ACTION, [quickfix({ documentChanges: [{ textDocument, edits: single(doc.uri).changes[doc.uri] }] })]);
    await done();
    if (version === 'null') {
      assert.equal(note.text, exact.replace('😀bad', '😀fresh'), E.echo);
    } else {
      assert.equal(note.text, exact, 'a missing version is not an explicitly unversioned edit');
      assert.equal(note.ver, before);
      assert.match(E.echo, /version/);
    }
  });
}

for (const [id, name, alias] of [
  ['absolute', 'local file:/ spelling', (uri: string) => uri.replace('file://', 'file:')],
  ['localhost', 'localhost authority', (uri: string) => uri.replace('file://', 'file://localhost')],
] as const) {
  test(`fence WorkspaceEdit accepts the equivalent ${name}`, async () => {
    const { note, doc, reply } = await openNote(`uri-equivalent-${id}`, true);
    start('eglot-code-action-quickfix');
    await nextRequest(ACTION, doc.uri, 0);
    await reply(ACTION, [quickfix(single(alias(doc.uri)))]);
    await done();
    assert.equal(note.text, exact.replace('😀bad', '😀fresh'), E.echo);
  });
}

const encodeLastSlash = (uri: string) => uri.replace(/\/([^/]+)$/, '%2f$1');
for (const [name, alias] of [
  ['encoded separator', encodeLastSlash],
  ['nonlocal authority', (uri: string) => uri.replace('file://', 'file://elsewhere')],
  ['dot segment', (uri: string) => uri.replace(/\/([^/]+)$/, '/%2e/$1')],
  ['dot-dot segment', (uri: string) => uri.replace(/\/([^/]+)$/, '/unused/../$1')],
  ['duplicate separator', (uri: string) => uri.replace(/\/([^/]+)$/, '//$1')],
  ['duplicate target', (uri: string) => uri.replace('file://', 'file://localhost')],
] as const) {
  test(`fence WorkspaceEdit refuses ${name === 'encoded separator' ? 'an' : 'a'} ${name}`, async () => {
    const { note, doc, reply } = await openNote(`uri-rejected-${name}`, true);
    const before = note.ver, aliased = single(alias(doc.uri));
    const change = name === 'duplicate target' ? { changes: { ...single(doc.uri).changes, ...aliased.changes } } : aliased;
    start('eglot-code-action-quickfix');
    await nextRequest(ACTION, doc.uri, 0);
    await reply(ACTION, [quickfix(change)]);
    await done();
    assert.equal(note.text, exact);
    assert.equal(note.ver, before);
    assert.match(E.echo, name === 'duplicate target' ? /twice/ : /is not a file/);
  });
}

test('fence WorkspaceEdit preserves raw path bytes but refuses encoded separators on that path', async () => {
  const files = Ed.host.files!;
  const parent = `${dir}/raw-%-😀-\udcff`;
  // The headless Node host adapts the Unix surrogateescaped name to a byte path.
  const bytesOf = (p: string) => Buffer.concat(p.split('\udcff').flatMap((part, i) =>
    i === 0 ? [Buffer.from(part)] : [Buffer.from([0xff]), Buffer.from(part)]));
  const pathFromBytes = (bytes: Uint8Array) => {
    const p = Buffer.from(bytes), at = p.indexOf(0xff);
    return at < 0 ? p.toString('utf8') : p.toString('utf8', 0, at) + '\udcff' + p.toString('utf8', at + 1);
  };
  mkdirSync(bytesOf(parent));
  Ed.host.files = { ...files, pathFromBytes, exists: (p: string) => existsSync(bytesOf(p)),
    stamp: (p: string, directory?: boolean) => files.stamp(bytesOf(p), directory),
    entryIdentity: (p: string) => files.entryIdentity(bytesOf(p)),
    read: (p: string) => existsSync(bytesOf(p)) ? readFileSync(bytesOf(p), 'utf8') : null,
    truename: (p: string) => existsSync(bytesOf(p)) ? pathFromBytes(realpathSync.native(bytesOf(p), { encoding: 'buffer' })) : p,
  };
  try {
    const { note, doc, reply } = await openNote('byte-uri', true, (name, text) => {
      const file = `${parent}/${name}`;
      writeFileSync(bytesOf(file), text);
      return file;
    });
    assert.match(doc.uri, /\/raw-%25-%F0%9F%98%80-%FF\//);

    start('eglot-code-action-quickfix');
    await nextRequest(ACTION, doc.uri, 0);
    await reply(ACTION, [quickfix(single(encodeLastSlash(doc.uri)))]);
    await done();
    assert.equal(note.text, exact);
    assert.match(E.echo, /is not a file/);

    start('eglot-code-action-quickfix');
    await nextRequest(ACTION, doc.uri, 1);
    await reply(ACTION, [quickfix(single(doc.uri))]);
    await done();
    assert.equal(note.text, exact.replace('😀bad', '😀fresh'), E.echo);
  } finally {
    await Ed.lsp.shutdownAll();
    Ed.host.files = files;
  }
});

test('a pending rename cannot follow unchanged code into a re-languaged occurrence', async () => {
  const { note, b, doc, reply } = await openNote('rename-re-language', true);
  await renamePrompt(); newName();
  await nextRequest(RENAME, doc.uri, 0);
  const at = exact.indexOf('scheme');
  Ed.replaceText(note, at, at + 6, 'python');
  assert.equal(Ed.excerptBounds(b), null);
  const before = note.ver;
  await reply(RENAME, single(doc.uri));
  await done();
  assert.equal(note.ver, before);
  assert.equal(note.text, exact.replace('scheme', 'python'));
  assert.match(E.echo, /changed|unavailable/);
});

test('a delayed rename cannot edit a fence detached and reattached with the same bytes and point', async () => {
  const { note, b, doc, reply } = await openNote('rename-reopen', true);
  await renamePrompt(); newName();
  await nextRequest(RENAME, doc.uri, 0);
  L.call('eglot-mode', [0]);
  await until(() => sent('textDocument/didClose', doc.uri).length === 1, 'original body detached');
  const n = sent('textDocument/didOpen').length;
  await L.call('eglot', []);
  await until(() => sent('textDocument/didOpen').slice(n).some(m => m.textDocument?.text === logical), 'same body reopened');
  const before = note.ver;
  await reply(RENAME, single(doc.uri));
  await done();
  assert.equal(note.ver, before); assert.equal(note.text, exact); assert.equal(b.text, logical);
  assert.equal(note.modified, false);
  await command('undo'); assert.match(E.echo, /Already at oldest change/i);
});

test('a sole quickfix can edit the fence, but not via applyEdit or an action with a command', async () => {
  const { note, doc, call, reply } = await openNote('quickfix-policy', false);
  const changes = single(doc.uri);
  start('eglot-code-action-quickfix');
  await nextRequest(ACTION, doc.uri, 0);
  assert.deepEqual(sent(ACTION, doc.uri).at(-1), { textDocument: { uri: doc.uri }, range: range(0, 2, 0, 2),
    context: { diagnostics: [], only: ['quickfix'], triggerKind: 1 },
  });
  const result = await call('test/applyEdit', { edit: changes });
  assert.equal(result.applied, false);
  assert.match(result.failureReason, /requested action or rename/);
  assert.equal(note.text, exact);
  await reply(ACTION, [{ ...quickfix(changes), command: { title: 'Command', command: 'test.command' } }]);
  await done();
  assert.match(E.echo, /commands are not run in code fences/i);
  assert.equal(note.text, exact);
  assert.equal(note.modified, false);
  assert.deepEqual(sent('workspace/executeCommand'), []);

  start('eglot-code-action-quickfix');
  await nextRequest(ACTION, doc.uri, 1);
  await reply(ACTION, [quickfix(changes)]);
  await done();
  assert.equal(note.text, exact.replace('😀bad', '😀fresh'), E.echo);
  await command('undo');
  assert.equal(note.text, exact);
  assert.equal(note.modified, false);
});

test('review 5: a code action can replace a complete LF with CRLF', async () => {
  Ed.deleteOtherWindows(E.sel);
  const opener = '~~~scheme\n', closer = '\n~~~\n';
  const raw = opener + 'a\nb' + closer;
  const note = L.call('find-file', [put('actions-lf-to-crlf.md', raw)]);
  note.pt = opener.length;
  await command('markdown-edit-code-body');
  const b = E.current;
  const before = sent('textDocument/didOpen').length;
  await command('eglot');
  const opened = () => sent('textDocument/didOpen').slice(before).find(m => m.textDocument?.text === 'a\nb')?.textDocument;
  await until(opened, 'LF body didOpen');
  const { uri } = opened()!;
  const conn = Ed.lsp.sessionOf(b).conn;
  start('eglot-code-action-quickfix');
  await nextRequest(ACTION, uri, 0);
  await conn.request('test/reply', {
    method: ACTION, result: [quickfix({ changes: { [uri]: [edit(0, 0, 1, 1, 'a\r\nb')] } })],
  }, { timeout: 5000 });
  await done();
  assert.equal(note.text, opener + 'a\r\nb' + closer, E.echo);
  assert.equal(b.text, 'a\r\nb');
  await command('undo');
  assert.equal(note.text, raw);
});

for (const focused of [false, true]) {
  test(`${focused ? 'focused' : 'inline'}: Scheme replacement uses checked quoted CRLF splices`, async () => {
    const raw = exact.replace('After.', 'bad outside');
    const { file, note, b, doc } = await openNote(`search-write-${focused}`, focused, put, { source: raw });
    const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k); await Ed.whenIdle(); };
    await keys('ESC', ...':%s/bad/good\\rtidy/gc', 'RET');
    assert.match(E.prompt, /Replace/);
    await keys('a');
    const expected = raw.replace('😀bad', '😀good\r\n>   tidy').replace('(bad)', '(good\r\n>   tidy)');
    assert.equal(note.text, expected, E.echo);
    Ed.lsp.flush(note);
    assert.deepEqual(sent('textDocument/didChange', doc.uri).at(-1)?.contentChanges,
      [{ text: logical.replace('😀bad', '😀good\r\ntidy').replace('(bad)', '(good\r\ntidy)') }]);
    assert.equal(readFileSync(file, 'utf8'), raw);
    await command('undo');
    assert.equal(note.text, raw);

    // Checked commits reject a changed caret during physical validation;
    // ordinary projection staging alone would publish this replacement.
    b.pt = b.text.indexOf('😀bad');
    const old = Ed.hooks.checkEdit;
    Ed.hooks.checkEdit = (target: typeof note, pos: number, del: number, ins: string) => {
      old?.(target, pos, del, ins);
      if (target === note) E.current.pt++;
    };
    try {
      await keys('<cmd:query-replace>', ...'bad', 'RET', ...'fresh', 'RET');
      assert.match(E.prompt, /Replace/);
      await keys('!');
      assert.match(E.echo, /caret or restriction changed/i);
      assert.equal(note.text, raw);
      if (focused) assert.equal(b.text, logical);
    } finally { Ed.hooks.checkEdit = old; }

    b.pt = b.text.indexOf('😀bad');
    await keys('<cmd:replace-string>', ...'bad', 'RET', ...'\\&-\\0\\1', 'RET');
    assert.equal(note.text, raw.replace('😀bad', '😀bad-bad').replace('(bad)', '(bad-bad)'), E.echo);
    await command('undo');
    assert.equal(note.text, raw);
  });
}
