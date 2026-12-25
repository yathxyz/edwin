// The core's seams for the desktop program (DT1): a host file system (host.files), leaving with an exit status
// (hooks.killEmacs), suspending, the input half of the display seam, and persistent tables read again.
// The Node host stands in for host-native.ts; the program itself is tested by native/tests.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { installVcPathIdentities } from './vc-test-helpers.mts';
import { checkedLocalFiles } from './checked-local-files.mts';
import vm from 'node:vm';
import { FILES, createHost, loadEdwin, coreSource } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';

type Globals = typeof globalThis & { L: Edwin };
const NATIVE_JS = new URL('../native/js', import.meta.url).pathname;
/* host.files, as host-native.ts shapes it (the Node host has none of its own). */
interface HostFiles {
  cwd: string;
  resolve(n: string): string; label(p: string): string; read(n: string): string | null; write(n: string, t: string, format?: EdFileFormat): void; remove(n: string): void;
  writeChecked?(name: string, text: string, format: EdFileFormat | undefined, expected: EdWritableDiskRevision): EdDiskFileRevision;
  preview(n: string): Promise<string | null>;
  list(): string[]; exists(n: string): boolean; truename(n: string): string;
  pathFromBytes?(bytes: Uint8Array): string | null;
  readDisk?(name: string): EdDecodedFile | null;
  readRegularDisk?(name: string, max: number): (EdDecodedFile & { bytes: number }) | null;
}

