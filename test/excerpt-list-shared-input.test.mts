import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

test('guarded inline typeahead is one source group; a retired block never inherits queued input as prose', async t => {
  const { author, peer, note, stop } = await sharedFrames({});
  t.after(stop);
  const id = 'projects/burst.md', head = '😀\n> ~~~scheme\n> ', tail = '\n> ~~~\nend';
  note(id, head + 'abc' + tail);
  const a = await author.sync.open(id), b = await peer.sync.open(id);
  author.show(a, head.length + 1);
  const batches: Msg[] = [];
  let hold = false, release: (() => void) | undefined;
  author.wire.outgoing = (m, send) => {
    if (m.t === 'guarded-edit') { batches.push(m); if (hold) { release = send; return; } }
    send();
  };
  for (const k of 'XYZ') author.Ed.feedKey(k);
  await author.Ed.whenIdle();
  await until(() => b.sver === 1, 'one sequenced insert burst');
  const expected = head + 'aXYZbc' + tail;
  assert.equal(batches.length, 1);
  assert.equal(a.text, expected); assert.equal(b.text, expected);
  assert.equal(a.pt, head.length + 4);
  hold = true;
  const pending = author.key('Q');
  // Already in the input queue when Q's command submits; a nonprinting key
  // must neither edit subsequently exposed prose nor unpin the keys behind it.
  author.Ed.feedKey('DEL'); author.Ed.feedKey('P');
  await until(() => !!release, 'delayed command');
  author.Ed.feedKey('R'); author.Ed.feedKey('DEL'); author.Ed.feedKey('S');
  const close = expected.indexOf('> ~~~', head.length);
  peer.show(b, close);
  peer.Ed.applyOps(b, [[close, '> ~~~\n', '']]);
  await until(() => a.sver === 2, 'retire inline target');
  release!(); await pending;
  assert.equal(a.text, expected.slice(0, close) + 'end'); assert.equal(a.text, b.text);
  assert.equal(batches.length, 2, 'no late send at the new meaning of point');
  const recovered = author.Ed.E.buffers.filter((v: { name: string }) => v.name.startsWith('*Refused shared input*'));
  assert.deepEqual(Array.from(recovered, (v: { text: string }) => v.text), ['Q', 'PRS']);
});

for (const timing of ['already queued', 'during wait']) {
  test(`C-g ${timing} frees a shared list's command loop without an unguarded fallback`, async t => {
    const { author, peer, note, stop } = await sharedFrames({}); t.after(stop);
    const id = 'cancel.txt', text = 'prose[abc]end'; note(id, text);
    const a = await author.sync.open(id), b = await peer.sync.open(id);
    const view = author.list('Cancel wait', [a, 6, 9]); view.pt = 1;
    let submits = 0, direct = 0;
    author.wire.outgoing = (m, send) => {
      if (m.t === 'guarded-edit') { submits++; return; } // transport outcome is unknown to the frame
      if (m.t === 'edit') direct++;
      send();
    };
    const input = author.key('X');
    if (timing === 'during wait') await until(() => submits === 1, 'guard submitted');
    author.Ed.feedKey('C-g');
    let done = false; void input.then(() => { done = true; });
    await until(() => done, 'C-g to end the wait', 1000);
    assert.ok(submits <= 1); assert.equal(direct, 0);
    assert.equal(a.text, text); assert.equal(b.text, text);
    if (submits) {
      assert.match(author.Ed.E.echo, /unknown|cancel/i);
      assert.equal(author.Ed.getBuffer('*Refused shared input*')?.text, 'X');
    }
  });
}

test('a focused shared view materializes its separator and replays its exact structural history', async t => {
  const { author, peer, note, stop } = await sharedFrames({}); t.after(stop);
  const id = 'projects/empty.md', head = 'before\n~~~scheme\n', tail = '~~~\nafter';
  note(id, head + tail);
  const a = await author.sync.open(id), b = await peer.sync.open(id);
  author.show(a, head.indexOf('~~~'));
  await author.command('markdown-edit-code-body');
  const view = author.Ed.E.current;
  assert.notEqual(view, a); author.L.evalText('(evil-emacs-state)');
  await author.key('X');
  await until(() => b.sver === 1, 'materialized group');
  assert.equal(a.text, head + 'X\n' + tail); assert.equal(b.text, a.text);
  await author.command('undo'); await until(() => b.sver === 2, 'structural undo');
  assert.equal(a.text, head + tail); assert.equal(b.text, a.text); assert.equal(view.text, '');
  await author.command('undo-redo'); await until(() => b.sver === 3, 'structural redo');
  assert.equal(a.text, head + 'X\n' + tail); assert.equal(b.text, a.text); assert.equal(view.text, 'X');
});
