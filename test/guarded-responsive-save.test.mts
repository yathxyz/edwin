import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { Buffers, type SBuf } from '../server/buffers.mts';
import { Authority } from '../server/paths.mts';
import { makeDir } from './edit-client.mts';
import { startEdwin } from './headless.mts';

const { Ed } = await startEdwin({ workers: false, mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });

test('another buffer can edit and revoke a pending save before publication', async t => {
  const dir = makeDir(), target = path.join(dir.root, 'large.txt'), other = path.join(dir.root, 'small.txt');
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const B = new Buffers({ Ed, stateDir: dir.dirs.state, auth: new Authority(dir.cfg), log });
  t.after(async () => { await B.shutdown(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  const initial = 'x'.repeat(1024 * 1024) + '\n';
  fs.writeFileSync(target, initial); fs.writeFileSync(other, 'small\n');
  const src = B.resolve(target) as SBuf, peer = B.resolve(other) as SBuf;
  B.watcher.close();
  await B.replaceText(src, 'edited\n', { kind: 'server' }, { plain: true });
  await src.drainFileOps();
  // Schedule the other request *during* old-file verification, not at save
  // admission: one initial yield followed by synchronous bulk I/O is not enough.
  const { ino, dev } = fs.statSync(target), open = fs.openSync;
  let peerRequest: Promise<unknown> | undefined;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    const fd = open(...args), flags = args[1];
    const stat = !peerRequest && typeof flags === 'number' && !(flags & (0o10000000 | fs.constants.O_WRONLY | fs.constants.O_RDWR))
      ? fs.fstatSync(fd) : null;
    if (stat?.ino === ino && stat.dev === dev) {
      peerRequest = turn().then(() => {
        const edit = B.replaceText(peer, 'still responding\n', { kind: 'server' });
        src.setReadOnly('write permission withdrawn');
        return edit;
      });
    }
    return fd;
  });
  const err = await B.save(src).then(() => null, (err: Error) => err);
  assert.ok(peerRequest, 'the checked save opened the accepted file for content');
  await peerRequest;
  assert.match(err?.message ?? 'published', /permission withdrawn/);
  assert.equal(peer.text, 'still responding\n');
  assert.equal(fs.readFileSync(target, 'utf8'), initial);
  assert.equal(src.modified, true);
});

for (const utf16 of [false, true]) test(`chunked ${utf16 ? 'UTF-16LE BOM and CRLF' : 'UTF-8'} save keeps a split scalar and distinguishes the checkpoint from disk framing`, async t => {
  const dir = makeDir(), target = path.join(dir.root, 'encoded.txt');
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const B = new Buffers({ Ed, stateDir: dir.dirs.state, auth: new Authority(dir.cfg), log });
  t.after(async () => { await B.shutdown(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  fs.writeFileSync(target, utf16 ? Buffer.from('\ufeffold\r\n', 'utf16le') : 'old\n');
  const sb = B.resolve(target) as SBuf;
  const text = 'x'.repeat(256 * 1024 - 1) + '\u{1f642}\nnext';
  await B.replaceText(sb, text, { kind: 'server' }, { plain: true });
  await B.save(sb);
  const expected = utf16 ? Buffer.from('\ufeff' + text.replace('\n', '\r\n') + '\r\n', 'utf16le') : Buffer.from(text + '\n');
  assert.deepEqual(fs.readFileSync(target), expected);
  assert.equal(sb.fileState!.disk.revision!.content, createHash('sha256').update(expected).digest('hex'));
  assert.equal(sb.savedHash, createHash('sha256').update(text).digest('hex'));
  assert.equal(fs.readFileSync(path.join(dir.dirs.state, 'buffers', sb.jid + '.saved'), 'utf8'), text);
  assert.equal(sb.modified, false);
});