const host = createHost({ workers: false }) as NodeHost & { files?: HostFiles };
const Ed = loadEdwin(host);
Ed.boot({ host });
await Ed.whenIdle();
const E = Ed.E, L = (globalThis as Globals).L;
const feed = async (keys: string[]) => { for (const k of keys) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const ev = (src: string) => { L.resetOps(); return L.evalText(src); };
ev('(set! display-line-numbers #f) (global-auto-revert-mode 0)');

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edwin-native-host-'));
const disk = checkedLocalFiles(dir, globalThis.EdFileCodec);
after(() => fs.rm(dir, { recursive: true, force: true }));
let failWrites = false;
host.files = {
  ...disk,
  label: p => path.relative(dir, p),
  async preview(n) { return disk.read(n); },
  writeChecked(...args: Parameters<typeof disk.writeChecked>) {
    if (failWrites) throw new Error('Permission denied');
    return disk.writeChecked(...args);
  },
  remove(n) { rmSync(disk.resolve(n), { force: true }); },
  list: () => readdirSync(dir),
};
const exits: number[] = [];
let suspended = 0;
Ed.hooks.killEmacs = (code: number) => exits.push(code);
Ed.hooks.suspendFrame = () => { suspended++; };

let size = { cols: 60, rows: 16 }, model: Edwin = null; // any: the display model is built by the core, outside this program's types
const frame = Ed.makeFrame(null, { backend: { tty: true, size: () => size, draw: (m: Edwin) => { model = m; } } });
frame.focused = true;
const fresh = async () => {
  await keys('ESC'); if (E.mini) Ed.abortMini();
  Ed.deleteOtherWindows();
  for (const b of E.buffers.slice()) if (b.file) Ed.closeServerBuffer(b);
  exits.length = 0;
};

test('boot.ts loads the core files in host-node.cts\'s order', () => {
  const src = readFileSync(new URL('../native/js/boot.ts', import.meta.url), 'utf8');
  const m = /const FILES(?::[^=]*)? = (\[[^\]]*\])/.exec(src);
  assert.deepEqual(JSON.parse(m![1].replace(/'/g, '"')), FILES);
});

test('with host.files a file is a path: visit reads it, the buffer keeps the absolute name, save writes it', async () => {
  await fresh();
  disk.write('notes.txt', 'one\ntwo\n');
  await type(':e notes.txt\n');
  const b = E.current;
  assert.equal(b.name, 'notes.txt');
  assert.equal(b.file, disk.resolve('notes.txt'));
  assert.equal(b.text, 'one\ntwo\n');
  await type('Ax');
  await keys('ESC');
  await type(':w\n');
  assert.equal(disk.read('notes.txt'), 'onex\ntwo\n');
  assert.equal(E.echo, 'Wrote notes.txt');
});

test('a file under a second name (a symbolic link) is the buffer already open', async () => {
  await fresh();
  disk.write('real.txt', 'r\n'); await fs.symlink(disk.resolve('real.txt'), disk.resolve('alias.txt'));
  await type(':e real.txt\n');
  const b = E.current;
  await type(':e alias.txt\n');
  assert.equal(E.current, b);
  assert.equal(E.buffers.filter((x: Edwin) => x.file).length, 1);
});

test('SSH accepts only a bounded listing of single components for the requested directory', async () => {
  const entry = { name: 'child', kind: 'file', size: 2, mtime: 0, mode: 0o600, revision: '1:2:3' };
  const listing = { dir: '/tree', identity: '1:1:0', truncated: false, entries: [entry] };
  let reply: unknown = listing;
  const ctx = vm.createContext({ Ed: { ...Ed, hooks: {} }, L, __n: { load() {} }, edwinRemoteHelper: '',
    performance, crypto: { randomUUID: () => 'id' }, EdNativeHost: { async runSsh() {
      if (reply === null) return { status: 'exited', code: 255, stderr: 'disconnected' };
      const text = JSON.stringify(['id', 'list', reply]) + '\n';
      return { status: 'exited', code: 0, stdoutChunks: [text], stdoutBytes: text.length };
    } } });
  vm.runInContext(coreSource('remote-files', NATIVE_JS).text, ctx);
  const list = () => ctx.Ed.hooks.remoteFiles.list('/ssh:test:/tree', true);
  assert.equal((await list()).entries[0].name, 'child');
  for (reply of [
    { ...listing, dir: '/other' }, { ...listing, entries: [{ ...entry, name: 'two/components' }] },
    { ...listing, entries: [{ ...entry, name: '.' }] }, { ...listing, entries: [{ ...entry, mode: 'bad' }] },
    { ...listing, entries: [entry, entry] }, { ...listing, entries: Array(10001).fill(entry) },
  ]) await assert.rejects(list(), /Invalid SSH directory listing/);
  const remote = ctx.Ed.hooks.remoteFiles, current = remote.pinDirectory('/ssh:test:/tree'), other = remote.pinDirectory('/ssh:peer:/tree');
  assert.throws(() => remote.pinDirectory('/ssh:bad#0:/tree'), /Invalid SSH file name/);
  reply = null; await assert.rejects(list(), /disconnected/);
  assert.equal(current(), false); assert.equal(other(), true);
});

test('SSH directory views request metadata only for the selected names and directory identity', async () => {
  const status = { dir: '/tree', identity: '1:2:3', truncated: false, skippedNames: 0, skippedDirs: 0 };
  const e = { name: 'b', kind: 'file', size: 2, mtime: 0, mode: 0o600, revision: '1:4:5' };
  const calls: unknown[] = [];
  let page = e, oversized = false;
  const ctx = vm.createContext({ Ed: { ...Ed, hooks: {} }, L, __n: { load() {} }, edwinRemoteHelper: '',
    performance, crypto: { randomUUID: () => 'id' }, EdNativeHost: {
      async runSsh(_dest: string, _port: string, cmd: string, _input: null, _g: number, push: (s: string) => void) {
        const [id, op, path, ...args] = JSON.parse(cmd.slice(cmd.lastIndexOf("'[") + 1, -1));
        calls.push([op, path, ...args]);
        if (oversized) {
          for (let i = 0; i < 1024; i++) push(JSON.stringify([id, op, [[String(i), 'file', false]]]).padEnd(8300) + '\n');
        }
        const rows = op === 'list-index' ? [['a', 'dir', true], ['b', 'file', false]] : [page];
        push(JSON.stringify([id, op, rows]) + '\n' + JSON.stringify([id, op, status]) + '\n');
        return { status: 'exited', code: 0 };
      },
    } });
  vm.runInContext(coreSource('remote-files', NATIVE_JS).text, ctx);
  const listing = await ctx.Ed.hooks.remoteFiles.list('/ssh:test:/tree', true, undefined, undefined, { order: 'dired', limit: 1 });
  assert.deepEqual(Array.from(listing.index, (k: Edwin) => k.name), ['a', 'b']);
  assert.equal((await listing.materialize(['b']))[0].revision, e.revision);
  assert.deepEqual(calls, [['list-index', '/tree'], ['list-rows', '/tree', status.identity, ['b']]]);
  page = { ...e, name: 'a' };
  await assert.rejects(listing.materialize(['b']), /Invalid SSH directory listing/);
  oversized = true;
  await assert.rejects(ctx.Ed.hooks.remoteFiles.list('/ssh:test:/tree', true, undefined, undefined, { order: 'dired', limit: 1 }), /Invalid SSH reply/);
});

test('host-native.ts: foo, ./foo and bar/../foo are one path; ~ is the home directory', () => {
  const src = coreSource('host-native', NATIVE_JS).text;
  const N = { edwind: () => null, env: (k: string) => ({ HOME: '/home/u' } as Record<string, string>)[k], cwd: () => '/w', realpath: (p: string) => (p === '/w/l' ? '/w/t' : null) };
  const ctx = vm.createContext({ __n: N });
  vm.runInContext(src, ctx);
  const H = ctx.EdNativeHost;
  for (const n of ['foo', './foo', 'bar/../foo', './/foo', '/w/./foo', '../w/foo']) assert.equal(H.resolve(n), '/w/foo', n);
  assert.equal(H.resolve('~/a/../b'), '/home/u/b');
  assert.equal(H.resolve('/../x'), '/x');
  assert.equal(H.truename('./l'), '/w/t');
  assert.equal(H.truename('new.txt'), '/w/new.txt');
  assert.equal(H.truename(String.raw`data\file`), String.raw`/w/data\file`);
});

test('cancelling a desktop directory scan before its first reply revokes the worker request', async () => {
  const cancelled: number[] = [];
  const ctx = vm.createContext({ __n: {
    env: () => null, cwd: () => '/work', edwind: () => null, moduleSuffix: () => null,
    realpath: () => null, treeScan: () => 53, cancelFileIo: (id: number) => cancelled.push(id),
  } });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  let cancel!: () => void;
  const scan = ctx.EdNativeHost.createHost().files.tree.scan('/work', undefined, undefined, (stop: () => void) => { cancel = stop; });
  cancel();
  await assert.rejects(scan, /cancelled/i);
  assert.deepEqual(cancelled, [53]);
});

test('cancelling one pending save inspection does not cancel the next inspection of that path', async () => {
  type Reply = (value: EdDiskRevision, error: null) => void;
  const replies: Reply[] = [], cancelled: number[] = [];
  const ctx = vm.createContext({ __n: {
    env: () => null, cwd: () => '/work', edwind: () => null, moduleSuffix: () => null,
    realpath: () => null, diskStateAsync: (_path: string, reply: Reply) => replies.push(reply),
    cancelFileIo: (id: number) => cancelled.push(id),
  } });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const files = ctx.EdNativeHost.createHost().files;
  let cancel!: () => void;
  const stale = files.diskStateAsync('notes', undefined, (stop: () => void) => { cancel = stop; });
  const next = files.diskStateAsync('notes');
  cancel(); await assert.rejects(stale, /cancelled/i);
  assert.deepEqual(cancelled, [1]);
  const now = { kind: 'missing', parent: '/work' } as const;
  replies[1](now, null); assert.equal(await next, now);
});

test('host-native.ts: repeated home separators do not select a root-relative module', () => {
  const loaded: string[] = [];
  const ctx = vm.createContext({ __n: {
    env: (k: string) => k === 'HOME' ? '/home/u' : null, cwd: () => '/w',
    realpath: () => null, edwind: () => null,
    moduleSuffix: () => '.so', modulePath: (p: string) => p, moduleLoad: (p: string) => loaded.push(p),
  } });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  assert.equal(ctx.EdNativeHost.createHost().modules.load('~//plugins/x.so'), true);
  assert.deepEqual(loaded, ['/home/u/plugins/x.so']);
});

test('host-native.ts: a frame of an SSH edwind runs no code of this machine', () => {
  const host = (socket: string | null) => {
    const ctx = vm.createContext({ EdPool: { setSize() {} }, __n: {
      env: () => null, cwd: () => '/w', realpath: () => null, workerCount: () => 1, procSpawn() {},
      edwind: () => socket && [socket], moduleSuffix: () => '.so', modulePath: (p: string) => p, moduleLoad() {},
    } });
    vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
    const host = ctx.EdNativeHost.createHost({ storage: {} });
    host.init();
    return ['proc', 'runProgram', 'modules'].filter(k => host[k]);
  };
  assert.deepEqual(host('ssh://box/run/edwind.sock'), []);
  for (const local of [null, '/run/edwind.sock']) assert.deepEqual(host(local), ['proc', 'runProgram', 'modules']);
});

test('host-native.ts: a file dropped on a frame of an SSH edwind is known by its last name alone', () => {
  const files = new Map([['/home/u/a/notes.txt', 'first'], ['/home/u/b/notes.txt', 'second'], ['/home/u/.local/state/edwin/storage.json', '{}'], ['/home/u/.profile', 'dot']]);
  const dirs = new Set([...files.keys()].flatMap(f => f.split('/').map((_, i, all) => all.slice(0, i).join('/') || '/')));
  const there = (p: string) => files.has(p) || dirs.has(p);
  const ctx = vm.createContext({ EdFileCodec: { decode: (text: string) => ({ text }) }, __n: {
    env: (k: string) => k === 'HOME' ? '/home/u' : null, cwd: () => '/home/u', edwind: () => ['ssh://box/run/edwind.sock'],
    realpath: (p: string) => there(p) ? p : null, stat: (p: string) => there(p) ? { dir: dirs.has(p) } : null, lstat: (p: string) => there(p) ? {} : null,
    readFileBytes: (p: string) => files.get(p) ?? null,
  } });
  vm.runInContext(coreSource('scheme').text, ctx);
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const H = ctx.EdNativeHost, host = H.createHost().files, plain = /plain edwin/;
  const read = (name: string) => host.read(name);
  assert.equal(host.handedOnly, true);
  assert.throws(() => read('./notes.txt'), plain);
  assert.deepEqual(['a/notes.txt', 'b/notes.txt', 'a/notes.txt', '.profile'].map(f => H.handOver('/home/u/' + f, true)),
    ['./notes.txt', './notes (2).txt', './notes.txt', './.profile']);
  assert.deepEqual(['./notes.txt', 'notes (2).txt', './.profile'].map(read), ['first', 'second', 'dot']);
  for (const given of ['/home/u/a', '/home/u/.local/state/edwin/storage.json', '/home/u/.config/edwin/init.scm']) assert.throws(() => read(H.handOver(given, true)), plain);
  for (const guess of ['/home/u/a/notes.txt', '~/a/notes.txt', 'a/notes.txt', 'a/../notes.txt']) assert.throws(() => read(guess), plain);
  assert.deepEqual([...host.list()], ['./notes.txt', './notes (2).txt', './.profile']);
});

test('host-native.ts refuses an unpaired surrogate before saving a new file without a format', () => {
  let written: Buffer | undefined;
  const ctx = vm.createContext({ TextEncoder, TextDecoder, __n: {
    env: () => null, cwd: () => '/work', realpath: () => null, edwind: () => null,
    moduleSuffix: () => null,
    writeCheckedDisk: (_path: string, bytes: Uint8Array) => { written = Buffer.from(bytes); },
  } });
  vm.runInContext(coreSource('file-codec').text, ctx);
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const files: HostFiles = ctx.EdNativeHost.createHost().files;
  const missing: EdDiskMissingRevision = { kind: 'missing', parent: 'work' };
  assert.throws(() => files.writeChecked!('new.txt', '\ud800', undefined, missing), /unpaired surrogate/);
  assert.equal(written, undefined);
  files.writeChecked!('new.txt', 'café\n', undefined, missing);
  assert.deepEqual(written, Buffer.from('café\n'));
});

test('a checked desktop save keeps a scalar spanning batches and cannot publish after its guard expires', async () => {
  const worker = vm.createContext({ __n: { encodeUtf8: (text: string) => Buffer.from(text) } });
  const jobs = new Map<string, (input: unknown) => Uint8Array>();
  const receipt: EdDiskFileRevision = { kind: 'file', identity: 'file', stamp: '1', parent: '/work', location: '/work',
    content: 'saved', permissions: 'rw', links: 1 };
  let written = Buffer.from('original');
  const ctx = vm.createContext({ EdPool: {
    size: 2,
    define(name: string, fn: Function, deps: Function[]) {
      jobs.set(name, vm.runInContext(`(function () { ${deps.join('\n')}; return (${fn}); })()`, worker));
    },
    async run(name: string, input: unknown) { return jobs.get(name)!(structuredClone(input)); },
  }, __n: {
    env: () => null, cwd: () => '/work', realpath: () => null, edwind: () => null,
    moduleSuffix: () => null,
    writeCheckedDiskAsync(_path: string, bytes: Uint8Array | Uint8Array[], _rev: unknown, _force: boolean,
      reply: (value: EdDiskFileRevision, error: null) => void) {
      written = Buffer.concat(Array.isArray(bytes) ? bytes : [bytes]); reply(receipt, null);
    },
  } });
  vm.runInContext(coreSource('file-codec').text, ctx);
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const files = ctx.EdNativeHost.createHost().files, Rope = E.current.rope.constructor;
  const rope = new Rope('x'.repeat((1 << 20) - 1) + '\ud834');
  rope.append('\udd1e\nend');
  const format: EdFileFormat = { encoding: 'utf-8', bom: true, eol: 'crlf', binary: false };
  const expected = Buffer.from('\ufeff' + 'x'.repeat((1 << 20) - 1) + '𝄞\r\nend');
  assert.equal(await files.writeCheckedAsync('notes', rope.fork(), format, receipt, false, () => {}), receipt);
  assert.deepEqual(written, expected);

  let valid = true;
  const pending = files.writeCheckedAsync('notes', new Rope('stale'), undefined, receipt, false, () => {
    if (!valid) throw new Error('Buffer changed before publication');
  });
  valid = false;
  await assert.rejects(pending, /Buffer changed/);
  assert.deepEqual(written, expected);

  // A file that can only be written in place is left alone until the caller has the text in a safe place.
  const steps: string[] = [], n = ctx.__n, write = n.writeCheckedDiskAsync;
  n.writeCheckedDiskAsync = (path: string, bytes: Uint8Array, rev: unknown, force: boolean, reply: (value: null, error: Error) => void,
    secret: undefined, inPlace: boolean) => {
    steps.push(inPlace ? 'in place' : 'refused');
    if (inPlace) return write(path, bytes, rev, force, reply);
    bytes.fill(0); // The real one takes them away.
    reply(null, Object.assign(new Error('in place'), { inPlace: true }));
  };
  assert.equal(await files.writeCheckedAsync('notes', new Rope('linked'), undefined, receipt, false, () => {}, () => steps.push('safe')), receipt);
  assert.deepEqual(steps, ['refused', 'safe', 'in place']);
  assert.equal(String(written), 'linked');
});

test('host-native.ts routes previews through the native response callback without visiting the file', async () => {
  const replies: ((bytes: Uint8Array | null) => void)[] = [];
  const ctx = vm.createContext({ __n: {
    encodeUtf8: (text: string) => new TextEncoder().encode(text),
    decodeUtf8: (bytes: Uint8Array, normalizeCRLF?: true) => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        return normalizeCRLF && text.includes('\r\n') && !/(^|[^\r])\n/.test(text)
          ? [text.replace(/\r\n/g, '\n')] : text;
      } catch { return null; }
    },
    env: () => null, cwd: () => '/work', now: () => 0,
    moduleSuffix: () => null, realpath: () => null, edwind: () => null,
    stat: () => assert.fail('preview must not synchronously stat the file'),
    readFile: () => assert.fail('preview must not use the synchronous full-file read'),
    readFileBytes: () => assert.fail('preview must not use the synchronous full-file read'),
    previewFile: (path: string, done: (bytes: Uint8Array | null) => void) => {
      assert.equal(path, '/work/notes/sample.md');
      replies.push(done);
    },
  } });
  for (const name of ['prelude', 'host-native']) vm.runInContext(coreSource(name, NATIVE_JS).text, ctx);
  vm.runInContext(coreSource('file-codec').text, ctx);
  const files: HostFiles = ctx.EdNativeHost.createHost().files;
  const first = files.preview('./notes/sample.md');
  const second = files.preview('notes/sample.md');
  assert.equal(replies.length, 2);
  replies[1](null);
  assert.equal(await second, null);
  replies[0](new TextEncoder().encode('\uFEFFone\r\ntwo\r\n'));
  assert.equal(await first, 'one\ntwo\n');
  const latin = files.preview('notes/sample.md');
  replies[2](new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
  assert.equal(await latin, 'café');
  const binary = files.preview('notes/sample.md');
  replies[3](new Uint8Array([0x61, 0, 0x62]));
  assert.equal(await binary, null);
  const capped = files.preview('notes/sample.md');
  const prefix = new Uint8Array(65537).fill(0x61);
  prefix[65535] = 0xc3;
  prefix[65536] = 0xa9;
  replies[4](prefix);
  assert.equal(await capped, 'a'.repeat(65535), 'the lookahead is not part of the preview');
  const exact = files.preview('notes/sample.md');
  replies[5](new Uint8Array(65536).fill(0x61));
  assert.equal(await exact, 'a'.repeat(65536), 'an exact-fit file is not truncated');
});

test('the disk codec round-trips BOMs, Latin-1, mixed newlines and binary bytes', () => {
  const utf8 = (text: string) => Buffer.from(text, 'utf8');
  const utf16 = Buffer.from('\uFEFFone\r\n𝄞é\r\n', 'utf16le');
  const cases: [bytes: Buffer, text: string, encoding: EdFileEncoding, bom: boolean, eol: EdFileFormat['eol'], binary?: boolean][] = [
    [utf8('valid é'), 'valid é', 'utf-8', false, 'lf'],
    [utf8('\uFEFF\uFEFFé\r\n'), '\uFEFFé\n', 'utf-8', true, 'crlf'],
    [utf8('one\r\ntwo\nthree\r'), 'one\r\ntwo\nthree\r', 'utf-8', false, 'lf'],
    [utf16, 'one\n𝄞é\n', 'utf-16le', true, 'crlf'],
    [Buffer.from(utf16).swap16(), 'one\n𝄞é\n', 'utf-16be', true, 'crlf'],
    [Buffer.from([0xc3, 0x28, 0x0d, 0x0a, 0xe9, 0x80]), 'Ã(\né\u0080', 'latin-1', false, 'crlf'],
    [Buffer.from([0x61, 0, 0x62, 0xff]), 'a\0bÿ', 'latin-1', false, 'lf', true],
    [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]), '\u0089PNGÿ', 'latin-1', false, 'lf', true],
  ];
  for (const [bytes, text, encoding, bom, eol, binary = false] of cases) {
    const disk = EdFileCodec.decode(bytes);
    assert.deepEqual(disk, { text, encoding, bom, eol, binary });
    assert.deepEqual(Buffer.from(EdFileCodec.encode(disk.text, disk)), bytes);
  }
  assert.equal(EdFileCodec.preview(utf8('valid é').subarray(0, -1), true), 'valid ');
  assert.equal(EdFileCodec.preview(Buffer.from([0x61, 0xe9]), false), 'aé');
  assert.throws(() => EdFileCodec.encode('€', EdFileCodec.withCoding(undefined, 'latin-1')), /Latin-1/);
});

