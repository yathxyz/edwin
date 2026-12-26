// The directory commands behind dired (server/fs.mts): what fs-list and fs-stat show, what fs-delete, fs-copy and
// fs-mkdir do, and their share of the refusal list (R16.14, R14.8): nothing in, on or above ~/.ssh or a systemd
// user-unit directory, nothing outside the writable paths, none of edwind's own directories.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentAuthority } from '../server/agent-files.mts';
import { Fs } from '../server/fs.mts';
import { exclusiveRename } from '../server/exclusive-rename.mts';
import { Authority } from '../server/paths.mts';
import { makeDir, nodeFlags, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { Msg, TestDir, EdwindChild } from './edit-client.mts';
import type { Server } from '../server/main.mts';

let dir: TestDir, child: EdwindChild, c: EditClient, outside: string;
const at = (p: string) => path.join(dir.dirs.home, p);
const put = (p: string, text = 'x\n') => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), text); return at(p); };
const call = (cmd: string, a: Msg) => c.call(cmd, [a]);
const refused = async (cmd: string, a: Msg, why: string) => { const r = await call(cmd, a); assert.equal(r.t, 'error', why); assert.equal(r.code, 'refused_path', `${why}: ${r.msg}`); };

before(async () => {
  dir = makeDir(); child = await startEdwind(dir);
  c = new EditClient(dir.cfg.socket); await c.connect(); assert.equal((await c.hello()).t, 'welcome');
  for (const d of ['.ssh', '.config/systemd/user', '.local/share/systemd']) fs.mkdirSync(at(d), { recursive: true });
  fs.writeFileSync(at('.ssh/authorized_keys'), 'key\n');
  fs.symlinkSync(at('.ssh'), at('sshlink'));
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'edwind-outside-'));
  fs.writeFileSync(path.join(outside, 'o.md'), 'o\n');
});
after(async () => { c.close(); await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });

test('fs-preview decodes bounded file bytes and applies refusal rules to link targets', async () => {
  const p = put('preview/a.md', 'Hello\r\nworld.\r\n');
  assert.deepEqual((await call('fs-preview', { path: p })).value, { text: 'Hello\nworld.\n' });
  const big = put('preview/big.md', 'X'.repeat(65535) + '🐈 and more');
  assert.equal((await call('fs-preview', { path: big })).value.text, 'X'.repeat(65535), 'no partial UTF-8 character');
  await refused('fs-preview', { path: '~/sshlink/authorized_keys' }, 'check the link target');
  assert.equal((await call('fs-preview', { path: '~/preview' })).code, 'bad_request');
  const latin = put('preview/latin.md'), wide = put('preview/wide.md'), bin = put('preview/bin.md');
  fs.writeFileSync(latin, Buffer.from('café\r\n', 'latin1'));
  fs.writeFileSync(wide, Buffer.from('\ufeffcafé\r\n', 'utf16le').swap16());
  fs.writeFileSync(bin, Buffer.from([0, 0xff, 0x41]));
  assert.deepEqual((await call('fs-preview', { path: latin })).value, { text: 'café\n' });
  assert.deepEqual((await call('fs-preview', { path: wide })).value, { text: 'café\n' });
  assert.deepEqual((await call('fs-preview', { path: bin })).value, { text: 'Binary file (read-only)', binary: true });
});

test('fs-preview refuses the agent credential and config by name, symlink, and hard link', async () => {
  const secret = put('preview-private/token'), link = at('preview-private/link'), alias = at('preview-private/alias');
  fs.symlinkSync(secret, link);
  fs.linkSync(secret, alias);
  const auth = new AgentAuthority(dir.cfg, secret, dir.file);
  const reader = new Fs({ buffers: { auth } } as unknown as Server);
  for (const p of [secret, link, alias, dir.file]) await assert.rejects(reader.preview(p), { code: 'refused_path' });
});

test('fs-diff-text reads the complete disk text, not the live buffer or an excerpt', async () => {
  const text = 'first\r\n' + 'é'.repeat(65_536) + '\r\nlast';
  const p = put('diff/full.md', text);
  assert.equal((await call('fs-diff-text', { path: p })).value, text.replace(/\r\n/g, '\n'));
  const wide = put('diff/wide.txt');
  fs.writeFileSync(wide, Buffer.from('\ufeffcafé\r\nlast', 'utf16le').swap16());
  assert.equal((await call('fs-diff-text', { path: wide })).value, 'café\nlast');
  assert.equal((await call('fs-diff-text', { path: put('diff/binary', 'a\0b') })).code, 'not_text');
  await refused('fs-diff-text', { path: '~/sshlink/authorized_keys' }, 'check the real target before reading');
});

