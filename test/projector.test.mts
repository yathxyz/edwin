// The note projector (server/projector.mts) against a real edwind and a loopback stand-in for brain: one record
// per note file with the ids, titles and link names it holds, the tags of the configuration, and none of its text; only saved text; a file that
// goes sends an empty record; a failed request is retried and a refused one waits for the file to change; the
// ledger survives a restart; one failing file does not hold up the rest; a file the index leaves out and an
// empty notes directory delete nothing; plain http goes only to this host; the token is sent and never logged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeDir, nodeFlags, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { TestDir, EdwindChild } from './edit-client.mts';

const TOKEN = 'projector-token-for-the-tests-0123456789';
const ENV = { EDWIND_PROJECTOR_SETTLE_MS: '50', EDWIND_PROJECTOR_RETRY_MS: '50' };
interface Sent { path: string; tags: string[]; notes: Record<string, unknown>[] }
const sent: Sent[] = [];
/* What brain answers the next requests with: a status (with brain's JSON error when it is one), or a status and
   a body; 200 once they run out. A path in `broken` always gets 500. */
const answers: (number | [number, string])[] = [];
const broken = new Set<string>();
let auth: (string | undefined)[] = [];
const brain = http.createServer((req, res) => {
  let text = '';
  req.setEncoding('utf8'); req.on('data', d => { text += d; });
  req.on('end', () => {
    assert.equal(`${req.method} ${req.url}`, 'POST /v1/projection');
    const record = JSON.parse(text);
    auth.push(req.headers.authorization); sent.push(record);
    const next = broken.has(record.path) ? 500 : answers.shift() ?? 200;
    const [status, body] = typeof next === 'number' ? [next, next < 300 ? '{}' : '{"error":"no"}'] : next;
    res.writeHead(status); res.end(body);
  });
});
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/* The records sent for FILE so far, once there are N of them. */
const records = async (file: string, n: number): Promise<Sent[]> => {
  const t = Date.now();
  for (;;) { const got = sent.filter(s => s.path === file); if (got.length >= n) return got; if (Date.now() - t > 20000) throw new Error(`${file}: ${got.length} of ${n} records; ${child.logs}`); await sleep(20); }
};

const ALPHA = `---
id: "a-file"
title: Alpha note
aliases: ["Alpha", "Second name"]
tags: [one, two]
---

The text of the note, with [B](brain:markdown-id:b-file), [the web](https://example.net) and [a file](plain.md).

\`\`\`\`markdown
# Unindexed {#fenced}
\`\`\`
~~~text
[Fenced link](brain:markdown-id:fenced)
\`\`\`\`

## Section #sec {#a-section}
A link to [a task](brain:task:20261201-151207).
### Deeper, without an id
[Part](brain:markdown-id:b-part) and [Part](brain:markdown-id:b-part) once more.
## Loose end
[C](brain:markdown-id:c-file) is the file's.
### A copy of the section {#a-section}
[Figure](brain:attachment:fig.png)
`;
const ALPHA_NOTES = [
  { id: 'a-file', title: 'Alpha note', aliases: ['Alpha', 'Second name'], tags: ['one', 'two', 'sec'], links: ['brain:markdown-id:b-file', 'brain:markdown-id:c-file'] },
  { id: 'a-section', title: 'Section #sec', tags: ['sec'], parent: 'a-file', links: ['brain:task:20261201-151207', 'brain:markdown-id:b-part', 'brain:attachment:fig.png'] },
];

let dir: TestDir, child: EdwindChild, creds: string, url: string;
const note = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir.dirs.notes, p)), { recursive: true }); fs.writeFileSync(path.join(dir.dirs.notes, p), text); };
const withId = (id: string, title: string, more = '') => `---\nid: ${id}\ntitle: ${JSON.stringify(title)}\n---\n${more}`;

// Observe whole passes, including empty ones. Keep the explicit-save fixture
// unsaved until the test's save request, even if the test process is descheduled.
const observePasses = 'data:text/javascript,' + encodeURIComponent(`
  import { isMainThread, workerData } from 'node:worker_threads';
  if (workerData?.mode === 'run' || (isMainThread && process.env.EDWIND_NO_THREAD)) {
    const { Projector } = await import(${JSON.stringify(new URL('../server/projector.mts', import.meta.url).href)});
    const { Buffers } = await import(${JSON.stringify(new URL('../server/buffers.mts', import.meta.url).href)});
    const run = Projector.prototype.run, autosaves = Buffers.prototype.autosaves;
    Projector.prototype.run = async function () {
      if (this.running || this.stopped) return run.call(this);
      const gen = this.notes.gen;
      await run.call(this);
      this.notes.log.info('projector-pass', { gen, files: [...this.ledger.keys()], retryMs: this.retryMs, pending: this.timer !== null });
    };
    Buffers.prototype.autosaves = function (sb) { return sb.id !== 'alpha.md' && autosaves.call(this, sb); };
  }`);