test('a Scheme face draws in a native read-only byte view without changing the bytes', () => {
  const old = E.current, b = Ed.getBufferCreate('property-bytes.bin');
  Ed.installDiskFile(b, EdFileCodec.decode(Buffer.from([0x61, 0, 0x62, 0xff])));
  try {
    Ed.setWindowBuffer(b); E.current = b;
    ev(`(put-text-property 2 4 'face 'git-section)`);
    Ed.render();
    const segment = model.lines[0].find((s: { text: string }) => s.text === '␀b');
    assert.ok(segment, 'the control character is still displayed as a control picture');
    assert.equal(model.faces[segment.f].weight, 700);
    assert.equal(b.text, 'a\0bÿ');
    assert.equal(b.modified, false);
  } finally { Ed.setWindowBuffer(old); E.current = old; }
});

test('host-native.ts preserves native paths, file formats and bounded byte counts', () => {
  const name = 'notes-\udcff.txt', path = '/work/' + name;
  const disk = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]);
  const rawName = Buffer.from('notes-\xff.txt', 'latin1');
  const ctx = vm.createContext({ TextDecoder, __n: {
    env: () => null, cwd: () => '/work',
    moduleSuffix: () => null, realpath: () => null, edwind: () => null,
    pathFromBytes(bytes: Uint8Array) { assert.equal(bytes, rawName); return name; },
    readFileBytes(p: string) { assert.equal(p, path); return disk; },
    readRegularFileBytes(p: string, limit: number) { assert.equal(p, path); assert.equal(limit, disk.length); return disk; },
    writeFile(p: string, bytes: Uint8Array) { assert.equal(p, path); assert.deepEqual(Buffer.from(bytes), disk); },
  } });
  vm.runInContext(coreSource('file-codec').text, ctx);
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const files: HostFiles = ctx.EdNativeHost.createHost().files;
  assert.equal(files.pathFromBytes!(rawName), name);
  const decoded = files.readDisk!(name)!;
  assert.equal(decoded.text, 'café\n');
  assert.equal(decoded.encoding, 'latin-1');
  assert.equal(files.readRegularDisk!(name, disk.length)?.bytes, disk.length);
  files.write(name, decoded.text, decoded);
});

test('a listed read applies the caller’s limit to the opened referent', async () => {
  const bytes = Uint8Array.of(65, 66, 67, 68);
  const ctx = vm.createContext({ TextDecoder, Rope: E.current.rope.constructor, __n: {
    env: () => null, cwd: () => '/work',
    moduleSuffix: () => null, realpath: () => null, edwind: () => null,
    visitFile(_p: string, reply: (...args: unknown[]) => void, _rev: string, _root: string, _id: string,
      _parent: string, _entry: string, limit = 32 << 20) {
      if (bytes.length > limit) reply(null, null, 'file exceeds limit');
      else reply(bytes, 'referent', null, { kind: 'file', stamp: 'disk' });
      return 1;
    },
  } });
  vm.runInContext(coreSource('file-codec').text, ctx);
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const tree = ctx.EdNativeHost.createHost().files.tree;
  const link = { parentIdentity: 'parent', entryRevision: 'link', size: 1, referent: 'referent' };
  await assert.rejects(tree.readListed('link', link, () => {}, 3), /exceeds/);
  assert.equal(String((await tree.readListed('link', link, () => {}, 4)).rope), 'ABCD');
});

test('regular metadata reads wait for bounded bytes and preserve the text-only disk policy', async () => {
  let reply!: (bytes: Uint8Array | null, error: string | null) => void;
  const ctx = vm.createContext({ TextDecoder, __n: {
    env: () => null, cwd: () => '/work',
    moduleSuffix: () => null, realpath: () => null, edwind: () => null,
    readRegularFileAsync(_p: string, limit: number, done: typeof reply) {
      assert.equal(limit, 16); reply = done; return 1;
    },
  } });
  vm.runInContext(coreSource('file-codec').text, ctx);
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const files = ctx.EdNativeHost.createHost().files;
  for (const [bytes, text] of [
    [Uint8Array.of(0xef, 0xbb, 0xbf, 65, 13, 10), 'A\n'],
    [Uint8Array.of(0xe9), 'é'], [Uint8Array.of(0), null],
    [Uint8Array.of(0xff, 0xfe, 65, 0), null], [null, null],
  ] as const) {
    const reading = files.readRegularTextAsync('todo', 16);
    reply(bytes, null);
    assert.equal(await reading, text);
  }
});

