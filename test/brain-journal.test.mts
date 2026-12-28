// The daily journal in the second brain: one entry a day, made by its first save with the tags that hide it. An
// entry that is open, or whose tags hide nothing for the key that is used, is not written to, and what is made from
// an entry inherits its hiding tags.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { L, E, Ed, brain, cur, keys, type, answer, saying, command, start, lastSave, save, until, scheme, tuesday } from './brain-frame.mts';
import type { Fields } from './fake-brain.mts';

tuesday();
const entry = (date: string, text: string, tags = ['journal', 'prv']): Fields => ({ title: date, tags, text, journal: { date, tz: 'Europe/Berlin' } });
const day = async (d: string) => { await until(() => cur().brainNote?.journal?.date === d, `the entry of ${d}`); return cur(); };
const goto = async (d: string) => { await answer('ESC SPC n r d d', d); return day(d); };
const body = async (id: string): Promise<Fields> => (await brain.doc(id)).body;

test('today is a local draft: a blank save makes nothing, the first real one makes a hidden entry, the next changes its text', async () => {
  await start();
  await keys('SPC n r d t');
  const b = await day('2026-11-10');
  assert.equal(b.text, ''); assert.equal(b.modified, false); assert.equal(b.evilState, 'insert'); assert.match(b.name, /private/);
  await type(' '); await saying(/Write some text before saving/, () => keys('C-x C-s'));
  assert.equal(brain.writes.length, 0);
  await type('Evening.'); await saying(/Saved in second-brain: journal 2026-11-10\n/, () => keys('C-x C-s'));
  const { id } = b.brainNote, tz = (lastSave().body as { journal: { tz: string } }).journal.tz;
  assert.ok(tz);
  assert.deepEqual(await body(id), { title: '2026-11-10', tags: ['journal', 'prv'], text: ' Evening.', journal: { date: '2026-11-10', tz } });
  await type(' More.'); await saying(/Saved in second-brain/, () => keys('C-x C-s'));
  assert.deepEqual(lastSave().set, { text: ' Evening. More.' });
  assert.ok(!cur().text.includes('---'), 'an entry shows its text alone');
});

test('an entry opens at its end; the days before and after it with an entry are a key away', async () => {
  const ids = await start(entry('2026-10-01', 'First.'), entry('2026-10-20', 'Second.'), entry('2026-11-02', 'Third.'), { title: 'Not one', text: '', journal: 'a word' });
  const b = await goto('2026-10-20');
  assert.equal(b.brainNote.id, ids[1]); assert.equal(b.pt, 'Second.'.length); assert.equal(b.modified, false);
  await keys('ESC [ d'); await day('2026-10-01');
  await saying(/No previous second-brain journal entry/, () => keys('ESC [ d'));
  await keys('ESC ] d'); await day('2026-10-20'); await keys('ESC ] d'); await day('2026-11-02');
});

test('of two entries on a day the first written is shown, and the name says there are more', async () => {
  const [a] = await start(entry('2026-10-20', 'One.'), entry('2026-10-20', 'Two.'));
  const b = await goto('2026-10-20');
  assert.equal(b.brainNote.id, a); assert.match(b.name, /multiple entries/);
});

test('a second entry is not made for a day that got one meanwhile', async () => {
  await start();
  await goto('2026-10-20'); await type('Mine.');
  await brain.add(entry('2026-10-20', 'Theirs.'));
  await saying(/A journal entry now exists for this day/, () => keys('C-x C-s'));
  assert.equal((await brain.titled('2026-10-20')).length, 1); assert.equal(cur().text, 'Mine.');
});

test('a first save whose answer was lost makes no second entry', async () => {
  await start();
  await goto('2026-10-20'); await type('Once.');
  brain.lose = 'after';
  await saying(/may have been saved/, () => keys('C-x C-s'));
  await saying(/Saved in second-brain: journal/, () => keys('C-x C-s'));
  assert.equal((await brain.titled('2026-10-20')).length, 1);
});

