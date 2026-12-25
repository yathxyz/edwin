// A program running in edwind may cut a character of two units in half, or bring two halves together, in a buffer that
// others share. Whatever becomes of that edit, the buffer must go on taking what others type.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EditClient, makeDir, startEdwind, stopEdwind, type EdwindChild, type TestDir } from './edit-client.mts';

let dir: TestDir, daemon: EdwindChild, client: EditClient;
before(async () => { dir = makeDir(); daemon = await startEdwind(dir); client = new EditClient(dir.cfg.socket); await client.connect(); await client.hello(); });
after(async () => { client?.close(); if (daemon) await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); });

for (const [name, text, forms] of [
  ['cuts a character in half', '\u{1F600}!', ['(delete-region 1 2)']],
  ['brings two halves together', '!', ['(insert (substring "\u{1F600}" 0 1))', '(insert (substring "\u{1F600}" 1 2))']],
] as [string, string, string[]][]) test(`after a program ${name}, a shared buffer still takes what others type`, { timeout: 20000 }, async () => {
  const id = `${name.replaceAll(' ', '-')}.txt`;
  fs.writeFileSync(path.join(dir.dirs.notes, id), text);
  await client.open(id);
  const answered = (what: string, p: Promise<unknown>) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`no answer to ${what}`)), 3000).unref())]);
  for (const form of forms) await answered(form, client.form(`(with-current-buffer "${id}" ${form})`)).catch(() => {});
  const other = new EditClient(dir.cfg.socket);
  await other.connect(); await other.hello();
  try {
    const now = await other.open(id), end = now.text!.length;
    await answered('an edit at the end of the text', other.edit(id, now.ver!, [[end, '', 'typed']]));
    assert.equal((await other.open(id)).text, now.text + 'typed');
  } finally { other.close(); }
});
