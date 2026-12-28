// Documents of the second brain in Edwin: found as they are typed, opened as Markdown with their fields in front
// matter, saved as the fields that changed on top of what was read. Somebody else's change is taken over or shown,
// never overwritten unseen; an answer that is lost leads neither to a second document nor to a false conflict.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { L, E, Ed, brain, cur, keys, type, answer, saying, command, start, open, save, lastSave, until, sleep, scheme } from './brain-frame.mts';

const candidates = (): string[] => Ed.miniCandidates();
async function find() {
  Ed.deferCommand(() => Ed.callInteractively(L.intern('second-brain-node-find')));
  await until(() => E.mini?.prompt === 'Document: ', 'the picker');
}
const other = () => Ed.windowList().map((w: { buffer: unknown }) => w.buffer).find((b: unknown) => b !== cur());

test('a document opens with its fields above its text, and a save sends only what changed on top of what was read', async () => {
  const [id] = await start({ title: 'Plain note', tags: ['zoo', 'home'], text: 'First line\n', rating: 4, seen: ['a', 'b'], when: '2026-01-02', code: '007' });
  const b = await open(id), { base } = await brain.doc(id);
  assert.match(b.text, /^---\ntitle: Plain note\ntags: home zoo\n(.+\n){4}---\n\nFirst line\n$/);
  for (const line of ['code: 007', 'rating: 4', 'seen: ["a","b"]', 'when: 2026-01-02']) assert.ok(b.text.includes(`\n${line}\n`), line);
  assert.equal(b.mode, 'markdown-mode'); assert.equal(b.file, null); assert.equal(b.modified, false); assert.equal(b.pt, b.text.indexOf('First'));
  await saying(/No changes need to be saved/, () => keys('C-x C-s'));
  assert.equal(brain.writes.length, 0);
  await keys('i'); await type('My ');
  await saying(/Saved in second-brain: Plain note\n/, save);
  assert.deepEqual(lastSave(), { ref: id, base, set: { text: 'My First line\n' } });
  assert.equal(b.modified, false);
  const at = b.text.indexOf('rating: 4');
  Ed.applyBufferEdits(b, [{ pos: at, del: 'rating: 4\n'.length, ins: 'due soon: 2026-02-03\n', target: at }]);
  await saying(/Saved in second-brain/, save);
  assert.deepEqual(lastSave().set, { rating: null, 'due soon': '2026-02-03' });
  const { body } = await brain.doc(id);
  assert.deepEqual(body, { title: 'Plain note', tags: ['home', 'zoo'], text: 'My First line\n', seen: ['a', 'b'], when: '2026-01-02', code: '007', 'due soon': '2026-02-03' });
});

test('whatever a document holds is the same after it was opened, touched and saved', async () => {
  const body = { title: '"Quoted": a title', tags: ['two words', 'x'], text: '\n---\nA rule at the top\n', n: 1.5, yes: true, 'a: b': 'x', '-dash': 'y', list: [1, { a: 'b' }], object: { deep: ['x'] },
    number_text: '12', json_text: '{"a":1}', padded: ' x ', verse: 'one\ntwo', word: 'null', separator: 'a b' };
  const [id] = await start(body), b = await open(id);
  Ed.insertText(b, 'touched ');
  await saying(/Saved in second-brain/, save);
  assert.deepEqual(Object.keys(lastSave().set), ['text']);
  const { text, ...rest } = (await brain.doc(id)).body, { text: was, ...before } = body;
  assert.deepEqual(rest, before);
  assert.equal(text.replace('touched ', ''), was);
});

