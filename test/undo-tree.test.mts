import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { coreSource, startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

type Node = { id: number; parent: number | null; preferred: number | null };
const ed = await startEdwin({ configDir: null });
const tree = (globalThis as typeof globalThis & { EdHistory: {
  nodes(b: Edwin): Node[]; current(b: Edwin): number; text(b: Edwin, id: number): Promise<string>; checkout(b: Edwin, id: number): void;
} }).EdHistory;

async function insert(keys: string) { await ed.type(keys); await ed.keys('ESC'); }

test('Evil redo follows the preferred branch; undo-redo can choose either child', async () => {
  await ed.type(':e tree.txt\n');
  const b = ed.E.current;
  await insert('ibase');
  await insert('AX');
  const left = tree.current(b);
  await ed.keys('u'); assert.equal(b.text, 'base');
  await insert('AY');
  const right = tree.current(b);
  await ed.keys('u'); assert.equal(b.text, 'base');
  const middle = tree.current(b);
  assert.deepEqual(tree.nodes(b).filter(n => n.parent === middle).map(n => n.id), [left, right]);
  await ed.keys('C-r'); assert.equal(b.text, 'baseY');
  await ed.keys('u'); ed.eval('(undo-redo 1)'); assert.equal(b.text, 'baseX');
  await ed.keys('u'); ed.eval('(undo-redo 2)'); assert.equal(b.text, 'baseY');
  const version = b.ver;
  assert.equal(await tree.text(b, left), 'baseX');
  assert.equal(b.ver, version); assert.equal(b.text, 'baseY');
  tree.checkout(b, left); assert.equal(b.text, 'baseX');
  await ed.keys('u'); await ed.keys('C-r'); assert.equal(b.text, 'baseX');
});

test('checkout restores marker positions and recognizes the saved branch', async () => {
  await ed.type(':e tree-markers.txt\n');
  const b = ed.E.current;
  await insert('ihello');
  const anchor = b.marker(3);
  await ed.type('0dw');
  assert.equal(anchor.pos, 0);
  await ed.keys('u'); assert.equal(b.text, 'hello'); assert.equal(anchor.pos, 3);
  await insert('A world');
  const saved = tree.current(b);
  await ed.type(':w\n'); assert.equal(b.modified, false);
  await ed.keys('u'); ed.eval('(undo-redo 1)'); assert.equal(b.text, ''); assert.equal(b.modified, true);
  tree.checkout(b, saved); assert.equal(b.text, 'hello world'); assert.equal(b.modified, false); assert.equal(anchor.pos, 3);
});

test('retains only the last 500 groups and reconstructs the new root', async () => {
  await ed.type(':e tree-limit.txt\n');
  const b = ed.E.current;
  ed.eval('(define-command (history-test-insert) (insert "x"))');
  const cmd = ed.L.intern('history-test-insert');
  const told: number[] = [];
  for (let i = 0; i < 550; i++) {
    await ed.Ed.runCommand(cmd);
    if (ed.E.echo?.includes('tree-limit.txt: the oldest changes can no longer be undone')) told.push(i);
    ed.E.echo = '';
  }
  assert.deepEqual(told, [500], 'told once, at the first step that goes');
  const nodes = tree.nodes(b), root = nodes.find(n => n.parent === null)!;
  assert.equal(nodes.length, 501);
  assert.equal(await tree.text(b, root.id), 'x'.repeat(50));
  tree.checkout(b, root.id);
  assert.equal(b.text, 'x'.repeat(50));
  const beyond = /Already at oldest change; the ones before it are no longer kept/;
  assert.throws(() => ed.Ed.undoStep(b), beyond);
  // What a timer writes without a step ends the history before it, also at its oldest step.
  const unrecorded = () => ed.Ed.runTimer(() => { ed.E.noUndo = true; ed.Ed.editText(b, 0, 0, 'z'); });
  unrecorded(); assert.throws(() => ed.Ed.undoStep(b), beyond);
  ed.Ed.clearUndo(b); assert.throws(() => ed.Ed.undoStep(b), { message: /Already at oldest change$/ });
  await insert('iy'); unrecorded(); assert.throws(() => ed.Ed.undoStep(b), beyond);
});

test('a same-text replacement preserves the undo parent and both redo branches', async () => {
  await ed.type(':e tree-neutral.txt\n');
  const b = ed.E.current;
  await insert('ix'); await insert('Ay');
  const left = tree.current(b);
  await ed.keys('u'); await insert('Az');
  const right = tree.current(b);
  await ed.keys('u');
  const fork = tree.current(b), ver = b.ver;
  await ed.type('0');
  // Accept a same-text replacement through the interactive command loop.
  await ed.keys('M-%'); await ed.type('x\nx\n'); await ed.keys('!');
  assert.equal(b.text, 'x'); assert.ok(b.ver > ver);
  assert.equal(tree.current(b), fork);
  await ed.keys('u'); assert.equal(b.text, '');
  await ed.keys('C-r'); assert.equal(b.text, 'x');
  ed.eval('(undo-redo 1)'); assert.equal(b.text, 'xy'); assert.equal(tree.current(b), left);
  await ed.keys('u'); ed.eval('(undo-redo 2)'); assert.equal(b.text, 'xz'); assert.equal(tree.current(b), right);
});

test('the edit log is let go by size, but not while a command may still need it for its undo step', async t => {
  await ed.type(':e tree-large-log.txt\n');
  const b = ed.E.current, cap = 4 * 1024 * 1024, units = () => b.log.reduce((n: number, e: { del: string; ins: string }) => n + e.del.length + e.ins.length, 0);
  t.after(() => { ed.Ed.clearEditLog(b); b.text = ''; ed.Ed.clearEditLog(b); });
  for (const ch of ['a', 'b', 'c', 'd']) { b.text = ch.repeat(cap / 2 - 1); ed.Ed.captureSaveRevision(b); assert.ok(units() <= cap); }
  ed.Ed.clearEditLog(b); b.text = '';
  await insert('ione');
  const run = async (...texts: string[]) => {
    ed.L.CMD('history-test-replace', '', '', '', () => { for (const text of texts) b.text = text; return false; });
    await ed.Ed.runCommand(ed.L.intern('history-test-replace'));
    assert.ok(b.text === texts.at(-1));
  };
  const large = ['e', 'f'].map(ch => ch.repeat(2 * cap));
  await run(...large);
  await ed.keys('u'); assert.ok(b.text === 'one', 'a step over the size of the log is kept whole');
  await ed.keys('C-r'); assert.ok(b.text === large[1]);
  await ed.keys('u'); await ed.keys('u'); assert.equal(b.text, '');
  await ed.keys('C-r');
  const origin = b.ver, larger = ['g', 'h'].map(ch => ch.repeat(9 * cap));
  await run(...larger);
  assert.match(ed.E.echo, /tree-large-log.txt: this change was too large to keep for undo; earlier changes cannot be undone either/);
  assert.equal(ed.Ed.spanOf(b, origin), null, 'a stale incremental consumer must rebuild');
  assert.throws(() => ed.Ed.undoStep(b), /Already at oldest change; the ones before it are no longer kept/);
  await insert('A!');
  await ed.keys('u');
  assert.ok(b.text === larger[1], 'undo goes on after a step that could not be kept');
});

/* On LINES lines: what is typed, and whether it is a step of its own beside the lines (5000iab and a long Insert session are). */
const LINES = 5000, manyEdits: [name: string, act: () => Promise<void>][] = [
  [':%norm Ax', () => ed.type(':%norm Ax\n')],
  ['ggVGJ', () => ed.type('ggVGJ')],
  [':%s', () => ed.type(':%s/line/row and more/\n')],
  [':g', () => ed.type(':g/line/d\n')],
  ['5000iab', () => insert(`${LINES}iab`)],
  ['5000oab', () => insert(`${LINES}oab`)],
  ['a long Insert session', () => insert('i' + 'ab '.repeat(LINES / 2))],
];
for (const [name, act] of manyEdits) test(`${name} with thousands of edits is one step, and the steps before it stay`, async () => {
  await ed.type(`:e many-${manyEdits.findIndex(m => m[0] === name)}.txt\n`);
  const b = ed.E.current, text = Array.from({ length: LINES }, (_, i) => `a line ${i}\n`).join('');
  b.text = text; ed.Ed.clearEditLog(b); b.pt = 0;
  await insert('ione '); const one = b.text;
  await ed.type('dd'); const two = b.text, from = b.ver;
  await act();
  const after = b.text;
  assert.ok(after !== two); assert.ok(b.ver - from > 4096 || name === ':g' || name === 'ggVGJ', `${b.ver - from} edits`);
  for (let i = 0; i < 2; i++) {
    await ed.keys('u'); assert.ok(b.text === two, 'undo: ' + ed.E.echo);
    await ed.keys('u'); assert.ok(b.text === one, 'the step before: ' + ed.E.echo);
    await ed.keys('u'); assert.ok(b.text === text, 'the first step: ' + ed.E.echo);
    await ed.keys('C-r'); await ed.keys('C-r'); await ed.keys('C-r'); assert.ok(b.text === after, 'redo: ' + ed.E.echo);
  }
});

test('a step put between two states keeps the branches, their order and the default redo', () => {
  const Tree = (globalThis as Edwin).EdUndoTree;
  const t = new Tree('root', () => {}), add = (name: string) => t.append(name);
  const a = add('a'), b = add('b'); add('c');
  t.move(b); const d = add('d');
  t.move(t.root); const e = add('e');
  t.move(d); t.move(b);
  t.insert(a, 'new');
  const rows = () => { const c = t.entries(() => true); return Array.from({ length: c.size }, (_, i) => { const n = c.at(i), node = t.get(n.id); assert.equal(c.rank(n.id), i); return [node.data, node.depth, n.lane]; }); };
  assert.deepEqual(rows(), [['root', 0, 0], ['new', 1, 1], ['a', 2, 1], ['b', 3, 1], ['c', 4, 2], ['d', 4, 2], ['e', 1, 1]]);
  assert.equal(t.current, b);
  assert.deepEqual([t.root.preferred.data, t.root.preferred.preferred, a.preferred, b.preferred], ['new', a, b, d]);
  assert.deepEqual(t.path(e).up.map((n: Edwin) => n.data), ['b', 'a', 'new']);
});

/* The names of the states of T as the undo tree view lists them, checked against a plain walk from the oldest state:
   each state before its children, indented by the forks above it, with its number in the list and its parent. */
function listed(t: Edwin): string[] {
  const walk = (n: Edwin, lane: number, parent: number): Edwin[] => {
    const row = { name: n.data, lane, parent, rank: 0 }, below = lane + Number(n.children.length > 1);
    rows.push(row); row.rank = rows.length - 1;
    for (const child of n.children) walk(child, below, row.rank);
    return rows;
  };
  const rows: Edwin[] = [], c = t.entries(() => true);
  assert.deepEqual(Array.from({ length: c.size }, (_, i) => { const n = c.at(i); return { name: t.get(n.id).data, lane: n.lane, parent: c.follow(i, true, 1), rank: c.rank(n.id) }; }), walk(t.root, 0, 0));
  assert.equal(t.nodes().length, rows.length);
  return rows.map(r => r.name);
}
/* A tree with one state, a way to add a step of so many letters, and the steps the tree has let go. */
function newTree() {
  const gone: string[] = [], t = new (globalThis as Edwin).EdUndoTree('start', (name: string) => gone.push(name));
  return { t, gone, step(name: string, letters = 1) { const n = t.append(name); t.addWeight(letters); return n; } };
}

test('steps are kept up to 32 Mi letters, one more lets only the oldest go, and the newest stays at any size', () => {
  const { t, gone, step: add } = newTree(), whole = 32 * 1024 * 1024, quarter = whole / 4;
  for (const name of ['a', 'b', 'c', 'd']) add(name, quarter);
  assert.deepEqual(listed(t), ['start', 'a', 'b', 'c', 'd']);
  add('e', 1);
  assert.deepEqual(listed(t), ['a', 'b', 'c', 'd', 'e']);
  add('f', quarter - 1);
  assert.deepEqual(listed(t), ['a', 'b', 'c', 'd', 'e', 'f'], 'what the oldest step took is free again');
  add('g', 1);
  assert.deepEqual(listed(t), ['b', 'c', 'd', 'e', 'f', 'g']);
  assert.deepEqual(gone, ['a', 'b']);
  add('huge', 2 * whole);
  assert.deepEqual(listed(t), ['g', 'huge']);
  add('h');
  assert.deepEqual(listed(t), ['huge', 'h']);
});

test('past 501 states the side branches of the oldest go first, each as a whole, then the oldest itself', () => {
  const { t, gone, step } = newTree(), start = t.root;
  step('left'); const fork = step('left 1'); step('left 2'); t.move(fork); step('left 3');
  t.move(start); step('middle');
  t.move(start); const main = ['m0'], m0 = step('m0');
  step('twig'); t.move(m0);
  const on = (n: number) => { for (; n > 0; n--) { main.push(`m${main.length}`); step(main.at(-1)!); } };
  on(493);
  assert.equal(listed(t).length, 501); assert.deepEqual(gone, []);
  on(1);
  assert.deepEqual(gone.splice(0).sort(), ['left', 'left 1', 'left 2', 'left 3']);
  assert.deepEqual(listed(t), ['start', 'middle', 'm0', 'twig', ...main.slice(1)]);
  on(4);
  assert.deepEqual(gone.splice(0), ['middle']);
  assert.deepEqual(listed(t), ['start', 'm0', 'twig', ...main.slice(1)]);
  on(1);
  assert.deepEqual(gone.splice(0), ['m0']);
  assert.deepEqual(listed(t), ['m0', 'twig', ...main.slice(1)]);
  on(1);
  assert.deepEqual(gone.splice(0), ['twig']);
  on(3);
  assert.deepEqual(gone.splice(0), ['m1', 'm2', 'm3']);
  const names = main.slice(3);
  assert.deepEqual(listed(t), names);
  // A step made after going back, and a late one put before another, stand where they belong in the shorter list, too.
  const from = t.current.parent.parent;
  t.move(from); step('new');
  assert.deepEqual(listed(t).slice(-3), [...names.slice(-2), 'new']);
  t.insert(t.current, 'late');
  assert.deepEqual(listed(t).slice(-4), [...names.slice(-2), 'late', 'new']);
});

test('a new step at the oldest state of a full tree keeps that state', () => {
  const { t, step } = newTree(), start = t.root;
  for (let i = 0; i < 500; i++) step(`${i}`);
  t.move(start); step('new');
  assert.deepEqual(listed(t), ['start', 'new']);
});

test('a step on an older branch is listed under its parent, before the branches after it', () => {
  const { t, step } = newTree(), start = t.root;
  const a = step('a'); step('a1'); t.move(start); step('b'); step('b1'); t.move(start); step('c');
  t.move(a); step('a2');
  assert.deepEqual(listed(t), ['start', 'a', 'a1', 'a2', 'b', 'b1', 'c']);
});

test('a late step takes the place, the time and the branch number of the step it is put before', () => {
  const { t, step } = newTree(), start = t.root;
  step('a'); t.move(start); const b = step('b'); t.move(start); step('c');
  b.at = 1000;
  t.insert(b, 'late');
  assert.deepEqual(start.children.map((n: Edwin) => n.data), ['a', 'late', 'c']);
  assert.equal(b.parent.at, 1000);
  assert.deepEqual(listed(t), ['start', 'a', 'late', 'b', 'c']);
});

test('a view of the tree is outdated by a move, a late step and every step that lets old states go', () => {
  const { t, step } = newTree(), start = t.root;
  const outdates = (what: string, change: () => void) => { const c = t.entries(() => true); assert.ok(c.valid()); change(); assert.ok(!c.valid(), what); };
  step('side'); t.move(start); const first = step('0');
  outdates('a move', () => t.move(start));
  outdates('a move and a late step', () => { t.move(first); t.insert(first, 'late'); });
  for (let i = 1; i < 498; i++) step(`${i}`);
  assert.equal(t.nodes().length, 501);
  outdates('a side branch let go', () => step('498'));
  step('499');
  assert.equal(t.nodes().length, 501);
  outdates('the oldest state let go', () => step('500'));
});

test('the default redo after a jump is the state that was left by undo, and a jump alone sets none', () => {
  const { t, step } = newTree(), start = t.root;
  const a = step('a'); t.move(start); const b = step('b');
  t.move(a);
  assert.equal(a.preferred, null);
  t.move(start);
  assert.equal(start.preferred, a);
  t.move(b); t.move(start);
  assert.equal(start.preferred, b);
});

test('a state that is gone is refused in plain words', () => {
  assert.throws(() => newTree().t.get(-1), { message: 'Undo state is no longer available' });
});

test('a text many edits back is worked out by the source of its function alone, as a browser thread has it', async () => {
  const jobs = new Map<string, (m: unknown) => string>();
  const ctx = vm.createContext({ performance, setTimeout, EdPool: {
    ok: true, define(name: string, f: unknown) { jobs.set(name, vm.runInContext(`(${f})`, ctx)); }, async run(name: string, m: unknown) { return jobs.get(name)!(m); },
  } });
  for (const name of ['text', 'undo-tree']) { const { text, filename } = coreSource(name); vm.runInContext(text, ctx, { filename }); }
  const ops: [number, number, string][] = Array.from({ length: 200 }, (_, i) => [i % 7, i % 3, `<${i}>`]);
  let text = 'hello world';
  for (const [pos, del, ins] of ops) text = text.slice(0, pos) + ins + text.slice(pos + del);
  for (const again of [false, true]) assert.equal(await ctx.replayHistory('hello world', ops), text, again ? 'asked again' : 'asked first');
});

test('u inside a command that has changed the text is refused, and no step is lost', async () => {
  await ed.type(':e normal-undo.txt\n');
  const b = ed.E.current;
  await insert('ione'); await insert('A two'); await insert('A three');
  await ed.type(':normal xu\n');
  assert.match(ed.E.echo, /Cannot undo inside a command/); assert.equal(b.text, 'one two thre');
  for (const text of ['one two three', 'one two', 'one', '']) { await ed.keys('u'); assert.equal(b.text, text); }
  await ed.keys('C-r'); await ed.keys('C-r'); assert.equal(b.text, 'one two');
  await ed.type(':normal u\n'); assert.equal(b.text, 'one', 'before any change it undoes');
  await ed.keys('C-r'); assert.equal(b.text, 'one two');
});

test('a very large step stays when what was typed before it does not fit beside it', async () => {
  await ed.type(':e large-undo.txt\n');
  const b = ed.E.current;
  await insert('ione');
  ed.eval('(kill-new (make-string 3000000 #\\a))'); await ed.type('p');
  ed.eval('(kill-new (make-string 63000000 #\\b))'); await ed.type('p');
  assert.equal(b.text.length, 66_000_003);
  await ed.keys('u'); assert.equal(b.text.length, 3_000_003);
  await ed.keys('C-r'); assert.equal(b.text.length, 66_000_003);
});

for (const count of [100, 9000]) test(`${count} edits by a command in a text beside its own, or by a timer, are one step`, async () => {
  await ed.type(`:e side-${count}.txt\n`);
  const a = ed.E.current;
  await insert('ione'); await insert('A two');
  const edit = `(with-current-buffer "side-${count}.txt" (let loop ((i 0)) (when (< i ${count}) (goto-char 1) (insert "x") (loop (+ i 1)))))`;
  ed.eval(`(define-command (edit-beside) "Edit another text." (interactive) ${edit}) (global-set-key "<f9>" 'edit-beside)`);
  await ed.type(`:e other-${count}.txt\n`); await insert('iother');
  await ed.keys('<f9>');
  assert.ok(a.text === 'x'.repeat(count) + 'one two', ed.E.echo);
  await ed.keys('u'); assert.equal(ed.E.current.text, '', 'the text of the command has no step of it');
  await ed.type(`:e side-${count}.txt\n`); assert.equal(ed.E.current, a);
  const back = async () => {
    await ed.keys('u'); assert.equal(a.text, 'one two');
    await ed.keys('C-r'); assert.ok(a.text === 'x'.repeat(count) + 'one two'); await ed.keys('u');
    await ed.keys('u'); assert.equal(a.text, 'one');
    await ed.keys('C-r'); assert.equal(a.text, 'one two');
  };
  await back();
  ed.Ed.runTimer(() => ed.eval(edit)); assert.equal(a.text.length, count + 7);
  await back();
});

test('what :normal changed in another text keeps the steps of it', async () => {
  await ed.type(':e beside-a.txt\n');
  const a = ed.E.current;
  await insert('ione'); await insert('A two');
  await ed.type(':vsplit beside-b.txt\n'); await insert('ib');
  const b = ed.E.current; assert.notEqual(a, b);
  ed.eval('(define-command (go-beside) "Go to the other window." (interactive) (other-window 1)) (define-key evil-normal-state-map "Q" (quote go-beside))');
  await ed.type(':normal xQxx\n');
  assert.equal(b.text, ''); assert.equal(a.text, 'one t'); assert.equal(ed.E.current, a);
  await ed.keys('u'); assert.equal(a.text, 'one two');
  await ed.keys('u'); assert.equal(a.text, 'one'); await ed.keys('C-r');
  await ed.type('Q'); assert.equal(ed.E.current, b); await ed.keys('u'); assert.equal(b.text, 'b');
});

test('edits in another text keep their steps beside a step made in the background, an undo in the current text and a save', async () => {
  const { Ed, E } = ed;
  await ed.type(':e side-a.txt\n');
  const a = E.current;
  await insert('ione');
  const say = (text: string) => ed.eval(`(with-current-buffer "side-a.txt" (goto-char (point-max)) (insert "${text}"))`);
  await ed.type(':e side-b.txt\n'); await insert('ib');
  const b = E.current;
  const command = async (f: () => void) => {
    const { L } = ed;
    L.D('side-test-act', '', 'Act.', () => { f(); return false; });
    ed.eval('(define-command (side-test) "Act." (interactive) (side-test-act))');
    await Ed.runCommand(L.intern('side-test'));
  };
  const steps = async (...texts: string[]) => {
    Ed.setWindowBuffer(a);
    for (const text of texts) { await ed.keys('u'); assert.equal(a.text, text, E.echo); }
    for (let i = 0; i < texts.length; i++) await ed.keys('C-r');
    Ed.setWindowBuffer(b);
  };
  await command(() => { say(' 2'); Ed.applyBackgroundEdits(a, [[0, '', '#']]); say(' 3'); });
  assert.equal(a.text, '#one 2 3'); await steps('#one 2', 'one 2', 'one', '');
  await command(() => { say(' 4'); Ed.undoStep(b); });
  assert.equal(b.text, ''); assert.equal(a.text, '#one 2 3 4'); await steps('#one 2 3', '#one 2');
  await command(() => { say(' x'); Ed.undoStep(a); });
  assert.equal(a.text, '#one 2 3 4', 'an undo of the edit in the same command'); await steps('#one 2 3', '#one 2');
  let saved: (clean: boolean) => void = () => {};
  await command(() => { say(' 5'); saved = Ed.captureSaveRevision(a); say(' 6'); saved(true); });
  assert.equal(a.modified, true);
  Ed.setWindowBuffer(a);
  await ed.keys('u'); assert.equal(a.text, '#one 2 3 4 5'); assert.equal(a.modified, false, 'the saved text');
  await ed.keys('u'); assert.equal(a.text, '#one 2 3 4'); assert.equal(a.modified, true);
});

test('a timer that edits the text of a waiting command keeps its steps and those of the command', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e waiting.txt\n'); await insert('ione'); await ed.keys('C-x C-s');
  const b = E.current; assert.equal(b.modified, false, E.echo);
  let go = () => {};
  L.D('wait-test-act', '[INTERACTIVE]', 'Act.', () => {
    Ed.insertText(b, ' 1');
    return new Promise<false>(resolve => { go = () => { Ed.insertText(b, ' 3'); resolve(false); }; });
  });
  ed.eval('(define-command (wait-test) "Act." (interactive) (goto-char (point-max)) (wait-test-act))');
  const done = Ed.runCommand(L.intern('wait-test'));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(b.text, 'one 1');
  Ed.runTimer(() => Ed.insertText(b, ' 2'));
  go(); await done;
  assert.equal(b.text, 'one 1 2 3');
  const texts: [string, boolean][] = [];
  for (let i = 0; i < 4; i++) { await ed.keys('u'); texts.push([b.text, b.modified]); }
  assert.deepEqual(texts, [['one 1 2', true], ['one 1', true], ['one', false], ['', true]]);
});