test('fs-list: every name with its kind, size, mode and time; links with their target; the notes directory by default', async () => {
  put('ls/a.md', 'hello\n'); put('ls/.dot'); put('ls/sub/in.md');
  fs.chmodSync(at('ls/a.md'), 0o640);
  fs.symlinkSync('a.md', at('ls/to-file')); fs.symlinkSync('sub', at('ls/to-dir')); fs.symlinkSync('nowhere', at('ls/dangling'));
  const r = await call('fs-list', { dir: '~/ls' });
  assert.equal(r.t, 'result', JSON.stringify(r));
  assert.equal(r.value.dir, fs.realpathSync(at('ls'))); assert.equal(r.value.home, dir.dirs.home);
  const by: Record<string, Msg> = Object.fromEntries(r.value.entries.map((e: Msg) => [e.name, e]));
  assert.deepEqual(Object.keys(by).sort(), ['.dot', 'a.md', 'dangling', 'sub', 'to-dir', 'to-file']);
  assert.deepEqual({ kind: by['a.md'].kind, size: by['a.md'].size, mode: by['a.md'].mode }, { kind: 'file', size: 6, mode: 0o640 });
  assert.ok(Math.abs(by['a.md'].mtime - Date.now()) < 60000);
  assert.equal(by.sub.kind, 'dir');
  assert.deepEqual([by['to-file'].kind, by['to-file'].target, by['to-file'].dir], ['link', 'a.md', undefined]);
  assert.deepEqual([by['to-dir'].kind, by['to-dir'].target, by['to-dir'].dir], ['link', 'sub', true]);
  assert.deepEqual([by.dangling.kind, by.dangling.target, by.dangling.dir], ['link', 'nowhere', undefined]);
  // A link to a directory lists what it leads to, under its real name.
  assert.equal((await call('fs-list', { dir: '~/ls/to-dir' })).value.dir, fs.realpathSync(at('ls/sub')));
  fs.writeFileSync(path.join(dir.dirs.notes, 'n.md'), 'n\n');
  const notes = await call('fs-list', {});
  assert.equal(notes.value.dir, fs.realpathSync(dir.dirs.notes)); assert.deepEqual(notes.value.entries.map((e: Msg) => e.name), ['n.md']);
  assert.deepEqual((await call('fs-list', { dir: 'n.md' })).code, 'bad_request', 'a file does not list');
  assert.equal((await call('fs-list', { dir: '~/ls/none' })).code, 'bad_request');
  assert.equal((await call('fs-list', { dir: '../home' })).code, 'bad_request', 'a relative path may not climb');
});

test('fs-list supplies a bounded names/type index and checks the parent again for page metadata', async () => {
  const folder = at('paged-list');
  put('paged-list/a'); put('paged-list/b'); put('paged-list/sub/c');
  const { value: inventory } = await call('fs-list', { dir: folder, index: true });
  assert.deepEqual(inventory.index.map((e: Msg) => [e.name, e.kind]).sort(), [['a', 'file'], ['b', 'file'], ['sub', 'dir']]);
  const page = { dir: folder, identity: inventory.identity, names: ['b'] };
  assert.equal((await call('fs-list', page)).value.entries[0].name, 'b');
  assert.notEqual((await call('fs-list', { ...page, names: ['../sub/c'] })).t, 'result');
  fs.renameSync(folder, folder + '-old'); put('paged-list/b', 'replacement');
  assert.notEqual((await call('fs-list', page)).t, 'result');
});

test('fs-list skips invalid Unix names without aliasing a real replacement-character name', { skip: process.platform !== 'linux' }, async () => {
  const visible = put('byte-names/a\uFFFD.md', 'visible\n');
  const raw = Buffer.concat([Buffer.from(at('byte-names') + '/a'), Buffer.from([0xff]), Buffer.from('.md')]);
  fs.writeFileSync(raw, 'raw name\n');
  const listing = (await call('fs-list', { dir: '~/byte-names' })).value;
  assert.equal(listing.skippedNames, 1);
  assert.deepEqual(listing.entries.map((e: Msg) => e.name), ['a\uFFFD.md']);
  assert.equal((await c.open('~/byte-names/a\uDCFF.md', { create: true })).error?.code, 'refused_path');
  assert.equal((await c.open(visible)).text, 'visible\n');
  assert.equal(fs.readFileSync(raw, 'utf8'), 'raw name\n');
});

test('fs-list and fs-stat: a directory above a refused path lists and names it; nothing in or on one is shown', async () => {
  const names = (await call('fs-list', { dir: '~' })).value.entries.map((e: Msg) => e.name);
  assert.ok(names.includes('.ssh') && names.includes('.config'));
  assert.equal((await call('fs-list', { dir: '~/.config' })).t, 'result', 'above ~/.config/systemd');
  for (const d of ['~/.ssh', '~/sshlink', '~/.config/systemd', '~/.config/systemd/user', '~/.local/share/systemd', '~/ls/../.ssh']) await refused('fs-list', { dir: d }, d);
  for (const p of ['~/.ssh/authorized_keys', '~/sshlink/authorized_keys', '~/.ssh']) await refused('fs-stat', { path: p }, p);
  await refused('fs-stat', { path: '~/.ssh/none/x' }, 'a name in a missing directory');
  const st = await call('fs-stat', { path: '~/sshlink' });
  assert.deepEqual([st.value.entry.kind, st.value.entry.dir, st.value.path, st.value.id], ['link', true, fs.realpathSync(dir.dirs.home) + '/sshlink', null], 'the link itself is an entry of ~');
  assert.deepEqual((await call('fs-stat', { path: '~/ls/sub' })).value.entry.kind, 'dir');
  // The id is the one a visit opens: ~/… under home, relative in the notes, a link as its target, a new file too.
  assert.equal((await call('fs-stat', { path: at('ls/a.md') })).value.id, '~/ls/a.md');
  assert.equal((await call('fs-stat', { path: '~/ls/to-file' })).value.id, '~/ls/a.md');
  assert.equal((await call('fs-stat', { path: path.join(dir.dirs.notes, 'n.md') })).value.id, 'n.md');
  assert.deepEqual((await call('fs-stat', { path: '~/ls/none' })).value, { path: fs.realpathSync(at('ls')) + '/none', id: '~/ls/none', entry: null });
  assert.deepEqual((await call('fs-stat', { path: '~/nowhere/none' })).value, { path: at('nowhere/none'), id: null, entry: null }, 'no parent');
  // Reads reach outside the writable paths, as opening a file does.
  assert.deepEqual((await call('fs-list', { dir: outside })).value.entries.map((e: Msg) => e.name), ['o.md']);
});

