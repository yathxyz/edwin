import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';
import type { Msg } from './edit-client.mts';

test('Org publishes the approved literal body but an affiliated header edit cannot inherit approval', { skip: process.platform !== 'linux' }, async t => {
  const { author, peer, oracle, dir, note, stop } = await sharedFrames(); t.after(stop);
  const id = 'paper.org', out = 'result.txt';
  note(id, '#+name: paper\n#+header: :tangle result.txt\n#+begin_src text\nword\n#+end_src\n');
  note(out, 'previous\n');
  const read = () => readFileSync(join(dir.dirs.notes, out), 'utf8');
  const source = await author.sync.open(id), replica = await peer.sync.open(id);
  const target = await author.sync.open(out);
  await oracle.form('(set! debug-on-error #f)');
  author.show(source);
  const arm: Promise<Msg> = author.sync.call({ cmd: 'babel-tangle-arm-on-save', buf: source, args: [out] });
  await Promise.race([until(() => author.Ed.E.mini, 'Org target review'), arm.then(r => { throw Error(JSON.stringify(r)); })]);
  assert.match((author.Ed.E.frame ?? author.Ed.E.implicit).preview.buffer.text, /\+ word/);
  for (const k of ['y','e','s','RET']) author.Ed.feedKey(k);
  assert.equal((await arm).error, undefined);
  assert.equal(read(), 'previous\n');
  author.show(source, source.text.indexOf('word')); await author.key('X');
  await until(() => replica.text.includes('Xword'), 'source edit settled');
  await author.command('save-buffer'); await until(() => read() === 'Xword\n', 'approved Org bytes');
  await until(() => target.text === 'Xword\n' && !target.modified, 'target adoption');
  const preview = author.Ed.makeTanglePreview(source, 'paper', out);
  assert.equal(author.L.call('tangle-preview-bytes', [preview]), Buffer.from(read()).toString('hex'));
  const p = source.text.indexOf('paper');
  // The committed bytes look identical afterward. The reviewed header did not survive.
  let disarmed = false;
  author.wire.incoming = (m, deliver) => {
    if (m.t === 'msg' && /disarm/i.test(m.text ?? '')) disarmed = true;
    deliver();
  };
  const changed = await oracle.open(id);
  const ack = await oracle.edit(id, changed.ver!, [[p, 'paper', ''], [p, '', 'paper']]);
  assert.equal(ack.t, 'ack', JSON.stringify(ack)); await until(() => source.sver === ack.ver, 'retouched header delivered');
  await until(() => disarmed, 'reviewing frame told its Org header was retired');
  author.show(source, source.text.indexOf('Xword')); await author.key('Y');
  await until(() => replica.text.includes('YXword'), 'later edit settled');
  await author.command('save-buffer');
  await until(() => readFileSync(join(dir.dirs.notes,id),'utf8').includes('YXword'), 'source save succeeded');
  assert.equal(read(), 'Xword\n');
});
