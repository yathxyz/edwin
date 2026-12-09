import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.SCHEME_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, keys, type, eval: ev } = await startEdwin({ mode, workers: false });

async function choose(command: string, query: string) {
  await keys(`<cmd:${command}>`);
  assert.ok(E.mini, command);
  await type(query);
  await keys('RET');
  assert.equal(E.mini, null, command);
}

test('find-file visits the selected saved file and consult-buffer reuses the live buffer', async () => {
  const origin = Ed.getBufferCreate('picker origin');
  Ed.setWindowBuffer(origin);
  Ed.Store.set('picker-saved.txt', 'saved contents');
  await choose('find-file', 'picker-saved.txt');
  const visited = E.current;
  assert.equal(visited.file, 'picker-saved.txt');
  assert.equal(visited.text, 'saved contents');
  Ed.setWindowBuffer(origin);
  await keys('<cmd:consult-buffer>');
  assert.ok(Ed.miniCandidates().includes('b picker-saved.txt'));
  assert.ok(!Ed.miniCandidates().includes('f picker-saved.txt'));
  await type('picker-saved.txt');
  await keys('RET');
  assert.equal(E.current, visited);
});

test('M-x passes the prefix, honors narrowing and read-only, and groups edits without moving the sibling window point', async () => {
  ev(`(switch-to-buffer "picker edit") (fundamental-mode) (evil-emacs-state)
      (insert "leftMIDDLEright") (narrow-to-region 5 11) (goto-char 6)
      (define-command (picker-double-insert count)
        (interactive "*p")
        (insert (make-string count #\\x)) (insert "!"))
      (split-window-below)`);
  const buffer = E.current, [first, second] = Ed.windowList();
  assert.equal(first.buffer, buffer);
  assert.equal(second.buffer, buffer);
  const sibling = first === E.sel ? second : first;
  sibling.pt = 4;
  ev('(set-buffer-read-only! #t)');
  await choose('execute-extended-command', 'picker-double-insert');
  assert.equal(buffer.text, 'leftMIDDLEright');
  assert.match(E.echo, /read.only/i);
  assert.equal(sibling.pt, 4);
  ev('(set-buffer-read-only! #f)');
  await keys('C-u M-x');
  assert.equal(E.mini?.prompt, 'C-u M-x ');
  await keys('C-a'); // Consume the recursive edit's initial prefix without inserting text.
  await type('picker-double-insert\n');
  assert.equal(buffer.text, 'leftMxxxx!IDDLEright');
  assert.equal(ev('(buffer-string)'), 'Mxxxx!IDDLE');
  assert.equal(sibling.pt, 4);
  await keys('<cmd:undo>');
  assert.equal(buffer.text, 'leftMIDDLEright');
  assert.deepEqual(ev('(vector (point-min) (point-max) (point))'), [5, 11, 6]);
  assert.equal(sibling.pt, 4);
});

test('recent-file uses visits rather than the saved-file inventory', async () => {
  Ed.Store.set('recent-visited.txt', 'visited');
  Ed.Store.set('recent-unvisited.txt', 'unvisited');
  const visited = ev('(find-file "recent-visited.txt")');
  ev('(kill-buffer (current-buffer))');
  await keys('<cmd:consult-recent-file>');
  const choices = Ed.miniCandidates();
  assert.equal(choices[0], 'recent-visited.txt');
  assert.ok(!choices.includes('recent-unvisited.txt'));
  await keys('RET');
  assert.equal(E.current.file, 'recent-visited.txt');
  assert.equal(E.current.text, 'visited');
  assert.notEqual(E.current, visited);
});

test('buffer and bookmark pickers select, reopen and forget a recorded file position', async () => {
  Ed.Store.set('bookmark-file.txt', 'first\nsecond\nthird');
  ev('(find-file "bookmark-file.txt") (goto-char 8)');
  await choose('bookmark-set', 'record-second-line');
  await choose('switch-to-buffer', 'new-bookmark-window-buffer');
  assert.equal(E.current.name, 'new-bookmark-window-buffer');
  ev('(kill-buffer "bookmark-file.txt")');
  await choose('bookmark-jump', 'record-second-line');
  assert.equal(E.current.file, 'bookmark-file.txt');
  assert.equal(ev('(point)'), 8);
  await choose('bookmark-delete', 'record-second-line');
  await keys('<cmd:bookmark-jump>');
  assert.ok(!Ed.miniCandidates().includes('record-second-line'));
  await keys('C-g');
});

test('cooperative Scheme gets the buffer, not the Promise, from an alternate file visitor', async t => {
  const expected = Ed.getBufferCreate('alternate visited file');
  t.mock.method(Ed.hooks, 'findDirectory', (name: string) =>
    name === 'alternate' ? () => Promise.resolve(expected) : () => null);
  const find = ev('(lambda () (vector (find-file "alternate") (find-file "missing-alternate")))');
  assert.deepEqual(await Ed.callWithEditorIO(find, []), [expected, false]);
});

test('an unsupported listed-file backend cannot route a visit to edwind', t => {
  const files = Ed.host.files;
  Ed.host.files = { resolve: (name: string) => name };
  t.after(() => { Ed.host.files = files; });
  let visits = 0;
  t.mock.method(Ed.sync, 'visit', async () => { visits++; return false; });
  assert.throws(() => ev('(%visit-listed-file "/local/entry.txt" "unknown")'), /listed.file backend/i);
  assert.equal(visits, 0);
});