test('an undo by a timer in one text keeps what the timer changed in another', async () => {
  const { Ed, E } = ed;
  await ed.type(':e timer-a.txt\n'); await insert('ione'); const a = E.current;
  await ed.type(':e timer-b.txt\n'); await insert('itwo'); const b = E.current;
  Ed.runTimer(() => { ed.eval('(with-current-buffer "timer-a.txt" (goto-char (point-max)) (insert " more"))'); Ed.undoStep(b); });
  assert.equal(b.text, ''); assert.equal(a.text, 'one more');
  Ed.setWindowBuffer(a);
  await ed.keys('u'); assert.equal(a.text, 'one'); await ed.keys('u'); assert.equal(a.text, '');
});

for (const n of [1, 9000]) test(`${n} edits by code outside any command, or by a callback, are a step and keep the steps before`, async () => {
  const { Ed, E } = ed;
  await ed.type(`:e outside-${n}.txt\n`); await insert('ione'); const b = E.current;
  const code = `(with-current-buffer "outside-${n}.txt" (goto-char (point-max)) (do ((i 0 (+ i 1))) ((= i ${n})) (insert "x")))`;
  const more = 'x'.repeat(n);
  ed.eval(code); // as an AI tool's or edwinctl's
  assert.equal(b.text, 'one' + more);
  await insert('A!');
  await ed.keys('u'); assert.ok(b.text === 'one' + more); await ed.keys('u'); assert.equal(b.text, 'one', E.echo);
  ed.eval(code);
  await ed.keys('u'); assert.equal(b.text, 'one', E.echo);
  await ed.type(`:e outside-other-${n}.txt\n`); await insert('itwo'); const other = E.current;
  Ed.runCallback(() => ed.eval(code)); // as a process filter's
  Ed.setWindowBuffer(b); assert.equal(b.text, 'one' + more);
  await ed.keys('u'); assert.equal(b.text, 'one', E.echo); await ed.keys('u'); assert.equal(b.text, '');
  await ed.keys('C-r');
  // In the middle of an insertion it is a part of that.
  await ed.type('Aab'); ed.eval(code); await ed.type('c'); await ed.keys('ESC');
  await ed.keys('u'); assert.equal(b.text, 'one', E.echo); await ed.keys('u'); assert.equal(b.text, '');
  Ed.setWindowBuffer(other); await ed.keys('u'); assert.equal(other.text, '');
});

