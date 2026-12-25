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

const large: [string, () => Promise<unknown>][] = [
  ['one edit that replaces much', () => ed.type(`:%s/line/${'あ'.repeat(900)}/\n`)],
  ['the deletion of everything', () => ed.type('ggdG')],
  ['one put of five million letters', () => { ed.eval('(kill-new (make-string 5000000 #\\a))'); return ed.type('p'); }],
  ['many insertions in one command', () => {
    ed.L.CMD('large-many', '', '', '', () => { for (let i = 0; i < 40; i++) ed.Ed.applyOps(b(), [[0, '', 'many '.repeat(24 * 1024)]], 'local'); return false; });
    return ed.Ed.runCommand(ed.L.intern('large-many'));
  }],
];
const b = () => ed.Ed.E.current;
for (const [what, change] of large) test(`${what}, more than a line for edwind may hold, is one step`, async () => {
  const id = `too-large-${files++}.txt`, { b, text, settled } = await open(id, 2000);
  const other = await client();
  if (what.startsWith('the deletion')) {
    let { ver } = await other.open(id);
    for (let i = 0; i < 3; i++) ver = (await other.edit(id, ver!, [[0, '', 'long 😀\n'.repeat(250_000)]], { g: i })).ver;
    await until('text of the other', () => b.text.length > 6_000_000);
  } else await other.open(id);
  const first = b.text; assert.ok(first.endsWith(text));
  await ed.type('ggione '); await ed.keys('ESC');
  const before = b.text;
  await change(); await settled();
  const did = b.text;
  assert.ok(did !== before && await stored(id) === did, 'done: ' + ed.E.echo);
  await ed.keys('u'); assert.ok(b.text === before, 'undo: ' + ed.E.echo); await settled();
  await ed.keys('C-r'); assert.ok(b.text === did, 'redo: ' + ed.E.echo); await settled();
  await other.edit(id, b.sver, [[0, '', 'other\n']], { g: 'o' });
  await until('edit of the other', () => b.text === 'other\n' + did);
  // The other writes while the undo is on its way in parts.
  await ed.keys('u'); assert.ok(b.text === 'other\n' + before, 'undo beside another: ' + ed.E.echo);
  const at = b.sver;
  await until('a part of the undo', () => b.sver > at);
  await other.edit(id, at, [[0, '', 'and ']], { g: 'p' });
  await settled(); await until('edit between', () => b.text === 'and other\n' + before);
  await ed.keys('C-r'); assert.ok(b.text === 'and other\n' + did, 'redo after an edit between: ' + ed.E.echo); await settled();
  await stopEdwind(child); await until('end', () => sync.state !== 'online'); other.close();
  child = await startEdwind(dir); await settled();
  await ed.keys('u'); assert.ok(b.text === 'and other\n' + before, 'undo after a restart: ' + ed.E.echo);
  await ed.keys('u'); assert.ok(b.text === 'and other\n' + first, 'the step before: ' + ed.E.echo); await settled();
  assert.ok(await stored(id) === b.text);
});

test(':normal xu is refused in a shared buffer, and no step is lost', async () => {
  const { b, text, settled } = await open('normal-undo.txt', 3);
  await ed.type('ione '); await ed.keys('ESC'); await settled();
  await ed.type(':normal xu\n');
  assert.match(ed.E.echo, /Cannot undo inside a command/); await settled();
  await ed.keys('u'); assert.equal(b.text, 'one ' + text);
  await ed.keys('u'); assert.equal(b.text, text); await settled();
});