test('fields that cannot be read are said with their line, and nothing is sent', async () => {
  const [id] = await start({ title: 'Strict', text: 'x' }), b = await open(id);
  for (const [head, said] of [['title Strict', /Line 2: not a field/], ['title: a\ntitle: b', /Line 3: title is there twice/], ['title: a\nlist: [1', /Line 3: list is not readable as JSON/], ['text: a', /Line 2: the text stands below the fields/]] as const) {
    Ed.applyBufferEdits(b, [{ pos: 0, del: b.text.length, ins: `---\n${head}\n---\n\nx`, target: 0 }]);
    await saying(said, save);
  }
  Ed.applyBufferEdits(b, [{ pos: 0, del: b.text.length, ins: 'no fields', target: 0 }]);
  await saying(/two lines of ---/, save);
  assert.equal(brain.writes.length, 0); assert.equal(b.modified, true);
});

test('what somebody else changed beside a save is taken over and said', async () => {
  const [id] = await start({ title: 'Shared', tags: ['a'], text: 'Text\n', state: 'one' }), b = await open(id);
  await brain.set(id, { state: 'two', extra: 'new' });
  Ed.insertText(b, 'Mine. ');
  await saying(/Saved in second-brain: Shared; changed there meanwhile: .*state is now two/, save);
  assert.equal(b.modified, false); assert.match(b.text, /\nstate: two\n/); assert.match(b.text, /\nextra: new\n/);
  assert.deepEqual((await brain.doc(id)).body, { title: 'Shared', tags: ['a'], text: 'Mine. Text\n', state: 'two', extra: 'new' });
});

test('a text changed on both sides is a conflict: both are shown, and saving again puts mine over it', async () => {
  const [id] = await start({ title: 'Contested', text: 'Base\n' }), b = await open(id);
  await brain.set(id, { text: 'Theirs\n', by_them: 'kept' });
  Ed.insertText(b, 'Mine ');
  await saying(/Contested: Changed there meanwhile: .*the text.*saving again puts yours over it/, save);
  assert.equal(cur(), b); assert.equal(b.modified, true); assert.match(b.text, /Mine Base\n$/);
  const shown = other() as { text: string; readOnly: boolean };
  assert.match(shown.text, /Theirs\n$/); assert.equal(shown.readOnly, true);
  assert.equal((await brain.doc(id)).body.text, 'Theirs\n', 'nothing is overwritten unseen');
  await saying(/Saved in second-brain: Contested/, save);
  assert.deepEqual((await brain.doc(id)).body, { title: 'Contested', text: 'Mine Base\n', by_them: 'kept' });
});

test('a new text is not put into a document that somebody opened to others meanwhile', async () => {
  const [id] = await start({ title: 'Private', tags: ['prv'], text: 'Base\n' }), b = await open(id);
  await brain.set(id, { tags: ['public'] });
  Ed.insertText(b, 'Secret ');
  await saying(/Private: Changed there meanwhile: tags is now/, save);
  assert.equal((await brain.doc(id)).body.text, 'Base\n'); assert.match(b.text, /\ntags: public\n/);
  await saying(/Saved in second-brain/, save);
  assert.deepEqual((await brain.doc(id)).body, { title: 'Private', tags: ['public'], text: 'Secret Base\n' });
});

test('a save whose answer is lost is known again by the next one, whether second-brain had it or not', async () => {
  for (const lose of ['before', 'after'] as const) {
    const [id] = await start({ title: `Lost ${lose}`, text: 'Base\n' }), b = await open(id);
    Ed.insertText(b, 'One ');
    brain.lose = lose;
    await saying(/may have been saved, and saving again is safe/, save);
    assert.equal(b.modified, true);
    Ed.insertText(b, 'Two ');
    await saying(/Saved in second-brain: Lost \w+\n/, save);
    assert.match((await brain.doc(id)).body.text, /One Two Base\n|Two One Base\n/); assert.equal(b.modified, false);
    assert.equal(Ed.windowList().length, 1, 'no conflict with oneself');
  }
});

test('what somebody else wrote after a lost answer is a conflict still', async () => {
  const [id] = await start({ title: 'Overtaken', text: 'Base\n' }), b = await open(id);
  Ed.insertText(b, 'One ');
  brain.lose = 'after';
  await saying(/may have been saved/, save);
  await brain.set(id, { text: 'Theirs\n' });
  await saying(/Changed there meanwhile: the text/, save);
  assert.equal((await brain.doc(id)).body.text, 'Theirs\n');
});