test('fs-delete: files and links go, a link never takes its target, a full directory only with recursive', async () => {
  const f = put('rm/f.md'); put('rm/full/a/b.md'); fs.mkdirSync(at('rm/empty')); put('rm/target.md');
  fs.symlinkSync('target.md', at('rm/link')); fs.symlinkSync('full', at('rm/dirlink'));
  assert.deepEqual((await call('fs-delete', { path: f })).value, { deleted: true, path: fs.realpathSync(at('rm')) + '/f.md' });
  assert.equal(fs.existsSync(f), false);
  assert.equal((await call('fs-delete', { path: '~/rm/link' })).value.deleted, true);
  assert.ok(fs.existsSync(at('rm/target.md')), 'the target of a deleted link stays');
  assert.equal((await call('fs-delete', { path: '~/rm/dirlink', recursive: true })).value.deleted, true);
  assert.ok(fs.existsSync(at('rm/full/a/b.md')), 'a link to a directory is unlinked, never descended');
  assert.equal((await call('fs-delete', { path: '~/rm/empty' })).value.deleted, true);
  const full = await call('fs-delete', { path: '~/rm/full' });
  assert.deepEqual([full.value.deleted, full.value.nonEmpty], [false, true]); assert.ok(fs.existsSync(at('rm/full/a/b.md')));
  assert.equal((await call('fs-delete', { path: '~/rm/full', recursive: true })).value.deleted, true);
  assert.equal(fs.existsSync(at('rm/full')), false);
  assert.equal((await call('fs-delete', { path: '~/rm/none' })).code, 'bad_request');
  assert.deepEqual(fs.readdirSync(at('rm')), ['target.md']);
});

test('listed deletion verifies the directory identity and never follows a final link', { skip: process.platform !== 'linux' }, async () => {
  const inbox = at('listed-delete/inbox'), old = at('listed-delete/old');
  put('listed-delete/inbox/report.txt', 'listed\n');
  put('listed-delete/inbox/full/nested/item.txt');
  const listed = (await call('fs-list', { dir: inbox })).value;
  assert.equal(typeof listed.identity, 'string');
  fs.renameSync(inbox, old);
  put('listed-delete/inbox/report.txt', 'replacement\n');
  const req = { dir: listed.dir, identity: listed.identity, name: 'report.txt' };
  await refused('fs-delete', req, 'a different directory at the same path');
  assert.equal(fs.readFileSync(path.join(inbox, 'report.txt'), 'utf8'), 'replacement\n');
  fs.rmSync(inbox, { recursive: true });
  fs.symlinkSync(old, inbox);
  await refused('fs-delete', req, 'even a link to the original directory is not a valid listing');
  assert.equal(fs.readFileSync(path.join(old, 'report.txt'), 'utf8'), 'listed\n');
  fs.unlinkSync(inbox);
  fs.renameSync(old, inbox);
  fs.symlinkSync('full', path.join(inbox, 'to-full'));
  req.identity = (await call('fs-list', { dir: inbox })).value.identity;
  assert.equal((await call('fs-delete', { ...req, name: '../inbox/report.txt' })).code, 'bad_request');
  const link = (await call('fs-delete', { ...req, name: 'to-full', recursive: true })).value;
  assert.equal(link.deleted, true);
  const full = { ...req, identity: link.identity, name: 'full' };
  assert.equal((await call('fs-delete', full)).value.nonEmpty, true);
  const removed = (await call('fs-delete', { ...full, recursive: true })).value;
  assert.equal(removed.deleted, true);
  assert.equal((await call('fs-delete', { ...req, identity: removed.identity })).value.deleted, true);
  const protectedListing = (await call('fs-list', { dir: '~' })).value;
  await refused('fs-delete', { dir: protectedListing.dir, identity: protectedListing.identity, name: '.ssh', recursive: true }, 'listing does not grant write authority');
});

test('fs-delete: an open buffer of a deleted file stays, marked deleted', async () => {
  const f = put('rm2/open.md', 'kept in the buffer\n');
  const o = await c.open(f);
  assert.equal(o.text, 'kept in the buffer\n');
  const meta = c.next((m: Msg) => m.t === 'meta' && m.diskChanged === 'deleted');
  assert.equal((await call('fs-delete', { path: f })).value.deleted, true);
  await meta;
  assert.equal((await c.open(f)).text, 'kept in the buffer\n');
});

test('fs-delete refuses the refusal list, what is outside the writable paths and edwind\'s own directories', async () => {
  for (const p of ['~/.ssh/authorized_keys', '~/.ssh', '~/sshlink/authorized_keys', '~/.config', '~/.config/systemd/user', '~/.local/share', '~/ls/../.ssh']) await refused('fs-delete', { path: p, recursive: true }, p);
  await refused('fs-delete', { path: path.join(outside, 'o.md') }, 'outside');
  for (const p of [dir.dirs.notes, dir.dirs.state, dir.dirs.config, dir.root, dir.dirs.home + '/..']) await refused('fs-delete', { path: p, recursive: true }, p);
  // Inside the state directory: edwind's journals and image log.
  const inState = fs.readdirSync(dir.dirs.state)[0];
  assert.ok(inState, 'edwind keeps something in stateDir');
  await refused('fs-delete', { path: path.join(dir.dirs.state, inState), recursive: true }, 'inside stateDir');
  await refused('rename-file', { src: path.join(dir.dirs.state, inState), dst: '~/taken' }, 'rename out of stateDir');
  await refused('rename-file', { src: put('rm3/k.md'), dst: path.join(dir.dirs.state, 'k.md') }, 'rename into stateDir');
  assert.deepEqual(fs.readdirSync(at('.ssh')), ['authorized_keys']); assert.ok(fs.existsSync(path.join(outside, 'o.md')));
  assert.ok(fs.existsSync(path.join(dir.dirs.state, inState)));
  // The link to ~/.ssh is an entry of ~, inside the writable paths: it may go, and takes nothing with it.
  fs.symlinkSync(at('.ssh'), at('sshlink2'));
  assert.equal((await call('fs-delete', { path: '~/sshlink2' })).value.deleted, true);
  assert.deepEqual(fs.readdirSync(at('.ssh')), ['authorized_keys']);
});

