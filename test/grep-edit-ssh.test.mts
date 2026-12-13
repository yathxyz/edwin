// Exercise the native SSH adapter and its actual Python helper through a subprocess.
// Only the runSsh FFI and encoder scheduling are replaced in this VM, not the wire protocol.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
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
  let loseConnection = false;
  let stall: (() => void) | undefined;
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
      if (stall) {
        const started = stall; stall = undefined;
        return new Promise(resolve => {
          controls(() => resolve({ status: 'cancelled', stderr: '', stdoutBytes: 0 }), () => assert.fail('authorized a stalled read'));
          started();
        });
      }
      const args = [fake, '-o', 'ControlMaster=auto', '-o', 'BatchMode=yes', '-T', '-o', 'ControlPersist=60', '-S', join(base, `socket-${epoch}`)];
      const peer = loseConnection ? 'noagent' : dest;
      loseConnection = false;
      const chunks = input === null ? [] : inputs.get(input)!;
      const p = spawn('python3', [...args, '--', peer, `${command} ${chunks.reduce((n, c) => n + c.length, 0)}`], {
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
  let cleanup: (() => void) | undefined;
  const ctx = { origin: Ed.E.current, check() {}, onCancel() {} };
  L.D('%test-grep-prepare', '', '', async () => {
    assert.ok(proof, 'checked SSH grep did not issue edit authority');
    source = await proof.prepare(ctx);
    return true;
  });
  L.D('%test-grep-unopened-visit', '', '', async () => {
    try { return (await source.visit((retire: () => void) => { cleanup = retire; })).visitor; }
    catch (e) { cleanup?.(); throw e; }
  });
  const prepare = async (root = dir) => {
    proof = null;
    await remote.grep(uri('', root), 'needle', (hits: Edwin[]) => { proof = hits.find(h => h.name.endsWith('/target.txt'))?.edit ?? proof; }, () => {}, true);
    return () => call('%test-grep-prepare');
  };
  return { base, dir, uri, calls, remote, Ed, L, target: join(dir, 'target.txt'), prepare,
    disconnectNext: () => { loseConnection = true; }, stallNext: (started: () => void) => { stall = started; },
    source: () => source, visit: () => call('%test-grep-unopened-visit') };
}

for (const mode of ['direct', 'gen'] as const) {
  const options = { skip: process.platform === 'win32' };
  test(`checked SSH grep visits pin the searched route (${mode})`, options, async t => {
    const f = await fixture(t, mode), E = f.Ed.E;
    await writeFile(f.target, '\uFEFFneedle\r\nuntouched\r\n');
    await (await f.prepare())();
    assert.equal(f.source().visitor, null);
    assert.equal(f.source().rope.toString(), 'needle\nuntouched\n');
    assert.ok(!E.buffers.some((b: Edwin) => b.file === f.uri('target.txt')));

    await writeFile(f.target, 'needle\n');
    const stale = await f.prepare();
    await writeFile(f.target, 'needle\nexternal\n');
    await assert.rejects(stale, /stale|changed/i);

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

    const second = await f.prepare(); await second();
    const reads = await f.calls('read');
    f.disconnectNext();
    await assert.rejects(f.visit, /disconnect/i);
    await assert.rejects(second, /route changed|stale/i);
    assert.deepEqual(await f.calls('read'), reads);
    assert.ok(!E.buffers.some((b: Edwin) => b.file === f.uri('target.txt')));

    await (await f.prepare())();
    assert.notEqual((await f.calls('read')).at(-1)?.split(' ').at(-1), reads.at(-1)?.split(' ').at(-1));
    const visitor = await f.remote.visit(f.uri('target.txt'), false);
    await assert.rejects(f.visit, /visit|buffer/i);
    assert.ok(f.Ed.bufferLive(visitor));
    await (await f.prepare())();
    assert.equal(f.source().visitor, visitor);
    assert.equal(f.source().visit, undefined);
    visitor.text += 'unsaved\n';
    await assert.rejects(await f.prepare(), /dirty|modified|unsaved|stale/i);
    assert.deepEqual(await f.calls('write'), []);
    assert.equal(await readFile(f.target, 'utf8'), 'needle\nexternal\n');
  });

  async function report(t: TestContext, sources: Record<string, string>) {
    const f = await fixture(t, mode), { Ed, L } = f, E = Ed.E;
    const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };
    const search = async (command = 'project-find-regexp-editable') => {
      await keys(`<cmd:${command}>`); await keys(...'needle', 'RET');
    };
    L.set('project-root', f.uri());
    const origin = E.current;
    for (const [file, text] of Object.entries(sources)) await writeFile(join(f.dir, file), text);
    await search();
    const results = E.current;
    assert.match(results.name, /^\*Project Grep\*/);
    await keys('C-c', 'C-p');
    const edit = (...rows: string[]) => {
      for (const row of rows) {
        const at = results.text.indexOf(`needle ${row}`);
        assert.ok(at >= 0, `missing checked row: ${row}`);
        Ed.editText(results, at, 'needle'.length, 'pin');
      }
    };
    const windows = Ed.windowList().slice();
    const visitors = () => Array.from<Edwin>(E.buffers).filter(b => b.file?.startsWith(f.uri()));
    const get = (file: string) => visitors().find((b: Edwin) => b.file === f.uri(file));
    const assertPrivate = () => {
      assert.equal(E.current, results);
      assert.deepEqual(Ed.windowList(), windows);
      assert.ok(!windows.some((w: Edwin) => visitors().includes(w.buffer)));
    };
    const assertNoWrites = async (overrides = {}) => {
      assert.deepEqual(await f.calls('write'), []);
      assert.deepEqual(await f.calls('auto-save'), []);
      for (const [file, text] of Object.entries({ ...sources, ...overrides }))
        assert.equal(await readFile(join(f.dir, file), 'utf8'), text);
    };
    return { ...f, E, keys, search, origin, edit, visitors, get, assertPrivate, assertNoWrites };
  }

  test(`unseen SSH single-file edit visits without displaying and saves normally later (${mode})`, options, async t => {
    const f = await report(t, { 'target.txt': '\uFEFFneedle source row\r\nunchanged line\r\n' });
    const visited = f.Ed.hooks.visited;
    const opened: Edwin[] = [];
    f.Ed.hooks.visited = (b: Edwin, file: string, created: boolean) => {
      visited?.(b, file, created);
      if (file === f.uri('target.txt') && created) opened.push(b);
    };
    f.edit('source row');
    await f.keys('C-c', 'C-c');
    assert.match(f.E.prompt ?? '', /y or n/i);
    assert.deepEqual(opened, []);
    assert.equal(f.visitors().length, 0);
    await f.assertNoWrites();
    await f.keys('y');
    f.assertPrivate();
    assert.match(f.E.echo ?? '', /1 buffer.*sav/i);
    const b = f.get('target.txt');
    assert.deepEqual(opened, [b]);
    assert.equal(b.text, 'pin source row\nunchanged line\n');
    assert.equal(b.modified, true);
    await f.assertNoWrites();
    f.Ed.undoStep(b);
    assert.equal(b.text, 'needle source row\nunchanged line\n');
    f.Ed.redoStep(b);
    f.Ed.setWindowBuffer(b);
    await f.keys('<cmd:save-buffer>');
    assert.equal(b.modified, false);
    assert.equal(await readFile(f.target, 'utf8'), '\uFEFFpin source row\r\nunchanged line\r\n');
    assert.equal((await f.calls('write')).length, 1);
  });

  test(`two unseen SSH files are one undo step (${mode})`, options, async t => {
    const f = await report(t, { 'target.txt': 'needle first\r\nmixed ending\n', 'second.txt': 'needle second\n' });
    f.edit('first', 'second');
    await f.keys('C-c', 'C-c');
    assert.match(f.E.prompt ?? '', /one undo step/i);
    assert.equal(f.visitors().length, 0);
    await f.keys('y');
    f.assertPrivate();
    assert.match(f.E.echo ?? '', /2 buffers.*sav/i);
    const a = f.get('target.txt'), b = f.get('second.txt');
    assert.equal(a.text, 'pin first\r\nmixed ending\n');
    assert.equal(b.text, 'pin second\n');
    await f.assertNoWrites();
    f.Ed.undoStep(b);
    assert.equal(a.text, 'needle first\r\nmixed ending\n');
    assert.equal(b.text, 'needle second\n');
  });

  for (const fail of ['stale disk', 'changed by hook'] as const) {
    test(`failed second SSH visit (${fail}) is atomic (${mode})`, options, async t => {
      const f = await report(t, { 'target.txt': 'needle first\n', 'second.txt': 'needle second\n' });
      f.edit('first', 'second');
      await f.keys('C-c', 'C-c');
      assert.match(f.E.prompt ?? '', /one undo step/i);
      assert.equal(f.visitors().length, 0);
      const visited = f.Ed.hooks.visited;
      const opened: Edwin[] = [];
      const unrelated = f.Ed.getBufferCreate('Kept during grep editing');
      unrelated.text = 'independent buffer\n';
      const originalVersion = unrelated.ver;
      const external: Record<string, string> = {};
      f.Ed.hooks.visited = (b: Edwin, path: string, created: boolean) => {
        visited?.(b, path, created);
        if (!created || !path.startsWith(f.uri())) return;
        opened.push(b);
        if (opened.length === 2 && fail === 'changed by hook') {
          // A normal visit observer may handle its own errors. It cannot
          // make the refused text mutations publish by swallowing them.
          try { unrelated.text += 'hook edit\n'; } catch (e) { f.Ed.message(f.Ed.errorText(e)); }
          try { b.text += 'hook edit\n'; } catch (e) { f.Ed.message(f.Ed.errorText(e)); }
        }
        if (opened.length === 1 && fail === 'stale disk') {
          const other = path === f.uri('target.txt') ? 'second.txt' : 'target.txt';
          writeFileSync(join(f.dir, other), external[other] = 'external disk edit\n');
        }
      };
      await f.keys('y');
      f.assertPrivate();
      assert.match(f.E.echo ?? '', fail === 'changed by hook' ? /visit.*hook|hook.*edit/i : /stale|changed/i);
      assert.ok(!f.Ed.bufferLive(opened[0]), 'the first, private clean visit should retire');
      if (fail === 'changed by hook') {
        assert.equal(opened.length, 2);
        assert.ok(!f.Ed.bufferLive(opened[1]), 'the refused clean visit should retire');
        assert.match(opened[1].text, /^needle (first|second)\n$/);
        assert.equal(unrelated.text, 'independent buffer\n');
        assert.equal(unrelated.ver, originalVersion);
      } else {
        assert.equal(opened.length, 1);
      }
      assert.equal(f.visitors().length, 0);
      await f.assertNoWrites(external);
    });
  }

  for (const independentEdit of [false, true]) {
    const outcome = independentEdit ? 'preserves an independently edited visitor' : 'retires the private first visitor';
    test(`quitting during the second SSH visit ${outcome} (${mode})`, { ...options, timeout: 8000 }, async t => {
      const f = await report(t, { 'target.txt': 'needle first\n', 'second.txt': 'needle second\n' });
      f.edit('first', 'second');
      await f.keys('C-c', 'C-c');
      assert.match(f.E.prompt ?? '', /one undo step/i);
      const { promise: stalled, resolve } = Promise.withResolvers<void>();
      const visited = f.Ed.hooks.visited;
      let first: Edwin;
      f.Ed.hooks.visited = (b: Edwin, file: string, created: boolean) => {
        visited?.(b, file, created);
        if (first || !created || !file.startsWith(f.uri())) return;
        first = b;
        f.stallNext(resolve);
      };
      f.Ed.feedKey('y', true);
      await stalled;
      assert.deepEqual(f.visitors(), [first]);
      assert.match(first.text, /^needle (first|second)\n$/);
      if (independentEdit) f.Ed.editText(first, first.text.length, 0, 'independent edit\n');
      await f.keys('C-g');
      f.assertPrivate();
      assert.equal(f.Ed.bufferLive(first), independentEdit);
      assert.deepEqual(f.visitors(), independentEdit ? [first] : []);
      if (independentEdit) assert.match(first.text, /^needle (first|second)\nindependent edit\n$/);
      await f.assertNoWrites();
    });
  }

  test(`cancelled and unchanged SSH reports never visit or write (${mode})`, options, async t => {
    const f = await report(t, { 'target.txt': 'needle original\n' });
    await f.keys('C-c', 'C-c');
    assert.doesNotMatch(f.E.prompt ?? '', /y or n/i);
    assert.equal(f.visitors().length, 0);
    await f.assertNoWrites();

    f.Ed.setWindowBuffer(f.origin);
    await f.search();
    await f.keys('C-c', 'C-p');
    const rebuilt = f.E.current, at = rebuilt.text.indexOf('needle original');
    assert.ok(at >= 0);
    f.Ed.editText(rebuilt, at, 'needle'.length, 'pin');
    await f.keys('C-c', 'C-c');
    assert.match(f.E.prompt ?? '', /y or n/i);
    assert.equal(f.visitors().length, 0);
    await f.keys('n');
    assert.equal(f.E.current, rebuilt);
    assert.equal(f.visitors().length, 0);
    await f.assertNoWrites();

    await writeFile(f.target, 'needle ' + 'x'.repeat(220) + '\n');
    f.Ed.setWindowBuffer(f.origin);
    await f.search();
    assert.equal(f.E.current, f.origin);
    assert.match(f.E.echo ?? '', /no complete checked line/i);
    await f.search('project-find-regexp');
    assert.ok(f.Ed.miniCandidates().some((label: string) => label.includes('needle xx')));
    await f.keys('C-g');
  });
}
