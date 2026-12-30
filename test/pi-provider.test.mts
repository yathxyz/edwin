import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { loginPi } from '../server/pi-login.mts';
import { piRound } from '../server/pi-provider.mts';
import { piCatalog } from '../server/pi-catalog.mts';
import { zstdDecompressSync } from 'node:zlib';
import { EditClient, makeDir, startEdwind, stopEdwind } from './edit-client.mts';

test('Pi auth is first for scratch, origin-bound, private and read-only', async t => {
  const dir = makeDir(), store = path.join(dir.root, 'pi'), trace = path.join(dir.root, 'calls');
  const file = path.join(store, 'auth.json'), synthetic = 'fixture-credential-only';
  const original = JSON.stringify({ openai: { type: 'api_key', key: synthetic }, anthropic: { type: 'oauth' } });
  fs.mkdirSync(store, { mode: 0o700 });
  fs.writeFileSync(file, original, { mode: 0o600 });
  const mock = path.join(dir.root, 'offline.mjs');
  fs.writeFileSync(mock, `
    import fs from 'node:fs';
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href !== 'https://api.openai.com/v1/responses' || init.redirect !== 'manual' ||
          new Headers(init.headers).get('authorization') !== 'Bearer fixture-credential-only') throw new Error('unexpected provider');
      fs.appendFileSync(${JSON.stringify(trace)}, init.body + '\\n');
      const item = { type: 'message', id: 'm', status: 'completed', role: 'assistant', content: [] };
      const part = { type: 'output_text', annotations: [], text: 'Here' };
      const response = { id: 'r', status: 'completed', usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } };
      const events = [
        { type: 'response.created', response },
        { type: 'response.output_item.added', item },
        { type: 'response.content_part.added', part: { ...part, text: '' } },
        { type: 'response.output_text.delta', delta: 'Here' },
        { type: 'response.output_item.done', item: { ...item, content: [part] } },
        { type: 'response.completed', response }
      ];
      return new Response(events.map(e => 'event: ' + e.type + '\\ndata: ' + JSON.stringify(e) + '\\n\\n').join(''),
        { headers: { 'content-type': 'text/event-stream' } });
    };`);
  const daemon = await startEdwind(dir, { env: { PI_CODING_AGENT_DIR: store, OPENAI_API_KEY: 'wrong', NODE_OPTIONS: '--import=' + pathToFileURL(mock).href } });
  const frame = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(async () => { frame.close(); await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await frame.connect(); await frame.hello();
  assert.equal((await frame.form('gptel-backend')).value, '"pi-openai"');
  assert.doesNotMatch((await frame.form('(gptel-backends)')).value, /pi-anthropic/);
  assert.equal((await frame.open(file)).error?.code, 'refused_path');
  const reply = await frame.request({ t: 'call', buf: null, ctx: {}, cmd: 'ai-chat', args: ['plain', [['user', 'Ephemeral line', {}]]] });
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.equal(reply.value, JSON.stringify('\n\nHere'));
  const request = JSON.parse(fs.readFileSync(trace, 'utf8'));
  assert.equal(request.input[0].content[0].text, 'Ephemeral line');
  assert.equal(request.model, piCatalog.openai.groups[0].models[0]);
  // A stock Pi account can receive a one-off, reviewed selection without
  // installing a project rule. Its review is for these exact words only.
  fs.writeFileSync(path.join(dir.dirs.notes, 'scene.md'), 'Private. Choose this. Private.');
  await frame.open('scene.md');
  for (const approved of [false, true]) {
    const current = fs.readFileSync(trace, 'utf8');
    const start = await frame.request({ t: 'call', buf: 'scene.md', ctx: { point: 22, mark: 10 }, cmd: 'ai-chat', args: [] });
    assert.equal(start.error, undefined, JSON.stringify(start.error));
    await frame.next(m => m.t === 'msg' && m.text.startsWith('AI disclosure ready:'));
    const rid = frame.newRid();
    frame.send({ t: 'call', cmd: 'ai-review-disclosure', rid, ctx: {}, buf: 'scene.md' });
    const check = await frame.next(m => m.t === 'ask' && m.rid === rid);
    assert.match(check.preview, /api\.openai\.com.*scene\.md.*Choose this\./s);
    assert.doesNotMatch(check.preview, /Private\./);
    assert.equal(fs.readFileSync(trace, 'utf8'), current);
    frame.send({ t: 'answer', rid, value: { review: true, approved } });
    const result = await frame.request({ t: 'call', form: '(guard (e (else "declined")) (job-wait microagent--job) (buffer-string))', ctx: {}, buf: 'scene.md' });
    if (approved) {
      assert.equal(result.value, JSON.stringify('Private. Choose this.\n\nHere Private.'), JSON.stringify(result.error));
      assert.match(fs.readFileSync(trace, 'utf8').slice(current.length), /Choose this\./);
    } else assert.equal(fs.readFileSync(trace, 'utf8'), current);
    assert.doesNotMatch(fs.readFileSync(trace, 'utf8'), /Private\./);
  }
  // A review for a visible prompt cannot grant ambient file access to a hook.
  const beforeHook = fs.readFileSync(trace, 'utf8');
  const hooked = await frame.request({ t: 'call', buf: 'scene.md', ctx: {}, form: `(begin
    (define other-excerpt (ai-region (current-buffer) 1 8))
    (define (extend-chat messages scope)
      (cons (ai-message 'user (assq-ref other-excerpt 'text) other-excerpt) messages))
    (add-hook! 'ai-before-request-hook 'extend-chat)
    (goto-char 22) (set-mark 10)
    (guard (e (else (condition/report-string e))) (job-wait (microagent--send))))` });
  await frame.form("(remove-hook! 'ai-before-request-hook 'extend-chat)");
  assert.match(hooked.error?.report ?? hooked.value, /needs an explicit project|not granted/, JSON.stringify(hooked));
  assert.equal(fs.readFileSync(trace, 'utf8'), beforeHook);
  const backend = await frame.form(`(begin
    (ai-register-backend! (ai-pi-backend "Writing" "pi-openai" '("gpt-6.1-sol")
      '(((project . ${JSON.stringify(dir.dirs.notes)}) (allow "draft.md") (deny)))))
    (assq-ref (ai-backend-info "Writing") 'endpoint))`);
  assert.equal(backend.value, JSON.stringify(piCatalog.openai.groups[0].endpoint), JSON.stringify(backend.error));
  const other = await frame.form('(guard (e (else (condition/report-string e))) (ai-pi-backend "wrong" "anthropic" (list "m") (list)))');
  assert.match(other.value, /configured Pi profile|no backend named/);
  await frame.form('(set! gptel-backend "Writing")');
  fs.writeFileSync(path.join(dir.dirs.notes, 'draft.md'), 'A draft');
  assert.equal((await frame.open('draft.md')).text, 'A draft');
  const sent = await frame.request({ t: 'call', buf: 'draft.md', ctx: { point: 8 }, cmd: 'ai-chat', args: [] });
  assert.equal(sent.error, undefined, JSON.stringify(sent.error));
  await frame.next(m => m.t === 'msg' && m.text.startsWith('AI disclosure ready:'));
  const rid = frame.newRid();
  frame.send({ t: 'call', cmd: 'ai-review-disclosure', rid, ctx: {}, buf: 'draft.md' });
  const review = await frame.next(m => m.t === 'ask' && m.rid === rid);
  assert.match(review.preview, /api\.openai\.com.*draft\.md/s);
  assert.doesNotMatch(fs.readFileSync(trace, 'utf8'), /A draft/);
  frame.send({ t: 'answer', rid, value: { review: true, approved: true } });
  const done = await frame.request({ t: 'call', form: '(begin (job-wait microagent--job) (buffer-string))', ctx: {}, buf: 'draft.md' });
  assert.equal(done.value, JSON.stringify('A draft\n\nHere'), JSON.stringify(done.error));
  assert.match(fs.readFileSync(trace, 'utf8'), /A draft/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  for (const log of [daemon.logs, JSON.stringify(reply), ...['usage.jsonl', 'image.jsonl'].map(n => {
    const f = path.join(dir.dirs.state, n); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  })]) assert.doesNotMatch(log, /fixture-credential-only|Ephemeral line/);
});

test('Pi refuses command keys, expired OAuth, insecure stores and subscription credentials for Anthropic', async t => {
  const dir = makeDir(), file = path.join(dir.root, 'auth.json');
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  for (const [profile, credential, mode] of [
    ['openai', { type: 'api_key', key: '!false' }, 0o600],
    ['openai', { type: 'api_key', key: 'test' }, 0o644],
    ['openai-codex', { type: 'oauth', access: 'test', expires: Date.now() - 1 }, 0o600],
    ['anthropic', { type: 'oauth', access: 'test', expires: Date.now() + 1e7 }, 0o600],
  ] as const) {
    fs.writeFileSync(file, JSON.stringify({ [profile]: credential }), { mode: 0o600 });
    fs.chmodSync(file, mode);
    const { endpoint, models } = piCatalog[profile].groups[0];
    const first = await piRound({ profile, endpoint, adapter: 'openai-chat', file,
      req: { tier: 'default', model: models[0], messages: [{ role: 'user', content: 'text' }], tools: [], caller: 'ai' } }).next();
    assert.ok(first.done && 'error' in first.value);
  }
});

test('Pi Codex builds a non-stored request from the existing account without refreshing it', async t => {
  const dir = makeDir(), file = path.join(dir.root, 'auth.json'), profile = 'openai-codex';
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } };
  const access = 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x';
  const original = JSON.stringify({ [profile]: { type: 'oauth', access, refresh: 'unused', expires: Date.now() + 1e7 } });
  fs.writeFileSync(file, original, { mode: 0o600 });
  const { endpoint, models } = piCatalog[profile].groups[0];
  const round = piRound({ profile, endpoint, adapter: 'openai-chat', file,
    req: { tier: 'default', model: models[0], messages: [{ role: 'user', content: 'text' }], tools: [], caller: 'ai' } });
  try {
    const first = await round.next();
    assert.ok(!first.done && 'ready' in first.value);
    let sent = false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, endpoint + '/backend-api/codex/responses');
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), 'Bearer ' + access);
      assert.equal(headers.get('chatgpt-account-id'), 'fixture');
      assert.equal(headers.get('originator'), 'pi');
      assert.equal(init.redirect, 'manual');
      const body = typeof init.body === 'string' ? init.body : zstdDecompressSync(init.body as Uint8Array).toString();
      assert.equal(JSON.parse(body).store, false);
      sent = true;
      return new Response('fixture-sensitive', { status: 401 });
    });
    const answer = await round.next(null);
    assert.ok(sent && answer.done && 'error' in answer.value);
    assert.match(answer.value.error, /401.*microagent-login/);
    assert.doesNotMatch(answer.value.error, /fixture-sensitive/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally { await round.return({ error: 'cancelled' }); }
});

