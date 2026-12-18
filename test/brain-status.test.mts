// The Brain dashboard (*Brain Status*, M-x brain-status) on the native Brain CLI route, with a synthetic brain
// program and records only: no process, no Brain. Each section is read on its own and keeps its last rows when
// its read fails, and those rows take no change; a read that was asked before a change cannot install over it;
// a confirmed change shows at its revision; undo is refused once the task changed since; a dashboard that is
// closed stops its reads, and one opened again is not written by them. b, a and n save through a held note's draft,
// the task text's saveHeld kind and the task draft: a lost answer is never sent again, an add is made again only
// after a fresh yes, and each draft can be left.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { L, E, Ed, host } = await startEdwin({ workers: false, mode });
type Props = Record<string, unknown>;
interface Task { id: string; kind: 'task'; title: string; tags: string[]; trust: string; revision: number; number: number; props: Props; body: string | null }
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const task = (n: number, title: string, props: Props): Task => ({ id: id(n), kind: 'task', title, tags: [], trust: 'owner', revision: 1, number: n, props, body: null });
let TASKS: Task[] = [];
interface Note { id: string; kind: 'note'; title: string; tags: string[]; revision: number; body: string; props: Props }
let NOTES: Note[] = [];
function reset() {
  NOTES = [{ id: id(90), kind: 'note', title: 'Recent note', tags: [], revision: 1, body: 'Note text', props: {} }];
  TASKS = [task(1, 'Alpha agenda task', { state: 'next', due: '2000-01-01' }), task(2, 'Beta next task', { state: 'next' }),
    task(3, 'Gamma waiting task', { state: 'waiting' }), task(4, 'Delta done task', { state: 'done', closed: '2026-01-01T10:00:00Z' })];
  writes.length = 0; reads.length = 0; fail.clear(); staleOpen = false;
}
const T = (n: number) => TASKS.find(t => t.number === n)!;
/* What brain was asked: each write's argv, and the kind of each read. */
const writes: string[][] = [], reads: string[] = [];
/* Reads of these kinds fail; with staleOpen the next open-task read answers each task as it was at revision 1. */
const fail = new Set<string>();
let staleOpen = false, lost = false, clash: string | null = null;
interface Hold { kind: string; arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void>; stopped: boolean }
const holds: Hold[] = [];
function hold(t: TestContext, kind: string) {
  const h: Hold = { kind, arrived: Promise.withResolvers(), release: Promise.withResolvers(), stopped: false };
  holds.push(h);
  t.after(() => h.release.resolve());
  return h;
}
const json = (x: unknown) => JSON.parse(JSON.stringify(x));
function apply(t: Task, argv: string[], input: unknown) {
  for (const a of argv) {
    const m = /^--([a-z-]+)=(.*)$/.exec(a);
    if (!m) continue;
    const [, k, v] = m;
    if (k === 'tag') t.tags = [...new Set([...t.tags, v])].sort();
    else if (k === 'untag') t.tags = t.tags.filter(x => x !== v);
    else if (k === 'title') t.title = v;
    else if (k === 'body-file') t.body = String(input);
    else if (k !== 'base-revision') { if (v === 'none') delete t.props[k]; else t.props[k] = v; }
  }
  t.revision++;
}
Object.assign(host, { runProgram: true });
L.D('%brain-spawn', 'PROGRAM ARGS INPUT TIMEOUT OUTPUT CANCEL', 'Synthetic Brain CLI.', async ([, args, input, , , cancel]: unknown[]) => {
  const argv = (L.arr(args) as unknown[]).map(String).slice(1), opt = (k: string) => argv.find(a => a.startsWith(`--${k}=`))?.split('=')[1];
  const kind = argv[0] === 'tasks' ? `tasks-${opt('state')}` : argv[0] === 'task' ? argv[1] : argv[0];
  if (kind === 'set' || kind === 'add' || kind === 'edit') writes.push(argv); else reads.push(kind);
  // A read answers what brain had when it was asked.
  const answer = (): unknown => {
    if (kind === 'whoami') return { actor_name: 'Fixture', trust: 'owner' };
    if (kind === 'agenda') return { overdue: TASKS.filter(t => t.props.state !== 'done' && String(t.props.due ?? '9') < opt('from')!), dated: [{ date: opt('from'), tasks: [] }], next: [] };
    if (kind === 'tasks-open') { const old = staleOpen; staleOpen = false; return { tasks: TASKS.filter(t => t.props.state !== 'done').map(t => old ? { ...t, revision: 1, title: t.title, props: { state: t.props.state } } : t) }; }
    if (kind === 'tasks-done') return { tasks: TASKS.filter(t => t.props.state === 'done') };
    if (kind === 'recent') return { results: NOTES };
    if (kind === 'show') return [...TASKS, ...NOTES].find(t => t.id === argv[argv.length - 1]) ?? null;
    return null;
  };
  const snapshot = json(answer());
  const h = holds.find(x => x.kind === kind);
  if (h) {
    holds.splice(holds.indexOf(h), 1);
    if (cancel !== false) L.apply(cancel, [() => { h.stopped = true; return false; }]);
    h.arrived.resolve(); await h.release.promise;
  }
  if (fail.has(kind)) return [L.intern('exited'), 1, '', `${kind} is away`, '', false];
  if (kind === 'set' || kind === 'add' || kind === 'edit') {
    // A write is made; with lost, its answer does not arrive.
    const last = argv[argv.length - 1], tags = argv.filter(a => a.startsWith('--tag=')).map(a => a.slice(6));
    let made: Task | Note;
    if (kind === 'set') apply(made = TASKS.find(x => x.id === last)!, argv, input);
    else if (kind === 'edit') { made = NOTES.find(x => x.id === last)!; made.body = String(input); made.revision++; }
    else if (argv[0] === 'task') TASKS.push(made = { ...task(TASKS.length + 10, last, { state: opt('state') ?? 'todo' }), tags, body: input === false ? null : String(input) });
    else NOTES.unshift(made = { id: id(91 + NOTES.length), kind: 'note', title: last, tags, revision: 1, body: String(input), props: {} });
    const answer = lost ? {} : clash === null ? made : { ...made, clashes: [{ field: 'body', was: clash }] };
    lost = false; clash = null;
    return [L.intern('exited'), 0, JSON.stringify(answer), '', '', false];
  }
  return snapshot === null ? [L.intern('exited'), 1, '', 'not in the fixture', '', false] : [L.intern('exited'), 0, JSON.stringify(snapshot), '', '', false];
});
L.set('brain-program', 'synthetic-brain');
// The dashboard's host is loaded by the desktop program only.
{
  const { coreSource } = await import('./headless.mts');
  const { text, filename } = coreSource('brain-status');
  (await import('node:vm')).runInThisContext(text, { filename });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(pred: () => unknown, what: string) {
  for (let i = 0; !pred(); i++) { if (i > 500) throw new Error(`timeout waiting for ${what}`); await sleep(10); }
}
const NAME = '*Brain Status*';
const dash = () => Ed.getBuffer(NAME);
const lines = (): string[] => dash().text.split('\n');
const messages = (): string => Ed.getBuffer('*Messages*').text;
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
/* The line of SECTION (the start of its heading) that shows TITLE. */
function lineOf(title: string, section: string) {
  const ls = lines(), from = ls.findIndex(l => /^[▾▸] /.test(l) && l.slice(2).startsWith(section));
  assert.ok(from >= 0, `the section ${section}`);
  for (let i = from + 1; i < ls.length && !/^[▾▸] /.test(ls[i]); i++) if (ls[i].includes(title)) return i;
  return -1;
}
function on(title: string, section: string) {
  const i = lineOf(title, section);
  assert.ok(i >= 0, `${title} in ${section}:\n${dash().text}`);
  dash().pt = Ed.lineStartB(dash(), i + 1);
}
const lineOn = (title: string, section: string) => lines()[lineOf(title, section)] ?? '';
const ready = () => !!dash() && !dash().text.includes('Refreshing') && dash().text.includes('Recent note');
async function open() {
  if (dash()) { Ed.markSaved(dash()); L.call('kill-buffer', [dash()]); }
  Ed.deleteOtherWindows();
  void Ed.callInteractively(L.intern('brain-status')).catch(() => {});
  await until(ready, 'the dashboard');
  E.current = dash();
}
async function saying(said: RegExp, what: () => Promise<unknown>) {
  const from = messages().length;
  await what();
  await until(() => said.test(messages().slice(from)), `a message like ${said}; said: ${messages().slice(from)}`);
}
const refresh = async () => { const n = reads.length; await keys('g'); await until(() => reads.length > n && ready(), 'a refresh'); };

test('a section whose read fails keeps its rows, which take no change, while another section is read again', async () => {
  reset(); await open();
  fail.add('agenda');
  Object.assign(T(2), { title: 'Beta renamed elsewhere', revision: 2 });
  T(1).revision = 5;
  await refresh();
  await until(() => lineOn('Beta renamed elsewhere', 'Next tasks'), 'the next tasks read again');
  assert.match(lines().find(l => l.includes('Today’s agenda'))!, /agenda is away/);
  assert.ok(lineOn('Alpha agenda task', 'Today’s agenda'), 'the agenda keeps its last rows');
  on('Alpha agenda task', 'Today’s agenda');
  await saying(/could not be read/, () => keys('x')); await sleep(50);
  assert.equal(writes.length, 0, 'a row of a section that could not be read takes no change');
  on('Alpha agenda task', 'Next tasks');
  await saying(/Saved 1\/1 Brain item/, () => keys('x'));
  assert.deepEqual(writes.map(w => w.slice(0, 3)), [['task', 'set', '--state=done']]);
  assert.ok(writes[0].includes('--base-revision=5'), `a task held in both changes from its row read just now, at the revision that read gave: ${writes[0]}`);
});

test('a read asked before a change does not install over it, and the change is not sent twice', async t => {
  reset(); await open();
  const read = hold(t, 'tasks-open');
  void keys('g');
  await read.arrived.promise;
  const write = hold(t, 'set');
  on('Beta next task', 'Next tasks');
  void keys('x');
  await write.arrived.promise;
  await until(() => lineOn('Beta next task', 'Next tasks').includes('saving'), 'the pending change');
  read.release.resolve(); await sleep(50);
  assert.match(lineOn('Beta next task', 'Next tasks'), /DONE.*saving/, 'the older read does not replace the pending change');
  await saying(/being changed|already running/, () => keys('x'));
  assert.equal(writes.length, 1, 'a task being changed is not changed again');
  await saying(/Saved 1\/1 Brain item/, async () => write.release.resolve());
  await until(() => ready() && lineOn('Beta next task', 'Recently done'), 'the done task');
  await sleep(50);
  assert.equal(writes.length, 1, 'nor afterwards');
  assert.equal(lineOf('Beta next task', 'Next tasks'), -1);
});

test('a confirmed change shows at its revision; an older read does not take it back', async () => {
  reset(); await open();
  on('Beta next task', 'Next tasks');
  const n = reads.length;
  await keys('p'); await until(() => E.prompt || E.mini, 'the priority prompt');
  await saying(/Saved 1\/1 Brain item/, () => keys('a'));
  await until(() => lineOn('Beta next task', 'Next tasks').includes('[#A]'), 'the confirmed priority');
  assert.equal(reads.filter(k => k === 'tasks-open').length, reads.slice(0, n).filter(k => k === 'tasks-open').length, 'shown without a read');
  staleOpen = true;
  await refresh();
  assert.match(lineOn('Beta next task', 'Next tasks'), /\[#A\]/, 'a read of an older revision is not shown over it');
});

test('undo is refused once the task changed since the change it undoes', async () => {
  reset(); await open();
  on('Beta next task', 'Next tasks');
  await keys('p'); await until(() => E.prompt || E.mini, 'the priority prompt');
  await saying(/Saved 1\/1 Brain item/, () => keys('a'));
  Object.assign(T(2), { revision: T(2).revision + 1, props: { ...T(2).props, priority: 'C' } });
  const n = writes.length;
  await saying(/changed since/, () => keys('u'));
  assert.equal(writes.length, n, 'no undo is sent');
  // Once a read shows a newer revision, undo is refused without asking.
  reset(); await open();
  on('Beta next task', 'Next tasks');
  await keys('p'); await until(() => E.prompt || E.mini, 'the priority prompt');
  await saying(/Saved 1\/1 Brain item/, () => keys('a'));
  Object.assign(T(2), { revision: T(2).revision + 1, title: 'Beta renamed elsewhere' });
  await refresh();
  await saying(/changed since/, () => keys('u'));
  assert.equal(writes.length, 1);
});

test('closing the dashboard stops its reads; one opened again is not written by them', async t => {
  reset(); await open();
  const one = E.sel, two = Ed.splitWindow(one, 'below');
  Ed.setWindowBuffer(dash(), two);
  const read = hold(t, 'agenda');
  void keys('g');
  await read.arrived.promise;
  const old = dash();
  Ed.markSaved(old); L.call('kill-buffer', [old]);
  assert.equal(read.stopped, true, 'the read of a closed dashboard is stopped');
  T(1).title = 'Alpha renamed';
  void Ed.callInteractively(L.intern('brain-status')).catch(() => {});
  await until(() => ready() && dash() !== old && lineOn('Alpha renamed', 'Today’s agenda'), 'the dashboard again');
  read.release.resolve(); await sleep(50);
  assert.ok(lineOn('Alpha renamed', 'Today’s agenda'), 'the old read writes nothing');
  assert.equal(lineOf('Alpha agenda task', 'Today’s agenda'), -1);
});

test('the lines are Scheme’s; a line procedure that fails is reported once and the host’s own line shown', async t => {
  reset(); await open();
  assert.match(lineOn('Beta next task', 'Next tasks'), /^ {2}task:2 {2}NEXT {2}Beta next task$/);
  const line = L.get('brain-status-item-line');
  t.after(() => L.set('brain-status-item-line', line));
  L.evalText(`(define (brain-status-item-line item) (string-append "> " (vector-ref item 4)))`);
  await refresh();
  assert.equal(lineOn('Beta next task', 'Next tasks'), '  > Beta next task');
  const from = messages().length;
  for (const bad of ['(lambda (item) 42)', '(lambda (item) (make-string 5000 #\\a))', '(lambda (item) (error "broken"))']) {
    L.evalText(`(define brain-status-item-line ${bad})`);
    await refresh();
    assert.match(lineOn('Beta next task', 'Next tasks'), /^ {2}task:2 {2}NEXT {2}Beta next task$/, bad);
  }
  assert.equal(messages().slice(from).split('\n').filter(m => m.startsWith('brain-status-item-line:')).length, 3, 'once for each procedure');
});

test('a change takes only the tasks the host picked, with fields bounded as the agenda bounds them', async () => {
  reset(); await open();
  on('Beta next task', 'Next tasks');
  const pick = L.call('%brain-status-pick', []) as unknown[];
  assert.equal(pick[1], 1); assert.equal(pick[2], 'Beta next task');
  assert.throws(() => L.call('%brain-status-change', [L.intern('beta-id'), L.listOf([L.S.cons('state', 'done')])]), /Expected the tasks/);
  for (const fields of [[L.S.cons('body', 'x')], [L.S.cons('add_tags', L.listOf(['a'.repeat(65)]))], [L.S.cons('title', 't'.repeat(1025))], [L.S.cons('base_revision', 9)]])
    assert.throws(() => L.call('%brain-status-change', [pick[0], L.listOf(fields)]));
  assert.equal(writes.length, 0);
  L.call('%brain-status-change', [pick[0], L.listOf([L.S.cons('state', 'done')])]);
  await until(() => writes.length === 1, 'the change');
  assert.deepEqual(writes[0].slice(-2), ['--', id(2)]);
});

test('? lists the keys below the dashboard and runs the one pressed, leaving no window or buffer behind', async () => {
  reset(); await open();
  const windows = Ed.windowList().length, n = reads.length;
  void keys('?');
  await until(() => Ed.getBuffer(' *Brain status keys*')?.text.includes('Mark done'), 'the menu');
  assert.match(Ed.getBuffer(' *Brain status keys*').text, /^Brain status keys .*\n\n/, 'the heading first, then a blank line');
  assert.equal(Ed.windowList().length, windows + 1);
  await keys('g');
  await until(() => reads.length > n && ready(), 'the refresh the menu ran');
  assert.equal(Ed.windowList().length, windows); assert.ok(!Ed.getBuffer(' *Brain status keys*'));
  assert.equal(E.current, dash());
});

test('a change whose answer is lost is not sent again, and nothing changes until the dashboard is read again', async t => {
  reset(); await open();
  on('Beta next task', 'Next tasks');
  lost = true;
  const read = hold(t, 'tasks-open');
  await saying(/Brain may have made it/, () => keys('x'));
  await read.arrived.promise;
  on('Gamma waiting task', 'Waiting');
  await saying(/g reads the dashboard again/, () => keys('x'));
  assert.equal(writes.length, 1, 'nothing is sent while the dashboard is unread');
  read.release.resolve();
  await until(() => ready() && lineOn('Beta next task', 'Recently done'), 'the read after it');
  on('Gamma waiting task', 'Waiting');
  await saying(/Saved 1\/1 Brain item/, () => keys('x'));
  assert.equal(writes.length, 2, 'a change is sent once the dashboard was read again');
});

test('after a lost answer only a read of every section lets changes through; a task\'s text saves on its own revision meanwhile', async () => {
  reset(); await open();
  on('Beta next task', 'Next tasks');
  lost = true;
  for (const k of ['agenda', 'recent']) fail.add(k);
  await saying(/Brain may have made it/, () => keys('x'));
  await until(() => ready(), 'the read after it');
  await refresh();
  on('Gamma waiting task', 'Waiting');
  await saying(/g reads the dashboard again/, () => keys('x'));
  // A task's text, read when it is opened, is saved against that revision, as the agenda's task draft is.
  await keys('b');
  await until(() => E.current.name.startsWith('*Brain body'), 'the body buffer');
  const body = E.current;
  Ed.insertText(body, 'More text. ');
  await saying(/Saved the text of: Gamma waiting task/, () => keys('C-x C-s'));
  assert.equal(writes.length, 2);
  L.call('kill-buffer', [body]); E.current = dash();
  await saying(/g reads the dashboard again/, () => keys('x'));
  fail.clear();
  await refresh();
  on('Gamma waiting task', 'Waiting');
  await saying(/Saved 1\/1 Brain item/, () => keys('x'));
  assert.equal(writes.length, 3);
});

test('a read under way when a change\'s answer is lost is dropped and does not let changes through', async t => {
  reset(); await open();
  const before = hold(t, 'tasks-open');
  void keys('g');
  await before.arrived.promise;
  lost = true;
  on('Beta next task', 'Next tasks');
  await saying(/Brain may have made it/, () => keys('x'));
  const after = hold(t, 'tasks-open');
  before.release.resolve();
  await after.arrived.promise;
  on('Gamma waiting task', 'Waiting');
  await saying(/g reads the dashboard again/, () => keys('x'));
  assert.equal(writes.length, 1, 'the read begun before the loss let nothing through');
  after.release.resolve();
  await until(() => ready(), 'the read after the loss');
  on('Gamma waiting task', 'Waiting');
  await saying(/Saved 1\/1 Brain item/, () => keys('x'));
  assert.equal(writes.length, 2);
});

/* b on the task or note at point, and the draft it opens. */
async function body(title: string, section: string) {
  on(title, section);
  await keys('b');
  await until(() => E.current !== dash() && E.current.text.length >= 0 && (E.current.brainBody || E.current.brainNote), 'the body');
  return E.current;
}
/* An answer typed by the user, as a question that wants fresh input takes it. */
const answer = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };

test('a task text save whose answer is lost is not sent again: the next save confirms it, or sends the rest when edited since', async () => {
  reset(); await open();
  Object.assign(T(2), { body: 'Beta text' });
  for (const edited of [false, true]) {
    E.current = dash();
    const b = await body('Beta next task', 'Next tasks'), n = writes.length;
    Ed.insertText(b, 'Lost. ');
    lost = true;
    await saying(/may have been saved; the next save checks Brain/, () => keys('C-x C-s'));
    assert.equal(writes.length, n + 1);
    if (edited) {
      b.pt = b.text.length; Ed.insertText(b, ' More.');
      await saying(/(^|\n)Brain has the earlier save of this task, and the draft has changed since; the next save sends the rest(\n|$)/, () => keys('C-x C-s'));
      assert.equal(writes.length, n + 1, 'the rest waits for the next save');
      await saying(/Saved the text of: Beta next task/, () => keys('C-x C-s'));
      assert.equal(writes.length, n + 2);
      assert.ok(writes.at(-1)!.includes(`--base-revision=${T(2).revision - 1}`), 'sent against the revision Brain gave the lost save');
    } else {
      await saying(/Brain had saved the text of: Beta next task/, () => keys('C-x C-s'));
      assert.equal(writes.length, n + 1, 'nothing is sent again');
    }
    assert.ok(!Ed.lifecycleDirty(b));
    assert.equal(T(2).body, b.text);
    L.call('kill-buffer', [b]);
  }
});

test('a task text save that replaced a text changed meanwhile is saved: the next save sends nothing', async () => {
  reset(); await open();
  Object.assign(T(2), { body: 'Beta text' });
  const b = await body('Beta next task', 'Next tasks');
  Ed.insertText(b, 'Mine. ');
  clash = 'Theirs';
  await saying(/it replaced a text changed meanwhile/, () => keys('C-x C-s'));
  assert.equal(writes.length, 1);
  assert.ok(!Ed.lifecycleDirty(b), 'Brain has the draft text');
  await saying(/No changes need to be saved/, () => keys('C-x C-s'));
  assert.equal(writes.length, 1, 'nothing is sent again');
  L.call('kill-buffer', [b]);
});

test('a note body save whose answer is lost is confirmed by the next save, without the dashboard', async () => {
  reset(); await open();
  const b = await body('Recent note', 'Recently changed notes');
  Ed.insertText(b, 'Lost. ');
  lost = true;
  await saying(/may have been saved; the next save checks Brain/, () => keys('C-x C-s'));
  L.call('kill-buffer', [dash()]);
  E.current = b;
  await saying(/Brain had saved this note: Recent note/, () => keys('C-x C-s'));
  assert.equal(writes.filter(w => w[0] === 'edit').length, 1);
  assert.equal(NOTES[0].body, 'Lost. Note text');
});

test('a and n add through the task draft and the note draft, which ask before adding again what may have been added', async () => {
  reset(); await open();
  await keys('a');
  await until(() => E.current.name === '*Task*', 'the task draft');
  for (const c of 'Added task') Ed.feedKey(c === ' ' ? 'SPC' : c);
  await keys('<escape>');
  lost = true;
  await saying(/C-c C-c asks before adding it again/, () => keys('C-c C-c'));
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 3), ['task', 'add', '--state=next']);
  await keys('C-c C-c'); await until(() => E.mini || E.prompt, 'the question');
  await answer('n'); await sleep(50);
  assert.equal(writes.length, 1, 'n adds nothing');
  await keys('C-c C-c'); await until(() => E.mini || E.prompt, 'the question');
  await saying(/added/i, () => answer('y'));
  assert.equal(writes.length, 2);
  // n: the note is created by its draft's first save.
  E.current = dash(); Ed.setWindowBuffer(dash());
  await keys('n'); await until(() => E.mini, 'the title prompt');
  for (const c of 'New note') Ed.feedKey(c === ' ' ? 'SPC' : c);
  await keys('RET');
  await until(() => E.current.brainNote?.id === null, 'the note draft');
  const note = E.current;
  assert.equal(writes.length, 2, 'n alone adds nothing');
  lost = true;
  await saying(/may have been created/, () => keys('C-x C-s'));
  await keys('C-x C-s'); await until(() => E.mini || E.prompt, 'the question');
  await answer('n'); await sleep(50);
  assert.equal(writes.length, 3, 'n adds nothing');
  assert.equal(NOTES.filter(x => x.title === 'New note').length, 1);
  assert.ok(Ed.bufferLive(note));
});

