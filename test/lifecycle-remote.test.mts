import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, symlink, rename, chmod, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { freshFrame } from './frame-runtime.mts';
import { coreSource } from './headless.mts';
import type { Edwin } from './headless.mts';

const native = fileURLToPath(new URL('../native/js/', import.meta.url));
// Exercise the real protocol, helper, editor and Scheme commands; only the SSH transport
// is local. Like the native transport it keeps stdin open after data until authorization.
function transport(image: vm.Context) {
  const inputs = new Map<number, Buffer[]>();
  let next = 0;
  const trace = { writes: 0, authorized: 0, ready: undefined as (() => void) | undefined, loseAck: false, loseRemoval: false, loseCheck: false, server: '127.0.0.1',
    fault: '' as '' | 'replace-race' | 'no-xattrs' };
  image.crypto = crypto;
  image.__n = {
    load() {
      const { text } = coreSource('remote-helper', native);
      vm.runInContext(text.replace("if __name__ == '__main__':", `
fault = os.environ.get('EDWIN_TEST_REMOTE_FAULT')
if fault == 'no-xattrs':
    for api in ('listxattr', 'getxattr'):
        if hasattr(os, api): delattr(os, api)
elif fault == 'replace-race':
    original_replace = os.replace
    def raced_replace(src, dst, *, src_dir_fd, dst_dir_fd):
        os.rename(dst, dst + '.retired', src_dir_fd=dst_dir_fd, dst_dir_fd=dst_dir_fd)
        fd = os.open(dst, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=dst_dir_fd)
        with os.fdopen(fd, 'wb') as external:
            external.write(b'external save')
        original_replace(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)
    os.replace = raced_replace

if __name__ == '__main__':`), image);
    },
    sshInputCreate() { inputs.set(++next, []); return next; },
    sshInputAppend(id: number, part: Uint8Array) {
      assert.ok(part.byteLength <= 65536, 'native SSH input rejects appends larger than 64 KiB');
      inputs.get(id)!.push(Buffer.from(part));
    },
    sshInputDrop(id: number) { inputs.delete(id); },
  };
  image.EdNativeHost = {
    async encodeFile(rope: Edwin, format: Edwin, check: () => void) {
      check(); return [image.EdFileCodec.encode(rope.toString(), format ?? { encoding: 'utf-8', bom: false, eol: 'lf' })];
    },
    async decodeFile(bytes: Uint8Array, coding?: string) {
      const { text, ...format } = image.EdFileCodec.decode(bytes, coding);
      return { rope: new image.Rope(text), format };
    },
    async runSsh(dest: string, _port: string, command: string, input: number | null, _epoch: number,
                 push: (s: string) => void, register: (stop: () => void, commit: () => void) => void) {
      assert.equal(dest, 'fixture');
      const data = input === null ? null : Buffer.concat(inputs.get(input)!);
      const child = spawn('sh', ['-c', `${command} ${data?.length ?? 0}`], {
        env: { ...process.env, SSH_CONNECTION: `127.0.0.1 49152 ${trace.server} 22`, EDWIN_TEST_REMOTE_FAULT: trace.fault },
      });
      let sent = false, err = '', size = 0;
      const chunks: string[] = [];
      const exited = new Promise<number | null>((resolve, reject) => {
        child.on('error', reject); child.on('close', resolve);
      });
      child.stdout.on('data', (b: Buffer) => {
        const s = b.toString('latin1'); size += b.length; chunks.push(s);
        if (data && s.includes('"ready"')) trace.ready?.();
        push(s);
      });
      child.stderr.on('data', (b: Buffer) => { err += b.toString(); });
      child.stdin.on('error', e => { if ((e as NodeJS.ErrnoException).code !== 'EPIPE') throw e; });
      register(() => { child.stdin.destroy(); child.kill(); }, () => { trace.authorized++; sent = true; child.stdin.end('!'); });
      if (data) { trace.writes++; child.stdin.write(data); } else child.stdin.end();
      const code = await exited;
      if (data ? sent && trace.loseAck : trace.loseRemoval && command.includes('"remove-recovery"') ||
          trace.loseCheck && command.includes('"file-receipt"')) return { status: 'exited', code: 255, stderr: 'lost acknowledgement', sshCommitSent: sent };
      return { status: 'exited', code, stderr: err, stdoutChunks: chunks, stdoutBytes: size, sshCommitSent: sent };
    },
  };
  vm.runInContext(coreSource('remote-files', native).text, image);
  return trace;
}

