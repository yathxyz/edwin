import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BIG, diskState, readText, saveAtomic } from '../server/files.mts';
import { header, jidPath, randomId } from '../server/journal.mts';
import { checkedLocalFiles } from './checked-local-files.mts';
import { EditClient, makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import { createHost, loadEdwin, type Edwin } from './headless.mts';

const checked = { skip: process.platform !== 'linux' };
function fixture(t: TestContext) {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  return dir;
}

test('recover the checked save destination of an uncreated file', checked, async t => {
  const dir = makeDir();
  const ids = ['untouched/new', 'different-parent/new', 'occupied/new', 'unreadable/new'];
  let daemon = await startEdwind(dir);
  let c: EditClient;
  t.after(async () => { c?.close(); await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); });
  async function attach() {
    c = new EditClient(dir.cfg.socket, { kind: 'frame' });
    await c.connect();
    assert.equal((await c.hello({ caps: { guardedEdit: true } })).caps.guardedEdit, true);
  }
  await attach();
  for (const id of ids) {
    const opened = await c!.open(id, { create: true });
    assert.equal(opened.text, '');
    c!.send({ t: 'guarded-edit', rid: '1', buf: id, incarnation: opened.meta!.incarnation, base: 0,
      ops: [[0, '', 'unsaved text']], undo: { g: 'guarded-1' } });
    assert.equal((await c!.next(m => m.rid === '1')).value?.ver, 1);
  }
  c!.close(); await stopEdwind(daemon);
  const file = (id: string) => path.join(dir.dirs.notes, id);
  fs.renameSync(file('different-parent'), file('old-parent'));
  fs.mkdirSync(file('different-parent'));
  fs.writeFileSync(file(ids[2]), 'other writer\n');
  fs.mkdirSync(file(ids[3])); // a read refusal is not ENOENT
  daemon = await startEdwind(dir);
  await attach();
  for (const id of ids.slice(1)) {
    const opened = await c!.open(id);
    assert.equal(opened.text, 'unsaved text');
    assert.equal(opened.meta!.diskChanged, 'conflict');
    assert.equal((await c!.request({ t: 'save', buf: id })).code, 'refused_path');
  }
  assert.equal(fs.existsSync(file(ids[1])), false);
  assert.equal(fs.readFileSync(file(ids[2]), 'utf8'), 'other writer\n');
  assert.ok(fs.statSync(file(ids[3])).isDirectory());
  const opened = await c!.open(ids[0]);
  assert.equal(opened.text, 'unsaved text');
  assert.equal(opened.meta!.diskChanged, null);
  assert.equal((await c!.request({ t: 'save', buf: ids[0] })).value?.saved, true);
  assert.equal(fs.readFileSync(file(ids[0]), 'utf8'), 'unsaved text\n');
});