test('the dashboard closed, a task text being edited still saves, and is not dropped unasked', async () => {
  reset(); await open();
  const b = await body('Beta next task', 'Next tasks');
  Ed.insertText(b, 'Kept. ');
  L.call('kill-buffer', [dash()]);
  E.current = b;
  await saying(/Saved the text of: Beta next task/, () => keys('C-x C-s'));
  assert.equal(T(2).body, 'Kept. ');
  Ed.insertText(b, 'Dropped. ');
  assert.throws(() => L.call('kill-buffer', [b]), /unsaved changes/, 'not dropped unasked');
  assert.ok(Ed.bufferLive(b));
});

test('a task text, a note draft and the task draft can each be left, also after a save whose answer was lost', async () => {
  const physical = async (k: string) => { for (const x of Ed.kbd(k).split(' ')) Ed.feedKey(x, true, undefined, true); await Ed.whenIdle(); await sleep(20); };
  const from = async () => { reset(); await open(); Ed.deleteOtherWindows(); Ed.setWindowBuffer(dash()); };
  const drafts: Record<string, () => Promise<typeof E.current>> = {
    text: async () => { await from(); const b = await body('Beta next task', 'Next tasks'); Ed.insertText(b, 'x'); return b; },
    note: async () => {
      await from(); await keys('n'); await until(() => E.mini, 'the title prompt');
      for (const c of 'Left') Ed.feedKey(c);
      await keys('RET'); await until(() => E.current.brainNote, 'the note draft'); return E.current;
    },
    task: async () => { await from(); await keys('a'); await until(() => E.current.name === '*Task*', 'the task draft'); for (const c of 'Left') Ed.feedKey(c); await keys('<escape>'); return E.current; },
  };
  for (const lostFirst of [false, true]) for (const [kind, make] of Object.entries(drafts))
    for (const way of [...kind === 'task' ? ['C-c C-k'] : [], 'kill-buffer', ': q ! RET', 'Z Q']) {
      const b = await make(), what = `${kind} ${way}${lostFirst ? ' after a lost answer' : ''}`;
      if (lostFirst) { lost = true; await saying(/may have|asks before/, () => keys(kind === 'task' ? 'C-c C-c' : 'C-x C-s')); }
      const sent = writes.length;
      if (way === 'kill-buffer') {
        await physical('<cmd:kill-buffer> RET');
        await until(() => /discard its unsaved changes/.test((E.frame ?? E.implicit).prompt ?? ''), `the kill confirmation: ${what}`);
        await physical('y');
      } else {
        await physical(way);
        if (way === 'C-c C-k') { await until(() => (E.frame ?? E.implicit).prompt, `the question: ${what}`); await physical('y'); }
      }
      assert.ok(!Ed.windowFor(b), `${what}: the draft is left`);
      // The task draft left by :q! or ZQ stays to be taken up again; the others are gone.
      assert.equal(Ed.bufferLive(b), kind === 'task' && (way === ': q ! RET' || way === 'Z Q'), what);
      assert.equal(writes.length, sent, `${what}: nothing is sent`);
      if (Ed.bufferLive(b)) { await keys('a'); assert.equal(E.current, b, `${what}: a takes it up again`); await physical('C-c C-k'); await physical('y'); }
    }
});

