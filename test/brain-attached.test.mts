// second-brain in a frame attached to edwind, which asks the service with a key of its own: a real edwind between a real
// frame and the stand-in for second-brain. The commands are those of the desktop and are tested there
// (brain-documents, brain-tasks, brain-journal); here is that each kind of request gets through and comes back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';
import { serveBrain, Transport } from './fake-brain.mts';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

const KEY = 'fixture-key-0123456789abcdef', brain = new Transport();
let dir: ReturnType<typeof makeDir>, daemon: Awaited<ReturnType<typeof startEdwind>>, service: Awaited<ReturnType<typeof serveBrain>>;
before(async () => {
  service = await serveBrain(brain, KEY);
  dir = makeDir({ brain: { url: service.url, credential: 'brain-key', noteTags: ['prv'] } });
  const creds = path.join(dir.root, 'credentials');
  fs.mkdirSync(creds); fs.writeFileSync(path.join(creds, 'brain-key'), KEY + '\n');
  process.env.CREDENTIALS_DIRECTORY = creds;
  daemon = await startEdwind(dir);
});
after(async () => { if (daemon) await stopEdwind(daemon); service?.close(); fs.rmSync(dir.root, { recursive: true, force: true }); });

for (const mode of ['direct', 'gen'] as const) test(`documents, tasks and the journal through edwind (${mode})`, { timeout: 60000 }, async t => {
  await brain.reset();
  const { Ed, L } = freshFrame(mode), E = Ed.E;
  await Ed.bootServed({ device: `brain-${mode}`, transport: transport(dir.cfg.socket) });
  t.after(() => Ed.sync.shutdown());
  await Ed.whenIdle();
  const run = (name: string, ...args: unknown[]) => { L.resetOps(); return Ed.callWithEditorIO(L.intern(name), args); };
  const said = (): string => Ed.getBuffer('*Messages*').text.slice(-600);
  const until = async (ok: () => unknown, what: string) => { for (let i = 0; !ok(); i++) { if (i > 500) throw new Error(`never: ${what}; in ${E.current.name}: ${E.current.text}\n${said()}`); await new Promise(r => setTimeout(r, 10)); } };
  const id = await brain.add({ title: 'A lantern', tags: ['note', 'prv'], text: 'Its glass is green.\n' }), body = async (ref: string) => (await brain.doc(ref)).body;

  const append = (b: Edwin, s: string) => { b.pt = b.text.length; Ed.insertText(b, s); };

  await run('second-brain-node-find', id);
  const b = E.current;
  assert.equal(b.brainNote.id, id); assert.match(b.text, /^---\ntitle: A lantern\ntags: note prv\n---\n\nIts glass is green\.\n$/);
  append(b, 'And cracked.\n');
  await run('save-buffer');
  assert.equal((await body(id)).text, 'Its glass is green.\nAnd cracked.\n'); assert.equal(b.modified, false);
  append(b, 'Mine.\n');
  await brain.set(id, { text: 'Theirs.\n' });
  await assert.rejects(run('save-buffer'), /Changed there meanwhile/);
  assert.ok(Ed.windowList().some((w: { buffer: { text: string } }) => w.buffer.text.includes('Theirs.')), 'both texts are shown');
  await run('save-buffer'); assert.match(String((await body(id)).text), /Mine\.\n$/);

  await run('second-brain-new-note', 'A second lamp');
  await run('save-buffer');
  assert.deepEqual((await brain.titled('A second lamp'))[0].body.tags, ['note', 'prv'], 'with the tags edwind has for new documents');

  await run('second-brain-task-add', 'Clean the glass');
  const [task] = await brain.titled('Clean the glass');
  assert.deepEqual(task.body.tags, ['issue'], 'a task is open to the agents');
  await run('second-brain-agenda', 't');
  await until(() => E.current.name === '*Agenda*' && /Clean the glass/.test(E.current.text), 'the agenda');
  await run('second-brain-task-state', 'done', task.id);
  assert.equal((await body(task.id)).state, 'done'); assert.ok((await body(task.id)).resolved);

  await run('dailies-goto-date', '2026-10-20');
  const j = E.current;
  assert.equal(j.brainNote.journal.date, '2026-10-20'); assert.equal(j.readOnly, false);
  append(j, 'Quiet.');
  await run('save-buffer');
  assert.deepEqual((await brain.titled('2026-10-20'))[0].body.tags, ['journal', 'prv']);

  await assert.rejects(run('second-brain-node-find', crypto.randomUUID()), /there is no /);
  brain.lose = 'after';
  append(j, ' Still.');
  await assert.rejects(run('save-buffer'), /may have been saved/); assert.equal(j.modified, true);
  await run('save-buffer'); assert.equal((await brain.titled('2026-10-20'))[0].body.text, 'Quiet. Still.');
});