test('typing during a save that took over another text does not put the old text over it unseen', async () => {
  const [id] = await start({ title: 'Busy', text: 'Base\n' }), b = await open(id);
  await brain.set(id, { text: 'Theirs\n' });
  const at = b.text.indexOf('Busy'), h = brain.hold('/v1/save');
  Ed.applyBufferEdits(b, [{ pos: at, del: 0, ins: 'Very ', target: at }]);
  await save(); await h.arrived;
  b.pt = b.text.indexOf('Base'); Ed.insertText(b, 'Mine ');
  await saying(/changed there meanwhile: the text; later edits are not saved yet/, () => h.release());
  assert.deepEqual((await brain.doc(id)).body, { title: 'Very Busy', text: 'Theirs\n' });
  await saying(/Changed there meanwhile: the text/, save);
  assert.equal((await brain.doc(id)).body.text, 'Theirs\n'); assert.match(b.text, /Mine Base\n$/);
  await saying(/Saved in second-brain/, save);
  assert.deepEqual((await brain.doc(id)).body, { title: 'Very Busy', text: 'Mine Base\n' });
});

test('an edit that says nothing, made during such a save, does not hide the text that was taken over', async () => {
  const [id] = await start({ title: 'Blank', text: 'Base\n' }), b = await open(id);
  await brain.set(id, { text: 'Theirs\n' });
  const at = b.text.indexOf('Blank'), h = brain.hold('/v1/save');
  Ed.applyBufferEdits(b, [{ pos: at, del: 0, ins: 'Very ', target: at }]);
  await save(); await h.arrived;
  Ed.applyBufferEdits(b, [{ pos: 4, del: 0, ins: '\n', target: 4 }]);
  await saying(/later edits are not saved yet/, () => h.release());
  await saying(/changed there meanwhile: the text/, save);
  assert.match(b.text, /Theirs\n$/); assert.equal(b.modified, false);
});

test('a read that was on its way during a save does not put the older text back', async () => {
  const [id] = await start({ title: 'Slow', text: 'Base\n' }), b = await open(id), h = brain.hold('/v1/show/');
  const reopened = open(id); await h.arrived;
  Ed.insertText(b, 'Mine ');
  await saying(/Saved in second-brain: Slow/, save);
  h.release(); await reopened;
  assert.match(b.text, /Mine Base\n$/); assert.equal((await brain.doc(id)).body.text, 'Mine Base\n');
});

test('typing during a save that conflicts meets the conflict again', async () => {
  const [id] = await start({ title: 'Clash', text: 'Base\n', state: 'one' }), b = await open(id);
  await brain.set(id, { text: 'Theirs\n', state: 'two' });
  const h = brain.hold('/v1/save');
  Ed.insertText(b, 'Mine ');
  await save(); await h.arrived;
  Ed.insertText(b, 'own ');
  await saying(/Changed there meanwhile/, () => h.release());
  await saying(/Changed there meanwhile/, save);
  assert.match(b.text, /\nstate: two\n/);
  await saying(/Saved in second-brain/, save);
  assert.deepEqual((await brain.doc(id)).body, { title: 'Clash', text: 'Mine own Base\n', state: 'two' });
});

test('a text taken back after a save whose answer was lost is taken back in second-brain too', async () => {
  for (const lose of ['before', 'after'] as const) {
    const [id] = await start({ title: `Back ${lose}`, text: 'Base\n' }), b = await open(id);
    Ed.insertText(b, 'Wrong ');
    brain.lose = lose;
    await saying(/may have been saved/, save);
    const at = b.text.indexOf('Wrong ');
    Ed.applyBufferEdits(b, [{ pos: at, del: 6, ins: '', target: at }]);
    assert.equal(b.modified, true);
    await saying(/Saved in second-brain/, save);
    assert.equal((await brain.doc(id)).body.text, 'Base\n'); assert.equal(b.modified, false);
  }
});

