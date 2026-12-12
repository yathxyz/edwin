import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { renameSync, writeFileSync } from 'node:fs';
import { bodyProject } from './lsp-body-project.mts';
import { FAKE } from './lsp-xref-server.mts';
import type { Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, trace, close, command } = await bodyProject(mode);
after(close);
const answers = put('answers.json', '{}');
Ed.lsp.define('write-test', ['js-mode'], [process.execPath, put('server.cjs', FAKE), put('log', ''), answers,
  JSON.stringify({ renameProvider: true })]);
const ref = (b: Edwin) => L.call('document-ref', [b]);
const apply = (docs: unknown[], plans: unknown[]) => L.call('document-edits-apply!', [docs, plans]);
const state = (b: Edwin) => [b.ver, b.text, b.modified,
  (globalThis as typeof globalThis & { EdHistory: { nodes(b: Edwin): { id: number }[] } }).EdHistory.nodes(b).map(n => n.id)];
async function open(name: string, text: string) {
  const b = L.call('find-file', [put(name, text)]);
  await Ed.lsp.ready(Ed.lsp.sessionOf(b));
  return b;
}

test('raw transaction publishes disjoint one-based plans, leaves disk unsaved and links undo across owners', async () => {
  const b = await open('raw-b.js', 'b'), a = await open('raw-a.js', '😀 hi there');
  assert.deepEqual(apply([ref(a), ref(b)], [[[4, 6, 'hello'], [7, 12, 'world']], [[1, 2, 'two']]]), [3, 2]);
  assert.deepEqual([a.text, b.text], ['😀 hello world', 'two']);
  assert.equal(Ed.host.files.read(a.file), '😀 hi there');
  Ed.setWindowBuffer(b); await command('undo');
  assert.deepEqual([a.text, b.text], ['😀 hi there', 'b']);
});

test('a forged, cross-session, stale, malformed or protected no-op second plan never writes or opens undo', async () => {
  const b = await open('invalid-b.js', '😀abc'), a = await open('invalid-a.js', 'a');
  put('other/.git/HEAD', 'ref: refs/heads/test');
  const other = await open('other/c.js', 'c');
  Ed.setWindowBuffer(a);
  const docs = [ref(a), ref(b)], ok = [[1, 2, 'A']];
  const refused = (ds: unknown[], second: unknown, why: RegExp) => {
    const before = [a, b, other].map(state);
    assert.throws(() => apply(ds, [ok, second]), why);
    assert.deepEqual([a, b, other].map(state), before);
  };
  refused([docs[0], b], [], /language document/i);
  refused([docs[0], ref(other)], [], /mixed sessions/i);
  refused([docs[0], docs[0]], [], /twice/i);
  refused(docs, [[2, 3, '']], /UTF-16/);
  refused(docs, [[4, 5, 'x'], [3, 4, 'y']], /sorted/);
  refused(docs, [[3, 4, '\ud800']], /UTF-16/);
  Ed.setWindowBuffer(b); L.evalText("(put-text-property 3 4 'read-only #t)"); Ed.setWindowBuffer(a);
  refused(docs, [[1, 6, b.text]], /read.only|protected/i);
  Ed.applyOps(b, [[0, 0, 'z']]); Ed.applyOps(b, [[0, 1, '']]);
  refused(docs, [], /changed/);
});

test('host-issued plans cannot be split or reassociated; a late protection on the unchanged target refuses both', async () => {
  const b = await open('reply-b.js', 'stay'), a = await open('reply-a.js', 'go');
  const edit = (end: number, newText: string) => ({ range: { start: { line: 0, character: 0 }, end: { line: 0, character: end } }, newText });
  writeFileSync(answers, JSON.stringify({ 'textDocument/rename': { result: { changes: {
    [Ed.lsp.uri(a.file)]: [edit(2, 'went')], [Ed.lsp.uri(b.file)]: [edit(4, 'stay')],
  } } } }));
  const page = await Ed.callWithEditorIO(L.intern('language-request'), [ref(a), L.intern('rename'), ['whatever']]);
  const [documents, plans] = page[1][0], before = [state(a), state(b)];
  assert.throws(() => apply([documents[0]], [plans[0]]), /in full/);
  assert.throws(() => apply([ref(a), ref(b)], plans), /receipt/);
  assert.throws(() => apply(documents, [plans[0], []]), /receipt/);
  assert.deepEqual([state(a), state(b)], before);
  L.set('late-noop-buffer', b);
  L.evalText(`(define (protect-noop start end) (with-current-buffer late-noop-buffer (put-text-property 1 5 'read-only #t)))
    (add-hook! 'before-change-functions protect-noop)`);
  try { assert.throws(() => apply(documents, plans), /read.only|protected/i); }
  finally { L.evalText("(remove-hook! 'before-change-functions protect-noop)"); }
  assert.deepEqual([state(a), state(b)], before);
});

