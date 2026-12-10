import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sharedFrames, until, type SharedFrame } from './excerpt-list-shared-fixture.mts';
import type { Edwin } from './headless.mts';
import type { Msg } from './edit-client.mts';

const checked = { skip: process.platform !== 'linux' || !existsSync('/proc/self/fd'), timeout: 15000 };
const block = (name: string, text: string) => `~~~~sh {tangle=${name}}\n${text}\n~~~~\n`;
async function fixture(t: TestContext) {
  const f = await sharedFrames(); t.after(f.stop);
  // Expected refusals must return to the test frame, not park in its interactive debugger.
  ok(await f.oracle.form('(set! debug-on-error #f)'));
  const file = (id: string) => join(f.dir.dirs.notes, id);
  const read = (id: string) => readFileSync(file(id), 'utf8');
  const open = async (frame: SharedFrame, id: string) => {
    const b = await frame.sync.open(id); frame.show(b); return b as Edwin;
  };
  const conflicts: Msg[] = [];
  f.author.wire.incoming = (msg, deliver) => { if (msg.t === 'msg' && /disarm|published/i.test(msg.text)) conflicts.push(msg); deliver(); };
  async function edit(id: string, old: string, replacement: string) {
    const snap = await f.oracle.open(id), at = snap.text!.indexOf(old);
    assert.ok(at >= 0, `${old} not in ${id}`);
    const r = await f.oracle.edit(id, snap.ver!, [[at, old, replacement]]);
    assert.equal(r.t, 'ack', JSON.stringify(r));
    for (const { sync } of [f.author, f.peer]) {
      const replica = sync.buffers.get(id);
      if (sync.state === 'online' && replica) await until(() => replica.sver >= r.ver!, 'edit delivered to replica');
    }
  }
  return { ...f, file, read, open, edit, conflicts };
}
const cmd = (frame: SharedFrame, buf: Edwin, name: string, disarm = false): Promise<Msg> =>
  frame.sync.call({ cmd: `babel-tangle-${disarm ? 'disarm' : 'arm'}-on-save`, buf, args: [name] });
async function review(frame: SharedFrame, buf: Edwin, name: string) {
  frame.show(buf);
  const result = cmd(frame, buf, name);
  await Promise.race([until(() => frame.Ed.E.mini, 'tangle review'), result.then(r => { throw Error(`Review ended without consent: ${JSON.stringify(r)}`); })]);
  return { result, preview: (frame.Ed.E.frame ?? frame.Ed.E.implicit).preview.buffer.text as string };
}
async function answer(frame: SharedFrame, yes = true) {
  for (const key of yes ? ['y', 'e', 's', 'RET'] : ['n', 'o', 'RET']) frame.Ed.feedKey(key);
  await frame.Ed.whenIdle();
}
const ok = (r: Msg) => { assert.equal(r.error, undefined, JSON.stringify(r)); return r.value; };
async function arm(frame: SharedFrame, buf: Edwin, name: string) {
  const pending = await review(frame, buf, name); await answer(frame); return ok(await pending.result);
}

async function save(frame: SharedFrame, b: Edwin) {
  const { incoming, outgoing } = frame.wire, reply = Promise.withResolvers<Msg>();
  let rid: string | undefined;
  frame.wire.outgoing = (m, send) => {
    if (m.t === 'save' && m.buf === b.id) rid = m.rid;
    if (outgoing) outgoing(m, send); else send();
  };
  frame.wire.incoming = (m, deliver, socket) => {
    if (rid && m.rid === rid && (m.t === 'result' || m.t === 'error')) reply.resolve(m);
    if (incoming) incoming(m, deliver, socket); else deliver();
  };
  try {
    frame.show(b); await frame.key('C-x'); await frame.key('C-s');
    await until(() => rid, 'keyboard save request'); const response = await reply.promise;
    assert.equal(response.t, 'result', JSON.stringify(response));
  } finally { frame.wire.incoming = incoming; frame.wire.outgoing = outgoing; }
}
// Old implementations ask for consent even when they have no right to display a diff.
// Decline the unexpected question, so the failing assertion cannot leave a hung frame.
async function refused(frame: SharedFrame, b: Edwin, name: string, reason: RegExp) {
  frame.show(b);
  const result = cmd(frame, b, name);
  let ended = false; void result.then(() => { ended = true; });
  await until(() => ended || frame.Ed.E.mini, 'review decision');
  if (!ended) await answer(frame, false);
  assert.match((await result).error?.report ?? 'offered a review', reason);
}