test('a first save whose answer was lost can be taken back', async () => {
  await start();
  const b = await goto('2026-10-20'); await type('Wrong.');
  brain.lose = 'after';
  await saying(/may have been saved/, () => keys('C-x C-s'));
  Ed.applyBufferEdits(b, [{ pos: 0, del: b.text.length, ins: '', target: 0 }]);
  await saying(/Saved in second-brain: journal/, () => keys('C-x C-s'));
  assert.equal((await body(b.brainNote.id)).text ?? '', '');
});

test('an entry that is open is read-only, and one that lost its hiding tag is not written to', async () => {
  const [open, id] = await start(entry('2026-10-19', 'Open.', ['journal']), entry('2026-10-20', 'Hidden.'));
  const b = await goto('2026-10-19');
  assert.equal(b.brainNote.id, open); assert.equal(b.readOnly, true); assert.match(b.name, /open/);
  await goto('2026-10-20'); await type(' Secret.');
  await brain.set(id, { tags: ['journal'] });
  await saying(/tags is now|hiding tags have changed/, () => keys('C-x C-s'));
  assert.equal((await body(id)).text, 'Hidden.');
  await saying(/hiding tags have changed; nothing was sent/, () => keys('C-x C-s'));
  assert.equal((await body(id)).text, 'Hidden.');
});

test('a conflict shows what second-brain has beside the entry, kept out of the clipboard and the other buffers', async () => {
  const [id] = await start(entry('2026-10-20', 'Base.'));
  const b = await goto('2026-10-20'); await type(' Mine.');
  await brain.set(id, { text: 'Theirs.' });
  await saying(/Changed there meanwhile: the text/, () => keys('C-x C-s'));
  const shown = Ed.windowList().map((w: { buffer: { text: string } }) => w.buffer).find((x: unknown) => x !== b);
  assert.equal(shown.text, 'Theirs.'); assert.equal(shown.readOnly, true); assert.ok(shown.brainJournalComparison);
  await saying(/Saved in second-brain/, save); assert.equal((await body(id)).text, 'Base. Mine.');
});

test('a hiding tag that hides nothing for the key stops the save before anything is sent', { skip: !!brain.program }, async () => {
  await start();
  await goto('2026-10-20'); await type('Private.');
  brain.fake.hiding = {};
  try { await saying(/prv hides nothing for this second-brain key; nothing was sent/, () => keys('C-x C-s')); } finally { brain.fake.hiding = { prv: { seals: false }, log: { seals: false } }; }
  assert.equal(brain.writes.length, 0);
});

test('journal-hiding-tag #f writes open entries', async () => {
  await start();
  scheme('(set! journal-hiding-tag #f)');
  try {
    await goto('2026-10-20'); await type('For all.'); await saying(/Saved in second-brain/, () => keys('C-x C-s'));
    assert.deepEqual(lastSave().body.tags, ['journal']);
  } finally { scheme('(set! journal-hiding-tag "prv")'); }
});

test('a document, a link and a task made from an entry inherit its hiding tags', async () => {
  await start(entry('2026-10-20', 'About bulbs'));
  const b = await goto('2026-10-20');
  await keys('ESC'); await command('second-brain-new-note', 'From the journal');
  await until(() => cur().brainNote && !cur().brainNote.journal, 'the draft');
  assert.match(cur().text, /\ntags: note prv\n/);
  Ed.setWindowBuffer(b); b.pt = 6;
  await keys('v e'); Ed.deferCommand(() => Ed.callInteractively(L.intern('second-brain-node-insert')));
  await until(() => E.mini, 'the title');
  assert.match(E.mini.prompt, /inherits hiding tags prv/); assert.equal(brain.reads.filter(r => r.path.includes('title=')).length, 0);
  await type('Bulbs\n');
  await until(() => /^About \[bulbs\]\(id:/.test(b.text), 'the link');
  assert.deepEqual((await brain.titled('Bulbs'))[0].body, { title: 'Bulbs', tags: ['note', 'prv'], text: 'bulbs' });
  await keys('SPC o'); await until(() => cur().name === '*Task*', 'the draft');
  assert.match(cur().text, /\ntags: prv\n/);
  await type('Plant'); await answer('C-c C-q', ' garden');
  await saying(/Journal 2026-10-20: task added/, () => keys('C-c C-c'));
  assert.deepEqual((await brain.titled('Plant'))[0].body.tags, ['garden', 'issue', 'prv']);
});
