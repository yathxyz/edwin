import assert from 'node:assert/strict';
import { linkSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { coreSource } from './headless.mts';
import { excerptFixture } from './excerpt-fixture.mts';
import { sharedFrames } from './excerpt-list-shared-fixture.mts';

const block = (name: string, body: string) => `~~~text {tangle=${name}}\n${body}\n~~~\n`;
const utf16 = (text: string) => Buffer.from('\ufeff' + text.replaceAll('\n', '\r\n'), 'utf16le');

// The previews use loaded replica metadata only. Only the explicit export below goes to edwind.
test('a served preview exposes the actual UTF-16 BOM and CRLF bytes without shifting origin gaps', async t => {
  const { author, oracle, dir, note, stop } = await sharedFrames(); t.after(stop);
  const source = block('out.txt', 'x'); note('n.md', source);
  const target = join(dir.dirs.notes, 'out.txt'); writeFileSync(target, utf16('old\n'));
  const n = await author.sync.open('n.md'); await author.sync.open('out.txt'); author.show(n);
  author.wire.outgoing = m => assert.fail(`preview contacted daemon: ${m.t}`);
  let hex: string;
  try {
    const v = author.L.call('babel-tangle-preview', ['out.txt']);
    assert.equal(v.text, 'x\n'); assert.equal(author.Ed.tangleOrigin(v, 0).pos, source.indexOf('\nx') + 1);
    hex = author.L.call('tangle-preview-bytes', [v]); assert.equal(hex, 'fffe78000d000a00');
  } finally { author.wire.outgoing = undefined; }
  const r = await oracle.request({ t: 'call', buf: 'n.md', cmd: 'babel-tangle', args: [] });
  assert.equal(r.error, undefined, JSON.stringify(r.error)); assert.equal(readFileSync(target).toString('hex'), hex);
});

for (const why of ['unvisited', 'duplicate']) test(`a real note refuses ${why} output identity without a lookup`, async t => {
  const { author, dir, note, stop } = await sharedFrames(); t.after(stop);
  note('unvisited.md', block('unvisited', 'logical')); note('unvisited', 'old');
  note('alias.md', block('first', 'one') + block('other', 'two'));
  note('first', 'old'); linkSync(join(dir.dirs.notes, 'first'), join(dir.dirs.notes, 'other'));
  const n = await author.sync.open('unvisited.md'), a = await author.sync.open('alias.md');
  await author.sync.open('first'); await author.sync.open('other');
  author.wire.outgoing = m => assert.fail(`preview contacted daemon: ${m.t}`);
  try {
    if (why === 'unvisited') assert.throws(() => author.Ed.makeTanglePreview(n, 'unvisited', 'unvisited'), /visit.*(target|output)/i);
    else assert.throws(() => author.Ed.makeTanglePreview(a, 'alias', 'first'), /duplicate|same (file|destination)/i);
  } finally { author.wire.outgoing = undefined; }
});

test('a dangling symlink is not evidence that a target leaf is absent', { skip: process.platform === 'win32' }, async t => {
  const { author, dir, note, stop } = await sharedFrames(); t.after(stop);
  note('dangling.md', block('linked', 'x')); symlinkSync('absent', join(dir.dirs.notes, 'linked'));
  const n = await author.sync.open('dangling.md');
  // An ordinary visit can display an empty buffer; it does not prove a direct, missing entry.
  await author.sync.open('linked', { create: true });
  assert.throws(() => author.Ed.makeTanglePreview(n, 'dangling', 'linked'), /visit|link|target/i);
});

for (const alias of ['./out', 'other']) test(`export preflights every destination before replacing anything (${alias})`, async t => {
  const { oracle, dir, note, stop } = await sharedFrames(); t.after(stop);
  note('out', 'original'); note('untouched', 'original');
  if (alias === 'other') linkSync(join(dir.dirs.notes, 'out'), join(dir.dirs.notes, alias));
  note('aliases.md', block('untouched', 'early') + block('out', 'one') + block(alias, 'two'));
  await oracle.open('aliases.md');
  const reply = await oracle.request({ t: 'call', buf: 'aliases.md', cmd: 'babel-tangle', args: [] });
  assert.match(reply.error?.report ?? 'export succeeded', /duplicate|same (file|destination)/i);
  for (const id of ['out', 'untouched']) assert.equal(readFileSync(join(dir.dirs.notes, id), 'utf8'), 'original');
});

const { Ed, L, files } = await excerptFixture({ checkedFiles: true });
Object.assign(globalThis, { EdNativeHost: { dirname, join: resolve } });
vm.runInThisContext(coreSource('babel', new URL('../native/js', import.meta.url).pathname).text);
const visit = (name: string) => L.call('find-file', [files.resolve(name)]);
const runNative = async (n: ReturnType<typeof visit>, confirm: () => void = () => {}) => {
  const old = Ed.readChar; Ed.readChar = async () => { confirm(); return 'y'; };
  try {
    const g = L.toFn(L.intern('%babel-tangle')).gen([n.text, 'note', files.cwd, n.file]);
    let r = g.next(); while (!r.done) r = g.next(await r.value.promise);
  } finally { Ed.readChar = old; }
};

test('standalone export rejects duplicate destinations', async () => {
  const name = 'native.txt', file = files.resolve(name), note = files.resolve('native.md');
  writeFileSync(file, 'original'); writeFileSync(note, block(name, 'one') + block('./' + name, 'two'));
  const n = visit('native.md');
  await assert.rejects(runNative(n), /duplicate|same (file|destination)/i); assert.equal(readFileSync(file, 'utf8'), 'original');
});

test('standalone export refuses a replacement during its confirmation', async () => {
  const name = 'changed.txt', file = files.resolve(name);
  writeFileSync(file, 'original'); writeFileSync(files.resolve('changed.md'), block(name, 'one'));
  const n = visit('changed.md');
  await assert.rejects(runNative(n, () => writeFileSync(file, 'different')), /changed/i);
  assert.equal(readFileSync(file, 'utf8'), 'different');
});

test('standalone export preserves the coding of an unvisited file', async () => {
  const name = 'unloaded.txt', path = files.resolve(name);
  writeFileSync(path, utf16('original\n')); writeFileSync(files.resolve('unloaded.md'), block(name, 'z'));
  await runNative(visit('unloaded.md')); assert.equal(readFileSync(path).toString('hex'), utf16('z\n').toString('hex'));
});

test('standalone preview uses cached target coding and refuses further edits after its target closes', () => {
  const name = 'wide.txt', path = files.resolve(name), note = files.resolve('wide.md');
  writeFileSync(path, utf16('original\n')); writeFileSync(note, block(name, 'z'));
  const target = visit(name), n = visit('wide.md');
  const view = Ed.makeTanglePreview(n, 'wide', name); assert.equal(view.text, 'z\n');
  const hex = L.call('tangle-preview-bytes', [view]); assert.equal(hex, utf16('z\n').toString('hex'));
  Ed.setWindowBuffer(view); view.pt = 0;
  Ed.applyOps(view, [[0, 0, 'λ']]);
  assert.equal(n.text, block(name, 'λz')); assert.equal(L.call('tangle-preview-bytes', [view]), utf16('λz\n').toString('hex'));
  L.call('kill-buffer', [target]);
  assert.match(view.text, /unavailable.*target/i);
  assert.throws(() => L.call('tangle-preview-bytes', [view]), /visit|target|unavailable/i);
  assert.throws(() => Ed.applyOps(view, [[0, 0, 'q']]), /visit|target|unavailable/i);
  assert.equal(n.text, block(name, 'λz'));
});

test('a Latin-1 target refuses an unencodable projected edit before changing the note', () => {
  const name = 'latin.txt'; writeFileSync(files.resolve(name), Buffer.from([0xe9, 0x0a]));
  writeFileSync(files.resolve('latin.md'), block(name, 'cafe')); visit(name);
  const n = visit('latin.md'), v = Ed.makeTanglePreview(n, 'latin', name); Ed.setWindowBuffer(v); v.pt = 2;
  assert.equal(L.call('tangle-preview-bytes', [v]), '636166650a');
  assert.throws(() => Ed.applyOps(v, [[2, 0, 'λ']]), /Latin-1/);
  assert.equal(n.text, block(name, 'cafe')); assert.equal(v.text, 'cafe\n');
});
