// The second brain through edwind (server/brain.mts): a real edwind in front of a stand-in for the service. Which
// requests it passes on and which it refuses, what a frame is told when no answer came, that a held request keeps
// nobody waiting and ends with its client, where the key goes, and the settings. Then the AI memory tools' plan
// (server/ai-brain-memory.mts) on its own.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { TestDir, EdwindChild } from './edit-client.mts';
import { BrainClient } from '../server/brain.mts';
import { brainConfig, brainMemoryPlan } from '../server/ai-brain-memory.mts';
import type { Server } from '../server/main.mts';

const KEY = 'fixture-key-0123456789abcdef', NEXT_KEY = 'fixture-key-fedcba9876543210';
const ID = '00000000-0000-4000-8000-000000000001', SECRET = 'lantern';

const asked: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
let held: http.ServerResponse | null = null, dropped = 0;
/* How the service answers the next save or find; by default it does as asked. */
let next: ((res: http.ServerResponse) => void) | null = null;
const json = (res: http.ServerResponse, code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
const brain = http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    asked.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    const u = new URL(req.url!, 'http://brain');
    if (next) { const f = next; next = null; return f(res); }
    if (u.pathname === '/v1/changes') { held = res; res.on('close', () => { if (!res.writableFinished) dropped++; }); return; }
    if (u.pathname === '/v1/find') return json(res, 200, { found: [{ id: ID, title: 'A lantern' }] });
    if (u.pathname === '/v1/save') return json(res, 409, { error: 'this is not the newest state', more: { change: 7 } });
    json(res, 200, { path: u.pathname });
  });
});
const until = async (ok: () => unknown, what: string) => { for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise(r => setTimeout(r, 25)); } throw new Error(`never: ${what}`); };