test('real regular metadata and listed readers enforce distinct byte and link contracts', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'edwin-reader-')));
  const file = path.join(dir, 'f'), alias = path.join(dir, 'alias');
  const files: Edwin = { resolve: (p: string) => path.resolve(dir, p), truename: (p: string) => p,
    tree: { entry: () => ({}) } };
  installVcPathIdentities(files, Ed, { call() {} });
  try {
    await fs.writeFile(file, Uint8Array.of(0xe9, 13, 10));
    await fs.symlink('f', alias);
    const root = { path: dir, revision: files.tree.entry(dir).revision };
    const readListed = async (p: string, limit: number, anchor?: typeof root) => {
      const { identity, entry } = await files.tree.probe(dir, path.basename(p));
      const listed = { parentIdentity: identity, entryRevision: entry.revision, referent: entry.referent ?? entry.revision };
      return String((await files.tree.readListed(p, listed, () => {}, limit, anchor)).rope);
    };
    await assert.rejects(readListed(file, 2), /bounded|exceeds/);
    assert.equal(await readListed(alias, 3), 'é\n');
    await assert.rejects(readListed(alias, 2), /bounded|exceeds/);
    assert.equal(await readListed(file, 3, root), 'é\n');
    await assert.rejects(readListed(file, 3, { ...root, revision: 'previous directory' }));
    await assert.rejects(readListed(alias, 3, root));
    assert.equal(await files.readRegularTextAsync(file, 3), 'é\n');
    await assert.rejects(files.readRegularTextAsync(file, 2), /bounded|exceeds/);
    await assert.rejects(files.readRegularTextAsync(alias, 3));
    assert.equal(await files.readRegularTextAsync(path.join(dir, 'missing'), 0), null);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('shared encoding cases distinguish structural binary signatures from similar text', () => {
  const cases: { name: string; hex: string; text: string | null }[] =
    JSON.parse(readFileSync(new URL('./fixtures/file-codec.json', import.meta.url), 'utf8'));
  for (const { name, hex, text } of cases) {
    const bytes = Buffer.from(hex, 'hex'), file = EdFileCodec.decode(bytes);
    assert.equal(file.binary ? null : file.text, text, name);
    assert.deepEqual(Buffer.from(EdFileCodec.encode(file.text, file)), bytes, name);
    if (name === 'GIF version in prose' || name === 'PDF header in prose' || name === 'GIF trailer after logical screen') {
      const explicit = EdFileCodec.decode(bytes, 'utf-8');
      assert.deepEqual(explicit, file, name);
    }
  }
});

/* The attached program up to its loop, on a clock the test sets; FROZEN: with the prelude from a snapshot made at that time. */
function attachedProgram(frozen?: number) {
  const sent: string[] = [], errors: string[] = [], exits: number[] = [], clock = { now: frozen ?? 0 };
  const scm = new URL('../scm/', import.meta.url);
  const shipped = new Map(readdirSync(scm).map(f => [f, readFileSync(new URL(f, scm), 'utf8')]));
  const ctx = vm.createContext({
    __n: {
      shippedConfig: (name: string) => shipped.get(name) ?? null,
      now: () => clock.now, args: () => [], client: () => true, edwind: () => ['/test.sock', 1],
      moduleSuffix: () => null, installedDataDir: () => '/share/edwin', workerCount: () => 1,
      env: () => null, cwd: () => '/', readFile: () => null, readFileBytes: () => null, mkdirs() {}, guiSize: () => null,
      realpath: () => null,
      ttyOpen: () => true, ttySize: () => [80, 24], ttyWrite() {}, ttyFlush() {}, ttyClose() {},
      sockSend: (_id: number, s: string) => sent.push(JSON.parse(s).t),
      eprint: (s: string) => errors.push(s), exit: (code: number) => exits.push(code),
      load: (name: string) => load(name),
    },
  });
  function load(name: string) {
    const s = name.startsWith('native/') ? coreSource(name.slice(7), NATIVE_JS) : coreSource(name);
    vm.runInContext(s.text, ctx, { filename: s.filename });
  }
  for (const name of ['prelude', 'host-native']) load('native/' + name);
  if (frozen !== undefined) { ctx.__native.freeze(); clock.now = 0; }
  for (const name of ['term', 'main']) load('native/' + name);
  return { native: ctx.__native, sent, errors, exits, clock };
}

test('a slow frame open leaves the whole welcome deadline after hello', () => {
  const { native, sent, errors, exits, clock } = attachedProgram();
  assert.deepEqual(sent, []);
  clock.now = 40000; native.tick(); // the loop gets to onopen only now
  assert.deepEqual(sent, ['hello']);
  clock.now += 29999; native.tick();
  assert.deepEqual(exits, [], errors.join(''));
  clock.now++; native.tick();
  assert.deepEqual(exits, [1]);
  assert.match(errors.join(''), /no welcome in 30 s/);
});

test('restoring a snapshot does not shorten the wait for the terminal\'s colours', () => {
  assert.equal(attachedProgram().native.tick(), 60);
  assert.equal(attachedProgram(20000).native.tick(), 60);
});

test('require-final-newline adds the newline a saved file lacks', async () => {
  await fresh();
  ev('(set! require-final-newline #t)');
  try {
    await type(':e bare.txt\n');
    await type('ihi');
    await keys('ESC');
    await type(':w\n');
    assert.equal(disk.read('bare.txt'), 'hi\n');
  } finally { ev('(set! require-final-newline #f)'); }
});

test('a write that fails is an error, and the buffer stays modified', async () => {
  await fresh();
  await type(':e locked.txt\n');
  await type('ix');
  await keys('ESC');
  failWrites = true;
  try { await type(':wq\n'); } finally { failWrites = false; }
  assert.ok(E.echo.includes(`Cannot write ${disk.resolve('locked.txt')}: Permission denied`), E.echo);
  assert.equal(E.current.modified, true);
  assert.deepEqual(exits, [], ':wq did not quit after the failed write');
});

test(':q on the last window ends the program; changes refuse it until :q!', async () => {
  await fresh();
  disk.write('q.txt', 'q\n');
  await type(':e q.txt\n');
  await type(':q\n');
  assert.deepEqual(exits, [0]);
  exits.length = 0;
  await type('x');
  await type(':q\n');
  assert.match(E.echo, /E37/);
  assert.deepEqual(exits, []);
  for (const key of [':', 'q', '!', 'RET']) Ed.display.input(frame, { type: 'key', key });
  await Ed.whenIdle();
  assert.deepEqual(exits, [0]);
});

test(':q in a split closes the window only', async () => {
  await fresh();
  await type(':e q.txt\n');
  await keys('C-w s');
  assert.equal(Ed.windowList().length, 2);
  await type(':q\n');
  assert.equal(Ed.windowList().length, 1);
  assert.deepEqual(exits, []);
});

test(':cq leaves with status 1 or its argument, saving nothing', async () => {
  await fresh();
  disk.write('c.txt', 'c\n');
  await type(':e c.txt\n');
  await type('dd');
  for (const seq of [[':', 'c', 'q', 'RET'], [':', 'c', 'q', 'SPC', '7', 'RET']]) {
    for (const key of seq) Ed.display.input(frame, { type: 'key', key });
    await Ed.whenIdle();
  }
  assert.deepEqual(exits, [1, 7]);
  assert.equal(disk.read('c.txt'), 'c\n');
});

test(':wq and ZZ save first; :qa names another changed buffer; :wqa saves them all', async () => {
  await fresh();
  disk.write('a.txt', 'a\n'); disk.write('b.txt', 'b\n');
  await type(':e a.txt\n'); await type('x');
  await type(':e b.txt\n'); await type('x');
  await type(':w\n');
  await type(':qa\n');
  assert.match(E.echo, /E162: No write since last change for buffer "a.txt"/);
  assert.deepEqual(exits, []);
  await type(':wqa\n');
  assert.equal(disk.read('a.txt'), '\n');
  assert.deepEqual(exits, [0]);
  exits.length = 0;
  await type('Ay'); await keys('ESC');
  await type('ZZ');
  assert.equal(disk.read('b.txt'), 'y\n');
  assert.deepEqual(exits, [0]);
});

test('C-x C-c asks about each changed file, then leaves', async () => {
  await fresh();
  disk.write('x.txt', 'x\n');
  await type(':e x.txt\n'); await type('x');
  await keys('C-x C-c');
  assert.ok(E.prompt?.includes(`Save file ${disk.resolve('x.txt')}?`), E.prompt);
  Ed.feedKey('y', true); await Ed.whenIdle();
  assert.equal(disk.read('x.txt'), '\n');
  assert.deepEqual(exits, [0]);
  exits.length = 0;
  await type('ix'); await keys('ESC');
  await keys('C-x C-c'); Ed.feedKey('n', true); await Ed.whenIdle();
  assert.match(E.prompt ?? '', /Exit and discard unsaved changes in .*x\.txt/);
  Ed.feedKey('n', true); await Ed.whenIdle();
  assert.deepEqual(exits, []);
});

test('suspend-frame, can-kill-emacs? and display-graphic-p ask the host', async () => {
  await fresh();
  ev('(suspend-frame)');
  assert.equal(suspended, 1);
  assert.equal(ev('(can-kill-emacs?)'), true);
  assert.equal(ev('(display-graphic-p)'), false);
});

test('without the host hooks the commands say how to leave the page', async () => {
  await fresh();
  const k = Ed.hooks.killEmacs; Ed.hooks.killEmacs = null;
  try {
    assert.equal(ev('(can-kill-emacs?)'), false);
    await type(':cq\n');
    assert.match(E.echo, /Edwin lives in this page/);
    ev('(kill-emacs 3)');
    assert.match(E.echo, /Edwin runs inside this page/);
  } finally { Ed.hooks.killEmacs = k; }
  assert.deepEqual(exits, []);
});

test('display.input: keys, paste, focus, mouse and wheel in cell terms', async () => {
  await fresh();
  const D = Ed.display;
  disk.write('m.txt', Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  await type(':e m.txt\n');
  const b = E.current;
  Ed.render();
  D.input(frame, { type: 'mouse', action: 'down', x: 5, y: 2, button: 0 });
  D.input(frame, { type: 'mouse', action: 'up', x: 5, y: 2, button: 0 });
  await Ed.whenIdle();
  assert.equal(b.pt, Ed.lineStartB(b, 3) + 5, 'the click put point on row 2, column 5');
  D.input(frame, { type: 'mouse', action: 'wheel', x: 5, y: 2, dy: 1 });
  await Ed.whenIdle(); Ed.render();
  assert.equal(Ed.lineNoB(b, frame.sel.start), 4, 'one notch scrolled three lines');
  D.input(frame, { type: 'key', key: 'g' }); D.input(frame, { type: 'key', key: 'g' });
  await Ed.whenIdle();
  assert.equal(b.pt, 0);
  D.input(frame, { type: 'paste', text: 'pasted\n' });
  await Ed.whenIdle();
  assert.ok(b.text.startsWith('pasted\nline 1'));
  D.input(frame, { type: 'focus', focused: false });
  await Ed.whenIdle(); Ed.render();
  assert.equal(frame.focused, false);
  assert.equal(model.focused, false);
  D.input(frame, { type: 'focus', focused: true });
  size = { cols: 40, rows: 10 };
  D.input(frame, { type: 'resize' });
  await Ed.whenIdle(); Ed.render();
  assert.equal(model.cols, 40);
  assert.equal(model.rows, 10);
});

test('Ed.reloadPersistent reads the tables again, replacing what it read before', () => {
  host.storage.set('edwin:recentf', JSON.stringify([disk.resolve('one.txt'), disk.resolve('two.txt')]));
  disk.write('one.txt', '1'); disk.write('two.txt', '2');
  Ed.reloadPersistent();
  Ed.reloadPersistent();
  const recent = L.arr(ev('(recentf-list)'));
  assert.deepEqual(recent.slice(0, 2), ['one.txt', 'two.txt']);
});

test('save-place leaves commit messages at the top, as Vim and Emacs do', async () => {
  await fs.mkdir(disk.resolve('.git'));
  for (const [name, kept] of [['.git/COMMIT_EDITMSG', false], ['kept.txt', true]] as [string, boolean][]) {
    await fresh();
    disk.write(name, 'a\nb\nc\n');
    await type(`:e ${name}\n`);
    await type('jj');
    await fresh();
    await type(`:e ${name}\n`);
    assert.equal(E.current.pt, kept ? 4 : 0, name);
  }
});

const decodeUtf8 = (bytes: Uint8Array) => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
};

test('native state ignores corrupt entries before restoring the window font', () => {
  const ctx = vm.createContext({ EdPool: { setSize() {} }, __n: {
    env: () => null, cwd: () => '/work', realpath: (p: string) => p, moduleSuffix: () => null,
    workerCount: () => 0, edwind: () => null, fileStamp: () => 'stamp', decodeUtf8,
    readFileBytes: () => Buffer.from('{"edwin:gui-font-size":{"toString":null},"retained":"yes","invalid":8}'),
    guiSize: () => ({ fontPx: 14 }),
    guiAction: () => assert.fail('malformed storage must not request a font change'),
  } });
  for (const name of ['host-native', 'gui']) vm.runInContext(coreSource(name, NATIVE_JS).text, ctx);
  const h = ctx.EdNativeHost.createHost();
  h.init();
  const s = ctx.EdGui.screen();
  s.restoreFont(h);
  assert.equal(s.backend.fontScale.current, 14);
  assert.equal(h.storage.get('edwin:gui-font-size'), null);
  assert.equal(h.storage.get('invalid'), null);
  assert.equal(h.storage.get('retained'), 'yes');
});

test('native settings: an update that throws keeps back no other change', () => {
  const written: Record<string, string>[] = [], replies = new Map<number, () => void>();
  let text = '{}', id = 0;
  const ctx = vm.createContext({ EdPool: { setSize() {} }, setTimeout: () => 1, clearTimeout() {}, console: { error() {} }, __n: {
    env: () => null, cwd: () => '/work', realpath: (p: string) => p, moduleSuffix: () => null,
    workerCount: () => 0, edwind: () => null, fileStamp: () => String(written.length), decodeUtf8, readFileBytes: () => Buffer.from(text),
    writeSettingsFile(_path: string, _stamp: string, next: string, reply: (error: null, stamp: string) => void) {
      const n = ++id;
      replies.set(n, () => { replies.delete(n); text = next; written.push(JSON.parse(next)); reply(null, String(written.length)); });
      return n;
    },
    waitStateWrite: (n: number) => replies.get(n)!(),
  } });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const h = ctx.EdNativeHost.createHost();
  h.init();
  h.storage.update('count', () => '1'); // Its write is under way.
  h.storage.set('kept', 'yes');
  let runs = 0;
  h.storage.update('bad', () => { if (runs++) throw new Error('no'); return 'first'; });
  replies.get(1)!();
  assert.equal(h.storage.get('kept'), 'yes');
  assert.equal(replies.size, 1, 'the set goes to the disk without another change');
  h.storage.flush();
  assert.deepEqual(written, [{ count: '1' }, { count: '1', kept: 'yes' }]);
});

test('native settings: a file that cannot be read is told once, never written, and saved again when it is repaired', () => {
  const said: string[] = [], timers: { f: () => void; ms: number }[] = [];
  let bytes: Uint8Array = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x22, 0x31, 0x22, 0x7d]), stamp = 1, denied = false, id = 0; // {"\xff":"1"}
  const replies = new Map<number, () => void>();
  const ctx = vm.createContext({ EdPool: { setSize() {} }, console: { error() {} },
    setTimeout: (f: () => void, ms: number) => timers.push({ f, ms }), clearTimeout() {},
    Ed: { message: (s: string) => { said.push(s); }, scheduleRender() {} }, __n: {
      env: () => null, cwd: () => '/work', realpath: (p: string) => p, moduleSuffix: () => null, workerCount: () => 0, edwind: () => null,
      fileStamp: () => String(stamp), decodeUtf8, readFileBytes: () => bytes,
      writeSettingsFile(path: string, expected: string, next: string, reply: (error: string | null, stamp: string | null, text?: string) => void) {
        const n = ++id;
        replies.set(n, () => {
          replies.delete(n);
          if (expected !== String(stamp)) {
            const text = decodeUtf8(bytes);
            if (denied || text === null) return reply(`${path}: ${denied ? 'Permission denied' : 'not UTF-8 text'}`, null);
            return reply(null, String(stamp), text);
          }
          bytes = Buffer.from(next); reply(null, String(++stamp));
        });
        return n;
      },
      waitStateWrite: (n: number) => replies.get(n)!(),
    } });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const s = ctx.EdNativeHost.createHost(), answer = () => { while (replies.size) [...replies.values()][0](); };
  const tick = () => { const t = timers.pop()!; assert.equal(timers.length, 0); t.f(); answer(); return t.ms; };
  s.init();
  assert.equal(s.storage.get('\ufffd'), null, 'read with a replacement character');
  s.storage.set('a', '1');
  assert.equal(tick(), 2000);
  assert.equal(bytes[2], 0xff); assert.equal(said.length, 1); assert.match(said[0], /^Settings are not saved: /);
  assert.equal(tick(), 10_000); assert.equal(said.length, 1, 'told once');
  bytes = Buffer.from('{"kept":"yes"}'); stamp++;
  tick();
  assert.deepEqual(JSON.parse(Buffer.from(bytes).toString()), { kept: 'yes', a: '1' });
  assert.equal(timers.length, 0, 'nothing to save, nothing to wait for');
  denied = true; stamp++;
  s.storage.set('b', '2'); tick(); tick();
  assert.equal(said.length, 2); assert.match(said[1], /^Settings are not saved: .*Permission denied/);
  denied = false; tick();
  assert.deepEqual(JSON.parse(Buffer.from(bytes).toString()), { kept: 'yes', a: '1', b: '2' });
});

