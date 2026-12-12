import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { bodyProject } from './lsp-body-project.mts';
import { FAKE } from './lsp-xref-server.mts';
import type { Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, close, command, until, sent } = await bodyProject(mode);
after(close);
const answers = put('answers.json', '{}');
Ed.lsp.define('write-bounds', ['js-mode'], [process.execPath, put('server.cjs', FAKE), put('log', ''), answers,
  JSON.stringify({ renameProvider: true, documentFormattingProvider: true })]);
const ref = (b: Edwin) => L.call('document-ref', [b]);
const apply = (b: Edwin, plan: unknown[]) => L.call('document-edits-apply!', [[ref(b)], [plan]]);
const request = (b: Edwin, kind: string, args: unknown[]) => Ed.callWithEditorIO(L.intern('language-request'), [ref(b), L.intern(kind), args]);
async function file(name: string, text: string) {
  const b = L.call('find-file', [put(name, text)]);
  await Ed.lsp.ready(Ed.lsp.sessionOf(b));
  return b;
}
async function fence(name: string, text: string, prefix = '> ') {
  const opened = sent('textDocument/didOpen').length;
  const note = L.call('find-file', [put(name, `${prefix}~~~js\n${prefix}${text.replaceAll('\n', '\n' + prefix)}\n${prefix}~~~\n`)]);
  note.pt = note.text.indexOf('\n') + 1 + prefix.length;
  await command('markdown-edit-code-body');
  const view = E.current;
  assert.equal(view.text, text);
  await command('eglot');
  await until(() => sent('textDocument/didOpen').length > opened, 'fence document');
  return { note, view };
}
const origin = { line: 0, character: 0 };
const insert = (newText: string) => ({ range: { start: origin, end: origin }, newText });

test('rename refuses excessive original edit rows before issuing even a no-op plan', async () => {
  const b = await file('empty.js', 'word');
  writeFileSync(answers, JSON.stringify({ 'textDocument/rename': { result: { changes: {
    [Ed.lsp.uri(b.file)]: Array(2049).fill(insert('')),
  } } } }));
  await assert.rejects(request(b, 'rename', ['newName']), /too many|more than .* edits/i);
  assert.equal(b.modified, false);
});

test('direct document plan rejects excessive empty edits without reading any row', async () => {
  const b = await file('empty-direct.js', 'word'), rows = Array(2049).fill([1, 1, '']);
  Object.defineProperty(rows, 0, { get() { throw Error('read a row of an oversized plan'); } });
  assert.throws(() => apply(b, rows), /too many|more than .* edits/i);
  assert.equal(b.modified, false);
  const c = await file('empty-other.js', 'more');
  rows.length = 2048;
  assert.throws(() => L.call('document-edits-apply!', [[ref(b), ref(c)], [rows, [[1, 1, '']]]]), /too many|more than .* edits/i);
});

test('formatting refuses an excessive row count before materializing line arrays', async () => {
  const { note, view } = await fence('format-rows.md', 'x');
  const text = '\n'.repeat(1024 * 1024);
  writeFileSync(answers, JSON.stringify({ 'textDocument/formatting': { result: [insert(text)] } }));
  const page = await request(view, 'formatting', []), [ds, plans] = page[1][0];
  const original = String.prototype.matchAll;
  try {
    String.prototype.matchAll = function (pattern) {
      if (String(this) === text) throw Error('started materializing formatter rows');
      return original.call(this, pattern);
    };
    assert.throws(() => L.call('document-edits-apply!', [ds, plans]), /too many.*rows|row budget/i);
  } finally { String.prototype.matchAll = original; }
  assert.equal(note.modified, false);
});

test('projected replacement accounts for hidden physical prefixes before splitting', async () => {
  const { note, view } = await fence('projection-budget.md', 'word');
  // Fits the logical budget and has only three lines. The two hidden quote prefixes do not fit.
  const text = 'x'.repeat(2 * 1024 * 1024 - 2) + '\n\n';
  const original = String.prototype.split;
  try {
    String.prototype.split = new Proxy(original, { apply(target, receiver, args) {
      if (String(receiver) === text) throw Error('split oversized physical replacement');
      return Reflect.apply(target, receiver, args);
    } });
    assert.throws(() => apply(view, [[2, 2, text]]), /budget|too large/i);
  } finally { String.prototype.split = original; }
  assert.equal(note.modified, false);
});

test('formatter refuses a physically oversized insertion before building even a short row table', async () => {
  const { view } = await fence('format-growth.md', 'x');
  const text = 'y'.repeat(2 * 1024 * 1024 - 2) + '\n\n';
  writeFileSync(answers, JSON.stringify({ 'textDocument/formatting': { result: [insert(text)] } }));
  const page = await request(view, 'formatting', []), [ds, plans] = page[1][0];
  const original = String.prototype.matchAll;
  try {
    String.prototype.matchAll = function (pattern) {
      if (String(this) === text) throw Error('allocated rows before counting hidden prefixes');
      return original.call(this, pattern);
    };
    assert.throws(() => L.call('document-edits-apply!', [ds, plans]), /too large|budget/i);
  } finally { String.prototype.matchAll = original; }
  assert.equal(view.text, 'x');
});

test('formatting checks its actual normalized EOL, not the raw wire text', async () => {
  const { view } = await fence('normalized.md', 'x\ny');
  writeFileSync(answers, JSON.stringify({ 'textDocument/formatting': { result: [
    { range: { start: origin, end: { line: 0, character: 1 } }, newText: '\r' },
  ] } }));
  const page = await request(view, 'formatting', []), [ds, plans] = page[1][0];
  L.call('document-edits-apply!', [ds, plans]);
  assert.equal(view.text, '\n\ny');
});

test('ordinary backend checks each original removal before joining adjacent edits', async () => {
  const b = await file('original.js', '\rX'), ver = b.ver;
  assert.throws(() => Ed.applyWorkspaceOps([{ b, ops: [[1, 'Y', '\n'], [0, '\r', 'a']] }], b), /no longer matches/);
  assert.equal(b.ver, ver);
  Ed.applyWorkspaceOps([{ b, ops: [[1, 'X', '\n'], [0, '\r', 'a']] }], b);
  assert.equal(b.text, 'a\n');
  await command('undo'); assert.equal(b.text, '\rX');
});

for (const mapped of [false, true]) {
  const surface = mapped ? 'fence' : 'file';
  test(`${surface}: adjacent original ranges may remove a transient CRLF`, async () => {
    const b = mapped ? (await fence('transient.md', '\rX', '')).view : await file('transient.js', '\rX');
    apply(b, [[1, 2, 'a'], [2, 3, '\n']]);
    assert.equal(b.text, 'a\n');
    await command('undo'); assert.equal(b.text, '\rX');
  });
  test(`${surface}: the final CRLF can span adjacent edits, but not an untouched outer neighbor`, async () => {
    const b = mapped ? (await fence('edges.md', 'xy\nz')).view : await file('edges.js', 'xy\nz');
    const ver = b.ver;
    assert.throws(() => apply(b, [[1, 2, 'a'], [2, 3, '\r']]), /CRLF/);
    assert.equal(b.ver, ver); assert.equal(b.text, 'xy\nz');
    apply(b, [[1, 2, '\r'], [2, 3, '\n']]);
    assert.equal(b.text, '\r\n\nz');
  });
}
