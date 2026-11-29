// Dired on the desktop program's own files (src/dired.ts's local backend over host.files.tree): the Node host
// with a stand-in for host-native.ts's files over a real directory. The natives themselves are tested by
// native/tests.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

type EdwinCore = any; // any: Edwin's core (src) is outside this program's types

const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-dired-local-')));
const HOME = path.join(root, 'home'), CWD = path.join(HOME, 'proj');
const at = (p: string) => path.join(HOME, p);
const put = (p: string, text = 'x\n') => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), text); };
for (const d of ['proj/sub/deep', 'proj/empty', 'other']) fs.mkdirSync(at(d), { recursive: true });
put('proj/a.txt', 'ay\n'); put('proj/b.txt', 'bee\n'); put('proj/sub/in.txt', 'inside\n'); put('proj/sub/deep/d.txt');
fs.symlinkSync('a.txt', at('proj/link')); fs.symlinkSync('sub', at('proj/sublink'));

/* host.files as host-native.ts shapes it, over node:fs. */
const resolve = (n: string) => (n === '~' ? HOME : n.startsWith('~/') ? path.join(HOME, n.slice(2)) : path.resolve(CWD, n));
const truename = (n: string) => { const p = resolve(n); try { return fs.realpathSync(p); } catch (e) { try { return path.join(fs.realpathSync(path.dirname(p)), path.basename(p)); } catch (e2) { return p; } } };
const files = {
  resolve, truename, cwd: CWD,
  label: (p: string) => (p.startsWith(CWD + '/') ? p.slice(CWD.length + 1) : p.startsWith(HOME + '/') ? '~/' + p.slice(HOME.length + 1) : p),
  read(n: string) { try { return fs.readFileSync(resolve(n), 'utf8'); } catch (e) { return null; } },
  async preview(n: string) { throw new Error('Unexpected file preview in Dired: ' + n); },
  write(n: string, t: string) { fs.writeFileSync(resolve(n), t); },
  remove(n: string) { fs.rmSync(resolve(n), { force: true }); },
  list: () => [] as string[],
  exists: (n: string) => fs.existsSync(resolve(n)),
  tree: {
    entry(p: string) {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch (e) { return null; }
      const e: { kind: string; size: number; mtime: number; mode: number; target?: string; dir?: boolean } =
        { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777 };
      if (e.kind === 'link') { e.target = fs.readlinkSync(p); try { if (fs.statSync(p).isDirectory()) e.dir = true; } catch (err) { /* dangling */ } }
      return e;
    },
    names: (d: string) => fs.readdirSync(d),
    rename: (src: string, dst: string) => fs.renameSync(src, dst),
    copy: (src: string, dst: string) => fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true }),
    rmdir: (p: string, recursive: boolean) => (recursive ? fs.rmSync(p, { recursive: true }) : fs.rmdirSync(p)),
    mkdir: (p: string) => { fs.mkdirSync(p, { recursive: true }); },
  },
};

const host = createHost({ storage: memoryStorage(), workers: false });
host.files = files;
host.dirs = { home: HOME, cwd: CWD, config: path.join(HOME, '.config/edwin'), state: path.join(HOME, '.local/state/edwin') };
const Ed: EdwinCore = loadEdwin(host);
Ed.boot({ host });
await Ed.whenIdle();
const E = Ed.E, L = (globalThis as unknown as { L: EdwinCore }).L;
const frame = Ed.makeFrame(null, { backend: { tty: true, size: () => ({ cols: 100, rows: 30 }), draw: () => {} } });
frame.focused = true;

const feed = async (ks: string[]) => { for (const k of ks) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const messages = (): string => Ed.getBuffer('*Messages*').text;
const cur = () => E.current;
const NAME = 38;
const names = (): string[] => cur().text.split('\n').slice(1, -1).map((l: string) => l.slice(NAME));
const goTo = (name: string) => { const b = cur(), i = names().indexOf(name); assert.ok(i >= 0, `${name} is listed: ${names()}`); b.pt = Ed.lineStartB(b, i + 2) + NAME; };
async function dired(p: string) { E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current); await keys('SPC f d'); assert.ok(E.mini, 'the minibuffer asks for a directory'); await type(`~/${p}/`); await keys('RET'); }

after(() => fs.rmSync(root, { recursive: true, force: true }));

test('SPC f d starts in the working directory; RET visits a file as a buffer of the program, - goes up', async () => {
  E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
  await keys('SPC f d');
  assert.equal(E.minibuf.text, '~/proj/');
  await keys('RET');
  const b = cur();
  assert.equal(b.mode, 'dired-mode'); assert.equal(b.name, '~/proj/');
  assert.deepEqual(names(), ['empty', 'sub', 'sublink -> sub', 'a.txt', 'b.txt', 'link -> a.txt']);
  goTo('b.txt'); await keys('RET');
  assert.equal(cur().file, at('proj/b.txt')); assert.equal(cur().text, 'bee\n');
  await keys('C-x C-j');
  assert.equal(cur().name, '~/proj/', 'dired-jump lists the file\'s directory');
  await keys('-');
  assert.equal(cur().name, '~/');
  assert.deepEqual(names(), ['other', 'proj']);
});