test('native settings: an update that cannot be written rejects, and is not applied later', async () => {
  let locked = true, text = '{}', stamp = 0;
  const ctx = vm.createContext({ EdPool: { setSize() {} }, console: { error() {} }, setTimeout: () => 1, clearTimeout() {},
    Ed: { message() {}, scheduleRender() {} }, __n: {
      env: () => null, cwd: () => '/work', realpath: (p: string) => p, moduleSuffix: () => null, workerCount: () => 0, edwind: () => null,
      fileStamp: () => String(stamp), decodeUtf8, readFileBytes: () => Buffer.from(text),
      writeSettingsFile(_path: string, _expected: string, next: string, reply: (error: string | null, stamp: string | null) => void) {
        queueMicrotask(() => { if (locked) reply('another Edwin keeps the settings locked', null); else { text = next; reply(null, String(++stamp)); } });
        return 1;
      },
    } });
  vm.runInContext(coreSource('host-native', NATIVE_JS).text, ctx);
  const h = ctx.EdNativeHost.createHost(), { storage } = h;
  h.init();
  await assert.rejects(storage.update('a', () => '1'), /locked/);
  assert.equal(storage.get('a'), null);
  locked = false;
  await storage.update('b', () => '2');
  assert.deepEqual(JSON.parse(text), { b: '2' });
});