for (const mode of ['direct', 'gen'] as const) {
  const image = freshFrame(mode), { Ed, L, EdHost } = image;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } });
  after(() => frame.destroy());
  const trace = transport(image);
  L.set('auto-save-default', false); L.set('require-final-newline', false);
  const dir = async (t: TestContext) => {
    const d = await mkdtemp(path.join(tmpdir(), 'edwin-lifecycle-ssh-'));
    t.after(() => rm(d, { recursive: true, force: true })); return d;
  };
  const visit = (p: string) => Ed.hooks.remoteFiles.visit('/ssh:fixture:' + p);
  const prepare = (b: Edwin, op: string) => L.call('buffer-lifecycle-prepare', [b, L.intern(op), false]);
  const apply = (p: Edwin, d = L.intern('apply')) => L.call('buffer-lifecycle-commit!', [p, d]);
  // Run F from the command loop, which owns the keys: a question asked from outside it is refused.
  const inLoop = <T,>(f: () => T | Promise<T>) =>
    new Promise<T>((resolve, reject) => Ed.deferCommand(async () => { try { resolve(await f()); } catch (e) { reject(e); } }));
  const accept = async (p: Edwin, q: string) => {
    const reading = inLoop(() => L.call('%buffer-lifecycle-answer', [p, q]));
    for (let i = 0; i < 100 && !Ed.E.prompt?.includes(q); i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(Ed.E.prompt.includes(q)); Ed.feedKey('y', true); return await reading;
  };
  const save = () => inLoop(() => mode === 'gen' ? Ed.callInteractively(L.intern('save-buffer')) : L.call('save-buffer', []));
  const reviewedSave = async () => {
    const entered = Promise.withResolvers<string>();
    const ask = Ed.yesOrNo;
    Ed.yesOrNo = (q: string, ...args: unknown[]) => {
      const answer = ask(q, ...args);
      entered.resolve(q);
      return answer;
    };
    try {
      const saved = save();
      assert.match(await Promise.race([entered.promise, saved]), /changed on disk/);
      Ed.feedKey('y', true);
      await saved;
    } finally { Ed.yesOrNo = ask; }
  };

  test(`${mode}: SSH close cannot reuse consent after the backing file disappears`, async t => {
    const data = path.join(await dir(t), 'vanishing-file');
    await writeFile(data, 'saved'); const b = await visit(data); Ed.insertText(b, 'mine');
    const asked = [Promise.withResolvers<string>(), Promise.withResolvers<string>()], yesOrNo = Ed.yesOrNo;
    let prompts = 0;
    Ed.yesOrNo = (question: string, ...args: unknown[]) => {
      const answer = yesOrNo(question, ...args);
      asked[prompts++]?.resolve(question);
      return answer;
    };
    try {
      const done = inLoop(() => Ed.runCommand(L.intern('kill-current-buffer')));
      assert.match(await Promise.race([asked[0].promise, done]), /discard its unsaved changes/);
      await rm(data); Ed.feedKey('y', true);
      assert.match(await Promise.race([asked[1].promise, done]), /vanishing-file.*missing/);
      Ed.feedKey('n', true); await done;
      assert.ok(Ed.bufferLive(b));
      assert.equal(b.text, 'minesaved');
    } finally { Ed.yesOrNo = yesOrNo; }
  });

  test(`${mode}: SSH lifecycle preserves a symlink, Latin-1 bytes, line endings and access mode`, async t => {
    const root = await dir(t), data = path.join(root, 'data'), alias = path.join(root, 'link');
    const original = Buffer.from('caf\xe9\r\n', 'latin1');
    await writeFile(data, original); await chmod(data, 0o640); await symlink('data', alias);
    const b = await visit(alias); b.pt = 4; Ed.insertText(b, '!');
    await L.call('save-buffer', []);
    assert.deepEqual(await readFile(data), Buffer.from('caf\xe9!\r\n', 'latin1'));
    assert.equal((await lstat(data)).mode & 0o777, 0o640);
    assert.deepEqual(await readFile(data + '~'), original); assert.ok((await lstat(alias)).isSymbolicLink());
    await writeFile(data, Buffer.from('r\xe9vis\xe9\r\n', 'latin1'));
    await L.call('revert-buffer', []); assert.equal(b.text, 'révisé\n'); assert.equal(b.modified, false);
  });

  test(`${mode}: open SSH buffers move with the file or directory that is renamed`, async t => {
    const root = await dir(t), sub = path.join(root, 'sub'), one = path.join(root, 'one'), fs = Ed.hooks.remoteFiles;
    const name = (...p: string[]) => '/ssh:fixture:' + path.join(root, ...p), disk = (...p: string[]) => readFile(path.join(root, ...p), 'utf8');
    await mkdir(sub); await writeFile(one, 'one'); await writeFile(path.join(sub, 'two'), 'two'); await writeFile(path.join(sub, 'three'), 'three');
    const a = await visit(one), b = await visit(path.join(sub, 'two')), c = await visit(path.join(sub, 'three')), other = await visit(one + '-not');
    Ed.insertText(a, 'my '); Ed.insertText(b, 'my ');
    await fs.rename(name('one'), name('uno'));
    await writeFile(path.join(sub, 'three'), 'theirs');
    await fs.rename(name('sub'), name('dir'));
    assert.deepEqual([a.file, b.file, c.file, other.file], [name('uno'), name('dir', 'two'), name('dir', 'three'), name('one-not')]);
    assert.equal(a.name, 'uno'); assert.ok(a.modified && b.modified);
    for (const x of [a, b]) { Ed.setWindowBuffer(x); await save(); assert.equal(x.modified, false); }
    assert.equal(await disk('uno'), 'my one'); assert.equal(await disk('dir', 'two'), 'my two');
    // Bytes that no buffer has seen still ask.
    Ed.insertText(c, 'my '); Ed.setWindowBuffer(c); await reviewedSave();
    assert.equal(await disk('dir', 'three'), 'my three');
    assert.deepEqual((await readdir(root)).sort(), ['dir', 'uno', 'uno~']);
    // So does a file whose permissions somebody changed before the rename.
    await chmod(path.join(root, 'uno'), 0o600); Ed.insertText(a, 'still ');
    await fs.rename(name('uno'), name('eins')); Ed.setWindowBuffer(a); await reviewedSave();
    assert.equal(await disk('eins'), 'my still one');
  });

  test(`${mode}: a buffer whose SSH file was renamed as the connection broke can still be saved and reverted`, async t => {
    const root = await dir(t), name = (p: string) => '/ssh:fixture:' + path.join(root, p), fs = Ed.hooks.remoteFiles;
    await writeFile(path.join(root, 'one'), 'one'); await writeFile(path.join(root, 'two'), 'two');
    const a = await visit(path.join(root, 'one')), b = await visit(path.join(root, 'two')); Ed.insertText(a, 'my ');
    trace.loseCheck = true; t.after(() => { trace.loseCheck = false; });
    await fs.rename(name('one'), name('uno')); await fs.rename(name('two'), name('dos'));
    trace.loseCheck = false; assert.deepEqual([a.file, b.file], [name('uno'), name('dos')]);
    Ed.setWindowBuffer(a); await reviewedSave();
    assert.equal(await readFile(path.join(root, 'uno'), 'utf8'), 'my one'); assert.equal(a.modified, false);
    await writeFile(path.join(root, 'dos'), 'theirs'); Ed.setWindowBuffer(b); await L.call('revert-buffer', []);
    assert.equal(b.text, 'theirs');
  });

  test(`${mode}: a multi-frame SSH upload preserves bytes across 64 KiB boundaries`, async t => {
    const root = await dir(t), data = path.join(root, 'multi-frame');
    const text = ('x'.repeat(65531) + '\u{1d11e}\r\n').repeat(17);
    await writeFile(data, '\uFEFF' + text);
    const b = await visit(data); Ed.insertText(b, '!');
    const grants = trace.authorized;
    await L.call('save-buffer', []);
    assert.equal(trace.authorized, grants + 1);
    assert.deepEqual(await readFile(data), Buffer.from('\uFEFF!' + text));
    assert.equal(b.modified, false);
  });

  test(`${mode}: a missing SSH leaf is not authority to create it through a replacement directory alias`, async t => {
    const root = await dir(t), data = path.join(root, 'directory'), alias = path.join(root, 'alias');
    await mkdir(data); await symlink(data, alias);
    const b = await visit(path.join(alias, 'new')); Ed.insertText(b, 'not yet saved');
    const p = await prepare(b, 'save'), grants = trace.authorized;
    // Both resolutions end in exactly the same absent entry; the traversed link is different.
    await symlink(data, alias + '.new'); await rename(alias + '.new', alias);
    await assert.rejects(async () => apply(p), /changed|alias/);
    assert.equal(trace.authorized, grants);
    await assert.rejects(readFile(path.join(data, 'new')), { code: 'ENOENT' });
    assert.equal(b.modified, true);
  });

  // The question that a save asks, answered with KEY after BEFORE; undefined when it asks nothing.
  const savedWith = async (key: string, before?: () => Promise<unknown>) => {
    const asked = Promise.withResolvers<string>(), ask = Ed.yesOrNo;
    Ed.yesOrNo = (q: string, ...args: unknown[]) => { const answer = ask(q, ...args); asked.resolve(q); return answer; };
    try {
      const saved = save(), q = await Promise.race([asked.promise, saved.then(() => undefined, () => undefined)]);
      if (q !== undefined) { await before?.(); Ed.feedKey(key, true); }
      const error = await saved.then(() => '', e => String(e.message ?? e));
      return { q, error };
    } finally { Ed.yesOrNo = ask; }
  };

  test(`${mode}: a new SSH file in a missing directory is visited, and its save asks and makes the directory`, async t => {
    const root = await dir(t), at = (...p: string[]) => path.join(root, ...p), text = (...p: string[]) => readFile(at(...p), 'utf8');
    const b = await visit(at('a', 'b', 'new'));
    assert.match(Ed.E.echo, /New remote file; the directory .*\/a\/b does not exist yet/);
    assert.deepEqual([b.text, b.file], ['', '/ssh:fixture:' + at('a', 'b', 'new')]);
    Ed.insertText(b, 'text');
    assert.match((await savedWith('n')).q!, /The directory .*\/a\/b does not exist; make it and save new\?/);
    assert.deepEqual(await readdir(root), []); assert.equal(b.modified, true);
    await savedWith('y');
    assert.equal(await text('a', 'b', 'new'), 'text'); assert.equal(b.modified, false);
    Ed.insertText(b, ' more'); assert.equal((await savedWith('n')).q, undefined);
    assert.equal(await text('a', 'b', 'new'), 'text more');

    // Somebody else made the directory: nothing to ask. Their file under the name is asked about.
    const c = await visit(at('c', 'new')), d = await visit(at('d', 'new')), e = await visit(at('d', 'other'));
    await mkdir(at('c')); await mkdir(at('d')); await writeFile(at('d', 'new'), 'theirs'); await writeFile(at('d', 'other'), 'theirs');
    Ed.setWindowBuffer(c); Ed.insertText(c, 'c'); assert.equal((await savedWith('n')).q, undefined);
    assert.equal(await text('c', 'new'), 'c');
    Ed.setWindowBuffer(d); Ed.insertText(d, 'd'); assert.match((await savedWith('n')).q!, /changed on disk/);
    assert.equal(await text('d', 'new'), 'theirs');
    Ed.setWindowBuffer(e); await L.call('revert-buffer', []); assert.equal(e.text, 'theirs');

    // The directory went away after the visit.
    await rm(at('c'), { recursive: true }); Ed.setWindowBuffer(c); Ed.insertText(c, 'c');
    assert.match((await savedWith('y')).q!, /does not exist; make it/);
    assert.equal(await text('c', 'new'), 'cc');
    // Below a file nothing can be made, and nothing where a link leads nowhere.
    await assert.rejects(async () => visit(at('d', 'new', 'x')), /Not a directory/);
    await assert.rejects(async () => visit(at('d', 'new', 'x', 'y')), /Not a directory/);
    await symlink(at('nowhere'), at('dangling'));
    await assert.rejects(async () => visit(at('dangling', 'x')), /No such file/);
    await assert.rejects(async () => visit(at('dangling', 'x', 'y')), /No such file/);
    await assert.rejects(lstat(at('nowhere')), { code: 'ENOENT' });
  });

  test(`${mode}: a missing SSH directory made during the question is used, a file made there is kept`, async t => {
    const root = await dir(t), at = (...p: string[]) => path.join(root, ...p);
    const b = await visit(at('a', 'b', 'new')); Ed.insertText(b, 'mine');
    const r = await savedWith('y', () => mkdir(at('a', 'b'), { recursive: true }));
    assert.match(r.q!, /does not exist; make it/); assert.equal(r.error, '');
    assert.equal(await readFile(at('a', 'b', 'new'), 'utf8'), 'mine'); assert.equal(b.modified, false);
    const c = await visit(at('c', 'new')); Ed.insertText(c, 'mine');
    const kept = await savedWith('y', async () => { await mkdir(at('c')); await writeFile(at('c', 'new'), 'theirs'); });
    assert.match(kept.error, /appeared on disk/); assert.equal(c.modified, true);
    assert.equal(await readFile(at('c', 'new'), 'utf8'), 'theirs');
    assert.match((await savedWith('y')).q!, /changed on disk/);
    assert.equal(await readFile(at('c', 'new'), 'utf8'), 'mine');
  });

  test(`${mode}: a missing SSH directory is made only where it was seen missing`, async t => {
    const root = await dir(t), at = (...p: string[]) => path.join(root, ...p);
    const point = async (to: string) => { await rm(at('current'), { force: true }); await symlink(at(to), at('current')); };
    await mkdir(at('A')); await mkdir(at('B')); await point('A');
    const b = await visit(at('current', 'sub', 'new')); Ed.insertText(b, 'mine');
    // The link leads elsewhere by the time of the answer, or before the save.
    const during = await savedWith('y', () => point('B'));
    assert.match(during.error, /destination changed/);
    assert.match((await savedWith('y')).error, /destination changed/);
    assert.deepEqual([await readdir(at('A')), await readdir(at('B'))], [[], []]);
    // The same when the directory exists there.
    await mkdir(at('B', 'sub')); assert.match((await savedWith('y')).error, /destination changed/);
    assert.deepEqual(await readdir(at('B', 'sub')), []); assert.equal(b.modified, true);
    // A link in place of the directory, or of the file, is not what was seen either.
    for (const [name, make] of [['one', () => symlink(at('B'), at('one'))],
      ['two', async () => { await mkdir(at('two')); await symlink(at('B', 'other'), at('two', 'new')); }]] as const) {
      const c = await visit(at(name, 'new')); Ed.insertText(c, 'mine'); await make();
      assert.match((await savedWith('y')).error, /destination changed/);
      await assert.rejects(async () => Ed.hooks.remoteFiles.verify(c), /destination changed/);
    }
    assert.deepEqual(await readdir(at('B')), ['sub']);
  });

  test(`${mode}: a new SSH file gets a recovery copy as soon as its directory exists`, async t => {
    const root = await dir(t), sub = path.join(root, 'sub');
    L.set('auto-save-default', true); L.set('remote-auto-save-delay', 0.02);
    t.after(() => { L.set('auto-save-default', false); L.set('remote-auto-save-delay', 5); });
    const copies = async () => (await readdir(sub)).filter(f => f.startsWith('#'));
    const until = async (n: number) => {
      for (let i = 0; i < 200 && (await copies()).length !== n; i++) await new Promise(r => setTimeout(r, 20));
      assert.equal((await copies()).length, n);
    };
    const b = await visit(path.join(sub, 'one')), c = await visit(path.join(sub, 'two'));
    Ed.insertText(b, 'mine'); Ed.insertText(c, 'mine'); await new Promise(r => setTimeout(r, 400));
    assert.deepEqual(await readdir(root), []);
    assert.doesNotMatch(Ed.E.echo, /failed|No such/);
    await mkdir(sub);
    Ed.insertText(b, '!'); await until(1);
    assert.equal(await Ed.hooks.remoteFiles.verify(c), true); await until(2);
    for (const x of [b, c]) { Ed.setWindowBuffer(x); assert.equal((await savedWith('n')).q, undefined); }
    assert.deepEqual((await readdir(sub)).sort(), ['one', 'two']);
  });

  test(`${mode}: an SSH export from a file in a missing directory works, one into it is refused before the upload`, async t => {
    const root = await dir(t), at = (...p: string[]) => path.join(root, ...p);
    const b = await visit(at('sub', 'new')); Ed.insertText(b, 'mine');
    await inLoop(() => Ed.hooks.remoteFiles.writeRegion('/ssh:fixture:' + at('out'), b, 0, 4));
    assert.equal(await readFile(at('out'), 'utf8'), 'mine');
    const writes = trace.writes;
    await assert.rejects(inLoop(() => Ed.hooks.remoteFiles.writeRegion('/ssh:fixture:' + at('no', 'out'), b, 0, 4)), /No such directory/);
    assert.equal(trace.writes, writes); assert.deepEqual(await readdir(root), ['out']);
  });

  test(`${mode}: an identical file behind a different SSH endpoint is not the prepared destination`, async t => {
    const root = await dir(t), file = path.join(root, 'endpoint');
    await writeFile(file, 'original'); const b = await visit(file);
    Ed.insertText(b, 'local '); const p = await prepare(b, 'save'), grants = trace.authorized;
    trace.server = '127.0.0.2';
    try { await assert.rejects(async () => apply(p), /changed|route/); }
    finally { trace.server = '127.0.0.1'; }
    assert.equal(trace.authorized, grants); assert.equal(await readFile(file, 'utf8'), 'original');
  });

  test(`${mode}: a same-byte replacement invalidates SSH revert without discarding local edits`, async t => {
    const root = await dir(t), file = path.join(root, 'notes'), replacement = file + '.new';
    await writeFile(file, 'original'); const b = await visit(file);
    Ed.insertText(b, 'local '); const p = await prepare(b, 'revert');
    const answer = await accept(p, L.call('%buffer-lifecycle-question', [p]));
    await writeFile(replacement, 'original'); await rename(replacement, file);
    await assert.rejects(async () => apply(p, answer), /changed|stale/);
    assert.equal(b.text, 'local original'); assert.equal(b.modified, true);
  });

  test(`${mode}: an SSH revert reads the file put under the name, as one undo step`, async t => {
    const root = await dir(t), file = path.join(root, 'notes');
    await writeFile(file, 'original'); const b = await visit(file);
    Ed.insertText(b, 'local ');
    await writeFile(file + '.new', 'replacement'); await rename(file + '.new', file);
    const p = await prepare(b, 'revert');
    await apply(p, await accept(p, L.call('%buffer-lifecycle-question', [p])));
    assert.equal(b.text, 'replacement'); assert.equal(b.modified, false);
    Ed.undoStep(b); assert.equal(b.text, 'local original'); assert.equal(b.modified, true);
    Ed.redoStep(b); assert.equal(b.text, 'replacement'); assert.equal(b.modified, false);
    await writeFile(file, Buffer.from('caf\xe9', 'latin1')); await L.call('revert-buffer', []);
    assert.equal(b.text, 'caf\xe9'); assert.match(Ed.E.echo ?? '', /Reloaded.*; the undo history is gone/);
    assert.throws(() => Ed.undoStep(b), /oldest change/);
  });

  test(`${mode}: SSH overwrite consent binds the disk mode and never starts a second upload`, async t => {
    const root = await dir(t), file = path.join(root, 'review');
    await writeFile(file, 'initial', { mode: 0o600 }); const b = await visit(file);
    Ed.insertText(b, 'my '); await writeFile(file, 'other writer');
    const p = await prepare(b, 'save'), q = L.call('%buffer-lifecycle-question', [p]);
    assert.match(q, /changed on disk/);
    const answer = await accept(p, q);
    await chmod(file, 0o400); const writes = trace.writes, grants = trace.authorized;
    await assert.rejects(async () => apply(p, answer), /changed|permissions/);
    assert.equal(trace.writes, writes + 1); assert.equal(trace.authorized, grants);
    assert.equal(await readFile(file, 'utf8'), 'other writer'); assert.equal(b.modified, true);
  });

  test(`${mode}: an approved SSH overwrite can add the host-controlled final newline`, async t => {
    const root = await dir(t), file = path.join(root, 'newline');
    await writeFile(file, 'initial');
    const b = await visit(file); Ed.insertText(b, 'mine ');
    await writeFile(file, 'other writer');
    L.set('require-final-newline', true);
    try {
      await reviewedSave();
      assert.equal(await readFile(file, 'utf8'), 'mine initial\n');
      assert.equal(b.text, 'mine initial\n');
      assert.equal(b.modified, false);

      await writeFile(file, 'third writer');
      Ed.insertText(b, 'next ');
      L.evalText('(setq-local before-save-hook (list (lambda () (insert "not reviewed "))))');
      const grants = trace.authorized;
      await assert.rejects(reviewedSave, /changed during the reviewed save/);
      assert.equal(trace.authorized, grants);
      assert.equal(await readFile(file, 'utf8'), 'third writer');
      assert.equal(b.modified, true);
    } finally { L.set('require-final-newline', false); }
  });

  test(`${mode}: SSH without xattr APIs can read and verify but cannot publish a save`, async t => {
    const root = await dir(t), file = path.join(root, 'no-xattrs');
    await writeFile(file, 'initial');
    trace.fault = 'no-xattrs';
    try {
      const b = await visit(file);
      assert.equal(b.text, 'initial');
      assert.equal(await L.call('verify-visited-file-modtime', [b]), true);
      Ed.insertText(b, 'mine ');
      const writes = trace.writes;
      await assert.rejects(save, /cannot verify SSH.*(?:ACL|permission).*xattr/i);
      assert.equal(trace.writes, writes);
      assert.equal(await readFile(file, 'utf8'), 'initial');
      assert.equal(b.modified, true);
    } finally { trace.fault = ''; }
  });

  test(`${mode}: an SSH publication that did not unlink the approved inode stays unconfirmed`, async t => {
    const root = await dir(t), file = path.join(root, 'replace-race');
    await writeFile(file, 'initial');
    const b = await visit(file); Ed.insertText(b, 'mine ');
    trace.fault = 'replace-race';
    try { await assert.rejects(save, /outcome unknown.*still linked/); }
    finally { trace.fault = ''; }
    assert.equal(await readFile(file + '.retired', 'utf8'), 'initial');
    assert.equal(b.modified, true);
  });

  test(`${mode}: a dirty edit after SSH staging revokes authorization; a lost acknowledgement stays unknown`, async t => {
    const root = await dir(t), file = path.join(root, 'pending');
    await writeFile(file, 'initial'); const b = await visit(file);
    Ed.insertText(b, 'send '); const first = await prepare(b, 'save');
    const grants = trace.authorized; trace.ready = () => { b.pt = 0; Ed.insertText(b, 'later '); };
    try { await assert.rejects(async () => apply(first), /changed/); }
    finally { trace.ready = undefined; }
    assert.equal(trace.authorized, grants); assert.equal(await readFile(file, 'utf8'), 'initial');
    const next = await prepare(b, 'save'), writes = trace.writes; trace.loseAck = true;
    try { await assert.rejects(async () => apply(next), /outcome unknown/); }
    finally { trace.loseAck = false; }
    assert.equal(trace.writes, writes + 1); assert.equal(trace.authorized, grants + 1);
    assert.equal(await readFile(file, 'utf8'), 'later send initial'); assert.equal(b.modified, true);
    // The save put a new file there: the next one asks.
    const again = await prepare(b, 'save'), q = L.call('%buffer-lifecycle-question', [again]);
    assert.match(q, /changed on disk/); await apply(again, await accept(again, q)); assert.equal(b.modified, false);
  });

  test(`${mode}: a save and a revert over SSH go on after the directory was replaced or its permissions changed`, async t => {
    const root = await dir(t), at = (...p: string[]) => path.join(root, ...p);
    await mkdir(at('d')); await writeFile(at('d', 'x'), 'original');
    const b = await visit(at('d', 'x')); Ed.insertText(b, 'mine ');
    await chmod(at('d'), 0o700);
    assert.match((await savedWith('n')).q!, /permissions changed. Overwrite/);
    assert.match((await savedWith('y')).q!, /permissions changed. Overwrite/);
    assert.equal(await readFile(at('d', 'x'), 'utf8'), 'mine original'); assert.equal(b.modified, false);
    Ed.insertText(b, 'more '); assert.deepEqual(await savedWith('y'), { q: undefined, error: '' });
    await rename(at('d'), at('old')); await mkdir(at('d')); await writeFile(at('d', 'x'), 'theirs');
    await L.call('revert-buffer', []); assert.equal(b.text, 'theirs');
    await rename(at('d'), at('older')); await mkdir(at('d')); await writeFile(at('d', 'x'), 'later');
    Ed.insertText(b, 'mine '); assert.match((await savedWith('y')).q!, /replaced.* and has other contents now. Overwrite/);
    assert.equal(await readFile(at('d', 'x'), 'utf8'), b.text); assert.equal(b.modified, false);
    // A link on the way that was made anew is another matter.
    await symlink(at('d'), at('l')); const c = await visit(at('l', 'y')); Ed.insertText(c, 'mine');
    await rm(at('l')); await symlink(at('d'), at('l'));
    assert.match((await savedWith('y')).error, /destination changed/); assert.ok(!(await readdir(at('d'))).includes('y'));
    // The same when what is behind the new link lacks the directory.
    await mkdir(at('A', 'sub'), { recursive: true }); await mkdir(at('B')); await symlink(at('A'), at('m')); await writeFile(at('A', 'sub', 'z'), 'z');
    const m = await visit(at('m', 'sub', 'z')); Ed.insertText(m, 'mine '); await rm(at('m')); await symlink(at('B'), at('m'));
    assert.match((await savedWith('y')).error, /destination changed/); assert.deepEqual(await readdir(at('B')), []);
  });

  test(`${mode}: a save over an SSH file that another program replaced asks, as on this machine`, async t => {
    const root = await dir(t), file = path.join(root, 'notes');
    await writeFile(file, 'original'); const b = await visit(file); Ed.insertText(b, 'mine ');
    await writeFile(file + '.new', 'theirs'); await rename(file + '.new', file);
    const p = await prepare(b, 'save'), q = L.call('%buffer-lifecycle-question', [p]);
    assert.match(q, /changed on disk. Overwrite/); assert.equal(await readFile(file, 'utf8'), 'theirs');
    // The answer is for the file it was asked about.
    const answer = await accept(p, q);
    await writeFile(file + '.new', 'later'); await rename(file + '.new', file);
    await assert.rejects(async () => apply(p, answer), /changed/); assert.equal(await readFile(file, 'utf8'), 'later');
    await reviewedSave(); assert.equal(await readFile(file, 'utf8'), 'mine original'); assert.equal(b.modified, false);
  });

  test(`${mode}: a lost acknowledgement of a recovery copy does not stop the later copies`, async t => {
    const root = await dir(t), file = path.join(root, 'draft');
    await writeFile(file, ''); const b = await visit(file);
    const copies = async () => (await readdir(root)).filter(n => n.startsWith('#draft.'));
    const settled = async (what: string, done: () => unknown) => {
      for (let i = 0; i < 400; i++) { if (await done()) return; await new Promise(r => setTimeout(r, 10)); }
      assert.fail(`${what}: ${Ed.getBuffer('*Messages*').text}`);
    };
    L.set('auto-save-default', true); L.set('remote-auto-save-delay', 0.02);
    t.after(() => { L.set('auto-save-default', false); L.set('remote-auto-save-delay', 5); trace.loseAck = false; });
    trace.loseAck = true; Ed.insertText(b, 'one ');
    await settled('first copy', async () => /outcome unknown/.test(Ed.getBuffer('*Messages*').text.split('SSH save').at(-1)) && (await copies()).length);
    trace.loseAck = false; Ed.insertText(b, 'two ');
    await settled('second copy', async () => await readFile(path.join(root, (await copies())[0]), 'utf8') === 'one two ');
    assert.equal((await copies()).length, 1);
    // The removal of the copy after a save can lose its answer too.
    trace.loseRemoval = true; await save(); trace.loseRemoval = false;
    assert.equal(await readFile(file, 'utf8'), 'one two '); assert.deepEqual(await copies(), []);
    Ed.insertText(b, 'three ');
    await settled('copy after the removal', async () => (await copies()).length);
    await save();
    assert.equal(await readFile(file, 'utf8'), 'one two three '); assert.deepEqual(await copies(), []);
  });

  test(`${mode}: a recovery copy is written again after a failure, and after somebody deleted it`, async t => {
    const root = await dir(t), file = path.join(root, 'draft');
    await writeFile(file, ''); const b = await visit(file);
    const copies = async () => (await readdir(root)).filter(n => n.startsWith('#draft.'));
    const holds = async (text: string) => {
      for (let i = 0; i < 300; i++) {
        const [copy] = await copies();
        if (copy && await readFile(path.join(root, copy), 'utf8') === text) return;
        await new Promise(r => setTimeout(r, 10));
      }
      assert.fail(`no recovery copy holds ${text}: ${await copies()} ${Ed.E.echo}`);
    };
    L.set('auto-save-default', true); L.set('remote-auto-save-delay', 0.02);
    t.after(() => { L.set('auto-save-default', false); L.set('remote-auto-save-delay', 5); trace.fault = ''; });
    trace.fault = 'no-xattrs'; Ed.insertText(b, 'one ');
    const failed = () => !!Ed.hooks.look(b, null).extra?.includes('auto-save failed');
    const until = async (now: boolean) => { for (let i = 0; i < 300 && failed() !== now; i++) await new Promise(r => setTimeout(r, 10)); assert.equal(failed(), now); };
    await until(true); assert.deepEqual(await copies(), []);
    trace.fault = '';
    await holds('one '); await until(false);
    await rm(path.join(root, (await copies())[0])); Ed.insertText(b, 'two ');
    await holds('one two ');
    await save(); assert.deepEqual(await copies(), []); assert.equal(await readFile(file, 'utf8'), 'one two ');
  });

  test(`${mode}: a recovery copy that another program went on with after a lost acknowledgement is left alone`, async t => {
    const root = await dir(t), file = path.join(root, 'draft');
    await writeFile(file, ''); const b = await visit(file);
    const copies = async () => (await readdir(root)).filter(n => n.startsWith('#draft.'));
    const until = async (done: () => unknown) => { for (let i = 0; i < 400 && !await done(); i++) await new Promise(r => setTimeout(r, 10)); };
    const told = (what: string) => Ed.getBuffer('*Messages*').text.split('\n').some((line: string) => line.includes(root) && line.includes(what));
    L.set('auto-save-default', true); L.set('remote-auto-save-delay', 0.02);
    t.after(() => { L.set('auto-save-default', false); L.set('remote-auto-save-delay', 5); trace.loseAck = false; });
    trace.loseAck = true; Ed.insertText(b, 'one ');
    await until(() => told('outcome unknown'));
    const copy = path.join(root, (await copies())[0]); await writeFile(copy, 'recovered elsewhere');
    trace.loseAck = false; Ed.insertText(b, 'two ');
    await until(async () => told('recovery file changed') || await readFile(copy, 'utf8') !== 'recovered elsewhere');
    assert.equal(await readFile(copy, 'utf8'), 'recovered elsewhere');
    Ed.insertText(b, 'three ');
    await until(async () => (await copies()).length === 2);
    assert.equal((await copies()).length, 2);
    await save();
    assert.equal(await readFile(file, 'utf8'), 'one two three ');
    assert.deepEqual(await copies(), [path.basename(copy)]);
    assert.equal(await readFile(copy, 'utf8'), 'recovered elsewhere');
  });
}
