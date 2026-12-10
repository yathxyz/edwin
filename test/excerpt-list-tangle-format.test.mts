import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import vm from 'node:vm';
import { coreSource } from './headless.mts';
import { excerptFixture } from './excerpt-fixture.mts';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';

const block = (name: string, body: string) => `~~~text {tangle=${name}}\n${body}\n~~~\n`;
const utf16 = (text: string) => Buffer.from('\ufeff' + text.replaceAll('\n', '\r\n'), 'utf16le');

test('served export reviews canonical outputs; queued answers cannot authorize them', async t => {
  const { author, dir, note, stop } = await sharedFrames(); t.after(stop);
  const out = join(dir.dirs.notes, 'actual', 'out'), second = join(dir.dirs.notes, 'second');
  note('actual/out', 'keep'); note('second', 'keep');
  symlinkSync('actual', join(dir.dirs.notes, 'alias'), 'dir');
  note('review.md', block('alias/out', 'new') + block('second', 'also new'));
  author.show(await author.sync.open('review.md'));
  let result = false, rid: string | undefined;
  author.wire.outgoing = (m, send) => { if (m.t === 'call' && m.cmd === 'babel-tangle') rid = m.rid; send(); };
  author.wire.incoming = (msg, deliver) => { if (msg.t === 'result' && msg.rid === rid) result = true; deliver(); };
  const review = async () => {
    result = false;
    author.Ed.feedKey('<cmd:babel-tangle>', true);
    await until(() => author.Ed.E.prompt || result, 'tangle review or completion');
    assert.equal(readFileSync(out, 'utf8'), 'keep', 'no output may change before approval');
    assert.equal(readFileSync(second, 'utf8'), 'keep');
    assert.ok(author.Ed.E.prompt.includes(JSON.stringify(out)), 'show the resolved target, not its alias');
    assert.ok(author.Ed.E.prompt.includes(JSON.stringify(second)), 'show every target');
  };
  await review();
  author.Ed.feedKey('y', false);
  await until(() => result, 'untrusted answer refused');
  await review();
  author.Ed.feedKey('n', true);
  await until(() => result, 'review rejected');
  await review();
  author.Ed.feedKey('y', true);
  await until(() => result, 'review committed');
  assert.equal(readFileSync(out, 'utf8'), 'new\n');
  assert.equal(readFileSync(second, 'utf8'), 'also new\n');

  rid = undefined;
  // An old welcome has no review capability: sending the old command even once is a silent export.
  const caps = author.sync.welcome.caps;
  assert.equal(caps.tangleReview, true);
  delete caps.tangleReview;
  try {
    await author.command('babel-tangle');
    assert.equal(rid, undefined);
    assert.match(author.Ed.E.echo, /cannot review export targets/i);
  } finally { caps.tangleReview = true; }
});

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
  const r = await oracle.reviewedTangle({ buf: 'n.md', cmd: 'babel-tangle' }, [target]);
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
  assert.match(reply.error?.report ?? 'export succeeded', alias === 'other' ? /link/i : /duplicate/i);
  for (const id of ['out', 'untouched']) assert.equal(readFileSync(join(dir.dirs.notes, id), 'utf8'), 'original');
});

const { Ed, L, files, ed } = await excerptFixture({ checkedFiles: true });
Object.assign(globalThis, { EdNativeHost: { dirname, join: resolve } });
vm.runInThisContext(coreSource('babel', new URL('../native/js', import.meta.url).pathname).text);
const bootBuffers = new Set(Ed.E.buffers);
afterEach(() => {
  for (const b of Ed.E.buffers) if (!bootBuffers.has(b)) L.call('kill-buffer', [b]);
});
const visit = (name: string) => L.call('find-file', [files.resolve(name)]);
const runNative = async (n: ReturnType<typeof visit>, confirm: () => void = () => {}) => {
  const old = Ed.readChar; Ed.readChar = async () => { confirm(); return 'y'; };
  try {
    const g = L.toFn(L.intern('%babel-tangle')).gen([L.call('buffer-string', []), 'note', files.cwd, n.file]);
    let r = g.next(); while (!r.done) r = g.next(await r.value.promise);
  } finally { Ed.readChar = old; }
};

