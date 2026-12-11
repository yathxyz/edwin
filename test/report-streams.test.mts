import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

for (const mode of ['direct', 'gen'] as const) test(`read-only report streams (${mode})`, async t => {
  const { Ed, EdHost, L, EdHistory } = freshFrame(mode);
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const b = Ed.getBufferCreate('report subject'), sym = (name: string) => L.intern(name);
  Ed.setWindowBuffer(b);
  const open = (owner: Edwin, tag: string, ...args: unknown[]) => L.call('view-stream-open', [owner, [sym(tag), ...args]]);
  const close = (stream: Edwin) => L.call('view-stream-close!', [stream]);
  L.evalText('(define (report-read-page stream) (view-stream-next stream 1 4))');
  const next = (stream: Edwin) => Ed.callWithEditorIO(sym('report-read-page'), [stream]);

  await t.test('job pages expose only listed metadata in scope, never output or a mutable handle', async t => {
    const gate = Promise.withResolvers<void>();
    const start = (name: string, owner: Edwin, hidden = false) => Ed.jobs.start({ name, owner, private: hidden }, () => gate.promise);
    const mine = start('mine', b), other = start('other', Ed.getBufferCreate('other owner'));
    start('secret', b, true);
    const remote = { id: 33, name: 'mirror', state: 'running', kind: 'work', foreground: false,
      owner: { buffer: 'remote', name: b.name }, elapsed: 1, progress: null };
    const peer = { buffer: () => b, request: () => assert.fail('requested remote job output or control') };
    Ed.jobs.syncPeer([remote], peer);
    const listing = t.mock.method(Ed.jobs, 'list', () => assert.fail('materialized the full list'));
    Object.defineProperty(mine, 'output', { get() { assert.fail('read job output'); } });
    try {
      assert.throws(() => open(b, 'jobs', other));
      const names = async (owner: Edwin) => {
        const s = open(owner, 'jobs'), found = [];
        try {
          for (;;) {
            const [rows, cont] = await next(s);
            if (owner === false && cont) assert.equal(rows.length, 1, 'private work must not occupy a page');
            for (const [id, rev, data] of rows) {
              assert.equal(typeof id, 'number'); assert.equal(typeof rev, 'number');
              found.push(data[0]); data[0] = 'forged';
            }
            if (!cont) return found;
          }
        } finally { close(s); }
      };
      assert.deepEqual(await names(b), ['mine', 'mirror']);
      assert.deepEqual(await names(false), ['mine', 'other', 'mirror']);
      assert.equal(mine.name, 'mine'); assert.equal(mine.state, 'running');
    } finally { listing.mock.restore(); Ed.jobs.disconnectPeer(peer); gate.resolve(); await mine.promise; }
  });

  await t.test('history cannot query a different subject, materialize its log, or continue in a reused slot', async t => {
    const denied = () => assert.fail('read full history, version text or journal');
    for (const name of ['nodes', 'text', 'checkout']) t.mock.method(EdHistory, name, denied);
    t.mock.method(Ed.sync, 'call', denied);
    assert.throws(() => open(false, 'history'));
    assert.throws(() => open(b, 'history', Ed.getBufferCreate('other subject')));
    L.CMD('report-edit-test', '', '', '', () => { Ed.insertText(b, 'x'); return false; });
    await Ed.runCommand(sym('report-edit-test'));
    const s = open(b, 'history'), [[row], continuation] = await next(s);
    assert.equal(continuation, s); assert.equal(row[2][0], false); // root: no parent
    Ed.clearUndo(b); // Same owner, text and buffer revision; row zero is now a different root.
    const fresh = open(b, 'history'), [[newRoot]] = await next(fresh);
    assert.notEqual(newRoot[0], row[0]); assert.notEqual(newRoot[1], row[1]);
    row[0] = newRoot[0]; row[1] = newRoot[1];
    await assert.rejects(next(s), /stale|changed|closed/i);
    close(fresh);
    assert.equal(b.text, 'x');
  });
});
