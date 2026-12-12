import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { bodyProject } from './lsp-body-project.mts';
import { FAKE } from './lsp-xref-server.mts';

const { Ed, L, put, close, sent } = await bodyProject(process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct');
after(close);
const answers = put('answers.json', '{}');
Ed.lsp.define('write-registry', ['js-mode'], [process.execPath, put('server.cjs', FAKE), put('log', ''), answers,
  JSON.stringify({ renameProvider: true, codeActionProvider: true })]);

test('one-file rename and empty code actions do not enumerate or cap unrelated open documents', async () => {
  const b = L.call('find-file', [put('current.js', 'a')]), session = Ed.lsp.sessionOf(b);
  await Ed.lsp.ready(session);
  for (let i = 0; i < 1000; i++) Ed.visit(put(`${i}.js`, 'a'), false);
  assert.equal(sent('textDocument/didOpen').length, 1001);
  writeFileSync(answers, JSON.stringify({ 'textDocument/codeAction': { result: [] }, 'textDocument/rename': { result: {
    changes: { [Ed.lsp.uri(b.file)]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'B' }] },
  } } }));
  const doc = L.call('document-ref', [b]), request = (kind: string, args: unknown[]) =>
    Ed.callWithEditorIO(L.intern('language-request'), [doc, L.intern(kind), args]);
  const actions = await request('codeAction', [L.call('%language-selection-check', [])]);
  assert.deepEqual(actions[1], []);
  // Even with the numeric cap removed, a full-session walk per request is not a bounded lookup.
  const buffers = session.buffers, iterator = buffers[Symbol.iterator];
  buffers[Symbol.iterator] = () => { throw Error('enumerated unrelated documents'); };
  try {
    const page = await request('rename', ['B']), [documents, plans] = page[1][0];
    assert.deepEqual(L.call('document-edits-apply!', [documents, plans]), [1, 1]);
    assert.equal(b.text, 'B');
  } finally { buffers[Symbol.iterator] = iterator; }
});
