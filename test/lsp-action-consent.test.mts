import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { bodyProject } from './lsp-body-project.mts';
import { FAKE } from './lsp-xref-server.mts';
import type { Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, trace, sent, until, close } = await bodyProject(mode);
after(close);
const server = put('server.cjs', FAKE), run = 'workspace/executeCommand', change = 'textDocument/didChange';
const state = (b: Edwin) => [b.text, b.ver, b.modified,
  (globalThis as typeof globalThis & { EdHistory: { nodes(b: Edwin): { id: number }[] } }).EdHistory.nodes(b).map(n => n.id)];

// A harmless stand-in command; the only observable execution is its RPC request.
async function setup(name: string, changeKind = 1, replacement = 'new') {
  put(`${name}/.git/HEAD`, 'ref: refs/heads/test');
  const path = put(`${name}/target.js`, 'old'), uri = Ed.lsp.uri(path), method = 'textDocument/codeAction';
  const answers = put(`${name}/answers`, JSON.stringify({ [method]: { result: [{ title: 'Inspect', kind: 'quickfix',
    edit: { changes: { [uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: replacement }] } },
    command: { command: 'test.inspect' } }] } }));
  Ed.lsp.define('inspector', ['js-mode'], [process.execPath, server, put(`${name}/log`, ''), answers,
    JSON.stringify({ textDocumentSync: { openClose: true, change: changeKind }, codeActionProvider: true,
      executeCommandProvider: { commands: ['test.inspect'] } })]);
  const b = L.call('find-file', [path]); await Ed.lsp.ready(Ed.lsp.sessionOf(b));
  const origin = L.call('find-file', [put(`${name}/origin.js`, 'origin')]);
  await Ed.lsp.ready(Ed.lsp.sessionOf(origin));
  const start = () => Ed.feedKey('<cmd:eglot-code-action-quickfix>');
  const question = () => until(() => E.prompt?.includes('run its command test.inspect?'), 'fresh command confirmation');
  const done = async () => { await until(() => !E.running, 'quick fix to finish'); await Ed.whenIdle(); };
  const accept = async () => { start(); await question(); Ed.feedKey('y', true); await done(); };
  return { b, origin, uri, method, start, question, done, accept };
}

for (const input of ['typeahead', 'Scheme', 'denial']) {
  test(`${input}: no command or attached edit without a fresh affirmative device answer`, async () => {
    const { b, origin, method, start, question, done } = await setup(input);
    const before = [state(b), state(origin)], count = sent(run).length;
    try {
      if (input === 'typeahead') trace.onSend = m => { if (m.method === method) Ed.feedKey('y', true); };
      start();
      if (input !== 'typeahead') {
        await question();
        if (input === 'Scheme') L.call('unread-editor-key!', ['y', true]);
        else Ed.feedKey('n', true);
      } else await until(() => sent(method, Ed.lsp.uri(origin.file)).length > 0, 'quick fix request');
      await done();
    } finally { delete trace.onSend; }
    assert.equal(sent(run).length, count, E.echo);
    assert.deepEqual([state(b), state(origin)], before, 'no edit, modified flag or undo entry');
    assert.match(E.echo, input === 'denial' ? /nothing done/i : /fresh input/i);
  });
}

test('no change sync: refuse the attached edit of a noncurrent file before publication', async () => {
  const { b, origin, accept } = await setup('no-change', 0);
  const before = [state(b), state(origin)], count = sent(run).length;
  await accept();
  assert.deepEqual([state(b), state(origin)], before, E.echo);
  assert.equal(sent(run).length, count);
  assert.match(E.echo, /cannot sync/i);
});

test('a command-bearing edit cannot enlist an unapproved hook destination', async () => {
  const { b, origin, accept } = await setup('hook-target');
  const other = Ed.getBufferCreate('unpublished hook target');
  L.set('extra-action-target', other);
  Ed.setWindowBuffer(b);
  L.evalText(`(setq-local after-change-functions
                (list (lambda args (with-current-buffer extra-action-target (insert "!")))))`);
  Ed.setWindowBuffer(origin);
  const buffers = [b, origin, other], before = buffers.map(state), count = sent(run).length;
  await accept();
  assert.deepEqual(buffers.map(state), before, E.echo);
  assert.equal(sent(run).length, count);
  assert.match(E.echo, /unapproved|cannot sync/i);
});

test('no change sync: a genuine no-op attached edit needs no notification', async () => {
  const { b, uri, accept } = await setup('unchanged', 0, 'old');
  const before = state(b), count = sent(run).length;
  await accept();
  assert.equal(sent(run).length, count + 1, E.echo);
  assert.deepEqual(sent(change, uri), []);
  assert.deepEqual(state(b), before);
});

for (const lost of ['notification', 'incarnation', 'revision']) {
  test(`lost ${lost} while sending the published edit: report the edit but do not send its command`, async () => {
    const { b, origin, accept } = await setup(`lost-${lost}`);
    const conn = Ed.lsp.sessionOf(b).conn, notify = conn.notify, count = sent(run).length;
    let attempted = false;
    try {
      conn.notify = (method: string, params: unknown) => {
        if (method === change && !attempted) {
          attempted = true;
          if (lost === 'notification') throw new Error('test transport refused notification');
          notify(method, params);
          if (lost === 'incarnation') {
            L.evalText(`(with-current-buffer (get-buffer ${JSON.stringify(b.name)}) (eglot-mode 0) (eglot-mode 1))`);
          } else {
            // Same text after an intervening edit/undo, but the revision the server has is not current.
            Ed.applyOps(origin, [[0, 0, '!']]); Ed.applyOps(origin, [[0, 1, '']]); Ed.lsp.flush(origin);
          }
        } else notify(method, params);
      };
      await accept();
    } finally { conn.notify = notify; }
    assert.equal(attempted, true);
    assert.equal(sent(run).length, count, E.echo);
    assert.equal(b.text, 'new'); assert.equal(Ed.host.files.read(b.file), 'old');
    assert.match(E.echo, /edit applied, not saved; test\.inspect not sent/i);
    assert.doesNotMatch(E.echo, /edit is not applied/i);
    Ed.setWindowBuffer(b); Ed.undoStep(b); assert.equal(b.text, 'old');
  });
}
