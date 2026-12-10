import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedFrames, until, type SharedFrame } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

// Stop at the transport, after the editor has prepared the batch. The real
// daemon still validates the request and orders any accepted publication.
function holdFirstGuard(frame: SharedFrame) {
  const held = Promise.withResolvers<() => void>();
  const writes: Msg[] = [], replies: Msg[] = [];
  frame.wire.outgoing = (m, send) => {
    if (m.t === 'edit' || m.t === 'guarded-edit') writes.push(m);
    if (m.t === 'guarded-edit' && writes.length === 1) held.resolve(send);
    else send();
  };
  frame.wire.incoming = (m, deliver) => {
    if ((m.t === 'result' || m.t === 'error') && writes.some(w => w.rid === m.rid)) replies.push(m);
    deliver();
  };
  return { writes, replies, async releaseFor(pending: Promise<void>) {
    return Promise.race([held.promise, pending.then(() => assert.fail(`No guarded edit: ${frame.Ed.E.echo}`))]);
  } };
}

const head = ';; prologue 😀\n', tail = ';; epilogue\n', label = 'hit:\n', end = 'end';
const cases = [
  { name: 'indent-region', ext: 'scm', keys: '<cmd:indent-region>', body: '(begin\nfirst\nsecond)\n',
    point: 2, selection: 'region', protect: '\nsecond', after: '(begin\n  first\n  second)\n' },
  { name: 'Visual shift', ext: 'txt', keys: '>', body: 'first\nsecond\n', point: 1, selection: 'visual',
    protect: '\nsecond', after: '  first\n  second\n' },
  { name: 'fill-region', ext: 'txt', keys: '<cmd:fill-region>', body: 'aa bb cc dd ee\n\nxx yy zz ww zz\n',
    point: 1, selection: 'region', protect: 'yy zz', after: 'aa bb cc dd\nee\n\nxx yy zz ww\nzz\n' },
  { name: 'fill-paragraph', ext: 'txt', keys: '<cmd:fill-paragraph>', body: 'aa bb cc dd ee\nxx yy\n', point: 7,
    protect: 'dd ee', after: 'aa bb cc dd\nee xx yy\n' },
  { name: 'gq', ext: 'txt', keys: 'g q j', body: 'aa bb cc dd ee\nxx yy\n', point: 3,
    protect: 'dd ee', after: 'aa bb cc dd\nee xx yy\n' },
  { name: 'upcase-word', ext: 'txt', keys: '<cmd:upcase-word>', body: 'Straße rest\n', point: 0,
    protect: 'tra', after: 'STRASSE rest\n' },
  { name: 'transpose-chars', ext: 'txt', keys: '<cmd:transpose-chars>', body: 'abcd\n', point: 2,
    protect: 'c', after: 'acbd\n' },
  { name: 'transpose-words', ext: 'txt', keys: '<cmd:transpose-words>', body: 'one two\n', point: 3,
    protect: 'two', after: 'two one\n' },
  { name: 'transpose-lines', ext: 'txt', keys: '<cmd:transpose-lines>', body: 'first\nsecond\n', point: 8,
    protect: 'second', after: 'second\nfirst\n' },
  { name: 'auto-fill', ext: 'txt', keys: 'SPC', body: 'alpha beta\n', point: 10,
    protect: ' ', after: 'alpha\nbeta \n' },
] as const;

