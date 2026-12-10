import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { syncProject } from './lsp-sync-project.mts';

const { Ed, E, L, put, server, sent, until, opened, command, close } = await syncProject();
after(close);
const keys = async (input: string) => {
  for (const k of Ed.kbd(input).split(' ')) Ed.feedKey(k);
  await Ed.whenIdle();
};
const body = '  # one\n  ## two\n# three', result = '  one\n  two\n# three';
const note = (body: string) => 'prose\n> ```python\n' + body.split('\n').map(s => '> ' + s).join('\n') + '\n> ```\n';

for (const focused of [false, true]) test(`${focused ? 'focused' : 'inline'}: gc never publishes a refused row; LSP sees the accepted body and its undo`, async () => {
  await Ed.lsp.shutdownAll();
  Ed.deleteOtherWindows(E.sel);
  Ed.lsp.define('comment-sync', ['python-mode'], [process.execPath, server]);
  const original = note(body), source = L.call('find-file', [put(`comment-${focused}.md`, original)]);
  const main = E.sel;
  source.pt = original.indexOf('# one');
  if (focused) await command('markdown-edit-code-body');
  const buffer = E.current, origin = E.sel;
  assert.equal(buffer === source, !focused);
  const sibling = Ed.splitWindow(origin, 'right');
  if (focused) L.evalText(`(narrow-to-region 1 ${body.indexOf('\n# three') + 1})`);
  sibling.pt = buffer.text.indexOf('two') + 1;
  await command('eglot');
  const session = Ed.lsp.sessionOf(buffer);
  assert.ok(session, E.echo);
  await Ed.lsp.ready(session);
  const doc = await opened('python');
  assert.equal(doc.text, body);
  const changes = () => sent('textDocument/didChange', doc.uri);
  const length = changes().length;
  const protect = (value: string) => {
    Ed.selectWindow(main);
    const p = original.indexOf('## two') + 1;
    L.evalText(`(put-text-property ${p} ${p + 2} 'read-only ${value})`);
    Ed.selectWindow(origin);
  };
  const toggle = async () => {
    buffer.pt = buffer.text.indexOf('# one');
    L.evalText('(evil-normal-state)');
    await keys('2 g c c');
  };
  protect('#t'); await toggle();
  assert.match(E.echo, /read.only/i);
  assert.equal(source.text, original);
  assert.equal(changes().length, length);
  protect('#f'); await toggle();
  assert.equal(source.text, note(result), E.echo);
  assert.equal(sibling.buffer.text.slice(sibling.pt - 1, sibling.pt + 2), 'two');
  await until(() => changes().at(-1)?.contentChanges?.[0]?.text === result, 'commented body publication');
  assert.deepEqual(changes().slice(length).flatMap(m => m.contentChanges?.map(c => c.text)), [result]);
  await command('undo'); assert.equal(source.text, original);
  await until(() => changes().at(-1)?.contentChanges?.[0]?.text === body, 'restored body publication');
});
