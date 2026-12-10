import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, watch, writeFileSync } from 'node:fs';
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
  f.author.wire.incoming = (msg, deliver) => { if (msg.t === 'msg' && msg.tangleDiff) conflicts.push(msg); deliver(); };
  async function edit(id: string, old: string, replacement: string) {
    const snap = await f.oracle.open(id), at = snap.text!.indexOf(old);
    assert.ok(at >= 0, `${old} not in ${id}`);
    const r = await f.oracle.edit(id, snap.ver!, [[at, old, replacement]]);
    assert.equal(r.t, 'ack', JSON.stringify(r));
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

test('concurrent consents compete for one canonical target; two racing saves pin source bytes, then revocation releases ownership', checked, async t => {
  const f = await fixture(t), { author, peer, oracle, file, read } = f;
  const aID = 'first.md', bID = 'second.md', target = 'out.sh', alias = 'also-out.sh';
  f.note(aID, block(target, 'first')); f.note(bID, block(alias, 'second')); f.note(target, 'seed\n');
  symlinkSync(target, file(alias));
  const [a, b] = await Promise.all([f.open(author, aID), f.open(peer, bID)]);
  const clean = await peer.sync.open(target);
  const [ar, br] = await Promise.all([review(author, a, target), review(peer, b, alias)]);
  assert.ok(ar.preview.includes(file(aID))); assert.ok(br.preview.includes(file(target)));
  await answer(author); ok(await ar.result);
  await answer(peer); assert.match((await br.result).error.report, /already armed/);
  assert.equal(read(target), 'seed\n');
  await f.edit(aID, 'first', 'written-one');
  const renamed = Promise.withResolvers<void>();
  const observer = watch(f.dir.dirs.notes, (event, name) => { if (event === 'rename' && name === aID) renamed.resolve(); });
  t.after(() => observer.close());
  const save = author.sync.save(a);
  // Race the next edit against post-rename journaling/planning, without ever asking for
  // that edit to be saved. A planner reading the live rope can export the wrong input.
  await renamed.promise;
  await f.edit(aID, 'written-one', 'still-unsaved');
  ok(await save);
  await until(() => clean.text === 'written-one\n' && !clean.modified, 'pinned source output');
  assert.equal(read(target), 'written-one\n');
  assert.match(read(aID), /written-one/);
  const first = author.sync.save(a);
  await until(() => read(aID).includes('still-unsaved'), 'second source save publication');
  await f.edit(aID, 'still-unsaved', 'latest');
  const last = oracle.request({ t: 'save', buf: aID });
  ok(await first); ok(await last);
  await until(() => !clean.modified && clean.text === 'latest\n', 'latest serialized target publication');
  assert.equal(read(alias), 'latest\n');
  const replica = await peer.sync.open(aID);
  assert.match((await cmd(peer, replica, target, true)).error.report, /no matching armed/);
  // Closing and reopening the source creates a new grant; the old armed writer must
  // not revive or block an independent frame that can now take the same target.
  author.sync.close(a); await author.sync.open(aID);
  await arm(peer, b, alias);
  ok(await peer.sync.save(b));
  await until(() => read(target) === 'second\n', 'replacement owner');
  ok(await cmd(peer, b, alias, true));
  await f.edit(bID, 'second', 'not-materialized'); ok(await peer.sync.save(b));
  assert.equal(read(target), 'second\n');
});

test('dirty visitor, substituted alias and external target changes stop the writer, keep both sides and show the rejected diff', checked, async t => {
  const f = await fixture(t), { author, peer, file, read, conflicts } = f;
  const id = 'source.md', target = 'out.txt', alias = 'named-out.txt';
  f.note(id, block(alias, 'generated')); f.note(target, 'seed\n'); symlinkSync(target, file(alias));
  const a = await f.open(author, id), visitor = await f.open(peer, target);
  await arm(author, a, alias);
  peer.show(visitor); await peer.key('X'); await until(() => visitor.sver === 1, 'dirty visitor acknowledged');
  ok(await author.sync.save(a));
  await until(() => conflicts.length === 1, 'dirty visitor refused');
  assert.match(conflicts[0].tangleDiff, /- Xseed/); assert.match(conflicts[0].tangleDiff, /\+ generated/);
  assert.equal(read(target), 'seed\n'); assert.equal(visitor.text, 'Xseed\n'); assert.ok(visitor.modified);
  ok(await peer.sync.revert(visitor)); ok(await author.sync.save(a)); assert.equal(read(target), 'seed\n');

  await arm(author, a, alias);
  const next = file('replacement'); writeFileSync(next, 'external\n'); renameSync(next, file(target));
  ok(await author.sync.save(a)); await until(() => conflicts.length === 2, 'external disk owner refused');
  assert.match(conflicts[1].tangleDiff, /- external/); assert.equal(read(target), 'external\n');
  ok(await peer.sync.revert(visitor)); assert.equal(visitor.modified, false);
  await arm(author, a, alias);
  unlinkSync(file(alias)); symlinkSync(id, file(alias));
  ok(await author.sync.save(a)); await until(() => conflicts.length === 3, 'source alias refused');
  assert.match(conflicts[2].text, /path changed|alias/); assert.equal(read(id), block(alias, 'generated')); assert.equal(read(target), 'external\n');

  unlinkSync(file(alias)); symlinkSync(target, file(alias)); await arm(author, a, alias);
  linkSync(file(target), file('extra-hard-link'));
  ok(await author.sync.save(a)); await until(() => conflicts.length === 4, 'new hardlink refused');
  assert.equal(read('extra-hard-link'), 'external\n'); assert.equal(read(target), 'external\n');
  // No tentative generated content was ever installed in the visitor on any failure.
  assert.equal(visitor.text, 'external\n'); assert.equal(visitor.modified, false);
});

test('no recursive, revert or autosave materialization; source re-review and disk permissions checked again', checked, async t => {
  const f = await fixture(t), { author, peer, file, read } = f;
  const aID = 'left.md', bID = 'right.md', target = 'leaf.txt';
  const middle = (word: string) => `\`\`\`sh {tangle=${target}}\n${word}\n\`\`\`\n\n\`\`\`sh {tangle=${aID}}\ncycle\n\`\`\`\n`;
  f.note(aID, block(bID, middle('materialized').trimEnd())); f.note(bID, middle('before')); f.note(target, 'untouched\n');
  const a = await f.open(author, aID), b = await f.open(peer, bID);
  await arm(author, a, bID); await arm(peer, b, target);
  assert.match((await cmd(peer, b, aID)).error.report, /cycle/);
  ok(await author.sync.save(a)); await until(() => b.text === middle('materialized') && !b.modified, 'derived visitor refresh');
  assert.equal(read(target), 'untouched\n', 'writing a source as derived output is not an explicit save');
  f.note(bID, middle('reloaded')); ok(await peer.sync.revert(b)); assert.equal(b.text, middle('reloaded'));
  assert.equal(read(target), 'untouched\n');
  await f.edit(bID, 'reloaded', 'autosaved');
  await until(() => read(bID) === middle('autosaved') && !b.modified, 'ordinary notes autosave', 4500);
  assert.equal(read(target), 'untouched\n');
  ok(await peer.sync.save(b)); await until(() => read(target) === 'autosaved\n', 'explicit save does update the leaf');
  ok(await cmd(peer, b, target, true));
  const pending = await review(peer, b, target); await f.edit(bID, 'autosaved', 'new input'); await answer(peer);
  assert.match((await pending.result).error.report, /source changed/i);
  const changedDisk = await review(peer, b, target); chmodSync(file(target), 0o400); await answer(peer);
  assert.match((await changedDisk.result).error.report, /read-only|changed on disk/i);
  assert.equal(statSync(file(target)).mode & 0o777, 0o400); assert.equal(read(target), 'autosaved\n');
});

test('declining and disconnecting grant nothing; first publication of an absent file and its later encoded replacements use checked receipts', checked, async t => {
  const f = await fixture(t), { author, peer, oracle, dir, file, read } = f;
  const id = 'missing.md', target = 'new.txt', forbidden = join(dir.dirs.state, 'do-not-write');
  f.note(id, block(target, 'fresh') + block(forbidden, 'not allowed') + block('other.txt', 'independent'));
  const [a, b] = await Promise.all([f.open(author, id), f.open(peer, id)]);
  assert.match((await cmd(author, a, forbidden)).error.report, /daemon state/);
  symlinkSync(target, file('other.txt'));
  assert.match((await cmd(author, a, target)).error.report, /Multiple tangle names/);
  unlinkSync(file('other.txt'));
  const declined = await review(author, a, target); await answer(author, false);
  assert.equal(ok(await declined.result), '#f'); ok(await peer.sync.save(b)); assert.equal(existsSync(file(target)), false);
  await arm(author, a, target); assert.equal(existsSync(file(target)), false);
  const clients = ok(await oracle.call('status')).clients;
  author.sync.shutdown();
  // Wait for the daemon, not just the client socket, to retire the approving session.
  let attached = clients;
  for (let n = 0; attached === clients && n < 100; ++n) attached = ok(await oracle.call('status')).clients;
  assert.ok(attached < clients);
  ok(await peer.sync.save(b)); assert.equal(existsSync(file(target)), false);
  await arm(peer, b, target); ok(await peer.sync.save(b));
  await until(() => existsSync(file(target)), 'checked creation');
  assert.equal(read(target), 'fresh\n');
  ok(await cmd(peer, b, target, true));

  const encode = (s: string) => Buffer.from('\ufeff' + s.replaceAll('\n', '\r\n'), 'utf16le');
  writeFileSync(file(target), encode('existing\n'));
  const visitor = await peer.sync.open(target); await arm(peer, b, target);
  await f.edit(id, 'fresh', 'Unicode 🌱'); ok(await peer.sync.save(b));
  await until(() => visitor.text === 'Unicode 🌱\n' && !visitor.modified, 'target coding preserved');
  assert.deepEqual(readFileSync(file(target)), encode('Unicode 🌱\n'));
});