test('indentation, filling, case and transpose each publish one guarded excerpt-list edit, or none', { timeout: 20000 }, async t => {
  const { author, peer, oracle, note, stop } = await sharedFrames();
  t.after(stop);
  const { Ed, L } = author;
  for (const [index, fixture] of cases.entries()) await t.test(fixture.name, async () => {
    const { name, keys, body, point, after, protect } = fixture;
    const id = `edit-${index}.${fixture.ext}`, original = head + body + tail;
    note(id, original);
    const src = await author.sync.open(id), remote = await peer.sync.open(id);
    await oracle.open(id);
    const list = author.list(name, label, [src, head.length, head.length + body.length], end);
    const mirror = peer.list(name, [remote, head.length, head.length + body.length]);
    L.evalText(name === 'auto-fill' ? '(set! fill-column 10) (auto-fill-mode 1)' : '(set! fill-column 12)');
    Ed.E.sel.pt = list.pt = label.length + point;
    if ('selection' in fixture && fixture.selection === 'region')
      L.call('set-mark', [label.length + body.length]);
    if (name === 'gq' || ('selection' in fixture && fixture.selection === 'visual')) L.evalText('(evil-normal-state)');
    const run = async (keys: string) => {
      for (const key of keys.split(' ')) Ed.feedKey(key);
      await Ed.whenIdle();
    };
    if ('selection' in fixture && fixture.selection === 'visual') await run('V j');
    function state() {
      return { list: list.text, mirror: mirror.text, point: list.pt, windowPoint: Ed.E.sel.pt, mark: list.mark,
        active: list.markActive, visual: list.visual, evil: list.evilState, history: list.lastVisual,
        marks: { ...list.marks }, text: src.text, peer: remote.text, version: src.sver, peerVersion: remote.sver,
        groups: src.hist.length, peerGroups: remote.hist.length, modified: src.modified };
    }
    const protectAt = original.indexOf(protect, head.length);
    assert.ok(protectAt >= head.length && protectAt + protect.length <= head.length + body.length);
    const setProtected = async (on: boolean) => {
      const r = await oracle.request({ t: 'call', buf: id,
        form: `(put-text-property ${protectAt + 1} ${protectAt + protect.length + 1} 'read-only ${on ? '#t' : '#f'})` });
      assert.equal(r.t, 'result'); assert.ok(!r.error, JSON.stringify(r));
    };
    await setProtected(true);
    const before = state();
    const refused = holdFirstGuard(author), failed = run(keys);
    const sendRefused = await refused.releaseFor(failed);
    try { assert.deepEqual(state(), before, 'a pending request must not publish the draft'); }
    finally { sendRefused(); await failed; }
    assert.deepEqual(refused.writes.map(m => [m.t, m.buf, m.base]), [['guarded-edit', id, 0]]);
    assert.equal(refused.replies.length, 1);
    assert.equal(refused.replies[0].code, 'read_only');
    assert.deepEqual(state(), before, 'refusal must keep the original point and editing state');
    assert.deepEqual([(await oracle.open(id)).text, src.sver], [original, 0]);

    await setProtected(false);
    const accepted = holdFirstGuard(author), pending = run(keys);
    const sendAccepted = await accepted.releaseFor(pending);
    sendAccepted(); await pending;
    await until(() => remote.sver === 1, 'peer to receive the guarded edit');
    assert.deepEqual(accepted.writes.map(m => [m.t, m.buf, m.base]), [['guarded-edit', id, 0]]);
    const request = accepted.writes[0], wanted = head + after + tail;
    assert.deepEqual([src.text, remote.text, list.text, mirror.text], [wanted, wanted, label + after + end, after]);
    assert.deepEqual([src.hist.length, remote.hist.length, src.hist[0]?.undo?.g, remote.hist[0]?.undo?.g],
      [1, 1, request.undo.g, request.undo.g]);
    if (name === 'auto-fill') assert.deepEqual(request.ops,
      [[head.length + point, '', ' '], [protectAt, ' ', '\n']]);
    if (name === 'Visual shift') assert.deepEqual([list.evilState, list.visual, list.markActive], ['normal', null, false]);
    const disk = await oracle.open(id);
    assert.deepEqual([disk.ver, disk.text], [1, wanted]);
    // Use the active occurrence for undo even if the command moved to its far boundary.
    Ed.E.sel.pt = list.pt = label.length + 1;
    await author.command('undo'); await until(() => remote.sver === 2, 'peer to receive the one undo');
    assert.deepEqual(accepted.writes.map(m => [m.t, m.buf, m.base]), [['guarded-edit', id, 0], ['guarded-edit', id, 1]]);
    assert.equal(remote.hist[1]?.undo?.of, request.undo.g);
    assert.deepEqual([src.text, remote.text, list.text, mirror.text], [original, original, label + body + end, body]);
    author.wire.outgoing = author.wire.incoming = undefined;
  });
});

test('keys behind a guarded auto-fill cannot edit a different occurrence in the same list', async t => {
  const { author, peer, note, stop } = await sharedFrames(); t.after(stop);
  const id = 'wrapped.txt', other = 'other.txt', body = 'alpha beta\n', rest = 'untouched\n';
  note(id, head + body + tail); note(other, rest);
  const a = await author.sync.open(id), b = await peer.sync.open(id), dst = await author.sync.open(other);
  const list = author.list('Two hits', label, [a, head.length, head.length + body.length], 'next:\n', [dst, 0, rest.length]);
  author.L.evalText('(set! fill-column 10) (auto-fill-mode 1)');
  author.Ed.E.sel.pt = list.pt = label.length + 'alpha beta'.length;
  const trace = holdFirstGuard(author), pending = author.key('SPC');
  author.Ed.feedKey('DEL'); author.Ed.feedKey('A');
  const send = await trace.releaseFor(pending);
  author.Ed.feedKey('M-u'); author.Ed.feedKey('B');
  author.Ed.E.sel.pt = list.pt = list.text.indexOf(rest) + 1;
  send(); await pending;
  await until(() => b.sver === 1, 'daemon to sequence the original auto-fill');
  const filled = 'alpha\nbeta \n';
  assert.deepEqual(trace.writes.map(m => [m.t, m.buf, m.base]), [['guarded-edit', id, 0]]);
  assert.equal(a.text, head + filled + tail); assert.equal(b.text, a.text);
  assert.equal(dst.text, rest); assert.equal(dst.sver, 0);
  assert.equal(list.text, label + filled + 'next:\n' + rest);
  assert.equal(list.pt, list.text.indexOf(rest) + 1, 'the edit must not place its caret in the other occurrence');
  assert.match(author.Ed.E.echo, /typeahead cancelled/i);
  assert.equal(author.Ed.getBuffer('*Refused shared input*')?.text, 'AB');
});

test('queued typing can continue in the same occurrence after auto-fill is sequenced', async t => {
  const { author, peer, note, stop } = await sharedFrames(); t.after(stop);
  const id = 'continue.txt', body = 'alpha beta\n';
  note(id, head + body + tail);
  const a = await author.sync.open(id), b = await peer.sync.open(id);
  const list = author.list('Hit', label, [a, head.length, head.length + body.length], end);
  author.L.evalText('(set! fill-column 10) (auto-fill-mode 1)');
  author.Ed.E.sel.pt = list.pt = label.length + 'alpha beta'.length;
  const trace = holdFirstGuard(author), pending = author.key('SPC');
  const send = await trace.releaseFor(pending);
  author.Ed.feedKey('A');
  send(); await pending;
  await until(() => b.sver === 2, 'the wrap and the queued key to publish in order');
  const filled = 'alpha\nbeta A\n';
  assert.deepEqual(trace.writes.map(m => [m.t, m.buf, m.base]), [['guarded-edit', id, 0], ['guarded-edit', id, 1]]);
  assert.deepEqual([a.text, b.text, list.text], [head + filled + tail, head + filled + tail, label + filled + end]);
});
