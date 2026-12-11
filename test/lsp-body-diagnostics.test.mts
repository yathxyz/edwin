import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import type { Edwin } from './headless.mts';
import { bodyProject } from './lsp-body-project.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, sent, until, command, close } = await bodyProject(mode);
after(close);
Ed.lsp.timing.change = 60_000; // Flush via a request so a stale publish can be delivered before didChange.
Ed.lsp.timing.diagnostics = 15;
Ed.lsp.timing.restartDelay = 30;

const server = put('diagnostic-server.cjs', String.raw`
let input = Buffer.alloc(0);
const send = m => {
  const b = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...m }));
  process.stdout.write('Content-Length: ' + b.length + '\r\n\r\n');
  process.stdout.write(b);
};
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
    if (method === 'test/publish') send({ method: 'textDocument/publishDiagnostics', params });
    if (id !== undefined) send({ id, result: method === 'initialize' ? {
      capabilities: { hoverProvider: true, textDocumentSync: { openClose: true, change: 1 } },
    } : null });
  }
});
`);
Ed.lsp.define('fake-body-diagnostics', ['scheme-mode'], [process.execPath, server], null);

const fence = ' > ~~~scheme\r\n  >😀bad\r\n> \twarn\r\n >~~~\r\n';
const diagnostic = (line: number, character: number, endLine: number, endCharacter: number, message: string, severity = 1) => ({
  range: { start: { line, character }, end: { line: endLine, character: endCharacter } }, message, severity,
});
const placed = (b: Edwin) => Ed.lsp.diagnostics(b).map((d: { start: number; end: number; severity: number; message: string }) =>
  [d.start, d.end, d.severity, d.message]);
const counts = () => Ed.modelineFields(E.sel, Ed.windowState(E.sel), 1).extra;
const publish = (s: Edwin, uri: string, diagnostics: unknown[], version?: number) =>
  s.conn.request('test/publish', { uri, diagnostics, version }, { timeout: 5000 });
const focus = (b: Edwin, pt: number) => { Ed.setWindowBuffer(b); b.pt = pt; };
const bodyOpen = () => sent('textDocument/didOpen').at(-1)?.textDocument;
const assertNoVisit = (uri: string) => {
  const path = fileURLToPath(uri);
  assert.equal(existsSync(path), false);
  assert.ok(!E.buffers.some((b: Edwin) => b.file === path));
};

async function openNote(name: string) {
  Ed.deleteOtherWindows(E.sel);
  const note = L.call('find-file', [put(name, 'before\r\n\r\n' + fence + '\r\n' + fence)]);
  note.pt = note.text.indexOf('bad');
  await command('eglot');
  const session = Ed.lsp.sessionOf(note);
  assert.ok(session, E.echo);
  await Ed.lsp.ready(session);
  const doc = bodyOpen();
  assert.ok(doc, E.echo);
  return { note, doc, session };
}