/* What each `u` shows, from the end of a command that does FIRST, waits while a timer does BESIDE, and then does LAST in a saved
   file with TEXT; VIEWED: its undo tree was looked at before. */
async function waiting(name: string, text: string, viewed: boolean, first: (b: Edwin) => void, beside: (b: Edwin) => void, last: (b: Edwin) => void) {
  const { Ed, E, L } = ed;
  await ed.type(`:e ${name}.txt\n`); await insert('i' + text); await ed.keys('C-x C-s');
  const b = E.current; Ed.clearUndo(b); assert.equal(b.text, text); assert.equal(b.modified, false);
  if (viewed) tree.nodes(b);
  let go = () => {};
  L.D('wait-test-act', '', 'Act.', () => { first(b); return new Promise<false>(resolve => { go = () => { last(b); resolve(false); }; }); });
  ed.eval('(define-command (wait-test) "Act." (interactive) (wait-test-act))');
  const done = Ed.runCommand(L.intern('wait-test'));
  await new Promise(r => setTimeout(r, 20));
  Ed.runTimer(() => beside(b)); go(); await done;
  const shown: string[] = [];
  for (let i = 0; i < 5; i++) {
    shown.push(b.text + (b.modified ? ' changed' : ''));
    try { Ed.undoStep(b); } catch (e) { assert.match((e as Error).message, /Already at oldest/); break; }
  }
  return shown;
}
test('a text without steps, looked at or not, gets those of a command that waits and of a timer', async () => {
  const add = (s: string) => (b: Edwin) => { ed.Ed.insertText(b, s); };
  for (const viewed of [false, true])
    assert.deepEqual(await waiting('wait-new-' + viewed, 'o', viewed, add('A'), add('B'), () => {}), ['ABo changed', 'Ao changed', 'o']);
});
test('a command that takes back what a timer wrote while it waited keeps the steps before', async () => {
  const nothing = () => {}, put = (b: Edwin, ch: string) => { ed.Ed.editText(b, 0, 1, ch); b.modified = true; };
  assert.deepEqual(await waiting('wait-back', 'ab', true, nothing, b => { put(b, 'x'); }, b => { put(b, 'a'); }),
    ['ab changed', 'xb changed', 'ab']);
  assert.deepEqual(await waiting('wait-checked', 'ab', true, nothing, b => { put(b, 'x'); }, b => {
    put(b, 'a'); ed.eval('(apply-buffer-edits! (vector (vector 1 2 "z")))');
  }), ['zb changed', 'xb changed', 'ab']);
});
test('typing after an edit from outside is a step of its own', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e typed-beside.txt\n'); const b = E.current;
  const type = async (ch: string) => { L.set('last-command-event', L.mkchar(ch)); ed.eval('(goto-char (point-max))'); await Ed.runCommand(L.intern('self-insert-command'), ch); };
  await type('a'); ed.eval('(goto-char (point-max)) (insert "x")'); await type('b');
  assert.equal(b.text, 'axb');
  Ed.undoStep(b); assert.equal(b.text, 'ax'); Ed.undoStep(b); assert.equal(b.text, 'a');
});