test('clean startup, Pi browser sign-in, account reload, and model selection', async t => {
  const dir = makeDir(), store = path.join(dir.root, 'pi'), file = path.join(store, 'auth.json');
  const daemon = await startEdwind(dir, { env: { PI_CODING_AGENT_DIR: store } });
  const frame = new EditClient(dir.cfg.socket, { kind: 'frame' });
  t.after(async () => { frame.close(); await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await frame.connect(); await frame.hello();
  assert.equal((await frame.form('(list gptel-backend (gptel-backends))')).value, '(#f ())');
  await frame.form('(set! debug-on-error #f)');
  const first = await frame.request({ t: 'call', buf: null, ctx: {}, cmd: 'ai-chat', args: ['plain', [['user', 'Private text', {}]]] });
  assert.match(JSON.stringify(first.error), /microagent-login/);
  assert.match(JSON.stringify((await frame.form('(microagent--choices)')).error), /microagent-login/);

  // The actual Pi SDK callback handler runs on a private ephemeral port. Replace
  // only the browser and token exchange. No provider request leaves this test.
  const realFetch = globalThis.fetch, listen = http.Server.prototype.listen;
  let callback: http.Server;
  t.mock.method(http.Server.prototype, 'listen', function (this: http.Server, port: number, host: string, ready: () => void) {
    assert.equal(port, 1455);
    callback = this;
    return Reflect.apply(listen, this, [0, '127.0.0.1', ready]);
  });
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } };
  const access = 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.x';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://auth.openai.com/oauth/token');
    assert.equal((init.body as URLSearchParams).get('code'), 'offline');
    return Response.json({ access_token: access, expires_in: 3600, refresh_token: 'fixture-refresh' });
  });
  fs.mkdirSync(store, { mode: 0o700 });
  const other = { type: 'api_key', key: 'other-fixture' };
  fs.writeFileSync(file, JSON.stringify({ openai: other }), { mode: 0o600 });
  const open = (url: string) => {
    const u = new URL(url), address = callback.address();
    assert.equal(u.origin + u.pathname, 'https://auth.openai.com/oauth/authorize');
    assert.ok(address && typeof address !== 'string');
    const local = new URL('http://127.0.0.1:' + address.port + '/auth/callback');
    local.searchParams.set('code', 'offline');
    local.searchParams.set('state', u.searchParams.get('state')!);
    void realFetch(local).then(r => r.text());
  };
  const loginCodex = (path: string, browse: (url: string) => void, signal: AbortSignal) =>
    loginPi(path, 'openai-codex / OAuth', {
      signal,
      prompt: async p => {
        signal.throwIfAborted();
        if (p.type === 'select') return 'browser';
        return new Promise<string>((_, reject) => p.signal!.addEventListener('abort', () => reject(new Error('Closed'))));
      },
      notify: e => { if (e.type === 'auth_url') browse(e.url); },
    });
  await loginCodex(file, open, AbortSignal.timeout(6000));
  const saved = fs.readFileSync(file, 'utf8');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(saved).openai, other);
  assert.equal(JSON.parse(saved)['openai-codex'].access, access);
  assert.equal((await frame.form('(begin (microagent-login "openai-codex / OAuth") gptel-backend)')).value, '"pi-openai-codex"');
  const choices = await frame.form('(map car (microagent--choices))');
  assert.match(choices.value, /pi-openai-codex \/ gpt/);
  assert.doesNotMatch(choices.value, /anthropic|Claude|fixture/i);
  const model = piCatalog['openai-codex'].groups[0].models[1];
  assert.equal((await frame.form('(begin (microagent-model "pi-openai-codex / ' + model + '") gptel-model)')).value, JSON.stringify(model));
  assert.doesNotMatch(daemon.logs, /fixture-refresh|Private text/);

  const abort = new AbortController();
  await assert.rejects(loginCodex(file, () => abort.abort(), abort.signal));
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  await assert.rejects(loginCodex(file, url => {
    fs.writeFileSync(file, '{}');
    open(url);
  }, AbortSignal.timeout(6000)), /changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');
  assert.match(JSON.stringify((await frame.form('(microagent--choices)')).error), /microagent-login/);
});

