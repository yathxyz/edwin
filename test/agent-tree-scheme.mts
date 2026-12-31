// An agent's history and the messages sent to it (scm/agent-tree.scm on src/agent-tree.ts), over the repository's mock of
// Workbench's tree and message routes. Made-up transcripts only. Each evaluator has a file and so a process of its own:
// Node 24.21 keeps the editor of every test until the end, and those of both together are more than its 4 GB.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { after, refused, setup } from './agent-list-frame.mts';
import type { FakeAgentHub } from './fake-agent-hub.mts';
import type { FakeTree } from './fake-agent-tree.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types

async function open(t: TestContext, mode: 'direct' | 'gen', fill: (hub: FakeAgentHub) => FakeTree, name = 'Page work') {
  const s = await setup(t, mode, hub => { const tree = fill(hub); tree.head = { name, state: 'running', trail: [], ...tree.head, ...(tree.head.name === 'Made up' ? { name } : {}) }; });
  const { Ed, E, L } = s;
  // Its timer and the watch of a message, which goes on asking while no hub answers, would keep the test's process running.
  after(t, () => { L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...E.buffers]) if (/^\*(?:Agent|Message) /.test(b.name)) Ed.retireOwnedBuffer(b, () => true); });
  const text = () => E.current.text as string, lines = () => text().split('\n').map(l => l.trimEnd());
  const press = async (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true, undefined, true); await s.settle(); await s.settle(); };
  const here = () => { const b = E.current; return lines()[Ed.lineNoB(b, b.pt) - 1]; };
  const find = async (words: string) => { await press('/', ...words); await press('RET'); };
  /** The nodes under the last turn heading, without its text. */
  const steps = () => lines().filter(l => /^ +[▸▾✗●◆◇?]/.test(l)).map(l => l.trim());
  const go = (needle: string) => { const i = lines().findIndex(l => l.includes(needle)); assert.ok(i >= 0, `${needle} in\n${text()}`); E.current.pt = Ed.lineStartB(E.current, i + 1); };
  const tick = async () => { L.evalText('(agent-tree--tick)'); for (let i = 0; i < 5; i++) await s.settle(); };
  L.evalText('(define (agent-history-open agent #!optional from) (agent-tree-open agent from))'); // the tree, not the view that comes first
  await s.open(); s.point(s.at(name)); await press('RET');
  assert.match(E.current.name, /^\*Agent /, E.echo);
  L.evalText('(cancel-timer agent-tree--timer)'); // On a slow machine it would come between the ticks of a test.
  return { ...s, text, lines, press, find, here, steps, go, tick, tree: () => L.evalText('(agent-tree--here)') as Runtime };
}
const long = (tree: FakeTree, turns: number, steps: number) => {
  for (let i = 1; i <= turns; i++) { tree.you(`Prompt ${i}`); for (let k = 1; k <= steps; k++) { tree.says(`Turn ${i} step ${k}`); tree.tool('Read', `file-${i}-${k}.ts`, `contents ${i} ${k}`); } }
};
/** Make the Nth page of one kind, turns if not told, fail once; gives the request that works. */
const failing = (s: Awaited<ReturnType<typeof open>>, n: number, of = 'children=') => {
  const request = s.owner.request; let page = 0;
  s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes(of) && ++page === n) { s.owner.request = request; throw new Error('a made-up fault'); } return request(...a); };
  return request;
};
/** The numbers of the lines that end with NAME and a number. */
const numbers = (s: Awaited<ReturnType<typeof open>>, name: string) => s.lines().map(l => new RegExp(`${name} (\\d+)$`).exec(l)?.[1]).filter(n => n).map(Number);
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