test('typing after a callback wrote in the current text is a step of its own', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e typed-callback.txt\n'); const b = E.current;
  const type = async (ch: string) => { b.pt = b.rope.length; L.set('last-command-event', L.mkchar(ch)); await Ed.runCommand(L.intern('self-insert-command'), ch); };
  await type('a'); await type('a'); b.pt = 2; Ed.runCallback(() => Ed.insertText(b, 'x')); await type('b'); await type('b');
  assert.equal(b.text, 'aaxbb');
  for (const text of ['aax', 'aa', '']) { Ed.undoStep(b); assert.equal(b.text, text); }
});
test('a second timer in an insertion keeps the step in which a command took back the first one', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e two-timers.txt\n'); await insert('iab'); const b = E.current;
  const put = (ch: string) => { Ed.editText(b, 0, 1, ch); };
  let go = () => {};
  L.D('wait-test-act', '', 'Act.', () => new Promise<false>(resolve => { go = () => { put('a'); resolve(false); }; }));
  ed.eval('(define-command (wait-test) "Act." (interactive) (wait-test-act))');
  await ed.type('i');
  const done = Ed.runCommand(L.intern('wait-test'));
  await new Promise(r => setTimeout(r, 20));
  Ed.runTimer(() => put('x')); go(); await done;
  Ed.runTimer(() => put('y')); await ed.keys('ESC');
  assert.equal(b.text, 'yb');
  for (const text of ['ab', 'xb', 'ab', '']) { Ed.undoStep(b); assert.equal(b.text, text); }
});
test('a command or a callback that undoes and then writes keeps a step of what it wrote, and the redo', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e undo-write.txt\n'); const b = E.current;
  for (const [i, run] of [(f: () => void) => Ed.runCallback(f), async (f: () => void) => {
    L.D('undo-write-act', '[INTERACTIVE]', 'Act.', () => { f(); return false; });
    ed.eval('(define-command (undo-write) "Act." (interactive) (undo-write-act))'); await Ed.runCommand(L.intern('undo-write'));
  }].entries()) {
    await insert('ia'); const was = b.text;
    await run(() => { Ed.undoStep(b); Ed.insertText(b, 'x'); });
    const now = b.text; assert.match(now, /x/, 'run ' + i);
    Ed.undoStep(b); assert.equal(b.text, was.replace('a', ''));
    assert.deepEqual(tree.nodes(b).filter(n => n.parent === tree.current(b)).length, 2);
    Ed.redoStep(b); assert.equal(b.text, now);
  }
});
test('a checked edit after a command that took back what a timer wrote in an insertion keeps the steps before', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e checked-insert.txt\n'); const b = E.current; await insert('iab');
  let go = () => {};
  const put = (ch: string) => { Ed.editText(b, 0, 1, ch); b.modified = true; };
  L.D('checked-insert-act', '[INTERACTIVE]', 'Act.', () => new Promise<false>(resolve => { go = () => { put('a'); resolve(false); }; }));
  ed.eval('(define-command (checked-insert) "Act." (interactive) (checked-insert-act))');
  await ed.keys('i'); const done = Ed.runCommand(L.intern('checked-insert')); await new Promise(r => setTimeout(r, 20));
  Ed.runTimer(() => put('x')); go(); await done;
  Ed.applyWorkspaceOps([{ b, ops: [[0, 1, 'z']] }], null); assert.equal(b.text, 'zb'); await ed.keys('ESC');
  const texts = []; while (b.text) { Ed.undoStep(b); texts.push(b.text); }
  assert.deepEqual(texts, ['ab', 'xb', 'ab', '']);
});
test('a history cleared in the middle of a command: the saved text stays saved, and the rest is a step', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e cleared-middle.txt\n'); const b = E.current; await insert('iab');
  const act = async (f: () => void) => {
    L.D('cleared-act', '[INTERACTIVE]', 'Act.', () => { f(); return false; });
    ed.eval('(define-command (cleared) "Act." (interactive) (cleared-act))'); await Ed.runCommand(L.intern('cleared'));
  };
  await act(() => { Ed.markSaved(b); Ed.clearUndo(b); Ed.insertText(b, 'c'); });
  assert.equal(b.modified, true); Ed.undoStep(b); assert.deepEqual([b.text.length, b.modified], [2, false]);
  // In a text beside the command's own.
  await ed.type(':e cleared-other.txt\n'); const other = E.current; await insert('ia'); await ed.type(':e cleared-middle.txt\n');
  await act(() => { Ed.editText(other, 1, 0, 'b'); Ed.clearUndo(other); Ed.editText(other, 1, 1, ''); });
  assert.equal(other.text, 'a'); Ed.undoStep(other); assert.equal(other.text, 'ab');
  // What was forgotten does not count.
  const big = 'x'.repeat(40 * 1024 * 1024);
  await act(() => { Ed.insertText(b, big); Ed.clearUndo(b); Ed.insertText(b, big.slice(0, 25 * 1024 * 1024)); });
  assert.equal(b.rope.length, 65 * 1024 * 1024 + 2); Ed.undoStep(b); assert.equal(b.rope.length, 40 * 1024 * 1024 + 2);
});