const startProjector = (d: TestDir) => startEdwind(d, {
  env: { CREDENTIALS_DIRECTORY: creds, ...ENV }, nodeArgs: [...nodeFlags(), '--import', observePasses],
});
interface Pass { gen: number; files: string[]; retryMs: number; pending: boolean }
const passes = (e: EdwindChild): Pass[] => [...e.logs.matchAll(/^info projector-pass (.*)$/gm)].map(m => JSON.parse(m[1]));
async function completed(e: EdwindChild, after = 0, match: (p: Pass) => boolean = () => true): Promise<Pass> {
  const until = Date.now() + 20000;
  for (;;) {
    const p = passes(e).slice(after).find(match);
    if (p) return p;
    assert.ok(Date.now() < until, `no matching projector pass: ${e.logs}`);
    await sleep(20);
  }
}

before(async () => {
  url = await new Promise<string>(r => brain.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(brain.address() as AddressInfo).port}`)));
  dir = makeDir({ brain: { url, credential: 'brain-token', tags: ['roam'] } });
  creds = path.join(dir.root, 'creds');
  fs.mkdirSync(creds, { mode: 0o700 });
  fs.writeFileSync(path.join(creds, 'brain-token'), TOKEN + '\n', { mode: 0o400 });
  note('alpha.md', ALPHA);
  note('journal/2026-11-10.md', '# Morning\nNo ids here, only [Alpha](brain:markdown-id:a-file).\n');
  note('area/side.md', withId('s-file', 'Side'));
  note('alpha.sync-conflict-20261110-101010-ABCDEFG.md', ALPHA);
  child = await startProjector(dir);
});
after(async () => { await stopEdwind(child); brain.close(); brain.closeAllConnections(); fs.rmSync(dir.root, { recursive: true, force: true }); });

test('at start every note file is sent once: ids, titles, aliases, tags and link names, never text', async () => {
  const [alpha] = await records('alpha.md', 1);
  assert.deepEqual(alpha, { path: 'alpha.md', tags: ['roam'], notes: ALPHA_NOTES });
  assert.deepEqual(await records('journal/2026-11-10.md', 1), [{ path: 'journal/2026-11-10.md', tags: ['roam'], notes: [] }], 'a file without ids is an empty record');
  assert.deepEqual(await records('area/side.md', 1), [{ path: 'area/side.md', tags: ['roam'], notes: [{ id: 's-file', title: 'Side' }] }]);
  await completed(child);
  assert.equal(sent.length, 3, 'once each, and no copy of a sync conflict');
  assert.ok(auth.every(a => a === `Bearer ${TOKEN}`));
  assert.ok(!JSON.stringify(sent).includes('The text of the note'));
});

test('an edit is projected when it is saved, not before', async () => {
  const c = new EditClient(dir.cfg.socket); await c.connect(); assert.equal((await c.hello()).t, 'welcome');
  const o = await c.open('alpha.md');
  const direct = 'brain:d01ce000-0000-4000-8000-123456789abc';
  const gen = (await c.call('notes-info')).value.gen;
  const ack = await c.edit('alpha.md', o.ver!, [[o.text!.length, '', `[D](${direct})\n`]]);
  assert.equal(ack.t, 'ack', JSON.stringify(ack));
  const indexed = await c.next(m => m.t === 'notes' && m.gen > gen);
  await completed(child, 0, p => p.gen >= indexed.gen);
  assert.equal(sent.filter(s => s.path === 'alpha.md').length, 1, 'unsaved text stays here');
  assert.equal(fs.readFileSync(path.join(dir.dirs.notes, 'alpha.md'), 'utf8'), ALPHA);
  const beforeSave = passes(child).length;
  assert.equal((await c.request({ t: 'save', buf: 'alpha.md' })).t, 'result');
  const [, saved] = await records('alpha.md', 2);
  assert.deepEqual(saved.notes[1].links, [...ALPHA_NOTES[1].links, direct]);
  await completed(child, beforeSave);
  c.close();
});

test('a file that goes sends an empty record; a renamed one is sent under its new path', async () => {
  fs.renameSync(path.join(dir.dirs.notes, 'area/side.md'), path.join(dir.dirs.notes, 'area/moved.md'));
  assert.deepEqual((await records('area/moved.md', 1))[0].notes, [{ id: 's-file', title: 'Side' }]);
  assert.deepEqual((await records('area/side.md', 2))[1], { path: 'area/side.md', tags: ['roam'], notes: [] });
});

test('a failed request is retried; a refused record waits for the file to change', async () => {
  const beforeRetry = passes(child).length;
  answers.push(500, 401);
  note('retry.md', withId('r-file', 'Retried'));
  const tries = await records('retry.md', 3);
  assert.deepEqual(tries[0], tries[2]);
  await completed(child, beforeRetry, p => p.retryMs === 0);
  const beforeRefusal = passes(child).length;
  answers.push(400);
  note('refused.md', withId('x-file', 'Refused'));
  await records('refused.md', 1);
  const refused = await completed(child, beforeRefusal);
  assert.equal(refused.retryMs, 0, 'refusal does not schedule another attempt');
  assert.equal(refused.pending, false);
  assert.equal(sent.filter(s => s.path === 'refused.md').length, 1, 'not sent again as it is');
  const changed = 'Refused: then changed to "quotes" and a \\';
  note('refused.md', withId('x-file', changed));
  const beforeChange = passes(child).length;
  assert.equal((await records('refused.md', 2))[1].notes[0].title, changed);
  await completed(child, beforeChange);
});

test('after a restart only what changed meanwhile is sent; the token is in no log and not in the ledger', async () => {
  await stopEdwind(child);
  const before = sent.length;
  note('retry.md', withId('r-file', 'Changed while edwind was down'));
  fs.rmSync(path.join(dir.dirs.notes, 'refused.md'));
  child = await startProjector(dir);
  assert.equal((await records('retry.md', 4))[3].notes[0].title, 'Changed while edwind was down');
  assert.deepEqual((await records('refused.md', 3))[2].notes, []);
  await completed(child);
  assert.equal(sent.length, before + 2);
  const ledger = fs.readFileSync(path.join(dir.dirs.state, 'projector.json'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(ledger).files).sort(), ['alpha.md', 'area/moved.md', 'journal/2026-11-10.md', 'retry.md']);
  assert.ok(!ledger.includes(TOKEN) && !child.logs.includes(TOKEN));
});

test('only brain\'s own refusal parks a record; one file it cannot take does not hold up the rest', async () => {
  /* What Python's http.server says of a request line it cannot read. */
  answers.push([400, '<html><body>Bad request syntax</body></html>']);
  note('page.md', withId('p-file', 'Answered with a page'));
  assert.deepEqual((await records('page.md', 2))[1].notes, [{ id: 'p-file', title: 'Answered with a page' }]);
  broken.add('stuck.md');
  note('stuck.md', withId('k-file', 'Stuck'));
  await records('stuck.md', 1);
  note('zz-after.md', withId('z-file', 'After'));
  await records('zz-after.md', 1);
  const tries = (await records('stuck.md', 3)).length;
  const beforeRecovery = passes(child).length;
  broken.delete('stuck.md');
  await records('stuck.md', tries + 1);
  const recovered = await completed(child, beforeRecovery, p => p.files.includes('stuck.md'));
  assert.equal(recovered.retryMs, 0, 'successful retry clears the backoff');
  assert.equal(recovered.pending, false, 'successful retry does not arm another timer');
  assert.equal(sent.filter(s => s.path === 'stuck.md').length, tries + 1, 'taken, and not sent again');
});

test('a file the index leaves out is not a deleted one; an empty notes directory deletes nothing', async context => {
  const beforeBig = passes(child).length;
  note('big.md', withId('g-file', 'Big'));
  await records('big.md', 1);
  await completed(child, beforeBig);
  /* Over the index's 4 MiB limit: the index drops it, and brain keeps what it was told. */
  note('big.md', withId('g-file', 'Big', 'x'.repeat(4 * 1024 * 1024 + 1)));
  const c = new EditClient(dir.cfg.socket); await c.connect(); assert.equal((await c.hello()).t, 'welcome');
  const t = Date.now();
  for (;;) {
    const rid = c.newRid();
    c.send({ t: 'call', cmd: 'notes-nodes', args: [{ limit: 1000 }], ctx: {}, rid });
    const r = await c.next(m => m.rid === rid && (m.t === 'result' || m.t === 'error'), 10000);
    assert.equal(r.t, 'result', JSON.stringify(r));
    if (!r.value.nodes.some((n: { path: string }) => n.path === 'big.md')) break;
    if (Date.now() - t > 20000) throw new Error('big.md is still indexed');
    await sleep(50);
  }
  const indexGen = (await c.call('notes-info')).value.gen;
  c.close();
  await completed(child, 0, p => p.gen >= indexGen);
  assert.equal(sent.filter(s => s.path === 'big.md').length, 1, 'still on disk: nothing sent');
  /* Gone for good: seen at the next pass, which any change to the index starts. */
  fs.rmSync(path.join(dir.dirs.notes, 'big.md'));
  note('nudge.md', withId('u-file', 'Nudge'));
  assert.deepEqual((await records('big.md', 2))[1].notes, []);

  const d = makeDir({ brain: { url, credential: 'brain-token' } });
  fs.writeFileSync(path.join(d.dirs.notes, 'only.md'), withId('o-file', 'The only note'));
  let e = await startProjector(d);
  context.after(async () => { await stopEdwind(e); fs.rmSync(d.root, { recursive: true, force: true }); });
  assert.deepEqual((await records('only.md', 1))[0].tags, [], 'without brain.tags a note carries only its own');
  await completed(e);
  await stopEdwind(e);
  fs.rmSync(path.join(d.dirs.notes, 'only.md'));
  e = await startProjector(d);
  await completed(e);
  assert.equal(sent.filter(s => s.path === 'only.md').length, 1, 'an empty directory is taken for a failed mount');
  await stopEdwind(e);
  fs.rmSync(d.root, { recursive: true, force: true });
});

test('plain http goes only to this host; a brain credential is not one Scheme can name', async () => {
  const d = makeDir({ brain: { url: 'http://192.0.2.1:7676', credential: 'brain-token' } });
  fs.writeFileSync(path.join(d.dirs.notes, 'n.md'), withId('n-file', 'Nowhere'));
  const e = await startEdwind(d, { env: { CREDENTIALS_DIRECTORY: creds, ...ENV } });
  const t = Date.now();
  while (!e.logs.includes('is not an address of it')) { if (Date.now() - t > 20000) throw new Error(e.logs); await sleep(20); }
  await stopEdwind(e);
  fs.rmSync(d.root, { recursive: true, force: true });
  const { loadConfig } = await import('../server/main.mts');
  for (const [brainCfg, why] of [
    [{ url, credential: 'spare' }, /also a models credential/],
    [{ url: 'ftp://brain.example', credential: 'brain-token' }, /http or https/],
    [{ url, credential: 'brain-token', tags: 'roam' }, /brain tags/],
    [{ url, credential: 'brain-token', tags: ['two words'] }, /brain tags/],
    [{ url, credential: 'brain-token', tags: ['-off'] }, /brain tags/],
    [{ url, credential: 'brain-token', extra: 1 }, /unknown field/],
    [{ url, credential: 'brain-token', projector: 'local' }, /brain.projector/],
    [{ url, readCredential: 'brain-token', projector: 'standalone' }, /needs brain.credential/],
  ] as const) {
    const bad = makeDir({ brain: brainCfg, models: { credentials: { spare: { origin: 'https://example.invalid' } } } });
    assert.throws(() => loadConfig(bad.file), why);
    fs.rmSync(bad.root, { recursive: true, force: true });
  }
});

test('selecting standalone projection does not start a projector in edwind', async () => {
  const d = makeDir({ brain: { url, credential: 'brain-token', projector: 'standalone' } });
  fs.writeFileSync(path.join(d.dirs.notes, 'standalone-only.md'), withId('standalone-only', 'Native owner only'));
  const e = await startProjector(d);
  const c = new EditClient(d.cfg.socket);
  try {
    await c.connect();
    assert.equal((await c.hello()).t, 'welcome');
    assert.equal((await c.call('notes-rebuild')).t, 'result');
    await sleep(200);
    assert.equal(passes(e).length, 0);
    assert.ok(!sent.some(s => s.path === 'standalone-only.md'));
    assert.ok(!fs.existsSync(path.join(d.dirs.state, 'projector.json')));
  } finally { c.close(); await stopEdwind(e); fs.rmSync(d.root, { recursive: true, force: true }); }
});
