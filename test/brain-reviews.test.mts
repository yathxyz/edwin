// Flashcards and reviews from brain (server/brain.mts): brain-decks, brain-cards, brain-reviews and
// brain-reviews-add against a real edwind and a loopback stand-in for brain. Reads use the reviews token when
// there is one, otherwise the read token; adding reviews needs the reviews token. brain-cards reads every page
// and says when it stopped short; brain-reviews passes the cursor through; a refusal of reviews keeps brain's
// words, the review it names and the HTTP status; a resent review comes back with `existing`.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { TestDir, EdwindChild, Msg } from './edit-client.mts';

const READ_TOKEN = 'fixture-read-token-0123456789abcdef', REVIEWS_TOKEN = 'fixture-reviews-token-fedcba9876543210';
const TASK_TOKEN = 'fixture-task-token-00112233445566778899';
const cardId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DECK = { id: cardId(9000), kind: 'note', title: 'Deck', tags: ['deck'], cards: 3 };
/* 450 cards: three pages of 200, 200 and 50. */
const CARDS = Array.from({ length: 450 }, (_, i) => ({ id: cardId(i + 1), title: `Card ${i + 1}`, props: { front: `F${i + 1}`, back: `B${i + 1}` }, tags: [], decks: i < 3 ? [DECK.id] : [] }));

/* What brain was asked, and how it answers the next request when `refuse` is set. */
const asked: { method: string; url: string; auth: string | undefined; body: unknown }[] = [];
let refuse: { status: number; error: string } | null = null;
/* brain repeats this cursor forever, as a broken brain would. */
let loopCards = false;
/* brain never reaches the last page: each answer is one card and a new cursor. */
let endlessCards = false;
/* Reviews brain holds, by the writer's id. */
const stored = new Map<string, Record<string, unknown>>();

const brain = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', d => chunks.push(d));
  req.on('end', () => {
    const u = new URL(req.url!, 'http://brain'), text = Buffer.concat(chunks).toString();
    const body = text ? JSON.parse(text) : null;
    asked.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
    const send = (status: number, v: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (refuse) { const r = refuse; refuse = null; return send(r.status, { error: r.error }); }
    if (req.method === 'GET' && u.pathname === '/v1/decks') return send(200, { decks: [DECK] });
    if (req.method === 'GET' && u.pathname === '/v1/cards') {
      const limit = Number(u.searchParams.get('limit') ?? 200), after = u.searchParams.get('after');
      if (endlessCards) { const n = Number(after ?? 0); return send(200, { cards: [CARDS[n % CARDS.length]], next_cursor: String(n + 1) }); }
      const from = after ? CARDS.findIndex(c => c.id === after) + 1 : 0, page = CARDS.slice(from, from + limit);
      const next = loopCards ? CARDS[0].id : from + limit < CARDS.length ? page[page.length - 1].id : null;
      return send(200, { cards: page, next_cursor: next });
    }
    if (req.method === 'GET' && u.pathname === '/v1/reviews') {
      const after = Number(u.searchParams.get('after') ?? 0), limit = Number(u.searchParams.get('limit') ?? 100);
      const reviews = Array.from({ length: Math.min(limit, 2) }, (_, i) => ({ cursor: String(after + i + 1), id: `r${after + i + 1}`, card: CARDS[0].id, grade: 3,
        reviewed_at: '2026-12-16T10:00:00Z', duration_ms: 1200, mode: 'web', created_by: 'agent', created_by_title: 'Agent', received_at: '2026-12-16T10:00:01Z' }));
      return send(200, { reviews, cursor: reviews.length ? reviews[reviews.length - 1].cursor : String(after) });
    }
    if (req.method === 'POST' && u.pathname === '/v1/reviews') {
      const reviews = (body as { reviews: Record<string, unknown>[] }).reviews, out: unknown[] = [];
      for (const [i, r] of reviews.entries()) {
        if (!Number.isInteger(r.grade) || (r.grade as number) < -2 || (r.grade as number) > 4) return send(400, { error: `review ${i + 1}: grade is an integer from -2 to 4` });
        if (!CARDS.some(c => c.id === r.card)) return send(404, { error: `review ${i + 1}: no card ${r.card} within your clearance` });
      }
      for (const r of reviews) {
        const was = stored.get(r.id as string);
        if (was) { out.push({ ...was, existing: true }); continue; }
        const row = { cursor: String(stored.size + 1), ...r, created_by: 'agent', created_by_title: 'Agent', received_at: '2026-12-16T10:00:01Z' };
        stored.set(r.id as string, row); out.push(row);
      }
      return send(200, { reviews: out });
    }
    send(404, { error: 'no route' });
  });
});