let dir: TestDir, child: EdwindChild, url: string, creds: string;
before(async () => {
  await new Promise<void>(r => brain.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(brain.address() as AddressInfo).port}/`;
  dir = makeDir({ logLevel: 'debug', brain: { url, credential: 'brain-key', noteTags: ['prv'] } });
  creds = path.join(dir.root, 'credentials'); fs.mkdirSync(creds);
  process.env.CREDENTIALS_DIRECTORY = creds;
  child = await startEdwind(dir);
});
after(async () => { await stopEdwind(child); brain.closeAllConnections(); brain.close(); });
beforeEach(() => { asked.length = 0; held = null; dropped = 0; next = null; fs.writeFileSync(path.join(creds, 'brain-key'), KEY + '\n'); });

async function connect(sock = dir.cfg.socket) { const c = new EditClient(sock); await c.connect(); await c.hello(); return c; }
async function withClient(f: (c: EditClient) => Promise<void>) { const c = await connect(); try { await f(c); } finally { c.close(); } }
const find = { method: 'GET', path: `/v1/find?words=${SECRET}&limit=5` };
const save = { method: 'POST', path: '/v1/save', body: { id: ID, body: { title: 'A note', text: SECRET } } };

test('an answer comes back with its code and JSON, a refusal of the service too', () => withClient(async c => {
  assert.deepEqual((await c.call('brain-request', [find])).value, { code: 200, answer: { found: [{ id: ID, title: 'A lantern' }] } });
  assert.deepEqual((await c.call('brain-request', [save])).value, { code: 409, answer: { error: 'this is not the newest state', more: { change: 7 } } });
  for (const p of ['/v1/whoami', '/v1/show/A%20title?versions=1', '/v1/show/url%3Ahttps%3A%2F%2Fexample.org%2Fa..b'])
    assert.equal((await c.call('brain-request', [{ method: 'GET', path: p }])).value.code, 200, p);
  assert.deepEqual(asked.map(a => a.method + ' ' + a.url), [`GET ${find.path}`, 'POST /v1/save', 'GET /v1/whoami', 'GET /v1/show/A%20title?versions=1',
    'GET /v1/show/url%3Ahttps%3A%2F%2Fexample.org%2Fa..b']);
  assert.deepEqual(JSON.parse(asked[1].body), save.body);
  for (const a of asked) { assert.equal(a.headers.authorization, `Bearer ${KEY}`); assert.equal(a.headers['x-session'], 'edwind'); }
  assert.deepEqual((await c.call('brain-note-tags')).value, ['prv']);
}));

test('anything but the few requests is refused before it is sent', () => withClient(async c => {
  const get = (p: unknown) => ({ method: 'GET', path: p });
  const wrong: unknown[] = [
    null, 'GET /v1/find', {}, get(undefined), get(''), get('v1/find'), get('/v1/log'), get('/v1/space'), get('/v1/save'), get('/v1/health'), get('/v1/find/'), get('/v1/find/x'),
    get('/v1/show/'), get('/v1/show/a/b'), get('/v1/show/..'), get('/v1/show/../log'), get('/v1/show/%2e%2e/log'), get('/v1/show/%2E%2E'), get('/v1/show/..%2Flog'), get('/v1/show/a%2F..%2F..%2Flog'),
    get('/v1/show/..%5Clog'), get('/v1/show/%00'), get('/v1/show/%0d%0aX'), get('/v1/show/%zz'), get('/v1/show/a#b'), get('/v1/find?words=a#b'), get('/v1/f%69nd'), get('/v1//find'), get('//v1/find'),
    get('/./v1/find'), get('\\v1\\find'), get('/v1\\find'), get('/v1/\tfind'), get(' /v1/find'), get('http://127.0.0.1:1/v1/find'), get('//example.invalid/v1/find'), get(url + 'v1/find'),
    { ...find, body: {} }, { ...find, method: 'get' }, { ...find, method: 'DELETE' }, { ...find, method: 'HEAD' }, { ...save, path: '/v1/hide' }, { ...save, path: '/v1/log' }, { ...save, path: '/v1/find' },
    { ...save, path: '/v1/save/' }, { ...save, body: undefined }, { ...save, body: 'x' }, { ...save, body: [] }, { ...save, method: 'PUT' },
  ];
  for (const r of wrong) {
    const { error } = await c.call('brain-request', [r]);
    assert.equal(error?.condition, 'brain-refused', JSON.stringify(r)); assert.equal(error.unknownOutcome, undefined);
  }
  assert.equal((await c.call('brain-request', [])).error.condition, 'brain-refused');
  assert.equal((await c.call('brain-request', [find, find])).error.condition, 'brain-refused');
  assert.equal((await c.call('brain-titles', [{ q: 'a' }])).value, undefined, 'the old commands are gone');
  assert.deepEqual(asked, []);
}));

test('a request the service holds keeps no other waiting, and is dropped with its client', async () => {
  const c = await connect();
  const waiting = c.call('brain-request', [{ method: 'GET', path: '/v1/changes?since=5&wait=50' }]);
  await until(() => held, 'the changes are asked for');
  assert.equal((await c.call('brain-request', [find])).value.code, 200);
  assert.deepEqual((await c.call('brain-note-tags')).value, ['prv']);
  json(held!, 200, { upto: 6, changes: [] });
  assert.deepEqual((await waiting).value, { code: 200, answer: { upto: 6, changes: [] } });
  held = null;
  const left = c.call('brain-request', [{ method: 'GET', path: '/v1/changes?since=6&wait=50' }]).catch(() => 'closed');
  await until(() => held, 'the changes are asked for again');
  assert.equal(dropped, 0);
  c.close();
  await until(() => dropped === 1, 'the held request is dropped');
  assert.equal(await left, 'closed');
});

test('a save that got no whole answer may have been made, and is said so', () => withClient(async c => {
  const broken: [string, (res: http.ServerResponse) => void][] = [
    ['closed', res => { res.destroy(); }],
    ['cut off', res => { res.writeHead(200, { 'content-length': 100 }); res.write('{"id"'); setTimeout(() => res.destroy(), 20); }],
    ['no JSON', res => { res.writeHead(502); res.end('<html>' + SECRET); }],
    ['a redirect', res => { res.writeHead(302, { location: '/v1/log' }); res.end(); }],
    ['too long', res => { res.writeHead(200); res.end('"' + 'x'.repeat(4 * 1024 * 1024) + '"'); }],
  ];
  for (const [what, answer] of broken) {
    next = answer;
    const wrote = (await c.call('brain-request', [save])).error;
    assert.equal(wrote.condition, 'brain-unavailable', what); assert.equal(wrote.unknownOutcome, true, what);
    next = answer;
    const read = (await c.call('brain-request', [find])).error;
    assert.equal(read.condition, 'brain-unavailable', what); assert.equal(read.unknownOutcome, undefined, what);
    assert.doesNotMatch(wrote.report + read.report, new RegExp(`${SECRET}|${KEY}`));
    if (what === 'too long') assert.match(wrote.report, /longer than 4 MiB/);
  }
  assert.equal(asked.length, 2 * broken.length, 'nothing is sent twice and no redirect is followed');
  next = res => { res.writeHead(200); res.end(JSON.stringify('x'.repeat(4 * 1024 * 1024 - 2))); };
  assert.equal((await c.call('brain-request', [find])).value.answer.length, 4 * 1024 * 1024 - 2);
}));

test('a request waits 15 seconds, one for changes as long as it asked and 10 more', () => withClient(async c => {
  // Bytes that trickle in do not keep a request alive.
  let drip: ReturnType<typeof setInterval> | undefined;
  next = res => { if (!drip) { res.writeHead(200); drip = setInterval(() => res.write(' '), 1000); } };
  const t = Date.now(), stuck = c.request({ t: 'call', cmd: 'brain-request', args: [save], ctx: {} });
  await until(() => asked.length === 1, 'the save arrives');
  const changes = c.next(m => m.t === 'result' && m.rid === 'changes', 25000);
  c.send({ t: 'call', rid: 'changes', cmd: 'brain-request', args: [{ method: 'GET', path: '/v1/changes?since=1&wait=10' }], ctx: {} });
  await assert.rejects(stuck, /timeout waiting/, 'nothing after ten seconds');
  const late = await c.next(m => m.t === 'result' && m.error, 10000);
  assert.ok(Date.now() - t >= 14900, `after ${Date.now() - t} ms`);
  clearInterval(drip);
  assert.match(late.error.report, /in time/); assert.equal(late.error.unknownOutcome, true);
  await new Promise(r => setTimeout(r, 1000));
  json(held!, 200, { upto: 1, changes: [] });
  assert.equal((await changes).value.code, 200);
}));

test('the key is read for each request, and neither it nor what was asked is told or logged', () => withClient(async c => {
  const file = path.join(creds, 'brain-key');
  fs.writeFileSync(file, NEXT_KEY);
  // JSON can write the key in another way.
  next = res => { res.writeHead(200); res.end(JSON.stringify({ echo: `Bearer ${NEXT_KEY}` }).replace('fixture', '\\u0066ixture')); };
  assert.deepEqual((await c.call('brain-request', [find])).value.answer, { echo: 'Bearer [redacted]' });
  assert.equal(asked[0].headers.authorization, `Bearer ${NEXT_KEY}`);
  for (const bad of ['', 'two words', 'line\nbreak']) {
    fs.writeFileSync(file, bad);
    const { error } = await c.call('brain-request', [save]);
    assert.deepEqual([error.condition, error.report, error.unknownOutcome], ['brain-unavailable', 'the credential brain-key is not readable', undefined]);
  }
  fs.rmSync(file);
  assert.equal((await c.call('brain-request', [save])).error.condition, 'brain-unavailable');
  assert.equal(asked.length, 1);
  await until(() => /debug brain \{"what":"find","status":200/.test(child.logs) && /debug brain \{"what":"save","status":409/.test(child.logs), 'the log has the requests');
  assert.doesNotMatch(child.logs, new RegExp(`${SECRET}|${KEY}|${NEXT_KEY}|A%20title|${ID}`));
}));

test('plain http goes only to this host, and a service that is away has made nothing', async () => {
  fs.writeFileSync(path.join(creds, 'brain-key'), KEY);
  const log = { error() {}, warn() {}, info() {}, debug() {} };
  const ask = async (at: string) => {
    const c = new BrainClient({ log, cfg: { brain: { url: at, credential: 'brain-key', noteTags: [] } } } as unknown as Server);
    try { return await c.ask(save, new AbortController().signal).then(() => assert.fail('answered'), e => e); } finally { c.stop(); }
  };
  for (const [at, says] of [['http://brain.invalid/', /must be one of its addresses/], ['http://192.0.2.1:9/', /not an address of it/], ['http://127.0.0.1:1/', /cannot be reached/]] as const) {
    const e = await ask(at);
    assert.equal(e.condition, 'brain-unavailable'); assert.match(e.message, says); assert.equal(e.unknownOutcome, false, at);
  }
});

test('without brain in edit.json there is none; an old or wrong setting stops edwind', async () => {
  const none = makeDir(), run = await startEdwind(none), c = await connect(none.cfg.socket);
  try {
    assert.match((await c.call('brain-request', [find])).error.report, /has no second-brain/);
    assert.deepEqual((await c.call('brain-note-tags')).value, []);
  } finally { c.close(); await stopEdwind(run); }
  await assert.rejects(startEdwind(makeDir({ brain: { url, readCredential: 'brain-read-token' } })), /edit\.json: brain: unknown field \\?"readCredential/);
});

test('the settings are one address, one key and tags', () => {
  const good = { url: 'https://brain.example/at', credential: 'brain-key' };
  assert.deepEqual(brainConfig(good, {}), { ...good, noteTags: [] });
  for (const [change, says] of [
    [{ url: 'ftp://brain.example' }, /brain\.url/], [{ url: 'https://user@brain.example' }, /brain\.url/], [{ url: 'https://brain.example?a' }, /brain\.url/], [{ url: 5 }, /brain\.url/],
    [{ credential: undefined }, /brain\.credential/], [{ credential: '../key' }, /brain\.credential/], [{ credential: 'model-key' }, /also a models credential/], [{ credential: 'named' }, /also a models credential/],
    [{ noteTags: 'prv' }, /brain\.noteTags/], [{ noteTags: ['two words'] }, /brain\.noteTags/],
    ...['tags', 'projector', 'taskCredential', 'notesCredential', 'reviewsCredential'].map(k => [{ [k]: 'x' }, new RegExp(`unknown field "${k}"`)] as const),
  ] as const) assert.throws(() => brainConfig({ ...good, ...change }, { anthropic: { credential: 'model-key' }, credentials: { named: { origin: 'https://a.example' } } }), says, JSON.stringify(change));
  for (const v of [null, [], 'x']) assert.throws(() => brainConfig(v, {}), /must be an object/);
});

test('an AI memory tool pins who it was approved for, and saves a note with an ID of its own', async () => {
  const signal = { aborted: false, throwIfAborted() {}, addEventListener() {}, removeEventListener() {} };
  let target = { recipient: 'https://brain.example', credential: 'brain-key', tags: ['prv', 'note'] };
  let who: Record<string, unknown> = { key: { name: 'edwind', sees: ['prv'] }, hiding: { prv: { seals: false }, log: { seals: true } }, does_not_see: ['log'] };
  let answer: (body: Record<string, unknown> | undefined) => unknown = body => (body ? { id: body.id, change: 3 } : { found: [{ title: 'One', body: { text: SECRET } }, { id: ID }, ...Array(9).fill({ title: 'x'.repeat(300) })] });
  const sent: [string, Record<string, unknown> | undefined][] = [];
  const plan = brainMemoryPlan(() => target, async (_t, p, body) => { if (p === '/v1/whoami') return who; sent.push([p, body]); return answer(body); });

  const search = await plan('search', { query: 'a & b' }, signal);
  assert.match(search.preview, /^Separate second-brain recipient: https:\/\/brain\.example\/v1\/find\nsecond-brain identity: \{"name":"edwind","sees":\["prv"\],"hiding":\["log","prv"\],"does_not_see":\["log"\]\}\n/);
  await search.check(signal);
  assert.equal(await search.run(signal), ['One', ...Array(3).fill('x'.repeat(200))].join('\n'));
  assert.equal(sent[0][0], '/v1/find?words=a%20%26%20b&limit=5');

  const args = { title: 'Trip', body: 'Pack a map.' }, add = await plan('add', args, signal);
  assert.match(add.preview, /\/v1\/save\n.*\nSave a note \(tags: \["note","prv"\]\)/);
  assert.equal(await add.run(signal), 'Memory note created.');
  const [p, body] = sent[1];
  assert.equal(p, '/v1/save'); assert.match(String(body!.id), /^[\da-f]{8}-/);
  assert.deepEqual(body, { id: body!.id, body: { title: 'Trip', text: 'Pack a map.', tags: ['note', 'prv'] } });
  answer = () => ({ id: ID, change: 4 });
  await assert.rejects((await plan('add', args, signal)).run(signal), /did not confirm/);

  const n = sent.length;
  who = { ...who, key: { name: 'edwind' } };
  await assert.rejects(async () => { await search.check(signal); }, /identity changed/);
  assert.match((await plan('search', { query: 'a' }, signal)).preview, /"sees":\[\]/);
  who = { key: { name: '' }, hiding: {}, does_not_see: [] };
  await assert.rejects(async () => { await plan('search', { query: 'a' }, signal); }, /did not identify/);
  target = { ...target, tags: [] };
  await assert.rejects(search.run(signal), /configuration changed/);
  for (const a of [{ query: ' ' }, { query: 'x'.repeat(201) }]) await assert.rejects(async () => { await plan('search', a, signal); }, /nonempty search/);
  for (const a of [{ title: '', body: 'x' }, { title: 'x', body: 'x'.repeat(4097) }]) await assert.rejects(async () => { await plan('add', a, signal); }, /note title/);
  assert.equal(sent.length, n);
});