test('body diagnostics map both endpoints into a note and every view of that occurrence', async t => {
  t.after(() => Ed.lsp.shutdownAll());
  const { note, doc, session } = await openNote('mapping.md');
  await command('markdown-edit-code-body');
  const view = E.current;
  assert.notEqual(view, note, E.echo);
  const other = Ed.makeFenceExcerpt(note, note.text.lastIndexOf('bad'), '*Other body*');
  assert.equal(doc.text, '😀bad\r\n\twarn');
  assert.equal(view.text, doc.text);
  assert.ok(!view.file);
  await publish(session, doc.uri, [
    diagnostic(0, 2, 1, 3, 'across rows'), diagnostic(1, 1, 1, 5, 'second row', 2),
    diagnostic(0, 1, 0, 2, 'split start'), diagnostic(0, 0, 0, 1, 'split end'),
    diagnostic(0, 4, 0, 6, 'middle of CRLF'), diagnostic(1, 0, 2, 0, 'after EOF'),
    diagnostic(1, 3, 0, 2, 'backwards'),
  ]);
  const twin = Ed.makeFenceExcerpt(note, note.text.indexOf('bad'), '*Same body*');
  const sourceExpected = () => {
    const bad = note.text.indexOf('bad'), warn = note.text.indexOf('warn');
    return [[bad, warn + 2, 1, 'across rows'], [warn, warn + 4, 2, 'second row']];
  };
  const logical = [[2, 10, 1, 'across rows'], [8, 12, 2, 'second row']];
  assert.deepEqual(placed(note), sourceExpected());
  assert.deepEqual(placed(view), logical);
  assert.deepEqual(placed(twin), logical);
  assert.deepEqual(placed(other), [], 'identical text in a different occurrence does not share diagnostics');
  assert.equal(sent('textDocument/didOpen', doc.uri).length, 1);

  for (const [b, pt] of [[note, note.text.indexOf('bad')], [view, 2], [twin, 2]] as const) {
    focus(b, pt);
    await command('forward-char');
    assert.equal(b.pt, pt + 1);
    assert.match(counts(), /\bE1 W1\b/);
    assert.equal(E.echo, 'error: across rows');
  }
  focus(note, 0); // The note's Flymake command works even outside any body.
  await command('flymake-goto-next-error');
  assert.equal(E.current, note); assert.equal(note.pt, note.text.indexOf('bad'));
  await command('flymake-goto-next-error');
  assert.equal(note.pt, note.text.indexOf('warn'));
  await command('flymake-goto-prev-error');
  assert.equal(note.pt, note.text.indexOf('bad'));
  assert.equal(sent('textDocument/didOpen').length, 1, 'source stepping never attaches the note');
  focus(note, 0);
  await command('flymake-show-buffer-diagnostics');
  const list = E.current;
  assert.match(list.text, /^mapping\.md\n +4:6 +error +across rows\n +5:4 +warning +second row\n$/);

  // Move the entire fence and remove some of a physical prefix without changing the logical document.
  Ed.applyOps(note, [[0, 0, 'intro\r\n']]);
  Ed.applyOps(note, [[note.text.indexOf('  >😀bad'), 2, '']]);
  assert.deepEqual(placed(note), sourceExpected());
  assert.deepEqual(placed(view), logical);
  assert.equal(sent('textDocument/didChange', doc.uri).length, 0);
  assert.throws(() => L.call('next-error', [1]), /code body location is no longer available/,
    'an old rendered row cannot navigate after the source changed');
  assert.equal(E.current, list);
  await until(() => /5:4 +error/.test(list.text), 'relocated diagnostics list');
  await command('next-error');
  assert.equal(E.current, note);
  assert.equal(note.pt, note.text.indexOf('bad'), 'next-error resolves the live source position');

  focus(twin, 2);
  await command('flymake-show-buffer-diagnostics');
  assert.match(E.current.text, /1:3 +error +across rows/);
  await command('flymake-goto-diagnostic');
  assert.equal(E.current, twin);
  assert.equal(twin.pt, 2);
  assert.ok(!twin.file);

  await command('flymake-show-project-diagnostics');
  assert.match(E.current.text, /^mapping\.md\n +5:4 +error +across rows\n +6:4 +warning +second row\n$/);
  await command('flymake-goto-diagnostic');
  assert.equal(E.current, note, 'project rows choose the real note, not a particular excerpt');
  assert.equal(note.pt, note.text.indexOf('bad'));
  assertNoVisit(doc.uri);
});