test('undo to where a command cleared the history does not count as saved', async () => {
  const { Ed, E, L } = ed;
  await ed.type(':e cleared.txt\n'); await insert('ia'); await ed.keys('C-x C-s'); const b = E.current;
  assert.equal(b.modified, false);
  L.D('clear-test-act', '', 'Act.', () => { b.pt = b.rope.length; Ed.insertText(b, 'b'); Ed.clearUndo(b); Ed.insertText(b, 'c'); return false; });
  ed.eval('(define-command (clear-test) "Act." (interactive) (clear-test-act))');
  await Ed.runCommand(L.intern('clear-test'));
  assert.equal(b.text, 'abc'); Ed.undoStep(b);
  assert.equal(b.text, 'ab'); assert.equal(b.modified, true);
});

test('a macro counts as one state, and goes from the oldest end a step at a time', () => {
  const t = new (globalThis as Edwin).EdUndoTree('start', () => {}), step = (name: string, run?: number) => { t.append(name, run); t.addWeight(0); };
  for (let i = 0; i < 1000; i++) step('a', 1);
  for (let i = 0; i < 499; i++) step('b');
  assert.equal(t.nodes().length, 1500); assert.equal(t.root.data, 'start');
  step('b');
  assert.equal(t.nodes().length, 1500); assert.equal(t.root.run, 1, 'its first step is gone');
  step('b');
  assert.equal(t.nodes().length, 501); assert.equal(t.root.data, 'b', 'then all of them');
  assert.equal(t.macro(true), null);
});

