// Two views of an agent's session, Sections and Time line (scm/session-sections.scm, scm/session-timeline.scm), in both
// evaluators, over the repository's mock of Workbench's tree route. Made-up sessions only.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './agent-list-frame.mts';
import type { FakeTree } from './fake-agent-tree.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types

async function open(t: TestContext, mode: 'direct' | 'gen', fill: (tree: FakeTree) => void, cols = 100, before = '') {
  let tree!: FakeTree;
  const s = await setup(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); hub.report('o_h', { title: 'Look for icons' }); fill(tree); tree.head = { name: 'Page work', state: 'running', trail: [], ...tree.head }; }, cols);
  const { Ed, E, L } = s;
  t.after(() => { L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...E.buffers]) if (/^\*(?:Agent|Message|Entry|Combined|Sections|Two panes|Search first|Time line|Context)/.test(b.name)) Ed.retireOwnedBuffer(b, () => true); });
  const settle = async () => { for (let i = 0; i < 4; i++) await s.settle(); };
  const press = async (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true, undefined, true); await settle(); };
  const buffer = (name: RegExp) => E.buffers.find((b: Runtime) => name.test(b.name));
  const text = () => (E.current.text as string).split('\n').map(l => l.trimEnd()).join('\n').trim();
  const here = () => { const b = E.current; return (b.text as string).split('\n')[Ed.lineNoB(b, b.pt) - 1].trim(); };
  const go = async (needle: string) => {
    const i = (E.current.text as string).split('\n').findIndex(l => l.includes(needle)); assert.ok(i >= 0, `${needle} in\n${text()}`);
    E.current.pt = Ed.lineStartB(E.current, i + 1); L.evalText('(session--follow)'); await settle();
  };
  const entries = () => s.calls.filter(c => c[0] === 'agent-tree-entry').length;
  const beat = async () => { L.evalText('(session--beat)'); await settle(); };
  await s.open(); s.point(s.at('Page work'));
  if (before) L.evalText(`(begin (require 'session-model) ${before})`);
  await press('RET');
  L.evalText('(if session--timer (cancel-timer session--timer))'); // it would come between the steps of a test
  return { ...s, tree, settle, press, text, here, go, beat, buffer, entries };
}
const say = (tree: FakeTree, id: number, more: Record<string, unknown>) => { Object.assign(tree.node(id), more); return id; };
/** Two days' work: a question, a change with a failure on the way and a helper, and one that was stopped. */
function work(tree: FakeTree) {
  tree.you('What does the page do?'); tree.says('I look at it.'); say(tree, tree.tool('Read', 'page.ts', 'const page = 1;'), { files: ['page.ts'] }); tree.says('It shows **one** page.');
  tree.at += 3600_000;
  tree.you('Make the header smaller, but leave the letters as they are and look for an icon that goes with it while you are there');
  tree.says('I run the tests first.');
  tree.tool('Bash', 'npm test', 'ok 1 Error: header is too tall more words', true);
  tree.round(); tree.push('thought', 'Thinking', 'The header has a fixed height, so that is what has to change.');
  const edit = say(tree, tree.tool('Edit', 'Shrink it'), { files: ['page.css'], lines: [1, 1], entry: { purpose: 'Shrink it', changes: [{ path: 'page.css', how: 'changed', diff: '-h1 { height: 4em }\n+h1 { height: 2em }' }] } }); tree.result(edit, 'The file was updated');
  const made = say(tree, tree.tool('Write', 'icon.svg'), { files: ['icon.svg'], lines: [3, 0], entry: { changes: [{ path: 'icon.svg', how: 'new', diff: '+<svg>\n+  <path/>\n+</svg>' }] } }); tree.result(made, 'Written');
  tree.says('Now an icon.');
  const call = tree.tool('Agent', 'Look for icons'); tree.helper(call, 'Look for icons', { observed: 'o_h', state: 'done', took: 9000 }); tree.at += 8000; tree.result(call, 'The gear fits best.');
  tree.at += 4000; tree.round(); tree.tool('Bash', 'npm test', 'ok 1 ok 2');
  tree.tool('Bash', 'git commit -m "Make the header smaller"', '[main 1a2b3c4] Make the header smaller 2 files changed, 4 insertions(+), 1 deletion(-)');
  tree.says('The header is smaller now, and it has an icon.\n\nThe letters are as they were.');
  tree.at += 86400_000;
  tree.you('Now upload it'); tree.says('I look where it goes.'); tree.tool('Grep', 'upload', 'deploy.sh: upload');
  const stopped = tree.tool('Bash', 'sh deploy.sh'); tree.at += 5000; tree.result(stopped, ''); say(tree, stopped, { state: 'stopped' });
  tree.note('interruption', 'Interrupted', 'Interrupted');
  tree.note('compaction', 'Compacted', 'What was done so far: the header is smaller.\n\nWhat is left: the site.', { tokens: [180000, 21000] });
  tree.at = Date.now() - 100_000; tree.you('Put it on the site instead'); tree.says('I build it.'); tree.tool('Bash', 'npm run build');
}
function icons(tree: FakeTree) {
  tree.at = Date.parse('2026-01-05T10:00:15Z');
  tree.push('note', 'Task from the parent agent', 'Look for an icon that goes with a header', { note: 'task' }); tree.at -= 1000;
  tree.says('I look at what is there.'); tree.tool('Glob', 'icons/*.svg', 'gear.svg'); tree.tool('Bash', 'open gear.svg', 'no display', true); tree.says('The gear fits best.');
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: Sections sorts what came of a prompt by kind, the answer first`, async t => {
    const s = await open(t, mode, work); await s.go('Make the header'); const asked = s.entries(); await s.press('M-2');
    assert.match(s.E.current.name, /^\*Sections/); assert.match(s.here(), /10:00 {2}Make the header smaller/);
    assert.match(s.text(), /▸ 10:00 {2}Make the header smaller[^▸]*The header is smaller now, and it has an icon\./);
    await s.press('TAB');
    assert.match(s.text(), /▾ 10:00 {2}Make the header[^]*The letters are as they were\.\n[^]*Committed 1a2b3c4 Make the header smaller\n[^]*Changed 2 files\n[^]*page\.css {2}\+1 {2}−1\n[^]*icon\.svg {2}\+3\n[^]*Ran 2 commands[^]*1 helper\n[^]*Look for icons/);
    assert.equal(s.entries(), asked, 'what is closed is not asked for');
    await s.press('/', ...'fixed height', 'RET'); assert.match(s.here(), /The header has a fixed height/);
    await s.press('M-5'); assert.match(s.here(), /The header has a fixed height/); await s.press('M-2'); assert.match(s.here(), /The header has a fixed height/);
  });

  test(`${mode}: the time line has a bar for each prompt, and in an open one for each step, helper, failure and stopped call`, async t => {
    const s = await open(t, mode, work); icons(s.fake.trees.get('o_h')!);
    await s.go('Make the header'); const asked = s.entries(); await s.press('M-5');
    assert.match(s.here(), /^10:00 +28s {2}▸ Make the header smaller, but leave the +✗▆/);
    assert.match(s.text(), /\n10:00 +12s {2}▸ Now upload it +▆+·?\n[^]*▸ Put it on the site instead {2}running +▆+\n/);
    assert.equal(s.entries(), asked, 'what is closed is not asked for');
    await s.press('TAB');
    assert.match(s.text(), /▸ I run the tests first\. +✗\n +✗ Run npm test\n +1s {4}▸ The header has a fixed height, so that [^\n]*… +─+\n +4s {4}▸ Edit page\.css, icon\.svg +▆+\n +11s {4}▾ Now an icon\. +[─·]+\n +9s {6}▸ Look for icons/);
    await s.go('Look for icons'); await s.press('TAB');
    assert.match(s.text(), /▾ Look for icons {2}1 failed +[▆✗─]+\n +│ ▸ Task: Look for an icon[^]*│ ▸ I look at what is there\. [^]*│ +✗ Run open gear\.svg\n[^]*│ +The gear fits best\./);
    await s.go('Now upload'); await s.press('TAB'); await s.go('I look where'); await s.press('TAB');
    assert.match(s.text(), /▸ Run sh deploy\.sh {2}stopped +▆+\n +1s {6}Interrupted +·\n[^\n]*Compacted from 180k to 21k tokens: What [^\n]*…/);
    await s.press('M-3'); await s.press('M-5'); assert.match(s.here(), /I look where it goes/, 'back at the same place');
    await s.press('/', ...'fits best', 'RET'); assert.match(s.here(), /The gear fits best\.|Look for icons/);
    await s.press('ESC');
    s.tree.result(s.tree.rows.length, 'built'); s.tree.says('It is on the site.'); await s.beat();
    await s.go('Put it on'); assert.doesNotMatch(s.here(), /running/); await s.press('TAB'); assert.match(s.text(), /It is on the site\. +─/);
  });

  test(`${mode}: what is not read yet is a grey bar with what was counted, and is read when it is opened`, async t => {
    const s = await open(t, mode, work, 100, '(set! session--background 1) (set! session--page 6)');
    await s.press('M-5');
    assert.match(s.text(), /░ not read yet/); assert.match(s.text(), /▸ Make the header smaller, but leave the +░+\n[^\n]*1 failed\n +Edited 2 files, ran 3 commands, started 1 …\n/);
    await s.go('Make the header'); s.Ed.feedKey('TAB', true, undefined, true); await s.Ed.whenIdle();
    assert.match(s.text(), /▾ Make the header[^▸]*reading …\n/);
    await s.settle(); assert.match(s.text(), /▸ I run the tests first\./); assert.doesNotMatch(s.text(), /reading …/);
    assert.match(s.text(), /▸ Now upload it +░+\n/, 'the others stay as they are');
  });

  for (const cols of [60, 80, 110]) test(`${mode}: in a window ${cols} wide that is not the selected one the time line goes along, and draws nothing where the line is there`, async t => {
    const s = await open(t, mode, work, cols), { L } = s;
    await s.press('M-5'); await s.go('Make the header'); await s.press('TAB');
    for (const l of s.text().split('\n')) assert.ok(l.length < cols, l);
    const line = s.buffer(/^\*Time line/); await s.press('M-3');
    L.evalText(`(begin (delete-other-windows) (define line (find (lambda (s) (string-prefix? "*Time line" (buffer-name (ss-buffer s)))) session--states))
      (let ((here (selected-window))) (split-window-below) (other-window 1) (switch-to-buffer (ss-buffer line)) (select-window here))
      (define drawn 0) (define draw agent-tree-draw!) (set! agent-tree-draw! (lambda (blocks) (set! drawn (+ drawn 1)) (draw blocks)))
      (define (to text) (ss-follow! line (find (lambda (n) (string-prefix? text (sn-text n))) (vector->list (session-order)))) drawn))`);
    const at = () => { const w = s.Ed.allWindows().find((w: Runtime) => w.buffer === line); return line.text.split('\n')[s.Ed.lineNoB(line, w.pt) - 1].trim(); };
    L.evalText('(to "I run the tests")'); assert.match(at(), /I run the tests first/); const before = Number(L.evalText('drawn'));
    assert.equal(Number(L.evalText('(to "Now an icon")')), before); assert.match(at(), /Now an icon/);
    L.evalText('(to "sh deploy")'); assert.match(at(), /Run sh deploy\.sh/); assert.match(s.E.current.name, /^\*Two panes/);
    L.evalText('(set! agent-tree-draw! draw)');
  });
}