test('the picker covers every Pi chat provider and model, and refreshes without a restart', async t => {
  const { builtinProviders } = await import(new URL('../server/node_modules/@earendil-works/pi-ai/dist/providers/all.js', import.meta.url).href);
  const dir = makeDir(), store = path.join(dir.root, 'pi'), file = path.join(store, 'auth.json');
  fs.mkdirSync(store, { mode: 0o700 });
  const daemon = await startEdwind(dir, { env: { PI_CODING_AGENT_DIR: store } });
  const client = new EditClient(dir.cfg.socket, { kind: 'cli' });
  t.after(async () => { client.close(); await stopEdwind(daemon); fs.rmSync(dir.root, { recursive: true, force: true }); });
  await client.connect(); await client.hello();
  const accounts: Record<string, unknown> = {};
  let count = 0;
  const methods = (await client.form('(%pi-logins)')).value;
  for (const p of builtinProviders()) {
    const models = p.getModels().map((m: { id: string }) => m.id);
    if (!models.length) continue;
    assert.ok(methods.includes('"' + p.id + ' / '), p.id);
    assert.deepEqual(piCatalog[p.id].groups.flatMap(g => g.models).sort(), models.sort(), p.id);
    accounts[p.id] = p.auth.apiKey ? { type: 'api_key', key: 'dummy', env: { AZURE_OPENAI_RESOURCE_NAME: 'fixture' } }
      : { type: 'oauth', access: 'synthetic', expires: Date.now() + 1e7 };
    count += models.length;
  }
  fs.writeFileSync(file, JSON.stringify(accounts), { mode: 0o600 });
  const picker = await client.form('(length (microagent--choices))');
  assert.equal(picker.value, String(count), JSON.stringify(picker.error));
  assert.equal((await client.form('(begin (microagent-login "deepseek / API key") gptel-backend)')).value, '"pi-deepseek"');
});

