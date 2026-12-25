// A command with thousands of edits in a shared buffer: a frame on a real edwind, a second writer, and edwind stopped
// and started again. It is one step, undone and redone to the identical text, and the steps before it stay.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';
import { makeDir, startEdwind, stopEdwind, EditClient, transport } from './edit-client.mts';

const ed = await startEdwin({ configDir: null }), sync = ed.Ed.sync, dir = makeDir();
let child = await startEdwind(dir);
after(async () => { sync.shutdown(); await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });
await sync.start({ transport: transport(dir.cfg.socket) });

async function until(what: string, done: () => boolean) {
  for (const end = Date.now() + 60_000; !done(); await new Promise(resolve => setTimeout(resolve, 5)))
    assert.ok(Date.now() < end, `no ${what}: ${ed.E.echo}`);
}
async function client() { const c = new EditClient(dir.cfg.socket); await c.connect(); await c.hello(); return c; }
async function open(id: string, lines: number) {
  const text = Array.from({ length: lines }, (_, i) => `a line ${i}\n`).join('');
  fs.writeFileSync(path.join(dir.dirs.notes, id), text);
  const b = await sync.open(id);
  await until('text', () => b.sver >= 0 && !b.sync.opening);
  ed.Ed.setWindowBuffer(b); await ed.keys('ESC'); await ed.type('gg');
  return { b, text, settled: () => until('answer', () => sync.state === 'online' && !b.sync.opening && !b.inflight && !b.queue.length) };
}
async function stored(id: string): Promise<string> { const c = await client(), { text } = await c.open(id); c.close(); return text!; }

let files = 0;
for (const [keys, lines] of [[':%norm Ax\n', 5000], ['ggVGJ', 20_000], [':%s/line/row and more/\n', 5000]] as const) test(`${keys.trim()} on ${lines} lines beside another writer and a restart`, async () => {
  const id = `large-${files++}.txt`, { b, text, settled } = await open(id, lines);
  await ed.type('dd'); await ed.type('ione '); await ed.keys('ESC');
  const before = b.text;
  await ed.type(keys); await settled();
  const did = b.text;
  assert.ok(did !== before && await stored(id) === did);
  await ed.keys('u'); assert.ok(b.text === before, 'undo: ' + ed.E.echo); await settled();
  await ed.keys('C-r'); assert.ok(b.text === did, 'redo: ' + ed.E.echo); await settled();
  const other = await client(), { ver } = await other.open(id);
  await other.edit(id, ver!, [[0, '', 'other\n']], { g: 1 }); other.close();
  await until('edit of the other', () => b.text === 'other\n' + did);
  await ed.keys('u'); assert.ok(b.text === 'other\n' + before, 'undo beside another: ' + ed.E.echo);
  await ed.keys('C-r'); assert.ok(b.text === 'other\n' + did, 'redo beside another: ' + ed.E.echo); await settled();
  await stopEdwind(child); await until('end', () => sync.state !== 'online');
  child = await startEdwind(dir); await settled();
  await ed.keys('u'); assert.ok(b.text === 'other\n' + before, 'undo after a restart: ' + ed.E.echo);
  await ed.keys('u'); assert.ok(b.text === 'other\n' + before.slice('one '.length), 'the step before: ' + ed.E.echo);
  await ed.keys('u'); assert.ok(b.text === 'other\n' + text, 'the first step: ' + ed.E.echo); await settled();
  assert.ok(await stored(id) === b.text);
});

test('a change too large to send, or to undo, as one is refused with a message and nothing is lost', async () => {
  const { b, text, settled } = await open('too-large.txt', 2000);
  await ed.type('ione '); await ed.keys('ESC');
  const before = b.text;
  await ed.type(`:%s/line/${'あ'.repeat(900)}/\n`);
  assert.match(ed.E.echo, /too large for a shared buffer/); assert.ok(b.text === before); await settled();
  // Sent in more than one batch, but its undo has to be one.
  ed.L.CMD('large-many', '', '', '', () => { for (let i = 0; i < 40; i++) ed.Ed.applyOps(b, [[0, '', 'many '.repeat(24 * 1024)]], 'local'); return false; });
  await ed.Ed.runCommand(ed.L.intern('large-many')); await settled();
  const many: string = b.text;
  assert.ok(many.length > 4 * 1024 * 1024 && await stored('too-large.txt') === many);
  // The undo deletes what the edits inserted, and says so.
  await ed.keys('u'); assert.match(ed.E.echo, /too large to undo in a shared buffer/); assert.ok(b.text === many);
  assert.ok(text.length < many.length);
});

test('one deletion or insertion too large to send is refused before it changes the text', async () => {
  const { b, settled } = await open('too-large-one.txt', 2);
  const other = await client();
  let { ver } = await other.open('too-large-one.txt');
  for (let i = 0; i < 3; i++) ver = (await other.edit('too-large-one.txt', ver!, [[0, '', 'long\n'.repeat(400_000)]], { g: i })).ver;
  other.close(); await until('text of the other', () => b.text.length > 6_000_000);
  const { text } = b;
  await ed.type('ggdG'); assert.match(ed.E.echo, /too large for a shared buffer/); assert.ok(b.text === text);
  await ed.type('dd'); assert.ok(b.text === text.slice(5)); await settled();
  ed.eval('(kill-new (make-string 5000000 #\\a))');
  await ed.type('p'); assert.match(ed.E.echo, /too large for a shared buffer/); assert.ok(b.text === text.slice(5)); await settled();
});

test(':normal xu is refused in a shared buffer, and no step is lost', async () => {
  const { b, text, settled } = await open('normal-undo.txt', 3);
  await ed.type('ione '); await ed.keys('ESC'); await settled();
  await ed.type(':normal xu\n');
  assert.match(ed.E.echo, /Cannot undo inside a command/); await settled();
  await ed.keys('u'); assert.equal(b.text, 'one ' + text);
  await ed.keys('u'); assert.equal(b.text, text); await settled();
});