test('fs-copy: files, links as links, whole directories; into a directory; never over what exists', async () => {
  put('cp/a.md', 'a\n'); put('cp/tree/x/y.md', 'y\n'); fs.symlinkSync('a.md', at('cp/link')); fs.symlinkSync('../a.md', at('cp/tree/up'));
  fs.mkdirSync(at('cp/into')); fs.chmodSync(at('cp/a.md'), 0o600);
  const r = await call('fs-copy', { src: '~/cp/a.md', dst: '~/cp/b.md' });
  assert.equal(r.t, 'result', JSON.stringify(r)); assert.equal(r.value.dir, false);
  assert.equal(fs.readFileSync(at('cp/b.md'), 'utf8'), 'a\n'); assert.equal(fs.statSync(at('cp/b.md')).mode & 0o777, 0o600);
  assert.equal((await call('fs-copy', { src: '~/cp/a.md', dst: '~/cp/into' })).value.dst, fs.realpathSync(at('cp/into')) + '/a.md');
  assert.equal((await call('fs-copy', { src: '~/cp/link', dst: '~/cp/link2' })).t, 'result');
  assert.equal(fs.readlinkSync(at('cp/link2')), 'a.md');
  const t = await call('fs-copy', { src: '~/cp/tree', dst: '~/cp/tree2' });
  assert.equal(t.value.dir, true);
  assert.equal(fs.readFileSync(at('cp/tree2/x/y.md'), 'utf8'), 'y\n'); assert.equal(fs.readlinkSync(at('cp/tree2/up')), '../a.md');
  for (const [s, d, why] of [['~/cp/a.md', '~/cp/b.md', 'a file exists'], ['~/cp/a.md', '~/cp/link', 'a link exists'], ['~/cp/a.md', '~/cp/into', 'the directory already holds the name'], ['~/cp/a.md', '~/cp/a.md', 'itself']]) {
    const e = await call('fs-copy', { src: s, dst: d });
    assert.equal(e.code, 'bad_request', why);
  }
  assert.match((await call('fs-copy', { src: '~/cp/tree', dst: '~/cp/tree/x/again' })).msg, /into itself/);
  assert.equal((await call('fs-copy', { src: '~/cp/none', dst: '~/cp/n2' })).code, 'bad_request');
  assert.equal(fs.readFileSync(at('cp/b.md'), 'utf8'), 'a\n');
  // A name an unsaved buffer already holds is taken.
  await c.open(at('cp/unsaved.md'), { create: true });
  assert.equal((await call('fs-copy', { src: '~/cp/a.md', dst: '~/cp/unsaved.md' })).code, 'bad_request');
});

test('fs-copy: a directory that cannot be copied whole leaves nothing at the destination', async () => {
  put('cpfail/tree/a/first.md'); put('cpfail/tree/z/secret.md');
  fs.chmodSync(at('cpfail/tree/a'), 0o555); fs.chmodSync(at('cpfail/tree/z/secret.md'), 0);
  for (const fromListing of process.platform === 'linux' ? [false, true] : [false]) {
    const st = (await call('fs-stat', { path: '~/cpfail/tree', parent: true })).value;
    const r = await call('fs-copy', { src: '~/cpfail/tree', dst: '~/cpfail/copy', ...(fromListing && { listed: { parentIdentity: st.identity, entryRevision: st.entry.revision } }) });
    assert.equal(r.code, 'bad_request', JSON.stringify(r)); assert.match(r.msg, /permission|EACCES/i);
    assert.deepEqual(fs.readdirSync(at('cpfail')), ['tree']);
  }
  fs.chmodSync(at('cpfail/tree/z/secret.md'), 0o600); fs.chmodSync(at('cpfail/tree'), 0o750);
  assert.equal((await call('fs-copy', { src: '~/cpfail/tree', dst: '~/cpfail/copy' })).t, 'result', 'and can be tried again');
  assert.deepEqual([fs.statSync(at('cpfail/copy')).mode & 0o777, fs.statSync(at('cpfail/copy/a')).mode & 0o777], [0o750, 0o555]);
  for (const d of ['tree', 'copy']) fs.chmodSync(at(`cpfail/${d}/a`), 0o755);
});

test('fs-copy: a directory copy that fails removes only what it made', async t => {
  put('cprace/tree/first.md');
  const cp = fs.promises.cp;
  t.after(() => { fs.promises.cp = cp; });
  fs.promises.cp = async (from, to, options) => {
    await cp(from, to, options); put('cprace/copy/own.md', 'written meanwhile');
    throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  };
  const direct = new Fs({ buffers: { auth: new Authority(dir.cfg), all: () => [] } } as unknown as Server);
  await assert.rejects(direct.copy(at('cprace/tree'), at('cprace/copy')), /no space left/);
  assert.equal(fs.readFileSync(at('cprace/copy/own.md'), 'utf8'), 'written meanwhile');
  assert.deepEqual(fs.readdirSync(at('cprace')).sort(), ['copy', 'tree']);
});