test('find-file answers a file with its buffer at once, and lists a directory', async () => {
  const b = L.call('find-file', ['a.txt']);
  assert.equal(b.file, at('proj/a.txt'), 'a buffer, not a promise: callers set its mode and point');
  const fresh = L.call('find-file', ['~/other/new.txt']);
  assert.equal(fresh.file, at('other/new.txt')); assert.equal(fresh.text, '');
  await L.call('find-file', ['sub']);
  await Ed.whenIdle();
  assert.equal(cur().mode, 'dired-mode'); assert.equal(cur().name, '~/proj/sub/');
  E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
  await keys('SPC f f');
  assert.equal(E.minibuf.text, '~/proj/');
  await type('su'); await keys('TAB TAB');
  assert.equal(E.minibuf.text, '~/proj/sub/');
  await type('in.txt'); await keys('RET');
  assert.equal(cur().file, at('proj/sub/in.txt'));
});

test('delete: a file after y, a directory with contents after a typed yes', async () => {
  put('proj/gone.txt'); put('proj/full/x.txt');
  await dired('proj');
  goTo('gone.txt'); await keys('D'); await keys('y');
  assert.equal(fs.existsSync(at('proj/gone.txt')), false);
  goTo('full'); await keys('D'); await keys('y');
  assert.ok(E.mini, 'a directory that is not empty asks again');
  await type('no'); await keys('RET');
  assert.equal(fs.existsSync(at('proj/full/x.txt')), true);
  goTo('full'); await keys('D'); await keys('y'); await type('yes'); await keys('RET');
  assert.equal(fs.existsSync(at('proj/full')), false);
  goTo('link -> a.txt'); await keys('D'); await keys('y');
  assert.equal(fs.existsSync(at('proj/a.txt')), true, 'a link goes, its target stays');
  assert.equal(names().includes('link -> a.txt'), false);
});

test('rename takes the open buffer along and never overwrites; copy, mkdir', async () => {
  put('proj/old.txt', 'old\n');
  const b = L.call('find-file', ['old.txt']);
  assert.equal(b.name, 'old.txt');
  await dired('proj');
  goTo('old.txt'); await keys('R'); await type('new.txt'); await keys('RET');
  assert.equal(fs.readFileSync(at('proj/new.txt'), 'utf8'), 'old\n'); assert.equal(fs.existsSync(at('proj/old.txt')), false);
  assert.equal(b.file, at('proj/new.txt')); assert.equal(b.name, 'new.txt');
  goTo('new.txt'); await keys('R'); await type('b.txt'); await keys('RET');
  assert.match(messages(), /destination exists/);
  assert.equal(fs.readFileSync(at('proj/b.txt'), 'utf8'), 'bee\n');
  /* A directory moves with the buffers under it. */
  const inside = L.call('find-file', ['sub/in.txt']);
  await dired('proj');
  goTo('sub'); await keys('R'); await type('~/other/'); await keys('RET');
  assert.equal(fs.existsSync(at('other/sub/in.txt')), true);
  assert.equal(inside.file, at('other/sub/in.txt'));
  /* Copy a directory: links stay links; into itself is refused. */
  await dired('other');
  goTo('sub'); await keys('C'); await type('copy'); await keys('RET');
  assert.equal(fs.readFileSync(at('other/copy/in.txt'), 'utf8'), 'inside\n');
  goTo('sub'); await keys('C'); await type('sub/inner'); await keys('RET');
  assert.match(messages(), /into itself/);
  assert.equal(fs.existsSync(at('other/sub/inner')), false);
  await keys('+'); await type('made/deeper'); await keys('RET');
  assert.equal(fs.statSync(at('other/made/deeper')).isDirectory(), true);
  await keys('+'); await type('made'); await keys('RET');
  assert.match(messages(), /exists/);
});

test('a host whose files are not a tree has no directories', async () => {
  const tree = files.tree;
  delete (files as { tree?: unknown }).tree;
  try {
    E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
    await keys('SPC f d');
    assert.equal(E.mini, null);
    assert.match(messages(), /No directories here/);
  } finally { files.tree = tree; }
});

test('Dired escapes directory headers and visits the raw file on each displayed row', async () => {
  const dir = 'other/display\npath', rows = [
    ['name\n.txt', String.raw`name\n.txt`],
    ['name?.txt', 'name?.txt'],
    ['name\\n.txt', String.raw`name\\n.txt`],
  ] as const;
  for (const [raw] of rows) put(`${dir}/${raw}`, raw);
  await L.call('dired', [at(dir)]);
  await Ed.whenIdle();
  const listing = cur();
  assert.equal(listing.text.split('\n')[0], String.raw`  ~/other/display\npath:`);
  assert.deepEqual(names(), rows.map(([, display]) => display));
  for (const [raw, display] of rows) {
    Ed.setWindowBuffer(listing);
    goTo(display); await keys('RET');
    assert.equal(cur().file, at(`${dir}/${raw}`));
    assert.equal(cur().text, raw);
  }
});