test('o lists a task\'s outgoing links; RET in the list follows the link on its line, refuses a line with none, and q leaves', async () => {
  reset();
  Object.assign(T(2), { links: [
    { rel: 'links_to', id: T(3).id, kind: 'task', title: 'Gamma waiting task' },
    { rel: 'links_to', id: id(90), kind: 'note', title: 'Recent note' },
  ] });
  await open(); Ed.deleteOtherWindows(); Ed.setWindowBuffer(dash());
  on('Beta next task', 'Next tasks');
  await keys('o');
  await until(() => E.current.name === '*Brain follow*', 'the link list');
  const list = E.current, dashWindow = Ed.windowFor(dash());
  assert.equal(list.text, '# Follow outgoing link: Beta next task\n\n## links to (2)\n' +
    `- [Gamma waiting task](brain:${T(3).id}) · task\n- [Recent note](brain:${id(90)}) · note\n`);
  assert.equal(list.mode, 'brain-mode');
  list.pt = 0;
  await saying(/No Brain link on this line/, () => keys('RET'));
  assert.equal(E.current, list);
  list.pt = list.text.indexOf('- [Gamma');
  await keys('RET');
  await until(() => E.current !== list, 'the link to open');
  assert.match(E.current.name, /Gamma waiting task/);
  assert.ok(Ed.windowFor(dash()) === dashWindow, 'the dashboard stays in its window');
  Ed.setWindowBuffer(list); E.current = list;
  const missing = Ed.getBufferCreate('missing-target');
  list.readOnly = false; list.text += `- [Gone](brain:${id(99)}) · note\n`; list.readOnly = true;
  list.pt = list.text.indexOf('- [Gone');
  await saying(/Brain link: /, () => keys('RET'));
  assert.equal(E.current, list, 'a link that cannot be opened leaves the list selected');
  void missing;
  await keys('q');
  assert.ok(!Ed.windowFor(list), 'q leaves the list');
  delete (T(2) as Partial<Task> & { links?: unknown }).links;
});

