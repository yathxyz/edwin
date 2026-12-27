// The view Context of an agent's session (scm/session-context.scm), in both evaluators, over the repository's mock of
// Workbench's tree route. Made-up sessions only.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './agent-list-frame.mts';
import type { FakeTree } from './fake-agent-tree.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types

/** The session FILL makes, opened in Combined with windows of COLUMNS. */
async function open(t: TestContext, mode: 'direct' | 'gen', fill: (tree: FakeTree) => void, columns = 120) {
  let tree!: FakeTree;
  const s = await setup(t, mode, hub => { tree = hub.report('o_x', { title: 'Page work' }); tree.head = { ...tree.head, name: 'Page work', state: 'running', trail: [] }; tree.forks = true; fill(tree); });
  const { Ed, E, L } = s;
  t.after(() => { L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...E.buffers]) if (/^\*(?:Agent|Message|Fork|Entry|Combined|Two panes|Context)/.test(b.name)) Ed.retireOwnedBuffer(b, () => true); });
  L.evalText(`(require 'session-view) (set! agent-tree-columns (lambda () ${columns}))`);
  const settle = async () => { for (let i = 0; i < 4; i++) await s.settle(); };
  const key = (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true, undefined, true); };
  const press = async (...keys: string[]) => { key(...keys); await settle(); };
  const text = () => (E.current.text as string).split('\n').map(l => l.trimEnd()).join('\n').trim();
  const here = () => { const b = E.current; return (b.text as string).split('\n')[Ed.lineNoB(b, b.pt) - 1].trim(); };
  const go = async (needle: string) => {
    const i = (E.current.text as string).split('\n').findIndex(l => l.includes(needle)); assert.ok(i >= 0, `${needle} in\n${text()}`);
    E.current.pt = Ed.lineStartB(E.current, i + 1); L.evalText('(session--follow)'); await settle();
  };
  const beat = async () => { L.evalText('(session--beat)'); await settle(); };
  /** What stands under the head: the rows. */
  const rows = () => text().split('\n').slice(text().split('\n').findIndex(l => /size.*By time|size.*The biggest/.test(l)) + 1);
  /** Until the view is there, not until all is read. */
  const shown = async (name: string) => { while (!E.current.name.startsWith(`*${name}`) || !text()) await new Promise(r => setTimeout(r, 0)); };
  const posts = () => s.fake.calls.filter(c => c.method === 'POST');
  await s.open(); s.point(s.at('Page work')); await press('RET');
  L.evalText('(if session--timer (cancel-timer session--timer))'); // it would come between the steps of a test
  return { ...s, tree, settle, key, press, text, here, go, beat, rows, shown, posts };
}
/** A day's work: a question, and a change with a failure on the way. */
function work(tree: FakeTree) {
  tree.you('What does the page do?'); tree.says('I look at it.'); tree.tool('Read', 'page.ts', 'const page = 1;\n'.repeat(100)); tree.says('It shows **one** page.');
  tree.you('Make the header smaller'); tree.says('I run the tests first.'); tree.tool('Bash', 'npm test', 'ok 1\nError: header is too tall\n' + 'more words\n'.repeat(40), true);
  const edit = tree.tool('Edit', 'page.css'); Object.assign(tree.node(edit), { files: ['page.css'], lines: [1, 1], entry: { purpose: 'Shrink it', changes: [{ path: 'page.css', how: 'changed', diff: '-h1 { height: 4em }\n+h1 { height: 2em }' }] } }); tree.result(edit, 'The file was updated');
  tree.says('The header is smaller now.');
}
const compact = (tree: FakeTree, more = {}) => tree.note('compaction', 'Compacted', 'Compacted', { full: 'The page got a smaller header. '.repeat(10), ...more });
/** PROMPTS with STEPS each, compacted at the end of prompt AT. */
const long = (prompts: number, at = 0, steps = 100) => (tree: FakeTree) => {
  for (let i = 1; i <= prompts; i++) {
    tree.you(`Prompt ${i}.`); for (let k = 1; k <= steps; k++) { tree.says(`Turn ${i} step ${k}`); tree.tool('Read', `f-${i}-${k}.ts`, 'x'.repeat(100)); }
    if (i === at) compact(tree);
  }
};

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: what the next prompt is sent with, its size, and what takes the room`, async t => {
    const s = await open(t, mode, work); await s.press('M-6');
    assert.match(s.text(), /^2\.3k characters are sent with your next prompt\nThe agent’s instructions and tools are sent too and are not counted here\.\n/);
    assert.match(s.text(), /^■ Read and searched 1\.6k \(\d+%\) {3}■ Commands, other tools \d+ \(\d+%\) {3}■ Said and thought \d+ \(\d+%\)/m);
    assert.deepEqual(s.rows().map(l => l.replace(/^[^▸]*/, '')).slice(0, 4), ['▸ What does the page do?', '▸ big: Read page.ts', '▸ Make the header smaller  ✗ 1 failed', '▸ big: ✗ Run npm test']);
    assert.match(s.rows()[0], /^ *1\.7k +\d\d% █\S* *▸/); assert.match(s.rows().at(-1)!, /^ *2\.3k {2}Your next prompt goes here ─+$/);
    await s.go('npm test'); await s.press('TAB'); assert.match(s.text(), /\$ npm test\n +Error: header is too tall\n +more words/, 'a call opens to what it was given and what went wrong');
    await s.press('S'); assert.match(s.text(), /The biggest first/); assert.match(s.rows()[0], /Read page\.ts$/); assert.match(s.here(), /✗ Run npm test$/, 'point stays');
    assert.match(s.text(), /^All in the order of time: S$/m);
    await s.press('S'); assert.match(s.text(), /By time/); assert.match(s.here(), /✗ Run npm test$/);
    s.tree.head.lacks = [{ what: 'tokens', why: 'How many tokens it took is not saved.' }]; s.tree.you('Next'); await s.beat();
    assert.match(s.text(), /not counted here\. How many tokens it took is not saved\.$/m);
  });

  test(`${mode}: a compaction replaces what was before it, with its tokens where they are known`, async t => {
    const s = await open(t, mode, tree => { work(tree); compact(tree, { tokens: [180400, 12300] }); tree.says('Now the footer.'); tree.tool('Bash', 'sleep 100'); tree.facts = { tokens: { input: 51234, output: 700 } }; }, 60);
    await s.press('M-6');
    for (const l of s.text().split('\n')) assert.ok(s.Ed.display.strWidth(l) <= 60, l);
    assert.match(s.text().replace(/\n(?=\S)/g, ' '), /^\d+ characters are sent with your next prompt 51k tokens went in for the last answer here, the agent’s instructions and tools among them\./);
    assert.match(s.text(), /▸ Compacted, not sent any more: 2 prompts up\n +to 09:00$/m); assert.match(s.here(), /Still on/, 'where the reader was'); assert.match(s.text(), /▸ Compacted: its summary stands for all\n +before it {2}180k tokens became 12k$/m);
    assert.match(s.text(), /▸ Still on: Make the header smaller$/m); assert.doesNotMatch(s.text(), /What does the page/);
    await s.go('Compacted, not'); await s.press('TAB'); assert.match(s.text(), /^ *1\.7k +▸ What does the page do\?$/m, 'its size, and no bar');
    await s.go('Compacted: its'); await s.press('TAB'); assert.match(s.text(), /▾ Compacted: The page got a smaller header\./);
    await s.go('Still on'); await s.press('TAB'); assert.match(s.text(), /▸ Now the footer\./);
    const other = await open(t, mode, tree => { work(tree); compact(tree); tree.you('Go on'); tree.says('Yes.'); });
    await other.press('M-6'); assert.match(other.text(), /▸ Compacted: its summary stands for all before it$/m); assert.doesNotMatch(other.text(), /tokens|Still on/);
  });

  test(`${mode}: an abandoned branch is not sent, and a new session can start in it`, async t => {
    const s = await open(t, mode, tree => { tree.you('And the footer?'); const last = tree.says('It is tall.'); tree.you('Remove it'); tree.says('It is gone, all of it. '.repeat(20)); tree.push('turn', 'You', 'Shrink it', { branch: last }); tree.says('It is small.'); });
    await s.press('M-6'); const now = /^(\d+) characters are sent/.exec(s.text())![1]; assert.ok(+now < 60, now); assert.doesNotMatch(s.text(), /Remove it/, 'it is in the prompt it left');
    await s.go('And the footer'); await s.press('TAB'); assert.match(s.text(), /^ +\d+ +▸ Not sent, an abandoned branch: Remove it$/m);
    await s.go('Not sent'); await s.press('TAB'); await s.go('▸ Remove it'); await s.press('TAB'); await s.go('It is gone'); await s.press('E');
    assert.match(s.text(), new RegExp(`^A new session from the line below would start with \\d\\d\\d characters; your next prompt goes with ${now} characters$`, 'm'));
    assert.match(s.text(), /It is gone[^╰]*\n╰──▸ a new session starts here/); assert.match(s.E.echo, /^\d\d\d characters up to here/);
    await s.press('E'); assert.match(s.text(), /^\d\d characters are sent/); assert.doesNotMatch(s.text(), /╰──/);
  });

  test(`${mode}: of a long session what was said since the compaction is read, and until then the view says so`, async t => {
    const s = await open(t, mode, long(30, 8)), left = () => s.L.evalText('(length (source-missing (session--main-source)))'), before = left();
    assert.ok(before > 10, String(before)); s.key('M-6'); await s.shown('Context');
    assert.match(s.text(), new RegExp(`^At least \\d+k characters are sent with your next prompt\nStill reading up to ${before} prompts, back to the last compaction; until then the numbers are too small\\.$`, 'm'));
    assert.match(s.text(), /^ *… .*▸ Prompt 1\.$/m); await s.settle();
    assert.match(s.text(), /^\d+k characters are sent/); assert.doesNotMatch(s.text(), /reading|At least/); assert.ok(left() >= 5, 'what it replaced is left alone: ' + left());
    assert.match(s.text(), /^ *… +▸ Compacted, not sent any more: 8 prompts/m);
    await s.go('Compacted, not'); await s.press('TAB'); await s.go('Prompt 2.'); await s.press('TAB'); assert.match(s.text(), /▾ Prompt 2\.\n.*▸ 100 small steps: Read 100 times$/m, 'an old prompt is read when it is opened');
  });

  test(`${mode}: what cannot be read is said, asked for once, and read again with gr`, async t => {
    const s = await open(t, mode, long(30, 1)), request = s.owner.request; let asked = 0;
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('around=')) { asked++; throw new Error('a made-up fault'); } return request(...a); };
    await s.press('M-6'); assert.ok(asked <= 3, String(asked)); assert.match(s.text(), /^The numbers are too small: up to \d+ prompts could not be read \(a made-up fault\); gr tries again\.$/m);
    s.owner.request = request; await s.press('g', 'r'); await s.settle(); assert.match(s.text(), /^\d+k characters are sent/); assert.doesNotMatch(s.text(), /too small/);
  });

  test(`${mode}: reading goes on after a look for news that was on its way`, async t => {
    const s = await open(t, mode, long(30, 1));
    s.L.evalText('(session--beat)'); await s.press('M-6'); assert.doesNotMatch(s.text(), /reading|At least/);
  });

  test(`${mode}: what comes is counted, and the reader stays or goes on with the end`, async t => {
    const s = await open(t, mode, work); await s.press('M-6', 'G'); assert.match(s.here(), /Your next prompt goes here/);
    s.tree.you('And the footer?'); s.tree.tool('Bash', 'cargo build', 'x'.repeat(3000)); await s.beat();
    assert.match(s.text(), /^5\.3k characters/); assert.match(s.rows().at(-2)!, /big: Run cargo build$/); assert.match(s.here(), /Your next prompt goes here/);
    await s.go('What does'); s.tree.says('Built.'); await s.beat(); assert.match(s.here(), /What does the page do/);
    s.tree.note('compaction', 'Compacted', 'Compacted', { full: 'short' }); await s.beat();
    assert.match(s.text(), /^5 characters are sent/, 'a compaction begins it anew'); assert.match(s.text(), /not sent any more: 3 prompts/);
  });

  test(`${mode}: M-6 and back stay at the same entry`, async t => {
    const s = await open(t, mode, work);
    await s.go('Make the header'); await s.press('M-3'); await s.go('npm test'); await s.press('M-6'); assert.match(s.here(), /✗ Run npm test/);
    await s.press('M-3'); assert.match(s.here(), /npm test/);
    await s.go('What does'); await s.press('M-6'); assert.match(s.here(), /What does the page do/); await s.press('q'); assert.equal(s.E.current, s.list());
  });

  test(`${mode}: F starts a new session after what is at point, rows that stand together too, and RET at the end writes to the agent`, async t => {
    const s = await open(t, mode, tree => { tree.you('Look around'); for (let i = 1; i <= 3; i++) tree.says(`Look ${i}`); tree.says('Reading.'); tree.tool('Read', 'all.ts', 'y'.repeat(4000)); tree.you('Go on'); tree.says('Done.'); });
    const forked = async (text: string) => { assert.match(s.E.current.name, /^\*Fork after/); await s.press(...text, 'ESC', 'C-c', 'C-c'); return s.tree.rows.find(r => r.key === s.posts().at(-1)!.body!.node)!.full; };
    const view = () => s.E.buffers.find((b: Runtime) => b.name.startsWith('*Context')), back = async () => { s.Ed.setWindowBuffer(view()); s.E.current = view(); await s.press('G'); };
    await s.press('M-6'); await s.go('Look around'); await s.press('TAB'); await s.go('3 small steps'); await s.press('F');
    assert.match(view().text, /Look 3\n╰──▸ a new session starts here/); assert.match(view().text, /^A new session from the line below would start with 29 characters/m);
    assert.equal(await forked('go'), 'Look 3');
    await back(); await s.press('ESC', 'G'); assert.match(s.here(), /Your next prompt goes here/);
    await s.press('RET'); assert.match(s.E.current.name, /^\*Message to Page work/); await s.press(...'hi', 'ESC', 'C-c', 'C-c'); assert.deepEqual([s.posts().at(-1)!.path, s.posts().at(-1)!.body!.text], ['/v1/observed/o_x/message', 'hi']);
    await back(); await s.press('F'); assert.equal(await forked('on'), 'Done.');
  });

  test(`${mode}: it goes along with another view, in a window that is not selected, and draws only what has no line yet`, async t => {
    const s = await open(t, mode, long(300, 0, 7)); let asked = 0; const request = s.owner.request;
    s.owner.request = async (...a: Parameters<typeof request>) => { if (a[1].includes('around=')) asked++; return request(...a); };
    await s.press('M-6'); assert.doesNotMatch(s.text(), /reading|At least/); assert.ok(asked <= 6, 'a page brings many prompts: ' + asked);
    const view = s.E.current, line = () => { const w = s.Ed.allWindows().find((w: Runtime) => w.buffer === view); return view.text.split('\n')[s.Ed.lineNoB(view, w.pt) - 1]; };
    s.L.evalText(`(define the-view session--state) (split-window-right) (other-window 1) (switch-to-buffer "*scratch*")
      (define drawn 0) (let ((draw agent-tree-draw!)) (set! agent-tree-draw! (lambda (x) (set! drawn (+ drawn 1)) (draw x))))`);
    const show = (prompt: number, step?: number) => { s.L.evalText(`(let ((n (list-ref (sn-children (session-root)) ${prompt}))) (ss-point! the-view ${step === undefined ? 'n' : `(list-ref (sn-children n) ${step})`}))`); return s.L.evalText('drawn'); };
    assert.equal(show(100), 0); assert.match(line(), /Prompt 101\./); assert.equal(show(299), 0); assert.match(line(), /Prompt 300\./);
    assert.equal(show(200, 3), 1); assert.match(line(), /Turn 201 step 4/); assert.equal(show(200, 5), 1); assert.match(line(), /Turn 201 step 6/);
    assert.equal(s.E.current.name, '*scratch*'); s.L.evalText('(other-window 1) (delete-other-windows)');
  });
}
