// Tasks of the second brain: the agenda Edwin computes from the open documents tagged issue, its keys, the draft a
// task is written or changed in, and the agenda that follows what others change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { L, E, Ed, brain, cur, keys, type, answer, pick, saying, command, start, lastSave, until, sleep, messages, scheme, tuesday } from './brain-frame.mts';
import type { Fields } from './fake-brain.mts';

tuesday();
const issue = (title: string, more: Fields = {}): Fields => ({ title, tags: ['issue'], state: 'todo', ...more });
const WEEK = [
  issue('Pay the invoice', { tags: ['issue', 'prv'], priority: 'A', due: '2026-11-07', names: ['task:20261101-080000'] }),
  issue('Call the plumber', { tags: ['home', 'issue'], scheduled: '2026-11-10T14:30' }),
  issue('Write the report', { state: 'next', due: '2026-11-12', scheduled: '2026-11-09', text: 'Two pages.\n' }),
  issue('Read the paper', { state: 'next' }),
  issue('Learn the cello', { state: 'someday' }),
  issue('Closed long ago', { state: 'done', resolved: '2026-11-01T10:00:00Z' }),
  { title: 'No task at all', state: 'next' },
];
const agenda = () => Ed.getBuffer('*Agenda*');
const lines = (): string[] => agenda().text.split('\n');
const lineOf = (title: string) => lines().findIndex(l => l.includes(title));
async function show(k: 'a' | 't', docs = WEEK) {
  const ids = await start(...docs);
  await pick('SPC m a', k);
  await until(() => cur().name === '*Agenda*' && agenda().agenda, 'the agenda');
  brain.asked = [];
  return ids;
}
function on(title: string) { const i = lineOf(title); assert.ok(i >= 0, `${title} is shown:\n${agenda().text}`); agenda().pt = Ed.lineStartB(agenda(), i + 1); if (E.sel.buffer === agenda()) E.sel.pt = agenda().pt; }
const draft = () => Ed.getBuffer('*Task*');
const body = async (id: string): Promise<Fields> => (await brain.doc(id)).body;

