import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHost, loadEdwin, type Edwin } from './headless.mts';

// Browser directory listings give out fresh handle wrappers for the same entries.
const names = Array.from({ length: 16 }, (_, i) => `report-${String(i).padStart(2, '0')}`);
const identities = new Map(names.map(name => [name, name]));
function entry(name: string) {
  const id = identities.get(name) ?? name;
  return { name, kind: 'file', mode: 0o644, mtime: 1, size: 2,
    handle: { id, isSameEntry: async (other: { id: string }) => other.id === id } };
}
const host = Object.assign(createHost({ workers: false }), { asyncFiles: {
  checkTransferStore(src: string, dst: string) {
    if (src.split('/')[1] !== dst.split('/')[1]) throw new Error('different file store');
  },
  resolve: (p: string) => p, label: (p: string) => p, entry: async (p: string) => entry(p.split('/').pop()!),
  list: async (dir: string) => ({ dir, home: '/device', identity: 'fixture', parentHandle: entry(dir.split('/').pop()!).handle,
    entries: names.map(entry) }),
} });
const Ed = loadEdwin(host, { mode: process.env.EDWIN_DIRED_TEST_MODE === 'gen' ? 'gen' : 'direct' });
Ed.boot({ host }); await Ed.whenIdle();
// loadEdwin installs the Scheme runtime in this process.
const runtime = globalThis as unknown as { L: Edwin };
const { L } = runtime;
const call = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(L.intern(name), args);
const page = (): string[] => Array.from(L.evalText('(vector-ref dired--visible 1)'));
let cap = 3;
const factory = Ed.directoryView;
Ed.directoryView = (...args: unknown[]) => {
  const source = factory(...args), read = source.read.bind(source);
  source.read = (limit: number, ms: number) => read(Math.min(limit, cap), ms);
  return source;
};

test('refresh preserves the original marks only for the same browser entries, on and off page', async () => {
  const dir = '/device/refresh-marks'; cap = 3;
  await call('dired', dir);
  await call('dired-mark'); await call('dired-mark'); await call('dired-next-page'); await call('dired-mark');
  const row = L.evalText('(hash-ref dired--marked-rows "report-00")');
  identities.set('report-01', 'replacement');
  try {
    await call('dired-revert');
    const marked = L.evalText('(list->vector (map (lambda (e) (vector-ref e 0)) (dired--marked "*")))');
    assert.deepEqual(marked.sort(), ['report-00', 'report-03']);
    assert.equal(L.evalText('(hash-ref dired--marked-rows "report-00")'), row);
    await call('dired-copy-filename-as-kill');
    assert.deepEqual(L.evalText('(current-kill 0)').split('\n').sort(), [`${dir}/report-00`, `${dir}/report-03`]);
  } finally { identities.set('report-01', 'report-01'); }
});

test('refresh keeps point and restores actual page starts instead of a fixed-width offset', async () => {
  cap = 3; await call('dired', '/device/refresh-navigation');
  const first = page();
  cap = 2; await call('dired-next-page'); const second = page();
  cap = 4; await call('dired-next-page'); const third = page();
  L.call('dired--go-row', [3]);
  await call('dired-revert');
  assert.deepEqual(page(), third); assert.equal(L.call('dired--entry-name', []), third[3]);
  cap = 2; await call('dired-revert');
  assert.deepEqual(page(), third.slice(2)); assert.equal(L.call('dired--entry-name', []), third[3]);
  cap = 4; await call('dired-previous-page'); assert.deepEqual(page(), third.slice(0, 2));
  await call('dired-previous-page'); assert.deepEqual(page(), second);
  await call('dired-previous-page'); assert.deepEqual(page(), first);
});

test('a Browser files batch refuses a device destination before probing it', async () => {
  const dst = '/device/fixture/inbox', inspect = host.asyncFiles.entry;
  let probes = 0;
  host.asyncFiles.entry = p => { if (p === dst) probes++; return inspect(p); };
  try {
    await call('dired', '/browser/source');
    await assert.rejects(call('dired--batch', Ed.E.current, L.evalText('dired--stream'), L.call('dired-targets', []),
      'Copy', 'Copied', L.intern('copy'), dst, false), /different file store/);
    assert.equal(probes, 0);
  } finally { host.asyncFiles.entry = inspect; }
});