test('standalone export waits for a fresh device answer; a generic y cannot authorize a write', async () => {
  const file = files.resolve('fresh.txt');
  writeFileSync(file, 'original'); writeFileSync(files.resolve('fresh.md'), block('fresh.txt', 'new'));
  const n = visit('fresh.md');
  const run = async (generic: boolean) => {
    const shown = Promise.withResolvers<void>(), original = Ed.readChar;
    Ed.readChar = (...args: unknown[]) => { const p = original(...args); shown.resolve(); return p; };
    try {
      const g = L.toFn(L.intern('%babel-tangle')).gen([n.text, 'fresh', files.cwd, n.file]);
      const { promise: result, resolve, reject } = Promise.withResolvers<void>();
      Ed.deferCommand(async () => {
        try { let r = g.next(); while (!r.done) r = g.next(await r.value.promise); resolve(); }
        catch (e) { reject(e); }
      });
      await Promise.race([shown.promise, result.then(() => assert.fail('export finished without confirmation'))]);
      if (generic) Ed.feedKey('y');
      else await ed.keys('y');
      await result;
    } finally { Ed.readChar = original; }
  };
  await assert.rejects(run(true), /fresh input/i); assert.equal(readFileSync(file, 'utf8'), 'original');
  await run(false); assert.equal(readFileSync(file, 'utf8'), 'new\n');
});

for (const state of ['missing', 'present', 'appeared during confirmation']) test(`standalone export refuses a folded sibling (${state})`, async () => {
  const name = `case-${state.split(' ')[0]}.txt`, file = files.resolve(name), sibling = files.resolve(name.toUpperCase());
  if (state !== 'missing') writeFileSync(file, 'original');
  if (state !== 'appeared during confirmation') writeFileSync(sibling, 'neighbor');
  writeFileSync(files.resolve(name + '.md'), block(name, 'new'));
  await assert.rejects(runNative(visit(name + '.md'), () => { if (state === 'appeared during confirmation') writeFileSync(sibling, 'neighbor'); }), /case|ambiguous|spelling/i);
  assert.equal(existsSync(file) && readFileSync(file, 'utf8'), state === 'missing' ? false : 'original');
  assert.equal(readFileSync(sibling, 'utf8'), 'neighbor');
});

test('standalone export distinguishes parent aliases even for two missing case-variant leaves', async () => {
  const dir = files.resolve('real-parent');
  mkdirSync(dir); symlinkSync(dir, files.resolve('other-parent'), 'dir');
  writeFileSync(files.resolve('alias-parent.md'), block('real-parent/absent', 'one') + block('other-parent/ABSENT', 'two'));
  await assert.rejects(runNative(visit('alias-parent.md')), /duplicate|ambiguous/i);
  assert.ok(!existsSync(join(dir, 'absent')) && !existsSync(join(dir, 'ABSENT')));
});

for (const mode of [0o4755, 0o777]) test(`standalone export leaves unsafe mode ${mode.toString(8)} and bytes untouched`, async t => {
  const name = `mode-${mode}`, file = files.resolve(name);
  writeFileSync(file, 'original');
  try { chmodSync(file, mode); }
  catch (e) {
    if (mode === 0o4755 && (e as NodeJS.ErrnoException).code === 'EPERM') return t.skip('sandbox forbids setting the setuid bit');
    throw e;
  }
  writeFileSync(files.resolve(name + '.md'), block(name, 'new'));
  await assert.rejects(runNative(visit(name + '.md')), /permissions|unsafe mode/i);
  assert.equal(readFileSync(file, 'utf8'), 'original');
});

for (const action of ['reset', 'kill and reopen', 'edit and restore']) test(`standalone export cannot inherit a reviewed visit after ${action}`, async () => {
  const name = `visitor-${action.split(' ')[0]}.txt`, file = files.resolve(name);
  writeFileSync(file, 'original'); writeFileSync(files.resolve(name + '.md'), block(name, 'new'));
  const target = visit(name), n = visit(name + '.md');
  await assert.rejects(runNative(n, () => {
    if (action === 'reset') Ed.resetLocalText(target, target.rope.fork());
    else if (action === 'kill and reopen') { L.call('kill-buffer', [target]); visit(name); Ed.setWindowBuffer(n); }
    else { Ed.applyOps(target, [[0, 0, 'z'], [0, 'z', '']]); Ed.markSaved(target); }
  }), /changed|revisited/i);
  assert.equal(readFileSync(file, 'utf8'), 'original');
});

