import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.SCHEME_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 10 }), draw() {} } });

function show(name: string, text: string) {
  Ed.deleteOtherWindows();
  const b = Ed.getBufferCreate(name);
  Ed.setWindowBuffer(b);
  b.text = text;
  ev('(fundamental-mode) (evil-emacs-state)');
  return b;
}

async function open(command: string, prompt: string) {
  await keys(`<cmd:${command}>`);
  assert.equal(E.mini?.prompt, prompt);
}

test('consult-line defaults to point’s numbered line, previews a match, and quits without changing the saved view', async () => {
  const lines = Array.from({ length: 32 }, (_, i) => `filler ${i + 1}`);
  lines[3] = '\t ';
  lines[8] = 'starting line';
  lines[25] = '\t  preview target';
  const text = lines.join('\n'), b = show('line preview', text);
  const at = (line: number) => b.rope.lineStart(line);
  b.pt = at(9) + 4;
  ev('(split-window-right) (set-buffer-read-only! #t)');
  const selected = E.sel, sibling = Ed.windowList().find((w: unknown) => w !== selected);
  selected.start = at(7);
  sibling.pt = at(2) + 2;
  sibling.start = 0;
  Ed.render();
  const saved = [b.pt, selected.start, sibling.pt, sibling.start];

  await open('consult-line', 'Go to line: ');
  const choices: string[] = Ed.miniCandidates();
  assert.equal(choices[0], ' 9 starting line');
  assert.equal(choices.length, 31, 'whitespace-only lines do not appear');
  assert.ok(choices.includes('26 \t  preview target'));
  await type('preview target');
  assert.equal(b.pt, at(26), 'preview shows the beginning, not the first nonblank character');
  assert.ok(selected.start >= at(20), 'preview scrolls the selected view');
  await keys('C-g');
  assert.deepEqual([b.pt, selected.start, sibling.pt, sibling.start], saved);
  assert.equal(E.current, b);

  await open('consult-line', 'Go to line: ');
  await type('preview target\n');
  assert.equal(b.pt, at(26) + 3);
  assert.equal(sibling.pt, saved[2]);
  assert.equal(sibling.start, saved[3]);
  assert.equal(b.text, text);
});

test('consult-line uses absolute line numbers without widening a narrowed buffer', async () => {
  const b = show('narrowed line preview', 'before\n  accessible target\nafter');
  ev('(narrow-to-region 9 23)');
  await open('consult-line', 'Go to line: ');
  assert.ok(Ed.miniCandidates().includes('2   accessible target'));
  await type('accessible target\n');
  assert.equal(b.pt, 9);
  assert.deepEqual(ev('(vector (point-min) (point-max))'), [9, 23]);
});

test('consult-imenu can select a repeated heading even when its numbered label collides with a title', async () => {
  const text = '# Repeated\n# Repeated <3>\n# Repeated\n' + 'tail\n'.repeat(16);
  const b = show('heading labels', text);
  ev('(markdown-mode) (evil-emacs-state)');
  await open('consult-imenu', 'Go to heading: ');
  const choices: string[] = Ed.miniCandidates();
  assert.deepEqual(choices, ['Repeated', 'Repeated <3>', 'Repeated <4>']);
  await type('Repeated <4>\n');
  assert.equal(b.pt, b.rope.lineStart(3));
  assert.equal(E.sel.start, b.pt, 'accepting puts the heading at the top of the selected window');
});
