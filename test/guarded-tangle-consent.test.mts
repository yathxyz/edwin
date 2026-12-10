import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sharedFrames, until, mode } from './excerpt-list-shared-fixture.mts';
import type { Edwin } from './headless.mts';
import type { Msg } from './edit-client.mts';

test('review belongs to its window; an approved target follows an explicit per-source save, never a keystroke', { skip: process.platform !== 'linux' }, async t => {
  const { author, peer, dir, note, stop } = await sharedFrames({ ssh: true }); t.after(stop);
  const id = 'policy.md', file = join(dir.dirs.notes, 'out.sh'), path = join(dir.dirs.notes, id);
  const text = 'prologue\n~~~sh {tangle=out.sh}\necho alpha\n~~~\nepilogue\n';
  note(id, text); writeFileSync(file, 'previous output\n');
  const b = await author.sync.open(id), replica = await peer.sync.open(id);
  const other = await peer.sync.open('out.sh');
  await author.sync.open('out.sh'); // Source access alone does not grant the target.
  const { Ed } = author;
  let reviewId: string | undefined, reply: Msg | undefined;
  author.wire.outgoing = (m, send) => { if (m.t === 'call' && m.cmd === 'babel-tangle-arm-on-save') reviewId = m.rid; send(); };
  author.wire.incoming = (m, deliver) => { if (m.t === 'result' && m.rid === reviewId) reply = m; deliver(); };
  const answer = () => { for (const k of ['y', 'e', 's', 'RET']) Ed.feedKey(k); };
  async function review(switchAway: boolean) {
    reply = undefined;
    author.show(b); const arm = author.command('babel-tangle-arm-on-save');
    await until(() => Ed.E.mini || reply, 'tangle review or refusal');
    assert.ok(Ed.E.mini, JSON.stringify(reply) ?? Ed.E.echo);
    const preview = (Ed.E.frame ?? Ed.E.implicit).preview.buffer.text;
    assert.match(preview, /- previous output/); assert.match(preview, /\+ echo alpha/);
    if (switchAway) {
      Ed.setWindowBuffer(Ed.getBufferCreate('different note'));
    }
    answer(); await arm;
    await until(() => !Ed.E.mini && !author.sync.calls.size, 'review decision');
    assert.equal((reply as Msg | undefined)?.error?.condition, switchAway ? 'quit' : undefined);
  }
  await review(true);
  await review(false); // Same target can still be armed; no asynchronous review may follow the user elsewhere.
  assert.equal(readFileSync(file, 'utf8'), 'previous output\n', 'arming is not exporting');
  const view = author.list('save just this note', [b, text.indexOf('alpha'), text.indexOf('alpha') + 5]);
  view.pt = 1; await author.key('X');
  await until(() => replica.sver === 1, 'guarded edit');
  assert.equal(readFileSync(file, 'utf8'), 'previous output\n');
  assert.equal(readFileSync(path, 'utf8'), text);
  const start = performance.now(); await author.command('save-source-at-point');
  await until(() => other.text === 'echo aXlpha\n', 'approved output reached the clean target visitor');
  t.diagnostic(`${mode}: explicit shared save to published tangle, two frames: ${(performance.now() - start).toFixed(2)} ms`);
  assert.equal(readFileSync(path, 'utf8'), text.replace('alpha', 'aXlpha'));
  assert.equal(readFileSync(file, 'utf8'), 'echo aXlpha\n');
  let reloaded = false;
  author.wire.incoming = (m, deliver) => {
    if (m.t === 'msg' && /disarmed: The visited file changed on disk/.test(m.text)) reloaded = true;
    deliver();
  };
  writeFileSync(file, 'outside owner\n');
  await author.key('Y'); await until(() => replica.text.includes('aXYlpha'), 'second guarded edit');
  await author.command('save-source-at-point');
  // The target watcher can reload the file first, which retires approval immediately.
  await until(() => reloaded || Ed.E.buffers.some((v: Edwin) => v.name.startsWith('*Tangle Conflict*')), 'addressed conflict or reload notice');
  const report = Ed.E.buffers.find((v: Edwin) => v.name.startsWith('*Tangle Conflict*'));
  if (!reloaded) { assert.equal(report.readOnly, true); assert.match(report.text, /outside owner/); assert.match(report.text, /aXYlpha/); }
  assert.equal(readFileSync(path, 'utf8'), text.replace('alpha', 'aXYlpha'));
  assert.equal(readFileSync(file, 'utf8'), 'outside owner\n');
  assert.equal(peer.Ed.E.buffers.some((v: Edwin) => v.name.startsWith('*Tangle Conflict*')), false);
});
