// An agent's session in its views (scm/session-*.scm), in both evaluators, over the repository's mock of Workbench's tree
// route. Made-up sessions only.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './agent-list-frame.mts';
import type { FakeAgentHub } from './fake-agent-hub.mts';
import type { FakeTree } from './fake-agent-tree.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types

async function open(t: TestContext, mode: 'direct' | 'gen', fill: (tree: FakeTree, hub: FakeAgentHub) => void) {
  const s = await setup(t, mode, hub => { const tree = hub.report('o_x', { title: 'Page work' }); fill(tree, hub); tree.head = { ...tree.head, name: 'Page work', state: 'running', trail: [] }; });
  const { Ed, E, L } = s;
  t.after(() => { L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...E.buffers]) if (/^\*(?:Agent|Message|Entry|Combined|Sections|Two panes|Search first|Time line|Context)/.test(b.name)) Ed.retireOwnedBuffer(b, () => true); });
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
  const shown = () => Ed.windowList().map((w: Runtime) => w.buffer.name.replace(/[:*].*$|^\*/g, '') || w.buffer.name);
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

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: probe two`, async t => {
    const s = await open(t, mode, (tree, hub) => {
      work(tree); tree.note('compaction', 'Compacted', 'What was said so far, in short', { tokens: [150000, 12000] } as any);
      tree.you('Look at the other pages'); tree.push('thought', 'Thinking', 'Which pages are there?'); tree.says('A helper looks.');
      const call = tree.tool('Agent', 'Look at every page'); tree.helper(call, 'a_1', { says: 'Look at every page' });
      const sub = hub.report('o_x/a_1', { title: 'helper' }); sub.you('Look at every page'); sub.tool('Bash', 'ls', 'a\nb'); sub.says('There are two.');
      const cut = tree.tool('Bash', 'sleep 100'); tree.node(cut).state = 'stopped'; tree.note('interruption', 'Interrupted', '');
      tree.you('Go on'); tree.says('I go on.'); tree.tool('Bash', 'npm run build');
    });
    const show = (what: string) => console.log('=== ' + what + ' · ' + s.E.echo + ' · ' + s.shown() + ' · here: ' + s.here() + '\n' + s.text() + '\n---- ' + '\n' + s.reader());
    show('open');
    await s.go('Look at the other'); await s.press('TAB'); show('older open');
    await s.go('Which pages'); show('thought');
    await s.go('Look at every page'); show('helper'); await s.press('TAB'); show('helper open');
    await s.go('sleep 100'); show('stopped');
    await s.go('Make the header'); await s.press('TAB'); await s.go('Compacted'); show('compacted');
    const tree = s.fake.trees.get('o_x')!;
    await s.press('G'); show('G');
    tree.result(tree.rows.length, 'built'); tree.says('It is built.'); s.fake.changed?.('o_x'); await s.beat(); await s.beat(); show('after more');
    tree.you('Thank you'); tree.says('You are welcome.'); await s.beat(); await s.beat(); show('after a prompt');
  });
}