test('the week shows what is overdue, each day and the next actions; the list every open task by state', async () => {
  const ids = await show('a'), text = agenda().text as string;
  const order = ['Pay the invoice', 'Call the plumber', 'Write the report', 'Read the paper'].map(lineOf);
  assert.ok(order.every((n, i) => n >= 0 && (!i || n > order[i - 1])), text);
  assert.match(lines()[order[0]], /^ {2}task:20261101-080000 .*\[?#?A/); assert.match(lines()[order[1]], new RegExp(`^ {2}${ids[1].slice(-8)} .*14:30`));
  assert.equal(text.split('Write the report').length, 2, 'a planned day that was missed says less than the due date');
  for (const no of ['Closed long ago', 'Learn the cello', 'No task at all']) assert.equal(lineOf(no), -1, no);
  await pick('SPC m a', 't'); await until(() => lineOf('Learn the cello') >= 0, 'the list');
  const at = ['Read the paper', 'Write the report', 'Pay the invoice', 'Learn the cello'].map(lineOf);
  assert.ok(Math.max(at[0], at[1]) < at[2] && at[2] < at[3], agenda().text);
  assert.equal(lineOf('Closed long ago'), -1);
  await keys('q'); assert.equal(Ed.windowFor(agenda()), null);
});

test('more open tasks than one answer holds are all read', async () => {
  await show('t', Array.from({ length: brain.program ? 30 : 1100 }, (_, i) => issue(`Many ${i}`)));
  assert.equal(lines().filter(l => l.includes('Many ')).length, brain.program ? 30 : 1100);
});

test('the keys of a task change its fields on top of what was read, and the agenda shows it', async () => {
  const ids = await show('t'), id = ids[3], { base } = await brain.doc(id);
  on('Read the paper');
  await saying(/: waiting\n/, () => pick('t', 'w'));
  assert.deepEqual(lastSave(), { ref: id, base, set: { state: 'waiting' } });
  on('Read the paper'); await saying(/priority A\n/, () => pick('p', 'a'));
  on('Read the paper'); await saying(/due 2026-11-13\n/, () => answer('d', '+3d'));
  on('Read the paper'); await saying(/scheduled 2026-11-11 10:00\n/, () => answer('s', 'wed 10:00'));
  on('Read the paper'); await answer(':', '+work home -none');
  await until(() => /:work:home:|:home:work:/.test(lines()[lineOf('Read the paper')]), 'the tags');
  on('Read the paper'); await keys('e'); await until(() => E.mini, 'the title');
  assert.equal(E.minibuf.text, 'Read the paper'); await type(' twice'); await keys('RET');
  await until(() => lineOf('Read the paper twice') >= 0, 'the title');
  assert.deepEqual(await body(id), { title: 'Read the paper twice', tags: ['home', 'issue', 'work'], state: 'waiting', priority: 'A', due: '2026-11-13', scheduled: '2026-11-11T10:00' });
  on('Read the paper twice'); await saying(/not due\n/, () => keys('C-u d'));
  assert.equal((await body(id)).due, undefined);
});

test('a task that is done or cancelled gets the time it was resolved, and loses it when it is open again', async () => {
  const [a, b] = await show('t');
  on('Pay the invoice'); await saying(/: done\n/, () => keys('x'));
  const done = await body(a);
  assert.equal(done.state, 'done'); assert.match(String(done.resolved), /^2026-11-10T09:00:00[+-]\d\d:?\d\d$/);
  assert.equal(lineOf('Pay the invoice'), -1);
  on('Call the plumber'); await saying(/: cancelled\n/, () => pick('t', 'c'));
  assert.ok((await body(b)).resolved);
  await command('second-brain-node-find', a);
  const text = cur().text as string, at = text.indexOf('state: done');
  Ed.applyBufferEdits(cur(), [{ pos: at, del: 'state: done'.length, ins: 'state: next', target: at }]);
  await saying(/Saved in second-brain: Pay the invoice\n/, () => keys('C-x C-s'));
  assert.equal((await body(a)).resolved, undefined); assert.ok(!cur().text.includes('resolved')); assert.equal(cur().modified, false);
});

test('what somebody else changed beside it is said; the same field changed there stops the change', async () => {
  const [id] = await show('t');
  await brain.set(id, { due: '2026-12-24' });
  on('Pay the invoice'); await saying(/priority B; changed there meanwhile: due is now 2026-12-24\n/, () => pick('p', 'b'));
  await brain.set(id, { priority: 'C' });
  on('Pay the invoice'); await saying(/Changed there meanwhile: priority is now C/, () => pick('p', 'a'));
  assert.equal((await body(id)).priority, 'C');
  await until(() => /C/.test(lines()[lineOf('Pay the invoice')]), 'the agenda as second-brain has it');
});

test('a title of two lines stays so when its prompt is answered with what it showed', async () => {
  const [id] = await show('t', [issue('Two\nlines')]);
  on('Two lines');
  await command('second-brain-task-title', 'Two lines');
  assert.equal((await brain.doc(id)).body.title, 'Two\nlines');
});

test('a change whose answer is lost says so; the agenda then shows whether second-brain has it', async () => {
  const [id] = await show('t');
  brain.lose = 'after';
  on('Pay the invoice'); await saying(/it may have been saved/, () => pick('t', 'h'));
  assert.equal(brain.writes.length, 1); assert.equal((await body(id)).state, 'hold');
  const at = lineOf('Pay the invoice'); assert.ok(at > lineOf('Call the plumber'), 'read again: it is among those on hold');
});

test('o opens the document of a task with all its fields, and q in the agenda still returns', async () => {
  const ids = await show('a');
  on('Write the report'); await keys('o');
  await until(() => cur().brainNote?.id === ids[2], 'the document');
  assert.match(cur().text, /^---\ntitle: Write the report\ntags: issue\n/); assert.match(cur().text, /Two pages\.\n$/);
});

test('SPC o writes a task in a draft; C-c C-c adds it, once, though the answer is lost', async () => {
  await show('t');
  await keys('SPC o'); await until(() => cur() === draft(), 'the draft');
  assert.equal(draft().text, '---\ntitle: \nstate: todo\n---\n\n'); assert.equal(draft().evilState, 'insert');
  await type('Buy bulbs');
  await answer('C-c C-d', 'fri 17:00'); await pick('C-c ,', 'b'); await answer('C-c C-q', 'home garden');
  assert.equal(draft().text, '---\ntitle: Buy bulbs\nstate: todo\npriority: B\ndue: 2026-11-13T17:00\ntags: home garden\n---\n\n');
  await keys('ESC G A'); await type('For the hall.');
  brain.lose = 'after';
  await saying(/may have been saved, and C-c C-c again is safe/, () => keys('C-c C-c'));
  assert.equal(cur(), draft());
  await saying(/ added :garden:home:|added :home:garden:/, () => keys('C-c C-c'));
  const made = await brain.titled('Buy bulbs');
  assert.deepEqual(made.map((r: { body: Fields }) => r.body), [{ title: 'Buy bulbs', tags: ['garden', 'home', 'issue'], state: 'todo', priority: 'B', due: '2026-11-13T17:00', text: 'For the hall.' }]);
  await until(() => lineOf('Buy bulbs') >= 0, 'the agenda'); assert.ok(!draft());
});

test('RET changes a task in a draft: only what was changed is sent, and tags given meanwhile stay', async () => {
  const [, , id] = await show('t');
  on('Write the report'); await keys('RET'); await until(() => cur() === draft(), 'the draft');
  assert.equal(draft().text, '---\ntitle: Write the report\nstate: next\nscheduled: 2026-11-09\ndue: 2026-11-12\n---\n\nTwo pages.\n');
  await saying(/nothing changed/, () => keys('C-c C-c'));
  on('Write the report'); await keys('RET'); await until(() => cur() === draft(), 'the draft');
  await answer('C-c C-q', 'mine'); await answer('C-c C-s', '+1d');
  await brain.set(id, { tags: ['issue', 'theirs'] });
  await saying(/: saved; changed there meanwhile: tags is now/, () => keys('C-c C-c'));
  assert.deepEqual((await body(id)).tags, ['issue', 'mine', 'theirs']); assert.equal((await body(id)).scheduled, '2026-11-11');
});

test('a task draft that conflicts is kept; C-c C-c again puts it over what second-brain has', async () => {
  const [, , id] = await show('t');
  on('Write the report'); await keys('RET'); await until(() => cur() === draft(), 'the draft');
  Ed.insertText(draft(), 'Really: ', draft().text.indexOf('Write')); draft().modified = true;
  await brain.set(id, { title: 'Write the letter' });
  await saying(/Changed there meanwhile: title is now Write the letter\. The draft is kept/, () => keys('C-c C-c'));
  assert.equal(cur(), draft()); assert.equal((await body(id)).title, 'Write the letter');
  await saying(/: saved/, () => keys('C-c C-c'));
  assert.match(String((await body(id)).title), /Really: /);
});

test('a text of a task that somebody else changed is shown beside the draft', async () => {
  const [, , id] = await show('t');
  await brain.set(id, { text: 'Base' });
  await keys('r'); on('Write the report'); await keys('RET'); await until(() => cur() === draft(), 'the draft');
  draft().pt = draft().text.indexOf('Base'); Ed.insertText(draft(), 'Mine ');
  await brain.set(id, { text: 'Theirs' });
  await saying(/Changed there meanwhile: the text\. The draft is kept/, () => keys('C-c C-c'));
  assert.equal(cur(), draft());
  assert.ok(Ed.windowList().some((w: { buffer: { text: string; readOnly: boolean } }) => w.buffer.readOnly && /Theirs$/.test(w.buffer.text)));
  await saying(/: saved/, () => keys('C-c C-c'));
  assert.equal((await body(id)).text, 'Mine Base');
});

test('C-c C-k drops a draft after a question', async () => {
  await show('t');
  await keys('SPC o'); await until(() => cur() === draft(), 'the draft'); await type('Never mind');
  await keys('C-c C-k'); await until(() => (E.frame ?? E.implicit).prompt, 'the question'); await type('y');
  await until(() => !draft(), 'the draft to go');
  assert.equal(brain.writes.length, 0);
});

test('a line of the draft that is no field of a task is said by its number', async () => {
  await show('t');
  await keys('SPC o'); await until(() => cur() === draft(), 'the draft'); await type('Strict');
  const at = draft().text.indexOf('state');
  Ed.applyBufferEdits(draft(), [{ pos: at, del: 0, ins: 'repeat: +1w\n', target: at }]);
  await saying(/Line 3 is not a field of a task/, () => keys('C-c C-c'));
  assert.equal(brain.writes.length, 0);
  Ed.applyBufferEdits(draft(), [{ pos: at, del: 'repeat: +1w\n'.length, ins: '', target: at }]);
});

test('second-brain-task-add adds a task from Scheme, with the tags of brain-task-tags', async () => {
  await start();
  scheme('(set! brain-task-tags "home")');
  await command('second-brain-task-add', 'From Scheme', 'With text');
  scheme('(set! brain-task-tags "")');
  assert.deepEqual((await brain.titled('From Scheme'))[0].body, { title: 'From Scheme', tags: ['home', 'issue'], state: 'todo', text: 'With text' });
});

test('an agenda that is shown follows second-brain, and leaves point on its task', { timeout: 30000 }, async () => {
  const [id] = await show('t');
  on('Learn the cello');
  await brain.set(id, { title: 'Pay two invoices' });
  await until(() => lineOf('Pay two invoices') >= 0, 'the change', 10000);
  assert.match(lines()[Ed.lineNoB(agenda(), E.sel.pt) - 1], /Learn the cello/);
  const before = agenda().agenda.rows;
  await brain.add({ title: 'Only a note', text: '' });
  await sleep(5500);
  assert.equal(agenda().agenda.rows, before, 'a change that is no task reads nothing again');
  await keys('q'); brain.asked = []; await sleep(5500);
  assert.equal(brain.asked.length, 0, 'an agenda nobody sees asks nothing');
});

test('Scheme lays out the lines; a line that is none is refused', async () => {
  await show('t');
  const line = L.get('brain-agenda-task-line');
  try {
    scheme('(define (brain-agenda-task-line from section why day task) (vector (string-append "- " (vector-ref task 1)) (list 2 4 \'title)))');
    await keys('r'); await until(() => lines().includes('- Learn the cello'), 'the new lines');
    scheme('(define (brain-agenda-task-line from section why day task) 42)');
    const from = messages().length;
    await keys('r'); await until(() => /lines that are not an agenda/.test(messages().slice(from)), 'the refusal');
    assert.ok(lines().includes('- Learn the cello'), 'the agenda stays');
  } finally { L.set('brain-agenda-task-line', line); }
});