test('o on a task with one link opens it, and following a link outside a dashboard link list is refused', async () => {
  reset();
  Object.assign(T(2), { links: [{ rel: 'links_to', id: T(3).id, kind: 'task', title: 'Gamma waiting task' }] });
  await open(); Ed.deleteOtherWindows(); Ed.setWindowBuffer(dash());
  on('Beta next task', 'Next tasks');
  await keys('o');
  await until(() => /Gamma waiting task/.test(E.current.name), 'the one link');
  const other = Ed.getBufferCreate('not-a-link-list');
  other.text = `- [Gamma waiting task](brain:${T(3).id})\n`; other.pt = 3;
  Ed.setWindowBuffer(other); E.current = other;
  await assert.rejects(async () => L.call('brain-status-follow-link', []), /Not in a Brain status link list/);
  delete (T(2) as Partial<Task> & { links?: unknown }).links;
});

test('a link whose Brain answer arrives after a minibuffer opened is not opened', async t => {
  reset();
  Object.assign(T(2), { links: [
    { rel: 'links_to', id: T(3).id, kind: 'task', title: 'Gamma waiting task' },
    { rel: 'links_to', id: id(90), kind: 'note', title: 'Recent note' },
  ] });
  await open(); Ed.deleteOtherWindows(); Ed.setWindowBuffer(dash());
  on('Beta next task', 'Next tasks');
  await keys('o');
  await until(() => E.current.name === '*Brain follow*', 'the link list');
  const list = E.current;
  list.pt = list.text.indexOf('- [Gamma');
  const h = hold(t, 'show');
  Ed.feedKey('RET');
  await h.arrived.promise;
  void Ed.callInteractively(L.intern('execute-extended-command')).catch(() => {});
  await until(() => E.mini, 'the minibuffer');
  h.release.resolve();
  await sleep(50); await Ed.whenIdle();
  assert.ok(!E.buffers.some((b: { name: string }) => /Gamma waiting task/.test(b.name) && Ed.windowFor(b)), 'the link is not shown');
  await keys('C-g');
  delete (T(2) as Partial<Task> & { links?: unknown }).links;
});
