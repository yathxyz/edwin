// Each piece of init.scm in the guide, docs/ai-chat.md, does what stands beside it, alone and with the others, and what the guide and
// the pages beside it name exists.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EDWIN } from './edit-client.mts';
import { until } from './ai-fixture.mts';
import type { Edwin } from './headless.mts';
import { effects, guide, init, pages, pieces, read, Reader, schemeIn } from './ai-guide-fixture.mts';

const fixture = path.join(EDWIN, 'test/ai-guide-fixture.mts');

test('every piece of the guide has its effect tested', () => {
  assert.deepEqual([...pieces.keys()], Object.keys(effects));
  for (const [title, found] of pieces) assert.equal(found.length, 1, title);
  assert.equal(schemeIn(guide).length, pieces.size);
});
for (const title of pieces.keys()) test(`alone in init.scm: ${title}`, async () => {
  await promisify(execFile)(process.execPath, [fixture, title], { timeout: 60000 });
});

let all: Reader;
before(async () => {
  const settings = JSON.parse(pages[1].match(/^```json\n([^]*?)^```$/m)![1]);
  all = await Reader.open(init(...[...pieces.values()].flat(), ...pages.flatMap(schemeIn)), settings.models);
});
after(() => all?.ai.stop());

test('all pieces in one init.scm, with those of the pages beside the guide', async t => {
  for (const title of pieces.keys()) await t.test(title, () => effects[title](all));
  await t.test('explain-pairs, on ai-send', async () => {
    all.ai.frame('(begin (switch-to-buffer "*scratch*") (erase-buffer) (explain-pairs))');
    await until(() => all.text() === 'It is “here”.', 'the answer').catch(e => { throw new Error(`${e.message}: ${all.ai.E.echo}, ${all.text()}`); });
    assert.equal(all.sent().system, 'Answer in plain words.');
  });
});

test('what the guide and the pages beside it name exists', async () => {
  const { ai } = all, missing = new Set<string>();
  const bound = (name: string) => ai.L.truthy(ai.frame(`(bound? '${name})`)), onOwner = async (name: string) => await ai.owner(`(bound? '${name})`) === '#t';
  for (const text of [guide, ...pages]) {
    for (const [, name] of text.matchAll(/M-x ([a-z][\w-]*)/g)) if (!ai.L.isCommand(ai.L.intern(name))) missing.add(`M-x ${name}`);
    for (const [name] of text.matchAll(/(?<![\w./:-])(?:ai|microagent)-[a-z-]*[a-z]!?(?![\w./-])/g)) if (!bound(name) && !await onOwner(name)) missing.add(name);
  }
  // Also what Edwin itself says: messages, questions and help.
  for (const [dir, files] of [['scm', /^(?:ai-|microagent)/], ['server', /^(?:ai|pi|models)/], ['native/js', /^(?:ai|pi)/], ['src', /^ai/]] as const)
    for (const file of fs.readdirSync(path.join(EDWIN, dir)).filter(name => files.test(name) && !name.endsWith('.rs')))
      for (const [, name] of read(`${dir}/${file}`).matchAll(/M-x ([a-z][\w-]*)/g)) if (!ai.L.isCommand(ai.L.intern(name))) missing.add(`${file}: M-x ${name}`);
  assert.deepEqual([...missing], []);
});

test('the keys in the table of the guide run what stands beside them', () => {
  const { ai } = all, rows = [...guide.matchAll(/^\| .*? \| (`.*?) \| `([\w-]+)`.*\|$/gm)];
  assert.equal(rows.length, 4);
  const lookup = (map: string, keys: string) => ai.L.S.write(ai.frame(`(lookup-key ${map} (kbd "${keys}"))`));
  const found = [...rows, ['', '`SPC g a`', 'microagent']].flatMap(([, keys, command]) => [...keys.matchAll(/`(.*?)`/g)].map(([, key]) => [key, command]));
  for (const [key, command] of found) {
    const map = key.startsWith('SPC') ? 'evil-normal-state-map' : key === 'C-c RET' || key === 'C-c C-k' ? 'markdown-mode-map' : 'global-map';
    assert.equal(lookup(map, key), command, key);
  }
});

test('the tables of settings, hooks and comments are complete', () => {
  const [requests] = pages, names = (source: string) => all.ai.L.arr(all.ai.frame(source)).map((s: Edwin) => s.name).sort();
  const table = (heading: string) => requests.split(`## ${heading}\n`)[1].split('\n## ')[0].split('\n').filter(line => line.startsWith('| `')).map(line => line.split(' | ')[0]);
  const words = (rows: string[], what: RegExp) => rows.flatMap(row => [...row.matchAll(what)].map(m => m[1])).sort();
  const hooks = words(table('Hooks'), /`ai-chat-([a-z-]+)`/g).filter(name => !name.includes('tool-call'));
  assert.deepEqual([...words(table('Settings'), /`([a-z-]+)`/g), ...hooks].sort(), names('(map car ai-chat-settings)'));
  assert.deepEqual(words(table('Comments'), /`ai:([a-z]+)/g).filter(name => name !== 'end'),
    names("(map car (remove (lambda (row) (memq (car row) '(words note draft))) ai-chat-markers))"));
  const settable = requests.match(/`ai:user` and `ai:topic` can set ([^:]*):/)![1];
  assert.deepEqual([...settable.matchAll(/`([a-z-]+)`/g)].map(m => m[1]).sort(), names("(map car (filter (lambda (row) (memq 'comment row)) ai-chat-settings))"));
});