test('only the arming frame’s keyboard save publishes; a peer keyboard save and ordinary saves cannot use it', checked, async t => {
  const f = await fixture(t), { author, peer } = f, id = 'source.md', out = 'output';
  f.note(id, block(out, 'initial')); f.note(out, 'baseline\n');
  const a = await f.open(author, id), b = await f.open(peer, id), target = await author.sync.open(out);
  await arm(author, a, out);
  for (const [old, value, write] of [
    ['initial', 'peer', () => save(peer, b)],
    ['peer', 'frameless', async () => { ok(await f.oracle.request({ t: 'save', buf: id })); }],
    ['frameless', 'programmatic', async () => { ok(await author.sync.save(a)); }],
  ] as const) {
    await f.edit(id, old, value); await until(() => b.text.includes(value) && a.text.includes(value), 'source edit');
    await write(); await until(() => f.read(id) === block(out, value), 'source saved');
    // Cross the target file queue after the source save reply; no timing assumption.
    ok(await author.sync.setFileCoding(target, 'utf-8'));
    assert.equal(f.read(out), 'baseline\n', `${value} save must not publish`);
  }
  await f.edit(id, 'programmatic', 'approved'); await until(() => a.text.includes('approved'), 'owner edit');
  await save(author, a);
  await until(() => target.text === 'approved\n' && !target.modified, 'own keyboard save adoption');
  assert.equal(f.read(out), 'approved\n');
});

test('a handler that unregisters itself stays a separate guarded edit before an explicit list save', checked, async t => {
  const f = await fixture(t), { author, peer } = f, id = 'handled.md', out = 'output';
  const script = block(out, 'script');
  f.note(id, '[ab]\n' + script); f.note(out, 'not published\n');
  const source = await f.open(author, id), replica = await f.open(peer, id), target = await author.sync.open(out);
  await arm(author, source, out);
  const view = author.list('Handled hit', [source, 1, 3]); view.pt = 1;
  author.L.evalText(`(hash-table-set! self-insert-handlers "x"
    (lambda (s) (hash-table-delete! self-insert-handlers "x") (insert "!") #t))`);
  author.Ed.feedKey('x'); author.Ed.feedKey('x'); await author.Ed.whenIdle();
  await until(() => replica.text === '[a!xb]\n' + script, 'peer received both insertions');
  assert.equal(replica.sver, 2, 'the handled key must not absorb the following unhandled key');
  assert.equal(f.read(id), '[ab]\n' + script); assert.equal(f.read(out), 'not published\n');
  await author.command('save-source-at-point');
  await until(() => target.text === 'script\n' && !target.modified, 'explicit save published');
  assert.equal(f.read(id), replica.text); assert.equal(f.read(out), 'script\n');
});

test('review requires own visited destination, and closing and reopening either grant retires the arm', checked, async t => {
  const f = await fixture(t), { author, peer, conflicts } = f, id = 'grants.md', out = 'private.txt';
  f.note(id, block(out, 'material')); f.note(out, 'private\n');
  const a = await f.open(author, id); await peer.sync.open(out);
  await refused(author, a, out, /visit|subscribed/i);
  const b = await author.sync.open(out); await arm(author, a, out);
  author.sync.close(b); await author.sync.open(out);
  await until(() => conflicts.length > 0, 'target grant retirement notice');
  assert.match((await cmd(author, a, out, true)).error.report, /no matching armed/);
  await arm(author, a, out); author.sync.close(a);
  const again = await f.open(author, id); await until(() => conflicts.length > 1, 'source grant retirement notice');
  assert.match((await cmd(author, again, out, true)).error.report, /no matching armed/);
  assert.equal(f.read(out), 'private\n');
});

test('changing even a non-target header field and changing it back does not revive approval; reload also disarms', checked, async t => {
  const f = await fixture(t), { author, conflicts } = f, id = 'headers.md', out = 'out';
  f.note(id, block(out, 'body')); f.note(out, 'baseline\n');
  const a = await f.open(author, id); await author.sync.open(out);
  await arm(author, a, out);
  await f.edit(id, '~~~~sh', '~~~~js'); await f.edit(id, '~~~~js', '~~~~sh');
  await until(() => conflicts.length === 1, 'header revocation', 1000);
  assert.match(conflicts[0].text, /header/i);
  await arm(author, a, out);
  f.note(id, block(out, 'reloaded'));
  ok(await author.sync.revert(a)); await until(() => conflicts.length === 2, 'reload revocation');
  await f.edit(id, 'reloaded', 'after-reload'); await save(author, a);
  assert.equal(f.read(out), 'baseline\n');
});

