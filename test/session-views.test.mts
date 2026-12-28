// An agent's session in its views (scm/session-*.scm), in both evaluators, over the repository's mock of Workbench's tree
// route. Made-up sessions only.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { after, setup } from './agent-list-frame.mts';
import type { FakeAgentHub } from './fake-agent-hub.mts';
import type { FakeTree } from './fake-agent-tree.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types

async function open(t: TestContext, mode: 'direct' | 'gen', fill: (tree: FakeTree, hub: FakeAgentHub) => void, cols?: number) {
  const s = await setup(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); fill(tree, hub); tree.head = { ...tree.head, name: 'Page work', state: 'running', trail: [] }; }, cols);
  const { Ed, E, L } = s;
  after(t, () => { L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...E.buffers]) if (/^\*(?:Agent|Message|Entry|Session|Sections|Two panes|Search first|Time line|Context)/.test(b.name)) Ed.retireOwnedBuffer(b, () => true); });
  const settle = async () => { for (let i = 0; i < 4; i++) await s.settle(); };
  const press = async (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true, undefined, true); await settle(); };
  const trim = (text: string) => text.split('\n').map(l => l.trimEnd()).join('\n').trim();
  const text = () => trim(E.current.text as string), buffer = (name: string) => E.buffers.find((b: Runtime) => b.name.startsWith(`*${name}`));
  const reader = () => trim(buffer('Entry')?.text ?? '');
  const here = () => { const b = E.current; return (b.text as string).split('\n')[Ed.lineNoB(b, b.pt) - 1].trim(); };
  const go = async (needle: string) => {
    const i = (E.current.text as string).split('\n').findIndex(l => l.includes(needle)); assert.ok(i >= 0, `${needle} in\n${text()}`);
    E.current.pt = Ed.lineStartB(E.current, i + 1); L.evalText('(session--follow)'); await settle();
  };
  const beat = async () => { L.evalText('(session--beat)'); await settle(); };
  const shown = () => Array.from(Ed.windowList() as Runtime[], w => /\w[\w ]*/.exec(w.buffer.name)![0]);
  await s.open(); s.point(s.at('Page work')); await press('RET');
  if (L.evalText('(bound? (quote session--timer))')) L.evalText('(if session--timer (cancel-timer session--timer))'); // it would come between the steps of a test
  return { ...s, settle, press, text, reader, buffer, here, go, beat, shown };
}
/** A day's work: a question, a change with a failure on the way, and what still runs. */
function work(tree: FakeTree) {
  tree.you('What does the page do?'); tree.says('I look at it.'); tree.tool('Read', 'page.ts', 'const page = 1;'); tree.says('It shows **one** page.');
  tree.you('Make the header smaller'); tree.says('I run the tests first.');
  tree.tool('Bash', 'npm test', 'ok 1\nError: header is too tall\nmore words', true);
  const edit = tree.tool('Edit', 'page.css'); Object.assign(tree.node(edit), { files: ['page.css'], lines: [1, 1], entry: { purpose: 'Shrink it', changes: [{ path: 'page.css', how: 'changed', diff: '-h1 { height: 4em }\n+h1 { height: 2em }' }] } }); tree.result(edit, 'The file was updated');
  tree.says('The header is smaller now.');
}

/** What a session can hold besides: a compaction, a helper, thinking, a call that was stopped, an interruption, and work going on. */
function more(tree: FakeTree, hub: FakeAgentHub) {
  tree.note('compaction', 'Compacted', 'What was said so far, in short', { tokens: [150000, 12000] });
  tree.you('Look at the other pages'); tree.push('thought', 'Thinking', 'Which pages are there?'); tree.says('A helper looks.');
  const call = tree.tool('Agent', 'Look at every page'); tree.helper(call, 'a_1', { says: 'Look at every page' });
  const sub = hub.report('o_x/a_1', { title: 'helper' }); sub.you('Look at every page'); sub.tool('Bash', 'ls', 'a\nb'); sub.says('There are two.');
  tree.node(tree.tool('Bash', 'sleep 100')).state = 'stopped'; tree.note('interruption', 'Interrupted', '');
  tree.you('Go on'); tree.says('I go on.'); tree.tool('Bash', 'npm run build');
}

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: a session opens in Session: the prompts with what came of each, and the whole entry beside them`, async t => {
    const s = await open(t, mode, work);
    assert.deepEqual(s.shown(), ['Session', 'Entry']);
    assert.equal(s.here(), '▾ 09:00 Make the header smaller');
    assert.equal(s.text(), `▸ 09:00 What does the page do?
     4s It shows one page.