test('a very long macro that was undone and left goes too', () => {
  const t = new (globalThis as Edwin).EdUndoTree('start', () => {}), step = (name: string, run?: number) => { t.append(name, run); t.addWeight(0); };
  for (let i = 0; i < 50_000; i++) step('a', 1);
  t.move(t.root);
  for (let i = 0; i < 600; i++) step('b');
  assert.equal(t.nodes().length, 501);
});

test('u takes back a whole macro also when a change hook writes on the way', async () => {
  await ed.type(':e macro-hook.txt\n'); const b = ed.E.current; await insert('iabcdef'); await ed.type('0');
  await ed.type('qqxxxq'); assert.equal(b.text, 'def'); await ed.keys('u'); await ed.keys('u'); await ed.keys('u');
  assert.equal(b.text, 'abcdef'); await ed.type('0@q'); assert.equal(b.text, 'def');
  ed.eval(`(define wrote #f) (define (once . _) (unless wrote (set! wrote #t) (save-excursion (goto-char (point-max)) (insert "!"))))
    (add-hook! 'after-change-functions once)`);
  try { await ed.keys('u'); assert.equal(b.text, 'abcdef!'); await ed.keys('u'); assert.equal(b.text, 'abcdef'); }
  finally { ed.eval("(remove-hook! 'after-change-functions once)"); }
});

