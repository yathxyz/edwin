import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

// A real PR 135 replay: the first :d rotates registers on a private draft.
// A server-only protected span on the second row must refuse the whole replay.
test('shared fenced Ex replay honors daemon spans and publishes registers with one complete group', async t => {
  const { author, peer, oracle, note, stop } = await sharedFrames({}); t.after(stop);
  const id = 'replay.md', head = 'prose\n> ~~~scheme\n> ', tail = '\n> ~~~\nprose';
  const original = head + 'hit A\n> keep\n> hit B\n> end' + tail;
  note(id, original);
  const a = await author.sync.open(id), b = await peer.sync.open(id);
  await oracle.open(id);
  author.show(a, head.length); await author.command('markdown-edit-code-body');
  const view = author.Ed.E.current;
  assert.equal(view.text, 'hit A\nkeep\nhit B\nend');
  author.L.evalText('(evil-normal-state)');
  const setProtected = async (on: boolean) => {
    const pos = original.indexOf('hit B') + 1;
    const r = await oracle.request({ t: 'call', buf: id, form: `(put-text-property ${pos} ${pos + 1} 'read-only ${on ? '#t' : '#f'})` });
    assert.equal(r.t, 'result'); assert.ok(!r.error, JSON.stringify(r));
  };
  const guards: Msg[] = [], direct: Msg[] = [], errors: string[] = [];
  let hold = true, release: (() => void) | undefined;
  author.wire.outgoing = (m, send) => {
    if (m.t === 'guarded-edit') { guards.push(m); if (hold) { release = send; return; } }
    if (m.t === 'edit') direct.push(m);
    send();
  };
  author.wire.incoming = (m, deliver) => { if (m.t === 'error') errors.push(m.code); deliver(); };
  const regs = () => ['1', '2'].map(n => author.L.evalText(`(evil-get-register #\\${n} #t)`));
  const prior = regs();
  async function exDelete() {
    for (const k of ':g/^hit/d') author.Ed.feedKey(k);
    await author.key('RET');
  }
  await setProtected(true);
  author.L.evalText('(set! kill-ring (list "must-not-land-in-prose"))');
  const refused = exDelete();
  await until(() => release, 'Ex replay waiting for its guard');
  author.Ed.feedKey('C-y'); // captured in the excerpt, even though dispatched after the refusal
  author.show(a, 0); // Emacs state, in writable prose
  hold = false; release!(); await refused;
  assert.ok(errors.includes('read_only')); assert.match(author.Ed.E.echo, /typeahead cancelled/i);
  assert.equal(guards.length, 1, 'reached the daemon, not a local refusal');
  assert.equal((await oracle.open(id)).ver, 0); assert.equal(a.text, original); assert.equal(b.text, original);
  assert.deepEqual(regs(), prior);
  await setProtected(false);
  author.show(view, 0); author.L.evalText('(evil-normal-state)');
  await exDelete();
  assert.equal(guards.length, 2, author.Ed.E.echo); assert.ok(guards[1].ops.length >= 2);
  await until(() => b.sver === 1, 'one sequenced replay');
  assert.equal(a.text, head + 'keep\n> end' + tail); assert.equal(b.text, a.text);
  assert.deepEqual(regs(), ['hit B\n', 'hit A\n']);
  await author.command('undo'); await until(() => b.sver === 2, 'one undo for both rows');
  assert.equal(a.text, original); assert.equal(b.text, original); assert.deepEqual(direct, []);
});

test('checked publication observers wait for the guarded replay and do not starve each other', async t => {
  const { author, peer, note, stop } = await sharedFrames({}); t.after(stop);
  const id = 'observe.md'; note(id, '~~~scheme\nabc\n~~~');
  const a = await author.sync.open(id), b = await peer.sync.open(id);
  author.show(a, 10); await author.command('markdown-edit-code-body');
  const peerReads: string[] = [], edited = peer.Ed.hooks.edited;
  peer.Ed.hooks.edited = (buffer: unknown, ...args: unknown[]) => {
    if (buffer === b) peerReads.push(b.text);
    edited?.(buffer, ...args);
  };
  author.L.evalText(`(define observed '())
    (define-command (shared-observed-edit)
      (call-with-buffer-edit-plan! (lambda ()
        (goto-char 2) (insert "X") (goto-char (point-max)) (insert "Y")
        (after-buffer-edit! (lambda () (error "observer failed")))
        (after-buffer-edit! (lambda () (set! observed (cons (buffer-string) observed)))))))
    (set-command-cooperative! 'shared-observed-edit)`);
  let release: (() => void) | undefined;
  author.wire.incoming = (m, deliver) => { if (m.t === 'edits' && m.buf === id) release = deliver; else deliver(); };
  const pending = author.command('shared-observed-edit');
  await until(() => release && b.sver === 1, 'peer has the batch; author has no publication');
  assert.equal(a.text, '~~~scheme\nabc\n~~~'); assert.deepEqual(Array.from(author.L.arr(author.L.get('observed'))), []);
  release!(); await pending;
  assert.equal(a.text, '~~~scheme\naXbcY\n~~~'); assert.equal(a.text, b.text);
  assert.deepEqual(Array.from(author.L.arr(author.L.get('observed'))), ['aXbcY']);
  assert.match(author.Ed.E.echo, /observer failed/);
  assert.deepEqual(peerReads, [a.text], 'a peer observer must not see the second insertion without the first');
});

for (const surface of ['list', 'fence']) {
  test(`${surface}: a byte-identical guarded yank-pop advances the ring without another daemon edit`, async t => {
    const { author, peer, note, stop } = await sharedFrames({}); t.after(stop);
    const id = 'equal.md', head = '~~~scheme\n', tail = '\n~~~'; note(id, head + 'abcd' + tail);
    const a = await author.sync.open(id), b = await peer.sync.open(id);
    if (surface === 'list') author.list('Hit', [a, head.length, head.length + 4]);
    else { author.show(a, head.length); await author.command('markdown-edit-code-body'); }
    author.L.evalText('(evil-emacs-state) (set! kill-ring (list "x" "x" "y"))');
    const sent: string[] = [];
    author.wire.outgoing = (m, send) => { if (m.t === 'edit' || m.t === 'guarded-edit') sent.push(m.t); send(); };
    await author.key('C-y');
    assert.equal(a.text, head + 'xabcd' + tail, author.Ed.E.echo);
    await author.key('M-y');
    assert.equal(author.Ed.E.killIdx, 1, author.Ed.E.echo); assert.equal(a.sver, 1);
    await author.key('M-y');
    assert.equal(a.text, head + 'yabcd' + tail, author.Ed.E.echo);
    await until(() => b.sver === 2, 'nonidentical replacement');
    assert.deepEqual(sent, ['guarded-edit', 'guarded-edit']); assert.equal(b.text, a.text);
  });
}