▾ 09:00 Make the header smaller
▾ I run the tests first.
✗   Run   npm test
    Edit  page.css
  The header is smaller now.`);
    assert.match(s.reader(), /^You {2}09:00\n\nMake the header smaller\n\nAgent {2}09:00 · Edited 1 file, ran 1 command {2}6s · 1 failed\n\nThe header is smaller now\.$/);
    await s.go('npm test');
    assert.equal(s.reader(), 'Run\n09:00 · 1s · failed\n\n$ npm test\n\nok 1\nError: header is too tall\nmore words');
    await s.go('page.css');
    assert.equal(s.reader(), 'Edit  Shrink it\n09:00 · 1s · +1 −1\n\n-h1 { height: 4em }\n+h1 { height: 2em }');
    await s.go('What does'); await s.press('TAB');
    assert.match(s.text(), /^▾ 09:00 What does the page do\?\n▾ I look at it\.\n {4}Read {2}page\.ts\n {2}It shows one page\.\n/);
    await s.press(']', 'e'); assert.equal(s.here(), '✗   Run   npm test', ']e goes to the failure');
    await s.press('[', 'q'); assert.equal(s.here(), '▾ 09:00 Make the header smaller');
    await s.press(']', 'd'); assert.equal(s.here(), 'Edit  page.css');
    await s.press('q'); assert.equal(s.E.current, s.list(), 'q goes back to where it was opened from');
  });

  test(`${mode}: a helper, thinking, a compaction and what was interrupted are said, and new work comes in while the list stands open`, async t => {
    const s = await open(t, mode, (tree, hub) => { work(tree); more(tree, hub); }), tree = s.fake.trees.get('o_x')!;
    assert.match(s.text(), /▸ 09:00 Look at the other pages\n {5}5s Interrupted\n {8}1 command, 1 helper\n\n▾ 09:00 Go on ◩ running\n▾ I go on\.\n {4}Run {3}npm run build ◩ running$/);
    await s.go('Look at the other'); await s.press('TAB');
    assert.match(s.text(), /▾ 09:00 Look at the other pages\n {2}Thought Which pages are there\?\n▾ A helper looks\.\n▸ {3}├─ Helper Look at every page ◩ running\n {4}Run {3}sleep 100 stopped\n {2}Interrupted\n/);
    assert.match(s.reader(), /\n\nInterrupted$/);
    await s.go('Look at every page'); assert.match(s.reader(), /^Helper {2}Look at every page\n09:00 · running\n\nLook at every page\n\nTAB in the list shows what it did\.$/);
    await s.press('TAB'); assert.match(s.text(), /▾ {3}├─ Helper Look at every page ◩ running\n {6}Run {3}ls\n {6}There are two\.\n/);
    await s.go('sleep 100'); assert.equal(s.reader(), 'Run\n09:00 · stopped\n\n$ sleep 100');
    await s.go('Make the header'); await s.press('TAB'); await s.go('Compacted'); assert.match(s.reader(), /What was said so far, in short$/);
    await s.press('G'); assert.equal(s.here(), 'Run   npm run build ◩ running');
    tree.result(tree.rows.length, 'built'); tree.says('It is built.'); await s.beat();
    assert.equal(s.here(), 'It is built.', 'who stands on the last line stays on it'); assert.equal(s.reader(), 'Agent  09:00\n\nIt is built.');
    await s.go('npm test'); tree.you('Thank you'); tree.says('You are welcome.'); await s.beat();
    assert.equal(s.here(), '✗   Run   npm test', 'and who reads elsewhere is left alone'); assert.match(s.text(), /▾ 09:00 Thank you\n {2}You are welcome\.$/);
  });

  test(`${mode}: the search keeps what matches, with the line that has it from its beginning, and ESC gives everything back`, async t => {
    const s = await open(t, mode, tree => { tree.you('A long line'); tree.tool('Bash', 'cat log', `The log says ${'word '.repeat(60)}needle and more`); work(tree); });
    await s.go('What does'); await s.press('/', ...'too tall'); assert.match(s.buffer('Session').text, /^\/ too tall · 1 of \d+ entries, under 1 prompt *\n[^]*✗ Run {3}Error: header is too tall/);
    await s.press('RET'); assert.equal(s.here(), '✗ Run   Error: header is too tall'); assert.match(s.reader(), /header is too tall/);
    await s.press('ESC'); assert.doesNotMatch(s.text(), /too tall/); assert.equal(s.here(), '✗   Run   npm test');
    await s.press('g', 'r'); assert.equal(s.here(), '✗   Run   npm test', 'reading again keeps the place');
    await s.go('A long line'); await s.press('TAB'); await s.go('cat log'); await s.press('/', ...'needle', 'RET');
    assert.match(s.here(), /^Read {2}The log says … word word needle and more$/);
  });

  test(`${mode}: the entry has a window of its own that goes with the list and can be closed`, async t => {
    const s = await open(t, mode, tree => { work(tree); tree.head = { ...tree.head, can: { message: true, fork: true, raw: true, live: true }, lacks: [{ what: 'thinking', why: 'Its thinking is not saved.' }] }; tree.forks = true; });
    assert.match(s.reader(), /Its thinking is not saved\.$/);
    s.L.evalText('(let ((w (find (lambda (w) (not (eq? w (selected-window)))) (window-list)))) (select-window w) (delete-window))'); await s.settle();
    await s.go('npm test'); assert.deepEqual(s.shown(), ['Session'], 'closed by hand it stays closed');
    await s.press('RET'); assert.deepEqual(s.shown(), ['Session', 'Entry']); assert.match(s.E.current.name, /^\*Entry/); assert.match(s.reader(), /\$ npm test/);
    await s.press('q'); assert.match(s.E.current.name, /^\*Session/);
    for (const key of ['J', '?']) { await s.press(key); assert.equal(s.shown().length, 1); await s.press('q'); assert.deepEqual(s.shown(), ['Session', 'Entry']); assert.equal(s.here(), '✗   Run   npm test'); }
    await s.press('P'); assert.match(s.E.current.name, /^\*Message to/); await s.press('C-c', 'C-k'); assert.match(s.E.current.name, /^\*Session/);
    await s.go('What does'); await s.press('F'); assert.equal(s.text(), 'What does the page do?', 'the first prompt of a new session');
    assert.match(s.buffer('Session').text, /^╰──▸ a new session starts here[^\n]*\n▸ 09:00 What does/); assert.deepEqual(s.shown().slice(0, 2), ['Session', 'Entry']);
  });

  test(`${mode}: p goes between one pane and two, a narrow frame has one, and what is read there takes the list's place`, async t => {
    const s = await open(t, mode, work);
    await s.go('npm test'); await s.press('p'); assert.deepEqual(s.shown(), ['Session']); assert.equal(s.here(), '✗   Run   npm test');
    await s.press('RET'); assert.deepEqual(s.shown(), ['Entry']); assert.match(s.text(), /^Run\n[^]*\$ npm test/);
    await s.press('C-j'); assert.match(s.text(), /^Edit {2}Shrink it/); await s.press('C-k', '[', 'q'); assert.match(s.text(), /^You {2}09:00\n\nMake the header smaller/);
    await s.press('q'); assert.deepEqual(s.shown(), ['Session']); assert.equal(s.here(), '▾ 09:00 Make the header smaller', 'the list went with what was read');
    await s.press('t'); assert.deepEqual(s.shown(), ['Time line']); await s.press('t'); assert.deepEqual(s.shown(), ['Session']);
    await s.press('c'); assert.deepEqual(s.shown(), ['Context']); await s.press('q'); assert.deepEqual(s.shown(), ['Session']);
    await s.go('page.css'); await s.press('RET'); assert.match(s.text(), /^Edit {2}Shrink it/, 'RET reads the entry, whatever was there before'); await s.press('q');
    await s.press('q'); assert.equal(s.E.current, s.list()); await s.press('RET'); assert.deepEqual(s.shown(), ['Session'], 'one pane is kept');
    await s.press('t', 'p'); assert.deepEqual(s.shown(), ['Session', 'Time line'], 'what was in its place goes beside it');
    await s.press('q'); await s.press('RET'); assert.deepEqual(s.shown(), ['Session', 'Time line'], 'and is kept');
    const narrow = await open(t, mode, work, 70);
    assert.deepEqual(narrow.shown(), ['Session']); await narrow.go('npm test'); await narrow.press('RET'); assert.deepEqual(narrow.shown(), ['Entry']); await narrow.press('q');
    await narrow.press('p'); assert.match(narrow.E.echo, /too narrow for two panes/); assert.deepEqual(narrow.shown(), ['Session']);
  });

  test(`${mode}: t and c show the time line and the context beside the list, which go with it; again, and the entry is back at the place gone to`, async t => {
    const s = await open(t, mode, work), at = (name: string) => { const b = s.buffer(name), w = (s.Ed.windowList() as Runtime[]).find(w => w.buffer === b); return (b.text as string).split('\n')[s.Ed.lineNoB(b, w.pt ?? b.pt) - 1].trim(); };
    const line = (name: string) => Array.from(s.Ed.hooks.modeLine(s.buffer(name))).join(' | ');
    assert.equal(line('Session'), 'Page work | RET read · / narrow · ? keys'); assert.equal(line('Entry'), 'Entry | q back · t time line · c context · p one pane · r raw · C-j next · ? keys');
    await s.press('t'); assert.deepEqual(s.shown(), ['Session', 'Time line']); assert.match(s.E.current.name, /^\*Session/, 'point stays in the list');
    assert.match(line('Time line'), /^Time line[^|]* \| q back · t entry · c context · /);
    assert.match(at('Time line'), /Make the header smaller/); await s.go('npm test'); assert.match(at('Time line'), /npm test/); await s.go('What does'); assert.match(at('Time line'), /What does the page do/);
    await s.press('RET', 'RET'); await s.go('Make the header'); await s.press('c'); assert.deepEqual(s.shown(), ['Session', 'Context']);
    await s.press('t'); assert.deepEqual(s.shown(), ['Session', 'Time line']); await s.go('npm test');
    assert.match(s.E.current.name, /^\*Time line/); await s.press('[', 'q'); assert.match(s.here(), /Make the header smaller/);
    await s.press('t'); assert.deepEqual(s.shown(), ['Session', 'Entry']); assert.match(s.E.current.name, /^\*Entry/); assert.match(s.reader(), /^You {2}09:00\n\nMake the header smaller/);
    await s.press('q'); assert.equal(s.here(), '▾ 09:00 Make the header smaller');
    await s.press('t'); s.L.evalText('(define session-panes 1)'); s.L.evalText("(define session-beside 'context)"); await s.press('q', 'RET'); assert.deepEqual(s.shown(), ['Session'], 'init.scm wins');
    s.L.evalText('(define session-panes 2)'); await s.press('q', 'RET'); assert.deepEqual(s.shown(), ['Session', 'Context']);
  });

  test(`${mode}: the other views show the same session at the same place, and an older Workbench gets the tree`, async t => {
    const s = await open(t, mode, work);
    await s.go('npm test');
    await s.press('<cmd:session-show-3>'); assert.match(s.E.current.name, /^\*Two panes/); assert.equal(s.here(), '✗   Run   npm test');
    await s.press('<cmd:session-show-4>'); assert.match(s.E.current.name, /^\*Search first/); assert.match(s.here(), /Run npm test {2}1s {2}failed$/); assert.deepEqual(s.shown().length, 1);
    await s.press('<cmd:session-show-1>'); assert.match(s.E.current.name, /^\*Agent /); assert.match(s.text(), /✗ Bash: npm test/);
    await s.press('<cmd:session-show-7>'); assert.match(s.E.current.name, /^\*Session/);
    const old = await open(t, mode, tree => { work(tree); tree.old = true; });
    assert.match(old.E.current.name, /^\*Agent Page work/); assert.deepEqual(old.shown().length, 1);
  });

  test(`${mode}: a search looks in every word, and reads only the prompts with something in them`, async t => {
    const day = (everyWord: boolean) => (tree: FakeTree) => {
      tree.everyWord = everyWord;
      for (let i = 1; i <= 90; i++) { tree.you(`Prompt ${i}`); for (let j = 1; j <= 60; j++) tree.tool('Bash', `call ${i} ${j}`, i === 7 && j === 9 ? `${'x\n'.repeat(9000)}a pinecone lay there\n${'y\n'.repeat(9000)}` : 'ok'); tree.says(`Done ${i}`); }
    };
    const s = await open(t, mode, day(true)), request = s.owner.request; let pages = 0, searches = 0;
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('around=')) pages++; if (a[1].includes('in=all')) searches++; return request(...a); };
    await s.press('/', ...'pinecone', 'RET');
    assert.match(s.text(), /^\/ pinecone · 1 of \d+ entries, under 1 prompt/); assert.doesNotMatch(s.text(), /only the/); assert.match(s.text(), /call 7 9|a pinecone lay there/); assert.ok(pages <= 2, `${pages} pages`); assert.ok(searches <= 8, `${searches} searches`);
    assert.equal(s.L.evalText('(around-word "…in the morning and shade at noon. quincunx" 35 44)'), '…in the morning and shade at noon. quincunx', 'what fits is not shortened');
    await s.press('ESC', '/', ...'nowhere', 'RET'); assert.match(s.buffer('Session').text, /nothing matches/); assert.ok(pages <= 2, 'and what is not there needs no reading');
    const old = await open(t, mode, day(false)); await old.press('/', ...'Done 3', 'RET'); for (let i = 0; i < 9; i++) await old.settle();
    assert.match(old.text(), /Done 3$/m, 'a Workbench that cannot look for it: all is read here'); assert.match(old.text().replace(/\s+/g, ' '), /under 18 prompts; of long texts only the beginning was searched/);
    await old.press('ESC', '/', ...'is:run', 'RET'); for (let i = 0; i < 9; i++) await old.settle(); assert.match(old.text(), /of \d+ entries/); assert.doesNotMatch(old.text(), /beginning/, 'no such words where only a filter is asked for');
    await old.press('ESC', '/', ...'pinecone', 'RET'); for (let i = 0; i < 9; i++) await old.settle(); assert.match(old.text(), /nothing matches in what is here; of\s+long\s+texts that is the beginning/);
  });

  test(`${mode}: a word far in a long message is shown under it, a helper's row is not taken for one of the session, and a prompt that could not be read is asked for again`, async t => {
    const s = await open(t, mode, (tree, hub) => {
      tree.you('Start'); const call = tree.tool('Agent', 'Look around'); tree.helper(call, 'a_1', { says: 'Look around' });
      const sub = hub.report('o_x/a_1', { title: 'helper' }); sub.you('Look around'); for (let i = 0; i < 9; i++) sub.tool('Bash', `inner ${i}`, 'ok');
      tree.says(`${'long words '.repeat(200)}\nthen a pinecone fell, long ago\n${'and more '.repeat(200)}`); tree.you('And now?'); tree.says('Nothing.');
      for (let i = 0; i < 90; i++) { tree.you(`Prompt ${i}`); for (let j = 0; j < 60; j++) tree.tool('Bash', `call ${i} ${j}`, i === 30 && j === 3 ? `${'x\n'.repeat(9000)}a thistle` : 'ok'); }
    }), request = s.owner.request;
    s.L.evalText("(for-each (lambda (n) (when (sn-is? n 'helper) (sn-read-later n))) (vector->list (session-order)))"); await s.settle();
    await s.press('/', ...'pinecone', 'RET'); assert.match(s.text(), /^\/ pinecone · 1 of/); assert.match(s.text(), /then a pinecone fell/); assert.doesNotMatch(s.text(), /inner/);
    await s.press('ESC', '/', ...'long pinecone', 'RET'); assert.match(s.text(), /^\/ long pinecone · 1 of/); assert.match(s.text(), /then a pinecone fell/, 'also when another word is at its beginning');
    let failed = 0; s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('around=') && !failed++) throw new Error('gone for a moment'); return request(...a); };
    await s.press('ESC', '/', ...'thistle', 'RET'); for (let i = 0; i < 4; i++) { s.L.evalText('(session--tell! #f)'); await s.settle(); }
    assert.ok(failed > 1, `${failed} asked`); assert.match(s.text(), /^\/ thistle · 1 of/); assert.match(s.text(), /a thistle/);
  });

  test(`${mode}: of a long session only the prompts are read at first, and what is in one when it is opened`, async t => {
    const s = await open(t, mode, tree => { for (let p = 0; p < 90; p++) { tree.you(`Prompt ${p}`); for (let i = 0; i < 20; i++) { tree.says(`Step ${i}`); tree.tool('Bash', `run ${p} ${i}`, 'ok'); } tree.says(`Answer ${p}`); } });
    const read = () => Number(s.L.evalText('(vector-length (session-order))'));
    assert.ok(read() < 3300, `${read()} nodes`); assert.match(s.text(), /^▸ 09:00 Prompt 0\n[^\n]*Answer 0\n {8}20 commands\n/);
    for (let i = 0; i < 5; i++) await s.beat();
    const before = read();
    await s.press('g', 'g', 'TAB'); assert.match(s.text(), /^▾ 09:00 Prompt 0\n▾ Step 0\n {4}Run {3}run 0 0\n/); assert.ok(read() > before && read() < before + 700, `${before}, then ${read()}`);
    await s.press('/', ...'run 1 7', 'RET'); assert.match(s.text(), /run 1 7/, 'a search reads the rest');
  });
}
