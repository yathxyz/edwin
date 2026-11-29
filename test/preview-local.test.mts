// The real palette and Brain picker with a native host's seams, but no external Brain process or file reads.
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

const file = 'local-preview.txt', source = 'projected-preview.org';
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
    write(path: string) { assert.fail('unexpected write: ' + path); },
    remove(path: string) { assert.fail('unexpected remove: ' + path); },
    list: () => [file],
    exists: (path: string) => pending.has(label(path)),
  },
  async runProgram(program: string, argv: string[]) {
    assert.equal(program, 'fixture-brain');
    const cmd = argv[1];
    const json = (value: unknown) => ({ status: 'exited', code: 0, stdout: JSON.stringify(value), stderr: '' });
    if (cmd === 'recent') return json({ results: argv.includes('--kind=note') ? [note] : [] });
    assert.deepEqual(argv, ['--json', 'show', '--', note.id]);
    return json({ ...note, props: { sources: [source] }, body: 'fallback note body', revision: 1 });
  },
});
const Ed = loadEdwin(host), E = Ed.E, { L } = globalThis as typeof globalThis & { L: Edwin };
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
