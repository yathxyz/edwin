// The projects of the recent files, with an in-memory filesystem.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

const disk = new Map<string, string>([
  ['/w/alpha/deep/first.txt', 'First file\n'], ['/w/alpha/older.txt', 'Older file\n'], ['/w/beta/last.txt', 'Last file\n'],
]);
const absolute = (name: string) => name.startsWith('/') ? name : '/w/' + name;
const label = (name: string) => name.startsWith('/w/') ? name.slice(3) : name;
const host = createHost({ workers: false });
Object.assign(host, {
  kind: 'native',
  files: {
    cwd: '/w', resolve: absolute, label, truename: absolute,
    read: (name: string) => disk.get(absolute(name)) ?? null,
    preview: async (name: string) => disk.get(absolute(name)) ?? null,
    write: (name: string, text: string) => disk.set(absolute(name), text),
    remove: (name: string) => disk.delete(absolute(name)),
    list: () => [...disk.keys()].map(label).sort(),
    async projectFiles(dir: string | null, publish: (names: string[], count: number) => void) {
      const prefix = absolute(dir ?? '').replace(/\/?$/, '/');
      const names = [...disk.keys()].filter(name => name.startsWith(prefix)).map(label);
      if (names.length) publish(names, names.length);
    },
    exists: (name: string) => disk.has(absolute(name)),
  },
});
const Ed = loadEdwin(host);
const { L } = globalThis as typeof globalThis & { L: Edwin };
Ed.boot({ host });
await Ed.whenIdle();

test('SPC p p lists the projects of the recent files but the current one, the latest first', async () => {
  host.storage.set('edwin:recentf', JSON.stringify(['/w/beta/last.txt', '/w/alpha/deep/first.txt', '/w/alpha/older.txt']));
  Ed.reloadPersistent();
  const listed = async () => {
    Ed.feedKey('<cmd:project-switch-project>'); await Ed.whenIdle();
    const names = Ed.miniCandidates();
    Ed.feedKey('C-g'); await Ed.whenIdle();
    return names;
  };
  assert.deepEqual(await listed(), ['beta/', 'alpha/', '/']);
  await Ed.visit('alpha/older.txt');
  assert.deepEqual(await listed(), ['beta/', '/']);
  L.set('project-root', 'beta/');
  try { assert.deepEqual(await listed(), ['alpha/', '/']); }
  finally { L.set('project-root', false); }
});
