import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkedLocalFiles, type CheckedProjectFile } from './checked-local-files.mts';
import { freshFrame } from './frame-runtime.mts';

type TestBuffer = { file: string | null; text: string; ver: number; modified: boolean };

async function fixture(t: TestContext, mode: 'direct' | 'gen') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'edwin-local-grep-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { Ed, EdHost, EdFileCodec, L, Rope } = freshFrame(mode);
  const backing = checkedLocalFiles(root, EdFileCodec);
  const rootIdentity = String(statSync(root, { bigint: true }).ino);
  const version = (f: EdDiskFileRevision) => `${f.identity}:${f.stamp}:${f.permissions}`;
  const files = {
    ...backing,
    async readForVisit(file: string, _register: unknown, coding?: EdFileCoding, _known?: unknown, guard?: CheckedProjectFile) {
      const found = backing.readWithRevision(file, coding);
      if (!('text' in found)) return found;
      const { diskRevision, text, revision: _revision, ...format } = found;
      const revision = version(diskRevision);
      if (guard && (guard.root !== root || guard.rootIdentity !== String(statSync(root, { bigint: true }).ino) ||
          revision !== guard.revision || realpathSync(file) !== file)) throw new Error('Search source changed');
      return { rope: new Rope(text), format, revision, diskRevision, diskStamp: diskRevision.stamp };
    },
  };
  EdHost.files = files;
  Ed.boot({ host: EdHost }); await Ed.whenIdle();
  L.evalText('(global-auto-revert-mode 0)');
  const origin = Ed.E.current;
  const cleanups = new Set<() => void>();
  let cancelled = false;
  const ctx = {
    origin,
    check() { if (cancelled) throw new Error('test command cancelled'); },
    onCancel(cleanup: () => void) { cleanups.add(cleanup); },
  };
  const cancel = () => {
    cancelled = true;
    for (const cleanup of cleanups) cleanup();
  };
  const search = (name: string) => {
    const file = join(root, name);
    writeFileSync(file, 'old needle\r\nuntouched\n');
    const revision = files.diskState(file) as EdDiskFileRevision;
    return { file, files, guard: { revision: version(revision), root, rootIdentity }, revision };
  };
  const proof = search('report.txt');
  const prepare = (proofs: (typeof proof)[], done = () => {}) =>
    Ed.prepareGrepPublication(ctx.origin, proofs.map(input => ({
      file: input.file, proof: { prepare: (scope: typeof ctx) => Ed.prepareLocalGrepSource(input, scope) },
      lines: [{ n: 1, text: 'old needle', replacement: 'new needle', eol: '\r\n', raw: true }],
    })), ctx, done);
  return { Ed, L, files, file: proof.file, proof, ctx, search, prepare, cancel };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`grep refuses a local source changed during confirmation (${mode})`, async t => {
    const { Ed, file, proof, prepare } = await fixture(t, mode);
    const action = await prepare([proof], () => assert.fail('stale plan was published'));
    assert.match(action.question, /leaving disk unchanged/i);
    const before = [...Ed.E.buffers];
    writeFileSync(file, 'different needle\r\nuntouched\n');
    await assert.rejects(async () => action.commit(), /changed|stale/i);
    assert.equal(readFileSync(file, 'utf8'), 'different needle\r\nuntouched\n');
    assert.deepEqual([...Ed.E.buffers], before);
  });

  test(`grep refuses a different-spelling visitor of the searched file (${mode})`, async t => {
    const { Ed, file, proof, ctx } = await fixture(t, mode);
    const alias = `${file}.alias`;
    symlinkSync(file, alias);
    const visitor = await Ed.openLocalFile(alias, false);
    assert.equal(visitor.file, alias);
    await assert.rejects(async () => Ed.prepareLocalGrepSource(proof, ctx), /alias|visit/i);
    assert.equal(visitor.text, 'old needle\r\nuntouched\n');
    assert.equal(readFileSync(file, 'utf8'), visitor.text);
  });

  test(`grep only visits after confirmation, and ordinary save writes the edited buffer (${mode})`, async t => {
    const { Ed, L, files, file, proof, ctx, search, prepare } = await fixture(t, mode);
    const other = search('second.txt');
    const initial = [...Ed.E.buffers];
    const write = t.mock.method(files, 'writeChecked');
    let published = 0;
    const visited = Ed.hooks.visited;
    const visits: string[] = [];
    Ed.hooks.visited = (b: TestBuffer, path: string, fresh: boolean, display?: boolean) => {
      visited?.(b, path, fresh, display);
      if (fresh && (path === file || path === other.file)) visits.push(path);
    };
    const action = await prepare([proof, other], () => { published++; });
    assert.deepEqual([...Ed.E.buffers], initial, 'preflight must not visit either file');
    assert.deepEqual(visits, []);
    await action.commit();
    assert.equal(published, 1);
    assert.deepEqual(visits.sort(), [file, other.file].sort());
    assert.equal(Ed.E.current, ctx.origin);
    assert.equal(Ed.E.sel.buffer, ctx.origin);
    assert.equal(write.mock.callCount(), 0);
    for (const path of [file, other.file]) {
      const b = Ed.findLocalFile(path, true);
      assert.equal(b.text, 'new needle\r\nuntouched\n');
      assert.equal(b.modified, true);
      assert.equal(readFileSync(path, 'utf8'), 'old needle\r\nuntouched\n');
    }
    const b = Ed.findLocalFile(file, true);
    Ed.setWindowBuffer(b);
    await L.call('save-buffer', []);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(b.modified, false);
    assert.equal(readFileSync(file, 'utf8'), 'new needle\r\nuntouched\n');
    assert.equal(readFileSync(other.file, 'utf8'), 'old needle\r\nuntouched\n');
  });

  test(`grep blocks a visit-hook write and retires both private visits (${mode})`, async t => {
    const { Ed, file, proof, search, prepare } = await fixture(t, mode);
    const other = search('second.txt');
    const action = await prepare([proof, other], () => assert.fail('hook-mutated plan was published'));
    const baseline = Ed.hooks.documentBaselineChanged, edited = Ed.hooks.edited;
    const attempted: { buffer: TestBuffer; ver: number }[] = [];
    const changes: TestBuffer[] = [];
    Ed.hooks.edited = (b: TestBuffer, entry: unknown, batch?: unknown) => {
      edited?.(b, entry, batch);
      if (entry || batch) changes.push(b);
    };
    Ed.hooks.documentBaselineChanged = (b: TestBuffer) => {
      baseline?.(b);
      if (b.file !== other.file || attempted.length) return;
      attempted.push({ buffer: b, ver: b.ver });
      Ed.insertText(b, 'from visit hook: ');
    };
    await assert.rejects(async () => action.commit(), /second\.txt:.*(change|visit)/i);
    assert.equal(Ed.findLocalFile(file, true), null, 'the first, unchanged private visit must retire');
    assert.equal(Ed.findLocalFile(other.file, true), null, 'the refused write did not adopt the second visit');
    assert.ok(attempted[0]);
    const [{ buffer, ver }] = attempted;
    assert.equal(buffer.text, 'old needle\r\nuntouched\n');
    assert.equal(buffer.ver, ver);
    assert.equal(buffer.modified, false);
    assert.deepEqual(changes, []);
    assert.equal(readFileSync(file, 'utf8'), 'old needle\r\nuntouched\n');
    assert.equal(readFileSync(other.file, 'utf8'), 'old needle\r\nuntouched\n');
  });

  test(`grep refuses even a caught visit-hook write to a different file without touching its undo (${mode})`, async t => {
    const { Ed, file, proof, ctx, search, prepare } = await fixture(t, mode);
    const other = await Ed.openLocalFile(search('already-open.txt').file, false);
    Ed.setWindowBuffer(other);
    for (const key of Ed.kbd('i x ESC').split(' ')) Ed.feedKey(key);
    await Ed.whenIdle();
    assert.equal(other.text, 'xold needle\r\nuntouched\n');
    Ed.setWindowBuffer(ctx.origin);
    const action = await prepare([proof], () => assert.fail('hook-mutated plan was published'));
    const visited = Ed.hooks.visited, ver = other.ver;
    let caught = false;
    Ed.hooks.visited = (b: TestBuffer, path: string, fresh: boolean, display?: boolean) => {
      visited?.(b, path, fresh, display);
      if (fresh && path === file) try { Ed.insertText(other, 'hook write'); } catch { caught = true; }
    };
    await assert.rejects(async () => action.commit(), /report\.txt:.*(change|visit)/i);
    assert.equal(caught, true);
    assert.equal(Ed.findLocalFile(file, true), null);
    assert.equal(other.text, 'xold needle\r\nuntouched\n');
    assert.equal(other.ver, ver);
    Ed.undoStep(other);
    assert.equal(other.text, 'old needle\r\nuntouched\n');
    assert.equal(readFileSync(other.file, 'utf8'), other.text);
  });

  test(`grep preserves an independent edit during the next checked read (${mode})`, async t => {
    const { Ed, files, file, proof, search, prepare } = await fixture(t, mode);
    const other = search('second.txt');
    const action = await prepare([proof, other], () => assert.fail('changed participant was published'));
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const read = files.readForVisit;
    t.mock.method(files, 'readForVisit', async (...args: Parameters<typeof read>) => {
      if (args[0] === other.file) { started.resolve(); await finish.promise; }
      return read(...args);
    });
    const committing = action.commit();
    await Promise.race([started.promise, committing.then(() => assert.fail('the second checked read was skipped'))]);
    const b = Ed.findLocalFile(file, true);
    try { Ed.insertText(b, 'user edit: '); } finally { finish.resolve(); }
    await assert.rejects(committing, /report\.txt:.*(change|visit)/i);
    assert.equal(Ed.findLocalFile(file, true), b);
    assert.equal(b.text, 'user edit: old needle\r\nuntouched\n');
    assert.equal(b.modified, true);
    assert.equal(Ed.findLocalFile(other.file, true), null);
    assert.equal(readFileSync(file, 'utf8'), 'old needle\r\nuntouched\n');
  });

  for (const timing of ['visit notification', 'next checked read'] as const) {
    test(`grep retires its own visits on cancellation during the ${timing} (${mode})`, async t => {
      const { Ed, files, file, proof, search, prepare, cancel } = await fixture(t, mode);
      const other = search('second.txt');
      const before = [...Ed.E.buffers];
      const action = await prepare([proof, other], () => assert.fail('cancelled plan was published'));
      const waiting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      if (timing === 'visit notification') {
        const visited = Ed.hooks.visited;
        Ed.hooks.visited = (b: TestBuffer, path: string, fresh: boolean, display?: boolean) => {
          visited?.(b, path, fresh, display);
          if (fresh && path === other.file) cancel();
        };
      } else {
        const read = files.readForVisit;
        t.mock.method(files, 'readForVisit', async (...args: Parameters<typeof read>) => {
          if (args[0] === other.file) { waiting.resolve(); await finish.promise; }
          return read(...args);
        });
      }
      const committing = action.commit();
      if (timing === 'next checked read') {
        await Promise.race([waiting.promise, committing.then(() => assert.fail('the second checked read was skipped'))]);
        try { cancel(); } finally { finish.resolve(); }
      }
      await assert.rejects(committing, /test command cancelled/i);
      assert.deepEqual([...Ed.E.buffers], before);
      assert.equal(readFileSync(file, 'utf8'), 'old needle\r\nuntouched\n');
      assert.equal(readFileSync(other.file, 'utf8'), 'old needle\r\nuntouched\n');
    });
  }

  test(`grep does not retire an unchanged visit adopted by a plain file visit (${mode})`, async t => {
    const { Ed, file, proof, search, prepare } = await fixture(t, mode);
    const other = search('second.txt');
    const action = await prepare([proof, other], () => assert.fail('hook-mutated plan was published'));
    const adoption: { buffer?: TestBuffer } = {};
    const visited = Ed.hooks.visited;
    Ed.hooks.visited = (b: TestBuffer, path: string, fresh: boolean, display?: boolean) => {
      visited?.(b, path, fresh, display);
      if (!fresh || path !== other.file) return;
      adoption.buffer = Ed.openLocalFile(file, false);
      b.file = `${path}.rebound`;
    };
    await assert.rejects(async () => action.commit(), /second\.txt:.*(change|visit)/i);
    const { buffer } = adoption;
    assert.ok(buffer);
    assert.equal(Ed.findLocalFile(file, true), buffer);
    assert.equal(buffer.text, 'old needle\r\nuntouched\n');
    assert.equal(readFileSync(file, 'utf8'), 'old needle\r\nuntouched\n');
  });

  test(`grep does not take over a visitor created during its confirmation (${mode})`, async t => {
    const { Ed, file, proof, prepare } = await fixture(t, mode);
    const action = await prepare([proof], () => assert.fail('unrelated visitor was adopted'));
    const visitor = await Ed.openLocalFile(file, false);
    await assert.rejects(async () => action.commit(), /report\.txt:.*(change|visit)/i);
    assert.equal(Ed.findLocalFile(file, true), visitor);
    assert.equal(visitor.text, 'old needle\r\nuntouched\n');
    assert.equal(visitor.modified, false);
  });

  test(`grep does not adopt a new incarnation of an opened source (${mode})`, async t => {
    const { Ed, file, proof, ctx } = await fixture(t, mode);
    const old = await Ed.openLocalFile(file, false);
    const version = old.ver;
    const input = { ...proof, visitor: { buffer: old, version } };
    const source = await Ed.prepareLocalGrepSource(input, ctx);
    assert.equal(source.visitor, old);
    Ed.closeServerBuffer(old);
    const replacement = await Ed.openLocalFile(file, false);
    assert.notEqual(replacement, old);
    assert.equal(replacement.ver, version);
    await assert.rejects(async () => source.recheck(), /changed|visit/i);
    assert.equal(replacement.text, 'old needle\r\nuntouched\n');
  });
}