export function agentTreeTests(mode: 'direct' | 'gen') {
  test(`${mode}: a flat run of calls comes out as folded steps, and each opens to its calls, their input and output`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      tree.you('Make the header smaller');
      // As harnesses report it: three calls at once, then their three results.
      const together = (...calls: [string, string][]) => { tree.round(); const ids = calls.map(c => tree.tool(...c)); for (const id of ids) tree.result(id, `output of ${tree.node(id).says}`); };
      together(['Bash', 'sed -n 690,830p style.css'], ['Bash', 'sed -n 1,80p page.html'], ['Bash', 'sed -n 200,260p app.js']);
      together(['Read', 'a.ts'], ['Read', 'b.ts'], ['Read', 'a.ts'], ['Grep', 'header'], ['Grep', 'title']);
      together(['Bash', 'make page'], ['SendMessage', 'To checker: {"kind":"note"}']);
      tree.says('The header is smaller now.');
      return tree;
    });
    assert.deepEqual(s.steps(), ['▸ Read 3 times  5s', '▸ Read 2 files, searched 2 times  9s', '▸ Ran 1 command, messaged 1 agent  3s']);
    assert.doesNotMatch(s.text(), /tool_start|tool_end|\d{4}-\d\d-\d\dT|[{}]/);
    assert.equal(s.here().trim(), 'The header is smaller now.', 'opened at the newest entry');
    s.go('Read 3 times'); await s.press('TAB');
    assert.deepEqual(s.steps().slice(0, 5), ['▾ Read 3 times  5s', '▸ Bash: sed -n 690,830p style.css  3s', '▸ Bash: sed -n 1,80p page.html  3s', '▸ Bash: sed -n 200,260p app.js  3s', '▸ Read 2 files, searched 2 times  9s']);
    s.go('page.html'); await s.press('TAB');
    const at = s.lines().findIndex(l => l.includes('▾ Bash: sed -n 1,80p'));
    assert.deepEqual(s.lines().slice(at + 1, at + 3).map(l => l.trim()), ['Bash input: sed -n 1,80p page.html', 'output of sed -n 1,80p page.html']);
    await s.press('g', 'h'); assert.match(s.here(), /▾ Read 3 times/);
    await s.press('z', 'c'); assert.equal(s.steps().length, 3);
  });

  test(`${mode}: a long title takes more lines, and what stands behind it is not cut off`, async t => {
    const words = (n: number, w: string) => Array.from({ length: n }, (_, i) => `${w}${i + 1}`).join(' ');
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: words(30, 'name') });
      tree.head = { ...tree.head, name: words(30, 'name') };
      tree.you(words(30, 'word')); tree.says('Done.'); tree.you(words(400, 'much')); tree.says('Done too.'); tree.you('Short'); tree.says('Last.');
      return tree;
    }, 'name1');
    const flat = s.text().replace(/\s+/g, ' ');
    assert.ok(flat.includes(words(30, 'name')), 'the name is whole');
    assert.ok(flat.includes(words(30, 'word') + ' 1 entry'), 'the prompt is whole, and its count is seen');
    const at = s.lines().findIndex(l => l.includes('much1 ')), end = s.lines().findIndex(l => l.includes('…'));
    assert.equal(end - at, 3, 'a very long prompt takes four lines');
    assert.ok(flat.slice(flat.indexOf('…')).startsWith('… 1 entry'), flat);
  });

  test(`${mode}: a title of wide letters, one that fills its lines and an empty one keep to the window and their signs`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      tree.you(' '); tree.says('One.'); tree.you('字'.repeat(300)); tree.says('Two.'); tree.you('a'.repeat(900)); tree.says('Three.'); tree.you('Short'); tree.says('Last.');
      return tree;
    });
    const most = s.L.evalText('(agent-tree-columns)') as number, wide = (l: string) => [...l].reduce((n, c) => n + s.Ed.display.charWidth(c.codePointAt(0)!), 0);
    assert.deepEqual(s.lines().filter(l => wide(l) > most), []);
    assert.equal(s.lines().filter(l => l.endsWith('…')).length, 2, s.text());
    assert.equal(s.lines().filter(l => l.startsWith('▸')).length, 3, 'the empty prompt has its sign too');
  });

  test(`${mode}: a name cut to its most leaves no half of an emoji`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'n'.repeat(59) + '🙂 made up' });
      tree.head = { ...tree.head, name: 'n'.repeat(511) + '🙂 made up' };
      tree.you('Go');
      return tree;
    }, 'nnnn');
    assert.equal(s.E.current.name, `*Agent ${'n'.repeat(59)}*`);
    s.L.evalText("(define cut-page #f) (agent-read-later (agent-tree--agent (agent-tree--here)) '((children . 0)) (lambda (page) (set! cut-page page)))");
    await s.settle(); await s.settle();
    assert.equal((s.L.evalText('cut-page') as Runtime)[5][0], 'n'.repeat(511));
  });

  test(`${mode}: calls, failures and what the model had are cut at the window's edge in wide letters too`, async t => {
    const letters = ['漢字', '한글', 'かな', '🙂', 'plain '], long = (l: string) => l.repeat(200);
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' }); tree.forks = true;
      tree.head = { ...tree.head, name: long('漢字'), trail: [{ name: long('漢字'), observed: 'o_y' }] } as typeof tree.head;
      tree.you('Go');
      for (const l of letters) { tree.says(long(l)); tree.tool('Bash', long(l), long(l), true); }
      tree.says('Next.'); for (const l of letters) tree.tool('Read', l.repeat(12), 'fine');
      return tree;
    });
    const check = (columns: number) => assert.deepEqual(s.lines().filter(l => s.Ed.display.strWidth(l) > columns), []);
    const wide = s.L.evalText('(agent-tree-columns)') as number; assert.ok(wide > 150);
    check(wide);
    const cut = s.lines().filter(l => /Bash: .*…/.test(l));
    assert.equal(cut.length, letters.length, s.text());
    for (const l of cut) assert.ok(s.Ed.display.strWidth(l) >= wide - 6, `the line is filled: ${l}`);
    for (const l of letters) assert.ok(s.text().includes(`Read: ${l.repeat(12).trim()}  1s`), 'what fits is not cut');
    s.go('Next.'); await s.press('C'); assert.equal(s.E.current.name, '*Agent Context*', s.E.echo);
    check(s.L.evalText('(agent-tree-columns)') as number);
  });

  test(`${mode}: failures, questions and running calls are seen without opening anything`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      tree.you('Look around'); tree.says('Trying both.'); tree.tool('Bash', 'ls /one', 'fine'); tree.tool('Bash', 'ls /two', 'no such directory', true);
      tree.says('Which one?'); tree.tool('AskUserQuestion', 'Keep the old page?');
      tree.says('Meanwhile.'); tree.tool('Bash', 'make all');
      return tree;
    });
    assert.deepEqual(s.steps(), ['▸ Trying both.  Searched 2 times  3s  1 failed', '✗ Bash: ls /two  1s', '▾ Which one?', '? Keep the old page?', '▾ Meanwhile.', s.steps().at(-1)]);
    assert.match(s.steps().at(-1)!, /^● Bash: make all/);
    assert.match(s.text(), /^ +no such directory$/m);
  });

  test(`${mode}: what went wrong is read whole without opening, and says how to see the rest`, async t => {
    const words = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      tree.you('Go'); tree.says('Trying.'); tree.tool('Bash', 'make one', `error: ${words.slice(0, 170)} end`, true); tree.tool('Bash', 'make two', `error: ${words}`, true);
      tree.push('error', 'Error', `API error: ${words}`); tree.says('Done.'); return tree;
    });
    s.L.evalText('(split-window-right)'); s.L.evalText('(split-window-right)'); await s.press('r');
    const columns = s.L.evalText('(agent-tree-columns)') as number; assert.ok(columns < 80, `${columns} columns`);
    assert.deepEqual(s.lines().filter(l => s.Ed.display.strWidth(l) > columns), []);
    const flat = s.text().replace(/\s+/g, ' ');
    assert.ok(flat.includes(`error: ${words.slice(0, 170)} end`), s.text());
    assert.match(flat, /error: word0 [^…]*… \(TAB: the rest\)/); assert.match(flat, /✗ API error: word0 [^…]*… \(RET: all\)/);
    s.go('make two'); await s.press('TAB'); assert.match(s.text().replace(/\s+/g, ' '), /word79/);
  });

  test(`${mode}: of a failed call only the lines that say what went wrong are marked`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      tree.you('Go'); tree.says('Trying.'); tree.tool('Bash', 'make all', 'compiling a\ncompiling b\nb.c:3: Error: no such thing\nlinked a\n', true); tree.tool('Bash', 'gone', 'it went away', true); return tree;
    });
    const marked = (needle: string) => { const at = s.text().indexOf(needle), faces = s.E.current.textProperties.get('face') as { s: number; e: number; value: string }[]; assert.ok(at >= 0, needle); return faces.find(f => f.s <= at && at < f.e)?.value; };
    s.go('make all'); await s.press('TAB'); s.go('Bash: gone'); await s.press('TAB');
    assert.deepEqual(['compiling a\n', 'compiling b', 'b.c:3', 'linked a', 'it went away'].map(marked), ['dired-dim', 'dired-dim', 'ba-over', 'dired-dim', 'ba-over']);
  });

  test(`${mode}: titles, calls and output take the window, what was said keeps to 100 columns`, async t => {
    const words = 'plain words '.repeat(12).trim(), prose = 'plain words '.repeat(40).trim();
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); tree.you(words); tree.says('Reading.'); tree.tool('Bash', words, words); tree.you('Next'); tree.says(prose); return tree; });
    const width = (l: string) => s.Ed.display.strWidth(l) as number;
    assert.ok(s.lines().some(l => l.includes(`Prompt`) || l.includes(words)), 'the closed prompt is one line');
    assert.ok(s.lines().filter(l => /^ +plain words|▾ plain words/.test(l)).every(l => width(l) <= 100) && s.lines().filter(l => /plain words/.test(l)).length > 4, s.text());
    s.go(words); await s.press('TAB'); assert.ok(s.lines().some(l => l.includes(`Bash: ${words}`)), s.text());
    s.go('Bash:'); await s.press('TAB'); assert.ok(s.lines().some(l => l.trim() === words), 'a line of output is not broken');
  });

  test(`${mode}: structural keys move between nodes, open and close levels; a node is a text object`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); long(tree, 3, 3); return tree; });
    assert.match(s.here(), /Read: file-3-3/); await s.press('g', 'h'); assert.match(s.here(), /Turn 3 step 3/);
    await s.press('g', 'k'); assert.match(s.here(), /Turn 3 step 2/);
    await s.press('g', 'h'); assert.match(s.here(), /Prompt 3/);
    await s.press('g', 'k'); assert.match(s.here(), /▸ .*Prompt 2  6 entries|▸ .*Prompt 2  9 entries/);
    await s.press('g', 'l'); assert.match(s.here(), /Turn 2 step 1/);
    await s.press('2', 'g', 'j'); assert.match(s.here(), /Turn 2 step 3/);
    assert.match(s.here(), /▾/, 'its last step is open'); await s.press('l'); assert.match(s.here(), /▸ Read: file-2-3/);
    await s.press('h'); assert.match(s.here(), /Turn 2 step 3/); await s.press('h'); assert.match(s.here(), /▸ Turn 2 step 3/);
    await s.press('g', 'h', '<'); assert.match(s.here(), /▸ .*Prompt 2/);
    await s.press('>'); assert.match(s.here(), /▾ .*Prompt 2/); assert.match(s.text(), /▸ Turn 2 step 1/);
    await s.press('>'); assert.match(s.text(), /▾ Turn 2 step 1/);
    s.go('Turn 2 step 2'); await s.press('v', 'i', 'n', 'y');
    assert.match(String(s.L.evalText('(current-kill 0)')), /^ *▾ Turn 2 step 2\n$/);
    s.go('Turn 2 step 2'); await s.press('v', 'a', 'n', 'y');
    assert.match(String(s.L.evalText('(current-kill 0)')), /Turn 2 step 2\n +▸ Read: file-2-2.*\n$/);
    s.L.evalText('(agent-tree-reset-folds)'); assert.match(s.text(), /▾ Turn 3 step 3/);
    s.go('Turn 3 step 1'); await s.press('y'); assert.equal(s.L.evalText('(current-kill 0)'), 'Turn 3 step 1\n\nRead input: file-3-1.ts\n\ncontents 3 1');
    await s.press('?'); assert.match(s.text(), /^gh {2}C-M-u +up to the parent$/m); assert.match(s.text(), /^J +show its JSON record$/m);
  });

  test(`${mode}: S-TAB shows the prompts, their steps too, then every call, then all as at first; point stays on its node`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 3, 5); return tree; });
    const first = s.text(), count = (of: RegExp) => s.lines().filter(l => of.test(l)).length;
    s.go('Read: file-3-5'); await s.press('S-TAB');
    assert.deepEqual([count(/Prompt \d/), count(/step/), count(/file/)], [3, 0, 0]); assert.match(s.here(), /Prompt 3/); assert.equal(s.E.echo, 'Prompts only');
    tree.you('Prompt 4'); tree.says('Turn 4 step 1'); tree.tool('Read', 'file-4-1.ts', 'x'); await s.tick();
    assert.deepEqual([count(/Prompt \d/), count(/step/)], [4, 0], 'what comes is folded as the rest');
    await s.press('S-TAB'); assert.deepEqual([count(/▾ .*Prompt \d/), count(/▸ Turn \d step \d/), count(/file-/)], [4, 16, 0], s.text()); assert.equal(s.E.echo, 'Prompts with steps');
    s.go('Turn 2 step 2'); await s.press('TAB'); s.go('file-2-2'); await s.press('S-TAB');
    assert.deepEqual([count(/▾ Turn \d step \d/), count(/▸ Read: file-/)], [16, 16]); assert.match(s.here(), /file-2-2/); assert.equal(s.E.echo, 'Everything down to the calls');
    s.go('Prompt 4'); await s.press('S-TAB'); assert.equal(s.E.echo, 'Folded as at first'); assert.equal(count(/▾ .*Prompt \d/), 1); assert.match(s.here(), /Prompt 4/);
    await s.press('S-TAB', 'S-TAB'); s.go('Turn 1 step 3'); await s.press('TAB'); s.go('file-1-3'); await s.press('z', 'R', 'S-TAB', 'S-TAB');
    assert.equal(count(/file-/), 0); assert.match(s.here(), /Prompt 1/);
    await s.press('z', 'M'); assert.equal(count(/step/), 0); s.go('Prompt 1'); await s.press('TAB'); assert.equal(count(/▾ Turn 1 step 5/), 1, 'a turn opened then is folded inside as ever');
    assert.ok(first.includes('▾ Turn 3 step 5'));
  });

  test(`${mode}: 200 records arriving redraw only what changed, and the reader's place stays`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 30); return tree; });
    s.go('Turn 2 step 10'); await s.press('l'); await s.press('l');
    assert.match(s.here(), /Read: file-2-10/);
    const start = s.E.sel.start = s.Ed.lineStartB(s.E.current, 5), topLine = s.lines()[4];
    for (let i = 0; i < 20; i++) {
      for (let k = 0; k < 5; k++) { tree.says(`Late ${i} ${k}`); tree.tool('Read', `late-${i}-${k}`); }
      await s.tick();
      // Running calls whose shown time moves on meanwhile are drawn too.
      assert.ok(Number(s.L.get('agent-tree-written')) <= 20, `10 records wrote ${s.L.get('agent-tree-written')} nodes`);
      assert.match(s.here(), /▸ Read: file-2-10/);
    }
    assert.equal(s.E.sel.start, start); assert.equal(s.lines()[4], topLine);
    assert.match(s.Ed.modeLineText?.(s.E.sel) ?? s.L.evalText('(number->string (agent-tree--new (agent-tree--here)))'), /200/);
    s.L.evalText("(agent-tree-status! \"" + 'x'.repeat(511) + '😀")');
    assert.match(s.Ed.hooks.modeStatus(s.E.current, null), /x{511}$/, 'a status is cut at a whole character');
    // Nothing new: nothing is asked for again or drawn, but for the running calls when a second has passed.
    for (let i = 0; i < 10 && (i === 0 || s.L.get('agent-tree-written') !== 0); i++) await s.tick();
    assert.equal(s.L.get('agent-tree-written'), 0);
    await s.press('G'); assert.match(s.here(), /late-19-4/);
    tree.says('The very last'); await s.tick();
    assert.match(s.here(), /The very last/, 'point on the last node follows');
  });

  test(`${mode}: the history of an agent at rest is not laid out again until something changes`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 3); tree.head = { state: 'idle' }; return tree; });
    s.L.evalText('(define agent-tree-laid 0) (define lay-out agent-tree--layout) (set! agent-tree--layout (lambda x (set! agent-tree-laid (+ agent-tree-laid 1)) (apply lay-out x)))');
    const laid = async () => { const before = Number(s.L.get('agent-tree-laid')); await s.tick(); return Number(s.L.get('agent-tree-laid')) - before; };
    await s.tick(); for (let i = 0; i < 5; i++) assert.equal(await laid(), 0);
    tree.says('One more thing'); assert.equal(await laid(), 1); assert.match(s.text(), /One more thing/); assert.equal(await laid(), 0);
    tree.head = { ...tree.head, name: 'Other work' }; assert.equal(await laid(), 1); assert.match(s.text(), /Other work/); assert.equal(await laid(), 0);
    s.L.evalText('(agent-tree--day! (agent-tree--here) 0)'); assert.equal(await laid(), 1, 'times get their date when the day is over'); assert.equal(await laid(), 0);
    tree.head = { ...tree.head, state: 'running' }; assert.equal(await laid(), 1); assert.equal(await laid(), 1, 'the time of a running call moves on');
    tree.head = { ...tree.head, state: 'idle' }; assert.equal(await laid(), 1); assert.equal(await laid(), 0);
  });

  test(`${mode}: a new prompt keeps the turn being read open`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 6); return tree; });
    s.go('Turn 1 step 2'); tree.you('Another prompt'); tree.says('On it'); await s.tick();
    assert.match(s.here(), /Turn 1 step 2/); assert.match(s.text(), /▾ .*Prompt 1/); assert.match(s.text(), /On it/);
  });

  test(`${mode}: the message being read stays open when the next step comes; a closed one stays closed under point`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 2); tree.says('First line\n\nSecond part\n\nThird part'); return tree; });
    tree.tool('Read', 'a.ts', 'a'); await s.tick(); s.go('Second part'); tree.says('Next'); tree.tool('Read', 'b.ts', 'b'); await s.tick();
    assert.match(s.here(), /Second part/); assert.match(s.text(), /Third part/);
    s.go('Turn 1 step 1'); tree.says('More'); tree.tool('Read', 'c.ts', 'c'); await s.tick();
    assert.match(s.here(), /▸ Turn 1 step 1/); assert.doesNotMatch(s.text(), /file-1-1/);
  });

  test(`${mode}: a Workbench without messages is no notice over the history; context the harness put in is read on request`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' }); hub.messages.delete('o_x');
      tree.you('Go'); tree.push('note', 'Context', 'Words from elsewhere'); tree.says('Reading.'); return tree;
    });
    await s.tick(); await s.tick();
    assert.doesNotMatch(s.text(), /too old|cannot reach|from elsewhere/);
    await s.press('P'); assert.match(s.E.echo, /not found/, 'why is said when a message is asked for');
    s.go('Context (RET: read it)'); const lens = s.E.current; await s.press('RET'); assert.match(s.text(), /Words from elsewhere/);
    // What q leaves is not come back to by the next q.
    const left = s.E.current; await s.press('q'); assert.ok(s.E.current === lens);
    await s.press('q'); assert.ok(s.E.current !== left && s.E.current !== lens); assert.equal(s.E.current.name, '*Agent Sessions*');
    await s.press('q'); assert.ok(s.E.current !== left && s.E.current !== lens);
  });

  test(`${mode}: what came between a poll and another read is not left out`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 3); return tree; });
    tree.says('Said meanwhile'); tree.tool('Read', 'meanwhile.ts', 'x');
    await s.run(`(let ((t (agent-tree--here))) (agent-tree--ask t 'quiet '((node . "r1.0")) (lambda (page) (agent-tree--absorb! t page #t))) #f)`);
    tree.says('And then'); await s.tick();
    assert.match(s.text(), /Said meanwhile/); assert.match(s.text(), /And then/); assert.doesNotMatch(s.text(), /not loaded/);
  });

  test(`${mode}: a helper inside a helper opens at RET and b returns to the same node`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' }), inner = hub.report('o_in', { title: 'Look at fonts', parent: 'o_x' });
      tree.you('Start'); tree.says('I start a helper.'); tree.helper(tree.tool('Agent', 'Look at fonts'), 'Look at fonts', { observed: 'o_in', agent: undefined, doing: { label: 'Bash', summary: 'fc-list', done: false } });
      tree.says('Waiting for it.');
      inner.head = { name: 'Look at fonts', type: 'Explore', state: 'running', trail: [{ name: 'Page work', observed: 'o_x' }] };
      inner.push('note', 'Task from the parent agent', 'List the fonts'); inner.says('Asking another.'); inner.helper(inner.tool('Agent', 'Count them'), 'a77', { says: 'Count them', state: 'done' });
      const deep = hub.trees.get('o_x')!.constructor as new () => FakeTree, leaf = new deep();
      leaf.head = { name: 'Count them', state: 'done', trail: [{ name: 'Page work', observed: 'o_x' }, { name: 'Look at fonts', observed: 'o_in' }] };
      leaf.push('note', 'Task from the parent agent', 'Count the fonts'); leaf.says('There are 12.'); hub.trees.set('o_in/a77', leaf);
      return tree;
    });
    s.go('◆ Look at fonts'); assert.match(s.here(), /Look at fonts  Explore  running/); assert.match(s.text(), /Bash: fc-list/);
    const first = s.E.current;
    await s.press('RET'); assert.match(s.lines()[0], /^Look at fonts  Explore  running/); assert.match(s.lines()[1], /started by Page work/);
    s.go('◇ Count them'); await s.press('l');
    assert.match(s.lines()[1], /started by Page work › Look at fonts/); assert.match(s.text(), /There are 12\./);
    await s.press('P'); assert.match(s.E.echo, /cannot be reached: Workbench knows it only from its files/);
    await s.press('b'); assert.match(s.here(), /◇ Count them/); await s.press('b');
    assert.ok(s.E.current === first); assert.match(s.here(), /◆ Look at fonts/);
  });

  test(`${mode}: search reaches folded entries; n and N close again what they opened, unless the reader stays`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      for (const i of [1, 2, 3]) { tree.you(`Prompt ${i}`); tree.says(`Working ${i}`); tree.tool('Read', `needle-${i}.ts`, 'x'); tree.tool('Read', 'other.ts', 'y'); tree.says(`Answer ${i}`); }
      return tree;
    });
    const opened = () => s.lines().filter(l => l.includes('▾')).map(l => /(Prompt|Working) \d/.exec(l)?.[0]), before = s.text(), start = s.here();
    await s.find('needle-2');
    assert.match(s.here(), /needle-2\.ts/); assert.deepEqual(opened(), ['Prompt 2', 'Working 2', 'Prompt 3']);
    await s.press('/', ...'needle-1', 'C-g'); assert.match(s.here(), /needle-2\.ts/, 'C-g goes back'); assert.deepEqual(opened(), ['Prompt 2', 'Working 2', 'Prompt 3']);
    s.L.evalText('(agent-tree--search! (agent-tree--here) #f)'); await s.press('n'); assert.match(s.E.echo, /Nothing searched for yet/);
    // From where nothing was open.
    s.L.evalText('(hash-table-clear! (agent-tree--folds (agent-tree--here))) (agent-tree--render! (agent-tree--here))'); await s.press('G'); assert.equal(s.here(), start); assert.equal(s.text(), before);
    await s.find('needle'); await s.press('n');
    const seen = [s.here()]; await s.press('n'); seen.push(s.here()); await s.press('n'); seen.push(s.here());
    assert.equal(new Set(seen.map(l => /needle-\d/.exec(l)?.[0])).size, 3, seen.join('\n'));
    assert.ok(opened().length <= 3, 'each hit closed what the last one opened: ' + opened());
    for (let i = 0; i < 3 && !/needle-1/.test(s.here()); i++) await s.press('N');
    assert.deepEqual(opened(), ['Prompt 1', 'Working 1', 'Prompt 3']);
    await s.press('g', 'j'); await s.press('n');
    assert.match(s.here(), /needle-2/); assert.deepEqual(opened(), ['Prompt 1', 'Working 1', 'Prompt 2', 'Working 2', 'Prompt 3'], 'staying there kept it open');
  });

  test(`${mode}: leaving a search closes what it opened; a hit that is taken leaves open only what it is in`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' });
      for (const i of [1, 2, 3]) { tree.you(`Prompt ${i}`); for (const k of [1, 2]) { tree.says(`Working ${i}${k}`); tree.tool('Read', `needle-${i}${k}.ts`, 'x'); tree.tool('Read', 'other.ts', 'y'); } tree.says(`Answer ${i}`); }
      return tree; });
    const before = s.text(), here = s.here(), lens = s.E.current;
    for (const [words, away, ...moves] of [['needle-31', 'ESC'], ['needle-31', 'C-g'], ['needle-1', 'ESC', 'C-n'], ['needle', 'C-g', 'C-n', 'C-n', 'C-n']]) {
      await s.press('/', ...words, ...moves); assert.notEqual(lens.text, before, 'the hit is shown');
      await s.press(away); assert.ok(s.E.current === lens && !s.E.mini); assert.equal(s.text(), before, `${words} ${moves} ${away}`); assert.equal(s.here(), here);
    }
    const opened = () => s.lines().filter(l => l.includes('▾')).map(l => /(?:Prompt|Working) \d+/.exec(l)![0]).sort();
    await s.press('/', ...'needle', 'C-n', 'C-n'); await s.press('RET'); assert.match(s.here(), /needle-/);
    const at = /needle-(\d)(\d)/.exec(s.here())!; assert.deepEqual(opened(), [...new Set([`Prompt ${at[1]}`, `Working ${at[1]}${at[2]}`, 'Prompt 3'])].sort());
    await s.press('n'); const next = /needle-(\d)(\d)/.exec(s.here())!; assert.ok(opened().includes(`Working ${next[1]}${next[2]}`) && !opened().includes(`Working ${at[1]}${at[2]}`), s.text());
  });

  test(`${mode}: a hit that is read late does not take point away from a later choice`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      tree.you('First'); tree.tool('Read', 'needle-1.ts', 'x'); long(tree, 60, 6); tree.you('Last'); tree.says('Newest'); return tree;
    });
    const request = s.owner.request, start = s.here(), before = s.text(); let release: (() => void) | undefined;
    s.owner.request = async (...a: Parameters<typeof request>) => { const r = await request(...a); if (a[1].includes('node=') && !release) await new Promise<void>(r => { release = r; }); return r; };
    for (const k of ['/', ...'needle-1']) s.Ed.feedKey(k, true, undefined, true);
    for (let i = 0; i < 400 && !release; i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(release, 'the hit is outside the part held'); s.Ed.feedKey('C-g', true, undefined, true); await new Promise(r => setTimeout(r, 50));
    release(); await s.settle(); await s.settle();
    assert.equal(s.here(), start); assert.equal(s.text(), before);
  });

  test(`${mode}: J shows the stored records as they are, Y copies them byte for byte`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); tree.you('Go'); tree.says('Reading.'); tree.tool('Read', 'a.ts', 'hi\nyo'); return tree; });
    s.go('Reading.'); await s.press('Y');
    const raw = String(s.L.evalText('(current-kill 0)')), records = raw.trimEnd().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(records.map(r => r.uuid), ['r2.0', 'r3.0', 'r4.0']);
    const lens = s.E.current; await s.press('J');
    assert.equal(s.E.current.name, '*Agent Record*'); assert.equal(s.E.current.mode, 'agent-record-mode'); assert.equal(s.E.current.readOnly, true);
    assert.match(s.text(), /^ {2}"uuid": "r2\.0",$/m); assert.deepEqual(s.text().trim().split('\n\n').map((x: string) => JSON.parse(x)), records);
    await s.press('q'); assert.equal(s.E.current === lens, true);
  });

  test(`${mode}: branches left at a fork nest under one line; C and F say that this Workbench cannot do that`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' });
      tree.you('First'); tree.says('Did the first'); tree.you('A wrong way'); tree.says('Went wrong'); tree.push('turn', 'You', 'A better way', { branch: 2 }); tree.says('Better');
      return tree;
    });
    assert.match(s.text(), /▸ └─ left at a fork: A wrong way  2 entries/); assert.doesNotMatch(s.text(), /Went wrong/);
    s.go('left at a fork'); await s.press('TAB'); assert.match(s.text(), /^ {2}▸ .*A wrong way/m);
    assert.match(s.text(), /^▾ .*A better way/m);
    s.go('A better way'); for (const key of ['F', 'C']) { s.E.echo = ''; await s.press(key); assert.match(s.E.echo, /not available yet/); assert.equal(s.E.current.name, '*Agent Page work*'); }
    assert.equal(s.fake.calls.filter(c => c.method !== 'GET').length, 0);
  });

  test(`${mode}: F writes the first prompt of a session that goes on from an entry`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); tree.forks = true; return tree; });
    const forks = () => s.fake.calls.filter(c => c.method === 'POST');
    s.go('Turn 2 step 1'); await s.press('F');
    assert.match(s.E.current.name, /^\*Fork after: Read: file-2-1\.ts\*$/); assert.equal(s.E.current.text, ''); await s.press('ESC', 'Z', 'Q');
    s.go('Prompt 2'); await s.press('F');
    assert.match(s.E.current.name, /^\*Fork after: /); assert.equal(s.E.current.text, 'Prompt 2', 'the prompt it replaces is the draft');
    await s.press(...'!', 'ESC'); s.fake.busy = true; await s.press('C-c', 'C-c');
    assert.match(s.E.echo, /may have started .*still starting/); assert.match(s.E.current.text, /^Prompt 2!$/, 'it is kept');
    await s.press('C-c', 'C-c');
    assert.equal(s.fake.forks.length, 1, 'one session'); assert.equal(forks().length, 2); assert.deepEqual(forks()[0].body, forks()[1].body, 'the same fork is asked for again');
    assert.deepEqual([forks()[0].path, forks()[0].body!.text], ['/v1/observed/o_x/fork', 'Prompt 2!']); assert.equal(tree.rows.find(r => r.key === forks()[0].body!.node)!.full, 'Prompt 2');
    assert.equal(s.E.current.name, '*Agent Went another way*', s.E.echo); assert.match(s.text(), /Prompt 2!\n[^]*On it/); assert.match(s.E.echo, /asks before it acts; C-c A ! answers it$/);
    await s.press('b');
    s.Ed.setWindowBuffer(s.Ed.getBuffer('*Agent Page work*')); tree.forks = 'it is on a branch that the session has left'; await s.press('F');
    assert.match(s.E.echo, /No fork from here: it is on a branch/);
  });

  test(`${mode}: C shows what the model had at an entry, and a fork from there keeps just that`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => {
      tree = hub.report('o_x', { title: 'Page work' }); long(tree, 100, 1); tree.forks = true;
      tree.facts = { tokens: { input: 41000, output: 350, node: 2 }, attached: { total: 3, items: [{ kind: 'skill', path: 'charts' }, { kind: 'instructions', path: '/work/CLAUDE.md' }] },
        compacted: { node: 1, at: tree.at, entries: 12, trigger: 'auto', tokensBefore: 160000, tokensAfter: 9000 } };
      tree.draft = { files: 2 }; return tree;
    });
    const posts = () => s.fake.calls.filter(c => c.method === 'POST'), lens = s.E.current;
    s.go('Turn 100 step 1'); await s.press('C');
    assert.equal(s.E.current.name, '*Agent Context*'); assert.equal(s.E.current.readOnly, true);
    assert.match(s.text(), /^What the model had after  Read: file-100-1\.ts\n400 entries, 41000 tokens in and 350 out by its last response\nCompacted .*\(auto\): 12 entries before that are only in its summary, 160000 tokens became 9000\n/, 'to the end of the round');
    assert.match(s.text(), /F starts a new session from here\. Files are not put back, and the new session asks before it acts\./);
    assert.match(s.text(), /Attached: 3\n {2}skill +charts\n {2}instructions +\/work\/CLAUDE\.md\n {2}and 1 more\n/);
    assert.match(s.text(), /Prompt 64\n/); assert.doesNotMatch(s.text(), /Prompt 65\n/); assert.match(s.text(), /144 more entries \(\+\)\n$/);
    await s.press('+'); assert.match(s.text(), /Read: file-100-1\.ts\n +contents 100 1\n$/); s.E.echo = ''; await s.press('+'); assert.match(s.E.echo, /Every entry is shown/);
    await s.press('q'); assert.ok(s.E.current === lens);
    s.go('Prompt 100'); await s.press('C'); assert.match(s.text(), /^What the model had before  Prompt 100\n396 entries/); assert.doesNotMatch(s.text(), /^.*  Prompt 100\n[^]*  Prompt 100\n/);
    await s.press('F'); assert.equal(s.E.current.text, 'Prompt 100'); assert.match(s.E.current.name, /^\*Fork after: Read: file-99-1\.ts\*$/);
    assert.match(s.E.echo, /^Files are not put back, and the new session asks before it acts\. Left out of the draft: 2 files\.$/);
    await s.press('ESC'); s.fake.failing = true; await s.press('C-c', 'C-c'); assert.match(s.E.echo, /did not start: no such directory/); assert.doesNotMatch(s.E.echo, /may have/); assert.equal(s.E.current.text, 'Prompt 100', 'it is kept'); assert.equal(s.fake.forks.length, 0);
    s.fake.configErrors = [{ id: 'model', value: 'made-up', code: 'bad_option', error: 'the agent does not offer made-up' }];
    await s.press('C-c', 'C-c'); assert.equal(posts().length, 2); assert.equal(s.fake.forks.length, 1); assert.equal(posts()[1].body!.node, tree.rows.find(r => r.full === 'Prompt 100')!.key);
    assert.equal(s.E.current.name, '*Agent Went another way*'); assert.match(s.E.echo, /not as before: model: the agent does not offer made-up$/);
    // Where none can start the view still opens, and says why; a history replaced since is no context of this one.
    s.Ed.setWindowBuffer(lens); s.E.current = lens; tree.forks = 'a call of that round has no result yet'; await s.press('C');
    assert.match(s.text(), /No fork from here: a call of that round has no result yet/); await s.press('F'); assert.match(s.E.echo, /No fork from here: a call/); assert.equal(posts().length, 2);
    s.Ed.setWindowBuffer(lens); s.E.current = lens; tree.generation = 'g2'; await s.press('C'); assert.match(s.E.echo, /history was replaced/); assert.ok(s.E.current === lens);
  });

  test(`${mode}: a line stands where a new session would start while its first prompt is written`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); tree.forks = true; return tree; });
    const lens = s.E.current, before = s.text(), lines = () => (lens.text as string).split('\n'), mark = () => lines().findIndex(l => /a new session starts here/.test(l)), above = () => lines()[mark() - 1];
    s.go('Turn 2 step 1'); await s.press('F'); assert.match(s.E.current.name, /^\*Fork after/);
    assert.match(above(), /▸ Turn 2 step 1/); assert.equal(lines().filter(l => /starts here/.test(l)).length, 1);
    await s.press('ESC'); await s.tick(); assert.match(above(), /▸ Turn 2 step 1/, 'a poll keeps it');
    await s.press('Z', 'Q'); assert.equal(lens.text, before, 'dropped');
    // Before a prompt of one's own, which it replaces; under the last call of an open round.
    s.go('Prompt 2'); await s.press('F'); assert.match(lines()[mark() + 2], /Prompt 2/); await s.press('ESC', 'C-c', 'C-k'); assert.equal(lens.text, before);
    s.go('Turn 2 step 2'); await s.press('F'); assert.match(above(), /Read: file-2-2/);
    // Closing the window keeps the words, but nothing is being written then.
    await s.press(...'hi', 'ESC'); s.L.evalText('(delete-window)'); s.L.evalText('(run-hooks \'window-configuration-change-hook)'); await s.settle(); assert.equal(mark(), -1);
    s.Ed.selectWindow(s.Ed.windowList()[0]); assert.ok(s.E.current === lens);
    s.go('Turn 2 step 2'); await s.press('F'); assert.ok(mark() > 0); await s.press('ESC', 'C-c', 'C-c');
    assert.equal(s.fake.forks.length, 1, s.E.echo); await s.press('b'); assert.ok(s.E.current === lens); assert.equal(lens.text, before, 'sent');
  });

  test(`${mode}: the line of a fork goes too when the answer comes after C-g and the agent is at rest`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); tree.forks = true; tree.head = { ...tree.head, state: 'idle' }; return tree; });
    const lens = s.E.current, marked = () => /a new session starts here/.test(lens.text), request = s.owner.request; let release: (() => void) | undefined;
    s.go('Turn 2 step 1'); await s.press('F', ...'words', 'ESC'); assert.ok(marked());
    s.owner.request = async (...a: Parameters<typeof request>) => { const r = await request(...a); if (a[1].includes('fork')) await new Promise<void>(r => { release = r; }); return r; };
    for (const k of ['C-c', 'C-c']) s.Ed.feedKey(k, true, undefined, true);
    for (let i = 0; i < 400 && !release; i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(release); s.Ed.feedKey('C-g', true, undefined, true); await new Promise(r => setTimeout(r, 50)); assert.ok(marked(), 'it is on its way');
    release(); await s.settle(); await s.settle(); assert.ok(s.E.current === lens); await s.tick(); assert.ok(!marked());
  });

  test(`${mode}: the line of a fork is seen above the window its prompt is written in`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 60); tree.says('Newest'); tree.forks = true; return tree; });
    const lens = s.E.current, w = s.E.sel, half = Math.floor((s.L.evalText('(window-row-count)') as number) / 2); w.start = s.Ed.lineStartB(lens, s.Ed.lineNoB(lens, lens.pt) - half + 2); await s.press('F');
    const line = s.Ed.lineNoB(lens, lens.text.indexOf('a new session starts here')), top = s.Ed.lineNoB(lens, w.start);
    assert.ok(line >= top && line < top + half - 1, `line ${line} from ${top}, ${half}`);
  });

  test(`${mode}: what the model had is that of the entry asked about, and more of it tells what is counted now`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 100, 1); tree.forks = true; return tree; });
    s.go('Turn 100 step 1'); await s.press('C', 'G', 'q'); s.go('Prompt 100'); await s.press('C'); assert.match(s.text(), /^What the model had before  Prompt 100\n396 entries/);
    await s.press('q'); s.go('Turn 100 step 1'); await s.press('C'); assert.match(s.text(), /^What the model had after  Read: file-100-1\.ts\n400 entries/);
    // The round goes on before the rest of it is asked for.
    tree.tool('Read', 'later.ts', 'later contents'); await s.press('+');
    assert.match(s.text(), /^What the model had after  Read: later\.ts\n402 entries/); assert.match(s.text(), /later contents\n$/);
  });

  test(`${mode}: q leaves what the model had, and the next q the history, also in a window that showed nothing before`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); tree.forks = true; return tree; });
    s.E.sel.prev = [];
    s.go('Turn 2 step 1'); await s.press('C'); assert.equal(s.E.current.name, '*Agent Context*');
    await s.press('q'); assert.equal(s.E.current.name, '*Agent Page work*');
    await s.press('q'); assert.equal(s.E.current.name, '*Agent Sessions*');
  });

  test(`${mode}: a message is written in a window of its own, sent by a real key there and shown until the record has it`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); return tree; });
    const inbox = s.fake.messages.get('o_x')!, sent = () => s.fake.calls.filter(c => c.method === 'POST'), lens = s.E.current;
    const asked = () => /Send this message to Page work\? .*y or n/.test((s.E.frame ?? s.E.implicit).prompt ?? '');
    s.go('Turn 2 step 1'); await s.press('P');
    assert.equal(s.E.current.name, '*Message to Page work*'); assert.equal(s.Ed.windowList().length, 2);
    await s.press(...'hi', 'RET', ...'yo', 'ESC');
    // Closing it keeps the draft; opening it again brings it back.
    s.Ed.retireOwnedBuffer(s.E.current, () => true); s.L.evalText('(delete-other-windows)'); assert.ok(s.E.current === lens);
    await s.press('P'); assert.equal(s.E.current.text, 'hi\nyo'); await s.press('ESC');
    // No script sends it by itself.
    s.Ed.feedKey('<cmd:agent-message-send>', true); for (let i = 0; i < 200 && !asked(); i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(asked(), 'it asks'); s.Ed.feedKey('n', true, undefined, true); await s.settle();
    assert.equal(sent().length, 0); assert.match(s.E.echo, /Not sent/);
    await s.press('C-c', 'C-c');
    assert.deepEqual(sent().map(c => [c.path, c.body!.text]), [['/v1/observed/o_x/message', 'hi\nyo']]);
    assert.ok(s.E.current === lens); assert.match(s.here(), /Turn 2 step 1/, 'back at the same node');
    assert.match(s.text(), /You: hi\n +yo\n +sent; the agent has not asked for it yet\n$/);
    const m = inbox.messages[0]; m.takenAt = Date.now(); await s.tick(); assert.match(s.text(), /waits for the agent's next step/);
    m.agent = { state: 'handed', at: Date.now() }; await s.tick(); await s.tick(); assert.match(s.text(), /handed to the agent \d\d:\d\d/);
    tree.at = Date.now(); tree.push('note', 'Notice', 'Message from the owner, sent directly through Workbench:\n\nhi\nyo'); await s.tick();
    assert.doesNotMatch(s.text(), /handed to/); assert.match(s.text(), /You, directly: hi\n +yo/); assert.equal(s.lines().filter(l => /\bhi\b/.test(l)).length, 1);
    // Dropped, it is gone.
    await s.press('P', 'x', 'ESC', 'Z', 'Q'); assert.ok(s.E.current === lens); await s.press('P'); assert.equal(s.E.current.text, ''); await s.press('ESC', 'Z', 'Q');
    assert.equal(sent().length, 1);
    inbox.steerable = false; inbox.reason = 'its mod is not answering'; await s.press('P');
    assert.match(s.E.echo, /Messages cannot reach Page work: its mod is not answering/); assert.ok(s.E.current === lens);
    await refused(() => s.run('(agent-compose-send)'), /No message is being written here/);
    // Nor do pages, by the entry they have.
    inbox.steerable = true; tree.forks = true;
    for (const entry of ['rpc', 'call']) for (const [cmd, ...args] of [['agent-message', 'o_x', 'hi'], ['agent-fork', 'o_x', { node: 'r1.0', revision: 'g1:1.0', text: 'hi' }]] as [string, ...unknown[]][])
      await refused(() => s.Ed.agentSessions[entry](cmd, args), /is sent only from the window the message is written in/);
    assert.equal(sent().length, 1);
  });

  test(`${mode}: a long history loads what is asked for; a replaced transcript is read again`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 5, 120); return tree; });
    assert.ok(s.fake.calls.filter(c => c.path.includes('/tree')).length <= 5);
    s.go('Prompt 1'); await s.press('TAB'); assert.match(s.text(), /entries not loaded \(RET\)/); assert.match(s.text(), /Turn 1 step 120/);
    await s.press('g', 'g'); await s.find('file-3-7.ts'); assert.match(s.here(), /file-3-7\.ts/);
    await s.press('[', 'q'); assert.match(s.here(), /Prompt 3/); await s.press(']', 'q'); assert.match(s.here(), /Prompt 4/);
    tree.generation = 'g2'; tree.says('After it was replaced'); await s.tick();
    assert.match(s.here(), /Prompt 4/); assert.match(s.text(), /After it was replaced/);
  });

  test(`${mode}: an answer that comes late takes away only what was sent`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); tree.forks = true; return tree; });
    const sent = () => s.fake.calls.filter(c => c.method === 'POST').map(c => c.body!.text), request = s.owner.request, lens = s.E.current;
    let answer: (() => void) | undefined; t.after(() => answer?.());
    s.owner.request = async (...a: Parameters<typeof request>) => { const r = await request(...a); if (a[0] === 'POST') await new Promise<void>(r => { answer = r; }); return r; };
    const type = async (...keys: string[]) => { for (const k of keys) s.Ed.feedKey(k, true, undefined, true); await s.Ed.whenIdle(); };
    const send = async () => { answer = undefined; for (const k of ['C-c', 'C-c']) s.Ed.feedKey(k, true, undefined, true); for (let i = 0; i < 400 && !answer; i++) await new Promise(r => setTimeout(r, 5)); assert.ok(answer, 'it is on its way'); };
    const answered = async () => { answer!(); await s.settle(); await s.settle(); };
    s.go('Turn 2 step 1'); await s.press('P', ...'one', 'ESC');
    const page = s.E.current;
    // Written on after C-g: the words and their window stay, and nothing goes out before the first is answered.
    await send(); await type('C-g'); await type('A', '!', 'ESC');
    for (const k of ['C-c', 'C-c']) s.Ed.feedKey(k, true, undefined, true); for (let i = 0; i < 200 && !/nothing more/.test(s.E.echo); i++) await new Promise(r => setTimeout(r, 5));
    assert.match(s.E.echo, /still on its way; nothing more was sent/); assert.deepEqual(sent(), ['one']);
    await answered(); assert.ok(s.E.current === page); assert.equal(page.text, 'one!'); assert.match(s.E.echo, /Message to Page work sent; what is written now is kept, not sent/);
    // Unchanged, it closes, but the reader has gone elsewhere and stays there.
    await send(); await type('C-g'); s.L.evalText('(begin (select-window (split-window-below)) (switch-to-buffer "*scratch*"))');
    const there = s.E.sel; await answered(); assert.deepEqual(sent(), ['one', 'one!']); assert.ok(!s.E.buffers.includes(page)); assert.ok(s.E.sel === there);
    s.L.evalText('(delete-other-windows)'); s.Ed.setWindowBuffer(lens); s.E.current = lens;
    // Closed meanwhile: what was sent is no draft, what was written since is one.
    const closed = async (then: string[]) => { await s.press('P', ...'two', 'ESC'); await send(); await type('C-g'); if (then.length) await type(...then); s.Ed.retireOwnedBuffer(s.E.current, () => true); s.L.evalText('(delete-other-windows)'); };
    await closed([]); await answered(); await s.press('P'); assert.equal(s.E.current.text, ''); await s.press('ESC', 'Z', 'Q');
    await closed(['A', '?', 'ESC']); await answered(); await s.press('P'); assert.equal(s.E.current.text, 'two?'); await s.press('ESC', 'Z', 'Q');
    // A draft that was opened again, changed and sent is no draft any more.
    await s.press('P', ...'three', 'ESC'); s.Ed.retireOwnedBuffer(s.E.current, () => true); s.L.evalText('(delete-other-windows)');
    await s.press('P'); assert.equal(s.E.current.text, 'three'); await s.press('!', 'ESC'); await send(); await answered(); assert.equal(sent().at(-1), 'three!');
    await s.press('P'); assert.equal(s.E.current.text, ''); await s.press('ESC', 'Z', 'Q');
    // A new session does not open over what is written since.
    s.go('Turn 2 step 1'); await s.press('F', ...'go on', 'ESC'); const fork = s.E.current; await send(); s.L.evalText('(insert "more ")');
    await answered(); assert.ok(s.E.current === fork, s.E.current.name); assert.match(fork.text, /more /); assert.match(s.E.echo, /The new session started; what is written now is kept/);
    await s.press('Z', 'Q');
  });

  test(`${mode}: a message that Workbench forgot while it was away is still told to be unknown`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 1); return tree; });
    await s.press('P'); await s.press(...'hi', 'ESC', 'C-c', 'C-c'); assert.match(s.text(), /You: hi\n +sent; the agent has not asked for it yet/);
    const request = s.owner.request; s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('/messages')) throw new Error('the hub is away'); return request(...a); };
    await s.tick(); await s.tick(); assert.match(s.text(), /You: hi/, 'it stays while Workbench is away');
    s.owner.request = request; s.fake.messages.get('o_x')!.messages = []; await s.tick(); await s.tick();
    assert.match(s.text(), /You: hi\n +unknown: Workbench was restarted before the agent took it/);
  });

  test(`${mode}: what became of a message to a helper is still told after Workbench was away`, async t => {
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' }); hub.report('o_y', { title: 'Look at fonts', parent: 'o_x' });
      tree.you('Go'); tree.helper(tree.tool('Agent', 'Look at fonts'), 'Look at fonts', { observed: 'o_y', agent: undefined }); return tree;
    });
    s.go('◆'); await s.press('P'); await s.press(...'hi', 'ESC');
    const request = s.owner.request; let away = 0;
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('/messages')) { away++; throw new Error('the hub is away'); } return request(...a); };
    s.L.evalText('(define plain-timer run-with-timer) (set! run-with-timer (lambda (wait again f) (plain-timer 0.01 again f)))');
    await s.press('C-c', 'C-c');
    const until = async (f: () => unknown) => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(f(), s.text()); };
    await until(() => away); assert.match(s.text(), /You to .*: hi\n +sent; the agent has not asked for it yet/);
    const m = s.fake.messages.get('o_y')!.messages[0]; m.agent = { state: 'handed', at: Date.now() }; s.owner.request = request;
    await until(() => /You to .*: hi\n +handed to the agent/.test(s.text()));
  });

  test(`${mode}: each row of the record accounts for one message`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 1); return tree; });
    const inbox = s.fake.messages.get('o_x')!, start = Date.now() - 60_000;
    const given = (text: string, sec: number, state = 'handed') => { const at = start + sec * 1000; inbox.messages.push({ id: 'm' + inbox.messages.length, key: 'k' + inbox.messages.length, text, at, takenAt: at, agent: { state, at }, parent: null }); };
    const row = (text: string, sec: number) => { tree.at = start + sec * 1000; tree.push('note', 'Notice', `Message from the owner, sent directly through Workbench:\n\n${text}`); };
    const shown = async () => { for (let i = 0; i < 4; i++) await s.tick(); return s.lines().map(l => /(?:^| )(You(?:, directly)?: .*)$/.exec(l)?.[1]).filter(l => l !== undefined); };
    given('yes', 0); given('yes', 10); row('yes', 1);
    assert.deepEqual(await shown(), ['You, directly: yes', 'You: yes'], 'the second is not in the record yet');
    row('yes', 11); assert.deepEqual(await shown(), ['You, directly: yes', 'You, directly: yes']);
    // The note is cut and on one line, so the words come from the receipt: each row's own.
    const same = 'Look at the header of the page once more, please, and after that at the footer of the same page, then at the margins and the fonts, and at last at';
    given(`${same}\nthe left side`, 20); given(`${same}\nthe right side`, 21);
    row(`${same}\nthe left side`, 20); row(`${same}\nthe right side`, 21); await shown();
    assert.deepEqual(s.lines().map(l => /^ +(the (?:left|right) side)/.exec(l)?.[1]).filter(l => l), ['the left side', 'the right side']);
    // One that never arrived has no row, whoever sends the same words later.
    given('stop', 30, 'missed'); given('stop', 40); row('stop', 41);
    assert.deepEqual((await shown()).filter(l => /stop/.test(l)), ['You, directly: stop', 'You: stop']); assert.match(s.text(), /You: stop\n +missed: the agent ended first/);
    // Nor is a longer one the message that it begins with.
    given('wait', 50, 'queued'); given('wait for the tests', 51); row('wait for the tests', 52);
    assert.deepEqual((await shown()).filter(l => /wait/.test(l)), ['You, directly: wait for the tests', 'You: wait']);
  });

  test(`${mode}: rows of a replaced history are never mixed with the new ones`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 3, 3); return tree; });
    const old = /Prompt|Turn \d|file-/, request = s.owner.request;
    // A jump.
    tree.replace().you('New question'); tree.says('New answer');
    await s.press('[', 'q'); assert.doesNotMatch(s.text(), /New/); assert.match(s.E.echo, /This history was replaced and is read again; try once more/);
    await s.tick(); assert.doesNotMatch(s.text(), old); assert.match(s.text(), /New answer/);
    await s.press('[', 'q'); assert.match(s.here(), /New question/);
    // An answer from before it was read again.
    let release: (() => void) | undefined; t.after(() => release?.());
    s.owner.request = async (...a: Parameters<typeof request>) => { const r = await request(...a); if (a[1].includes('since=') && !release) await new Promise<void>(r => { release = r; }); return r; };
    const until = async (f: () => unknown) => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(f(), s.text()); };
    for (let i = 0; i < 5; i++) tree.says('Late for the old one'); s.L.evalText('(agent-tree--tick)'); await until(() => release);
    tree.replace().you('Newer question'); tree.says('Newer answer');
    s.Ed.feedKey('r', true, undefined, true); await until(() => /Newer answer/.test(s.text()));
    release!(); await s.settle(); await s.settle(); assert.doesNotMatch(s.text(), /New question|Late for/);
    tree.says('It goes on'); await s.tick(); assert.match(s.text(), /It goes on/); assert.doesNotMatch(s.text(), /New question|Late for/);
    // Reading it again fails once: what comes later is still followed.
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('/tree')) { s.owner.request = request; throw new Error('a made-up fault'); } return request(...a); };
    await s.press('r'); assert.match(s.E.echo, /a made-up fault/);
    tree.says('After the fault'); await s.tick(); assert.match(s.text(), /After the fault/);
  });

  test(`${mode}: while a replaced history is read again, no old line gives an entry of the new one`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); tree.forks = true; return tree; });
    const until = async (f: () => unknown) => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(f(), `${s.E.echo}\n${s.text()}`); };
    let release: (() => void) | undefined; t.after(() => release?.());
    const request = s.owner.request, lens = s.E.current;
    s.owner.request = async (...a: Parameters<typeof request>) => { const r = await request(...a); if (a[1].includes('children=')) await new Promise<void>(r => { release = r; }); return r; };
    tree.replace(); long(tree, 3, 3); for (const r of tree.rows) r.says = r.full = `New ${r.full}`;
    s.L.evalText('(begin (kill-new "nothing copied") (agent-tree--tick))'); await until(() => release);
    for (const key of ['J', 'Y', 'y', 'RET', 'C', 'F', 'TAB']) {
      s.go('file-2-2'); s.E.echo = ''; s.Ed.feedKey(key, true, undefined, true);
      await until(() => /is read again; try once more/.test(s.E.echo)); assert.ok(s.E.current === lens, key); assert.equal(s.L.evalText('(current-kill 0)'), 'nothing copied');
    }
    release!(); await s.settle(); await s.settle(); s.owner.request = request;
    s.go('New Turn 3 step 1'); await s.press('J'); assert.match(s.text(), /"text": "New Turn 3 step 1"/);
  });

  test(`${mode}: reading a history again ends while it grows by a page of turns with every answer`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); return tree; });
    const request = s.owner.request;
    let asked = 0;
    // It stops growing at last, so that a reading without an end fails here and does not hang.
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('children=') && ++asked < 9) for (let i = 1; i <= 256; i++) tree.you(`Grown ${asked}.${i}`); return request(...a); };
    await s.press('r'); assert.equal(asked, 1, 'pages of turns'); assert.match(s.text(), /Prompt 2/);
    s.owner.request = request; await s.tick();
    assert.match(s.text(), /Grown 1\.1$/m); assert.match(s.text(), /Grown 1\.256$/m); assert.doesNotMatch(s.text(), /not loaded/);
  });

  test(`${mode}: nor does an old line jump, load rows, or open or write to its helper before the new history is shown`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => {
      tree = hub.report('o_x', { title: 'Page work' }); hub.report('o_in', { title: 'Look at fonts', parent: 'o_x' }).you('Look');
      long(tree, 5, 120); tree.helper(tree.tool('Agent', 'Look at fonts'), 'Look at fonts', { observed: 'o_in', agent: undefined }); return tree;
    });
    s.go('Prompt 1'); await s.press('TAB');
    const until = async (f: () => unknown) => { for (let i = 0; i < 400 && !f(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(f(), `${s.E.echo}\n${s.E.current.name}`); };
    let release: (() => void) | undefined, asked = 0; t.after(() => release?.());
    const request = s.owner.request, lens = s.E.current;
    s.owner.request = async (...a: Parameters<typeof request>) => { if (/\/(?:tree|messages)/.test(a[1])) asked++; const r = await request(...a); if (a[1].includes('children=') && !release) await new Promise<void>(r => { release = r; }); return r; };
    tree.replace(); for (let i = 1; i <= 300; i++) tree.you(`New ${i}`);
    s.L.evalText('(agent-tree--poll (agent-tree--here))'); await until(() => release);
    const before = asked;
    for (const [line, ...keys] of [['Prompt 5', '] q', '[ q', '] e', '[ e', '] d', '[ d'], ['not loaded', 'RET', 'TAB', 'l', 'z o'], ['◆ Look at fonts', 'RET', 'l', 'P']]) for (const key of keys) {
      s.go(line); s.E.echo = ''; for (const k of key.split(' ')) s.Ed.feedKey(k, true, undefined, true);
      await until(() => /is read again; try once more/.test(s.E.echo)); assert.ok(s.E.current === lens, key); assert.match(s.here(), new RegExp(line), key);
    }
    assert.equal(asked, before, 'nothing was asked for');
    release!(); await s.settle(); await s.settle(); s.owner.request = request;
    s.go('New 7'); await s.press(']', 'q'); assert.match(s.here(), /New 8$/);
  });

  test(`${mode}: a reading that failed halfway leaves the old history whole, and the next poll reads the new one`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); return tree; });
    const before = s.text(), request = failing(s, 2);
    tree.replace(); for (let i = 1; i <= 800; i++) tree.you(`New ${i}`);
    await s.tick(); assert.ok(s.owner.request === request); assert.equal(s.text(), before);
    s.go('Turn 2 step 1'); await s.press('J'); assert.match(s.E.echo, /is read again; try once more/);
    await s.tick(); assert.deepEqual(numbers(s, 'New'), upTo(800)); assert.doesNotMatch(s.text(), /not loaded|Turn 2/);
  });

  test(`${mode}: a history that cannot be read whole does not open, and does when asked for again`, async t => {
    let inner!: FakeTree;
    const s = await open(t, mode, hub => {
      const tree = hub.report('o_x', { title: 'Page work' }); inner = hub.report('o_in', { title: 'Look at fonts', parent: 'o_x' });
      long(tree, 2, 2); tree.helper(tree.tool('Agent', 'Look at fonts'), 'Look at fonts', { observed: 'o_in', agent: undefined }); return tree;
    });
    const lens = s.E.current;
    inner.replace().you('Long'); for (let i = 1; i <= 400; i++) inner.says(`Inner ${i}`);
    const fails = async (n: number, of: string) => { s.go('◆ Look at fonts'); failing(s, n, of); await s.press('RET'); assert.match(s.E.echo, /a made-up fault/); assert.ok(s.E.current === lens, s.E.current.name); assert.ok(!s.E.buffers.some((b: Runtime) => /Look at fonts/.test(b.name))); };
    await fails(1, 'around='); inner.replace(); for (let i = 1; i <= 800; i++) inner.you(`Inner ${i}`); await fails(2, 'children=');
    await s.press('RET'); assert.equal(s.E.current.name, '*Agent Look at fonts*'); assert.deepEqual(numbers(s, 'Inner'), upTo(800));
  });

  test(`${mode}: more rows than a page holds since the last poll, or while a history is read, leave no gap`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 2, 2); tree.helper(tree.tool('Agent', 'Look at fonts'), 'a77', { says: 'Look at fonts' }); return tree; });
    const request = s.owner.request, burst = (name: string, n: number) => { for (let i = 1; i <= n; i++) tree.says(`${name} ${i}`); };
    s.go('Turn 2 step 1');
    // What an old helper came to is not in the pages between.
    burst('Late', 900); Object.assign(tree.workers[0], { state: 'done', tick: ++tree.tick });
    assert.match(s.text(), /◆ Look at fonts/); await s.tick(); await s.tick();
    assert.deepEqual(numbers(s, 'Late'), upTo(900)); assert.doesNotMatch(s.text(), /not loaded/); assert.match(s.here(), /Turn 2 step 1/); assert.match(s.text(), /◇ Look at fonts/); assert.match(s.text(), /Prompt 1/);
    assert.equal(s.L.evalText('(agent-tree--new (agent-tree--here))'), 900);
    // While it is read again.
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('children=')) { s.owner.request = request; burst('Meanwhile', 257); } return request(...a); };
    await s.press('G', 'r'); await s.tick(); await s.tick(); assert.deepEqual(numbers(s, 'Meanwhile'), upTo(257));
    // And when it fails on the way.
    burst('Again', 900); s.go('Meanwhile 200'); const before = s.text(); tree.you('Next prompt'); burst('Last', 600); failing(s, 2, 'around=');
    await s.tick(); assert.ok(s.owner.request === request); assert.equal(s.text(), before); s.L.evalText('(agent-tree--render! (agent-tree--here))'); assert.equal(s.text(), before); await s.tick(); assert.match(s.here(), /Meanwhile 200$/); await s.tick(); assert.deepEqual(numbers(s, 'Again'), upTo(900)); assert.deepEqual(numbers(s, 'Meanwhile'), upTo(257));
  });

  test(`${mode}: an answer that the history was replaced ends what asked, and the lines are old from then on until a poll`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => {
      tree = hub.report('o_x', { title: 'Page work' }); hub.report('o_in', { title: 'Look at fonts', parent: 'o_x' }).you('Look');
      long(tree, 5, 120); tree.helper(tree.tool('Agent', 'Look at fonts'), 'Look at fonts', { observed: 'o_in', agent: undefined }); return tree;
    });
    const request = s.owner.request, lens = s.E.current, old = /is read again; try once more/;
    const refusedAt = async (line: string, ...keys: string[]) => { s.go(line); s.E.echo = ''; await s.press(...keys); assert.match(s.E.echo, old); assert.ok(s.E.current === lens); };
    // While what came is read, and what is asked for next fails.
    for (let i = 0; i < 600; i++) tree.says('Late');
    s.owner.request = async (...a: Parameters<typeof request>) => {
      if (a[1].includes('around=')) { tree.replace().you('New question'); long(tree, 2, 2); }
      if (a[1].endsWith('/tree?limit=256')) throw new Error('a made-up fault');
      return request(...a);
    };
    await s.tick(); await refusedAt('◆ Look at fonts', 'P'); s.owner.request = request;
    await s.tick(); assert.match(s.text(), /New question/); assert.doesNotMatch(s.text(), /Late/);
    // Each time it is read, it is replaced once more: that reading ends, the command's and the poll's.
    let asked = 0;
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('children=') && ++asked < 9) tree.generation += '+'; return request(...a); };
    await refusedAt('New question', 'r'); assert.equal(asked, 1); await s.tick(); assert.equal(asked, 2); await refusedAt('Turn 2 step 1', 'J');
    s.owner.request = request; await s.tick(); s.go('Turn 2 step 1'); await s.press('J'); assert.match(s.text(), /"text": "Turn 2 step 1"/); await s.press('q');
    // The history shown is there again after all.
    const { generation } = tree; tree.generation = 'tail'; failing(s, 1); await s.tick(); await refusedAt('Turn 2 step 1', 'J');
    tree.generation = generation; await s.tick(); s.go('Turn 2 step 1'); await s.press('J'); assert.match(s.text(), /"text": "Turn 2 step 1"/);
  });

  test(`${mode}: a turn that is no longer there when its end is asked for ends the command`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 5, 120); return tree; });
    s.go('Prompt 1'); tree.replace().you('New question'); s.E.echo = '';
    await s.press('g', 'l'); assert.match(s.E.echo, /is read again; try once more/); await s.tick(); assert.match(s.text(), /New question/); assert.doesNotMatch(s.text(), /Prompt/);
  });

  test(`${mode}: a history opened again while it is polled is not polled a second time`, async t => {
    let tree!: FakeTree, call = 0;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 1); return tree; });
    let release: (() => void) | undefined, asked = 0; t.after(() => release?.());
    const request = s.owner.request;
    s.owner.request = async (...a: Parameters<typeof request>) => { const r = await request(...a); if (a[1].includes('since=') && ++asked === 1) await new Promise<void>(r => { release = r; }); return r; };
    tree.says('Running it'); call = tree.tool('Bash', 'make all'); s.L.evalText('(agent-tree--tick)');
    for (let i = 0; i < 400 && !release; i++) await new Promise(r => setTimeout(r, 5));
    tree.result(call, 'made'); s.L.evalText('(agent-tree-open (agent-tree--agent (agent-tree--here)))'); await new Promise(r => setTimeout(r, 100));
    assert.equal(asked, 1); release!(); await s.settle(); await s.tick(); assert.match(s.text(), /Running it/); assert.doesNotMatch(s.text(), /● Bash/);
  });

  test(`${mode}: n and N ask for nothing while the lines are of a replaced history`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 3, 3); return tree; });
    await s.find('file-2'); tree.replace(); long(tree, 3, 3); failing(s, 1); await s.tick();
    const request = s.owner.request; let asked = 0; s.owner.request = (...a: Parameters<typeof request>) => { asked++; return request(...a); };
    for (const key of ['n', 'N']) { s.E.echo = ''; await s.press(key); assert.match(s.E.echo, /is read again; try once more/); }
    assert.equal(asked, 0); await s.tick(); await s.press('n'); assert.match(s.here(), /file-2/);
  });

  test(`${mode}: r leaves open what every word was asked for, unless the entry changed`, async t => {
    let tree!: FakeTree, call = 0;
    const s = await open(t, mode, hub => {
      tree = hub.report('o_x', { title: 'Page work' }); tree.you('Go'); tree.says('Look here. ' + 'word '.repeat(300) + 'END'); tree.tool('Read', 'a.ts', 'contents of a'); call = tree.tool('Bash', 'make all'); return tree;
    });
    s.go('Look here.'); await s.press('TAB'); assert.match(s.text(), /END/);
    s.go('Bash: make all'); await s.press('TAB'); assert.match(s.text(), /Bash input: make all/);
    s.go('Read: a.ts'); await s.press('TAB'); assert.match(s.text(), /▾ Read: a\.ts[^]*Read input: a\.ts\n +contents of a\n/);
    const shown = () => s.text().replace(/\d+h \d+m$/m, ''), before = shown(); await s.press('r'); assert.equal(shown(), before); assert.match(s.here(), /▾ Read: a\.ts/);
    tree.result(call, 'made it'); await s.press('r'); assert.match(s.text(), /contents of a\n/); assert.match(s.text(), /END/); assert.match(s.text(), /▸ Bash: make all/);
    s.go('Bash: make all'); await s.press('TAB'); assert.match(s.text(), /Bash input: make all\n +made it\n/);
  });

  test(`${mode}: a call opened before its result came shows it after r, and after closing and opening it`, async t => {
    let tree!: FakeTree, calls: number[] = [];
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); tree.you('Go'); calls = [tree.tool('Bash', 'make one'), tree.tool('Bash', 'make two')]; return tree; });
    for (const name of ['one', 'two']) { s.go(`Bash: make ${name}`); await s.press('TAB'); }
    tree.result(calls[0], 'made one'); tree.result(calls[1], 'made two'); await s.tick();
    assert.match(s.text(), /Bash input: make one\n/, 'what is being read stays open');
    s.go('Bash: make two'); await s.press('TAB', 'TAB'); assert.match(s.text(), /Bash input: make two\n +made two\n?/);
    await s.press('r'); assert.match(s.text(), /▸ Bash: make one/); assert.match(s.text(), /Bash input: make two\n +made two\n?/);
    s.go('Bash: make one'); await s.press('TAB'); assert.match(s.text(), /Bash input: make one\n +made one\n/);
  });

  test(`${mode}: a search hit is found again by its key when the history was replaced meanwhile`, async t => {
    let tree!: FakeTree;
    const s = await open(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 2); tree.push('turn', 'You', 'Kept question', { key: 'kept' }); tree.push('message', 'Assistant', 'The needle', { key: 'needle' }); return tree; });
    const again = (...before: string[]) => { tree.replace(); for (const b of before) tree.you(b); tree.push('turn', 'You', 'Kept question', { key: 'kept' }); tree.push('message', 'Assistant', 'The needle', { key: 'needle' }); for (let i = 0; i < 9; i++) tree.says('Something else'); };
    await s.press('/', ...'needle'); again(); await s.tick(); await s.press('RET'); assert.match(s.here(), /The needle/, s.E.echo);
    again('Put before'); await s.press('G'); await s.press('n'); assert.match(s.E.echo, /was replaced and is read again/); await s.tick(); assert.match(s.text(), /Put before/);
    await s.press('n'); assert.match(s.here(), /The needle/, s.E.echo);
    await s.press('/', ...'needle'); tree.replace().you('Without it'); await s.tick(); await s.press('RET'); assert.match(s.E.echo, /That entry is no longer in this history/);
  });

  test(`${mode}: C-c C-c sends the message wherever point is, and runs no block`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 1); return tree; });
    const { E, Ed, L } = s, lens = E.current, sent = () => s.fake.calls.filter(c => c.method === 'POST').map(c => c.body!.text), ran = () => L.evalText('test-ran');
    L.evalText(`(define test-ran 0) (define-command (markdown-ctrl-c-ctrl-c) (interactive) (set! test-ran (+ test-ran 1)))`);
    const b = Ed.newFileBuffer('*test note*'); Ed.registerBuffer(b); Ed.switchMajorMode(b, 'markdown-mode'); Ed.setWindowBuffer(b); await s.press('C-c', 'C-c'); assert.equal(ran(), 1, 'as in any Markdown buffer');
    const text = '- [ ] a box\n\n```sh\ntouch made-up\n```\n', want: string[] = [];
    for (const state of ['insert', 'normal', 'emacs']) for (const place of ['touch', '- [ ]']) {
      Ed.setWindowBuffer(lens); E.current = lens; await s.press('P');
      L.evalText(`(insert ${JSON.stringify(text + state + place)})`); E.current.pt = text.indexOf(place) + 2;
      if (state !== 'insert') await s.press('ESC'); if (state === 'emacs') L.evalText('(evil-emacs-state)');
      assert.equal(String(L.evalText('evil-state')), state);
      await s.press('C-c', 'C-c'); want.push(text + state + place); assert.deepEqual(sent(), want, s.E.echo); assert.equal(ran(), 1);
    }
  });

  // Also what a live evaluation may do once it can ask questions between two commands.
  test(`${mode}: no Scheme, macro or key put back sends a message without a key or a fresh y of the user`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); long(tree, 1, 1); tree.forks = true; return tree; });
    const { E, Ed, L } = s, lens = E.current, sent = () => s.fake.calls.filter(c => c.method === 'POST').length, wait = (ms: number) => new Promise(r => setTimeout(r, ms));
    const asked = () => /(?:Send this message|Start a new session).*y or n/.test((E.frame ?? E.implicit).prompt ?? '');
    const evaluate = (text: string) => { let done = false; assert.ok(s.dev.evaluate({ text, onResult: () => { done = true; } })); return () => done; };
    const device = (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true, undefined, true); };
    const back = '(unread-editor-key! "y" #t)', call = "(call-interactively 'agent-message-send)";
    const ways: [string, () => unknown][] = [
      ['an evaluation calls the command', () => evaluate(call)],
      ['an evaluation sends', () => evaluate('(agent-compose-send)')],
      ['an evaluation puts back a y first', () => evaluate(`(begin ${back} ${call})`)],
      ['an evaluation asks something else first', () => { evaluate(`(begin (y-or-n-p "Go on?") ${call})`); setTimeout(() => device('y'), 20); }],
      ['an evaluation, and a y typed ahead of the question', () => { evaluate(call); device('y'); }],
      ['a y typed ahead of a busy evaluation', () => { evaluate(`(begin (let loop ((i 0)) (when (< i 100000) (loop (+ i 1)))) ${call})`); device('y'); }],
      ['M-: with the keys of the user', () => device('M-:', ...'(agent-compose-send)', 'RET')],
      ['M-: calls the command', () => device('M-:', ...[...call].map(c => c === ' ' ? 'SPC' : c), 'RET')],
      ['the keys put back', () => L.evalText(`(for-each (lambda (k) (unread-editor-key! k #t)) '("y" "C-c" "C-c"))`)],
      ['a macro', () => { L.evalText('(evil-set-register #\\a "\\x03;\\x03;y")'); device('@', 'a'); }],
      ['replayed keys', () => Ed.replayMacro(['C-c', 'C-c', 'y'], 1)],
      ['a timer', () => L.evalText(`(run-with-timer 0 #f (lambda () ${call}))`)],
      ['a deferred command', () => Ed.deferCommand(() => Ed.runCommand(L.intern('agent-message-send')))],
    ];
    for (const key of ['P', 'F']) {
      Ed.setWindowBuffer(lens); E.current = lens; if (key === 'F') s.go('Turn 1 step 1'); await s.press(key, ...'hold on', 'ESC');
      const page = E.current, before = sent();
      let questions = 0;
      for (const [way, act] of ways) {
        assert.ok(E.current === page, way); act();
        for (let i = 0; i < 40 && !asked(); i++) await wait(5);
        // The question takes no answer but the user's own.
        if (asked()) { questions++; L.evalText(back); for (let i = 0; i < 40 && asked(); i++) await wait(5); assert.ok(!asked(), `${way}: ${E.echo}`); }
        device('C-g'); await wait(20); device('ESC'); await wait(20);
        assert.equal(sent(), before, way); assert.equal(page.text, 'hold on', way);
      }
      assert.ok(questions > 1, 'some reach the question');
      // The user's own y is one, where an evaluation may ask.
      const done = evaluate(call); for (let i = 0; i < 100 && !asked() && !done(); i++) await wait(5);
      if (asked()) device('y'); else device('C-c', 'C-c');
      for (let i = 0; i < 400 && sent() === before; i++) await wait(5); await s.settle(); await s.settle();
      assert.equal(sent(), before + 1); assert.ok(E.current !== page);
    }
  });

  test(`${mode}: prose is broken at any width: each line fits, and every word comes once and in order`, async t => {
    const s = await open(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); tree.you('Go'); return tree; });
    const width = (l: string) => [...l].reduce((n, c) => n + s.Ed.display.charWidth(c.codePointAt(0)), 0), bare = (l: string) => l.replace(/ /g, '');
    let seed = 7;
    const pick = <T,>(of: T[]) => of[(seed = seed * 48271 % 2147483647) % of.length];
    for (let i = 0; i < 600; i++) {
      const given = ' '.repeat(pick([0, 1, 4, 5, 6, 9, 30])) + pick(['', '▎', '• ', '1. ', '123456. ', '12345678) ']) +
        Array.from({ length: pick([1, 2, 6]) }, () => pick(['a', '字', 'word', '漢字漢字漢字漢字', 'unbrokenandlong', '🙂'])).join(pick([' ', '', '   ']));
      for (const columns of [1, 10, 11, 12, 13, 17, 40]) {
        const lines = (s.L.arr(s.L.call('agent-prose', [given, columns, true])) as Runtime[]).map(l => (s.L.arr(l) as Runtime[]).join('')), what = JSON.stringify([given, columns, lines]);
        assert.ok(lines.every(l => width(l) <= Math.max(10, columns)), what); assert.equal(lines.map(bare).join(''), bare(given), what);
      }
    }
  });

  // Only the owner is asked, which knows no evaluator.
  if (mode === 'direct') test('a history that is replaced while a long entry of it is read is stale, whichever part finds out', async t => {
    let tree!: FakeTree;
    const s = await setup(t, 'direct', hub => { tree = hub.report('o_x', { title: 'Page work' }); tree.you('Go'); tree.says('word '.repeat(40000)); });
    const { revision, nodes } = await s.owner.tree('o_x', {}), query = { entry: nodes.at(-1).id, revision };
    assert.equal((await s.owner.treeEntry('o_x', query, true)).text.length, 200000);
    const request = s.owner.request; let asked = 0;
    s.owner.request = async (...a: Parameters<typeof request>) => { const r = await request(...a); if (++asked === 1) tree.generation = 'g2'; return r; };
    assert.deepEqual(await s.owner.treeEntry('o_x', query, true), { stale: true });
    assert.equal(asked, 1);
  });
}