test('a save that is cut off after it took over another text leaves the draft on what it shows', async () => {
  const [id] = await start({ title: 'Cut', text: 'Base\n' }), b = await open(id);
  await brain.set(id, { text: 'Theirs\n' });
  const at = b.text.indexOf('Cut'), h = brain.hold('/v1/save');
  Ed.applyBufferEdits(b, [{ pos: at, del: 0, ins: 'Clean ', target: at }]);
  await save(); await h.arrived;
  brain.lose = 'before';
  await saying(/may have been saved/, () => h.release());
  assert.match(b.text, /Base\n$/);
  await saying(/Saved in second-brain: Clean Cut; changed there meanwhile: the text/, save);
  assert.deepEqual((await brain.doc(id)).body, { title: 'Clean Cut', text: 'Theirs\n' }); assert.match(b.text, /Theirs\n$/);
});

test('a new document that somebody changed before its lost save was sent again shows that change', async () => {
  await start();
  await command('second-brain-new-note', 'Shared soon');
  const b = cur();
  await keys('i'); await type('Mine');
  brain.lose = 'after';
  await saying(/may have been saved/, save);
  await brain.set(b.brainNote.id, { text: 'Theirs' });
  await saying(/Saved in second-brain: Shared soon; changed there meanwhile: the text/, save);
  assert.match(b.text, /Theirs$/); assert.equal((await brain.doc(b.brainNote.id)).body.text, 'Theirs');
});

test('typing while a lost first save is sent again does not hide what somebody else wrote', async () => {
  await start();
  await command('second-brain-new-note', 'Twice');
  const b = cur();
  await keys('i'); await type('Mine');
  brain.lose = 'after';
  await saying(/may have been saved/, save);
  await brain.set(b.brainNote.id, { text: 'Theirs' });
  const h = brain.hold('/v1/save');
  await save(); await h.arrived;
  Ed.applyBufferEdits(b, [{ pos: b.text.length, del: 0, ins: ' more', target: b.text.length }]);
  await saying(/later edits are not saved yet/, () => h.release());
  await saying(/Changed there meanwhile: the text/, save);
  assert.equal((await brain.doc(b.brainNote.id)).body.text, 'Theirs'); assert.match(b.text, /Mine more$/);
});

test('a first save and a change of it, both lost and then taken back, end as the draft says', async () => {
  await start();
  await command('second-brain-new-note', 'Thrice');
  const b = cur(), end = (del: number, ins: string) => Ed.applyBufferEdits(b, [{ pos: b.text.length - del, del, ins, target: b.text.length - del }]);
  end(0, 'One');
  brain.lose = 'after'; await saying(/may have been saved/, save);
  end(0, ' two');
  const h = brain.hold('/v1/save');
  await save(); await h.arrived;
  brain.lose = 'after'; await saying(/may have been saved/, () => h.release());
  end(4, '');
  await saying(/Saved in second-brain/, save);
  assert.equal((await brain.doc(b.brainNote.id)).body.text, 'One'); assert.match(b.text, /One$/);
});

test('an empty field and a name that ends in a space are kept as they are written', async () => {
  const [id] = await start({ title: 'Odd', 'odd ': 'x', text: 'Base\n' }), b = await open(id);
  assert.match(b.text, /\n"odd ": x\n/);
  const at = b.text.indexOf('"odd ');
  Ed.applyBufferEdits(b, [{ pos: at, del: 0, ins: 'summary: ""\n', target: at }]);
  await saying(/Saved in second-brain/, save);
  assert.deepEqual(lastSave().set, { summary: '' });
});

