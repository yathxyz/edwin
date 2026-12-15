// The real palette and Brain picker with a native host's seams, but no external Brain process or file reads.
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

type Snapshot = { rope: Edwin; format: { encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'latin-1'; bom: boolean; eol: 'lf' | 'crlf'; binary: boolean }; revision: string };
type Coding = Snapshot['format']['encoding'] | 'utf-8-bom';
type ReadCoding = { coding: Coding; revision: string };
type ReadForVisit = (name: string, register: (cancel: () => void) => void, coding?: Coding, known?: ReadCoding) => Promise<Snapshot | null>;
const format = { encoding: 'utf-16le', bom: true, eol: 'crlf', binary: false } as const;

const file = 'local-preview.txt', source = 'projected-preview.md';
const note = { id: '10000000-0000-4000-8000-000000000001', kind: 'note', title: 'Projected note', tags: [], path: source };
const oldFile = Promise.withResolvers<string>(), oldNote = Promise.withResolvers<string>();
const pending = new Map([[file, [oldFile.promise]], [source, [oldNote.promise, Promise.resolve('current Brain excerpt')]]]);
const requested: string[] = [], wholeReads: string[] = [];
const resolve = (path: string) => posix.resolve('/work', path);
const label = (path: string) => posix.relative('/work', resolve(path));
const host = Object.assign(createHost({ workers: false }), {
  kind: 'native',
  files: {
    cwd: '/work', resolve, truename: resolve, label,
    read(path: string) { wholeReads.push(path); return 'whole file, not an excerpt'; },
    preview(path: string) {
      const name = label(path);
      requested.push(name);
      return pending.get(name)?.shift() ?? Promise.resolve(null);
    },
    write(path: string) { if (!path.includes('/async-chat/')) assert.fail('unexpected write: ' + path); },
    remove(path: string) { assert.fail('unexpected remove: ' + path); },
    list: () => [file],
    async projectFiles(_dir: string | null, publish: (names: string[], count: number) => void, _register: (cancel: () => void) => void) {
      publish([file], 1);
    },
    exists: (path: string) => pending.has(label(path)),
  },
  async runProgram(program: string, argv: string[]) {
    assert.equal(program, 'fixture-brain');
    const cmd = argv[1];
    const json = (value: unknown) => ({ status: 'exited', code: 0, stdout: JSON.stringify(value), stderr: '' });
    if (cmd === 'recent') return json({ results: argv.includes('--kind=note') ? [note] : [] });
    assert.deepEqual(argv, ['--json', 'show', '--', note.id]);
    return json({ ...note, identifiers: [{ scheme: 'markdown-id', value: note.id }], props: { sources: [source] }, body: 'fallback note body', revision: 1 });
  },
});
const Ed = loadEdwin(host), E = Ed.E, { L } = globalThis as typeof globalThis & { L: Edwin };
const { Rope } = globalThis as typeof globalThis & { Rope: new (s: string) => Edwin };
Ed.boot({ host });
await Ed.whenIdle();
L.evalText('(set! brain-program "fixture-brain") (evil-normal-state)');
const feed = async (keys: string[]) => { for (const key of keys) Ed.feedKey(key); await Ed.whenIdle(); };
const keys = (input: string) => feed(Ed.kbd(input).split(' '));
const preview = () => (E.frame || E.implicit).preview ?? null;

test('local palette and Brain note previews use excerpts and discard stale results before allocation', async () => {
  const readsBefore = wholeReads.length;
  const Buffer = Ed.Buffer as new (name: string) => Edwin;
  const allocated: string[] = [];
  Ed.Buffer = new Proxy(Buffer, {
    construct(target, args, receiver) {
      if (args[0] === file || args[0] === `*${note.title}*`) allocated.push(args[0]);
      return Reflect.construct(target, args, receiver);
    },
  });
  try {
    await keys('SPC SPC');
    await feed(['f', ':']);
    assert.deepEqual(requested, [file]);
    assert.equal(preview(), null);
    await keys('C-u');
    await feed(['n', ':']);
    await setImmediate();
    assert.deepEqual(requested, [file, source]);
    oldFile.resolve('stale local file');
    await setImmediate();
    assert.equal(preview(), null);
    assert.deepEqual(allocated, []);

    await keys('C-g');
    oldNote.resolve('stale Brain note');
    await setImmediate();
    assert.equal(preview(), null);
    assert.deepEqual(allocated, []);

    await keys('SPC SPC');
    await feed(['n', ':']);
    await setImmediate();
    assert.deepEqual(requested, [file, source, source]);
    assert.deepEqual(allocated, [`*${note.title}*`]);
    assert.equal(preview()?.buffer.text, 'current Brain excerpt');
    assert.deepEqual(wholeReads.slice(readsBefore), []);
  } finally {
    Ed.Buffer = Buffer;
    if (E.mini) await keys('C-g');
  }
});