test('a byte-identical unsent ABA of an empty wire target is not the held revision', async () => {
  const b = await open('aba-b.js', 'same'), a = await open('aba-a.js', 'same');
  const before = state(a), version = b.ver;
  writeFileSync(answers, JSON.stringify({ 'textDocument/rename': { result: { changes: {
    [Ed.lsp.uri(a.file)]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, newText: 'other' }],
    [Ed.lsp.uri(b.file)]: [],
  } } } }));
  trace.onSend = m => {
    if (m.method !== 'textDocument/rename') return;
    Ed.applyOps(b, [[0, 0, '!']]); Ed.applyOps(b, [[0, 1, '']]);
  };
  try {
    await assert.rejects(Ed.callWithEditorIO(L.intern('language-request'), [ref(a), L.intern('rename'), ['name']]), /aba-b\.js has changed/);
  } finally { delete trace.onSend; }
  assert.equal(b.ver, version + 2); assert.equal(b.text, 'same');
  assert.deepEqual(state(a), before);
});

for (const atHook of [false, true]) test(`cancelling a task ${atHook ? 'in a hook' : 'after its reply'} retires its issued write`, async () => {
  const b = await open(`cancel-write-${atHook}.js`, 'original'), before = state(b);
  const task = L.call('%language-task', []), cancel = () => L.call('%language-cancel!', [task]);
  writeFileSync(answers, JSON.stringify({ 'textDocument/rename': { result: { changes: {
    [Ed.lsp.uri(b.file)]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } }, newText: 'changed' }],
  } } } }));
  const page = await Ed.callWithEditorIO(L.intern('language-request'), [ref(b), L.intern('rename'), ['changed', task]]);
  const [documents, plans] = page[1][0], previous = Ed.hooks.checkEdit;
  if (atHook) Ed.hooks.checkEdit = cancel; else cancel();
  try { assert.throws(() => apply(documents, plans), /cancel|changed|stale|retired/i); }
  finally { Ed.hooks.checkEdit = previous; }
  assert.deepEqual(state(b), before);
});

test('losing a privileged server’s trust or a no-op file’s identity inside a hook invalidates the transaction', async () => {
  const root = put('privileged/.git/HEAD', 'ref: refs/heads/test').slice(0, -'/.git/HEAD'.length);
  const key = `project-trust:${root}`;
  Ed.host.storage.set(key, 'yes'); // toolFor launches a project-privileged server.
  const b = await open('privileged/b.js', 'same'), a = await open('privileged/a.js', 'edit');
  const docs = [ref(a), ref(b)], plans = [[[1, 5, 'changed']], [[1, 5, 'same']]], before = [state(a), state(b)];
  const old = Ed.hooks.checkEdit;
  try {
    Ed.hooks.checkEdit = () => Ed.host.storage.set(key, 'no');
    assert.throws(() => apply(docs, plans), /trust/);
    assert.deepEqual([state(a), state(b)], before);
    Ed.host.storage.set(key, 'yes');
    const replacement = put('replacement', 'same');
    Ed.hooks.checkEdit = () => renameSync(replacement, b.file);
    assert.throws(() => apply(docs, plans), /changed on disk/);
    assert.deepEqual([state(a), state(b)], before);
  } finally { Ed.hooks.checkEdit = old; Ed.host.storage.remove(key); }
});

test('a narrowed focused document replaces a range with longer text through the checked fence writer', async () => {
  const note = L.call('find-file', [put('narrow.md', '> ~~~js\n> abc def\n> ~~~\n')]);
  note.pt = note.text.indexOf('abc') + 1;
  await command('markdown-edit-code-body');
  const view = E.current;
  assert.equal(view.text, 'abc def');
  await command('eglot');
  await Ed.lsp.ready(Ed.lsp.sessionOf(view));
  view.pt = 1;
  L.call('narrow-to-region', [2, 4]);
  const pin = ref(view), before = state(note);
  assert.throws(() => apply([pin], [[[1, 4, 'abX']]]), /accessible/);
  assert.deepEqual(state(note), before);
  assert.deepEqual(apply([pin], [[[2, 4, 'BC!']]]), [1, 1]);
  assert.equal(note.text, '> ~~~js\n> aBC! def\n> ~~~\n');
  await command('undo'); assert.equal(note.text, '> ~~~js\n> abc def\n> ~~~\n');
});

test('a raw plan cannot escape a cold Markdown body to edit another open document', async () => {
  const js = await open('elsewhere.js', 'intact'), pin = ref(js);
  const note = L.call('find-file', [put('cold.md', 'intro\n```js\ninside\n```\n')]);
  note.pt = note.text.indexOf('inside');
  const before = state(js), original = note.text, scan = Ed.hooks.fenceBody;
  // Neither phase may parse on the caller's turn, even to decide a refusal.
  note._mdf = undefined;
  try {
    for (const cold of [true, false]) {
      if (!cold) assert.equal(scan(note, note.pt).lang, 'js');
      Ed.hooks.fenceBody = () => { throw Error('unexpected parse on the write path'); };
      assert.throws(() => apply([pin], [[[1, 2, 'X']]]), /fence|excerpt|surface/i);
      assert.deepEqual(state(js), before);
      assert.equal(note.text, original);
    }
  } finally { Ed.hooks.fenceBody = scan; }
});