test('native font commands clamp, remember the launch size and reset only the selected frame', async () => {
  const calls: [string, string][] = [];
  const launch = { cols: 60, rows: 16, fontPx: 14, fontOverride: false, maxFontPx: 72, grid: 1 };
  const ctx = vm.createContext({ Ed, L, setTimeout, clearTimeout, __n: {
    guiSize: () => launch, guiDraw() {},
    guiAction: (name: string, arg: string) => { calls.push([name, arg]); },
  } });
  vm.runInContext(coreSource('gui', NATIVE_JS).text, ctx);
  const h = createHost({ workers: false });
  const s = ctx.EdGui.screen();
  s.restoreFont(h);
  const other = ctx.EdGui.screen();
  other.restoreFont(h);
  const view = Ed.makeFrame(null, { backend: s.backend });
  try {
    Ed.selectFrame(view);
    await keys('C-x C-+');
    await keys('C-x C--');
    ev('(set-font-size! 25)');
    const reopened = ctx.EdGui.screen();
    reopened.restoreFont(h);
    assert.equal(reopened.backend.fontScale.current, 25, 'restores the preferred size');
    assert.equal(other.backend.fontScale.current, 14, 'does not change another open frame');
    L.call('text-scale-increase', [999]);
    L.call('text-scale-decrease', [999]);
    await keys('C-x C-0');
    assert.deepEqual(calls, ['15', '14', '25', '25', '72', '6', '14'].map(n => ['font-size', n]));
    assert.equal(view.echo, 'Text size: 14 px');
    Object.assign(launch, { cols: 10, rows: 3, maxFontPx: 21, grid: 2 });
    ev('(set-font-size! 72)');
    assert.deepEqual(calls.at(-1), ['font-size', '21'], 'a small window limits requested zoom');
    Ed.renderFrame(view);
    assert.equal(view.lastModel.windows[0].h, 2, 'text row and modeline leave room for the echo');
    assert.equal(view.lastModel.rows, 3);
  } finally {
    Ed.selectFrame(frame);
    Ed.deleteFrame(view);
  }
  h.page.setVar('text-size', '16px');
  const configured = ctx.EdGui.screen();
  configured.restoreFont(h);
  assert.equal(configured.backend.fontScale.current, 16);
  assert.equal(configured.backend.fontScale.baseline, 16);
  launch.fontPx = 20;
  launch.fontOverride = true;
  const forced = ctx.EdGui.screen();
  forced.restoreFont(h);
  assert.equal(forced.backend.fontScale.current, 20, 'EDWIN_FONT overrides init and saved size');
  await keys('C-x C-+');
  assert.equal(frame.echo, 'Text size is controlled by the terminal');
});

test('native tabs and restored layouts reflow at the receiving window’s zoom', async () => {
  const grid = { cols: 80, rows: 16, fontPx: 14, primarySelection: true, grid: 1 };
  const fonts: number[] = [], reads: string[] = [];
  const ctx = vm.createContext({ Ed, L, setTimeout, clearTimeout, __n: {
    guiSize: () => grid, guiDraw() {},
    guiAction(action: string, arg: string) {
      if (action.endsWith('-read')) {
        reads.push(action);
        queueMicrotask(() => send({ type: 'clipboard', id: +arg, text: 'PRIMARY' }));
        return;
      }
      assert.equal(action, 'font-size');
      fonts.push(+arg);
      Object.assign(grid, { cols: 40, rows: 8, fontPx: +arg, grid: 2 });
    },
  } });
  vm.runInContext(coreSource('gui', NATIVE_JS).text, ctx);
  const s = ctx.EdGui.screen();
  const view = Ed.makeFrame(null, { backend: s.backend });
  const send = (e: object) => ctx.EdGui.handle(JSON.stringify({ grid: grid.grid, ...e }), view, {});
  const mouse = (button: number, x: number, y: number) => send({ type: 'mouse', action: 'down', button, x, y });
  const call = (name: string, ...args: unknown[]) => { L.resetOps(); return L.call(name, args); };
  const name = 'native-zoom-tabs', key = `edwin:layout:layout-${name}`;
  try {
    Ed.selectFrame(view);
    const b = Ed.getBufferCreate('zoomed layout text');
    b.text = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\n';
    Ed.setWindowBuffer(b);
    await call('tab-rename', 'Split');
    const right = Ed.splitWindow(null, 'right');
    Ed.selectWindow(right);
    b.pt = 26;
    await call('tab-new');
    Ed.setWindowBuffer(Ed.getBuffer('*scratch*'));
    await call('tab-rename', 'Single');
    await call('layout-save', name);
    const saved = host.storage.get(key);
    assert.ok(saved);
    const data = JSON.parse(saved);
    assert.equal(data.selected, 1); assert.equal(data.tabs.length, 2);
    assert.ok(!('fontSize' in data), 'zoom is a frame setting, not layout state');

    ev('(set-font-size! 28)');
    send({ type: 'resize' });
    mouse(0, 1, 0); // select the tab that was hidden at the time of zoom
    const assertSplitAtCurrentZoom = () => {
      const m = view.lastModel;
      assert.deepEqual([m.cols, m.rows], [40, 8]);
      assert.deepEqual(m.windows.map((w: Edwin) => [w.x, w.y, w.w]), [[0, 1, 19], [20, 1, 20]]);
      assert.equal(b.pt, 26);
      assert.equal(m.cursor.y, 2, 'point on the wrapped line moves down, not to another character');
      assert.equal(Ed.display.posAt(view, m.cursor.x, m.cursor.y).pos, 26);
    };
    assertSplitAtCurrentZoom();

    mouse(1, 1, 0); // middle click on the strip closes a tab, never pastes
    await Ed.whenIdle();
    assert.equal(view.tabs.length, 1);
    assert.deepEqual(reads, []);
    await call('layout-restore', name);
    await Ed.whenIdle();
    Ed.renderFrame(view);
    assert.equal(view.tab.name, 'Single');
    assert.deepEqual([view.lastModel.cols, view.lastModel.rows], [40, 8]);
    mouse(0, 1, 0);
    assertSplitAtCurrentZoom();
    assert.deepEqual(fonts, [28], 'restoring the layout must not set the window’s font');
    assert.equal(s.backend.fontScale.current, 28);
  } finally {
    host.storage.remove(key);
    Ed.selectFrame(frame);
    Ed.deleteFrame(view);
  }
});

test('native wheel zoom leaves the command prefix intact', async () => {
  const ctx = vm.createContext({ Ed, L, setTimeout, clearTimeout, __n: {
    guiSize: () => ({ cols: 60, rows: 16, fontPx: 14 }), guiDraw() {}, guiAction() {},
  } });
  vm.runInContext(coreSource('gui', NATIVE_JS).text, ctx);
  const s = ctx.EdGui.screen();
  const view = Ed.makeFrame(null, { backend: s.backend });
  try {
    Ed.selectFrame(view);
    await keys('C-x');
    ctx.EdGui.handle('{"type":"zoom","steps":2}', view, {});
    await keys('2');
    assert.equal(s.backend.fontScale.current, 16);
    assert.equal(Ed.windowList().length, 2, 'the following key still completes C-x 2');
  } finally {
    Ed.selectFrame(frame);
    Ed.deleteFrame(view);
  }
});

test('native mouse input uses the new split layout and discards cells from an older grid', () => {
  const grid = { cols: 60, rows: 16, grid: 1 };
  const ctx = vm.createContext({ Ed, L, __n: { guiSize: () => grid, guiDraw() {} } });
  vm.runInContext(coreSource('gui', NATIVE_JS).text, ctx);
  const view = Ed.makeFrame(null, { backend: ctx.EdGui.screen().backend });
  const send = (e: object) => ctx.EdGui.handle(JSON.stringify(e), view, {});
  try {
    Ed.selectFrame(view);
    L.call('split-window-right', []);
    Ed.renderFrame(view);
    const [left, right] = Ed.windowList();
    assert.equal(Ed.display.posAt(view, 20, 0).window, left);
    Object.assign(grid, { cols: 32, grid: 2 });
    send({ type: 'resize', grid: 2 });
    const down = { type: 'mouse', action: 'down', x: 20, y: 0, button: 0 };
    send({ ...down, grid: 1 });
    assert.equal(view.sel, left);
    send({ ...down, grid: 2 });
    assert.equal(view.sel, right);
  } finally {
    Ed.selectFrame(frame);
    Ed.deleteFrame(view);
  }
});