test('of a history with a bound the oldest steps go, also those of the macro that runs', () => {
  const t = new (globalThis as Edwin).EdUndoTree('start', () => {}, 100);
  for (let i = 0; i < 150; i++) { t.append('a', 7); t.addWeight(0); }
  assert.equal(t.nodes().length, 100);
  const macro = t.macro(true)!;
  assert.equal(macro.to, t.root); assert.equal(macro.to.run, macro.run, 'only its last part is left');
});

test('undo-together makes one step of changes that come one after another, until something else changes the buffer', async () => {
  await ed.type(':e together.txt\n');
  const b = ed.E.current, add = (text: string, step: string) => ed.eval(`(undo-together '${step} (lambda () (save-excursion (goto-char (point-max)) (insert "${text}"))))`);
  await insert('iAsk');
  add(' one', 'a'); add(' two', 'a'); add(' three', 'a');
  assert.equal(b.text, 'Ask one two three');
  await ed.keys('u'); assert.equal(b.text, 'Ask');
  await ed.keys('C-r'); assert.equal(b.text, 'Ask one two three');
  add(' four', 'b'); add(' five', 'b');
  b.pt = 0; await insert('iI ');
  add(' six', 'b');
  assert.equal(b.text, 'I Ask one two three four five six');
  await ed.keys('u'); assert.equal(b.text, 'I Ask one two three four five');
  await ed.keys('u'); assert.equal(b.text, 'Ask one two three four five');
  await ed.keys('u'); assert.equal(b.text, 'Ask one two three');
});

test('text that undo or redo puts back has the text properties it had', async () => {
  await ed.type(':e properties.txt\n');
  const b = ed.E.current, runs = () => ed.eval("(map (lambda (range) (list (car range) (cadr range))) (text-property-ranges 'tag (point-min) (point-max)))");
  const same = (expected: string) => assert.equal(ed.L.S.write(runs()), expected);
  await insert('ione two three');
  ed.eval("(begin (put-text-property 5 8 'tag 'mine) (put-text-property 9 14 'tag 'other))");
  await ed.keys('0 w d w'); assert.equal(b.text, 'one three'); same('((5 10))');
  await ed.keys('u'); assert.equal(b.text, 'one two three'); same('((5 8) (9 14))');
  await ed.keys('C-r'); same('((5 10))');
  await ed.keys('u'); same('((5 8) (9 14))');
  await ed.keys('d d'); same('()');
  await ed.keys('u'); assert.equal(b.text, 'one two three'); same('((5 8) (9 14))');
});