test('Pi key login and a DeepSeek chat round use the provider URL, authorization and decoder', async t => {
  const dir = makeDir(), file = path.join(dir.root, 'auth.json');
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  await loginPi(file, 'deepseek / API key', {
    signal: AbortSignal.timeout(6000),
    prompt: async p => { assert.equal(p.type, 'secret'); return 'credential-fixture'; },
    notify() {},
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const { endpoint, models } = piCatalog.deepseek.groups[0];
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | Request, init: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://api.deepseek.com');
    assert.match(url.pathname, /\/chat\/completions$/);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer credential-fixture');
    assert.equal(init.redirect, 'manual');
    assert.equal(JSON.parse(String(init.body)).model, models[0]);
    sent++;
    const chunk = { id: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  });
  const round = piRound({ profile: 'deepseek', file, endpoint, adapter: 'openai-chat',
    req: { tier: 'default', model: models[0], messages: [{ role: 'user', content: 'text' }], tools: [], caller: 'ai' } });
  const start = await round.next();
  assert.deepEqual(start.value, { ready: true });
  assert.equal(sent, 0);
  let text = '', step = await round.next(null);
  while (!step.done) {
    if ('text' in step.value) text += step.value.text;
    step = await round.next(null);
  }
  assert.equal(sent, 1);
  assert.ok('result' in step.value && step.value.result.reason === 'done');
  assert.equal(text, 'Done');
});