test('local project results publish incrementally and cancel with the palette', async () => {
  const fs = host.files;
  const original = fs.projectFiles, pendingInventory = Promise.withResolvers<void>();
  let publish!: (names: string[], count: number) => void, cancels = 0;
  fs.projectFiles = (root, push, register) => {
    assert.equal(root, null);
    publish = push;
    register(() => { cancels++; pendingInventory.resolve(); });
    return pendingInventory.promise;
  };
  try {
    await keys('SPC SPC');
    await feed(['f', ':']);
    const job = Ed.jobs.list().find((j: Edwin) => j.name === 'Palette project files' && j.state === 'running');
    assert.equal(job?.owner, '/work');
    publish(['first-inventory-result.txt'], 1);
    assert.deepEqual(Ed.miniCandidates(), ['f:first-inventory-result.txt']);
    publish(['throttled-inventory-result.txt'], 2);
    assert.deepEqual(job.progress.count, 2);
    await keys('C-g');
    assert.equal(cancels, 1);
    assert.equal(job.state, 'cancelled');
    publish(['late-inventory-result.txt'], 3);
    await setImmediate();
    assert.equal(E.mini, null);
    assert.equal(preview(), null);
  } finally {
    if (E.mini) await keys('C-g');
    fs.projectFiles = original;
  }
});

for (const root of [false, '/work/configured'] as const) {
  test(`SPC p f streams, previews and cancels with ${root ? 'a configured root' : 'the default root'}`, async () => {
    type Publish = (names: string[], count: number) => void;
    const fs = host.files;
    const original = { ...fs }, oldRoot = L.get('project-root');
    const inventory = Promise.withResolvers<void>();
    const started = Promise.withResolvers<Publish>();
    const origin = Ed.getBufferCreate('project picker origin');
    if (!root) origin.mode = 'edwin-start-screen-mode';
    Ed.setWindowBuffer(origin);
    L.evalText('(evil-normal-state)');
    L.set('project-root', root);
    let cancelled = false;
    const forbidden = () => assert.fail('project finder must not synchronously list, read or stat files');
    fs.list = fs.read = fs.truename = forbidden;
    Object.assign(fs, { tree: { entry: forbidden } });
    fs.projectFiles = (dir, publish, register) => {
      assert.equal(dir, root || null);
      register(() => { cancelled = true; inventory.resolve(); });
      started.resolve(publish);
      return inventory.promise;
    };
    fs.preview = async path => `excerpt for ${path}`;
    const names = ['aa-probe-one.txt', 'bb-probe-two.txt'];
    const buffers = E.buffers.slice();
    try {
      await keys('SPC p f');
      assert.match(E.mini.prompt, /^Find file/);
      const publish = await started.promise;
      await feed([...'probe']);
      assert.equal(E.minibuf.text, 'probe');
      assert.deepEqual(Ed.miniCandidates(), []);
      publish(names, names.length);
      await setImmediate();
      assert.deepEqual(Ed.miniCandidates(), names);
      assert.equal(preview()?.buffer.text, `excerpt for ${names[0]}`);
      await keys('C-n');
      await setImmediate();
      assert.equal(preview()?.buffer.text, `excerpt for ${names[1]}`);
      assert.deepEqual(E.buffers, buffers, 'preview does not visit files');
      await keys('C-g');
      assert.ok(cancelled);
      publish(['late-probe.txt'], 3);
      await setImmediate();
      assert.equal(E.mini, null);
      assert.equal(preview(), null);
      assert.equal(E.win, origin);
    } finally {
      if (E.mini) await keys('C-g');
      inventory.resolve();
      Reflect.deleteProperty(fs, 'tree');
      Object.assign(fs, original);
      L.set('project-root', oldRoot);
    }
  });
}