test('remote grep distinguishes escaped names and delimiter lookalikes and jumps to each raw path', async () => {
  const dir = '/ssh:display:/work\nspace';
  const aliases = ['name\n.txt', 'name?.txt', 'name\\n.txt'].map(name => [name, 'needle\tend']);
  const hits = [...aliases, ['colon', 'needle:2: needle again'], ['colon:2: needle', 'needle again']]
    .map(([name, text]) => ({ name: `${dir}/${name}`, line: 2, col: 4, text }));
  const expected = hits.map(({ name, line, text }) => `${JSON.stringify(name)}:${line}: ${text.replace(/\t/g, '\\t')}`);
  const prev = cur(), origin = Ed.getBufferCreate('remote grep origin'), origRemote = Ed.hooks.remoteFiles;
  origin.file = `${dir}/origin`;
  const visits: string[] = [];
  Ed.hooks.remoteFiles = {
    isPath: (name: string | null) => name?.startsWith('/ssh:') ?? false,
    parent: (name: string) => name.slice(0, name.lastIndexOf('/')),
    async grep(path: string, pattern: string) {
      assert.equal(path, dir);
      assert.equal(pattern, 'needle');
      return hits;
    },
    async visit(name: string) {
      visits.push(name);
      const b = Ed.getBufferCreate(`remote grep result ${visits.length}`);
      b.file = name; b.text = 'first\n0123needle\n';
      return b;
    },
  };
  try {
    for (let i = 0; i < hits.length; i++) {
      Ed.setWindowBuffer(origin);
      await keys('SPC p g');
      assert.equal(E.mini?.prompt, String.raw`Find regexp in "/ssh:display:/work\nspace": `);
      await type('needle'); await keys('RET');
      assert.equal(E.mini?.opts.kind, 'grep-match');
      assert.deepEqual(Ed.miniCandidates(), expected);
      await feed([...Array<string>(i).fill('C-n'), 'RET']);
      assert.equal(cur().file, hits[i].name);
      assert.equal(cur().pt, 'first\n0123'.length);
    }
    assert.deepEqual(visits, hits.map(hit => hit.name));
  } finally {
    if (E.mini) await keys('C-g');
    Ed.hooks.remoteFiles = origRemote;
    Ed.setWindowBuffer(prev);
  }
});

test('Dired starts on the first name, filters by typing and keeps raw paths for navigation', async () => {
  put('other/filter /alpha.txt', 'first\n');
  put('other/filter /beta.txt ', 'trailing blank\n');
  const b = await L.call('find-file', [at('other/filter /')]);
  assert.equal(b.mode, 'dired-mode');
  assert.equal(b.pt, Ed.lineStartB(b, 2) + NAME);
  assert.deepEqual(names(), ['alpha.txt', 'beta.txt ']);
  await keys('f'); await type('TA');
  assert.deepEqual(b.text.split('\n').slice(1, -1).map((l: string) => l.slice(NAME)), ['beta.txt ']);
  await keys('RET');
  assert.deepEqual(names(), ['beta.txt ']);
  await keys('f C-u'); await type('alpha'); await keys('C-g');
  assert.deepEqual(names(), ['beta.txt '], 'aborting restores the previous filter');
  await keys('f C-u RET');
  assert.deepEqual(names(), ['alpha.txt', 'beta.txt '], 'an empty filter restores the listing');
  await keys('SPC f f');
  assert.equal(E.minibuf.text, '~/other/filter /');
  await type('beta.txt '); await keys('RET');
  assert.equal(cur().file, at('other/filter /beta.txt '));
  assert.equal(cur().text, 'trailing blank\n');
  Ed.setWindowBuffer(b);
  await keys('^');
  assert.equal(cur().name, '~/other/');
  assert.equal(cur().text.split('\n')[Ed.lineNoB(cur(), cur().pt) - 1].slice(NAME), 'filter ');
});

test('the palette and project grep use the selected Dired directory, not the working tree', async () => {
  put('proj/outside-scope.txt', 'needle-project-scope\n');
  const dir = 'other/scope';
  const file = at(`${dir}/nested/inside-scope.txt`);
  put(`${dir}/nested/inside-scope.txt`, 'needle-project-scope\n');
  await L.call('find-file', [at(dir)]);
  await keys('SPC SPC'); await type('f:');
  assert.deepEqual(Ed.miniCandidates(), [`f:~/other/scope/nested/inside-scope.txt`]);
  await keys('C-g');
  await keys('SPC p g'); await type('needle-project-scope'); await keys('RET');
  assert.deepEqual(Ed.miniCandidates(), [`${JSON.stringify(file)}:1: needle-project-scope`]);
  await keys('RET');
  assert.equal(cur().file, file);
});
