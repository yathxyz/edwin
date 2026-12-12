import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { bodyProject } from './lsp-body-project.mts';
import { FAKE } from './lsp-xref-server.mts';
import type { Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, close, command, sent, until } = await bodyProject(mode);
after(close);
const answers = put('answers.json', '{}');
Ed.lsp.define('write-site', ['js-mode', 'markdown-mode'], [process.execPath, put('server.cjs', FAKE), put('log', ''), answers,
  JSON.stringify({ renameProvider: true })]);
put('foreign/.git/HEAD', 'ref: refs/heads/test');
async function open(name: string, text: string) {
  const b = L.call('find-file', [put(name, text)]);
  await Ed.lsp.ready(Ed.lsp.sessionOf(b));
  return b;
}
const ref = (b: Edwin, offset = b.pt) => L.call('document-ref', [b, offset + 1]);
const edit = (pin: Edwin) => L.call('document-edits-apply!', [[pin], [[[1, 2, 'X']]]]);
const refusal = /workspace|project|surface|projection|excerpt|fence|window|command|context/i;

for (const spoof of [false, true]) test(`a lone foreign pin has no write authority (set-buffer: ${spoof})`, async () => {
  const b = await open(`foreign/target-${spoof}.js`, 'foreign'), a = await open(`owner-${spoof}.js`, 'owner');
  const pin = ref(b);
  if (spoof) L.call('set-buffer', [b]);
  try {
    assert.equal(E.sel.buffer, a);
    assert.throws(() => edit(pin), refusal);
    assert.equal(b.text, 'foreign');
  } finally { Ed.setWindowBuffer(a); }
});

test('changing the selected buffer inside a command does not change its initiating workspace', async () => {
  const b = await open('foreign/switched.js', 'target');
  await open('issuer.js', 'issuer');
  L.set('write-site-foreign', b);
  L.evalText(`(define-command (write-site-switch)
    (interactive) (switch-to-buffer write-site-foreign)
    (document-edits-apply! (vector (document-ref write-site-foreign)) (vector (vector (vector 1 2 "X")))))`);
  await command('write-site-switch');
  assert.equal(E.sel.buffer, b);
  assert.equal(b.text, 'target', E.echo);
  assert.match(E.echo, refusal);
});

test('a single off-current same-workspace target is admitted, but not after the issuing selection changes during a hook', async () => {
  const b = await open('offcurrent.js', 'target'), foreign = await open('foreign/hook.js', 'foreign');
  const a = await open('hook-issuer.js', 'issuer'), pin = ref(b), old = Ed.hooks.checkEdit;
  try {
    Ed.hooks.checkEdit = () => Ed.setWindowBuffer(foreign);
    assert.throws(() => edit(pin), refusal);
    assert.equal(b.text, 'target');
  } finally { Ed.hooks.checkEdit = old; Ed.setWindowBuffer(a); }
  assert.deepEqual(edit(ref(b)), [1, 1]);
  assert.equal(b.text, 'Xarget');
});

for (const attached of [false, true]) test(`a prose pin cannot override the displayed list caret in a fence (reader: ${attached})`, async () => {
  const raw = 'prose\n```js\ncode\n```\n', source = await open(`caret-${attached}.md`, raw);
  const list = L.call('compose-excerpts', [`write-site-${attached}`, L.list([source, 1, raw.length + 1])]);
  Ed.setWindowBuffer(list);
  list.pt = raw.indexOf('code') + 1;
  if (attached) {
    await command('eglot');
    await until(() => sent('textDocument/didOpen').some(m => m.textDocument?.text === 'code'), 'fence didOpen');
  }
  const prose = ref(list, 1);
  assert.throws(() => edit(prose), refusal);
  const before = sent('textDocument/rename').length;
  await assert.rejects(Ed.callWithEditorIO(L.intern('language-request'), [prose, L.intern('rename'), ['name']]), refusal);
  assert.equal(sent('textDocument/rename').length, before);
  assert.equal(source.text, raw);
});

test('an unattached fence gap is not a raw list pin for a write from prose', async () => {
  const raw = 'prose\n```js\ncode\n```\n', source = await open('unattached.md', raw);
  const list = L.call('compose-excerpts', ['write-site-no-reader', L.list([source, 1, raw.length + 1])]);
  Ed.setWindowBuffer(list); list.pt = 1;
  await command('eglot'); // Prepare the actual prose surface, not a fence reader.
  assert.throws(() => edit(ref(list, raw.indexOf('code'))), refusal);
  assert.equal(source.text, raw);
  assert.deepEqual(edit(ref(list, 2)), [1, 1]); // Different gap, same projection.
  assert.equal(source.text, 'X' + raw.slice(1));
});

test('issued plans retain the requesting window through deferred redemption', async () => {
  const other = await open('foreign/receipt.js', 'other'), a = await open('receipt.js', 'original');
  writeFileSync(answers, JSON.stringify({ 'textDocument/rename': { result: { changes: { [Ed.lsp.uri(a.file)]: [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'X' },
  ] } } } }));
  const page = await Ed.callWithEditorIO(L.intern('language-request'), [ref(a), L.intern('rename'), ['name']]);
  const [documents, plans] = page[1][0];
  Ed.setWindowBuffer(other); L.call('set-buffer', [a]);
  try {
    assert.throws(() => L.call('document-edits-apply!', [documents, plans]), refusal);
    assert.equal(a.text, 'original');
  } finally { Ed.setWindowBuffer(a); }
});