test('dirty local and daemon owners in a projected save', checked, async t => {
  const dir = makeDir(), daemon = await startEdwind(dir);
  const peer = new EditClient(dir.cfg.socket, { kind: 'frame' });
  const Ed = loadEdwin(createHost({ workers: false }), { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
  const globals = globalThis as unknown as { L: Edwin }; // The headless image installs the Scheme runtime.
  const { L } = globals;
  t.after(async () => { Ed.sync.shutdown(); peer.close(); await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await peer.connect(); await peer.hello();
  await Ed.bootServed({ transport: transport(dir.cfg.socket) }); await Ed.whenIdle();
  Ed.host.files = checkedLocalFiles(dir.root, globalThis.EdFileCodec);
  L.evalText('(global-auto-revert-mode 0)');

  for (const [name, selected, interleave, sameHost] of [
    ['shared prepare', 'shared', false, true], ['shared commit', 'shared', true, true],
    ['local prepare', 'local', false, true], ['local commit', 'local', true, true],
    ['separate hosts with identical path', 'shared', false, false],
  ] as const) await t.test(name, async t => {
    // Outside notesDir so an ordinary peer edit is not itself an autosave request.
    const file = path.join(dir.dirs.home, name + '.txt'), id = '~/' + path.basename(file);
    fs.writeFileSync(file, 'original\n');
    Ed.hooks.localDaemonFiles = sameHost;
    await peer.open(id);
    const makeSharedDirty = async () => {
      assert.equal((await peer.edit(id, 0, [[0, '', 'shared ']])).t, 'ack');
    };
    if (selected === 'shared' || !interleave) await makeSharedDirty();
    const shared = await Ed.sync.open(id);
    // A symlink *visitor* is a competing writer for the daemon's single-link regular file.
    const localName = sameHost ? file + '.alias' : file;
    if (sameHost) fs.symlinkSync(file, localName);
    const local = await Ed.openLocalFile(localName, false);
    const makeLocalDirty = () => Ed.insertText(local, 'local ');
    if (selected === 'local' || !interleave) makeLocalDirty();
    const source = selected === 'shared' ? shared : local;
    const list = L.call('compose-excerpts', [name, L.list([source, 1, 4])]);
    Ed.setWindowBuffer(list); L.evalText('(excerpt-list-mode) (evil-emacs-state)');
    let prompted = false;
    t.mock.method(Ed, 'readChar', async () => {
      prompted = true;
      if (interleave && selected === 'shared') makeLocalDirty();
      if (interleave && selected === 'local') Ed.insertText(shared, 'shared ');
      return L.evalText('#\\y');
    });
    Ed.feedKey('<cmd:save-buffer>'); await Ed.whenIdle();
    assert.equal(fs.readFileSync(file, 'utf8'), sameHost ? 'original\n' : 'shared original\n', Ed.E.echo);
    assert.equal(prompted, interleave || !sameHost, 'a known ambiguous owner must not get an approval prompt');
    if (sameHost) {
      assert.match(Ed.E.echo, /ambiguous writers/i);
      assert.ok(local.modified && shared.modified);
    } else assert.equal(shared.modified, false);
  });

  await t.test('local fence rechecks competing writers after a permission prompt', async t => {
    Ed.hooks.localDaemonFiles = true;
    const file = path.join(dir.dirs.home, 'local-fence.md'), text = '```text\nbody\n```\n';
    fs.writeFileSync(file, text);
    const shared = await Ed.sync.open('~/local-fence.md'), local = await Ed.openLocalFile(file, true);
    local.pt = text.indexOf('body'); Ed.insertText(local, 'local ');
    Ed.feedKey('<cmd:markdown-edit-code-body>'); await Ed.whenIdle();
    assert.equal(Ed.E.current.excerpt?.source, local);
    fs.chmodSync(file, 0o444);
    t.mock.method(Ed, 'readChar', async () => {
      Ed.insertText(shared, 'shared ');
      return L.evalText('#\\y');
    });
    Ed.feedKey('<cmd:save-buffer>'); await Ed.whenIdle();
    assert.equal(fs.readFileSync(file, 'utf8'), text, Ed.E.echo);
    assert.match(Ed.E.echo, /ambiguous writers/i);
    assert.ok(local.modified && shared.modified);
  });
});

test('a checked save verifies its own previous output beyond the visit limit', checked, t => {
  const dir = fixture(t), file = path.join(dir.root, 'grown');
  fs.writeFileSync(file, 'small\n');
  const { disk } = readText(file);
  const previous = saveAtomic(file, 'x'.repeat(BIG), disk.format, disk, () => {});
  assert.equal(previous.bytes, BIG + 1);
  assert.throws(() => readText(file), /read limit/);
  const before = { ...disk, revision: previous.revision, trailing: previous.trailing };
  const wrongHash = { ...before, revision: { ...previous.revision!, content: '0'.repeat(64) } };
  assert.throws(() => saveAtomic(file, 'unverified', disk.format, wrongHash, () => {}), /disk contents kept/);
  assert.equal(fs.statSync(file).size, previous.bytes);
  saveAtomic(file, 'verified', disk.format, before, () => {});
  assert.equal(fs.readFileSync(file, 'utf8'), 'verified\n');
});

test('a recovered guarded source can save over its verified oversized output', checked, async t => {
  const dir = makeDir(), id = 'grown.txt', jid = randomId(), file = path.join(dir.dirs.notes, id);
  fs.writeFileSync(file, 'original\n');
  const { disk } = readText(file), saved = 'x'.repeat(BIG), next = 'smaller';
  const previous = saveAtomic(file, saved, disk.format, disk, () => {});
  // The checkpoint after a guarded deletion: a small live snapshot and the larger last explicit save.
  const fileState = { disk: { ...disk, revision: previous.revision, identity: diskState(previous.stat), trailing: previous.trailing } };
  const hdr = header({ jid, id, name: id, file, fileState, mode: 'text-mode', baseVer: 2, baseText: next, stamp: { at: 1, by: null } });
  fs.mkdirSync(path.join(dir.dirs.state, 'buffers'));
  fs.writeFileSync(jidPath(dir.dirs.state, jid, '.snap'), next);
  fs.writeFileSync(jidPath(dir.dirs.state, jid, '.saved'), saved);
  fs.writeFileSync(jidPath(dir.dirs.state, jid, '.jsonl'), JSON.stringify({ ...hdr, lastGuardedSaveVersion: 2 }) + '\n');
  const daemon = await startEdwind(dir), client = new EditClient(dir.cfg.socket);
  t.after(async () => { client.close(); await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await client.connect(); await client.hello();
  const opened = await client.open(id);
  assert.equal(opened.text, next);
  assert.equal(opened.meta!.diskChanged, null);
  assert.equal((await client.request({ t: 'save', buf: id })).value?.saved, true);
  assert.equal(fs.readFileSync(file, 'utf8'), next + '\n');
});

test('checked publication of an existing name does not follow a substituted symlink', checked, t => {
  const dir = fixture(t), file = path.join(dir.root, 'source'), referent = path.join(dir.root, 'referent');
  fs.writeFileSync(file, 'initial\n'); fs.writeFileSync(referent, 'untouched\n');
  const { disk } = readText(file);
  // Model the entry at the instant of publication, without racing a filesystem writer.
  const finalEntry = path.join(dir.root, 'entry-at-publication');
  fs.symlinkSync(referent, finalEntry);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (stage: string) => rename(stage, finalEntry));
  assert.throws(() => saveAtomic(file, 'replacement', disk.format, disk, () => {}), /file written.*reconcile/);
  assert.equal(fs.readFileSync(referent, 'utf8'), 'untouched\n');
  assert.ok(fs.lstatSync(finalEntry).isFile());
  assert.equal(fs.readFileSync(finalEntry, 'utf8'), 'replacement\n');
});
