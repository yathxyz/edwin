import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { bodyProject } from './lsp-body-project.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, sent, until, command, close } = await bodyProject(mode);
after(close);
L.evalText('(global-auto-revert-mode 0)');
Ed.host.files.stamp = (file: string) => {
  if (!existsSync(file)) return null;
  const s = statSync(file);
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
};

const server = put('excerpt-server.cjs', String.raw`
let input = Buffer.alloc(0);
const pending = new Map();
function send(id, result) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }));
  process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n');
  process.stdout.write(body);
}
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const end = input.indexOf('\r\n\r\n');
    if (end < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(input.subarray(0, end).toString('ascii'))[1]);
    if (input.length < end + 4 + size) return;
    const { method, id, params } = JSON.parse(input.subarray(end + 4, end + 4 + size));
    input = input.subarray(end + 4 + size);
    if (method === 'exit') process.exit(0);
    if (id === undefined) continue;
    if (method === 'initialize') send(id, { capabilities: {
      textDocumentSync: 1, hoverProvider: true, completionProvider: {}, codeActionProvider: true,
    } });
    else if (method === 'test/reply') {
      if (!pending.has(params.method)) throw new Error('No pending request: ' + params.method);
      send(pending.get(params.method), params.result);
      pending.delete(params.method);
      send(id, null);
    } else if (method === 'shutdown') send(id, null);
    else pending.set(method, id);
  }
});
`);
Ed.lsp.define('excerpt-test', ['js-mode', 'scheme-mode'], [process.execPath, server]);
const HOVER = 'textDocument/hover', COMPLETION = 'textDocument/completion', ACTION = 'textDocument/codeAction';
const range = (line: number, start: number, end: number) => ({ start: { line, character: start }, end: { line, character: end } });
const edit = (line: number, start: number, end: number, newText: string) => ({ range: range(line, start, end), newText });

async function runRequest(name: string, method: string, uri: string, result: unknown, change?: () => void) {
  const before = sent(method, uri).length;
  const s = Ed.lsp.sessionOf(E.current);
  Ed.feedKey(`<cmd:${name}>`);
  await until(() => sent(method, uri).length > before, method);
  change?.();
  const req = sent(method, uri).at(-1)!;
  await s.conn.request('test/reply', { method, result }, { timeout: 5000 });
  await Ed.whenIdle();
  return req;
}

for (const nested of [false, true]) test(`list LSP uses the ${nested ? 'containing logical body' : 'real file'} with checked occurrence-only edits`, async () => {
  const first = 'outside';
  const document = `${first}\r\n😀ab tail\r\nother`;
  const raw = nested ? `prose\r\n\r\n> - ~~~scheme\r\n>   ${document.replaceAll('\r\n', '\r\n>   ')}\r\n>   ~~~\r\n\r\nend` : document;
  const path = put(nested ? 'nested.md' : 'ordinary.js', raw), source = L.call('find-file', [path]);
  source.pt = 0; // LSP must use the list caret, not this window's caret.
  const physical = raw.indexOf('😀');
  const list = L.call('compose-excerpts', [`LSP-${nested}`, L.list('head\n', [source, physical + 1, physical + '😀ab tail'.length + 1], '\n---\n',
    [source, physical + 1, physical + '😀ab tail'.length + 1])]);
  Ed.setWindowBuffer(list);
  list.pt = 'head\n😀ab'.length;
  await command('eglot');
  const uri = nested ? undefined : pathToFileURL(path).href;
  const opened = () => sent('textDocument/didOpen', uri).findLast(m => m.textDocument?.text === document)?.textDocument;
  await until(opened, 'appropriate full document opened');
  const doc = opened()!;
  if (nested) {
    assert.notEqual(doc.uri, pathToFileURL(path).href);
    assert.equal(doc.languageId, 'scheme');
  } else assert.equal(doc.uri, uri);
  assert.ok(sent('textDocument/didOpen').every(m => !m.textDocument?.text?.includes('\n---\n')));

  const req = await runRequest('eldoc', HOVER, doc.uri, { contents: 'hover from analysis' });
  assert.deepEqual(req.position, { line: 1, character: 4 });
  assert.match(E.echo, /hover from analysis/);
  assert.equal(source.pt, 0);

  const item = (extra: ReturnType<typeof edit>[]) => ({ label: 'abacus', textEdit: edit(1, 2, 4, 'abacus'), additionalTextEdits: extra });
  await runRequest('completion-at-point', COMPLETION, doc.uri, [item([edit(0, 0, 0, 'BAD')])]);
  assert.equal(E.corfu?.cands[0].text, 'abacus');
  await command('corfu-insert');
  assert.match(E.echo, /outside .*excerpt range/i);
  assert.equal(source.text, raw);

  await runRequest('completion-at-point', COMPLETION, doc.uri, [item([edit(1, 0, 0, 'x')])]);
  await command('corfu-insert');
  assert.equal(source.text, raw.replace('😀ab tail', 'x😀abacus tail'), E.echo);
  assert.equal(list.text, 'head\nx😀abacus tail\n---\nx😀abacus tail');
  assert.equal(list.pt, 'head\nx😀abacus'.length);
  assert.equal(readFileSync(path, 'utf8'), raw);

  await command('undo');
  assert.equal(source.text, raw, E.echo);
  list.pt = 'head\n😀ab'.length;
  const action = (changes: Record<string, unknown>) => [{ title: 'Fix', kind: 'quickfix', edit: { changes } }];
  await runRequest('eglot-code-action-quickfix', ACTION, doc.uri, action({
    [doc.uri]: [edit(1, 2, 4, 'changed')], 'file:///other-target.js': [edit(0, 0, 0, 'BAD')],
  }));
  assert.match(E.echo, /targets another document/i);
  assert.equal(source.text, raw);

  await runRequest('eglot-code-action-quickfix', ACTION, doc.uri, action({ [doc.uri]: [edit(1, 2, 4, 'changed')] }),
    () => { list.pt = list.text.lastIndexOf('ab') + 2; });
  assert.match(E.echo, /point|occurrence.*changed/i);
  assert.equal(source.text, raw);

  list.pt = 'head\n😀ab'.length;
  await runRequest('eglot-code-action-quickfix', ACTION, doc.uri, action({ [doc.uri]: [edit(1, 1, 4, 'BAD')] }));
  assert.match(E.echo, /invalid UTF-16/i);
  assert.equal(source.text, raw);

  await runRequest('eglot-code-action-quickfix', ACTION, doc.uri, action({ [doc.uri]: [edit(1, 2, 4, 'new\r\nline')] }));
  const replacement = nested ? '😀new\r\n>   line tail' : '😀new\r\nline tail';
  assert.equal(source.text, raw.replace('😀ab tail', replacement), E.echo);
  assert.equal(list.text, `head\n${replacement}\n---\n${replacement}`);
  assert.equal(readFileSync(path, 'utf8'), raw);
});

