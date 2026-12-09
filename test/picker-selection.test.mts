import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.SCHEME_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, host, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
ev('(set! corfu-auto #f)');
afterEach(async () => { if (E.mini) await keys('C-g'); });

function show(name: string, text = '') {
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b);
  b.text = text; b.pt = 0;
  ev('(evil-emacs-state)');
  return b;
}

async function select(command: string, query: string, expected: string) {
  await keys(`<cmd:${command}>`);
  assert.ok(E.mini);
  await type(query);
  assert.equal(Ed.miniCandidates()[E.mini.index], expected);
}

test('consult-buffer refuses a vanished tagged row but still creates a literal name', async () => {
  const origin = show('consult selection origin');
  const target = 'disappearing-consult-target';
  Ed.getBufferCreate(target);
  await select('consult-buffer', target, 'b ' + target);
  L.call('kill-buffer', [target]);
  await keys('RET');
  assert.equal(E.current.name, origin.name);
  assert.equal(Ed.getBuffer(target), null);
  assert.match(E.echo, /buffer.*(gone|no longer|not live)/i);

  await keys('<cmd:consult-buffer>');
  await type('new-literal-picker-buffer');
  await keys('M-RET');
  assert.equal(E.current.name, 'new-literal-picker-buffer');
});

test('palette does not redisplay a killed buffer, even if its name was reused', async () => {
  const origin = show('palette selection origin');
  const target = 'disappearing-palette-target';
  const killed = Ed.getBufferCreate(target);
  await select('command-palette', 'b:' + target, 'b:' + target);
  L.call('kill-buffer', [killed]);
  const replacement = Ed.getBufferCreate(target);
  await keys('RET');
  assert.equal(E.current === origin, true);
  assert.equal(Ed.getBuffer(target) === replacement, true);
  assert.match(E.echo, /buffer.*(gone|no longer|not live)/i);
});

test('a refresh keeps the same key and leaves no selection when that key disappears', async () => {
  show('refresh selection origin');
  let rows = ['alpha selected', 'alpha other'], accepted: string | undefined;
  L.CMD('selection-refresh-fixture', '', '', 'Read a changing table.', async () => {
    accepted = await Ed.readMini('Refresh selection: ', '', () => rows, { require: true, keepOrder: true });
    return false;
  });
  await keys('<cmd:selection-refresh-fixture>');
  assert.equal(Ed.miniCandidates()[E.mini.index], 'alpha selected');
  rows = ['alpha added', ...rows];
  Ed.refreshMini();
  assert.equal(Ed.miniCandidates()[E.mini.index], 'alpha selected');
  rows = ['alpha added', 'alpha other'];
  Ed.refreshMini();
  assert.ok(Ed.miniView().items.every((row: { sel: boolean }) => !row.sel));
  await keys('RET');
  assert.equal(accepted, undefined);
  assert.equal(E.mini?.prompt, 'Refresh selection: ');
  await keys('C-n RET');
  assert.equal(accepted, 'alpha added');
});

for (const [command, label, content] of [
  ['consult-line', '1 outside-target', 'outside-target\ninside text\n'],
  ['consult-imenu', 'outside-target', '(define outside-target 1)\n(define inside 2)\n'],
]) test(`${command} offers an inaccessible row but clamps the preview without widening`, async () => {
  const b = show(`narrow-${command}.txt`, content);
  if (command === 'consult-imenu') ev('(scheme-mode)');
  const start = content.indexOf('\n') + 1;
  ev(`(narrow-to-region ${start + 1} ${content.length + 1}) (goto-char ${start + 3}) (set-buffer-read-only! #t)`);
  await select(command, 'outside-target', label);
  assert.equal(b.pt, start, 'preview clamps to point-min');
  await keys('C-g');
  assert.deepEqual(ev('(vector (point) (point-min) (point-max))'), [start + 3, start + 1, content.length + 1]);
  assert.equal(b.text, content);
});

test('M-x drops a removed command when ranking a new query', async () => {
  show('commands selection origin');
  const name = 'picker-temporary-mx-action';
  L.CMD(name, '', '', 'Temporary command.', () => false);
  await keys('<cmd:execute-extended-command>');
  assert.ok(Ed.miniCandidates().includes(name));
  L.set(name, false);
  await type(name);
  assert.ok(!Ed.miniCandidates().includes(name));
});

test('bookmark-jump displays an updated destination before jumping to it', async () => {
  const b = show('bookmark selection origin', 'abcdefghi');
  ev('(bookmark-set "mutable-picker-bookmark")');
  await select('bookmark-jump', 'mutable-picker-bookmark', 'mutable-picker-bookmark');
  const table = JSON.parse(host.storage.get('edwin:bookmarks') ?? '{}');
  table['mutable-picker-bookmark'].pt = 5;
  host.storage.set('edwin:bookmarks', JSON.stringify(table));
  const annotation = Ed.miniView().items.find((row: { label: string }) => row.label === 'mutable-picker-bookmark')?.ann;
  assert.match(annotation ?? '', / L5$/);
  await keys('RET');
  assert.equal(b.pt, 5);
});

test('recent-file still visits a missing path as an unsaved buffer', async () => {
  show('recent selection origin');
  const name = 'missing-recent-picker.txt';
  Ed.Store.set(name, 'contents');
  L.call('find-file', [name]);
  L.call('kill-buffer', [E.current]);
  Ed.Store.del(name);
  await select('consult-recent-file', name, name);
  await keys('RET');
  assert.equal(E.current.file, name);
  assert.equal(E.current.text, '');
  assert.equal(Ed.Store.get(name), null);
});

test('quitting the second prompt does not roll back a completed project switch', async t => {
  show('project selection origin');
  const root = L.get('project-root'), useTabs = L.get('project-switch-use-tabs');
  const path = 'cancel-second-picker/entry.txt';
  L.set('project-root', false); L.set('project-switch-use-tabs', false);
  Ed.Store.set(path, 'contents');
  t.after(() => { Ed.Store.del(path); L.set('project-root', root); L.set('project-switch-use-tabs', useTabs); });
  await keys('<cmd:project-switch-project>');
  await Ed.jobs.list().find((job: { name: string }) => job.name === 'Project folders').promise;
  await type('cancel-second-picker/');
  await keys('RET');
  assert.match(E.mini?.prompt ?? '', /^Find file in cancel-second-picker\//);
  await keys('C-g');
  assert.equal(E.mini, null);
  assert.equal(L.get('project-root'), 'cancel-second-picker/');
});