test('a reentrant edit during export adoption is not marked saved', async t => {
  const name = 'adoption.txt', file = files.resolve(name);
  writeFileSync(file, 'original'); writeFileSync(files.resolve('adoption.md'), block(name, 'new'));
  const target = visit(name), prior = target.disk, n = visit('adoption.md');
  const edited = Ed.hooks.edited;
  let inserted = false;
  t.mock.method(Ed.hooks, 'edited', (b: typeof target, ...rest: unknown[]) => {
    edited(b, ...rest);
    if (b === target && !inserted) { inserted = true; Ed.insertText(target, 'mine'); }
  });
  await assert.rejects(runNative(n), /written.*visitor/i);
  assert.equal(readFileSync(file, 'utf8'), 'new\n');
  assert.match(target.text, /mine/); assert.equal(target.modified, true);
  assert.equal(target.disk, prior, 'do not adopt the receipt for different text');
});

test('standalone export preflights replacement ownership before publishing an earlier file', async t => {
  const early = files.resolve('early-owned'), foreign = files.resolve('foreign-owned');
  writeFileSync(early, 'keep'); writeFileSync(foreign, 'foreign');
  writeFileSync(files.resolve('owners.md'), block('early-owned', 'one') + block('foreign-owned', 'two'));
  // Model a host that can open the later file for write but cannot preserve its
  // principals on a replacement. Both its metadata probe and its writer refuse.
  const checkOwner = (name: string) => { if (name === foreign) throw new Error('cannot preserve export target ownership'); };
  const state = files.diskState, write = files.writeChecked;
  t.mock.method(files, 'diskState', (name: string, forExport?: boolean, reviewed?: EdDiskFileRevision) => {
    if (reviewed) checkOwner(name);
    return state(name, forExport);
  });
  t.mock.method(files, 'writeChecked', (...args: Parameters<typeof write>) => {
    checkOwner(args[0]);
    return write(...args);
  });
  await assert.rejects(runNative(visit('owners.md')), /ownership/i);
  assert.equal(readFileSync(early, 'utf8'), 'keep');
  assert.equal(readFileSync(foreign, 'utf8'), 'foreign');
});

for (const state of ['clean', 'dirty']) test(`standalone export ignores a ${state} visitor whose cached inode moved`, async () => {
  const original = files.resolve(`stale-${state}`), moved = original + '-moved';
  writeFileSync(original, 'visited');
  const visitor = visit(original);
  if (state === 'dirty') ed.eval('(goto-char 1) (insert "draft ")');
  renameSync(original, moved);
  writeFileSync(original, 'a different file');
  writeFileSync(original + '.md', block(`stale-${state}-moved`, 'exported'));
  await runNative(visit(original + '.md'));
  assert.equal(readFileSync(moved, 'utf8'), 'exported\n');
  assert.equal(readFileSync(original, 'utf8'), 'a different file');
  assert.equal(visitor.text, state === 'dirty' ? 'draft visited' : 'visited');
  assert.equal(visitor.modified, state === 'dirty');
});

test('a dirty visitor acquiring another target spelling refuses standalone export', async () => {
  mkdirSync(files.resolve('elsewhere'));
  const name = 'competing.txt', file = files.resolve(name), draft = files.resolve('elsewhere/draft');
  writeFileSync(file, 'original'); writeFileSync(draft, 'draft'); writeFileSync(files.resolve('competing.md'), block(name, 'new'));
  // With the exact target open too, finding that visitor must not mask a second, dirty writer.
  visit(name); const writer = visit(draft);
  ed.eval('(goto-char 1) (insert "unsaved ")');
  assert.equal(writer.modified, true);
  const n = visit('competing.md');
  try {
    await assert.rejects(runNative(n, () => { unlinkSync(draft); symlinkSync(file, draft); }), /dirty|modified|alias|link/i);
    assert.equal(readlinkSync(draft), file, 'refusal must occur after the reviewed visitor is retargeted');
    assert.equal(readFileSync(file, 'utf8'), 'original'); assert.equal(writer.text, 'unsaved draft');
  } finally { unlinkSync(draft); writeFileSync(draft, 'draft'); }
});