test('gui.js: window events reach display.input as the page names them; the backend draws through __n', async t => {
  /* The natives gui.ts uses (natives.rs), and what it defines. */
  interface GuiNatives {
    guiSize(): { cols: number; rows: number; grid: number; theme?: string; primarySelection: boolean } | null;
    guiDraw(json: string): void;
    guiAction(name: string, arg?: string): void;
  }
  const G0 = globalThis as typeof globalThis & { __n?: GuiNatives; EdGui?: Edwin };
  const calls: [string, unknown][] = [];
  G0.__n = {
    guiSize: () => ({ cols: 5, rows: 1, grid: 1, theme: 'light', primarySelection: true }),
    guiDraw: json => { calls.push(['draw', JSON.parse(json).cols]); },
    guiAction: (name, arg) => { calls.push([name, arg]); },
  };
  vm.runInThisContext(coreSource('gui', NATIVE_JS).text);
  const G = G0.EdGui, s = G.screen();
  assert.deepEqual(s.backend.size(), { cols: 5, rows: 1 }, 'do not manufacture cells that cannot be drawn');
  assert.equal(s.backend.tty, false);
  assert.equal(s.theme(), 'light');
  s.backend.draw({ cols: 8 }); s.backend.bell(); s.backend.clipboard.write('clipboard', 'copied'); s.iconify();
  assert.deepEqual(calls, [['draw', 8], ['bell', undefined], ['clipboard', 'copied'], ['iconify', undefined]]);

  const seen: string[] = [], on = { close: () => { seen.push('close'); }, drop: (p: string) => { seen.push('drop ' + p); } };
  const D = Ed.display, input = D.input;
  D.input = (f: Edwin, e: { type: string; key?: string }) => { assert.equal(f, frame); seen.push(e.type === 'key' ? e.key! : e.type); };
  try {
    const key = (k: string, code: string, mods = {}) => G.handle(JSON.stringify({ type: 'key', key: k, code, ...mods }), frame, on);
    key('x', 'KeyX');
    key('x', 'KeyX', { ctrlKey: true });
    key('+', 'BracketRight', { ctrlKey: true });
    key('-', 'Slash', { ctrlKey: true });
    key('z', 'KeyY', { ctrlKey: true });
    key('x', 'KeyX', { altKey: true });
    key('Shift', 'ShiftLeft', { shiftKey: true });
    key('Escape', 'Escape');
    key('Enter', 'Enter');
    key('@', 'KeyQ', { ctrlKey: true, altKey: true, altGraph: true });
    key('V', 'KeyV', { ctrlKey: true, shiftKey: true });
    key('Insert', 'Insert', { shiftKey: true });
    G.handle(JSON.stringify({ type: 'text', text: 'é a\n' }), frame, on);
    G.handle(JSON.stringify({ type: 'mouse', action: 'down', x: 1, y: 1, button: 0, grid: 1 }), frame, on);
    G.handle(JSON.stringify({ type: 'close' }), frame, on);
    G.handle(JSON.stringify({ type: 'drop', path: '/w/d.txt' }), frame, on);
    G.handle(JSON.stringify({ type: 'drop', path: [47, 119, 47, 0xdcff] }), frame, on);
    G.handle('not json', frame, on);

    const clip = s.backend.clipboard;
    const clipboard = clip.read('clipboard'), primary = clip.read('primary');
    const [a, b] = calls.slice(-2);
    assert.deepEqual([a[0], b[0]], ['clipboard-read', 'primary-read']);
    assert.notEqual(a[1], b[1]);
    const reply = (id: unknown, text: string | null, replaced = false) =>
      G.handle(JSON.stringify({ type: 'clipboard', id: Number(id), text, replaced }), frame, on);
    reply(b[1], 'primary');
    reply(a[1], 'clipboard');
    assert.deepEqual(await Promise.all([clipboard, primary]), ['clipboard', 'primary']);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const expired = clip.read('clipboard'), stale = calls.at(-1)![1];
    let finished = false;
    void expired.then(() => { finished = true; });
    t.mock.timers.tick(300);
    await Promise.resolve();
    assert.equal(finished, false, 'JS does not expire a request before its native reader is reaped');
    reply(stale, null);
    assert.equal(await expired, null, 'a native timeout completes this exact request');
    const next = clip.read('clipboard');
    reply(stale, 'late');
    reply(calls.at(-1)![1], 'healthy paste');
    assert.equal(await next, 'healthy paste', 'a late reply is not delivered to the next read');
    const message = 'Clipboard text contained invalid Unicode; replaced malformed input';
    const messages = Ed.getBuffer('*Messages*');
    const start = messages.text.length;
    for (let i = 0; i < 2; i++) {
      const malformed = clip.read('clipboard');
      reply(calls.at(-1)![1], 'malformed �', true);
      assert.equal(await malformed, 'malformed �');
    }
    assert.equal(messages.text.slice(start), `${message}\n`);
  } finally { D.input = input; delete G0.__n; }
  assert.deepEqual(seen, ['x', 'C-x', 'C-+', 'C--', 'C-y', 'M-x', 'ESC', 'RET', '@', '<cmd:system-clipboard-yank>', '<cmd:system-clipboard-yank>', 'é', 'SPC', 'a', 'RET', 'mouse', 'close', 'drop /w/d.txt', 'drop /w/\udcff']);

  // Segments past U+02FF carry display.ts's widths, so the window cannot count a character otherwise.
  const m = G.withWidths({ lines: [[{ x: 0, w: 3, text: 'abc', f: 0 }, { x: 3, w: 4, text: 'a漢\u0627\u0670', f: 0 }]] });
  assert.equal(m.lines[0][0].cw, undefined);
  assert.deepEqual(m.lines[0][1].cw, [1, 2, 1, 0]);
});

test('native GUI paste chooses the live clipboard, primary selection or explicitly named register', async () => {
  type Selection = 'clipboard' | 'primary';
  const text: Record<Selection, string | null> = { clipboard: null, primary: null };
  const reads: Selection[] = [], writes: [Selection, string][] = [];
  const clipboard = {
    primary: true,
    read(selection: Selection) { reads.push(selection); return Promise.resolve(text[selection]); },
    write(selection: Selection, value: string) { writes.push([selection, value]); text[selection] = value; },
  };
  const copy = host.setClipboard;
  frame.backend.clipboard = clipboard;
  host.setClipboard = value => { copy.call(host, value); clipboard.write('clipboard', value); };
  const buffer = (name: string, value: string) => {
    const b = Ed.getBufferCreate(name);
    Ed.selectFrame(frame); Ed.setWindowBuffer(b); L.call('evil-normal-state', []);
    b.text = value; b.pt = 0;
    return b;
  };
  try {
    const b = buffer('*clipboard choices*', 'alpha\nbeta\n');
    await type('yyp');
    assert.equal(b.text, 'alpha\nalpha\nbeta\n', 'a matching local yank stays linewise');

    const named = buffer('*clipboard own stale copy*', 'published\nnamed\n');
    await type('yyj"ayy');
    assert.equal(text.clipboard, 'published\n');
    await type('p');
    assert.equal(named.text, 'published\nnamed\nnamed\n', 'plain p uses the latest unnamed yank, not our older desktop copy');
    await type('"+p');
    assert.equal(named.text, 'published\nnamed\nnamed\npublished\n', 'explicit + still reads the desktop copy');

    const block = buffer('*clipboard block*', 'ab\ncd\n');
    await keys('C-v j y p');
    assert.equal(block.text, 'aab\nccd\n', 'a matching local yank stays blockwise');

    Ed.setWindowBuffer(b);
    text.clipboard = 'outside\ntext';
    b.text = 'abc\n'; b.pt = 0;
    await type('p');
    assert.equal(b.text, 'aoutside\ntextbc\n', 'a different desktop value wins as literal text');

    L.call('evil-set-register', ['a', 'named']);
    b.text = 'abc'; b.pt = 0;
    const beforeNamed = reads.length;
    await type('"ap');
    assert.equal(b.text, 'anamedbc');
    assert.equal(reads.length, beforeNamed);
    b.text = 'abc\n'; b.pt = 0;
    await type('""p');
    assert.equal(reads.length, beforeNamed, 'explicit unnamed register bypasses the clipboard too');

    b.text = 'abc'; b.pt = 0;
    await type('"+p');
    assert.equal(b.text, 'aoutside\ntextbc');
    assert.equal(reads.at(-1), 'clipboard');
    text.clipboard = null;
    b.text = 'abc'; b.pt = 0;
    await type('"+p');
    assert.equal(b.text, 'abc', 'an unavailable explicit clipboard does not paste its stale register');
    await type('p');
    assert.notEqual(b.text, 'abc', 'the implicit put can fall back to its local register');

    b.text = 'xyz\n'; b.pt = 0;
    text.clipboard = 'not primary';
    await type('"*yy');
    assert.deepEqual(writes.at(-1), ['primary', 'xyz\n']);
    assert.equal(text.clipboard, 'not primary');
    await type('"*p');
    assert.equal(b.text, 'xyz\nxyz\n');
    assert.equal(reads.at(-1), 'primary');
    text.primary = null;
    await type('"*p');
    assert.equal(b.text, 'xyz\nxyz\n', 'an unavailable primary does not paste its stale register');

    b.text = 'abcd\n'; b.pt = 0;
    Ed.frameRender();
    const mouse = (action: string, x: number, button = 0) => Ed.display.input(frame, { type: 'mouse', action, x, y: 0, button });
    mouse('down', 0); mouse('drag', 2); mouse('up', 2);
    assert.deepEqual(writes.at(-1), ['primary', 'abc'], 'finished mouse drag owns only the primary selection');
    assert.equal(text.clipboard, 'not primary');
    L.call('evil-normal-state', []);
    text.primary = 'selection';
    mouse('down', 1, 1);
    await Ed.whenIdle();
    assert.equal(b.text, 'aselectionbcd\n');
    assert.equal(reads.at(-1), 'primary');

    L.call('kill-new', ['previous']);
    b.text = ''; b.pt = 0;
    await keys('C-y');
    assert.equal(b.text, '', 'owned clipboard does not replace the Evil scroll action');
    const beforeYank = writes.length;
    text.clipboard = 'desktop';
    await keys('C-y');
    assert.equal(b.text, 'desktop');
    await keys('M-y');
    assert.equal(b.text, 'previous', 'yank-pop replaces the entire external yank even after Evil clamps point');
    assert.equal(writes.length, beforeYank, 'yanking or cycling external text does not republish it');
    assert.equal(text.clipboard, 'desktop');

    b.text = ''; b.pt = 0;
    text.clipboard = 'insert yank';
    await keys('i C-y ESC');
    assert.equal(b.text, 'insert yank');

    const multi = buffer('*clipboard with cursors*', 'ab\ncd\n');
    L.call('add-cursor', [4]);
    try {
      const beforePut = reads.length;
      await type('yiwp');
      assert.equal(multi.text, 'aabb\nccdd\n', 'default put uses the cursor’s own yank');
      assert.equal(reads.length, beforePut);

      const beforePaste = reads.length;
      text.clipboard = '!';
      Ed.display.input(frame, { type: 'key', key: '<cmd:system-clipboard-yank>' });
      await Ed.whenIdle();
      assert.equal(multi.text, 'aa!bb\ncc!dd\n', 'explicit paste uses the same desktop text at both cursors');
      assert.equal(reads.length, beforePaste + 1);
    } finally {
      await keys('C-g');
    }

    let answer: unknown;
    L.CMD('native-clipboard-test-prompt', async () => [await Ed.readMini('Test: ')], 'TEXT', '', ([value]: unknown[]) => { answer = value; });
    text.clipboard = 'minibuffer clipboard';
    await feed(['<cmd:native-clipboard-test-prompt>', '<cmd:system-clipboard-yank>', 'RET']);
    assert.equal(answer, 'minibuffer clipboard');
  } finally {
    delete frame.backend.clipboard;
    host.setClipboard = copy;
  }
});

