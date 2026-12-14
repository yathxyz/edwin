// The Brain dashboard (*Brain Status*, M-x brain-status) on the native Brain CLI route, with a synthetic brain
// program and records only: no process, no Brain. Each section is read on its own and keeps its last rows when
// its read fails, and those rows take no change; a read that was asked before a change cannot install over it;
// a confirmed change shows at its revision; undo is refused once the task changed since; a dashboard that is
// closed stops its reads, and one opened again is not written by them.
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
const NOTE = { id: id(90), kind: 'note', title: 'Recent note', tags: [], revision: 1, body: 'Note text', props: {} };
function reset() {
  TASKS = [task(1, 'Alpha agenda task', { state: 'next', due: '2000-01-01' }), task(2, 'Beta next task', { state: 'next' }),
    task(3, 'Gamma waiting task', { state: 'waiting' }), task(4, 'Delta done task', { state: 'done', closed: '2026-01-01T10:00:00Z' })];
  writes.length = 0; reads.length = 0; fail.clear(); staleOpen = false;
}
const T = (n: number) => TASKS.find(t => t.number === n)!;
/* What brain was asked: each write's argv, and the kind of each read. */
const writes: string[][] = [], reads: string[] = [];
/* Reads of these kinds fail; with staleOpen the next open-task read answers each task as it was at revision 1. */
const fail = new Set<string>();
let staleOpen = false, lost = false;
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
    if (kind === 'recent') return { results: [NOTE] };
    if (kind === 'show') return TASKS.find(t => t.id === argv[argv.length - 1]) ?? NOTE;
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
  if (kind === 'set' && lost) { lost = false; apply(TASKS.find(x => x.id === argv[argv.length - 1])!, argv, input); return [L.intern('exited'), 0, '{}', '', '', false]; }
  if (kind === 'set') {
    const t = TASKS.find(x => x.id === argv[argv.length - 1])!;
    apply(t, argv, input);
    return [L.intern('exited'), 0, JSON.stringify(t), '', '', false];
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
  assert.throws(() => L.call('%brain-status-add', [L.intern('task'), 'x'.repeat(1025)]), /at most 1024/);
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

test('after a lost answer only a read of every section lets changes through, and a body save is refused meanwhile', async () => {
  reset(); await open();
  on('Beta next task', 'Next tasks');
  lost = true;
  for (const k of ['agenda', 'recent']) fail.add(k);
  await saying(/Brain may have made it/, () => keys('x'));
  await until(() => ready(), 'the read after it');
  await refresh();
  on('Gamma waiting task', 'Waiting');
  await saying(/g reads the dashboard again/, () => keys('x'));
  // The body of a task, opened now, is not saved either.
  await keys('b');
  await until(() => E.current.name.startsWith('*Brain body'), 'the body buffer');
  const body = E.current;
  Ed.insertText(body, 'More text. ');
  await saying(/g reads the dashboard again/, () => keys('C-x C-s'));
  assert.equal(writes.length, 1, 'nothing more is sent');
  Ed.markSaved(body); L.call('kill-buffer', [body]); E.current = dash();
  fail.clear();
  await refresh();
  on('Gamma waiting task', 'Waiting');
  await saying(/Saved 1\/1 Brain item/, () => keys('x'));
  assert.equal(writes.length, 2);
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