test('preview refuses cached folded target names without reading any output', t => {
  const a = 'folded.txt', b = 'FOLDED.TXT', src = 'folded-note.md';
  for (const n of [a, b]) writeFileSync(files.resolve(n), n);
  writeFileSync(files.resolve(src), block(a, 'A') + block(b, 'B')); visit(a); visit(b);
  const n = visit(src);
  for (const method of ['exists', 'read', 'readDisk', 'readWithRevision', 'diskState', 'sameFile', 'list', 'truename'] as const)
    t.mock.method(files, method, () => assert.fail(`preview called ${method}`));
  assert.throws(() => Ed.makeTanglePreview(n, 'folded-note', a), /duplicate|ambiguous|case/i);
});

test('a caught tangle request in a checked edit does not approve the draft or inspect its outputs', async t => {
  const name = 'checked-output.txt';
  writeFileSync(files.resolve('checked-export.md'), block(name, 'safe'));
  const n = visit('checked-export.md'), original = n.text, handlers = L.get('self-insert-handlers'), prior = handlers.get('λ');
  try {
    let lookups = 0;
    for (const method of ['exists', 'readWithRevision', 'diskState', 'entryIdentity'] as const) {
      const old = files[method];
      t.mock.method(files, method, (...args: [string]) => { if (args[0] === files.resolve(name)) ++lookups; return Reflect.apply(old, files, args); });
    }
    ed.eval(`(evil-emacs-state)
      (hash-table-set! self-insert-handlers "λ" (lambda (s) (insert "!")
        (with-current-buffer (get-buffer ${JSON.stringify(n.name)})
          (guard (e (else #f)) (%babel-tangle (buffer-string) "checked-export" #f (buffer-file-name)))) #t))`);
    await ed.type('λ');
    assert.equal(n.text, original); assert.equal(lookups, 0); assert.equal(existsSync(files.resolve(name)), false);
  } finally { if (prior === undefined) handlers.delete('λ'); else handlers.set('λ', prior); }
});

test('noweb helper edits use the live note and actual target encoding, not prior confirmation', async () => {
  const name = 'helper-result.txt', file = files.resolve(name);
  const text = '~~~text {#part}\ncafé\n~~~\n' + block(name + ' noweb', '<<part>>');
  writeFileSync(file, utf16('old\n')); writeFileSync(files.resolve('helper-export.md'), text);
  visit(name); const n = visit('helper-export.md'), v = Ed.makeTanglePreview(n, 'helper-export', name);
  const previous = readFileSync(file);
  await assert.rejects(runNative(n, () => {
    const idx = text.indexOf('#part');
    Ed.applyOps(n, [[idx, '#part', '#temp'], [idx, '#temp', '#part']]);
  }), /note.*changed|source.*changed/i);
  assert.deepEqual(readFileSync(file), previous);
  Ed.applyOps(n, [[text.indexOf('café'), 'café', 'λ']]);
  const hex = L.call('tangle-preview-bytes', [v]);
  assert.equal(hex, utf16('λ\n').toString('hex'));
  await runNative(n); assert.equal(readFileSync(file).toString('hex'), hex);
});

test('an unvisited cross-directory header cannot grant a preview lookup', async t => {
  const { dir, author, oracle, note, stop } = await sharedFrames(); t.after(stop);
  note('real/out', 'original'); symlinkSync('real', join(dir.dirs.notes, 'alias'), 'dir');
  note('cross.md', block('real/out', 'one') + block('alias/out', 'two'));
  const n = await author.sync.open('cross.md'); await author.sync.open('real/out'); author.show(n);
  author.wire.outgoing = m => assert.fail(`preview contacted daemon: ${m.t}`);
  try { assert.throws(() => author.Ed.makeTanglePreview(n, 'cross', 'real/out'), /visit|duplicate|alias/i); }
  finally { author.wire.outgoing = undefined; }
  // Explicit export names ALL outputs: a cross-directory alias must not cause two writes.
  await oracle.open('cross.md');
  const reply = await oracle.request({ t: 'call', buf: 'cross.md', cmd: 'babel-tangle', args: [] });
  assert.match(reply.error?.report ?? 'export succeeded', /duplicate|alias|link|directory/i);
  assert.equal(readFileSync(join(dir.dirs.notes, 'real/out'), 'utf8'), 'original');
});