test('a new document is made by its first save, once, even when that answer is lost', async () => {
  await start();
  scheme("(set! brain-note-tags '(\"mine\"))"); brain.noteTags = ['prv'];
  await command('second-brain-new-note', 'Made here');
  const b = cur();
  assert.equal(b.text, '---\ntitle: Made here\ntags: note mine prv\n---\n\n'); assert.equal(b.pt, b.text.length); assert.equal(b.modified, true);
  assert.equal(brain.writes.length, 0);
  await keys('i'); await type('Body');
  brain.lose = 'after';
  await saying(/may have been saved/, save);
  await keys('A'); await type('!');
  await saying(/Saved in second-brain: Made here\n/, save);
  scheme("(set! brain-note-tags '())");
  const made = await brain.titled('Made here');
  assert.deepEqual(made.map((r: { body: unknown }) => r.body), [{ title: 'Made here', tags: ['mine', 'note', 'prv'], text: 'Body!' }]);
  assert.equal(b.brainNote.id, made[0].id);
});

test('typing after a save was sent stays unsaved', async () => {
  const [id] = await start({ title: 'Quick', text: 'Base\n' }), b = await open(id), h = brain.hold('/v1/save');
  Ed.insertText(b, 'One ');
  await save(); await h.arrived;
  Ed.insertText(b, 'Two ');
  await saying(/Saved in second-brain: Quick; later edits are not saved yet/, () => h.release());
  assert.equal(b.modified, true); assert.match((await brain.doc(id)).body.text, /^One Base/);
  await saying(/Saved in second-brain: Quick\n/, save);
  assert.equal((await brain.doc(id)).body.text.length, 'One Two Base\n'.length);
});

test('a refusal is said in second-brain’s words and keeps the draft', async () => {
  const [id] = await start({ title: 'Refused', text: 'x' }), b = await open(id);
  brain.instead = a => (a.method === 'POST' ? { code: 403, answer: { error: 'only the owner changes this' } } : null);
  Ed.insertText(b, 'y');
  await saying(/Refused: only the owner changes this/, save);
  assert.equal(b.modified, true); assert.equal(b.brainNote.lost.length, 0);
  assert.throws(() => L.call('kill-buffer', [b]), /unsaved changes/);
});

test(':wq closes a draft once second-brain has it, and keeps one that is refused', async () => {
  const [id] = await start({ title: 'Quitting', text: 'x' }), b = await open(id);
  Ed.insertText(b, 'y');
  brain.instead = a => (a.method === 'POST' ? { code: 403, answer: { error: 'not now' } } : null);
  await saying(/not now/, () => answer(':', 'wq'));
  assert.equal(cur(), b);
  brain.instead = null;
  await answer(':', 'wq');
  await until(() => !E.buffers.includes(b), 'the buffer to close');
  assert.equal((await brain.doc(id)).body.text, 'yx');
});

test('an open draft shows what second-brain has when it is opened again, unless it was changed here', async () => {
  const [id] = await start({ title: 'Again', text: 'Old\n' }), b = await open(id);
  await brain.set(id, { text: 'New\n' });
  assert.equal(await open(id), b); assert.match(b.text, /New\n$/); assert.equal(b.modified, false);
  Ed.insertText(b, 'Mine ');
  await brain.set(id, { text: 'Newer\n' });
  assert.equal(await open(id), b); assert.match(b.text, /Mine/); assert.ok(b.text.includes('New') && !b.text.includes('Newer'));
});