let url: string;
const roots: string[] = [];
const children: EdwindChild[] = [];
const closedPort = () => new Promise<number>(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); }); });
/* An edwind with EXTRA in its edit.json, the tokens as LoadCredential files, and a client on its socket. */
async function edwind(extra: Record<string, unknown>): Promise<{ cl: EditClient; child: EdwindChild; dir: TestDir }> {
  const dir = makeDir(extra); roots.push(dir.root);
  const creds = path.join(dir.root, 'creds'); fs.mkdirSync(creds, { mode: 0o700 });
  for (const [n, token] of Object.entries({ 'brain-read-token': READ_TOKEN, 'brain-reviews-token': REVIEWS_TOKEN, 'brain-task-token': TASK_TOKEN }))
    fs.writeFileSync(path.join(creds, n), token + '\n', { mode: 0o400 });
  const child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: creds } }); children.push(child);
  const cl = new EditClient(dir.cfg.socket); await cl.connect(); assert.equal((await cl.hello()).t, 'welcome');
  return { cl, child, dir };
}
let both: Awaited<ReturnType<typeof edwind>>, readOnly: Awaited<ReturnType<typeof edwind>>, none: Awaited<ReturnType<typeof edwind>>;

before(async () => {
  url = await new Promise<string>(r => brain.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(brain.address() as AddressInfo).port}`)));
  both = await edwind({ brain: { url, readCredential: 'brain-read-token', reviewsCredential: 'brain-reviews-token' }, logLevel: 'debug' });
  readOnly = await edwind({ brain: { url, readCredential: 'brain-read-token', taskCredential: 'brain-task-token' } });
  none = await edwind({});
});
after(async () => {
  for (const c of [both, readOnly, none]) c?.cl.close();
  for (const c of children) await stopEdwind(c);
  brain.close(); brain.closeAllConnections();
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});
beforeEach(() => { asked.length = 0; refuse = null; loopCards = false; endlessCards = false; });

const review = (n: number, extra: Record<string, unknown> = {}) => ({ id: `0000000${n}-aaaa-4bbb-8ccc-000000000000`, card: CARDS[n].id, grade: 3, reviewed_at: '2026-12-16T09:00:00Z', ...extra });

test('brain-decks is GET /v1/decks with the reviews token', async () => {
  const r = await both.cl.call('brain-decks', []);
  assert.deepEqual(r.value, { decks: [DECK] });
  assert.deepEqual(asked.map(a => [a.method, a.url, a.auth]), [['GET', '/v1/decks', `Bearer ${REVIEWS_TOKEN}`]]);
  assert.equal((await both.cl.call('brain-decks', [{}])).error.condition, 'wrong-number-of-arguments');
});

test('brain-cards reads every page, passing each next_cursor back as after', async () => {
  const r = await both.cl.call('brain-cards', []);
  assert.equal(r.value.truncated, false);
  assert.deepEqual(r.value.cards, CARDS);
  assert.deepEqual(asked.map(a => a.url), ['/v1/cards?limit=200', `/v1/cards?limit=200&after=${CARDS[199].id}`, `/v1/cards?limit=200&after=${CARDS[399].id}`]);
  assert.ok(asked.every(a => a.auth === `Bearer ${REVIEWS_TOKEN}`));
});

test('brain-cards refuses a cursor brain gave before rather than loop or answer part of the cards', async () => {
  loopCards = true;
  const r = await both.cl.call('brain-cards', []);
  assert.equal(r.error.condition, 'brain-unavailable'); assert.match(r.error.report, /invalid page of cards/);
  assert.equal(asked.length, 2);
});

test('brain-cards stops after its bound of pages and says the cards were cut', async () => {
  endlessCards = true;
  const r = await both.cl.call('brain-cards', []);
  assert.equal(r.value.truncated, true);
  assert.equal(r.value.cards.length, asked.length);
  assert.ok(asked.length > 1 && asked.length <= 250, `${asked.length} pages`);
});

test('brain-reviews is one page: the cursor and limit go to brain and brain’s cursor comes back', async () => {
  const first = await both.cl.call('brain-reviews', []);
  assert.equal(asked[0].url, '/v1/reviews?after=0&limit=100');
  assert.equal(first.value.cursor, '2'); assert.equal(first.value.reviews.length, 2);
  assert.deepEqual(Object.keys(first.value.reviews[0]).sort(), ['card', 'created_by', 'created_by_title', 'cursor', 'duration_ms', 'grade', 'id', 'mode', 'received_at', 'reviewed_at']);
  const next = await both.cl.call('brain-reviews', [{ after: first.value.cursor, limit: 50 }]);
  assert.equal(asked[1].url, '/v1/reviews?after=2&limit=50');
  assert.equal(next.value.cursor, '4');
  assert.equal((await both.cl.call('brain-reviews', [{ after: 7 }])).value.cursor, '9', 'an integer cursor is taken too');
  for (const bad of [{ after: 'x' }, { after: -1 }, { limit: 0 }, { limit: 201 }, { card: CARDS[0].id }, 'after'])
    assert.equal((await both.cl.call('brain-reviews', [bad])).error.condition, 'wrong-type-argument', JSON.stringify(bad));
  assert.equal(asked.length, 3, 'nothing is asked for a bad argument');
});

test('brain-reviews-add posts the reviews as given with the reviews token; a resend answers existing', async () => {
  const reviews = [review(1, { duration_ms: 900, mode: 'web' }), review(2)];
  const r = await both.cl.call('brain-reviews-add', [{ reviews }]);
  assert.equal(r.error, undefined);
  assert.deepEqual(asked.map(a => [a.method, a.url, a.auth]), [['POST', '/v1/reviews', `Bearer ${REVIEWS_TOKEN}`]]);
  assert.deepEqual(asked[0].body, { reviews });
  assert.deepEqual(r.value.reviews.map((x: Msg) => [x.id, x.existing]), [[reviews[0].id, undefined], [reviews[1].id, undefined]]);
  const again = await both.cl.call('brain-reviews-add', [{ reviews: [reviews[1], review(3)] }]);
  assert.deepEqual(again.value.reviews.map((x: Msg) => [x.id, x.existing]), [[reviews[1].id, true], [review(3).id, undefined]]);
  assert.ok(!both.child.logs.includes(REVIEWS_TOKEN) && !both.child.logs.includes(reviews[0].id), 'neither the token nor a review in the log');
});

test('a refusal names the review, keeps brain’s words and status, and nothing of it is stored', async () => {
  const before = stored.size;
  const r = await both.cl.call('brain-reviews-add', [{ reviews: [review(10), review(11, { grade: 9 }), review(12)] }]);
  assert.deepEqual({ ...r.error, restarts: undefined, backtrace: undefined },
    { condition: 'brain-refused', report: 'brain: review 2: grade is an integer from -2 to 4', status: 400, review: 2, restarts: undefined, backtrace: undefined });
  assert.equal(stored.size, before);
  const unknown = await both.cl.call('brain-reviews-add', [{ reviews: [review(13, { card: cardId(99999) })] }]);
  assert.equal(unknown.error.status, 404); assert.equal(unknown.error.review, 1); assert.match(unknown.error.report, /^brain: review 1: no card/);
});

test('403, 404 and 409 from brain come back as brain-refused with the status', async () => {
  for (const [status, error, named] of [[403, 'this token is not for this route', undefined], [404, 'review 1: no card x within your clearance', 1],
    [409, 'review 3: id 0003 is another of your reviews', 3]] as const) {
    refuse = { status, error };
    const r = await both.cl.call('brain-reviews-add', [{ reviews: [review(1)] }]);
    assert.equal(r.error.condition, 'brain-refused'); assert.equal(r.error.report, `brain: ${error}`);
    assert.equal(r.error.status, status); assert.equal(r.error.review, named);
  }
  refuse = { status: 403, error: 'not for this token' };
  const read = await both.cl.call('brain-cards', []);
  assert.equal(read.error.condition, 'brain-refused'); assert.equal(read.error.status, 403);
});

test('brain-reviews-add refuses what is not 1 to 500 reviews and sends nothing', async () => {
  for (const bad of [undefined, {}, { reviews: [] }, { reviews: 'x' }, { reviews: Array.from({ length: 501 }, () => review(1)) }, { reviews: [review(1)], extra: 1 }])
    assert.equal((await both.cl.call('brain-reviews-add', bad === undefined ? [] : [bad])).error.condition, bad === undefined ? 'wrong-number-of-arguments' : 'wrong-type-argument');
  assert.equal(asked.length, 0);
});

test('without a reviews token, reads use the read token and adding reviews is not configured', async () => {
  assert.deepEqual((await readOnly.cl.call('brain-decks', [])).value, { decks: [DECK] });
  assert.equal((await readOnly.cl.call('brain-cards', [])).value.cards.length, CARDS.length);
  assert.ok((await readOnly.cl.call('brain-reviews', [{ after: '0' }])).value.reviews);
  assert.ok(asked.length && asked.every(a => a.auth === `Bearer ${READ_TOKEN}`));
  asked.length = 0;
  const r = await readOnly.cl.call('brain-reviews-add', [{ reviews: [review(1)] }]);
  assert.equal(r.error.condition, 'brain-unavailable'); assert.match(r.error.report, /brain\.reviewsCredential is not set/);
  assert.equal(asked.length, 0);
});

test('with no brain configured, every command answers as the task commands do', async () => {
  const task = (await none.cl.call('brain-tasks', [{}])).error;
  assert.equal(task.condition, 'brain-unavailable');
  for (const [cmd, args] of [['brain-decks', []], ['brain-cards', []], ['brain-reviews', [{}]], ['brain-reviews-add', [{ reviews: [review(1)] }]]] as const) {
    const e = (await none.cl.call(cmd, [...args])).error;
    assert.equal(e.condition, task.condition, cmd); assert.equal(typeof e.report, 'string');
  }
  assert.equal(asked.length, 0);
});

test('a brain out of reach is brain-unavailable, and a review that never left is not in doubt', async () => {
  const away = await edwind({ brain: { url: `http://127.0.0.1:${await closedPort()}`, reviewsCredential: 'brain-reviews-token' } });
  try {
    for (const cmd of ['brain-decks', 'brain-cards', 'brain-reviews']) {
      const e = (await away.cl.call(cmd, [])).error;
      assert.equal(e.condition, 'brain-unavailable', cmd); assert.match(e.report, /^brain cannot be reached/);
    }
    const add = (await away.cl.call('brain-reviews-add', [{ reviews: [review(1)] }])).error;
    assert.equal(add.condition, 'brain-unavailable'); assert.match(add.report, /^brain cannot be reached/);
    assert.equal(add.unknownOutcome, undefined, 'a connection never made sent nothing');
  } finally { away.cl.close(); }
});