test('one destination per source; distinct sources cannot claim the same destination', checked, async t => {
  const f = await fixture(t), { author, peer } = f, id = 'first.md', id2 = 'second.md';
  f.note(id, block('a', 'one') + block('b', 'two')); f.note(id2, block('a', 'three'));
  f.note('a', 'first\n'); f.note('b', 'second\n');
  const a = await f.open(author, id), b = await f.open(peer, id2);
  await author.sync.open('a'); await author.sync.open('b'); await peer.sync.open('a');
  const [ar, br] = await Promise.all([review(author, a, 'a'), review(peer, b, 'a')]);
  await answer(author); ok(await ar.result); await answer(peer); assert.match((await br.result).error.report, /already armed/);
  await refused(author, a, 'b', /already armed/);
  ok(await cmd(author, a, 'a', true)); await arm(peer, b, 'a');
});

test('dirty visitor, link and external target changes refuse publication; no tentative output reaches the visitor', checked, async t => {
  const f = await fixture(t), { author, peer, file, read, conflicts } = f, id = 'source.md', out = 'target';
  f.note(id, block(out, 'initial')); f.note(out, 'seed\n');
  const a = await f.open(author, id), visitor = await f.open(peer, out);
  await author.sync.open(out); await arm(author, a, out);
  await peer.key('X'); await until(() => visitor.sver === 1, 'dirty visitor acknowledged');
  await f.edit(id, 'initial', 'generated'); await save(author, a);
  await until(() => conflicts.length === 1, 'dirty target refused');
  assert.match(conflicts[0].tangleDiff, /- Xseed/); assert.match(conflicts[0].tangleDiff, /\+ generated/);
  assert.equal(read(out), 'seed\n'); assert.equal(visitor.text, 'Xseed\n'); assert.ok(visitor.modified);
  ok(await peer.sync.revert(visitor)); await arm(author, a, out);
  const next = file('replacement'); writeFileSync(next, 'external\n'); renameSync(next, file(out));
  await f.edit(id, 'generated', 'new'); await save(author, a);
  await until(() => conflicts.length === 2, 'external disk owner refused'); assert.equal(read(out), 'external\n');
  ok(await peer.sync.revert(visitor)); await arm(author, a, out); linkSync(file(out), file('extra-hard-link'));
  await f.edit(id, 'new', 'again'); await save(author, a);
  await until(() => conflicts.length === 3, 'new hardlink refused');
  assert.equal(read('extra-hard-link'), 'external\n'); assert.equal(visitor.text, 'external\n');
  unlinkSync(file('extra-hard-link')); symlinkSync(out, file('alias'));
  await f.edit(id, `tangle=${out}`, 'tangle=alias');
  await refused(author, a, 'alias', /link|visit/i);
});

test('absent destination is explicitly visited, a decline and disconnect grant nothing; coding and reviewed modes survive publication', checked, async t => {
  const f = await fixture(t), { author, peer, file, oracle } = f, id = 'missing.md', out = 'out.txt';
  f.note(id, block(out, 'fresh'));
  const a = await f.open(author, id), b = await f.open(peer, id);
  await author.sync.open(out, { create: true }); const visitor = await peer.sync.open(out);
  const declined = await review(author, a, out); await answer(author, false);
  assert.equal(ok(await declined.result), '#f'); assert.equal(existsSync(file(out)), false);
  await arm(author, a, out); const clients = ok(await oracle.call('status')).clients;
  author.sync.shutdown();
  let attached = clients;
  for (let n = 0; attached === clients && n < 100; ++n) attached = ok(await oracle.call('status')).clients;
  assert.ok(attached < clients);
  await f.edit(id, 'fresh', 'disconnected'); await save(peer, b); assert.equal(existsSync(file(out)), false);
  await arm(peer, b, out); await f.edit(id, 'disconnected', 'written'); await save(peer, b);
  await until(() => visitor.text === 'written\n' && !visitor.modified, 'checked creation');
  assert.equal(statSync(file(out)).mode & 0o777, 0o644 & ~process.umask()); ok(await cmd(peer, b, out, true));
  const encode = (s: string) => Buffer.from('\ufeff' + s.replaceAll('\n', '\r\n'), 'utf16le');
  writeFileSync(file(out), encode('existing\n')); chmodSync(file(out), 0o750);
  ok(await peer.sync.revert(visitor)); const permit = await review(peer, b, out);
  assert.match(permit.preview, /0750/); await answer(peer); ok(await permit.result);
  await f.edit(id, 'written', 'Unicode 🌱'); await save(peer, b);
  await until(() => visitor.text === 'Unicode 🌱\n' && !visitor.modified, 'target coding preserved');
  assert.deepEqual(readFileSync(file(out)), encode('Unicode 🌱\n')); assert.equal(statSync(file(out)).mode & 0o777, 0o750);
});