test('interactive local file reads keep ordinary keys live and cannot replace a newer selection', async () => {
  const fs = host.files as typeof host.files & { readForVisit?: ReadForVisit };
  const snapshot = Promise.withResolvers<Snapshot>();
  const origin = Ed.getBufferCreate('offloaded visit origin');
  origin.text = 'origin';
  Ed.setWindowBuffer(origin);
  L.evalText('(evil-normal-state)');
  const file = 'offloaded-visit.txt';
  let cancelled = false;
  fs.readForVisit = (name, register) => {
    assert.equal(name, resolve(file));
    register(() => { cancelled = true; });
    return snapshot.promise;
  };
  try {
    await feed(['<cmd:find-file>']);
    await feed([...file, 'RET']);
    const job = Ed.jobs.list().find((j: Edwin) => j.name === `Read ${file}` && j.state === 'running');
    assert.equal(job?.owner, origin);
    await keys('A x ESC');
    assert.equal(origin.text, 'originx');
    await keys('C-g');
    assert.equal(job.state, 'running', 'C-g does not cancel the asynchronous read');
    const newer = Ed.getBufferCreate('newer window selection');
    Ed.setWindowBuffer(newer);
    const rope = new Rope('read asynchronously\n');
    snapshot.resolve({ rope, format, revision: 'async-visit:1' });
    await job.promise;
    const visited = Ed.findLocalFile(file);
    assert.equal(visited?.text, 'read asynchronously\n');
    assert.equal(visited.rope, rope, 'the worker snapshot is installed directly');
    assert.deepEqual(visited.fileFormat, format);
    assert.equal(E.win, newer);
    assert.equal(cancelled, false);
  } finally {
    delete fs.readForVisit;
  }
});

test('an asynchronous explicit coding applies only to the disk revision that was read', async () => {
  const fs = host.files as typeof host.files & {
    readForVisit?: ReadForVisit;
    diskState?: () => EdDiskFileRevision;
  };
  const name = 'offloaded-coded-visit.txt', revision = 'coded-visit:1';
  const latin = { ...format, encoding: 'latin-1', bom: false } as const;
  let seen: ReadCoding | undefined;
  const receipt = (revision: string): EdDiskFileRevision => ({ kind: 'file', identity: name, location: name, parent: 'work',
    links: 1, permissions: '644', stamp: revision, content: revision });
  fs.diskState = () => receipt('coded-visit:2');
  fs.readForVisit = async (path, _register, coding, known) => {
    assert.equal(path, resolve(name));
    if (coding === 'latin-1') return { rope: new Rope('café\n'), format: latin, revision, diskRevision: receipt(revision) };
    assert.equal(coding, undefined);
    seen = known;
    return { rope: new Rope('changed\n'), format, revision: 'coded-visit:2', diskRevision: fs.diskState!() };
  };
  try {
    const b = await Ed.openLocalFile(name, true, undefined, false, 'latin-1');
    assert.deepEqual(b.fileFormat, latin);
    await L.call('revert-buffer', []);
    assert.deepEqual(seen, { coding: 'latin-1', revision });
    assert.equal(b.text, 'changed\n');
    assert.deepEqual(b.fileFormat, format);
    await L.call('revert-buffer', []);
    assert.equal(seen, undefined);
  } finally {
    delete fs.readForVisit;
    delete fs.diskState;
  }
});

test('a saved assistant chat is configured after its asynchronous native visit', async () => {
  const files = host.files as typeof host.files & { readForVisit?: ReadForVisit };
  const opened = Promise.withResolvers<Snapshot>();
  const reading = Promise.withResolvers<string>();
  const directoryKey = 'gptel-chat-directory';
  const directory = L.get(directoryKey);
  L.set(directoryKey, '/async-chat/');
  files.readForVisit = name => { reading.resolve(name); return opened.promise; };
  try {
    const read = Ed.readMini;
    Ed.readMini = async () => 'async fixture';
    const chat = Ed.callInteractively(L.intern('gptel-chat')).finally(() => { Ed.readMini = read; });
    const name = await reading.promise;
    assert.match(name, /async_fixture\.md$/);
    const text = '# A saved chat\n\n## You\n\n';
    opened.resolve({ rope: new Rope(text), format, revision: 'async-chat:1' });
    const b = await chat;
    assert.equal(E.win, b);
    assert.equal(b.mode, 'markdown-mode');
    assert.equal(b.pt, text.length);
  } finally {
    delete files.readForVisit;
    L.set(directoryKey, directory);
  }
});