test('a narrowed desktop note cannot overwrite an output with only the visible contributor', async () => {
  const first = block('narrow.txt', 'first'), file = files.resolve('narrow.txt');
  writeFileSync(file, 'original'); writeFileSync(files.resolve('narrow.md'), first + block('narrow.txt', 'second'));
  const n = visit('narrow.md');
  ed.eval(`(narrow-to-region 1 ${first.length + 1})`);
  try { await assert.rejects(runNative(n), /narrow|widen/i); } finally { ed.eval('(widen)'); }
  assert.equal(readFileSync(file, 'utf8'), 'original');
  await runNative(n); assert.equal(readFileSync(file, 'utf8'), 'first\n\nsecond\n');
});

test('both the frame and edwind refuse export of a narrowed source', async t => {
  const { dir, author, oracle, note, stop } = await sharedFrames(); t.after(stop);
  const first = block('narrow.txt', 'first'), narrow = `(narrow-to-region 1 ${first.length + 1})`;
  note('narrow.txt', 'original'); note('narrow.md', first + block('narrow.txt', 'second'));
  const n = await author.sync.open('narrow.md'); author.show(n); author.L.evalText(narrow);
  let calls = 0;
  author.wire.outgoing = (m, send) => { if (m.t === 'call' && m.cmd === 'babel-tangle') ++calls; send(); };
  await author.command('babel-tangle');
  assert.equal(calls, 0, 'local narrowing is not a request to export the hidden part remotely');
  assert.match(author.Ed.E.echo, /narrow|widen/i);
  const r = await oracle.form(`(with-current-buffer (%babel-note-buffer "narrow.md") ${narrow} (babel-tangle))`);
  assert.match(r.error?.report ?? 'export succeeded', /widen.*tangl/i);
  assert.equal(readFileSync(join(dir.dirs.notes, 'narrow.txt'), 'utf8'), 'original');
  const full = await oracle.reviewedTangle({ form: '(with-current-buffer (%babel-note-buffer "narrow.md") (widen) (babel-tangle))' }, [join(dir.dirs.notes, 'narrow.txt')]);
  assert.equal(full.error, undefined, JSON.stringify(full.error));
  assert.equal(readFileSync(join(dir.dirs.notes, 'narrow.txt'), 'utf8'), 'first\n\nsecond\n');
});

test('edwind preflights folded and dirty targets before changing any output', async t => {
  const { dir, oracle, note, stop } = await sharedFrames(); t.after(stop);
  const bytes = (n: string) => readFileSync(join(dir.dirs.notes, n), 'utf8');
  const run = async (n: string) => { await oracle.open(n); return oracle.request({ t: 'call', buf: n, cmd: 'babel-tangle', args: [] }); };
  for (const state of ['dirty', 'present', 'missing', 'retargeted']) {
    // Keep competing buffers outside notesDir's automatic-save timer.
    const out = join(dir.dirs.config, `out-${state}`), early = `early-${state}`;
    note(early, 'keep'); if (state !== 'missing') writeFileSync(out, 'original');
    let dirty: string | undefined;
    if (state === 'dirty' || state === 'retargeted') {
      dirty = state === 'dirty' ? out : join(dir.dirs.config, 'alias-draft');
      if (dirty !== out) writeFileSync(dirty, 'original');
      await oracle.open(dirty); assert.equal((await oracle.edit(dirty, 0, [[0, '', 'unsaved ']])).t, 'ack');
      if (dirty !== out) { unlinkSync(dirty); symlinkSync(out, dirty); }
    } else writeFileSync(join(dir.dirs.config, `OUT-${state.toUpperCase()}`), 'neighbor');
    note(state + '.md', block(early, 'first') + block(out, 'new'));
    const r = await run(state + '.md');
    assert.match(r.error?.report ?? 'export succeeded', /case|ambiguous|dirty|modified|alias|spelling/i, state);
    assert.equal(bytes(early), 'keep', state);
    assert.equal(existsSync(out) && readFileSync(out, 'utf8'), state === 'missing' ? false : 'original');
    if (dirty) {
      const text = await oracle.form(`(with-current-buffer (%babel-note-buffer "${dirty}") (buffer-string))`);
      assert.equal(text.value, '"unsaved original"');
    }
  }
});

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
