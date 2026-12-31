// Pi accounts as Edwin uses them, against a fetch that never leaves the process and a temporary HOME: renewing a token,
// writing next to the pi command, keys from the environment, models that refuse a setting, and tool rounds.
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { EDWIN, EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import type { Msg } from './edit-client.mts';
import { accountToken as token, askRaw } from './ai-fixture.mts';
import { piStore } from '../server/pi-store.mts';
import { piCatalog } from '../server/pi-catalog.mts';

const codex = piCatalog['openai-codex'].groups[0];
const expired = { type: 'oauth' as const, access: token('old'), refresh: 'old-refresh-secret', expires: Date.now() - 1000 };
const SECRETS = /refresh-secret|key-secret|e30\./;
/* What a request ended with: its text, or why it failed. */
async function ask(frame: EditClient, text: string, settings: Msg = {}) {
  const r = await askRaw(frame, text, settings);
  assert.equal(r.error, undefined);
  return r.events.at(-1)!.reason === 'error' ? r.events.at(-1)!.message as string : r.text;
}

/* A home with Pi's directory, and a provider in place of fetch. ANSWER is the body of (url, body, seen) => reply: a
   list of response items, or { status, text }. SEEN is what this process asked before. */
function fixture(t: TestContext, accounts: object, answer = 'return [];') {
  const dir = makeDir(), pi = path.join(dir.dirs.home, '.pi/agent'), file = path.join(pi, 'auth.json');
  const trace = path.join(dir.root, 'trace'), mock = path.join(dir.root, 'mock.mjs');
  fs.mkdirSync(pi, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(accounts), { mode: 0o600 });
  fs.writeFileSync(trace, '');
  fs.writeFileSync(mock, `
    import fs from 'node:fs';
    import { zstdDecompressSync } from 'node:zlib';
    const seen = [], answer = (url, body, seen) => { ${answer} };
    globalThis.fetch = async (input, init = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      const note = o => fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ url, ...o }) + '\\n');
      if (url === 'https://auth.openai.com/oauth/token') {
        note({ refresh: new URLSearchParams(init.body).get('refresh_token') });
        await new Promise(resolve => setTimeout(resolve, 400));
        return Response.json({ access_token: ${JSON.stringify(token('new'))}, refresh_token: 'new-refresh-secret', expires_in: 3600 });
      }
      const body = JSON.parse(typeof init.body === 'string' ? init.body : zstdDecompressSync(init.body).toString());
      note({ body, authorization: new Headers(init.headers).get('authorization') });
      const items = answer(url, body, seen);
      seen.push(body);
      if (!Array.isArray(items)) return new Response(items.text, { status: items.status });
      const response = { id: 'r', status: 'completed', usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } };
      const events = [{ type: 'response.created', response }];
      for (const item of [...items, ...(items.length ? [] : [{ type: 'message', id: 'm', role: 'assistant', content: [{ type: 'output_text', annotations: [], text: 'Here' }] }])]) {
        events.push({ type: 'response.output_item.added', item: { ...item, content: [], arguments: '' } });
        if (item.type === 'message') events.push({ type: 'response.content_part.added', part: { type: 'output_text', annotations: [], text: '' } },
          { type: 'response.output_text.delta', delta: item.content[0].text });
        events.push({ type: 'response.output_item.done', item });
      }
      events.push({ type: 'response.completed', response });
      return new Response(events.map(e => 'event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n').join(''), { headers: { 'content-type': 'text/event-stream' } });
    };`);
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  // Nothing of the environment that runs these tests: it may hold real accounts.
  const env = { PATH: process.env.PATH, HOME: dir.dirs.home, NODE_OPTIONS: '--import=' + pathToFileURL(mock).href };
  return { dir, file, env, accounts: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    trace: () => fs.readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

/* The program that the native editor starts for one request. */
function worker(env: NodeJS.ProcessEnv, request: object) {
  const child = spawn(process.execPath, ['--no-warnings', path.join(EDWIN, 'server/pi-worker.mts')], { env, cwd: '/', stdio: 'pipe' });
  let out = '', at = 0;
  child.stdout.on('data', d => {
    out += d;
    for (let end; (end = out.indexOf('\n', at)) >= 0; at = end + 1) if (!/^\{"(?:result|error)"|^\[/.test(out.slice(at)) && child.stdin.writable) child.stdin.write('null\n');
  });
  child.stderr.on('data', d => { out += d; });
  child.stdin.write(JSON.stringify(request) + '\n');
  return { child, done: new Promise<string>(resolve => child.once('close', () => resolve(out))) };
}
const round = (file: string, profile: string, more: object = {}) => ({ name: piCatalog[profile].name, profile, file, endpoint: piCatalog[profile].groups[0].endpoint, adapter: 'openai-chat',
  req: { tier: 'default', model: piCatalog[profile].groups[0].models[0], messages: [{ role: 'user', content: 'text' }], tools: [], ...more } });

test('an expired token is renewed once for two editors, stored, and used', async t => {
  const f = fixture(t, { deepseek: { type: 'api_key', key: 'kept-key-secret' }, 'openai-codex': expired });
  const outputs = await Promise.all([1, 2].map(() => worker(f.env, round(f.file, 'openai-codex', { effort: 'high' })).done));
  for (const out of outputs) {
    assert.match(out, /"text":"Here"[^]*"reason":"done"/);
    assert.doesNotMatch(out, SECRETS);
  }
  const calls = f.trace();
  assert.deepEqual(calls.filter(c => c.refresh).map(c => c.refresh), ['old-refresh-secret']);
  const asked = calls.filter(c => c.body);
  assert.equal(asked.length, 2);
  for (const c of asked) {
    assert.equal(c.authorization, 'Bearer ' + token('new'));
    assert.equal(c.body.reasoning.effort, 'high');
  }
  assert.equal(f.accounts()['openai-codex'].refresh, 'new-refresh-secret');
  assert.ok(f.accounts()['openai-codex'].expires > Date.now() + 3e6);
  assert.equal(f.accounts().deepseek.key, 'kept-key-secret');
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['auth.json']);
});

test('cancelling during the renewal keeps the renewed token', async t => {
  const f = fixture(t, { 'openai-codex': expired }), { child, done } = worker(f.env, round(f.file, 'openai-codex'));
  while (!f.trace().length) await sleep(10);
  child.stdin.end();
  assert.doesNotMatch(await done, /"ready"/);
  assert.equal(f.accounts()['openai-codex'].refresh, 'new-refresh-secret');
  assert.equal(f.trace().length, 1);
});

test('writing waits for the pi command, keeps what it wrote, and takes over a lock left behind', async t => {
  const f = fixture(t, { openai: { type: 'api_key', key: 'one-key-secret' } }), store = piStore(f.file), lock = f.file + '.lock';
  fs.mkdirSync(lock);
  const written = store.modify('deepseek', async () => ({ type: 'api_key', key: 'two-key-secret' }));
  await sleep(200);
  assert.deepEqual(Object.keys(f.accounts()), ['openai']);
  fs.writeFileSync(f.file, JSON.stringify({ ...f.accounts(), groq: { type: 'api_key', key: 'three-key-secret' } }));
  fs.rmdirSync(lock);
  await written;
  assert.deepEqual(Object.keys(f.accounts()).sort(), ['deepseek', 'groq', 'openai']);
  // Two editors in one instant.
  await Promise.all(['xai', 'mistral', 'cerebras'].map(id => piStore(f.file).modify(id, async () => ({ type: 'api_key', key: id }))));
  assert.equal(Object.keys(f.accounts()).length, 6);
  fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  await store.delete('xai');
  assert.equal(Object.keys(f.accounts()).length, 5);
  assert.ok(!fs.existsSync(lock));
  fs.chmodSync(path.dirname(f.file), 0o500);
  await assert.rejects(store.delete('groq'), /cannot be written/);
  fs.chmodSync(path.dirname(f.file), 0o700);
  // A broken file is never replaced by one account.
  fs.writeFileSync(f.file, '{"openai": ');
  await assert.rejects(store.modify('xai', async () => ({ type: 'api_key', key: 'x' })), /not valid JSON/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{"openai": ');
});

/* The lock of the pi command that ends another one: taken now, let go after MS. */
function piTakes(lock: string, ms: number) {
  fs.rmdirSync(lock);
  fs.mkdirSync(lock);
  const mine = fs.statSync(lock).ino, held = { over: false, kept: false };
  setTimeout(() => {
    held.over = true;
    held.kept = fs.statSync(lock, { throwIfNoEntry: false })?.ino === mine;
    if (held.kept) fs.rmdirSync(lock);
  }, ms);
  return held;
}
const leaveLock = (lock: string) => { fs.mkdirSync(lock); fs.utimesSync(lock, new Date(Date.now() - 60000), new Date(Date.now() - 60000)); };

test('of two programs that find a lock left behind only one takes it', async t => {
  for (const first of ['looked', 'took']) {
    const f = fixture(t, {}), lock = f.file + '.lock';
    let pi: ReturnType<typeof piTakes> | undefined, early = false;
    leaveLock(lock);
    if (first === 'looked') for (const name of ['statSync', 'fstatSync'] as const) {
      const look = fs[name] as (...args: unknown[]) => fs.Stats | undefined;
      t.mock.method(fs, name, (...args: unknown[]) => {
        const stat = look(...args);
        if (!pi && stat?.isDirectory() && stat.mtimeMs < Date.now() - 30000) pi = piTakes(lock, 300);
        return stat;
      });
    } else {
      const timer = setInterval(() => {
        if (pi || fs.statSync(lock).mtimeMs < Date.now() - 30000) return;
        clearInterval(timer);
        pi = piTakes(lock, 1500);
      }, 1);
    }
    await piStore(f.file).modify('openai', async () => { early = !pi?.over; return { type: 'api_key', key: 'one-key-secret' }; });
    t.mock.restoreAll();
    assert.equal(early, false, `${first}: no token is renewed while the pi command has the lock`);
    assert.equal(pi!.kept, true, `${first}: the lock of the pi command stays`);
    assert.deepEqual(Object.keys(f.accounts()), ['openai']);
    assert.ok(!fs.existsSync(lock));
  }
});

test('a token renewed while the lock was lost is stored, unless the account changed meanwhile', async t => {
  const renewed = { ...expired, access: token('new'), refresh: 'new-refresh-secret' }, theirs = { ...renewed, refresh: 'their-refresh-secret' };
  for (const [now, want] of [[expired, renewed], [theirs, theirs], [undefined, undefined]]) {
    const f = fixture(t, { 'openai-codex': expired });
    const got = await piStore(f.file).modify('openai-codex', async () => {
      fs.writeFileSync(f.file, JSON.stringify({ 'openai-codex': now, groq: { type: 'api_key', key: 'three-key-secret' } }));
      piTakes(f.file + '.lock', 100);
      return renewed;
    });
    assert.deepEqual(got, want);
    assert.deepEqual(f.accounts(), JSON.parse(JSON.stringify({ 'openai-codex': want, groq: { type: 'api_key', key: 'three-key-secret' } })));
    assert.ok(!fs.existsSync(f.file + '.lock'));
  }
});

test('signing out writes nothing once the lock is lost', async t => {
  const f = fixture(t, { 'openai-codex': expired, groq: { type: 'api_key', key: 'three-key-secret' } });
  const renewed = { 'openai-codex': { ...expired, refresh: 'their-refresh-secret' }, groq: { type: 'api_key', key: 'three-key-secret' } };
  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  let lost = false;
  t.mock.method(fs, 'readFileSync', (...args: unknown[]) => {
    const text = read(...args);
    if (!lost) { lost = true; fs.writeFileSync(f.file, JSON.stringify(renewed)); piTakes(f.file + '.lock', 50); }
    return text;
  });
  await assert.rejects(piStore(f.file).delete('groq'), /Another program took over Pi auth\.json/);
  t.mock.restoreAll();
  assert.deepEqual(f.accounts(), renewed);
  await sleep(100);
  await piStore(f.file).delete('groq');
  assert.deepEqual(Object.keys(f.accounts()), ['openai-codex']);
});

test('keys and cloud files of the environment work without a stored account; a Claude subscription never does', async t => {
  const f = fixture(t, { openai: { type: 'api_key', key: '$FIXTURE_KEY' }, deepseek: { type: 'api_key', key: '!echo x' }, anthropic: { type: 'oauth', access: 'sk-ant-oat-key-secret', refresh: 'x', expires: Date.now() + 1e7 } });
  const adc = path.join(f.dir.root, 'adc.json');
  fs.writeFileSync(adc, '{}');
  const env = { ...f.env, XAI_API_KEY: 'env-key-secret', FIXTURE_KEY: 'template-key-secret', ANTHROPIC_OAUTH_TOKEN: 'sk-ant-oat-key-secret',
    GOOGLE_APPLICATION_CREDENTIALS: adc, GOOGLE_CLOUD_PROJECT: 'fixture', GOOGLE_CLOUD_LOCATION: 'global' };
  assert.deepEqual(JSON.parse(await worker(env, { ambient: true }).done).sort(), ['google-vertex', 'xai']);
  for (const [id, key] of [['openai', 'template-key-secret'], ['xai', 'env-key-secret']]) {
    const out = await worker(env, round(f.file, id)).done;
    assert.match(out, /"reason":"done"/, id);
    assert.doesNotMatch(out, SECRETS);
    assert.equal(f.trace().at(-1).authorization, 'Bearer ' + key);
  }
  assert.match(await worker(env, round(f.file, 'anthropic')).done, /Anthropic \/ .*No account\. Sign in with M-x ai-login/);
  assert.match(await worker(env, round(f.file, 'groq')).done, /Groq \/ .*No account/);
  assert.equal(f.trace().length, 2);

  const daemon = await startEdwind(f.dir, { env: { ...Object.fromEntries(Object.keys(process.env).map(k => [k, undefined])), ...env } });
  const frame = new EditClient(f.dir.cfg.socket, { kind: 'cli' });
  t.after(async () => { frame.close(); await stopEdwind(daemon); });
  await frame.connect(); await frame.hello();
  assert.equal((await frame.form('ai-chat-backend')).value, '"OpenAI"', 'a stored account comes before the environment');
  assert.equal((await frame.form(`(map (lambda (name) (assq-ref (ai-backend-info name) 'usable)) '("xAI" "Google Vertex AI"))`)).value, '(#t #t)');
  assert.doesNotMatch((await frame.form('(ai-backends)')).value, /Anthropic|DeepSeek/);
});

test('of several keys in the environment OpenAI is asked first, and Anthropic only when it is chosen', async t => {
  const f = fixture(t, {});
  const ask = async (keys: object) => {
    const daemon = await startEdwind(f.dir, { env: { ...Object.fromEntries(Object.keys(process.env).map(k => [k, undefined])), ...f.env, ...keys } });
    const frame = new EditClient(f.dir.cfg.socket, { kind: 'frame' });
    await frame.connect(); await frame.hello();
    try {
      const rows = (await frame.request({ t: 'call', cmd: 'ai-models', args: [], ctx: {}, buf: null })).value as Msg[];
      return { rows: rows.map(r => [r.name, r.default]), sent: await askRaw(frame, 'text') };
    } finally { frame.close(); await stopEdwind(daemon); }
  };
  const model = piCatalog.openai.groups[0].models[0];
  const both = await ask({ GROQ_API_KEY: 'env-key-secret', OPENAI_API_KEY: 'env-key-secret' });
  assert.deepEqual(both.rows, [['OpenAI', model], ['Groq', false]]);
  assert.deepEqual([both.sent.events[0].backend, both.sent.events[0].model], ['OpenAI', model]);
  const anthropic = await ask({ ANTHROPIC_API_KEY: 'env-key-secret' });
  assert.deepEqual(anthropic.rows, [['Anthropic', false]]);
  assert.match(anthropic.sent.error!.report, /No model is chosen\. C-c a, then m, chooses one/);
});

test('without an effort the provider hears nothing of reasoning, whatever Pi has for its API', async t => {
  const key = { type: 'api_key', key: 'sk-key-secret' };
  const models = [['openai-codex', 'gpt-6-luna'], ['openai-codex', 'gpt-6-sol'], ['openai', 'gpt-6-luna'], ['openai', 'gpt-5'], ['deepseek', 'deepseek-flash'],
    ['openrouter', '~deepseek/deepseek-flash-latest'], ['anthropic', 'claude-haiku-4-5'], ['zai', 'glm-5.2'], ['mistral', 'glm-5-2'], ['baseten', 'zai-org/GLM-5.2'],
    ['together', 'deepseek-ai/DeepSeek-V4-Pro-0813'], ['google', 'gemini-2.5-flash'], ['qwen-token-plan', 'deepseek-v4-flash']];
  const f = fixture(t, { ...Object.fromEntries(models.map(([profile]) => [profile, key])), 'openai-codex': { ...expired, expires: Date.now() + 3e6 } });
  for (const [profile, model] of models) {
    const before = f.trace().filter(c => c.body).length, { endpoint } = piCatalog[profile].groups.find(g => g.models.includes(model))!;
    const out = await worker(f.env, { ...round(f.file, profile, { model }), endpoint }).done, calls = f.trace().filter(c => c.body);
    assert.equal(calls.length, before + 1, `${profile} ${model}: ${out}`);
    const { include, ...body } = calls.at(-1).body;
    assert.doesNotMatch(JSON.stringify(body), /reasoning|thinking|effort/, `${profile} ${model}`);
    if (/^openai/.test(profile)) assert.deepEqual(include, ['reasoning.encrypted_content'], 'what it thought can be sent on with a tool call');
  }
});

test('a tool round goes back to the provider as it came, with effort, through an account that is not local', async t => {
  const f = fixture(t, { openai: { type: 'api_key', key: 'sk-key-secret' } }, `
    if (body.input.some(i => i.type === 'function_call_output')) return [];
    return [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'signed' },
      { type: 'function_call', id: 'fc_' + 'y'.repeat(60), call_id: 'call_x', name: 'tally', arguments: '{"text":"abc"}' }];`);
  const daemon = await startEdwind(f.dir, { env: { ...Object.fromEntries(Object.keys(process.env).map(k => [k, undefined])), ...f.env } });
  const frame = new EditClient(f.dir.cfg.socket, { kind: 'frame' });
  t.after(async () => { frame.close(); await stopEdwind(daemon); });
  await frame.connect(); await frame.hello();
  assert.equal((await frame.form(`(ai-make-tool 'tally :description "Count text" :args '((text . string)) :tier 'read :run string-length)`)).error, undefined);
  const done = await askRaw(frame, 'Count abc', { effort: 'low' }, ['tally']);
  assert.equal(done.text, 'Here', JSON.stringify(done) + daemon.logs);
  assert.deepEqual(done.events.map(e => e.kind), ['start', 'usage', 'tool-call', 'tool-result', 'text', 'usage', 'stop']);
  assert.equal(done.events.at(-1)!.reason, 'done');
  const [first, second] = f.trace().map(c => c.body);
  // Pi keeps what a provider caches first unchanged: it adds tools and effort to the input.
  assert.equal(first.input[0].tools[0].name, 'tally');
  for (const body of [first, second]) assert.deepEqual(body.input.pop().reasoning, { effort: 'low' });
  assert.deepEqual(second.input.slice(-3).map((i: { type: string }) => i.type), ['reasoning', 'function_call', 'function_call_output']);
  assert.equal(second.input.at(-3).encrypted_content, 'signed');
  assert.equal(second.input.at(-2).call_id, 'call_x');
  assert.equal(second.input.at(-1).call_id, 'call_x');
  assert.equal(second.input.at(-1).output, '3');
});

test('a last message larger than a pipe holds arrives whole', async t => {
  const f = fixture(t, { openai: { type: 'api_key', key: 'sk-key-secret' } }, `
    return [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'signed'.repeat(1e6) },
      { type: 'function_call', id: 'fc_1', call_id: 'call_x', name: 'tally', arguments: '{}' }];`);
  const out = await worker(f.env, round(f.file, 'openai')).done;
  assert.ok(out.endsWith('\n'), `cut off after ${out.length} characters`);
  assert.match(out.slice(out.lastIndexOf('\n', out.length - 2)), /^\n\{"result":\{"reason":"tools"/);
  assert.ok(out.length > 6e6);
});

test('a refused model, a refused key and a refused setting', async t => {
  const f = fixture(t, { openai: { type: 'api_key', key: 'sk-key-secret' } }, `
    if (body.temperature !== undefined) return { status: 400, text: '{"error":{"message":"Unsupported parameter: temperature. key-secret"}}' };
    if (body.input.at(-1).content[0].text === 'model') return { status: 400, text: '{"error":{"message":"The requested model is not supported. key-secret"}}' };
    if (body.input.at(-1).content[0].text === 'key') return { status: 401, text: 'key-secret' };
    return [];`);
  const daemon = await startEdwind(f.dir, { env: { ...Object.fromEntries(Object.keys(process.env).map(k => [k, undefined])), ...f.env } });
  const frame = new EditClient(f.dir.cfg.socket, { kind: 'frame' });
  t.after(async () => { frame.close(); await stopEdwind(daemon); });
  await frame.connect(); await frame.hello();
  const model = piCatalog.openai.groups[0].models[0];
  assert.equal(await ask(frame, 'model'), `OpenAI / ${model} (HTTP 400) — The provider does not offer this model to this account. Choose another model with M-x ai-chat-menu`);
  assert.match(await ask(frame, 'key'), /^OpenAI \/ .* \(HTTP 401\) — .*M-x ai-login/);
  const told = frame.next(m => m.t === 'msg' && /does not accept temperature/.test(m.text));
  assert.equal(await ask(frame, 'text', { temperature: 0.5 }), 'Here');
  assert.equal(f.trace()[2].body.temperature, 0.5);
  await told;
  assert.equal(await ask(frame, 'text', { temperature: 0.5 }), 'Here');
  assert.deepEqual(f.trace().slice(2).map(c => c.body.temperature), [0.5, undefined, undefined], 'asked once with it, then never again');
  assert.doesNotMatch(daemon.logs, SECRETS);
});

test('ai-make-backend registers his own endpoint', async t => {
  const asked: { url: string; authorization: string | undefined; body: { model: string; temperature?: number; reasoning_effort?: string } }[] = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const body = JSON.parse(text);
    asked.push({ url: req.url!, authorization: req.headers.authorization, body });
    if (body.reasoning_effort === 'high') return res.writeHead(400).end('{"error":"reasoning_effort is not supported by this model; own-key-secret"}');
    if (body.model === 'plain') return res.writeHead(400).end('{"error":"this model does not support tools; own-key-secret"}');
    if (body.model === 'gone') return res.writeHead(404).end('own-key-secret');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'Own' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port, dir = makeDir({ models: { credentials: { own: { origin } } } }), keys = path.join(dir.root, 'keys');
  fs.mkdirSync(keys, { mode: 0o700 });
  fs.writeFileSync(path.join(keys, 'own'), 'own-key-secret', { mode: 0o600 });
  fs.writeFileSync(path.join(dir.dirs.config, 'init.scm'), `
    (ai-make-backend "own" 'openai-chat :url "${origin}/v1" :key (credential "own") :models '("one" "gone" "plain"))
    (ai-make-backend "path" 'openai-chat :url "${origin}/deep/answer" :models '("one"))
    (ai-make-backend "far" 'anthropic :url "https://example.invalid" :models '("one"))`);
  const daemon = await startEdwind(dir, { env: { ...Object.fromEntries(Object.keys(process.env).map(k => [k, undefined])), PATH: process.env.PATH, CREDENTIALS_DIRECTORY: keys } });
  const frame = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(async () => { frame.close(); await stopEdwind(daemon); server.close(); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await frame.connect(); await frame.hello();
  assert.equal((await frame.form(`(map (lambda (name) (let ((i (ai-backend-info name))) (list (assq-ref i 'endpoint) (assq-ref i 'model) (assq-ref i 'models) (assq-ref i 'usable)))) (ai-backends))`)).value,
    `(("${origin}/v1/chat/completions" "one" ("one" "gone" "plain") #t) ("${origin}/deep/answer" "one" ("one") #t) ("https://example.invalid/v1/messages" "one" ("one") #f))`);
  assert.equal(await ask(frame, 'text', { effort: 'high' }), 'Own', 'the only usable one is used without a setting');
  assert.deepEqual(asked.map(a => [a.url, a.authorization, a.body.reasoning_effort]), [
    ['/v1/chat/completions', 'Bearer own-key-secret', 'high'], ['/v1/chat/completions', 'Bearer own-key-secret', undefined]]);
  await ask(frame, 'text', { backend: 'own', effort: 'high' });
  await ask(frame, 'text', { backend: 'own', effort: 'low' });
  assert.deepEqual(asked.slice(2).map(a => a.body.reasoning_effort), [undefined, 'low'], 'only the refused value is left out');
  assert.match(await ask(frame, 'text', { backend: 'own', model: 'gone' }), /^own \/ gone \(HTTP 404\) — .*M-x ai-chat-menu/);
  assert.match(await ask(frame, 'text', { backend: 'own', model: 'plain' }), /^own \/ plain \(HTTP 400\) — This model does not accept tools\./);
  assert.equal(await ask(frame, 'text', { backend: 'path' }), 'Own');
  assert.equal(asked.at(-1)!.url, '/deep/answer');
  await frame.form('(set! debug-on-error #f)');
  for (const [form, why] of [[`(ai-make-backend "x" 'openai-chat :url "${origin}" :models '())`, /list of model names/],
    [`(ai-make-backend "x" 'openai-chat :host "${origin}" :models '("a"))`, /expected :url/],
    [`(ai-make-backend "x" 'gemini :url "${origin}" :models '("a"))`, /adapter is/],
    [`(ai-make-backend "x" 'openai-chat :url "https://example.invalid" :key (credential "own") :models '("a"))`, /bound to/]] as const)
    assert.match((await frame.form(form)).error!.report, why);
  assert.doesNotMatch(daemon.logs, SECRETS);
});
