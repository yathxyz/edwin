import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkedLocalFiles, type CheckedProjectFile } from './checked-local-files.mts';
import { freshFrame } from './frame-runtime.mts';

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
  const ctx = { origin, check() {}, onCancel() {} };
  const file = join(root, 'report.txt');
  writeFileSync(file, 'old needle\r\nuntouched\n');
  const revision = files.diskState(file) as EdDiskFileRevision;
  const proof = { file, files, guard: { revision: version(revision), root, rootIdentity }, revision };
  return { Ed, files, file, proof, ctx, Rope };
}

for (const mode of ['direct', 'gen'] as const) {
  test(`grep refuses a local source changed during confirmation (${mode})`, async t => {
    const { Ed, file, proof, ctx } = await fixture(t, mode);
    const action = await Ed.prepareGrepPublication(ctx.origin, [{
      file, proof: { prepare: (scope: typeof ctx) => Ed.prepareLocalGrepSource(proof, scope) },
      lines: [{ n: 1, text: 'old needle', replacement: 'new needle', eol: '\r\n', raw: true }],
    }], ctx, () => assert.fail('stale plan was published'));
    assert.match(action.question, /Save 1 edited grep line/);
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

  test(`grep's unopened checked write failure does not leak a visit (${mode})`, async t => {
    const { Ed, files, file, proof, ctx, Rope } = await fixture(t, mode);
    let writes = 0;
    files.writeChecked = (_file, _text, _format, expected, _override, strict) => {
      writes++;
      assert.deepEqual(expected, proof.revision);
      assert.equal(strict, true, 'the checked writer must reject unsafe aliases at publication');
      throw new Error('write refused by backend');
    };
    const source = await Ed.prepareLocalGrepSource(proof, ctx);
    const before = [...Ed.E.buffers];
    await assert.rejects(async () => source.commitUnopened(new Rope('new needle\r\nuntouched\n')), /write refused by backend/);
    assert.equal(writes, 1);
    assert.equal(readFileSync(file, 'utf8'), 'old needle\r\nuntouched\n');
    assert.deepEqual([...Ed.E.buffers], before);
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
