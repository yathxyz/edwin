// Exercise the native SSH adapter and its actual Python helper through a subprocess.
// Only the runSsh FFI and encoder scheduling are replaced in this VM, not the wire protocol.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { freshFrame } from './frame-runtime.mts';
import { coreSource, type Edwin } from './headless.mts';

const native = fileURLToPath(new URL('../native/js/', import.meta.url));
const fake = fileURLToPath(new URL('../native/tests/fake-remote-ssh.py', import.meta.url));

async function fixture(t: TestContext, mode: 'direct' | 'gen') {
  const base = await mkdtemp(join(tmpdir(), 'edwin-ssh-grep-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, 'repo'); await mkdir(dir);
  const f = freshFrame(mode), { Ed, EdHost, L, Rope } = f;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  const frame = Ed.makeFrame(null, { backend: { size: () => ({ cols: 120, rows: 24 }), draw() {} } });
  t.after(() => frame.destroy());
  L.set('auto-save-default', false);
  const inputs = new Map<number, Uint8Array[]>();
  let nextInput = 1;
  const load = (name: string) => {
    const { text, filename } = coreSource(name.replace(/^native\//, ''), native);
    vm.runInContext(text, f, { filename });
  };
  f.crypto = { randomUUID };
  f.__n = {
    load,
    sshInputCreate() { const id = nextInput++; inputs.set(id, []); return id; },
    sshInputAppend(id: number, bytes: Uint8Array) { inputs.get(id)!.push(bytes); },
    sshInputDrop(id: number) { inputs.delete(id); },
  };
  f.EdNativeHost = {
    async decodeFile(bytes: Uint8Array, coding?: string) {
      const { text, ...format } = f.EdFileCodec.decode(bytes, coding);
      return { rope: new Rope(text), format };
    },
    async encodeFile(rope: Edwin, format: Edwin) { return [f.EdFileCodec.encode(rope.toString(), format)]; },
    runSsh(dest: string, port: string, command: string, input: number | null, epoch: number,
      receive: (chunk: string) => void, controls: (cancel: () => void, commit: () => void) => void,
      supervised: boolean, raw: boolean, writing: boolean, streamed: boolean) {
      const args = [fake, '-o', 'ControlMaster=auto', '-o', 'BatchMode=yes', '-T', '-o', 'ControlPersist=60', '-S', join(base, `socket-${epoch}`)];
      if (port) args.push('-p', port);
      const chunks = input === null ? [] : inputs.get(input)!;
      const p = spawn('python3', [...args, '--', dest, `${command} ${chunks.reduce((n, c) => n + c.length, 0)}`], {
        cwd: base, env: { ...process.env, EDWIN_FAKE_REMOTE: base },
      });
      p.stdin.on('error', () => {});
      let committed = false, cancelled = false, stderr = '', bytes = 0;
      const stdoutChunks: string[] = [];
      controls(() => { cancelled = true; p.kill(); }, () => { committed = true; p.stdin.end('!'); });
      return new Promise((resolve, reject) => {
        p.stdout.setEncoding(raw ? 'latin1' : 'utf8').on('data', (text: string) => {
          bytes += text.length;
          if (!streamed) stdoutChunks.push(text);
          receive(text);
        });
        p.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
        p.once('error', reject);
        p.once('close', code => resolve({ status: cancelled ? 'cancelled' : 'exited', code, stderr,
          stdoutBytes: bytes, stdoutChunks, sshCommitSent: committed }));
        for (const chunk of chunks) p.stdin.write(chunk);
        if (!supervised && !writing) p.stdin.end();
      });
    },
  };
  load('remote-files');
  const remote = Ed.hooks.remoteFiles;
  const call = (name: string, ...args: Edwin[]) => Ed.callWithEditorIO(L.intern(name), args);
  const uri = (name = '', root = dir) => `/ssh:fake:${join(root, name)}`;
  const calls = async (op: string) => (await readFile(join(base, '.calls'), 'utf8')).split('\n').filter(l => l.startsWith(op + ' '));
  let proof: Edwin, source: Edwin;
  const ctx = { origin: Ed.E.current, check() {}, onCancel() {} };
  L.D('%test-grep-prepare', '', '', async () => {
    assert.ok(proof, 'checked SSH grep did not issue edit authority');
    source = await proof.prepare(ctx);
    return true;
  });
  L.D('%test-grep-unopened-commit', 'TEXT', '', async ([text]: [string]) => {
    await source.commitUnopened(new Rope(text));
    return true;
  });
  const prepare = async (root = dir) => {
    proof = null;
    await remote.grep(uri('', root), 'needle', (hits: Edwin[]) => { proof = hits.find(h => h.name.endsWith('/target.txt'))?.edit ?? proof; }, () => {}, true);
    return () => call('%test-grep-prepare');
  };
  return { base, dir, uri, calls, remote, Ed, L, target: join(dir, 'target.txt'), prepare,
    source: () => source, commit: (text: string) => call('%test-grep-unopened-commit', text) };
}

for (const mode of ['direct', 'gen'] as const) test(`checked SSH grep source and refusals (${mode})`, { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t, mode);
  await writeFile(f.target, '\uFEFFneedle\r\nuntouched\r\n');
  await (await f.prepare())();
  assert.equal(f.source().visitor, null);
  assert.equal(f.source().rope.toString(), 'needle\nuntouched\n');
  assert.ok(!f.Ed.E.buffers.some((b: Edwin) => b.file === f.uri('target.txt')));
  await f.commit('pin\nuntouched\n');
  assert.equal(await readFile(f.target, 'utf8'), '\uFEFFpin\r\nuntouched\r\n');

  await writeFile(f.target, 'needle\n');
  const stale = await f.prepare();
  await writeFile(f.target, 'needle\nexternal\n');
  await assert.rejects(stale, /stale|changed/i);
  assert.equal(await readFile(f.target, 'utf8'), 'needle\nexternal\n');

  const alias = join(f.base, 'alias'); await symlink('repo', alias);
  const aliased = await f.prepare(alias);
  await unlink(alias); await symlink('./repo', alias);
  await assert.rejects(aliased, /stale|changed/i);
  const aliasVisitor = await f.remote.visit(f.uri('target.txt', alias), false);
  await assert.rejects(await f.prepare(), /alias|visit/i);
  f.Ed.closeServerBuffer(aliasVisitor);
  const unresolved = f.Ed.getBufferCreate('unverified SSH alias');
  unresolved.file = f.uri('target.txt', alias);
  await assert.rejects(await f.prepare(), /unverified SSH buffer visit/i);
  f.Ed.closeServerBuffer(unresolved);

  await chmod(f.target, 0o444);
  await assert.rejects(await f.prepare(), /read.only|protected/i);
  await chmod(f.target, 0o644);

  // A real SSH exit 255 after a prepared upload retires every old search receipt
  // on that authority; even identical bytes cannot revive one after reconnect.
  const second = await f.prepare(); await second();
  await writeFile(join(f.base, '.drops'), '1');
  await assert.rejects(() => f.commit('must not write\n'), /disconnect/i);
  const reads = await f.calls('read');
  await assert.rejects(second, /route changed|stale/i);
  assert.deepEqual(await f.calls('read'), reads);
  assert.equal(await readFile(f.target, 'utf8'), 'needle\nexternal\n');
  const writes = await f.calls('write');
  assert.equal(writes.length, 2);

  const unopened = await f.prepare(); await unopened();
  assert.notEqual((await f.calls('read')).at(-1)?.split(' ').at(-1), reads.at(-1)?.split(' ').at(-1));
  const visitor = await f.remote.visit(f.uri('target.txt'), false);
  await assert.rejects(() => f.commit('must not write\n'), /visit|buffer/i);
  await (await f.prepare())();
  assert.equal(f.source().visitor, visitor);
  assert.equal(f.source().commitUnopened, undefined);
  visitor.text += 'unsaved\n';
  await assert.rejects(await f.prepare(), /dirty|modified|unsaved|stale/i);
  assert.deepEqual(await f.calls('write'), writes);
  assert.equal(await readFile(f.target, 'utf8'), 'needle\nexternal\n');
});

for (const mode of ['direct', 'gen'] as const) test(`SSH project edit report uses checked save and refuses an incomplete line (${mode})`,
  { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t, mode), { Ed, L } = f, E = Ed.E;
    const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };
    const search = async (command = 'project-find-regexp-editable') => {
      await keys(`<cmd:${command}>`); await keys(...'needle', 'RET');
    };
    L.set('project-root', f.uri());
    const origin = E.current;
    await writeFile(f.target, '\uFEFFneedle source row\r\nunchanged line\r\n');
    await search();
    const report = E.current;
    assert.match(report.name, /^\*Project Grep\*/);
    await keys('C-c', 'C-p');
    const at = report.text.indexOf('needle source row');
    assert.ok(at >= 0);
    Ed.editText(report, at, 'needle'.length, 'pin');
    await keys('C-c', 'C-c');
    assert.match(E.prompt ?? '', /y or n/i);
    assert.equal(await readFile(f.target, 'utf8'), '\uFEFFneedle source row\r\nunchanged line\r\n');
    await keys('y');
    assert.equal(await readFile(f.target, 'utf8'), '\uFEFFpin source row\r\nunchanged line\r\n');
    assert.equal((await f.calls('write')).length, 1);
    assert.ok(!E.buffers.some((b: Edwin) => b.file === f.uri('target.txt')));

    const second = join(f.dir, 'second.txt');
    await writeFile(f.target, 'needle first\r\nmixed ending\n');
    await writeFile(second, 'needle second\n');
    const a = await f.remote.visit(f.uri('target.txt'), false), b = await f.remote.visit(f.uri('second.txt'), false);
    Ed.setWindowBuffer(origin);
    await search(); await keys('C-c', 'C-p');
    const linked = E.current;
    for (const word of ['first', 'second']) {
      const gap = linked.text.indexOf(`needle ${word}`);
      assert.ok(gap >= 0);
      Ed.editText(linked, gap, 'needle'.length, 'pin');
    }
    await keys('C-c', 'C-c');
    assert.match(E.prompt ?? '', /one undo step/i);
    b.readOnly = true;
    await keys('y');
    assert.match(E.echo ?? '', /read-only/i);
    assert.equal(a.text, 'needle first\r\nmixed ending\n');
    assert.equal(b.text, 'needle second\n');
    b.readOnly = false;
    await keys('C-c', 'C-c');
    assert.match(E.prompt ?? '', /one undo step/i);
    await keys('y');
    assert.equal(a.text, 'pin first\r\nmixed ending\n');
    assert.equal(b.text, 'pin second\n');
    assert.equal(await readFile(f.target, 'utf8'), 'needle first\r\nmixed ending\n');
    assert.equal(await readFile(second, 'utf8'), 'needle second\n');
    Ed.undoStep(b);
    assert.equal(a.text, 'needle first\r\nmixed ending\n');
    assert.equal(b.text, 'needle second\n');
    await unlink(second);

    await writeFile(f.target, 'needle ' + 'x'.repeat(220) + '\n');
    Ed.setWindowBuffer(origin);
    await search();
    assert.equal(E.current, origin);
    assert.match(E.echo ?? '', /no complete checked line/i);
    await search('project-find-regexp');
    assert.ok(Ed.miniCandidates().some((label: string) => label.includes('needle xx')));
    await keys('C-g');
    assert.equal((await f.calls('write')).length, 1);
  });
