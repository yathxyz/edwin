import assert from 'node:assert/strict';
import { renameSync, statSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import type { FakeSocket, Msg } from './edit-client.mts';
import type { Edwin } from './headless.mts';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, L, ev, command, paste, openNote } = await excerptFixture();
const fence = '```js\nold\n```\n';
const newFence = '```js\nnew\n```\n';

test('auto-revert must not retarget views when it accepts a new disk revision', async t => {
  Ed.host.files.stamp = (file: string) => {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.size}` : null;
  };
  ev('(set! auto-revert-interval 3600) (global-auto-revert-mode 1)');
  t.after(() => { ev('(global-auto-revert-mode 0)'); delete Ed.host.files.stamp; });
  const look = () => L.call('auto-revert-buffers', []);
  await t.test('deleting the first of two identical fences', async () => {
    const { file, source, view } = await openNote(fence + fence, fence.indexOf('old'));
    assert.equal(look(), 0, 'a poll on an unchanged file leaves the view live');
    assert.equal(view.text, 'old');
    writeFileSync(file, fence); // Delete the first occurrence; no textual diff can distinguish the two.
    assert.equal(look(), 1);
    assert.equal(source.text, fence);
    await paste('stale');
    assert.equal(source.text, fence, 'typing in the old view must not change the surviving occurrence');
    assert.equal(ev('(excerpt-source-position)'), false);
    assert.equal(view.text, '');
  });
  await t.test('replacing the file with a byte-identical copy', async () => {
    const { file, source, view } = await openNote(fence, fence.indexOf('old'));
    writeFileSync(file + '.new', fence);
    renameSync(file + '.new', file);
    look(); // The text is equal, but a different file has been installed on disk.
    assert.equal(source.text, fence);
    assert.equal(view.text, '');
  });
});

test('explicit local revert already retires a view even when the file is unchanged', async () => {
  const { source, main, pane } = await openNote(fence, fence.indexOf('old'));
  Ed.selectWindow(main);
  await command('revert-buffer');
  Ed.selectWindow(pane);
  assert.equal(source.text, fence);
  assert.equal(ev('(excerpt-source-position)'), false);
});

test('replica replacements retire views without breaking the retained-pending snapshot path', async t => {
  const id = 'replica.md';
  const sent: Msg[] = [];
  const deliver = (msg: Msg) => socket.onmessage!({ data: JSON.stringify(msg) });
  const socket: FakeSocket = {
    onopen: null, onmessage: null, onclose: null, onerror: null,
    close() { socket.onclose?.(); },
    send(raw) { sent.push(JSON.parse(raw)); },
  };
  function snapshot(text: string) {
    const request = sent.findLast(m => m.t === 'open' && m.buf === id);
    assert.ok(request);
    const { rid, buf } = request;
    const ver = 0;
    deliver({ t: 'snap', rid, buf, ver, text, meta: { file: id, mode: 'markdown-mode', readOnly: false, locals: {} } });
    deliver({ t: 'opened', rid, buf, ver });
  }
  function reload(boot: string, text: string) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try { socket.close(); t.mock.timers.runAll(); } finally { t.mock.timers.reset(); }
    socket.onopen!();
    deliver({ t: 'welcome', proto: 1, boot, imageEpoch: 'image', writer: 'writer-1', resume: 'private', caps: {} });
    snapshot(text);
  }
  const starting = Ed.sync.start({ cid: 'local', transport: () => socket });
  t.after(() => Ed.sync.shutdown());
  socket.onopen!();
  deliver({ t: 'welcome', proto: 1, boot: 'first', imageEpoch: 'image', writer: 'writer-1', resume: 'private', caps: {} });
  await starting;
  const opening = Ed.sync.open(id);
  snapshot(fence);
  const source = await opening;
  async function openView(body: string): Promise<Edwin> {
    Ed.deleteOtherWindows(E.sel);
    Ed.setWindowBuffer(source);
    source.pt = source.text.indexOf(body);
    await command('markdown-edit-code-body');
    assert.notEqual(E.current, source, E.echo);
    assert.equal(E.current.text, body);
    return E.current;
  }
  const view = await openView('old');

  // A local edit outside the fence is still pending when edwind restarts with the acknowledged bytes.
  Ed.applyOps(source, [[fence.length, '', 'pending\n']], 'local');
  const pending = sent.findLast(m => m.t === 'edit' && m.buf === id);
  assert.ok(pending);
  reload('same-text', fence);
  const resend = sent.findLast(m => m.t === 'edit' && m.buf === id);
  assert.ok(resend && resend !== pending);
  assert.equal(resend.seq, pending.seq);
  deliver({ t: 'ack', buf: id, seq: resend.seq, ver: 1 });
  assert.equal(source.text, fence + 'pending\n');
  assert.equal(ev('(excerpt-source-position)'), false);
  assert.equal(view.text, '', 'the pending edit survives, not the pre-snapshot occurrence');

  await t.test('fresh snapshot containing a different fence body', () => {
    reload('fresh-copy', newFence + 'pending\n');
    assert.equal(source.text, newFence + 'pending\n');
    assert.equal(view.text, '', 'an old read-only view must not display a different occurrence');
    assert.equal(ev('(excerpt-source-position)'), false);
  });
  await t.test('fresh snapshot containing identical bytes but no retained edits', async () => {
    reload('before-identical-copy', fence);
    const current = await openView('old');
    reload('identical-fresh-copy', fence);
    assert.equal(current.text, '');
  });
  await t.test('sequenced disk changes only; a peer edit can retain the occurrence', async () => {
    reload('before-disk-edits', fence);
    const current = await openView('old');
    const pos = fence.indexOf('old');
    deliver({ t: 'edits', buf: id, ver: 1, ops: [[pos, 'old', 'peer']], by: { kind: 'cli', cid: 'peer' } });
    assert.equal(current.text, 'peer');
    deliver({ t: 'edits', buf: id, ver: 2, ops: [[pos, 'peer', 'disk']], by: { kind: 'disk' } });
    assert.equal(source.text, '```js\ndisk\n```\n');
    assert.equal(current.text, '');
  });
  await t.test('explicit shared revert with no new text', async () => {
    reload('before-shared-revert', fence);
    const current = await openView('old');
    const reverting = Ed.sync.revert(source);
    const request = sent.findLast(m => m.t === 'revert' && m.buf === id);
    assert.ok(request);
    deliver({ t: 'result', rid: request.rid, value: { buf: id, ver: 0, saved: true } });
    assert.equal((await reverting).error, undefined);
    assert.equal(current.text, '');
  });
});