test('unsent edits, old/future versions, ambiguous publishes, restart and close do not leave stale diagnostics', async t => {
  t.after(() => Ed.lsp.shutdownAll());
  const { note, doc, session } = await openNote('lifetime.md');
  const view = Ed.makeFenceExcerpt(note, note.pt, '*Versioned body*');
  const initial = [diagnostic(0, 2, 0, 5, 'initial')];
  const edited = [diagnostic(0, 3, 0, 6, 'new snapshot')];
  const wrong = [diagnostic(0, 0, 0, 2, 'wrong snapshot')];
  await publish(session, doc.uri, initial, doc.version);
  assert.deepEqual(placed(view), [[2, 5, 1, 'initial']]);
  focus(view, 2);
  await command('flymake-show-buffer-diagnostics');
  Ed.applyOps(note, [[note.text.indexOf('bad'), 0, 'x']]);
  assert.deepEqual(placed(note), [], 'known old diagnostics are invalidated immediately');
  assert.deepEqual(placed(view), []);
  assert.throws(() => L.call('flymake-goto-diagnostic', []), /code body location is no longer available/,
    'an old row refuses before the list refreshes');
  assertNoVisit(doc.uri);
  assert.equal(sent('textDocument/didChange', doc.uri).length, 0);
  await publish(session, doc.uri, wrong, doc.version);
  await publish(session, doc.uri, wrong);
  assert.deepEqual(placed(view), [], 'cannot publish against the last sent text after an unsent edit');

  focus(note, note.text.indexOf('bad'));
  await command('eldoc');
  const change = sent('textDocument/didChange', doc.uri).at(-1)?.textDocument;
  assert.ok(change && doc.version !== undefined && change.version === doc.version + 1);
  await publish(session, doc.uri, edited, change.version);
  await publish(session, doc.uri, wrong, doc.version);
  await publish(session, doc.uri, [], change.version + 1);
  await publish(session, doc.uri, wrong);
  assert.deepEqual(placed(view), [[3, 6, 1, 'new snapshot']], 'only the exact sent version wins');

  session.proc.kill('KILL');
  await until(() => sent('textDocument/didOpen', doc.uri).length === 2, 'body reopened in the replacement process');
  assert.deepEqual(placed(note), [], 'restart clears diagnostics from the old process');
  await publish(session, doc.uri, edited); // Only the fresh didOpen version exists in this process.
  assert.deepEqual(placed(view), [[3, 6, 1, 'new snapshot']]);

  // Keep the project reachable in the same session through another live occurrence.
  focus(note, note.text.lastIndexOf('bad'));
  await command('eglot');
  const second = bodyOpen();
  assert.ok(second && second.uri !== doc.uri);
  focus(note, note.text.indexOf('bad'));
  L.call('eglot-mode', [-1]);
  await until(() => sent('textDocument/didClose', doc.uri).length === 1, 'didClose of the first occurrence');
  await publish(session, doc.uri, edited, doc.version);
  assert.deepEqual(placed(view), []);
  assert.deepEqual(placed(note), []);
  focus(note, note.text.lastIndexOf('bad'));
  await command('flymake-show-project-diagnostics');
  assert.equal(E.current.text, 'No diagnostics\n', 'a late publish on a retired URI is not a real-file diagnostic');
  assertNoVisit(doc.uri);
});

test('renaming a real file onto an idle body clears its diagnostics and closes it', async t => {
  t.after(() => Ed.lsp.shutdownAll());
  const { note, doc, session } = await openNote('collision.md');
  await publish(session, doc.uri, [diagnostic(0, 2, 0, 5, 'before collision')], doc.version);
  assert.match(counts(), /\bE1\b/);

  const sibling = fileURLToPath(doc.uri);
  renameSync(put('incoming.scm', 'real file\n'), sibling);
  await until(() => sent('textDocument/didClose', doc.uri).length === 1, 'collision to close the idle body', 1500);
  assert.doesNotMatch(counts(), /\bE1\b/);
  assert.deepEqual(placed(note), []);
  await publish(session, doc.uri.replace('file://', 'file://localhost'),
    [diagnostic(0, 2, 0, 5, 'after collision')], doc.version);
  assert.deepEqual(placed(note), [], 'late diagnostics cannot revive the retired overlay');
});

test('project diagnostics for an adjacent empty body visit the excerpt, not the closer', async t => {
  t.after(() => Ed.lsp.shutdownAll());
  Ed.deleteOtherWindows(E.sel);
  const note = L.call('find-file', [put('empty-body.md', 'Before\n\n> ```scheme\n> ```\nAfter\n')]);
  note.pt = note.text.indexOf('scheme');
  await command('markdown-edit-code-body');
  const view = E.current;
  assert.notEqual(view, note, E.echo);
  await command('eglot');
  const session = Ed.lsp.sessionOf(view);
  await Ed.lsp.ready(session);
  const doc = bodyOpen();
  assert.ok(doc, E.echo);
  assert.equal(doc.text, '');
  await publish(session, doc.uri, [diagnostic(0, 0, 0, 0, 'missing expression')]);
  assert.deepEqual(placed(view), [[0, 0, 1, 'missing expression']]);

  await command('flymake-show-project-diagnostics');
  assert.match(E.current.text, /error +missing expression/);
  await command('flymake-goto-diagnostic');
  assert.equal(E.current.name, view.name, 'the project row must not select the Markdown closer');
  assert.equal(view.pt, 0);
  assert.deepEqual(placed(note), [], 'there is no source diagnostic range in the closer');

  await command('flymake-show-project-diagnostics');
  await command('next-error');
  assert.equal(E.current.name, view.name, 'next-error also visits the logical body');
  assert.equal(view.pt, 0);
  assertNoVisit(doc.uri);
});
