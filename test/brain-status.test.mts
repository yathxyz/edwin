// The second-brain dashboard (*second-brain status*, M-x second-brain-status). Each section keeps its last rows when its read fails, and
// those take no change; a read that was asked before a change cannot install over it; undo is refused once the
// task changed since; a dashboard that is closed stops its reads, and one opened again is not written by them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { L, E, Ed, brain, keys, type, answer, pick, saying, start, until, sleep, messages, scheme, tuesday } from './brain-frame.mts';
import { coreSource } from './headless.mts';
import type { Fields } from './fake-brain.mts';

// The dashboard's host is loaded by the desktop program only.
{ const { text, filename } = coreSource('brain-status'); vm.runInThisContext(text, { filename }); }
tuesday();
const issue = (title: string, more: Fields = {}): Fields => ({ title, tags: ['issue'], state: 'next', ...more });
const DOCS = [issue('Alpha agenda task', { due: '2026-11-01' }), issue('Beta next task'), issue('Gamma waiting task', { state: 'waiting' }),
  issue('Delta done task', { state: 'done', resolved: '2026-11-02T10:00:00Z' }), { title: 'Recent note', tags: ['note'], text: 'Note text' }];
const dash = () => Ed.getBuffer('*second-brain status*');
const lines = (): string[] => dash().text.split('\n');
/* The line of SECTION (the start of its heading) that shows TITLE. */
function lineOf(title: string, section: string) {
  const ls = lines(), from = ls.findIndex(l => /^[▾▸] /.test(l) && l.slice(2).startsWith(section));
  assert.ok(from >= 0, `the section ${section}`);
  for (let i = from + 1; i < ls.length && !/^[▾▸] /.test(ls[i]); i++) if (ls[i].includes(title)) return i;
  return -1;
}
const lineOn = (title: string, section: string) => lines()[lineOf(title, section)] ?? '';
function on(title: string, section: string) {
  const i = lineOf(title, section);
  assert.ok(i >= 0, `${title} in ${section}:\n${dash().text}`);
  dash().pt = Ed.lineStartB(dash(), i + 1);
}
const loaded = () => !!dash() && !dash().text.includes('Refreshing') && dash().text.includes('Recent note');
const show = async () => { void Ed.callInteractively(L.intern('second-brain-status')).catch(() => {}); await until(loaded, 'the dashboard'); };
async function open(docs = DOCS) { const ids = await start(...docs); await show(); return ids; }
const refresh = async () => { const n = brain.reads.length; await keys('g'); await until(() => brain.reads.length >= n + 4 && loaded(), 'a refresh'); };
const body = async (id: string): Promise<Fields> => (await brain.doc(id)).body;
const OPEN = 'open=', saved = /Saved 1\/1 second-brain item/;
const away = (part: string) => { brain.instead = a => (a.path.includes(part) ? { code: 503, answer: { error: 'this is away' } } : null); };

test('the dashboard has what is due, the next and waiting tasks, what changed and what was done', async () => {
  const ids = await open();
  assert.match(lines()[0], /^second-brain · \S+ {3}\[\? keys\]$/);
  for (const [title, section] of [['Alpha agenda task', 'Today’s agenda'], ['Alpha agenda task', 'Next tasks'], ['Beta next task', 'Next tasks'],
    ['Gamma waiting task', 'Waiting'], ['Recent note', 'Recently changed'], ['Delta done task', 'Recently done']]) assert.ok(lineOf(title, section) > 0, `${title} in ${section}\n${dash().text}`);
  assert.equal(lineOf('Beta next task', 'Recently changed'), -1, 'a task is not among the notes');
  on('Beta next task', 'Next tasks');
  await saying(saved, () => keys('x'));
  assert.equal((await body(ids[1])).state, 'done'); assert.ok((await body(ids[1])).resolved);
  await until(() => loaded() && lineOn('Beta next task', 'Recently done'), 'the done task');
  await saying(/Undid 1\/1/, () => keys('u'));
  assert.deepEqual([(await body(ids[1])).state, (await body(ids[1])).resolved], ['next', undefined]);
});

test('a region changes every task in it, and one undo takes that back', async () => {
  const ids = await open();
  const a = lineOf('Alpha agenda task', 'Next tasks'), b = lineOf('Beta next task', 'Next tasks');
  dash().pt = Ed.lineStartB(dash(), Math.min(a, b) + 1);
  await keys('V j');
  await pick('p', 'b'); await until(() => /Saved 2\/2/.test(messages().slice(-300)), 'both');
  assert.deepEqual([(await body(ids[0])).priority, (await body(ids[1])).priority], ['B', 'B']);
  await saying(/Undid 2\/2/, () => keys('u'));
  assert.deepEqual([(await body(ids[0])).priority, (await body(ids[1])).priority], [undefined, undefined]);
});

