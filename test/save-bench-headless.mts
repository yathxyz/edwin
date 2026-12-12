// Child of save-bench.py: a real headless command loop and checked local file host.
import assert from 'node:assert/strict';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import type { checkedLocalFiles as checked } from './checked-local-files.mts';
import type { startEdwin as start } from './headless.mts';

const [root, mode] = process.argv.slice(2);
assert.ok(mode === 'gen' || mode === 'direct');
const moduleAt = (name: string) => pathToFileURL(path.resolve(root, 'test', name)).href;
const { startEdwin }: { startEdwin: typeof start } = await import(moduleAt('headless.mts'));
const { checkedLocalFiles }: { checkedLocalFiles: typeof checked } = await import(moduleAt('checked-local-files.mts'));
const { Ed, E, keys } = await startEdwin({ mode, workers: false, configDir: path.resolve('config/edwin') });
const files = checkedLocalFiles(process.cwd(), globalThis.EdFileCodec), target = path.resolve('save.txt');
let writes = 0, receipt: EdDiskFileRevision | undefined;
const write = files.writeChecked;
files.writeChecked = (...args) => {
  const r = write(...args);
  if (files.resolve(args[0]) === target) { writes++; receipt = r; }
  return r;
};
// No ordinary write is a valid substitute for writeChecked, even on a single sample.
files.write = () => { throw Error('unchecked write in checked-save benchmark'); };
Ed.host.files = files;
const b = await Ed.visit(target, true);
assert.equal(b, E.current);
assert.equal(b.disk.revision.kind, 'file');
await keys('<cmd:save-benchmark-ready>');
for await (const line of createInterface({ input: process.stdin })) {
  assert.equal(line, 'save');
  const n = writes;
  await keys('C-x J');
  assert.equal(b.modified, true, E.echo);
  await keys('C-x C-s');
  assert.equal(writes, n + 1, E.echo);
  assert.equal(b.modified, false, E.echo);
  assert.deepEqual(b.disk.revision, receipt);
}
process.exit(0);