for (const nested of [false, true]) test(`LSP snippet completion keeps the third ${nested ? 'projected fence' : 'raw'} hit for the next key`, async () => {
  const hitText = '(ab trailer)', body = `outside\r\n${hitText}\r\nother`;
  const raw = nested ? `prose\r\n\r\n> - ~~~scheme\r\n>   ${body.replaceAll('\r\n', '\r\n>   ')}\r\n>   ~~~\r\n` : body;
  const path = put(nested ? 'third-lsp-hit.md' : 'third-lsp-hit.js', raw), source = L.call('find-file', [path]);
  const start = raw.indexOf(hitText), hit = [source, start + 1, start + hitText.length + 1];
  const list = L.call('compose-excerpts', [`Third LSP hit ${nested}`, L.list(hit, '|', hit, '|', hit)]);
  Ed.setWindowBuffer(list);
  L.evalText('(evil-emacs-state)');
  list.pt = list.text.lastIndexOf('ab') + 2;
  await command('eglot');
  const opened = () => sent('textDocument/didOpen').findLast(m => m.textDocument?.text === body)?.textDocument;
  await until(opened, 'document for third hit opened');
  const req = await runRequest('completion-at-point', COMPLETION, opened()!.uri, [{
    label: 'abcd', insertTextFormat: 2, textEdit: edit(1, 1, 3, 'abcd\r\nef${1:gh}$0ij'),
    additionalTextEdits: [edit(1, 0, 1, 'x(')],
  }]);
  assert.deepEqual(req.position, { line: 1, character: 3 });
  assert.equal(E.corfu?.cands[0].text, 'abcd');
  await command('corfu-insert');
  const beforeCaret = `x(abcd\r\n${nested ? '>   ' : ''}efgh`, afterCaret = 'ij trailer)';
  const completed = beforeCaret + afterCaret;
  const copies = (hit: string) => Array(3).fill(hit).join('|');
  assert.equal(source.text, raw.replace(hitText, completed), E.echo);
  assert.equal(list.text, copies(completed));
  const expectedPoint = copies(completed).lastIndexOf(beforeCaret) + beforeCaret.length;
  const completionPoint = list.pt, completionWindowPoint = E.sel.pt;
  Ed.feedKey('Z');
  await Ed.whenIdle();
  const typed = beforeCaret + 'Z' + afterCaret;
  assert.deepEqual({ completionPoint, completionWindowPoint, text: source.text, display: list.text, point: list.pt }, {
    completionPoint: expectedPoint, completionWindowPoint: expectedPoint,
    text: raw.replace(hitText, typed), display: copies(typed), point: expectedPoint + 3,
  });
  assert.equal(readFileSync(path, 'utf8'), raw);
});
