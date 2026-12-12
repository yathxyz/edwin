import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';

const original = 'original\n', replacement = 'replacement\n';
async function fixture(t: TestContext, fault?: string) {
  const { author, peer, oracle, dir, note, stop } = await sharedFrames({ fault }); t.after(stop);
  const id = 'save-as.txt', file = join(dir.dirs.notes, id);
  note(id, original);
  const target = await author.sync.open(id), copy = await peer.sync.open(id);
  await oracle.open(id);
  const { Ed } = author;
  const frame = () => Ed.makeFrame(null, { backend: { size: () => ({ cols: 60, rows: 14 }), draw() {} } });
  const a = frame(), b = frame();
  t.after(() => { b.destroy(); a.destroy(); });
  const source = Ed.getBufferCreate('Save-as source');
  Ed.insertText(source, replacement);
  Ed.selectFrame(a); author.show(source);
  b.showBuffer(source);
  Ed.hooks.readFileName = () => Promise.resolve(file);
  const published: string[] = [];
  peer.wire.incoming = (msg, deliver) => {
    if (msg.t === 'edits' && msg.buf === id && msg.ops.some((op: unknown[]) => op[2] === replacement))
      published.push(readFileSync(file, 'utf8'));
    deliver();
  };
  async function approve() {
    const saving = author.command('write-file');
    await until(() => /overwrite it/i.test(Ed.E.prompt ?? ''), 'server overwrite question');
    Ed.feedKey('y', true);
    return { saving };
  }
  function holdCommit() {
    const commit = Promise.withResolvers<() => void>();
    author.wire.outgoing = (msg, send) => {
      if (msg.buf === id && (msg.t === 'save' || msg.t === 'save-as' && typeof msg.text === 'string')) commit.resolve(send);
      else send();
    };
    return commit.promise;
  }
  return { author, oracle, a, b, source, target, copy, id, file, published, approve, holdCommit };
}

for (const race of ['client', 'disk'] as const) test(`server save-as leaves only ${race} changes when its approved target changes`, async t => {
  const f = await fixture(t), commit = f.holdCommit();
  const { saving } = await f.approve(), send = await commit;
  if (race === 'client') {
    const base = (await f.oracle.open(f.id)).ver!;
    assert.equal((await f.oracle.edit(f.id, base, [[0, '', 'peer ']])).t, 'ack');
    await until(() => f.copy.text.startsWith('peer '), 'peer edit');
  } else writeFileSync(f.file, 'external\n');
  send(); await saving;
  assert.ok(!f.target.text.includes(replacement), 'a refused save-as changed the author’s target');
  assert.deepEqual(f.published, [], 'refused replacement leaked to a peer');
  assert.equal(readFileSync(f.file, 'utf8'), race === 'client' ? original : 'external\n');
  if (race === 'client') assert.equal(f.copy.text, 'peer ' + original);
  assert.ok(f.source.modified);
});

test('server save-as cannot follow a name retargeted after approval', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t), commit = f.holdCommit();
  const link = f.file + '.link', other = f.file + '.other';
  writeFileSync(other, 'other\n');
  symlinkSync(f.file, link);
  f.author.Ed.hooks.readFileName = () => Promise.resolve(link);
  const { saving } = await f.approve(), send = await commit;
  unlinkSync(link); symlinkSync(other, link);
  send(); await saving;
  await until(() => /changed|no longer resolves/i.test(f.a.echo), 'retargeting refusal');
  assert.equal(readFileSync(f.file, 'utf8'), original);
  assert.equal(readFileSync(other, 'utf8'), 'other\n');
  assert.equal(f.target.text, original);
  assert.deepEqual(f.published, []);
});

test('a rejected server save-as never publishes replacement bytes while the other frame edits the source', async t => {
  const f = await fixture(t, 'enospc-save'), commit = f.holdCommit();
  const { saving } = await f.approve(), send = await commit;
  const { Ed } = f.author;
  Ed.selectFrame(f.b);
  Ed.insertText(f.source, 'later ');
  f.b.echo = 'second frame';
  send(); await saving;
  await until(() => f.a.echo || f.b.echo !== 'second frame', 'save-as error report');
  assert.deepEqual(f.published, [], 'failed write was broadcast as an ordinary edit');
  assert.equal(f.target.text, original);
  assert.equal(readFileSync(f.file, 'utf8'), original);
  assert.equal(f.source.text, 'later ' + replacement);
  assert.ok(f.source.modified);
  assert.match(f.a.echo, /ENOSPC|no space/i);
  assert.equal(f.b.echo, 'second frame');
});

test('server save-as publishes accepted bytes to the author and peers only once the destination has them', async t => {
  const f = await fixture(t), commit = f.holdCommit();
  const { saving } = await f.approve(), send = await commit;
  const { Ed } = f.author;
  Ed.selectFrame(f.b); f.b.echo = 'second frame';
  send();
  Ed.insertText(f.source, 'later ');
  await saving;
  await until(() => f.copy.text === replacement && !f.copy.modified, 'peer observes the saved replacement');
  await until(() => /Wrote .*Server/.test(f.a.echo + f.b.echo), 'save-as acknowledgement');
  assert.match(f.a.echo, /Wrote .*Server/);
  assert.equal(f.b.echo, 'second frame');
  assert.equal(f.a.sel.buffer, f.target);
  assert.equal(f.b.sel.buffer, f.source);
  assert.equal(f.source.text, 'later ' + replacement);
  assert.ok(f.source.modified, 'a successful receipt only covers its submitted bytes');
  assert.equal(f.target.text, replacement);
  assert.deepEqual(f.published, [replacement], 'peer must see already-published disk bytes');
  assert.equal(readFileSync(f.file, 'utf8'), replacement);
});

test('writing the same visited server file waits for its existing edit and adds the requested newline', async t => {
  const f = await fixture(t), { Ed, L } = f.author;
  f.author.show(f.target);
  L.evalText('(set! require-final-newline #t)');
  const blocked = Promise.withResolvers<() => void>();
  f.author.wire.incoming = (msg, deliver) => {
    if (msg.t === 'ack' && msg.buf === f.id) blocked.resolve(deliver);
    else deliver();
  };
  Ed.replaceText(f.target, 0, f.target.rope.length, 'edited');
  const ack = await blocked.promise;
  f.author.wire.incoming = undefined;
  const saving = L.call('write-file', [f.file]);
  ack(); await saving;
  await until(() => f.copy.text === 'edited\n' && !f.copy.modified, 'same-file save on the peer');
  assert.equal(readFileSync(f.file, 'utf8'), 'edited\n');
  assert.equal(f.target.text, 'edited\n');
  assert.equal(f.target.modified, false);
});
