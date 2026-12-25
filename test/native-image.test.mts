// The standalone Scheme image (native/js/image-runtime.mts) over real files: what it records of a run by hand.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-native-image-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const config = path.join(root, 'config/edwin'), init = path.join(config, 'init.scm');
fs.mkdirSync(path.join(config, 'lisp'), { recursive: true });
const host = createHost({ workers: false }) as NodeHost & { files?: unknown; dirs?: unknown };
const Ed: Edwin = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
host.dirs = { home: root, cwd: root, config, state: root };
host.files = {
  cwd: root, exists: fs.existsSync, resolve: (p: string) => path.resolve(root, p.replace(/^~/, root)),
  read: (p: string) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null),
  write: (p: string, text: string) => fs.writeFileSync(p, text),
  list: () => [], truename: (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : p), label: (p: string) => p.replace(root, '~'), temp: [],
};
const kind = (p: string) => { const st = fs.lstatSync(p, { throwIfNoEntry: false }); return st ? { kind: st.isDirectory() ? 'dir' : 'file', size: st.size } : null; };
Object.assign(globalThis, {
  __n: {
    pathAbsent: (p: string) => !fs.existsSync(p), lstat: kind, mkdirs: (p: string) => fs.mkdirSync(p, { recursive: true }),
    readRegularFileBytes: (p: string) => fs.readFileSync(p), decodeUtf8: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
    appendFile: (p: string, text: string) => fs.appendFileSync(p, text), writeFile: (p: string, text: string) => fs.writeFileSync(p, text),
    rename: fs.renameSync, remove: (p: string) => fs.rmSync(p), readDir: (p: string) => fs.readdirSync(p).map(name => [name]),
    aiSha256: (s: string) => createHash('sha256').update(s).digest('hex'), tryStateLock: () => 1, releaseStateLock() {},
  },
  EdNativeHost: { STATE_DIR: root, env: () => null, join: path.join, dirname: path.dirname, resolve: (p: string) => path.resolve(p), truename: (p: string) => fs.realpathSync(p) },
});
const module = new URL('../native/js/image-runtime.mts', import.meta.url);
(await import(module.href)).installStandaloneImage(config, () => Ed.loadUserInit(), () => {});

const type = async (s: string) => { for (const ch of s) Ed.feedKey(ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch); await Ed.whenIdle(); };
const entries = () => fs.existsSync(path.join(root, 'scheme-image/image.jsonl'))
  ? fs.readFileSync(path.join(root, 'scheme-image/image.jsonl'), 'utf8').split('\n').filter(l => l.includes('"form"')).map(l => JSON.parse(l).form as string) : [];
const value = (name: string) => L.evalText(name);

test(':so of a configuration file runs it and records nothing; what no file keeps is recorded', async () => {
  fs.writeFileSync(init, '(define image-a 1)\n');
  fs.writeFileSync(path.join(config, 'lisp/more.scm'), '(define image-b 1)\n');
  fs.writeFileSync(path.join(root, 'other.scm'), '(define image-c 1)\n');
  fs.symlinkSync(config, path.join(root, 'link'));
  for (const file of [init, path.join(config, 'lisp/more.scm'), path.join(root, 'link/init.scm')]) {
    await type(`:e ${file}\n`);
    await type(':so\n');
    assert.deepEqual(entries(), [], file);
  }
  await type(`:e ${init}\n`);
  E.current.text = '(define image-a 2)\n';
  await type(':so\n');
  assert.equal(value('image-a'), 2, 'the text as it stands runs');
  assert.deepEqual(entries(), []);
  await type(`:so ${init}\n`);
  assert.deepEqual([value('image-b'), entries()], [1, []]);

  await type(`:e ${path.join(root, 'other.scm')}\n`);
  await type(':so\n');
  assert.deepEqual(entries(), ['(define image-c 1)'], 'a file no start runs');
  Ed.setWindowBuffer(Ed.getBufferCreate('unsaved.scm'));
  E.current.text = '(define image-d 1)\n';
  await type(':so\n');
  assert.deepEqual(entries(), ['(define image-c 1)', '(define image-d 1)']);
});

test(':so of a configuration file records what the image has an older value of: that value would win at the next start', async () => {
  const before = entries();
  await type(`:e ${init}\n`);
  E.current.text = '(define image-a 3)\n(define image-d 2)\n';
  await type(':so\n');
  assert.deepEqual(entries(), [...before, '(define image-d 2)']);
});

test('the shipped init.scm leads to the own one: :so records none of it, :w names the file to write', async () => {
  const before = entries(), shipped = E.buffers.find((b: { shippedConfig?: string }) => b.shippedConfig === 'init.scm');
  shipped.file = null; // as the desktop program shows it
  Ed.setWindowBuffer(shipped);
  await type(':so\n');
  assert.match(E.echo, /Evaluated init\.scm/);
  assert.deepEqual(entries(), before);
  fs.rmSync(config, { recursive: true });
  Object.assign(host.files!, { tree: { mkdir: (p: string) => fs.mkdirSync(p, { recursive: true }) } });
  await type(':w\n');
  assert.ok(fs.existsSync(config), 'the name given can be visited');
  assert.match(E.echo, /own; put your settings in ~\/config\/edwin\/init\.scm \(:e ~\/config\/edwin\/init\.scm\)/);
});