test('a late peer target edit remains a distinct edit after publication at the last known target version', checked, async t => {
  const f = await fixture(t), { author, peer } = f, id = 'inflight.md', out = 'output';
  f.note(id, block(out, 'initial')); f.note(out, 'seed\n');
  const a = await f.open(author, id), replica = await f.open(peer, out), target = await author.sync.open(out);
  await arm(author, a, out);
  let release: (() => void) | undefined;
  peer.wire.outgoing = (m, send) => { if (m.t === 'edit' && m.buf === out) release = send; else send(); };
  await peer.key('X'); await until(() => release, 'unsent target edit');
  assert.equal(replica.text, 'Xseed\n'); assert.equal(target.text, 'seed\n');
  await f.edit(id, 'initial', 'published'); await save(author, a);
  await until(() => target.text === 'published\n', 'published known version');
  peer.wire.outgoing = undefined; release!();
  await until(() => target.text.includes('X') && target.text === replica.text, 'late edit reconciled');
  const known = await f.oracle.open(out);
  assert.equal(known.text, replica.text); assert.equal(known.meta!.modified, true); assert.equal(f.read(out), 'published\n');
});

test('a derived write adopts a visited note without recursively publishing its output', checked, async t => {
  const f = await fixture(t), { author, peer } = f;
  const id = 'outer.md', target = 'middle.md', leaf = 'leaf.txt';
  const middle = (body: string) => `\`\`\`sh {tangle=${leaf}}\n${body}\n\`\`\`\n`;
  f.note(id, block(target, middle('before').trimEnd())); f.note(target, middle('old')); f.note(leaf, 'keep\n');
  const a = await f.open(author, id), b = await f.open(peer, target);
  await author.sync.open(target); await peer.sync.open(leaf);
  await arm(author, a, target); await arm(peer, b, leaf);
  await f.edit(id, 'before', 'after'); await save(author, a);
  await until(() => b.text === middle('after') && !b.modified, 'derived visitor refresh');
  assert.equal(f.read(leaf), 'keep\n');
  assert.match((await cmd(peer, b, leaf, true)).error.report, /no matching armed/);
});

test('Org uses the selected non-evaluating plan and revokes an edited affiliated header', checked, async t => {
  const f = await fixture(t), { author } = f, id = 'source.org', out = 'output';
  f.note(id, `#+header: :tangle ${out}\n#+begin_src sh\ninitial\n#+end_src\n`);
  f.note(out, 'baseline\n');
  const source = await f.open(author, id), target = await author.sync.open(out);
  const pending = await review(author, source, out);
  assert.match(pending.preview, /#\+header: :tangle output/); await answer(author); ok(await pending.result);
  await f.edit(id, 'initial', 'org'); await save(author, source);
  await until(() => target.text === 'org\n' && !target.modified, 'Org output adopted');
  await f.edit(id, '#+header:', '#+HEADER:'); await until(() => f.conflicts.length === 1, 'Org header retirement');
  assert.match(f.conflicts[0].text, /header/i);
});

test('a source edit or a disk permission change during consent cannot arm stale review bytes', checked, async t => {
  const f = await fixture(t), { author } = f, id = 'review.md', out = 'reviewed';
  f.note(id, block(out, 'initial')); f.note(out, 'baseline\n');
  const source = await f.open(author, id); await author.sync.open(out);
  const r = await review(author, source, out); await f.edit(id, 'initial', 'new'); await answer(author);
  assert.ok((await r.result).error);
  const disk = await review(author, source, out); chmodSync(f.file(out), 0o400); await answer(author);
  assert.ok((await disk.result).error);
  assert.equal(statSync(f.file(out)).mode & 0o777, 0o400); assert.equal(f.read(out), 'baseline\n');
});