test('a section whose read fails keeps its rows, which take no change, while another section is read again', async () => {
  const ids = await open();
  away(OPEN);
  await brain.set(ids[4], { title: 'Recent note renamed' });
  await refresh();
  assert.match(lines().find(l => l.includes('Next tasks'))!, /this is away/);
  assert.ok(lineOf('Beta next task', 'Next tasks') > 0, 'the last rows stay');
  assert.ok(lineOf('Recent note renamed', 'Recently changed') > 0);
  on('Beta next task', 'Next tasks');
  await saying(/could not be read/, () => keys('x'));
  assert.equal(brain.writes.length, 0);
  brain.instead = null;
  await refresh(); on('Beta next task', 'Next tasks');
  await saying(saved, () => keys('x'));
});

test('a read asked before a change does not install over it, and the change is not sent twice', async () => {
  await open();
  const read = brain.hold(OPEN);
  await keys('g'); await read.arrived;
  const write = brain.hold('/v1/save');
  on('Beta next task', 'Next tasks');
  await keys('x'); await write.arrived;
  await until(() => lineOn('Beta next task', 'Next tasks').includes('saving'), 'the pending change');
  read.release(); await sleep(50);
  assert.match(lineOn('Beta next task', 'Next tasks'), /DONE.*saving/, 'the older read does not replace the pending change');
  await saying(/already running/, () => keys('x'));
  await saying(saved, () => write.release());
  await until(() => loaded() && lineOn('Beta next task', 'Recently done'), 'the done task');
  assert.equal(brain.writes.length, 1);
  assert.equal(lineOf('Beta next task', 'Next tasks'), -1);
});

