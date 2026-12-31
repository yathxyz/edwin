// A conversation from the first key to the last in a file that is in no project, through an account whose token has run out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { accountToken, startAi, until } from './ai-fixture.mts';
import type { Exchange } from './ai-fixture.mts';
import type { Msg } from './edit-client.mts';

const said = (x: Exchange) => x.body.input.filter((m: Msg) => m.content).map((m: Msg) => [m.role, m.content[0].text]);

test('send, watch it come, go on, answer a tool, save, open again and send', async t => {
  const ai = await startAi({ accounts: { 'openai-codex': { type: 'oauth', access: accountToken('old'), refresh: 'old-refresh', expires: Date.now() - 1000 } },
    init: `(ai-make-tool 'note_down :description "Write a line into the notes" :args '((line . string)) :tier 'write :run (lambda (line) "noted"))
      (set! ai-chat-save-state #t)` });
  t.after(() => ai.stop());
  const { Ed, E, provider } = ai, auth = path.join(ai.dir.dirs.home, '.pi/agent/auth.json');
  const letters = path.join(ai.dir.root, 'letters'), file = path.join(letters, 'letter.md');
  fs.mkdirSync(letters);
  fs.writeFileSync(file, 'Dear Mara,\nshorten this');
  const keys = (...all: string[]) => { for (const key of all) Ed.feedKey(key); };
  const type = (text: string) => keys(...[...text].map(c => (c === ' ' ? 'SPC' : c === '\n' ? 'RET' : c)));
  const ready = () => until(() => ai.frame('(ai-chat-state)').name === 'ready', 'the end of the answer');
  const visit = async () => {
    ai.frame(`(find-file ${JSON.stringify(file)})`);
    await until(() => E.current.file === file || E.current.name === 'letter.md', 'the file');
    await Ed.whenIdle();
    ai.frame('(goto-char (point-max))');
    keys('ESC', 'A');
  };
  await visit();

  let asked = provider.next();
  keys('C-c', 'i');
  const first = await asked;
  assert.deepEqual(provider.renewed, ['old-refresh'], 'renewed before the request');
  assert.equal(first.authorization, `Bearer ${accountToken('new')}`);
  assert.equal(JSON.parse(fs.readFileSync(auth, 'utf8'))['openai-codex'].refresh, 'new-refresh');
  assert.deepEqual(said(first), [['user', 'Dear Mara,\nshorten this']]);
  first.text('Dear Mara, ');
  await until(() => E.current.text.endsWith('shorten this\n\nDear Mara, '), 'the first part');
  first.text('all is well.').end();
  await ready();
  assert.equal(E.current.text.trimEnd(), 'Dear Mara,\nshorten this\n\nDear Mara, all is well.');

  ai.frame("(begin (goto-char (point-max)) (setq-local ai-chat-tools '(note_down)))");
  type('\n\nNote it down.');
  asked = provider.next();
  keys('C-c', 'i');
  const second = await asked;
  assert.equal(second.authorization, `Bearer ${accountToken('new')}`);
  assert.deepEqual(said(second).slice(-3), [['user', 'Dear Mara,\nshorten this'], ['assistant', 'Dear Mara, all is well.'], ['user', 'Note it down.']]);
  asked = provider.next();
  second.call('a', 'note_down', { line: 'all is well' }).end('tools');
  await until(() => /M-x ai-review-tool/.test(E.echo), 'the question before the tool runs');
  assert.equal(provider.requests.length, 2);
  keys('<cmd:ai-review-tool>');
  await until(() => E.mini, 'the review');
  type('yes\n');
  const told = await asked;
  assert.equal(told.body.input.at(-1).output, 'noted');
  told.text('It is noted.').end();
  await ready();
  assert.deepEqual(provider.renewed, ['old-refresh'], 'renewed once');

  ai.frame('(save-buffer)');
  await until(() => /^Wrote /.test(E.echo), 'the save');
  assert.match(fs.readFileSync(file, 'utf8'), /noted/);
  ai.frame('(kill-buffer (current-buffer))');
  await Ed.whenIdle();
  await visit();
  ai.frame('(begin (goto-char 1) (search-forward "It is noted."))');
  type('\n\nThanks.');
  asked = provider.next();
  keys('C-c', 'i');
  const last = await asked;
  assert.deepEqual(said(last).slice(-3), [['user', 'Note it down.'], ['assistant', 'It is noted.'], ['user', 'Thanks.']]);
  last.text('Any time.').end();
  await ready();
});