test('native puts preserve input order and discard replies after the destination changes', async () => {
  let requested = Promise.withResolvers<void>(), reply = Promise.withResolvers<string>();
  frame.backend.clipboard = { read() { requested.resolve(); return reply.promise; } };
  const src = Ed.getBufferCreate('*clipboard order*'), other = Ed.getBufferCreate('*clipboard other*');
  Ed.selectFrame(frame); Ed.setWindowBuffer(src); L.call('evil-normal-state', []);
  src.text = 'abc'; src.pt = 0; other.text = 'untouched';
  try {
    Ed.feedKey('p'); Ed.feedKey('a'); Ed.feedKey('!'); Ed.feedKey('ESC');
    await requested.promise;
    assert.equal(src.text, 'abc', 'later keys wait for the put command');
    reply.resolve('X');
    await Ed.whenIdle();
    assert.equal(src.text, 'aX!bc');

    requested = Promise.withResolvers<void>(); reply = Promise.withResolvers<string>();
    Ed.feedKey('p');
    await requested.promise;
    Ed.setWindowBuffer(other);
    reply.resolve('late');
    await Ed.whenIdle();
    assert.equal(src.text, 'aX!bc');
    assert.equal(other.text, 'untouched');

    requested = Promise.withResolvers<void>(); reply = Promise.withResolvers<string>();
    Ed.setWindowBuffer(src); src.pt = src.mark = 0;
    Ed.feedKey('p');
    await requested.promise;
    Ed.applyOps(src, [[0, 1, '']], 'remote');
    assert.deepEqual([src.pt, src.mark], [0, 0], 'deleting at point leaves the numeric destination unchanged');
    reply.resolve('late');
    await Ed.whenIdle();
    assert.equal(src.text, 'X!bc', 'a reply must not edit a newer buffer revision');
  } finally { delete frame.backend.clipboard; }
});

test('middle-click requests keep their own destination while queued and while reading', async () => {
  type Selection = 'clipboard' | 'primary';
  const reads: Selection[] = [];
  let started = Promise.withResolvers<Selection>(), reply = Promise.withResolvers<string>();
  frame.backend.clipboard = {
    primary: true,
    read(selection: Selection) { reads.push(selection); started.resolve(selection); return reply.promise; },
  };
  const b = Ed.getBufferCreate('*queued primary paste*');
  Ed.selectFrame(frame); Ed.setWindowBuffer(b); L.call('evil-normal-state', []);
  b.text = 'abcd'; b.pt = 0;
  Ed.frameRender();
  const click = (x: number, button: number) => Ed.display.input(frame, { type: 'mouse', action: 'down', x, y: 0, button });
  try {
    Ed.feedKey('p');
    assert.equal(await started.promise, 'clipboard');
    click(1, 1); click(2, 0);
    reply.resolve('stale');
    await Ed.whenIdle();
    assert.deepEqual(reads, ['clipboard'], 'the queued click must not start a read at the new point');
    assert.equal(b.text, 'abcd');

    const blocked = Promise.withResolvers<void>(), release = Promise.withResolvers<false>();
    L.CMD('native-clipboard-test-block', '', '', '', () => { blocked.resolve(); return release.promise; });
    Ed.feedKey('<cmd:native-clipboard-test-block>');
    await blocked.promise;
    click(1, 1); click(3, 1);
    reply = Promise.withResolvers<string>();
    release.resolve(false);
    reply.resolve('!');
    await Ed.whenIdle();
    assert.deepEqual(reads, ['clipboard', 'primary'], 'the first click cannot consume the second click’s request');
    assert.equal(b.text, 'abc!d');

    started = Promise.withResolvers<Selection>(); reply = Promise.withResolvers<string>();
    click(1, 1);
    assert.equal(await started.promise, 'primary');
    click(2, 0);
    reply.resolve('stale');
    await Ed.whenIdle();
    assert.equal(b.text, 'abc!d', 'the same clicked destination is checked again when its reply arrives');

    started = Promise.withResolvers<Selection>(); reply = Promise.withResolvers<string>();
    const sibling = Ed.splitWindow(frame.sel, 'right');
    Ed.frameRender();
    click(1, 1);
    assert.equal(await started.promise, 'primary');
    Ed.selectWindow(sibling, true);
    assert.equal(E.current, b);
    assert.equal(b.pt, 1);
    reply.resolve('stale');
    await Ed.whenIdle();
    assert.equal(b.text, 'abc!d', 'another pane showing the same buffer and point is not the clicked pane');
    Ed.deleteWindow(sibling);
  } finally {
    reply.resolve('');
    delete frame.backend.clipboard;
  }
});

test('a close request cancels in-flight and queued clipboard commands without disabling later paste', async () => {
  const started = Promise.withResolvers<void>(), reply = Promise.withResolvers<string | null>();
  const reads: string[] = [];
  frame.backend.clipboard = {
    primary: true,
    read(selection: string) {
      reads.push(selection); started.resolve();
      return reads.length === 1 ? reply.promise : Promise.resolve('fresh');
    },
  };
  const b = Ed.getBufferCreate('*closing clipboard frame*');
  Ed.selectFrame(frame); Ed.setWindowBuffer(b); L.call('evil-normal-state', []);
  b.text = 'abc'; b.pt = 0;
  L.call('kill-new', ['old kill']);
  Ed.frameRender();
  const shortcut = () => Ed.display.input(frame, { type: 'key', key: '<cmd:system-clipboard-yank>' });
  try {
    Ed.feedKey('<cmd:yank>');
    await started.promise;
    Ed.display.input(frame, { type: 'mouse', action: 'down', x: 0, y: 0, button: 1 });
    shortcut();
    Ed.display.cancelClipboard(frame);
    const yielded = await Promise.race([Ed.whenIdle().then(() => true), new Promise(r => setImmediate(() => r(false)))]);
    assert.equal(yielded, true, 'the close command can proceed without waiting for the old owner');
    assert.deepEqual(reads, ['clipboard'], 'no pre-close request still queued may start a read');
    assert.equal(b.text, 'abc', 'canceling a native yank does not fall back to the kill ring');
    reply.resolve('late');
    await new Promise<void>(r => setImmediate(r));
    assert.equal(b.text, 'abc', 'a reply arriving after cancellation does not edit');

    shortcut();
    await Ed.whenIdle();
    assert.deepEqual(reads, ['clipboard', 'clipboard']);
    assert.equal(b.text, 'freshabc', 'paste still works if closing was aborted');
  } finally {
    reply.resolve(null);
    delete frame.backend.clipboard;
  }
});

test('without primary selection the * register aliases the live clipboard and middle click is ignored', async () => {
  const b = Ed.getBufferCreate('*clipboard without primary*');
  Ed.selectFrame(frame); Ed.setWindowBuffer(b); L.call('evil-normal-state', []);
  const copy = host.setClipboard;
  try {
    for (const capability of [{ primary: false }, {}]) {
      const reads: string[] = [], writes: string[][] = [];
      let live: string | null = null;
      frame.backend.clipboard = {
        ...capability,
        read(selection: string) { reads.push(selection); return Promise.resolve(live); },
        write(selection: string, text: string) { writes.push([selection, text]); live = text; },
      };
      host.setClipboard = text => { copy.call(host, text); frame.backend.clipboard.write('clipboard', text); };
      b.text = 'xyz\n'; b.pt = 0;
      await type('"*yy');
      assert.deepEqual(writes, [['clipboard', 'xyz\n']]);
      assert.equal(L.call('evil-get-register', ['+']), 'xyz\n');
      assert.equal(L.call('evil-get-register', ['*']), 'xyz\n');

      live = 'outside';
      await type('"*p');
      assert.equal(b.text, 'xoutsideyz\n');
      assert.deepEqual(reads, ['clipboard']);

      b.text = 'abcd'; b.pt = 0;
      Ed.frameRender();
      const mouse = (action: string, x: number, button = 0) => Ed.display.input(frame, { type: 'mouse', action, x, y: 0, button });
      mouse('down', 0); mouse('drag', 2); mouse('up', 2);
      const point = b.pt;
      mouse('down', 0, 1); mouse('up', 0, 1);
      await Ed.whenIdle();
      assert.equal(b.pt, point, 'an unsupported middle click does not move point');
      assert.equal(b.text, 'abcd');
      assert.deepEqual(reads, ['clipboard']);
      assert.deepEqual(writes, [['clipboard', 'xyz\n']], 'dragging must not publish unsupported primary');
      L.call('evil-normal-state', []);
    }
  } finally {
    host.setClipboard = copy;
    delete frame.backend.clipboard;
  }
});