test('a confirmed change is not taken back by an older read', async () => {
  await open();
  const older = brain.instead, old = (await brain.raw('GET', '/v1/find?tag=issue&open=1&full=1&limit=1000'));
  on('Beta next task', 'Next tasks');
  await saying(saved, () => pick('p', 'a'));
  await until(() => lineOn('Beta next task', 'Next tasks').includes('[#A]'), 'the confirmed priority');
  brain.instead = a => (a.path.includes(OPEN) ? old : null);
  await refresh();
  assert.match(lineOn('Beta next task', 'Next tasks'), /\[#A\]/);
  brain.instead = older;
});

test('what somebody else changed while a key asked is not overwritten', async () => {
  const ids = await open();
  on('Beta next task', 'Next tasks');
  await keys('p'); await until(() => E.prompt, 'the key prompt');
  await brain.set(ids[1], { priority: 'C' });
  L.call('%brain-status-refresh', []);
  await until(() => lineOn('Beta next task', 'Next tasks').includes('[#C]'), 'the new priority');
  await saying(/Saved 0\/1.*priority is now C/, () => keys('b'));
  assert.equal((await body(ids[1])).priority, 'C');
});

test('undo is refused once the changed field was changed again', async () => {
  const ids = await open();
  on('Beta next task', 'Next tasks');
  await saying(saved, () => pick('p', 'a'));
  await brain.set(ids[1], { priority: 'C' });
  await saying(/priority is now C/, () => keys('u'));
  assert.equal((await body(ids[1])).priority, 'C');
});

test('a change whose answer is lost says so, is not sent again, and the dashboard is read again', async () => {
  const ids = await open();
  brain.lose = 'after';
  on('Beta next task', 'Next tasks');
  await saying(/Saved 0\/1.*it may have been saved/, () => keys('x'));
  await until(() => loaded() && lineOn('Beta next task', 'Recently done'), 'the read after it');
  assert.equal(brain.writes.length, 1); assert.equal((await body(ids[1])).state, 'done');
});

test('closing the dashboard stops its reads; one opened again is not written by them', async () => {
  const ids = await open();
  Ed.setWindowBuffer(dash(), Ed.splitWindow(E.sel, 'below'));
  const read = brain.hold(OPEN);
  await keys('g'); await read.arrived;
  const old = dash();
  Ed.markSaved(old); L.call('kill-buffer', [old]);
  assert.equal(read.stopped, true, 'the read of a closed dashboard is stopped');
  await brain.set(ids[0], { title: 'Alpha renamed' });
  await show();
  assert.ok(dash() !== old && lineOf('Alpha renamed', 'Today’s agenda') > 0);
  read.release(); await sleep(50);
  assert.ok(lineOf('Alpha renamed', 'Today’s agenda') > 0, 'the old read writes nothing');
});

test('the lines are Scheme’s; a line procedure that fails is reported once and the host’s own line shown', async () => {
  const [, id] = await open(), ref = id.replaceAll('-', '').slice(-8), own = `  ${ref}  NEXT  Beta next task`;
  assert.equal(lineOn('Beta next task', 'Next tasks'), own);
  const line = L.get('brain-status-item-line');
  try {
    scheme('(define (brain-status-item-line item) (string-append "> " (vector-ref item 4)))');
    await refresh();
    assert.equal(lineOn('Beta next task', 'Next tasks'), '  > Beta next task');
    const from = messages().length;
    for (const bad of ['(lambda (item) 42)', '(lambda (item) (make-string 5000 #\\a))', '(lambda (item) (error "broken"))']) {
      scheme(`(define brain-status-item-line ${bad})`);
      await refresh();
      assert.equal(lineOn('Beta next task', 'Next tasks'), own, bad);
    }
    assert.equal(messages().slice(from).split('\n').filter(m => m.startsWith('brain-status-item-line:')).length, 3, 'once for each procedure');
  } finally { L.set('brain-status-item-line', line); }
});

test('a change takes only the tasks the host picked, with fields bounded as the agenda bounds them', async () => {
  const ids = await open();
  on('Beta next task', 'Next tasks');
  const picked = L.call('%brain-status-pick', []) as unknown[], { cons } = L.S;
  assert.equal(picked[1], 1); assert.equal(picked[2], 'Beta next task');
  assert.throws(() => L.call('%brain-status-change', [L.intern('beta-id'), L.listOf([cons('state', 'done')])]), /Expected the tasks/);
  for (const f of [cons('body', 'x'), cons('add_tags', L.listOf(['a'.repeat(65)])), cons('title', 't'.repeat(1025)), cons('base', 9)])
    assert.throws(() => L.call('%brain-status-change', [picked[0], L.listOf([f])]));
  assert.equal(brain.writes.length, 0);
  L.call('%brain-status-change', [picked[0], L.listOf([cons('state', 'done')])]);
  await until(() => brain.writes.length === 1, 'the change');
  assert.equal(brain.writes[0].body.ref, ids[1]);
});

test('? lists the keys below the dashboard and runs the one pressed, leaving no window or buffer behind', async () => {
  await open();
  const windows = Ed.windowList().length, n = brain.reads.length;
  await keys('?');
  await until(() => Ed.getBuffer(' *second-brain status keys*')?.text.includes('Mark done'), 'the menu');
  assert.equal(Ed.windowList().length, windows + 1);
  await keys('g');
  await until(() => brain.reads.length > n && loaded(), 'the refresh the menu ran');
  assert.equal(Ed.windowList().length, windows); assert.ok(!Ed.getBuffer(' *second-brain status keys*'));
  assert.equal(E.current, dash());
});

test('RET opens a task or a note as its document, which saves without the dashboard', async () => {
  const ids = await open();
  for (const [title, section, i] of [['Beta next task', 'Next tasks', 1], ['Recent note', 'Recently changed', 4]] as const) {
    Ed.setWindowBuffer(dash()); on(title, section);
    await keys('RET'); await until(() => E.current.brainNote?.id === ids[i], title);
  }
  L.call('kill-buffer', [dash()]);
  await keys('G A'); await type(' More.');
  await saying(/Saved in second-brain: Recent note/, () => keys('C-x C-s'));
  assert.equal((await body(ids[4])).text, 'Note text More.');
});

test('a and n write a task and a document in their drafts', async () => {
  await open();
  await keys('a'); await until(() => E.current.name === '*Task*', 'the task draft');
  await type('Added task'); await saying(/ added/, () => keys('C-c C-c'));
  assert.equal((await brain.titled('Added task'))[0].body.state, 'next');
  await until(() => lineOf('Added task', 'Next tasks') > 0, 'the dashboard read again');
  Ed.setWindowBuffer(dash());
  await answer('n', 'New document'); await until(() => E.current.brainNote, 'the draft');
  assert.equal((await brain.titled('New document')).length, 0, 'the first save makes it');
  await saying(/Saved in second-brain: New document/, () => keys('ESC C-x C-s'));
  assert.equal((await brain.titled('New document')).length, 1);
});

test('drafts are not dropped unasked, and each can be left, also after a save whose answer was lost', async () => {
  const drafts: Record<string, () => Promise<unknown>> = {
    document: async () => { on('Beta next task', 'Next tasks'); await keys('RET'); await until(() => E.current.brainNote, 'the document'); Ed.insertText(E.current, 'x', E.current.text.length); E.current.modified = true; },
    task: async () => { await keys('a'); await until(() => E.current.name === '*Task*', 'the task draft'); await type('Left'); await keys('ESC'); },
  };
  for (const lost of [false, true]) for (const [kind, make] of Object.entries(drafts)) for (const way of [...kind === 'task' ? ['C-c C-k'] : [], '<cmd:kill-buffer> RET', ': q ! RET', 'Z Q']) {
    await open(); await make();
    const b = E.current, what = `${kind} ${way}${lost ? ' after a lost answer' : ''}`;
    if (lost) { brain.lose = 'after'; await saying(/may have been saved/, () => keys(kind === 'task' ? 'C-c C-c' : 'C-x C-s')); }
    const sent = brain.writes.length;
    await keys(way);
    if (!way.includes('Q') && !way.includes('!')) { await until(() => (E.frame ?? E.implicit).prompt, `the question: ${what}`); await keys('y'); }
    await until(() => !Ed.windowFor(b), `${what} to leave the draft`);
    // The task draft left by :q! or ZQ stays to be taken up again; the others are gone.
    assert.equal(Ed.bufferLive(b), kind === 'task' && (way.includes('!') || way.includes('Q')), what);
    assert.equal(brain.writes.length, sent, `${what}: nothing is sent`);
  }
});

test('o lists the links of a task, RET there follows one, l lists the backlinks', async () => {
  const [gamma, note] = await start(DOCS[2], DOCS[4]);
  await brain.add(issue('Beta next task', { text: `[words](id:${gamma}) and [more](id:${note})` })); await brain.add(issue('One link', { text: `[one](id:${gamma})` }));
  await show();
  on('Beta next task', 'Next tasks'); await keys('o');
  await until(() => E.current.name === '*second-brain follow*', 'the link list');
  const list = E.current;
  assert.match(list.text, /^# Follow outgoing link: Beta next task\n\n## Links \(2\)\n/);
  assert.ok(list.text.includes(`- [Gamma waiting task](id:${gamma}) · :issue:\n`), list.text);
  E.sel.pt = list.pt = 0; await saying(/No link on this line/, () => keys('RET'));
  list.pt = list.text.indexOf('- [Gamma'); await keys('RET');
  await until(() => E.current.brainNote?.id === gamma, 'the link'); assert.ok(Ed.windowFor(dash()));
  Ed.setWindowBuffer(list);
  list.readOnly = false; list.text += `- [Gone](id:${crypto.randomUUID()})\n`; list.readOnly = true;
  list.pt = list.text.indexOf('- [Gone');
  await saying(/second-brain link: /, () => keys('RET')); assert.equal(E.current, list);
  await keys('q'); assert.ok(!Ed.windowFor(list));
  Ed.setWindowBuffer(dash()); on('One link', 'Next tasks'); await keys('o');
  await until(() => E.current.brainNote?.id === gamma, 'the only link opens at once');
  Ed.setWindowBuffer(dash()); on('Gamma waiting task', 'Waiting'); await keys('l');
  await until(() => /Backlinks \(2\)/.test(E.current.text), 'the backlinks');
  await assert.rejects(async () => { Ed.setWindowBuffer(dash()); L.call('second-brain-status-follow-link', []); }, /Not in a second-brain status link list/);
});

test('a link whose answer arrives after a minibuffer opened is not opened', async () => {
  const [gamma, note] = await start(DOCS[2], DOCS[4]);
  await brain.add(issue('Beta next task', { text: `[words](id:${gamma}) and [more](id:${note})` }));
  await show();
  on('Beta next task', 'Next tasks'); await keys('o');
  await until(() => E.current.name === '*second-brain follow*', 'the link list');
  E.current.pt = E.current.text.indexOf('- [Gamma');
  const h = brain.hold('/v1/show');
  await keys('RET'); await h.arrived;
  void Ed.callInteractively(L.intern('execute-extended-command')).catch(() => {});
  await until(() => E.mini, 'the minibuffer');
  h.release(); await sleep(50);
  assert.ok(!Ed.windowList().some((w: { buffer: { brainNote?: unknown } }) => w.buffer.brainNote), 'the link is not shown');
  await keys('C-g');
});