test('fs-copy: of two copies to one new name one is refused, also when both are empty', { skip: !exclusiveRename && 'the helper is not built' }, async () => {
  for (const name of ['one', 'two']) fs.mkdirSync(at(`ctwo/${name}`), { recursive: true });
  const direct = new Fs({ log: { info() {} }, buffers: { auth: new Authority(dir.cfg), all: () => [] } } as unknown as Server);
  const done = await Promise.allSettled(['one', 'two'].map(name => direct.copy(at(`ctwo/${name}`), at('ctwo/copy'))));
  assert.deepEqual(done.map(r => r.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual(fs.readdirSync(at('ctwo')).sort(), ['copy', 'one', 'two']);
});

test('fs-copy: serves a second command before an ordinary recursive copy finishes', async () => {
  const src = at('many-files'), dst = at('many-copies'), count = 256;
  fs.mkdirSync(src);
  for (let i = 0; i < count; i++) fs.writeFileSync(path.join(src, String(i)), String(i));

  // Dispatch in wire order. Sample the destination *inside the daemon*, not after its
  // promises publish their replies: even a wholly synchronous copy returns a promise.
  const copy = c.newRid(), probe = c.newRid();
  c.sock.write([
    { t: 'call', cmd: 'fs-copy', rid: copy, args: [{ src, dst }] },
    { t: 'call', cmd: 'fs-list', rid: probe, args: [{ dir: dst }] },
  ].map(m => JSON.stringify(m) + '\n').join(''));
  const seen = await c.next(m => m.rid === probe);
  const done = await c.next(m => m.rid === copy);
  assert.equal(done.t, 'result', JSON.stringify(done));
  assert.equal(fs.readdirSync(dst).length, count);
  if (seen.t === 'error') assert.match(seen.msg, /ENOENT|no such file/i);
  else assert.ok(seen.value.entries.length < count, 'the daemon could not inspect the destination until every file was copied');
});

test('fs-copy refuses a source in a refused path, a tree that holds one, and every destination a rename would refuse', async () => {
  for (const s of ['~/.ssh/authorized_keys', '~/sshlink/authorized_keys', '~/.ssh', '~/.config', '~/.local/share']) { await refused('fs-copy', { src: s, dst: '~/cp-taken' }, s); assert.equal(fs.existsSync(at('cp-taken')), false, s); }
  const src = put('cp2/k.md');
  for (const d of ['~/.ssh/k', '~/.ssh', '~/sshlink', '~/sshlink/k', '~/.config/systemd/user/x.service', '~/cp2/../.ssh/k']) {
    const r = await call('fs-copy', { src, dst: d });
    assert.equal(r.code, 'refused_path', d);
  }
  await refused('fs-copy', { src, dst: path.join(outside, 'k.md') }, 'outside the writable paths');
  await refused('fs-copy', { src, dst: path.join(dir.dirs.state, 'k.md') }, 'into stateDir');
  assert.deepEqual(fs.readdirSync(at('.ssh')), ['authorized_keys']); assert.deepEqual(fs.readdirSync(at('.config/systemd/user')), []); assert.deepEqual(fs.readdirSync(outside), ['o.md']);
  // Reading from outside the writable paths is a read: the copy lands inside them.
  assert.equal((await call('fs-copy', { src: path.join(outside, 'o.md'), dst: '~/cp2/o.md' })).t, 'result');
  assert.equal(fs.readFileSync(at('cp2/o.md'), 'utf8'), 'o\n');
});

test('fs-mkdir: a directory with the parents it lacks; refusals as for a write', async () => {
  const r = await call('fs-mkdir', { path: '~/mk/a/b' });
  assert.deepEqual(r.value, { ok: true, path: fs.realpathSync(dir.dirs.home) + '/mk/a/b' });
  assert.ok(fs.statSync(at('mk/a/b')).isDirectory());
  assert.equal((await call('fs-mkdir', { path: '~/mk/a' })).code, 'bad_request', 'exists');
  put('mk/file');
  assert.equal((await call('fs-mkdir', { path: '~/mk/file/under' })).code, 'bad_request', 'under a file');
  assert.equal((await call('fs-mkdir', { path: 'in-notes/deep' })).t, 'result'); assert.ok(fs.statSync(path.join(dir.dirs.notes, 'in-notes/deep')).isDirectory());
  for (const p of ['~/.ssh/new', '~/sshlink/new', '~/.config/systemd/user/new', '~/.local/share/systemd/new', path.join(outside, 'new'), path.join(dir.dirs.state, 'new'), '~/mk/../.ssh/new']) await refused('fs-mkdir', { path: p }, p);
  assert.deepEqual(fs.readdirSync(at('.ssh')), ['authorized_keys']); assert.deepEqual(fs.readdirSync(outside).sort(), ['o.md']);
});

test('the fs commands take one object and refuse anything that is not a path', async () => {
  for (const [cmd, a] of [['fs-list', { dir: 7 }], ['fs-list', { dir: '' }], ['fs-stat', {}], ['fs-delete', {}], ['fs-delete', { path: 'a\0b' }], ['fs-copy', { src: '~/cp/a.md' }], ['fs-mkdir', { path: 'name:x' }], ['fs-mkdir', { path: 'a//b' }]] as [string, Msg][]) {
    const r = await call(cmd, a);
    assert.equal(r.code, 'bad_request', `${cmd} ${JSON.stringify(a)}`);
  }
  assert.equal((await c.call('fs-delete', ['~/ls/a.md'])).code, 'bad_request', 'a bare string is not the argument');
  assert.ok(fs.existsSync(at('ls/a.md')));
});

function preload(source: string): string[] {
  return [...nodeFlags(), '--import', 'data:text/javascript,' + encodeURIComponent(source)];
}

test('without an anchored directory, metadata paging does not advertise listed mutation authority', async t => {
  const local = makeDir(), dir = local.dirs.notes;
  fs.writeFileSync(path.join(dir, 'item'), 'x');
  const server = await startEdwind(local, { nodeArgs: preload(`
    import fs from 'node:fs';
    const exists = fs.existsSync;
    fs.existsSync = path => path !== '/proc/self/fd' && exists(path);
  `) });
  const client = new EditClient(local.cfg.socket);
  t.after(async () => { client.close(); await stopEdwind(server); fs.rmSync(local.root, { recursive: true, force: true }); });
  await client.connect(); assert.equal((await client.hello()).t, 'welcome');
  const inventory = (await client.call('fs-list', [{ dir, index: true }])).value;
  assert.equal(inventory.canDelete, false);
  const page = await client.call('fs-list', [{ dir, names: ['item'], identity: inventory.identity }]);
  assert.equal(page.value.entries[0].name, 'item');
  assert.equal((await client.call('fs-delete', [{ dir, name: 'item', identity: inventory.identity }])).code, 'refused_path');
  assert.equal((await client.call('fs-list', [{ dir }])).value.canDelete, false);
});

test('fs-list stops at the raw cap and only its owner can interrupt a blocked scan', async t => {
  const local = makeDir(), huge = path.join(local.root, 'huge'), slow = path.join(local.root, 'slow');
  const count = path.join(local.root, 'read-count'), entered = path.join(local.root, 'entered');
  fs.mkdirSync(huge); fs.mkdirSync(slow);
  const server = await startEdwind(local, { nodeArgs: preload(`
    import fs from 'node:fs';
    const open = fs.opendirSync, real = fs.realpathSync.native;
    fs.opendirSync = (path, opts) => {
      if (real(path) === ${JSON.stringify(slow)}) {
        fs.writeFileSync(${JSON.stringify(entered)}, '');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      }
      if (real(path) !== ${JSON.stringify(huge)}) return open(path, opts);
      let n = 0;
      return {
        readSync: () => ++n <= 200_000 ? { name: 'file' + n, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false } : null,
        closeSync: () => fs.writeFileSync(${JSON.stringify(count)}, String(n)),
      };
    };
  `) });
  const owner = new EditClient(local.cfg.socket), other = new EditClient(local.cfg.socket);
  t.after(async () => { owner.close(); other.close(); await stopEdwind(server); fs.rmSync(local.root, { recursive: true, force: true }); });
  for (const client of [owner, other]) { await client.connect(); assert.equal((await client.hello()).t, 'welcome'); }
  const large = await owner.call('fs-list', [{ dir: huge, index: true }]);
  assert.equal(large.value.truncated, true); assert.equal(large.value.index.length, 10000);
  assert.equal(fs.readFileSync(count, 'utf8'), '10001', 'one truncation sentinel, no traversal of the tail');
  const pending = owner.call('fs-list', [{ dir: slow, index: true, request: 17 }]);
  for (let i = 0; !fs.existsSync(entered); i++) { assert.ok(i < 100, 'worker never reached the blocked directory'); await sleep(20); }
  assert.equal((await other.call('fs-list-cancel', [{ request: 17 }])).value, false);
  assert.equal((await owner.call('fs-list-cancel', [{ request: 17 }])).value, true);
  assert.equal((await pending).code, 'bad_request');
});

async function project(a: Msg = {}, client = c) {
  const names: string[] = [];
  let pages = 0;
  for (;;) {
    const r = await client.call('fs-project-files', [a]);
    assert.equal(r.t, 'result', JSON.stringify(r));
    const { names: batch, cursor, ...status } = r.value;
    assert.ok(Array.isArray(batch) && batch.length <= 128);
    names.push(...batch);
    assert.ok(++pages < 100);
    if (cursor === undefined) return { names, pages, status };
    a = { cursor };
  }
}

test('fs-project-files yields visit IDs and prunes ignore rules, dependencies, links, and refused paths', async () => {
  const notes = dir.dirs.notes;
  const write = (p: string, text = 'sample\n') => {
    const f = path.join(notes, p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };
  write('.gitignore', '*.tmp\n!keep.tmp\n/skipped/\nroot/**/asset.dat\n');
  write('root/.ignore', 'private.txt\n');
  for (const p of ['root/visible.md', 'root/private.txt', 'root/deep/asset.dat', 'keep.tmp', 'other.tmp',
    'skipped/a', 'node_modules/a', 'dist/a', 'vendor/a', '.git/a', '.jj/a', '.hidden/a']) write(p);
  fs.symlinkSync(outside, path.join(notes, 'link-out'), 'dir');
  fs.symlinkSync(notes, path.join(notes, 'root', 'cycle'), 'dir');
  fs.symlinkSync(path.join(notes, 'root', 'visible.md'), path.join(notes, 'alias.md'), 'file');
  const { names, status } = await project();
  assert.deepEqual(names.sort(), ['alias.md', 'keep.tmp', 'n.md', 'root/visible.md']);
  assert.deepEqual(status, {});
  assert.equal((await call('fs-preview', { path: 'alias.md' })).value.text, 'sample\n');
  assert.equal((await c.open('root/visible.md')).text, 'sample\n');
  assert.deepEqual((await project({ dir: outside })).names, [path.join(fs.realpathSync.native(outside), 'o.md')]);
  const denied = await call('fs-project-files', { dir: '~/sshlink' });
  assert.equal(denied.t, 'result');
  await refused('fs-project-files', { cursor: denied.value.cursor }, 'check real project root');
});

test('fs-project-files pages a directory and reports the 5,000-file cap', async () => {
  const large = at('large-project');
  fs.mkdirSync(large);
  for (let i = 0; i < 5000; i++) fs.closeSync(fs.openSync(path.join(large, `${i}.txt`), 'w'));
  const exact = await project({ dir: large });
  assert.equal(exact.names.length, 5000);
  assert.ok(exact.pages > 2);
  assert.deepEqual(exact.status, {}, 'exactly 5,000 files is complete');
  fs.closeSync(fs.openSync(path.join(large, 'one-more.txt'), 'w'));
  const capped = await project({ dir: large });
  assert.equal(capped.names.length, 5000);
  assert.equal(new Set(capped.names).size, 5000);
  assert.deepEqual(capped.status, { truncated: true });
});

test('fs-project-files counts invalid Unix names without aliasing a real UTF-8 name', async () => {
  const visible = put('project-bytes/a\uFFFD.md');
  const raw = Buffer.concat([Buffer.from(at('project-bytes') + '/a'), Buffer.from([0xff]), Buffer.from('.md')]);
  fs.writeFileSync(raw, 'raw\n');
  const { names, status } = await project({ dir: at('project-bytes') });
  assert.deepEqual(names, [visible]);
  assert.deepEqual(status, { skippedNames: 1 });
});

test('fs-project-files bounds cursors, scopes them to the owning connection, and releases them on disconnect', async t => {
  const other = new EditClient(dir.cfg.socket);
  t.after(() => other.close());
  await other.connect(); assert.equal((await other.hello()).t, 'welcome');
  const cursors = [];
  for (let i = 0; i < 3; i++) {
    const start = await other.call('fs-project-files', [{}]);
    assert.deepEqual(start.value.names, []);
    assert.equal(typeof start.value.cursor, 'string');
    cursors.push(start.value.cursor);
  }
  const cursor = cursors[0];
  assert.equal((await call('fs-project-files', {})).code, 'bad_request');
  assert.equal((await call('fs-project-files', { cursor })).code, 'bad_request');
  assert.deepEqual((await call('fs-project-files-cancel', { cursor })).value, { canceled: false });
  assert.deepEqual((await other.call('fs-project-files-cancel', [{ cursor }])).value, { canceled: true });
  assert.equal((await other.call('fs-project-files', [{ cursor }])).code, 'bad_request');
  other.close();
  const recovered: string[] = [];
  try {
    for (let i = 0; recovered.length < 3; i++) {
      assert.ok(i < 100, 'disconnected cursors still occupy slots');
      const start = await call('fs-project-files', {});
      if (start.t === 'result') recovered.push(start.value.cursor);
      else { assert.equal(start.code, 'bad_request'); await sleep(20); }
    }
  } finally {
    for (const cursor of recovered) await call('fs-project-files-cancel', { cursor });
  }
});

test('fs-project-files falls back to the daemon workspace, never to the notes home or filesystem root', async t => {
  const local = makeDir();
  let server: EdwindChild | undefined, client: EditClient | undefined;
  t.after(async () => { client?.close(); if (server) await stopEdwind(server); fs.rmSync(local.root, { recursive: true, force: true }); });
  const workspace = path.join(local.root, 'workspace');
  fs.mkdirSync(workspace);
  const visible = path.join(workspace, 'visible.txt');
  fs.writeFileSync(visible, 'work\n');
  fs.writeFileSync(path.join(local.dirs.home, 'not-in-project.txt'), 'home\n');
  fs.symlinkSync(local.dirs.home, local.dirs.notes + '-alias', 'dir');
  local.cfg.notesDir = local.dirs.notes + '-alias';
  fs.writeFileSync(local.file, JSON.stringify(local.cfg));
  server = await startEdwind(local, { nodeArgs: preload(`
    import { isMainThread } from 'node:worker_threads';
    if (isMainThread) process.chdir(${JSON.stringify(workspace)});
  `) });
  client = new EditClient(local.cfg.socket);
  await client.connect(); assert.equal((await client.hello()).t, 'welcome');
  assert.deepEqual((await project({}, client)).names, [visible]);
  assert.deepEqual((await project({ dir: local.dirs.home }, client)).names, []);
  assert.deepEqual((await project({ dir: path.parse(local.root).root }, client)).names, []);
});

test('fs-project-files keeps at most three inventory threads alive; a waiting inventory frees its place when cancelled or its client goes', async t => {
  const local = makeDir();
  let server: EdwindChild | undefined, client: EditClient | undefined, other: EditClient | undefined;
  t.after(async () => { other?.close(); client?.close(); if (server) await stopEdwind(server); fs.rmSync(local.root, { recursive: true, force: true }); });
  const linger = path.join(local.root, 'linger'), hold = path.join(local.root, 'hold'), stats = path.join(local.root, 'threads');
  fs.mkdirSync(linger); fs.writeFileSync(path.join(linger, 'a.txt'), ''); fs.writeFileSync(hold, '');
  // Inventory threads stay alive after their last reply while HOLD exists, as slow thread teardown does on a
  // loaded machine. The daemon's own thread (itself a worker) counts the inventory threads alive.
  server = await startEdwind(local, { nodeArgs: preload(`
    import fs from 'node:fs';
    import wt from 'node:worker_threads';
    import { syncBuiltinESMExports } from 'node:module';
    if (wt.workerData?.mode === 'run') {
      const Base = wt.Worker;
      let live = 0, max = 0, made = 0;
      // Replaced whole, so that the test never reads a half-written file.
      const note = () => { fs.writeFileSync(${JSON.stringify(stats + '.new')}, JSON.stringify({ live, max, made })); fs.renameSync(${JSON.stringify(stats + '.new')}, ${JSON.stringify(stats)}); };
      wt.Worker = class extends Base {
        constructor(url, options) {
          super(url, options);
          if (!options?.workerData?.projectInventory) return;
          made++; max = Math.max(max, ++live); note();
          this.once('exit', () => { live--; note(); });
        }
      };
      syncBuiltinESMExports();
    } else if (wt.workerData?.projectInventory?.dir === ${JSON.stringify(linger)}) {
      const timer = setInterval(() => { if (!fs.existsSync(${JSON.stringify(hold)})) clearInterval(timer); }, 10);
    }
  `) });
  client = new EditClient(local.cfg.socket);
  await client.connect(); assert.equal((await client.hello()).t, 'welcome');
  const threads = () => JSON.parse(fs.readFileSync(stats, 'utf8'));
  const start = async (on: EditClient) => {
    const r = await on.call('fs-project-files', [{ dir: linger }]);
    assert.equal(r.t, 'result', JSON.stringify(r));
    return r.value.cursor as string;
  };
  const threeStart = async () => {
    const cursors = [await start(client!), await start(client!), await start(client!)];
    for (const cursor of cursors) assert.deepEqual((await client!.call('fs-project-files-cancel', [{ cursor }])).value, { canceled: true });
  };
  // Finished inventories free their slots at once; their threads, not yet exited, hold every thread.
  for (let i = 0; i < 3; i++) assert.equal((await project({ dir: linger }, client)).names.length, 1);
  assert.deepEqual(threads(), { live: 3, max: 3, made: 3 });

  // A fourth inventory waits for a thread. Cancelled, it frees its slot: three more can start.
  let cursor = await start(client);
  const waiting = client.call('fs-project-files', [{ cursor }]);
  assert.equal((await client.call('status')).t, 'result');
  assert.deepEqual((await client.call('fs-project-files-cancel', [{ cursor }])).value, { canceled: true });
  assert.equal((await waiting).code, 'bad_request');
  await threeStart();

  // So does a waiting inventory whose client goes away.
  other = new EditClient(local.cfg.socket);
  await other.connect(); assert.equal((await other.hello()).t, 'welcome');
  cursor = await start(other);
  const abandoned = other.call('fs-project-files', [{ cursor }]).catch(() => undefined);
  assert.equal((await other.call('status')).t, 'result');
  other.close();
  await abandoned;
  for (let i = 0; ; i++) {
    const r = await client.call('fs-project-files', [{ dir: linger }]);
    if (r.t === 'result') { await client.call('fs-project-files-cancel', [{ cursor: r.value.cursor }]); break; }
    assert.ok(i < 100, 'the departed client still holds its place');
    await sleep(20);
  }
  await threeStart();
  assert.deepEqual(threads(), { live: 3, max: 3, made: 3 }, 'no waiting inventory started a thread');

  // A burst of three more waits for the lingering threads, then each gets one: never more than three alive.
  const burst = [0, 1, 2].map(() => project({ dir: linger }, client!));
  assert.equal((await client.call('status')).t, 'result');
  assert.deepEqual(threads(), { live: 3, max: 3, made: 3 });
  fs.rmSync(hold);
  for (const done of await Promise.all(burst)) assert.equal(done.names.length, 1);
  for (let i = 0; threads().live; i++) { assert.ok(i < 500, 'inventory threads did not exit'); await sleep(20); }
  assert.deepEqual(threads(), { live: 0, max: 3, made: 6 });
});

test('fs-project-files bounds a synthetic 200k-entry ignored directory and cancels an in-flight stalled pull', async t => {
  const local = makeDir();
  let server: EdwindChild | undefined, client: EditClient | undefined;
  t.after(async () => { client?.close(); if (server) await stopEdwind(server); fs.rmSync(local.root, { recursive: true, force: true }); });
  const huge = path.join(local.root, 'huge'), slow = path.join(local.root, 'slow');
  const count = path.join(local.root, 'read-count'), entered = path.join(local.root, 'entered');
  fs.mkdirSync(huge); fs.mkdirSync(slow);
  server = await startEdwind(local, { nodeArgs: preload(`
    import fs from 'node:fs';
    import { workerData } from 'node:worker_threads';
    const dir = workerData?.projectInventory?.dir;
    if (dir === ${JSON.stringify(huge)}) {
      fs.promises.opendir = async () => {
        let count = 0;
        const entry = { name: '.hidden', isDirectory: () => false };
        return {
          read: async () => ++count <= 200_000 ? entry : null,
          close: async () => fs.writeFileSync(${JSON.stringify(count)}, String(count)),
        };
      };
    } else if (dir === ${JSON.stringify(slow)}) {
      fs.promises.opendir = async () => {
        fs.writeFileSync(${JSON.stringify(entered)}, '');
        await new Promise(() => {});
      };
    }
  `) });
  client = new EditClient(local.cfg.socket);
  await client.connect(); assert.equal((await client.hello()).t, 'welcome');
  const result = await project({ dir: huge }, client);
  assert.deepEqual(result.names, []);
  assert.deepEqual(result.status, { truncated: true });
  assert.ok(result.pages > 2, 'empty pulls still yield between bounded batches');
  assert.ok(Number(fs.readFileSync(count, 'utf8')) < 200_000);

  const { cursor } = (await client.call('fs-project-files', [{ dir: slow }])).value;
  const pulling = client.call('fs-project-files', [{ cursor }]);
  for (let i = 0; !fs.existsSync(entered); i++) {
    assert.ok(i < 100, 'worker never reached the stalled syscall');
    await sleep(20);
  }
  assert.equal((await client.call('fs-project-files', [{ cursor }])).code, 'bad_request', 'no concurrent pull');
  assert.equal((await client.call('status')).t, 'result', 'daemon dispatches while project I/O is stalled');
  assert.deepEqual((await client.call('fs-project-files-cancel', [{ cursor }])).value, { canceled: true });
  assert.equal((await pulling).code, 'bad_request', 'cancel does not wait for I/O');
  assert.equal((await client.call('fs-project-files', [{ cursor }])).code, 'bad_request', 'cancelled cursor cannot be reused');
});

const other = fs.statSync('/dev/shm', { throwIfNoEntry: false });
test('a rename to another file system is refused before anything changes, and says what to do',
  { skip: !other || other.dev === fs.statSync(os.tmpdir()).dev && 'needs a second file system' }, async t => {
    const d = makeDir(), far = fs.mkdtempSync('/dev/shm/edwind-far-'), src = path.join(d.dirs.home, 'a.md');
    d.cfg.writablePaths.push(far); fs.writeFileSync(d.file, JSON.stringify(d.cfg)); fs.writeFileSync(src, 'x\n');
    const daemon = await startEdwind(d), client = new EditClient(d.cfg.socket); await client.connect(); await client.hello();
    t.after(async () => { client.close(); await stopEdwind(daemon); for (const p of [d.root, far]) fs.rmSync(p, { recursive: true, force: true }); });
    const { value } = await client.call('fs-list', [{ dir: d.dirs.home }]);
    const listed = { parentIdentity: value.identity, entryRevision: value.entries.find((e: { name: string }) => e.name === 'a.md').revision };
    const reply = await client.call('fs-preflight', [{ op: 'rename', src, dst: path.join(far, 'a.md'), listed }]);
    assert.match(reply.msg, /another file system; copy it \(C\), then delete it here \(D\)/);
    // Without a listing, as (file-rename! …) asks.
    assert.equal((await client.call('rename-file', [{ src, dst: path.join(far, 'a.md') }])).msg, 'Cannot rename to another file system; copy it, then delete it');
    assert.deepEqual([fs.existsSync(src), fs.readdirSync(far)], [true, []]);
  });