test('a file or a document taken away opens as a record to read', { skip: !!brain.program }, async () => {
  const [id] = await start({ title: 'Gone', text: 'Old text\n' }), file = brain.fake.put('papers', 'paper.pdf', 'sub/paper.pdf', { pages: 3 });
  const b = await open(file);
  assert.equal(b.name, '*second-brain: paper.pdf*'); assert.equal(b.readOnly, true); assert.match(b.text, /^# paper.pdf\n\npapers\nsub\/paper.pdf\n\npages: 3\n/);
  const shown = await brain.raw('GET', `/v1/show/${file}`);
  brain.instead = a => (a.path.endsWith(file) ? { code: 200, answer: { ...shown.answer, no_text: 'it is not text' } } : null);
  assert.match((await open(file)).text, /\n\(no text: it is not text\)\n/);
  await brain.raw('POST', '/v1/hide', { ref: id });
  assert.match((await open(id)).text, /taken away/); assert.equal(cur().readOnly, true);
});

test('the picker asks second-brain as one types: titles first, then words in the text, any tag', async () => {
  await start({ title: 'Water the plants', tags: ['issue'], text: '' }, { title: 'Waterwheel plan', text: '' }, { title: 'Elsewhere', text: 'about water\n' }, { title: 'Unrelated', text: '' });
  await find();
  assert.equal(candidates().length, 4, 'what changed last is there before anything is typed');
  await type('water');
  await until(() => candidates().length === 3 && candidates()[2] === 'Elsewhere', 'the answers');
  assert.equal(candidates()[2], 'Elsewhere'); assert.equal(E.mini.index, 0);
  assert.equal(E.mini.opts.annotate('Water the plants'), ':issue:');
  await type('w'); await keys('RET');
  await until(() => cur().brainNote?.title === 'Waterwheel plan', 'the document');
});

test('a document with what was typed only in its text is taken when it is chosen, and does not stand in the way of a new title', async () => {
  await start({ title: 'Elsewhere', text: 'about rivers\n' });
  await find(); await type('rivers');
  await until(() => candidates().length === 1 && brain.reads.some(r => r.path.includes('title=rivers')), 'the answer');
  assert.equal(E.mini.index, -1);
  await keys('RET'); await until(() => E.prompt, 'the template of a new document'); await keys('C-g'); await sleep(20);
  await find(); await type('rivers');
  await until(() => candidates().length === 1 && E.mini.index === -1, 'the answer');
  await keys('C-n RET');
  await until(() => cur().brainNote?.title === 'Elsewhere', 'the document');
});

test('an answer overtaken by newer typing is stopped, never shown and opens nothing', async () => {
  await start({ title: 'Water the plants', text: '' }, { title: 'Wattle', text: '' });
  await find();
  const h = brain.hold('title=wat&');
  await type('wat'); await h.arrived;
  await type('er t');
  await until(() => candidates()[0] === 'Water the plants' && brain.reads.some(a => a.path.includes('title=water%20t')), 'the newer answer');
  assert.equal(h.stopped, true);
  h.release();
  await keys('RET');
  await until(() => cur().brainNote?.title === 'Water the plants', 'the document');
});

test('C-g while second-brain looks up what was typed opens nothing', async () => {
  await start({ title: 'Water the plants', text: '' });
  const origin = cur();
  await find();
  const h = brain.hold('title=plants');
  await type('plants'); await keys('RET'); await h.arrived;
  await keys('C-g'); h.release(); await sleep(50);
  assert.equal(cur(), origin); assert.equal(E.mini, null);
});

test('documents with one title are told apart by their tags, then by the end of their ID', async () => {
  const [a, b, c] = await start({ title: 'Standup', tags: ['own'], text: '' }, { title: 'Standup', tags: ['own'], text: '' }, { title: 'Standup', tags: ['work'], text: '' });
  await find(); await type('standup');
  await until(() => candidates().length === 3 && brain.reads.some(r => r.path.includes('title=standup')), 'the three');
  assert.deepEqual([...candidates()].sort(), [`Standup (:own: ${a.slice(-8)})`, `Standup (:own: ${b.slice(-8)})`, 'Standup (:work:)'].sort());
  assert.ok(c); await keys('C-g');
});

test('a title second-brain does not have starts a document from a template; second-brain gets it on its first save', async () => {
  await start();
  await find(); await type('Fresh thought'); await keys('RET');
  await until(() => E.prompt, 'the template'); await keys('c');
  await until(() => cur().brainNote, 'the draft');
  assert.equal(cur().text, '---\ntitle: Fresh thought\ntags: note concept\n---\n\n## Claim\n\n\n## Context\n\n## Links\n');
  assert.equal(cur().pt, cur().text.indexOf('## Claim\n') + 9);
  assert.equal(brain.writes.length, 0);
});

test('second-brain-node-insert links by ID, shows the words, and makes what is not there yet', async () => {
  const [id] = await start({ title: 'Target [x]', text: '' });
  const b = Ed.getBufferCreate('*scratch*'); b.text = 'one two'; b.pt = 0;
  await command('second-brain-node-insert', id);
  assert.equal(b.text, `[Target (x)](id:${id})one two`);
  b.text = 'one two'; b.pt = 0;
  await keys('v e');
  Ed.deferCommand(() => Ed.callInteractively(L.intern('second-brain-node-insert')));
  await until(() => E.mini, 'the picker');
  assert.equal(E.minibuf.text, 'one'); await keys('RET'); await until(() => E.prompt, 'the template'); await keys('n');
  await until(() => /^\[one\]\(id:/.test(b.text), 'the link');
  const [made] = await brain.titled('one');
  assert.equal(b.text, `[one](id:${made.id}) two`);
  b.pt = 3;
  await command('second-brain-follow');
  await until(() => cur().brainNote?.id === made.id, 'the linked document');
});

test('backlinks beside a document follow point; RET there opens the document that links', async () => {
  const [a, z] = await start({ title: 'Linked', text: 'x' }, { title: 'Alone', text: 'y' });
  const from = await brain.add({ title: 'Linking', text: `See [it](id:${a}) and [that](id:${z}).` });
  const b = await open(a);
  await command('second-brain-backlinks');
  const links = () => Ed.getBuffer('*second-brain-backlinks*').text;
  assert.equal(links(), `# Linked\n\n## Backlinks (1)\n- [Linking](id:${from})\n`);
  await open(from); await keys('0');
  await until(() => links().startsWith('# Linking'), 'the links of the other document');
  assert.match(links(), /## Backlinks \(0\)/); assert.match(links(), /## Links \(2\)/); for (const l of [`- [Linked](id:${a})\n`, `- [Alone](id:${z})\n`]) assert.ok(links().includes(l), l);
  const w = Ed.windowFor(Ed.getBuffer('*second-brain-backlinks*'));
  Ed.selectWindow(w); cur().pt = cur().text.indexOf('- [Linked]'); w.pt = cur().pt;
  await keys('RET');
  await until(() => cur() === b, 'the document in the other window');
  await command('second-brain-backlinks');
  assert.equal(Ed.windowList().length, 1);
});

test('a Markdown link opens by ID, by an old brain: reference and, for a wiki link, by title', async () => {
  const [a] = await start({ title: 'By title', names: ['task:20261110-080000'], text: 'x' });
  assert.equal((await open('task:20261110-080000')).brainNote.id, a);
  for (const link of [`[x](id:${a})`, `[x](brain:${a})`]) {
    Ed.setWindowBuffer(Ed.getBufferCreate('*scratch*')); cur().text = link; cur().pt = 1;
    if (cur().mode !== 'markdown-mode') Ed.switchMajorMode(cur(), 'markdown-mode');
    await command('wiki-follow');
    await until(() => cur().brainNote?.id === a, link);
  }
});

test('second-brain-whoami shows the key and the way second-brain was asked', async () => {
  await start();
  await command('second-brain-whoami');
  assert.equal(cur().name, '*second-brain whoami*'); assert.match(cur().text, /"does_not_see"/); assert.match(cur().text, /Asked through the second-brain program/);
});

test('without a program or edwind the commands say so', async () => {
  await start();
  const { host } = Ed;
  host.runProgram = undefined;
  try { await assert.rejects(async () => command('second-brain-node-find', 'x'), /cannot run the second-brain program/); } finally { host.runProgram = true; }
});
